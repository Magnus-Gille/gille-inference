/**
 * Pure HTTP transport / IP / body-reading utilities extracted from gateway.ts (INFER-712 stage 12).
 *
 * This module MUST stay free of runtime imports from gateway.ts (and anything that imports it) so
 * the dependency graph stays acyclic. Only node built-ins and leaf modules (errors, telemetry
 * types) are allowed here.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { makeError, sendError } from "./errors.js";
import type { LogCtx } from "./gateway-telemetry.js";

/** What a metered handler answers on: a real response, or the captured one of an async job. */
export interface JsonSink {
  readonly statusCode: number;
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(payload?: string): unknown;
}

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

export function sendJson(res: JsonSink, status: number, body: unknown, headers?: Record<string, string>): void {
  const serialized = serializeJsonResponse(body);
  res.writeHead(serialized.status === 200 ? status : serialized.status, {
    "content-type": "application/json",
    ...(serialized.status === 200 && headers ? headers : {}),
  });
  res.end(serialized.payload);
}

export function hasJsonContentType(req: IncomingMessage): boolean {
  const header = req.headers["content-type"];
  const value = Array.isArray(header) ? (header[0] ?? "") : (header ?? "");
  return /^application\/json(?:\s*(?:;|$))/i.test(value);
}

export function sendJs(res: ServerResponse, status: number, js: string): void {
  res.writeHead(status, {
    "content-type": "text/javascript; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(js);
}

export function sendHtml(res: ServerResponse, status: number, html: string): void {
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
export class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

export type BoundedJsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "too_large" | "read_error" | "invalid_json" };

export async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<BoundedJsonBodyResult> {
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

export function sendBoundedJsonBodyError(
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
export async function readBuffer(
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