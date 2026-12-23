#!/usr/bin/env tsx
/**
 * promote-manual.ts — transactionally promote one hand-picked model (#217).
 *
 * The manual roster lane previously ran WITHOUT the backup → apply → restart →
 * health-check → auto-restore-on-failure safety the retired auto-promoter had. This CLI
 * gives a named model plus a reviewed serving-contract spec the same guarantee.
 *
 *   tsx scripts/promote-manual.ts --key ornith-1.5-35b --spec deploy/specs/ornith-1.5-35b.yaml --dry-run
 *   tsx scripts/promote-manual.ts --key ornith-1.5-35b --spec deploy/specs/ornith-1.5-35b.yaml
 *   tsx scripts/promote-manual.ts --key inkling-2-mini --spec <private-spec> --replace
 *
 * --replace (INFER-545) swaps the serving contract of one entry that is already in the roster,
 * under the same transaction; rolling back is the same command with the previous spec.
 *
 * Interrupted runs: once a backup is written, `<config>.promote.pending` records it until the
 * promotion either succeeds or has rolled back and restarted. If the process dies in between, the
 * disk may hold the new config while the service still runs the old one, so every later run
 * refuses until `--recover` restores that backup, restarts the service and clears the record:
 *   tsx scripts/promote-manual.ts --recover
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
import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  PROMOTION_DEFAULTS,
  PromotionRolledBackError,
  applyManualPromotion,
  manualWarmupRequest,
  parseManualSpec,
  recoverInterruptedPromotion,
  renderManualEntry,
  validateChatWarmupResponse,
  type ManualPromotionResult,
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--recover") return recover();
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

  const result = await promoteTransactionally(spec, { replace });
  if (result.unchanged) {
    console.log(`[promote-manual] '${result.key}' already matches the spec — nothing written, no restart.`);
  } else {
    console.log(
      `[promote-manual] '${result.key}' ${replace ? "was replaced and" : "is live and"} serves (backup: ${result.backupPath}).`,
    );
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
  const { replace } = options;
  const restartCommand = options.restartCommand ?? RESTART_CMD;
  // One promotion at a time: an exclusive lock spans read → apply → verify → rollback, so a
  // concurrent run cannot interleave or roll back someone else's promotion.
  const lockFd = acquireLock();
  try {
    refuseIfInterrupted();
    let journalled = false;
    let result: ManualPromotionResult;
    try {
      result = await applyManualPromotion(
        spec,
        {
          readConfig: () => readFileSync(CONFIG, "utf8"),
          fileExists: (path) => existsSync(path),
          writeBackup: async (backupId, content) => {
            // Exclusive create: a backup is never overwritten. The backup and then the complete
            // recovery record are durable before the candidate config is applied.
            writeDurably(backupFor(backupId), content, "wx");
            publishDurably(JOURNAL, `${backupId}\n`);
            journalled = true;
          },
          applyConfig: installConfigBytes,
          readBackConfig: () => readFileSync(CONFIG, "utf8"),
          restoreBackup: (backupId) => installConfigBytes(readFileSync(backupFor(backupId), "utf8")),
          runCommand,
          modelsListed,
          warmupModel: async (modelId) => {
            const systemOne = spec.api === "systemone";
            const warmup = manualWarmupRequest(spec, modelId);
            const resp = await fetch(`${LLAMASWAP_URL}${warmup.path}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(warmup.body),
              signal: AbortSignal.timeout(180_000),
            });
            if (!resp.ok) throw new Error(`warm-up HTTP ${resp.status}`);
            // Read the whole body under the same timeout: a 200 with a cut-off body is a failure.
            const payload: unknown = await resp.json();
            if (systemOne) {
              validateSystemOneWarmupResponse(payload, modelId, warmup.body);
            } else {
              validateChatWarmupResponse(payload, modelId);
            }
          },
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          now: () => new Date(),
          maxServed: options.maxServed ?? MAX_SERVED,
          restartCommand,
        },
        { replace },
      );
    } catch (error) {
      // Only a completed rollback (backup restored AND service restarted) returns to a known state.
      if (journalled && error instanceof PromotionRolledBackError) unlinkSync(JOURNAL);
      else if (journalled) console.error(`[promote-manual] state unknown — run with --recover before retrying`);
      throw error;
    }
    if (journalled) unlinkSync(JOURNAL);
    return result;
  } finally {
    releaseLock(lockFd);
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Exclusive lock with stale-owner takeover: a lock whose recorded pid no longer runs belongs to
 * a promotion that died, and the pending journal (not the lock) carries its recovery state.
 */
function acquireLock(): number {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(LOCK, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`);
      return fd;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number.parseInt(readFileSync(LOCK, "utf8").trim(), 10);
      const ownerless = !(Number.isInteger(owner) && owner > 0);
      // A lock without a pid is stale once it is older than the instant between create and write.
      const stale = ownerless ? Date.now() - statSync(LOCK).mtimeMs > 60_000 : !pidAlive(owner);
      if (attempt === 0 && stale) {
        console.error(`[promote-manual] removing stale lock${ownerless ? " without a pid" : ` of dead pid ${owner}`}`);
        unlinkSync(LOCK);
        continue;
      }
      throw new Error(`[promote-manual] another promotion holds ${LOCK} (pid ${owner}) — refusing`);
    }
  }
  throw new Error(`[promote-manual] could not take ${LOCK} — refusing`);
}

function releaseLock(fd: number): void {
  closeSync(fd);
  unlinkSync(LOCK);
}

function refuseIfInterrupted(): void {
  if (!existsSync(JOURNAL)) return;
  const backupId = readFileSync(JOURNAL, "utf8").trim();
  throw new Error(
    `[promote-manual] an earlier promotion was interrupted (backup ${backupId}); the service may not run ` +
      `the config on disk. Run 'tsx scripts/promote-manual.ts --recover' first — refusing`,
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
  const lockFd = acquireLock();
  try {
    if (!existsSync(JOURNAL)) return { recovered: false, backupId: null };
    const backupId = readFileSync(JOURNAL, "utf8").trim();
    await recoverInterruptedPromotion(backupId, {
      readBackup: (id) => readFileSync(backupFor(id), "utf8"),
      restoreBackup: (id) => installConfigBytes(readFileSync(backupFor(id), "utf8")),
      readBackConfig: () => readFileSync(CONFIG, "utf8"),
      runCommand,
      modelsListed,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      restartCommand: RESTART_CMD,
    });
    unlinkSync(JOURNAL);
    return { recovered: true, backupId };
  } finally {
    releaseLock(lockFd);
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
