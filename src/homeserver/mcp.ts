import { backendInit } from "./backend-fetch.js";
import {
  ASK_REASONING_MAX_BYTES,
  ASK_TRUNCATION_FINISH_REASON,
  InvalidAskResponse,
  parseAskChatResponse,
  type AskReasoning,
  type AskUsageMetadata,
} from "./mcp-chat-response.js";
import { autoExcludedModels, grantOnlyDenied } from "./grant-only-models.js";
import type { ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { clampMaxTokensForModel, maxTokensLimitForModel, maxTokensTier, reservationMaxTokens, type HomeserverConfig } from "./config.js";
import { getRunningSnapshot, getRunningSnapshotWithActivity, listModels } from "./model-admin.js";
import type { RunningSnapshotEntry } from "./model-admin.js";
import { activitySamplesFor, classifyModelActivity, type ActivitySampleSource } from "./model-residency.js";
import { admitHostMemoryWithLease, dispatchHoldingLease, hostMemoryAdmissionActive, type HostMemoryAdmissionDeps, type StartLease } from "./host-memory-admission.js";
import { AdmissionCancelled, AdmissionController, AdmissionRejected, type AdmissionRejectionReason, type Lane } from "./admission.js";
import { recordUsage, releaseQuotaReservation, type QuotaReservation } from "./quota.js";
import { quotaScopeForPrincipal, describeQuotaFailure, type QuotaFailureDetail } from "./quota-error.js";
import { reconcileCredits, recordUsage as recordCreditUsage } from "./keystore.js";
import { reserveCreditsAndQuota } from "./credit-quota-reservation.js";
import { recordOwnerRequest, shouldCaptureOwnerContent } from "./owner-log.js";
import { HOST_SNAPSHOT_BUSY, HOST_SNAPSHOT_SEND_DEADLINE_MS, HOST_SNAPSHOT_SEND_IDLE_MS, hostSnapshotArgumentProblem, HOST_SNAPSHOT_TOOL, HOST_SNAPSHOT_TOOL_NAME, acquireHostSnapshotSlot, isHostSnapshotReader, readHostSnapshot } from "./host-snapshot.js";
import { isKeyedExposureFingerprintAvailable } from "./task-exposure.js";
import {
  CONTENT_CAPTURE_NONE,
  CONTENT_CAPTURE_OPT_OUT_CONTRACT,
  CONTENT_CAPTURE_SUPPRESSED,
  combineContentCapture,
  parseContentCaptureArgument,
  type ContentCapture,
} from "./content-capture.js";
import { recordRequest, inflightInc, inflightDec, recordRateLimited, recordAdmissionRejection, recordServedModelMismatchShadow } from "./metrics.js";
import { recordRequestLog } from "./request-log.js";
import { recordDelegation } from "./ledger.js";
import { bindExecutionFeedback, executionFeedbackOwner } from "./execution-feedback.js";
import { type ExecutionTrafficPurpose } from "./execution-feedback-contract.js";
import { normalizeAskArgs } from "./mcp-ask-arguments.js";
import { buildDelegationCostTrace, tryRecordDelegationCost } from "./delegation-cost.js";
import { evaluateDelegatePolicy } from "./delegate-policy.js";
import { classifyTask } from "./taxonomy.js";
import { canonicalizeModelTrusted, getTrustedCatalogue } from "./catalogue.js";
import { identitySubject, reconcileCompletionIdentity, rosterIdentityOf } from "./served-model-identity.js";
import { modelFailureBackoffFor } from "./model-failure-backoff-state.js";
import type { ModelFailureBackoff } from "./model-failure-backoff.js";
import { busyMessage, classifyUpstreamError, makeError, toBusyReason, type BusyReason } from "./errors.js";
import {
  describeBlindContextAvailability,
  describeKeyScopedBlindContextAvailability,
  expandBlindContext,
  MAX_BLIND_CONTEXT_ROOTS,
  type BlindContextConfig,
} from "./blind-context.js";
import { codeLoopToolDefs, isCodeLoopToolName } from "./code-loop.js";
import { handleCodeLoopTool } from "./code-loop-runtime.js";
import { noteTaskExposureCaptureFailure, recordMessageTaskExposuresBestEffort } from "./task-exposure.js";
import {
  allowAdoptionEvidenceReportForPrincipal,
  parseAdoptionEvidence,
  recordAdoptionEvidenceWithOutcome,
  type AdoptionEvidenceParseError,
  type AdoptionEvidenceRetention,
} from "./adoption-evidence.js";
import type { HuginRequestStamp, LearningTaskCapabilityEpoch } from "./learning-task-contract.js";
import { getKeyFileRootsByHash, isKeyHashActive, type KeyScope } from "./keystore.js";
import { isOAuthGrantActive, isOAuthGrantUsable } from "./oauth.js";
import { lookupActiveKeyByAlias, lookupActiveKeyByHash } from "./keystore.js";
import { AskJobStore, DEFAULT_ASK_JOB_LIMITS, type AskJobLimits, type AskJobNotRunReason, type AskJobSubmitRefusal } from "./ask-jobs.js";
import type { KeyFileRoot } from "./blind-context.js";
// #33: reuse PR #32's exact derivation VERBATIM (never fork it) — see orchestrator.ts's
// deriveEvidenceIdentity doc comment for why this is lane-agnostic and safe to share.
import { deriveEvidenceIdentity } from "./orchestrator.js";
import { currentTraceHeaders } from "./tracing.js";
import { isSystemOneDecisionModel } from "./systemone-request.js";
import { isEmbeddingModel } from "./embedding-request.js";
import { TOKENIZE_TOOL, runTokenize } from "./tokenize.js";
import { parseMcpEnvelope, type JsonRpcRequest } from "./mcp-envelope.js";
import { BACKEND_FAILURE_DESCRIPTORS } from "../../client/backend-failure-contract.mjs";
import type { BackendFailureReason } from "../../client/backend-failure-contract.mjs";
import { parseResponseFormat } from "./response-format.js";
import { energyMeter } from "./energy.js";
import { loomConstraintIds, prepareLoomRequest } from "./loom-request-guard.js";
import type { ResponseFormat } from "../runner/openrouter-client.js";

/**
 * MCP (Model Context Protocol) Streamable-HTTP transport for the gateway.
 *
 * A friend on Claude Code adds the box in ONE command —
 *   claude mcp add --transport http local-llm https://inference.example.com/mcp \
 *     --header "Authorization: Bearer hs_..."
 * — and Claude can then offload self-contained sub-tasks to the local models AS TOOLS,
 * under the SAME bearer auth + credit metering + model allow-list as the rest of the
 * gateway (the `/mcp` route reuses resolvePrincipal before dispatching here).
 *
 * The transport is hand-rolled JSON-RPC 2.0 (one message per POST body) — the surface is
 * tiny (initialize / initialized / ping / tools/list / tools/call) and the gateway is a
 * raw node:http server, so we deliberately do NOT pull in @modelcontextprotocol/sdk.
 *
 * We are stateless: `initialize` emits an `Mcp-Session-Id` header for clients that expect
 * one, but we never require it back.
 */

// ─── The principal shape this module needs (a structural subset of the gateway's) ──────

export interface McpPrincipal {
  alias: string;
  tier: "owner" | "guest";
  scope: KeyScope;
  modelAllowList: string[];
  limits: { rpm: number; tpm: number; dailyTokenBudget: number };
  maxParallel: number;
  keyHash: string | null;
  creditLimit: number;
  /** Set when the credential is an OAuth access token (INFER-518); re-checked between batch items. */
  oauthGrantId?: string;
  /**
   * Re-resolves the EXACT presented credential (minted key or OAuth access token) to its current
   * scope and hash, or null when it no longer authenticates. ask_batch calls it before each item.
   */
  revalidate?: () => { scope: KeyScope; keyHash: string | null } | null;
}

interface McpTraceOverride {
  traceOutcome: string;
  traceErrorClass?: string;
}

interface McpPostResult {
  trace?: McpTraceOverride;
}

// ─── JSON-RPC 2.0 wire types ───────────────────────────────────────────────────────────

const PROTOCOL_VERSION = "2025-06-18";

/**
 * M3: the route/surface label for the MCP `ask` INFERENCE row+metric. The outer /mcp transport row
 * (written by the gateway's handleRequest finally) stays "/mcp"; the inference row written here is
 * "/mcp/ask". Distinct routes mean the two rows are unambiguous and inference is counted via
 * "/mcp/ask" — never double-counted against the transport. See docs/observability.md.
 */
const MCP_INFERENCE_ROUTE = "/mcp/ask";

// JSON-RPC error codes (subset we emit).
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;

function rpcResult(id: string | number | null, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function rpcError(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

// ─── Tool definitions ──────────────────────────────────────────────────────────────────

const ASK_DESCRIPTION =
  "Offload a self-contained sub-task to the user's PRIVATE home inference server (local models, " +
  "no data leaves the box). Ideal for code generation/refactoring, drafting, classification, " +
  "summarization, extraction, and short reasoning where you would otherwise spend frontier tokens. " +
  "Pick a model from list_models; pass the full prompt (and an optional system instruction). " +
  "For grammar-constrained JSON output, explicitly pass response_format {type:'json_object'} or {type:'json_schema',json_schema:{name,schema,strict?}}; omission preserves the model's default output. " +
  "Successful calls return the model text plus structuredContent {model,text,finish_reason,truncated,metered,usage}. " +
  "A token-limit finish (finish_reason=length) returns isError:true while preserving the partial text in content and the same structuredContent; the truncated call is already metered and any retry is a new billable call. " +
  "Any other failure returns isError:true with the reason as text and the cause in _meta {m5_code, retryable, retry_after_seconds}, plus busy_reason for server_busy; rate limits also include quota details {reason, scope, window, limit, requested, counted, retry_after_seconds}. Isolated keys also receive used_before; shared static tiers do not. Retry only when retryable is true, after retry_after_seconds when given. " +
  "For multi-section work that must finish inside max_tokens, opt into output_profile='complete-within-budget'; it prioritizes structural completion and uses low reasoning effort on gpt-oss. " +
  "Use this liberally for bounded work to save cost and keep data local. " +
  "Call list_models for the live, content-blind ask.files capability state before using file " +
  "attachments. " +
  "OWNER-TIER KEYS ONLY: an optional `files` array of absolute paths on the box is expanded " +
  "SERVER-SIDE into the prompt as local context, so this tool can orchestrate over local data it " +
  "never ingests — only the box reads the file and the local model sees its content. Requires " +
  "HOMESERVER_BLIND_CONTEXT_ROOTS to be configured (disabled by default); an ask-scope key also " +
  "needs an explicit per-key file-root grant. Secret, credential, VCS-internal and database " +
  "files are refused by a best-effort name and content backstop, so granted roots must be clean mirrors. A guest key supplying `files` is always rejected, never silently ignored.";

/** INFER-525: one MCP call carrying several independent `ask` tasks. */
export const ASK_BATCH_MAX_TASKS = 16;
export const ASK_BATCH_MAX_CONCURRENCY = 4;
const ASK_BATCH_DESCRIPTION =
  `Run 1–${ASK_BATCH_MAX_TASKS} independent ask tasks in ONE call (for example ten small classifications or ` +
  "summaries). Each item in `tasks` takes exactly the ask tool's arguments and goes through the same " +
  "authorization, model allow-list, credits, quotas and admission as a single ask; nothing is shared " +
  "between tasks. Tasks run with at most min(key max_parallel, " + `${ASK_BATCH_MAX_CONCURRENCY}` + ") at a time. " +
  "One task failing never aborts the others. structuredContent.results[] keeps input order: each entry has " +
  "index and ok, plus model/text/finish_reason/truncated/usage when the model answered, and " +
  "error {message, m5_code, retryable, retry_after_seconds} when it did not. isError is true only when every task failed.";

const ASK_FILES_REASON_VALUES = ["enabled", "owner_tier_required", "unconfigured", "no_resolved_roots"] as const;
const COMPLETE_WITHIN_BUDGET_PROFILE = "complete-within-budget" as const;
const COMPLETE_WITHIN_BUDGET_SYSTEM =
  "Output contract: complete every explicitly requested section within the available completion-token budget. " +
  "Allocate space across all required sections before writing and treat explicit section counts and word limits as hard. " +
  "Prefer concise, structurally complete sections over extra detail. If space is tight, compress every remaining section; " +
  "never omit a required section or stop mid-sentence. Once all requested sections or the requested verdict are present, " +
  "stop immediately; do not re-evaluate, restate, or reopen resolved points. Answer directly without a preamble.";

function supportsReasoningEffort(model: string): boolean {
  return /^gpt-oss(?:-|$)/i.test(model);
}
const MAX_SAFE_ROOT_COUNT = MAX_BLIND_CONTEXT_ROOTS;
const STRUCTURED_LIST_MODELS_MIN_M5_CLIENT_VERSION = [1, 2, 1] as const;

type AskFilesReason = (typeof ASK_FILES_REASON_VALUES)[number];

interface AskFilesCapability {
  files_enabled: boolean;
  files_reason: AskFilesReason;
  resolved_root_count: number | null;
}

interface ListModelsStructuredContent {
  models: Array<{ id: string; description: string }>;
  ask_capabilities: AskFilesCapability;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export const ASK_FILES_META_KEY = "gille-inference/ask_capabilities";

const ASK_FILES_CAPABILITY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    files_enabled: { type: "boolean" },
    files_reason: { type: "string", enum: ASK_FILES_REASON_VALUES },
    resolved_root_count: {
      oneOf: [
        { type: "integer", minimum: 0, maximum: MAX_SAFE_ROOT_COUNT },
        { type: "null" },
      ],
    },
  },
  required: ["files_enabled", "files_reason", "resolved_root_count"],
  oneOf: [
    {
      properties: {
        files_enabled: { const: true },
        files_reason: { const: "enabled" },
        resolved_root_count: { type: "integer", minimum: 1, maximum: MAX_SAFE_ROOT_COUNT },
      },
    },
    {
      properties: {
        files_enabled: { const: false },
        files_reason: { const: "owner_tier_required" },
        resolved_root_count: { type: "null" },
      },
    },
    {
      properties: {
        files_enabled: { const: false },
        files_reason: { const: "unconfigured" },
        resolved_root_count: { const: 0 },
      },
    },
    {
      properties: {
        files_enabled: { const: false },
        files_reason: { const: "no_resolved_roots" },
        resolved_root_count: { const: 0 },
      },
    },
  ],
} as const;

const LIST_MODELS_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    models: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          description: { type: "string" },
        },
        required: ["id", "description"],
      },
    },
    ask_capabilities: ASK_FILES_CAPABILITY_SCHEMA,
  },
  required: ["models", "ask_capabilities"],
} as const;

const ASK_USAGE_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    prompt_tokens: { type: ["integer", "null"], minimum: 0 },
    completion_tokens: { type: ["integer", "null"], minimum: 0 },
    total_tokens: { type: ["integer", "null"], minimum: 0 },
    reasoning_tokens: { type: ["integer", "null"], minimum: 0 },
    cache_creation_input_tokens: { type: ["integer", "null"], minimum: 0 },
    cache_read_input_tokens: { type: ["integer", "null"], minimum: 0 },
  },
  required: [
    "prompt_tokens",
    "completion_tokens",
    "total_tokens",
    "reasoning_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ],
} as const;

const ASK_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    model: { type: "string" },
    text: { type: "string" },
    finish_reason: { type: ["string", "null"] },
    truncated: { type: ["boolean", "null"] },
    metered: { const: true },
    usage: ASK_USAGE_OUTPUT_SCHEMA,
    feedback_handle: { type: "string" },
  },
  required: ["model", "text", "finish_reason", "truncated", "metered", "usage"],
} as const;

export { ASK_REASONING_MAX_BYTES } from "./mcp-chat-response.js";
const ASK_OWNER_OUTPUT_SCHEMA = {
  ...ASK_OUTPUT_SCHEMA,
  properties: {
    ...ASK_OUTPUT_SCHEMA.properties,
    reasoning_content: { type: ["string", "null"], maxLength: ASK_REASONING_MAX_BYTES,
      description: "Only with include_reasoning:true: upstream reasoning text, limited to 16384 UTF-8 bytes, or null when unavailable." },
    reasoning_truncated: { type: ["boolean", "null"],
      description: "Whether the reasoning field was clipped by the response byte cap; null when unavailable. Independent of generation finish_reason." },
  },
} as const;

const ASK_BATCH_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer", minimum: 0 },
          ok: { type: "boolean" },
          model: { type: ["string", "null"] },
          text: { type: ["string", "null"] },
          finish_reason: { type: ["string", "null"] },
          truncated: { type: ["boolean", "null"] },
          usage: { oneOf: [ASK_USAGE_OUTPUT_SCHEMA, { type: "null" }] },
          reasoning_content: { type: ["string", "null"] },
          reasoning_truncated: { type: ["boolean", "null"] },
          feedback_handle: { type: "string" },
          content_capture: { type: "string", enum: [CONTENT_CAPTURE_SUPPRESSED] },
          error: {
            oneOf: [
              { type: "null" },
              {
                type: "object",
                properties: {
                  message: { type: "string" },
                  m5_code: { type: ["string", "null"] },
                  retryable: { type: "boolean" },
                  retry_after_seconds: { type: ["number", "null"] },
                },
                required: ["message", "m5_code", "retryable", "retry_after_seconds"],
              },
            ],
          },
        },
        required: ["index", "ok", "model", "text", "finish_reason", "truncated", "usage", "error"],
      },
    },
    succeeded: { type: "integer", minimum: 0 },
    failed: { type: "integer", minimum: 0 },
  },
  required: ["results", "succeeded", "failed"],
} as const;

const CODE_LOOP_OWNER_INSTRUCTIONS =
  "code_loop is OWNER-AGENT ONLY, async, and OS-caged. Delegate only self-contained seed-file work; never credentials, network, live checkouts, or side effects. Caller reviews/applies the diff.";

/**
 * The code_loop owner-agent gate. A real minted owner key preserves the deliberate
 * owner-content/privacy boundary; agent or admin scope supplies route authority. Legacy static
 * admins (keyHash === null), inference scope, and guests are excluded.
 */
export function isCodeLoopOwner(principal: McpPrincipal): boolean {
  return (
    principal.tier === "owner"
    && principal.keyHash !== null
    && (principal.scope === "admin" || principal.scope === "agent")
  );
}

