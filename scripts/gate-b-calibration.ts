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
 *   npx tsx scripts/gate-b-calibration.ts --dry-run [--check-key] [--pair a:b ...] [--no-pairs]
 *   npx tsx scripts/gate-b-calibration.ts --window-end <ISO-8601 UTC> [--out-root <dir>] [--pair a:b ...] [--no-pairs]
 *
 * --dry-run sends no request to the gateway or llama-swap: it reads the llama-swap config, the
 * gateway env file, one host-memory sample and `systemctl show` of the protected units, and prints
 * the plan. With --check-key it also sends exactly one read-only GET /admin/maintenance/window to the
 * gateway with the maintenance key, to prove the key has admin scope and to report whether a window
 * is active (INFER-577); still no request reaches llama-swap.
 *
 * The gateway (http://127.0.0.1:8080) and llama-swap (http://127.0.0.1:8091) origins are fixed:
 * the maintenance key and every backend mutation can only reach the approved loopback services,
 * and redirects are refused.
 *
 * ENV (all optional except M5_MAINTENANCE_KEY for a real run)
 *   M5_MAINTENANCE_KEY        owner/admin gateway key (never in argv); the systemd credential
 *                             `m5-maintenance-key` ($CREDENTIALS_DIRECTORY, LoadCredential=) wins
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
  runGateB,
  type GateBDeps,
  type GateBOutcome,
  type GateBPlan,
  type HostSample,
  type ProtectedUnitState,
} from "../src/homeserver/gate-b-calibration.js";
import { parseHostMemoryBudgets, readPciDeviceGttUsed } from "../src/homeserver/host-memory-admission.js";
import { existingKeys } from "../src/homeserver/manual-promotion.js";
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
export const LLAMASWAP_ORIGIN = "http://127.0.0.1:8091";

/**
 * The gateway origin is the gateway's own configured listener (HOMESERVER_HOST/HOMESERVER_PORT in
 * the owner snapshot; the gateway defaults to 127.0.0.1:8080). Only loopback or a Tailscale
 * (100.64.0.0/10) IPv4 literal is accepted, so the maintenance key never leaves the box's own
 * listeners. A wildcard bind is reached over loopback.
 */
export function gatewayOriginFromEnv(envText: string): string {
  const rawHost = envFileValue(envText, "HOMESERVER_HOST") ?? "127.0.0.1";
  const host = rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost;
  const port = envFileValue(envText, "HOMESERVER_PORT") ?? "8080";
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const octets = m === null ? null : m.slice(1).map(Number);
  const loopback = host === "127.0.0.1";
  const tailnet = octets !== null && octets.every((o) => o <= 255) && octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
  if (!loopback && !tailnet) throw new Error("HOMESERVER_HOST in the snapshot is not loopback or a Tailscale address");
  if (!/^[0-9]{2,5}$/.test(port) || Number(port) > 65_535) throw new Error("HOMESERVER_PORT in the snapshot is not a port");
  return `http://${host}:${port}`;
}

/** Name of the systemd credential (LoadCredential=) that carries the maintenance key (INFER-577). */
export const MAINTENANCE_KEY_CREDENTIAL = "m5-maintenance-key";

/**
 * The maintenance key: the systemd credential when the unit was given one, otherwise the legacy
 * M5_MAINTENANCE_KEY environment variable. A credential directory without the credential falls back
 * to the environment; an unreadable credential file is an error, never a silent fallback.
 */
export function readMaintenanceKey(env: NodeJS.ProcessEnv, read: (path: string) => string | null): string {
  const dir = env["CREDENTIALS_DIRECTORY"];
  if (dir !== undefined && dir !== "") {
    const value = read(join(dir, MAINTENANCE_KEY_CREDENTIAL));
    if (value !== null) return value.trim();
  }
  return env["M5_MAINTENANCE_KEY"] ?? "";
}

function readCredentialFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("the m5-maintenance-key credential is unreadable");
  }
}

export interface KeyCheck {
  /** admin: the key opened GET /admin/maintenance/window; otherwise why it did not. */
  result: "admin" | "missing" | "unauthorized" | "forbidden" | "error";
  status: number | null;
  windowActive: boolean | null;
  windowExpiresAt: string | null;
}

