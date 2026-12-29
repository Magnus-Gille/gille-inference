import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import type { BoundedJsonBodyResult, LogCtx, PrincipalContext } from "./gateway.js";
import {
  matchRenderRoute,
  RenderJobError,
  RenderJobs,
  renderSubmitBodyLimit,
  type RenderJobsConfig,
} from "./render-jobs.js";

export interface RenderRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
  principal: PrincipalContext;
  cfg: RenderJobsConfig;
  lctx: LogCtx;
  readBoundedJsonBody: (req: IncomingMessage, maxBytes: number) => Promise<BoundedJsonBodyResult>;
  sendBoundedJsonBodyError: (
    failure: Extract<BoundedJsonBodyResult, { ok: false }>,
    res: ServerResponse,
    lctx: LogCtx,
  ) => void;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

let renderJobsInstance: { cfg: RenderJobsConfig; jobs: RenderJobs } | null = null;
let renderSubmitsInFlight = 0;
/** Per-key budget on the lane (requests per minute) and concurrent result downloads per key. */
const RENDER_RPM = 120;
const RENDER_RESULT_STREAMS_PER_KEY = 2;
const RENDER_BODY_DEADLINE_MS = 120_000;
const renderRequestTimes = new Map<string, number[]>();
const renderResultStreams = new Map<string, number>();
const RENDER_LOG_RESPONSES_PER_KEY = 4;
const RENDER_RESPONSE_IDLE_MS = 60_000;
const renderLogResponses = new Map<string, number>();

/** Counts an open response against a per-key cap until its socket closes. */
function holdRenderSlot(slots: Map<string, number>, key: string, cap: number, res: ServerResponse): boolean {
  const n = slots.get(key) ?? 0;
  if (n >= cap) return false;
  slots.set(key, n + 1);
  // A client that stops reading must not hold the slot, the buffer or the file forever.
  res.setTimeout(RENDER_RESPONSE_IDLE_MS, () => res.destroy());
  res.once("close", () => {
    const left = (slots.get(key) ?? 1) - 1;
    if (left > 0) slots.set(key, left);
    else slots.delete(key);
  });
  return true;
}

function renderRateOk(who: string, now = Date.now()): boolean {
  const recent = (renderRequestTimes.get(who) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= RENDER_RPM) {
    renderRequestTimes.set(who, recent);
    return false;
  }
  recent.push(now);
  renderRequestTimes.set(who, recent);
  return true;
}

function renderJobsFor(cfg: RenderJobsConfig): RenderJobs {
  if (renderJobsInstance === null || renderJobsInstance.cfg !== cfg) {
    renderJobsInstance = { cfg, jobs: new RenderJobs(cfg) };
  }
  return renderJobsInstance.jobs;
}

