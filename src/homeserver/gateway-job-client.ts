/**
 * Shared client rules for scheduled jobs (harvest, gate-chat-replay, research sweep) that need local
 * inference.
 *
 * ADR-010: such a job calls the authenticated, admitted gateway, never the model backend directly.
 * This module resolves and validates that target, reads the key from a private file, and defines the
 * errors a job must not swallow.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { CONTENT_CAPTURE_HEADER, CONTENT_CAPTURE_NONE, CONTENT_CAPTURE_OPT_OUT_CONTRACT, CONTENT_CAPTURE_SUPPRESSED } from "./content-capture.js";

export interface GatewayJobTarget {
  baseUrl: string;
  apiKey: string;
}

/**
 * Fatal: the gateway did not confirm X-Content-Capture: suppressed. Without it the job's own calls
 * would land in owner_request_log and be mined as real traffic by the next run.
 */
export class CaptureSuppressionError extends Error {}

/** Parse a Retry-After header (delta-seconds only) into milliseconds, bounded to two minutes. */
export function parseRetryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^[0-9]{1,6}$/.test(trimmed)) return null;
  return Math.min(Number(trimmed) * 1000, 120_000);
}

/** Read an API key from a regular, non-symlink file owned by the current user with mode 0600 (no group/other bits). */
export function readPrivateKeyFile(filePath: string, label: string): string {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`${label} must be a regular non-symlink file`);
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${label} must be a regular non-symlink file`);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`${label} must have no group or other permissions (chmod 0600)`);
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`${label} must be owned by the running user`);
    }
    const key = readFileSync(fd, "utf8").trim();
    if (key.length === 0 || /[\r\n]/.test(key)) {
      throw new Error(`${label} must contain exactly one non-empty line`);
    }
    return key;
  } finally {
    closeSync(fd);
  }
}

const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/i;

/** Host and port of a listener; every loopback spelling is the same listener. */
function listenerOf(url: URL): string {
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${LOOPBACK_HOST.test(url.hostname) ? "loopback" : url.hostname.toLowerCase()}:${port}`;
}

/**
 * True for a loopback or Tailscale (100.64.0.0/10) address literal, or localhost. The gateway listens
 * on one of these; a public service or another LAN host never does. Same rule as gate B's.
 */
