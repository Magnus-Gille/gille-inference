/**
 * Residency generation for llama-swap upstreams (INFER-557, ADR-008).
 *
 * llama-swap's GET /running has no per-row generation, so a model evicted and reloaded under the
 * same id between two reads looks continuously `ready`. The kernel already assigns an identity that
 * changes on every reload: the upstream process's PID plus its start time (field 22 of
 * /proc/<pid>/stat) plus the boot id. A PID alone is reused, so it is never enough
 * (see code-loop-store.ts for the same rule).
 *
 * This reader maps each upstream listening port to that identity, using the processes in the
 * llama-swap unit's cgroup and the `--port N` in their argv. A port claimed by more than one
 * process maps to null (ambiguous), and so does a port whose process has a child in the cgroup: a
 * wrapper keeps its identity while the child that actually serves reloads (Codex round 1 on #564).
 * Any failure to read the cgroup throws, so the caller treats the generation as unavailable and
 * grants no credit (fail-conservative).
 *
 * WHY NOT a listening-socket owner check (/proc/net/tcp inode against /proc/<pid>/fd): the gateway
 * runs as its own service user, and another user's /proc/<pid>/fd is unreadable without
 * CAP_SYS_PTRACE, so that check would always come out unavailable. The leaf rule plus a loopback
 * /running endpoint (portFromRunningRow) covers the wrapper and remote-proxy cases it would catch.
 */
import { readFile as fsReadFile } from "node:fs/promises";

export type ReadText = (path: string) => Promise<string>;

export interface ProcessGenerationOptions {
  /** cgroup v2 membership of the llama-swap unit. */
  cgroupProcsPath?: string;
  procRoot?: string;
  readText?: ReadText;
  /** Aborts the remaining reads once the admission deadline has passed. */
  signal?: AbortSignal;
}

export const DEFAULT_LLAMA_SWAP_CGROUP_PROCS = "/sys/fs/cgroup/system.slice/llama-swap.service/cgroup.procs";

/** Port from an argv: `--port N` or `--port=N`. Null when absent or not one valid port. */
export function portFromArgv(argv: readonly string[]): number | null {
  const found: number[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    let raw: string | undefined;
    if (arg === "--port") raw = argv[i + 1];
    else if (arg.startsWith("--port=")) raw = arg.slice("--port=".length);
    if (raw === undefined) continue;
    if (!/^[0-9]{1,5}$/.test(raw)) return null;
    const port = Number(raw);
    if (port < 1 || port > 65_535) return null;
    found.push(port);
  }
  return found.length === 1 ? found[0]! : null;
}

/** Field 22 (starttime) of /proc/<pid>/stat; the comm field may contain spaces and parens. */
export function startTimeFromStat(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const token = stat.slice(close + 2).trim().split(/\s+/)[19];
  return token !== undefined && /^[0-9]+$/.test(token) ? token : null;
}

/** Field 4 (ppid) of /proc/<pid>/stat. */
export function parentPidFromStat(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const token = stat.slice(close + 2).trim().split(/\s+/)[1];
  return token !== undefined && /^[0-9]+$/.test(token) ? token : null;
}

/**
 * Map upstream port → `boot:pid:starttime`, or null when the port is ambiguous. Throws when the
 * cgroup or boot id cannot be read. A process that exits while being read is skipped.
 */
export async function readUpstreamGenerations(options: ProcessGenerationOptions = {}): Promise<Map<number, string | null>> {
  const signal = options.signal;
  const readText = options.readText ?? ((path: string) => fsReadFile(path, { encoding: "utf8", signal }));
  const procRoot = options.procRoot ?? "/proc";
  signal?.throwIfAborted();
  const bootId = (await readText(`${procRoot}/sys/kernel/random/boot_id`)).trim();
  if (bootId === "") throw new Error("boot id unavailable");
  const procs = await readText(options.cgroupProcsPath ?? DEFAULT_LLAMA_SWAP_CGROUP_PROCS);
  const byPort = new Map<number, Array<{ pid: string; identity: string | null }>>();
  const parents = new Set<string>();
  for (const raw of procs.split(/\s+/)) {
    if (raw === "") continue;
    if (!/^[0-9]+$/.test(raw)) throw new Error("malformed cgroup.procs");
    // A deadline that has passed stops the scan instead of reading on after admission returned.
    signal?.throwIfAborted();
    let cmdline: string;
    let stat: string;
    try {
      cmdline = await readText(`${procRoot}/${raw}/cmdline`);
      stat = await readText(`${procRoot}/${raw}/stat`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ESRCH") continue;
      throw err;
    }
    const parent = parentPidFromStat(stat);
    if (parent !== null) parents.add(parent);
    const port = portFromArgv(cmdline.split("\0").filter((part) => part !== ""));
    if (port === null) continue;
    const start = startTimeFromStat(stat);
    const entry = { pid: raw, identity: start === null ? null : `${bootId}:${raw}:${start}` };
    const list = byPort.get(port);
    if (list === undefined) byPort.set(port, [entry]);
    else list.push(entry);
  }
  const result = new Map<number, string | null>();
  for (const [port, entries] of byPort) {
    const sole = entries.length === 1 ? entries[0]! : null;
    // Ambiguous (several claimants) or not a leaf (a wrapper whose child serves): no identity.
    result.set(port, sole === null || parents.has(sole.pid) ? null : sole.identity);
  }
  return result;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Whether an http(s) origin names this host. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/**
 * Upstream port of a /running row: the `proxy` URL's port, else `--port N` in `cmd`. Only a
 * loopback proxy names a local process; a remote proxy that shares a port number with a local
 * process yields null (Codex round 1 on #564).
 */
export function portFromRunningRow(row: { proxy?: unknown; cmd?: unknown }): number | null {
  if (typeof row.proxy === "string") {
    let url: URL;
    try {
      url = new URL(row.proxy);
    } catch {
      return null;
    }
    if (!LOOPBACK_HOSTS.has(url.hostname) || url.port === "") return null;
    return Number(url.port);
  }
  if (typeof row.cmd === "string") return portFromArgv(row.cmd.split(/\s+/).filter((part) => part !== ""));
  return null;
}
