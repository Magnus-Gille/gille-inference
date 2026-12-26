/**
 * INFER-606: a model was loaded in llama-swap during an exclusive maintenance window. Every gateway
 * surface that can make llama-swap start a model must be refused while such a window is open, MCP
 * tools included, and must not send the backend anything that could start one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";
import { resetConfig } from "../src/homeserver/config.js";

const ENV: Record<string, string> = {
  HOMESERVER_BACKEND: "llamaswap",
  HOMESERVER_HOST: "127.0.0.1",
  HOMESERVER_PORT: "0",
  HOMESERVER_MAX_INFLIGHT: "2",
  HOMESERVER_KEY_DEFAULT_RPM: "1000",
  HOMESERVER_KEY_DEFAULT_TPM: "1000000",
  HOMESERVER_SYSTEMONE_MODELS: "clef-flash",
};
const UNSET = ["HOMESERVER_MAINTENANCE_MODE", "HOMESERVER_STARTUP_EXCLUSIVE_UNTIL", "HOMESERVER_API_KEYS", "HOMESERVER_ADMIN_API_KEYS", "LLAMASWAP_BASE_URL"];
/** Backend reads that never start a model. */
const READ_ONLY = new Set(["GET /running", "GET /v1/models"]);

const previousEnv = new Map<string, string | undefined>();
let dir = "";
let upstream: Server;
let backendCalls: string[] = [];
let base = "";
let stopGateway: (() => Promise<void>) | null = null;
let headers: Record<string, string> = {};
let token = "";

const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
const mcp = (name: string, args: unknown) => post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const messages = [{ role: "user", content: "hello" }];

const SURFACES: Array<[string, () => Promise<Response>]> = [
  ["chat completions", () => post("/v1/chat/completions", { model: "m1", messages })],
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
  for (const key of [...Object.keys(ENV), ...UNSET, "LMSTUDIO_BASE_URL"]) previousEnv.set(key, process.env[key]);
  dir = mkdtempSync(join(tmpdir(), "hs-fence-surfaces-"));
  initDb(join(dir, "test.db"));
  upstream = createServer((req, res) => {
    backendCalls.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/running" ? { running: [] } : req.url === "/v1/models" ? { data: [{ id: "m1", object: "model" }] } : {}));
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  Object.assign(process.env, ENV, { LMSTUDIO_BASE_URL: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1` });
  for (const key of UNSET) delete process.env[key];
  resetConfig();

  const { mintKey } = await import("../src/homeserver/keystore.js");
  const key = mintKey({ alias: "fence-owner", tier: "owner", scope: "admin" }, { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 }).plaintextKey;
  headers = { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const { startGateway } = await import("../src/homeserver/gateway.js");
  const handle = await startGateway({
    maintenanceWindowDependencies: { acquireLease: async () => ({ release: async () => {} }), observeRunning: async () => [] },
  });
  base = `http://127.0.0.1:${handle.port}`;
  stopGateway = handle.stop;
  const opened = await post("/admin/maintenance/window", { action: "open", ttlSeconds: 120, drainTimeoutSeconds: 2 });
  expect(opened.status).toBe(201);
  token = (await opened.json() as { token: string }).token;
});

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
  for (const [name, call] of SURFACES) {
    it(`refuses ${name} as busy without a model-starting backend call`, async () => {
      backendCalls = [];
      const text = await (await call()).text();
      // "busy" rather than any refusal: a malformed probe would also be refused and prove nothing.
      expect(text).toContain("server_busy");
      expect(backendCalls.filter((c) => !READ_ONLY.has(c))).toEqual([]);
    });
  }

  it("cannot load a System One model through MCP at all, window or not", async () => {
    backendCalls = [];
    expect(await (await mcp("ask", { model: "clef-flash", prompt: "hello" })).text()).toContain("model_not_allowed");
    expect(await (await mcp("tokenize", { model: "clef-flash", text: "hello" })).text()).toContain("tokenizer_unsupported");
    expect(backendCalls.filter((c) => !READ_ONLY.has(c))).toEqual([]);
  });

  it("is what refused them: chat reaches the backend once the window closes", async () => {
    expect((await post("/admin/maintenance/window", { action: "close", token })).status).toBe(200);
    backendCalls = [];
    await (await post("/v1/chat/completions", { model: "m1", messages })).text();
    expect(backendCalls).toContain("POST /v1/chat/completions");
  });
});
