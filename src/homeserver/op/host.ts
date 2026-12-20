/**
 * The operator tool's only door to the machine (INFER-577, ADR-011).
 *
 * Every procedure talks to the host through this interface, so the whole tool can run against a
 * fake host in tests (fake sudo, fake systemd, fake key store, injected crashes). The real
 * implementation runs as the invoking owner (`magnus`); root is reached only through
 * `sudo -n <system binary>` after one interactive `sudo -v`, never by running node/tsx as root.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Run through `sudo -n` (the owner validated sudo once, interactively, before this). */
  root?: boolean;
  /** Bytes for the child's stdin (used for the pinned root shell script). */
  input?: string;
  timeoutMs?: number;
}

export interface OpHost {
  readonly home: string;
  readonly user: string;
  readonly uid: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Spawn without a shell. stdout/stderr are captured, never echoed. */
  run(command: string, args: readonly string[], options?: RunOptions): Promise<CommandResult>;
  /** Interactive `sudo -v`: the one place the owner types a password. */
  sudoValidate(): Promise<boolean>;
  /** `sudo -k`: drop the cached sudo credential. */
  sudoForget(): Promise<void>;
  readText(path: string): string | null;
  /** Atomic write, mode 0600. */
  writePrivate(path: string, text: string): void;
  appendPrivate(path: string, text: string): void;
  /** mkdir -p with mode 0700 on the leaf, verified. */
  ensurePrivateDir(path: string): void;
  /** Permission bits, or null when absent. */
  mode(path: string): number | null;
  list(dir: string): string[];
  remove(path: string): void;
  /** Exclusive per-host lock; false when another live process holds it. */
  tryLock(path: string): boolean;
  unlock(path: string): void;
  /** GET on a loopback URL; JSON body or null. Used only for read-only llama-swap /running. */
  getJson(url: string): Promise<{ status: number; body: unknown }>;
  /** One line from the owner; null when stdin is not a terminal. */
  ask(question: string): Promise<string | null>;
  /** One plain line to the owner (no colour, no cursor control). */
  print(line: string): void;
}

/** Fixed environment for every child: no pager, no colour, a TERM that has terminfo. */
export function childEnvironment(env: NodeJS.ProcessEnv, terminfoExists: (term: string) => boolean): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ"]) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  const term = env["TERM"];
  out["TERM"] = term !== undefined && /^[A-Za-z0-9._+-]{1,64}$/.test(term) && terminfoExists(term) ? term : "xterm-256color";
  out["SYSTEMD_PAGER"] = "cat";
  out["PAGER"] = "cat";
  out["SYSTEMD_COLORS"] = "0";
  out["SYSTEMD_LESS"] = "";
  out["NO_COLOR"] = "1";
  return out;
}

