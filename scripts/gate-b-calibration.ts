#!/usr/bin/env tsx
/**
 * gate-b-calibration.ts — Gate B live host-memory calibration (INFER-558, ADR-008, ADR-010).
 *
 * Runs only inside the owner-approved gate B envelope. It opens the repository-owned exclusive
 * maintenance window in-process (the release token never leaves memory), measures each planned
 * model start through llama-swap, unloads everything, restores the single ready resident from
 * before the window, and only then releases the window. Raw samples and the receipt stay on the box
 * under --out-dir; only the aggregate table is meant for INFER-352.
 *
 * USAGE
 *   npx tsx scripts/gate-b-calibration.ts --dry-run [--models a,b] [--pair a:b ...] [--no-pairs]
 *   npx tsx scripts/gate-b-calibration.ts --window-end <ISO-8601 UTC> [--out-root <dir>] [--models a,b] [--pair a:b ...] [--no-pairs]
 *
 * --models a,b measures five cycles of exactly those budgeted models instead of the default plan
 * (INFER-690), for example to replace an estimated budget with a measured one.
 *
 * --dry-run sends no request to the gateway or llama-swap: it reads the llama-swap config, the
 * gateway env file, one host-memory sample and `systemctl show` of the protected units, and prints
 * the plan.
 *
 * The gateway (http://127.0.0.1:8080) and llama-swap (http://127.0.0.1:8091) origins are fixed:
 * the maintenance key and every backend mutation can only reach the approved loopback services,
 * and redirects are refused.
 *
 * --check-key (with --dry-run) adds exactly one gateway request, GET /admin/maintenance/window, to
 * prove the key has maintenance (or admin) scope and that no window is active. Nothing is loaded or changed.
 *
 * ENV (all optional except a key for a real run)
 *   CREDENTIALS_DIRECTORY     systemd LoadCredential= directory; `maintenance-key` there wins
 *                             (the INFER-577 operator tool delivers the key this way)
 *   M5_MAINTENANCE_KEY        owner maintenance or admin gateway key (never in argv); fallback when no credential
 *   GATE_B_KEY_ALIAS          op-gate-b-* alias of a short-lived key; revoked by the runner itself
 *                             over HTTP after a verified, released run
 *   LLAMASWAP_CONFIG          roster source; the runbook points it at a sanitized owner snapshot
 *   GATE_B_GATEWAY_ENV        budgets + GPU PCI address; the runbook points it at a sanitized snapshot
 *   GATE_B_BUDGETS            overrides the budgets from the env file (same syntax)
 *   GATE_B_LIVE_TREE          /home/magnus/home-server-eval (reads .deployed-commit)
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  GATE_B_LIMITS,
  GateBAbort,
  analyseGateB,
  buildGateBPlan,
  errorText,
  gateBStatusLine,
  parseHostSample,
  renderGateB,
  requiredUsableBytes,
  rosterEvictsBeforeLoad,
  runGateB,
  type GateBDeps,
  type GateBOutcome,
  type GateBPlan,
  type HostSample,
  type ProtectedUnitState,
} from "../src/homeserver/gate-b-calibration.js";
import { envFileValue, gatewayOriginFromEnv, parseRunning } from "../src/homeserver/gate-b-calibration.js";
import { parseHostMemoryBudgets, readPciDeviceGttUsed } from "../src/homeserver/host-memory-admission.js";
import { existingKeys } from "../src/homeserver/manual-promotion.js";
import { gateBWarmupRequest } from "../src/homeserver/strix-residency.js";
import { gatewayRevisionProblem, pinnedInputsProblems, residentDriftProblem } from "../src/homeserver/release-canary.js";
import {
  childEnvironmentWithoutMaintenanceKey,
  runMaintenanceWindowCommand,
  type MaintenanceWindowOpeningEvidence,
} from "../src/homeserver/maintenance-window-client.js";

const run = promisify(execFile);

export const DEFAULT_PROTECTED_UNITS = ["home-gateway.service", "llama-swap.service", "cloudflared.service"] as const;
export const DEFAULT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["qwen3-coder-next-80b", "gpt-oss-120b"],
  ["gpt-oss-120b", "qwen35-122b-a10b"],
  ["qwen35-122b-a10b", "qwen3-coder-next-80b"],
];
/**
 * The pairs a run measures. `--no-pairs` and `--pair a:b` choose explicitly. Without either, the
 * default pairs are used only when the run may count a pair as the larger of its two budgets.
 *
 * Why (INFER-558, 2026-12-19): under the conservative sum rule every default pair joins two of the
 * three big models. The sum is 135–176 GiB, more than the host has, so the headroom check refused
 * every default plan ("needs 176 GiB") and gate B could not run at all. A pair that cannot fit
 * under the sum rule would also only measure an OOM if llama-swap does not evict. The pairs return
 * by default once eviction is verified against the running backend (INFER-624).
 * Why not drop only the pairs that do not fit: all three default pairs exceed the host, and a
 * silent per-host filter would make the plan depend on the day's free memory.
 */
