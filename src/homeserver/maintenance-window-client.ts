import { parseProbeHealth, type KrutrokProbeHealth } from "./krutrok-protected-state.js";
import { readBounded } from "./strix-residency.js";

export interface MaintenanceWindowClientPlan {
  baseUrl: string;
  ttlSeconds: number;
  drainTimeoutSeconds: number;
  /** Stop child work this long before server TTL so cleanup can finish while exclusion still holds. */
  abortBeforeExpirySeconds?: number;
  command: string[];
}

export interface MaintenanceWindowClientEvidence {
  mode: "exclusive";
  startedAt: string;
  endedAt: string;
  childExitCode: number;
  restored: true;
  runningModels: Array<{ model: string; state: string; ttlSeconds: number | null }>;
}

export interface MaintenanceWindowOpeningEvidence {
  mode: "exclusive";
  startedAt: string;
  expiresAt: string;
  runningModels: Array<{ model: string; state: string; ttlSeconds: number | null }>;
}

interface OpenResponse {
  token: string;
  evidence: MaintenanceWindowOpeningEvidence;
}

const RESTORE_REQUEST_TIMEOUT_MS = 5_000;

export interface MaintenanceWindowClientDependencies {
  fetch: typeof fetch;
  apiKey: string;
  /** Cancels opening before a token exists; child cleanup uses the separately supplied signal. */
  signal?: AbortSignal;
  runChild(
    command: string[],
    opened: MaintenanceWindowOpeningEvidence,
    signal: AbortSignal,
    /** Absolute deadline already clamped to both server expiry and requested TTL. */
    childDeadlineAt: number,
    /** Token-bound proof for the trusted supervisor, intentionally unavailable to subprocesses. */
    verifyWindow: () => Promise<void>,
    /** Retire after the trusted supervisor proves cleanup, before it publishes readiness. */
    retireWindow: (validateProbeHealth?: (health: KrutrokProbeHealth) => void) => Promise<void>,
    /** Read a fresh token-bound protected state without passing the owner credential to the child. */
    verifyProbe: () => Promise<{ health: KrutrokProbeHealth; leaseDigest: string }>,
  ): Promise<number>;
  now?: () => number;
  /** A runtime supervisor may retain exclusion when shutdown/restoration cannot be proved.
   * The server TTL still applies. This does not extend the approved window or report restore.
   * Omitted preserves the existing unconditional close behavior.
   */
  canReleaseWindow?: () => boolean;
}

/** The one credential introduced by this wrapper must never be inherited by the child command. */
export function childEnvironmentWithoutMaintenanceKey(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const childEnvironment = { ...environment };
  delete childEnvironment["M5_MAINTENANCE_KEY"];
  return childEnvironment;
}

function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/admin/maintenance/window`;
}

async function parseJsonResponse(response: Response, operation: string): Promise<unknown> {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null &&
      typeof (body as { error?: { message?: unknown } }).error?.message === "string"
        ? (body as { error: { message: string } }).error.message
        : `HTTP ${response.status}`;
    throw new Error(`${operation} failed: ${message}`);
  }
  return body;
}

function authHeaders(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
}

async function parseBoundedProof(response: Response, description: string): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${description} failed (HTTP ${response.status})`);
  }
  const raw = await readBounded(response, 64 * 1024);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`gateway returned malformed ${description}`);
  }
}

/**
 * Runs one local command inside a server-owned exclusion window. The child inherits exactly the
 * caller's authority; only the admission/lease lifecycle is remote. The opaque release token is
 * held in memory and omitted from returned evidence.
 */
