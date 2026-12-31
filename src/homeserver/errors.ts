import type { QuotaFailureDetail } from "./quota-error.js";
import { sseKeepaliveFor } from "./sse-keepalive.js";

/**
 * Uniform OpenAI-shaped error envelope for the gateway.
 *
 * Every error the inference / auth surface returns goes through makeError() so clients
 * (which already speak the OpenAI error shape) get a consistent `{ error: {...} }` body
 * with the right status, headers (Retry-After / X-RateLimit-*), and a canonical message.
 * No more bare `{ error: "string" }`.
 */

export type ErrorCode =
  | "invalid_api_key" // 401
  | "model_not_allowed" // 403
  | "model_not_found" // 400
  | "invalid_request_error" // 400 (generic bad request — bad params)
  | "context_length_exceeded" // 400, explicit safe native decision error
  | "request_exceeds_quota" // 400, cannot fit even an empty quota window
  | "credit_topup_conflict" // 409, idempotency identifier has different terms
  | "payload_too_large" // 413 (upload body exceeds the size cap)
  | "route_not_allowed" // 403 (principal not permitted on this route)
  | "not_found" // 404 (no such route / resource)
  | "alias_exists" // 409 (duplicate key alias on mint)
  | "invite_invalid" // 409 (unknown OR already-used invite code — uniform, no enumeration leak)
  | "learning_task_conflict" // 409 (durable task/request/attempt identity is already admitted)
  | "reviewer_usefulness_conflict" // 409 (exact retry ok; differing reviewer-usefulness overwrite rejected)
  | "rate_limit_exceeded" // 429
  | "credits_exhausted" // 402 (lifetime credit budget spent)
  | "server_busy" // 503
  | "model_temporarily_unavailable" // 503, only this key/model's repeated failures
  | "insufficient_memory" // 503 (host cannot afford starting the requested model now; Retry-After)
  | "memory_admission_unavailable" // 503 (memory admission cannot decide; operator action needed)
  | "m5_memory_busy" // 503 (INFER-604: batch jobs hold host memory; Retry-After in [5, 600], no-store)
  | "upstream_unavailable" // 502 (model backend refused / reset the connection)
  | "upstream_model_mismatch" // 502 (backend served a model identity that does not satisfy the request)
  | "upstream_timeout" // 504 (model backend timed out — may be loading a model)
  | "internal_error"; // 500 (generic, detail logged server-side only)

/**
 * Closed, content-blind machine reason for HTTP 503 `server_busy` responses (INFER-640).
 * Safe to expose to callers: never identifies other callers, aliases, or host internals.
 */
export type BusyReason =
  | "maintenance"
  | "model_hold"
  | "key_parallel_cap"
  | "at_capacity"
  | "owner_queue_timeout"
  | "lane_busy"
  | "upstream_busy";

const BUSY_REASONS: ReadonlySet<string> = new Set<BusyReason>([
  "maintenance",
  "model_hold",
  "key_parallel_cap",
  "at_capacity",
  "owner_queue_timeout",
  "lane_busy",
  "upstream_busy",
]);

/** Narrow an internal rejection reason to the closed HTTP `server_busy` wire enum. */
export function toBusyReason(reason: string): BusyReason | undefined {
  return BUSY_REASONS.has(reason) ? (reason as BusyReason) : undefined;
}

/** What each busy reason means for the caller, and what to do besides waiting. Names no other caller. */
const BUSY_EXPLANATIONS: Record<BusyReason, string> = {
  maintenance: "The server is busy: it is reserved for maintenance and does not take this request until that ends.",
  model_hold: "The server is busy: it is reserved for a long evaluation run and does not take this request meanwhile.",
  key_parallel_cap: "The server is busy for your API key: the key already has as many requests running as its parallel limit allows. Wait for one of them to finish, or send fewer at once.",
  at_capacity: "The server is busy: every slot is serving another request.",
  owner_queue_timeout: "The server is busy: this request waited in the queue, but no slot opened in time. A retry joins the queue again; if this repeats, send fewer requests at once.",
  lane_busy: "The server is busy: this endpoint is already processing as many requests as it can take at once.",
  upstream_busy: "The server is busy: the model backend cannot take the request right now, for example because it is loading a model.",
};

/**
 * The sentence a caller sees for a `server_busy` refusal (INFER-640): why it was refused, that the
 * request itself is fine, and when to try again. Many harnesses show only this text, so it carries
 * what `busy_reason` and `Retry-After` say. Shared by the HTTP and MCP surfaces.
 */
export function busyMessage(reason: BusyReason | undefined, retryAfterSeconds?: number): string {
  const why = reason === undefined ? "The server is busy serving other requests." : BUSY_EXPLANATIONS[reason];
  const when = retryAfterSeconds === undefined ? "Please retry after a moment." : `Retry after ${retryAfterSeconds}s.`;
  return `${why} This is not a problem with your request. ${when}`;
}

