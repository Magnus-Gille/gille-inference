import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { AdmissionRejected, MAINTENANCE_RETRY_AFTER_DEFAULT, type AdmissionController, type Lane } from "./admission.js";
import { clampMaxTokensForModel, type HomeserverConfig } from "./config.js";
import { reserveCreditsAndQuota } from "./credit-quota-reservation.js";
import {
  getDelegateJob,
  getDelegateJobByAdmission,
  type DelegateJobQueue,
  type DelegateJobRunner,
  type DelegateJobSubmission,
  type DelegateJobUsage,
} from "./delegate-jobs.js";
import { makeError, sendError } from "./errors.js";
import { executionFeedbackOwner, type ExecutionFeedbackOwner } from "./execution-feedback.js";
import type { JsonSink, LogCtx, MeteredResult, PrincipalContext } from "./gateway.js";
import {
  delegateAdmissionCandidate,
  handleDelegate,
  prepareDelegateRequest,
  sendLearningTaskAdmissionRecovery,
  type DelegateHandlerDeps,
  type DelegateParams,
} from "./gateway-delegate-handlers.js";
import type { HostMemoryAdmissionDeps } from "./host-memory-admission.js";
import { creditsWouldFit, lookupActiveKeyByAlias, lookupActiveKeyByHash, reconcileCredits, type Tier } from "./keystore.js";
import type { LearningTaskAdmission } from "./learning-task-admission-store.js";
import type { LearningTaskCapabilityEpoch } from "./learning-task-contract.js";
import { recordUsage, type QuotaDecision, type QuotaReservation } from "./quota.js";
import { beginGatewayTrace } from "./tracing.js";

/** Collects the one JSON answer a metered handler gives when no client socket is attached. */
class CapturedJsonResponse implements JsonSink {
  statusCode = 0;
  payload = "";
  writeHead(status: number): void {
    this.statusCode = status;
  }
  end(payload = ""): void {
    this.payload = payload;
  }
}

/** How long a job submission waits for the backend to show that it is up. */
const DELEGATE_JOB_BACKEND_PROBE_MS = 1_500;

async function backendAnswers(deps: HostMemoryAdmissionDeps): Promise<boolean> {
  try {
    await deps.getRunning(AbortSignal.timeout(DELEGATE_JOB_BACKEND_PROBE_MS));
    return true;
  } catch {
    return false;
  }
}

export interface DelegateRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  cfg: HomeserverConfig;
  path: string;
  method: string;
  principal: PrincipalContext;
  lctx: LogCtx;
  controller: AdmissionController;
  hostMemoryDeps: HostMemoryAdmissionDeps;
  capabilityEpoch: LearningTaskCapabilityEpoch;
  jobs: DelegateJobQueue | undefined;
  readBody: (req: IncomingMessage, maxBytes?: number, idleMs?: number) => Promise<string>;
  decodePathSegmentOrSend: (raw: string, res: ServerResponse, lctx: LogCtx) => string | null;
  sendJson: DelegateHandlerDeps["sendJson"];
  dropEnergy: DelegateHandlerDeps["dropEnergy"];
  estimateTokens: (rawBody: string, effectiveMax: number) => number;
  sendCreditsExhausted: (res: ServerResponse, lctx: LogCtx) => void;
  sendQuotaRefusal: (
    res: ServerResponse,
    lctx: LogCtx,
    decision: Exclude<QuotaDecision, { ok: true }>,
    estTokens: number,
    principal: PrincipalContext,
  ) => void;
  sendAdmissionBusy: (res: ServerResponse, lctx: LogCtx, tier: Tier, err: AdmissionRejected) => void;
  extractOwnerClientLabel: (headers: IncomingHttpHeaders, tier: string) => string | null;
  getKeyInflight: (alias: string) => number;
  emptyLogCtx: (method: string) => LogCtx;
  traceErrorClassForOutcome: (outcome: string, errorClass: string | null) => string | undefined;
  emitRequestTelemetry: (lctx: LogCtx, cfg: HomeserverConfig, logThis?: boolean) => void;
  runAdmitted: (input: {
    res: JsonSink;
    principal: Pick<PrincipalContext, "alias" | "tier" | "keyHash">;
    lctx: LogCtx;
    surface: "chat" | "systemone" | "embedding";
    handler: () => Promise<MeteredResult>;
    release: () => void;
    reservation: QuotaReservation;
    creditReserved: boolean;
    creditReserve: number;
    settleUsage?: (usage: DelegateJobUsage) => void;
  }) => Promise<void>;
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
}

