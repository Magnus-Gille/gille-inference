import type { ServerResponse } from "node:http";
import type { HomeserverConfig } from "./config.js";
import type { EmbeddingMediaItem } from "./embedding-media.js";
import type { ApiEmissions } from "./energy.js";
import type { LogCtx, MeteredResult, PrincipalContext } from "./gateway.js";
import type { PublishedAttestation } from "./grant-only-models.js";
import type { HostMemoryAdmissionDeps } from "./host-memory-admission.js";
import { backendInit } from "./backend-fetch.js";
import {
  EMBEDDING_MODEL_ID,
  EmbeddingResponseError,
  isEmbeddingModel,
  validateAndShapeEmbeddingResponse,
  type EmbeddingRequest,
} from "./embedding-request.js";
import {
  classifyUpstreamError,
  makeError,
  projectUpstreamError,
  sendError,
} from "./errors.js";
import {
  EVAL_CPU_STOPPED,
  evalCpuIdentityHeaders,
  evalCpuMemoryRefusal,
  evalCpuRunning,
  evalCpuSocketPath,
  readEvalCpuKey,
} from "./eval-cpu-lane.js";
import { EmbeddingVideoProbeError, validateEmbeddingVideoBitstream } from "./embedding-video-probe.js";
import { grantOnlyDenied } from "./grant-only-models.js";
import {
  admitHostMemoryWithLease,
  dispatchHoldingLease,
  hostMemoryAdmissionActive,
  readHostMemory,
} from "./host-memory-admission.js";
import {
  isSystemOneDecisionModel,
  systemOneBillableTokens,
  systemOneModelContract,
  SystemOneResponseError,
  validateSystemOneResponse,
  type SystemOneRequest,
} from "./systemone-request.js";
import { currentTraceHeaders } from "./tracing.js";

/** Dependencies injected by `gateway.ts` into the SystemOne & Embedding proxy handlers. */
export interface UtilityHandlerDeps {
  sendJson: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  finishEmissions: (lctx: LogCtx) => ApiEmissions | null;
  readEvalAttestation: (cfg: HomeserverConfig, model: string) => PublishedAttestation | null;
}

const ZERO_RESULT: MeteredResult = { totalTokens: 0, promptTokens: null, completionTokens: null, canonicalModel: null, ttftMs: null };

function modelNotFoundResult(): MeteredResult {
  return {
    ...ZERO_RESULT,
    traceOutcome: "bad_request",
    traceErrorClass: "model_not_found",
  };
}

export function systemOneGranted(principal: PrincipalContext, modelId: string): boolean {
  return principal.systemOneModelAllowList.includes(modelId) ||
    principal.modelAllowList.includes(modelId) ||
    (principal.tier === "owner" && principal.modelAllowList.length === 0);
}

export function embeddingGranted(principal: PrincipalContext, modelId: string): boolean {
  // An empty guest chat allow-list does not grant a newly staged embedding model.
  return principal.embeddingModelAllowList.includes(modelId) || principal.modelAllowList.includes(modelId) ||
    (principal.tier === "owner" && principal.modelAllowList.length === 0);
}

export function modelVisibleInDiscovery(modelId: string, cfg: HomeserverConfig, principal: PrincipalContext): boolean {
  if (isEmbeddingModel(modelId)) {
    return cfg.embeddingModels.includes(modelId) && embeddingGranted(principal, modelId);
  }
  if (grantOnlyDenied(modelId, cfg.grantOnlyModels, principal.modelAllowList)) return false;
  if (!isSystemOneDecisionModel(modelId, cfg.systemOneModels)) return true;
  return cfg.systemOneModels.includes(modelId) && systemOneGranted(principal, modelId);
}

