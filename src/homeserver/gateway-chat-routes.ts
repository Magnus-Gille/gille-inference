import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { AdmissionController } from "./admission.js";
import { backendInit } from "./backend-fetch.js";
import { canonicalizeModelTrusted } from "./catalogue.js";
import { ChatCompletionShape } from "./chat-completion-shape.js";
import { clampMaxTokensForModel, maxTokensTier, reservationMaxTokens, type HomeserverConfig } from "./config.js";
import type { ContentCapture } from "./content-capture.js";
import { DegeneracyWatchdog } from "./degeneracy-watchdog.js";
import { isEmbeddingModel } from "./embedding-request.js";
import { addEmissionsToBody, EmissionsInjector, type ApiEmissions } from "./energy.js";
import { classifyUpstreamError, connectionFailureReason, makeError, projectUpstreamError, sendError } from "./errors.js";
import type { JsonSink, LogCtx, MeteredResult, ParsedChatBody, PrincipalContext } from "./gateway.js";
import {
  classifyChatUpstreamClientError,
  EMPTY_TIMINGS,
  extractCachedPromptTokens,
  extractTimings,
  isUpstreamBusyStatus,
  makeChatUpstreamClientErrorEnvelope,
  modelNotFoundResult,
  nonNegInt,
  parseTrailingCachedPromptTokens,
  parseTrailingTimings,
  parseTrailingUsage,
  parseTrailingUsageBreakdown,
  recordCompletionShape,
  recordOwnerChat,
  refuseUpstreamBusy,
  ZERO_RESULT,
  type RequestTimings,
} from "./gateway-chat-helpers.js";
import { autoExcludedModels, grantOnlyDenied } from "./grant-only-models.js";
import {
  admitHostMemoryWithLease,
  dispatchHoldingLease,
  hostMemoryAdmissionActive,
  type HostMemoryAdmissionDeps,
  type StartLease,
} from "./host-memory-admission.js";
import { LOOM_MODEL_IDS, loomConstraintIds, prepareLoomRequest } from "./loom-request-guard.js";
import { recordDegeneracyDetected, recordServedModelMismatchShadow } from "./metrics.js";
import { listModels } from "./model-admin.js";
import { modelFailureBackoffFor } from "./model-failure-backoff-state.js";
import { isComputeNodeId, orinEnabled, runOrinChat } from "./nodes.js";
import { currentModel } from "./orchestrator.js";
import { shouldCaptureOwnerContent } from "./owner-log.js";
import { poisonClearOnDisconnect, requestPoisonClear } from "./poison-clear.js";
import {
  identitySubject,
  reconcileCompletionIdentity,
  rosterIdentityOf,
  ServedIdentityGuard,
  ServedIdentityMismatchError,
} from "./served-model-identity.js";
import { isSystemOneDecisionModel } from "./systemone-request.js";
import { recordMessageTaskExposuresBestEffort } from "./task-exposure.js";
import { estimateChatPromptTokens } from "./token-estimate.js";
import { stripToolsForToolChoiceNone } from "./tool-choice-none.js";
import { beginTraceSpan, currentTraceHeaders, recordCompletedSpan } from "./tracing.js";

export interface ChatProxyDeps {
  sendJson: (res: JsonSink, status: number, body: unknown, headers?: Record<string, string>) => void;
  traceErrorClassForOutcome: (outcome: string, errorClass: string | null) => string | undefined;
  hasEnergyHandle: (lctx: LogCtx) => boolean;
  finishEmissions: (lctx: LogCtx) => ApiEmissions | null;
}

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

