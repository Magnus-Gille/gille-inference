import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { AdmissionController } from "./admission.js";
import type { HomeserverConfig } from "./config.js";
import type { LogCtx, MeteredResult, PrincipalContext } from "./gateway.js";
import type { HostMemoryAdmissionDeps } from "./host-memory-admission.js";
import { canonicalizeModelTrusted } from "./catalogue.js";
import {
  EMBEDDING_MODEL_ID,
  EmbeddingRequestError,
  embeddingTokenReservation,
  parseEmbeddingBody,
  type EmbeddingRequest,
} from "./embedding-request.js";
import { makeError, sendError } from "./errors.js";
import { evalCpuRunning, evalCpuSocketPath } from "./eval-cpu-lane.js";
import { recordRateLimited } from "./metrics.js";
import { modelFailureBackoffFor } from "./model-failure-backoff-state.js";
import { matchPromptUtilityRoute, runPromptUtility } from "./prompt-utils.js";
import { describeQuotaFailure } from "./quota-error.js";
import { residentLaneFor } from "./resident-lane.js";
import {
  SYSTEMONE_MAX_BODY_BYTES,
  SystemOneRequestError,
  parseSystemOneBody,
  systemOneTokenReservation,
  type SystemOneRequest,
} from "./systemone-request.js";

export interface UtilityInferenceRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  cfg: HomeserverConfig;
  path: string;
  method: string;
  principal: PrincipalContext;
  lctx: LogCtx;
  controller: AdmissionController;
  hostMemoryDeps: HostMemoryAdmissionDeps;
  embeddingInFlight: WeakSet<AdmissionController>;
  mcpKeyInflight: { inc(alias: string): void; dec(alias: string): void; current(alias: string): number };
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<string>;
  isBodyTooLargeError: (err: unknown) => boolean;
  decodePathSegmentOrSend: (raw: string, res: ServerResponse, lctx: LogCtx) => string | null;
  systemOneGranted: (principal: PrincipalContext, model: string) => boolean;
  embeddingGranted: (principal: PrincipalContext, model: string) => boolean;
  evalLaneController: (controller: AdmissionController, cfg: HomeserverConfig) => AdmissionController;
  extractOwnerClientLabel: (headers: IncomingHttpHeaders, tier: string) => string | null;
  admitAndMeterLogged: (
    res: ServerResponse,
    controller: AdmissionController,
    principal: PrincipalContext,
    model: string | null,
    estimatedTokens: number,
    lctx: LogCtx,
    work: () => Promise<MeteredResult>,
    surface?: "chat" | "embedding" | "systemone",
    admissionRoute?: string,
    clientLabel?: string | null,
  ) => Promise<void>;
  handleSystemOneProxy: (
    parsed: SystemOneRequest,
    res: ServerResponse,
    cfg: HomeserverConfig,
    lctx: LogCtx,
    hostMemoryDeps: HostMemoryAdmissionDeps,
  ) => Promise<MeteredResult>;
  handleEmbeddingProxy: (
    parsed: EmbeddingRequest,
    res: ServerResponse,
    cfg: HomeserverConfig,
    lctx: LogCtx,
  ) => Promise<MeteredResult>;
}

/**
 * Handles specialized non-chat inference & prompt-utility routes extracted from
 * `src/homeserver/gateway.ts` (INFER-712 stage 5):
 *   - POST /v1/systemone
 *   - POST /v1/embeddings
 *   - POST /v1/models/:model/apply-template | /tokenize
 *
 * Returns `true` if a route matched and was handled; `false` otherwise.
 */
