import { randomUUID } from "node:crypto";
import { defaultLogger } from "./access-log.js";
import type { CompletionFinishReason, CompletionShape } from "./chat-completion-shape.js";
import type { M5WorkloadSurface } from "./compute-request-filter.js";
import type { HomeserverConfig } from "./config.js";
import {
  energyMeter,
  toApiEmissions,
  type ApiEmissions,
  type EnergyHandle,
  type EnergyReading,
} from "./energy.js";
import { recordRequest } from "./metrics.js";
import { matchRenderRoute } from "./render-jobs.js";
import { recordRequestLog } from "./request-log.js";
import { REVIEWER_USEFULNESS_ROUTE_SUFFIX } from "./review-bounded.js";

// ─── Access-log context (accumulated per request, emitted once in finally) ─────────────

export interface LogCtx {
  requestId: string;
  method: string;
  route: string;
  principal: string | null;
  tier: "owner" | "guest" | null;
  model: string | null;
  node: "m5" | "orin";
  status: number | null;
  outcome: string;
  errorClass: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  creditsCharged: number | null;
  queueWaitMs: number | null;
  ttftMs: number | null;
  prefillMs: number | null;
  decodeMs: number | null;
  prefillTokens: number | null;
  decodeTokens: number | null;
  totalMs: number | null;
  admission: string | null;
  retryAfterS: number | null;
  /** Chat completions only, set when one finished (INFER-640). */
  finishReason?: CompletionFinishReason;
  completionShape?: CompletionShape;
  /** sha256(token) of the minted key — for the owner's own request_log joins. null otherwise. */
  keyHash: string | null;
  /** Set only for admitted M5 work that was measured from start to end (INFER-747). */
  energyKwh?: number;
  energyShareMs?: number;
  /** Closed workload-surface category for content-blind Heimdall rollups (INFER-761). */
  workloadSurface?: M5WorkloadSurface;
  /** Owner-only bounded client/project label (INFER-780); never populated for guests. */
  client?: string | null;
}

/** Kept beside the log context, which is written to the access log as it stands. */
const energyHandles = new WeakMap<LogCtx, EnergyHandle>();

export function hasEnergyHandle(lctx: LogCtx): boolean {
  return energyHandles.has(lctx);
}

export function startEnergy(lctx: LogCtx): void {
  const handle = lctx.node === "m5" ? energyMeter()?.begin() : undefined;
  if (handle !== undefined) energyHandles.set(lctx, handle);
}

function noteEnergy(lctx: LogCtx, reading: EnergyReading | null): void {
  if (reading === null) return;
  lctx.energyKwh = reading.energyKwh;
  lctx.energyShareMs = reading.shareMs;
}

/** The work turned out to run on another machine. */
export function dropEnergy(lctx: LogCtx): void {
  const handle = energyHandles.get(lctx);
  if (handle === undefined) return;
  energyMeter()?.end(handle);
  energyHandles.delete(lctx);
}

/** Stop counting for this request. Safe to call again, and for a request that never started. */
export function settleEnergy(lctx: LogCtx): void {
  const handle = energyHandles.get(lctx);
  if (handle !== undefined) noteEnergy(lctx, energyMeter()?.end(handle) ?? null);
}

/**
 * Stop counting and return the figure for the response; null when it was not measured. Never waits
 * for the sensor: a response must not take longer because it is measured.
 */
export function finishEmissions(lctx: LogCtx): ApiEmissions | null {
  const meter = energyMeter();
  const handle = energyHandles.get(lctx);
  if (meter === null || handle === undefined) return null;
  const reading = meter.end(handle);
  noteEnergy(lctx, reading);
  return reading === null ? null : toApiEmissions(reading, meter.config);
}

