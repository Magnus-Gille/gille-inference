/**
 * Whole-host memory admission for llama-swap model starts (issue #350).
 *
 * On this unified-memory host, GPU memory is not charged to the model service cgroup, so a request
 * for a non-resident large model can make llama-swap start it and exhaust the whole host. This
 * module decides, BEFORE the gateway forwards such a request, whether the host can afford the
 * start, and (in enforce mode only) lets the caller refuse with a named cause.
 *
 * Ships OFF by default. `shadow` observes and logs but never rejects: per-model budgets are
 * operator-declared and not yet calibrated against measurements.
 *
 * Content-blind: the log record carries the requested model id, the decision, and numbers only —
 * never prompt/response content, keys, or principal identity.
 *
 * This file deliberately has no runtime imports from config/model-admin (config imports the
 * parsers from here); residency and memory readers are injected.
 */

import { readFile as fsReadFile } from "node:fs/promises";
import type { RunningSnapshotEntry } from "./model-admin-contract.js";
import { meminfoBytes } from "./strix-host-profile.js";
import { recordHostMemoryAdmission } from "./metrics.js";

export type HostMemoryAdmissionMode = "off" | "shadow" | "enforce";

export interface HostMemoryAdmissionConfig {
  mode: HostMemoryAdmissionMode;
  /** Operator-declared peak host-memory cost of STARTING a model (bytes). Not calibrated. */
  modelBudgetBytes: ReadonlyMap<string, number>;
  /**
   * Operator-declared conservative LOWER bound on the host memory released when that model is
   * evicted (bytes). A peak start budget is not such a bound, so a model without an entry here
   * gives no eviction credit.
   */
  modelReclaimBytes: ReadonlyMap<string, number>;
  reserveBytes: number;
  retryAfterSeconds: number;
  /** GTT allowance not attributed to resident models before an out-of-band tenant is flagged (INFER-355). */
  gpuUnattributedBaselineBytes?: number;
  /** Declared GTT lower bound per settled resident model, diagnostics only (INFER-355). */
  gpuModelGttMinBytes?: ReadonlyMap<string, number>;
}

export type HostMemoryOutcome = "not_needed" | "allow" | "refuse";
export type HostMemoryReason =
  | "already_resident"
  | "start_in_progress"
  | "budget_unknown"
  | "host_memory_unknown"
  | "insufficient_memory"
  | "fits";

export interface HostMemorySnapshot {
  memTotalBytes: number;
  memAvailableBytes: number;
  /** `CmaFree:` from /proc/meminfo; null when the line is absent (treated as 0). */
  cmaFreeBytes: number | null;
  gttUsedBytes: number | null;
  gttTotalBytes: number | null;
}

export interface HostMemoryDecision {
  outcome: HostMemoryOutcome;
  reason: HostMemoryReason;
  budgetBytes: number | null;
  reserveBytes: number;
  requiredBytes: number | null;
  /** Raw MemAvailable (includes free CMA pages that ordinary allocations cannot use). */
  memAvailableBytes: number | null;
  cmaFreeBytes: number | null;
  /** max(0, MemAvailable - CmaFree): the figure the decision actually uses. */
  usableAvailableBytes: number | null;
  evictionCreditBytes: number | null;
  /**
   * Budget held by OTHER model starts that have not reached `ready` yet: models the snapshot shows
   * `starting`, plus starts this gateway admitted that the snapshot does not show ready (INFER-352).
   * Their memory is not yet fully allocated, so it must not count as available.
   */
  inFlightDebitBytes: number | null;
  projectedAvailableBytes: number | null;
  gttUsedBytes: number | null;
  gttTotalBytes: number | null;
  residencyKnown: boolean;
}

const GIB = 1024 ** 3;

export function parseHostMemoryMode(raw: string | undefined): HostMemoryAdmissionMode {
  return raw === "shadow" || raw === "enforce" ? raw : "off";
}

