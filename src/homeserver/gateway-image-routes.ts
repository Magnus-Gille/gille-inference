import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { AdmissionRejected, type AdmissionController, type Lane } from "./admission.js";
import type { HomeserverConfig } from "./config.js";
import { makeError, sendError, toBusyReason } from "./errors.js";
import type { LogCtx, PrincipalContext } from "./gateway.js";
import {
  cancelImageJob,
  getImageJob,
  submitImageJob,
  type ImageJobSubmission,
} from "./image-jobs.js";
import { isImageRequestError, parseImageRequest } from "./image-request.js";
import { generateImages, ImageSidecarError } from "./image-sidecar.js";
import { lookupActiveKeyByAlias, reconcileCredits, reserveCredits } from "./keystore.js";
import { inflightInc, recordAdmissionRejection, recordImagesGenerated, recordRateLimited } from "./metrics.js";
import { recordOwnerRequest, shouldCaptureOwnerContent } from "./owner-log.js";
import { checkQuota, recordUsage, type QuotaReservation } from "./quota.js";
import { describeQuotaFailure } from "./quota-error.js";

export interface ImageRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  cfg: HomeserverConfig;
  controller: AdmissionController;
  path: string;
  method: string;
  principal: PrincipalContext;
  lctx: LogCtx;
  readBody: (req: IncomingMessage) => Promise<string>;
  isBodyTooLargeError: (err: unknown) => boolean;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  decodePathSegmentOrSend: (raw: string, res: ServerResponse, lctx: LogCtx) => string | null;
  extractOwnerClientLabel: (headers: IncomingHttpHeaders, tier: string) => string | null;
  keyInflight: (alias: string) => number;
  incInflight: (alias: string) => void;
  startEnergy: (lctx: LogCtx) => void;
  settlePostAdmissionUsage: (input: {
    release: () => void;
    principal: Pick<PrincipalContext, "alias" | "tier" | "keyHash">;
    node?: "m5" | "orin";
    quotaUsage: number;
    quotaReservation: QuotaReservation;
    creditReserved: boolean;
    reservedCredits: number;
    actualCredits: number;
  }) => void;
}

// ─── Image generation (OpenAI /v1/images/generations) ─────────────────────────────────

/**
 * Handle POST /v1/images/generations (text→image).
 *
 * Self-meters like the audio path (reserve worst-case credits → quota → admission → dispatch →
 * reconcile), but with a tier split:
 *   • fast tier  → SYNCHRONOUS: acquire a GPU slot, block on the sidecar, return {created, data}.
 *   • bal/high   → ASYNC: reserve credits+quota, enqueue a job, return 202. The single-slot worker
 *     then acquires admission, dispatches, and OWNS the reconcile/refund from there.
 *
 * Inert when HOMESERVER_IMAGE_URL is unset → 404 (so merging the code changes nothing on a box).
 */
