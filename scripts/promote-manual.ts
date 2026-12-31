#!/usr/bin/env tsx
/**
 * promote-manual.ts — transactionally promote one hand-picked model (#217).
 *
 * The manual roster lane previously ran WITHOUT the backup → apply → restart →
 * health-check → auto-restore-on-failure safety the retired auto-promoter had. This CLI
 * gives a named model plus a reviewed serving-contract spec the same guarantee.
 *
 *   tsx scripts/promote-manual.ts --key ornith-1.5-35b --spec deploy/specs/ornith-1.5-35b.yaml --dry-run
 *
 * This CLI refuses to change the live llama-swap (INFER-563): it would restart the backend without
 * draining the gateway or fencing new requests. A live change goes through `npm run op -- roster run`,
 * and a recovery through `npm run op -- roster recover`; both run the transaction below inside an
 * exclusive maintenance window. Without --dry-run the CLI works only on another config, restart
 * command and LLAMASWAP_URL port (tests, a scratch llama-swap).
 *
 * --replace (INFER-545) swaps the serving contract of one entry that is already in the roster,
 * under the same transaction; rolling back is the same command with the previous spec.
 *
 * Interrupted runs: once a backup is written, `<config>.promote.pending` records it until the
 * promotion either succeeds or has rolled back and restarted. If the process dies in between, the
 * disk may hold the new config while the service still runs the old one, so every later run
 * refuses until a recovery restores that backup, restarts the service and clears the record.
 *
 * Runs on the inference node. Production install/restart additionally requires the exact
 * release/target/action/verification/rollback approval per deploy/README.md; this tool never
 * replaces that authorization, it only makes the approved apply safe.
 *
 * ENV (corrected live-layout defaults, all overridable)
 *   LLAMASWAP_CONFIG     default /etc/gille-inference/llama-swap/config.yaml
 *   LLAMASWAP_URL        default http://127.0.0.1:8091
 *   PROMOTE_MAX_SERVED   default 12
 *   PROMOTE_RESTART_CMD  default "sudo systemctl restart llama-swap" (split on whitespace, no shell)
 */
import { execFile, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

import {
  PROMOTION_DEFAULTS,
  PromotionRolledBackError,
  applyManualPromotion,
  applyManualRemoval,
  applyManualResidents,
  engineCapabilityProbes,
  manualWarmupRequest,
  parseManualSpec,
  recoverInterruptedPromotion,
  renderManualEntry,
  validateChatWarmupResponse,
  type ManualPromotionDeps,
  type ManualPromotionResult,
  type ResidentChange,
  type ManualServingSpec,
  type PromotionCommandResult,
} from "../src/homeserver/manual-promotion.js";
import { validateSystemOneResponse, type SystemOneRequest } from "../src/homeserver/systemone-request.js";

const CONFIG = process.env["LLAMASWAP_CONFIG"] ?? PROMOTION_DEFAULTS.configPath;
const LLAMASWAP_URL = (process.env["LLAMASWAP_URL"] ?? PROMOTION_DEFAULTS.llamaswapUrl).replace(/\/$/, "");
const MAX_SERVED = Number(process.env["PROMOTE_MAX_SERVED"] ?? PROMOTION_DEFAULTS.maxServed);
const RESTART_CMD = (process.env["PROMOTE_RESTART_CMD"] ?? PROMOTION_DEFAULTS.restartCommand).split(/\s+/);

function usage(): never {
  console.error(
    "usage: tsx scripts/promote-manual.ts --key <model-key> --spec <spec-yaml> [--replace] [--dry-run] | --recover",
  );
  process.exit(2);
}

/**
 * Every command is bounded (INFER-607): a hung `systemctl restart` or `install` fails the step
 * (and so rolls back) instead of outliving a maintenance window.
 */
export const COMMAND_TIMEOUT_MS = 90_000;

export function runCommand(argv: string[]): Promise<PromotionCommandResult> {
  return new Promise((resolve) => {
    execFile(argv[0] as string, argv.slice(1), { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      resolve({
        code: error && "code" in error ? Number((error as { code: unknown }).code) || 1 : error ? 1 : 0,
        stdout: String(stdout ?? ""),
        stderr: `${error instanceof Error ? `${error.message}\n` : ""}${String(stderr ?? "")}`,
      });
    });
  });
}

/** Validate the warm-up using the exact response contract exposed to customers. */
export function validateSystemOneWarmupResponse(
  payload: unknown,
  modelId: string,
  body: Record<string, unknown>,
): number {
  const request: SystemOneRequest = {
    model: modelId,
    body: {
      model: body.model as string,
      state: body.state,
      questions: body.questions as Record<string, unknown>,
    },
  };
  return validateSystemOneResponse(payload, request);
}

/**
 * The file the kernel would open, also when it does not exist yet. Only the native realpath follows a
 * symlink before a later `..`; the default one drops both first.
 */
function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    try {
      return join(realpathSync.native(dirname(path)), basename(path));
    } catch {
      return resolvePath(path);
    }
  }
}

