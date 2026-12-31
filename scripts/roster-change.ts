#!/usr/bin/env tsx
/**
 * roster-change.ts — add or replace one llama-swap roster entry inside a verified exclusive
 * maintenance window, and restore residency before the window is released (INFER-607).
 *
 * Started only by the operator tool (`npm run op -- roster run`), as a transient root unit with the
 * short-lived maintenance key in a systemd credential (root because the live llama-swap config is
 * root-owned and the change restarts llama-swap). Inside the window it:
 *   1. refuses unless at most one model was ready when the window opened (that one is restored);
 *   2. applies the reviewed spec with scripts/promote-manual.ts's transaction (backup → apply →
 *      read back → restart → listed → warm-up → automatic rollback on failure);
 *   3. unloads everything, reloads the model that was resident before (2-token request), and proves
 *      that llama-swap's residency is exactly that model again;
 *   4. writes the model's attestation (GGUF file name and sha256, runtime commit, spec hash) to
 *      /etc/gille-inference/attestations/<key>.json, root-owned and world-readable, no paths.
 * The window is released only when residency is proven, no recovery record is left and no OOM kill
 * or protected-unit change happened; otherwise the gateway keeps the fence until its TTL.
 *
 * USAGE
 *   npx tsx scripts/roster-change.ts --dry-run [--check-key] [--config deploy/roster/current.json]
 *   npx tsx scripts/roster-change.ts --window-end <ISO-8601 UTC> --run-id <op run id> [--config …]
 *
 *   npx tsx scripts/roster-change.ts --remove [--dry-run …] [--config deploy/roster/remove.json]
 *
 * --remove (INFER-750) takes one or more entries out of the roster in the same kind of window, with one
 * restart: all of them or none. It refuses when one is loaded or the live config still names it
 * elsewhere, deletes their attestations, and leaves the weights and runtimes on disk.
 *
 *   npx tsx scripts/roster-change.ts --residents [--dry-run …] [--config deploy/roster/residents.json]
 *
 * --residents (INFER-746) changes which models llama-swap keeps loaded together, and their idle
 * timeouts. Inside the transaction it loads the first set, lets every member compute at once, and
 * rolls back unless all of them stay loaded with enough memory left.
 *
 * --dry-run sends no backend request: it validates the config and spec, hashes the GGUF, checks the
 * runtime's version and permissions, the live config's preconditions and the host floors.
 * --check-key adds exactly one gateway request, GET /admin/maintenance/window.
 *
 * Evidence goes to the root-owned /var/lib/m5-roster/runs/<run id>/<stamp>/ (0755/0644): root never
 * writes through a path the operator account controls. The gateway address, the grant-only list and
 * the listener identity are read by the runner itself from the root-owned gateway.env and `ss`.
 * Every command and request is bounded, and the change starts only with the full mutation budget
 * (ROSTER_LIMITS.mutationBudgetSeconds) left before the child's deadline.
 *
 * Trust: the unit executes this checkout and its node as root. The checkout and node belong to the
 * operator account, which already has passwordless sudo on the M5, so this crosses no boundary the
 * account does not already hold; the engine verifies the checkout (clean, merged, lockfile) first.
 *
 * ENV
 *   CREDENTIALS_DIRECTORY   systemd LoadCredential= directory holding `maintenance-key`
 *   ROSTER_KEY_ALIAS        op-roster-* alias of the short-lived key; revoked by the runner itself
 *                           after a verified, released run
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  createReadStream,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  envFileValue,
  errorText,
  GateBAbort,
  gatewayOriginFromEnv,
  parseHostSample,
  parseRunning,
  type HostSample,
  type ProtectedUnitState,
} from "../src/homeserver/gate-b-calibration.js";
import {
  compareLiveEntry,
  existingKeys,
  ggufShards,
  modelsIsLastTopLevel,
  PROMOTION_DEFAULTS,
  PromotionRolledBackError,
  applyResidentChange,
  removeEntryBlocks,
  residentSetsIn,
  type GufoServingSpec,
  type LlamaServingSpec,
  type LoomServingSpec,
  type LoomDecisionSpec,
  type NativeServingSpec,
} from "../src/homeserver/manual-promotion.js";
import { runMaintenanceWindowCommand, type MaintenanceWindowOpeningEvidence } from "../src/homeserver/maintenance-window-client.js";
import { parseLoomManifest, verifyLoomTree } from "../src/homeserver/loom-canary.js";
import { listenerPids } from "../src/homeserver/op/procedures/gate-b.js";
import { GATEWAY_DEPLOYED_COMMIT_PATH, hostAnomaly, type GuardBaseline } from "../src/homeserver/release-canary.js";
import {
  artifactPaths,
  servedWeights,
  attestationFor,
  gatewayToolChoiceNoneStripped,
  grantOnlyPolicyLists,
  gufoEnvStorePaths,
  sameActiveExclusiveWindow,
  windowHoldCovers,
  grantOnlyListed,
  lastEnvValue,
  loomRelease,
  parseRosterConfig,
  parseRosterRemoveConfig,
  parseRosterResidentsConfig,
  readyModels,
  renderRosterRecoverSummary,
  renderRosterSummary,
  residencyMatches,
  resolvedRosterSpec,
  promisedSetsBroken,
  removedModelsText,
  residentSetsText,
  restorableUnder,
  restoreTargets,
  ROSTER_LIMITS,
  ROSTER_RECOVER_WINDOW_SECONDS,
  ROSTER_RUN_ID,
  ROSTER_RUNS_ROOT,
  rosterApprovalPinProblems,
  rosterOpeningApprovalDrift,
  rosterWindowTtlSeconds,
  versionMatchesCommit,
  type RosterConfig,
  type RosterRemoveConfig,
  type RosterResidentsConfig,
  type RosterServingSpec,
} from "../src/homeserver/roster-change.js";
import { loadRoutingTable } from "../src/homeserver/routing-table.js";
import { ConstitutionalRouteBlockedError } from "../src/homeserver/constitutional-route-database.js";
import { rootOnlyPathProblem, writableByOthers } from "../src/homeserver/root-only-path.js";
import { assertKeyShape, checkKey, keyCheckProblems, readMaintenanceKey, type KeyCheck } from "./gate-b-calibration.js";
import { gateBWarmupRequest } from "../src/homeserver/strix-residency.js";
import { promoteTransactionally, promotionPending, readPendingRecovery, recoverTransactionally, removeTransactionally, residentsTransactionally } from "./promote-manual.js";
import { boundFetch } from "./release-canary.js";

const run = promisify(execFile);

export const DEFAULT_CONFIG = "deploy/roster/current.json";
export const DEFAULT_REMOVE_CONFIG = "deploy/roster/remove.json";
export const DEFAULT_RESIDENTS_CONFIG = "deploy/roster/residents.json";
export const LLAMASWAP_ORIGIN = "http://127.0.0.1:8091";
export const ATTESTATION_DIR = "/etc/gille-inference/attestations";
/** llama-swap restarts on purpose; these must stay exactly as they were. */
export const GUARDED_UNITS = ["home-gateway.service", "cloudflared.service"] as const;
export const WATCHED_UNITS = ["claude-rc.service"] as const;
export const SELF_REVOKE_ALIAS = /^op-roster-[a-z0-9-]{1,40}-k[0-9]{1,4}$/;
export const GATEWAY_ENV = "/etc/gille-inference/gateway/gateway.env";
const SYSTEMCTL = "/usr/bin/systemctl";
const RESTART = [SYSTEMCTL, "restart", "llama-swap"];
const RESTORE_TIMEOUT_MS = 5 * 60_000;
const UNLOAD_TIMEOUT_MS = 60_000;
/** Loading and using the first resident set takes the place of a change's warm-up in the mutation budget. */
const PROVE_TIMEOUT_MS = 180_000;

function log(message: string): void {
  console.error(`[roster ${new Date().toISOString()}] ${message}`);
}

