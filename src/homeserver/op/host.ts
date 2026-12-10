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
    sudoValidate: () =>
      new Promise((resolve) => {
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
    tryLock: (path) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          mkdirSync(path, { mode: 0o700 });
          writeFileSync(join(path, "pid"), `${process.pid}\n`, { mode: 0o600 });
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const pid = Number.parseInt(readFileSync(join(path, "pid"), { encoding: "utf8", flag: "r" }).trim() || "0", 10);
          if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) return false;
          rmSync(path, { recursive: true, force: true }); // stale: the holder is gone
        }
      }
      return false;
    },
    unlock: (path) => rmSync(path, { recursive: true, force: true }),
    getJson: async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname !== "127.0.0.1") throw new Error("getJson is loopback-only");
      const res = await fetch(parsed, { redirect: "error", signal: AbortSignal.timeout(5_000) });
      const body = await res.json().catch(() => null);
      return { status: res.status, body };
    },
    ask: (question) =>
      new Promise((resolve) => {
        if (!process.stdin.isTTY) {
          resolve(null);
          return;
        }
        const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
        process.stdout.write(question);
        rl.once("line", (line) => { rl.close(); resolve(line.trim()); });
        rl.once("close", () => resolve(null));
      }),
    print: (line) => {
      process.stdout.write(`${line}\n`);
    },
  };
}
