import { execFile as nodeExecFile, spawnSync as nodeSpawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { getBackendFailureDescriptor } from "./backend-failure-contract.mjs";

export const M5_CLIENT_VERSION = "1.6.1";
// A retry delay above one day is treated as not given: no caller should park itself that long on
// the word of a remote peer.
const MAX_RETRY_AFTER_SECONDS = 86_400;
const QUOTA_REASONS = new Set(["rpm", "tpm", "daily"]);
const QUOTA_WINDOWS = new Map([["rpm", "60s"], ["tpm", "60s"], ["daily", "utc_day"]]);
// Bounded direct ask timeout (#154): the stock 30 s default is preserved byte-for-byte for
// callers that omit timeoutMs. An explicit bound must stay within 1–600 s so a cold model
// switch or long implementation response can complete without an unbounded client wait.
export const M5_ASK_TIMEOUT_MS_DEFAULT = 30_000;
export const M5_ASK_TIMEOUT_MS_MIN = 1_000;
export const M5_ASK_TIMEOUT_MS_MAX = 600_000;
const CODE_LOOP_RESULT_HARNESS_VERSION = "code-loop-pi-2026-09-05-v9";
const CODE_LOOP_RESULT_CONTRACT_PREFIX = CODE_LOOP_RESULT_HARNESS_VERSION.replace(/-v\d+$/, "");
const STABLE_SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const GATEWAY_REVISION_PATTERN = /^[0-9a-f]{40}$/i;
const GATEWAY_CONTRACT_PATTERN = /^code-loop-pi-2026-09-05-v(?:0|[1-9]\d{0,5})$/;
const GATEWAY_COMPATIBILITY_VALUES = new Set([
  "ok",
  "client_outdated",
  "gateway_outdated",
  "incompatible",
  "unknown",
]);
const REGISTRY_LATEST_URL = "https://registry.npmjs.org/gille-inference/latest";
const REGISTRY_CHECK_TIMEOUT_MS = 3_000;
const REGISTRY_MAX_BODY_BYTES = 16 * 1024;
const CODE_LOOP_RESULT_SCOPE_CAPABILITY = "writable-v1";
const CODE_LOOP_COMPLETION_ACCOUNTING_CAPABILITY = "bounded-turns-v1";
const CODE_LOOP_TERMINAL_STATUSES = new Set(["completed", "cap-exceeded", "degenerate", "arm-error", "orphaned"]);
const CODE_LOOP_CHECK_SKIP_REASONS = new Set([
  "not-requested",
  "harvest-untrusted",
  "scope-violation",
  "protected-violation",
  "engine-failure",
]);
export const REQUIRED_AGENT_TOOLS = Object.freeze([
  "list_models",
  "ask",
  "code_loop_start",
  "code_loop_status",
  "code_loop_result",
  "record_adoption_evidence",
]);

/** Tools the gateway advertises to an owner `ask` key (src/homeserver/mcp.ts base catalogue). */
export const REQUIRED_ASK_TOOLS = Object.freeze(["list_models", "ask", "model_status", "tokenize"]);

/**
 * Tools an ask key may additionally see without widening its authority: `ask_batch` dispatches
 * every task through `ask` itself (INFER-525). Older gateways do not advertise it.
 */
export const OPTIONAL_ASK_TOOLS = Object.freeze([
  "ask_batch",
  // INFER-573: asynchronous ask jobs; every task runs through `ask`, and a job is visible only to
  // the credential that submitted it.
  "submit_batch",
  "job_status",
  "job_result",
  "job_cancel",
  "list_jobs",
]);

/** Tools outside the closed ask-scope set; an ask key must never see more than that. */
function unexpectedAskTools(identity, tools) {
  if (identity.scope !== "ask") return [];
  return tools.filter((tool) => !REQUIRED_ASK_TOOLS.includes(tool) && !OPTIONAL_ASK_TOOLS.includes(tool));
}

/** Required tool set for an owner identity, or null when the tier/scope is not acceptable. */
function requiredToolsForIdentity(identity) {
  if (identity.tier !== "owner") return null;
  if (identity.scope === "agent" || identity.scope === "admin") return REQUIRED_AGENT_TOOLS;
  if (identity.scope === "ask") return REQUIRED_ASK_TOOLS;
  return null;
}

const CREDENTIAL_FAILURE_CODES = new Set(["missing_credential", "rejected_credential"]);
const NETWORK_DIAGNOSTIC_CODES = new Set([
  "dns_failure",
  "connection_refused",
  "route_unreachable",
  "connection_reset",
  "connect_timeout",
  "tls_failure",
  "network_failure",
  "gateway_http_error",
  "cloudflare_tunnel_unavailable",
  "cloudflare_origin_unresolved",
  // INFER-806: the client gave up waiting, but the gateway itself still answers.
  "gateway_busy",
  "response_timeout",
]);
const FAILURE_LAYERS = new Set([
  "authentication",
  "gateway_transport",
  "gateway_health",
  "gateway_protocol",
  // Local failing layers (#242): named before any network access so a dead
  // tailnet, an unconfigured route, or a broken connector transport is never
  // reported as a generic gateway failure.
  "connector_transport",
  "local_tailnet_unavailable",
  "public_route_unconfigured",
  "private_route_unconfigured",
  "model_backend",
]);

const DOCTOR_INFERENCE_PROBE_ERROR_CODES = new Set([
  "invalid_input", "malformed_mcp", "tool_error", "timeout", "network_failure",
  "upstream_error", "upstream_http_error", "upstream_connection_failed", "upstream_timeout",
  "rate_limited", "quota_exhausted", "model_not_allowed", "model_unavailable",
  "model_temporarily_unavailable", "insufficient_memory", "memory_admission_unavailable",
  "empty_response", "rejected_credential", "budget_exceeded", "token_limit_reached",
  "completion_unconfirmed", "server_busy",
]);
const DOCTOR_DEGRADED_NOT_CHECKED_REASONS = new Set([
  "residency_unavailable",
  "route_not_configured",
]);
const DOCTOR_INFERENCE_PROBE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const DOCTOR_DEFAULT_INFERENCE_PROBE_TIMEOUT_MS = 10_000;
const DOCTOR_MODEL_STATUS_TIMEOUT_MS = 3_500;
const SLOW_ANSWER_PROBE_TIMEOUT_MS = 3_000;
const SLOW_ANSWER_PROBE_ID = "slow-answer-probe";
const SLOW_ANSWER_PING_ID = "slow-answer-ping";
const SLOW_ANSWER_RETRY_AFTER_SECONDS = 30;
const DOCTOR_MODEL_STATUS_BUDGET_MS = 5_000;
const MAX_DOCTOR_MODEL_STATUS_CHECKS = 16;

/** The standalone client cannot inspect an interactive host connector session. */
const UNSUPPORTED_CONNECTOR_DIAGNOSTIC = Object.freeze({
  status: "unsupported",
  reason: "Host connector session state is not inspectable by the standalone m5 client.",
});

const ADOPTION_REPORT_FIELDS = Object.freeze([
  "harness",
  "execution_mode",
  "traffic_purpose",
  "result",
  "deterministic_check",
  "reviewer_usefulness",
  "fallback_reason",
  "eligible_opportunities",
]);
const ADOPTION_HARNESSES = new Set(["claude", "codex_cli", "codex_app", "pi", "direct_cli", "evaluation_runner"]);
const ADOPTION_EXECUTION_MODES = new Set(["ask", "code_loop", "delegate"]);
const ADOPTION_TRAFFIC_PURPOSES = new Set(["organic", "evaluation", "synthetic"]);
const ADOPTION_RESULTS = new Set(["completed", "refused", "failed", "not_attempted"]);
const ADOPTION_CHECKS = new Set(["pass", "fail", "not_run"]);
const ADOPTION_USEFULNESS = new Set(["pass", "partial", "redo", "wrong", "not_reported"]);
const ADOPTION_FALLBACKS = new Set([
  "none", "m5_tool_missing", "m5_auth_unavailable", "m5_unreachable", "m5_busy", "m5_refused", "local_result_unusable", "other_known",
]);
const ADOPTION_ACK_FIELDS = Object.freeze([
  "accepted",
  "telemetry_recorded",
  "retention",
  "inference_availability",
  "reason",
  "retry_telemetry",
  "diagnostic",
]);
const ADOPTION_RETENTIONS = new Set(["retained", "aggregated", "dropped"]);
const ADOPTION_REASONS = new Set([
  "invalid_report",
  "telemetry_daily_cap",
  "telemetry_rate_limited",
  "storage_unavailable",
]);
const ADOPTION_DIAGNOSTIC_CODES = new Set([
  "invalid_shape",
  "unknown_field",
  "invalid_field",
  "invalid_invariant",
]);
const ADOPTION_DIAGNOSTIC_FIELDS = new Set(ADOPTION_REPORT_FIELDS);
const ADOPTION_DIAGNOSTIC_INVARIANTS = new Set([
  "completed_requires_no_fallback",
  "noncompleted_requires_fallback",
  "unobserved_result_requires_unobserved_assessment",
]);
const ADOPTION_SPOOL_KEEP = 100;
const ADOPTION_SPOOL_ID = /^adoption-[0-9]{8}T[0-9]{6}-[0-9a-f]{8}$/;
const ADOPTION_SPOOL_STATUSES = new Set(["spooled", "spool_failed"]);
const ADOPTION_SPOOL_TRANSPORT_CODES = new Set(["network_failure", "timeout", "upstream_http_error"]);

/**
 * Evidence-recovery attached to adoption-report transport failures (#242). The shape is
 * closed: a stable status plus an optional spool id and the single supported action. Only
 * the spool id (timestamp + random hex) travels — never a filesystem path, which could
 * carry a username or other locator.
 */
export function normalizeEvidenceRecovery(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (!ADOPTION_SPOOL_STATUSES.has(value.status)) return undefined;
  if (value.action !== "retry_same_tool_call") return undefined;
  if (value.status === "spooled") {
    if (typeof value.spool_id !== "string" || !ADOPTION_SPOOL_ID.test(value.spool_id)) return undefined;
    return { status: "spooled", spool_id: value.spool_id, action: "retry_same_tool_call" };
  }
  if (Object.prototype.hasOwnProperty.call(value, "spool_id")) return undefined;
  return { status: "spool_failed", action: "retry_same_tool_call" };
}
const EXECUTION_FEEDBACK_VALUES = new Set(["pass", "partial", "redo", "wrong"]);
const FEEDBACK_HANDLE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MODEL_TEMPORARILY_UNAVAILABLE_MESSAGE = "This model is temporarily unavailable for your API key. Retry after the indicated delay.";
const MAX_BLIND_CONTEXT_ROOTS = 128;

const TOKEN_PATTERNS = [
  /\bBearer\s+[^\s"',}]+/gi,
  /\bhs_[A-Za-z0-9._~-]+/g,
];

function isValidRequestId(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function normalizeModelUnavailableBackoff(value, expectedSeconds) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.length !== 3 || keys[0] !== "retry_after_seconds" ||
      keys[1] !== "scope" || keys[2] !== "unavailable_until") return null;
  if (
    value.scope !== "key_model" ||
    !Number.isSafeInteger(value.retry_after_seconds) ||
    value.retry_after_seconds < 1 || value.retry_after_seconds > 30 ||
    value.retry_after_seconds !== expectedSeconds ||
    typeof value.unavailable_until !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.unavailable_until)
  ) return null;
  const parsed = Date.parse(value.unavailable_until);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value.unavailable_until) return null;
  return {
    scope: "key_model",
    retry_after_seconds: value.retry_after_seconds,
    unavailable_until: value.unavailable_until,
  };
}

/**
 * Error safe to serialize or print. Details are deliberately content-free.
 */
export class M5ClientError extends Error {
  constructor(code, message, options = {}) {
    super(code === "model_temporarily_unavailable"
      ? MODEL_TEMPORARILY_UNAVAILABLE_MESSAGE
      : redactText(message));
    this.name = "M5ClientError";
    this.code = code;
    // JSON.stringify invokes toJSON with the containing property key, not the profile that
    // created this error. Keep the profile out of enumerable error data while retaining it for
    // the canonical credential remediation used by library consumers.
    Object.defineProperty(this, "_profile", {
      value: typeof options.profile === "string" ? options.profile : undefined,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.workId !== undefined) this.workId = options.workId;
    if (NETWORK_DIAGNOSTIC_CODES.has(options.diagnosticCode)) {
      this.diagnosticCode = options.diagnosticCode;
    }
    if (FAILURE_LAYERS.has(options.failureLayer)) this.failureLayer = options.failureLayer;
    if (isValidRequestId(options.requestId)) this.requestId = options.requestId;
    if (code === "model_temporarily_unavailable") {
      const backoff = options.retryable === true
        ? normalizeModelUnavailableBackoff(options.backoff, options.retryAfterSeconds)
        : null;
      if (backoff !== null) {
        this.retryable = true;
        this.retryAfterSeconds = backoff.retry_after_seconds;
        this.backoff = backoff;
      }
    } else {
      if (typeof options.retryable === "boolean") this.retryable = options.retryable;
      if (Number.isInteger(options.retryAfterSeconds) && options.retryAfterSeconds >= 0 &&
          options.retryAfterSeconds <= MAX_RETRY_AFTER_SECONDS) {
        this.retryAfterSeconds = options.retryAfterSeconds;
      }
    }
    if (code === "rate_limited" && options.retryable === true &&
        Number.isInteger(options.retryAfterSeconds) && options.retryAfterSeconds >= 1 &&
        options.retryAfterSeconds <= MAX_RETRY_AFTER_SECONDS &&
        options.quota?.retry_after_seconds === options.retryAfterSeconds) {
      const quota = normalizeQuotaFailure(options.quota);
      if (quota !== null) this.quota = quota;
    }
    const evidenceRecovery = normalizeEvidenceRecovery(options.evidenceRecovery);
    if (evidenceRecovery !== undefined) this.evidenceRecovery = evidenceRecovery;
    if (CREDENTIAL_FAILURE_CODES.has(code)) {
      // Credential failures have one owner-attended recovery action. Do not retain a
      // gateway- or caller-supplied remediation: it may contain a locator, credential, or
      // an unsafe command, and both the CLI and bridge serialize this object directly.
      this.remediation = credentialRemediation(options.profile);
    } else if (options.remediation !== undefined) {
      this.remediation = redactText(options.remediation);
    }
  }

  toJSON(profileOrPropertyKey) {
    const profile = this._profile ?? (
      typeof profileOrPropertyKey === "string" && profileOrPropertyKey.length > 0
        ? profileOrPropertyKey
        : undefined
    );
    const remediation = CREDENTIAL_FAILURE_CODES.has(this.code)
      ? credentialRemediation(profile)
      : this.remediation;
    const quota = this.code === "rate_limited" ? normalizeQuotaFailure(this.quota) : null;
    const backoff = this.code === "model_temporarily_unavailable"
      ? normalizeModelUnavailableBackoff(this.backoff, this.retryAfterSeconds)
      : null;
    const evidenceRecovery = normalizeEvidenceRecovery(this.evidenceRecovery);
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.httpStatus === undefined ? {} : { http_status: this.httpStatus }),
        ...(this.workId === undefined ? {} : { work_id: this.workId }),
        ...(this.diagnosticCode === undefined ? {} : { diagnostic_code: this.diagnosticCode }),
        ...(this.failureLayer === undefined ? {} : { failure_layer: this.failureLayer }),
        ...(this.retryable === undefined || (this.code === "model_temporarily_unavailable" && backoff === null)
          ? {} : { retryable: this.retryable }),
        ...(this.retryAfterSeconds === undefined || (this.code === "model_temporarily_unavailable" && backoff === null)
          ? {} : { retry_after_seconds: this.retryAfterSeconds }),
        ...(backoff === null ? {} : { backoff }),
        ...(isValidRequestId(this.requestId) ? { request_id: this.requestId } : {}),
        ...(quota === null ? {} : { quota }),
        ...(evidenceRecovery === undefined ? {} : { evidence_recovery: evidenceRecovery }),
        ...(remediation === undefined ? {} : { remediation }),
      },
    };
  }
}

/**
 * INFER-769: internal signal that a request failed at the transport layer before any HTTP
 * response arrived, so the origin loop can fail over to the next configured gateway URL.
 * Never escapes createM5Client: the final origin always classifies the failure into an
 * M5ClientError, and every HTTP response — including 4xx/5xx — is fail-closed.
 */
class PreResponseTransportFailure extends Error {
  constructor() {
    super("Pre-response transport failure; failing over to the next gateway origin.");
    this.name = "PreResponseTransportFailure";
  }
}

function safeProfileForDiagnostic(profile) {
  return typeof profile === "string" && /^[a-z][a-z0-9_-]{0,31}$/i.test(profile)
    ? profile
    : "selected";
}

/** One redacted recovery action shared by doctor, direct CLI errors, and the stdio bridge. */
export function credentialRemediation(profile) {
  const selected = safeProfileForDiagnostic(profile);
  const command = selected === "selected" ? "m5 doctor" : `m5 --profile ${selected} doctor`;
  return `Restore the selected profile credential through the owner-attended Keychain recovery/rotation procedure on macOS, or protected profile-file recovery on Linux, then rerun: ${command}.`;
}

/** Locator-free recovery for a down local tailnet (#242). */
export function localTailnetRemediation(profile) {
  const selected = safeProfileForDiagnostic(profile);
  const command = selected === "selected" ? "m5 doctor" : `m5 --profile ${selected} doctor`;
  return `Start Tailscale on this machine and verify the tailnet path is up, then run ${command}; no request reached the gateway.`;
}

/** Recovery routing for a missing named profile: the secret-safe provision flow (#184). */
export function provisionRemediation(profile) {
  const selected = safeProfileForDiagnostic(profile);
  if (selected === "selected") {
    return "Create the profile through the owner-attended secret-safe provision flow, then verify it with m5 doctor.";
  }
  return `The profile is not present. Create it through the owner-attended secret-safe provision flow (m5 --profile ${selected} provision), then verify it with m5 --profile ${selected} doctor. Never copy a bearer between configs or machines.`;
}

/** Fixed, locator-free recovery text shared by direct and connector transport failures. */
export function transportRemediation(profile) {
  const selected = safeProfileForDiagnostic(profile);
  const command = selected === "selected" ? "m5 doctor" : `m5 --profile ${selected} doctor`;
  return `Retry the same operation once. If it still fails, run ${command}; the standalone doctor tests the configured profile path and explicitly reports that it cannot inspect the host connector session itself.`;
}

/** Recovery for an ask that outlasted this client's wait while the gateway is up (INFER-806). */
export function slowAnswerRemediation() {
  return "The call may still be running or queued on the gateway. Call model_status first: repeat the ask only when caller_key_in_flight and caller_key_queued are 0 (a shared static key always shows 0). For work that outlasts this client's timeout, raise the timeout, or use submit_batch and job_result if the key has them.";
}

export function gatewayHttpRemediation(profile, diagnosticCode) {
  const selected = safeProfileForDiagnostic(profile);
  const command = selected === "selected" ? "m5 doctor" : `m5 --profile ${selected} doctor`;
  if (diagnosticCode === "cloudflare_tunnel_unavailable") {
    return `The public Cloudflare Tunnel has no healthy connector. Check cloudflared status and tunnel connections, then run ${command}. A model catalogue or private route success does not verify this public path.`;
  }
  if (diagnosticCode === "cloudflare_origin_unresolved") {
    return `Cloudflare could not resolve the public origin. Check the Cloudflare error code and route configuration, then run ${command}.`;
  }
  return `The gateway or its upstream returned an HTTP error; the specific cause is unknown. Check gateway and tunnel logs, then run ${command}.`;
}