function flag(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function childEnv(): NodeJS.ProcessEnv {
  return { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" };
}

/** The live gateway commit marker (a deploy removes it first and rewrites it last). */
function readDeployedCommit(): string | null {
  try {
    return readFileSync(GATEWAY_DEPLOYED_COMMIT_PATH, "utf8");
  } catch {
    return null;
  }
}

/**
 * The owner's HOME (op sets the unit's HOME to it), so git reads the same global excludes and config
 * as op's own checkout check; without it an owner-ignored file would look like a change.
 */
export function ownerGitEnv(home: string | undefined): NodeJS.ProcessEnv {
  return home !== undefined && /^\/[^\0]*$/.test(home) ? { ...childEnv(), HOME: home } : childEnv();
}

/**
 * INFER-671: whether the checkout the root unit runs from has no uncommitted changes. git status
 * may run the repository's own filters or fsmonitor, so it runs as the checkout's owner (setpriv),
 * never as root, with --no-optional-locks so it does not rewrite the index. A root-owned checkout
 * or any failure counts as not clean (the pins then fail closed).
 */
async function checkoutCleanAsOwner(): Promise<boolean> {
  try {
    const owner = statSync(process.cwd());
    if (owner.uid === 0) return false;
    const git = ["--no-optional-locks", "-c", `safe.directory=${process.cwd()}`, "-c", "core.fsmonitor=false"];
    const res = await run("/usr/bin/setpriv", [
      "--reuid", String(owner.uid), "--regid", String(owner.gid), "--clear-groups", "--",
      "/usr/bin/git", ...git, "status", "--porcelain", "--untracked-files=normal",
    ], { env: ownerGitEnv(process.env["HOME"]), timeout: 10_000 });
    return res.stdout.trim() === "";
  } catch {
    return false;
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function readUnits(units: readonly string[]): Promise<ProtectedUnitState[]> {
  const out: ProtectedUnitState[] = [];
  for (const unit of units) {
    const { stdout } = await run(SYSTEMCTL, ["show", unit, "--no-pager", "-p", "LoadState,ActiveState,MainPID,NRestarts"], { timeout: 10_000, env: childEnv() });
    const v = (k: string): string => envFileValue(stdout, k) ?? "";
    if (v("LoadState") !== "loaded") {
      if (!(WATCHED_UNITS as readonly string[]).includes(unit)) throw new Error(`protected unit ${unit} is not loaded`);
      continue;
    }
    out.push({ unit, activeState: v("ActiveState"), mainPid: v("MainPID"), restarts: v("NRestarts"), memoryLimits: "" });
  }
  return out;
}

async function readSample(): Promise<HostSample> {
  const optional = (p: string): Promise<string | null> => readFile(p, "utf8").catch(() => null);
  const [meminfo, psi, vmstat] = await Promise.all([readFile("/proc/meminfo", "utf8"), optional("/proc/pressure/memory"), optional("/proc/vmstat")]);
  return parseHostSample(Date.now(), meminfo, psi, vmstat, null);
}

interface Inputs {
  config: RosterConfig;
  configSha256: string;
  spec: RosterServingSpec;
  specSha256: string;
  gatewayOrigin: string;
  gpuPci: string | null;
  grantOnlyListed: boolean;
}

function readInputs(args: string[]): Inputs {
  const repo = process.cwd();
  const configPath = resolve(repo, flag("--config", args) ?? DEFAULT_CONFIG);
  const text = readFileSync(configPath, "utf8");
  const config = parseRosterConfig(text);
  const specText = readFileSync(join(repo, config.spec), "utf8");
  const envText = readFileSync(GATEWAY_ENV, "utf8");
  const spec = resolvedRosterSpec(specText, config);
  return {
    config,
    configSha256: createHash("sha256").update(text).digest("hex"),
    spec,
    grantOnlyListed: grantOnlyListed(lastEnvValue(envText, "HOMESERVER_GRANT_ONLY_MODELS"), spec.key),
    specSha256: createHash("sha256").update(specText).digest("hex"),
    gatewayOrigin: gatewayOriginFromEnv(envText),
    gpuPci: envFileValue(envText, "HOMESERVER_GPU_SERVING_PCI_ADDRESS") ?? null,
  };
}

/**
 * INFER-545: a Gufo release has no `--version` to ask, so the installed launcher, its env file, the
 * draft model and the projector must hash to the reviewed pins, and the closure paths the env file
 * names must be root-only. The closure's content was verified against its manifest at install.
 */
export async function gufoPinProblems(
  spec: GufoServingSpec,
  config: RosterConfig,
  pathProblem: (path: string) => string | null = rootOnlyPathProblem,
): Promise<string[]> {
  const pins = config.gufo;
  if (pins === undefined) return ["the config has no gufo pins"];
  const envFile = join(dirname(spec.runtimeBin), "gufo-runtime.env");
  const out: string[] = [];
  for (const p of [spec.runtimeBin, envFile]) {
    const problem = pathProblem(p);
    if (problem !== null) out.push(problem);
  }
  if (out.length > 0) return out;
  const pinned: Array<readonly [string, string, string | undefined]> = [
    ["Gufo launcher", spec.runtimeBin, pins.launcherSha256],
    ["Gufo env file", envFile, pins.envSha256],
    ...(spec.draftModel === null ? [] : [["draft model", spec.draftModel, pins.draftSha256] as const]),
    ...(spec.mmproj === null ? [] : [["mmproj", spec.mmproj, pins.mmprojSha256] as const]),
    ...ggufShards(spec.gguf).slice(1).map((path, i) => [`GGUF shard ${i + 2}`, path, pins.shardSha256s?.[i]] as const),
  ];
  try {
    accessSync(spec.runtimeBin, constants.X_OK);
    for (const [label, path, want] of pinned) {
      if ((await sha256File(path)) !== want) out.push(`the ${label} sha256 does not match the config`);
    }
    const store = gufoEnvStorePaths(readFileSync(envFile, "utf8"));
    if (store === null) out.push("the Gufo env file is malformed");
    else for (const p of store) {
      const problem = pathProblem(p);
      if (problem !== null) out.push(problem);
    }
  } catch {
    out.push("the Gufo release cannot be read or its launcher is not executable");
  }
  return out;
}

/**
 * INFER-537: a Loom release holds its engine, model programs and weights below <release>/tree. The
 * manifest and launcher must hash to the reviewed pins, everything must be root-only, and every file
 * is re-hashed against the manifest, the served GGUF among them. Nothing of it is executed here.
 */
export async function loomPinProblems(
  spec: LoomServingSpec | LoomDecisionSpec,
  config: RosterConfig,
  pathProblem: (path: string) => string | null = rootOnlyPathProblem,
): Promise<string[]> {
  const pins = config.loom;
  if (pins === undefined) return ["the config has no loom pins"];
  const dir = dirname(spec.runtimeBin);
  const manifestFile = join(dir, "manifest.json");
  try {
    for (const p of [spec.runtimeBin, manifestFile, join(dir, "tree")]) {
      const problem = pathProblem(p);
      if (problem !== null) return [problem];
    }
    if ((await sha256File(spec.runtimeBin)) !== pins.launcherSha256) return ["the Loom launcher sha256 does not match the config"];
    for (const p of [spec.runtimeBin, join(dir, "tree/bin/loom-serve")]) {
      if ((lstatSync(p).mode & 0o111) !== 0o111) return [`${p} is not executable for the service`];
    }
    if ((await sha256File(manifestFile)) !== pins.manifestSha256) return ["the Loom manifest sha256 does not match the config"];
    const manifest = parseLoomManifest(readFileSync(manifestFile, "utf8"), pins.manifestSha256);
    for (const file of manifest.files) {
      const problem = pathProblem(join(dir, "tree", file.path));
      if (problem !== null) return [problem];
    }
    const served = manifest.files.find((f) => join(dir, "tree", f.path) === spec.gguf);
    if (served?.sha256 !== config.ggufSha256) return ["the Loom manifest does not pin the served GGUF to ggufSha256"];
    const { problem } = await verifyLoomTree(join(dir, "tree"), manifest);
    if (problem !== null) return [problem];
    if (spec.api !== "systemone") return [];
    const python = pathProblem(spec.python) ?? rootOnlyTreeProblem(dirname(dirname(spec.python)), pathProblem);
    return python === null ? [] : [python];
  } catch (err) {
    return [`the Loom release cannot be verified: ${errorText(err)}`];
  }
}

/**
 * INFER-731: every entry of an installed System One release belongs to root and only root can change
 * it. Its environment and base weights were checked at install and are not hashed again. A venv may
 * link to the system's Python, so a link counts by every step it takes. It may leave the release only
 * for a file: the content of another directory would go unchecked.
 */
export function rootOnlyTreeProblem(root: string, pathProblem: (path: string) => string | null = rootOnlyPathProblem, ownerUid = 0): string | null {
  const linkProblem = (link: string): string | null => {
    for (let from = link, hops = 0; hops < 10; hops += 1) {
      const target = resolve(dirname(from), readlinkSync(from));
      if (target.startsWith(`${root}/`)) {
        statSync(target); // a broken link throws; the walk covers the target itself
        return null;
      }
      const st = lstatSync(target);
      if (st.isDirectory()) return `${target} is a directory outside the release`;
      if (!st.isSymbolicLink()) return pathProblem(target);
      const problem = st.uid === ownerUid ? pathProblem(dirname(target)) : `${target} is not root-owned`;
      if (problem !== null) return problem;
      from = target;
    }
    return "too many links";
  };
  const walk = (dir: string): string | null => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      if (st.uid !== ownerUid) return `${path} is not root-owned`;
      if (st.isSymbolicLink()) {
        const problem = linkProblem(path);
        if (problem !== null) return `${path} leads to a path that is not root's alone: ${problem}`;
      } else if (writableByOthers(st.mode)) {
        return `${path} is group- or world-writable`;
      } else if (st.isDirectory()) {
        const problem = walk(path);
        if (problem !== null) return problem;
      } else if (!st.isFile()) {
        return `${path} is not a regular file`;
      }
    }
    return null;
  };
  try {
    return walk(root);
  } catch {
    return `${root} cannot be read as a whole, or holds a broken link`;
  }
}

/** INFER-731: the way back to PyTorch. The release is only compared here; root executes nothing of it. */
export async function nativePinProblems(
  spec: NativeServingSpec,
  config: RosterConfig,
  pathProblem: (path: string) => string | null = rootOnlyPathProblem,
  ownerUid = 0,
): Promise<string[]> {
  const pins = config.native;
  if (pins === undefined) return ["the config has no native pins"];
  try {
    for (const p of artifactPaths(spec)) {
      const problem = pathProblem(p);
      if (problem !== null) return [problem];
    }
    // Python also imports from the script's own directory, so nothing in it may be open to others.
    for (const root of [dirname(dirname(spec.runtimeBin)), dirname(spec.serverScript)]) {
      const problem = rootOnlyTreeProblem(root, pathProblem, ownerUid);
      if (problem !== null) return [problem];
    }
    return (await sha256File(spec.serverScript)) === pins.serverScriptSha256 ? [] : ["the server script sha256 does not match the config"];
  } catch {
    return ["the System One release cannot be read"];
  }
}

/**
 * INFER-744: optional llama.cpp draft model and projector pins. Verified only on regular,
 * non-group/world-writable files (already checked by staticProblems before calling).
 */
export async function llamaPinProblems(
  spec: LlamaServingSpec,
  config: RosterConfig,
): Promise<string[]> {
  const out: string[] = [];
  const pinned: Array<readonly [string, string, string]> = [];
  if (spec.draftModel !== null && config.draftSha256 !== undefined) {
    pinned.push(["draft model", spec.draftModel, config.draftSha256]);
  }
  if (spec.mmproj !== null && config.mmprojSha256 !== undefined) {
    pinned.push(["mmproj", spec.mmproj, config.mmprojSha256]);
  }
  for (const [label, path, want] of pinned) {
    try {
      if ((await sha256File(path)) !== want) out.push(`the ${label} sha256 does not match the config`);
    } catch {
      out.push(`the ${label} cannot be read`);
    }
  }
  return out;
}

/** The gateway's and llama-swap's listeners must belong to their own units (read-only). */
async function listenerProblems(gatewayOrigin: string): Promise<string[]> {
  const problems: string[] = [];
  try {
    const { stdout } = await run("/usr/bin/ss", ["-ltnpH"], { timeout: 10_000, env: childEnv() });
    for (const [target, unit] of [[gatewayOrigin, "home-gateway.service"], [LLAMASWAP_ORIGIN, "llama-swap.service"]] as const) {
      const pids = listenerPids(stdout, target);
      if (pids.length === 0) problems.push(`no listener on ${target}`);
      for (const pid of pids) {
        const cgroup = pid > 0 ? readFileSync(`/proc/${pid}/cgroup`, "utf8") : "";
        if (!cgroup.includes(`/${unit}`)) problems.push(`the listener on ${target} does not belong to ${unit}`);
      }
    }
  } catch (err) {
    problems.push(`listener check failed: ${errorText(err)}`);
  }
  return problems;
}

/** Read-only checks shared by the dry run and the start of a real run. */
async function staticProblems(inputs: Inputs): Promise<{ problems: string[]; facts: Record<string, unknown>; sample: HostSample; units: ProtectedUnitState[] }> {
  const { config, spec } = inputs;
  const problems: string[] = [];
  if (process.getuid?.() !== 0) problems.push("the runner must run as root (the live llama-swap config is root-owned)");
  // Nobody but root or the owner may swap a directory on the way to an artifact either.
  const beforeDirs = problems.length;
  for (const p of artifactPaths(spec)) {
    for (let dir = dirname(p); dir.startsWith("/home/magnus/"); dir = dirname(dir)) {
      try {
        if (writableByOthers(statSync(dir).mode)) problems.push(`${dir} is group- or world-writable`);
      } catch {
        problems.push(`${dir} is missing`);
      }
    }
  }
  // The attestation vouches only for files nobody but root or the owner can change; nothing else is
  // hashed, executed or attested. The runner changes no permissions itself.
  const isGufo = "runtimeKind" in spec && spec.runtimeKind === "gufo";
  const isLoom = "runtimeKind" in spec && spec.runtimeKind === "loom";
  const isNative = "runtimeKind" in spec && spec.runtimeKind === "native";
  const weights = servedWeights(spec);
  /** The runtime may be executed as root only after its path and permissions are proven safe. */
  let runtimeSafe = false;
  let ggufSafe = false;
  let draftSafe = false;
  let mmprojSafe = false;
  /** Every artifact is a regular file that no one else can write; nothing else is hashed. */
  let filesSafe = true;
  const pathsOk = problems.length === beforeDirs;
  for (const [label, path] of [["GGUF", weights], ["runtime binary", spec.runtimeBin], ...(isLoom || isNative || spec.mmproj === null ? [] : [["mmproj", spec.mmproj] as const]), ...(!isLoom && !isNative && spec.draftModel !== null ? [["draft model", spec.draftModel] as const] : []), ...(isGufo ? ggufShards(spec.gguf).slice(1).map((path, i) => [`GGUF shard ${i + 2}`, path] as const) : [])] as const) {
    let fileSafe = false;
    try {
      const st = lstatSync(path);
      fileSafe = st.isFile() && !writableByOthers(st.mode);
      if (!st.isFile()) {
        problems.push(`the ${label} is not a regular file`);
      } else if (writableByOthers(st.mode)) {
        // Nothing others can write is hashed, executed or attested: a write handle opened before a
        // chmod would survive it. The owner removes group/other write first (chmod go-w).
        problems.push(`the ${label} is group- or world-writable (run chmod go-w on it as its owner first)`);
      } else if (label === "runtime binary") {
        runtimeSafe = pathsOk;
      } else if (label === "GGUF") {
        ggufSafe = pathsOk;
      } else if (label === "draft model") {
        draftSafe = pathsOk;
      } else if (label === "mmproj") {
        mmprojSafe = pathsOk;
      }
    } catch {
      problems.push(`the ${label} is missing`);
    }
    filesSafe &&= fileSafe;
  }
  let ggufOk = false;
  // Only a validated regular file is read (a FIFO or a writable copy is refused, never hashed).
  // A Loom release is hashed as a whole below, the GGUF with it.
  if (ggufSafe && !isLoom) try {
    ggufOk = (await sha256File(weights)) === config.ggufSha256;
    if (!ggufOk) problems.push("the GGUF sha256 does not match the config");
  } catch {
    problems.push("the GGUF cannot be read");
  }
  // Root executes the runtime only when no one but root or its owner could have changed it.
  let runtimeOk = false;
  if (isLoom) {
    const found = pathsOk && filesSafe ? await loomPinProblems(spec, config) : ["the Loom release was not checked: its path or permissions are not proven safe"];
    runtimeOk = ggufOk = found.length === 0;
    problems.push(...found);
  } else if (isGufo) {
    // Nothing of a Gufo runtime is executed here: its content is compared with the pins instead.
    const found = pathsOk && filesSafe ? await gufoPinProblems(spec, config) : ["the Gufo release was not checked: its path or permissions are not proven safe"];
    runtimeOk = found.length === 0;
    problems.push(...found);
  } else if (isNative) {
    const found = pathsOk && filesSafe ? await nativePinProblems(spec, config) : ["the System One release was not checked: its path or permissions are not proven safe"];
    runtimeOk = found.length === 0;
    problems.push(...found);
  } else if (!runtimeSafe) {
    problems.push("the runtime binary was not executed: its path or permissions are not proven safe");
  } else try {
    accessSync(spec.runtimeBin, constants.X_OK);
    const { stdout, stderr } = await run(spec.runtimeBin, ["--version"], { timeout: 30_000, env: childEnv() });
    runtimeOk = config.runtimeCommit !== undefined && versionMatchesCommit(`${stdout}\n${stderr}`, config.runtimeCommit);
    if (!runtimeOk) problems.push("the runtime binary does not report runtimeCommit");
  } catch {
    problems.push("the runtime binary is missing, not executable or has no --version");
  }
  if (!isLoom && !isGufo && !isNative) {
    const needDraft = spec.draftModel !== null && config.draftSha256 !== undefined;
    const needMmproj = spec.mmproj !== null && config.mmprojSha256 !== undefined;
    if (needDraft && !draftSafe) problems.push("the draft model was not hashed: its path or permissions are not proven safe");
    if (needMmproj && !mmprojSafe) problems.push("the mmproj was not hashed: its path or permissions are not proven safe");
    const safeSpec: LlamaServingSpec = {
      ...spec,
      draftModel: needDraft && draftSafe ? spec.draftModel : null,
      mmproj: needMmproj && mmprojSafe ? spec.mmproj : null,
    };
    problems.push(...await llamaPinProblems(safeSpec, config));
  }
  if (config.grantOnly && !inputs.grantOnlyListed) {
    problems.push(`${spec.key} is not in the gateway's HOMESERVER_GRANT_ONLY_MODELS (deploy the gateway env first)`);
  }
  problems.push(...await listenerProblems(inputs.gatewayOrigin));
  let liveKeys: string[] = [];
  let liveEntry: ReturnType<typeof compareLiveEntry> | null = null;
  try {
    const live = readFileSync(PROMOTION_DEFAULTS.configPath, "utf8");
    const keys = existingKeys(live);
    liveKeys = [...keys];
    if (config.action === "add") {
      if (keys.has(spec.key)) problems.push(`${spec.key} is already in the roster (use action replace)`);
      if (keys.size >= config.maxServed) problems.push(`the roster is full (${keys.size}/${config.maxServed}, maxServed in the config)`);
      if (!modelsIsLastTopLevel(live)) problems.push("the live config has a top-level key after models:");
    } else if (!keys.has(spec.key)) {
      problems.push(`${spec.key} is not in the roster (use action add)`);
    } else {
      liveEntry = compareLiveEntry(live, spec);
      // INFER-731: Nimble's first replacement; an entry that needs `env:` would not come back without it.
      if (spec.api === "systemone" && liveEntry.droppedFields.length > 0) {
        problems.push(`the live entry has fields that the spec would drop: ${liveEntry.droppedFields.join(", ")}`);
      }
    }
  } catch {
    problems.push("the live llama-swap config cannot be read");
  }
  if (promotionPending()) problems.push("an earlier promotion was interrupted (promote.pending): stop, do not run promote-manual --recover by hand, and hand the receipt to an agent; recovery needs the owner and a fresh exclusive window (INFER-620)");
  try {
    rosterWindowTtlSeconds(0, config.windowSeconds * 1000, config.windowSeconds);
  } catch {
    problems.push("the config window is too short");
  }
  const units = await readUnits([...GUARDED_UNITS, "llama-swap.service", ...WATCHED_UNITS]);
  for (const u of units) if (!(WATCHED_UNITS as readonly string[]).includes(u.unit) && u.activeState !== "active") problems.push(`${u.unit} is ${u.activeState}`);
  const sample = await readSample();
  if (sample.oomKill === null) problems.push("oom_kill unreadable");
  if (sample.usableBytes < ROSTER_LIMITS.minUsableBytes) problems.push("usable memory below 8 GiB");
  let runnerRelease: string | null = null;
  try {
    runnerRelease = (await run("/usr/bin/git", ["-c", `safe.directory=${process.cwd()}`, "rev-parse", "HEAD"], { env: childEnv(), timeout: 10_000 })).stdout.trim();
  } catch { /* recorded as null */ }
  // The dry run proves the same clean check the real run's pins need (INFER-671).
  const worktreeClean = await checkoutCleanAsOwner();
  return {
    problems,
    sample,
    units,
    facts: {
      ticket: config.ticket,
      action: config.action,
      model: spec.key,
      spec: config.spec,
      configSha256: inputs.configSha256,
      specSha256: inputs.specSha256,
      ggufSha256Ok: ggufOk,
      runtimeCommitOk: runtimeOk,
      grantOnly: config.grantOnly,
      grantOnlyListed: inputs.grantOnlyListed,
      rosterSize: liveKeys.length,
      liveEntryMatchesSpec: liveEntry?.identical ?? null,
      liveEntryDroppedFields: liveEntry?.droppedFields ?? [],
      gatewayOrigin: inputs.gatewayOrigin,
      runnerRelease,
      worktreeClean,
      protected: units.map((u) => ({ unit: u.unit, activeState: u.activeState })),
      usableGiB: Math.round((sample.usableBytes / 1024 ** 3) * 100) / 100,
      oomKill: sample.oomKill,
      uid: process.getuid?.() ?? null,
    },
  };
}

async function readResidency(fetchImpl: typeof fetch): Promise<Array<{ model: string; state: string }>> {
  const res = await fetchImpl(`${LLAMASWAP_ORIGIN}/running`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`llama-swap /running returned HTTP ${res.status}`);
  return parseRunning(await res.json());
}

async function unloadAll(
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<void> {
  const res = await fetchImpl(`${LLAMASWAP_ORIGIN}/api/models/unload`, { method: "POST", signal: AbortSignal.timeout(15_000) });
  await res.arrayBuffer().catch(() => undefined);
  if (!res.ok) throw new Error(`llama-swap unload returned HTTP ${res.status}`);
  const deadline = now() + UNLOAD_TIMEOUT_MS;
  for (;;) {
    if ((await readResidency(fetchImpl)).length === 0) return;
    if (now() >= deadline) throw new Error("llama-swap still reports resident models after unload");
    await sleep(2_000);
  }
}

/** Reloads the previous resident through its own API (System One models answer chat with 500). */
/** One short request that loads `model`; returns whether the answer was complete JSON. */
async function restoreModel(model: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<boolean> {
  const request = gateBWarmupRequest(model);
  const res = await fetchImpl(`${LLAMASWAP_ORIGIN}${request.path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request.body),
    signal,
  });
  const complete = await res.json().then(() => true, () => false);
  if (!res.ok) throw new GateBAbort(`loading ${model} returned HTTP ${res.status}`);
  return complete;
}

/** Unloads everything, reloads `targets` within one shared time limit, and returns what differs from them. */
async function restoreResidency(
  targets: readonly string[],
  fetchImpl: typeof fetch,
  deps: { sleep: (ms: number) => Promise<void>; now: () => number },
): Promise<string[]> {
  await unloadAll(fetchImpl, deps.sleep, deps.now);
  const listed = await listedModels(fetchImpl);
  const signal = AbortSignal.timeout(RESTORE_TIMEOUT_MS);
  for (const target of targets) {
    if (!listed.includes(target)) throw new Error(`${target} is no longer in the roster; cannot restore it`);
    await restoreModel(target, fetchImpl, signal);
  }
  return residencyMatches(await readResidency(fetchImpl), targets);
}

/**
 * INFER-746: the models really stay loaded together. Loads them one by one, lets all compute at once,
 * and requires every one still ready with `minFreeGib` of usable memory left.
 */
async function proveLoadedTogether(
  models: readonly string[],
  minFreeGib: number,
  fetchImpl: typeof fetch,
  deps: { readSample: () => Promise<HostSample>; now: () => number },
): Promise<{ usableGib: number; seconds: number }> {
  const started = deps.now();
  const signal = AbortSignal.timeout(PROVE_TIMEOUT_MS);
  const answer = async (model: string): Promise<void> => {
    const complete = await restoreModel(model, fetchImpl, signal).catch((err: unknown) => {
      throw err instanceof GateBAbort ? err : new GateBAbort(`${model} did not answer (${err instanceof Error ? err.name : "error"})`);
    });
    if (!complete) throw new GateBAbort(`${model} gave an incomplete answer`);
  };
  for (const model of models) await answer(model);
  // Wait for every answer, also after a failure: a request still queued could load its model again during restoration.
  for (const result of await Promise.allSettled(models.map(answer))) if (result.status === "rejected") throw result.reason;
  const problems = residencyMatches(await readResidency(fetchImpl), models);
  if (problems.length > 0) throw new GateBAbort(`the models do not stay loaded together: ${problems.join("; ")}`);
  const usableGib = Math.floor(((await deps.readSample()).usableBytes / 1024 ** 3) * 10) / 10;
  if (usableGib < minFreeGib) throw new GateBAbort(`only ${usableGib} GiB usable with the models loaded together (${minFreeGib} GiB required)`);
  return { usableGib, seconds: Math.round((deps.now() - started) / 1000) };
}

/**
 * Proof of the RUNNING gateway's grant-only policy (INFER-607): the operator-only
 * GET /admin/models/grant-only returns the loaded list. It reads the gateway's config and nothing
 * else, so the check sends no backend request and cannot load a model. An older gateway (404), a
 * malformed body, or a list without the key all mean "not proven".
 */
async function probeGrantOnly(gatewayOrigin: string, apiKey: string, model: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${gatewayOrigin}/admin/models/grant-only`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) return false;
    return grantOnlyPolicyLists(await res.json().catch(() => null), model);
  } catch {
    return false;
  }
}

function removeAttestation(key: string): void {
  rmSync(join(ATTESTATION_DIR, `${key}.json`), { force: true });
}

/** Atomic, root-owned 0644 file in a root-owned 0755 directory. */
function writeAttestation(key: string, body: string): void {
  mkdirSync(ATTESTATION_DIR, { recursive: true, mode: 0o755 });
  const dir = statSync(ATTESTATION_DIR);
  if (dir.uid !== 0 || writableByOthers(dir.mode)) throw new Error(`${ATTESTATION_DIR} is not a root-only directory`);
  const target = join(ATTESTATION_DIR, `${key}.json`);
  const tmp = `${target}.${process.pid}.new`;
  writeFileSync(tmp, body, { mode: 0o644, flag: "wx" });
  renameSync(tmp, target);
}

/** A real, root-owned directory that only root can change (never a symlink). */
function assertRootDir(path: string): void {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== 0 || writableByOthers(st.mode)) throw new Error(`${path} is not a root-only directory`);
}

/**
 * /var/lib/m5-roster/runs/<run id>/<stamp>, every level created 0755 by root and checked: nothing
 * the operator account can write sits on the path, so no symlink can redirect a root write.
 */
export function evidenceDir(runId: string, stamp: string, root = ROSTER_RUNS_ROOT): string {
  if (!ROSTER_RUN_ID.test(runId)) throw new Error("--run-id must be an op run id");
  assertRootDir(dirname(dirname(root)));
  const out = join(root, runId, stamp);
  for (const dir of [dirname(root), root, join(root, runId), out]) {
    try {
      mkdirSync(dir, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || dir === out) throw err;
    }
    assertRootDir(dir);
  }
  return out;
}

function writeEvidence(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o644, flag: "wx" });
}

