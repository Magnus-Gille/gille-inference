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
  last7Days: UsageWindow;
  /** Content-blind workload-surface split for the same calendar-day window as last7Days (INFER-761). */
  last7DaysBySurface: M5UsageBySurface;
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

/**
 * Read the small, content-blind usage shape used by Heimdall. Only admitted requests on the M5
 * compute node are counted. No aliases, key hashes, content, tokens, or per-model dimensions leave
 * this function.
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
  const hasWorkloadSurfaceCol = cols.some((c) => c.name === "workload_surface");
  const last24HoursBySurface = queryUsageBySurface(db, hasWorkloadSurfaceCol, now - DAY_MS, now);
  const last7DaysBySurface = queryUsageBySurface(db, hasWorkloadSurfaceCol, calendarStart, now);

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
    last7Days,
    last7DaysBySurface,
    daily,
  };
}
