/**
 * Proof that systemd units are gone before an exclusive maintenance window is released (INFER-599).
 *
 * A process that starts a transient *system* unit does not own it: when that process crashes, the
 * unit keeps the GPU. These helpers only read (`systemctl list-units/show`, cgroup files). They
 * never stop a unit, and anything they cannot read counts as "not proven gone".
 */
export interface UnitCommandResult {
  code: number;
  stdout: string;
}

export interface UnitReader {
  /** Runs `systemctl` with these arguments; rejects when it cannot be executed or times out. */
  systemctl(args: string[]): Promise<UnitCommandResult>;
  /** File text, or null when the file does not exist; rejects on any other error. */
  readFile(path: string): Promise<string | null>;
}

export interface ActiveGpuUnit {
  unit: string;
  invocationId: string;
}

const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.@\\-]{0,200}\.(service|scope)$/;
const GPU_GROUPS = ["render", "video"] as const;

export function assertUnitName(unit: string): string {
  if (!UNIT_NAME.test(unit)) throw new Error(`not a plain service or scope unit name: ${unit}`);
  return unit;
}

function blocks(text: string): Array<Record<string, string>> {
  return text.split(/\n\s*\n/).filter((b) => b.trim() !== "").map((block) => {
    const out: Record<string, string> = {};
    for (const line of block.split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    return out;
  });
}

/** The GPU groups by name and number, since a unit may name either, and the accounts in them. */
async function gpuGroups(reader: UnitReader): Promise<{ ids: Set<string>; members: Set<string> }> {
  const ids = new Set<string>(GPU_GROUPS);
  const members = new Set<string>();
  const text = await reader.readFile("/etc/group");
  if (text === null) throw new Error("/etc/group is missing");
  for (const line of text.split("\n")) {
    const [name, , gid, users] = line.split(":");
    if (!(GPU_GROUPS as readonly string[]).includes(name ?? "")) continue;
    if (gid !== undefined && gid !== "") ids.add(gid);
    for (const user of (users ?? "").split(",")) if (user.trim() !== "") members.add(user.trim());
  }
  return { ids, members };
}

/** Active, about to be started by a queued systemd job, or stopped with a process left behind. */
async function mayStillRun(row: Record<string, string>, unit: string, reader: UnitReader): Promise<boolean> {
  if (row["ActiveState"] !== "inactive" && row["ActiveState"] !== "failed") return true;
  if (!/^0?$/.test(row["Job"] ?? "")) return true;
  const events = await reader.readFile(`/sys/fs/cgroup${row["ControlGroup"] || `/system.slice/${unit}`}/cgroup.events`);
  return events !== null && !/^populated 0$/m.test(events);
}

/**
 * Transient system units with the render or video group that run, will run (a queued start, or a
 * timer or other unit that triggers them) or left a process behind. After the INFER-595 host
 * guard that group is how an unprivileged unit reaches the GPU. Permanent units (llama-swap) are
 * left out on purpose: a reviewed tool may restart them inside a window.
 */
export async function activeTransientGpuUnits(reader: UnitReader): Promise<ActiveGpuUnit[]> {
  const listed = await reader.systemctl([
    "list-units", "--all", "--type=service,scope",
    "--plain", "--no-legend", "--no-pager", "--full",
  ]);
  if (listed.code !== 0) throw new Error(`systemctl list-units failed (${listed.code})`);
  const units = listed.stdout.split("\n").map((l) => l.trim().split(/\s+/)[0] ?? "").filter((u) => u !== "");
  if (units.length === 0) return [];
  const shown = await reader.systemctl([
    "show", "--no-pager", "-p", "Id,Transient,ActiveState,ControlGroup,Job,TriggeredBy,User,Group,SupplementaryGroups,InvocationID", "--", ...units,
  ]);
  if (shown.code !== 0) throw new Error(`systemctl show failed (${shown.code})`);
  const rows = blocks(shown.stdout);
  if (rows.length !== units.length || rows.some((r) => r["Id"] === undefined || r["Transient"] === undefined)) {
    throw new Error("systemctl show returned an incomplete unit inventory");
  }
  const { ids, members } = await gpuGroups(reader);
  const found: ActiveGpuUnit[] = [];
  for (const r of rows) {
    if (r["Transient"] !== "yes") continue;
    const named = [r["Group"] ?? "", ...(r["SupplementaryGroups"] ?? "").split(/\s+/)].some((g) => ids.has(g));
    if (!named && !members.has(r["User"] ?? "")) continue;
    if ((r["TriggeredBy"] ?? "") === "" && !(await mayStillRun(r, r["Id"]!, reader))) continue;
    found.push({ unit: r["Id"]!, invocationId: r["InvocationID"] ?? "" });
  }
  return found;
}

/** True only when systemd reports the unit stopped or unknown, without a queued job, AND its cgroup holds no process. */
export async function unitIsGone(unit: string, reader: UnitReader): Promise<boolean> {
  assertUnitName(unit);
  const shown = await reader.systemctl(["show", unit, "--no-pager", "-p", "LoadState,ActiveState,ControlGroup,Job"]);
  if (shown.code !== 0) return false;
  return !(await mayStillRun(blocks(shown.stdout)[0] ?? {}, unit, reader));
}

export interface WindowUnitGuard {
  /** Units that still block a release; throws when that cannot be read. */
  blocking(): Promise<string[]>;
}

/**
 * Taken BEFORE the window opens. `named` units must not be running yet. Afterwards `blocking()`
 * reports the named units that are not gone and every transient GPU unit that was not there before.
 */
export async function createWindowUnitGuard(reader: UnitReader, named: readonly string[]): Promise<WindowUnitGuard> {
  for (const unit of named) {
    if (!(await unitIsGone(unit, reader))) throw new Error(`guarded unit ${unit} is already running, or its state is unreadable`);
  }
  const before = new Set((await activeTransientGpuUnits(reader)).map((u) => `${u.unit}\0${u.invocationId}`));
  return {
    async blocking() {
      const left = new Set<string>();
      for (const unit of named) if (!(await unitIsGone(unit, reader))) left.add(unit);
      for (const u of await activeTransientGpuUnits(reader)) {
        if (!before.has(`${u.unit}\0${u.invocationId}`)) left.add(u.unit);
      }
      return [...left].sort();
    },
  };
}

export interface GuardWaitDependencies {
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/**
 * Waits, with the fence still held, until two readings in a row show nothing left (a unit whose
 * start was requested just before a crash appears late). Returns false at `until`.
 */
export async function waitForUnitsGone(guard: WindowUnitGuard, until: number, deps: GuardWaitDependencies): Promise<boolean> {
  let clean = 0;
  let reported = "";
  for (;;) {
    let left: string;
    try {
      left = (await guard.blocking()).join(", ");
    } catch (error) {
      left = `unreadable unit state (${error instanceof Error ? error.message : String(error)})`;
    }
    clean = left === "" ? clean + 1 : 0;
    if (clean >= 2) return true;
    if (left !== "" && left !== reported) {
      reported = left;
      deps.log(`window kept closed to traffic: still waiting for ${left}`);
    }
    if (deps.now() >= until) return false;
    await deps.sleep(1_000);
  }
}