async function windowInactive(gatewayOrigin: string, apiKey: string, fetchImpl: typeof fetch): Promise<boolean> {
  const check = await checkKey(gatewayOrigin, apiKey, fetchImpl);
  return check.httpStatus === 200 && check.windowActive === false;
}

async function selfRevoke(gatewayOrigin: string, apiKey: string, alias: string | undefined, fetchImpl: typeof fetch): Promise<boolean> {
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

/** What the window changes: the entry a reviewed spec describes, entries to take out, or the resident sets. */
export type RosterWindowChange =
  | { config: RosterConfig; spec: RosterServingSpec; specSha256: string }
  | { config: RosterRemoveConfig | RosterResidentsConfig };

export type RosterWindowParams = RosterWindowChange & {
  gatewayOrigin: string;
  apiKey: string;
  ttlSeconds: number;
  baseline: GuardBaseline;
};

export interface RosterWindowDeps {
  fetch: typeof fetch;
  promoteTransactionally: typeof promoteTransactionally;
  removeTransactionally: typeof removeTransactionally;
  residentsTransactionally: typeof residentsTransactionally;
  /** The resident sets in the llama-swap config on disk right now (INFER-746). */
  readResidentSets: () => string[][];
  /** Why these models may not leave the roster: the gateway's routing table still sends work to one (INFER-773). */
  activeRouteProblem: (models: readonly string[]) => string | null;
  promotionPending: () => boolean;
  readUnits: (units: readonly string[]) => Promise<ProtectedUnitState[]>;
  readSample: () => Promise<HostSample>;
  runMaintenanceWindowCommand: typeof runMaintenanceWindowCommand;
  removeAttestation: (key: string) => void;
  writeAttestation: (key: string, body: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  signal: AbortSignal;
  log: (message: string) => void;
  rosterKeyAlias: string | undefined;
  /**
   * INFER-671: on an agent start, the resident set and live gateway commit the owner approved,
   * checked right after the window opens; a reason stops the run before anything changes.
   */
  openingApprovalDrift?: (openingModels: ReadonlyArray<{ model: string }>) => string | null;
}

export interface RosterWindowRunResult {
  verdict: "GO" | "NO-GO";
  endStateVerified: boolean;
  windowOpened: boolean;
  windowClosed: boolean;
  promoted: boolean;
  promoteOk: boolean;
  rolledBack: boolean;
  recoveryNeeded: boolean;
  mutated: boolean;
  restoreTarget: string | null;
  residency: string[];
  residencyRead: boolean;
  anomaly: string | null;
  attestationWritten: boolean;
  attestationRemoved: boolean;
  /** The first resident set was loaded together with enough memory left, or there was none to prove. */
  residentsProven: boolean;
  proof: { usableGib: number; seconds: number } | null;
  /** Backup of the config before a change that went through; null when nothing was written or it rolled back. */
  backupId: string | null;
  keySelfRevoked: boolean;
  startError: string | null;
  closeError: string | null;
  childError: string | null;
  promoteError: string | null;
  windowEvidence: Awaited<ReturnType<typeof runMaintenanceWindowCommand>> | null;
}

async function listedModels(fetchImpl: typeof fetch): Promise<unknown[]> {
  const body = (await (await fetchImpl(`${LLAMASWAP_ORIGIN}/v1/models`, { signal: AbortSignal.timeout(10_000) })).json()) as { data?: Array<{ id?: unknown }> };
  return (body.data ?? []).map((m) => m.id);
}

export async function executeRosterWindow(
  params: RosterWindowParams,
  deps: RosterWindowDeps,
): Promise<RosterWindowRunResult> {
  const { config, gatewayOrigin, apiKey, ttlSeconds, baseline } = params;
  const change = "spec" in params ? params : null;
  const removal = config.action === "remove" ? config : null;
  const residents = config.action === "residents" ? config : null;
  const key = change !== null ? change.spec.key : removal !== null ? removedModelsText(removal.models) : "the resident sets";
  const fetchImpl = deps.fetch;
  let windowOpened = false;
  /** Set just before the transaction starts: before it, nothing on the box has changed. */
  let mutated = false;
  let startError: string | null = null;
  let closeError: string | null = null;
  let promoted = false;
  /** The transaction finished without error (also when the entry already matched). */
  let promoteOk = false;
  let rolledBack = false;
  let promoteError: string | null = null;
  let recoveryNeeded = false;
  let targets: string[] = [];
  let residency: string[] = [];
  let residencyRead = false;
  let anomaly: string | null = null;
  let residentsProven = false;
  let proof: RosterWindowRunResult["proof"] = null;
  /** Why the proof failed: the transaction wraps it in its own rollback error. */
  let proofProblem: string | null = null;
  let attestationWritten = false;
  let attestationRemoved = false;
  let backupId: string | null = null;
  let windowEvidence: Awaited<ReturnType<typeof runMaintenanceWindowCommand>> | null = null;
  const checkHost = async (): Promise<void> => {
    try {
      const units = await deps.readUnits([...GUARDED_UNITS, ...WATCHED_UNITS]);
      const found = hostAnomaly(baseline, await deps.readSample(), units);
      if (found !== null && anomaly === null) anomaly = found;
      const swap = (await deps.readUnits(["llama-swap.service"]))[0];
      if (swap?.activeState !== "active" && anomaly === null) anomaly = `llama-swap.service is ${swap?.activeState ?? "missing"}`;
    } catch (err) {
      if (anomaly === null) anomaly = `host check failed: ${errorText(err)}`;
    }
  };
  // Released only when nothing is left half-done: residency proven equal to before, no recovery
  // record, no OOM kill and no change to the guarded units.
  const safeToRelease = (): boolean => anomaly === null && (!mutated || (!recoveryNeeded && residencyRead && residency.length === 0));

  let childError: string | null = null;
  let childThrown: unknown = undefined;
  const changeInsideWindow = async (opened: MaintenanceWindowOpeningEvidence, deadlineAt: number): Promise<number> => {
    deps.log(`window open (exclusive); ${opened.runningModels.length} model(s) reported resident`);
    // One confirmed m5-jobd hold must cover the whole window (INFER-604); an older gateway that may
    // renew mid-window, or a hold that ends first, stops here before anything changes.
    const hold = windowHoldCovers(opened);
    if (hold !== null) throw new Error(`the maintenance window is not covered by one job-queue hold: ${hold}`);
    const drift = deps.openingApprovalDrift?.(opened.runningModels) ?? null;
    // GateBAbort keeps the (content-free) reason in the receipt: model names and commit prefixes only.
    if (drift !== null) throw new GateBAbort(`${drift}; not starting the change`);
    targets = restoreTargets(opened.runningModels, deps.readResidentSets());
    // Residency as llama-swap reports it now; anything unexpected stops before the change.
    const before = await readResidency(fetchImpl);
    residencyRead = true;
    residency = residencyMatches(before, targets);
    if (residency.length > 0) throw new Error(`residency differs from the window's evidence: ${residency.join("; ")}`);
    // Residency must be the same afterwards, and a removed model cannot be loaded again.
    if (removal !== null) {
      const loaded = removal.models.find((model) => targets.includes(model));
      if (loaded !== undefined) throw new GateBAbort(`${loaded} is loaded; not removing it until another model is loaded or none is`);
      const listed = await listedModels(fetchImpl);
      const unlisted = removal.models.find((model) => !listed.includes(model));
      if (unlisted !== undefined) throw new GateBAbort(`llama-swap does not list ${unlisted}; it does not run the config on disk`);
      // A route may have been adopted since the preflight looked.
      const routed = deps.activeRouteProblem(removal.models);
      if (routed !== null) throw new GateBAbort(routed);
    }
    if (change?.config.requireToolChoiceNoneStrip === true) {
      const res = await fetchImpl(`${gatewayOrigin}/admin/maintenance/window`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.any([AbortSignal.timeout(5_000), deps.signal]),
      });
      if (res.status !== 200) {
        throw new Error(`the running gateway window/capability re-check returned HTTP ${res.status}`);
      }
      const liveBody = await res.json().catch(() => null) as { toolChoiceNone?: unknown } | null;
      if (!sameActiveExclusiveWindow(liveBody, opened)) {
        throw new Error("the original exclusive maintenance window is no longer active on the gateway; aborting before mutation");
      }
      if (!gatewayToolChoiceNoneStripped(liveBody?.toolChoiceNone)) {
        throw new Error(`the running gateway no longer advertises toolChoiceNone="strip-tools-v1" required by ${key}`);
      }
    }
    deps.signal.throwIfAborted();
    // Every step after this point is bounded; together they fit the mutation budget.
    const leftSeconds = Math.floor((deadlineAt - deps.now()) / 1000);
    if (leftSeconds < ROSTER_LIMITS.mutationBudgetSeconds) {
      throw new Error(`only ${leftSeconds} s of the window left (< ${ROSTER_LIMITS.mutationBudgetSeconds} s needed); not starting the change`);
    }
    deps.log(`${config.action} ${key} (restore afterwards: ${targets.join(", ") || "nothing"})`);
    mutated = true;
    // From here on residency must be proven again after restoration.
    residencyRead = false;
    residency = [];
    // An old attestation must never describe a new (or rolled-back) entry: none until it matches.
    // A removal that rolls back leaves the entry as it was, so its attestation goes only afterwards.
    if (change !== null) deps.removeAttestation(key);
    try {
      if (residents !== null) {
        const result = await deps.residentsTransactionally({ sets: residents.sets, ttl: residents.ttl }, {
          restartCommand: RESTART,
          prove: async () => {
            const first = residents.sets[0];
            try {
              if (first !== undefined) proof = await proveLoadedTogether(first, residents.minFreeGib, fetchImpl, deps);
            } catch (err) {
              proofProblem = errorText(err);
              throw err;
            }
            residentsProven = true;
          },
        });
        promoted = result.unchanged !== true;
        backupId = result.backupPath === "" ? null : result.backupPath;
        promoteOk = true;
        deps.log(promoted ? `resident sets are now ${residentSetsText(residents.sets)}` : "the live config already has these resident sets; proven again");
      } else if (removal !== null) {
        backupId = (await deps.removeTransactionally(removal.models, { restartCommand: RESTART })).backupPath;
        promoted = promoteOk = true;
        deps.log(`${key} removed from the roster`);
      } else if (change !== null) {
        const result = await deps.promoteTransactionally(change.spec, { replace: change.config.action === "replace", restartCommand: RESTART, maxServed: change.config.maxServed });
        promoted = result.unchanged !== true;
        backupId = result.backupPath === "" ? null : result.backupPath;
        promoteOk = true;
        deps.log(result.unchanged === true ? "the live entry already matches the spec; nothing changed" : `${key} promoted and warmed up`);
      }
    } catch (err) {
      promoteError = proofProblem === null || errorText(err) === proofProblem ? errorText(err) : `${errorText(err)}: ${proofProblem}`;
      const rawPromoteMsg = err instanceof Error ? err.message : "";
      rolledBack = err instanceof PromotionRolledBackError;
      recoveryNeeded = deps.promotionPending();
      // Someone else holds the promotion lock: their transaction may be mid-flight, so llama-swap is
      // not ours to unload or restore. Keep the fence until its TTL and stop.
      if (/another promotion holds|could not take/.test(rawPromoteMsg)) anomaly ??= "another promote-manual holds the llama-swap lock";
      deps.log(`promotion failed${rolledBack ? " and rolled back" : ""}: ${promoteError}`);
    }
    if (anomaly !== null) throw new Error(`stopping before touching llama-swap again: ${anomaly}`);
    if (promoteOk && removal !== null) {
      attestationRemoved = true;
      for (const model of removal.models) {
        try {
          deps.removeAttestation(model);
        } catch (err) {
          attestationRemoved = false;
          deps.log(`attestation of ${model} not removed: ${errorText(err)}`);
        }
      }
    }
    if (promoteOk && change !== null) {
      // The attestation describes the roster entry, which now matches the reviewed spec.
      try {
        deps.writeAttestation(key, `${JSON.stringify(attestationFor({ spec: change.spec, config: change.config, specSha256: change.specSha256, at: new Date(deps.now()) }), null, 2)}\n`);
        attestationWritten = true;
      } catch (err) {
        deps.log(`attestation not written: ${errorText(err)}`);
      }
    }
    await checkHost();
    if (recoveryNeeded) throw new Error("an interrupted promotion left its recovery record; not touching llama-swap further");
    residencyRead = false;
    // Sets that were just taken away (or rolled back) decide what can be loaded together now.
    targets = restorableUnder(targets, deps.readResidentSets());
    residency = await restoreResidency(targets, fetchImpl, deps);
    residencyRead = true;
    deps.log(residency.length === 0 ? `residency restored (${targets.join(", ") || "nothing loaded"})` : `residency NOT restored: ${residency.join("; ")}`);
    await checkHost();
    return promoteError === null && residency.length === 0 && anomaly === null ? 0 : 1;
  };

  try {
    windowEvidence = await deps.runMaintenanceWindowCommand(
      {
        baseUrl: gatewayOrigin, ttlSeconds, drainTimeoutSeconds: ROSTER_LIMITS.drainSeconds,
        abortBeforeExpirySeconds: ROSTER_LIMITS.abortBeforeExpirySeconds, command: ["roster-change"],
      },
      {
        fetch: fetchImpl,
        apiKey,
        signal: deps.signal,
        canReleaseWindow: safeToRelease,
        runChild: async (_command, opened, _signal, deadlineAt) => {
          windowOpened = true;
          try {
            return await changeInsideWindow(opened, deadlineAt);
          } catch (err) {
            childThrown = err;
            childError = errorText(err);
            // Also an early stop (hold or residency refusal) proves host health before "clean".
            await checkHost();
            throw err;
          }
        },
      },
    );
  } catch (err) {
    const message = errorText(err);
    const rawMessage = err instanceof Error ? err.message : "";
    if (!windowOpened) startError = message;
    // The child's own error comes back after a verified release; only other errors are close errors.
    else if (err !== childThrown) {
      closeError = /^maintenance window retained/.test(rawMessage)
        ? "maintenance window retained until server expiry"
        : message;
    }
  }
  const windowClosed = await windowInactive(gatewayOrigin, apiKey, fetchImpl);
  const endStateVerified = windowClosed && !recoveryNeeded && anomaly === null && closeError === null && (!mutated || (residencyRead && residency.length === 0));
  const verdict: "GO" | "NO-GO" = endStateVerified && promoteOk && residencyRead && residency.length === 0 && (residents !== null ? residentsProven : removal !== null ? attestationRemoved : attestationWritten) ? "GO" : "NO-GO";
  const keySelfRevoked = endStateVerified ? await selfRevoke(gatewayOrigin, apiKey, deps.rosterKeyAlias, fetchImpl) : false;
  return {
    verdict,
    endStateVerified,
    windowOpened,
    windowClosed,
    promoted,
    promoteOk,
    rolledBack,
    recoveryNeeded,
    mutated,
    restoreTarget: targets.join(", ") || null,
    residency,
    residencyRead,
    anomaly,
    attestationWritten,
    attestationRemoved,
    residentsProven,
    proof,
    backupId,
    keySelfRevoked,
    startError,
    closeError,
    childError,
    promoteError,
    windowEvidence,
  };
}

export interface RosterRecoverWindowParams {
  gatewayOrigin: string;
  apiKey: string;
  ttlSeconds: number;
  baseline: GuardBaseline;
}

export interface RosterRecoverWindowDeps {
  fetch: typeof fetch;
  recoverTransactionally: () => Promise<{ recovered: boolean; backupId: string | null }>;
  readResidentSets: () => string[][];
  promotionPending: () => boolean;
  readUnits: (units: readonly string[]) => Promise<ProtectedUnitState[]>;
  readSample: () => Promise<HostSample>;
  runMaintenanceWindowCommand: typeof runMaintenanceWindowCommand;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  signal: AbortSignal;
  log: (message: string) => void;
  rosterKeyAlias: string | undefined;
}

export interface RosterRecoverWindowRunResult {
  mode: "recover";
  verdict: "GO" | "NO-GO";
  endStateVerified: boolean;
  windowOpened: boolean;
  windowClosed: boolean;
  recovered: boolean;
  recoveredBackupId: string | null;
  recoveryNeeded: boolean;
  mutated: boolean;
  restoreTarget: string | null;
  residency: string[];
  residencyRead: boolean;
  anomaly: string | null;
  keySelfRevoked: boolean;
  startError: string | null;
  closeError: string | null;
  childError: string | null;
  promoteError: string | null;
  windowEvidence: Awaited<ReturnType<typeof runMaintenanceWindowCommand>> | null;
}

/**
 * Recover an interrupted promote-manual transaction strictly inside a verified exclusive
 * maintenance window held through residency restoration (INFER-620).
 */
export async function executeRosterRecoverWindow(
  params: RosterRecoverWindowParams,
  deps: RosterRecoverWindowDeps,
): Promise<RosterRecoverWindowRunResult> {
  const { gatewayOrigin, apiKey, ttlSeconds, baseline } = params;
  const fetchImpl = deps.fetch;
  let windowOpened = false;
  let mutated = false;
  let startError: string | null = null;
  let closeError: string | null = null;
  let childError: string | null = null;
  let childThrown: unknown = undefined;
  let promoteError: string | null = null;
  let recovered = false;
  let recoveredBackupId: string | null = null;
  let recoveryNeeded = deps.promotionPending();
  let targets: string[] = [];
  let residency: string[] = [];
  let residencyRead = false;
  let anomaly: string | null = null;
  let windowEvidence: Awaited<ReturnType<typeof runMaintenanceWindowCommand>> | null = null;

  const checkHost = async (): Promise<void> => {
    try {
      const units = await deps.readUnits([...GUARDED_UNITS, ...WATCHED_UNITS]);
      const found = hostAnomaly(baseline, await deps.readSample(), units);
      if (found !== null && anomaly === null) anomaly = found;
      const swap = (await deps.readUnits(["llama-swap.service"]))[0];
      if (swap?.activeState !== "active" && anomaly === null) anomaly = `llama-swap.service is ${swap?.activeState ?? "missing"}`;
    } catch (err) {
      if (anomaly === null) anomaly = `host check failed: ${errorText(err)}`;
    }
  };
  const safeToRelease = (): boolean => anomaly === null && (!mutated || (!recoveryNeeded && residencyRead && residency.length === 0));

  const recoverInsideWindow = async (opened: MaintenanceWindowOpeningEvidence, deadlineAt: number): Promise<number> => {
    deps.log(`window open (exclusive, recover); ${opened.runningModels.length} model(s) reported resident`);
    const hold = windowHoldCovers(opened);
    if (hold !== null) throw new Error(`the maintenance window is not covered by one job-queue hold: ${hold}`);
    // Not refused when several are loaded: the interrupted change may have been to the resident sets.
    targets = readyModels(opened.runningModels);
    const before = await readResidency(fetchImpl);
    residencyRead = true;
    residency = residencyMatches(before, targets);
    if (residency.length > 0) throw new Error(`residency differs from the window's evidence: ${residency.join("; ")}`);
    deps.signal.throwIfAborted();
    if (!deps.promotionPending()) {
      throw new Error("no interrupted promotion recorded (promote.pending is absent); nothing to recover");
    }
    const leftSeconds = Math.floor((deadlineAt - deps.now()) / 1000);
    if (leftSeconds < ROSTER_LIMITS.mutationBudgetSeconds) {
      throw new Error(`only ${leftSeconds} s of the window left (< ${ROSTER_LIMITS.mutationBudgetSeconds} s needed); not starting recovery`);
    }
    deps.log(`recovering interrupted promotion (restore afterwards: ${targets.join(", ") || "nothing"})`);
    mutated = true;
    residencyRead = false;
    residency = [];
    try {
      const result = await deps.recoverTransactionally();
      recovered = result.recovered;
      recoveredBackupId = result.backupId;
      recoveryNeeded = deps.promotionPending();
      if (!recovered) throw new Error("no interrupted promotion recorded inside lock");
      deps.log(`recovered ${recoveredBackupId}`);
    } catch (err) {
      promoteError = errorText(err);
      const rawPromoteMsg = err instanceof Error ? err.message : "";
      recoveryNeeded = deps.promotionPending();
      if (/another promotion holds|could not take/.test(rawPromoteMsg)) anomaly ??= "another promote-manual holds the llama-swap lock";
      deps.log(`recovery failed: ${promoteError}`);
    }
    if (anomaly !== null) throw new Error(`stopping before touching llama-swap again: ${anomaly}`);
    await checkHost();
    if (recoveryNeeded) throw new Error("an interrupted promotion left its recovery record; not touching llama-swap further");
    residencyRead = false;
    // Sets that were just taken away (or rolled back) decide what can be loaded together now.
    targets = restorableUnder(targets, deps.readResidentSets());
    residency = await restoreResidency(targets, fetchImpl, deps);
    residencyRead = true;
    deps.log(residency.length === 0 ? `residency restored (${targets.join(", ") || "nothing loaded"})` : `residency NOT restored: ${residency.join("; ")}`);
    await checkHost();
    return promoteError === null && recovered && residency.length === 0 && anomaly === null ? 0 : 1;
  };

  try {
    windowEvidence = await deps.runMaintenanceWindowCommand(
      {
        baseUrl: gatewayOrigin, ttlSeconds, drainTimeoutSeconds: ROSTER_LIMITS.drainSeconds,
        abortBeforeExpirySeconds: ROSTER_LIMITS.abortBeforeExpirySeconds, command: ["roster-recover"],
      },
      {
        fetch: fetchImpl,
        apiKey,
        signal: deps.signal,
        canReleaseWindow: safeToRelease,
        runChild: async (_command, opened, _signal, deadlineAt) => {
          windowOpened = true;
          try {
            return await recoverInsideWindow(opened, deadlineAt);
          } catch (err) {
            childThrown = err;
            childError = errorText(err);
            await checkHost();
            throw err;
          }
        },
      },
    );
  } catch (err) {
    const message = errorText(err);
    const rawMessage = err instanceof Error ? err.message : "";
    if (!windowOpened) startError = message;
    else if (err !== childThrown) {
      closeError = /^maintenance window retained/.test(rawMessage)
        ? "maintenance window retained until server expiry"
        : message;
    }
  }
  const windowClosed = await windowInactive(gatewayOrigin, apiKey, fetchImpl);
  const endStateVerified = windowClosed && !recoveryNeeded && anomaly === null && closeError === null && (!mutated || (residencyRead && residency.length === 0));
  const verdict: "GO" | "NO-GO" = endStateVerified && recovered && residencyRead && residency.length === 0 ? "GO" : "NO-GO";
  const keySelfRevoked = endStateVerified ? await selfRevoke(gatewayOrigin, apiKey, deps.rosterKeyAlias, fetchImpl) : false;
  return {
    mode: "recover",
    verdict,
    endStateVerified,
    windowOpened,
    windowClosed,
    recovered,
    recoveredBackupId,
    recoveryNeeded,
    mutated,
    restoreTarget: targets.join(", ") || null,
    residency,
    residencyRead,
    anomaly,
    keySelfRevoked,
    startError,
    closeError,
    childError,
    promoteError,
    windowEvidence,
  };
}

async function staticRecoverProblems(gatewayOrigin: string): Promise<{
  problems: string[];
  facts: Record<string, unknown>;
  sample: HostSample;
  units: ProtectedUnitState[];
}> {
  const problems: string[] = [];
  if (process.getuid?.() !== 0) problems.push("the runner must run as root (the live llama-swap config is root-owned)");
  let pendingRecovery = false;
  let backupId: string | null = null;
  let backupExists = false;
  try {
    const pending = readPendingRecovery();
    pendingRecovery = pending.pending;
    if (!pending.pending) {
      problems.push("no interrupted promotion recorded (promote.pending is absent)");
    } else {
      backupId = pending.backupId;
      backupExists = pending.backupExists;
      if (!pending.backupExists) problems.push(`recovery backup ${pending.backupId} is missing`);
    }
  } catch (err) {
    problems.push(`recovery record invalid: ${errorText(err)}`);
  }
  problems.push(...await listenerProblems(gatewayOrigin));
  const units = await readUnits([...GUARDED_UNITS, "llama-swap.service", ...WATCHED_UNITS]);
  for (const u of units) if (!(WATCHED_UNITS as readonly string[]).includes(u.unit) && u.activeState !== "active") problems.push(`${u.unit} is ${u.activeState}`);
  const sample = await readSample();
  if (sample.oomKill === null) problems.push("oom_kill unreadable");
  if (sample.usableBytes < ROSTER_LIMITS.minUsableBytes) problems.push("usable memory below 8 GiB");
  let runnerRelease: string | null = null;
  try {
    runnerRelease = (await run("/usr/bin/git", ["-c", `safe.directory=${process.cwd()}`, "rev-parse", "HEAD"], { env: childEnv(), timeout: 10_000 })).stdout.trim();
  } catch { /* recorded as null */ }
  return {
    problems,
    sample,
    units,
    facts: {
      mode: "recover",
      pendingRecovery,
      backupId,
      backupExists,
      gatewayOrigin,
      runnerRelease,
      protected: units.map((u) => ({ unit: u.unit, activeState: u.activeState })),
      usableGiB: Math.round((sample.usableBytes / 1024 ** 3) * 100) / 100,
      oomKill: sample.oomKill,
      uid: process.getuid?.() ?? null,
    },
  };
}

async function mainRecover(args: string[]): Promise<void> {
  const envText = readFileSync(GATEWAY_ENV, "utf8");
  const gatewayOrigin = gatewayOriginFromEnv(envText);
  if (args.includes("--dry-run")) {
    const { problems, facts } = await staticRecoverProblems(gatewayOrigin);
    let keyCheck: KeyCheck | null = null;
    if (args.includes("--check-key")) {
      const key = readMaintenanceKey(process.env);
      keyCheck = await checkKey(gatewayOrigin, key, boundFetch([gatewayOrigin]));
      problems.push(...keyCheckProblems(keyCheck));
    }
    const gatewayRequests = keyCheck === null ? 0 : 1;
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, gatewayRequests, ready: problems.length === 0, problems, keyCheck, ...facts }, null, 2));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }
  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  const runId = flag("--run-id", args);
  if (runId === undefined) throw new Error("--run-id is required");
  const apiKey = readMaintenanceKey(process.env);
  assertKeyShape(apiKey);
  const outDir = evidenceDir(runId, new Date().toISOString().replace(/[:.]/g, "-"));

  const pre = await staticRecoverProblems(gatewayOrigin);
  const summary = { ...pre.facts, windowEnd: windowEndRaw };
  writeEvidence(join(outDir, "plan.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const fetchImpl = boundFetch([gatewayOrigin, LLAMASWAP_ORIGIN]);
  let ttlSeconds = 0;
  try {
    ttlSeconds = rosterWindowTtlSeconds(Date.now(), windowEnd, ROSTER_RECOVER_WINDOW_SECONDS);
  } catch (err) {
    pre.problems.push(errorText(err));
  }
  if (pre.problems.length > 0) {
    const inactive = await windowInactive(gatewayOrigin, apiKey, fetchImpl);
    writeEvidence(join(outDir, "receipt.json"), `${JSON.stringify({
      ...summary, mode: "recover", verdict: "NO-GO", startError: `preflight failed: ${pre.problems.join("; ")}`,
      closeError: null, childError: null, promoteError: null, windowOpened: false, windowClosed: inactive,
      recovered: false, recoveredBackupId: null, recoveryNeeded: promotionPending(), mutated: false,
      restoreTarget: null, residency: [], residencyRead: true, anomaly: null, keySelfRevoked: false,
    }, null, 2)}\n`);
    throw new Error(`preflight failed: ${pre.problems.join("; ")}`);
  }
  const guarded = pre.units.filter((u) => u.unit !== "llama-swap.service");
  const baseline: GuardBaseline = { oomKill: pre.sample.oomKill!, protectedUnits: guarded };
  const termination = new AbortController();
  const onSignal = (s: NodeJS.Signals): void => termination.abort(new Error(`interrupted by ${s}`));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);
  const result = await executeRosterRecoverWindow(
    { gatewayOrigin, apiKey, ttlSeconds, baseline },
    {
      fetch: fetchImpl,
      recoverTransactionally,
      readResidentSets,
      promotionPending,
      readUnits,
      readSample,
      runMaintenanceWindowCommand,
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      signal: termination.signal,
      log,
      rosterKeyAlias: process.env["ROSTER_KEY_ALIAS"],
    },
  );
  if (result.windowEvidence !== null) {
    writeEvidence(join(outDir, "window.json"), `${JSON.stringify(result.windowEvidence, null, 2)}\n`);
  }
  const { windowEvidence: _omitWindowEvidence, endStateVerified, ...receiptFields } = result;
  void _omitWindowEvidence;
  writeEvidence(join(outDir, "receipt.json"), `${JSON.stringify({ ...summary, ttlSeconds, ...receiptFields }, null, 2)}\n`);
  writeEvidence(join(outDir, "summary.md"), renderRosterRecoverSummary({
    verdict: result.verdict,
    recovered: result.recovered,
    backupId: result.recoveredBackupId,
    restore: result.restoreTarget,
    residency: result.residency,
    windowClosed: result.windowClosed,
    closeError: result.closeError,
    anomaly: result.anomaly,
    startError: result.startError ?? result.promoteError ?? result.childError,
  }));
  log(`${result.verdict}. Window ${result.windowClosed ? "not active" : "STILL ACTIVE"}. Receipt in ${outDir}`);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(s, onSignal);
  if (!endStateVerified || result.verdict !== "GO") process.exitCode = 1;
}

