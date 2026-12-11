import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCK_INIT_GRACE_MS, tryDirLock } from "../src/homeserver/op/host.js";

// INFER-577, Codex round 3 (P2): the host-wide operator lock on a real filesystem.
describe("op host lock (tryDirLock)", () => {
  let root: string;
  let lock: string;
  const alive = (live: number[]) => (pid: number) => live.includes(pid);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "op-lock-"));
    lock = join(root, "m5-op", "lock");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const pidOf = () => readFileSync(join(lock, "pid"), "utf8").trim();
  const leftovers = () => readdirSync(join(root, "m5-op")).filter((name) => name !== "lock");

  it("acquires a free lock with the pid already in place and leaves no staging directory", () => {
    expect(tryDirLock(lock, 111, alive([111]))).toBe(true);
    expect(pidOf()).toBe("111");
    expect(leftovers()).toEqual([]);
  });

  it("a second process sees the live holder as LOCKED and does not disturb it", () => {
    expect(tryDirLock(lock, 111, alive([111, 222]))).toBe(true);
    expect(tryDirLock(lock, 222, alive([111, 222]))).toBe(false);
    expect(pidOf()).toBe("111");
    expect(leftovers()).toEqual([]);
  });

  it("a lock directory without a pid file (initialisation race) is held, not an internal error", () => {
    mkdirSync(lock, { recursive: true });
    expect(tryDirLock(lock, 222, alive([222]))).toBe(false);
    expect(readdirSync(lock)).toEqual([]);
  });

  it("an empty pid file is held, not reaped as stale", () => {
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), "");
    expect(tryDirLock(lock, 222, alive([222]))).toBe(false);
    expect(readFileSync(join(lock, "pid"), "utf8")).toBe("");
  });

  it("a pid-less lock older than the grace period is reaped", () => {
    mkdirSync(lock, { recursive: true });
    const old = (Date.now() - LOCK_INIT_GRACE_MS - 5_000) / 1000;
    utimesSync(lock, old, old);
    expect(tryDirLock(lock, 222, alive([222]))).toBe(true);
    expect(pidOf()).toBe("222");
    expect(leftovers()).toEqual([]);
  });

  it("a lock whose holder is dead is reaped and taken over", () => {
    expect(tryDirLock(lock, 111, alive([111]))).toBe(true);
    expect(tryDirLock(lock, 222, alive([222]))).toBe(true);
    expect(pidOf()).toBe("222");
    expect(leftovers()).toEqual([]);
  });

  it("a reaper that finds a fresh holder after judging the old one dead puts the lock back", () => {
    expect(tryDirLock(lock, 111, alive([111]))).toBe(true);
    // 111 is judged dead; before the reaper moves the lock, 333 has replaced it.
    let swapped = false;
    const judge = (pid: number) => {
      if (pid === 111 && !swapped) {
        swapped = true;
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
        writeFileSync(join(lock, "pid"), "333\n");
        return false;
      }
      return pid === 333;
    };
    expect(tryDirLock(lock, 222, judge)).toBe(false);
    expect(pidOf()).toBe("333");
    expect(leftovers()).toEqual([]);
  });
});
