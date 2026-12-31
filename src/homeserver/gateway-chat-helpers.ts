import type { ServerResponse } from "node:http";
import type { ChatCompletionShape } from "./chat-completion-shape.js";
import type { HomeserverConfig } from "./config.js";
import type { ContentCapture } from "./content-capture.js";
import { makeError, sendError } from "./errors.js";
import type { LogCtx, MeteredResult, PrincipalContext } from "./gateway.js";
import { isContextOverflowErrorBody } from "./gateway-utility-handlers.js";
import { recordEmptyCompletion } from "./metrics.js";
import { recordOwnerRequest } from "./owner-log.js";

export const ZERO_RESULT: MeteredResult = {
  totalTokens: 0,
  promptTokens: null,
  completionTokens: null,
  canonicalModel: null,
  ttftMs: null,
};

export function classifyChatUpstreamClientError(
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

export function makeChatUpstreamClientErrorEnvelope(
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
export function isUpstreamBusyStatus(status: number): boolean {
  return status === 503 || status === 429;
}

/**
 * INFER-640: a busy backend is retryable backpressure, not a dead backend. Same envelope as the
 * SystemOne route: `server_busy` + `busy_reason: "upstream_busy"` + Retry-After, billed zero. Like
 * there, `outcome` stays `upstream_unavailable`, which counts the refusal as `upstream_busy`.
 */
export function refuseUpstreamBusy(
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
export function recordCompletionShape(lctx: LogCtx, model: string | null, shape: ChatCompletionShape): void {
  lctx.finishReason = shape.finishReason;
  lctx.completionShape = shape.shape;
  if (shape.shape === "empty" || shape.shape === "reasoning_only") {
    recordEmptyCompletion(model, shape.shape, shape.finishReason);
  }
}

export function modelNotFoundResult(): MeteredResult {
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
export const HANDLER_OWNED_OUTCOMES = new Set([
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

/**
 * Best-effort: scan the tail of an SSE stream for the last `data: {...}` frame carrying a
 * `usage.total_tokens` field. Returns null if none is found (caller falls back to estimate).
 * Never throws — a malformed frame just means "no usage", not a failed request.
 */
export function parseTrailingUsage(tail: string): number | null {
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
export function parseTrailingUsageBreakdown(tail: string): { prompt: number | null; completion: number | null } {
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

export interface RequestTimings {
  prefillMs: number | null;
  decodeMs: number | null;
  prefillTokens: number | null;
  decodeTokens: number | null;
}

export const EMPTY_TIMINGS: RequestTimings = {
  prefillMs: null,
  decodeMs: null,
  prefillTokens: null,
  decodeTokens: null,
};

export function nonNegFinite(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Object.is(value, -0) ? 0 : value;
}

export function nonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return Object.is(value, -0) ? 0 : value;
}

/** Extract numeric llama.cpp `timings` metadata without trusting shape or types. */
export function extractTimings(raw: unknown): RequestTimings {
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
export function parseTrailingTimings(tail: string): RequestTimings {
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
 * Extract backend-confirmed prefix-cached prompt tokens from `usage` or llama.cpp `timings`
 * without trusting field shape or types (INFER-784).
 */
export function extractCachedPromptTokens(rawUsage: unknown, rawTimings?: unknown): number | null {
  if (rawUsage !== null && typeof rawUsage === "object" && !Array.isArray(rawUsage)) {
    const u = rawUsage as Record<string, unknown>;
    const details =
      u["prompt_tokens_details"] !== null &&
      typeof u["prompt_tokens_details"] === "object" &&
      !Array.isArray(u["prompt_tokens_details"])
        ? (u["prompt_tokens_details"] as Record<string, unknown>)
        : null;
    const fromUsage =
      nonNegInt(u["cache_read_input_tokens"]) ??
      nonNegInt(details?.["cache_read_input_tokens"]) ??
      nonNegInt(details?.["cached_tokens"]);
    if (fromUsage !== null) return fromUsage;
  }
  if (rawTimings !== null && typeof rawTimings === "object" && !Array.isArray(rawTimings)) {
    const t = rawTimings as Record<string, unknown>;
    return nonNegInt(t["cache_n"]);
  }
  return null;
}

/** Best-effort confirmed cached prompt tokens from the trailing SSE usage/timings frames. */
export function parseTrailingCachedPromptTokens(tail: string): number | null {
  const lines = tail.split("\n");
  let fromTimings: number | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "" || payload === "[DONE]") continue;
    try {
      const json = JSON.parse(payload) as { usage?: unknown; timings?: unknown };
      const fromUsage = extractCachedPromptTokens(json.usage);
      if (fromUsage !== null) return fromUsage;
      if (fromTimings === null) {
        fromTimings = extractCachedPromptTokens(null, json.timings);
      }
    } catch {
      continue;
    }
  }
  return fromTimings;
}

/**
 * Build and record one owner-log row for a chat completion. Best-effort (the record call itself
 * swallows errors). tok/s is completion_tokens / (latency seconds) when both are known.
 */
export function recordOwnerChat(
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