export function terminfoExists(term: string, home = homedir()): boolean {
  const first = term[0] ?? "";
  const hex = first.charCodeAt(0).toString(16);
  const roots = [join(home, ".terminfo"), "/etc/terminfo", "/lib/terminfo", "/usr/share/terminfo", "/usr/lib/terminfo"];
  return roots.some((root) => existsSync(join(root, first, term)) || existsSync(join(root, hex, term)));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A lock directory whose pid file is missing or unreadable is treated as held for this long. */
export const LOCK_INIT_GRACE_MS = 60_000;

function readLockPid(dir: string): number | null {
  try {
    const raw = readFileSync(join(dir, "pid"), { encoding: "utf8", flag: "r" }).trim();
    return /^[1-9][0-9]{0,9}$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

function lockAgeMs(dir: string, nowMs: number): number | null {
  try {
    return nowMs - statSync(dir).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Host-wide operator lock (INFER-577). mkdir is the atomic acquisition; the pid file is written
 * right after. A contender can therefore see the directory before its pid exists (Codex round 3,
 * P2), so an existing lock counts as held while its pid is alive, and also while its pid file is
 * missing, empty or invalid and the directory is younger than LOCK_INIT_GRACE_MS. Such a lock is
 * never mistaken for a stale one and never raises an internal error. Only a lock that is
 * provably stale is reaped, and reaping first moves it to a unique tombstone, so two reapers
 * cannot both remove it; if the tombstone turns out to hold a different pid than the one judged
 * dead, it is put back and the lock is reported held.
 */
export function tryDirLock(
  path: string,
  pid: number,
  alive: (pid: number) => boolean,
  nowMs: () => number = Date.now,
): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = readLockPid(path);
      if (holder !== null && alive(holder)) return false;
      if (holder === null) {
        const age = lockAgeMs(path, nowMs());
        if (age === null) continue; // released between mkdir and the read: try again
        if (age < LOCK_INIT_GRACE_MS) return false;
      }
      const tomb = `${path}.stale-${pid}-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(path, tomb);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // another reaper won
        throw error;
      }
      if (readLockPid(tomb) !== holder) {
        // A fresh lock replaced the stale one between the read and the move: put it back.
        try {
          renameSync(tomb, path);
        } catch {
          // path is held again by a newer process; the moved lock's owner still holds its own pid file
        }
        return false;
      }
      rmSync(tomb, { recursive: true, force: true });
      continue;
    }
    try {
      // "wx": if a reaper restored another holder's lock into this directory, do not claim it.
      writeFileSync(join(path, "pid"), `${pid}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    return true;
  }
  return false;
}

/**
 * One line from an interactive terminal, or null without a TTY or at end of input. The answer is
 * settled before the interface is closed: close() emits "close" synchronously, and resolving
 * null there first swallowed the typed word (first M5 run 2026-12-11: "gate-b" → CONFIRM_REQUIRED).
 */
export function askLine(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  question: string,
  isTty: boolean,
): Promise<string | null> {
  return new Promise((resolve) => {
    if (!isTty) {
      resolve(null);
      return;
    }
    const rl = createInterface({ input, output, terminal: false });
    let settled = false;
    rl.once("line", (line) => {
      settled = true;
      resolve(line.trim());
      rl.close();
    });
    rl.once("close", () => {
      if (!settled) resolve(null);
    });
    output.write(question);
  });
}

export function realHost(): OpHost {
  const env = childEnvironment(process.env, (t) => terminfoExists(t));
  const capture = (command: string, args: readonly string[], options: RunOptions = {}): Promise<CommandResult> =>
    new Promise((resolve) => {
      const argv = options.root === true ? ["-n", command, ...args] : [...args];
      const bin = options.root === true ? "sudo" : command;
      const child = spawn(bin, argv, { env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let done = false;
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
      }, options.timeoutMs ?? 60_000);
      child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
      child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
      const finish = (code: number): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      };
      child.on("error", () => finish(127));
      child.on("close", (code) => finish(code ?? 1));
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    });
  return {
    home: homedir(),
    user: userInfo().username,
    uid: process.getuid?.() ?? -1,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    run: capture,
    // A host that grants NOPASSWD needs no prompt (`sudo -v` still asks when any rule needs a
    // password); otherwise ask interactively as before (INFER-655).
    sudoValidate: async () => (await capture("sudo", ["-n", "true"], { timeoutMs: 10_000 })).code === 0 || await
      new Promise<boolean>((resolve) => {
        const child = spawn("sudo", ["-v", "-p", "sudo-lösenord för %u: "], { env, stdio: "inherit" });
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code === 0));
      }),
    sudoForget: async () => {
      await capture("sudo", ["-k"]);
    },
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    writePrivate: (path, text) => {
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, text, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    },
    appendPrivate: (path, text) => {
      appendFileSync(path, text, { mode: 0o600 });
    },
    ensurePrivateDir: (path) => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chmodSync(path, 0o700);
    },
    mode: (path) => {
      try {
        return statSync(path).mode & 0o777;
      } catch {
        return null;
      }
    },
    list: (dir) => {
      try {
        return readdirSync(dir).sort();
      } catch {
        return [];
      }
    },
    remove: (path) => rmSync(path, { force: true, recursive: true }),
    tryLock: (path) => tryDirLock(path, process.pid, isAlive),
    unlock: (path) => rmSync(path, { recursive: true, force: true }),
    getJson: async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname !== "127.0.0.1") throw new Error("getJson is loopback-only");
      const res = await fetch(parsed, { redirect: "error", signal: AbortSignal.timeout(5_000) });
      const body = await res.json().catch(() => null);
      return { status: res.status, body };
    },
    ask: (question) => askLine(process.stdin, process.stdout, question, process.stdin.isTTY === true),
    print: (line) => {
      process.stdout.write(`${line}\n`);
    },
  };
}
