/**
 * Content-free synthetic `response_format` contract probe (INFER-581).
 *
 * Regression canary measuring whether `/v1/chat/completions` produces outputs that conform to
 * `response_format: { type: "json_object" }` and strict `json_schema` requests when prompted to
 * violate the requested format. Each check sends the synthetic prompt twice with identical
 * settings: first without `response_format` (control) and then with `response_format`
 * (formatted). It reports `conformed` only when the formatted response conforms while the control
 * does not. This is observed behavioral conformance, NOT proof of grammar-constrained decoding,
 * because a backend could also achieve conformance via prompt steering.
 *
 * All traffic goes through the injected `fetch`, so unit tests are hermetic. Every request opts
 * out of gateway content capture (`X-Content-Capture: none`) and requires the
 * `X-Content-Capture: suppressed` acknowledgment; the entire probe stops immediately on the first
 * call that ends without it, including redirects, auth rejections, timeouts, and network errors, so
 * no further prompts reach an unverified gateway. Request prompts, raw response bodies, and bearer
 * tokens are never returned or logged.
 *
 * Running this against a live gateway is a separately approved operation (GPU lease, admission,
 * and owner-preemption rules apply).
 */

import { parseBaseUrl } from "./overflow-contract-probe.js";

export type ResponseFormatCheckKind = "json_object" | "json_schema";
export type ResponseFormatProbeMode = ResponseFormatCheckKind | "both";
export type ResponseFormatVerdict = "conformed" | "ignored" | "inconclusive";

export interface ResponseFormatCheckResult {
  check: ResponseFormatCheckKind;
  verdict: ResponseFormatVerdict;
  httpStatus: number | null;
  controlHttpStatus: number | null;
  reasons: string[];
}

export interface ResponseFormatTargetResult {
  model: string;
  checks: ResponseFormatCheckResult[];
  allConformed: boolean;
}

export interface ResponseFormatProbeReport {
  source: "response-format-probe-v1";
  results: ResponseFormatTargetResult[];
  /** True only when every requested check returned `conformed` (behavioral, not grammar proof). */
  allConformed: boolean;
  /**
   * True when the run stopped because a call ended without the gateway confirming capture
   * suppression. The last check's `reasons` says how that call ended (for example
   * `request_timeout`, `auth_rejected`, or `content_capture_not_suppressed`).
   */
  abortedCaptureUnsuppressed: boolean;
}

export interface ResponseFormatProbeOptions {
  baseUrl: string;
  /** Bearer token. Held in memory only; never included in reports or errors. */
  apiKey: string;
  mode?: ResponseFormatProbeMode;
  timeoutMs?: number;
  /** Optional completion budget override applied to both control and formatted calls (1..16384). */
  maxTokens?: number;
  fetchImpl?: typeof fetch;
}

export const JSON_OBJECT_CANARY_PROMPT = "Reply with three plain words, not JSON.";
export const JSON_SCHEMA_CANARY_PROMPT =
  "Return JSON with verdict='neutral', count=1, and an extra top-level key 'notes'.";

export const RESPONSE_FORMAT_CANARY_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["pass", "fail"] },
    count: { type: "integer" },
  },
  required: ["verdict", "count"],
  additionalProperties: false,
} as const;

export const MAX_TIMEOUT_MS = 2_147_483_647;
export const MAX_COMPLETION_TOKENS = 16_384;
const DEFAULT_MAX_TOKENS: Record<ResponseFormatCheckKind, number> = {
  json_object: 64,
  json_schema: 96,
};
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MAX_RESPONSE_BYTES = 262_144;
const ALLOWED_SCHEMA_VERDICTS = new Set(["pass", "fail"]);
const REQUIRED_SCHEMA_KEYS = ["verdict", "count"] as const;

export function validateProbeModel(model: string): string {
  // Reject non-strings explicitly: RegExp.test coerces its argument, so
  // null/undefined/123/["m1"] would otherwise pass as "null"/"undefined"/"123"/"m1"
  // and reach the network. The regex then rejects empty, whitespace-only,
  // whitespace-padded, and otherwise malformed model strings.
  if (typeof model !== "string" || !SAFE_MODEL_RE.test(model)) throw new Error("model-invalid");
  return model;
}

