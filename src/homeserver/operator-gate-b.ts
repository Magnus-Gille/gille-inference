/**
 * operator-gate-b.ts — guided owner tool for the gate B calibration on the M5 (INFER-577).
 *
 * The owner runs `npm run op -- gate-b <plan|run|status|stop|finish|abort>` in their own shell on
 * the M5. Agents may not run there (ADR-010), so the tool replaces the copy-paste runbook with one
 * checked flow: verify the checkout, read-only preflight, sanitized snapshot, a short-lived admin
 * key minted through the gateway's own mount namespace, a dry run in the exact unit environment
 * that also proves the key's admin scope, one typed confirmation, and the start of the transient
 * `gate-b-<run>` unit. `finish` verifies the window is released, revokes the key and prints the
 * aggregate for INFER-352; `abort` is safe from any state.
 *
 * Design rules (ADR-011 in docs/DECISIONS.md):
 * - The checkout is verified, never changed: the tool does not run git checkout or npm ci.
 * - sudo is taken only after the unprivileged checks; as root only system binaries run, with the
 *   fixed argv shown by `plan`. That is transparency for the owner, not a security boundary.
 * - The key never enters this process: root writes it to /run/m5-op/<run>/maintenance-key and the
 *   unit receives it with LoadCredential=. Every printed line is masked for key-shaped text anyway.
 * - Step status comes from the world (unit state, credential file, window), not only from the run
 *   state file; a unit that exists is never started again.
 * - Children get no pager, no colours and TERM=dumb, so terminals without terminfo work.
 */
import { join } from "node:path";

export const UNIT_PREFIX = "gate-b-";
export const ALIAS_PREFIX = "op-gate-b-";
export const CREDENTIAL_NAME = "m5-maintenance-key";
export const CREDENTIAL_ROOT = "/run/m5-op";
export const PROTECTED_UNITS = ["home-gateway.service", "llama-swap.service", "cloudflared.service"] as const;
export const LLAMASWAP_LISTENER = { host: "127.0.0.1", port: 8091 } as const;
export const LIVE_TREE = "/home/magnus/home-server-eval";
export const LLAMASWAP_CONFIG = "/etc/gille-inference/llama-swap/config.yaml";
export const GATEWAY_ENV = "/etc/gille-inference/gateway/gateway.env";
/** The envelope's cap on one window. */
export const MAX_WINDOW_MS = 3 * 3600_000;
export const MIN_WINDOW_MS = 60 * 60_000;
/** How far ahead a start may be scheduled. */
export const MAX_START_AHEAD_MS = 24 * 3600_000;
/** Key outlives the window by this much: the stop grace (16 min) plus margin, so recovery always has it. */
export const KEY_AFTER_WINDOW_S = 30 * 60;
export const STOP_GRACE = "16min";
export const STOP_WAIT_MS = 17 * 60_000;
export const MIN_SYSTEMD = 250;
export const MAX_LOADS = 39;
export const CONFIRM_WORD = "gate-b";

// ---------------------------------------------------------------------------------------------
// Errors: every failure the owner can meet has a code, a meaning and the next step.

export const OP_ERRORS = {
  LOCKED: ["another op gate-b command is running", "wait for it to finish; if none is running, the lock is stale and is taken over automatically"],
  RUN_IN_PROGRESS: ["a gate B run is already scheduled, running or not yet finished", "use `npm run op -- gate-b status`, then `finish` or `abort`"],
  NO_RUN: ["there is no gate B run to act on", "start one with `npm run op -- gate-b run`"],
  CHECKOUT_DIRTY: ["the checkout has local changes or files git does not track (they could shadow reviewed code)", "commit, stash or delete them (`git status --ignored`), then run again"],
  CHECKOUT_NOT_MERGED: ["HEAD is not a commit on origin/main", "run `git fetch origin && git checkout --detach origin/main && npm ci`, then run again"],
  FETCH_FAILED: ["`git fetch origin main` failed, so the checkout cannot be proven merged", "check the network from the M5 to GitHub, then run again"],
  DEPS_STALE: ["node_modules does not match package-lock.json", "run `npm ci`, then run again"],
  BAD_SCHEDULE: ["the requested start or window end is not allowed", "use --start now|<UTC time ending in Z> and --hours 1..3 (or --window-end <UTC Z>), at most 24 h ahead"],
  SUDO_FAILED: ["sudo did not grant a ticket", "run again and enter your password at the sudo prompt"],
  SUDO_EXPIRED: ["the sudo ticket expired in the middle of the flow", "run the same command again; finished steps are checked, not repeated"],
  SYSTEMD_TOO_OLD: [`systemd is older than ${MIN_SYSTEMD}, so LoadCredential= on a transient unit is not reliable`, "stop here; the tool needs a newer systemd (file an INFER ticket)"],
  PROTECTED_UNIT_DOWN: ["a protected service is not active", "bring it back first (systemctl status <unit>); never calibrate on a degraded box"],
  GATEWAY_NO_PID: ["home-gateway.service has no main process, so the key cannot be minted in its namespace", "start or repair the gateway first (systemctl status home-gateway)"],
  SNAPSHOT_FAILED: ["the sanitized snapshot of the roster and gateway inputs could not be taken", "check that the llama-swap config and gateway env exist at their usual paths"],
  LISTENER_MISMATCH: ["the gateway or llama-swap port is not owned by the expected service", "do not continue; inspect `sudo ss -ltnp` and the unit states"],
  MINT_FAILED: ["minting the short-lived admin key failed; any half-minted key was revoked", "check that the gateway is healthy, then run again"],
  MINT_OUTPUT_INVALID: ["the mint command did not return exactly one key; it was revoked", "run again; if it repeats, file an INFER ticket"],
  KEY_FILE_EXISTS: ["a key file for this run already exists", "run `npm run op -- gate-b abort`, then run again"],
  KEY_MISSING: ["the unit did not receive the maintenance key", "run `npm run op -- gate-b abort`, then run again"],
  KEY_UNAUTHORIZED: ["the gateway does not know the key (401)", "the key expired or was revoked; run `abort`, then `run` again"],
  KEY_AGENT_SCOPE: ["the key is valid but not admin scope (403); an owner key with the default agent scope cannot open the window", "this tool mints its own admin key; run `abort`, then `run` again"],
  KEY_CHECK_FAILED: ["the gateway did not answer the key check", "check `systemctl status home-gateway`, then run again"],
  WINDOW_ACTIVE: ["a maintenance window is already active on the gateway", "wait for it to end (see its expiry), then run again"],
  DRY_RUN_FAILED: ["the dry run did not pass", "read the listed problems; nothing was started and the key was revoked"],
  CANCELLED: ["you did not confirm", "nothing was started and the key was revoked"],
  START_FAILED: ["systemd-run did not start the unit", "the key was revoked; read the systemd message, then run again"],
  STILL_RUNNING: ["the calibration unit is still scheduled or running", "wait, or stop it with `npm run op -- gate-b stop`"],
  WINDOW_HELD: ["the runner kept the window held because it could not prove a safe state", "it is released at the server TTL (expiry shown); then run `finish` again. Check the box before any retry"],
  RECEIPT_MISSING: ["the runner left no receipt", "read `npm run op -- gate-b status` for the journal; then run `abort` to revoke the key"],
  REVOKE_FAILED: ["revoking the short-lived key could not be confirmed", "run the same command again; the key also expires by itself at the time shown"],
  UNIT_STATE_UNKNOWN: ["systemd did not report the unit's state", "nothing was revoked or started; check `systemctl status <unit>`, then run the same command again"],
  STATE_INVALID: ["a run state file under ~/m5-op/gate-b is malformed or does not match its directory", "do not edit these files; inspect it, move it aside, and use `abort` for the run it names"],
  STOP_FAILED: ["systemctl refused to stop the unit", "check `systemctl status <unit>`; nothing was revoked"],
  STOP_TIMEOUT: ["the unit did not stop within the stop grace", "check `systemctl status <unit>`; the window's server TTL is the backstop"],
} as const satisfies Record<string, readonly [string, string]>;

