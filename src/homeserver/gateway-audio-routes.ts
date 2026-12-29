import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { AdmissionController, AdmissionRejected, type Lane } from "./admission.js";
import { AudioUploadAdmission } from "./audio-upload-admission.js";
import { backendInit } from "./backend-fetch.js";
import type { HomeserverConfig } from "./config.js";
import {
  classifyUpstreamError,
  makeError,
  projectUpstreamError,
  sendError,
  toBusyReason,
} from "./errors.js";
import type {
  BoundedJsonBodyResult,
  LogCtx,
  MeteredResult,
  PrincipalContext,
} from "./gateway.js";
import { lookupActiveKeyByAlias, reconcileCredits, reserveCredits } from "./keystore.js";
import {
  inflightInc,
  recordAdmissionRejection,
  recordAudioSeconds,
  recordRateLimited,
} from "./metrics.js";
import { parseMultipart } from "./multipart.js";
import { recordOwnerRequest, shouldCaptureOwnerContent } from "./owner-log.js";
import { checkQuota, recordUsage, type QuotaReservation } from "./quota.js";
import { describeQuotaFailure } from "./quota-error.js";
import {
  SPEECH_MAX_BODY_BYTES,
  SPEECH_MAX_INFLIGHT,
  SPEECH_MODEL,
  SPEECH_TIMEOUT_MS,
  SpeechBackendError,
  parseSpeechRequest,
  synthesizeSpeech,
} from "./speech.js";

export interface AudioRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  cfg: HomeserverConfig;
  controller: AdmissionController;
  path: string;
  method: string;
  principal: PrincipalContext;
  lctx: LogCtx;
  readBuffer: (req: IncomingMessage, maxBytes?: number, idleMs?: number) => Promise<Buffer>;
  isBodyTooLargeError: (err: unknown) => boolean;
  readBoundedJsonBody: (req: IncomingMessage, maxBytes: number) => Promise<BoundedJsonBodyResult>;
  sendBoundedJsonBodyError: (
    failure: Extract<BoundedJsonBodyResult, { ok: false }>,
    res: ServerResponse,
    lctx: LogCtx,
  ) => void;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  extractOwnerClientLabel: (headers: IncomingHttpHeaders, tier: string) => string | null;
  keyInflight: (alias: string) => number;
  incInflight: (alias: string) => void;
  startEnergy: (lctx: LogCtx) => void;
  settlePostAdmissionUsage: (input: {
    release: () => void;
    principal: Pick<PrincipalContext, "alias" | "tier" | "keyHash">;
    node?: "m5" | "orin";
    quotaUsage: number;
    quotaReservation: QuotaReservation;
    creditReserved: boolean;
    reservedCredits: number;
    actualCredits: number;
  }) => void;
  admitAndMeterLogged: (
    res: ServerResponse,
    controller: AdmissionController,
    principal: PrincipalContext,
    requestedModel: string | null,
    estTokens: number,
    lctx: LogCtx,
    handler: () => Promise<MeteredResult>,
    surface?: "chat" | "systemone" | "embedding",
    admissionRoute?: string,
    client?: string | null,
  ) => Promise<void>;
}

const ZERO_RESULT: MeteredResult = {
  totalTokens: 0,
  promptTokens: null,
  completionTokens: null,
  canonicalModel: null,
  ttftMs: null,
};

// Audio multipart bodies are buffered before GPU admission, so they need a separate bounded
// process-wide gate. This is deliberately independent of the GPU slot budget.
const audioUploadAdmission = new AudioUploadAdmission();

const speechLaneControllers = new WeakMap<AdmissionController, AdmissionController>();
/** INFER-706: speech has its own CPU slots and, like the eval lane, follows the maintenance fence. */
function speechLaneController(controller: AdmissionController, cfg: HomeserverConfig): AdmissionController {
  let lane = speechLaneControllers.get(controller);
  if (lane === undefined) {
    lane = new AdmissionController({
      laneName: "speech",
      maxInflight: SPEECH_MAX_INFLIGHT,
      ownerQueueMaxMs: Math.min(cfg.ownerQueueMaxMs, 30_000),
      retryAfterAtCapSeconds: cfg.busyRetryAfterSeconds,
      maintenanceRetryAfterSeconds: cfg.maintenanceRetryAfterSeconds,
      maintenanceSource: controller,
    });
    speechLaneControllers.set(controller, lane);
  }
  return lane;
}