/** One read-only GET of the window with the key. Never reports a header or a response excerpt. */
export async function checkMaintenanceKey(gatewayOrigin: string, apiKey: string, fetchImpl: typeof fetch): Promise<KeyCheck> {
  try {
    assertKeyShape(apiKey);
  } catch {
    return { result: "missing", status: null, windowActive: null, windowExpiresAt: null };
  }
  let res: Response;
  try {
    res = await fetchImpl(`${gatewayOrigin}/admin/maintenance/window`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return { result: "error", status: null, windowActive: null, windowExpiresAt: null };
  }
  const body = await res.json().catch(() => null) as { active?: unknown; evidence?: { expiresAt?: unknown } | null } | null;
  if (res.status === 401) return { result: "unauthorized", status: 401, windowActive: null, windowExpiresAt: null };
  if (res.status === 403) return { result: "forbidden", status: 403, windowActive: null, windowExpiresAt: null };
  if (!res.ok || typeof body?.active !== "boolean") return { result: "error", status: res.status, windowActive: null, windowExpiresAt: null };
  const expiresAt = typeof body.evidence?.expiresAt === "string" ? body.evidence.expiresAt : null;
  return { result: "admin", status: res.status, windowActive: body.active, windowExpiresAt: expiresAt };
}

/** The key is used only as a bearer token; a malformed one fails with a fixed message. */
export function assertKeyShape(key: string): void {
  if (!/^[\x21-\x7e]{16,512}$/.test(key)) throw new Error("M5_MAINTENANCE_KEY is missing or malformed");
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

function flags(name: string, args: string[]): string[] {
  return args.flatMap((a, i) => (a === name && args[i + 1] !== undefined ? [args[i + 1]!] : []));
}

/** Value of one KEY=value line in an env file; quotes are stripped. */
export function envFileValue(text: string, key: string): string | undefined {
  const m = new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`, "m").exec(text);
  if (m === null) return undefined;
  return m[1]!.trim().replace(/^(['"])(.*)\1$/, "$2");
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

export function parseRunning(body: unknown): Array<{ model: string; state: string }> {
  const rows = (body as { running?: unknown } | null)?.running;
  if (!Array.isArray(rows)) throw new Error("malformed llama-swap /running response");
  return rows.map((row) => {
    const r = row as { model?: unknown; state?: unknown };
    if (typeof r.model !== "string" || typeof r.state !== "string") throw new Error("malformed llama-swap /running row");
    return { model: r.model, state: r.state };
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

interface Inputs {
  plan: GateBPlan;
  configSha256: string;
  /** sha256sum line of the live config the owner snapshot came from, when present beside it. */
  liveConfigSha256: string | null;
  gpuPci: string | null;
  gatewayOrigin: string;
  protectedUnits: string[];
  liveRelease: string | null;
  runnerRelease: string | null;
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
  const parsed = parseHostMemoryBudgets(rawBudgets);
  if (parsed.invalid.length > 0) throw new Error("the budget list has invalid entries");
  const pairs = args.includes("--no-pairs") ? [] : flags("--pair", args).length > 0 ? parsePairs(flags("--pair", args)) : DEFAULT_PAIRS;
  const plan = buildGateBPlan({ roster: existingKeys(config), budgeted: new Set(parsed.budgets.keys()), pairs });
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
    configSha256: createHash("sha256").update(config).digest("hex"),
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
      const res = await fetchImpl(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "." }], max_tokens: 1, temperature: 0 }),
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
    plan: { steps: inputs.plan.steps, loads: inputs.plan.loads, unbudgeted: inputs.plan.unbudgeted, roster: inputs.plan.roster },
    limits: GATE_B_LIMITS,
    configSha256: inputs.configSha256,
    liveConfigSha256: inputs.liveConfigSha256,
    liveRelease: inputs.liveRelease,
    runnerRelease: inputs.runnerRelease,
    gpuPci: inputs.gpuPci,
    gatewayOrigin: inputs.gatewayOrigin,
    protected: protectedNow,
    usableGiB: Math.round((sample.usableBytes / 1024 ** 3) * 100) / 100,
    oomKill: sample.oomKill,
    uid: process.getuid?.() ?? null,
  };
  const problems = [
    ...protectedNow.filter((u) => u.activeState !== "active").map((u) => `${u.unit} is ${u.activeState}`),
    ...(sample.oomKill === null ? ["oom_kill unreadable"] : []),
    ...(sample.usableBytes < GATE_B_LIMITS.minUsableBytes ? ["usable memory below 8 GiB"] : []),
  ];
  if (args.includes("--check-key") && !args.includes("--dry-run")) throw new Error("--check-key is only valid with --dry-run");
  if (args.includes("--dry-run")) {
    let keyCheck: KeyCheck | undefined;
    if (args.includes("--check-key")) {
      keyCheck = await checkMaintenanceKey(inputs.gatewayOrigin, readMaintenanceKey(process.env, readCredentialFile), boundFetch(inputs.gatewayOrigin));
      if (keyCheck.result !== "admin") problems.push(`maintenance key check: ${keyCheck.result}`);
    }
    const gatewayRequests = keyCheck === undefined ? 0 : 1;
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, gatewayRequests, ready: problems.length === 0, problems, ...(keyCheck ? { keyCheck } : {}), ...summary }, null, 2));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }
  if (problems.length > 0) throw new Error(`preflight failed: ${problems.join("; ")}`);

  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  windowTtlSeconds(Date.now(), windowEnd); // fail early when too little of the window is left
  const apiKey = readMaintenanceKey(process.env, readCredentialFile);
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
        // Release only once the opening residency is proven again and no safety rule fired;
        // otherwise the server keeps the fence until its TTL and the owner checks the box.
        canReleaseWindow: () => (outcome as GateBOutcome | null)?.safeToRelease === true,
        runChild: async (_command, opened, windowSignal, childDeadlineAt) => {
          try {
            restored = residentToRestore(opened);
          } catch (err) {
            startError = err instanceof Error ? err.message : String(err);
            return 1;
          }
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
  writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify({ ...summary, ttlSeconds, outcome: final, calibration, restored, startError, closeError }, null, 2)}\n`, { mode: 0o600 });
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
