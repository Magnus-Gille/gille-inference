import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { runLmStudioInference } from "../runner/lmstudio-client.js";
import type { ResponseFormat } from "../runner/openrouter-client.js";
import type { AdmissionController } from "./admission.js";
import { canonicalizeModelFromTrustedCatalogue } from "./catalogue.js";
import type { HomeserverConfig } from "./config.js";
import { getDelegateJobByAdmission } from "./delegate-jobs.js";
import { makeError, sendError } from "./errors.js";
import { bindExecutionFeedback, type ExecutionFeedbackOwner } from "./execution-feedback.js";
import { parseExecutionTrafficPurpose, type ExecutionTrafficPurpose } from "./execution-feedback-contract.js";
import type { JsonSink, LogCtx, MeteredResult, PrincipalContext } from "./gateway.js";
import {
  createModelStartAdmission,
  HostMemoryAdmissionError,
  startLeaseGuard,
  type HostMemoryAdmissionDeps,
  type ModelStartAdmission,
  type StartLease,
} from "./host-memory-admission.js";
import {
  claimLearningTaskAdmission,
  lookupLearningTaskAdmission,
  releaseLearningTaskAdmission,
  type LearningTaskAdmission,
  type LearningTaskAdmissionIdentity,
} from "./learning-task-admission-store.js";
import {
  createLearningTaskGatewayEcho,
  LearningTaskContractError,
  learningTaskObservedRequestFingerprint,
  parseHuginRequestStamp,
  validateHuginRequestStamp,
  type HuginRequestStamp,
  type LearningTaskCapabilityEpoch,
  type LearningTaskGatewayEcho,
} from "./learning-task-contract.js";
import { delegatedFormat, loomConstraintIds, prepareLoomRequest } from "./loom-request-guard.js";
import { recordReviewCascade } from "./metrics.js";
import { configuredDelegateModelIds, isComputeNodeId } from "./nodes.js";
import { delegate, getDelegateTelemetryModel, resolveTaskType, type DelegationOutcome } from "./orchestrator.js";
import { recordOwnerRequest } from "./owner-log.js";
import { parseResponseFormat } from "./response-format.js";
import { scheduleReviewCascadeShadow } from "./review-cascade-shadow.js";
import { setTraceDefaults } from "./tracing.js";
import type { Verifier } from "./verifier.js";
import { buildVerifier, isVerifierBuildError } from "./verifier-registry.js";

const ZERO_RESULT: MeteredResult = {
  totalTokens: 0,
  promptTokens: null,
  completionTokens: null,
  canonicalModel: null,
  ttftMs: null,
};

export interface DelegateHandlerDeps {
  sendJson: (res: JsonSink, status: number, body: unknown, headers?: Record<string, string>) => void;
  dropEnergy: (lctx: LogCtx) => void;
}

/** Validated /delegate params (the verifier is already built from its spec). */
export interface DelegateParams {
  prompt: string;
  trafficPurpose: ExecutionTrafficPurpose;
  taskType?: string;
  systemPrompt?: string;
  modelId?: string;
  nodeId?: "m5" | "orin";
  frontierModelId?: string;
  delegatorModelId?: string;
  premiumBaselineModelId?: string;
  verifier?: Verifier;
  verifierName?: string;
  responseFormat?: ResponseFormat;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  /** Explicit sampling seed (non-negative integer). Omitted = no seed sent. */
  seed?: number;
  /** Optional v1 handshake. Unstamped /delegate remains the legacy, learning-ineligible lane. */
  learningTaskStamp?: HuginRequestStamp;
  learningTaskObservedFingerprint?: string;
}

export type DelegateParse =
  | { ok: true; params: DelegateParams; requestedMax: number | null }
  | { ok: false; param: string | null; message: string };

/**
 * Parse + validate a /delegate body. PURE (no I/O) so the route can validate BEFORE admission —
 * a malformed/incomplete request must 400 even when the key is credit-exhausted or the box is busy,
 * and must never acquire a GPU admission slot just to be rejected (Codex finding 3).
 */
