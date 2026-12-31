import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, initDb } from "../src/db.js";
import { getRequestLog } from "../src/homeserver/request-log.js";
import { lookupKey, mintKey } from "../src/homeserver/keystore.js";
import { resetQuotaWindows } from "../src/homeserver/quota.js";

/**
 * INFER-793: a streaming chat call that came through Cloudflare must not stay silent until
 * Cloudflare gives up. Real gateway, mock upstream, real timers with small values.
 */

const COMMENT = ": keepalive\n\n";
// Wide margins: a loaded CI machine must still finish a fast call before the threshold.
const AFTER_MS = 800;
const LATE_MS = 1300;
const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 1 };
const ROLE = 'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n';
const REST =
  'data: {"choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n' +
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
  'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n' +
  "data: [DONE]\n\n";

let upstream: Server;
let respond: (res: ServerResponse) => void = () => {};
let upstreamAborted = false;
let runtimeDir = "";
let port = 0;
let offPort = 0;
let untrustedPort = 0;
const stops: Array<() => Promise<void>> = [];

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sse(res: ServerResponse, text: string): void {
  if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(text);
}

const busy = (res: ServerResponse): void => json(res, 503, { error: { message: "loading model" } });
const later = (ms: number, then: (res: ServerResponse) => void) => (res: ServerResponse): void => {
  setTimeout(() => then(res), ms);
};
const success = (res: ServerResponse): void => {
  sse(res, ROLE + REST);
  res.end();
};

beforeAll(async () => {
  runtimeDir = mkdtempSync(join(tmpdir(), "hs-keepalive-test-"));
  initDb(join(runtimeDir, "test.db"));
  upstream = createServer((req, res) => {
    if (!req.url?.endsWith("/chat/completions")) {
      json(res, 200, { object: "list", data: [{ id: "m1", object: "model" }] });
      return;
    }
    req.resume();
    res.on("close", () => { if (!res.writableEnded) upstreamAborted = true; });
    respond(res);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_CALL_TIMEOUT_MS"] = "2500";
  process.env["HOMESERVER_BUSY_RETRY_AFTER_S"] = "2";
  process.env["HOMESERVER_FEEDBACK_FILE"] = join(runtimeDir, "feedback.jsonl");
  process.env["HOMESERVER_SSE_KEEPALIVE_AFTER_MS"] = String(AFTER_MS);
  process.env["HOMESERVER_SSE_KEEPALIVE_INTERVAL_MS"] = "50";

  const { startGateway } = await import("../src/homeserver/gateway.js");
  const { setConfig } = await import("../src/homeserver/config.js");
  const on = await startGateway();
  port = on.port;
  stops.push(on.stop);
  // Each gateway keeps its own copy of the config.
  setConfig({ sseKeepaliveAfterMs: 0 });
  const off = await startGateway();
  offPort = off.port;
  stops.push(off.stop);
  setConfig({ sseKeepaliveAfterMs: AFTER_MS, trustedProxies: [] });
  const untrusted = await startGateway();
  untrustedPort = untrusted.port;
  stops.push(untrusted.stop);
});

afterAll(async () => {
  for (const stop of stops) await stop();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  closeDb();
  rmSync(runtimeDir, { recursive: true, force: true });
});

beforeEach(() => {
  upstreamAborted = false;
  resetQuotaWindows();
});

interface CallOptions { stream?: boolean; cloudflare?: boolean; port?: number; signal?: AbortSignal }

function post(token: string, opts: CallOptions = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${opts.port ?? port}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(opts.cloudflare === false ? {} : { "cf-ray": "test" }),
    },
    body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], stream: opts.stream ?? true }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

async function call(alias: string, opts: CallOptions = {}) {
  const key = mintKey({ alias, tier: "guest", creditLimit: 1_000_000 }, DEFAULTS).plaintextKey;
  const res = await post(key, opts);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, credits: () => lookupKey(key)!.creditsUsed };
}

const comments = (text: string): number => text.split(COMMENT).length - 1;
const events = (text: string): string[] => text.split("\n\n").filter((event) => event.startsWith("data: "));
const logOf = (alias: string) => getRequestLog(200).find((row) => row.alias === alias);

function lateError(text: string): Record<string, unknown> {
  const all = events(text);
  expect(all.at(-1)).toBe("data: [DONE]");
  return (JSON.parse(all.at(-2)!.slice("data: ".length)) as { error: Record<string, unknown> }).error;
}

