/**
 * systemd helpers for the operator tool (INFER-577). Reads run as the owner; starts, stops and
 * transient dry runs go through `sudo -n` with argv that `plan` prints verbatim.
 */
import { OpError } from "./errors.js";
import type { OpHost } from "./host.js";

export interface UnitSpec {
  /** Unit name without suffix, e.g. gate-b-20261211t030012z. */
  name: string;
  uid: string;
  workingDirectory: string;
  environment: Record<string, string>;
  /** Extra `-p` properties (RuntimeMaxSec=…, TimeoutStopSec=…). */
  properties: string[];
  /** LoadCredential=<name>:<path> entries. */
  credentials: Array<{ name: string; path: string }>;
  command: string[];
}

export const MIN_SYSTEMD_FOR_TRANSIENT_CREDENTIALS = 250;

function envProperty(key: string, value: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || /[\s"'\\]/.test(value)) throw new Error(`unsafe unit environment ${key}`);
  return `Environment=${key}=${value}`;
}

function commonArgs(spec: UnitSpec): string[] {
  return [
    `--uid=${spec.uid}`,
    `--gid=${spec.uid}`,
    "-p", `WorkingDirectory=${spec.workingDirectory}`,
    "-p", "NoNewPrivileges=yes",
    ...Object.entries(spec.environment).flatMap(([k, val]) => ["-p", envProperty(k, val)]),
    ...spec.credentials.flatMap((c) => ["-p", `LoadCredential=${c.name}:${c.path}`]),
  ];
}

/** argv for a blocking dry run as the unit's user, with its environment; never its extra properties (e.g. GPU groups). */
export function dryRunArgv(spec: UnitSpec): string[] {
  return ["systemd-run", `--unit=${spec.name}-dryrun`, "--pipe", "--wait", "--collect", "--quiet", ...commonArgs(spec), ...spec.command];
}

/** argv for the real, detached unit. */
export function startArgv(spec: UnitSpec): string[] {
  return [
    "systemd-run",
    `--unit=${spec.name}`,
    "--quiet",
    ...commonArgs(spec),
    ...spec.properties.flatMap((p) => ["-p", p]),
    ...spec.command,
  ];
}

export interface UnitState {
  exists: boolean;
  activeState: string;
  subState: string;
  result: string;
  mainPid: number;
  execMainStatus: string;
  timeoutStopUSec: string;
}

export function parseShow(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

export async function showUnit(host: OpHost, unit: string): Promise<UnitState> {
  const res = await host.run("systemctl", [
    "show", unit, "--no-pager",
    "-p", "LoadState,ActiveState,SubState,Result,MainPID,ExecMainStatus,TimeoutStopUSec",
  ]);
  const p = parseShow(res.stdout);
  return {
    exists: res.code === 0 && p["LoadState"] !== undefined && p["LoadState"] !== "not-found",
    activeState: p["ActiveState"] ?? "unknown",
    subState: p["SubState"] ?? "unknown",
    result: p["Result"] ?? "unknown",
    mainPid: Number.parseInt(p["MainPID"] ?? "0", 10) || 0,
    execMainStatus: p["ExecMainStatus"] ?? "",
    timeoutStopUSec: p["TimeoutStopUSec"] ?? "",
  };
}

export async function systemdVersion(host: OpHost): Promise<number | null> {
  const res = await host.run("systemctl", ["--version"]);
  const m = /^systemd (\d+)/m.exec(res.stdout);
  return m === null ? null : Number(m[1]);
}

export async function requireTransientCredentials(host: OpHost): Promise<number> {
  const version = await systemdVersion(host);
  if (version === null || version < MIN_SYSTEMD_FOR_TRANSIENT_CREDENTIALS) throw new OpError("SYSTEMD_TOO_OLD", [`systemd ${version ?? "okänd"}`]);
  return version;
}

/** Seconds in a systemd time span such as "16min", "1h 30s" or "infinity". */
export function timespanSeconds(text: string): number | null {
  if (text === "infinity") return Number.POSITIVE_INFINITY;
  let total = 0;
  let matched = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)\b/g)) {
    matched = true;
    const n = Number(m[1]);
    total += m[2] === "us" ? n / 1e6 : m[2] === "ms" ? n / 1e3 : m[2] === "s" ? n : m[2] === "min" ? n * 60 : m[2] === "h" ? n * 3600 : n * 86400;
  }
  return matched ? total : null;
}

/**
 * Best-effort `systemctl reset-failed <unit>` when a specific transient unit is in failed state.
 * Call only after inspecting unit state and journal output. Never runs a global reset-failed.
 */
export async function resetFailedUnit(host: OpHost, unit: string): Promise<boolean> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]*\.service$/.test(unit)) throw new Error(`unsafe unit name: ${unit}`);
  const state = await showUnit(host, unit);
  if (!state.exists || state.activeState !== "failed") return false;
  const res = await host.run("systemctl", ["reset-failed", "--", unit], { root: true });
  return res.code === 0;
}

/** Lines of the unit's journal that a procedure allows through, newest last. Never a pager. */
export async function journalLines(host: OpHost, unit: string, allow: (line: string) => boolean, max = 30): Promise<string[] | null> {
  const args = ["-u", unit, "--no-pager", "-o", "cat", "-n", "400"];
  let res = await host.run("journalctl", args);
  if (res.code !== 0 || res.stdout.trim() === "") res = await host.run("journalctl", args, { root: true });
  if (res.code !== 0) return null;
  return res.stdout.split("\n").filter(allow).slice(-max);
}
