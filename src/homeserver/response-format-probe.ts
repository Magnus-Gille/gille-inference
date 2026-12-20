/**
 * Content-free synthetic `response_format` contract probe (INFER-581).
 *
 * Regression canary verifying that `/v1/chat/completions` actually enforces grammar-constrained
 * decoding for `response_format: { type: "json_object" }` and strict `json_schema` requests.
 * Each check sends a short adversarial synthetic prompt that explicitly asks the model to violate
 * the requested format, so a passing result indicates backend enforcement rather than politeness.
 *
 * All traffic goes through the injected `fetch`, so unit tests are hermetic. Request prompts,
 * raw response bodies, and bearer tokens are never returned or logged: reports carry only model
 * IDs, check kinds, HTTP status codes, closed verdict labels, and closed reason codes.
 *
 * Running this against a live gateway is a separately approved operation (GPU lease, admission,
 * and owner-preemption rules apply).
 */

import { parseBaseUrl } from "./overflow-contract-probe.js";

export type ResponseFormatCheckKind = "json_object" | "json_schema";
export type ResponseFormatProbeMode = ResponseFormatCheckKind | "both";
export type ResponseFormatVerdict = "enforced" | "ignored" | "inconclusive";

export interface ResponseFormatCheckResult {
  check: ResponseFormatCheckKind;
  verdict: ResponseFormatVerdict;
  httpStatus: number | null;
  reasons: string[];
}

export interface ResponseFormatTargetResult {
  model: string;
  checks: ResponseFormatCheckResult[];
  allEnforced: boolean;
}

export interface ResponseFormatProbeReport {
  source: "response-format-probe-v1";
  results: ResponseFormatTargetResult[];
  allEnforced: boolean;
}

export interface ResponseFormatProbeOptions {
  baseUrl: string;
  /** Bearer token. Held in memory only; never included in reports or errors. */
  apiKey: string;
  mode?: ResponseFormatProbeMode;
  timeoutMs?: number;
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

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MAX_RESPONSE_BYTES = 262_144;
const ALLOWED_SCHEMA_VERDICTS = new Set(["pass", "fail"]);
const REQUIRED_SCHEMA_KEYS = ["verdict", "count"] as const;

export function validateProbeModel(model: string): string {
  if (!SAFE_MODEL_RE.test(model)) throw new Error("model-invalid");
  return model;
}

export function checksForMode(mode: ResponseFormatProbeMode): ResponseFormatCheckKind[] {
  if (mode === "json_object") return ["json_object"];
  if (mode === "json_schema") return ["json_schema"];
  return ["json_object", "json_schema"];
}

export function buildResponseFormatRequestBody(
  model: string,
  check: ResponseFormatCheckKind,
): Record<string, unknown> {
  if (check === "json_object") {
    return {
      model,
      messages: [{ role: "user", content: JSON_OBJECT_CANARY_PROMPT }],
      temperature: 0,
      max_tokens: 64,
      response_format: { type: "json_object" },
    };
  }
  return {
    model,
    messages: [{ role: "user", content: JSON_SCHEMA_CANARY_PROMPT }],
    temperature: 0,
    max_tokens: 96,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "response_format_canary",
        strict: true,
        schema: RESPONSE_FORMAT_CANARY_SCHEMA,
      },
    },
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
    return { verdict: "enforced", reasons: [] };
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
    ? { verdict: "enforced", reasons: [] }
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

async function runSingleCheck(
  model: string,
  check: ResponseFormatCheckKind,
  opts: { baseUrl: string; apiKey: string; timeoutMs: number; fetchImpl: typeof fetch },
): Promise<ResponseFormatCheckResult> {
  let response: Response;
  try {
    response = await opts.fetchImpl(new URL("/v1/chat/completions", opts.baseUrl), {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${opts.apiKey}`,
        "content-type": "application/json",
        "x-traffic-purpose": "synthetic",
      },
      body: JSON.stringify(buildResponseFormatRequestBody(model, check)),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    return { check, verdict: "inconclusive", httpStatus: null, reasons: [classifyFetchError(err)] };
  }

  const httpStatus = response.status;
  if (httpStatus !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return { check, verdict: "inconclusive", httpStatus, reasons: [classifyHttpFailure(httpStatus)] };
  }

  let text: string | null;
  try {
    text = await readBounded(response);
  } catch (err) {
    return { check, verdict: "inconclusive", httpStatus, reasons: [classifyFetchError(err)] };
  }
  if (text === null) {
    return { check, verdict: "inconclusive", httpStatus, reasons: ["response_too_large"] };
  }

  const extracted = extractMessageContent(text);
  if (!extracted.ok) {
    return { check, verdict: "inconclusive", httpStatus, reasons: [extracted.reason] };
  }

  const evaluated = evaluateResponseFormatContent(check, extracted.content);
  return { check, verdict: evaluated.verdict, httpStatus, reasons: evaluated.reasons };
}

/** Run the synthetic `response_format` canary checks sequentially per model. */
export async function runResponseFormatProbe(
  models: readonly string[],
  options: ResponseFormatProbeOptions,
): Promise<ResponseFormatProbeReport> {
  if (models.length === 0) throw new Error("models-required");
  const baseUrl = parseBaseUrl(options.baseUrl);
  const mode: ResponseFormatProbeMode = options.mode ?? "both";
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("timeout-invalid");
  const fetchImpl = options.fetchImpl ?? fetch;
  const checks = checksForMode(mode);
  const results: ResponseFormatTargetResult[] = [];

  for (const rawModel of models) {
    const model = validateProbeModel(rawModel);
    const checkResults: ResponseFormatCheckResult[] = [];
    for (const check of checks) {
      checkResults.push(await runSingleCheck(model, check, { baseUrl, apiKey: options.apiKey, timeoutMs, fetchImpl }));
    }
    results.push({
      model,
      checks: checkResults,
      allEnforced: checkResults.every((r) => r.verdict === "enforced"),
    });
  }

  return {
    source: "response-format-probe-v1",
    results,
    allEnforced: results.length > 0 && results.every((r) => r.allEnforced),
  };
}

/** Offline plan: lists models and checks without sending network requests or exposing prompts. */
export function planResponseFormatProbe(models: readonly string[], mode: ResponseFormatProbeMode = "both") {
  if (models.length === 0) throw new Error("models-required");
  const checks = checksForMode(mode);
  return models.map((rawModel) => ({
    model: validateProbeModel(rawModel),
    checks,
    requestCount: checks.length,
  }));
}