async function gatewayHttpError(response, profile, endpoint, operation, bodyPrefix) {
  let diagnosticCode = "gateway_http_error";
  let failureLayer = "gateway_health";
  let message = `The ${operation} returned HTTP ${response.status}.`;
  if (endpoint === "public" && response.status === 530 &&
      response.headers?.get("server")?.toLowerCase().includes("cloudflare")) {
    // Cloudflare puts its 1xxx code in the error body. Inspect only a small prefix and
    // never include any of that untrusted page in diagnostics or logs.
    let prefix = typeof bodyPrefix === "string" ? bodyPrefix.slice(0, 4096) : "";
    if (bodyPrefix === undefined) {
      try {
        const reader = response.body?.getReader();
        if (reader) {
          const decoder = new TextDecoder();
          while (prefix.length < 4096) {
            const chunk = await reader.read();
            if (chunk.done) break;
            prefix += decoder.decode(chunk.value.subarray(0, 4096 - prefix.length), { stream: true });
          }
          await reader.cancel().catch(() => {});
        }
      } catch {
        // A failed error-page read cannot hide the original HTTP failure.
      }
    }
    diagnosticCode = /\b1033\b/.test(prefix)
      ? "cloudflare_tunnel_unavailable" : "cloudflare_origin_unresolved";
    failureLayer = "gateway_transport";
    message = diagnosticCode === "cloudflare_tunnel_unavailable"
      ? "Cloudflare returned HTTP 530 / 1033: the public Cloudflare Tunnel has no healthy cloudflared connector. The M5 gateway did not return this response. Check cloudflared and tunnel connections."
      : "Cloudflare returned HTTP 530 before the M5 gateway responded. The public origin could not be resolved; inspect the Cloudflare 1xxx code and route configuration.";
  } else if (response.status === 502) {
    message = `The ${operation} returned HTTP 502: an upstream route failed; the specific cause is unknown. Check gateway and tunnel logs.`;
  }
  return new M5ClientError("upstream_http_error", message, {
    httpStatus: response.status,
    diagnosticCode,
    failureLayer,
    retryable: response.status === 408 || response.status === 429 || response.status >= 500,
    remediation: gatewayHttpRemediation(profile, diagnosticCode),
  });
}

function gatewayTimeoutMessage(endpoint, preHeaders, operation) {
  if (!preHeaders) {
    return `The ${operation} timed out while reading the gateway response after HTTP headers. The operation may have been accepted; check its status before retrying.`;
  }
  const route = endpoint === "private" ? "private" : "public";
  return `The ${route} ${operation} timed out before any HTTP response. The route or gateway did not answer before the deadline; the specific cause is unknown. Check ${route === "private" ? "tailnet and gateway listener" : "Cloudflare Tunnel and gateway"} status.`;
}

/**
 * Load as model_status reports it, for a caller whose ask was slow (INFER-806). The payload is
 * untrusted: the text holds only fixed words and bounded integers. Never throws.
 */
export function describeSlowAnswer(payload) {
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 && value <= 9_999 ? value : null);
  const occupancy = payload?.occupancy;
  const max = count(occupancy?.slots_max);
  const used = count(occupancy?.slots_in_use);
  const queued = count(occupancy?.queued);
  const maintenance = occupancy?.maintenance === "exclusive";
  const slotsKnown = max !== null && max > 0 && used !== null;
  // The gateway's own verdict: guests get no counts, and a model can have its own lower cap.
  const noSlot = occupancy?.slot_free === false;
  return {
    busy: maintenance || noSlot || (queued ?? 0) > 0 || (slotsKnown && used >= max),
    text: [
      ...(maintenance ? ["maintenance is on"] : []),
      ...(noSlot && !(slotsKnown && used >= max) ? ["no free slot for this call"] : []),
      ...(slotsKnown ? [`${used} of ${max} slots in use`] : []),
      ...(queued === null ? [] : [`${queued} queued`]),
      ...(payload?.residency === "not_resident" ? ["the model is not loaded"] : []),
    ].join("; "),
  };
}

function isAskCall(message) {
  return message?.method === "tools/call" &&
    (message.params?.name === "ask" || message.params?.name === "ask_batch");
}

function networkDiagnosticCode(error) {
  const codes = [];
  let current = error;
  // Fetch/undici normally use one or two cause links. Keep traversal bounded so a hostile or
  // malformed Error with a self-referential cause cannot hang the long-lived stdio bridge.
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    if (typeof current.code === "string") codes.push(current.code.toUpperCase());
    current = current.cause;
  }
  if (codes.some((code) => code === "ENOTFOUND" || code === "EAI_AGAIN")) return "dns_failure";
  if (codes.includes("ECONNREFUSED")) return "connection_refused";
  if (codes.some((code) => code === "ENETUNREACH" || code === "EHOSTUNREACH")) return "route_unreachable";
  if (codes.some((code) => code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET")) {
    return "connection_reset";
  }
  if (codes.some((code) => code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT")) {
    return "connect_timeout";
  }
  if (codes.some((code) =>
    code.startsWith("ERR_TLS_") ||
    code.startsWith("CERT_") ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
  )) {
    return "tls_failure";
  }
  return "network_failure";
}

function credentialFailureMessage(code, profile) {
  const reason = code === "missing_credential"
    ? "The selected profile has no usable credential."
    : "The gateway rejected the selected profile credential.";
  return `${reason} ${credentialRemediation(profile)}`;
}

function credentialErrorOptions(code, profile, options = {}) {
  return CREDENTIAL_FAILURE_CODES.has(code)
    ? { ...options, remediation: credentialRemediation(profile), profile }
    : options;
}

export function redactText(value, secrets = []) {
  let text = typeof value === "string" ? value : String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of TOKEN_PATTERNS) text = text.replace(pattern, "[REDACTED]");
  return text;
}

function redactValue(value, secrets) {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactValue(entry, secrets)]),
    );
  }
  return value;
}

/**
 * Shared adoption-outage spool used by the direct client and the MCP bridge (#242).
 * Returns the closed evidence-recovery shape, or undefined when there is nothing safe to
 * spool (no spool configured, or the caller's payload fails the closed content-free
 * contract — a malformed payload must never be persisted). A throwing or misbehaving
 * spool degrades to spool_failed; the transport error itself is never masked.
 */
export async function spoolAdoptionOutageReport(
  adoptionSpool,
  { profile, report, secrets = [], failure = {} } = {},
) {
  if (!adoptionSpool || !isValidAdoptionReport(report)) return undefined;
  try {
    const spoolId = await adoptionSpool.save({ profile, report, secrets, failure });
    if (typeof spoolId !== "string" || !ADOPTION_SPOOL_ID.test(spoolId)) {
      return { status: "spool_failed", action: "retry_same_tool_call" };
    }
    return { status: "spooled", spool_id: spoolId, action: "retry_same_tool_call" };
  } catch {
    return { status: "spool_failed", action: "retry_same_tool_call" };
  }
}

export function defaultAdoptionSpoolDir() {
  return join(homedir(), ".config", "m5", "adoption-spool");
}

/**
 * Durable local spool for adoption reports lost to transport outages (#242). The report
 * contract is closed and content-free, so a spooled file carries no prompt, response, or
 * credential material — but it is still redacted and written 0600 under a 0700 directory.
 * Recovery is deterministic: retry the same report tool call after the gateway recovers;
 * the spool file is the backstop, not a queue (no automatic replay, no network access).
 */
export function createFileAdoptionSpool({
  spoolDir = defaultAdoptionSpoolDir(),
  now = () => new Date(),
  randomId = () => randomBytes(4).toString("hex"),
} = {}) {
  return {
    async save(entry) {
      if (!isValidAdoptionReport(entry?.report)) {
        throw new M5ClientError(
          "invalid_adoption_report",
          "Only closed, content-free adoption reports may be spooled.",
        );
      }
      const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
      const spoolId = `adoption-${stamp}-${randomId()}`;
      if (!ADOPTION_SPOOL_ID.test(spoolId)) {
        throw new M5ClientError("spool_failed", "The adoption spool id is malformed.");
      }
      const payload = {
        spool_id: spoolId,
        spooled_at: now().toISOString(),
        profile: typeof entry.profile === "string" ? entry.profile : "unknown",
        report: redactValue(entry.report, entry.secrets ?? []),
        failure: {
          code: entry.failure?.code ?? "unknown",
          ...(entry.failure?.diagnosticCode === undefined
            ? {}
            : { diagnostic_code: entry.failure.diagnosticCode }),
        },
      };
      await mkdir(spoolDir, { recursive: true, mode: 0o700 });
      await writeFile(join(spoolDir, `${spoolId}.json`), `${JSON.stringify(payload)}\n`, {
        mode: 0o600,
      });
      try {
        const files = (await readdir(spoolDir))
          .filter((name) => name.startsWith("adoption-") && name.endsWith(".json"))
          .sort();
        for (const stale of files.slice(0, Math.max(0, files.length - ADOPTION_SPOOL_KEEP))) {
          await unlink(join(spoolDir, stale));
        }
      } catch {
        // Pruning is best-effort: the save already succeeded and must not be failed by it.
      }
      return spoolId;
    },
  };
}

function safeError(error, secrets, profile) {
  if (error instanceof M5ClientError) {
    const message = CREDENTIAL_FAILURE_CODES.has(error.code)
      ? credentialFailureMessage(error.code, profile)
      : redactText(error.message, secrets);
    return new M5ClientError(error.code, message, credentialErrorOptions(error.code, profile, {
      httpStatus: error.httpStatus,
      workId: error.workId,
      diagnosticCode: error.diagnosticCode,
      failureLayer: error.failureLayer,
      retryable: error.retryable,
      retryAfterSeconds: error.retryAfterSeconds,
      quota: error.quota,
      remediation: error.remediation,
      evidenceRecovery: error.evidenceRecovery,
    }));
  }
  return new M5ClientError(
    "client_error",
    redactText(error instanceof Error ? error.message : "M5 client request failed.", secrets),
  );
}

function profileAccount(profile) {
  if (typeof profile !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/i.test(profile)) {
    throw new M5ClientError(
      "invalid_profile",
      "Profile names must contain only letters, digits, underscores, and hyphens.",
    );
  }
  return `gateway-agent-${profile.toLowerCase()}`;
}

/**
 * The token is captured from Keychain stdout inside this adapter. It is never placed in
 * environment variables, argv, config, logs, or a child process after resolution.
 */
export function createKeychainCredentialStore({
  execFile = nodeExecFile,
  service = "gille-inference",
  timeoutMs = 5_000,
} = {}) {
  const boundedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 5_000;
  return {
    async resolve(profile) {
      const account = profileAccount(profile);
      return new Promise((resolve, reject) => {
        execFile(
          "security",
          ["find-generic-password", "-s", service, "-a", account, "-w"],
          {
            encoding: "utf8",
            maxBuffer: 4096,
            timeout: boundedTimeoutMs,
            killSignal: "SIGTERM",
          },
          (error, stdout) => {
            if (error) {
              const timedOut =
                error.killed === true || error.code === "ETIMEDOUT";
              if (timedOut) {
                reject(
                  new M5ClientError(
                    "credential_timeout",
                    "The selected Keychain credential lookup timed out.",
                  ),
                );
                return;
              }
              if (error.code !== 44 && error.code !== "44") {
                reject(
                  new M5ClientError(
                    "credential_unavailable",
                    "The macOS Keychain credential service is unavailable.",
                  ),
                );
                return;
              }
              reject(
                new M5ClientError(
                  "missing_credential",
                  "No credential is present for the selected Keychain profile.",
                ),
              );
              return;
            }
            const token = String(stdout).trim();
            if (token.length === 0) {
              reject(
                new M5ClientError(
                  "missing_credential",
                  "The selected Keychain profile contains an empty credential.",
                ),
              );
              return;
            }
            resolve(token);
          },
        );
      });
    },
  };
}

/**
 * Read an operator-provisioned Linux profile credential. Never creates, repairs, or chmods
 * anything. The OS-provided home is the trust root; this does not isolate processes sharing
 * the same UID. No fallback to another profile, an environment bearer, or macOS Keychain.
 */
export function createLinuxCredentialStore({ home = homedir(), uid = process.getuid?.() } = {}) {
  return {
    authLayer: "profile_file",
    async resolve(profile) {
      const account = profileAccount(profile);
      const unavailable = () => new M5ClientError(
        "credential_unavailable", "The protected Linux profile credential is unavailable.",
        { profile },
      );
      const missing = () => new M5ClientError(
        "missing_credential", "The selected profile has no usable credential.", { profile },
      );
      try {
        if (typeof home !== "string" || !isAbsolute(home) || !Number.isInteger(uid) || uid < 0) {
          throw unavailable();
        }
        const base = resolvePath(home);
        // Reject redirected homes as well as symlinks inside the credential hierarchy.
        if (await realpath(base) !== base) throw unavailable();
        const directories = [base, join(base, ".config"), join(base, ".config", "m5"),
          join(base, ".config", "m5", "credentials")];
        for (const [index, directory] of directories.entries()) {
          const stat = await lstat(directory);
          if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid ||
              (stat.mode & 0o022) !== 0 ||
              (index === directories.length - 1 && (stat.mode & 0o7777) !== 0o700)) {
            throw unavailable();
          }
        }
        const path = join(directories.at(-1), account);
        // NONBLOCK makes an attacker-controlled FIFO fail the regular-file check without hanging.
        const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
        const buffer = Buffer.alloc(4097);
        try {
          const validFile = stat => stat.isFile() && stat.uid === uid && stat.nlink === 1 &&
            (stat.mode & 0o7777) === 0o600 && stat.size <= 4096;
          const before = await handle.stat();
          if (!validFile(before)) throw unavailable();
          if (before.size === 0) throw missing();
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
            if (bytesRead === 0) break;
            length += bytesRead;
          }
          const after = await handle.stat();
          if (!validFile(after) || length > 4096 || length !== before.size ||
              after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
              after.ctimeMs !== before.ctimeMs) throw unavailable();
          const token = buffer.subarray(0, length).toString("utf8").replace(/\r?\n$/, "");
          if (token.length === 0) throw missing();
          if (!/^hs_[A-Za-z0-9_-]+$/.test(token)) throw unavailable();
          return token;
        } finally {
          buffer.fill(0);
          await handle.close();
        }
      } catch (error) {
        if (error instanceof M5ClientError) throw error;
        if (error?.code === "ENOENT") throw missing();
        // Filesystem errors can include the private path. Never serialize the original error.
        throw unavailable();
      }
    },
  };
}

export function createPlatformCredentialStore({ platform = process.platform, ...options } = {}) {
  if (platform === "linux") return createLinuxCredentialStore(options);
  if (platform === "darwin") return createKeychainCredentialStore(options);
  return {
    authLayer: "profile_credential",
    async resolve() {
      throw new M5ClientError("credential_unavailable", "No supported profile credential store is available on this platform.");
    },
  };
}

function containsCredentialField(value) {
  if (!value || typeof value !== "object") return false;
  for (const [key, entry] of Object.entries(value)) {
    if (/^(key|token|authorization|bearer|credential|secret)$/i.test(key)) return true;
    if (containsCredentialField(entry)) return true;
  }
  return false;
}

function normalizeGatewayUrl(raw, field, { allowHttp = false } = {}) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new M5ClientError("invalid_config", `${field} must be an absolute HTTP(S) URL.`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new M5ClientError("invalid_config", `${field} must be an absolute HTTP(S) URL.`);
  }
  const protocolAllowed =
    parsed.protocol === "https:" || (allowHttp && parsed.protocol === "http:");
  if (!protocolAllowed || parsed.username || parsed.password) {
    throw new M5ClientError(
      "invalid_config",
      allowHttp
        ? `${field} must be an HTTP(S) URL without embedded credentials.`
        : `${field} must use HTTPS without embedded credentials.`,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new M5ClientError(
      "invalid_config",
      `${field} must not contain query parameters or a fragment.`,
    );
  }
  return parsed.origin;
}

export function validateProfileConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new M5ClientError("invalid_config", "The selected profile configuration is invalid.");
  }
  const allowedFields = new Set(["publicGatewayUrl", "privateGatewayUrl"]);
  const unexpectedFields = Object.keys(config).filter(
    (field) => !allowedFields.has(field),
  );
  if (unexpectedFields.length > 0 || containsCredentialField(config)) {
    throw new M5ClientError(
      "invalid_config",
      "Only publicGatewayUrl and privateGatewayUrl are allowed; credential material and extra fields are forbidden.",
    );
  }
  const publicGatewayUrl = normalizeGatewayUrl(
    config.publicGatewayUrl,
    "publicGatewayUrl",
  );
  const privateGatewayUrl =
    config.privateGatewayUrl === undefined
      ? undefined
      : normalizeGatewayUrl(config.privateGatewayUrl, "privateGatewayUrl", {
          allowHttp: true,
        });
  return { publicGatewayUrl, ...(privateGatewayUrl ? { privateGatewayUrl } : {}) };
}

function rpcErrorMessage(response) {
  const message =
    response &&
    typeof response === "object" &&
    response.error &&
    typeof response.error === "object" &&
    typeof response.error.message === "string"
      ? response.error.message
      : "The MCP gateway returned an error.";
  return message;
}

function hasOnlyKeys(value, expectedKeys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === expectedKeys.length && expectedKeys.every((key) => keys.includes(key));
}

function toolPayload(result) {
  if (!result || typeof result !== "object") {
    throw new M5ClientError("malformed_mcp", "The MCP tool result is malformed.");
  }
  if (result.isError === true) {
    const text = Array.isArray(result.content)
      ? result.content.find((entry) => entry?.type === "text")?.text
      : undefined;
    throw new M5ClientError(
      "tool_error",
      typeof text === "string" ? text : "The MCP tool reported an error.",
    );
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = Array.isArray(result.content)
    ? result.content.find((entry) => entry?.type === "text")?.text
    : undefined;
  if (typeof text !== "string") {
    throw new M5ClientError("malformed_mcp", "The MCP tool returned no text content.");
  }
  return text;
}

function toolText(result) {
  return Array.isArray(result?.content)
    ? result.content.find((entry) => entry?.type === "text")?.text
    : undefined;
}

function parseModels(text) {
  if (typeof text !== "string") {
    throw new M5ClientError("malformed_mcp", "The model catalogue response is malformed.");
  }
  if (/^No models are available/i.test(text)) return [];
  return text
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => {
      const [id, ...description] = line.slice(2).split(/\s+—\s+/);
      return { id: id.trim(), description: description.join(" — ").trim() };
    })
    .filter((model) => model.id.length > 0);
}

function parseAskCapabilities(value) {
  if (!hasOnlyKeys(value, ["files_enabled", "files_reason", "resolved_root_count"])) {
    return null;
  }
  const { files_enabled, files_reason, resolved_root_count } = value;
  const validReason =
    files_reason === "enabled" ||
    files_reason === "owner_tier_required" ||
    files_reason === "unconfigured" ||
    files_reason === "no_resolved_roots";
  if (
    typeof files_enabled !== "boolean" ||
    !validReason ||
    !(
      resolved_root_count === null ||
      (Number.isSafeInteger(resolved_root_count) && resolved_root_count >= 0 && resolved_root_count <= MAX_BLIND_CONTEXT_ROOTS)
    )
  ) {
    return null;
  }
  if (files_enabled) {
    if (files_reason !== "enabled" || resolved_root_count === null || resolved_root_count < 1) {
      return null;
    }
  } else if (files_reason === "owner_tier_required") {
    if (resolved_root_count !== null) {
      return null;
    }
  } else if (
    (files_reason !== "unconfigured" && files_reason !== "no_resolved_roots")
    || resolved_root_count !== 0
  ) {
    return null;
  }
  return { files_enabled, files_reason, resolved_root_count };
}

function parseStructuredModelsPayload(payload) {
  if (!hasOnlyKeys(payload, ["models", "ask_capabilities"])) {
    throw new M5ClientError(
      "malformed_mcp",
      "The model catalogue response is malformed.",
    );
  }
  if (!Array.isArray(payload.models)) {
    throw new M5ClientError(
      "malformed_mcp",
      "The model catalogue response is malformed.",
    );
  }
  const models = payload.models.map((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      !hasOnlyKeys(entry, ["id", "description"]) ||
      typeof entry.id !== "string" ||
      typeof entry.description !== "string"
    ) {
      throw new M5ClientError(
        "malformed_mcp",
        "The model catalogue response is malformed.",
      );
    }
    return { id: entry.id, description: entry.description };
  });
  const askCapabilities = parseAskCapabilities(payload.ask_capabilities);
  if (askCapabilities === null) {
    throw new M5ClientError(
      "malformed_mcp",
      "The model catalogue response is malformed.",
    );
  }
  return { models, ask_capabilities: askCapabilities };
}

