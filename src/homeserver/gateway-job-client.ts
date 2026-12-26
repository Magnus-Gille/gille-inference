/**
 * Shared client rules for scheduled jobs (harvest, gate-chat-replay) that need local inference.
 *
 * ADR-010: such a job calls the authenticated, admitted gateway, never the model backend directly.
 * This module resolves and validates that target, reads the key from a private file, and defines the
 * errors a job must not swallow.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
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
 * POST one chat completion to the gateway with content capture suppressed. A redirect is never
 * followed and is fatal, like a missing acknowledgement: both throw CaptureSuppressionError.
 */
export async function postSuppressedChat(
  target: GatewayJobTarget,
  body: unknown,
  opts: { signal: AbortSignal; job: string; clientLabel?: string },
): Promise<Response> {
  const resp = await fetch(`${target.baseUrl}/chat/completions`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${target.apiKey}`,
      [CONTENT_CAPTURE_HEADER]: CONTENT_CAPTURE_NONE,
      ...(opts.clientLabel === undefined ? {} : { "X-M5-Client": opts.clientLabel }),
    },
    body: JSON.stringify(body),
    signal: opts.signal,
  });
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
 * A failed response as `HTTP <status>: <snippet>`, with the key removed before the text is cut.
 * Never rejects: the caller classifies by status, so a body that breaks off must not hide it.
 */
export async function describeHttpFailure(resp: Response, apiKey: string): Promise<string> {
  const text = await resp.text().catch(() => "(response body unreadable)");
  return `HTTP ${resp.status}: ${text.replaceAll(apiKey, "[REDACTED]").slice(0, 160)}`;
}
