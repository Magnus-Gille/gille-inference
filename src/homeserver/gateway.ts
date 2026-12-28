import { stripToolsForToolChoiceNone, TOOL_CHOICE_NONE_CONTRACT } from "./tool-choice-none.js";
import { LOOM_MODEL_IDS, delegatedFormat, loomConstraintIds, prepareLoomRequest } from "./loom-request-guard.js";
import { createServer, type Server, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { attributeGpuMemory, type GpuAttribution } from "./gpu-attribution.js";
import {
  addEmissionsToBody, EmissionsInjector, energyMeter, queryHostEnergy, startEnergyMeter, toApiEmissions,
  type ApiEmissions, type EnergyHandle, type EnergyReading,
} from "./energy.js";
import { parseUsagePeriod, queryApiKeyUsage } from "./energy-usage.js";
import { timingSafeEqual, createHash, randomUUID } from "node:crypto";
import { pipeline, Readable } from "node:stream";
import {
  reconcileCompletionIdentity,
  ServedIdentityGuard,
  identitySubject,
  rosterIdentityOf,
  ServedIdentityMismatchError,
  unknownAliasRosterIds,
} from "./served-model-identity.js";
import { matchRenderRoute, RenderJobError, RenderJobs, renderSubmitBodyLimit, type RenderJobsConfig } from "./render-jobs.js";
import { clampMaxTokensForModel, loadConfig, maxTokensTier, reservationMaxTokens, type HomeserverConfig } from "./config.js";
import { countOverlappingStaticValues, effectiveStaticCounts, staticKeyStartupLine } from "./static-keys.js";
import {
  listModels,
  loadModel,
  unloadModel,
  downloadModel,
  getRunningSnapshot,
  getRunningSnapshotWithActivity,
  type BackendActivityEvidence,
  RunningSnapshotUnavailableError,
} from "./model-admin.js";
import { currentModel, delegate, getDelegateTelemetryModel, resolveTaskType, type DelegationOutcome } from "./orchestrator.js";
import type { Verifier } from "./verifier.js";
import { buildVerifier, isVerifierBuildError } from "./verifier-registry.js";
import type { ResponseFormat } from "../runner/openrouter-client.js";
import { parseResponseFormat } from "./response-format.js";
export { parseResponseFormat } from "./response-format.js";
import { ledgerReport, recentDelegations, getDelegationById, recordReviewerUsefulness } from "./ledger.js";
import { bindExecutionFeedback, executionFeedbackOwner, recordExecutionFeedback, type ExecutionFeedbackOwner } from "./execution-feedback.js";
import { parseExecutionFeedback, parseExecutionTrafficPurpose, type ExecutionTrafficPurpose } from "./execution-feedback-contract.js";
import { resetRoutingTable, loadRoutingTable } from "./routing-table.js";
import { parseHuginExperimentOutcomeBundle, importHuginExperimentOutcome } from "./experiment-import.js";
import {
  lookupKey,
  lookupActiveKeyByAlias,
  lookupActiveKeyByHash,
  topUpCredits,
  updateKeyLimits,
  CreditTopUpError,
  mintKey,
  revokeKey,
  listKeys,
  grantSystemOneModelToKeys,
  grantEmbeddingModelToCustomerKeys,
  grantExistingChatModelToCustomerKeys,
  redeemInvite,
  reserveCredits,
  creditsWouldFit,
  reconcileCredits,
  recordUsage as recordCreditUsage,
  recordKeyUse,
  KeyAliasExistsError,
  InviteInvalidError,
  InvalidParamError,
  InvalidScopeError,
  InvalidSystemOneGrantError,
  InvalidEmbeddingGrantError,
  InvalidExistingChatModelGrantError,
  KeyLifetimePolicyError,
  type KeyScope,
  type Tier,
} from "./keystore.js";
import { checkQuota, recordUsage, checkRateWindow, snapshotQuota, type QuotaDecision, type QuotaLimits, type QuotaReservation } from "./quota.js";
import { describeQuotaFailure, quotaScopeForPrincipal } from "./quota-error.js";
import { estimateChatPromptTokens } from "./token-estimate.js";
import { reserveCreditsAndQuota } from "./credit-quota-reservation.js";
import { describeCreditBalance } from "./account-balance.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { AdmissionCancelled, AdmissionController, AdmissionRejected, MAINTENANCE_RETRY_AFTER_DEFAULT, MODEL_HOLD_MAX_MS, ModelHoldConflictError, type AdmissionState, type Lane, type ModelHoldFor } from "./admission.js";
import { acquireGpuLease, gpuLeaseHealth } from "./gpu-lease.js";
import {
  ExclusiveMaintenanceWindow,
  MaintenanceWindowBusyError,
  MaintenanceWindowDrainError,
  MaintenanceWindowTokenError,
  type MaintenanceWindowDependencies,
} from "./maintenance-window.js";
import { makeError, sendError, classifyUpstreamError, connectionFailureReason, projectUpstreamError, toBusyReason, type ErrorCode } from "./errors.js";
import { ChatCompletionShape, type CompletionFinishReason, type CompletionShape } from "./chat-completion-shape.js";
import { createAccessLogger, setDefaultLogger, defaultLogger } from "./access-log.js";
import { readUpstreamGenerations } from "./residency-generation.js";
import { SocketJobWindowHold } from "./job-window-hold.js";
import { StartLeaseFile } from "./start-lease-file.js";
import { startGatewayActivityPublisher } from "./activity-file.js";
import { abandonedStartLeaseMs, admitHostMemoryWithLease, dispatchHoldingLease, createModelStartAdmission, hostMemoryAdmissionActive, startLeaseGuard, StartLeaseRegistry, HostMemoryAdmissionError, readHostMemory, readPciDeviceGttUsed, readOomKillCount, type HostMemoryAdmissionDeps, type HostMemoryAdmissionMode, type HostMemoryReadResult, type ModelStartAdmission, type StartLease } from "./host-memory-admission.js";
import { matchPromptUtilityRoute, runPromptUtility } from "./prompt-utils.js";
import { handleMcpPost, isAdoptionEvidenceToolCall, isCodeLoopOwner, openAskJobs, type AskJobStoreHandle } from "./mcp.js";
import { sweepCodeLoopSandboxes } from "./code-loop.js";
import { gatewayRelease } from "./gateway-release.js";
import { stopTransientCodeLoopUnit } from "./code-loop-cage.js";
import { probeCodeLoopTransport } from "./code-loop-transport.js";
import { recordRequest, recordAdmissionRejection, recordRateLimited, recordTtft, recordAudioSeconds, recordImagesGenerated, recordDegeneracyDetected, recordEmptyCompletion, recordServedModelMismatchShadow, recordReviewCascade, inflightInc, inflightDec, currentM5InflightRequests, lastM5InferenceAt, isCodeLoopActive, renderMetrics } from "./metrics.js";
import { recordFeedback } from "./feedback.js";
import { modelEvalsPayload } from "./model-evals-portal.js";
import { readHostDashboard, type HostModel } from "./host-dashboard.js";
import { readQueueOverview, type GatewayQueueState } from "./queue-overview.js";
import { acquireHostSnapshotSlot, isHostSnapshotReader, releaseSlotWhenSent } from "./host-snapshot.js";
import { poisonClearOnDisconnect, requestPoisonClear } from "./poison-clear.js";
import { DegeneracyWatchdog } from "./degeneracy-watchdog.js";
import { recordOwnerRequest, shouldCaptureOwnerContent } from "./owner-log.js";
import { describeCapturePolicy } from "./capture-policy.js";
import {
  CONTENT_CAPTURE_HEADER,
  CONTENT_CAPTURE_OPT_OUT_CONTRACT,
  CONTENT_CAPTURE_SUPPRESSED,
  parseContentCaptureHeader,
  type ContentCapture,
} from "./content-capture.js";
import { scheduleReviewCascadeShadow } from "./review-cascade-shadow.js";
import { runLmStudioInference } from "../runner/lmstudio-client.js";
import {
  ensureRequestLogSchema,
  recordRequestLog,
  cachedRequestLogTotals,
  getLatestSuccessfulModelUse,
  type LatestSuccessfulModelUse,
} from "./request-log.js";
import { queryM5UsageSummary } from "./usage-summary.js";
import { queryLatestSuccessfulM5InferenceAt } from "./inference-freshness.js";
import { getDb } from "../db.js";
import { handleOAuthRequest, isOAuthAccessToken, OAUTH_PUBLIC_PATHS, protectedResourceMetadataUrl, resolveAccessToken } from "./oauth.js";
import { getCurrentModelLifecycleStartAtMsByModel } from "./model-lifecycle.js";
import { activitySamplesFor, classifyModelActivity, diagnoseModelResidency, type ModelActivitySample, type ModelResidencyDiagnostic, type ModelResidencyFacts } from "./model-residency.js";
import { startModelLifecycleObserver } from "./model-lifecycle-observer.js";
import { canonicalizeModelFromTrustedCatalogue, canonicalizeModelTrusted, getTrustedCatalogue, peekTrustedCatalogue, warmCatalogue } from "./catalogue.js";
import { modelFailureBackoffFor } from "./model-failure-backoff-state.js";
import { IncidentWindowOptionsError, queryIncidentWindow } from "./incident-window.js";
import { configuredDelegateModelIds, isComputeNodeId, orinEnabled, probeOrin, runOrinChat } from "./nodes.js";
import { parseMultipart } from "./multipart.js";
import { AudioUploadAdmission } from "./audio-upload-admission.js";
import { parseImageRequest, isImageRequestError, IMAGE_MODEL_IDS } from "./image-request.js";
import { autoExcludedModels, grantOnlyDenied, readAttestation, readRootOwnedFile, type PublishedAttestation } from "./grant-only-models.js";
import { SPEECH_MAX_BODY_BYTES, SPEECH_MAX_INFLIGHT, SPEECH_MODEL, SPEECH_TIMEOUT_MS, SpeechBackendError, parseSpeechRequest, synthesizeSpeech } from "./speech.js";
import { residentLaneFor } from "./resident-lane.js";
import { evalCpuIdentityHeaders, evalCpuMemoryRefusal, evalCpuSocketPath, readEvalCpuKey } from "./eval-cpu-lane.js";
import { backendInit } from "./backend-fetch.js";
import { isSystemOneDecisionModel, parseSystemOneBody, SystemOneRequestError, SystemOneResponseError, systemOneTokenReservation,
  SYSTEMONE_MAX_BODY_BYTES,
  validateSystemOneResponse, type SystemOneRequest } from "./systemone-request.js";
import { systemOneBillableTokens, systemOneModelContract } from "./systemone-request.js";
import { EMBEDDING_MODEL_ID, isEmbeddingModel, parseEmbeddingBody, EmbeddingRequestError, EmbeddingResponseError,
  embeddingTokenReservation, validateAndShapeEmbeddingResponse, type EmbeddingRequest } from "./embedding-request.js";
import { EmbeddingVideoProbeError, validateEmbeddingVideoBitstream } from "./embedding-video-probe.js";
import { generateImages, ImageSidecarError } from "./image-sidecar.js";
import {
  startImageWorker,
  submitImageJob,
  getImageJob,
  cancelImageJob,
  listActiveImageJobs,
  type ImageJobSubmission,
} from "./image-jobs.js";
import {
  configureTaskExposureFingerprintKey,
  initializeTaskExposureRegistry,
  isKeyedExposureFingerprintAvailable,
  lookupTaskExposures,
  parseTaskExposureLookupRequest,
  recordMessageTaskExposuresBestEffort,
  recordExternalProducerHeartbeat,
  runTaskExposureBackfillChunked,
} from "./task-exposure.js";
import { ingestExposureReceipt } from "./exposure-receipt-intake.js";
import { exposureReceiptSurfaceSchema } from "./exposure-receipt-schema.js";
import {
  REVIEW_LANE_KNOWN_TASK_TYPES,
  REVIEW_LANE_CAPABILITY_ENDPOINT,
  REVIEW_BOUNDED_CONTRACT_VERSION,
  REVIEWER_USEFULNESS_ROUTE_SUFFIX,
  reviewLaneCapability,
  reviewerUsefulnessRecordingCapabilityForPrincipal,
  parseReviewerUsefulnessWriteBody,
  type ReviewLaneReviewerUsefulness,
  type ReviewerUsefulnessPrincipal,
} from "./review-bounded.js";

import { ingressTaskType } from "./task-type-identity.js";
import {
  LEARNING_TASK_PREFLIGHT_ENDPOINT,
  LEARNING_TASK_PREFLIGHT_TTL_MS,
  LearningTaskContractError,
  createLearningTaskGatewayEcho,
  createLearningTaskCapabilityEpoch,
  learningTaskObservedRequestFingerprint,
  parseHuginRequestStamp,
  validateHuginRequestStamp,
  type HuginRequestStamp,
  type LearningTaskGatewayEcho,
  type LearningTaskCapabilityEpoch,
} from "./learning-task-contract.js";
import {
  claimLearningTaskAdmission,
  lookupLearningTaskAdmission,
  releaseLearningTaskAdmission,
  type LearningTaskAdmission,
  type LearningTaskAdmissionIdentity,
} from "./learning-task-admission-store.js";
import {
  DEFAULT_DELEGATE_JOB_LIMITS,
  DelegateJobQueue,
  getDelegateJob,
  getDelegateJobByAdmission,
  type DelegateJobRunner,
  type DelegateJobUsage,
  type DelegateJobSubmission,
} from "./delegate-jobs.js";
import {
  ROSTER_PROPOSAL_PRINCIPAL,
  RosterProposalContractError,
  admitRosterProposal,
  ensureRosterProposalSchema,
  expireRosterProposals,
  getRosterProposalForPrincipal,
  type RosterAdmissionDependencies,
} from "./roster-proposal.js";
import {
  beginTraceSpan,
  beginGatewayTrace,
  currentTraceHeaders,
  recordCompletedSpan,
  recordReadinessObservation,
  setTraceDefaults,
  withTraceSpan,
  type GatewayTraceHandle,
} from "./tracing.js";

/**
 * Authenticated LAN gateway — the "endpoint with suitable auth" that sits in front of
 * LM Studio. LM Studio's own server ignores its API key, so this gateway is what makes
 * the box safe to plug into the router:
 *
 *   • per-key bearer-token auth (keystore) with a legacy static-key fallback
 *   • two-lane admission control (owner preempts guest under GPU contention)
 *   • per-key RPM / TPM / daily-token quotas
 *   • a uniform OpenAI-shaped error envelope on every auth / inference failure
 *   • OpenAI-compatible /v1/chat/completions proxy + /delegate orchestrated path
 *   • /admin/models/* + /admin/keys* (mint / list / revoke)
 *   • /ledger, /healthz, /models, /models/residency (read-only)
 *
 * Safety default: it refuses to bind a non-loopback host with no API keys configured —
 * you cannot accidentally expose an unauthenticated endpoint to the LAN.
 */

// ─── Principal resolution ──────────────────────────────────────────────────────────

interface PrincipalContext {
  /** Concrete credential alias; rotates with the key. */
  alias: string;
  /** Stable owner identity shared by a key-rotation family. */
  logicalAlias: string;
  tier: Tier;
  scope: KeyScope;
  isAdmin: boolean;
  /** Read-only monitoring principal — limited to GET /healthz, /ledger, /metrics, /models*. */
  isMonitor?: boolean;
  modelAllowList: string[];
  systemOneModelAllowList: string[];
  embeddingModelAllowList: string[];
  limits: QuotaLimits;
  maxParallel: number;
  /**
   * sha256(token) for a minted store key — the handle credit accounting keys on. null for
   * legacy static keys (which have no per-key credit row).
   */
  keyHash: string | null;
  /** Lifetime credit cap snapshot (0 = unlimited). null when there is no credit row. */
  creditLimit: number;
  creditsUsed: number;
  /**
   * INFER-518: set when the credential is an OAuth access token. The principal then mirrors the
   * grant's backing key, and the gateway accepts it on POST /mcp only.
   */
  oauthGrantId?: string;
  /** INFER-525: re-resolve the exact presented credential (see McpPrincipal.revalidate). */
  revalidate?: () => { scope: KeyScope; keyHash: string | null } | null;
}

/** Closed route allow-list for scope `ask` (INFER-450). Keys are `${METHOD} ${pathname}`. */
const ASK_SCOPE_ROUTES: ReadonlySet<string> = new Set([
  "POST /mcp",
  "GET /portal/me",
  "GET /portal/capture-policy",
  "GET /v1/models",
  "GET /healthz",
]);

function keyMatches(provided: string, keys: string[]): boolean {
  if (keys.length === 0) return false;
  const ph = createHash("sha256").update(provided).digest();
  return keys.some((k) => timingSafeEqual(ph, createHash("sha256").update(k).digest()));
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers["authorization"] ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(Array.isArray(header) ? header[0] ?? "" : header);
  return m ? m[1]!.trim() : null;
}

/**
 * Resolve a request to a principal. The keystore is the primary path; the legacy static
 * keys are a fallback so existing deployments keep working. Returns null on no/invalid key.
 */
function resolvePrincipal(
  req: IncomingMessage,
  cfg: HomeserverConfig
): PrincipalContext | null {
  const token = bearerToken(req);
  if (!token) return null;

  // (0) INFER-518 OAuth access token: resolves to its grant's backing key, never to a static key.
  if (isOAuthAccessToken(token)) {
    if (cfg.oauth.enabled !== "on") return null;
    const resolved = resolveAccessToken(token);
    if (!resolved) return null;
    const key = resolved.key;
    return {
      alias: key.alias,
      logicalAlias: key.logicalAlias ?? key.alias,
      tier: key.tier,
      scope: key.scope,
      isAdmin: false,
      isMonitor: false,
      modelAllowList: key.modelAllowList,
      systemOneModelAllowList: key.systemOneModelAllowList,
      embeddingModelAllowList: key.embeddingModelAllowList,
      limits: { rpm: key.rpm, tpm: key.tpm, dailyTokenBudget: key.dailyTokenBudget },
      maxParallel: key.maxParallel,
      keyHash: key.keyHash,
      creditLimit: key.creditLimit,
      creditsUsed: key.creditsUsed,
      oauthGrantId: resolved.grantId,
      revalidate: () => {
        const again = cfg.oauth.enabled === "on" ? resolveAccessToken(token, new Date(), { touch: false }) : null;
        return again === null || again.grantId !== resolved.grantId ? null : { scope: again.key.scope, keyHash: again.key.keyHash };
      },
    };
  }

  // (1) keystore
  const rec = lookupKey(token);
  if (rec) {
    return {
      alias: rec.alias,
      logicalAlias: rec.logicalAlias ?? rec.alias,
      tier: rec.tier,
      scope: rec.scope,
      isAdmin: rec.scope === "admin",
      isMonitor: rec.scope === "monitor",
      modelAllowList: rec.modelAllowList,
      systemOneModelAllowList: rec.systemOneModelAllowList,
      embeddingModelAllowList: rec.embeddingModelAllowList,
      limits: { rpm: rec.rpm, tpm: rec.tpm, dailyTokenBudget: rec.dailyTokenBudget },
      maxParallel: rec.maxParallel,
      keyHash: rec.keyHash,
      creditLimit: rec.creditLimit,
      creditsUsed: rec.creditsUsed,
      revalidate: () => {
        const again = lookupKey(token);
        return again === null ? null : { scope: again.scope, keyHash: again.keyHash };
      },
    };
  }

  // Static keys. Evaluate every list first, then refuse if the token matches ANY list that the
  // kill switch has disabled: a value configured in two lists must not fall through to the
  // still-enabled one (INFER-152). Each match is computed unconditionally so timing does not
  // depend on the switch.
  const matchAdmin = keyMatches(token, cfg.adminApiKeys);
  const matchUser = keyMatches(token, cfg.apiKeys);
  const matchMonitor = keyMatches(token, cfg.monitorApiKeys);
  const sw = cfg.disableStaticKeys;
  if ((matchAdmin && sw.admin) || (matchUser && sw.user) || (matchMonitor && sw.monitor)) {
    return null;
  }

  // (2) legacy admin static key
  if (matchAdmin) {
    return {
      alias: "static:admin",
      logicalAlias: "static:admin",
      tier: "owner",
      scope: "admin",
      isAdmin: true,
      modelAllowList: [],
      systemOneModelAllowList: [],
      embeddingModelAllowList: [],
      limits: keyLimits(cfg),
      maxParallel: cfg.keyDefaults.maxParallel,
      keyHash: null,
      creditLimit: 0,
      creditsUsed: 0,
    };
  }

  // (3) legacy user static key
  if (matchUser) {
    return {
      alias: "static:user",
      logicalAlias: "static:user",
      tier: "guest",
      scope: "inference",
      isAdmin: false,
      modelAllowList: [],
      systemOneModelAllowList: [],
      embeddingModelAllowList: [],
      limits: keyLimits(cfg),
      maxParallel: cfg.keyDefaults.maxParallel,
      keyHash: null,
      creditLimit: 0,
      creditsUsed: 0,
    };
  }

  // (4) legacy monitor static key — a read-only monitoring scope (e.g. Heimdall's dashboard).
  // isAdmin stays false (admin gating is unaffected); the request handler restricts this
  // principal to GET /healthz, /ledger, /metrics and 403s everything else.
  if (matchMonitor) {
    return {
      alias: "static:monitor",
      logicalAlias: "static:monitor",
      tier: "guest",
      scope: "inference",
      isAdmin: false,
      isMonitor: true,
      modelAllowList: [],
      systemOneModelAllowList: [],
      embeddingModelAllowList: [],
      limits: keyLimits(cfg),
      maxParallel: cfg.keyDefaults.maxParallel,
      keyHash: null,
      creditLimit: 0,
      creditsUsed: 0,
    };
  }

  return null;
}

function keyLimits(cfg: HomeserverConfig): QuotaLimits {
  return {
    rpm: cfg.keyDefaults.rpm,
    tpm: cfg.keyDefaults.tpm,
    dailyTokenBudget: cfg.keyDefaults.dailyTokenBudget,
  };
}

// ─── Per-key in-flight tracking ──────────────────────────────────────────────────────

const keyInflight = new Map<string, number>();
// Audio multipart bodies are buffered before GPU admission, so they need a separate bounded
// process-wide gate. This is deliberately independent of the GPU slot budget.
const audioUploadAdmission = new AudioUploadAdmission();
// One CPU embedding call per gateway instance matches the sidecar's single server slot and
// prevents queued sidecar calls from occupying every shared GPU admission slot.
const embeddingInFlight = new WeakSet<AdmissionController>();

function incInflight(alias: string): void {
  keyInflight.set(alias, (keyInflight.get(alias) ?? 0) + 1);
}
function decInflight(alias: string): void {
  const n = (keyInflight.get(alias) ?? 1) - 1;
  if (n <= 0) keyInflight.delete(alias);
  else keyInflight.set(alias, n);
}
/**
 * INFER-573: the per-key in-flight tracker handed to MCP. Module-scoped on purpose: a closure
 * created inside `handleRequest` would keep that request (and its Authorization header) reachable
 * from any async job that stores the tracker.
 */
const MCP_KEY_INFLIGHT = {
  inc: incInflight,
  dec: decInflight,
  current: (alias: string): number => keyInflight.get(alias) ?? 0,
};

/**
 * Shared settlement tail for synchronous requests holding an admission slot. `quotaUsage` keeps each
 * route's unit (tokens, audio seconds, or images) separate from `actualCredits`. A failed call
 * passes zero so the exact quota/credit reservations are released. Async image workers settle in
 * their own lifecycle and do not use this helper.
 */
function settlePostAdmissionUsage(input: {
  release: () => void;
  principal: Pick<PrincipalContext, "alias" | "tier" | "keyHash">;
  node?: "m5" | "orin";
  quotaUsage: number;
  quotaReservation: QuotaReservation;
  creditReserved: boolean;
  reservedCredits: number;
  actualCredits: number;
  /** Set when the caller settles the reservations itself, together with its own durable state. */
  settleUsage?: ((usage: DelegateJobUsage) => void) | undefined;
}): void {
  input.release();
  decInflight(input.principal.alias);
  inflightDec(input.principal.tier, input.node);
  if (input.settleUsage !== undefined) {
    input.settleUsage({ quotaTokens: input.quotaUsage, creditTokens: input.actualCredits });
    return;
  }
  recordUsage(input.principal.alias, input.quotaUsage, Date.now(), input.quotaReservation);
  if (input.principal.keyHash !== null) {
    if (input.creditReserved) {
      reconcileCredits(input.principal.keyHash, input.reservedCredits, input.actualCredits);
    } else {
      recordCreditUsage(input.principal.keyHash, input.actualCredits);
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────────

/**
 * Serialize an HTTP JSON response without allowing JavaScript's special
 * `JSON.stringify(undefined) === undefined` result to become an empty 2xx body.
 *
 * A route which accidentally hands us no top-level value is a server failure, not
 * a successful empty response. Keeping this at the shared write boundary covers
 * every JSON route, including `/delegate`, without changing task-type semantics.
 */
export function serializeJsonResponse(body: unknown): { status: number; payload: string } {
  const payload = JSON.stringify(body);
  if (payload === undefined) {
    const error = makeError("internal_error");
    return { status: error.status, payload: JSON.stringify(error.body) };
  }
  return { status: 200, payload };
}

function sendJson(res: JsonSink, status: number, body: unknown, headers?: Record<string, string>): void {
  const serialized = serializeJsonResponse(body);
  res.writeHead(serialized.status === 200 ? status : serialized.status, {
    "content-type": "application/json",
    ...(serialized.status === 200 && headers ? headers : {}),
  });
  res.end(serialized.payload);
}
function reviewerUsefulnessWriteResponse(args: {
  ledgerId: string;
  taskType: string;
  usefulness: ReviewLaneReviewerUsefulness;
  reviewerIdentity: string;
  reviewerUsefulnessTs: string;
  notes: string | null;
  writeState: "recorded" | "unchanged";
}): {
  ledgerId: string;
  taskType: string;
  reviewerUsefulness: ReviewLaneReviewerUsefulness;
  reviewerIdentity: string;
  reviewerUsefulnessTs: string;
  notesPresent: boolean;
  noteChars: number;
  writeState: "recorded" | "unchanged";
} {
  return {
    ledgerId: args.ledgerId,
    taskType: args.taskType,
    reviewerUsefulness: args.usefulness,
    reviewerIdentity: args.reviewerIdentity,
    reviewerUsefulnessTs: args.reviewerUsefulnessTs,
    notesPresent: args.notes !== null,
    noteChars: args.notes?.length ?? 0,
    writeState: args.writeState,
  };
}

function reviewerUsefulnessPrincipal(
  principal: PrincipalContext | null,
): ReviewerUsefulnessPrincipal | null {
  if (principal === null) return null;
  return {
    tier: principal.tier,
    scope: principal.scope,
    keyHash: principal.keyHash,
    logicalAlias: principal.logicalAlias,
  };
}

function reviewerUsefulnessRouteDeniedMessage(principal: PrincipalContext | null): string {
  const capability = reviewerUsefulnessRecordingCapabilityForPrincipal(
    reviewerUsefulnessPrincipal(principal),
  );
  switch (capability.availabilityReason) {
    case "missing_reviewer_identity":
      return "Reviewer usefulness recording requires a non-empty authenticated logical alias.";
    case "requires_minted_owner_admin":
      return "Reviewer usefulness recording requires a minted owner-admin key.";
    case "requires_owner_admin":
    default:
      return "Reviewer usefulness recording requires a minted owner-admin key.";
  }
}

function reviewerUsefulnessConflictMessage(args: {
  existing: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
  attempted: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
}): string {
  return "Reviewer usefulness is already recorded differently (existing usefulness='"
    + (args.existing.reviewerUsefulness ?? "none")
    + "', reviewer='" + (args.existing.reviewerUsefulnessBy ?? "none")
    + "', ts='" + (args.existing.reviewerUsefulnessTs ?? "none")
    + "', notesPresent=" + String(args.existing.notesPresent)
    + ", noteChars=" + String(args.existing.noteChars)
    + "); attempted usefulness='" + (args.attempted.reviewerUsefulness ?? "none")
    + "', reviewer='" + (args.attempted.reviewerUsefulnessBy ?? "none")
    + "', notesPresent=" + String(args.attempted.notesPresent)
    + ", noteChars=" + String(args.attempted.noteChars)
    + ". Exact retries are idempotent; differing overwrites are rejected.";
}

function reviewerUsefulnessConflictResponse(
  message: string,
  conflict: unknown,
): { error: ReturnType<typeof makeError>["body"]["error"]; conflict: unknown } {
  const { body } = makeError("reviewer_usefulness_conflict", { message });
  return {
    error: body.error,
    conflict,
  };
}

function reviewerUsefulnessConflictApiShape(conflict: {
  kind: "wrong_task_type";
  taskType: string;
} | {
  kind: "shadow";
} | {
  kind: "superseded";
} | {
  kind: "missing_verifier";
} | {
  kind: "already_recorded";
  mismatchFields: string[];
  existing: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
  attempted: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
}): unknown {
  if (conflict.kind !== "already_recorded") return conflict;
  return {
    kind: conflict.kind,
    mismatchFields: conflict.mismatchFields,
    existing: {
      reviewerUsefulness: conflict.existing.reviewerUsefulness,
      reviewerIdentity: conflict.existing.reviewerUsefulnessBy,
      reviewerUsefulnessTs: conflict.existing.reviewerUsefulnessTs,
      notesPresent: conflict.existing.notesPresent,
      noteChars: conflict.existing.noteChars,
    },
    attempted: {
      reviewerUsefulness: conflict.attempted.reviewerUsefulness,
      reviewerIdentity: conflict.attempted.reviewerUsefulnessBy,
      reviewerUsefulnessTs: conflict.attempted.reviewerUsefulnessTs,
      notesPresent: conflict.attempted.notesPresent,
      noteChars: conflict.attempted.noteChars,
    },
  };
}

function assertNeverConflict(conflict: never): never {
  throw new Error(`Unhandled reviewer usefulness conflict kind: ${JSON.stringify(conflict)}`);
}

function hasJsonContentType(req: IncomingMessage): boolean {
  const header = req.headers["content-type"];
  const value = Array.isArray(header) ? (header[0] ?? "") : (header ?? "");
  return /^application\/json(?:\s*(?:;|$))/i.test(value);
}

function projectLedgerRowForRead(
  principal: PrincipalContext,
  row: NonNullable<ReturnType<typeof getDelegationById>>,
): Record<string, unknown> {
  return {
    ...row,
    reviewerUsefulnessNotes: principal.isMonitor ? null : row.reviewerUsefulnessNotes,
  };
}


interface ModelResidencyResponseRow {
  model: string;
  state: string;
  ttl: number | null;
  classification: ModelResidencyDiagnostic["classification"];
  /** Active / idle / unknown, separate from residency: `ready` never means generating. */
  activity: ModelResidencyDiagnostic["activity"];
  lastUse:
    | Pick<LatestSuccessfulModelUse, "ts" | "route" | "outcome"> & { alias?: string | null }
    | null;
}

type ModelResidencyResponse =
  | { models: ModelResidencyResponseRow[]; hostMemory: HostMemoryResponse; gpuAttribution: GpuAttribution; resourceEvidence: ResourceEvidence; activityEvidence: ActivityEvidence; status?: never }
  | { status: "unavailable"; resourceEvidence: ResourceEvidence; models?: never };

/**
 * Activity provenance for /models/residency (INFER-376). Gateway admission counters cover only
 * gateway-admitted traffic; direct loopback `/slots` probes cover all backend traffic on ready
 * llama-server entries (never calling llama-swap `/upstream/<model>/...`).
 */
interface ActivityEvidence {
  gateway: {
    coverage: "gateway_admitted_only";
    perModel: true;
    inflight: number;
    ownerQueued: number;
    maintenance: "off" | "guest" | "exclusive";
    observedAt: string;
  };
  backend: BackendActivityEvidence;
}

interface ResourceEvidence {
  admissionMode: HostMemoryAdmissionMode;
  oom: {
    status: "available" | "unknown";
    oomKillCount: number | null;
    observedAt: string | null;
  };
}

interface HostMemoryResponse {
  status: "available" | "unknown";
  memTotalBytes: number | null;
  memAvailableBytes: number | null;
  cmaFreeBytes: number | null;
  gttUsedBytes: number | null;
  gttTotalBytes: number | null;
  /** Device-wide counters cannot be attributed to external models from these observations. */
  gttAccounting: "unattributed" | "unknown";
}

function narrowHostMemory(result: HostMemoryReadResult): HostMemoryResponse {
  if (!result.ok) {
    return {
      status: "unknown",
      memTotalBytes: null,
      memAvailableBytes: null,
      cmaFreeBytes: null,
      gttUsedBytes: null,
      gttTotalBytes: null,
      gttAccounting: "unknown",
    };
  }
  const { memory } = result;
  const hasGttCounters = memory.gttUsedBytes !== null && memory.gttTotalBytes !== null;
  return {
    status: "available",
    memTotalBytes: memory.memTotalBytes,
    memAvailableBytes: memory.memAvailableBytes,
    cmaFreeBytes: memory.cmaFreeBytes,
    gttUsedBytes: memory.gttUsedBytes,
    gttTotalBytes: memory.gttTotalBytes,
    gttAccounting: hasGttCounters ? "unattributed" : "unknown",
  };
}

async function readHostMemoryForResidency(reader: () => Promise<HostMemoryReadResult>): Promise<HostMemoryResponse> {
  try {
    return narrowHostMemory(await reader());
  } catch (err) {
    // Diagnostics must remain content-blind and available even if the best-effort reader throws.
    const name = err instanceof Error ? err.name : typeof err;
    console.warn("[model-residency] host memory reader failed", /^[A-Za-z]{1,40}$/.test(name) ? name : "unknown");
    return narrowHostMemory({ ok: false, error: "host memory reader failed" });
  }
}

async function readResourceEvidence(
  admissionMode: HostMemoryAdmissionMode,
  reader: () => Promise<number | null>,
): Promise<ResourceEvidence> {
  try {
    const oomKillCount = await reader();
    if (oomKillCount !== null && Number.isSafeInteger(oomKillCount) && oomKillCount >= 0) {
      return {
        admissionMode,
        oom: { status: "available", oomKillCount, observedAt: new Date().toISOString() },
      };
    }
  } catch {
    // OOM evidence is best effort and must not expose reader failures through HTTP or logs.
  }
  return { admissionMode, oom: { status: "unknown", oomKillCount: null, observedAt: null } };
}

/** Bound on the serving-GPU GTT read for attribution (INFER-355); a sysfs read is normally µs. */
const SERVING_GTT_READ_TIMEOUT_MS = 250;
/** The one outstanding serving-GPU GTT read, if any (it may outlive the request that started it). */
let servingGttReadInFlight: Promise<number | null> | null = null;

/** Bound on the second residency snapshot around the GTT read (INFER-355), body parsing included. */
const RESIDENCY_REOBSERVATION_TIMEOUT_MS = 2_000;

/** Read and narrow the content-blind model-residency diagnostic for the HTTP surface. */
/**
 * The optional attribution probe must not push a successful residency read past a caller's
 * deadline (the readiness journey allows 5 s for the whole request). It runs only while the
 * handler is inside this budget, and never longer than RESIDENCY_REOBSERVATION_TIMEOUT_MS.
 */
const RESIDENCY_ATTRIBUTION_BUDGET_MS = 2_500;

async function readModelResidency(
  includeAlias: boolean,
  readMemory: () => Promise<HostMemoryReadResult>,
  admissionMode: HostMemoryAdmissionMode,
  readOom: () => Promise<number | null>,
  readAdmission: () => AdmissionState,
  attribution: {
    peakBytesByModel: ReadonlyMap<string, number>;
    gttMinBytesByModel: ReadonlyMap<string, number>;
    baselineBytes?: number;
    servingPciAddress?: string;
    readServingGttUsed: (pciAddress: string) => Promise<number | null>;
  },
  readModelInFlight?: (model: string) => number,
): Promise<ModelResidencyResponse> {
  const handlerStartedAtMs = performance.now(); // monotonic: a clock rewind must not extend the budget
  const resourceEvidence = await readResourceEvidence(admissionMode, readOom);
  let snapshot: Awaited<ReturnType<typeof getRunningSnapshotWithActivity>>;
  try {
    snapshot = await getRunningSnapshotWithActivity();
  } catch (error) {
    if (error instanceof RunningSnapshotUnavailableError) {
      // An unavailable observation is not an idle backend. Keep the response safe and
      // explicit so consumers do not infer that no models are resident.
      return { status: "unavailable", resourceEvidence };
    }
    throw error;
  }
  const running = snapshot.running;
  const nowMs = Date.now();
  const models = [...new Set(running.map((entry) => entry.model))];
  const lastUseByModel = Object.fromEntries(
    models.map((model) => [model, getLatestSuccessfulModelUse("m5", model)] as const)
  ) as Record<string, LatestSuccessfulModelUse | null>;
  const lifecycleStartAtMsByModel = getCurrentModelLifecycleStartAtMsByModel(models);
  const activitySamplesByModel: Record<string, ModelActivitySample[]> = Object.create(null);
  const activeCountByModel: Record<string, number> = Object.create(null);
  for (const model of models) {
    const backendSamples = Object.hasOwn(snapshot.activitySamplesByModel, model)
      ? snapshot.activitySamplesByModel[model]!
      : [];
    const gwActive = readModelInFlight === undefined ? null : Math.max(0, Math.floor(readModelInFlight(model)));
    const samples = activitySamplesFor(snapshot, model, gwActive, nowMs);
    if (samples.length > 0) activitySamplesByModel[model] = samples;
    const backendSample = backendSamples[0];
    if (backendSample !== undefined) activeCountByModel[model] = backendSample.activeCount;
    else if (gwActive !== null && gwActive > 0) activeCountByModel[model] = gwActive;
  }
  const facts: ModelResidencyFacts = {
    lastUseAtMsByModel: Object.fromEntries(
      models.flatMap((model) => {
        const use = lastUseByModel[model];
        return use === null ? [] : [[model, use.ts]];
      })
    ),
    lifecycleStartAtMsByModel,
    activeCountByModel,
    activitySamplesByModel,
  };
  const modelsOutput = diagnoseModelResidency({ running, facts, nowMs }).map((diagnostic) => {
    const use = lastUseByModel[diagnostic.model];
    return {
      model: diagnostic.model,
      state: diagnostic.state,
      ttl: diagnostic.ttlSeconds,
      classification: diagnostic.classification,
      activity: diagnostic.activity,
      lastUse:
        use === undefined || use === null
          ? null
          : includeAlias
            ? { ts: use.ts, alias: use.alias, route: use.route, outcome: use.outcome }
            : { ts: use.ts, route: use.route, outcome: use.outcome },
    };
  });
  const hostMemory = await readHostMemoryForResidency(readMemory);
  // GPU attribution reads only the configured serving GPU: the host-memory pair is the first
  // readable card, which on a multi-GPU host need not be the one serving the models. The read is
  // capped by what is left of the attribution budget, and at most one is outstanding: a stalled
  // sysfs read keeps its filesystem worker until it settles, so overlapping callers get unknown
  // instead of starting another blocked read.
  let servingGttUsed: number | null = null;
  const gttBudgetMs = Math.min(
    SERVING_GTT_READ_TIMEOUT_MS,
    RESIDENCY_ATTRIBUTION_BUDGET_MS - (performance.now() - handlerStartedAtMs),
  );
  if (attribution.servingPciAddress !== undefined && gttBudgetMs > 0 && servingGttReadInFlight === null) {
    const read = Promise.resolve()
      .then(() => attribution.readServingGttUsed(attribution.servingPciAddress!))
      .catch(() => null);
    servingGttReadInFlight = read;
    void read.finally(() => {
      if (servingGttReadInFlight === read) servingGttReadInFlight = null;
    });
    let gttTimer: NodeJS.Timeout | undefined;
    try {
      servingGttUsed = await Promise.race([
        read,
        new Promise<null>((resolve) => {
          gttTimer = setTimeout(() => resolve(null), gttBudgetMs);
          gttTimer.unref?.();
        }),
      ]);
    } finally {
      if (gttTimer !== undefined) clearTimeout(gttTimer);
    }
  }
  // Re-observe residency after the counter read so a swap during the read is not attributed.
  let runningAfter: Awaited<ReturnType<typeof getRunningSnapshot>> | null = null;
  const probeBudgetMs = Math.min(
    RESIDENCY_REOBSERVATION_TIMEOUT_MS,
    RESIDENCY_ATTRIBUTION_BUDGET_MS - (performance.now() - handlerStartedAtMs),
  );
  if (servingGttUsed !== null && probeBudgetMs > 0) {
    // The deadline covers the whole call including body parsing: fetchWithTimeout stops timing
    // once headers arrive, and a stalled body must not withhold the diagnostic already gathered.
    const probe = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      runningAfter = await Promise.race([
        getRunningSnapshot(probe.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            probe.abort();
            reject(new Error("residency re-observation timed out"));
          }, probeBudgetMs);
          timer.unref?.();
        }),
      ]);
    } catch {
      runningAfter = null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // A non-2xx answer returns before its body is read; abort so no connection is left open.
      probe.abort();
    }
  }
  const gpuAttribution = attributeGpuMemory({
    servingDeviceBound: attribution.servingPciAddress !== undefined,
    gttUsedBytes: servingGttUsed,
    residentBefore: running,
    residentAfter: runningAfter,
    peakBytesByModel: attribution.peakBytesByModel,
    gttMinBytesByModel: attribution.gttMinBytesByModel,
    ...(attribution.baselineBytes === undefined ? {} : { baselineBytes: attribution.baselineBytes }),
  });
  const admission = readAdmission();
  const activityEvidence: ActivityEvidence = {
    gateway: {
      coverage: "gateway_admitted_only",
      perModel: true,
      inflight: admission.inflight,
      ownerQueued: admission.ownerQueued,
      maintenance: admission.maintenanceMode === true ? (admission.maintenanceScope ?? "guest") : "off",
      observedAt: new Date(nowMs).toISOString(),
    },
    backend: snapshot.backendActivity,
  };
  return { models: modelsOutput, hostMemory, gpuAttribution, resourceEvidence, activityEvidence };
}

