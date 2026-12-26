import { Agent } from "undici";

/**
 * Transport for calls whose deadline is `HOMESERVER_CALL_TIMEOUT_MS` (INFER-688).
 *
 * Native fetch gives up after 300 s without response headers, and again after 300 s without a body
 * chunk. A non-streaming completion sends no headers until generation finishes, and a stream is
 * silent during a cold load or a long prefill, so those defaults cut healthy calls short of the
 * configured deadline. Both limits follow the caller's deadline here. The caller's AbortSignal still
 * bounds the whole call; these are only a backstop. The connect timeout keeps its default, so an
 * unreachable backend still fails fast.
 */
const dispatchers = new Map<string, Agent>();

export function backendDispatcher(timeoutMs: number, socketPath?: string): Agent {
  const key = `${timeoutMs}\0${socketPath ?? ""}`;
  let agent = dispatchers.get(key);
  if (agent === undefined) {
    agent = new Agent({
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      ...(socketPath !== undefined ? { connect: { socketPath } } : {}),
    });
    dispatchers.set(key, agent);
  }
  return agent;
}

/** `init` plus the dispatcher, typed for native fetch (whose RequestInit omits `dispatcher`). */
export function backendInit(init: RequestInit, timeoutMs: number, socketPath?: string): RequestInit {
  return { ...init, dispatcher: backendDispatcher(timeoutMs, socketPath) } as RequestInit;
}