export async function runMaintenanceWindowCommand(
  plan: MaintenanceWindowClientPlan,
  deps: MaintenanceWindowClientDependencies,
): Promise<MaintenanceWindowClientEvidence> {
  if (deps.apiKey.length === 0) throw new Error("M5_MAINTENANCE_KEY is required");
  if (plan.command.length === 0) throw new Error("a command is required after --");
  const abortBeforeExpirySeconds = plan.abortBeforeExpirySeconds ?? Math.min(5, plan.ttlSeconds / 10);
  if (
    !Number.isFinite(abortBeforeExpirySeconds) || abortBeforeExpirySeconds <= 0 ||
    abortBeforeExpirySeconds >= plan.ttlSeconds
  ) {
    throw new Error("abortBeforeExpirySeconds must be finite, greater than zero, and less than ttlSeconds");
  }
  const url = endpoint(plan.baseUrl);
  const openTimeout = AbortSignal.timeout((plan.drainTimeoutSeconds + 10) * 1_000);
  const openedBody = await parseJsonResponse(
    await deps.fetch(url, {
      method: "POST",
      headers: authHeaders(deps.apiKey),
      body: JSON.stringify({
        action: "open",
        ttlSeconds: plan.ttlSeconds,
        drainTimeoutSeconds: plan.drainTimeoutSeconds,
      }),
      signal: deps.signal ? AbortSignal.any([deps.signal, openTimeout]) : openTimeout,
      redirect: "error",
    }),
    "opening exclusive maintenance window",
  ) as Partial<OpenResponse>;
  if (typeof openedBody?.token !== "string" || openedBody.token.length === 0) {
    throw new Error("gateway returned a malformed maintenance-window response");
  }

  let childExitCode = 1;
  let childError: unknown;
  let closeAttempt: Promise<void> | undefined;
  const closeAndReadback = (strictRetirement: boolean,
                            validateProbeHealth?: (health: KrutrokProbeHealth) => void): Promise<void> => {
    // In particular, never repeat a close with an unknown outcome in the outer finally.
    closeAttempt ??= Promise.resolve().then(async () => {
      const response = await deps.fetch(url, {
        method: "POST",
        headers: authHeaders(deps.apiKey),
        body: JSON.stringify({
          action: "close",
          token: openedBody.token,
          ...(validateProbeHealth ? { probeHealth: true } : {}),
        }),
        signal: AbortSignal.timeout(RESTORE_REQUEST_TIMEOUT_MS),
        redirect: "error",
        cache: "no-store",
      });
      const restored = (validateProbeHealth
        ? await parseBoundedProof(response, "exclusive maintenance retirement proof")
        : await parseJsonResponse(response, "restoring exclusive maintenance window")
      ) as { restored?: unknown; active?: unknown; probeHealth?: unknown } | null;
      if (strictRetirement && restored?.restored !== true) {
        throw new Error("gateway did not confirm retirement of the owned maintenance window");
      }
      if (validateProbeHealth) {
        if (restored?.active !== false) throw new Error("gateway did not verify inactive maintenance after retirement");
        validateProbeHealth(parseProbeHealth(restored.probeHealth));
        return;
      }
      const status = await parseJsonResponse(
        await deps.fetch(url, {
          method: "GET",
          headers: authHeaders(deps.apiKey),
          signal: AbortSignal.timeout(RESTORE_REQUEST_TIMEOUT_MS),
          redirect: "error",
          cache: "no-store",
        }),
        "verifying maintenance-window restore",
      ) as { active?: unknown } | null;
      if (status?.active !== false) throw new Error("gateway did not verify maintenance-window restore");
    });
    return closeAttempt;
  };
  try {
    if (
      openedBody.evidence?.mode !== "exclusive" ||
      typeof openedBody.evidence.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(openedBody.evidence.expiresAt)) ||
      !Array.isArray(openedBody.evidence.runningModels)
    ) {
      throw new Error("gateway returned malformed maintenance-window evidence");
    }
    const abortBeforeExpiryMs = abortBeforeExpirySeconds * 1_000;
    const reportedRemainingMs = Date.parse(openedBody.evidence.expiresAt) - (deps.now ?? Date.now)() - abortBeforeExpiryMs;
    // Never trust a malformed/future server timestamp to extend beyond the TTL we requested.
    const remainingMs = Math.min(reportedRemainingMs, plan.ttlSeconds * 1_000 - abortBeforeExpiryMs);
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      throw new Error("exclusive maintenance window has insufficient TTL remaining for safe child execution");
    }
    const childDeadlineAt = (deps.now ?? Date.now)() + remainingMs;
    const childAbort = new AbortController();
    const expiryTimer = setTimeout(
      () => childAbort.abort(new Error("exclusive maintenance window is nearing expiry")),
      remainingMs,
    );
    expiryTimer.unref();
    const token = openedBody.token;
    const { startedAt, expiresAt } = openedBody.evidence;
    let childRunning = true;
    const requireLiveChild = (): void => {
      if (!childRunning || closeAttempt || childAbort.signal.aborted || (deps.now ?? Date.now)() >= childDeadlineAt) {
        throw new Error("exclusive maintenance window is no longer live for this command");
      }
    };
    const verifyProof = async (probeHealth: boolean) => {
      requireLiveChild();
      const response = await deps.fetch(url, {
        method: "POST",
        headers: authHeaders(deps.apiKey),
        body: JSON.stringify({ action: "verify", token, ...(probeHealth ? { probeHealth: true } : {}) }),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([childAbort.signal, AbortSignal.timeout(RESTORE_REQUEST_TIMEOUT_MS)]),
      });
      const proof = await parseBoundedProof(response, "exclusive maintenance window verification") as {
        verified?: boolean; evidence?: MaintenanceWindowOpeningEvidence; probeHealth?: unknown; leaseDigest?: unknown;
      } | null;
      requireLiveChild();
      if (proof?.verified !== true || proof.evidence?.mode !== "exclusive"
        || proof.evidence.startedAt !== startedAt || proof.evidence.expiresAt !== expiresAt) {
        throw new Error("gateway did not verify the owned exclusive maintenance window");
      }
      return proof;
    };
    const verifyWindow = async (): Promise<void> => { await verifyProof(false); };
    const verifyProbe = async () => {
      const proof = await verifyProof(true);
      if (typeof proof.leaseDigest !== "string" || proof.leaseDigest.length !== 64
        || !/^[0-9a-f]{64}$/.test(proof.leaseDigest)) {
        throw new Error("gateway did not verify the probe lease recovery identity");
      }
      return { health: parseProbeHealth(proof.probeHealth), leaseDigest: proof.leaseDigest };
    };
    const retireWindow = async (validateProbeHealth?: (health: KrutrokProbeHealth) => void): Promise<void> => {
      if (!childRunning || deps.canReleaseWindow?.() !== true) {
        throw new Error("maintenance window retained: runtime cleanup is unverified");
      }
      await closeAndReadback(true, validateProbeHealth);
    };
    try {
      childExitCode = await deps.runChild(plan.command, openedBody.evidence, childAbort.signal,
        childDeadlineAt, verifyWindow, retireWindow, verifyProbe);
    } finally {
      childRunning = false;
      clearTimeout(expiryTimer);
    }
  } catch (error) {
    childError = error;
  } finally {
    if (closeAttempt) {
      await closeAttempt;
    } else {
      if (deps.canReleaseWindow && !deps.canReleaseWindow()) {
        throw new Error("maintenance window retained until server expiry: runtime cleanup is unverified; operator intervention required", { cause: childError });
      }
      await closeAndReadback(false);
    }
  }
  if (childError !== undefined) throw childError;
  const endedAt = new Date((deps.now ?? Date.now)()).toISOString();
  return {
    mode: "exclusive",
    startedAt: openedBody.evidence!.startedAt,
    endedAt,
    childExitCode,
    restored: true,
    runningModels: openedBody.evidence!.runningModels,
  };
}