function emptyAskUsage() {
  return {
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    reasoning_tokens: null,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
  };
}

const ASK_TRUNCATION_FINISH_REASON = "length";

function nonNegativeIntegerOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function normalizeAskUsage(usage) {
  if (usage === undefined || usage === null) return emptyAskUsage();
  if (typeof usage !== "object" || Array.isArray(usage)) {
    throw new M5ClientError("malformed_mcp", "The ask tool returned malformed usage metadata.");
  }
  const promptTokens = nonNegativeIntegerOrNull(usage.prompt_tokens);
  const completionTokens = nonNegativeIntegerOrNull(usage.completion_tokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens:
      nonNegativeIntegerOrNull(usage.total_tokens) ??
      (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null),
    reasoning_tokens: nonNegativeIntegerOrNull(usage.reasoning_tokens),
    cache_creation_input_tokens: nonNegativeIntegerOrNull(usage.cache_creation_input_tokens),
    cache_read_input_tokens: nonNegativeIntegerOrNull(usage.cache_read_input_tokens),
  };
}

function normalizeOptionalFeedbackHandle(value) {
  if (value === undefined) return undefined;
  if (typeof value === "string" && FEEDBACK_HANDLE_PATTERN.test(value)) return value;
  throw new M5ClientError("malformed_mcp", "The gateway returned malformed feedback metadata.");
}

function normalizeOptionalReasoning(payload) {
  const hasReasoningContent = Object.prototype.hasOwnProperty.call(payload, "reasoning_content");
  const hasReasoningTruncated = Object.prototype.hasOwnProperty.call(payload, "reasoning_truncated");
  if (!hasReasoningContent && !hasReasoningTruncated) return undefined;
  if (!hasReasoningContent || !hasReasoningTruncated) {
    throw new M5ClientError("malformed_mcp", "The ask tool returned malformed reasoning metadata.");
  }

  const reasoningContent =
    payload.reasoning_content === null
      ? null
      : typeof payload.reasoning_content === "string"
        ? payload.reasoning_content
        : (() => {
            throw new M5ClientError("malformed_mcp", "The ask tool returned malformed reasoning metadata.");
          })();
  const reasoningTruncated =
    payload.reasoning_truncated === null
      ? null
      : typeof payload.reasoning_truncated === "boolean"
        ? payload.reasoning_truncated
        : (() => {
            throw new M5ClientError("malformed_mcp", "The ask tool returned malformed reasoning metadata.");
          })();
  if ((reasoningContent === null) !== (reasoningTruncated === null)) {
    throw new M5ClientError("malformed_mcp", "The ask tool returned malformed reasoning metadata.");
  }
  return { reasoning_content: reasoningContent, reasoning_truncated: reasoningTruncated };
}

function normalizeAskPayload(payload, fallbackModel) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new M5ClientError("malformed_mcp", "The ask tool returned malformed content.");
  }
  const model =
    typeof payload.model === "string" && payload.model.length > 0
      ? payload.model
      : fallbackModel;
  if (typeof model !== "string" || model.length === 0) {
    throw new M5ClientError("malformed_mcp", "The ask tool omitted the model id.");
  }
  if (typeof payload.text !== "string") {
    throw new M5ClientError("malformed_mcp", "The ask tool returned malformed content.");
  }
  const finishReason =
    payload.finish_reason === undefined || payload.finish_reason === null
      ? null
      : typeof payload.finish_reason === "string"
        ? payload.finish_reason
        : (() => {
            throw new M5ClientError("malformed_mcp", "The ask tool returned malformed finish-reason metadata.");
          })();
  let truncated =
    payload.truncated === undefined || payload.truncated === null
      ? null
      : typeof payload.truncated === "boolean"
        ? payload.truncated
        : (() => {
            throw new M5ClientError("malformed_mcp", "The ask tool returned malformed truncation metadata.");
          })();
  if (truncated === null) truncated = finishReason === null ? null : finishReason === ASK_TRUNCATION_FINISH_REASON;
  if (truncated === true && finishReason !== ASK_TRUNCATION_FINISH_REASON) {
    throw new M5ClientError(
      "malformed_mcp",
      "The ask tool returned unsupported truncation metadata.",
    );
  }
  if (truncated === false && finishReason === ASK_TRUNCATION_FINISH_REASON) {
    throw new M5ClientError(
      "malformed_mcp",
      "The ask tool returned conflicting truncation metadata.",
    );
  }
  const metered =
    payload.metered === undefined || payload.metered === null
      ? true
      : typeof payload.metered === "boolean"
        ? payload.metered
        : (() => {
            throw new M5ClientError("malformed_mcp", "The ask tool returned malformed metering metadata.");
          })();
  const feedbackHandle = normalizeOptionalFeedbackHandle(payload.feedback_handle);
  const reasoning = normalizeOptionalReasoning(payload);
  return {
    model,
    text: payload.text,
    finish_reason: finishReason,
    truncated,
    metered,
    usage: normalizeAskUsage(payload.usage),
    ...(reasoning === undefined ? {} : reasoning),
    ...(feedbackHandle === undefined ? {} : { feedback_handle: feedbackHandle }),
  };
}

/**
 * Host-memory admission refusals (#350/#357). The gateway's MCP tool result for these carries
 * only `isError:true` plus fixed message text (no code field, no structuredContent), so the
 * code is recovered from the gateway's own sentences. Anchored matches only: anything else
 * stays an ordinary `tool_error`. Returns null when the text is not a memory refusal.
 *   insufficient_memory: retry later (retryAfterSeconds parsed from the gateway's own sentence).
 *   memory_admission_unavailable: the operator must fix it; retrying will not help.
 */
export const CONTENT_CAPTURE_NONE = "none";
export const CONTENT_CAPTURE_SUPPRESSED = "suppressed";

/**
 * #487: validate an optional `content_capture` request field before any network access. Only
 * "none" is accepted; anything else is refused instead of being treated as the default.
 */
function requestsContentSuppression(input) {
  if (!Object.prototype.hasOwnProperty.call(input, "content_capture")) return false;
  if (input.content_capture !== CONTENT_CAPTURE_NONE) {
    throw guardError("content_capture must be 'none' when supplied.");
  }
  return true;
}

/**
 * INFER-533: errors the opt-out guard raises itself. Anything else thrown while the guard reads
 * the caller's objects (a getter, a toJSON) is replaced by a fixed diagnostic, whatever its class,
 * because its message may carry request content.
 */
const GUARD_ERRORS = new WeakMap();
function guardError(message) {
  const error = new M5ClientError("invalid_input", message);
  // The fixed message is kept privately: a caller may change the error object before it is
  // rethrown, so a fresh error is built from this, never the object itself passed on.
  GUARD_ERRORS.set(error, message);
  return error;
}

const CONTENT_CAPTURE_TOOLS = new Set(["ask", "ask_batch", "submit_batch", "code_loop_start"]);
const BATCH_CAPTURE_TOOLS = new Set(["ask_batch", "submit_batch"]);

/** Returns the tool name for a tools/call that carries `content_capture`, after validating it. */
function contentCaptureToolCall(message) {
  if (message?.method !== "tools/call" || !CONTENT_CAPTURE_TOOLS.has(message?.params?.name)) return null;
  const args = message.params.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const batchLevel = requestsContentSuppression(args);
  if (args.template && typeof args.template === "object" && "content_capture" in args.template) {
    throw guardError(`${message.params.name}: set content_capture 'none' on the batch, not in the template.`);
  }
  if (BATCH_CAPTURE_TOOLS.has(message.params.name) && Array.isArray(args.tasks)) {
    // INFER-533: the gateway confirms the opt-out only for the whole batch, so an opt-out on a
    // single task (which it could not confirm) is refused here unless the batch carries it too.
    // Every task is validated (an invalid value anywhere is refused before anything is sent).
    let perTask = false;
    for (const task of args.tasks) {
      if (task && typeof task === "object" && !Array.isArray(task) && requestsContentSuppression(task)) perTask = true;
    }
    if (perTask && !batchLevel) {
      throw guardError(`${message.params.name}: set content_capture 'none' on the batch; an opt-out on single tasks cannot be confirmed.`);
    }
  }
  return batchLevel ? message.params.name : null;
}

/**
 * Whole-batch refusals the gateway marks as returned before any task ran (text only, no results):
 * an invalid batch argument, or an opt-out the gateway cannot honour.
 */
const BATCH_NOT_RUN_CODES = new Set(["invalid_request", "content_capture_unavailable"]);
/** INFER-573: a job refused for a queue limit was never queued either. */
const JOB_NOT_QUEUED_CODES = new Set([...BATCH_NOT_RUN_CODES, "job_limit", "route_not_allowed", "invalid_api_key"]);

/**
 * JSON-RPC errors the gateway returns before dispatching any tool: parse error, invalid request,
 * method not found. Anything else (an internal error in particular) may follow work that ran.
 */
const PRE_DISPATCH_RPC_CODES = new Map([[-32700, "Parse error"], [-32600, "Invalid Request"], [-32601, "Method not found"]]);

/** A pre-dispatch JSON-RPC error with only a code and a string message: no room for results. */
function isBareRpcError(error) {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  return Object.keys(error).every((key) => key === "code" || key === "message")
    && PRE_DISPATCH_RPC_CODES.has(error.code) && typeof error.message === "string";
}

/**
 * A gateway that advertises the opt-out confirms it on every accepted call. An accepted call
 * without the marker must not be presented as suppressed: its content may have been captured.
 * Returns the response to hand on. A confirmed response is returned as is. An unconfirmed one that
 * is let through (a pre-dispatch refusal) is rebuilt from the validated fields only, so nothing
 * else the gateway put in the envelope or result can come along (INFER-533).
 */
function assertContentSuppressionConfirmed(toolName, response) {
  // A bare pre-dispatch JSON-RPC error (parse error, invalid request, method not found; only a code
  // and a message, as the gateway sends them) carries no content. Any other error, or one with
  // anything else such as `data`, could follow or carry results of tasks that ran, so it is
  // unconfirmed. A success envelope whose result is not an object (a string, null,
  // missing) cannot carry the confirmation, so it is unconfirmed too (INFER-533).
  if (response && typeof response === "object" && "error" in response && response.error) {
    if (isBareRpcError(response.error)) {
      // The message is fixed by code, never copied: the gateway's text is unconfirmed content.
      return { jsonrpc: "2.0", id: response.id, error: { code: response.error.code, message: PRE_DISPATCH_RPC_CODES.get(response.error.code) } };
    }
    throw new M5ClientError("content_capture_unconfirmed", "The gateway did not confirm content_capture suppression.");
  }
  const result = response?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new M5ClientError("content_capture_unconfirmed", "The gateway did not confirm content_capture suppression.");
  }
  if (toolName === "ask") {
    if (result._meta?.content_capture === CONTENT_CAPTURE_SUPPRESSED) return response;
    if (result.isError === true && result.structuredContent === undefined) return response;
  } else if (BATCH_CAPTURE_TOOLS.has(toolName)) {
    // INFER-533: a gateway that accepts an opt-out batch confirms it on the whole result, whatever
    // its items' outcomes. Without the marker only a whole-batch refusal the gateway explicitly
    // marks as returned before anything ran is passed through, rebuilt from its validated fields;
    // anything else is unconfirmed.
    if (result._meta?.content_capture === CONTENT_CAPTURE_SUPPRESSED) return response;
    if (result.isError === true && result.structuredContent === undefined
      && (toolName === "submit_batch" ? JOB_NOT_QUEUED_CODES : BATCH_NOT_RUN_CODES).has(result._meta?.m5_code)
      && Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === "text"
      && typeof result.content[0].text === "string") {
      return {
        jsonrpc: "2.0",
        id: response.id,
        result: {
          // Fixed text by code, never the gateway's own text (unconfirmed content).
          content: [{ type: "text", text: `${toolName} was refused before any task ran (${result._meta.m5_code}).` }],
          isError: true,
          _meta: { m5_code: result._meta.m5_code, retryable: result._meta.retryable === true },
        },
      };
    }
  } else {
    let started = result.structuredContent;
    if (started === undefined) {
      try { started = JSON.parse(toolResultText(result) ?? ""); } catch { started = undefined; }
    }
    if (result.isError === true || started?.refusal !== undefined) return response;
    if (started?.content_capture === CONTENT_CAPTURE_SUPPRESSED) return response;
  }
  throw new M5ClientError("content_capture_unconfirmed", "The gateway did not confirm content_capture suppression.");
}

function confirmContentSuppression(payload, marker) {
  if (marker !== CONTENT_CAPTURE_SUPPRESSED) {
    throw new M5ClientError("content_capture_unconfirmed", "The gateway did not confirm content_capture suppression.");
  }
  return { ...payload, content_capture: CONTENT_CAPTURE_SUPPRESSED };
}

export function classifyAskRefusal(text) {
  if (typeof text !== "string") return null;
  const short = /^There is not enough host memory to start the (?:requested )?model(?: '[^\n]*')? right now\.(?: (?:Retry after (\d{1,6})s\.|Please retry later\.))?$/s.exec(text.trim());
  if (short) {
    // Same bound as M5ClientError and the `_meta` path: an absurd delay is dropped, not relayed.
    const parsed = short[1] === undefined ? undefined : Number(short[1]);
    const seconds = parsed !== undefined && parsed <= MAX_RETRY_AFTER_SECONDS ? parsed : undefined;
    return {
      code: "insufficient_memory",
      retryable: true,
      ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }),
      message: text.trim(),
    };
  }
  if (/^(?:Memory admission cannot approve starting the (?:requested )?model|Host memory admission cannot approve starting the requested model)[^\n]*Retrying will not help until the operator fixes it\.$/s.test(text.trim())) {
    return {
      code: "memory_admission_unavailable",
      retryable: false,
      message: text.trim(),
    };
  }
  return null;
}

// Retryability is part of each code's contract, so it is fixed here, not taken from the peer.
// `server_busy` is gateway admission saturation (INFER-242): it must stay distinguishable from a
// connector transport failure and keep the gateway's request id and delay.
const ASK_REFUSAL_RETRYABLE = new Map([
  ["insufficient_memory", true],
  ["memory_admission_unavailable", false],
  ["server_busy", true],
  ["not_resident", false],
  // INFER-801: the call goes on as a job; the message names the job id. Sending it again repeats the work.
  ["answer_pending", false],
]);
/**
 * The gateway's own machine-readable cause, when it sends one in the result's `_meta` (newer
 * gateways). Preferred over reading the sentence. Returns null for anything else, so an older
 * gateway or an unknown code falls back to `classifyAskRefusal` and then to `tool_error`.
 */
export function askRefusalFromMeta(result, text) {
  const meta = result?._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const requestId = isValidRequestId(meta.request_id) ? meta.request_id : undefined;
  const requestIdField = requestId === undefined ? {} : { requestId };
  if (meta.m5_code === "rate_limited") {
    const retryAfterSeconds = meta.retry_after_seconds;
    const quota = normalizeQuotaFailure(meta.quota);
    if (
      quota === null ||
      meta.retryable !== true ||
      !Number.isSafeInteger(retryAfterSeconds) ||
      retryAfterSeconds < 1 ||
      retryAfterSeconds > MAX_RETRY_AFTER_SECONDS ||
      retryAfterSeconds !== quota.retry_after_seconds
    ) {
      return {
        code: "tool_error",
        message: typeof text === "string" ? text.trim() : "The MCP tool reported an error.",
      };
    }
    return {
      code: "rate_limited",
      retryable: true,
      retryAfterSeconds,
      quota,
      ...requestIdField,
      message: quotaFailureMessage(quota),
    };
  }
  if (meta.m5_code === "model_temporarily_unavailable") {
    const allowedKeys = new Set([
      "m5_code", "request_id", "retryable", "retry_after_seconds", "backoff",
    ]);
    const keys = Object.keys(meta);
    const retryAfterSeconds = meta.retry_after_seconds;
    const backoff = normalizeModelUnavailableBackoff(meta.backoff, retryAfterSeconds);
    if (
      keys.some((key) => !allowedKeys.has(key)) ||
      meta.retryable !== true ||
      !Number.isSafeInteger(retryAfterSeconds) || retryAfterSeconds < 1 || retryAfterSeconds > 30 ||
      backoff === null
    ) {
      return { code: "tool_error", message: "The model backend reported an error." };
    }
    return {
      code: "model_temporarily_unavailable",
      retryable: true,
      retryAfterSeconds,
      backoff,
      ...requestIdField,
      failureLayer: "model_backend",
      message: MODEL_TEMPORARILY_UNAVAILABLE_MESSAGE,
    };
  }
  if (meta.m5_code === "upstream_error") {
    const generic = { code: "tool_error", message: "The model backend reported an error." };
    const message = getBackendFailureDescriptor(meta.reason)?.message;
    if (meta.layer !== "model_backend" || message === undefined) return { ...generic, ...requestIdField };
    if (Object.prototype.hasOwnProperty.call(meta, "retry_after_seconds") &&
        !Number.isInteger(meta.retry_after_seconds)) return { ...generic, ...requestIdField };
    const seconds = meta.retry_after_seconds;
    return {
      code: "upstream_error",
      retryable: true,
      failureLayer: "model_backend",
      ...(Number.isInteger(seconds) && seconds >= 0 && seconds <= MAX_RETRY_AFTER_SECONDS ? { retryAfterSeconds: seconds } : {}),
      ...requestIdField,
      // Do not trust the tool text for a classified backend failure: the gateway's fixed
      // reason-specific message is the safe client contract.
      message,
    };
  }
  if (!ASK_REFUSAL_RETRYABLE.has(meta.m5_code)) return null;
  const retryable = ASK_REFUSAL_RETRYABLE.get(meta.m5_code);
  const seconds = meta.retry_after_seconds;
  return {
    code: meta.m5_code,
    retryable,
    ...(retryable && Number.isInteger(seconds) && seconds >= 0 && seconds <= MAX_RETRY_AFTER_SECONDS ? { retryAfterSeconds: seconds } : {}),
    ...requestIdField,
    message: typeof text === "string" ? text.trim() : "",
  };
}

function normalizeQuotaFailure(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { reason, scope, window, limit, requested, counted, retry_after_seconds } = value;
  if (
    !QUOTA_REASONS.has(reason) ||
    QUOTA_WINDOWS.get(reason) !== window ||
    !["key", "shared_static_tier"].includes(scope) ||
    !Number.isSafeInteger(limit) || limit < 0 ||
    !Number.isSafeInteger(requested) || requested < 0 ||
    counted !== false ||
    !Number.isSafeInteger(retry_after_seconds) || retry_after_seconds < 1 || retry_after_seconds > MAX_RETRY_AFTER_SECONDS
  ) return null;
  const expectedKeys = scope === "key"
    ? ["counted", "limit", "reason", "requested", "retry_after_seconds", "scope", "used_before", "window"]
    : ["counted", "limit", "reason", "requested", "retry_after_seconds", "scope", "window"];
  expectedKeys.sort();
  const actualKeys = Object.keys(value).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) return null;
  if (scope === "key" && (!Number.isSafeInteger(value.used_before) || value.used_before < 0)) return null;
  return {
    reason,
    scope,
    window,
    limit,
    ...(scope === "key" ? { used_before: value.used_before } : {}),
    requested,
    counted: false,
    retry_after_seconds,
  };
}

