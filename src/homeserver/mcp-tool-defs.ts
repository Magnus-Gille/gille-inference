import type { HomeserverConfig } from "./config.js";
import {
  describeBlindContextAvailability,
  describeKeyScopedBlindContextAvailability,
  MAX_BLIND_CONTEXT_ROOTS,
  type KeyFileRoot,
} from "./blind-context.js";
import { getKeyFileRootsByHash, type KeyScope } from "./keystore.js";
import {
  CONTENT_CAPTURE_NONE,
  CONTENT_CAPTURE_OPT_OUT_CONTRACT,
  CONTENT_CAPTURE_SUPPRESSED,
} from "./content-capture.js";
import { ASK_REASONING_EFFORT_VALUES, limitedReasoningEfforts } from "./mcp-ask-arguments.js";
import { ASK_REASONING_MAX_BYTES } from "./mcp-chat-response.js";
import { isKeyedExposureFingerprintAvailable } from "./task-exposure.js";
import { codeLoopToolDefs } from "./code-loop.js";
import { HOST_SNAPSHOT_TOOL, isHostSnapshotReader } from "./host-snapshot.js";
import { OWNER_CLIENT_HEADER_RE } from "./gateway-principal.js";
import { TOKENIZE_TOOL } from "./tokenize.js";
import {
  ADOPTION_FALLBACK_REASONS,
  type AdoptionEvidenceParseError,
  type AdoptionEvidenceRetention,
} from "./adoption-evidence.js";
import type { JsonRpcRequest } from "./mcp-envelope.js";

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

export interface McpTraceOverride {
  traceOutcome: string;
  traceErrorClass?: string;
}

export interface ToolCallOutcome {
  text: string;
  isError: boolean;
  structuredContent?: unknown;
  meta?: Record<string, unknown>;
  trace?: McpTraceOverride;
  release?: () => void;
}

export function badRequestTrace(): McpTraceOverride {
  return { traceOutcome: "bad_request", traceErrorClass: "invalid_request_error" };
}