/**
 * True when this process would touch the live backend: its config file, its service, or its port,
 * which the warmup would make load a model (INFER-563). An unreadable URL counts as live.
 * The roster runner does not pass through here; it calls the transaction inside its own window.
 */
export function targetsLiveBackend(
  configPath: string,
  restartCommand: readonly string[],
  llamaswapUrl: string,
  live: string = PROMOTION_DEFAULTS.configPath,
): boolean {
  if (resolvePath(configPath) === live || canonicalPath(configPath) === canonicalPath(live)) return true;
  if (restartCommand.some((arg) => /llama-swap/.test(arg))) return true;
  return !URL.canParse(llamaswapUrl) || new URL(llamaswapUrl).port === new URL(PROMOTION_DEFAULTS.llamaswapUrl).port;
}

function refuseLiveBackend(procedure: string): void {
  if (!targetsLiveBackend(CONFIG, RESTART_CMD, LLAMASWAP_URL)) return;
  throw new Error(
    `[promote-manual] refusing to change the live llama-swap outside an exclusive maintenance window; ` +
      `use 'npm run op -- roster ${procedure}' (docs/roster-change-runbook.md)`,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--recover") {
    refuseLiveBackend("recover");
    return recover();
  }
  const keyIdx = args.indexOf("--key");
  const specIdx = args.indexOf("--spec");
  if (keyIdx < 0 || specIdx < 0 || !args[keyIdx + 1] || !args[specIdx + 1]) usage();
  const key = args[keyIdx + 1] as string;
  const specPath = args[specIdx + 1] as string;
  const dryRun = args.includes("--dry-run");
  const replace = args.includes("--replace");

  const spec = parseManualSpec(readFileSync(specPath, "utf8"));
  if (spec.key !== key) {
    console.error(`[promote-manual] --key '${key}' does not match spec key '${spec.key}' — refusing`);
    process.exit(1);
  }

  if (dryRun) {
    console.log(
      `[promote-manual] DRY-RUN — would ${replace ? "replace" : "serve"} '${key}' from '${specPath}':\n${renderManualEntry(spec)}`,
    );
    console.log("[promote-manual] DRY-RUN — would backup config, apply, verify bytes, restart, health-check.");
    return;
  }

  refuseLiveBackend("run");
  const result = await promoteTransactionally(spec, { replace });
  if (result.unchanged) {
    console.log(`[promote-manual] '${result.key}' already matches the spec — nothing written, no restart.`);
  } else {
    console.log(
      `[promote-manual] '${result.key}' ${replace ? "was replaced and" : "is live and"} serves (backup: ${result.backupPath}).`,
    );
  }
}

/** INFER-545: every capability a Gufo or Loom entry is served for must answer correctly, or the promotion fails. */
export async function runCapabilityProbes(
  spec: ManualServingSpec,
  baseUrl: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  for (const probe of engineCapabilityProbes(spec)) {
    const res = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(probe.body),
      signal,
    });
    if (!res.ok) throw new Error(`${probe.name} probe HTTP ${res.status}`);
    const answer: unknown = await res.json();
    validateChatWarmupResponse(answer, spec.key, probe.name === "tool call");
    const choice = (answer as { choices: Array<{ message: Record<string, unknown>; finish_reason?: unknown }> }).choices[0]!;
    if (!probe.ok(choice.message)) {
      const empty = typeof choice.message["content"] !== "string" || choice.message["content"] === "";
      throw new Error(`${probe.name} probe gave a wrong answer (${choice.finish_reason === "length" ? "cut off at max_tokens" : "finished"}, ${empty ? "no text" : "with text"})`);
    }
  }
}

