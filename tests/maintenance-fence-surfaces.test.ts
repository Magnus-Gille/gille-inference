/**
 * INFER-606: a model was loaded in llama-swap during an exclusive maintenance window. Every gateway
 * surface that can make llama-swap start a model must be refused while such a window is open, MCP
 * tools included, and must not send the backend anything that could start one.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";
import { resetConfig } from "../src/homeserver/config.js";

// A .env in the working directory could point these tests at a real backend.
vi.mock("../src/env.js", () => ({ loadEnv: () => undefined }));

const ENV: Record<string, string> = {
  HOMESERVER_BACKEND: "llamaswap",
  HOMESERVER_HOST: "127.0.0.1",
  HOMESERVER_PORT: "0",
  HOMESERVER_MAX_INFLIGHT: "2",
  HOMESERVER_KEY_DEFAULT_RPM: "1000",
  HOMESERVER_KEY_DEFAULT_TPM: "1000000",
  HOMESERVER_SYSTEMONE_MODELS: "clef-flash",
  HOMESERVER_CODE_LOOP: "on", // its start is refused by the model hold before any cage or model work
};
const UNSET = ["HOMESERVER_CODE_LOOP_RUNTIME_WORKROOT", "HOMESERVER_MAINTENANCE_MODE", "HOMESERVER_STARTUP_EXCLUSIVE_UNTIL", "HOMESERVER_API_KEYS", "HOMESERVER_ADMIN_API_KEYS"];
/** Backend reads that never start a model. */
const READ_ONLY = new Set(["GET /running", "GET /v1/models"]);

const previousEnv = new Map<string, string | undefined>();
let dir = "";
let upstream: Server;
let backendCalls: string[] = [];
let catalogueDown = false;
let base = "";
let stopGateway: (() => Promise<void>) | null = null;
let headers: Record<string, string> = {};
let token = "";

const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
const mcp = (name: string, args: unknown) => post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const messages = [{ role: "user", content: "hello" }];

const SURFACES: Array<[string, () => Promise<Response>]> = [
  ["chat completions", () => post("/v1/chat/completions", { model: "m1", messages })],
  ["chat completions without a model", () => post("/v1/chat/completions", { messages })],
  ["System One", () => post("/v1/systemone", { model: "clef-flash", state: "hello", questions: { q: { type: "choice", instructions: "Is it a greeting?", criteria: { yes: "a greeting", no: "anything else" } } } })],
  ["prompt utility tokenize", () => post("/v1/models/m1/tokenize", { content: "hello" })],
  ["prompt utility apply-template", () => post("/v1/models/m1/apply-template", { messages })],
  ["delegate", () => post("/delegate", { prompt: "Return OK", modelId: "m1", taskType: "extract" })],
  ["admin model load", () => post("/admin/models/load", { modelKey: "m1" })],
  ["MCP ask", () => mcp("ask", { model: "m1", prompt: "hello" })],
  ["MCP ask_batch", () => mcp("ask_batch", { tasks: [{ model: "m1", prompt: "hello" }] })],
  ["MCP tokenize", () => mcp("tokenize", { model: "m1", text: "hello" })],
];

