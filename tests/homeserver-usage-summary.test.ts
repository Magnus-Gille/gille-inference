import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";

import { AdmissionController } from "../src/homeserver/admission.js";
import {
  classifyWorkloadSurface,
  COMPUTE_REQUEST_FILTER_EPOCH,
  isAdmittedM5ComputeRequest,
} from "../src/homeserver/compute-request-filter.js";
import {
  M5_INFERENCE_ROUTES,
  queryM5UsageSummary,
} from "../src/homeserver/usage-summary.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 7, 17, 12, 0, 0);

let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(`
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
      prefill_ms REAL,
      decode_ms REAL,
      prefill_tokens INTEGER,
      decode_tokens INTEGER,
      total_ms INTEGER NOT NULL,
      admission TEXT
    )
  `);
});

afterEach(() => db.close());

function insert(over: Partial<{
  id: string;
  ts: number;
  alias: string | null;
  tier: string | null;
  node: string;
  route: string;
  status: number;
  outcome: string;
  errorClass: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  queueWaitMs: number | null;
  prefillMs: number | null;
  decodeMs: number | null;
  prefillTokens: number | null;
  decodeTokens: number | null;
  totalMs: number;
  admission: string | null;
  model: string;
}> = {}): void {
  const row = {
    id: `r-${Math.random().toString(36).slice(2)}`,
    ts: NOW,
    alias: "owner",
    tier: "owner",
    node: "m5",
    route: "/v1/chat/completions",
    status: 200,
    outcome: "ok",
    errorClass: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    queueWaitMs: null,
    prefillMs: null,
    decodeMs: null,
    prefillTokens: null,
    decodeTokens: null,
    totalMs: 1_000,
    admission: "admitted",
    model: "mellum",
    ...over,
  };
  db.prepare(`
    INSERT INTO request_log
      (id, ts, alias, tier, model, node, route, status, outcome, error_class,
       prompt_tokens, completion_tokens, total_tokens, queue_wait_ms,
       prefill_ms, decode_ms, prefill_tokens, decode_tokens, total_ms, admission)
    VALUES
      (@id, @ts, @alias, @tier, @model, @node, @route, @status, @outcome, @errorClass,
       @promptTokens, @completionTokens, @totalTokens, @queueWaitMs,
       @prefillMs, @decodeMs, @prefillTokens, @decodeTokens, @totalMs, @admission)
  `).run(row);
}