/**
 * Handles the delegate routes extracted from `src/homeserver/gateway.ts` (INFER-712 stage 10a):
 *   - POST /delegate/jobs
 *   - GET /delegate/jobs/:id
 *   - POST /delegate
 *
 * Returns `true` if a route matched and was handled; `false` otherwise.
 */
export async function tryHandleDelegateRoute(deps: DelegateRouteDeps): Promise<boolean> {
  const { req, res, cfg, path, method, principal, lctx, controller, hostMemoryDeps } = deps;
  const handlerDeps: DelegateHandlerDeps = {
    sendJson: deps.sendJson,
    dropEnergy: deps.dropEnergy,
  };

  if (path === "/delegate/jobs" || path.startsWith("/delegate/jobs/")) {
    await handleDelegateJobRoute(req, res, method, path, deps, handlerDeps);
    return true;
  }

  if (path === "/delegate" && method === "POST") {
    // /delegate hands an unscoped prompt to the orchestrator, which then picks ANY model —
    // bypassing per-key allow-lists and writing capability-ledger evidence. Until it honours
    // allow-lists and has a narrower write capability, restrict it to admin-scope owner
    // principals. Agent/guest keys are refused before any orchestration runs.
    if (principal.tier !== "owner" || !principal.isAdmin) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "/delegate is restricted to admin-scope owner keys.",
        }),
      );
      return true;
    }
    const raw = await deps.readBody(req);
    const prepared = prepareDelegateRequest(raw, principal, cfg, deps.capabilityEpoch, res, lctx);
    if (prepared === null) return true;
    if (prepared.recovered !== null) {
      sendLearningTaskAdmissionRecovery(res, lctx, prepared.recovered, deps.sendJson);
      return true;
    }
    const parsed = prepared;
    const effectiveMax = clampMaxTokensForModel(
      cfg,
      parsed.params.modelId,
      parsed.requestedMax,
    );
    // /delegate keeps the ordinary ceiling for every tier: its escalation can reach a paid
    // frontier fallback, and its no-inference outcomes are billed at the requested allowance.
    const est = deps.estimateTokens(raw, effectiveMax);
    await deps.admitAndMeterLogged(res, controller, principal, null, est, lctx, () =>
      handleDelegate(
        parsed.params,
        res,
        effectiveMax,
        principal.alias,
        principal.tier === "owner" && principal.keyHash !== null,
        cfg,
        controller,
        lctx,
        executionFeedbackOwner(principal),
        hostMemoryDeps,
        handlerDeps,
      ),
      "chat",
      "delegate",
      deps.extractOwnerClientLabel(req.headers, principal.tier),
    );
    return true;
  }

  return false;
}

/**
 * INFER-63: `POST /delegate/jobs` commits a receipt for stamped `/delegate` work and answers 202
 * before any queue wait, model load or inference; `GET /delegate/jobs/{id}` reads its state and,
 * once finished, the outcome. Same callers, body and orchestration as `POST /delegate`.
 */
