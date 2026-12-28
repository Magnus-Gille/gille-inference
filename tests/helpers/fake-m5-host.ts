/**
 * A pretend M5 for in-process tests of the operator runners (INFER-710): the runners' fixed host
 * paths are redirected into a temporary directory and their child processes are answered from
 * fields. Nothing outside the temporary directory is read or written and no program is started.
 *
 * A test file mocks `node:fs`, `node:fs/promises`, `node:child_process` and `node:net` with the factories below.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { promisify } from "node:util";

export const RUNNER_COMMIT = "a".repeat(40);
export const GATEWAY_ORIGIN = "http://127.0.0.1:18080";

/** Paths that exist only on the box; the working directory itself is never redirected. */
const HOST_PATHS = ["/etc/gille-inference", "/opt/gille-systemone-adapters", "/var/lib", "/home/magnus", "/proc"];

export interface FakeHost {
  root: string;
  /** Program and arguments of every child process, in order. */
  commands: string[][];
  units: Record<string, { load: string; active: string }>;
  listeners: string;
  gitStatus: string;
  versionOutput: string;
  diskFreeBytes: number;
  /** Local ports something listens on; real ones would collide with parallel test files. */
  openPorts: number[];
}

export const host: FakeHost = { root: "", commands: [], units: {}, listeners: "", gitStatus: "", versionOutput: "", diskFreeBytes: 0, openPorts: [] };

export function hostPath(path: string): string {
  const inside = (dir: string): boolean => path === dir || path.startsWith(`${dir}/`);
  if (host.root === "" || inside(process.cwd())) return path;
  return HOST_PATHS.some(inside) ? `${host.root}${path}` : path;
}

type AnyFn = (...args: unknown[]) => unknown;

function redirected<T extends object>(actual: T): T {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    // Classes (Stats, ReadStream) and constants pass through; every other export takes a path first.
    out[name] = typeof value === "function" && /^[a-z]/.test(name)
      ? Object.assign((...args: unknown[]) => (value as AnyFn)(...args.map((a, i) => (i < 2 && typeof a === "string" && a.startsWith("/") ? hostPath(a) : a))), value)
      : value;
  }
  return out as T;
}

export function fakeFs(actual: typeof Fs): typeof Fs {
  const fs = redirected(actual);
  /** Files are created by the test's own account; the box has them owned by root, or by its owner. */
  const owned = (stat: AnyFn): AnyFn => (path, ...rest) => {
    const st = stat(path, ...rest) as Fs.Stats;
    if (path === process.cwd() || String(path).startsWith("/home/magnus")) st.uid = 1000;
    else if (hostPath(String(path)) !== path) st.uid = 0;
    return st;
  };
  const out = {
    ...fs,
    lstatSync: owned(fs.lstatSync as AnyFn),
    statSync: owned(fs.statSync as AnyFn),
    statfsSync: () => ({ bavail: host.diskFreeBytes, bsize: 1 }),
  };
  return { ...out, default: out } as unknown as typeof Fs;
}

export function fakeFsPromises(actual: typeof FsPromises): typeof FsPromises {
  const out = redirected(actual);
  return { ...out, default: out } as unknown as typeof FsPromises;
}

function answer(argv: string[]): string {
  const program = argv[0]!.split("/").at(-1)!;
  if (program === "ss") return host.listeners;
  if (program === "systemctl" && argv[1] === "show") {
    const unit = host.units[argv[2]!];
    return `LoadState=${unit?.load ?? "not-found"}\nActiveState=${unit?.active ?? "inactive"}\nMainPID=100\nNRestarts=0\n`;
  }
  if (argv.includes("rev-parse")) return `${RUNNER_COMMIT}\n`;
  if ((program === "git" || program === "setpriv") && argv.includes("status")) return host.gitStatus;
  if (program === "llama-server" && argv[1] === "--version") return host.versionOutput;
  throw new Error(`unexpected command: ${argv.join(" ")}`);
}

export function fakeChildProcess(): Record<string, unknown> {
  const run = async (file: string, args: string[] = []): Promise<{ stdout: string; stderr: string }> => {
    host.commands.push([file, ...args]);
    return { stdout: answer([file, ...args]), stderr: "" };
  };
  const refuse = (file: string): never => {
    host.commands.push([file]);
    throw new Error(`unexpected child process: ${file}`);
  };
  const execFile = Object.assign(refuse, { [promisify.custom]: run });
  const out = { execFile, spawn: refuse, execFileSync: refuse, spawnSync: refuse, exec: refuse, fork: refuse };
  return { ...out, default: out };
}

/** `node:net` for a runner that only asks whether a local port is open. */
export function fakeNet(): Record<string, unknown> {
  const connect = ({ port }: { port: number }): EventEmitter => {
    const socket = Object.assign(new EventEmitter(), { setTimeout: () => socket, destroy: () => socket });
    const open = host.openPorts.includes(port);
    setImmediate(() => (open ? socket.emit("connect") : socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))));
    return socket;
  };
  return { connect, default: { connect } };
}

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export interface FakeGateway {
  /** `METHOD path` of every request; one to any other origin fails the test. */
  requests: string[];
  windowActive: boolean;
  grantOnlyModels: string[];
  toolChoiceNone: string | undefined;
  fetch: typeof fetch;
}

export function fakeGateway(): FakeGateway {
  const gw: FakeGateway = {
    requests: [], windowActive: false, grantOnlyModels: [], toolChoiceNone: "strip-tools-v1",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      gw.requests.push(`${init?.method ?? "GET"} ${url.origin === GATEWAY_ORIGIN ? "" : url.origin}${url.pathname}`);
      if (url.origin !== GATEWAY_ORIGIN) throw new Error(`unexpected request to ${url.origin}`);
      if (url.pathname === "/admin/maintenance/window") return Response.json({ active: gw.windowActive, toolChoiceNone: gw.toolChoiceNone });
      if (url.pathname === "/admin/models/grant-only") return Response.json({ grantOnlyModels: gw.grantOnlyModels });
      if (init?.method === "DELETE") return Response.json({});
      return new Response("not found", { status: 404 });
    },
  };
  return gw;
}
