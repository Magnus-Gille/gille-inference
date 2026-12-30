import type Database from "better-sqlite3";

import type {
  LiveActivityActiveItem,
  LiveActivityWaitingItem,
  M5LiveActivity,
} from "./admission.js";
import {
  COMPUTE_REQUEST_FILTER_EPOCH,
  COMPUTE_REQUEST_FILTER_SQL,
  M5_COMPUTE_ROUTES,
} from "./compute-request-filter.js";

export type { LiveActivityActiveItem, LiveActivityWaitingItem, M5LiveActivity };

const DAY_MS = 24 * 60 * 60 * 1000;

/** @deprecated Use the shared M5_COMPUTE_ROUTES source of truth. */
export const M5_INFERENCE_ROUTES = M5_COMPUTE_ROUTES;

export interface UsageWindow {
  requests: number;
  /** Sum of request wall-clock time. This is not claimed as GPU occupancy. */
  requestTimeMs: number;
}

export interface DailyM5Usage extends UsageWindow {
  /** UTC calendar date, YYYY-MM-DD. */
  date: string;
}

export interface M5UsageByTier {
  owner: UsageWindow;
  guest: UsageWindow;
  /** Legacy or otherwise unclassified admitted compute calls. */
  other: UsageWindow;
}

/** Content-blind workload-surface split: direct inference (directApi + mcp) vs delegation (delegate + harness). */
export interface M5UsageBySurface {
  /** Direct HTTP API inference (/v1/chat/completions, audio, images) not tagged as harness. */
  directApi: UsageWindow;
  /** Direct MCP inference (/mcp/ask, including m5 CLI ask). */
  mcp: UsageWindow;
  /** Gateway-orchestrated delegation (/delegate). */
  delegate: UsageWindow;
  /** Delegated harness runs (code_loop, evals runner, OpenCode, pi, Mistral Vibe, Qwen Code). */
  harness: UsageWindow;
}

/** One guest-only, content-blind per-model aggregate for the trailing 7-day window (INFER-771). */
export interface GuestModelBreakdown {
  model: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Linear-interpolation percentile over positive (`total_ms > 0`) values; null when none are recorded. */
  medianTotalMs: number | null;
  p95TotalMs: number | null;
  /** Linear-interpolation percentile over non-negative (`queue_wait_ms >= 0`) values; null when none are recorded. */
  medianQueueWaitMs: number | null;
  p95QueueWaitMs: number | null;
}

/** One guest-only outcome/error-class aggregate for the trailing 7-day window (INFER-771). */
export interface GuestOutcomeBreakdown {
  outcome: string;
  /** `error_class` as recorded, or null when the row carried none. */
  errorClass: string | null;
  requests: number;
}

/**
 * Guest-only telemetry breakdown (INFER-771). Strictly content-blind: only model, outcome,
 * error class, token counts, and latency aggregates leave this shape — never prompts, responses,
 * tool calls, key aliases, principal IDs, IP addresses, or any user-identifying label.
 */
export interface GuestBreakdown {
  byModel: GuestModelBreakdown[];
  byOutcome: GuestOutcomeBreakdown[];
}

/**
 * Content-blind performance aggregates over admitted M5 compute rows (INFER-772).
 * Only outcome counts, decode throughput, and prefix-cache observations leave this shape —
 * never aliases, keys, principals, IPs, prompts, responses, or any user-identifying label.
 * Every rate is `null` when its underlying observation is absent, never fabricated.
 */
export interface M5PerformanceSummary {
  /** Rows with `outcome === 'ok'`. */
  okCount: number;
  /** All other admitted rows (`total - okCount`); any non-`ok` outcome counts here. */
  errorCount: number;
  /** `okCount / (okCount + errorCount) * 100`, rounded to 1 decimal; `null` when total is 0. */
  okRatePct: number | null;
  /** Median decode tokens/sec, rounded to 1 decimal; `null` when no valid sample exists. */
  decodeTokPerSecMedian: number | null;
  /** Mean decode tokens/sec, rounded to 1 decimal; `null` when no valid sample exists. */
  decodeTokPerSecMean: number | null;
  /**
   * Aggregate prefix-cache hit rate, `sum(cached) / sum(prompt_tokens) * 100`, rounded to
   * 1 decimal; `null` when no row carries a cache/prefill observation. Cached tokens come
   * from a `cached_prompt_tokens`/`cached_tokens` column when present, otherwise from
   * `prompt_tokens - prefill_tokens` on rows that actually recorded `prefill_tokens`.
   */
  prefixCacheHitRatePct: number | null;
}

/** One tier's friction counts over the trailing 24-hour window (INFER-778). */
export interface M5FrictionTierSummary {
  /** `outcome === 'ok'` with `queue_wait_ms` null or below 2000 ms. */
  smoothOk: number;
  /** `outcome === 'ok'` with `queue_wait_ms >= 2000` ms. */
  queuedOk: number;
  /** Contention refusals recorded on admitted rows: `busy` / `memory_refused` / `model_hold` outcomes or busy/memory/admission-rejection error classes. */
  rejectedBusy: number;
  /** 429 / `rate_limited`, including `credits_exhausted` (402 quota exhaustion, a quota refusal rather than a client error). */
  rateLimited: number;
  /** Timeout / upstream failures and 5xx server errors. */
  timedOutOrUpstream: number;
  /** 400 / `bad_request` and other 4xx client errors, distinct from contention. */
  clientError: number;
  /** p95 of finite `queue_wait_ms >= 0`, rounded to integer ms; `null` when no such value was recorded. */
  p95QueueWaitMs: number | null;
}