/** Bound on the live model observation behind GET /ops/host; past it the models are unknown. */
const HOST_MODELS_TIMEOUT_MS = 2_500;

/** Loaded models and whether each is working, for GET /ops/host (INFER-376); null when unknown. */
async function readHostModels(readModelInFlight: (model: string) => number): Promise<HostModel[] | null> {
  try {
    const snapshot = await getRunningSnapshotWithActivity(AbortSignal.timeout(HOST_MODELS_TIMEOUT_MS));
    const nowMs = Date.now();
    return [...new Map(snapshot.running.map((entry) => [entry.model, entry])).values()].map(({ model, state }) => {
      const activity = classifyModelActivity(activitySamplesFor(snapshot, model, readModelInFlight(model), nowMs), nowMs);
      return { model, state, activity: activity.state, active_count: activity.activeCount };
    });
  } catch (error) {
    // The page shows "unknown"; the log keeps only the error class, never a backend message.
    console.warn("[ops-host] model observation failed", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

// ─── Portal HTML (self-service invite → key page) ──────────────────────────────────

const PORTAL_HTML_PATH = join(dirname(fileURLToPath(import.meta.url)), "portal.html");
let _portalHtml: string | null = null;
const portalByEmbeddingMedia = new Map<boolean, string>();

/**
 * Load the portal page. Cached after the first read (it is a static asset that ships with
 * the gateway). The page is fully self-contained — inline CSS/JS, no external assets — so it
 * works behind Tailscale / Cloudflare with no CDN dependency.
 */
function portalHtml(embeddingMediaEnabled = false): string {
  if (_portalHtml === null) _portalHtml = readFileSync(PORTAL_HTML_PATH, "utf-8");
  const cached = portalByEmbeddingMedia.get(embeddingMediaEnabled);
  if (cached !== undefined) return cached;
  const rendered = _portalHtml
    .replace("<!-- EMBEDDING_USES -->", embeddingMediaEnabled
      ? "Text, code, PNG/JPEG images, PCM WAV audio and MP4 video vectors<br>768, 512, 256 or 128 dimensions"
      : "Text and code vectors<br>768, 512, 256 or 128 dimensions")
    .replace("<!-- EMBEDDING_DESC -->", embeddingMediaEnabled
      ? "EmbeddingGemma 2 accepts bounded inline images, audio, video and mixed text/media as well as text/code. Confirm that the model appears in your authenticated /v1/models response; the runtime and your key grant must both be active. Successful calls use ordinary input-token credits and rate limits."
      : "The first EmbeddingGemma 2 serving path accepts text and code. Confirm that embeddinggemma-2 appears in your authenticated /v1/models response; the runtime and your key grant must both be active. Successful calls use ordinary input-token credits and rate limits. Image, audio and video embeddings are not enabled on this endpoint.")
    .replace("<!-- EMBEDDING_MEDIA_EXAMPLE -->", embeddingMediaEnabled
      ? `<p><strong>Inline media embeddings (after model-list check):</strong></p>
        <pre>{"model":"embeddinggemma-2","input":[{"content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,&lt;BASE64&gt;"}}]}],"dimensions":256}</pre>
        <p>Use the same wrapped <span class="badge mono">content</span> shape with
          <span class="badge mono">input_audio:{data,format:"wav"}</span> or
          <span class="badge mono">input_video:{data,format:"mp4"}</span>. The data is raw base64 for WAV/MP4.
          You may mix up to four text/media parts per vector. PNG/JPEG images are limited to 2 MiB and
          2048×2048 pixels; PCM WAV to 3 MiB and 30 seconds; MP4 to 4 MiB, 10 seconds and 64 frames.
          Up to four wrapped vectors per request, with one video total. Media must be inline;
          remote and local URLs are rejected. Failed calls cost zero.</p>`
      : "");
  portalByEmbeddingMedia.set(embeddingMediaEnabled, rendered);
  return rendered;
}

// ─── Voice client (INFER-610) ─────────────────────────────────────────────────────

interface PinnedPage { html: string; csp: string }
const pinnedPages = new Map<string, PinnedPage>();

/**
 * The Swedish voice-assistant page (INFER-610). Static, self-contained and credential-free: the
 * caller pastes their own key and every model call goes through the ordinary authenticated routes
 * (/v1/audio/transcriptions, /v1/chat/completions, /v1/models) on this same origin.
 *
 * GET /host (INFER-601, the owner's host overview) is served the same way.
 *
 * The CSP allows exactly the page's own inline scripts and style block by SHA-256 (no
 * 'unsafe-inline'), because these pages can hold a key. The hashes are computed from
 * the shipped file once, so an edit to a page can never drift from its policy.
 */
function pinnedPage(file: "voice.html" | "host.html"): PinnedPage {
  const cached = pinnedPages.get(file);
  if (cached !== undefined) return cached;
  const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), file), "utf-8");
  const hashesOf = (tag: "script" | "style"): string => {
    const out: string[] = [];
    for (const m of html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "g"))) {
      out.push(`'sha256-${createHash("sha256").update(m[1] ?? "", "utf8").digest("base64")}'`);
    }
    return out.length > 0 ? out.join(" ") : "'none'";
  };
  // No style attributes in the page, so its <style> block is hash-pinned too. Scripted style
  // changes (element.style.*) go through the CSSOM, which CSP does not restrict.
  const csp = [
    "default-src 'self'",
    `script-src ${hashesOf("script")}`,
    `style-src ${hashesOf("style")}`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const page = { html, csp };
  pinnedPages.set(file, page);
  return page;
}

/**
 * Same hardening as sendHtml, except that the page runs only hash-pinned scripts and that /voice
 * may ask for the microphone of its own origin. connect-src stays 'self' (via default-src), so
 * captured audio can only reach this gateway's authenticated routes.
 */
function sendPinnedHtml(res: ServerResponse, file: "voice.html" | "host.html"): void {
  const page = pinnedPage(file);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": page.csp,
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": `geolocation=(), camera=(), microphone=${file === "voice.html" ? "(self)" : "()"}`,
  });
  res.end(page.html);
}

// ─── hs CLI (client/hs.mjs — served unauthenticated so friends can install before they have a key) ──

// hs.mjs lives two levels up from src/homeserver/ → repo root / client / hs.mjs.
// __dirname equivalent is the directory of this compiled/source file; step back to repo root.
const HS_MJS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "client", "hs.mjs");
let _hsMjs: string | null = null;

/**
 * Load the hs CLI. Cached after the first read (static asset — never changes at runtime).
 * This file is served unauthenticated at GET /hs (and alias GET /client/hs.mjs) so friends
 * can install it before they have a key, without needing public GitHub repo access.
 */
function hsMjs(): string {
  if (_hsMjs === null) _hsMjs = readFileSync(HS_MJS_PATH, "utf-8");
  return _hsMjs;
}

function sendJs(res: ServerResponse, status: number, js: string): void {
  res.writeHead(status, {
    "content-type": "text/javascript; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(js);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  // Hardening (Fix #7): tell the browser not to sniff the content type, and a tight CSP so the
  // self-contained portal page (inline CSS/JS only, no external assets) cannot pull or execute
  // anything off-origin. no-store keeps the unauthenticated page out of shared caches.
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "geolocation=(), camera=(), microphone=()",
  });
  res.end(html);
}

/**
 * Best-effort client IP for the per-IP public-surface throttle. Behind Cloudflare the real
 * client IP is in CF-Connecting-IP (the socket address is Cloudflare's edge). Fall back to the
 * raw socket address when that header is absent (direct LAN access). "unknown" is a single
 * shared bucket — fine as a conservative default (it only over-throttles).
 */
/** Strip an IPv4-mapped-IPv6 prefix so ::ffff:127.0.0.1 compares as 127.0.0.1. */
function normalizeIp(ip: string): string {
  return ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    n = ((n << 8) | octet) >>> 0;
  }
  return n;
}

/** True if `ip` is inside `entry` (an IPv4 CIDR) or exactly equals it (any family). */
function ipInCidr(ip: string, entry: string): boolean {
  const e = normalizeIp(entry.trim());
  if (e === "") return false;
  if (e === ip) return true; // exact match — covers ::1 and a bare IPv4
  const slash = e.indexOf("/");
  if (slash === -1) return false;
  const bits = Number(e.slice(slash + 1));
  const ipInt = ipv4ToInt(ip);
  const rangeInt = ipv4ToInt(e.slice(0, slash));
  if (ipInt === null || rangeInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    return false;
  }
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (rangeInt & mask);
}

/** True only when the immediate socket peer is a configured trusted reverse proxy. */
export function isTrustedProxy(remoteAddr: string, trusted: string[]): boolean {
  const ip = normalizeIp(remoteAddr);
  return trusted.some((entry) => ipInCidr(ip, entry));
}

/**
 * Resolve the rate-limit client identity. A forwarded client-IP header (CF-Connecting-IP)
 * is honored ONLY when the immediate socket peer is a trusted reverse proxy (e.g. the local
 * cloudflared tunnel); otherwise it is attacker-controlled and would let a client forge a fresh
 * rate-limit bucket per request — so we key on the real socket address. "unknown" is a single
 * conservative bucket (only over-throttles).
 */
export function clientIp(req: IncomingMessage, trustedProxies: string[]): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (remote !== "unknown" && isTrustedProxy(remote, trustedProxies)) {
    const cf = req.headers["cf-connecting-ip"];
    const hdr = Array.isArray(cf) ? cf[0] : cf;
    if (typeof hdr === "string" && hdr.trim() !== "") return hdr.trim();
  }
  return normalizeIp(remote);
}

/**
 * Read a JSON/text body. Shares readBuffer's reader and its idle-read bound, so a text route
 * cannot be held open by a client that stalls mid-body until Node's requestTimeout.
 */
export async function readBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024, idleMs = 30_000): Promise<string> {
  return (await readBuffer(req, maxBytes, idleMs)).toString("utf-8");
}

/** Thrown when a request body exceeds the size cap — caller maps it to HTTP 413. */
class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

type BoundedJsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "too_large" | "read_error" | "invalid_json" };

async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<BoundedJsonBodyResult> {
  let raw: string;
  try {
    raw = await readBody(req, maxBytes);
  } catch (err) {
    return { ok: false, reason: err instanceof BodyTooLargeError ? "too_large" : "read_error" };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

function sendBoundedJsonBodyError(
  failure: Extract<BoundedJsonBodyResult, { ok: false }>,
  res: ServerResponse,
  lctx: LogCtx,
): void {
  const tooLarge = failure.reason === "too_large";
  const errorClass = tooLarge ? "payload_too_large" : "invalid_request_error";
  lctx.status = tooLarge ? 413 : 400;
  lctx.outcome = "bad_request";
  lctx.errorClass = errorClass;
  const message = failure.reason === "invalid_json" ? "Request body must be valid JSON." : undefined;
  sendError(res, makeError(errorClass, message === undefined ? undefined : { message }));
}

/**
 * Read the request body as a raw Buffer (BINARY-SAFE — never decodes to utf-8). Used for the
 * multipart audio upload, where a utf-8 round-trip would corrupt the audio bytes.
 *
 * Hardening (DoS):
 *   • A declared Content-Length above `maxBytes` is rejected up-front (before buffering a single
 *     byte) — a malicious client cannot make us allocate by lying about a small body.
 *   • The actual streamed size is still capped during read (a chunked/unknown-length body, or a
 *     client whose body exceeds its own Content-Length, is aborted the moment it crosses the cap).
 *   • An idle-read timeout (`idleMs`) drops a slow-loris client that opens the connection and
 *     dribbles (or sends nothing): if no data arrives for idleMs, the socket is destroyed.
 *
 * Both the up-front and mid-stream over-cap cases reject with BodyTooLargeError so the caller can
 * return a distinct 413 (payload_too_large) rather than a generic 400.
 */
async function readBuffer(
  req: IncomingMessage,
  maxBytes = 32 * 1024 * 1024,
  idleMs = 30_000
): Promise<Buffer> {
  // Early rejection on a declared Content-Length over the cap — before buffering anything. We do
  // NOT destroy the socket here: the caller still has to write a 413 response, which requires the
  // connection to stay writable. resume() drains any in-flight body bytes so the socket is not held.
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    return Promise.reject(new BodyTooLargeError());
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    let idle: NodeJS.Timeout | null = null;
    const clearIdle = (): void => {
      if (idle) {
        clearTimeout(idle);
        idle = null;
      }
    };
    const cleanup = (): void => {
      clearIdle();
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("aborted", onAborted);
      req.removeListener("close", onClose);
      // IncomingMessage can emit `error` after `aborted`. Keep the handler until the request's
      // close event so that this late transport error cannot become an unhandled exception.
      if (req.closed) req.removeListener("error", onError);
      else req.once("close", removeLateErrorListener);
    };
    const removeLateErrorListener = (): void => {
      req.removeListener("error", onError);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      reject(err);
    };
    const armIdle = (): void => {
      clearIdle();
      idle = setTimeout(() => {
        // A slow-loris that never finishes: there is no clean response to send, so drop the socket.
        fail(new Error("request body read timed out"));
        req.destroy();
      }, idleMs);
    };
    const onData = (c: Buffer): void => {
      if (settled) return;
      armIdle(); // reset the idle clock on every chunk
      size += c.length;
      if (size > maxBytes) {
        settled = true;
        cleanup();
        // Stop buffering and reject, but keep the connection writable so the caller can send a 413.
        chunks.length = 0;
        req.resume();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(c);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const body = Buffer.concat(chunks);
      chunks.length = 0;
      resolve(body);
    };
    const onError = (err: Error): void => fail(err);
    const onAborted = (): void => fail(new Error("request body aborted"));
    const onClose = (): void => {
      if (!req.complete) fail(new Error("request body closed before completion"));
      removeLateErrorListener();
    };
    armIdle();
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

/** Estimate request token cost: prompt chars/4 + the (capped) max_tokens reservation. */
function estimateTokens(rawBody: string, effectiveMax: number): number {
  return Math.ceil(rawBody.length / 4) + effectiveMax;
}


interface ParsedChatBody {
  obj: Record<string, unknown>;
  model: string | null;
  requestedMax: number | null;
  stream: boolean;
  node: unknown;
}

function parseChatBody(raw: string): ParsedChatBody {
  const obj = JSON.parse(raw) as Record<string, unknown>;
  const model = typeof obj["model"] === "string" ? (obj["model"] as string) : null;
  // INFER-678: `max_completion_tokens` is OpenAI's current name for the same cap and what pi sends by
  // default. Ignoring it silently replaced the caller's limit with the fleet default.
  const mt = obj["max_tokens"] ?? obj["maxTokens"] ?? obj["max_completion_tokens"];
  const requestedMax = typeof mt === "number" ? mt : null;
  const stream = obj["stream"] === true;
  return { obj, model, requestedMax, stream, node: obj["node"] };
}

// ─── Spine wrapper ─────────────────────────────────────────────────────────────────

const OWNER_CLIENT_HEADER_RE = /^[A-Za-z0-9._:@/-]{1,64}$/;
const OWNER_USER_AGENT_TOKEN_RE = /^[A-Za-z0-9._/-]{1,48}$/;

/**
 * INFER-663: bounded, owner-only client label for `GET /admin/admission` so tools/sessions sharing
 * an owner key (e.g. `gateway-owner-r6`) are distinguishable. Guest traffic always returns `null`.
 */
export function extractOwnerClientLabel(headers: IncomingHttpHeaders, tier: string): string | null {
  if (tier !== "owner") return null;
  const rawClient = headers["x-m5-client"];
  const clientVal = Array.isArray(rawClient) ? rawClient[0] : rawClient;
  if (typeof clientVal === "string") {
    const trimmed = clientVal.trim();
    if (OWNER_CLIENT_HEADER_RE.test(trimmed)) return trimmed;
  }
  const rawUa = headers["user-agent"];
  const uaVal = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  if (typeof uaVal === "string") {
    const firstToken = uaVal.trim().split(/\s+/)[0] ?? "";
    if (OWNER_USER_AGENT_TOKEN_RE.test(firstToken)) return firstToken;
  }
  return null;
}

/**
 * Logging-aware spine wrapper: same semantics as admitAndMeter but also updates the
 * per-request LogCtx with admission outcome, quota/busy error class, token counts,
 * and status. The LogCtx is emitted by handleRequest's finally block.
 *
 * handleChatProxy and handleDelegate return the actual token count used; for admission
 * and quota rejections the token count remains null (no inference ran).
 */
async function admitAndMeterLogged(
  res: ServerResponse,
  controller: AdmissionController,
  principal: PrincipalContext,
  requestedModel: string | null,
  estTokens: number,
  lctx: LogCtx,
  handler: () => Promise<MeteredResult>,
  surface: "chat" | "systemone" | "embedding" = "chat",
  /** Occupancy-view route label when it differs from `surface` (INFER-638), e.g. `delegate`. */
  admissionRoute?: string,
  /** Owner-only bounded client label for the occupancy view (INFER-663). */
  client: string | null = null,
): Promise<void> {
  // Lifetime credit cap (non-resetting). Refuse BEFORE any inference if the key has spent
  // its budget. Distinct from the daily-resetting quota below: this never frees up on its own.
  //
  // Done as an ATOMIC conditional reservation, not a snapshot read: the principal's
  // creditsUsed was read at auth time and could be stale, and two concurrent requests could
  // both pass a snapshot gate then both accrue real usage, overspending the cap (MEDIUM-1/2).
  // reserveCredits() debits `reserve` in a single conditional UPDATE that only succeeds while
  // the key is still under its limit; SQLite serializes the writes, so the cap holds under
  // concurrency. We reconcile reserve→real after the call. keyHash null = no credit row
  // (legacy static keys) → skip; those are uncapped by design.
  //
  // INFER-531: this early step is a read-only probe that keeps 402 ahead of the allow-list checks.
  // The authoritative debit is made together with the quota reservation in ONE SQLite transaction
  // (reserveCreditsAndQuota, below), so a quota refusal or a store fault never leaves a credit
  // debit that a second, possibly failing, refund write would have to undo.
  const creditReserve = estTokens;
  let creditReserved = false;
  const creditsExhausted = (): void => sendCreditsExhausted(res, lctx);
  if (principal.keyHash !== null && principal.creditLimit > 0 && !creditsWouldFit(principal.keyHash, creditReserve)) {
    creditsExhausted();
    return;
  }

  // Unwind the credit reservation on any pre-inference rejection below (allow-list / quota /
  // busy): reconcile reserve→0 so a request that never ran is not charged. Idempotent.
  const releaseReserve = (): void => {
    if (creditReserved) {
      reconcileCredits(principal.keyHash!, creditReserve, 0);
      creditReserved = false;
    }
  };
  const admissionTrace = beginTraceSpan("admission", {});
  let admissionTraceOutcome: string | null = null;
  const finishAdmissionTrace = (outcome: string): void => {
    if (admissionTraceOutcome !== null) return;
    admissionTraceOutcome = outcome;
    admissionTrace.finish({
      endedAtMs: Date.now(),
      outcome,
      errorClass: lctx.errorClass ?? (outcome === "error" ? "internal_error" : undefined),
    });
  };
  // Observe close before acquire: a completed request body is not a live response socket.
  const admissionGone = new AbortController();
  const onAdmissionClose = (): void => {
    if (!res.writableEnded) admissionGone.abort();
  };
  res.once("close", onAdmissionClose);
  if (res.destroyed && !res.writableEnded) admissionGone.abort();
  const admissionResult = await admissionTrace.run(async () => {
    let reservation: QuotaReservation | null = null;
    let release: (() => void) | null = null;
    let admissionThrew = false;
    try {
      if (admissionGone.signal.aborted) throw new AdmissionCancelled();
      // Model allow-list check.
      if (surface === "systemone" && (requestedModel === null || !systemOneGranted(principal, requestedModel))) {
        releaseReserve();
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "model_not_allowed";
        lctx.admission = "n/a";
        sendError(res, makeError("model_not_allowed", { param: "model" }));
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (surface === "embedding" && (requestedModel === null || !embeddingGranted(principal, requestedModel))) {
        releaseReserve();
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "model_not_allowed";
        lctx.admission = "n/a";
        sendError(res, makeError("model_not_allowed", { param: "model" }));
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (surface === "chat" && principal.modelAllowList.length > 0) {
        if (requestedModel === null) {
          releaseReserve();
          lctx.status = 403;
          lctx.outcome = "forbidden";
          lctx.errorClass = "model_not_allowed";
          lctx.admission = "n/a";
          sendError(
            res,
            makeError("model_not_allowed", {
              param: "model",
              message: `Your API key must specify a 'model'. Allowed models: ${principal.modelAllowList.join(", ")}.`,
            }),
          );
          finishAdmissionTrace(lctx.outcome);
          return { admitted: false as const };
        }
        if (!principal.modelAllowList.includes(requestedModel)) {
          releaseReserve();
          lctx.status = 403;
          lctx.outcome = "forbidden";
          lctx.errorClass = "model_not_allowed";
          lctx.admission = "n/a";
          sendError(
            res,
            makeError("model_not_allowed", {
              param: "model",
              message: `Your API key is not permitted to use model '${requestedModel}'.`,
            }),
          );
          finishAdmissionTrace(lctx.outcome);
          return { admitted: false as const };
        }
      }

      // Credits + quota in one transaction (INFER-531). On success this returns the quota
      // reservation handle (M1): the daily budget is debited atomically here, and the handle lets
      // recordUsage() reconcile the exact event + daily delta. A refusal leaves nothing debited.
      const reserved = reserveCreditsAndQuota({
        keyHash: principal.keyHash,
        creditLimit: principal.creditLimit,
        alias: principal.alias,
        limits: principal.limits,
        estTokens: creditReserve,
      });
      if (!reserved.ok && reserved.reason === "credits") {
        // A concurrent request spent the remaining credits after the early probe.
        creditsExhausted();
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (!reserved.ok) {
        sendQuotaRefusal(res, lctx, reserved.decision, estTokens, principal);
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }

      creditReserved = reserved.creditReserved;
      reservation = reserved.decision.reservation;

      // Admission.
      const admitStart = Date.now();
      release = await withTraceSpan("queue", {}, async () =>
        controller.acquire({
          lane: principal.tier as Lane,
          requestedModel,
          keyMaxParallel: principal.maxParallel,
          keyInflight: keyInflight.get(principal.alias) ?? 0,
          keyId: principal.alias,
          route: admissionRoute ?? surface,
          client,
          ...(principal.keyHash !== null
            ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
            : {}),
        }, admissionGone.signal),
      );
      // A grant and disconnect can meet before this continuation runs. Release that grant
      // through the same rollback path instead of starting any M5 or Orin handler.
      if (admissionGone.signal.aborted || (res.destroyed && !res.writableEnded)) {
        throw new AdmissionCancelled();
      }
      // queueWaitMs > 0 only when the owner had to wait (the acquire resolved via drainQueue).
      // For a direct admit it rounds to ~0ms, which we record as null (not meaningful).
      const waited = Date.now() - admitStart;
      lctx.queueWaitMs = waited > 5 ? waited : null;
      lctx.admission = "admitted";
      finishAdmissionTrace("ok");
      return { admitted: true as const, release, reservation };
    } catch (err) {
      if (err instanceof AdmissionCancelled) {
        release?.();
        releaseReserve();
        if (reservation !== null) recordUsage(principal.alias, 0, Date.now(), reservation);
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        lctx.admission = "n/a";
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (err instanceof AdmissionRejected) {
        releaseReserve();
        // M1: the quota check already DEBITED the daily estimate; a request rejected at admission
        // never ran, so roll that reservation back (reconcile to 0) — otherwise a busy box would
        // silently burn each rejected request's estimate against the caller's daily budget.
        if (reservation !== null) recordUsage(principal.alias, 0, Date.now(), reservation);
        sendAdmissionBusy(res, lctx, principal.tier, err);
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      release?.();
      releaseReserve();
      if (reservation !== null) recordUsage(principal.alias, 0, Date.now(), reservation);
      admissionThrew = true;
      throw err;
    } finally {
      finishAdmissionTrace(admissionThrew ? "error" : (lctx.outcome === "ok" ? "ok" : lctx.outcome));
    }
  }).finally(() => res.off("close", onAdmissionClose));
  if (!admissionResult.admitted) return;
  await runAdmitted({
    res, principal, lctx, surface, handler,
    release: admissionResult.release,
    reservation: admissionResult.reservation,
    creditReserved,
    creditReserve,
  });
}

function sendCreditsExhausted(res: ServerResponse, lctx: LogCtx): void {
  lctx.status = 402;
  lctx.outcome = "credits_exhausted";
  lctx.errorClass = "credits_exhausted";
  lctx.admission = "n/a";
  sendError(res, makeError("credits_exhausted"));
}

function sendQuotaRefusal(
  res: ServerResponse,
  lctx: LogCtx,
  q: Extract<QuotaDecision, { ok: false }>,
  estTokens: number,
  principal: PrincipalContext,
): void {
  const failure = describeQuotaFailure(q, estTokens, principal);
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
    }),
  );
}

function sendAdmissionBusy(res: ServerResponse, lctx: LogCtx, tier: Tier, err: AdmissionRejected): void {
  lctx.status = 503;
  lctx.outcome = "busy";
  lctx.errorClass = "server_busy";
  lctx.retryAfterS = err.retryAfterSeconds;
  lctx.admission = "busy";
  recordAdmissionRejection(tier);
  sendError(res, makeError("server_busy", { message: err.clientMessage, retryAfterSeconds: err.retryAfterSeconds, busyReason: toBusyReason(err.reason) }));
}

/** What a metered handler answers on: a real response, or the captured one of an async job. */
interface JsonSink {
  readonly statusCode: number;
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(payload?: string): unknown;
}

/**
 * The second half of the spine: run `handler` on a slot that is already held, then release the slot
 * and settle credits and quota from its real usage. Shared by the synchronous routes and the async
 * `/delegate/jobs` runner (INFER-63).
 */
async function runAdmitted(input: {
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
}): Promise<void> {
  const { res, principal, lctx, surface, handler, release, reservation, creditReserved, creditReserve } = input;
  startEnergy(lctx);
  incInflight(principal.alias);
  // Content-blind concurrency gauge: increment on admission acquire, decrement on release (below).
  inflightInc(principal.tier, lctx.node === "orin" ? "orin" : "m5");
  // C2 (HIGH): start at 0, NOT estTokens. The real usage is assigned only after handler()
  // RESOLVES successfully; if the upstream throws (timeout / connection reset / stream error)
  // actualTokens stays 0, so the finally block reconciles the credit reservation and the quota
  // estimate to ZERO — a failed request is never billed at the full estimate.
  let actualTokens = 0;
  let actualCreditTokens = 0;
  let creditsCharged = 0;
  // A background measurement must not observe the foreground request as active. Defer it
  // until this wrapper has released the admission lease and completed accounting.
  let afterRelease: (() => void) | undefined;
  try {
    const result = await handler();
    actualTokens = result.totalTokens;
    actualCreditTokens = result.billableTokens ?? result.totalTokens;
    afterRelease = result.afterRelease;
    // R6: the handler may already have classified a DISTINCT failure outcome (an upstream
    // connection/timeout failure, or a mid-stream abort that cannot change the already-sent 200
    // status). Preserve that — do NOT clobber it with the generic ok/error derivation below.
    // HANDLER_OWNED_OUTCOMES is the small allow-list of outcomes the handler sets itself.
    const handlerOwned = HANDLER_OWNED_OUTCOMES.has(lctx.outcome) ||
      ((surface === "systemone" || surface === "chat") && lctx.outcome === "bad_request");
    // handler() (handleChatProxy or handleDelegate) writes its own status before returning.
    // Best-effort: read res.statusCode if it was set.
    if (!handlerOwned) {
      lctx.status = res.statusCode > 0 ? res.statusCode : 200;
      lctx.outcome = lctx.status < 400 ? "ok" : "error";
    }
    // M3: carry the real prompt/completion breakdown so the token + credit Prometheus counters
    // increment for real traffic (the record site reads these from lctx).
    lctx.promptTokens = result.promptTokens;
    lctx.completionTokens = result.completionTokens;
    lctx.totalTokens = actualTokens;
    lctx.ttftMs = result.ttftMs;
    lctx.prefillMs = result.prefillMs ?? null;
    lctx.decodeMs = result.decodeMs ?? null;
    lctx.prefillTokens = result.prefillTokens ?? null;
    lctx.decodeTokens = result.decodeTokens ?? null;
    // C3: use the handler's canonicalized served model when present; otherwise KEEP the route's
    // already-canonicalized lctx.model (set before the spine ran). Never the raw request string,
    // and never an extra async call here — settling credits/quota in the finally must not be
    // delayed behind a listModels() round-trip.
    if (result.canonicalModel !== null) lctx.model = result.canonicalModel;
    // Content-blind TTFT histogram (streaming only — non-streaming leaves ttftMs null). Label is
    // the canonical served model only.
    if (result.ttftMs !== null) recordTtft(lctx.model, result.ttftMs);
  } finally {
    settleEnergy(lctx);
    settlePostAdmissionUsage({
      release,
      principal,
      node: lctx.node === "orin" ? "orin" : "m5",
      quotaUsage: actualTokens,
      quotaReservation: reservation,
      creditReserved,
      reservedCredits: creditReserve,
      actualCredits: actualCreditTokens,
      settleUsage: input.settleUsage,
    });
    if (principal.keyHash !== null) creditsCharged = actualCreditTokens;
    // M3: feed the credits charged for this request into the metrics record site.
    lctx.creditsCharged = creditsCharged;
    afterRelease?.();
  }
}

// ─── Route handlers ──────────────────────────────────────────────────────────────────

/**
 * Structured outcome of a metered handler (chat proxy / delegate). Carries the token breakdown
 * (M3 — so the Prometheus token + credit counters actually increment for real traffic) and the
 * credits charged for this request (the reconciled real usage, or 0 for an errored call).
 *
 * canonicalModel is a model string SAFE to use as a metrics/log label (C3). A null value means the
 * handler has no safer served-model override, so the spine preserves the route's already-
 * canonicalized label rather than leaking the raw, user-controlled `model` field.
 */
export interface MeteredResult {
  totalTokens: number;
  /** Validated native decision billing; resource quotas always use totalTokens. */
  billableTokens?: number;
  promptTokens: number | null;
  completionTokens: number | null;
  canonicalModel: string | null;
  /** Time-to-first-token (ms) for a streaming completion; null for non-streaming / no content. */
  ttftMs: number | null;
  /** Prefill duration (ms) from upstream timings.prompt_ms; null when unavailable. */
  prefillMs?: number | null;
  /** Decode duration (ms) from upstream timings.predicted_ms; null when unavailable. */
  decodeMs?: number | null;
  /** Newly evaluated prompt tokens from upstream timings.prompt_n; null when unavailable. */
  prefillTokens?: number | null;
  /** Predicted tokens from upstream timings.predicted_n; null when unavailable. */
  decodeTokens?: number | null;
  /** Best-effort work that must start only once this request's lease is released. */
  afterRelease?: () => void;
  /** Trace-only semantic classification; HTTP/access/request-log outcomes remain in lctx. */
  traceOutcome?: string;
  traceErrorClass?: string;
}

function gatewayTraceTaskType(route: string): string {
  if (route === "/delegate") return "delegation";
  if (route === "/v1/chat/completions") return "chat";
  if (route === "/mcp") return "mcp";
  return "gateway";
}

function gatewayReadinessOutcome(status: number | null, outcome: string): "ok" | "degraded" | "failed" | "unknown" {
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

function traceErrorClassForOutcome(outcome: string, errorClass: string | null): string | undefined {
  return errorClass ?? (outcome === "error" ? "internal_error" : undefined);
}

// L1 (Codex LOW): the stale exported canonicalizeModel() helper was removed. It pre-dated the
// trusted-catalogue contract and contradicted it (it collapsed ALL empty-allow-list keys to "none",
// whereas canonicalizeModelTrusted() validates them against the resident catalogue → real id). No
// HTTP path imported it; every record site now uses canonicalizeModelTrusted() (catalogue.ts).

/** A metered result that charges nothing (errored / non-2xx upstream). */
const ZERO_RESULT: MeteredResult = { totalTokens: 0, promptTokens: null, completionTokens: null, canonicalModel: null, ttftMs: null };

/**
 * INFER-597: the CPU eval lane's own admission controller, one per main controller. It has its own
 * slots (the lane never takes the serial GPU slot) and follows the main controller's maintenance
 * fence, so an exclusive window or guest maintenance closes it too.
 */
function readEvalAttestation(cfg: HomeserverConfig, model: string): PublishedAttestation | null {
  return readAttestation(cfg.modelAttestationDir ?? "", model, Date.now,
    (dir, file) => readRootOwnedFile(dir, file, cfg.modelAttestationOwnerUid ?? 0));
}

const evalLaneControllers = new WeakMap<AdmissionController, AdmissionController>();
function evalLaneController(controller: AdmissionController, cfg: HomeserverConfig): AdmissionController {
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

const speechLaneControllers = new WeakMap<AdmissionController, AdmissionController>();
/** INFER-706: speech has its own CPU slots and, like the eval lane, follows the maintenance fence. */
function speechLaneController(controller: AdmissionController, cfg: HomeserverConfig): AdmissionController {
  let lane = speechLaneControllers.get(controller);
  if (lane === undefined) {
    lane = new AdmissionController({
      laneName: "speech",
      maxInflight: SPEECH_MAX_INFLIGHT,
      ownerQueueMaxMs: Math.min(cfg.ownerQueueMaxMs, 30_000),
      retryAfterAtCapSeconds: cfg.busyRetryAfterSeconds,
      maintenanceRetryAfterSeconds: cfg.maintenanceRetryAfterSeconds,
      maintenanceSource: controller,
    });
    speechLaneControllers.set(controller, lane);
  }
  return lane;
}

function systemOneGranted(principal: PrincipalContext, modelId: string): boolean {
  return principal.systemOneModelAllowList.includes(modelId) ||
    principal.modelAllowList.includes(modelId) ||
    (principal.tier === "owner" && principal.modelAllowList.length === 0);
}

function embeddingGranted(principal: PrincipalContext, modelId: string): boolean {
  // An empty guest chat allow-list does not grant a newly staged embedding model.
  return principal.embeddingModelAllowList.includes(modelId) || principal.modelAllowList.includes(modelId) ||
    (principal.tier === "owner" && principal.modelAllowList.length === 0);
}

function modelVisibleInDiscovery(modelId: string, cfg: HomeserverConfig, principal: PrincipalContext): boolean {
  if (isEmbeddingModel(modelId)) {
    return cfg.embeddingModels.includes(modelId) && embeddingGranted(principal, modelId);
  }
  if (grantOnlyDenied(modelId, cfg.grantOnlyModels, principal.modelAllowList)) return false;
  if (!isSystemOneDecisionModel(modelId, cfg.systemOneModels)) return true;
  return cfg.systemOneModels.includes(modelId) && systemOneGranted(principal, modelId);
}

async function embeddingSidecarInputModalities(cfg: HomeserverConfig, signal?: AbortSignal): Promise<string[] | null> {
  if (!cfg.embeddingModels.includes(EMBEDDING_MODEL_ID) || cfg.embeddingBaseUrl === "") return null;
  try {
    const response = await fetch(`${cfg.embeddingBaseUrl}/models`, {
      signal: signal ? AbortSignal.any([AbortSignal.timeout(2_000), signal]) : AbortSignal.timeout(2_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const payload = await response.json() as unknown;
    if (typeof payload !== "object" || payload === null ||
        !Array.isArray((payload as { data?: unknown }).data)) return null;
    const entry = (payload as { data: unknown[] }).data.find((candidate) =>
      typeof candidate === "object" && candidate !== null &&
      (candidate as { id?: unknown }).id === EMBEDDING_MODEL_ID);
    if (typeof entry !== "object" || entry === null) return null;
    const architecture = (entry as { architecture?: unknown }).architecture;
    const modalities = typeof architecture === "object" && architecture !== null
      ? (architecture as { input_modalities?: unknown }).input_modalities : undefined;
    // Older sidecars can omit capability metadata; treat that as text-only.
    return Array.isArray(modalities) && modalities.every((item) => typeof item === "string")
      ? modalities as string[] : ["text"];
  } catch {
    return null;
  }
}

async function embeddingSidecarReady(cfg: HomeserverConfig, signal?: AbortSignal): Promise<boolean> {
  return await embeddingSidecarInputModalities(cfg, signal) !== null;
}

async function embeddingMediaReady(cfg: HomeserverConfig, signal?: AbortSignal): Promise<boolean> {
  if (!cfg.embeddingMediaEnabled) return false;
  const modalities = await embeddingSidecarInputModalities(cfg, signal);
  return modalities !== null && ["image", "audio", "video"].every((item) => modalities.includes(item));
}

const portalMediaSnapshots = new Map<string, {
  value: boolean; expiresAt: number; inFlight?: Promise<boolean>;
}>();

/** Keep public portal loads independent of a sidecar round trip while refreshing capability. */
async function portalEmbeddingMediaReady(cfg: HomeserverConfig): Promise<boolean> {
  if (!cfg.embeddingMediaEnabled) return false;
  const key = cfg.embeddingBaseUrl;
  const cached = portalMediaSnapshots.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (cached?.inFlight) return await cached.inFlight;
  const inFlight = embeddingMediaReady(cfg).then((value) => {
    portalMediaSnapshots.set(key, { value, expiresAt: Date.now() + 10_000 });
    return value;
  });
  portalMediaSnapshots.set(key, { value: false, expiresAt: 0, inFlight });
  return await inFlight;
}

async function handleEmbeddingProxy(
  request: EmbeddingRequest,
  res: ServerResponse,
  cfg: HomeserverConfig,
  lctx: LogCtx,
): Promise<MeteredResult> {
  if (cfg.embeddingBaseUrl === "" || !cfg.embeddingModels.includes(request.model)) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "model_not_found";
    sendError(res, makeError("model_not_found", { param: "model" }));
    return modelNotFoundResult();
  }
  const clientGone = new AbortController();
  let clientAborted = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      clientGone.abort();
    }
  });
  try {
    const wrappedInput = Array.isArray(request.input) && typeof request.input[0] !== "string";
    if (!await embeddingSidecarReady(cfg, clientGone.signal) ||
        (wrappedInput && !await embeddingMediaReady(cfg, clientGone.signal))) {
      if (clientAborted) {
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        return ZERO_RESULT;
      }
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, makeError("upstream_unavailable"));
      return ZERO_RESULT;
    }
    if (wrappedInput) {
      try {
        await validateEmbeddingVideoBitstream(request.input as import("./embedding-media.js").EmbeddingMediaItem[]);
      } catch (err) {
        if (!(err instanceof EmbeddingVideoProbeError)) throw err;
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { param: "input",
          message: "Video bitstream validation failed." }));
        return ZERO_RESULT;
      }
    }
    const upstream = await fetch(`${cfg.embeddingBaseUrl}/embeddings`, backendInit({
      method: "POST",
      headers: { "content-type": "application/json", ...currentTraceHeaders() },
      body: JSON.stringify(request.upstreamBody),
      signal: AbortSignal.any([AbortSignal.timeout(cfg.callTimeoutMs), clientGone.signal]),
    }, cfg.callTimeoutMs));
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      const invalidInput = upstream.status === 400 || upstream.status === 413;
      const unknownModel = upstream.status === 404;
      lctx.status = invalidInput ? upstream.status : unknownModel ? 400 : 502;
      lctx.outcome = invalidInput || unknownModel ? "bad_request" : "upstream_unavailable";
      const code = unknownModel ? "model_not_found" : upstream.status === 413 ? "payload_too_large" :
        invalidInput ? "invalid_request_error" : "upstream_unavailable";
      lctx.errorClass = code;
      sendError(res, makeError(code));
      return ZERO_RESULT;
    }
    const shaped = validateAndShapeEmbeddingResponse(await upstream.json() as unknown, request);
    const emissions = finishEmissions(lctx);
    sendJson(res, 200, emissions === null
      ? shaped.body : { ...shaped.body, usage: { ...shaped.body.usage, emissions } });
    lctx.status = 200;
    lctx.outcome = "ok";
    return { totalTokens: shaped.inputTokens, promptTokens: shaped.inputTokens, completionTokens: 0,
      canonicalModel: request.model, ttftMs: null };
  } catch (err) {
    if (clientAborted) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      return ZERO_RESULT;
    }
    const kind = classifyUpstreamError(err);
    if (kind === null && !(err instanceof SyntaxError) && !(err instanceof EmbeddingResponseError)) throw err;
    const projectedKind = kind ?? "upstream_unavailable";
    const envelope = projectUpstreamError(projectedKind, cfg.busyRetryAfterSeconds);
    lctx.status = envelope.status;
    lctx.outcome = projectedKind;
    lctx.errorClass = projectedKind;
    sendError(res, envelope);
    return ZERO_RESULT;
  }
}

async function handleSystemOneProxy(
  req: SystemOneRequest,
  res: ServerResponse,
  cfg: HomeserverConfig,
  lctx: LogCtx,
  memoryDeps: HostMemoryAdmissionDeps,
): Promise<MeteredResult> {
  if (cfg.backend !== "llamaswap" || !cfg.systemOneModels.includes(req.model)) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "model_not_found";
    sendError(res, makeError("model_not_found", { param: "model" }));
    return modelNotFoundResult();
  }
  // INFER-597: a CPU eval-lane model has its own sidecar. It never starts a GPU model, so it takes
  // no start lease and no eviction credit; a free-memory floor refuses it on a full host instead.
  const evalSocket = evalCpuSocketPath(cfg.evalCpuModels ?? [], req.model);
  let evalKey: string | null = null;
  let evalAttestationBefore: PublishedAttestation | null = null;
  if (evalSocket !== null) {
    const read = await (memoryDeps.readMemory ?? readHostMemory)().catch(() => null);
    if (evalCpuMemoryRefusal(read?.ok === true ? read.memory : null, cfg.evalCpuMinAvailableBytes)) {
      lctx.status = 503;
      lctx.outcome = "memory_refused";
      lctx.errorClass = "m5_memory_busy";
      lctx.retryAfterS = cfg.busyRetryAfterSeconds;
      sendError(res, makeError("m5_memory_busy", {
        message: "The M5 has too little free memory for the CPU eval lane right now; retry later.",
        retryAfterSeconds: cfg.busyRetryAfterSeconds,
      }));
      return { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: "m5_memory_busy" };
    }
    // Only the gateway may use a sidecar: it presents the per-instance key; without one, refuse.
    evalKey = readEvalCpuKey(cfg.evalCpuKeyDir ?? "", req.model);
    if (evalKey === null) {
      const envelope = makeError("upstream_unavailable");
      lctx.status = envelope.status;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, envelope);
      return ZERO_RESULT;
    }
    // The build that will answer: read before dispatch and compared after (see below).
    evalAttestationBefore = readEvalAttestation(cfg, req.model);
    // The close listener below is registered after this read; a caller that left meanwhile is
    // not dispatched or charged (the GPU path's check covers only active host-memory admission).
    if (res.destroyed && !res.writableEnded) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      return ZERO_RESULT;
    }
  }
  const { rejection: memoryRejection, lease: startLease } = evalSocket !== null
    ? { rejection: null, lease: null }
    : await admitHostMemoryWithLease(cfg.hostMemoryAdmission, req.model, memoryDeps, req.model);
  // A caller that left during the observation is not dispatched (the close listener below is
  // registered after this wait and a missed 'close' is not replayed).
  if (hostMemoryAdmissionActive(cfg.hostMemoryAdmission) && res.destroyed && !res.writableEnded) {
    startLease?.release();
    lctx.status = 499;
    lctx.outcome = "client_closed";
    lctx.errorClass = "client_closed";
    return ZERO_RESULT;
  }
  if (memoryRejection !== null) {
    lctx.status = 503;
    lctx.outcome = "memory_refused";
    lctx.errorClass = memoryRejection.code;
    if (memoryRejection.retryAfterSeconds !== null) lctx.retryAfterS = memoryRejection.retryAfterSeconds;
    sendError(res, makeError(memoryRejection.code, {
      message: memoryRejection.message,
      ...(memoryRejection.retryAfterSeconds !== null
        ? { retryAfterSeconds: memoryRejection.retryAfterSeconds }
        : {}),
    }));
    return { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: memoryRejection.code };
  }
  const clientGone = new AbortController();
  let clientAborted = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      clientGone.abort();
    }
  });
  try {
    // INFER-352: the backend's HTTP answer ends this request's start lease; a failed call keeps it.
    const upstream = await dispatchHoldingLease(startLease, () => fetch(evalSocket !== null ? "http://eval-cpu/v1/systemone" : `${cfg.lmStudioBaseUrl}/systemone`, backendInit({
      method: "POST",
      headers: { "content-type": "application/json", ...currentTraceHeaders(),
        ...(evalKey !== null ? { authorization: `Bearer ${evalKey}` } : {}) },
      body: JSON.stringify(req.body),
      signal: AbortSignal.any([AbortSignal.timeout(cfg.callTimeoutMs), clientGone.signal]),
      // INFER-597: the sidecar's UNIX socket, which only root and the gateway's group can reach.
    }, cfg.callTimeoutMs, evalSocket ?? undefined)));
    // Project a closed code only; never forward upstream messages or HTML.
    if (!upstream.ok) {
      // Only Clef's reviewed template (ubatch = ctx = contract) gives a 500 that can mean "input too large".
      const inspectable = upstream.status === 400 || (upstream.status === 500 && req.model === "clef-flash");
      const contextError = inspectable && await isSystemOneContextError(upstream, systemOneModelContract(req.model).contextTokens);
      if (!inspectable) await upstream.body?.cancel();
      const code = contextError ? "context_length_exceeded" : upstream.status === 404 ? "model_not_found" :
        upstream.status === 503 ? "server_busy" : upstream.status === 504 ? "upstream_timeout" : "upstream_unavailable";
      const envelope = makeError(code, code === "server_busy" || code === "upstream_timeout"
        ? {
          retryAfterSeconds: cfg.busyRetryAfterSeconds,
          ...(code === "server_busy" ? { busyReason: "upstream_busy" as const } : {}),
        } : {});
      lctx.status = envelope.status;
      lctx.outcome = contextError || upstream.status === 404 ? "bad_request" :
        code === "server_busy" ? "upstream_unavailable" : code;
      lctx.errorClass = code;
      sendError(res, envelope);
      return ZERO_RESULT;
    }
    const payload = await upstream.json() as unknown;
    const inputTokens = validateSystemOneResponse(payload, req);
    const billableTokens = systemOneBillableTokens(payload, req, inputTokens);
    if (evalSocket !== null) {
      // INFER-597: name the build that answered, from the root-owned attestation only, and only
      // when the same attestation stood before dispatch and after the answer: an upgrade replaces
      // it (removed before the restart, rewritten after checks), so a changed or missing one
      // means the answering generation is not proven and the build headers are left out.
      const after = readEvalAttestation(cfg, req.model);
      const stable = after !== null && evalAttestationBefore !== null &&
        JSON.stringify(after) === JSON.stringify(evalAttestationBefore);
      for (const [name, value] of Object.entries(evalCpuIdentityHeaders(req.model, stable ? after : null))) res.setHeader(name, value);
    }
    sendJson(res, 200, payload);
    lctx.status = 200;
    lctx.outcome = "ok";
    return { totalTokens: inputTokens, billableTokens, promptTokens: inputTokens, completionTokens: 0,
      canonicalModel: req.model, ttftMs: null };
  } catch (err) {
    if (clientAborted) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      return ZERO_RESULT;
    }
    const kind = classifyUpstreamError(err);
    if (kind === null && !(err instanceof SyntaxError) && !(err instanceof SystemOneResponseError)) throw err;
    const projectedKind = kind ?? "upstream_unavailable";
    const envelope = projectUpstreamError(projectedKind, cfg.busyRetryAfterSeconds);
    lctx.status = envelope.status;
    lctx.outcome = projectedKind;
    lctx.errorClass = projectedKind;
    sendError(res, envelope);
    return ZERO_RESULT;
  }
}