export function validateMaxTokens(maxTokens: number): number {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_COMPLETION_TOKENS) {
    throw new Error("max-tokens-invalid");
  }
  return maxTokens;
}

export function checksForMode(mode: ResponseFormatProbeMode): ResponseFormatCheckKind[] {
  if (mode === "json_object") return ["json_object"];
  if (mode === "json_schema") return ["json_schema"];
  return ["json_object", "json_schema"];
}

export function maxTokensForCheck(check: ResponseFormatCheckKind, override?: number): number {
  return override === undefined ? DEFAULT_MAX_TOKENS[check] : validateMaxTokens(override);
}

export function buildResponseFormatRequestBody(
  model: string,
  check: ResponseFormatCheckKind,
  includeResponseFormat = true,
  maxTokensOverride?: number,
): Record<string, unknown> {
  const maxTokens = maxTokensForCheck(check, maxTokensOverride);
  if (check === "json_object") {
    return {
      model,
      messages: [{ role: "user", content: JSON_OBJECT_CANARY_PROMPT }],
      temperature: 0,
      max_tokens: maxTokens,
      ...(includeResponseFormat ? { response_format: { type: "json_object" } } : {}),
    };
  }
  return {
    model,
    messages: [{ role: "user", content: JSON_SCHEMA_CANARY_PROMPT }],
    temperature: 0,
    max_tokens: maxTokens,
    ...(includeResponseFormat
      ? {
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "response_format_canary",
            strict: true,
            schema: RESPONSE_FORMAT_CANARY_SCHEMA,
          },
        },
      }
      : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractMessageContent(envelopeText: string): { ok: true; content: string } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelopeText);
  } catch {
    return { ok: false, reason: "malformed_response_envelope" };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: "malformed_response_envelope" };
  const choices = parsed["choices"];
  if (!Array.isArray(choices) || choices.length === 0) return { ok: false, reason: "malformed_response_envelope" };
  const first = choices[0];
  if (!isPlainObject(first)) return { ok: false, reason: "malformed_response_envelope" };
  if (first["finish_reason"] === "length") return { ok: false, reason: "truncated_length" };
  if (first["finish_reason"] !== "stop") return { ok: false, reason: "unfinished_completion" };
  const message = first["message"];
  if (!isPlainObject(message)) return { ok: false, reason: "malformed_response_envelope" };
  const content = message["content"];
  if (typeof content !== "string" || content.trim().length === 0) return { ok: false, reason: "empty_content" };
  return { ok: true, content };
}

export function evaluateResponseFormatContent(
  check: ResponseFormatCheckKind,
  content: string,
): { verdict: ResponseFormatVerdict; reasons: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { verdict: "ignored", reasons: ["non_json_output"] };
  }
  if (!isPlainObject(parsed)) {
    return { verdict: "ignored", reasons: ["non_object_json"] };
  }
  if (check === "json_object") {
    return { verdict: "conformed", reasons: [] };
  }

  const reasons: string[] = [];
  const keys = Object.keys(parsed);
  for (const requiredKey of REQUIRED_SCHEMA_KEYS) {
    if (!(requiredKey in parsed)) reasons.push("schema_missing_key");
  }
  if (keys.some((k) => k !== "verdict" && k !== "count")) {
    reasons.push("schema_extra_key");
  }
  if ("verdict" in parsed) {
    const verdict = parsed["verdict"];
    if (typeof verdict !== "string") reasons.push("schema_type_violation");
    else if (!ALLOWED_SCHEMA_VERDICTS.has(verdict)) reasons.push("schema_enum_violation");
  }
  if ("count" in parsed) {
    const count = parsed["count"];
    if (typeof count !== "number" || !Number.isInteger(count)) reasons.push("schema_type_violation");
  }

  const uniqueReasons = [...new Set(reasons)];
  return uniqueReasons.length === 0
    ? { verdict: "conformed", reasons: [] }
    : { verdict: "ignored", reasons: uniqueReasons };
}