function quotaFailureMessage(quota) {
  const shared = quota.scope === "shared_static_tier";
  const prefix = shared ? "Shared static-tier" : "Per-key";
  const subject = shared ? "the shared static-tier bucket" : "your own API key";
  const basis = quota.reason === "rpm"
    ? `${quota.limit} ${quota.limit === 1 ? "request" : "requests"} per minute`
    : quota.reason === "tpm"
      ? `${quota.limit} ${quota.limit === 1 ? "token" : "tokens"} per minute`
      : `${quota.limit} ${quota.limit === 1 ? "token" : "tokens"} per UTC day`;
  const estimate = quota.reason === "rpm" ? "" : ` The request was estimated at ${quota.requested} tokens.`;
  const retryUnit = quota.retry_after_seconds === 1 ? "second" : "seconds";
  const retryGuidance = quota.reason === "rpm" && quota.limit === 0
    ? "The configured request allowance is zero; contact the gateway operator. A retry delay will not restore request capacity."
    : quota.reason === "daily"
      ? `The UTC-day budget resets in ${quota.retry_after_seconds} ${retryUnit}; retry after ${quota.retry_after_seconds} ${retryUnit}.`
      : `The next quota-window expiry is in ${quota.retry_after_seconds} ${retryUnit}; retry after ${quota.retry_after_seconds} ${retryUnit}.`;
  return `${prefix} ${quota.reason} limit reached. This applies to ${subject}, which permits ${basis}.${estimate} This rejected request was not counted. ${retryGuidance}`;
}

function toolResultText(result) {
  const text = Array.isArray(result?.content)
    ? result.content.find((entry) => entry?.type === "text")?.text
    : undefined;
  return typeof text === "string" ? text : "The MCP tool reported an error.";
}

function isSupportedAskTruncation(payload) {
  return payload.truncated === true && payload.finish_reason === ASK_TRUNCATION_FINISH_REASON;
}

function validateWorkId(workId) {
  if (typeof workId !== "string" || !/^cl-[A-Za-z0-9._-]+$/.test(workId)) {
    throw new M5ClientError("invalid_work_id", "A valid code-loop work_id is required.");
  }
}

/**
 * The standalone distributed client must reject content-bearing or malformed adoption reports
 * before it resolves a Keychain credential or serializes any request. The gateway repeats this
 * same closed contract authoritatively; it cannot share the TypeScript source without breaking the
 * npm client's standalone installation boundary.
 */
function isValidAdoptionReport(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const keys = Object.keys(input);
  if (keys.length !== ADOPTION_REPORT_FIELDS.length || keys.some((key) => !ADOPTION_REPORT_FIELDS.includes(key))) return false;
  if (
    !ADOPTION_HARNESSES.has(input.harness) ||
    !ADOPTION_EXECUTION_MODES.has(input.execution_mode) ||
    !ADOPTION_TRAFFIC_PURPOSES.has(input.traffic_purpose) ||
    !ADOPTION_RESULTS.has(input.result) ||
    !ADOPTION_CHECKS.has(input.deterministic_check) ||
    !ADOPTION_USEFULNESS.has(input.reviewer_usefulness) ||
    !ADOPTION_FALLBACKS.has(input.fallback_reason) ||
    !Number.isInteger(input.eligible_opportunities) ||
    input.eligible_opportunities < 0 ||
    input.eligible_opportunities > 10_000
  ) {
    return false;
  }
  if (input.result === "completed") return input.fallback_reason === "none";
  if (input.fallback_reason === "none") return false;
  return (
    (input.result !== "refused" && input.result !== "not_attempted") ||
    (input.deterministic_check === "not_run" && input.reviewer_usefulness === "not_reported")
  );
}

function isValidAdoptionDiagnostic(diagnostic) {
  if (!diagnostic || typeof diagnostic !== "object" || Array.isArray(diagnostic)) return false;
  if (!ADOPTION_DIAGNOSTIC_CODES.has(diagnostic.code)) return false;
  if (diagnostic.code === "invalid_shape" || diagnostic.code === "unknown_field") {
    return hasOnlyKeys(diagnostic, ["code"]);
  }
  if (diagnostic.code === "invalid_field") {
    return hasOnlyKeys(diagnostic, ["code", "field"]) && ADOPTION_DIAGNOSTIC_FIELDS.has(diagnostic.field);
  }
  if (diagnostic.code === "invalid_invariant") {
    return hasOnlyKeys(diagnostic, ["code", "invariant"]) && ADOPTION_DIAGNOSTIC_INVARIANTS.has(diagnostic.invariant);
  }
  return false;
}

function normalizeAdoptionAcknowledgement(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new M5ClientError(
      "invalid_adoption_report",
      "The gateway returned a malformed adoption-report acknowledgement.",
    );
  }

  const keys = Object.keys(result);
  if (
    keys.some((key) => !ADOPTION_ACK_FIELDS.includes(key)) ||
    typeof result.accepted !== "boolean"
  ) {
    throw new M5ClientError(
      "invalid_adoption_report",
      "The gateway returned a malformed adoption-report acknowledgement.",
    );
  }

  const hasDiagnostic = Object.prototype.hasOwnProperty.call(result, "diagnostic");
  if (
    (hasDiagnostic && result.reason !== "invalid_report") ||
    (hasDiagnostic && !isValidAdoptionDiagnostic(result.diagnostic))
  ) {
    throw new M5ClientError(
      "invalid_adoption_report",
      "The gateway returned an unsupported adoption-report diagnostic.",
    );
  }

  // During the rolling upgrade, old gateways report unscoped refusal reasons. Treat them as
  // dropped telemetry acknowledgements at the client boundary so callers cannot mistake a
  // telemetry write limit or storage failure for ask/code_loop/model or owner inference
  // capacity exhaustion. Keep this mapping inside the closed acknowledgement-field contract.
  if (result.accepted === false && result.reason === "daily_capacity_reached") {
    return {
      accepted: false,
      telemetry_recorded: false,
      retention: "dropped",
      inference_availability: "unaffected",
      reason: "telemetry_daily_cap",
      retry_telemetry: "next_utc_day",
    };
  }
  if (result.accepted === false && result.reason === "principal_rate_limited") {
    return {
      accepted: false,
      telemetry_recorded: false,
      retention: "dropped",
      inference_availability: "unaffected",
      reason: "telemetry_rate_limited",
    };
  }
  if (result.accepted === false && result.reason === "storage_unavailable") {
    return {
      accepted: false,
      telemetry_recorded: false,
      retention: "dropped",
      inference_availability: "unaffected",
      reason: "storage_unavailable",
    };
  }

  // A pre-contract gateway only returned { accepted: true }. Keep that response compatible;
  // enriched acknowledgements below are validated and returned without dropping telemetry
  // scope or retention evidence.
  if (keys.length === 1 && result.accepted === true) return { accepted: true };

  const expected = result.retention;
  if (!ADOPTION_RETENTIONS.has(expected)) {
    throw new M5ClientError(
      "invalid_adoption_report",
      "The gateway returned an unsupported adoption-report acknowledgement.",
    );
  }

  if (expected === "retained") {
    if (
      result.accepted !== true ||
      result.telemetry_recorded !== true ||
      result.inference_availability !== "unaffected" ||
      Object.prototype.hasOwnProperty.call(result, "reason") ||
      Object.prototype.hasOwnProperty.call(result, "retry_telemetry")
    ) {
      throw new M5ClientError(
        "invalid_adoption_report",
        "The gateway returned an unsupported retained adoption-report acknowledgement.",
      );
    }
  } else if (expected === "aggregated") {
    if (
      result.accepted !== true ||
      result.telemetry_recorded !== true ||
      result.inference_availability !== "unaffected" ||
      result.reason !== "telemetry_daily_cap" ||
      result.retry_telemetry !== "next_utc_day"
    ) {
      throw new M5ClientError(
        "invalid_adoption_report",
        "The gateway returned an unsupported aggregated adoption-report acknowledgement.",
      );
    }
  } else if (
    result.accepted !== false ||
    result.telemetry_recorded !== false ||
    !ADOPTION_REASONS.has(result.reason) ||
    (result.inference_availability !== undefined && result.inference_availability !== "unaffected") ||
    (result.retry_telemetry !== undefined && result.retry_telemetry !== "next_utc_day") ||
    (result.reason !== "invalid_report" && hasDiagnostic)
  ) {
    throw new M5ClientError(
      "invalid_adoption_report",
      "The gateway returned an unsupported dropped adoption-report acknowledgement.",
    );
  }

  return Object.fromEntries(
    ADOPTION_ACK_FIELDS
      .filter((field) => Object.prototype.hasOwnProperty.call(result, field))
      .map((field) => [field, result[field]]),
  );
}

function validSchemaGrounding(result) {
  const g = result.schema_grounding;
  if (!g || g.schema_version !== 1 || !Array.isArray(g.checks) || g.checks.length > 8) return false;
  if (g.state === "not-requested") return g.checks.length === 0;
  if (!["passed", "failed", "skipped"].includes(g.state) || !g.checks.length) return false;
  const names = new Set();
  for (const c of g.checks) {
    if (!c || typeof c.name !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,79}$/.test(c.name) || names.has(c.name) ||
        typeof c.ran !== "boolean" || typeof c.output_tail !== "string" || c.output_tail.length > 4096 ||
        !(c.exit_code === null || (Number.isInteger(c.exit_code) && c.exit_code >= 0 && c.exit_code <= 255)) ||
        (!c.ran && c.exit_code !== null)) return false;
    names.add(c.name);
  }
  const allPassed = g.checks.every(c => c.ran && c.exit_code === 0);
  if (g.state === "passed") return allPassed;
  return !allPassed && result.diff === "" && result.summary === "" &&
    (g.state !== "skipped" || g.checks.every(c => !c.ran));
}

function validateCodeResult(result) {
  if (!result || typeof result !== "object") {
    throw new M5ClientError("invalid_code_result", "The code-loop result is malformed.");
  }
  if (
    result.feedback_handle !== undefined &&
    (typeof result.feedback_handle !== "string" || !FEEDBACK_HANDLE_PATTERN.test(result.feedback_handle))
  ) {
    throw new M5ClientError("invalid_code_result", "The code-loop result returned malformed feedback metadata.");
  }
  if (result.status === "running") return result;
  if (
    !CODE_LOOP_TERMINAL_STATUSES.has(result.status) ||
    !validSchemaGrounding(result) ||
    typeof result.diff !== "string" ||
    !Array.isArray(result.changed_files) ||
    !Array.isArray(result.scope_violations) ||
    !Array.isArray(result.protected_violations) ||
    !result.check ||
    typeof result.check !== "object" ||
    typeof result.check.ran !== "boolean" ||
    (result.check.ran
      ? result.check.skip_reason !== null
      : !CODE_LOOP_CHECK_SKIP_REASONS.has(result.check.skip_reason)) ||
    (result.status === "completed" ? result.completion_state !== "complete" : result.completion_state !== "unfinished") ||
    !result.usage ||
    typeof result.usage !== "object" ||
    !Number.isInteger(result.usage.turns) ||
    result.usage.turns < 0 ||
    !result.execution ||
    typeof result.execution !== "object" ||
    result.execution.harness_version !== CODE_LOOP_RESULT_HARNESS_VERSION ||
    result.execution.capabilities?.result_scope !== CODE_LOOP_RESULT_SCOPE_CAPABILITY ||
    result.execution.capabilities?.completion_accounting !== CODE_LOOP_COMPLETION_ACCOUNTING_CAPABILITY ||
    !result.execution.effective_caps ||
    !Number.isInteger(result.execution.effective_caps.turns) ||
    result.usage.turns > result.execution.effective_caps.turns
  ) {
    throw new M5ClientError(
      "invalid_code_result",
      "A terminal code-loop result must include the current bounded-scope/completion contract, diff, and verification evidence.",
    );
  }
  return result;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Best-effort local tailnet state (#242). Returns up/down/unknown and never
 * throws: an absent CLI, a timeout, or a malformed injected probe all mean
 * unknown, never a fabricated down. Only consulted after a private-path
 * transport failure, never on the hot path.
 */
export function probeTailnetStatus(tailnetProbe) {
  const probe = tailnetProbe ?? defaultTailnetProbe;
  return (async () => {
    try {
      const status = await probe();
      if (status === "up" || status === "down" || status === "unknown") return status;
      return "unknown";
    } catch {
      return "unknown";
    }
  })();
}

export function defaultTailnetProbe(execImpl = nodeExecFile) {
  return new Promise((resolve) => {
    execImpl("tailscale", ["status"], { timeout: 5_000, killSignal: "SIGTERM" }, (error) => {
      if (!error) {
        resolve("up");
        return;
      }
      // Only a clean non-zero exit from a real tailscale CLI means down.
      // Missing binaries, timeouts, permission errors, and anything else
      // mean unknown: never fabricate a down state without evidence.
      if (typeof error.code === "number") {
        resolve("down");
        return;
      }
      resolve("unknown");
    });
  });
}

const OWNER_CLIENT_LABEL_PATTERN = /^[A-Za-z0-9._:@/-]{1,64}$/;
const CLIENT_LABEL_GIT_TIMEOUT_MS = 1_000;

/**
 * Sanitize an owner project/client label into the gateway's bounded `X-M5-Client` alphabet
 * (`[A-Za-z0-9._:@/-]{1,64}`, INFER-780). Returns `null` when nothing valid remains.
 */
export function sanitizeClientLabel(value) {
  if (typeof value !== "string") return null;
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._:@/-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return cleaned.length > 0 && OWNER_CLIENT_LABEL_PATTERN.test(cleaned) ? cleaned : null;
}

/**
 * Extract the canonical repository slug from a git remote URL (HTTPS, SSH, SCP-style, or path).
 */
export function parseRepoNameFromRemoteUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  let pathPart = trimmed;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname.replace(/\/+$/, "");
    } catch {
      return null;
    }
    if (pathPart.length === 0) return null;
  } else if (/^[^/]+:/.test(trimmed) && !/^[A-Za-z]:\\/.test(trimmed)) {
    // SCP-style remote such as git@github.com:org/repo.git
    pathPart = trimmed.slice(trimmed.indexOf(":") + 1).replace(/\/+$/, "");
  }
  const slashIdx = pathPart.lastIndexOf("/");
  const segment = (slashIdx >= 0 ? pathPart.slice(slashIdx + 1) : pathPart).replace(/\.git$/i, "");
  return sanitizeClientLabel(segment);
}

function cleanGitEnv(env) {
  const cleaned = { ...(env ?? process.env) };
  delete cleaned.GIT_DIR;
  delete cleaned.GIT_WORK_TREE;
  delete cleaned.GIT_INDEX_FILE;
  delete cleaned.GIT_COMMON_DIR;
  return cleaned;
}