/** Grouping that `op roster residents` did not write counts as no sets: then at most one model is restored, as before INFER-746. */
export function readResidentSets(configPath: string = PROMOTION_DEFAULTS.configPath): string[][] {
  const text = readFileSync(configPath, "utf8");
  try {
    return residentSetsIn(text);
  } catch {
    return [];
  }
}

/**
 * INFER-773: the gateway keeps following its routing table after a removal, so none of its routes may name
 * a model that goes. That is the adopted database when gateway.env names one, otherwise the deployed JSON.
 * Checked whether or not routing by table is switched on; a table that cannot be read refuses too.
 */
export function activeRouteProblem(models: readonly string[], envText: string): string | null {
  const path = lastEnvValue(envText, "HOMESERVER_ROUTING_TABLE_PATH") ?? join(dirname(GATEWAY_DEPLOYED_COMMIT_PATH), "docs/m5-routing.json");
  try {
    const routes = Object.entries(loadRoutingTable(path).routing).filter(([, route]) => route?.model != null && models.includes(route.model));
    if (routes.length === 0) return null;
    const shown = routes.slice(0, 3).map(([task, route]) => `${task} to ${route.model}`); // op hides a longer detail
    return `the gateway's routing table still sends ${shown.join(", ")}${routes.length > shown.length ? ` and ${routes.length - shown.length} more` : ""}; adopt a reviewed table without it first`;
  } catch (err) {
    if (err instanceof ConstitutionalRouteBlockedError) return "the gateway's routing database is blocked, so its routes cannot be checked; resolve the block first";
    return "the gateway's routing table cannot be read, so a route to a removed model cannot be ruled out";
  }
}