// ─── Speech-to-text (OpenAI /v1/audio/transcriptions) ─────────────────────────────────

/** The single whisper model the backend serves. Accepted client aliases all map to it. */
export const WHISPER_MODEL = "whisper-1";
const WHISPER_ALIASES = new Set(["whisper-1", "kb-whisper-large", "whisper"]);
/**
 * Optional second speech-to-text model (INFER-610): Klang Pianissimo, Swedish-only, ONNX on the
 * CPU behind HOMESERVER_PIANISSIMO_URL. Selected only by this exact id; offered only when the
 * sidecar URL is configured.
 */
export const PIANISSIMO_MODEL = "pianissimo-sv";

export function transcriptionModelsFor(cfg: HomeserverConfig): string[] {
  return cfg.pianissimoUrl !== "" ? [WHISPER_MODEL, PIANISSIMO_MODEL] : [WHISPER_MODEL];
}

/** Backend verbose_json response shape (we always request verbose_json so `duration` is present). */
interface WhisperVerbose {
  task?: string;
  language?: string;
  duration?: number;
  text?: string;
  segments?: unknown[];
}

/**
 * Handle POST /v1/audio/transcriptions.
 *
 * Flow (mirrors the chat metered path's invariants, with a post-hoc audio-seconds cost):
 *   1. credit gate — refuse a key already over its lifetime cap (402) BEFORE transcribing.
 *   2. admission — acquire a GPU slot (owner preempts guest), same as chat.
 *   3. forward the audio to whisper-server as multipart, ALWAYS asking for verbose_json.
 *   4. meter by audio-seconds: cost = ceil(duration) * audioCreditsPerSecond, debited POST-HOC
 *      (the real cost is unknown until the backend returns duration). A failed upstream call
 *      charges 0 (billing invariant).
 *   5. owner-log the transcript ONLY under the owner guard; never log a guest's transcript, and
 *      never write the transcript to request_log / metrics (content-blind).
 *   6. return the client's requested response_format (json | verbose_json | text).
 *
 * lctx is populated directly here (this route does NOT go through admitAndMeterLogged): totalTokens
 * carries the audio SECONDS (a numeric, content-blind field) and creditsCharged the real cost.
 */
async function handleAudioTranscription(deps: AudioRouteDeps): Promise<void> {
  const { req, res, cfg, controller, principal, lctx } = deps;
  // Enforce authorization before accepting even a single multipart body byte: a restricted key
  // must be allowed at least one offered transcription model. The exact model is re-checked once
  // the multipart `model` field is known.
  if (
    principal.modelAllowList.length > 0 &&
    !transcriptionModelsFor(cfg).some((m) => principal.modelAllowList.includes(m))
  ) {
    res.setHeader("Connection", "close");
    req.resume();
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "model_not_allowed";
    lctx.admission = "n/a";
    sendError(res, makeError("model_not_allowed", {
      param: "model",
      message: `Your API key is not permitted to use model '${WHISPER_MODEL}'.`,
    }));
    return;
  }

  const releaseUpload = audioUploadAdmission.acquire(principal.alias, principal.tier, principal.maxParallel);
  if (releaseUpload === null) {
    // Do not drain an unbounded request indefinitely; tell the client this connection is closing
    // after the bounded, content-blind busy response. No body bytes are retained by the gateway.
    res.setHeader("Connection", "close");
    req.resume();
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "server_busy";
    lctx.retryAfterS = cfg.busyRetryAfterSeconds;
    lctx.admission = "busy";
    recordAdmissionRejection(principal.tier);
    controller.recordRejection("lane_busy");
    sendError(res, makeError("server_busy", { retryAfterSeconds: cfg.busyRetryAfterSeconds, busyReason: "lane_busy" }));
    return;
  }
  try {
    await handleAudioTranscriptionAdmitted(deps);
  } finally {
    releaseUpload();
  }
}

