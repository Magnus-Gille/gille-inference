import OpenAI, { type ClientOptions } from 'openai';
import { Agent, Headers as UndiciHeaders, Response as UndiciResponse, fetch as undiciFetch } from 'undici';

/**
 * The one way this repository constructs an OpenAI SDK client.
 *
 * openai 6 reads ambient environment that openai 4 ignored, and moved to native `fetch`:
 *
 * - `OPENAI_CUSTOM_HEADERS` is merged into every request after the client's own auth header, so a
 *   shell configured for one OpenAI-compatible endpoint could send that endpoint's `Authorization`
 *   to OpenRouter or the gateway. We refuse to construct a client while it is set.
 * - `OPENAI_LOG` can print request details and backend error bodies to the console, outside the
 *   gateway's owner-content logging switch. Logging is off unless a caller opts in explicitly.
 * - `OPENAI_ORG_ID` / `OPENAI_PROJECT_ID` would add OpenAI account headers to third-party
 *   providers. They are pinned to null.
 * - Native fetch (undici) stops waiting for response headers after 300 s, below the SDK's own
 *   10-minute default and the 900 s some judges use. Non-streaming completions only send headers
 *   when generation finishes, so the transport timeouts are raised to the client timeout instead
 *   of letting the SDK retry and repeat the inference. The connect timeout follows too, so undici's
 *   10 s default can't preempt the caller's deadline. Dispatchers are shared per timeout so the
 *   per-call clients in the runners keep reusing keep-alive connections, as openai 4's agents did.
 *   undici 6 keeps the Node 20 runtime floor (7.x needs 20.18.1+).
 * - openai 6 sleeps for any `Retry-After`, e.g. until UTC midnight on a spent daily quota, outside
 *   the request timeout, and retries at once on a zero or past one. openai 4 only honoured waits
 *   strictly between 0 and 60 s. A wait of 60 s or more is now surfaced as the error itself
 *   (`x-should-retry: false`, even over a server hint), so a batch reports the 429 instead of
 *   hanging; a zero, expired or unparseable wait is dropped so the SDK's jittered backoff applies.
 */
export const AMBIENT_HEADER_ENV = 'OPENAI_CUSTOM_HEADERS';
const SDK_DEFAULT_TIMEOUT_MS = 600_000;
const MAX_HONOURED_RETRY_AFTER_MS = 60_000;
const dispatchers = new Map<number, Agent>();

/** Milliseconds the response asks the client to wait, parsed as openai 6 does; null if none. */
export function requestedRetryDelayMs(headers: Headers, nowMs = Date.now()): number | null {
  const ms = parseFloat(headers.get('retry-after-ms') ?? '');
  if (!Number.isNaN(ms) && ms) return ms;
  const value = headers.get('retry-after');
  if (!value) return null;
  const seconds = parseFloat(value);
  const delay = Number.isNaN(seconds) ? Date.parse(value) - nowMs : seconds * 1000;
  return Number.isNaN(delay) ? null : delay;
}

const boundedRetryFetch = (async (input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) => {
  const response = await undiciFetch(input, init);
  if (response.ok) return response;
  if (!response.headers.has('retry-after-ms') && !response.headers.has('retry-after')) return response;
  const delay = requestedRetryDelayMs(response.headers as unknown as Headers);
  if (delay !== null && delay > 0 && delay < MAX_HONOURED_RETRY_AFTER_MS) return response;
  // fetch responses have immutable headers, so re-wrap the same body stream.
  const headers = new UndiciHeaders(response.headers);
  if (delay !== null && delay >= MAX_HONOURED_RETRY_AFTER_MS) {
    headers.set('x-should-retry', 'false'); // overrides an affirmative server hint too
  } else {
    headers.delete('retry-after-ms'); // zero, expired or unparseable: let the SDK's jittered backoff apply
    headers.delete('retry-after');
  }
  return new UndiciResponse(response.body, { status: response.status, statusText: response.statusText, headers });
}) as typeof undiciFetch;

function dispatcherFor(timeout: number): Agent {
  let agent = dispatchers.get(timeout);
  if (!agent) {
    agent = new Agent({ headersTimeout: timeout, bodyTimeout: timeout, connect: { timeout } });
    dispatchers.set(timeout, agent);
  }
  return agent;
}

export type OpenAIClientOptions = Omit<ClientOptions, 'baseURL' | 'apiKey' | 'fetch' | 'fetchOptions'> & {
  baseURL: string;
  apiKey: string;
};

/** @internal exposed for tests: the shared transport for a client timeout. */
export const sharedDispatcherFor = dispatcherFor;

export function createOpenAIClient(options: OpenAIClientOptions): OpenAI {
  if (process.env[AMBIENT_HEADER_ENV]) {
    throw new Error(
      `${AMBIENT_HEADER_ENV} is set; refusing to build an OpenAI client because the SDK would add those headers to every provider (unset it for this process)`,
    );
  }
  const timeout = options.timeout ?? SDK_DEFAULT_TIMEOUT_MS;
  const dispatcher = dispatcherFor(timeout);
  return new OpenAI({
    organization: null,
    project: null,
    logLevel: 'off',
    ...options,
    timeout,
    fetch: boundedRetryFetch as unknown as NonNullable<ClientOptions['fetch']>,
    fetchOptions: { dispatcher } as NonNullable<ClientOptions['fetchOptions']>,
  });
}
