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

export const DEFAULT_BIG_MODELS = ["qwen3-coder-next-80b", "gpt-oss-120b"] as const;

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
 *
 * `only` (INFER-690) replaces both default groups: five cycles of each named model and nothing
 * else. Without it a model whose declared budget is an estimate could never be measured, because
 * the default plan skips every budgeted model outside the big three. A named model must have a
 * budget, since that is what the headroom checks go by.
 */
export function buildGateBPlan(input: {
  roster: Iterable<string>;
  budgeted: ReadonlySet<string>;
  big?: readonly string[];
  only?: readonly string[];
  pairs?: ReadonlyArray<readonly [string, string]>;
}): GateBPlan {
  const roster = [...new Set(input.roster)].sort();
  for (const model of roster) if (!MODEL_ID.test(model)) throw new Error("the roster holds a model id of an unexpected shape");
  const inRoster = new Set(roster);
  if (input.only !== undefined) {
    if (input.only.length === 0 || new Set(input.only).size !== input.only.length) throw new Error("the chosen models must be named once each");
    for (const model of input.only) {
      if (!inRoster.has(model)) throw new Error(`chosen model ${model} is not in the live roster`);
      if (!input.budgeted.has(model)) throw new Error(`chosen model ${model} has no declared budget; the default plan measures it`);
    }
  }
  const big = [...(input.only ?? input.big ?? DEFAULT_BIG_MODELS)];
  for (const model of big) if (!inRoster.has(model)) throw new Error(`big model ${model} is not in the live roster`);
  const pairs = (input.pairs ?? []).map(([a, b]) => [a, b] as [string, string]);
  if (pairs.length > GATE_B_LIMITS.maxPairs) throw new Error(`at most ${GATE_B_LIMITS.maxPairs} pairwise swaps are approved`);
  for (const [a, b] of pairs) {
    if (!inRoster.has(a) || !inRoster.has(b)) throw new Error(`pair ${a}:${b} is not in the live roster`);
    if (a === b) throw new Error("a pair needs two different models");
  }
  const unbudgeted = roster.filter((model) => !input.budgeted.has(model));
  const steps: GateBStep[] = [
    ...(input.only !== undefined ? [] : unbudgeted).map((model) => ({ kind: "unbudgeted" as const, model })),
    ...big.flatMap((model) => Array.from({ length: GATE_B_LIMITS.bigModelCycles }, (_, i) => ({ kind: "cycle" as const, model, cycle: i + 1 }))),
    ...pairs.map(([model, partner]) => ({ kind: "pair" as const, model, partner })),
  ];
  const loads = steps.reduce((n, step) => n + (step.kind === "pair" ? 2 : 1), 0);
  // One load stays reserved for restoring the model that was resident when the window opened.
  if (loads > GATE_B_LIMITS.maxLoads - 1) throw new Error(`the plan needs ${loads} loads; the envelope allows ${GATE_B_LIMITS.maxLoads - 1} plus one restoration`);
  return { roster, unbudgeted, big, pairs, steps, loads };
}

/**
 * Usable host memory the plan's largest declared load needs, plus the 8 GiB floor. A pair counts
 * both budgets, because the first model may stay resident while the second loads, unless the
 * roster proves llama-swap evicts before it loads (`evictsBeforeLoad`: a config without groups
 * runs one model at a time); then the larger of the two is the peak (INFER-624). Models without
 * a budget count 0 here; the floor still stops them during the run.
 *
 * Why (INFER-558, 2026-12-12): the run started with 38.9 GiB usable, measured three small models,
 * then hit the floor on the 59 GiB qwen3-coder-next-80b. A plan that cannot fit should be refused
 * before the window fences the box, not stopped mid-run with the window held to its TTL.
 */
function gib(bytes: number): string {
  return (Math.round((bytes / GIB) * 10) / 10).toFixed(1);
}

/** Declared peak of one step, without the floor (see requiredUsableBytes). */
export function stepRequiredBytes(step: GateBStep, budgets: ReadonlyMap<string, number>, evictsBeforeLoad = false): number {
  if (step.kind === "unbudgeted") return 0;
  const own = budgets.get(step.model) ?? 0;
  if (step.kind === "cycle") return own;
  const partner = budgets.get(step.partner) ?? 0;
  return evictsBeforeLoad ? Math.max(own, partner) : own + partner;
}

export function requiredUsableBytes(plan: GateBPlan, budgets: ReadonlyMap<string, number>, evictsBeforeLoad = false): number {
  let largest = 0;
  for (const step of plan.steps) largest = Math.max(largest, stepRequiredBytes(step, budgets, evictsBeforeLoad));
  return largest + GATE_B_LIMITS.minUsableBytes;
}

/**
 * True when the llama-swap config defines no `groups:`, `matrix:` or `routing:` (INFER-746), so every model is in the default swap group
 * and llama-swap stops the running model before it starts the next one.
 */