async function handleImageGeneration(deps: ImageRouteDeps): Promise<void> {
  const {
    req,
    res,
    cfg,
    controller,
    principal,
    lctx,
    readBody,
    isBodyTooLargeError,
    sendJson,
    extractOwnerClientLabel,
    keyInflight,
    incInflight,
    startEnergy,
    settlePostAdmissionUsage,
  } = deps;
  if (cfg.imageUrl === "") {
    lctx.status = 404;
    lctx.outcome = "not_found";
    lctx.errorClass = "not_found";
    sendError(res, makeError("not_found", { message: "Image generation is not enabled on this server." }));
    return;
  }

  let raw: string;
  try {
    raw = await readBody(req);
  } catch (err) {
    if (isBodyTooLargeError(err)) {
      lctx.status = 413;
      lctx.outcome = "payload_too_large";
      lctx.errorClass = "payload_too_large";
      sendError(res, makeError("payload_too_large"));
      return;
    }
    throw err;
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { message: "Request body must be valid JSON." }));
    return;
  }

  const parsed = parseImageRequest(json, cfg, principal.modelAllowList);
  if (isImageRequestError(parsed)) {
    lctx.status = parsed.error.status;
    lctx.outcome = parsed.error.status === 403 ? "forbidden" : "bad_request";
    lctx.errorClass = parsed.error.class;
    sendError(res, makeError(parsed.error.class, { param: parsed.error.param, message: parsed.error.message }));
    return;
  }
  lctx.model = parsed.model;

  // Bench/maintenance mode (#108): refuse GUEST image work outright. This covers the ASYNC
  // (balanced/high) path — which otherwise returns 202 and runs later on the shared GPU slot,
  // bypassing the admission gate — as well as the sync path. Exclusive windows (including
  // the startup fence) refuse owner submissions too, before credit/quota reservation or queueing.
  // Guest-only maintenance keeps the existing owner behavior. Same server_busy envelope and
  // maintenance Retry-After as chat/audio admission rejection.
  const maintenance = controller.snapshot();
  // INFER-700: an image job takes a GPU slot and names no llama-swap model, so a hold refuses it at
  // submission, async jobs included. Jobs already queued wait in the worker. Read once, so that a
  // hold ending here leaves the guest fence in force.
  const holdRefusal = maintenance.maintenanceScope === "exclusive" ? null : controller.modelHoldRefusal();
  if (holdRefusal === null && maintenance.maintenanceMode
    && (maintenance.maintenanceScope === "exclusive" || principal.tier !== "owner")) {
    const retryAfterSeconds = cfg.maintenanceRetryAfterSeconds;
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "server_busy";
    lctx.retryAfterS = retryAfterSeconds;
    lctx.admission = "busy";
    recordAdmissionRejection(principal.tier);
    controller.recordRejection("maintenance");
    sendError(res, makeError("server_busy", { retryAfterSeconds, busyReason: "maintenance" }));
    return;
  }
  if (holdRefusal !== null) {
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "server_busy";
    lctx.retryAfterS = holdRefusal.retryAfterSeconds;
    lctx.admission = "busy";
    recordAdmissionRejection(principal.tier);
    controller.recordRejection("model_hold");
    sendError(res, makeError("server_busy", { message: holdRefusal.clientMessage, retryAfterSeconds: holdRefusal.retryAfterSeconds, busyReason: "model_hold" }));
    return;
  }

  // ── Reserve worst-case credits up-front (mirror audio): n × per-image price, atomically against
  //    the lifetime cap. A near-cap key is refused 402 BEFORE any work runs. ──
  const creditsPerImage = cfg.imageCreditsPerImage[parsed.tier];
  const worstCaseCost = parsed.n * creditsPerImage;
  const capped = principal.keyHash !== null && principal.creditLimit > 0;
  let creditReserved = false;
  if (capped) {
    if (!reserveCredits(principal.keyHash!, worstCaseCost).ok) {
      lctx.status = 402;
      lctx.outcome = "credits_exhausted";
      lctx.errorClass = "credits_exhausted";
      sendError(res, makeError("credits_exhausted"));
      return;
    }
    creditReserved = true;
  }
  const releaseReserve = (): void => {
    if (creditReserved) {
      reconcileCredits(principal.keyHash!, worstCaseCost, 0);
      creditReserved = false;
    }
  };

  // ── Quota: meter n IMAGE UNITS through the same path audio meters seconds (1 request vs RPM,
  //    n units vs the TPM-style budget). Reconciled to the delivered count after the call. ──
  const q = checkQuota(principal.alias, principal.limits, parsed.n);
  if (!q.ok) {
    releaseReserve();
    const failure = describeQuotaFailure(q, parsed.n, principal, "image_units");
    lctx.status = 429;
    lctx.outcome = "rate_limited";
    lctx.errorClass = "rate_limit_exceeded";
    lctx.retryAfterS = q.retryAfterSeconds;
    lctx.admission = "n/a";
    recordRateLimited("quota");
    sendError(
      res,
      makeError("rate_limit_exceeded", {
        retryAfterSeconds: q.retryAfterSeconds,
        message: failure.message,
        quota: failure.quota,
        rateLimit: failure.rateLimit,
      })
    );
    return;
  }

  const ownerCapture =
    shouldCaptureOwnerContent(cfg.ownerRequestLog, principal);
  const backendModel = cfg.imageBackendModels[parsed.tier];

  // ── Async (balanced/high): hand to the worker; it owns the reconcile/refund from here. ──
  if (!parsed.sync) {
    try {
      const sub: ImageJobSubmission = {
        parsed,
        alias: principal.alias,
        keyHash: principal.keyHash,
        lane: principal.tier as "owner" | "guest",
        creditsReserved: creditReserved ? worstCaseCost : 0,
        capped,
        creditsPerImage,
        quotaReservation: q.reservation,
        backendModel,
        ownerCapture,
        client: extractOwnerClientLabel(req.headers, principal.tier),
      };
      const view = submitImageJob(controller, sub);
      // The worker counts the delivered units on completion; don't double-count on the submit row.
      lctx.status = 202;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      sendJson(res, 202, {
        id: view.id,
        status: view.status,
        model: view.model,
        n: view.n,
        created: view.created,
        expires_at: view.expiresAt,
      });
    } catch (err) {
      // Scheduling failed before the job was persisted → refund everything.
      releaseReserve();
      recordUsage(principal.alias, 0, Date.now(), q.reservation);
      console.error("[gateway] image job submission failed:", err);
      lctx.status = 500;
      lctx.outcome = "error";
      lctx.errorClass = "internal_error";
      sendError(res, makeError("internal_error"));
    }
    return;
  }

  // ── Sync (fast): acquire a GPU slot (owner preempts guest), dispatch, reconcile in finally. ──
  const admitStart = Date.now();
  let release: () => void;
  try {
    release = await controller.acquire({
      lane: principal.tier as Lane,
      requestedModel: backendModel,
      keyMaxParallel: principal.maxParallel,
      keyInflight: keyInflight(principal.alias),
      keyId: principal.alias,
      route: "image",
      client: extractOwnerClientLabel(req.headers, principal.tier),
      ...(principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}),
      displayModel: parsed.model,
    });
    const waited = Date.now() - admitStart;
    lctx.queueWaitMs = waited > 5 ? waited : null;
    lctx.admission = "admitted";
    startEnergy(lctx);
  } catch (err) {
    if (err instanceof AdmissionRejected) {
      releaseReserve();
      recordUsage(principal.alias, 0, Date.now(), q.reservation);
      lctx.status = 503;
      lctx.outcome = "busy";
      lctx.errorClass = "server_busy";
      lctx.retryAfterS = err.retryAfterSeconds;
      lctx.admission = "busy";
      recordAdmissionRejection(principal.tier);
      sendError(res, makeError("server_busy", { message: err.clientMessage, retryAfterSeconds: err.retryAfterSeconds, busyReason: toBusyReason(err.reason) }));
      return;
    }
    releaseReserve();
    recordUsage(principal.alias, 0, Date.now(), q.reservation);
    throw err;
  }

  incInflight(principal.alias);
  inflightInc(principal.tier);
  const callStart = Date.now();
  let delivered = 0;
  let actualCost = 0;
  try {
    let b64: string[];
    try {
      b64 = await generateImages(
        cfg.imageUrl,
        { prompt: parsed.prompt, model: backendModel, n: parsed.n, size: parsed.size },
        cfg.imageJobTimeoutMs
      );
    } catch (err) {
      if (err instanceof ImageSidecarError) {
        if (err.kind === "upstream_timeout") {
          lctx.status = 504;
          lctx.outcome = "upstream_timeout";
          lctx.errorClass = "upstream_timeout";
          sendError(res, makeError("upstream_timeout", { retryAfterSeconds: cfg.busyRetryAfterSeconds }));
          return;
        }
        lctx.status = 502;
        lctx.outcome = "upstream_unavailable";
        lctx.errorClass = "upstream_unavailable";
        sendError(res, makeError("upstream_unavailable"));
        return;
      }
      throw err;
    }

    delivered = b64.length;
    actualCost = delivered * creditsPerImage;
    lctx.totalTokens = delivered;
    lctx.creditsCharged = actualCost;
    lctx.status = 200;
    lctx.outcome = "ok";
    recordImagesGenerated(parsed.model, delivered);
    if (ownerCapture) {
      recordOwnerRequest({
        alias: principal.alias,
        model: parsed.model,
        route: "image",
        messagesJson: JSON.stringify({ prompt: parsed.prompt, size: parsed.size, n: parsed.n }),
        completion: `${delivered} image(s) generated`,
        promptTokens: null,
        completionTokens: null,
        latencyMs: Date.now() - callStart,
        tokPerSec: null,
        outcome: "ok",
      });
    }
    sendJson(res, 200, { created: Math.floor(callStart / 1000), data: b64.map((s) => ({ b64_json: s })) });
  } finally {
    settlePostAdmissionUsage({
      release,
      principal,
      quotaUsage: delivered,
      quotaReservation: q.reservation,
      creditReserved,
      reservedCredits: worstCaseCost,
      actualCredits: actualCost,
    });
  }
}