/**
 * Adoption evidence is written only by a real, minted owner credential with agent/admin scope.
 * The report itself intentionally carries no principal/session identity, but an authenticated
 * gate prevents guests and legacy static keys from poisoning the operator's adoption measure.
 */
function isAdoptionReporter(principal: McpPrincipal): boolean {
  return isCodeLoopOwner(principal);
}

/**
 * Blind-context `files` expansion is read by the gateway's own service account, so the `ask` scope
 * does not get it by default: an on-box agent account must not be able to use the gateway as a
 * confused deputy for files it cannot read itself (INFER-450). INFER-524 adds an explicit,
 * per-credential operator grant (`keys files`) that lets ONE ask-scope key read files under its
 * granted roots, which only ever NARROW HOMESERVER_BLIND_CONTEXT_ROOTS.
 *
 * Returns the access mode: "global" (agent/admin/inference owner keys: the server's roots),
 * "key" (ask scope with a grant: the key's roots narrowed by the server's roots), or null.
 */
function askFilesAccess(principal: McpPrincipal): { mode: "global" } | { mode: "key"; roots: KeyFileRoot[] } | null {
  if (principal.tier !== "owner") return null;
  if (principal.scope !== "ask") return { mode: "global" };
  const roots = getKeyFileRootsByHash(principal.keyHash);
  return roots.length === 0 ? null : { mode: "key", roots };
}

function askFilesCapability(principal: McpPrincipal, cfg: HomeserverConfig): AskFilesCapability {
  const access = askFilesAccess(principal);
  if (access === null) {
    // Kept as the stable wire value for an ungranted ask-scope key too, so deployed clients that
    // validate the closed reason set keep parsing (INFER-524).
    return {
      files_enabled: false,
      files_reason: "owner_tier_required",
      resolved_root_count: null,
    };
  }
  const availability = access.mode === "global"
    ? describeBlindContextAvailability(cfg.blindContextRoots)
    : describeKeyScopedBlindContextAvailability(cfg.blindContextRoots, access.roots);
  return {
    files_enabled: availability.enabled,
    files_reason: availability.reason,
    resolved_root_count: availability.resolvedRootCount,
  };
}

function buildListModelsStructuredContent(models: readonly string[], capability: AskFilesCapability): ListModelsStructuredContent {
  return {
    models: models.map((id) => ({ id, description: strengthHint(id) })),
    ask_capabilities: capability,
  };
}

function parseSemverTriplet(raw: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverTriplets(
  left: readonly [number, number, number],
  right: readonly [number, number, number]
): number {
  for (let i = 0; i < left.length; i++) {
    if (left[i] === right[i]) continue;
    return left[i]! < right[i]! ? -1 : 1;
  }
  return 0;
}

function supportsStructuredListModelsContent(userAgent: string | null | undefined): boolean {
  if (!userAgent) return true;
  const match = /\bm5-cli\/([^\s]+)/.exec(userAgent);
  if (!match) return true;
  const version = parseSemverTriplet(match[1]!);
  if (!version) return false;
  return compareSemverTriplets(version, STRUCTURED_LIST_MODELS_MIN_M5_CLIENT_VERSION) >= 0;
}

function renderListModelsText(content: ListModelsStructuredContent): string {
  const lines =
    content.models.length === 0
      ? ["No models are available to this key."]
      : ["Models available to you:", ...content.models.map((model) => `- ${model.id} — ${model.description}`)];
  lines.push(
    "",
    "Current ask.files capability:",
    `files_enabled: ${content.ask_capabilities.files_enabled}`,
    `files_reason: ${content.ask_capabilities.files_reason}`,
    `resolved_root_count: ${content.ask_capabilities.resolved_root_count === null ? "null" : content.ask_capabilities.resolved_root_count}`
  );
  return lines.join("\n");
}

const ADOPTION_REPORT_DESCRIPTION =
  "Record one content-free M5 adoption observation for the private operator dashboard. " +
  "Use this when an eligible task was completed, refused, failed, or could not even attempt M5; " +
  "report missing M5 tool and missing/auth-unavailable credentials distinctly. After the daily retained-row cap, valid reports are aggregated as telemetry; this is non-fatal and does not affect inference availability, and only that telemetry write should not be retried until the next UTC day. Ask, code_loop, model access, and owner usage continue normally. Never include task text, output, paths, repositories, or identifiers.";

type AdoptionReportRejectionReason =
  | "invalid_report"
  | "telemetry_rate_limited"
  | "storage_unavailable";

type AdoptionReportResponse = {
  accepted: boolean;
  telemetry_recorded: boolean;
  retention: AdoptionEvidenceRetention | "dropped";
  inference_availability: "unaffected";
  reason?: AdoptionReportRejectionReason | "telemetry_daily_cap";
  retry_telemetry?: "next_utc_day";
  diagnostic?: AdoptionEvidenceParseError;
};

function rejectAdoptionReport(reason: AdoptionReportRejectionReason, diagnostic?: AdoptionEvidenceParseError): {
  text: string;
  isError: true;
  structuredContent: AdoptionReportResponse;
} {
  return {
    text: `Adoption telemetry was not recorded (${reason}); M5 inference availability is unaffected.`,
    isError: true,
    structuredContent: {
      accepted: false,
      telemetry_recorded: false,
      retention: "dropped",
      inference_availability: "unaffected",
      reason,
      ...(diagnostic ? { diagnostic } : {}),
    },
  };
}

function acceptAdoptionReport(retention: AdoptionEvidenceRetention): {
  text: string;
  isError: false;
  structuredContent: AdoptionReportResponse;
} {
  return retention === "aggregated"
    ? {
        text: "Adoption telemetry aggregated after the daily retained-row cap; only this telemetry write should not be retried until the next UTC day. M5 inference availability is unaffected; ask, code_loop, model access, and owner usage continue normally.",
        isError: false,
        structuredContent: {
          accepted: true,
          telemetry_recorded: true,
          retention,
          inference_availability: "unaffected",
          reason: "telemetry_daily_cap",
          retry_telemetry: "next_utc_day",
        },
      }
    : {
        text: "Accepted.",
        isError: false,
        structuredContent: {
          accepted: true,
          telemetry_recorded: true,
          retention,
          inference_availability: "unaffected",
        },
      };
}

/**
 * The gateway needs this narrow transport classifier before its finally block emits per-request
 * telemetry. It intentionally recognizes only a parseable `tools/call` envelope by exact name;
 * normal MCP methods and every other tool retain their ordinary access/request logging.
 */
export function isAdoptionEvidenceToolCall(rawBody: string): boolean {
  try {
    const message = JSON.parse(rawBody) as JsonRpcRequest;
    if (!message || typeof message !== "object" || Array.isArray(message) || message.method !== "tools/call") return false;
    const params = message.params;
    return Boolean(
      params &&
      typeof params === "object" &&
      !Array.isArray(params) &&
      (params as { name?: unknown }).name === "record_adoption_evidence"
    );
  } catch {
    return false;
  }
}

/**
 * Static tool catalogue. inputSchemas are fixed; the *visible model set* is conveyed at call
 * time (list_models) and enforced server-side (ask), not by mutating these schemas. The
 * owner-agent code_loop_* tools (#116) are appended only for a real minted owner key carrying
 * agent or admin scope — everyone else never sees them in tools/list.
 */
function toolDefs(principal: McpPrincipal, cfg: HomeserverConfig, userAgent?: string | null, clientFeatures: readonly string[] = []): McpToolDef[] {
  const filesCapability = askFilesCapability(principal, cfg);
  const base: McpToolDef[] = [
    TOKENIZE_TOOL,
    {
      name: "list_models",
      description:
        "List the local models THIS key is permitted to use, each with a one-line strength hint, " +
        "plus the live call-time ask.files capability state for this request. Use model_status for a non-inference residency and limit observation.",
      inputSchema: { type: "object", properties: {}, required: [] },
      outputSchema: LIST_MODELS_OUTPUT_SCHEMA,
    },
    {
      name: "model_status",
      description: "Observe one granted model's residency, live content-blind slot/queue occupancy (including this caller's direct slot/queue counts; async image worker jobs excluded; guests do not see owner queue depth, global counts, or per-model activity), and this caller's configured limits without loading a model or running inference. A resident model is loaded, not necessarily generating: only activity.state says active, idle or unknown (owner keys; activity is null for guests, and for a model that is not loaded and has no admitted request), and unknown never means free. Neither residency nor activity says that it is safe to start an experiment. Loadability, swap cost and protection remain unknown when not proven.",
      inputSchema: { type: "object", properties: { model: { type: "string" } }, required: ["model"], additionalProperties: false },
    },
    {
      name: "ask",
      description: ASK_DESCRIPTION,
      _meta: { [ASK_FILES_META_KEY]: filesCapability },
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string", description: "one of the available model ids (see list_models)" },
          prompt: { type: "string", description: "the task / question for the model" },
          traffic_purpose: { type: "string", enum: ["organic", "evaluation", "synthetic"], description: "Purpose fixed before execution; omission remains unknown." },
          system: { type: "string", description: "optional system instruction" },
          max_tokens: { type: "number", description: "optional cap on the completion length" },
          response_format: {
            type: "object",
            description: "optional OpenAI output format; JSON formats request grammar-constrained decoding from the backend",
            oneOf: [
              { properties: { type: { enum: ["text", "json_object"] } }, required: ["type"] },
              {
                properties: {
                  type: { const: "json_schema" },
                  json_schema: {
                    type: "object",
                    properties: {
                      name: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
                      schema: { type: "object" },
                      strict: { type: "boolean" },
                    },
                    required: ["name", "schema"],
                  },
                },
                required: ["type", "json_schema"],
              },
            ],
          },
          output_profile: {
            type: "string",
            enum: [COMPLETE_WITHIN_BUDGET_PROFILE],
            description:
              "optional bounded-output profile that prioritizes completing every requested section/structure within max_tokens",
          },
          require_resident: {
            type: "boolean",
            description:
              "optional: when true, re-check the backend running snapshot after admission (holding the slot) immediately before forwarding and fail closed with _meta.m5_code='not_resident' (unbilled, no backend chat call) unless the model is currently ready",
          },
          temperature: { type: "number", minimum: 0, maximum: 2, description: "sampling temperature" },
          top_p: { type: "number", minimum: 0, maximum: 1, description: "nucleus sampling probability" },
          top_k: { type: "integer", minimum: 0, description: "top-k cutoff; 0 disables it in llama.cpp" },
          min_p: { type: "number", minimum: 0, maximum: 1, description: "min-p cutoff; 0 disables it" },
          delegator_model_id: {
            type: "string",
            description:
              "optional actual known cloud delegator model id for savings accounting; omit when unknown, never guess",
          },
          // #487: advertised only when the gateway can honour it (keyed exposure fingerprint key).
          ...(isKeyedExposureFingerprintAvailable() ? {
            content_capture: {
              type: "string",
              enum: [CONTENT_CAPTURE_NONE],
              description:
                `optional per-call opt-out (${CONTENT_CAPTURE_OPT_OUT_CONTRACT}): 'none' stores metadata only — no prompt or ` +
                "completion text in owner logs, ledger excerpts or harvest datasets; echoed as _meta.content_capture='suppressed'",
            },
          } : {}),
          ...(principal.tier === "owner" ? {
            include_reasoning: { type: "boolean", default: false,
              description: "OWNER-ONLY opt-in: return native reasoning_content separately (up to 16384 UTF-8 bytes). Does not request a generated explanation or change reasoning effort; absent backend data stays null." },
          } : {}),
          // An ask-scope key reads server-side files only with an explicit grant (INFER-524).
          ...(principal.tier === "owner" && principal.scope === "ask" && !filesCapability.files_enabled ? {} : {
            files: {
              type: "array",
              items: { type: "string" },
              description:
                "OWNER-ONLY: absolute paths on the box, expanded server-side into the prompt as " +
                "local context (allow-listed roots only; see HOMESERVER_BLIND_CONTEXT_ROOTS). A " +
                "guest key supplying this is rejected, never silently ignored.",
            },
          }),
        },
        required: ["model", "prompt"],
      },
      outputSchema: principal.tier === "owner" ? ASK_OWNER_OUTPUT_SCHEMA : ASK_OUTPUT_SCHEMA,
    },
  ];
  const askDef = base.find((tool) => tool.name === "ask")!;
  base.push({
    name: "ask_batch",
    description: ASK_BATCH_DESCRIPTION,
    _meta: { [ASK_FILES_META_KEY]: filesCapability },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: ASK_BATCH_MAX_TASKS,
          description: `1–${ASK_BATCH_MAX_TASKS} independent ask calls; each item takes the ask tool's arguments (set content_capture on the batch, not on single tasks)`,
          // INFER-533: the opt-out is confirmed for the whole batch only, so the item schema does
          // not advertise a per-task content_capture (the batch-level property below carries it).
          items: withoutProperty(askDef.inputSchema, "content_capture"),
        },
        ...(isKeyedExposureFingerprintAvailable() ? {
          content_capture: {
            type: "string",
            enum: [CONTENT_CAPTURE_NONE],
            description: "optional opt-out applied to every task (same contract as ask.content_capture)",
          },
        } : {}),
      },
      required: ["tasks"],
    },
    outputSchema: ASK_BATCH_OUTPUT_SCHEMA,
  });
  if (isAdoptionReporter(principal)) {
    base.push({
      name: "record_adoption_evidence",
      description: ADOPTION_REPORT_DESCRIPTION,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          harness: { type: "string", enum: ["claude", "codex_cli", "codex_app", "pi", "direct_cli", "evaluation_runner"] },
          execution_mode: { type: "string", enum: ["ask", "code_loop", "delegate"] },
          traffic_purpose: { type: "string", enum: ["organic", "evaluation", "synthetic"] },
          result: { type: "string", enum: ["completed", "refused", "failed", "not_attempted"] },
          deterministic_check: { type: "string", enum: ["pass", "fail", "not_run"] },
          reviewer_usefulness: { type: "string", enum: ["pass", "partial", "redo", "wrong", "not_reported"] },
          fallback_reason: { type: "string", enum: ["none", "m5_tool_missing", "m5_auth_unavailable", "m5_unreachable", "m5_busy", "m5_refused", "local_result_unusable", "other_known"] },
          eligible_opportunities: { type: "integer", minimum: 0, maximum: 10_000 },
        },
        required: ["harness", "execution_mode", "traffic_purpose", "result", "deterministic_check", "reviewer_usefulness", "fallback_reason", "eligible_opportunities"],
      },
    });
  }
  if (askJobsAvailable(principal, cfg) && advertiseAskJobs(principal, userAgent, clientFeatures)) base.push(...askJobToolDefs(askDef));
  if (isCodeLoopOwner(principal)) base.push(...(codeLoopToolDefs() as McpToolDef[]));
  // INFER-594: owner-only read-only host observer snapshot; invisible to everyone else.
  // Like the job tools, it is left out of the catalogue for installed m5-cli clients on an ask key
  // (closed tool set) unless they opt in with `X-M5-Client-Features: host-snapshot`; still callable.
  if (isHostSnapshotReader(principal) && advertiseOptionalOwnerTool(principal, userAgent, clientFeatures, HOST_SNAPSHOT_CLIENT_FEATURE)) {
    base.push(HOST_SNAPSHOT_TOOL as McpToolDef);
  }
  return base;
}

// ─── Model strength hints (substring-matched against the live model ids) ───────────────

/**
 * One-line capability hint per model. Matched on substrings of the model key so it survives
 * minor id/version drift (qwen3-coder-next-80b-mlx etc.) without a hardcoded id list.
 */
function strengthHint(modelKey: string): string {
  const k = modelKey.toLowerCase();
  if (k === "qwen4-35b-a3b-loom") return "general; the standard choice for Qwen 4: fastest variant, JSON schemas; for long multi-turn chats (up to 128K) use qwen4-35b-a3b";
  if (k === "qwen4-35b-a3b") return "general; Qwen 4 on llama.cpp, for long multi-turn chats (up to 128K) and what the standard variant refuses";
  if (k.includes("vibethinker")) return "verifiable math, code, and STEM reasoning";
  if (k.includes("coder")) return "best for hard agentic coding";
  if (k.includes("mellum")) return "very fast, simple code completions";
  if (k.includes("gemma")) return "general / multimodal-capable";
  if (k.includes("qwen3") || k.includes("a3b")) return "general";
  return "general";
}

/**
 * The model ids this principal may use.
 *   • Scoped key (non-empty allow-list): the allow-list IS the grant and is authoritative —
 *     return it directly. We do NOT gate on what listModels() currently reports as loaded,
 *     so a friend always sees exactly the models their key was issued for (and the matching
 *     `ask` enforcement is purely allow-list based, so the two never disagree).
 *   • Open key (empty allow-list = ordinary chat models): fall back to the live catalogue.
 */
async function visibleModels(principal: McpPrincipal, cfg: HomeserverConfig): Promise<string[]> {
  const allow = principal.modelAllowList;
  const configured = cfg.systemOneModels;
  if (allow.length > 0) return allow.filter((id) => !isSystemOneDecisionModel(id, configured) && !isEmbeddingModel(id));
  // INFER-574: an open key never sees a grant-only model.
  return (await listModels()).map((m) => m.key)
    .filter((id) => !isSystemOneDecisionModel(id, autoExcludedModels(cfg)) && !isEmbeddingModel(id));
}

// ─── Shared metered chat path (used by BOTH the MCP `ask` tool and, ideally, /v1) ──────

