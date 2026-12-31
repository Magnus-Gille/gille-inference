import type { ServerResponse } from "node:http";
import type { ErrorEnvelope } from "./errors.js";

/**
 * SSE keepalive for long-lived streaming responses (INFER-793).
 *
 * Cloudflare returns HTTP 524 when a streaming response sends no byte for ~100 s
 * (queue wait, model load, prefill). This module keeps such a response alive with
 * SSE comment frames — but sends NOTHING until `afterMs` of silence, so errors that
 * arrive before then still get their real HTTP status via the normal error path.
 */

export interface SseKeepaliveOptions {
  /** Silence before the gateway gives up the HTTP status and opens the stream itself. */
  afterMs: number;
  /** Longest silence on an open stream. */
  intervalMs: number;
  /** Headers for the early 200. */
  headers: Record<string, string>;
}

/** An SSE comment frame: invisible to clients, but a byte on the wire. */
export const SSE_KEEPALIVE_COMMENT = ": keepalive\n\n";

/** A comment may only be injected where it cannot split an SSE event. */
const EVENT_BOUNDARY = /\n\r?\n$/;

const MIN_INTERVAL_MS = 10;
const DEFAULT_INTERVAL_MS = 15_000;
/** setTimeout fires at once above this. */
const MAX_TIMER_MS = 2_147_483_647;

export class SseKeepalive {
  private readonly res: ServerResponse;
  private readonly opts: SseKeepaliveOptions;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private committedFlag = false;
  private lateErrorStatusValue: number | null = null;
  /** 0 = the client has not seen a byte yet, so the first tick is always due. */
  private lastWriteMs = 0;
  private tail = "";
  private atBoundary = true;

  constructor(res: ServerResponse, opts: SseKeepaliveOptions) {
    this.res = res;
    this.opts = opts;
    this.intervalMs = opts.intervalMs > 0
      ? Math.min(MAX_TIMER_MS, Math.max(MIN_INTERVAL_MS, opts.intervalMs))
      : DEFAULT_INTERVAL_MS; // 0 means "off" for afterMs only, never "as often as possible"
    this.schedule(Math.min(MAX_TIMER_MS, opts.afterMs));
  }

  /** True once the TIMER wrote the 200 head. False when somebody else wrote the head. */
  get committed(): boolean {
    return this.committedFlag;
  }

  /** The status of the envelope delivered by failLate, else null. */
  get lateErrorStatus(): number | null {
    return this.lateErrorStatusValue;
  }

  /** Note a chunk forwarded to the client; track whether output ends at an SSE event boundary. */
  observe(chunk: Buffer | string): void {
    if (chunk.length === 0) return;
    this.lastWriteMs = Date.now();
    const text = typeof chunk === "string" ? chunk : chunk.toString("latin1");
    this.tail = (this.tail + text).slice(-4);
    this.atBoundary = EVENT_BOUNDARY.test(this.tail);
  }

  /** Clear the timer for good. Idempotent; failLate still works afterwards. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Deliver an error envelope as the stream's last event. Returns false (and does
   * nothing) unless the timer already committed the 200 head and the response is
   * still open — otherwise the caller keeps the real HTTP status.
   */
  failLate(env: ErrorEnvelope): boolean {
    if (!this.committedFlag || this.res.writableEnded) return false;
    this.stop();
    this.lateErrorStatusValue = env.status;

    const retryAfter = env.headers["Retry-After"];
    const retrySeconds = retryAfter === undefined ? NaN : Number(retryAfter);
    const error = {
      ...env.body.error,
      status: env.status,
      ...(Number.isFinite(retrySeconds) ? { retry_after_seconds: retrySeconds } : {}),
    };

    if (!this.res.destroyed) {
      const prefix = this.atBoundary ? "" : "\n\n";
      this.res.write(`${prefix}data: ${JSON.stringify({ error })}\n\n`);
      this.res.write("data: [DONE]\n\n");
    }
    this.res.end();
    return true;
  }

  private schedule(delayMs: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
    }, delayMs);
    this.timer.unref();
  }

  private tick(): void {
    if (this.stopped || this.res.destroyed || this.res.writableEnded) {
      this.stop();
      return;
    }

    if (!this.res.headersSent) {
      this.res.writeHead(200, this.opts.headers);
      this.committedFlag = true;
      this.res.write(SSE_KEEPALIVE_COMMENT);
      this.lastWriteMs = Date.now();
      this.schedule(this.intervalMs);
      return;
    }

    const silentMs = Date.now() - this.lastWriteMs;
    // A clock that jumped backwards counts as due, so it can never stretch the silence.
    const due = silentMs < 0 || silentMs >= this.intervalMs;
    if (due && this.atBoundary && !this.res.writableNeedDrain) {
      this.res.write(SSE_KEEPALIVE_COMMENT);
      this.lastWriteMs = Date.now();
    }
    this.schedule(due ? this.intervalMs : Math.max(MIN_INTERVAL_MS, this.intervalMs - silentMs));
  }
}

const registry = new WeakMap<object, SseKeepalive>();

/** Create a keepalive for `res` and register it for sendError's late-error hook. */
export function startSseKeepalive(res: ServerResponse, opts: SseKeepaliveOptions): SseKeepalive {
  const keepalive = new SseKeepalive(res, opts);
  registry.set(res, keepalive);
  return keepalive;
}

/** The keepalive registered for `res`, if any. */
export function sseKeepaliveFor(res: object): SseKeepalive | undefined {
  return registry.get(res);
}