/**
 * GET /v1/images/generations/jobs/{id} — poll an async job. Scoped to the creator; a non-owner /
 * unknown id returns a bare 404 (no enumeration oracle).
 */
function handleImageJobGet(
  res: ServerResponse,
  principal: PrincipalContext,
  id: string,
  lctx: LogCtx,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
): void {
  lctx.route = "/v1/images/generations/jobs/:id";
  const view = getImageJob(id, { keyHash: principal.keyHash, alias: principal.alias });
  if (!view) {
    lctx.status = 404;
    lctx.outcome = "not_found";
    lctx.errorClass = "not_found";
    sendError(res, makeError("not_found", { message: "No such image job." }));
    return;
  }
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
  lctx.model = view.model;
  sendJson(res, 200, {
    id: view.id,
    status: view.status,
    model: view.model,
    n: view.n,
    created: view.created,
    expires_at: view.expiresAt,
    error: view.errorClass ? { code: view.errorClass } : undefined,
    data: view.data,
  });
}

/** DELETE /v1/images/generations/jobs/{id} — cancel + refund, idempotent. Scoped to the creator. */
function handleImageJobCancel(
  res: ServerResponse,
  controller: AdmissionController,
  principal: PrincipalContext,
  id: string,
  lctx: LogCtx,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
): void {
  lctx.route = "/v1/images/generations/jobs/:id";
  const out = cancelImageJob(controller, id, { keyHash: principal.keyHash, alias: principal.alias });
  if (!out.found) {
    lctx.status = 404;
    lctx.outcome = "not_found";
    lctx.errorClass = "not_found";
    sendError(res, makeError("not_found", { message: "No such image job." }));
    return;
  }
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
  sendJson(res, 200, { id, status: out.status ?? "cancelled" });
}

/**
 * Handles image generation routes (`/v1/images/generations` and `/v1/images/generations/jobs/:id`)
 * extracted from `src/homeserver/gateway.ts` (INFER-712 stage 6).
 *
 * Returns `true` if a route matched and was handled; `false` otherwise.
 */
export async function tryHandleImageRoute(deps: ImageRouteDeps): Promise<boolean> {
  const { path, method, res, controller, principal, lctx, decodePathSegmentOrSend, sendJson } = deps;
  if (path === "/v1/images/generations" && method === "POST") {
    await handleImageGeneration(deps);
    return true;
  }
  const jobMatch = /^\/v1\/images\/generations\/jobs\/([^/]+)$/.exec(path);
  if (jobMatch) {
    lctx.route = "/v1/images/generations/jobs/:id";
    const jobId = decodePathSegmentOrSend(jobMatch[1]!, res, lctx);
    if (jobId === null) return true;
    if (method === "GET") {
      handleImageJobGet(res, principal, jobId, lctx, sendJson);
      return true;
    }
    if (method === "DELETE") {
      handleImageJobCancel(res, controller, principal, jobId, lctx, sendJson);
      return true;
    }
  }
  return false;
}