export interface RunChatArgs {
  model: string;
  messages: Array<{ role: string; content: string }>;
  /** Exact caller-authored task before optional blind-context expansion (#257). */
  exposureTaskText?: string;
  maxTokens: number;
  delegatorModelId?: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  reasoningEffort?: "low";
  /** Explicit caller format, validated before the shared metered path. Omitted by default. */
  responseFormat?: ResponseFormat;
  /** Expose native reasoning only when true AND the authenticated caller is owner-tier. */
  includeReasoning?: boolean;
  /** Owner-only bounded client label for `GET /admin/admission` (INFER-663). */
  client?: string | null;
  /**
   * #33: an already-ADMITTED LearningTaskContract Hugin request stamp, when the caller has one —
   * threaded straight through to the ledger write's evidence-identity derivation (lane "mcp-ask"),
   * exactly like `DelegationTask.learningTaskStamp` on the delegate lane. NOT YET reachable from
   * the public MCP `ask` tool (see mcp.ts's `ask` inputSchema / callTool "ask" branch, which have
   * no stamp intake or LearningTaskContract admission of their own): the `ask` tool is a plain
   * metered call with no pre-declared task type and no idempotent-admission surface today, so
   * wiring in real stamp INTAKE (schema field, `validateHuginRequestStamp`, principal binding) is
   * a distinct, larger follow-up — filed separately rather than bolted on here. This field exists
   * so the write-site derivation is in place and directly unit-testable now, the same "ready but
   * dormant until a real caller supplies one" shape the delegate lane had between #28 and #32.
   */
  learningTaskStamp?: HuginRequestStamp;
  trafficPurpose?: ExecutionTrafficPurpose;
  /** #487: "suppressed" records metadata only in the owner log and capability ledger. */
  contentCapture?: ContentCapture;
  /** ask_batch: aborted when the client has gone; passed to admission and re-checked before dispatch. */
  abortSignal?: AbortSignal;
  /** Plain ask (INFER-352): aborted when the client has gone; re-checked before dispatch only. */
  clientClosed?: AbortSignal;
  /** ask_batch: re-checked after admission, before dispatch; false rolls the item back unbilled. */
  stillAuthorized?: () => boolean;
  /**
   * INFER-575: final synchronous deadline/abort gate checked immediately before `fetch`, after
   * credential lookup and request-body serialization.
   */
  beforeDispatch?: () => boolean;
  /**
   * INFER-648: when true, re-check the backend running snapshot after admission (holding the slot)
   * immediately before forwarding upstream and fail closed unbilled if the model is not ready.
   */
  requireResident?: boolean;
  /**
   * INFER-638: an async-job task. Its busy refusals are retried inside the job and reported in the
   * job's results, not answered to a client, so they stay out of the admission busy counts.
   */
  admissionInternal?: boolean;
}

export type RunChatResult =
  | {
      ok: true;
      requestId?: string;
      text: string;
      totalTokens: number;
      finishReason: string | null;
      truncated: boolean | null;
      usage: AskUsageMetadata;
      feedbackHandle?: string;
      reasoning?: AskReasoning;
    }
  | {
      ok: false;
      requestId?: string;
      backoff?: { scope: "key_model"; retry_after_seconds: number; unavailable_until: string };
      code:
        | "credits_exhausted"
        | "rate_limited"
        | "server_busy"
        | "model_temporarily_unavailable"
        | "insufficient_memory"
        | "memory_admission_unavailable"
        | "m5_memory_busy"
        | "model_not_allowed"
        | "invalid_request"
        | "not_resident"
        | "upstream_error"
        | "client_closed"
        | "invalid_api_key";
      message: string;
      /** Present when the gateway knows how long the caller should wait before retrying. */
      retryAfterSeconds?: number;
      /** Machine-readable backpressure cause for server_busy rejections. */
      busyReason?: BusyReason;
      /** Sanitized backend failure detail; never contains the backend error or URL. */
      reason?: BackendFailureReason;
      /** Trust boundary that produced a sanitized reason. */
      layer?: "model_backend";
      /** Explicit retry guidance for classified transient backend failures. */
      retryable?: boolean;
      /** Present for quota rejections; excludes key identity and other consumers' usage. */
      quota?: AskQuotaFailureDetail;
      traceOutcome: string;
      traceErrorClass: string;
    };

export type AskQuotaFailureDetail = QuotaFailureDetail;

/**
 * Machine-readable cause for a failed `ask`, sent in the MCP result's `_meta` (#349, #357). The
 * text content stays the human sentence; a caller must not have to parse it to learn whether a
 * retry can help. `_meta` is used, not `structuredContent`, because `ask` declares an output shape
 * for successful calls and strict MCP clients validate `structuredContent` against it.
 * `retryable` is omitted when the gateway cannot tell (an upstream model error).
 */
const ASK_FAILURE_RETRYABLE: Partial<Record<Extract<RunChatResult, { ok: false }>["code"], boolean>> = {
  server_busy: true,
  model_temporarily_unavailable: true,
  rate_limited: true,
  insufficient_memory: true,
  memory_admission_unavailable: false,
  m5_memory_busy: true,
  credits_exhausted: false,
  model_not_allowed: false,
  invalid_request: false,
  not_resident: false,
  client_closed: true,
  invalid_api_key: false,
};

export function askFailureMeta(failure: Extract<RunChatResult, { ok: false }>): Record<string, unknown> {
  const retryable = failure.retryable ?? (failure.reason !== undefined ? true : ASK_FAILURE_RETRYABLE[failure.code]);
  return {
    m5_code: failure.code,
    ...(failure.requestId === undefined ? {} : { request_id: failure.requestId }),
    ...(failure.backoff === undefined ? {} : { backoff: failure.backoff }),
    ...(failure.reason === undefined ? {} : { reason: failure.reason }),
    ...(failure.layer === undefined ? {} : { layer: failure.layer }),
    ...(retryable === undefined ? {} : { retryable }),
    ...(failure.retryAfterSeconds === undefined ? {} : { retry_after_seconds: failure.retryAfterSeconds }),
    ...(failure.busyReason === undefined ? {} : { busy_reason: failure.busyReason }),
    ...(failure.quota === undefined ? {} : { quota: failure.quota }),
  };
}

function isAskTokenLimitTruncation(result: Extract<RunChatResult, { ok: true }>): boolean {
  return result.truncated === true && result.finishReason === ASK_TRUNCATION_FINISH_REASON;
}

function askTruncationWarningText(partialText: string): string {
  const prefix = [
    `WARNING: The model response was truncated at the token limit (finish_reason=${ASK_TRUNCATION_FINISH_REASON}).`,
    "This partial response was metered, and any retry is a new billable call.",
    "",
    "Partial response follows:",
  ].join("\n");
  return partialText.length > 0 ? `${prefix}\n\n${partialText}` : prefix;
}

function toAskStructuredContent(
  model: string,
  result: Extract<RunChatResult, { ok: true }>
): {
  model: string;
  text: string;
  finish_reason: string | null;
  truncated: boolean | null;
  metered: true;
  feedback_handle?: string;
  reasoning_content?: string | null;
  reasoning_truncated?: boolean | null;
  usage: {
    prompt_tokens: number | null;
    completion_tokens: number | null;
    total_tokens: number | null;
    reasoning_tokens: number | null;
    cache_creation_input_tokens: number | null;
    cache_read_input_tokens: number | null;
  };
} {
  return {
    model,
    text: result.text,
    ...(result.reasoning === undefined ? {} : {
      reasoning_content: result.reasoning.content, reasoning_truncated: result.reasoning.truncated,
    }),
    finish_reason: result.finishReason,
    truncated: result.truncated,
    metered: true,
    ...(result.feedbackHandle ? { feedback_handle: result.feedbackHandle } : {}),
    usage: {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.totalTokens,
      reasoning_tokens: result.usage.reasoningTokens,
      cache_creation_input_tokens: result.usage.cacheCreationInputTokens,
      cache_read_input_tokens: result.usage.cacheReadInputTokens,
    },
  };
}

function badRequestTrace(): McpTraceOverride {
  return { traceOutcome: "bad_request", traceErrorClass: "invalid_request_error" };
}

function genericToolErrorTrace(): McpTraceOverride {
  return { traceOutcome: "error", traceErrorClass: "mcp_tool_error" };
}

/**
 * Run a non-streaming chat completion through the SAME metered spine as
 * /v1/chat/completions — credit reserve → quota → admission → upstream fetch → reconcile —
 * but returning a structured result instead of writing to a ServerResponse. This is the
 * single helper the MCP `ask` tool calls so credit accounting and the model allow-list are
 * enforced identically, with no self-HTTP-call and no logic duplication of the reserve/
 * reconcile invariants (which live in keystore.ts and are reused verbatim here).
 *
 * Billing invariant (mirrors handleChatProxy): a failed / non-2xx upstream call charges
 * NOTHING — reconcile(reserve → 0).
 */