// Pinned llama.cpp (d81235049384534c167caea52b85a694f6103d14, tools/server/server-context.cpp): when a task
// needs embeddings and the context has no memory module (can_split() is false: need_embd() &&
// !llama_get_memory), the prompt is checked against n_ubatch before n_ctx and rejected with HTTP 500
// server_error. Clef's reviewed template sets ubatch = ctx = the 8,192-token contract, so only that exact
// message, reporting more input tokens than the contract and a batch at least as large as the contract, is
// a caller-side overflow. Any other 500 stays a sanitized upstream failure; a runtime or template change
// that moves Clef to the split path falls back to the existing 400 exceed_context_size_error mapping or
// to 502, never to a false 400 (INFER-509).
const LLAMA_UBATCH_OVERFLOW = /^input \((\d{1,9}) tokens\) is too large to process\. increase the physical batch size \(current batch size: (\d{1,9})\)$/;

function isLlamaUbatchContextOverflow(error: { type?: unknown; message?: unknown } | undefined, contractTokens: number): boolean {
  if (error?.type !== "server_error" || typeof error.message !== "string") return false;
  const match = LLAMA_UBATCH_OVERFLOW.exec(error.message);
  if (!match) return false;
  // llama.cpp reports the whole task's tokens; Clef evaluates all questions in one shared prompt.
  const inputTokens = Number(match[1]), batchTokens = Number(match[2]);
  return inputTokens > contractTokens && batchTokens >= contractTokens;
}

function isContextOverflowErrorBody(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; type?: unknown };
  return err.code === "context_length_exceeded" || err.type === "exceed_context_size_error";
}

async function isSystemOneContextError(response: Response, contractTokens: number): Promise<boolean> {
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    await response.body?.cancel(); return false;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > 4096) { await reader.cancel(); return false; }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
    if (response.status === 500) return isLlamaUbatchContextOverflow(body?.error, contractTokens);
    // Pinned llama.cpp exposes the closed type for context overflows; native adapters use code.
    return isContextOverflowErrorBody(body?.error);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally { reader.releaseLock(); }
}

function classifyChatUpstreamClientError(
  status: number,
  text: string,
): "context_length_exceeded" | "payload_too_large" | "invalid_request_error" | null {
  if (status === 413) return "payload_too_large";
  if (status !== 400) return null;
  if (text.length <= 16384) {
    try {
      const body = JSON.parse(text) as { error?: unknown } | null;
      if (body && typeof body === "object" && isContextOverflowErrorBody(body.error)) {
        return "context_length_exceeded";
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return "invalid_request_error";
}

function makeChatUpstreamClientErrorEnvelope(
  code: "context_length_exceeded" | "payload_too_large" | "invalid_request_error",
) {
  if (code === "context_length_exceeded") {
    return makeError("context_length_exceeded", {
      param: "messages",
      message: "The request exceeds the model's context length. Reduce prompt size or max_tokens; no credits were charged.",
    });
  }
  if (code === "payload_too_large") {
    return makeError("payload_too_large", {
      message: "The request payload is too large. Reduce prompt or attachment size; no credits were charged.",
    });
  }
  return makeError("invalid_request_error", {
    message: "The model backend rejected the request as invalid. Check request parameters or message history; no credits were charged.",
  });
}

/** The backend answered but could not take the request now: loading a model, or at its own limit. */
function isUpstreamBusyStatus(status: number): boolean {
  return status === 503 || status === 429;
}

/**
 * INFER-640: a busy backend is retryable backpressure, not a dead backend. Same envelope as the
 * SystemOne route: `server_busy` + `busy_reason: "upstream_busy"` + Retry-After, billed zero. Like
 * there, `outcome` stays `upstream_unavailable`, which counts the refusal as `upstream_busy`.
 */
function refuseUpstreamBusy(
  res: ServerResponse,
  cfg: HomeserverConfig,
  lctx: LogCtx,
  ...emitTraces: Array<(outcome: "upstream_unavailable") => void>
): MeteredResult {
  lctx.status = 503;
  lctx.outcome = "upstream_unavailable";
  lctx.errorClass = "server_busy";
  lctx.retryAfterS = cfg.busyRetryAfterSeconds;
  for (const emit of emitTraces) emit("upstream_unavailable");
  sendError(res, makeError("server_busy", { retryAfterSeconds: cfg.busyRetryAfterSeconds, busyReason: "upstream_busy" }));
  return ZERO_RESULT;
}

/** INFER-640: log what a finished completion contained, and count it when a client would see nothing. */
function recordCompletionShape(lctx: LogCtx, model: string | null, shape: ChatCompletionShape): void {
  lctx.finishReason = shape.finishReason;
  lctx.completionShape = shape.shape;
  if (shape.shape === "empty" || shape.shape === "reasoning_only") {
    recordEmptyCompletion(model, shape.shape, shape.finishReason);
  }
}

function modelNotFoundResult(): MeteredResult {
  return {
    ...ZERO_RESULT,
    traceOutcome: "bad_request",
    traceErrorClass: "model_not_found",
  };
}

/**
 * R6: outcomes a metered handler classifies ITSELF (and that the spine must NOT overwrite with
 * the generic ok/error derivation). These are the graceful-degradation upstream/streaming
 * failures — the handler has already written the right status/envelope (or terminal SSE frame)
 * and set lctx.outcome/errorClass, so the spine preserves them verbatim for the request_log.
 */
const HANDLER_OWNED_OUTCOMES = new Set([
  "upstream_unavailable",
  "upstream_timeout",
  "stream_failed",
  // INFER-343: the backend's reported model identity did not satisfy the request; billed 0.
  "upstream_model_mismatch",
  // #22: a client disconnect mid-call — the handler aborted the upstream + billed 0; the spine
  // must not reclassify it from the (already-sent or moot) status.
  "client_closed",
  // Fix #2: the degeneracy watchdog aborted a "?????" run + billed 0; the handler owns this 200.
  "degenerate",
  // An exact stamped retry recovered its immutable admission echo, but v1 does not yet retain
  // the original delegation outcome. The handler returns a truthful 200/error envelope so Hugin
  // can preserve the join evidence without triggering another model call.
  "learning_task_admission_recovered",
  // INFER-63: the same retry when an async job kept the original outcome; nothing ran, billed 0.
  "learning_task_outcome_recovered",
  // #350: host-memory admission refused a model start (503); nothing reached upstream, billed 0.
  "memory_refused",
]);

async function handleChatProxy(
  parsed: ParsedChatBody,
  res: ServerResponse,
  cfg: HomeserverConfig,
  effectiveMax: number,
  lctx: LogCtx,
  principal: PrincipalContext,
  memoryDeps: HostMemoryAdmissionDeps,
  /** The admission prompt estimate, reused when the upstream reports no usage (INFER-548). */
  promptEstimate: number,
  contentCapture: ContentCapture = "default",
): Promise<MeteredResult> {
  // C3: the model is safe to label only after upstream returns 2xx for it. We thread the
  // already-canonicalized lctx.model (set at the route) through as the canonicalModel.
  const servedModel = lctx.model;
  // INFER-343: identity checks, alias lookup and the shadow metric all use this ONE canonical
  // roster ID (null when the request did not name a roster ID we can vouch for -> not checked).
  // enforce falls back to the requested string when unresolved (never forwards an unverified identity).
  const idSubject = identitySubject(cfg.servedModelIdentity, lctx.model, parsed.model);
  // Only the RESOLVED roster ID may label the shadow metric; the client-supplied request string
  // (used as the enforce fallback subject) never becomes a label or a log field.
  const metricRosterId = rosterIdentityOf(lctx.model);
  // INFER-648: expose only the resolved trusted roster ID in X-Served-Model (never the raw
  // client-supplied string, and omitted when identity inspection is disabled or unknown).
  const servedModelHeader = cfg.servedModelIdentity !== "off" ? metricRosterId : null;
  const countShadowMismatch = (): void => {
    if (metricRosterId !== null) recordServedModelMismatchShadow(metricRosterId);
  };
  // OWNER-ONLY full request log. The guard is strictly owner-tier AND a real minted key
  // (keyHash !== null), which excludes legacy static admins (keyHash null). Guests are never
  // content-logged. See owner-log.ts for the full rationale. The exposure digest is content-blind
  // and must cover every owner-tier ingress, including the legacy admin posture, or the lookup
  // could report a false-fresh holdout. The full raw
  // owner log remains deliberately narrower: only a real minted owner key may write content.
  const ownerExposure = principal.tier === "owner";
  const ownerLog = shouldCaptureOwnerContent(cfg.ownerRequestLog, principal);
  const reqMessages: unknown = ownerExposure && Array.isArray(parsed.obj["messages"])
    ? parsed.obj["messages"]
    : [];
  const chatStart = Date.now();
  const responseTraceStart = chatStart;
  // Create the response span in the handler's enclosing request-phase context.
  // Finishing it from inside the inference callback must not re-parent it
  // beneath inference: response covers the whole handler and can start before
  // the upstream call.
  const responseTrace = beginTraceSpan("response", {}, {
    surface: "gateway",
    startedAtMs: responseTraceStart,
  });
  let responseTraceThrew = false;
  const emitResponseTrace = (outcome: string): void => {
    responseTrace.finish({
      endedAtMs: Date.now(),
      outcome,
      errorClass: traceErrorClassForOutcome(outcome, lctx.errorClass),
    });
  };
  const runInferenceTrace = async <T>(
    startedAtMs: number,
    fn: (emitInferenceTrace: (outcome: string) => void) => Promise<T>,
  ): Promise<T> => {
    const inferenceTrace = beginTraceSpan("inference", {}, { surface: "model", startedAtMs });
    let finished = false;
    const emitInferenceTrace = (outcome: string): void => {
      if (finished) return;
      finished = true;
      inferenceTrace.finish({
        outcome,
        errorClass: traceErrorClassForOutcome(outcome, lctx.errorClass),
        endedAtMs: Date.now(),
      });
    };
    try {
      const result = await inferenceTrace.run(async () => fn(emitInferenceTrace));
      if (!finished) emitInferenceTrace(lctx.outcome);
      return result;
    } catch (err) {
      emitInferenceTrace(lctx.outcome === "ok" ? "error" : lctx.outcome);
      throw err;
    }
  };

  try {

  // Rewrite max_tokens to the capped value before proxying upstream.
  const body: Record<string, unknown> = { ...parsed.obj, max_tokens: effectiveMax };
  delete body["maxTokens"];
  // Never forward another spelling of the same cap: llama-server lets `n_predict` override
  // `max_tokens`, so a raw value would run past the clamp and the reservation above.
  delete body["max_completion_tokens"];
  delete body["n_predict"];
  // Same for llama-server's native name for `n`, which is clamped to one completion above.
  delete body["n_cmpl"];
  delete body["node"];

  // Prompt caching is shared server policy, not a caller-controlled slot primitive. llama-server
  // safely reuses only the exact common token prefix, so changed repository content diverges and
  // is re-evaluated without the gateway retaining paths, file manifests, or prompt content.
  // Never forward `id_slot`: pinning a public request to a shared slot would let one principal
  // interfere with another principal's cache/residency. Keep cache-reuse chunk policy on the
  // reviewed server argv for the same reason, and make the ordinary exact-prefix cache explicit.
  body["cache_prompt"] = true;
  delete body["id_slot"];
  delete body["n_cache_reuse"];

  if (parsed.stream) {
    // Ask LM Studio to emit a terminal usage frame so we can reconcile real token cost.
    body["stream_options"] = { include_usage: true };
  }

  // The Orin's Ollama exposes native /api/chat rather than its optional OpenAI shim. Adapt the
  // single non-streaming result here so callers retain the gateway's OpenAI-compatible contract.
  // Streaming remains M5-only for now: inventing SSE usage/finish semantics would make quota and
  // TTFT accounting dishonest. Hugin's small Orin lanes are bounded leaf tasks, not chat streams.
  if (lctx.node === "orin") {
    if (parsed.stream) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", { param: "stream", message: "Streaming is not supported by the Orin backend." }));
      return ZERO_RESULT;
    }
    return await runInferenceTrace(chatStart, async (emitInferenceTrace) => {
      if (ownerExposure) {
        recordMessageTaskExposuresBestEffort({
          messages: reqMessages,
          lane: "chat",
          modelId: servedModel,
          harnessId: "openai-chat",
          // #487: a suppressed call records only a keyed fingerprint.
          ...(contentCapture === "suppressed" ? { contentCapture } : {}),
        });
      }
      const messages = Array.isArray(body["messages"])
        ? body["messages"].filter((m): m is { role: string; content: unknown } =>
            m !== null && typeof m === "object" && typeof (m as Record<string, unknown>)["role"] === "string"
          ).map((m) => ({ role: m.role, content: m.content ?? "" }))
        : [];
      const r = await runOrinChat(parsed.model ?? cfg.orin.model, messages, {
        maxTokens: effectiveMax,
        temperature: typeof body["temperature"] === "number" ? body["temperature"] : 0,
        signal: AbortSignal.timeout(cfg.callTimeoutMs),
      }, cfg);
      if (!r.ok) {
        const timeout = /timeout|abort/i.test(r.error);
        lctx.status = timeout ? 504 : 502;
        lctx.outcome = timeout ? "upstream_timeout" : "upstream_unavailable";
        lctx.errorClass = lctx.outcome;
        emitInferenceTrace(lctx.outcome);
        emitResponseTrace(lctx.outcome);
        sendError(
          res,
          timeout
            ? makeError("upstream_timeout", { retryAfterSeconds: cfg.busyRetryAfterSeconds })
            : makeError("upstream_unavailable")
        );
        return ZERO_RESULT;
      }
      const v = r.value;
      const openAi = {
        id: `chatcmpl-orin-${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: cfg.orin.model,
        choices: [{ index: 0, message: { role: "assistant", content: v.response }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: v.promptTokens,
          completion_tokens: v.completionTokens,
          total_tokens: v.promptTokens + v.completionTokens,
        },
      };
      const orinModel = typeof cfg.orin.model === "string" ? cfg.orin.model.trim() : "";
      const orinServed =
        cfg.servedModelIdentity !== "off" &&
        orinModel !== "" &&
        orinModel !== "unknown" &&
        orinModel !== "none"
          ? orinModel
          : null;
      sendJson(res, 200, openAi, orinServed !== null ? { "x-served-model": orinServed } : undefined);
      lctx.status = 200;
      lctx.outcome = "ok";
      emitInferenceTrace("ok");
      emitResponseTrace("ok");
      if (ownerLog) recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, v.response, v.promptTokens, v.completionTokens, Date.now() - chatStart, "ok");
      return {
        totalTokens: v.promptTokens + v.completionTokens,
        promptTokens: v.promptTokens,
        completionTokens: v.completionTokens,
        canonicalModel: servedModel,
        ttftMs: null,
      };
    });
  }

  // #350: whole-host memory admission, immediately before the M5 upstream call (the Orin branch
  // above never reaches llama-swap). A refusal never reaches upstream and returns ZERO_RESULT, so
  // the spine releases the admission slot and reconciles credits/quota to 0 like any failed call.
  // The raw requested model string is what llama-swap would start, so it is what we check.
  let startLease: StartLease | null = null;
  if (parsed.model !== null) {
    const admission = await admitHostMemoryWithLease(cfg.hostMemoryAdmission, parsed.model, memoryDeps, lctx.model);
    const memoryRejection = admission.rejection;
    startLease = admission.lease;
    // The disconnect listener below is registered after this wait and a missed 'close' is not
    // replayed, so a caller that left during the observation is detected here. Nothing reached
    // upstream, so there is no model start and no recurrent state to clear. (In `off` mode the
    // check does no I/O and cannot span a disconnect, so the existing flow is left untouched.)
    if (hostMemoryAdmissionActive(cfg.hostMemoryAdmission) && res.destroyed && !res.writableEnded) {
      startLease?.release();
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      emitResponseTrace("client_closed");
      return ZERO_RESULT;
    }
    if (memoryRejection !== null) {
      lctx.status = 503;
      lctx.outcome = "memory_refused";
      lctx.errorClass = memoryRejection.code;
      if (memoryRejection.retryAfterSeconds !== null) lctx.retryAfterS = memoryRejection.retryAfterSeconds;
      emitResponseTrace(lctx.outcome);
      sendError(
        res,
        makeError(memoryRejection.code, {
          message: memoryRejection.message,
          ...(memoryRejection.retryAfterSeconds !== null
            ? { retryAfterSeconds: memoryRejection.retryAfterSeconds }
            : {}),
        }),
      );
      return { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: memoryRejection.code };
    }
  }

  // TTFT clock: ms from the upstream call start to the first CONTENT chunk we receive (streaming).
  const upstreamCallStart = Date.now();
  // #22: wire a client-disconnect AbortController into the upstream fetch signal. If the client
  // goes away (closes the connection before we finish), we abort the upstream fetch so the GPU
  // generation is CANCELLED (not left running to completion, wasted) and the call is billed 0.
  // `clientAborted` disambiguates this from the AbortSignal.timeout firing — classifyUpstreamError
  // maps BOTH to AbortError, but a client-close must NOT be mislabeled as an upstream_timeout (504).
  const clientGone = new AbortController();
  let clientAborted = false;
  // Fix #2 (silent backstop): for a recurrent model, watch the decoded SSE content for a degenerate
  // single-token "?????" run that an EARLIER disconnect seeded into the recurrent buffer (THIS request
  // sees no disconnect, so the disconnect-keyed poison-clear never fires). On a trip we abort the
  // stream like an upstream failure and force a poison-clear. null for full-attention models (immune)
  // or when the threshold is 0 (disabled). degenerateGone drives the same abort path as clientGone.
  const watchdog =
    cfg.degeneracyRunThreshold > 0 && parsed.model !== null && cfg.recurrentModelIds.includes(parsed.model)
      ? new DegeneracyWatchdog(cfg.degeneracyRunThreshold)
      : null;
  const degenerateGone = new AbortController();
  let degenerate = false;
  res.on("close", () => {
    // 'close' also fires on a normal end after res.end(); only treat an UNFINISHED response as a
    // client disconnect. Abort once.
    if (!res.writableEnded && !clientAborted) {
      clientAborted = true;
      clientGone.abort();
    }
  });
  // R6 (graceful degradation): the upstream fetch can THROW — connection refused/reset (the
  // backend is down) or the AbortSignal timeout firing (a slow or cold-loading backend). Map
  // each to its DISTINCT OpenAI-shaped envelope (502 upstream_unavailable / 504 upstream_timeout)
  // instead of letting it bubble to the generic 500 in startGateway's catch. We are still BEFORE
  // any writeHead here, so the status is freely settable. Returning ZERO_RESULT keeps the C2
  // billing invariant intact (actualTokens stays 0 → the spine reconciles credits + quota to 0 —
  // a failed call is never charged), and setting lctx makes the metered finally + request_log
  // record the real outcome rather than a generic "error".
  return await runInferenceTrace(upstreamCallStart, async (emitInferenceTrace) => {
    let upstream: Response;
    try {
      if (ownerExposure) {
        recordMessageTaskExposuresBestEffort({
          messages: reqMessages,
          lane: "chat",
          modelId: servedModel,
          harnessId: "openai-chat",
          // #487: a suppressed call records only a keyed fingerprint.
          ...(contentCapture === "suppressed" ? { contentCapture } : {}),
        });
      }
      // INFER-352: the backend's HTTP answer ends the start lease; a failed call keeps it.
      upstream = await dispatchHoldingLease(startLease, () => fetch(`${cfg.lmStudioBaseUrl}/chat/completions`, backendInit({
        method: "POST",
        headers: { "content-type": "application/json", ...currentTraceHeaders() },
        body: JSON.stringify(body),
        // Abort on EITHER the call timeout OR a client disconnect (whichever fires first).
        signal: AbortSignal.any([AbortSignal.timeout(cfg.callTimeoutMs), clientGone.signal]),
      }, cfg.callTimeoutMs)));
    } catch (err) {
    // #22: a client disconnect during the initial fetch — bill 0, record a distinct outcome, and
    // do NOT misclassify it as an upstream timeout. The client is gone, so the envelope is moot.
      if (clientAborted) {
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        // Recurrent poison-clear: the abrupt disconnect may have interrupted a decode mid-write to a
        // hybrid recurrent model's SSM state — unload it (allow-listed + cooldown) so the next request
        // loads a clean model instead of inheriting a dirty seed.
        poisonClearOnDisconnect(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs);
        emitInferenceTrace("client_closed");
        emitResponseTrace("client_closed");
        return ZERO_RESULT;
      }
      const kind = classifyUpstreamError(err);
      if (kind === null) throw err;
      const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds, connectionFailureReason(err));
      lctx.status = envelope.status;
      lctx.outcome = kind;
      lctx.errorClass = kind;
      emitInferenceTrace(kind);
      emitResponseTrace(kind);
      sendError(res, envelope);
      return ZERO_RESULT;
    }

    // INFER-640: the status alone decides "busy". The body is dropped unread, so neither its wording
    // nor a reset while reading it can turn a busy answer into another error.
    if (isUpstreamBusyStatus(upstream.status)) {
      // A body that already failed rejects its cancel; the answer does not depend on it.
      void upstream.body?.cancel().catch(() => undefined);
      return refuseUpstreamBusy(res, cfg, lctx, emitInferenceTrace, emitResponseTrace);
    }

    // ── Streaming path: pipe bytes straight through, never buffer. ──
    // Buffering a stream:true response (await upstream.text()) sends zero bytes until the
    // final token, which trips Cloudflare's 524 idle timeout on long generations. Instead we
    // pipe the upstream SSE body directly to the client as it arrives, sniffing the terminal
    // usage frame for accounting without holding the response.
    if (parsed.stream) {
    // A streaming 404/error from upstream still arrives as a stream; if the status is an
    // error we surface the uniform envelope (the body is small in that case).
    if (upstream.status >= 400) {
      const text = await upstream.text();
      if (upstream.status === 404 || /model.*not.*found/i.test(text)) {
        lctx.errorClass = "model_not_found";
        emitInferenceTrace("bad_request");
        emitResponseTrace("bad_request");
        sendError(
          res,
          makeError("model_not_found", {
            param: "model",
            message: parsed.model
              ? `The model '${parsed.model}' does not exist or is not loaded.`
              : undefined,
          })
        );
        return modelNotFoundResult();
      }
      const clientError = classifyChatUpstreamClientError(upstream.status, text);
      if (clientError !== null) {
        const envelope = makeChatUpstreamClientErrorEnvelope(clientError);
        lctx.status = envelope.status;
        lctx.outcome = "bad_request";
        lctx.errorClass = clientError;
        emitInferenceTrace("bad_request");
        emitResponseTrace("bad_request");
        sendError(res, envelope);
        return { ...ZERO_RESULT, traceOutcome: "bad_request", traceErrorClass: clientError };
      }
      // #23: any other non-2xx upstream status — DO NOT echo the upstream body verbatim. An
      // LM Studio / llama-swap error body can carry internal detail (file/model paths, host:port,
      // stack-like text) that would leak to a friend-facing client. Normalize to a static
      // upstream_unavailable envelope. Charge NOTHING (billing invariant — no completion).
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      emitInferenceTrace("upstream_unavailable");
      emitResponseTrace("upstream_unavailable");
      sendError(res, makeError("upstream_unavailable", { upstreamReason: "backend_error" }));
      return ZERO_RESULT;
    }

    res.writeHead(upstream.status, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      ...(servedModelHeader !== null ? { "x-served-model": servedModelHeader } : {}),
    });

    if (!upstream.body) {
      // L2 (billing invariant C2): no completion was produced — charge ZERO, not effectiveMax.
      // The old code returned totalTokens:effectiveMax here, billing a full request on a path
      // where NO tokens were ever generated. Returning ZERO_RESULT keeps C2 intact (a failed /
      // no-op response is never billed). Outcome is upstream_unavailable (the backend provided
      // an empty-body response — a backend fault, not a clean completion).
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      emitInferenceTrace("upstream_unavailable");
      emitResponseTrace("upstream_unavailable");
      res.end();
      return ZERO_RESULT;
    }

    // Tap the stream to recover the terminal `data: {... usage ...}` frame while forwarding
    // every chunk untouched. Keep only a small tail so a long stream never grows memory.
    // When owner-logging is active we additionally accumulate the streamed
    // `choices[].delta.content` as it passes through this SAME tap (no second upstream call),
    // assembling the full completion text for the owner-log row.
    let tail = "";
    // SINGLE SSE line buffer, ALWAYS maintained (not just under owner-logging). It drives BOTH
    // TTFT detection and owner-log assembly off COMPLETE frames, so a `data:` frame split across
    // two TCP chunks is reassembled before we look for content (M4). The shape never throws on a
    // partial/malformed frame — it just contributes nothing until the line completes.
    let sseBuf = "";
    const shape = new ChatCompletionShape();
    let assembled = ownerLog ? "" : null;
    // TTFT: the first COMPLETE SSE frame carrying non-empty delta content marks "first token". A
    // leading SSE comment / role-only frame is not content. Detection runs on whole buffered lines,
    // never on a raw TCP chunk — so a content frame split across chunks still records TTFT.
    let ttftMs: number | null = null;
    const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    nodeStream.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf-8");
      tail = (tail + s).slice(-8192);
      // Buffer across chunk boundaries; process only COMPLETE SSE lines (split on "\n").
      sseBuf += s;
      const nl = sseBuf.lastIndexOf("\n");
      if (nl !== -1) {
        const complete = sseBuf.slice(0, nl + 1);
        sseBuf = sseBuf.slice(nl + 1);
        const content = shape.feedSse(complete);
        if (ttftMs === null && content !== "") {
          ttftMs = Date.now() - upstreamCallStart;
        }
        if (assembled !== null) assembled += content;
        // Fix #2: feed decoded content to the degeneracy watchdog (recurrent models only). On the
        // first trip, signal the abort path — the relay promise destroys the upstream stream and
        // rejects, which the `degenerate` branch below turns into a terminal "retry" frame + unload.
        if (watchdog !== null && !degenerate && content !== "" && watchdog.feed(content)) {
          degenerate = true;
          degenerateGone.abort();
        }
      }
    });

    // R6 (mid-stream failure signalling): once SSE bytes are flowing, the HTTP status + headers
    // are already on the wire — we CANNOT turn a truncated stream into a 5xx. Instead, if the
    // upstream stream errors/aborts, we emit a TERMINAL error frame so the client knows the
    // stream was cut short (not cleanly finished), then end. We pipe WITHOUT auto-ending res
    // ({ end: false }) so we always control the final bytes ourselves. Best-effort: any failure
    // here is swallowed (never throws past the handler / crashes the gateway), and the call is
    // billed NOTHING (ZERO_RESULT) since no clean completion was produced.
    let streamFailed = false;
    let identityMismatch = false;
    let detachInjector = (): void => {};
    try {
      await new Promise<void>((resolve, reject) => {
        nodeStream.on("error", reject);
        // The web-stream → node-stream bridge can also surface an upstream abort as a normal
        // "end" with a destroyed/erroring underlying socket; the "error" path covers the abort.
        res.on("error", () => {
          /* client went away — let the end() below no-op, do not crash */
        });
        // #22: a client disconnect mid-stream must STOP us draining the upstream (which would
        // otherwise run the GPU generation to completion and bill the full token count for a
        // response the client never received). The res 'close' handler above aborts clientGone →
        // reject here so we stop reading and bill 0. Destroy the node stream to release the
        // upstream socket promptly. If clientGone already fired (or fires later), reject once.
        const onClientGone = (): void => {
          nodeStream.destroy();
          reject(new Error("client disconnected mid-stream"));
        };
        if (clientGone.signal.aborted) onClientGone();
        else clientGone.signal.addEventListener("abort", onClientGone, { once: true });
        // Fix #2: a watchdog trip aborts the relay the same way a client disconnect does — stop
        // draining the (degenerate) upstream and reject so the `degenerate` branch handles cleanup.
        const onDegenerate = (): void => {
          nodeStream.destroy();
          reject(new Error("degenerate single-token run detected mid-stream"));
        };
        if (degenerateGone.signal.aborted) onDegenerate();
        else degenerateGone.signal.addEventListener("abort", onDegenerate, { once: true });
        // INFER-343: verify/canonicalize every frame's `model` before it reaches the client.
        let relay: NodeJS.ReadableStream = nodeStream;
        if (idSubject.kind !== "skip" && cfg.servedModelIdentity !== "off") {
          const guard = new ServedIdentityGuard(
            idSubject,
            cfg.servedModelAliases,
            cfg.servedModelIdentity,
            countShadowMismatch,
          );
          guard.on("error", (guardErr) => {
            nodeStream.destroy();
            reject(guardErr);
          });
          relay = nodeStream.pipe(guard);
        }
        if (energyHandles.has(lctx)) {
          const injector = new EmissionsInjector(() => finishEmissions(lctx));
          // After a cut the handler writes the last frame itself; nothing may follow it.
          detachInjector = () => { injector.unpipe(res); };
          relay = relay.pipe(injector);
        }
        relay.on("end", resolve);
        relay.pipe(res, { end: false });
      });
    } catch (relayErr) {
      detachInjector();
      if (relayErr instanceof ServedIdentityMismatchError) identityMismatch = true;
      else streamFailed = true;
    }

    // The last line may lack a newline: account for it in TTFT, assembly and the watchdog before
    // the verdict. The response is still open, so a trip here can still tell the client to retry.
    if (sseBuf !== "") {
      const content = shape.feedSse(sseBuf);
      if (ttftMs === null && content !== "") ttftMs = Date.now() - upstreamCallStart;
      if (assembled !== null) assembled += content;
      if (watchdog !== null && !degenerate && content !== "" && watchdog.feed(content)) degenerate = true;
    }
    // INFER-640: a backend that dies behind llama-swap can close the relay cleanly. Without a finish
    // reason or a [DONE] marker the completion was cut off, and an error frame means it failed:
    // report both as stream_failed (billed zero), never as a finished, empty turn.
    if (!streamFailed && !identityMismatch && !degenerate && !shape.streamCompleted) streamFailed = true;
    // A cut can fall inside an SSE event; a terminal frame must then start an event of its own.
    const frameBreak = tail === "" || /\n\r?\n$/.test(tail) ? "" : tail.endsWith("\n") ? "\n" : "\n\n";

    if (identityMismatch && !clientAborted) {
      // INFER-343: the mismatching frame was NOT forwarded. If it was the first frame (the normal
      // case) the client received no content. 200 + SSE headers are already committed, so, as for
      // a truncated stream, a terminal error frame carries the named failure. Billed zero.
      lctx.status = 200;
      lctx.outcome = "upstream_model_mismatch";
      lctx.errorClass = "upstream_model_mismatch";
      // The gateway itself aborted the upstream mid-generation (like a degenerate/disconnect abort),
      // which can leave a recurrent model's state half-written: self-heal with the existing path.
      requestPoisonClear(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs, "served-model identity abort");
      try {
        if (!res.writableEnded) {
          res.write(`${frameBreak}data: ${JSON.stringify(makeError("upstream_model_mismatch").body)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch {
        // Terminal frame is best-effort; never let it crash the request.
      }
      emitInferenceTrace("upstream_model_mismatch");
      emitResponseTrace("upstream_model_mismatch");
      return ZERO_RESULT;
    }
    if (identityMismatch) streamFailed = true;

    if (degenerate) {
      // Fix #2 (silent backstop): the upstream returned a degenerate single-token "?????" run — a
      // dirty recurrent buffer seeded by an EARLIER disconnect, surfacing on a request that saw no
      // disconnect of its own. The 200 + SSE headers are already on the wire, so we cannot turn it
      // into a 5xx: emit a terminal error frame telling the client to retry, then force a
      // poison-clear so the NEXT request loads a clean model. Shares the poison-clear cooldown state
      // with the disconnect path, so a disconnect + a watchdog trip collapse to one unload/window.
      lctx.status = 200;
      lctx.outcome = "degenerate";
      lctx.errorClass = "upstream_error";
      requestPoisonClear(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs, "degeneracy watchdog");
      recordDegeneracyDetected(parsed.model);
      try {
        if (!res.writableEnded) {
          res.write(
            frameBreak +
              'data: {"error":{"message":"The model backend produced a degenerate response and was reset — please retry.","type":"server_error","code":"upstream_error"}}\n\n'
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch {
        // Terminal frame is best-effort; never let it crash the request.
      }
      if (assembled !== null) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, null, null, Date.now() - chatStart, "degenerate");
      }
      // A degenerate (garbage) completion is not a valid response → charge 0.
      emitInferenceTrace("degenerate");
      emitResponseTrace("degenerate");
      return ZERO_RESULT;
    }

    if (streamFailed && clientAborted) {
      // #22: the failure was a CLIENT disconnect, not an upstream truncation. The client is gone,
      // so do NOT write a terminal frame (no one is listening) and do NOT label it stream_failed.
      // Record a distinct client_closed outcome; the upstream fetch was aborted (GPU freed). Bill 0.
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      // Recurrent poison-clear (PRIMARY trigger): an abrupt mid-stream disconnect is exactly what
      // leaves a hybrid recurrent model's SSM state half-written and poisons later cache-reuse
      // requests. Unload it (allow-listed + cooldown) so the box self-heals without a restart.
      poisonClearOnDisconnect(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs);
      if (assembled !== null) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, null, null, Date.now() - chatStart, "client_closed");
      }
      emitInferenceTrace("client_closed");
      emitResponseTrace("client_closed");
      return ZERO_RESULT;
    }

    if (streamFailed) {
      // The 200 + SSE headers are already on the wire; the client received a 200 whose body was
      // truncated and terminated with our error frame. Record 200 (what the client saw) with the
      // distinct stream_failed outcome — the status alone never tells the truncation story.
      lctx.status = 200;
      lctx.outcome = "stream_failed";
      lctx.errorClass = "upstream_error";
      // Terminal error frame + [DONE] so a streaming client distinguishes truncation from a
      // clean finish. Guarded: if the client already disconnected, end() is a harmless no-op.
      try {
        if (!res.writableEnded) {
          res.write(
            frameBreak +
              'data: {"error":{"message":"The model backend stream ended unexpectedly — the response was truncated. Please retry.","type":"server_error","code":"upstream_error"}}\n\n'
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch {
        // Writing the terminal frame is best-effort; never let it crash the request.
      }
      if (assembled !== null) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, null, null, Date.now() - chatStart, "stream_failed");
      }
      // Billing invariant: a truncated/failed stream is not a successful completion → charge 0.
      emitInferenceTrace("stream_failed");
      emitResponseTrace("stream_failed");
      return ZERO_RESULT;
    }

    // Clean end: close the response we deliberately kept open above.
    if (!res.writableEnded) res.end();

    const usage = parseTrailingUsage(tail);
    const { prompt, completion } = parseTrailingUsageBreakdown(tail);
    const timings = parseTrailingTimings(tail);
    if (ttftMs !== null) {
      recordCompletedSpan("ttft", {
        startedAtMs: upstreamCallStart,
        endedAtMs: upstreamCallStart + ttftMs,
        outcome: "ok",
        surface: "model",
      });
    }
    recordCompletionShape(lctx, servedModel, shape);
    emitInferenceTrace("ok");
    emitResponseTrace("ok");
    if (assembled !== null) {
      recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, prompt, completion, Date.now() - chatStart, "ok");
    }
    if (usage !== null) {
      return { totalTokens: usage, promptTokens: prompt, completionTokens: completion, canonicalModel: servedModel, ttftMs, ...timings };
    }
    // A usage frame without total_tokens still carries both counts: bill what was reported.
    if (prompt !== null && completion !== null) {
      return { totalTokens: prompt + completion, promptTokens: prompt, completionTokens: completion, canonicalModel: servedModel, ttftMs, ...timings };
    }
    // No usage frame: fall back to a conservative estimate (prompt + capped completion). An
    // owner's uplifted allowance is headroom, not observed output: bill the ordinary ceiling.
    const fallbackCompletion = reservationMaxTokens(cfg, parsed.model, effectiveMax, maxTokensTier(principal));
    return {
      totalTokens: promptEstimate + fallbackCompletion,
      promptTokens: promptEstimate,
      completionTokens: fallbackCompletion,
      canonicalModel: servedModel,
      ttftMs,
      ...timings,
    };
    }

    // ── Non-streaming path: buffer (so 404 normalization + usage read still work). ──
    // R6 (mid-body upstream reset): after a successful fetch() the upstream may still reset the
    // connection while we are reading the response body (upstream.text()). This surfaces as a
    // TypeError (UND_ERR_SOCKET / "terminated") — identical in kind to a pre-fetch connection
    // failure — and must be classified via classifyUpstreamError → 502 upstream_unavailable.
    // Without this guard the throw reaches the top-level handler as a generic 500, and lctx
    // carries no outcome, so the request_log row is wrong and C2 (credits=0) is only preserved
    // by accident (the spine's finally block reconciles to 0 anyway), but the client gets the
    // wrong error code. With the guard: distinct 502, outcome correctly set, ZERO_RESULT (C2).
    let text: string;
    try {
      text = await upstream.text();
    } catch (err) {
    // #22: a client disconnect while we buffer the (non-streaming) upstream body aborted the
    // upstream fetch — bill 0, record client_closed, and do NOT misclassify it as a timeout.
    if (clientAborted) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      // Recurrent poison-clear: a non-streaming abort can also interrupt a decode mid-write to the
      // recurrent SSM state — unload it (allow-listed + cooldown) so the next request is clean.
      poisonClearOnDisconnect(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs);
      emitInferenceTrace("client_closed");
      emitResponseTrace("client_closed");
      return ZERO_RESULT;
    }
    const kind = classifyUpstreamError(err);
    if (kind === null) throw err;
    const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds, connectionFailureReason(err));
    lctx.status = envelope.status;
    lctx.outcome = kind;
    lctx.errorClass = kind;
    emitInferenceTrace(kind);
    emitResponseTrace(kind);
    sendError(res, envelope);
    return ZERO_RESULT;
    }

  // An upstream ERROR response (Codex finding 1: this whole block is gated on `status >= 400`, so
  // a successful 2xx completion whose body legitimately contains the text "model not found" is
  // NEVER reclassified — only error responses are inspected, matching the streaming path).
  //   • 404 / "model not found" → uniform model_not_found (400).
  //   • #23: any other non-404 error → static 502; NEVER echo the upstream body verbatim (it can
  //     leak internal detail — file/model paths, host:port, stack-like text).
  // Either way charge NOTHING (billing invariant — no successful completion ⇒ no credit charge).
    if (upstream.status >= 400) {
    if (upstream.status === 404 || /model.*not.*found/i.test(text)) {
      lctx.errorClass = "model_not_found";
      emitInferenceTrace("bad_request");
      emitResponseTrace("bad_request");
      sendError(
        res,
        makeError("model_not_found", {
          param: "model",
          message: parsed.model
            ? `The model '${parsed.model}' does not exist or is not loaded.`
            : undefined,
        })
      );
      return modelNotFoundResult();
    }
    const clientError = classifyChatUpstreamClientError(upstream.status, text);
    if (clientError !== null) {
      const envelope = makeChatUpstreamClientErrorEnvelope(clientError);
      lctx.status = envelope.status;
      lctx.outcome = "bad_request";
      lctx.errorClass = clientError;
      emitInferenceTrace("bad_request");
      emitResponseTrace("bad_request");
      sendError(res, envelope);
      return { ...ZERO_RESULT, traceOutcome: "bad_request", traceErrorClass: clientError };
    }
    lctx.status = 502;
    lctx.outcome = "upstream_unavailable";
    lctx.errorClass = "upstream_unavailable";
    emitInferenceTrace("upstream_unavailable");
    emitResponseTrace("upstream_unavailable");
    sendError(res, makeError("upstream_unavailable", { upstreamReason: "backend_error" }));
    return ZERO_RESULT;
    }

  // INFER-343: the body's `model` must be the requested roster ID, a declared alias of it
  // (rewritten to the roster ID), or absent. Anything else is withheld and billed zero.
    const identity = reconcileCompletionIdentity(text, idSubject, cfg.servedModelAliases, cfg.servedModelIdentity);
    if (identity.kind === "mismatch_shadow") countShadowMismatch();
    if (identity.kind === "mismatch") {
      lctx.status = 502;
      lctx.outcome = "upstream_model_mismatch";
      lctx.errorClass = "upstream_model_mismatch";
      emitInferenceTrace("upstream_model_mismatch");
      emitResponseTrace("upstream_model_mismatch");
      sendError(res, makeError("upstream_model_mismatch"));
      return ZERO_RESULT;
    }
    text = identity.text;
    const emissions = finishEmissions(lctx);
    if (emissions !== null) text = addEmissionsToBody(text, emissions);

  // 2xx success: forward the (identity-verified) upstream body.
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      ...(servedModelHeader !== null && identity.kind !== "mismatch_shadow"
        ? { "x-served-model": servedModelHeader }
        : {}),
    });
    res.end(text);

  // Reconcile real token usage from the upstream response when available.
    let timings: RequestTimings = EMPTY_TIMINGS;
    try {
    const json = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
      timings?: unknown;
    };
    timings = extractTimings(json.timings);
    // Fix #2 (non-streaming arm of the silent backstop): a non-streaming completion can also be a
    // degenerate "?????" body from a dirty recurrent buffer. The body is already on the wire
    // (res.end(text) above) so we cannot change it, but we still bill 0 (a garbage completion is
    // not a valid response — C2) and force a poison-clear so the NEXT request loads clean. Reuses
    // the same per-model cooldown state as the disconnect + streaming paths.
    const nsContent = json.choices?.[0]?.message?.content ?? "";
    if (watchdog !== null && nsContent !== "" && watchdog.feed(nsContent)) {
      lctx.status = 200;
      lctx.outcome = "degenerate";
      lctx.errorClass = "upstream_error";
      requestPoisonClear(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs, "degeneracy watchdog (non-streaming)");
      recordDegeneracyDetected(parsed.model);
      if (ownerLog) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, nsContent, null, null, Date.now() - chatStart, "degenerate");
      }
      emitInferenceTrace("degenerate");
      emitResponseTrace("degenerate");
      return { ...ZERO_RESULT, ...timings };
    }
    const shape = new ChatCompletionShape();
    shape.feedBody(json.choices);
    recordCompletionShape(lctx, servedModel, shape);
    if (ownerLog) {
      recordOwnerChat(
        contentCapture,
        principal,
        parsed.model,
        reqMessages,
        json.choices?.[0]?.message?.content ?? "",
        json.usage?.prompt_tokens ?? null,
        json.usage?.completion_tokens ?? null,
        Date.now() - chatStart,
        "ok"
      );
    }
    if (json.usage?.total_tokens !== undefined) {
      emitInferenceTrace("ok");
      emitResponseTrace("ok");
      return {
        totalTokens: json.usage.total_tokens,
        promptTokens: json.usage.prompt_tokens ?? null,
        completionTokens: json.usage.completion_tokens ?? null,
        canonicalModel: servedModel,
        ttftMs: null,
        ...timings,
      };
    }
    } catch {
    // Non-JSON 2xx body — we cannot read real usage and there is no reliable completion
    // count, so charge only the prompt estimate (never the full effectiveMax reservation,
    // which would over-bill an unmetered response).
    emitInferenceTrace("ok");
    emitResponseTrace("ok");
    return {
      totalTokens: promptEstimate,
      promptTokens: promptEstimate,
      completionTokens: null,
      canonicalModel: servedModel,
      ttftMs: null,
    };
    }
    // 2xx JSON without a usage frame — fall back to the prompt-only estimate as well.
    emitInferenceTrace("ok");
    emitResponseTrace("ok");
    return {
      totalTokens: promptEstimate,
      promptTokens: promptEstimate,
      completionTokens: null,
      canonicalModel: servedModel,
      ttftMs: null,
      ...timings,
    };
  });
  } catch (err) {
    responseTraceThrew = true;
    throw err;
  } finally {
    emitResponseTrace(responseTraceThrew && lctx.outcome === "ok" ? "error" : lctx.outcome);
  }
}

