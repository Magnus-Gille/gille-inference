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
import {
  defaultJobMemoryReaders, jobMemoryState, memoryBusyRetryAfter, quickJobMemoryState,
  type JobMemoryReaders, type JobMemoryState,
} from "./job-memory.js";
import type { StartLeaseFile } from "./start-lease-file.js";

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
  /**
   * `HOMESERVER_RESIDENT_SETS` (INFER-746): models llama-swap keeps loaded together. A resident that stays
   * loaded beside the requested model is not evicted, so it gives no eviction credit.
   */
  residentSets?: ReadonlyArray<readonly string[]>;
  reserveBytes: number;
  retryAfterSeconds: number;
  /** GTT allowance not attributed to resident models before an out-of-band tenant is flagged (INFER-355). */
  gpuUnattributedBaselineBytes?: number;
  /** Declared GTT lower bound per settled resident model, diagnostics only (INFER-355). */
  gpuModelGttMinBytes?: ReadonlyMap<string, number>;
  /**
   * PCI address of the GPU that serves the models (`HOMESERVER_GPU_SERVING_PCI_ADDRESS`). GPU
   * attribution reads only this device; without it attribution stays `gtt_device_unbound`.
   */
  gpuServingPciAddress?: string;
  /**
   * Source of the residency generation (`HOMESERVER_HOST_MEMORY_RESIDENCY_GENERATION`, INFER-557).
   * `procfs` binds eviction credit to the upstream process identity; `off` (default) keeps the
   * same-id reload gap, which ADR-008 lists as blocking enforce.
   */
  residencyGeneration?: "off" | "procfs";
  /**
   * `HOMESERVER_HOST_MEMORY_JOB_ENFORCE=on` (INFER-604): while batch jobs hold memory in
   * m5jobs.slice, every refusal is enforced (503 `m5_memory_busy`), whatever `mode` says. Without
   * active jobs `mode` alone decides, as before.
   */
  jobEnforce?: boolean;
  /**
   * `HOMESERVER_BACKEND_START_TIMEOUT_S`: the live llama-swap `healthCheckTimeout`, which bounds how
   * long an abandoned call keeps its start lease (INFER-691). Unset: the lease keeps its deadline.
   */
  backendStartTimeoutSeconds?: number;
  /**
   * Where the INFER-604 start fence is published (fixed: the path m5-jobd reads); set to
   * /run/home-gateway/start-leases.json when `jobEnforce` is on. Unset or empty: not published.
   */
  startLeasesFile?: string;
}

/** Admission runs (observes, and may refuse) when either switch is on. */
export function hostMemoryAdmissionActive(config: Pick<HostMemoryAdmissionConfig, "mode" | "jobEnforce">): boolean {
  return config.mode !== "off" || config.jobEnforce === true;
}

export type HostMemoryOutcome = "not_needed" | "allow" | "refuse";
export type HostMemoryReason =
  | "already_resident"
  | "start_in_progress"
  | "budget_unknown"
  | "host_memory_unknown"
  | "insufficient_memory"
  | "inflight_budget_unknown"
  | "admission_busy"
  /** INFER-604: the batch-job slice or ledger could not be read, so the job reservation is unknown. */
  | "job_memory_unknown"
  /** INFER-604: the start-lease file for the job queue's start fence could not be written. */
  | "start_fence_unavailable"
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
   * Budget held by OTHER model starts the snapshot shows `starting` (INFER-352). Their memory is not
   * yet fully allocated, so it must not count as available. Starts this gateway admitted that the
   * snapshot does not show yet are not covered here; per-request start leases are a follow-up.
   */
  inFlightDebitBytes: number | null;
  /**
   * Part of `inFlightDebitBytes` held by start leases (INFER-352): starts this gateway admitted that
   * the snapshot does not show as `starting` or `ready` yet.
   */
  leaseDebitBytes: number | null;
  /**
   * Budgets of held leases not debited because their model showed `ready` (each model once). An
   * allow that would not fit with this added rests on residency continuity that `/running` cannot
   * prove (the same-id reload gap): gate C counts such allows (ADR-008).
   */
  suppressedLeaseBytes: number | null;
  projectedAvailableBytes: number | null;
  gttUsedBytes: number | null;
  gttTotalBytes: number | null;
  residencyKnown: boolean;
  /** INFER-604: memory reserved by batch jobs and not yet used by them (debited); null if unknown. */
  jobDebitBytes?: number | null;
}

const GIB = 1024 ** 3;

/** What evicting `resident` for `requested` releases: nothing when some set lets both stay loaded. */
function reclaimFor(
  config: Pick<HostMemoryAdmissionConfig, "modelReclaimBytes" | "residentSets">,
  requested: string,
  resident: string,
): number {
  if (config.residentSets?.some((set) => set.includes(requested) && set.includes(resident)) === true) return 0;
  return config.modelReclaimBytes.get(resident) ?? 0;
}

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

/** A start lease as the decision sees it: a model this gateway admitted a start of. */
export interface ActiveStartLease {
  model: string;
  /**
   * Issued after the residency snapshot this decision uses was requested (only a shadow lease
   * granted outside the mutex can be). The snapshot cannot speak for it, so a `ready` row for its
   * model does not stand in for its debit.
   */
  afterSnapshot?: boolean;
}

