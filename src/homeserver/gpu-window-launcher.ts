/**
 * Window-bound GPU launcher (INFER-599).
 *
 * Runs one owner-approved job as a transient SYSTEM unit with the GPU groups, inside an exclusive
 * maintenance window that this same process opens and holds:
 *
 *   last possible start + RuntimeMaxSec + 2 x TimeoutStopSec  <  work deadline  <  gateway fence expiry
 *
 * RuntimeMaxSec comes from the expiry the gateway granted, never from the caller. The window is
 * released only after systemd and the cgroup both show the unit gone, the host is healthy and
 * llama-swap holds the models it held before; otherwise the gateway keeps the fence until its TTL. If this process is killed, nothing closes the window, and systemd ends
 * the unit before the fence does.
 */
import { isAbsolute } from "node:path";
import {
  runMaintenanceWindowCommand,
  type MaintenanceWindowClientEvidence,
  type MaintenanceWindowOpeningEvidence,
} from "./maintenance-window-client.js";
import { residentDriftProblem } from "./release-canary.js";

const GIB = 1024 ** 3;
export const GPU_UNIT_STOP_TIMEOUT_SECONDS = 30;
/** systemd restarts TimeoutStopSec for the remaining processes when the main one exits late. */
export const GPU_UNIT_STOP_SECONDS = 2 * GPU_UNIT_STOP_TIMEOUT_SECONDS;
/** A unit whose start is delayed longer than this refuses to run its command. */
export const GPU_UNIT_START_ALLOWANCE_SECONDS = 30;
/** Between the unit's latest end and the fence expiry: verification, close, clock slack. */
export const GPU_WINDOW_MARGIN_SECONDS = 60;
/** Extra room, after the unit, to load the models that were resident before the window. */
export const GPU_WINDOW_RESTORE_SECONDS = 600;
export const GPU_UNIT_MIN_RUNTIME_SECONDS = 60;
/** Usable host memory that must remain even if the job uses its whole cap; also the stop floor. */
export const GPU_HOST_FLOOR_BYTES = 8 * GIB;
const POLL_MS = 5_000;
const WINDOW_ERRORS_BEFORE_STOP = 3;
/** How long memory, the gateway or llama-swap may take to settle after the job. */
const SETTLE_SECONDS = 30;

export interface GpuLaunchPlan {
  baseUrl: string;
  ttlSeconds: number;
  drainTimeoutSeconds: number;
  slug: string;
  memoryMaxGib: number;
  memoryHighGib: number | null;
  workingDirectory: string;
  unloadResidents: boolean;
  /** The resident models the owner approved unloading ("-" = none), or null without --unload-residents. */
  approvedResidents: string | null;
  dryRun: boolean;
  evidencePath: string | null;
  command: string[];
}

export const GPU_LAUNCH_USAGE =
  "usage: maintenance:gpu --memory-max-gib N [--memory-high-gib N] [--name SLUG] [--working-directory DIR] " +
  "[--base-url URL] [--ttl-seconds N] [--drain-timeout-seconds N] [--unload-residents MODEL,...|-] [--evidence FILE] " +
  "[--dry-run] -- /absolute/command args...";