async function handleAudioTranscriptionAdmitted(deps: AudioRouteDeps): Promise<void> {
  const {
    req,
    res,
    cfg,
    controller,
    principal,
    lctx,
    readBuffer,
    isBodyTooLargeError,
    sendJson,
    extractOwnerClientLabel,
    keyInflight,
    incInflight,
    startEnergy,
    settlePostAdmissionUsage,
  } = deps;
  // Parse the incoming OpenAI multipart body (binary-safe). Hardened (DoS): an oversized upload is
  // rejected EARLY (413, on the declared Content-Length when present — before buffering) and the
  // read carries an idle/socket timeout so a slow-loris client cannot hold the connection open.
  const contentType = String(req.headers["content-type"] ?? "");
  let body: Buffer;
  try {
    body = await readBuffer(req, cfg.audioMaxBytes, cfg.audioReadIdleMs);
  } catch (err) {
    if (isBodyTooLargeError(err)) {
      // Map an oversized body to 413 payload_too_large (NOT a generic 400).
      lctx.status = 413;
      lctx.outcome = "payload_too_large";
      lctx.errorClass = "payload_too_large";
      sendError(res, makeError("payload_too_large", { message: "The uploaded audio file is too large." }));
      return;
    }
    // A read timeout / socket error — treat as a bad request (the body never fully arrived).
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { message: "Could not read the request body." }));
    return;
  }

  let parsed;
  try {
    parsed = parseMultipart(body, contentType);
  } catch {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(
      res,
      makeError("invalid_request_error", { message: "Expected a multipart/form-data body with an audio 'file'." })
    );
    return;
  }

  const file = parsed.files.find((f) => f.name === "file") ?? parsed.files[0];
  if (!file) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(
      res,
      makeError("invalid_request_error", { param: "file", message: "An audio 'file' part is required." })
    );
    return;
  }

  // Model: accept any whisper alias (all map to the single backend model). Canonicalize for the
  // log label and the allow-list check; the client's raw value is never used as a label.
  const requestedModelRaw = typeof parsed.fields["model"] === "string" ? parsed.fields["model"] : null;
  if (requestedModelRaw === PIANISSIMO_MODEL && cfg.pianissimoUrl === "") {
    lctx.model = PIANISSIMO_MODEL;
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "model_not_found";
    sendError(res, makeError("model_not_found", {
      param: "model",
      message: `The model '${PIANISSIMO_MODEL}' is not available on this gateway.`,
    }));
    return;
  }
  const usePianissimo = requestedModelRaw === PIANISSIMO_MODEL;
  // The backend model actually used: Pianissimo only by its exact id; everything else keeps the
  // historical behaviour of routing to the single Whisper backend.
  const backendModel = usePianissimo ? PIANISSIMO_MODEL : WHISPER_MODEL;
  const backendUrl = usePianissimo ? cfg.pianissimoUrl : cfg.whisperUrl;
  const requestedModel = usePianissimo
    ? PIANISSIMO_MODEL
    : requestedModelRaw && WHISPER_ALIASES.has(requestedModelRaw)
      ? WHISPER_MODEL
      : requestedModelRaw;
  lctx.model = backendModel;

  // Per-key allow-list (consistent with chat): empty list = allowed. A non-empty list must include
  // the requested whisper model (or the canonical WHISPER_MODEL when no model was specified).
  if (principal.modelAllowList.length > 0) {
    const candidate = requestedModel ?? backendModel;
    if (!principal.modelAllowList.includes(candidate)) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "model_not_allowed";
      sendError(
        res,
        makeError("model_not_allowed", {
          param: "model",
          message: `Your API key is not permitted to use model '${candidate}'.`,
        })
      );
      return;
    }
  }

  const responseFormat =
    typeof parsed.fields["response_format"] === "string" ? parsed.fields["response_format"] : "json";
  const language =
    typeof parsed.fields["language"] === "string" && parsed.fields["language"].trim() !== ""
      ? parsed.fields["language"].trim()
      : cfg.audioDefaultLanguage;

  // Pianissimo is Swedish-only: refuse another explicit language up front with a clean 400 instead
  // of letting the sidecar's refusal surface as a 502 backend fault.
  if (usePianissimo && !["sv", "auto"].includes(language.toLowerCase())) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", {
      param: "language",
      message: `The model '${PIANISSIMO_MODEL}' only transcribes Swedish (language "sv").`,
    }));
    return;
  }

  // Validate/clamp the optional `temperature` BEFORE forwarding (cheap LOW). OpenAI's whisper
  // temperature is in [0, 1]; an out-of-range or non-numeric value is a clean 400 rather than a
  // value silently passed to the backend. Absent → leave it unset (backend default).
  const temperatureRaw = typeof parsed.fields["temperature"] === "string" ? parsed.fields["temperature"] : null;
  let temperature: number | null = null;
  if (temperatureRaw !== null) {
    const t = Number(temperatureRaw);
    if (!Number.isFinite(t) || t < 0 || t > 1) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", {
          param: "temperature",
          message: "temperature must be a number in the range [0, 1].",
        })
      );
      return;
    }
    temperature = t;
  }

  // ── Abuse control: mirror the chat metered path's discipline (reserve→reconcile + quota). ──
  //
  // The real cost is unknown until the backend returns `duration`, but we must NOT let that turn
  // into either an overdraft (HIGH) or a free ride (the zero-duration / TOCTOU MEDIUMs). So we take
  // the WORST CASE up-front: reserve ceil(audioMaxSeconds) * rate atomically against the lifetime
  // credit cap, exactly as the chat path reserves its token estimate. If the key cannot cover the
  // worst case the request is refused 402 BEFORE any transcription runs (this closes the TOCTOU and
  // the overdraft). After the backend responds we reconcile DOWN to the real audio-seconds cost.
  const worstCaseSeconds = Math.ceil(cfg.audioMaxSeconds);
  const worstCaseCost = worstCaseSeconds * cfg.audioCreditsPerSecond;
  let creditReserved = false;
  if (principal.keyHash !== null && principal.creditLimit > 0) {
    if (!reserveCredits(principal.keyHash, worstCaseCost).ok) {
      lctx.status = 402;
      lctx.outcome = "credits_exhausted";
      lctx.errorClass = "credits_exhausted";
      sendError(res, makeError("credits_exhausted"));
      return;
    }
    creditReserved = true;
  }
  // Unwind the credit reservation on any pre-transcription rejection below. Idempotent.
  const releaseReserve = (): void => {
    if (creditReserved) {
      reconcileCredits(principal.keyHash!, worstCaseCost, 0);
      creditReserved = false;
    }
  };

  // RPM / TPM / daily quota — the audio route must not bypass per-key rate limits (mirror chat).
  // We meter the WORST-CASE audio-seconds against TPM (the chat path's "estimate"); recordUsage()
  // reconciles down to the real seconds after the call. A reservation handle reconciles the exact
  // admitted event under concurrency, exactly as chat does.
  const quotaEst = worstCaseSeconds;
  const q = checkQuota(principal.alias, principal.limits, quotaEst);
  if (!q.ok) {
    releaseReserve();
    const failure = describeQuotaFailure(q, quotaEst, principal, "audio_seconds");
    lctx.status = 429;
    lctx.outcome = "rate_limited";
    lctx.errorClass = "rate_limit_exceeded";
    lctx.retryAfterS = q.retryAfterSeconds;
    lctx.admission = "n/a";
    recordRateLimited("quota");
    sendError(
      res,
      makeError("rate_limit_exceeded", {
        retryAfterSeconds: q.retryAfterSeconds,
        message: failure.message,
        quota: failure.quota,
        rateLimit: failure.rateLimit,
      })
    );
    return;
  }

  // Admission: a transcription is GPU work, so it shares the chat lane budget (owner preempts guest).
  const admitStart = Date.now();
  let release: () => void;
  try {
    release = await controller.acquire({
      lane: principal.tier as Lane,
      requestedModel: backendModel,
      keyMaxParallel: principal.maxParallel,
      keyInflight: keyInflight(principal.alias),
      keyId: principal.alias,
      route: "audio",
      client: extractOwnerClientLabel(req.headers, principal.tier),
      ...(principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}),
    });
    const waited = Date.now() - admitStart;
    lctx.queueWaitMs = waited > 5 ? waited : null;
    lctx.admission = "admitted";
    startEnergy(lctx);
  } catch (err) {
    if (err instanceof AdmissionRejected) {
      releaseReserve();
      // Roll back the quota reservation — a request rejected at admission never ran.
      recordUsage(principal.alias, 0, Date.now(), q.reservation);
      lctx.status = 503;
      lctx.outcome = "busy";
      lctx.errorClass = "server_busy";
      lctx.retryAfterS = err.retryAfterSeconds;
      lctx.admission = "busy";
      recordAdmissionRejection(principal.tier);
      sendError(res, makeError("server_busy", { message: err.clientMessage, retryAfterSeconds: err.retryAfterSeconds, busyReason: toBusyReason(err.reason) }));
      return;
    }
    releaseReserve();
    recordUsage(principal.alias, 0, Date.now(), q.reservation);
    throw err;
  }

  incInflight(principal.alias);
  inflightInc(principal.tier);
  const callStart = Date.now();
  // Reconciliation accumulators. Default to 0 so EVERY early-return failure path below (upstream
  // down/timeout, non-2xx, non-JSON) results in a FULL REFUND: the finally block reconciles the
  // credit reservation and the quota reservation to 0 — a failed call is never billed (mirrors the
  // chat path's C2 invariant; keeps the existing "0 charge on upstream failure" tests green). The
  // success path overwrites these with the real audio-seconds cost (or the clamped worst case on a
  // bogus/over-cap duration FAULT — never 0 on a 2xx).
  let actualSeconds = 0;
  let actualCost = 0;
  try {
    // Forward to whisper-server. ALWAYS request verbose_json so the backend returns the top-level
    // `duration` (full audio length in seconds) we meter on — regardless of what the client asked.
    const form = new FormData();
    // Copy the file bytes into a fresh ArrayBuffer-backed Uint8Array — a valid BlobPart whose
    // backing buffer is statically known to be ArrayBuffer (not SharedArrayBuffer), and binary-safe.
    const fileBytes = Uint8Array.from(file.data);
    form.append("file", new Blob([fileBytes], { type: file.contentType ?? "application/octet-stream" }), file.filename ?? "audio");
    form.append("response_format", "verbose_json");
    form.append("language", language);
    // Forward the validated/clamped temperature (already range-checked above) — never the raw field.
    if (temperature !== null) form.append("temperature", String(temperature));
    if (typeof parsed.fields["prompt"] === "string") form.append("prompt", parsed.fields["prompt"]);

    let upstream: Response;
    try {
      upstream = await fetch(`${backendUrl}/inference`, backendInit({
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(cfg.callTimeoutMs),
      }, cfg.callTimeoutMs));
    } catch (err) {
      // Graceful degradation: reuse the same envelopes/outcomes as the chat path. Charge 0.
      const kind = classifyUpstreamError(err);
      if (kind === null) throw err;
      const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds);
      lctx.status = envelope.status;
      lctx.outcome = kind;
      lctx.errorClass = kind;
      sendError(res, envelope);
      return;
    }

    let text: string;
    try {
      text = await upstream.text();
    } catch (err) {
      const kind = classifyUpstreamError(err);
      if (kind === null) throw err;
      const envelope = projectUpstreamError(kind, cfg.busyRetryAfterSeconds);
      lctx.status = envelope.status;
      lctx.outcome = kind;
      lctx.errorClass = kind;
      sendError(res, envelope);
      return;
    }

    // Any non-2xx from the backend is an errored response — forward a uniform 502 and charge 0.
    if (upstream.status >= 400) {
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, makeError("upstream_unavailable"));
      return;
    }

    let backend: WhisperVerbose;
    try {
      backend = JSON.parse(text) as WhisperVerbose;
    } catch {
      // The backend returned a non-JSON 2xx body — treat as a backend fault, charge 0.
      lctx.status = 502;
      lctx.outcome = "upstream_unavailable";
      lctx.errorClass = "upstream_unavailable";
      sendError(res, makeError("upstream_unavailable"));
      return;
    }

    const transcript = typeof backend.text === "string" ? backend.text : "";
    // Meter by audio-seconds from the backend's top-level duration.
    //
    // A VALID duration is a finite number in (0, audioMaxSeconds] → charge ceil(duration)*rate and
    // reconcile the worst-case reservation DOWN to it (refund the rest).
    //
    // A duration that is missing / 0 / non-finite / negative / ABOVE audioMaxSeconds is a backend
    // FAULT (it ignored verbose_json, or reported nonsense). We must NOT let that be a free ride
    // (the zero-duration MEDIUM) and must NOT under-charge: charge the CLAMPED worst case
    // (audioMaxSeconds * rate) — never 0 on a 2xx. This is the up-front reservation, so the
    // reconcile is a no-op (we keep the full reservation).
    const rawDuration = backend.duration;
    const durationValid =
      typeof rawDuration === "number" &&
      Number.isFinite(rawDuration) &&
      rawDuration > 0 &&
      rawDuration <= cfg.audioMaxSeconds;
    const durationSec = durationValid ? rawDuration : 0;
    // audioSeconds is the BILLED seconds: ceil(real) for a valid duration, else the clamped cap.
    const audioSeconds = durationValid ? Math.ceil(rawDuration) : worstCaseSeconds;
    actualSeconds = audioSeconds;
    actualCost = audioSeconds * cfg.audioCreditsPerSecond;

    // CONTENT-BLIND accounting fields for the request_log + metrics (set on lctx; emitted in the
    // finally block). totalTokens carries the audio SECONDS (numeric, content-blind). The transcript
    // is NEVER placed on lctx. The credit/quota reconciliation itself runs in finally.
    lctx.totalTokens = audioSeconds;
    lctx.creditsCharged = actualCost;
    lctx.status = 200;
    lctx.outcome = "ok";
    recordAudioSeconds(backendModel, audioSeconds);

    // OWNER-ONLY transcript capture — identical guard to the chat path (tier owner AND a real
    // minted key). Guests and legacy static keys NEVER get a content row.
    if (shouldCaptureOwnerContent(cfg.ownerRequestLog, principal)) {
      recordOwnerRequest({
        alias: principal.alias,
        model: backendModel,
        route: "audio",
        // No prompt messages for transcription — record the request params (NOT the audio bytes).
        messagesJson: JSON.stringify({ language, response_format: responseFormat, durationSec }),
        completion: transcript,
        promptTokens: null,
        completionTokens: null,
        latencyMs: Date.now() - callStart,
        tokPerSec: null,
        outcome: "ok",
      });
    }

    // Map the backend's verbose_json to the client's requested response_format.
    if (responseFormat === "verbose_json") {
      sendJson(res, 200, backend);
    } else if (responseFormat === "text") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(transcript);
    } else {
      // Default "json" → OpenAI's minimal {text} shape.
      sendJson(res, 200, { text: transcript });
    }
  } finally {
    settlePostAdmissionUsage({
      release,
      principal,
      quotaUsage: actualSeconds,
      quotaReservation: q.reservation,
      creditReserved,
      reservedCredits: worstCaseCost,
      actualCredits: actualCost,
    });
  }
}