export function parseDelegateBody(rawBody: string, cfg: HomeserverConfig): DelegateParse {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return { ok: false, param: null, message: "Request body must be valid JSON." };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, param: null, message: "Request body must be an object." };
  }
  const trafficPurpose = parseExecutionTrafficPurpose(body["trafficPurpose"]);
  if (!trafficPurpose.ok) return { ok: false, param: "trafficPurpose", message: "Invalid traffic purpose." };
  if (typeof body["prompt"] !== "string" || (body["prompt"] as string).length === 0) {
    return { ok: false, param: "prompt", message: "Missing required field 'prompt'." };
  }
  // #14: forward modelId / frontierModelId so the caller (Hugin's nightly sub-tasks, per ADR-004)
  // can pin the local model and request a frontier-fallback arm. Validate types — a clean 400 beats
  // a silently-ignored field.
  for (const f of [
    "modelId",
    "frontierModelId",
    "delegatorModelId",
    "premiumBaselineModelId",
    "taskType",
    "systemPrompt",
    "nodeId",
  ] as const) {
    if (body[f] !== undefined && typeof body[f] !== "string") {
      return { ok: false, param: f, message: `'${f}' must be a string.` };
    }
  }
  if (body["nodeId"] !== undefined && !isComputeNodeId(body["nodeId"])) {
    return { ok: false, param: "nodeId", message: "'nodeId' must be 'm5' or 'orin'." };
  }
  const samplerSpecs = [
    ["temperature", 0, 2, false],
    ["topP", 0, 1, false],
    ["topK", 0, Number.MAX_SAFE_INTEGER, true],
    ["minP", 0, 1, false],
    // uint32 range minus llama.cpp's "random" sentinel 0xFFFFFFFF (see runner/sampling.ts MAX_SEED).
    ["seed", 0, 0xfffffffe, true],
  ] as const;
  for (const [field, min, max, integer] of samplerSpecs) {
    const value = body[field];
    if (value === undefined) continue;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (integer && !Number.isInteger(value))
    ) {
      return {
        ok: false,
        param: field,
        message: `'${field}' must be ${integer ? "an integer" : "a number"} in [${min}, ${max}].`,
      };
    }
  }
  // #14: an optional verifier SPEC lets the caller attach a deterministic pass/fail grader so the
  // orchestrator records a real verdict into the capability ledger (without it, every delegated
  // run is "unverified" and the ledger can't learn). The spec is an allow-list of parameterised
  // verifiers — never arbitrary code.
  let verifier: Verifier | undefined;
  let verifierName: string | undefined;
  if (body["verifier"] !== undefined) {
    const built = buildVerifier(body["verifier"]);
    if (isVerifierBuildError(built)) {
      return { ok: false, param: "verifier", message: built.error };
    }
    verifier = built.verifier;
    verifierName = built.name;
  }
  // #166: an optional response_format lets a caller (e.g. ratatoskr triage) request grammar-constrained
  // JSON — a hard well-formedness guarantee that also side-steps gpt-oss-120b's harmony 500. Validated
  // to an allow-list of shapes; JSON-shaped task types still get a json_object default when this is absent.
  let responseFormat: ResponseFormat | undefined;
  if (body["responseFormat"] !== undefined) {
    const parsed = parseResponseFormat(body["responseFormat"]);
    if (!parsed.ok) {
      return { ok: false, param: "responseFormat", message: parsed.message };
    }
    const modelId = typeof body["modelId"] === "string" ? body["modelId"] : null;
    const refusal = prepareLoomRequest(modelId, { response_format: parsed.value }, loomConstraintIds(cfg, modelId));
    if (refusal !== null) {
      return { ok: false, param: "responseFormat", message: refusal.message.replaceAll("response_format", "responseFormat") };
    }
    responseFormat = parsed.value;
  }
  let learningTaskStamp: HuginRequestStamp | undefined;
  let learningTaskObservedFingerprint: string | undefined;
  if (body["learningTaskStamp"] !== undefined) {
    try {
      learningTaskStamp = parseHuginRequestStamp(body["learningTaskStamp"]);
      learningTaskObservedFingerprint = learningTaskObservedRequestFingerprint(body);
    } catch (err) {
      return {
        ok: false,
        param: "learningTaskStamp",
        message: err instanceof LearningTaskContractError ? err.message : "Invalid 'learningTaskStamp'.",
      };
    }
  }
  return {
    ok: true,
    requestedMax: typeof body["maxTokens"] === "number" ? (body["maxTokens"] as number) : null,
    params: {
      prompt: body["prompt"] as string,
      trafficPurpose: trafficPurpose.value,
      taskType: body["taskType"] as string | undefined,
      systemPrompt: body["systemPrompt"] as string | undefined,
      modelId: body["modelId"] as string | undefined,
      nodeId: body["nodeId"] as "m5" | "orin" | undefined,
      frontierModelId: body["frontierModelId"] as string | undefined,
      delegatorModelId: body["delegatorModelId"] as string | undefined,
      premiumBaselineModelId: body["premiumBaselineModelId"] as string | undefined,
      verifier,
      verifierName,
      responseFormat,
      temperature: body["temperature"] as number | undefined,
      topP: body["topP"] as number | undefined,
      topK: body["topK"] as number | undefined,
      minP: body["minP"] as number | undefined,
      seed: body["seed"] as number | undefined,
      learningTaskStamp,
      learningTaskObservedFingerprint,
    },
  };
}