/** GiB text to a byte count; null unless the CONVERTED value is a positive safe integer. */
function parseGibAsBytes(text: string): number | null {
  if (text === "") return null;
  const bytes = Math.round(Number(text) * GIB);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

/**
 * Parse `modelId=peakGiB[:reclaimGiB],...`. `peakGiB` is the host memory a start may need;
 * the optional `reclaimGiB` is a conservative lower bound on what evicting the model releases and
 * must not exceed the peak. Invalid entries are dropped whole (never guessed) and their names
 * returned so startup can report them once; the value is never returned. A model id that appears
 * more than once is ambiguous, so every entry for it is dropped.
 */
export function parseHostMemoryBudgets(
  raw: string | undefined,
): { budgets: Map<string, number>; reclaim: Map<string, number>; invalid: string[] } {
  const budgets = new Map<string, number>();
  const reclaim = new Map<string, number>();
  const invalid: string[] = [];
  const seen = new Set<string>();
  if (raw === undefined || raw.trim() === "") return { budgets, reclaim, invalid };
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    const eq = trimmed.lastIndexOf("=");
    const name = eq > 0 ? trimmed.slice(0, eq).trim() : eq === 0 ? "" : trimmed;
    const valueText = eq > 0 ? trimmed.slice(eq + 1).trim() : "";
    // Duplicates are detected by name BEFORE the value is validated, so a malformed entry also
    // makes its id ambiguous, whichever order the entries come in.
    if (name !== "") {
      if (seen.has(name)) {
        if (budgets.delete(name)) invalid.push(name);
        reclaim.delete(name);
        invalid.push(name);
        continue;
      }
      seen.add(name);
    }
    const colon = valueText.indexOf(":");
    const peakBytes = parseGibAsBytes(colon < 0 ? valueText : valueText.slice(0, colon).trim());
    const reclaimBytes = colon < 0 ? null : parseGibAsBytes(valueText.slice(colon + 1).trim());
    const reclaimValid = colon < 0 || (reclaimBytes !== null && peakBytes !== null && reclaimBytes <= peakBytes);
    if (eq <= 0 || name === "" || peakBytes === null || !reclaimValid) {
      invalid.push(name === "" ? "(empty)" : name);
      continue;
    }
    budgets.set(name, peakBytes);
    if (reclaimBytes !== null) reclaim.set(name, reclaimBytes);
  }
  return { budgets, reclaim, invalid };
}

/** "ready" or "starting" when the model needs no new start; null otherwise. */
function residentStartState(
  running: Array<{ model: string; state: string }> | null,
  model: string,
): "ready" | "starting" | null {
  let found: "ready" | "starting" | null = null;
  for (const r of running ?? []) {
    if (r.model !== model) continue;
    if (r.state === "ready") return "ready";
    if (r.state === "starting") found = "starting";
  }
  return found;
}

function usableAvailable(memory: HostMemorySnapshot): number {
  return Math.max(0, memory.memAvailableBytes - (memory.cmaFreeBytes ?? 0));
}