async function handleDelegateJobRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  deps: DelegateRouteDeps,
  handlerDeps: DelegateHandlerDeps,
): Promise<void> {
  const { cfg, principal, lctx, jobs } = deps;
  lctx.admission = "n/a";
  const refuse = (
    status: number,
    outcome: string,
    code: "route_not_allowed" | "not_found" | "invalid_request_error",
    message: string,
    param: string | null = null,
  ): void => {
    lctx.status = status;
    lctx.outcome = outcome;
    lctx.errorClass = code;
    sendError(res, makeError(code, { param, message }));
  };
  if (principal.tier !== "owner" || !principal.isAdmin) {
    refuse(403, "forbidden", "route_not_allowed", "/delegate/jobs is restricted to admin-scope owner keys.");
    return;
  }
  // Answers carry the owner's own model output.
  res.setHeader("cache-control", "no-store");
  if (path !== "/delegate/jobs") {
    const id = deps.decodePathSegmentOrSend(path.slice("/delegate/jobs/".length), res, lctx);
    if (id === null) return;
    // Reads stay available when submission is switched off, so an accepted job is never stranded.
    const job = method === "GET" ? getDelegateJob(principal.alias, id) : null;
    if (job === null) {
      refuse(404, "not_found", "not_found", "No such delegate job for this key.");
      return;
    }
    lctx.status = 200;
    deps.sendJson(res, 200, job);
    return;
  }
  if (method !== "POST" || cfg.delegateJobs !== "on" || jobs === undefined) {
    refuse(404, "not_found", "not_found", `No route for ${method} ${path}.`);
    return;
  }
  const raw = await deps.readBody(req);
  const prepared = prepareDelegateRequest(raw, principal, cfg, deps.capabilityEpoch, res, lctx);
  if (prepared === null) return;
  const stamp = prepared.params.learningTaskStamp;
  const fingerprint = prepared.params.learningTaskObservedFingerprint;
  if (stamp === undefined || fingerprint === undefined) {
    refuse(
      400,
      "bad_request",
      "invalid_request_error",
      "POST /delegate/jobs requires a 'learningTaskStamp'; its identity is what makes a retry safe.",
      "learningTaskStamp",
    );
    return;
  }
  if (prepared.recovered !== null) {
    sendDelegateJobReplay(res, lctx, prepared.recovered, deps.sendJson);
    return;
  }

  // Everything that can refuse the job is checked before the receipt exists.
  if (principal.modelAllowList.length > 0) {
    refuse(
      403,
      "forbidden",
      "route_not_allowed",
      "/delegate/jobs may pick any model, so it needs a key without a model allow-list.",
    );
    return;
  }
  const effectiveMax = clampMaxTokensForModel(cfg, prepared.params.modelId, prepared.requestedMax);
  const estTokens = deps.estimateTokens(raw, effectiveMax);
  if (principal.keyHash !== null && principal.creditLimit > 0 && !creditsWouldFit(principal.keyHash, estTokens)) {
    deps.sendCreditsExhausted(res, lctx);
    return;
  }
  const busy = delegateJobBusy(deps.controller, principal, jobs);
  if (busy !== null) {
    deps.controller.recordRejection(busy.reason);
    deps.sendAdmissionBusy(res, lctx, principal.tier, busy);
    return;
  }
  if (prepared.params.nodeId !== "orin" && !(await backendAnswers(deps.hostMemoryDeps))) {
    lctx.status = 502;
    lctx.outcome = "upstream_unavailable";
    lctx.errorClass = "upstream_unavailable";
    sendError(res, makeError("upstream_unavailable"));
    return;
  }
  // The probe took time: another submission may have used the last place.
  const full = delegateJobBusy(deps.controller, principal, jobs);
  if (full !== null) {
    deps.controller.recordRejection(full.reason);
    deps.sendAdmissionBusy(res, lctx, principal.tier, full);
    return;
  }
  const reserved = reserveCreditsAndQuota({
    keyHash: principal.keyHash,
    creditLimit: principal.creditLimit,
    alias: principal.alias,
    limits: principal.limits,
    estTokens,
  });
  if (!reserved.ok) {
    if (reserved.reason === "credits") deps.sendCreditsExhausted(res, lctx);
    else deps.sendQuotaRefusal(res, lctx, reserved.decision, estTokens, principal);
    return;
  }
  const { creditReserved } = reserved;
  const { reservation } = reserved.decision;
  const refund = (): void => {
    if (creditReserved) reconcileCredits(principal.keyHash!, estTokens, 0);
    recordUsage(principal.alias, 0, Date.now(), reservation);
  };
  let submitted: DelegateJobSubmission;
  try {
    submitted = jobs.submit(
      delegateAdmissionCandidate(stamp, fingerprint, principal.alias, lctx.requestId),
      { keyHash: principal.keyHash, creditsReserved: creditReserved ? estTokens : 0, quota: reservation },
      (admission) => delegateJobRunner({
        cfg,
        controller: deps.controller,
        hostMemoryDeps: deps.hostMemoryDeps,
        deps,
        handlerDeps,
        params: prepared.params,
        effectiveMax,
        estTokens,
        reservation,
        creditReserved,
        // Named fields only: the full principal closes over the caller's bearer token.
        principal: { alias: principal.alias, tier: principal.tier, keyHash: principal.keyHash, maxParallel: principal.maxParallel },
        client: deps.extractOwnerClientLabel(req.headers, principal.tier),
        feedbackOwner: executionFeedbackOwner(principal),
        admission,
        model: lctx.model,
      }),
    );
  } catch (error) {
    refund();
    throw error;
  }
  if (submitted.kind === "accepted") {
    lctx.status = 202;
    deps.sendJson(res, 202, { ...submitted.job, replayed: false });
    return;
  }
  refund();
  // Another request bound this identity between the lookup and the claim.
  if (submitted.kind === "existing") {
    sendDelegateJobReplay(res, lctx, submitted.record, deps.sendJson);
    return;
  }
  lctx.status = 409;
  lctx.outcome = "learning_task_conflict";
  lctx.errorClass = "learning_task_conflict";
  sendError(res, makeError("learning_task_conflict"));
}

