/**
 * INFER-594 step 2: owner-only read of the M5 host observer's snapshot (deploy/m5-observe,
 * docs/m5-observe.md) as the MCP tool `host_snapshot`, so cloud threads can see processes,
 * listeners, memory/GPU and OOM kills through the authenticated gateway path without the owner
 * running commands on the box.
 *
 * Read-only: it reads files the root-owned collector wrote (already redacted there) and never
 * touches a process. Visible only to a real minted owner key with scope admin or agent, or an
 * owner `ask` key whose alias the operator listed in HOMESERVER_HOST_SNAPSHOT_ASK_ALIASES (ask
 * keys are handed to on-box and other agents, so they get host detail only by explicit grant).
 * Service scopes (inference, monitor, render), legacy static keys and guests never see it, and a
 * call from them falls through to the ordinary unknown-tool error.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { KeyScope } from "./keystore.js";

export const HOST_SNAPSHOT_TOOL_NAME = "host_snapshot";
const DEFAULT_DIR = "/var/lib/m5-observe";
const SCHEMA = "m5-observe/v1";
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** The collector runs once a minute; older than this means the timer is not running. */
export const HOST_SNAPSHOT_STALE_SECONDS = 300;
const VIEWS = ["summary", "full", "alerts", "history"] as const;
type View = (typeof VIEWS)[number];
export interface HostSnapshotPrincipal {
  tier: "owner" | "guest";
  keyHash: string | null;
  scope: KeyScope;
  alias: string;
}

/** Comma-separated key aliases; read per call so an operator change needs no code path restart. */
function askAliases(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((a) => a.trim()).filter((a) => /^[A-Za-z0-9._-]{1,64}$/.test(a)));
}

export function isHostSnapshotReader(
  principal: HostSnapshotPrincipal,
  askAliasList: string | undefined = process.env["HOMESERVER_HOST_SNAPSHOT_ASK_ALIASES"],
): boolean {
  if (principal.tier !== "owner" || principal.keyHash === null) return false;
  if (principal.scope === "admin" || principal.scope === "agent") return true;
  return principal.scope === "ask" && askAliases(askAliasList).has(principal.alias);
}

export const HOST_SNAPSHOT_TOOL = {
  name: HOST_SNAPSHOT_TOOL_NAME,
  description:
    "OWNER ONLY, read-only. The M5 host observer's latest snapshot (collected once a minute by a root timer): " +
    "processes with systemd unit and origin (service, ssh session, tmux), RSS/GPU memory, listening ports, " +
    "memory/swap/PSI, GPU, kernel OOM kills, sessions, cron, and alerts for anything outside supervised units. " +
    "argv is redacted at collection. view: summary (text report, default), full (JSON), alerts (current + recent " +
    "transitions), history (one line per minute). Observation only; it cannot stop anything.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      view: { type: "string", enum: [...VIEWS], description: "default summary" },
      lines: { type: "integer", minimum: 1, maximum: 2880, description: "alerts/history: how many recent lines (default 60)" },
    },
    required: [],
  },
};

export interface HostSnapshotResult {
  text: string;
  isError: boolean;
  structuredContent?: unknown;
  meta?: Record<string, unknown>;
}

function readCapped(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const size = Math.min(st.size, MAX_FILE_BYTES);
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, st.size > MAX_FILE_BYTES ? st.size - MAX_FILE_BYTES + off : off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function lastLines(text: string, n: number): unknown[] {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const out: unknown[] = [];
  for (const l of lines.slice(-n)) {
    try {
      out.push(JSON.parse(l));
    } catch {
      // A torn line from a concurrent append (or the cut at the size cap) is skipped.
    }
  }
  return out;
}

const unavailable = (reason: string): HostSnapshotResult => ({
  text: `Host observer unavailable: ${reason}. Install or check it with deploy/m5-observe/install.sh (INFER-594).`,
  isError: true,
  meta: { m5_code: "host_observer_unavailable", retryable: false },
});

export function runHostSnapshot(
  args: Record<string, unknown>,
  options: { dir?: string; nowMs?: number } = {},
): HostSnapshotResult {
  for (const k of Object.keys(args)) {
    if (k !== "view" && k !== "lines") return { text: `Unknown argument '${k}'.`, isError: true };
  }
  const view = (args["view"] ?? "summary") as View;
  if (!VIEWS.includes(view)) return { text: `view must be one of ${VIEWS.join(", ")}.`, isError: true };
  const linesArg = args["lines"] ?? 60;
  if (typeof linesArg !== "number" || !Number.isInteger(linesArg) || linesArg < 1 || linesArg > 2880) {
    return { text: "lines must be an integer from 1 to 2880.", isError: true };
  }
  const dir = options.dir ?? process.env["HOMESERVER_HOST_SNAPSHOT_DIR"] ?? DEFAULT_DIR;
  const nowMs = options.nowMs ?? Date.now();

  const raw = readCapped(join(dir, "snapshot.json"));
  if (raw === null) return unavailable("no snapshot is readable");
  let snap: Record<string, unknown>;
  try {
    snap = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return unavailable("the snapshot is not valid JSON");
  }
  if (snap["schema"] !== SCHEMA || typeof snap["generated_epoch"] !== "number") {
    return unavailable("the snapshot has an unknown schema");
  }
  const ageSeconds = Math.max(0, Math.round(nowMs / 1000 - (snap["generated_epoch"] as number)));
  const stale = ageSeconds > HOST_SNAPSHOT_STALE_SECONDS;
  const header = { generated_at: snap["generated_at"], age_seconds: ageSeconds, stale };
  const staleNote = stale ? ` WARNING: snapshot is ${ageSeconds}s old; the observer timer may be stopped.` : "";

  if (view === "full") {
    const structuredContent = { ...header, snapshot: snap };
    return { text: JSON.stringify(structuredContent), isError: false, structuredContent };
  }
  if (view === "summary") {
    const text = readCapped(join(dir, "snapshot.txt"));
    if (text === null) return unavailable("no text report is readable");
    return {
      text: `age ${ageSeconds}s.${staleNote}\n${text}`,
      isError: false,
      structuredContent: { ...header, alerts: snap["alerts"] ?? [] },
    };
  }
  const file = view === "alerts" ? "alerts.jsonl" : "history.jsonl";
  const recent = lastLines(readCapped(join(dir, file)) ?? "", linesArg);
  const structuredContent = view === "alerts"
    ? { ...header, current: snap["alerts"] ?? [], transitions: recent }
    : { ...header, history: recent };
  return { text: JSON.stringify(structuredContent), isError: false, structuredContent };
}