export function isPrivateGatewayHost(hostname: string): boolean {
  if (LOOPBACK_HOST.test(hostname)) return hostname !== "0.0.0.0";
  const [a, b] = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ? hostname.split(".").map(Number) : [];
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

export interface GatewayJobTargetOptions {
  /** Prefix of the job's variables: `<PREFIX>_GATEWAY_URL`, `<PREFIX>_API_KEY`, `<PREFIX>_API_KEY_FILE`. */
  envPrefix: string;
  /** Job name used in error messages. */
  job: string;
  args: readonly string[];
  /** Value of `--gateway-url`, already parsed by the caller; wins over the environment. */
  gatewayUrlFlag?: string;
  env: Readonly<Record<string, string | undefined>>;
  /**
   * Accept only the on-box gateway: a loopback or Tailscale address with exactly this port. The job
   * must also check `isOwnAddress` before it sends the key. `--gateway-url` is then refused.
   */
  onBoxGatewayPort?: number;
  /** The configured model backend, whose listener is refused as a target. */
  backendBaseUrl?: string;
}

/**
 * Resolve the gateway endpoint and bearer key for a job. Refuses `--api-key` in argv, refuses the
 * llama-swap port 8091 and the LMSTUDIO_BASE_URL listener, and requires exactly one key source.
 */
export function resolveGatewayJobTarget(opts: GatewayJobTargetOptions): GatewayJobTarget {
  const { env, job } = opts;
  const urlVar = `${opts.envPrefix}_GATEWAY_URL`;
  const keyVar = `${opts.envPrefix}_API_KEY`;
  const keyFileVar = `${opts.envPrefix}_API_KEY_FILE`;
  if (opts.args.some((a) => a === "--api-key" || a.startsWith("--api-key="))) {
    throw new Error(`--api-key in argv is forbidden; set ${keyVar} or ${keyFileVar}`);
  }
  const onBox = opts.onBoxGatewayPort !== undefined;
  if (onBox && opts.args.some((a) => a === "--gateway-url" || a.startsWith("--gateway-url="))) {
    throw new Error(`--gateway-url is not supported by ${job}; set ${urlVar}`);
  }
  // With this Node option the global fetch may hand the key and the prompts to a proxy.
  if (onBox && ((env["NODE_USE_ENV_PROXY"] ?? "") !== "" ||
    [env["NODE_OPTIONS"] ?? "", ...process.execArgv].some((option) => option.replaceAll("_", "-").includes("--use-env-proxy")))) {
    throw new Error(`${job} talks to this machine only; unset NODE_USE_ENV_PROXY and --use-env-proxy`);
  }
  const rawUrl = (opts.gatewayUrlFlag ?? env[urlVar] ?? "").trim();
  if (rawUrl === "") {
    throw new Error(
      `${urlVar}${onBox ? "" : " (or --gateway-url)"} is required; direct backend LMSTUDIO_BASE_URL calls are disallowed (ADR-010)`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${urlVar} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${urlVar} must use http: or https:`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${urlVar} must not contain embedded credentials`);
  }
  // Jobs log the URL, and `/chat/completions` is appended to it.
  if (/[?#]/.test(rawUrl)) throw new Error(`${urlVar} must not contain a query string or fragment`);
  if (onBox && !isPrivateGatewayHost(parsed.hostname)) {
    throw new Error(`${urlVar} must be the gateway's loopback or Tailscale address; the key and owner content go nowhere else`);
  }
  if (parsed.port === "8091") {
    throw new Error(`${urlVar} targets direct backend port 8091; route ${job} through the admitted gateway (ADR-010)`);
  }
  const rawBackend = (opts.backendBaseUrl ?? env["LMSTUDIO_BASE_URL"] ?? "http://127.0.0.1:1234").trim();
  let backend: URL | null = null;
  try {
    backend = new URL(rawBackend);
  } catch {
    // An unset or malformed backend URL has no listener to compare with.
  }
  if (backend !== null && listenerOf(parsed) === listenerOf(backend)) {
    throw new Error(
      `${urlVar} matches direct backend origin (${backend.origin}); route ${job} through the admitted gateway (ADR-010)`,
    );
  }
  if (onBox && listenerOf(parsed).replace(/^.*:/, "") !== String(opts.onBoxGatewayPort)) {
    throw new Error(`${urlVar} must use the gateway's port ${opts.onBoxGatewayPort} (HOMESERVER_PORT)`);
  }
  const envKey = env[keyVar]?.trim();
  const keyFile = env[keyFileVar]?.trim();
  if (envKey && keyFile) throw new Error(`Set either ${keyVar} or ${keyFileVar}, not both`);
  const apiKey = envKey ? envKey : keyFile ? readPrivateKeyFile(keyFile, keyFileVar) : "";
  if (apiKey === "") {
    throw new Error(`${keyVar} or ${keyFileVar} is required for gateway-admitted ${job}`);
  }
  // fetch puts a header value it rejects into its error text, and jobs log that text.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error(`${keyVar} or ${keyFileVar} holds a malformed key`);
  return { baseUrl: rawUrl.replace(/\/+$/, ""), apiKey };
}

export interface GatewayCheck {
  status: number;
  retryAfterMs: number | null;
}

/** Linux can be told to let any address be bound; then a successful bind proves nothing. */
function nonlocalBindAllowed(): boolean {
  if (process.platform !== "linux") return false;
  return ["ipv4", "ipv6"].some((family) => {
    try {
      return readFileSync(`/proc/sys/net/${family}/ip_nonlocal_bind`, "utf8").trim() !== "0";
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ENOENT"; // no such family on this kernel
    }
  });
}

/**
 * True when `hostname` is an address of this machine. Only a local address can be bound, and trying it
 * needs no interface listing, which the hardened unit does not allow (AF_NETLINK).
 */
export function isOwnAddress(hostname: string, nonlocalBind = nonlocalBindAllowed()): Promise<boolean> {
  if (nonlocalBind) return Promise.resolve(false);
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen({ host: hostname.replace(/^\[|\]$/g, ""), port: 0, exclusive: true }, () => probe.close(() => done(true)));
  });
}

/**
 * Ask for the model list without a key and report the status. The gateway answers 401 before it does
 * anything else; a model backend answers without a key. A job calls this first, so that a wrong URL
 * is found before the key or any owner content is sent to it.
 */
export async function probeWithoutKey(baseUrl: string, signal: AbortSignal): Promise<GatewayCheck> {
  const resp = await fetch(`${baseUrl}/models`, { redirect: "manual", signal });
  void resp.body?.cancel().catch(() => undefined);
  return { status: resp.status, retryAfterMs: parseRetryAfterMs(resp.headers.get("retry-after")) };
}

/**
 * Ask the gateway, with the key, whether it honours the content-capture opt-out, and what the key may
 * do. An older gateway ignores the header silently, so this must pass before owner content is sent.
 */
export async function readKeyCapabilities(target: GatewayJobTarget, signal: AbortSignal): Promise<GatewayCheck & {
  supported: boolean; tier?: unknown; scope?: unknown; models?: unknown;
}> {
  const resp = await fetch(new URL("/portal/me", target.baseUrl), {
    redirect: "manual",
    headers: { Authorization: `Bearer ${target.apiKey}` },
    signal,
  });
  const check = { status: resp.status, retryAfterMs: parseRetryAfterMs(resp.headers.get("retry-after")) };
  if (!resp.ok) {
    void resp.body?.cancel().catch(() => undefined);
    return { ...check, supported: false };
  }
  const body = (await resp.json()) as { contentCaptureOptOut?: unknown; tier?: unknown; scope?: unknown; models?: unknown } | null;
  return { ...check, tier: body?.tier, scope: body?.scope, models: body?.models, supported: body?.contentCaptureOptOut === CONTENT_CAPTURE_OPT_OUT_CONTRACT };
}

const NOT_CONNECTED = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * True when a failed fetch never reached the server, so repeating it cannot run the request twice. A
 * connection that breaks later says nothing about whether the gateway already accepted the request.
 */
export function failedBeforeDispatch(err: unknown): boolean {
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === "string" && NOT_CONNECTED.has(cause.code);
}

/**
 * A non-streaming completion sends its headers when generation finishes. Node's own fetch gives up on
 * them after 300 s, below the jobs' call timeouts, so here only the caller's signal ends the wait.
 */
const patientDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

/**
 * POST one chat completion to the gateway with content capture suppressed. A redirect is never
 * followed and is fatal, like a missing acknowledgement: both throw CaptureSuppressionError.
 */
export async function postSuppressedChat(
  target: GatewayJobTarget,
  body: unknown,
  opts: { signal: AbortSignal; job: string; clientLabel?: string },
): Promise<Response> {
  const resp = (await undiciFetch(`${target.baseUrl}/chat/completions`, {
    method: "POST",
    dispatcher: patientDispatcher,
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${target.apiKey}`,
      [CONTENT_CAPTURE_HEADER]: CONTENT_CAPTURE_NONE,
      ...(opts.clientLabel === undefined ? {} : { "X-M5-Client": opts.clientLabel }),
    },
    body: JSON.stringify(body),
    signal: opts.signal,
  })) as unknown as Response;
  const ack = resp.headers.get(CONTENT_CAPTURE_HEADER)?.trim().toLowerCase();
  if (ack !== CONTENT_CAPTURE_SUPPRESSED || (resp.status >= 300 && resp.status < 400)) {
    void resp.body?.cancel().catch(() => undefined);
    throw new CaptureSuppressionError(
      `gateway did not acknowledge X-Content-Capture: suppressed (HTTP ${resp.status}); aborting to prevent ${opts.job} recursion`,
    );
  }
  return resp;
}

/**
 * A failed response as `HTTP <status>: <snippet>`, with the key removed before the text is cut, and the
 * gateway's own error code, which the cut would often lose.
 * Never rejects: the caller classifies by status, so a body that breaks off must not hide it.
 */
async function describeHttpFailure(resp: Response, apiKey: string): Promise<{ message: string; code: string | null }> {
  const text = (await resp.text().catch(() => "(response body unreadable)")).replaceAll(apiKey, "[REDACTED]");
  let code: string | null = null;
  try {
    const value = (JSON.parse(text) as { error?: { code?: unknown } } | null)?.error?.code;
    if (typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value)) code = value;
  } catch {
    // Not JSON, so not an error from the gateway itself.
  }
  return { message: `HTTP ${resp.status}: ${text.slice(0, 160)}${code === null ? "" : ` [${code}]`}`, code };
}

/** Any other failed response: the call may have run, so it is not repeated. */
export class JobHttpError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
  }
}

/** The gateway rejected the key (401/403), or the key is not the job's own: no later call can succeed. */
export class JobAuthError extends Error {}

/** The gateway is busy, in maintenance, or not reachable, and the call was not run; it may succeed later. */
export class JobBusyError extends Error {
  constructor(message: string, readonly retryAfterMs: number | null = null) {
    super(message);
  }
}

/**
 * Check the target before any prompt is sent. First without the key: only this machine's own
 * authenticating listener gets it. Then with it: the gateway must advertise the capture opt-out, and
 * the key must be the job's own (owner, inference only, exactly these models).
 */
export async function checkJobGateway(target: GatewayJobTarget, models: readonly string[], urlVar: string): Promise<void> {
  if (!(await isOwnAddress(new URL(target.baseUrl).hostname))) {
    throw new Error(`${urlVar} is not provably an address of this machine; nothing was sent to it`);
  }
  const read = async <T extends GatewayCheck>(call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    let check: T;
    try {
      check = await call(AbortSignal.timeout(10_000));
    } catch (err) {
      // Both checks are reads, so any transport failure may be repeated.
      throw new JobBusyError(`gateway check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (check.status === 429 || check.status >= 500) {
      throw new JobBusyError(`gateway check failed: HTTP ${check.status}`, check.retryAfterMs);
    }
    return check;
  };
  const bare = (await read((signal) => probeWithoutKey(target.baseUrl, signal))).status;
  if (bare !== 401) {
    throw new Error(`${urlVar} does not refuse a request without a key (HTTP ${bare}), so it is not the gateway; nothing was sent to it`);
  }
  const key = await read((signal) => readKeyCapabilities(target, signal));
  if (key.status === 401 || key.status === 403) throw new JobAuthError(`the gateway rejected the key (HTTP ${key.status})`);
  if (!key.supported) {
    throw new CaptureSuppressionError(
      "the gateway does not advertise the content-capture opt-out on /portal/me (HOMESERVER_EXPOSURE_FINGERPRINT_KEY); no prompt was sent",
    );
  }
  const allowed = Array.isArray(key.models) ? [...key.models].sort() : key.models;
  if (key.tier !== "owner" || key.scope !== "inference" || JSON.stringify(allowed) !== JSON.stringify([...new Set(models)].sort())) {
    throw new JobAuthError(`the key must be an owner key with scope inference, limited to ${models.join(", ")}; no prompt was sent`);
  }
}

/** One suppressed chat completion; `read` gets the successful response and is covered by the timeout. */
export async function callJobChat<T>(
  target: GatewayJobTarget,
  body: unknown,
  opts: { job: string; timeoutMs: number },
  read: (resp: Response) => Promise<T>,
): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs);
  try {
    let resp: Response;
    try {
      resp = await postSuppressedChat(target, body, { signal: ac.signal, job: opts.job, clientLabel: opts.job });
    } catch (err) {
      // After dispatch the gateway may already be running the request: a failed call, never a repeat.
      if (!failedBeforeDispatch(err)) throw err;
      throw new JobBusyError(`gateway unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!resp.ok) {
      const { message: msg, code } = await describeHttpFailure(resp, target.apiKey);
      if (resp.status === 401 || resp.status === 403) throw new JobAuthError(msg);
      if (resp.status === 429 || resp.status === 503) {
        throw new JobBusyError(msg, parseRetryAfterMs(resp.headers.get("retry-after")));
      }
      throw new JobHttpError(msg, resp.status, code);
    }
    return await read(resp);
  } finally {
    clearTimeout(timer);
  }
}

export const sleepMs = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const BUSY_RETRIES = 3;
const BUSY_RETRY_DEFAULT_MS = 15_000;

/** A job stops after this many calls in a row that stay busy through every retry. */
export const MAX_CONSECUTIVE_BLOCKED_CALLS = 3;

/** Retry a busy gateway a bounded number of times, waiting as long as its Retry-After asks. */
export async function retryWhileBusy<T>(
  callOnce: () => Promise<T>,
  opts?: { retries?: number; sleep?: (ms: number) => Promise<void> },
): Promise<T> {
  const retries = opts?.retries ?? BUSY_RETRIES;
  const sleep = opts?.sleep ?? sleepMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce();
    } catch (err) {
      if (!(err instanceof JobBusyError) || attempt >= retries) throw err;
      await sleep(err.retryAfterMs ?? BUSY_RETRY_DEFAULT_MS);
    }
  }
}

/** How long to wait before the next call after one ended with `err`; 0 unless the gateway was busy. */
export function cooldownAfterMs(err: unknown): number {
  return err instanceof JobBusyError ? (err.retryAfterMs ?? BUSY_RETRY_DEFAULT_MS) : 0;
}
