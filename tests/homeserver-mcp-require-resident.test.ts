import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initDb } from "../src/db.js";
import { lookupKey } from "../src/homeserver/keystore.js";
import { snapshotQuota } from "../src/homeserver/quota.js";

const DEFAULTS = { rpm: 1_000, tpm: 1_000_000, dailyTokenBudget: 100_000, maxParallel: 2 };
const MODEL = "mcp-require-resident-model";
const BLOCKER_MODEL = "mcp-require-resident-blocker";

let upstream: Server;
let upstreamPort = 0;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let ownerKey = "";
let runningEntries: Array<{ model: string; state: string; ttl?: number }> = [];
let runningStatus = 200;
let chatHits: string[] = [];
let blockerStarted: (() => void) | null = null;
let releaseBlocker: (() => void) | null = null;

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/running") {
      if (runningStatus !== 200) {
        res.writeHead(runningStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "running snapshot unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: runningEntries }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        object: "list",
        data: [
          { id: MODEL, object: "model" },
          { id: BLOCKER_MODEL, object: "model" },
        ],
      }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { model?: string };
      const model = body.model ?? "";
      chatHits.push(model);
      const reply = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "cmpl-require-resident",
          model,
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }));
      };
      if (model === BLOCKER_MODEL && releaseBlocker === null) {
        blockerStarted?.();
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }).then(reply);
        return;
      }
      reply();
    });
  });
  return new Promise((resolve) => {
    upstream.listen(0, "127.0.0.1", () => {
      upstreamPort = (upstream.address() as { port: number }).port;
      resolve();
    });
  });
}

async function rpc(method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const response = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ownerKey}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: "rr-test", method, params }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, any>;
}

async function ask(args: Record<string, unknown>): Promise<Record<string, any>> {
  return rpc("tools/call", { name: "ask", arguments: args });
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-mcp-require-resident-"));
  initDb(join(dir, "test.db"));
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "1";
  process.env["HOMESERVER_OWNER_QUEUE_MAX_MS"] = "5000";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "1000";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000000";
  process.env["HOMESERVER_REDEEM_RPM"] = "10000";
  process.env["HOMESERVER_REQUEST_LOG"] = "off";
  process.env["HOMESERVER_OWNER_REQUEST_LOG"] = "off";
  process.env["HOMESERVER_ACCESS_LOG"] = "off";
  process.env["HOMESERVER_DELEGATION_COST_LOG"] = "off";
  process.env["HOMESERVER_API_KEYS"] = "test-mcp-require-resident-static-20261219";
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];

  const { mintKey } = await import("../src/homeserver/keystore.js");
  ownerKey = mintKey({ alias: "mcp-require-resident-owner", tier: "owner" }, DEFAULTS).plaintextKey;

  const gateway = await import("../src/homeserver/gateway.js");
  const handle = await gateway.startGateway();
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  releaseBlocker?.();
  if (stopGateway) await stopGateway();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

beforeEach(() => {
  runningEntries = [];
  runningStatus = 200;
  chatHits = [];
  blockerStarted = null;
  releaseBlocker = null;
});