/** One tier's friction counts inside a single hourly bucket (INFER-778). */
export interface M5FrictionHourlyTier {
  smoothOk: number;
  queuedOk: number;
  /** `rejectedBusy + rateLimited + timedOutOrUpstream` for this tier and bucket. */
  pain: number;
}

/** One fixed one-hour bucket of the trailing 24-hour friction window (INFER-778). */
export interface M5FrictionHourlyBucket {
  /** UTC hour start, ISO 8601 without fractional seconds, e.g. `2026-12-30T16:00:00Z`. */
  hourUtc: string;
  owner: M5FrictionHourlyTier;
  guest: M5FrictionHourlyTier;
  /** Consecutive admitted requests in the trailing-24h sequence whose non-null `model` changed from the previous non-null `model`, attributed to the switching request's bucket. */
  modelSwitches: number;
}

/**
 * Content-blind friction breakdown over admitted M5 compute rows (INFER-778).
 * Only outcome/error-class/status counts, queue-wait percentiles, and model-switch counts
 * leave this shape — never aliases, keys, principals, IPs, prompts, responses, or any
 * user-identifying label. Pre-admission rejections (`admission <> 'admitted'`) are excluded
 * by the shared compute filter, exactly as in every other rollup here; the categories below
 * classify the friction recorded on admitted rows.
 */
export interface M5FrictionSummary {
  byTier: {
    owner: M5FrictionTierSummary;
    guest: M5FrictionTierSummary;
  };
  /** Exactly 24 fixed one-hour buckets, oldest to newest, ending at the current UTC hour. */
  hourly: M5FrictionHourlyBucket[];
}

/** One owner-only client/project aggregate for the trailing 24-hour window (INFER-780). */
export interface M5ClientUsage {
  client: string;
  requests: number;
  totalTokens: number;
  activeMs: number;
}

export interface M5UsageSummary {
  generatedAt: string;
  /** Shared compute-request filter epoch; historical epochs are not directly comparable. */
  filterEpoch: typeof COMPUTE_REQUEST_FILTER_EPOCH;
  activeRequests: number;
  /** Content-blind live active & waiting attribution; guest entries always have `client: null` (INFER-780). */
  liveActivity: M5LiveActivity;
  lastUsedAt: string | null;
  last24Hours: UsageWindow;
  /** Content-blind aggregate split for the same trailing 24-hour window. */
  last24HoursByTier: M5UsageByTier;
  /** Content-blind workload-surface split for the trailing 24-hour window (INFER-761). */
  last24HoursBySurface: M5UsageBySurface;
  /** Owner-only client/project breakdown over trailing 24h compute rows, bounded to top 10 + "other" (INFER-780). */
  last24HoursByClient: M5ClientUsage[];
  /** Content-blind performance aggregates for the trailing 24-hour window (INFER-772). */
  last24HoursPerformance: M5PerformanceSummary;
  /** Content-blind friction breakdown for the trailing 24-hour window (INFER-778). */
  last24HoursFriction: M5FrictionSummary;
  last7Days: UsageWindow;
  /** Content-blind workload-surface split for the same calendar-day window as last7Days (INFER-761). */
  last7DaysBySurface: M5UsageBySurface;
  /** Guest-only content-blind breakdown for the same calendar-day window as last7Days (INFER-771). */
  last7DaysGuestBreakdown: GuestBreakdown;
  /** Content-blind performance aggregates for the same calendar-day window as last7Days (INFER-772). */
  last7DaysPerformance: M5PerformanceSummary;
  /** Newest day first. Zero-activity days are present explicitly. */
  daily: DailyM5Usage[];
}

interface DbUsageWindow {
  requests: number;
  request_time_ms: number | null;
}

interface DbUsageByTier extends DbUsageWindow {
  owner_requests: number;
  owner_request_time_ms: number | null;
  guest_requests: number;
  guest_request_time_ms: number | null;
  other_requests: number;
  other_request_time_ms: number | null;
}

interface DbUsageBySurface {
  direct_api_requests: number | null;
  direct_api_request_time_ms: number | null;
  mcp_requests: number | null;
  mcp_request_time_ms: number | null;
  delegate_requests: number | null;
  delegate_request_time_ms: number | null;
  harness_requests: number | null;
  harness_request_time_ms: number | null;
}

function surfaceFromRow(row: DbUsageBySurface): M5UsageBySurface {
  return {
    directApi: {
      requests: row.direct_api_requests ?? 0,
      requestTimeMs: row.direct_api_request_time_ms ?? 0,
    },
    mcp: {
      requests: row.mcp_requests ?? 0,
      requestTimeMs: row.mcp_request_time_ms ?? 0,
    },
    delegate: {
      requests: row.delegate_requests ?? 0,
      requestTimeMs: row.delegate_request_time_ms ?? 0,
    },
    harness: {
      requests: row.harness_requests ?? 0,
      requestTimeMs: row.harness_request_time_ms ?? 0,
    },
  };
}

