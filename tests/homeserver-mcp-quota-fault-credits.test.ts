import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";

/**
 * Codex round 9 (PR #539): when the lifetime credit reservation succeeds and the quota check
 * then throws (e.g. SQLITE_BUSY), the reservation is refunded and no inference runs.
 */

const fault = vi.hoisted(() => ({ on: false }));
vi.mock("../src/homeserver/quota.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/homeserver/quota.js")>();
  return {
    ...actual,
    checkQuota: (...args: Parameters<typeof actual.checkQuota>) => {
      if (fault.on) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      return actual.checkQuota(...args);
    },
  };
});

let upstream: Server;
let upstreamHits = 0;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let keystore: typeof import("../src/homeserver/keystore.js");
let key = "";

beforeAll(async () => {
  initDb(join(mkdtempSync(join(tmpdir(), "hs-quota-fault-")), "test.db"));
  upstream = createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/running" ? { running: [] } : { object: "list", data: [{ id: "mellum", object: "model" }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      upstreamHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "cmpl-1",
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }));
    });
  });
  const port = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () =>
    resolve((upstream.address() as { port: number }).port)));
  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${port}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_REQUEST_LOG"] = "off";
  delete process.env["HOMESERVER_API_KEYS"];
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];
  delete process.env["HOMESERVER_MONITOR_API_KEYS"];
  keystore = await import("../src/homeserver/keystore.js");
  key = keystore.mintKey({ alias: "fault-ask", tier: "owner", scope: "ask", creditLimit: 100_000 },
    { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 }).plaintextKey;
  const gw = await import("../src/homeserver/gateway.js");
  const handle = await gw.startGateway();
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => upstream.close(() => r()));
  delete process.env["HOMESERVER_REQUEST_LOG"];
});

const creditsUsed = (): number =>
  keystore.listKeys().find((k) => k.alias === "fault-ask")!.creditsUsed;

describe("quota-store fault after credit reservation", () => {
  it("refunds the reservation and never dispatches", async () => {
    expect(creditsUsed()).toBe(0);
    fault.on = true;
    try {
      const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "ask", arguments: { model: "mellum", prompt: "hello" } } }),
      });
      await res.text();
    } finally {
      fault.on = false;
    }
    expect(upstreamHits).toBe(0);
    expect(creditsUsed()).toBe(0);
  });
});
