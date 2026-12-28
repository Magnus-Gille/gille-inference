/**
 * Run state for the operator tool (INFER-577).
 *
 * State lives in ~/m5-op/runs/<run-id>/ (0700/0600) and survives reboots; /run/m5-op does not.
 * State is a record of intents and observations, not the source of truth: every command derives
 * the real situation from systemd, the key inventory and the key file before acting. An intent is
 * written before each action, so a crash between intent and action is visible on the next run.
 */
import { join } from "node:path";

import type { OpHost } from "./host.js";

export type RunPhase = "created" | "started" | "finished" | "aborted";

export interface RunState {
  version: 1;
  procedure: string;
  runId: string;
  createdAt: string;
  /** Checkout SHA the run was prepared on; a different SHA may not resume it. */
  sha: string;
  phase: RunPhase;
  /** Generation counter for key aliases (op-<run-id>-k<n>); a revoked alias is never reused. */
  keyGeneration: number;
  keyAlias: string | null;
  keyExpiresAt: string | null;
  /** Set when the start intent was recorded; a run whose unit was ever started never starts again. */
  startIntentAt: string | null;
  startedAt: string | null;
  /** Procedure-specific, non-secret values (e.g. window end). */
  data: Record<string, string | number | boolean | null>;
  intents: Array<{ at: string; action: string }>;
}

export function opRoot(host: OpHost): string {
  return join(host.home, "m5-op");
}

export function runDir(host: OpHost, runId: string): string {
  return join(opRoot(host), "runs", runId);
}

/** Run id: `<procedure>-<utc stamp>`, lowercase, safe as unit name, path and alias part. */
export function newRunId(procedure: string, nowMs: number): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "z").toLowerCase();
  return `${procedure}-${stamp}`;
}

/**
 * A run id no earlier run of this host has used, so a revoked key alias (op-<run-id>-k<n>) and a
 * run's state are never reused, even for two runs started in the same second.
 */
export function uniqueRunId(host: OpHost, procedure: string, nowMs: number): string {
  const base = newRunId(procedure, nowMs);
  const taken = new Set(host.list(join(opRoot(host), "runs")));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
}

export function saveState(host: OpHost, state: RunState): void {
  const dir = runDir(host, state.runId);
  host.ensurePrivateDir(dir);
  host.writePrivate(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

export function loadState(host: OpHost, runId: string): RunState | null {
  const text = host.readText(join(runDir(host, runId), "state.json"));
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as RunState;
    return parsed.version === 1 && parsed.runId === runId ? parsed : null;
  } catch {
    return null;
  }
}

/** True for `<procedure>-<stamp>` only: `roster` must not adopt a `roster-rec`, `roster-rm` or `roster-res` run. */
export function isRunOf(procedure: string, runId: string): boolean {
  return runId.startsWith(`${procedure}-`) && /^\d/.test(runId.slice(procedure.length + 1));
}

/** Every run of a procedure, oldest first. */
export function listRuns(host: OpHost, procedure: string): RunState[] {
  return host
    .list(join(opRoot(host), "runs"))
    .filter((id) => isRunOf(procedure, id))
    .map((id) => loadState(host, id))
    .filter((s): s is RunState => s !== null);
}

/** The newest run that is neither finished nor aborted. */
export function openRun(host: OpHost, procedure: string): RunState | null {
  const open = listRuns(host, procedure).filter((s) => s.phase === "created" || s.phase === "started");
  return open.length === 0 ? null : open[open.length - 1]!;
}

export function recordIntent(host: OpHost, state: RunState, action: string): void {
  state.intents.push({ at: new Date(host.now()).toISOString(), action });
  saveState(host, state);
}

export function lockPath(host: OpHost): string {
  return join(opRoot(host), "lock");
}