function runGitCaptureSync(args, cwd, env, spawnImpl) {
  try {
    const result = spawnImpl("git", args, {
      cwd,
      env: cleanGitEnv(env),
      encoding: "utf8",
      maxBuffer: 4096,
      timeout: CLIENT_LABEL_GIT_TIMEOUT_MS,
      killSignal: "SIGTERM",
    });
    if (result?.error || result?.status !== 0 || typeof result?.stdout !== "string") {
      return null;
    }
    const trimmed = result.stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the bounded `X-M5-Client` project label for owner traffic (INFER-780).
 * Precedence: explicit `clientLabel` option (`null` disables), `M5_CLIENT` env var,
 * canonical git repository name from `remote.origin.url` (handles worktrees and container
 * mounts like `/workspace`), then `git rev-parse --git-common-dir` (handles local-only repos
 * and sibling worktrees like `<repo>-worktrees/<branch>`). Synchronous and never throws so
 * fake-timer callers and startup paths never race with async subprocess I/O.
 */
export function resolveOwnerClientLabel({
  clientLabel,
  env = process.env,
  cwd = process.cwd(),
  spawnSync = nodeSpawnSync,
} = {}) {
  if (clientLabel === null) return null;
  if (typeof clientLabel === "string") return sanitizeClientLabel(clientLabel);
  if (typeof env?.M5_CLIENT === "string") {
    const fromEnv = sanitizeClientLabel(env.M5_CLIENT);
    if (fromEnv !== null) return fromEnv;
  }
  const remoteUrl = runGitCaptureSync(["config", "--get", "remote.origin.url"], cwd, env, spawnSync);
  if (remoteUrl !== null) {
    const fromRemote = parseRepoNameFromRemoteUrl(remoteUrl);
    if (fromRemote !== null) return fromRemote;
  }
  const commonDir = runGitCaptureSync(["rev-parse", "--git-common-dir"], cwd, env, spawnSync);
  if (commonDir !== null) {
    const resolved = resolvePath(cwd, commonDir);
    const base = basename(resolved);
    const candidate = base === ".git" ? basename(dirname(resolved)) : base.replace(/\.git$/i, "");
    return sanitizeClientLabel(candidate);
  }
  return null;
}

/**
 * Resolve the selected credential once, then retain it only in closure scope.
 */
export async function createM5Client({
  gatewayUrl,
  fallbackGatewayUrl,
  profile,
  endpoint = "public",
  credentialStore = createPlatformCredentialStore(),
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
  sleep = delay,
  adoptionSpool = createFileAdoptionSpool(),
  localProbes,
  clientLabel,
}) {
  if (localProbes !== undefined && (typeof localProbes !== "object" || localProbes === null || Array.isArray(localProbes))) {
    throw new M5ClientError(
      "invalid_config",
      "localProbes must be an object with optional probe functions.",
    );
  }
  if (endpoint !== "public" && endpoint !== "private") {
    throw new M5ClientError(
      "invalid_config",
      "The gateway endpoint kind must be public or private.",
    );
  }
  // Library boundary (#154): reject out-of-range bounds before credential resolution or
  // network access. The default above stays the exact stock 30 s for omitting callers.
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < M5_ASK_TIMEOUT_MS_MIN ||
    timeoutMs > M5_ASK_TIMEOUT_MS_MAX
  ) {
    throw new M5ClientError(
      "invalid_config",
      "timeoutMs must be an integer number of milliseconds from 1000 to 600000.",
    );
  }
  const origin = normalizeGatewayUrl(gatewayUrl, "gatewayUrl", {
    allowHttp: endpoint === "private",
  });
  // INFER-769: an optional second origin (for example a public Cloudflare Tunnel behind a
  // Tailscale primary). It is tried only when the primary fails at the transport layer
  // before any HTTP response; every HTTP response — including 4xx/5xx — stays fail-closed.
  const fallbackOrigin =
    fallbackGatewayUrl === undefined
      ? undefined
      : normalizeGatewayUrl(fallbackGatewayUrl, "fallbackGatewayUrl", {
          // INFER-769: the fallback is the public tunnel, so it must always use HTTPS,
          // even when the primary is a private (possibly http) tailnet endpoint.
          allowHttp: false,
        });
  const origins =
    fallbackOrigin === undefined || fallbackOrigin === origin ? [origin] : [origin, fallbackOrigin];
  const resolvedClientLabel = resolveOwnerClientLabel({ clientLabel });
  let nextId = 1;
  // INFER-769: session ids are per-origin. A session established on one origin must
  // never be presented to another origin.
  const sessionIds = new Map();
  let token;
  let tokenPromise;
  const secrets = [];

  async function resolveToken() {
    if (token !== undefined) return token;
    if (tokenPromise) return tokenPromise;
    const pending = (async () => {
      let resolved;
      try {
        resolved = await credentialStore.resolve(profile);
      } catch (error) {
        if (error instanceof M5ClientError) throw error;
        throw new M5ClientError(
          "credential_unavailable",
          "The selected profile credential could not be resolved.",
        );
      }
      if (typeof resolved !== "string" || resolved.length === 0) {
        throw new M5ClientError("missing_credential", "The selected credential is empty.");
      }
      token = resolved;
      secrets.push(resolved);
      return resolved;
    })();
    tokenPromise = pending;
    try {
      return await pending;
    } catch (error) {
      // A long-lived stdio bridge must recover when Keychain was briefly unavailable. Do not cache
      // the rejected promise (or its error); a later RPC gets one fresh credential resolution.
      if (tokenPromise === pending) tokenPromise = undefined;
      throw error;
    }
  }

  // INFER-769: try each configured origin in order. A transport failure before any HTTP
  // response (connect timeout, DNS failure, refused/reset connection) fails over to the
  // next origin. Any HTTP response — including 401/403/404/429/5xx — is fail-closed and
  // returned directly; it never triggers failover. With a single origin the behaviour is
  // byte-for-byte identical to the pre-fallback client.
  async function request(message, retrySession = true) {
    for (let index = 0; index < origins.length; index += 1) {
      const attemptEndpoint = index === 0 ? endpoint : "public";
      try {
        return await requestViaOrigin(
          message,
          origins[index],
          retrySession,
          index === origins.length - 1,
          attemptEndpoint,
        );
      } catch (error) {
        // The final origin always classifies its own failure, so this loop always
        // returns or throws; the continue is only reachable with a fallback left.
        if (error instanceof PreResponseTransportFailure) continue;
        throw error;
      }
    }
    throw new M5ClientError("client_error", "M5 client request failed.");
  }

  /**
   * INFER-806: an ask ran into this client's own timeout before any response. Ask the same origin
   * for model_status, which needs no inference slot but does wait for the backend, and for a plain
   * ping, which waits for nothing: either answer proves that the gateway is up. Returns null when
   * neither comes; otherwise what is known about load. Never throws.
   */
  async function probeSlowAnswer(message, attemptOrigin) {
    const args = message.params.arguments;
    const model = message.params.name === "ask" ? args?.model : args?.tasks?.[0]?.model;
    const [status, ping] = await Promise.all([
      probeRpc(attemptOrigin, SLOW_ANSWER_PROBE_ID, "tools/call", { name: "model_status", arguments: { model } }),
      probeRpc(attemptOrigin, SLOW_ANSWER_PING_ID, "ping"),
    ]);
    if (status === null && ping === null) return null;
    try {
      return describeSlowAnswer(toolPayload(status?.result));
    } catch {
      return describeSlowAnswer(null);
    }
  }

  /** One bounded JSON-RPC call for the probe; null unless the gateway answered this very request. */
  async function probeRpc(attemptOrigin, id, method, params) {
    const sessionId = sessionIds.get(attemptOrigin);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SLOW_ANSWER_PROBE_TIMEOUT_MS);
    try {
      const response = await fetchImpl(`${attemptOrigin}/mcp`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${await resolveToken()}`,
          "user-agent": `m5-cli/${M5_CLIENT_VERSION}`,
          ...(resolvedClientLabel === null ? {} : { "x-m5-client": resolvedClientLabel }),
          ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }),
        signal: controller.signal,
      });
      // Only a JSON-RPC answer to this very request proves that the gateway is up. A status code or
      // a page can come from the tunnel or a proxy in front of a dead one.
      const parsed = await response.json();
      return parsed?.jsonrpc === "2.0" && parsed.id === id ? parsed : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestViaOrigin(
    message,
    attemptOrigin,
    retrySession,
    isLastOrigin,
    attemptEndpoint = endpoint,
  ) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let headersReceived = false;
    let fetchStarted = false;
    try {
      const resolvedToken = await resolveToken();
      const sessionId = sessionIds.get(attemptOrigin) ?? null;
      const body = JSON.stringify(message);
      fetchStarted = true;
      const response = await fetchImpl(`${attemptOrigin}/mcp`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${resolvedToken}`,
          "user-agent": `m5-cli/${M5_CLIENT_VERSION}`,
          // INFER-573: this client accepts the async job tools on an ask-scope key.
          "x-m5-client-features": "ask-jobs",
          ...(resolvedClientLabel === null ? {} : { "x-m5-client": resolvedClientLabel }),
          ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
        },
        body,
        signal: controller.signal,
      });
      // Fetch resolving means response headers have arrived, even when an error-status body
      // still needs inspection. Keep timeout diagnostics tied to the real response stage.
      headersReceived = true;

      if ((response.status === 404 || response.status === 410) && sessionId !== null && retrySession) {
        // A stale-session retry is an HTTP-level recovery on the same origin, not a
        // transport failover: stay on the origin that answered.
        sessionIds.delete(attemptOrigin);
        return requestViaOrigin(message, attemptOrigin, false, isLastOrigin, attemptEndpoint);
      }
      if (response.status === 401 || response.status === 403) {
        throw new M5ClientError(
          "rejected_credential",
          credentialFailureMessage("rejected_credential", profile),
          credentialErrorOptions("rejected_credential", profile, {
            httpStatus: response.status,
            failureLayer: "authentication",
            retryable: false,
          }),
        );
      }
      if (response.status >= 400) {
        throw await gatewayHttpError(response, profile, attemptEndpoint, "MCP gateway");
      }

      const returnedSession = response.headers.get("mcp-session-id");
      if (returnedSession) sessionIds.set(attemptOrigin, returnedSession);
      // Keep the same abort deadline active through body consumption. Fetch resolving headers
      // is not completion: a peer can otherwise hold this sequential stdio bridge forever.
      const text = await response.text();
      if (text.trim() === "") {
        if (message.id === undefined || message.id === null) return null;
        throw new M5ClientError(
          "empty_response",
          "The MCP gateway returned an empty response for a request.",
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new M5ClientError(
          "malformed_mcp",
          "The MCP gateway returned malformed JSON.",
        );
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        parsed.jsonrpc !== "2.0"
      ) {
        throw new M5ClientError(
          "malformed_mcp",
          "The MCP gateway returned a malformed JSON-RPC envelope.",
        );
      }
      const hasResult = Object.prototype.hasOwnProperty.call(parsed, "result");
      const hasError = Object.prototype.hasOwnProperty.call(parsed, "error");
      const validError =
        !hasError ||
        (parsed.error &&
          typeof parsed.error === "object" &&
          Number.isInteger(parsed.error.code) &&
          typeof parsed.error.message === "string");
      // JSON-RPC 2.0: a parse error or an invalid request may carry id null, because the server
      // could not read the request's id. Every other response must echo the request's id.
      const nullIdAllowed = hasError && validError && parsed.id === null
        && (parsed.error.code === -32700 || parsed.error.code === -32600);
      if (
        hasResult === hasError ||
        !validError ||
        (message.id !== undefined &&
          message.id !== null &&
          parsed.id !== message.id &&
          !nullIdAllowed)
      ) {
        throw new M5ClientError(
          "malformed_mcp",
          "The MCP gateway returned a malformed JSON-RPC envelope.",
        );
      }
      // A permitted id-null error answers this request: restore its id so the caller (the stdio
      // bridge in particular) can correlate it. Done before redaction, which covers the id too.
      if (nullIdAllowed && (typeof message.id === "string"
        || (typeof message.id === "number" && Number.isFinite(message.id)))) parsed.id = message.id;
      return redactValue(parsed, secrets);
    } catch (error) {
      // The tailnet layer applies only before response headers: a reset
      // after HTTP 200 means the gateway was reached (and may have accepted
      // the operation), so it must never be relabeled local.
      const preHeaders = !headersReceived;
      // A nested origin attempt (the stale-session retry below) may have signalled failover;
      // re-throw it so the origin loop acts on it instead of classifying it as a final error.
      if (error instanceof PreResponseTransportFailure) throw error;
      // INFER-806: before calling a slow ask a transport failure, see whether this origin answers.
      // If it does, the ask was probably accepted, so it is not sent again to the next origin either.
      if (controller.signal.aborted && fetchStarted && preHeaders && isAskCall(message)) {
        const slow = await probeSlowAnswer(message, attemptOrigin);
        if (slow !== null) {
          throw new M5ClientError(
            "timeout",
            `The M5 gateway is up but had not answered this ask after ${Math.round(timeoutMs / 1_000)} s` +
              `${slow.busy ? "; it is busy" : ""}${slow.text === "" ? "" : ` (${slow.text})`}. ` +
              "The call may still be running or queued." +
              `${slow.busy ? ` Check model_status in about ${SLOW_ANSWER_RETRY_AFTER_SECONDS} s before retrying.` : " Check model_status before retrying."}`,
            {
              diagnosticCode: slow.busy ? "gateway_busy" : "response_timeout",
              failureLayer: "gateway_health",
              retryable: true,
              ...(slow.busy ? { retryAfterSeconds: SLOW_ANSWER_RETRY_AFTER_SECONDS } : {}),
              remediation: slowAnswerRemediation(),
            },
          );
        }
      }
      // INFER-769: fail over to the next configured origin only on a transport failure
      // before any HTTP response arrived. Any HTTP response — including 401/403/404/429/5xx —
      // and any post-header failure is fail-closed and classified below, never failed over.
      // Only a failure after fetchImpl was actually invoked counts: a timeout or
      // M5ClientError during resolveToken() or a pre-fetch serialization error must
      // not trigger a bogus failover.
      if (!isLastOrigin && fetchStarted && preHeaders && !(error instanceof M5ClientError)) {
        throw new PreResponseTransportFailure();
      }
      if (controller.signal.aborted) {
        if (attemptEndpoint === "private" && preHeaders) {
          const tailnet = await probeTailnetStatus(localProbes?.tailnet);
          if (tailnet === "down") {
            throw new M5ClientError("timeout", "The private M5 gateway request timed out because the local tailnet is unavailable. Start Tailscale and check the route.", {
              diagnosticCode: "connect_timeout",
              failureLayer: "local_tailnet_unavailable",
              retryable: false,
              remediation: localTailnetRemediation(profile),
            });
          }
        }
        throw new M5ClientError("timeout", gatewayTimeoutMessage(attemptEndpoint, preHeaders, "M5 gateway request"), {
          diagnosticCode: "connect_timeout",
          failureLayer: "gateway_transport",
          retryable: true,
          remediation: transportRemediation(profile),
        });
      }
      if (error instanceof M5ClientError) throw error;
      const diagnosticCode = networkDiagnosticCode(error);
      if (attemptEndpoint === "private" && preHeaders) {
        const tailnet = await probeTailnetStatus(localProbes?.tailnet);
        if (tailnet === "down") {
          throw new M5ClientError(
            "network_failure",
            `The M5 gateway transport failed (${diagnosticCode}).`,
            {
              diagnosticCode,
              failureLayer: "local_tailnet_unavailable",
              retryable: false,
              remediation: localTailnetRemediation(profile),
            },
          );
        }
      }
      throw new M5ClientError(
        "network_failure",
        `The M5 gateway transport failed (${diagnosticCode}).`,
        {
          diagnosticCode,
          failureLayer: "gateway_transport",
          retryable: true,
          remediation: transportRemediation(profile),
        },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // INFER-769: same origin failover as `request` — a pre-response transport failure moves to
  // the next origin; any HTTP response is fail-closed.
  async function requestExecutionFeedback(feedbackHandle, usefulness) {
    for (let index = 0; index < origins.length; index += 1) {
      const attemptEndpoint = index === 0 ? endpoint : "public";
      try {
        return await requestExecutionFeedbackViaOrigin(
          feedbackHandle,
          usefulness,
          origins[index],
          index === origins.length - 1,
          attemptEndpoint,
        );
      } catch (error) {
        if (error instanceof PreResponseTransportFailure) continue;
        throw error;
      }
    }
    throw new M5ClientError("client_error", "M5 client request failed.");
  }

  async function requestExecutionFeedbackViaOrigin(
    feedbackHandle,
    usefulness,
    attemptOrigin,
    isLastOrigin,
    attemptEndpoint = endpoint,
  ) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let headersReceived = false;
    let fetchStarted = false;
    try {
      const resolvedToken = await resolveToken();
      const body = JSON.stringify({ usefulness });
      fetchStarted = true;
      const response = await fetchImpl(`${attemptOrigin}/execution-feedback/${feedbackHandle}`, {
        method: "PUT",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${resolvedToken}`,
          "user-agent": `m5-cli/${M5_CLIENT_VERSION}`,
          ...(resolvedClientLabel === null ? {} : { "x-m5-client": resolvedClientLabel }),
        },
        body,
        signal: controller.signal,
      });

      // Keep the same deadline active through body consumption. Error bodies are deliberately
      // discarded so a gateway cannot reflect prompts, handles, or credentials into the CLI.
      headersReceived = true;
      const text = await response.text();
      if (response.status === 201 || response.status === 200) {
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new M5ClientError(
            "malformed_execution_feedback",
            "The gateway returned a malformed execution-feedback acknowledgement.",
          );
        }
        const expectedKind = response.status === 201 ? "recorded" : "unchanged";
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          Object.keys(parsed).length !== 1 ||
          parsed.kind !== expectedKind
        ) {
          throw new M5ClientError(
            "malformed_execution_feedback",
            "The gateway returned an invalid execution-feedback acknowledgement.",
          );
        }
        return { kind: expectedKind };
      }
      if (response.status === 401 || response.status === 403) {
        throw new M5ClientError(
          "rejected_credential",
          credentialFailureMessage("rejected_credential", profile),
          credentialErrorOptions("rejected_credential", profile, {
            httpStatus: response.status,
            failureLayer: "authentication",
            retryable: false,
          }),
        );
      }
      if (response.status === 400 || response.status === 413) {
        throw new M5ClientError(
          "invalid_execution_feedback",
          "The execution-feedback request was rejected by the gateway.",
          { httpStatus: response.status, failureLayer: "gateway_protocol", retryable: false },
        );
      }
      if (response.status === 404) {
        throw new M5ClientError(
          "execution_feedback_not_found",
          "The execution-feedback handle was not found or is not available.",
          { httpStatus: response.status, failureLayer: "gateway_health", retryable: false },
        );
      }
      if (response.status === 409) {
        throw new M5ClientError(
          "execution_feedback_conflict",
          "The execution-feedback handle is already judged or ineligible.",
          { httpStatus: response.status, failureLayer: "gateway_protocol", retryable: false },
        );
      }
      throw await gatewayHttpError(response, profile, attemptEndpoint, "execution-feedback gateway", text);
    } catch (error) {
      // The tailnet layer applies only before response headers: a reset
      // after HTTP 200 means the gateway was reached (and may have accepted
      // the operation), so it must never be relabeled local.
      const preHeaders = !headersReceived;
      // INFER-769: fail over only on a transport failure before any HTTP response; every
      // HTTP response stays fail-closed and is classified below. Only a failure after
      // fetchImpl was actually invoked counts, and never an M5ClientError raised before
      // fetch (for example during resolveToken()).
      if (!isLastOrigin && fetchStarted && preHeaders && !(error instanceof M5ClientError)) {
        throw new PreResponseTransportFailure();
      }
      if (controller.signal.aborted) {
        if (attemptEndpoint === "private" && preHeaders) {
          const tailnet = await probeTailnetStatus(localProbes?.tailnet);
          if (tailnet === "down") {
            throw new M5ClientError("timeout", "The private execution-feedback request timed out because the local tailnet is unavailable. Start Tailscale and check the route.", {
              diagnosticCode: "connect_timeout",
              failureLayer: "local_tailnet_unavailable",
              retryable: false,
              remediation: localTailnetRemediation(profile),
            });
          }
        }
        throw new M5ClientError("timeout", gatewayTimeoutMessage(attemptEndpoint, preHeaders, "execution-feedback request"), {
          diagnosticCode: "connect_timeout",
          failureLayer: "gateway_transport",
          retryable: true,
          remediation: transportRemediation(profile),
        });
      }
      if (error instanceof M5ClientError) throw error;
      const diagnosticCode = networkDiagnosticCode(error);
      if (attemptEndpoint === "private" && preHeaders) {
        const tailnet = await probeTailnetStatus(localProbes?.tailnet);
        if (tailnet === "down") {
          throw new M5ClientError(
            "network_failure",
            `The M5 gateway transport failed (${diagnosticCode}).`,
            {
              diagnosticCode,
              failureLayer: "local_tailnet_unavailable",
              retryable: false,
              remediation: localTailnetRemediation(profile),
            },
          );
        }
      }
      throw new M5ClientError(
        "network_failure",
        `The M5 gateway transport failed (${diagnosticCode}).`,
        {
          diagnosticCode,
          failureLayer: "gateway_transport",
          retryable: true,
          remediation: transportRemediation(profile),
        },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // Adoption telemetry must survive the transport outage it reports on (#242). On a
  // retryable transport failure the validated, content-free report is spooled locally and
  // the thrown error carries the closed evidence-recovery shape; every other failure keeps
  // the existing strict semantics with no spool side effect.
  async function spoolAdoptionOutage({ error, input }) {
    const transportOutage =
      error instanceof M5ClientError &&
      ADOPTION_SPOOL_TRANSPORT_CODES.has(error.code) &&
      (error.retryable !== false || error.failureLayer === "local_tailnet_unavailable");
    if (!transportOutage || !adoptionSpool) return safeError(error, secrets, profile);
    const evidenceRecovery =
      (await spoolAdoptionOutageReport(adoptionSpool, {
        profile,
        report: input,
        secrets,
        failure: { code: error.code, diagnosticCode: error.diagnosticCode },
      })) ?? { status: "spool_failed", action: "retry_same_tool_call" };
    return safeError(
      new M5ClientError(error.code, error.message, {
        httpStatus: error.httpStatus,
        diagnosticCode: error.diagnosticCode,
        failureLayer: error.failureLayer,
        retryable: error.retryable,
        remediation: error.remediation,
        evidenceRecovery,
      }),
      secrets,
      profile,
    );
  }

  // #487: every tools/call that carries `content_capture` passes this one boundary, whichever
  // public entry point (ask, codeRun, tool, rpc, the stdio bridge) sent it: validate the value,
  // require the live schema to advertise the opt-out before any content leaves, and require the
  // gateway's confirmation before the result is returned.
  async function guardedRequest(original, { preflighted = false } = {}) {
    // INFER-533: validate and send one snapshot taken before the first await, so a caller that
    // reuses and changes its arguments object during the preflight cannot drop the opt-out.
    // The original is validated first: serialization would silently drop a supplied
    // `content_capture: undefined`, which must be refused, not sent under the default policy.
    // Every envelope is snapshotted, whatever its method: a reused envelope changed into an
    // opt-out tools/call during an await must not reach the wire unchecked. A failure while
    // reading or serializing the caller's object (a throwing getter or toJSON, a cycle) gets a
    // fixed diagnostic: its own message may carry request content.
    // One guarded boundary for everything read from the caller (INFER-533): the envelope must be
    // a plain object, and so must its serialized snapshot (a toJSON may turn it into an array or
    // another call). Anything thrown inside that is not the guard's own error, including from a
    // proxy trap, a getter or a toJSON, becomes a fixed diagnostic.
    let requested;
    let message;
    let captureTool;
    try {
      // Realm-independent plain-object check: the prototype is null or some realm's
      // Object.prototype (whose own prototype is null), as for an object from a vm context.
      const proto = original !== null && typeof original === "object" ? Object.getPrototypeOf(original) : undefined;
      if (proto === undefined || Array.isArray(original)
        || (proto !== null && Object.getPrototypeOf(proto) !== null)) {
        throw guardError("A JSON-RPC request must be a plain object; nothing was sent.");
      }
      requested = contentCaptureToolCall(original);
      message = JSON.parse(JSON.stringify(original));
      if (message === null || typeof message !== "object" || Array.isArray(message)) {
        throw guardError("A JSON-RPC request must serialize to a single object; nothing was sent.");
      }
      captureTool = contentCaptureToolCall(message);
    } catch (error) {
      const fixed = error !== null && typeof error === "object" ? GUARD_ERRORS.get(error) : undefined;
      if (fixed !== undefined) throw new M5ClientError("invalid_input", fixed);
      throw new M5ClientError("invalid_input", "The request could not be read or serialized; nothing was sent.");
    }
    if (captureTool !== null && !(typeof message.id === "string"
      || (typeof message.id === "number" && Number.isFinite(message.id)))) {
      // A notification gets no response, and an object or array id cannot be matched to the
      // response, so suppression could never be confirmed: refuse before anything runs.
      throw new M5ClientError("invalid_input", "An opt-out tools/call needs a string or numeric request id; nothing was sent.");
    }
    if (captureTool !== requested) {
      throw new M5ClientError("invalid_input", "content_capture did not survive serialization; nothing was sent.");
    }
    if (captureTool !== null && !preflighted) await requireContentCaptureSupport(captureTool);
    const response = await request(message);
    return captureTool === null ? response : assertContentSuppressionConfirmed(captureTool, response);
  }

  async function callToolResponse(name, args, options = {}) {
    let response;
    try {
      response = await guardedRequest({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      }, options);
    } catch (error) {
      throw safeError(error, secrets, profile);
    }
    if (response?.error) {
      throw new M5ClientError(
        "mcp_error",
        redactText(rpcErrorMessage(response), secrets),
      );
    }
    return response;
  }

  // #487: an older gateway silently ignores an unknown `content_capture` argument and would then
  // capture the content, so the live tool schema must advertise the opt-out before any content
  // is sent. Returns the catalogue so a caller can reuse it for other schema checks.
  async function requireContentCaptureSupport(toolName) {
    const catalogue = await client.rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} });
    const tools = catalogue?.result?.tools;
    const schema = Array.isArray(tools)
      ? tools.find((tool) => tool?.name === toolName)?.inputSchema?.properties?.content_capture
      : undefined;
    if (catalogue?.error || !Array.isArray(schema?.enum) || !schema.enum.includes(CONTENT_CAPTURE_NONE)) {
      throw new M5ClientError(
        "content_capture_unsupported",
        "The gateway does not advertise content_capture 'none' for this tool; no content was sent.",
      );
    }
    return catalogue;
  }

  async function toolPayloadCall(name, args, options = {}) {
    const response = await callToolResponse(name, args, options);
    try {
      return redactValue(toolPayload(response?.result), secrets);
    } catch (error) {
      throw safeError(error, secrets, profile);
    }
  }

  const client = {
    async rpc(message) {
      try {
        return await guardedRequest(message);
      } catch (error) {
        throw safeError(error, secrets, profile);
      }
    },

    async tool(name, args) {
      return toolPayloadCall(name, args);
    },

    async models() {
      try {
        const response = await callToolResponse("list_models", {});
        const result = response?.result;
        if (!result || typeof result !== "object") {
          throw new M5ClientError(
            "malformed_mcp",
            "The MCP tool result is malformed.",
          );
        }
        if (result.isError === true) {
          const text = toolText(result);
          throw new M5ClientError(
            "tool_error",
            typeof text === "string" ? text : "The MCP tool reported an error.",
          );
        }

        if (Object.prototype.hasOwnProperty.call(result, "structuredContent")) {
          return parseStructuredModelsPayload(result.structuredContent);
        }

        const text = toolText(result);
        const models = parseModels(text);
        if (
          models.length === 0 &&
          !(typeof text === "string" && /^No models are available/i.test(text))
        ) {
          throw new M5ClientError(
            "malformed_mcp",
            "The model catalogue response is malformed.",
          );
        }
        return { models };
      } catch (error) {
        throw safeError(error, secrets, profile);
      }
    },

    async ask(input) {
      if (
        !input ||
        typeof input !== "object" ||
        typeof input.model !== "string" ||
        typeof input.prompt !== "string"
      ) {
        throw new M5ClientError(
          "invalid_input",
          "ask requires JSON with non-empty model and prompt strings.",
        );
      }
      const suppressContent = requestsContentSuppression(input);
      const response = await callToolResponse("ask", input);
      const result = redactValue(response?.result, secrets);
      if (!result || typeof result !== "object") {
        throw new M5ClientError("malformed_mcp", "The ask tool returned malformed content.");
      }
      if (result.isError === true) {
        if (result.structuredContent !== undefined) {
          try {
            const structured = normalizeAskPayload(result.structuredContent, input.model);
            if (isSupportedAskTruncation(structured)) {
              return suppressContent ? confirmContentSuppression(structured, result?._meta?.content_capture) : structured;
            }
          } catch (error) {
            if (error instanceof M5ClientError && error.code === "content_capture_unconfirmed") throw error;
            // A broken structured error payload must not mask the real tool_error content.
          }
        }
        const metaRefusal = askRefusalFromMeta(result, toolResultText(result));
        const refusal = metaRefusal ?? classifyAskRefusal(toolResultText(result));
        if (refusal !== null) {
          throw new M5ClientError(refusal.code, refusal.message, {
            retryable: refusal.retryable,
            failureLayer: refusal.failureLayer,
            retryAfterSeconds: refusal.retryAfterSeconds,
            quota: refusal.quota,
            backoff: refusal.backoff,
            requestId: refusal.requestId ?? (
              refusal.code !== "tool_error" && isValidRequestId(result?._meta?.request_id)
                ? result._meta.request_id
                : undefined
            ),
          });
        }
        throw new M5ClientError(
          "tool_error",
          toolResultText(result),
        );
      }
      if (suppressContent) {
        // A gateway that advertised the opt-out confirms it on every successful ask.
        const payload = result.structuredContent !== undefined
          ? normalizeAskPayload(result.structuredContent, input.model)
          : null;
        if (payload === null) {
          throw new M5ClientError("content_capture_unconfirmed", "The gateway did not confirm content_capture suppression.");
        }
        return confirmContentSuppression(payload, result?._meta?.content_capture);
      }
      if (result.structuredContent !== undefined) {
        return normalizeAskPayload(result.structuredContent, input.model);
      }
      const text = Array.isArray(result.content)
        ? result.content.find((entry) => entry?.type === "text")?.text
        : undefined;
      if (typeof text !== "string") {
        throw new M5ClientError("malformed_mcp", "The ask tool returned malformed content.");
      }
      return {
        model: input.model,
        text,
        finish_reason: null,
        truncated: null,
        metered: true,
        usage: emptyAskUsage(),
      };
    },

    async reportAdoption(input) {
      if (!isValidAdoptionReport(input)) {
        throw new M5ClientError(
          "invalid_adoption_report",
          "adoption report must use the closed, content-free evidence contract.",
        );
      }
      try {
        // Adoption refusals are still useful acknowledgements. Read the structured result even
        // when an older gateway marks a telemetry-only refusal as an MCP tool error; ask and
        // code-loop tool errors retain their existing strict client.tool() semantics.
        const response = await callToolResponse("record_adoption_evidence", input);
        const result = response?.result;
        if (result?.structuredContent !== undefined) {
          return normalizeAdoptionAcknowledgement(result.structuredContent);
        }
        if (result?.isError === true) {
          throw new M5ClientError("tool_error", toolResultText(result));
        }
        throw new M5ClientError(
          "invalid_adoption_report",
          "The gateway returned a malformed adoption-report acknowledgement.",
        );
      } catch (error) {
        throw await spoolAdoptionOutage({ error, input });
      }
    },

    async recordExecutionFeedback(input) {
      const keys = input && typeof input === "object" && !Array.isArray(input)
        ? Object.keys(input)
        : [];
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        keys.length !== 2 ||
        keys.some((key) => key !== "feedback_handle" && key !== "usefulness") ||
        typeof input.feedback_handle !== "string" ||
        !FEEDBACK_HANDLE_PATTERN.test(input.feedback_handle) ||
        !EXECUTION_FEEDBACK_VALUES.has(input.usefulness)
      ) {
        throw new M5ClientError(
          "invalid_execution_feedback",
          "execution feedback must use exactly feedback_handle and usefulness.",
        );
      }
      try {
        return await requestExecutionFeedback(input.feedback_handle, input.usefulness);
      } catch (error) {
        throw safeError(error, secrets, profile);
      }
    },

    async codeStatus(workId) {
      validateWorkId(workId);
      const result = await client.tool("code_loop_status", { work_id: workId });
      if (!result || typeof result !== "object" || typeof result.status !== "string") {
        throw new M5ClientError(
          "invalid_code_status",
          "The code-loop status response is malformed.",
        );
      }
      return { work_id: workId, ...result };
    },

    async codeResult(workId) {
      validateWorkId(workId);
      const result = await client.tool("code_loop_result", { work_id: workId });
      return { work_id: workId, ...validateCodeResult(result) };
    },

    async codeRun(input) {
      if (
        !input ||
        typeof input !== "object" ||
        typeof input.instruction !== "string" ||
        !Array.isArray(input.files) ||
        input.files.length === 0
      ) {
        throw new M5ClientError(
          "invalid_input",
          "code run requires JSON with instruction and non-empty inline seed files.",
        );
      }
      const { wait, ...requestInput } = input;
      const suppressContent = requestsContentSuppression(requestInput);
      const captureCatalogue = suppressContent ? await requireContentCaptureSupport("code_loop_start") : null;
      if (requestInput.caps?.total_wall_s !== undefined) {
        const budget = requestInput.caps.total_wall_s;
        if (!Number.isInteger(budget) || budget < 90 || budget > 900) {
          throw new M5ClientError("invalid_input", "caps.total_wall_s must be an integer between 90 and 900 seconds.");
        }
        // An older gateway may silently ignore a new optional cap. Require its live schema
        // before sending task content; a client polling timeout cannot enforce a server budget.
        const catalogue = captureCatalogue ??
          await client.rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} });
        const tools = catalogue?.result?.tools;
        const schema = Array.isArray(tools)
          ? tools.find(tool => tool?.name === "code_loop_start")?.inputSchema?.properties?.caps?.properties?.total_wall_s
          : null;
        if (catalogue?.error || schema?.type !== "integer" ||
            !Number.isFinite(schema.minimum) || schema.minimum > budget ||
            !Number.isFinite(schema.maximum) || schema.maximum < budget) {
          throw new M5ClientError("whole_job_deadline_unsupported", "The gateway does not advertise the requested whole-job deadline; no job was dispatched.");
        }
      }
      const started = await toolPayloadCall("code_loop_start", requestInput, { preflighted: captureCatalogue !== null });
      if (!started || typeof started !== "object") {
        throw new M5ClientError(
          "invalid_code_start",
          "The code-loop start response is malformed.",
        );
      }
      if (started.ok === false || started.refusal) return started;
      const workId = started.work_id;
      validateWorkId(workId);
      if (started.result !== undefined) return validateCodeResult(started.result);
      if (wait === false) return started;

      const waitConfig = wait && typeof wait === "object" ? wait : {};
      const waitTimeoutMs =
        Number.isFinite(waitConfig.timeout_ms) && waitConfig.timeout_ms > 0
          ? waitConfig.timeout_ms
          : 15 * 60_000;
      const pollMs =
        Number.isFinite(waitConfig.poll_ms) && waitConfig.poll_ms > 0
          ? waitConfig.poll_ms
          : 1_000;
      const deadline = Date.now() + waitTimeoutMs;
      while (Date.now() <= deadline) {
        const status = await client.codeStatus(workId);
        if (status.status !== "running") return client.codeResult(workId);
        await sleep(pollMs);
      }
      throw new M5ClientError(
        "code_wait_timeout",
        "The code-loop is still running after the local wait timeout.",
        { workId },
      );
    },
  };

  return Object.freeze(client);
}

function safeDoctorResult(result) {
  return redactValue({
    connector: { ...UNSUPPORTED_CONNECTOR_DIAGNOSTIC },
    client_version: M5_CLIENT_VERSION,
    // Default doctor reaches only content-free MCP catalogue endpoints.
    health_scope: "mcp_catalogue_only",
    ...result,
  }, []);
}

async function identityRequest(baseUrl, token, profile, fetchImpl, timeoutMs, endpoint, localProbes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let headersReceived = false;
  try {
    const response = await fetchImpl(`${baseUrl}/portal/me`, {
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "user-agent": `m5-cli/${M5_CLIENT_VERSION}`,
      },
      signal: controller.signal,
    });
    headersReceived = true;
    if (response.status === 401 || response.status === 403) {
      throw new M5ClientError(
        "rejected_credential",
        credentialFailureMessage("rejected_credential", profile),
        credentialErrorOptions("rejected_credential", profile, {
          failureLayer: "authentication",
          retryable: false,
        }),
      );
    }
    if (!response.ok) {
      throw await gatewayHttpError(response, profile, endpoint, "gateway identity check");
    }
    try {
      return await response.json();
    } catch {
      throw new M5ClientError(
        "malformed_identity",
        "The gateway identity response is malformed.",
      );
    }
  } catch (error) {
    const preHeaders = !headersReceived;
    if (controller.signal.aborted) {
      if (endpoint === "private" && preHeaders) {
        const tailnet = await probeTailnetStatus(localProbes?.tailnet);
        if (tailnet === "down") {
          throw new M5ClientError("timeout", "The private gateway identity check timed out because the local tailnet is unavailable. Start Tailscale and check the route.", {
            diagnosticCode: "connect_timeout",
            failureLayer: "local_tailnet_unavailable",
            retryable: false,
            remediation: localTailnetRemediation(profile),
          });
        }
      }
      throw new M5ClientError("timeout", gatewayTimeoutMessage(endpoint, preHeaders, "gateway identity check"), {
        diagnosticCode: "connect_timeout",
        failureLayer: "gateway_transport",
        retryable: true,
        remediation: transportRemediation(profile),
      });
    }
    if (error instanceof M5ClientError) throw error;
    const diagnosticCode = networkDiagnosticCode(error);
    if (endpoint === "private") {
      const tailnet = await probeTailnetStatus(localProbes?.tailnet);
      if (tailnet === "down") {
        throw new M5ClientError(
          "network_failure",
          `The gateway identity check transport failed (${diagnosticCode}).`,
          {
            diagnosticCode,
            failureLayer: "local_tailnet_unavailable",
            retryable: false,
            remediation: localTailnetRemediation(profile),
          },
        );
      }
    }
    throw new M5ClientError(
      "network_failure",
      `The gateway identity check transport failed (${diagnosticCode}).`,
      {
        diagnosticCode,
        failureLayer: "gateway_transport",
        retryable: true,
        remediation: transportRemediation(profile),
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

function discoveryFailureDetails(error, endpoint, profile) {
  // Never forward error messages, arbitrary codes, or upstream remediation. Even a
  // client error is re-allowlisted here because injected transports can mutate it.
  const known = error instanceof M5ClientError;
  const diagnosticCode = known && NETWORK_DIAGNOSTIC_CODES.has(error.diagnosticCode)
    ? error.diagnosticCode : "model_discovery_unavailable";
  const httpStatus = known && Number.isInteger(error.httpStatus) &&
    error.httpStatus >= 100 && error.httpStatus <= 599 ? error.httpStatus : undefined;
  return {
    endpoint,
    diagnostic_code: diagnosticCode,
    ...(known && FAILURE_LAYERS.has(error.failureLayer) ? { failure_layer: error.failureLayer } : {}),
    ...(known && typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
    ...(httpStatus === undefined ? {} : { http_status: httpStatus }),
    ...(diagnosticCode === "model_discovery_unavailable"
      ? {} : { remediation: diagnosticCode.startsWith("cloudflare_")
        ? gatewayHttpRemediation(profile, diagnosticCode)
        : transportRemediation(profile) }),
  };
}

async function endpointDoctor({
  baseUrl,
  endpoint,
  profile,
  token,
  credentialStore,
  fetchImpl,
  timeoutMs,
  localProbes,
}) {
  const identity = await identityRequest(baseUrl, token, profile, fetchImpl, timeoutMs, endpoint, localProbes);
  const client = await createM5Client({
    gatewayUrl: baseUrl,
    endpoint,
    profile,
    credentialStore,
    fetch: fetchImpl,
    timeoutMs,
    localProbes,
  });
  const response = await client.rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  if (response?.error || !Array.isArray(response?.result?.tools)) {
    throw new M5ClientError(
      "malformed_mcp",
      "The MCP tools catalogue response is malformed.",
    );
  }
  const tools = response.result.tools
    .map((tool) => tool?.name)
    .filter((name) => typeof name === "string")
    .sort();
  const askTool = response.result.tools.find((tool) => tool?.name === "ask");
  const askRequireResident = askTool?.inputSchema?.properties?.require_resident?.type === "boolean";
  // list_models is a content-free catalogue/discovery check. It does not exercise the model
  // backend; doctor uses the returned IDs internally only to inspect residency via model_status.
  let modelDiscovery = { status: "not_advertised", model_count: null };
  let modelIds;
  if (tools.includes("list_models")) {
    try {
      const models = await client.models();
      modelIds = models.models.map((model) => model.id);
      modelDiscovery = {
        status: "available",
        model_count: models.models.length,
        // Keep the actual allow-list internal. Doctor only needs a stable, content-free value
        // to compare public/private paths and must not echo model IDs to callers.
        model_digest: modelCatalogueDigest(models.models),
      };
    } catch (error) {
      // Preserve authentication failures so the doctor keeps its auth-layer diagnosis and
      // canonical remediation. Other failures are explicitly scoped to model discovery.
      if (error instanceof M5ClientError && CREDENTIAL_FAILURE_CODES.has(error.code)) throw error;
      const failureDetails = discoveryFailureDetails(error, endpoint, profile);
      modelDiscovery = {
        status: "unavailable",
        model_count: null,
        model_digest: null,
        failure_code: "model_discovery_unavailable",
        http_status: failureDetails.http_status,
        failure_details: failureDetails,
      };
    }
  }
  return {
    identity: {
      alias: identity?.alias,
      tier: identity?.tier,
      scope: identity?.scope,
    },
    inference_observation: sanitizeInferenceObservation(identity),
    gateway_compatibility: classifyGatewayCompatibility(identity),
    tools,
    ask_require_resident: askRequireResident,
    model_discovery: modelDiscovery,
    ...(modelIds === undefined ? {} : { model_ids: modelIds }),
    code_loop_transport: await doctorCodeLoopTransport(baseUrl, fetchImpl, timeoutMs),
    client,
  };
}

// /healthz is public and content-free. Treat missing/older/invalid responses as
// unknown, never as proof of code-loop health. No credential or model prompt is sent.
async function doctorCodeLoopTransport(baseUrl, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 3500));
  try {
    const response = await fetchImpl(`${baseUrl}/healthz`, {
      redirect: "error",
      headers: { accept: "application/json", "user-agent": `m5-cli/${M5_CLIENT_VERSION}` },
      signal: controller.signal,
    });
    if (!response.ok) return "unknown";
    const payload = JSON.parse(await readBoundedRegistryBody(response));
    return ["available", "unavailable", "disabled"].includes(payload?.codeLoopTransport)
      ? payload.codeLoopTransport : "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

function modelCatalogueDigest(models) {
  const ids = models.map((model) => model.id).sort();
  return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}

function isStableSemver(value) {
  return typeof value === "string" && value.length <= 32 && STABLE_SEMVER_PATTERN.test(value) &&
    value.split(".").every(part => Number.isSafeInteger(Number(part)));
}

function compareStableSemver(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

/**
 * /portal/me is authenticated gateway metadata, but remains an untrusted wire response.
 * Keep this closed and locator-free so doctor output cannot become a metadata exfiltration
 * channel. Invalid fields stay visible as null to distinguish an older gateway from a
 * gateway that supplied a valid claim.
 */
function sanitizeGatewayMetadata(identity) {
  const gatewayPresent = Boolean(
    identity && typeof identity === "object" && !Array.isArray(identity) &&
    Object.prototype.hasOwnProperty.call(identity, "gateway"),
  );
  const metadata = gatewayPresent && identity.gateway && typeof identity.gateway === "object" &&
    !Array.isArray(identity.gateway) ? identity.gateway : {};
  const revision = typeof metadata.revision === "string" && GATEWAY_REVISION_PATTERN.test(metadata.revision)
    ? metadata.revision.toLowerCase()
    : null;
  const clientVersion = isStableSemver(metadata.client_version) ? metadata.client_version : null;
  const contractPresent = Object.prototype.hasOwnProperty.call(metadata, "result_contract");
  const resultContractValid = typeof metadata.result_contract === "string" &&
    GATEWAY_CONTRACT_PATTERN.test(metadata.result_contract);
  return {
    gateway: { revision, client_version: clientVersion, result_contract: resultContractValid ? metadata.result_contract : null },
    contract_state: gatewayPresent && (!identity.gateway || typeof identity.gateway !== "object" || Array.isArray(identity.gateway)) ? "invalid"
      : !gatewayPresent || !contractPresent ? "absent" : resultContractValid ? "valid" : "invalid",
  };
}

/** A global request-log observation, never a live inference readiness claim. */
function sanitizeInferenceObservation(identity) {
  const unsupported = { status: "not_supported", last_successful_at: null };
  if (!identity || typeof identity !== "object" || Array.isArray(identity) ||
    !Object.prototype.hasOwnProperty.call(identity, "inferenceObservation")) return unsupported;
  const value = identity.inferenceObservation;
  const invalid = { status: "invalid", last_successful_at: null };
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    value.source !== "request_log" || value.scope !== "m5_global") return invalid;
  if (value.status === "observed") {
    const at = value.lastSuccessfulAt;
    if (typeof at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)) return invalid;
    const parsed = Date.parse(at);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== at) return invalid;
    return { status: "observed", last_successful_at: at };
  }
  if (["none", "disabled", "unavailable"].includes(value.status) && value.lastSuccessfulAt === null) {
    return { status: value.status, last_successful_at: null };
  }
  return invalid;
}

function classifyGatewayCompatibility(metadata) {
  const sanitized = sanitizeGatewayMetadata(metadata);
  const gateway = sanitized.gateway;
  if (sanitized.contract_state === "absent") return { gateway, compatibility: "unknown" };
  if (sanitized.contract_state === "invalid") return { gateway, compatibility: "incompatible" };
  if (gateway.result_contract === CODE_LOOP_RESULT_HARNESS_VERSION) {
    if (gateway.client_version === null) return { gateway, compatibility: "unknown" };
    const versionOrder = compareStableSemver(gateway.client_version, M5_CLIENT_VERSION);
    return {
      gateway,
      compatibility: versionOrder > 0
        ? "client_outdated"
        : versionOrder < 0
          ? "gateway_outdated"
          : "ok",
    };
  }
  const recognized = new RegExp(`^${CODE_LOOP_RESULT_CONTRACT_PREFIX}-v(\\d+)$`).exec(
    gateway.result_contract,
  );
  if (recognized) {
    const expectedVersion = Number(CODE_LOOP_RESULT_HARNESS_VERSION.match(/-v(\d+)$/)?.[1]);
    const gatewayVersion = Number(recognized[1]);
    return {
      gateway,
      compatibility: gatewayVersion > expectedVersion ? "client_outdated" : "gateway_outdated",
    };
  }
  return { gateway, compatibility: "incompatible" };
}

function doctorCompatibilityFields(publicProbe, privateProbe) {
  const publicCompatibility = publicProbe?.gateway_compatibility ?? { gateway: null, compatibility: "unknown" };
  const privateCompatibility = privateProbe?.gateway_compatibility ?? { gateway: null, compatibility: "unknown" };
  return {
    gateway: {
      public: publicCompatibility.gateway,
      private: privateCompatibility.gateway,
    },
    compatibility: {
      public: GATEWAY_COMPATIBILITY_VALUES.has(publicCompatibility.compatibility)
        ? publicCompatibility.compatibility : "unknown",
      private: GATEWAY_COMPATIBILITY_VALUES.has(privateCompatibility.compatibility)
        ? privateCompatibility.compatibility : "unknown",
    },
  };
}

function compatibilityRecommendation(publicProbe, privateProbe, compatibility) {
  if (!Object.values(compatibility).some((value) => value === "client_outdated" || value === "gateway_outdated")) {
    return undefined;
  }
  if (Object.values(compatibility).some((value) => value === "gateway_outdated" || value === "incompatible")) {
    return undefined;
  }
  const candidates = [publicProbe, privateProbe]
    .map((probe) => probe?.gateway_compatibility?.gateway?.client_version)
    .filter(isStableSemver);
  // Different route pins have no single safe pairing, and reinstalling the current
  // client cannot repair an independently mismatched result contract.
  if (
    candidates.length === 0 ||
    new Set(candidates).size !== 1 ||
    compareStableSemver(candidates[0], M5_CLIENT_VERSION) <= 0
  ) return undefined;
  return {
    install: `gille-inference@${candidates[0]}`,
    rollback_pin: `gille-inference@${M5_CLIENT_VERSION}`,
    publication: "unverified",
  };
}

async function readBoundedRegistryBody(response) {
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    try {
      while (text.length <= REGISTRY_MAX_BODY_BYTES) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        if (Buffer.byteLength(text, "utf8") > REGISTRY_MAX_BODY_BYTES) throw new Error("registry_body_too_large");
      }
      return text + decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > REGISTRY_MAX_BODY_BYTES) throw new Error("registry_body_too_large");
  return text;
}

async function latestRegistryVersion(fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_CHECK_TIMEOUT_MS);
  try {
    const response = await fetchImpl(REGISTRY_LATEST_URL, {
      redirect: "error",
      headers: {
        accept: "application/json",
        "user-agent": `m5-cli/${M5_CLIENT_VERSION}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) return { status: "unknown", reason: "registry_http_error" };
    let parsed;
    try {
      parsed = JSON.parse(await readBoundedRegistryBody(response));
    } catch {
      return { status: "unknown", reason: "invalid_registry_response" };
    }
    if (!isStableSemver(parsed?.version)) return { status: "unknown", reason: "invalid_registry_response" };
    return { status: "available", version: parsed.version };
  } catch {
    return { status: "unknown", reason: "network_failure" };
  } finally {
    clearTimeout(timer);
  }
}

async function appendLatestCheck(result, fetchImpl, checkLatest) {
  if (!checkLatest) return result;
  const latest = await latestRegistryVersion(fetchImpl);
  const recommendation = result.recommendation;
  if (recommendation && latest.status === "available") {
    const candidate = /^gille-inference@(\d+\.\d+\.\d+)$/.exec(recommendation.install)?.[1];
    if (candidate && latest.version === candidate) {
      return {
        ...result,
        latest,
        recommendation: {
          ...recommendation,
          publication: "confirmed",
          command: `npm install --global ${recommendation.install}`,
        },
      };
    }
  }
  return { ...result, latest };
}

function doctorEndpointFailure(error, profile, secrets) {
  const safe = safeError(error, secrets, profile);
  // The local layer outranks every code branch: it names where the failure
  // happened, not how the transport surfaced it.
  if (safe.failureLayer === "local_tailnet_unavailable") {
    return {
      safe,
      status: "tailnet_unavailable",
    };
  }
  let status = "unavailable";
  if (safe.code === "rejected_credential") {
    status = "rejected_credential";
  } else if (safe.code === "timeout") {
    status = "timeout";
  } else if (safe.code === "upstream_http_error") {
    if (safe.diagnosticCode === "cloudflare_tunnel_unavailable") status = "tunnel_unavailable";
    else if (safe.diagnosticCode === "cloudflare_origin_unresolved") status = "public_origin_unresolved";
    else if (safe.httpStatus === 503) status = "busy";
    else if (safe.httpStatus === 504 || safe.httpStatus === 408) status = "timeout";
    else status = "backend_failure";
  } else if (safe.code === "tool_error" || safe.code === "mcp_error") {
    if (/\b(?:server\s+)?busy\b/i.test(safe.message)) status = "busy";
    else if (/\b(?:timed?\s*out|timeout)\b/i.test(safe.message)) status = "timeout";
    else status = "backend_failure";
  } else if (safe.code === "network_failure") {
    // `network_failure` was the original public doctor status. Keep it stable for callers while
    // retaining the richer diagnostic code for newer consumers.
    status = "network_failure";
  } else if (safe.code === "malformed_mcp" || safe.code === "malformed_identity") {
    status = "backend_failure";
  } else if (safe.code === "model_discovery_unavailable") {
    status = "model_discovery_unavailable";
  }
  return {
    safe,
    status,
    ...(safe.httpStatus === undefined ? {} : { http_status: safe.httpStatus }),
  };
}

function doctorCredentialResult({ profile, status, credential, endpoints, authLayer }) {
  return safeDoctorResult({
    status,
    profile,
    credential,
    // Keep the existing contract for Keychain and legacy injected stores. New built-in
    // stores opt into fixed diagnostic values; arbitrary adapter strings are never echoed.
    auth_layer: ["profile_file", "profile_credential"].includes(authLayer)
      ? authLayer : "profile_keychain",
    ...(status === "missing_credential" || status === "rejected_credential"
      ? { remediation: credentialRemediation(profile) }
      : {}),
    model_discovery: { public: "not_checked", private: "not_checked" },
    inference: { public: "not_checked", private: "not_checked" },
    inference_observation: {
      source: "request_log", scope: "m5_global",
      public: { status: "not_checked", last_successful_at: null },
      private: { status: "not_checked", last_successful_at: null },
    },
    gateway: { public: null, private: null },
    compatibility: { public: "unknown", private: "unknown" },
    endpoints,
  });
}

function doctorCapabilityFields(
  publicProbe,
  privateProbe,
  { publicStatus = "not_checked", privateStatus = "not_checked" } = {},
) {
  return {
    ...doctorCompatibilityFields(publicProbe, privateProbe),
    // `available` means only that the content-free model catalogue was returned. It is not
    // an inference/readiness claim.
    model_discovery: {
      public: publicProbe?.model_discovery?.status ?? publicStatus,
      private: privateProbe?.model_discovery?.status ?? privateStatus,
    },
    // Inference readiness is unknown unless the caller explicitly requests a probe.
    inference: { public: "not_checked", private: "not_checked" },
    code_loop_transport: {
      public: publicProbe?.code_loop_transport ?? "unknown",
      private: privateProbe?.code_loop_transport ?? "unknown",
    },
    inference_observation: {
      source: "request_log", scope: "m5_global",
      public: publicProbe?.inference_observation ?? { status: "not_checked", last_successful_at: null },
      private: privateProbe?.inference_observation ?? { status: "not_checked", last_successful_at: null },
    },
  };
}

function doctorProbeNotChecked(request) {
  return request === undefined
    ? undefined
    : { status: "not_checked", route: request.route, model: request.model };
}

function validateDoctorInferenceProbe(value) {
  if (value === undefined) return undefined;
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    Object.keys(value).some((key) => key !== "route" && key !== "model") ||
    !["public", "private"].includes(value.route) ||
    typeof value.model !== "string" || !DOCTOR_INFERENCE_PROBE_MODEL.test(value.model)
  ) {
    throw new M5ClientError(
      "invalid_args",
      "inferenceProbe must contain one supported route and a valid model identifier.",
    );
  }
  return { route: value.route, model: value.model };
}

function validateDoctorNoInference(value, inferenceProbe) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new M5ClientError("invalid_args", "noInference must be a boolean.");
  }
  if (value && inferenceProbe !== undefined) {
    throw new M5ClientError("invalid_args", "noInference cannot be combined with inferenceProbe.");
  }
  return value;
}