export function decideHostMemoryAdmission(input: {
  requestedModel: string;
  running: Array<{ model: string; state: string }> | null;
  memory: HostMemorySnapshot | null;
  config: Pick<HostMemoryAdmissionConfig, "modelBudgetBytes" | "modelReclaimBytes" | "reserveBytes">;
  /**
   * Budgets reserved by starts this gateway admitted that this snapshot cannot account for: not
   * observed ready by a snapshot taken after the reservation was made.
   */
  pendingStarts?: ReadonlyMap<string, number>;
}): HostMemoryDecision {
  const { requestedModel, running, memory, config } = input;
  const pendingStarts = input.pendingStarts ?? new Map<string, number>();
  const budget = config.modelBudgetBytes.get(requestedModel) ?? null;
  const base = {
    budgetBytes: budget,
    reserveBytes: config.reserveBytes,
    requiredBytes: null,
    memAvailableBytes: memory?.memAvailableBytes ?? null,
    cmaFreeBytes: memory?.cmaFreeBytes ?? null,
    usableAvailableBytes: memory === null ? null : usableAvailable(memory),
    evictionCreditBytes: null,
    inFlightDebitBytes: null,
    projectedAvailableBytes: null,
    gttUsedBytes: memory?.gttUsedBytes ?? null,
    gttTotalBytes: memory?.gttTotalBytes ?? null,
    residencyKnown: running !== null,
  };

  // Only a ready model, or one whose start is already under way, needs no new start. Any other
  // state (stopping, stopped, unknown) proves neither, so it is checked like an absent model.
  const selfState = residentStartState(running, requestedModel);
  if (selfState !== null) {
    return {
      ...base,
      outcome: "not_needed",
      reason: selfState === "ready" ? "already_resident" : "start_in_progress",
    };
  }
  if (budget === null) return { ...base, outcome: "refuse", reason: "budget_unknown" };
  if (memory === null) return { ...base, outcome: "refuse", reason: "host_memory_unknown" };

  let credit = 0;
  for (const r of running ?? []) {
    // A model with a live reservation is being (re)started after this snapshot was taken, so its
    // `ready` row is stale: it has no memory to give back (Codex round 2, P1).
    if (r.model !== requestedModel && r.state === "ready" && !pendingStarts.has(r.model)) {
      credit += config.modelReclaimBytes.get(r.model) ?? 0;
    }
  }
  const usable = usableAvailable(memory);
  // Eviction cannot release more than is in use. Free CMA pages are not in use, so the cap is taken
  // on raw MemAvailable; subtracting CMA here would hand that unusable memory back as credit.
  credit = Math.min(credit, Math.max(0, memory.memTotalBytes - memory.memAvailableBytes));
  // Concurrent starts (INFER-352): debit the full budget of every other start that has not reached
  // ready. Part of it may already be allocated (and so already missing from `usable`); counting it
  // twice is the conservative direction. A start without a declared budget cannot be debited and
  // is a documented gap: in enforce mode the gateway itself never starts such a model.
  const inFlight = new Map<string, number>();
  for (const r of running ?? []) {
    if (r.model !== requestedModel && r.state === "starting") {
      inFlight.set(r.model, config.modelBudgetBytes.get(r.model) ?? 0);
    }
  }
  // `pendingStarts` holds only reservations this snapshot cannot account for (see
  // livePendingStarts), so each is debited even when the stale snapshot still shows it ready.
  for (const [model, bytes] of pendingStarts) {
    if (model === requestedModel) continue;
    inFlight.set(model, Math.max(inFlight.get(model) ?? 0, bytes));
  }
  let debit = 0;
  for (const bytes of inFlight.values()) debit += bytes;
  const projected = usable + credit - debit;
  const required = budget + config.reserveBytes;
  return {
    ...base,
    requiredBytes: required,
    evictionCreditBytes: credit,
    inFlightDebitBytes: debit,
    projectedAvailableBytes: projected,
    outcome: projected >= required ? "allow" : "refuse",
    reason: projected >= required ? "fits" : "insufficient_memory",
  };
}

// ─── Host reader ─────────────────────────────────────────────────────────────────────

export type ReadTextFile = (path: string) => Promise<string>;

export type HostMemoryReadResult =
  | { ok: true; memory: HostMemorySnapshot }
  | { ok: false; error: string };

const MAX_DRM_CARDS = 16;

