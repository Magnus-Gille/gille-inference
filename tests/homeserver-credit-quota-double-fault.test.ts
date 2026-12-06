import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { initDb } from "../src/db.js";

/**
 * INFER-531: credits and quota are reserved in one SQLite transaction. A quota-store fault, or a
 * quota refusal, must leave no credit debit behind even when every compensating credit write
 * (reconcileCredits) would also fail, on both MCP `ask` and HTTP chat.
 */

const fault = vi.hoisted(() => ({ quota: false, refund: false, commit: false, quotaCalls: [] as string[] }));
vi.mock("../src/homeserver/quota.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/homeserver/quota.js")>();
  return {
    ...actual,
    checkQuota: (...args: Parameters<typeof actual.checkQuota>) => {
      fault.quotaCalls.push(args[0]);
      if (fault.quota) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      return actual.checkQuota(...args);
    },
  };
});
// Commit-time failure: the transaction body completes (credits debited, quota admitted), then the
// transaction throws at its end exactly like a failed COMMIT, so better-sqlite3 rolls it back.
// Only a transaction that called checkQuota() fails.
vi.mock("../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db.js")>();
  return {
    ...actual,
    getDb: () => {
      const db = actual.getDb();
      return new Proxy(db, {
        get(target, prop) {
          if (prop === "transaction") {
            return (fn: (...args: unknown[]) => unknown) => target.transaction((...args: unknown[]) => {
              const quotaCallsBefore = fault.quotaCalls.length;
              const result = fn(...args);
              // Fail only the transaction that admitted quota, not unrelated gateway writes.
              if (fault.commit && fault.quotaCalls.length > quotaCallsBefore) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
              return result;
            });
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  };
});
vi.mock("../src/homeserver/keystore.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/homeserver/keystore.js")>();
  return {
    ...actual,
    reconcileCredits: (...args: Parameters<typeof actual.reconcileCredits>) => {
      if (fault.refund) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      return actual.reconcileCredits(...args);
    },
  };
});

let upstream: Server;
let upstreamHits = 0;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let keystore: typeof import("../src/homeserver/keystore.js");
let quota: typeof import("../src/homeserver/quota.js");
let askKey = "";
let chatKey = "";
let limitedKey = "";
let dbPath = "";

beforeAll(async () => {
  dbPath = join(mkdtempSync(join(tmpdir(), "hs-double-fault-")), "test.db");
  initDb(dbPath);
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
  quota = await import("../src/homeserver/quota.js");
  const limits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };
  askKey = keystore.mintKey({ alias: "df-ask", tier: "owner", scope: "ask", creditLimit: 100_000 }, limits).plaintextKey;
  chatKey = keystore.mintKey({ alias: "df-chat", tier: "guest", creditLimit: 100_000 }, limits).plaintextKey;
  limitedKey = keystore.mintKey({ alias: "df-rpm", tier: "guest", creditLimit: 100_000 }, { ...limits, rpm: 0 }).plaintextKey;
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

beforeEach(() => {
  fault.quota = false;
  fault.refund = false;
  fault.commit = false;
  fault.quotaCalls = [];
  upstreamHits = 0;
});

const creditsUsed = (alias: string): number => keystore.listKeys().find((k) => k.alias === alias)!.creditsUsed;

async function ask(key: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "ask", arguments: { model: "mellum", prompt: "hello" } } }),
  });
  await res.text();
}

async function chat(key: string): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "mellum", messages: [{ role: "user", content: "hello" }] }),
  });
  await res.text();
  return res.status;
}

describe("double store fault: quota write and credit refund both fail (INFER-531)", () => {
  it("MCP ask leaves no credit debit and never dispatches", async () => {
    fault.quota = true;
    fault.refund = true;
    await ask(askKey);
    expect(fault.quotaCalls).toContain("df-ask"); // the request reached the injected quota fault
    expect(upstreamHits).toBe(0);
    expect(creditsUsed("df-ask")).toBe(0);
  });

  it("HTTP chat leaves no credit debit and never dispatches", async () => {
    fault.quota = true;
    fault.refund = true;
    expect(await chat(chatKey)).toBeGreaterThanOrEqual(500);
    expect(fault.quotaCalls).toContain("df-chat");
    expect(upstreamHits).toBe(0);
    expect(creditsUsed("df-chat")).toBe(0);
  });

  it("a quota refusal needs no refund write on either path", async () => {
    fault.refund = true;
    expect(await chat(limitedKey)).toBe(429);
    expect(creditsUsed("df-rpm")).toBe(0);
    expect(upstreamHits).toBe(0);
  });

  it("an over-RPM capped key gets 429 without waiting on another writer's lock", async () => {
    const other = new Database(dbPath);
    other.exec("BEGIN IMMEDIATE");
    try {
      const started = Date.now();
      expect(await chat(limitedKey)).toBe(429);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(fault.quotaCalls).not.toContain("df-rpm"); // refused before the write path
    expect(creditsUsed("df-rpm")).toBe(0);
  });

  it("an admitted request still reconciles credits to real usage", async () => {
    expect(await chat(chatKey)).toBe(200);
    expect(upstreamHits).toBe(1);
    expect(creditsUsed("df-chat")).toBe(10);
  });

  it("a failed COMMIT after admission restores credits, daily, RPM and TPM to their prior values", async () => {
    // Seed an earlier admitted request; its event is reconciled to 10 tokens, unlike the estimate.
    expect(await chat(chatKey)).toBe(200);
    const limits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0 } as Parameters<typeof quota.snapshotQuota>[1];
    const before = { credits: creditsUsed("df-chat"), ...quota.snapshotQuota("df-chat", limits) };
    const hitsBefore = upstreamHits;
    fault.commit = true;
    expect(await chat(chatKey)).toBeGreaterThanOrEqual(500);
    fault.commit = false;
    expect(fault.quotaCalls.filter((alias) => alias === "df-chat").length).toBe(2);
    const after = { credits: creditsUsed("df-chat"), ...quota.snapshotQuota("df-chat", limits) };
    expect(upstreamHits).toBe(hitsBefore);
    expect(after.credits).toBe(before.credits);
    expect(after.dailyUsed).toBe(before.dailyUsed);
    expect(after.rpmUsed).toBe(before.rpmUsed);
    expect(after.tpmUsed).toBe(before.tpmUsed);
  });

  it("discardQuotaEvent drops only the named in-memory event", () => {
    const limits = { rpm: 10, tpm: 0, dailyTokenBudget: 0 } as Parameters<typeof quota.checkQuota>[1];
    const first = quota.checkQuota("df-ring", limits, 1);
    const second = quota.checkQuota("df-ring", limits, 1);
    expect(first.ok && second.ok).toBe(true);
    if (!second.ok) return;
    quota.discardQuotaEvent(second.reservation);
    expect(quota.snapshotQuota("df-ring", limits).rpmUsed).toBe(1);
  });
});