export type OpErrorCode = keyof typeof OP_ERRORS;

export class OpError extends Error {
  constructor(readonly code: OpErrorCode, readonly detail?: string) {
    super(`[${code}] ${OP_ERRORS[code][0]}${detail ? ` (${detail})` : ""}`);
  }
  get next(): string {
    return OP_ERRORS[this.code][1];
  }
}

/** Anything key-shaped is masked before it is printed or stored. */
export function maskSecrets(text: string): string {
  return text.replace(/\bhs_[a-z]+_[A-Za-z0-9_-]+/g, "hs_***").replace(/(authorization:\s*bearer\s+)\S+/gi, "$1***");
}

// ---------------------------------------------------------------------------------------------
// Dependencies (real ones live in scripts/op.ts; tests inject fakes).

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface ExecOptions {
  /** Written to stdin (scripts for `sh -s`). */
  input?: string;
  /** Inherit the terminal (sudo password prompt). */
  interactive?: boolean;
  timeoutMs?: number;
}

export interface OpDeps {
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  now(): number;
  sleep(ms: number): Promise<void>;
  print(line: string): void;
  ask(question: string): Promise<string>;
  readFile(path: string): string | null;
  /** Writes atomically with mode 0600, creating parents with mode 0700. */
  writeFile(path: string, text: string): void;
  appendFile(path: string, text: string): void;
  listDir(path: string): string[];
  /** Creates the directory (0700); false when it already exists. */
  makeDir(path: string): boolean;
  removeDir(path: string): void;
  /** Atomic rename; false when the source is gone or the target exists and is not empty. */
  rename(from: string, to: string): boolean;
  pidAlive(pid: number): boolean;
  pid: number;
  user: string;
  home: string;
  repoDir: string;
  nodePath: string;
}

// ---------------------------------------------------------------------------------------------
// Pure helpers.

export function runIdFor(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "z").replace(/[-:]/g, "").replace("T", "t");
}

export function assertRunId(id: string): void {
  if (!/^\d{8}t\d{6}z$/.test(id)) throw new Error("malformed run id");
}

export const unitFor = (runId: string): string => `${UNIT_PREFIX}${runId}`;
export const aliasFor = (runId: string): string => `${ALIAS_PREFIX}${runId}`;
export const credentialPathFor = (runId: string): string => `${CREDENTIAL_ROOT}/${runId}/${CREDENTIAL_NAME}`;

export interface Schedule {
  /** null: start immediately. */
  startAt: number | null;
  startMs: number;
  windowEndMs: number;
  windowEnd: string;
  runtimeMaxSec: number;
  keyTtlSec: number;
}

/** Parses --start/--hours/--window-end. Times are UTC ISO strings ending in Z. */
export function computeSchedule(nowMs: number, opts: { start?: string; hours?: string; windowEnd?: string }): Schedule {
  const bad = (detail: string): never => { throw new OpError("BAD_SCHEDULE", detail); };
  let startAt: number | null = null;
  if (opts.start !== undefined && opts.start !== "now") {
    if (!/Z$/.test(opts.start) || !Number.isFinite(Date.parse(opts.start))) bad("--start must be now or a UTC time ending in Z");
    startAt = Date.parse(opts.start);
    if (startAt <= nowMs + 5 * 60_000) bad("a scheduled start must be at least 5 minutes ahead; use --start now");
    if (startAt > nowMs + MAX_START_AHEAD_MS) bad("start is more than 24 h ahead");
  }
  const startMs = startAt ?? nowMs;
  let windowEndMs: number;
  if (opts.windowEnd !== undefined) {
    if (opts.hours !== undefined) bad("give --hours or --window-end, not both");
    if (!/Z$/.test(opts.windowEnd) || !Number.isFinite(Date.parse(opts.windowEnd))) bad("--window-end must be a UTC time ending in Z");
    windowEndMs = Date.parse(opts.windowEnd);
  } else {
    const hours = opts.hours === undefined ? 3 : Number(opts.hours);
    if (!Number.isFinite(hours)) bad("--hours must be a number");
    windowEndMs = startMs + Math.round(hours * 3600_000);
  }
  windowEndMs = Math.floor(windowEndMs / 1000) * 1000;
  const length = windowEndMs - startMs;
  if (length > MAX_WINDOW_MS + 1000) bad("the window is longer than 3 hours");
  if (length < MIN_WINDOW_MS) bad("the window is shorter than 1 hour");
  return {
    startAt,
    startMs,
    windowEndMs,
    windowEnd: new Date(windowEndMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    // The runner stops itself before the window end; this is only the backstop.
    runtimeMaxSec: Math.ceil(length / 1000),
    // runner deadline < window end < key expiry, with the stop grace and margin in between.
    keyTtlSec: Math.ceil((windowEndMs - nowMs) / 1000) + KEY_AFTER_WINDOW_S,
  };
}

export function stockholm(ms: number): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(ms)) + " (Stockholm)";
}

/** systemd OnCalendar value for an exact UTC instant. */
export function onCalendar(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export interface Listener { host: string; port: number; pids: number[] }

/** Parses `ss -ltnpH` output. */
export function parseListeners(text: string): Listener[] {
  const out: Listener[] = [];
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || cols[0] !== "LISTEN") continue;
    const local = cols[3]!;
    const i = local.lastIndexOf(":");
    if (i < 0) continue;
    const host = local.slice(0, i).replace(/^\[|\]$/g, "").replace(/%.*$/, "");
    const port = Number(local.slice(i + 1));
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    if (Number.isInteger(port)) out.push({ host, port, pids });
  }
  return out;
}

const WILDCARDS = new Set(["0.0.0.0", "*", "::"]);

/** The listeners that serve host:port (an exact bind or a wildcard bind on that port). */
export function listenersFor(listeners: Listener[], host: string, port: number): Listener[] {
  return listeners.filter((l) => l.port === port && (l.host === host || WILDCARDS.has(l.host) || (host === "127.0.0.1" && l.host === "localhost")));
}

/** True when the cgroup file puts the process inside the given systemd unit. */
export function inUnit(cgroupText: string | null, unit: string): boolean {
  return cgroupText !== null && cgroupText.split("\n").some((l) => l.split("/").includes(unit));
}

/** node_modules/.package-lock.json against package-lock.json. Returns mismatching package paths. */
export function depsMismatch(lockText: string, hiddenText: string | null): string[] {
  if (hiddenText === null) return ["node_modules/.package-lock.json missing"];
  type Pkgs = Record<string, { version?: string; optional?: boolean; dev?: boolean }>;
  let lock: Pkgs, hidden: Pkgs;
  try {
    lock = (JSON.parse(lockText) as { packages?: Pkgs }).packages ?? {};
    hidden = (JSON.parse(hiddenText) as { packages?: Pkgs }).packages ?? {};
  } catch {
    return ["unparseable lockfile"];
  }
  const bad: string[] = [];
  for (const [path, entry] of Object.entries(lock)) {
    if (path === "" || !path.startsWith("node_modules/")) continue;
    const have = hidden[path];
    if (have === undefined) {
      if (!entry.optional) bad.push(path);
    } else if (have.version !== entry.version) {
      bad.push(path);
    }
  }
  for (const path of Object.keys(hidden)) if (path.startsWith("node_modules/") && lock[path] === undefined) bad.push(path);
  return bad;
}

