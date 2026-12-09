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
 *   npx tsx scripts/gate-b-calibration.ts --dry-run [--pair a:b ...] [--no-pairs]
 *   npx tsx scripts/gate-b-calibration.ts --window-end <ISO-8601 UTC> [--out-dir <dir>] [--pair a:b ...] [--no-pairs]
 *
 * --dry-run sends no request to the gateway or llama-swap: it reads the llama-swap config, the
 * gateway env file, one host-memory sample and `systemctl show` of the protected units, and prints
 * the plan.
 *
 * ENV (all optional except M5_MAINTENANCE_KEY for a real run)
 *   M5_MAINTENANCE_KEY        owner/admin gateway key (never in argv)
 *   GATE_B_GATEWAY_URL        http://127.0.0.1:8080
 *   LLAMASWAP_URL             http://127.0.0.1:8091
 *   LLAMASWAP_CONFIG          /etc/gille-inference/llama-swap/config.yaml
 *   GATE_B_GATEWAY_ENV        /etc/gille-inference/gateway/gateway.env (budgets, GPU PCI address)
 *   GATE_B_BUDGETS            overrides the budgets from the env file (same syntax)
 *   GATE_B_LIVE_TREE          /home/magnus/home-server-eval (reads .deployed-commit)
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  GATE_B_LIMITS,
  GateBAbort,
  analyseGateB,
  buildGateBPlan,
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
/** Drain the gateway for at most this long when the window opens. */
export const DRAIN_TIMEOUT_S = 60;
/** End of TTL reserved for cleanup unload (5 min) and restoring the resident (8 min). */
export const CLEANUP_RESERVE_S = 900;
const RESTORE_TIMEOUT_MS = 8 * 60_000;
/** The window must close this long before the approved end. */
const CLOSE_MARGIN_S = 120;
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
  const left = Math.floor((windowEndMs - nowMs) / 1000) - DRAIN_TIMEOUT_S - CLOSE_MARGIN_S;
  const ttl = Math.min(left, GATE_B_LIMITS.maxWindowMs / 1000);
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

/** The one ready resident to restore after the run; more than one cannot be restored on a serial GPU. */
export function residentToRestore(opened: MaintenanceWindowOpeningEvidence): string | null {
  const ready = opened.runningModels.filter((m) => m.state === "ready");
  if (ready.length > 1) throw new GateBAbort(`cannot restore ambiguous residency (${ready.length} ready models); not starting`);
  return ready[0]?.model ?? null;
}

interface Inputs {
  plan: GateBPlan;
  configSha256: string;
  gpuPci: string;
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
    runnerRelease = (await run("git", ["rev-parse", "HEAD"])).stdout.trim();
  } catch { /* recorded as null */ }
  return {
    plan,
    configSha256: createHash("sha256").update(config).digest("hex"),
    gpuPci: envFileValue(envText, "HOMESERVER_GPU_SERVING_PCI_ADDRESS") ?? "0000:c5:00.0",
    protectedUnits: flags("--protected", args).length > 0 ? flags("--protected", args) : [...DEFAULT_PROTECTED_UNITS],
    liveRelease,
    runnerRelease,
  };
}

async function readSample(gpuPci: string): Promise<HostSample> {
  const optional = (p: string): Promise<string | null> => readFile(p, "utf8").catch(() => null);
  const [meminfo, psi, vmstat, gtt] = await Promise.all([
    readFile("/proc/meminfo", "utf8"),
    optional("/proc/pressure/memory"),
    optional("/proc/vmstat"),
    readPciDeviceGttUsed(gpuPci),
  ]);
  return parseHostSample(Date.now(), meminfo, psi, vmstat, gtt);
}

async function readProtected(units: string[]): Promise<ProtectedUnitState[]> {
  const out: ProtectedUnitState[] = [];
  for (const unit of units) {
    const { stdout } = await run("systemctl", ["show", unit, "-p", "LoadState,ActiveState,MainPID,NRestarts,MemoryMin,MemoryLow,MemoryHigh,MemoryMax"]);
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

function llamaSwapDeps(base: string): Pick<GateBDeps, "running" | "warm" | "unloadAll"> {
  const running = async (signal: AbortSignal): Promise<Array<{ model: string; state: string }>> => {
    const res = await fetch(`${base}/running`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
    if (!res.ok) throw new Error(`llama-swap /running: HTTP ${res.status}`);
    return parseRunning(await res.json());
  };
  return {
    running,
    async warm(model, signal) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "." }], max_tokens: 1, temperature: 0 }),
        signal,
      });
      await res.arrayBuffer().catch(() => undefined);
      return { ok: res.ok, status: res.status };
    },
    async unloadAll(signal) {
      const res = await fetch(`${base}/api/models/unload`, { method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`llama-swap unload: HTTP ${res.status}`);
      const deadline = Date.now() + 120_000;
      while ((await running(signal)).length > 0) {
        if (Date.now() >= deadline) throw new GateBAbort("models stayed resident 2 minutes after unload");
        await sleep(250, signal);
      }
    },
  };
}