export function decideHostMemoryAdmission(input: {
  requestedModel: string;
  running: Array<{ model: string; state: string }> | null;
  memory: HostMemorySnapshot | null;
  config: Pick<HostMemoryAdmissionConfig, "modelBudgetBytes" | "modelReclaimBytes" | "residentSets" | "reserveBytes">;
  /** Live start leases, own model included (INFER-352). */
  leases?: readonly ActiveStartLease[];
  /**
   * Residents that may earn eviction credit: those still `ready` in a snapshot taken after the
   * memory read. Defaults to `running`. A resident evicted between the snapshot and the memory
   * read is already back in MemAvailable and must not be credited twice.
   */
  creditRunning?: Array<{ model: string; state: string }> | null;
  /**
   * Models whose `ready` rows lack a proven residency generation (INFER-557). Their held leases are
   * debited rather than suppressed: the row may stand for a reload the memory sample predates.
   */
  unprovenReady?: ReadonlySet<string>;
  /**
   * INFER-604: reserved-but-unused batch-job memory. Undefined: not considered (no job queue
   * input); null: unknown, which refuses rather than under-count.
   */
  jobUnusedBytes?: number | null;
}): HostMemoryDecision {
  const { requestedModel, running, memory, config } = input;
  const leases = input.leases ?? [];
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
    leaseDebitBytes: null,
    suppressedLeaseBytes: null,
    projectedAvailableBytes: null,
    gttUsedBytes: memory?.gttUsedBytes ?? null,
    gttTotalBytes: memory?.gttTotalBytes ?? null,
    residencyKnown: running !== null,
    ...(input.jobUnusedBytes === undefined ? {} : { jobDebitBytes: input.jobUnusedBytes }),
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
  // INFER-569: credit each resident model at most once even if /running lists duplicate ready rows.
  const credited = new Set<string>();
  for (const r of (input.creditRunning !== undefined ? input.creditRunning : running) ?? []) {
    if (r.model !== requestedModel && r.state === "ready" && !credited.has(r.model)) {
      credited.add(r.model);
      credit += reclaimFor(config, requestedModel, r.model);
    }
  }
  const usable = usableAvailable(memory);
  // Eviction cannot release more than is in use. Free CMA pages are not in use, so the cap is taken
  // on raw MemAvailable; subtracting CMA here would hand that unusable memory back as credit.
  credit = Math.min(credit, Math.max(0, memory.memTotalBytes - memory.memAvailableBytes));
  // Concurrent starts (INFER-352): debit the full budget of every other start that has not reached
  // ready. Part of it may already be allocated (and so already missing from `usable`); counting it
  // twice is the conservative direction. A start without a declared budget cannot be debited and
  // is a documented gap: in enforce mode the gateway itself never starts such a model. Starts that
  // /running does not show yet (admitted concurrently, or queued) need the follow-up start leases.
  const inFlight = new Map<string, number>();
  for (const r of running ?? []) {
    if (r.model !== requestedModel && r.state === "starting") {
      inFlight.set(r.model, config.modelBudgetBytes.get(r.model) ?? 0);
    }
  }
  // Start leases (INFER-352): admitted starts the snapshot does not show yet. A model the snapshot
  // shows `starting` is already debited above and one it shows `ready` is already allocated, so
  // neither is counted again. Each model counts once, however many leases name it.
  const visible = new Set((running ?? [])
    .filter((r) => r.state === "starting" || (r.state === "ready" && input.unprovenReady?.has(r.model) !== true))
    .map((r) => r.model));
  const leased = new Map<string, number>();
  const suppressed = new Map<string, number>();
  for (const lease of leases) {
    if (lease.model === requestedModel || inFlight.has(lease.model)) continue;
    if (visible.has(lease.model) && lease.afterSnapshot !== true) {
      suppressed.set(lease.model, config.modelBudgetBytes.get(lease.model) ?? 0);
      continue;
    }
    leased.set(lease.model, config.modelBudgetBytes.get(lease.model) ?? 0);
  }
  let leaseDebit = 0;
  for (const bytes of leased.values()) leaseDebit += bytes;
  let debit = leaseDebit;
  for (const bytes of inFlight.values()) debit += bytes;
  const projected = usable + credit - debit - (input.jobUnusedBytes ?? 0);
  const required = budget + config.reserveBytes;
  const numbers = {
    ...base,
    requiredBytes: required,
    evictionCreditBytes: credit,
    inFlightDebitBytes: debit,
    leaseDebitBytes: leaseDebit,
    suppressedLeaseBytes: [...suppressed.entries()].filter(([m]) => !leased.has(m)).reduce((sum, [, bytes]) => sum + bytes, 0),
    projectedAvailableBytes: projected,
  };
  // A concurrent start whose cost is undeclared cannot be debited, so nothing proves this start
  // fits; enforce refuses rather than under-count (ADR-008).
  const undeclared = [...inFlight.keys(), ...leased.keys()].some((model) => !config.modelBudgetBytes.has(model));
  if (undeclared) return { ...numbers, outcome: "refuse", reason: "inflight_budget_unknown" };
  if (input.jobUnusedBytes === null) return { ...numbers, outcome: "refuse", reason: "job_memory_unknown" };
  return {
    ...numbers,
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

/**
 * PCI address of the serving GPU (INFER-355), e.g. `0000:c1:00.0`. DRM `cardN` names are assigned
 * at registration and can change across reboots or driver rebinds; the PCI address is stable.
 */
export const PCI_ADDRESS = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/;

/**
 * GTT bytes in use on the GPU at one PCI address, for GPU attribution only (never the admission
 * path). Returns null when the address is invalid or the counter is unreadable.
 */
export async function readPciDeviceGttUsed(
  address: string,
  readFile: ReadTextFile = (p) => fsReadFile(p, "utf8"),
): Promise<number | null> {
  if (!PCI_ADDRESS.test(address)) return null;
  try {
    return parseByteInteger(await readFile(`/sys/bus/pci/devices/${address}/mem_info_gtt_used`));
  } catch {
    return null;
  }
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
  /** GTT used on the serving GPU, for GPU attribution only. Defaults to readPciDeviceGttUsed. */
  readServingGttUsed?: (pciAddress: string) => Promise<number | null>;
  /** Defaults to the cumulative host-wide oom_kill counter in /proc/vmstat. */
  readOomKillCount?: () => Promise<number | null>;
  /** Structured-log sink. Defaults to one JSON line on stdout. */
  log?: (record: Record<string, unknown>) => void;
  /** Total deadline shared by both observations (residency, then host memory). Defaults to 750 ms. */
  observationTimeoutMs?: number;
  /** Start-lease registry (INFER-352). Defaults to the process-wide registry. */
  leases?: StartLeaseRegistry;
  /**
   * Lease lifetime while the call is unanswered: the caller's whole upstream call deadline. A call
   * that ends without an answer cuts it to the abandoned-start bound, if one is set (INFER-691).
   * Defaults to DEFAULT_START_LEASE_TTL_MS.
   */
  leaseTtlMs?: number;
  /**
   * Residency generation (INFER-557): upstream port → kernel process identity, or null when
   * ambiguous. Throws when unavailable. When set, eviction credit and lease suppression require a
   * resident whose identity is the same before the first credit snapshot and after the revalidation
   * snapshot; otherwise neither is granted. Unset keeps the earlier behaviour (no generation check).
   */
  readGenerations?: (signal: AbortSignal) => Promise<Map<number, string | null>>;
  /** INFER-604: batch-job slice and ledger readers. Defaults to the real m5jobs.slice and ledger. */
  jobMemory?: JobMemoryReaders;
  /**
   * INFER-604 start fence: where this gateway publishes its model cold starts for m5-jobd. When
   * set, a cold-start decision publishes its own candidate before it reads any memory figure.
   */
  startLeaseFile?: StartLeaseFile;
}

// ─── Start leases (INFER-352, ADR-008) ───────────────────────────────────────────────

/** Fallback lease lifetime; gateway callers pass their configured call timeout instead. */
export const DEFAULT_START_LEASE_TTL_MS = 10 * 60_000;

/**
 * How long a lease outlives a call that ended without an answer (INFER-691). llama-swap drops an
 * abandoned request that is still queued, but finishes a swap it has begun: it stops the evicted
 * models (`/running` shows only those, as `stopping`), then starts the requested one. llama-swap
 * gives each phase at most `healthCheckTimeout`, so the bound is twice that plus the usual grace.
 * Both phases count: m5-jobd reads only the published
 * leases, not `/running`, so the lease is all it sees of a model that is still loading. Undefined
 * when the operator has not declared the timeout: the lease then keeps its call deadline.
 */
export function abandonedStartLeaseMs(backendStartTimeoutSeconds: number | undefined): number | undefined {
  return backendStartTimeoutSeconds === undefined ? undefined : 2 * backendStartTimeoutSeconds * 1000 + START_LEASE_GRACE_MS;
}

/** Parse `HOMESERVER_BACKEND_START_TIMEOUT_S`: whole seconds from 1 to 86400, otherwise undefined. */
export function parseBackendStartTimeoutSeconds(raw: string | undefined): number | undefined {
  const text = raw?.trim() ?? "";
  if (!/^\d{1,5}$/.test(text)) return undefined;
  const seconds = Number(text);
  return seconds >= 1 && seconds <= 86_400 ? seconds : undefined;
}

/** Held by one request between an admitted start and the backend's answer. Release is idempotent. */
export interface StartLease {
  readonly model: string;
  release(): void;
  /**
   * The call was sent and ended without an answer: keep the lease for at most
   * the registry's abandoned-start bound from now (none: its own deadline). Never extends it; a
   * no-op after `release()` or a first call.
   */
  abandon(): void;
}

interface LeaseEntry {
  model: string;
  expiresAt: number;
  /** False for a request that found its model resident: it starts nothing unless evicted meanwhile. */
  start: boolean;
  abandoned?: true;
}

/** A published cold start (INFER-604 start fence): wall-clock expiry in ms. */
export interface PublishedStart {
  model: string;
  expiresAtMs: number;
}

/**
 * Process-local start leases plus the decision mutex that linearizes snapshot, memory read and
 * lease creation (ADR-008). One entry per request, never one per model, so concurrent requests for
 * the same model cannot overwrite each other. A lease ends when its holder releases it (pre-dispatch
 * exit, the backend's HTTP answer, or a proven-not-sent failure) or at its deadline, which moves
 * closer when the call is abandoned (INFER-691). A `ready`
 * observation never ends a lease: it cannot show that this particular request was served, so it
 * only keeps the lease from being debited while the model is visibly resident (round 11).
 */
export class StartLeaseRegistry {
  private readonly entries = new Map<number, LeaseEntry>();
  private nextToken = 1;
  private readonly recorders = new Set<Set<string>>();
  private tail: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly now: () => number = () => performance.now(),
    /** From abandonedStartLeaseMs(); undefined keeps an abandoned lease to its deadline. */
    private readonly abandonedLeaseMs?: number,
  ) {}

  /** Called after a lease is added or released (INFER-604: republish the start-lease file). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* a failing publisher never breaks lease bookkeeping */ }
    }
  }

  /** Live leases that may start their model, with wall-clock expiry (INFER-604 start fence). */
  startLeases(): PublishedStart[] {
    const now = this.now();
    const wall = Date.now();
    const out: PublishedStart[] = [];
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) { this.entries.delete(token); continue; }
      if (entry.start) out.push({ model: entry.model, expiresAtMs: wall + (entry.expiresAt - now) });
    }
    return out;
  }

  /**
   * Run `critical` with the decision mutex held. Waiters run in arrival order. With `waitMs`, a
   * waiter that does not get the mutex in time runs `expired` instead and never runs `critical`
   * later; the queue behind it still advances once its predecessor finishes.
   */
  async exclusive<T>(critical: () => Promise<T>, waitMs?: number, expired?: () => T): Promise<T> {
    const previous = this.tail;
    let unlock!: () => void;
    this.tail = new Promise<void>((resolve) => { unlock = resolve; });
    if (waitMs !== undefined && expired !== undefined) {
      const waitUntil = Date.now() + Math.max(0, waitMs);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const got = await Promise.race([
        previous.then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, waitMs)); }),
      ]);
      clearTimeout(timer);
      if (!got) {
        void previous.then(unlock);
        return expired();
      }
      // The handoff can win the race after the deadline when the event loop was delayed; the
      // absolute deadline decides, so an expired waiter never runs its decision.
      if (Date.now() >= waitUntil) {
        unlock();
        return expired();
      }
    } else {
      await previous;
    }
    try {
      return await critical();
    } finally {
      unlock();
    }
  }

  /** Live leases after dropping expired ones. Call with the mutex held. */
  active(cutoff = Number.POSITIVE_INFINITY): ActiveStartLease[] {
    const now = this.now();
    for (const [token, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(token);
    return [...this.entries].map(([token, entry]) => (
      token >= cutoff ? { model: entry.model, afterSnapshot: true } : { model: entry.model }
    ));
  }

  /** The first token a lease issued from now on will get: tokens below it predate this call. */
  cutoff(): number {
    return this.nextToken;
  }


  /**
   * Record every model granted a lease from now until `stop`, even one released before the
   * decision samples the leases again (a short start that finished during its observations).
   */
  record(): { granted: ReadonlySet<string>; stop: () => void } {
    const granted = new Set<string>();
    this.recorders.add(granted);
    return { granted, stop: () => { this.recorders.delete(granted); } };
  }

  /** Create a lease. Call with the mutex held (a shadow `admission_busy` lease is the exception). */
  acquire(model: string, ttlMs: number, start = true): StartLease {
    for (const granted of this.recorders) granted.add(model);
    const token = this.nextToken++;
    this.entries.set(token, { model, expiresAt: this.now() + Math.max(1, ttlMs), start });
    const entries = this.entries;
    if (start) this.changed();
    return {
      model,
      release: () => {
        const entry = entries.get(token);
        if (entry === undefined) return;
        entries.delete(token);
        if (entry.start) this.changed();
      },
      abandon: () => {
        const entry = entries.get(token);
        if (entry === undefined || entry.abandoned) return;
        entry.abandoned = true;
        if (this.abandonedLeaseMs === undefined) return;
        const bound = this.now() + this.abandonedLeaseMs;
        if (bound >= entry.expiresAt) return;
        entry.expiresAt = bound;
        if (entry.start) this.changed();
      },
    };
  }

  get size(): number {
    return this.entries.size;
  }
}

const processStartLeases = new StartLeaseRegistry();

/**
 * Dispatch the backend call that may start a leased model (INFER-352). The lease ends only when the
 * backend's HTTP answer arrives, when building the call throws before anything was sent, or when
 * the call fails in a way that proves nothing was sent (refused or unreachable connection, invalid
 * URL, connect timeout). Any other rejected call (client gone, timeout, reset) keeps it, because
 * llama-swap may already have begun the start, but only for the abandoned-start bound (INFER-691).
 */
export function dispatchHoldingLease<T>(lease: StartLease | null, dispatch: () => Promise<T>): Promise<T> {
  let pending: Promise<T>;
  try {
    pending = dispatch();
  } catch (err) {
    lease?.release();
    throw err;
  }
  return pending.then(
    (value) => {
      lease?.release();
      return value;
    },
    (err: unknown) => {
      // A failure that proves nothing reached the backend ends the lease; ambiguous ones shorten it.
      if (provenNotSent(err)) lease?.release();
      else lease?.abandon();
      throw err;
    },
  );
}

/**
 * Errors raised before a request byte could reach the backend: the connection was never made or
 * the request could not even be formed. Resets, timeouts after connecting and aborts stay ambiguous.
 */
const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL", "UND_ERR_INVALID_ARG",
  // TLS verification fails during the handshake, before any request byte (Codex round 4 on #562).
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID",
  "INVALID_PURPOSE",
]);