function parseByteInteger(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/** Parse the host-wide cumulative /proc/vmstat oom_kill counter. */
export function parseOomKillCount(text: string): number | null {
  const rows = text.split(/\r?\n/).filter((line) => /^oom_kill(?:[ \t]|$)/.test(line));
  if (rows.length !== 1) return null;
  const match = /^oom_kill[ \t]+([0-9]+)[ \t]*$/.exec(rows[0]!);
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Read the cumulative OOM-kill counter; null means missing or malformed evidence. */
export async function readOomKillCount(
  readFile: ReadTextFile = (p) => fsReadFile(p, "utf8"),
): Promise<number | null> {
  try {
    return parseOomKillCount(await readFile("/proc/vmstat"));
  } catch {
    return null;
  }
}

/**
 * Read whole-host memory from /proc/meminfo plus (best effort) the first readable
 * /sys/class/drm/card<N>/device/mem_info_gtt_{used,total} pair. Missing GTT files yield null GTT
 * fields; unreadable or unparseable meminfo is an explicit failure carrying the cause.
 */
export async function readHostMemory(
  readFile: ReadTextFile = (p) => fsReadFile(p, "utf8"),
): Promise<HostMemoryReadResult> {
  let meminfo: string;
  try {
    meminfo = await readFile("/proc/meminfo");
  } catch (err) {
    return { ok: false, error: `cannot read /proc/meminfo: ${errorText(err)}` };
  }
  const memTotalBytes = meminfoBytes(meminfo, "MemTotal");
  const memAvailableBytes = meminfoBytes(meminfo, "MemAvailable");
  if (memTotalBytes === null || memAvailableBytes === null) {
    return { ok: false, error: "cannot parse MemTotal/MemAvailable from /proc/meminfo" };
  }
  const cmaFreeBytes = meminfoBytes(meminfo, "CmaFree");
  let gttUsedBytes: number | null = null;
  let gttTotalBytes: number | null = null;
  for (let card = 0; card < MAX_DRM_CARDS; card++) {
    const dir = `/sys/class/drm/card${card}/device`;
    try {
      const used = parseByteInteger(await readFile(`${dir}/mem_info_gtt_used`));
      const total = parseByteInteger(await readFile(`${dir}/mem_info_gtt_total`));
      if (used !== null && total !== null) {
        gttUsedBytes = used;
        gttTotalBytes = total;
        break;
      }
    } catch {
      // Absent card or GTT file: GTT is calibration evidence only, so keep scanning.
    }
  }
  return { ok: true, memory: { memTotalBytes, memAvailableBytes, cmaFreeBytes, gttUsedBytes, gttTotalBytes } };
}

// ─── Orchestration ───────────────────────────────────────────────────────────────────

export interface HostMemoryAdmissionDeps {
  /**
   * Residency observation (llama-swap GET /running). Throws when unavailable. The signal aborts
   * when the observation deadline expires, so the underlying request is cancelled, not abandoned.
   */
  getRunning: (signal: AbortSignal) => Promise<RunningSnapshotEntry[]>;
  /** Defaults to readHostMemory() against the real host files. */
  readMemory?: () => Promise<HostMemoryReadResult>;
  /** Defaults to the cumulative host-wide oom_kill counter in /proc/vmstat. */
  readOomKillCount?: () => Promise<number | null>;
  /** Structured-log sink. Defaults to one JSON line on stdout. */
  log?: (record: Record<string, unknown>) => void;
  /** Total deadline shared by both observations (residency, then host memory). Defaults to 750 ms. */
  observationTimeoutMs?: number;
  /** Clock for start reservations. Defaults to Date.now. */
  now?: () => number;
}

/**
 * The check runs while the request holds an admission slot, and guests are rejected as soon as the
 * slots are full. Both observations are local (loopback HTTP, procfs) and normally take about a
 * millisecond, so the shared deadline is short: it only matters when the model backend is
 * unresponsive, when inference would fail regardless.
 */
const DEFAULT_OBSERVATION_TIMEOUT_MS = 750;

/** Never throws, including for values that cannot be converted to a string. */
function errorText(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    return "unprintable error value";
  }
}

/**
 * Bound an observation and cancel it on expiry; the caller then treats the observation as
 * unavailable. A late settlement of the cancelled work is consumed here, never left unhandled.
 */
function withDeadline<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      reject(new Error(`${what} timed out after ${ms}ms`));
      controller.abort();
    }, ms);
    timer.unref?.();
    let work: Promise<T>;
    try {
      work = run(controller.signal);
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err); },
    );
  });
}

export type HostMemoryRejection =
  | { code: "insufficient_memory"; message: string; retryAfterSeconds: number; reason: HostMemoryReason }
  | { code: "memory_admission_unavailable"; message: string; retryAfterSeconds: null; reason: HostMemoryReason };

function safeModelLabel(model: string): string {
  // eslint-disable-next-line no-control-regex
  return model.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 128);
}

/**
 * Telemetry is best effort: a failing log sink or metric must never fail or reject a request,
 * least of all in shadow mode.
 */
function bestEffort(action: () => void): void {
  try {
    action();
  } catch {
    // Deliberately dropped: there is no safer channel to report a failing log sink on.
  }
}

