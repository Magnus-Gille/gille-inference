/**
 * INFER-594 step 2: owner-only read of the M5 host observer's snapshot (deploy/m5-observe,
 * docs/m5-observe.md) as the MCP tool `host_snapshot`, so cloud threads can see processes,
 * listeners, memory/GPU and OOM kills through the authenticated gateway path without the owner
 * running commands on the box.
 *
 * Read-only: it reads files the root-owned collector wrote (already redacted there) and never
 * touches a process. Visible only to a real minted owner key with scope admin or agent, or to an
 * owner-consented connector sign-in whose OAuth grant id the operator listed in
 * HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS (an explicit permission on that grant, see
 * `homeserver oauth list`). A listed grant has access only while its backing owner key has a
 * scope a grant can bind (ask, inference), so narrowing the key with `keys restrict` never adds
 * access; a bare ask key never has it, so ask keys handed to agents never see host detail. Files
 * are opened without following symlinks (the observer account owns them).
 * Service scopes (inference, monitor, render), legacy static keys and guests never see it, and a
 * call from them falls through to the ordinary unknown-tool error.
 */
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { isAbsolute, join } from "node:path";
import type { KeyScope } from "./keystore.js";

export const HOST_SNAPSHOT_TOOL_NAME = "host_snapshot";
const DEFAULT_DIR = "/var/lib/m5-observe";
const SCHEMA = "m5-observe/v1";
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** The collector caps its logs far below these; a log beyond them is not scanned further. */
const MAX_SCANNED_LINES = 25_000;
const MAX_SKIPPED_LINES = 1_000;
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
  /** Set only for a connector sign-in the owner consented to (OAuth grant). */
  oauthGrantId?: string;
}

/** Comma-separated OAuth grant ids, matched exactly. Read per call. */
function listedGrants(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((a) => a.trim()).filter((a) => a.length > 0 && a.length <= 256));
}

export function isHostSnapshotReader(
  principal: HostSnapshotPrincipal,
  grantList: string | undefined = process.env["HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS"],
): boolean {
  if (principal.tier !== "owner" || principal.keyHash === null) return false;
  // A bare minted key: interactive owner scopes only.
  if (principal.oauthGrantId === undefined) return principal.scope === "admin" || principal.scope === "agent";
  // A connector sign-in: only the scopes a grant can bind (allowlist), and only a listed grant.
  return (principal.scope === "ask" || principal.scope === "inference") && listedGrants(grantList).has(principal.oauthGrantId);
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
  /** Gateway trace class: caller errors and busy are not gateway failures. */
  trace?: { traceOutcome: string; traceErrorClass?: string };
}

const BAD_REQUEST_TRACE = { traceOutcome: "bad_request", traceErrorClass: "invalid_request_error" };

/** Argument check, done before a slot is taken; null when the arguments are valid. */
export function hostSnapshotArgumentProblem(args: Record<string, unknown>): HostSnapshotResult | null {
  for (const k of Object.keys(args)) {
    if (k !== "view" && k !== "lines") return { text: `Unknown argument '${k}'.`, isError: true, trace: BAD_REQUEST_TRACE };
  }
  const view = args["view"] ?? "summary";
  if (typeof view !== "string" || !(VIEWS as readonly string[]).includes(view)) {
    return { text: `view must be one of ${VIEWS.join(", ")}.`, isError: true, trace: BAD_REQUEST_TRACE };
  }
  const lines = args["lines"] ?? 60;
  if (typeof lines !== "number" || !Number.isInteger(lines) || lines < 1 || lines > 2880) {
    return { text: "lines must be an integer from 1 to 2880.", isError: true, trace: BAD_REQUEST_TRACE };
  }
  return null;
}

type FileRead = { status: "ok"; text: string } | { status: "absent" | "unreadable" };

/**
 * O_NONBLOCK: a FIFO (or other special file) planted at an observer path must not block the open
 * and hold a slot; the descriptor is then refused by the regular-file check. O_NOFOLLOW: the files
 * belong to the observer account, which must not be able to point the gateway at a file only the
 * gateway can read. Regular files are unaffected by either flag.
 */
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