/**
 * Closed, content-blind cause of a 502 `upstream_unavailable` (INFER-640): what the gateway itself
 * observed, never a backend message or a guess at why. `connection_failed`: no connection, so the
 * request never ran. `connection_lost`: the backend dropped it (crash, restart or unload look the
 * same from here). `backend_error`: the backend answered with an error status. `empty_response`:
 * it answered success without a body.
 */
export type UpstreamReason = "connection_failed" | "connection_lost" | "backend_error" | "empty_response";

export interface OpenAIError {
  error: { message: string; type: string; code: ErrorCode; param: string | null; quota?: QuotaFailureDetail;
    busy_reason?: BusyReason;
    upstream_reason?: UpstreamReason;
    backoff?: { scope: "key_model"; retry_after_seconds: number; unavailable_until: string } };
}

export interface ErrorEnvelope {
  status: number;
  headers: Record<string, string>;
  body: OpenAIError;
}

export type UpstreamErrorKind = "upstream_unavailable" | "upstream_timeout";

interface CodeSpec {
  status: number;
  type: string;
  param: string | null;
  message: string;
}

const SPECS: Record<ErrorCode, CodeSpec> = {
  invalid_api_key: {
    status: 401,
    type: "authentication_error",
    param: null,
    message: "Incorrect API key provided. Check your key or contact the operator.",
  },
  model_not_allowed: {
    status: 403,
    type: "invalid_request_error",
    param: "model",
    message: "Your API key is not permitted to use this model.",
  },
  model_not_found: {
    status: 400,
    type: "invalid_request_error",
    param: "model",
    message: "The model does not exist or is not loaded.",
  },
  invalid_request_error: {
    status: 400,
    type: "invalid_request_error",
    param: null,
    message: "The request is invalid. Check your parameters.",
  },
  context_length_exceeded: {
    status: 400, type: "invalid_request_error", param: "state",
    message: "The complete decision prompt exceeds the input token limit. Reduce state, instructions or options; nothing was truncated and no credits were charged.",
  },
  request_exceeds_quota: {
    status: 400, type: "invalid_request_error", param: "questions",
    message: "This request's conservative token reservation exceeds the key's full quota allowance. Use fewer questions or an enforced smaller input_token_limit on Nimble, or ask the operator to change the allowance. Waiting will not make this request fit. No credits were charged.",
  },
  credit_topup_conflict: {
    status: 409, type: "invalid_request_error", param: "requestId",
    message: "This top-up request ID has already been used with different terms.",
  },
  payload_too_large: {
    status: 413,
    type: "invalid_request_error",
    param: null,
    message: "The uploaded file is too large.",
  },
  route_not_allowed: {
    status: 403,
    type: "invalid_request_error",
    param: null,
    message: "Your API key is not permitted to use this endpoint.",
  },
  not_found: {
    status: 404,
    type: "invalid_request_error",
    param: null,
    message: "Unknown route or resource.",
  },
  alias_exists: {
    status: 409,
    type: "invalid_request_error",
    param: "alias",
    message: "A key with that alias already exists. Choose a different alias.",
  },
  invite_invalid: {
    // Deliberately uniform across "unknown code" and "already redeemed" so the redeem
    // endpoint cannot be used as a user-enumeration oracle. Never carry a per-case message.
    status: 409,
    type: "invalid_request_error",
    param: null,
    message: "This invite code is invalid or has already been used.",
  },
  learning_task_conflict: {
    status: 409,
    type: "invalid_request_error",
    param: "learningTaskStamp",
    message: "This learning-task request, attempt, or idempotency identity is already admitted.",
  },
  reviewer_usefulness_conflict: {
    status: 409,
    type: "invalid_request_error",
    param: "ledgerId",
    message: "Reviewer usefulness is already recorded differently for this ledger row.",
  },
  rate_limit_exceeded: {
    status: 429,
    type: "rate_limit_error",
    param: null,
    message: "Rate limit reached. Retry after a moment.",
  },
  credits_exhausted: {
    status: 402,
    type: "insufficient_quota",
    param: null,
    message:
      "Your credit budget is exhausted. Contact the operator for more credits — this cap does not reset.",
  },
  server_busy: {
    status: 503,
    type: "server_error",
    param: null,
    message:
      "The server is busy serving other requests. This is not a problem with your request — please retry after a moment.",
  },
  model_temporarily_unavailable: {
    status: 503,
    type: "server_error",
    param: "model",
    message: "Repeated backend failures paused this key/model briefly. Wait until the retry time before trying again; the underlying cause is not established.",
  },
  insufficient_memory: {
    status: 503,
    type: "server_error",
    param: null,
    message: "There is not enough host memory to start the requested model right now. Please retry later.",
  },
  memory_admission_unavailable: {
    status: 503,
    type: "server_error",
    param: null,
    message:
      "Host memory admission cannot approve starting the requested model. Retrying will not help until the operator fixes it.",
  },
  m5_memory_busy: {
    status: 503,
    type: "server_error",
    param: null,
    message:
      "The M5 is busy: host memory is held by running batch jobs, so the requested model cannot be loaded right now. Models that are already loaded keep working. Retry after the indicated time.",
  },
  upstream_unavailable: {
    // The model backend (LM Studio / llama-swap) refused or reset the connection. This is a
    // distinct, honest signal — NOT a generic 500 — so the caller knows the box is up but the
    // backend is down, and that a retry once it recovers is the right move. No Retry-After by
    // default: "down" is not a "wait exactly N seconds" condition.
    status: 502,
    type: "server_error",
    param: null,
    message: "The model backend is unavailable — please retry shortly.",
  },
  upstream_model_mismatch: {
    // The backend answered, but its reported `model` is neither the requested roster ID nor an
    // explicitly configured alias of it (INFER-343). The completion is withheld and not billed.
    // The message never names the served identity: it may be a private file path.
    status: 502,
    type: "server_error",
    param: "model",
    message:
      "The model backend served a model identity that does not match the requested model, so the response was withheld and no credits were charged. Retrying will not help until the operator fixes the model's served identity.",
  },
  upstream_timeout: {
    // The upstream call exceeded the gateway's call timeout. The most common cause is a cold
    // model load (LM Studio swapping a model into VRAM) exceeding the deadline, hence the hint —
    // a short retry usually succeeds once the model is resident. Carries Retry-After (set by the
    // caller from config) so well-behaved clients back off instead of hammering during the load.
    status: 504,
    type: "server_error",
    param: null,
    message:
      "The model backend timed out (it may be loading a model) — please retry in a few seconds.",
  },
  internal_error: {
    status: 500,
    type: "server_error",
    param: null,
    message: "internal error",
  },
};

