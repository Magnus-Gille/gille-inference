/**
 * Memory held by the M5 heavy-job queue (INFER-604), as the gateway's memory admission sees it.
 *
 * Batch jobs run in one top-level cgroup, `m5jobs.slice`, whose `memory.max` the kernel enforces.
 * The queue daemon `m5-jobd` publishes what runs in `/run/m5-jobs/public/ledger.json`
 * (`m5-jobs-ledger/v1`, docs/m5-jobs.md). A job's reservation counts against model starts even
 * while the job has not touched it yet: `jobUnused = max(0, cap − A)`, where `A` is the slice's
 * anon+shmem and `cap` the reserved total.
 *
 * The kernel is the primary source; the ledger only refines it:
 * - fresh ledger: `cap = min(memory.max, Σ mem_bytes over ledger.running)`;
 * - missing ledger (not installed) or stale one (> 30 s, daemon stopped, so it starts nothing):
 *   `cap = memory.max` while the slice is populated, else 0;
 * - failed ledger (exists but unreadable, malformed or from the future): unknown, because the live
 *   daemon publishes a `starting` job before its slice is populated;
 * - no slice directory at all (`ENOENT`, not installed): A = 0, memory.max = ∞, populated = false.
 * Any other read failure leaves the job state unknown, which callers treat as "jobs active".
 *
 * Content-blind: the ledger carries project names, sizes and deadlines, never argv or paths, and
 * nothing here is logged except counts, byte totals and the ledger status.
 *
 * Reads are synchronous on purpose: three small cgroup files and one bounded JSON file, read while
 * the admission mutex is held, and also on the `admission_busy` path, which cannot await.
 */

import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, statSync } from "node:fs";

export const JOB_SLICE_DIR = "/sys/fs/cgroup/m5jobs.slice";
export const JOB_LEDGER_PATH = "/run/m5-jobs/public/ledger.json";
export const JOB_LEDGER_SCHEMA = "m5-jobs-ledger/v1";
/** A ledger older than this is ignored (m5-jobd rewrites it every few seconds). */
export const JOB_LEDGER_MAX_AGE_S = 30;
const LEDGER_MAX_BYTES = 1 << 20;
const SYS_MAX_BYTES = 64 * 1024;

export interface JobSliceRead {
  /** True when the slice directory does not exist (queue not installed). */
  missing: boolean;
  populated: boolean;
  /** Bytes; Infinity for "max". */
  memoryMax: number;
  anonShmemBytes: number;
}

export interface JobBusyItem {
  project: string;
  memBytes: number;
  /** Unix seconds, or null when unknown. */
  deadline: number | null;
}

export interface JobLedgerRead {
  /**
   * ok: fresh and valid. missing: no ledger file (queue not installed or daemon never ran).
   * stale: older than JOB_LEDGER_MAX_AGE_S (daemon stopped, so it starts nothing). failed: the file
   * exists but cannot be read or trusted (permissions, type, size, JSON, schema, future timestamp)
   * while the daemon may be live, so the job state is unknown.
   */
  status: "ok" | "missing" | "stale" | "failed";
  reservedBytes: number;
  running: JobBusyItem[];
}

export interface JobMemoryState {
  /** False only when the kernel and the ledger both show no job; null when unknown. */
  active: boolean | null;
  /** Reserved but not yet used by jobs; null when unknown. */
  unusedBytes: number | null;
  /** `off` when job enforcement is off and nothing was read. */
  ledger: JobLedgerRead["status"] | "off";
  /** Seconds until the earliest running job's deadline, when the ledger knows it. */
  earliestDeadlineInS: number | null;
  /** Only for owner-facing answers; never logged. */
  running: JobBusyItem[];
}

export type ReadSmallFile = (path: string, maxBytes: number) => string;

class NotFound extends Error {}

/** Read a small file without following a final symlink or blocking on a FIFO. */
export function readSmallFileSync(path: string, maxBytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new NotFound(path);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    // cgroup files report size 0; regular files must be bounded.
    if (!st.isFile()) throw new Error("not a regular file");
    if (st.size > maxBytes) throw new Error("file too large");
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > maxBytes) throw new Error("file too large");
    }
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parsePopulated(text: string): boolean | null {
  const m = /^populated ([01])$/m.exec(text);
  return m === null ? null : m[1] === "1";
}