/** Read-only checks of a change without a spec: the live config can take it, and the host is as healthy as any change requires. */
async function staticConfigProblems(config: RosterRemoveConfig | RosterResidentsConfig, configSha256: string, gatewayOrigin: string, envText: string): Promise<{
  problems: string[];
  facts: Record<string, unknown>;
  sample: HostSample;
  units: ProtectedUnitState[];
}> {
  const problems: string[] = [];
  if (process.getuid?.() !== 0) problems.push("the runner must run as root (the live llama-swap config is root-owned)");
  problems.push(...await listenerProblems(gatewayOrigin));
  let live: string | null = null;
  try {
    live = readFileSync(PROMOTION_DEFAULTS.configPath, "utf8");
  } catch {
    problems.push("the live llama-swap config cannot be read");
  }
  let applicable = false;
  let liveSets: string | null = null;
  if (live !== null) try {
    if (config.action === "remove") removeEntryBlocks(live, config.models);
    else {
      liveSets = residentSetsText(residentSetsIn(live));
      applyResidentChange(live, config);
    }
    applicable = true;
  } catch (err) {
    // Written by our own guard: it names the model id and line numbers, never the config's content.
    problems.push(err instanceof Error ? err.message : "the live config cannot take the change");
  }
  if (config.action === "remove") {
    const routed = activeRouteProblem(config.models, envText);
    if (routed !== null) problems.push(routed);
  }
  // The gateway may never count on models staying loaded together that llama-swap would evict.
  if (config.action === "residents") try {
    const broken = promisedSetsBroken(lastEnvValue(envText, "HOMESERVER_RESIDENT_SETS"), config.sets);
    if (broken.length > 0) problems.push(`HOMESERVER_RESIDENT_SETS still names ${residentSetsText(broken)}; change it and restart the gateway first`);
  } catch {
    problems.push("HOMESERVER_RESIDENT_SETS in gateway.env is invalid");
  }
  if (promotionPending()) problems.push("an earlier promotion was interrupted (promote.pending): recovery needs the owner and a fresh exclusive window (INFER-620)");
  const units = await readUnits([...GUARDED_UNITS, "llama-swap.service", ...WATCHED_UNITS]);
  for (const u of units) if (!(WATCHED_UNITS as readonly string[]).includes(u.unit) && u.activeState !== "active") problems.push(`${u.unit} is ${u.activeState}`);
  const sample = await readSample();
  if (sample.oomKill === null) problems.push("oom_kill unreadable");
  if (sample.usableBytes < ROSTER_LIMITS.minUsableBytes) problems.push("usable memory below 8 GiB");
  let runnerRelease: string | null = null;
  try {
    runnerRelease = (await run("/usr/bin/git", ["-c", `safe.directory=${process.cwd()}`, "rev-parse", "HEAD"], { env: childEnv(), timeout: 10_000 })).stdout.trim();
  } catch { /* recorded as null */ }
  return {
    problems,
    sample,
    units,
    facts: {
      mode: config.action,
      ticket: config.ticket,
      action: config.action,
      ...(config.action === "remove" ? { model: removedModelsText(config.models), removable: applicable } : { model: residentSetsText(config.sets), applicable, liveSets, minFreeGib: config.minFreeGib }),
      configSha256,
      rosterSize: live === null ? 0 : existingKeys(live).size,
      gatewayOrigin,
      runnerRelease,
      worktreeClean: await checkoutCleanAsOwner(),
      protected: units.map((u) => ({ unit: u.unit, activeState: u.activeState })),
      usableGiB: Math.round((sample.usableBytes / 1024 ** 3) * 100) / 100,
      oomKill: sample.oomKill,
      uid: process.getuid?.() ?? null,
    },
  };
}