export function selectPairs(args: readonly string[], evictsBeforeLoad: boolean): ReadonlyArray<readonly [string, string]> {
  const explicit = flags("--pair", args); // validates every --pair first, even with --no-pairs
  if (args.includes("--no-pairs")) return [];
  if (explicit.length > 0) return parsePairs(explicit);
  return evictsBeforeLoad ? DEFAULT_PAIRS : [];
}

/** The models named with `--models a,b`, or undefined for the default plan (INFER-690). */
export function selectModels(args: readonly string[]): string[] | undefined {
  const raw = flags("--models", args);
  if (raw.length === 0) return undefined;
  if (raw.length > 1) throw new Error("--models may be given once");
  return raw[0]!.split(",");
}

export const LLAMASWAP_ORIGIN = "http://127.0.0.1:8091";
export { envFileValue, gatewayOriginFromEnv, parseRunning };


/** The key is used only as a bearer token; a malformed one fails with a fixed message. */
export function assertKeyShape(key: string): void {
  if (!/^[\x21-\x7e]{16,512}$/.test(key)) throw new Error("M5_MAINTENANCE_KEY is missing or malformed");
}
/** Name of the systemd credential that carries the maintenance key (INFER-577). */
export const KEY_CREDENTIAL = "maintenance-key";

/**
 * The maintenance key: the systemd credential when present (LoadCredential=, never in the
 * environment or argv), otherwise M5_MAINTENANCE_KEY. Validated by `assertKeyShape` at use.
 */
export function readMaintenanceKey(env: NodeJS.ProcessEnv, read: (path: string) => string = (p) => readFileSync(p, "utf8")): string {
  const dir = env["CREDENTIALS_DIRECTORY"];
  if (dir !== undefined && dir !== "") {
    try {
      return read(join(dir, KEY_CREDENTIAL)).trim();
    } catch {
      // Fall through: a unit without the credential may still pass the key in its environment.
    }
  }
  return env["M5_MAINTENANCE_KEY"] ?? "";
}

/** Only aliases minted by the operator tool for gate B may be revoked by the runner itself. */
export const SELF_REVOKE_ALIAS = /^op-gate-b-[a-z0-9-]{1,40}-k[0-9]{1,4}$/;

export interface KeyCheck {
  httpStatus: number | null;
  /** True when the gateway answered 200, which it does only for maintenance and admin scope. */
  admin: boolean;
  windowActive: boolean | null;
  error: string | null;
  /** The gateway's advertised tool_choice "none" contract (INFER-608), or null. */
  toolChoiceNone?: string | null;
}

