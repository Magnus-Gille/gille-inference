/**
 * Text to speech, `POST /v1/audio/speech` (INFER-706).
 *
 * One Swedish Piper voice runs on the CPU in its own sidecar (deploy/tts), which serves on a UNIX
 * socket that only root and the gateway's group can reach and has no network. The route is off until
 * `HOMESERVER_TTS_SOCKET` names that socket. It takes a key with scope `tts` (or admin), which
 * reaches nothing else. The gateway never logs or stores the text or the audio.
 */
import { backendInit } from "./backend-fetch.js";

/** The one voice, as model id, log label and allow-list name. */
export const SPEECH_MODEL = "piper-sv";
export const SPEECH_VOICE = "nst";
export const SPEECH_MAX_CHARS = 2000;
/** Room for every character written as a JSON escape, plus the other fields. */
export const SPEECH_MAX_BODY_BYTES = 32 * 1024;
/** Requests past admission at once; the sidecar speaks one at a time and the other one waits. */
export const SPEECH_MAX_INFLIGHT = 2;
export const SPEECH_TIMEOUT_MS = 60_000;
/** The sidecar stops at 5 minutes of 22.05 kHz mono 16-bit audio, about 13 MB. */
const SPEECH_MAX_AUDIO_BYTES = 16 * 1024 * 1024;

export interface SpeechRequest {
  input: string;
  speed: number;
}

/** `HOMESERVER_TTS_SOCKET`: absolute path of the sidecar's socket; unset or empty = off. */
export function parseSpeechSocket(raw: string | undefined): string {
  const path = (raw ?? "").trim();
  if (path !== "" && (!/^\/[A-Za-z0-9._/-]+$/.test(path) || path.includes(".."))) {
    throw new Error("HOMESERVER_TTS_SOCKET must be an absolute path.");
  }
  return path;
}

const FIELDS = new Set(["model", "input", "voice", "response_format", "speed"]);

/** Validate the OpenAI-shaped body. Unsupported options are refused, not ignored. */
export function parseSpeechRequest(value: unknown): SpeechRequest | { param: string | null; message: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { param: null, message: "Request body must be a JSON object." };
  }
  const body = value as Record<string, unknown>;
  // The name is the caller's own text, so it is not echoed.
  if (Object.keys(body).some((name) => !FIELDS.has(name))) {
    return { param: null, message: `Unsupported field; allowed: ${[...FIELDS].join(", ")}.` };
  }
  if (body["model"] !== SPEECH_MODEL) return { param: "model", message: `model must be '${SPEECH_MODEL}'.` };
  if (body["voice"] !== undefined && body["voice"] !== SPEECH_VOICE) {
    return { param: "voice", message: `voice must be '${SPEECH_VOICE}' or left out.` };
  }
  if (body["response_format"] !== undefined && body["response_format"] !== "wav") {
    return { param: "response_format", message: "response_format must be 'wav' or left out." };
  }
  const speed = body["speed"] ?? 1;
  if (typeof speed !== "number" || !(speed >= 0.5 && speed <= 2)) {
    return { param: "speed", message: "speed must be a number from 0.5 to 2." };
  }
  if (typeof body["input"] !== "string") return { param: "input", message: "input must be a string." };
  if (body["input"].length > SPEECH_MAX_CHARS) {
    return { param: "input", message: `input may be at most ${SPEECH_MAX_CHARS} characters.` };
  }
  // Control characters and lone surrogates cannot be spoken and could break the sidecar's encoder.
  const input = body["input"].replace(/[\p{Cc}\p{Cs}]/gu, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(input)) return { param: "input", message: "input must contain text to speak." };
  return { input, speed };
}

export class SpeechBackendError extends Error {
  constructor(readonly kind: "busy" | "too_long" | "unavailable") {
    super(`speech sidecar ${kind}`);
    this.name = "SpeechBackendError";
  }
}

/** Speak one request in the sidecar. Transport errors and aborts pass through to the caller. */
export async function synthesizeSpeech(socketPath: string, req: SpeechRequest, signal: AbortSignal): Promise<Buffer> {
  const resp = await fetch("http://gille-tts/speak", backendInit({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req),
    signal,
  }, SPEECH_TIMEOUT_MS, socketPath));
  if (resp.status !== 200 || resp.body === null) {
    await resp.body?.cancel().catch(() => undefined);
    throw new SpeechBackendError(resp.status === 503 ? "busy" : resp.status === 422 ? "too_long" : "unavailable");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Leaving the loop early cancels the body.
  for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > SPEECH_MAX_AUDIO_BYTES) throw new SpeechBackendError("unavailable");
    chunks.push(chunk);
  }
  const audio = Buffer.concat(chunks, total);
  if (audio.toString("latin1", 0, 4) !== "RIFF" || audio.toString("latin1", 8, 12) !== "WAVE") {
    throw new SpeechBackendError("unavailable");
  }
  return audio;
}
