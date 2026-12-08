import OpenAI, { type ClientOptions } from 'openai';
import { Agent, fetch as undiciFetch } from 'undici';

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
 */
export const AMBIENT_HEADER_ENV = 'OPENAI_CUSTOM_HEADERS';
const SDK_DEFAULT_TIMEOUT_MS = 600_000;
const dispatchers = new Map<number, Agent>();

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
    fetch: undiciFetch as unknown as NonNullable<ClientOptions['fetch']>,
    fetchOptions: { dispatcher } as NonNullable<ClientOptions['fetchOptions']>,
  });
}
