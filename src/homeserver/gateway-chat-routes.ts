import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { AdmissionController } from "./admission.js";
import { canonicalizeModelTrusted } from "./catalogue.js";
import { clampMaxTokensForModel, maxTokensTier, reservationMaxTokens, type HomeserverConfig } from "./config.js";
import type { ContentCapture } from "./content-capture.js";
import { isEmbeddingModel } from "./embedding-request.js";
import { makeError, sendError } from "./errors.js";
import type { MeteredResult, ParsedChatBody } from "./gateway.js";
import { handleChatProxy, type ChatProxyDeps } from "./gateway-chat-proxy.js";
import { isTrustedProxy } from "./gateway-http-utils.js";
import type { PrincipalContext } from "./gateway-principal.js";
import type { LogCtx } from "./gateway-telemetry.js";
import { autoExcludedModels, grantOnlyDenied } from "./grant-only-models.js";
import type { HostMemoryAdmissionDeps } from "./host-memory-admission.js";
import { LOOM_MODEL_IDS, loomConstraintIds, prepareLoomRequest } from "./loom-request-guard.js";
import { listModels } from "./model-admin.js";
import { modelFailureBackoffFor } from "./model-failure-backoff-state.js";
import { isComputeNodeId, orinEnabled } from "./nodes.js";
import { currentModel } from "./orchestrator.js";
import { rosterIdentityOf } from "./served-model-identity.js";
import { startSseKeepalive, type SseKeepalive } from "./sse-keepalive.js";
import { isSystemOneDecisionModel } from "./systemone-request.js";
import { estimateChatPromptTokens } from "./token-estimate.js";
import { stripToolsForToolChoiceNone } from "./tool-choice-none.js";

export { handleChatProxy };
export type { ChatProxyDeps };

export interface ChatRouteDeps extends ChatProxyDeps {
  req: IncomingMessage;
  res: ServerResponse;
  cfg: HomeserverConfig;
  controller: AdmissionController;
  path: string;
  method: string;
  principal: PrincipalContext;
  lctx: LogCtx;
  hostMemoryDeps: HostMemoryAdmissionDeps;
  requestContentCapture: ContentCapture;
  readBody: (req: IncomingMessage, maxBytes?: number, idleMs?: number) => Promise<string>;
  parseChatBody: (raw: string) => ParsedChatBody;
  extractOwnerClientLabel: (headers: IncomingHttpHeaders, tier: string) => string | null;
  admitAndMeterLogged: (
    res: ServerResponse,
    controller: AdmissionController,
    principal: PrincipalContext,
    model: string | null,
    estimatedTokens: number,
    lctx: LogCtx,
    work: () => Promise<MeteredResult>,
    surface?: "chat" | "embedding" | "systemone",
    admissionRoute?: string,
    clientLabel?: string | null,
  ) => Promise<void>;
  onTraceOverrides: (outcome: string | null, errorClass: string | null) => void;
}

/**
 * Handles the core chat proxy route extracted from `src/homeserver/gateway.ts` (INFER-712 stage 10b):
 *   - POST /v1/chat/completions
 *
 * Returns `true` if the route matched and was handled; `false` otherwise.
 */
