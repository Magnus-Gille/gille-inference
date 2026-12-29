import OpenAI from 'openai';
import { createOpenAIClient } from './openai-client.js';
import { performance } from 'node:perf_hooks';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import type { InferenceOptions } from './openrouter-client.js';
import type { LocalInferenceResult } from './local-client.js';
import { currentTraceHeaders } from '../homeserver/tracing.js';
import { lmStudioEffectiveSampling, warnTemperatureFloorOnce } from './sampling.js';
import { failedBeforeSend, type StartLeaseHooks } from '../homeserver/host-memory-admission.js';
import { oneShotBody } from '../homeserver/one-shot-body.js';

/**
 * LM Studio inference client.
 *
 * LM Studio exposes an OpenAI-compatible server (default http://localhost:1234/v1),
 * unlike Ollama's native /api/chat. The model must already be loaded in LM Studio
 * (e.g. via `lms load <id>`); this client does NOT warm/unload — LM Studio manages
 * residency itself. Streams the completion to capture TTFT and tok/s, mirroring the
 * local-ollama metrics so downstream analysis is identical.
 */

const DEFAULT_BASE_URL = 'http://localhost:1234/v1';

function getBaseUrl(): string {
  return process.env['LMSTUDIO_BASE_URL'] ?? DEFAULT_BASE_URL;
}

/** Lets the caller's own deadline fire first, so its timeout is reported and not the transport's. */
const TRANSPORT_GRACE_MS = 5_000;

function createClient(lease?: StartLeaseHooks, deadlineMs?: number): OpenAI {
  const client = createOpenAIClient({
    baseURL: getBaseUrl(),
    apiKey: process.env['LMSTUDIO_API_KEY'] || 'lm-studio', // LM Studio ignores the key
    // A leased call makes one attempt: an answer to a retry says nothing about an earlier attempt
    // that may have reached llama-swap (Codex round 1 on #562). Explicit callers re-admit per retry.
    ...(lease === undefined ? {} : { maxRetries: 0 }),
    ...(deadlineMs === undefined ? {} : { timeout: deadlineMs + TRANSPORT_GRACE_MS }),
  });
  if (lease !== undefined) {
    // Report dispatch and answer at the transport, so the SDK's request construction and its read
    // of an error body cannot shift them. fetchWithTimeout resolves when the headers arrive.
    const send = client.fetchWithTimeout.bind(client);
    client.fetchWithTimeout = async (url, init, ms, controller) => {
      // Checks that fail without a socket happen before dispatch is marked, so `settle()` releases
      // (Codex round 2 on #562): only HTTP(S), and headers a request can actually carry.
      const target = new URL(String(url));
      if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error(`unsupported backend URL scheme ${target.protocol}`);
      // fetch refuses these without a socket, as errors that prove nothing by code (Codex round 4).
      if (target.username !== '' || target.password !== '') throw new Error('backend URL must not carry credentials');
      if (target.port !== '' && FETCH_BAD_PORTS.has(Number(target.port))) throw new Error('backend URL uses a port fetch blocks');
      // openai 6 hands over a Headers instance; copy every entry (a spread would drop them all).
      const headers: Record<string, string> = {};
      for (const [name, value] of new Headers(init?.headers as HeadersInit | undefined)) headers[name] = value;
      // An uncompressed answer is visible at its headers, whatever the transport.
      headers['accept-encoding'] = 'identity';
      // Validate the exact names and values the transport will send, so a request it would reject
      // without a socket is never marked dispatched (Codex round 3 on #562, found with openai 4 and
      // node-fetch; openai 6 already normalises through Headers, so this is a defensive check).
      for (const [name, value] of Object.entries(headers)) {
        validateHeaderName(name);
        validateHeaderValue(name, value);
      }
      // A body without a replayable source: fetch re-sends a replayable body on HTTP 421
      // (misdirected request) by itself, whatever maxRetries says (Codex round 4 on #562).
      const once = typeof init?.body === 'string' ? oneShotBody(init.body) : null;
      if (once !== null) headers['content-length'] = once.contentLength;
      const leasedInit = {
        ...init,
        // One POST per lease: a redirect would replay it (Codex round 2 on #562).
        redirect: 'manual' as const,
        headers,
        ...(once !== null ? { body: once.body, duplex: 'half' as const } : {}),
      };
      safeHook(() => lease.dispatched());
      let response: Awaited<ReturnType<typeof send>>;
      try {
        response = await send(url, leasedInit as typeof init, ms, controller);
      } catch (err) {
        if (failedBeforeSend(err)) safeHook(() => lease.answered());
        throw err;
      }
      safeHook(() => lease.answered());
      return response;
    };
  }
  return client;
}

/** Ports the fetch standard blocks (https://fetch.spec.whatwg.org/#bad-port). */
const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103,
  104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
  514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
  1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Check the LM Studio server is reachable and report the loaded model ids. */
export async function listLmStudioModels(): Promise<string[]> {
  try {
    const res = await fetch(`${getBaseUrl()}/models`, {
      headers: currentTraceHeaders(),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id: string }> };
    return (data.data ?? []).map((m) => m.id);
  } catch {
    return [];
  }
}

/** Never lets a lease hook failure change the inference result. */
function safeHook(hook: () => void): void {
  try { hook(); } catch { /* a lease hook must not fail the call */ }
}

