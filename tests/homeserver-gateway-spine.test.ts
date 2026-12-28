import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getDb, initDb } from "../src/db.js";
import {
  EXPOSURE_RECEIPT_SCHEMA_VERSION,
  EXPOSURE_RECEIPT_CONTRACT_VERSION,
  SUBSCRIPTION_NOT_INDEPENDENT_NOTE,
  type ExposureReceiptEnvelope,
} from "../src/homeserver/exposure-receipt-schema.js";
import type { HostMemoryReadResult } from "../src/homeserver/host-memory-admission.js";
import { SYSTEMONE_MAX_BODY_BYTES } from "../src/homeserver/systemone-request.js";

// The gateway reads config from env at startGateway() time. We must set env BEFORE
// importing config/gateway, and isolate the DB before any keystore call. Tests drive a
// mock "LM Studio" upstream whose behaviour (stall / capture body / 404) is controllable.

let upstream: Server;
let upstreamPort = 0;
let mockMode: "systemone-llama-context" | "systemone-batch" | "systemone-context" | "systemone-busy" | "systemone-timeout" | "systemone-unsafe400" | "systemone-bad-billing" | "ok" | "stall" | "queued-disconnect" | "notfound" | "sse" | "error500" | "embedding-error500" | "embedding-error413" | "embedding-stall" | "format500" | "nonjson" | "sse-partial-usage" | "reset" | "length" | "systemone-malformed" | "systemone-choice" | "systemone-choice-malformed" | "systemone-list" | "embedding-malformed" | "embedding-list" | "embedding-list-absent" | "clef-running" | "qwen-list" | "validrunning" = "ok";
let lastUpstreamBody = "";
let upstreamInferenceRequestCount = 0;
let upstreamModelRequestCount = 0;
let releaseStall: (() => void) | null = null;
let hostMemoryAvailableGib = 90;
// Keep this below HOMESERVER_OWNER_QUEUE_MAX_MS (3000ms in this file): a wrongly queued owner
// must NOT be able to "pass" by timing out while we still hold the only slot.
const BUSY_RECOVERY_SETTLE_BUDGET_MS = 2_500;

async function settlesWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
  pollMs = 10,
): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const deadline = Date.now() + timeoutMs;
  while (!settled && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(pollMs, deadline - Date.now()))));
  }
  return settled;
}

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      if (req.url?.endsWith("/chat/completions") || req.url?.endsWith("/systemone") || req.url?.endsWith("/embeddings") || req.url?.endsWith("/api/chat")) upstreamInferenceRequestCount += 1;
      lastUpstreamBody = Buffer.concat(chunks).toString("utf-8");
      if (req.url === "/v1/models") upstreamModelRequestCount += 1;
      if ((mockMode === "validrunning" || mockMode === "queued-disconnect" || mockMode === "systemone-list" || mockMode === "embedding-list" || mockMode === "embedding-list-absent" || mockMode === "clef-running" || mockMode === "qwen-list") && req.url === "/running") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ running: mockMode === "systemone-list" || mockMode === "embedding-list" ? [] : [
          { model: mockMode === "clef-running" ? "clef-flash" : mockMode === "qwen-list" ? "qwen3-30b-instruct" : "m1",
            state: "ready", cmd: "-c 8192", proxy: "", ttl: 1800 },
        ] }));
        return;
      }
      if ((mockMode === "systemone-list" || mockMode === "embedding-list" || mockMode === "embedding-list-absent" || mockMode === "embedding-error500" || mockMode === "embedding-error413" || mockMode === "embedding-stall" || mockMode === "embedding-malformed" || mockMode === "clef-running" || mockMode === "qwen-list") && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1" }, { id: mockMode === "embedding-list-absent" ? "other" : mockMode.startsWith("embedding-") ? "embeddinggemma-2" : mockMode === "qwen-list" ? "qwen3-30b-instruct" : "clef-flash",
          ...(mockMode === "embedding-list" ? { architecture: { input_modalities: ["text", "image", "audio", "video"] } } : {}) }] }));
        return;
      }
      if (mockMode === "notfound") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model not found" } }));
        return;
      }
      if (mockMode === "error500" || (mockMode === "embedding-error500" && req.url?.endsWith("/embeddings"))) {
        // An upstream failure AFTER a successful 200-route lookup (i.e. not a 404). Carries a
        // usage frame in the body to prove the gateway does NOT read it on a non-2xx (Fix #1).
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom" }, usage: { total_tokens: 9999 } }));
        return;
      }
      if (mockMode === "embedding-error413" && req.url?.endsWith("/embeddings")) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "do not relay this upstream message" } }));
        return;
      }
      if (mockMode === "format500" && req.url?.endsWith("/chat/completions")) {
        // The first local inference reaches upstream, then the retry admission observes the
        // deliberately lowered snapshot and refuses. This exercises the stamped claim boundary
        // after an inference attempt without contacting a live model service.
        hostMemoryAvailableGib = 10;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "does not match the expected peg-native format" } }));
        return;
      }
      if (mockMode === "reset") {
        // Abruptly destroy the socket so the gateway's fetch() rejects (timeout / connection
        // reset / stream error) AFTER admission — exercises C2 (no billing on a failed call).
        req.socket.destroy();
        return;
      }
      if (mockMode === "nonjson") {
        // A 2xx with a non-JSON body — no usage frame is readable (Fix #1).
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("not json at all");
        return;
      }
      if (mockMode === "sse") {
        // Emit a tiny SSE stream ending with a usage frame + [DONE].
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"id":"x","choices":[{"delta":{"content":"he"}}]}\n\n');
        res.write('data: {"id":"x","choices":[{"delta":{"content":"llo"}}]}\n\n');
        res.write('data: {"id":"x","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (mockMode === "sse-partial-usage") {
        // A usage frame with prompt/completion counts but no total_tokens.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"id":"x","choices":[{"delta":{"content":"hello"}}]}\n\n');
        res.write('data: {"id":"x","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (mockMode === "stall" || (mockMode === "queued-disconnect" && upstreamInferenceRequestCount === 1)) {
        await new Promise<void>((resolve) => {
          releaseStall = resolve;
        });
      }
      if (req.url?.endsWith("/api/chat")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: { content: "synthetic" }, prompt_eval_count: 3, eval_count: 4 }));
        return;
      }
      if (mockMode === "embedding-stall" && req.url?.endsWith("/embeddings")) {
        await new Promise<void>((resolve) => { releaseStall = resolve; });
      }
      if (mockMode === "length") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-length",
            choices: [{ message: { role: "assistant", content: "" }, finish_reason: "length" }],
            usage: { prompt_tokens: 5, completion_tokens: 64, total_tokens: 69 },
          })
        );
        return;
      }
      if (req.url?.endsWith("/systemone")) {
        if (["systemone-context", "systemone-llama-context", "systemone-busy", "systemone-timeout", "systemone-unsafe400"].includes(mockMode)) {
          res.writeHead(mockMode === "systemone-busy" ? 503 : mockMode === "systemone-timeout" ? 504 : 400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: mockMode === "systemone-context" ? "context_length_exceeded" : "secret-backend-detail", type: mockMode === "systemone-llama-context" ? "exceed_context_size_error" : "server_error", message: "/private/model/prompt" } }));
          return;
        }
        // Pinned llama.cpp d8123504 rejects a non-splittable decision prompt above n_ubatch with HTTP 500
        // server_error before its context check (INFER-509). Bodies mirror format_error_response.
        const ubatch: Record<string, [number, string, string]> = {
          "systemone-clef-ubatch": [500, "application/json; charset=utf-8",
            JSON.stringify({ error: { code: 500, message: "input (8590 tokens) is too large to process. increase the physical batch size (current batch size: 8192)", type: "server_error" } })],
          "systemone-ubatch-within-contract": [500, "application/json; charset=utf-8",
            JSON.stringify({ error: { code: 500, message: "input (5000 tokens) is too large to process. increase the physical batch size (current batch size: 4096)", type: "server_error" } })],
          "systemone-server500": [500, "application/json; charset=utf-8",
            JSON.stringify({ error: { code: 500, message: "/private/model/prompt failed", type: "server_error" } })],
          "systemone-ubatch-html": [500, "text/html",
            "<html>input (8590 tokens) is too large to process. increase the physical batch size (current batch size: 8192) /private/model/prompt</html>"],
          "systemone-ubatch-batch-below-contract": [500, "application/json",
            JSON.stringify({ error: { code: 500, message: "input (9000 tokens) is too large to process. increase the physical batch size (current batch size: 8191)", type: "server_error" } })],
          "systemone-ubatch-at-contract": [500, "application/json",
            JSON.stringify({ error: { code: 500, message: "input (8192 tokens) is too large to process. increase the physical batch size (current batch size: 8192)", type: "server_error" } })],
          "systemone-ubatch-just-over": [500, "application/json",
            JSON.stringify({ error: { code: 500, message: "input (8193 tokens) is too large to process. increase the physical batch size (current batch size: 8192)", type: "server_error" } })],
          "systemone-ubatch-trailing": [500, "application/json",
            JSON.stringify({ error: { code: 500, message: "input (8590 tokens) is too large to process. increase the physical batch size (current batch size: 8192) /private/model/prompt", type: "server_error" } })],
          "systemone-ubatch-oversized": [500, "application/json",
            JSON.stringify({ error: { code: 500, message: "input (8590 tokens) is too large to process. increase the physical batch size (current batch size: 8192)", type: "server_error", detail: "x".repeat(5000) } })],
          "systemone-ubatch-wrongtype": [500, "application/json",
            JSON.stringify({ error: { code: 500, message: "input (8590 tokens) is too large to process. increase the physical batch size (current batch size: 8192)", type: "invalid_request_error" } })],
        };
        if (ubatch[mockMode]) {
          const [status, type, body] = ubatch[mockMode]!;
          res.writeHead(status, { "content-type": type });
          res.end(body);
          return;
        }
        if (mockMode === "systemone-batch" || mockMode === "systemone-bad-billing") {
          const body = JSON.parse(lastUpstreamBody) as { questions: Record<string, unknown> };
          const n = Object.keys(body.questions).length;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ answers: Object.fromEntries(Object.keys(body.questions).map(key => [key, { type: "noul", noul: 0.8 }])),
            usage: { input_tokens: n * 100, output_tokens: 0, shared_prefix_tokens: 60,
              billable_input_tokens: mockMode === "systemone-bad-billing" ? 1 : n * 100 - (n - 1) * 60 } }));
          return;
        }
        const choice = mockMode === "systemone-choice" || mockMode === "systemone-choice-malformed";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          answers: choice
            ? {
                route: {
                  type: "choice",
                  choice: "billing",
                  probabilities: mockMode === "systemone-choice-malformed"
                    ? ["billing", "support"]
                    : { billing: 0.9, support: 0.1 },
                  confidence: 0.8,
                },
              }
            : { urgent: { type: "noul", noul: mockMode === "systemone-malformed" ? 2 : 0.92 } },
          usage: { input_tokens: choice ? 24 : 18, output_tokens: 0 },
        }));
        return;
      }
      if (req.url?.endsWith("/embeddings")) {
        const body = JSON.parse(lastUpstreamBody) as { input: string | string[] };
        const count = Array.isArray(body.input) ? body.input.length : 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          object: "list", model: "embeddinggemma-2",
          data: Array.from({ length: count }, (_, index) => ({
            object: "embedding", index,
            embedding: Array.from({ length: mockMode === "embedding-malformed" ? 767 : 768 }, (_, i) => i === 0 ? 3 : i === 1 ? 4 : 0),
          })),
          usage: { prompt_tokens: 3, total_tokens: 3 },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(mockMode === "queued-disconnect"
        ? {
            id: "cmpl-disconnect",
            choices: [{ message: { role: "assistant", content: "synthetic" } }],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          }
        : {
            id: "cmpl-1",
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }));
    });
  });
  return new Promise((resolve) => upstream.listen(0, "127.0.0.1", () => {
    upstreamPort = (upstream.address() as { port: number }).port;
    resolve();
  }));
}

let startGateway: typeof import("../src/homeserver/gateway.js").startGateway;
let mintKey: typeof import("../src/homeserver/keystore.js").mintKey;
let lookupKey: typeof import("../src/homeserver/keystore.js").lookupKey;
let recordCreditUsage: typeof import("../src/homeserver/keystore.js").recordUsage;
let loadConfig: typeof import("../src/homeserver/config.js").loadConfig;
let resetConfig: typeof import("../src/homeserver/config.js").resetConfig;
let resetQuotaWindows: typeof import("../src/homeserver/quota.js").resetQuotaWindows;
let taskTextFingerprint: typeof import("../src/homeserver/task-exposure.js").taskTextFingerprint;
let taskFingerprintVersion: typeof import("../src/homeserver/task-exposure.js").TASK_FINGERPRINT_VERSION;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;

function memoryComposition() {
  return {
    hostMemoryAdmissionDependencies: {
      getRunning: async () => [],
      readMemory: async (): Promise<HostMemoryReadResult> => ({
        ok: true,
        memory: {
          memTotalBytes: 100 * 1024 ** 3,
          memAvailableBytes: hostMemoryAvailableGib * 1024 ** 3,
          cmaFreeBytes: null,
          gttUsedBytes: null,
          gttTotalBytes: null,
        },
      }),
      log: () => {},
      // INFER-352: a reset upstream call keeps its start lease until the deadline; these tests
      // share one gateway and are not about leases, so leases expire at once here.
      leaseTtlMs: 1,
    },
  };
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-spine-test-"));
  initDb(join(dir, "test.db"));
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "1";
  process.env["HOMESERVER_OWNER_QUEUE_MAX_MS"] = "3000";
  process.env["HOMESERVER_BUSY_RETRY_AFTER_S"] = "2";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_OWNER_MAX_TOKENS"] = "262144";
  process.env["HOMESERVER_SYSTEMONE_MODELS"] = "clef-flash,bespoke-nimble-9b";
  process.env["HOMESERVER_ORIN_URL"] = `http://127.0.0.1:${upstreamPort}`;
  process.env["HOMESERVER_ORIN_MODEL"] = "qwen2.5-coder:3b";
  process.env["HOMESERVER_EMBEDDING_MODELS"] = "embeddinggemma-2";
  process.env["HOMESERVER_EMBEDDING_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_EMBEDDING_MEDIA_ENABLED"] = "true";
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "1000";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000000";
  process.env["HOMESERVER_HOST_MEMORY_ADMISSION"] = "enforce";
  process.env["HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"] =
    "m1=60,m2=60,clef-flash=20,bespoke-nimble-9b=20,qwen3-30b-instruct=60,vibethinker-3b=60,gpt-oss-120b=60,qwen35-122b-a10b=60,qwen3-coder-next-80b=60";
  process.env["HOMESERVER_HOST_MEMORY_RETRY_AFTER_SECONDS"] = "7";
  process.env["HOMESERVER_REVIEW_CASCADE"] = "shadow";
  process.env["HOMESERVER_REVIEW_CASCADE_GPT_MODEL"] = "gpt-oss-120b";
  process.env["HOMESERVER_REVIEW_CASCADE_QWEN_MODEL"] = "qwen35-122b-a10b";
  process.env["HOMESERVER_REVIEW_CASCADE_TASK_TYPES"] = "code-review";
  // Bootstrap admin via the legacy static admin key so we can mint store keys over HTTP.
  process.env["HOMESERVER_ADMIN_API_KEYS"] = "admin-static-key";
  process.env["HOMESERVER_API_KEYS"] = "legacy-user-key";

  const gw = await import("../src/homeserver/gateway.js");
  const ks = await import("../src/homeserver/keystore.js");
  const cfgMod = await import("../src/homeserver/config.js");
  const q = await import("../src/homeserver/quota.js");
  const exposure = await import("../src/homeserver/task-exposure.js");
  startGateway = gw.startGateway;
  mintKey = ks.mintKey;
  lookupKey = ks.lookupKey;
  recordCreditUsage = ks.recordUsage;
  loadConfig = cfgMod.loadConfig;
  resetQuotaWindows = q.resetQuotaWindows;
  resetConfig = cfgMod.resetConfig;
  taskTextFingerprint = exposure.taskTextFingerprint;
  taskFingerprintVersion = exposure.TASK_FINGERPRINT_VERSION;

  const handle = await startGateway(memoryComposition());
  // startGateway resolves with a stop handle + the bound port (spec: returns control).
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => upstream.close(() => r()));
  delete process.env["HOMESERVER_HOST_MEMORY_ADMISSION"];
  delete process.env["HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"];
  delete process.env["HOMESERVER_HOST_MEMORY_RETRY_AFTER_SECONDS"];
  delete process.env["HOMESERVER_ORIN_URL"];
  delete process.env["HOMESERVER_ORIN_MODEL"];
});

beforeEach(() => {
  mockMode = "ok";
  releaseStall = null;
  upstreamInferenceRequestCount = 0;
  upstreamModelRequestCount = 0;
  hostMemoryAvailableGib = 90;
  resetQuotaWindows();
});

function url(path: string): string {
  return `http://127.0.0.1:${gatewayPort}${path}`;
}

async function chat(token: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], ...body }),
  });
}