export function parseGpuLaunchArgs(argv: string[], cwd: string): GpuLaunchPlan {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) throw new Error(GPU_LAUNCH_USAGE);
  const valued = new Set(["--memory-max-gib", "--memory-high-gib", "--name", "--working-directory", "--base-url", "--ttl-seconds", "--drain-timeout-seconds", "--evidence", "--unload-residents"]);
  const switches = new Set(["--dry-run"]);
  const values = new Map<string, string>();
  for (let i = 0; i < separator; i++) {
    const flag = argv[i]!;
    if (values.has(flag)) throw new Error(`duplicate flag: ${flag}`);
    if (switches.has(flag)) { values.set(flag, ""); continue; }
    if (!valued.has(flag)) throw new Error(`unknown flag: ${flag}\n${GPU_LAUNCH_USAGE}`);
    const next = argv[++i];
    if (i >= separator || next === undefined || next.startsWith("--")) throw new Error(`${flag} requires a value`);
    values.set(flag, next);
  }
  const integer = (flag: string, fallback: number | null, min: number, max: number): number => {
    const raw = values.get(flag);
    if (raw === undefined && fallback !== null) return fallback;
    const n = Number(raw);
    if (raw === undefined || !/^[0-9]+$/.test(raw) || n < min || n > max) throw new Error(`${flag} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const memoryMaxGib = integer("--memory-max-gib", null, 1, 120);
  const memoryHighGib = values.has("--memory-high-gib") ? integer("--memory-high-gib", null, 1, memoryMaxGib) : null;
  const slug = values.get("--name") ?? "job";
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) throw new Error("--name must be a short lowercase slug");
  const workingDirectory = values.get("--working-directory") ?? cwd;
  // systemd expands % in unit settings; quotes and control characters have no safe spelling there.
  if (!isAbsolute(workingDirectory) || /[%"'\\\p{Cc}]/u.test(workingDirectory)) throw new Error("--working-directory must be a plain absolute path");
  const ttlSeconds = integer("--ttl-seconds", 3_600, 300, 86_400);
  const approvedResidents = values.get("--unload-residents") ?? null;
  const unloadResidents = approvedResidents !== null;
  if (approvedResidents !== null && residentDriftProblem(approvedResidents, []) !== null) {
    throw new Error("--unload-residents needs the approved models as a,b or - for none");
  }
  if (unitRuntimeSeconds((ttlSeconds - abortBeforeExpirySeconds({ unloadResidents })) * 1_000, 0) < GPU_UNIT_MIN_RUNTIME_SECONDS) {
    throw new Error("--ttl-seconds leaves no time for the job after start, stop and restoration");
  }
  const command = argv.slice(separator + 1);
  if (!isAbsolute(command[0]!)) throw new Error("the command must be an absolute path");
  if (command.some((a) => a.includes("\0"))) throw new Error("the command contains a NUL byte");
  return {
    baseUrl: values.get("--base-url") ?? "http://127.0.0.1:8080",
    ttlSeconds,
    drainTimeoutSeconds: integer("--drain-timeout-seconds", 60, 1, 600),
    slug,
    memoryMaxGib,
    memoryHighGib,
    workingDirectory,
    unloadResidents,
    approvedResidents,
    dryRun: values.has("--dry-run"),
    evidencePath: values.get("--evidence") ?? null,
    command,
  };
}

export function abortBeforeExpirySeconds(plan: Pick<GpuLaunchPlan, "unloadResidents">): number {
  return GPU_WINDOW_MARGIN_SECONDS + (plan.unloadResidents ? GPU_WINDOW_RESTORE_SECONDS : 0);
}

/** Longest runtime such that even a late start and a full stop timeout end by `workDeadlineAt`. */
export function unitRuntimeSeconds(workDeadlineAt: number, now: number): number {
  return Math.floor((workDeadlineAt - now) / 1_000) - GPU_UNIT_START_ALLOWANCE_SECONDS - GPU_UNIT_STOP_SECONDS;
}

/**
 * Runs first in the unit. Refuses a late start (systemd counts RuntimeMaxSec from the start, so a
 * delayed start would move the end), then runs the command read from a private file. That keeps
 * the command out of the unit definition, sudo's log and the journal. It stays as the parent
 * because systemd reports a main process killed by TERM, INT, HUP or PIPE as a success; here such
 * a job ends as 128 + signal.
 */
const UNIT_ENTRY = [
  '(( EPOCHSECONDS <= $2 )) || { echo "gpu unit started too late; refused" >&2; exit 75; }',
  'mapfile -d "" -t argv < "$1" && (( ${#argv[@]} > 0 )) || { echo "gpu unit command file unreadable" >&2; exit 74; }',
  "trap : TERM INT HUP",
  '"${argv[@]}"',
  "exit $?",
].join("\n");

export interface GpuUnitIdentity {
  user: string;
  uid: number;
  group: string;
  path: string;
}

export interface GpuUnitLaunch {
  unit: string;
  argv: string[];
}

/** `sudo` arguments that start the unit. The command itself is only in `commandFile`. */
export function gpuUnitLaunch(options: {
  plan: Pick<GpuLaunchPlan, "slug" | "memoryMaxGib" | "memoryHighGib" | "workingDirectory">;
  identity: GpuUnitIdentity;
  runId: string;
  commandFile: string;
  runtimeSeconds: number;
  now: number;
}): GpuUnitLaunch {
  const { plan, identity, runId, runtimeSeconds, now } = options;
  if (identity.uid === 0 || identity.user === "root") throw new Error("the GPU unit must run as the owner, not root");
  if (!/^[0-9a-f]{8}$/.test(runId)) throw new Error("invalid run id");
  if (!Number.isInteger(runtimeSeconds) || runtimeSeconds < GPU_UNIT_MIN_RUNTIME_SECONDS) throw new Error("the maintenance window is too short for this unit");
  const name = `gille-gpu-${plan.slug}-${runId}`;
  const properties = [
    "Type=exec",
    `WorkingDirectory=${plan.workingDirectory}`,
    // The INFER-595 host guard took these groups from login accounts.
    "SupplementaryGroups=render video",
    `RuntimeMaxSec=${runtimeSeconds}`,
    `TimeoutStartSec=${GPU_UNIT_START_ALLOWANCE_SECONDS}`,
    `TimeoutStopSec=${GPU_UNIT_STOP_TIMEOUT_SECONDS}`,
    "Restart=no",
    "KillMode=control-group",
    "SendSIGKILL=yes",
    `MemoryMax=${plan.memoryMaxGib}G`,
    ...(plan.memoryHighGib === null ? [] : [`MemoryHigh=${plan.memoryHighGib}G`]),
    "MemorySwapMax=0",
    "TasksMax=4096",
    "OOMPolicy=kill",
    "OOMScoreAdjust=1000",
    "LimitCORE=0",
    // No sudo from inside, nor by way of the owner's own service manager: a process started there
    // would be outside this unit.
    "NoNewPrivileges=yes",
    `InaccessiblePaths=-/run/user/${identity.uid}`,
    // Loopback only. Literal prefixes: systemd on the M5 rejects the address aliases here.
    "IPAddressDeny=0.0.0.0/0 ::/0",
    "IPAddressAllow=127.0.0.0/8 ::1/128",
    `Environment=PATH=${identity.path}`,
    // The moment systemd stops the unit, for drivers that plan their own cleanup.
    `Environment=M5_MAINTENANCE_CHILD_DEADLINE_AT=${now + runtimeSeconds * 1_000}`,
  ];
  return {
    unit: `${name}.service`,
    argv: [
      "-n", "/usr/bin/systemd-run", `--unit=${name}`, `--description=GPU job ${plan.slug} (${runId})`,
      "--collect", "--wait", "--pipe", "--expand-environment=no",
      `--uid=${identity.user}`, `--gid=${identity.group}`,
      ...properties.flatMap((p) => ["-p", p]),
      "/bin/bash", "-c", UNIT_ENTRY, "gille-gpu", options.commandFile,
      String(Math.floor(now / 1_000) + GPU_UNIT_START_ALLOWANCE_SECONDS),
    ],
  };
}

export interface HostReading {
  usableBytes: number;
  oomKill: number | null;
}

export interface GpuLaunchDependencies {
  apiKey: string;
  fetch: typeof fetch;
  identity: GpuUnitIdentity;
  runId: string;
  /** Operator interruption (SIGINT, SIGTERM, SIGHUP). */
  termination: AbortSignal;
  /** Starts `sudo <argv>`; settles when that client has exited, rejects if it was killed. Never kills it. */
  startClient(argv: string[]): Promise<number>;
  /** Asks systemd to stop the unit without waiting; a failure is logged and retried. */
  requestStop(unit: string): Promise<void>;
  unitIsGone(unit: string): Promise<boolean>;
  writeCommandFile(command: string[]): Promise<string>;
  removeCommandFile(path: string): Promise<void>;
  readHost(): Promise<HostReading>;
  /** Unloads every llama-swap model and waits until none is left. */
  unloadResidents(signal: AbortSignal): Promise<void>;
  /** Loads these models, one request each. The launcher checks the result with `residency`. */
  loadResidents(models: string[], signal: AbortSignal): Promise<void>;
  /** What llama-swap holds now, in any state. */
  residency(): Promise<Array<{ model: string; state: string }>>;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  runWindow?: typeof runMaintenanceWindowCommand;
}

export interface GpuLaunchOutcome {
  unit: string | null;
  exitCode: number;
  /** Why the unit was stopped before its job was done, or null when it ended by itself or from outside. */
  stopReason: string | null;
  runtimeSeconds: number | null;
  windowLost: boolean;
  /** Null when no residents were unloaded. */
  residentsRestored: boolean | null;
  /** Null when the window was not closed by us; then `error` says why. */
  window: MaintenanceWindowClientEvidence | null;
  error: string | null;
}

/** Carries what is known about the run when it ends without a clean window release or start. */
export class GpuLaunchError extends Error {
  constructor(message: string, readonly outcome: GpuLaunchOutcome, options: ErrorOptions) {
    super(message, options);
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** "held" only when the gateway reports the very window we opened. */
async function windowState(plan: GpuLaunchPlan, deps: GpuLaunchDependencies, opened: MaintenanceWindowOpeningEvidence): Promise<"held" | "lost"> {
  const response = await deps.fetch(`${plan.baseUrl.replace(/\/+$/, "")}/admin/maintenance/window`, {
    method: "GET", headers: { authorization: `Bearer ${deps.apiKey}` }, redirect: "error", signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as { active?: unknown; evidence?: { mode?: unknown; startedAt?: unknown; expiresAt?: unknown } | null };
  return body.active === true && body.evidence?.mode === "exclusive" &&
    body.evidence.startedAt === opened.startedAt && body.evidence.expiresAt === opened.expiresAt ? "held" : "lost";
}

/** Opens the window, runs the unit, proves it gone, restores residents, then releases the window. */
export async function runGpuUnitInWindow(plan: GpuLaunchPlan, deps: GpuLaunchDependencies): Promise<GpuLaunchOutcome> {
  let launch: GpuUnitLaunch | null = null;
  let launched = false;
  let provenGone = false;
  let stopReason: string | null = null;
  let runtimeSeconds: number | null = null;
  let windowLost = false;
  let residentsRestored: boolean | null = null;
  let jobError: unknown;
  let oomBaseline: number | null = null;
  /** Sticky: a memory or OOM stop is not forgotten when the memory comes back. */
  let hostUnsafe: string | null = null;
  /** True once the host is back in its opening state after a job or an unload. */
  let safeToRelease = false;
  let touched = false;
  let cleanupProblem: string | null = null;
  const reserveSeconds = abortBeforeExpirySeconds(plan);

  const runChild = async (_command: string[], opened: MaintenanceWindowOpeningEvidence, expiry: AbortSignal, workDeadlineAt: number): Promise<number> => {
    const interrupted = (): string | null =>
      deps.termination.aborted ? errorText(deps.termination.reason) : expiry.aborted ? "the maintenance window is nearing its end" : null;
    const refuseIfInterrupted = (): void => {
      const why = interrupted();
      if (why !== null) throw new Error(`GPU job not started: ${why}`);
    };
    const residents = opened.runningModels.map((m) => m.model);
    if (plan.unloadResidents) {
      if (opened.runningModels.some((m) => m.state !== "ready")) throw new Error("a resident model is not in the ready state; nothing was unloaded");
      const drift = residentDriftProblem(plan.approvedResidents ?? "-", opened.runningModels);
      if (drift !== null) throw new Error(`${drift}; nothing was unloaded`);
    }
    const requireHeld = async (): Promise<void> => {
      if ((await windowState(plan, deps, opened)) === "held") return;
      windowLost = true;
      throw new Error("the gateway no longer reports our maintenance window");
    };
    let unloadTouched = false;
    let commandFile: string | null = null;
    let exitCode = 1;
    let failure: unknown;
    try {
      const before = await deps.readHost();
      oomBaseline = before.oomKill;
      if (oomBaseline === null) throw new Error("the host OOM counter is unreadable");
      if (plan.unloadResidents) {
        await requireHeld();
        refuseIfInterrupted();
        unloadTouched = true;
        touched = true;
        await deps.unloadResidents(AbortSignal.any([deps.termination, expiry]));
      }
      const needed = plan.memoryMaxGib * GIB + GPU_HOST_FLOOR_BYTES;
      let host = await deps.readHost();
      // Memory of a just-unloaded model comes back with a delay.
      for (let i = 0; plan.unloadResidents && host.usableBytes < needed && i < 30 && interrupted() === null; i++) {
        await deps.sleep(1_000);
        host = await deps.readHost();
      }
      if (host.oomKill !== oomBaseline) throw new Error("the host OOM counter changed before the job started");
      if (host.usableBytes < needed) {
        throw new Error(`too little free memory: ${(host.usableBytes / GIB).toFixed(1)} GiB usable, need ${plan.memoryMaxGib} GiB for the job plus ${GPU_HOST_FLOOR_BYTES / GIB} GiB for the host`);
      }
      commandFile = await deps.writeCommandFile(plan.command);
      // Last check before the GPU is touched: the gateway itself still reports our window.
      await requireHeld();
      refuseIfInterrupted();
      const now = deps.now();
      runtimeSeconds = unitRuntimeSeconds(workDeadlineAt, now);
      launch = gpuUnitLaunch({ plan, identity: deps.identity, runId: deps.runId, commandFile, runtimeSeconds, now });
      deps.log(`starting ${launch.unit}, at most ${runtimeSeconds} s`);

      // Set before the start: a failed or interrupted start does not prove that nothing started.
      launched = true;
      touched = true;
      const unit = launch.unit;
      let clientDone = false;
      const client = deps.startClient(launch.argv).then(
        (code) => { exitCode = code; },
        (error: unknown) => { failure = error; },
      ).finally(() => { clientDone = true; });

      const stopSignal = AbortSignal.any([deps.termination, expiry]);
      const stopRequested = new Promise<void>((resolve) => {
        if (stopSignal.aborted) resolve();
        else stopSignal.addEventListener("abort", () => resolve(), { once: true });
      });
      let windowErrors = 0;
      while (!clientDone && stopReason === null) {
        await Promise.race([client, stopRequested, deps.sleep(POLL_MS)]);
        if (clientDone) break;
        stopReason = interrupted();
        if (stopReason !== null) break;
        try {
          if ((await windowState(plan, deps, opened)) === "held") windowErrors = 0;
          else { windowLost = true; stopReason = "the gateway no longer reports our maintenance window"; }
        } catch (error) {
          windowErrors += 1;
          if (windowErrors >= WINDOW_ERRORS_BEFORE_STOP) stopReason = `the maintenance window could not be verified: ${errorText(error)}`;
        }
        try {
          const sample = await deps.readHost();
          if (sample.oomKill === null || sample.oomKill !== oomBaseline) hostUnsafe = "the host OOM counter changed";
          else if (sample.usableBytes < GPU_HOST_FLOOR_BYTES) hostUnsafe = "usable host memory fell below 8 GiB";
        } catch (error) {
          hostUnsafe = `host memory is unreadable: ${errorText(error)}`;
        }
        stopReason ??= hostUnsafe;
      }
      // systemd ends the unit itself at RuntimeMaxSec, before our own deadline signal.
      if (stopReason === null && exitCode !== 0 && deps.now() >= now + runtimeSeconds * 1_000) stopReason = "the job reached its time limit";
      if (stopReason !== null) deps.log(`${unit} ends early: ${stopReason}`);

      // Ends only with proof, or when the gateway's own expiry has passed. The client must have
      // exited too, since a start request still in flight could create the unit after the check.
      const giveUpAt = Math.max(deps.now() + (GPU_UNIT_STOP_SECONDS + 30) * 1_000, workDeadlineAt + reserveSeconds * 1_000);
      // A client that died, or failed to talk to systemd (exit 1), may leave a start that systemd
      // has yet to act on. Past the latest start the entry above refuses to run the job.
      const startSettledAt = now + (GPU_UNIT_START_ALLOWANCE_SECONDS + 1) * 1_000;
      const startSettled = (): boolean => clientDone && ((failure === undefined && exitCode !== 1) || deps.now() > startSettledAt);
      let goneReadings = 0;
      for (let round = 0; ; round++) {
        const gone = await deps.unitIsGone(unit).catch(() => false);
        goneReadings = gone && startSettled() ? goneReadings + 1 : 0;
        if (goneReadings >= 2) { provenGone = true; break; }
        if (deps.now() >= giveUpAt) break;
        if (!gone && round % 5 === 0) await deps.requestStop(unit).catch((error: unknown) => deps.log(`stop request failed: ${errorText(error)}`));
        await deps.sleep(1_000);
      }
      if (!provenGone) {
        throw new Error(`${unit} could not be proven stopped; check it with: systemctl status ${unit}`, { cause: failure });
      }
      if (failure !== undefined) throw failure;
      if (stopReason !== null && exitCode === 0) exitCode = 1;
      return exitCode;
    } catch (error) {
      jobError = error;
      throw error;
    } finally {
      if (commandFile !== null && (!launched || provenGone)) await deps.removeCommandFile(commandFile).catch(() => undefined);
      // An unproven unit may still hold the GPU: touch nothing more and keep the fence.
      if ((launched || unloadTouched) && (!launched || provenGone)) {
        try {
          await settleHost(opened, residents, unloadTouched);
          safeToRelease = true;
        } catch (error) {
          cleanupProblem = errorText(error);
          deps.log(`the window is kept until its expiry: ${cleanupProblem}`);
        }
      }
    }
  };

  /** Retries until `check` returns null; throws its last problem when the time is up. */
  const settled = async (check: () => Promise<string | null>): Promise<void> => {
    const until = deps.now() + SETTLE_SECONDS * 1_000;
    for (;;) {
      const problem = await check().catch(errorText);
      if (problem === null) return;
      if (deps.now() >= until) throw new Error(problem);
      await deps.sleep(1_000);
    }
  };

  /**
   * Once the job is gone (or never started): proves the host healthy and llama-swap back to the
   * opening models. Any throw keeps the fence, because production must not return to a host in an
   * unknown state, and no model is loaded on one that just ran out of memory.
   */
  const settleHost = async (opened: MaintenanceWindowOpeningEvidence, residents: string[], unloaded: boolean): Promise<void> => {
    if (unloaded && residents.length > 0) residentsRestored = false;
    const refuseAfterOom = async (): Promise<void> => {
      const { oomKill } = await deps.readHost();
      if (oomKill === null || oomKill !== oomBaseline) hostUnsafe ??= "the host OOM counter changed";
      if (hostUnsafe !== null) throw new Error(`host safety stop, check the host before production returns: ${hostUnsafe}`);
    };
    await refuseAfterOom();
    await settled(async () => ((await deps.readHost()).usableBytes < GPU_HOST_FLOOR_BYTES ? "usable host memory stayed below 8 GiB after the job" : null));
    await settled(async () => {
      windowLost = (await windowState(plan, deps, opened)) !== "held";
      return null;
    });
    if (windowLost) throw new Error("the maintenance window is no longer ours, so the models were left alone");
    if (unloaded) {
      const budget = AbortSignal.timeout(Math.max(1, Math.min(
        GPU_WINDOW_RESTORE_SECONDS * 1_000,
        Date.parse(opened.expiresAt) - deps.now() - GPU_WINDOW_MARGIN_SECONDS * 500,
      )));
      // The job, or an unload that failed halfway, may have left something else loaded.
      if ((await deps.residency()).length > 0) await deps.unloadResidents(budget);
      if (residents.length > 0) await deps.loadResidents(residents, budget);
    }
    // Without --unload-residents a model may have left by its own TTL, but nothing may be added.
    await settled(async () => {
      const now = await deps.residency();
      const extra = now.filter((m) => !residents.includes(m.model)).map((m) => m.model);
      const unready = now.filter((m) => m.state !== "ready").map((m) => m.model);
      const missing = unloaded ? residents.filter((r) => !now.some((m) => m.model === r)) : [];
      const problems = [["unexpected", extra], ["not ready", unready], ["missing", missing]] as const;
      const text = problems.filter(([, models]) => models.length > 0).map(([what, models]) => `${what}: ${models.join(", ")}`).join("; ");
      return text === "" ? null : `llama-swap does not hold the models it held before the window (${text})`;
    });
    await refuseAfterOom();
    if (unloaded && residents.length > 0) residentsRestored = true;
  };

  const outcome = (window: MaintenanceWindowClientEvidence | null, error: string | null): GpuLaunchOutcome => {
    return {
      unit: (launch as GpuUnitLaunch | null)?.unit ?? null,
      exitCode: window?.childExitCode ?? 1,
      stopReason, runtimeSeconds, windowLost, residentsRestored, window, error,
    };
  };
  try {
    const window = await (deps.runWindow ?? runMaintenanceWindowCommand)(
      {
        baseUrl: plan.baseUrl,
        ttlSeconds: plan.ttlSeconds,
        drainTimeoutSeconds: plan.drainTimeoutSeconds,
        abortBeforeExpirySeconds: reserveSeconds,
        command: ["gpu-unit"],
      },
      {
        fetch: deps.fetch,
        apiKey: deps.apiKey,
        signal: deps.termination,
        now: deps.now,
        runChild,
        canReleaseWindow: () => !touched || safeToRelease,
      },
    );
    return outcome(window, null);
  } catch (error) {
    // A failed close must not hide why the job did not run or was stopped.
    const why = [...new Set([
      ...(stopReason === null ? [] : [`the job was stopped: ${stopReason}`]),
      ...(jobError === undefined ? [] : [errorText(jobError)]),
      ...(cleanupProblem === null ? [] : [cleanupProblem]),
      errorText(error),
    ])].join("; ");
    throw new GpuLaunchError(why, outcome(null, why), { cause: error });
  }
}
