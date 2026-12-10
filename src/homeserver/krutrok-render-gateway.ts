import { createHash } from "node:crypto";
import { once } from "node:events";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";

export const KRUTROK_RENDER_PRINCIPAL = "service:krutrok-render";
export const KRUTROK_RENDER_SOCKET = "/run/krutrok-render-api/render.sock";
const ROOT = "/v1/krutrok/render-jobs";
// The CPU runner accepts a 64 MiB patch and a 256 KiB spec. Leave room
// for the fixed prefix without ever buffering an upload at the gateway.
const MAX_UPLOAD = 65 * 1024 * 1024;
const MAX_JSON = 256 * 1024;
const MAX_LOG = 16 * 1024 * 1024;
const MAX_RESULT = 1024 * 1024 * 1024;
const MAX_CONNECTIONS = 8;
let connections = 0;
const JOB_PATH = /^\/v1\/krutrok\/render-jobs\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/(log|cancel|result))?$/;

interface RenderPrincipal {
  readonly logicalAlias: string;
  readonly tier: string;
  readonly scope: string;
  readonly keyHash: string | null;
  readonly oauthGrantId?: string;
}

export type RenderOperation = "submit" | "status" | "log" | "cancel" | "result";

export type RenderAdmission =
  | { kind: "outside" }
  | { kind: "unauthenticated" | "forbidden" }
  | { kind: "accepted"; operation: RenderOperation };

function renderOperation(method: string, rawUrl: string, path: string): RenderOperation | null {
  // Forbid path aliases, queries, percent encodings, and absolute-form URLs.
  if (rawUrl !== path) return null;
  if (path === ROOT) return method === "POST" ? "submit" : null;
  const job = JOB_PATH.exec(path);
  if (!job) return null;
  const action = job[2];
  if (method === "POST" && action === "cancel") return "cancel";
  if (method === "GET" && action !== "cancel") return action === "log" || action === "result" ? action : "status";
  return null;
}

export function admitRenderRequest(
  method: string,
  rawUrl: string,
  path: string,
  principal: RenderPrincipal | null,
): RenderAdmission {
  const isRenderPath = path === ROOT || path.startsWith(ROOT + "/");
  const isRenderPrincipal = principal?.logicalAlias === KRUTROK_RENDER_PRINCIPAL;
  if (!isRenderPath && !isRenderPrincipal) return { kind: "outside" };
  if (!principal) return { kind: "unauthenticated" };
  if (!isRenderPrincipal || principal.tier !== "owner" || principal.scope !== "agent"
    || principal.keyHash === null || principal.oauthGrantId !== undefined) {
    return { kind: "forbidden" };
  }
  const operation = renderOperation(method, rawUrl, path);
  return operation === null ? { kind: "forbidden" } : { kind: "accepted", operation };
}

function contentLength(value: string | string[] | undefined): number | null {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : null;
}

function exactBytes(expected: number, expectedDigest?: string): Transform {
  let total = 0;
  let lastByte: Buffer | undefined;
  const digest = expectedDigest === undefined ? undefined : createHash("sha256");
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > expected) {
        callback(new Error("render message exceeded its declared length"));
        return;
      }
      digest?.update(chunk);
      if (digest && total === expected) {
        // A Content-Length client cannot finish before we verify the digest.
        lastByte = Buffer.from(chunk.subarray(-1));
        callback(null, chunk.subarray(0, -1));
      } else {
        callback(null, chunk);
      }
    },
    flush(callback) {
      if (total !== expected) {
        callback(new Error("render message was truncated"));
      } else if (digest && digest.digest("base64") !== expectedDigest) {
        callback(new Error("render result digest did not match"));
      } else {
        if (lastByte) this.push(lastByte);
        callback();
      }
    },
  });
}

interface RenderOutcome {
  status: number;
  outcome: "ok" | "bad_request" | "payload_too_large" | "rate_limited" | "upstream_rejected"
    | "upstream_unavailable" | "upstream_timeout" | "client_disconnected" | "error";
  errorClass: string | null;
}

function sendRenderError(
  res: ServerResponse,
  status: number,
  code: string,
  outcome: Exclude<RenderOutcome["outcome"], "ok">,
): RenderOutcome {
  res.statusCode = status;
  res.removeHeader("Content-Length");
  res.removeHeader("Content-Disposition");
  res.removeHeader("Content-Digest");
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: { code } }));
  return { status, outcome, errorClass: code };
}

function resultMedia(operation: RenderOperation): { type: string; max: number } {
  if (operation === "result") return { type: "application/x-tar", max: MAX_RESULT };
  if (operation === "log") return { type: "text/plain", max: MAX_LOG };
  return { type: "application/json", max: MAX_JSON };
}

/** Relay one authenticated operation to the local render broker. The broker owns
 * the job registry, idempotency, job validation and filesystem access. */
