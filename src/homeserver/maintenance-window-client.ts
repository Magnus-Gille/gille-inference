import { assertUnitName, waitForUnitsGone, type GuardWaitDependencies, type WindowUnitGuard } from "./gpu-unit-guard.js";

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
  /** INFER-604: "single" = one confirmed job-queue hold covers the window (validated by callers). */
  holdModel?: unknown;
  /** INFER-604: ISO end of that hold, or null when no queue is installed (validated by callers). */
  jobHoldExpiresAt?: unknown;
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
    }),
    "opening exclusive maintenance window",
  ) as Partial<OpenResponse>;
  if (typeof openedBody?.token !== "string" || openedBody.token.length === 0) {
    throw new Error("gateway returned a malformed maintenance-window response");
  }

  let childExitCode = 1;
  let childError: unknown;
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
    try {
      childExitCode = await deps.runChild(plan.command, openedBody.evidence, childAbort.signal, childDeadlineAt);
    } finally {
      clearTimeout(expiryTimer);
    }
  } catch (error) {
    childError = error;
  } finally {
    if (deps.canReleaseWindow && !deps.canReleaseWindow()) {
      throw new Error("maintenance window retained until server expiry: runtime cleanup is unverified; operator intervention required", { cause: childError });
    }
    await parseJsonResponse(
      await deps.fetch(url, {
        method: "POST",
        headers: authHeaders(deps.apiKey),
        body: JSON.stringify({ action: "close", token: openedBody.token }),
        signal: AbortSignal.timeout(RESTORE_REQUEST_TIMEOUT_MS),
      }),
      "restoring exclusive maintenance window",
    );
    const status = await parseJsonResponse(
      await deps.fetch(url, {
        method: "GET",
        headers: authHeaders(deps.apiKey),
        signal: AbortSignal.timeout(RESTORE_REQUEST_TIMEOUT_MS),
      }),
      "verifying maintenance-window restore",
    ) as { active?: unknown };
    if (status.active !== false) throw new Error("gateway did not verify maintenance-window restore");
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

/**
 * INFER-599: a child that crashes can leave a system unit on the GPU. However the child ends, the
 * window is released only once every guarded unit is proven gone; until then the fence stays, at
 * most to the gateway's own expiry. A null guard (not Linux) keeps the unconditional release.
 */
export async function runGuardedMaintenanceCommand(
  plan: MaintenanceWindowClientPlan,
  deps: MaintenanceWindowClientDependencies,
  guard: WindowUnitGuard | null,
  waiting: GuardWaitDependencies,
): Promise<MaintenanceWindowClientEvidence> {
  if (guard === null) return runMaintenanceWindowCommand(plan, deps);
  let unitsGone = true;
  return runMaintenanceWindowCommand(plan, {
    ...deps,
    canReleaseWindow: () => unitsGone && (deps.canReleaseWindow?.() ?? true),
    runChild: async (command, opened, signal, childDeadlineAt) => {
      unitsGone = false;
      try {
        return await deps.runChild(command, opened, signal, childDeadlineAt);
      } finally {
        unitsGone = await waitForUnitsGone(guard, Date.parse(opened.expiresAt), waiting);
      }
    },
  });
}

/**
 * The gateway origin that will receive the admin key. There is no default: the live gateway does not
 * listen on loopback, so a guess would aim at the wrong origin (INFER-563).
 */
export function requiredGatewayOrigin(name: string, raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") {
    throw new Error(`${name} is required: use the verified gateway origin (deploy/README.md)`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) origin`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) || url.username !== "" || url.password !== "" ||
    (url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== ""
  ) {
    throw new Error(`${name} must be an HTTP(S) origin without credentials, path, query, or fragment`);
  }
  return url.origin;
}

export function parseMaintenanceWindowArgs(argv: string[]): MaintenanceWindowClientPlan & { evidencePath?: string; guardUnits: string[] } {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) {
    throw new Error("usage: maintenance-window --base-url URL [--ttl-seconds N] [--drain-timeout-seconds N] [--evidence FILE] [--guard-unit NAME.service]... -- command ...");
  }
  const flags = argv.slice(0, separator);
  const value = (name: string): string | undefined => {
    const index = flags.indexOf(name);
    if (index < 0) return undefined;
    const result = flags[index + 1];
    if (result === undefined || result.startsWith("--")) throw new Error(`${name} requires a value`);
    return result;
  };
  const known = new Set(["--base-url", "--ttl-seconds", "--drain-timeout-seconds", "--evidence", "--guard-unit"]);
  const guardUnits: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i += 2) {
    if (!known.has(flags[i]!)) throw new Error(`unknown maintenance-window flag: ${flags[i]}`);
    if (seen.has(flags[i]!) && flags[i] !== "--guard-unit") throw new Error(`duplicate maintenance-window flag: ${flags[i]}`);
    seen.add(flags[i]!);
    if (flags[i + 1] === undefined) throw new Error(`${flags[i]} requires a value`);
    if (flags[i] === "--guard-unit") guardUnits.push(assertUnitName(flags[i + 1]!));
  }
  const parseBounded = (name: string, raw: string | undefined, fallback: number, max: number): number => {
    const number = raw === undefined ? fallback : Number(raw);
    if (!Number.isFinite(number) || number <= 0 || number > max) {
      throw new Error(`${name} must be greater than zero and at most ${max}`);
    }
    return number;
  };
  const baseUrl = requiredGatewayOrigin("--base-url", value("--base-url"));
  return {
    baseUrl,
    ttlSeconds: parseBounded("--ttl-seconds", value("--ttl-seconds"), 3_600, 86_400),
    drainTimeoutSeconds: parseBounded("--drain-timeout-seconds", value("--drain-timeout-seconds"), 60, 600),
    evidencePath: value("--evidence"),
    guardUnits,
    command: argv.slice(separator + 1),
  };
}