// ─── Text to speech (OpenAI /v1/audio/speech) ─────────────────────────────────────────

/**
 * Handle POST /v1/audio/speech (INFER-706). Metered through the ordinary spine with one character
 * counted as one token; a failed call costs nothing unless the client itself left. Text and audio are never logged or captured.
 */
async function handleSpeech(deps: AudioRouteDeps): Promise<void> {
  const {
    req,
    res,
    cfg,
    controller,
    principal,
    lctx,
    readBoundedJsonBody,
    sendBoundedJsonBodyError,
    extractOwnerClientLabel,
    admitAndMeterLogged,
  } = deps;
  lctx.admission = "n/a";
  res.setHeader("cache-control", "no-store");
  const refuse = (envelope: ReturnType<typeof makeError>, outcome: string, errorClass: string): void => {
    lctx.status = envelope.status;
    lctx.outcome = outcome;
    lctx.errorClass = errorClass;
    sendError(res, envelope);
  };
  if (principal.scope !== "tts" && !principal.isAdmin) {
    refuse(makeError("route_not_allowed", { param: null, message: "Speech needs a key with scope tts." }), "forbidden", "route_not_allowed");
    return;
  }
  if (cfg.ttsSocket === "") {
    refuse(makeError("not_found", { message: "Speech is not enabled on this server." }), "not_found", "not_found");
    return;
  }
  const body = await readBoundedJsonBody(req, SPEECH_MAX_BODY_BYTES);
  if (!body.ok) {
    sendBoundedJsonBodyError(body, res, lctx);
    return;
  }
  const speech = parseSpeechRequest(body.value);
  if (!("input" in speech)) {
    refuse(makeError("invalid_request_error", speech), "bad_request", "invalid_request_error");
    return;
  }
  lctx.model = SPEECH_MODEL;
  await admitAndMeterLogged(res, speechLaneController(controller, cfg), principal, SPEECH_MODEL, speech.input.length, lctx, async () => {
    const clientGone = new AbortController();
    const onClose = (): void => { if (!res.writableEnded) clientGone.abort(); };
    res.once("close", onClose);
    const spoken: MeteredResult = { ...ZERO_RESULT, totalTokens: speech.input.length, canonicalModel: SPEECH_MODEL };
    let dispatched = false;
    try {
      if (res.destroyed) clientGone.abort(); // it left while the request was queued
      clientGone.signal.throwIfAborted();
      dispatched = true;
      const audio = await synthesizeSpeech(cfg.ttsSocket, speech, AbortSignal.any([AbortSignal.timeout(SPEECH_TIMEOUT_MS), clientGone.signal]));
      res.writeHead(200, {
        "content-type": "audio/wav",
        "content-length": String(audio.length),
        "x-content-type-options": "nosniff",
      });
      res.end(audio);
      return spoken;
    } catch (err) {
      if (clientGone.signal.aborted) {
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        // Charged once the sidecar had the text, so leaving early is no way around the key's limits.
        return dispatched ? spoken : ZERO_RESULT;
      }
      if (err instanceof SpeechBackendError && err.kind === "busy") {
        lctx.retryAfterS = cfg.busyRetryAfterSeconds;
        refuse(makeError("server_busy", { retryAfterSeconds: cfg.busyRetryAfterSeconds, busyReason: "upstream_busy" }), "upstream_unavailable", "server_busy");
        return ZERO_RESULT;
      }
      if (err instanceof SpeechBackendError && err.kind === "too_long") {
        refuse(makeError("invalid_request_error", { param: "input", message: "input is more than 5 minutes of speech." }), "bad_request", "invalid_request_error");
        return spoken; // the work was done
      }
      const kind = err instanceof SpeechBackendError ? "upstream_unavailable" : classifyUpstreamError(err);
      if (kind === null) throw err;
      refuse(projectUpstreamError(kind, cfg.busyRetryAfterSeconds), kind, kind);
      return ZERO_RESULT;
    } finally {
      res.off("close", onClose);
    }
  }, "chat", "speech", extractOwnerClientLabel(req.headers, principal.tier));
}

/**
 * Handles audio routes (`POST /v1/audio/transcriptions` and `POST /v1/audio/speech`)
 * extracted from `src/homeserver/gateway.ts` (INFER-712 stage 7).
 *
 * Returns `true` if a route matched and was handled; `false` otherwise.
 */
export async function tryHandleAudioRoute(deps: AudioRouteDeps): Promise<boolean> {
  const { path, method } = deps;
  if (path === "/v1/audio/transcriptions" && method === "POST") {
    await handleAudioTranscription(deps);
    return true;
  }
  if (path === "/v1/audio/speech" && method === "POST") {
    await handleSpeech(deps);
    return true;
  }
  return false;
}