beforeAll(async () => {
  for (const key of [...Object.keys(ENV), ...UNSET, "HOMESERVER_CODE_LOOP_WORKROOT", "HOMESERVER_IMAGE_URL", "HOMESERVER_IMAGE_RESULT_DIR", "LMSTUDIO_BASE_URL", "LLAMASWAP_BASE_URL"]) previousEnv.set(key, process.env[key]);
  dir = mkdtempSync(join(tmpdir(), "hs-fence-surfaces-"));
  initDb(join(dir, "test.db"));
  upstream = createServer((req, res) => {
    backendCalls.push(`${req.method} ${req.url}`);
    req.resume();
    if (catalogueDown && req.url === "/v1/models") { res.writeHead(500); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/running" ? { running: [] } : req.url === "/v1/models" ? { data: [{ id: "m1", object: "model" }, { id: "m2", object: "model" }] } : {}));
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  // Startup sweeps the code_loop workroot, so it must never be a real one.
  Object.assign(process.env, ENV, { HOMESERVER_CODE_LOOP_WORKROOT: join(dir, "code-loop-work"), HOMESERVER_IMAGE_URL: origin, HOMESERVER_IMAGE_RESULT_DIR: join(dir, "images"), LMSTUDIO_BASE_URL: `${origin}/v1`, LLAMASWAP_BASE_URL: origin });
  for (const key of UNSET) delete process.env[key];
  resetConfig();

  const { mintKey } = await import("../src/homeserver/keystore.js");
  const key = mintKey({ alias: "fence-owner", tier: "owner", scope: "admin" }, { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 }).plaintextKey;
  headers = { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const { startGateway } = await import("../src/homeserver/gateway.js");
  const handle = await startGateway({
    activityFile: { path: join(dir, "activity.json"), intervalMs: 20 },
    maintenanceWindowDependencies: { acquireLease: async () => ({ release: async () => {} }), observeRunning: async () => [] },
  });
  base = `http://127.0.0.1:${handle.port}`;
  stopGateway = handle.stop;
});

async function openWindow(): Promise<void> {
  const opened = await post("/admin/maintenance/window", { action: "open", ttlSeconds: 120, drainTimeoutSeconds: 5 });
  expect(opened.status).toBe(201);
  token = (await opened.json() as { token: string }).token;
}

async function closeWindow(): Promise<void> {
  expect((await post("/admin/maintenance/window", { action: "close", token })).status).toBe(200);
}

const modelCalls = (): string[] => backendCalls.filter((c) => !READ_ONLY.has(c));

afterAll(async () => {
  await stopGateway?.();
  await new Promise<void>((done) => upstream.close(() => done()));
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe("an open exclusive window (INFER-606)", () => {
  beforeAll(openWindow);
  afterAll(closeWindow);

  for (const [name, call] of SURFACES) {
    it(`refuses ${name} as busy without a model-starting backend call`, async () => {
      backendCalls = [];
      const text = await (await call()).text();
      expect(text).toContain("server_busy");
      expect(modelCalls()).toEqual([]);
    });
  }

  it("holds an accepted MCP submit_batch job back until the window closes", async () => {
    const { askJobsIdleForTests, resetAskJobsForTests } = await import("../src/homeserver/mcp.js");
    // The job sleeps only after a refused attempt, so the first sleep proves that it tried.
    let refused!: () => void;
    let retry!: () => void;
    const tried = new Promise<void>((resolve) => { refused = resolve; });
    const mayRetry = new Promise<void>((resolve) => { retry = resolve; });
    resetAskJobsForTests({}, undefined, async () => { refused(); await mayRetry; });
    backendCalls = [];
    expect(await (await mcp("submit_batch", { tasks: [{ model: "m1", prompt: "hello" }] })).text()).toContain("job_id");
    await tried;
    const duringWindow = modelCalls();
    await closeWindow();
    retry();
    await askJobsIdleForTests();
    const afterWindow = modelCalls();
    // Clean up before asserting, so that a failure leaves no job or closed window behind.
    resetAskJobsForTests();
    await openWindow();
    expect(duringWindow).toEqual([]);
    expect(afterWindow).toEqual(["POST /v1/chat/completions"]);
  });
});

// The same probes without a window: each reaches the backend, so the window is what refused them.
describe("without a window (INFER-606)", () => {
  for (const [name, call] of SURFACES) {
    it(`lets ${name} reach the backend`, async () => {
      backendCalls = [];
      await (await call()).text();
      expect(modelCalls()).not.toEqual([]);
    });
  }
});

describe("a System One model through MCP (INFER-606)", () => {
  it("cannot be loaded even without a window", async () => {
    backendCalls = [];
    expect(await (await mcp("ask", { model: "clef-flash", prompt: "hello" })).text()).toContain("model_not_allowed");
    expect(await (await mcp("tokenize", { model: "clef-flash", text: "hello" })).text()).toContain("tokenizer_unsupported");
    expect(modelCalls()).toEqual([]);
  });
});

describe("a model hold (INFER-700)", () => {
  const hold = (body: unknown) => post("/admin/maintenance/model-hold", body);
  const chat = (model: string, key = headers) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: key, body: JSON.stringify({ model, messages }) });
  let guest: Record<string, string> = {};

  beforeAll(async () => {
    const { mintKey } = await import("../src/homeserver/keystore.js");
    const key = mintKey({ alias: "hold-guest", tier: "guest" }, { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 }).plaintextKey;
    guest = { ...headers, authorization: `Bearer ${key}` };
  });
  afterEach(async () => { await hold({ on: false }); });

  it("is off by default and rejects a missing deadline, a long one, an unknown model and a guest", async () => {
    expect(await (await fetch(`${base}/admin/maintenance/model-hold`, { headers })).json()).toEqual({ active: false, hold: null });
    for (const body of [null, {}, { on: true, model: "m2" }, { on: true, model: "m2", ttlSeconds: 48 * 3600 + 1 }, { on: true, model: "nope", ttlSeconds: 60 }]) {
      expect((await hold(body)).status).toBe(400);
    }
    expect((await fetch(`${base}/admin/maintenance/model-hold`, { method: "POST", headers: guest, body: "{\"on\":false}" })).status).toBe(403);
    expect((await chat("m1", guest)).status).toBe(200);
  });

  // Every surface above asks for m1 or clef-flash, or names no model.
  for (const [name, call] of SURFACES) {
    it(`refuses ${name} for another model without a model-starting backend call`, async () => {
      expect((await hold({ on: true, model: "m2", ttlSeconds: 60 })).status).toBe(200);
      backendCalls = [];
      const text = await (await call()).text();
      expect(text).toContain("server_busy");
      expect(text).toContain("long evaluation run");
      expect(text).not.toContain("m2");
      expect(modelCalls()).toEqual([]);
    });
  }

  it("serves the held model to an owner and gives a guest a clear refusal, even for that model", async () => {
    await hold({ on: true, model: "m2", ttlSeconds: 60 });
    expect((await chat("m2")).status).toBe(200);
    for (const model of ["m1", "m2"]) {
      const refused = await chat(model, guest);
      expect(refused.status).toBe(503);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(30);
      expect(await refused.json()).toMatchObject({ error: { code: "server_busy", busy_reason: "model_hold", message: expect.stringMatching(/until \d{4}-/) } });
    }
    await hold({ on: false });
    expect((await chat("m1", guest)).status).toBe(200);
  });

  it("refuses unloads, exclusive fences and a second model, and is not lifted by the guest fence", async () => {
    const first = await (await hold({ on: true, model: "m2", ttlSeconds: 60 })).json() as { hold: { id: string; ready: boolean } };
    expect(first.hold.ready).toBe(true);
    backendCalls = [];
    expect((await post("/admin/models/unload", {})).status).toBe(503);
    expect((await post("/admin/models/unload", { modelKey: "m2" })).status).toBe(503);
    expect(modelCalls()).toEqual([]);
    const opened = await post("/admin/maintenance/window", { action: "open", ttlSeconds: 60, drainTimeoutSeconds: 5 });
    expect(opened.status).toBe(503);
    expect(await opened.json()).toMatchObject({ error: { busy_reason: "model_hold" } });
    expect((await post("/admin/maintenance", { on: true, mode: "exclusive", ttlSeconds: 60 })).status).toBe(503);
    expect((await hold({ on: true, model: "m1", ttlSeconds: 60 })).status).toBe(400);
    expect((await post("/admin/maintenance", { on: true, ttlSeconds: 60 })).status).toBe(200);
    expect((await post("/admin/maintenance", { on: false })).status).toBe(200);
    // Extending keeps the id, so a runner can tell its own hold from a later one.
    expect(await (await hold({ on: true, model: "m2", ttlSeconds: 120 })).json()).toMatchObject({ active: true, hold: { id: first.hold.id } });
    expect(await (await fetch(`${base}/admin/maintenance/window`, { headers })).json()).toMatchObject({ active: false, modelHold: { model: "m2" } });
    expect(await (await fetch(`${base}/admin/admission`, { headers })).json()).toMatchObject({ maintenance: "off", modelHold: { id: first.hold.id, model: "m2" } });
  });

  it("serves only the held key, with any model, and rejects a key that could not be served (INFER-751)", async () => {
    const { mintKey } = await import("../src/homeserver/keystore.js");
    const defaults = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };
    const key = mintKey({ alias: "hold-run", tier: "owner", scope: "inference", modelAllowList: ["m1", "m2"] }, defaults).plaintextKey;
    mintKey({ alias: "hold-monitor", tier: "owner", scope: "monitor" }, defaults);
    mintKey({ alias: "hold-paused", tier: "owner", scope: "inference", maxParallel: 0 }, defaults);
    mintKey({ alias: "hold-short", tier: "owner", scope: "inference", ttlSeconds: 30 }, defaults);
    for (const body of [{ key: "hold-monitor" }, { key: "hold-paused" }, { key: "hold-short" }, { key: "nope" }, { key: "hold-guest" }, { key: "" }, { key: null }, { key: "hold-run", model: "m1" }]) {
      expect((await hold({ on: true, ttlSeconds: 60, ...body })).status).toBe(400);
    }
    expect(await (await hold({ on: true, key: "hold-run", ttlSeconds: 60 })).json()).toMatchObject({ active: true, hold: { key: "hold-run", model: null, ready: true } });
    for (const model of ["m1", "m2"]) {
      expect((await chat(model, { ...headers, authorization: `Bearer ${key}` })).status).toBe(200);
      const refused = await (await chat(model)).text();
      expect(refused).toContain("model_hold");
      expect(refused).not.toContain("hold-run");
    }
    expect((await hold({ on: true, model: "m1", ttlSeconds: 60 })).status).toBe(400);
    const window = await (await fetch(`${base}/admin/maintenance/window`, { headers })).text();
    expect(window).toContain("\"modelHold\":{");
    expect(window).not.toContain("hold-run");
  });

  it("shows in the activity file that planned restarts are decided on, as an exclusive window does (INFER-681)", async () => {
    const published = () => JSON.parse(readFileSync(join(dir, "activity.json"), "utf8")) as Record<string, unknown>;
    await vi.waitFor(() => expect(published()).toMatchObject({ model_hold: false, maintenance: "off", inflight: 0, queued: 0, async_jobs: 0 }));
    await hold({ on: true, model: "m2", ttlSeconds: 60 });
    await vi.waitFor(() => expect(published()).toMatchObject({ model_hold: true }));
    await hold({ on: false });
    const { setCodeLoopActive } = await import("../src/homeserver/metrics.js");
    setCodeLoopActive(true);
    await vi.waitFor(() => expect(published()).toMatchObject({ async_jobs: 1 }));
    setCodeLoopActive(false);
    const before = Date.now();
    expect((await chat("m1")).status).toBe(200);
    await vi.waitFor(() => expect(published()["last_inference_at_ms"]).toBeGreaterThanOrEqual(before));
    await openWindow();
    await vi.waitFor(() => expect(published()).toMatchObject({ model_hold: false, maintenance: "exclusive" }));
    await closeWindow();
  });

  it("is not set on a stale catalogue when the current one cannot be read", async () => {
    catalogueDown = true;
    try {
      expect((await hold({ on: true, model: "m2", ttlSeconds: 60 })).status).toBe(502);
      expect((await hold({ on: true, ttlSeconds: 60 })).status).toBe(400);
    } finally {
      catalogueDown = false;
    }
    expect(await (await fetch(`${base}/admin/maintenance/model-hold`, { headers })).json()).toMatchObject({ active: false });
  });

  it("gives MCP callers the reason: tokenize in _meta, code_loop_start in its refusal", async () => {
    await hold({ on: true, model: "m2", ttlSeconds: 60 });
    expect(await (await mcp("tokenize", { model: "m1", text: "hello" })).text()).toMatch(/"busy_reason":\s*"model_hold"/);
    const before = await (await fetch(`${base}/admin/admission`, { headers })).json() as { rejections: { byReason: Record<string, number> } };
    const started = await (await mcp("code_loop_start", { instruction: "x", files: [{ path: "a.txt", content: "a" }] })).text();
    const after = await (await fetch(`${base}/admin/admission`, { headers })).json() as typeof before;
    expect(started).toContain("model_hold");
    expect(started).toContain("retry_after_seconds");
    expect(after.rejections.byReason["model_hold"]).toBe((before.rejections.byReason["model_hold"] ?? 0) + 1);
    expect(after.rejections.byReason["maintenance"]).toBe(before.rejections.byReason["maintenance"]);
  });

  it("refuses an async image job, and leaves guest maintenance in force when it ends", async () => {
    const image = () => fetch(`${base}/v1/images/generations`, { method: "POST", headers: guest, body: JSON.stringify({ model: "image-balanced", prompt: "a boat" }) });
    await post("/admin/maintenance", { on: true, ttlSeconds: 60 });
    try {
      await hold({ on: true, model: "m2", ttlSeconds: 60 });
      expect(await (await image()).json()).toMatchObject({ error: { busy_reason: "model_hold" } });
      await hold({ on: false });
      expect(await (await image()).json()).toMatchObject({ error: { busy_reason: "maintenance" } });
    } finally {
      await post("/admin/maintenance", { on: false });
    }
  });

  it("logs a refused unload as busy, not as an error", async () => {
    await hold({ on: true, model: "m2", ttlSeconds: 60 });
    const log = vi.spyOn(process.stdout, "write");
    try {
      await post("/admin/models/unload", { modelKey: "m2" });
      await vi.waitFor(() => {
        const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("\"route\":\"/admin/models/unload\""));
        expect(JSON.parse(line ?? "{}")).toMatchObject({ status: 503, outcome: "busy", retryAfterS: 60 });
      });
    } finally {
      log.mockRestore();
    }
  });

  it("cannot be set while an exclusive window is open", async () => {
    await openWindow();
    try {
      expect((await hold({ on: true, model: "m2", ttlSeconds: 60 })).status).toBe(503);
    } finally {
      await closeWindow();
    }
  });

  it("answers an async ask job at once instead of holding the job runner", async () => {
    const { askJobsIdleForTests, resetAskJobsForTests } = await import("../src/homeserver/mcp.js");
    let waits = 0;
    resetAskJobsForTests({}, undefined, async () => { waits++; });
    await hold({ on: true, model: "m2", ttlSeconds: 60 });
    expect(await (await mcp("submit_batch", { tasks: [{ model: "m1", prompt: "hello" }] })).text()).toContain("job_id");
    await askJobsIdleForTests();
    resetAskJobsForTests();
    expect(waits).toBe(0);
  });
});