export function emptyLogCtx(method: string): LogCtx {
  return {
    requestId: randomUUID(),
    method,
    route: "/",
    principal: null,
    tier: null,
    model: null,
    node: "m5",
    status: null,
    outcome: "ok",
    errorClass: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    creditsCharged: null,
    queueWaitMs: null,
    ttftMs: null,
    prefillMs: null,
    decodeMs: null,
    prefillTokens: null,
    decodeTokens: null,
    totalMs: null,
    admission: null,
    retryAfterS: null,
    keyHash: null,
  };
}

/** The metrics, request-log and access-log records of one finished request or async delegate job. */
export function emitRequestTelemetry(lctx: LogCtx, cfg: HomeserverConfig, logThis = true): void {
  settleEnergy(lctx);
  recordRequest({
    // C3: lctx.model is canonicalized (allow-list / resident catalogue) for the inference
    // surface — never the raw request string. Non-inference routes leave it null → "none".
    model: lctx.model,
    node: lctx.node,
    outcome: lctx.outcome,
    tier: lctx.tier,
    // M3: the metered spine populates these from real usage so the token + credit counters
    // actually increment for live traffic.
    promptTokens: lctx.promptTokens,
    completionTokens: lctx.completionTokens,
    durationMs: lctx.totalMs,
    creditsCharged: lctx.creditsCharged,
  });
  // Durable CONTENT-BLIND request_log row (best-effort; a write failure never breaks the request).
  // Mirrors the access-log fields to SQLite so the owner can query #users / concurrency / TTFT /
  // throughput / outcomes. NO content is ever written here. The model label is already
  // canonicalized; coerce null → "none" to mirror the metrics convention.
  if (cfg.requestLog === "on") {
    recordRequestLog({
      requestId: lctx.requestId,
      alias: lctx.principal,
      tier: lctx.tier,
      keyHash: lctx.keyHash,
      model: lctx.model ?? "none",
      node: lctx.node,
      route: lctx.route,
      status: lctx.status ?? 0,
      outcome: lctx.outcome,
      errorClass: lctx.errorClass,
      promptTokens: lctx.promptTokens,
      completionTokens: lctx.completionTokens,
      totalTokens: lctx.totalTokens,
      queueWaitMs: lctx.queueWaitMs,
      ttftMs: lctx.ttftMs,
      prefillMs: lctx.prefillMs,
      decodeMs: lctx.decodeMs,
      prefillTokens: lctx.prefillTokens,
      decodeTokens: lctx.decodeTokens,
      totalMs: lctx.totalMs ?? 0,
      admission: lctx.admission,
      energyKwh: lctx.energyKwh,
      energyShareMs: lctx.energyShareMs,
      workloadSurface: lctx.workloadSurface ?? null,
      client: lctx.tier === "owner" ? (lctx.client ?? null) : null,
    });
  }
  if (logThis) defaultLogger.log({ event: "gateway_request", ...lctx });
}

export function normalizeLoggedRoute(method: string, path: string): string {
  if (/^\/v1\/api-keys\/[^/]*\/usage$/.test(path)) return "/v1/api-keys/:id/usage";
  if (path.startsWith("/delegate/jobs/")) return "/delegate/jobs/:id";
  if (path.startsWith("/execution-feedback/")) return "/execution-feedback/:handle";
  // INFER-627: the model segment of a prompt-utility path never enters the logs, even when refused early.
  const utility = /^\/v1\/models\/[^/]*\/(apply-template|tokenize)$/.exec(path);
  if (utility !== null) return `/v1/models/:model/${utility[1]}`;
  // INFER-562: job ids never enter the access log.
  if (path.startsWith("/v1/render/")) return matchRenderRoute(method, path)?.route ?? "/v1/render/*";
  if (path.startsWith("/ledger/")) {
    if (method === "PUT" && path.endsWith(REVIEWER_USEFULNESS_ROUTE_SUFFIX)) {
      return "/ledger/:id/reviewer-usefulness";
    }
    const rawId = path.slice("/ledger/".length);
    if (method === "GET" && rawId.length > 0 && !rawId.includes("/")) return "/ledger/:id";
  }
  return path;
}