export async function embeddingSidecarInputModalities(cfg: HomeserverConfig, signal?: AbortSignal): Promise<string[] | null> {
  if (!cfg.embeddingModels.includes(EMBEDDING_MODEL_ID) || cfg.embeddingBaseUrl === "") return null;
  try {
    const response = await fetch(`${cfg.embeddingBaseUrl}/models`, {
      signal: signal ? AbortSignal.any([AbortSignal.timeout(2_000), signal]) : AbortSignal.timeout(2_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const payload = await response.json() as unknown;
    if (typeof payload !== "object" || payload === null ||
        !Array.isArray((payload as { data?: unknown }).data)) return null;
    const entry = (payload as { data: unknown[] }).data.find((candidate) =>
      typeof candidate === "object" && candidate !== null &&
      (candidate as { id?: unknown }).id === EMBEDDING_MODEL_ID);
    if (typeof entry !== "object" || entry === null) return null;
    const architecture = (entry as { architecture?: unknown }).architecture;
    const modalities = typeof architecture === "object" && architecture !== null
      ? (architecture as { input_modalities?: unknown }).input_modalities : undefined;
    // Older sidecars can omit capability metadata; treat that as text-only.
    return Array.isArray(modalities) && modalities.every((item) => typeof item === "string")
      ? modalities as string[] : ["text"];
  } catch {
    return null;
  }
}

export async function embeddingSidecarReady(cfg: HomeserverConfig, signal?: AbortSignal): Promise<boolean> {
  return await embeddingSidecarInputModalities(cfg, signal) !== null;
}

export async function embeddingMediaReady(cfg: HomeserverConfig, signal?: AbortSignal): Promise<boolean> {
  if (!cfg.embeddingMediaEnabled) return false;
  const modalities = await embeddingSidecarInputModalities(cfg, signal);
  return modalities !== null && ["image", "audio", "video"].every((item) => modalities.includes(item));
}

export const portalMediaSnapshots = new Map<string, {
  value: boolean; expiresAt: number; inFlight?: Promise<boolean>;
}>();

/** Keep public portal loads independent of a sidecar round trip while refreshing capability. */
export async function portalEmbeddingMediaReady(cfg: HomeserverConfig): Promise<boolean> {
  if (!cfg.embeddingMediaEnabled) return false;
  const key = cfg.embeddingBaseUrl;
  const cached = portalMediaSnapshots.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (cached?.inFlight) return await cached.inFlight;
  const inFlight = embeddingMediaReady(cfg).then((value) => {
    portalMediaSnapshots.set(key, { value, expiresAt: Date.now() + 10_000 });
    return value;
  });
  portalMediaSnapshots.set(key, { value: false, expiresAt: 0, inFlight });
  return await inFlight;
}

export async function handleEmbeddingProxy(
  request: EmbeddingRequest,
  res: ServerResponse,
  cfg: HomeserverConfig,
  lctx: LogCtx,
  deps: UtilityHandlerDeps,
): Promise<MeteredResult> {
  if (cfg.embeddingBaseUrl === "" || !cfg.embeddingModels.includes(request.model)) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "model_not_found";
    sendError(res, makeError("model_not_found", { param: "model" }));
    return modelNotFoundResult();
  }
  const clientGone = new AbortController();
  let clientAborted = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      clientGone.abort();
    }
  });
  try {
    const wrappedInput = Array.isArray(request.input) && typeof request.input[0] !== "string";
    if (!await embeddingSidecarReady(cfg, clientGone.signal) ||
        (wrappedInput && !await embeddingMediaReady(cfg, clientGone.signal))) {
      if (clientAborted) {
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        return ZERO_RESULT;
      }
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, makeError("upstream_unavailable"));
      return ZERO_RESULT;
    }
    if (wrappedInput) {
      try {
        await validateEmbeddingVideoBitstream(request.input as EmbeddingMediaItem[]);
      } catch (err) {
        if (!(err instanceof EmbeddingVideoProbeError)) throw err;
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(res, makeError("invalid_request_error", { param: "input",
          message: "Video bitstream validation failed." }));
        return ZERO_RESULT;
      }
    }
    const upstream = await fetch(`${cfg.embeddingBaseUrl}/embeddings`, backendInit({
      method: "POST",
      headers: { "content-type": "application/json", ...currentTraceHeaders() },
      body: JSON.stringify(request.upstreamBody),
      signal: AbortSignal.any([AbortSignal.timeout(cfg.callTimeoutMs), clientGone.signal]),
    }, cfg.callTimeoutMs));
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      const invalidInput = upstream.status === 400 || upstream.status === 413;
      const unknownModel = upstream.status === 404;
      lctx.status = invalidInput ? upstream.status : unknownModel ? 400 : 502;
      lctx.outcome = invalidInput || unknownModel ? "bad_request" : "upstream_unavailable";
      const code = unknownModel ? "model_not_found" : upstream.status === 413 ? "payload_too_large" :
        invalidInput ? "invalid_request_error" : "upstream_unavailable";
      lctx.errorClass = code;
      sendError(res, makeError(code));
      return ZERO_RESULT;
    }
    const shaped = validateAndShapeEmbeddingResponse(await upstream.json() as unknown, request);
    const emissions = deps.finishEmissions(lctx);
    deps.sendJson(res, 200, emissions === null
      ? shaped.body : { ...shaped.body, usage: { ...shaped.body.usage, emissions } });
    lctx.status = 200;
    lctx.outcome = "ok";
    return { totalTokens: shaped.inputTokens, promptTokens: shaped.inputTokens, completionTokens: 0,
      canonicalModel: request.model, ttftMs: null };
  } catch (err) {
    if (clientAborted) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      return ZERO_RESULT;
    }
    const kind = classifyUpstreamError(err);
    if (kind === null && !(err instanceof SyntaxError) && !(err instanceof EmbeddingResponseError)) throw err;
    const projectedKind = kind ?? "upstream_unavailable";
    const envelope = projectUpstreamError(projectedKind, cfg.busyRetryAfterSeconds);
    lctx.status = envelope.status;
    lctx.outcome = projectedKind;
    lctx.errorClass = projectedKind;
    sendError(res, envelope);
    return ZERO_RESULT;
  }
}

