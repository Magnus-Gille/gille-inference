import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { backendInit } from "./backend-fetch.js";
import { ChatCompletionShape } from "./chat-completion-shape.js";
import type { HomeserverConfig } from "./config.js";
import type { ContentCapture } from "./content-capture.js";
import { DegeneracyWatchdog } from "./degeneracy-watchdog.js";
import { addEmissionsToBody, type ApiEmissions } from "./energy.js";
import { classifyUpstreamError, connectionFailureReason, makeError, projectUpstreamError, sendError } from "./errors.js";
import type { MeteredResult, ParsedChatBody } from "./gateway.js";
import {
  classifyChatUpstreamClientError,
  EMPTY_TIMINGS,
  extractCachedPromptTokens,
  extractTimings,
  isUpstreamBusyStatus,
  makeChatUpstreamClientErrorEnvelope,
  modelNotFoundResult,
  nonNegInt,
  recordCompletionShape,
  recordOwnerChat,
  refuseUpstreamBusy,
  ZERO_RESULT,
  type RequestTimings,
} from "./gateway-chat-helpers.js";
import { handleStreamingChatResponse } from "./gateway-chat-stream.js";
import type { JsonSink } from "./gateway-http-utils.js";
import type { PrincipalContext } from "./gateway-principal.js";
import type { LogCtx } from "./gateway-telemetry.js";
import {
  admitHostMemoryWithLease,
  dispatchHoldingLease,
  hostMemoryAdmissionActive,
  type HostMemoryAdmissionDeps,
  type StartLease,
} from "./host-memory-admission.js";
import { recordDegeneracyDetected, recordServedModelMismatchShadow } from "./metrics.js";
import { runOrinChat } from "./nodes.js";
import { shouldCaptureOwnerContent } from "./owner-log.js";
import { poisonClearOnDisconnect, requestPoisonClear } from "./poison-clear.js";
import {
  identitySubject,
  reconcileCompletionIdentity,
  rosterIdentityOf,
  type IdentitySubject,
} from "./served-model-identity.js";
import { recordMessageTaskExposuresBestEffort } from "./task-exposure.js";
import { beginTraceSpan, currentTraceHeaders } from "./tracing.js";

export interface ChatProxyDeps {
  sendJson: (res: JsonSink, status: number, body: unknown, headers?: Record<string, string>) => void;
  traceErrorClassForOutcome: (outcome: string, errorClass: string | null) => string | undefined;
  hasEnergyHandle: (lctx: LogCtx) => boolean;
  finishEmissions: (lctx: LogCtx) => ApiEmissions | null;
}

type RunInferenceTrace = <T>(
  startedAtMs: number,
  fn: (emitInferenceTrace: (outcome: string) => void) => Promise<T>,
) => Promise<T>;

interface OrinChatContext {
  parsed: ParsedChatBody;
  cfg: HomeserverConfig;
  effectiveMax: number;
  lctx: LogCtx;
  principal: PrincipalContext;
  contentCapture: ContentCapture;
  servedModel: string | null;
  ownerExposure: boolean;
  ownerLog: boolean;
  reqMessages: unknown;
  chatStart: number;
}

interface NonStreamingChatContext {
  parsed: ParsedChatBody;
  cfg: HomeserverConfig;
  lctx: LogCtx;
  principal: PrincipalContext;
  promptEstimate: number;
  contentCapture: ContentCapture;
  servedModel: string | null;
  idSubject: IdentitySubject;
  servedModelHeader: string | null;
  countShadowMismatch: () => void;
  ownerLog: boolean;
  reqMessages: unknown;
  chatStart: number;
}

function buildUpstreamChatBody(parsed: ParsedChatBody, effectiveMax: number): Record<string, unknown> {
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
  return body;
}

async function handleOrinChatProxy(
  ctx: OrinChatContext,
  body: Record<string, unknown>,
  res: ServerResponse,
  deps: ChatProxyDeps,
  emitResponseTrace: (outcome: string) => void,
  runInferenceTrace: RunInferenceTrace,
): Promise<MeteredResult> {
  const { parsed, cfg, effectiveMax, lctx, principal, contentCapture, servedModel, ownerExposure, ownerLog, reqMessages, chatStart } = ctx;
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

async function admitChatHostMemory(
  parsedModel: string | null,
  res: ServerResponse,
  cfg: HomeserverConfig,
  lctx: LogCtx,
  memoryDeps: HostMemoryAdmissionDeps,
  emitResponseTrace: (outcome: string) => void,
): Promise<{ admitted: true; lease: StartLease | null } | { admitted: false; result: MeteredResult }> {
  // #350: whole-host memory admission, immediately before the M5 upstream call (the Orin branch
  // above never reaches llama-swap). A refusal never reaches upstream and returns ZERO_RESULT, so
  // the spine releases the admission slot and reconciles credits/quota to 0 like any failed call.
  // The raw requested model string is what llama-swap would start, so it is what we check.
  if (parsedModel === null) {
    return { admitted: true, lease: null };
  }
  const admission = await admitHostMemoryWithLease(cfg.hostMemoryAdmission, parsedModel, memoryDeps, lctx.model);
  const memoryRejection = admission.rejection;
  const startLease = admission.lease;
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
    return { admitted: false, result: ZERO_RESULT };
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
    return {
      admitted: false,
      result: { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: memoryRejection.code },
    };
  }
  return { admitted: true, lease: startLease };
}