function tableCount(table: string): number {
  const present = getDb().prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (present === undefined) return 0;
  return (getDb().prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

const ADMIN = "admin-static-key";
const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 1 };

async function restartGatewayWithHostMemory(mode: "off" | "enforce"): Promise<void> {
  if (stopGateway !== null) {
    const stop = stopGateway;
    stopGateway = null;
    await stop();
  }
  process.env["HOMESERVER_HOST_MEMORY_ADMISSION"] = mode;
  resetConfig();
  const handle = await startGateway(memoryComposition());
  gatewayPort = handle.port;
  stopGateway = handle.stop;
}

async function gatewayAdmissionSnapshot(): Promise<{ inflight: number; ownerQueued: number }> {
  const response = await fetch(url("/admin/maintenance"), {
    headers: { authorization: `Bearer ${ADMIN}` },
  });
  expect(response.status).toBe(200);
  return await response.json() as { inflight: number; ownerQueued: number };
}

async function waitForGatewayAdmission(
  predicate: (snapshot: { inflight: number; ownerQueued: number }) => boolean,
  timeoutMs = 1_500,
): Promise<{ inflight: number; ownerQueued: number }> {
  const deadline = Date.now() + timeoutMs;
  let snapshot = await gatewayAdmissionSnapshot();
  while (!predicate(snapshot) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    snapshot = await gatewayAdmissionSnapshot();
  }
  expect(predicate(snapshot), `admission snapshot did not reach the expected state: ${JSON.stringify(snapshot)}`).toBe(true);
  return snapshot;
}

function systemOneBodyAtBytes(targetBytes: number): { value: Record<string, unknown>; raw: string } {
  const value: Record<string, unknown> = {
    model: "clef-flash",
    state: "x",
    questions: { urgent: { type: "noul", instructions: "Is this urgent?" } },
  };
  const baseBytes = Buffer.byteLength(JSON.stringify(value));
  value.state = "x".repeat(targetBytes - baseBytes + 1);
  const raw = JSON.stringify(value);
  expect(Buffer.byteLength(raw)).toBe(targetBytes);
  return { value, raw };
}

function postChunkedSystemOne(raw: string, token: string): Promise<{ status: number }> {
  const target = new URL(url("/v1/systemone"));
  return new Promise((resolve, reject) => {
    const req = httpRequest(target, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    }, (res) => {
      res.resume();
      res.once("end", () => resolve({ status: res.statusCode ?? 0 }));
    });
    req.once("error", reject);
    req.write(raw.slice(0, 4096));
    req.end(raw.slice(4096));
  });
}

async function makeStampedDelegateRequest(owner: { plaintextKey: string }): Promise<{
  principalId: string;
  stamp: Record<string, any>;
  requestBody: Record<string, any>;
}> {
  const principalId = lookupKey(owner.plaintextKey)!.alias;
  const preflightResponse = await fetch(url("/v1/capabilities/learning-task"), {
    headers: { authorization: `Bearer ${owner.plaintextKey}` },
  });
  expect(preflightResponse.status).toBe(200);
  const advertisement = await preflightResponse.json() as Record<string, unknown> & {
    advertised_at: string;
    capabilities: unknown;
  };
  const requestFixture = JSON.parse(readFileSync(
    new URL("./fixtures/hugin-learning-task-request-v1.json", import.meta.url),
    "utf8",
  )) as {
    prompt: string;
    taskType: string;
    huginTaskIdentity: Record<string, any>;
    learningTaskStamp: Record<string, any>;
  };
  const stamp = structuredClone(requestFixture.learningTaskStamp);
  const advertisedMs = Date.parse(advertisement.advertised_at);
  stamp.task_instance_id = `task-${randomUUID()}`;
  stamp.attempt_id = "attempt-1";
  stamp.idempotency_key = `opaque:${randomUUID()}`;
  stamp.request_id = `opaque:${randomUUID()}`;
  stamp.expected_transport_principal_id = principalId;
  stamp.source.created_at = new Date(advertisedMs - 3_000).toISOString();
  stamp.source.accepted_at = new Date(advertisedMs - 2_000).toISOString();
  stamp.preflight.request.request_id = `opaque:${randomUUID()}`;
  stamp.preflight.request.requested_at = new Date(advertisedMs - 1_000).toISOString();
  stamp.preflight.response = advertisement;
  stamp.stamped_at = advertisement.advertised_at;
  return {
    principalId,
    stamp,
    requestBody: {
      ...structuredClone(requestFixture),
      modelId: "m1",
      maxTokens: 16,
      learningTaskStamp: stamp,
    },
  };
}