describe("MCP ask require_resident guard (INFER-648)", () => {
  it("advertises require_resident as an optional boolean in the ask tool schema", async () => {
    const body = await rpc("tools/list");
    const tools = body.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }>;
    const askTool = tools.find((tool) => tool.name === "ask");
    expect(askTool?.inputSchema.properties["require_resident"]).toMatchObject({ type: "boolean" });
    expect(askTool?.inputSchema.required ?? []).not.toContain("require_resident");
  });

  it("rejects non-boolean require_resident before any backend chat call", async () => {
    const body = await ask({ model: MODEL, prompt: "hi", require_resident: "yes" });
    expect(body.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "'require_resident' must be a boolean." }],
    });
    expect(chatHits).toEqual([]);
  });

  it("forwards ask when require_resident is true and the model is ready", async () => {
    runningEntries = [{ model: MODEL, state: "ready" }];
    const creditsBefore = lookupKey(ownerKey)!.creditsUsed;
    const body = await ask({ model: MODEL, prompt: "Reply OK", max_tokens: 16, require_resident: true });
    expect(body.result).toMatchObject({
      isError: false,
      structuredContent: { model: MODEL, text: "OK", truncated: false },
    });
    expect(chatHits).toEqual([MODEL]);
    expect(lookupKey(ownerKey)!.creditsUsed).toBe(creditsBefore + 6);
  });

  it("refuses unbilled without calling /chat/completions when require_resident is true and model is not ready", async () => {
    for (const entries of [[], [{ model: MODEL, state: "loading" }]]) {
      runningEntries = entries;
      const creditsBefore = lookupKey(ownerKey)!.creditsUsed;
      const quotaBefore = snapshotQuota("mcp-require-resident-owner", DEFAULTS);
      const body = await ask({ model: MODEL, prompt: "Reply OK", max_tokens: 16, require_resident: true });
      expect(body.result).toMatchObject({
        isError: true,
        _meta: { m5_code: "not_resident", retryable: false },
      });
      expect(chatHits).toEqual([]);
      expect(lookupKey(ownerKey)!.creditsUsed).toBe(creditsBefore);
      expect(snapshotQuota("mcp-require-resident-owner", DEFAULTS).dailyUsed).toBe(quotaBefore.dailyUsed);
    }
  });

  it("re-checks residency after admission so a model unloaded while queued is never cold-loaded", async () => {
    runningEntries = [
      { model: BLOCKER_MODEL, state: "ready" },
      { model: MODEL, state: "ready" },
    ];
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    blockerStarted = markStarted;

    const creditsBefore = lookupKey(ownerKey)!.creditsUsed;
    const quotaBefore = snapshotQuota("mcp-require-resident-owner", DEFAULTS);

    const first = ask({ model: BLOCKER_MODEL, prompt: "hold slot", max_tokens: 16 });
    await started;

    const second = ask({ model: MODEL, prompt: "Reply OK", max_tokens: 16, require_resident: true });
    // Model becomes non-resident while `second` waits behind `first` in the serial admission queue.
    await new Promise((resolve) => setTimeout(resolve, 25));
    runningEntries = [{ model: BLOCKER_MODEL, state: "ready" }];
    releaseBlocker?.();

    const [firstBody, secondBody] = await Promise.all([first, second]);
    expect(firstBody.result.isError).toBe(false);
    expect(secondBody.result).toMatchObject({
      isError: true,
      _meta: { m5_code: "not_resident", retryable: false },
    });
    expect(chatHits).toEqual([BLOCKER_MODEL]);
    expect(lookupKey(ownerKey)!.creditsUsed).toBe(creditsBefore + 6);
    expect(snapshotQuota("mcp-require-resident-owner", DEFAULTS).dailyUsed).toBe(quotaBefore.dailyUsed + 6);
  });

  it("fails closed without calling /chat/completions when /running cannot be observed", async () => {
    runningStatus = 503;
    const creditsBefore = lookupKey(ownerKey)!.creditsUsed;
    const body = await ask({ model: MODEL, prompt: "Reply OK", max_tokens: 16, require_resident: true });
    expect(body.result).toMatchObject({
      isError: true,
      _meta: {
        m5_code: "upstream_error",
        reason: "upstream_connection_failed",
        layer: "model_backend",
        retryable: true,
      },
    });
    expect(chatHits).toEqual([]);
    expect(lookupKey(ownerKey)!.creditsUsed).toBe(creditsBefore);
  });

  it("keeps existing behaviour when require_resident is omitted and model is not resident", async () => {
    runningEntries = [];
    const body = await ask({ model: MODEL, prompt: "Reply OK", max_tokens: 16 });
    expect(body.result).toMatchObject({
      isError: false,
      structuredContent: { model: MODEL, text: "OK", truncated: false },
    });
    expect(chatHits).toEqual([MODEL]);
  });
});