/**
 * Best-effort: scan the tail of an SSE stream for the last `data: {...}` frame carrying a
 * `usage.total_tokens` field. Returns null if none is found (caller falls back to estimate).
 * Never throws — a malformed frame just means "no usage", not a failed request.
 */
function parseTrailingUsage(tail: string): number | null {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "" || payload === "[DONE]") continue;
    let json: { usage?: { total_tokens?: number } };
    try {
      json = JSON.parse(payload) as { usage?: { total_tokens?: number } };
    } catch {
      continue;
    }
    if (typeof json.usage?.total_tokens === "number") return json.usage.total_tokens;
  }
  return null;
}

// ─── Owner-log helpers ─────────────────────────────────────────────────────────────────

/**
 * Best-effort prompt/completion token breakdown from the terminal usage frame of an SSE tail.
 * Returns nulls when no usage frame is found (the owner-log row just records null token counts).
 */
function parseTrailingUsageBreakdown(tail: string): { prompt: number | null; completion: number | null } {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "" || payload === "[DONE]") continue;
    try {
      const json = JSON.parse(payload) as {
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      if (json.usage !== undefined) {
        return {
          prompt: typeof json.usage.prompt_tokens === "number" ? json.usage.prompt_tokens : null,
          completion: typeof json.usage.completion_tokens === "number" ? json.usage.completion_tokens : null,
        };
      }
    } catch {
      continue;
    }
  }
  return { prompt: null, completion: null };
}

interface RequestTimings {
  prefillMs: number | null;
  decodeMs: number | null;
  prefillTokens: number | null;
  decodeTokens: number | null;
}

const EMPTY_TIMINGS: RequestTimings = {
  prefillMs: null,
  decodeMs: null,
  prefillTokens: null,
  decodeTokens: null,
};

function nonNegFinite(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Object.is(value, -0) ? 0 : value;
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return Object.is(value, -0) ? 0 : value;
}

/** Extract numeric llama.cpp `timings` metadata without trusting shape or types. */
function extractTimings(raw: unknown): RequestTimings {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_TIMINGS;
  const t = raw as Record<string, unknown>;
  return {
    prefillMs: nonNegFinite(t["prompt_ms"]),
    decodeMs: nonNegFinite(t["predicted_ms"]),
    prefillTokens: nonNegInt(t["prompt_n"]),
    decodeTokens: nonNegInt(t["predicted_n"]),
  };
}

/** Best-effort llama.cpp `timings` metadata from the trailing SSE frames. */
function parseTrailingTimings(tail: string): RequestTimings {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "" || payload === "[DONE]") continue;
    try {
      const json = JSON.parse(payload) as { timings?: unknown };
      if (json.timings !== undefined && json.timings !== null) {
        return extractTimings(json.timings);
      }
    } catch {
      continue;
    }
  }
  return EMPTY_TIMINGS;
}

/**
 * Build and record one owner-log row for a chat completion. Best-effort (the record call itself
 * swallows errors). tok/s is completion_tokens / (latency seconds) when both are known.
 */
function recordOwnerChat(
  contentCapture: ContentCapture,
  principal: PrincipalContext,
  model: string | null,
  messages: unknown,
  completion: string,
  promptTokens: number | null,
  completionTokens: number | null,
  latencyMs: number,
  outcome: string
): void {
  const tokPerSec =
    completionTokens !== null && latencyMs > 0 ? completionTokens / (latencyMs / 1000) : null;
  recordOwnerRequest({
    alias: principal.alias,
    model,
    route: "chat",
    messagesJson: JSON.stringify(messages ?? []),
    completion,
    promptTokens,
    completionTokens,
    latencyMs,
    tokPerSec,
    outcome,
    // #487: owner-log.ts discards messages/completion for a suppressed row on every outcome.
    ...(contentCapture === "suppressed" ? { contentCapture } : {}),
  });
}

/** Validated /delegate params (the verifier is already built from its spec). */
interface DelegateParams {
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

type DelegateParse =
  | { ok: true; params: DelegateParams; requestedMax: number | null }
  | { ok: false; param: string | null; message: string };

/**
 * Parse + validate a /delegate body. PURE (no I/O) so the route can validate BEFORE admission —
 * a malformed/incomplete request must 400 even when the key is credit-exhausted or the box is busy,
 * and must never acquire a GPU admission slot just to be rejected (Codex finding 3).
 */
function parseDelegateBody(rawBody: string, cfg: HomeserverConfig): DelegateParse {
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

function sendLearningTaskAdmissionRecovery(
  res: JsonSink,
  lctx: LogCtx,
  record: LearningTaskAdmission,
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

function gatewayModelStartAdmission(cfg: HomeserverConfig, deps: HostMemoryAdmissionDeps): ModelStartAdmission {
  const configuredIds = [...configuredDelegateModelIds(cfg), cfg.codeLoopModel,
    cfg.disagreementGateModel, cfg.shadowLane.model, cfg.reviewCascadeShadow.gptModel,
    cfg.reviewCascadeShadow.qwenModel, ...cfg.hostMemoryAdmission.modelBudgetBytes.keys()];
  return createModelStartAdmission(cfg.hostMemoryAdmission, deps,
    (model) => canonicalizeModelFromTrustedCatalogue(model, configuredIds));
}

function sendModelStartRefusal(res: JsonSink, lctx: LogCtx, err: HostMemoryAdmissionError, allowRetry = true): MeteredResult {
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
interface PreclaimedDelegateAdmission {
  gatewayEcho: LearningTaskGatewayEcho;
  admissionId: string;
  /** Host-memory admission refused before any model call was made. */
  onRefusedBeforeInference(): void;
}

/** The claim candidate for a stamped, validated `/delegate` request: a fresh principal-bound echo. */
function delegateAdmissionCandidate(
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

function delegateAdmissionIdentity(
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

async function handleDelegate(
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
  preclaimed?: PreclaimedDelegateAdmission,
): Promise<MeteredResult> {
  if (params.nodeId === "orin") dropEnergy(lctx);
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
      sendLearningTaskAdmissionRecovery(res, lctx, claim.record);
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
  sendJson(res, 200, {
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
function prepareDelegateRequest(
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

interface DelegateJobRouteContext {
  cfg: HomeserverConfig;
  controller: AdmissionController;
  principal: PrincipalContext;
  lctx: LogCtx;
  hostMemoryDeps: HostMemoryAdmissionDeps;
  capabilityEpoch: LearningTaskCapabilityEpoch;
  jobs: DelegateJobQueue | undefined;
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
  ctx: DelegateJobRouteContext,
): Promise<void> {
  const { cfg, principal, lctx, jobs } = ctx;
  lctx.admission = "n/a";
  const refuse = (status: number, outcome: string, code: "route_not_allowed" | "not_found" | "invalid_request_error", message: string, param: string | null = null): void => {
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
    const id = decodePathSegmentOrSend(path.slice("/delegate/jobs/".length), res, lctx);
    if (id === null) return;
    // Reads stay available when submission is switched off, so an accepted job is never stranded.
    const job = method === "GET" ? getDelegateJob(principal.alias, id) : null;
    if (job === null) {
      refuse(404, "not_found", "not_found", "No such delegate job for this key.");
      return;
    }
    lctx.status = 200;
    sendJson(res, 200, job);
    return;
  }
  if (method !== "POST" || cfg.delegateJobs !== "on" || jobs === undefined) {
    refuse(404, "not_found", "not_found", `No route for ${method} ${path}.`);
    return;
  }
  const raw = await readBody(req);
  const prepared = prepareDelegateRequest(raw, principal, cfg, ctx.capabilityEpoch, res, lctx);
  if (prepared === null) return;
  const stamp = prepared.params.learningTaskStamp;
  const fingerprint = prepared.params.learningTaskObservedFingerprint;
  if (stamp === undefined || fingerprint === undefined) {
    refuse(400, "bad_request", "invalid_request_error", "POST /delegate/jobs requires a 'learningTaskStamp'; its identity is what makes a retry safe.", "learningTaskStamp");
    return;
  }
  if (prepared.recovered !== null) {
    sendDelegateJobReplay(res, lctx, prepared.recovered);
    return;
  }

  // Everything that can refuse the job is checked before the receipt exists.
  if (principal.modelAllowList.length > 0) {
    refuse(403, "forbidden", "route_not_allowed", "/delegate/jobs may pick any model, so it needs a key without a model allow-list.");
    return;
  }
  const effectiveMax = clampMaxTokensForModel(cfg, prepared.params.modelId, prepared.requestedMax);
  const estTokens = estimateTokens(raw, effectiveMax);
  if (principal.keyHash !== null && principal.creditLimit > 0 && !creditsWouldFit(principal.keyHash, estTokens)) {
    sendCreditsExhausted(res, lctx);
    return;
  }
  const busy = delegateJobBusy(ctx.controller, principal, jobs);
  if (busy !== null) {
    ctx.controller.recordRejection(busy.reason);
    sendAdmissionBusy(res, lctx, principal.tier, busy);
    return;
  }
  if (prepared.params.nodeId !== "orin" && !(await backendAnswers(ctx.hostMemoryDeps))) {
    lctx.status = 502;
    lctx.outcome = "upstream_unavailable";
    lctx.errorClass = "upstream_unavailable";
    sendError(res, makeError("upstream_unavailable"));
    return;
  }
  // The probe took time: another submission may have used the last place.
  const full = delegateJobBusy(ctx.controller, principal, jobs);
  if (full !== null) {
    ctx.controller.recordRejection(full.reason);
    sendAdmissionBusy(res, lctx, principal.tier, full);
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
    if (reserved.reason === "credits") sendCreditsExhausted(res, lctx);
    else sendQuotaRefusal(res, lctx, reserved.decision, estTokens, principal);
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
        controller: ctx.controller,
        hostMemoryDeps: ctx.hostMemoryDeps,
        params: prepared.params,
        effectiveMax,
        estTokens,
        reservation,
        creditReserved,
        // Named fields only: the full principal closes over the caller's bearer token.
        principal: { alias: principal.alias, tier: principal.tier, keyHash: principal.keyHash, maxParallel: principal.maxParallel },
        client: extractOwnerClientLabel(req.headers, principal.tier),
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
    sendJson(res, 202, { ...submitted.job, replayed: false });
    return;
  }
  refund();
  // Another request bound this identity between the lookup and the claim.
  if (submitted.kind === "existing") {
    sendDelegateJobReplay(res, lctx, submitted.record);
    return;
  }
  lctx.status = 409;
  lctx.outcome = "learning_task_conflict";
  lctx.errorClass = "learning_task_conflict";
  sendError(res, makeError("learning_task_conflict"));
}

/** An exact retry: the job it already has, or the recovery answer for a synchronous admission. */
function sendDelegateJobReplay(res: ServerResponse, lctx: LogCtx, record: LearningTaskAdmission): void {
  const job = getDelegateJobByAdmission(record.admissionRecordId);
  if (job === null) {
    sendLearningTaskAdmissionRecovery(res, lctx, record);
    return;
  }
  lctx.status = 200;
  sendJson(res, 200, { ...job, replayed: true });
}

/** Would a new job be refused as busy right now? The same rules the controller applies to an owner. */
function delegateJobBusy(controller: AdmissionController, principal: PrincipalContext, jobs: DelegateJobQueue): AdmissionRejected | null {
  if (controller.maintenanceScopeNow() === "exclusive") return new AdmissionRejected(MAINTENANCE_RETRY_AFTER_DEFAULT, "maintenance");
  const held = controller.modelHoldRefusal();
  if (held !== null) return held;
  if (principal.maxParallel <= 0) {
    return new AdmissionRejected(MAINTENANCE_RETRY_AFTER_DEFAULT, "key_parallel_cap",
      "The key's parallel limit is 0, so it cannot run any request. Retrying will not help until the operator raises the limit.");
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
  const { cfg, controller, principal, params } = job;
  // The run is logged as `/delegate`, so every usage view counts it like a synchronous call. The
  // submission has its own `/delegate/jobs` row with admission "n/a".
  const newLog = (queueWaitMs: number): LogCtx => ({
    ...emptyLogCtx("POST"),
    route: "/delegate",
    principal: principal.alias,
    tier: principal.tier,
    keyHash: principal.keyHash,
    model: job.model,
    queueWaitMs,
  });
  return {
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
      keyInflight: keyInflight.get(principal.alias) ?? 0,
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
        await trace.run(() => runAdmitted({
          res: sink,
          principal,
          lctx,
          surface: "chat",
          release,
          reservation: job.reservation,
          creditReserved: job.creditReserved,
          creditReserve: job.estTokens,
          settleUsage: (actual) => { usage = actual; },
          handler: () => handleDelegate(params, sink, job.effectiveMax, principal.alias, principal.keyHash !== null,
            cfg, controller, lctx, job.feedbackOwner, job.hostMemoryDeps, {
              gatewayEcho: job.admission.gatewayEcho,
              admissionId: job.admission.admissionRecordId,
              onRefusedBeforeInference: () => { refusedBeforeInference = true; },
            }),
        }));
      } catch (error) {
        lctx.status = 500;
        lctx.outcome = "error";
        lctx.errorClass = "internal_error";
        console.error("[delegate-jobs] run failed:", error instanceof Error ? error.name : "unknown");
      }
      lctx.totalMs = Date.now() - startMs;
      if (lctx.outcome === "memory_refused") controller.recordRejection("memory_admission");
      trace.finish({ outcome: lctx.outcome, errorClass: traceErrorClassForOutcome(lctx.outcome, lctx.errorClass) });
      emitRequestTelemetry(lctx, cfg);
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
      emitRequestTelemetry(lctx, cfg);
    },
  };
}

function scheduleReviewCascadeAfterDelegate(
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

// ─── Speech-to-text (OpenAI /v1/audio/transcriptions) ─────────────────────────────────

/** The single whisper model the backend serves. Accepted client aliases all map to it. */
const WHISPER_MODEL = "whisper-1";
const WHISPER_ALIASES = new Set(["whisper-1", "kb-whisper-large", "whisper"]);
/**
 * Optional second speech-to-text model (INFER-610): Klang Pianissimo, Swedish-only, ONNX on the
 * CPU behind HOMESERVER_PIANISSIMO_URL. Selected only by this exact id; offered only when the
 * sidecar URL is configured.
 */
const PIANISSIMO_MODEL = "pianissimo-sv";

function transcriptionModelsFor(cfg: HomeserverConfig): string[] {
  return cfg.pianissimoUrl !== "" ? [WHISPER_MODEL, PIANISSIMO_MODEL] : [WHISPER_MODEL];
}

/** Backend verbose_json response shape (we always request verbose_json so `duration` is present). */
interface WhisperVerbose {
  task?: string;
  language?: string;
  duration?: number;
  text?: string;
  segments?: unknown[];
}

/**
 * Handle POST /v1/audio/transcriptions.
 *
 * Flow (mirrors the chat metered path's invariants, with a post-hoc audio-seconds cost):
 *   1. credit gate — refuse a key already over its lifetime cap (402) BEFORE transcribing.
 *   2. admission — acquire a GPU slot (owner preempts guest), same as chat.
 *   3. forward the audio to whisper-server as multipart, ALWAYS asking for verbose_json.
 *   4. meter by audio-seconds: cost = ceil(duration) * audioCreditsPerSecond, debited POST-HOC
 *      (the real cost is unknown until the backend returns duration). A failed upstream call
 *      charges 0 (billing invariant).
 *   5. owner-log the transcript ONLY under the owner guard; never log a guest's transcript, and
 *      never write the transcript to request_log / metrics (content-blind).
 *   6. return the client's requested response_format (json | verbose_json | text).
 *
 * lctx is populated directly here (this route does NOT go through admitAndMeterLogged): totalTokens
 * carries the audio SECONDS (a numeric, content-blind field) and creditsCharged the real cost.
 */
async function handleAudioTranscription(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  principal: PrincipalContext,
  lctx: LogCtx
): Promise<void> {
  // Enforce authorization before accepting even a single multipart body byte: a restricted key
  // must be allowed at least one offered transcription model. The exact model is re-checked once
  // the multipart `model` field is known.
  if (
    principal.modelAllowList.length > 0 &&
    !transcriptionModelsFor(cfg).some((m) => principal.modelAllowList.includes(m))
  ) {
    res.setHeader("Connection", "close");
    req.resume();
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "model_not_allowed";
    lctx.admission = "n/a";
    sendError(res, makeError("model_not_allowed", {
      param: "model",
      message: `Your API key is not permitted to use model '${WHISPER_MODEL}'.`,
    }));
    return;
  }

  const releaseUpload = audioUploadAdmission.acquire(principal.alias, principal.tier, principal.maxParallel);
  if (releaseUpload === null) {
    // Do not drain an unbounded request indefinitely; tell the client this connection is closing
    // after the bounded, content-blind busy response. No body bytes are retained by the gateway.
    res.setHeader("Connection", "close");
    req.resume();
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "server_busy";
    lctx.retryAfterS = cfg.busyRetryAfterSeconds;
    lctx.admission = "busy";
    recordAdmissionRejection(principal.tier);
    controller.recordRejection("lane_busy");
    sendError(res, makeError("server_busy", { retryAfterSeconds: cfg.busyRetryAfterSeconds, busyReason: "lane_busy" }));
    return;
  }
  try {
    await handleAudioTranscriptionAdmitted(req, res, cfg, controller, principal, lctx);
  } finally {
    releaseUpload();
  }
}

async function handleAudioTranscriptionAdmitted(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  principal: PrincipalContext,
  lctx: LogCtx
): Promise<void> {
  // Parse the incoming OpenAI multipart body (binary-safe). Hardened (DoS): an oversized upload is
  // rejected EARLY (413, on the declared Content-Length when present — before buffering) and the
  // read carries an idle/socket timeout so a slow-loris client cannot hold the connection open.
  const contentType = String(req.headers["content-type"] ?? "");
  let body: Buffer;
  try {
    body = await readBuffer(req, cfg.audioMaxBytes, cfg.audioReadIdleMs);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      // Map an oversized body to 413 payload_too_large (NOT a generic 400).
      lctx.status = 413;
      lctx.outcome = "payload_too_large";
      lctx.errorClass = "payload_too_large";
      sendError(res, makeError("payload_too_large", { message: "The uploaded audio file is too large." }));
      return;
    }
    // A read timeout / socket error — treat as a bad request (the body never fully arrived).
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { message: "Could not read the request body." }));
    return;
  }

  let parsed;
  try {
    parsed = parseMultipart(body, contentType);
  } catch {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(
      res,
      makeError("invalid_request_error", { message: "Expected a multipart/form-data body with an audio 'file'." })
    );
    return;
  }

  const file = parsed.files.find((f) => f.name === "file") ?? parsed.files[0];
  if (!file) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(
      res,
      makeError("invalid_request_error", { param: "file", message: "An audio 'file' part is required." })
    );
    return;
  }

  // Model: accept any whisper alias (all map to the single backend model). Canonicalize for the
  // log label and the allow-list check; the client's raw value is never used as a label.
  const requestedModelRaw = typeof parsed.fields["model"] === "string" ? parsed.fields["model"] : null;
  if (requestedModelRaw === PIANISSIMO_MODEL && cfg.pianissimoUrl === "") {
    lctx.model = PIANISSIMO_MODEL;
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "model_not_found";
    sendError(res, makeError("model_not_found", {
      param: "model",
      message: `The model '${PIANISSIMO_MODEL}' is not available on this gateway.`,
    }));
    return;
  }
  const usePianissimo = requestedModelRaw === PIANISSIMO_MODEL;
  // The backend model actually used: Pianissimo only by its exact id; everything else keeps the
  // historical behaviour of routing to the single Whisper backend.
  const backendModel = usePianissimo ? PIANISSIMO_MODEL : WHISPER_MODEL;
  const backendUrl = usePianissimo ? cfg.pianissimoUrl : cfg.whisperUrl;
  const requestedModel = usePianissimo
    ? PIANISSIMO_MODEL
    : requestedModelRaw && WHISPER_ALIASES.has(requestedModelRaw)
      ? WHISPER_MODEL
      : requestedModelRaw;
  lctx.model = backendModel;

  // Per-key allow-list (consistent with chat): empty list = allowed. A non-empty list must include
  // the requested whisper model (or the canonical WHISPER_MODEL when no model was specified).
  if (principal.modelAllowList.length > 0) {
    const candidate = requestedModel ?? backendModel;
    if (!principal.modelAllowList.includes(candidate)) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "model_not_allowed";
      sendError(
        res,
        makeError("model_not_allowed", {
          param: "model",
          message: `Your API key is not permitted to use model '${candidate}'.`,
        })
      );
      return;
    }
  }

  const responseFormat =
    typeof parsed.fields["response_format"] === "string" ? parsed.fields["response_format"] : "json";
  const language =
    typeof parsed.fields["language"] === "string" && parsed.fields["language"].trim() !== ""
      ? parsed.fields["language"].trim()
      : cfg.audioDefaultLanguage;

  // Pianissimo is Swedish-only: refuse another explicit language up front with a clean 400 instead
  // of letting the sidecar's refusal surface as a 502 backend fault.
  if (usePianissimo && !["sv", "auto"].includes(language.toLowerCase())) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", {
      param: "language",
      message: `The model '${PIANISSIMO_MODEL}' only transcribes Swedish (language "sv").`,
    }));
    return;
  }

  // Validate/clamp the optional `temperature` BEFORE forwarding (cheap LOW). OpenAI's whisper
  // temperature is in [0, 1]; an out-of-range or non-numeric value is a clean 400 rather than a
  // value silently passed to the backend. Absent → leave it unset (backend default).
  const temperatureRaw = typeof parsed.fields["temperature"] === "string" ? parsed.fields["temperature"] : null;
  let temperature: number | null = null;
  if (temperatureRaw !== null) {
    const t = Number(temperatureRaw);
    if (!Number.isFinite(t) || t < 0 || t > 1) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", {
          param: "temperature",
          message: "temperature must be a number in the range [0, 1].",
        })
      );
      return;
    }
    temperature = t;
  }

  // ── Abuse control: mirror the chat metered path's discipline (reserve→reconcile + quota). ──
  //
  // The real cost is unknown until the backend returns `duration`, but we must NOT let that turn
  // into either an overdraft (HIGH) or a free ride (the zero-duration / TOCTOU MEDIUMs). So we take
  // the WORST CASE up-front: reserve ceil(audioMaxSeconds) * rate atomically against the lifetime
  // credit cap, exactly as the chat path reserves its token estimate. If the key cannot cover the
  // worst case the request is refused 402 BEFORE any transcription runs (this closes the TOCTOU and
  // the overdraft). After the backend responds we reconcile DOWN to the real audio-seconds cost.
  const worstCaseSeconds = Math.ceil(cfg.audioMaxSeconds);
  const worstCaseCost = worstCaseSeconds * cfg.audioCreditsPerSecond;
  let creditReserved = false;
  if (principal.keyHash !== null && principal.creditLimit > 0) {
    if (!reserveCredits(principal.keyHash, worstCaseCost).ok) {
      lctx.status = 402;
      lctx.outcome = "credits_exhausted";
      lctx.errorClass = "credits_exhausted";
      sendError(res, makeError("credits_exhausted"));
      return;
    }
    creditReserved = true;
  }
  // Unwind the credit reservation on any pre-transcription rejection below. Idempotent.
  const releaseReserve = (): void => {
    if (creditReserved) {
      reconcileCredits(principal.keyHash!, worstCaseCost, 0);
      creditReserved = false;
    }
  };

  // RPM / TPM / daily quota — the audio route must not bypass per-key rate limits (mirror chat).
  // We meter the WORST-CASE audio-seconds against TPM (the chat path's "estimate"); recordUsage()
  // reconciles down to the real seconds after the call. A reservation handle reconciles the exact
  // admitted event under concurrency, exactly as chat does.
  const quotaEst = worstCaseSeconds;
  const q = checkQuota(principal.alias, principal.limits, quotaEst);
  if (!q.ok) {
    releaseReserve();
    const failure = describeQuotaFailure(q, quotaEst, principal, "audio_seconds");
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

  // Admission: a transcription is GPU work, so it shares the chat lane budget (owner preempts guest).
  const admitStart = Date.now();
  let release: () => void;
  try {
    release = await controller.acquire({
      lane: principal.tier as Lane,
      requestedModel: backendModel,
      keyMaxParallel: principal.maxParallel,
      keyInflight: keyInflight.get(principal.alias) ?? 0,
      keyId: principal.alias,
      route: "audio",
      client: extractOwnerClientLabel(req.headers, principal.tier),
      ...(principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}),
    });
    const waited = Date.now() - admitStart;
    lctx.queueWaitMs = waited > 5 ? waited : null;
    lctx.admission = "admitted";
    startEnergy(lctx);
  } catch (err) {
    if (err instanceof AdmissionRejected) {
      releaseReserve();
      // Roll back the quota reservation — a request rejected at admission never ran.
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
  // Reconciliation accumulators. Default to 0 so EVERY early-return failure path below (upstream
  // down/timeout, non-2xx, non-JSON) results in a FULL REFUND: the finally block reconciles the
  // credit reservation and the quota reservation to 0 — a failed call is never billed (mirrors the
  // chat path's C2 invariant; keeps the existing "0 charge on upstream failure" tests green). The
  // success path overwrites these with the real audio-seconds cost (or the clamped worst case on a
  // bogus/over-cap duration FAULT — never 0 on a 2xx).
  let actualSeconds = 0;
  let actualCost = 0;
  try {
    // Forward to whisper-server. ALWAYS request verbose_json so the backend returns the top-level
    // `duration` (full audio length in seconds) we meter on — regardless of what the client asked.
    const form = new FormData();
    // Copy the file bytes into a fresh ArrayBuffer-backed Uint8Array — a valid BlobPart whose
    // backing buffer is statically known to be ArrayBuffer (not SharedArrayBuffer), and binary-safe.
    const fileBytes = Uint8Array.from(file.data);
    form.append("file", new Blob([fileBytes], { type: file.contentType ?? "application/octet-stream" }), file.filename ?? "audio");
    form.append("response_format", "verbose_json");
    form.append("language", language);
    // Forward the validated/clamped temperature (already range-checked above) — never the raw field.
    if (temperature !== null) form.append("temperature", String(temperature));
    if (typeof parsed.fields["prompt"] === "string") form.append("prompt", parsed.fields["prompt"]);

    let upstream: Response;
    try {
      upstream = await fetch(`${backendUrl}/inference`, backendInit({
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(cfg.callTimeoutMs),
      }, cfg.callTimeoutMs));
    } catch (err) {
      // Graceful degradation: reuse the same envelopes/outcomes as the chat path. Charge 0.
      const kind = classifyUpstreamError(err);
      if (kind === null) throw err;
      const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds);
      lctx.status = envelope.status;
      lctx.outcome = kind;
      lctx.errorClass = kind;
      sendError(res, envelope);
      return;
    }

    let text: string;
    try {
      text = await upstream.text();
    } catch (err) {
      const kind = classifyUpstreamError(err);
      if (kind === null) throw err;
      const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds);
      lctx.status = envelope.status;
      lctx.outcome = kind;
      lctx.errorClass = kind;
      sendError(res, envelope);
      return;
    }

    // Any non-2xx from the backend is an errored response — forward a uniform 502 and charge 0.
    if (upstream.status >= 400) {
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, makeError("upstream_unavailable"));
      return;
    }

    let backend: WhisperVerbose;
    try {
      backend = JSON.parse(text) as WhisperVerbose;
    } catch {
      // The backend returned a non-JSON 2xx body — treat as a backend fault, charge 0.
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, makeError("upstream_unavailable"));
      return;
    }

    const transcript = typeof backend.text === "string" ? backend.text : "";
    // Meter by audio-seconds from the backend's top-level duration.
    //
    // A VALID duration is a finite number in (0, audioMaxSeconds] → charge ceil(duration)*rate and
    // reconcile the worst-case reservation DOWN to it (refund the rest).
    //
    // A duration that is missing / 0 / non-finite / negative / ABOVE audioMaxSeconds is a backend
    // FAULT (it ignored verbose_json, or reported nonsense). We must NOT let that be a free ride
    // (the zero-duration MEDIUM) and must NOT under-charge: charge the CLAMPED worst case
    // (audioMaxSeconds * rate) — never 0 on a 2xx. This is the up-front reservation, so the
    // reconcile is a no-op (we keep the full reservation).
    const rawDuration = backend.duration;
    const durationValid =
      typeof rawDuration === "number" &&
      Number.isFinite(rawDuration) &&
      rawDuration > 0 &&
      rawDuration <= cfg.audioMaxSeconds;
    const durationSec = durationValid ? rawDuration : 0;
    // audioSeconds is the BILLED seconds: ceil(real) for a valid duration, else the clamped cap.
    const audioSeconds = durationValid ? Math.ceil(rawDuration) : worstCaseSeconds;
    actualSeconds = audioSeconds;
    actualCost = audioSeconds * cfg.audioCreditsPerSecond;

    // CONTENT-BLIND accounting fields for the request_log + metrics (set on lctx; emitted in the
    // finally block). totalTokens carries the audio SECONDS (numeric, content-blind). The transcript
    // is NEVER placed on lctx. The credit/quota reconciliation itself runs in finally.
    lctx.totalTokens = audioSeconds;
    lctx.creditsCharged = actualCost;
    lctx.status = 200;
    lctx.outcome = "ok";
    recordAudioSeconds(backendModel, audioSeconds);

    // OWNER-ONLY transcript capture — identical guard to the chat path (tier owner AND a real
    // minted key). Guests and legacy static keys NEVER get a content row.
    if (shouldCaptureOwnerContent(cfg.ownerRequestLog, principal)) {
      recordOwnerRequest({
        alias: principal.alias,
        model: backendModel,
        route: "audio",
        // No prompt messages for transcription — record the request params (NOT the audio bytes).
        messagesJson: JSON.stringify({ language, response_format: responseFormat, durationSec }),
        completion: transcript,
        promptTokens: null,
        completionTokens: null,
        latencyMs: Date.now() - callStart,
        tokPerSec: null,
        outcome: "ok",
      });
    }

    // Map the backend's verbose_json to the client's requested response_format.
    if (responseFormat === "verbose_json") {
      sendJson(res, 200, backend);
    } else if (responseFormat === "text") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(transcript);
    } else {
      // Default "json" → OpenAI's minimal {text} shape.
      sendJson(res, 200, { text: transcript });
    }
  } finally {
    settlePostAdmissionUsage({
      release,
      principal,
      quotaUsage: actualSeconds,
      quotaReservation: q.reservation,
      creditReserved,
      reservedCredits: worstCaseCost,
      actualCredits: actualCost,
    });
  }
}