describe("queryM5UsageSummary", () => {
  it("exposes the shared compute filter epoch", () => {
    expect(queryM5UsageSummary(db, { now: NOW }).filterEpoch).toBe(COMPUTE_REQUEST_FILTER_EPOCH);
  });

  it("returns a zero-filled seven-day series with the newest day first", () => {
    insert({ ts: NOW - DAY_MS, totalMs: 2_500 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7, activeRequests: 0 });

    expect(summary.generatedAt).toBe(new Date(NOW).toISOString());
    expect(summary.daily).toHaveLength(7);
    expect(summary.daily[0]).toEqual({ date: "2026-08-17", requests: 0, requestTimeMs: 0 });
    expect(summary.daily[1]).toEqual({ date: "2026-08-16", requests: 1, requestTimeMs: 2_500 });
    expect(summary.daily[6]?.date).toBe("2026-08-11");
  });

  it("counts only admitted M5 compute calls and never the outer MCP transport row", () => {
    for (const route of M5_INFERENCE_ROUTES) insert({ route });
    insert({ route: "/mcp" });
    insert({ route: "/models" });
    insert({ route: "/v1/chat/completions", node: "orin" });
    insert({ route: "/v1/chat/completions", admission: "busy", status: 503, outcome: "busy" });
    insert({ route: "/v1/chat/completions", admission: "n/a", status: 401, outcome: "auth_failed" });
    insert({ route: "/v1/chat/completions", model: "none" });

    const summary = queryM5UsageSummary(db, { now: NOW, activeRequests: 2 });

    expect(summary.last24Hours.requests).toBe(M5_INFERENCE_ROUTES.length);
    expect(summary.last24Hours.requestTimeMs).toBe(M5_INFERENCE_ROUTES.length * 1_000);
    expect(summary.activeRequests).toBe(2);
  });

  it("accepts only admitted M5 compute rows across chat/delegate/MCP ask surfaces", () => {
    const accepted = {
      node: "m5",
      route: "/v1/chat/completions",
      model: "mellum",
      admission: "admitted",
    };
    expect(isAdmittedM5ComputeRequest(accepted)).toBe(true);
    expect(isAdmittedM5ComputeRequest({ ...accepted, route: "/mcp" })).toBe(false);
    expect(isAdmittedM5ComputeRequest({ ...accepted, route: "/v1/models" })).toBe(false);
    expect(isAdmittedM5ComputeRequest({ ...accepted, model: "none" })).toBe(false);
    expect(isAdmittedM5ComputeRequest({ ...accepted, node: "orin" })).toBe(false);
    expect(isAdmittedM5ComputeRequest({ ...accepted, admission: "busy" })).toBe(false);
    expect(isAdmittedM5ComputeRequest({ ...accepted, admission: "n/a" })).toBe(false);
    for (const route of M5_INFERENCE_ROUTES) {
      expect(isAdmittedM5ComputeRequest({ ...accepted, route })).toBe(true);
    }
  });

  it("counts exactly one row for each sync or async image request", () => {
    // Sync fast-tier image: the admitted public request row is the compute row.
    insert({ route: "/v1/images/generations", model: "image-fast" });
    // Async balanced/high image: the public submit row is not admitted; the worker's admitted
    // completion row uses the internal `image` route.
    insert({ route: "/v1/images/generations", model: "image-balanced", admission: "n/a", status: 202 });
    insert({ route: "image", model: "image-balanced" });

    const summary = queryM5UsageSummary(db, { now: NOW });
    expect(summary.last24Hours.requests).toBe(2);
    expect(summary.last7Days.requests).toBe(2);
  });

  it("reports trailing-24-hour and seven-calendar-day totals separately", () => {
    insert({ ts: NOW - 2 * 60 * 60 * 1000, totalMs: 500 });
    insert({ ts: NOW - 2 * DAY_MS, totalMs: 1_500 });
    insert({ ts: NOW - 8 * DAY_MS, totalMs: 9_000 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last24Hours).toEqual({ requests: 1, requestTimeMs: 500 });
    expect(summary.last7Days).toEqual({ requests: 2, requestTimeMs: 2_000 });
    expect(summary.lastUsedAt).toBe(new Date(NOW - 2 * 60 * 60 * 1000).toISOString());
  });

  it("splits the last 24 hours into owner, guest, and other without exposing identities", () => {
    insert({ tier: "owner", alias: "private-owner", totalMs: 600 });
    insert({ tier: "owner", alias: "private-owner-two", totalMs: 400 });
    insert({ tier: "guest", alias: "private-guest", totalMs: 2_000 });
    insert({ tier: null, alias: "legacy-caller", totalMs: 250 });
    insert({ tier: "guest", ts: NOW - 2 * DAY_MS, totalMs: 9_000 });

    const summary = queryM5UsageSummary(db, { now: NOW });

    expect(summary.last24HoursByTier).toEqual({
      owner: { requests: 2, requestTimeMs: 1_000 },
      guest: { requests: 1, requestTimeMs: 2_000 },
      other: { requests: 1, requestTimeMs: 250 },
    });
    expect(
      summary.last24HoursByTier.owner.requests
      + summary.last24HoursByTier.guest.requests
      + summary.last24HoursByTier.other.requests,
    ).toBe(summary.last24Hours.requests);
    expect(JSON.stringify(summary)).not.toMatch(/private-owner|private-guest|legacy-caller/);
  });

  it("has a deliberately small content-blind response shape", () => {
    insert({ alias: "private-operator-alias" });
    const summary = queryM5UsageSummary(db, { now: NOW });
    const json = JSON.stringify(summary);

    expect(Object.keys(summary).sort()).toEqual([
      "activeRequests",
      "daily",
      "filterEpoch",
      "generatedAt",
      "last24Hours",
      "last24HoursByClient",
      "last24HoursBySurface",
      "last24HoursByTier",
      "last24HoursFriction",
      "last24HoursPerformance",
      "last7Days",
      "last7DaysBySurface",
      "last7DaysGuestBreakdown",
      "last7DaysPerformance",
      "lastUsedAt",
      "liveActivity",
    ]);
    expect(json).not.toContain("private-operator-alias");
    // Aggregate field names (byModel, promptTokens, …) are allowed; identity/content keys are not.
    expect(json).not.toMatch(/"alias"|"keyHash"|"key_hash"|"principal"|"principalId"|"ipAddress"|"prompt"|"response"|"content"|"toolCall"|"tool_calls"/i);
  });

  it("splits 24h and 7d usage by workload surface (directApi, mcp, delegate, harness)", () => {
    db.exec("ALTER TABLE request_log ADD COLUMN workload_surface TEXT");
    const insertWithSurface = (
      route: string,
      surface: string | null,
      totalMs: number,
      ts = NOW,
    ) => {
      db.prepare(`
        INSERT INTO request_log
          (id, ts, alias, tier, model, node, route, status, outcome, total_ms, admission, workload_surface)
        VALUES
          (@id, @ts, 'owner', 'owner', 'qwen4-35b-a3b', 'm5', @route, 200, 'ok', @totalMs, 'admitted', @surface)
      `).run({ id: `s-${Math.random().toString(36).slice(2)}`, ts, route, totalMs, surface });
    };

    // Last 24h
    insertWithSurface("/v1/chat/completions", "direct_api", 1_000);
    insertWithSurface("/v1/chat/completions", null, 500); // historical untagged chat → directApi
    insertWithSurface("/mcp/ask", "mcp", 700);
    insertWithSurface("/delegate", "delegate", 900);
    insertWithSurface("/v1/chat/completions", "harness", 3_000);
    // Older (within 7d, outside 24h)
    insertWithSurface("/v1/chat/completions", "harness", 4_000, NOW - 2 * DAY_MS);
    insertWithSurface("/mcp/ask", null, 800, NOW - 3 * DAY_MS);

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last24HoursBySurface).toEqual({
      directApi: { requests: 2, requestTimeMs: 1_500 },
      mcp: { requests: 1, requestTimeMs: 700 },
      delegate: { requests: 1, requestTimeMs: 900 },
      harness: { requests: 1, requestTimeMs: 3_000 },
    });
    expect(summary.last7DaysBySurface).toEqual({
      directApi: { requests: 2, requestTimeMs: 1_500 },
      mcp: { requests: 2, requestTimeMs: 1_500 },
      delegate: { requests: 1, requestTimeMs: 900 },
      harness: { requests: 2, requestTimeMs: 7_000 },
    });
    const sum24 = Object.values(summary.last24HoursBySurface).reduce((a, w) => a + w.requests, 0);
    const sum7 = Object.values(summary.last7DaysBySurface).reduce((a, w) => a + w.requests, 0);
    expect(sum24).toBe(summary.last24Hours.requests);
    expect(sum7).toBe(summary.last7Days.requests);
  });

  it("classifies harness vs direct inference routes and client labels cleanly", () => {
    expect(classifyWorkloadSurface({ route: "/mcp/ask", tier: "owner" })).toBe("mcp");
    expect(classifyWorkloadSurface({ route: "/delegate", tier: "owner" })).toBe("delegate");
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", clientLabel: "opencode/1.2" })).toBe("harness");
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", clientLabel: "mistral-vibe" })).toBe("harness");
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", clientLabel: "qwen-code" })).toBe("harness");
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", clientLabel: "pi" })).toBe("harness");
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", clientLabel: "harness:custom" })).toBe("harness");
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", principalAlias: "gille-evals-20261228" })).toBe("harness");
    // Model-test key runs plain model evals, not a coding harness.
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", principalAlias: "gille-evals-models-20261229" })).toBe("direct_api");
    // Guest headers cannot spoof harness classification.
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "guest", clientLabel: "opencode" })).toBe("direct_api");
    expect(classifyWorkloadSurface({ route: "/v1/chat/completions", tier: "owner", clientLabel: "curl/8.7" })).toBe("direct_api");
    // INFER-780: owner harness sending a project slug in X-M5-Client still classifies as harness via User-Agent.
    expect(classifyWorkloadSurface({
      route: "/v1/chat/completions",
      tier: "owner",
      clientLabel: "gille-inference",
      userAgent: "mistral-vibe/1.4.0",
    })).toBe("harness");
    expect(classifyWorkloadSurface({
      route: "/v1/chat/completions",
      tier: "owner",
      clientLabel: "vibe:gille-inference",
    })).toBe("harness");
    expect(classifyWorkloadSurface({
      route: "/v1/chat/completions",
      tier: "guest",
      clientLabel: "gille-inference",
      userAgent: "mistral-vibe/1.4.0",
    })).toBe("direct_api");
  });

  it("falls back cleanly by route on pre-migration request_log schemas without workload_surface", () => {
    insert({ route: "/v1/chat/completions", totalMs: 1_200 });
    insert({ route: "/v1/chat/completions", totalMs: -50 }); // non-positive total_ms contributes 0 ms
    insert({ route: "/mcp/ask", totalMs: 400 });
    insert({ route: "/delegate", totalMs: 600 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });
    expect(summary.last24HoursBySurface).toEqual({
      directApi: { requests: 2, requestTimeMs: 1_200 },
      mcp: { requests: 1, requestTimeMs: 400 },
      delegate: { requests: 1, requestTimeMs: 600 },
      harness: { requests: 0, requestTimeMs: 0 },
    });
    expect(summary.last7DaysBySurface).toEqual(summary.last24HoursBySurface);
  });

  it("returns empty guest breakdown arrays when there is no guest traffic in the window", () => {
    insert({ tier: "owner", alias: "private-owner" });
    insert({ tier: null, alias: "legacy-caller" });
    // Guest traffic outside the 7-day window must not leak into the breakdown.
    insert({ tier: "guest", alias: "private-guest", ts: NOW - 8 * DAY_MS, totalMs: 9_000 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last7DaysGuestBreakdown).toEqual({ byModel: [], byOutcome: [] });
  });

  it("aggregates guest traffic by model with token sums and p50/p95 latencies, ignoring other tiers", () => {
    const guest = (over: Parameters<typeof insert>[0]) => insert({ tier: "guest", alias: "private-guest", ...over });
    // alpha: 3 rows — median is the middle value, p95 interpolates 90% of the way to the max.
    guest({ model: "alpha", totalMs: 100, queueWaitMs: 10, promptTokens: 10, completionTokens: 1, totalTokens: 11 });
    guest({ model: "alpha", totalMs: 200, queueWaitMs: 20, promptTokens: 20, completionTokens: 2, totalTokens: 22 });
    guest({ model: "alpha", totalMs: 300, queueWaitMs: 30, promptTokens: 30, completionTokens: 3, totalTokens: 33 });
    // beta: 3 rows, tying alpha on requests so model-asc ordering decides.
    guest({ model: "beta", totalMs: 1_000, queueWaitMs: 100, promptTokens: 100, completionTokens: 10, totalTokens: 110 });
    guest({ model: "beta", totalMs: 2_000, queueWaitMs: 200, promptTokens: 200, completionTokens: 20, totalTokens: 220 });
    guest({ model: "beta", totalMs: 3_000, queueWaitMs: 300, promptTokens: 300, completionTokens: 30, totalTokens: 330 });
    // gamma: single row with no queue wait or token counts recorded.
    guest({ model: "gamma", totalMs: 500 });
    // Distractors that must be ignored: owner/other tiers, stale guest rows, non-admitted guest rows.
    insert({ tier: "owner", alias: "private-owner", model: "alpha", totalMs: 99_000, queueWaitMs: 99_000, promptTokens: 9_999, completionTokens: 9_999, totalTokens: 19_998 });
    insert({ tier: null, alias: "legacy-caller", model: "alpha", totalMs: 88_000, queueWaitMs: 88_000, promptTokens: 8_888, completionTokens: 8_888, totalTokens: 17_776 });
    guest({ model: "alpha", ts: NOW - 8 * DAY_MS, totalMs: 77_000, queueWaitMs: 77_000, promptTokens: 7_777, completionTokens: 7_777, totalTokens: 15_554 });
    guest({ model: "alpha", admission: "busy", status: 503, outcome: "busy", totalMs: 66_000, queueWaitMs: 66_000, promptTokens: 6_666, completionTokens: 6_666, totalTokens: 13_332 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last7DaysGuestBreakdown.byModel).toEqual([
      {
        model: "alpha", requests: 3, promptTokens: 60, completionTokens: 6, totalTokens: 66,
        medianTotalMs: 200, p95TotalMs: 290, medianQueueWaitMs: 20, p95QueueWaitMs: 29,
      },
      {
        model: "beta", requests: 3, promptTokens: 600, completionTokens: 60, totalTokens: 660,
        medianTotalMs: 2_000, p95TotalMs: 2_900, medianQueueWaitMs: 200, p95QueueWaitMs: 290,
      },
      {
        model: "gamma", requests: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
        medianTotalMs: 500, p95TotalMs: 500, medianQueueWaitMs: null, p95QueueWaitMs: null,
      },
    ]);
  });

  it("excludes non-positive totalMs and negative queueWaitMs from guest latency percentiles, interpolating two-element samples", () => {
    const guest = (over: Parameters<typeof insert>[0]) => insert({ tier: "guest", alias: "private-guest", ...over });
    // delta: two valid samples plus one row whose latencies must be excluded from percentiles
    // (but which still counts toward requests and token sums).
    guest({ model: "delta", totalMs: 100, queueWaitMs: 10, promptTokens: 10, completionTokens: 1, totalTokens: 11 });
    guest({ model: "delta", totalMs: 300, queueWaitMs: 30, promptTokens: 30, completionTokens: 3, totalTokens: 33 });
    guest({ model: "delta", totalMs: -50, queueWaitMs: -5 });
    // epsilon: only non-positive total_ms and negative queue_wait_ms -> null percentiles.
    guest({ model: "epsilon", totalMs: 0, queueWaitMs: -1 });
    guest({ model: "epsilon", totalMs: -10, queueWaitMs: -2 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last7DaysGuestBreakdown.byModel).toEqual([
      {
        model: "delta", requests: 3, promptTokens: 40, completionTokens: 4, totalTokens: 44,
        medianTotalMs: 200, p95TotalMs: 290, medianQueueWaitMs: 20, p95QueueWaitMs: 29,
      },
      {
        model: "epsilon", requests: 2, promptTokens: 0, completionTokens: 0, totalTokens: 0,
        medianTotalMs: null, p95TotalMs: null, medianQueueWaitMs: null, p95QueueWaitMs: null,
      },
    ]);
  });

  it("counts guest outcomes by outcome and errorClass, sorted by requests then outcome then errorClass", () => {
    const guest = (over: Parameters<typeof insert>[0]) => insert({ tier: "guest", alias: "private-guest", ...over });
    guest({ outcome: "error", errorClass: "timeout" });
    guest({ outcome: "error", errorClass: "timeout" });
    guest({ outcome: "error", errorClass: "timeout" });
    guest({ outcome: "ok", errorClass: null });
    guest({ outcome: "ok", errorClass: null });
    guest({ outcome: "error", errorClass: "upstream_unavailable" });
    guest({ outcome: "error", errorClass: null });
    guest({ outcome: "busy", errorClass: null });
    // Owner rows with the same outcomes must not be counted.
    insert({ tier: "owner", alias: "private-owner", outcome: "error", errorClass: "timeout" });
    insert({ tier: "owner", alias: "private-owner", outcome: "ok", errorClass: null });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last7DaysGuestBreakdown.byOutcome).toEqual([
      { outcome: "error", errorClass: "timeout", requests: 3 },
      { outcome: "ok", errorClass: null, requests: 2 },
      { outcome: "busy", errorClass: null, requests: 1 },
      { outcome: "error", errorClass: null, requests: 1 },
      { outcome: "error", errorClass: "upstream_unavailable", requests: 1 },
    ]);
  });

  it("keeps the guest breakdown strictly content-blind: no identity or content keys or values", () => {
    insert({
      tier: "guest", alias: "private-guest-alias-771", model: "alpha",
      outcome: "error", errorClass: "timeout", totalMs: 250, queueWaitMs: 25,
      promptTokens: 42, completionTokens: 7, totalTokens: 49,
    });
    insert({ tier: "owner", alias: "private-owner-alias-771", model: "alpha", totalMs: 250 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });
    const breakdown = summary.last7DaysGuestBreakdown;
    const serialized = JSON.stringify(breakdown);

    // No identifying values anywhere in the serialized breakdown.
    expect(serialized).not.toContain("private-guest-alias-771");
    expect(serialized).not.toContain("private-owner-alias-771");
    expect(serialized).not.toMatch(/"alias"|"keyHash"|"key_hash"|"principal"|"principalId"|"ipAddress"|"ip"|"prompt"|"response"|"content"|"toolCall"|"tool_calls"/i);

    // The key set is exactly the aggregate shape — nothing else can appear, present or future.
    const collectKeys = (value: unknown, into: Set<string>): void => {
      if (Array.isArray(value)) {
        for (const item of value) collectKeys(item, into);
      } else if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          into.add(key);
          collectKeys(child, into);
        }
      }
    };
    const keys = new Set<string>();
    collectKeys(breakdown, keys);
    expect([...keys].sort()).toEqual([
      "byModel",
      "byOutcome",
      "completionTokens",
      "errorClass",
      "medianQueueWaitMs",
      "medianTotalMs",
      "model",
      "outcome",
      "p95QueueWaitMs",
      "p95TotalMs",
      "promptTokens",
      "requests",
      "totalTokens",
    ]);
    for (const entry of breakdown.byModel) {
      expect(Object.keys(entry).sort()).toEqual([
        "completionTokens", "medianQueueWaitMs", "medianTotalMs", "model", "p95QueueWaitMs",
        "p95TotalMs", "promptTokens", "requests", "totalTokens",
      ]);
    }
    for (const entry of breakdown.byOutcome) {
      expect(Object.keys(entry).sort()).toEqual(["errorClass", "outcome", "requests"]);
    }
  });

  // INFER-772: content-blind performance aggregates.
  it("returns null performance rates on an empty DB", () => {
    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });
    const empty = {
      okCount: 0,
      errorCount: 0,
      okRatePct: null,
      decodeTokPerSecMedian: null,
      decodeTokPerSecMean: null,
      prefixCacheHitRatePct: null,
    };
    expect(summary.last24HoursPerformance).toEqual(empty);
    expect(summary.last7DaysPerformance).toEqual(empty);
  });

  it("computes ok/error counts and okRatePct over admitted rows, split by window", () => {
    insert({ outcome: "ok" });
    insert({ outcome: "ok" });
    insert({ outcome: "ok" });
    insert({ outcome: "error", status: 500 });
    insert({ outcome: "busy", status: 503 });
    // Outside 24h but inside 7d; non-admitted rows must not count anywhere.
    insert({ outcome: "ok", ts: NOW - 2 * DAY_MS });
    insert({ outcome: "error", status: 503, admission: "busy" });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last24HoursPerformance.okCount).toBe(3);
    expect(summary.last24HoursPerformance.errorCount).toBe(2);
    expect(summary.last24HoursPerformance.okRatePct).toBe(60.0);
    expect(summary.last7DaysPerformance.okCount).toBe(4);
    expect(summary.last7DaysPerformance.errorCount).toBe(2);
    expect(summary.last7DaysPerformance.okRatePct).toBe(66.7);
  });

  it("computes decode tok/s median and mean, preferring decode phase and falling back to completion/total", () => {
    // 24h rates: 10 (decode), 20 (fallback: decode_tokens 0), 30 (fallback: decode_ms 0), 40 (decode).
    insert({ decodeTokens: 10, decodeMs: 1_000, completionTokens: 999, totalMs: 1_000 });
    insert({ decodeTokens: 0, decodeMs: 1_000, completionTokens: 20, totalMs: 1_000 });
    insert({ decodeTokens: 30, decodeMs: 0, completionTokens: 30, totalMs: 1_000 });
    insert({ decodeTokens: 40, decodeMs: 1_000, completionTokens: 1, totalMs: 1_000 });
    // Invalid samples: negative/zero durations and non-positive token counts.
    insert({ decodeTokens: 100, decodeMs: -5, completionTokens: 100, totalMs: 0 });
    insert({ decodeTokens: null, decodeMs: null, completionTokens: 0, totalMs: 1_000 });
    insert({ decodeTokens: -1, decodeMs: 1_000, completionTokens: -5, totalMs: 1_000 });
    // 7d-only sample: 100 tok/s.
    insert({ ts: NOW - 2 * DAY_MS, decodeTokens: 100, decodeMs: 1_000 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last24HoursPerformance.decodeTokPerSecMedian).toBe(25.0);
    expect(summary.last24HoursPerformance.decodeTokPerSecMean).toBe(25.0);
    expect(summary.last7DaysPerformance.decodeTokPerSecMedian).toBe(30.0);
    expect(summary.last7DaysPerformance.decodeTokPerSecMean).toBe(40.0);
  });

  it("derives prefixCacheHitRatePct from prompt_tokens vs prefill_tokens, ignoring unobserved rows", () => {
    insert({ promptTokens: 100, prefillTokens: 25 }); // cached 75
    insert({ promptTokens: 100, prefillTokens: 100 }); // cached 0
    insert({ promptTokens: 50, prefillTokens: null }); // unobserved
    insert({ promptTokens: 0, prefillTokens: 0 }); // prompt_tokens must be > 0
    insert({ promptTokens: 100, prefillTokens: 150 }); // prefill > prompt: invalid
    insert({ promptTokens: 100, prefillTokens: -1 }); // negative prefill: invalid
    insert({ ts: NOW - 2 * DAY_MS, promptTokens: 100, prefillTokens: 0 }); // 7d-only, cached 100

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last24HoursPerformance.prefixCacheHitRatePct).toBe(37.5);
    expect(summary.last7DaysPerformance.prefixCacheHitRatePct).toBe(58.3);
  });

  it("returns null prefixCacheHitRatePct when prefill_tokens is never recorded", () => {
    insert({ promptTokens: 100, prefillTokens: null });
    insert({ promptTokens: 200, prefillTokens: null, completionTokens: 10 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last24HoursPerformance.prefixCacheHitRatePct).toBeNull();
    expect(summary.last7DaysPerformance.prefixCacheHitRatePct).toBeNull();
  });

  it("prefers a cached_prompt_tokens column when present, falling back to prefill per row", () => {
    db.exec("ALTER TABLE request_log ADD COLUMN cached_prompt_tokens INTEGER");
    const insertCached = (promptTokens: number, cached: number | null, prefillTokens: number | null) => {
      db.prepare(`
        INSERT INTO request_log
          (id, ts, alias, tier, model, node, route, status, outcome,
           prompt_tokens, prefill_tokens, cached_prompt_tokens, total_ms, admission)
        VALUES
          (@id, @ts, 'owner', 'owner', 'mellum', 'm5', '/v1/chat/completions', 200, 'ok',
           @promptTokens, @prefillTokens, @cached, 1_000, 'admitted')
      `).run({
        id: `c-${Math.random().toString(36).slice(2)}`, ts: NOW,
        promptTokens, prefillTokens, cached,
      });
    };
    insertCached(100, 80, null);
    insertCached(100, 20, null);
    insertCached(100, null, 50); // no cached value: prefill derivation gives cached 50

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });

    expect(summary.last24HoursPerformance.prefixCacheHitRatePct).toBe(50.0);
  });

  it("never fails on a legacy request_log without decode/prefill/cached columns", () => {
    const legacy = new Database(":memory:");
    try {
      legacy.exec(`
        CREATE TABLE request_log (
          id TEXT PRIMARY KEY, ts INTEGER NOT NULL, alias TEXT, tier TEXT, key_hash TEXT,
          model TEXT NOT NULL, node TEXT NOT NULL DEFAULT 'm5', route TEXT NOT NULL,
          status INTEGER NOT NULL, outcome TEXT NOT NULL, error_class TEXT,
          prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER,
          queue_wait_ms INTEGER, ttft_ms INTEGER, total_ms INTEGER NOT NULL, admission TEXT
        )
      `);
      legacy.prepare(`
        INSERT INTO request_log
          (id, ts, alias, tier, model, node, route, status, outcome, prompt_tokens,
           completion_tokens, total_ms, admission)
        VALUES ('legacy-1', @ts, 'private-legacy', 'owner', 'mellum', 'm5',
                '/v1/chat/completions', 200, 'ok', 100, 10, 1_000, 'admitted')
      `).run({ ts: NOW });

      const summary = queryM5UsageSummary(legacy, { now: NOW, days: 7 });

      expect(summary.last24HoursPerformance).toEqual({
        okCount: 1,
        errorCount: 0,
        okRatePct: 100.0,
        decodeTokPerSecMedian: 10.0,
        decodeTokPerSecMean: 10.0,
        prefixCacheHitRatePct: null,
      });
    } finally {
      legacy.close();
    }
  });

  it("keeps performance aggregates strictly content-blind: closed key set, no identity or content", () => {
    insert({
      alias: "private-performance-alias", promptTokens: 100, prefillTokens: 25,
      decodeTokens: 10, decodeMs: 1_000, completionTokens: 10, totalMs: 1_000,
    });
    insert({ alias: "private-performance-alias", outcome: "error", status: 500 });

    const summary = queryM5UsageSummary(db, { now: NOW, days: 7 });
    const serialized = JSON.stringify([summary.last24HoursPerformance, summary.last7DaysPerformance]);

    expect(serialized).not.toContain("private-performance-alias");
    expect(serialized).not.toMatch(/"alias"|"keyHash"|"key_hash"|"principal"|"principalId"|"ipAddress"|"ip"|"prompt"|"response"|"content"|"toolCall"|"tool_calls"/i);
    for (const perf of [summary.last24HoursPerformance, summary.last7DaysPerformance]) {
      expect(Object.keys(perf).sort()).toEqual([
        "decodeTokPerSecMean",
        "decodeTokPerSecMedian",
        "errorCount",
        "okCount",
        "okRatePct",
        "prefixCacheHitRatePct",
      ]);
    }
  });

  // INFER-778: content-blind last24HoursFriction breakdown.
  it("classifies byTier friction separately for owner and guest, with the 2000ms queue threshold and p95", () => {
    const owner = (over: Parameters<typeof insert>[0]) => insert({ tier: "owner", alias: "private-owner", ...over });
    const guest = (over: Parameters<typeof insert>[0]) => insert({ tier: "guest", alias: "private-guest", ...over });

    // Owner ok: null and <2000ms are smooth; >=2000ms is queued.
    owner({ queueWaitMs: null });
    owner({ queueWaitMs: 1_999 });
    owner({ queueWaitMs: 2_000 });
    owner({ queueWaitMs: 5_000 });
    // Owner contention: busy, memory_refused, model_hold, and a busy backend (503/server_busy)
    // recorded as upstream_unavailable — backpressure, not an upstream failure.
    owner({ outcome: "busy", status: 503, errorClass: "server_busy" });
    owner({ outcome: "memory_refused", status: 503, errorClass: "m5_memory_busy" });
    owner({ outcome: "model_hold", status: 503, errorClass: "model_hold" });
    owner({ outcome: "upstream_unavailable", status: 503, errorClass: "server_busy" });
    // Owner rate limiting: 429 and credits_exhausted (402 quota exhaustion).
    owner({ outcome: "rate_limited", status: 429, errorClass: "rate_limit_exceeded" });
    owner({ outcome: "credits_exhausted", status: 402, errorClass: "credits_exhausted" });
    // Owner upstream/timeout: upstream_timeout, upstream_unavailable, and a bare 5xx.
    owner({ outcome: "error", status: 504, errorClass: "upstream_timeout" });
    owner({ outcome: "upstream_unavailable", status: 502, errorClass: "upstream_unavailable" });
    owner({ outcome: "error", status: 500, errorClass: "internal_error" });
    // Owner client errors: bad_request and a 4xx model_not_found.
    owner({ outcome: "bad_request", status: 400, errorClass: "invalid_request_error" });
    owner({ outcome: "error", status: 404, errorClass: "model_not_found" });
    // Pre-admission busy rejection on a compute route MUST be captured in rejectedBusy;
    // non-compute routes and rows before the bucket-aligned window are excluded.
    owner({ outcome: "busy", status: 503, errorClass: "server_busy", admission: "busy" });
    owner({ route: "/ops/summary", outcome: "error", status: 500, errorClass: "internal_error" });
    owner({ ts: NOW - DAY_MS });
    // Other tiers never enter byTier.
    insert({ tier: null, alias: "legacy-caller" });

    guest({ queueWaitMs: 100 });
    guest({ queueWaitMs: 3_000 });
    guest({ outcome: "busy", status: 503, errorClass: "server_busy" });
    guest({ outcome: "rate_limited", status: 429, errorClass: "rate_limit_exceeded" });
    guest({ outcome: "error", status: 502, errorClass: "upstream_error" });
    guest({ outcome: "bad_request", status: 400, errorClass: "invalid_request_error" });

    const summary = queryM5UsageSummary(db, { now: NOW });

    expect(summary.last24HoursFriction.byTier).toEqual({
      // Owner queue waits [1999, 2000, 5000]: p95 interpolates 90% from 2000 to 5000.
      owner: {
        smoothOk: 2, queuedOk: 2, rejectedBusy: 5, rateLimited: 2,
        timedOutOrUpstream: 3, clientError: 2, p95QueueWaitMs: 4_700,
      },
      // Guest queue waits [100, 3000]: p95 interpolates 95% from 100 to 3000.
      guest: {
        smoothOk: 1, queuedOk: 1, rejectedBusy: 1, rateLimited: 1,
        timedOutOrUpstream: 1, clientError: 1, p95QueueWaitMs: 2_855,
      },
    });
  });

  it("returns null p95QueueWaitMs when a tier has no finite non-negative queue wait", () => {
    insert({ tier: "owner", queueWaitMs: null });
    insert({ tier: "owner", queueWaitMs: -5 }); // negative: smooth (<2000) but excluded from p95

    const summary = queryM5UsageSummary(db, { now: NOW });

    expect(summary.last24HoursFriction.byTier.owner).toEqual({
      smoothOk: 2, queuedOk: 0, rejectedBusy: 0, rateLimited: 0,
      timedOutOrUpstream: 0, clientError: 0, p95QueueWaitMs: null,
    });
    expect(summary.last24HoursFriction.byTier.guest.p95QueueWaitMs).toBeNull();
  });

  it("returns 24 zero-filled hourly buckets on an empty DB, oldest to newest", () => {
    const summary = queryM5UsageSummary(db, { now: NOW });

    expect(summary.last24HoursFriction.hourly).toHaveLength(24);
    expect(summary.last24HoursFriction.hourly[0]?.hourUtc).toBe("2026-08-16T13:00:00Z");
    expect(summary.last24HoursFriction.hourly[23]?.hourUtc).toBe("2026-08-17T12:00:00Z");
    for (const bucket of summary.last24HoursFriction.hourly) {
      expect(bucket.owner).toEqual({ smoothOk: 0, queuedOk: 0, pain: 0 });
      expect(bucket.guest).toEqual({ smoothOk: 0, queuedOk: 0, pain: 0 });
      expect(bucket.modelSwitches).toBe(0);
    }
  });

  it("aligns hourly buckets to UTC hours, sums pain per tier, and counts model switches", () => {
    const HOUR = 60 * 60 * 1000;
    insert({ ts: NOW - 23 * HOUR, tier: "owner", model: "alpha" });
    insert({ ts: NOW - 23 * HOUR + 30 * 60 * 1000, tier: "owner", model: "alpha" }); // same model: no switch
    insert({ ts: NOW - 22 * HOUR, tier: "guest", model: "beta" }); // alpha -> beta
    insert({ ts: NOW - 22 * HOUR + 10 * 60 * 1000, tier: "guest", model: "beta", outcome: "busy", status: 503, errorClass: "server_busy" });
    insert({ ts: NOW - 12 * HOUR, tier: "owner", model: "gamma", outcome: "rate_limited", status: 429, errorClass: "rate_limit_exceeded" }); // beta -> gamma
    insert({ ts: NOW - 12 * HOUR + 5 * 60 * 1000, tier: "owner", model: "gamma", outcome: "bad_request", status: 400, errorClass: "invalid_request_error" }); // clientError: not pain
    insert({ ts: NOW - HOUR, tier: "owner", model: "gamma", outcome: "error", status: 504, errorClass: "upstream_timeout" });
    insert({ ts: NOW, tier: "guest", model: "delta" }); // gamma -> delta
    // Outside the bucket-aligned window: must not enter any bucket or the switch sequence.
    insert({ ts: NOW - DAY_MS, tier: "owner", model: "zeta" });
    insert({ ts: NOW - 23 * HOUR - 1, tier: "owner", model: "zeta" });

    const summary = queryM5UsageSummary(db, { now: NOW });
    const { hourly } = summary.last24HoursFriction;

    expect(hourly).toHaveLength(24);
    for (let i = 1; i < hourly.length; i += 1) {
      expect(Date.parse(hourly[i]!.hourUtc) - Date.parse(hourly[i - 1]!.hourUtc)).toBe(HOUR);
    }
    expect(hourly[0]).toEqual({
      hourUtc: "2026-08-16T13:00:00Z",
      owner: { smoothOk: 2, queuedOk: 0, pain: 0 },
      guest: { smoothOk: 0, queuedOk: 0, pain: 0 },
      modelSwitches: 0,
    });
    expect(hourly[1]).toEqual({
      hourUtc: "2026-08-16T14:00:00Z",
      owner: { smoothOk: 0, queuedOk: 0, pain: 0 },
      guest: { smoothOk: 1, queuedOk: 0, pain: 1 },
      modelSwitches: 1,
    });
    expect(hourly[11]).toEqual({
      hourUtc: "2026-08-17T00:00:00Z",
      owner: { smoothOk: 0, queuedOk: 0, pain: 1 },
      guest: { smoothOk: 0, queuedOk: 0, pain: 0 },
      modelSwitches: 1,
    });
    expect(hourly[22]?.owner).toEqual({ smoothOk: 0, queuedOk: 0, pain: 1 });
    expect(hourly[23]).toEqual({
      hourUtc: "2026-08-17T12:00:00Z",
      owner: { smoothOk: 0, queuedOk: 0, pain: 0 },
      guest: { smoothOk: 1, queuedOk: 0, pain: 0 },
      modelSwitches: 1,
    });
    expect(hourly.reduce((sum, bucket) => sum + bucket.modelSwitches, 0)).toBe(3);

    // Hourly pain/smooth/queued sums reconcile with byTier for both tiers.
    for (const tier of ["owner", "guest"] as const) {
      const summed = hourly.reduce(
        (acc, bucket) => ({
          smoothOk: acc.smoothOk + bucket[tier].smoothOk,
          queuedOk: acc.queuedOk + bucket[tier].queuedOk,
          pain: acc.pain + bucket[tier].pain,
        }),
        { smoothOk: 0, queuedOk: 0, pain: 0 },
      );
      const byTier = summary.last24HoursFriction.byTier[tier];
      expect(summed.smoothOk).toBe(byTier.smoothOk);
      expect(summed.queuedOk).toBe(byTier.queuedOk);
      expect(summed.pain).toBe(byTier.rejectedBusy + byTier.rateLimited + byTier.timedOutOrUpstream);
    }
  });

  it("ignores null models in the model-switch sequence", () => {
    const nullable = new Database(":memory:");
    try {
      nullable.exec(`
        CREATE TABLE request_log (
          id TEXT PRIMARY KEY, ts INTEGER NOT NULL, alias TEXT, tier TEXT, key_hash TEXT,
          model TEXT, node TEXT NOT NULL DEFAULT 'm5', route TEXT NOT NULL,
          status INTEGER NOT NULL, outcome TEXT NOT NULL, error_class TEXT,
          prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER,
          queue_wait_ms INTEGER, total_ms INTEGER NOT NULL, admission TEXT
        )
      `);
      const add = (ts: number, model: string | null) => nullable.prepare(`
        INSERT INTO request_log
          (id, ts, alias, tier, model, node, route, status, outcome, total_ms, admission)
        VALUES (@id, @ts, 'private-null-model', 'owner', @model, 'm5', '/v1/chat/completions', 200, 'ok', 1_000, 'admitted')
      `).run({ id: `n-${Math.random().toString(36).slice(2)}`, ts, model });
      const HOUR = 60 * 60 * 1000;
      add(NOW - 5 * HOUR, "alpha");
      add(NOW - 4 * HOUR, null); // excluded by the compute filter; must not reset the previous model
      add(NOW - 3 * HOUR, "beta"); // alpha -> beta: one switch
      add(NOW - 2 * HOUR, "beta"); // same model: no switch
      add(NOW - HOUR, null);
      add(NOW, "alpha"); // beta -> alpha: one switch

      const summary = queryM5UsageSummary(nullable, { now: NOW });

      expect(summary.last24HoursFriction.hourly.reduce((sum, bucket) => sum + bucket.modelSwitches, 0)).toBe(2);
    } finally {
      nullable.close();
    }
  });

  it("keeps last24HoursFriction strictly content-blind: closed key set, no identity or content", () => {
    insert({
      tier: "guest", alias: "private-friction-alias-778", model: "alpha",
      outcome: "error", status: 504, errorClass: "upstream_timeout", queueWaitMs: 25,
    });
    insert({ tier: "owner", alias: "private-friction-owner-778", model: "alpha" });

    const summary = queryM5UsageSummary(db, { now: NOW });
    const friction = summary.last24HoursFriction;
    const serialized = JSON.stringify(friction);

    expect(serialized).not.toContain("private-friction-alias-778");
    expect(serialized).not.toContain("private-friction-owner-778");
    expect(serialized).not.toMatch(/"alias"|"keyHash"|"key_hash"|"principal"|"principalId"|"ipAddress"|"ip"|"prompt"|"response"|"content"|"toolCall"|"tool_calls"/i);

    const collectKeys = (value: unknown, into: Set<string>): void => {
      if (Array.isArray(value)) {
        for (const item of value) collectKeys(item, into);
      } else if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          into.add(key);
          collectKeys(child, into);
        }
      }
    };
    const keys = new Set<string>();
    collectKeys(friction, keys);
    expect([...keys].sort()).toEqual([
      "byTier", "clientError", "guest", "hourUtc", "hourly", "modelSwitches", "owner",
      "p95QueueWaitMs", "pain", "queuedOk", "rateLimited", "rejectedBusy", "smoothOk",
      "timedOutOrUpstream",
    ]);
    for (const tier of [friction.byTier.owner, friction.byTier.guest]) {
      expect(Object.keys(tier).sort()).toEqual([
        "clientError", "p95QueueWaitMs", "queuedOk", "rateLimited", "rejectedBusy",
        "smoothOk", "timedOutOrUpstream",
      ]);
    }
    for (const bucket of friction.hourly) {
      expect(Object.keys(bucket).sort()).toEqual(["guest", "hourUtc", "modelSwitches", "owner"]);
      expect(Object.keys(bucket.owner).sort()).toEqual(["pain", "queuedOk", "smoothOk"]);
      expect(Object.keys(bucket.guest).sort()).toEqual(["pain", "queuedOk", "smoothOk"]);
    }
  });

  it("captures pre-admission busy/rate-limit rejections in friction without counting them as modelSwitches", () => {
    const HOUR = 60 * 60 * 1000;
    insert({ ts: NOW - 2 * HOUR, tier: "owner", model: "alpha", admission: "admitted", outcome: "ok" });
    insert({ ts: NOW - HOUR, tier: "guest", model: "beta", admission: "rejected", status: 503, outcome: "busy", errorClass: "server_busy" });
    insert({ ts: NOW - HOUR + 1_000, tier: "guest", model: "gamma", admission: "n/a", status: 429, outcome: "rate_limited", errorClass: "rate_limited" });
    insert({ ts: NOW, tier: "owner", model: "alpha", admission: "admitted", outcome: "ok" });

    const friction = queryM5UsageSummary(db, { now: NOW }).last24HoursFriction;

    expect(friction.byTier.owner.smoothOk).toBe(2);
    expect(friction.byTier.guest.rejectedBusy).toBe(1);
    expect(friction.byTier.guest.rateLimited).toBe(1);
    expect(friction.hourly.reduce((sum, b) => sum + b.guest.pain, 0)).toBe(2);
    // Pre-admission rejected rows for beta/gamma must NOT trigger modelSwitches between alpha -> alpha.
    expect(friction.hourly.reduce((sum, b) => sum + b.modelSwitches, 0)).toBe(0);
  });

  // INFER-780: owner-only last24HoursByClient + content-blind liveActivity.
  it("aggregates last24HoursByClient for owner rows only, capped at top 10 + other, reconciling with owner totals", () => {
    db.exec("ALTER TABLE request_log ADD COLUMN client TEXT");
    const addClientRow = (over: {
      tier?: string | null;
      client?: string | null;
      ts?: number;
      totalTokens?: number | null;
      promptTokens?: number | null;
      completionTokens?: number | null;
      totalMs?: number;
      admission?: string;
      route?: string;
      alias?: string;
    }) => {
      db.prepare(`
        INSERT INTO request_log
          (id, ts, alias, tier, model, node, route, status, outcome,
           prompt_tokens, completion_tokens, total_tokens, total_ms, admission, client)
        VALUES
          (@id, @ts, @alias, @tier, 'qwen4-35b-a3b', 'm5', @route, 200, 'ok',
           @promptTokens, @completionTokens, @totalTokens, @totalMs, @admission, @client)
      `).run({
        id: `c-${Math.random().toString(36).slice(2)}`,
        ts: over.ts ?? NOW,
        alias: over.alias ?? "private-owner-alias",
        tier: over.tier === undefined ? "owner" : over.tier,
        route: over.route ?? "/v1/chat/completions",
        promptTokens: over.promptTokens ?? null,
        completionTokens: over.completionTokens ?? null,
        totalTokens: over.totalTokens ?? null,
        totalMs: over.totalMs ?? 1_000,
        admission: over.admission ?? "admitted",
        client: over.client ?? null,
      });
    };

    // 12 distinct owner projects: proj-01 (12 reqs) down to proj-12 (1 req).
    for (let idx = 1; idx <= 12; idx += 1) {
      const name = `proj-${String(idx).padStart(2, "0")}`;
      const count = 13 - idx;
      for (let n = 0; n < count; n += 1) {
        addClientRow({
          client: name,
          totalTokens: idx === 1 ? null : 100,
          promptTokens: idx === 1 ? 60 : null,
          completionTokens: idx === 1 ? 40 : null,
          totalMs: 500,
        });
      }
    }
    // Unattributed owner row, literal "other", and invalid client label all fold into one "other" bucket.
    addClientRow({ client: null, totalTokens: 50, totalMs: 200 });
    addClientRow({ client: "other", totalTokens: 30, totalMs: -10 }); // non-positive total_ms -> 0 activeMs
    addClientRow({ client: "invalid space label!", totalTokens: 20, totalMs: 100 });
    // Distractors that MUST be excluded: guest row (even if DB had a client value!), null tier, >24h old, non-admitted.
    addClientRow({ tier: "guest", alias: "private-guest-alias", client: "guest-secret-project", totalTokens: 9_999, totalMs: 9_999 });
    addClientRow({ tier: null, alias: "legacy-alias", client: "legacy-project", totalTokens: 8_888, totalMs: 8_888 });
    addClientRow({ ts: NOW - 2 * DAY_MS, client: "stale-project", totalTokens: 7_777, totalMs: 7_777 });
    addClientRow({ admission: "busy", client: "rejected-project", totalTokens: 6_666, totalMs: 6_666 });

    const summary = queryM5UsageSummary(db, { now: NOW });
    const byClient = summary.last24HoursByClient;

    // Top 10 named + 1 trailing "other" bucket = 11 entries.
    expect(byClient).toHaveLength(11);
    expect(byClient.slice(0, 10).map((c) => c.client)).toEqual([
      "proj-01", "proj-02", "proj-03", "proj-04", "proj-05",
      "proj-06", "proj-07", "proj-08", "proj-09", "proj-10",
    ]);
    // proj-01 fell back to prompt_tokens (60) + completion_tokens (40) = 100 per req * 12 = 1200.
    expect(byClient[0]).toEqual({ client: "proj-01", requests: 12, totalTokens: 1_200, activeMs: 6_000 });
    // "other" merges proj-11 (2 reqs, 200 tok, 1000ms) + proj-12 (1 req, 100 tok, 500ms) + null + literal "other" + invalid.
    expect(byClient[10]).toEqual({ client: "other", requests: 6, totalTokens: 400, activeMs: 1_800 });

    // Reconciles with last24HoursByTier.owner.
    expect(byClient.reduce((sum, c) => sum + c.requests, 0)).toBe(summary.last24HoursByTier.owner.requests);
    expect(byClient.reduce((sum, c) => sum + c.activeMs, 0)).toBe(summary.last24HoursByTier.owner.requestTimeMs);

    // Strictly content-blind: no guest labels, aliases, or banned keys.
    const serialized = JSON.stringify(byClient);
    expect(serialized).not.toContain("guest-secret-project");
    expect(serialized).not.toContain("legacy-project");
    expect(serialized).not.toContain("private-owner-alias");
    expect(serialized).not.toContain("private-guest-alias");
    for (const entry of byClient) {
      expect(Object.keys(entry).sort()).toEqual(["activeMs", "client", "requests", "totalTokens"]);
    }
  });

  it("handles legacy request_log schemas without a client column cleanly in last24HoursByClient", () => {
    // beforeEach creates request_log WITHOUT a client column.
    expect(queryM5UsageSummary(db, { now: NOW }).last24HoursByClient).toEqual([]);
    insert({ tier: "owner", totalTokens: 120, totalMs: 750 });
    insert({ tier: "guest", totalTokens: 500, totalMs: 900 });

    const summary = queryM5UsageSummary(db, { now: NOW });
    expect(summary.last24HoursByClient).toEqual([
      { client: "other", requests: 1, totalTokens: 120, activeMs: 750 },
    ]);
  });

  it("exposes owner liveActivity across main and linked lanes while keeping guests strictly client-blind", async () => {
    let clock = NOW;
    const main = new AdmissionController({
      maxInflight: 2,
      ownerQueueMaxMs: 5_000,
      retryAfterAtCapSeconds: 5,
      now: () => clock,
    });
    const residentLane = new AdmissionController({
      maxInflight: 1,
      ownerQueueMaxMs: 5_000,
      retryAfterAtCapSeconds: 5,
      maintenanceSource: main,
      laneName: "resident",
      now: () => clock,
    });

    // Owner request active on main GPU controller.
    const relOwner = await main.acquire({
      lane: "owner",
      requestedModel: "qwen4-35b-a3b",
      keyMaxParallel: 2,
      keyInflight: 0,
      keyId: "private-owner-key",
      route: "chat",
      client: "gille-inference",
    });
    clock += 1_000;
    // Guest async image job scheduled via owner lane with activityLane: "guest" — MUST stay guest + client: null.
    const relGuestImage = await main.acquire({
      lane: "owner",
      activityLane: "guest",
      requestedModel: "image-balanced",
      keyMaxParallel: 2,
      keyInflight: 0,
      keyId: "image-worker",
      displayKey: "private-guest-alias",
      route: "image",
      client: "spoofed-guest-label",
    });
    clock += 500;
    // Owner request active on linked resident lane with an untrusted model name.
    const relLinked = await residentLane.acquire({
      lane: "owner",
      requestedModel: "untrusted-secret-model",
      keyMaxParallel: 2,
      keyInflight: 0,
      keyId: "private-owner-key-2",
      route: "ask",
      client: "munin-memory",
    });
    clock += 500;
    // Owner request waiting in main queue (both slots full).
    const waitingPromise = main.acquire({
      lane: "owner",
      requestedModel: "qwen4-35b-a3b",
      keyMaxParallel: 2,
      keyInflight: 1,
      keyId: "private-owner-key",
      route: "delegate",
      client: "mariefred-lidar",
    });
    clock += 250;

    const trusted = (model: string) => model === "qwen4-35b-a3b" || model === "image-balanced";
    const live = main.liveActivity(trusted);
    const summary = queryM5UsageSummary(db, { now: clock, activeRequests: 3, liveActivity: live });

    expect(summary.liveActivity).toEqual({
      active: [
        { tier: "owner", client: "gille-inference", model: "qwen4-35b-a3b", route: "chat", elapsedMs: 2_250 },
        { tier: "guest", client: null, model: "image-balanced", route: "image", elapsedMs: 1_250 },
        { tier: "owner", client: "munin-memory", model: "unknown", route: "ask", elapsedMs: 750 },
      ],
      waiting: [
        { tier: "owner", client: "mariefred-lidar", model: "qwen4-35b-a3b", route: "delegate", waitMs: 250 },
      ],
    });
    const serialized = JSON.stringify(summary.liveActivity);
    expect(serialized).not.toContain("private-owner-key");
    expect(serialized).not.toContain("private-guest-alias");
    expect(serialized).not.toContain("spoofed-guest-label");
    expect(serialized).not.toContain("untrusted-secret-model");

    // Defense-in-depth: even a manually constructed guest item with a client string is scrubbed to null.
    const scrubbed = queryM5UsageSummary(db, {
      now: clock,
      liveActivity: {
        active: [{ tier: "guest", client: "leak-attempt", model: "mellum", route: "chat", elapsedMs: 100 }],
        waiting: [{ tier: "guest", client: "leak-attempt-2", model: "mellum", route: "chat", waitMs: 50 }],
      },
    }).liveActivity;
    expect(scrubbed.active[0]?.client).toBeNull();
    expect(scrubbed.waiting[0]?.client).toBeNull();

    relOwner();
    const relWaiting = await waitingPromise;
    relWaiting();
    relGuestImage();
    relLinked();
  });
});