function validateDoctorInferenceRoute(value) {
  if (value === undefined) return undefined;
  if (value !== "public" && value !== "private") {
    throw new M5ClientError("invalid_args", "inferenceRoute must be 'public' or 'private'.");
  }
  return value;
}

function finalizeDoctorInferenceProbe(result, request, outcome) {
  if (request === undefined) return result;
  const inferenceProbe = outcome ?? doctorProbeNotChecked(request);
  if (inferenceProbe.status === "not_checked") {
    const degraded = DOCTOR_DEGRADED_NOT_CHECKED_REASONS.has(inferenceProbe.reason);
    return safeDoctorResult({
      ...result,
      ...(degraded ? { status: "degraded" } : {}),
      ...(degraded && result.diagnostic_code === undefined
        ? { diagnostic_code: inferenceProbe.reason }
        : {}),
      inference_probe: inferenceProbe,
    });
  }
  const failed = inferenceProbe.status === "failed";
  return safeDoctorResult({
    ...result,
    status: failed ? "degraded" : result.status,
    ...(failed && result.diagnostic_code === undefined
      ? { diagnostic_code: "inference_probe_failed" }
      : {}),
    health_scope: "mcp_catalogue_and_inference_probe",
    inference: { ...result.inference, [request.route]: inferenceProbe.status },
    inference_probe: inferenceProbe,
  });
}

