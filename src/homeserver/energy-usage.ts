/**
 * `GET /v1/api-keys/{id}/usage` (INFER-747): requests, tokens and energy for one key over a period.
 * Path and parameters follow Berget AI's documented endpoint. They publish no response schema, so
 * the body is ours; every `emissions` object has their published shape.
 */
import type Database from "better-sqlite3";
import { toApiEmissions, type ApiEmissions, type EnergyConfig } from "./energy.js";

const DAY_MS = 86_400_000;
export const MAX_USAGE_DAYS = 90;
const DEFAULT_USAGE_DAYS = 30;

export type UsagePeriod =
  | { ok: true; startDate: string; endDate: string }
  | { ok: false; status: 400 | 416; message: string };

function parseDay(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : null;
}

/** Both days are included, in UTC. */
export function parseUsagePeriod(params: URLSearchParams, now = Date.now()): UsagePeriod {
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const end = parseDay(params.get("end_date") ?? day(now));
  if (end === null) return { ok: false, status: 400, message: "'end_date' must be a date, YYYY-MM-DD." };
  const start = parseDay(params.get("start_date") ?? day(end - (DEFAULT_USAGE_DAYS - 1) * DAY_MS));
  if (start === null) return { ok: false, status: 400, message: "'start_date' must be a date, YYYY-MM-DD." };
  if (start > end) return { ok: false, status: 400, message: "'start_date' must not be after 'end_date'." };
  if ((end - start) / DAY_MS + 1 > MAX_USAGE_DAYS) {
    return { ok: false, status: 416, message: `The period may cover at most ${MAX_USAGE_DAYS} days.` };
  }
  return { ok: true, startDate: day(start), endDate: day(end) };
}

export interface UsageCounts {
  requests: number;
  /** Requests with a complete power measurement; `emissions` covers only these. */
  measured_requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  /** Null when no request in the group was measured. */
  emissions: ApiEmissions | null;
}

export interface ApiKeyUsage extends UsageCounts {
  object: "api_key.usage";
  id: string;
  start_date: string;
  end_date: string;
  /** Days and models without requests are left out. */
  daily: (UsageCounts & { date: string })[];
  models: (UsageCounts & { model: string })[];
}

interface UsageRow {
  date: string;
  model: string;
  requests: number;
  measured: number;
  promptTokens: number;
  completionTokens: number;
  energyKwh: number;
  shareMs: number;
}

/** A minted key is matched on its hash, so an alias that is later reused never shows old rows. */
export type UsageSubject = { alias: string; keyHash: string | null };

export function queryApiKeyUsage(
  db: Database.Database,
  subject: UsageSubject,
  period: { startDate: string; endDate: string },
  cfg: EnergyConfig,
): ApiKeyUsage {
  // `+node` keeps SQLite on the (alias, ts) index; the node indexes would walk every M5 row.
  const rows = db.prepare(`
    SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS date, model,
      COUNT(*) AS requests,
      COUNT(energy_kwh) AS measured,
      COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
      COALESCE(SUM(completion_tokens), 0) AS completionTokens,
      COALESCE(SUM(energy_kwh), 0) AS energyKwh,
      COALESCE(SUM(energy_share_ms), 0) AS shareMs
    FROM request_log
    WHERE alias = @alias AND (@keyHash IS NULL OR key_hash = @keyHash)
      AND +node = 'm5' AND admission = 'admitted' AND route <> '/mcp' AND route NOT LIKE '/admin/%'
      AND ts >= @from AND ts < @to
    GROUP BY 1, 2 ORDER BY 1, 2
  `).all({
    alias: subject.alias,
    keyHash: subject.keyHash,
    from: Date.parse(`${period.startDate}T00:00:00Z`),
    to: Date.parse(`${period.endDate}T00:00:00Z`) + DAY_MS,
  }) as UsageRow[];
  const total = (group: UsageRow[]): UsageCounts => {
    const sum = (field: "requests" | "measured" | "promptTokens" | "completionTokens" | "energyKwh" | "shareMs"): number =>
      group.reduce((acc, row) => acc + row[field], 0);
    const measured = sum("measured");
    return {
      requests: sum("requests"),
      measured_requests: measured,
      prompt_tokens: sum("promptTokens"),
      completion_tokens: sum("completionTokens"),
      emissions: measured === 0 ? null : toApiEmissions({ energyKwh: sum("energyKwh"), shareMs: sum("shareMs") }, cfg),
    };
  };
  const labels = (field: "date" | "model"): string[] => [...new Set(rows.map((row) => row[field]))].sort();
  return {
    object: "api_key.usage",
    id: subject.alias,
    start_date: period.startDate,
    end_date: period.endDate,
    ...total(rows),
    daily: labels("date").map((date) => ({ date, ...total(rows.filter((row) => row.date === date)) })),
    models: labels("model").map((model) => ({ model, ...total(rows.filter((row) => row.model === model)) })),
  };
}