/** Test-only barrier, awaited after the snapshot read and before the log read. Unset in production. */
export const hostSnapshotTestHooks: { afterSnapshotRead?: () => Promise<void> } = {};

/** Fill `buf` from `pos`; false on a short read (the file shrank). */
async function readExactly(fh: FileHandle, buf: Buffer, pos: number): Promise<boolean> {
  let off = 0;
  while (off < buf.length) {
    const { bytesRead } = await fh.read(buf, off, buf.length - off, pos + off);
    if (bytesRead === 0) return false;
    off += bytesRead;
  }
  return true;
}

/** Whole file up to the cap (snapshot), asynchronously; larger or growing files are refused. */
async function readWhole(path: string): Promise<FileRead> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(path, READ_FLAGS);
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return { status: "unreadable" };
    // Bounded by the cap whatever the file does after stat: read at most cap + 1 bytes.
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(Math.min(64 * 1024, MAX_FILE_BYTES + 1 - total));
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      parts.push(buf.subarray(0, bytesRead));
      total += bytesRead;
      if (total > MAX_FILE_BYTES) return { status: "unreadable" };
    }
    return { status: "ok", text: Buffer.concat(parts).toString("utf8") };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable" };
  } finally {
    await fh?.close();
  }
}

/**
 * The last `n` parseable JSON lines, read backwards in 64 KiB chunks off the event loop, at most
 * MAX_FILE_BYTES. Each byte is scanned once and copied at most twice (linear in the bytes read);
 * a torn or invalid line does not take one of the `n` places, nor does a record that `accept`
 * rejects (it is left out before counting).
 */
export async function readLastLines(
  path: string,
  n: number,
  accept: (record: unknown) => boolean = () => true,
): Promise<{ status: "ok" | "partial"; lines: unknown[] } | { status: "absent" | "unreadable" }> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(path, READ_FLAGS);
    const st = await fh.stat();
    if (!st.isFile()) return { status: "unreadable" };
    const CHUNK = 64 * 1024;
    let pos = st.size;
    // Pieces of the line that continues into older chunks, in reading order (newest bytes first).
    let carry: Buffer[] = [];
    const out: unknown[] = []; // newest first
    let skipped = 0;
    let scanned = 0;
    let stoppedEarly = false; // too many lines or malformed records: the log is not trusted further
    const take = (pieces: Buffer[]): void => {
      if (out.length >= n) return;
      const text = Buffer.concat(pieces).toString("utf8").trim(); // pieces oldest first
      if (text === "") return;
      let record: unknown;
      try {
        record = JSON.parse(text);
      } catch {
        skipped++; // a torn or malformed record: skipped, does not count, reported as partial
        return;
      }
      if (accept(record)) out.push(record);
    };
    while (pos > 0 && st.size - pos < MAX_FILE_BYTES && out.length < n) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const chunk = Buffer.alloc(len);
      if (!(await readExactly(fh, chunk, pos))) return { status: "unreadable" }; // truncated meanwhile
      let end = len;
      let nl = end > 0 ? chunk.lastIndexOf(10, end - 1) : -1;
      while (nl >= 0 && out.length < n && skipped <= MAX_SKIPPED_LINES) {
        if (++scanned > MAX_SCANNED_LINES) break;
        if (nl + 1 < end || carry.length > 0) take([chunk.subarray(nl + 1, end), ...carry.slice().reverse()]);
        carry = [];
        end = nl;
        nl = end > 0 ? chunk.lastIndexOf(10, end - 1) : -1;
      }
      if (scanned > MAX_SCANNED_LINES || skipped > MAX_SKIPPED_LINES) {
        stoppedEarly = true;
        break;
      }
      if (out.length < n) carry.push(chunk.subarray(0, end));
    }
    if (!stoppedEarly && pos === 0 && out.length < n && carry.length > 0) take(carry.slice().reverse()); // the file's first line
    const capped = stoppedEarly || (pos > 0 && out.length < n); // stopped before finding n records
    return { status: skipped > 0 || capped ? "partial" : "ok", lines: out.reverse() };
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

/**
 * At most this many host_snapshot calls are read, built and still being sent at once; the rest get
 * a retryable busy error. The caller releases its slot when the HTTP response has finished or closed.
 */
