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
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { KeyScope } from "./keystore.js";

export const HOST_SNAPSHOT_TOOL_NAME = "host_snapshot";
const DEFAULT_DIR = "/var/lib/m5-observe";
const SCHEMA = "m5-observe/v1";
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** The collector runs once a minute; older than this means the timer is not running. */
export const HOST_SNAPSHOT_STALE_SECONDS = 300;
/** History may trail the snapshot by one collection interval plus slack. */
const HISTORY_LAG_SECONDS = 150;
const VIEWS = ["summary", "full", "alerts", "history"] as const;
type View = (typeof VIEWS)[number];
export interface HostSnapshotPrincipal {
  tier: "owner" | "guest";
  keyHash: string | null;
  scope: KeyScope;
  alias: string;
}

/**
 * Comma-separated key aliases, matched exactly (any alias the keystore accepts, as long as it has
 * no comma or surrounding whitespace). Read per call.
 */
function askAliases(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((a) => a.trim()).filter((a) => a.length > 0 && a.length <= 256));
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

type FileRead = { status: "ok"; text: string } | { status: "absent" | "unreadable" };

/** Whole file up to the cap (snapshot), asynchronously; larger files are refused. */
async function readWhole(path: string): Promise<FileRead> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(path, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return { status: "unreadable" };
    return { status: "ok", text: (await fh.readFile()).toString("utf8") };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable" };
  } finally {
    await fh?.close();
  }
}

/**
 * The last `n` parseable JSON lines, read backwards in 64 KiB chunks off the event loop. Each chunk
 * is scanned once; a torn or invalid line does not take one of the `n` places.
 */
async function readLastLines(path: string, n: number): Promise<{ status: "ok"; lines: unknown[] } | { status: "absent" | "unreadable" }> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(path, "r");
    const st = await fh.stat();
    if (!st.isFile()) return { status: "unreadable" };
    const CHUNK = 64 * 1024;
    let pos = st.size;
    let carry = Buffer.alloc(0); // bytes of a line that continues into the next (older) chunk
    const out: unknown[] = []; // newest first
    const take = (bytes: Buffer): void => {
      const text = bytes.toString("utf8").trim();
      if (text === "" || out.length >= n) return;
      try {
        out.push(JSON.parse(text));
      } catch {
        // A torn line from a concurrent append is skipped and does not count.
      }
    };
    while (pos > 0 && st.size - pos < MAX_FILE_BYTES && out.length < n) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const chunk = Buffer.alloc(len + carry.length);
      await fh.read(chunk, 0, len, pos);
      carry.copy(chunk, len);
      let end = chunk.length;
      for (let i = chunk.length - 1; i >= 0 && out.length < n; i--) {
        if (chunk[i] === 10) {
          take(chunk.subarray(i + 1, end));
          end = i;
        }
      }
      carry = Buffer.from(chunk.subarray(0, end));
    }
    if (pos === 0 && out.length < n) take(carry); // the file's first line
    return { status: "ok", lines: out.reverse() };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable" };
  } finally {
    await fh?.close();
  }
}

const unavailable = (reason: string): HostSnapshotResult => ({
  text: `Host observer unavailable: ${reason}. Install or check it with deploy/m5-observe/install.sh (INFER-594).`,
  isError: true,
  meta: { m5_code: "host_observer_unavailable", retryable: false },
});

export async function runHostSnapshot(
  args: Record<string, unknown>,
  options: { dir?: string; nowMs?: number } = {},
): Promise<HostSnapshotResult> {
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

  const raw = await readWhole(join(dir, "snapshot.json"));
  if (raw.status !== "ok") return unavailable(raw.status === "absent" ? "no snapshot exists" : "the snapshot is not readable");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.text);
  } catch {
    return unavailable("the snapshot is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return unavailable("the snapshot is not an object");
  const snap = parsed as Record<string, unknown>;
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
    // The text report of the same run, from the same file: freshness and content always match.
    const text = snap["summary_text"];
    if (typeof text !== "string") return unavailable("the snapshot has no text report");
    return {
      text: `age ${ageSeconds}s.${staleNote}\n${text}`,
      isError: false,
      structuredContent: { ...header, alerts: snap["alerts"] ?? [] },
    };
  }
  const file = view === "alerts" ? "alerts.jsonl" : "history.jsonl";
  const recent = await readLastLines(join(dir, file), linesArg);
  // "absent" alerts log = no transition yet; an absent history or any unreadable log is reported, not hidden.
  const log = recent.status === "ok" ? { log_status: "ok", entries: recent.lines } : { log_status: recent.status, entries: [] };
  // History is appended after the snapshot is written: if appending stopped, the snapshot stays
  // fresh while the newest sample ages. Report that age and flag it.
  let historyAge: number | null = null;
  if (view === "history" && log.entries.length > 0) {
    const t = Date.parse(String((log.entries[log.entries.length - 1] as Record<string, unknown>)?.["t"] ?? ""));
    historyAge = Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : null;
  }
  const historyStale = view === "history" && log.log_status === "ok"
    && (historyAge === null || historyAge > ageSeconds + HISTORY_LAG_SECONDS);
  const structuredContent = view === "alerts"
    ? { ...header, current: snap["alerts"] ?? [], log_status: log.log_status, transitions: log.entries }
    : { ...header, log_status: log.log_status, newest_sample_age_seconds: historyAge, history_stale: historyStale, history: log.entries };
  const warn = log.log_status === "unreadable" || (view === "history" && log.log_status === "absent")
    ? ` WARNING: ${file} is ${log.log_status}; this is missing evidence, not a clean record.`
    : historyStale ? ` WARNING: history stopped updating (newest sample ${historyAge ?? "?"}s old).` : "";
  return { text: JSON.stringify(structuredContent) + warn, isError: false, structuredContent };
}