export async function handleChatProxy(
  parsed: ParsedChatBody,
  res: ServerResponse,
  cfg: HomeserverConfig,
  effectiveMax: number,
  lctx: LogCtx,
  principal: PrincipalContext,
  memoryDeps: HostMemoryAdmissionDeps,
  /** The admission prompt estimate, reused when the upstream reports no usage (INFER-548). */
  promptEstimate: number,
  contentCapture: ContentCapture = "default",
  deps: ChatProxyDeps,
): Promise<MeteredResult> {
  // C3: the model is safe to label only after upstream returns 2xx for it. We thread the
  // already-canonicalized lctx.model (set at the route) through as the canonicalModel.
  const servedModel = lctx.model;
  // INFER-343: identity checks, alias lookup and the shadow metric all use this ONE canonical
  // roster ID (null when the request did not name a roster ID we can vouch for -> not checked).
  // enforce falls back to the requested string when unresolved (never forwards an unverified identity).
  const idSubject = identitySubject(cfg.servedModelIdentity, lctx.model, parsed.model);
  // Only the RESOLVED roster ID may label the shadow metric; the client-supplied request string
  // (used as the enforce fallback subject) never becomes a label or a log field.
  const metricRosterId = rosterIdentityOf(lctx.model);
  // INFER-648: expose only the resolved trusted roster ID in X-Served-Model (never the raw
  // client-supplied string, and omitted when identity inspection is disabled or unknown).
  const servedModelHeader = cfg.servedModelIdentity !== "off" ? metricRosterId : null;
  const countShadowMismatch = (): void => {
    if (metricRosterId !== null) recordServedModelMismatchShadow(metricRosterId);
  };
  // OWNER-ONLY full request log. The guard is strictly owner-tier AND a real minted key
  // (keyHash !== null), which excludes legacy static admins (keyHash null). Guests are never
  // content-logged. See owner-log.ts for the full rationale. The exposure digest is content-blind
  // and must cover every owner-tier ingress, including the legacy admin posture, or the lookup
  // could report a false-fresh holdout. The full raw
  // owner log remains deliberately narrower: only a real minted owner key may write content.
  const ownerExposure = principal.tier === "owner";
  const ownerLog = shouldCaptureOwnerContent(cfg.ownerRequestLog, principal);
  const reqMessages: unknown = ownerExposure && Array.isArray(parsed.obj["messages"])
    ? parsed.obj["messages"]
    : [];
  const chatStart = Date.now();
  const responseTraceStart = chatStart;
  // Create the response span in the handler's enclosing request-phase context.
  // Finishing it from inside the inference callback must not re-parent it
  // beneath inference: response covers the whole handler and can start before
  // the upstream call.
  const responseTrace = beginTraceSpan("response", {}, {
    surface: "gateway",
    startedAtMs: responseTraceStart,
  });
  let responseTraceThrew = false;
  const emitResponseTrace = (outcome: string): void => {
    responseTrace.finish({
      endedAtMs: Date.now(),
      outcome,
      errorClass: deps.traceErrorClassForOutcome(outcome, lctx.errorClass),
    });
  };
  const runInferenceTrace = async <T>(
    startedAtMs: number,
    fn: (emitInferenceTrace: (outcome: string) => void) => Promise<T>,
  ): Promise<T> => {
    const inferenceTrace = beginTraceSpan("inference", {}, { surface: "model", startedAtMs });
    let finished = false;
    const emitInferenceTrace = (outcome: string): void => {
      if (finished) return;
      finished = true;
      inferenceTrace.finish({
        outcome,
        errorClass: deps.traceErrorClassForOutcome(outcome, lctx.errorClass),
        endedAtMs: Date.now(),
      });
    };
    try {
      const result = await inferenceTrace.run(async () => fn(emitInferenceTrace));
      if (!finished) emitInferenceTrace(lctx.outcome);
      return result;
    } catch (err) {
      emitInferenceTrace(lctx.outcome === "ok" ? "error" : lctx.outcome);
      throw err;
    }
  };

  try {

  // Rewrite max_tokens to the capped value before proxying upstream.
  const body: Record<string, unknown> = { ...parsed.obj, max_tokens: effectiveMax };
  delete body["maxTokens"];
  // Never forward another spelling of the same cap: llama-server lets `n_predict` override
  // `max_tokens`, so a raw value would run past the clamp and the reservation above.
  delete body["max_completion_tokens"];
  delete body["n_predict"];
  // Same for llama-server's native name for `n`, which is clamped to one completion above.
  delete body["n_cmpl"];
  delete body["node"];

  // Prompt caching is shared server policy, not a caller-controlled slot primitive. llama-server
  // safely reuses only the exact common token prefix, so changed repository content diverges and
  // is re-evaluated without the gateway retaining paths, file manifests, or prompt content.
  // Never forward `id_slot`: pinning a public request to a shared slot would let one principal
  // interfere with another principal's cache/residency. Keep cache-reuse chunk policy on the
  // reviewed server argv for the same reason, and make the ordinary exact-prefix cache explicit.
  body["cache_prompt"] = true;
  delete body["id_slot"];
  delete body["n_cache_reuse"];

  if (parsed.stream) {
    // Ask LM Studio to emit a terminal usage frame so we can reconcile real token cost.
    body["stream_options"] = { include_usage: true };
  }

  // The Orin's Ollama exposes native /api/chat rather than its optional OpenAI shim. Adapt the
  // single non-streaming result here so callers retain the gateway's OpenAI-compatible contract.
  // Streaming remains M5-only for now: inventing SSE usage/finish semantics would make quota and
  // TTFT accounting dishonest. Hugin's small Orin lanes are bounded leaf tasks, not chat streams.
  if (lctx.node === "orin") {
    if (parsed.stream) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", { param: "stream", message: "Streaming is not supported by the Orin backend." }));
      return ZERO_RESULT;
    }
    return await runInferenceTrace(chatStart, async (emitInferenceTrace) => {
      if (ownerExposure) {
        recordMessageTaskExposuresBestEffort({
          messages: reqMessages,
          lane: "chat",
          modelId: servedModel,
          harnessId: "openai-chat",
          // #487: a suppressed call records only a keyed fingerprint.
          ...(contentCapture === "suppressed" ? { contentCapture } : {}),
        });
      }
      const messages = Array.isArray(body["messages"])
        ? body["messages"].filter((m): m is { role: string; content: unknown } =>
            m !== null && typeof m === "object" && typeof (m as Record<string, unknown>)["role"] === "string"
          ).map((m) => ({ role: m.role, content: m.content ?? "" }))
        : [];
      const r = await runOrinChat(parsed.model ?? cfg.orin.model, messages, {
        maxTokens: effectiveMax,
        temperature: typeof body["temperature"] === "number" ? body["temperature"] : 0,
        signal: AbortSignal.timeout(cfg.callTimeoutMs),
      }, cfg);
      if (!r.ok) {
        const timeout = /timeout|abort/i.test(r.error);
        lctx.status = timeout ? 504 : 502;
        lctx.outcome = timeout ? "upstream_timeout" : "upstream_unavailable";
        lctx.errorClass = lctx.outcome;
        emitInferenceTrace(lctx.outcome);
        emitResponseTrace(lctx.outcome);
        sendError(
          res,
          timeout
            ? makeError("upstream_timeout", { retryAfterSeconds: cfg.busyRetryAfterSeconds })
            : makeError("upstream_unavailable")
        );
        return ZERO_RESULT;
      }
      const v = r.value;
      const openAi = {
        id: `chatcmpl-orin-${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: cfg.orin.model,
        choices: [{ index: 0, message: { role: "assistant", content: v.response }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: v.promptTokens,
          completion_tokens: v.completionTokens,
          total_tokens: v.promptTokens + v.completionTokens,
        },
      };
      const orinModel = typeof cfg.orin.model === "string" ? cfg.orin.model.trim() : "";
      const orinServed =
        cfg.servedModelIdentity !== "off" &&
        orinModel !== "" &&
        orinModel !== "unknown" &&
        orinModel !== "none"
          ? orinModel
          : null;
      deps.sendJson(res, 200, openAi, orinServed !== null ? { "x-served-model": orinServed } : undefined);
      lctx.status = 200;
      lctx.outcome = "ok";
      emitInferenceTrace("ok");
      emitResponseTrace("ok");
      if (ownerLog) recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, v.response, v.promptTokens, v.completionTokens, Date.now() - chatStart, "ok");
      return {
        totalTokens: v.promptTokens + v.completionTokens,
        promptTokens: v.promptTokens,
        completionTokens: v.completionTokens,
        canonicalModel: servedModel,
        ttftMs: null,
      };
    });
  }

  // #350: whole-host memory admission, immediately before the M5 upstream call (the Orin branch
  // above never reaches llama-swap). A refusal never reaches upstream and returns ZERO_RESULT, so
  // the spine releases the admission slot and reconciles credits/quota to 0 like any failed call.
  // The raw requested model string is what llama-swap would start, so it is what we check.
  let startLease: StartLease | null = null;
  if (parsed.model !== null) {
    const admission = await admitHostMemoryWithLease(cfg.hostMemoryAdmission, parsed.model, memoryDeps, lctx.model);
    const memoryRejection = admission.rejection;
    startLease = admission.lease;
    // The disconnect listener below is registered after this wait and a missed 'close' is not
    // replayed, so a caller that left during the observation is detected here. Nothing reached
    // upstream, so there is no model start and no recurrent state to clear. (In `off` mode the
    // check does no I/O and cannot span a disconnect, so the existing flow is left untouched.)
    if (hostMemoryAdmissionActive(cfg.hostMemoryAdmission) && res.destroyed && !res.writableEnded) {
      startLease?.release();
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      emitResponseTrace("client_closed");
      return ZERO_RESULT;
    }
    if (memoryRejection !== null) {
      lctx.status = 503;
      lctx.outcome = "memory_refused";
      lctx.errorClass = memoryRejection.code;
      if (memoryRejection.retryAfterSeconds !== null) lctx.retryAfterS = memoryRejection.retryAfterSeconds;
      emitResponseTrace(lctx.outcome);
      sendError(
        res,
        makeError(memoryRejection.code, {
          message: memoryRejection.message,
          ...(memoryRejection.retryAfterSeconds !== null
            ? { retryAfterSeconds: memoryRejection.retryAfterSeconds }
            : {}),
        }),
      );
      return { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: memoryRejection.code };
    }
  }

  // TTFT clock: ms from the upstream call start to the first CONTENT chunk we receive (streaming).
  const upstreamCallStart = Date.now();
  // #22: wire a client-disconnect AbortController into the upstream fetch signal. If the client
  // goes away (closes the connection before we finish), we abort the upstream fetch so the GPU
  // generation is CANCELLED (not left running to completion, wasted) and the call is billed 0.
  // `clientAborted` disambiguates this from the AbortSignal.timeout firing — classifyUpstreamError
  // maps BOTH to AbortError, but a client-close must NOT be mislabeled as an upstream_timeout (504).
  const clientGone = new AbortController();
  let clientAborted = false;
  // Fix #2 (silent backstop): for a recurrent model, watch the decoded SSE content for a degenerate
  // single-token "?????" run that an EARLIER disconnect seeded into the recurrent buffer (THIS request
  // sees no disconnect, so the disconnect-keyed poison-clear never fires). On a trip we abort the
  // stream like an upstream failure and force a poison-clear. null for full-attention models (immune)
  // or when the threshold is 0 (disabled). degenerateGone drives the same abort path as clientGone.
  const watchdog =
    cfg.degeneracyRunThreshold > 0 && parsed.model !== null && cfg.recurrentModelIds.includes(parsed.model)
      ? new DegeneracyWatchdog(cfg.degeneracyRunThreshold)
      : null;
  const degenerateGone = new AbortController();
  let degenerate = false;
  res.on("close", () => {
    // 'close' also fires on a normal end after res.end(); only treat an UNFINISHED response as a
    // client disconnect. Abort once.
    if (!res.writableEnded && !clientAborted) {
      clientAborted = true;
      clientGone.abort();
    }
  });
  // R6 (graceful degradation): the upstream fetch can THROW — connection refused/reset (the
  // backend is down) or the AbortSignal timeout firing (a slow or cold-loading backend). Map
  // each to its DISTINCT OpenAI-shaped envelope (502 upstream_unavailable / 504 upstream_timeout)
  // instead of letting it bubble to the generic 500 in startGateway's catch. We are still BEFORE
  // any writeHead here, so the status is freely settable. Returning ZERO_RESULT keeps the C2
  // billing invariant intact (actualTokens stays 0 → the spine reconciles credits + quota to 0 —
  // a failed call is never charged), and setting lctx makes the metered finally + request_log
  // record the real outcome rather than a generic "error".
  return await runInferenceTrace(upstreamCallStart, async (emitInferenceTrace) => {
    let upstream: Response;
    try {
      if (ownerExposure) {
        recordMessageTaskExposuresBestEffort({
          messages: reqMessages,
          lane: "chat",
          modelId: servedModel,
          harnessId: "openai-chat",
          // #487: a suppressed call records only a keyed fingerprint.
          ...(contentCapture === "suppressed" ? { contentCapture } : {}),
        });
      }
      // INFER-352: the backend's HTTP answer ends the start lease; a failed call keeps it.
      upstream = await dispatchHoldingLease(startLease, () => fetch(`${cfg.lmStudioBaseUrl}/chat/completions`, backendInit({
        method: "POST",
        headers: { "content-type": "application/json", ...currentTraceHeaders() },
        body: JSON.stringify(body),
        // Abort on EITHER the call timeout OR a client disconnect (whichever fires first).
        signal: AbortSignal.any([AbortSignal.timeout(cfg.callTimeoutMs), clientGone.signal]),
      }, cfg.callTimeoutMs)));
    } catch (err) {
    // #22: a client disconnect during the initial fetch — bill 0, record a distinct outcome, and
    // do NOT misclassify it as an upstream timeout. The client is gone, so the envelope is moot.
      if (clientAborted) {
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        // Recurrent poison-clear: the abrupt disconnect may have interrupted a decode mid-write to a
        // hybrid recurrent model's SSM state — unload it (allow-listed + cooldown) so the next request
        // loads a clean model instead of inheriting a dirty seed.
        poisonClearOnDisconnect(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs);
        emitInferenceTrace("client_closed");
        emitResponseTrace("client_closed");
        return ZERO_RESULT;
      }
      const kind = classifyUpstreamError(err);
      if (kind === null) throw err;
      const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds, connectionFailureReason(err));
      lctx.status = envelope.status;
      lctx.outcome = kind;
      lctx.errorClass = kind;
      emitInferenceTrace(kind);
      emitResponseTrace(kind);
      sendError(res, envelope);
      return ZERO_RESULT;
    }

    // INFER-640: the status alone decides "busy". The body is dropped unread, so neither its wording
    // nor a reset while reading it can turn a busy answer into another error.
    if (isUpstreamBusyStatus(upstream.status)) {
      // A body that already failed rejects its cancel; the answer does not depend on it.
      void upstream.body?.cancel().catch(() => undefined);
      return refuseUpstreamBusy(res, cfg, lctx, emitInferenceTrace, emitResponseTrace);
    }

    // ── Streaming path: pipe bytes straight through, never buffer. ──
    // Buffering a stream:true response (await upstream.text()) sends zero bytes until the
    // final token, which trips Cloudflare's 524 idle timeout on long generations. Instead we
    // pipe the upstream SSE body directly to the client as it arrives, sniffing the terminal
    // usage frame for accounting without holding the response.
    if (parsed.stream) {
    // A streaming 404/error from upstream still arrives as a stream; if the status is an
    // error we surface the uniform envelope (the body is small in that case).
    if (upstream.status >= 400) {
      const text = await upstream.text();
      if (upstream.status === 404 || /model.*not.*found/i.test(text)) {
        lctx.errorClass = "model_not_found";
        emitInferenceTrace("bad_request");
        emitResponseTrace("bad_request");
        sendError(
          res,
          makeError("model_not_found", {
            param: "model",
            message: parsed.model
              ? `The model '${parsed.model}' does not exist or is not loaded.`
              : undefined,
          })
        );
        return modelNotFoundResult();
      }
      const clientError = classifyChatUpstreamClientError(upstream.status, text);
      if (clientError !== null) {
        const envelope = makeChatUpstreamClientErrorEnvelope(clientError);
        lctx.status = envelope.status;
        lctx.outcome = "bad_request";
        lctx.errorClass = clientError;
        emitInferenceTrace("bad_request");
        emitResponseTrace("bad_request");
        sendError(res, envelope);
        return { ...ZERO_RESULT, traceOutcome: "bad_request", traceErrorClass: clientError };
      }
      // #23: any other non-2xx upstream status — DO NOT echo the upstream body verbatim. An
      // LM Studio / llama-swap error body can carry internal detail (file/model paths, host:port,
      // stack-like text) that would leak to a friend-facing client. Normalize to a static
      // upstream_unavailable envelope. Charge NOTHING (billing invariant — no completion).
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      emitInferenceTrace("upstream_unavailable");
      emitResponseTrace("upstream_unavailable");
      sendError(res, makeError("upstream_unavailable", { upstreamReason: "backend_error" }));
      return ZERO_RESULT;
    }

    res.writeHead(upstream.status, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      ...(servedModelHeader !== null ? { "x-served-model": servedModelHeader } : {}),
    });

    if (!upstream.body) {
      // L2 (billing invariant C2): no completion was produced — charge ZERO, not effectiveMax.
      // The old code returned totalTokens:effectiveMax here, billing a full request on a path
      // where NO tokens were ever generated. Returning ZERO_RESULT keeps C2 intact (a failed /
      // no-op response is never billed). Outcome is upstream_unavailable (the backend provided
      // an empty-body response — a backend fault, not a clean completion).
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      emitInferenceTrace("upstream_unavailable");
      emitResponseTrace("upstream_unavailable");
      res.end();
      return ZERO_RESULT;
    }

    // Tap the stream to recover the terminal `data: {... usage ...}` frame while forwarding
    // every chunk untouched. Keep only a small tail so a long stream never grows memory.
    // When owner-logging is active we additionally accumulate the streamed
    // `choices[].delta.content` as it passes through this SAME tap (no second upstream call),
    // assembling the full completion text for the owner-log row.
    let tail = "";
    // SINGLE SSE line buffer, ALWAYS maintained (not just under owner-logging). It drives BOTH
    // TTFT detection and owner-log assembly off COMPLETE frames, so a `data:` frame split across
    // two TCP chunks is reassembled before we look for content (M4). The shape never throws on a
    // partial/malformed frame — it just contributes nothing until the line completes.
    let sseBuf = "";
    const shape = new ChatCompletionShape();
    let assembled = ownerLog ? "" : null;
    // TTFT: the first COMPLETE SSE frame carrying non-empty delta content marks "first token". A
    // leading SSE comment / role-only frame is not content. Detection runs on whole buffered lines,
    // never on a raw TCP chunk — so a content frame split across chunks still records TTFT.
    let ttftMs: number | null = null;
    const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    nodeStream.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf-8");
      tail = (tail + s).slice(-8192);
      // Buffer across chunk boundaries; process only COMPLETE SSE lines (split on "\n").
      sseBuf += s;
      const nl = sseBuf.lastIndexOf("\n");
      if (nl !== -1) {
        const complete = sseBuf.slice(0, nl + 1);
        sseBuf = sseBuf.slice(nl + 1);
        const content = shape.feedSse(complete);
        if (ttftMs === null && content !== "") {
          ttftMs = Date.now() - upstreamCallStart;
        }
        if (assembled !== null) assembled += content;
        // Fix #2: feed decoded content to the degeneracy watchdog (recurrent models only). On the
        // first trip, signal the abort path — the relay promise destroys the upstream stream and
        // rejects, which the `degenerate` branch below turns into a terminal "retry" frame + unload.
        if (watchdog !== null && !degenerate && content !== "" && watchdog.feed(content)) {
          degenerate = true;
          degenerateGone.abort();
        }
      }
    });

    // R6 (mid-stream failure signalling): once SSE bytes are flowing, the HTTP status + headers
    // are already on the wire — we CANNOT turn a truncated stream into a 5xx. Instead, if the
    // upstream stream errors/aborts, we emit a TERMINAL error frame so the client knows the
    // stream was cut short (not cleanly finished), then end. We pipe WITHOUT auto-ending res
    // ({ end: false }) so we always control the final bytes ourselves. Best-effort: any failure
    // here is swallowed (never throws past the handler / crashes the gateway), and the call is
    // billed NOTHING (ZERO_RESULT) since no clean completion was produced.
    let streamFailed = false;
    let identityMismatch = false;
    let detachInjector = (): void => {};
    try {
      await new Promise<void>((resolve, reject) => {
        nodeStream.on("error", reject);
        // The web-stream → node-stream bridge can also surface an upstream abort as a normal
        // "end" with a destroyed/erroring underlying socket; the "error" path covers the abort.
        res.on("error", () => {
          /* client went away — let the end() below no-op, do not crash */
        });
        // #22: a client disconnect mid-stream must STOP us draining the upstream (which would
        // otherwise run the GPU generation to completion and bill the full token count for a
        // response the client never received). The res 'close' handler above aborts clientGone →
        // reject here so we stop reading and bill 0. Destroy the node stream to release the
        // upstream socket promptly. If clientGone already fired (or fires later), reject once.
        const onClientGone = (): void => {
          nodeStream.destroy();
          reject(new Error("client disconnected mid-stream"));
        };
        if (clientGone.signal.aborted) onClientGone();
        else clientGone.signal.addEventListener("abort", onClientGone, { once: true });
        // Fix #2: a watchdog trip aborts the relay the same way a client disconnect does — stop
        // draining the (degenerate) upstream and reject so the `degenerate` branch handles cleanup.
        const onDegenerate = (): void => {
          nodeStream.destroy();
          reject(new Error("degenerate single-token run detected mid-stream"));
        };
        if (degenerateGone.signal.aborted) onDegenerate();
        else degenerateGone.signal.addEventListener("abort", onDegenerate, { once: true });
        // INFER-343: verify/canonicalize every frame's `model` before it reaches the client.
        let relay: NodeJS.ReadableStream = nodeStream;
        if (idSubject.kind !== "skip" && cfg.servedModelIdentity !== "off") {
          const guard = new ServedIdentityGuard(
            idSubject,
            cfg.servedModelAliases,
            cfg.servedModelIdentity,
            countShadowMismatch,
          );
          guard.on("error", (guardErr) => {
            nodeStream.destroy();
            reject(guardErr);
          });
          relay = nodeStream.pipe(guard);
        }
        if (deps.hasEnergyHandle(lctx)) {
          const injector = new EmissionsInjector(() => deps.finishEmissions(lctx));
          // After a cut the handler writes the last frame itself; nothing may follow it.
          detachInjector = () => { injector.unpipe(res); };
          relay = relay.pipe(injector);
        }
        relay.on("end", resolve);
        relay.pipe(res, { end: false });
      });
    } catch (relayErr) {
      detachInjector();
      if (relayErr instanceof ServedIdentityMismatchError) identityMismatch = true;
      else streamFailed = true;
    }

    // The last line may lack a newline: account for it in TTFT, assembly and the watchdog before
    // the verdict. The response is still open, so a trip here can still tell the client to retry.
    if (sseBuf !== "") {
      const content = shape.feedSse(sseBuf);
      if (ttftMs === null && content !== "") ttftMs = Date.now() - upstreamCallStart;
      if (assembled !== null) assembled += content;
      if (watchdog !== null && !degenerate && content !== "" && watchdog.feed(content)) degenerate = true;
    }
    // INFER-640: a backend that dies behind llama-swap can close the relay cleanly. Without a finish
    // reason or a [DONE] marker the completion was cut off, and an error frame means it failed:
    // report both as stream_failed (billed zero), never as a finished, empty turn.
    if (!streamFailed && !identityMismatch && !degenerate && !shape.streamCompleted) streamFailed = true;
    // A cut can fall inside an SSE event; a terminal frame must then start an event of its own.
    const frameBreak = tail === "" || /\n\r?\n$/.test(tail) ? "" : tail.endsWith("\n") ? "\n" : "\n\n";

    if (identityMismatch && !clientAborted) {
      // INFER-343: the mismatching frame was NOT forwarded. If it was the first frame (the normal
      // case) the client received no content. 200 + SSE headers are already committed, so, as for
      // a truncated stream, a terminal error frame carries the named failure. Billed zero.
      lctx.status = 200;
      lctx.outcome = "upstream_model_mismatch";
      lctx.errorClass = "upstream_model_mismatch";
      // The gateway itself aborted the upstream mid-generation (like a degenerate/disconnect abort),
      // which can leave a recurrent model's state half-written: self-heal with the existing path.
      requestPoisonClear(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs, "served-model identity abort");
      try {
        if (!res.writableEnded) {
          res.write(`${frameBreak}data: ${JSON.stringify(makeError("upstream_model_mismatch").body)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch {
        // Terminal frame is best-effort; never let it crash the request.
      }
      emitInferenceTrace("upstream_model_mismatch");
      emitResponseTrace("upstream_model_mismatch");
      return ZERO_RESULT;
    }
    if (identityMismatch) streamFailed = true;

    if (degenerate) {
      // Fix #2 (silent backstop): the upstream returned a degenerate single-token "?????" run — a
      // dirty recurrent buffer seeded by an EARLIER disconnect, surfacing on a request that saw no
      // disconnect of its own. The 200 + SSE headers are already on the wire, so we cannot turn it
      // into a 5xx: emit a terminal error frame telling the client to retry, then force a
      // poison-clear so the NEXT request loads a clean model. Shares the poison-clear cooldown state
      // with the disconnect path, so a disconnect + a watchdog trip collapse to one unload/window.
      lctx.status = 200;
      lctx.outcome = "degenerate";
      lctx.errorClass = "upstream_error";
      requestPoisonClear(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs, "degeneracy watchdog");
      recordDegeneracyDetected(parsed.model);
      try {
        if (!res.writableEnded) {
          res.write(
            frameBreak +
              'data: {"error":{"message":"The model backend produced a degenerate response and was reset — please retry.","type":"server_error","code":"upstream_error"}}\n\n'
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch {
        // Terminal frame is best-effort; never let it crash the request.
      }
      if (assembled !== null) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, null, null, Date.now() - chatStart, "degenerate");
      }
      // A degenerate (garbage) completion is not a valid response → charge 0.
      emitInferenceTrace("degenerate");
      emitResponseTrace("degenerate");
      return ZERO_RESULT;
    }

    if (streamFailed && clientAborted) {
      // #22: the failure was a CLIENT disconnect, not an upstream truncation. The client is gone,
      // so do NOT write a terminal frame (no one is listening) and do NOT label it stream_failed.
      // Record a distinct client_closed outcome; the upstream fetch was aborted (GPU freed). Bill 0.
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      // Recurrent poison-clear (PRIMARY trigger): an abrupt mid-stream disconnect is exactly what
      // leaves a hybrid recurrent model's SSM state half-written and poisons later cache-reuse
      // requests. Unload it (allow-listed + cooldown) so the box self-heals without a restart.
      poisonClearOnDisconnect(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs);
      if (assembled !== null) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, null, null, Date.now() - chatStart, "client_closed");
      }
      emitInferenceTrace("client_closed");
      emitResponseTrace("client_closed");
      return ZERO_RESULT;
    }

    if (streamFailed) {
      // The 200 + SSE headers are already on the wire; the client received a 200 whose body was
      // truncated and terminated with our error frame. Record 200 (what the client saw) with the
      // distinct stream_failed outcome — the status alone never tells the truncation story.
      lctx.status = 200;
      lctx.outcome = "stream_failed";
      lctx.errorClass = "upstream_error";
      // Terminal error frame + [DONE] so a streaming client distinguishes truncation from a
      // clean finish. Guarded: if the client already disconnected, end() is a harmless no-op.
      try {
        if (!res.writableEnded) {
          res.write(
            frameBreak +
              'data: {"error":{"message":"The model backend stream ended unexpectedly — the response was truncated. Please retry.","type":"server_error","code":"upstream_error"}}\n\n'
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch {
        // Writing the terminal frame is best-effort; never let it crash the request.
      }
      if (assembled !== null) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, null, null, Date.now() - chatStart, "stream_failed");
      }
      // Billing invariant: a truncated/failed stream is not a successful completion → charge 0.
      emitInferenceTrace("stream_failed");
      emitResponseTrace("stream_failed");
      return ZERO_RESULT;
    }

    // Clean end: close the response we deliberately kept open above.
    if (!res.writableEnded) res.end();

    const usage = parseTrailingUsage(tail);
    const { prompt, completion } = parseTrailingUsageBreakdown(tail);
    const timings = parseTrailingTimings(tail);
    const cachedPromptTokens = parseTrailingCachedPromptTokens(tail);
    if (ttftMs !== null) {
      recordCompletedSpan("ttft", {
        startedAtMs: upstreamCallStart,
        endedAtMs: upstreamCallStart + ttftMs,
        outcome: "ok",
        surface: "model",
      });
    }
    recordCompletionShape(lctx, servedModel, shape);
    emitInferenceTrace("ok");
    emitResponseTrace("ok");
    if (assembled !== null) {
      recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, assembled, prompt, completion, Date.now() - chatStart, "ok");
    }
    if (usage !== null) {
      return { totalTokens: usage, promptTokens: prompt, completionTokens: completion, cachedPromptTokens, canonicalModel: servedModel, ttftMs, ...timings };
    }
    // A usage frame without total_tokens still carries both counts: bill what was reported.
    if (prompt !== null && completion !== null) {
      return { totalTokens: prompt + completion, promptTokens: prompt, completionTokens: completion, cachedPromptTokens, canonicalModel: servedModel, ttftMs, ...timings };
    }
    // No usage frame: fall back to a conservative estimate (prompt + capped completion). An
    // owner's uplifted allowance is headroom, not observed output: bill the ordinary ceiling.
    const fallbackCompletion = reservationMaxTokens(cfg, parsed.model, effectiveMax, maxTokensTier(principal));
    return {
      totalTokens: promptEstimate + fallbackCompletion,
      promptTokens: promptEstimate,
      completionTokens: fallbackCompletion,
      canonicalModel: servedModel,
      ttftMs,
      ...timings,
    };
    }

    // ── Non-streaming path: buffer (so 404 normalization + usage read still work). ──
    // R6 (mid-body upstream reset): after a successful fetch() the upstream may still reset the
    // connection while we are reading the response body (upstream.text()). This surfaces as a
    // TypeError (UND_ERR_SOCKET / "terminated") — identical in kind to a pre-fetch connection
    // failure — and must be classified via classifyUpstreamError → 502 upstream_unavailable.
    // Without this guard the throw reaches the top-level handler as a generic 500, and lctx
    // carries no outcome, so the request_log row is wrong and C2 (credits=0) is only preserved
    // by accident (the spine's finally block reconciles to 0 anyway), but the client gets the
    // wrong error code. With the guard: distinct 502, outcome correctly set, ZERO_RESULT (C2).
    let text: string;
    try {
      text = await upstream.text();
    } catch (err) {
    // #22: a client disconnect while we buffer the (non-streaming) upstream body aborted the
    // upstream fetch — bill 0, record client_closed, and do NOT misclassify it as a timeout.
    if (clientAborted) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      // Recurrent poison-clear: a non-streaming abort can also interrupt a decode mid-write to the
      // recurrent SSM state — unload it (allow-listed + cooldown) so the next request is clean.
      poisonClearOnDisconnect(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs);
      emitInferenceTrace("client_closed");
      emitResponseTrace("client_closed");
      return ZERO_RESULT;
    }
    const kind = classifyUpstreamError(err);
    if (kind === null) throw err;
    const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds, connectionFailureReason(err));
    lctx.status = envelope.status;
    lctx.outcome = kind;
    lctx.errorClass = kind;
    emitInferenceTrace(kind);
    emitResponseTrace(kind);
    sendError(res, envelope);
    return ZERO_RESULT;
    }

  // An upstream ERROR response (Codex finding 1: this whole block is gated on `status >= 400`, so
  // a successful 2xx completion whose body legitimately contains the text "model not found" is
  // NEVER reclassified — only error responses are inspected, matching the streaming path).
  //   • 404 / "model not found" → uniform model_not_found (400).
  //   • #23: any other non-404 error → static 502; NEVER echo the upstream body verbatim (it can
  //     leak internal detail — file/model paths, host:port, stack-like text).
  // Either way charge NOTHING (billing invariant — no successful completion ⇒ no credit charge).
    if (upstream.status >= 400) {
    if (upstream.status === 404 || /model.*not.*found/i.test(text)) {
      lctx.errorClass = "model_not_found";
      emitInferenceTrace("bad_request");
      emitResponseTrace("bad_request");
      sendError(
        res,
        makeError("model_not_found", {
          param: "model",
          message: parsed.model
            ? `The model '${parsed.model}' does not exist or is not loaded.`
            : undefined,
        })
      );
      return modelNotFoundResult();
    }
    const clientError = classifyChatUpstreamClientError(upstream.status, text);
    if (clientError !== null) {
      const envelope = makeChatUpstreamClientErrorEnvelope(clientError);
      lctx.status = envelope.status;
      lctx.outcome = "bad_request";
      lctx.errorClass = clientError;
      emitInferenceTrace("bad_request");
      emitResponseTrace("bad_request");
      sendError(res, envelope);
      return { ...ZERO_RESULT, traceOutcome: "bad_request", traceErrorClass: clientError };
    }
    lctx.status = 502;
    lctx.outcome = "upstream_unavailable";
    lctx.errorClass = "upstream_unavailable";
    emitInferenceTrace("upstream_unavailable");
    emitResponseTrace("upstream_unavailable");
    sendError(res, makeError("upstream_unavailable", { upstreamReason: "backend_error" }));
    return ZERO_RESULT;
    }

  // INFER-343: the body's `model` must be the requested roster ID, a declared alias of it
  // (rewritten to the roster ID), or absent. Anything else is withheld and billed zero.
    const identity = reconcileCompletionIdentity(text, idSubject, cfg.servedModelAliases, cfg.servedModelIdentity);
    if (identity.kind === "mismatch_shadow") countShadowMismatch();
    if (identity.kind === "mismatch") {
      lctx.status = 502;
      lctx.outcome = "upstream_model_mismatch";
      lctx.errorClass = "upstream_model_mismatch";
      emitInferenceTrace("upstream_model_mismatch");
      emitResponseTrace("upstream_model_mismatch");
      sendError(res, makeError("upstream_model_mismatch"));
      return ZERO_RESULT;
    }
    text = identity.text;
    const emissions = deps.finishEmissions(lctx);
    if (emissions !== null) text = addEmissionsToBody(text, emissions);

  // 2xx success: forward the (identity-verified) upstream body.
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      ...(servedModelHeader !== null && identity.kind !== "mismatch_shadow"
        ? { "x-served-model": servedModelHeader }
        : {}),
    });
    res.end(text);

  // Reconcile real token usage from the upstream response when available.
    let timings: RequestTimings = EMPTY_TIMINGS;
    try {
    const json = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
      timings?: unknown;
    };
    timings = extractTimings(json.timings);
    // Fix #2 (non-streaming arm of the silent backstop): a non-streaming completion can also be a
    // degenerate "?????" body from a dirty recurrent buffer. The body is already on the wire
    // (res.end(text) above) so we cannot change it, but we still bill 0 (a garbage completion is
    // not a valid response — C2) and force a poison-clear so the NEXT request loads clean. Reuses
    // the same per-model cooldown state as the disconnect + streaming paths.
    const nsContent = json.choices?.[0]?.message?.content ?? "";
    if (watchdog !== null && nsContent !== "" && watchdog.feed(nsContent)) {
      lctx.status = 200;
      lctx.outcome = "degenerate";
      lctx.errorClass = "upstream_error";
      requestPoisonClear(parsed.model, cfg.recurrentModelIds, cfg.poisonClearCooldownMs, "degeneracy watchdog (non-streaming)");
      recordDegeneracyDetected(parsed.model);
      if (ownerLog) {
        recordOwnerChat(contentCapture, principal, parsed.model, reqMessages, nsContent, null, null, Date.now() - chatStart, "degenerate");
      }
      emitInferenceTrace("degenerate");
      emitResponseTrace("degenerate");
      return { ...ZERO_RESULT, ...timings };
    }
    const shape = new ChatCompletionShape();
    shape.feedBody(json.choices);
    recordCompletionShape(lctx, servedModel, shape);
    if (ownerLog) {
      recordOwnerChat(
        contentCapture,
        principal,
        parsed.model,
        reqMessages,
        json.choices?.[0]?.message?.content ?? "",
        json.usage?.prompt_tokens ?? null,
        json.usage?.completion_tokens ?? null,
        Date.now() - chatStart,
        "ok"
      );
    }
    const reportedPrompt = nonNegInt(json.usage?.prompt_tokens);
    const reportedCompletion = nonNegInt(json.usage?.completion_tokens);
    const reportedTotal =
      nonNegInt(json.usage?.total_tokens) ??
      (reportedPrompt !== null && reportedCompletion !== null ? reportedPrompt + reportedCompletion : null);
    if (reportedTotal !== null) {
      emitInferenceTrace("ok");
      emitResponseTrace("ok");
      return {
        totalTokens: reportedTotal,
        promptTokens: reportedPrompt,
        completionTokens: reportedCompletion,
        cachedPromptTokens: extractCachedPromptTokens(json.usage, json.timings),
        canonicalModel: servedModel,
        ttftMs: null,
        ...timings,
      };
    }
    } catch {
    // Non-JSON 2xx body — we cannot read real usage and there is no reliable completion
    // count, so charge only the prompt estimate (never the full effectiveMax reservation,
    // which would over-bill an unmetered response).
    emitInferenceTrace("ok");
    emitResponseTrace("ok");
    return {
      totalTokens: promptEstimate,
      promptTokens: promptEstimate,
      completionTokens: null,
      canonicalModel: servedModel,
      ttftMs: null,
    };
    }
    // 2xx JSON without a usage frame — fall back to the prompt-only estimate as well.
    emitInferenceTrace("ok");
    emitResponseTrace("ok");
    return {
      totalTokens: promptEstimate,
      promptTokens: promptEstimate,
      completionTokens: null,
      canonicalModel: servedModel,
      ttftMs: null,
      ...timings,
    };
  });
  } catch (err) {
    responseTraceThrew = true;
    throw err;
  } finally {
    emitResponseTrace(responseTraceThrew && lctx.outcome === "ok" ? "error" : lctx.outcome);
  }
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
  if (lctx.status === 502 && ["upstream_error", "upstream_unavailable"].includes(lctx.errorClass ?? "")) {
    failureBackoff?.recordFailure(parsed.model, "upstream_unavailable");
  } else if (lctx.status === 504 && lctx.errorClass === "upstream_timeout") {
    failureBackoff?.recordFailure(parsed.model, "upstream_timeout");
  } else if (lctx.status !== null && lctx.status >= 200 && lctx.status < 300 && lctx.outcome === "ok") {
    failureBackoff?.recordSuccess(parsed.model);
  }
  return true;
}