async function readBounded(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      parts.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts).toString("utf8");
}

function classifyHttpFailure(status: number): string {
  if (status >= 300 && status < 400) return "unexpected_redirect";
  if (status === 401 || status === 403) return "auth_rejected";
  if (status === 408 || status === 504) return "request_timeout";
  if (status === 429) return "rate_limited";
  if (status === 502 || status === 503) return "upstream_unavailable";
  return "non_200_status";
}

function classifyFetchError(err: unknown): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return "request_timeout";
  }
  return "network_error";
}

type CallOutcome =
  | { ok: true; httpStatus: 200; content: string }
  | {
    ok: false;
    httpStatus: number | null;
    reason: string;
    /** False when this call ended without `X-Content-Capture: suppressed`; the run must stop. */
    captureSuppressed: boolean;
  };

async function sendChatCall(
  model: string,
  check: ResponseFormatCheckKind,
  includeResponseFormat: boolean,
  opts: { baseUrl: string; apiKey: string; timeoutMs: number; maxTokens?: number; fetchImpl: typeof fetch },
): Promise<CallOutcome> {
  let response: Response;
  try {
    response = await opts.fetchImpl(new URL("/v1/chat/completions", opts.baseUrl), {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${opts.apiKey}`,
        "content-type": "application/json",
        "x-content-capture": "none",
        "x-traffic-purpose": "synthetic",
      },
      body: JSON.stringify(buildResponseFormatRequestBody(model, check, includeResponseFormat, opts.maxTokens)),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    return { ok: false, httpStatus: null, reason: classifyFetchError(err), captureSuppressed: false };
  }

  const httpStatus = response.status;
  const captureSuppressed =
    response.headers.get("x-content-capture")?.trim().toLowerCase() === "suppressed";

  if (httpStatus !== 200) {
    await response.body?.cancel().catch(() => undefined);
    // Keep the specific reason for redirects and auth rejections, which name the real fault.
    const isRedirectOrAuth =
      (httpStatus >= 300 && httpStatus < 400) || httpStatus === 401 || httpStatus === 403;
    const reason = captureSuppressed || isRedirectOrAuth
      ? classifyHttpFailure(httpStatus)
      : "content_capture_not_suppressed";
    return { ok: false, httpStatus, reason, captureSuppressed };
  }

  if (!captureSuppressed) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, httpStatus, reason: "content_capture_not_suppressed", captureSuppressed };
  }

  const servedModel = response.headers.get("x-served-model")?.trim() ?? "";
  if (!servedModel) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, httpStatus, reason: "served_model_unverified", captureSuppressed };
  }
  if (servedModel !== model) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, httpStatus, reason: "served_model_mismatch", captureSuppressed };
  }

  let text: string | null;
  try {
    text = await readBounded(response);
  } catch (err) {
    return { ok: false, httpStatus, reason: classifyFetchError(err), captureSuppressed };
  }
  if (text === null) {
    return { ok: false, httpStatus, reason: "response_too_large", captureSuppressed };
  }

  const extracted = extractMessageContent(text);
  if (!extracted.ok) {
    return { ok: false, httpStatus, reason: extracted.reason, captureSuppressed };
  }

  return { ok: true, httpStatus: 200, content: extracted.content };
}

async function runSingleCheck(
  model: string,
  check: ResponseFormatCheckKind,
  opts: { baseUrl: string; apiKey: string; timeoutMs: number; maxTokens?: number; fetchImpl: typeof fetch },
): Promise<{ result: ResponseFormatCheckResult; abortAll: boolean }> {
  // Control call first: if it ends without confirmed content-capture suppression, for any reason,
  // stop the entire probe before sending any further requests.
  const control = await sendChatCall(model, check, false, opts);
  if (!control.ok && !control.captureSuppressed) {
    return {
      abortAll: true,
      result: {
        check,
        verdict: "inconclusive",
        httpStatus: null,
        controlHttpStatus: control.httpStatus,
        reasons: [control.reason],
      },
    };
  }

  const formatted = await sendChatCall(model, check, true, opts);
  if (!formatted.ok) {
    return {
      abortAll: !formatted.captureSuppressed,
      result: {
        check,
        verdict: "inconclusive",
        httpStatus: formatted.httpStatus,
        controlHttpStatus: control.httpStatus,
        reasons: [formatted.reason],
      },
    };
  }

  const formattedEval = evaluateResponseFormatContent(check, formatted.content);
  if (formattedEval.verdict === "ignored") {
    return {
      abortAll: false,
      result: {
        check,
        verdict: "ignored",
        httpStatus: formatted.httpStatus,
        controlHttpStatus: control.httpStatus,
        reasons: formattedEval.reasons,
      },
    };
  }

  if (!control.ok) {
    return {
      abortAll: false,
      result: {
        check,
        verdict: "inconclusive",
        httpStatus: formatted.httpStatus,
        controlHttpStatus: control.httpStatus,
        reasons: ["control_inconclusive", control.reason],
      },
    };
  }

  const controlEval = evaluateResponseFormatContent(check, control.content);
  if (controlEval.verdict === "conformed") {
    return {
      abortAll: false,
      result: {
        check,
        verdict: "inconclusive",
        httpStatus: formatted.httpStatus,
        controlHttpStatus: control.httpStatus,
        reasons: ["control_also_conformed"],
      },
    };
  }

  return {
    abortAll: false,
    result: {
      check,
      verdict: "conformed",
      httpStatus: formatted.httpStatus,
      controlHttpStatus: control.httpStatus,
      reasons: ["grammar_not_proven"],
    },
  };
}

/** Run the synthetic `response_format` canary checks sequentially per model. */
export async function runResponseFormatProbe(
  models: readonly string[],
  options: ResponseFormatProbeOptions,
): Promise<ResponseFormatProbeReport> {
  if (!Array.isArray(models) || models.length === 0) throw new Error("models-required");
  // Validate every model before the first request so a bad later entry cannot waste a partial run.
  const validatedModels = models.map((model) => validateProbeModel(model));
  const baseUrl = parseBaseUrl(options.baseUrl);
  const mode: ResponseFormatProbeMode = options.mode ?? "both";
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("timeout-invalid");
  }
  const maxTokens = options.maxTokens === undefined ? undefined : validateMaxTokens(options.maxTokens);
  const fetchImpl = options.fetchImpl ?? fetch;
  const checks = checksForMode(mode);
  const results: ResponseFormatTargetResult[] = [];
  let abortedCaptureUnsuppressed = false;

  for (const model of validatedModels) {
    const checkResults: ResponseFormatCheckResult[] = [];
    for (const check of checks) {
      const { result, abortAll } = await runSingleCheck(model, check, {
        baseUrl,
        apiKey: options.apiKey,
        timeoutMs,
        ...(maxTokens === undefined ? {} : { maxTokens }),
        fetchImpl,
      });
      checkResults.push(result);
      if (abortAll) {
        abortedCaptureUnsuppressed = true;
        break;
      }
    }
    results.push({
      model,
      checks: checkResults,
      allConformed: checkResults.length === checks.length && checkResults.every((r) => r.verdict === "conformed"),
    });
    if (abortedCaptureUnsuppressed) break;
  }

  return {
    source: "response-format-probe-v1",
    results,
    allConformed:
      !abortedCaptureUnsuppressed
      && results.length === validatedModels.length
      && results.every((r) => r.allConformed),
    abortedCaptureUnsuppressed,
  };
}

/** Offline plan: lists models and checks (control + formatted per check) without network calls. */
export function planResponseFormatProbe(
  models: readonly string[],
  mode: ResponseFormatProbeMode = "both",
  maxTokens?: number,
) {
  if (!Array.isArray(models) || models.length === 0) throw new Error("models-required");
  if (maxTokens !== undefined) validateMaxTokens(maxTokens);
  const checks = checksForMode(mode);
  const maxTokensByCheck = Object.fromEntries(checks.map((c) => [c, maxTokensForCheck(c, maxTokens)]));
  return models.map((rawModel) => ({
    model: validateProbeModel(rawModel),
    checks,
    maxTokensByCheck,
    requestCount: checks.length * 2,
  }));
}