function queryUsageBySurface(
  db: Database.Database,
  hasWorkloadSurfaceCol: boolean,
  since: number,
  now: number,
): M5UsageBySurface {
  const isMcp = "route = '/mcp/ask'";
  const isDelegate = "route = '/delegate'";
  const isHarness = hasWorkloadSurfaceCol
    ? `route NOT IN ('/mcp/ask', '/delegate') AND workload_surface = 'harness'`
    : "0";
  const isDirectApi = hasWorkloadSurfaceCol
    ? `route NOT IN ('/mcp/ask', '/delegate') AND (workload_surface IS NULL OR workload_surface <> 'harness')`
    : `route NOT IN ('/mcp/ask', '/delegate')`;

  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN ${isDirectApi} THEN 1 ELSE 0 END) AS direct_api_requests,
      COALESCE(SUM(CASE WHEN ${isDirectApi} AND total_ms > 0 THEN total_ms ELSE 0 END), 0) AS direct_api_request_time_ms,
      SUM(CASE WHEN ${isMcp} THEN 1 ELSE 0 END) AS mcp_requests,
      COALESCE(SUM(CASE WHEN ${isMcp} AND total_ms > 0 THEN total_ms ELSE 0 END), 0) AS mcp_request_time_ms,
      SUM(CASE WHEN ${isDelegate} THEN 1 ELSE 0 END) AS delegate_requests,
      COALESCE(SUM(CASE WHEN ${isDelegate} AND total_ms > 0 THEN total_ms ELSE 0 END), 0) AS delegate_request_time_ms,
      SUM(CASE WHEN ${isHarness} THEN 1 ELSE 0 END) AS harness_requests,
      COALESCE(SUM(CASE WHEN ${isHarness} AND total_ms > 0 THEN total_ms ELSE 0 END), 0) AS harness_request_time_ms
    FROM request_log
    WHERE ${COMPUTE_REQUEST_FILTER_SQL}
      AND ts >= @since
      AND ts <= @now
  `).get({ since, now }) as DbUsageBySurface;

  return surfaceFromRow(row);
}

function utcDayStart(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function windowOf(row: DbUsageWindow): UsageWindow {
  return {
    requests: row.requests,
    requestTimeMs: row.request_time_ms ?? 0,
  };
}

/** Linear-interpolation percentile (numpy "linear") over an already-sorted array; null when empty. */
function percentileFromSorted(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0]!;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (rank - lo) * (sorted[hi]! - sorted[lo]!);
}

/** Sort once and compute both p50 and p95 from the same sorted array; nulls when no finite values. */
function percentiles(values: number[]): { p50: number | null; p95: number | null } {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return { p50: percentileFromSorted(sorted, 50), p95: percentileFromSorted(sorted, 95) };
}

function finiteOrZero(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

interface DbGuestRow {
  model: string;
  outcome: string;
  error_class: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  queue_wait_ms: number | null;
  total_ms: number;
}

/**
 * Guest-only, content-blind breakdown over admitted M5 compute rows in `[since, now]`.
 * Only the aggregate columns above are selected — alias, key hash, and any content-bearing
 * columns never enter this function, so no identity or content can leak into the result.
 */
function queryGuestBreakdown(db: Database.Database, since: number, now: number): GuestBreakdown {
  const stmt = db.prepare(`
    SELECT model, outcome, error_class, prompt_tokens, completion_tokens, total_tokens,
           queue_wait_ms, total_ms
    FROM request_log
    WHERE ${COMPUTE_REQUEST_FILTER_SQL}
      AND tier = 'guest'
      AND ts >= @since
      AND ts <= @now
  `);

  interface ModelAccumulator {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    totalMsValues: number[];
    queueWaitValues: number[];
  }
  const byModelMap = new Map<string, ModelAccumulator>();
  const byOutcomeMap = new Map<string, GuestOutcomeBreakdown>();

  for (const row of stmt.iterate({ since, now }) as Iterable<DbGuestRow>) {
    const model = byModelMap.get(row.model) ?? {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      totalMsValues: [] as number[],
      queueWaitValues: [] as number[],
    };
    model.requests += 1;
    model.promptTokens += finiteOrZero(row.prompt_tokens);
    model.completionTokens += finiteOrZero(row.completion_tokens);
    // Prefer the recorded total; fall back to prompt + completion when it was not recorded.
    model.totalTokens += typeof row.total_tokens === "number" && Number.isFinite(row.total_tokens)
      ? row.total_tokens
      : finiteOrZero(row.prompt_tokens) + finiteOrZero(row.completion_tokens);
    if (Number.isFinite(row.total_ms) && row.total_ms > 0) model.totalMsValues.push(row.total_ms);
    if (typeof row.queue_wait_ms === "number" && Number.isFinite(row.queue_wait_ms) && row.queue_wait_ms >= 0) {
      model.queueWaitValues.push(row.queue_wait_ms);
    }
    byModelMap.set(row.model, model);

    const outcomeKey = JSON.stringify([row.outcome, row.error_class]);
    const outcome = byOutcomeMap.get(outcomeKey) ?? {
      outcome: row.outcome,
      errorClass: row.error_class,
      requests: 0,
    };
    outcome.requests += 1;
    byOutcomeMap.set(outcomeKey, outcome);
  }

  const byModel: GuestModelBreakdown[] = [...byModelMap.entries()]
    .map(([model, acc]) => {
      const total = percentiles(acc.totalMsValues);
      const queueWait = percentiles(acc.queueWaitValues);
      return {
        model,
        requests: acc.requests,
        promptTokens: acc.promptTokens,
        completionTokens: acc.completionTokens,
        totalTokens: acc.totalTokens,
        medianTotalMs: total.p50,
        p95TotalMs: total.p95,
        medianQueueWaitMs: queueWait.p50,
        p95QueueWaitMs: queueWait.p95,
      };
    })
    .sort((a, b) => b.requests - a.requests || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));

  const byOutcome: GuestOutcomeBreakdown[] = [...byOutcomeMap.values()].sort(
    (a, b) => b.requests - a.requests
      || (a.outcome < b.outcome ? -1 : a.outcome > b.outcome ? 1 : 0)
      || ((a.errorClass ?? "") < (b.errorClass ?? "") ? -1 : (a.errorClass ?? "") > (b.errorClass ?? "") ? 1 : 0),
  );

  return { byModel, byOutcome };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

interface DbPerformanceRow {
  outcome: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_ms: number | null;
  decode_tokens: number | null;
  decode_ms: number | null;
  prefill_tokens: number | null;
  cached_prompt_tokens: number | null;
  cached_tokens: number | null;
}

/**
 * Content-blind performance aggregates over admitted M5 compute rows in `[since, now]` (INFER-772).
 * Only `outcome`, token counts, and timings are selected — alias, key hash, and any
 * content-bearing columns never enter this function.
 *
 * Optional columns (`decode_tokens`, `decode_ms`, `prefill_tokens`, `cached_prompt_tokens`,
 * `cached_tokens`) are detected via the caller-supplied PRAGMA column set and selected as
 * `NULL` when absent, so older `request_log` schemas never fail. A cached-token column is
 * preferred per row when it carries a valid observation; otherwise the prefill derivation
 * applies only when `prefill_tokens` was actually recorded on that row. No rate is ever
 * fabricated from missing observations.
 */
function queryPerformance(
  db: Database.Database,
  columnNames: ReadonlySet<string>,
  since: number,
  now: number,
): M5PerformanceSummary {
  const selectColumn = (name: string): string =>
    columnNames.has(name) ? name : `NULL AS ${name}`;
  const stmt = db.prepare(`
    SELECT
      ${selectColumn("outcome")},
      ${selectColumn("prompt_tokens")},
      ${selectColumn("completion_tokens")},
      ${selectColumn("total_ms")},
      ${selectColumn("decode_tokens")},
      ${selectColumn("decode_ms")},
      ${selectColumn("prefill_tokens")},
      ${selectColumn("cached_prompt_tokens")},
      ${selectColumn("cached_tokens")}
    FROM request_log
    WHERE ${COMPUTE_REQUEST_FILTER_SQL}
      AND ts >= @since
      AND ts <= @now
  `);

  let okCount = 0;
  let total = 0;
  const decodeRates: number[] = [];
  let cachedTokensSum = 0;
  let promptTokensObservedSum = 0;
  let hasCacheObservation = false;

  for (const row of stmt.iterate({ since, now }) as Iterable<DbPerformanceRow>) {
    total += 1;
    if (row.outcome === "ok") okCount += 1;

    // Prefer the decode-phase rate; fall back to completion over total wall-clock time.
    if (isFiniteNumber(row.decode_tokens) && row.decode_tokens > 0
      && isFiniteNumber(row.decode_ms) && row.decode_ms > 0) {
      decodeRates.push(row.decode_tokens / (row.decode_ms / 1000));
    } else if (isFiniteNumber(row.completion_tokens) && row.completion_tokens > 0
      && isFiniteNumber(row.total_ms) && row.total_ms > 0) {
      decodeRates.push(row.completion_tokens / (row.total_ms / 1000));
    }

    // Prefix-cache observation: a recorded cached-token column wins per row; otherwise
    // derive cached = prompt - prefill only when prefill_tokens was actually recorded.
    const cachedColumn = isFiniteNumber(row.cached_prompt_tokens)
      ? row.cached_prompt_tokens
      : isFiniteNumber(row.cached_tokens) ? row.cached_tokens : null;
    if (isFiniteNumber(row.prompt_tokens) && row.prompt_tokens > 0 && cachedColumn !== null
      && cachedColumn >= 0 && cachedColumn <= row.prompt_tokens) {
      cachedTokensSum += cachedColumn;
      promptTokensObservedSum += row.prompt_tokens;
      hasCacheObservation = true;
    } else if (isFiniteNumber(row.prompt_tokens) && row.prompt_tokens > 0
      && isFiniteNumber(row.prefill_tokens) && row.prefill_tokens >= 0
      && row.prefill_tokens <= row.prompt_tokens) {
      cachedTokensSum += row.prompt_tokens - row.prefill_tokens;
      promptTokensObservedSum += row.prompt_tokens;
      hasCacheObservation = true;
    }
  }

  decodeRates.sort((a, b) => a - b);
  const decodeTokPerSecMedian = decodeRates.length === 0
    ? null
    : round1(percentileFromSorted(decodeRates, 50) ?? 0);
  const decodeTokPerSecMean = decodeRates.length === 0
    ? null
    : round1(decodeRates.reduce((sum, rate) => sum + rate, 0) / decodeRates.length);

  return {
    okCount,
    errorCount: total - okCount,
    okRatePct: total === 0 ? null : round1((okCount / total) * 100),
    decodeTokPerSecMedian,
    decodeTokPerSecMean,
    prefixCacheHitRatePct: hasCacheObservation && promptTokensObservedSum > 0
      ? round1((cachedTokensSum / promptTokensObservedSum) * 100)
      : null,
  };
}

type FrictionCategory =
  | "smoothOk"
  | "queuedOk"
  | "rejectedBusy"
  | "rateLimited"
  | "timedOutOrUpstream"
  | "clientError";

/**
 * Classify one admitted row into a friction category, or `null` when it matches none.
 * Precedence is contention first (a busy backend answering 503 with `server_busy` is
 * backpressure, not an upstream failure), then rate limiting, then upstream/5xx, then
 * client errors. `ok` rows split on the 2000 ms queue-wait threshold.
 */
function classifyFriction(row: {
  outcome: string | null;
  error_class: string | null;
  status: number | null;
  queue_wait_ms: number | null;
}): FrictionCategory | null {
  if (row.outcome === "ok") {
    return typeof row.queue_wait_ms === "number" && row.queue_wait_ms >= 2000 ? "queuedOk" : "smoothOk";
  }
  const outcome = row.outcome ?? "";
  const errorClass = row.error_class ?? "";
  const status = typeof row.status === "number" && Number.isFinite(row.status) ? row.status : null;

  if (
    outcome === "busy" || outcome === "memory_refused" || outcome === "model_hold"
    || errorClass === "server_busy" || errorClass === "m5_memory_busy"
    || errorClass === "insufficient_memory" || errorClass === "memory_admission_unavailable"
    || errorClass === "memory_admission" || errorClass === "model_hold"
    || errorClass === "host_snapshot_busy" || errorClass === "model_temporarily_unavailable"
    || errorClass === "upstream_busy" || errorClass === "lane_busy" || errorClass === "at_capacity"
    || errorClass === "key_parallel_cap" || errorClass === "owner_queue_timeout"
    || errorClass === "gpu_lease" || errorClass === "maintenance"
  ) {
    return "rejectedBusy";
  }
  if (
    status === 429
    || outcome === "rate_limited" || outcome === "credits_exhausted"
    || errorClass === "rate_limited" || errorClass === "rate_limit_exceeded"
    || errorClass === "credits_exhausted"
  ) {
    return "rateLimited";
  }
  if (
    outcome === "timeout" || outcome === "upstream_timeout" || outcome === "upstream_unavailable"
    || outcome === "upstream_error" || outcome === "upstream_model_mismatch"
    || errorClass === "timeout" || errorClass === "upstream_timeout"
    || errorClass === "upstream_unavailable" || errorClass === "upstream_error"
    || errorClass === "upstream_model_mismatch" || errorClass === "internal_error"
    || (status !== null && status >= 500)
  ) {
    return "timedOutOrUpstream";
  }
  if (
    outcome === "bad_request" || outcome === "client_error"
    || errorClass === "bad_request" || errorClass === "invalid_request_error"
    || errorClass === "model_not_found" || errorClass === "request_exceeds_quota"
    || errorClass === "model_not_allowed" || errorClass === "payload_too_large"
    || errorClass === "client_closed"
    || (status !== null && status >= 400 && status < 500)
  ) {
    return "clientError";
  }
  return null;
}

interface DbFrictionRow {
  ts: number;
  tier: string | null;
  model: string | null;
  admission: string | null;
  status: number | null;
  outcome: string | null;
  error_class: string | null;
  queue_wait_ms: number | null;
}

const HOUR_MS = 60 * 60 * 1000;
const FRICTION_ROUTES_SQL = M5_COMPUTE_ROUTES.map((route) => `'${route}'`).join(",");

/**
 * Content-blind friction breakdown over M5 compute routes (INFER-778).
 * Includes both admitted compute calls AND pre-admission rejections (e.g. 503 busy / 429 rate
 * limited / 402 credits_exhausted) on M5 compute routes so real contention is never hidden,
 * while gating `modelSwitches` strictly on admitted calls with a real model id (rejected calls
 * never swap GPU residency). Only `ts`, `tier`, `model`, `admission`, `status`, `outcome`,
 * `error_class`, and `queue_wait_ms` are selected — alias, key hash, and content never enter.
 * The window is the 24 fixed one-hour buckets ending at the current UTC hour: the first
 * bucket starts 23 hours before the current hour start and the last bucket is the current
 * (partial) hour, so `byTier` and `hourly` cover exactly the same rows. Rows are streamed
 * with `stmt.iterate()` in chronological order; `rowid` breaks same-`ts` ties in insertion
 * order for the model-switch sequence.
 */
function queryFriction(db: Database.Database, now: number): M5FrictionSummary {
  const currentHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const firstBucketStart = currentHourStart - 23 * HOUR_MS;

  const hourly: M5FrictionHourlyBucket[] = [];
  for (let i = 0; i < 24; i += 1) {
    hourly.push({
      hourUtc: new Date(firstBucketStart + i * HOUR_MS).toISOString().slice(0, 19) + "Z",
      owner: { smoothOk: 0, queuedOk: 0, pain: 0 },
      guest: { smoothOk: 0, queuedOk: 0, pain: 0 },
      modelSwitches: 0,
    });
  }

  const tierCounts: Record<"owner" | "guest", Omit<M5FrictionTierSummary, "p95QueueWaitMs">> = {
    owner: { smoothOk: 0, queuedOk: 0, rejectedBusy: 0, rateLimited: 0, timedOutOrUpstream: 0, clientError: 0 },
    guest: { smoothOk: 0, queuedOk: 0, rejectedBusy: 0, rateLimited: 0, timedOutOrUpstream: 0, clientError: 0 },
  };
  const queueWaits: Record<"owner" | "guest", number[]> = { owner: [], guest: [] };

  const stmt = db.prepare(`
    SELECT ts, tier, model, admission, status, outcome, error_class, queue_wait_ms
    FROM request_log
    WHERE node = 'm5'
      AND route IN (${FRICTION_ROUTES_SQL})
      AND ts >= @since
      AND ts <= @now
    ORDER BY ts ASC, rowid ASC
  `);

  let previousModel: string | null = null;
  for (const row of stmt.iterate({ since: firstBucketStart, now }) as Iterable<DbFrictionRow>) {
    const bucketIndex = Math.min(23, Math.max(0, Math.floor((row.ts - firstBucketStart) / HOUR_MS)));
    const bucket = hourly[bucketIndex]!;

    if (row.tier === "owner" || row.tier === "guest") {
      const category = classifyFriction(row);
      if (category !== null) {
        tierCounts[row.tier][category] += 1;
        if (category === "smoothOk" || category === "queuedOk") {
          bucket[row.tier][category] += 1;
        } else if (category !== "clientError") {
          bucket[row.tier].pain += 1;
        }
      }
      if (typeof row.queue_wait_ms === "number" && Number.isFinite(row.queue_wait_ms) && row.queue_wait_ms >= 0) {
        queueWaits[row.tier].push(row.queue_wait_ms);
      }
    }

    // Model switches span all tiers for admitted compute requests only (a pre-admission
    // rejected request never swaps GPU residency); null/"none" models neither count nor reset.
    if (row.admission === "admitted" && typeof row.model === "string" && row.model.length > 0 && row.model !== "none") {
      if (previousModel !== null && row.model !== previousModel) bucket.modelSwitches += 1;
      previousModel = row.model;
    }
  }

  const byTier = {
    owner: {
      ...tierCounts.owner,
      p95QueueWaitMs: queueWaits.owner.length === 0
        ? null
        : Math.round(percentileFromSorted([...queueWaits.owner].sort((a, b) => a - b), 95) ?? 0),
    },
    guest: {
      ...tierCounts.guest,
      p95QueueWaitMs: queueWaits.guest.length === 0
        ? null
        : Math.round(percentileFromSorted([...queueWaits.guest].sort((a, b) => a - b), 95) ?? 0),
    },
  };

  return { byTier, hourly };
}

const OWNER_CLIENT_LABEL_RE = /^[A-Za-z0-9._:@/-]{1,64}$/;
const MAX_CLIENT_BREAKDOWN_ENTRIES = 10;

interface DbOwnerClientAggregateRow {
  client: string | null;
  requests: number;
  total_tokens: number | null;
  active_ms: number | null;
}

/**
 * Owner-only client/project breakdown over admitted M5 compute rows in `[since, now]` (INFER-780).
 * Strictly filters `tier = 'owner'` and aggregates in SQL by `client`, selecting only `client`,
 * counts, non-negative token sums, and positive `total_ms` sums — guest rows, aliases, key hashes,
 * principals, and content never enter this function.
 * Named labels are validated against the bounded owner-client pattern, capped to the top N
 * (`MAX_CLIENT_BREAKDOWN_ENTRIES`), and any overflow, unattributed (`NULL`), or literal `"other"`
 * owner rows roll up into a single trailing `"other"` bucket so sums reconcile with
 * `last24HoursByTier.owner`. Safe on legacy schemas lacking a `client` column.
 */
function queryUsageByClient(
  db: Database.Database,
  columnNames: ReadonlySet<string>,
  since: number,
  now: number,
  topN = MAX_CLIENT_BREAKDOWN_ENTRIES,
): M5ClientUsage[] {
  const clientExpr = columnNames.has("client") ? "client" : "NULL";
  const rows = db.prepare(`
    SELECT
      ${clientExpr} AS client,
      COUNT(*) AS requests,
      COALESCE(SUM(
        CASE
          WHEN total_tokens IS NOT NULL THEN CASE WHEN total_tokens > 0 THEN total_tokens ELSE 0 END
          ELSE (CASE WHEN prompt_tokens > 0 THEN prompt_tokens ELSE 0 END)
             + (CASE WHEN completion_tokens > 0 THEN completion_tokens ELSE 0 END)
        END
      ), 0) AS total_tokens,
      COALESCE(SUM(CASE WHEN total_ms > 0 THEN total_ms ELSE 0 END), 0) AS active_ms
    FROM request_log
    WHERE ${COMPUTE_REQUEST_FILTER_SQL}
      AND tier = 'owner'
      AND ts >= @since
      AND ts <= @now
    GROUP BY ${clientExpr}
  `).all({ since, now }) as DbOwnerClientAggregateRow[];

  const byClient = new Map<string, M5ClientUsage>();
  const other: M5ClientUsage = { client: "other", requests: 0, totalTokens: 0, activeMs: 0 };

  for (const row of rows) {
    const requests = finiteOrZero(row.requests);
    if (requests <= 0) continue;
    const tokens = Math.max(0, finiteOrZero(row.total_tokens));
    const activeMs = Math.max(0, finiteOrZero(row.active_ms));

    const raw = typeof row.client === "string" ? row.client.trim() : "";
    const isValidNamed = raw.length > 0 && raw !== "other" && OWNER_CLIENT_LABEL_RE.test(raw);
    if (!isValidNamed) {
      other.requests += requests;
      other.totalTokens += tokens;
      other.activeMs += activeMs;
      continue;
    }

    const entry = byClient.get(raw) ?? { client: raw, requests: 0, totalTokens: 0, activeMs: 0 };
    entry.requests += requests;
    entry.totalTokens += tokens;
    entry.activeMs += activeMs;
    byClient.set(raw, entry);
  }

  const sorted = [...byClient.values()].sort(
    (a, b) =>
      b.requests - a.requests
      || b.activeMs - a.activeMs
      || (a.client < b.client ? -1 : a.client > b.client ? 1 : 0),
  );

  const result = sorted.slice(0, topN);
  for (const overflow of sorted.slice(topN)) {
    other.requests += overflow.requests;
    other.totalTokens += overflow.totalTokens;
    other.activeMs += overflow.activeMs;
  }
  if (other.requests > 0) result.push(other);
  return result;
}

function sanitizeLiveClient(tier: "owner" | "guest", client: string | null): string | null {
  if (tier !== "owner" || typeof client !== "string") return null;
  const trimmed = client.trim();
  return OWNER_CLIENT_LABEL_RE.test(trimmed) ? trimmed : null;
}

function sanitizeLiveActivity(live?: M5LiveActivity): M5LiveActivity {
  if (!live) return { active: [], waiting: [] };
  return {
    active: live.active
      .filter((item) => item.tier === "owner" || item.tier === "guest")
      .map((item) => ({
        tier: item.tier,
        client: sanitizeLiveClient(item.tier, item.client),
        model: typeof item.model === "string" && item.model.length > 0 ? item.model : null,
        route: typeof item.route === "string" && item.route.length > 0 ? item.route : "unknown",
        elapsedMs: Number.isFinite(item.elapsedMs) ? Math.max(0, Math.trunc(item.elapsedMs)) : 0,
      })),
    waiting: live.waiting
      .filter((item) => item.tier === "owner" || item.tier === "guest")
      .map((item) => ({
        tier: item.tier,
        client: sanitizeLiveClient(item.tier, item.client),
        model: typeof item.model === "string" && item.model.length > 0 ? item.model : null,
        route: typeof item.route === "string" && item.route.length > 0 ? item.route : "unknown",
        waitMs: Number.isFinite(item.waitMs) ? Math.max(0, Math.trunc(item.waitMs)) : 0,
      })),
  };
}

/**
 * Read the small, content-blind usage shape used by Heimdall. Only admitted requests on the M5
 * compute node are counted. No aliases, key hashes, or content leave this function; the guest
 * breakdown (INFER-771) exposes only guest token/latency aggregates by model and outcome, and
 * the performance aggregates (INFER-772) expose only outcome counts, decode throughput, and
 * prefix-cache observations. The friction breakdown (INFER-778) exposes only outcome/error-class
 * counts, queue-wait percentiles, and model-switch counts. `liveActivity` and `last24HoursByClient`
 * (INFER-780) expose bounded owner project labels only; guest traffic stays strictly `client: null`
 * and never enters `last24HoursByClient`.
 */
export function queryM5UsageSummary(
  db: Database.Database,
  options: {
    now?: number;
    days?: number;
    activeRequests?: number;
    liveActivity?: M5LiveActivity;
  } = {},
): M5UsageSummary {
  const now = options.now ?? Date.now();
  const days = options.days ?? 7;
  if (!Number.isInteger(days) || days < 1 || days > 31) {
    throw new RangeError("days must be an integer from 1 to 31");
  }
  if (!Number.isFinite(now)) throw new RangeError("now must be a finite epoch-millisecond value");

  const calendarStart = utcDayStart(now) - (days - 1) * DAY_MS;
  const dailyRows = db.prepare(`
    SELECT
      strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS date,
      COUNT(*) AS requests,
      COALESCE(SUM(CASE WHEN total_ms > 0 THEN total_ms ELSE 0 END), 0) AS request_time_ms
    FROM request_log
    WHERE ${COMPUTE_REQUEST_FILTER_SQL}
      AND ts >= @since
      AND ts <= @now
    GROUP BY date
  `).all({ since: calendarStart, now }) as Array<DbUsageWindow & { date: string }>;

  const byDate = new Map(dailyRows.map((row) => [row.date, row]));
  const daily: DailyM5Usage[] = [];
  for (let offset = 0; offset < days; offset += 1) {
    const date = utcDate(utcDayStart(now) - offset * DAY_MS);
    const row = byDate.get(date);
    daily.push({ date, ...(row ? windowOf(row) : { requests: 0, requestTimeMs: 0 }) });
  }

  const last24Row = db.prepare(`
    SELECT
      COUNT(*) AS requests,
      COALESCE(SUM(CASE WHEN total_ms > 0 THEN total_ms ELSE 0 END), 0) AS request_time_ms,
      SUM(CASE WHEN tier = 'owner' THEN 1 ELSE 0 END) AS owner_requests,
      COALESCE(SUM(CASE WHEN tier = 'owner' AND total_ms > 0 THEN total_ms ELSE 0 END), 0)
        AS owner_request_time_ms,
      SUM(CASE WHEN tier = 'guest' THEN 1 ELSE 0 END) AS guest_requests,
      COALESCE(SUM(CASE WHEN tier = 'guest' AND total_ms > 0 THEN total_ms ELSE 0 END), 0)
        AS guest_request_time_ms,
      SUM(CASE WHEN tier IS NULL OR tier NOT IN ('owner', 'guest') THEN 1 ELSE 0 END)
        AS other_requests,
      COALESCE(SUM(CASE
        WHEN (tier IS NULL OR tier NOT IN ('owner', 'guest')) AND total_ms > 0 THEN total_ms
        ELSE 0
      END), 0) AS other_request_time_ms
    FROM request_log
    WHERE ${COMPUTE_REQUEST_FILTER_SQL}
      AND ts >= @since
      AND ts <= @now
  `).get({ since: now - DAY_MS, now }) as DbUsageByTier;

  const cols = db.prepare("PRAGMA table_info(request_log)").all() as Array<{ name: string }>;
  const columnNames = new Set(cols.map((c) => c.name));
  const hasWorkloadSurfaceCol = columnNames.has("workload_surface");
  const last24HoursBySurface = queryUsageBySurface(db, hasWorkloadSurfaceCol, now - DAY_MS, now);
  const last7DaysBySurface = queryUsageBySurface(db, hasWorkloadSurfaceCol, calendarStart, now);
  const last24HoursByClient = queryUsageByClient(db, columnNames, now - DAY_MS, now);
  const last7DaysGuestBreakdown = queryGuestBreakdown(db, calendarStart, now);
  const last24HoursPerformance = queryPerformance(db, columnNames, now - DAY_MS, now);
  const last7DaysPerformance = queryPerformance(db, columnNames, calendarStart, now);
  const last24HoursFriction = queryFriction(db, now);

  const latest = db.prepare(`
    SELECT MAX(ts) AS last_used_at
    FROM request_log
    WHERE ${COMPUTE_REQUEST_FILTER_SQL}
      AND ts <= @now
  `).get({ now }) as { last_used_at: number | null };

  const last7Days = daily.reduce<UsageWindow>(
    (total, day) => ({
      requests: total.requests + day.requests,
      requestTimeMs: total.requestTimeMs + day.requestTimeMs,
    }),
    { requests: 0, requestTimeMs: 0 },
  );

  const rawActive = options.activeRequests ?? 0;
  const activeRequests = Number.isFinite(rawActive)
    ? Math.max(0, Math.trunc(rawActive))
    : 0;

  return {
    generatedAt: new Date(now).toISOString(),
    filterEpoch: COMPUTE_REQUEST_FILTER_EPOCH,
    activeRequests,
    liveActivity: sanitizeLiveActivity(options.liveActivity),
    lastUsedAt: latest.last_used_at === null ? null : new Date(latest.last_used_at).toISOString(),
    last24Hours: windowOf(last24Row),
    last24HoursByTier: {
      owner: {
        requests: last24Row.owner_requests,
        requestTimeMs: last24Row.owner_request_time_ms ?? 0,
      },
      guest: {
        requests: last24Row.guest_requests,
        requestTimeMs: last24Row.guest_request_time_ms ?? 0,
      },
      other: {
        requests: last24Row.other_requests,
        requestTimeMs: last24Row.other_request_time_ms ?? 0,
      },
    },
    last24HoursBySurface,
    last24HoursByClient,
    last24HoursPerformance,
    last24HoursFriction,
    last7Days,
    last7DaysBySurface,
    last7DaysGuestBreakdown,
    last7DaysPerformance,
    daily,
  };
}