export interface MakeErrorOptions {
  message?: string;
  param?: string | null;
  retryAfterSeconds?: number;
  rateLimit?: { limit: number; remaining?: number; resetSeconds: number };
  quota?: QuotaFailureDetail;
  backoff?: { scope: "key_model"; retry_after_seconds: number; unavailable_until: string };
  busyReason?: BusyReason;
  upstreamReason?: UpstreamReason;
}

/**
 * Build the canonical envelope for a code. Defaults are taken from the spec table; the
 * caller may override message/param and attach Retry-After / rate-limit headers.
 */
export function makeError(code: ErrorCode, opts: MakeErrorOptions = {}): ErrorEnvelope {
  const spec = SPECS[code];
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  if (opts.retryAfterSeconds !== undefined) {
    headers["Retry-After"] = String(code === "m5_memory_busy"
      ? Math.min(600, Math.max(5, Math.ceil(opts.retryAfterSeconds))) : opts.retryAfterSeconds);
  }
  // INFER-604 / INFER-640: a busy answer reflects live capacity right now and must never be cached.
  if (code === "m5_memory_busy" || code === "server_busy") headers["Cache-Control"] = "no-store";
  if (opts.rateLimit) {
    headers["X-RateLimit-Limit"] = String(opts.rateLimit.limit);
    if (opts.rateLimit.remaining !== undefined) {
      headers["X-RateLimit-Remaining"] = String(opts.rateLimit.remaining);
    }
    headers["X-RateLimit-Reset"] = String(opts.rateLimit.resetSeconds);
  }

  return {
    status: spec.status,
    headers,
    body: {
      error: {
        message: opts.message ?? (code === "server_busy" && opts.busyReason !== undefined
          ? busyMessage(opts.busyReason, opts.retryAfterSeconds) : spec.message),
        type: spec.type,
        code,
        param: opts.param !== undefined ? opts.param : spec.param,
        ...(opts.quota === undefined ? {} : { quota: opts.quota }),
        ...(code === "server_busy" && opts.busyReason !== undefined ? { busy_reason: opts.busyReason } : {}),
        ...(code === "upstream_unavailable" && opts.upstreamReason !== undefined
          ? { upstream_reason: opts.upstreamReason } : {}),
        ...(opts.backoff === undefined ? {} : { backoff: opts.backoff }),
      },
    },
  };
}

/**
 * Project a classified upstream failure into its HTTP envelope. Only a timeout has a
 * configured retry interval; an unavailable backend must not imply a precise wait time.
 */
export function projectUpstreamError(
  kind: UpstreamErrorKind,
  retryAfterSeconds: number,
  upstreamReason?: UpstreamReason,
): ErrorEnvelope {
  return makeError(kind, kind === "upstream_timeout" ? { retryAfterSeconds } : { upstreamReason });
}

