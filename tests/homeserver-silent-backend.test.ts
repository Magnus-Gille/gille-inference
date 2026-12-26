import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, initDb } from "../src/db.js";
import { AdmissionController } from "../src/homeserver/admission.js";
import { loadConfig, setConfig } from "../src/homeserver/config.js";
import { startGateway } from "../src/homeserver/gateway.js";
import { lookupKey, mintKey } from "../src/homeserver/keystore.js";
import { loadModel } from "../src/homeserver/llamaswap-admin.js";
import { runChatCompletion } from "../src/homeserver/mcp.js";
import { runOrinChat } from "../src/homeserver/nodes.js";
import { runLmStudioInference } from "../src/runner/lmstudio-client.js";

/**
 * INFER-688: fetch's own silence limits (300 s by default) must not cut a call short of
 * HOMESERVER_CALL_TIMEOUT_MS. The process-wide dispatcher gets 0.5 s limits here, standing in for
 * the 300 s default, and the backend stays silent for longer than that.
 */
const DEFAULT_LIMIT_MS = 500;
const SILENCE_MS = 2_500; // undici checks its timers about once a second
const CALL_TIMEOUT_MS = 20_000;

let backend: Server;
let original: Dispatcher;
let dir = "";
let base = "";
let gateway = "";
let stop: (() => Promise<void>) | null = null;
let key = "";
const savedEnv = { ...process.env };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hs-silent-"));
  initDb(join(dir, "test.db"));
  backend = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
    req.on("end", () => void (async () => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "slow-model", object: "model" }], running: [] }));
        return;
      }
      const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
      if ((JSON.parse(raw) as { stream?: boolean }).stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"first "}}]}\n\n');
        await wait(SILENCE_MS);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "second" }, finish_reason: "stop" }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      await wait(SILENCE_MS);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "late answer" }, finish_reason: "stop" }], usage }));
    })());
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(backend.address() as { port: number }).port}/v1`;
  Object.assign(process.env, {
    LMSTUDIO_BASE_URL: base, HOMESERVER_HOST: "127.0.0.1", HOMESERVER_PORT: "0",
    HOMESERVER_CALL_TIMEOUT_MS: String(CALL_TIMEOUT_MS), HOMESERVER_FEEDBACK_FILE: join(dir, "feedback.jsonl"),
  });
  setConfig(loadConfig());
  const handle = await startGateway();
  gateway = `http://127.0.0.1:${handle.port}`;
  stop = handle.stop;
  key = mintKey({ alias: "silent", tier: "owner" }, { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 4 }).plaintextKey;
  original = getGlobalDispatcher();
});

afterAll(async () => {
  await stop?.();
  backend.closeAllConnections();
  await new Promise((resolve) => backend.close(resolve));
  closeDb();
  process.env = savedEnv;
  rmSync(dir, { recursive: true, force: true });
});

/** Shorten the process default only while `run` is in flight; the client side uses its own agent. */
async function withShortDefaults<T>(run: () => Promise<T>): Promise<T> {
  setGlobalDispatcher(new Agent({ headersTimeout: DEFAULT_LIMIT_MS, bodyTimeout: DEFAULT_LIMIT_MS }));
  try { return await run(); } finally { setGlobalDispatcher(original); }
}
const client = new Agent();
const chat = (stream: boolean) => fetch(`${gateway}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({ model: "slow-model", stream, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  dispatcher: client,
} as RequestInit);

describe("a backend that is silent for longer than fetch's default limits (INFER-688)", () => {
  it("the shortened default really does cut a plain fetch", async () => {
    await withShortDefaults(async () => {
      await expect(fetch(`${base}/chat/completions`, { method: "POST", body: "{}" })).rejects.toMatchObject({ cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
    });
  }, 15_000);

  it("answers a non-streaming chat", async () => {
    await withShortDefaults(async () => {
      const res = await chat(false);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("late answer");
    });
  }, 15_000);

  it("carries a stream across a silent gap", async () => {
    await withShortDefaults(async () => {
      const text = await (await chat(true)).text();
      expect(text).toContain("second");
      expect(text).toContain("[DONE]");
    });
  }, 15_000);

  it("answers an MCP ask", async () => {
    await withShortDefaults(async () => {
      const rec = lookupKey(key)!;
      const principal = {
        alias: rec.alias, tier: rec.tier, modelAllowList: rec.modelAllowList, maxParallel: rec.maxParallel,
        limits: { rpm: rec.rpm, tpm: rec.tpm, dailyTokenBudget: rec.dailyTokenBudget },
        keyHash: rec.keyHash, creditLimit: rec.creditLimit,
      };
      const result = await runChatCompletion(principal, loadConfig(),
        new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 }),
        { inc() {}, dec() {}, current: () => 0 },
        { model: "slow-model", messages: [{ role: "user", content: "hi" }], maxTokens: 16 });
      expect(result).toMatchObject({ ok: true });
    });
  }, 15_000);

  it("waits for an Orin chat", async () => {
    await withShortDefaults(async () => {
      const cfg = loadConfig();
      const orin = { ...cfg.orin, enabled: true, url: base, model: "slow-model" };
      expect(await runOrinChat("slow-model", [{ role: "user", content: "hi" }], { maxTokens: 16, temperature: 0 }, { ...cfg, orin }))
        .toMatchObject({ ok: false, error: "orin empty response" }); // answered, only not in Ollama's shape
    });
  }, 15_000);

  it("waits for a model warm-up", async () => {
    await withShortDefaults(async () => {
      expect(await loadModel("slow-model")).toMatchObject({ ok: true });
    });
  }, 15_000);

  it("gives the delegate client the caller's deadline", async () => {
    // Its transport is always its own agent, so a deadline shorter than the silence shows the wiring.
    const short = await runLmStudioInference("slow-model", "hi", { deadlineMs: -4_500 });
    expect(short.ok).toBe(false);
    expect((await runLmStudioInference("slow-model", "hi", { deadlineMs: CALL_TIMEOUT_MS })).ok).toBe(true);
  }, 30_000);
});