/** Sanitized snapshot of the gateway env: only these four non-secret settings leave the file. */
export const SNAPSHOT_ENV_KEYS = ["HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB", "HOMESERVER_GPU_SERVING_PCI_ADDRESS", "HOMESERVER_HOST", "HOMESERVER_PORT"] as const;

export function sanitizeGatewayEnv(text: string): string {
  const keep = new RegExp(`^(${SNAPSHOT_ENV_KEYS.join("|")})=`);
  return text.split("\n").filter((l) => keep.test(l)).map((l) => `${l}\n`).join("");
}

/** Sanitized roster: only the model id lines of the llama-swap config. */
export function sanitizeRoster(text: string): string {
  return text.split("\n").filter((l) => /^ {2}"[^"]+":\s*$/.test(l)).map((l) => `${l}\n`).join("");
}

// ---------------------------------------------------------------------------------------------
// The one root script. It runs as `sudo -n /bin/sh -s -- <mode> <run-id> [ttl]`, enters the live
// gateway's mount namespace exactly like `m5 provision` (client/m5-provision.mjs) and writes the
// key straight into the root-only credential file. The key is never printed. (`$__{` stands for a
// shell `${`, which a template literal would otherwise interpolate.)

export const KEY_SCRIPT = String.raw`set -eu
umask 077
mode="$1"
run_id="$2"
case "$run_id" in ''|*[!0-9a-z]*) echo "op-error BAD_RUN_ID" >&2; exit 64;; esac
alias="op-gate-b-$run_id"
dir="/run/m5-op/$run_id"
# The live gateway env is read as data (KEY=VALUE, optional surrounding quotes), never sourced:
# a value with $(...) or backticks must not run as root.
inner=$(cat <<'INNER'
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*|';'*) continue;; esac
  line="$__{line#export }"
  name="$__{line%%=*}"
  case "$name" in ''|*[!A-Za-z0-9_]*) continue;; esac
  value="$__{line#*=}"
  case "$value" in
    \"*\") value="$__{value#\"}"; value="$__{value%\"}";;
    \'*\') value="$__{value#\'}"; value="$__{value%\'}";;
  esac
  export "$name=$value"
done < /etc/gille-inference/gateway/gateway.env
cd /home/magnus/home-server-eval
exec /usr/sbin/runuser -u gille-gateway -- \
  /home/magnus/home-server-eval/node_modules/.bin/tsx src/homeserver/cli.ts keys "$@"
INNER
)
live() {
  pid=$(systemctl show home-gateway.service -p MainPID --value)
  case "$pid" in ''|*[!0-9]*|0) echo "op-error GATEWAY_NO_PID" >&2; return 65;; esac
  nsenter -t "$pid" -m -- sh -c "$inner" sh "$@"
}
case "$mode" in
mint)
  ttl="$3"
  case "$ttl" in ''|*[!0-9]*) echo "op-error BAD_TTL" >&2; exit 64;; esac
  install -d -m 700 -o root -g root /run/m5-op
  install -d -m 700 -o root -g root "$dir"
  if [ -e "$dir/m5-maintenance-key" ]; then echo "op-error KEY_FILE_EXISTS" >&2; exit 66; fi
  if ! out=$(live mint --alias "$alias" --tier owner --scope admin --ttl "$ttl"); then
    live revoke --alias "$alias" >/dev/null 2>&1 || true
    echo "op-error MINT_FAILED" >&2
    exit 67
  fi
  key=$(printf '%s\n' "$out" | grep -oE 'hs_owner_[A-Za-z0-9_-]+' || true)
  n=$(printf '%s' "$key" | grep -c '' || true)
  if [ "$n" != 1 ]; then
    live revoke --alias "$alias" >/dev/null 2>&1 || true
    echo "op-error MINT_OUTPUT_INVALID" >&2
    exit 68
  fi
  if ! { printf '%s' "$key" > "$dir/m5-maintenance-key.tmp" && mv -f "$dir/m5-maintenance-key.tmp" "$dir/m5-maintenance-key"; }; then
    live revoke --alias "$alias" >/dev/null 2>&1 || true
    rm -f -- "$dir/m5-maintenance-key.tmp"
    echo "op-error MINT_FAILED" >&2
    exit 70
  fi
  echo "op-ok minted $alias"
  ;;
revoke)
  if ! out=$(live revoke --alias "$alias"); then echo "op-error REVOKE_FAILED" >&2; exit 69; fi
  case "$out" in
    *"revoked '$alias'"*|*"no such active key '$alias'"*) ;;
    *) echo "op-error REVOKE_FAILED" >&2; exit 69;;
  esac
  rm -rf -- "$dir"
  echo "op-ok revoked $alias"
  ;;
*) echo "op-error BAD_MODE" >&2; exit 64;;
esac
`.replaceAll("$__{", "$" + "{");