export function genericToolErrorTrace(): McpTraceOverride {
  return { traceOutcome: "error", traceErrorClass: "mcp_tool_error" };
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
  "For multi-section work that must finish inside max_tokens, opt into output_profile='complete-within-budget'; it prioritizes structural completion and uses low reasoning effort on gpt-oss, muse-glimmer-1.5, and nemochonk-nano models unless reasoning_effort is explicitly specified. " +
  "Pass optional reasoning_effort ('none'|'low'|'medium'|'high') to control thinking depth on models that support it (e.g. 'none' disables thinking on qwen4-35b-a3b-loom). Not every model accepts every level; a refusal names the argument. " +
  "If a model produces completion tokens but returns empty final content (e.g. reasoning consumed the output), ask returns isError:true with _meta.m5_code='empty_completion_output' (retryable:false, metered) while preserving structuredContent. " +
  "Text only: ask takes no images. Send those as image_url parts to POST /v1/chat/completions, with a model that list_models marks as accepting images and a key with inference access (an ask-only key cannot use that route). " +
  "Use this liberally for bounded work to save cost and keep data local. " +
  "Call list_models for the live, content-blind ask.files capability state before using file " +
  "attachments. " +
  "OWNER-TIER KEYS ONLY: an optional `files` array of absolute paths on the box is expanded " +
  "SERVER-SIDE into the prompt as local context, so this tool can orchestrate over local data it " +
  "never ingests — only the box reads the file and the local model sees its content. Requires " +
  "HOMESERVER_BLIND_CONTEXT_ROOTS to be configured (disabled by default); an ask-scope key also " +
  "needs an explicit per-key file-root grant. Secret, credential, VCS-internal and database " +
  "files are refused by a best-effort name and content backstop, so granted roots must be clean mirrors. A guest key supplying `files` is always rejected, never silently ignored.";

/**
 * INFER-801: how long an `ask` over an OAuth grant waits before it hands back a job id. Those callers
 * are hosted MCP connectors, which give up at 60 s and lose the answer.
 */
export const ASK_WAIT_OAUTH_DEFAULT_SECONDS = 45;
export const ASK_WAIT_MAX_SECONDS = 50;
export const ASK_WAIT_PROPERTY = {
  type: "integer", minimum: 1, maximum: ASK_WAIT_MAX_SECONDS,
  description: "optional: if the answer is not ready after this many seconds, return isError:true with _meta.m5_code='answer_pending' and _meta.job_id " +
    `instead of waiting; the call goes on and job_result returns the answer. Default ${ASK_WAIT_OAUTH_DEFAULT_SECONDS} for OAuth connectors, no limit for keys. Not with files`,
} as const;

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
export const COMPLETE_WITHIN_BUDGET_PROFILE = "complete-within-budget" as const;
export const COMPLETE_WITHIN_BUDGET_SYSTEM =
  "Output contract: complete every explicitly requested section within the available completion-token budget. " +
  "Allocate space across all required sections before writing and treat explicit section counts and word limits as hard. " +
  "Prefer concise, structurally complete sections over extra detail. If space is tight, compress every remaining section; " +
  "never omit a required section or stop mid-sentence. Once all requested sections or the requested verdict are present, " +
  "stop immediately; do not re-evaluate, restate, or reopen resolved points. Answer directly without a preamble.";

/** Model families that default to reasoning_effort="low" under output_profile="complete-within-budget". */
export function defaultsLowReasoningEffortForBudget(model: string): boolean {
  return /^(?:gpt-oss|muse-glimmer-1\.5|nemochonk-nano)(?:-|$)/i.test(model);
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

export interface McpToolDef {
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

export const CODE_LOOP_OWNER_INSTRUCTIONS =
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
export function isAdoptionReporter(principal: McpPrincipal): boolean {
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
export function askFilesAccess(principal: McpPrincipal): { mode: "global" } | { mode: "key"; roots: KeyFileRoot[] } | null {
  if (principal.tier !== "owner") return null;
  if (principal.scope !== "ask") return { mode: "global" };
  const roots = getKeyFileRootsByHash(principal.keyHash);
  return roots.length === 0 ? null : { mode: "key", roots };
}

export function askFilesCapability(principal: McpPrincipal, cfg: HomeserverConfig): AskFilesCapability {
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

export function buildListModelsStructuredContent(models: readonly string[], capability: AskFilesCapability): ListModelsStructuredContent {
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

export function supportsStructuredListModelsContent(userAgent: string | null | undefined): boolean {
  if (!userAgent) return true;
  const match = /\bm5-cli\/([^\s]+)/.exec(userAgent);
  if (!match) return true;
  const version = parseSemverTriplet(match[1]!);
  if (!version) return false;
  return compareSemverTriplets(version, STRUCTURED_LIST_MODELS_MIN_M5_CLIENT_VERSION) >= 0;
}

export function renderListModelsText(content: ListModelsStructuredContent): string {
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

export function rejectAdoptionReport(reason: AdoptionReportRejectionReason, diagnostic?: AdoptionEvidenceParseError): {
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

export function acceptAdoptionReport(retention: AdoptionEvidenceRetention): {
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
 * INFER-805: a connector caller cannot set the `X-M5-Client` header, so an owner names its project
 * here. A label for the owner's queue, usage and request-log views: it grants nothing and is never sent to a model. Owner keys only.
 */
export const PROJECT_PROPERTY = {
  type: "string",
  pattern: OWNER_CLIENT_HEADER_RE.source,
  description:
    "ALWAYS set this: the project you are working for, as its repository name (e.g. 'gille-inference'). " +
    "The owner sees it in the live queue and usage totals; it does not change the answer. Letters, digits and . _ : @ / - only, at most 64.",
} as const;

/** A copy of an object schema without one property (and without it in `required`). */
export function withoutProperty<T extends { properties?: Record<string, unknown>; required?: readonly string[] }>(schema: T, name: string): T {
  const { [name]: _dropped, ...properties } = schema.properties ?? {};
  return {
    ...schema,
    ...(schema.properties ? { properties } : {}),
    ...(schema.required ? { required: schema.required.filter((key) => key !== name) } : {}),
  };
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
 * Static tool catalogue. inputSchemas are fixed; the *visible model set* is conveyed at call
 * time (list_models) and enforced server-side (ask), not by mutating these schemas. The
 * owner-agent code_loop_* tools (#116) are appended only for a real minted owner key carrying
 * agent or admin scope — everyone else never sees them in tools/list.
 */
export function toolDefs(
  principal: McpPrincipal,
  cfg: HomeserverConfig,
  userAgent?: string | null,
  clientFeatures: readonly string[] = [],
  buildAskJobTools?: (askDef: McpToolDef) => readonly McpToolDef[],
): McpToolDef[] {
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
          reasoning_effort: {
            type: "string",
            enum: [...ASK_REASONING_EFFORT_VALUES],
            description:
              "optional reasoning effort forwarded upstream as reasoning_effort ('none' disables thinking on models that support it, e.g. qwen4-35b-a3b-loom; 'low' reduces thinking depth on always-thinking models)",
          },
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
            project: PROJECT_PROPERTY,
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
          description: `1–${ASK_BATCH_MAX_TASKS} independent ask calls; each item takes the ask tool's arguments (set content_capture${principal.tier === "owner" ? " and project" : ""} on the batch, not on single tasks)`,
          // INFER-533: the opt-out is confirmed for the whole batch only, so the item schema does
          // not advertise a per-task content_capture (the batch-level property below carries it).
          items: withoutProperty(withoutProperty(askDef.inputSchema, "content_capture"), "project"),
        },
        ...(principal.tier === "owner" ? { project: PROJECT_PROPERTY } : {}),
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
          fallback_reason: { type: "string", enum: [...ADOPTION_FALLBACK_REASONS] },
          eligible_opportunities: { type: "integer", minimum: 0, maximum: 10_000 },
        },
        required: ["harness", "execution_mode", "traffic_purpose", "result", "deterministic_check", "reviewer_usefulness", "fallback_reason", "eligible_opportunities"],
      },
    });
  }
  if (buildAskJobTools !== undefined && advertiseAskJobs(principal, userAgent, clientFeatures)) {
    base.push(...buildAskJobTools(askDef));
    // INFER-801: offered only next to the job tools that fetch the answer. Set last, so the item
    // schemas of ask_batch and submit_batch (built from askDef above) do not get it.
    askDef.inputSchema = { ...askDef.inputSchema, properties: { ...(askDef.inputSchema["properties"] as Record<string, unknown>), wait_seconds: ASK_WAIT_PROPERTY } };
    askDef.description += " If an answer takes too long for your client, ask may return isError:true with _meta.m5_code='answer_pending' and a job_id: " +
      "the call is still running, so do not repeat it; fetch the answer with job_result (see wait_seconds).";
  }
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
 * Served ids that take `image_url` parts in chat requests (INFER-814): exactly the ids whose
 * deploy/specs entry has an `mmproj` or `image: true` (Loom), plus gemma4 and qwen38-27b, which
 * are configured with one in deploy/*.yaml. Text-only siblings (for example qwen38-27b-pi) are left out on purpose.
 */
export const IMAGE_INPUT_MODELS: ReadonlySet<string> = new Set([
  "gemma4",
  "qwen38-27b",
  "inkling-2-mini",
  "muse-glimmer-1.5-30b",
  "muse-glimmer-1.5-30b-thinkingless",
  "nemochonk-nano-95b-a7b-gufo",
  "qwen4-27b",
  "qwen4-35b-a3b",
  "qwen4-35b-a3b-loom",
]);

/**
 * One-line capability hint per model. Matched on substrings of the model key so it survives
 * minor id/version drift (qwen3-coder-next-80b-mlx etc.) without a hardcoded id list.
 */
function strengthHint(modelKey: string): string {
  const levels = limitedReasoningEfforts(modelKey);
  const strength = textStrengthHint(modelKey) + (levels ? `; reasoning_effort: ${levels.join(", ")} only` : "");
  return IMAGE_INPUT_MODELS.has(modelKey)
    ? `${strength}; accepts images as image_url parts in POST /v1/chat/completions, not in ask`
    : strength;
}

function textStrengthHint(modelKey: string): string {
  const k = modelKey.toLowerCase();
  if (k.includes("vibethinker")) return "verifiable math, code, and STEM reasoning";
  if (k.includes("coder")) return "best for hard agentic coding";
  if (k.includes("mellum")) return "very fast, simple code completions";
  if (k.includes("gemma")) return "general";
  if (k.includes("qwen3") || k.includes("a3b")) return "general";
  return "general";
}
