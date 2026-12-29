import {
  constants as fsConstants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { CONTENT_CAPTURE_SUPPRESSED } from "./content-capture.js";
import type { CodeLoopJobStatus } from "./code-loop-types.js";
import {
  compactDurableCodeLoopRunResult,
  compactExpiredDurableCodeLoopRuns,
  isDurableCodeLoopWorkLive,
  listDurableCodeLoopRunsPendingCleanup,
  markDurableCodeLoopRunOrphaned,
  markUnownedDurableCodeLoopRunsOrphaned,
  persistDurableCodeLoopRun,
  readDurableCodeLoopRunByWork,
} from "./code-loop-store.js";
import { recordCodeLoopRun } from "./metrics.js";

/**
 * code_loop sandbox sweeper (design §5).
 *
 * Extracted from `code-loop.ts` to keep orphan detection, cleanup obligation reaping, and TTL
 * reclaim in a focused module while keeping `code-loop.ts` as the owner of live job/lease state.
 */

export interface MetaRecord {
  work_id: string;
  status: CodeLoopJobStatus;
  scope_unit: string;
  model: string;
  started_at_ms: number;
  cleanup_pending?: boolean;
}

export function writeMeta(
  sandboxDir: string,
  m: MetaRecord,
  writer: (path: string, content: string) => void = writeFileSync
): void {
  try {
    writer(join(sandboxDir, ".meta.json"), JSON.stringify(m, null, 2));
  } catch {
    /* best-effort */
  }
}

/**
 * The transient service unit a run creates is DETERMINISTICALLY `code-loop-<workId>`, and workId is
 * `cl-YYYYMMDD-<8 hex>` (newWorkId). The orphan sweep reads `scope_unit` from an in-sandbox
 * `.meta.json` that a hostile pi CAN overwrite (the sandbox is its only writable path), so the
 * sweep must only ever hand `systemctl --user stop` a name matching this exact shape — never an
 * attacker-chosen unit (which would let a prompt-injected run stop arbitrary user services on the
 * next gateway restart).
 */
const CODE_LOOP_UNIT_RE = /^code-loop-cl-\d{8}-[0-9a-f]{8}$/;
export function isCodeLoopUnitName(unit: string): boolean {
  return CODE_LOOP_UNIT_RE.test(unit);
}

const META_MAX_BYTES = 64 * 1024;

export interface CodeLoopSweeperJobView {
  workroot: string;
  status: CodeLoopJobStatus;
  startedAtMs: number;
}

export interface CodeLoopSweeperCleanupHold {
  workroot: string;
  absenceVerified: boolean;
  release: () => Promise<void>;
}

export interface CodeLoopSweeperRuntime {
  jobs: Map<string, CodeLoopSweeperJobView>;
  cleanupResourceHolds: Map<string, CodeLoopSweeperCleanupHold>;
  releaseVerifiedCleanupResources: (workroot: string, workId: string) => Promise<void>;
  sweepTrustedGitDirs: (workroot: string) => void;
}

let sweeperRuntime: CodeLoopSweeperRuntime | null = null;

export function bindCodeLoopSweeperRuntime(runtime: CodeLoopSweeperRuntime): void {
  sweeperRuntime = runtime;
}

function getSweeperRuntime(): CodeLoopSweeperRuntime {
  if (sweeperRuntime === null) {
    throw new Error("code-loop sweeper runtime is not bound");
  }
  return sweeperRuntime;
}

// ─── Startup sweep (orphan detection + TTL reclaim, design §5) ──────────────────────────

/**
 * Scan the workroot at gateway startup. Any sandbox with a `.meta.json` status "running" and no
 * live in-memory job is orphaned (a restart killed its process) → stop its transient service and
 * only then mark it orphaned. Any sandbox older than the TTL is reclaimed (rm -rf).
 */
export async function sweepCodeLoopSandboxes(
  cfg: { workroot: string; retentionTtlMs: number },
  deps: { now: () => number; stopUnit: (unit: string) => Promise<void> }
): Promise<{ orphaned: number; reclaimed: number }> {
  const { jobs, cleanupResourceHolds, releaseVerifiedCleanupResources, sweepTrustedGitDirs } = getSweeperRuntime();
  let orphaned = 0;
  let reclaimed = 0;
  const now = deps.now();
  const cleanupVerifiedWorkIds = new Set<string>();
  // Another gateway process may have cleared the durable pending bit after proving absence,
  // but it cannot release this process's closures. Revisit every local hold independently of
  // that bit and obtain our own exact-unit proof before releasing ownership. A prior release
  // failure can retry without stopping again once this process has already proved absence.
  for (const [workId, hold] of cleanupResourceHolds) {
    if (hold.workroot !== resolve(cfg.workroot)) continue;
    if (!hold.absenceVerified) {
      await deps.stopUnit(`code-loop-${workId}`);
      const record = readDurableCodeLoopRunByWork(cfg.workroot, workId);
      if (record?.cleanup_pending) {
        persistDurableCodeLoopRun(cfg.workroot, { ...record, cleanup_pending: false });
      }
      hold.absenceVerified = true;
    }
    await releaseVerifiedCleanupResources(cfg.workroot, workId);
    cleanupVerifiedWorkIds.add(workId);
  }
  // Reap trusted cleanup obligations from the durable index first. A caged process owns and may
  // delete its sandbox, so directory enumeration must never be the only path to a residual unit.
  for (const record of listDurableCodeLoopRunsPendingCleanup(cfg.workroot)) {
    if (
      record.status === "running" && !cleanupResourceHolds.has(record.work_id) &&
      (jobs.has(record.work_id) || isDurableCodeLoopWorkLive(cfg.workroot, record.work_id))
    ) continue;
    const unitName = `code-loop-${record.work_id}`;
    if (!isCodeLoopUnitName(unitName)) continue;
    await deps.stopUnit(unitName);
    persistDurableCodeLoopRun(cfg.workroot, { ...record, cleanup_pending: false });
    const hold = cleanupResourceHolds.get(record.work_id);
    if (hold) hold.absenceVerified = true;
    await releaseVerifiedCleanupResources(cfg.workroot, record.work_id);
    cleanupVerifiedWorkIds.add(record.work_id);
  }
  // Enforce source retention from the trusted caller record even when the sandbox or its
  // agent-writable metadata was deleted/corrupted. This is idempotent and safe to run periodically.
  compactExpiredDurableCodeLoopRuns(cfg.workroot, now, cfg.retentionTtlMs);
  // The process-local table is also source-bearing: terminal Job.result contains the summary and
  // diff. Evict it from the same trusted start timestamp before consulting sandbox metadata, both
  // to enforce the TTL when metadata/the whole sandbox vanished and to bound memory growth.
  const canonicalWorkroot = resolve(cfg.workroot);
  for (const [workId, job] of jobs) {
    if (resolve(job.workroot) === canonicalWorkroot && job.status !== "running" &&
        now - job.startedAtMs > cfg.retentionTtlMs) jobs.delete(workId);
  }
  // The trusted host index is intentionally outside the agent cage. A gateway crash can leave
  // one behind, so reclaim it only after proving that neither this process nor a durable peer
  // still owns the work id. Malformed entries are ignored rather than becoming recursive targets.
  try {
    sweepTrustedGitDirs(cfg.workroot);
  } catch {
    // A malformed/hostile trusted index must not prevent the ordinary sandbox/orphan sweep.
  }
  let entries: string[];
  try {
    entries = readdirSync(cfg.workroot);
  } catch {
    return { orphaned, reclaimed };
  }
  for (const name of entries) {
    const dir = join(cfg.workroot, name);
    const metaPath = join(dir, ".meta.json");
    let meta: MetaRecord | null = null;
    if (existsSync(metaPath)) {
      let metaFd: number | null = null;
      try {
        // Open without following symlinks or blocking on a hostile FIFO, then inspect/read the
        // stable descriptor. The extra byte detects a file that grows past the cap after fstat,
        // closing the lstat/read TOCTOU window against an agent mutating its live sandbox.
        metaFd = openSync(
          metaPath,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
        );
        const metaStat = fstatSync(metaFd);
        if (metaStat.isFile() && metaStat.size <= META_MAX_BYTES) {
          const bytes = Buffer.allocUnsafe(META_MAX_BYTES + 1);
          const bytesRead = readSync(metaFd, bytes, 0, bytes.length, 0);
          if (bytesRead <= META_MAX_BYTES) {
            const parsed = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as Partial<MetaRecord>;
            if (typeof parsed.work_id === "string" && typeof parsed.status === "string" &&
                typeof parsed.started_at_ms === "number") meta = parsed as MetaRecord;
          }
        }
      } catch {
        /* hostile/partial metadata is never authoritative */
      } finally {
        if (metaFd !== null) closeSync(metaFd);
      }
    }
    const inferredWorkId = /^(cl-\d{8}-[0-9a-f]{8})-/.exec(name)?.[1] ?? null;
    const candidateWorkId = inferredWorkId ?? meta?.work_id ?? null;
    if (candidateWorkId === null) continue;
    let durable = readDurableCodeLoopRunByWork(cfg.workroot, candidateWorkId);
    const workId = durable?.work_id ?? candidateWorkId;
    let status = durable?.status ?? meta?.status ?? null;
    let filesystemStartedAtMs: number | null = null;
    if (durable === null && meta === null && inferredWorkId !== null) {
      try {
        const stat = lstatSync(dir);
        // Never follow or recursively operate through a look-alike symlink/file. A directory
        // mtime is the last-resort trusted age anchor only for a recordless cl-* sandbox.
        if (!stat.isDirectory()) continue;
        filesystemStartedAtMs = stat.mtimeMs;
      } catch {
        continue;
      }
    }
    const startedAtMs = durable?.started_at_ms ?? meta?.started_at_ms ?? filesystemStartedAtMs;
    const unitName = `code-loop-${workId}`;
    let unitCleanupVerified = cleanupVerifiedWorkIds.has(workId);

    // A terminal run may still carry a trusted durable cleanup obligation when the final user-bus
    // stop failed. Retry it even though the public result is already arm-error. For a running run,
    // only take ownership after its durable process identity is dead; never stop a rolling peer.
    if (
      durable?.cleanup_pending === true &&
      isCodeLoopUnitName(unitName) &&
      (status !== "running" || (!jobs.has(workId) && !isDurableCodeLoopWorkLive(cfg.workroot, workId)))
    ) {
      await deps.stopUnit(unitName);
      unitCleanupVerified = true;
      durable = { ...durable, cleanup_pending: false };
      persistDurableCodeLoopRun(cfg.workroot, durable);
      if (meta !== null) {
        meta = { ...meta, work_id: workId, cleanup_pending: false };
        writeMeta(dir, meta);
      }
    }

    // Orphan detection is anchored to the deterministic work id + durable process identity, not
    // the mutable metadata. A valid live lease survives rolling gateway overlap.
    if (status === "running" && !jobs.has(workId) && !isDurableCodeLoopWorkLive(cfg.workroot, workId)) {
      if (isCodeLoopUnitName(unitName)) {
        // Propagate a real user-bus/stop failure. Marking the run orphaned while its manager-
        // spawned pasta/bwrap tree is still active would permit a second concurrent run.
        if (!unitCleanupVerified) await deps.stopUnit(unitName);
      }
      if (meta !== null) writeMeta(dir, { ...meta, work_id: workId, status: "orphaned" });
      markDurableCodeLoopRunOrphaned(cfg.workroot, workId);
      durable = readDurableCodeLoopRunByWork(cfg.workroot, workId);
      status = durable?.status ?? "orphaned";
      recordCodeLoopRun("orphaned");
      orphaned++;
    }

    // Reclaim only non-running sandboxes. The trusted durable start time wins over any forged
    // `.meta.json`; deleted/garbled metadata therefore cannot extend source retention. #487: a
    // trusted suppressed record is reclaimed as soon as it is terminal with cleanup proved.
    const suppressedTerminal = durable?.content_capture === CONTENT_CAPTURE_SUPPRESSED &&
      durable.cleanup_pending !== true && status !== "running";
    if (suppressedTerminal ||
        (status !== "running" && startedAtMs !== null && now - startedAtMs > cfg.retentionTtlMs)) {
      try {
        compactDurableCodeLoopRunResult(cfg.workroot, workId);
        rmSync(dir, { recursive: true, force: true });
        reclaimed++;
      } catch {
        /* next periodic sweep retries */
      }
    }
  }
  // A crash can happen after the caller binding is fsync'd but before sandbox metadata exists.
  // The exact live work-id lease distinguishes those old records from a new start racing this
  // async sweep; PID liveness alone is insufficient because of reuse or a stale same-process row.
  const durableOrphans = markUnownedDurableCodeLoopRunsOrphaned(cfg.workroot, new Set(jobs.keys()));
  for (let i = 0; i < durableOrphans; i++) recordCodeLoopRun("orphaned");
  orphaned += durableOrphans;
  return { orphaned, reclaimed };
}
