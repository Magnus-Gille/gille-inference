import type { ServerResponse } from "node:http";
import { getDb } from "../db.js";
import { AdmissionController } from "./admission.js";
import type { HomeserverConfig } from "./config.js";
import { queryHostEnergy } from "./energy.js";
import { parseUsagePeriod, queryApiKeyUsage } from "./energy-usage.js";
import { makeError, sendError, type ErrorCode } from "./errors.js";
import { sendJson } from "./gateway-http-utils.js";
import type { PrincipalContext } from "./gateway-principal.js";
import type { LogCtx } from "./gateway-telemetry.js";
import { readAttestation, readRootOwnedFile, type PublishedAttestation } from "./grant-only-models.js";
import { quotaScopeForPrincipal } from "./quota-error.js";

/** Estimate request token cost: prompt chars/4 + the (capped) max_tokens reservation. */
export function estimateTokens(rawBody: string, effectiveMax: number): number {
  return Math.ceil(rawBody.length / 4) + effectiveMax;
}

export interface ParsedChatBody {
  obj: Record<string, unknown>;
  model: string | null;
  requestedMax: number | null;
  stream: boolean;
  node: unknown;
}

export function parseChatBody(raw: string): ParsedChatBody {
  const obj = JSON.parse(raw) as Record<string, unknown>;
  const model = typeof obj["model"] === "string" ? (obj["model"] as string) : null;
  // INFER-678: `max_completion_tokens` is OpenAI's current name for the same cap and what pi sends by
  // default. Ignoring it silently replaced the caller's limit with the fleet default.
  const mt = obj["max_tokens"] ?? obj["maxTokens"] ?? obj["max_completion_tokens"];
  const requestedMax = typeof mt === "number" ? mt : null;
  const stream = obj["stream"] === true;
  return { obj, model, requestedMax, stream, node: obj["node"] };
}

export function gatewayTraceTaskType(route: string): string {
  if (route === "/delegate") return "delegation";
  if (route === "/v1/chat/completions") return "chat";
  if (route === "/mcp") return "mcp";
  return "gateway";
}

export function gatewayReadinessOutcome(status: number | null, outcome: string): "ok" | "degraded" | "failed" | "unknown" {
  if (outcome === "client_closed") return "unknown";
  if (outcome === "bad_request" || outcome === "forbidden" || outcome === "credits_exhausted") return "unknown";
  if (outcome === "busy" || outcome === "rate_limited" || outcome === "memory_refused") return "degraded";
  if (
    outcome === "stream_failed"
    || outcome === "degenerate"
    || outcome === "upstream_timeout"
    || outcome === "upstream_unavailable"
    || outcome === "upstream_model_mismatch"
    || outcome === "error"
  ) {
    return "failed";
  }
  if (status === null) return "unknown";
  if (status !== null && status >= 200 && status < 400) return "ok";
  if (status >= 500) return "failed";
  return "unknown";
}

export function traceErrorClassForOutcome(outcome: string, errorClass: string | null): string | undefined {
  return errorClass ?? (outcome === "error" ? "internal_error" : undefined);
}

/**
 * INFER-597: the CPU eval lane's own admission controller, one per main controller. It has its own
 * slots (the lane never takes the serial GPU slot) and follows the main controller's maintenance
 * fence, so an exclusive window or guest maintenance closes it too.
 */
export function readEvalAttestation(cfg: HomeserverConfig, model: string): PublishedAttestation | null {
  return readAttestation(cfg.modelAttestationDir ?? "", model, Date.now,
    (dir, file) => readRootOwnedFile(dir, file, cfg.modelAttestationOwnerUid ?? 0));
}