function provenNotSent(err: unknown): boolean {
  // Walk the whole failure tree (cause chains and AggregateError.errors, e.g. one attempt per
  // address). Release only if every leaf is a proven pre-send failure; a mixed or unknown tree
  // keeps the lease, because one of its attempts may have reached the backend. A node with both
  // `errors` and `cause` must prove both. Only a node on the current path counts as a cycle; a
  // shared reference visited before reuses its result.
  const done = new Map<object, boolean>();
  const onPath = new Set<object>();
  const visit = (node: unknown, depth: number): boolean => {
    if (node === null || typeof node !== "object" || depth > 16) return false;
    const known = done.get(node);
    if (known !== undefined) return known;
    if (onPath.has(node)) return false;
    onPath.add(node);
    const errors = (node as { errors?: unknown }).errors;
    const cause = (node as { cause?: unknown }).cause;
    const hasErrors = Array.isArray(errors) && errors.length > 0;
    const hasCause = cause !== undefined && cause !== null;
    let proven: boolean;
    if (hasErrors || hasCause) {
      proven = (!hasErrors || (errors as unknown[]).every((child) => visit(child, depth + 1)))
        && (!hasCause || visit(cause, depth + 1));
    } else {
      const code = (node as { code?: unknown }).code;
      proven = typeof code === "string" && NOT_SENT_CODES.has(code);
    }
    onPath.delete(node);
    done.set(node, proven);
    return proven;
  };
  return visit(err, 0);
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
  // An exhausted budget skips the observation instead of granting it another millisecond.
  if (!(ms > 0)) return Promise.reject(new Error(`${what} skipped: admission deadline exhausted`));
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

/**
 * Share of the admission budget the optional residency-generation proof may not use, so the memory
 * read and the revalidation snapshot always get time (Codex round 1 on #564).
 */
const GENERATION_MANDATORY_RESERVE_FRACTION = 0.4;

/**
 * The port of `model`'s only row in `rows`, if that row is `ready`, has a port, and no other row
 * claims the same port. Anything else (no row, several rows, a shared port) is ambiguous: null.
 */
function soleReadyPort(rows: readonly RunningSnapshotEntry[] | null, model: string): number | null {
  if (rows === null) return null;
  const own = rows.filter((r) => r.model === model);
  if (own.length !== 1 || own[0]!.state !== "ready") return null;
  const port = own[0]!.port ?? null;
  if (port === null) return null;
  return rows.filter((r) => (r.port ?? null) === port).length === 1 ? port : null;
}

export type HostMemoryRejection =
  | { code: "insufficient_memory"; message: string; retryAfterSeconds: number; reason: HostMemoryReason }
  /** INFER-604: refused while batch jobs hold host memory; Retry-After in [5, 600]. */
  | { code: "m5_memory_busy"; message: string; retryAfterSeconds: number; reason: HostMemoryReason }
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

/** INFER-604: the refusal while batch jobs hold host memory (or their state is unknown). */
function memoryBusy(model: string, jobs: JobMemoryState | null, reason: HostMemoryReason, fallbackRetryS = 30): HostMemoryAdmission {
  const retryAfterSeconds = memoryBusyRetryAfter(jobs, fallbackRetryS);
  return {
    rejection: {
      code: "m5_memory_busy",
      message: `The M5 is busy: host memory is held by running batch jobs, so the model '${safeModelLabel(model)}' cannot be loaded right now. Models that are already loaded keep working. Retry after ${retryAfterSeconds}s.`,
      retryAfterSeconds,
      reason,
    },
    lease: null,
  };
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
export async function admitHostMemory(
  config: HostMemoryAdmissionConfig,
  model: string,
  deps: HostMemoryAdmissionDeps,
  logLabel: string | null = null,
): Promise<HostMemoryRejection | null> {
  const { rejection, lease } = await admitHostMemoryWithLease(config, model, deps, logLabel);
  // Decision only: callers of this form cannot report the backend's answer, so they hold no lease.
  // Internal starters use createModelStartAdmission + holdModelStart instead (INFER-556).
  lease?.release();
  return rejection;
}

export interface HostMemoryAdmission {
  rejection: HostMemoryRejection | null;
  /**
   * Non-null when this request may start the model: the caller releases it as soon as the backend
   * answers (or when it leaves before dispatching). Always null in off mode and on a rejection.
   */
  lease: StartLease | null;
}

/** admitHostMemory plus the request's start lease (INFER-352). Never throws. */
export async function admitHostMemoryWithLease(
  config: HostMemoryAdmissionConfig,
  model: string,
  deps: HostMemoryAdmissionDeps,
  logLabel: string | null = null,
): Promise<HostMemoryAdmission> {
  if (!hostMemoryAdmissionActive(config)) return { rejection: null, lease: null };
  const registry = deps.leases ?? processStartLeases;
  const jobReaders = deps.jobMemory ?? defaultJobMemoryReaders;
  const jobEnforce = config.jobEnforce === true;
  const readJobsQuick = (): JobMemoryState | null => {
    try { return quickJobMemoryState(jobReaders); } catch { return null; }
  };
  const ttlMs = deps.leaseTtlMs ?? DEFAULT_START_LEASE_TTL_MS;
  // One deadline covers the mutex wait and the observations, so a queue of concurrent starts
  // cannot stretch how long a request holds its admission slot (Codex round 5 on #553).
  const budgetMs = deps.observationTimeoutMs ?? DEFAULT_OBSERVATION_TIMEOUT_MS;
  const deadlineAt = Date.now() + budgetMs;
  const remainingMs = (): number => deadlineAt - Date.now();
  const busy = (): HostMemoryAdmission => {
    // INFER-604: with job enforcement on, a busy mutex is always enforced: this request could not
    // publish its start fence, so letting it through could race a job start. While jobs hold
    // memory (or their state is unknown) the answer is m5_memory_busy.
    if (jobEnforce) {
      const jobs = readJobsQuick();
      if (jobs?.active !== false) {
        bestEffort(() => recordHostMemoryAdmission(config.mode === "enforce" ? "enforce" : "job_enforce", "refuse", "admission_busy"));
        bestEffort(() =>
          (deps.log ?? defaultLog)({
            event: "host_memory_admission",
            ts: new Date().toISOString(),
            mode: config.mode,
            model: logLabel === null ? "unknown" : safeModelLabel(logLabel),
            outcome: "refuse",
            reason: "admission_busy",
            jobsActive: jobs?.active ?? null,
            jobLedger: jobs?.ledger ?? "failed",
            enforced: true,
          }),
        );
        return memoryBusy(model, jobs, "admission_busy", config.retryAfterSeconds);
      }
      bestEffort(() => recordHostMemoryAdmission(config.mode === "enforce" ? "enforce" : "job_enforce", "refuse", "admission_busy"));
      bestEffort(() =>
        (deps.log ?? defaultLog)({
          event: "host_memory_admission",
          ts: new Date().toISOString(),
          mode: config.mode,
          model: logLabel === null ? "unknown" : safeModelLabel(logLabel),
          outcome: "refuse",
          reason: "admission_busy",
          jobsActive: false,
          jobLedger: jobs.ledger,
          enforced: true,
        }),
      );
      return {
        rejection: {
          code: "insufficient_memory",
          message: `Memory admission is busy with other model starts, so starting the model '${safeModelLabel(model)}' cannot be approved yet. Retry after ${config.retryAfterSeconds}s.`,
          retryAfterSeconds: config.retryAfterSeconds,
          reason: "admission_busy",
        },
        lease: null,
      };
    }
    bestEffort(() => recordHostMemoryAdmission(config.mode, "refuse", "admission_busy"));
    bestEffort(() =>
      (deps.log ?? defaultLog)({
        event: "host_memory_admission",
        ts: new Date().toISOString(),
        mode: config.mode,
        model: logLabel === null ? "unknown" : safeModelLabel(logLabel),
        outcome: "refuse",
        reason: "admission_busy",
        enforced: config.mode === "enforce",
      }),
    );
    // Shadow lets the request through, so it holds a lease like any other possible start.
    if (config.mode !== "enforce") return { rejection: null, lease: registry.acquire(model, ttlMs) };
    return {
      rejection: {
        code: "insufficient_memory",
        message: `Memory admission is busy with other model starts, so starting the model '${safeModelLabel(model)}' cannot be approved yet. Retry after ${config.retryAfterSeconds}s.`,
        retryAfterSeconds: config.retryAfterSeconds,
        reason: "admission_busy",
      },
      lease: null,
    };
  };
  return registry.exclusive(async () => {
    let pendingFence: number | null = null;
    const criticalStartedAt = Date.now();
    const cutoff = registry.cutoff();
    const recording = registry.record();
    try {
      let running: RunningSnapshotEntry[] | null = null;
      let residencyError: string | undefined;
      try {
        running = await withDeadline((signal) => deps.getRunning(signal), remainingMs(), "residency observation");
      } catch (err) {
        // Unknown residency means no eviction credit (fail-conservative), never silently "empty".
        residencyError = errorText(err);
      }
      const leases = registry.active(cutoff);

      // A resident (or already starting) model needs no start. Count it, but skip the host reads and
      // the log line so steady-state traffic adds no per-request log volume.
      const residentState = residentStartState(running, model);
      if (residentState !== null) {
        const notNeeded = decideHostMemoryAdmission({ requestedModel: model, running, memory: null, config });
        bestEffort(() => recordHostMemoryAdmission(config.mode, notNeeded.outcome, notNeeded.reason));
        // Every request that reaches the backend holds a lease until its own answer, joining a
        // visible start or finding the model ready alike: the model can be evicted before this
        // request is served, which then reloads it. A lease is not debited while its model shows
        // `starting` or `ready`, and is debited once the model is gone (ADR-008, round 11).
        // A `ready` model is not published as a cold start for the job queue (INFER-604); a
        // `starting` one is, so the fence stays up while the load is still allocating even if the
        // request that began it has already released its lease (one entry per model, no double count).
        return { rejection: null, lease: registry.acquire(model, ttlMs, residentState !== "ready") };
      }

      // Contention used up the budget before host memory could be read: that is transient
      // (admission_busy, retry), not an operator fault.
      // Exhaustion counts as contention only when the queue wait used more of the budget than
      // the residency read did; a hung observation stays an observation failure.
      // A residency read that failed or timed out is an observation failure, never `busy`.
      const observedMs = Date.now() - criticalStartedAt;
      if (residencyError === undefined && remainingMs() <= 0 && criticalStartedAt - (deadlineAt - budgetMs) >= observedMs) {
        return busy();
      }

      // Residency generation, first bracket (INFER-557). Read only on the slow path, so the resident
      // fast path stays free of procfs reads. The identity is taken before a fresh snapshot, so a
      // reload after the identity read shows up as a different identity at the closing bracket.
      // Proof is read only where it can change the decision: a ready resident with reclaim credit,
      // or a ready model with a held lease that its row could suppress. The opening bracket never
      // eats into the time kept for the mandatory memory read and revalidation (Codex round 1 on #564).
      // A configured procfs generation always demands proof: a caller that wires no reader gets an
      // unavailable generation, never the unproven pre-INFER-557 behaviour (Codex on the #564 merge).
      // The config alone decides: an injected reader never overrides an explicit or default `off`
      // (Codex check of c0d45ef on #564).
      const readGenerations = config.residencyGeneration !== "procfs" ? undefined
        : deps.readGenerations ?? (async (): Promise<Map<number, string | null>> => { throw new Error("residency generation reader not wired"); });
      let generationsBefore: Map<number, string | null> | null = null;
      let generationSnapshot: RunningSnapshotEntry[] | null = null;
      const heldModels = new Set(leases.map((lease) => lease.model));
      const mayEarnCredit = (running ?? []).some((r) => r.model !== model && r.state === "ready"
        && (reclaimFor(config, model, r.model) > 0 || heldModels.has(r.model)));
      const mandatoryReserveMs = Math.floor(budgetMs * GENERATION_MANDATORY_RESERVE_FRACTION);
      if (readGenerations !== undefined && mayEarnCredit) {
        try {
          generationsBefore = await withDeadline((signal) => readGenerations(signal), remainingMs() - mandatoryReserveMs, "residency generation");
          generationSnapshot = await withDeadline((signal) => deps.getRunning(signal), remainingMs() - mandatoryReserveMs, "residency generation snapshot");
        } catch {
          generationsBefore = null;
          generationSnapshot = null;
        }
      }

      // INFER-604 start fence: publish this cold start (with its budget) BEFORE reading the job
      // slice, the ledger or host memory. m5-jobd publishes a job as `starting` before it reads this
      // file, so of two concurrent starts at least one sees the other.
      let fence: "ok" | "failed" | "off" = jobEnforce ? "failed" : "off";
      if (deps.startLeaseFile !== undefined) {
        // Pending until decided: rewrites from the registry keep it (Codex P1 on #606).
        pendingFence = deps.startLeaseFile.publishPending({ model, expiresAtMs: Date.now() + ttlMs }, registry.startLeases());
        fence = pendingFence !== null ? "ok" : "failed";
      }
      const readSlice = (): ReturnType<JobMemoryReaders["readSlice"]> => {
        try { return jobReaders.readSlice(); } catch { return null; }
      };
      // Without job enforcement nothing about the job queue is read or debited.
      const sliceBefore = jobEnforce ? readSlice() : null;

      let memory: HostMemorySnapshot | null = null;
      let memoryError: string | undefined;
      try {
        const read = await withDeadline(() => (deps.readMemory ?? readHostMemory)(), remainingMs(), "host memory read");
        if (read.ok) memory = read.memory;
        else memoryError = read.error;
      } catch (err) {
        memoryError = errorText(err);
      }
      const sliceAfter = jobEnforce ? readSlice() : null;
      const nowS = Date.now() / 1000;
      let jobs: JobMemoryState;
      if (!jobEnforce) {
        jobs = { active: false, unusedBytes: 0, ledger: "off", earliestDeadlineInS: null, running: [] };
      } else {
        try {
          jobs = jobMemoryState(sliceBefore, sliceAfter, jobReaders.readLedger(nowS), nowS);
        } catch {
          jobs = { active: null, unusedBytes: null, ledger: "failed", earliestDeadlineInS: null, running: [] };
        }
      }

      // Revalidate eviction credit after the memory read: a resident evicted in between (by a start
      // outside this decision) is already counted in MemAvailable. Only residents still `ready` in
      // a second snapshot earn credit; if it cannot be taken, none do (fail-conservative).
      // A start that appears only in the second snapshot (e.g. an internal starter, which holds no
      // lease, that evicted a resident) is debited too: each model counts once across both
      // snapshots and the leases.
      let creditRunning: RunningSnapshotEntry[] | null | undefined;
      let debitRunning = running;
      // Content-free status of the recheck, so calibration can tell a conservative refusal after a
      // failed recheck from measured memory pressure (Codex round 12).
      let revalidation: "ok" | "failed" | "not_needed" = "not_needed";
      let revalidationSnapshot: RunningSnapshotEntry[] | null = null;
      const creditable = (running ?? []).filter((r) => r.model !== model && r.state === "ready");
      if (memory !== null && creditable.length > 0) {
        try {
          const after = await withDeadline((signal) => deps.getRunning(signal), remainingMs(), "residency revalidation");
          revalidation = "ok";
          revalidationSnapshot = after;
          const stillReady = new Set(after.filter((r) => r.state === "ready").map((r) => r.model));
          creditRunning = creditable.filter((r) => stillReady.has(r.model));
          // A model that is starting, or already ready, in the second snapshot but was neither in the
          // first may have allocated after the memory sample: debit it as an in-flight start.
          // Every other model `starting` now is debited (a ready-then-reloading model included); the
          // decision counts each model once.
          const seenBefore = new Set((running ?? []).filter((r) => r.state === "starting" || r.state === "ready").map((r) => r.model));
          const appeared = new Set(after
            .filter((r) => r.model !== model && (r.state === "starting" || (r.state === "ready" && !seenBefore.has(r.model))))
            .map((r) => r.model));
          // A first-snapshot `ready` row stands for its model only if the recheck still shows it
          // ready; otherwise it must not hide that model's lease debit (Codex round 10).
          const kept = (running ?? []).filter((r) => r.state !== "ready" || stillReady.has(r.model));
          debitRunning = [...kept, ...[...appeared].map((m) => ({ model: m, state: "starting" }) as RunningSnapshotEntry)];
        } catch {
          revalidation = "failed";
          creditRunning = [];
          // Nothing proves the first snapshot's ready rows still hold.
          debitRunning = running === null ? null : running.filter((r) => r.state !== "ready");
        }
      }

      // Residency generation, closing bracket (INFER-557). A resident keeps its credit, and its
      // `ready` row may suppress a held lease, only if each of the three snapshots (first, bracketing,
      // revalidation) shows exactly one `ready` row for it on the same port, no other row claims that
      // port, and the process identity on that port is unchanged across both reads (Codex round 1 on
      // #564: the closing port was unchecked and duplicate rows multiplied credit).
      // A proven reload (identity or port changed) is debited as an in-flight start: the replacement
      // may have allocated after the memory sample. An unproven one (identity unavailable) only loses
      // credit and suppression, because nothing shows a reload happened.
      // A port change across the snapshots proves a reload on its own, without procfs: it is checked
      // for every resident still `ready`, whether or not credit is at stake, and survives a failed
      // closing procfs read (Codex round 2 on #564).
      let creditGeneration: "proven" | "changed" | "unavailable" | "not_checked" = "not_checked";
      let unprovenReady: Set<string> | undefined;
      let creditDeniedBytes = 0;
      // Residents left without proof (identity unavailable or ambiguous), counted on their own so a
      // reload elsewhere in the same decision cannot hide them from gate C (Codex round 2 on #564).
      let unprovenResidents = 0;
      if (readGenerations !== undefined && creditRunning !== undefined) {
        const candidates = [...new Map((creditRunning ?? []).map((r) => [r.model, r])).values()];
        const snapshots = [running, generationSnapshot, revalidationSnapshot].filter((rows) => rows !== null);
        const reloaded = new Set<string>();
        for (const r of candidates) {
          // Any two unambiguous ports that differ prove a reload, and so does a resident that is
          // ready, then absent, then ready again (Codex round 3 on #564). Credit still needs all
          // three snapshots to agree (below).
          const ports = snapshots.map((rows) => soleReadyPort(rows, r.model)).filter((p) => p !== null);
          const present = snapshots.map((rows) => rows!.some((row) => row.model === r.model && row.state === "ready"));
          const reappeared = present.some((p, i) => !p && present.slice(0, i).some(Boolean) && present.slice(i + 1).some(Boolean));
          if (new Set(ports).size > 1 || reappeared) reloaded.add(r.model);
        }
        let after: Map<number, string | null> | null = null;
        // Without credit or a suppressible lease at stake the proof was not read and changes nothing.
        if (mayEarnCredit && generationsBefore !== null && generationSnapshot !== null && revalidationSnapshot !== null && candidates.length > 0) {
          try {
            after = await withDeadline((signal) => readGenerations(signal), remainingMs(), "residency generation recheck");
          } catch {
            after = null;
          }
        }
        const proven: RunningSnapshotEntry[] = [];
        if (mayEarnCredit) {
          for (const r of candidates) {
            let ok = false;
            if (!reloaded.has(r.model) && after !== null && snapshots.length === 3) {
              const port = soleReadyPort(running, r.model);
              if (port !== null && snapshots.every((rows) => soleReadyPort(rows, r.model) === port)) {
                const g0 = generationsBefore!.get(port) ?? null;
                const g3 = after.get(port) ?? null;
                if (g0 !== null && g0 === g3) ok = true;
                else if (g0 !== null && g3 !== null) reloaded.add(r.model);
              }
            }
            if (ok) proven.push(r);
            else {
              creditDeniedBytes += reclaimFor(config, model, r.model);
              if (!reloaded.has(r.model)) unprovenResidents += 1;
            }
          }
          creditGeneration = candidates.length === 0 ? "not_checked"
            : proven.length === candidates.length ? "proven" : reloaded.size > 0 ? "changed" : "unavailable";
          creditRunning = proven;
        } else if (reloaded.size > 0) {
          creditGeneration = "changed";
          creditRunning = candidates.filter((r) => !reloaded.has(r.model));
        }
        if (reloaded.size > 0 && debitRunning !== null) {
          debitRunning = [
            ...debitRunning.filter((r) => !reloaded.has(r.model)),
            ...[...reloaded].map((m) => ({ model: m, state: "starting" }) as RunningSnapshotEntry),
          ];
        }
        if (mayEarnCredit) {
          const provenModels = new Set(proven.map((r) => r.model));
          unprovenReady = new Set((debitRunning ?? [])
            .filter((r) => r.state === "ready" && !provenModels.has(r.model))
            .map((r) => r.model));
        }
      }

      // Leases granted while the observations ran (shadow `admission_busy` leases, issued outside the
      // mutex) count too; the union keeps an earlier lease debited even if it was released meanwhile.
      const decisionLeases = [
        ...leases,
        ...registry.active(cutoff).filter((lease) => lease.afterSnapshot === true),
        ...[...recording.granted].map((granted) => ({ model: granted, afterSnapshot: true })),
      ];
      let decision = decideHostMemoryAdmission({ requestedModel: model, running: debitRunning, memory, config, leases: decisionLeases, creditRunning, unprovenReady, jobUnusedBytes: jobEnforce ? jobs.unusedBytes : undefined });
      // Enforcing without a published fence would let a job start on top of this cold start.
      if (fence === "failed" && decision.outcome !== "refuse") {
        decision = { ...decision, outcome: "refuse", reason: "start_fence_unavailable" };
      }
      // INFER-604: while jobs hold memory (or their state is unknown) JOB_ENFORCE enforces every refusal.
      // A failed fence is enforced too, whatever the decision: without it m5-jobd cannot see this start.
      const byJobs = jobEnforce && (jobs.active !== false || fence === "failed");
      const enforced = config.mode === "enforce" || byJobs;
      const refused = enforced && decision.outcome === "refuse";
      // Every request that goes on to the backend may start the model, so it holds a lease: in shadow
      // that includes refused decisions, which are only logged.
      const lease = refused ? null : registry.acquire(model, ttlMs);
      // The candidate is decided: an admitted start is now a registry lease, a refused one goes.
      // Rewrite before the mutex is released.
      if (deps.startLeaseFile !== undefined && pendingFence !== null) {
        deps.startLeaseFile.settlePending(pendingFence, registry.startLeases());
        pendingFence = null;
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
          revalidation,
          ...(readGenerations !== undefined ? { creditGeneration, creditDeniedBytes, unprovenResidents } : {}),
          // Distinct leased models behind this decision (both samples plus leases granted meanwhile).
          activeLeases: new Set(decisionLeases.map((lease) => lease.model)).size,
          // INFER-604: counts and statuses only (no project names, sizes per job or deadlines).
          jobsActive: jobs.active,
          jobLedger: jobs.ledger,
          startFence: fence,
          enforced,
        }),
      );
      bestEffort(() => recordHostMemoryAdmission(
        refused && config.mode !== "enforce" ? "job_enforce" : config.mode, decision.outcome, decision.reason));

      if (!refused) return { rejection: null, lease };
      if (byJobs) return memoryBusy(model, jobs, decision.reason, config.retryAfterSeconds);
      const label = safeModelLabel(model);
      if (decision.reason === "insufficient_memory") {
        return {
          rejection: {
            code: "insufficient_memory",
            message: `There is not enough host memory to start the model '${label}' right now. Retry after ${config.retryAfterSeconds}s.`,
            retryAfterSeconds: config.retryAfterSeconds,
            reason: decision.reason,
          },
          lease: null,
        };
      }
      if (decision.reason === "inflight_budget_unknown") {
        // Transient: it clears when the concurrent start finishes.
        return {
          rejection: {
            code: "insufficient_memory",
            message: `Another model start of unknown size is in progress, so starting the model '${label}' cannot be approved yet. Retry after ${config.retryAfterSeconds}s.`,
            retryAfterSeconds: config.retryAfterSeconds,
            reason: decision.reason,
          },
          lease: null,
        };
      }
      return {
        rejection: {
          code: "memory_admission_unavailable",
          message: `Memory admission cannot approve starting the model '${label}' (${decision.reason}). Retrying will not help until the operator fixes it.`,
          retryAfterSeconds: null,
          reason: decision.reason,
        },
        lease: null,
      };
    } finally {
      recording.stop();
      // Never leave a candidate pending after an unexpected exit.
      if (pendingFence !== null && deps.startLeaseFile !== undefined) {
        bestEffort(() => deps.startLeaseFile!.settlePending(pendingFence, registry.startLeases()));
      }
    }
  }, budgetMs, busy);
}

