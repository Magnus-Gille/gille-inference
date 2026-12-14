#!/usr/bin/env tsx
/**
 * roster-change.ts — add or replace one llama-swap roster entry inside a verified exclusive
 * maintenance window, and restore residency before the window is released (INFER-607).
 *
 * Started only by the operator tool (`npm run op -- roster run`), as a transient root unit with the
 * short-lived admin key in a systemd credential (root because the live llama-swap config is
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
 *   npx tsx scripts/roster-change.ts --window-end <ISO-8601 UTC> --out-root <dir> [--config …]
 *
 * --dry-run sends no backend request: it validates the config and spec, hashes the GGUF, checks the
 * runtime's version and permissions, the live config's preconditions and the host floors.
 * --check-key adds exactly one gateway request, GET /admin/maintenance/window.
 *
 * ENV
 *   CREDENTIALS_DIRECTORY   systemd LoadCredential= directory holding `maintenance-key`
 *   ROSTER_GATEWAY_ENV      sanitized snapshot with HOMESERVER_HOST/PORT and the GPU PCI address
 *   ROSTER_KEY_ALIAS        op-roster-* alias of the short-lived key; revoked by the runner itself
 *                           after a verified, released run
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, chownSync, constants, createReadStream, mkdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  envFileValue,
  errorText,
  gatewayOriginFromEnv,
  parseHostSample,
  parseRunning,
  type HostSample,
  type ProtectedUnitState,
} from "../src/homeserver/gate-b-calibration.js";
import {
  existingKeys,
  modelsIsLastTopLevel,
  PROMOTION_DEFAULTS,
  PromotionRolledBackError,
  type LlamaServingSpec,
} from "../src/homeserver/manual-promotion.js";
import { runMaintenanceWindowCommand } from "../src/homeserver/maintenance-window-client.js";
import { hostAnomaly, type GuardBaseline } from "../src/homeserver/release-canary.js";
import {
  attestationFor,
  parseRosterConfig,
  renderRosterSummary,
  residencyMatches,
  resolvedLlamaSpec,
  restoreTarget,
  ROSTER_LIMITS,
  rosterWindowTtlSeconds,
  versionMatchesCommit,
  type RosterConfig,
} from "../src/homeserver/roster-change.js";
import { assertKeyShape, checkKey, keyCheckProblems, readMaintenanceKey, type KeyCheck } from "./gate-b-calibration.js";
import { promoteTransactionally, promotionPending } from "./promote-manual.js";
import { boundFetch } from "./release-canary.js";

const run = promisify(execFile);

export const DEFAULT_CONFIG = "deploy/roster/current.json";
export const LLAMASWAP_ORIGIN = "http://127.0.0.1:8091";
export const ATTESTATION_DIR = "/etc/gille-inference/attestations";
/** llama-swap restarts on purpose; these must stay exactly as they were. */
export const GUARDED_UNITS = ["home-gateway.service", "cloudflared.service"] as const;
export const WATCHED_UNITS = ["claude-rc.service"] as const;
export const SELF_REVOKE_ALIAS = /^op-roster-[a-z0-9-]{1,40}-k[0-9]{1,4}$/;
const RESTART = ["systemctl", "restart", "llama-swap"];
const RESTORE_TIMEOUT_MS = 5 * 60_000;
const UNLOAD_TIMEOUT_MS = 60_000;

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

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function readUnits(units: readonly string[]): Promise<ProtectedUnitState[]> {
  const out: ProtectedUnitState[] = [];
  for (const unit of units) {
    const { stdout } = await run("systemctl", ["show", unit, "--no-pager", "-p", "LoadState,ActiveState,MainPID,NRestarts"], { timeout: 10_000, env: childEnv() });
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

/** No one but root or the owning account may change what the attestation vouches for. */
export function writableByOthers(mode: number): boolean {
  return (mode & 0o022) !== 0;
}

interface Inputs {
  config: RosterConfig;
  configSha256: string;
  spec: LlamaServingSpec;
  specSha256: string;
  gatewayOrigin: string;
  gpuPci: string | null;
}

function readInputs(args: string[]): Inputs {
  const repo = process.cwd();
  const configPath = resolve(repo, flag("--config", args) ?? DEFAULT_CONFIG);
  const text = readFileSync(configPath, "utf8");
  const config = parseRosterConfig(text);
  const specText = readFileSync(join(repo, config.spec), "utf8");
  const envText = readFileSync(process.env["ROSTER_GATEWAY_ENV"] ?? "/etc/gille-inference/gateway/gateway.env", "utf8");
  return {
    config,
    configSha256: createHash("sha256").update(text).digest("hex"),
    spec: resolvedLlamaSpec(specText, config),
    specSha256: createHash("sha256").update(specText).digest("hex"),
    gatewayOrigin: gatewayOriginFromEnv(envText),
    gpuPci: envFileValue(envText, "HOMESERVER_GPU_SERVING_PCI_ADDRESS") ?? null,
  };
}

/** Read-only checks shared by the dry run and the start of a real run. */
async function staticProblems(inputs: Inputs): Promise<{ problems: string[]; facts: Record<string, unknown>; sample: HostSample; units: ProtectedUnitState[] }> {
  const { config, spec } = inputs;
  const problems: string[] = [];
  if (process.getuid?.() !== 0) problems.push("the runner must run as root (the live llama-swap config is root-owned)");
  let ggufOk = false;
  try {
    ggufOk = (await sha256File(spec.gguf)) === config.ggufSha256;
    if (!ggufOk) problems.push("the GGUF sha256 does not match the config");
  } catch {
    problems.push("the GGUF cannot be read");
  }
  let runtimeOk = false;
  try {
    accessSync(spec.runtimeBin, constants.X_OK);
    const { stdout, stderr } = await run(spec.runtimeBin, ["--version"], { timeout: 30_000, env: childEnv() });
    runtimeOk = versionMatchesCommit(`${stdout}\n${stderr}`, config.runtimeCommit);
    if (!runtimeOk) problems.push("the runtime binary does not report runtimeCommit");
  } catch {
    problems.push("the runtime binary is missing, not executable or has no --version");
  }
  for (const [label, path] of [["GGUF", spec.gguf], ["runtime binary", spec.runtimeBin], ...(spec.mmproj === null ? [] : [["mmproj", spec.mmproj] as const])] as const) {
    try {
      if (writableByOthers(statSync(path).mode)) problems.push(`the ${label} is group- or world-writable`);
    } catch {
      problems.push(`the ${label} is missing`);
    }
  }
  let liveKeys: string[] = [];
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
    }
  } catch {
    problems.push("the live llama-swap config cannot be read");
  }
  if (promotionPending()) problems.push("an earlier promotion was interrupted: promote-manual --recover must run first");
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
    runnerRelease = (await run("git", ["-c", `safe.directory=${process.cwd()}`, "rev-parse", "HEAD"], { env: childEnv(), timeout: 10_000 })).stdout.trim();
  } catch { /* recorded as null */ }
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
      rosterSize: liveKeys.length,
      gatewayOrigin: inputs.gatewayOrigin,
      runnerRelease,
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