export async function handleSystemOneProxy(
  req: SystemOneRequest,
  res: ServerResponse,
  cfg: HomeserverConfig,
  lctx: LogCtx,
  memoryDeps: HostMemoryAdmissionDeps,
  deps: UtilityHandlerDeps,
): Promise<MeteredResult> {
  if (cfg.backend !== "llamaswap" || !cfg.systemOneModels.includes(req.model)) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "model_not_found";
    sendError(res, makeError("model_not_found", { param: "model" }));
    return modelNotFoundResult();
  }
  // INFER-597: a CPU eval-lane model has its own sidecar. It never starts a GPU model, so it takes
  // no start lease and no eviction credit; a free-memory floor refuses it on a full host instead.
  const evalSocket = evalCpuSocketPath(cfg.evalCpuModels ?? [], req.model);
  let evalKey: string | null = null;
  let evalAttestationBefore: PublishedAttestation | null = null;
  if (evalSocket !== null) {
    const read = await (memoryDeps.readMemory ?? readHostMemory)().catch(() => null);
    if (evalCpuMemoryRefusal(read?.ok === true ? read.memory : null, cfg.evalCpuMinAvailableBytes)) {
      lctx.status = 503;
      lctx.outcome = "memory_refused";
      lctx.errorClass = "m5_memory_busy";
      lctx.retryAfterS = cfg.busyRetryAfterSeconds;
      sendError(res, makeError("m5_memory_busy", {
        message: "The M5 has too little free memory for the CPU eval lane right now; retry later.",
        retryAfterSeconds: cfg.busyRetryAfterSeconds,
      }));
      return { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: "m5_memory_busy" };
    }
    // Only the gateway may use a sidecar: it presents the per-instance key; without one, refuse.
    evalKey = readEvalCpuKey(cfg.evalCpuKeyDir ?? "", req.model);
    if (evalKey === null) {
      const envelope = makeError("upstream_unavailable");
      lctx.status = envelope.status;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, envelope);
      return ZERO_RESULT;
    }
    // INFER-803: a stopped sidecar stays down until the owner starts it, so do not invite retries.
    if (!evalCpuRunning(evalSocket)) {
      const envelope = makeError("upstream_unavailable", {
        message: "This evaluation model is not running on the M5. Retrying will not help until the operator starts it.",
        upstreamReason: "connection_failed",
      });
      lctx.status = envelope.status;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = EVAL_CPU_STOPPED;
      sendError(res, envelope);
      return ZERO_RESULT;
    }
    // The build that will answer: read before dispatch and compared after (see below).
    evalAttestationBefore = deps.readEvalAttestation(cfg, req.model);
    // The close listener below is registered after this read; a caller that left meanwhile is
    // not dispatched or charged (the GPU path's check covers only active host-memory admission).
    if (res.destroyed && !res.writableEnded) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      return ZERO_RESULT;
    }
  }
  const { rejection: memoryRejection, lease: startLease } = evalSocket !== null
    ? { rejection: null, lease: null }
    : await admitHostMemoryWithLease(cfg.hostMemoryAdmission, req.model, memoryDeps, req.model);
  // A caller that left during the observation is not dispatched (the close listener below is
  // registered after this wait and a missed 'close' is not replayed).
  if (hostMemoryAdmissionActive(cfg.hostMemoryAdmission) && res.destroyed && !res.writableEnded) {
    startLease?.release();
    lctx.status = 499;
    lctx.outcome = "client_closed";
    lctx.errorClass = "client_closed";
    return ZERO_RESULT;
  }
  if (memoryRejection !== null) {
    lctx.status = 503;
    lctx.outcome = "memory_refused";
    lctx.errorClass = memoryRejection.code;
    if (memoryRejection.retryAfterSeconds !== null) lctx.retryAfterS = memoryRejection.retryAfterSeconds;
    sendError(res, makeError(memoryRejection.code, {
      message: memoryRejection.message,
      ...(memoryRejection.retryAfterSeconds !== null
        ? { retryAfterSeconds: memoryRejection.retryAfterSeconds }
        : {}),
    }));
    return { ...ZERO_RESULT, traceOutcome: "memory_refused", traceErrorClass: memoryRejection.code };
  }
  const clientGone = new AbortController();
  let clientAborted = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      clientGone.abort();
    }
  });
  try {
    // INFER-352: the backend's HTTP answer ends this request's start lease; a failed call keeps it.
    const upstream = await dispatchHoldingLease(startLease, () => fetch(evalSocket !== null ? "http://eval-cpu/v1/systemone" : `${cfg.lmStudioBaseUrl}/systemone`, backendInit({
      method: "POST",
      headers: { "content-type": "application/json", ...currentTraceHeaders(),
        ...(evalKey !== null ? { authorization: `Bearer ${evalKey}` } : {}) },
      body: JSON.stringify(req.body),
      signal: AbortSignal.any([AbortSignal.timeout(cfg.callTimeoutMs), clientGone.signal]),
      // INFER-597: the sidecar's UNIX socket, which only root and the gateway's group can reach.
    }, cfg.callTimeoutMs, evalSocket ?? undefined)));
    // Project a closed code only; never forward upstream messages or HTML.
    if (!upstream.ok) {
      // Only Clef's reviewed template (ubatch = ctx = contract) gives a 500 that can mean "input too large".
      const inspectable = upstream.status === 400 || (upstream.status === 500 && req.model === "clef-flash");
      const contextError = inspectable && await isSystemOneContextError(upstream, systemOneModelContract(req.model).contextTokens);
      if (!inspectable) await upstream.body?.cancel();
      const code = contextError ? "context_length_exceeded" : upstream.status === 404 ? "model_not_found" :
        upstream.status === 503 ? "server_busy" : upstream.status === 504 ? "upstream_timeout" : "upstream_unavailable";
      const envelope = makeError(code, code === "server_busy" || code === "upstream_timeout"
        ? {
          retryAfterSeconds: cfg.busyRetryAfterSeconds,
          ...(code === "server_busy" ? { busyReason: "upstream_busy" as const } : {}),
        } : {});
      lctx.status = envelope.status;
      lctx.outcome = contextError || upstream.status === 404 ? "bad_request" :
        code === "server_busy" ? "upstream_unavailable" : code;
      lctx.errorClass = code;
      sendError(res, envelope);
      return ZERO_RESULT;
    }
    const payload = await upstream.json() as unknown;
    const inputTokens = validateSystemOneResponse(payload, req);
    const billableTokens = systemOneBillableTokens(payload, req, inputTokens);
    if (evalSocket !== null) {
      // INFER-597: name the build that answered, from the root-owned attestation only, and only
      // when the same attestation stood before dispatch and after the answer: an upgrade replaces
      // it (removed before the restart, rewritten after checks), so a changed or missing one
      // means the answering generation is not proven and the build headers are left out.
      const after = deps.readEvalAttestation(cfg, req.model);
      const stable = after !== null && evalAttestationBefore !== null &&
        JSON.stringify(after) === JSON.stringify(evalAttestationBefore);
      for (const [name, value] of Object.entries(evalCpuIdentityHeaders(req.model, stable ? after : null))) res.setHeader(name, value);
    }
    deps.sendJson(res, 200, payload);
    lctx.status = 200;
    lctx.outcome = "ok";
    return { totalTokens: inputTokens, billableTokens, promptTokens: inputTokens, completionTokens: 0,
      canonicalModel: req.model, ttftMs: null };
  } catch (err) {
    if (clientAborted) {
      lctx.status = 499;
      lctx.outcome = "client_closed";
      lctx.errorClass = "client_closed";
      return ZERO_RESULT;
    }
    const kind = classifyUpstreamError(err);
    if (kind === null && !(err instanceof SyntaxError) && !(err instanceof SystemOneResponseError)) throw err;
    const projectedKind = kind ?? "upstream_unavailable";
    const envelope = projectUpstreamError(projectedKind, cfg.busyRetryAfterSeconds);
    lctx.status = envelope.status;
    lctx.outcome = projectedKind;
    lctx.errorClass = projectedKind;
    sendError(res, envelope);
    return ZERO_RESULT;
  }
}

