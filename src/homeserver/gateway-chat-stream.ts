import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { ChatCompletionShape } from "./chat-completion-shape.js";
import { maxTokensTier, reservationMaxTokens, type HomeserverConfig } from "./config.js";
import type { ContentCapture } from "./content-capture.js";
import type { DegeneracyWatchdog } from "./degeneracy-watchdog.js";
import { EmissionsInjector, type ApiEmissions } from "./energy.js";
import { makeError } from "./errors.js";
import type { MeteredResult } from "./gateway.js";
import {
  parseTrailingCachedPromptTokens,
  parseTrailingTimings,
  parseTrailingUsage,
  parseTrailingUsageBreakdown,
  recordCompletionShape,
  recordOwnerChat,
  ZERO_RESULT,
} from "./gateway-chat-helpers.js";
import type { PrincipalContext } from "./gateway-principal.js";
import type { LogCtx } from "./gateway-telemetry.js";
import { recordDegeneracyDetected } from "./metrics.js";
import { poisonClearOnDisconnect, requestPoisonClear } from "./poison-clear.js";
import {
  ServedIdentityGuard,
  ServedIdentityMismatchError,
  type IdentitySubject,
} from "./served-model-identity.js";
import { sseKeepaliveFor } from "./sse-keepalive.js";
import { recordCompletedSpan } from "./tracing.js";

export interface ChatStreamContext {
  parsed: { model: string | null };
  cfg: HomeserverConfig;
  effectiveMax: number;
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
  upstreamCallStart: number;
  hasEnergyHandle: (lctx: LogCtx) => boolean;
  finishEmissions: (lctx: LogCtx) => ApiEmissions | null;
}

interface SseRelayState {
  tail: string;
  shape: ChatCompletionShape;
  assembled: string | null;
  ttftMs: number | null;
  streamFailed: boolean;
  identityMismatch: boolean;
  degenerate: boolean;
  frameBreak: string;
}

async function relayChatSseStream(
  upstreamBody: ReadableStream<Uint8Array>,
  res: ServerResponse,
  ctx: ChatStreamContext,
  watchdog: DegeneracyWatchdog | null,
  clientGone: AbortController,
): Promise<SseRelayState> {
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
  let assembled = ctx.ownerLog ? "" : null;
  // TTFT: the first COMPLETE SSE frame carrying non-empty delta content marks "first token". A
  // leading SSE comment / role-only frame is not content. Detection runs on whole buffered lines,
  // never on a raw TCP chunk — so a content frame split across chunks still records TTFT.
  let ttftMs: number | null = null;
  const degenerateGone = new AbortController();
  let degenerate = false;
  const nodeStream = Readable.fromWeb(upstreamBody as Parameters<typeof Readable.fromWeb>[0]);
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
        ttftMs = Date.now() - ctx.upstreamCallStart;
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
  const keepalive = sseKeepaliveFor(res);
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
      // response the client never received). The res 'close' handler in handleChatProxy aborts
      // clientGone → reject here so we stop reading and bill 0. Destroy the node stream to release
      // the upstream socket promptly. If clientGone already fired (or fires later), reject once.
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
      if (ctx.idSubject.kind !== "skip" && ctx.cfg.servedModelIdentity !== "off") {
        const guard = new ServedIdentityGuard(
          ctx.idSubject,
          ctx.cfg.servedModelAliases,
          ctx.cfg.servedModelIdentity,
          ctx.countShadowMismatch,
        );
        guard.on("error", (guardErr) => {
          nodeStream.destroy();
          reject(guardErr);
        });
        relay = nodeStream.pipe(guard);
      }
      if (ctx.hasEnergyHandle(ctx.lctx)) {
        const injector = new EmissionsInjector(() => ctx.finishEmissions(ctx.lctx));
        // After a cut the handler writes the last frame itself; nothing may follow it.
        detachInjector = () => { injector.unpipe(res); };
        relay = relay.pipe(injector);
      }
      relay.on("end", resolve);
      relay.pipe(res, { end: false });
      // Sees exactly the bytes the client gets, so a comment never lands inside an event.
      if (keepalive !== undefined) relay.on("data", (chunk: Buffer | string) => keepalive.observe(chunk));
    });
  } catch (relayErr) {
    detachInjector();
    if (relayErr instanceof ServedIdentityMismatchError) identityMismatch = true;
    else streamFailed = true;
  }
  keepalive?.stop();

  // The last line may lack a newline: account for it in TTFT, assembly and the watchdog before
  // the verdict. The response is still open, so a trip here can still tell the client to retry.
  if (sseBuf !== "") {
    const content = shape.feedSse(sseBuf);
    if (ttftMs === null && content !== "") ttftMs = Date.now() - ctx.upstreamCallStart;
    if (assembled !== null) assembled += content;
    if (watchdog !== null && !degenerate && content !== "" && watchdog.feed(content)) degenerate = true;
  }
  // INFER-640: a backend that dies behind llama-swap can close the relay cleanly. Without a finish
  // reason or a [DONE] marker the completion was cut off, and an error frame means it failed:
  // report both as stream_failed (billed zero), never as a finished, empty turn.
  if (!streamFailed && !identityMismatch && !degenerate && !shape.streamCompleted) streamFailed = true;
  // A cut can fall inside an SSE event; a terminal frame must then start an event of its own.
  const frameBreak = tail === "" || /\n\r?\n$/.test(tail) ? "" : tail.endsWith("\n") ? "\n" : "\n\n";

  return { tail, shape, assembled, ttftMs, streamFailed, identityMismatch, degenerate, frameBreak };
}

