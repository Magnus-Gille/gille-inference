import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { closeDb, initDb } from "../src/db.js";

/**
 * INFER-531: credits and quota are reserved in one SQLite transaction. A quota-store fault, or a
 * quota refusal, must leave no credit debit behind even when every compensating credit write
 * (reconcileCredits) would also fail, on both MCP `ask` and HTTP chat.
 */

const fault = vi.hoisted(() => ({
  quota: false, refund: false, commit: false, quotaCalls: [] as string[],
  // Key-liveness checks from this call number on (1-based) report the key revoked; 0 = never.
  revokeFromCheck: 0, activeChecks: 0,
  // Key-liveness checks from this call number on (1-based) throw, like a failed lookup; 0 = never.
  throwFromCheck: 0,
}));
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
    isKeyHashActive: (...args: Parameters<typeof actual.isKeyHashActive>) => {
      fault.activeChecks++;
      if (fault.revokeFromCheck > 0 && fault.activeChecks >= fault.revokeFromCheck) return false;
      if (fault.throwFromCheck > 0 && fault.activeChecks >= fault.throwFromCheck) throw new Error("database is locked");
      return actual.isKeyHashActive(...args);
    },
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
let dbDir = "";
let dbPath = "";
let keyCounter = 0;

const LIMITS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), "hs-double-fault-"));
  dbPath = join(dbDir, "test.db");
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
  const gw = await import("../src/homeserver/gateway.js");
  const handle = await gw.startGateway();
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => upstream.close(() => r()));
  delete process.env["HOMESERVER_REQUEST_LOG"];
  closeDb();
  rmSync(dbDir, { recursive: true, force: true });
});

beforeEach(() => {
  fault.quota = false;
  fault.refund = false;
  fault.commit = false;
  fault.quotaCalls = [];
  fault.revokeFromCheck = 0;
  fault.throwFromCheck = 0;
  fault.activeChecks = 0;
  upstreamHits = 0;
});

/** A fresh credit-capped key per case, so no test depends on another's persisted balance. */
function freshKey(kind: "ask" | "chat", limits: Partial<typeof LIMITS> = {}): { alias: string; key: string } {
  const alias = `df-${kind}-${++keyCounter}`;
  const spec = kind === "ask"
    ? { alias, tier: "owner" as const, scope: "ask" as const, creditLimit: 100_000 }
    : { alias, tier: "guest" as const, creditLimit: 100_000 };
  return { alias, key: keystore.mintKey(spec, { ...LIMITS, ...limits }).plaintextKey };
}

const creditsUsed = (alias: string): number => keystore.listKeys().find((k) => k.alias === alias)!.creditsUsed;
const balances = (alias: string) => ({ credits: creditsUsed(alias), ...quota.snapshotQuota(alias, LIMITS) });

interface AskResult { isError?: boolean; _meta?: { m5_code?: string; quota?: { reason?: string } } }

async function ask(key: string): Promise<AskResult | undefined> {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "ask", arguments: { model: "mellum", prompt: "hello" } } }),
  });
  const text = await res.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text.split("\n").find((line) => line.startsWith("data:"))?.slice(5);
  if (json === undefined) return undefined;
  try {
    return (JSON.parse(json) as { result?: AskResult }).result;
  } catch {
    return undefined;
  }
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