export async function runChatCompletion(
  principal: McpPrincipal,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  inflight: { inc: (alias: string) => void; dec: (alias: string) => void; current: (alias: string) => number },
  args: RunChatArgs,
  hostMemoryAdmission?: HostMemoryAdmissionDeps,
  failureBackoff?: ModelFailureBackoff,
): Promise<RunChatResult> {
  // Wall clock for the whole metered attempt — covers pre-admission rejections too, so every
  // request_log row (success OR failure) carries a real total_ms.
  const attemptStart = Date.now();
  const inferenceRequestId = randomUUID();

  // C3 / M1: canonicalize the user-supplied model into a label SAFE for /metrics + request_log
  // BEFORE any exit path, EXACTLY as the HTTP route does (canonicalizeModelTrusted). A known
  // catalogue id (or allow-list entry) is preserved; an arbitrary/secret string collapses to
  // "unknown" (never the raw value). Used for recordRequest() + recordRequestLog() on every path.
  const canonModel = canonicalizeModelTrusted(args.model, principal.modelAllowList);

  /**
   * M2: a pre-admission `ask` exit (model_not_allowed / credits_exhausted / rate_limited /
   * admission reject) must STILL emit one inference request_log row (route "/mcp/ask") with the
   * failing outcome — mirroring how the HTTP path logs these from its finally block — so a failed
   * ask is never invisible behind the transport's HTTP 200. Best-effort; never throws.
   */
  const logInferenceFailure = (status: number, outcome: string, errorClass: string, admission: string): void => {
    if (cfg.requestLog !== "on") return;
    recordRequestLog({
      requestId: inferenceRequestId,
      alias: principal.alias,
      tier: principal.tier,
      keyHash: principal.keyHash,
      model: canonModel ?? "none",
      route: MCP_INFERENCE_ROUTE,
      status,
      outcome,
      errorClass,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      queueWaitMs: null,
      ttftMs: null,
      totalMs: Date.now() - attemptStart,
      admission,
    });
  };

  // (1) Model allow-list (empty = all), and grant-only models only for keys that name them (INFER-574).
  if ((principal.modelAllowList.length > 0 && !principal.modelAllowList.includes(args.model)) ||
      grantOnlyDenied(args.model, cfg.grantOnlyModels, principal.modelAllowList)) {
    // Mirror the HTTP path: outcome="forbidden" (lctx.outcome set at gateway.ts ~395/410).
    // recordRequest emits the metric so the rejection appears in homeserver_requests_total.
    recordRequest({
      model: canonModel,
      outcome: "forbidden",
      tier: principal.tier,
      promptTokens: null,
      completionTokens: null,
      durationMs: Date.now() - attemptStart,
      creditsCharged: null,
    });
    logInferenceFailure(403, "forbidden", "model_not_allowed", "n/a");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "model_not_allowed",
      message: `Your API key is not permitted to use model '${args.model}'. Allowed: ${principal.modelAllowList.join(", ")}.`,
      traceOutcome: "forbidden",
      traceErrorClass: "model_not_allowed",
    };
  }
  if (isSystemOneDecisionModel(args.model, cfg.systemOneModels)) {
    logInferenceFailure(400, "bad_request", "model_not_allowed", "n/a");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "model_not_allowed",
      message: "Decision models use POST /v1/systemone instead of MCP ask.",
      traceOutcome: "bad_request",
      traceErrorClass: "model_not_allowed",
    };
  }
  if (isEmbeddingModel(args.model)) {
    logInferenceFailure(400, "bad_request", "model_not_allowed", "n/a");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "model_not_allowed",
      message: "Embedding models use POST /v1/embeddings instead of MCP ask.",
      traceOutcome: "bad_request",
      traceErrorClass: "model_not_allowed",
    };
  }
  // INFER-694: for a Loom entry this adds the compiled `constraint` next to the format.
  const formatFields: Record<string, unknown> = args.responseFormat === undefined ? {} : { response_format: args.responseFormat };
  const loomRefusal = prepareLoomRequest(args.model, formatFields, loomConstraintIds(cfg, args.model));
  if (loomRefusal !== null) {
    logInferenceFailure(400, "bad_request", "invalid_request_error", "n/a");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "invalid_request",
      message: loomRefusal.message,
      traceOutcome: "bad_request",
      traceErrorClass: "invalid_request_error",
    };
  }

  const backoff = failureBackoff?.observe(args.model);
  if (backoff !== null && backoff !== undefined) {
    recordRequest({ model: canonModel, outcome: "model_temporarily_unavailable", tier: principal.tier,
      promptTokens: null, completionTokens: null, durationMs: Date.now() - attemptStart, creditsCharged: 0 });
    logInferenceFailure(503, "model_temporarily_unavailable", "model_temporarily_unavailable", "n/a");
    return { ok: false, requestId: inferenceRequestId, code: "model_temporarily_unavailable",
      message: "Repeated backend failures paused this key/model briefly; wait until the retry time. The underlying cause is not established.",
      retryable: true, retryAfterSeconds: backoff.retry_after_seconds,
      backoff: { scope: "key_model", retry_after_seconds: backoff.retry_after_seconds, unavailable_until: backoff.unavailable_until },
      traceOutcome: "model_temporarily_unavailable", traceErrorClass: "model_temporarily_unavailable" };
  }

  // Estimate cost: prompt chars/4 + the (capped) completion reservation.
  const promptChars = args.messages.reduce((s, m) => s + m.content.length, 0);
  const estTokens = Math.ceil(promptChars / 4)
    + reservationMaxTokens(cfg, args.model, args.maxTokens, maxTokensTier(principal));

  // (2)+(3) Lifetime credit cap and quota (RPM / TPM / daily), reserved together in one SQLite
  // transaction (INFER-531): a quota refusal or a store fault never leaves a credit debit behind,
  // so no compensating refund write is needed. On success the quota reservation handle (M1) lets
  // recordUsage() reconcile the exact admitted event + daily delta, correct under concurrency.
  const reserved = reserveCreditsAndQuota({
    keyHash: principal.keyHash,
    creditLimit: principal.creditLimit,
    alias: principal.alias,
    limits: principal.limits,
    estTokens,
  });
  if (!reserved.ok && reserved.reason === "credits") {
    // Mirror the HTTP path exactly: status=402, outcome="credits_exhausted"
    // (gateway.ts ~371-373). The HTTP path does NOT call recordRateLimited here — it relies
    // solely on recordRequest via the finally block. We emit both to match the intent: the
    // metric surfaces as a named outcome in homeserver_requests_total.
    recordRequest({
      model: canonModel,
      outcome: "credits_exhausted",
      tier: principal.tier,
      promptTokens: null,
      completionTokens: null,
      durationMs: Date.now() - attemptStart,
      creditsCharged: null,
    });
    logInferenceFailure(402, "credits_exhausted", "credits_exhausted", "n/a");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "credits_exhausted",
      message: "Your credit budget is exhausted. Contact the operator for more credits.",
      traceOutcome: "credits_exhausted",
      traceErrorClass: "credits_exhausted",
    };
  }
  if (!reserved.ok) {
    const q = reserved.decision;
    recordRateLimited("quota");
    logInferenceFailure(429, "rate_limited", "rate_limit_exceeded", "n/a");
    const failure = describeQuotaFailure(q, estTokens, principal);
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "rate_limited",
      message: failure.message,
      retryAfterSeconds: q.retryAfterSeconds,
      quota: failure.quota,
      traceOutcome: "rate_limited",
      traceErrorClass: "rate_limit_exceeded",
    };
  }
  let creditReserved = reserved.creditReserved;
  const releaseReserve = (): void => {
    if (creditReserved) {
      reconcileCredits(principal.keyHash!, estTokens, 0);
      creditReserved = false;
    }
  };
  const q = reserved.decision;
  const reservation: QuotaReservation = q.reservation;

  // INFER-525: one rollback for an item that never ran. Attempts BOTH reconciliations even if
  // the first throws (e.g. SQLITE_BUSY) and records a failed refund without content. INFER-533:
  // a failed refund is logged with the safe class of the fault that made the item not run, under
  // the same request id, so an operator can tie the two together.
  const rollbackUnrun = (cause: string): void => {
    // Content-free recovery detail: request id, key alias, the reserved token estimate and cause.
    const detail = { request_id: inferenceRequestId, alias: principal.alias, reserved_tokens: estTokens, cause };
    try {
      releaseReserve();
    } catch (error) {
      console.warn("ask rollback: credit refund failed", { ...detail, reason: error instanceof Error ? error.name : "unknown" });
    }
    try {
      // INFER-575: an undispatched busy/memory refusal inside an async ask job must not consume
      // the key's RPM window during automatic retries.
      if (args.admissionInternal === true && (cause === "server_busy" || cause === "insufficient_memory" || cause === "m5_memory_busy")) {
        releaseQuotaReservation(reservation);
      } else {
        recordUsage(principal.alias, 0, Date.now(), reservation);
      }
    } catch (error) {
      console.warn("ask rollback: quota reconciliation failed", { ...detail, reason: error instanceof Error ? error.name : "unknown" });
    }
  };

  // (4) Admission (owner preempts guest on the serial GPU).
  let release: () => void;
  try {
    release = await controller.acquire({
      lane: principal.tier as Lane,
      requestedModel: args.model,
      keyMaxParallel: principal.maxParallel,
      keyInflight: inflight.current(principal.alias),
      keyId: principal.alias,
      route: "ask",
      client: principal.tier === "owner" ? (args.client ?? null) : null,
      ...(principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}),
      ...(args.admissionInternal === true ? { internalRetry: true } : {}),
    }, args.abortSignal);
  } catch (err) {
    if (err instanceof AdmissionCancelled) {
      // INFER-525: the batch's client left while this item queued — drop the queue entry and
      // roll back every reservation, exactly like a busy refusal; nothing ran or is billed.
      rollbackUnrun("client_closed");
      logInferenceFailure(499, "client_closed", "client_closed", "n/a");
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "client_closed",
        message: "Not run: the client disconnected while this task waited for admission.",
        traceOutcome: "client_closed",
        traceErrorClass: "client_closed",
      };
    }
    // M1: roll back the credit and daily reservations — this request never ran, so it must not
    // consume the caller's budget (both attempted even if one write fails).
    rollbackUnrun(err instanceof AdmissionRejected ? "server_busy" : faultClass(err));
    if (err instanceof AdmissionRejected) {
      // Mirror the HTTP path: an admission reject (503 busy) increments the per-lane rejection
      // counter and logs a content-blind "/mcp/ask" busy row.
      recordAdmissionRejection(principal.tier);
      logInferenceFailure(503, "busy", "server_busy", "busy");
      const busyReason = toBusyReason(err.reason);
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "server_busy",
        message: err.clientMessage ?? busyMessage(busyReason, err.retryAfterSeconds),
        retryAfterSeconds: err.retryAfterSeconds,
        ...(busyReason === undefined ? {} : { busyReason }),
        traceOutcome: "busy",
        traceErrorClass: "server_busy",
      };
    }
    throw err;
  }

  // #350: whole-host memory admission before anything that could make llama-swap start a model.
  // A refusal releases the slot and rolls back the credit/quota reservations exactly like the
  // server_busy path above; the call never ran, so it is not billed or recorded as a delegation.
  let startLease: StartLease | null = null;
  // INFER-648: check that the target model is currently ready in the backend running snapshot
  // while holding the admission slot, failing closed unbilled with no chat request otherwise.
  const ensureResidentBeforeDispatch = async (): Promise<RunChatResult | null> => {
    if (args.requireResident !== true) return null;
    const clientLeft = (): RunChatResult => {
      startLease?.release();
      release();
      rollbackUnrun("client_closed");
      logInferenceFailure(499, "client_closed", "client_closed", "admitted");
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "client_closed",
        message: "Not run: the client disconnected before the residency check completed.",
        traceOutcome: "client_closed",
        traceErrorClass: "client_closed",
      };
    };
    const callerGone = (): boolean => args.abortSignal?.aborted === true || args.clientClosed?.aborted === true;
    if (callerGone()) return clientLeft();
    let resident = false;
    try {
      const running = await getRunningSnapshot(args.abortSignal);
      resident = running.some((candidate) =>
        candidate.state === "ready" && (candidate.model === args.model || candidate.model === canonModel));
    } catch {
      if (callerGone()) return clientLeft();
      startLease?.release();
      release();
      rollbackUnrun("upstream_unavailable");
      recordRequest({
        model: canonModel,
        outcome: "upstream_unavailable",
        tier: principal.tier,
        promptTokens: null,
        completionTokens: null,
        durationMs: Date.now() - attemptStart,
        creditsCharged: 0,
      });
      logInferenceFailure(502, "upstream_unavailable", "upstream_unavailable", "admitted");
      const backendFailure = BACKEND_FAILURE_DESCRIPTORS.upstream_connection_failed;
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "upstream_error",
        message: backendFailure.message,
        reason: backendFailure.reason,
        layer: "model_backend",
        retryable: true,
        retryAfterSeconds: cfg.busyRetryAfterSeconds,
        traceOutcome: "upstream_unavailable",
        traceErrorClass: "upstream_unavailable",
      };
    }
    if (resident) return null;
    startLease?.release();
    release();
    rollbackUnrun("not_resident");
    recordRequest({
      model: canonModel,
      outcome: "not_resident",
      tier: principal.tier,
      promptTokens: null,
      completionTokens: null,
      durationMs: Date.now() - attemptStart,
      creditsCharged: null,
    });
    logInferenceFailure(409, "not_resident", "not_resident", "admitted");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "not_resident",
      message: "The requested model is not currently resident; request was not forwarded and no credits were charged.",
      retryable: false,
      traceOutcome: "not_resident",
      traceErrorClass: "not_resident",
    };
  };
  if (
    args.requireResident === true &&
    hostMemoryAdmission !== undefined &&
    hostMemoryAdmissionActive(cfg.hostMemoryAdmission) &&
    args.abortSignal?.aborted !== true &&
    args.clientClosed?.aborted !== true
  ) {
    // Avoid allocating a start lease or misclassifying a cold model as a memory refusal.
    const notResident = await ensureResidentBeforeDispatch();
    if (notResident !== null) return notResident;
  }
  if (hostMemoryAdmission !== undefined) {
    const { rejection: memoryRejection, lease } = await admitHostMemoryWithLease(cfg.hostMemoryAdmission, args.model, hostMemoryAdmission, canonModel)
      .catch((err: unknown) => {
        release();
        rollbackUnrun(faultClass(err));
        throw err;
      });
    startLease = lease;
    if (memoryRejection !== null) {
      release();
      if (args.admissionInternal !== true) controller.recordRejection("memory_admission");
      rollbackUnrun(memoryRejection.code);
      recordRequest({
        model: canonModel,
        outcome: "memory_refused",
        tier: principal.tier,
        promptTokens: null,
        completionTokens: null,
        durationMs: Date.now() - attemptStart,
        creditsCharged: null,
      });
      logInferenceFailure(503, "memory_refused", memoryRejection.code, "admitted");
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: memoryRejection.code,
        message: memoryRejection.message,
        ...(memoryRejection.retryAfterSeconds === null ? {} : { retryAfterSeconds: memoryRejection.retryAfterSeconds }),
        traceOutcome: "memory_refused",
        traceErrorClass: memoryRejection.code,
      };
    }
  }

  // INFER-525 review: a batch item that waited in the admission queue must not reach the backend
  // (or bill) once its client has disconnected. Roll back exactly like a busy refusal.
  if (args.abortSignal?.aborted === true || args.clientClosed?.aborted === true) {
    startLease?.release();
    release();
    rollbackUnrun("client_closed");
    logInferenceFailure(499, "client_closed", "client_closed", "admitted");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "client_closed",
      message: "Not run: the client disconnected while this task waited for admission.",
      traceOutcome: "client_closed",
      traceErrorClass: "client_closed",
    };
  }

  // OWNER-ONLY full request log. Strictly owner-tier AND a real minted key (keyHash !== null) —
  // EXCLUDES legacy static admins, and NEVER logs guests. See owner-log.ts.
  // Owner-own content gate: the owner's minted-key traffic only (NOT guests, NOT legacy/implicit
  // admin). This independently gates the usage-telemetry delegation write below; full logging
  // also requires the global switch through shouldCaptureOwnerContent.
  const isOwnerContent = principal.tier === "owner" && principal.keyHash !== null;
  // Unlike the raw owner log, the content-blind exposure digest covers every owner-tier MCP
  // ingress. Otherwise a legacy/implicit owner call could later be misclassified as a fresh exam.
  const isOwnerExposure = principal.tier === "owner";
  const ownerLog = shouldCaptureOwnerContent(cfg.ownerRequestLog, principal);
  const callStart = Date.now();

  // INFER-525 (Codex round 5): the exposure fingerprint is recorded only once dispatch has
  // started (below), so an item refused by the final authorization check leaves no exposure row,
  // and no database write sits between that check and dispatch.
  const recordExposure = (): void => {
    if (!isOwnerExposure) return;
    recordMessageTaskExposuresBestEffort({
      messages: args.exposureTaskText !== undefined
        ? [{ role: "user", content: args.exposureTaskText }]
        : args.messages,
      lane: "mcp-ask",
      modelId: canonModel,
      harnessId: "mcp-ask",
      // #487: a suppressed call records only a keyed fingerprint (never an unkeyed digest).
      ...(args.contentCapture === "suppressed" ? { contentCapture: "suppressed" as const } : {}),
    });
  };

  let authorizedNow = true;
  // INFER-533: a lookup fault is refused like a revoked key, but its refund cause says which it was.
  let unauthorizedCause = "invalid_api_key";
  try {
    authorizedNow = args.stillAuthorized === undefined || args.stillAuthorized();
  } catch (error) {
    authorizedNow = false;
    unauthorizedCause = "authorization_lookup_failed";
    // Recorded whether or not the refund below succeeds; content-free (no exception text).
    console.warn("ask authorization re-check failed", {
      request_id: inferenceRequestId, alias: principal.alias, cause: unauthorizedCause,
      reason: error instanceof Error ? error.name : "unknown",
    });
  }
  if (!authorizedNow) {
    startLease?.release();
    release();
    rollbackUnrun(unauthorizedCause);
    logInferenceFailure(401, "auth_failed", "invalid_api_key", "admitted");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "invalid_api_key",
      message: "Not run: this key, its scope or its file grant changed while this task waited for admission.",
      traceOutcome: "auth_failed",
      traceErrorClass: "invalid_api_key",
    };
  }
  // INFER-648: final post-admission residency check with no further awaits before dispatch.
  const notResident = await ensureResidentBeforeDispatch();
  if (notResident !== null) return notResident;
  // Serialize before the final synchronous deadline gate so a job deadline crossed during
  // credential lookup or body serialization still rolls back unbilled before fetch (INFER-575).
  const requestBody = JSON.stringify({
    model: args.model,
    messages: args.messages,
    max_tokens: args.maxTokens,
    ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
    ...(args.topP !== undefined ? { top_p: args.topP } : {}),
    ...(args.topK !== undefined ? { top_k: args.topK } : {}),
    ...(args.minP !== undefined ? { min_p: args.minP } : {}),
    ...(args.reasoningEffort !== undefined ? { reasoning_effort: args.reasoningEffort } : {}),
    ...formatFields,
  });
  if (args.beforeDispatch !== undefined && !args.beforeDispatch()) {
    startLease?.release();
    release();
    rollbackUnrun("job_stopped");
    logInferenceFailure(499, "client_closed", "job_stopped", "admitted");
    return {
      ok: false,
      requestId: inferenceRequestId,
      code: "client_closed",
      message: "Not run: the job stopped before dispatch.",
      traceOutcome: "client_closed",
      traceErrorClass: "client_closed",
    };
  }
  inflight.inc(principal.alias);
  // Content-blind concurrency gauge: increment on admission acquire, decrement on release (finally).
  inflightInc(principal.tier);
  // C2 (HIGH): actualTokens stays 0 until the call RESOLVES with a 2xx. If the upstream throws
  // (timeout / connection reset) the finally reconciles credits + the quota estimate to ZERO —
  // a failed request is never billed.
  let actualTokens = 0;
  let completedResult: Extract<RunChatResult, { ok: true }> | undefined;
  const energyHandle = energyMeter()?.begin();
  // M2: carries the classified upstream failure kind so the finally / request_log row records
  // the distinct outcome + status label (upstream_unavailable → 502 / upstream_timeout → 504)
  // instead of collapsing both into the generic "error"/502. Mirrors the HTTP path's lctx.
  let upstreamFailureKind: "upstream_unavailable" | "upstream_timeout" | "upstream_busy" | null = null;
  // M3: metrics breakdown, populated only on a successful completion (finally records it).
  let metricPrompt: number | null = null;
  let metricCompletion: number | null = null;
  try {
    const upstreamPromise = dispatchHoldingLease(startLease, () => fetch(`${cfg.lmStudioBaseUrl}/chat/completions`, backendInit({
      method: "POST",
      headers: { "content-type": "application/json", ...currentTraceHeaders() },
      // #8: a single completion only — the MCP path never forwards an `n` parameter, so it cannot
      // be abused for GPU amplification / credit under-reservation.
      body: requestBody,
      signal: AbortSignal.timeout(cfg.callTimeoutMs),
    }, cfg.callTimeoutMs)));
    // INFER-352: dispatchHoldingLease ends the lease on the backend's HTTP answer; a failed call keeps it.
    // Dispatch has been initiated: record the exposure before awaiting the result, so it is
    // still recorded when the upstream call later fails.
    try {
      recordExposure();
    } catch (error) {
      // Never orphan the in-flight request: the recorder is best-effort and handles its own
      // SQLite errors; anything escaping it is logged content-free and the call proceeds.
      console.warn("ask exposure record failed", { request_id: inferenceRequestId, reason: error instanceof Error ? error.name : "unknown" });
      // Codex round 7: a dispatched task must never look covered when its capture did not land.
      noteTaskExposureCaptureFailure();
    }
    const upstream = await upstreamPromise;
    // INFER-640: match HTTP /v1/chat/completions — 503/429 is retryable backpressure, not a
    // hard backend crash. Drop the body unread and do not trip failureBackoff.
    if (upstream.status === 503 || upstream.status === 429) {
      void upstream.body?.cancel().catch(() => undefined);
      upstreamFailureKind = "upstream_busy";
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "server_busy",
        message: busyMessage("upstream_busy", cfg.busyRetryAfterSeconds),
        retryAfterSeconds: cfg.busyRetryAfterSeconds,
        busyReason: "upstream_busy",
        retryable: true,
        traceOutcome: "upstream_unavailable",
        traceErrorClass: "server_busy",
      };
    }
    const text = await upstream.text();

    if (upstream.status >= 500) failureBackoff?.recordFailure(args.model, "upstream_http_error");
    if (upstream.status >= 400) {
      // No successful completion ⇒ no credit charge (actualTokens stays 0).
      if (upstream.status === 404 || /model.*not.*found/i.test(text)) {
        return {
          ok: false,
          requestId: inferenceRequestId,
          code: "upstream_error",
          message: `The model '${args.model}' does not exist or is not loaded.`,
          traceOutcome: "bad_request",
          traceErrorClass: "invalid_request_error",
        };
      }
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "upstream_error",
        message: `Upstream model error (HTTP ${upstream.status}).`,
        traceOutcome: "error",
        traceErrorClass: "upstream_error",
      };
    }

    // INFER-343: same served-identity contract as the HTTP relay. `ask` reports the requested
    // roster ID (never the backend's raw name), so a response whose `model` neither equals it
    // nor is a declared alias is rejected rather than relabelled. An absent `model` is allowed.
    const askIdentity = reconcileCompletionIdentity(text, identitySubject(cfg.servedModelIdentity, canonModel, args.model), cfg.servedModelAliases, cfg.servedModelIdentity);
    if (askIdentity.kind === "mismatch_shadow") {
      const metricRosterId = rosterIdentityOf(canonModel);
      if (metricRosterId !== null) recordServedModelMismatchShadow(metricRosterId);
    }
    if (askIdentity.kind === "mismatch") {
      actualTokens = 0;
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "upstream_error",
        message: "The model backend served a model identity that does not match the requested model; the response was withheld and no credits were charged.",
        traceOutcome: "error",
        traceErrorClass: "upstream_model_mismatch",
      };
    }

    // Recheck tier at the shared helper boundary; never mix reasoning into final text or logs.
    const includeReasoning = args.includeReasoning === true && principal.tier === "owner";
    let parsed: ReturnType<typeof parseAskChatResponse>;
    try {
      parsed = parseAskChatResponse(text, { includeReasoning, promptChars });
      actualTokens = parsed.actualTokens;
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof InvalidAskResponse)) throw error;
      // A malformed envelope may contain reasoning bytes. Never reflect it as a final answer
      // or persist it in owner logs; this failed call is reconciled to zero as other failures are.
      actualTokens = 0;
      return { ok: false, requestId: inferenceRequestId, code: "upstream_error", message: "The model backend returned an invalid chat response.",
        traceOutcome: "error", traceErrorClass: "upstream_error" };
    }
    const { content, reasoning, usage: usageMetadata, finishReason, truncated } = parsed;
    const { promptTokens, completionTokens } = usageMetadata;
    metricPrompt = promptTokens;
    metricCompletion = completionTokens;
    // C3 / M1: the model label is canonModel (computed once at the top via canonicalizeModelTrusted,
    // EXACTLY as the HTTP path does) — a trusted catalogue/allow-list id or "unknown"/"none", never a
    // raw user string. No second per-path canonicalization here.
    if (ownerLog) {
      const latencyMs = Date.now() - callStart;
      const tokPerSec =
        completionTokens !== null && latencyMs > 0 ? completionTokens / (latencyMs / 1000) : null;
      recordOwnerRequest({
        alias: principal.alias,
        model: args.model,
        route: "mcp",
        messagesJson: JSON.stringify(args.messages),
        completion: content,
        promptTokens,
        completionTokens,
        latencyMs,
        tokPerSec,
        outcome: "ok",
        ...(args.contentCapture === "suppressed" ? { contentCapture: "suppressed" as const } : {}),
      });
    }
    failureBackoff?.recordSuccess(args.model);
    completedResult = {
      ok: true,
      requestId: inferenceRequestId,
      text: content,
      totalTokens: actualTokens,
      finishReason,
      truncated,
      usage: usageMetadata,
      ...(reasoning === undefined ? {} : { reasoning }),
    };
    return completedResult;
  } catch (err) {
    // R6 (graceful degradation): the upstream fetch threw — connection refused/reset (backend
    // down) or the AbortSignal timeout fired (slow / cold-loading backend). Map it to a structured
    // upstream_error tool result instead of letting it propagate to the gateway's top-level 500.
    // actualTokens is still 0, so the finally below reconciles credits + quota to ZERO (C2 — a
    // failed call is never billed) and records the failure row (status 502, errorClass
    // upstream_error). A non-upstream error is NOT masked: re-throw so a real logic bug surfaces.
    const kind = classifyUpstreamError(err);
    if (kind === "upstream_timeout") {
      const backendFailure = BACKEND_FAILURE_DESCRIPTORS.upstream_timeout;
      // M2: set the failure kind so the finally / request_log row records the distinct 504 label.
      failureBackoff?.recordFailure(args.model, "upstream_timeout");
      upstreamFailureKind = "upstream_timeout";
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "upstream_error",
        message: backendFailure.message,
        reason: backendFailure.reason,
        layer: "model_backend",
        retryable: true,
        retryAfterSeconds: cfg.busyRetryAfterSeconds,
        traceOutcome: "upstream_timeout",
        traceErrorClass: "upstream_timeout",
      };
    }
    if (kind === "upstream_unavailable") {
      const backendFailure = BACKEND_FAILURE_DESCRIPTORS.upstream_connection_failed;
      // M2: set the failure kind so the finally / request_log row records the distinct 502 label.
      failureBackoff?.recordFailure(args.model, "upstream_unavailable");
      upstreamFailureKind = "upstream_unavailable";
      return {
        ok: false,
        requestId: inferenceRequestId,
        code: "upstream_error",
        message: backendFailure.message,
        reason: backendFailure.reason,
        layer: "model_backend",
        retryable: true,
        retryAfterSeconds: cfg.busyRetryAfterSeconds,
        traceOutcome: "upstream_unavailable",
        traceErrorClass: "upstream_unavailable",
      };
    }
    throw err;
  } finally {
    const energy = energyHandle === undefined ? null : await energyMeter()?.finish(energyHandle) ?? null;
    release();
    inflight.dec(principal.alias);
    inflightDec(principal.tier);
    // M1: reconcile the exact admitted quota event + daily delta via the reservation handle.
    // Codex round 7: quota and credit reconciliation are attempted independently, so a failed
    // quota write never skips the credit reconciliation (and vice versa).
    try {
      recordUsage(principal.alias, actualTokens, Date.now(), reservation);
    } catch (error) {
      console.error("ask quota reconciliation failed", { request_id: inferenceRequestId, alias: principal.alias, reason: error instanceof Error ? error.name : "unknown" });
    }
    let creditsCharged = 0;
    if (principal.keyHash !== null) {
      try {
        if (creditReserved) reconcileCredits(principal.keyHash, estTokens, actualTokens);
        else recordCreditUsage(principal.keyHash, actualTokens);
        creditsCharged = actualTokens;
      } catch (error) {
        console.error("ask credit reconciliation failed", { request_id: inferenceRequestId, alias: principal.alias, reason: error instanceof Error ? error.name : "unknown" });
      }
    }
    const totalMs = Date.now() - callStart;
    const ok = actualTokens > 0;
    // M2: map the classified upstream failure kind to distinct outcome/status labels so the
    // request_log row mirrors the HTTP path (upstream_unavailable→502, upstream_timeout→504)
    // rather than collapsing both into the generic "error"/502.
    const failOutcome = upstreamFailureKind === "upstream_busy"
      ? "upstream_unavailable"
      : (upstreamFailureKind ?? "error");
    const failStatus = upstreamFailureKind === "upstream_timeout"
      ? 504
      : upstreamFailureKind === "upstream_busy"
        ? 503
        : 502;
    const failErrorClass = upstreamFailureKind === "upstream_busy"
      ? "server_busy"
      : (upstreamFailureKind ?? "upstream_error");
    // M3: feed the MCP call into the SAME Prometheus counters as /v1/chat/completions so token +
    // credit totals increment for MCP traffic too. C3/M1: canonModel is the canonicalized label.
    recordRequest({
      model: canonModel,
      outcome: ok ? "ok" : failOutcome,
      tier: principal.tier,
      promptTokens: metricPrompt,
      completionTokens: metricCompletion,
      durationMs: totalMs,
      creditsCharged,
    });
    // Durable CONTENT-BLIND request_log row for the MCP `ask` INFERENCE surface (best-effort; never
    // throws). M3: route is "/mcp/ask" — the DISTINCT inference label, so this row never conflates
    // with the outer "/mcp" transport row the gateway writes. Mirrors the HTTP path so the owner's
    // fleet queries cover MCP traffic too. ttft_ms is null — the `ask` tool is non-streaming. No
    // content is ever written here.
    if (cfg.requestLog === "on") {
      recordRequestLog({
        requestId: inferenceRequestId,
        alias: principal.alias,
        tier: principal.tier,
        keyHash: principal.keyHash,
        model: canonModel ?? "none",
        route: MCP_INFERENCE_ROUTE,
        status: ok ? 200 : failStatus,
        outcome: ok ? "ok" : failOutcome,
        errorClass: ok ? null : failErrorClass,
        promptTokens: metricPrompt,
        completionTokens: metricCompletion,
        totalTokens: ok ? actualTokens : null,
        queueWaitMs: null,
        ttftMs: null,
        totalMs,
        admission: "admitted",
        energyKwh: energy?.energyKwh,
        energyShareMs: energy?.shareMs,
      });
    }

    // Owner usage telemetry → capability ledger (RQ6/RQ7 dataset). Record the owner's own ask as a
    // task-typed delegation so the real Claude→local offload channel self-measures by task type.
    // SCOPE: ADMITTED owner asks only — this lives in the post-admission finally, so pre-admission
    // rejections (model_not_allowed / credits_exhausted / rate_limited / busy) are deliberately NOT
    // recorded as delegations: they never ran inference, and counting non-runs would skew the usage
    // distribution. Those rejections are still captured content-blind in request_log. Owner-tier +
    // minted-key ONLY (mirrors owner-log) — guest content is never excerpted. Usage-only: outcome
    // "unverified" (no verifier on the ask path) / "error"+infra on upstream failure → these rows
    // never feed capability VERDICT math. Best-effort; never breaks a request.
    if (isOwnerContent) {
      try {
        const askPrompt =
          args.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n") ||
          args.messages.map((m) => m.content).join("\n");
        const taskType = classifyTask(askPrompt).taskType;
        // #202: MCP `ask` is the primary real Claude→M5 offload path, but unlike /delegate it
        // historically never evaluated delegate policy. Evaluate the exact same evidence rule in
        // forced SHADOW mode and persist the decision only in the content-blind cost trace below.
        // This is deliberately annotation-only even if a future global policy is `enforce`: the MCP
        // caller already selected a local model, so changing this response path would be a material
        // routing behavior change rather than the requested evidence collection.
        const delegatePolicy = evaluateDelegatePolicy({
          taskType,
          modelId: args.model,
          verifierName: null,
          hasVerifier: false,
          source: "mcp-ask",
          explicitModelOverride: true,
          policy: cfg.policy,
          delegatePolicy: { ...cfg.delegatePolicy, mode: "shadow" },
        });
        const tokPerSec =
          ok && metricCompletion !== null && totalMs > 0 ? metricCompletion / (totalMs / 1000) : null;
        // #33: reuse PR #32's exact derivation (orchestrator.ts's deriveEvidenceIdentity), tagged
        // with THIS lane's own identity ("mcp-ask") so an mcp-ask row can never be mistaken for (or
        // copy) a delegate/delegate-shadow/code-loop row's config identity. `args.learningTaskStamp`
        // is `undefined` for every real caller today (see the RunChatArgs field doc) — landing the
        // same null/legacy identity unstamped callers have always landed, never a fabricated one.
        const evidenceIdentity = await deriveEvidenceIdentity(args.learningTaskStamp, args.model, "mcp-ask");
        const ledgerId = recordDelegation({
          taskType,
          modelId: args.model,
          prompt: askPrompt,
          outcome: ok ? "unverified" : "error",
          errorClass: ok ? null : "infra",
          latencyMs: totalMs,
          ttftMs: null,
          promptTokens: metricPrompt,
          completionTokens: metricCompletion,
          tokPerSec,
          source: "mcp-ask",
          keyAlias: principal.alias,
          evidenceIdentity,
          ...(args.contentCapture === "suppressed" ? { contentCapture: "suppressed" as const } : {}),
        });
        const feedbackOwner = executionFeedbackOwner(principal);
        if (feedbackOwner && completedResult) {
          try {
            const handle = bindExecutionFeedback({
              ledgerId,
              owner: feedbackOwner,
              surface: "ask",
              trafficPurpose: args.trafficPurpose ?? "unknown",
              outputAvailable: completedResult.truncated === false && completedResult.text.length > 0,
            });
            if (handle) completedResult.feedbackHandle = handle;
          } catch {
            // Keep independent cost telemetry and completed output intact if this overlay fails.
            console.error("[execution-feedback] ask binding failed; completed output preserved");
          }
        }
        if (cfg.delegationCostLog === "on") {
          tryRecordDelegationCost(
            buildDelegationCostTrace({
              taskType,
              localModelId: args.model,
              delegated: true,
              escalated: false,
              outcome: ok ? "unverified" : "error",
              metrics:
                metricPrompt !== null && metricCompletion !== null
                  ? { promptTokens: metricPrompt, completionTokens: metricCompletion }
                  : null,
              ledgerId,
              keyAlias: principal.alias,
              source: "mcp-ask",
              // #83: keep caller-stamped and configured-default separate (see the matching
              // orchestrator.ts attachCostTrace comment) so the cost row records provenance
              // instead of merging them before buildDelegationCostTrace ever sees them.
              delegatorModelId: args.delegatorModelId ?? null,
              defaultDelegatorModelId: cfg.defaultDelegatorModelId,
              premiumBaselineModelId: cfg.premiumBaselineModelId,
              m5MarginalUsdPerMTok: cfg.m5MarginalUsdPerMTok,
              m5AmortizedUsdPerMTok: cfg.m5AmortizedUsdPerMTok,
              delegatePolicyMode: delegatePolicy?.mode,
              delegatePolicyAction: delegatePolicy?.action,
            })
          );
        }
      } catch (err) {
        // Never let a telemetry write break the request.
        console.error("[mcp-ask] delegation ledger write failed (ignored):", err);
      }
    }
  }
}