export function parseMaintenanceWindowArgs(argv: string[]): MaintenanceWindowClientPlan & { evidencePath?: string } {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) {
    throw new Error("usage: maintenance-window [--base-url URL] [--ttl-seconds N] [--drain-timeout-seconds N] [--evidence FILE] -- command ...");
  }
  const flags = argv.slice(0, separator);
  const value = (name: string): string | undefined => {
    const index = flags.indexOf(name);
    if (index < 0) return undefined;
    const result = flags[index + 1];
    if (result === undefined || result.startsWith("--")) throw new Error(`${name} requires a value`);
    return result;
  };
  const known = new Set(["--base-url", "--ttl-seconds", "--drain-timeout-seconds", "--evidence"]);
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i += 2) {
    if (!known.has(flags[i]!)) throw new Error(`unknown maintenance-window flag: ${flags[i]}`);
    if (seen.has(flags[i]!)) throw new Error(`duplicate maintenance-window flag: ${flags[i]}`);
    seen.add(flags[i]!);
    if (flags[i + 1] === undefined) throw new Error(`${flags[i]} requires a value`);
  }
  const parseBounded = (name: string, raw: string | undefined, fallback: number, max: number): number => {
    const number = raw === undefined ? fallback : Number(raw);
    if (!Number.isFinite(number) || number <= 0 || number > max) {
      throw new Error(`${name} must be greater than zero and at most ${max}`);
    }
    return number;
  };
  const rawBaseUrl = value("--base-url") ?? "http://127.0.0.1:8080";
  let baseUrl: URL;
  try {
    baseUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error("--base-url must be a valid HTTP(S) origin");
  }
  if (
    !["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username !== "" ||
    baseUrl.password !== "" || (baseUrl.pathname !== "" && baseUrl.pathname !== "/") ||
    baseUrl.search !== "" || baseUrl.hash !== ""
  ) {
    throw new Error("--base-url must be an HTTP(S) origin without credentials, path, query, or fragment");
  }
  return {
    baseUrl: baseUrl.origin,
    ttlSeconds: parseBounded("--ttl-seconds", value("--ttl-seconds"), 3_600, 86_400),
    drainTimeoutSeconds: parseBounded("--drain-timeout-seconds", value("--drain-timeout-seconds"), 60, 600),
    evidencePath: value("--evidence"),
    command: argv.slice(separator + 1),
  };
}