/** Codes that prove the connection was never established, so the backend never saw the request. */
const CONNECT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ENOENT", "EACCES",
]);

/** Cause of a thrown fetch/body error already classified as `upstream_unavailable`. */
export function connectionFailureReason(err: unknown): UpstreamReason {
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && CONNECT_FAILURE_CODES.has(code) ? "connection_failed" : "connection_lost";
}

/**
 * Classify a thrown error from an upstream `fetch()` to the model backend into the matching
 * graceful-degradation error code, or null if it is NOT a recognised upstream connection /
 * timeout failure (caller then falls through to a generic 500 / internal_error).
 *
 *   • A timeout (the gateway's AbortSignal.timeout fired) surfaces as a DOMException with
 *     name "TimeoutError" (Node 18+) or "AbortError" (manual abort / older runtimes) →
 *     upstream_timeout. This ALSO covers a cold model-load that exceeds the call timeout.
 *   • A connection refusal / reset surfaces as a fetch TypeError, usually with cause.code of
 *     ECONNREFUSED / ECONNRESET / ECONNABORTED / EPIPE / UND_ERR_SOCKET / UND_ERR_CONNECT_TIMEOUT
 *     → upstream_unavailable. UND_ERR_CONNECT_TIMEOUT is a FAILED TCP connect (backend unreachable),
 *     NOT a slow response — it belongs here, NOT in the AbortSignal timeout bucket.
 *   • Undici response deadlines surface as a fetch TypeError with cause.code
 *     UND_ERR_HEADERS_TIMEOUT or UND_ERR_BODY_TIMEOUT → upstream_timeout.
 *     A bare fetch TypeError ("fetch failed") with no cause is still treated as a connection
 *     failure (it is what an unreachable backend produces).
 *
 * Deliberately conservative: anything that is not clearly an upstream connection/timeout failure
 * returns null so a genuine logic bug is not masked as a friendly 502/504 (it stays a 500 with
 * the detail logged server-side).
 */
export function classifyUpstreamError(err: unknown): UpstreamErrorKind | null {
  if (typeof err !== "object" || err === null) return null;

  const name = (err as { name?: unknown }).name;
  if (name === "TimeoutError" || name === "AbortError") return "upstream_timeout";

  // A fetch() network failure is a TypeError. Match it whether or not a cause code is present.
  if (err instanceof TypeError) {
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    const RESPONSE_TIMEOUT_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
    if (typeof code === "string" && RESPONSE_TIMEOUT_CODES.has(code)) {
      return "upstream_timeout";
    }
    const CONNECTION_CODES = new Set([
      "ECONNREFUSED",
      "ECONNRESET",
      "ECONNABORTED",
      "EPIPE",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ETIMEDOUT",
      "UND_ERR_SOCKET",
      // UND_ERR_CONNECT_TIMEOUT: the TCP connect attempt itself timed out — the backend is
      // unreachable (502 upstream_unavailable), NOT a slow response (504 upstream_timeout).
      // A failed connection establishment means we never sent a request at all.
      "UND_ERR_CONNECT_TIMEOUT",
      // A UNIX-socket backend (INFER-597 CPU eval sidecar) that is stopped or not reachable by
      // the gateway: its socket path is absent or not permitted. Nothing was sent.
      "ENOENT",
      "EACCES",
    ]);
    if (code === undefined || (typeof code === "string" && CONNECTION_CODES.has(code))) {
      return "upstream_unavailable";
    }
  }
  return null;
}

/**
 * Write an ErrorEnvelope to a ServerResponse, applying all envelope headers.
 *
 * INFER-804: Cloudflare replaces the body of an origin 502 or 504 with its own error page, so a
 * client on the public route never sees the error code. A request that came through Cloudflare
 * (`cf-ray`) gets 503 instead, whose body passes, with the real status in `X-Gille-Status`. A
 * forged header only changes the sender's own status. Logs and metrics keep the real status.
 */
export function sendError(
  res: {
    writeHead(status: number, headers?: Record<string, string>): unknown;
    end(payload?: string): unknown;
    req?: { headers: Record<string, string | string[] | undefined> };
  },
  env: ErrorEnvelope,
): void {
  // INFER-793: a keepalive already answered 200, so the error goes out as the stream's last event.
  const keepalive = sseKeepaliveFor(res);
  if (keepalive?.committed) {
    keepalive.failLate(env); // no-op when the stream already ended
    return;
  }
  keepalive?.stop();
  if ((env.status === 502 || env.status === 504) && res.req?.headers["cf-ray"] !== undefined) {
    res.writeHead(503, { ...env.headers, "X-Gille-Status": String(env.status), "Cache-Control": "no-store" });
  } else {
    res.writeHead(env.status, env.headers);
  }
  res.end(JSON.stringify(env.body));
}