// ─── tools/call dispatch ───────────────────────────────────────────────────────────────

interface ToolCallContext {
  principal: McpPrincipal;
  cfg: HomeserverConfig;
  controller: AdmissionController;
  gatewayRequestId: string;
  userAgent: string | null;
  /** Owner-only bounded client label for `GET /admin/admission` (INFER-663); never copied into async jobs. */
  client?: string | null;
  learningTaskCapabilityEpoch: LearningTaskCapabilityEpoch;
  /** #350 whole-host memory admission readers; absent in tests that predate it (feature then inert). */
  hostMemoryAdmission?: HostMemoryAdmissionDeps;
  inflight: { inc: (alias: string) => void; dec: (alias: string) => void; current: (alias: string) => number };
  /**
   * INFER-352: aborted when this /mcp POST's client has gone. Checked after memory admission by
   * `ask` and `tokenize`, so a departed caller never cold-starts a model.
   */
  clientClosed?: AbortSignal;
  /** #487: transport-level `X-Content-Capture: none` on this /mcp POST (validated by the gateway). */
  contentCapture?: ContentCapture;
  /** Aborted when the client connection closes before the response is written (ask_batch stops starting tasks). */
  signal?: AbortSignal;
  /**
   * INFER-573: an async job task's credential re-check (grant and key by identity, scope and tier
   * unchanged). Also run after admission, immediately before dispatch.
   */
  jobStillAuthorized?: () => boolean;
  /** INFER-575: final synchronous deadline/abort check immediately before fetch. */
  jobBeforeDispatch?: () => boolean;
  /** INFER-573: this gateway instance's async job store; absent = job tools unavailable. */
  askJobs?: AskJobStoreHandle;
  /** INFER-573: features the client opted into with `X-M5-Client-Features` (e.g. "ask-jobs"). */
  clientFeatures?: readonly string[];
}

