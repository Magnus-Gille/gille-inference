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
 * process maps to null (ambiguous). Any failure to read the cgroup throws, so the caller treats
 * the generation as unavailable and grants no credit (fail-conservative).
 */
import { readFile as fsReadFile } from "node:fs/promises";

export type ReadText = (path: string) => Promise<string>;

export interface ProcessGenerationOptions {
  /** cgroup v2 membership of the llama-swap unit. */
  cgroupProcsPath?: string;
  procRoot?: string;
  readText?: ReadText;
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

/**
 * Map upstream port → `boot:pid:starttime`, or null when the port is ambiguous. Throws when the
 * cgroup or boot id cannot be read. A process that exits while being read is skipped.
 */
export async function readUpstreamGenerations(options: ProcessGenerationOptions = {}): Promise<Map<number, string | null>> {
  const readText = options.readText ?? ((path: string) => fsReadFile(path, "utf8"));
  const procRoot = options.procRoot ?? "/proc";
  const bootId = (await readText(`${procRoot}/sys/kernel/random/boot_id`)).trim();
  if (bootId === "") throw new Error("boot id unavailable");
  const procs = await readText(options.cgroupProcsPath ?? DEFAULT_LLAMA_SWAP_CGROUP_PROCS);
  const result = new Map<number, string | null>();
  for (const raw of procs.split(/\s+/)) {
    if (raw === "") continue;
    if (!/^[0-9]+$/.test(raw)) throw new Error("malformed cgroup.procs");
    let cmdline: string;
    let stat: string;
    try {
      cmdline = await readText(`${procRoot}/${raw}/cmdline`);
      stat = await readText(`${procRoot}/${raw}/stat`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ESRCH") continue;
      throw err;
    }
    const port = portFromArgv(cmdline.split("\0").filter((part) => part !== ""));
    if (port === null) continue;
    const start = startTimeFromStat(stat);
    const identity = start === null ? null : `${bootId}:${raw}:${start}`;
    result.set(port, result.has(port) ? null : identity);
  }
  return result;
}

/** Upstream port of a /running row: the `proxy` URL's port, else `--port N` in `cmd`. */
export function portFromRunningRow(row: { proxy?: unknown; cmd?: unknown }): number | null {
  if (typeof row.proxy === "string") {
    try {
      const url = new URL(row.proxy);
      if (url.port !== "") return Number(url.port);
    } catch { /* fall through to cmd */ }
  }
  if (typeof row.cmd === "string") return portFromArgv(row.cmd.split(/\s+/).filter((part) => part !== ""));
  return null;
}