// ─── Text to speech (OpenAI /v1/audio/speech) ─────────────────────────────────────────

/**
 * Handle POST /v1/audio/speech (INFER-706). Metered through the ordinary spine with one character
 * counted as one token; a failed call costs nothing unless the client itself left. Text and audio are never logged or captured.
 */
async function handleSpeech(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  principal: PrincipalContext,
  lctx: LogCtx,
): Promise<void> {
  lctx.admission = "n/a";
  res.setHeader("cache-control", "no-store");
  const refuse = (envelope: ReturnType<typeof makeError>, outcome: string, errorClass: string): void => {
    lctx.status = envelope.status;
    lctx.outcome = outcome;
    lctx.errorClass = errorClass;
    sendError(res, envelope);
  };
  if (principal.scope !== "tts" && !principal.isAdmin) {
    refuse(makeError("route_not_allowed", { param: null, message: "Speech needs a key with scope tts." }), "forbidden", "route_not_allowed");
    return;
  }
  if (cfg.ttsSocket === "") {
    refuse(makeError("not_found", { message: "Speech is not enabled on this server." }), "not_found", "not_found");
    return;
  }
  const body = await readBoundedJsonBody(req, SPEECH_MAX_BODY_BYTES);
  if (!body.ok) {
    sendBoundedJsonBodyError(body, res, lctx);
    return;
  }
  const speech = parseSpeechRequest(body.value);
  if (!("input" in speech)) {
    refuse(makeError("invalid_request_error", speech), "bad_request", "invalid_request_error");
    return;
  }
  lctx.model = SPEECH_MODEL;
  await admitAndMeterLogged(res, speechLaneController(controller, cfg), principal, SPEECH_MODEL, speech.input.length, lctx, async () => {
    const clientGone = new AbortController();
    const onClose = (): void => { if (!res.writableEnded) clientGone.abort(); };
    res.once("close", onClose);
    const spoken: MeteredResult = { ...ZERO_RESULT, totalTokens: speech.input.length, canonicalModel: SPEECH_MODEL };
    let dispatched = false;
    try {
      if (res.destroyed) clientGone.abort(); // it left while the request was queued
      clientGone.signal.throwIfAborted();
      dispatched = true;
      const audio = await synthesizeSpeech(cfg.ttsSocket, speech, AbortSignal.any([AbortSignal.timeout(SPEECH_TIMEOUT_MS), clientGone.signal]));
      res.writeHead(200, {
        "content-type": "audio/wav",
        "content-length": String(audio.length),
        "x-content-type-options": "nosniff",
      });
      res.end(audio);
      return spoken;
    } catch (err) {
      if (clientGone.signal.aborted) {
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        // Charged once the sidecar had the text, so leaving early is no way around the key's limits.
        return dispatched ? spoken : ZERO_RESULT;
      }
      if (err instanceof SpeechBackendError && err.kind === "busy") {
        lctx.retryAfterS = cfg.busyRetryAfterSeconds;
        refuse(makeError("server_busy", { retryAfterSeconds: cfg.busyRetryAfterSeconds, busyReason: "upstream_busy" }), "upstream_unavailable", "server_busy");
        return ZERO_RESULT;
      }
      if (err instanceof SpeechBackendError && err.kind === "too_long") {
        refuse(makeError("invalid_request_error", { param: "input", message: "input is more than 5 minutes of speech." }), "bad_request", "invalid_request_error");
        return spoken; // the work was done
      }
      const kind = err instanceof SpeechBackendError ? "upstream_unavailable" : classifyUpstreamError(err);
      if (kind === null) throw err;
      refuse(projectUpstreamError(kind, cfg.busyRetryAfterSeconds), kind, kind);
      return ZERO_RESULT;
    } finally {
      res.off("close", onClose);
    }
  }, "chat", "speech", extractOwnerClientLabel(req.headers, principal.tier));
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
async function handleImageGeneration(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  principal: PrincipalContext,
  lctx: LogCtx
): Promise<void> {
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
    if (err instanceof BodyTooLargeError) {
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
      keyInflight: keyInflight.get(principal.alias) ?? 0,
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
function handleImageJobGet(res: ServerResponse, principal: PrincipalContext, id: string, lctx: LogCtx): void {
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
  lctx: LogCtx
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

async function handleAdminLoad(req: IncomingMessage, res: ServerResponse,
  controller: AdmissionController, principal: PrincipalContext, lctx: LogCtx,
  beforeModelStart: ModelStartAdmission,
): Promise<void> {
  const body = JSON.parse(await readBody(req)) as {
    modelKey?: string;
    contextLength?: number;
    parallel?: number;
    gpu?: string;
    ttlSeconds?: number;
  };
  if (!body.modelKey) {
    sendError(res, makeError("invalid_request_error", { param: "modelKey", message: "Missing required field 'modelKey'." }));
    return;
  }
  let release: (() => void) | undefined;
  try {
    // Model loading is unmetered admin work, but it shares inference slots and maintenance
    // exclusion. Check memory only after the slot is held, immediately before backend start.
    release = await controller.acquire({ lane: principal.tier as Lane,
      requestedModel: body.modelKey, keyId: principal.alias, route: "admin_load",
      client: extractOwnerClientLabel(req.headers, principal.tier),
      keyMaxParallel: principal.maxParallel, keyInflight: keyInflight.get(principal.alias) ?? 0,
      ...(principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}) });
    lctx.admission = "admitted";
    incInflight(principal.alias);
    const r = await loadModel(body.modelKey, {
      contextLength: body.contextLength,
      parallel: body.parallel,
      gpu: body.gpu,
      ttlSeconds: body.ttlSeconds,
      beforeModelStart,
    });
    sendJson(res, r.ok ? 200 : 500, r);
  } catch (err) {
    if (err instanceof HostMemoryAdmissionError) {
      sendModelStartRefusal(res, lctx, err);
    } else if (err instanceof AdmissionRejected) {
      lctx.status = 503; lctx.outcome = "busy"; lctx.errorClass = "server_busy";
      lctx.admission = "busy"; lctx.retryAfterS = err.retryAfterSeconds;
      sendError(res, makeError("server_busy", { message: err.clientMessage, retryAfterSeconds: err.retryAfterSeconds, busyReason: toBusyReason(err.reason) }));
    } else throw err;
  } finally {
    if (release !== undefined) {
      decInflight(principal.alias);
      release();
    }
  }
}

/** A maintenance window refused because of a model hold, so the answer can name that reason (INFER-700). */
class ModelHoldBusyError extends MaintenanceWindowBusyError {}

async function handleAdminUnload(req: IncomingMessage, res: ServerResponse, controller: AdmissionController, lctx: LogCtx): Promise<void> {
  const body = JSON.parse(await readBody(req)) as { modelKey?: string };
  // INFER-700: registered after the body is read and before anything is sent, so an unload and a
  // model hold always see each other.
  const done = controller.beginUnload();
  if (done === null) {
    const retryAfterSeconds = controller.modelHoldRefusal()?.retryAfterSeconds ?? 1;
    lctx.retryAfterS = retryAfterSeconds;
    lctx.status = 503; lctx.outcome = "busy"; lctx.errorClass = "server_busy";
    sendError(res, makeError("server_busy", {
      message: "A model hold is active, so no model is unloaded. Lift it first with POST /admin/maintenance/model-hold.",
      retryAfterSeconds,
      busyReason: "model_hold",
    }));
    return;
  }
  try {
    const r = await unloadModel(body.modelKey);
    sendJson(res, r.ok ? 200 : 500, r);
  } finally {
    done();
  }
}

async function handleAdminDownload(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse(await readBody(req)) as { modelKey?: string; wait?: boolean };
  if (!body.modelKey) {
    sendError(res, makeError("invalid_request_error", { param: "modelKey", message: "Missing required field 'modelKey'." }));
    return;
  }
  const r = await downloadModel(body.modelKey, { wait: body.wait });
  sendJson(res, r.ok ? 200 : 500, r);
}

async function handleKeysMint(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig
): Promise<void> {
  const body = JSON.parse(await readBody(req)) as {
    alias?: string;
    tier?: Tier;
    scope?: KeyScope;
    modelAllowList?: string[];
    rpm?: number;
    tpm?: number;
    dailyTokenBudget?: number;
    maxParallel?: number;
    creditLimit?: number;
    ttlSeconds?: number;
  };
  if (
    !body.alias
    || (body.tier !== "owner" && body.tier !== "guest")
    || (body.scope !== undefined
      && body.scope !== "admin"
      && body.scope !== "agent"
      && body.scope !== "ask"
      && body.scope !== "inference"
      && body.scope !== "monitor"
      && body.scope !== "render"
      && body.scope !== "tts"
      && body.scope !== "maintenance")
  ) {
    sendError(res, makeError("invalid_request_error", {
      message: "Require 'alias' and 'tier' (owner|guest); optional 'scope' is agent|ask|inference|monitor|render|tts|maintenance.",
    }));
    return;
  }
  // INFER-341: a stolen admin key must not be able to create further admin keys. They come only
  // from the operator CLI on the host, where the touch gate applies.
  if (body.scope === "admin") {
    sendError(res, makeError("invalid_request_error", {
      param: "scope",
      message: "Admin keys cannot be created over HTTP; use the keys CLI on the gateway host.",
    }));
    return;
  }
  let result;
  try {
    result = mintKey(
      {
        alias: body.alias,
        tier: body.tier,
        scope: body.scope,
        modelAllowList: body.modelAllowList,
        rpm: body.rpm,
        tpm: body.tpm,
        dailyTokenBudget: body.dailyTokenBudget,
        maxParallel: body.maxParallel,
        creditLimit: body.creditLimit,
        ttlSeconds: body.ttlSeconds,
      },
      cfg.keyDefaults
    );
  } catch (err) {
    // A bad numeric limit (negative / fractional creditLimit, rpm, …) is a clean client error
    // (Fix #5): return the enveloped invalid_request_error naming the offending param rather
    // than letting a "-1 ⇒ unlimited" value through or surfacing a 500.
    if (err instanceof InvalidParamError) {
      sendError(
        res,
        makeError("invalid_request_error", { param: err.param, message: err.message })
      );
      return;
    }
    if (err instanceof InvalidScopeError) {
      sendError(
        res,
        makeError("invalid_request_error", { param: "scope", message: err.message })
      );
      return;
    }
    if (err instanceof KeyLifetimePolicyError) {
      sendError(
        res,
        makeError("invalid_request_error", { param: "ttlSeconds", message: err.message })
      );
      return;
    }
    // A duplicate alias is a clean client error, not a server fault — return 409 without
    // ever surfacing the raw SQLite constraint string. Any other error propagates to the
    // top-level handler (which returns a generic 500).
    if (err instanceof KeyAliasExistsError) {
      sendError(res, makeError("alias_exists", { message: `A key with alias '${err.alias}' already exists.` }));
      return;
    }
    throw err;
  }
  // The only HTTP response carrying a newly minted bearer must never be cached.
  res.setHeader("cache-control", "no-store");
  sendJson(res, 201, result);
}

async function handleSystemOneKeyGrant(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await readBody(req, 128 * 1024)) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, makeError("payload_too_large"));
      return;
    }
    if (!(err instanceof SyntaxError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Require a JSON object." }));
    return;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
      typeof body["model"] !== "string" || !Array.isArray(body["aliases"]) ||
      body["aliases"].length === 0 || body["aliases"].length > 128 ||
      body["aliases"].some((alias) => typeof alias !== "string" || alias.length === 0 || alias.length > 128)) {
    sendError(res, makeError("invalid_request_error", { message: "Require model and 1–128 key aliases." }));
    return;
  }
  try {
    const result = grantSystemOneModelToKeys(body["aliases"] as string[], body["model"]);
    sendJson(res, 200, { model: body["model"], ...result });
  } catch (err) {
    if (!(err instanceof InvalidSystemOneGrantError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Unknown model or inactive, duplicate, or missing key alias." }));
  }
}

async function handleEmbeddingKeyGrant(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await readBody(req, 128 * 1024)) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(res, makeError("payload_too_large"));
      return;
    }
    if (!(err instanceof SyntaxError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Require a JSON object." }));
    return;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "model" && key !== "aliases") ||
      !isEmbeddingModel(body["model"] as string) || !Array.isArray(body["aliases"]) ||
      body["aliases"].length === 0 || body["aliases"].length > 128 ||
      body["aliases"].some((alias) => typeof alias !== "string" || alias.length === 0 || alias.length > 128)) {
    sendError(res, makeError("invalid_request_error", {
      message: "Require the reviewed embedding model and 1–128 customer key aliases.",
    }));
    return;
  }
  try {
    const result = grantEmbeddingModelToCustomerKeys(body["aliases"] as string[], body["model"] as string);
    sendJson(res, 200, { model: body["model"], ...result });
  } catch (err) {
    if (!(err instanceof InvalidEmbeddingGrantError)) throw err;
    sendError(res, makeError("invalid_request_error", {
      message: "Unknown model or inactive, duplicate, non-customer, or missing key alias.",
    }));
  }
}

async function handleExistingChatKeyGrant(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await readBody(req, 128 * 1024)) as Record<string, unknown>;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Require a JSON object." }));
    return;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "model" && key !== "aliases") ||
      body["model"] !== "qwen3-30b-instruct" || !Array.isArray(body["aliases"]) ||
      body["aliases"].length === 0 || body["aliases"].length > 128 ||
      body["aliases"].some((alias) => typeof alias !== "string" || alias.length === 0 || alias.length > 128)) {
    sendError(res, makeError("invalid_request_error", { message: "Require the reviewed Qwen model and 1–128 customer key aliases." }));
    return;
  }
  try {
    const result = grantExistingChatModelToCustomerKeys(body["aliases"] as string[], body["model"]);
    sendJson(res, 200, { model: body["model"], ...result });
  } catch (err) {
    if (!(err instanceof InvalidExistingChatModelGrantError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Inactive, duplicate, non-customer, or missing key alias." }));
  }
}

// ─── Server ──────────────────────────────────────────────────────────────────────────

export interface GatewayHandle {
  /** The bound port (useful when HOMESERVER_PORT=0 picks an ephemeral port). */
  port: number;
  /** Stop the server (resolves when fully closed). */
  stop: () => Promise<void>;
}

export interface GatewayComposition {
  /** Test seam for the whole-host memory admission readers/log sink (#350). Production uses real host files. */
  hostMemoryAdmissionDependencies?: Partial<HostMemoryAdmissionDeps>;
  /**
   * Protected local provider for server-owned roster observations and registries.
   * The default is deliberately empty/fail-closed; deployment wrappers may inject
   * a private adapter without putting locators or registry material in source.
   */
  rosterAdmissionDependencies?: RosterAdmissionDependencies;
  /** Injectable only for deterministic maintenance-window tests. Production uses the canonical lease. */
  maintenanceWindowDependencies?: MaintenanceWindowDependencies;
  /** Test seam for the bounded, content-free dedicated user-bus transport probe. */
  codeLoopTransportProbe?: () => Promise<boolean>;
  /** Test seam for the activity file (INFER-681). Production uses the RuntimeDirectory, every 15 s. */
  activityFile?: { path: string; intervalMs: number };
}

export interface GatewayRegistryInitializers {
  initializeTaskExposureRegistry: typeof initializeTaskExposureRegistry;
  ensureRosterProposalSchema: typeof ensureRosterProposalSchema;
  expireRosterProposals: typeof expireRosterProposals;
}

/**
 * Initialize the independent startup registries before accepting traffic.
 * Keep their failure attribution separate: the recovery path for an incompatible
 * roster-proposal schema is different from the task-exposure registry path.
 */
export function initializeGatewayRegistries(
  initializers: GatewayRegistryInitializers = {
    initializeTaskExposureRegistry,
    ensureRosterProposalSchema,
    expireRosterProposals,
  },
  options?: { deferTaskExposureBackfill?: boolean; db?: ReturnType<typeof getDb> },
): void {
  try {
    if (options?.deferTaskExposureBackfill === true) {
      initializers.initializeTaskExposureRegistry(options.db, undefined, { deferBackfill: true });
    } else if (options?.db !== undefined) {
      initializers.initializeTaskExposureRegistry(options.db);
    } else {
      initializers.initializeTaskExposureRegistry();
    }
  } catch (err) {
    throw new Error(
      `Could not initialize task exposure registry: ${(err as Error).message}`,
      { cause: err },
    );
  }
  try {
    initializers.ensureRosterProposalSchema();
    initializers.expireRosterProposals();
  } catch (err) {
    throw new Error(
      `Could not initialize roster proposal registry: ${(err as Error).message}`,
      { cause: err },
    );
  }
}

export function startGateway(
  composition: GatewayComposition = {},
): Promise<GatewayHandle> {
  const cfg = loadConfig();
  // #487: install the keyed exposure fingerprint key before traffic. Without a valid key the
  // per-call content-capture opt-out is neither advertised nor accepted (fail closed). Only the
  // status is logged, never the value.
  const exposureKeyStatus = configureTaskExposureFingerprintKey(cfg.exposureFingerprintKey);
  if (exposureKeyStatus !== "configured") {
    console.warn(
      `[content-capture] HOMESERVER_EXPOSURE_FINGERPRINT_KEY ${exposureKeyStatus === "invalid" ? "is shorter than 32 bytes" : "is not set"}; ` +
      "the per-call content-capture opt-out is unavailable.",
    );
  }
  let taskExposureDb: ReturnType<typeof getDb>;
  try {
    // Install independent task-exposure and roster-proposal registries before
    // the port accepts traffic; each preserves its own diagnostic cause.
    // Defer historical backfill until after server.listen() opens the port (INFER-649).
    taskExposureDb = getDb();
    initializeGatewayRegistries(undefined, { deferTaskExposureBackfill: true, db: taskExposureDb });
  } catch (err) {
    const wrapped = err instanceof Error && err.message.startsWith("Could not initialize ")
      ? err
      : new Error(`Could not initialize task exposure registry: ${(err as Error).message}`, { cause: err });
    return Promise.reject(wrapped);
  }
  if (cfg.requestLog === "on") {
    try {
      // Initialize the enabled collector once before the first history read. Keep the
      // read-only metadata route free of schema/index work on every doctor request.
      ensureRequestLogSchema();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const reason = ["SQLITE_ERROR", "SQLITE_READONLY", "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_CANTOPEN", "SQLITE_IOERR", "SQLITE_CORRUPT"]
        .includes(String(code)) ? String(code) : "unknown";
      console.warn("Request-log initialization unavailable; inference history remains unavailable", { reason });
    }
  }
  const loopback =
    cfg.gatewayHost === "127.0.0.1" || cfg.gatewayHost === "localhost" || cfg.gatewayHost === "::1";
  // "No keys" now means no legacy keys AND no store keys.
  const noStoreKeys = listKeys().length === 0;
  // Static lists disabled by HOMESERVER_DISABLE_STATIC_KEYS cannot authenticate, so they do not
  // count as configured keys for the LAN-bind safety check. One content-free line (counts only).
  const staticCounts = {
    admin: cfg.adminApiKeys.length,
    user: cfg.apiKeys.length,
    monitor: cfg.monitorApiKeys.length,
    total: cfg.adminApiKeys.length + cfg.apiKeys.length + cfg.monitorApiKeys.length,
  };
  console.log(staticKeyStartupLine(staticCounts, cfg.disableStaticKeys));
  const sharedStatic = countOverlappingStaticValues([cfg.adminApiKeys, cfg.apiKeys, cfg.monitorApiKeys]);
  if (sharedStatic > 0) {
    console.warn(
      `[auth] ${sharedStatic} static credential value(s) are configured in more than one list; ` +
      "with HOMESERVER_DISABLE_STATIC_KEYS such a value is refused if ANY list containing it is disabled."
    );
  }
  const noKeys = effectiveStaticCounts(staticCounts, cfg.disableStaticKeys).total === 0 && noStoreKeys;

  if (noKeys && !loopback) {
    return Promise.reject(
      new Error(
        `Refusing to bind ${cfg.gatewayHost} with no API keys — set HOMESERVER_API_KEYS (and HOMESERVER_ADMIN_API_KEYS) or mint a key before exposing to the LAN.`
      )
    );
  }

  // Install a no-op access logger when logging is disabled (HOMESERVER_ACCESS_LOG=off).
  if (cfg.accessLog === "off") {
    setDefaultLogger(createAccessLogger(() => { /* no-op */ }));
  }

  const startLeaseRegistry = new StartLeaseRegistry(undefined, abandonedStartLeaseMs(cfg.hostMemoryAdmission.backendStartTimeoutSeconds));
  const startLeaseFile = cfg.hostMemoryAdmission.startLeasesFile === undefined ? undefined
    : new StartLeaseFile(cfg.hostMemoryAdmission.startLeasesFile, cfg.hostMemoryAdmission.modelBudgetBytes);
  if (startLeaseFile !== undefined) {
    // A released or new start is republished at once; expired ones are dropped by m5-jobd itself.
    startLeaseRegistry.onChange(() => { startLeaseFile.write(startLeaseRegistry.startLeases()); });
    startLeaseFile.write([]);
  }
  const hostMemoryDeps: HostMemoryAdmissionDeps = {
    // Ports are parsed only when the residency generation uses them (INFER-557).
    getRunning: (signal) => getRunningSnapshot(signal, { withPorts: cfg.hostMemoryAdmission.residencyGeneration === "procfs" }),
    // INFER-352: one start-lease registry for every admission path of this gateway. A lease the
    // holder never releases ends with its call: the upstream call timeout plus a margin, or
    // the abandoned-start bound after a call that ended without an answer (INFER-691).
    leases: startLeaseRegistry,
    // INFER-604: publish cold starts for the job queue's start fence when configured.
    ...(startLeaseFile === undefined ? {} : { startLeaseFile }),
    leaseTtlMs: cfg.callTimeoutMs + 30_000,
    // INFER-557: bind eviction credit to the upstream process identity when the operator opts in.
    ...(cfg.hostMemoryAdmission.residencyGeneration === "procfs"
      ? { readGenerations: (signal: AbortSignal) => readUpstreamGenerations({ signal }) }
      : {}),
    ...composition.hostMemoryAdmissionDependencies,
  };
  if (cfg.hostMemoryAdmission.mode === "enforce" && cfg.hostMemoryAdmission.residencyGeneration !== "procfs") {
    console.warn("[host-memory-admission] enforce without a residency generation keeps the same-id reload gap (ADR-008, INFER-557)");
  }
  const controller = new AdmissionController({
    maxInflight: cfg.maxInflight,
    ownerQueueMaxMs: cfg.ownerQueueMaxMs,
    retryAfterAtCapSeconds: cfg.busyRetryAfterSeconds,
    maintenanceRetryAfterSeconds: cfg.maintenanceRetryAfterSeconds,
    maintenanceMode: cfg.maintenanceModeAtStart,
    startupExclusiveUntilMs: cfg.startupExclusiveUntilMs,
  });
  const maintenanceWindow = new ExclusiveMaintenanceWindow(
    controller,
    composition.maintenanceWindowDependencies ?? {
      acquireLease: (options) =>
        acquireGpuLease({
          ...options,
          dir: cfg.gpuLeaseDir,
          staleMs: cfg.gpuLeaseStaleMs,
          signal: options.signal,
          onLeaseLost: options.onLeaseLost,
        }),
      observeRunning: getRunningSnapshot,
      jobHold: new SocketJobWindowHold({ jobEnforce: cfg.hostMemoryAdmission.jobEnforce === true }),
    },
  );
  if (cfg.startupExclusiveUntilMs !== undefined && Date.now() < cfg.startupExclusiveUntilMs) {
    console.warn("Startup exclusive maintenance fence engaged; all inference admission refused until operator deadline.");
  } else if (cfg.maintenanceModeAtStart) {
    console.warn("⚠  bench/maintenance mode ENGAGED at startup — guest admission is refused (#108).");
  }

  // Start the single-slot diffusion worker only when an image sidecar is configured. When unset the
  // whole image surface is inert, so there is nothing to schedule. Runs restart-recovery on start.
  const imageWorker = cfg.imageUrl !== "" ? startImageWorker(cfg, controller) : null;

  // Process/configuration epoch for LearningTaskContract advertisements. Its secret rotates on
  // every gateway start, so cached preflight evidence from an earlier deployment fails closed.
  const learningTaskCapabilityEpoch = createLearningTaskCapabilityEpoch();

  // Warm the trusted-catalogue cache in the background so empty-allow-list (owner/admin) requests
  // get a per-model label from the first request onward. Fire-and-forget — never blocks startup,
  // and a failure just leaves the cache empty (→ "unknown" labels) until the next refresh.
  void warmCatalogue().then((roster) => {
    // INFER-343: alias keys must be roster IDs. A cold (empty) catalogue proves nothing, so stay
    // quiet then. Only keys matching a strict roster-ID pattern (no "/") are named, so a swapped
    // pair can never log a private path; anything else is reported as a count only. Served values
    // are never logged.
    if (roster.size === 0) return;
    const safe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    let unnamed = 0;
    for (const id of unknownAliasRosterIds(cfg.servedModelAliases, roster)) {
      if (safe.test(id)) {
        console.warn("[served-model-identity] HOMESERVER_SERVED_MODEL_ALIASES names a roster ID that is not in the roster:", id);
      } else {
        unnamed++;
      }
    }
    if (unnamed > 0) {
      console.warn(`[served-model-identity] HOMESERVER_SERVED_MODEL_ALIASES has ${unnamed} key(s) that are not roster IDs (not shown)`);
    }
    // INFER-604 / INFER-582: in enforce, jobEnforce, or shadow mode, warn at startup when served
    // models lack a declared budget (roster IDs only, never raw env values).
    if (
      cfg.hostMemoryAdmission.jobEnforce === true
      || cfg.hostMemoryAdmission.mode === "enforce"
      || cfg.hostMemoryAdmission.mode === "shadow"
    ) {
      const uncovered = [...roster].filter((id) => !cfg.hostMemoryAdmission.modelBudgetBytes.has(id));
      const named = uncovered.filter((id) => safe.test(id));
      if (uncovered.length > 0) {
        const enforcing = cfg.hostMemoryAdmission.jobEnforce === true || cfg.hostMemoryAdmission.mode === "enforce";
        const verb = enforcing ? "new starts will be refused while memory admission enforces" : "new starts will be refused if memory admission enforces";
        console.warn(`[host-memory-admission] ${uncovered.length} served model(s) have no HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB entry and ${verb}: ${named.join(", ")}${named.length < uncovered.length ? ` (+${uncovered.length - named.length} not shown)` : ""}`);
      }
    }
  }).catch(() => {
    // Advisory only; never affects startup.
  });

  // code_loop (#116): sweep at startup AND periodically. Source-bearing durable results must
  // expire without requiring a gateway restart; no-overlap keeps maintenance work bounded.
  let codeLoopSweepTimer: NodeJS.Timeout | null = null;
  if (cfg.codeLoop === "on") {
    const sweepCfg = { workroot: resolve(cfg.codeLoopWorkroot), retentionTtlMs: 24 * 60 * 60 * 1000 };
    const sweepDeps = {
      now: Date.now,
      // The helper derives the native user-manager transport and propagates real stop failures;
      // a sweep must never mark a still-running detached cage orphaned.
      stopUnit: (unit: string) => stopTransientCodeLoopUnit(unit),
    };
    let sweepInFlight = false;
    const sweepOnce = (): void => {
      if (sweepInFlight) return;
      sweepInFlight = true;
      void sweepCodeLoopSandboxes(sweepCfg, sweepDeps)
        .catch((err) => console.error("[code-loop] periodic sweep failed (ignored):", err))
        .finally(() => { sweepInFlight = false; });
    };
    sweepOnce();
    codeLoopSweepTimer = setInterval(sweepOnce, 60_000);
    codeLoopSweepTimer.unref();
  }
  // W5 proposals expire and disarm durably without requiring a caller, request,
  // or external observer. This timer is state-only and owns no model/routing
  // actuator. The startup sweep above covers restarts and downtime.
  const rosterProposalExpiryTimer = setInterval(() => {
    try {
      expireRosterProposals();
    } catch (err) {
      console.error("[roster-proposal] expiry sweep failed closed:", err);
    }
  }, 1_000);
  rosterProposalExpiryTimer.unref();
  const modelLifecycleObserver = startModelLifecycleObserver();
  // INFER-573: async ask jobs belong to this gateway instance (memory only, swept on a timer).
  const askJobs = openAskJobs();
  // INFER-63: durable `/delegate/jobs` receipts; the queue itself belongs to this instance.
  const delegateJobs = new DelegateJobQueue({ ...DEFAULT_DELEGATE_JOB_LIMITS, queueMaxMs: cfg.delegateJobQueueMaxMs });
  // INFER-681: tells m5-restart-guard whether a planned restart would interrupt work.
  const energy = startEnergyMeter(cfg.energy);
  const activityPublisher = startGatewayActivityPublisher(() => {
    const occupancy = controller.occupancy();
    const lanes = occupancy.lanes.reduce((sum, lane) => ({ inflight: sum.inflight + lane.inflight, queued: sum.queued + lane.queuedTotal }), { inflight: 0, queued: 0 });
    let asyncJobs: number | null = null;
    try {
      asyncJobs = (askJobs.store?.activeAcrossOwners().length ?? 0) + (cfg.imageUrl !== "" ? listActiveImageJobs(0).total : 0)
        + delegateJobs.activeCount()
        // A code_loop run can work for a long time without a request to a model.
        + (isCodeLoopActive() ? 1 : 0);
    } catch { /* unknown: the reader treats null as busy */ }
    return {
      lastInferenceAtMs: lastM5InferenceAt(),
      // Slots and the in-flight gauge cover different stages of a request, so take the larger.
      inflight: Math.max(occupancy.inflight + lanes.inflight, currentM5InflightRequests()),
      queued: occupancy.queuedTotal + lanes.queued,
      asyncJobs,
      modelHold: occupancy.modelHold !== null,
      maintenance: occupancy.maintenance,
    };
  }, composition.activityFile ?? {});
  if (activityPublisher === null) {
    console.log("[activity-file] no runtime directory; gateway activity is not published (INFER-681)");
  }

  const server: Server = createServer((req, res) => {
    void handleRequest(
      req,
      res,
      cfg,
      controller,
      learningTaskCapabilityEpoch,
      composition.rosterAdmissionDependencies,
      maintenanceWindow,
      hostMemoryDeps,
      composition.codeLoopTransportProbe,
      askJobs.store,
      delegateJobs,
    ).catch((err) => {
      // Never leak raw error detail (SQLite internals, stack traces, etc.) to the client.
      // Log the detail server-side; return a generic uniform envelope.
      console.error("[gateway] unhandled request error:", err);
      if (!res.headersSent) sendError(res, makeError("internal_error"));
      else res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(cfg.gatewayPort, cfg.gatewayHost, () => {
      // Only now is it certain that no other gateway serves this port and its jobs.
      try {
        const ended = delegateJobs.recover();
        if (ended > 0) console.warn(`[delegate-jobs] ended ${ended} job(s) interrupted by the last stop`);
      } catch (error) {
        console.error("[delegate-jobs] recovery failed:", error instanceof Error ? error.name : "unknown");
      }
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : cfg.gatewayPort;
      console.log(`home-server gateway on http://${cfg.gatewayHost}:${port}`);
      if (noKeys)
        console.warn(
          "⚠  No API keys configured (loopback only). Protected routes still require a bearer; mint the first key with the local CLI."
        );
      console.log(`   proxying inference upstream at ${cfg.lmStudioBaseUrl}`);
      // INFER-582: emit only after bind succeeds so a failed launch never overwrites the latest
      // serving gateway's startup config summary in shadow reports.
      console.log(JSON.stringify({
        event: "host_memory_admission_config",
        ts: new Date().toISOString(),
        mode: cfg.hostMemoryAdmission.mode,
        budgetCount: cfg.hostMemoryAdmission.modelBudgetBytes.size,
        reclaimCount: cfg.hostMemoryAdmission.modelReclaimBytes.size,
        reserveGiB: Math.round((cfg.hostMemoryAdmission.reserveBytes / 1024 ** 3) * 100) / 100,
        jobEnforce: cfg.hostMemoryAdmission.jobEnforce === true,
      }));
      const backfillAbort = new AbortController();
      const backfillTask = runTaskExposureBackfillChunked(taskExposureDb, undefined, {
        signal: backfillAbort.signal,
      }).catch((err) => {
        console.error("[task-exposure] deferred historical backfill failed:", err);
      });
      resolve({
        port,
        stop: async () => {
            backfillAbort.abort();
            if (imageWorker) imageWorker.stop();
            if (codeLoopSweepTimer !== null) clearInterval(codeLoopSweepTimer);
            clearInterval(rosterProposalExpiryTimer);
            activityPublisher?.stop();
            modelLifecycleObserver.stop();
            // Stop accepting new HTTP connections BEFORE draining async ask jobs (INFER-575),
            // and bound lingering keep-alive/streaming sockets so systemd shutdown never hangs.
            const stopped = new Promise<void>((r) => server.close(() => r()));
            const closeTimer = setTimeout(() => {
              try { server.closeAllConnections?.(); } catch { /* ignore */ }
            }, 15_000);
            closeTimer.unref?.();
            try {
              await Promise.all([askJobs.close(), delegateJobs.close()]);
              await backfillTask;
              await maintenanceWindow.shutdown();
              await stopped;
            } finally {
              clearTimeout(closeTimer);
              energy.stop();
            }
          },
      });
    });
  });
}

// ─── Access-log context (accumulated per request, emitted once in finally) ─────────────

interface LogCtx {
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
}

/** Kept beside the log context, which is written to the access log as it stands. */
const energyHandles = new WeakMap<LogCtx, EnergyHandle>();

function startEnergy(lctx: LogCtx): void {
  const handle = lctx.node === "m5" ? energyMeter()?.begin() : undefined;
  if (handle !== undefined) energyHandles.set(lctx, handle);
}

function noteEnergy(lctx: LogCtx, reading: EnergyReading | null): void {
  if (reading === null) return;
  lctx.energyKwh = reading.energyKwh;
  lctx.energyShareMs = reading.shareMs;
}

/** The work turned out to run on another machine. */
function dropEnergy(lctx: LogCtx): void {
  const handle = energyHandles.get(lctx);
  if (handle === undefined) return;
  energyMeter()?.end(handle);
  energyHandles.delete(lctx);
}

/** Stop counting for this request. Safe to call again, and for a request that never started. */
function settleEnergy(lctx: LogCtx): void {
  const handle = energyHandles.get(lctx);
  if (handle !== undefined) noteEnergy(lctx, energyMeter()?.end(handle) ?? null);
}

/**
 * Stop counting and return the figure for the response; null when it was not measured. Never waits
 * for the sensor: a response must not take longer because it is measured.
 */
function finishEmissions(lctx: LogCtx): ApiEmissions | null {
  const meter = energyMeter();
  const handle = energyHandles.get(lctx);
  if (meter === null || handle === undefined) return null;
  const reading = meter.end(handle);
  noteEnergy(lctx, reading);
  return reading === null ? null : toApiEmissions(reading, meter.config);
}

function emptyLogCtx(method: string): LogCtx {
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
function emitRequestTelemetry(lctx: LogCtx, cfg: HomeserverConfig, logThis = true): void {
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
    });
  }
  if (logThis) defaultLogger.log({ event: "gateway_request", ...lctx });
}

/**
 * Percent-decode a raw `:id`/`:alias` path segment. decodeURIComponent throws a URIError on
 * malformed percent-encoding (e.g. a bare '%' or an incomplete escape) — without this guard
 * that surfaced as an unhandled 500 instead of a 400 (#229). On failure this writes the
 * invalid_request_error response itself (400 — malformed input is a client error, not a
 * missing-resource 404) and updates lctx; callers just check for null and return.
 */
function decodePathSegmentOrSend(raw: string, res: ServerResponse, lctx: LogCtx): string | null {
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
function handleApiKeyUsage(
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

function normalizeLoggedRoute(method: string, path: string): string {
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

/** INFER-573: comma-separated `X-M5-Client-Features` tokens (bounded, lower-case, no content). */
function parseClientFeatures(raw: string | string[] | undefined): string[] {
  const text = Array.isArray(raw) ? raw.join(",") : raw;
  if (typeof text !== "string" || text.length > 256) return [];
  return text.split(",").map((part) => part.trim().toLowerCase()).filter((part) => /^[a-z0-9-]{1,32}$/.test(part)).slice(0, 8);
}

let renderJobsInstance: { cfg: RenderJobsConfig; jobs: RenderJobs } | null = null;
let renderSubmitsInFlight = 0;
/** Per-key budget on the lane (requests per minute) and concurrent result downloads per key. */
const RENDER_RPM = 120;
const RENDER_RESULT_STREAMS_PER_KEY = 2;
const RENDER_BODY_DEADLINE_MS = 120_000;
const renderRequestTimes = new Map<string, number[]>();
const renderResultStreams = new Map<string, number>();
const RENDER_LOG_RESPONSES_PER_KEY = 4;
const RENDER_RESPONSE_IDLE_MS = 60_000;
const renderLogResponses = new Map<string, number>();

/** Counts an open response against a per-key cap until its socket closes. */
function holdRenderSlot(slots: Map<string, number>, key: string, cap: number, res: ServerResponse): boolean {
  const n = slots.get(key) ?? 0;
  if (n >= cap) return false;
  slots.set(key, n + 1);
  // A client that stops reading must not hold the slot, the buffer or the file forever.
  res.setTimeout(RENDER_RESPONSE_IDLE_MS, () => res.destroy());
  res.once("close", () => {
    const left = (slots.get(key) ?? 1) - 1;
    if (left > 0) slots.set(key, left);
    else slots.delete(key);
  });
  return true;
}

function renderRateOk(who: string, now = Date.now()): boolean {
  const recent = (renderRequestTimes.get(who) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= RENDER_RPM) {
    renderRequestTimes.set(who, recent);
    return false;
  }
  recent.push(now);
  renderRequestTimes.set(who, recent);
  return true;
}

function renderJobsFor(cfg: RenderJobsConfig): RenderJobs {
  if (renderJobsInstance === null || renderJobsInstance.cfg !== cfg) {
    renderJobsInstance = { cfg, jobs: new RenderJobs(cfg) };
  }
  return renderJobsInstance.jobs;
}

async function handleRenderRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  principal: PrincipalContext,
  cfg: RenderJobsConfig,
  lctx: LogCtx,
): Promise<void> {
  lctx.admission = "n/a";
  const refuse = (status: number, errorClass: "route_not_allowed" | "not_found" | "invalid_request_error" | "payload_too_large" | "rate_limited" | "service_unavailable" | "conflict", message: string): void => {
    lctx.status = status;
    // Expected answers of the lane (not ready yet, already ended, over a limit, lane off) are not
    // gateway failures: keep them out of readiness. Only a broken runner queue counts as an error.
    lctx.outcome = status === 403 ? "forbidden"
      : status === 429 ? "rate_limited"
      : status === 503 && errorClass === "service_unavailable" && message.startsWith("The render lane is not enabled") ? "bad_request"
      : status >= 500 ? "error"
      : "bad_request";
    lctx.errorClass = errorClass;
    res.setHeader("cache-control", "no-store");
    sendJson(res, status, { error: { type: errorClass, code: errorClass, message } });
  };
  const route = matchRenderRoute(method, path);
  lctx.route = route?.route ?? "/v1/render/*";
  if (principal.scope !== "render" && !principal.isAdmin) {
    refuse(403, "route_not_allowed", "Render jobs need a key with scope render.");
    return;
  }
  if (principal.oauthGrantId !== undefined || principal.isMonitor) {
    refuse(403, "route_not_allowed", "Render jobs need a key with scope render.");
    return;
  }
  if (route === null) {
    refuse(404, "not_found", "Unknown render route.");
    return;
  }
  if (!cfg.enabled) {
    refuse(503, "service_unavailable", "The render lane is not enabled on this gateway.");
    return;
  }
  const jobs = renderJobsFor(cfg);
  const who = { keyHash: principal.keyHash, isAdmin: principal.isAdmin };
  const budgetKey = principal.keyHash ?? `static:${principal.alias}`;
  if (!renderRateOk(budgetKey)) {
    res.setHeader("retry-after", "60");
    refuse(429, "rate_limited", `At most ${RENDER_RPM} render requests per minute per key.`);
    return;
  }
  try {
    if (route.id === undefined) {
      // Bound gateway memory: a submission holds its body several times over while it is parsed
      // and written (raw bytes, string, parsed patch, patch buffer), so only one at a time, with
      // a total deadline on the upload, and a full queue is refused before reading anything.
      if (renderSubmitsInFlight >= 1) {
        refuse(429, "rate_limited", "A render submission is already in progress; retry shortly.");
        return;
      }
      jobs.assertRoom();
      renderSubmitsInFlight++;
      const deadline = setTimeout(() => req.destroy(), RENDER_BODY_DEADLINE_MS);
      let body;
      try {
        body = await readBoundedJsonBody(req, renderSubmitBodyLimit(cfg));
      } finally {
        clearTimeout(deadline);
        renderSubmitsInFlight--;
      }
      if (!body.ok) {
        sendBoundedJsonBodyError(body, res, lctx);
        return;
      }
      // The upload may have taken a while: the exact credential must still be valid and render or
      // admin before anything is queued.
      const again = principal.revalidate?.();
      if (principal.revalidate !== undefined && (again === null || again === undefined
        || again.keyHash !== principal.keyHash || (again.scope !== "render" && again.scope !== "admin"))) {
        refuse(403, "route_not_allowed", "The key is no longer valid for render jobs.");
        return;
      }
      const out = jobs.submit(who, body.value);
      res.setHeader("cache-control", "no-store");
      sendJson(res, 202, out);
      lctx.status = 202;
      lctx.outcome = "ok";
      return;
    }
    if (route.action === undefined) {
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, jobs.status(who, route.id));
    } else if (route.action === "cancel") {
      res.setHeader("cache-control", "no-store");
      sendJson(res, 202, jobs.cancel(who, route.id));
      lctx.status = 202;
      lctx.outcome = "ok";
      return;
    } else if (route.action === "log") {
      const raw = new URL(req.url ?? "/", "http://x").searchParams.get("offset") ?? "0";
      if (!/^[0-9]{1,15}$/.test(raw)) {
        refuse(400, "invalid_request_error", "offset must be a non-negative integer.");
        return;
      }
      if (!holdRenderSlot(renderLogResponses, budgetKey, RENDER_LOG_RESPONSES_PER_KEY, res)) {
        refuse(429, "rate_limited", `At most ${RENDER_LOG_RESPONSES_PER_KEY} log reads at a time per key.`);
        return;
      }
      const chunk = jobs.log(who, route.id, Number(raw));
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "x-log-next-offset": String(chunk.next),
        "content-length": String(chunk.bytes.length),
      });
      res.end(chunk.bytes);
    } else {
      if (!holdRenderSlot(renderResultStreams, budgetKey, RENDER_RESULT_STREAMS_PER_KEY, res)) {
        refuse(429, "rate_limited", `At most ${RENDER_RESULT_STREAMS_PER_KEY} result downloads at a time per key.`);
        return;
      }
      const out = jobs.result(who, route.id);
      try {
        res.writeHead(200, {
          "content-type": "application/x-tar",
          "content-disposition": `attachment; filename="${route.id}.tar"`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "content-length": String(out.size),
        });
        // pipeline closes the file on every path, also when the client is already gone. Only a
        // completed transfer counts as success.
        const failed = await new Promise<boolean>((resolve) => pipeline(out.stream, res, (err) => resolve(Boolean(err))));
        lctx.status = failed ? 499 : 200;
        lctx.outcome = failed ? "client_closed" : "ok";
        if (failed) lctx.errorClass = "stream_aborted";
      } finally {
        out.stream.destroy();
      }
      return;
    }
    lctx.status = 200;
    lctx.outcome = "ok";
  } catch (err) {
    if (!(err instanceof RenderJobError)) throw err;
    const cls = ({ 400: "invalid_request_error", 404: "not_found", 409: "conflict", 413: "payload_too_large", 429: "rate_limited", 503: "service_unavailable" } as const)[err.status];
    refuse(err.status, cls, err.message);
  }
}

