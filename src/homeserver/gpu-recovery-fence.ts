import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, type BigIntStats } from "node:fs";
import { join } from "node:path";

export const GPU_RECOVERY_DIRECTORY = "/var/lib/gille-gpu-recovery";
const MAX_WITNESS_BYTES = 512;
const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const GPU_RECOVERY_PENDING = "GPU admission is closed pending host recovery verification";

export class GpuRecoveryPendingError extends Error {
  constructor() {
    super(GPU_RECOVERY_PENDING);
    this.name = "GpuRecoveryPendingError";
  }
}

function currentBootId(): string | null {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return BOOT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

const hostBootId = currentBootId();

function missing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export interface GpuRecoveryRun {
  bootId: string;
  runId: string;
  deadlineNs: string;
}

export function isGpuRecoveryRun(value: Record<string, unknown> | null): value is Record<string, unknown> & GpuRecoveryRun {
  const { bootId, runId, deadlineNs } = value ?? {};
  return typeof bootId === "string" && bootId.length === 36 && BOOT_ID.test(bootId)
    && typeof runId === "string" && runId.length === 32 && /^[0-9a-f]{32}$/.test(runId)
    && typeof deadlineNs === "string" && /^[1-9][0-9]{0,19}$/.test(deadlineNs)
    && BigInt(deadlineNs).toString() === deadlineNs && BigInt(deadlineNs) < (1n << 64n);
}

function stamp(st: BigIntStats): string {
  return [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.mode, st.uid, st.nlink, st.size].join(":");
}

// undefined is a missing directory on a host without the integration. A missing file,
// a transient change or unreadable data in an existing recovery directory is unknown.
function readWitness(directory: string, ownerUid: number, strict: boolean):
{ record: string; identity: string } | null | undefined {
  if (!Number.isSafeInteger(ownerUid) || ownerUid < 0) return null;
  let dir: BigIntStats;
  const uid = BigInt(ownerUid);
  try {
    dir = lstatSync(directory, { bigint: true });
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022n) !== 0n) return null;
  } catch (error) {
    return missing(error) ? undefined : null;
  }
  try {
    const path = join(directory, "witness.json");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd, { bigint: true });
      if (!file.isFile() || file.uid !== uid || file.nlink !== 1n || (file.mode & 0o022n) !== 0n
        || file.size === 0n || file.size > BigInt(MAX_WITNESS_BYTES)
        || (strict && ((file.mode & 0o7777n) !== 0o644n || file.dev !== dir.dev))) return null;
      const bytes = Buffer.alloc(MAX_WITNESS_BYTES + 1);
      const n = readSync(fd, bytes, 0, bytes.length, null);
      if (BigInt(n) !== file.size) return null;
      if (!strict) return { record: bytes.toString("utf8", 0, n), identity: "" };
      const identity = stamp(file);
      if (identity !== stamp(fstatSync(fd, { bigint: true }))
        || identity !== stamp(lstatSync(path, { bigint: true }))
        || stamp(dir) !== stamp(lstatSync(directory, { bigint: true }))) return null;
      return { record: bytes.toString("utf8", 0, n), identity: [dir.dev, dir.ino, identity].join(":") };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * The host supervisor owns this directory and replaces the witness atomically.
 * An installed but incomplete recovery contract is closed, including across a
 * gateway restart. The shared path also covers direct canonical GPU lease users.
 */
export function readGpuRecoveryFence(
  directory: string, ownerUid: number, required: boolean, bootId: string | null,
): boolean {
  const witness = readWitness(directory, ownerUid, false);
  if (witness === undefined) return required;
  if (witness === null || bootId === null || !BOOT_ID.test(bootId)) return true;
  const canonical = JSON.stringify({ version: 1, bootId, state: "ready" });
  return witness.record !== canonical && witness.record !== canonical + "\n";
}

/** Identity of the exact same-boot closed record. A generic closed/unknown fence is insufficient. */
export function readClosedGpuRecoveryWitness(
  directory: string, ownerUid: number, bootId: string | null, expected: GpuRecoveryRun,
): string | null {
  if (bootId !== expected.bootId || !isGpuRecoveryRun({ ...expected })) return null;
  const witness = readWitness(directory, ownerUid, true);
  const canonical = JSON.stringify({
    version: 1, bootId, state: "closed", runId: expected.runId, deadlineNs: expected.deadlineNs,
  }) + "\n";
  return witness?.record === canonical ? witness.identity : null;
}

export function closedGpuRecoveryWitness(expected: GpuRecoveryRun): string | null {
  return readClosedGpuRecoveryWitness(GPU_RECOVERY_DIRECTORY, 0, hostBootId, expected);
}

export function isGpuRecoveryFenced(): boolean {
  return readGpuRecoveryFence(
    GPU_RECOVERY_DIRECTORY,
    0,
    process.env.HOMESERVER_GPU_RECOVERY_WITNESS === "required",
    hostBootId,
  );
}

export function assertGpuRecoveryReady(): void {
  if (isGpuRecoveryFenced()) throw new GpuRecoveryPendingError();
}