describe("INFER-793 SSE keepalive through the gateway", () => {
  it("keeps a slow call alive, then streams and bills it as usual", async () => {
    respond = later(LATE_MS, success);
    const r = await call("ka-slow-ok");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    expect(r.text.startsWith(COMMENT)).toBe(true);
    expect(comments(r.text)).toBeGreaterThanOrEqual(2);
    expect(r.text).toContain('"content":"hello"');
    expect(r.text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(logOf("ka-slow-ok")).toMatchObject({ status: 200, outcome: "ok" });
    expect(r.credits()).toBeGreaterThan(0);
  });

  it("an error before the threshold keeps its HTTP status and Retry-After", async () => {
    respond = busy;
    const r = await call("ka-fast-503");
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("2");
    expect(JSON.parse(r.text)).toMatchObject({ error: { code: "server_busy" } });
  });

  it("a later 503 arrives in the stream with status and wait, and is not billed", async () => {
    respond = later(LATE_MS, busy);
    const r = await call("ka-late-503");
    expect(r.status).toBe(200);
    expect(comments(r.text)).toBeGreaterThanOrEqual(1);
    expect(lateError(r.text)).toMatchObject({ code: "server_busy", status: 503, retry_after_seconds: 2 });
    expect(logOf("ka-late-503")).toMatchObject({ status: 503, errorClass: "server_busy" });
    expect(r.credits()).toBe(0);
  });

  it("a backend that never answers ends as an in-stream 504", async () => {
    respond = () => {};
    const r = await call("ka-timeout");
    expect(r.status).toBe(200);
    expect(lateError(r.text)).toMatchObject({ code: "upstream_timeout", status: 504 });
    expect(logOf("ka-timeout")).toMatchObject({ status: 504, outcome: "upstream_timeout" });
    expect(r.credits()).toBe(0);
  });

  it("a late refusal by the backend is not logged as ok", async () => {
    respond = later(LATE_MS, (res) => json(res, 404, { error: { message: "model not found" } }));
    const r = await call("ka-late-404");
    expect(r.status).toBe(200);
    const row = logOf("ka-late-404")!;
    expect(row.outcome).not.toBe("ok");
    expect(row.status).toBeGreaterThanOrEqual(400);
    expect(lateError(r.text)["status"]).toBe(row.status);
    expect(r.credits()).toBe(0);
  });

  it("a direct call gets the real HTTP status however late it is", async () => {
    respond = later(LATE_MS, busy);
    const r = await call("ka-direct", { cloudflare: false });
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("2");
    expect(comments(r.text)).toBe(0);
  });

  it("a Cloudflare header from an untrusted peer changes nothing", async () => {
    respond = later(LATE_MS, busy);
    const r = await call("ka-untrusted", { port: untrustedPort });
    expect(r.status).toBe(503);
    expect(comments(r.text)).toBe(0);
  });

  it("sends nothing extra when turned off", async () => {
    respond = later(LATE_MS, success);
    const r = await call("ka-off", { port: offPort });
    expect(r.status).toBe(200);
    expect(comments(r.text)).toBe(0);
    expect(r.text).toContain('"content":"hello"');
  });

  it("leaves a non-streaming call alone", async () => {
    respond = later(LATE_MS, (res) => json(res, 200, {
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
    const r = await call("ka-json", { stream: false });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toMatchObject({ choices: [{ message: { content: "hello" } }] });
  });

  it("fills a silent gap inside a running stream without changing the events", async () => {
    respond = (res) => {
      sse(res, ROLE);
      setTimeout(() => { sse(res, REST); res.end(); }, LATE_MS);
    };
    const gap = await call("ka-gap");
    expect(gap.text.indexOf(COMMENT)).toBeGreaterThan(gap.text.indexOf('"role":"assistant"'));
    expect(gap.text.lastIndexOf(COMMENT)).toBeLessThan(gap.text.indexOf('"content":"hello"'));
    const direct = await call("ka-gap-direct", { cloudflare: false });
    expect(gap.text.replaceAll(COMMENT, "")).toBe(direct.text);
  });

  it("never puts a comment inside an event that the backend sends in two parts", async () => {
    const cut = REST.indexOf("hello");
    respond = (res) => {
      sse(res, ROLE + REST.slice(0, cut));
      setTimeout(() => { sse(res, REST.slice(cut)); res.end(); }, LATE_MS);
    };
    const r = await call("ka-split");
    expect(r.text.replaceAll(COMMENT, "")).toContain('"content":"hello"');
    for (const event of events(r.text).slice(0, -1)) JSON.parse(event.slice("data: ".length));
    expect(r.text).toContain('"content":"hello"');
  });

  it("a client that leaves while kept alive frees the backend call", async () => {
    respond = () => {};
    const key = mintKey({ alias: "ka-leaves", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS).plaintextKey;
    const controller = new AbortController();
    const res = await post(key, { signal: controller.signal });
    expect(res.status).toBe(200); // the early 200, sent while the backend is silent
    controller.abort();
    for (let i = 0; i < 50 && !(upstreamAborted && logOf("ka-leaves")); i++) await wait(20);
    expect(upstreamAborted).toBe(true);
    expect(logOf("ka-leaves")).toMatchObject({ outcome: "client_closed" });
    expect(lookupKey(key)!.creditsUsed).toBe(0);

    respond = success;
    expect((await post(key)).status).toBe(200); // the only slot of this key is free again
  });
});