describe("gateway spine — HTTP integration", () => {
  const decisionCall = (token: string, body: unknown) => fetch(url("/v1/systemone"), {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const decisionBody = (count = 1, model = "bespoke-nimble-9b") => ({ model, state: "shared state",
    questions: Object.fromEntries(Array.from({ length: count }, (_, i) => [`q${i}`, { type: "noul", instructions: "Urgent?" }])) });

  it.each([7, 8, 16])("admits %i bounded Nimble questions and separates credits from compute quota", async count => {
    mockMode = "systemone-batch";
    const key = mintKey({ alias: `bounded-${randomUUID()}`, tier: "guest", modelAllowList: ["bespoke-nimble-9b"],
      creditLimit: 1000000, tpm: 60000 }, DEFAULTS);
    const body = { ...decisionBody(count), input_token_limit: 2048 };
    const result = await decisionCall(key.plaintextKey, body);
    expect(result.status).toBe(200);
    const billable = count * 100 - (count - 1) * 60;
    expect(await result.json()).toMatchObject({ usage: { input_tokens: count * 100, billable_input_tokens: billable } });
    expect(JSON.parse(lastUpstreamBody)).toEqual(body);
    expect(lookupKey(key.plaintextKey)!.creditsUsed).toBe(billable);
    const me = await (await fetch(url("/portal/me"), { headers: { authorization: `Bearer ${key.plaintextKey}` } })).json() as any;
    expect(me.quota.snapshot.tpmUsed).toBe(count * 100);
    expect(me.credits.remaining).toBe(1000000 - billable);
    expect(me.systemOne.models.map((m: any) => m.model)).toEqual(["bespoke-nimble-9b"]);
  });

  it("rejects a request larger than the whole quota allowance before reservation or inference", async () => {
    const key = mintKey({ alias: `impossible-${randomUUID()}`, tier: "guest", modelAllowList: ["bespoke-nimble-9b"],
      creditLimit: 1000000, tpm: 60000 }, DEFAULTS);
    const result = await decisionCall(key.plaintextKey, decisionBody(8));
    expect(result.status).toBe(400);
    expect((await result.json() as any).error.code).toBe("request_exceeds_quota");
    expect(result.headers.get("retry-after")).toBeNull();
    expect(upstreamInferenceRequestCount).toBe(0);
    expect(lookupKey(key.plaintextKey)!.creditsUsed).toBe(0);
  });

  it.each([
    ["systemone-context", 400, "context_length_exceeded"], ["systemone-llama-context", 400, "context_length_exceeded"], ["systemone-busy", 503, "server_busy"],
    ["systemone-timeout", 504, "upstream_timeout"], ["systemone-unsafe400", 502, "upstream_unavailable"],
    ["systemone-bad-billing", 502, "upstream_unavailable"],
  ] as const)("sanitizes %s with no credit or token charge", async (mode, status, code) => {
    mockMode = mode;
    const key = mintKey({ alias: `failure-${randomUUID()}`, tier: "guest", modelAllowList: ["bespoke-nimble-9b"], creditLimit: 100000 }, DEFAULTS);
    const result = await decisionCall(key.plaintextKey, { ...decisionBody(3), input_token_limit: 2048 });
    expect(result.status).toBe(status);
    const text = await result.text();
    expect(JSON.parse(text).error.code).toBe(code);
    expect(text).not.toContain("/private/model/prompt");
    if (status === 400) {
      const row = getDb().prepare("SELECT outcome FROM request_log WHERE alias = ? AND route = '/v1/systemone' ORDER BY rowid DESC LIMIT 1")
        .get(key.record.alias) as { outcome: string };
      expect(row.outcome).toBe("bad_request");
    }
    expect(lookupKey(key.plaintextKey)!.creditsUsed).toBe(0);
    const me = await (await fetch(url("/portal/me"), { headers: { authorization: `Bearer ${key.plaintextKey}` } })).json() as any;
    expect(me.quota.snapshot.tpmUsed).toBe(0);
    if (status === 503 || status === 504) expect(result.headers.get("retry-after")).toBe("2");
  });

  it.each([
    ["systemone-clef-ubatch", 400, "context_length_exceeded"],
    ["systemone-ubatch-within-contract", 502, "upstream_unavailable"],
    ["systemone-server500", 502, "upstream_unavailable"],
    ["systemone-ubatch-html", 502, "upstream_unavailable"],
    ["systemone-ubatch-wrongtype", 502, "upstream_unavailable"],
    ["systemone-ubatch-batch-below-contract", 502, "upstream_unavailable"],
    ["systemone-ubatch-at-contract", 502, "upstream_unavailable"],
    ["systemone-ubatch-just-over", 400, "context_length_exceeded"],
    ["systemone-ubatch-trailing", 502, "upstream_unavailable"],
    ["systemone-ubatch-oversized", 502, "upstream_unavailable"],
    ["nimble:systemone-clef-ubatch", 502, "upstream_unavailable"],
  ] as const)("maps upstream %s to a closed %i without leaking upstream text or charging", async (mode, status, code) => {
    const [model, scenario] = mode.startsWith("nimble:") ? ["bespoke-nimble-9b", mode.slice(7)] : ["clef-flash", mode];
    mockMode = scenario;
    const key = mintKey({ alias: `clef-overflow-${randomUUID()}`, tier: "guest", modelAllowList: [model], creditLimit: 100000 }, DEFAULTS);
    const before = upstreamInferenceRequestCount;
    const result = await decisionCall(key.plaintextKey, model === "clef-flash" ? decisionBody(1, model) : { ...decisionBody(1, model), input_token_limit: 2048 });
    expect(upstreamInferenceRequestCount).toBe(before + 1); // the mocked upstream response was actually exercised
    expect(result.status).toBe(status);
    const text = await result.text();
    const error = JSON.parse(text).error;
    expect(error.code).toBe(code);
    expect(text).not.toContain("/private/model/prompt");
    expect(text).not.toContain("physical batch size");
    expect(result.headers.get("retry-after")).toBeNull();
    if (status === 400) {
      expect(error.type).toBe("invalid_request_error");
      const row = getDb().prepare("SELECT outcome FROM request_log WHERE alias = ? AND route = '/v1/systemone' ORDER BY rowid DESC LIMIT 1")
        .get(key.record.alias) as { outcome: string };
      expect(row.outcome).toBe("bad_request");
    }
    expect(lookupKey(key.plaintextKey)!.creditsUsed).toBe(0);
    const me = await (await fetch(url("/portal/me"), { headers: { authorization: `Bearer ${key.plaintextKey}` } })).json() as any;
    expect(me.quota.snapshot.tpmUsed).toBe(0);
  });

  it("does not count a Clef context overflow toward the per-model failure pause", async () => {
    mockMode = "systemone-clef-ubatch";
    const key = mintKey({ alias: `clef-overflow-pause-${randomUUID()}`, tier: "guest", modelAllowList: ["clef-flash"], creditLimit: 100000 }, DEFAULTS);
    // The pause opens after three counted failures; four overflows must all still reach upstream.
    const before = upstreamInferenceRequestCount;
    for (let i = 0; i < 4; i++) {
      const r = await decisionCall(key.plaintextKey, decisionBody(1, "clef-flash"));
      expect((await r.json() as any).error.code).toBe("context_length_exceeded");
    }
    expect(upstreamInferenceRequestCount).toBe(before + 4);
  });

  it("pauses repeated System One failures only for the affected key/model", async () => {
    mockMode = "systemone-busy";
    const a = mintKey({ alias: `backoff-a-${randomUUID()}`, tier: "guest", modelAllowList: ["bespoke-nimble-9b"], creditLimit: 100000 }, DEFAULTS);
    const b = mintKey({ alias: `backoff-b-${randomUUID()}`, tier: "guest", modelAllowList: ["bespoke-nimble-9b"], creditLimit: 100000 }, DEFAULTS);
    for (let i = 0; i < 3; i++) expect((await decisionCall(a.plaintextKey, decisionBody())).status).toBe(503);
    const calls = upstreamInferenceRequestCount;
    const blocked = await decisionCall(a.plaintextKey, decisionBody());
    expect((await blocked.json() as any).error.code).toBe("model_temporarily_unavailable");
    expect(upstreamInferenceRequestCount).toBe(calls);
    expect((await decisionCall(b.plaintextKey, decisionBody())).status).toBe(503);
    expect(upstreamInferenceRequestCount).toBe(calls + 1);
  });

  it("authorizes audited top-ups only for admin and replays receipts without double credit", async () => {
    const key = mintKey({ alias: `topup-http-${randomUUID()}`, tier: "guest", creditLimit: 100 }, DEFAULTS);
    const requestId = `topup-${randomUUID()}`;
    const topup = (token: string, amount = 50) => fetch(url("/admin/keys/credits/topup"), { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ alias: key.record.alias, amount, requestId }) });
    expect((await topup(key.plaintextKey)).status).toBe(403);
    const agent = mintKey({ alias: `topup-agent-${randomUUID()}`, tier: "owner", scope: "agent" }, DEFAULTS);
    expect((await topup(agent.plaintextKey)).status).toBe(403);
    expect((await topup("not-a-key")).status).toBe(401);
    const result = await topup("admin-static-key");
    expect(result.status).toBe(200); expect(result.headers.get("cache-control")).toBe("no-store");
    const receipt = await result.json();
    expect(await (await topup("admin-static-key")).json()).toEqual(receipt);
    expect((await topup("admin-static-key", 60)).status).toBe(409);
    expect(lookupKey(key.plaintextKey)!.creditLimit).toBe(150);
    expect(JSON.stringify(receipt)).not.toContain(key.plaintextKey);
  });
  it("returns only an advisory quota shape for shared static keys", async () => {
    const result = await fetch(url("/portal/me"), { headers: { authorization: "Bearer legacy-user-key" } });
    expect(result.status).toBe(200);
    expect((await result.json() as any).quota).toEqual({ scope: "shared_static_tier", snapshot: null,
      advisory: true, includesReservations: true });
  });
  it("serves EmbeddingGemma through explicit guest grants, validates vectors, and meters actual usage", async () => {
    mockMode = "embedding-list";
    const scoped = mintKey({ alias: `embedding-${randomUUID()}`, tier: "guest",
      modelAllowList: ["embeddinggemma-2"], creditLimit: 1_000 }, DEFAULTS);
    const unscoped = mintKey({ alias: `embedding-open-${randomUUID()}`, tier: "guest" }, DEFAULTS);
    const body = { model: "embeddinggemma-2", input: ["hello", "world"], dimensions: 128 };
    const call = (token: string | null, payload: unknown) => fetch(url("/v1/embeddings"), {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
    });

    expect((await call(null, body)).status).toBe(401);
    expect((await call(unscoped.plaintextKey, body)).status).toBe(403);
    expect((await call(scoped.plaintextKey, { ...body, input: [] })).status).toBe(400);
    expect(upstreamInferenceRequestCount).toBe(0);

    const success = await call(scoped.plaintextKey, body);
    expect(success.status).toBe(200);
    const payload = await success.json() as { data: Array<{ index: number; embedding: number[] }>; usage: { total_tokens: number } };
    expect(payload.data.map((item) => item.index)).toEqual([0, 1]);
    expect(payload.data[0]!.embedding).toHaveLength(128);
    expect(payload.data[0]!.embedding.slice(0, 2)).toEqual([0.6, 0.8]);
    expect(payload.usage.total_tokens).toBe(3);
    expect(JSON.parse(lastUpstreamBody)).toEqual({ model: "embeddinggemma-2", input: body.input, encoding_format: "float" });
    expect(lookupKey(scoped.plaintextKey)!.creditsUsed).toBe(3);

    expect((await chat(scoped.plaintextKey, { model: "embeddinggemma-2" })).status).toBe(400);
    expect(upstreamInferenceRequestCount).toBe(1);

    mockMode = "embedding-error500";
    expect((await call(scoped.plaintextKey, body)).status).toBe(502);
    expect(lookupKey(scoped.plaintextKey)!.creditsUsed).toBe(3);
    mockMode = "embedding-malformed";
    expect((await call(scoped.plaintextKey, body)).status).toBe(502);
    expect(lookupKey(scoped.plaintextKey)!.creditsUsed).toBe(3);
    mockMode = "embedding-error413";
    const oversized = await call(scoped.plaintextKey, body);
    expect(oversized.status).toBe(413);
    expect(JSON.stringify(await oversized.json())).not.toContain("do not relay");
    expect(lookupKey(scoped.plaintextKey)!.creditsUsed).toBe(3);
  });

  it("accepts bounded typed media for an existing embedding grant and charges actual successful usage", async () => {
    mockMode = "embedding-list";
    const portal = await (await fetch(url("/portal"))).text();
    expect(portal).toContain("PNG/JPEG images");
    expect(portal).toContain("remote and local URLs are rejected");
    expect(portal).not.toContain("EMBEDDING_MEDIA_EXAMPLE");
    const sidecarReads = upstreamModelRequestCount;
    expect((await fetch(url("/portal"))).status).toBe(200);
    expect(upstreamModelRequestCount).toBe(sidecarReads);
    const scoped = mintKey({ alias: `embedding-media-${randomUUID()}`, tier: "guest",
      embeddingModelAllowList: ["embeddinggemma-2"], creditLimit: 10_000 }, DEFAULTS);
    const discovery = await fetch(url("/v1/models"), {
      headers: { authorization: `Bearer ${scoped.plaintextKey}` },
    });
    expect(discovery.status).toBe(200);
    const listed = await discovery.json() as { data: Array<{ id: string; architecture?: { input_modalities: string[] } }> };
    expect(listed.data.find((item) => item.id === "embeddinggemma-2")?.architecture?.input_modalities)
      .toEqual(["text", "image", "audio", "video"]);
    const wav = Buffer.alloc(46);
    wav.write("RIFF", 0); wav.writeUInt32LE(38, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8_000, 24); wav.writeUInt32LE(16_000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(2, 40);
    const call = (input: unknown) => fetch(url("/v1/embeddings"), { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${scoped.plaintextKey}` },
      body: JSON.stringify({ model: "embeddinggemma-2", input, dimensions: 256 }) });
    const priorCalls = upstreamInferenceRequestCount;
    const invalid = await call([{ content: [{ type: "image_url", image_url: { url: "http://example.invalid/a.png" } }] }]);
    expect(invalid.status).toBe(400);
    expect(upstreamInferenceRequestCount).toBe(priorCalls);
    expect(lookupKey(scoped.plaintextKey)!.creditsUsed).toBe(0);
    const success = await call([{ content: [{ type: "input_audio", input_audio: {
      data: wav.toString("base64"), format: "wav",
    } }] }]);
    expect(success.status).toBe(200);
    expect((await success.json() as { data: Array<{ embedding: number[] }> }).data[0]?.embedding).toHaveLength(256);
    expect(JSON.parse(lastUpstreamBody)).toEqual({ model: "embeddinggemma-2",
      input: [{ content: [{ type: "input_audio", input_audio: { data: wav.toString("base64") } }] }],
      encoding_format: "float" });
    expect(lookupKey(scoped.plaintextKey)!.creditsUsed).toBe(3);
    const beforeWrapped = upstreamInferenceRequestCount;
    mockMode = "embedding-error500"; // Model metadata omits the media projector.
    const wrappedText = await call([{ content: [{ type: "text", text: "A short document" }] }]);
    expect(wrappedText.status).toBe(502);
    expect(upstreamInferenceRequestCount).toBe(beforeWrapped);
    expect(lookupKey(scoped.plaintextKey)!.creditsUsed).toBe(3);
  });

  it("caps CPU embedding work at one request before consuming another gateway slot", async () => {
    mockMode = "embedding-stall";
    releaseStall = null;
    const guest = mintKey({ alias: `embedding-cap-${randomUUID()}`, tier: "guest",
      embeddingModelAllowList: ["embeddinggemma-2"], creditLimit: 1_000 }, DEFAULTS);
    const ungranted = mintKey({ alias: `embedding-cap-ungranted-${randomUUID()}`, tier: "guest" }, DEFAULTS);
    const call = () => fetch(url("/v1/embeddings"), { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guest.plaintextKey}` },
      body: JSON.stringify({ model: "embeddinggemma-2", input: "A short document" }) });
    const first = call();
    try {
      for (let attempt = 0; attempt < 100 && releaseStall === null; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(releaseStall).not.toBeNull();
      const reservedCredits = lookupKey(guest.plaintextKey)!.creditsUsed;
      const ungrantedResponse = await fetch(url("/v1/embeddings"), { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ungranted.plaintextKey}` },
        body: JSON.stringify({ model: "embeddinggemma-2", input: "A short document" }) });
      expect(ungrantedResponse.status).toBe(403);
      const second = await call();
      expect(second.status).toBe(503);
      const malformedConcurrent = await fetch(url("/v1/embeddings"), { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${guest.plaintextKey}` },
        body: JSON.stringify({ model: "embeddinggemma-2", input: [{ unsupported: "value" }] }) });
      expect(malformedConcurrent.status).toBe(503);
      expect(upstreamInferenceRequestCount).toBe(1);
      expect(lookupKey(guest.plaintextKey)!.creditsUsed).toBe(reservedCredits);
    } finally {
      releaseStall?.();
      releaseStall = null;
    }
    expect((await first).status).toBe(200);
    expect(lookupKey(guest.plaintextKey)!.creditsUsed).toBe(3);
  });

  it("does not let an unfinished authorized upload hold the embedding slot", async () => {
    mockMode = "embedding-list";
    const guest = mintKey({ alias: `embedding-upload-${randomUUID()}`, tier: "guest",
      embeddingModelAllowList: ["embeddinggemma-2"], creditLimit: 1_000 }, DEFAULTS);
    const unfinished = httpRequest(url("/v1/embeddings"), { method: "POST", headers: {
      authorization: `Bearer ${guest.plaintextKey}`, "content-type": "application/json",
    } });
    unfinished.on("error", () => undefined);
    try {
      await new Promise<void>((resolve) => unfinished.write('{"model":"embeddinggemma-2","input":"', resolve));
      const response = await fetch(url("/v1/embeddings"), { method: "POST", headers: {
        authorization: `Bearer ${guest.plaintextKey}`, "content-type": "application/json",
      }, body: JSON.stringify({ model: "embeddinggemma-2", input: "another request" }) });
      expect(response.status).toBe(200);
      expect(upstreamInferenceRequestCount).toBe(1);
    } finally {
      unfinished.destroy();
    }
  });

  it("accepts the OpenAI SDK base64 format and user field without forwarding user", async () => {
    mockMode = "embedding-list";
    const guest = mintKey({ alias: `embedding-sdk-${randomUUID()}`, tier: "guest",
      embeddingModelAllowList: ["embeddinggemma-2"], creditLimit: 1_000 }, DEFAULTS);
    const response = await fetch(url("/v1/embeddings"), { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guest.plaintextKey}` },
      body: JSON.stringify({ model: "embeddinggemma-2", input: "A short document",
        dimensions: 128, encoding_format: "base64", user: "sdk-user" }) });
    expect(response.status).toBe(200);
    const payload = await response.json() as { data: Array<{ embedding: string }> };
    expect(Buffer.from(payload.data[0]!.embedding, "base64")).toHaveLength(128 * 4);
    expect(JSON.parse(lastUpstreamBody)).toEqual({ model: "embeddinggemma-2",
      input: "A short document", encoding_format: "float" });
    expect(lookupKey(guest.plaintextKey)!.creditsUsed).toBe(3);
  });

  it("serves a grant-only model only to keys that name it, with its attestation (INFER-574)", async () => {
    mockMode = "qwen-list";
    const pinned = "qwen3-30b-instruct";
    const dir = mkdtempSync(join(tmpdir(), "hs-attest-"));
    writeFileSync(join(dir, `${pinned}.json`), JSON.stringify({
      schema: 1, model: pinned, ggufFile: "Qwen3-30B-Q8_0.gguf", ggufSha256: "a".repeat(64),
      runtimeCommit: "b".repeat(40), specSha256: "c".repeat(64), ticket: "INFER-574", attestedAt: "2026-12-15T10:00:00.000Z",
    }));
    const cfg = loadConfig();
    const before = { grantOnly: cfg.grantOnlyModels, dir: cfg.modelAttestationDir, uid: cfg.modelAttestationOwnerUid };
    cfg.grantOnlyModels = [pinned];
    cfg.modelAttestationDir = dir;
    cfg.modelAttestationOwnerUid = process.getuid?.() ?? 0;
    chmodSync(dir, 0o755);
    try {
      const open = mintKey({ alias: `grant-only-open-${randomUUID()}`, tier: "guest", creditLimit: 100000 }, DEFAULTS);
      const owner = mintKey({ alias: `grant-only-owner-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
      const scoped = mintKey({ alias: `grant-only-scoped-${randomUUID()}`, tier: "guest", modelAllowList: [pinned], creditLimit: 100000 }, DEFAULTS);
      const list = async (token: string, path: "/models" | "/v1/models") => {
        const response = await fetch(url(path), { headers: { authorization: `Bearer ${token}` } });
        expect(response.status).toBe(200);
        const payload = await response.json() as { data?: Array<{ id: string; attestation?: unknown }>; models?: Array<{ key: string }> };
        return path === "/models" ? payload.models!.map((m) => ({ id: m.key })) : payload.data!;
      };
      for (const path of ["/models", "/v1/models"] as const) {
        expect((await list(open.plaintextKey, path)).map((m) => m.id)).not.toContain(pinned);
        expect((await list(owner.plaintextKey, path)).map((m) => m.id)).not.toContain(pinned);
        expect((await list(scoped.plaintextKey, path)).map((m) => m.id)).toContain(pinned);
      }
      const entry = (await list(scoped.plaintextKey, "/v1/models")).find((m) => m.id === pinned)!;
      expect(entry.attestation).toEqual({ gguf_file: "Qwen3-30B-Q8_0.gguf", gguf_sha256: "a".repeat(64),
        runtime_commit: "b".repeat(40), spec_sha256: "c".repeat(64), attested_at: "2026-12-15T10:00:00.000Z" });
      expect(JSON.stringify(entry)).not.toContain(dir);

      for (const token of [open.plaintextKey, owner.plaintextKey]) {
        const refused = await chat(token, { model: pinned });
        expect(refused.status).toBe(403);
        expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("model_not_allowed");
      }
      expect(upstreamInferenceRequestCount).toBe(0);

      // A request that names no model never lands on the resident grant-only model.
      const auto = await fetch(url("/v1/chat/completions"), { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${open.plaintextKey}` },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
      expect(auto.status).toBe(200);
      expect((JSON.parse(lastUpstreamBody) as { model: string }).model).toBe("m1");

      const granted = await chat(scoped.plaintextKey, { model: pinned });
      expect(granted.status).toBe(200);
      expect((JSON.parse(lastUpstreamBody) as { model: string }).model).toBe(pinned);
    } finally {
      cfg.grantOnlyModels = before.grantOnly;
      cfg.modelAttestationDir = before.dir;
      cfg.modelAttestationOwnerUid = before.uid;
    }
  });

  it("removes tools before the backend when tool_choice is none (INFER-608)", async () => {
    mockMode = "ok";
    const key = mintKey({ alias: `toolnone-${randomUUID()}`, tier: "guest", modelAllowList: ["m1"], creditLimit: 1000000, tpm: 60000 }, DEFAULTS);
    const tools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } }];
    const none = await chat(key.plaintextKey, { tools, tool_choice: "none" });
    expect(none.status).toBe(200);
    const forwarded = JSON.parse(lastUpstreamBody) as Record<string, unknown>;
    expect(forwarded["tools"]).toBeUndefined();
    expect(forwarded["tool_choice"]).toBeUndefined();

    // Other tool_choice values keep their tools.
    const auto = await chat(key.plaintextKey, { tools, tool_choice: "auto" });
    expect(auto.status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as Record<string, unknown>)["tools"]).toEqual(tools);

    // Deferred tools (tool_reference parts) need the definitions in the template: unchanged.
    const deferred = await chat(key.plaintextKey, { tools, tool_choice: "none",
      messages: [{ role: "user", content: [{ type: "tool_reference", name: "get_weather" }, { type: "text", text: "hi" }] }] });
    expect(deferred.status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as Record<string, unknown>)["tool_choice"]).toBe("none");
  });

  it("hides embedding models from open guest discovery and when disabled", async () => {
    mockMode = "embedding-list";
    const open = mintKey({ alias: `embedding-list-open-${randomUUID()}`, tier: "guest" }, DEFAULTS);
    const scoped = mintKey({ alias: `embedding-list-scoped-${randomUUID()}`, tier: "guest",
      modelAllowList: ["embeddinggemma-2"] }, DEFAULTS);
    const owner = mintKey({ alias: `embedding-list-owner-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const models = async (token: string, path: "/models" | "/v1/models") => {
      const response = await fetch(url(path), { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const payload = await response.json() as { data?: Array<{ id: string }>; models?: Array<{ key: string; type: string }> };
      return path === "/models" ? payload.models!.map((item) => item.key) : payload.data!.map((item) => item.id);
    };
    for (const path of ["/models", "/v1/models"] as const) {
      expect(await models(open.plaintextKey, path)).not.toContain("embeddinggemma-2");
      expect(await models(scoped.plaintextKey, path)).toContain("embeddinggemma-2");
      expect(await models(owner.plaintextKey, path)).toContain("embeddinggemma-2");
    }
    const cfg = loadConfig();
    const enabled = cfg.embeddingModels;
    cfg.embeddingModels = [];
    try {
      expect(await models(scoped.plaintextKey, "/v1/models")).not.toContain("embeddinggemma-2");
      expect((await chat(scoped.plaintextKey, { model: "embeddinggemma-2" })).status).toBe(400);
      const disabled = await fetch(url("/v1/embeddings"), { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${scoped.plaintextKey}` },
        body: JSON.stringify({ model: "embeddinggemma-2", input: "hello" }) });
      expect(disabled.status).toBe(400);
      expect(upstreamInferenceRequestCount).toBe(0);
    } finally {
      cfg.embeddingModels = enabled;
    }
  });

  it("omits an unavailable embedding sidecar from discovery and refuses inference without billing", async () => {
    const guest = mintKey({ alias: `embedding-unready-${randomUUID()}`, tier: "guest",
      embeddingModelAllowList: ["embeddinggemma-2"], creditLimit: 100 }, DEFAULTS);
    const headers = { authorization: `Bearer ${guest.plaintextKey}` };
    for (const mode of ["embedding-list-absent"]) {
      mockMode = mode;
      for (const path of ["/models", "/v1/models"]) {
        const response = await fetch(url(path), { headers });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(JSON.stringify(await response.json())).not.toContain("embeddinggemma-2");
      }
      const call = await fetch(url("/v1/embeddings"), { method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ model: "embeddinggemma-2", input: "hello" }) });
      expect(call.status).toBe(502);
      expect(lookupKey(guest.plaintextKey)!.creditsUsed).toBe(0);
    }
  });

  it("atomically grants the embedding model to existing open customer keys without changing credits", async () => {
    mockMode = "embedding-list";
    const first = mintKey({ alias: `embedding-grant-a-${randomUUID()}`, tier: "guest",
      creditLimit: 1_000 }, DEFAULTS);
    const second = mintKey({ alias: `embedding-grant-b-${randomUUID()}`, tier: "guest",
      modelAllowList: ["m1"], creditLimit: 1_000 }, DEFAULTS);
    const owner = mintKey({ alias: `embedding-grant-owner-${randomUUID()}`, tier: "owner",
      scope: "admin" }, DEFAULTS);
    const grant = (aliases: string[], token = "admin-static-key") => fetch(url("/admin/keys/embedding-grants"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: "embeddinggemma-2", aliases }),
    });
    const before = lookupKey(first.plaintextKey)!.creditsUsed;
    expect((await grant([first.record.alias, second.record.alias], first.plaintextKey)).status).toBe(403);
    expect((await grant([first.record.alias, "missing-customer"])).status).toBe(400);
    expect(lookupKey(first.plaintextKey)!.embeddingModelAllowList).toEqual([]);
    expect((await grant([first.record.alias, owner.record.alias])).status).toBe(400);
    expect(lookupKey(first.plaintextKey)!.embeddingModelAllowList).toEqual([]);

    const response = await grant([first.record.alias, second.record.alias]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ model: "embeddinggemma-2",
      changed: [first.record.alias, second.record.alias], unchanged: [] });
    expect(lookupKey(first.plaintextKey)!.embeddingModelAllowList).toEqual(["embeddinggemma-2"]);
    expect(lookupKey(first.plaintextKey)!.modelAllowList).toEqual([]);
    expect(lookupKey(first.plaintextKey)!.creditsUsed).toBe(before);
    expect((await grant([first.record.alias])).status).toBe(200);

    const list = await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${first.plaintextKey}` } });
    const models = await list.json() as { data: Array<{ id: string }> };
    expect(models.data.map((entry) => entry.id)).toContain("embeddinggemma-2");
  });

  it("serves a configured System One model through guest auth, admission, and exact usage billing", async () => {
    const minted = mintKey({
      alias: `systemone-${randomUUID()}`,
      tier: "guest",
      modelAllowList: ["clef-flash"],
      creditLimit: 1_000_000,
    }, DEFAULTS);
    const body = {
      model: "clef-flash",
      state: "The checkout is unavailable for all customers.",
      questions: { urgent: { type: "noul", instructions: "Is this urgent?" } },
    };
    const call = (payload: unknown, token = minted.plaintextKey) => fetch(url("/v1/systemone"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });

    const unauthenticated = await fetch(url("/v1/systemone"), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(unauthenticated.status).toBe(401);
    expect(upstreamInferenceRequestCount).toBe(0);

    const unscopedGuest = mintKey({ alias: `systemone-unscoped-${randomUUID()}`, tier: "guest" }, DEFAULTS);
    const unscopedAttempt = await call(body, unscopedGuest.plaintextKey);
    expect(unscopedAttempt.status).toBe(403);
    expect(upstreamInferenceRequestCount).toBe(0);

    const denied = await call({ ...body, model: "m1" });
    expect(denied.status).toBe(403);
    expect(upstreamInferenceRequestCount).toBe(0);

    const malformed = await call({ ...body, questions: {} });
    expect(malformed.status).toBe(400);
    expect(upstreamInferenceRequestCount).toBe(0);

    const success = await call(body);
    expect(success.status).toBe(200);
    expect(await success.json()).toMatchObject({ answers: { urgent: { noul: 0.92 } } });
    expect(JSON.parse(lastUpstreamBody)).toEqual(body);
    expect(upstreamInferenceRequestCount).toBe(1);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(18);

    const wrongSurface = await chat(minted.plaintextKey, { model: "clef-flash" });
    expect(wrongSurface.status).toBe(400);
    expect(upstreamInferenceRequestCount).toBe(1);

    mockMode = "error500";
    const failure = await call(body);
    expect(failure.status).toBe(502);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(18);

    mockMode = "systemone-malformed";
    const malformedUpstream = await call(body);
    expect(malformedUpstream.status).toBe(502);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(18);
  });

  it("serves a configured System One choice question with exact forwarding and usage billing", async () => {
    mockMode = "systemone-choice";
    const minted = mintKey({
      alias: `systemone-choice-${randomUUID()}`,
      tier: "guest",
      modelAllowList: ["clef-flash"],
      creditLimit: 1_000_000,
    }, DEFAULTS);
    const body = {
      model: "clef-flash",
      state: "The customer was charged twice for the same order.",
      questions: {
        route: {
          type: "choice",
          instructions: "Which team should handle this request?",
          criteria: {
            billing: "Payments, charges and refunds",
            support: "Technical product problems",
          },
        },
      },
    };
    const call = (payload: unknown, token = minted.plaintextKey) => fetch(url("/v1/systemone"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });

    const malformedRequest = { ...body, questions: { route: {
      ...body.questions.route, criteria: ["Payments, charges and refunds", "Technical product problems"],
    } } };
    const malformed = await call(malformedRequest);
    expect(malformed.status).toBe(400);
    expect(upstreamInferenceRequestCount).toBe(0);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);

    const success = await call(body);
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({
      answers: {
        route: {
          type: "choice",
          choice: "billing",
          probabilities: { billing: 0.9, support: 0.1 },
          confidence: 0.8,
        },
      },
      usage: { input_tokens: 24, output_tokens: 0 },
    });
    expect(JSON.parse(lastUpstreamBody)).toEqual(body);
    expect(upstreamInferenceRequestCount).toBe(1);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(24);

    mockMode = "systemone-choice-malformed";
    const malformedUpstream = await call(body);
    expect(malformedUpstream.status).toBe(502);
    expect(upstreamInferenceRequestCount).toBe(2);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(24);
  });

  it("rejects malformed 255/256-choice boundary probes before any upstream request", async () => {
    const minted = mintKey({
      alias: `systemone-choice-boundary-${randomUUID()}`,
      tier: "guest",
      creditLimit: 1_000_000,
    }, DEFAULTS);
    const models = ["clef-flash", "bespoke-nimble-9b", "pplx-decider-v1-27b"];
    const criteria255 = Object.fromEntries(Array.from({ length: 255 }, (_, i) => [`option-${i}`, `Option ${i}`]));
    const criteria256 = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`option-${i}`, `Option ${i}`]));
    const inferenceCount = upstreamInferenceRequestCount;
    const modelCount = upstreamModelRequestCount;
    const call = (body: unknown) => fetch(url("/v1/systemone"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.plaintextKey}` },
      body: JSON.stringify(body),
    });

    for (const model of models) {
      const shared = {
        model,
        state: "Local boundary validation probe.",
        questions: {
          wide: { type: "choice", instructions: "Choose one.", criteria: criteria255 },
          invalid: { type: "score", instructions: "Score this.", criteria: [] },
        },
      };
      const invalidSecond = await call(shared);
      expect(invalidSecond.status).toBe(400);
      expect(await invalidSecond.json()).toMatchObject({ error: {
        type: "invalid_request_error",
        code: "invalid_request_error",
        param: "questions",
        message: "Score needs 2 to 10 level descriptions.",
      } });
      expect(upstreamInferenceRequestCount).toBe(inferenceCount);
      expect(upstreamModelRequestCount).toBe(modelCount);

      const oversizedFirst = await call({ ...shared, questions: {
        ...shared.questions,
        wide: { ...shared.questions.wide, criteria: criteria256 },
      } });
      expect(oversizedFirst.status).toBe(400);
      expect(await oversizedFirst.json()).toMatchObject({ error: {
        type: "invalid_request_error",
        code: "invalid_request_error",
        param: "questions.wide.criteria",
        message: expect.stringContaining("2 to 255"),
      } });
      expect(upstreamInferenceRequestCount).toBe(inferenceCount);
      expect(upstreamModelRequestCount).toBe(modelCount);
    }
  });

  it("accepts System One bodies up to the raw-byte cap and rejects oversize bodies before billing", async () => {
    expect(SYSTEMONE_MAX_BODY_BYTES).toBe(256 * 1024);
    const minted = mintKey({
      alias: `systemone-large-${randomUUID()}`,
      tier: "guest",
      modelAllowList: ["clef-flash"],
      creditLimit: 1_000_000,
    }, DEFAULTS);
    const callRaw = (raw: string) => fetch(url("/v1/systemone"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.plaintextKey}` },
      body: raw,
    });

    const unicode = {
      model: "clef-flash",
      state: "Ångström 🙂 är tillgänglig för kunder. ".repeat(400),
      questions: { urgent: { type: "noul", instructions: "Är detta brådskande?" } },
    };
    const unicodeRaw = JSON.stringify(unicode);
    expect(Buffer.byteLength(unicodeRaw)).toBeGreaterThan(8 * 1024);
    const unicodeResponse = await callRaw(unicodeRaw);
    expect(unicodeResponse.status).toBe(200);
    expect(lastUpstreamBody).toBe(unicodeRaw);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(18);

    const exact = systemOneBodyAtBytes(SYSTEMONE_MAX_BODY_BYTES);
    const exactResponse = await callRaw(exact.raw);
    expect(exactResponse.status).toBe(200);
    expect(lastUpstreamBody).toBe(exact.raw);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(36);

    const oversized = systemOneBodyAtBytes(SYSTEMONE_MAX_BODY_BYTES + 1);
    const beforeOversized = upstreamInferenceRequestCount;
    const oversizedResponse = await callRaw(oversized.raw);
    expect(oversizedResponse.status).toBe(413);
    expect(upstreamInferenceRequestCount).toBe(beforeOversized);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(36);

    const chunked = await postChunkedSystemOne(oversized.raw, minted.plaintextKey);
    expect(chunked.status).toBe(413);
    expect(upstreamInferenceRequestCount).toBe(beforeOversized);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(36);
  });

  it("keeps Clef out of chat when the System One setting is absent", async () => {
    const cfg = loadConfig();
    const enabledModels = cfg.systemOneModels;
    cfg.systemOneModels = [];
    try {
      const guest = mintKey({ alias: `systemone-drift-${randomUUID()}`, tier: "guest" }, DEFAULTS);
      const response = await chat(guest.plaintextKey, { model: "clef-flash" });
      expect(response.status).toBe(400);
      expect(upstreamInferenceRequestCount).toBe(0);
    } finally {
      cfg.systemOneModels = enabledModels;
    }
  });

  it("does not forward model-less chat to a resident Clef after config loss", async () => {
    mockMode = "clef-running";
    const cfg = loadConfig();
    const enabledModels = cfg.systemOneModels;
    cfg.systemOneModels = [];
    try {
      const guest = mintKey({ alias: `systemone-resident-${randomUUID()}`, tier: "guest" }, DEFAULTS);
      const response = await chat(guest.plaintextKey, { model: undefined });
      expect(response.status).toBe(200);
      expect(JSON.parse(lastUpstreamBody)).toMatchObject({ model: "m1" });
    } finally {
      cfg.systemOneModels = enabledModels;
    }
  });

  it("lists Clef only when enabled and explicitly granted to a guest", async () => {
    mockMode = "systemone-list";
    const cfg = loadConfig();
    const unscopedGuest = mintKey({ alias: `systemone-list-open-${randomUUID()}`, tier: "guest" }, DEFAULTS);
    const scopedGuest = mintKey({ alias: `systemone-list-scoped-${randomUUID()}`, tier: "guest",
      modelAllowList: ["clef-flash"] }, DEFAULTS);
    const owner = mintKey({ alias: `systemone-list-owner-${randomUUID()}`, tier: "owner",
      scope: "admin" }, DEFAULTS);
    const scopedOwner = mintKey({ alias: `systemone-list-scoped-owner-${randomUUID()}`, tier: "owner",
      scope: "admin", modelAllowList: ["m1"] }, DEFAULTS);
    const modelsFor = async (token: string): Promise<string[]> => {
      const response = await fetch(url("/v1/models"), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { data: Array<{ id: string }> };
      return body.data.map((model) => model.id);
    };
    const legacyModelsFor = async (token: string): Promise<string[]> => {
      const response = await fetch(url("/models"), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { models: Array<{ key: string }> };
      return body.models.map((model) => model.key);
    };
    expect(await modelsFor(unscopedGuest.plaintextKey)).not.toContain("clef-flash");
    expect(await legacyModelsFor(unscopedGuest.plaintextKey)).not.toContain("clef-flash");
    expect(await modelsFor(scopedGuest.plaintextKey)).toContain("clef-flash");
    expect(await legacyModelsFor(scopedGuest.plaintextKey)).toContain("clef-flash");
    expect(await modelsFor(owner.plaintextKey)).toContain("clef-flash");
    expect(await modelsFor(scopedOwner.plaintextKey)).not.toContain("clef-flash");
    expect(await legacyModelsFor(scopedOwner.plaintextKey)).not.toContain("clef-flash");
    const enabledModels = cfg.systemOneModels;
    cfg.systemOneModels = [];
    try {
      expect(await modelsFor(scopedGuest.plaintextKey)).not.toContain("clef-flash");
      expect(await modelsFor(owner.plaintextKey)).not.toContain("clef-flash");
      expect(await legacyModelsFor(owner.plaintextKey)).not.toContain("clef-flash");
    } finally {
      cfg.systemOneModels = enabledModels;
    }
  });

  it("observes rejected promises without creating a second unhandled rejection", async () => {
    const rejectingPromise = Promise.reject(new Error("boom"));

    await expect(settlesWithin(rejectingPromise, 100)).resolves.toBe(true);
    await expect(rejectingPromise).rejects.toThrow("boom");
  });

  it("recovers stamped /delegate before quota, busy admission, and a rotated gateway epoch", async () => {
    const owner = mintKey({
      alias: `service-hugin-${randomUUID()}`,
      tier: "owner",
      scope: "admin",
      rpm: 1,
      creditLimit: 1_000_000,
    }, DEFAULTS);
    const { principalId, stamp, requestBody } = await makeStampedDelegateRequest(owner);

    const { taskType: _taskType, ...missingTaskTypeBody } = requestBody;
    const missingTaskType = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(missingTaskTypeBody),
    });
    expect(missingTaskType.status).toBe(400);
    expect(await missingTaskType.json()).toMatchObject({
      error: { code: "invalid_request_error", param: "taskType" },
    });
    expect(upstreamInferenceRequestCount).toBe(0);

    const wrongPrincipalBody = structuredClone(requestBody);
    wrongPrincipalBody.learningTaskStamp.expected_transport_principal_id = "service:not-this-caller";
    const wrongPrincipal = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(wrongPrincipalBody),
    });
    expect(wrongPrincipal.status).toBe(400);
    expect(await wrongPrincipal.json()).toMatchObject({
      error: { code: "invalid_request_error", param: "learningTaskStamp" },
    });
    expect(upstreamInferenceRequestCount).toBe(0);

    const first = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as {
      learningTaskGatewayEcho: Record<string, any>;
    };
    expect(firstBody.learningTaskGatewayEcho).toMatchObject({
      echoed_request: stamp,
      authenticated_principal_id: principalId,
      authentication: "gateway-owner-auth",
      capabilities: stamp.contract_request,
    });
    expect(firstBody.learningTaskGatewayEcho.gateway_request_id).toMatch(/^opaque:[0-9a-f-]{36}$/);
    expect(firstBody.learningTaskGatewayEcho.admission_id).toMatch(/^opaque:[0-9a-f-]{36}$/);
    const callsAfterFirstAdmission = upstreamInferenceRequestCount;
    expect(callsAfterFirstAdmission).toBeGreaterThan(0);

    const replay = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      outcome: "error",
      learningTaskAdmission: {
        recovered: true,
        outcomeAvailable: false,
      },
      learningTaskGatewayEcho: firstBody.learningTaskGatewayEcho,
    });
    expect(upstreamInferenceRequestCount).toBe(callsAfterFirstAdmission);

    const freshIdempotency = structuredClone(requestBody);
    freshIdempotency.learningTaskStamp.idempotency_key = `opaque:${randomUUID()}`;
    freshIdempotency.learningTaskStamp.request_id = `opaque:${randomUUID()}`;
    const naturalReplay = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(freshIdempotency),
    });
    expect(naturalReplay.status).toBe(409);
    expect(upstreamInferenceRequestCount).toBe(callsAfterFirstAdmission);

    const clientSubstitution = structuredClone(freshIdempotency);
    clientSubstitution.learningTaskStamp.client_id = "substituted-client";
    clientSubstitution.learningTaskStamp.idempotency_key = `opaque:${randomUUID()}`;
    clientSubstitution.learningTaskStamp.request_id = `opaque:${randomUUID()}`;
    const substituted = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(clientSubstitution),
    });
    expect(substituted.status).toBe(409);
    expect(upstreamInferenceRequestCount).toBe(callsAfterFirstAdmission);

    const requestReplay = structuredClone(requestBody);
    requestReplay.learningTaskStamp.idempotency_key = `opaque:${randomUUID()}`;
    requestReplay.learningTaskStamp.attempt_id = "attempt-2";
    const repeatedRequest = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestReplay),
    });
    expect(repeatedRequest.status).toBe(409);
    expect(upstreamInferenceRequestCount).toBe(callsAfterFirstAdmission);

    // Recovery must not queue behind or acquire the scarce model slot. Hold that slot with a
    // different authenticated owner, then require the stored response-loss echo immediately.
    // Clear the quota window first so this assertion exercises the busy gate independently.
    resetQuotaWindows();
    mockMode = "stall";
    const holder = mintKey({ alias: `delegate-holder-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const heldRequest = fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${holder.plaintextKey}` },
      body: JSON.stringify({ prompt: "hold the model slot", taskType: "summarize", modelId: "m1" }),
    });
    for (let attempt = 0; attempt < 20 && releaseStall === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(releaseStall).not.toBeNull();

    const busyRecoveryPromise = fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    const busyRecoverySettledWhileHeld = await settlesWithin(
      busyRecoveryPromise,
      BUSY_RECOVERY_SETTLE_BUDGET_MS,
    );
    const releaseHeldSlot = releaseStall;
    releaseStall = null;
    releaseHeldSlot?.();
    const [heldResponse, busyRecovery] = await Promise.all([heldRequest, busyRecoveryPromise]);
    mockMode = "ok";
    expect(heldResponse.status).toBe(200);
    expect(busyRecoverySettledWhileHeld).toBe(true);
    expect(busyRecovery.status).toBe(200);
    expect(await busyRecovery.json()).toMatchObject({
      learningTaskAdmission: { recovered: true, outcomeAvailable: false },
      learningTaskGatewayEcho: firstBody.learningTaskGatewayEcho,
    });

    // Exhaust the non-resetting credit cap after the original execution. Recovery is a durable
    // identity read, not a new paid request, so it must still return the stored echo.
    const creditRecord = lookupKey(owner.plaintextKey)!;
    recordCreditUsage(creditRecord.keyHash, creditRecord.creditLimit);
    const creditRecovery = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(creditRecovery.status).toBe(200);
    expect(await creditRecovery.json()).toMatchObject({
      learningTaskAdmission: { recovered: true, outcomeAvailable: false },
      learningTaskGatewayEcho: firstBody.learningTaskGatewayEcho,
    });
    expect(upstreamInferenceRequestCount).toBe(callsAfterFirstAdmission + 1);

    // A real restart rotates the private capability epoch. That invalidates new sends, but an
    // already-admitted exact retry must still recover its original echo without inference.
    await stopGateway?.();
    const restarted = await startGateway(memoryComposition());
    gatewayPort = restarted.port;
    stopGateway = restarted.stop;
    const callsBeforeRestartRecovery = upstreamInferenceRequestCount;
    const restartedRecovery = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(restartedRecovery.status).toBe(200);
    expect(await restartedRecovery.json()).toMatchObject({
      learningTaskAdmission: { recovered: true, outcomeAvailable: false },
      learningTaskGatewayEcho: firstBody.learningTaskGatewayEcho,
    });
    expect(upstreamInferenceRequestCount).toBe(callsBeforeRestartRecovery);

    const changedTask = structuredClone(requestBody);
    changedTask.taskType = "extract";
    const changedTaskResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(changedTask),
    });
    expect(changedTaskResponse.status).toBe(409);

    const changedFingerprint = structuredClone(requestBody);
    changedFingerprint.prompt += " substituted";
    const changedFingerprintResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(changedFingerprint),
    });
    expect(changedFingerprintResponse.status).toBe(409);

    const otherOwner = mintKey({ alias: `delegate-recovery-other-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const changedPrincipalResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${otherOwner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(changedPrincipalResponse.status).toBe(400);
    expect(upstreamInferenceRequestCount).toBe(callsBeforeRestartRecovery);
  });

  // #80: the stamp is validated against the RESOLVED task type — the same value the delegation
  // will record (resolveTaskType trims) — not the raw param. A padded taskType against a canonical
  // stamp must therefore be admitted rather than rejected with a confusing "stamped task type does
  // not match", while a genuinely different type must still fail closed.
  it("stamped /delegate compares the stamp against the resolved (trimmed) task type", async () => {
    const owner = mintKey({ alias: `service-hugin-padded-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const { stamp, requestBody } = await makeStampedDelegateRequest(owner);
    expect(requestBody.taskType).toBe(stamp.task_type.id);
    // Use a taskType cell no other test in this file writes to (same reasoning as the evidence
    // identity test below): this file shares one real ledger DB, and accrued failures on the
    // popular "summarize"/"m1" cell freeze it to not_viable, which would both change this test's
    // route and leak into siblings. "classify" is a valid taxonomy id the stamp schema accepts.
    const padded = structuredClone(requestBody);
    padded.learningTaskStamp.task_type.id = "classify";
    padded.taskType = "  classify  ";
    const paddedResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(padded),
    });
    expect(paddedResponse.status).toBe(200);
    expect(await paddedResponse.json()).toMatchObject({
      taskType: "classify", // recorded trimmed, exactly what the stamp was compared against
      learningTaskGatewayEcho: { echoed_request: padded.learningTaskStamp },
    });

    // A genuinely different task type still fails closed, and does so BEFORE any inference.
    const { requestBody: otherBody } = await makeStampedDelegateRequest(owner);
    const mismatched = structuredClone(otherBody);
    mismatched.learningTaskStamp.task_type.id = "classify";
    mismatched.taskType = "extract";
    const callsBeforeMismatch = upstreamInferenceRequestCount;
    const mismatchedResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(mismatched),
    });
    expect(mismatchedResponse.status).toBe(400);
    expect(await mismatchedResponse.json()).toMatchObject({
      error: {
        code: "invalid_request_error",
        param: "learningTaskStamp",
        message: "stamped task type does not match the effective gateway task type",
      },
    });
    expect(upstreamInferenceRequestCount).toBe(callsBeforeMismatch);
  });

  it("preserves stamped /delegate admission when ledger persistence throws after inference", async () => {
    const owner = mintKey({ alias: `service-hugin-post-inference-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const { requestBody } = await makeStampedDelegateRequest(owner);
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    // Initialize the ledger schema before installing a deterministic post-inference failure.
    recordDelegation({ taskType: "test-setup", modelId: "m1", prompt: "setup", outcome: "unverified" });
    getDb().exec(`
      DROP TRIGGER IF EXISTS test_reject_delegate_ledger;
      CREATE TRIGGER test_reject_delegate_ledger
      BEFORE INSERT ON delegations
      BEGIN
        SELECT RAISE(FAIL, 'forced post-inference ledger failure');
      END;
    `);

    const failed = await (async () => {
      try {
        return await fetch(url("/delegate"), {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
          body: JSON.stringify(requestBody),
        });
      } finally {
        getDb().exec("DROP TRIGGER IF EXISTS test_reject_delegate_ledger");
      }
    })();
    expect(failed.status).toBe(500);
    const callsAfterPostInferenceFailure = upstreamInferenceRequestCount;
    expect(callsAfterPostInferenceFailure).toBe(1);

    const retry = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      outcome: "error",
      learningTaskAdmission: { recovered: true, outcomeAvailable: false },
      learningTaskGatewayEcho: { echoed_request: requestBody.learningTaskStamp },
    });
    expect(upstreamInferenceRequestCount).toBe(callsAfterPostInferenceFailure);
  });

  it("key lifecycle E2E: mint guest → auth ok → revoke → 401", async () => {
    const minted = mintKey({ alias: "e2e-guest", tier: "guest" }, DEFAULTS);
    const ok = await chat(minted.plaintextKey, {});
    expect(ok.status).toBe(200);

    const del = await fetch(url("/admin/keys/e2e-guest"), {
      method: "DELETE",
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(del.status).toBe(200);

    const after = await chat(minted.plaintextKey, {});
    expect(after.status).toBe(401);
    const j = (await after.json()) as { error: { code: string } };
    expect(j.error.code).toBe("invalid_api_key");
  });

  it("preserves finish_reason=length and upstream usage on the direct non-streaming chat surface", async () => {
    mockMode = "length";
    const res = await chat("legacy-user-key", { stream: false, max_tokens: 64 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      choices: Array<{ finish_reason?: string | null; message: { content: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    expect(body.choices[0]).toMatchObject({
      finish_reason: "length",
      message: { content: "" },
    });
    expect(body.usage).toMatchObject({
      prompt_tokens: 5,
      completion_tokens: 64,
      total_tokens: 69,
    });
  });

  it("admin can mint a key over HTTP and the plaintext appears only there", async () => {
    const res = await fetch(url("/admin/keys"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ alias: "http-minted", tier: "guest" }),
    });
    expect(res.status).toBe(201);
    const j = (await res.json()) as { plaintextKey: string; record: Record<string, unknown> };
    expect(j.plaintextKey.startsWith("hs_guest_")).toBe(true);
    expect("keyHash" in j.record).toBe(false);

    const list = await fetch(url("/admin/keys"), { headers: { authorization: `Bearer ${ADMIN}` } });
    const lj = (await list.json()) as { keys: Array<Record<string, unknown>> };
    expect(lj.keys.some((k) => k["alias"] === "http-minted")).toBe(true);
    for (const k of lj.keys) expect("keyHash" in k).toBe(false);
  });

  it("model allow-list: requesting a disallowed model → 403 model_not_allowed param model", async () => {
    const minted = mintKey({ alias: "allow-list", tier: "guest", modelAllowList: ["m1"] }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { model: "m2" });
    expect(res.status).toBe(403);
    const j = (await res.json()) as { error: { code: string; param: string | null } };
    expect(j.error.code).toBe("model_not_allowed");
    expect(j.error.param).toBe("model");
  });

  it("model allow-list: OMITTING model with a non-empty allow-list → 403 (Fix #2 bypass)", async () => {
    const minted = mintKey({ alias: "allow-list-omit", tier: "guest", modelAllowList: ["m1"] }, DEFAULTS);
    // No model field at all — must NOT silently serve whatever is loaded.
    const res = await fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.plaintextKey}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(403);
    const j = (await res.json()) as { error: { code: string; param: string | null } };
    expect(j.error.code).toBe("model_not_allowed");
    expect(j.error.param).toBe("model");
  });

  it("model allow-list: an empty allow-list (owner) MAY omit the model", async () => {
    mockMode = "validrunning";
    const owner = mintKey({ alias: "allow-list-owner-omit", tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
  });

  it("quota 429: rpm 1 → 2nd request in-window is rate-limited with headers", async () => {
    const minted = mintKey({ alias: "rl", tier: "guest", rpm: 1, tpm: 1_000_000 }, DEFAULTS);
    const first = await chat(minted.plaintextKey, {});
    expect(first.status).toBe(200);
    const second = await chat(minted.plaintextKey, {});
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    expect(second.headers.get("x-ratelimit-limit")).toBeTruthy();
    const j = (await second.json()) as { error: { code: string } };
    expect(j.error.code).toBe("rate_limit_exceeded");
  });

  it.each([
    { reason: "rpm", limits: { rpm: 0, tpm: 1_000, dailyTokenBudget: 0, maxParallel: 1 }, limit: 0, phrase: "requests per minute" },
    { reason: "tpm", limits: { rpm: 100, tpm: 2, dailyTokenBudget: 0, maxParallel: 1 }, limit: 2, phrase: "tokens per minute" },
    { reason: "daily", limits: { rpm: 100, tpm: 1_000, dailyTokenBudget: 1, maxParallel: 1 }, limit: 1, phrase: "per UTC day" },
  ])("quota 429 explains the caller's $reason limit and returns matching metadata", async ({ reason, limits, limit, phrase }) => {
    const minted = mintKey({ alias: `quota-${reason}-${randomUUID()}`, tier: "guest" }, limits);
    if (reason === "daily") {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-14T12:00:00.000Z"));
    }
    try {
      const response = await chat(minted.plaintextKey, { max_tokens: 10 });
      expect(response.status).toBe(429);
      const retryAfter = Number(response.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThan(0);
      const body = await response.json() as { error: { code: string; message: string; quota?: Record<string, unknown> } };
      expect(body.error.code).toBe("rate_limit_exceeded");
      expect(body.error.message).toContain(`Per-key ${reason} limit reached`);
      expect(body.error.message).toContain("your own API key");
      expect(body.error.message).toContain(phrase);
      if (reason === "rpm" && limit === 0) {
        expect(body.error.message).toContain("contact the gateway operator");
        expect(body.error.message).toContain("will not restore request capacity");
        expect(body.error.message).not.toMatch(/expiry|reset/i);
        expect(body.error.message).not.toContain("retry after");
      } else if (reason === "daily") {
        expect(body.error.message).toContain(`The UTC-day budget resets in ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}`);
        expect(body.error.message).toContain(`retry after ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}`);
      } else {
        expect(body.error.message).toContain(`The next quota-window expiry is in ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}`);
        expect(body.error.message).toContain(`retry after ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}`);
        expect(body.error.message).not.toContain("The quota window resets");
      }
      if (reason === "daily") expect(body.error.message).toContain("1 token per UTC day");
      expect(body.error.quota).toMatchObject({
        reason,
        scope: "key",
        window: reason === "daily" ? "utc_day" : "60s",
        limit,
        requested: reason === "rpm" ? 1 : expect.any(Number),
        counted: false,
        retry_after_seconds: retryAfter,
      });
      expect(Object.keys(body.error.quota ?? {}).sort()).toEqual([
        "counted", "limit", "reason", "requested", "retry_after_seconds", "scope", "used_before", "window",
      ]);
      expect(body.error.message).not.toContain(minted.record.alias);
      expect(body.error.message).not.toContain(minted.record.keyHash);
      expect(body.error.message).not.toContain("model");
      expect(body.error.message).not.toContain("ip");
      expect(response.headers.get("x-ratelimit-limit")).toBe(String(limit));
      expect(response.headers.get("x-ratelimit-remaining")).toBe(
        String(Math.max(0, limit - Number(body.error.quota?.used_before))),
      );
      expect(response.headers.get("x-ratelimit-reset")).toBe(String(retryAfter));
      expect(upstreamInferenceRequestCount).toBe(0);
      if (reason === "daily") {
        expect(retryAfter).toBe(43_200);
        expect(body.error.quota?.window).toBe("utc_day");
        const daily = getDb().prepare("SELECT tokens FROM key_usage_daily WHERE alias = ? AND day = ?").get(minted.record.alias, "2026-10-14") as { tokens: number } | undefined;
        expect(daily?.tokens ?? 0).toBe(0);
      }
    } finally {
      if (reason === "daily") vi.useRealTimers();
    }
  });

  it("quota 429 for a minted static-alias collision hides shared usage", async () => {
    const minted = mintKey({ alias: "static:user", tier: "guest", rpm: 1 }, DEFAULTS);
    expect((await chat(minted.plaintextKey, {})).status).toBe(200);
    const response = await chat(minted.plaintextKey, {});
    expect(response.status).toBe(429);
    expect(response.headers.get("x-ratelimit-limit")).toBe("1");
    expect(response.headers.get("x-ratelimit-remaining")).toBeNull();
    const body = await response.json() as { error: { message: string; quota?: Record<string, unknown> } };
    expect(body.error.message).toContain("Shared static-tier rpm limit reached");
    expect(body.error.message).toContain("shared static-tier bucket");
    expect(JSON.stringify(body.error)).not.toContain("static:user");
    expect(Object.keys(body.error.quota ?? {}).sort()).toEqual([
      "counted", "limit", "reason", "requested", "retry_after_seconds", "scope", "window",
    ]);
    expect(body.error.quota).toMatchObject({ scope: "shared_static_tier", counted: false });
  });

  it("admission 503: guest is rejected while a slot is held; a queued owner succeeds on release", async () => {
    mockMode = "stall";
    // Owner needs maxParallel >= 2 so a second owner request can queue while the first holds the slot.
    const owner = mintKey({ alias: "adm-owner", tier: "owner", scope: "admin", maxParallel: 2 }, DEFAULTS);
    const guest = mintKey({ alias: "adm-guest", tier: "guest" }, DEFAULTS);

    // Owner holds the single slot (request stalls in upstream).
    const heldP = chat(owner.plaintextKey, {});
    // Give it a moment to acquire the slot.
    await new Promise((r) => setTimeout(r, 50));

    // Guest gets an immediate, honest 503.
    const busy = await chat(guest.plaintextKey, {});
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBeTruthy();
    const bj = (await busy.json()) as { error: { code: string; message: string } };
    expect(bj.error.code).toBe("server_busy");
    expect(bj.error.message).toContain("not a problem with your request");

    // A second owner queues, then completes once the first releases.
    const queuedP = chat(owner.plaintextKey, {});
    await new Promise((r) => setTimeout(r, 50));
    if (releaseStall) releaseStall();
    const held = await heldP;
    expect(held.status).toBe(200);
    // Release the second stall (if it has reached upstream) — drain it.
    await new Promise((r) => setTimeout(r, 50));
    if (releaseStall) releaseStall();
    const queued = await queuedP;
    expect(queued.status).toBe(200);
  });

  it.each(["m5", "orin"] as const)("cancels a disconnected queued owner before %s reaches upstream", async (node) => {
    await restartGatewayWithHostMemory("off");
    let heldP: Promise<Response> | null = null;
    let queuedReq: ReturnType<typeof httpRequest> | null = null;
    try {
      mockMode = "queued-disconnect";
      upstreamInferenceRequestCount = 0;
      lastUpstreamBody = "";
      const model = node === "orin" ? "qwen2.5-coder:3b" : "m1";
      const owner = mintKey({
        alias: `queued-disconnect-${node}-${randomUUID()}`,
        tier: "owner",
        scope: "admin",
        modelAllowList: [model],
        maxParallel: 2,
        dailyTokenBudget: 100_000,
        creditLimit: 100_000,
      }, DEFAULTS);
      const requestBody = JSON.stringify({
        model,
        node,
        messages: [{ role: "user", content: `synthetic ${node} request` }],
        max_tokens: 8,
      });

      heldP = chat(owner.plaintextKey, { model, node, messages: [{ role: "user", content: `synthetic ${node} request` }], max_tokens: 8 });
      await waitForGatewayAdmission((snapshot) => snapshot.inflight === 1 && snapshot.ownerQueued === 0);
      const firstCallDeadline = Date.now() + 1_500;
      while (upstreamInferenceRequestCount !== 1 && Date.now() < firstCallDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(upstreamInferenceRequestCount).toBe(1);

      const target = new URL(url("/v1/chat/completions"));
      queuedReq = httpRequest(target, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.plaintextKey}`,
        },
      });
      queuedReq.on("error", () => {}); // The test intentionally destroys this waiting client.
      const queuedClosed = new Promise<void>((resolve) => queuedReq!.once("close", resolve));
      queuedReq.end(requestBody);
      await waitForGatewayAdmission((snapshot) => snapshot.ownerQueued === 1);

      queuedReq.destroy();
      expect(await settlesWithin(queuedClosed, 1_000)).toBe(true);
      const disconnected = await waitForGatewayAdmission((snapshot) => snapshot.inflight === 1 && snapshot.ownerQueued === 0);
      expect(disconnected).toMatchObject({ inflight: 1, ownerQueued: 0 });
      expect(upstreamInferenceRequestCount).toBe(1);

      const releaseFirst = releaseStall;
      releaseStall = null;
      releaseFirst?.();
      expect((await heldP).status).toBe(200);
      heldP = null;
      const idle = await waitForGatewayAdmission((snapshot) => snapshot.inflight === 0 && snapshot.ownerQueued === 0);
      expect(idle).toMatchObject({ inflight: 0, ownerQueued: 0 });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(upstreamInferenceRequestCount).toBe(1);
      expect(lookupKey(owner.plaintextKey)!.creditsUsed).toBe(7);
      const daily = getDb().prepare("SELECT tokens FROM key_usage_daily WHERE alias = ?")
        .get(owner.record.alias) as { tokens: number } | undefined;
      expect(daily?.tokens ?? 0).toBe(7);
      queuedReq = null;
    } finally {
      queuedReq?.destroy();
      for (let i = 0; i < 4; i++) {
        const release = releaseStall;
        releaseStall = null;
        release?.();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await heldP?.catch(() => undefined);
      await restartGatewayWithHostMemory("enforce");
    }
  });

  it("max_tokens cap: a request above the per-request cap is clamped before proxying", async () => {
    const minted = mintKey({ alias: "cap", tier: "guest" }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { max_tokens: 99999 });
    expect(res.status).toBe(200);
    const sent = JSON.parse(lastUpstreamBody) as { max_tokens?: number };
    expect(sent.max_tokens).toBe(256); // HOMESERVER_PER_REQUEST_MAX_TOKENS
  });

  it("max_completion_tokens is honoured as max_tokens and never forwarded (INFER-678)", async () => {
    const guest = mintKey({ alias: "mct", tier: "guest" }, DEFAULTS);
    const sent = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
      expect((await chat(guest.plaintextKey, body)).status).toBe(200);
      return JSON.parse(lastUpstreamBody) as Record<string, unknown>;
    };
    // Below the cap: the caller's own limit applies instead of the fleet default.
    const low = await sent({ max_completion_tokens: 40 });
    expect(low["max_tokens"]).toBe(40);
    expect(low).not.toHaveProperty("max_completion_tokens");
    // Above the cap: clamped, and the raw value cannot reach the backend beside the clamped one.
    const high = await sent({ max_completion_tokens: 99999 });
    expect(high["max_tokens"]).toBe(256);
    expect(high).not.toHaveProperty("max_completion_tokens");
    // Both present: max_tokens keeps its meaning.
    expect((await sent({ max_tokens: 30, max_completion_tokens: 99999 }))["max_tokens"]).toBe(30);
    // llama-server's native spelling cannot bypass the cap or the reservation either.
    const native = await sent({ max_tokens: 1, n_predict: 200_000 });
    expect(native["max_tokens"]).toBe(1);
    expect(native).not.toHaveProperty("n_predict");
    // Nor can the native name for `n` multiply the single completion that was reserved.
    expect(await sent({ n: 1, n_cmpl: 4 })).not.toHaveProperty("n_cmpl");
    // A non-number falls back to the fleet default.
    expect((await sent({ max_completion_tokens: "9" }))["max_tokens"]).toBe(256);
    // Same floor as max_tokens.
    expect((await chat(guest.plaintextKey, { max_completion_tokens: 0 })).status).toBe(400);
  });

  it("an explicit owner-tier max_tokens is not held to the fleet cap", async () => {
    const owner = mintKey({ alias: "owner-cap", tier: "owner" }, DEFAULTS);
    const res = await chat(owner.plaintextKey, { max_tokens: 99999 });
    expect(res.status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as { max_tokens?: number }).max_tokens).toBe(99999);
  });

  it("a long owner request is not refused by its own TPM window for asking for headroom", async () => {
    const owner = mintKey({ alias: "owner-tpm", tier: "owner" }, { ...DEFAULTS, tpm: 20_000 });
    const res = await chat(owner.plaintextKey, { max_tokens: 99999 });
    expect(res.status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as { max_tokens?: number }).max_tokens).toBe(99999);
    const guest = mintKey({ alias: "guest-tpm", tier: "guest" }, { ...DEFAULTS, tpm: 200 });
    expect((await chat(guest.plaintextKey, { max_tokens: 99999 })).status).toBe(429);
  });

  it("a large data-URL image is reserved at the per-image budget, not its base64 size (INFER-548)", async () => {
    const guest = mintKey({ alias: "guest-vision", tier: "guest" }, { ...DEFAULTS, tpm: 20_000 });
    const image = `data:image/png;base64,${"A".repeat(1_000_000)}`;
    const res = await chat(guest.plaintextKey, {
      messages: [{ role: "user", content: [
        { type: "text", text: "describe" },
        { type: "image_url", image_url: { url: image } },
      ] }],
    });
    expect(res.status).toBe(200);
    // A data URL hidden in a text part is still text and still hits the same TPM limit.
    const disguised = await chat(guest.plaintextKey, {
      messages: [{ role: "user", content: [{ type: "text", text: image }] }],
    });
    expect(disguised.status).toBe(429);
  });

  it("a budgeted owner key keeps the ordinary max_tokens ceiling", async () => {
    const daily = mintKey({ alias: "owner-daily", tier: "owner" }, { ...DEFAULTS, dailyTokenBudget: 500_000 });
    expect((await chat(daily.plaintextKey, { max_tokens: 99999 })).status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as { max_tokens?: number }).max_tokens).toBe(256);
    const credited = mintKey({ alias: "owner-credit", tier: "owner", creditLimit: 500_000 }, DEFAULTS);
    expect((await chat(credited.plaintextKey, { max_tokens: 99999 })).status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as { max_tokens?: number }).max_tokens).toBe(256);
  });

  it("an owner-tier request that omits max_tokens keeps the fleet default", async () => {
    const owner = mintKey({ alias: "owner-default", tier: "owner" }, DEFAULTS);
    const res = await chat(owner.plaintextKey, {});
    expect(res.status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as { max_tokens?: number }).max_tokens).toBe(256);
  });

  it("VibeThinker may explicitly use its larger model-specific max_tokens ceiling", async () => {
    const minted = mintKey({ alias: "vibe-cap", tier: "guest" }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { model: "vibethinker-3b", max_tokens: 99999 });
    expect(res.status).toBe(200);
    const sent = JSON.parse(lastUpstreamBody) as { max_tokens?: number };
    expect(sent.max_tokens).toBe(32768);
  });

  it("max_tokens floor: max_tokens 0 → 400 invalid_request_error (Fix #3)", async () => {
    const minted = mintKey({ alias: "mt-zero", tier: "guest" }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { max_tokens: 0 });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { code: string; type: string; param: string | null } };
    expect(j.error.code).toBe("invalid_request_error");
    expect(j.error.type).toBe("invalid_request_error");
    expect(j.error.param).toBe("max_tokens");
  });

  it("max_tokens floor: a negative max_tokens → 400 (Fix #3)", async () => {
    const minted = mintKey({ alias: "mt-neg", tier: "guest" }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { max_tokens: -5 });
    expect(res.status).toBe(400);
  });

  it("/delegate is owner-only: a guest key → 403 route_not_allowed (Fix #5)", async () => {
    const guest = mintKey({ alias: "del-guest", tier: "guest" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${guest.plaintextKey}` },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(res.status).toBe(403);
    const j = (await res.json()) as { error: { code: string } };
    expect(j.error.code).toBe("route_not_allowed");
  });

  it("/delegate is owner-only: an owner key is NOT rejected at the route gate (Fix #5)", async () => {
    const owner = mintKey({ alias: "del-owner", tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({}), // no prompt → handler-level 400, NOT a 403 route refusal
    });
    // The owner passes the route gate; the missing-prompt error is a 400 from the handler,
    // proving the owner reached the handler (not a 403 route refusal).
    expect(res.status).not.toBe(403);
    expect(res.status).toBe(400);
  });

  it("#132 starts a valid-label shadow cascade after the foreground delegate response", async () => {
    expect(loadConfig().reviewCascadeShadow).toMatchObject({
      mode: "shadow", gptModel: "gpt-oss-120b", qwenModel: "qwen35-122b-a10b", taskTypes: ["code-review"],
    });
    mockMode = "sse";
    const owner = mintKey({ alias: `cascade-owner-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({
        taskType: "code-review",
        maxTokens: 16,
        prompt: "L1|function findUser(db, id) {\nL2|  return db.query(\"SELECT * FROM users WHERE id = \" + id);\nL3|}",
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ delegated: false, escalate: true, taskType: "code-review" });

    await new Promise((resolve) => setTimeout(resolve, 10));
    const { reviewCascadeShadowIdle } = await import("../src/homeserver/review-cascade-shadow.js");
    await reviewCascadeShadowIdle();
    // The mock's "ok" is deliberately invalid candidate JSON. One GPT recall call proves the
    // cascade ran; the invalid output prevents a second precision call.
    expect(upstreamInferenceRequestCount).toBe(1);
    expect(JSON.parse(lastUpstreamBody)).toMatchObject({ response_format: { type: "json_object" } });
    const metrics = await (await fetch(url("/metrics"), {
      headers: { authorization: `Bearer ${owner.plaintextKey}` },
    })).text();
    expect(metrics).toContain('homeserver_review_cascade_runs_total{terminal="candidate-invalid"} 1');
  });

  it("#87: an explicit classify delegate request has a non-empty JSON outcome", async () => {
    const owner = mintKey({ alias: `delegate-classify-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({
        prompt: "Classify this short request.",
        taskType: "classify",
        modelId: "m1",
        maxTokens: 16,
      }),
    });

    const raw = await res.text();
    expect(raw).not.toBe("");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.status).toBe(200);
    expect(JSON.parse(raw)).toMatchObject({
      taskType: "classify",
      delegated: true,
    });
  });

  it("a minted owner can look up chat and direct-delegate exposure without raw task text", async () => {
    const chatOwner = mintKey(
      { alias: "task-exposure-chat-owner", tier: "owner", scope: "admin", modelAllowList: ["m1"] },
      DEFAULTS
    );
    // /delegate is intentionally restricted to an unscoped owner key because the orchestrator
    // may select a model after admission; pin m1 in the request so the asserted metadata is stable.
    const owner = mintKey({ alias: "task-exposure-owner", tier: "owner", scope: "admin" }, DEFAULTS);
    const chatMarker = "EXPOSURE_CHAT_RAW_MARKER_257";
    const legacyOwnerChatMarker = "EXPOSURE_LEGACY_OWNER_CHAT_MARKER_257";
    const delegateMarker = "EXPOSURE_DELEGATE_RAW_MARKER_257";

    const chatResponse = await chat(chatOwner.plaintextKey, {
      messages: [{ role: "user", content: chatMarker }],
    });
    expect(chatResponse.status).toBe(200);
    const legacyOwnerChatResponse = await chat(ADMIN, {
      messages: [{ role: "user", content: legacyOwnerChatMarker }],
    });
    expect(legacyOwnerChatResponse.status).toBe(200);

    const delegateResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({
        prompt: delegateMarker,
        taskType: "extract",
        modelId: "m1",
        maxTokens: 16,
      }),
    });
    expect(delegateResponse.status).toBe(200);

    const chatHash = taskTextFingerprint(chatMarker).sha256;
    const legacyOwnerChatHash = taskTextFingerprint(legacyOwnerChatMarker).sha256;
    const delegateHash = taskTextFingerprint(delegateMarker).sha256;
    const lookup = await fetch(url("/admin/task-exposures/lookup"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({
        fingerprint_version: taskFingerprintVersion,
        fingerprints: [chatHash, legacyOwnerChatHash, delegateHash],
      }),
    });
    expect(lookup.status).toBe(200);
    expect(lookup.headers.get("cache-control")).toBe("no-store");
    const raw = await lookup.text();
    expect(raw).not.toContain(chatMarker);
    expect(raw).not.toContain(legacyOwnerChatMarker);
    expect(raw).not.toContain(delegateMarker);
    const body = JSON.parse(raw) as {
      coverage: { coverage_complete: boolean; historical_backfill_complete: boolean; incomplete_reasons: string[] };
      results: Array<{ fingerprint_sha256: string; seen: boolean; lanes: string[]; model_ids: string[]; harness_ids: string[] }>;
    };
    expect(body.coverage.coverage_complete).toBe(true);
    expect(body.coverage.historical_backfill_complete).toBe(false);
    expect(body.coverage.incomplete_reasons.length).toBeGreaterThan(0);
    expect(body.results.find((row) => row.fingerprint_sha256 === chatHash)).toMatchObject({
      seen: true,
      lanes: ["chat"],
      model_ids: ["m1"],
      harness_ids: ["openai-chat"],
    });
    const legacyExposure = body.results.find((row) => row.fingerprint_sha256 === legacyOwnerChatHash)!;
    expect(legacyExposure).toMatchObject({
      seen: true,
      lanes: ["chat"],
      harness_ids: ["openai-chat"],
    });
    // The implicit model may be resolved from a prior discovery cache. The static principal's
    // exposure must never invent any ID beyond the mock backend's actual m1 model.
    expect([[], ["m1"]]).toContainEqual(legacyExposure.model_ids);
    expect(body.results.find((row) => row.fingerprint_sha256 === delegateHash)).toMatchObject({
      seen: true,
      lanes: ["delegate"],
      model_ids: ["m1"],
      harness_ids: ["delegate-local"],
    });
  });

  it("finds a stamped Hugin delegate task by its canonical identity, distinct from its rendered prompt (#4)", async () => {
    const owner = mintKey({ alias: `task-exposure-canonical-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const { requestBody } = await makeStampedDelegateRequest(owner);
    // Grimnir's vendored bc8cf09 "ASCII trim" vector — the fixture's raw_fingerprint.digest was
    // constructed to equal this exact vector (see tests/fixtures/learning-task-contract/PROVENANCE.md).
    const vectors = JSON.parse(readFileSync(
      new URL("./fixtures/learning-task-contract/raw-fingerprint-vectors.json", import.meta.url),
      "utf8",
    )) as Array<{ name: string; input_text: string; expected_sha256: string }>;
    const asciiVector = vectors.find((v) => v.name === "ASCII trim")!;
    expect(requestBody.learningTaskStamp.raw_fingerprint.digest).toBe(asciiVector.expected_sha256);
    // The rendered prompt actually sent to the model is DIFFERENT bytes from the raw logical task
    // the canonical fingerprint identifies — the whole point of AC1.
    expect(requestBody.prompt).not.toBe(asciiVector.input_text);

    const delegateResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(delegateResponse.status).toBe(200);

    const renderedHash = taskTextFingerprint(requestBody.prompt as string).sha256;
    const lookup = await fetch(url("/admin/task-exposures/lookup"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({
        fingerprint_version: taskFingerprintVersion,
        fingerprints: [renderedHash],
        canonical: [{
          fingerprint_sha256: asciiVector.expected_sha256,
          exact_bytes: {
            encoding: "utf-8",
            byte_length: Buffer.byteLength(asciiVector.input_text, "utf8"),
            text: asciiVector.input_text,
          },
        }],
      }),
    });
    expect(lookup.status).toBe(200);
    const body = await lookup.json() as {
      results: Array<{
        fingerprint_sha256: string;
        identity_kind: string;
        seen: boolean;
        unseen_claim_supported: boolean;
        lanes: string[];
      }>;
    };
    expect(body.results.find((r) => r.fingerprint_sha256 === renderedHash)).toMatchObject({
      identity_kind: "rendered-prompt",
      seen: true,
      lanes: ["delegate"],
    });
    // Found via its CANONICAL identity even though its rendered prompt never appeared in this query.
    expect(body.results.find((r) => r.fingerprint_sha256 === asciiVector.expected_sha256)).toMatchObject({
      identity_kind: "canonical-raw",
      seen: true,
      unseen_claim_supported: true,
      lanes: ["delegate"],
    });
  });

  it("#5: a stamped /delegate call binds a real, reconstructable evidence identity to its ledger row", async () => {
    // Production-wiring regression: gateway.ts's handleDelegate threads the SAME admitted stamp
    // that already drives canonicalTaskFingerprintSha256 into orchestrator.delegate() as
    // learningTaskStamp, which binds DelegationRecord.evidenceIdentity on the real write path
    // (previously nothing populated it at all — PR #28 shipped only the pure derivation + storage).
    const owner = mintKey({ alias: `evidence-identity-http-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const { requestBody } = await makeStampedDelegateRequest(owner);
    // A never-elsewhere-used-in-this-file taskType (still a valid taxonomy enum member — the stamp
    // schema restricts task_type.id to the fixed taxonomy list). This file's shared real ledger DB
    // accumulates evidence across its many "summarize"/"m1" delegate calls, and enough accrued
    // failures freeze that cell to not_viable, which makes shouldDelegate skip the local attempt
    // entirely (no ledgerId at all). A fresh cell keeps this test's verdict "unknown" (always
    // delegate:true) regardless of what order it runs in relative to its siblings.
    requestBody.taskType = "other";
    requestBody.learningTaskStamp.task_type.id = "other";

    const delegateResponse = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(delegateResponse.status).toBe(200);
    const delegateResult = await delegateResponse.json() as { ledgerId?: string };
    expect(delegateResult.ledgerId).toBeDefined();

    const { reconstructEvidenceIdentity } = await import("../src/homeserver/ledger.js");
    const row = getDb()
      .prepare(`SELECT evidence_identity_hash, evidence_lane FROM delegations WHERE id = ?`)
      .get(delegateResult.ledgerId) as { evidence_identity_hash: string | null; evidence_lane: string | null };
    expect(row.evidence_identity_hash).not.toBeNull();
    expect(row.evidence_lane).toBe("delegate");

    const snapshot = reconstructEvidenceIdentity(row.evidence_identity_hash!);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.bundle.lane).toBe("delegate");
    // The stamp's own mechanically-bound fields (harness/tool-policy/logical-task/rendered-prompt)
    // are real digests, sourced from the admitted LearningTaskContract stamp (AC2 reconstructability).
    expect(snapshot!.bundle.harness).toMatchObject({ kind: "digest", id: "homeserver-executor" });
    expect(snapshot!.bundle.toolPolicy.kind).toBe("digest");
    expect(snapshot!.bundle.logicalTask.kind).toBe("digest");
    expect(snapshot!.bundle.renderedPrompt.kind).toBe("digest");
    expect(snapshot!.bundle.taxonomyVersion).toMatchObject({ kind: "label" });
    // This mock upstream doesn't emulate llama-swap's /running shape, so the served-model fields
    // honestly disclose "not-observed" rather than fabricating a model/config identity — the exact
    // fail-safe behaviour resolveServedModelIdentity is built for.
    expect(snapshot!.bundle.modelArtifact.kind).toBe("unknown");
    expect(snapshot!.bundle.configEpoch.kind).toBe("unknown");
  });

  it("releases a first-attempt stamped claim on memory refusal, then recovers the successful retry", async () => {
    const owner = mintKey({ alias: `stamped-memory-first-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const { requestBody } = await makeStampedDelegateRequest(owner);
    requestBody.taskType = "other";
    requestBody.learningTaskStamp.task_type.id = "other";
    hostMemoryAvailableGib = 10;

    const { ensureLearningTaskAdmissionSchema } = await import("../src/homeserver/learning-task-admission-store.js");
    ensureLearningTaskAdmissionSchema();
    const admissionsBefore = tableCount("learning_task_admissions");
    const qualityEvidenceBefore = tableCount("delegations");
    const refused = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("7");
    expect((await refused.json()) as { error: { code: string } }).toMatchObject({ error: { code: "insufficient_memory" } });
    expect(upstreamInferenceRequestCount).toBe(0);
    expect(tableCount("learning_task_admissions")).toBe(admissionsBefore);
    expect(tableCount("delegations")).toBe(qualityEvidenceBefore);

    hostMemoryAvailableGib = 90;
    const accepted = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(accepted.status).toBe(200);
    const acceptedBody = await accepted.json() as { ledgerId?: string; learningTaskGatewayEcho?: unknown };
    expect(acceptedBody.ledgerId).toEqual(expect.any(String));
    expect(acceptedBody.learningTaskGatewayEcho).toBeDefined();
    expect(upstreamInferenceRequestCount).toBe(1);

    const replay = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      outcome: "error",
      learningTaskAdmission: { recovered: true, outcomeAvailable: false },
    });
    expect(upstreamInferenceRequestCount).toBe(1);
  });

  it("preserves a stamped claim when format retry is refused after inference began", async () => {
    const owner = mintKey({ alias: `stamped-memory-retry-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const { requestBody } = await makeStampedDelegateRequest(owner);
    requestBody.taskType = "other";
    requestBody.learningTaskStamp.task_type.id = "other";
    mockMode = "format500";
    const qualityEvidenceBefore = tableCount("delegations");

    const refusedRetry = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(refusedRetry.status).toBe(503);
    expect(refusedRetry.headers.get("retry-after")).toBeNull();
    expect((await refusedRetry.json()) as { error: { code: string } }).toMatchObject({ error: { code: "insufficient_memory" } });
    const callsAfterPriorInference = upstreamInferenceRequestCount;
    expect(callsAfterPriorInference).toBeGreaterThan(0);
    expect(tableCount("delegations")).toBe(qualityEvidenceBefore);

    hostMemoryAvailableGib = 90;
    mockMode = "ok";
    const replay = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(requestBody),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      outcome: "error",
      learningTaskAdmission: { recovered: true, outcomeAvailable: false },
    });
    expect(upstreamInferenceRequestCount).toBe(callsAfterPriorInference);
  });

  it("task exposure lookup denies guest and identity-less static admin keys", async () => {
    const guest = mintKey({ alias: "task-exposure-guest", tier: "guest" }, DEFAULTS);
    const requestBody = JSON.stringify({
      fingerprint_version: taskFingerprintVersion,
      fingerprints: [taskTextFingerprint("unknown").sha256],
    });
    for (const token of [guest.plaintextKey, ADMIN]) {
      const response = await fetch(url("/admin/task-exposures/lookup"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: requestBody,
      });
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("route_not_allowed");
    }
  });

  it("task exposure lookup validates the versioned bounded fingerprint contract", async () => {
    const owner = mintKey({ alias: "task-exposure-validation", tier: "owner", scope: "admin" }, DEFAULTS);
    const response = await fetch(url("/admin/task-exposures/lookup"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({ fingerprint_version: "sha256-v0", fingerprints: ["A".repeat(64)] }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string; param: string | null } };
    expect(body.error).toMatchObject({ code: "invalid_request_error", param: "fingerprint_version" });
  });

  function makeExposureReceipt(overrides: Partial<ExposureReceiptEnvelope> = {}): ExposureReceiptEnvelope {
    const base: ExposureReceiptEnvelope = {
      schemaVersion: EXPOSURE_RECEIPT_SCHEMA_VERSION,
      contractVersion: EXPOSURE_RECEIPT_CONTRACT_VERSION,
      kind: "observation",
      receiptId: `receipt-${randomUUID()}`,
      surface: "codex_app",
      fingerprintVersion: taskFingerprintVersion,
      canonicalFingerprintSha256: taskTextFingerprint(`http-exposure-receipt-${randomUUID()}`).sha256,
      provider: "openai",
      requestedModel: "gpt-5-codex",
      effectiveModel: { status: "known", modelId: "gpt-5-codex" },
      modelConfigEpoch: { kind: "label", label: "default-config" },
      harness: { kind: "label", label: "codex-app@1.0.0" },
      reasoningEffort: "medium",
      instructionDigest: { kind: "unknown", reason: "not-observed" },
      promptDigest: { kind: "unknown", reason: "not-observed" },
      skillDigest: { kind: "unknown", reason: "not-observed" },
      toolPolicyDigest: { kind: "unknown", reason: "not-observed" },
      occurredAt: "2026-07-20T10:00:00.000Z",
      producedAt: "2026-07-20T10:00:01.000Z",
      subscriptionNotIndependentNote: SUBSCRIPTION_NOT_INDEPENDENT_NOTE,
    };
    return { ...base, ...overrides };
  }

  it("exposure-receipts intake denies guest and identity-less static admin keys (#10)", async () => {
    const guest = mintKey({ alias: "exposure-receipt-guest", tier: "guest" }, DEFAULTS);
    const body = JSON.stringify(makeExposureReceipt());
    for (const token of [guest.plaintextKey, ADMIN]) {
      const response = await fetch(url("/admin/exposure-receipts"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body,
      });
      expect(response.status).toBe(403);
      const respBody = (await response.json()) as { error: { code: string } };
      expect(respBody.error.code).toBe("route_not_allowed");
    }
  });

  it("#10 AC1: a Codex App exposure receipt is later found seen (and cross-surface linked) via the shared #4 lookup", async () => {
    const owner = mintKey({ alias: `codex-app-work-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const receipt = makeExposureReceipt();

    const intake = await fetch(url("/admin/exposure-receipts"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(receipt),
    });
    expect(intake.status).toBe(200);
    const intakeBody = await intake.json() as { status: string; admission: string; surface: string };
    expect(intakeBody).toMatchObject({ status: "admitted", admission: "created", surface: "codex_app" });

    const lookup = await fetch(url("/admin/task-exposures/lookup"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({
        fingerprint_version: taskFingerprintVersion,
        fingerprints: [],
        canonical: [{ fingerprint_sha256: receipt.canonicalFingerprintSha256 }],
      }),
    });
    expect(lookup.status).toBe(200);
    const lookupBody = await lookup.json() as {
      results: Array<{ seen: boolean; lanes: string[]; external_surfaces: string[]; model_ids: string[] }>;
    };
    expect(lookupBody.results[0]).toMatchObject({
      seen: true,
      lanes: ["external-producer"],
      external_surfaces: ["codex_app"],
      model_ids: ["gpt-5-codex"],
    });

    // Redelivering the exact same receipt is an idempotent no-op (duplicate).
    const replay = await fetch(url("/admin/exposure-receipts"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(receipt),
    });
    expect(replay.status).toBe(200);
    const replayBody = await replay.json() as { admission: string };
    expect(replayBody.admission).toBe("exact-existing");
  });

  it("#10: exposure-receipts intake rejects an unsupported schema version with a specific reason", async () => {
    const owner = mintKey({ alias: `codex-cli-reject-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const receipt = { ...makeExposureReceipt(), schemaVersion: 999 };
    const response = await fetch(url("/admin/exposure-receipts"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(receipt),
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { status: string; reason: string };
    expect(body).toMatchObject({ status: "rejected", reason: "unsupported-schema-version" });
  });

  it("#10: producer heartbeat endpoint accepts a registered surface and rejects an unknown one", async () => {
    const owner = mintKey({ alias: `pi-heartbeat-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const ok = await fetch(url("/admin/exposure-receipts/heartbeat"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({ surface: "pi" }),
    });
    expect(ok.status).toBe(200);
    const okBody = await ok.json() as { status: string; surface: string };
    expect(okBody).toMatchObject({ status: "ok", surface: "pi" });

    const bad = await fetch(url("/admin/exposure-receipts/heartbeat"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({ surface: "not-a-real-surface" }),
    });
    expect(bad.status).toBe(400);
  });

  it("keeps the exposure admin JSON byte caps and parser errors route-specific", async () => {
    const owner = mintKey({ alias: `exposure-json-bounds-${randomUUID()}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const targets = [
      { path: "/admin/task-exposures/lookup", maxBytes: 32 * 1024 },
      { path: "/admin/exposure-receipts", maxBytes: 16 * 1024 },
      { path: "/admin/exposure-receipts/heartbeat", maxBytes: 4 * 1024 },
    ];

    for (const target of targets) {
      const atLimit = await fetch(url(target.path), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
        body: " ".repeat(target.maxBytes),
      });
      expect(atLimit.status, `${target.path} must accept exactly ${target.maxBytes} bytes`).toBe(400);
      expect(await atLimit.json()).toMatchObject({
        error: { code: "invalid_request_error", message: "Request body must be valid JSON." },
      });

      const overLimit = await fetch(url(target.path), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
        body: " ".repeat(target.maxBytes + 1),
      });
      expect(overLimit.status, `${target.path} must reject ${target.maxBytes + 1} bytes`).toBe(413);
      expect(await overLimit.json()).toMatchObject({ error: { code: "payload_too_large" } });
    }
  });

  it("duplicate alias mint → clean 409, no SQLite string in the body (Fix #10)", async () => {
    const make = () =>
      fetch(url("/admin/keys"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ alias: "dup-alias", tier: "guest" }),
      });
    const first = await make();
    expect(first.status).toBe(201);
    const second = await make();
    expect([400, 409]).toContain(second.status);
    const bodyText = await second.text();
    expect(bodyText).not.toMatch(/UNIQUE constraint/i);
    expect(bodyText).not.toMatch(/api_keys/);
    const j = JSON.parse(bodyText) as { error: { code: string } };
    expect(j.error.code).toBe("alias_exists");
  });

  it("stream:true is piped as text/event-stream, bytes passed through (Fix #4/#6)", async () => {
    mockMode = "sse";
    const minted = mintKey({ alias: "streamer", tier: "guest" }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { stream: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("data:");
    expect(text).toContain('"delta"');
    expect(text).toContain("[DONE]");
  });

  it("a stream whose usage frame lacks total_tokens is billed from its reported counts", async () => {
    mockMode = "sse-partial-usage";
    const minted = mintKey({ alias: `partial-usage-${randomUUID()}`, tier: "guest", creditLimit: 100_000 }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { stream: true });
    expect(res.status).toBe(200);
    await res.text();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(7);
  });

  it("legacy static keys still authenticate as guest tier", async () => {
    const res = await chat("legacy-user-key", {});
    expect(res.status).toBe(200);
  });

  it("error envelopes are uniform JSON with the 4-field error object", async () => {
    // 401 path
    const unauth = await chat("nope", {});
    expect(unauth.headers.get("content-type")).toContain("application/json");
    const uj = (await unauth.json()) as { error: Record<string, unknown> };
    for (const f of ["message", "type", "code", "param"]) expect(f in uj.error).toBe(true);
  });

  it("admin endpoints reject a non-admin key", async () => {
    const minted = mintKey({ alias: "not-admin", tier: "guest" }, DEFAULTS);
    const res = await fetch(url("/admin/keys"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.plaintextKey}` },
      body: JSON.stringify({ alias: "x", tier: "guest" }),
    });
    expect(res.status).toBe(403);
  });

  // ─── Fix #1 (HIGH-2) — billing integrity: no successful completion ⇒ no charge ────────
  it("a 500 upstream → 502 sanitized envelope, accrues 0 credits, no body leak (#23)", async () => {
    mockMode = "error500";
    const minted = mintKey({ alias: "bill-500", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);

    const res = await chat(minted.plaintextKey, {});
    // #23: a non-404 upstream error is normalized to a static 502 upstream_unavailable envelope
    // (the upstream status + body are NOT forwarded verbatim — they could leak internal detail).
    expect(res.status).toBe(502);
    const bodyText = await res.text();
    expect(bodyText).not.toContain("boom"); // the upstream error body is not echoed
    const j = JSON.parse(bodyText) as { error: { code: string } };
    expect(j.error.code).toBe("upstream_unavailable");
    // The upstream body even carried a usage frame; it must NOT be billed on a non-2xx.
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);
  });

  it("a non-JSON 2xx body charges only the prompt estimate, never effectiveMax", async () => {
    mockMode = "nonjson";
    const minted = mintKey({ alias: "bill-nonjson", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);

    const res = await chat(minted.plaintextKey, {});
    expect(res.status).toBe(200);
    const used = lookupKey(minted.plaintextKey)!.creditsUsed;
    // Prompt estimate is ceil(bodyLen/4) — small; must be well under the 256-token cap and
    // strictly greater than 0 (a successful 2xx still charges the prompt).
    expect(used).toBeGreaterThan(0);
    expect(used).toBeLessThan(256);
  });

  // ─── C2 (CRITICAL) — a failed/timeout upstream is NOT billed at the full estimate ─────
  it("C2: an upstream that resets the connection charges 0 credits (no billing on failure)", async () => {
    mockMode = "reset";
    const minted = mintKey({ alias: "c2-reset", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);

    // The gateway's fetch rejects (connection reset) → the request errors. The reservation must be
    // reconciled to ZERO, NOT charged the full estimate (which would be est = prompt + cap ≈ 256+).
    const res = await chat(minted.plaintextKey, {}).catch(() => null);
    // The gateway returns a 5xx (or the socket closes); either way nothing was completed.
    if (res) expect(res.status).toBeGreaterThanOrEqual(500);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);
  });

  // ─── M1 — a request rejected at admission must NOT consume the daily budget ───────────
  it("M1: a guest 503'd at admission does not burn its daily token budget", async () => {
    mockMode = "stall";
    // Owner holds the single slot. The guest has a daily budget so that double-charging the
    // rejected request's estimate against the daily counter would block its next (real) call.
    const owner = mintKey({ alias: "m1-owner", tier: "owner", scope: "admin", maxParallel: 1 }, DEFAULTS);
    const guest = mintKey({ alias: "m1-guest", tier: "guest", dailyTokenBudget: 400 }, DEFAULTS);

    const heldP = chat(owner.plaintextKey, {});
    await new Promise((r) => setTimeout(r, 50));

    // Guest is rejected with 503 (slot busy). Its reserved estimate must be rolled back.
    const busy = await chat(guest.plaintextKey, {});
    expect(busy.status).toBe(503);

    // Release the owner so the slot frees, then switch the upstream back to normal so the guest's
    // real follow-up actually completes (rather than hitting the still-stalled handler).
    if (releaseStall) releaseStall();
    await heldP;
    await new Promise((r) => setTimeout(r, 30));
    mockMode = "ok";

    // The guest's daily budget (400) must be intact: a fresh real request fits (est ≈ prompt +
    // capped completion). Had the 503 burned its estimate, the daily counter would be polluted.
    const real = await chat(guest.plaintextKey, {});
    expect(real.status).toBe(200);
  });

  // ─── #8 — the OpenAI `n` parameter is clamped to a single completion ──────────────────
  it("#8: a request with n=5 is clamped to n=1 before proxying upstream", async () => {
    const minted = mintKey({ alias: "n-clamp", tier: "guest" }, DEFAULTS);
    const res = await chat(minted.plaintextKey, { n: 5 });
    expect(res.status).toBe(200);
    const sent = JSON.parse(lastUpstreamBody) as { n?: number };
    expect(sent.n).toBe(1);
  });

  it("keeps prompt caching server-owned and strips client-directed slot/cache-reuse controls", async () => {
    const minted = mintKey({ alias: "cache-policy", tier: "guest" }, DEFAULTS);
    const res = await chat(minted.plaintextKey, {
      cache_prompt: false,
      id_slot: 0,
      n_cache_reuse: 1,
    });
    expect(res.status).toBe(200);
    const sent = JSON.parse(lastUpstreamBody) as Record<string, unknown>;
    expect(sent["cache_prompt"]).toBe(true);
    expect(sent).not.toHaveProperty("id_slot");
    expect(sent).not.toHaveProperty("n_cache_reuse");
  });

  // ─── #7 — GET /ledger is admin-gated (no guest data exposure) ─────────────────────────
  it("#7: a guest key gets 403 on GET /ledger", async () => {
    const guest = mintKey({ alias: "ledger-guest", tier: "guest" }, DEFAULTS);
    const res = await fetch(url("/ledger"), { headers: { authorization: `Bearer ${guest.plaintextKey}` } });
    expect(res.status).toBe(403);
    // An admin-gate rejection is a ROUTE-permission failure, not a model-allow-list violation.
    // Mislabelling it `model_not_allowed` (the old behaviour) polluted /metrics + request_log —
    // an internal service hitting /ledger with a non-admin key showed up as hundreds of phantom
    // model-allow-list rejections, masking what was actually an auth-scope misconfiguration.
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("route_not_allowed");
  });

  it("#7: an owner/admin key still gets 200 on GET /ledger", async () => {
    const res = await fetch(url("/ledger"), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
  });

  // ─── #227 — id-addressable ledger reads: join a ledgerId back to its evidence row ─────
  it("#227: GET /ledger recent[] rows carry an id", async () => {
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    recordDelegation({ taskType: "ledger-id-recent-test", modelId: "m1", prompt: "x", outcome: "pass" });
    const res = await fetch(url("/ledger"), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { recent: Array<{ id?: string; taskType: string }> };
    const row = body.recent.find((r) => r.taskType === "ledger-id-recent-test");
    expect(row).toBeDefined();
    expect(typeof row!.id).toBe("string");
    expect(row!.id!.length).toBeGreaterThan(0);
  });

  // ─── #233 — verifier-kind + unverifiedShare/formatOnlyShare, additive on GET /ledger ──
  it("#233: GET /ledger report[] rows carry unverifiedShare/formatOnlyShare and recent[] rows carry verifierKind, additively", async () => {
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    const taskType = "ledger-233-report-test";
    const modelId = "m233";
    recordDelegation({ taskType, modelId, prompt: "a", outcome: "unverified" });
    recordDelegation({ taskType, modelId, prompt: "b", outcome: "pass", verifier: "jsonValid" });
    recordDelegation({ taskType, modelId, prompt: "c", outcome: "pass", verifier: "sqlExec" });

    const res = await fetch(url("/ledger"), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      report: Array<{
        taskType: string;
        modelId: string;
        verdict: string;
        attempts: number;
        unverifiedShare: number;
        formatOnlyShare: number;
      }>;
      recent: Array<{ taskType: string; verifier: string | null; verifierKind: string }>;
    };

    // Existing fields on report rows are still present — additive, never replaced.
    const row = body.report.find((r) => r.taskType === taskType && r.modelId === modelId);
    expect(row).toBeDefined();
    expect(typeof row!.verdict).toBe("string");
    expect(row!.attempts).toBe(2); // the unverified row is excluded from verdict-relevant attempts
    expect(row!.unverifiedShare).toBeCloseTo(1 / 3, 5);
    expect(row!.formatOnlyShare).toBeCloseTo(0.5, 5); // 1 mechanical-format (jsonValid) / 2 attempts

    const recentRow = body.recent.find((r) => r.taskType === taskType && r.verifier === "sqlExec");
    expect(recentRow).toBeDefined();
    expect(recentRow!.verifierKind).toBe("truth-oriented");
  });

  it("#234: GET /ledger excludes shadow evidence by default and includes it only on explicit opt-in", async () => {
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    const taskType = "ledger-234-shadow-test";
    const modelId = "shadow-candidate";
    recordDelegation({
      taskType,
      modelId,
      prompt: "x",
      outcome: "pass",
      verifier: "shadow-vs-frontier",
      shadow: true,
      source: "shadow",
    });

    const normal = await fetch(url("/ledger"), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(normal.status).toBe(200);
    const normalBody = (await normal.json()) as {
      report: Array<{ taskType: string }>;
      recent: Array<{ taskType: string; shadow: boolean }>;
      includeShadow: boolean;
    };
    expect(normalBody.includeShadow).toBe(false);
    expect(normalBody.report.some((r) => r.taskType === taskType)).toBe(false);
    expect(normalBody.recent.find((r) => r.taskType === taskType)?.shadow).toBe(true);

    const optedIn = await fetch(url("/ledger?includeShadow=1"), {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(optedIn.status).toBe(200);
    const optedInBody = (await optedIn.json()) as {
      report: Array<{ taskType: string; attempts: number }>;
      includeShadow: boolean;
    };
    expect(optedInBody.includeShadow).toBe(true);
    expect(optedInBody.report.find((r) => r.taskType === taskType)?.attempts).toBe(1);
  });

  it("#227: GET /ledger/:id returns the exact evidence row for a ledgerId (owner/admin)", async () => {
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    const id = recordDelegation({
      taskType: "ledger-id-get-test",
      modelId: "m1",
      prompt: "x",
      outcome: "fail",
      verifier: "tsGate",
    });
    const res = await fetch(url(`/ledger/${id}`), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; taskType: string; modelId: string; outcome: string; verifier: string | null };
    expect(body.id).toBe(id);
    expect(body.taskType).toBe("ledger-id-get-test");
    expect(body.modelId).toBe("m1");
    expect(body.outcome).toBe("fail");
    expect(body.verifier).toBe("tsGate");
  });

  it("#61: a stamped /delegate ledger row resolves to its exact admitted attempt and evidence identity", async () => {
    const owner = mintKey({
      alias: `service-hugin-ledger-binding-${randomUUID()}`,
      tier: "owner",
      scope: "admin",
      creditLimit: 1_000_000,
    }, DEFAULTS);
    const first = await makeStampedDelegateRequest(owner);
    first.stamp.task_type.id = "memory-decision";
    first.requestBody.taskType = "memory-decision";
    const firstDelegate = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify(first.requestBody),
    });
    expect(firstDelegate.status).toBe(200);
    const firstResult = await firstDelegate.json() as { ledgerId?: string };
    expect(firstResult.ledgerId).toBeDefined();

    const second = await makeStampedDelegateRequest(owner);
    second.stamp.attempt_id = "attempt-2";

    const resolved = await fetch(url(`/ledger/${firstResult.ledgerId}`), {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(resolved.status).toBe(200);
    const row = await resolved.json() as Record<string, unknown>;
    expect(row).toMatchObject({
      id: firstResult.ledgerId,
      taskType: first.requestBody.taskType,
      modelId: "m1",
      learningTaskBinding: "bound",
      taskInstanceId: first.stamp.task_instance_id,
      attemptId: first.stamp.attempt_id,
    });
    expect(row.learningTaskAdmissionId).toEqual(expect.any(String));
    expect(row.evidenceIdentityHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    // Holding the first ledger id can never silently resolve to the newer task/attempt. Hugin can
    // fail closed by comparing these exact immutable fields before writing registry evidence.
    expect(row.taskInstanceId).not.toBe(second.stamp.task_instance_id);
    expect(row.attemptId).not.toBe(second.stamp.attempt_id);
    expect(row).not.toHaveProperty("prompt");
    expect(row).not.toHaveProperty("output");

    const { recordDelegation, reconstructEvidenceIdentity } = await import("../src/homeserver/ledger.js");
    const snapshot = reconstructEvidenceIdentity(row.evidenceIdentityHash as string);
    expect(snapshot).not.toBeNull();
    const rowCountBefore = (getDb().prepare("SELECT COUNT(*) AS count FROM delegations").get() as { count: number }).count;
    const baseRecord = {
      taskType: first.requestBody.taskType as string,
      modelId: "m1",
      prompt: "not persisted when the binding is invalid",
      outcome: "unverified" as const,
      keyAlias: first.principalId,
      evidenceIdentity: snapshot!.bundle,
    };
    expect(() => recordDelegation({
      ...baseRecord,
      learningTaskAdmissionId: "no-such-admission",
      learningTaskStamp: first.stamp as any,
    })).toThrow(/unknown LearningTask admission/);
    expect(() => recordDelegation({
      ...baseRecord,
      learningTaskAdmissionId: row.learningTaskAdmissionId as string,
      learningTaskStamp: second.stamp as any,
    })).toThrow(/stamp does not match/);
    expect(() => recordDelegation({
      ...baseRecord,
      keyAlias: "service:substituted-principal",
      learningTaskAdmissionId: row.learningTaskAdmissionId as string,
      learningTaskStamp: first.stamp as any,
    })).toThrow(/authenticated principal/);
    const rowCountAfter = (getDb().prepare("SELECT COUNT(*) AS count FROM delegations").get() as { count: number }).count;
    expect(rowCountAfter).toBe(rowCountBefore);
  });

  it("#61: an unstamped legacy row exposes an explicit legacy/null binding", async () => {
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    const id = recordDelegation({
      taskType: "ledger-id-legacy-binding-test",
      modelId: "m1",
      prompt: "must remain content-blind",
      outcome: "unverified",
    });
    const res = await fetch(url(`/ledger/${id}`), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id,
      evidenceIdentityHash: null,
      learningTaskBinding: "legacy",
      learningTaskAdmissionId: null,
      taskInstanceId: null,
      attemptId: null,
    });
  });

  it("#61: a partially populated binding is explicit invalid and cannot look eligible", async () => {
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    const id = recordDelegation({
      taskType: "ledger-id-invalid-binding-test",
      modelId: "m1",
      prompt: "content stays outside the response",
      outcome: "unverified",
    });
    getDb().prepare(`
      UPDATE delegations
         SET learning_task_admission_id = 'dangling-admission'
       WHERE id = ?
    `).run(id);

    const res = await fetch(url(`/ledger/${id}`), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id,
      evidenceIdentityHash: null,
      learningTaskBinding: "invalid",
      learningTaskAdmissionId: "dangling-admission",
      taskInstanceId: null,
      attemptId: null,
    });

    getDb().prepare(`
      UPDATE delegations
         SET learning_task_instance_id = 'task-without-evidence',
             learning_task_attempt_id = 'attempt-without-evidence'
       WHERE id = ?
    `).run(id);
    const missingEvidence = await fetch(url(`/ledger/${id}`), {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(missingEvidence.status).toBe(200);
    expect(await missingEvidence.json()).toMatchObject({
      id,
      evidenceIdentityHash: null,
      learningTaskBinding: "invalid",
      learningTaskAdmissionId: "dangling-admission",
      taskInstanceId: "task-without-evidence",
      attemptId: "attempt-without-evidence",
    });
  });

  it("#227: GET /ledger/:id 404s on an unknown id", async () => {
    const res = await fetch(url("/ledger/no-such-ledger-id"), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("not_found");
  });

  it("#227: GET /ledger/:id is admin-gated, same as GET /ledger (guest → 403)", async () => {
    const { recordDelegation } = await import("../src/homeserver/ledger.js");
    const id = recordDelegation({ taskType: "ledger-id-auth-test", modelId: "m1", prompt: "x", outcome: "pass" });
    const guest = mintKey({ alias: "ledger-id-guest", tier: "guest" }, DEFAULTS);
    const res = await fetch(url(`/ledger/${id}`), { headers: { authorization: `Bearer ${guest.plaintextKey}` } });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("route_not_allowed");
  });

  // ─── #229 — malformed percent-encoding on decoded path segments must 400, not 500 ─────
  it("#229: GET /ledger/% (malformed percent-encoding) → 400 invalid_request_error, not 500", async () => {
    const res = await fetch(url("/ledger/%"), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("invalid_request_error");
  });

  it("#229: DELETE /admin/keys/% (malformed percent-encoding) → 400 invalid_request_error, not 500", async () => {
    const res = await fetch(url("/admin/keys/%"), {
      method: "DELETE",
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("invalid_request_error");
  });

  // ─── #15 — All error paths must return the OpenAI-shaped envelope ────────────────────

  it("#15: invalid JSON body for /v1/chat/completions → 400 envelope, not 500", async () => {
    const minted = mintKey({ alias: "bad-json-chat", tier: "guest" }, DEFAULTS);
    const res = await fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.plaintextKey}` },
      body: "this is not valid json{{",
    });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { message: string; type: string; code: string; param: unknown } };
    // Must carry all four envelope fields — not a bare { error: "string" }.
    for (const f of ["message", "type", "code", "param"]) expect(f in j.error).toBe(true);
    expect(j.error.code).toBe("invalid_request_error");
    expect(j.error.type).toBe("invalid_request_error");
  });

  it("#15: invalid JSON body for /delegate → 400 envelope, not 500", async () => {
    const owner = mintKey({ alias: "bad-json-delegate", tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: "{broken json",
    });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { message: string; type: string; code: string; param: unknown } };
    for (const f of ["message", "type", "code", "param"]) expect(f in j.error).toBe(true);
    expect(j.error.code).toBe("invalid_request_error");
  });

  it("#15: missing 'prompt' on /delegate → 400 envelope with param:prompt", async () => {
    const owner = mintKey({ alias: "no-prompt-del", tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({ taskType: "summarize" }), // valid JSON, but no prompt field
    });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { code: string; param: string | null } };
    expect(j.error.code).toBe("invalid_request_error");
    expect(j.error.param).toBe("prompt");
  });

  it("/delegate rejects malformed sampler controls before admission", async () => {
    const owner = mintKey({ alias: "bad-sampler-delegate", tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({ prompt: "hi", topK: 1.5 }),
    });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { param: string | null } };
    expect(j.error.param).toBe("topK");
  });

  it.each([[-1], [1.5], ["7"], [4294967295]])("/delegate rejects a malformed seed (%j) before admission", async (seed) => {
    const owner = mintKey({ alias: `bad-seed-delegate-${String(seed)}`, tier: "owner", scope: "admin" }, DEFAULTS);
    const res = await fetch(url("/delegate"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${owner.plaintextKey}` },
      body: JSON.stringify({ prompt: "hi", seed }),
    });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { param: string | null } };
    expect(j.error.param).toBe("seed");
  });

  it("#15: missing 'modelKey' on /admin/models/load → 400 envelope with param:modelKey", async () => {
    const res = await fetch(url("/admin/models/load"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({}), // no modelKey
    });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { code: string; param: string | null } };
    expect(j.error.code).toBe("invalid_request_error");
    expect(j.error.param).toBe("modelKey");
  });

  it("#15: missing 'modelKey' on /admin/models/download → 400 envelope with param:modelKey", async () => {
    const res = await fetch(url("/admin/models/download"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({}), // no modelKey
    });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { error: { code: string; param: string | null } };
    expect(j.error.code).toBe("invalid_request_error");
    expect(j.error.param).toBe("modelKey");
  });

  it("#15: unknown route → 404 not_found envelope (not a bare { error: string })", async () => {
    const minted = mintKey({ alias: "unknown-route", tier: "guest" }, DEFAULTS);
    const res = await fetch(url("/no/such/route/exists"), {
      headers: { authorization: `Bearer ${minted.plaintextKey}` },
    });
    expect(res.status).toBe(404);
    const j = (await res.json()) as { error: { message: string; type: string; code: string; param: unknown } };
    for (const f of ["message", "type", "code", "param"]) expect(f in j.error).toBe(true);
    expect(j.error.code).toBe("not_found");
    expect(j.error.type).toBe("invalid_request_error");
    // Message must name the route — not a bare string.
    expect(typeof j.error.message).toBe("string");
    expect((j.error.message as string).length).toBeGreaterThan(0);
  });

  // ─── #23 streaming path — non-404 upstream error → static envelope, no body leak ─────

  it("#23: streaming path: non-404 upstream error → 502 upstream_unavailable envelope, no body leak", async () => {
    mockMode = "error500";
    const minted = mintKey({ alias: "stream-500", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);

    // Explicitly request stream:true — this exercises the streaming-path non-404 guard (#23).
    const res = await chat(minted.plaintextKey, { stream: true });

    // The gateway must normalize the upstream 500 to a 502 upstream_unavailable envelope —
    // NOT forward the upstream status + body verbatim (which would leak internal detail).
    expect(res.status).toBe(502);
    const bodyText = await res.text();
    expect(bodyText).not.toContain("boom"); // upstream error body must not be echoed
    const j = JSON.parse(bodyText) as { error: { code: string; type: string } };
    for (const f of ["message", "type", "code", "param"]) expect(f in j.error).toBe(true);
    expect(j.error.code).toBe("upstream_unavailable");
    expect(j.error.type).toBe("server_error");

    // Billing invariant: a failed upstream call (no successful completion) must charge 0.
    expect(lookupKey(minted.plaintextKey)!.creditsUsed).toBe(0);
  });

  it("grants Clef to an existing open guest key without taking away ordinary chat", async () => {
    mockMode = "systemone-list";
    const key = mintKey({ alias: `clef-open-${randomUUID()}`, tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const adminGrant = (aliases: string[]) => fetch(url("/admin/keys/systemone-grants"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer admin-static-key" },
      body: JSON.stringify({ model: "clef-flash", aliases }),
    });
    for (const invalidBody of ["null", "{"]) {
      const invalid = await fetch(url("/admin/keys/systemone-grants"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer admin-static-key" },
        body: invalidBody,
      });
      expect(invalid.status).toBe(400);
    }
    const before = await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${key.plaintextKey}` } });
    const beforeModels = (await before.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id);
    expect(beforeModels).toContain("m1");
    expect(beforeModels).not.toContain("clef-flash");

    const forbidden = await fetch(url("/admin/keys/systemone-grants"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key.plaintextKey}` },
      body: JSON.stringify({ model: "clef-flash", aliases: [key.record.alias] }),
    });
    expect(forbidden.status).toBe(403);
    expect(lookupKey(key.plaintextKey)!.systemOneModelAllowList).toEqual([]);

    const rejected = await adminGrant([key.record.alias, "missing-key"]);
    expect(rejected.status).toBe(400);
    expect(lookupKey(key.plaintextKey)!.systemOneModelAllowList).toEqual([]);
    const maximalAliases = Array.from({ length: 128 }, (_, index) =>
      "x".repeat(125) + String(index).padStart(3, "0"));
    expect((await adminGrant(maximalAliases)).status).toBe(400);

    const grant = await adminGrant([key.record.alias]);
    expect(grant.status).toBe(200);
    expect(await grant.json()).toMatchObject({ changed: [key.record.alias], unchanged: [] });
    const duplicate = await adminGrant([key.record.alias]);
    expect(await duplicate.json()).toMatchObject({ changed: [], unchanged: [key.record.alias] });
    expect(lookupKey(key.plaintextKey)!.modelAllowList).toEqual([]);

    const after = await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${key.plaintextKey}` } });
    const afterModels = (await after.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id);
    expect(afterModels).toContain("m1");
    expect(afterModels).toContain("clef-flash");
    expect((await chat(key.plaintextKey, {
      model: "m1", messages: [{ role: "user", content: `Clef grant test ${randomUUID()}` }],
    })).status).toBe(200);
    const decision = await fetch(url("/v1/systemone"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key.plaintextKey}` },
      body: JSON.stringify({
        model: "clef-flash",
        state: "The checkout is unavailable for all customers.",
        questions: { urgent: { type: "noul", instructions: "Is this urgent?" } },
      }),
    });
    expect(decision.status).toBe(200);
    expect(lookupKey(key.plaintextKey)!.creditsUsed).toBeGreaterThan(0);
  });

  it("grants the existing Qwen chat model only to exact active customer keys", async () => {
    mockMode = "qwen-list";
    const key = mintKey({ alias: `qwen-customer-${randomUUID()}`, tier: "guest", scope: "inference",
      modelAllowList: ["m1"], creditLimit: 1_000_000 }, DEFAULTS);
    const grant = (aliases: string[], auth = "Bearer admin-static-key") => fetch(url("/admin/keys/chat-grants"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: auth },
      body: JSON.stringify({ model: "qwen3-30b-instruct", aliases }),
    });
    const before = await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${key.plaintextKey}` } });
    expect((await before.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id))
      .toEqual(["m1"]);
    expect((await grant([key.record.alias], `Bearer ${key.plaintextKey}`)).status).toBe(403);
    expect((await grant([key.record.alias, "missing"])).status).toBe(400);
    expect(lookupKey(key.plaintextKey)!.modelAllowList).toEqual(["m1"]);
    expect(await (await grant([key.record.alias])).json()).toMatchObject({
      model: "qwen3-30b-instruct", changed: [key.record.alias], unchanged: [],
    });
    expect(await (await grant([key.record.alias])).json()).toMatchObject({
      changed: [], unchanged: [key.record.alias],
    });
    const after = await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${key.plaintextKey}` } });
    expect((await after.json() as { data: Array<{ id: string }> }).data.map((entry) => entry.id))
      .toContain("qwen3-30b-instruct");
    expect(lookupKey(key.plaintextKey)!.creditLimit).toBe(1_000_000);
    expect((await chat(key.plaintextKey, {
      model: "qwen3-30b-instruct", messages: [{ role: "user", content: "Short greeting" }],
    })).status).toBe(200);
    expect(lookupKey(key.plaintextKey)!.creditsUsed).toBeGreaterThan(0);

    const other = (model: string) => fetch(url("/admin/keys/chat-grants"), {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-static-key" },
      body: JSON.stringify({ model, aliases: [key.record.alias] }),
    });
    expect((await other("qwen4-35b-a3b")).status).toBe(400);
    expect((await other("qwen4-35b-a3b-loom")).status).toBe(200);
    expect(lookupKey(key.plaintextKey)!.modelAllowList).toEqual(["m1", "qwen3-30b-instruct", "qwen4-35b-a3b-loom"]);
  });
});