function defaultLog(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/**
 * Check whole-host memory before forwarding a request that may make llama-swap start `model`.
 * Returns a rejection only in `enforce` mode with a `refuse` decision; otherwise null. In `off`
 * mode this returns immediately and performs no I/O. It never throws.
 *
 * `model` is the raw requested id: it is used for lookup and echoed only to the caller who sent it.
 * `logLabel` is the caller's already-canonicalised label (validated against trusted model
 * configuration, else "unknown"); only that label reaches the shared log, because a raw model
 * string is caller-controlled text.
 */
/**
 * Starts this gateway admitted that have not been observed `ready` yet (INFER-352, ADR-008). With
 * more than one GPU slot, two requests for different non-resident models could otherwise both be
 * admitted against the same snapshot. Process-local by design: the gateway is the only component
 * that starts models through llama-swap, and a restart drops reservations together with the
 * requests that made them.
 *
 * A reservation ends when (a) a residency snapshot taken AFTER it was made shows the model ready,
 * (b) its holder signal aborts (the request that would start the model was cancelled or has
 * settled), or (c) the TTL passes. Ordering uses a sequence number, not wall-clock time, so an
 * older snapshot can never retire a newer reservation. There is deliberately no "absent for a
 * while" rule: a request can wait in llama-swap's queue without a `starting` row for as long as
 * the upstream timeout allows, and absence alone does not prove the start will not happen.
 */
const START_RESERVATION_TTL_MS = 11 * 60 * 1000; // > the 600 s default upstream timeout
interface StartReservation {
  bytes: number;
  seq: number;
  expiresAtMs: number;
  holder: AbortSignal | undefined;
}
const pendingStartReservations = new Map<string, StartReservation>();
let reservationSeq = 0;

/** Test hook: forget every reservation. */
export function resetHostMemoryStartReservations(): void {
  pendingStartReservations.clear();
}

/** Sequence number for a residency observation that is about to be taken. */
function nextObservationSeq(): number {
  reservationSeq += 1;
  return reservationSeq;
}

/**
 * Retire reservations this snapshot can account for, and return the rest. `observedSeq` is the
 * sequence number taken immediately before the snapshot was requested.
 */
function livePendingStarts(
  running: Array<{ model: string; state: string }> | null,
  observedSeq: number,
  nowMs: number,
): Map<string, number> {
  for (const [model, reservation] of pendingStartReservations) {
    const observedReadyAfter =
      running !== null && observedSeq > reservation.seq && residentStartState(running, model) === "ready";
    if (reservation.expiresAtMs <= nowMs || reservation.holder?.aborted === true || observedReadyAfter) {
      pendingStartReservations.delete(model);
    }
  }
  return new Map([...pendingStartReservations].map(([model, reservation]) => [model, reservation.bytes]));
}

function reserveStart(model: string, bytes: number, nowMs: number, holder: AbortSignal | undefined): void {
  // A start whose request is already cancelled will never be dispatched.
  if (holder?.aborted === true) return;
  reservationSeq += 1;
  const reservation: StartReservation = { bytes, seq: reservationSeq, expiresAtMs: nowMs + START_RESERVATION_TTL_MS, holder };
  pendingStartReservations.set(model, reservation);
  holder?.addEventListener(
    "abort",
    () => {
      if (pendingStartReservations.get(model) === reservation) pendingStartReservations.delete(model);
    },
    { once: true },
  );
}

/** Optional per-call context for admitHostMemory. */
export interface HostMemoryAdmissionCallOptions {
  /**
   * Aborts when the request that would start the model is cancelled before dispatch or has
   * settled. Its reservation is released at that point instead of waiting for the TTL.
   */
  holder?: AbortSignal;
}

export async function admitHostMemory(
  config: HostMemoryAdmissionConfig,
  model: string,
  deps: HostMemoryAdmissionDeps,
  logLabel: string | null = null,
  callOptions: HostMemoryAdmissionCallOptions = {},
): Promise<HostMemoryRejection | null> {
  if (config.mode === "off") return null;
  const deadlineAt = Date.now() + (deps.observationTimeoutMs ?? DEFAULT_OBSERVATION_TIMEOUT_MS);
  const remainingMs = (): number => Math.max(1, deadlineAt - Date.now());

  let running: RunningSnapshotEntry[] | null = null;
  let residencyError: string | undefined;
  const observedSeq = nextObservationSeq();
  try {
    running = await withDeadline((signal) => deps.getRunning(signal), remainingMs(), "residency observation");
  } catch (err) {
    // Unknown residency means no eviction credit (fail-conservative), never silently "empty".
    residencyError = errorText(err);
  }

  // A resident (or already starting) model needs no start. Count it, but skip the host reads and
  // the log line so steady-state traffic adds no per-request log volume.
  if (residentStartState(running, model) !== null) {
    // Still reconcile: a ready observation must retire settled reservations here too, or a later
    // unload would leave a phantom debit behind (Codex round 2, P2).
    livePendingStarts(running, observedSeq, (deps.now ?? Date.now)());
    const notNeeded = decideHostMemoryAdmission({ requestedModel: model, running, memory: null, config });
    bestEffort(() => recordHostMemoryAdmission(config.mode, notNeeded.outcome, notNeeded.reason));
    return null;
  }

  let memory: HostMemorySnapshot | null = null;
  let memoryError: string | undefined;
  try {
    const read = await withDeadline(() => (deps.readMemory ?? readHostMemory)(), remainingMs(), "host memory read");
    if (read.ok) memory = read.memory;
    else memoryError = read.error;
  } catch (err) {
    memoryError = errorText(err);
  }

  const nowMs = (deps.now ?? Date.now)();
  const pendingStarts = livePendingStarts(running, observedSeq, nowMs);
  const decision = decideHostMemoryAdmission({ requestedModel: model, running, memory, config, pendingStarts });
  const enforced = config.mode === "enforce";
  // Reserve the budget of every start that will actually proceed: an allow in either mode, and in
  // shadow also a refusal (shadow never stops the start, and its later decisions must see it).
  const startProceeds = decision.outcome === "allow" || (!enforced && decision.outcome === "refuse");
  if (startProceeds && decision.budgetBytes !== null) {
    reserveStart(model, decision.budgetBytes, nowMs, callOptions.holder);
  }
  bestEffort(() =>
    (deps.log ?? defaultLog)({
      event: "host_memory_admission",
      ts: new Date().toISOString(),
      mode: config.mode,
      model: logLabel === null ? "unknown" : safeModelLabel(logLabel),
      ...decision,
      ...(residencyError !== undefined ? { residencyError } : {}),
      ...(memoryError !== undefined ? { memoryError } : {}),
      enforced,
    }),
  );
  bestEffort(() => recordHostMemoryAdmission(config.mode, decision.outcome, decision.reason));

  if (!enforced || decision.outcome !== "refuse") return null;
  const label = safeModelLabel(model);
  if (decision.reason === "insufficient_memory") {
    return {
      code: "insufficient_memory",
      message: `There is not enough host memory to start the model '${label}' right now. Retry after ${config.retryAfterSeconds}s.`,
      retryAfterSeconds: config.retryAfterSeconds,
      reason: decision.reason,
    };
  }
  return {
    code: "memory_admission_unavailable",
    message: `Memory admission cannot approve starting the model '${label}' (${decision.reason}). Retrying will not help until the operator fixes it.`,
    retryAfterSeconds: null,
    reason: decision.reason,
  };
}

/** A pre-inference refusal is a resource decision, never evidence of model quality. */
export class HostMemoryAdmissionError extends Error {
  constructor(readonly rejection: HostMemoryRejection) {
    super(rejection.message);
    this.name = "HostMemoryAdmissionError";
  }
}

/** Called immediately before any operation that could start the selected local model. */
export type ModelStartAdmission = (
  model: string,
  options?: { forceStart?: boolean; signal?: AbortSignal },
) => Promise<void>;

/**
 * Adapt the existing content-blind decision to internal model-start callers. The caller supplies
 * trusted label canonicalization separately from the raw model used for exact budget lookup.
 * Direct operator tools may omit this boundary; gateway callers must wire it explicitly.
 */
export function createModelStartAdmission(
  config: HostMemoryAdmissionConfig,
  deps: HostMemoryAdmissionDeps,
  logLabel: (model: string) => string | null = () => null,
): ModelStartAdmission {
  return async (model, options) => {
    if (config.mode === "off") return;
    // A context-changing reload cannot use the requested model's resident shortcut or count its
    // own memory as eviction credit. Observe the other residents normally.
    const observationDeps = options?.forceStart ? {
      ...deps,
      getRunning: async (signal: AbortSignal) =>
        (await deps.getRunning(signal)).filter((entry) => entry.model !== model),
    } : deps;
    let label: string | null = null;
    try { label = logLabel(model); } catch {
      console.warn("[host_memory_admission] trusted model label unavailable");
    }
    const rejection = await admitHostMemory(
      config,
      model,
      observationDeps,
      label,
      options?.signal === undefined ? {} : { holder: options.signal },
    );
    if (rejection !== null) throw new HostMemoryAdmissionError(rejection);
  };
}