/** A pre-inference refusal is a resource decision, never evidence of model quality. */
export class HostMemoryAdmissionError extends Error {
  constructor(readonly rejection: HostMemoryRejection) {
    super(rejection.message);
    this.name = "HostMemoryAdmissionError";
  }
}

/** Lease handed out when admission is off: there is nothing to release. */
export const NO_START_LEASE: StartLease = Object.freeze({ model: "", release: () => {}, abandon: () => {} });

export interface ModelStartOptions {
  /** A context-changing reload: the requested model's own residency earns no shortcut or credit. */
  forceStart?: boolean;
  /**
   * The caller's own upstream call deadline in ms. The lease lives this long plus a grace period
   * unless the caller releases it earlier, so a lane with a longer timeout than the gateway's call
   * timeout is not under-debited (INFER-556).
   */
  callTimeoutMs?: number;
}

/** Grace added to a caller's call deadline, matching the forwarded-request lease (ADR-008). */
export const START_LEASE_GRACE_MS = 30_000;

/**
 * Called immediately before any operation that could start the selected local model. Resolves to
 * the start lease the caller must hold until the backend answers (INFER-556): release it on the
 * backend's HTTP answer or when leaving before dispatch, and abandon it on an ambiguous failure. Throws HostMemoryAdmissionError on an enforced refusal. Never null: in off
 * mode it returns NO_START_LEASE.
 */