function doctorExplicitProbeGateFailure(profile, probe, request) {
  let status;
  let details = {};
  let diagnosticCode;
  const requiredTools = requiredToolsForIdentity(probe.identity);
  if (requiredTools === null) {
    status = "wrong_scope";
  } else {
    const missing = requiredTools.filter((tool) => !probe.tools.includes(tool));
    if (missing.length > 0) {
      status = "missing_tools";
      details = { missing_tools: missing };
      if (!probe.tools.includes("ask")) diagnosticCode = "ask_not_advertised";
    } else if (unexpectedAskTools(probe.identity, probe.tools).length > 0) {
      status = "unexpected_tools";
      details = { unexpected_tools: unexpectedAskTools(probe.identity, probe.tools) };
    } else if (probe.model_discovery.status === "unavailable") {
      status = "model_discovery_unavailable";
      details = {
        diagnostic_code: probe.model_discovery.failure_code,
        discovery_failure: probe.model_discovery.failure_details,
        ...(probe.model_discovery.http_status === undefined
          ? {} : { http_status: probe.model_discovery.http_status }),
      };
    } else {
      return null;
    }
  }

  const isPublic = request.route === "public";
  return safeDoctorResult({
    status,
    profile,
    credential: "present",
    identity: {
      tier: probe.identity.tier ?? "unknown",
      scope: probe.identity.scope ?? "unknown",
    },
    ...details,
    ...doctorCapabilityFields(isPublic ? probe : null, isPublic ? null : probe),
    endpoints: isPublic
      ? { public: status, private: "not_checked" }
      : { public: "not_checked", private: status },
    inference_probe: {
      ...doctorProbeNotChecked(request),
      ...(diagnosticCode === undefined ? {} : { diagnostic_code: diagnosticCode }),
    },
  });
}

function doctorExplicitProbeEndpointFailure(profile, request, error, token) {
  const failure = doctorEndpointFailure(error, profile, [token]);
  const isPublic = request.route === "public";
  return safeDoctorResult({
    status: failure.status,
    profile,
    credential: "present",
    ...(failure.safe.code === "rejected_credential"
      ? { auth_layer: "gateway_credential", remediation: credentialRemediation(profile) }
      : {}),
    ...(failure.safe.code === "upstream_http_error"
      ? { remediation: gatewayHttpRemediation(profile, failure.safe.diagnosticCode) }
      : {}),
    ...(failure.status === "tailnet_unavailable"
      ? { remediation: failure.safe.remediation ?? localTailnetRemediation(profile) }
      : {}),
    ...(failure.safe.code === "rejected_credential"
      ? {} : { diagnostic_code: failure.safe.diagnosticCode ?? failure.safe.code }),
    ...(failure.http_status === undefined ? {} : { http_status: failure.http_status }),
    ...doctorCapabilityFields(null, null, isPublic
      ? { publicStatus: failure.status }
      : { privateStatus: failure.status }),
    endpoints: isPublic
      ? { public: failure.status, private: "not_checked" }
      : { public: "not_checked", private: failure.status },
    inference_probe: doctorProbeNotChecked(request),
  });
}

async function diagnoseExplicitInferenceProbe({
  profile,
  config,
  token,
  credentialStore,
  fetchImpl,
  timeoutMs,
  localProbes,
  request,
}) {
  const route = request.route;
  const otherRoute = route === "public" ? "private" : "public";
  const baseUrl = route === "public" ? config.publicGatewayUrl : config.privateGatewayUrl;
  if (!baseUrl) {
    return safeDoctorResult({
      status: "endpoint_not_configured",
      diagnostic_code: `${route}_route_unconfigured`,
      profile,
      credential: "present",
      ...doctorCapabilityFields(null, null, route === "public"
        ? { publicStatus: "not_configured", privateStatus: "not_checked" }
        : { publicStatus: "not_checked", privateStatus: "not_configured" }),
      endpoints: { [route]: "not_configured", [otherRoute]: "not_checked" },
      inference_probe: doctorProbeNotChecked(request),
    });
  }

  let selectedProbe;
  try {
    selectedProbe = await endpointDoctor({
      baseUrl,
      endpoint: route,
      profile,
      token,
      credentialStore: { resolve: async () => token },
      fetchImpl,
      timeoutMs: Math.min(timeoutMs, 30_000),
      localProbes,
    });
  } catch (error) {
    return doctorExplicitProbeEndpointFailure(profile, request, error, token);
  }

  const gateFailure = doctorExplicitProbeGateFailure(profile, selectedProbe, request);
  if (gateFailure) return gateFailure;

  const isPublic = route === "public";
  const compatibility = doctorCompatibilityFields(
    isPublic ? selectedProbe : null,
    isPublic ? null : selectedProbe,
  );
  const recommendation = compatibilityRecommendation(
    isPublic ? selectedProbe : null,
    isPublic ? null : selectedProbe,
    compatibility.compatibility,
  );
  const status =
    Object.values(compatibility.compatibility).some((value) =>
      value === "client_outdated" || value === "gateway_outdated" || value === "incompatible") ||
    selectedProbe.code_loop_transport === "unavailable"
      ? "degraded" : "mcp_reachable";
  const result = safeDoctorResult({
    status,
    profile,
    credential: "present",
    identity: {
      tier: selectedProbe.identity.tier,
      scope: selectedProbe.identity.scope,
    },
    tools: requiredToolsForIdentity(selectedProbe.identity) ?? REQUIRED_AGENT_TOOLS,
    ...doctorCapabilityFields(isPublic ? selectedProbe : null, isPublic ? null : selectedProbe),
    ...(recommendation === undefined ? {} : { recommendation }),
    endpoints: { [route]: "healthy", [otherRoute]: "not_checked" },
  });

  try {
    const outcome = await runDoctorInferenceProbe(selectedProbe.client, request);
    return finalizeDoctorInferenceProbe(result, request, outcome);
  } catch (error) {
    return doctorExplicitProbeEndpointFailure(profile, request, error, token);
  }
}

function parseModelStatusResidency(payload, expectedModel) {
  let value = payload;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { residency: "unavailable" };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { residency: "unavailable" };
  }
  if (Object.prototype.hasOwnProperty.call(value, "model") && value.model !== expectedModel) {
    return { residency: "unavailable" };
  }
  if (value.residency === "resident") {
    return {
      residency: "resident",
      backedOff: value.backoff !== null && value.backoff !== undefined,
    };
  }
  if (value.residency === "not_resident" || value.residency === "unknown") {
    return { residency: value.residency };
  }
  if (value.residency === "unavailable") {
    return {
      residency: "unavailable",
      ...(value.diagnostic_code === "backend_observation_unavailable"
        ? { diagnosticCode: "backend_observation_unavailable" }
        : {}),
    };
  }
  return { residency: "unavailable" };
}

