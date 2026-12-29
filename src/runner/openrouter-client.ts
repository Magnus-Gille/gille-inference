import OpenAI from 'openai';
import { createOpenAIClient } from './openai-client.js';
import { performance } from 'node:perf_hooks';
import { resolveEffectiveSampling, type EffectiveSampling } from './sampling.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * OpenAI-shaped structured-output `response_format` (text | json_object | json_schema).
 * Threaded through to the LOCAL llama.cpp chat call to engage grammar-constrained decoding;
 * this is what structurally prevents gpt-oss-120b's harmony/PEG HTTP-500 on JSON-shaped tasks (#166).
 */
export type ResponseFormat = OpenAI.Chat.Completions.ChatCompletionCreateParams["response_format"];

export type InferenceResult =
  | {
      ok: true;
      response: string;
      promptTokens: number;
      completionTokens: number;
      durationMs: number;
      provider?: string;
      /** Sampling actually sent to the provider (see src/runner/sampling.ts). */
      sampling?: EffectiveSampling;
    }
  | {
      ok: false;
      error: string;
      /** Why the provider stopped, when it answered at all. */
      finishReason?: string | null;
      /** True only when the answer was cut at the token limit. */
      truncated?: true;
      /** What the failed answer used, when the provider answered: it is paid for all the same. */
      promptTokens?: number;
      completionTokens?: number;
      durationMs?: number;
      provider?: string;
      sampling?: EffectiveSampling;
    };

export interface InferenceOptions {
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  /** Nucleus sampling — used by local providers (LM Studio). Ignored by OpenRouter path. */
  topP?: number;
  /** Top-k sampling — used by local providers (LM Studio). Ignored by OpenRouter path. */
  topK?: number;
  /** Min-p sampling — used by local providers (LM Studio / llama.cpp). Ignored by OpenRouter. */
  minP?: number;
  /**
   * Structured-output `response_format` forwarded to the LOCAL (LM Studio / llama.cpp) chat call.
   * A json_object / json_schema value engages grammar-constrained decoding, which structurally
   * prevents gpt-oss-120b's harmony/PEG HTTP-500 on JSON-shaped tasks (#166 — the robust fix behind
   * the #164 retry band-aid). Ignored by the OpenRouter path.
   */
  responseFormat?: ResponseFormat;
  /**
   * Explicit sampling seed, forwarded to every provider that accepts one. Omitted means no seed is
   * sent and the backend samples randomly; result rows then record `seed: null`.
   */
  seed?: number;
  /**
   * Local LM Studio / llama.cpp only: temperature used when the requested temperature is <= 0.
   * Defaults to 0.6 (the established anti-degeneration floor); `false` sends literal 0.
   * Whether it was applied is always returned as `sampling.temperatureFloorApplied`.
   */
  temperatureFloor?: number | false;
}

// ─── Client ───────────────────────────────────────────────────────────────────

function createClient(): OpenAI {
  const apiKey = process.env['OPENROUTER_API_KEY'];
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY environment variable is not set');
  }

  return createOpenAIClient({
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey,
    defaultHeaders: {
      'HTTP-Referer': 'https://github.com/magnusgille/gille-inference',
      'X-Title': 'Gille Inference',
    },
  });
}

// ─── Retry logic ──────────────────────────────────────────────────────────────

const RETRY_DELAYS_MS = [1000, 2000, 4000];

export function isRetryableError(err: unknown): boolean {
  if (err instanceof OpenAI.APIError) {
    // createOpenAIClient marks a Retry-After of 60 s or more as terminal; don't retry it here either.
    if (err.headers?.get('x-should-retry') === 'false') return false;
    return err.status === 429 || (err.status !== undefined && err.status >= 500);
  }
  return false;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Main export ──────────────────────────────────────────────────────────────

export async function runInference(
  modelId: string,
  prompt: string,
  options: InferenceOptions = {}
): Promise<InferenceResult> {
  const {
    systemPrompt,
    maxTokens = 4096,
    temperature = 0.0,
    seed,
  } = options;
  // OpenRouter has no temperature floor; top_p/top_k/min_p are not forwarded on this path.
  const sampling = resolveEffectiveSampling(
    { temperature, seed },
    { temperature: 0, temperatureFloor: false }
  );

  const client = createClient();

  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  } else {
    messages.push({ role: 'system', content: 'You are a helpful expert software engineer. Respond with clear, well-structured answers. For coding tasks, provide working code with brief explanations.' });
  }
  messages.push({ role: 'user', content: prompt });

  let lastError: unknown;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) {
      await sleep(RETRY_DELAYS_MS[attempt - 1]!);
    }

    const start = performance.now();

    try {
      const completion = await client.chat.completions.create({
        model: modelId,
        messages,
        max_tokens: maxTokens,
        temperature: sampling.temperature,
        ...(sampling.seed !== null ? { seed: sampling.seed } : {}),
      });

      const durationMs = Math.round(performance.now() - start);
      const choice = completion.choices[0];

      if (!choice) {
        return { ok: false, sampling, error: 'No choices in response' };
      }

      // Some models (especially reasoning models like DeepSeek R1) may put
      // content in non-standard fields. Try multiple locations.
      const msg = choice.message as unknown as Record<string, unknown>;
      const content = (msg.content as string | null)
        ?? (msg.reasoning_content as string | null)
        ?? null;

      // Without a usage report the counts are left out, so that a failed answer is not saved as free.
      const used = {
        ...(completion.usage ? {
          promptTokens: completion.usage.prompt_tokens,
          completionTokens: completion.usage.completion_tokens,
        } : {}),
        durationMs,
        provider: (completion as unknown as { provider?: string }).provider,
        sampling,
      };
      // OpenRouter also sends 'error', which the SDK's type does not know.
      const finishReason: string | null = choice.finish_reason;

      // Part of an answer is a failure, as in the local clients (INFER-757). Some providers give another
      // reason, such as 'tool_calls', for an answer that used every token it was allowed. 'stop' is
      // believed: a one-word answer can end exactly at a small limit.
      if (finishReason === 'length' || (finishReason !== 'stop' && used.completionTokens === maxTokens)) {
        return {
          ok: false,
          error:
            `OpenRouter completion truncated: finish_reason=${finishReason}, max_tokens=${maxTokens}, ` +
            `completion_tokens=${used.completionTokens ?? 'unknown'}, visible_content_chars=${content?.length ?? 0}`,
          finishReason,
          truncated: true,
          ...used,
        };
      }
      if (finishReason === 'error') {
        return { ok: false, error: 'The provider failed in the middle of the answer (finish_reason: error)', finishReason, ...used };
      }

      if (!content || content.trim() === '') {
        return { ok: false, error: `Empty response from model (finish_reason: ${finishReason ?? 'unknown'})`, finishReason, ...used };
      }

      return { ok: true, response: content, promptTokens: 0, completionTokens: 0, ...used };
    } catch (err) {
      lastError = err;
      if (!isRetryableError(err) || attempt === RETRY_DELAYS_MS.length) {
        break;
      }
    }
  }

  if (lastError instanceof OpenAI.APIError) {
    return { ok: false, sampling, error: `OpenRouter API error ${lastError.status}: ${lastError.message}` };
  }
  if (lastError instanceof Error) {
    return { ok: false, sampling, error: lastError.message };
  }
  return { ok: false, sampling, error: String(lastError) };
}