const evalLaneControllers = new WeakMap<AdmissionController, AdmissionController>();
export function evalLaneController(controller: AdmissionController, cfg: HomeserverConfig): AdmissionController {
  let lane = evalLaneControllers.get(controller);
  if (lane === undefined) {
    lane = new AdmissionController({
      laneName: "eval_cpu",
      maxInflight: cfg.evalCpuMaxInflight ?? 4,
      // Owners wait briefly for a CPU slot; guests get 503 at the cap, as on the main lane.
      ownerQueueMaxMs: Math.min(cfg.ownerQueueMaxMs, 30_000),
      retryAfterAtCapSeconds: cfg.busyRetryAfterSeconds,
      maintenanceRetryAfterSeconds: cfg.maintenanceRetryAfterSeconds,
      maintenanceSource: controller,
    });
    evalLaneControllers.set(controller, lane);
  }
  return lane;
}

/**
 * Percent-decode a raw `:id`/`:alias` path segment. decodeURIComponent throws a URIError on
 * malformed percent-encoding (e.g. a bare '%' or an incomplete escape) — without this guard
 * that surfaced as an unhandled 500 instead of a 400 (#229). On failure this writes the
 * invalid_request_error response itself (400 — malformed input is a client error, not a
 * missing-resource 404) and updates lctx; callers just check for null and return.
 */
export function decodePathSegmentOrSend(raw: string, res: ServerResponse, lctx: LogCtx): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    lctx.admission = "n/a";
    sendError(
      res,
      makeError("invalid_request_error", { message: "Malformed percent-encoding in the URL path." })
    );
    return null;
  }
}

/**
 * INFER-747: one key's requests, tokens and energy. A key reads only itself (`me` or its own alias);
 * any other id is answered as unknown, so aliases cannot be probed. An admin key reads every key and
 * also gets the host total, which includes the energy that no request accounts for.
 */
export function handleApiKeyUsage(
  path: string,
  params: URLSearchParams,
  res: ServerResponse,
  cfg: HomeserverConfig,
  principal: PrincipalContext,
  lctx: LogCtx,
): void {
  lctx.admission = "n/a";
  const refuse = (code: ErrorCode, message: string, param: string | null, status?: number): void => {
    const envelope = makeError(code, { message, param });
    if (status !== undefined) envelope.status = status;
    lctx.status = envelope.status;
    lctx.outcome = "bad_request";
    lctx.errorClass = code;
    sendError(res, envelope);
  };
  const id = decodePathSegmentOrSend(path.split("/")[3]!, res, lctx);
  if (id === null) return;
  const own = id === "me" || id === principal.alias;
  if (!own && !principal.isAdmin) {
    refuse("invalid_request_error", "Unknown API key. Use 'me' for the key you sign in with.", "id", 404);
    return;
  }
  // A shared static key has several users; none of them may see the others' use.
  if (!principal.isAdmin && quotaScopeForPrincipal(principal) !== "key") {
    refuse("route_not_allowed", "Usage is not available for a shared key.", null);
    return;
  }
  const period = parseUsagePeriod(params);
  if (!period.ok) {
    refuse("invalid_request_error", period.message, null, period.status);
    return;
  }
  if (cfg.requestLog !== "on") {
    refuse("upstream_unavailable", "Usage is not recorded on this gateway.", null, 503);
    return;
  }
  const subject = own ? { alias: principal.alias, keyHash: principal.keyHash } : { alias: id, keyHash: null };
  const usage = queryApiKeyUsage(getDb(), subject, period, cfg.energy);
  res.setHeader("cache-control", "no-store");
  sendJson(res, 200, principal.isAdmin
    ? { ...usage, host: { daily: queryHostEnergy(period.startDate, period.endDate) } } : usage);
  lctx.status = 200;
  lctx.outcome = "ok";
}

/** INFER-573: comma-separated `X-M5-Client-Features` tokens (bounded, lower-case, no content). */
export function parseClientFeatures(raw: string | string[] | undefined): string[] {
  const text = Array.isArray(raw) ? raw.join(",") : raw;
  if (typeof text !== "string" || text.length > 256) return [];
  return text.split(",").map((part) => part.trim().toLowerCase()).filter((part) => /^[a-z0-9-]{1,32}$/.test(part)).slice(0, 8);
}