/**
 * INFER-638: the admin admission view shows a model only when it is a server-owned id: the trusted
 * backend catalogue or a model this gateway is configured to serve. Anything else is "unknown".
 */
function adminTrustedModel(cfg: HomeserverConfig): (model: string) => boolean {
  const configured = new Set<string>([
    ...configuredDelegateModelIds(cfg),
    cfg.codeLoopModel,
    ...cfg.systemOneModels,
    ...cfg.embeddingModels,
    ...(cfg.evalCpuModels ?? []).map((m) => m.id),
    ...IMAGE_MODEL_IDS,
    ...transcriptionModelsFor(cfg),
  ]);
  // peek, not get: reading the view must never start a catalogue refresh (a backend call).
  const catalogue = peekTrustedCatalogue();
  return (model) => catalogue.has(model) || configured.has(model);
}

/**
 * INFER-638: content-blind view of queued/running async jobs for `GET /admin/admission`. A store
 * that is switched off reports so; stores that cannot be listed cheaply are named under
 * `notCovered`. Their GPU work still shows in the admission slots while it runs.
 */
function adminAsyncJobs(cfg: HomeserverConfig, askJobStore: AskJobStoreHandle | undefined, delegateJobs: DelegateJobQueue | undefined): {
  ask: { enabled: boolean; jobs: Array<{ id: string; state: string; tasks: number; done: number; failed: number; queuePosition: number | null; createdAt: string; startedAt: string | null }> };
  image: { enabled: boolean; total: number; jobs: ReturnType<typeof listActiveImageJobs>["jobs"] };
  delegate: { enabled: boolean; jobs: ReturnType<DelegateJobQueue["activeJobs"]> };
  notCovered: Array<{ store: string; reason: string }>;
} {
  const askEnabled = cfg.askJobs === "on" && askJobStore !== undefined;
  const imageEnabled = cfg.imageUrl !== "";
  return {
    ask: {
      enabled: askEnabled,
      jobs: askEnabled
        ? askJobStore.activeAcrossOwners().map((job) => ({
            id: job.job_id,
            state: job.state,
            tasks: job.task_count,
            done: job.done,
            failed: job.failed,
            queuePosition: job.queue_position,
            createdAt: job.created_at,
            startedAt: job.started_at,
          }))
        : [],
    },
    image: imageEnabled ? imageJobsView(listActiveImageJobs(), adminTrustedModel(cfg)) : { enabled: false, total: 0, jobs: [] },
    // Listed also when submission is switched off: accepted jobs still run.
    delegate: { enabled: cfg.delegateJobs === "on" && delegateJobs !== undefined, jobs: delegateJobs?.activeJobs() ?? [] },
    notCovered: [
      { store: "code_loop", reason: "durable per-run files on disk; each turn appears in slots as route chat" },
      { store: "render", reason: "owned by the separate krutrok render runner; not a gateway GPU slot" },
    ],
  };
}

/** INFER-753: the gateway's own part of `GET /ops/queue`; names no key and no caller. */
function gatewayQueueState(
  cfg: HomeserverConfig, controller: AdmissionController, askJobStore: AskJobStoreHandle | undefined,
  delegateJobs: DelegateJobQueue | undefined, window: ExclusiveMaintenanceWindow | undefined,
): GatewayQueueState {
  const jobs = adminAsyncJobs(cfg, askJobStore, delegateJobs);
  const occupancy = controller.occupancy(adminTrustedModel(cfg));
  const evidence = window?.status() ?? null;
  return {
    ask: jobs.ask.jobs,
    delegate: jobs.delegate.jobs,
    image: jobs.image,
    codeLoopActive: isCodeLoopActive(),
    modelCalls: {
      running: currentM5InflightRequests(),
      waiting: occupancy.queuedTotal + occupancy.lanes.reduce((sum, lane) => sum + lane.queuedTotal, 0),
    },
    modelHold: occupancy.modelHold,
    maintenance: { scope: occupancy.maintenance, startedAt: evidence?.startedAt ?? null, expiresAt: evidence?.expiresAt ?? null },
  };
}

function imageJobsView(
  list: ReturnType<typeof listActiveImageJobs>,
  trusted: (model: string) => boolean,
): { enabled: true; total: number; jobs: ReturnType<typeof listActiveImageJobs>["jobs"] } {
  // Persisted labels are re-checked on read, like the slots: only server-owned ids are shown.
  return { enabled: true, total: list.total, jobs: list.jobs.map((j) => ({ ...j, model: trusted(j.model) ? j.model : "unknown" })) };
}

