import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb, getDb } from "../src/db.js";
import { COMPUTE_REQUEST_FILTER_EPOCH } from "../src/homeserver/compute-request-filter.js";

/**
 * Unit tests for the CONTENT-BLIND, PSEUDONYMOUS durable request_log.
 *
 * Privacy invariant under test:
 *   • the table stores ONLY metadata — alias (pseudonym), tier, key_hash, model, route,
 *     status, outcome, token counts, timing — and has NO column for prompt/response content.
 *   • a write failure is best-effort and NEVER propagates to the caller.
 */

let recordRequestLog: typeof import("../src/homeserver/request-log.js").recordRequestLog;
let requestLogColumns: typeof import("../src/homeserver/request-log.js").requestLogColumns;
let requestLogTotals: typeof import("../src/homeserver/request-log.js").requestLogTotals;
let cachedRequestLogTotals: typeof import("../src/homeserver/request-log.js").cachedRequestLogTotals;
let bustStatsCache: typeof import("../src/homeserver/request-log.js").bustStatsCache;
let getLatestSuccessfulModelUse: typeof import("../src/homeserver/request-log.js").getLatestSuccessfulModelUse;
let ensureRequestLogSchema: typeof import("../src/homeserver/request-log.js").ensureRequestLogSchema;
let getRequestLog: typeof import("../src/homeserver/request-log.js").getRequestLog;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-reqlog-unit-"));
  initDb(join(dir, "test.db"));
  const mod = await import("../src/homeserver/request-log.js");
  recordRequestLog = mod.recordRequestLog;
  requestLogColumns = mod.requestLogColumns;
  requestLogTotals = mod.requestLogTotals;
  cachedRequestLogTotals = mod.cachedRequestLogTotals;
  bustStatsCache = mod.bustStatsCache;
  getLatestSuccessfulModelUse = mod.getLatestSuccessfulModelUse;
  ensureRequestLogSchema = mod.ensureRequestLogSchema;
  getRequestLog = mod.getRequestLog;
  // Create the table eagerly so beforeEach's DELETE has something to clear.
  mod.ensureRequestLogSchema();
});

/** Minimal row factory so each test only specifies the fields it cares about. */
function row(over: Partial<Parameters<typeof recordRequestLog>[0]> = {}): Parameters<typeof recordRequestLog>[0] {
  return {
    requestId: `r-${Math.random().toString(36).slice(2)}`,
    alias: "alice",
    tier: "guest",
    keyHash: null,
    model: "m1",
    route: "/v1/chat/completions",
    status: 200,
    outcome: "ok",
    errorClass: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    queueWaitMs: null,
    ttftMs: null,
    totalMs: 10,
    admission: "admitted",
    ...over,
  };
}

beforeEach(() => {
  getDb().exec("DELETE FROM request_log");
});

interface CountRow {
  n: number;
}

function rowCount(): number {
  return (getDb().prepare("SELECT COUNT(*) AS n FROM request_log").get() as CountRow).n;
}