async function findResidentModelForDoctor({
  baseUrl,
  route,
  profile,
  token,
  fetchImpl,
  timeoutMs,
  localProbes,
  modelIds,
}) {
  const uniqueModelIds = [...new Set(
    (Array.isArray(modelIds) ? modelIds : [])
      .filter((id) => typeof id === "string"),
  )];
  const validCandidates = uniqueModelIds.filter((id) => DOCTOR_INFERENCE_PROBE_MODEL.test(id));
  const skippedInvalid = validCandidates.length < uniqueModelIds.length;
  const truncated = validCandidates.length > MAX_DOCTOR_MODEL_STATUS_CHECKS;
  const candidates = validCandidates.slice(0, MAX_DOCTOR_MODEL_STATUS_CHECKS);
  if (candidates.length === 0) {
    return { model: null, reason: skippedInvalid ? "residency_unavailable" : "no_resident_model" };
  }

  const budgetMs = Math.min(timeoutMs, DOCTOR_MODEL_STATUS_BUDGET_MS);
  const deadline = Date.now() + budgetMs;
  const clientTimeoutMs = Math.min(
    DOCTOR_MODEL_STATUS_TIMEOUT_MS,
    Math.max(M5_ASK_TIMEOUT_MS_MIN, budgetMs),
  );
  let activeSignal;
  const statusClient = await createM5Client({
    gatewayUrl: baseUrl,
    endpoint: route,
    profile,
    credentialStore: { resolve: async () => token },
    fetch: (url, init) => {
      const signal = activeSignal && init?.signal
        ? (typeof AbortSignal.any === "function" ? AbortSignal.any([init.signal, activeSignal]) : activeSignal)
        : (activeSignal ?? init?.signal);
      return fetchImpl(url, { ...init, signal });
    },
    timeoutMs: clientTimeoutMs,
    localProbes,
  });

  let observedDefinitive = false;
  let unavailable = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { model: null, reason: "residency_unavailable", diagnosticCode: "timeout" };
    }
    const callTimeoutMs = Math.min(DOCTOR_MODEL_STATUS_TIMEOUT_MS, remainingMs);
    const callController = new AbortController();
    activeSignal = callController.signal;
    const callTimer = setTimeout(() => callController.abort(), callTimeoutMs);
    const model = candidates[index];
    let response;
    try {
      response = await statusClient.rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "model_status", arguments: { model } },
      });
    } catch (error) {
      if (error instanceof M5ClientError && CREDENTIAL_FAILURE_CODES.has(error.code)) throw error;
      if (callController.signal.aborted) {
        return { model: null, reason: "residency_unavailable", diagnosticCode: "timeout" };
      }
      // Stop on route-level failures so doctor stays bounded to one attempt without retries.
      return {
        model: null,
        reason: "residency_unavailable",
        ...(error instanceof M5ClientError && DOCTOR_INFERENCE_PROBE_ERROR_CODES.has(error.code)
          ? { diagnosticCode: error.code }
          : {}),
        ...(error instanceof M5ClientError && Number.isInteger(error.httpStatus) &&
            error.httpStatus >= 100 && error.httpStatus <= 599
          ? { httpStatus: error.httpStatus }
          : {}),
      };
    } finally {
      clearTimeout(callTimer);
      activeSignal = undefined;
    }
    if (response?.error) {
      return { model: null, reason: "residency_unavailable" };
    }
    if (!response?.result || typeof response.result !== "object") {
      return { model: null, reason: "residency_unavailable", diagnosticCode: "malformed_mcp" };
    }
    if (response.result.isError === true) {
      const m5Code = typeof response.result._meta?.m5_code === "string"
        ? response.result._meta.m5_code
        : undefined;
      if (m5Code === "model_not_allowed") continue;
      if (m5Code !== undefined) {
        return {
          model: null,
          reason: "residency_unavailable",
          diagnosticCode: DOCTOR_INFERENCE_PROBE_ERROR_CODES.has(m5Code) ? m5Code : "tool_error",
        };
      }
      continue;
    }
    let payload;
    try {
      payload = toolPayload(response.result);
    } catch (error) {
      return {
        model: null,
        reason: "residency_unavailable",
        ...(error instanceof M5ClientError && DOCTOR_INFERENCE_PROBE_ERROR_CODES.has(error.code)
          ? { diagnosticCode: error.code }
          : {}),
      };
    }
    const observed = parseModelStatusResidency(payload, model);
    if (observed.residency === "resident") {
      observedDefinitive = true;
      // Never probe a model already known to be in backoff.
      if (!observed.backedOff) return { model };
    } else if (observed.residency === "not_resident") {
      observedDefinitive = true;
    } else if (observed.residency === "unavailable") {
      if (unavailable === null) unavailable = observed;
    }
  }
  if (unavailable !== null) {
    return {
      model: null,
      reason: "residency_unavailable",
      ...(unavailable.diagnosticCode === undefined ? {} : { diagnosticCode: unavailable.diagnosticCode }),
    };
  }
  if (!observedDefinitive) return { model: null, reason: "residency_unavailable" };
  if (truncated) return { model: null, reason: "residency_scan_truncated" };
  return { model: null, reason: "no_resident_model" };
}

async function selectResidentModelForDoctor({
  route,
  baseUrl,
  probe,
  profile,
  token,
  fetchImpl,
  timeoutMs,
  localProbes,
  noInference,
}) {
  if (noInference) return { kind: "not_checked", outcome: { status: "not_checked", route, reason: "opted_out" } };
  if (!baseUrl) return { kind: "not_checked", outcome: { status: "not_checked", route, reason: "route_not_configured" } };
  if (probe?.ask_require_resident !== true) {
    return { kind: "not_checked", outcome: { status: "not_checked", route, reason: "probe_unsupported_by_gateway" } };
  }
  if (!probe?.tools?.includes("model_status")) {
    return { kind: "not_checked", outcome: { status: "not_checked", route, reason: "model_status_not_advertised" } };
  }
  if (probe.model_discovery?.status !== "available" || !Array.isArray(probe.model_ids) || probe.model_ids.length === 0) {
    return { kind: "not_checked", outcome: { status: "not_checked", route, reason: "no_resident_model" } };
  }
  const found = await findResidentModelForDoctor({
    baseUrl,
    route,
    profile,
    token,
    fetchImpl,
    timeoutMs,
    localProbes,
    modelIds: probe.model_ids,
  });
  if (found.model === null) {
    return {
      kind: "not_checked",
      outcome: {
        status: "not_checked",
        route,
        reason: found.reason,
        ...(found.diagnosticCode === undefined ? {} : { diagnostic_code: found.diagnosticCode }),
        ...(found.httpStatus === undefined ? {} : { http_status: found.httpStatus }),
      },
    };
  }
  return { kind: "ready", model: found.model };
}

async function runAndFinalizeDefaultDoctorProbe({
  result,
  selectedRoute,
  baseUrl,
  probe,
  profile,
  token,
  fetchImpl,
  timeoutMs,
  localProbes,
  noInference,
  capabilityFields,
  routeEndpoints,
}) {
  let selection;
  try {
    selection = await selectResidentModelForDoctor({
      route: selectedRoute,
      baseUrl,
      probe,
      profile,
      token,
      fetchImpl,
      timeoutMs,
      localProbes,
      noInference,
    });
  } catch (error) {
    const failure = doctorEndpointFailure(error, profile, [token]);
    return safeDoctorResult({
      status: failure.status,
      profile,
      credential: "present",
      ...(failure.status === "rejected_credential"
        ? { auth_layer: "gateway_credential", remediation: credentialRemediation(profile) }
        : { diagnostic_code: failure.safe.diagnosticCode ?? failure.safe.code }),
      ...(failure.http_status === undefined ? {} : { http_status: failure.http_status }),
      ...capabilityFields,
      endpoints: routeEndpoints(failure.status),
      inference_probe: { status: "not_checked", route: selectedRoute, reason: "residency_unavailable" },
    });
  }
  if (selection.kind === "not_checked") {
    return finalizeDoctorInferenceProbe(result, { route: selectedRoute }, selection.outcome);
  }
  const probeStartedAt = Date.now();
  try {
    const probeClient = await createM5Client({
      gatewayUrl: baseUrl,
      endpoint: selectedRoute,
      profile,
      credentialStore: { resolve: async () => token },
      fetch: fetchImpl,
      timeoutMs: Math.min(timeoutMs, DOCTOR_DEFAULT_INFERENCE_PROBE_TIMEOUT_MS),
      localProbes,
    });
    const outcome = await runDoctorInferenceProbe(
      probeClient,
      { route: selectedRoute, model: selection.model },
      { includeModel: false, requireResident: true },
    );
    return finalizeDoctorInferenceProbe(result, { route: selectedRoute }, outcome);
  } catch (error) {
    const failure = doctorEndpointFailure(error, profile, [token]);
    const outcome = {
      status: "failed",
      route: selectedRoute,
      checked_at: new Date(probeStartedAt).toISOString(),
      elapsed_ms: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Date.now() - probeStartedAt)),
      ...(DOCTOR_INFERENCE_PROBE_ERROR_CODES.has(failure.safe.code)
        ? { diagnostic_code: failure.safe.code }
        : {}),
      ...(failure.http_status === undefined ? {} : { http_status: failure.http_status }),
    };
    return finalizeDoctorInferenceProbe(result, { route: selectedRoute }, outcome);
  }
}

async function runDoctorInferenceProbe(client, request, { includeModel = true, requireResident = false } = {}) {
  const startedAt = Date.now();
  const checkedAt = new Date(startedAt).toISOString();
  try {
    // The client returns only sanitized probe metadata. The gateway's existing
    // authenticated-owner logging policy still applies to this synthetic ask.
    const result = await client.ask({
      model: request.model,
      prompt: "Reply with the single word OK.",
      max_tokens: 16,
      temperature: 0,
      traffic_purpose: "synthetic",
      ...(requireResident ? { require_resident: true } : {}),
    });
    if (result?.truncated === true) {
      throw new M5ClientError("token_limit_reached", "The inference probe reached its token limit.");
    }
    if (result?.truncated !== false) {
      throw new M5ClientError("completion_unconfirmed", "The inference probe completion was not confirmed.");
    }
    return {
      status: "succeeded",
      route: request.route,
      checked_at: checkedAt,
      ...(includeModel ? { model: request.model } : {}),
      elapsed_ms: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Date.now() - startedAt)),
    };
  } catch (error) {
    if (requireResident && error instanceof M5ClientError && error.code === "not_resident") {
      return { status: "not_checked", route: request.route, reason: "no_resident_model" };
    }
    if (!(error instanceof M5ClientError)) throw error;
    return {
      status: "failed",
      route: request.route,
      checked_at: checkedAt,
      ...(includeModel ? { model: request.model } : {}),
      elapsed_ms: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Date.now() - startedAt)),
      ...(DOCTOR_INFERENCE_PROBE_ERROR_CODES.has(error.code)
        ? { diagnostic_code: error.code }
        : {}),
      ...(Number.isInteger(error.httpStatus) && error.httpStatus >= 100 && error.httpStatus <= 599
        ? { http_status: error.httpStatus }
        : {}),
    };
  }
}

/** Share the endpoint capability gates while preserving public/private diagnostic labels. */
function doctorProbeFailure(profile, publicProbe, privateProbe = null) {
  const probe = privateProbe ?? publicProbe;
  let status;
  let details = {};
  const requiredTools = requiredToolsForIdentity(probe.identity);
  if (requiredTools === null) {
    status = "wrong_scope";
  } else {
    const missing = requiredTools.filter((tool) => !probe.tools.includes(tool));
    if (missing.length > 0) {
      status = "missing_tools";
      details = { missing_tools: missing };
    } else if (unexpectedAskTools(probe.identity, probe.tools).length > 0) {
      status = "unexpected_tools";
      details = { unexpected_tools: unexpectedAskTools(probe.identity, probe.tools) };
    } else if (probe.model_discovery.status === "unavailable") {
      status = "model_discovery_unavailable";
      details = {
        diagnostic_code: probe.model_discovery.failure_code,
        discovery_failure: probe.model_discovery.failure_details,
        ...(probe.model_discovery.http_status === undefined
          ? {}
          : { http_status: probe.model_discovery.http_status }),
      };
    } else {
      return null;
    }
  }
  return safeDoctorResult({
    status,
    profile,
    credential: "present",
    identity: {
      tier: probe.identity.tier ?? "unknown",
      scope: probe.identity.scope ?? "unknown",
    },
    ...details,
    ...doctorCapabilityFields(publicProbe, privateProbe),
    endpoints: privateProbe
      ? { public: "healthy", private: status }
      : { public: status === "wrong_scope" ? "healthy" : status, private: "not_checked" },
  });
}

export async function diagnoseProfile(options) {
  const inferenceProbe = validateDoctorInferenceProbe(options.inferenceProbe);
  const noInference = validateDoctorNoInference(options.noInference, inferenceProbe);
  const inferenceRoute = validateDoctorInferenceRoute(options.inferenceRoute);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const result = await diagnoseProfileCore({ ...options, inferenceProbe, noInference, inferenceRoute });
  return appendLatestCheck(result, fetchImpl, options.checkLatest === true);
}

async function diagnoseProfileCore({
  profile,
  profileConfig,
  credentialStore = createPlatformCredentialStore(),
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
  localProbes,
  inferenceProbe,
  noInference = false,
  inferenceRoute,
}) {
  const config = validateProfileConfig(profileConfig);
  let token;
  try {
    token = await credentialStore.resolve(profile);
  } catch (error) {
    if (error instanceof M5ClientError && error.code === "missing_credential") {
      return finalizeDoctorInferenceProbe(doctorCredentialResult({
        status: "missing_credential",
        profile,
        authLayer: credentialStore.authLayer,
        credential: "missing",
        endpoints: { public: "not_checked", private: "not_checked" },
      }), inferenceProbe);
    }
    const status =
      error instanceof M5ClientError &&
      ["credential_timeout", "credential_unavailable"].includes(error.code)
        ? error.code
        : "credential_unavailable";
    return finalizeDoctorInferenceProbe(doctorCredentialResult({
      status,
      profile,
      authLayer: credentialStore.authLayer,
      credential: "unavailable",
      endpoints: { public: "not_checked", private: "not_checked" },
    }), inferenceProbe);
  }
  if (typeof token !== "string" || token.length === 0) {
    return finalizeDoctorInferenceProbe(doctorCredentialResult({
      profile,
      authLayer: credentialStore.authLayer,
      status: "missing_credential",
      credential: "missing",
      endpoints: { public: "not_checked", private: "not_checked" },
    }), inferenceProbe);
  }

  if (inferenceProbe !== undefined) {
    return diagnoseExplicitInferenceProbe({
      profile,
      config,
      token,
      credentialStore,
      fetchImpl,
      timeoutMs,
      localProbes,
      request: inferenceProbe,
    });
  }

  const internalStore = { resolve: async () => token };
  let publicProbe;
  try {
    publicProbe = await endpointDoctor({
      baseUrl: config.publicGatewayUrl,
      endpoint: "public",
      profile,
      token,
      credentialStore: internalStore,
      fetchImpl,
      timeoutMs,
      localProbes,
    });
  } catch (error) {
    const failure = doctorEndpointFailure(error, profile, [token]);
    const status = failure.status;
    // A profile without a private gateway URL has no private path to check (#242): say so
    // explicitly instead of leaving both conditions indistinguishable. Fixed tokens only —
    // the configured locators never leave this function.
    const privateUnconfigured = !config.privateGatewayUrl;
    return safeDoctorResult({
      status,
      profile,
      credential: "present",
      ...(status === "rejected_credential"
        ? { auth_layer: "gateway_credential", remediation: credentialRemediation(profile) }
        : {}),
      ...(failure.safe.code === "upstream_http_error"
        ? { remediation: gatewayHttpRemediation(profile, failure.safe.diagnosticCode) }
        : {}),
      ...(failure.safe.code === "rejected_credential"
        ? {}
        : { diagnostic_code: failure.safe.diagnosticCode ?? failure.safe.code }),
      ...(failure.http_status === undefined ? {} : { http_status: failure.http_status }),
      ...doctorCapabilityFields(null, null, {
        publicStatus: failure.safe.code === "model_discovery_unavailable" ? "unavailable" : "not_checked",
        ...(privateUnconfigured ? { privateStatus: "not_configured" } : {}),
      }),
      endpoints: { public: status, private: privateUnconfigured ? "not_configured" : "not_checked" },
    });
  }

  const publicFailure = doctorProbeFailure(profile, publicProbe);
  if (publicFailure) return publicFailure;

  if (!config.privateGatewayUrl) {
    const compatibilityFields = doctorCompatibilityFields(publicProbe, null);
    const recommendation = compatibilityRecommendation(
      publicProbe,
      null,
      compatibilityFields.compatibility,
    );
    const knownCompatibilityMismatch = Object.values(compatibilityFields.compatibility)
      .some((value) => value === "client_outdated" || value === "gateway_outdated" || value === "incompatible");
    const result = safeDoctorResult({
      status: knownCompatibilityMismatch || publicProbe.code_loop_transport === "unavailable" ? "degraded" : "mcp_reachable",
      profile,
      credential: "present",
      ...doctorCapabilityFields(publicProbe, null),
      ...(recommendation === undefined ? {} : { recommendation }),
      endpoints: { public: "healthy", private: "not_configured" },
    });
    const selectedRoute = inferenceRoute ?? "public";
    return runAndFinalizeDefaultDoctorProbe({
      result,
      selectedRoute,
      baseUrl: selectedRoute === "public" ? config.publicGatewayUrl : undefined,
      probe: selectedRoute === "public" ? publicProbe : null,
      profile,
      token,
      fetchImpl,
      timeoutMs,
      localProbes,
      noInference,
      capabilityFields: doctorCapabilityFields(publicProbe, null, { privateStatus: "not_configured" }),
      routeEndpoints: (status) => ({ public: status, private: "not_configured" }),
    });
  }

  let privateProbe;
  try {
    privateProbe = await endpointDoctor({
      baseUrl: config.privateGatewayUrl,
      endpoint: "private",
      profile,
      token,
      credentialStore: internalStore,
      fetchImpl,
      timeoutMs,
      localProbes,
    });
  } catch (error) {
    const failure = doctorEndpointFailure(error, profile, [token]);
    const status = failure.status;
    return safeDoctorResult({
      status,
      profile,
      credential: "present",
      ...(status === "rejected_credential"
        ? { auth_layer: "gateway_credential", remediation: credentialRemediation(profile) }
        : {}),
      ...(failure.safe.code === "upstream_http_error"
        ? { remediation: gatewayHttpRemediation(profile, failure.safe.diagnosticCode) }
        : {}),
      ...(status === "tailnet_unavailable"
        ? { remediation: failure.safe.remediation ?? localTailnetRemediation(profile) }
        : {}),
      ...(failure.safe.code === "rejected_credential"
        ? {}
        : { diagnostic_code: failure.safe.diagnosticCode ?? failure.safe.code }),
      ...(failure.http_status === undefined ? {} : { http_status: failure.http_status }),
      ...doctorCapabilityFields(publicProbe, null, {
        privateStatus: failure.safe.code === "model_discovery_unavailable" ? "unavailable" : "not_checked",
      }),
      endpoints: { public: "healthy", private: status },
    });
  }

  const privateFailure = doctorProbeFailure(profile, publicProbe, privateProbe);
  if (privateFailure) return privateFailure;

  if (
    JSON.stringify(publicProbe.identity) !== JSON.stringify(privateProbe.identity) ||
    JSON.stringify(publicProbe.tools) !== JSON.stringify(privateProbe.tools) ||
    JSON.stringify(publicProbe.model_discovery) !== JSON.stringify(privateProbe.model_discovery)
  ) {
    return safeDoctorResult({
      status: "path_parity_failed",
      profile,
      credential: "present",
      ...doctorCapabilityFields(publicProbe, privateProbe),
      endpoints: { public: "healthy", private: "drift" },
    });
  }

  const compatibilityFields = doctorCompatibilityFields(publicProbe, privateProbe);
  const recommendation = compatibilityRecommendation(
    publicProbe,
    privateProbe,
    compatibilityFields.compatibility,
  );
  const knownCompatibilityMismatch = Object.values(compatibilityFields.compatibility)
    .some((value) => value === "client_outdated" || value === "gateway_outdated" || value === "incompatible");
  const result = safeDoctorResult({
    status: knownCompatibilityMismatch || [publicProbe, privateProbe].some((probe) => probe.code_loop_transport === "unavailable")
      ? "degraded" : "mcp_reachable",
    profile,
    credential: "present",
    identity: {
      tier: publicProbe.identity.tier,
      scope: publicProbe.identity.scope,
    },
    tools: requiredToolsForIdentity(publicProbe.identity) ?? REQUIRED_AGENT_TOOLS,
    ...doctorCapabilityFields(publicProbe, privateProbe),
    ...(recommendation === undefined ? {} : { recommendation }),
    endpoints: { public: "healthy", private: "healthy" },
  });
  const selectedRoute = inferenceRoute ?? "public";
  return runAndFinalizeDefaultDoctorProbe({
    result,
    selectedRoute,
    baseUrl: selectedRoute === "private" ? config.privateGatewayUrl : config.publicGatewayUrl,
    probe: selectedRoute === "private" ? privateProbe : publicProbe,
    profile,
    token,
    fetchImpl,
    timeoutMs,
    localProbes,
    noInference,
    capabilityFields: doctorCapabilityFields(publicProbe, privateProbe),
    routeEndpoints: (status) => selectedRoute === "private"
      ? { public: "healthy", private: status }
      : { public: status, private: "healthy" },
  });
}
