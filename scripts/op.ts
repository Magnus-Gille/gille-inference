#!/usr/bin/env tsx
/**
 * op.ts — guided owner operations on the M5 (INFER-577). Run by the owner in their own shell on
 * the M5, from a clean checkout of a merged commit:
 *
 *   npm run op -- gate-b plan   [--start now|<UTC Z>] [--hours 1..3 | --window-end <UTC Z>]
 *   npm run op -- gate-b run    [--start now|<UTC Z>] [--hours 1..3 | --window-end <UTC Z>]
 *   npm run op -- gate-b status | stop | finish | abort
 *
 * See src/homeserver/operator-gate-b.ts and docs/gate-b-calibration-runbook.md.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  OpError,
  cmdAbort,
  cmdFinish,
  cmdRun,
  cmdStatus,
  cmdStop,
  maskSecrets,
  planText,
  type ExecOptions,
  type ExecResult,
  type OpDeps,
  type RunOptions,
} from "../src/homeserver/operator-gate-b.js";

/** Children never page, colour or need terminfo, whatever terminal the owner uses. */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, TERM: "dumb", PAGER: "cat", SYSTEMD_PAGER: "cat", SYSTEMD_COLORS: "0", GIT_PAGER: "cat", LC_ALL: "C" };
  delete out["M5_MAINTENANCE_KEY"];
  delete out["HOMESERVER_OWNER_KEY"];
  return out;
}

function exec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      env: childEnv(process.env),
      stdio: options.interactive ? "inherit" : ["pipe", "pipe", "pipe"],
      timeout: options.timeoutMs ?? 60_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => resolvePromise({ code: 127, stdout, stderr: `${stderr}${err.message}` }));
    child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
    if (!options.interactive) {
      child.stdin?.end(options.input ?? "");
    }
  });
}

export function parseOptions(args: string[]): RunOptions {
  const out: RunOptions = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const v = args[i + 1];
    if (a === "--start" && v !== undefined) { out.start = v; i++; continue; }
    if (a === "--hours" && v !== undefined) { out.hours = v; i++; continue; }
    if (a === "--window-end" && v !== undefined) { out.windowEnd = v; i++; continue; }
    throw new Error(`unknown or incomplete option: ${a}`);
  }
  return out;
}

export function realDeps(overrides: Partial<OpDeps> = {}): OpDeps {
  const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  return {
    exec,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    print: (line) => console.log(maskSecrets(line)),
    async ask(question) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    writeFile(path, text) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, path);
    },
    appendFile(path, text) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      appendFileSync(path, text, { mode: 0o600 });
    },
    listDir(path) {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
    makeDir(path) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        mkdirSync(path, { mode: 0o700 });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw err;
      }
    },
    removeDir: (path) => rmSync(path, { recursive: true, force: true }),
    rename(from, to) {
      try {
        renameSync(from, to);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") return false;
        throw err;
      }
    },
    pidAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    pid: process.pid,
    user: userInfo().username,
    home: homedir(),
    repoDir,
    nodePath: process.execPath,
    ...overrides,
  };
}

const USAGE = "usage: npm run op -- gate-b <plan|run|status|stop|finish|abort> [--start now|<UTC Z>] [--hours 1..3 | --window-end <UTC Z>]";

async function main(): Promise<void> {
  const [procedure, command, ...rest] = process.argv.slice(2);
  if (procedure !== "gate-b" || command === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  if (process.getuid?.() === 0) throw new Error("run this as your own user, not as root; it asks for sudo itself");
  const deps = realDeps();
  switch (command) {
    case "plan":
      for (const line of planText(deps, parseOptions(rest))) deps.print(line);
      return;
    case "run":
      return cmdRun(deps, parseOptions(rest));
    case "status":
      return cmdStatus(deps);
    case "stop":
      return cmdStop(deps);
    case "finish":
      return cmdFinish(deps);
    case "abort":
      return cmdAbort(deps);
    default:
      console.error(USAGE);
      process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    if (error instanceof OpError) {
      console.error(`[FAIL] ${maskSecrets(error.message)}`);
      console.error(`  next: ${error.next}`);
    } else {
      console.error(`[FAIL] ${maskSecrets(error instanceof Error ? error.message : String(error))}`);
    }
    process.exit(1);
  });
}
