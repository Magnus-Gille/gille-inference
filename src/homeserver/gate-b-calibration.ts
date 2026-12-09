/**
 * Gate B: live host-memory calibration on the M5 (INFER-558, ADR-008).
 *
 * Measures the peak memory and the reclaim of each model start, inside an owner-approved envelope
 * (the INFER-558 document) and an exclusive gateway maintenance window that is held until the
 * residents from before the window are restored (ADR-010). This module holds the plan, the stop
 * rules, the measurement loop and the analysis; `scripts/gate-b-calibration.ts` wires the real
 * backend, host files and the maintenance window.
 *
 * Content-blind: the only request it sends to a model is a one-token completion of ".". Samples and
 * the receipt hold numbers, model ids from the roster, unit names and timestamps only.
 */

const GIB = 1024 ** 3;

/** Envelope limits (INFER-558). Changing any of them needs a new owner approval. */
export const GATE_B_LIMITS = {
  maxLoads: 40,
  maxPairs: 6,
  bigModelCycles: 5,
  loadTimeoutMs: 15 * 60_000,
  holdMs: 10_000,
  baselineMs: 10_000,
  sampleIntervalMs: 100,
  minUsableBytes: 8 * GIB,
  maxWindowMs: 3 * 60 * 60_000,
} as const;

export const DEFAULT_BIG_MODELS = ["qwen3-coder-next-80b", "gpt-oss-120b", "qwen35-122b-a10b"] as const;

export type GateBStep =
  | { kind: "unbudgeted"; model: string }
  | { kind: "cycle"; model: string; cycle: number }
  | { kind: "pair"; model: string; partner: string };

