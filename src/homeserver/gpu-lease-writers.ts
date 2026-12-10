import { spawn } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { GPU_RECOVERY_DIRECTORY, GpuRecoveryPendingError } from "./gpu-recovery-fence.js";

export type GpuLeaseWriterGuard = <T>(write: () => Promise<T>) => Promise<T>;

const GUARD_FILE = "lease-writers.lock";
const MISSING = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.gid === b.gid && a.mode === b.mode
    && a.nlink === b.nlink && a.size === b.size;
}

function acquireWriterFlock(fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    // The helper and parent share this open file description. The parent's FD
    // retains the kernel lock after the helper exits, until our final close.
    const child = spawn("/usr/bin/flock", ["-x", "-w", "2", "3"], {
      cwd: "/", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      stdio: ["ignore", "ignore", "ignore", fd], signal: AbortSignal.timeout(2_500),
    });
    let failed = false;
    child.on("error", () => { failed = true; });
    child.once("close", (code) => {
      if (!failed && code === 0) resolve();
      else reject(new GpuRecoveryPendingError());
    });
  });
}

/** Join the host-local write exclusion before mutating the canonical holder. */
export async function withGpuLeaseWriters<T>(
  write: () => Promise<T>,
  options: { directory?: string; ownerUid?: number; required?: boolean } = {},
): Promise<T> {
  const directory = options.directory ?? GPU_RECOVERY_DIRECTORY;
  const ownerUid = options.ownerUid ?? 0;
  const required = options.required ?? process.env["HOMESERVER_GPU_RECOVERY_WITNESS"] === "required";
  let parent: Stats;
  try {
    parent = await lstat(directory);
  } catch (error) {
    if (!required && MISSING(error)) return write();
    throw new GpuRecoveryPendingError();
  }
  if (process.platform !== "linux" || !parent.isDirectory() || parent.uid !== ownerUid || (parent.mode & 0o022) !== 0) {
    throw new GpuRecoveryPendingError();
  }
  const path = join(directory, GUARD_FILE);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new GpuRecoveryPendingError(); });
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.uid !== ownerUid || (file.mode & 0o7777) !== 0o640
      || file.nlink !== 1 || file.size !== 0 || file.dev !== parent.dev) {
      throw new GpuRecoveryPendingError();
    }
    await acquireWriterFlock(handle.fd);
    let currentParent: Stats, currentFile: Stats;
    try {
      [currentParent, currentFile] = await Promise.all([lstat(directory), lstat(path)]);
    } catch {
      throw new GpuRecoveryPendingError();
    }
    if (!currentParent.isDirectory() || currentParent.uid !== parent.uid || currentParent.mode !== parent.mode
      || currentParent.dev !== parent.dev || currentParent.ino !== parent.ino || !sameFile(file, currentFile)) {
      throw new GpuRecoveryPendingError();
    }
    return await write();
  } finally {
    await handle.close();
  }
}
