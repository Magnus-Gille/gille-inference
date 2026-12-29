#!/usr/bin/env tsx
/**
 * release-canary.ts — GPU canary for a new model release on the M5 (INFER-592; first use INFER-583).
 *
 * Started only by the operator tool (`npm run op -- canary run`), as a transient system unit with
 * the short-lived maintenance key in a systemd credential. It opens the repository-owned exclusive
 * maintenance window in-process (the release token never leaves memory), runs each arm of the
 * reviewed config (deploy/canary/current.json): a transient loopback llama-server, then
 * scripts/release-canary-suite.py and scripts/toolcall-agentic-gate.py against it, and stops the
 * server again. The window is released only once every server it started is proven stopped and
 * its port closed. It never sends a request to llama-swap other than GET /running, and never
 * changes the roster, the gateway configuration or any key except revoking its own.
 *
 * Stop rules (checked every 2 s, as in the INFER-583 envelope): usable host memory ≥ 8 GiB,
 * oom_kill unchanged, protected units unchanged (state, main PID, restarts), ≥ 30 GB free disk.
 * A stop kills the arm's processes, stops the server and still releases the window.
 *
 * USAGE
 *   npx tsx scripts/release-canary.ts --dry-run [--check-key] [--config deploy/canary/current.json]
 *   npx tsx scripts/release-canary.ts --window-end <ISO-8601 UTC> --out-root <dir> [--config …]
 *
 * --dry-run sends no backend request: it validates the config, hashes the GGUF, checks the runtime
 * binary, the two test scripts, that the port is free, disk, memory and the protected units.
 * --check-key adds exactly one gateway request, GET /admin/maintenance/window.
 *
 * ENV
 *   CREDENTIALS_DIRECTORY   systemd LoadCredential= directory holding `maintenance-key`
 *   M5_MAINTENANCE_KEY      fallback when no credential is present (never in argv)
 *   CANARY_GATEWAY_ENV      sanitized snapshot with HOMESERVER_HOST/PORT and the GPU PCI address
 *   CANARY_KEY_ALIAS        op-canary-* alias of the short-lived key; revoked by the runner itself
 *                           after a verified, released run
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statfsSync, writeFileSync, appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import { release as kernelRelease } from "node:os";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  GateBAbort,
  envFileValue,
  errorText,
  gatewayOriginFromEnv,
  parseHostSample,
  parseRunning,
  type HostSample,
  type ProtectedUnitState,
} from "../src/homeserver/gate-b-calibration.js";
import { readPciDeviceGttUsed } from "../src/homeserver/host-memory-admission.js";
import { GUFO_PROBLEM_PREFIX, gufoArgv, snapshotGufo, verifyGufo } from "../src/homeserver/gufo-canary.js";
import {
  LOOM_PROBLEM_PREFIX,
  detectLoomResidencyIssue,
  loomArgv,
  loomDeployment,
  loomLoadFailure,
  loomStatusLine,
  loomTreeOf,
  loomWeightsProblem,
  parseLoomManifest,
  recordLoomStatusSnapshot,
  snapshotLoomTree,
  socketGet,
  socketPathProblem,
  startLoomRelay,
  stopLoomRelay,
  verifyLoomTree,
  type LoomConfig,
  type LoomManifest,
} from "../src/homeserver/loom-canary.js";
import { runMaintenanceWindowCommand } from "../src/homeserver/maintenance-window-client.js";
import { versionMatchesCommit } from "../src/homeserver/roster-change.js";
import { runtimeVersionProvesCommit } from "../src/homeserver/strix-speculation-experiment.js";
import {
  CANARY_LIMITS,
  buildCanaryArmProvenance,
  canaryOrigin,
  canaryVerdict,
  floorViolation,
  hostAnomaly,
  isEvidenceOnly,
  parseCanaryConfig,
  parseProcStatusRssBytes,
  parseVmstatSwapPages,
  readBenchmarkReport,
  readSuiteResults,
  renderCanarySummary,
  fenceTooShortProblem,
  lateStartProblem,
  residencyProblems,
  startFloorViolation,
  serverArgv,
  suiteArgv,
  toolcallRunArgv,
  gatewayStripsToolChoiceNone,
  startToolChoiceNoneCheck,
  pinnedInputsProblems,
  residentDriftProblem,
  gatewayRevisionProblem,
  GATEWAY_DEPLOYED_COMMIT_PATH,
  toolcallSummarizeArgv,
  toolcallVerdict,
  usesDraftModel,
  type ArmResult,
  type CanaryArm,
  type CanaryConfig,
  type GuardBaseline,
} from "../src/homeserver/release-canary.js";
import { validateServerFixtures } from "../src/homeserver/strix-server-benchmark.js";
import { assertKeyShape, checkKey, keyCheckProblems, readMaintenanceKey, windowChecker, type KeyCheck } from "./gate-b-calibration.js";

const run = promisify(execFile);

export const DEFAULT_CONFIG = "deploy/canary/current.json";
export const LLAMASWAP_ORIGIN = "http://127.0.0.1:8091";
export const PYTHON = "/usr/bin/python3";
/** Required: must be loaded and active. Watched: unchanged if loaded (claude-rc per the envelope). */
export const REQUIRED_UNITS = ["home-gateway.service", "llama-swap.service", "cloudflared.service"] as const;
export const WATCHED_UNITS = ["claude-rc.service"] as const;
export const SELF_REVOKE_ALIAS = /^op-canary-[a-z0-9-]{1,40}-k[0-9]{1,4}$/;

export const DRAIN_TIMEOUT_S = 60;
/** Reserved at the end of the window: stop the server, read residency, close (envelope: 15 min). */
export const CLEANUP_RESERVE_S = 900;
const END_MARGIN_S = 120;
const MIN_WORK_S = 20 * 60;
const SAMPLE_MS = 2_000;
const HEALTH_TIMEOUT_MS = 10 * 60_000;
const LOOM_STATUS_INTERVAL_MS = 5_000;
const SERVER_STOP_GRACE_MS = 30_000;

function log(message: string): void {
  console.error(`[canary ${new Date().toISOString()}] ${message}`);
}

function flag(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Seconds of TTL the window may hold: until the approved end, never more than the config's window. */
export function windowTtlSeconds(nowMs: number, windowEndMs: number, windowSeconds: number): number {
  const left = Math.floor((windowEndMs - nowMs) / 1000) - DRAIN_TIMEOUT_S - END_MARGIN_S;
  const ttl = Math.min(left, windowSeconds - DRAIN_TIMEOUT_S - END_MARGIN_S);
  if (!Number.isFinite(ttl) || ttl - CLEANUP_RESERVE_S < MIN_WORK_S) {
    throw new GateBAbort("less than 20 minutes of the approved canary window remain; not starting");
  }
  return ttl;
}

/** Fetch that never follows a redirect and only reaches the gateway, llama-swap and the canary port. */
export function boundFetch(origins: string[]): typeof fetch {
  const allowed = new Set(origins);
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!allowed.has(url.origin)) return Promise.reject(new Error("refusing a request outside the approved origins"));
    return fetch(url, { ...init, redirect: "error" });
  };
}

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

/** True when nothing accepts a TCP connection on 127.0.0.1:<port>. */
export function portClosed(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(2_000);
    socket.once("connect", () => { socket.destroy(); done(false); });
    socket.once("timeout", () => { socket.destroy(); done(false); });
    socket.once("error", (err: NodeJS.ErrnoException) => done(err.code === "ECONNREFUSED"));
  });
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Prefix of every draft-file problem; the arm loop turns one into a stop of the whole run. */
export const DRAFT_PROBLEM_PREFIX = "the draft GGUF ";
export const MMPROJ_PROBLEM_PREFIX = "the mmproj ";
export const MODEL_PROBLEM_PREFIX = "the model GGUF ";
export const RUNTIME_PROBLEM_PREFIX = "the runtime binary ";
export const GATEWAY_DRIFT_PREFIX = "gateway revision changed: ";

/**
 * Why a pinned file may not be used, or null: it must be a regular file (not a symlink) whose
 * sha256 matches. The leaf is opened once with O_NOFOLLOW and both the type check (fstat) and the
 * hash use that descriptor, so they see the same inode. llama-server still reopens the path by
 * name afterwards; that residual gap needs write access to the owner's model directory and is
 * documented in the runbook. Used for the draft in preflight and right before every arm that
 * loads it.
 */
export async function pinnedFileProblem(path: string, sha256: string, what: string): Promise<string | null> {
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO swapped in must not block the event loop (sampler, SIGTERM, window).
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ELOOP" ? `the ${what} is not a regular file` : `the ${what} cannot be read`;
  }
  try {
    if (!fstatSync(fd).isFile()) return `the ${what} is not a regular file`;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream("", { fd, autoClose: false, start: 0 })) hash.update(chunk as Buffer);
    return hash.digest("hex") === sha256 ? null : `the ${what} sha256 does not match the config`;
  } catch {
    return `the ${what} cannot be read`;
  } finally {
    closeSync(fd);
  }
}