// Pinned llama.cpp (d81235049384534c167caea52b85a694f6103d14, tools/server/server-context.cpp): when a task
// needs embeddings and the context has no memory module (can_split() is false: need_embd() &&
// !llama_get_memory), the prompt is checked against n_ubatch before n_ctx and rejected with HTTP 500
// server_error. Clef's reviewed template sets ubatch = ctx = the 8,192-token contract, so only that exact
// message, reporting more input tokens than the contract and a batch at least as large as the contract, is
// a caller-side overflow. Any other 500 stays a sanitized upstream failure; a runtime or template change
// that moves Clef to the split path falls back to the existing 400 exceed_context_size_error mapping or
// to 502, never to a false 400 (INFER-509).
export const LLAMA_UBATCH_OVERFLOW = /^input \((\d{1,9}) tokens\) is too large to process\. increase the physical batch size \(current batch size: (\d{1,9})\)$/;

export function isLlamaUbatchContextOverflow(error: { type?: unknown; message?: unknown } | undefined, contractTokens: number): boolean {
  if (error?.type !== "server_error" || typeof error.message !== "string") return false;
  const match = LLAMA_UBATCH_OVERFLOW.exec(error.message);
  if (!match) return false;
  // llama.cpp reports the whole task's tokens; Clef evaluates all questions in one shared prompt.
  const inputTokens = Number(match[1]), batchTokens = Number(match[2]);
  return inputTokens > contractTokens && batchTokens >= contractTokens;
}

export function isContextOverflowErrorBody(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; type?: unknown };
  return err.code === "context_length_exceeded" || err.type === "exceed_context_size_error";
}

export async function isSystemOneContextError(response: Response, contractTokens: number): Promise<boolean> {
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    await response.body?.cancel(); return false;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > 4096) { await reader.cancel(); return false; }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
    if (response.status === 500) return isLlamaUbatchContextOverflow(body?.error, contractTokens);
    // Pinned llama.cpp exposes the closed type for context overflows; native adapters use code.
    return isContextOverflowErrorBody(body?.error);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally { reader.releaseLock(); }
}