async function handleRenderRoute(deps: RenderRouteDeps): Promise<void> {
  const {
    req,
    res,
    method,
    path,
    principal,
    cfg,
    lctx,
    readBoundedJsonBody,
    sendBoundedJsonBodyError,
    sendJson,
  } = deps;
  lctx.admission = "n/a";
  const refuse = (
    status: number,
    errorClass:
      | "route_not_allowed"
      | "not_found"
      | "invalid_request_error"
      | "payload_too_large"
      | "rate_limited"
      | "service_unavailable"
      | "conflict",
    message: string,
  ): void => {
    lctx.status = status;
    // Expected answers of the lane (not ready yet, already ended, over a limit, lane off) are not
    // gateway failures: keep them out of readiness. Only a broken runner queue counts as an error.
    lctx.outcome = status === 403 ? "forbidden"
      : status === 429 ? "rate_limited"
      : status === 503 && errorClass === "service_unavailable" && message.startsWith("The render lane is not enabled") ? "bad_request"
      : status >= 500 ? "error"
      : "bad_request";
    lctx.errorClass = errorClass;
    res.setHeader("cache-control", "no-store");
    sendJson(res, status, { error: { type: errorClass, code: errorClass, message } });
  };
  const route = matchRenderRoute(method, path);
  lctx.route = route?.route ?? "/v1/render/*";
  if (principal.scope !== "render" && !principal.isAdmin) {
    refuse(403, "route_not_allowed", "Render jobs need a key with scope render.");
    return;
  }
  if (principal.oauthGrantId !== undefined || principal.isMonitor) {
    refuse(403, "route_not_allowed", "Render jobs need a key with scope render.");
    return;
  }
  if (route === null) {
    refuse(404, "not_found", "Unknown render route.");
    return;
  }
  if (!cfg.enabled) {
    refuse(503, "service_unavailable", "The render lane is not enabled on this gateway.");
    return;
  }
  const jobs = renderJobsFor(cfg);
  const who = { keyHash: principal.keyHash, isAdmin: principal.isAdmin };
  const budgetKey = principal.keyHash ?? `static:${principal.alias}`;
  if (!renderRateOk(budgetKey)) {
    res.setHeader("retry-after", "60");
    refuse(429, "rate_limited", `At most ${RENDER_RPM} render requests per minute per key.`);
    return;
  }
  try {
    if (route.id === undefined) {
      // Bound gateway memory: a submission holds its body several times over while it is parsed
      // and written (raw bytes, string, parsed patch, patch buffer), so only one at a time, with
      // a total deadline on the upload, and a full queue is refused before reading anything.
      if (renderSubmitsInFlight >= 1) {
        refuse(429, "rate_limited", "A render submission is already in progress; retry shortly.");
        return;
      }
      jobs.assertRoom();
      renderSubmitsInFlight++;
      const deadline = setTimeout(() => req.destroy(), RENDER_BODY_DEADLINE_MS);
      let body;
      try {
        body = await readBoundedJsonBody(req, renderSubmitBodyLimit(cfg));
      } finally {
        clearTimeout(deadline);
        renderSubmitsInFlight--;
      }
      if (!body.ok) {
        sendBoundedJsonBodyError(body, res, lctx);
        return;
      }
      // The upload may have taken a while: the exact credential must still be valid and render or
      // admin before anything is queued.
      const again = principal.revalidate?.();
      if (principal.revalidate !== undefined && (again === null || again === undefined
        || again.keyHash !== principal.keyHash || (again.scope !== "render" && again.scope !== "admin"))) {
        refuse(403, "route_not_allowed", "The key is no longer valid for render jobs.");
        return;
      }
      const out = jobs.submit(who, body.value);
      res.setHeader("cache-control", "no-store");
      sendJson(res, 202, out);
      lctx.status = 202;
      lctx.outcome = "ok";
      return;
    }
    if (route.action === undefined) {
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, jobs.status(who, route.id));
    } else if (route.action === "cancel") {
      res.setHeader("cache-control", "no-store");
      sendJson(res, 202, jobs.cancel(who, route.id));
      lctx.status = 202;
      lctx.outcome = "ok";
      return;
    } else if (route.action === "log") {
      const raw = new URL(req.url ?? "/", "http://x").searchParams.get("offset") ?? "0";
      if (!/^[0-9]{1,15}$/.test(raw)) {
        refuse(400, "invalid_request_error", "offset must be a non-negative integer.");
        return;
      }
      if (!holdRenderSlot(renderLogResponses, budgetKey, RENDER_LOG_RESPONSES_PER_KEY, res)) {
        refuse(429, "rate_limited", `At most ${RENDER_LOG_RESPONSES_PER_KEY} log reads at a time per key.`);
        return;
      }
      const chunk = jobs.log(who, route.id, Number(raw));
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "x-log-next-offset": String(chunk.next),
        "content-length": String(chunk.bytes.length),
      });
      res.end(chunk.bytes);
    } else {
      if (!holdRenderSlot(renderResultStreams, budgetKey, RENDER_RESULT_STREAMS_PER_KEY, res)) {
        refuse(429, "rate_limited", `At most ${RENDER_RESULT_STREAMS_PER_KEY} result downloads at a time per key.`);
        return;
      }
      const out = jobs.result(who, route.id);
      try {
        res.writeHead(200, {
          "content-type": "application/x-tar",
          "content-disposition": `attachment; filename="${route.id}.tar"`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "content-length": String(out.size),
        });
        // pipeline closes the file on every path, also when the client is already gone. Only a
        // completed transfer counts as success.
        const failed = await new Promise<boolean>((resolve) => pipeline(out.stream, res, (err) => resolve(Boolean(err))));
        lctx.status = failed ? 499 : 200;
        lctx.outcome = failed ? "client_closed" : "ok";
        if (failed) lctx.errorClass = "stream_aborted";
      } finally {
        out.stream.destroy();
      }
      return;
    }
    lctx.status = 200;
    lctx.outcome = "ok";
  } catch (err) {
    if (!(err instanceof RenderJobError)) throw err;
    const cls = ({
      400: "invalid_request_error",
      404: "not_found",
      409: "conflict",
      413: "payload_too_large",
      429: "rate_limited",
      503: "service_unavailable",
    } as const)[err.status];
    refuse(err.status, cls, err.message);
  }
}

/**
 * Handles the krutrok render-job lane (`/v1/render/jobs` and `/v1/render/*`) extracted from
 * `src/homeserver/gateway.ts` (INFER-712 stage 6).
 *
 * Returns `true` if a render route matched and was handled; `false` otherwise.
 */
export async function tryHandleRenderRoute(deps: RenderRouteDeps): Promise<boolean> {
  if (deps.path !== "/v1/render/jobs" && !deps.path.startsWith("/v1/render/")) {
    return false;
  }
  await handleRenderRoute(deps);
  return true;
}