export async function runLmStudioInference(
  modelId: string,
  prompt: string,
  options: InferenceOptions & {
    signal?: AbortSignal;
    /** The compiled table for `responseFormat`; only an AMD Loom entry takes one (INFER-694). */
    constraint?: string;
    /**
     * The deadline the caller enforces through `signal`. Without it the client gives up after the
     * SDK's 10 minutes of silence, whatever deadline the caller has (INFER-688).
     */
    deadlineMs?: number;
    /**
     * Start-lease hooks (INFER-556). When given, the call makes exactly one HTTP attempt (no SDK
     * retries), marks dispatch immediately before the request leaves, and reports the answer when
     * the response headers arrive (any status, before the body is read) or when the attempt failed
     * before anything was sent. A connection that fails after sending stays ambiguous: the lease
     * is then kept to its deadline.
     */
    startLease?: StartLeaseHooks;
  } = {}
): Promise<LocalInferenceResult> {
  const { systemPrompt, maxTokens = 4096, responseFormat } = options;
  // Sampler floor for reasoning/MoE models: greedy decoding (temp 0) sends models like Mellum2 into
  // degenerate repetition loops that run to the token cap. The recommended sampler (top_p/top_k) is
  // applied and a requested temperature <= 0 is raised to the floor (0.6 by default). This used to
  // happen silently; it is now explicit (`temperatureFloor`, `false` = greedy), logged once per
  // model, and returned as `sampling` on every result so run records store what was really sent.
  const sampling = lmStudioEffectiveSampling(options);
  warnTemperatureFloorOnce(modelId, sampling);

  const client = createClient(options.startLease, options.deadlineMs);

  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  } else {
    messages.push({
      role: 'system',
      content:
        'You are a helpful expert software engineer. Respond with clear, well-structured answers. For coding tasks, provide working code with brief explanations.',
    });
  }
  messages.push({ role: 'user', content: prompt });

  const start = performance.now();
  let firstTokenAt: number | null = null;
  let content = '';

  try {
    const traceHeaders = currentTraceHeaders();
    const stream = await client.chat.completions.create({
      model: modelId,
      messages,
      max_tokens: maxTokens,
      temperature: sampling.temperature,
      top_p: sampling.topP ?? undefined,
      // top_k is not in the OpenAI type but LM Studio honors it; pass through.
      top_k: sampling.topK ?? undefined,
      ...(sampling.minP !== null ? { min_p: sampling.minP } : {}),
      // Explicit seed only; no seed means the backend samples randomly (recorded as seed: null).
      ...(sampling.seed !== null ? { seed: sampling.seed } : {}),
      // Grammar-constrained structured output (#166). Only sent when the caller/task supplies one:
      // for gpt-oss-120b a json_object/json_schema format engages llama.cpp's constrained decoder and
      // prevents the harmony/PEG 500; omitting it entirely preserves the unconstrained default.
      ...(responseFormat ? { response_format: responseFormat } : {}),
      ...(options.constraint !== undefined ? { constraint: options.constraint } : {}),
      stream: true,
      stream_options: { include_usage: true },
    } as OpenAI.Chat.ChatCompletionCreateParamsStreaming & { top_k: number; min_p?: number },
      options.signal || Object.keys(traceHeaders).length > 0
        ? { signal: options.signal, headers: traceHeaders }
        : undefined);

    let promptTokens = 0;
    let completionTokens = 0;
    let finishReason: string | null = null;

    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      const choiceDelta = choice?.delta as
        | (OpenAI.Chat.ChatCompletionChunk.Choice.Delta & {
            reasoning_content?: string | null;
            reasoning?: string | null;
          })
        | undefined;
      // Thinking models (Mellum2) stream reasoning in a separate channel. Count it
      // toward TTFT (generation has started) but keep it out of the stored answer.
      const reasoningDelta = choiceDelta?.reasoning_content ?? choiceDelta?.reasoning;
      if (reasoningDelta) {
        if (firstTokenAt === null) firstTokenAt = performance.now();
      }
      const delta = choiceDelta?.content;
      if (delta) {
        if (firstTokenAt === null) firstTokenAt = performance.now();
        content += delta;
      }
      if (chunk.usage) {
        promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
        completionTokens = chunk.usage.completion_tokens ?? completionTokens;
      }
      if (typeof choice?.finish_reason === 'string') {
        finishReason = choice.finish_reason;
      }
    }
    const end = performance.now();
    const durationMs = Math.round(end - start);
    const ttftMs = firstTokenAt !== null ? Math.round(firstTokenAt - start) : durationMs;

    // A token-limit terminal reason means the visible content is not a complete answer. This is
    // true both when reasoning consumed the whole budget (empty content) and when the answer was
    // cut mid-token. Never pass the stump to a verifier: surface the provider signal explicitly so
    // /delegate records capability-relevant `truncated` evidence and can escalate/retry upstream.
    if (finishReason === 'length') {
      return {
        ok: false,
        sampling,
        error:
          `LM Studio completion truncated: finish_reason=length, max_tokens=${maxTokens}, ` +
          `completion_tokens=${completionTokens}, visible_content_chars=${content.length}`,
        finishReason,
        truncated: true,
        promptTokens,
        completionTokens,
        durationMs,
        ttftMs,
      };
    }

    if (!content || content.trim() === '') {
      return { ok: false, sampling, error: 'Empty response from LM Studio model' };
    }

    // tok/s over the generation phase (after first token), the meaningful local metric.
    const genSeconds = firstTokenAt !== null ? (end - firstTokenAt) / 1000 : durationMs / 1000;
    const tokensPerSecond =
      completionTokens > 0 && genSeconds > 0
        ? Math.round((completionTokens / genSeconds) * 10) / 10
        : 0;

    return {
      ok: true,
      response: content,
      promptTokens,
      completionTokens,
      durationMs,
      ttftMs,
      tokensPerSecond,
      provider: 'local-ollama', // reuse the local result tag so analysis treats it as local hardware
      finishReason,
      truncated: false,
      sampling,
    };
  } catch (err) {
    if (err instanceof Error) return { ok: false, sampling, error: `LM Studio error: ${err.message}` };
    return { ok: false, sampling, error: String(err) };
  }
}