export function rosterEvictsBeforeLoad(configText: string): boolean {
  // Fails closed (pair = sum) unless a block-YAML config with a top-level `models:` key positively
  // shows none of those keys: a key-only roster snapshot, flow/JSON style, or a quoted key does not
  // prove one-model-at-a-time (INFER-624, agy r1).
  const text = configText.replace(/^\uFEFF/, "");
  // Flow/JSON style (after leading comments), and top-level merge, complex, alias, tagged, anchored
  // or directive/document lines can add a `groups` key this line scan cannot see.
  if (/^[{[]/.test(text.replace(/^(\s*(#[^\n]*)?\n)*\s*/, ""))) return false;
  if (/^(<<|\?|\*|!|&|%|---)/m.test(text)) return false;
  if (/^"(?:[^"\\]|\\.)*\\(?:[^"\\]|\\.)*"\s*:/m.test(text)) return false; // escaped quoted key
  if (!/^models\s*:\s*(#.*)?$/m.test(text)) return false;
  return !/^["']?(?:groups|matrix|routing)["']?\s*:/m.test(text);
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
  /**
   * Proves the exclusive window opened for this run is still the active one. Throws when it is not
   * or when that cannot be proved. Called before every backend mutation and every two seconds.
   */
  checkWindow(signal: AbortSignal): Promise<void>;
  /** Models llama-swap reports, with their state. */
  running(signal: AbortSignal): Promise<Array<{ model: string; state: string }>>;
  /** One-token completion that makes llama-swap load `model`; resolves after the whole answer. */
  warm(model: string, signal: AbortSignal): Promise<{ ok: boolean; status: number }>;
  /**
   * Unload every model and resolve only once /running is proven empty. Every snapshot read on the
   * way must hold only models in `mayHold`; anything else is a stop rule.
   */
  unloadAll(signal: AbortSignal, mayHold: ReadonlySet<string>): Promise<void>;
  /** Raw numeric samples stay on the box. */
  writeSample(sample: HostSample): void;
  log(message: string): void;
}

export interface GateBRunOptions {
  /** The single model that was ready when the window opened, restored at the end; null for none. */
  prior: string | null;
  /** Absolute time by which recovery (unload, restore, verification) must be finished. */
  recoveryDeadlineAt: number;
  /**
   * Readings taken before the window opened. They stay the safety baseline: a change while the
   * window opened (an OOM kill, a protected-service restart) stops the run before any mutation.
   */
  baseline?: { protectedUnits: ProtectedUnitState[]; oomKill: number };
  /**
   * Usable memory the run needs (requiredUsableBytes, raised to the prior's own reload). Without
   * it covered by usable memory plus the prior's declared reclaim, the run aborts before its first
   * step; recovery and the final checks then decide whether the window may be released.
   */
  headroom?: {
    requiredBytes: number;
    priorReclaimBytes: number;
    /**
     * Declared budgets: when given, each step is also checked against the usable memory measured
     * after its unload, right before its load, so a dip after the opening check stops the run
     * before a load that no longer fits (INFER-624).
     */
    budgets?: ReadonlyMap<string, number>;
    evictsBeforeLoad?: boolean;
    /** Declared reclaim per model: credited to a pair's partner only when the roster evicts first. */
    reclaim?: ReadonlyMap<string, number>;
  };
}

export interface LoadResult {
  step: GateBStep;
  model: string;
  startedAt: string;
  loadMs: number;
  status: number;
  ok: boolean;
  baselineUsableBytes: number;
  /** Lowest usable memory from the load request until the settled hold (or the partner request). */
  minUsableBytes: number;
  /** Median usable memory over the settled hold just before the unload. */
  settledUsableBytes: number | null;
  /** Median usable memory over the hold after /running was proven empty. */
  afterUnloadUsableBytes: number | null;
  maxGttUsedBytes: number | null;
  maxPsiFullAvg10: number | null;
  /** Pair steps: the partner's answer, and whether the first model was gone after it loaded. */
  partner?: { model: string; status: number; ok: boolean; loadMs: number; firstEvicted: boolean };
}

export interface GateBRecovery {
  attempted: boolean;
  /** True when /running proved the opening residency again (the prior model ready, or nothing). */
  verified: boolean;
  error: string | null;
}

export interface GateBOutcome {
  results: LoadResult[];
  aborted: string | null;
  /** True when the abort came from a host-safety rule; the prior model is then not reloaded. */
  safetyStop: boolean;
  recovery: GateBRecovery;
  /** The window may be released only when this is true; otherwise it is held until server expiry. */
  safeToRelease: boolean;
  loadsUsed: number;
  protectedBefore: ProtectedUnitState[];
  protectedAfter: ProtectedUnitState[] | null;
  oomBefore: number | null;
  oomAfter: number | null;
}

/** A stop rule. `safety` marks host-safety stops (OOM, memory floor, protected units, residency, window). */
export class GateBAbort extends Error {
  constructor(message: string, readonly safety = true) {
    super(message);
  }
}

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
 * Content-free text for an error: our own stop rules keep their message; anything else is reduced
 * to its class and code so a response excerpt, header value or key can never reach a log.
 */
export function errorText(err: unknown): string {
  if (err instanceof GateBAbort) return err.message;
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code ?? (err.cause as { code?: unknown } | undefined)?.code;
    return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? `${err.name} ${code}` : err.name;
  }
  return "non-error failure";
}

/** Resolve `promise` or reject with a stop rule once `ms` passes; the timer never outlives it. */
export function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new GateBAbort(`${what} did not finish in time`)), Math.max(0, ms));
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Background watch: a host sample every 100 ms (memory floor, oom_kill), the window every 2 s and
 * the protected units every 10 s. Any failure, including a sample that cannot be read or written,
 * is reported once through `onViolation`, which the run points at the phase it is in.
 */
class Watch {
  private stopped = false;
  private readonly samples: HostSample[] = [];
  private loops: Array<Promise<void>> = [];
  violation: string | null = null;
  /** Latched separately from `violation`, so a later window failure is never hidden by an earlier stop. */
  windowFailed = false;
  onViolation: (reason: string) => void = () => {};
  /** Set once the run has its protected-unit baseline; the unit loop waits for it. */
  protectedBefore: ProtectedUnitState[] | null = null;

  constructor(
    private readonly deps: GateBDeps,
    private readonly oomStart: number,
  ) {}

  start(signal: AbortSignal): void {
    const every = async (ms: number, body: () => Promise<void>): Promise<void> => {
      while (!this.stopped && !signal.aborted) {
        try {
          await body();
        } catch (err) {
          this.violate(err instanceof GateBAbort ? err.message : `host watch failed: ${errorText(err)}`);
          return;
        }
        try {
          await this.deps.sleep(ms, signal);
        } catch {
          return;
        }
      }
    };
    this.loops = [
      every(GATE_B_LIMITS.sampleIntervalMs, async () => {
        const sample = await within(this.deps.readSample(), 2_000, "a host sample");
        this.deps.writeSample(sample);
        this.samples.push(sample);
        if (sample.usableBytes < GATE_B_LIMITS.minUsableBytes) throw new GateBAbort("usable memory fell below 8 GiB");
        if (sample.oomKill === null) throw new GateBAbort("oom_kill counter unreadable");
        if (sample.oomKill > this.oomStart) throw new GateBAbort("oom_kill counter increased");
      }),
      every(2_000, async () => {
        try {
          await within(this.deps.checkWindow(signal), 6_000, "the window check");
        } catch (err) {
          if (signal.aborted) return;
          this.windowFailed = true;
          throw new GateBAbort(`the exclusive maintenance window could not be proved: ${errorText(err)}`);
        }
      }),
      every(10_000, async () => {
        if (this.protectedBefore === null) return;
        if (!sameProtected(this.protectedBefore, await within(this.deps.readProtected(), 30_000, "the protected-unit scan"))) {
          throw new GateBAbort("a protected service changed (state, PID, restarts or memory limits)");
        }
      }),
    ];
  }

  private violate(reason: string): void {
    if (this.violation !== null) return;
    this.violation = reason;
    this.onViolation(reason);
  }

  since(t: number): HostSample[] {
    return this.samples.filter((s) => s.t >= t);
  }

  between(a: number, b: number): HostSample[] {
    return this.samples.filter((s) => s.t >= a && s.t < b);
  }

  trim(t: number): void {
    let i = 0;
    while (i < this.samples.length && this.samples[i]!.t < t) i += 1;
    this.samples.splice(0, i);
  }

  /** Stop the loops; a read still pending after `ms` is abandoned (and reported) rather than awaited. */
  async stop(ms: number): Promise<boolean> {
    this.stopped = true;
    try {
      await within(Promise.all(this.loops), ms, "stopping the host watch");
      return true;
    } catch {
      return false;
    }
  }

  /** The newest sample, for the final check. */
  latest(): HostSample | null {
    return this.samples.at(-1) ?? null;
  }
}

/**
 * Run the plan inside an exclusive maintenance window the caller holds, then restore the opening
 * residency. Every exit path unloads what the run loaded, unless residency cannot be explained, in
 * which case nothing more is touched. The prior model is reloaded only when no host-safety rule
 * fired, and the watch stays active through that reload. `safeToRelease` is true only when the
 * last checks before return (host sample, protected units, oom_kill, then /running) all hold.
 */
export async function runGateB(plan: GateBPlan, deps: GateBDeps, outer: AbortSignal, options: GateBRunOptions): Promise<GateBOutcome> {
  const work = new AbortController();
  const signal = AbortSignal.any([outer, work.signal]);
  const stop = (reason: string, safety: boolean): void => {
    if (!work.signal.aborted) work.abort(new GateBAbort(reason, safety));
  };
  const startedAt = deps.now();
  /** Once the window cannot be proved, no further backend request of any kind is sent. */
  let windowLost = false;
  let watchRef: { windowFailed: boolean } | null = null;
  const lost = (): boolean => windowLost || watchRef?.windowFailed === true;
  const results: LoadResult[] = [];
  let aborted: string | null = null;
  let safetyStop = false;
  let loadsUsed = 0;
  const allowed = new Set(plan.roster);
  const untouched: GateBRecovery = { attempted: false, verified: true, error: null };
  const recovery: GateBRecovery = { attempted: false, verified: false, error: null };
  const early = (extra: Partial<GateBOutcome>): GateBOutcome => ({
    results, aborted, safetyStop: true, recovery: untouched, safeToRelease: false, loadsUsed,
    protectedBefore: [], protectedAfter: null, oomBefore: null, oomAfter: null, ...extra,
  });

  // Preflight: nothing is mutated until every starting condition holds.
  if (options.prior !== null && !allowed.has(options.prior)) {
    return early({ aborted: "the resident at opening is not in the roster" });
  }
  if (plan.loads + (options.prior === null ? 0 : 1) > GATE_B_LIMITS.maxLoads) {
    return early({ aborted: "the plan plus restoration exceeds the load ceiling", safetyStop: false, safeToRelease: true });
  }
  // The host sampler starts first, so no dip between the preflight reads escapes the stop rules.
  let first: HostSample;
  try {
    first = await within(deps.readSample(), 2_000, "a host sample");
  } catch (err) {
    return early({ aborted: `preflight failed: ${errorText(err)}` });
  }
  const oomBaseline = options.baseline?.oomKill ?? first.oomKill;
  if (first.oomKill === null || oomBaseline === null) return early({ aborted: "oom_kill counter unreadable before start" });
  const oomBefore = oomBaseline;
  const watch = new Watch(deps, oomBefore);
  watchRef = watch;
  watch.onViolation = (reason) => stop(reason, true);
  const watchStop = new AbortController();
  watch.start(watchStop.signal);
  const refuse = async (reason: string, extra: Partial<GateBOutcome> = {}): Promise<GateBOutcome> => {
    watchStop.abort();
    await watch.stop(10_000);
    return early({ aborted: reason, oomBefore, ...extra });
  };
  let protectedBefore: ProtectedUnitState[];
  try {
    protectedBefore = await within(deps.readProtected(), 30_000, "the protected-unit scan");
  } catch (err) {
    return refuse(`preflight failed: ${errorText(err)}`);
  }
  watch.protectedBefore = protectedBefore;
  const hostProblem =
    protectedBefore.some((u) => u.activeState !== "active") ? "a protected service is not active"
    : options.baseline !== undefined && !sameProtected(options.baseline.protectedUnits, protectedBefore) ? "a protected service changed while the window opened"
    : first.oomKill > oomBaseline ? "oom_kill counter increased while the window opened"
    : first.usableBytes < GATE_B_LIMITS.minUsableBytes ? "usable memory is below 8 GiB before start"
    : null;
  if (hostProblem !== null) return refuse(hostProblem, { protectedBefore });
  let openingProblem: string | null = null;
  try {
    const openingRows = await deps.running(signal);
    if (openingRows.length !== (options.prior === null ? 0 : 1) || (options.prior !== null && (openingRows[0]!.model !== options.prior || openingRows[0]!.state !== "ready"))) {
      openingProblem = "llama-swap residency differs from the opening snapshot";
    }
    await within(deps.checkWindow(signal), 6_000, "the window check");
  } catch (err) {
    openingProblem ??= `preflight failed: ${errorText(err)}`;
  }
  openingProblem ??= watch.violation;
  // Nothing was touched, but the opening residency is not proven, so it is not reported verified.
  if (openingProblem !== null) return refuse(openingProblem, { protectedBefore, recovery: { attempted: false, verified: false, error: null } });

  const overall = setTimeout(() => stop("the 3 hour window ceiling was reached", false), Math.max(0, GATE_B_LIMITS.maxWindowMs - (deps.now() - startedAt)));
  (overall as { unref?: () => void }).unref?.();

  /** What /running may hold: the models the run believes resident plus a load in flight. */
  let resident: Set<string> = new Set(options.prior === null ? [] : [options.prior]);
  let inFlight: string | null = null;

  /** A /running snapshot must hold exactly `expected`, all ready. */
  const checkRows = (rows: Array<{ model: string; state: string }>, expected: ReadonlySet<string>): void => {
    if (rows.some((r) => !allowed.has(r.model))) throw new GateBAbort("a model outside the plan became resident");
    const names = new Set(rows.map((r) => r.model));
    if (rows.length !== names.size || names.size !== expected.size || [...expected].some((m) => !names.has(m))) {
      throw new GateBAbort("llama-swap residency differs from what the step expects");
    }
    if (rows.some((r) => r.state !== "ready")) throw new GateBAbort("a resident model is not ready");
  };
  const expectExactly = async (expected: ReadonlySet<string>, s: AbortSignal): Promise<void> => {
    if (lost()) throw new GateBAbort("the exclusive maintenance window was lost earlier");
    checkRows(await deps.running(s), expected);
  };

  /**
   * Every backend mutation first scans the protected units, then proves the window as the very last
   * step before dispatch. Any failure to prove either is a safety stop.
   */
  const guard = async (s: AbortSignal, beforeWindowProof?: () => Promise<void>): Promise<void> => {
    let units: ProtectedUnitState[];
    try {
      units = await within(deps.readProtected(), 30_000, "the protected-unit scan");
    } catch (err) {
      throw new GateBAbort(`the protected units could not be read: ${errorText(err)}`);
    }
    if (!sameProtected(protectedBefore, units)) throw new GateBAbort("a protected service changed (state, PID, restarts or memory limits)");
    // A headroom check runs after the (up to 30 s) scan, so its reading is current at dispatch;
    // the window proof stays the last step (INFER-624, Codex range review).
    if (beforeWindowProof !== undefined) await beforeWindowProof();
    if (lost()) throw new GateBAbort("the exclusive maintenance window was lost earlier");
    try {
      await within(deps.checkWindow(s), 6_000, "the window check");
    } catch (err) {
      windowLost = true;
      throw new GateBAbort(`the exclusive maintenance window could not be proved: ${errorText(err)}`);
    }
  };

  const warm = async (
    model: string, s: AbortSignal, timeoutMs: number, beforeWindowProof?: () => Promise<void>,
  ): Promise<{ ok: boolean; status: number; ms: number; t0: number }> => {
    if (loadsUsed + 1 > GATE_B_LIMITS.maxLoads) throw new GateBAbort("the load ceiling was reached", false);
    await guard(s, beforeWindowProof);
    loadsUsed += 1;
    inFlight = model;
    const t0 = deps.now();
    const m0 = performance.now();
    const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
    let answer: { ok: boolean; status: number };
    try {
      answer = await deps.warm(model, AbortSignal.any([s, timeout]));
    } catch (err) {
      if (timeout.aborted) throw new GateBAbort("a load took longer than its deadline", false);
      throw err;
    }
    const ms = Math.max(deps.now() - t0, performance.now() - m0);
    // A late answer is not a success, even when the abort timer has not fired yet.
    if (timeout.aborted || ms > timeoutMs) throw new GateBAbort("a load took longer than its deadline", false);
    return { ...answer, ms, t0 };
  };

  const unload = async (s: AbortSignal): Promise<void> => {
    await guard(s);
    await deps.unloadAll(s, new Set([...resident, ...(inFlight === null ? [] : [inFlight])]));
    resident = new Set();
    inFlight = null;
  };

  const hold = async (): Promise<number> => {
    const mark = deps.now();
    await deps.sleep(GATE_B_LIMITS.holdMs, signal);
    const window = watch.since(mark).map((x) => x.usableBytes);
    if (window.length === 0) throw new GateBAbort("no host samples during a hold");
    return median(window);
  };

  // A fresh host reading for a headroom decision. It is a safety reading like the watch: a failed
  // read, the floor or a new OOM kill stops the run as a safety stop (INFER-624, agy r1).
  const freshUsable = async (): Promise<number> => {
    let x: HostSample;
    try {
      x = await within(deps.readSample(), 2_000, "a host sample");
    } catch (err) {
      throw new GateBAbort(`host sample failed: ${errorText(err)}`);
    }
    if (x.oomKill === null || x.oomKill > oomBefore) throw new GateBAbort("the oom_kill counter changed or became unreadable");
    if (x.usableBytes < GATE_B_LIMITS.minUsableBytes) throw new GateBAbort("usable memory fell below 8 GiB");
    return x.usableBytes;
  };

  const measure = async (step: GateBStep): Promise<LoadResult> => {
    // The previous state must still hold before anything is unloaded, so an arrival is never erased unseen.
    await expectExactly(resident, signal);
    await unload(signal);
    const base = await hold();
    await expectExactly(resident, signal);
    const budgets = options.headroom?.budgets;
    const firstFits = budgets === undefined ? undefined : async (): Promise<void> => {
      const need = stepRequiredBytes(step, budgets, options.headroom?.evictsBeforeLoad === true) + GATE_B_LIMITS.minUsableBytes;
      // The hold's median can hide a late drop: the lower of it and a reading taken now decides.
      const usable = Math.min(base, await freshUsable());
      if (usable < need) {
        throw new GateBAbort(`usable memory ${gib(usable)} GiB cannot fit ${step.model}${step.kind === "pair" ? ` -> ${step.partner}` : ""} now (needs ${gib(need)} GiB)`, false);
      }
    };
    const loaded = await warm(step.model, signal, GATE_B_LIMITS.loadTimeoutMs, firstFits);
    if (!loaded.ok) throw new GateBAbort(`loading ${step.model} failed (HTTP ${loaded.status})`, false);
    resident = new Set([step.model]);
    inFlight = null;
    await expectExactly(resident, signal);
    const settled = await hold();
    await expectExactly(resident, signal);
    const firstEnd = deps.now();
    let partner: LoadResult["partner"];
    if (step.kind === "pair") {
      const partnerFits = budgets === undefined ? undefined : async (): Promise<void> => {
        // The first model's load may have taken minutes: check the partner against memory now,
        // credited with the first model's reclaim only when the roster evicts it first.
        const credit = options.headroom?.evictsBeforeLoad === true ? (options.headroom.reclaim?.get(step.model) ?? 0) : 0;
        const usable = Math.min(settled, await freshUsable()) + credit;
        const need = (budgets.get(step.partner) ?? 0) + GATE_B_LIMITS.minUsableBytes;
        if (usable < need) throw new GateBAbort(`usable memory ${gib(usable)} GiB cannot fit ${step.partner} beside ${step.model} now (needs ${gib(need)} GiB)`, false);
      };
      const second = await warm(step.partner, signal, GATE_B_LIMITS.loadTimeoutMs, partnerFits);
      if (!second.ok) throw new GateBAbort(`loading ${step.partner} failed (HTTP ${second.status})`, false);
      const rows = await deps.running(signal);
      const firstEvicted = !rows.some((r) => r.model === step.model);
      resident = new Set(firstEvicted ? [step.partner] : [step.model, step.partner]);
      inFlight = null;
      checkRows(rows, resident);
      partner = { model: step.partner, status: second.status, ok: second.ok, loadMs: second.ms, firstEvicted };
      await hold();
      await expectExactly(resident, signal);
    }
    // The peak window starts at dispatch, after the guard, so its scan never counts as load.
    const peak = watch.between(loaded.t0, firstEnd);
    await expectExactly(resident, signal);
    await unload(signal);
    const after = await hold();
    await expectExactly(resident, signal);
    const gtt = peak.map((x) => x.gttUsedBytes).filter((v): v is number => v !== null);
    const psi = peak.map((x) => x.psiFullAvg10).filter((v): v is number => v !== null);
    watch.trim(deps.now() - GATE_B_LIMITS.holdMs);
    return {
      step,
      model: step.model,
      startedAt: new Date(loaded.t0).toISOString(),
      loadMs: loaded.ms,
      status: loaded.status,
      ok: loaded.ok,
      baselineUsableBytes: base,
      minUsableBytes: Math.min(...peak.map((x) => x.usableBytes)),
      settledUsableBytes: step.kind === "pair" ? null : settled,
      afterUnloadUsableBytes: step.kind === "pair" ? null : after,
      maxGttUsedBytes: gtt.length === 0 ? null : Math.max(...gtt),
      maxPsiFullAvg10: psi.length === 0 ? null : Math.max(...psi),
      ...(partner !== undefined ? { partner } : {}),
    };
  };

  let headroomRefused = false;
  try {
    // Headroom is judged only after the opening residency and window are proven, and as an
    // ordinary abort: recovery then preserves the untouched opening residency and the final
    // checks (residency, window, oom_kill, watch) decide whether the window may be released
    // (Codex r1 on #611).
    // A fresh sample, not the preflight one: memory may have dropped while the protected units and
    // the opening residency were checked (INFER-624).
    if (options.headroom !== undefined) {
      const usable = await freshUsable();
      if (usable + options.headroom.priorReclaimBytes < options.headroom.requiredBytes) {
        headroomRefused = true;
        throw new GateBAbort(
          `usable memory ${gib(usable + options.headroom.priorReclaimBytes)} GiB cannot fit the largest planned load (needs ${gib(options.headroom.requiredBytes)} GiB)`,
          false,
        );
      }
    }
    for (const step of plan.steps) {
      signal.throwIfAborted();
      deps.log(`step ${results.length + 1}/${plan.steps.length}: ${step.kind} ${step.model}${step.kind === "pair" ? ` -> ${step.partner}` : ""}`);
      results.push(await measure(step));
    }
  } catch (err) {
    const reason = work.signal.reason instanceof GateBAbort ? work.signal.reason
      : err instanceof GateBAbort ? err
      : outer.aborted ? new GateBAbort("the maintenance window is ending", false)
      : new GateBAbort(`the run failed: ${errorText(err)}`, false);
    aborted = reason.message;
    safetyStop = reason.safety;
    deps.log(`aborted: ${aborted}`);
  } finally {
    clearTimeout(overall);
  }

  // Recovery: bounded by one absolute deadline, watched, and stopped by any new safety violation.
  const recoveryAbort = new AbortController();
  watch.onViolation = (reason) => {
    if (/maintenance window/.test(reason)) windowLost = true;
    safetyStop = true;
    aborted ??= reason;
    recoveryAbort.abort(new GateBAbort(reason));
  };
  if (watch.violation !== null) safetyStop = true;
  const remaining = (): number => options.recoveryDeadlineAt - deps.now();
  const bounded = (ms: number): AbortSignal => AbortSignal.any([recoveryAbort.signal, AbortSignal.timeout(Math.max(1, Math.min(ms, remaining())))]);
  const opening = new Set(options.prior === null ? [] : [options.prior]);
  recovery.attempted = true;
  try {
    if (lost()) throw new GateBAbort("the window was lost; no backend request was sent after that");
    if (remaining() <= 0) throw new GateBAbort("no time left before the recovery deadline");
    // Only rows the run can explain may be unloaded; anything else is left for the owner.
    const rows = await within(deps.running(bounded(10_000)), Math.max(0, Math.min(10_000, remaining())), "reading residency");
    const explained = new Set([...resident, ...(inFlight === null ? [] : [inFlight])]);
    if (rows.some((r) => !explained.has(r.model))) {
      safetyStop = true;
      aborted ??= "llama-swap holds a model the run cannot explain";
      throw new GateBAbort("unexplained residency; nothing was unloaded");
    }
    // A load still marked in flight counts only if it is the prior model itself, now ready.
    const alreadyOpening = (inFlight === null || opening.has(inFlight)) && rows.length === opening.size
      && rows.every((r) => opening.has(r.model) && r.state === "ready");
    if (!alreadyOpening && headroomRefused) {
      // The run never mutated anything and judged the box too full to load; it must not start
      // reloading now. The changed residency is recorded and the window is held (Codex r2 on #611).
      safetyStop = true;
      throw new GateBAbort("residency changed after the headroom refusal; nothing was unloaded or loaded");
    }
    if (!alreadyOpening) {
      // An already-correct opening residency is preserved; otherwise unload, then reload the prior.
      await within(unload(bounded(5 * 60_000)), Math.max(0, Math.min(5 * 60_000, remaining())), "the recovery unload");
      // Never reload the prior into memory that no longer fits it, whatever stopped the run: the
      // window is then held for the owner (INFER-624). The reading is checked after the protected
      // scan and is a safety reading (OOM counter, floor), like every other headroom reading.
      let priorFits: (() => Promise<void>) | undefined;
      const prior = options.prior;
      const priorBudgets = options.headroom?.budgets;
      if (prior !== null && priorBudgets !== undefined) {
        // An unbudgeted prior is judged by the largest drop this run measured for it (its
        // unbudgeted step runs first); without one it is not reloaded (Claude review r2).
        const measured = results.filter((r) => r.model === prior)
          .map((r) => Math.max(0, r.baselineUsableBytes - r.minUsableBytes));
        const peak = priorBudgets.get(prior) ?? (measured.length > 0 ? Math.max(...measured) : null);
        // After a safety stop nothing is reloaded anyway; that reason is reported below (Claude r9).
        if (peak === null && !safetyStop) {
          throw new GateBAbort(`${prior} has no budget and no measurement from this run; it was not reloaded`, false);
        }
        if (peak !== null) priorFits = async () => {
          const usable = await freshUsable();
          const need = peak + GATE_B_LIMITS.minUsableBytes;
          if (usable < need) throw new GateBAbort(`usable memory ${gib(usable)} GiB cannot fit ${prior} (needs ${gib(need)} GiB); it was not reloaded`, false);
        };
      }
      if (options.prior !== null && !safetyStop) {
        const budget = Math.max(1, Math.min(8 * 60_000, remaining()));
        const restored = await within(warm(options.prior, bounded(budget), budget, priorFits), budget, "the restoration load");
        if (!restored.ok) throw new GateBAbort(`restoring ${options.prior} failed (HTTP ${restored.status})`);
        resident = new Set([options.prior]);
        inFlight = null;
      } else if (options.prior !== null) {
        throw new GateBAbort("the prior model was not reloaded after a safety stop");
      }
    } else {
      resident = new Set(opening);
    }
  } catch (err) {
    const cause = recoveryAbort.signal.aborted ? recoveryAbort.signal.reason : err;
    recovery.error = errorText(cause);
    if (cause instanceof GateBAbort && cause.safety) {
      safetyStop = true;
      aborted ??= cause.message;
    }
  }

  // Final checks with the watch still running, in this order; residency is the last backend read.
  let protectedAfter: ProtectedUnitState[] | null = null;
  let oomAfter: number | null = null;
  let finalOk = false;
  try {
    if (recovery.error !== null) throw new GateBAbort(recovery.error, false);
    if (remaining() <= 0) throw new GateBAbort("no time left for the final checks", false);
    const budget = (): number => Math.max(0, remaining());
    protectedAfter = await within(deps.readProtected(), Math.min(30_000, budget()), "the final protected-unit scan");
    if (!sameProtected(protectedBefore, protectedAfter)) throw new GateBAbort("a protected service changed by the end of the run");
    await within(expectExactly(opening, AbortSignal.timeout(Math.max(1, Math.min(10_000, budget())))), Math.min(10_000, budget()), "the final residency check");
    try {
      await within(deps.checkWindow(AbortSignal.timeout(Math.max(1, Math.min(6_000, budget())))), Math.min(6_000, budget()), "the final window check");
    } catch (err) {
      windowLost = true;
      throw new GateBAbort(`the exclusive maintenance window could not be proved: ${errorText(err)}`);
    }
    // The host sample is the last read, so nothing that happened during the scans above is missed.
    const sample = await within(deps.readSample(), Math.min(2_000, budget()), "the final host sample");
    oomAfter = sample.oomKill;
    if (oomAfter === null || oomAfter > oomBefore) throw new GateBAbort("the oom_kill counter changed by the end of the run");
    if (sample.usableBytes < GATE_B_LIMITS.minUsableBytes) throw new GateBAbort("usable memory was below 8 GiB at the end of the run");
    finalOk = true;
  } catch (err) {
    const reason = errorText(err);
    recovery.error ??= reason;
    if (err instanceof GateBAbort && err.safety) {
      safetyStop = true;
      aborted ??= reason;
    }
  }
  watchStop.abort();
  const watchStopped = await watch.stop(Math.max(0, Math.min(10_000, remaining())));
  if (!watchStopped) {
    safetyStop = true;
    aborted ??= "the host watch did not stop in time";
  }
  // The watch's latched result and the deadline are re-checked at the release decision itself.
  if (watch.violation !== null) {
    safetyStop = true;
    aborted ??= watch.violation;
  }
  const inTime = remaining() > 0;
  if (finalOk && !inTime) recovery.error ??= "the final checks finished after the recovery deadline";
  recovery.verified = finalOk && inTime && watch.violation === null;
  const safeToRelease = recovery.verified && !safetyStop && !lost();
  return { results, aborted, safetyStop, recovery, safeToRelease, loadsUsed, protectedBefore, protectedAfter, oomBefore, oomAfter };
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
 * drop)), where reclaim is settled-before-unload to settled-after-proven-empty. Pair steps are
 * reported separately and never feed a single-model budget.
 */
export function analyseGateB(results: readonly LoadResult[]): ModelCalibration[] {
  const by = new Map<string, LoadResult[]>();
  for (const r of results) {
    if (!r.ok || r.step.kind === "pair") continue;
    const list = by.get(r.model) ?? [];
    list.push(r);
    by.set(r.model, list);
  }
  const out: ModelCalibration[] = [];
  for (const [model, list] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
    const drops = list.map((r) => Math.max(0, r.baselineUsableBytes - r.minUsableBytes));
    const reclaims = list
      .filter((r) => r.afterUnloadUsableBytes !== null && r.settledUsableBytes !== null)
      .map((r) => Math.max(0, r.afterUnloadUsableBytes! - r.settledUsableBytes!));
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

/** One line on how the run ended, for the summary. */
export function gateBStatusLine(outcome: GateBOutcome | null, closeError: string | null, closed = false): string {
  if (outcome === null) return `The calibration did not start${closeError === null ? "" : `: ${closeError}`}.`;
  const parts = [outcome.aborted === null ? "Run completed." : `Run aborted: ${outcome.aborted}.`];
  parts.push(outcome.recovery.verified ? "Opening residency restored and verified." : `Residency NOT verified: ${outcome.recovery.error ?? "unknown"}.`);
  parts.push(closed ? "Window released and verified closed."
    : outcome.safeToRelease ? "Window release was allowed but not verified; owner check needed."
    : "Window held until server expiry; owner check needed.");
  if (closeError !== null) parts.push(`Window close problem: ${closeError}.`);
  return parts.join(" ");
}

/** Markdown table of the aggregates for INFER-352 (numbers and roster ids only). */
export function renderGateB(calibration: readonly ModelCalibration[], status: string, results: readonly LoadResult[] = []): string {
  const pairs = results.filter((r) => r.partner !== undefined);
  const lines = [
    "## Gate B calibration (shadow evidence; budgets change only by a separate owner decision)",
    "",
    status,
    "",
    "| Model | Loads | Max drop GiB | Min reclaim GiB | Proposed peak GiB | Proposed reclaim GiB | Max GTT GiB |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...calibration.map((c) => `| ${c.model} | ${c.loads} | ${c.maxDropGiB} | ${c.minReclaimGiB ?? "-"} | ${c.proposedPeakGiB} | ${c.proposedReclaimGiB ?? "-"} | ${c.maxGttGiB ?? "-"} |`),
  ];
  if (pairs.length > 0) {
    lines.push("", "| Pair | Partner HTTP | Partner load s | First model evicted |", "| --- | --- | --- | --- |");
    for (const r of pairs) lines.push(`| ${r.model} -> ${r.partner!.model} | ${r.partner!.status} | ${Math.round(r.partner!.loadMs / 100) / 10} | ${r.partner!.firstEvicted ? "yes" : "no"} |`);
  }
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

// Helpers shared by scripts/gate-b-calibration.ts and the INFER-577 operator tool.

/**
 * The gateway origin is the gateway's own configured listener (HOMESERVER_HOST/HOMESERVER_PORT in
 * the owner snapshot; the gateway defaults to 127.0.0.1:8080). Only loopback or a Tailscale
 * (100.64.0.0/10) IPv4 literal is accepted, so the maintenance key never leaves the box's own
 * listeners. A wildcard bind is reached over loopback.
 */
export function gatewayOriginFromEnv(envText: string): string {
  const rawHost = envFileValue(envText, "HOMESERVER_HOST") ?? "127.0.0.1";
  const host = rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost;
  const port = envFileValue(envText, "HOMESERVER_PORT") ?? "8080";
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const octets = m === null ? null : m.slice(1).map(Number);
  const loopback = host === "127.0.0.1";
  const tailnet = octets !== null && octets.every((o) => o <= 255) && octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
  if (!loopback && !tailnet) throw new Error("HOMESERVER_HOST in the snapshot is not loopback or a Tailscale address");
  if (!/^[0-9]{2,5}$/.test(port) || Number(port) > 65_535) throw new Error("HOMESERVER_PORT in the snapshot is not a port");
  return `http://${host}:${port}`;
}

/** Value of one KEY=value line in an env file; quotes are stripped. */
export function envFileValue(text: string, key: string): string | undefined {
  const m = new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`, "m").exec(text);
  if (m === null) return undefined;
  return m[1]!.trim().replace(/^(['"])(.*)\1$/, "$2");
}

export function parseRunning(body: unknown): Array<{ model: string; state: string }> {
  const rows = (body as { running?: unknown } | null)?.running;
  if (!Array.isArray(rows)) throw new Error("malformed llama-swap /running response");
  return rows.map((row) => {
    const r = row as { model?: unknown; state?: unknown };
    if (typeof r.model !== "string" || typeof r.state !== "string") throw new Error("malformed llama-swap /running row");
    return { model: r.model, state: r.state };
  });
}
