import {
  classifyWorkloadSurface,
  M5_COMPUTE_ROUTES,
} from "./compute-request-filter.js";
import { tryHandleAdminRoute } from "./gateway-admin-routes.js";
import {
  BodyTooLargeError,
  clientIp,
  hasJsonContentType,
  readBody,
  readBoundedJsonBody,
  readBuffer,
  sendBoundedJsonBodyError,
  sendHtml,
  sendJs,
  sendJson,
} from "./gateway-http-utils.js";
export { serializeJsonResponse, isTrustedProxy, clientIp, readBody } from "./gateway-http-utils.js";
export type { JsonSink, BoundedJsonBodyResult } from "./gateway-http-utils.js";
import { sseKeepaliveFor } from "./sse-keepalive.js";
import { tryHandleChatRoute } from "./gateway-chat-routes.js";
import { readHostModels, readModelResidency } from "./gateway-residency.js";
import {
  dropEnergy,
  emitRequestTelemetry,
  emptyLogCtx,
  finishEmissions,
  hasEnergyHandle,
  normalizeLoggedRoute,
  settleEnergy,
  startEnergy,
} from "./gateway-telemetry.js";
export type { LogCtx } from "./gateway-telemetry.js";
import {
  type AdminHandlerDeps,
  adminAsyncJobs,
  adminTrustedModel,
  gatewayQueueState,
  handleAdminDownload,
  handleAdminLoad,
  handleAdminUnload,
  handleEmbeddingKeyGrant,
  handleExistingChatKeyGrant,
  handleKeysMint,
  handleSystemOneKeyGrant,
} from "./gateway-admin-handlers.js";
import { tryHandleDiscoveryRoute } from "./gateway-discovery-routes.js";
import {
  gatewayModelStartAdmission,
  sendModelStartRefusal,
} from "./gateway-delegate-handlers.js";
import { tryHandleDelegateRoute } from "./gateway-delegate-routes.js";
import { tryHandleGovernanceRoute } from "./gateway-governance-routes.js";
import { tryHandleImageRoute } from "./gateway-image-routes.js";
import { tryHandleLedgerFeedbackRoute } from "./gateway-ledger-routes.js";
import { tryHandleOpsRoute } from "./gateway-ops-routes.js";
import { tryHandlePublicPortalRoute } from "./gateway-portal-routes.js";
import { tryHandleRenderRoute } from "./gateway-render-routes.js";
import { tryHandleUtilityInferenceRoute } from "./gateway-utility-routes.js";
import {
  embeddingGranted,
  embeddingSidecarInputModalities,
  embeddingSidecarReady,
  handleEmbeddingProxy,
  handleSystemOneProxy,
  modelVisibleInDiscovery,
  portalEmbeddingMediaReady,
  systemOneGranted,
  type UtilityHandlerDeps,
} from "./gateway-utility-handlers.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type HomeserverConfig } from "./config.js";
import { getRunningSnapshot } from "./model-admin.js";
export { parseResponseFormat } from "./response-format.js";
import {
  projectLedgerRowForRead,
  reviewerUsefulnessConflictApiShape,
  reviewerUsefulnessConflictMessage,
  reviewerUsefulnessConflictResponse,
  reviewerUsefulnessPrincipal,
  reviewerUsefulnessRouteDeniedMessage,
  reviewerUsefulnessWriteResponse,
} from "./gateway-ledger-helpers.js";
import { hsMjs, portalHtml, sendPinnedHtml } from "./gateway-static-pages.js";
import { recordKeyUse } from "./keystore.js";
import { checkRateWindow } from "./quota.js";
import {
  extractOwnerClientLabel,
  resolvePrincipal,
} from "./gateway-principal.js";
export type { PrincipalContext } from "./gateway-principal.js";
export { extractOwnerClientLabel } from "./gateway-principal.js";
import { AdmissionController } from "./admission.js";
import { gpuLeaseHealth } from "./gpu-lease.js";
import { ExclusiveMaintenanceWindow } from "./maintenance-window.js";
import { makeError, sendError } from "./errors.js";
import { type HostMemoryAdmissionDeps } from "./host-memory-admission.js";
import { handleMcpPost, isAdoptionEvidenceToolCall, type AskJobStoreHandle } from "./mcp.js";
import { probeCodeLoopTransport } from "./code-loop-transport.js";
import { recordRateLimited, renderMetrics } from "./metrics.js";
import { handleOAuthRequest, OAUTH_PUBLIC_PATHS, protectedResourceMetadataUrl } from "./oauth.js";
import { probeOrin } from "./nodes.js";
import {
  PIANISSIMO_MODEL,
  tryHandleAudioRoute,
  WHISPER_MODEL,
} from "./gateway-audio-routes.js";