/** INFER-341: the closed route list of a `maintenance` key. The alias must match byte for byte. */
function maintenanceRouteAllowed(method: string, path: string, ownAlias: string): boolean {
  if (path === "/healthz" || path === "/admin/models/grant-only") return method === "GET";
  if (path === "/admin/maintenance/window") return method === "GET" || method === "POST";
  return method === "DELETE" && path === `/admin/keys/${encodeURIComponent(ownAlias)}`;
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  learningTaskCapabilityEpoch: LearningTaskCapabilityEpoch,
  rosterAdmissionDependencies?: RosterAdmissionDependencies,
  maintenanceWindow?: ExclusiveMaintenanceWindow,
  hostMemoryDeps: HostMemoryAdmissionDeps = { getRunning: getRunningSnapshot },
  codeLoopTransportProbe: () => Promise<boolean> = probeCodeLoopTransport,
  askJobStore?: AskJobStoreHandle,
  delegateJobs?: DelegateJobQueue,
): Promise<void> {
  const startMs = Date.now();
  // Create lctx and logThis BEFORE any parsing — so a URL-parse failure is still logged.
  const lctx = emptyLogCtx(req.method ?? "GET");
  // Default: log every request. Healthz is gated by cfg.accessLogHealthz (default off).
  let logThis = true;
  // An accepted OR refused authenticated adoption report deliberately leaves no per-request
  // correlation trail. Its only durable signal is the content-blind, day-level aggregate row on
  // acceptance; rejected reports leave no adoption evidence. Other MCP tools retain normal logs.
  let suppressRequestTelemetry = false;
  // Rotation proof must come from the protected surface only. Public routes resolve principals
  // early for logging and monitor fencing, but they never cross the canonical 401 gate below.
  let authenticatedRouteReached = false;
  let traceHandle: GatewayTraceHandle | null = null;
  let traceOutcomeOverride: string | null = null;
  let traceErrorClassOverride: string | null = null;

  // Single finally block — the ONLY emit site for gateway_request events.
  try {
    // URL parsing uses a safe base; a malformed Host header won't prevent logging.
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const path = parsedUrl.pathname;
    const method = lctx.method;
    lctx.route = normalizeLoggedRoute(method, path);

    // Resolve the caller's principal once, up front, so the read-only MONITOR scope is enforced
    // before ANY route dispatch — including the public /portal*, /portal/feedback and /hs routes
    // below. principal may be null (no/invalid token): public routes tolerate that; protected
    // routes reject at the canonical 401 gate further down.
    const principal = resolvePrincipal(req, cfg);
    if (principal) {
      lctx.principal = principal.alias;
      lctx.tier = principal.tier;
      // keyHash is stored only in the owner-queryable request_log (never in the access log / metrics).
      lctx.keyHash = principal.keyHash;
    }
    if (principal?.isMonitor) {
      const monitorOk =
        method === "GET" &&
        (path === "/ledger" || path.startsWith("/ledger/") || path === "/healthz" || path === "/metrics" || path === "/models" || path === "/models/residency" || path === "/ops/summary" || path === "/ops/queue");
      if (!monitorOk) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "This is a read-only monitor key (allowed: GET /healthz, /ledger, /metrics, /models, /models/residency, /ops/summary and /ops/queue).",
          })
        );
        return;
      }
    }

    // INFER-450: the `ask` scope is a CLOSED route allow-list, enforced before any other dispatch
    // (public, inference, admin, residency, delegate, code_loop). It carries MCP `ask` (tool-level
    // gating lives in mcp.ts) plus the read-only preflight GETs the m5 client doctor uses.
    // Anything not listed — including ordinary /v1 inference — is refused here, never per-route.
    if (principal?.scope === "ask" && !ASK_SCOPE_ROUTES.has(`${method} ${path}`)) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "This is an ask-only key (allowed: POST /mcp, GET /portal/me, GET /portal/capture-policy, GET /v1/models and GET /healthz).",
        })
      );
      return;
    }

    // INFER-562: the `render` scope is a CLOSED route allow-list too: the render-job lane and
    // GET /healthz, nothing else (no inference, MCP, portal or admin route).
    if (principal?.scope === "render" && matchRenderRoute(method, path) === null && !(method === "GET" && path === "/healthz")) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "This is a render-only key (allowed: POST /v1/render/jobs, GET /v1/render/jobs/{id}[/log|/result], POST /v1/render/jobs/{id}/cancel and GET /healthz).",
        })
      );
      return;
    }

    // INFER-706: the `tts` scope is a CLOSED route allow-list: speech and GET /healthz, nothing else.
    if (principal?.scope === "tts" && !(method === "POST" && path === "/v1/audio/speech") && !(method === "GET" && path === "/healthz")) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "This is a speech-only key (allowed: POST /v1/audio/speech and GET /healthz).",
        })
      );
      return;
    }

    // INFER-341: the `maintenance` scope is a CLOSED route allow-list: what the operator runners
    // call during an exclusive window. It may revoke itself and no other key, and can never mint.
    if (principal?.scope === "maintenance" && !maintenanceRouteAllowed(method, path, principal.alias)) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "This is a maintenance-only key (allowed: GET and POST /admin/maintenance/window, GET /admin/models/grant-only, DELETE /admin/keys/{its own alias} and GET /healthz).",
        })
      );
      return;
    }

    // INFER-518: an OAuth access token is audience-bound to the MCP resource. It is refused on
    // every other route, including the public portal routes, before any further dispatch.
    if (principal?.oauthGrantId !== undefined && !(method === "POST" && path === "/mcp")) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "This OAuth access token is valid only for POST /mcp.",
        })
      );
      return;
    }

    // The Hugin roster credential is a route-scoped service principal, not a
    // general owner/admin key. Enforce its closed allowlist before public,
    // inference, or generic admin dispatch so tier=owner cannot widen it.
    if (principal?.logicalAlias === ROSTER_PROPOSAL_PRINCIPAL) {
      const rosterPost = method === "POST" && path === "/v1/roster-proposals";
      const rosterOwnGet =
        method === "GET"
        && /^\/v1\/roster-proposals\/[^/]+$/.test(path);
      if (!rosterPost && !rosterOwnGet) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "The Hugin roster service principal is limited to proposal submit and own-read.",
          }),
        );
        return;
      }
    }

    // #487: per-call "do not log content" opt-out. Validate before any route work so an invalid
    // value is never treated as the default, honour it only where every content sink implements
    // suppression, and refuse it on any other request that may carry content. Content-free reads
    // are unaffected. Neither the bad value nor any body is echoed.
    const captureHeader = parseContentCaptureHeader(req.headers[CONTENT_CAPTURE_HEADER]);
    if (!captureHeader.ok) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", { param: CONTENT_CAPTURE_HEADER, message: captureHeader.message }));
      return;
    }
    const requestContentCapture: ContentCapture = captureHeader.capture;
    if (requestContentCapture === "suppressed") {
      const honoured = method === "POST" && (path === "/v1/chat/completions" || path === "/mcp");
      const contentFreeRead = method === "GET" || method === "HEAD" || method === "OPTIONS";
      if (honoured && !isKeyedExposureFingerprintAvailable()) {
        // Fail closed: without the keyed exposure fingerprint the call could only be recorded with
        // an unkeyed (brute-forceable) digest of its prompt.
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", {
          param: CONTENT_CAPTURE_HEADER,
          message:
            "X-Content-Capture: none is not available on this gateway (exposure fingerprint key not provisioned); " +
            "the request was not processed.",
        }));
        return;
      }
      if (!honoured && !contentFreeRead) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", {
          param: CONTENT_CAPTURE_HEADER,
          message:
            "X-Content-Capture: none is not supported on this route; the request was not processed. " +
            "Use POST /v1/chat/completions or the MCP ask/code_loop_start tools.",
        }));
        return;
      }
      if (honoured) res.setHeader(CONTENT_CAPTURE_HEADER, CONTENT_CAPTURE_SUPPRESSED);
    }

    // Health is unauthenticated (for router/uptime checks) — minimal liveness only.
    // Gate healthz logging behind the config toggle (default: off, to avoid noise).
    if (path === "/healthz" && method === "GET") {
      const orin = await probeOrin(cfg);
      // This is a transport observation, not an inference or cage-isolation probe.
      // Legacy file binds can remain visible after user@UID restarts, so test a
      // real listener. Keep overall liveness independent: ordinary inference can work
      // while code_loop is unavailable.
      const codeLoopTransport = cfg.codeLoop === "on"
        ? await codeLoopTransportProbe().then((ready) => ready ? "available" : "unavailable", () => "unavailable")
        : "disabled";
      sendJson(res, 200, { ok: true, nodes: [{ id: "m5", ok: true }, orin], codeLoopTransport, gpuLease: gpuLeaseHealth(cfg.gpuLeaseDir) });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      logThis = cfg.accessLogHealthz === "on";
      return;
    }

    // MCP transport is POST-only (Streamable HTTP, JSON-RPC). A GET is rejected with 405
    // before auth — it carries no JSON-RPC message to process and needs no credential to
    // refuse. (POST /mcp is authenticated below, alongside the other bearer routes.)
    if (path === "/mcp" && method === "GET") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ error: { message: "Use POST for the MCP endpoint.", type: "invalid_request_error", code: "method_not_allowed", param: null } }));
      lctx.status = 405;
      lctx.outcome = "method_not_allowed";
      lctx.admission = "n/a";
      return;
    }

    // ─── Self-service portal (UNauthenticated surface) ───
    // GET / and GET /portal serve the static page. POST /portal/redeem trades an invite code
    // for a fresh key — the code IS the credential, so no bearer token is required here.
    //
    // Per-IP in-app throttle (Fix #2 / HIGH-1): defence-in-depth behind any upstream WAF so the
    // public surface cannot be hammered (invite brute-force / page flooding) even if the WAF is
    // misconfigured or absent. Returns the uniform rate_limit_exceeded envelope with Retry-After.
    const throttlePublic = (): boolean => {
      const rl = checkRateWindow(`ip:${clientIp(req, cfg.trustedProxies)}`, cfg.redeemRpm, cfg.publicWindowMs);
      if (rl.ok) return true;
      lctx.status = 429;
      lctx.outcome = "rate_limited";
      lctx.errorClass = "rate_limit_exceeded";
      lctx.retryAfterS = rl.retryAfterSeconds;
      lctx.admission = "n/a";
      recordRateLimited("redeem");
      sendError(
        res,
        makeError("rate_limit_exceeded", {
          retryAfterSeconds: rl.retryAfterSeconds,
          message: `Too many requests from your IP. Retry after ${rl.retryAfterSeconds}s.`,
        })
      );
      return false;
    };

    // ─── OAuth 2.1 for remote MCP clients (INFER-518; UNauthenticated surface) ───
    // Metadata, dynamic registration, consent and token routes. Grants are bound to an
    // operator-minted ask/inference key via a one-time consent code; see oauth.ts.
    if (OAUTH_PUBLIC_PATHS.has(path)) {
      lctx.route = path;
      lctx.admission = "n/a";
      if (cfg.oauth.enabled === "on" && cfg.oauth.rpm > 0) {
        const rl = checkRateWindow(`oauth-ip:${clientIp(req, cfg.trustedProxies)}`, cfg.oauth.rpm, cfg.publicWindowMs);
        if (!rl.ok) {
          lctx.status = 429;
          lctx.outcome = "rate_limited";
          lctx.errorClass = "rate_limit_exceeded";
          lctx.retryAfterS = rl.retryAfterSeconds;
          sendError(res, makeError("rate_limit_exceeded", {
            retryAfterSeconds: rl.retryAfterSeconds,
            message: `Too many requests from your IP. Retry after ${rl.retryAfterSeconds}s.`,
          }));
          return;
        }
      }
      const outcome = await handleOAuthRequest(req, res, path, method, parsedUrl, cfg.oauth);
      if (outcome) {
        lctx.status = outcome.status;
        lctx.outcome = outcome.outcome;
        lctx.errorClass = outcome.errorClass;
        return;
      }
    }

    if ((path === "/portal" || path === "/") && method === "GET") {
      lctx.route = "/portal";
      if (!throttlePublic()) return;
      sendHtml(res, 200, portalHtml(await portalEmbeddingMediaReady(cfg)));
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/portal/model-evals.json" && method === "GET") {
      // Public, content-blind feed for the portal's "New model evaluations" section.
      lctx.route = "/portal/model-evals.json";
      lctx.admission = "n/a";
      if (!throttlePublic()) return;
      let payload: ReturnType<typeof modelEvalsPayload>;
      try {
        payload = modelEvalsPayload();
      } catch {
        payload = { generatedAt: new Date().toISOString(), count: 0, models: [] };
      }
      res.setHeader("cache-control", "public, max-age=300");
      sendJson(res, 200, payload);
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }
    if (path === "/portal/redeem" && method === "POST") {
      lctx.route = "/portal/redeem";
      lctx.admission = "n/a";
      if (!throttlePublic()) return;
      const raw = await readBody(req);
      let code: string | null = null;
      try {
        const b = JSON.parse(raw) as { code?: unknown };
        if (typeof b.code === "string" && b.code.trim() !== "") code = b.code.trim();
      } catch {
        // fall through to the bad-request envelope below
      }
      if (code === null) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", { param: "code", message: "A non-empty invite 'code' is required." })
        );
        return;
      }
      try {
        const minted = redeemInvite(code, cfg.keyDefaults);
        // no-store: the response body carries the plaintext key ONCE — keep it out of caches.
        res.setHeader("cache-control", "no-store");
        sendJson(res, 200, {
          key: minted.plaintextKey,
          alias: minted.record.alias,
          model: minted.record.modelAllowList.length > 0 ? minted.record.modelAllowList[0] : null,
          models: minted.record.modelAllowList,
          creditLimit: minted.record.creditLimit,
        });
        lctx.status = 200;
        lctx.outcome = "ok";
        lctx.principal = minted.record.alias;
      } catch (err) {
        // Uniform 409 for both unknown and already-used codes — never an enumeration oracle.
        // Dedicated invite_invalid code with the canonical uniform message (Fix #6): we do NOT
        // pass err.message through, so the body is identical regardless of which case it was.
        if (err instanceof InviteInvalidError) {
          lctx.status = 409;
          lctx.outcome = "invite_invalid";
          lctx.errorClass = "invite_invalid";
          res.setHeader("cache-control", "no-store");
          sendError(res, makeError("invite_invalid", { param: "code" }));
          return;
        }
        throw err;
      }
      return;
    }

    // GET /portal/stats — PUBLIC, UNAUTHENTICATED, content-blind grand aggregate that powers the
    // "served so far" card on the portal page. It exposes ONLY fleet-wide totals (total tokens,
    // total requests, since-date) summed from the DURABLE request_log — so the figure survives
    // restarts (unlike the in-memory Prometheus counters). It NEVER exposes per-user, per-key,
    // per-alias, per-model, or any content dimension. This is deliberately NOT /metrics (which is
    // authed and richer): the public surface gets nothing beyond grand totals. Cache-friendly.
    if (path === "/portal/stats" && method === "GET") {
      lctx.route = "/portal/stats";
      lctx.admission = "n/a";
      if (!throttlePublic()) return;
      let totals: { totalTokens: number; totalRequests: number; since: number | null };
      try {
        // cachedRequestLogTotals() avoids a full-table scan on every public hit by memoizing
        // the result for STATS_TTL_MS (30 s). The TTL matches the Cache-Control max-age so
        // cooperating clients and the origin cache agree on the freshness window.
        totals = cachedRequestLogTotals();
      } catch (err) {
        // On DB failure: log server-side, return 503 with no-store so the zeroed body is not
        // cached by intermediaries and the portal JS hides the stats card on non-OK responses.
        console.error("[gateway] /portal/stats db error:", err);
        res.setHeader("cache-control", "no-store");
        sendJson(res, 503, { error: { code: "stats_unavailable", message: "Stats temporarily unavailable." } });
        lctx.status = 503;
        lctx.outcome = "error";
        return;
      }
      // Small client/CDN cache so the public card can refresh without hammering SQLite.
      res.setHeader("cache-control", "public, max-age=30");
      sendJson(res, 200, {
        total_tokens: totals.totalTokens,
        total_requests: totals.totalRequests,
        since: totals.since,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }

    // ─── Feedback (unauthenticated, but accepts an optional bearer key for alias capture) ───
    // POST /portal/feedback accepts plain text from any user — authenticated or not. Its purpose
    // is to let even a stuck user (e.g. cannot redeem yet) report a problem. When a valid bearer
    // key IS present the sender's alias is captured; otherwise alias is null.
    //
    // The feedback TEXT is user-submitted content the user chose to send — storing it verbatim
    // is correct and intentional. It is written to a private JSONL file, never to metrics labels
    // or the content-blind request_log.
    if (path === "/portal/feedback" && method === "POST") {
      lctx.route = "/portal/feedback";
      lctx.admission = "n/a";

      // Per-IP throttle: distinct from the redeem throttle (uses its own bucket prefix so it
      // does not share the public window with GET /portal / POST /portal/redeem).
      const feedbackRl = checkRateWindow(
        `fb:${clientIp(req, cfg.trustedProxies)}`,
        cfg.feedbackRpm,
        cfg.publicWindowMs
      );
      if (!feedbackRl.ok) {
        lctx.status = 429;
        lctx.outcome = "rate_limited";
        lctx.errorClass = "rate_limit_exceeded";
        lctx.retryAfterS = feedbackRl.retryAfterSeconds;
        recordRateLimited("feedback");
        sendError(
          res,
          makeError("rate_limit_exceeded", {
            retryAfterSeconds: feedbackRl.retryAfterSeconds,
            message: `Too many feedback submissions from your IP. Retry after ${feedbackRl.retryAfterSeconds}s.`,
          })
        );
        return;
      }

      // Optional auth: capture alias if a valid key is present, but do NOT reject on bad/absent key.
      // (A monitor key never reaches here — the early monitor gate 403s it before route dispatch.)
      const senderAlias = principal?.alias ?? null;

      // Parse body — size-capped to 16 KB to block body-stuffing.
      let raw: string;
      try {
        raw = await readBody(req, 16 * 1024);
      } catch (err) {
        // Codex finding 2: an over-cap body is a 413 payload_too_large, not a generic 400.
        const tooLarge = err instanceof BodyTooLargeError;
        lctx.status = tooLarge ? 413 : 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = tooLarge ? "payload_too_large" : "invalid_request_error";
        sendError(res, makeError(tooLarge ? "payload_too_large" : "invalid_request_error"));
        return;
      }

      let feedbackText: string | null = null;
      let feedbackPage: string | null = null;
      try {
        const b = JSON.parse(raw) as { text?: unknown; page?: unknown };
        if (typeof b.text === "string") feedbackText = b.text;
        if (typeof b.page === "string") feedbackPage = b.page;
      } catch {
        // Malformed JSON — fall through to the validation error below.
      }

      // Validate: non-empty, non-whitespace, max 4000 chars.
      // Both checks operate on the trimmed value for consistent semantics: leading/trailing
      // whitespace is not meaningful feedback content and should not cause an over-length error.
      const feedbackTextTrimmed = feedbackText === null ? "" : feedbackText.trim();
      if (feedbackTextTrimmed === "") {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "text",
            message: "A non-empty 'text' string is required.",
          })
        );
        return;
      }
      if (feedbackTextTrimmed.length > 4000) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "text",
            message: "Feedback text must be 4000 characters or fewer.",
          })
        );
        return;
      }
      // Store the trimmed text so callers don't need to worry about whitespace in the JSONL.
      feedbackText = feedbackTextTrimmed;

      const ua = req.headers["user-agent"];
      const userAgent = Array.isArray(ua) ? (ua[0] ?? null) : (ua ?? null);

      // Best-effort write — a storage failure is logged server-side but never surfaces as a
      // client error (the user already wrote their message; we don't want to punish a disk issue).
      recordFeedback({
        text: feedbackText,
        alias: senderAlias,
        userAgent,
        page: feedbackPage,
      });

      sendJson(res, 200, { ok: true });
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }

    // ─── Voice client (INFER-610) and host overview (INFER-601) pages ───
    // UNauthenticated static HTML without data; each page's own requests are authenticated.
    if ((path === "/voice" || path === "/host") && method === "GET") {
      lctx.route = path;
      if (!throttlePublic()) return;
      sendPinnedHtml(res, path === "/voice" ? "voice.html" : "host.html");
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // ─── hs CLI download (UNauthenticated — friends install this before they have a key) ───
    // GET /hs and GET /client/hs.mjs both serve client/hs.mjs as text/javascript.
    // Only these two paths are exposed; no other repo files are served from here.
    if ((path === "/hs" || path === "/client/hs.mjs") && method === "GET") {
      lctx.route = "/hs";
      if (!throttlePublic()) return;
      sendJs(res, 200, hsMjs());
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // All authenticated routes go through the main handler body below. `principal` was resolved
    // up front; reject here when a protected route is reached with no/invalid credentials.
    if (!principal) {
      lctx.status = 401;
      lctx.outcome = "auth_failed";
      lctx.errorClass = "invalid_api_key";
      // INFER-518 / RFC 9728: tell MCP clients where to discover the authorization server.
      if (path === "/mcp" && cfg.oauth.enabled === "on") {
        res.setHeader(
          "www-authenticate",
          `Bearer resource_metadata="${protectedResourceMetadataUrl(cfg.oauth)}"`
        );
      }
      sendError(res, makeError("invalid_api_key"));
      return;
    }
    authenticatedRouteReached = true;

    lctx.principal = principal.alias;
    lctx.tier = principal.tier;
    // keyHash is stored only in the owner-queryable request_log (never in the access log / metrics).
    lctx.keyHash = principal.keyHash;
    traceHandle = beginGatewayTrace(req.headers, cfg.tracing, {
      taskType: gatewayTraceTaskType(path),
      lane: "default",
      retryOrdinal: 0,
    });
    if (traceHandle.responseTraceparent) res.setHeader("traceparent", traceHandle.responseTraceparent);
    if (traceHandle.responseTracestate) res.setHeader("tracestate", traceHandle.responseTracestate);

    await traceHandle.run(async () => {

    // INFER-562: the krutrok render-job lane (see render-jobs.ts). Only `render` keys and admin keys;
    // every other scope is refused here. Content-blind: nothing from the spec, patch, log or
    // result enters any log.
    if (path === "/v1/render/jobs" || path.startsWith("/v1/render/")) {
      await handleRenderRoute(req, res, method, path, principal, cfg.renderJobs, lctx);
      return;
    }

    // W5: authenticated Hugin proposal admission only. This surface persists a
    // zero-mutation armed-canary record; it cannot apply, re-arm, widen, list,
    // route, load, unload, download, restart, or alter configuration.
    if (path === "/v1/roster-proposals" && method === "POST") {
      if (
        principal.logicalAlias !== ROSTER_PROPOSAL_PRINCIPAL
        || principal.tier !== "owner"
        || principal.keyHash === null
      ) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "Roster proposal admission requires the authenticated Hugin service principal.",
          }),
        );
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req)) as unknown;
      } catch {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: null,
            message: "Roster proposal body must be valid JSON.",
          }),
        );
        return;
      }
      try {
        const result = await admitRosterProposal(body, principal.logicalAlias, {
          credentialBindingDigest: `sha256:${principal.keyHash}`,
          dependencies: rosterAdmissionDependencies,
        });
        if (result.kind === "conflict") {
          lctx.status = 409;
          lctx.outcome = "conflict";
          lctx.errorClass = "idempotency_conflict";
          sendError(
            res,
            makeError("invalid_request_error", {
              param: "idempotency_key",
              message: "Roster proposal identity is already bound to different content.",
            }),
          );
          return;
        }
        const status = result.kind === "armed"
          ? 201
          : result.kind === "rejected"
            ? 422
            : 200;
        sendJson(res, status, result.record);
        lctx.status = status;
        lctx.outcome = result.record.state;
        lctx.admission = result.record.state;
        return;
      } catch (err) {
        if (err instanceof RosterProposalContractError) {
          lctx.status = 400;
          lctx.outcome = "bad_request";
          lctx.errorClass = "invalid_request_error";
          sendError(
            res,
            makeError("invalid_request_error", {
              param: null,
              message: err.message,
            }),
          );
          return;
        }
        throw err;
      }
    }
    if (path.startsWith("/v1/roster-proposals/") && method === "GET") {
      lctx.route = "/v1/roster-proposals/:proposalId";
      const proposalId = decodePathSegmentOrSend(
        path.slice("/v1/roster-proposals/".length),
        res,
        lctx,
      );
      if (proposalId === null) return;
      const record = getRosterProposalForPrincipal(
        principal.logicalAlias,
        proposalId,
      );
      if (!record) {
        lctx.status = 404;
        lctx.outcome = "not_found";
        lctx.errorClass = "not_found";
        sendError(
          res,
          makeError("not_found", {
            message: "No roster proposal exists for this authenticated principal.",
          }),
        );
        return;
      }
      sendJson(res, 200, record);
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // Authenticated, content-blind LearningTaskContract negotiation. The response shape is the
    // accepted Grimnir v1 schema exactly; feature count is the closed four-item array, advertised_at
    // is the observation clock, and advertisement_id binds this process/configuration epoch.
    if (path === LEARNING_TASK_PREFLIGHT_ENDPOINT && method === "GET") {
      res.setHeader("cache-control", `private, max-age=${LEARNING_TASK_PREFLIGHT_TTL_MS / 1_000}`);
      sendJson(res, 200, learningTaskCapabilityEpoch.advertise());
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // #74: content-blind, no-I/O preflight — an orchestrator can ask which lane a task TYPE will
    // get (frontier-only vs local-advisory) before spending a `/delegate` round trip, and never
    // waits on a local review result for a task type that always escalates. Always includes both
    // known review lanes (code-review, review-bounded); an explicit `?taskType=` is echoed too
    // (falls back to the generic "no local-eligible lane" reason for anything unrecognized).
    if (path === REVIEW_LANE_CAPABILITY_ENDPOINT && method === "GET") {
      // #80: resolve the caller's `?taskType=` the way ingress will (trim only) and key the
      // response by that, so `?taskType=review-bounded%20` is not mislabelled "no local-eligible
      // lane" — and so a case variant, which really is a different bucket downstream, is not
      // advertised as a lane it will not get.
      const requestedTaskType = ingressTaskType(parsedUrl.searchParams.get("taskType") ?? "");
      const lanes: Record<string, ReturnType<typeof reviewLaneCapability>> = {};
      for (const t of REVIEW_LANE_KNOWN_TASK_TYPES) lanes[t] = reviewLaneCapability(t, cfg.delegatePolicy.promotedAdvisoryTaskTypes);
      if (requestedTaskType && !(requestedTaskType in lanes)) {
        lanes[requestedTaskType] = reviewLaneCapability(requestedTaskType, cfg.delegatePolicy.promotedAdvisoryTaskTypes);
      }
      res.setHeader("cache-control", "private, max-age=60");
      sendJson(res, 200, {
        endpoint: REVIEW_LANE_CAPABILITY_ENDPOINT,
        contract_version: REVIEW_BOUNDED_CONTRACT_VERSION,
        generated_at: new Date().toISOString(),
        reviewerUsefulnessRecording: reviewerUsefulnessRecordingCapabilityForPrincipal(
          reviewerUsefulnessPrincipal(principal)
        ),
        lanes,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    const requireAdmin = (): boolean => {
      if (!principal.isAdmin) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        // This is a ROUTE-permission failure (the key may not use this admin endpoint), NOT a
        // model-allow-list violation. Labelling it `model_not_allowed` mislabelled the metrics +
        // request_log (an internal service polling /ledger with a non-admin key surfaced as
        // hundreds of phantom model-allow-list rejections). `route_not_allowed` is the honest class.
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "This endpoint requires an owner/admin key.",
          })
        );
        return false;
      }
      return true;
    };

    // Routes a `maintenance` key may also use; its closed allow-list has already been enforced.
    const requireMaintenance = (): boolean => principal.scope === "maintenance" || requireAdmin();

    // ─── Owner-only, content-blind task exposure lookup (#257) ───
    // A real minted owner-admin key is required. Agent scope deliberately retains owner-content
    // learning without receiving this privacy-sensitive operator oracle. Legacy static/implicit
    // admins have no per-principal identity and are also excluded. SELECT-only.
    if (path === "/admin/task-exposures/lookup" && method === "POST") {
      lctx.admission = "n/a";
      if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            message: "This endpoint requires a minted owner-admin key.",
          })
        );
        return;
      }
      const body = await readBoundedJsonBody(req, 32 * 1024);
      if (!body.ok) {
        sendBoundedJsonBodyError(body, res, lctx);
        return;
      }
      const parsed = parseTaskExposureLookupRequest(body.value);
      if (!parsed.ok) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", { param: parsed.param, message: parsed.message })
        );
        return;
      }
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, lookupTaskExposures(parsed.value));
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }

    // ─── External-surface exposure-receipt intake (#10) ───
    // Authenticated, content-blind producer-receipt path for Codex App/Codex CLI/Pi exposure
    // observations — gille's half of the pair with Magnus-Gille/hugin#237. Same boundary as
    // /admin/task-exposures/lookup: a real minted owner-admin key is required (every external producer/
    // subscription is provisioned its own minted key); legacy static admins have no
    // per-principal identity to bind a subscription alias to and are denied. The authenticated
    // principal's OWN alias — never a body-supplied claim — becomes the receipt's subscription
    // alias, so a receipt can never impersonate a different subscription.
    if (path === "/admin/exposure-receipts" && method === "POST") {
      lctx.admission = "n/a";
      if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(res, makeError("route_not_allowed", { message: "This endpoint requires a minted owner-admin key." }));
        return;
      }
      const body = await readBoundedJsonBody(req, 16 * 1024);
      if (!body.ok) {
        sendBoundedJsonBodyError(body, res, lctx);
        return;
      }
      const result = ingestExposureReceipt(body.value, principal.alias);
      res.setHeader("cache-control", "no-store");
      if (result.status === "rejected") {
        sendJson(res, 400, result);
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = `exposure_receipt_${result.reason}`;
        return;
      }
      sendJson(res, 200, result);
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }

    // ─── External-surface producer heartbeat (#10) ───
    // Lightweight liveness signal with nothing to expose (an idle Codex App/Codex CLI/Pi
    // session) — same authenticated-owner-key boundary as the receipt endpoint above. A missing
    // or stale heartbeat for a REGISTERED surface prevents an "unseen"-covered claim anywhere in
    // /admin/task-exposures/lookup (see task-exposure.ts's externalProducerSurfaceHeartbeats).
    if (path === "/admin/exposure-receipts/heartbeat" && method === "POST") {
      lctx.admission = "n/a";
      if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(res, makeError("route_not_allowed", { message: "This endpoint requires a minted owner-admin key." }));
        return;
      }
      const body = await readBoundedJsonBody(req, 4 * 1024);
      if (!body.ok) {
        sendBoundedJsonBodyError(body, res, lctx);
        return;
      }
      const surfaceParsed = exposureReceiptSurfaceSchema.safeParse(
        body.value !== null && typeof body.value === "object"
          ? (body.value as Record<string, unknown>)["surface"]
          : undefined
      );
      if (!surfaceParsed.success) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "surface",
            message: "surface must be one of codex_app, codex_cli, pi.",
          })
        );
        return;
      }
      recordExternalProducerHeartbeat({ surface: surfaceParsed.data, principalAlias: principal.alias });
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, { status: "ok", surface: surfaceParsed.data, subscriptionAlias: principal.alias });
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }

    // ─── Hugin experiment-outcome import (#8) ───
    // Owner/admin authenticated service path, same idiom as the rest of the /admin surface
    // (requireAdmin() — no new auth scheme). This bridges a completed Hugin champion/challenger
    // experiment into the capability ledger as durable, content-addressed evidence; it never
    // touches routing (see experiment-import.ts's module doc). A structurally malformed bundle is
    // a 400; a structurally valid but business-inadmissible ARM is a 200 with that arm's specific
    // rejection reason — one bad arm must not block the rest of the same bundle from being admitted.
    if (path === "/admin/experiments/import" && method === "POST") {
      lctx.admission = "n/a";
      if (!requireAdmin()) return;
      const body = await readBoundedJsonBody(req, 1 * 1024 * 1024);
      if (!body.ok) {
        sendBoundedJsonBodyError(body, res, lctx);
        return;
      }
      const parsed = parseHuginExperimentOutcomeBundle(body.value);
      if (!parsed.ok) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", { param: parsed.param, message: parsed.message })
        );
        return;
      }
      const result = importHuginExperimentOutcome(parsed.value);
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, result);
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }

    // ─── Reviewed routing-table reload (#7) ───
    // The atomic-reload seam the reviewed lifecycle depends on: scripts/routing-lifecycle-cli.ts's
    // `adopt` writes docs/m5-routing.json on disk, then calls THIS endpoint so the LIVE gateway
    // process picks it up WITHOUT a restart (AC: "gateway adoption does not depend on an
    // undocumented manual restart"). Same requireAdmin() idiom as the rest of /admin — no new auth
    // scheme. Never writes the file itself; it only re-parses whatever is currently on disk, so a
    // malformed write is reported as a 500 (and the caller rolls back) rather than crashing the
    // gateway's already-loaded table.
    if (path === "/admin/routing-table/reload" && method === "POST") {
      lctx.admission = "n/a";
      if (!requireAdmin()) return;
      resetRoutingTable();
      try {
        const reloaded = loadRoutingTable();
        sendJson(res, 200, {
          reloaded: true,
          routableTaskTypes: Object.keys(reloaded.routing).length,
          escalateToFrontier: reloaded.escalateToFrontier.length,
        });
        lctx.status = 200;
        lctx.outcome = "ok";
      } catch (err) {
        // A corrupt/missing table on disk must not crash the process — surface it as a failed
        // reload so the caller (adoptRoutingTable) rolls back to the last-known-good snapshot.
        sendError(
          res,
          makeError("internal_error", {
            message: `routing-table reload failed: ${err instanceof Error ? err.message : String(err)}`,
          })
        );
        lctx.status = 500;
        lctx.outcome = "error";
        lctx.errorClass = "internal_error";
      }
      return;
    }

    // ─── MCP transport (Streamable HTTP, JSON-RPC) ───
    // Authenticated above (principal resolved). The `ask` tool runs completions through the
    // SAME metered path (credit reserve → quota → admission → reconcile) and the SAME model
    // allow-list as /v1/chat/completions, via the shared runChatCompletion helper.
    if (path === "/mcp" && method === "POST") {
      const raw = await readBody(req);
      suppressRequestTelemetry =
        isAdoptionEvidenceToolCall(raw) &&
        principal.tier === "owner" &&
        principal.keyHash !== null &&
        (principal.scope === "agent" || principal.scope === "admin");
      if (suppressRequestTelemetry) logThis = false;
      const mcpResult = await handleMcpPost(raw, res, {
        principal,
        cfg,
        controller,
        gatewayRequestId: `opaque:${lctx.requestId}`,
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
        client: extractOwnerClientLabel(req.headers, principal.tier),
        learningTaskCapabilityEpoch,
        hostMemoryAdmission: hostMemoryDeps,
        ...(askJobStore === undefined ? {} : { askJobs: askJobStore }),
        clientFeatures: parseClientFeatures(req.headers["x-m5-client-features"]),
        ...(requestContentCapture === "suppressed" ? { contentCapture: requestContentCapture } : {}),
        inflight: MCP_KEY_INFLIGHT,
      });
      traceOutcomeOverride = mcpResult.trace?.traceOutcome ?? null;
      traceErrorClassOverride = mcpResult.trace?.traceErrorClass ?? null;
      lctx.status = res.statusCode > 0 ? res.statusCode : 200;
      lctx.outcome = lctx.status < 400 ? "ok" : "error";
      lctx.admission = "n/a";
      return;
    }

    // ─── Inference surface (through the spine) ───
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
        return;
      }
      // Guest access to a decision model requires an explicit grant. Ordinary open guest keys
      // must not gain a new model merely because the operator stages it in the roster.
      if (!systemOneGranted(principal, parsed.model)) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "model_not_allowed";
        lctx.admission = "n/a";
        sendError(res, makeError("model_not_allowed", { param: "model" }));
        return;
      }
      lctx.model = cfg.systemOneModels.includes(parsed.model) ? parsed.model : "unknown";
      if (!cfg.systemOneModels.includes(parsed.model)) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "model_not_found";
        sendError(res, makeError("model_not_found")); return;
      }
      // Clef uses one shared prompt; other decision models may use one prompt per question.
      // Reserve full context(s); reconcile exact successful usage after the call.
      const estimatedTokens = systemOneTokenReservation(parsed);
      if ((principal.limits.tpm > 0 && estimatedTokens > principal.limits.tpm) ||
          (principal.limits.dailyTokenBudget > 0 && estimatedTokens > principal.limits.dailyTokenBudget)) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "request_exceeds_quota";
        lctx.admission = "n/a"; sendError(res, makeError("request_exceeds_quota")); return;
      }
      const failureBackoff = modelFailureBackoffFor(controller, principal, cfg.systemOneModels);
      const backoff = failureBackoff?.observe(parsed.model);
      if (backoff) {
        lctx.status = 503; lctx.outcome = "model_temporarily_unavailable";
        lctx.errorClass = "model_temporarily_unavailable"; lctx.admission = "n/a";
        sendError(res, makeError("model_temporarily_unavailable", { retryAfterSeconds: backoff.retry_after_seconds,
          backoff: { scope: "key_model", retry_after_seconds: backoff.retry_after_seconds, unavailable_until: backoff.unavailable_until } }));
        return;
      }
      const laneController = evalCpuSocketPath(cfg.evalCpuModels ?? [], parsed.model) !== null
        ? evalLaneController(controller, cfg) : residentLaneFor(controller, cfg, parsed.model) ?? controller;
      await admitAndMeterLogged(res, laneController, principal, parsed.model, estimatedTokens, lctx,
        () => handleSystemOneProxy(parsed, res, cfg, lctx, hostMemoryDeps), "systemone", undefined,
        extractOwnerClientLabel(req.headers, principal.tier));
      if (lctx.outcome === "upstream_unavailable") failureBackoff?.recordFailure(parsed.model, "upstream_unavailable");
      else if (lctx.outcome === "upstream_timeout") failureBackoff?.recordFailure(parsed.model, "upstream_timeout");
      else if (lctx.outcome === "ok") failureBackoff?.recordSuccess(parsed.model);
      return;
    }
    if (path === "/v1/embeddings" && method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      // Reject ungranted callers before accepting inline media. An unfinished upload must
      // not hold the single CPU embedding slot; take it after the bounded body arrives.
      if (!embeddingGranted(principal, EMBEDDING_MODEL_ID)) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "model_not_allowed";
        lctx.admission = "n/a";
        sendError(res, makeError("model_not_allowed", { param: "model" }));
        return;
      }
      let rawEmbeddingBody: string;
      try {
        rawEmbeddingBody = await readBody(req, cfg.embeddingMediaEnabled ? 8 * 1024 * 1024 : 32 * 1024);
      } catch (err) {
        if (!(err instanceof BodyTooLargeError)) throw err;
        lctx.status = 413;
        lctx.outcome = "bad_request";
        lctx.errorClass = "payload_too_large";
        sendError(res, makeError("payload_too_large"));
        return;
      }
      if (embeddingInFlight.has(controller)) {
        lctx.status = 503;
        lctx.outcome = "busy";
        lctx.errorClass = "server_busy";
        lctx.retryAfterS = cfg.busyRetryAfterSeconds;
        lctx.admission = "busy";
        controller.recordRejection("lane_busy");
        sendError(res, makeError("server_busy", { retryAfterSeconds: cfg.busyRetryAfterSeconds, busyReason: "lane_busy" }));
        return;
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
          return;
        }
        if (!cfg.embeddingModels.includes(parsed.model) || cfg.embeddingBaseUrl === "") {
          lctx.status = 400;
          lctx.outcome = "bad_request";
          lctx.errorClass = "model_not_found";
          lctx.admission = "n/a";
          sendError(res, makeError("model_not_found", { param: "model" }));
          return;
        }
        lctx.model = cfg.embeddingModels.includes(parsed.model) ? parsed.model : "unknown";
        await admitAndMeterLogged(res, controller, principal, parsed.model,
          embeddingTokenReservation(parsed), lctx,
          () => handleEmbeddingProxy(parsed, res, cfg, lctx), "embedding", undefined,
          extractOwnerClientLabel(req.headers, principal.tier));
      } finally {
        embeddingInFlight.delete(controller);
      }
      return;
    }
    const promptUtility = method === "POST" ? matchPromptUtilityRoute(path) : null;
    if (promptUtility !== null) {
      // INFER-627: exact prompt-token counting (apply-template / tokenize) on the model's own server.
      lctx.route = `/v1/models/:model/${promptUtility.kind}`;
      lctx.admission = "n/a";
      const utilityModel = decodePathSegmentOrSend(promptUtility.rawModel, res, lctx);
      if (utilityModel === null) return;
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err instanceof SyntaxError) {
          lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
          sendError(res, makeError("invalid_request_error", { message: "The request body must be JSON." }));
          return;
        }
        throw err;
      }
      const clientGone = new AbortController();
      res.on("close", () => { if (!res.writableEnded) clientGone.abort(); });
      const outcome = await runPromptUtility(promptUtility.kind, utilityModel, body, {
        cfg, principal, controller, hostMemoryAdmission: hostMemoryDeps, inflight: MCP_KEY_INFLIGHT, clientClosed: clientGone.signal,
        client: extractOwnerClientLabel(req.headers, principal.tier),
      });
      if (outcome.ok) {
        lctx.model = canonicalizeModelTrusted(utilityModel, principal.modelAllowList);
        lctx.status = 200; lctx.outcome = "ok";
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "private, no-store" });
        res.end(JSON.stringify(outcome.body));
        return;
      }
      lctx.errorClass = outcome.code;
      if (outcome.code === "client_closed") {
        lctx.status = 499; lctx.outcome = "client_closed";
        if (!res.writableEnded) res.end();
        return;
      }
      if (outcome.retryAfterSeconds !== undefined) lctx.retryAfterS = outcome.retryAfterSeconds;
      // A quota refusal carries the gateway's shared 429 detail (reason, scope, X-RateLimit-*).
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
      return;
    }
    if (path === "/v1/chat/completions" && method === "POST") {
      const raw = await readBody(req);
      const parsed = parseChatBody(raw);
      if (parsed.model === null && principal.modelAllowList.length === 0 &&
        cfg.backend === "llamaswap" && parsed.node !== "orin") {
        // INFER-574: a grant-only model is never picked for a request that names no model.
        let chatModel: string | undefined | null = await currentModel(undefined, autoExcludedModels(cfg));
        if (chatModel === null) {
          try {
            chatModel = (await listModels()).find((candidate) =>
              !isSystemOneDecisionModel(candidate.key, autoExcludedModels(cfg)) &&
              !LOOM_MODEL_IDS.has(candidate.key) && !isEmbeddingModel(candidate.key))?.key;
          } catch {
            chatModel = null;
          }
        }
        if (chatModel === undefined || chatModel === null) {
          lctx.status = 503; lctx.outcome = "upstream_unavailable"; lctx.errorClass = "upstream_unavailable";
          sendError(res, makeError("upstream_unavailable"));
          return;
        }
        parsed.model = chatModel;
        parsed.obj["model"] = chatModel;
      }
      if (parsed.model !== null && isSystemOneDecisionModel(parsed.model, cfg.systemOneModels)) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", {
          param: "model", message: "Decision models use POST /v1/systemone.",
        }));
        return;
      }
      if (parsed.model !== null && isEmbeddingModel(parsed.model)) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", {
          param: "model", message: "Embedding models use POST /v1/embeddings.",
        }));
        return;
      }
      if (parsed.node !== undefined && !isComputeNodeId(parsed.node)) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { param: "node", message: "'node' must be 'm5' or 'orin'." }));
        return;
      }
      if (parsed.node === "orin" && (!orinEnabled(cfg) || parsed.model !== cfg.orin.model)) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { param: "node", message: "Orin is unavailable or only permits its configured small model." }));
        return;
      }
      lctx.node = parsed.node ?? "m5";
      // C3: never put the raw, user-controlled `model` string into the access log / metrics.
      // Canonicalize against trusted server state — the key's allow-list, then (for empty-allow-list
      // owner/admin keys) the cached resident catalogue. A known id is preserved; an unrecognised
      // value becomes "unknown" (NOT the raw string). The catalogue lookup is a short-TTL cache, so
      // this is near-zero cost on warm traffic. The spine overwrites this with the served model on
      // a successful completion.
      lctx.model = canonicalizeModelTrusted(parsed.model, principal.modelAllowList);
      // #8: clamp the OpenAI `n` parameter to a single completion BEFORE reserving credits and
      // proxying upstream. n>1 is GPU amplification + credit under-reservation (the estimate
      // assumes one completion), so we force n=1 rather than honour a guest-supplied fan-out.
      if (parsed.obj["n"] !== undefined && parsed.obj["n"] !== 1) {
        parsed.obj["n"] = 1;
      }
      // INFER-608: llama.cpp still renders tools for tool_choice "none", so call markup leaks into
      // content; remove them so the template never sees them.
      stripToolsForToolChoiceNone(parsed.obj);
      // A non-positive max_tokens (0 / negative) would collapse the quota reservation — reject
      // it outright rather than silently clamp it to the cap.
      if (parsed.requestedMax !== null && parsed.requestedMax <= 0) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "max_tokens",
            message: "max_tokens must be a positive integer.",
          })
        );
        return;
      }
      // Floor at 1, ceiling at the per-request cap (owner-tier explicit requests: ownerMaxTokens).
      const effectiveMax = clampMaxTokensForModel(cfg, parsed.model, parsed.requestedMax, maxTokensTier(principal));
      // INFER-548: one prompt estimate (image parts at a fixed budget) for both the admission
      // reservation and the no-usage-frame billing fallback in handleChatProxy.
      const promptEstimate = estimateChatPromptTokens(raw, parsed.obj);
      const est = promptEstimate + reservationMaxTokens(cfg, parsed.model, effectiveMax, maxTokensTier(principal));
      // Backoff is keyed by authenticated caller and known model, never global.
      const failureBackoff = lctx.node === "m5" && parsed.model !== null &&
        (principal.modelAllowList.length === 0 || principal.modelAllowList.includes(parsed.model))
        ? modelFailureBackoffFor(controller, principal) : undefined;
      const backoff = failureBackoff?.observe(parsed.model);
      if (backoff !== null && backoff !== undefined) {
        lctx.status = 503; lctx.outcome = "model_temporarily_unavailable";
        lctx.errorClass = "model_temporarily_unavailable"; lctx.admission = "n/a";
        sendError(res, makeError("model_temporarily_unavailable", {
          retryAfterSeconds: backoff.retry_after_seconds,
          backoff: { scope: "key_model", retry_after_seconds: backoff.retry_after_seconds, unavailable_until: backoff.unavailable_until },
        }));
        return;
      }
      // INFER-574: a grant-only model exists only for keys that name it; same answer as an
      // allow-list refusal, before any credit, quota or admission work.
      if (grantOnlyDenied(parsed.model, cfg.grantOnlyModels, principal.modelAllowList)) {
        lctx.status = 403; lctx.outcome = "forbidden"; lctx.errorClass = "model_not_allowed"; lctx.admission = "n/a";
        sendError(res, makeError("model_not_allowed", {
          param: "model",
          message: `Your API key is not permitted to use model '${parsed.model}'.`,
        }));
        return;
      }
      // After the cheaper refusals: compiling a JSON format is work.
      const enforcing = loomConstraintIds(cfg, parsed.model);
      const loomRefusal = prepareLoomRequest(parsed.model, parsed.obj, enforcing, enforcing);
      if (loomRefusal !== null) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", {
          param: loomRefusal.param, message: loomRefusal.message,
        }));
        return;
      }
      await admitAndMeterLogged(res, controller, principal, parsed.model, est, lctx, async () => {
        const result = await handleChatProxy(parsed, res, cfg, effectiveMax, lctx, principal, hostMemoryDeps, promptEstimate, requestContentCapture);
        traceOutcomeOverride = result.traceOutcome ?? null;
        traceErrorClassOverride = result.traceErrorClass ?? null;
        return result;
      }, "chat", undefined, extractOwnerClientLabel(req.headers, principal.tier));
      if (lctx.status === 502 && ["upstream_error", "upstream_unavailable"].includes(lctx.errorClass ?? "")) {
        failureBackoff?.recordFailure(parsed.model, "upstream_unavailable");
      } else if (lctx.status === 504 && lctx.errorClass === "upstream_timeout") {
        failureBackoff?.recordFailure(parsed.model, "upstream_timeout");
      } else if (lctx.status !== null && lctx.status >= 200 && lctx.status < 300 && lctx.outcome === "ok") {
        failureBackoff?.recordSuccess(parsed.model);
      }
      return;
    }
    if (path === "/v1/audio/transcriptions" && method === "POST") {
      // OpenAI Whisper-compatible speech-to-text. Authenticated above (principal resolved).
      // This route self-meters (credit gate → admission → post-hoc audio-seconds debit) rather
      // than going through admitAndMeterLogged, because the cost is an audio-seconds function of
      // the backend's reported duration, not a token estimate. It populates lctx directly so the
      // finally block records the content-blind request_log row + metrics.
      await handleAudioTranscription(req, res, cfg, controller, principal, lctx);
      return;
    }
    if (path === "/v1/audio/speech" && method === "POST") {
      await handleSpeech(req, res, cfg, controller, principal, lctx);
      return;
    }
    // ─── Image generation (text→image). Inert when HOMESERVER_IMAGE_URL is unset (→ 404). ───
    if (path === "/v1/images/generations" && method === "POST") {
      await handleImageGeneration(req, res, cfg, controller, principal, lctx);
      return;
    }
    {
      const jobMatch = /^\/v1\/images\/generations\/jobs\/([^/]+)$/.exec(path);
      if (jobMatch) {
        lctx.route = "/v1/images/generations/jobs/:id";
        const jobId = decodePathSegmentOrSend(jobMatch[1]!, res, lctx);
        if (jobId === null) return;
        if (method === "GET") {
          handleImageJobGet(res, principal, jobId, lctx);
          return;
        }
        if (method === "DELETE") {
          handleImageJobCancel(res, controller, principal, jobId, lctx);
          return;
        }
      }
    }
    if (path === "/delegate/jobs" || path.startsWith("/delegate/jobs/")) {
      await handleDelegateJobRoute(req, res, method, path, {
        cfg, controller, principal, lctx, hostMemoryDeps,
        capabilityEpoch: learningTaskCapabilityEpoch,
        jobs: delegateJobs,
      });
      return;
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
          })
        );
        return;
      }
      const raw = await readBody(req);
      const prepared = prepareDelegateRequest(raw, principal, cfg, learningTaskCapabilityEpoch, res, lctx);
      if (prepared === null) return;
      if (prepared.recovered !== null) {
        sendLearningTaskAdmissionRecovery(res, lctx, prepared.recovered);
        return;
      }
      const parsed = prepared;
      const effectiveMax = clampMaxTokensForModel(
        cfg,
        parsed.params.modelId,
        parsed.requestedMax
      );
      // /delegate keeps the ordinary ceiling for every tier: its escalation can reach a paid
      // frontier fallback, and its no-inference outcomes are billed at the requested allowance.
      const est = estimateTokens(raw, effectiveMax);
      await admitAndMeterLogged(res, controller, principal, null, est, lctx, () =>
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
        ),
        "chat",
        "delegate",
        extractOwnerClientLabel(req.headers, principal.tier),
      );
      return;
    }

    // ─── Read-only authenticated surface ───
    if (path === "/portal/me" && method === "GET") {
      // The dashboard's data source: the authenticated key reports its own limits + usage.
      // no-store: per-key usage data must not be cached by intermediaries (Fix #7).
      res.setHeader("cache-control", "no-store");
      const ownerAgent = isCodeLoopOwner(principal);
      let inferenceObservation: {
        source: "request_log";
        scope: "m5_global";
        status: "observed" | "none" | "disabled" | "unavailable";
        lastSuccessfulAt: string | null;
      } | undefined;
      if (ownerAgent) {
        const base = { source: "request_log" as const, scope: "m5_global" as const };
        if (cfg.requestLog === "off") {
          inferenceObservation = { ...base, status: "disabled", lastSuccessfulAt: null };
        } else {
          try {
            const lastSuccessfulAt = queryLatestSuccessfulM5InferenceAt(getDb());
            inferenceObservation = {
              ...base,
              status: lastSuccessfulAt === null ? "none" : "observed",
              lastSuccessfulAt,
            };
          } catch (error) {
            // A telemetry read must never break key discovery. Report the gap without exposing
            // database paths or treating a failed read as proof that no inference succeeded.
            console.warn("[portal/me] inference observation unavailable:", error instanceof Error ? error.name : "unknown");
            inferenceObservation = { ...base, status: "unavailable", lastSuccessfulAt: null };
          }
        }
      }
      // Embedding clients pin the gateway revision before each call, so an explicit embedding
      // grant also sees release metadata. Owner telemetry stays owner-agent only, and the
      // implicit owner grant (empty allow-list) does not count as explicit.
      const explicitEmbeddingGrant = principal.embeddingModelAllowList.includes(EMBEDDING_MODEL_ID) ||
        principal.modelAllowList.includes(EMBEDDING_MODEL_ID);
      sendJson(res, 200, {
        ...(ownerAgent || explicitEmbeddingGrant ? { gateway: gatewayRelease } : {}),
        ...(ownerAgent ? { inferenceObservation } : {}),
        // #487 preflight (only when the keyed exposure fingerprint key is provisioned): this gateway honours `X-Content-Capture: none` / `content_capture:"none"`
        // on /v1/chat/completions and the MCP ask/code_loop_start tools, and refuses it elsewhere.
        ...(isKeyedExposureFingerprintAvailable() ? { contentCaptureOptOut: CONTENT_CAPTURE_OPT_OUT_CONTRACT } : {}),
        alias: principal.alias,
        tier: principal.tier,
        scope: principal.scope,
        models: principal.modelAllowList,
        creditLimit: principal.creditLimit,
        creditsUsed: principal.creditsUsed,
        credits: describeCreditBalance(principal),
        quota: quotaScopeForPrincipal(principal) === "key" ? {
          scope: "key", snapshot: snapshotQuota(principal.alias, principal.limits),
          dailyResetsAt: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString(),
          advisory: true, includesReservations: true,
        } : { scope: "shared_static_tier", snapshot: null, advisory: true, includesReservations: true },
        systemOne: { models: cfg.systemOneModels.filter(model => systemOneGranted(principal, model)).map(systemOneModelContract),
          reservation: "full_context_per_prompt_unless_enforced_input_token_limit",
          renewal: "manual_operator_topup", automaticReset: false },
        rpm: principal.limits.rpm,
        tpm: principal.limits.tpm,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (/^\/v1\/api-keys\/[^/]+\/usage$/.test(path) && method === "GET") {
      handleApiKeyUsage(path, parsedUrl.searchParams, res, cfg, principal, lctx);
      return;
    }
    // INFER-344: effective content-capture preflight for the authenticated caller. Content-free;
    // derived from the same eligibility decision the runtime routes use (owner-log.ts).
    if (path === "/portal/capture-policy" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, describeCapturePolicy({
        ownerRequestLog: cfg.ownerRequestLog,
        requestLog: cfg.requestLog,
        accessLog: cfg.accessLog,
        principal,
        optOutAvailable: isKeyedExposureFingerprintAvailable(),
        embeddingGranted: embeddingGranted(principal, EMBEDDING_MODEL_ID),
        now: new Date(),
      }));
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/models" && method === "GET") {
      res.setHeader("Cache-Control", "private, no-store");
      const models = (await listModels()).filter((model) =>
        !isEmbeddingModel(model.key) && modelVisibleInDiscovery(model.key, cfg, principal));
      if (embeddingGranted(principal, EMBEDDING_MODEL_ID) && await embeddingSidecarReady(cfg)) {
        models.push({ key: EMBEDDING_MODEL_ID, type: "embedding", displayName: "EmbeddingGemma 2",
          loaded: true, loadedContext: 8192 });
      }
      sendJson(res, 200, { models });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/models/residency" && method === "GET") {
      if (!principal.isAdmin && !principal.isMonitor) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "Model residency requires an owner/admin or monitor key.",
          })
        );
        return;
      }
      const residency = await readModelResidency(
        principal.isAdmin,
        hostMemoryDeps.readMemory ?? readHostMemory,
        cfg.hostMemoryAdmission.mode,
        hostMemoryDeps.readOomKillCount ?? readOomKillCount,
        () => controller.gpuSnapshot(),
        {
          peakBytesByModel: cfg.hostMemoryAdmission.modelBudgetBytes,
          gttMinBytesByModel: cfg.hostMemoryAdmission.gpuModelGttMinBytes ?? new Map(),
          baselineBytes: cfg.hostMemoryAdmission.gpuUnattributedBaselineBytes,
          ...(cfg.hostMemoryAdmission.gpuServingPciAddress === undefined
            ? {}
            : { servingPciAddress: cfg.hostMemoryAdmission.gpuServingPciAddress }),
          readServingGttUsed: hostMemoryDeps.readServingGttUsed ?? ((address) => readPciDeviceGttUsed(address)),
        },
        (model) => controller.modelInFlight(model),
      );
      const status = residency.status === "unavailable" ? 503 : 200;
      sendJson(res, status, residency);
      lctx.status = status;
      lctx.outcome = residency.status === "unavailable" ? "unavailable" : "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/v1/models" && method === "GET") {
      res.setHeader("Cache-Control", "private, no-store");
      // OpenAI-compatible model list (so OpenAI SDKs / LiteLLM / IDE plugins that probe
      // /v1/models work). An empty allow-list includes ordinary models; decision models
      // require an explicit guest grant and an active endpoint setting.
      const all = (await listModels()).filter((model) => !isEmbeddingModel(model.key));
      const allow = principal.modelAllowList;
      const visible = all.filter((m) => {
        if (!isSystemOneDecisionModel(m.key, cfg.systemOneModels) && !isEmbeddingModel(m.key) &&
            allow.length > 0 && !allow.includes(m.key)) return false;
        return modelVisibleInDiscovery(m.key, cfg, principal);
      });
      const data: Array<Record<string, unknown>> = visible.map((m) => {
        // INFER-574: the roster procedure's root-owned attestation (file name, hashes, runtime
        // commit; never a path), so a caller can pin the exact build it runs against.
        // Published only for grant-only models (seen only by keys granted them); other models keep
        // publishing no release metadata to guests.
        const attestation = (cfg.grantOnlyModels ?? []).includes(m.key)
          ? readAttestation(cfg.modelAttestationDir ?? "", m.key, Date.now,
            (dir, file) => readRootOwnedFile(dir, file, cfg.modelAttestationOwnerUid ?? 0)) : null;
        return {
          id: m.key, object: "model", created: 0,
          owned_by: cfg.systemOneModels.includes(m.key) ? "home-gateway-systemone" :
            isEmbeddingModel(m.key) ? "home-gateway-embedding" : "home-gateway",
          ...(attestation === null ? {} : { attestation }),
        };
      });
      // INFER-597: CPU eval-lane models are not in llama-swap's roster. List each one only to a key
      // granted it, with its root-owned attestation (file name, hashes, runtime commit; no path).
      for (const evalModel of cfg.evalCpuModels ?? []) {
        // Requests for this id go to the sidecar, so its entry replaces any same-id roster entry.
        const existing = data.findIndex((entry) => entry["id"] === evalModel.id);
        if (existing >= 0) data.splice(existing, 1);
        if (!modelVisibleInDiscovery(evalModel.id, cfg, principal)) continue;
        const attestation = readAttestation(cfg.modelAttestationDir ?? "", evalModel.id, Date.now,
          (dir, file) => readRootOwnedFile(dir, file, cfg.modelAttestationOwnerUid ?? 0));
        data.push({ id: evalModel.id, object: "model", created: 0, owned_by: "home-gateway-systemone",
          lane: "eval-cpu", ...(attestation === null ? {} : { attestation }) });
      }
      const embeddingModalities = embeddingGranted(principal, EMBEDDING_MODEL_ID)
        ? await embeddingSidecarInputModalities(cfg) : null;
      if (embeddingModalities !== null) {
        const activeModalities = cfg.embeddingMediaEnabled &&
          ["image", "audio", "video"].every((item) => embeddingModalities.includes(item))
          ? ["text", "image", "audio", "video"] : ["text"];
        const embeddingEntry = { id: EMBEDDING_MODEL_ID, object: "model", created: 0,
          owned_by: "home-gateway-embedding",
          architecture: { input_modalities: activeModalities, output_modalities: ["embedding"] } };
        data.push(embeddingEntry);
      }
      // Advertise the speech-to-text model alongside the chat models (empty allow-list = visible;
      // otherwise only when the key is permitted the whisper model). So OpenAI SDKs that probe
      // /v1/models can discover the transcription endpoint's model id.
      if (allow.length === 0 || allow.includes(WHISPER_MODEL)) {
        data.push({ id: WHISPER_MODEL, object: "model", created: 0, owned_by: "home-gateway" });
      }
      // Pianissimo (INFER-610) only when its sidecar is configured, same allow-list rule.
      if (cfg.pianissimoUrl !== "" && (allow.length === 0 || allow.includes(PIANISSIMO_MODEL))) {
        data.push({ id: PIANISSIMO_MODEL, object: "model", created: 0, owned_by: "home-gateway" });
      }
      // Advertise the image-generation tiers — only when the box has an image sidecar configured
      // (HOMESERVER_IMAGE_URL set) AND the key is permitted each id (empty allow-list = all).
      if (cfg.imageUrl !== "") {
        for (const id of IMAGE_MODEL_IDS) {
          if (allow.length === 0 || allow.includes(id)) {
            data.push({ id, object: "model", created: 0, owned_by: "home-gateway" });
          }
        }
      }
      sendJson(res, 200, { object: "list", data });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/ledger" && method === "GET") {
      // #7: owner-gated, plus an explicit read-only MONITOR scope (e.g. Heimdall). The ledger
      // exposes internal capability + delegation data, so guests/users still may not read it.
      // A non-admin/non-monitor key here is a ROUTE-permission failure (consistent with
      // requireAdmin's relabel, PR #39) — NOT a model-allow-list violation; `route_not_allowed`
      // is the honest class so an internal poller doesn't surface as phantom model rejections.
      if (!principal.isAdmin && !principal.isMonitor) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "The ledger requires an owner/admin or monitor key.",
          })
        );
        return;
      }
      // #234: shadow candidate rows are excluded by default. The explicit query opt-in is kept on
      // this already owner/monitor-gated route so dashboards can inspect candidate evidence without
      // ever letting it leak into the production capability view.
      const includeShadow = ["1", "true"].includes(
        (parsedUrl.searchParams.get("includeShadow") ?? "").toLowerCase()
      );
      sendJson(res, 200, {
        report: ledgerReport(cfg.policy, { includeShadow }),
        recent: recentDelegations(20),
        includeShadow,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/ops/incidents" && method === "GET") {
      // Same privacy floor as the task-exposure operator oracle: a real owner-admin only.
      if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
        lctx.status = 403; lctx.outcome = "forbidden"; lctx.errorClass = "route_not_allowed";
        lctx.admission = "n/a";
        sendError(res, makeError("route_not_allowed", { message: "Incident windows require a minted owner-admin key." }));
        return;
      }
      const query = parsedUrl.searchParams;
      const allowed = new Set(["from", "to", "limit"]);
      const unique = [...query.keys()];
      const valid = unique.every((name) => allowed.has(name)) && new Set(unique).size === unique.length;
      const from = query.get("from"); const to = query.get("to"); const limit = query.get("limit") ?? "100";
      if (!valid || from === null || to === null || ![from, to, limit].every((v) => /^\d{1,16}$/.test(v))) {
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { message: "Invalid incident window." }));
        return;
      }
      let report;
      try {
        report = queryIncidentWindow(getDb(), { fromMs: Number(from), toMs: Number(to), limit: Number(limit),
          requestLogEnabled: cfg.requestLog === "on", knownModelIds: getTrustedCatalogue() });
      } catch (error) {
        if (!(error instanceof IncidentWindowOptionsError)) throw error;
        lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { message: "Invalid incident window." }));
        return;
      }
      res.setHeader("cache-control", "private, no-store");
      sendJson(res, 200, report);
      lctx.status = 200; lctx.outcome = "ok"; lctx.admission = "n/a";
      return;
    }
    if (path === "/ops/host" && method === "GET") {
      // INFER-601: the data behind GET /host. Same readers as a bare key on MCP host_snapshot: a
      // minted owner key with scope agent or admin (an OAuth token never gets past POST /mcp).
      lctx.admission = "n/a";
      const refuse = (): void => {
        lctx.status = 403; lctx.outcome = "forbidden"; lctx.errorClass = "route_not_allowed";
        sendError(res, makeError("route_not_allowed", { param: null, message: "The host overview requires a minted owner key with scope agent or admin." }));
      };
      if (!isHostSnapshotReader(principal)) { refuse(); return; }
      res.setHeader("cache-control", "private, no-store");
      const release = acquireHostSnapshotSlot();
      if (release === null) {
        lctx.status = 503; lctx.outcome = "busy"; lctx.errorClass = "host_snapshot_busy";
        res.setHeader("retry-after", "5");
        sendJson(res, 503, { status: "busy" });
        return;
      }
      // Held until the read has settled, whatever the client does, and then until the response is
      // sent or its deadline passes, like host_snapshot.
      let report: Awaited<ReturnType<typeof readHostDashboard>>;
      let models: HostModel[] | null;
      try {
        [report, models] = await Promise.all([readHostDashboard(), readHostModels((model) => controller.modelInFlight(model))]);
      } catch (error) {
        release();
        throw error;
      }
      releaseSlotWhenSent(res, release);
      if (res.destroyed) { lctx.status = 499; lctx.outcome = "client_closed"; lctx.errorClass = "client_closed"; return; }
      // Revoked or narrowed while the files were read: the data is withheld.
      const still = principal.revalidate?.() ?? null;
      if (still === null || still.keyHash !== principal.keyHash || still.scope !== principal.scope) { refuse(); return; }
      const ok = report.status === "ok";
      sendJson(res, ok ? 200 : 503, ok ? { ...report, models } : report);
      lctx.status = ok ? 200 : 503;
      lctx.outcome = ok ? "ok" : "error";
      if (!ok) lctx.errorClass = "host_observer_unavailable";
      return;
    }
    if (path === "/ops/summary" && method === "GET") {
      if (!principal.isAdmin && !principal.isMonitor) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        lctx.admission = "n/a";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "The operations summary requires an owner/admin or monitor key.",
          }),
        );
        return;
      }
      const summary = queryM5UsageSummary(getDb(), {
        activeRequests: currentM5InflightRequests(),
      });
      res.setHeader("cache-control", "private, no-store");
      sendJson(res, 200, summary);
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/ops/queue" && method === "GET") {
      // INFER-753: running and waiting work for Heimdall's M5 page, for the readers of /ops/summary.
      lctx.admission = "n/a";
      if (!principal.isAdmin && !principal.isMonitor) {
        lctx.status = 403; lctx.outcome = "forbidden"; lctx.errorClass = "route_not_allowed";
        sendError(res, makeError("route_not_allowed", { param: null, message: "The queue overview requires an owner/admin or monitor key." }));
        return;
      }
      res.setHeader("cache-control", "private, no-store");
      // The snapshot is read under the same bound as host_snapshot; the small answer does not hold it.
      const release = acquireHostSnapshotSlot();
      if (release === null) {
        lctx.status = 503; lctx.outcome = "busy"; lctx.errorClass = "host_snapshot_busy";
        res.setHeader("retry-after", "5");
        sendJson(res, 503, { status: "busy" });
        return;
      }
      let overview: Awaited<ReturnType<typeof readQueueOverview>>;
      try {
        overview = await readQueueOverview(() => gatewayQueueState(cfg, controller, askJobStore, delegateJobs, maintenanceWindow));
      } finally {
        release();
      }
      sendJson(res, 200, overview);
      lctx.status = 200; lctx.outcome = "ok";
      return;
    }
    if (path.startsWith("/ledger/") && method === "GET") {
      // #227: id-addressable read — the join target for a `ledgerId` returned by POST /delegate
      // (echoed as costTrace.delegationId). Same auth gate as GET /ledger — this exposes the same
      // internal capability/delegation data, just scoped to one row instead of the recent window.
      lctx.route = "/ledger/:id";
      if (!principal.isAdmin && !principal.isMonitor) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "The ledger requires an owner/admin or monitor key.",
          })
        );
        return;
      }
      const id = decodePathSegmentOrSend(path.slice("/ledger/".length), res, lctx);
      if (id === null) return;
      const row = getDelegationById(id);
      if (!row) {
        lctx.status = 404;
        lctx.outcome = "not_found";
        lctx.errorClass = "not_found";
        sendError(res, makeError("not_found"));
        return;
      }
      sendJson(res, 200, projectLedgerRowForRead(principal, row));
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (method === "PUT" && path.startsWith("/execution-feedback/")) {
      lctx.route = "/execution-feedback/:handle";
      lctx.admission = "n/a";
      const owner = executionFeedbackOwner(principal);
      if (!owner) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(res, makeError("route_not_allowed", { message: "Execution feedback requires a minted owner agent or admin key." }));
        return;
      }
      const handle = path.slice("/execution-feedback/".length);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(handle)) {
        lctx.status = 404;
        lctx.outcome = "not_found";
        sendError(res, makeError("not_found"));
        return;
      }
      let body: unknown;
      try {
        if (!hasJsonContentType(req)) throw new Error("invalid content type");
        body = JSON.parse(await readBody(req, 1024));
      } catch (err) {
        const tooLarge = err instanceof BodyTooLargeError;
        lctx.status = tooLarge ? 413 : 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = tooLarge ? "payload_too_large" : "invalid_request_error";
        sendError(res, makeError(tooLarge ? "payload_too_large" : "invalid_request_error", { message: "Invalid execution feedback request." }));
        return;
      }
      const parsed = parseExecutionFeedback(body);
      if (!parsed.ok) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { message: "Invalid execution feedback request." }));
        return;
      }
      const result = recordExecutionFeedback({ handle, owner, usefulness: parsed.value });
      lctx.status = result.kind === "recorded" ? 201 : result.kind === "unchanged" ? 200
        : result.kind === "not_found" ? 404 : result.kind === "invalid" ? 400 : 409;
      lctx.outcome = result.kind;
      sendJson(res, lctx.status, result);
      return;
    }
    if (method === "PUT" && path.startsWith("/ledger/") && path.endsWith(REVIEWER_USEFULNESS_ROUTE_SUFFIX)) {
      lctx.route = "/ledger/:id/reviewer-usefulness";
      lctx.admission = "n/a";
      const reviewerWriteCapability = reviewerUsefulnessRecordingCapabilityForPrincipal(
        reviewerUsefulnessPrincipal(principal)
      );
      if (!reviewerWriteCapability.available) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: reviewerUsefulnessRouteDeniedMessage(principal),
          })
        );
        return;
      }
      const rawId = path.slice("/ledger/".length, -REVIEWER_USEFULNESS_ROUTE_SUFFIX.length);
      if (rawId.length === 0 || rawId.includes("/")) {
        lctx.status = 404;
        lctx.outcome = "not_found";
        lctx.errorClass = "not_found";
        sendError(res, makeError("not_found", { message: "Unknown route or resource." }));
        return;
      }
      const ledgerId = decodePathSegmentOrSend(rawId, res, lctx);
      if (ledgerId === null) return;
      if (!hasJsonContentType(req)) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "content-type",
            message: "Reviewer usefulness recording requires Content-Type: application/json.",
          })
        );
        return;
      }
      let rawBody: string;
      try {
        rawBody = await readBody(req, 4 * 1024);
      } catch (err) {
        const tooLarge = err instanceof BodyTooLargeError;
        lctx.status = tooLarge ? 413 : 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = tooLarge ? "payload_too_large" : "invalid_request_error";
        sendError(res, makeError(tooLarge ? "payload_too_large" : "invalid_request_error"));
        return;
      }
      const parsedBody = parseReviewerUsefulnessWriteBody(rawBody);
      if (!parsedBody.ok) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { param: parsedBody.param, message: parsedBody.message }));
        return;
      }
      const reviewerIdentity = principal.logicalAlias.trim();
      if (reviewerIdentity === "") {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            message: "Reviewer usefulness recording requires a non-empty authenticated logical alias.",
          })
        );
        return;
      }
      const { usefulness, notes } = parsedBody.value;
      const result = recordReviewerUsefulness({
        ledgerId,
        usefulness,
        notes,
        judgedBy: reviewerIdentity,
      });
      switch (result.kind) {
        case "not_found":
          lctx.status = 404;
          lctx.outcome = "not_found";
          lctx.errorClass = "not_found";
          sendError(res, makeError("not_found"));
          return;
        case "recorded":
        case "unchanged":
          sendJson(res, result.kind === "recorded" ? 201 : 200, reviewerUsefulnessWriteResponse({
            ledgerId,
            taskType: result.taskType,
            usefulness,
            reviewerIdentity,
            reviewerUsefulnessTs: result.record.reviewerUsefulnessTs!,
            notes,
            writeState: result.kind,
          }));
          lctx.status = result.kind === "recorded" ? 201 : 200;
          lctx.outcome = "ok";
          return;
        case "conflict":
          lctx.status = 409;
          lctx.outcome = "conflict";
          lctx.errorClass = "reviewer_usefulness_conflict";
          switch (result.conflict.kind) {
            case "wrong_task_type":
            case "shadow":
            case "superseded":
            case "missing_verifier":
              sendJson(res, 409, reviewerUsefulnessConflictResponse(
                "Reviewer usefulness recording is only available for genuinely graded, non-shadow, current review-bounded delegations.",
                reviewerUsefulnessConflictApiShape(result.conflict),
              ));
              return;
            case "already_recorded":
              sendJson(res, 409, reviewerUsefulnessConflictResponse(
                reviewerUsefulnessConflictMessage({
                  existing: result.conflict.existing,
                  attempted: result.conflict.attempted,
                }),
                reviewerUsefulnessConflictApiShape(result.conflict),
              ));
              return;
            default:
              return assertNeverConflict(result.conflict);
          }
      }
    }
    if (path === "/metrics" && method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(renderMetrics());
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // ─── Admin surface ───
    if (path === "/admin/models/load" && method === "POST") {
      if (!requireAdmin()) return;
      await handleAdminLoad(req, res, controller, principal, lctx, gatewayModelStartAdmission(cfg, hostMemoryDeps));
      if (lctx.outcome !== "memory_refused" && lctx.outcome !== "busy") {
        lctx.status = res.statusCode;
        lctx.outcome = res.statusCode < 300 ? "ok" : "error";
      }
      return;
    }
    if (path === "/admin/models/unload" && method === "POST") {
      if (!requireAdmin()) return;
      await handleAdminUnload(req, res, controller, lctx);
      if (lctx.outcome !== "busy") {
        lctx.status = res.statusCode;
        lctx.outcome = res.statusCode < 300 ? "ok" : "error";
      }
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/models/download" && method === "POST") {
      if (!requireAdmin()) return;
      await handleAdminDownload(req, res);
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : "error";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/keys" && method === "POST") {
      if (!requireAdmin()) return;
      await handleKeysMint(req, res, cfg);
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : "error";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/keys/credits/topup" && method === "POST") {
      if (!requireAdmin()) return;
      res.setHeader("Cache-Control", "no-store");
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req, 4096)) as Record<string, unknown>;
        if (!body || Array.isArray(body) || typeof body !== "object" ||
          Object.keys(body).some(key => !["alias", "amount", "requestId"].includes(key)) ||
          typeof body["alias"] !== "string" || typeof body["amount"] !== "number" || typeof body["requestId"] !== "string") {
          throw new CreditTopUpError();
        }
        sendJson(res, 200, topUpCredits(body["alias"], body["amount"], body["requestId"], principal.alias));
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof CreditTopUpError) {
          sendError(res, makeError(error instanceof CreditTopUpError && error.conflict ? "credit_topup_conflict" : "invalid_request_error",
            { message: error instanceof CreditTopUpError ? error.message : "Body must be valid JSON." }));
        } else throw error;
      }
      lctx.status = res.statusCode; lctx.outcome = res.statusCode < 300 ? "ok" : "error"; lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/keys/limits" && method === "POST") {
      if (!requireAdmin()) return;
      res.setHeader("Cache-Control", "no-store");
      try {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const allowed = new Set(["alias", "rpm", "tpm", "dailyTokenBudget", "maxParallel"]);
        if (
          !body || Array.isArray(body) || typeof body !== "object"
          || Object.keys(body).some((key) => !allowed.has(key))
          || typeof body["alias"] !== "string" || body["alias"].length === 0
        ) {
          sendError(res, makeError("invalid_request_error", {
            message: "Require 'alias' and at least one of rpm, tpm, dailyTokenBudget, maxParallel.",
          }));
        } else {
          const updated = updateKeyLimits(body["alias"], {
            rpm: body["rpm"] as number | undefined,
            tpm: body["tpm"] as number | undefined,
            dailyTokenBudget: body["dailyTokenBudget"] as number | undefined,
            maxParallel: body["maxParallel"] as number | undefined,
          });
          if (!updated) {
            sendError(res, makeError("not_found", { message: "No such active key." }));
            res.statusCode = 404;
          } else {
            controller.kickQueue();
            sendJson(res, 200, { key: updated });
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          sendError(res, makeError("invalid_request_error", { message: "Body must be valid JSON." }));
        } else if (error instanceof InvalidParamError) {
          sendError(res, makeError("invalid_request_error", { param: error.param, message: error.message }));
        } else {
          throw error;
        }
      }
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : res.statusCode === 404 ? "not_found" : "error";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/keys/systemone-grants" && method === "POST") {
      if (!requireAdmin()) return;
      await handleSystemOneKeyGrant(req, res);
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : "error";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/keys/embedding-grants" && method === "POST") {
      if (!requireAdmin()) return;
      await handleEmbeddingKeyGrant(req, res);
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : "error";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/keys/chat-grants" && method === "POST") {
      if (!requireAdmin()) return;
      await handleExistingChatKeyGrant(req, res);
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : "error";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/keys" && method === "GET") {
      if (!requireAdmin()) return;
      sendJson(res, 200, { keys: listKeys() });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path.startsWith("/admin/keys/") && method === "DELETE") {
      lctx.route = "/admin/keys/:alias";
      if (!requireMaintenance()) return;
      const alias = decodePathSegmentOrSend(path.slice("/admin/keys/".length), res, lctx);
      if (alias === null) return;
      const ok = revokeKey(alias);
      if (ok) {
        sendJson(res, 200, { revoked: true });
        lctx.status = 200;
      } else {
        sendError(res, makeError("not_found", { message: `No such active key '${alias}'.` }));
        lctx.status = 404;
      }
      lctx.outcome = ok ? "ok" : "not_found";
      lctx.admission = "n/a";
      return;
    }

    // INFER-607: the running grant-only policy, for the roster runner's preflight. Admin or maintenance scope only, reads
    // the loaded config and nothing else (no backend request, no catalogue read).
    if (path === "/admin/models/grant-only" && method === "GET") {
      if (!requireMaintenance()) return;
      sendJson(res, 200, { grantOnlyModels: [...(cfg.grantOnlyModels ?? [])] });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // Exclusive maintenance window (#196). The gateway service owns the canonical filesystem
    // lease after service isolation, so an authenticated operator need not receive write access
    // to the lease directory. The opaque release token is returned only to this admin caller and
    // is never included in logs or the status response.
    if (path === "/admin/maintenance/window" && method === "GET") {
      if (!requireMaintenance()) return;
      const evidence = maintenanceWindow?.status() ?? null;
      const held = controller.modelHoldStatus();
      // A maintenance key may read this, so a held key's alias stays with GET /admin/maintenance/model-hold.
      const modelHold = held === null ? null : { ...held, key: undefined };
      // toolChoiceNone: gateway-local capability read by the release canary (INFER-608).
      sendJson(res, 200, { active: maintenanceWindow?.isBusy() ?? false, evidence, modelHold, toolChoiceNone: TOOL_CHOICE_NONE_CONTRACT });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/maintenance/window" && method === "POST") {
      if (!requireMaintenance()) return;
      if (maintenanceWindow === undefined) {
        sendError(res, makeError("internal_error"));
        lctx.status = 500;
        lctx.outcome = "error";
        lctx.errorClass = "internal_error";
        lctx.admission = "n/a";
        return;
      }
      const parsedBody = JSON.parse(await readBody(req, 16 * 1024)) as unknown;
      const body =
        typeof parsedBody === "object" && parsedBody !== null && !Array.isArray(parsedBody)
          ? parsedBody as Record<string, unknown>
          : null;
      const action = body?.["action"];
      if (action !== "open" && action !== "close") {
        sendError(res, makeError("invalid_request_error", {
          param: "action",
          message: "Field 'action' must be 'open' or 'close'.",
        }));
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        lctx.admission = "n/a";
        return;
      }
      try {
        if (action === "open") {
          const ttlSeconds = body?.["ttlSeconds"];
          const drainTimeoutSeconds = body?.["drainTimeoutSeconds"] ?? 60;
          if (
            typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds) ||
            ttlSeconds <= 0 || ttlSeconds > 86_400
          ) {
            throw new RangeError("ttlSeconds must be finite, greater than zero, and at most 86400");
          }
          if (
            typeof drainTimeoutSeconds !== "number" || !Number.isFinite(drainTimeoutSeconds) ||
            drainTimeoutSeconds <= 0 || drainTimeoutSeconds > 600
          ) {
            throw new RangeError("drainTimeoutSeconds must be finite, greater than zero, and at most 600");
          }
          const disconnect = new AbortController();
          const abortOnDisconnect = (): void => {
            if (!res.writableEnded) disconnect.abort();
          };
          req.once("aborted", abortOnDisconnect);
          res.once("close", abortOnDisconnect);
          let opened;
          try {
            // INFER-700: open() claims the window synchronously, so this check cannot be overtaken.
            if (controller.modelHoldActive()) {
              throw new ModelHoldBusyError("a model hold is active; lift it with POST /admin/maintenance/model-hold first");
            }
            opened = await maintenanceWindow.open({
              ttlMs: ttlSeconds * 1_000,
              drainTimeoutMs: drainTimeoutSeconds * 1_000,
              model: "maintenance-window",
              purpose: "exclusive benchmark window",
              signal: disconnect.signal,
            });
          } finally {
            req.removeListener("aborted", abortOnDisconnect);
            res.removeListener("close", abortOnDisconnect);
          }
          sendJson(res, 201, opened);
          lctx.status = 201;
          lctx.outcome = "ok";
        } else {
          const token = body?.["token"];
          if (typeof token !== "string" || token.length < 1 || token.length > 256) {
            throw new MaintenanceWindowTokenError("maintenance window token is missing");
          }
          await maintenanceWindow.close(token);
          sendJson(res, 200, { restored: true });
          lctx.status = 200;
          lctx.outcome = "ok";
        }
      } catch (error) {
        if (error instanceof RangeError) {
          sendError(res, makeError("invalid_request_error", { message: error.message }));
          lctx.status = 400;
          lctx.outcome = "bad_request";
          lctx.errorClass = "invalid_request_error";
        } else if (error instanceof MaintenanceWindowTokenError) {
          sendError(res, makeError("route_not_allowed", { message: "The maintenance window token is invalid or expired." }));
          lctx.status = 403;
          lctx.outcome = "forbidden";
          lctx.errorClass = "route_not_allowed";
        } else if (error instanceof MaintenanceWindowBusyError || error instanceof MaintenanceWindowDrainError) {
          sendError(res, makeError("server_busy", { message: error.message, retryAfterSeconds: 5, busyReason: error instanceof ModelHoldBusyError ? "model_hold" : "maintenance" }));
          lctx.status = 503;
          lctx.outcome = "busy";
          lctx.errorClass = "server_busy";
        } else {
          console.error("[maintenance-window] could not establish or restore window:", error);
          sendError(res, makeError("server_busy", {
            message: "The exclusive maintenance window could not establish its required GPU lease and fence.",
            retryAfterSeconds: 5,
            busyReason: "maintenance",
          }));
          lctx.status = 503;
          lctx.outcome = "busy";
          lctx.errorClass = "server_busy";
        }
      }
      lctx.admission = "n/a";
      return;
    }

    // Bench / maintenance mode (#108) — owner/admin toggle. When ON, guests are refused (503)
    // while owner traffic flows, so a heavy batch/benchmark job can reserve the box. Content-blind.
    if (path === "/admin/maintenance" && method === "GET") {
      if (!requireAdmin()) return;
      const s = controller.gpuSnapshot();
      sendJson(res, 200, {
        maintenance: s.maintenanceMode === true,
        mode: s.maintenanceMode === true ? (s.maintenanceScope ?? "guest") : "off",
        inflight: s.inflight,
        ownerQueued: s.ownerQueued,
        maxInflight: s.maxInflight,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    // INFER-638: who holds the GPU slots, who waits, recent server_busy reasons and active async
    // jobs. Read-only and content-blind: aliases, model ids, route labels, states and timings only.
    if (path === "/admin/admission" && method === "GET") {
      if (!requireAdmin()) return;
      sendJson(res, 200, {
        ...controller.occupancy(adminTrustedModel(cfg)),
        asyncJobs: adminAsyncJobs(cfg, askJobStore, delegateJobs),
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }
    if (path === "/admin/maintenance" && method === "POST") {
      if (!requireAdmin()) return;
      const refusedByWindow = (): boolean => {
        if (maintenanceWindow?.isBusy() !== true) return false;
        sendError(res, makeError("server_busy", {
          message: "The server-owned exclusive maintenance window controls admission until it is restored.",
          retryAfterSeconds: 5,
          busyReason: "maintenance",
        }));
        lctx.status = 503;
        lctx.outcome = "busy";
        lctx.errorClass = "server_busy";
        lctx.admission = "n/a";
        return true;
      };
      if (refusedByWindow()) return;
      // Parse to unknown and validate the container before reading `on`: a bare `null` (or a
      // JSON array/scalar) is valid JSON, so dereferencing it directly would throw a TypeError
      // and surface as a 500 instead of the documented 400.
      const parsedBody = JSON.parse(await readBody(req)) as unknown;
      // INFER-606: a window can open while the body is still arriving. Without this second check a
      // late {on:false} would lift that window's fence. Nothing below awaits.
      if (refusedByWindow()) return;
      const isPlainObject =
        typeof parsedBody === "object" && parsedBody !== null && !Array.isArray(parsedBody);
      const on = isPlainObject ? (parsedBody as { on?: unknown }).on : undefined;
      if (typeof on !== "boolean") {
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "on",
            message: "Field 'on' (boolean) is required.",
          })
        );
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        lctx.admission = "n/a";
        return;
      }
      // #105: optional auto-expiry so an unattended batch job that dies mid-window (crash, OOM,
      // SIGKILL) before calling {on:false} can't leave guests locked out forever. Only validated
      // when on:true — setMaintenanceMode() provably discards ttlSeconds when on:false, so a
      // caller that mirrors the same body shape for both calls must not get spuriously 400'd.
      const ttlSecondsRaw =
        on && isPlainObject ? (parsedBody as { ttlSeconds?: unknown }).ttlSeconds : undefined;
      const modeRaw = on && isPlainObject ? (parsedBody as { mode?: unknown }).mode : undefined;
      const mode = modeRaw ?? "guest";
      if (mode !== "guest" && mode !== "exclusive") {
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "mode",
            message: "Field 'mode', if present, must be 'guest' or 'exclusive'.",
          })
        );
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        lctx.admission = "n/a";
        return;
      }
      if (on && mode === "exclusive" && ttlSecondsRaw === undefined) {
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "ttlSeconds",
            message: "Exclusive maintenance requires a bounded 'ttlSeconds' recovery backstop.",
          })
        );
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        lctx.admission = "n/a";
        return;
      }
      let ttlMs: number | undefined;
      if (ttlSecondsRaw !== undefined) {
        if (typeof ttlSecondsRaw !== "number" || !Number.isFinite(ttlSecondsRaw) || ttlSecondsRaw <= 0) {
          sendError(
            res,
            makeError("invalid_request_error", {
              param: "ttlSeconds",
              message: "Field 'ttlSeconds', if present, must be a finite number > 0.",
            })
          );
          lctx.status = 400;
          lctx.outcome = "bad_request";
          lctx.errorClass = "invalid_request_error";
          lctx.admission = "n/a";
          return;
        }
        ttlMs = ttlSecondsRaw * 1000;
      }
      // INFER-700: an exclusive fence would refuse the held run's own requests.
      if (on && mode === "exclusive" && controller.modelHoldActive()) {
        sendError(res, makeError("server_busy", {
          message: "A model hold is active; lift it with POST /admin/maintenance/model-hold first.",
          retryAfterSeconds: 5,
          busyReason: "model_hold",
        }));
        lctx.status = 503;
        lctx.outcome = "busy";
        lctx.errorClass = "server_busy";
        lctx.admission = "n/a";
        return;
      }
      const newState = controller.setMaintenanceMode(on, ttlMs, mode);
      const s = controller.gpuSnapshot();
      sendJson(res, 200, {
        maintenance: newState,
        mode: newState ? (s.maintenanceScope ?? "guest") : "off",
        inflight: s.inflight,
        ownerQueued: s.ownerQueued,
        maxInflight: s.maxInflight,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // INFER-700, INFER-751: reserve the GPU lane for one model or one key during a long owner run. See setModelHold().
    if (path === "/admin/maintenance/model-hold" && (method === "GET" || method === "POST")) {
      if (!requireAdmin()) return;
      lctx.admission = "n/a";
      const refuse = (code: "invalid_request_error" | "server_busy", message: string, param?: string): void => {
        const busy = code === "server_busy";
        sendError(res, makeError(code, {
          message,
          ...(param === undefined ? {} : { param }),
          ...(busy ? { retryAfterSeconds: 5, busyReason: "maintenance" as const } : {}),
        }));
        lctx.status = busy ? 503 : 400;
        lctx.outcome = busy ? "busy" : "bad_request";
        lctx.errorClass = code;
      };
      if (method === "POST") {
        const parsed = JSON.parse(await readBody(req, 16 * 1024)) as unknown;
        const body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
        const { on, model, key, ttlSeconds } = body;
        if (typeof on !== "boolean") return refuse("invalid_request_error", "Field 'on' (boolean) is required.", "on");
        if (!on) {
          controller.clearModelHold();
        } else {
          if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds * 1000 > MODEL_HOLD_MAX_MS) {
            return refuse("invalid_request_error", `Field 'ttlSeconds' is required and must be > 0 and at most ${MODEL_HOLD_MAX_MS / 1000}.`, "ttlSeconds");
          }
          let serves: ModelHoldFor;
          if (key !== undefined) {
            // A key that cannot be served would refuse the run it should protect. A static key has no unique alias.
            const record = model === undefined && typeof key === "string" ? lookupActiveKeyByAlias(key) : null;
            if (typeof key !== "string" || record === null || record.tier !== "owner" || record.maxParallel <= 0
                || !["admin", "agent", "ask", "inference"].includes(record.scope)) {
              return refuse("invalid_request_error", "Field 'key' must be the exact alias of an active minted owner key that may call models, without 'model'.", "key");
            }
            if (record.expiresAt !== null && Date.parse(record.expiresAt) < Date.now() + ttlSeconds * 1000) {
              return refuse("invalid_request_error", "The key expires before the hold would end.", "ttlSeconds");
            }
            serves = { key };
          } else {
            if (typeof model !== "string" || model === "") {
              return refuse("invalid_request_error", "Field 'model' or 'key' (string) is required.", "model");
            }
            // Admission compares exact ids, so a misspelt one would refuse the run it should protect.
            // Read it now: a cached catalogue could still list a model that has been removed.
            const served = await listModels().catch(() => null);
            if (served === null) {
              lctx.status = 502;
              lctx.outcome = "upstream_unavailable";
              lctx.errorClass = "upstream_unavailable";
              sendError(res, makeError("upstream_unavailable", { message: "The model catalogue could not be read, so no hold was changed. Try again." }));
              return;
            }
            if (!served.some((entry) => entry.key === model)) {
              return refuse("invalid_request_error", "Field 'model' must be the exact id of a model in the current catalogue (GET /v1/models).", "model");
            }
            serves = { model };
          }
          // Nothing below awaits: a window that opens later sees the hold, and one already opening is seen here.
          if (maintenanceWindow?.isBusy() === true || controller.maintenanceScopeNow() === "exclusive") {
            return refuse("server_busy", "An exclusive maintenance fence is active; set the model hold when it has ended.");
          }
          try {
            controller.setModelHold(serves, ttlSeconds * 1000);
          } catch (error) {
            if (!(error instanceof ModelHoldConflictError)) throw error;
            return refuse("invalid_request_error", "A hold for another model or key is active. Lift it first with {\"on\":false}.", "key" in serves ? "key" : "model");
          }
        }
      }
      const hold = controller.modelHoldStatus();
      sendJson(res, 200, { active: hold !== null, hold });
      lctx.status = 200;
      lctx.outcome = "ok";
      return;
    }

    // #15: unknown route → uniform OpenAI-shaped 404 envelope (not a bare { error } body).
    sendError(res, makeError("not_found", { message: `No route for ${method} ${path}.` }));
    lctx.status = 404;
    lctx.outcome = "not_found";
    lctx.errorClass = "not_found";
    lctx.admission = "n/a";
    });
    return;
  } catch (err) {
    // #15: a client-side body error (invalid JSON / oversized body) is a 4xx, not a 500.
    // Map it to the uniform envelope here BEFORE the generic 500 fallthrough.
    if (err instanceof BodyTooLargeError) {
      if (!res.headersSent) sendError(res, makeError("payload_too_large"));
      lctx.status = 413;
      lctx.outcome = "bad_request";
      lctx.errorClass = "payload_too_large";
      return;
    }
    if (err instanceof SyntaxError) {
      // JSON.parse of a request body threw — a malformed body is the client's fault (400),
      // never a server 500. Content-blind: we do not echo the parser's message.
      if (!res.headersSent) {
        sendError(
          res,
          makeError("invalid_request_error", { message: "Request body must be valid JSON." })
        );
      }
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      return;
    }
    // An unhandled throw is a 500 (the outer createServer .catch sends the envelope).
    // Mark it as such so the access log records the error rather than the default "ok".
    if (lctx.status === null || lctx.status < 400) {
      lctx.status = 500;
      lctx.outcome = "error";
      lctx.errorClass = lctx.errorClass ?? "internal_error";
    }
    throw err;
  } finally {
    lctx.totalMs = Date.now() - startMs;
    // INFER-638: every host-memory refusal ends here with this outcome, whichever handler made it.
    if (lctx.outcome === "memory_refused") controller.recordRejection("memory_admission");
    // The SystemOne proxy maps a backend 503 to a client-visible server_busy after admission.
    else if (lctx.errorClass === "server_busy" && lctx.outcome === "upstream_unavailable") {
      controller.recordRejection("upstream_busy");
    }
    if (traceHandle?.enabled) {
      const traceOutcome = traceOutcomeOverride ?? lctx.outcome;
      const traceErrorClass = traceErrorClassOverride ?? lctx.errorClass;
      await traceHandle.run(async () => {
        setTraceDefaults({
          taskType: gatewayTraceTaskType(lctx.route),
          lane: "default",
          retryOrdinal: 0,
          ...(traceErrorClass ? { errorClass: traceErrorClass } : {}),
        });
        recordReadinessObservation("gateway", gatewayReadinessOutcome(lctx.status, traceOutcome), {
          errorClass: traceErrorClass ?? undefined,
        });
      });
      traceHandle.finish({
        outcome: traceOutcome,
        errorClass: traceErrorClassForOutcome(traceOutcome, traceErrorClass),
        endedAtMs: startMs + (lctx.totalMs ?? 0),
      });
    }
    // A staged-rotation preflight must mean the replacement crossed the canonical auth gate and
    // then completed a successful protected route, not merely that its token matched the local DB
    // or that it hit a public 200 such as /healthz, /hs, or /portal*.
    const rotationProofAlias =
      authenticatedRouteReached
      && lctx.principal !== null
      && lctx.keyHash !== null
      && lctx.status !== null
      && lctx.status >= 200
      && lctx.status < 400
        ? lctx.principal
        : null;
    if (rotationProofAlias !== null) {
      try {
        recordKeyUse(rotationProofAlias);
      } catch (err) {
        // Usage evidence strengthens a later rotation preflight, but a telemetry-store failure
        // must not turn an already completed gateway response into an unhandled request failure.
        // Keep the preflight fail-closed by leaving the evidence absent and retain diagnostics.
        console.error("[credential-lifecycle] failed to record successful key use", err);
      }
    }
    settleEnergy(lctx); // audio and images; the rest are done already
    if (!suppressRequestTelemetry) emitRequestTelemetry(lctx, cfg, logThis);
  }
}