function parseMemoryMax(text: string): number | null {
  const t = text.trim();
  if (t === "max") return Number.POSITIVE_INFINITY;
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

function parseAnonShmem(text: string): number | null {
  let anon: number | null = null;
  let shmem: number | null = null;
  for (const line of text.split("\n")) {
    const m = /^(anon|shmem) (\d+)$/.exec(line.trim());
    if (m === null) continue;
    const v = Number(m[2]);
    if (!Number.isSafeInteger(v)) return null;
    if (m[1] === "anon") anon = v;
    else shmem = v;
  }
  return anon === null || shmem === null ? null : anon + shmem;
}

function dirMissing(dir: string): boolean {
  try {
    statSync(dir);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * One reading of m5jobs.slice. `missing` only when the slice directory itself does not exist; null
 * when it exists but any of its files cannot be read or parsed (e.g. no memory controller).
 */
export function readJobSlice(
  read: ReadSmallFile = readSmallFileSync,
  dir = JOB_SLICE_DIR,
  isDirMissing: (dir: string) => boolean = dirMissing,
): JobSliceRead | null {
  try {
    const populated = parsePopulated(read(`${dir}/cgroup.events`, SYS_MAX_BYTES));
    const memoryMax = parseMemoryMax(read(`${dir}/memory.max`, SYS_MAX_BYTES));
    const anonShmemBytes = parseAnonShmem(read(`${dir}/memory.stat`, SYS_MAX_BYTES));
    if (populated === null || memoryMax === null || anonShmemBytes === null) return null;
    return { missing: false, populated, memoryMax, anonShmemBytes };
  } catch (err) {
    if (err instanceof NotFound && isDirMissing(dir)) {
      return { missing: true, populated: false, memoryMax: Number.POSITIVE_INFINITY, anonShmemBytes: 0 };
    }
    return null;
  }
}

const PROJECT = /^[a-z][a-z0-9]{0,23}$/;

/** The ledger's running reservations; `missing`, `stale` or `failed` are never trusted as content. */
export function readJobLedger(
  nowS: number,
  read: ReadSmallFile = readSmallFileSync,
  path = JOB_LEDGER_PATH,
): JobLedgerRead {
  const none: JobLedgerRead = { status: "failed", reservedBytes: 0, running: [] };
  let doc: unknown;
  try {
    doc = JSON.parse(read(path, LEDGER_MAX_BYTES));
  } catch (err) {
    if (err instanceof NotFound) return { ...none, status: "missing" };
    return none;
  }
  if (typeof doc !== "object" || doc === null) return none;
  const d = doc as Record<string, unknown>;
  if (d["schema"] !== JOB_LEDGER_SCHEMA || !Array.isArray(d["running"])) return none;
  const gen = d["generated_at"];
  if (typeof gen !== "number" || !Number.isFinite(gen)) return none;
  const age = nowS - gen;
  if (age < -5) return none;
  if (age > JOB_LEDGER_MAX_AGE_S) return { ...none, status: "stale" };
  const running: JobBusyItem[] = [];
  let reserved = 0;
  for (const r of d["running"] as unknown[]) {
    if (typeof r !== "object" || r === null) return none;
    const e = r as Record<string, unknown>;
    const mem = e["mem_bytes"];
    const project = e["project"];
    if (typeof mem !== "number" || !Number.isSafeInteger(mem) || mem < 0) return none;
    if (typeof project !== "string" || !PROJECT.test(project)) return none;
    const deadline = typeof e["deadline"] === "number" && Number.isFinite(e["deadline"]) ? e["deadline"] as number : null;
    reserved += mem;
    running.push({ project, memBytes: mem, deadline });
  }
  return { status: "ok", reservedBytes: reserved, running };
}

/**
 * Combine two slice readings taken around the host-memory read with one ledger reading:
 * A = min of the two (what jobs certainly hold), memory.max = max of the two, populated if either.
 */
export function jobMemoryState(
  before: JobSliceRead | null,
  after: JobSliceRead | null,
  ledger: JobLedgerRead,
  nowS: number,
): JobMemoryState {
  const deadlines = ledger.running.map((r) => r.deadline).filter((d): d is number => d !== null);
  const earliest = deadlines.length === 0 ? null : Math.max(0, Math.min(...deadlines) - nowS);
  const base = { ledger: ledger.status, earliestDeadlineInS: earliest, running: ledger.status === "ok" ? ledger.running : [] };
  // An unreadable slice, or a ledger that exists but cannot be trusted while the daemon may be
  // publishing a `starting` job (the slice is still empty then), is unknown: fail closed.
  if (before === null || after === null || ledger.status === "failed") return { ...base, active: null, unusedBytes: null };
  const populated = before.populated || after.populated;
  const memoryMax = Math.max(before.memoryMax, after.memoryMax);
  const used = Math.min(before.anonShmemBytes, after.anonShmemBytes);
  let cap: number;
  if (ledger.status === "ok") {
    cap = Math.min(memoryMax, ledger.reservedBytes);
  } else if (populated) {
    if (!Number.isFinite(memoryMax)) return { ...base, active: true, unusedBytes: null };
    cap = memoryMax;
  } else {
    cap = 0;
  }
  const active = cap > 0 || populated || (ledger.status === "ok" && ledger.running.length > 0);
  return { ...base, active, unusedBytes: Math.max(0, cap - used) };
}

export interface JobMemoryReaders {
  readSlice: () => JobSliceRead | null;
  readLedger: (nowS: number) => JobLedgerRead;
}

export const defaultJobMemoryReaders: JobMemoryReaders = {
  readSlice: () => readJobSlice(),
  readLedger: (nowS) => readJobLedger(nowS),
};

/** A quick state for paths that cannot bracket a memory read (one slice reading). */
export function quickJobMemoryState(readers: JobMemoryReaders, nowS = Date.now() / 1000): JobMemoryState {
  const slice = readers.readSlice();
  return jobMemoryState(slice, slice, readers.readLedger(nowS), nowS);
}

/** Retry-After for `m5_memory_busy`: the earliest job deadline when known, clamped to [5, 600]. */
export function memoryBusyRetryAfter(state: JobMemoryState | null, fallbackSeconds: number): number {
  const fallback = Number.isFinite(fallbackSeconds) ? fallbackSeconds : 30;
  const s = state?.earliestDeadlineInS ?? fallback;
  return Math.min(600, Math.max(5, Math.ceil(Number.isFinite(s) ? s : fallback)));
}