export async function tryHandleUtilityInferenceRoute(deps: UtilityInferenceRouteDeps): Promise<boolean> {
  const {
    req,
    res,
    cfg,
    path,
    method,
    principal,
    lctx,
    controller,
    hostMemoryDeps,
    embeddingInFlight,
    mcpKeyInflight,
    readBody,
    isBodyTooLargeError,
    decodePathSegmentOrSend,
    systemOneGranted,
    embeddingGranted,
    evalLaneController,
    extractOwnerClientLabel,
    admitAndMeterLogged,
    handleSystemOneProxy,
    handleEmbeddingProxy,
  } = deps;

  if (path === "/v1/systemone" && method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    const raw = await readBody(req, SYSTEMONE_MAX_BODY_BYTES);
    let parsed: SystemOneRequest;
    try {
      parsed = parseSystemOneBody(raw);
    } catch (err) {
      if (!(err instanceof SystemOneRequestError)) throw err;
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", { param: err.param, message: err.message }));
      return true;
    }
    if (!systemOneGranted(principal, parsed.model)) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "model_not_allowed";
      lctx.admission = "n/a";
      sendError(res, makeError("model_not_allowed", { param: "model" }));
      return true;
    }
    lctx.model = cfg.systemOneModels.includes(parsed.model) ? parsed.model : "unknown";
    if (!cfg.systemOneModels.includes(parsed.model)) {
      lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "model_not_found";
      sendError(res, makeError("model_not_found")); return true;
    }
    const estimatedTokens = systemOneTokenReservation(parsed);
    if ((principal.limits.tpm > 0 && estimatedTokens > principal.limits.tpm) ||
        (principal.limits.dailyTokenBudget > 0 && estimatedTokens > principal.limits.dailyTokenBudget)) {
      lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "request_exceeds_quota";
      lctx.admission = "n/a"; sendError(res, makeError("request_exceeds_quota")); return true;
    }
    // INFER-803: a stopped sidecar stays down until the owner starts it. Say so before the failure
    // cooldown and the memory check, whose answers would invite retries. In an exclusive window the
    // owner may be starting it right now: admission then answers with its maintenance Retry-After.
    const evalSocket = evalCpuSocketPath(cfg.evalCpuModels ?? [], parsed.model);
    if (evalSocket !== null && controller.maintenanceScopeNow() !== "exclusive" && !evalCpuRunning(evalSocket)) {
      lctx.status = 502; lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable"; lctx.admission = "n/a";
      sendError(res, makeError("upstream_unavailable", {
        message: "This evaluation model is not running on the M5. Retrying will not help until the operator starts it.",
        upstreamReason: "connection_failed",
      }));
      return true;
    }
    const failureBackoff = modelFailureBackoffFor(controller, principal, cfg.systemOneModels);
    const backoff = failureBackoff?.observe(parsed.model);
    if (backoff) {
      lctx.status = 503; lctx.outcome = "model_temporarily_unavailable";
      lctx.errorClass = "model_temporarily_unavailable"; lctx.admission = "n/a";
      sendError(res, makeError("model_temporarily_unavailable", { retryAfterSeconds: backoff.retry_after_seconds,
        backoff: { scope: "key_model", retry_after_seconds: backoff.retry_after_seconds, unavailable_until: backoff.unavailable_until } }));
      return true;
    }
    const laneController = evalSocket !== null
      ? evalLaneController(controller, cfg) : residentLaneFor(controller, cfg, parsed.model) ?? controller;
    await admitAndMeterLogged(res, laneController, principal, parsed.model, estimatedTokens, lctx,
      () => handleSystemOneProxy(parsed, res, cfg, lctx, hostMemoryDeps), "systemone", undefined,
      extractOwnerClientLabel(req.headers, principal.tier));
    if (lctx.outcome === "upstream_unavailable") failureBackoff?.recordFailure(parsed.model, "upstream_unavailable");
    else if (lctx.outcome === "upstream_timeout") failureBackoff?.recordFailure(parsed.model, "upstream_timeout");
    else if (lctx.outcome === "ok") failureBackoff?.recordSuccess(parsed.model);
    return true;
  }

  if (path === "/v1/embeddings" && method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    if (!embeddingGranted(principal, EMBEDDING_MODEL_ID)) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "model_not_allowed";
      lctx.admission = "n/a";
      sendError(res, makeError("model_not_allowed", { param: "model" }));
      return true;
    }
    let rawEmbeddingBody: string;
    try {
      rawEmbeddingBody = await readBody(req, cfg.embeddingMediaEnabled ? 8 * 1024 * 1024 : 32 * 1024);
    } catch (err) {
      if (!isBodyTooLargeError(err)) throw err;
      lctx.status = 413;
      lctx.outcome = "bad_request";
      lctx.errorClass = "payload_too_large";
      sendError(res, makeError("payload_too_large"));
      return true;
    }
    if (embeddingInFlight.has(controller)) {
      lctx.status = 503;
      lctx.outcome = "busy";
      lctx.errorClass = "server_busy";
      lctx.retryAfterS = cfg.busyRetryAfterSeconds;
      lctx.admission = "busy";
      controller.recordRejection("lane_busy");
      sendError(res, makeError("server_busy", { retryAfterSeconds: cfg.busyRetryAfterSeconds, busyReason: "lane_busy" }));
      return true;
    }
    embeddingInFlight.add(controller);
    try {
      let parsed: EmbeddingRequest;
      try {
        parsed = parseEmbeddingBody(rawEmbeddingBody, cfg.embeddingMediaEnabled);
      } catch (err) {
        if (!(err instanceof EmbeddingRequestError)) throw err;
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { param: err.param, message: err.message }));
        return true;
      }
      if (!cfg.embeddingModels.includes(parsed.model) || cfg.embeddingBaseUrl === "") {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "model_not_found";
        lctx.admission = "n/a";
        sendError(res, makeError("model_not_found", { param: "model" }));
        return true;
      }
      lctx.model = cfg.embeddingModels.includes(parsed.model) ? parsed.model : "unknown";
      await admitAndMeterLogged(res, controller, principal, parsed.model,
        embeddingTokenReservation(parsed), lctx,
        () => handleEmbeddingProxy(parsed, res, cfg, lctx), "embedding", undefined,
        extractOwnerClientLabel(req.headers, principal.tier));
    } finally {
      embeddingInFlight.delete(controller);
    }
    return true;
  }

  const promptUtility = method === "POST" ? matchPromptUtilityRoute(path) : null;
  if (promptUtility !== null) {
    lctx.route = `/v1/models/:model/${promptUtility.kind}`;
    lctx.admission = "n/a";
    const utilityModel = decodePathSegmentOrSend(promptUtility.rawModel, res, lctx);
    if (utilityModel === null) return true;
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      if (err instanceof SyntaxError) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { message: "The request body must be JSON." }));
        return true;
      }
      throw err;
    }
    const clientGone = new AbortController();
    res.on("close", () => { if (!res.writableEnded) clientGone.abort(); });
    const outcome = await runPromptUtility(promptUtility.kind, utilityModel, body, {
      cfg, principal, controller, hostMemoryAdmission: hostMemoryDeps, inflight: mcpKeyInflight, clientClosed: clientGone.signal,
      client: extractOwnerClientLabel(req.headers, principal.tier),
    });
    if (outcome.ok) {
      lctx.model = canonicalizeModelTrusted(utilityModel, principal.modelAllowList);
      lctx.status = 200; lctx.outcome = "ok";
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "private, no-store" });
      res.end(JSON.stringify(outcome.body));
      return true;
    }
    lctx.errorClass = outcome.code;
    if (outcome.code === "client_closed") {
      lctx.status = 499; lctx.outcome = "client_closed";
      if (!res.writableEnded) res.end();
      return true;
    }
    if (outcome.retryAfterSeconds !== undefined) lctx.retryAfterS = outcome.retryAfterSeconds;
    const quotaFailure = outcome.quota === undefined ? null : describeQuotaFailure(outcome.quota, 0, principal);
    if (quotaFailure !== null) recordRateLimited("quota");
    const env = makeError(outcome.code, {
      message: quotaFailure?.message ?? outcome.message,
      ...(outcome.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: outcome.retryAfterSeconds }),
      ...(outcome.busyReason === undefined ? {} : { busyReason: outcome.busyReason }),
      ...(quotaFailure === null ? {} : { quota: quotaFailure.quota, rateLimit: quotaFailure.rateLimit }),
    });
    lctx.status = env.status; lctx.outcome = env.status === 429 ? "rate_limited" : env.status >= 500 ? "error" : "bad_request";
    sendError(res, env);
    return true;
  }

  return false;
}