/** Error code a failed KEY_SCRIPT reported on stderr, if any. */
export function scriptError(stderr: string): string | null {
  return /op-error ([A-Z_]+)/.exec(stderr)?.[1] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Unit argv.

export interface UnitContext {
  user: string;
  home: string;
  repoDir: string;
  nodePath: string;
  runId: string;
}

function unitEnvironment(ctx: UnitContext): string[] {
  const snap = join(ctx.home, "gate-b");
  const nodeDir = ctx.nodePath.slice(0, ctx.nodePath.lastIndexOf("/")) || "/usr/bin";
  return [
    "-p", `WorkingDirectory=${ctx.repoDir}`,
    "-p", `Environment=PATH=${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
    "-p", `Environment=HOME=${ctx.home}`,
    "-p", `Environment=LLAMASWAP_CONFIG=${join(snap, "roster.yaml")}`,
    "-p", `Environment=GATE_B_GATEWAY_ENV=${join(snap, "gateway-inputs.env")}`,
    "-p", `LoadCredential=${CREDENTIAL_NAME}:${credentialPathFor(ctx.runId)}`,
  ];
}

/** `sudo -n systemd-run …` argv for the dry run with key check (no backend request). */
export function dryRunArgv(ctx: UnitContext): string[] {
  return [
    "-n", "systemd-run", "--uid", ctx.user, "--gid", ctx.user, "--pipe", "--wait", "--collect", "--quiet",
    ...unitEnvironment(ctx),
    ctx.nodePath, "--import", "tsx", "scripts/gate-b-calibration.ts", "--dry-run", "--check-key",
  ];
}

/** `sudo -n systemd-run …` argv for the calibration unit itself. */
export function startArgv(ctx: UnitContext, schedule: Schedule): string[] {
  return [
    "-n", "systemd-run", `--unit=${unitFor(ctx.runId)}`, "--uid", ctx.user, "--gid", ctx.user,
    ...(schedule.startAt === null ? [] : [`--on-calendar=${onCalendar(schedule.startAt)}`, "--timer-property=AccuracySec=1s"]),
    "-p", `RuntimeMaxSec=${schedule.runtimeMaxSec}`, "-p", `TimeoutStopSec=${STOP_GRACE}`, "-p", "KillMode=mixed", "-p", "NoNewPrivileges=yes",
    ...unitEnvironment(ctx),
    ctx.nodePath, "--import", "tsx", "scripts/gate-b-calibration.ts",
    "--window-end", schedule.windowEnd, "--out-root", join(runDir(ctx.home, ctx.runId), "runner"),
  ];
}

// ---------------------------------------------------------------------------------------------
// Dry-run evaluation.

export interface DryRunReport {
  ready?: unknown;
  backendRequests?: unknown;
  problems?: unknown;
  keyCheck?: { result?: unknown; windowActive?: unknown; windowExpiresAt?: unknown };
  plan?: { loads?: unknown; roster?: unknown };
  gatewayOrigin?: unknown;
  liveRelease?: unknown;
  runnerRelease?: unknown;
  protected?: Array<{ unit?: unknown; activeState?: unknown }>;
  usableGiB?: unknown;
}

export function parseDryRun(stdout: string): DryRunReport {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end < start) throw new OpError("DRY_RUN_FAILED", "no JSON report");
  try {
    return JSON.parse(stdout.slice(start, end + 1)) as DryRunReport;
  } catch {
    throw new OpError("DRY_RUN_FAILED", "unparseable JSON report");
  }
}

/** The key check, mapped to an error code, or null when the key is admin. */
export function keyCheckError(report: DryRunReport): OpErrorCode | null {
  switch (report.keyCheck?.result) {
    case "admin": return null;
    case "missing": return "KEY_MISSING";
    case "unauthorized": return "KEY_UNAUTHORIZED";
    case "forbidden": return "KEY_AGENT_SCOPE";
    default: return "KEY_CHECK_FAILED";
  }
}

/** Every reason the dry run is not good enough to start. Empty = go. */
export function dryRunProblems(report: DryRunReport, expect: { sha: string; gatewayOrigin: string }): string[] {
  const p: string[] = [];
  if (report.backendRequests !== 0) p.push("the dry run reports backend requests");
  if (Array.isArray(report.problems)) for (const x of report.problems) if (typeof x === "string" && !x.startsWith("maintenance key check")) p.push(x);
  if (report.ready !== true && p.length === 0 && keyCheckError(report) === null) p.push("the dry run is not ready");
  const loads = report.plan?.loads;
  if (typeof loads !== "number" || loads < 1 || loads > MAX_LOADS) p.push(`planned loads ${String(loads)} outside 1..${MAX_LOADS}`);
  if (!Array.isArray(report.plan?.roster) || report.plan.roster.length === 0) p.push("empty roster");
  if (report.gatewayOrigin !== expect.gatewayOrigin) p.push(`gateway origin ${String(report.gatewayOrigin)} is not the verified listener ${expect.gatewayOrigin}`);
  if (report.runnerRelease !== expect.sha) p.push("the unit did not run the verified checkout");
  if (typeof report.liveRelease !== "string" || !/^[0-9a-f]{40}$/.test(report.liveRelease)) p.push("the live release (.deployed-commit) is unknown");
  for (const u of PROTECTED_UNITS) {
    const row = report.protected?.find((r) => r.unit === u);
    if (row?.activeState !== "active") p.push(`${u} is not active`);
  }
  return p;
}

// ---------------------------------------------------------------------------------------------
// Run state.

export type Phase = "minting" | "minted" | "starting" | "started" | "finishing" | "finished" | "aborted";
const PHASES: readonly Phase[] = ["minting", "minted", "starting", "started", "finishing", "finished", "aborted"];

export interface RunState {
  runId: string;
  phase: Phase;
  sha: string;
  unit: string;
  alias: string;
  createdAt: string;
  startAt: string | null;
  windowEnd: string;
  keyExpiresAt: string;
  scheduled: boolean;
}

export const stateRoot = (home: string): string => join(home, "m5-op", "gate-b");
export const runDir = (home: string, runId: string): string => join(stateRoot(home), runId);
const statePath = (home: string, runId: string): string => join(runDir(home, runId), "state.json");

function saveState(deps: OpDeps, state: RunState): void {
  deps.writeFile(statePath(deps.home, state.runId), `${JSON.stringify(state, null, 2)}\n`);
}

function journal(deps: OpDeps, runId: string, step: string, event: "intent" | "done" | "failed", code?: string): void {
  deps.appendFile(join(runDir(deps.home, runId), "journal.jsonl"), `${JSON.stringify({ at: new Date(deps.now()).toISOString(), step, event, ...(code ? { code } : {}) })}\n`);
}

export function loadRuns(deps: OpDeps): RunState[] {
  const runs: RunState[] = [];
  for (const id of deps.listDir(stateRoot(deps.home)).sort()) {
    if (!/^\d{8}t\d{6}z$/.test(id)) continue;
    const text = deps.readFile(statePath(deps.home, id));
    if (text === null) continue;
    runs.push(validateState(id, text));
  }
  return runs;
}

/**
 * The state file is owner-writable data, so it never names what root acts on: the run id must
 * match its directory, and the unit and alias are always derived from that id.
 */
export function validateState(dirId: string, text: string): RunState {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new OpError("STATE_INVALID", `${dirId}: unparseable`);
  }
  const str = (k: string): string | null => (typeof raw[k] === "string" ? (raw[k] as string) : null);
  const time = (k: string): boolean => str(k) !== null && /Z$/.test(str(k)!) && Number.isFinite(Date.parse(str(k)!));
  if (raw["runId"] !== dirId || !/^\d{8}t\d{6}z$/.test(dirId)) throw new OpError("STATE_INVALID", `${dirId}: run id`);
  if (!PHASES.includes(raw["phase"] as Phase)) throw new OpError("STATE_INVALID", `${dirId}: phase`);
  if (!time("windowEnd") || !time("keyExpiresAt")) throw new OpError("STATE_INVALID", `${dirId}: times`);
  if ((raw["unit"] !== undefined && raw["unit"] !== unitFor(dirId)) || (raw["alias"] !== undefined && raw["alias"] !== aliasFor(dirId))) {
    throw new OpError("STATE_INVALID", `${dirId}: unit or alias does not match the run id`);
  }
  return {
    runId: dirId,
    phase: raw["phase"] as Phase,
    sha: str("sha") ?? "",
    unit: unitFor(dirId),
    alias: aliasFor(dirId),
    createdAt: str("createdAt") ?? "",
    startAt: str("startAt"),
    windowEnd: str("windowEnd")!,
    keyExpiresAt: str("keyExpiresAt")!,
    scheduled: raw["scheduled"] === true,
  };
}

export const openRun = (runs: RunState[]): RunState | undefined => runs.filter((r) => r.phase !== "finished" && r.phase !== "aborted").at(-1);

// ---------------------------------------------------------------------------------------------
// Lock: one op gate-b command at a time.

export function acquireLock(deps: OpDeps): () => void {
  const base = join(deps.home, "m5-op");
  const dir = join(base, "gate-b.lock");
  const token = `${deps.pid}-${deps.now()}-${Math.random().toString(36).slice(2)}`;
  const holderOf = (d: string): { pid: number; token: string } | null => {
    const [pid, tok] = (deps.readFile(join(d, "owner")) ?? "").trim().split(" ");
    return pid && tok ? { pid: Number(pid), token: tok } : null;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    // Acquire = rename a fully written directory into place; a lock is never visible half-written.
    const staging = join(base, `.lock-${token}`);
    deps.makeDir(staging);
    deps.writeFile(join(staging, "owner"), `${deps.pid} ${token}\n`);
    if (deps.rename(staging, dir)) {
      return () => {
        // Release only our own lock.
        if (holderOf(dir)?.token !== token) return;
        const gone = join(base, `.released-${token}`);
        if (deps.rename(dir, gone)) deps.removeDir(gone);
      };
    }
    deps.removeDir(staging);
    const holder = holderOf(dir);
    if (holder !== null && holder.pid !== deps.pid && deps.pidAlive(holder.pid)) throw new OpError("LOCKED", `pid ${holder.pid}`);
    if (holder === null && deps.readFile(join(dir, "owner")) === null && attempt === 0) {
      // Could be a lock that is just being released; look once more.
      continue;
    }
    // Stale: move it aside atomically; only one taker can win the rename.
    const aside = join(base, `.stale-${token}`);
    if (deps.rename(dir, aside)) {
      const moved = holderOf(aside);
      if (moved !== null && holder !== null && moved.token !== holder.token && deps.pidAlive(moved.pid)) {
        // A live holder took it between our read and our rename: give it back.
        deps.rename(aside, dir);
        throw new OpError("LOCKED", `pid ${moved.pid}`);
      }
      deps.removeDir(aside);
    }
  }
  throw new OpError("LOCKED", "could not take the lock");
}

// ---------------------------------------------------------------------------------------------
// Steps.

function ok(deps: OpDeps, what: string, detail: string): void {
  deps.print(`[ ok ] ${what.padEnd(12)} ${maskSecrets(detail)}`);
}

function warn(deps: OpDeps, what: string, detail: string): void {
  deps.print(`[warn] ${what.padEnd(12)} ${maskSecrets(detail)}`);
}

async function git(deps: OpDeps, args: string[]): Promise<ExecResult> {
  return deps.exec("git", ["-C", deps.repoDir, ...args], { timeoutMs: 60_000 });
}

export async function verifyCheckout(deps: OpDeps): Promise<string> {
  // Untracked files count: tsx resolves a `.js` import to a sibling `.js` before the `.ts`.
  const status = await git(deps, ["status", "--porcelain", "--untracked-files=all"]);
  if (status.code !== 0) throw new OpError("CHECKOUT_DIRTY", "git status failed");
  if (status.stdout.trim() !== "") throw new OpError("CHECKOUT_DIRTY", status.stdout.trim().split("\n").slice(0, 5).join(", "));
  // Ignored files inside the code the tool and the runner load count too.
  const ignored = await git(deps, ["ls-files", "--others", "--ignored", "--exclude-standard", "--", "src", "scripts", "package.json", "tsconfig.json"]);
  if (ignored.code !== 0) throw new OpError("CHECKOUT_DIRTY", "git ls-files failed");
  if (ignored.stdout.trim() !== "") throw new OpError("CHECKOUT_DIRTY", `ignored files in loaded code: ${ignored.stdout.trim().split("\n").slice(0, 5).join(", ")}`);
  const head = (await git(deps, ["rev-parse", "HEAD"])).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(head)) throw new OpError("CHECKOUT_DIRTY", "HEAD is not a commit");
  const fetch = await git(deps, ["fetch", "--quiet", "origin", "main"]);
  if (fetch.code !== 0) throw new OpError("FETCH_FAILED");
  const merged = await git(deps, ["merge-base", "--is-ancestor", head, "origin/main"]);
  if (merged.code !== 0) throw new OpError("CHECKOUT_NOT_MERGED", head.slice(0, 12));
  ok(deps, "checkout", `${head.slice(0, 12)} is on origin/main, no local changes`);
  const bad = depsMismatch(deps.readFile(join(deps.repoDir, "package-lock.json")) ?? "", deps.readFile(join(deps.repoDir, "node_modules", ".package-lock.json")));
  if (bad.length > 0) throw new OpError("DEPS_STALE", bad.slice(0, 3).join(", "));
  ok(deps, "dependencies", "node_modules matches package-lock.json");
  return head;
}

async function systemctlShow(deps: OpDeps, unit: string, props: string[]): Promise<Record<string, string>> {
  const res = await deps.exec("systemctl", ["show", unit, "-p", props.join(",")], { timeoutMs: 10_000 });
  const out: Record<string, string> = {};
  for (const line of res.stdout.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  // An unknown state is never read as "stopped".
  if (res.code !== 0 || !out["LoadState"] || !out["ActiveState"]) throw new OpError("UNIT_STATE_UNKNOWN", unit);
  return out;
}

export async function checkHost(deps: OpDeps): Promise<{ gatewayPid: number }> {
  const version = await deps.exec("systemctl", ["--version"], { timeoutMs: 10_000 });
  const v = Number(/systemd (\d+)/.exec(version.stdout)?.[1]);
  if (!Number.isFinite(v) || v < MIN_SYSTEMD) throw new OpError("SYSTEMD_TOO_OLD", Number.isFinite(v) ? `systemd ${v}` : "unknown version");
  ok(deps, "systemd", `version ${v}`);
  let gatewayPid = 0;
  for (const unit of PROTECTED_UNITS) {
    const s = await systemctlShow(deps, unit, ["LoadState", "ActiveState", "MainPID"]);
    if (s["LoadState"] !== "loaded" || s["ActiveState"] !== "active") throw new OpError("PROTECTED_UNIT_DOWN", `${unit}: ${s["ActiveState"] ?? "unknown"}`);
    if (unit === "home-gateway.service") gatewayPid = Number(s["MainPID"]);
  }
  if (!Number.isInteger(gatewayPid) || gatewayPid <= 0) throw new OpError("GATEWAY_NO_PID");
  ok(deps, "services", `${PROTECTED_UNITS.join(", ")} active; gateway pid ${gatewayPid}`);
  return { gatewayPid };
}

async function sudo(deps: OpDeps, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const res = await deps.exec("sudo", args, options);
  if (res.code !== 0 && /a password is required|sudo: a terminal is required/i.test(res.stderr)) throw new OpError("SUDO_EXPIRED");
  return res;
}

export async function takeSudo(deps: OpDeps): Promise<void> {
  deps.print("sudo is needed from here on (snapshot, port owners, key, systemd-run). `plan` lists every command.");
  const res = await deps.exec("sudo", ["-v"], { interactive: true, timeoutMs: 120_000 });
  if (res.code !== 0) throw new OpError("SUDO_FAILED");
}

/** Writes ~/gate-b/{roster.yaml,gateway-inputs.env,roster.sha256}; returns the gateway origin. */
export async function takeSnapshot(deps: OpDeps): Promise<{ gatewayOrigin: string; envText: string }> {
  const config = await sudo(deps, ["-n", "cat", LLAMASWAP_CONFIG], { timeoutMs: 10_000 });
  const env = await sudo(deps, ["-n", "cat", GATEWAY_ENV], { timeoutMs: 10_000 });
  if (config.code !== 0 || env.code !== 0) throw new OpError("SNAPSHOT_FAILED");
  const roster = sanitizeRoster(config.stdout);
  const inputs = sanitizeGatewayEnv(env.stdout);
  if (roster === "") throw new OpError("SNAPSHOT_FAILED", "no models in the llama-swap config");
  const sha = await sudo(deps, ["-n", "sha256sum", LLAMASWAP_CONFIG], { timeoutMs: 10_000 });
  if (sha.code !== 0 || !/^[0-9a-f]{64}\s/.test(sha.stdout)) throw new OpError("SNAPSHOT_FAILED", "sha256sum failed");
  const dir = join(deps.home, "gate-b");
  deps.writeFile(join(dir, "roster.yaml"), roster);
  deps.writeFile(join(dir, "gateway-inputs.env"), inputs);
  deps.writeFile(join(dir, "roster.sha256"), sha.stdout);
  const models = roster.split("\n").filter(Boolean).length;
  ok(deps, "snapshot", `~/gate-b: ${models} models, ${inputs.split("\n").filter(Boolean).length} gateway settings (no secrets copied)`);
  return { gatewayOrigin: gatewayOriginOf(inputs), envText: inputs };
}

/** Same rule as the runner (scripts/gate-b-calibration.ts gatewayOriginFromEnv), for the listener check. */
export function gatewayOriginOf(envText: string): string {
  const value = (k: string): string | undefined => {
    const m = new RegExp(`^${k}=(.*)$`, "m").exec(envText);
    return m?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
  };
  const raw = value("HOMESERVER_HOST") ?? "127.0.0.1";
  const host = raw === "0.0.0.0" || raw === "::" ? "127.0.0.1" : raw;
  return `http://${host}:${value("HOMESERVER_PORT") ?? "8080"}`;
}

export async function checkListeners(deps: OpDeps, gatewayOrigin: string): Promise<void> {
  const ss = await sudo(deps, ["-n", "ss", "-ltnpH"], { timeoutMs: 10_000 });
  if (ss.code !== 0) throw new OpError("LISTENER_MISMATCH", "ss failed");
  const all = parseListeners(ss.stdout);
  const url = new URL(gatewayOrigin);
  const checks: Array<[string, string, number]> = [
    ["home-gateway.service", url.hostname, Number(url.port)],
    ["llama-swap.service", LLAMASWAP_LISTENER.host, LLAMASWAP_LISTENER.port],
  ];
  for (const [unit, host, port] of checks) {
    const found = listenersFor(all, host, port);
    if (found.length === 0) throw new OpError("LISTENER_MISMATCH", `nothing listens on ${host}:${port}`);
    for (const l of found) {
      if (l.pids.length === 0 || !l.pids.every((pid) => inUnit(deps.readFile(`/proc/${pid}/cgroup`), unit))) {
        throw new OpError("LISTENER_MISMATCH", `${l.host}:${l.port} is not owned by ${unit}`);
      }
    }
    ok(deps, "listener", `${host}:${port} belongs to ${unit}`);
  }
}

async function keyScript(deps: OpDeps, mode: "mint" | "revoke", runId: string, ttl?: number): Promise<ExecResult> {
  assertRunId(runId);
  return sudo(deps, ["-n", "/bin/sh", "-s", "--", mode, runId, ...(ttl === undefined ? [] : [String(ttl)])], { input: KEY_SCRIPT, timeoutMs: 60_000 });
}

export async function mintKey(deps: OpDeps, state: RunState, ttlSec: number): Promise<void> {
  journal(deps, state.runId, "mint", "intent");
  saveState(deps, { ...state, phase: "minting" });
  const res = await keyScript(deps, "mint", state.runId, ttlSec);
  if (res.code !== 0 || !res.stdout.includes(`op-ok minted ${state.alias}`)) {
    const code = scriptError(res.stderr);
    journal(deps, state.runId, "mint", "failed", code ?? "MINT_FAILED");
    if (code === "GATEWAY_NO_PID" || code === "KEY_FILE_EXISTS" || code === "MINT_OUTPUT_INVALID") throw new OpError(code);
    throw new OpError("MINT_FAILED");
  }
  state.phase = "minted";
  saveState(deps, state);
  journal(deps, state.runId, "mint", "done");
  ok(deps, "key", `${state.alias}: admin scope, expires ${stockholm(Date.parse(state.keyExpiresAt))}, only in ${credentialPathFor(state.runId)} (root)`);
}

/** Revokes the run's key and removes its credential directory. */
export async function revokeKey(deps: OpDeps, state: RunState): Promise<void> {
  journal(deps, state.runId, "revoke", "intent");
  const res = await keyScript(deps, "revoke", state.runId);
  if (res.code !== 0 || !res.stdout.includes(`op-ok revoked ${state.alias}`)) {
    journal(deps, state.runId, "revoke", "failed", scriptError(res.stderr) ?? "REVOKE_FAILED");
    throw new OpError("REVOKE_FAILED", `key expires by itself at ${stockholm(Date.parse(state.keyExpiresAt))}`);
  }
  journal(deps, state.runId, "revoke", "done");
  ok(deps, "key", `${state.alias} revoked, credential removed`);
}

function ctxFor(deps: OpDeps, runId: string): UnitContext {
  return { user: deps.user, home: deps.home, repoDir: deps.repoDir, nodePath: deps.nodePath, runId };
}

/** Runs the dry run with the key check inside a transient unit; returns the parsed report. */
export async function dryRun(deps: OpDeps, runId: string): Promise<DryRunReport> {
  const res = await sudo(deps, dryRunArgv(ctxFor(deps, runId)), { timeoutMs: 120_000 });
  try {
    return parseDryRun(res.stdout);
  } catch (err) {
    const tail = maskSecrets(res.stderr.trim().split("\n").slice(-3).join(" | "));
    throw new OpError("DRY_RUN_FAILED", tail || (err as Error).message);
  }
}

interface UnitState { service: Record<string, string>; timer: Record<string, string> }

export async function unitState(deps: OpDeps, unit: string): Promise<UnitState> {
  const props = ["LoadState", "ActiveState", "SubState", "Result", "ExecMainStatus", "ExecMainStartTimestampMonotonic", "ActiveEnterTimestamp", "InactiveEnterTimestamp"];
  return {
    service: await systemctlShow(deps, `${unit}.service`, props),
    timer: await systemctlShow(deps, `${unit}.timer`, ["LoadState", "ActiveState", "NextElapseUSecRealtime"]),
  };
}

/** systemd still knows the unit (loaded, or failed and not yet collected). */
const exists = (s: Record<string, string>): boolean => s["LoadState"] === "loaded" || ["active", "activating", "deactivating", "reloading", "failed"].includes(s["ActiveState"] ?? "");
/** The service is running or the timer is still waiting to start it. */
const busy = (u: UnitState): boolean =>
  ["active", "activating", "deactivating", "reloading"].includes(u.service["ActiveState"] ?? "") || u.timer["ActiveState"] === "active";

// ---------------------------------------------------------------------------------------------
// Commands.

export interface RunOptions { start?: string; hours?: string; windowEnd?: string }

export function planText(deps: OpDeps, opts: RunOptions): string[] {
  const schedule = computeSchedule(deps.now(), opts);
  const runId = runIdFor(deps.now());
  const ctx = ctxFor(deps, runId);
  const lines = [
    "gate B, guided (INFER-577). Nothing below runs from `plan`.",
    "",
    `Window: ${schedule.startAt === null ? "start right after confirmation" : `start ${stockholm(schedule.startAt)}`}, end ${stockholm(schedule.windowEndMs)}.`,
    "During the window the gateway is fenced: no inference for anyone until the runner has restored the previous model.",
    "",
    "Steps, in order. A failure stops the flow with a code and the next step; nothing is started before step 9.",
    " 1. checkout    git status / rev-parse / fetch origin main / merge-base: HEAD must be clean and on origin/main (not changed)",
    " 2. deps        node_modules/.package-lock.json must match package-lock.json (no npm ci is run)",
    " 3. host        systemctl --version (>= 250), systemctl show of the protected units and the gateway pid",
    " 4. sudo -v     one password prompt; sudo is used only from here",
    ` 5. snapshot    sudo -n cat ${LLAMASWAP_CONFIG} and ${GATEWAY_ENV}; only model ids and ${SNAPSHOT_ENV_KEYS.length} non-secret settings are written to ~/gate-b; sudo -n sha256sum of the config`,
    " 6. listeners   sudo -n ss -ltnpH: the gateway and llama-swap ports must belong to their units (/proc/<pid>/cgroup)",
    ` 7. key         sudo -n /bin/sh -s -- mint <run> <ttl>: mints ${aliasFor(runId)} (owner/admin, expires ${KEY_AFTER_WINDOW_S / 60} min after the window) inside the gateway's namespace, writes it to ${credentialPathFor(runId)} (root, 0600). It is never shown.`,
    ` 8. dry run     sudo -n ${dryRunArgv(ctx).slice(1, 10).join(" ")} … gate-b-calibration.ts --dry-run --check-key (one GET of the window; no backend request)`,
    `    confirm     you type "${CONFIRM_WORD}"; anything else revokes the key and stops`,
    ` 9. start       sudo -n systemd-run --unit=${unitFor(runId)} … --window-end ${schedule.windowEnd} (LoadCredential, RuntimeMaxSec=${schedule.runtimeMaxSec}, TimeoutStopSec=${STOP_GRACE})`,
    "10. sudo -k     drops the sudo ticket",
    "",
    "Afterwards: `npm run op -- gate-b status` (any time), `stop` (graceful), `finish` (verifies, revokes the key, prints the INFER-352 table), `abort` (safe from any state).",
  ];
  return lines;
}

/** Revokes the key; the run becomes `aborted` only once revocation is confirmed, so a failure stays retryable. */
async function revokeAndClose(deps: OpDeps, state: RunState): Promise<void> {
  await revokeKey(deps, state);
  state.phase = "aborted";
  saveState(deps, state);
}

/** True once the service has actually executed (it may have exited already). */
const ran = (u: UnitState): boolean => Number(u.service["ExecMainStartTimestampMonotonic"] ?? "0") > 0;

export async function cmdRun(deps: OpDeps, opts: RunOptions): Promise<void> {
  const schedule = computeSchedule(deps.now(), opts);
  const release = acquireLock(deps);
  let state: RunState | null = null;
  let tookSudo = false;
  try {
    // Verified before anything touches a credential or the root helper, including cleanup.
    const sha = await verifyCheckout(deps);
    const open = openRun(loadRuns(deps));
    if (open !== undefined) {
      const u = await unitState(deps, open.unit);
      if (!["minting", "minted"].includes(open.phase) || exists(u.service) || exists(u.timer)) throw new OpError("RUN_IN_PROGRESS", open.runId);
      // A run that never got a unit: revoke its key (if any) before starting over.
      warn(deps, "leftover", `run ${open.runId} stopped before its unit started; revoking its key first`);
      await takeSudo(deps);
      tookSudo = true;
      await revokeAndClose(deps, open);
    }
    if (deps.readFile(join(deps.home, ".gille-gate-b.env")) !== null) {
      warn(deps, "old file", "~/.gille-gate-b.env is no longer used (the key now comes from systemd); remove it: rm ~/.gille-gate-b.env");
    }
    await checkHost(deps);
    if (!tookSudo) await takeSudo(deps);
    tookSudo = true;
    const { gatewayOrigin } = await takeSnapshot(deps);
    await checkListeners(deps, gatewayOrigin);

    const runId = runIdFor(deps.now());
    const unit = unitFor(runId);
    const pre = await unitState(deps, unit);
    if (exists(pre.service) || exists(pre.timer)) throw new OpError("RUN_IN_PROGRESS", unit);
    state = {
      runId, phase: "minting", sha, unit, alias: aliasFor(runId), createdAt: new Date(deps.now()).toISOString(),
      startAt: schedule.startAt === null ? null : new Date(schedule.startAt).toISOString(), windowEnd: schedule.windowEnd,
      keyExpiresAt: new Date(deps.now() + schedule.keyTtlSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"), scheduled: schedule.startAt !== null,
    };
    try {
      await mintKey(deps, state, schedule.keyTtlSec);
      const report = await dryRun(deps, runId);
      const keyError = keyCheckError(report);
      if (keyError !== null) throw new OpError(keyError);
      ok(deps, "key check", "the gateway accepted the key with admin scope");
      if (report.keyCheck?.windowActive === true) throw new OpError("WINDOW_ACTIVE", typeof report.keyCheck.windowExpiresAt === "string" ? `expires ${stockholm(Date.parse(report.keyCheck.windowExpiresAt))}` : undefined);
      const problems = dryRunProblems(report, { sha, gatewayOrigin });
      if (problems.length > 0) {
        for (const p of problems) deps.print(`       - ${maskSecrets(p)}`);
        throw new OpError("DRY_RUN_FAILED", `${problems.length} problem(s)`);
      }
      ok(deps, "dry run", `ready; ${String(report.plan?.loads)} loads over ${(report.plan?.roster as unknown[]).length} models; no backend request; ${String(report.usableGiB)} GiB usable`);

      deps.print("");
      deps.print(`About to ${schedule.startAt === null ? "start now" : `schedule for ${stockholm(schedule.startAt)}`}: unit ${unit}.`);
      deps.print(`The gateway will be fenced until at most ${stockholm(schedule.windowEndMs)}; the previous model is restored before the fence lifts.`);
      deps.print(`Release ${sha.slice(0, 12)}, live gateway ${String(report.liveRelease).slice(0, 12)}, listener ${gatewayOrigin}.`);
      const answer = (await deps.ask(`Type "${CONFIRM_WORD}" to start, anything else to cancel: `)).trim();
      if (answer !== CONFIRM_WORD) throw new OpError("CANCELLED");

      journal(deps, runId, "start", "intent");
      state.phase = "starting";
      saveState(deps, state);
      const started = await sudo(deps, startArgv(ctxFor(deps, runId), schedule), { timeoutMs: 60_000 });
      // Started means: the timer waits, or the service is running or has already executed.
      // A unit that systemd merely loaded (or failed before executing) is not a start.
      const after = await unitState(deps, unit);
      const live = schedule.startAt === null
        ? ["active", "activating"].includes(after.service["ActiveState"]!) || ran(after)
        : after.timer["ActiveState"] === "active";
      if (!live) {
        if (busy(after)) throw new OpError("UNIT_STATE_UNKNOWN", unit);
        throw new OpError("START_FAILED", maskSecrets(started.stderr.trim().split("\n").slice(-1)[0] ?? `exit ${started.code}`));
      }
      if (started.code !== 0) warn(deps, "systemd-run", `exited ${started.code}, but the unit ${schedule.startAt === null ? "ran" : "is scheduled"}`);
      state.phase = "started";
      saveState(deps, state);
      journal(deps, runId, "start", "done");
      ok(deps, "started", `${unit}${schedule.startAt === null ? " is running" : ` starts ${stockholm(schedule.startAt)}`}`);
      deps.print("");
      deps.print("Follow it with: npm run op -- gate-b status");
      deps.print("When it has ended: npm run op -- gate-b finish");
    } catch (err) {
      // Nothing ran: the key must not outlive this attempt. Revoke only when the unit provably
      // never executed; a failed revoke keeps the run open so the next run or abort retries it.
      if (state.phase !== "started") {
        let neverRan = true;
        if (state.phase === "starting") {
          const after = await unitState(deps, state.unit).catch(() => null);
          neverRan = after !== null && !busy(after) && !ran(after);
        }
        if (neverRan) {
          await revokeAndClose(deps, state).catch((e: unknown) => deps.print(`[FAIL] ${maskSecrets((e as Error).message)}; next: npm run op -- gate-b abort`));
        } else {
          deps.print("[warn] the unit may have run; the key is kept for `finish` or `abort`");
          state.phase = "started";
          saveState(deps, state);
        }
      }
      throw err;
    }
  } finally {
    if (tookSudo) await deps.exec("sudo", ["-k"], { timeoutMs: 10_000 }).catch(() => undefined);
    release();
  }
}

function currentRun(deps: OpDeps): RunState {
  const runs = loadRuns(deps);
  const run = openRun(runs) ?? runs.at(-1);
  if (run === undefined) throw new OpError("NO_RUN");
  return run;
}

export async function cmdStatus(deps: OpDeps): Promise<void> {
  const run = currentRun(deps);
  const u = await unitState(deps, run.unit);
  deps.print(`run ${run.runId}: phase ${run.phase}, unit ${run.unit}, window end ${stockholm(Date.parse(run.windowEnd))}, key expires ${stockholm(Date.parse(run.keyExpiresAt))}`);
  if (u.timer["ActiveState"] === "active") deps.print(`timer: waiting, next start ${u.timer["NextElapseUSecRealtime"] ?? "?"}`);
  deps.print(`service: ${u.service["ActiveState"] ?? "?"}/${u.service["SubState"] ?? "?"} result=${u.service["Result"] ?? "?"} exit=${u.service["ExecMainStatus"] ?? "?"}`);
  const journalOut = await deps.exec("journalctl", ["-u", `${run.unit}.service`, "--no-pager", "-o", "cat", "-n", "15"], { timeoutMs: 15_000 });
  const lines = journalOut.stdout.trim();
  if (lines !== "") for (const l of lines.split("\n")) deps.print(`  ${maskSecrets(l)}`);
  else deps.print("  (no journal lines visible; `sudo journalctl -u " + run.unit + ".service --no-pager` shows them if your user cannot read the system journal)");
  if (run.phase === "started" && !busy(u)) deps.print("[warn] the run has ended but `finish` has not been run: npm run op -- gate-b finish");
  if ((run.phase === "minted" || run.phase === "minting") && !busy(u)) deps.print("[warn] a key was minted but no unit started: npm run op -- gate-b abort");
}

export async function cmdStop(deps: OpDeps): Promise<void> {
  const release = acquireLock(deps);
  try {
    const run = openRun(loadRuns(deps));
    if (run === undefined) throw new OpError("NO_RUN");
    await takeSudo(deps);
    try {
      await stopUnit(deps, run);
    } finally {
      await deps.exec("sudo", ["-k"], { timeoutMs: 10_000 }).catch(() => undefined);
    }
    deps.print("Stopped. Run `npm run op -- gate-b finish` to verify and revoke the key.");
  } finally {
    release();
  }
}

/** Stops timer and service and reads back that both are inactive; throws otherwise. */
async function stopUnit(deps: OpDeps, run: RunState): Promise<void> {
  const unit = unitFor(run.runId);
  journal(deps, run.runId, "stop", "intent");
  const timer = await sudo(deps, ["-n", "systemctl", "stop", `${unit}.timer`], { timeoutMs: 30_000 });
  if (timer.code !== 0 && exists((await unitState(deps, unit)).timer)) throw new OpError("STOP_FAILED", `${unit}.timer`);
  deps.print(`Stopping ${unit} (SIGTERM; the runner restores and closes the window, up to ${STOP_GRACE})…`);
  const service = await sudo(deps, ["-n", "systemctl", "stop", "--no-block", `${unit}.service`], { timeoutMs: 30_000 });
  if (service.code !== 0 && busy(await unitState(deps, unit))) throw new OpError("STOP_FAILED", `${unit}.service`);
  const deadline = deps.now() + STOP_WAIT_MS;
  while (busy(await unitState(deps, unit))) {
    if (deps.now() >= deadline) {
      journal(deps, run.runId, "stop", "failed", "STOP_TIMEOUT");
      throw new OpError("STOP_TIMEOUT", unit);
    }
    await deps.sleep(5_000);
  }
  journal(deps, run.runId, "stop", "done");
  ok(deps, "stopped", unit);
}

/** Newest runner output directory (receipt.json, summary.md) of this run. */
function runnerOutput(deps: OpDeps, run: RunState): string | null {
  const root = join(runDir(deps.home, run.runId), "runner");
  const dirs = deps.listDir(root).sort();
  return dirs.length === 0 ? null : join(root, dirs.at(-1)!);
}

interface Receipt { outcome?: { aborted?: unknown; safeToRelease?: unknown } | null; startError?: unknown; closeError?: unknown; restored?: unknown }

export async function cmdFinish(deps: OpDeps): Promise<void> {
  const release = acquireLock(deps);
  try {
    const run = openRun(loadRuns(deps));
    if (run === undefined) throw new OpError("NO_RUN");
    if (run.phase !== "started" && run.phase !== "finishing") throw new OpError("NO_RUN", `run ${run.runId} never started; use abort`);
    const u = await unitState(deps, run.unit);
    if (busy(u)) throw new OpError("STILL_RUNNING", `${u.service["ActiveState"]}/${u.timer["ActiveState"]}`);
    // The receipt is checked before anything is closed, so a missing one leaves the run open.
    const out = runnerOutput(deps, run);
    const receiptText = out === null ? null : deps.readFile(join(out, "receipt.json"));
    if (receiptText === null) throw new OpError("RECEIPT_MISSING");
    let receipt: Receipt;
    try {
      receipt = JSON.parse(receiptText) as Receipt;
    } catch {
      throw new OpError("RECEIPT_MISSING", "receipt.json is unreadable");
    }
    await verifyCheckout(deps);
    await takeSudo(deps);
    try {
      if (run.phase === "started") {
        const report = await dryRun(deps, run.runId);
        const keyError = keyCheckError(report);
        if (keyError !== null) throw new OpError(keyError, "cannot prove the window state; the key expires by itself");
        if (report.keyCheck?.windowActive === true) {
          const exp = report.keyCheck.windowExpiresAt;
          throw new OpError("WINDOW_HELD", typeof exp === "string" ? `server TTL ${stockholm(Date.parse(exp))}` : undefined);
        }
        ok(deps, "window", "no maintenance window is active");
        // Proven released: from here a crash resumes at the (idempotent) revoke.
        run.phase = "finishing";
        saveState(deps, run);
      }
      await revokeKey(deps, run);
    } finally {
      await deps.exec("sudo", ["-k"], { timeoutMs: 10_000 }).catch(() => undefined);
    }
    run.phase = "finished";
    saveState(deps, run);
    const good = receipt.outcome?.aborted === null && receipt.outcome.safeToRelease === true && receipt.startError === null && receipt.closeError === null;
    deps.print(good
      ? `[ ok ] outcome      completed; restored resident: ${String(receipt.restored ?? "none")}`
      : `[FAIL] outcome      the runner stopped early or could not prove a safe state (${maskSecrets(String(receipt.outcome?.aborted ?? receipt.startError ?? receipt.closeError ?? "unreadable receipt"))}). A new owner confirmation is needed before any retry.`);
    const summary = out === null ? null : deps.readFile(join(out, "summary.md"));
    if (summary !== null) {
      deps.print("");
      deps.print("---- summary.md (aggregate tables for INFER-352) ----");
      for (const l of maskSecrets(summary).trimEnd().split("\n")) deps.print(l);
      deps.print("---- end ----");
    }
    deps.print(`Raw samples and receipt stay on the box in ${out}.`);
  } finally {
    release();
  }
}

export async function cmdAbort(deps: OpDeps): Promise<void> {
  const release = acquireLock(deps);
  try {
    const run = openRun(loadRuns(deps));
    if (run === undefined) throw new OpError("NO_RUN");
    await takeSudo(deps);
    try {
      // Stopping needs no credential and no checkout code, so it always happens first.
      const u = await unitState(deps, run.unit);
      if (busy(u)) await stopUnit(deps, run);
      // Everything that hands the key to code or runs the root helper needs a verified checkout.
      await verifyCheckout(deps);
      // The window can only be released by the runner that holds its token; report its state.
      if (run.phase !== "finishing") {
        const report = await dryRun(deps, run.runId).catch(() => null);
        if (report !== null && keyCheckError(report) === null) {
          if (report.keyCheck?.windowActive === true) {
            const exp = report.keyCheck.windowExpiresAt;
            warn(deps, "window", `still held by the gateway until its TTL${typeof exp === "string" ? ` (${stockholm(Date.parse(exp))})` : ""}; check the box before any retry`);
          } else {
            ok(deps, "window", "no maintenance window is active");
          }
        } else {
          warn(deps, "window", "state could not be checked (no usable key); see the runbook's After section");
        }
      }
      await revokeAndClose(deps, run);
    } finally {
      await deps.exec("sudo", ["-k"], { timeoutMs: 10_000 }).catch(() => undefined);
    }
    deps.print(`Run ${run.runId} aborted.`);
  } finally {
    release();
  }
}