import { type LearningTaskCapabilityEpoch } from "./learning-task-contract.js";
import { DelegateJobQueue } from "./delegate-jobs.js";
import { type RosterAdmissionDependencies } from "./roster-proposal.js";
import {
  beginGatewayTrace,
  recordReadinessObservation,
  setTraceDefaults,
  type GatewayTraceHandle,
} from "./tracing.js";
import {
  keyInflight,
  embeddingInFlight,
  incInflight,
  decInflight,
  MCP_KEY_INFLIGHT,
  settlePostAdmissionUsage,
  admitAndMeterLogged,
  sendCreditsExhausted,
  sendQuotaRefusal,
  sendAdmissionBusy,
  runAdmitted,
} from "./gateway-admission-spine.js";
export type { MeteredResult } from "./gateway-admission-spine.js";
import {
  decodePathSegmentOrSend,
  estimateTokens,
  evalLaneController,
  gatewayReadinessOutcome,
  gatewayTraceTaskType,
  handleApiKeyUsage,
  parseChatBody,
  parseClientFeatures,
  readEvalAttestation,
  traceErrorClassForOutcome,
} from "./gateway-request-helpers.js";
import { enforceContentCapturePolicy, enforcePrincipalRouteScope } from "./gateway-request-guards.js";
import { startGatewayServer, type GatewayComposition, type GatewayHandle } from "./gateway-lifecycle.js";
export type { GatewayHandle, GatewayComposition, GatewayRegistryInitializers } from "./gateway-lifecycle.js";
export { initializeGatewayRegistries } from "./gateway-lifecycle.js";
export type { ParsedChatBody } from "./gateway-request-helpers.js";

/**
 * Authenticated LAN gateway — the "endpoint with suitable auth" that sits in front of
 * LM Studio. LM Studio's own server ignores its API key, so this gateway is what makes
 * the box safe to plug into the router:
 *
 *   • per-key bearer-token auth (keystore) with a legacy static-key fallback
 *   • two-lane admission control (owner preempts guest under GPU contention)
 *   • per-key RPM / TPM / daily-token quotas
 *   • a uniform OpenAI-shaped error envelope on every auth / inference failure
 *   • OpenAI-compatible /v1/chat/completions proxy + /delegate orchestrated path
 *   • /admin/models/* + /admin/keys* (mint / list / revoke)
 *   • /ledger, /healthz, /models, /models/residency (read-only)
 *
 * Safety default: it refuses to bind a non-loopback host with no API keys configured —
 * you cannot accidentally expose an unauthenticated endpoint to the LAN.
 */

// ─── Route handlers ──────────────────────────────────────────────────────────────────


// L1 (Codex LOW): the stale exported canonicalizeModel() helper was removed. It pre-dated the
// trusted-catalogue contract and contradicted it (it collapsed ALL empty-allow-list keys to "none",
// whereas canonicalizeModelTrusted() validates them against the resident catalogue → real id). No
// HTTP path imported it; every record site now uses canonicalizeModelTrusted() (catalogue.ts).


const utilityHandlerDeps: UtilityHandlerDeps = {
  sendJson,
  finishEmissions,
  readEvalAttestation,
};