export function sendLearningTaskAdmissionRecovery(
  res: JsonSink,
  lctx: LogCtx,
  record: LearningTaskAdmission,
  sendJson: DelegateHandlerDeps["sendJson"],
): void {
  // INFER-63: the same identity may have been admitted through POST /delegate/jobs.
  const job = getDelegateJobByAdmission(record.admissionRecordId);
  if (job !== null && job.result !== null) {
    lctx.status = 200;
    lctx.outcome = "learning_task_outcome_recovered";
    sendJson(res, 200, job.result);
    return;
  }
  lctx.status = 200;
  lctx.outcome = "learning_task_admission_recovered";
  lctx.errorClass = "learning_task_outcome_unavailable";
  sendJson(res, 200, {
    outcome: "error",
    decisionReason:
      "Exact LearningTaskContract admission recovered; the original delegation outcome is unavailable and inference was not replayed.",
    learningTaskAdmission: {
      recovered: true,
      outcomeAvailable: false,
      ...(job === null ? {} : { jobId: job.jobId }),
    },
    learningTaskGatewayEcho: record.gatewayEcho,
  });
}

export function gatewayModelStartAdmission(cfg: HomeserverConfig, deps: HostMemoryAdmissionDeps): ModelStartAdmission {
  const configuredIds = [...configuredDelegateModelIds(cfg), cfg.codeLoopModel,
    cfg.disagreementGateModel, cfg.shadowLane.model, cfg.reviewCascadeShadow.gptModel,
    cfg.reviewCascadeShadow.qwenModel, ...cfg.hostMemoryAdmission.modelBudgetBytes.keys()];
  return createModelStartAdmission(cfg.hostMemoryAdmission, deps,
    (model) => canonicalizeModelFromTrustedCatalogue(model, configuredIds));
}

export function sendModelStartRefusal(res: JsonSink, lctx: LogCtx, err: HostMemoryAdmissionError, allowRetry = true): MeteredResult {
  const rejection = err.rejection;
  lctx.status = 503;
  lctx.outcome = "memory_refused";
  lctx.errorClass = rejection.code;
  if (allowRetry && rejection.retryAfterSeconds !== null) lctx.retryAfterS = rejection.retryAfterSeconds;
  sendError(res, makeError(rejection.code, {
    message: allowRetry ? rejection.message
      : "Memory admission refused this task. Its admission remains reserved; an exact replay recovers the existing admission without repeating inference.",
    ...(allowRetry && rejection.retryAfterSeconds !== null ? { retryAfterSeconds: rejection.retryAfterSeconds } : {}),
  }));
  return { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: rejection.code };
}