/** An exact retry: the job it already has, or the recovery answer for a synchronous admission. */
function sendDelegateJobReplay(
  res: ServerResponse,
  lctx: LogCtx,
  record: LearningTaskAdmission,
  sendJson: DelegateHandlerDeps["sendJson"],
): void {
  const job = getDelegateJobByAdmission(record.admissionRecordId);
  if (job === null) {
    sendLearningTaskAdmissionRecovery(res, lctx, record, sendJson);
    return;
  }
  lctx.status = 200;
  sendJson(res, 200, { ...job, replayed: true });
}

/** Would a new job be refused as busy right now? The same rules the controller applies to an owner. */
function delegateJobBusy(
  controller: AdmissionController,
  principal: PrincipalContext,
  jobs: DelegateJobQueue,
): AdmissionRejected | null {
  if (controller.maintenanceScopeNow() === "exclusive") {
    return new AdmissionRejected(MAINTENANCE_RETRY_AFTER_DEFAULT, "maintenance");
  }
  const held = controller.modelHoldRefusal();
  if (held !== null) return held;
  if (principal.maxParallel <= 0) {
    return new AdmissionRejected(
      MAINTENANCE_RETRY_AFTER_DEFAULT,
      "key_parallel_cap",
      "The key's parallel limit is 0, so it cannot run any request. Retrying will not help until the operator raises the limit.",
    );
  }
  const cap = jobs.capacityRefusal(principal.alias);
  if (cap === null) return null;
  return cap === "closing"
    ? new AdmissionRejected(MAINTENANCE_RETRY_AFTER_DEFAULT, "maintenance", "The gateway is restarting; retry shortly.")
    : new AdmissionRejected(MAINTENANCE_RETRY_AFTER_DEFAULT, cap);
}