function handleUpstreamTransportError(
  err: unknown,
  parsedModel: string | null,
  res: ServerResponse,
  cfg: HomeserverConfig,
  lctx: LogCtx,
  isClientAborted: () => boolean,
  emitInferenceTrace: (outcome: string) => void,
  emitResponseTrace: (outcome: string) => void,
): MeteredResult {
  // #22: a client disconnect during fetch or body read — bill 0, record a distinct outcome, and
  // do NOT misclassify it as an upstream timeout. The client is gone, so the envelope is moot.
  if (isClientAborted()) {
    lctx.status = 499;
    lctx.outcome = "client_closed";
    lctx.errorClass = "client_closed";
    // Recurrent poison-clear: the abrupt disconnect may have interrupted a decode mid-write to a
    // hybrid recurrent model's SSM state — unload it (allow-listed + cooldown) so the next request
    // loads a clean model instead of inheriting a dirty seed.
    poisonClearOnDisconnect(parsedModel, cfg.recurrentModelIds, cfg.poisonClearCooldownMs);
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

function handleUpstreamErrorStatus(
  status: number,
  text: string,
  parsedModel: string | null,
  res: ServerResponse,
  lctx: LogCtx,
  emitInferenceTrace: (outcome: string) => void,
  emitResponseTrace: (outcome: string) => void,
): MeteredResult {
  if (status === 404 || /model.*not.*found/i.test(text)) {
    lctx.errorClass = "model_not_found";
    emitInferenceTrace("bad_request");
    emitResponseTrace("bad_request");
    sendError(
      res,
      makeError("model_not_found", {
        param: "model",
        message: parsedModel
          ? `The model '${parsedModel}' does not exist or is not loaded.`
          : undefined,
      })
    );
    return modelNotFoundResult();
  }
  const clientError = classifyChatUpstreamClientError(status, text);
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

async function handleNonStreamingChatResponse(
  upstream: Response,
  res: ServerResponse,
  ctx: NonStreamingChatContext,
  watchdog: DegeneracyWatchdog | null,
  deps: ChatProxyDeps,
  isClientAborted: () => boolean,
  emitInferenceTrace: (outcome: string) => void,
  emitResponseTrace: (outcome: string) => void,
): Promise<MeteredResult> {
  const { parsed, cfg, lctx, principal, promptEstimate, contentCapture, servedModel, idSubject, servedModelHeader, countShadowMismatch, ownerLog, reqMessages, chatStart } = ctx;

  // ── Non-streaming path: buffer (so 404 normalization + usage read still work). ──
  // R6 (mid-body upstream reset): after a successful fetch() the upstream may still reset the
  // connection while we are reading the response body (upstream.text()). This surfaces as a
  // TypeError (UND_ERR_SOCKET / "terminated") — identical in kind to a pre-fetch connection
  // failure — and must be classified via classifyUpstreamError → 502 upstream_unavailable.
  let text: string;
  try {
    text = await upstream.text();
  } catch (err) {
    return handleUpstreamTransportError(err, parsed.model, res, cfg, lctx, isClientAborted, emitInferenceTrace, emitResponseTrace);
  }

  // An upstream ERROR response (Codex finding 1: this whole block is gated on `status >= 400`, so
  // a successful 2xx completion whose body legitimately contains the text "model not found" is
  // NEVER reclassified — only error responses are inspected, matching the streaming path).
  if (upstream.status >= 400) {
    return handleUpstreamErrorStatus(upstream.status, text, parsed.model, res, lctx, emitInferenceTrace, emitResponseTrace);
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
  // Create the response span in the handler's enclosing request-phase context.
  // Finishing it from inside the inference callback must not re-parent it
  // beneath inference: response covers the whole handler and can start before
  // the upstream call.
  const responseTrace = beginTraceSpan("response", {}, {
    surface: "gateway",
    startedAtMs: chatStart,
  });
  let responseTraceThrew = false;
  const emitResponseTrace = (outcome: string): void => {
    responseTrace.finish({
      endedAtMs: Date.now(),
      outcome,
      errorClass: deps.traceErrorClassForOutcome(outcome, lctx.errorClass),
    });
  };
  const runInferenceTrace: RunInferenceTrace = async (startedAtMs, fn) => {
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
    const body = buildUpstreamChatBody(parsed, effectiveMax);

    // The Orin's Ollama exposes native /api/chat rather than its optional OpenAI shim. Adapt the
    // single non-streaming result here so callers retain the gateway's OpenAI-compatible contract.
    // Streaming remains M5-only for now: inventing SSE usage/finish semantics would make quota and
    // TTFT accounting dishonest. Hugin's small Orin lanes are bounded leaf tasks, not chat streams.
    if (lctx.node === "orin") {
      return await handleOrinChatProxy(
        { parsed, cfg, effectiveMax, lctx, principal, contentCapture, servedModel, ownerExposure, ownerLog, reqMessages, chatStart },
        body,
        res,
        deps,
        emitResponseTrace,
        runInferenceTrace,
      );
    }

    const memoryAdmission = await admitChatHostMemory(parsed.model, res, cfg, lctx, memoryDeps, emitResponseTrace);
    if (!memoryAdmission.admitted) return memoryAdmission.result;
    const startLease = memoryAdmission.lease;

    // TTFT clock: ms from the upstream call start to the first CONTENT chunk we receive (streaming).
    const upstreamCallStart = Date.now();
    // #22: wire a client-disconnect AbortController into the upstream fetch signal. If the client
    // goes away (closes the connection before we finish), we abort the upstream fetch so the GPU
    // generation is CANCELLED (not left running to completion, wasted) and the call is billed 0.
    // `clientAborted` disambiguates this from the AbortSignal.timeout firing — classifyUpstreamError
    // maps BOTH to AbortError, but a client-close must NOT be mislabeled as an upstream_timeout (504).
    const clientGone = new AbortController();
    let clientAborted = false;
    const isClientAborted = (): boolean => clientAborted;
    // Fix #2 (silent backstop): for a recurrent model, watch the decoded SSE content for a degenerate
    // single-token "?????" run that an EARLIER disconnect seeded into the recurrent buffer (THIS request
    // sees no disconnect, so the disconnect-keyed poison-clear never fires). On a trip we abort the
    // stream like an upstream failure and force a poison-clear. null for full-attention models (immune)
    // or when the threshold is 0 (disabled).
    const watchdog =
      cfg.degeneracyRunThreshold > 0 && parsed.model !== null && cfg.recurrentModelIds.includes(parsed.model)
        ? new DegeneracyWatchdog(cfg.degeneracyRunThreshold)
        : null;
    res.on("close", () => {
      // 'close' also fires on a normal end after res.end(); only treat an UNFINISHED response as a
      // client disconnect. Abort once.
      if (!res.writableEnded && !clientAborted) {
        clientAborted = true;
        clientGone.abort();
      }
    });

    // R6 (graceful degradation): map upstream fetch failures to distinct OpenAI-shaped envelopes
    // (502 upstream_unavailable / 504 upstream_timeout) and ZERO_RESULT to keep billing invariant C2.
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
        return handleUpstreamTransportError(err, parsed.model, res, cfg, lctx, isClientAborted, emitInferenceTrace, emitResponseTrace);
      }

      // INFER-640: the status alone decides "busy". The body is dropped unread, so neither its wording
      // nor a reset while reading it can turn a busy answer into another error.
      if (isUpstreamBusyStatus(upstream.status)) {
        // A body that already failed rejects its cancel; the answer does not depend on it.
        void upstream.body?.cancel().catch(() => undefined);
        return refuseUpstreamBusy(res, cfg, lctx, emitInferenceTrace, emitResponseTrace);
      }

      // ── Streaming path: pipe bytes straight through, never buffer. ──
      if (parsed.stream) {
        // A streaming 404/error from upstream still arrives as a stream; if the status is an
        // error we surface the uniform envelope (the body is small in that case).
        if (upstream.status >= 400) {
          const text = await upstream.text();
          return handleUpstreamErrorStatus(upstream.status, text, parsed.model, res, lctx, emitInferenceTrace, emitResponseTrace);
        }
        return await handleStreamingChatResponse(
          upstream,
          res,
          {
            parsed,
            cfg,
            effectiveMax,
            lctx,
            principal,
            promptEstimate,
            contentCapture,
            servedModel,
            idSubject,
            servedModelHeader,
            countShadowMismatch,
            ownerLog,
            reqMessages,
            chatStart,
            upstreamCallStart,
            hasEnergyHandle: deps.hasEnergyHandle,
            finishEmissions: deps.finishEmissions,
          },
          watchdog,
          clientGone,
          isClientAborted,
          emitInferenceTrace,
          emitResponseTrace,
        );
      }

      return await handleNonStreamingChatResponse(
        upstream,
        res,
        {
          parsed,
          cfg,
          lctx,
          principal,
          promptEstimate,
          contentCapture,
          servedModel,
          idSubject,
          servedModelHeader,
          countShadowMismatch,
          ownerLog,
          reqMessages,
          chatStart,
        },
        watchdog,
        deps,
        isClientAborted,
        emitInferenceTrace,
        emitResponseTrace,
      );
    });
  } catch (err) {
    responseTraceThrew = true;
    throw err;
  } finally {
    emitResponseTrace(responseTraceThrew && lctx.outcome === "ok" ? "error" : lctx.outcome);
  }
}
