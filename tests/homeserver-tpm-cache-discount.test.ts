import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initDb } from "../src/db.js";
import { resetQuotaWindows, snapshotQuota } from "../src/homeserver/quota.js";

/**
 * End-to-end integration tests for INFER-784:
 * Owner-tier calls on /v1/chat/completions (non-streaming + SSE streaming) and /mcp `ask`
 * discount backend-confirmed prefix-cached prompt tokens from the 60s in-memory TPM sliding
 * window on reconciliation, while preserving RPM, daily token budget, lifetime credits, and
 * full guest TPM enforcement.
 */

const MODEL = "tpm-cache-test-model";
const LIMITS = { rpm: 100, tpm: 1_000, dailyTokenBudget: 1_500, maxParallel: 2 };

let dir = "";
let upstream: Server;
let upstreamPort = 0;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let ownerKey = "";
let ownerAlias = "";
let guestKey = "";
let guestAlias = "";
let ownerDailyKey = "";
let ownerDailyAlias = "";
let lookupKey: typeof import("../src/homeserver/keystore.js").lookupKey;

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/running") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: [] }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        stream?: boolean;
        messages?: Array<{ content?: string }>;
      };
      const promptText = body.messages?.map((m) => m.content ?? "").join("\n") ?? "";
      const useTimingsOnly = promptText.includes("USE_TIMINGS_CACHE_N");
      const noUsage = promptText.includes("NO_USAGE_FALLBACK");
      const omitTotal = promptText.includes("OMIT_TOTAL_TOKENS");
      const nullTotal = promptText.includes("NULL_TOTAL_TOKENS");
      const splitSse = promptText.includes("SPLIT_SSE_FRAMES");

      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "stream-1",
            object: "chat.completion.chunk",
            model: MODEL,
            choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
          })}\n\n`,
        );
        if (splitSse) {
          res.write(
            `data: ${JSON.stringify({
              id: "stream-1",
              object: "chat.completion.chunk",
              model: MODEL,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 700, completion_tokens: 50, total_tokens: 750 },
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: "stream-1",
              object: "chat.completion.chunk",
              model: MODEL,
              choices: [],
              timings: { cache_n: 650 },
            })}\n\n`,
          );
        } else {
          res.write(
            `data: ${JSON.stringify({
              id: "stream-1",
              object: "chat.completion.chunk",
              model: MODEL,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 700,
                completion_tokens: 50,
                total_tokens: 750,
                prompt_tokens_details: { cached_tokens: 650 },
              },
            })}\n\n`,
          );
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      if (noUsage) {
        res.end(
          JSON.stringify({
            id: "no-usage",
            model: MODEL,
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            timings: { cache_n: 600 },
          }),
        );
        return;
      }

      if (omitTotal || nullTotal) {
        res.end(
          JSON.stringify({
            id: "derived-total",
            model: MODEL,
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: {
              ...(nullTotal ? { total_tokens: null } : {}),
              prompt_tokens: 700,
              completion_tokens: 50,
              prompt_tokens_details: { cached_tokens: 650 },
            },
          }),
        );
        return;
      }

      if (useTimingsOnly) {
        res.end(
          JSON.stringify({
            id: "timings-only",
            model: MODEL,
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 700, completion_tokens: 50, total_tokens: 750 },
            timings: { cache_n: 650 },
          }),
        );
        return;
      }

      res.end(
        JSON.stringify({
          id: "cached-json",
          model: MODEL,
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 700,
            completion_tokens: 50,
            total_tokens: 750,
            prompt_tokens_details: { cached_tokens: 650 },
          },
        }),
      );
    });
  });

  return new Promise((resolve) => {
    upstream.listen(0, "127.0.0.1", () => {
      upstreamPort = (upstream.address() as { port: number }).port;
      resolve();
    });
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hs-tpm-cache-discount-"));
  initDb(join(dir, "test.db"));
  resetQuotaWindows();
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "2";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "400";
  process.env["HOMESERVER_OWNER_MAX_TOKENS"] = "400";
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "100";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000";
  process.env["HOMESERVER_REDEEM_RPM"] = "10000";
  process.env["HOMESERVER_REQUEST_LOG"] = "off";
  process.env["HOMESERVER_OWNER_REQUEST_LOG"] = "off";
  process.env["HOMESERVER_ACCESS_LOG"] = "off";
  process.env["HOMESERVER_DELEGATION_COST_LOG"] = "off";
  delete process.env["HOMESERVER_API_KEYS"];
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];

  const ks = await import("../src/homeserver/keystore.js");
  lookupKey = ks.lookupKey;

  const mintedOwner = ks.mintKey(
    { alias: "tpm-cache-owner", tier: "owner", credits: 10_000, tpm: 1_000, rpm: 100, dailyTokenBudget: 10_000 },
    LIMITS,
  );
  ownerKey = mintedOwner.plaintextKey;
  ownerAlias = mintedOwner.record.alias;

  const mintedGuest = ks.mintKey(
    { alias: "tpm-cache-guest", tier: "guest", credits: 10_000, tpm: 1_000, rpm: 100, dailyTokenBudget: 10_000 },
    LIMITS,
  );
  guestKey = mintedGuest.plaintextKey;
  guestAlias = mintedGuest.record.alias;

  const mintedDailyOwner = ks.mintKey(
    { alias: "tpm-cache-owner-daily", tier: "owner", credits: 10_000, tpm: 1_000, rpm: 100, dailyTokenBudget: 1_000 },
    { rpm: 100, tpm: 1_000, dailyTokenBudget: 1_000, maxParallel: 2 },
  );
  ownerDailyKey = mintedDailyOwner.plaintextKey;
  ownerDailyAlias = mintedDailyOwner.record.alias;

  const gateway = await import("../src/homeserver/gateway.js");
  const handle = await gateway.startGateway();
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

async function postChat(key: string, content: string, opts: { stream?: boolean; max_tokens?: number } = {}) {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "user", content }],
      max_tokens: opts.max_tokens ?? 300,
      ...(opts.stream ? { stream: true } : {}),
    }),
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function postMcpAsk(key: string, prompt: string, maxTokens = 300) {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "tpm-cache-ask",
      method: "tools/call",
      params: { name: "ask", arguments: { model: MODEL, prompt, max_tokens: maxTokens } },
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, any>;
}

describe("INFER-784 owner TPM prefix-cache discount (HTTP + MCP)", () => {
  it("discounts confirmed cached prompt tokens for owner chat (JSON, timings.cache_n, SSE) and MCP ask while keeping full credits & daily usage", async () => {
    resetQuotaWindows();

    // 1. Owner non-streaming chat: total=750, prompt=700, cached=650, completion=50 -> TPM=100 (not 750!)
    const r1 = await postChat(ownerKey, "hello world");
    expect(r1.status).toBe(200);
    const snap1 = snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    expect(snap1.tpmUsed).toBe(100);
    expect(snap1.rpmUsed).toBe(1);
    expect(snap1.dailyUsed).toBe(750);
    // Lifetime credits remain charged at full reported total_tokens (750).
    expect(lookupKey(ownerKey)?.creditsUsed).toBe(750);

    // 2. Owner streaming chat: total=750, cached=650 -> TPM += 100 (200 total, well under 1000 cap!)
    const r2 = await postChat(ownerKey, "stream hello", { stream: true });
    expect(r2.status).toBe(200);
    const snap2 = snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    expect(snap2.tpmUsed).toBe(200);
    expect(snap2.rpmUsed).toBe(2);
    expect(snap2.dailyUsed).toBe(1_500);

    // 3. Owner non-streaming chat with llama.cpp timings.cache_n fallback (no prompt_tokens_details)
    const r3 = await postChat(ownerKey, "USE_TIMINGS_CACHE_N");
    expect(r3.status).toBe(200);
    const snap3 = snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    expect(snap3.tpmUsed).toBe(300);
    expect(snap3.rpmUsed).toBe(3);

    // 4. Owner MCP ask with prompt_tokens_details.cached_tokens -> TPM += 100 (400 total)
    const r4 = await postMcpAsk(ownerKey, "mcp warm prompt");
    expect(r4.result.isError).toBe(false);
    const snap4 = snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    expect(snap4.tpmUsed).toBe(400);
    expect(snap4.rpmUsed).toBe(4);
    expect(snap4.dailyUsed).toBe(3_000);

    // 5. Owner MCP ask with timings.cache_n only -> TPM += 100 (500 total), structuredContent stays null
    const r5 = await postMcpAsk(ownerKey, "USE_TIMINGS_CACHE_N");
    expect(r5.result.isError).toBe(false);
    expect(r5.result.structuredContent.usage.cache_read_input_tokens).toBeNull();
    const snap5 = snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    expect(snap5.tpmUsed).toBe(500);
    expect(snap5.rpmUsed).toBe(5);
  });

  it("never discounts guest TPM even on identical high-cache-hit responses (abuse protection intact)", async () => {
    resetQuotaWindows();

    // Guest call 1: total=750, cached=650 -> guest MUST be charged full 750 in TPM window.
    const g1 = await postChat(guestKey, "guest prompt 1", { max_tokens: 300 });
    expect(g1.status).toBe(200);
    const snap = snapshotQuota(guestAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    expect(snap.tpmUsed).toBe(750);

    // Guest call 2: estimate > 300 + 750 > 1000 TPM cap -> MUST be refused with 429!
    const g2 = await postChat(guestKey, "guest prompt 2", { max_tokens: 300 });
    expect(g2.status).toBe(429);
    expect(g2.text).toContain("tpm");
  });

  it("still enforces the owner daily token budget on full tokens even after TPM cache discount", async () => {
    resetQuotaWindows();

    // Daily budget is 1000; first call uses 750 full tokens (only 100 in 60s TPM window).
    const first = await postChat(ownerDailyKey, "owner daily 1", { max_tokens: 300 });
    expect(first.status).toBe(200);
    const snap = snapshotQuota(ownerDailyAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 1_000 });
    expect(snap.tpmUsed).toBe(100);
    expect(snap.dailyUsed).toBe(750);

    // Second call fits easily in 60s TPM (100 + ~330 <= 1000) but exceeds daily budget (750 + ~330 > 1000) -> 429 daily!
    const second = await postChat(ownerDailyKey, "owner daily 2", { max_tokens: 300 });
    expect(second.status).toBe(429);
    expect(second.text).toContain("daily");
  });

  it("does not apply a cache discount when upstream omits usage and falls back to prompt estimate", async () => {
    resetQuotaWindows();
    const before = snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    const r = await postChat(ownerKey, "NO_USAGE_FALLBACK");
    expect(r.status).toBe(200);
    const after = snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 });
    const dailyDelta = after.dailyUsed - before.dailyUsed;
    // Even though timings.cache_n=600 was sent, there was no reported usage frame -> exact full estimate charged.
    expect(dailyDelta).toBeGreaterThan(0);
    expect(after.tpmUsed).toBe(dailyDelta);
  });

  it("derives totalTokens when non-streaming usage omits or nulls total_tokens, and handles split SSE usage/timings frames", async () => {
    resetQuotaWindows();

    const rOmit = await postChat(ownerKey, "OMIT_TOTAL_TOKENS");
    expect(rOmit.status).toBe(200);
    expect(snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 }).tpmUsed).toBe(100);

    const rNull = await postChat(ownerKey, "NULL_TOTAL_TOKENS");
    expect(rNull.status).toBe(200);
    expect(snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 }).tpmUsed).toBe(200);

    const rSplit = await postChat(ownerKey, "SPLIT_SSE_FRAMES", { stream: true });
    expect(rSplit.status).toBe(200);
    expect(snapshotQuota(ownerAlias, { rpm: 100, tpm: 1_000, dailyTokenBudget: 10_000 }).tpmUsed).toBe(300);
  });
});