/** A tools/call result: a text content block + isError flag. Never throws for a tool error. */
async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolCallContext
): Promise<{ text: string; isError: boolean; structuredContent?: unknown; meta?: Record<string, unknown>; trace?: McpTraceOverride; release?: () => void }> {
  if (name === "tokenize") return runTokenize(args, ctx);
  if (name === "ask_batch") return runAskBatch(args, ctx);
  if (isAskJobToolName(name)) return runAskJobTool(name, args, ctx);
  // INFER-594: a non-reader falls through to the byte-identical unknown-tool error below.
  if (name === HOST_SNAPSHOT_TOOL_NAME && isHostSnapshotReader(ctx.principal)) {
    // The slot is held until the HTTP response has been sent (released by the tools/call handler).
    // The exact credential (key, OAuth grant, current scope) is re-checked before the read and
    // again before the result is returned: a revocation or narrowing mid-request withholds host data.
    const problem = hostSnapshotArgumentProblem(args);
    if (problem !== null) return problem;
    if (!hostSnapshotStillAuthorized(ctx.principal)) return HOST_SNAPSHOT_REVOKED;
    if (clientGone(ctx.clientClosed)) return HOST_SNAPSHOT_GONE;
    const release = acquireHostSnapshotSlot();
    if (release === null) return HOST_SNAPSHOT_BUSY;
    try {
      const out = await readHostSnapshot(args);
      if (!hostSnapshotStillAuthorized(ctx.principal)) {
        release();
        return HOST_SNAPSHOT_REVOKED;
      }
      if (clientGone(ctx.clientClosed)) {
        release();
        return HOST_SNAPSHOT_GONE;
      }
      return { ...out, release };
    } catch (error) {
      release();
      throw error;
    }
  }
  if (name === "list_models") {
    const models = await visibleModels(ctx.principal, ctx.cfg);
    const structuredContent = buildListModelsStructuredContent(
      models,
      askFilesCapability(ctx.principal, ctx.cfg)
    );
    return {
      text: renderListModelsText(structuredContent),
      isError: false,
      ...(supportsStructuredListModelsContent(ctx.userAgent) ? { structuredContent } : {}),
    };
  }

  if (name === "model_status") {
    if (Object.keys(args).length !== 1 || typeof args["model"] !== "string") {
      return { text: "model_status requires one model identifier.", isError: true, trace: badRequestTrace() };
    }
    const model = args["model"];
    const excluded = isSystemOneDecisionModel(model, ctx.cfg.systemOneModels) || isEmbeddingModel(model);
    const granted = ctx.principal.modelAllowList.length > 0;
    const denied = () => ({ text: "This model is not available to this key.", isError: true,
      meta: { m5_code: "model_not_allowed", retryable: false },
      trace: { traceOutcome: "forbidden", traceErrorClass: "model_not_allowed" } });
    if (excluded || (granted && !ctx.principal.modelAllowList.includes(model)) ||
        grantOnlyDenied(model, ctx.cfg.grantOnlyModels, ctx.principal.modelAllowList)) return denied();
    let residency: "resident" | "not_resident" | "unknown" | "unavailable";
    let diagnosticCode: "backend_observation_unavailable" | undefined;
    // Per-model activity is owner-only, like occupancy.model_in_flight, so guests cause no probe.
    const seesActivity = ctx.principal.tier === "owner";
    let activitySource: ActivitySampleSource | null = null;
    try {
      const observed = (await listModels()).find((candidate) => candidate.key === model);
      if (!granted && observed === undefined) return denied();
      let entries: RunningSnapshotEntry[];
      if (seesActivity) {
        const snapshot = await getRunningSnapshotWithActivity(undefined, { onlyModel: model });
        activitySource = snapshot;
        entries = snapshot.running;
      } else entries = await getRunningSnapshot();
      const running = entries.find((candidate) => candidate.model === model);
      // Not-ready is not evidence of free memory: loading/unloading may still
      // hold resources. Only a ready entry or an absent running entry is decisive.
      residency = observed === undefined ? "unknown"
        : running === undefined ? "not_resident" : running.state === "ready" ? "resident" : "unknown";
    } catch (error) {
      // Preserve the failed source, never backend messages, locators or commands.
      if (!(error instanceof Error)) throw error;
      diagnosticCode = "backend_observation_unavailable";
      console.warn("Model status observation unavailable", { reason: diagnosticCode });
      if (!granted && !getTrustedCatalogue().has(model)) {
        return { text: "Model observation is unavailable; no residency or loadability is established.",
          isError: true, meta: { m5_code: "upstream_error" }, trace: genericToolErrorTrace() };
      }
      residency = "unavailable";
    }
    const backoff = modelFailureBackoffFor(ctx.controller, ctx.principal).observe(model);
    const occupancy = ctx.controller.callerOccupancy(
      ctx.principal.keyHash !== null ? ctx.principal.alias : undefined,
      model,
      ctx.principal.tier === "owner" ? "owner" : "guest",
    );
    const nowMs = Date.now();
    const activity = classifyModelActivity(
      activitySamplesFor(activitySource, model, occupancy.model_in_flight, nowMs), nowMs);
    // A model that is not loaded has nothing to be active or idle, unless the gateway is starting it.
    const showActivity = seesActivity && (residency !== "not_resident" || activity.state === "active");
    const modelOutputLimit = maxTokensLimitForModel(ctx.cfg, model);
    const defaultMaxOutputTokens = Math.min(Math.max(Math.floor(ctx.cfg.perRequestMaxTokens), 1), modelOutputLimit);
    const maxOutputTokens = Math.max(Math.floor(maxTokensTier(ctx.principal) === "owner"
      ? Math.max(modelOutputLimit, Number.isFinite(ctx.cfg.ownerMaxTokens) ? ctx.cfg.ownerMaxTokens : modelOutputLimit)
      : modelOutputLimit), 1);
    const structuredContent = {
      model, checked_at: new Date().toISOString(), source: "backend_catalogue_running_snapshot",
      residency, inference: "not_checked", loadable_now: "unknown", swap_cost_ms: null, protected: "unknown",
      activity: !showActivity ? null : {
        state: activity.state, reason: activity.reason, coverage: activity.coverage, active_count: activity.activeCount,
        observed_at: activity.observedAtMs === null ? null : new Date(activity.observedAtMs).toISOString(),
      },
      occupancy,
      limits: {
        scope: quotaScopeForPrincipal(ctx.principal),
        rpm: { limit: ctx.principal.limits.rpm, window: "60s", zero_means: "blocked" },
        tpm: { limit: ctx.principal.limits.tpm, window: "60s", zero_means: "unlimited" },
        daily_tokens: { limit: ctx.principal.limits.dailyTokenBudget, window: "utc_day", zero_means: "unlimited" },
        max_parallel: ctx.principal.maxParallel,
        default_max_output_tokens: defaultMaxOutputTokens,
        max_output_tokens: maxOutputTokens,
        rpm_counts_failed_upstream: true, token_usage_reconciled: true, quota_rejections_counted: false,
      },
      backoff: backoff === null ? null : { scope: "key_model", retry_after_seconds: backoff.retry_after_seconds, unavailable_until: backoff.unavailable_until },
      ...(diagnosticCode === undefined ? {} : { diagnostic_code: diagnosticCode }),
    };
    return { text: JSON.stringify(structuredContent), isError: false, structuredContent };
  }

  if (name === "record_adoption_evidence" && isAdoptionReporter(ctx.principal)) {
    // Reserve the transient slot before parsing. Invalid/content-bearing reports are deliberately
    // correlation-log-suppressed too, so they must not become an invisible unbounded flood.
    if (!allowAdoptionEvidenceReportForPrincipal(ctx.principal.keyHash!)) {
      return rejectAdoptionReport("telemetry_rate_limited");
    }
    const parsed = parseAdoptionEvidence(args);
    if (!parsed.ok) {
      return rejectAdoptionReport("invalid_report", parsed.error);
    }
    try {
      return acceptAdoptionReport(recordAdoptionEvidenceWithOutcome(parsed.value));
    } catch {
      // Do not expose a database path, rate state, or driver diagnostic in the tool response.
      return rejectAdoptionReport("storage_unavailable");
    }
  }

  if (name === "ask") {
    const captureArgument = parseContentCaptureArgument(args["content_capture"]);
    if (!captureArgument.ok) {
      return { text: captureArgument.message, isError: true, trace: badRequestTrace() };
    }
    const contentCapture = combineContentCapture(ctx.contentCapture ?? "default", captureArgument.capture);
    if (contentCapture === "suppressed" && !isKeyedExposureFingerprintAvailable()) {
      return {
        text: "content_capture 'none' is not available on this gateway (exposure fingerprint key not provisioned); nothing was run.",
        isError: true,
        meta: { m5_code: "content_capture_unavailable", retryable: false },
        trace: badRequestTrace(),
      };
    }
    // Echo the honoured opt-out on every ask outcome so a caller can verify it was applied.
    const captureMeta: Record<string, unknown> = contentCapture === "suppressed"
      ? { content_capture: CONTENT_CAPTURE_SUPPRESSED }
      : {};
    let responseFormat: ResponseFormat = undefined;
    if (args["response_format"] !== undefined) {
      const parsed = parseResponseFormat(args["response_format"], "response_format");
      if (!parsed.ok) {
        return { text: parsed.message, isError: true, trace: badRequestTrace() };
      }
      responseFormat = parsed.value;
    }
    const includeReasoning = args["include_reasoning"];
    if (includeReasoning !== undefined && typeof includeReasoning !== "boolean") {
      return { text: "'include_reasoning' must be a boolean.", isError: true, trace: badRequestTrace() };
    }
    if (includeReasoning === true && ctx.principal.tier !== "owner") {
      return { text: "'include_reasoning' requires an owner-tier API key.", isError: true,
        meta: { m5_code: "route_not_allowed", retryable: false },
        trace: { traceOutcome: "forbidden", traceErrorClass: "route_not_allowed" } };
    }
    const requireResident = args["require_resident"];
    if (requireResident !== undefined && typeof requireResident !== "boolean") {
      return { text: "'require_resident' must be a boolean.", isError: true, trace: badRequestTrace() };
    }
    const normalized = normalizeAskArgs(args, COMPLETE_WITHIN_BUDGET_PROFILE);
    if (!normalized.ok) {
      return { text: normalized.message, isError: true, trace: badRequestTrace() };
    }
    const {
      model,
      prompt,
      system,
      outputProfile,
      delegatorModelId,
      trafficPurpose,
      files,
      temperature,
      topP,
      topK,
      minP,
    } = normalized.value;

    // #128 (blind-context delegation): `files` is OWNER-TIER ONLY, enforced HERE — the earliest
    // point in the request that has BOTH the resolved principal tier (ctx.principal, set by the
    // gateway's resolvePrincipal before the /mcp dispatch) AND the tool-specific `files` argument
    // (only visible once we're inside the `ask` branch of tools/call — the outer JSON-RPC dispatch
    // never inspects per-tool params). A guest key carrying `files` is NEVER silently ignored: it
    // is rejected before any credit reservation / quota / admission work runs, using the same
    // OpenAI-shaped error vocabulary (errors.ts) as the rest of the gateway.
    const filesAccess = askFilesAccess(ctx.principal);
    if (files !== undefined && files.length > 0 && filesAccess === null) {
      const env = makeError("route_not_allowed", {
        message: ctx.principal.scope === "ask"
          ? "File attachments ('files') are not available to this ask-scope key (no file-root grant)."
          : "File attachments ('files') require an owner-tier API key. This key is 'guest'.",
      });
      return {
        text: env.body.error.message,
        isError: true,
        trace: { traceOutcome: "forbidden", traceErrorClass: "route_not_allowed" },
      };
    }

    // Cap max_tokens at the per-request ceiling (floor at 1; owner-tier explicit: ownerMaxTokens).
    const requested = typeof args["max_tokens"] === "number" ? (args["max_tokens"] as number) : null;
    const maxTokens = clampMaxTokensForModel(ctx.cfg, model, requested, maxTokensTier(ctx.principal));

    let promptWithContext = prompt;
    if (files !== undefined && files.length > 0) {
      const blindCfg: BlindContextConfig = {
        roots: ctx.cfg.blindContextRoots,
        maxFileBytes: ctx.cfg.blindContextMaxFileBytes,
        maxTotalBytes: ctx.cfg.blindContextMaxTotalBytes,
        ...(filesAccess?.mode === "key" ? { keyRoots: filesAccess.roots } : {}),
      };
      const expansion = expandBlindContext(files, blindCfg);
      if (!expansion.ok) {
        return { text: expansion.error.message, isError: true, trace: badRequestTrace() };
      }
      promptWithContext = `${expansion.text}\n\n${prompt}`;
    }

    const messages: Array<{ role: string; content: string }> = [];
    const effectiveSystem = outputProfile === COMPLETE_WITHIN_BUDGET_PROFILE
      ? [system, COMPLETE_WITHIN_BUDGET_SYSTEM].filter((part): part is string => part !== undefined && part !== "").join("\n\n")
      : system;
    if (effectiveSystem !== undefined && effectiveSystem !== "") {
      messages.push({ role: "system", content: effectiveSystem });
    }
    messages.push({ role: "user", content: promptWithContext });

    const r = await runChatCompletion(ctx.principal, ctx.cfg, ctx.controller, ctx.inflight, {
      model,
      messages,
      exposureTaskText: prompt,
      ...(includeReasoning === true ? { includeReasoning: true } : {}),
      ...(requireResident === true ? { requireResident: true } : {}),
      ...(responseFormat !== undefined ? { responseFormat } : {}),
      trafficPurpose,
      maxTokens,
      delegatorModelId,
      temperature,
      topP,
      topK,
      minP,
      ...(contentCapture === "suppressed" ? { contentCapture } : {}),
      ...(ctx.client === undefined ? {} : { client: ctx.client }),
      ...(ctx.signal === undefined ? {} : { abortSignal: ctx.signal }),
      ...(ctx.clientClosed === undefined ? {} : { clientClosed: ctx.clientClosed }),
      // Only the async job runner sets jobStillAuthorized (see runAskJob's callTool).
      ...(ctx.jobStillAuthorized === undefined ? {} : { admissionInternal: true }),
      ...(ctx.jobBeforeDispatch === undefined ? {} : { beforeDispatch: ctx.jobBeforeDispatch }),
      // Final pre-dispatch check (Codex rounds 6–7): a batch item, and any ask carrying key-granted
      // attachments, re-checks its exact credential; the latter also re-checks the grant is unchanged.
      ...(ctx.signal !== undefined || ctx.jobStillAuthorized !== undefined || (filesAccess?.mode === "key" && files !== undefined && files.length > 0) ? {
        // A lookup that throws propagates, so the refund cause can tell it from a revoked key.
        stillAuthorized: () => (ctx.jobStillAuthorized !== undefined ? ctx.jobStillAuthorized() : askBatchCredentialStillValid(ctx.principal))
          && (filesAccess?.mode !== "key" || files === undefined || files.length === 0
            || JSON.stringify(getKeyFileRootsByHash(ctx.principal.keyHash)) === JSON.stringify(filesAccess.roots)),
      } : {}),
      reasoningEffort:
        outputProfile === COMPLETE_WITHIN_BUDGET_PROFILE && supportsReasoningEffort(model)
          ? "low"
          : undefined,
    }, ctx.hostMemoryAdmission, modelFailureBackoffFor(ctx.controller, ctx.principal));
    if (r.ok) {
      const structuredContent = toAskStructuredContent(model, r);
      if (isAskTokenLimitTruncation(r)) {
        return {
          text: askTruncationWarningText(r.text),
          isError: true,
          structuredContent,
          ...(contentCapture === "suppressed" ? { meta: captureMeta } : {}),
        };
      }
      const successMeta = { ...(r.requestId === undefined ? {} : { request_id: r.requestId }), ...captureMeta };
      return { text: r.text, isError: false, structuredContent,
        ...(Object.keys(successMeta).length === 0 ? {} : { meta: successMeta }) };
    }
    return {
      text: r.message,
      isError: true,
      meta: { ...askFailureMeta(r), ...captureMeta },
      trace: { traceOutcome: r.traceOutcome, traceErrorClass: r.traceErrorClass },
    };
  }

  // Owner-only code_loop_* tools (#116). The gate is re-checked here (not just at tools/list): a
  // NON-owner calling one falls THROUGH to the byte-identical unknown-tool error below — the tool
  // is invisible, never "forbidden" (which would leak its existence). Maintenance mode is read
  // from the live admission snapshot so an explicit evaluation window refuses a start.
  if (isCodeLoopToolName(name) && isCodeLoopOwner(ctx.principal)) {
    const out = await handleCodeLoopTool(
      name,
      args,
      ctx.cfg,
      () => ctx.controller.snapshot().maintenanceMode === true,
      {
        authenticatedPrincipalId: ctx.principal.alias,
        feedbackOwner: executionFeedbackOwner(ctx.principal),
        authentication: "gateway-owner-auth",
        gatewayRequestId: ctx.gatewayRequestId,
        capabilityEpoch: ctx.learningTaskCapabilityEpoch,
        modelHoldRefusal: () => ctx.controller.modelHoldRefusal(),
        hostMemoryAdmissionDependencies: ctx.hostMemoryAdmission,
        ...(ctx.contentCapture === "suppressed" ? { transportContentCapture: ctx.contentCapture } : {}),
      },
    );
    const structured = JSON.parse(out.text) as { refusal?: unknown; retry_after_seconds?: unknown };
    // INFER-638: a code_loop start refused for capacity is a client-visible busy answer too.
    const busyReason = out.isError ? CODE_LOOP_BUSY_REASONS.get(structured.refusal as string) : undefined;
    if (busyReason !== undefined) ctx.controller.recordRejection(busyReason);
    // INFER-604: a memory refusal is an expected resource answer (degraded, not a gateway fault),
    // with the same machine-readable code and wait as the other MCP tools.
    if (out.isError && MEMORY_REFUSAL_CODES.has(structured.refusal as string)) {
      const code = structured.refusal as string;
      const retry = typeof structured.retry_after_seconds === "number" ? structured.retry_after_seconds : undefined;
      return {
        ...out,
        structuredContent: structured,
        meta: { m5_code: code, retryable: retry !== undefined, ...(retry === undefined ? {} : { retry_after_seconds: retry }) },
        trace: { traceOutcome: "memory_refused", traceErrorClass: code },
      };
    }
    return { ...out, structuredContent: structured };
  }

  return { text: `Unknown tool '${name}'.`, isError: true, trace: badRequestTrace() };
}

type ToolCallOutcome = Awaited<ReturnType<typeof callTool>>;

/** Host-memory admission refusals (INFER-604): resource answers, never gateway faults. */
const MEMORY_REFUSAL_CODES: ReadonlySet<string> = new Set(["insufficient_memory", "memory_admission_unavailable", "m5_memory_busy"]);
/** INFER-638: async-job submission refusals that mean "busy": per-credential vs gateway-wide caps. */
const ASK_JOB_BUSY_REASONS: ReadonlyMap<AskJobSubmitRefusal, AdmissionRejectionReason> = new Map([
  ["owner_active_limit", "job_key_limit"],
  ["owner_retained_limit", "job_key_limit"],
  ["gateway_active_limit", "job_gateway_limit"],
  ["gateway_retained_limit", "job_gateway_limit"],
]);
/** INFER-638: code_loop start refusals that mean "busy", by admission reason. */
const CODE_LOOP_BUSY_REASONS: ReadonlyMap<string, AdmissionRejectionReason> = new Map([
  ["maintenance", "maintenance"],
  ["model_hold", "model_hold"],
  ["busy", "lane_busy"],
  ["lease-unavailable", "gpu_lease"],
  ...[...MEMORY_REFUSAL_CODES].map((code) => [code, "memory_admission"] as const),
]);

interface AskBatchEntry {
  reasoning_content?: string | null;
  reasoning_truncated?: boolean | null;
  index: number;
  ok: boolean;
  model: string | null;
  text: string | null;
  finish_reason: string | null;
  truncated: boolean | null;
  usage: unknown;
  feedback_handle?: string;
  content_capture?: typeof CONTENT_CAPTURE_SUPPRESSED;
  error: { message: string; m5_code: string | null; retryable: boolean; retry_after_seconds: number | null } | null;
}

/** Content-free class of a thrown value for logs: the error's name, never its message. */
function faultClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function askBatchEntry(index: number, out: ToolCallOutcome): AskBatchEntry {
  const structured = isPlainObject(out.structuredContent) ? out.structuredContent : null;
  const meta = out.meta ?? {};
  const retryAfter = meta["retry_after_seconds"];
  return {
    index,
    ok: !out.isError,
    model: typeof structured?.["model"] === "string" ? structured["model"] : null,
    text: structured !== null && typeof structured["text"] === "string" ? structured["text"] : (out.isError ? null : out.text),
    finish_reason: typeof structured?.["finish_reason"] === "string" ? structured["finish_reason"] : null,
    truncated: typeof structured?.["truncated"] === "boolean" ? structured["truncated"] : null,
    usage: structured?.["usage"] ?? null,
    ...(structured !== null && "reasoning_content" in structured ? {
      reasoning_content: (structured["reasoning_content"] as string | null | undefined) ?? null,
      reasoning_truncated: (structured["reasoning_truncated"] as boolean | null | undefined) ?? null,
    } : {}),
    // INFER-533: keep the per-item feedback handle a single ask would have returned.
    ...(typeof structured?.["feedback_handle"] === "string" ? { feedback_handle: structured["feedback_handle"] } : {}),
    // PR #539 Low 6: report per-item suppression so mixed-capture batches identify suppressed items.
    ...(meta["content_capture"] === CONTENT_CAPTURE_SUPPRESSED ? { content_capture: CONTENT_CAPTURE_SUPPRESSED } : {}),
    error: out.isError
      ? {
          message: out.text,
          m5_code: typeof meta["m5_code"] === "string" ? meta["m5_code"] : (structured?.["finish_reason"] === "length" ? "token_limit" : null),
          retryable: meta["retryable"] === true,
          retry_after_seconds: typeof retryAfter === "number" ? retryAfter : null,
        }
      : null,
  };
}

function renderAskBatchText(results: readonly AskBatchEntry[]): string {
  return results.map((entry) => {
    const head = entry.ok
      ? `===== TASK ${entry.index} (${entry.model ?? "unknown"}) ok =====`
      : `===== TASK ${entry.index} failed${entry.error?.m5_code ? ` (${entry.error.m5_code})` : ""} =====`;
    const body = entry.ok ? entry.text ?? "" : [entry.error?.message ?? "", entry.text ?? ""].filter((part) => part !== "").join("\n");
    return `${head}\n${body}`;
  }).join("\n\n");
}

/** Type checks the shared ask normalizer is lenient about; a bad item fails on its own (review L5). */
function askBatchItemProblem(task: unknown): string | null {
  if (!isPlainObject(task)) return "Each ask_batch task must be an object of ask arguments.";
  if (task["system"] !== undefined && typeof task["system"] !== "string") return "'system' must be a string.";
  const maxTokens = task["max_tokens"];
  if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens < 1)) {
    return "'max_tokens' must be a positive number.";
  }
  if (task["files"] !== undefined && (!Array.isArray(task["files"]) || task["files"].some((f) => typeof f !== "string"))) {
    return "'files' must be an array of strings.";
  }
  return null;
}

/**
 * Re-check, before each item, that the credential that authenticated the batch is still active
 * (review M4): a key revoked or rotated mid-batch must not keep spending or reading files.
 */
function askBatchCredentialStillValid(principal: McpPrincipal): boolean {
  if (principal.oauthGrantId !== undefined && !isOAuthGrantActive(principal.oauthGrantId)) return false;
  if (principal.keyHash !== null && !isKeyHashActive(principal.keyHash)) return false;
  if (principal.revalidate !== undefined) {
    // Exact presented token (expiry/refresh) and current scope: a key narrowed in place mid-batch
    // must not keep using its old, wider scope for later items.
    const current = principal.revalidate();
    if (current === null || current.scope !== principal.scope || current.keyHash !== principal.keyHash) return false;
  }
  return true;
}

/**
 * INFER-594: host_snapshot's re-check of the exact credential: the presented token must still
 * resolve (revalidate is required), to the same scope and hash; the key record must be active with
 * the same scope and tier; an OAuth grant must still be active; and the reader rule must hold.
 * Any lookup error fails closed.
 */