describe("request_log — content-blind schema", () => {
  it("has NO content column (no prompt / response / messages / completion / content)", () => {
    const cols = requestLogColumns().map((c) => c.toLowerCase());
    // Hard privacy gate: not a single column may hold content.
    for (const banned of ["prompt", "response", "messages", "messages_json", "completion", "content", "body", "text"]) {
      expect(cols).not.toContain(banned);
    }
    // Sanity: the metadata columns we DO expect are present.
    for (const expected of [
      "id",
      "ts",
      "alias",
      "tier",
      "key_hash",
      "model",
      "node",
      "route",
      "status",
      "outcome",
      "queue_wait_ms",
      "ttft_ms",
      "prefill_ms",
      "decode_ms",
      "prefill_tokens",
      "decode_tokens",
      "total_ms",
      "compute_filter_epoch",
      "client",
    ]) {
      expect(cols).toContain(expected);
    }
  });

  it("migrates an old schema missing queue_wait_ms, prefill_ms, decode_ms, and timing token counts without rewriting old rows", () => {
    getDb().exec(`
      DROP TABLE IF EXISTS request_log;
      CREATE TABLE request_log (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        alias TEXT,
        tier TEXT,
        key_hash TEXT,
        model TEXT NOT NULL,
        node TEXT NOT NULL DEFAULT 'm5',
        route TEXT NOT NULL,
        status INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        error_class TEXT,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        ttft_ms INTEGER,
        total_ms INTEGER NOT NULL,
        admission TEXT,
        compute_filter_epoch TEXT
      );
      INSERT INTO request_log
        (id, ts, alias, tier, key_hash, model, node, route, status, outcome, total_ms, admission)
      VALUES
        ('legacy-timing-row', 1, 'legacy', 'guest', NULL, 'm1', 'm5', '/v1/chat/completions', 200, 'ok', 50, 'admitted');
    `);

    ensureRequestLogSchema();
    ensureRequestLogSchema();

    const tableCols = (getDb().prepare("PRAGMA table_info(request_log)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    for (const col of ["queue_wait_ms", "prefill_ms", "decode_ms", "prefill_tokens", "decode_tokens"]) {
      expect(tableCols).toContain(col);
    }
    const oldRow = getDb()
      .prepare("SELECT queue_wait_ms, prefill_ms, decode_ms, prefill_tokens, decode_tokens FROM request_log WHERE id = 'legacy-timing-row'")
      .get() as Record<string, unknown>;
    expect(oldRow).toEqual({
      queue_wait_ms: null,
      prefill_ms: null,
      decode_ms: null,
      prefill_tokens: null,
      decode_tokens: null,
    });

    recordRequestLog(
      row({
        requestId: "post-timing-migration-row",
        queueWaitMs: 120,
        prefillMs: 456.7,
        decodeMs: 890.2,
        prefillTokens: 42,
        decodeTokens: 17,
      }),
    );
    const newRow = getDb()
      .prepare("SELECT queue_wait_ms, prefill_ms, decode_ms, prefill_tokens, decode_tokens FROM request_log WHERE id = 'post-timing-migration-row'")
      .get() as Record<string, unknown>;
    expect(newRow).toEqual({
      queue_wait_ms: 120,
      prefill_ms: 456.7,
      decode_ms: 890.2,
      prefill_tokens: 42,
      decode_tokens: 17,
    });

    recordRequestLog(row({ requestId: "post-timing-migration-nulls" }));
    const nullRow = getDb()
      .prepare("SELECT queue_wait_ms, prefill_ms, decode_ms, prefill_tokens, decode_tokens FROM request_log WHERE id = 'post-timing-migration-nulls'")
      .get() as Record<string, unknown>;
    expect(nullRow).toEqual({
      queue_wait_ms: null,
      prefill_ms: null,
      decode_ms: null,
      prefill_tokens: null,
      decode_tokens: null,
    });

    const entry = getRequestLog(10).find((r) => r.id === "post-timing-migration-nulls")!;
    const prefillMs: number | null = entry.prefillMs;
    const decodeMs: number | null = entry.decodeMs;
    const prefillTokens: number | null = entry.prefillTokens;
    const decodeTokens: number | null = entry.decodeTokens;
    expect([prefillMs, decodeMs, prefillTokens, decodeTokens]).toEqual([null, null, null, null]);
  });

  it("stamps the current compute-filter epoch and ignores a caller extra property", () => {
    const callerRow = Object.assign(row({ requestId: "req-filter-epoch" }), {
      computeFilterEpoch: "caller-controlled-epoch",
    }) as Parameters<typeof recordRequestLog>[0];

    recordRequestLog(callerRow);

    const stored = getDb()
      .prepare("SELECT compute_filter_epoch FROM request_log WHERE id = 'req-filter-epoch'")
      .get() as { compute_filter_epoch: string | null };
    expect(stored.compute_filter_epoch).toBe(COMPUTE_REQUEST_FILTER_EPOCH);
  });

  it("adds the epoch column to a legacy schema without rewriting old rows and is idempotent", () => {
    getDb().exec(`
      DROP TABLE IF EXISTS request_log;
      CREATE TABLE request_log (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        alias TEXT,
        tier TEXT,
        key_hash TEXT,
        model TEXT NOT NULL,
        node TEXT NOT NULL DEFAULT 'm5',
        route TEXT NOT NULL,
        status INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        error_class TEXT,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        queue_wait_ms INTEGER,
        ttft_ms INTEGER,
        total_ms INTEGER NOT NULL,
        admission TEXT
      );
      INSERT INTO request_log
        (id, ts, alias, tier, key_hash, model, node, route, status, outcome, total_ms, admission)
      VALUES
        ('legacy-epoch-row', 1, 'legacy', 'guest', NULL, 'm1', 'm5', '/healthz', 200, 'ok', 1, 'n/a');
    `);

    ensureRequestLogSchema();
    ensureRequestLogSchema();

    const columns = requestLogColumns().map((column) => column.toLowerCase());
    expect(columns).toContain("compute_filter_epoch");
    expect(
      (getDb().prepare("SELECT compute_filter_epoch FROM request_log WHERE id = 'legacy-epoch-row'").get() as { compute_filter_epoch: string | null }).compute_filter_epoch,
    ).toBeNull();

    recordRequestLog(row({ requestId: "post-migration-epoch-row" }));
    expect(
      (getDb().prepare("SELECT compute_filter_epoch FROM request_log WHERE id = 'post-migration-epoch-row'").get() as { compute_filter_epoch: string | null }).compute_filter_epoch,
    ).toBe(COMPUTE_REQUEST_FILTER_EPOCH);
  });

  it("migrates the composite index used by the latest-node-and-model lookup", () => {
    getDb().exec(`
      DROP INDEX IF EXISTS idx_request_log_node_model_ts_id;
      CREATE INDEX idx_request_log_model_ts_id
        ON request_log(model, ts DESC, id DESC);
    `);
    ensureRequestLogSchema();

    const index = getDb()
      .prepare(
        `SELECT sql
           FROM sqlite_master
          WHERE type = 'index' AND name = 'idx_request_log_node_model_ts_id'`
      )
      .get() as { sql?: string } | undefined;
    expect(index?.sql).toMatch(
      /CREATE INDEX(?: IF NOT EXISTS)? idx_request_log_node_model_ts_id\s+ON request_log\s*\(\s*node\s*,\s*model\s*,\s*ts DESC\s*,\s*id DESC\s*\)/i,
    );

    const columns = getDb()
      .prepare("PRAGMA index_info('idx_request_log_node_model_ts_id')")
      .all() as Array<{ seq: number; name: string }>;
    expect(columns.sort((a, b) => a.seq - b.seq).map((column) => column.name)).toEqual([
      "node",
      "model",
      "ts",
      "id",
    ]);
    expect(
      getDb()
        .prepare(
          `SELECT 1 AS present
             FROM sqlite_master
            WHERE type = 'index' AND name = 'idx_request_log_model_ts_id'`,
        )
        .get(),
    ).toBeUndefined();
  });

  it("writes exactly one row with the correct content-blind fields", () => {
    expect(rowCount()).toBe(0);
    recordRequestLog({
      requestId: "req-1",
      alias: "alice",
      tier: "guest",
      keyHash: "deadbeef",
      model: "qwen3",
      route: "/v1/chat/completions",
      status: 200,
      outcome: "ok",
      errorClass: null,
      promptTokens: 5,
      completionTokens: 7,
      totalTokens: 12,
      queueWaitMs: null,
      ttftMs: 42,
      totalMs: 123,
      admission: "admitted",
    });
    expect(rowCount()).toBe(1);
    const row = getDb().prepare("SELECT * FROM request_log WHERE id = 'req-1'").get() as Record<string, unknown>;
    expect(row["alias"]).toBe("alice");
    expect(row["tier"]).toBe("guest");
    expect(row["key_hash"]).toBe("deadbeef");
    expect(row["model"]).toBe("qwen3");
    expect(row["route"]).toBe("/v1/chat/completions");
    expect(row["status"]).toBe(200);
    expect(row["outcome"]).toBe("ok");
    expect(row["prompt_tokens"]).toBe(5);
    expect(row["completion_tokens"]).toBe(7);
    expect(row["total_tokens"]).toBe(12);
    expect(row["ttft_ms"]).toBe(42);
    expect(row["total_ms"]).toBe(123);
    expect(row["admission"]).toBe("admitted");
    expect(typeof row["ts"]).toBe("number");
  });

  it("stores the pseudonym alias and a key_hash but NEVER a raw key", () => {
    recordRequestLog({
      requestId: "req-pseudo",
      alias: "bob-the-friend",
      tier: "guest",
      keyHash: "abc123hash",
      model: "m1",
      route: "/v1/chat/completions",
      status: 200,
      outcome: "ok",
      errorClass: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      queueWaitMs: null,
      ttftMs: null,
      totalMs: 10,
      admission: "admitted",
    });
    const row = getDb().prepare("SELECT * FROM request_log WHERE id = 'req-pseudo'").get() as Record<string, unknown>;
    // The pseudonym (alias) is the identity; key_hash is a hash, not the plaintext.
    expect(row["alias"]).toBe("bob-the-friend");
    expect(row["key_hash"]).toBe("abc123hash");
    // No column may contain anything resembling a raw "hs_" key — there is simply no such column.
    expect(requestLogColumns()).not.toContain("key");
    expect(requestLogColumns()).not.toContain("token");
  });

  it("nullable fields persist as NULL (model/alias/tier coerce-to-default at the call site, not here)", () => {
    recordRequestLog({
      requestId: "req-nulls",
      alias: null,
      tier: null,
      keyHash: null,
      model: "none",
      route: "/healthz",
      status: 200,
      outcome: "ok",
      errorClass: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      queueWaitMs: null,
      ttftMs: null,
      totalMs: 1,
      admission: "n/a",
    });
    const row = getDb().prepare("SELECT * FROM request_log WHERE id = 'req-nulls'").get() as Record<string, unknown>;
    expect(row["alias"]).toBeNull();
    expect(row["tier"]).toBeNull();
    expect(row["key_hash"]).toBeNull();
    expect(row["ttft_ms"]).toBeNull();
    expect(row["model"]).toBe("none");
  });

  it("a write failure is swallowed — recordRequestLog never throws", () => {
    // A duplicate primary key would normally throw inside SQLite; the best-effort wrapper
    // must swallow it so a log write can never break a request.
    const write = (): void =>
      recordRequestLog({
        requestId: "dup-id",
        alias: "a",
        tier: "guest",
        keyHash: null,
        model: "m1",
        route: "/v1/chat/completions",
        status: 200,
        outcome: "ok",
        errorClass: null,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        queueWaitMs: null,
        ttftMs: null,
        totalMs: 5,
        admission: "admitted",
      });
    write();
    // Second insert with the SAME id violates the PK — must NOT throw.
    expect(write).not.toThrow();
    // Still exactly one row (the duplicate was rejected, silently).
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM request_log WHERE id='dup-id'").get() as CountRow).n).toBe(1);
  });
});

describe("requestLogTotals — content-blind grand aggregate (powers the PUBLIC portal stats)", () => {
  it("returns zeros / null on an empty log", () => {
    expect(requestLogTotals()).toEqual({ totalTokens: 0, totalRequests: 0, since: null });
  });

  it("sums total_tokens and counts rows across all aliases/models (grand totals only)", () => {
    recordRequestLog(row({ requestId: "a1", alias: "alice", model: "m1", totalTokens: 100 }));
    recordRequestLog(row({ requestId: "a2", alias: "bob", model: "m2", totalTokens: 250 }));
    recordRequestLog(row({ requestId: "a3", alias: "carol", model: "m1", totalTokens: 50 }));
    const t = requestLogTotals();
    expect(t.totalTokens).toBe(400);
    expect(t.totalRequests).toBe(3);
  });

  it("treats NULL total_tokens as 0 in the sum but still counts the request", () => {
    recordRequestLog(row({ requestId: "n1", totalTokens: null }));
    recordRequestLog(row({ requestId: "n2", totalTokens: 30 }));
    const t = requestLogTotals();
    expect(t.totalTokens).toBe(30);
    expect(t.totalRequests).toBe(2);
  });

  it("reports `since` as the earliest row timestamp (MIN(ts))", () => {
    recordRequestLog(row({ requestId: "ts1" }));
    const t = requestLogTotals();
    expect(typeof t.since).toBe("number");
    // The earliest ts must not be in the future and must be a real epoch-ms value.
    expect(t.since!).toBeGreaterThan(0);
    expect(t.since!).toBeLessThanOrEqual(Date.now());
  });
});

describe("getLatestSuccessfulModelUse — narrow residency reader", () => {
  function insert(
    id: string,
    ts: number,
    over: {
      model?: string;
      node?: "m5" | "orin";
      alias?: string | null;
      route?: string;
      status?: number;
      outcome?: string;
    } = {}
  ): void {
    getDb()
      .prepare(
        `INSERT INTO request_log (id, ts, alias, model, node, route, status, outcome, total_ms)
         VALUES (@id, @ts, @alias, @model, @node, @route, @status, @outcome, 1)`
      )
      .run({
        id,
        ts,
        alias: over.alias ?? "operator",
        model: over.model ?? "m1",
        node: over.node ?? "m5",
        route: over.route ?? "/v1/chat/completions",
        status: over.status ?? 500,
        outcome: over.outcome ?? "error",
      });
  }

  it("returns only the newest row qualifying by outcome or 2xx status", () => {
    insert("qualifies-by-outcome", 100, { outcome: "ok", status: 500 });
    insert("qualifies-by-status", 200, { outcome: "error", status: 204, alias: "safe-alias", route: "/healthz" });
    insert("not-newer-but-qualifying", 300, { outcome: "ok", status: 500, alias: "newest-alias" });

    expect(getLatestSuccessfulModelUse("m5", "m1")).toEqual({
      ts: 300,
      alias: "newest-alias",
      route: "/v1/chat/completions",
      outcome: "ok",
    });
  });

  it("does not use a newer successful row for the same model on another node", () => {
    insert("m5-use", 100, { node: "m5", outcome: "ok", status: 200, alias: "m5-owner" });
    insert("orin-use", 200, { node: "orin", outcome: "ok", status: 200, alias: "orin-owner" });

    expect(getLatestSuccessfulModelUse("m5", "m1")).toEqual({
      ts: 100,
      alias: "m5-owner",
      route: "/v1/chat/completions",
      outcome: "ok",
    });
    expect(getLatestSuccessfulModelUse("orin", "m1")).toEqual({
      ts: 200,
      alias: "orin-owner",
      route: "/v1/chat/completions",
      outcome: "ok",
    });
  });

  it("returns null when no row is successful, absent, or the read fails", () => {
    insert("failed", 100, { outcome: "error", status: 500 });
    expect(getLatestSuccessfulModelUse("m5", "m1")).toBeNull();
    expect(getLatestSuccessfulModelUse("m5", "missing-model")).toBeNull();

    getDb().exec("ALTER TABLE request_log RENAME TO request_log_unavailable");
    try {
      expect(getLatestSuccessfulModelUse("m5", "m1")).toBeNull();
    } finally {
      getDb().exec("ALTER TABLE request_log_unavailable RENAME TO request_log");
    }
  });

  it("has an exact safe public shape with no sensitive fields", () => {
    insert("safe-shape", 100, {
      outcome: "ok",
      status: 200,
      alias: "alias-only",
      route: "/v1/chat/completions",
    });
    const use = getLatestSuccessfulModelUse("m5", "m1");
    expect(Object.keys(use ?? {}).sort()).toEqual(["alias", "outcome", "route", "ts"]);
    expect(JSON.stringify(use)).not.toMatch(/id|key|hash|token|prompt|response|content|command|proxy|ip|secret/i);
  });
});

// ─── cachedRequestLogTotals — origin-side TTL cache (Finding 1) ──────────────────────

describe("cachedRequestLogTotals — origin-side TTL cache", () => {
  beforeEach(() => {
    bustStatsCache();
    getDb().exec("DELETE FROM request_log");
  });

  it("returns the same result on consecutive calls within the TTL (no re-scan)", () => {
    recordRequestLog(row({ requestId: "c1", totalTokens: 42 }));

    const first = cachedRequestLogTotals();
    expect(first.totalRequests).toBe(1);
    expect(first.totalTokens).toBe(42);

    // Insert another row — the TTL has not expired, so the cache must not reflect it.
    recordRequestLog(row({ requestId: "c2", totalTokens: 100 }));

    const second = cachedRequestLogTotals();
    expect(second.totalRequests).toBe(1);   // stale
    expect(second.totalTokens).toBe(42);    // stale
    // Same object reference — proves zero DB scan on the second call.
    expect(second).toBe(first);
  });

  it("bustStatsCache() forces a fresh DB scan on the next call", () => {
    recordRequestLog(row({ requestId: "b1", totalTokens: 10 }));

    const before = cachedRequestLogTotals();
    expect(before.totalRequests).toBe(1);

    recordRequestLog(row({ requestId: "b2", totalTokens: 20 }));
    bustStatsCache();

    const after = cachedRequestLogTotals();
    expect(after.totalRequests).toBe(2);
    expect(after.totalTokens).toBe(30);
    expect(after).not.toBe(before);
  });

  it("propagates throws from requestLogTotals — callers handle DB errors", () => {
    // Drop the table to force a DB error.
    getDb().exec("DROP TABLE IF EXISTS request_log");
    bustStatsCache();

    expect(() => cachedRequestLogTotals()).toThrow();

    // Restore for subsequent tests (ensureRequestLogSchema is idempotent).
    getDb().exec(`
      CREATE TABLE IF NOT EXISTS request_log (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, alias TEXT, tier TEXT, key_hash TEXT,
        model TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL,
        outcome TEXT NOT NULL, error_class TEXT, prompt_tokens INTEGER,
        completion_tokens INTEGER, total_tokens INTEGER, queue_wait_ms INTEGER,
        ttft_ms INTEGER, total_ms INTEGER NOT NULL, admission TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_request_log_ts    ON request_log(ts);
      CREATE INDEX IF NOT EXISTS idx_request_log_alias ON request_log(alias);
      CREATE INDEX IF NOT EXISTS idx_request_log_model ON request_log(model);
    `);
    bustStatsCache();
  });

  it("does NOT cache a failed call — next call after a throw re-queries DB", () => {
    // Drop the table → first call throws.
    getDb().exec("DROP TABLE IF EXISTS request_log");
    bustStatsCache();
    expect(() => cachedRequestLogTotals()).toThrow();

    // Restore the table — the throw must NOT have cached anything, so a fresh call succeeds.
    getDb().exec(`
      CREATE TABLE IF NOT EXISTS request_log (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, alias TEXT, tier TEXT, key_hash TEXT,
        model TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL,
        outcome TEXT NOT NULL, error_class TEXT, prompt_tokens INTEGER,
        completion_tokens INTEGER, total_tokens INTEGER, queue_wait_ms INTEGER,
        ttft_ms INTEGER, total_ms INTEGER NOT NULL, admission TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_request_log_ts    ON request_log(ts);
      CREATE INDEX IF NOT EXISTS idx_request_log_alias ON request_log(alias);
      CREATE INDEX IF NOT EXISTS idx_request_log_model ON request_log(model);
    `);
    bustStatsCache();

    recordRequestLog(row({ requestId: "post-throw", totalTokens: 7 }));
    const t = cachedRequestLogTotals();
    expect(t.totalRequests).toBe(1);
    expect(t.totalTokens).toBe(7);
  });

  it("persists client label for owner rows only and forces null for guest/non-owner tiers (INFER-780)", () => {
    ensureRequestLogSchema();
    recordRequestLog(row({ requestId: "owner-client", tier: "owner", client: "gille-inference" }));
    recordRequestLog(row({ requestId: "guest-client", tier: "guest", client: "should-not-persist" }));
    recordRequestLog(row({ requestId: "null-tier-client", tier: null, client: "also-not-persist" }));

    const entries = getRequestLog(10);
    const byId = new Map(entries.map((e) => [e.id, e]));
    expect(byId.get("owner-client")?.client).toBe("gille-inference");
    expect(byId.get("guest-client")?.client).toBeNull();
    expect(byId.get("null-tier-client")?.client).toBeNull();
  });
});