async function restore(base: string, model: string | null, signal: AbortSignal): Promise<void> {
  if (model === null) return;
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "." }], max_tokens: 1, temperature: 0 }),
    signal,
  });
  await res.arrayBuffer().catch(() => undefined);
  if (!res.ok) throw new Error(`restoring the resident ${model} failed: HTTP ${res.status}`);
}

function log(message: string): void {
  console.error(`[gate-b ${new Date().toISOString()}] ${message}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const inputs = await readInputs(args);
  const protectedNow = await readProtected(inputs.protectedUnits);
  const sample = await readSample(inputs.gpuPci);
  const summary = {
    plan: { steps: inputs.plan.steps, loads: inputs.plan.loads, unbudgeted: inputs.plan.unbudgeted, roster: inputs.plan.roster },
    limits: GATE_B_LIMITS,
    configSha256: inputs.configSha256,
    liveRelease: inputs.liveRelease,
    runnerRelease: inputs.runnerRelease,
    gpuPci: inputs.gpuPci,
    protected: protectedNow,
    usableGiB: Math.round((sample.usableBytes / 1024 ** 3) * 100) / 100,
    oomKill: sample.oomKill,
  };
  if (args.includes("--dry-run")) {
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, ...summary }, null, 2));
    return;
  }

  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  const ttlSeconds = windowTtlSeconds(Date.now(), windowEnd);
  const apiKey = process.env["M5_MAINTENANCE_KEY"] ?? "";
  if (!apiKey.trim()) throw new Error("M5_MAINTENANCE_KEY is required");
  const gateway = (process.env["GATE_B_GATEWAY_URL"] ?? "http://127.0.0.1:8080").replace(/\/$/, "");
  const swap = (process.env["LLAMASWAP_URL"] ?? "http://127.0.0.1:8091").replace(/\/$/, "");
  const outDir = flag("--out-dir", args) ?? join(homedir(), "gate-b", new Date().toISOString().slice(0, 10));
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const samplesPath = join(outDir, "samples.jsonl");
  writeFileSync(join(outDir, "plan.json"), `${JSON.stringify({ ...summary, ttlSeconds, windowEnd: windowEndRaw }, null, 2)}\n`, { mode: 0o600 });

  const termination = new AbortController();
  const onSignal = (s: NodeJS.Signals): void => termination.abort(new Error(`interrupted by ${s}`));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);

  let outcome: GateBOutcome | null = null;
  let restoreError: string | null = null;
  let restored: string | null = null;
  try {
    const evidence = await runMaintenanceWindowCommand(
      { baseUrl: gateway, ttlSeconds, drainTimeoutSeconds: DRAIN_TIMEOUT_S, abortBeforeExpirySeconds: CLEANUP_RESERVE_S, command: ["gate-b-calibration"] },
      {
        fetch,
        apiKey,
        signal: termination.signal,
        runChild: async (_command, opened, windowSignal) => {
          restored = residentToRestore(opened);
          const deps: GateBDeps = {
            now: Date.now,
            sleep,
            readSample: () => readSample(inputs.gpuPci),
            readProtected: () => readProtected(inputs.protectedUnits),
            ...llamaSwapDeps(swap),
            writeSample: (s) => appendFileSync(samplesPath, `${JSON.stringify(s)}\n`, { mode: 0o600 }),
            log,
          };
          outcome = await runGateB(inputs.plan, deps, AbortSignal.any([windowSignal, termination.signal]));
          try {
            await restore(swap, restored, AbortSignal.timeout(RESTORE_TIMEOUT_MS));
          } catch (err) {
            restoreError = err instanceof Error ? err.message : "restore failed";
          }
          return outcome.aborted === null && restoreError === null ? 0 : 1;
        },
      },
    );
    writeFileSync(join(outDir, "window.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  } finally {
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(s, onSignal);
    const final = outcome as GateBOutcome | null;
    const calibration = final === null ? [] : analyseGateB(final.results);
    writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify({ ...summary, ttlSeconds, outcome: final, calibration, restored, restoreError }, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(join(outDir, "summary.md"), renderGateB(calibration, final?.aborted ?? "the window did not run"), { mode: 0o600 });
    log(`receipt written to ${outDir}`);
  }
  const final = outcome as GateBOutcome | null;
  if (final === null || final.aborted !== null || restoreError !== null) {
    throw new Error(`gate B did not complete: ${final?.aborted ?? restoreError ?? "no outcome"}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