/** Take entries out of the roster (INFER-750) or change the resident sets (INFER-746) inside the same verified exclusive window. */
async function mainWithoutSpec(args: string[], action: "remove" | "residents"): Promise<void> {
  const text = readFileSync(resolve(process.cwd(), flag("--config", args) ?? (action === "remove" ? DEFAULT_REMOVE_CONFIG : DEFAULT_RESIDENTS_CONFIG)), "utf8");
  const config = action === "remove" ? parseRosterRemoveConfig(text) : parseRosterResidentsConfig(text);
  const configSha256 = createHash("sha256").update(text).digest("hex");
  const envText = readFileSync(GATEWAY_ENV, "utf8");
  const gatewayOrigin = gatewayOriginFromEnv(envText);
  if (args.includes("--dry-run")) {
    const { problems, facts } = await staticConfigProblems(config, configSha256, gatewayOrigin, envText);
    let keyCheck: KeyCheck | null = null;
    if (args.includes("--check-key")) {
      keyCheck = await checkKey(gatewayOrigin, readMaintenanceKey(process.env), boundFetch([gatewayOrigin]));
      problems.push(...keyCheckProblems(keyCheck));
    }
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, gatewayRequests: keyCheck === null ? 0 : 1, ready: problems.length === 0, problems, keyCheck, ...facts }, null, 2));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }
  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  const runId = flag("--run-id", args);
  if (runId === undefined) throw new Error("--run-id is required");
  const apiKey = readMaintenanceKey(process.env);
  assertKeyShape(apiKey);
  const outDir = evidenceDir(runId, new Date().toISOString().replace(/[:.]/g, "-"));

  const pre = await staticConfigProblems(config, configSha256, gatewayOrigin, envText);
  const runnerRelease = typeof pre.facts["runnerRelease"] === "string" ? pre.facts["runnerRelease"] : null;
  pre.problems.push(...rosterApprovalPinProblems(process.env, { configSha256, specSha256: null }, runnerRelease, pre.facts["worktreeClean"] === true));
  const summary = { ...pre.facts, windowEnd: windowEndRaw };
  writeEvidence(join(outDir, "plan.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const fetchImpl = boundFetch([gatewayOrigin, LLAMASWAP_ORIGIN]);
  let ttlSeconds = 0;
  try {
    ttlSeconds = rosterWindowTtlSeconds(Date.now(), windowEnd, config.windowSeconds);
  } catch (err) {
    pre.problems.push(errorText(err));
  }
  if (pre.problems.length > 0) {
    const inactive = await windowInactive(gatewayOrigin, apiKey, fetchImpl);
    writeEvidence(join(outDir, "receipt.json"), `${JSON.stringify({
      ...summary, verdict: "NO-GO", startError: `preflight failed: ${pre.problems.join("; ")}`, closeError: null, childError: null,
      windowOpened: false, windowClosed: inactive, promoted: false, promoteOk: false, rolledBack: false, recoveryNeeded: promotionPending(),
      mutated: false, restoreTarget: null, residency: [], residencyRead: true, anomaly: null, attestationRemoved: false, residentsProven: false, keySelfRevoked: false,
    }, null, 2)}\n`);
    throw new Error(`preflight failed: ${pre.problems.join("; ")}`);
  }
  const baseline: GuardBaseline = { oomKill: pre.sample.oomKill!, protectedUnits: pre.units.filter((u) => u.unit !== "llama-swap.service") };
  await runWindow({ config, gatewayOrigin, apiKey, ttlSeconds, baseline }, config.action === "remove" ? removedModelsText(config.models) : "resident sets", summary, outDir, fetchImpl);
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--recover")) return mainRecover(args);
  if (args.includes("--remove")) return mainWithoutSpec(args, "remove");
  if (args.includes("--residents")) return mainWithoutSpec(args, "residents");
  const inputs = readInputs(args);
  const { config, spec } = inputs;
  if (args.includes("--dry-run")) {
    const { problems, facts } = await staticProblems(inputs);
    let keyCheck: KeyCheck | null = null;
    let grantOnlyLive: boolean | null = null;
    let gatewayToolChoiceNone: boolean | null = null;
    if (args.includes("--check-key")) {
      const key = readMaintenanceKey(process.env);
      keyCheck = await checkKey(inputs.gatewayOrigin, key, boundFetch([inputs.gatewayOrigin]));
      problems.push(...keyCheckProblems(keyCheck));
      gatewayToolChoiceNone = gatewayToolChoiceNoneStripped(keyCheck.toolChoiceNone);
      if (config.requireToolChoiceNoneStrip === true && !gatewayToolChoiceNone) {
        problems.push(`the running gateway does not advertise toolChoiceNone="strip-tools-v1" required by ${spec.key} (deploy the INFER-608 gateway first)`);
      }
      if (config.grantOnly) {
        grantOnlyLive = await probeGrantOnly(inputs.gatewayOrigin, key, spec.key, boundFetch([inputs.gatewayOrigin]));
        if (!grantOnlyLive) problems.push(`the running gateway does not refuse ${spec.key} to keys that do not name it (deploy and restart the grant-only gateway first)`);
      }
    }
    const gatewayRequests = keyCheck === null ? 0 : config.grantOnly ? 2 : 1;
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, gatewayRequests, ready: problems.length === 0, problems, keyCheck, grantOnlyLive, gatewayToolChoiceNone, ...facts }, null, 2));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }

  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  const runId = flag("--run-id", args);
  if (runId === undefined) throw new Error("--run-id is required");
  const apiKey = readMaintenanceKey(process.env);
  assertKeyShape(apiKey);
  const outDir = evidenceDir(runId, new Date().toISOString().replace(/[:.]/g, "-"));

  const pre = await staticProblems(inputs);
  // INFER-671: the unit runs only the commit, config and spec the dry run (and any approval) saw.
  const runnerRelease = typeof pre.facts["runnerRelease"] === "string" ? pre.facts["runnerRelease"] : null;
  const worktreeClean = pre.facts["worktreeClean"] === true;
  pre.problems.push(...rosterApprovalPinProblems(process.env, inputs, runnerRelease, worktreeClean));
  const summary = { ...pre.facts, windowEnd: windowEndRaw };
  writeEvidence(join(outDir, "plan.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const fetchImpl = boundFetch([inputs.gatewayOrigin, LLAMASWAP_ORIGIN]);
  // After the (slow) GGUF hash: the TTL is what is really left of the approved window.
  let ttlSeconds = 0;
  try {
    ttlSeconds = rosterWindowTtlSeconds(Date.now(), windowEnd, config.windowSeconds);
  } catch (err) {
    pre.problems.push(errorText(err));
  }
  if (config.grantOnly && pre.problems.length === 0 && !(await probeGrantOnly(inputs.gatewayOrigin, apiKey, spec.key, fetchImpl))) {
    pre.problems.push(`the running gateway does not refuse ${spec.key} to keys that do not name it`);
  }
  if (config.requireToolChoiceNoneStrip === true && pre.problems.length === 0) {
    const stripCheck = await checkKey(inputs.gatewayOrigin, apiKey, fetchImpl);
    if (stripCheck.httpStatus !== 200 || !gatewayToolChoiceNoneStripped(stripCheck.toolChoiceNone)) {
      pre.problems.push(`the running gateway does not advertise toolChoiceNone="strip-tools-v1" required by ${spec.key}`);
    }
  }
  if (pre.problems.length > 0) {
    const inactive = await windowInactive(inputs.gatewayOrigin, apiKey, fetchImpl);
    writeEvidence(join(outDir, "receipt.json"), `${JSON.stringify({
      ...summary, verdict: "NO-GO", startError: `preflight failed: ${pre.problems.join("; ")}`, closeError: null, childError: null,
      windowOpened: false, windowClosed: inactive, promoted: false, rolledBack: false, recoveryNeeded: promotionPending(),
      restoreTarget: null, residency: [], residencyRead: true, anomaly: null, attestationWritten: false, keySelfRevoked: false,
    }, null, 2)}\n`);
    throw new Error(`preflight failed: ${pre.problems.join("; ")}`);
  }
  const guarded = pre.units.filter((u) => u.unit !== "llama-swap.service");
  const baseline: GuardBaseline = { oomKill: pre.sample.oomKill!, protectedUnits: guarded };

  await runWindow({ config, spec, specSha256: inputs.specSha256, gatewayOrigin: inputs.gatewayOrigin, apiKey, ttlSeconds, baseline }, spec.key, summary, outDir, fetchImpl);
}

/** Runs the window, writes its evidence and sets the exit code; shared by every kind of change. */
async function runWindow(
  params: RosterWindowParams,
  model: string,
  summary: Record<string, unknown>,
  outDir: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  // A signal must not cut the transaction in half: it only stops the steps after it.
  const termination = new AbortController();
  const onSignal = (s: NodeJS.Signals): void => termination.abort(new Error(`interrupted by ${s}`));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);

  const result = await executeRosterWindow(
    params,
    {
      fetch: fetchImpl,
      promoteTransactionally,
      removeTransactionally,
      residentsTransactionally,
      readResidentSets,
      activeRouteProblem: (models) => activeRouteProblem(models, readFileSync(GATEWAY_ENV, "utf8")),
      promotionPending,
      readUnits,
      readSample,
      runMaintenanceWindowCommand,
      removeAttestation,
      writeAttestation,
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      signal: termination.signal,
      log,
      rosterKeyAlias: process.env["ROSTER_KEY_ALIAS"],
      openingApprovalDrift: (models) => rosterOpeningApprovalDrift(process.env, models, readDeployedCommit()),
    },
  );
  if (result.windowEvidence !== null) {
    writeEvidence(join(outDir, "window.json"), `${JSON.stringify(result.windowEvidence, null, 2)}\n`);
  }
  const { windowEvidence: _omitWindowEvidence, endStateVerified, ...receiptFields } = result;
  void _omitWindowEvidence;
  writeEvidence(join(outDir, "receipt.json"), `${JSON.stringify({ ...summary, ttlSeconds: params.ttlSeconds, ...receiptFields }, null, 2)}\n`);
  writeEvidence(join(outDir, "summary.md"), renderRosterSummary({
    config: params.config, model, backupId: result.backupId, proof: result.proof, verdict: result.verdict, promoted: result.promoted, rolledBack: result.rolledBack,
    restore: result.restoreTarget, residency: result.residency, windowClosed: result.windowClosed,
    closeError: result.closeError, anomaly: result.anomaly,
    startError: result.startError ?? result.promoteError ?? result.childError,
  }));
  log(`${result.verdict}. Window ${result.windowClosed ? "not active" : "STILL ACTIVE"}. Receipt in ${outDir}`);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(s, onSignal);
  if (!endStateVerified || result.verdict !== "GO") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