export async function forwardRenderRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  operation: RenderOperation,
  socketPath: string,
): Promise<RenderOutcome> {
  if (renderOperation(req.method ?? "", req.url ?? "", path) !== operation) {
    return sendRenderError(res, 400, "invalid_render_route", "bad_request");
  }
  const length = contentLength(req.headers["content-length"]);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (operation === "submit" && length !== null && length > MAX_UPLOAD) {
    res.setHeader("Connection", "close");
    return sendRenderError(res, 413, "render_payload_too_large", "payload_too_large");
  }
  if (req.headers["transfer-encoding"] !== undefined || req.headers["content-encoding"] !== undefined
    || (operation === "submit"
      ? length === null || length === 0 || req.headers["content-type"] !== "application/octet-stream"
      : req.headers["content-length"] !== undefined && length !== 0)) {
    res.setHeader("Connection", "close");
    return sendRenderError(res, 400, "invalid_render_body", "bad_request");
  }

  if (connections >= MAX_CONNECTIONS) {
    res.setHeader("Connection", "close");
    return sendRenderError(res, 429, "render_connection_limit", "rate_limited");
  }
  connections++;
  const abort = new AbortController();
  const clientDisconnected = new Error("render client disconnected");
  const brokerTimedOut = new Error("render broker timed out");
  const onDisconnect = () => {
    if (!res.writableFinished) abort.abort(clientDisconnected);
  };
  req.once("aborted", onDisconnect);
  res.once("close", onDisconnect);
  const timeout = setTimeout(() => abort.abort(brokerTimedOut), operation === "result" ? 300_000 : 60_000);
  let brokerResponded = false;
  try {
    const headers: Record<string, string> = {};
    if (operation === "submit") {
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Length"] = String(length);
    }
    const broker = request({ socketPath, path, method: req.method ?? "GET", headers, agent: false, signal: abort.signal });
    const output = new Promise<IncomingMessage>((resolve, reject) => {
      broker.once("response", resolve);
      broker.once("error", reject);
    });
    const upload = operation === "submit" ? exactBytes(length ?? 0) : null;
    try {
      if (upload) {
        upload.once("error", (error) => broker.destroy(error));
        // Keep ownership of the external socket when the broker rejects early.
        req.pipe(upload).pipe(broker);
        broker.flushHeaders();
      } else {
        broker.end();
      }
      const upstream = await output;
      brokerResponded = true;
      const brokerStatus = upstream.statusCode ?? 503;
      const success = brokerStatus === 200 || (operation === "submit" && brokerStatus === 202);
      if (upload && !req.readableEnded) {
        res.setHeader("Connection", "close");
      }
      if (!success && [400, 404, 409, 413, 429, 503].includes(brokerStatus)) {
        return sendRenderError(res, brokerStatus, `render_broker_${brokerStatus}`, "upstream_rejected");
      }
      const media = resultMedia(operation);
      const size = contentLength(upstream.headers["content-length"]);
      const digestHeader = upstream.headers["content-digest"];
      const digest = operation === "result" && typeof digestHeader === "string"
        ? /^sha-256=:([A-Za-z0-9+/]{43}=):$/.exec(digestHeader)?.[1]
        : undefined;
      if (!success
        || (operation === "result" && (!digest || size === 0))
        || (upload && (!req.readableEnded || !broker.writableFinished))
        || size === null || size > media.max
        || upstream.headers["content-encoding"] !== undefined
        || upstream.headers["content-type"] !== media.type) {
        return sendRenderError(res, 502, "invalid_render_broker_response", "error");
      }
      res.statusCode = brokerStatus;
      res.setHeader("Content-Type", media.type);
      res.setHeader("Content-Length", String(size));
      if (digest) {
        res.setHeader("Content-Digest", `sha-256=:${digest}:`);
        res.setHeader("Content-Disposition", 'attachment; filename="result.tar"');
      }
      // Preserve the ability to send a JSON error if the stream fails before headers go out.
      await pipeline(upstream, exactBytes(size, digest), async (source, { signal } = { signal: abort.signal }) => {
        for await (const chunk of source) {
          if (!res.write(chunk)) await once(res, "drain", { signal });
        }
        res.end();
        await finished(res, { cleanup: true, signal });
      }, { signal: abort.signal });
      return { status: brokerStatus, outcome: "ok", errorClass: null };
    } finally {
      if (upload) {
        req.unpipe(upload);
        upload.destroy();
      }
      broker.destroy();
    }
  } catch {
    const disconnected = abort.signal.reason === clientDisconnected;
    const timedOut = abort.signal.reason === brokerTimedOut;
    const outcome = disconnected ? "client_disconnected" : timedOut ? "upstream_timeout"
      : brokerResponded ? "error" : "upstream_unavailable";
    const code = disconnected ? "render_client_disconnected" : timedOut ? "render_broker_timeout"
      : brokerResponded ? "invalid_render_broker_response" : "render_broker_unavailable";
    const status = disconnected ? 499 : timedOut ? 504 : brokerResponded ? 502 : 503;
    if (res.headersSent || res.destroyed || disconnected) {
      if (!res.destroyed) res.destroy();
      return { status: res.headersSent ? res.statusCode : status, outcome, errorClass: code };
    }
    if (operation === "submit" && !req.readableEnded) res.setHeader("Connection", "close");
    return sendRenderError(res, status, code, outcome);
  } finally {
    connections--;
    clearTimeout(timeout);
    req.removeListener("aborted", onDisconnect);
    res.removeListener("close", onDisconnect);
  }
}
