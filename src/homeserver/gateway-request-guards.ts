import type { IncomingMessage, ServerResponse } from "node:http";
import { CONTENT_CAPTURE_HEADER, CONTENT_CAPTURE_SUPPRESSED, parseContentCaptureHeader, type ContentCapture } from "./content-capture.js";
import { makeError, sendError } from "./errors.js";
import { maintenanceRouteAllowed } from "./gateway-admin-handlers.js";
import type { PrincipalContext } from "./gateway-principal.js";
import type { LogCtx } from "./gateway-telemetry.js";
import { matchRenderRoute } from "./render-jobs.js";
import { ROSTER_PROPOSAL_PRINCIPAL } from "./roster-proposal.js";
import { isKeyedExposureFingerprintAvailable } from "./task-exposure.js";

/** Closed route allow-list for scope `ask` (INFER-450). Keys are `${METHOD} ${pathname}`. */
const ASK_SCOPE_ROUTES: ReadonlySet<string> = new Set([
  "POST /mcp",
  "GET /portal/me",
  "GET /portal/capture-policy",
  "GET /v1/models",
  "GET /healthz",
]);

export function enforcePrincipalRouteScope(principal: PrincipalContext | null, method: string, path: string, res: ServerResponse, lctx: LogCtx): boolean {
  if (principal?.isMonitor) {
    const monitorOk =
      method === "GET" &&
      (path === "/ledger" || path.startsWith("/ledger/") || path === "/healthz" || path === "/metrics" || path === "/models" || path === "/models/residency" || path === "/ops/summary" || path === "/ops/queue");
    if (!monitorOk) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "This is a read-only monitor key (allowed: GET /healthz, /ledger, /metrics, /models, /models/residency, /ops/summary and /ops/queue).",
        })
      );
      return true;
    }
  }

  // INFER-450: the `ask` scope is a CLOSED route allow-list, enforced before any other dispatch
  // (public, inference, admin, residency, delegate, code_loop). It carries MCP `ask` (tool-level
  // gating lives in mcp.ts) plus the read-only preflight GETs the m5 client doctor uses.
  // Anything not listed — including ordinary /v1 inference — is refused here, never per-route.
  if (principal?.scope === "ask" && !ASK_SCOPE_ROUTES.has(`${method} ${path}`)) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    sendError(
      res,
      makeError("route_not_allowed", {
        param: null,
        message: "This is an ask-only key (allowed: POST /mcp, GET /portal/me, GET /portal/capture-policy, GET /v1/models and GET /healthz).",
      })
    );
    return true;
  }

  // INFER-562: the `render` scope is a CLOSED route allow-list too: the render-job lane and
  // GET /healthz, nothing else (no inference, MCP, portal or admin route).
  if (principal?.scope === "render" && matchRenderRoute(method, path) === null && !(method === "GET" && path === "/healthz")) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    sendError(
      res,
      makeError("route_not_allowed", {
        param: null,
        message: "This is a render-only key (allowed: POST /v1/render/jobs, GET /v1/render/jobs/{id}[/log|/result], POST /v1/render/jobs/{id}/cancel and GET /healthz).",
      })
    );
    return true;
  }

  // INFER-706: the `tts` scope is a CLOSED route allow-list: speech and GET /healthz, nothing else.
  if (principal?.scope === "tts" && !(method === "POST" && path === "/v1/audio/speech") && !(method === "GET" && path === "/healthz")) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    sendError(
      res,
      makeError("route_not_allowed", {
        param: null,
        message: "This is a speech-only key (allowed: POST /v1/audio/speech and GET /healthz).",
      })
    );
    return true;
  }

  // INFER-341: the `maintenance` scope is a CLOSED route allow-list: what the operator runners
  // call during an exclusive window. It may revoke itself and no other key, and can never mint.
  if (principal?.scope === "maintenance" && !maintenanceRouteAllowed(method, path, principal.alias)) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    sendError(
      res,
      makeError("route_not_allowed", {
        param: null,
        message: "This is a maintenance-only key (allowed: GET and POST /admin/maintenance/window, GET /admin/models/grant-only, DELETE /admin/keys/{its own alias} and GET /healthz).",
      })
    );
    return true;
  }

  // INFER-518: an OAuth access token is audience-bound to the MCP resource. It is refused on
  // every other route, including the public portal routes, before any further dispatch.
  if (principal?.oauthGrantId !== undefined && !(method === "POST" && path === "/mcp")) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    sendError(
      res,
      makeError("route_not_allowed", {
        param: null,
        message: "This OAuth access token is valid only for POST /mcp.",
      })
    );
    return true;
  }

  // The Hugin roster credential is a route-scoped service principal, not a
  // general owner/admin key. Enforce its closed allowlist before public,
  // inference, or generic admin dispatch so tier=owner cannot widen it.
  if (principal?.logicalAlias === ROSTER_PROPOSAL_PRINCIPAL) {
    const rosterPost = method === "POST" && path === "/v1/roster-proposals";
    const rosterOwnGet =
      method === "GET"
      && /^\/v1\/roster-proposals\/[^/]+$/.test(path);
    if (!rosterPost && !rosterOwnGet) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "The Hugin roster service principal is limited to proposal submit and own-read.",
        }),
      );
      return true;
    }
  }
  return false;
}

export function enforceContentCapturePolicy(req: IncomingMessage, res: ServerResponse, method: string, path: string, lctx: LogCtx): ContentCapture | null {
  // #487: per-call "do not log content" opt-out. Validate before any route work so an invalid
  // value is never treated as the default, honour it only where every content sink implements
  // suppression, and refuse it on any other request that may carry content. Content-free reads
  // are unaffected. Neither the bad value nor any body is echoed.
  const captureHeader = parseContentCaptureHeader(req.headers[CONTENT_CAPTURE_HEADER]);
  if (!captureHeader.ok) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { param: CONTENT_CAPTURE_HEADER, message: captureHeader.message }));
    return null;
  }
  const requestContentCapture: ContentCapture = captureHeader.capture;
  if (requestContentCapture === "suppressed") {
    const honoured = method === "POST" && (path === "/v1/chat/completions" || path === "/mcp");
    const contentFreeRead = method === "GET" || method === "HEAD" || method === "OPTIONS";
    if (honoured && !isKeyedExposureFingerprintAvailable()) {
      // Fail closed: without the keyed exposure fingerprint the call could only be recorded with
      // an unkeyed (brute-forceable) digest of its prompt.
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", {
        param: CONTENT_CAPTURE_HEADER,
        message:
          "X-Content-Capture: none is not available on this gateway (exposure fingerprint key not provisioned); " +
          "the request was not processed.",
      }));
      return null;
    }
    if (!honoured && !contentFreeRead) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", {
        param: CONTENT_CAPTURE_HEADER,
        message:
          "X-Content-Capture: none is not supported on this route; the request was not processed. " +
          "Use POST /v1/chat/completions or the MCP ask/code_loop_start tools.",
      }));
      return null;
    }
    if (honoured) res.setHeader(CONTENT_CAPTURE_HEADER, CONTENT_CAPTURE_SUPPRESSED);
  }
  return requestContentCapture;
}
