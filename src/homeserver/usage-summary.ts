import type Database from "better-sqlite3";

import {
  COMPUTE_REQUEST_FILTER_EPOCH,
  COMPUTE_REQUEST_FILTER_SQL,
  M5_COMPUTE_ROUTES,
} from "./compute-request-filter.js";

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

export interface M5UsageSummary {
  generatedAt: string;
  /** Shared compute-request filter epoch; historical epochs are not directly comparable. */
  filterEpoch: typeof COMPUTE_REQUEST_FILTER_EPOCH;
  activeRequests: number;
  lastUsedAt: string | null;
  last24Hours: UsageWindow;
  /** Content-blind aggregate split for the same trailing 24-hour window. */
  last24HoursByTier: M5UsageByTier;
  /** Content-blind workload-surface split for the trailing 24-hour window (INFER-761). */
  last24HoursBySurface: M5UsageBySurface;
  /** Content-blind performance aggregates for the trailing 24-hour window (INFER-772). */
  last24HoursPerformance: M5PerformanceSummary;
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

/**
 * Read the small, content-blind usage shape used by Heimdall. Only admitted requests on the M5
 * compute node are counted. No aliases, key hashes, or content leave this function; the guest
 * breakdown (INFER-771) exposes only guest token/latency aggregates by model and outcome, and
 * the performance aggregates (INFER-772) expose only outcome counts, decode throughput, and
 * prefix-cache observations.
 */
export function queryM5UsageSummary(
  db: Database.Database,
  options: { now?: number; days?: number; activeRequests?: number } = {},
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
  const last7DaysGuestBreakdown = queryGuestBreakdown(db, calendarStart, now);
  const last24HoursPerformance = queryPerformance(db, columnNames, now - DAY_MS, now);
  const last7DaysPerformance = queryPerformance(db, columnNames, calendarStart, now);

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
    last24HoursPerformance,
    last7Days,
    last7DaysBySurface,
    last7DaysGuestBreakdown,
    last7DaysPerformance,
    daily,
  };
}
