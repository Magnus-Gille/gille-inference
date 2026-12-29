import {
  classifyWorkloadSurface,
  M5_COMPUTE_ROUTES,
  type M5WorkloadSurface,
} from "./compute-request-filter.js";
import { tryHandleAdminRoute } from "./gateway-admin-routes.js";
import { HANDLER_OWNED_OUTCOMES } from "./gateway-chat-helpers.js";
import { tryHandleChatRoute } from "./gateway-chat-routes.js";
import {
  type AdminHandlerDeps,
  adminAsyncJobs,
  adminTrustedModel,
  gatewayQueueState,
  handleAdminDownload,
  handleAdminLoad,
  handleAdminUnload,
  handleEmbeddingKeyGrant,
  handleExistingChatKeyGrant,
  handleKeysMint,
  handleSystemOneKeyGrant,
  maintenanceRouteAllowed,
} from "./gateway-admin-handlers.js";
import { tryHandleDiscoveryRoute } from "./gateway-discovery-routes.js";
import {
  gatewayModelStartAdmission,
  sendModelStartRefusal,
} from "./gateway-delegate-handlers.js";
import { tryHandleDelegateRoute } from "./gateway-delegate-routes.js";
import { tryHandleGovernanceRoute } from "./gateway-governance-routes.js";
import { tryHandleImageRoute } from "./gateway-image-routes.js";
import { tryHandleLedgerFeedbackRoute } from "./gateway-ledger-routes.js";
import { tryHandleOpsRoute } from "./gateway-ops-routes.js";
import { tryHandlePublicPortalRoute } from "./gateway-portal-routes.js";
import { tryHandleRenderRoute } from "./gateway-render-routes.js";
import { tryHandleUtilityInferenceRoute } from "./gateway-utility-routes.js";
import {
  embeddingGranted,
  embeddingSidecarInputModalities,
  embeddingSidecarReady,
  handleEmbeddingProxy,
  handleSystemOneProxy,
  modelVisibleInDiscovery,
  portalEmbeddingMediaReady,
  systemOneGranted,
  type UtilityHandlerDeps,
} from "./gateway-utility-handlers.js";
import { createServer, type Server, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { attributeGpuMemory, type GpuAttribution } from "./gpu-attribution.js";
import {
  energyMeter, queryHostEnergy, startEnergyMeter, toApiEmissions,
  type ApiEmissions, type EnergyHandle, type EnergyReading,
} from "./energy.js";
import { parseUsagePeriod, queryApiKeyUsage } from "./energy-usage.js";
import { timingSafeEqual, createHash, randomUUID } from "node:crypto";
import {
  unknownAliasRosterIds,
} from "./served-model-identity.js";
import { matchRenderRoute } from "./render-jobs.js";
import { loadConfig, type HomeserverConfig } from "./config.js";
import { countOverlappingStaticValues, effectiveStaticCounts, staticKeyStartupLine } from "./static-keys.js";
import {
  getRunningSnapshot,
  getRunningSnapshotWithActivity,
  type BackendActivityEvidence,
  RunningSnapshotUnavailableError,
} from "./model-admin.js";
export { parseResponseFormat } from "./response-format.js";
import { getDelegationById } from "./ledger.js";
import {
  lookupKey,
  lookupActiveKeyByAlias,
  listKeys,
  creditsWouldFit,
  reconcileCredits,
  recordUsage as recordCreditUsage,
  recordKeyUse,
  type KeyScope,
  type Tier,
} from "./keystore.js";
import { recordUsage, checkRateWindow, type QuotaDecision, type QuotaLimits, type QuotaReservation } from "./quota.js";
import { describeQuotaFailure, quotaScopeForPrincipal } from "./quota-error.js";
import { reserveCreditsAndQuota } from "./credit-quota-reservation.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { AdmissionCancelled, AdmissionController, AdmissionRejected, type AdmissionState, type Lane } from "./admission.js";
import { acquireGpuLease, gpuLeaseHealth } from "./gpu-lease.js";
import {
  ExclusiveMaintenanceWindow,
  type MaintenanceWindowDependencies,
} from "./maintenance-window.js";
import { makeError, sendError, toBusyReason, type ErrorCode } from "./errors.js";
import { type CompletionFinishReason, type CompletionShape } from "./chat-completion-shape.js";
import { createAccessLogger, setDefaultLogger, defaultLogger } from "./access-log.js";
import { readUpstreamGenerations } from "./residency-generation.js";
import { SocketJobWindowHold } from "./job-window-hold.js";
import { StartLeaseFile } from "./start-lease-file.js";
import { startGatewayActivityPublisher } from "./activity-file.js";
import { abandonedStartLeaseMs, StartLeaseRegistry, type HostMemoryAdmissionDeps, type HostMemoryAdmissionMode, type HostMemoryReadResult } from "./host-memory-admission.js";
import { handleMcpPost, isAdoptionEvidenceToolCall, openAskJobs, type AskJobStoreHandle } from "./mcp.js";
import { sweepCodeLoopSandboxes } from "./code-loop.js";
import { stopTransientCodeLoopUnit } from "./code-loop-cage.js";
import { probeCodeLoopTransport } from "./code-loop-transport.js";
import { recordRequest, recordAdmissionRejection, recordRateLimited, recordTtft, inflightInc, inflightDec, currentM5InflightRequests, lastM5InferenceAt, isCodeLoopActive, renderMetrics } from "./metrics.js";
import type { HostModel } from "./host-dashboard.js";
import {
  CONTENT_CAPTURE_HEADER,
  CONTENT_CAPTURE_SUPPRESSED,
  parseContentCaptureHeader,
  type ContentCapture,
} from "./content-capture.js";
import {
  ensureRequestLogSchema,
  recordRequestLog,
  getLatestSuccessfulModelUse,
  type LatestSuccessfulModelUse,
} from "./request-log.js";
import { getDb } from "../db.js";
import { handleOAuthRequest, isOAuthAccessToken, OAUTH_PUBLIC_PATHS, protectedResourceMetadataUrl, resolveAccessToken } from "./oauth.js";
import { getCurrentModelLifecycleStartAtMsByModel } from "./model-lifecycle.js";
import { activitySamplesFor, classifyModelActivity, diagnoseModelResidency, type ModelActivitySample, type ModelResidencyDiagnostic, type ModelResidencyFacts } from "./model-residency.js";
import { startModelLifecycleObserver } from "./model-lifecycle-observer.js";
import { warmCatalogue } from "./catalogue.js";
import { probeOrin } from "./nodes.js";
import {
  PIANISSIMO_MODEL,
  tryHandleAudioRoute,
  WHISPER_MODEL,
} from "./gateway-audio-routes.js";
import { readAttestation, readRootOwnedFile, type PublishedAttestation } from "./grant-only-models.js";
import {
  startImageWorker,
  listActiveImageJobs,
} from "./image-jobs.js";
import {
  configureTaskExposureFingerprintKey,
  initializeTaskExposureRegistry,
  isKeyedExposureFingerprintAvailable,
  runTaskExposureBackfillChunked,
} from "./task-exposure.js";
import {
  REVIEWER_USEFULNESS_ROUTE_SUFFIX,
  reviewerUsefulnessRecordingCapabilityForPrincipal,
  type ReviewLaneReviewerUsefulness,
  type ReviewerUsefulnessPrincipal,
} from "./review-bounded.js";

import {
  createLearningTaskCapabilityEpoch,
  type LearningTaskCapabilityEpoch,
} from "./learning-task-contract.js";
import {
  DEFAULT_DELEGATE_JOB_LIMITS,
  DelegateJobQueue,
  type DelegateJobUsage,
} from "./delegate-jobs.js";
import {
  ROSTER_PROPOSAL_PRINCIPAL,
  ensureRosterProposalSchema,
  expireRosterProposals,
  type RosterAdmissionDependencies,
} from "./roster-proposal.js";
import {
  beginTraceSpan,
  beginGatewayTrace,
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

export interface PrincipalContext {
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

export type BoundedJsonBodyResult =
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


export interface ParsedChatBody {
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
export interface JsonSink {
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

const utilityHandlerDeps: UtilityHandlerDeps = {
  sendJson,
  finishEmissions,
  readEvalAttestation,
};


const adminHandlerDeps: AdminHandlerDeps = {
  readBody,
  isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
  sendJson,
  sendModelStartRefusal,
  extractOwnerClientLabel,
  getKeyInflight: (alias) => keyInflight.get(alias) ?? 0,
  incInflight,
  decInflight,
};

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
      workloadSurface: lctx.workloadSurface ?? null,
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

    if (
      await tryHandlePublicPortalRoute({
        req,
        res,
        path,
        method,
        cfg,
        principal,
        lctx,
        throttlePublic,
        sendJson,
        sendHtml,
        sendJs,
        sendPinnedHtml,
        portalHtml,
        portalEmbeddingMediaReady,
        hsMjs,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        clientIp,
      })
    ) {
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
    if ((M5_COMPUTE_ROUTES as readonly string[]).includes(path)) {
      lctx.workloadSurface = classifyWorkloadSurface({
        route: path,
        clientLabel: extractOwnerClientLabel(req.headers, principal.tier),
        principalAlias: principal.alias,
        tier: principal.tier,
      });
    }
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
    if (
      await tryHandleRenderRoute({
        req,
        res,
        method,
        path,
        principal,
        cfg: cfg.renderJobs,
        lctx,
        readBoundedJsonBody,
        sendBoundedJsonBodyError,
        sendJson,
      })
    ) {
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

    // Extracted governance, capability-preflight, exposure, experiment-import, and routing-table routes (INFER-712 stage 3).
    if (
      await tryHandleGovernanceRoute({
        req,
        res,
        cfg,
        path,
        method,
        parsedUrl,
        principal,
        lctx,
        learningTaskCapabilityEpoch,
        rosterAdmissionDependencies,
        readBody,
        readBoundedJsonBody,
        sendBoundedJsonBodyError,
        sendJson,
        decodePathSegmentOrSend,
        reviewerUsefulnessPrincipal,
        requireAdmin,
      })
    ) {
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
    if (
      await tryHandleUtilityInferenceRoute({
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
        mcpKeyInflight: MCP_KEY_INFLIGHT,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        decodePathSegmentOrSend,
        systemOneGranted,
        embeddingGranted,
        evalLaneController,
        extractOwnerClientLabel,
        admitAndMeterLogged,
        handleSystemOneProxy: (parsed, r, c, lc, hmd) =>
          handleSystemOneProxy(parsed, r, c, lc, hmd, utilityHandlerDeps),
        handleEmbeddingProxy: (parsed, r, c, lc) =>
          handleEmbeddingProxy(parsed, r, c, lc, utilityHandlerDeps),
      })
    ) {
      return;
    }
    if (
      await tryHandleChatRoute({
        req,
        res,
        cfg,
        controller,
        path,
        method,
        principal,
        lctx,
        hostMemoryDeps,
        requestContentCapture,
        readBody,
        parseChatBody,
        extractOwnerClientLabel,
        admitAndMeterLogged,
        onTraceOverrides: (outcome, errorClass) => {
          traceOutcomeOverride = outcome;
          traceErrorClassOverride = errorClass;
        },
        sendJson,
        traceErrorClassForOutcome,
        hasEnergyHandle: (lc) => energyHandles.has(lc),
        finishEmissions,
      })
    ) {
      return;
    }
    // ─── Audio routes (STT transcriptions + TTS speech). ──────────────────────────────────
    if (
      await tryHandleAudioRoute({
        req,
        res,
        cfg,
        controller,
        path,
        method,
        principal,
        lctx,
        readBuffer,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        readBoundedJsonBody,
        sendBoundedJsonBodyError,
        sendJson,
        extractOwnerClientLabel,
        keyInflight: (alias) => keyInflight.get(alias) ?? 0,
        incInflight,
        startEnergy,
        settlePostAdmissionUsage,
        admitAndMeterLogged,
      })
    ) {
      return;
    }
    // ─── Image generation (text→image). Inert when HOMESERVER_IMAGE_URL is unset (→ 404). ───
    if (
      await tryHandleImageRoute({
        req,
        res,
        cfg,
        controller,
        path,
        method,
        principal,
        lctx,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        sendJson,
        decodePathSegmentOrSend,
        extractOwnerClientLabel,
        keyInflight: (alias) => keyInflight.get(alias) ?? 0,
        incInflight,
        startEnergy,
        settlePostAdmissionUsage,
      })
    ) {
      return;
    }
    if (
      await tryHandleDelegateRoute({
        req,
        res,
        cfg,
        path,
        method,
        principal,
        lctx,
        controller,
        hostMemoryDeps,
        capabilityEpoch: learningTaskCapabilityEpoch,
        jobs: delegateJobs,
        readBody,
        decodePathSegmentOrSend,
        sendJson,
        dropEnergy,
        estimateTokens,
        sendCreditsExhausted,
        sendQuotaRefusal,
        sendAdmissionBusy,
        extractOwnerClientLabel,
        getKeyInflight: (alias) => keyInflight.get(alias) ?? 0,
        emptyLogCtx,
        traceErrorClassForOutcome,
        emitRequestTelemetry,
        runAdmitted,
        admitAndMeterLogged,
      })
    ) {
      return;
    }

    // ─── Read-only authenticated surface (INFER-712 stage 4) ───
    if (
      await tryHandleDiscoveryRoute({
        res,
        cfg,
        path,
        method,
        parsedUrl,
        principal,
        lctx,
        controller,
        hostMemoryDeps,
        whisperModel: WHISPER_MODEL,
        pianissimoModel: PIANISSIMO_MODEL,
        sendJson,
        handleApiKeyUsage,
        systemOneGranted,
        embeddingGranted,
        embeddingSidecarReady,
        embeddingSidecarInputModalities,
        modelVisibleInDiscovery,
        readModelResidency,
      })
    ) {
      return;
    }
    if (
      await tryHandleOpsRoute({
        path,
        method,
        parsedUrl,
        res,
        cfg,
        principal,
        lctx,
        controller,
        sendJson,
        readHostModels,
        gatewayQueueState: () => gatewayQueueState(cfg, controller, askJobStore, delegateJobs, maintenanceWindow),
      })
    ) {
      return;
    }
    if (
      await tryHandleLedgerFeedbackRoute({
        req,
        res,
        path,
        method,
        principal,
        lctx,
        sendJson,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        hasJsonContentType,
        decodePathSegmentOrSend,
        projectLedgerRowForRead,
        reviewerUsefulnessPrincipal,
        reviewerUsefulnessRouteDeniedMessage,
        reviewerUsefulnessWriteResponse,
        reviewerUsefulnessConflictMessage,
        reviewerUsefulnessConflictResponse,
        reviewerUsefulnessConflictApiShape,
      })
    ) {
      return;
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
    if (
      await tryHandleAdminRoute({
        req,
        res,
        path,
        method,
        cfg,
        principal,
        lctx,
        controller,
        hostMemoryDeps,
        askJobStore,
        delegateJobs,
        maintenanceWindow,
        requireAdmin,
        requireMaintenance,
        sendJson,
        readBody,
        decodePathSegmentOrSend,
        gatewayModelStartAdmission,
        adminTrustedModel,
        adminAsyncJobs,
        handleAdminLoad: (req, res, controller, principal, lctx, beforeModelStart) =>
          handleAdminLoad(req, res, controller, principal, lctx, beforeModelStart, adminHandlerDeps),
        handleAdminUnload: (req, res, controller, lctx) =>
          handleAdminUnload(req, res, controller, lctx, adminHandlerDeps),
        handleAdminDownload: (req, res) => handleAdminDownload(req, res, adminHandlerDeps),
        handleKeysMint: (req, res, cfg) => handleKeysMint(req, res, cfg, adminHandlerDeps),
        handleSystemOneKeyGrant: (req, res) => handleSystemOneKeyGrant(req, res, adminHandlerDeps),
        handleEmbeddingKeyGrant: (req, res) => handleEmbeddingKeyGrant(req, res, adminHandlerDeps),
        handleExistingChatKeyGrant: (req, res) => handleExistingChatKeyGrant(req, res, adminHandlerDeps),
      })
    ) {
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