export type ModelStartAdmission = (model: string, options?: ModelStartOptions) => Promise<StartLease>;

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
    if (!hostMemoryAdmissionActive(config)) return NO_START_LEASE;
    // A context-changing reload cannot use the requested model's resident shortcut or count its
    // own memory as eviction credit. Observe the other residents normally.
    let observationDeps: HostMemoryAdmissionDeps = options?.forceStart ? {
      ...deps,
      // The rows stay (with a state that is neither ready nor starting), so a port they share with
      // another resident still makes that port ambiguous (Codex on the #564 merge).
      getRunning: async (signal: AbortSignal) =>
        (await deps.getRunning(signal)).map((entry) => (entry.model === model ? { ...entry, state: "force_reload" } : entry)),
    } : deps;
    const callTimeoutMs = options?.callTimeoutMs;
    if (callTimeoutMs !== undefined && Number.isFinite(callTimeoutMs) && callTimeoutMs > 0) {
      observationDeps = { ...observationDeps, leaseTtlMs: callTimeoutMs + START_LEASE_GRACE_MS };
    }
    let label: string | null = null;
    try { label = logLabel(model); } catch {
      console.warn("[host_memory_admission] trusted model label unavailable");
    }
    const { rejection, lease } = await admitHostMemoryWithLease(config, model, observationDeps, label);
    if (rejection !== null) throw new HostMemoryAdmissionError(rejection);
    return lease ?? NO_START_LEASE;
  };
}