/** One read-only GET /admin/maintenance/window: proves maintenance or admin scope and that no window is active. */
export async function checkKey(gatewayOrigin: string, apiKey: string, fetchImpl: typeof fetch): Promise<KeyCheck> {
  try {
    assertKeyShape(apiKey);
  } catch {
    return { httpStatus: null, admin: false, windowActive: null, error: "key missing or malformed" };
  }
  try {
    const res = await fetchImpl(`${gatewayOrigin}/admin/maintenance/window`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    const body = await res.json().catch(() => null) as { active?: unknown; toolChoiceNone?: unknown } | null;
    const windowActive = res.ok && typeof body?.active === "boolean" ? body.active : null;
    const toolChoiceNone = res.ok && typeof body?.toolChoiceNone === "string" ? body.toolChoiceNone : null;
    return { httpStatus: res.status, admin: res.status === 200, windowActive, error: res.ok && windowActive === null ? "malformed window status" : null, toolChoiceNone };
  } catch (err) {
    return { httpStatus: null, admin: false, windowActive: null, error: errorText(err) };
  }
}

export function keyCheckProblems(check: KeyCheck): string[] {
  if (check.httpStatus === 403) return ["the key has neither maintenance nor admin scope (HTTP 403)"];
  if (check.httpStatus === 401) return ["the key was rejected (HTTP 401)"];
  if (check.httpStatus === null) return [`the key check failed: ${check.error ?? "unknown"}`];
  if (check.httpStatus !== 200) return [`the key check returned HTTP ${check.httpStatus}`];
  if (check.windowActive !== false) return [check.windowActive === true ? "a maintenance window is already active" : "the window status is malformed"];
  return [];
}

/**
 * Revoke the run's own short-lived key over HTTP (DELETE /admin/keys/<alias>) as the last act of a
 * verified run. Returns true only on 200; the operator tool's `finish` revokes as fallback.
 */
export async function selfRevoke(gatewayOrigin: string, apiKey: string, alias: string | undefined, fetchImpl: typeof fetch): Promise<boolean> {
  if (alias === undefined || !SELF_REVOKE_ALIAS.test(alias)) return false;
  try {
    const res = await fetchImpl(`${gatewayOrigin}/admin/keys/${encodeURIComponent(alias)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    await res.arrayBuffer().catch(() => undefined);
    return res.status === 200;
  } catch {
    return false;
  }
}

/** Drain the gateway for at most this long when the window opens. */
export const DRAIN_TIMEOUT_S = 60;
/** End of TTL reserved for recovery: unload (5 min) + restore (8 min) + verification and close. */
export const CLEANUP_RESERVE_S = 900;
/** Recovery must be finished this long before the server TTL ends, leaving time to close. */
export const CLOSE_MARGIN_S = 60;
/** The window must expire this long before the approved end. */
const END_MARGIN_S = 120;
/** Refuse to start with less than this much of the approved window left. */
const MIN_WORK_S = 30 * 60;

function flag(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Values of a repeated option. An option without a value (last, or followed by another `--x`) throws. */
export function flags(name: string, args: readonly string[]): string[] {
  return args.flatMap((a, i) => {
    if (a !== name) return [];
    const value = args[i + 1];
    // Why (INFER-558, Codex #675 P2): a bare trailing `--pair` used to vanish and silently select
    // the default plan; a missing operand must fail closed instead.
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
    return [value];
  });
}


/**
 * Seconds of TTL the window may hold: until `CLOSE_MARGIN_S` before the approved end, after the
 * drain, never more than the 3 hour envelope. Throws when too little of the window is left.
 */
export function windowTtlSeconds(nowMs: number, windowEndMs: number): number {
  // The drain happens before the TTL starts, so it counts against both the end and the 3 hour cap.
  const left = Math.floor((windowEndMs - nowMs) / 1000) - DRAIN_TIMEOUT_S - END_MARGIN_S;
  const ttl = Math.min(left, GATE_B_LIMITS.maxWindowMs / 1000 - DRAIN_TIMEOUT_S - END_MARGIN_S);
  if (!Number.isFinite(ttl) || ttl - CLEANUP_RESERVE_S < MIN_WORK_S) {
    throw new Error("less than 30 minutes of the approved gate B window remain; not starting");
  }
  return ttl;
}

export function parsePairs(raw: string[]): Array<[string, string]> {
  return raw.map((p) => {
    const parts = p.split(":");
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error(`--pair needs a:b, got ${p}`);
    return [parts[0], parts[1]];
  });
}


/**
 * The one resident to restore after the run. The opening snapshot must be empty or exactly one
 * ready model; any other state is ambiguous on a serial GPU and stops the run before any mutation.
 */
export function residentToRestore(opened: MaintenanceWindowOpeningEvidence): string | null {
  const rows = opened.runningModels;
  if (rows.length === 0) return null;
  if (rows.length > 1 || rows[0]!.state !== "ready") {
    throw new GateBAbort(`the opening residency is ambiguous (${rows.length} rows, not exactly one ready model); not starting`);
  }
  return rows[0]!.model;
}

/** Fetch that never follows a redirect and only reaches the gateway and llama-swap origins. */
export function boundFetch(gatewayOrigin: string): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== gatewayOrigin && url.origin !== LLAMASWAP_ORIGIN) {
      return Promise.reject(new Error("refusing a request outside the approved origins"));
    }
    return fetch(url, { ...init, redirect: "error" });
  };
}

/** URL overrides are refused rather than silently ignored. */
export function assertFixedOrigins(env: NodeJS.ProcessEnv): void {
  if (env["GATE_B_GATEWAY_URL"] !== undefined) throw new Error("GATE_B_GATEWAY_URL is not supported; the gateway origin comes from the snapshot");
  const swap = env["LLAMASWAP_URL"];
  if (swap !== undefined && swap.replace(/\/+$/, "") !== LLAMASWAP_ORIGIN) throw new Error(`LLAMASWAP_URL must be ${LLAMASWAP_ORIGIN} for gate B`);
}

/**
 * The live run's headroom: the plan's need, raised to the prior's own reload (its peak plus the
 * floor) because restoring it is part of the run, credited with the prior's declared reclaim.
 */
export function runHeadroom(
  inputs: Pick<Inputs, "requiredUsableBytes" | "budgets" | "reclaim" | "evictsBeforeLoad">,
  prior: string | null,
): { requiredBytes: number; priorReclaimBytes: number; budgets: ReadonlyMap<string, number>; evictsBeforeLoad: boolean; reclaim: ReadonlyMap<string, number> } {
  const priorReload = prior === null ? 0 : (inputs.budgets.get(prior) ?? 0) + GATE_B_LIMITS.minUsableBytes;
  return {
    requiredBytes: Math.max(inputs.requiredUsableBytes, priorReload),
    priorReclaimBytes: prior === null ? 0 : (inputs.reclaim.get(prior) ?? 0),
    budgets: inputs.budgets,
    evictsBeforeLoad: inputs.evictsBeforeLoad,
    reclaim: inputs.reclaim,
  };
}

interface Inputs {
  plan: GateBPlan;
  /** Declared peak per model. */
  budgets: ReadonlyMap<string, number>;
  /** requiredUsableBytes of the plan under the declared budgets. */
  requiredUsableBytes: number;
  /** Eviction before load is verified for the running backend (never yet: always false). */
  evictsBeforeLoad: boolean;
  /** The config file alone shows no groups (informational; not proof for the running backend). */
  fileSuggestsEviction: boolean;
  /** Declared reclaim per model (a lower bound on what unloading it frees). */
  reclaim: ReadonlyMap<string, number>;
  configSha256: string;
  /** sha256 of the gateway-inputs.env file actually read by this runner. */
  inputsSha256: string;
  /** sha256sum line of the live config the owner snapshot came from, when present beside it. */
  liveConfigSha256: string | null;
  gpuPci: string | null;
  gatewayOrigin: string;
  protectedUnits: string[];
  liveRelease: string | null;
  runnerRelease: string | null;
}

/**
 * The plan and its memory need from the roster snapshot, the budget list and the arguments.
 * The config file is only a snapshot; it does not prove how the RUNNING llama-swap swaps. Until
 * eviction is verified against the running backend, a pair always counts both budgets (the
 * conservative sum) and no default pairs are planned. The file's own reading is reported, not
 * used (INFER-624, Codex range P1).
 */
export function planFromSnapshot(config: string, rawBudgets: string | undefined, args: readonly string[]) {
  const parsed = parseHostMemoryBudgets(rawBudgets);
  if (parsed.invalid.length > 0) throw new Error("the budget list has invalid entries");
  const evictsBeforeLoad = false;
  const pairs = selectPairs(args, evictsBeforeLoad);
  const only = selectModels(args);
  const plan = buildGateBPlan({ roster: existingKeys(config), budgeted: new Set(parsed.budgets.keys()), pairs, ...(only === undefined ? {} : { only }) });
  return {
    plan,
    parsed,
    evictsBeforeLoad,
    fileSuggestsEviction: rosterEvictsBeforeLoad(config),
    requiredUsableBytes: requiredUsableBytes(plan, parsed.budgets, evictsBeforeLoad),
  };
}

async function readInputs(args: string[]): Promise<Inputs> {
  const configPath = process.env["LLAMASWAP_CONFIG"] ?? "/etc/gille-inference/llama-swap/config.yaml";
  const envPath = process.env["GATE_B_GATEWAY_ENV"] ?? "/etc/gille-inference/gateway/gateway.env";
  const config = readFileSync(configPath, "utf8");
  let envText = "";
  try {
    envText = readFileSync(envPath, "utf8");
  } catch {
    if (process.env["GATE_B_BUDGETS"] === undefined) throw new Error(`cannot read ${envPath}; set GATE_B_BUDGETS or GATE_B_GATEWAY_ENV`);
  }
  const rawBudgets = process.env["GATE_B_BUDGETS"] ?? envFileValue(envText, "HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB");
  const { plan, parsed, evictsBeforeLoad, fileSuggestsEviction, requiredUsableBytes: required } = planFromSnapshot(config, rawBudgets, args);
  const liveTree = process.env["GATE_B_LIVE_TREE"] ?? "/home/magnus/home-server-eval";
  let liveRelease: string | null = null;
  try {
    liveRelease = readFileSync(join(liveTree, ".deployed-commit"), "utf8").trim() || null;
  } catch { /* recorded as null */ }
  let runnerRelease: string | null = null;
  try {
    runnerRelease = (await run("git", ["rev-parse", "HEAD"], { env: childEnvironmentWithoutMaintenanceKey(process.env), timeout: 10_000 })).stdout.trim();
  } catch { /* recorded as null */ }
  return {
    plan,
    requiredUsableBytes: required,
    evictsBeforeLoad,
    fileSuggestsEviction,
    budgets: parsed.budgets,
    reclaim: parsed.reclaim,
    configSha256: createHash("sha256").update(config).digest("hex"),
    inputsSha256: createHash("sha256").update(envText).digest("hex"),
    liveConfigSha256: (() => {
      try {
        return readFileSync(join(dirname(configPath), "roster.sha256"), "utf8").trim().split(/\s+/)[0] ?? null;
      } catch {
        return null;
      }
    })(),
    // Unset means unbound: GTT is reported as unavailable rather than read from a guessed device.
    gpuPci: envFileValue(envText, "HOMESERVER_GPU_SERVING_PCI_ADDRESS") ?? null,
    gatewayOrigin: gatewayOriginFromEnv(envText),
    protectedUnits: flags("--protected", args).length > 0 ? flags("--protected", args) : [...DEFAULT_PROTECTED_UNITS],
    liveRelease,
    runnerRelease,
  };
}

async function readSample(gpuPci: string | null): Promise<HostSample> {
  const optional = (p: string): Promise<string | null> => readFile(p, "utf8").catch(() => null);
  const [meminfo, psi, vmstat, gtt] = await Promise.all([
    readFile("/proc/meminfo", "utf8"),
    optional("/proc/pressure/memory"),
    optional("/proc/vmstat"),
    gpuPci === null ? Promise.resolve(null) : readPciDeviceGttUsed(gpuPci),
  ]);
  return parseHostSample(Date.now(), meminfo, psi, vmstat, gtt);
}

async function readProtected(units: string[]): Promise<ProtectedUnitState[]> {
  const out: ProtectedUnitState[] = [];
  for (const unit of units) {
    const { stdout } = await run("systemctl", ["show", unit, "-p", "LoadState,ActiveState,MainPID,NRestarts,MemoryMin,MemoryLow,MemoryHigh,MemoryMax"], { timeout: 10_000, env: childEnvironmentWithoutMaintenanceKey(process.env) });
    const v = (k: string): string => envFileValue(stdout, k) ?? "";
    if (v("LoadState") !== "loaded") throw new Error(`protected unit ${unit} is not loaded`);
    out.push({
      unit,
      activeState: v("ActiveState"),
      mainPid: v("MainPID"),
      restarts: v("NRestarts"),
      memoryLimits: ["MemoryMin", "MemoryLow", "MemoryHigh", "MemoryMax"].map((k) => `${k}=${v(k)}`).join(","),
    });
  }
  return out;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(t); reject(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function llamaSwapDeps(base: string, fetchImpl: typeof fetch): Pick<GateBDeps, "running" | "warm" | "unloadAll"> {
  const running = async (signal: AbortSignal): Promise<Array<{ model: string; state: string }>> => {
    const res = await fetchImpl(`${base}/running`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
    if (!res.ok) throw new Error(`llama-swap /running: HTTP ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error("llama-swap /running returned malformed JSON");
    }
    return parseRunning(body);
  };
  return {
    running,
    async warm(model, signal) {
      const request = gateBWarmupRequest(model);
      const res = await fetchImpl(`${base}${request.path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request.body),
        signal,
      });
      // The load counts as finished only once the whole answer arrived; a body failure propagates.
      await res.arrayBuffer();
      signal.throwIfAborted();
      return { ok: res.ok, status: res.status };
    },
    async unloadAll(signal, mayHold) {
      const res = await fetchImpl(`${base}/api/models/unload`, { method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      await res.arrayBuffer();
      if (!res.ok) throw new Error(`llama-swap unload: HTTP ${res.status}`);
      const deadline = Date.now() + 120_000;
      // Every snapshot read on the way is validated, so an arrival is never erased unseen.
      while (true) {
        const rows = await running(signal);
        if (rows.some((r) => !mayHold.has(r.model))) throw new GateBAbort("llama-swap residency differs from what the step expects");
        if (rows.length === 0) return;
        if (Date.now() >= deadline) throw new GateBAbort("models stayed resident 2 minutes after unload");
        await sleep(250, signal);
      }
    },
  };
}

/** Proves that the window opened at `startedAt` is still the gateway's active exclusive window. */
export function windowChecker(gatewayOrigin: string, apiKey: string, startedAt: string, fetchImpl: typeof fetch): GateBDeps["checkWindow"] {
  return async (signal) => {
    const res = await fetchImpl(`${gatewayOrigin}/admin/maintenance/window`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    const body = await res.json().catch(() => null) as { active?: unknown; evidence?: { mode?: unknown; startedAt?: unknown } | null } | null;
    if (!res.ok || body?.active !== true || body.evidence?.mode !== "exclusive" || body.evidence.startedAt !== startedAt) {
      throw new GateBAbort("the exclusive maintenance window opened for this run is no longer active");
    }
  };
}

/**
 * Validate INFER-655 approval pins before opening the exclusive window.
 * When no pin env vars are set (manual fallback), returns [].
 */
export function gateBApprovalPinProblems(
  env: NodeJS.ProcessEnv,
  inputs: Pick<Inputs, "liveConfigSha256" | "configSha256" | "inputsSha256" | "runnerRelease" | "plan">,
  worktreeClean: boolean,
): string[] {
  const problems: string[] = [];
  if (env["GATE_B_APPROVED_RUNNER"] !== undefined || env["GATE_B_APPROVED_CONFIG_SHA12"] !== undefined) {
    for (const p of pinnedInputsProblems(env["GATE_B_APPROVED_CONFIG_SHA12"], env["GATE_B_APPROVED_RUNNER"], inputs.liveConfigSha256 ?? "", inputs.runnerRelease, worktreeClean)) {
      problems.push(p.replaceAll("CANARY_", "GATE_B_"));
    }
    const rosterSha12 = env["GATE_B_APPROVED_ROSTER_SHA12"];
    if (rosterSha12 === undefined || !/^[0-9a-f]{12}$/.test(rosterSha12)) problems.push("the approved roster digest (GATE_B_APPROVED_ROSTER_SHA12) is missing or invalid");
    else if (!inputs.configSha256.startsWith(rosterSha12)) problems.push("the roster snapshot changed since the dry run");
    const inputsSha12 = env["GATE_B_APPROVED_INPUTS_SHA12"];
    if (inputsSha12 === undefined || !/^[0-9a-f]{12}$/.test(inputsSha12)) problems.push("the approved gateway inputs digest (GATE_B_APPROVED_INPUTS_SHA12) is missing or invalid");
    else if (!inputs.inputsSha256.startsWith(inputsSha12)) problems.push("the gateway inputs snapshot changed since the dry run");
    const loads = env["GATE_B_APPROVED_LOADS"];
    if (loads === undefined || !/^\d+$/.test(loads)) problems.push("the approved load count (GATE_B_APPROVED_LOADS) is missing or invalid");
    else if (String(inputs.plan.loads) !== loads) problems.push(`the planned load count changed since the dry run (approved ${loads}, now ${inputs.plan.loads})`);
  }
  const residentsFormat = residentDriftProblem(env["GATE_B_APPROVED_RESIDENTS"], []);
  if (residentsFormat !== null) problems.push(residentsFormat.replaceAll("CANARY_", "GATE_B_"));
  const approvedGateway = env["GATE_B_APPROVED_GATEWAY"];
  if (approvedGateway !== undefined && !/^[0-9a-f]{40}$/.test(approvedGateway)) problems.push("the approved gateway commit (GATE_B_APPROVED_GATEWAY) is invalid");
  return problems;
}

/**
 * Re-check approved resident set and live gateway commit immediately after opening the window,
 * before any model load/unload runs. Returns null if OK or a reason string to refuse cleanly.
 */
export function checkOpeningApprovalDrift(
  env: NodeJS.ProcessEnv,
  openingModels: ReadonlyArray<{ model: string }>,
  deployedText: string | null,
): string | null {
  const drift = residentDriftProblem(env["GATE_B_APPROVED_RESIDENTS"], openingModels);
  if (drift !== null) return drift.replaceAll("CANARY_", "GATE_B_");
  const gatewayDrift = gatewayRevisionProblem(env["GATE_B_APPROVED_GATEWAY"], deployedText);
  if (gatewayDrift !== null) return gatewayDrift.replaceAll("CANARY_", "GATE_B_");
  return null;
}

/**
 * The opening resident must be restorable: it has a declared budget, or the plan measures it on its
 * own. With `--models` neither may hold, and the run would then unload it, refuse to reload it and
 * keep the window to its TTL (INFER-690, independent review of PR #805). Refused before any unload.
 * Judged only for the one ready roster resident: an unclear opening keeps holding the window.
 */
export function unrestorableResident(
  resident: string | null,
  inputs: { plan: Pick<GateBPlan, "steps" | "roster">; budgets: ReadonlyMap<string, number> },
): string | null {
  if (resident === null || !inputs.plan.roster.includes(resident) || inputs.budgets.has(resident)
    || inputs.plan.steps.some((step) => step.kind !== "pair" && step.model === resident)) return null;
  return `the resident ${resident} has no declared budget and is not in the plan, so it could not be restored; nothing was unloaded`;
}

/**
 * Shared production opening check (INFER-655): runs approval drift BEFORE residentToRestore()
 * so an unapproved multi-resident snapshot refuses cleanly and releases the unused window.
 */
export function evaluateOpening(
  env: NodeJS.ProcessEnv,
  opened: MaintenanceWindowOpeningEvidence,
  deployedText: string | null,
  inputs: Parameters<typeof unrestorableResident>[1],
): { ok: true; restored: string | null } | { ok: false; reason: string; refusedBeforeMutation: boolean } {
  const approvalDrift = checkOpeningApprovalDrift(env, opened.runningModels, deployedText);
  if (approvalDrift !== null) return { ok: false, reason: approvalDrift, refusedBeforeMutation: true };
  try {
    const restored = residentToRestore(opened);
    const unrestorable = unrestorableResident(restored, inputs);
    if (unrestorable !== null) return { ok: false, reason: unrestorable, refusedBeforeMutation: true };
    return { ok: true, restored };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err), refusedBeforeMutation: false };
  }
}

function log(message: string): void {
  console.error(`[gate-b ${new Date().toISOString()}] ${message}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  assertFixedOrigins(process.env);
  const inputs = await readInputs(args);
  const protectedNow = await readProtected(inputs.protectedUnits);
  const sample = await readSample(inputs.gpuPci);
  const summary = {
    plan: { steps: inputs.plan.steps, loads: inputs.plan.loads, unbudgeted: inputs.plan.unbudgeted, cycled: inputs.plan.big, roster: inputs.plan.roster, pairs: inputs.plan.pairs },
    // How a pair's need is counted (INFER-624); default pairs are skipped while it is the sum
    // (selectPairs); choose pairs explicitly with --pair a:b.
    pairBudgetRule: "sum (eviction is not verified against the running llama-swap)",
    configFileShowsNoGroups: inputs.fileSuggestsEviction,
    limits: GATE_B_LIMITS,
    configSha256: inputs.configSha256,
    liveConfigSha256: inputs.liveConfigSha256,
    liveRelease: inputs.liveRelease,
    runnerRelease: inputs.runnerRelease,
    gpuPci: inputs.gpuPci,
    gatewayOrigin: inputs.gatewayOrigin,
    protected: protectedNow,
    usableGiB: Math.round((sample.usableBytes / 1024 ** 3) * 100) / 100,
    requiredUsableGiB: Math.round((inputs.requiredUsableBytes / 1024 ** 3) * 100) / 100,
    oomKill: sample.oomKill,
    uid: process.getuid?.() ?? null,
  };
  const problems = [
    ...protectedNow.filter((u) => u.activeState !== "active").map((u) => `${u.unit} is ${u.activeState}`),
    ...(sample.oomKill === null ? ["oom_kill unreadable"] : []),
    ...(sample.usableBytes < GATE_B_LIMITS.minUsableBytes ? ["usable memory below 8 GiB"] : []),
  ];
  // Dry run only: it sends no backend request, so it cannot see the resident and assumes the most
  // any one model's unload declares it frees. The live run checks the real prior inside the window,
  // with a receipt, so a dip after the dry run is a recorded refusal, not an early exit (Codex r1 on #611).
  if (args.includes("--dry-run") && sample.usableBytes + Math.max(0, ...inputs.reclaim.values()) < inputs.requiredUsableBytes) {
    problems.push(`usable memory cannot fit the largest planned load (needs ${Math.round(inputs.requiredUsableBytes / 1024 ** 3)} GiB)`);
  }
  if (args.includes("--dry-run")) {
    let keyCheck: KeyCheck | null = null;
    if (args.includes("--check-key")) {
      keyCheck = await checkKey(inputs.gatewayOrigin, readMaintenanceKey(process.env), boundFetch(inputs.gatewayOrigin));
      problems.push(...keyCheckProblems(keyCheck));
    }
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, gatewayRequests: keyCheck === null ? 0 : 1, ready: problems.length === 0, problems, keyCheck, ...summary }, null, 2));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }
  if (problems.length > 0) throw new Error(`preflight failed: ${problems.join("; ")}`);

  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  windowTtlSeconds(Date.now(), windowEnd); // fail early when too little of the window is left
  // INFER-655: when the operator tool pins the approved commit/config/roster/inputs/loads/residents/gateway, fail closed before opening the window.
  let worktreeClean = false;
  if (process.env["GATE_B_APPROVED_RUNNER"] !== undefined || process.env["GATE_B_APPROVED_CONFIG_SHA12"] !== undefined) {
    try {
      worktreeClean = (await run("git", ["status", "--porcelain", "--untracked-files=normal"], { env: childEnvironmentWithoutMaintenanceKey(process.env), timeout: 10_000 })).stdout.trim() === "";
    } catch { /* stays false */ }
  }
  const pinProblems = gateBApprovalPinProblems(process.env, inputs, worktreeClean);
  if (pinProblems.length > 0) throw new Error(`approval pin check failed: ${pinProblems.join("; ")}`);
  const liveTree = process.env["GATE_B_LIVE_TREE"] ?? "/home/magnus/home-server-eval";
  const apiKey = readMaintenanceKey(process.env);
  assertKeyShape(apiKey);
  const fetchImpl = boundFetch(inputs.gatewayOrigin);
  // One fresh directory per attempt, so samples always pair with their own receipt.
  const outRoot = flag("--out-root", args) ?? join(homedir(), "gate-b", "runs");
  mkdirSync(outRoot, { recursive: true, mode: 0o700 });
  const outDir = join(outRoot, new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(outDir, { mode: 0o700 });
  const samplesPath = join(outDir, "samples.jsonl");
  writeFileSync(join(outDir, "plan.json"), `${JSON.stringify({ ...summary, windowEnd: windowEndRaw }, null, 2)}\n`, { mode: 0o600 });

  const termination = new AbortController();
  const onSignal = (s: NodeJS.Signals): void => termination.abort(new Error(`interrupted by ${s}`));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);

  let outcome: GateBOutcome | null = null;
  let startError: string | null = null;
  let closeError: string | null = null;
  let restored: string | null = null;
  let closed = false;
  let refusedBeforeMutation = false;
  // Computed immediately before opening, so a slow start can never push the window past its end.
  const ttlSeconds = windowTtlSeconds(Date.now(), windowEnd);
  writeFileSync(join(outDir, "window-request.json"), `${JSON.stringify({ requestedAt: new Date().toISOString(), ttlSeconds, drainTimeoutSeconds: DRAIN_TIMEOUT_S, windowEnd: windowEndRaw }, null, 2)}\n`, { mode: 0o600 });
  /** Recovery must be done this long before the approved end, whatever the server reports. */
  const recoveryEndCap = windowEnd - (END_MARGIN_S + CLOSE_MARGIN_S) * 1000;
  try {
    const evidence = await runMaintenanceWindowCommand(
      { baseUrl: inputs.gatewayOrigin, ttlSeconds, drainTimeoutSeconds: DRAIN_TIMEOUT_S, abortBeforeExpirySeconds: CLEANUP_RESERVE_S, command: ["gate-b-calibration"] },
      {
        fetch: fetchImpl,
        apiKey,
        signal: termination.signal,
        // Release only once the opening residency is proven again and no safety rule fired,
        // or when an approval drift check refused before any model mutation;
        // otherwise the server keeps the fence until its TTL and the owner checks the box.
        canReleaseWindow: () => refusedBeforeMutation || (outcome as GateBOutcome | null)?.safeToRelease === true,
        runChild: async (_command, opened, windowSignal, childDeadlineAt) => {
          let deployedNow: string | null = null;
          try { deployedNow = readFileSync(join(liveTree, ".deployed-commit"), "utf8"); } catch { deployedNow = null; }
          const opening = evaluateOpening(process.env, opened, deployedNow, inputs);
          if (!opening.ok) {
            refusedBeforeMutation = opening.refusedBeforeMutation;
            startError = opening.reason;
            return 1;
          }
          restored = opening.restored;
          const deps: GateBDeps = {
            now: Date.now,
            sleep,
            readSample: () => readSample(inputs.gpuPci),
            readProtected: () => readProtected(inputs.protectedUnits),
            checkWindow: windowChecker(inputs.gatewayOrigin, apiKey, opened.startedAt, fetchImpl),
            ...llamaSwapDeps(LLAMASWAP_ORIGIN, fetchImpl),
            writeSample: (x) => appendFileSync(samplesPath, `${JSON.stringify(x)}\n`, { mode: 0o600 }),
            log,
          };
          const recoveryDeadlineAt = Math.min(childDeadlineAt + (CLEANUP_RESERVE_S - CLOSE_MARGIN_S) * 1000, recoveryEndCap);
          const workEnd = AbortSignal.timeout(Math.max(1, recoveryDeadlineAt - (CLEANUP_RESERVE_S - CLOSE_MARGIN_S) * 1000 - Date.now()));
          outcome = await runGateB(inputs.plan, deps, AbortSignal.any([windowSignal, termination.signal, workEnd]), {
            prior: restored,
            baseline: { protectedUnits: protectedNow, oomKill: sample.oomKill! },
            headroom: runHeadroom(inputs, restored),
            recoveryDeadlineAt,
          });
          return outcome.aborted === null && outcome.safeToRelease ? 0 : 1;
        },
      },
    );
    closed = evidence.restored === true;
    writeFileSync(join(outDir, "window.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    // Only the window client's own fixed messages are kept; anything else is reduced to its class.
    const message = err instanceof Error ? err.message : "";
    closeError = /^(maintenance window retained until server expiry|exclusive maintenance window has insufficient TTL|gateway (returned malformed|did not verify)|(opening|restoring|verifying) (exclusive )?maintenance[- ]window[^:]*failed: HTTP \d{3}$)/.test(message)
      ? message.split(":").slice(0, message.startsWith("maintenance window retained") ? 1 : 2).join(":")
      : errorText(err);
  } finally {
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(s, onSignal);
  }
  const final = outcome as GateBOutcome | null;
  const calibration = final === null ? [] : analyseGateB(final.results);
  const status = gateBStatusLine(final, startError ?? closeError, closed);
  // Last act once the end state is verified (residency restored, window released and verified
  // closed, also after a clean abort): the short-lived key revokes itself. Otherwise it is kept
  // for the operator tool's finish/abort, and its expiry is the backstop.
  const endStateVerified = final !== null && final.safeToRelease && final.recovery.verified && closed && closeError === null && startError === null;
  const keySelfRevoked = endStateVerified
    ? await selfRevoke(inputs.gatewayOrigin, apiKey, process.env["GATE_B_KEY_ALIAS"], fetchImpl)
    : false;
  writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify({ ...summary, ttlSeconds, outcome: final, calibration, restored, startError, closeError, windowClosed: closed, keySelfRevoked }, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(outDir, "summary.md"), renderGateB(calibration, status, final?.results ?? []), { mode: 0o600 });
  log(`${status} Receipt in ${outDir}`);
  if (final === null || final.aborted !== null || !final.safeToRelease || closeError !== null || startError !== null) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