export async function tryHandleChatRoute(deps: ChatRouteDeps): Promise<boolean> {
  const { req, res, cfg, controller, path, method, principal, lctx, hostMemoryDeps, requestContentCapture } = deps;
  if (path !== "/v1/chat/completions" || method !== "POST") {
    return false;
  }

  const raw = await deps.readBody(req);
  const parsed = deps.parseChatBody(raw);
  if (parsed.model === null && principal.modelAllowList.length === 0 &&
    cfg.backend === "llamaswap" && parsed.node !== "orin") {
    // INFER-574: a grant-only model is never picked for a request that names no model.
    let chatModel: string | undefined | null = await currentModel(undefined, autoExcludedModels(cfg));
    if (chatModel === null) {
      try {
        chatModel = (await listModels()).find((candidate) =>
          !isSystemOneDecisionModel(candidate.key, autoExcludedModels(cfg)) &&
          !LOOM_MODEL_IDS.has(candidate.key) && !isEmbeddingModel(candidate.key))?.key;
      } catch {
        chatModel = null;
      }
    }
    if (chatModel === undefined || chatModel === null) {
      lctx.status = 503; lctx.outcome = "upstream_unavailable"; lctx.errorClass = "upstream_unavailable";
      sendError(res, makeError("upstream_unavailable"));
      return true;
    }
    parsed.model = chatModel;
    parsed.obj["model"] = chatModel;
  }
  if (parsed.model !== null && isSystemOneDecisionModel(parsed.model, cfg.systemOneModels)) {
    lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", {
      param: "model", message: "Decision models use POST /v1/systemone.",
    }));
    return true;
  }
  if (parsed.model !== null && isEmbeddingModel(parsed.model)) {
    lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", {
      param: "model", message: "Embedding models use POST /v1/embeddings.",
    }));
    return true;
  }
  if (parsed.node !== undefined && !isComputeNodeId(parsed.node)) {
    lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { param: "node", message: "'node' must be 'm5' or 'orin'." }));
    return true;
  }
  if (parsed.node === "orin" && (!orinEnabled(cfg) || parsed.model !== cfg.orin.model)) {
    lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { param: "node", message: "Orin is unavailable or only permits its configured small model." }));
    return true;
  }
  lctx.node = parsed.node ?? "m5";
  // C3: never put the raw, user-controlled `model` string into the access log / metrics.
  // Canonicalize against trusted server state — the key's allow-list, then (for empty-allow-list
  // owner/admin keys) the cached resident catalogue. A known id is preserved; an unrecognised
  // value becomes "unknown" (NOT the raw string). The catalogue lookup is a short-TTL cache, so
  // this is near-zero cost on warm traffic. The spine overwrites this with the served model on
  // a successful completion.
  lctx.model = canonicalizeModelTrusted(parsed.model, principal.modelAllowList);
  // #8: clamp the OpenAI `n` parameter to a single completion BEFORE reserving credits and
  // proxying upstream. n>1 is GPU amplification + credit under-reservation (the estimate
  // assumes one completion), so we force n=1 rather than honour a guest-supplied fan-out.
  if (parsed.obj["n"] !== undefined && parsed.obj["n"] !== 1) {
    parsed.obj["n"] = 1;
  }
  // INFER-608: llama.cpp still renders tools for tool_choice "none", so call markup leaks into
  // content; remove them so the template never sees them.
  stripToolsForToolChoiceNone(parsed.obj);
  // A non-positive max_tokens (0 / negative) would collapse the quota reservation — reject
  // it outright rather than silently clamp it to the cap.
  if (parsed.requestedMax !== null && parsed.requestedMax <= 0) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(
      res,
      makeError("invalid_request_error", {
        param: "max_tokens",
        message: "max_tokens must be a positive integer.",
      })
    );
    return true;
  }
  // Floor at 1, ceiling at the per-request cap (owner-tier explicit requests: ownerMaxTokens).
  const effectiveMax = clampMaxTokensForModel(cfg, parsed.model, parsed.requestedMax, maxTokensTier(principal));
  // INFER-548: one prompt estimate (image parts at a fixed budget) for both the admission
  // reservation and the no-usage-frame billing fallback in handleChatProxy.
  const promptEstimate = estimateChatPromptTokens(raw, parsed.obj);
  const est = promptEstimate + reservationMaxTokens(cfg, parsed.model, effectiveMax, maxTokensTier(principal));
  // Backoff is keyed by authenticated caller and known model, never global.
  const failureBackoff = lctx.node === "m5" && parsed.model !== null &&
    (principal.modelAllowList.length === 0 || principal.modelAllowList.includes(parsed.model))
    ? modelFailureBackoffFor(controller, principal) : undefined;
  const backoff = failureBackoff?.observe(parsed.model);
  if (backoff !== null && backoff !== undefined) {
    lctx.status = 503; lctx.outcome = "model_temporarily_unavailable";
    lctx.errorClass = "model_temporarily_unavailable"; lctx.admission = "n/a";
    sendError(res, makeError("model_temporarily_unavailable", {
      retryAfterSeconds: backoff.retry_after_seconds,
      backoff: { scope: "key_model", retry_after_seconds: backoff.retry_after_seconds, unavailable_until: backoff.unavailable_until },
    }));
    return true;
  }
  // INFER-574: a grant-only model exists only for keys that name it; same answer as an
  // allow-list refusal, before any credit, quota or admission work.
  if (grantOnlyDenied(parsed.model, cfg.grantOnlyModels, principal.modelAllowList)) {
    lctx.status = 403; lctx.outcome = "forbidden"; lctx.errorClass = "model_not_allowed"; lctx.admission = "n/a";
    sendError(res, makeError("model_not_allowed", {
      param: "model",
      message: `Your API key is not permitted to use model '${parsed.model}'.`,
    }));
    return true;
  }
  // After the cheaper refusals: compiling a JSON format is work.
  const enforcing = loomConstraintIds(cfg, parsed.model);
  const loomRefusal = prepareLoomRequest(parsed.model, parsed.obj, enforcing, enforcing);
  if (loomRefusal !== null) {
    lctx.status = 400; lctx.outcome = "bad_request"; lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", {
      param: loomRefusal.param, message: loomRefusal.message,
    }));
    return true;
  }
  const keepalive = startKeepalive(req, res, cfg, parsed, lctx);
  try {
    await deps.admitAndMeterLogged(res, controller, principal, parsed.model, est, lctx, async () => {
      const result = await handleChatProxy(
        parsed,
        res,
        cfg,
        effectiveMax,
        lctx,
        principal,
        hostMemoryDeps,
        promptEstimate,
        requestContentCapture,
        deps,
      );
      deps.onTraceOverrides(result.traceOutcome ?? null, result.traceErrorClass ?? null);
      return result;
    }, "chat", undefined, deps.extractOwnerClientLabel(req.headers, principal.tier));
  } finally {
    keepalive?.stop();
  }
  if (lctx.status === 502 && ["upstream_error", "upstream_unavailable"].includes(lctx.errorClass ?? "")) {
    failureBackoff?.recordFailure(parsed.model, "upstream_unavailable");
  } else if (lctx.status === 504 && lctx.errorClass === "upstream_timeout") {
    failureBackoff?.recordFailure(parsed.model, "upstream_timeout");
  } else if (lctx.status !== null && lctx.status >= 200 && lctx.status < 300 && lctx.outcome === "ok") {
    failureBackoff?.recordSuccess(parsed.model);
  }
  return true;
}

/**
 * INFER-793: only Cloudflare cuts a silent response, so only calls that came through it are kept
 * alive. Direct clients get a real HTTP error however long they waited.
 */
function startKeepalive(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  parsed: ParsedChatBody,
  lctx: LogCtx,
): SseKeepalive | null {
  const afterMs = cfg.sseKeepaliveAfterMs ?? 0;
  const viaCloudflare = isTrustedProxy(req.socket.remoteAddress ?? "", cfg.trustedProxies) &&
    (req.headers["cf-ray"] !== undefined || req.headers["cf-connecting-ip"] !== undefined);
  if (!parsed.stream || afterMs <= 0 || !viaCloudflare || lctx.node === "orin") return null;
  const servedModel = cfg.servedModelIdentity !== "off" ? rosterIdentityOf(lctx.model) : null;
  return startSseKeepalive(res, {
    afterMs,
    intervalMs: cfg.sseKeepaliveIntervalMs ?? 15_000,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      ...(servedModel !== null ? { "x-served-model": servedModel } : {}),
    },
  });
}
