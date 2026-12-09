import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const HOST_RECOVERY_DIRECTORY = "/var/lib/gille-gpu-recovery";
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

/**
 * The host supervisor owns this directory and replaces the witness atomically.
 * An installed but incomplete recovery contract is closed, including across a
 * gateway restart. The shared path also covers direct canonical GPU lease users.
 */
export function readGpuRecoveryFence(
  directory: string, ownerUid: number, required: boolean, bootId: string | null,
): boolean {
  try {
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.uid !== ownerUid || (dir.mode & 0o022) !== 0) return true;
  } catch (error) {
    // A host without the integration has no witness directory. On a host
    // configured to require it, a missing mount or directory never opens access.
    return required || !missing(error);
  }
  if (bootId === null || !BOOT_ID.test(bootId)) return true;
  try {
    const fd = openSync(join(directory, "witness.json"), constants.O_RDONLY | constants.O_NOFOLLOW
      | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.uid !== ownerUid || file.nlink !== 1 || (file.mode & 0o022) !== 0
        || file.size === 0 || file.size > MAX_WITNESS_BYTES) return true;
      const bytes = Buffer.alloc(MAX_WITNESS_BYTES + 1);
      const n = readSync(fd, bytes, 0, bytes.length, null);
      if (n !== file.size) return true;
      // Accept only the supervisor's canonical ready witness for this boot.
      // An ambiguous or duplicate field cannot be interpreted as readiness.
      const canonical = JSON.stringify({ version: 1, bootId, state: "ready" });
      const record = bytes.toString("utf8", 0, n);
      return record !== canonical && record !== canonical + "\n";
    } finally {
      closeSync(fd);
    }
  } catch {
    return true;
  }
}

export function isGpuRecoveryFenced(): boolean {
  return readGpuRecoveryFence(
    HOST_RECOVERY_DIRECTORY,
    0,
    process.env.HOMESERVER_GPU_RECOVERY_WITNESS === "required",
    hostBootId,
  );
}

export function assertGpuRecoveryReady(): void {
  if (isGpuRecoveryFenced()) throw new GpuRecoveryPendingError();
}