const adminHandlerDeps: AdminHandlerDeps = {
  readBody,
  isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
  sendJson,
  sendModelStartRefusal,
  extractOwnerClientLabel,
  getKeyInflight: (alias) => keyInflight.get(alias) ?? 0,
  incInflight,
  decInflight,
};

export function startGateway(composition: GatewayComposition = {}): Promise<GatewayHandle> {
  return startGatewayServer(handleRequest, composition);
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  learningTaskCapabilityEpoch: LearningTaskCapabilityEpoch,
  rosterAdmissionDependencies?: RosterAdmissionDependencies,
  maintenanceWindow?: ExclusiveMaintenanceWindow,
  hostMemoryDeps: HostMemoryAdmissionDeps = { getRunning: getRunningSnapshot },
  codeLoopTransportProbe: () => Promise<boolean> = probeCodeLoopTransport,
  askJobStore?: AskJobStoreHandle,
  delegateJobs?: DelegateJobQueue,
): Promise<void> {
  const startMs = Date.now();
  // Create lctx and logThis BEFORE any parsing — so a URL-parse failure is still logged.
  const lctx = emptyLogCtx(req.method ?? "GET");
  // Default: log every request. Healthz is gated by cfg.accessLogHealthz (default off).
  let logThis = true;
  // An accepted OR refused authenticated adoption report deliberately leaves no per-request
  // correlation trail. Its only durable signal is the content-blind, day-level aggregate row on
  // acceptance; rejected reports leave no adoption evidence. Other MCP tools retain normal logs.
  let suppressRequestTelemetry = false;
  // Rotation proof must come from the protected surface only. Public routes resolve principals
  // early for logging and monitor fencing, but they never cross the canonical 401 gate below.
  let authenticatedRouteReached = false;
  let traceHandle: GatewayTraceHandle | null = null;
  let traceOutcomeOverride: string | null = null;
  let traceErrorClassOverride: string | null = null;

  // Single finally block — the ONLY emit site for gateway_request events.
  try {
    // URL parsing uses a safe base; a malformed Host header won't prevent logging.
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const path = parsedUrl.pathname;
    const method = lctx.method;
    lctx.route = normalizeLoggedRoute(method, path);

    // Resolve the caller's principal once, up front, so the read-only MONITOR scope is enforced
    // before ANY route dispatch — including the public /portal*, /portal/feedback and /hs routes
    // below. principal may be null (no/invalid token): public routes tolerate that; protected
    // routes reject at the canonical 401 gate further down.
    const principal = resolvePrincipal(req, cfg);
    if (principal) {
      lctx.principal = principal.alias;
      lctx.tier = principal.tier;
      // keyHash is stored only in the owner-queryable request_log (never in the access log / metrics).
      lctx.keyHash = principal.keyHash;
    }
    if (enforcePrincipalRouteScope(principal, method, path, res, lctx)) return;

    const requestContentCapture = enforceContentCapturePolicy(req, res, method, path, lctx);
    if (requestContentCapture === null) return;

    // Health is unauthenticated (for router/uptime checks) — minimal liveness only.
    // Gate healthz logging behind the config toggle (default: off, to avoid noise).
    if (path === "/healthz" && method === "GET") {
      const orin = await probeOrin(cfg);
      // This is a transport observation, not an inference or cage-isolation probe.
      // Legacy file binds can remain visible after user@UID restarts, so test a
      // real listener. Keep overall liveness independent: ordinary inference can work
      // while code_loop is unavailable.
      const codeLoopTransport = cfg.codeLoop === "on"
        ? await codeLoopTransportProbe().then((ready) => ready ? "available" : "unavailable", () => "unavailable")
        : "disabled";
      sendJson(res, 200, { ok: true, nodes: [{ id: "m5", ok: true }, orin], codeLoopTransport, gpuLease: gpuLeaseHealth(cfg.gpuLeaseDir) });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      logThis = cfg.accessLogHealthz === "on";
      return;
    }

    // MCP transport is POST-only (Streamable HTTP, JSON-RPC). A GET is rejected with 405
    // before auth — it carries no JSON-RPC message to process and needs no credential to
    // refuse. (POST /mcp is authenticated below, alongside the other bearer routes.)
    if (path === "/mcp" && method === "GET") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ error: { message: "Use POST for the MCP endpoint.", type: "invalid_request_error", code: "method_not_allowed", param: null } }));
      lctx.status = 405;
      lctx.outcome = "method_not_allowed";
      lctx.admission = "n/a";
      return;
    }

    // ─── Self-service portal (UNauthenticated surface) ───
    // GET / and GET /portal serve the static page. POST /portal/redeem trades an invite code
    // for a fresh key — the code IS the credential, so no bearer token is required here.
    //
    // Per-IP in-app throttle (Fix #2 / HIGH-1): defence-in-depth behind any upstream WAF so the
    // public surface cannot be hammered (invite brute-force / page flooding) even if the WAF is
    // misconfigured or absent. Returns the uniform rate_limit_exceeded envelope with Retry-After.
    const throttlePublic = (): boolean => {
      const rl = checkRateWindow(`ip:${clientIp(req, cfg.trustedProxies)}`, cfg.redeemRpm, cfg.publicWindowMs);
      if (rl.ok) return true;
      lctx.status = 429;
      lctx.outcome = "rate_limited";
      lctx.errorClass = "rate_limit_exceeded";
      lctx.retryAfterS = rl.retryAfterSeconds;
      lctx.admission = "n/a";
      recordRateLimited("redeem");
      sendError(
        res,
        makeError("rate_limit_exceeded", {
          retryAfterSeconds: rl.retryAfterSeconds,
          message: `Too many requests from your IP. Retry after ${rl.retryAfterSeconds}s.`,
        })
      );
      return false;
    };

    // ─── OAuth 2.1 for remote MCP clients (INFER-518; UNauthenticated surface) ───
    // Metadata, dynamic registration, consent and token routes. Grants are bound to an
    // operator-minted ask/inference key via a one-time consent code; see oauth.ts.
    if (OAUTH_PUBLIC_PATHS.has(path)) {
      lctx.route = path;
      lctx.admission = "n/a";
      if (cfg.oauth.enabled === "on" && cfg.oauth.rpm > 0) {
        const rl = checkRateWindow(`oauth-ip:${clientIp(req, cfg.trustedProxies)}`, cfg.oauth.rpm, cfg.publicWindowMs);
        if (!rl.ok) {
          lctx.status = 429;
          lctx.outcome = "rate_limited";
          lctx.errorClass = "rate_limit_exceeded";
          lctx.retryAfterS = rl.retryAfterSeconds;
          sendError(res, makeError("rate_limit_exceeded", {
            retryAfterSeconds: rl.retryAfterSeconds,
            message: `Too many requests from your IP. Retry after ${rl.retryAfterSeconds}s.`,
          }));
          return;
        }
      }
      const outcome = await handleOAuthRequest(req, res, path, method, parsedUrl, cfg.oauth);
      if (outcome) {
        lctx.status = outcome.status;
        lctx.outcome = outcome.outcome;
        lctx.errorClass = outcome.errorClass;
        return;
      }
    }

    if (
      await tryHandlePublicPortalRoute({
        req,
        res,
        path,
        method,
        cfg,
        principal,
        lctx,
        throttlePublic,
        sendJson,
        sendHtml,
        sendJs,
        sendPinnedHtml,
        portalHtml,
        portalEmbeddingMediaReady,
        hsMjs,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        clientIp,
      })
    ) {
      return;
    }

    // All authenticated routes go through the main handler body below. `principal` was resolved
    // up front; reject here when a protected route is reached with no/invalid credentials.
    if (!principal) {
      lctx.status = 401;
      lctx.outcome = "auth_failed";
      lctx.errorClass = "invalid_api_key";
      // INFER-518 / RFC 9728: tell MCP clients where to discover the authorization server.
      if (path === "/mcp" && cfg.oauth.enabled === "on") {
        res.setHeader(
          "www-authenticate",
          `Bearer resource_metadata="${protectedResourceMetadataUrl(cfg.oauth)}"`
        );
      }
      sendError(res, makeError("invalid_api_key"));
      return;
    }
    authenticatedRouteReached = true;

    lctx.principal = principal.alias;
    lctx.tier = principal.tier;
    // keyHash is stored only in the owner-queryable request_log (never in the access log / metrics).
    lctx.keyHash = principal.keyHash;
    const ownerClientLabel = extractOwnerClientLabel(req.headers, principal.tier);
    if (ownerClientLabel !== null) lctx.client = ownerClientLabel;
    if ((M5_COMPUTE_ROUTES as readonly string[]).includes(path)) {
      const rawUa = req.headers["user-agent"];
      const uaVal = Array.isArray(rawUa) ? rawUa[0] : rawUa;
      lctx.workloadSurface = classifyWorkloadSurface({
        route: path,
        clientLabel: ownerClientLabel,
        userAgent: typeof uaVal === "string" ? uaVal : null,
        principalAlias: principal.alias,
        tier: principal.tier,
      });
    }
    traceHandle = beginGatewayTrace(req.headers, cfg.tracing, {
      taskType: gatewayTraceTaskType(path),
      lane: "default",
      retryOrdinal: 0,
    });
    if (traceHandle.responseTraceparent) res.setHeader("traceparent", traceHandle.responseTraceparent);
    if (traceHandle.responseTracestate) res.setHeader("tracestate", traceHandle.responseTracestate);

    await traceHandle.run(async () => {

    // INFER-562: the krutrok render-job lane (see render-jobs.ts). Only `render` keys and admin keys;
    // every other scope is refused here. Content-blind: nothing from the spec, patch, log or
    // result enters any log.
    if (
      await tryHandleRenderRoute({
        req,
        res,
        method,
        path,
        principal,
        cfg: cfg.renderJobs,
        lctx,
        readBoundedJsonBody,
        sendBoundedJsonBodyError,
        sendJson,
      })
    ) {
      return;
    }

    const requireAdmin = (): boolean => {
      if (!principal.isAdmin) {
        lctx.status = 403;
        lctx.outcome = "forbidden";
        // This is a ROUTE-permission failure (the key may not use this admin endpoint), NOT a
        // model-allow-list violation. Labelling it `model_not_allowed` mislabelled the metrics +
        // request_log (an internal service polling /ledger with a non-admin key surfaced as
        // hundreds of phantom model-allow-list rejections). `route_not_allowed` is the honest class.
        lctx.errorClass = "route_not_allowed";
        sendError(
          res,
          makeError("route_not_allowed", {
            param: null,
            message: "This endpoint requires an owner/admin key.",
          })
        );
        return false;
      }
      return true;
    };

    // Routes a `maintenance` key may also use; its closed allow-list has already been enforced.
    const requireMaintenance = (): boolean => principal.scope === "maintenance" || requireAdmin();

    // Extracted governance, capability-preflight, exposure, experiment-import, and routing-table routes (INFER-712 stage 3).
    if (
      await tryHandleGovernanceRoute({
        req,
        res,
        cfg,
        path,
        method,
        parsedUrl,
        principal,
        lctx,
        learningTaskCapabilityEpoch,
        rosterAdmissionDependencies,
        readBody,
        readBoundedJsonBody,
        sendBoundedJsonBodyError,
        sendJson,
        decodePathSegmentOrSend,
        reviewerUsefulnessPrincipal,
        requireAdmin,
      })
    ) {
      return;
    }

    // ─── MCP transport (Streamable HTTP, JSON-RPC) ───
    // Authenticated above (principal resolved). The `ask` tool runs completions through the
    // SAME metered path (credit reserve → quota → admission → reconcile) and the SAME model
    // allow-list as /v1/chat/completions, via the shared runChatCompletion helper.
    if (path === "/mcp" && method === "POST") {
      const raw = await readBody(req);
      suppressRequestTelemetry =
        isAdoptionEvidenceToolCall(raw) &&
        principal.tier === "owner" &&
        principal.keyHash !== null &&
        (principal.scope === "agent" || principal.scope === "admin");
      if (suppressRequestTelemetry) logThis = false;
      const mcpResult = await handleMcpPost(raw, res, {
        principal,
        cfg,
        controller,
        gatewayRequestId: `opaque:${lctx.requestId}`,
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
        client: ownerClientLabel,
        learningTaskCapabilityEpoch,
        hostMemoryAdmission: hostMemoryDeps,
        ...(askJobStore === undefined ? {} : { askJobs: askJobStore }),
        clientFeatures: parseClientFeatures(req.headers["x-m5-client-features"]),
        ...(requestContentCapture === "suppressed" ? { contentCapture: requestContentCapture } : {}),
        inflight: MCP_KEY_INFLIGHT,
      });
      traceOutcomeOverride = mcpResult.trace?.traceOutcome ?? null;
      traceErrorClassOverride = mcpResult.trace?.traceErrorClass ?? null;
      lctx.status = res.statusCode > 0 ? res.statusCode : 200;
      lctx.outcome = lctx.status < 400 ? "ok" : "error";
      lctx.admission = "n/a";
      return;
    }

    // ─── Inference surface (through the spine) ───
    if (
      await tryHandleUtilityInferenceRoute({
        req,
        res,
        cfg,
        path,
        method,
        principal,
        lctx,
        controller,
        hostMemoryDeps,
        embeddingInFlight,
        mcpKeyInflight: MCP_KEY_INFLIGHT,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        decodePathSegmentOrSend,
        systemOneGranted,
        embeddingGranted,
        evalLaneController,
        extractOwnerClientLabel,
        admitAndMeterLogged,
        handleSystemOneProxy: (parsed, r, c, lc, hmd) =>
          handleSystemOneProxy(parsed, r, c, lc, hmd, utilityHandlerDeps),
        handleEmbeddingProxy: (parsed, r, c, lc) =>
          handleEmbeddingProxy(parsed, r, c, lc, utilityHandlerDeps),
      })
    ) {
      return;
    }
    if (
      await tryHandleChatRoute({
        req,
        res,
        cfg,
        controller,
        path,
        method,
        principal,
        lctx,
        hostMemoryDeps,
        requestContentCapture,
        readBody,
        parseChatBody,
        extractOwnerClientLabel,
        admitAndMeterLogged,
        onTraceOverrides: (outcome, errorClass) => {
          traceOutcomeOverride = outcome;
          traceErrorClassOverride = errorClass;
        },
        sendJson,
        traceErrorClassForOutcome,
        hasEnergyHandle,
        finishEmissions,
      })
    ) {
      return;
    }
    // ─── Audio routes (STT transcriptions + TTS speech). ──────────────────────────────────
    if (
      await tryHandleAudioRoute({
        req,
        res,
        cfg,
        controller,
        path,
        method,
        principal,
        lctx,
        readBuffer,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        readBoundedJsonBody,
        sendBoundedJsonBodyError,
        sendJson,
        extractOwnerClientLabel,
        keyInflight: (alias) => keyInflight.get(alias) ?? 0,
        incInflight,
        startEnergy,
        settlePostAdmissionUsage,
        admitAndMeterLogged,
      })
    ) {
      return;
    }
    // ─── Image generation (text→image). Inert when HOMESERVER_IMAGE_URL is unset (→ 404). ───
    if (
      await tryHandleImageRoute({
        req,
        res,
        cfg,
        controller,
        path,
        method,
        principal,
        lctx,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        sendJson,
        decodePathSegmentOrSend,
        extractOwnerClientLabel,
        keyInflight: (alias) => keyInflight.get(alias) ?? 0,
        incInflight,
        startEnergy,
        settlePostAdmissionUsage,
      })
    ) {
      return;
    }
    if (
      await tryHandleDelegateRoute({
        req,
        res,
        cfg,
        path,
        method,
        principal,
        lctx,
        controller,
        hostMemoryDeps,
        capabilityEpoch: learningTaskCapabilityEpoch,
        jobs: delegateJobs,
        readBody,
        decodePathSegmentOrSend,
        sendJson,
        dropEnergy,
        estimateTokens,
        sendCreditsExhausted,
        sendQuotaRefusal,
        sendAdmissionBusy,
        extractOwnerClientLabel,
        getKeyInflight: (alias) => keyInflight.get(alias) ?? 0,
        emptyLogCtx,
        traceErrorClassForOutcome,
        emitRequestTelemetry,
        runAdmitted,
        admitAndMeterLogged,
      })
    ) {
      return;
    }

    // ─── Read-only authenticated surface (INFER-712 stage 4) ───
    if (
      await tryHandleDiscoveryRoute({
        res,
        cfg,
        path,
        method,
        parsedUrl,
        principal,
        lctx,
        controller,
        hostMemoryDeps,
        whisperModel: WHISPER_MODEL,
        pianissimoModel: PIANISSIMO_MODEL,
        sendJson,
        handleApiKeyUsage,
        systemOneGranted,
        embeddingGranted,
        embeddingSidecarReady,
        embeddingSidecarInputModalities,
        modelVisibleInDiscovery,
        readModelResidency,
      })
    ) {
      return;
    }
    if (
      await tryHandleOpsRoute({
        path,
        method,
        parsedUrl,
        res,
        cfg,
        principal,
        lctx,
        controller,
        sendJson,
        readHostModels,
        gatewayQueueState: () => gatewayQueueState(cfg, controller, askJobStore, delegateJobs, maintenanceWindow),
      })
    ) {
      return;
    }
    if (
      await tryHandleLedgerFeedbackRoute({
        req,
        res,
        path,
        method,
        principal,
        lctx,
        sendJson,
        readBody,
        isBodyTooLargeError: (err) => err instanceof BodyTooLargeError,
        hasJsonContentType,
        decodePathSegmentOrSend,
        projectLedgerRowForRead,
        reviewerUsefulnessPrincipal,
        reviewerUsefulnessRouteDeniedMessage,
        reviewerUsefulnessWriteResponse,
        reviewerUsefulnessConflictMessage,
        reviewerUsefulnessConflictResponse,
        reviewerUsefulnessConflictApiShape,
      })
    ) {
      return;
    }
    if (path === "/metrics" && method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(renderMetrics());
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.admission = "n/a";
      return;
    }

    // ─── Admin surface ───
    if (
      await tryHandleAdminRoute({
        req,
        res,
        path,
        method,
        cfg,
        principal,
        lctx,
        controller,
        hostMemoryDeps,
        askJobStore,
        delegateJobs,
        maintenanceWindow,
        requireAdmin,
        requireMaintenance,
        sendJson,
        readBody,
        decodePathSegmentOrSend,
        gatewayModelStartAdmission,
        adminTrustedModel,
        adminAsyncJobs,
        handleAdminLoad: (req, res, controller, principal, lctx, beforeModelStart) =>
          handleAdminLoad(req, res, controller, principal, lctx, beforeModelStart, adminHandlerDeps),
        handleAdminUnload: (req, res, controller, lctx) =>
          handleAdminUnload(req, res, controller, lctx, adminHandlerDeps),
        handleAdminDownload: (req, res) => handleAdminDownload(req, res, adminHandlerDeps),
        handleKeysMint: (req, res, cfg) => handleKeysMint(req, res, cfg, adminHandlerDeps),
        handleSystemOneKeyGrant: (req, res) => handleSystemOneKeyGrant(req, res, adminHandlerDeps),
        handleEmbeddingKeyGrant: (req, res) => handleEmbeddingKeyGrant(req, res, adminHandlerDeps),
        handleExistingChatKeyGrant: (req, res) => handleExistingChatKeyGrant(req, res, adminHandlerDeps),
      })
    ) {
      return;
    }

    // #15: unknown route → uniform OpenAI-shaped 404 envelope (not a bare { error } body).
    sendError(res, makeError("not_found", { message: `No route for ${method} ${path}.` }));
    lctx.status = 404;
    lctx.outcome = "not_found";
    lctx.errorClass = "not_found";
    lctx.admission = "n/a";
    });
    return;
  } catch (err) {
    // #15: a client-side body error (invalid JSON / oversized body) is a 4xx, not a 500.
    // Map it to the uniform envelope here BEFORE the generic 500 fallthrough.
    if (err instanceof BodyTooLargeError) {
      if (!res.headersSent || sseKeepaliveFor(res)?.committed) sendError(res, makeError("payload_too_large"));
      lctx.status = 413;
      lctx.outcome = "bad_request";
      lctx.errorClass = "payload_too_large";
      return;
    }
    if (err instanceof SyntaxError) {
      // JSON.parse of a request body threw — a malformed body is the client's fault (400),
      // never a server 500. Content-blind: we do not echo the parser's message.
      if (!res.headersSent || sseKeepaliveFor(res)?.committed) {
        sendError(
          res,
          makeError("invalid_request_error", { message: "Request body must be valid JSON." })
        );
      }
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      return;
    }
    // An unhandled throw is a 500 (the outer createServer .catch sends the envelope).
    // Mark it as such so the access log records the error rather than the default "ok".
    if (lctx.status === null || lctx.status < 400) {
      lctx.status = 500;
      lctx.outcome = "error";
      lctx.errorClass = lctx.errorClass ?? "internal_error";
    }
    throw err;
  } finally {
    lctx.totalMs = Date.now() - startMs;
    // INFER-638: every host-memory refusal ends here with this outcome, whichever handler made it.
    if (lctx.outcome === "memory_refused") controller.recordRejection("memory_admission");
    // The SystemOne proxy maps a backend 503 to a client-visible server_busy after admission.
    else if (lctx.errorClass === "server_busy" && lctx.outcome === "upstream_unavailable") {
      controller.recordRejection("upstream_busy");
    }
    if (traceHandle?.enabled) {
      const traceOutcome = traceOutcomeOverride ?? lctx.outcome;
      const traceErrorClass = traceErrorClassOverride ?? lctx.errorClass;
      await traceHandle.run(async () => {
        setTraceDefaults({
          taskType: gatewayTraceTaskType(lctx.route),
          lane: "default",
          retryOrdinal: 0,
          ...(traceErrorClass ? { errorClass: traceErrorClass } : {}),
        });
        recordReadinessObservation("gateway", gatewayReadinessOutcome(lctx.status, traceOutcome), {
          errorClass: traceErrorClass ?? undefined,
        });
      });
      traceHandle.finish({
        outcome: traceOutcome,
        errorClass: traceErrorClassForOutcome(traceOutcome, traceErrorClass),
        endedAtMs: startMs + (lctx.totalMs ?? 0),
      });
    }
    // A staged-rotation preflight must mean the replacement crossed the canonical auth gate and
    // then completed a successful protected route, not merely that its token matched the local DB
    // or that it hit a public 200 such as /healthz, /hs, or /portal*.
    const rotationProofAlias =
      authenticatedRouteReached
      && lctx.principal !== null
      && lctx.keyHash !== null
      && lctx.status !== null
      && lctx.status >= 200
      && lctx.status < 400
        ? lctx.principal
        : null;
    if (rotationProofAlias !== null) {
      try {
        recordKeyUse(rotationProofAlias);
      } catch (err) {
        // Usage evidence strengthens a later rotation preflight, but a telemetry-store failure
        // must not turn an already completed gateway response into an unhandled request failure.
        // Keep the preflight fail-closed by leaving the evidence absent and retain diagnostics.
        console.error("[credential-lifecycle] failed to record successful key use", err);
      }
    }
    settleEnergy(lctx); // audio and images; the rest are done already
    if (!suppressRequestTelemetry) emitRequestTelemetry(lctx, cfg, logThis);
  }
}