/** Top-level on purpose: nothing here can reach the submitting request. */
function delegateJobRunner(job: {
  cfg: HomeserverConfig;
  controller: AdmissionController;
  hostMemoryDeps: HostMemoryAdmissionDeps;
  deps: DelegateRouteDeps;
  handlerDeps: DelegateHandlerDeps;
  params: DelegateParams;
  effectiveMax: number;
  estTokens: number;
  reservation: QuotaReservation;
  creditReserved: boolean;
  principal: Pick<PrincipalContext, "alias" | "tier" | "keyHash" | "maxParallel">;
  client: string | null;
  feedbackOwner: ExecutionFeedbackOwner | null;
  admission: LearningTaskAdmission;
  model: string | null;
}): DelegateJobRunner {
  const { cfg, controller, principal, params, deps, handlerDeps } = job;
  // The run is logged as `/delegate`, so every usage view counts it like a synchronous call. The
  // submission has its own `/delegate/jobs` row with admission "n/a".
  const newLog = (queueWaitMs: number): LogCtx => ({
    ...deps.emptyLogCtx("POST"),
    route: "/delegate",
    principal: principal.alias,
    tier: principal.tier,
    keyHash: principal.keyHash,
    model: job.model,
    queueWaitMs,
    ...(principal.tier === "owner" && job.client !== null ? { client: job.client } : {}),
  });
  return {
    client: principal.tier === "owner" ? job.client : null,
    authorized: () => {
      // A static admin key has no record; it is valid for as long as this process runs.
      if (principal.keyHash === null) return true;
      const key = lookupActiveKeyByHash(principal.keyHash);
      return key !== null && key.tier === "owner" && key.scope === "admin" && key.maxParallel > 0
        && key.modelAllowList.length === 0;
    },
    acquire: (signal) => controller.acquire({
      lane: principal.tier as Lane,
      requestedModel: null,
      keyMaxParallel: principal.maxParallel,
      keyInflight: deps.getKeyInflight(principal.alias),
      keyId: principal.alias,
      route: "delegate",
      client: job.client,
      // The job waits on; a refusal here is not one that any caller sees.
      internalRetry: true,
      ...(principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}),
    }, signal),
    execute: async (release, queueWaitMs) => {
      const startMs = Date.now();
      const lctx = newLog(queueWaitMs);
      lctx.admission = "admitted";
      const sink = new CapturedJsonResponse();
      let refusedBeforeInference = false;
      let usage: DelegateJobUsage = { quotaTokens: 0, creditTokens: 0 };
      const trace = beginGatewayTrace({}, cfg.tracing, { taskType: "delegation", lane: "default", retryOrdinal: 0 });
      try {
        await trace.run(() => deps.runAdmitted({
          res: sink,
          principal,
          lctx,
          surface: "chat",
          release,
          reservation: job.reservation,
          creditReserved: job.creditReserved,
          creditReserve: job.estTokens,
          settleUsage: (actual) => { usage = actual; },
          handler: () => handleDelegate(
            params,
            sink,
            job.effectiveMax,
            principal.alias,
            principal.keyHash !== null,
            cfg,
            controller,
            lctx,
            job.feedbackOwner,
            job.hostMemoryDeps,
            handlerDeps,
            {
              gatewayEcho: job.admission.gatewayEcho,
              admissionId: job.admission.admissionRecordId,
              onRefusedBeforeInference: () => { refusedBeforeInference = true; },
            },
          ),
        }));
      } catch (error) {
        lctx.status = 500;
        lctx.outcome = "error";
        lctx.errorClass = "internal_error";
        console.error("[delegate-jobs] run failed:", error instanceof Error ? error.name : "unknown");
      }
      lctx.totalMs = Date.now() - startMs;
      if (lctx.outcome === "memory_refused") controller.recordRejection("memory_admission");
      trace.finish({ outcome: lctx.outcome, errorClass: deps.traceErrorClassForOutcome(lctx.outcome, lctx.errorClass) });
      deps.emitRequestTelemetry(lctx, cfg);
      if (lctx.outcome === "memory_refused") {
        return { ok: false, code: "memory_refused", inferenceMayHaveStarted: !refusedBeforeInference, usage };
      }
      return sink.statusCode === 200
        ? { ok: true, outcome: JSON.parse(sink.payload) as Record<string, unknown>, usage }
        : { ok: false, code: "internal_error", inferenceMayHaveStarted: true, usage };
    },
    abandoned: (code, queueWaitMs) => {
      const lctx = newLog(queueWaitMs);
      lctx.status = 503;
      lctx.outcome = "job_not_run";
      lctx.errorClass = code;
      lctx.admission = "n/a";
      lctx.totalMs = queueWaitMs;
      deps.emitRequestTelemetry(lctx, cfg);
    },
  };
}