/** An admission that `/delegate/jobs` already committed together with its job row (INFER-63). */
export interface PreclaimedDelegateAdmission {
  gatewayEcho: LearningTaskGatewayEcho;
  admissionId: string;
  /** Host-memory admission refused before any model call was made. */
  onRefusedBeforeInference(): void;
}

/** The claim candidate for a stamped, validated `/delegate` request: a fresh principal-bound echo. */
export function delegateAdmissionCandidate(
  stamp: HuginRequestStamp,
  requestFingerprint: string,
  principalId: string,
  gatewayRequestId: string,
): Omit<LearningTaskAdmission, "admissionRecordId"> {
  return {
    ...delegateAdmissionIdentity(stamp, requestFingerprint, principalId),
    gatewayEcho: createLearningTaskGatewayEcho(stamp, {
      authenticatedPrincipalId: principalId,
      authentication: "gateway-owner-auth",
      gatewayRequestId: `opaque:${gatewayRequestId}`,
      admissionId: `opaque:${randomUUID()}`,
      admittedAt: new Date(),
    }),
  };
}

export function delegateAdmissionIdentity(
  stamp: HuginRequestStamp,
  requestFingerprint: string,
  principalId: string,
): LearningTaskAdmissionIdentity {
  return {
    principalId,
    clientId: stamp.client_id,
    taskInstanceId: stamp.task_instance_id,
    attemptId: stamp.attempt_id,
    requestId: stamp.request_id,
    idempotencyKey: stamp.idempotency_key,
    requestFingerprint,
    surface: "delegate",
  };
}