export const HOST_SNAPSHOT_MAX_CONCURRENT = 2;
let inFlight = 0;

export const HOST_SNAPSHOT_BUSY: HostSnapshotResult = {
  text: "host_snapshot is busy; retry in a few seconds.", isError: true,
  meta: { m5_code: "host_snapshot_busy", retryable: true },
  trace: { traceOutcome: "busy", traceErrorClass: "host_snapshot_busy" },
};

/** Take a slot; returns an idempotent release function, or null when all slots are taken. */
export function acquireHostSnapshotSlot(): (() => void) | null {
  if (inFlight >= HOST_SNAPSHOT_MAX_CONCURRENT) return null;
  inFlight++;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      inFlight--;
    }
  };
}

/**
 * A client that stops reading must not hold a host_snapshot slot: the response is destroyed after
 * 30 s without progress, and in any case 60 s after the send began (a trickle reader cannot keep
 * resetting an idle timer).
 */
export const HOST_SNAPSHOT_SEND_IDLE_MS = 30_000;
export const HOST_SNAPSHOT_SEND_DEADLINE_MS = 60_000;

/**
 * Give a slot back once the response has finished or closed, or at the send deadline, which also
 * destroys the response. Call it after the read has settled and before the response is written.
 */
export function releaseSlotWhenSent(res: ServerResponse, release: () => void, deadlineMs = HOST_SNAPSHOT_SEND_DEADLINE_MS): void {
  if (res.closed || res.destroyed) { release(); return; }
  const deadline = setTimeout(() => { res.destroy(); done(); }, deadlineMs);
  deadline.unref();
  const done = (): void => { clearTimeout(deadline); release(); };
  res.once("finish", done);
  res.once("close", done);
  res.setTimeout(HOST_SNAPSHOT_SEND_IDLE_MS, () => res.destroy());
}

/** Self-contained call (tests, CLI): takes and releases a slot around the read. */
export async function runHostSnapshot(
  args: Record<string, unknown>,
  options: { dir?: string; nowMs?: number } = {},
): Promise<HostSnapshotResult> {
  const release = acquireHostSnapshotSlot();
  if (release === null) return HOST_SNAPSHOT_BUSY;
  try {
    return await readHostSnapshot(args, options);
  } finally {
    release();
  }
}

export interface ObserverSnapshot {
  dir: string;
  snap: Record<string, unknown>;
  ageSeconds: number;
  stale: boolean;
}