function hostSnapshotStillAuthorized(principal: McpPrincipal): boolean {
  try {
    if (principal.revalidate === undefined || principal.keyHash === null) return false;
    const rec = lookupActiveKeyByHash(principal.keyHash);
    if (rec === null || rec.scope !== principal.scope || rec.tier !== principal.tier) return false;
    return askBatchCredentialStillValid(principal) && isHostSnapshotReader(principal);
  } catch (error) {
    console.warn("host_snapshot credential re-check failed", { reason: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

const HOST_SNAPSHOT_REVOKED = {
  text: "Credential no longer authorized for host_snapshot.", isError: true,
  meta: { m5_code: "credential_revoked", retryable: false },
  trace: { traceOutcome: "auth_failed", traceErrorClass: "invalid_api_key" },
};

/** Read through a function so the check after an await is not narrowed away by the one before. */
function clientGone(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

const HOST_SNAPSHOT_GONE = {
  text: "Client disconnected.", isError: true,
  trace: { traceOutcome: "client_closed", traceErrorClass: "client_closed" },
};

/** A lookup error fails only this item closed (logged without content), never the whole batch. */
function safeCredentialCheck(principal: McpPrincipal): boolean {
  try {
    return askBatchCredentialStillValid(principal);
  } catch (error) {
    console.warn("ask_batch credential re-check failed", { reason: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/** A copy of an object schema without one property (and without it in `required`). */
function withoutProperty<T extends { properties?: Record<string, unknown>; required?: readonly string[] }>(schema: T, name: string): T {
  const { [name]: _dropped, ...properties } = schema.properties ?? {};
  return {
    ...schema,
    ...(schema.properties ? { properties } : {}),
    ...(schema.required ? { required: schema.required.filter((key) => key !== name) } : {}),
  };
}

/** Marks a whole-batch refusal returned before any task ran (INFER-533). */
const ASK_BATCH_NOT_RUN_META = Object.freeze({ m5_code: "invalid_request", retryable: false });

/**
 * INFER-525: run several independent `ask` tasks in one tool call. Every task is dispatched through
 * callTool("ask") itself, so authorization, model allow-lists, files grants, credits, quotas,
 * admission, logging and metering are exactly those of a single ask — the batch adds no authority.
 * Concurrency is bounded by the key's own max_parallel (and ASK_BATCH_MAX_CONCURRENCY) so a batch
 * cannot exceed the key's parallel limit by itself.
 */
async function runAskBatch(args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolCallOutcome> {
  const unknownKeys = Object.keys(args).filter((key) => key !== "tasks" && key !== "content_capture");
  if (unknownKeys.length > 0) {
    return { text: `ask_batch: unknown argument '${unknownKeys[0]}'.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  const tasks = args["tasks"];
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > ASK_BATCH_MAX_TASKS) {
    return { text: `ask_batch requires 'tasks': an array of 1–${ASK_BATCH_MAX_TASKS} ask argument objects.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  const batchCapture = args["content_capture"];
  if (batchCapture !== undefined && batchCapture !== CONTENT_CAPTURE_NONE) {
    return { text: `ask_batch: 'content_capture' must be '${CONTENT_CAPTURE_NONE}' when given.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  if (batchCapture === CONTENT_CAPTURE_NONE && !isKeyedExposureFingerprintAvailable()) {
    return {
      text: "content_capture 'none' is not available on this gateway (exposure fingerprint key not provisioned); nothing was run.",
      isError: true,
      meta: { m5_code: "content_capture_unavailable", retryable: false },
      trace: badRequestTrace(),
    };
  }

  const results: AskBatchEntry[] = new Array(tasks.length);
  const traces: Array<McpTraceOverride | undefined> = new Array(tasks.length);
  const concurrency = Math.max(1, Math.min(ctx.principal.maxParallel > 0 ? ctx.principal.maxParallel : 1, ASK_BATCH_MAX_CONCURRENCY, tasks.length));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const index = next++;
      const task = tasks[index];
      let out: ToolCallOutcome;
      const invalid = askBatchItemProblem(task);
      if (ctx.signal?.aborted === true) {
        // The client is gone: never START another billable task for a response nobody reads.
        out = { text: "Not started: the client disconnected before this task began.", isError: true,
          meta: { m5_code: "client_closed", retryable: true }, trace: { traceOutcome: "client_closed" } };
      } else if (!safeCredentialCheck(ctx.principal)) {
        out = { text: "Not started: this key or its grant was revoked or expired during the batch.", isError: true,
          meta: { m5_code: "invalid_api_key", retryable: false },
          trace: { traceOutcome: "auth_failed", traceErrorClass: "invalid_api_key" } };
      } else if (invalid !== null) {
        out = { text: invalid, isError: true, trace: badRequestTrace() };
      } else {
        const item = task as Record<string, unknown>;
        // A task's own content_capture is validated by ask itself; the batch value fills the gap.
        const taskArgs = batchCapture === undefined || "content_capture" in item ? item : { ...item, content_capture: batchCapture };
        try {
          out = await callTool("ask", taskArgs, ctx);
        } catch (error) {
          // INFER-533: keep the cause (its class only, never content) of an item turned into an error.
          console.warn("ask_batch: task failed inside the gateway", { index, reason: faultClass(error) });
          out = { text: "This task failed inside the gateway; other tasks were not affected.", isError: true,
            meta: { m5_code: "upstream_error", retryable: false }, trace: genericToolErrorTrace() };
        }
      }
      results[index] = askBatchEntry(index, out);
      traces[index] = out.trace ?? (out.isError ? genericToolErrorTrace() : undefined);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const succeeded = results.filter((entry) => entry.ok).length;
  const failed = results.length - succeeded;
  const structuredContent = { results, succeeded, failed };
  return {
    text: renderAskBatchText(results),
    isError: succeeded === 0,
    structuredContent,
    // INFER-533: every task of an accepted opt-out batch runs, if at all, with content_capture
    // "none" (a task's own value can only be "none"; anything else is refused before dispatch), so
    // the batch confirms suppression whatever its items' outcomes. A client then needs no guess
    // about which failed items never ran.
    ...(batchCapture === CONTENT_CAPTURE_NONE ? { meta: { content_capture: CONTENT_CAPTURE_SUPPRESSED } } : {}),
    ...(succeeded === 0 ? { trace: traces.find((trace) => trace !== undefined) ?? genericToolErrorTrace() } : {}),
  };
}

// ─── INFER-573: asynchronous ask jobs ────────────────────────────────────────────────

const ASK_JOB_TOOL_NAMES = ["submit_batch", "job_status", "job_result", "job_cancel", "list_jobs"] as const;
type AskJobToolName = (typeof ASK_JOB_TOOL_NAMES)[number];

function isAskJobToolName(name: string): name is AskJobToolName {
  return (ASK_JOB_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Only refusals that happen BEFORE dispatch and bill nothing are retried inside a job. An upstream
 * timeout or backend error may already have used the GPU, so it is reported, never repeated.
 */
const ASK_JOB_RETRY_CODES: ReadonlySet<string> = new Set([
  "server_busy",
  "model_temporarily_unavailable",
  "rate_limited",
  "insufficient_memory",
  "m5_memory_busy",
]);
export const ASK_JOB_MAX_RETRIES = 3;
const ASK_JOB_RETRY_MIN_MS = 1_000;
const ASK_JOB_RETRY_MAX_MS = 120_000;
const ASK_JOB_RETRY_DEFAULT_MS = 15_000;
const ASK_JOB_RESULT_PAGE_DEFAULT = 25;
const ASK_JOB_RESULT_PAGE_MAX = 100;

const ASK_JOB_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const ASK_JOB_SHUTDOWN_DRAIN_MS = 10_000;
export type AskJobStoreHandle = AskJobStore<AskBatchEntry>;
/** Stores of the gateway instances currently open in this process (test helpers reach them here). */
const liveAskJobStores = new Set<AskJobStoreHandle>();

/**
 * Gateway start: a job store owned by ONE gateway instance, swept on a timer so expired results
 * (and jobs of revoked credentials) are dropped even when nobody calls a job tool. The caller
 * passes `store` to MCP dispatch and calls `close` on stop; other instances are unaffected.
 */
export function openAskJobs(): { store: AskJobStoreHandle; close: (drainTimeoutMs?: number) => Promise<void> } {
  const store = new AskJobStore<AskBatchEntry>({ ...DEFAULT_ASK_JOB_LIMITS });
  liveAskJobStores.add(store);
  const timer = setInterval(() => {
    try {
      store.sweepNow();
    } catch {
      console.warn("ask job: periodic sweep failed", { reason: "internal_error" });
    }
  }, ASK_JOB_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return {
    store,
    close: async (drainTimeoutMs = ASK_JOB_SHUTDOWN_DRAIN_MS) => {
      clearInterval(timer);
      liveAskJobStores.delete(store);
      const drained = await store.shutdown(drainTimeoutMs);
      if (!drained) {
        console.warn("ask job: shutdown drain timed out with an attempt still in flight", { drain_timeout_ms: drainTimeoutMs });
      }
    },
  };
}

/** Tests only: forget every job of every open gateway's store, with optional limits/clock/sleep. */
export function resetAskJobsForTests(
  limits: Partial<AskJobLimits> = {},
  now?: () => number,
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
): void {
  for (const store of liveAskJobStores) store.resetForTests({ ...DEFAULT_ASK_JOB_LIMITS, ...limits }, now, sleep);
}

/** Tests only: resolves when no job is queued or running in any open gateway's store. */
export async function askJobsIdleForTests(): Promise<void> {
  for (const store of liveAskJobStores) await store.idle();
}

/**
 * The credential a job is bound to: the exact OAuth grant, or the exact minted key. Null (no jobs)
 * for guests and for static keys, which have no revocable identity to re-check between tasks.
 */
function askJobOwner(principal: McpPrincipal): string | null {
  if (principal.tier !== "owner" || principal.keyHash === null) return null;
  return principal.oauthGrantId !== undefined ? `oauth:${principal.oauthGrantId}` : `key:${principal.keyHash}`;
}

function askJobsAvailable(principal: McpPrincipal, cfg: HomeserverConfig): boolean {
  return cfg.askJobs === "on" && askJobOwner(principal) !== null;
}

/**
 * Installed `m5` clients (m5-cli/1.6.0 and older) hold an ask-scope key to a closed tool set and
 * report any extra advertised tool as unhealthy. They never call the job tools, so the catalogue
 * omits them for an ask-scope key presenting an m5-cli user-agent, unless the client opts in with
 * `X-M5-Client-Features: ask-jobs` (the updated client does). The tools stay callable either way.
 */
function advertiseAskJobs(principal: McpPrincipal, userAgent: string | null | undefined, clientFeatures: readonly string[]): boolean {
  return advertiseOptionalOwnerTool(principal, userAgent, clientFeatures, ASK_JOBS_CLIENT_FEATURE);
}

function advertiseOptionalOwnerTool(principal: McpPrincipal, userAgent: string | null | undefined, clientFeatures: readonly string[], feature: string): boolean {
  if (clientFeatures.includes(feature)) return true;
  return !(principal.scope === "ask" && typeof userAgent === "string" && /\bm5-cli\//.test(userAgent));
}

/** INFER-594: the `X-M5-Client-Features` token that shows host_snapshot to an m5-cli ask key. */
export const HOST_SNAPSHOT_CLIENT_FEATURE = "host-snapshot";

/** The `X-M5-Client-Features` token an updated m5 client sends to see the job tools on an ask key. */
export const ASK_JOBS_CLIENT_FEATURE = "ask-jobs";

/**
 * Syntax of one submit_batch item, checked at submission with the same validators `ask` uses, so a
 * malformed item refuses the whole job before any task runs. Authorization, allow-lists, files,
 * credits and admission stay with each task at execution time.
 */
function askJobItemProblem(task: unknown): string | null {
  const basic = askBatchItemProblem(task);
  if (basic !== null) return basic;
  const item = task as Record<string, unknown>;
  if (typeof item["model"] !== "string" || typeof item["prompt"] !== "string") return "'model' and 'prompt' must be strings.";
  if ("content_capture" in item) return "set content_capture on the job, not on single tasks.";
  // Stored answers outlive the dispatch, so a file grant removed later could not be enforced on
  // them: server-side attachments are refused in jobs (use ask or ask_batch for those).
  if (item["files"] !== undefined) return "'files' attachments are not available in asynchronous jobs; use ask or ask_batch.";
  if (item["response_format"] !== undefined) {
    const parsed = parseResponseFormat(item["response_format"], "response_format");
    if (!parsed.ok) return parsed.message;
  }
  if (item["include_reasoning"] !== undefined && typeof item["include_reasoning"] !== "boolean") {
    return "'include_reasoning' must be a boolean.";
  }
  const normalized = normalizeAskArgs(item, COMPLETE_WITHIN_BUDGET_PROFILE);
  return normalized.ok ? null : normalized.message;
}

const SUBMIT_BATCH_DESCRIPTION =
  `Start an ASYNCHRONOUS batch of 1–${DEFAULT_ASK_JOB_LIMITS.maxTasks} independent ask tasks and return at once with a job_id. ` +
  "Use it for work that would outlast an MCP client timeout (an evaluation over many cases, a cold model load). " +
  "Each item takes the ask tool's arguments and runs through exactly the same authorization, model allow-list, " +
  "credits, quotas, admission and content capture as a single ask (set content_capture on the job, not on items). " +
  "Server-side `files` attachments are not available in jobs (use ask or ask_batch). Pass an idempotency_key to make a retried submission safe. " +
  "Only the job store is memory-only: each task is an ordinary ask, so owner content logging applies unless content_capture is 'none'. " +
  "One job runs at a time on the gateway (FIFO); inside a job tasks run at most min(key max_parallel - 1, " +
  `${ASK_BATCH_MAX_CONCURRENCY}) at a time (at least 1), leaving a slot for interactive calls. A task refused before dispatch as busy, rate-limited or short of memory is retried ` +
  `up to ${ASK_JOB_MAX_RETRIES} times with backoff; other failures are reported, not retried. ` +
  "Then poll job_status and read job_result (paged, input order). Results live in gateway memory only, for " +
  `${DEFAULT_ASK_JOB_LIMITS.retentionMs / 3_600_000} h after the job finishes; a gateway restart drops them (job_status then says unknown job: resubmit). ` +
  "Only the credential that submitted a job (the same key, or the same OAuth grant) can see or cancel it. " +
  `Limits: ${DEFAULT_ASK_JOB_LIMITS.maxActivePerOwner} queued or running and ${DEFAULT_ASK_JOB_LIMITS.maxRetainedPerOwner} kept jobs per credential (a new job evicts your oldest finished one), ` +
  `${DEFAULT_ASK_JOB_LIMITS.maxRunMs / 3_600_000} h run time per job.`;

function askJobToolDefs(askDef: McpToolDef): McpToolDef[] {
  const jobId = { type: "string", description: "the job_id returned by submit_batch" };
  const idOnly = { type: "object", additionalProperties: false, properties: { job_id: jobId }, required: ["job_id"] };
  return [
    {
      name: "submit_batch",
      description: SUBMIT_BATCH_DESCRIPTION,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          tasks: {
            type: "array",
            minItems: 1,
            maxItems: DEFAULT_ASK_JOB_LIMITS.maxTasks,
            description: `1–${DEFAULT_ASK_JOB_LIMITS.maxTasks} independent ask calls; each item takes the ask tool's arguments`,
            // Attachments are refused in jobs (see askJobItemProblem), so they are not advertised.
            items: withoutProperty(withoutProperty(askDef.inputSchema, "content_capture"), "files"),
          },
          idempotency_key: {
            type: "string",
            pattern: "^[A-Za-z0-9_.:-]{1,128}$",
            description: "optional: resubmitting with the same key (same credential and content_capture) returns the original job instead of queuing a second one, e.g. after a lost response",
          },
          ...(isKeyedExposureFingerprintAvailable() ? {
            content_capture: {
              type: "string",
              enum: [CONTENT_CAPTURE_NONE],
              description: "optional opt-out applied to every task (same contract as ask.content_capture)",
            },
          } : {}),
        },
        required: ["tasks"],
      },
    },
    {
      name: "job_status",
      description: "State and progress of one of your asynchronous ask jobs: queued, running, completed, cancelled or stopped (with stop_reason), task counts, queue position, and when its results expire.",
      inputSchema: idOnly,
    },
    {
      name: "job_result",
      description:
        `Finished task results of one of your asynchronous ask jobs, in input order, paged by offset/limit (default ${ASK_JOB_RESULT_PAGE_DEFAULT}, max ${ASK_JOB_RESULT_PAGE_MAX}). ` +
        "Each entry has the same shape as an ask_batch result. A page stops at the first task still pending, and next_offset then points at it (poll again); next_offset is null once every task is read. " +
        "Can be read while the job runs and until its results expire.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          job_id: jobId,
          offset: { type: "integer", minimum: 0, description: "first task index (default 0)" },
          limit: { type: "integer", minimum: 1, maximum: ASK_JOB_RESULT_PAGE_MAX, description: `page size (default ${ASK_JOB_RESULT_PAGE_DEFAULT})` },
        },
        required: ["job_id"],
      },
    },
    {
      name: "job_cancel",
      description: "Cancel one of your asynchronous ask jobs: no further task starts; tasks already running finish and are kept. Results already produced stay readable.",
      inputSchema: idOnly,
    },
    {
      name: "list_jobs",
      description: "Your asynchronous ask jobs still held by the gateway (oldest first), with the same fields as job_status.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
  ];
}

const UNKNOWN_JOB_TEXT =
  "Unknown job. Jobs are visible only to the credential that submitted them, and live in gateway memory: " +
  "a gateway restart, the retention period ending, or revoking the key drops them. Resubmit if needed.";

function askJobRefusalText(reason: AskJobSubmitRefusal, limits: Readonly<AskJobLimits>): string {
  switch (reason) {
    case "too_many_tasks":
      return `submit_batch requires 'tasks': an array of 1–${limits.maxTasks} ask argument objects.`;
    case "owner_active_limit":
      return `Not accepted: this credential already has ${limits.maxActivePerOwner} queued or running jobs. Wait for one to finish or cancel one.`;
    case "gateway_active_limit":
      return "Not accepted: the gateway job queue is full. Retry later.";
    case "owner_retained_limit":
      return `Not accepted: this credential already holds ${limits.maxRetainedPerOwner} jobs. Finished jobs are dropped when their results expire.`;
    case "gateway_retained_limit":
      return "Not accepted: the gateway holds its maximum number of jobs. Retry later.";
    case "credential_invalid":
      return "Not accepted: the job this idempotency_key names is no longer available to this credential. Nothing was queued.";
    case "idempotency_conflict":
      return "Not accepted: this credential's allow-list or limits changed since the job for this idempotency_key was accepted. Use a new idempotency_key to resubmit.";
  }
}

function askJobNotRunEntry(index: number, reason: AskJobNotRunReason): AskBatchEntry {
  const [message, code, retryable]: [string, string, boolean] =
    reason === "cancelled" ? ["Not run: the job was cancelled.", "job_cancelled", false]
    : reason === "credential_revoked" ? ["Not run: the key or grant that submitted this job was revoked, expired or changed.", "invalid_api_key", false]
    : reason === "time_limit" ? ["Not run: the job reached its run-time limit.", "job_time_limit", true]
    : reason === "gateway_shutdown" ? ["Not run: the gateway stopped.", "gateway_shutdown", true]
    : reason === "internal_error" ? ["Not run: the job failed inside the gateway.", "upstream_error", false]
    : reason === "credential_check_failed" ? ["Not run: the gateway could not re-check the credential that submitted this job.", "upstream_error", true]
    : ["The answer was dropped: this job's stored results reached their size cap.", "result_too_large", false];
  return {
    index, ok: false, model: null, text: null, finish_reason: null, truncated: null, usage: null,
    error: { message, m5_code: code, retryable, retry_after_seconds: null },
  };
}

function askJobOnlyArgs(args: Record<string, unknown>, allowed: readonly string[], tool: string): ToolCallOutcome | null {
  const unknown = Object.keys(args).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    return { text: `${tool}: unknown argument '${unknown}'.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  return null;
}

function unknownJob(): ToolCallOutcome {
  return { text: UNKNOWN_JOB_TEXT, isError: true, meta: { m5_code: "unknown_job", retryable: false }, trace: badRequestTrace() };
}

/**
 * INFER-573: the gateway services an async job keeps, picked field by field. A job outlives its
 * submitting request, so nothing per-request may be carried: every value here is created once per
 * gateway (module or factory scope) and holds no reference to a request, its headers or its token.
 * Adding a ToolCallContext field does not carry it into jobs; add it here only if it meets that rule.
 */
export const ASK_JOB_SERVICE_KEYS = [
  "cfg", "controller", "gatewayRequestId", "userAgent", "learningTaskCapabilityEpoch",
  "hostMemoryAdmission", "inflight", "contentCapture",
] as const;
type AskJobServices = Pick<ToolCallContext, (typeof ASK_JOB_SERVICE_KEYS)[number]>;
export function askJobServices(ctx: ToolCallContext): AskJobServices {
  return {
    cfg: ctx.cfg,
    controller: ctx.controller,
    // The submitting request's id and raw User-Agent header are not kept: job-local values instead.
    gatewayRequestId: `opaque:ask-job:${randomUUID()}`,
    userAgent: null,
    learningTaskCapabilityEpoch: ctx.learningTaskCapabilityEpoch,
    ...(ctx.hostMemoryAdmission === undefined ? {} : { hostMemoryAdmission: ctx.hostMemoryAdmission }),
    inflight: ctx.inflight,
    ...(ctx.contentCapture === undefined ? {} : { contentCapture: ctx.contentCapture }),
  };
}

async function runAskJobTool(name: AskJobToolName, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolCallOutcome> {
  const owner = askJobOwner(ctx.principal);
  const store = ctx.askJobs;
  if (ctx.cfg.askJobs !== "on" || owner === null || store === undefined) {
    return { text: `Unknown tool '${name}'.`, isError: true, trace: badRequestTrace() };
  }
  // The exact presented credential must still authenticate now (it may have expired or been
  // rotated while the request body was read); grant-level validity only continues accepted jobs.
  if (!safeCredentialCheck(ctx.principal)) {
    return { text: "This key or its grant was revoked or expired; nothing was done.", isError: true,
      meta: { m5_code: "invalid_api_key", retryable: false },
      trace: { traceOutcome: "auth_failed", traceErrorClass: "invalid_api_key" } };
  }

  if (name === "list_jobs") {
    const bad = askJobOnlyArgs(args, [], name);
    if (bad !== null) return bad;
    const structuredContent = { jobs: store.list(owner) };
    return { text: JSON.stringify(structuredContent), isError: false, structuredContent };
  }

  if (name === "job_status" || name === "job_cancel") {
    const bad = askJobOnlyArgs(args, ["job_id"], name);
    if (bad !== null) return bad;
    const summary = name === "job_status" ? store.status(owner, args["job_id"]) : store.cancel(owner, args["job_id"]);
    if (summary === null) return unknownJob();
    return { text: JSON.stringify(summary), isError: false, structuredContent: summary };
  }

  if (name === "job_result") {
    const bad = askJobOnlyArgs(args, ["job_id", "offset", "limit"], name);
    if (bad !== null) return bad;
    const offset = args["offset"] ?? 0;
    const limit = args["limit"] ?? ASK_JOB_RESULT_PAGE_DEFAULT;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 ||
        typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > ASK_JOB_RESULT_PAGE_MAX) {
      return { text: `job_result: 'offset' must be an integer ≥ 0 and 'limit' an integer 1–${ASK_JOB_RESULT_PAGE_MAX}.`,
        isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
    }
    const page = store.results(owner, args["job_id"], offset, limit);
    if (page === null) return unknownJob();
    const structuredContent = { ...page.summary, results: page.results, next_offset: page.nextOffset };
    const head = `job ${page.summary.job_id}: ${page.summary.state}, ${page.summary.done}/${page.summary.task_count} done` +
      (page.nextOffset === null ? "" : `, next_offset ${page.nextOffset}`);
    return { text: page.results.length === 0 ? head : `${head}\n\n${renderAskBatchText(page.results)}`, isError: false, structuredContent };
  }

  // submit_batch
  const bad = askJobOnlyArgs(args, ["tasks", "content_capture", "idempotency_key"], name);
  if (bad !== null) return bad;
  const idempotencyKey = args["idempotency_key"];
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey))) {
    return { text: "submit_batch: 'idempotency_key' must be 1–128 characters of A–Z, a–z, 0–9, '_', '.', ':' or '-'.",
      isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  const tasks = args["tasks"];
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > store.jobLimits.maxTasks) {
    return { text: askJobRefusalText("too_many_tasks", store.jobLimits), isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  const batchCapture = args["content_capture"];
  if (batchCapture !== undefined && batchCapture !== CONTENT_CAPTURE_NONE) {
    return { text: `submit_batch: 'content_capture' must be '${CONTENT_CAPTURE_NONE}' when given.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  if ((batchCapture === CONTENT_CAPTURE_NONE || ctx.contentCapture === "suppressed") && !isKeyedExposureFingerprintAvailable()) {
    return {
      text: "content_capture 'none' is not available on this gateway (exposure fingerprint key not provisioned); nothing was run.",
      isError: true,
      meta: { m5_code: "content_capture_unavailable", retryable: false },
      trace: badRequestTrace(),
    };
  }
  // Refuse the whole job up front for a malformed item: a job must not run half of a bad request.
  for (let index = 0; index < tasks.length; index++) {
    const problem = askJobItemProblem(tasks[index]);
    if (problem !== null) {
      return { text: `submit_batch: task ${index}: ${problem} Nothing was queued.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
    }
  }

  // The job never keeps the presented credential (or a closure over it): it re-checks the bound
  // grant and key by identity before each task and refreshes allow-lists and limits from the
  // keystore, so a key narrowed, rotated, revoked or expired mid-job stops or narrows the job.
  const { revalidate: _presented, ...submitted } = ctx.principal;
  const keyHash = ctx.principal.keyHash!;
  const grantId = ctx.principal.oauthGrantId;
  let current: McpPrincipal = submitted;
  // A lookup that threw in the final pre-dispatch check is an execution fault: the store stops the
  // job as credential_check_failed even if the lookup recovers. Reads still use a fresh check.
  let lookupFailed = false;
  // Computed now: no callback below may close over `ctx`, whose principal holds the bearer.
  const gatewaySlots = (ctx.cfg.maxInflight > 0 ? ctx.cfg.maxInflight : 1) - 1;
  const checkCredential = (): number | null => {
    // OAuth: the grant must be active AND still hold a live access or refresh token, so a job
    // survives access-token expiry while refresh is possible, but not a grant nobody can use.
    if (grantId !== undefined && !isOAuthGrantUsable(grantId)) return null;
    const rec = lookupActiveKeyByHash(keyHash);
    if (rec === null || rec.scope !== submitted.scope || rec.tier !== submitted.tier) return null;
    // max_parallel 0 blocks inference for the key: the job has no authority left to run.
    if (rec.maxParallel <= 0) return null;
    current = {
      ...submitted,
      modelAllowList: rec.modelAllowList,
      limits: { rpm: rec.rpm, tpm: rec.tpm, dailyTokenBudget: rec.dailyTokenBudget },
      maxParallel: rec.maxParallel,
      creditLimit: rec.creditLimit,
    };
    // Leave one of the key's parallel slots, and one of the gateway's admission slots, free for
    // interactive calls when there is more than one.
    const keySlots = (rec.maxParallel > 0 ? rec.maxParallel : 1) - 1;
    return Math.max(1, Math.min(keySlots, gatewaySlots, ASK_BATCH_MAX_CONCURRENCY));
  };
  // Long-lived gateway services only, picked by an explicit allow-list: neither the submitting
  // request's abort/close signals, its principal (whose revalidate closure holds the presented
  // token), nor any other per-request value is carried into the job.
  const jobCtxBase = askJobServices(ctx);
  const jobStillAuthorized = (): boolean => {
    // Latched: once a pre-dispatch lookup failed, no attempt of this job dispatches again.
    if (lookupFailed) return false;
    try {
      return checkCredential() !== null;
    } catch {
      lookupFailed = true;
      return false;
    }
  };

  // A credential that cannot run inference now (e.g. max_parallel 0) is refused before queuing.
  let usable: number | null;
  try {
    usable = checkCredential();
  } catch {
    usable = null;
  }
  if (usable === null) {
    return { text: "submit_batch: this credential cannot run inference jobs right now (no parallel slot, or its grant has no live token). Nothing was queued.",
      isError: true, meta: { m5_code: "route_not_allowed", retryable: false }, trace: { traceOutcome: "forbidden", traceErrorClass: "route_not_allowed" } };
  }

  const submitted_ = store.submit(owner, tasks, {
    checkCredential,
    executionFault: () => lookupFailed,
    isOk: (entry) => entry.ok,
    sizeOf: (entry) => Buffer.byteLength(JSON.stringify(entry), "utf8"),
    notRun: askJobNotRunEntry,
    onFault: (index, error) => {
      console.warn("ask job: task failed inside the gateway", { index, reason: faultClass(error) });
      return askBatchEntry(index, { text: "This task failed inside the gateway; other tasks were not affected.", isError: true,
        meta: { m5_code: "upstream_error", retryable: false } });
    },
    runTask: async (index, task, signal, shouldStop) => {
      const item = task as Record<string, unknown>;
      const taskArgs = batchCapture === undefined ? item : { ...item, content_capture: batchCapture };
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted || shouldStop()) return null;
        // `signal` also reaches admission (a cancelled or expired job leaves the GPU queue and
        // releases its reservations); it is never attached to a request already at the backend.
        // The final pre-dispatch gate also re-reads the job's stop state (deadline included), so
        // quota or admission work that crosses the run-time limit cannot still dispatch.
        let stoppedAtGate = false;
        const finalGate = (): boolean => {
          if (signal.aborted || shouldStop()) { stoppedAtGate = true; return false; }
          return jobStillAuthorized();
        };
        const beforeDispatch = (): boolean => {
          if (signal.aborted || shouldStop()) { stoppedAtGate = true; return false; }
          return true;
        };
        const out = await callTool("ask", taskArgs, { ...jobCtxBase, principal: current, clientClosed: signal, signal, jobStillAuthorized: finalGate, jobBeforeDispatch: beforeDispatch });
        const entry = askBatchEntry(index, out);
        const code = entry.error?.m5_code ?? null;
        // Stopped (cancel, run-time limit, shutdown) before this attempt reached the backend: not run.
        if (!entry.ok && code === "client_closed" && signal.aborted) return null;
        // Refused at the final gate because the job stopped (e.g. its deadline passed): not run.
        if (stoppedAtGate && !entry.ok) return null;
        // The final pre-dispatch lookup failed for THIS attempt (refused before dispatch, unbilled):
        // let the store stop the job. A sibling's answer that did reach the backend is kept.
        if (lookupFailed && !entry.ok && code === "invalid_api_key") return null;
        // INFER-640: upstream 503/429 already crossed dispatch; do not auto-retry inside ask jobs.
        if (out.meta?.["busy_reason"] === "upstream_busy") return entry;
        // INFER-700: a hold can last for hours; report it instead of holding the only job runner.
        if (out.meta?.["busy_reason"] === "model_hold") return entry;
        if (entry.ok || code === null || !ASK_JOB_RETRY_CODES.has(code) || attempt >= ASK_JOB_MAX_RETRIES || signal.aborted || shouldStop()) {
          return entry;
        }
        const hinted = entry.error?.retry_after_seconds;
        // A refusal that cannot clear within the retry window (e.g. a daily quota until midnight)
        // is reported with its own hint instead of holding the only job runner with futile retries.
        if (typeof hinted === "number" && hinted * 1000 > ASK_JOB_RETRY_MAX_MS) return entry;
        // A quota that waiting cannot satisfy (rpm 0, or a request larger than the whole window's
        // allowance) is reported at once.
        const quota = isPlainObject(out.meta?.["quota"]) ? out.meta["quota"] : null;
        if (quota !== null && typeof quota["limit"] === "number" && typeof quota["requested"] === "number" &&
            ((quota["reason"] === "rpm" && quota["limit"] <= 0) || (quota["limit"] > 0 && quota["requested"] > quota["limit"]))) {
          return entry;
        }
        const delay = typeof hinted === "number" && Number.isFinite(hinted) ? hinted * 1000 : ASK_JOB_RETRY_DEFAULT_MS * (attempt + 1);
        await store.wait(Math.min(ASK_JOB_RETRY_MAX_MS, Math.max(ASK_JOB_RETRY_MIN_MS, delay)), signal);
        if (signal.aborted || shouldStop()) return null;
        if (!jobStillAuthorized()) return entry;
      }
    },
  }, idempotencyKey === undefined ? null
    // Scoped by the capture mode too, so a replay can never confirm a suppression the original lacked.
    : `${batchCapture === CONTENT_CAPTURE_NONE || ctx.contentCapture === "suppressed" ? "suppressed" : "default"}:${idempotencyKey as string}`,
  createHash("sha256").update(JSON.stringify({
    scope: current.scope,
    tier: current.tier,
    modelAllowList: [...current.modelAllowList].sort(),
    limits: current.limits,
    maxParallel: current.maxParallel,
    creditLimit: current.creditLimit,
  })).digest("hex"));
  if (!submitted_.ok) {
    // INFER-638: a job-store capacity refusal is a retryable busy answer; count it once here.
    const busyReason = ASK_JOB_BUSY_REASONS.get(submitted_.reason);
    if (busyReason !== undefined) ctx.controller.recordRejection(busyReason);
    return { text: askJobRefusalText(submitted_.reason, store.jobLimits), isError: true,
      meta: submitted_.reason === "credential_invalid" ? { m5_code: "invalid_api_key", retryable: false }
        : submitted_.reason === "idempotency_conflict" ? { m5_code: "idempotency_conflict", retryable: false }
        : { m5_code: submitted_.reason === "too_many_tasks" ? "invalid_request" : "job_limit", retryable: submitted_.reason !== "too_many_tasks" },
      trace: badRequestTrace() };
  }
  const summary = submitted_.summary;
  return {
    text: submitted_.replayed
      ? `Already accepted as job ${summary.job_id} (same idempotency_key); nothing new was queued.`
      : `Accepted job ${summary.job_id} with ${summary.task_count} tasks. Poll job_status, then read job_result.`,
    isError: false,
    structuredContent: { ...summary, replayed: submitted_.replayed },
    ...(batchCapture === CONTENT_CAPTURE_NONE || ctx.contentCapture === "suppressed" ? { meta: { content_capture: CONTENT_CAPTURE_SUPPRESSED } } : {}),
  };
}

// ─── HTTP dispatch (one JSON-RPC message per POST body) ────────────────────────────────

/**
 * Handle a single POST /mcp body. The caller (gateway) has ALREADY authenticated the
 * principal (reusing resolvePrincipal) and read the raw body. We parse one JSON-RPC message,
 * dispatch it, and write the appropriate HTTP response:
 *   • requests (have id)      → 200 application/json with the result/error envelope
 *   • notifications (no id)   → 202 Accepted, empty body
 *   • parse / shape errors    → 200 with a JSON-RPC error object (no id known → null)
 *
 * Always resolves; never throws to the gateway's top-level handler.
 */
export async function handleMcpPost(rawBody: string, res: ServerResponse, ctx: ToolCallContext): Promise<McpPostResult> {
  const parsed = parseMcpEnvelope(rawBody);
  if (!parsed.ok) {
    res.writeHead(200, { "content-type": "application/json" });
    if (parsed.kind === "parse") {
      res.end(rpcError(null, PARSE_ERROR, "Parse error"));
    } else {
      res.end(rpcError(null, INVALID_REQUEST, "Invalid Request"));
    }
    return { trace: badRequestTrace() };
  }
  const msg = parsed.message;

  const method = msg.method;
  const isNotification = msg.id === undefined || msg.id === null;
  const id = (msg.id ?? null) as string | number | null;

  // Notifications carry no id and expect no JSON-RPC body — just 202 Accepted.
  if (isNotification) {
    if (method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return {};
    }
    // This server implements only the initialization notification. Preserve the no-body wire
    // response for every other notification, but classify the unsupported method as client input
    // so a 202 transport response cannot look healthy in content-blind telemetry.
    res.writeHead(202);
    res.end();
    return { trace: badRequestTrace() };
  }

  if (method === "initialize") {
    res.writeHead(200, { "content-type": "application/json", "Mcp-Session-Id": randomUUID() });
    res.end(
      rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "m5-local-models", version: "1.0.0" },
        ...(isCodeLoopOwner(ctx.principal) ? { instructions: CODE_LOOP_OWNER_INSTRUCTIONS } : {}),
      })
    );
    return {};
  }

  if (method === "ping") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(rpcResult(id, {}));
    return {};
  }

  if (method === "tools/list") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(rpcResult(id, { tools: toolDefs(ctx.principal, ctx.cfg, ctx.userAgent, ctx.clientFeatures ?? []) }));
    return {};
  }

  if (method === "tools/call") {
    const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
    const name = typeof params.name === "string" ? params.name : "";
    const toolArgs = (typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {}) as Record<string, unknown>;
    const abort = new AbortController();
    // A client that left before this point fired "close" already: abort now, not never.
    if (res.closed === true || res.destroyed === true) abort.abort();
    const onClose = (): void => { if (!res.writableEnded) abort.abort(); };
    // Minimal response doubles in tests may not be event emitters; then no abort is wired.
    const canWatch = typeof res.once === "function" && typeof res.off === "function";
    if (canWatch && !abort.signal.aborted) res.once("close", onClose);
    let out: Awaited<ReturnType<typeof callTool>>;
    try {
      out = await callTool(name, toolArgs, name === "ask_batch"
        ? { ...ctx, signal: ctx.signal ?? abort.signal }
        : { ...ctx, clientClosed: abort.signal });
    } finally {
      if (canWatch) res.off("close", onClose);
    }
    // A held slot (host_snapshot) is freed exactly once: when the response finished or closed, at
    // the send deadline (which also destroys the response), on a write error, or at once when the
    // client is already gone (no finish/close event would come).
    const held = out.release;
    let deadline: NodeJS.Timeout | undefined;
    const finishSlot = (): void => {
      if (deadline !== undefined) clearTimeout(deadline);
      if (canWatch) { res.off("finish", finishSlot); res.off("close", finishSlot); }
      held?.();
    };
    let ended = false;
    try {
      if (held !== undefined && (abort.signal.aborted || res.closed || res.destroyed)) return { trace: HOST_SNAPSHOT_GONE.trace };
      if (held !== undefined && canWatch) {
        res.once("finish", finishSlot);
        res.once("close", finishSlot);
        if (typeof res.setTimeout === "function") res.setTimeout(HOST_SNAPSHOT_SEND_IDLE_MS, () => res.destroy());
        deadline = setTimeout(() => { if (!res.writableFinished && !res.destroyed) res.destroy(); finishSlot(); }, HOST_SNAPSHOT_SEND_DEADLINE_MS);
        deadline.unref?.();
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(rpcResult(id, { content: [{ type: "text", text: out.text }], isError: out.isError, ...(out.structuredContent === undefined ? {} : { structuredContent: out.structuredContent }), ...(out.meta === undefined ? {} : { _meta: out.meta }) }));
      ended = true;
    } finally {
      if (held !== undefined && (!ended || !canWatch || res.writableFinished || res.closed || res.destroyed)) finishSlot();
    }
    const trace = out.trace ?? (out.isError ? genericToolErrorTrace() : undefined);
    return trace === undefined ? {} : { trace };
  }

  // Unknown method.
  res.writeHead(200, { "content-type": "application/json" });
  res.end(rpcError(id, METHOD_NOT_FOUND, "Method not found"));
  return { trace: badRequestTrace() };
}