describe("credit + quota reservation under store faults (INFER-531)", () => {
  // The fresh-store variant (no daily table yet) is in homeserver-credit-quota-fresh-store.test.ts.
  it("an over-RPM capped key gets 429 without waiting on another writer's lock", async () => {
    const { alias, key } = freshKey("chat", { rpm: 0 });
    const other = new Database(dbPath);
    other.exec("BEGIN IMMEDIATE");
    try {
      const started = Date.now();
      expect(await chat(key)).toBe(429);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(fault.quotaCalls).not.toContain(alias); // refused before the write path
    expect(creditsUsed(alias)).toBe(0);
  });

  it("MCP ask: quota write and credit refund both fail, no debit and no dispatch", async () => {
    const { alias, key } = freshKey("ask");
    fault.quota = true;
    fault.refund = true;
    await ask(key);
    expect(fault.quotaCalls).toContain(alias); // the request reached the injected quota fault
    expect(upstreamHits).toBe(0);
    expect(creditsUsed(alias)).toBe(0);
  });

  it("ask_batch logs the content-free cause when a task fails inside the gateway (INFER-533)", async () => {
    const { alias, key } = freshKey("ask");
    fault.quota = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "ask_batch", arguments: { tasks: [{ model: "mellum", prompt: "SECRET-BATCH-PROMPT" }] } } }),
      });
      const text = await res.text();
      expect(text).toContain("upstream_error");
      const logged = warn.mock.calls.find((call) => call[0] === "ask_batch: task failed inside the gateway");
      expect(logged?.[1]).toEqual({ index: 0, reason: "Error" });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET-BATCH-PROMPT");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("database is locked");
    } finally {
      warn.mockRestore();
    }
    expect(fault.quotaCalls).toContain(alias);
    expect(upstreamHits).toBe(0);
  });

  it.each([
    ["a revoked key", "revokeFromCheck", "invalid_api_key"],
    ["a failed authorization lookup (Codex r10)", "throwFromCheck", "authorization_lookup_failed"],
  ] as const)("a failed refund of an unrun batch item is logged with its cause and request id: %s (INFER-533)", async (_label, knob, cause) => {
    const { key } = freshKey("ask");
    fault.refund = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Reservation succeeds. Liveness check 1 is the batch's own pre-item check; from check 2 (the
      // post-admission re-check) the key reads as revoked, or its lookup throws, so the item is
      // rolled back unrun and the failing refund must name that cause.
      fault[knob] = 2;
      await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "ask_batch", arguments: { tasks: [{ model: "mellum", prompt: "hello" }] } } }),
      }).then((res) => res.text());
      const refund = warn.mock.calls.find((call) => call[0] === "ask rollback: credit refund failed");
      expect(refund).toBeDefined();
      const detail = refund![1] as Record<string, unknown>;
      expect(detail["cause"]).toBe(cause);
      expect(typeof detail["request_id"]).toBe("string");
      expect(detail["reason"]).toBe("Error");
    } finally {
      warn.mockRestore();
    }
    expect(upstreamHits).toBe(0);
  });

  it("a failed authorization lookup is recorded with its request id even when the refund succeeds (Codex r11)", async () => {
    const { key } = freshKey("ask");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fault.throwFromCheck = 2;
      await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "ask_batch", arguments: { tasks: [{ model: "mellum", prompt: "hello" }] } } }),
      }).then((res) => res.text());
      const recorded = warn.mock.calls.find((call) => call[0] === "ask authorization re-check failed");
      expect(recorded).toBeDefined();
      const detail = recorded![1] as Record<string, unknown>;
      expect(detail).toMatchObject({ cause: "authorization_lookup_failed", reason: "Error" });
      expect(typeof detail["request_id"]).toBe("string");
      expect(JSON.stringify(recorded)).not.toContain("database is locked");
      expect(warn.mock.calls.some((call) => call[0] === "ask rollback: credit refund failed")).toBe(false);
    } finally {
      warn.mockRestore();
    }
    expect(upstreamHits).toBe(0);
  });

  it("HTTP chat: quota write and credit refund both fail, no debit and no dispatch", async () => {
    const { alias, key } = freshKey("chat");
    fault.quota = true;
    fault.refund = true;
    expect(await chat(key)).toBeGreaterThanOrEqual(500);
    expect(fault.quotaCalls).toContain(alias);
    expect(upstreamHits).toBe(0);
    expect(creditsUsed(alias)).toBe(0);
  });

  it("a daily-budget refusal inside the transaction rolls back the credit debit, on both paths", async () => {
    fault.refund = true;
    for (const kind of ["chat", "ask"] as const) {
      // Fits credits and RPM/TPM, but the estimate exceeds a 50-token daily budget.
      const { alias, key } = freshKey(kind, { dailyTokenBudget: 50 });
      const before = balances(alias);
      if (kind === "chat") {
        expect(await chat(key)).toBe(429);
      } else {
        // A daily-quota refusal, not an internal error that would also leave balances unchanged.
        const result = await ask(key);
        expect(result?.isError).toBe(true);
        expect(result?._meta?.m5_code).toBe("rate_limited");
        expect(result?._meta?.quota?.reason).toBe("daily");
      }
      expect(fault.quotaCalls).toContain(alias); // refused by checkQuota inside the transaction
      const after = balances(alias);
      expect(after.credits).toBe(before.credits);
      expect(after.dailyUsed).toBe(before.dailyUsed);
      expect(after.rpmUsed).toBe(before.rpmUsed);
    }
    expect(upstreamHits).toBe(0);
  });

  it("an admitted request reconciles credits to real usage", async () => {
    const { alias, key } = freshKey("chat");
    const before = creditsUsed(alias);
    expect(await chat(key)).toBe(200);
    expect(upstreamHits).toBe(1);
    expect(creditsUsed(alias) - before).toBe(10);
  });

  it("a failed COMMIT after admission restores credits, daily, RPM and TPM to their prior values", async () => {
    const { alias, key } = freshKey("chat");
    // Seed an earlier admitted request; its event is reconciled to 10 tokens, unlike the estimate.
    expect(await chat(key)).toBe(200);
    const before = balances(alias);
    const hitsBefore = upstreamHits;
    fault.commit = true;
    expect(await chat(key)).toBeGreaterThanOrEqual(500);
    fault.commit = false;
    expect(fault.quotaCalls.filter((a) => a === alias).length).toBe(2);
    const after = balances(alias);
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