export interface PromoteOptions {
  replace: boolean;
  /** argv of the restart; the roster runner (already root) passes it without sudo. */
  restartCommand?: string[];
  /** Served-entry ceiling; defaults to PROMOTE_MAX_SERVED / 12. */
  maxServed?: number;
}

/**
 * The full transaction with its lock and recovery record (INFER-545): exported so the window-safe
 * roster runner (scripts/roster-change.ts, INFER-607) applies exactly the same reviewed path.
 * A PromotionRolledBackError means the previous config is live again; any other error after the
 * backup leaves the recovery record, and `--recover` must run before anything else.
 */
export async function promoteTransactionally(spec: ManualServingSpec, options: PromoteOptions): Promise<ManualPromotionResult> {
  return underPromotionLock(options.restartCommand, (deps) => applyManualPromotion(
    spec,
    {
      ...deps,
      fileExists: (path) => existsSync(path),
      warmupModel: async (modelId) => {
        const systemOne = spec.api === "systemone";
        const warmup = manualWarmupRequest(spec, modelId);
        // One deadline for the warm-up and every capability probe: the roster window budgets it.
        const signal = AbortSignal.timeout(180_000);
        const resp = await fetch(`${LLAMASWAP_URL}${warmup.path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(warmup.body),
          signal,
        });
        if (!resp.ok) throw new Error(`warm-up HTTP ${resp.status}`);
        // Read the whole body under the same timeout: a 200 with a cut-off body is a failure.
        const payload: unknown = await resp.json();
        if (systemOne) {
          validateSystemOneWarmupResponse(payload, modelId, warmup.body);
        } else {
          validateChatWarmupResponse(payload, modelId);
        }
        await runCapabilityProbes(spec, LLAMASWAP_URL, signal);
      },
      maxServed: options.maxServed ?? MAX_SERVED,
    },
    { replace: options.replace },
  ));
}

/**
 * Remove served entries under the same lock, backup, recovery record and rollback (INFER-750).
 * Used only by the window-safe roster runner; there is no command-line entry for it here.
 */
export async function removeTransactionally(keys: readonly string[], options: { restartCommand?: string[] } = {}): Promise<ManualPromotionResult> {
  return underPromotionLock(options.restartCommand, (deps) => applyManualRemoval(keys, deps));
}

/** Change the resident sets under the same lock, backup, recovery record and rollback (INFER-746); roster runner only. */
export async function residentsTransactionally(change: ResidentChange, options: { restartCommand?: string[]; prove: () => Promise<void> }): Promise<ManualPromotionResult> {
  return underPromotionLock(options.restartCommand, (deps) => applyManualResidents(change, deps, options.prove));
}

async function underPromotionLock(
  restart: string[] | undefined,
  apply: (deps: Omit<ManualPromotionDeps, "fileExists" | "warmupModel" | "maxServed">) => Promise<ManualPromotionResult>,
): Promise<ManualPromotionResult> {
  const restartCommand = restart ?? RESTART_CMD;
  // One promotion at a time: an exclusive lock spans read → apply → verify → rollback, so a
  // concurrent run cannot interleave or roll back someone else's promotion.
  const lock = await acquireLock();
  try {
    lock.assertHeld();
    refuseIfInterrupted();
    let journalled = false;
    let result: ManualPromotionResult;
    try {
      result = await apply({
        readConfig: () => readFileSync(CONFIG, "utf8"),
        writeBackup: async (backupId, content) => {
          lock.assertHeld();
          // Exclusive create: a backup is never overwritten. The backup and then the complete
          // recovery record are durable before the candidate config is applied.
          writeDurably(backupFor(backupId), content, "wx");
          publishDurably(JOURNAL, `${backupId}\n`);
          journalled = true;
        },
        applyConfig: async (content) => {
          lock.assertHeld();
          await installConfigBytes(content);
        },
        readBackConfig: () => readFileSync(CONFIG, "utf8"),
        restoreBackup: async (backupId) => {
          lock.assertHeld();
          await installConfigBytes(readFileSync(backupFor(backupId), "utf8"));
        },
        runCommand: (argv) => {
          lock.assertHeld();
          return runCommand(argv);
        },
        modelsListed,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: () => new Date(),
        restartCommand,
      });
    } catch (error) {
      // Only a completed rollback (backup restored AND service restarted) returns to a known state.
      if (journalled && error instanceof PromotionRolledBackError) {
        lock.assertHeld();
        unlinkDurably(JOURNAL);
      }
      else if (journalled) console.error(`[promote-manual] state unknown — recover before retrying (live: npm run op -- roster recover)`);
      throw error;
    }
    if (journalled) {
      lock.assertHeld();
      unlinkDurably(JOURNAL);
    }
    return result;
  } finally {
    await lock.release();
  }
}

/** True while an interrupted promotion's recovery record exists (`--recover` must run first). */
export function promotionPending(): boolean {
  return existsSync(JOURNAL);
}

/**
 * Inspect the pending recovery journal without mutating anything (INFER-620). Validates the
 * backup id before checking whether the backup file exists on disk.
 */
export function readPendingRecovery(configPath = CONFIG):
  | { pending: false }
  | { pending: true; backupId: string; backupPath: string; backupExists: boolean } {
  const journalPath = `${configPath}.promote.pending`;
  if (!existsSync(journalPath)) return { pending: false };
  const backupId = readFileSync(journalPath, "utf8").trim();
  if (!/^manual-promotion-backup-[0-9TZ]+-[0-9a-f]{8}$/.test(backupId)) {
    throw new Error(`[promote-manual] invalid backup id in ${journalPath}: ${JSON.stringify(backupId)}`);
  }
  const backupPath = join(dirname(configPath), `${backupId}.yaml`);
  return { pending: true, backupId, backupPath, backupExists: existsSync(backupPath) };
}

const LOCK = `${CONFIG}.promote.lock`;
const JOURNAL = `${CONFIG}.promote.pending`;

function backupFor(backupId: string): string {
  if (!/^manual-promotion-backup-[0-9TZ]+-[0-9a-f]{8}$/.test(backupId)) {
    throw new Error(`[promote-manual] invalid backup id in ${JOURNAL}: ${JSON.stringify(backupId)}`);
  }
  return join(dirname(CONFIG), `${backupId}.yaml`);
}

function writeDurably(path: string, content: string, flag: "w" | "wx"): void {
  const fd = openSync(path, flag, 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Write a unique sibling, fsync, rename into place and fsync the directory: never a partial file. */
function publishDurably(path: string, content: string): void {
  const sibling = `${path}.${process.pid}-${randomBytes(6).toString("hex")}.new`;
  try {
    writeDurably(sibling, content, "wx");
    renameSync(sibling, path);
  } finally {
    try {
      unlinkSync(sibling);
    } catch {
      // Already renamed.
    }
  }
  const dirFd = openSync(dirname(path), "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function unlinkDurably(path: string): void {
  unlinkSync(path);
  const dirFd = openSync(dirname(path), "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

const FLOCK_HELPER = `
import fcntl, os, sys
path = sys.argv[1]
fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(11)
sys.stdout.write("LOCKED\\n")
sys.stdout.flush()
try:
    sys.stdin.read()
finally:
    os.close(fd)
`;

/**
 * Kernel-held exclusive flock (via a lightweight Python helper): released automatically by the OS
 * if this process dies (SIGKILL, crash, reboot), with no PID reuse or stale-takeover race.
 * Never unlinks the lock file, so concurrent waiters contend on the same inode.
 */
async function acquireLock(): Promise<{ release: () => Promise<void>; assertHeld: () => void }> {
  const child = spawn("python3", ["-I", "-c", FLOCK_HELPER, LOCK], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let lockLost = false;
  let releasing = false;
  await new Promise<void>((resolve, reject) => {
    let out = "";
    let err = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("LOCKED\n")) finish(resolve);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.once("error", (e) => finish(() => reject(new Error(`[promote-manual] flock helper failed: ${e.message}`))));
    child.once("close", (code) => {
      if (!releasing) lockLost = true;
      if (code === 11) finish(() => reject(new Error(`[promote-manual] another promotion holds ${LOCK} — refusing`)));
      else finish(() => reject(new Error(`[promote-manual] could not take ${LOCK} (rc=${code}): ${err.trim()}`)));
    });
  });
  return {
    assertHeld: () => {
      if (lockLost) throw new Error(`[promote-manual] lost flock on ${LOCK} — aborting`);
    },
    release: async () => {
      releasing = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
        }, 2_000);
        timer.unref?.();
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try { child.stdin.end(); } catch { clearTimeout(timer); resolve(); }
      });
    },
  };
}

function refuseIfInterrupted(): void {
  if (!existsSync(JOURNAL)) return;
  const backupId = readFileSync(JOURNAL, "utf8").trim();
  throw new Error(
    `[promote-manual] an earlier promotion was interrupted (backup ${backupId}); the service may not run ` +
      `the config on disk. Run 'npm run op -- roster recover' first (promote-manual --recover outside the live config) — refusing`,
  );
}

export async function modelsListed(): Promise<string[]> {
  const resp = await fetch(`${LLAMASWAP_URL}/v1/models`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`/v1/models HTTP ${resp.status}`);
  const data = (await resp.json()) as { data?: Array<{ id: string }> };
  return (data.data ?? []).map((m) => m.id);
}

/**
 * Transactionally recover an interrupted promotion under the promote-manual lock (INFER-620).
 * Callers must already hold a verified exclusive maintenance window through residency restoration.
 */
export async function recoverTransactionally(): Promise<{ recovered: boolean; backupId: string | null }> {
  const lock = await acquireLock();
  try {
    lock.assertHeld();
    if (!existsSync(JOURNAL)) return { recovered: false, backupId: null };
    const backupId = readFileSync(JOURNAL, "utf8").trim();
    await recoverInterruptedPromotion(backupId, {
      readBackup: (id) => readFileSync(backupFor(id), "utf8"),
      restoreBackup: async (id) => {
        lock.assertHeld();
        await installConfigBytes(readFileSync(backupFor(id), "utf8"));
      },
      readBackConfig: () => readFileSync(CONFIG, "utf8"),
      runCommand: (argv) => {
        lock.assertHeld();
        return runCommand(argv);
      },
      modelsListed,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      restartCommand: RESTART_CMD,
    });
    lock.assertHeld();
    unlinkDurably(JOURNAL);
    return { recovered: true, backupId };
  } finally {
    await lock.release();
  }
}

async function recover(): Promise<void> {
  const result = await recoverTransactionally();
  if (!result.recovered) {
    console.log("[promote-manual] no interrupted promotion recorded — nothing to recover.");
    return;
  }
  console.log(`[promote-manual] restored ${result.backupId}, restarted and serving — rerun the promotion.`);
}

// Ownership/permissions preserved exactly like the reviewed manual ceremony: install(1) writes
// root:gille-llama-swap 0640 to a unique sibling, which is fsynced and then renamed over the
// live config, so an interruption leaves either the old or the new bytes, never a partial file.
async function installConfigBytes(content: string): Promise<void> {
  const nonce = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const temporary = `${CONFIG}.promote-${nonce}.tmp`;
  const sibling = `${CONFIG}.promote-${nonce}.new`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  try {
    const installed = await runCommand([
      "install",
      "-o",
      "root",
      "-g",
      "gille-llama-swap",
      "-m",
      "0640",
      temporary,
      sibling,
    ]);
    if (installed.code !== 0) throw new Error(`install exited ${installed.code}: ${installed.stderr.slice(0, 200)}`);
    const fd = openSync(sibling, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(sibling, CONFIG);
    const dirFd = openSync(dirname(CONFIG), "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } finally {
    for (const leftover of [temporary, sibling]) {
      try {
        unlinkSync(leftover);
      } catch {
        // Already renamed or never created.
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    process.exit(1);
  });
}