export async function handleDelegate(
  params: DelegateParams,
  res: JsonSink,
  effectiveMax: number,
  keyAlias: string,
  ownerContent: boolean,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  lctx: LogCtx,
  feedbackOwner: ExecutionFeedbackOwner | null,
  memoryDeps: HostMemoryAdmissionDeps,
  deps: DelegateHandlerDeps,
  preclaimed?: PreclaimedDelegateAdmission,
): Promise<MeteredResult> {
  if (params.nodeId === "orin") deps.dropEnergy(lctx);
  let learningTaskGatewayEcho = preclaimed?.gatewayEcho;
  let learningTaskAdmissionId = preclaimed?.admissionId;
  if (preclaimed === undefined && params.learningTaskStamp !== undefined) {
    const stamp = params.learningTaskStamp;
    if (params.learningTaskObservedFingerprint === undefined) {
      throw new Error("stamped /delegate request is missing its observed request fingerprint");
    }
    const candidate = delegateAdmissionCandidate(stamp, params.learningTaskObservedFingerprint, keyAlias, lctx.requestId);
    learningTaskGatewayEcho = candidate.gatewayEcho;
    const claim = claimLearningTaskAdmission(candidate);
    if (claim.kind === "existing") {
      sendLearningTaskAdmissionRecovery(res, lctx, claim.record, deps.sendJson);
      return ZERO_RESULT;
    }
    if (claim.kind === "conflict") {
      lctx.status = 409;
      lctx.outcome = "learning_task_conflict";
      lctx.errorClass = "learning_task_conflict";
      sendError(res, makeError("learning_task_conflict"));
      return {
        totalTokens: 0,
        promptTokens: null,
        completionTokens: null,
        canonicalModel: null,
        ttftMs: null,
      };
    }
    learningTaskAdmissionId = claim.record.admissionRecordId;
  }
  const beforeModelStart = gatewayModelStartAdmission(cfg, memoryDeps);
  let inferenceMayHaveStarted = false;
  const runDelegate = () => delegate({
    acquireBackground: (abort) => controller.snapshot().maintenanceMode
      ? null : controller.tryAcquireBackground(abort),
    beforeModelStart: async (model, options) => {
      const lease = await beforeModelStart(model, options);
      // From here an upstream attempt may occur. Preserve the stamped claim on any later
      // retry refusal; only a first pre-inference refusal proves replay remains safe.
      inferenceMayHaveStarted = true;
      return lease;
    },
    prompt: params.prompt,
    taskType: params.taskType,
    systemPrompt: params.systemPrompt,
    maxTokens: effectiveMax,
    modelId: params.modelId,
    nodeId: params.nodeId,
    frontierModelId: params.frontierModelId,
    delegatorModelId: params.delegatorModelId,
    premiumBaselineModelId: params.premiumBaselineModelId,
    verifier: params.verifier,
    verifierName: params.verifierName,
    responseFormat: params.responseFormat,
    temperature: params.temperature,
    topP: params.topP,
    topK: params.topK,
    minP: params.minP,
    seed: params.seed,
    source: "gateway",
    keyAlias,
    // #4: the stamp was structurally validated in parseDelegateBody and — on the live /delegate
    // route — semantically validated by validateHuginRequestStamp before handleDelegate ever runs.
    // raw_fingerprint.digest is the canonical logical-task identity; record it alongside (never
    // instead of) the rendered `prompt` fingerprint the orchestrator already captures.
    canonicalTaskFingerprintSha256: params.learningTaskStamp?.raw_fingerprint.digest ?? null,
    // #5: the SAME admitted stamp, carried through in full so the delegate lane can bind ledger
    // evidence to its mechanically-verified prompt/harness/tool-policy/taxonomy identity — see
    // evidence-identity.ts's evidenceIdentityFromAdmittedStamp and orchestrator.ts's
    // deriveEvidenceIdentity. Undefined for every unstamped request, exactly like the fingerprint.
    learningTaskStamp: params.learningTaskStamp,
    learningTaskAdmissionId,
  });
  // A stamped claim is the durable "execution may have begun" boundary. delegate() can throw
  // after the upstream model has already answered (for example while persisting its ledger row),
  // so no exception from this point proves that replay is safe. Preserve the claim on every
  // failure; an exact retry will recover its echo with outcomeUnavailable instead of inferring
  // twice. A typed first-attempt memory refusal proves no inference began, so that claim alone
  // can be released safely. Later retry refusals preserve it.
  let result: DelegationOutcome;
  try {
    result = await runDelegate();
  } catch (err) {
    if (!(err instanceof HostMemoryAdmissionError)) throw err;
    let allowRetry: boolean = learningTaskAdmissionId === undefined || !inferenceMayHaveStarted;
    if (preclaimed !== undefined) {
      // The caller already holds a receipt for this admission, so it is never taken back.
      allowRetry = false;
      if (!inferenceMayHaveStarted) preclaimed.onRefusedBeforeInference();
    } else if (learningTaskAdmissionId !== undefined && !inferenceMayHaveStarted) {
      try {
        releaseLearningTaskAdmission(learningTaskAdmissionId);
      } catch {
        // Preserve the ambiguous durable claim, and don't advertise a replay that cannot execute.
        console.warn("[delegate] refused task admission could not be released; claim preserved");
        allowRetry = false;
      }
    }
    return sendModelStartRefusal(res, lctx, err, allowRetry);
  }
  let feedbackHandle: string | null = null;
  try {
    if (feedbackOwner && result.ledgerId) {
      feedbackHandle = bindExecutionFeedback({ ledgerId: result.ledgerId, owner: feedbackOwner, surface: "delegate",
        trafficPurpose: params.trafficPurpose,
        outputAvailable: result.delegated && result.truncated === false && typeof result.output === "string" && result.output.length > 0 });
    }
  } catch {
    // Advisory feedback must not discard completed inference or prevent normal metering.
    console.error("[execution-feedback] delegate binding failed; completed output preserved");
  }
  deps.sendJson(res, 200, {
    ...result,
    ...(feedbackHandle === null ? {} : { feedbackHandle }),
    ...(learningTaskGatewayEcho === undefined
      ? {}
      : { learningTaskGatewayEcho }),
  });
  // #132 is attached only after the caller response *and* its foreground admission lease are
  // complete. Otherwise its own queue-depth gate can see the just-finished request and skip.
  const afterRelease = ownerContent && result.nodeId === "m5" && !result.delegated && result.escalate
    ? () => scheduleReviewCascadeAfterDelegate(params.prompt, keyAlias, result, cfg, controller, beforeModelStart)
    : undefined;
  lctx.node = result.nodeId;
  // C3/#179: the orchestrator bound one server-computed safe identity to this exact result before
  // emitting delegate_decision. Reuse it verbatim so cache/config changes cannot make the gateway
  // disagree, while response, routing, ledger, and accounting retain result.modelId unchanged.
  lctx.model = getDelegateTelemetryModel(result);
  const m = result.metrics;
  if (m) {
    return {
      totalTokens: m.promptTokens + m.completionTokens,
      promptTokens: m.promptTokens,
      completionTokens: m.completionTokens,
      // lctx.model now carries the catalogue/config-canonicalized served identity. Returning null
      // tells the metering spine to preserve that safe label rather than overwrite it.
      canonicalModel: null,
      ttftMs: null,
      afterRelease,
    };
  }
  return { totalTokens: effectiveMax, promptTokens: null, completionTokens: null, canonicalModel: null, ttftMs: null, afterRelease };
}