function diskFreeBytes(path: string): number | null {
  try {
    const s = statfsSync(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** Environment for every child: no key, no credentials directory, no proxies. */
function childEnv(): NodeJS.ProcessEnv {
  return { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env["HOME"] ?? "/home/magnus", LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1" };
}

async function readUnits(): Promise<ProtectedUnitState[]> {
  const out: ProtectedUnitState[] = [];
  for (const unit of [...REQUIRED_UNITS, ...WATCHED_UNITS]) {
    const { stdout } = await run("systemctl", ["show", unit, "--no-pager", "-p", "LoadState,ActiveState,MainPID,NRestarts"], { timeout: 10_000, env: childEnv() });
    const v = (k: string): string => envFileValue(stdout, k) ?? "";
    if (v("LoadState") !== "loaded") {
      if ((REQUIRED_UNITS as readonly string[]).includes(unit)) throw new Error(`protected unit ${unit} is not loaded`);
      continue;
    }
    out.push({ unit, activeState: v("ActiveState"), mainPid: v("MainPID"), restarts: v("NRestarts"), memoryLimits: "" });
  }
  return out;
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

export interface Inputs {
  config: CanaryConfig;
  configSha256: string;
  gatewayOrigin: string;
  gpuPci: string | null;
  runnerRelease: string | null;
  repo: string;
  /** Set once per run from the serving gateway's GET /admin/maintenance/window (INFER-608); null = unknown. */
  gatewayToolChoiceNone: boolean | null;
  /** SHA-256 of config.runtimeBin when any arm uses `benchmark` (INFER-645). */
  runtimeBinarySha256?: string | null;
  /** SHA-256 over the full runtime `bin/` directory (files + symlink targets) (INFER-645). */
  runtimeBundleSha256?: string | null;
}

export function benchmarkArgv(
  nodePath: string,
  repo: string,
  config: CanaryConfig,
  arm: CanaryArm,
  provenancePath: string,
  outPrefix: string,
): string[] {
  const b = arm.benchmark;
  if (b === undefined) throw new Error(`arm ${arm.label} has no benchmark config`);
  const metrics = arm.serverArgs.includes("--metrics") ? `${canaryOrigin(config)}/metrics` : "none";
  return [
    nodePath, "--import", "tsx", `${repo}/scripts/strix-server-benchmark.ts`,
    "--base-url", `${canaryOrigin(config)}/v1`,
    "--metrics-url", metrics,
    "--model", config.model,
    "--fixtures", `${repo}/${b.fixtures}`,
    "--provenance", provenancePath,
    "--out", outPrefix,
    "--concurrency", b.concurrency.join(","),
    "--repetitions", String(b.repetitions),
    ...(b.maxTokens === undefined ? [] : ["--max-tokens", String(b.maxTokens)]),
    ...(b.timeoutMs === undefined ? [] : ["--timeout-ms", String(b.timeoutMs)]),
    ...(b.cachePrompt === undefined ? [] : ["--cache-prompt", String(b.cachePrompt)]),
  ];
}

function readRegularUtf8NoFollow(path: string, maxBytes: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("not a regular file");
    if (st.size > maxBytes) throw new Error(`exceeds ${maxBytes} byte limit`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function sha256RegularNoFollow(path: string): Promise<string> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream("", { fd, autoClose: false, start: 0 })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

type BundleEntrySnap = string; // canonical stat/symlink fingerprint

function snapshotRuntimeBundleSync(runtimeBin: string): string | null {
  try {
    const binDir = dirname(runtimeBin);
    const realBinDir = realpathSync(binDir);
    const entries = readdirSync(binDir).sort();
    const lines: string[] = [];
    for (const name of entries) {
      const full = join(binDir, name);
      const st = lstatSync(full, { bigint: true });
      if (st.isFile()) {
        lines.push(`file:${name}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
      } else if (st.isSymbolicLink()) {
        const target = realpathSync(full);
        if (dirname(target) !== realBinDir || !lstatSync(target).isFile()) return null;
        const resolvedName = target.slice(realBinDir.length + 1);
        lines.push(`link:${name}:${readlinkSync(full)}->${resolvedName}`);
      } else {
        return null;
      }
    }
    return JSON.stringify(lines);
  } catch {
    return null;
  }
}

/**
 * Deterministic SHA-256 over the runtime `bin/` bundle: hashes every regular file (no-follow)
 * and verifies every symlink resolves to a regular file inside the same `bin/` directory.
 */
export async function hashRuntimeBundleNoFollow(runtimeBin: string): Promise<{ bundleSha256: string; snapshot: BundleEntrySnap }> {
  const before = snapshotRuntimeBundleSync(runtimeBin);
  if (before === null) throw new Error("runtime bundle unreadable, escapes bin/, or contains non-file entries");
  const binDir = dirname(runtimeBin);
  const realBinDir = realpathSync(binDir);
  const entries = readdirSync(binDir).sort();
  const records: string[] = [];
  for (const name of entries) {
    const full = join(binDir, name);
    const st = lstatSync(full, { bigint: true });
    if (st.isFile()) {
      const digest = await sha256RegularNoFollow(full);
      records.push(`file:${name}:${digest}`);
    } else if (st.isSymbolicLink()) {
      const target = realpathSync(full);
      if (dirname(target) !== realBinDir || !lstatSync(target).isFile()) {
        throw new Error(`runtime bundle symlink escapes bin/: ${name}`);
      }
      const resolvedName = target.slice(realBinDir.length + 1);
      records.push(`link:${name}:${readlinkSync(full)}->${resolvedName}`);
    } else {
      throw new Error(`unexpected runtime bundle entry: ${name}`);
    }
  }
  const after = snapshotRuntimeBundleSync(runtimeBin);
  if (after !== before) throw new Error("runtime bundle changed during hashing");
  return {
    bundleSha256: createHash("sha256").update(JSON.stringify(records)).digest("hex"),
    snapshot: after,
  };
}

/** A tree's pinned Loom manifest from the runner's own release, checked against the config's sha256. */
function readLoomManifest(config: CanaryConfig, tree: LoomConfig, repo: string): LoomManifest {
  const manifest = parseLoomManifest(readRegularUtf8NoFollow(join(repo, tree.manifest), 256 * 1024), tree.manifestSha256);
  // Both engines load the same target weights unless the config names Loom's own (targetSha256).
  const target = tree.targetSha256 ?? config.ggufSha256;
  if (!manifest.files.some((f) => f.sha256 === target)) throw new Error("the Loom manifest does not pin the target weights");
  return manifest;
}

function readInputs(args: string[]): Inputs {
  const repo = process.cwd();
  const configPath = resolve(repo, flag("--config", args) ?? DEFAULT_CONFIG);
  const text = readFileSync(configPath, "utf8");
  const envPath = process.env["CANARY_GATEWAY_ENV"] ?? "/etc/gille-inference/gateway/gateway.env";
  const envText = readFileSync(envPath, "utf8");
  return {
    config: parseCanaryConfig(text),
    configSha256: createHash("sha256").update(text).digest("hex"),
    gatewayOrigin: gatewayOriginFromEnv(envText),
    gpuPci: envFileValue(envText, "HOMESERVER_GPU_SERVING_PCI_ADDRESS") ?? null,
    runnerRelease: null,
    repo,
    gatewayToolChoiceNone: false,
  };
}

/** Read-only checks shared by the dry run and the start of a real run. */
async function staticProblems(
  inputs: Inputs,
  outRoot: string,
  opts: { requireApprovedRuntime?: boolean; approvedRuntimeBundleSha256?: string } = {},
): Promise<{ problems: string[]; facts: Record<string, unknown>; sample: HostSample; units: ProtectedUnitState[] }> {
  const { config, repo } = inputs;
  const problems: string[] = [];
  let ggufOk = false;
  try {
    ggufOk = (await sha256File(config.gguf)) === config.ggufSha256;
    if (!ggufOk) problems.push("the GGUF sha256 does not match the config");
  } catch {
    problems.push("the GGUF cannot be read");
  }
  let draftOk: boolean | null = null;
  if (config.draftGguf !== null && config.draftGgufSha256 !== null) {
    const problem = await pinnedFileProblem(config.draftGguf, config.draftGgufSha256, "draft GGUF");
    draftOk = problem === null;
    if (problem !== null) problems.push(problem);
  }
  let mmprojOk: boolean | null = null;
  if (config.mmproj !== null && config.mmprojSha256 !== null) {
    const problem = await pinnedFileProblem(config.mmproj, config.mmprojSha256, "mmproj");
    mmprojOk = problem === null;
    if (problem !== null) problems.push(problem);
  }
  try {
    accessSync(config.runtimeBin, constants.X_OK);
  } catch {
    problems.push("the runtime binary is missing or not executable");
  }
  let loomOk: boolean | null = null;
  for (const tree of [config.loom, config.loomBaseline]) {
    if (tree === null) continue;
    let problem: string | null;
    try {
      problem = (await verifyLoomTree(tree.root, readLoomManifest(config, tree, repo))).problem;
    } catch (err) {
      problem = `${LOOM_PROBLEM_PREFIX}manifest cannot be used: ${errorText(err)}`;
    }
    loomOk = (loomOk ?? true) && problem === null;
    if (problem !== null) problems.push(problem);
  }
  if (loomOk === true && config.loom !== null && config.loomBaseline !== null) {
    const problem = loomWeightsProblem(readLoomManifest(config, config.loom, repo), readLoomManifest(config, config.loomBaseline, repo));
    if (problem !== null) { loomOk = false; problems.push(problem); }
  }
  let gufoOk: boolean | null = null;
  if (config.gufo !== null) {
    const { problem } = await verifyGufo(config.gufo);
    gufoOk = problem === null;
    if (problem !== null) problems.push(problem);
  }
  const hasBenchmark = config.arms.some((a) => a.benchmark !== undefined);
  let runtimeBinarySha256: string | null = null;
  let runtimeBundleSha256: string | null = null;
  if (hasBenchmark) {
    const benchScript = join(repo, "scripts/strix-server-benchmark.ts");
    if (!existsSync(benchScript)) problems.push(`${benchScript} is missing`);
    try {
      runtimeBinarySha256 = await sha256RegularNoFollow(config.runtimeBin);
    } catch {
      problems.push("the runtime binary sha256 cannot be read as a regular file");
    }
    let bundleSnap: string | null = null;
    try {
      const hashed = await hashRuntimeBundleNoFollow(config.runtimeBin);
      runtimeBundleSha256 = hashed.bundleSha256;
      bundleSnap = hashed.snapshot;
    } catch (err) {
      problems.push(`the runtime bundle cannot be hashed: ${errorText(err)}`);
    }
    const approvalOk = opts.requireApprovedRuntime !== true
      ? true
      : (typeof opts.approvedRuntimeBundleSha256 === "string"
        && /^[0-9a-f]{64}$/.test(opts.approvedRuntimeBundleSha256)
        && runtimeBundleSha256 === opts.approvedRuntimeBundleSha256);
    if (runtimeBundleSha256 !== null) {
      try {
        const entries = readdirSync(dirname(config.runtimeBin));
        const hasVulkan = entries.some((n) => n === "libggml-vulkan.so" || n.startsWith("libggml-vulkan.so."));
        const hasHip = entries.some((n) => /^libggml-(?:hip|rocm)\.so(?:\.|$)/.test(n));
        if (!hasVulkan || hasHip) {
          problems.push("the runtime bundle is not a Vulkan-only build (expected libggml-vulkan.so without HIP/ROCm)");
        }
      } catch (err) {
        problems.push(`the runtime bundle backend cannot be inspected: ${errorText(err)}`);
      }
    }
    const snapOk = bundleSnap !== null && (() => {
      try {
        return snapshotRuntimeBundleSync(config.runtimeBin) === bundleSnap;
      } catch {
        return false;
      }
    })();
    if (opts.requireApprovedRuntime === true && !approvalOk) {
      problems.push("the runtime bundle does not match CANARY_APPROVED_RUNTIME_SHA256");
    } else if (runtimeBundleSha256 !== null && !snapOk) {
      problems.push("the runtime bundle changed during preflight");
    }
    const checkedFixtures = new Set<string>();
    for (const arm of config.arms) {
      if (arm.benchmark === undefined) continue;
      if (runtimeBinarySha256 !== null) {
        try {
          buildCanaryArmProvenance({ config, arm, runtimeBinarySha256, runtimeBundleSha256, kernel: kernelRelease() });
        } catch (err) {
          problems.push(`arm ${arm.label} provenance: ${errorText(err)}`);
        }
      }
      if (checkedFixtures.has(arm.benchmark.fixtures)) continue;
      checkedFixtures.add(arm.benchmark.fixtures);
      try {
        const text = readRegularUtf8NoFollow(join(repo, arm.benchmark.fixtures), 2 * 1024 * 1024);
        validateServerFixtures(JSON.parse(text) as unknown);
      } catch (err) {
        problems.push(`benchmark fixtures ${arm.benchmark.fixtures}: ${errorText(err)}`);
      }
    }
  }
  inputs.runtimeBinarySha256 = runtimeBinarySha256;
  inputs.runtimeBundleSha256 = runtimeBundleSha256;
  for (const p of [PYTHON, join(repo, "scripts/release-canary-suite.py"), join(repo, "scripts/toolcall-agentic-gate.py")]) {
    if (!existsSync(p)) problems.push(`${p} is missing`);
  }
  if (!(await portClosed(config.port))) problems.push(`port ${config.port} is already in use`);
  try {
    windowTtlSeconds(0, config.windowSeconds * 1000, config.windowSeconds);
  } catch {
    problems.push("the config window is too short for drain, work and cleanup");
  }
  const units = await readUnits();
  for (const u of units) if ((REQUIRED_UNITS as readonly string[]).includes(u.unit) && u.activeState !== "active") problems.push(`${u.unit} is ${u.activeState}`);
  const sample = await readSample(inputs.gpuPci);
  if (sample.oomKill === null) problems.push("oom_kill unreadable");
  if (sample.usableBytes < CANARY_LIMITS.minUsableBytes) problems.push("usable memory below 8 GiB");
  const startFloor = startFloorViolation(config, sample.usableBytes);
  if (startFloor !== null) problems.push(startFloor);
  const disk = diskFreeBytes(outRoot);
  if (disk === null || disk < CANARY_LIMITS.minDiskFreeBytes) problems.push("less than 30 GB free disk");
  let runnerRelease: string | null = null;
  const staged = stagedRelease(inputs.repo);
  if (staged !== undefined) {
    runnerRelease = staged; // INFER-656: op's read-only copy of one commit (no .git)
  } else {
    try {
      runnerRelease = (await run("git", ["rev-parse", "HEAD"], { env: childEnv(), timeout: 10_000 })).stdout.trim();
    } catch { /* recorded as null */ }
  }
  inputs.runnerRelease = runnerRelease;
  return {
    problems,
    sample,
    units,
    facts: {
      ticket: config.ticket,
      model: config.model,
      port: config.port,
      arms: config.arms.map((a) => a.label),
      configSha256: inputs.configSha256,
      ggufSha256Ok: ggufOk,
      draftGgufSha256Ok: draftOk,
      mmprojSha256Ok: mmprojOk,
      loomTreeOk: loomOk,
      gufoReleaseOk: gufoOk,
      runtimeBinarySha256Ok: hasBenchmark ? runtimeBinarySha256 !== null : null,
      runtimeBinarySha256,
      runtimeBundleSha256,
      gatewayOrigin: inputs.gatewayOrigin,
      gpuPci: inputs.gpuPci,
      runnerRelease,
      protected: units.map((u) => ({ unit: u.unit, activeState: u.activeState })),
      usableGiB: Math.round((sample.usableBytes / 1024 ** 3) * 100) / 100,
      oomKill: sample.oomKill,
      diskFreeGB: disk === null ? null : Math.round(disk / 1000 ** 3),
      uid: process.getuid?.() ?? null,
    },
  };
}

// ─── Processes ───────────────────────────────────────────────────────────────────────────

interface Proc {
  child: ChildProcess;
  exited: Promise<number>;
  done: boolean;
}

function start(argv: string[], logPath: string, extraEnv: Record<string, string> = {}): Proc {
  const fd = openSync(logPath, "a", 0o600);
  const child = spawn(argv[0]!, argv.slice(1), { cwd: process.cwd(), env: { ...childEnv(), ...extraEnv }, stdio: ["ignore", fd, fd], detached: true });
  closeSync(fd);
  const proc: Proc = { child, done: false, exited: Promise.resolve(0) };
  proc.exited = new Promise((done) => {
    child.once("exit", (code, signal) => { proc.done = true; done(code ?? (signal === null ? 1 : 128)); });
    child.once("error", () => { proc.done = true; done(127); });
  });
  return proc;
}

function killGroup(proc: Proc, signal: NodeJS.Signals): void {
  if (proc.done || proc.child.pid === undefined) return;
  try {
    process.kill(-proc.child.pid, signal);
  } catch { /* already gone */ }
}

/** Resolves when the process exited, or after `ms` (then `proc.done` stays false). */
function exitedWithin(proc: Proc, ms: number): Promise<void> {
  return Promise.race([proc.exited.then(() => undefined), new Promise<void>((r) => setTimeout(r, ms).unref())]);
}

/**
 * SIGTERM the process group, SIGKILL after the grace. Bounded: a process that is not reaped within
 * 10 s of SIGKILL (D state) is left with `done` false, so the caller keeps the window fenced and
 * still writes its receipt.
 */
async function stopProc(proc: Proc, graceMs: number): Promise<void> {
  if (proc.done) return;
  killGroup(proc, "SIGTERM");
  await exitedWithin(proc, graceMs);
  if (!proc.done) {
    killGroup(proc, "SIGKILL");
    await exitedWithin(proc, 10_000);
  }
}

/** Run a child to completion; abort kills its group. */
/** The commit of op's staged copy (INFER-656), or undefined when running from a git checkout. */
function stagedRelease(repo: string): string | undefined {
  if (existsSync(join(repo, ".git"))) return undefined;
  try {
    const text = readFileSync(join(repo, ".op-release"), "utf8").trim();
    return /^[0-9a-f]{40}$/.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function runToEnd(argv: string[], logPath: string, signal: AbortSignal): Promise<number> {
  // An already-aborted signal never fires "abort" again: never spawn after a stop.
  if (signal.aborted) return 130;
  const proc = start(argv, logPath);
  let onAbort = (): void => undefined;
  // After an abort the wait is bounded by stopProc: a child that is never reaped (D state) cannot
  // keep the arm from stopping its server and writing the receipt.
  const stopped = new Promise<number>((done) => {
    onAbort = (): void => { void stopProc(proc, 10_000).then(() => done(130)); };
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([proc.exited, stopped]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function capture(argv: string[], signal: AbortSignal): Promise<{ code: number; stdout: string }> {
  return new Promise((done) => {
    execFile(argv[0]!, argv.slice(1), { cwd: process.cwd(), env: childEnv(), timeout: 120_000, signal, maxBuffer: 1 << 20 }, (err, stdout) => {
      done({ code: err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1, stdout: String(stdout) });
    });
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveSleep, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolveSleep(); }, ms);
    const onAbort = (): void => { clearTimeout(t); reject(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitHealthy(
  origin: string,
  server: Proc,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  loadFailed?: () => Promise<boolean>,
  path = "/health",
): Promise<boolean> {
  const until = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < until && !server.done) {
    if (loadFailed !== undefined && await loadFailed()) return false;
    try {
      const res = await fetchImpl(`${origin}${path}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
      await res.arrayBuffer().catch(() => undefined);
      if (res.status === 200) return !signal.aborted;
    } catch {
      if (signal.aborted) return false;
    }
    await sleep(2_000, signal).catch(() => undefined);
    if (signal.aborted) return false;
  }
  return false;
}

// ─── One arm ─────────────────────────────────────────────────────────────────────────────

export interface Tracker {
  peakGtt: number | null;
  minUsable: number | null;
  serverPid?: number | null;
  peakServerRss?: number | null;
}

function readProcStatusRssBytes(pid: number | null | undefined): number | null {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    return parseProcStatusRssBytes(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return null;
  }
}

function readVmstatSwap(): { pswpin: number; pswpout: number } | null {
  try {
    return parseVmstatSwapPages(readFileSync("/proc/vmstat", "utf8"));
  } catch {
    return null;
  }
}

export async function runArm(
  inputs: Inputs,
  arm: CanaryArm,
  outDir: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  tracker: Tracker,
  servers: Set<Proc>,
  checkApprovedGateway?: () => string | null,
  recheckWindow?: () => Promise<string | null>,
  checkStartFloor?: () => { reason: string; fatal: boolean } | null,
  checkTimeLeft?: () => string | null,
  gufoPathProblem?: (path: string) => string | null,
): Promise<ArmResult> {
  const { config, repo } = inputs;
  const dir = join(outDir, arm.label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const result: ArmResult = {
    label: arm.label, required: arm.required, skipped: null, serverReady: false, loadSeconds: null,
    suiteExit: null, suiteRequired: arm.suiteArgs.length > 0 || arm.benchmark === undefined,
    suitePassed: null, suiteTotal: null, failedChecks: [],
    toolcallVerdict: null, toolcallRequired: arm.toolcallTrials > 0,
    benchmarkExit: null, benchmarkRequired: arm.benchmark !== undefined,
    benchmarkSummary: null, benchmarkOraclesPassed: null,
    peakGttBytes: null, peakServerRssBytes: null, swapInPagesDelta: null, swapOutPagesDelta: null,
    minUsableBytes: null, serverStopped: false, error: null,
  };
  tracker.peakGtt = null;
  tracker.minUsable = null;
  tracker.serverPid = null;
  tracker.peakServerRss = null;
  if (signal.aborted) {
    result.error = "stopped";
    result.serverStopped = true;
    return result;
  }
  let draftSnap: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint } | null = null;
  let modelSnap: typeof draftSnap = null;
  let mmprojSnap: typeof draftSnap = null;
  const readFileSnap = (path: string): typeof draftSnap => {
    try {
      const st = lstatSync(path, { bigint: true });
      return st.isFile() ? { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs } : null;
    } catch {
      return null;
    }
  };
  const sameFileSnap = (a: typeof draftSnap, b: typeof draftSnap): boolean =>
    a !== null && b !== null && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
  if (config.draftGguf !== null && config.draftGgufSha256 !== null && usesDraftModel(arm.serverArgs)) {
    const before = readFileSnap(config.draftGguf);
    const problem = await pinnedFileProblem(config.draftGguf, config.draftGgufSha256, "draft GGUF");
    if (problem !== null) {
      result.error = problem;
      result.serverStopped = true;
      return result;
    }
    draftSnap = readFileSnap(config.draftGguf);
    if (!sameFileSnap(before, draftSnap)) {
      result.error = `${DRAFT_PROBLEM_PREFIX}changed during verification`;
      result.serverStopped = true;
      return result;
    }
    // Hashing takes seconds: a stop rule that fired meanwhile must still prevent the launch.
    if (signal.aborted) {
      result.error = "stopped";
      result.serverStopped = true;
      return result;
    }
  }
  let loomSnap: string | null = null;
  let loomManifest: LoomManifest | null = null;
  const loomSocket = join(dir, "loom.sock");
  const loomTree = loomTreeOf(config, arm);
  if (loomTree !== null) {
    let problem: string | null;
    try {
      loomManifest = readLoomManifest(config, loomTree, repo);
      const verified = await verifyLoomTree(loomTree.root, loomManifest);
      loomSnap = verified.snapshot;
      problem = verified.problem ?? socketPathProblem(loomSocket);
    } catch (err) {
      problem = `${LOOM_PROBLEM_PREFIX}manifest cannot be used: ${errorText(err)}`;
    }
    if (problem !== null || signal.aborted) {
      result.error = problem ?? "stopped";
      result.serverStopped = true;
      return result;
    }
  }
  let gufoSnap: string | null = null;
  if (arm.gufo !== undefined && config.gufo !== null) {
    const verified = await verifyGufo(config.gufo, gufoPathProblem);
    gufoSnap = verified.snapshot;
    if (verified.problem !== null || signal.aborted) {
      result.error = verified.problem ?? "stopped";
      result.serverStopped = true;
      return result;
    }
  }
  if (config.mmproj !== null && config.mmprojSha256 !== null && arm.loom === undefined && arm.gufo === undefined) {
    const before = readFileSnap(config.mmproj);
    const problem = await pinnedFileProblem(config.mmproj, config.mmprojSha256, "mmproj");
    if (problem !== null) {
      result.error = problem;
      result.serverStopped = true;
      return result;
    }
    mmprojSnap = readFileSnap(config.mmproj);
    if (!sameFileSnap(before, mmprojSnap)) {
      result.error = `${MMPROJ_PROBLEM_PREFIX}changed during verification`;
      result.serverStopped = true;
      return result;
    }
    if (signal.aborted) {
      result.error = "stopped";
      result.serverStopped = true;
      return result;
    }
  }
  let runtimeBundleSnap: string | null = null;
  if (config.arms.some((a) => a.benchmark !== undefined)) {
    const expectedBinSha = inputs.runtimeBinarySha256 ?? null;
    const expectedBundleSha = inputs.runtimeBundleSha256 ?? null;
    if (expectedBinSha === null || !/^[0-9a-f]{64}$/.test(expectedBinSha)) {
      result.error = `${RUNTIME_PROBLEM_PREFIX}sha256 missing for benchmark arm`;
      result.serverStopped = true;
      return result;
    }
    if (expectedBundleSha === null || !/^[0-9a-f]{64}$/.test(expectedBundleSha)) {
      result.error = `${RUNTIME_PROBLEM_PREFIX}bundle sha256 missing for benchmark arm`;
      result.serverStopped = true;
      return result;
    }
    let actualBinSha: string;
    try {
      actualBinSha = await sha256RegularNoFollow(config.runtimeBin);
    } catch {
      result.error = `${RUNTIME_PROBLEM_PREFIX}cannot be read as a regular file`;
      result.serverStopped = true;
      return result;
    }
    if (actualBinSha !== expectedBinSha) {
      result.error = `${RUNTIME_PROBLEM_PREFIX}sha256 changed since preflight`;
      result.serverStopped = true;
      return result;
    }
    let bundle: { bundleSha256: string; snapshot: string };
    try {
      bundle = await hashRuntimeBundleNoFollow(config.runtimeBin);
    } catch {
      result.error = `${RUNTIME_PROBLEM_PREFIX}bundle changed or unreadable`;
      result.serverStopped = true;
      return result;
    }
    if (bundle.bundleSha256 !== expectedBundleSha) {
      result.error = `${RUNTIME_PROBLEM_PREFIX}bundle sha256 changed since preflight`;
      result.serverStopped = true;
      return result;
    }
    runtimeBundleSnap = bundle.snapshot;
    if (signal.aborted) {
      result.error = "stopped";
      result.serverStopped = true;
      return result;
    }
    const modelBefore = readFileSnap(config.gguf);
    const modelProblem = await pinnedFileProblem(config.gguf, config.ggufSha256, "model GGUF");
    if (modelProblem !== null) {
      result.error = modelProblem;
      result.serverStopped = true;
      return result;
    }
    modelSnap = readFileSnap(config.gguf);
    if (!sameFileSnap(modelBefore, modelSnap)) {
      result.error = `${MODEL_PROBLEM_PREFIX}changed during verification`;
      result.serverStopped = true;
      return result;
    }
    if (signal.aborted) {
      result.error = "stopped";
      result.serverStopped = true;
      return result;
    }
  }
  // INFER-657: revalidate the exclusive window before every arm launch (draft or non-draft):
  // a same-SHA redeploy can restart the gateway (dropping the window) and restore
  // .deployed-commit while readUsableBytes() or draft hashing is pending.
  if (recheckWindow !== undefined) {
    const windowProblem = await recheckWindow();
    if (windowProblem !== null) {
      result.error = windowProblem;
      result.serverStopped = true;
      return result;
    }
    if (signal.aborted) {
      result.error = "stopped";
      result.serverStopped = true;
      return result;
    }
  }
  // Re-check draft, model GGUF, and runtime binary metadata synchronously after the awaited window request (zero awaits before spawn).
  if (draftSnap !== null && config.draftGguf !== null && !sameFileSnap(draftSnap, readFileSnap(config.draftGguf))) {
    result.error = `${DRAFT_PROBLEM_PREFIX}changed while revalidating the maintenance window`;
    result.serverStopped = true;
    return result;
  }
  if (mmprojSnap !== null && config.mmproj !== null && !sameFileSnap(mmprojSnap, readFileSnap(config.mmproj))) {
    result.error = `${MMPROJ_PROBLEM_PREFIX}changed while revalidating the maintenance window`;
    result.serverStopped = true;
    return result;
  }
  if (modelSnap !== null && !sameFileSnap(modelSnap, readFileSnap(config.gguf))) {
    result.error = `${MODEL_PROBLEM_PREFIX}changed while revalidating the maintenance window`;
    result.serverStopped = true;
    return result;
  }
  if (loomTree !== null && snapshotLoomTree(loomTree.root) !== loomSnap) {
    result.error = `${LOOM_PROBLEM_PREFIX}changed while revalidating the maintenance window`;
    result.serverStopped = true;
    return result;
  }
  if (arm.gufo !== undefined && config.gufo !== null && snapshotGufo(config.gufo) !== gufoSnap) {
    result.error = `${GUFO_PROBLEM_PREFIX}changed while revalidating the maintenance window`;
    result.serverStopped = true;
    return result;
  }
  if (runtimeBundleSnap !== null && snapshotRuntimeBundleSync(config.runtimeBin) !== runtimeBundleSnap) {
    result.error = `${RUNTIME_PROBLEM_PREFIX}bundle changed while revalidating the maintenance window`;
    result.serverStopped = true;
    return result;
  }
  // INFER-657: synchronous launch-boundary checks (zero awaits before spawn). Fatal integrity
  // checks (.deployed-commit, draft metadata) run before nonfatal optional-arm skips (start floor,
  // time budget) so an invalidated approval can never be masked by a clean skip.
  const gatewayDrift = checkApprovedGateway?.() ?? null;
  if (gatewayDrift !== null) {
    result.error = `${GATEWAY_DRIFT_PREFIX}${gatewayDrift}`;
    result.serverStopped = true;
    return result;
  }
  const floorProblem = checkStartFloor?.() ?? null;
  if (floorProblem !== null) {
    result.skipped = floorProblem.reason;
    result.serverStopped = true;
    if (floorProblem.fatal) result.error = floorProblem.reason;
    return result;
  }
  const timeProblem = checkTimeLeft?.() ?? null;
  if (timeProblem !== null) {
    result.skipped = timeProblem;
    result.serverStopped = true;
    return result;
  }
  log(`arm ${arm.label}: starting ${arm.gufo !== undefined ? "Gufo" : arm.loom === undefined ? "llama-server" : "loom-serve"} on ${canaryOrigin(config)}`);
  const swapBefore = readVmstatSwap();
  const t0 = Date.now();
  let argv = serverArgv(config, arm);
  if (arm.loom !== undefined && loomTree !== null) {
    const deployment = join(dir, "loom-deployment.json");
    writeFileSync(deployment, `${JSON.stringify(loomDeployment(loomTree.root, loomManifest!.preset, config.model, arm.loom), null, 2)}\n`, { mode: 0o600 });
    argv = loomArgv(loomTree, deployment, loomSocket);
  }
  let env: Record<string, string> = {};
  if (arm.gufo !== undefined && config.gufo !== null) {
    argv = gufoArgv(config.gufo, arm.gufo, config.model, config.port);
    env = { GUFO_STATE_DIR: join(dir, "gufo-state") };
  }
  const server = start(argv, join(dir, "server.log"), env);
  let relay: Server | null = null;
  let statusTimer: NodeJS.Timeout | null = null;
  tracker.serverPid = server.child.pid ?? null;
  servers.add(server);
  try {
    if (arm.loom !== undefined) relay = await startLoomRelay(config.port, loomSocket, arm.loom.rows);
    let loomFailed = false;
    result.serverReady = await waitHealthy(canaryOrigin(config), server, fetchImpl, signal, arm.loom === undefined ? undefined : async () => {
      const reason = loomLoadFailure((await socketGet(loomSocket, "/v1/status")) ?? "");
      if (reason === null) return false;
      loomFailed = true;
      // The engine's text can name host paths: it stays in the arm's evidence, not in the summary.
      writeFileSync(join(dir, "loom-load-failure.txt"), `${reason}\n`, { mode: 0o600 });
      return true;
    }, arm.gufo === undefined ? "/health" : "/ready");
    if (!result.serverReady) {
      result.error = loomFailed ? "the model failed to load (reason in loom-load-failure.txt)" : server.done ? "the server exited before it was healthy" : signal.aborted ? "stopped" : "the server was not healthy within 10 minutes";
      return result;
    }
    if (signal.aborted) {
      result.error = "stopped";
      return result;
    }
    result.loadSeconds = (Date.now() - t0) / 1000;
    log(`arm ${arm.label}: server healthy after ${result.loadSeconds.toFixed(0)} s`);
    if (arm.loom !== undefined) {
      // The engine can stop serving while its process lives on; its own account of that is the only trace (INFER-745).
      let asking = false;
      statusTimer = setInterval(() => {
        if (asking) return;
        asking = true;
        const asked = Date.now();
        void socketGet(loomSocket, "/v1/status").then((text) => {
          appendFileSync(join(dir, "loom-status.jsonl"), loomStatusLine(new Date(asked).toISOString(), Date.now() - asked, text), { mode: 0o600 });
        }).catch(() => {}).finally(() => { asking = false; });
      }, LOOM_STATUS_INTERVAL_MS);
      statusTimer.unref();
    }
    if (arm.benchmark !== undefined && !signal.aborted) {
      const provenancePath = join(dir, "provenance.json");
      const provenance = buildCanaryArmProvenance({ config, arm, runtimeBinarySha256: inputs.runtimeBinarySha256!, runtimeBundleSha256: inputs.runtimeBundleSha256, kernel: kernelRelease() });
      writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, { mode: 0o600 });
      const outPrefix = join(dir, "benchmark");
      log(`arm ${arm.label}: running strix-server-benchmark`);
      result.benchmarkExit = await runToEnd(
        benchmarkArgv(process.execPath, repo, config, arm, provenancePath, outPrefix),
        join(dir, "benchmark.log"),
        signal,
      );
      const report = readBenchmarkReport((() => { try { return readFileSync(`${outPrefix}.json`, "utf8"); } catch { return null; } })());
      result.benchmarkSummary = report?.summary ?? null;
      result.benchmarkOraclesPassed = report?.allOraclesPassed ?? null;
      if (result.benchmarkExit === 0 && report === null) {
        result.error = "benchmark report missing or unreadable";
      }
      log(`arm ${arm.label}: benchmark exit ${result.benchmarkExit}${result.benchmarkSummary === null ? "" : ` (${result.benchmarkSummary})`}`);
    }
    if ((arm.suiteArgs.length > 0 || arm.benchmark === undefined) && !signal.aborted) {
      log(`arm ${arm.label}: running the suite`);
      result.suiteExit = await runToEnd(suiteArgv(PYTHON, repo, config, arm, join(dir, "suite")), join(dir, "suite.log"), signal);
      const suite = readSuiteResults((() => { try { return readFileSync(join(dir, "suite", "results.json"), "utf8"); } catch { return null; } })());
      if (suite !== null) {
        result.suitePassed = suite.passed;
        result.suiteTotal = suite.total;
        result.failedChecks = suite.failed;
      }
      log(`arm ${arm.label}: suite exit ${result.suiteExit}${suite === null ? "" : `, ${suite.passed}/${suite.total} passed`}`);
    }
    if (arm.toolcallTrials > 0 && !signal.aborted) {
      const file = join(dir, "toolcall.jsonl");
      await runToEnd(toolcallRunArgv(PYTHON, repo, config, arm, file, inputs.gatewayToolChoiceNone === true), join(dir, "toolcall.log"), signal);
      const summary = signal.aborted ? null : await capture(toolcallSummarizeArgv(PYTHON, repo, file), signal);
      result.toolcallVerdict = summary === null ? "INCOMPLETE" : toolcallVerdict(summary.stdout, summary.code);
      log(`arm ${arm.label}: tool-call gate ${result.toolcallVerdict}`);
    }
    if (signal.aborted) result.error = "stopped";
  } catch (err) {
    result.error = errorText(err);
  } finally {
    if (statusTimer !== null) clearInterval(statusTimer);
    let finalLoomStatus: string | null = null;
    if (arm.loom !== undefined) {
      finalLoomStatus = await recordLoomStatusSnapshot(loomSocket, join(dir, "loom-status.jsonl"), 2_000, "final");
    }
    const finalRss = readProcStatusRssBytes(tracker.serverPid);
    if (finalRss !== null) tracker.peakServerRss = Math.max(tracker.peakServerRss ?? 0, finalRss);
    tracker.serverPid = null;
    await stopProc(server, SERVER_STOP_GRACE_MS);
    if (relay !== null) await stopLoomRelay(relay);
    if (arm.loom !== undefined) {
      const readOptional = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } };
      const suiteResults = readOptional(join(dir, "suite", "results.json"));
      const toolcallLog = readOptional(join(dir, "toolcall.jsonl"));
      const evidenceTexts = [
        suiteResults ?? readOptional(join(dir, "suite.log")),
        toolcallLog ?? readOptional(join(dir, "toolcall.log")),
      ].filter((text): text is string => text !== null);
      const diagnostic = detectLoomResidencyIssue(finalLoomStatus, evidenceTexts, result.serverReady);
      if (diagnostic.residencyDropped && diagnostic.summary !== null) {
        result.loomDiagnostic = diagnostic.summary;
        try {
          writeFileSync(
            join(dir, "loom-residency-diagnostic.json"),
            `${JSON.stringify({ at: new Date().toISOString(), ...diagnostic, finalStatusAnswered: finalLoomStatus !== null }, null, 2)}\n`,
            { mode: 0o600 },
          );
        } catch { /* best-effort diagnostic capture */ }
        log(`arm ${arm.label}: ${diagnostic.summary}`);
      }
    }
    const swapAfter = readVmstatSwap();
    result.serverStopped = server.done && (await portClosed(config.port));
    if (result.serverStopped) servers.delete(server);
    result.peakGttBytes = tracker.peakGtt;
    result.peakServerRssBytes = tracker.peakServerRss ?? null;
    result.swapInPagesDelta = swapBefore !== null && swapAfter !== null && swapAfter.pswpin >= swapBefore.pswpin
      ? swapAfter.pswpin - swapBefore.pswpin : null;
    result.swapOutPagesDelta = swapBefore !== null && swapAfter !== null && swapAfter.pswpout >= swapBefore.pswpout
      ? swapAfter.pswpout - swapBefore.pswpout : null;
    result.minUsableBytes = tracker.minUsable;
    log(`arm ${arm.label}: server ${result.serverStopped ? "stopped, port closed" : "NOT proven stopped"}`);
  }
  return result;
}

export function readGatewayDeployedCommit(path = GATEWAY_DEPLOYED_COMMIT_PATH): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export async function runCanaryArmLoop(opts: {
  config: CanaryConfig;
  childDeadlineAt: number;
  signal: AbortSignal;
  getStopReason: () => string | null;
  trip: (reason: string) => void;
  checkWindow: (signal: AbortSignal) => Promise<unknown>;
  approvedGateway: string | undefined;
  readDeployedCommit?: () => string | null;
  readUsableBytes: () => Promise<number>;
  /** How long a later arm may wait for the memory of the server that just stopped. */
  floorWaitMs?: number;
  executeArm: (arm: CanaryArm) => Promise<ArmResult>;
  skippedArm: (arm: CanaryArm, reason: string) => ArmResult;
  activeServersCount: () => number;
  now?: () => number;
  arms?: ArmResult[];
}): Promise<ArmResult[]> {
  const arms = opts.arms ?? [];
  const readCommit = opts.readDeployedCommit ?? (() => readGatewayDeployedCommit());
  const now = opts.now ?? Date.now;
  for (const arm of opts.config.arms) {
    const left = (opts.childDeadlineAt - now()) / 1000;
    if (opts.signal.aborted) {
      arms.push(opts.skippedArm(arm, opts.getStopReason() ?? "stopped"));
      continue;
    }
    if (!arm.required && left < arm.minChildSecondsLeft) {
      arms.push(opts.skippedArm(arm, `only ${Math.floor(left / 60)} min left`));
      continue;
    }
    // Every model load re-checks that the window is still ours (not only every ~30 s).
    await opts.checkWindow(opts.signal).catch((err: unknown) => opts.trip(errorText(err)));
    if (opts.signal.aborted) {
      arms.push(opts.skippedArm(arm, opts.getStopReason() ?? "stopped"));
      continue;
    }
    // INFER-657: re-read .deployed-commit before every model start (a deploy removes it first).
    const gatewayDrift = gatewayRevisionProblem(opts.approvedGateway, readCommit());
    if (gatewayDrift !== null) {
      opts.trip(gatewayDrift);
      arms.push(opts.skippedArm(arm, opts.getStopReason() ?? gatewayDrift));
      continue;
    }
    // Every model load re-checks the start floor (the drain or an earlier arm may have left
    // less memory). Below it a required arm stops the run and an optional arm is skipped; a
    // failed read stops the run. Neither throws, so the end-state checks below still run.
    let floor: string | null;
    try {
      floor = startFloorViolation(opts.config, await opts.readUsableBytes());
      // The driver returns a stopped server's memory over some seconds (INFER-693).
      const giveUpAt = now() + (arms.some((done) => done.skipped === null) ? opts.floorWaitMs ?? 0 : 0);
      while (floor !== null && now() < giveUpAt && !opts.signal.aborted) {
        await sleep(Math.min(1000, giveUpAt - now()), opts.signal);
        floor = startFloorViolation(opts.config, await opts.readUsableBytes());
      }
    } catch (err) {
      floor = opts.signal.aborted ? opts.getStopReason() ?? "stopped" : `start floor unreadable: ${errorText(err)}`;
      opts.trip(floor);
    }
    // INFER-657: check .deployed-commit after awaited readUsableBytes() BEFORE honoring a
    // nonfatal floor skip so an invalidated approval cannot be masked by a clean optional skip.
    const postFloorDrift = gatewayRevisionProblem(opts.approvedGateway, readCommit());
    if (postFloorDrift !== null) {
      opts.trip(postFloorDrift);
      arms.push(opts.skippedArm(arm, opts.getStopReason() ?? postFloorDrift));
      continue;
    }
    if (floor !== null) {
      if (arm.required) opts.trip(floor);
      arms.push(opts.skippedArm(arm, floor));
      continue;
    }
    const ran = await opts.executeArm(arm);
    arms.push(ran);
    // A draft that changed after preflight stops the run, even on an optional arm: the
    // verdict must not stay GO when pinned bytes moved during the window.
    if (ran.error !== null && (ran.error.startsWith(DRAFT_PROBLEM_PREFIX) || ran.error.startsWith(MMPROJ_PROBLEM_PREFIX) || ran.error.startsWith(MODEL_PROBLEM_PREFIX) || ran.error.startsWith(RUNTIME_PROBLEM_PREFIX) || ran.error.startsWith(LOOM_PROBLEM_PREFIX) || ran.error.startsWith(GUFO_PROBLEM_PREFIX))) {
      opts.trip(ran.error);
      continue;
    }
    if (ran.error !== null && ran.error.startsWith(GATEWAY_DRIFT_PREFIX)) {
      opts.trip(ran.error.slice(GATEWAY_DRIFT_PREFIX.length));
      continue;
    }
    if (ran.skipped !== null && (arm.required || ran.error !== null)) {
      opts.trip(ran.skipped);
      continue;
    }
    if (opts.activeServersCount() > 0) {
      opts.trip("a canary server could not be proven stopped");
      break;
    }
  }
  return arms;
}

// ─── Main ────────────────────────────────────────────────────────────────────────────────

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const inputs = readInputs(args);
  const { config } = inputs;
  const outRootArg = flag("--out-root", args);
  const statusPath = outRootArg ?? process.env["HOME"] ?? "/home/magnus";
  if (args.includes("--dry-run")) {
    const { problems, facts } = await staticProblems(inputs, existsSync(statusPath) ? statusPath : "/home/magnus", { requireApprovedRuntime: false });
    let keyCheck: KeyCheck | null = null;
    let gatewayToolChoiceNone: boolean | null = null;
    if (args.includes("--check-key")) {
      keyCheck = await checkKey(inputs.gatewayOrigin, readMaintenanceKey(process.env), boundFetch([inputs.gatewayOrigin]));
      problems.push(...keyCheckProblems(keyCheck));
      // Shown before the owner confirms; the run must find the same mode (INFER-608).
      gatewayToolChoiceNone = gatewayStripsToolChoiceNone(keyCheck);
    }
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, gatewayRequests: keyCheck === null ? 0 : 1, ready: problems.length === 0, problems, keyCheck, gatewayToolChoiceNone, ...facts }, null, 2));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }

  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  if (outRootArg === undefined) throw new Error("--out-root is required");
  // Timing problems at unit start are recorded in the receipt like any preflight problem, so
  // `finish` can verify the end state and revoke the key instead of stopping at a missing receipt.
  const timingProblems: string[] = [];
  try {
    windowTtlSeconds(Date.now(), windowEnd, config.windowSeconds);
  } catch (err) {
    timingProblems.push(errorText(err));
  }
  const late = lateStartProblem(Date.now(), windowEnd, config.windowSeconds);
  if (late !== null) timingProblems.push(late);
  const apiKey = readMaintenanceKey(process.env);
  assertKeyShape(apiKey);
  mkdirSync(outRootArg, { recursive: true, mode: 0o700 });
  const outDir = join(outRootArg, new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(outDir, { mode: 0o700 });

  const pre = await staticProblems(inputs, outRootArg, {
    requireApprovedRuntime: true,
    approvedRuntimeBundleSha256: process.env["CANARY_APPROVED_RUNTIME_SHA256"],
  });
  pre.problems.unshift(...timingProblems);
  // INFER-655/656: the unit runs only the commit and config the dry run saw: from op's read-only
  // staged copy (not writable by this user), or else from a clean git worktree.
  let worktreeClean = false;
  if (stagedRelease(inputs.repo) !== undefined) {
    worktreeClean = !writable(inputs.repo) && !writable(join(inputs.repo, "scripts")) && !writable(join(inputs.repo, "node_modules"));
  } else {
    try {
      worktreeClean = (await run("git", ["status", "--porcelain", "--untracked-files=normal"], { env: childEnv(), timeout: 10_000 })).stdout.trim() === "";
    } catch { /* stays false */ }
  }
  const residentsFormat = residentDriftProblem(process.env["CANARY_APPROVED_RESIDENTS"], []);
  if (residentsFormat !== null) pre.problems.push(residentsFormat);
  const approvedGateway = process.env["CANARY_APPROVED_GATEWAY"];
  if (approvedGateway !== undefined && !/^[0-9a-f]{40}$/.test(approvedGateway)) pre.problems.push("the approved gateway commit (CANARY_APPROVED_GATEWAY) is invalid");
  pre.problems.push(...pinnedInputsProblems(process.env["CANARY_APPROVED_CONFIG_SHA12"], process.env["CANARY_APPROVED_RUNNER"], inputs.configSha256, inputs.runnerRelease, worktreeClean));
  const approvedRuntime = process.env["CANARY_APPROVED_RUNTIME_SHA256"];
  if (config.arms.some((a) => a.benchmark !== undefined)) {
    if (approvedRuntime === undefined || !/^[0-9a-f]{64}$/.test(approvedRuntime)) pre.problems.push("the approved runtime digest (CANARY_APPROVED_RUNTIME_SHA256) is missing or invalid");
    else if (inputs.runtimeBundleSha256 !== approvedRuntime) pre.problems.push("the runtime bundle changed since the dry run");
  }
  // The TTL is computed once, after the (slow) GGUF hash; too little time left is a preflight
  // problem with a receipt, never an uncaught throw.
  let ttlSeconds = 0;
  if (timingProblems.length === 0) {
    try {
      ttlSeconds = windowTtlSeconds(Date.now(), windowEnd, config.windowSeconds);
    } catch (err) {
      pre.problems.unshift(errorText(err));
    }
  }
  const fetchImpl = boundFetch([inputs.gatewayOrigin, LLAMASWAP_ORIGIN, canaryOrigin(config)]);
  // The mode is compared only on a complete, authorized, no-window status: an unreadable status stops
  // preflight instead of silently meaning "raw" (INFER-608, runbook).
  const startCheck = await checkKey(inputs.gatewayOrigin, apiKey, fetchImpl);
  const modeCheck = startToolChoiceNoneCheck(keyCheckProblems(startCheck), startCheck, process.env["CANARY_TOOL_CHOICE_NONE"]);
  pre.problems.push(...modeCheck.problems);
  inputs.gatewayToolChoiceNone = modeCheck.mode;
  // Execute runtimeBin --version ONLY after every release, config, bundle, timing, and key check passed.
  if (pre.problems.length === 0 && config.arms.some((a) => a.benchmark !== undefined)) {
    const hashed = await hashRuntimeBundleNoFollow(config.runtimeBin).catch(() => null);
    if (hashed === null || hashed.bundleSha256 !== approvedRuntime) {
      pre.problems.push("the runtime bundle changed before version probe");
    } else if (snapshotRuntimeBundleSync(config.runtimeBin) !== hashed.snapshot) {
      pre.problems.push("the runtime bundle changed before version probe");
    } else {
      let versionText: string | null = null;
      try {
        const ver = await run(config.runtimeBin, ["--version"], { env: childEnv(), timeout: 15_000 });
        versionText = `${ver.stdout}\n${ver.stderr}`;
      } catch {
        versionText = null;
      }
      if (versionText === null) {
        pre.problems.push("the runtime binary --version failed");
      } else {
        const versionLines = versionText.split(/\r?\n/).filter((line) => /^\s*version\s*:/i.test(line));
        for (const arm of config.arms) {
          if (arm.benchmark === undefined) continue;
          const matchesCommit = versionLines.length > 0
            ? versionLines.every((line) =>
              runtimeVersionProvesCommit(line, arm.benchmark!.runtimeCommit)
              || (/^version:\s*\S+\s+\(build\s+\d+,\s*commit\s+[0-9a-f]{7,40}\)$/i.test(line.trim())
                && versionMatchesCommit(line, arm.benchmark!.runtimeCommit)))
            : (runtimeVersionProvesCommit(versionText, arm.benchmark.runtimeCommit)
              || versionMatchesCommit(versionText, arm.benchmark.runtimeCommit));
          if (!matchesCommit) {
            pre.problems.push(`arm ${arm.label} runtimeCommit ${arm.benchmark.runtimeCommit} does not match runtime binary --version output`);
          }
        }
      }
    }
  }
  // Recompute TTL right before opening the window so time spent in the bundle re-hash and
  // --version probe can never leave a retained fence past the approved end time.
  if (pre.problems.length === 0) {
    try {
      ttlSeconds = windowTtlSeconds(Date.now(), windowEnd, config.windowSeconds);
    } catch (err) {
      pre.problems.push(errorText(err));
    }
  }
  const summary = { ...pre.facts, windowEnd: windowEndRaw, gatewayToolChoiceNone: inputs.gatewayToolChoiceNone };
  writeFileSync(join(outDir, "plan.json"), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  if (pre.problems.length > 0) {
    const inactive = await windowInactive(inputs.gatewayOrigin, apiKey, fetchImpl);
    // Nothing started and the gateway confirms no window: the key is no longer needed.
    const keySelfRevoked = inactive ? await selfRevoke(inputs.gatewayOrigin, apiKey, process.env["CANARY_KEY_ALIAS"], fetchImpl) : false;
    writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify({ ...summary, verdict: "NO-GO", stopReason: null, anomaly: null, startError: `preflight failed: ${pre.problems.join("; ")}`, closeError: null, windowOpened: false, windowClosed: inactive, serversStopped: true, residency: [], residencyRead: true, keySelfRevoked, arms: [] }, null, 2)}\n`, { mode: 0o600 });
    log(`preflight failed: ${pre.problems.join("; ")}`);
    throw new Error(`preflight failed: ${pre.problems.join("; ")}`);
  }
  const baseline: GuardBaseline = { oomKill: pre.sample.oomKill!, protectedUnits: pre.units };

  const termination = new AbortController();
  const onSignal = (s: NodeJS.Signals): void => termination.abort(new Error(`interrupted by ${s}`));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);

  const servers = new Set<Proc>();
  const arms: ArmResult[] = [];
  const tracker: Tracker = { peakGtt: null, minUsable: null };
  const samplesPath = join(outDir, "samples.jsonl");
  let stopReason: string | null = null;
  /** First host anomaly, tracked apart from stopReason so a floor stop can never mask it. */
  let anomaly: string | null = null;
  let startError: string | null = null;
  let closeError: string | null = null;
  let windowOpened = false;
  let residency: string[] = [];
  let residencyRead = false;
  // The window is released only when every server is proven stopped, llama-swap gained nothing,
  // and no host anomaly (OOM kill, protected unit change) fired; otherwise the gateway keeps the
  // fence until its TTL and the owner looks at the box first (AGENTS.md envelope rule).
  const safeToRelease = (): boolean =>
    servers.size === 0 && anomaly === null && (!windowOpened || (residencyRead && residency.length === 0));
  try {
    const evidence = await runMaintenanceWindowCommand(
      { baseUrl: inputs.gatewayOrigin, ttlSeconds, drainTimeoutSeconds: DRAIN_TIMEOUT_S, abortBeforeExpirySeconds: CLEANUP_RESERVE_S, command: ["release-canary"] },
      {
        fetch: fetchImpl,
        apiKey,
        signal: termination.signal,
        canReleaseWindow: safeToRelease,
        runChild: async (_command, opened, windowSignal, childDeadlineAt) => {
          windowOpened = true;
          log(`window open (exclusive) until ${new Date(childDeadlineAt).toISOString()} for the arms`);
          // The unit's worst-case end (late start + RuntimeMaxSec + stop grace + slack) must fall
          // inside the fence the gateway actually granted; otherwise no server starts.
          const shortFence = fenceTooShortProblem(Date.parse(opened.expiresAt), windowEnd, config.windowSeconds);
          const guard = new AbortController();
          const signal = AbortSignal.any([windowSignal, termination.signal, guard.signal]);
          const checkWindow = windowChecker(inputs.gatewayOrigin, apiKey, opened.startedAt, fetchImpl);
          const trip = (reason: string): void => {
            if (stopReason !== null) return;
            stopReason = reason;
            log(`STOP: ${reason}`);
            guard.abort(new Error(reason));
          };
          const flagAnomaly = (reason: string): void => {
            if (anomaly === null) {
              anomaly = reason;
              log(`HOST ANOMALY: ${reason}; the window stays fenced until its TTL`);
            }
            trip(reason);
          };
          let ticks = 0;
          let readFailures = 0;
          /** One sample: stop rules every time, the window itself every 15th (about 30 s). */
          const tick = async (): Promise<void> => {
            ticks += 1;
            try {
              const sample = await readSample(inputs.gpuPci);
              const units = await readUnits();
              const disk = diskFreeBytes(outRootArg);
              if (sample.gttUsedBytes !== null) tracker.peakGtt = Math.max(tracker.peakGtt ?? 0, sample.gttUsedBytes);
              const serverRss = readProcStatusRssBytes(tracker.serverPid);
              if (serverRss !== null) tracker.peakServerRss = Math.max(tracker.peakServerRss ?? 0, serverRss);
              tracker.minUsable = Math.min(tracker.minUsable ?? Number.POSITIVE_INFINITY, sample.usableBytes);
              appendFileSync(samplesPath, `${JSON.stringify({ t: sample.t, usable: sample.usableBytes, gtt: sample.gttUsedBytes, psi: sample.psiFullAvg10, oom: sample.oomKill, disk })}\n`, { mode: 0o600 });
              readFailures = 0;
              const host = hostAnomaly(baseline, sample, units);
              if (host !== null) flagAnomaly(host);
              const floor = floorViolation(sample, disk);
              if (floor !== null) trip(floor);
            } catch (err) {
              // A host that can no longer be read cannot be shown healthy: fail closed. One
              // transient read error (a slow systemctl) is tolerated; two in a row (about 4 s) are not.
              readFailures += 1;
              if (readFailures >= 2) flagAnomaly(`host watch failed twice in a row: ${errorText(err)}`);
              else log(`host read failed once (${errorText(err)}); checking again`);
            }
            if (ticks % 15 === 0 && !signal.aborted) {
              await checkWindow(AbortSignal.timeout(10_000)).catch((err: unknown) => trip(errorText(err)));
            }
          };
          let inflight: Promise<void> = Promise.resolve();
          let sampling = false;
          const sampler = setInterval(() => {
            if (sampling) return;
            sampling = true;
            inflight = tick().finally(() => { sampling = false; });
          }, SAMPLE_MS);
          try {
            // A fresh check after the drain and before any server starts.
            if (shortFence !== null) trip(shortFence);
            // The resident set the owner approved (agent start): drift stops before any server.
            const drift = residentDriftProblem(process.env["CANARY_APPROVED_RESIDENTS"], opened.runningModels);
            if (drift !== null) trip(drift);
            // And the gateway commit the owner approved, read now that the window is ours.
            const gatewayDrift = gatewayRevisionProblem(process.env["CANARY_APPROVED_GATEWAY"], readGatewayDeployedCommit());
            if (gatewayDrift !== null) trip(gatewayDrift);
            await tick();
            await checkWindow(signal).catch((err: unknown) => trip(errorText(err)));
            const checkApprovedGateway = (): string | null =>
              gatewayRevisionProblem(process.env["CANARY_APPROVED_GATEWAY"], readGatewayDeployedCommit());
            const recheckWindow = async (): Promise<string | null> => {
              try {
                await checkWindow(signal);
                return null;
              } catch (err: unknown) {
                const reason = errorText(err);
                trip(reason);
                return reason;
              }
            };
            const checkStartFloor = (): { reason: string; fatal: boolean } | null => {
              try {
                const meminfo = readFileSync("/proc/meminfo", "utf8");
                const usableBytes = parseHostSample(Date.now(), meminfo, null, null, null).usableBytes;
                const reason = startFloorViolation(config, usableBytes);
                return reason === null ? null : { reason, fatal: false };
              } catch (err) {
                return { reason: `start floor unreadable: ${errorText(err)}`, fatal: true };
              }
            };
            await runCanaryArmLoop({
              config,
              childDeadlineAt,
              signal,
              getStopReason: () => stopReason,
              trip,
              checkWindow,
              approvedGateway: process.env["CANARY_APPROVED_GATEWAY"],
              readUsableBytes: async () => (await readSample(inputs.gpuPci)).usableBytes,
              floorWaitMs: 30_000,
              executeArm: (arm) => runArm(
                inputs, arm, outDir, fetchImpl, signal, tracker, servers, checkApprovedGateway, recheckWindow, checkStartFloor,
                () => {
                  const leftSec = (childDeadlineAt - Date.now()) / 1000;
                  if (leftSec <= 0) return "deadline reached";
                  return !arm.required && leftSec < arm.minChildSecondsLeft ? `only ${Math.floor(leftSec / 60)} min left` : null;
                },
              ),
              skippedArm: skipped,
              activeServersCount: () => servers.size,
              arms,
            });
          } finally {
            clearInterval(sampler);
            await inflight;
          }
          // A final check after every server stopped: a late OOM kill or unit change still counts.
          await tick();
          try {
            const res = await fetchImpl(`${LLAMASWAP_ORIGIN}/running`, { signal: AbortSignal.timeout(5_000) });
            if (!res.ok) throw new Error(`llama-swap /running returned HTTP ${res.status}`);
            const approvedResidentsRaw = process.env["CANARY_APPROVED_RESIDENTS"];
            const approvedIncludesModel = typeof approvedResidentsRaw === "string"
              && approvedResidentsRaw !== "-"
              && approvedResidentsRaw.split(",").map((entry) => entry.trim()).includes(config.model);
            residency = residencyProblems(
              opened.runningModels,
              parseRunning(await res.json()),
              config.model,
              isEvidenceOnly(config) && approvedIncludesModel,
            );
            residencyRead = true;
          } catch (err) {
            residency = [`residency unreadable: ${errorText(err)}`];
          }
          const evidenceOnly = isEvidenceOnly(config);
          return (canaryVerdict(arms, stopReason, evidenceOnly) === "GO" || canaryVerdict(arms, stopReason, evidenceOnly) === "EVIDENCE_ONLY") && residency.length === 0 ? 0 : 1;
        },
      },
    );
    writeFileSync(join(outDir, "window.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    closeError = /^(maintenance window retained until server expiry|exclusive maintenance window has insufficient TTL|gateway (returned malformed|did not verify)|(opening|restoring|verifying) (exclusive )?maintenance[- ]window[^:]*failed: HTTP \d{3}$)/.test(message)
      ? message.split(":").slice(0, message.startsWith("maintenance window retained") ? 1 : 2).join(":")
      : errorText(err);
    if (!windowOpened) startError = closeError;
  }
  // The signal handlers stay until the receipt is written: a SIGTERM in this tail must not kill the
  // process before it stops servers, asks the gateway, revokes its key and writes the receipt.
  // Belt and braces: nothing this run started may outlive it.
  for (const server of servers) await stopProc(server, SERVER_STOP_GRACE_MS);
  const serversStopped = [...servers].every((s) => s.done) && (await portClosed(config.port));
  // The gateway's own word, whatever happened above: an open that timed out after the gateway
  // committed it, or a failed close, shows up here as an active window.
  const windowClosed = await windowInactive(inputs.gatewayOrigin, apiKey, fetchImpl);
  const evidenceOnly = isEvidenceOnly(config);
  const verdict = residency.length === 0 && closeError === null && windowClosed && serversStopped && anomaly === null
    ? canaryVerdict(arms, stopReason, evidenceOnly)
    : "NO-GO";
  const endStateVerified = windowClosed && serversStopped && anomaly === null && (!windowOpened || (closeError === null && residencyRead && residency.length === 0));
  const keySelfRevoked = endStateVerified ? await selfRevoke(inputs.gatewayOrigin, apiKey, process.env["CANARY_KEY_ALIAS"], fetchImpl) : false;
  writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify({
    ...summary, ttlSeconds, verdict, stopReason, anomaly, startError, closeError, windowOpened, windowClosed,
    serversStopped, residency, residencyRead, keySelfRevoked, arms,
  }, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(outDir, "summary.md"), renderCanarySummary({ config, verdict, arms, stopReason, windowClosed, closeError, residency, gatewayToolChoiceNone: inputs.gatewayToolChoiceNone === true }), { mode: 0o600 });
  log(`${verdict}. Window ${windowClosed ? "not active" : "STILL ACTIVE"}. Receipt in ${outDir}`);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(s, onSignal);
  if (!endStateVerified) process.exitCode = 1;
}

/** True only when the gateway answers that no maintenance window is active. */
async function windowInactive(gatewayOrigin: string, apiKey: string, fetchImpl: typeof fetch): Promise<boolean> {
  const check = await checkKey(gatewayOrigin, apiKey, fetchImpl);
  return check.httpStatus === 200 && check.windowActive === false;
}

function skipped(arm: CanaryArm, why: string): ArmResult {
  return {
    label: arm.label, required: arm.required, skipped: why, serverReady: false, loadSeconds: null, suiteExit: null,
    suitePassed: null, suiteTotal: null, failedChecks: [], toolcallVerdict: null, benchmarkExit: null, benchmarkSummary: null,
    peakGttBytes: null, peakServerRssBytes: null, swapInPagesDelta: null, swapOutPagesDelta: null,
    minUsableBytes: null, serverStopped: true, error: null,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