function finishFailedChatStream(
  res: ServerResponse,
  ctx: ChatStreamContext,
  state: SseRelayState,
  isClientAborted: () => boolean,
  emitInferenceTrace: (outcome: string) => void,
  emitResponseTrace: (outcome: string) => void,
): MeteredResult {
  const { lctx, cfg, parsed, contentCapture, principal, reqMessages, chatStart } = ctx;
  const { assembled, frameBreak, identityMismatch, degenerate } = state;
  let { streamFailed } = state;

  if (identityMismatch && !isClientAborted()) {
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

  if (streamFailed && isClientAborted()) {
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

function finishCompletedChatStream(
  res: ServerResponse,
  ctx: ChatStreamContext,
  state: SseRelayState,
  emitInferenceTrace: (outcome: string) => void,
  emitResponseTrace: (outcome: string) => void,
): MeteredResult {
  // Clean end: close the response we deliberately kept open above.
  if (!res.writableEnded) res.end();

  const { tail, shape, assembled, ttftMs } = state;
  const { lctx, cfg, parsed, effectiveMax, principal, promptEstimate, contentCapture, servedModel, reqMessages, chatStart, upstreamCallStart } = ctx;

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

export async function handleStreamingChatResponse(
  upstream: Response,
  res: ServerResponse,
  ctx: ChatStreamContext,
  watchdog: DegeneracyWatchdog | null,
  clientGone: AbortController,
  isClientAborted: () => boolean,
  emitInferenceTrace: (outcome: string) => void,
  emitResponseTrace: (outcome: string) => void,
): Promise<MeteredResult> {
  const keepalive = sseKeepaliveFor(res);
  if (!res.headersSent) {
    res.writeHead(upstream.status, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      ...(ctx.servedModelHeader !== null ? { "x-served-model": ctx.servedModelHeader } : {}),
    });
  }
  keepalive?.streaming();

  if (!upstream.body) {
    // L2 (billing invariant C2): no completion was produced — charge ZERO, not effectiveMax.
    // The old code returned totalTokens:effectiveMax here, billing a full request on a path
    // where NO tokens were ever generated. Returning ZERO_RESULT keeps C2 intact (a failed /
    // no-op response is never billed). Outcome is upstream_unavailable (the backend provided
    // an empty-body response — a backend fault, not a clean completion).
    ctx.lctx.status = 502;
    ctx.lctx.outcome = "upstream_unavailable";
    ctx.lctx.errorClass = "upstream_unavailable";
    emitInferenceTrace("upstream_unavailable");
    emitResponseTrace("upstream_unavailable");
    if (!keepalive?.failLate(makeError("upstream_unavailable"))) res.end();
    return ZERO_RESULT;
  }

  const state = await relayChatSseStream(upstream.body, res, ctx, watchdog, clientGone);
  if (state.identityMismatch || state.degenerate || state.streamFailed) {
    return finishFailedChatStream(res, ctx, state, isClientAborted, emitInferenceTrace, emitResponseTrace);
  }
  return finishCompletedChatStream(res, ctx, state, emitInferenceTrace, emitResponseTrace);
}