/**
 * Transport-level hooks for a leased backend call (INFER-556). The transport calls `dispatched()`
 * immediately before a request can leave the process, and `answered()` when the backend's HTTP
 * response headers arrive (any status) or when the attempt failed in a way that proves nothing was
 * sent. A transport that receives these hooks must make at most one attempt: an answer to a retry
 * says nothing about an earlier attempt that may have reached llama-swap (Codex round 1 on #562).
 */
export interface StartLeaseHooks {
  dispatched(): void;
  answered(): void;
}

/**
 * Lease handling for an internal start (INFER-556), the internal-caller counterpart of
 * dispatchHoldingLease. Pass `hooks` to the backend call's transport; it is undefined when there is
 * no real lease (admission off or not wired), so the caller's transport keeps its normal retries.
 * Call `settle()` in a `finally`: it releases the lease when nothing was dispatched (cancel, thrown
 * setup, a request that could not even be built) and otherwise, unless `answered()` already released
 * it, abandons it: a sent request whose answer never came may already have started the model.
 */
export function startLeaseGuard(lease: StartLease | null | undefined): {
  hooks: StartLeaseHooks | undefined;
  settle: () => void;
} {
  if (lease === null || lease === undefined || lease === NO_START_LEASE) {
    return { hooks: undefined, settle: () => {} };
  }
  let dispatched = false;
  return {
    hooks: {
      dispatched: () => { dispatched = true; },
      answered: () => { lease.release(); },
    },
    settle: () => { if (dispatched) lease.abandon(); else lease.release(); },
  };
}

/** True when a failed request provably never reached the backend (exported for transports). */
export function failedBeforeSend(err: unknown): boolean {
  return provenNotSent(err);
}