async function unloadAll(fetchImpl: typeof fetch): Promise<void> {
  const res = await fetchImpl(`${LLAMASWAP_ORIGIN}/api/models/unload`, { method: "POST", signal: AbortSignal.timeout(15_000) });
  await res.arrayBuffer().catch(() => undefined);
  if (!res.ok) throw new Error(`llama-swap unload returned HTTP ${res.status}`);
  const deadline = Date.now() + UNLOAD_TIMEOUT_MS;
  for (;;) {
    if ((await readResidency(fetchImpl)).length === 0) return;
    if (Date.now() >= deadline) throw new Error("llama-swap still reports resident models after unload");
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

async function restoreModel(model: string, fetchImpl: typeof fetch): Promise<void> {
  const res = await fetchImpl(`${LLAMASWAP_ORIGIN}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with exactly OK." }], max_tokens: 2, temperature: 0 }),
    signal: AbortSignal.timeout(RESTORE_TIMEOUT_MS),
  });
  await res.arrayBuffer().catch(() => undefined);
  if (!res.ok) throw new Error(`reloading ${model} returned HTTP ${res.status}`);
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

/** Evidence files belong to the owner of the out-root (the operator), not root. */
function writeOwned(path: string, content: string, owner: { uid: number; gid: number }): void {
  writeFileSync(path, content, { mode: 0o600 });
  chownSync(path, owner.uid, owner.gid);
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const inputs = readInputs(args);
  const { config, spec } = inputs;
  if (args.includes("--dry-run")) {
    const { problems, facts } = await staticProblems(inputs);
    let keyCheck: KeyCheck | null = null;
    if (args.includes("--check-key")) {
      keyCheck = await checkKey(inputs.gatewayOrigin, readMaintenanceKey(process.env), boundFetch([inputs.gatewayOrigin]));
      problems.push(...keyCheckProblems(keyCheck));
    }
    console.log(JSON.stringify({ dryRun: true, backendRequests: 0, gatewayRequests: keyCheck === null ? 0 : 1, ready: problems.length === 0, problems, keyCheck, ...facts }, null, 2));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }

  const windowEndRaw = flag("--window-end", args);
  const windowEnd = windowEndRaw === undefined ? NaN : Date.parse(windowEndRaw);
  if (!windowEndRaw || !/Z$/.test(windowEndRaw) || !Number.isFinite(windowEnd)) throw new Error("--window-end <ISO-8601 UTC, ending in Z> is required");
  const outRootArg = flag("--out-root", args);
  if (outRootArg === undefined) throw new Error("--out-root is required");
  // The operator tool creates the out-root as the owner; root only writes inside it.
  const rootStat = statSync(outRootArg);
  if (!rootStat.isDirectory() || rootStat.uid === 0 || writableByOthers(rootStat.mode)) throw new Error("--out-root must be the operator's private directory");
  const owner = { uid: rootStat.uid, gid: rootStat.gid };
  const ttlSeconds = rosterWindowTtlSeconds(Date.now(), windowEnd, config.windowSeconds);
  const apiKey = readMaintenanceKey(process.env);
  assertKeyShape(apiKey);
  const outDir = join(outRootArg, new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(outDir, { mode: 0o700 });
  chownSync(outDir, owner.uid, owner.gid);

  const pre = await staticProblems(inputs);
  const summary = { ...pre.facts, windowEnd: windowEndRaw };
  writeOwned(join(outDir, "plan.json"), `${JSON.stringify(summary, null, 2)}\n`, owner);
  const fetchImpl = boundFetch([inputs.gatewayOrigin, LLAMASWAP_ORIGIN]);
  if (pre.problems.length > 0) {
    const inactive = await windowInactive(inputs.gatewayOrigin, apiKey, fetchImpl);
    writeOwned(join(outDir, "receipt.json"), `${JSON.stringify({
      ...summary, verdict: "NO-GO", startError: `preflight failed: ${pre.problems.join("; ")}`, closeError: null, windowOpened: false,
      windowClosed: inactive, promoted: false, rolledBack: false, recoveryNeeded: promotionPending(), restoreTarget: null, residency: [],
      residencyRead: true, anomaly: null, attestationWritten: false, keySelfRevoked: false,
    }, null, 2)}\n`, owner);
    throw new Error(`preflight failed: ${pre.problems.join("; ")}`);
  }
  const guarded = pre.units.filter((u) => u.unit !== "llama-swap.service");
  const baseline: GuardBaseline = { oomKill: pre.sample.oomKill!, protectedUnits: guarded };

  // A signal must not cut the transaction in half: it only stops the steps after it.
  const termination = new AbortController();
  const onSignal = (s: NodeJS.Signals): void => termination.abort(new Error(`interrupted by ${s}`));
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, onSignal);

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
  let target: string | null = null;
  let residency: string[] = [];
  let residencyRead = false;
  let anomaly: string | null = null;
  let attestationWritten = false;
  const checkHost = async (): Promise<void> => {
    try {
      const units = await readUnits([...GUARDED_UNITS, ...WATCHED_UNITS]);
      const found = hostAnomaly(baseline, await readSample(), units);
      if (found !== null && anomaly === null) anomaly = found;
      const swap = (await readUnits(["llama-swap.service"]))[0];
      if (swap?.activeState !== "active" && anomaly === null) anomaly = `llama-swap.service is ${swap?.activeState ?? "missing"}`;
    } catch (err) {
      if (anomaly === null) anomaly = `host check failed: ${errorText(err)}`;
    }
  };
  // Released only when nothing is left half-done: residency proven equal to before, no recovery
  // record, no OOM kill and no change to the guarded units.
  const safeToRelease = (): boolean => anomaly === null && (!mutated || (!recoveryNeeded && residencyRead && residency.length === 0));

  let childError: string | null = null;
  const changeInsideWindow = async (opened: { runningModels: Array<{ model: string; state: string }> }): Promise<number> => {
    log(`window open (exclusive); ${opened.runningModels.length} model(s) reported resident`);
    target = restoreTarget(opened.runningModels).model;
    // Residency as llama-swap reports it now; anything unexpected stops before the change.
    const before = await readResidency(fetchImpl);
    residencyRead = true;
    residency = residencyMatches(before, target);
    if (residency.length > 0) throw new Error(`residency differs from the window's evidence: ${residency.join("; ")}`);
    termination.signal.throwIfAborted();
    log(`${config.action} ${spec.key} (restore afterwards: ${target ?? "nothing"})`);
    mutated = true;
    try {
      const result = await promoteTransactionally(spec, { replace: config.action === "replace", restartCommand: RESTART, maxServed: config.maxServed });
      promoted = result.unchanged !== true;
      promoteOk = true;
      log(result.unchanged === true ? "the live entry already matches the spec; nothing changed" : `${spec.key} promoted and warmed up`);
    } catch (err) {
      promoteError = errorText(err);
      rolledBack = err instanceof PromotionRolledBackError;
      recoveryNeeded = promotionPending();
      log(`promotion failed${rolledBack ? " and rolled back" : ""}: ${promoteError}`);
    }
    await checkHost();
    if (recoveryNeeded) throw new Error("an interrupted promotion left its recovery record; not touching llama-swap further");
    residencyRead = false;
    await unloadAll(fetchImpl);
    const listed = (await (await fetchImpl(`${LLAMASWAP_ORIGIN}/v1/models`, { signal: AbortSignal.timeout(10_000) })).json()) as { data?: Array<{ id?: unknown }> };
    if (target !== null) {
      if (!(listed.data ?? []).some((m) => m.id === target)) throw new Error(`${target} is no longer in the roster; cannot restore it`);
      await restoreModel(target, fetchImpl);
    }
    residency = residencyMatches(await readResidency(fetchImpl), target);
    residencyRead = true;
    log(residency.length === 0 ? `residency restored (${target ?? "nothing loaded"})` : `residency NOT restored: ${residency.join("; ")}`);
    await checkHost();
    if (promoted && residency.length === 0 && anomaly === null) {
      writeAttestation(spec.key, `${JSON.stringify(attestationFor({ spec, config, specSha256: inputs.specSha256, at: new Date() }), null, 2)}\n`);
      attestationWritten = true;
    }
    return promoteError === null && residency.length === 0 && anomaly === null ? 0 : 1;
  };

  try {
    const evidence = await runMaintenanceWindowCommand(
      { baseUrl: inputs.gatewayOrigin, ttlSeconds, drainTimeoutSeconds: ROSTER_LIMITS.drainSeconds, abortBeforeExpirySeconds: 300, command: ["roster-change"] },
      {
        fetch: fetchImpl,
        apiKey,
        signal: termination.signal,
        canReleaseWindow: safeToRelease,
        runChild: async (_command, opened) => {
          windowOpened = true;
          try {
            return await changeInsideWindow(opened);
          } catch (err) {
            childError = errorText(err);
            throw err;
          }
        },
      },
    );
    writeOwned(join(outDir, "window.json"), `${JSON.stringify(evidence, null, 2)}\n`, owner);
  } catch (err) {
    const message = errorText(err);
    if (!windowOpened) startError = message;
    // The child's own error comes back after a verified release; only other errors are close errors.
    else if (message !== childError) closeError = /^maintenance window retained/.test(message) ? "maintenance window retained until server expiry" : message;
  }
  const windowClosed = await windowInactive(inputs.gatewayOrigin, apiKey, fetchImpl);
  const endStateVerified = windowClosed && !recoveryNeeded && anomaly === null && closeError === null && (!mutated || (residencyRead && residency.length === 0));
  const verdict = endStateVerified && promoteOk && residencyRead && residency.length === 0 ? "GO" : "NO-GO";
  const keySelfRevoked = endStateVerified ? await selfRevoke(inputs.gatewayOrigin, apiKey, process.env["ROSTER_KEY_ALIAS"], fetchImpl) : false;
  writeOwned(join(outDir, "receipt.json"), `${JSON.stringify({
    ...summary, ttlSeconds, verdict, startError, closeError, promoteError, windowOpened, windowClosed, promoted, rolledBack, recoveryNeeded,
    restoreTarget: target, residency, residencyRead, anomaly, attestationWritten, keySelfRevoked,
  }, null, 2)}\n`, owner);
  writeOwned(join(outDir, "summary.md"), renderRosterSummary({
    config, model: spec.key, verdict, promoted, rolledBack, restore: target, residency, windowClosed, closeError, anomaly,
    startError: startError ?? promoteError,
  }), owner);
  log(`${verdict}. Window ${windowClosed ? "not active" : "STILL ACTIVE"}. Receipt in ${outDir}`);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(s, onSignal);
  if (!endStateVerified || verdict !== "GO") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