/** The observer's snapshot.json, checked for shape and age; `problem` says why there is none. */
export async function loadObserverSnapshot(
  options: { dir?: string; nowMs?: number } = {},
): Promise<ObserverSnapshot | { problem: string }> {
  const envDir = process.env["HOMESERVER_HOST_SNAPSHOT_DIR"]?.trim();
  const rawDir = options.dir ?? (envDir ? envDir : DEFAULT_DIR);
  // A trailing slash would make lstat follow a symlinked directory.
  const dir = rawDir.length > 1 ? rawDir.replace(/\/+$/, "") : rawDir;
  if (!isAbsolute(dir)) return { problem: "the observer directory is not an absolute path" };
  try {
    const dst = await lstat(dir);
    if (!dst.isDirectory()) return { problem: "the observer directory is not a directory" };
  } catch {
    return { problem: "the observer directory does not exist" };
  }
  const nowMs = options.nowMs ?? Date.now();

  const raw = await readWhole(join(dir, "snapshot.json"));
  if (raw.status !== "ok") return { problem: raw.status === "absent" ? "no snapshot exists" : "the snapshot is not readable" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.text);
  } catch {
    return { problem: "the snapshot is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { problem: "the snapshot is not an object" };
  const snap = parsed as Record<string, unknown>;
  if (snap["schema"] !== SCHEMA || typeof snap["generated_epoch"] !== "number") {
    return { problem: "the snapshot has an unknown schema" };
  }
  const ageSeconds = Math.max(0, Math.round(nowMs / 1000 - (snap["generated_epoch"] as number)));
  return { dir, snap, ageSeconds, stale: ageSeconds > HOST_SNAPSHOT_STALE_SECONDS };
}

/** Accepts only transitions that are not newer than the snapshot they are shown with. */
export function notNewerThan(snap: Record<string, unknown>): ((e: unknown) => boolean) | undefined {
  const generatedAt = typeof snap["generated_at"] === "string" ? snap["generated_at"] : "";
  if (generatedAt === "") return undefined;
  return (e) => {
    const t = (e as Record<string, unknown> | null)?.["time"];
    return typeof t !== "string" || t <= generatedAt;
  };
}

export async function readHostSnapshot(
  args: Record<string, unknown>,
  options: { dir?: string; nowMs?: number } = {},
): Promise<HostSnapshotResult> {
  const problem = hostSnapshotArgumentProblem(args);
  if (problem !== null) return problem;
  const view = (args["view"] ?? "summary") as View;
  const linesArg = (args["lines"] ?? 60) as number;
  const nowMs = options.nowMs ?? Date.now();
  const loaded = await loadObserverSnapshot({ ...options, nowMs });
  if ("problem" in loaded) return unavailable(loaded.problem);
  const { dir, snap, ageSeconds, stale } = loaded;
  const header = { generated_at: snap["generated_at"], age_seconds: ageSeconds, stale };
  const warnings: string[] = stale ? [`snapshot is ${ageSeconds}s old; the observer timer may be stopped`] : [];
  const staleNote = stale ? ` WARNING: snapshot is ${ageSeconds}s old; the observer timer may be stopped.` : "";

  if (view === "full") {
    const structuredContent = { ...header, warnings, snapshot: snap };
    return { text: JSON.stringify(structuredContent), isError: false, structuredContent };
  }
  if (view === "summary") {
    // The text report of the same run, from the same file: freshness and content always match.
    const text = snap["summary_text"];
    if (typeof text !== "string") return unavailable("the snapshot has no text report");
    return {
      text: `age ${ageSeconds}s.${staleNote}\n${text}`,
      isError: false,
      structuredContent: { ...header, warnings, alerts: snap["alerts"] ?? [] },
    };
  }
  const file = view === "alerts" ? "alerts.jsonl" : "history.jsonl";
  // A transition logged by a newer run than this snapshot would contradict `current`: it is left
  // out inside the scan, so it never takes one of the `lines` places.
  const notNewer = notNewerThan(snap);
  if (hostSnapshotTestHooks.afterSnapshotRead !== undefined) await hostSnapshotTestHooks.afterSnapshotRead();
  const recent = await readLastLines(join(dir, file), linesArg, view === "alerts" ? notNewer : undefined);
  // "absent" alerts log = no transition yet; an absent history or any unreadable log is reported, not hidden.
  const log = recent.status === "ok" || recent.status === "partial"
    ? { log_status: recent.status, entries: recent.lines } : { log_status: recent.status, entries: [] };
  // History is appended after the snapshot is written: if appending stopped, the snapshot stays
  // fresh while the newest sample ages. Report that age and flag it.
  let historyAge: number | null = null;
  if (view === "history" && log.entries.length > 0) {
    const rawT = (log.entries[log.entries.length - 1] as Record<string, unknown> | null)?.["t"];
    const t = typeof rawT === "string" ? Date.parse(rawT) : NaN;
    historyAge = Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : null;
  }
  const historyStale = view === "history" && (log.log_status === "ok" || log.log_status === "partial")
    && (historyAge === null || historyAge > ageSeconds + HISTORY_LAG_SECONDS);
  // Every applicable warning is listed (in the JSON itself, so the text stays parseable).
  if (log.log_status === "unreadable" || (view === "history" && log.log_status === "absent")) {
    warnings.push(`${file} is ${log.log_status}; this is missing evidence, not a clean record`);
  }
  if (log.log_status === "partial") warnings.push(`${file} had skipped or unreachable records; the list may have gaps`);
  if (historyStale) warnings.push(`history stopped updating (newest sample ${historyAge ?? "?"}s old)`);
  const transitions = log.entries;
  const structuredContent = view === "alerts"
    ? { ...header, warnings, current: snap["alerts"] ?? [], log_status: log.log_status, transitions }
    : { ...header, warnings, log_status: log.log_status, newest_sample_age_seconds: historyAge, history_stale: historyStale, history: log.entries };
  return { text: JSON.stringify(structuredContent), isError: false, structuredContent };
}