export interface GateBPlan {
  roster: string[];
  unbudgeted: string[];
  big: string[];
  pairs: Array<[string, string]>;
  steps: GateBStep[];
  loads: number;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * Build the run order: models without a declared budget, then five cycles of each big model, then
 * at most six pairwise swaps. Fails closed when the plan leaves the roster or the load ceiling.
 */
export function buildGateBPlan(input: {
  roster: Iterable<string>;
  budgeted: ReadonlySet<string>;
  big?: readonly string[];
  pairs?: ReadonlyArray<readonly [string, string]>;
}): GateBPlan {
  const roster = [...new Set(input.roster)].sort();
  for (const model of roster) if (!MODEL_ID.test(model)) throw new Error("the roster holds a model id of an unexpected shape");
  const inRoster = new Set(roster);
  const big = [...(input.big ?? DEFAULT_BIG_MODELS)];
  for (const model of big) if (!inRoster.has(model)) throw new Error(`big model ${model} is not in the live roster`);
  const pairs = (input.pairs ?? []).map(([a, b]) => [a, b] as [string, string]);
  if (pairs.length > GATE_B_LIMITS.maxPairs) throw new Error(`at most ${GATE_B_LIMITS.maxPairs} pairwise swaps are approved`);
  for (const [a, b] of pairs) {
    if (!inRoster.has(a) || !inRoster.has(b)) throw new Error(`pair ${a}:${b} is not in the live roster`);
    if (a === b) throw new Error("a pair needs two different models");
  }
  const unbudgeted = roster.filter((model) => !input.budgeted.has(model));
  const steps: GateBStep[] = [
    ...unbudgeted.map((model) => ({ kind: "unbudgeted" as const, model })),
    ...big.flatMap((model) => Array.from({ length: GATE_B_LIMITS.bigModelCycles }, (_, i) => ({ kind: "cycle" as const, model, cycle: i + 1 }))),
    ...pairs.map(([model, partner]) => ({ kind: "pair" as const, model, partner })),
  ];
  const loads = steps.reduce((n, step) => n + (step.kind === "pair" ? 2 : 1), 0);
  if (loads > GATE_B_LIMITS.maxLoads) throw new Error(`the plan needs ${loads} loads; the envelope allows ${GATE_B_LIMITS.maxLoads}`);
  return { roster, unbudgeted, big, pairs, steps, loads };
}

export interface HostSample {
  t: number;
  usableBytes: number;
  memAvailableBytes: number;
  gttUsedBytes: number | null;
  /** /proc/pressure/memory "full avg10", percent. */
  psiFullAvg10: number | null;
  oomKill: number | null;
}

export interface ProtectedUnitState {
  unit: string;
  activeState: string;
  mainPid: string;
  restarts: string;
  memoryLimits: string;
}

export interface GateBDeps {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  readSample(): Promise<HostSample>;
  readProtected(): Promise<ProtectedUnitState[]>;
  /** Models llama-swap reports, with their state. */
  running(signal: AbortSignal): Promise<Array<{ model: string; state: string }>>;
  /** One-token completion that makes llama-swap load `model`; resolves when it answers. */
  warm(model: string, signal: AbortSignal): Promise<{ ok: boolean; status: number }>;
  /** Unload every model and wait until /running is empty. */
  unloadAll(signal: AbortSignal): Promise<void>;
  /** Raw numeric samples stay on the box. */
  writeSample(sample: HostSample): void;
  log(message: string): void;
}

export interface LoadResult {
  step: GateBStep;
  model: string;
  startedAt: string;
  loadMs: number;
  status: number;
  ok: boolean;
  baselineUsableBytes: number;
  minUsableBytes: number;
  afterUnloadUsableBytes: number | null;
  maxGttUsedBytes: number | null;
  maxPsiFullAvg10: number | null;
  /** Models that were no longer resident after the partner loaded (pair steps only). */
  evicted?: string[];
  /** Time from the partner's request until usable memory was back at the partner-free level. */
  partnerLoadMs?: number;
}

export interface GateBOutcome {
  results: LoadResult[];
  aborted: string | null;
  protectedBefore: ProtectedUnitState[];
  protectedAfter: ProtectedUnitState[] | null;
  oomBefore: number | null;
  oomAfter: number | null;
}

export class GateBAbort extends Error {}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function sameProtected(a: ProtectedUnitState[], b: ProtectedUnitState[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((unit) => {
    const other = b.find((x) => x.unit === unit.unit);
    return other !== undefined && other.activeState === unit.activeState && other.mainPid === unit.mainPid
      && other.restarts === unit.restarts && other.memoryLimits === unit.memoryLimits;
  });
}

/**
 * Background sampler: every 100 ms one host sample, checked against the stop rules. The first
 * violation aborts the run; samples are kept in a window for the measurement in progress.
 */
class Sampler {
  private stopped = false;
  private readonly window: HostSample[] = [];
  private loop: Promise<void> | null = null;
  violation: string | null = null;

  constructor(private readonly deps: GateBDeps, private readonly oomStart: number | null, private readonly onViolation: (reason: string) => void) {}

  start(signal: AbortSignal): void {
    this.loop = (async () => {
      while (!this.stopped && !signal.aborted) {
        let sample: HostSample;
        try {
          sample = await this.deps.readSample();
        } catch {
          this.violate("host memory sample unreadable");
          return;
        }
        this.deps.writeSample(sample);
        this.window.push(sample);
        if (sample.usableBytes < GATE_B_LIMITS.minUsableBytes) this.violate("usable memory fell below 8 GiB");
        if (sample.oomKill === null || this.oomStart === null) this.violate("oom_kill counter unreadable");
        else if (sample.oomKill > this.oomStart) this.violate("oom_kill counter increased");
        try {
          await this.deps.sleep(GATE_B_LIMITS.sampleIntervalMs, signal);
        } catch {
          return;
        }
      }
    })();
  }

  private violate(reason: string): void {
    if (this.violation !== null) return;
    this.violation = reason;
    this.onViolation(reason);
  }

  /** Samples taken since the last mark. */
  since(t: number): HostSample[] {
    return this.window.filter((s) => s.t >= t);
  }

  /** Drop samples older than `t` so a long run keeps bounded memory. */
  trim(t: number): void {
    let i = 0;
    while (i < this.window.length && this.window[i]!.t < t) i += 1;
    this.window.splice(0, i);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop;
  }
}

/**
 * Run the plan. The caller holds the exclusive maintenance window for the whole call and restores
 * the residents afterwards. Every exit path, aborts included, unloads everything before returning.
 */
export async function runGateB(plan: GateBPlan, deps: GateBDeps, outer: AbortSignal): Promise<GateBOutcome> {
  const controller = new AbortController();
  const signal = AbortSignal.any([outer, controller.signal]);
  const abort = (reason: string): void => { if (!controller.signal.aborted) controller.abort(new GateBAbort(reason)); };
  const startedAt = deps.now();
  const results: LoadResult[] = [];
  let aborted: string | null = null;

  const protectedBefore = await deps.readProtected();
  const first = await deps.readSample();
  const oomBefore = first.oomKill;
  if (oomBefore === null) throw new GateBAbort("oom_kill counter unreadable before start");

  const sampler = new Sampler(deps, oomBefore, abort);
  const overall = setTimeout(() => abort("the 3 hour window ceiling was reached"), Math.max(0, GATE_B_LIMITS.maxWindowMs - (deps.now() - startedAt)));
  overall.unref?.();
  const allowed = new Set(plan.roster);

  const checkResidents = async (expected: ReadonlySet<string>): Promise<void> => {
    const rows = await deps.running(signal);
    const unexpected = rows.filter((r) => !expected.has(r.model));
    if (unexpected.some((r) => !allowed.has(r.model))) throw new GateBAbort("a model outside the plan became resident");
    if (unexpected.length > 0) throw new GateBAbort("a model the step did not load became resident");
  };

  const checkProtected = async (): Promise<void> => {
    if (!sameProtected(protectedBefore, await deps.readProtected())) throw new GateBAbort("a protected service changed (PID, restarts or memory limits)");
  };

  const baseline = async (): Promise<number> => {
    const mark = deps.now();
    await deps.sleep(GATE_B_LIMITS.baselineMs, signal);
    const window = sampler.since(mark).map((s) => s.usableBytes);
    if (window.length === 0) throw new GateBAbort("no samples during the baseline");
    return median(window);
  };

  const warm = async (model: string): Promise<{ ok: boolean; status: number; ms: number }> => {
    const t0 = deps.now();
    const timeout = AbortSignal.timeout(GATE_B_LIMITS.loadTimeoutMs);
    try {
      const answer = await deps.warm(model, AbortSignal.any([signal, timeout]));
      return { ...answer, ms: deps.now() - t0 };
    } catch (err) {
      if (timeout.aborted) throw new GateBAbort("a load took longer than 15 minutes");
      throw err;
    }
  };

  const measure = async (step: GateBStep): Promise<LoadResult> => {
    await deps.unloadAll(signal);
    await checkResidents(new Set());
    const base = await baseline();
    const loadStart = deps.now();
    const first = await warm(step.model);
    await checkResidents(new Set([step.model]));
    let evicted: string[] | undefined;
    let partnerLoadMs: number | undefined;
    if (step.kind === "pair") {
      await deps.sleep(GATE_B_LIMITS.holdMs, signal);
      const second = await warm(step.partner);
      partnerLoadMs = second.ms;
      const rows = await deps.running(signal);
      evicted = rows.some((r) => r.model === step.model) ? [] : [step.model];
      await checkResidents(new Set([step.model, step.partner]));
    }
    await deps.sleep(GATE_B_LIMITS.holdMs, signal);
    const loaded = sampler.since(loadStart);
    const unloadStart = deps.now();
    await deps.unloadAll(signal);
    await deps.sleep(GATE_B_LIMITS.holdMs, signal);
    const after = sampler.since(unloadStart + GATE_B_LIMITS.holdMs / 2).map((s) => s.usableBytes);
    const gtt = loaded.map((s) => s.gttUsedBytes).filter((v): v is number => v !== null);
    const psi = loaded.map((s) => s.psiFullAvg10).filter((v): v is number => v !== null);
    sampler.trim(unloadStart);
    await checkProtected();
    return {
      step,
      model: step.model,
      startedAt: new Date(loadStart).toISOString(),
      loadMs: first.ms,
      status: first.status,
      ok: first.ok,
      baselineUsableBytes: base,
      minUsableBytes: Math.min(...loaded.map((s) => s.usableBytes)),
      afterUnloadUsableBytes: after.length === 0 ? null : median(after),
      maxGttUsedBytes: gtt.length === 0 ? null : Math.max(...gtt),
      maxPsiFullAvg10: psi.length === 0 ? null : Math.max(...psi),
      ...(evicted !== undefined ? { evicted, partnerLoadMs } : {}),
    };
  };

  sampler.start(signal);
  try {
    for (const step of plan.steps) {
      signal.throwIfAborted();
      deps.log(`step ${results.length + 1}/${plan.steps.length}: ${step.kind} ${step.model}${step.kind === "pair" ? ` -> ${step.partner}` : ""}`);
      results.push(await measure(step));
    }
  } catch (err) {
    const reason = controller.signal.reason instanceof GateBAbort ? controller.signal.reason.message
      : err instanceof GateBAbort ? err.message
      : outer.aborted ? "the maintenance window is ending"
      : "the run failed";
    aborted = reason;
    deps.log(`aborted: ${reason}`);
  } finally {
    clearTimeout(overall);
    await sampler.stop();
  }

  // Cleanup runs on its own signal: an abort above must not skip the unload.
  const cleanup = AbortSignal.timeout(5 * 60_000);
  let protectedAfter: ProtectedUnitState[] | null = null;
  let oomAfter: number | null = null;
  try {
    await deps.unloadAll(cleanup);
  } catch {
    aborted ??= "cleanup could not unload every model";
  }
  try {
    protectedAfter = await deps.readProtected();
    oomAfter = (await deps.readSample()).oomKill;
    if (!sameProtected(protectedBefore, protectedAfter)) aborted ??= "a protected service changed (PID, restarts or memory limits)";
    if (oomAfter === null || oomAfter > oomBefore) aborted ??= "oom_kill counter increased or became unreadable";
  } catch {
    aborted ??= "post-run state could not be read";
  }
  return { results, aborted, protectedBefore, protectedAfter, oomBefore, oomAfter };
}

export interface ModelCalibration {
  model: string;
  loads: number;
  maxDropGiB: number;
  minReclaimGiB: number | null;
  proposedPeakGiB: number;
  proposedReclaimGiB: number | null;
  maxGttGiB: number | null;
}

/**
 * Gate A rule (INFER-558): peak = ceil(drop + max(15 %, 2 GiB)); reclaim = floor(0.85 x min(reclaim,
 * drop)). Pair steps count only for the first model, whose load had nothing else resident.
 */
export function analyseGateB(results: readonly LoadResult[]): ModelCalibration[] {
  const by = new Map<string, LoadResult[]>();
  for (const r of results) {
    if (!r.ok) continue;
    const list = by.get(r.model) ?? [];
    list.push(r);
    by.set(r.model, list);
  }
  const out: ModelCalibration[] = [];
  for (const [model, list] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
    const drops = list.map((r) => Math.max(0, r.baselineUsableBytes - r.minUsableBytes));
    const reclaims = list
      .filter((r) => r.afterUnloadUsableBytes !== null)
      .map((r) => Math.max(0, r.afterUnloadUsableBytes! - r.minUsableBytes));
    const drop = Math.max(...drops) / GIB;
    const reclaim = reclaims.length === 0 ? null : Math.min(...reclaims) / GIB;
    const gtt = list.map((r) => r.maxGttUsedBytes).filter((v): v is number => v !== null);
    out.push({
      model,
      loads: list.length,
      maxDropGiB: Math.round(drop * 100) / 100,
      minReclaimGiB: reclaim === null ? null : Math.round(reclaim * 100) / 100,
      proposedPeakGiB: Math.ceil(drop + Math.max(0.15 * drop, 2)),
      proposedReclaimGiB: reclaim === null ? null : Math.floor(0.85 * Math.min(reclaim, drop)),
      maxGttGiB: gtt.length === 0 ? null : Math.round((Math.max(...gtt) / GIB) * 100) / 100,
    });
  }
  return out;
}

/** Markdown table of the aggregates for INFER-352 (numbers and roster ids only). */
export function renderGateB(calibration: readonly ModelCalibration[], aborted: string | null): string {
  const lines = [
    "## Gate B calibration (shadow evidence; budgets change only by a separate owner decision)",
    "",
    aborted === null ? "Run completed." : `Run aborted: ${aborted}.`,
    "",
    "| Model | Loads | Max drop GiB | Min reclaim GiB | Proposed peak GiB | Proposed reclaim GiB | Max GTT GiB |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...calibration.map((c) => `| ${c.model} | ${c.loads} | ${c.maxDropGiB} | ${c.minReclaimGiB ?? "-"} | ${c.proposedPeakGiB} | ${c.proposedReclaimGiB ?? "-"} | ${c.maxGttGiB ?? "-"} |`),
  ];
  return `${lines.join("\n")}\n`;
}

/** Parse one /proc/meminfo + PSI + vmstat reading into a sample. */
export function parseHostSample(t: number, meminfo: string, psi: string | null, vmstat: string | null, gtt: number | null): HostSample {
  const kib = (key: string): number | null => {
    const m = new RegExp(`^${key}:\\s+([0-9]+) kB$`, "m").exec(meminfo);
    return m === null ? null : Number(m[1]) * 1024;
  };
  const available = kib("MemAvailable");
  if (available === null) throw new Error("MemAvailable missing");
  const cma = kib("CmaFree") ?? 0;
  const full = psi === null ? null : /^full avg10=([0-9.]+)/m.exec(psi);
  const oom = vmstat === null ? null : /^oom_kill ([0-9]+)$/m.exec(vmstat);
  return {
    t,
    usableBytes: Math.max(0, available - cma),
    memAvailableBytes: available,
    gttUsedBytes: gtt,
    psiFullAvg10: full === null ? null : Number(full[1]),
    oomKill: oom === null ? null : Number(oom[1]),
  };
}
