import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, link, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withGpuLeaseWriters } from "../src/homeserver/gpu-lease-writers.js";

const HAS_LINUX_FLOCK = process.platform === "linux" && existsSync("/usr/bin/flock");

describe("withGpuLeaseWriters", () => {
  const scratch: string[] = [];
  let parent: string;
  let directory: string;
  let lockPath: string;
  let ownerUid: number;

  beforeEach(async () => {
    parent = await mkdtemp(join(tmpdir(), "gpu-lease-writers-"));
    scratch.push(parent);
    directory = join(parent, "writers");
    await mkdir(directory, { mode: 0o755 });
    lockPath = join(directory, "lease-writers.lock");
    await writeFile(lockPath, "", { mode: 0o640 });
    await chmod(lockPath, 0o640);
    ownerUid = (await stat(directory)).uid;
  });

  afterEach(async () => {
    for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it.runIf(HAS_LINUX_FLOCK)("serializes a writer through the trusted fixed lock", async () => {
    await expect(withGpuLeaseWriters(
      async () => "written",
      { directory, ownerUid, required: true },
    )).resolves.toBe("written");
  });

  it("preserves the optional non-integrated path when the directory is absent", async () => {
    await rm(directory, { recursive: true });
    let invoked = false;
    await expect(withGpuLeaseWriters(
      async () => {
        invoked = true;
        return "legacy";
      },
      { directory, ownerUid, required: false },
    )).resolves.toBe("legacy");
    expect(invoked).toBe(true);
  });

  it("fails closed for a bad lock mode without invoking the writer", async () => {
    await chmod(lockPath, 0o600);
    let invoked = false;
    await expect(withGpuLeaseWriters(
      async () => {
        invoked = true;
        return "bad";
      },
      { directory, ownerUid, required: true },
    )).rejects.toThrow();
    expect(invoked).toBe(false);
  });

  it("fails closed for a multiply-linked lock without invoking the writer", async () => {
    await link(lockPath, join(directory, "lock-alias"));
    let invoked = false;
    await expect(withGpuLeaseWriters(
      async () => {
        invoked = true;
        return "bad";
      },
      { directory, ownerUid, required: true },
    )).rejects.toThrow();
    expect(invoked).toBe(false);
  });

  it("fails closed for a lock symlink without invoking the writer", async () => {
    const target = join(parent, "target.lock");
    await writeFile(target, "", { mode: 0o640 });
    await rm(lockPath);
    await symlink(target, lockPath);
    let invoked = false;
    await expect(withGpuLeaseWriters(
      async () => {
        invoked = true;
        return "bad";
      },
      { directory, ownerUid, required: true },
    )).rejects.toThrow();
    expect(invoked).toBe(false);
  });

  it("fails closed when the required directory is missing", async () => {
    await rm(directory, { recursive: true });
    let invoked = false;
    await expect(withGpuLeaseWriters(
      async () => {
        invoked = true;
        return "bad";
      },
      { directory, ownerUid, required: true },
    )).rejects.toThrow();
    expect(invoked).toBe(false);
  });

  it.runIf(HAS_LINUX_FLOCK)("blocks an external flock contender until the writer exits", async () => {
    const result = await withGpuLeaseWriters(
      async () => {
        const blocked = spawnSync("/usr/bin/flock", ["-n", lockPath, "-c", "true"], {
          encoding: "utf8",
        });
        expect(blocked.status).not.toBe(0);
        return "held";
      },
      { directory, ownerUid, required: true },
    );
    expect(result).toBe("held");
    const released = spawnSync("/usr/bin/flock", ["-n", lockPath, "-c", "true"], {
      encoding: "utf8",
    });
    expect(released.status).toBe(0);
  });

  it.runIf(HAS_LINUX_FLOCK)("releases the external flock after a throwing writer", async () => {
    await expect(withGpuLeaseWriters(
      async () => {
        const blocked = spawnSync("/usr/bin/flock", ["-n", lockPath, "-c", "true"], {
          encoding: "utf8",
        });
        expect(blocked.status).not.toBe(0);
        throw new Error("writer failed");
      },
      { directory, ownerUid, required: true },
    )).rejects.toThrow("writer failed");
    const released = spawnSync("/usr/bin/flock", ["-n", lockPath, "-c", "true"], {
      encoding: "utf8",
    });
    expect(released.status).toBe(0);
  });
});