/**
 * Parse and validate a `/delegate` or `/delegate/jobs` body before any metering or admission.
 * Null means the refusal was already sent. `recovered` is the earlier admission of an exact stamped
 * retry, which must never execute again.
 */
export function prepareDelegateRequest(
  raw: string,
  principal: PrincipalContext,
  cfg: HomeserverConfig,
  capabilityEpoch: LearningTaskCapabilityEpoch,
  res: ServerResponse,
  lctx: LogCtx,
): { params: DelegateParams; requestedMax: number | null; recovered: LearningTaskAdmission | null } | null {
  // Codex finding 3: validate BEFORE admission — a bad request must 400 (not 402/429/503) and
  // must not acquire a GPU slot just to be rejected inside the metered handler.
  const parsed = parseDelegateBody(raw, cfg);
  if (!parsed.ok) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    lctx.admission = "n/a";
    sendError(res, makeError("invalid_request_error", { param: parsed.param, message: parsed.message }));
    return null;
  }
  // C3/#179: carry the caller's model override into request telemetry only after validation
  // against server-owned identity. Principal allow-lists remain admission policy and cannot
  // establish telemetry trust. The raw value continues unchanged through routing/response.
  lctx.model = canonicalizeModelFromTrustedCatalogue(
    parsed.params.modelId ?? null,
    configuredDelegateModelIds(cfg),
  );
  setTraceDefaults({
    taskType: "delegation",
    lane: "default",
    retryOrdinal: 0,
    ...(parsed.params.learningTaskStamp
      ? {
          taskContractId: parsed.params.learningTaskStamp.contract_request.contract_version,
          taskContractTimestamp: parsed.params.learningTaskStamp.stamped_at,
        }
      : {}),
  });
  if (parsed.params.learningTaskStamp !== undefined) {
    if (parsed.params.taskType === undefined || parsed.params.taskType.trim() === "") {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      lctx.admission = "n/a";
      sendError(res, makeError("invalid_request_error", {
        param: "taskType",
        message: "Stamped /delegate requests must include an explicit 'taskType'.",
      }));
      return null;
    }
    const stamp = parsed.params.learningTaskStamp;
    const observedFingerprint = parsed.params.learningTaskObservedFingerprint;
    if (observedFingerprint === undefined) {
      throw new Error("stamped /delegate request is missing its observed request fingerprint");
    }
    // A verified principal may recover only the exact, content-blind identity already bound
    // to it. This read must precede epoch/freshness and all metering/admission gates: after a
    // restart, the original epoch is intentionally gone, and a retry must never execute again.
    const recovery = lookupLearningTaskAdmission(delegateAdmissionIdentity(stamp, observedFingerprint, principal.alias));
    if (recovery.kind === "existing") {
      lctx.admission = "n/a";
      return { params: parsed.params, requestedMax: parsed.requestedMax, recovered: recovery.record };
    }
    if (recovery.kind === "conflict") {
      lctx.status = 409;
      lctx.outcome = "learning_task_conflict";
      lctx.errorClass = "learning_task_conflict";
      lctx.admission = "n/a";
      sendError(res, makeError("learning_task_conflict"));
      return null;
    }
    try {
      validateHuginRequestStamp(stamp, {
        capabilityEpoch,
        authenticatedPrincipalId: principal.alias,
        authentication: "gateway-owner-auth",
        // #80: compare the stamp against the SAME value the delegation will record. The
        // orchestrator resolves the caller's taskType through resolveTaskType (trimmed), so
        // passing the raw param here could reject " review-bounded" with a confusing
        // "stamped task type does not match" while the ledger bucket is the trimmed one.
        effectiveTaskType: resolveTaskType({
          taskType: parsed.params.taskType,
          prompt: parsed.params.prompt,
        }),
      });
    } catch (err) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      lctx.admission = "n/a";
      sendError(res, makeError("invalid_request_error", {
        param: "learningTaskStamp",
        message: err instanceof LearningTaskContractError
          ? err.message
          : "LearningTaskContract validation failed.",
      }));
      return null;
    }
  }
  return { params: parsed.params, requestedMax: parsed.requestedMax, recovered: null };
}

export function scheduleReviewCascadeAfterDelegate(
  source: string,
  keyAlias: string,
  outcome: DelegationOutcome,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  beforeModelStart: ModelStartAdmission,
): void {
  scheduleReviewCascadeShadow(
    { taskType: outcome.taskType, ownerContent: true, source },
    {
      config: cfg.reviewCascadeShadow,
      queueDepth: () => controller.snapshot().inflight,
      acquireBackground: (abort) => controller.snapshot().maintenanceMode
        ? null : controller.tryAcquireBackground(abort),
      infer: async (modelId, prompt, cascadeCfg, signal) => {
        if (signal.aborted) return { ok: false, cancelled: true };
        let lease: StartLease;
        try {
          lease = await beforeModelStart(modelId, { callTimeoutMs: cascadeCfg.timeoutMs });
        } catch (error) {
          if (error instanceof HostMemoryAdmissionError) return { ok: false, resourceRefused: true };
          throw error;
        }
        const guard = startLeaseGuard(lease);
        if (signal.aborted) {
          guard.settle();
          return { ok: false, cancelled: true };
        }
        const call = new AbortController();
        const propagate = () => call.abort();
        signal.addEventListener("abort", propagate, { once: true });
        const timer = setTimeout(() => call.abort(), cascadeCfg.timeoutMs);
        try {
          const result = await runLmStudioInference(modelId, prompt, {
            maxTokens: cascadeCfg.maxTokens,
            temperature: 0,
            ...delegatedFormat(cfg, modelId, { type: "json_object" as const }, false),
            signal: call.signal,
            deadlineMs: cascadeCfg.timeoutMs,
            startLease: guard.hooks,
          });
          if (signal.aborted) return { ok: false, cancelled: true, latencyMs: result.durationMs };
          return result.ok
            ? { ok: true, response: result.response, latencyMs: result.durationMs }
            : { ok: false, error: result.error, latencyMs: result.durationMs };
        } catch (error) {
          if (signal.aborted) return { ok: false, cancelled: true };
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        } finally {
          guard.settle();
          clearTimeout(timer);
          signal.removeEventListener("abort", propagate);
        }
      },
      recordAggregate: recordReviewCascade,
      recordOwnerDetails: (details) => {
        // Existing owner-log kill switch applies to ALL detailed cascade evidence.
        if (cfg.ownerRequestLog !== "on") return;
        recordOwnerRequest({
          alias: keyAlias,
          model: cfg.reviewCascadeShadow.qwenModel,
          route: "review-cascade",
          messagesJson: JSON.stringify({ source: details.source, findings: details.findings }),
          completion: JSON.stringify({ adjudications: details.adjudications }),
          promptTokens: null,
          completionTokens: null,
          latencyMs: (details.gptLatencyMs ?? 0) + (details.qwenLatencyMs ?? 0),
          tokPerSec: null,
          outcome: "shadow",
        });
      },
    }
  );
}
