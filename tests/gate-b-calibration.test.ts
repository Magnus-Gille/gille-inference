import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GATE_B_LIMITS,
  analyseGateB,
  buildGateBPlan,
  errorText,
  gateBStatusLine,
  within,
  parseHostSample,
  renderGateB,
  requiredUsableBytes,
  rosterEvictsBeforeLoad,
  runGateB,
  stepRequiredBytes,
  type GateBDeps,
  type HostSample,
  type LoadResult,
  type ProtectedUnitState,
} from "../src/homeserver/gate-b-calibration.js";
import {
  CLEANUP_RESERVE_S,
  assertFixedOrigins,
  assertKeyShape,
  boundFetch,
  envFileValue,
  gatewayOriginFromEnv,
  windowChecker,
  parsePairs,
  parseRunning,
  residentToRestore,
  windowTtlSeconds,
  checkKey,
  keyCheckProblems,
  runHeadroom,
  llamaSwapDeps,
  readMaintenanceKey,
  selfRevoke,
  selectPairs,
  DEFAULT_PAIRS,
  planFromSnapshot,
  flags,
  gateBApprovalPinProblems,
  checkOpeningApprovalDrift,
  evaluateOpening,
  unrestorableResident,
} from "../scripts/gate-b-calibration.js";
import { gateBWarmupRequest } from "../src/homeserver/strix-residency.js";
import { runMaintenanceWindowCommand } from "../src/homeserver/maintenance-window-client.js";
import { manualWarmupRequest } from "../src/homeserver/manual-promotion.js";

const GIB = 1024 ** 3;
const BIG = ["qwen3-coder-next-80b", "gpt-oss-120b", "qwen35-122b-a10b"];

describe("buildGateBPlan", () => {
  it("orders unbudgeted models, five cycles per big model, then pairs", () => {
    const plan = buildGateBPlan({
      roster: [...BIG, "mellum", "new-model"],
      budgeted: new Set([...BIG, "mellum"]),
      pairs: [["gpt-oss-120b", "qwen35-122b-a10b"]],
    });
    expect(plan.unbudgeted).toEqual(["new-model"]);
    expect(plan.steps[0]).toEqual({ kind: "unbudgeted", model: "new-model" });
    // qwen35-122b-a10b left the default list with INFER-750, so here it is only a pair member.
    expect(plan.steps.filter((s) => s.kind === "cycle")).toHaveLength(10);
    expect(plan.steps.at(-1)).toEqual({ kind: "pair", model: "gpt-oss-120b", partner: "qwen35-122b-a10b" });
    expect(plan.loads).toBe(1 + 10 + 2);
    // One load is reserved for restoring the opening resident.
    const exactly39 = Array.from({ length: 27 }, (_, i) => `m${i}`);
    expect(buildGateBPlan({ roster: [...BIG, ...exactly39.slice(0, 25)], budgeted: new Set(BIG), pairs: [["gpt-oss-120b", "qwen35-122b-a10b"], ["gpt-oss-120b", "qwen35-122b-a10b"]] }).loads).toBe(39);
    expect(() => buildGateBPlan({ roster: [...BIG, ...exactly39.slice(0, 26)], budgeted: new Set(BIG), pairs: [["gpt-oss-120b", "qwen35-122b-a10b"], ["gpt-oss-120b", "qwen35-122b-a10b"]] })).toThrow(/39 plus one restoration/);
  });

  it("measures only the chosen budgeted models when they are named (INFER-690)", () => {
    const roster = [...BIG, "loom", "new-model"];
    const budgeted = new Set([...BIG, "loom"]);
    const plan = buildGateBPlan({ roster, budgeted, only: ["loom", "gpt-oss-120b"] });
    expect(plan.steps.map((s) => s.model)).toEqual([...Array(5).fill("loom"), ...Array(5).fill("gpt-oss-120b")]);
    expect(plan.loads).toBe(10);
    expect(plan.unbudgeted).toEqual(["new-model"]); // still reported, not measured
    expect(() => buildGateBPlan({ roster, budgeted, only: ["new-model"] })).toThrow(/no declared budget/);
    expect(() => buildGateBPlan({ roster, budgeted, only: ["gone"] })).toThrow(/not in the live roster/);
    expect(() => buildGateBPlan({ roster, budgeted, only: ["loom", "loom"] })).toThrow(/once each/);
    expect(() => buildGateBPlan({ roster, budgeted, only: [] })).toThrow(/once each/);
    // The big three need not be on the roster when they are not measured.
    expect(buildGateBPlan({ roster: ["loom"], budgeted: new Set(["loom"]), only: ["loom"] }).loads).toBe(5);
  });

  it("fails closed outside the roster or the envelope", () => {
    expect(() => buildGateBPlan({ roster: ["mellum"], budgeted: new Set() })).toThrow(/not in the live roster/);
    expect(() => buildGateBPlan({ roster: BIG, budgeted: new Set(BIG), pairs: [["gpt-oss-120b", "nope"]] })).toThrow(/pair/);
    expect(() => buildGateBPlan({ roster: BIG, budgeted: new Set(BIG), pairs: [["gpt-oss-120b", "gpt-oss-120b"]] })).toThrow(/two different/);
    const seven = Array.from({ length: 7 }, () => ["gpt-oss-120b", "qwen35-122b-a10b"] as [string, string]);
    expect(() => buildGateBPlan({ roster: BIG, budgeted: new Set(BIG), pairs: seven })).toThrow(/at most 6/);
    const many = Array.from({ length: 30 }, (_, i) => `m${i}`);
    expect(() => buildGateBPlan({ roster: [...BIG, ...many], budgeted: new Set(BIG) })).toThrow(/envelope allows 39/);
    expect(() => buildGateBPlan({ roster: [...BIG, "bad id"], budgeted: new Set(BIG) })).toThrow(/unexpected shape/);
  });
});

describe("parseHostSample", () => {
  it("subtracts CmaFree and reads PSI and oom_kill", () => {
    const s = parseHostSample(5, "MemTotal: 100 kB\nMemAvailable:   2048 kB\nCmaFree:  1024 kB\n", "some avg10=1.00\nfull avg10=0.50 avg60=0\n", "pgfault 1\noom_kill 3\n", 7);
    expect(s).toEqual({ t: 5, usableBytes: 1024 * 1024, memAvailableBytes: 2048 * 1024, gttUsedBytes: 7, psiFullAvg10: 0.5, oomKill: 3 });
    expect(parseHostSample(0, "MemAvailable: 1 kB\n", null, null, null).oomKill).toBeNull();
    expect(() => parseHostSample(0, "MemTotal: 1 kB\n", null, null, null)).toThrow(/MemAvailable/);
  });
});

describe("analyseGateB", () => {
  it("applies the gate A rule; reclaim is settled-before to settled-after, pairs stay out", () => {
    const base = { startedAt: "", loadMs: 1, status: 200, ok: true, maxGttUsedBytes: 30 * GIB, maxPsiFullAvg10: 0 };
    const results: LoadResult[] = [
      { ...base, step: { kind: "cycle", model: "a", cycle: 1 }, model: "a", baselineUsableBytes: 100 * GIB, minUsableBytes: 70 * GIB, settledUsableBytes: 80 * GIB, afterUnloadUsableBytes: 99 * GIB },
      { ...base, step: { kind: "cycle", model: "a", cycle: 2 }, model: "a", baselineUsableBytes: 100 * GIB, minUsableBytes: 75 * GIB, settledUsableBytes: 79 * GIB, afterUnloadUsableBytes: 100 * GIB },
      { ...base, step: { kind: "cycle", model: "a", cycle: 3 }, model: "a", ok: false, status: 500, baselineUsableBytes: 100 * GIB, minUsableBytes: 0, settledUsableBytes: null, afterUnloadUsableBytes: null },
      { ...base, step: { kind: "pair", model: "a", partner: "b" }, model: "a", baselineUsableBytes: 100 * GIB, minUsableBytes: 1 * GIB, settledUsableBytes: null, afterUnloadUsableBytes: null, partner: { model: "b", status: 200, ok: true, loadMs: 1500, firstEvicted: true } },
    ];
    const [a] = analyseGateB(results);
    expect(a).toMatchObject({ model: "a", loads: 2, maxDropGiB: 30, minReclaimGiB: 19, proposedPeakGiB: Math.ceil(30 + 4.5), proposedReclaimGiB: Math.floor(0.85 * 19), maxGttGiB: 30 });
    const md = renderGateB(analyseGateB(results), "Run completed.", results);
    expect(md).toContain("| a | 2 | 30 | 19 | 35 | 16 | 30 |");
    expect(md).toContain("| a -> b | 200 | 1.5 | yes |");
  });
});

interface HostOpts {
  /** Extra usable-memory drop while a load is in flight. */
  startupBytes?: number;
  settledBytes?: number;
  oomAt?: number;
  /** Make a model appear at this time without a request. */
  strayAt?: { t: number; model: string };
  protectedChangeAt?: number;
  windowLostAt?: number;
  writeFailsAt?: number;
  warmFails?: { model: string; status?: number; bodyError?: boolean };
  /** OOM only while this model loads (for restoration). */
  oomWhileLoading?: string;
  noEvict?: boolean;
  /** The window GET fails with a transport error from this time. */
  windowErrorAt?: number;
  /** Usable memory reported after this time (overrides the model). */
  usableAfter?: { t: number; bytes: number };
  /** The restored model silently exits once the run's work is done. */
  exitAfterRestore?: string;
  /** oom_kill rises on this readSample call (1-based). */
  oomOnSample?: number;
  /** Usable memory reads 7 GiB once this many unloads happened. */
  lowAfterUnloads?: number;
  /** warm resolves this much later than its own 1 s (event-loop delay). */
  warmDelayMs?: number;
}

function fakeHost(opts: HostOpts = {}, initial: string[] = []) {
  const resident = new Set<string>(initial);
  const t0 = Date.now();
  const at = (t: number | undefined): boolean => t !== undefined && Date.now() - t0 >= t;
  let loading: string | null = null;
  let oom = 0;
  let samples = 0;
  const calls: string[] = [];
  const unit: ProtectedUnitState = { unit: "llama-swap.service", activeState: "active", mainPid: "10", restarts: "0", memoryLimits: "x" };
  const deps: GateBDeps = {
    now: () => Date.now(),
    sleep: (ms, signal) => new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const t = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
    }),
    readSample: async (): Promise<HostSample> => {
      samples += 1;
      if (opts.oomOnSample !== undefined && samples >= opts.oomOnSample) oom = 1;
      if (opts.strayAt && at(opts.strayAt.t) && !calls.includes("stray")) { calls.push("stray"); resident.add(opts.strayAt.model); }
      if (at(opts.oomAt)) oom = 1;
      if (opts.oomWhileLoading !== undefined && loading === opts.oomWhileLoading) oom = 1;
      if (opts.lowAfterUnloads !== undefined && calls.filter((c) => c === "unload").length >= opts.lowAfterUnloads) {
        return { t: Date.now(), usableBytes: 7 * GIB, memAvailableBytes: 7 * GIB, gttUsedBytes: null, psiFullAvg10: 0, oomKill: oom };
      }
      if (opts.usableAfter && at(opts.usableAfter.t)) {
        return { t: Date.now(), usableBytes: opts.usableAfter.bytes, memAvailableBytes: 100 * GIB, gttUsedBytes: null, psiFullAvg10: 0, oomKill: oom };
      }
      return {
        t: Date.now(),
        usableBytes: 100 * GIB - resident.size * (opts.settledBytes ?? 20 * GIB) - (loading ? (opts.startupBytes ?? 10 * GIB) : 0),
        memAvailableBytes: 100 * GIB,
        gttUsedBytes: resident.size * GIB,
        psiFullAvg10: 0,
        oomKill: oom,
      };
    },
    readProtected: async () => [at(opts.protectedChangeAt) ? { ...unit, mainPid: "11" } : unit],
    checkWindow: async () => {
      if (at(opts.windowLostAt)) throw new Error("window gone");
      if (at(opts.windowErrorAt)) throw new TypeError("fetch failed");
    },
    running: async () => {
      if (opts.exitAfterRestore && calls.includes(`warm ${opts.exitAfterRestore}`)) resident.delete(opts.exitAfterRestore);
      return [...resident].map((model) => ({ model, state: "ready" }));
    },
    warm: async (model, signal) => {
      calls.push(`warm ${model}`);
      loading = model;
      try {
        await new Promise((r, j) => { const t = setTimeout(r, 1_000 + (opts.warmDelayMs ?? 0)); signal.addEventListener("abort", () => { clearTimeout(t); j(signal.reason); }, { once: true }); });
      } finally {
        loading = null;
      }
      if (opts.warmFails?.model === model) {
        if (opts.warmFails.bodyError) throw new Error("body read failed");
        return { ok: false, status: opts.warmFails.status ?? 503 };
      }
      if (!opts.noEvict) resident.clear();
      resident.add(model);
      return { ok: true, status: 200 };
    },
    unloadAll: async () => { calls.push("unload"); resident.clear(); },
    writeSample: () => {
      if (at(opts.writeFailsAt)) throw new Error("ENOSPC");
    },
    log: () => {},
  };
  return { deps, calls, resident };
}

describe("runGateB", () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  const opts = (prior: string | null = null) => ({ prior, recoveryDeadlineAt: 10 * 3600_000 });
  async function go(plan: ReturnType<typeof buildGateBPlan>, host: ReturnType<typeof fakeHost>, prior: string | null = null, signal = new AbortController().signal) {
    const promise = runGateB(plan, host.deps, signal, opts(prior));
    await vi.advanceTimersByTimeAsync(600_000);
    return promise;
  }

  it("measures, restores the opening resident under watch and allows release", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({ startupBytes: 30 * GIB, settledBytes: 10 * GIB }, ["p"]);
    const out = await go(plan, host, "p");
    expect(out.aborted).toBeNull();
    expect(out.recovery).toEqual({ attempted: true, verified: true, error: null });
    expect(out.safeToRelease).toBe(true);
    expect(out.loadsUsed).toBe(plan.loads + 1);
    // Startup dip 30 GiB, settled 10 GiB: reclaim must be the 10 GiB the unload freed.
    expect(out.results[0]).toMatchObject({ model: "a", baselineUsableBytes: 100 * GIB, minUsableBytes: 70 * GIB, settledUsableBytes: 90 * GIB, afterUnloadUsableBytes: 100 * GIB });
    expect(analyseGateB(out.results)[0]).toMatchObject({ maxDropGiB: 30, minReclaimGiB: 10 });
    expect([...host.resident]).toEqual(["p"]);
    expect(host.calls.at(-1)).toBe("warm p");
    expect(gateBStatusLine(out, null, true)).toBe("Run completed. Opening residency restored and verified. Window released and verified closed.");
    expect(gateBStatusLine(out, "close failed", false)).toMatch(/release was allowed but not verified/);
  });

  it("an oom_kill increase stops the run, unloads, skips the restore and holds the window", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b", "p"], budgeted: new Set(), big: [] });
    const host = fakeHost({ oomAt: 15_000 }, ["p"]);
    const out = await go(plan, host, "p");
    expect(out.aborted).toBe("oom_kill counter increased");
    expect(out.safetyStop).toBe(true);
    expect(out.safeToRelease).toBe(false);
    expect(out.recovery.verified).toBe(false);
    expect(host.resident.size).toBe(0);
    expect(host.calls.filter((c) => c === "warm p")).toHaveLength(0);
  });

  it("stops when usable memory falls below 8 GiB", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost({ settledBytes: 95 * GIB });
    const out = await go(plan, host);
    expect(out.aborted).toBe("usable memory fell below 8 GiB");
    expect(out.safeToRelease).toBe(false);
    expect(host.resident.size).toBe(0);
  });

  it("an unplanned resident is caught before it can be unloaded unseen", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(), big: [] });
    // b appears during the settled hold of a (load ends at 11 s).
    const host = fakeHost({ noEvict: true, strayAt: { t: 15_000, model: "b" } });
    const out = await go(plan, host);
    expect(out.aborted).toBe("llama-swap residency differs from what the step expects");
    expect(out.safetyStop).toBe(true);
    expect(out.safeToRelease).toBe(false);
  });

  it("a model outside the roster is a safety stop", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost({ noEvict: true, strayAt: { t: 5_000, model: "zz" } });
    const out = await go(plan, host);
    expect(out.aborted).toBe("a model outside the plan became resident");
  });

  it("a protected-unit change or a lost window stops all backend traffic", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(), big: [] });
    const changed = fakeHost({ protectedChangeAt: 12_000 });
    const out1 = await go(plan, changed);
    expect(out1.aborted).toMatch(/protected service changed/);
    expect(out1.safeToRelease).toBe(false);

    const lost = fakeHost({ windowLostAt: 12_000 });
    const out2 = await go(plan, lost);
    expect(out2.aborted).toMatch(/maintenance window/);
    expect(out2.safeToRelease).toBe(false);
    // Nothing is loaded or unloaded once the window cannot be proved.
    expect(lost.calls).toEqual(["unload", "warm a"]);
  });

  it("a sample-write failure is a controlled stop that still unloads", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost({ writeFailsAt: 12_000 });
    const out = await go(plan, host);
    expect(out.aborted).toMatch(/host watch failed: Error$/);
    expect(host.resident.size).toBe(0);
    expect(out.safeToRelease).toBe(false);
  });

  it("a failed load or a body failure stops the run but still restores", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const bad = fakeHost({ warmFails: { model: "a", bodyError: true } }, ["p"]);
    const out = await go(plan, bad, "p");
    expect(out.aborted).toBe("the run failed: Error");
    expect(out.safetyStop).toBe(false);
    expect(out.recovery.verified).toBe(true);
    expect(out.safeToRelease).toBe(true);
    expect([...bad.resident]).toEqual(["p"]);
  });

  it("a pair whose partner answers 503 is not a success", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(["a", "b"]), big: [], pairs: [["a", "b"]] });
    const host = fakeHost({ warmFails: { model: "b", status: 503 } });
    const out = await go(plan, host);
    expect(out.aborted).toBe("loading b failed (HTTP 503)");
    expect(out.results).toHaveLength(0);
  });

  it("records a pair separately with its eviction", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(["a", "b"]), big: [], pairs: [["a", "b"]] });
    const host = fakeHost();
    const out = await go(plan, host);
    expect(out.aborted).toBeNull();
    expect(out.results[0]!.partner).toMatchObject({ model: "b", ok: true, status: 200, firstEvicted: true });
    expect(analyseGateB(out.results)).toEqual([]);
  });

  it("the window ending stops work and recovery still restores", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b", "p"], budgeted: new Set(), big: [] });
    const host = fakeHost({}, ["p"]);
    const window = new AbortController();
    const promise = runGateB(plan, host.deps, window.signal, opts("p"));
    await vi.advanceTimersByTimeAsync(5_000);
    window.abort(new Error("window ending"));
    await vi.advanceTimersByTimeAsync(60_000);
    const out = await promise;
    expect(out.aborted).toBe("the maintenance window is ending");
    expect(out.recovery.verified).toBe(true);
    expect([...host.resident]).toEqual(["p"]);
  });

  it("a safety violation during restoration fails recovery and holds the window", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({ oomWhileLoading: "p" }, ["p"]);
    const out = await go(plan, host, "p");
    expect(out.aborted).toBe("oom_kill counter increased");
    expect(out.results).toHaveLength(1);
    expect(out.recovery.verified).toBe(false);
    expect(out.safeToRelease).toBe(false);
  });

  it("preflight failures touch nothing", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost();
    host.deps.readProtected = async () => [{ unit: "x", activeState: "inactive", mainPid: "0", restarts: "0", memoryLimits: "" }];
    const out = await go(plan, host);
    expect(out.aborted).toBe("a protected service is not active");
    expect(host.calls).toEqual([]);
    const outside = await go(plan, fakeHost(), "zz");
    expect(outside.aborted).toMatch(/not in the roster/);
  });

  it("aborts before any step when the largest planned load cannot fit, then releases after the final checks", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    // Prior p resident: usable 80 GiB, p's declared reclaim 10 GiB, so 90 GiB can be freed at most.
    const host = fakeHost({}, ["p"]);
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"), headroom: { requiredBytes: 99 * GIB, priorReclaimBytes: 10 * GIB },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toBe("usable memory 90.0 GiB cannot fit the largest planned load (needs 99.0 GiB)");
    expect(host.calls).toEqual([]);
    expect(out.safetyStop).toBe(false);
    expect(out.recovery).toEqual({ attempted: true, verified: true, error: null });
    expect(out.safeToRelease).toBe(true);
    expect(out.loadsUsed).toBe(0);
  });

  it("a headroom refusal keeps the window when the opening resident has gone", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({}, ["p"]);
    host.resident.clear();
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"), headroom: { requiredBytes: 999 * GIB, priorReclaimBytes: 0 },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(host.calls).toEqual([]);
    expect(out.safeToRelease).toBe(false);
    expect(out.recovery.verified).toBe(false);
  });

  it("after a headroom refusal, a resident that vanishes later is never reloaded", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({}, ["p"]);
    // Ready at the opening read, gone by the recovery read.
    let reads = 0;
    const running = host.deps.running;
    host.deps.running = async (s) => {
      reads += 1;
      if (reads === 2) host.resident.clear();
      return running(s);
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"), headroom: { requiredBytes: 98 * GIB, priorReclaimBytes: 0 },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(host.calls).toEqual([]);
    expect(out.safetyStop).toBe(true);
    expect(out.safeToRelease).toBe(false);
    expect(out.recovery.verified).toBe(false);
  });

  it("a headroom refusal keeps the window when oom_kill rises during it", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({ oomOnSample: 2 }, ["p"]);
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"), headroom: { requiredBytes: 999 * GIB, priorReclaimBytes: 0 },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(host.calls).toEqual([]);
    expect(out.safeToRelease).toBe(false);
  });

  it("starts when usable memory plus the prior's reclaim covers the largest planned load", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({ startupBytes: 30 * GIB, settledBytes: 10 * GIB }, ["p"]);
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"), headroom: { requiredBytes: 95 * GIB, priorReclaimBytes: 10 * GIB },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toBeNull();
    expect(out.safeToRelease).toBe(true);
  });

  it("judges opening headroom on a fresh sample, not the preflight one (INFER-624)", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({}, ["p"]);
    const read = host.deps.readSample;
    let n = 0;
    // The preflight sample sees 80 GiB; every later sample has lost 30 GiB to something else.
    host.deps.readSample = async () => {
      const x = await read();
      n += 1;
      return n === 1 ? x : { ...x, usableBytes: x.usableBytes - 30 * GIB };
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"), headroom: { requiredBytes: 85 * GIB, priorReclaimBytes: 10 * GIB },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toMatch(/^usable memory 60\.0 GiB cannot fit the largest planned load/);
    expect(host.calls).toEqual([]);
  });

  it("checks each step's budget against the memory measured right before its load (INFER-624)", async () => {
    const plan = buildGateBPlan({ roster: ["a", "big"], budgeted: new Set(["big"]), big: ["big"] });
    const host = fakeHost();
    const read = host.deps.readSample;
    let dropped = false;
    host.deps.readSample = async () => {
      const x = await read();
      return dropped ? { ...x, usableBytes: x.usableBytes - 40 * GIB } : x;
    };
    const warm = host.deps.warm;
    host.deps.warm = async (model, s) => {
      const r = await warm(model, s);
      dropped = true; // after the first load, something outside the run takes 40 GiB
      return r;
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      prior: null, recoveryDeadlineAt: Date.now() + 3_600_000,
      headroom: { requiredBytes: 78 * GIB, priorReclaimBytes: 0, budgets: new Map([["big", 70 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(3_600_000);
    const out = await promise;
    expect(out.aborted).toBe("usable memory 60.0 GiB cannot fit big now (needs 78.0 GiB)");
    expect(out.safetyStop).toBe(false);
    expect(out.loadsUsed).toBe(1); // only the unbudgeted "a"; "big" was never dispatched
  });

  it("does not reload the prior into memory that no longer fits it after a headroom stop (agy r1)", async () => {
    const plan = buildGateBPlan({ roster: ["big", "p"], budgeted: new Set(["big", "p"]), big: ["big"] });
    const host = fakeHost({}, ["p"]);
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"),
      headroom: { requiredBytes: 10 * GIB, priorReclaimBytes: 0, budgets: new Map([["big", 95 * GIB], ["p", 95 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toMatch(/cannot fit big now/);
    expect(host.calls).not.toContain("warm p");
    expect(out.recovery.error).toMatch(/cannot fit p .*not reloaded/);
    expect(out.safeToRelease).toBe(false);
  });

  it("checks a pair's partner against memory after the first model loaded (agy r1)", async () => {
    const plan = buildGateBPlan({ roster: ["x", "y"], budgeted: new Set(["x", "y"]), big: [], pairs: [["x", "y"]] });
    const host = fakeHost({ noEvict: true });
    const read = host.deps.readSample;
    host.deps.readSample = async () => {
      const r = await read();
      return host.calls.includes("warm x") ? { ...r, usableBytes: r.usableBytes - 30 * GIB } : r;
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      prior: null, recoveryDeadlineAt: 10 * 3600_000,
      headroom: { requiredBytes: 78 * GIB, priorReclaimBytes: 0, budgets: new Map([["x", 10 * GIB], ["y", 60 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toBe("usable memory 50.0 GiB cannot fit y beside x now (needs 68.0 GiB)");
    expect(host.calls).not.toContain("warm y");
  });

  it("a drop late in the pre-load hold is caught by a fresh reading (agy r1)", async () => {
    const plan = buildGateBPlan({ roster: ["big"], budgeted: new Set(["big"]), big: ["big"] });
    const host = fakeHost({ usableAfter: { t: 8_000, bytes: 85 * GIB } });
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      prior: null, recoveryDeadlineAt: 10 * 3600_000,
      headroom: { requiredBytes: 10 * GIB, priorReclaimBytes: 0, budgets: new Map([["big", 80 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toBe("usable memory 85.0 GiB cannot fit big now (needs 88.0 GiB)");
    expect(host.calls).not.toContain("warm big");
  });

  it("a failed opening headroom reading is a safety stop (agy r1)", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({}, ["p"]);
    const read = host.deps.readSample;
    let n = 0;
    let watchDone = false;
    host.deps.readSample = async () => {
      n += 1;
      if (n === 2 && !watchDone) { watchDone = true; throw new Error("MemAvailable missing"); }
      return read();
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"), headroom: { requiredBytes: 10 * GIB, priorReclaimBytes: 0 },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.safetyStop).toBe(true);
    expect(out.safeToRelease).toBe(false);
    expect(host.calls.filter((c) => c.startsWith("warm"))).toEqual([]);
  });

  it("reloads an unbudgeted prior against the drop this run measured for it (Claude review r2)", async () => {
    const plan = buildGateBPlan({ roster: ["big", "p"], budgeted: new Set(["big"]), big: ["big"] });
    const host = fakeHost({}, ["p"]);
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"),
      headroom: { requiredBytes: 10 * GIB, priorReclaimBytes: 0, budgets: new Map([["big", 95 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    // The unbudgeted "p" step runs first and measures p, so the reload is judged by that drop.
    expect(host.calls[0]).toBe("unload");
    expect(out.aborted).toMatch(/cannot fit big now/);
    expect(host.calls).toContain("warm p");
  });

  it("does not reload an unbudgeted prior with no measurement; the window is held (Claude review r3)", async () => {
    const plan = buildGateBPlan({ roster: ["big", "p"], budgeted: new Set(["big"]), big: ["big"] });
    const host = fakeHost({ warmFails: { model: "p" } }, ["p"]);
    const warm = host.deps.warm;
    let first = true;
    // The run stops at its first load (p's own unbudgeted step fails), so p is never measured.
    host.deps.warm = async (model, s) => {
      if (first) { first = false; return warm(model, s); }
      return { ok: true, status: 200 };
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"),
      headroom: { requiredBytes: 10 * GIB, priorReclaimBytes: 0, budgets: new Map([["big", 20 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toMatch(/loading p failed/);
    expect(host.calls.filter((c) => c === "warm p")).toHaveLength(1); // only the failed step, no reload
    expect(out.recovery.error).toMatch(/no budget and no measurement/);
    expect(out.safeToRelease).toBe(false);
  });

  it("budgets a pair as the larger model when the roster evicts first, crediting the first model's reclaim", async () => {
    const plan = buildGateBPlan({ roster: ["x", "y"], budgeted: new Set(["x", "y"]), big: [], pairs: [["x", "y"]] });
    const host = fakeHost({ settledBytes: 40 * GIB });
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      prior: null, recoveryDeadlineAt: 10 * 3600_000,
      headroom: {
        requiredBytes: 78 * GIB, priorReclaimBytes: 0, evictsBeforeLoad: true,
        budgets: new Map([["x", 50 * GIB], ["y", 70 * GIB]]), reclaim: new Map([["x", 40 * GIB]]),
      },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    // Sum would need 128 GiB and refuse; larger-of-two needs 78 GiB. After x settles, 60 GiB is
    // usable, plus x's 40 GiB reclaim covers y's 78 GiB.
    expect(out.aborted).toBeNull();
    expect(host.calls).toContain("warm y");
  });

  it("judges a load's headroom after the protected-unit scan (Codex range review)", async () => {
    const plan = buildGateBPlan({ roster: ["big"], budgeted: new Set(["big"]), big: ["big"] });
    const host = fakeHost();
    let dropped = false;
    const scan = host.deps.readProtected;
    host.deps.readProtected = async () => {
      const r = await scan();
      if (host.calls.includes("unload")) dropped = true; // memory falls during the pre-load scan
      return r;
    };
    const read = host.deps.readSample;
    host.deps.readSample = async () => {
      const x = await read();
      return dropped ? { ...x, usableBytes: 60 * GIB } : x;
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      prior: null, recoveryDeadlineAt: 10 * 3600_000,
      headroom: { requiredBytes: 10 * GIB, priorReclaimBytes: 0, budgets: new Map([["big", 70 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.aborted).toBe("usable memory 60.0 GiB cannot fit big now (needs 78.0 GiB)");
    expect(host.calls).not.toContain("warm big");
  });

  it("a new OOM kill at the recovery reading stops the reload as a safety stop (Codex range review)", async () => {
    const plan = buildGateBPlan({ roster: ["big", "p"], budgeted: new Set(["big", "p"]), big: ["big"] });
    const host = fakeHost({ warmFails: { model: "big" } }, ["p"]);
    let oom = 0;
    const read = host.deps.readSample;
    host.deps.readSample = async () => {
      const x = await read();
      if (host.calls.filter((c) => c === "warm big").length > 0 && host.calls.filter((c) => c === "unload").length >= 2) oom = 1;
      return { ...x, oomKill: oom };
    };
    const promise = runGateB(plan, host.deps, new AbortController().signal, {
      ...opts("p"),
      headroom: { requiredBytes: 10 * GIB, priorReclaimBytes: 0, budgets: new Map([["big", 20 * GIB], ["p", 20 * GIB]]) },
    });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(host.calls.filter((c) => c === "warm p")).toHaveLength(0);
    expect(out.safetyStop).toBe(true);
    expect(out.safeToRelease).toBe(false);
  });

  it("recovery respects the absolute deadline", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({}, ["p"]);
    const window = new AbortController();
    const promise = runGateB(plan, host.deps, window.signal, { prior: "p", recoveryDeadlineAt: 5_000 });
    await vi.advanceTimersByTimeAsync(6_000);
    window.abort(new Error("window ending"));
    await vi.advanceTimersByTimeAsync(60_000);
    const out = await promise;
    expect(out.recovery.verified).toBe(false);
    expect(out.recovery.error).toMatch(/recovery deadline/);
    expect(out.safeToRelease).toBe(false);
    expect(host.calls).not.toContain("warm p");
  });
});

describe("runGateB round-2 safety", () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());
  const run = async (plan: ReturnType<typeof buildGateBPlan>, host: ReturnType<typeof fakeHost>, prior: string | null, extra: Partial<Parameters<typeof runGateB>[3]> = {}) => {
    const promise = runGateB(plan, host.deps, new AbortController().signal, { prior, recoveryDeadlineAt: 10 * 3600_000, ...extra });
    await vi.advanceTimersByTimeAsync(600_000);
    return promise;
  };

  it("an unreadable window is a safety stop: no restore, no release", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({ windowErrorAt: 12_000 }, ["p"]);
    const out = await run(plan, host, "p");
    expect(out.safetyStop).toBe(true);
    expect(out.safeToRelease).toBe(false);
    expect(host.calls.filter((c) => c === "warm p")).toHaveLength(0);
    expect(out.aborted).toMatch(/could not be proved: TypeError$/);
  });

  it("residency is re-proved last: a restored model that exits blocks the release", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({ exitAfterRestore: "p" }, ["p"]);
    const out = await run(plan, host, "p");
    expect(out.recovery.verified).toBe(false);
    expect(out.safeToRelease).toBe(false);
  });

  it("low memory at the end of the run blocks the release", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost({});
    const promise = runGateB(plan, host.deps, new AbortController().signal, { prior: null, recoveryDeadlineAt: 10 * 3600_000 });
    await vi.advanceTimersByTimeAsync(30_990);
    host.deps.readSample = async () => ({ t: Date.now(), usableBytes: 7 * GIB, memAvailableBytes: 7 * GIB, gttUsedBytes: null, psiFullAvg10: 0, oomKill: 0 });
    await vi.advanceTimersByTimeAsync(600_000);
    const out = await promise;
    expect(out.safeToRelease).toBe(false);
    expect(out.aborted).toMatch(/8 GiB/);
  });

  it("recovery leaves an unexplained resident alone and holds the window", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(), big: [] });
    const host = fakeHost({ noEvict: true, strayAt: { t: 15_000, model: "b" } });
    const out = await run(plan, host, null);
    expect(out.recovery.error).toMatch(/unexplained residency/);
    expect(out.safeToRelease).toBe(false);
    expect(host.resident.has("b")).toBe(true);
  });

  it("a change while the window opened stops before any mutation", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost({});
    const out = await run(plan, host, null, { baseline: { protectedUnits: [{ unit: "llama-swap.service", activeState: "active", mainPid: "9", restarts: "0", memoryLimits: "x" }], oomKill: 0 } });
    expect(out.aborted).toBe("a protected service changed while the window opened");
    expect(host.calls).toEqual([]);
    const oom = await run(plan, fakeHost({ oomAt: 0 }), null, { baseline: { protectedUnits: [{ unit: "llama-swap.service", activeState: "active", mainPid: "10", restarts: "0", memoryLimits: "x" }], oomKill: 0 } });
    expect(oom.aborted).toBe("oom_kill counter increased while the window opened");
  });

  it("a late answer is not a successful load", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost({ warmDelayMs: GATE_B_LIMITS.loadTimeoutMs });
    const promise = runGateB(plan, host.deps, new AbortController().signal, { prior: null, recoveryDeadlineAt: 10 * 3600_000 });
    await vi.advanceTimersByTimeAsync(GATE_B_LIMITS.loadTimeoutMs + 600_000);
    const out = await promise;
    expect(out.aborted).toBe("a load took longer than its deadline");
    expect(out.results).toHaveLength(0);
  });

  it("a stop before the first load keeps the healthy opening resident", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    // The first sample is the preflight; the second is the watch's first, before any mutation.
    const host = fakeHost({ oomOnSample: 2 }, ["p"]);
    const out = await run(plan, host, "p");
    expect(out.safetyStop).toBe(true);
    expect(out.safeToRelease).toBe(false);
    expect([...host.resident]).toEqual(["p"]);
    expect(host.calls.filter((c) => c === "unload").length).toBeLessThanOrEqual(1);
  });

  it("a non-matching opening residency stops before any mutation", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    const host = fakeHost({}, []);
    const out = await run(plan, host, "p");
    expect(out.aborted).toBe("llama-swap residency differs from the opening snapshot");
    expect(host.calls).toEqual([]);
    expect(out.safeToRelease).toBe(false);
  });

  it("losing the window during recovery is a recorded safety stop and blocks the release", async () => {
    const plan = buildGateBPlan({ roster: ["a", "p"], budgeted: new Set(["p"]), big: [] });
    for (const t of [31_050, 31_990]) {
      const host = fakeHost({ windowErrorAt: t }, ["p"]);
      const out = await run(plan, host, "p");
      expect(out.results).toHaveLength(1);
      expect(out.safetyStop).toBe(true);
      expect(out.aborted).toMatch(/maintenance window/);
      expect(out.safeToRelease).toBe(false);
    }
  });

  it("errors are reduced to content-free text and bounded in time", async () => {
    expect(errorText(new TypeError("Invalid header value: Bearer s3cret"))).toBe("TypeError");
    expect(errorText(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe("Error ECONNREFUSED");
    const never = within(new Promise(() => {}), 1_000, "a read");
    const settled = expect(never).rejects.toThrow(/did not finish in time/);
    await vi.advanceTimersByTimeAsync(1_000);
    await settled;
  });
});

describe("gate B CLI helpers", () => {
  it("bounds the TTL by the approved window end and the 3 hour cap including the drain", () => {
    const end = Date.parse("2026-12-10T05:00:00Z");
    expect(windowTtlSeconds(Date.parse("2026-12-10T02:00:00Z"), end)).toBe(3 * 3600 - 60 - 120);
    expect(windowTtlSeconds(Date.parse("2026-12-10T01:00:00Z"), end)).toBe(GATE_B_LIMITS.maxWindowMs / 1000 - 60 - 120);
    expect(() => windowTtlSeconds(Date.parse("2026-12-10T04:30:00Z"), end)).toThrow(/30 minutes/);
    expect(CLEANUP_RESERVE_S).toBeGreaterThanOrEqual(13 * 60 + 60);
  });

  it("parses env files, pairs and /running", () => {
    expect(envFileValue("A=1\nexport HOMESERVER_X=\"a=1:2,b=3\"\n", "HOMESERVER_X")).toBe("a=1:2,b=3");
    expect(envFileValue("A=1\n", "B")).toBeUndefined();
    expect(parsePairs(["a:b"])).toEqual([["a", "b"]]);
    expect(() => parsePairs(["a"])).toThrow(/a:b/);
    expect(parseRunning({ running: [{ model: "a", state: "ready", cmd: "x" }] })).toEqual([{ model: "a", state: "ready" }]);
    expect(() => parseRunning({})).toThrow(/malformed/);
  });

  it("accepts only an empty opening or exactly one ready model", () => {
    const opened = (rows: Array<{ model: string; state: string }>) => ({ mode: "exclusive" as const, startedAt: "", expiresAt: "", runningModels: rows.map((r) => ({ ...r, ttlSeconds: null })) });
    expect(residentToRestore(opened([]))).toBeNull();
    expect(residentToRestore(opened([{ model: "a", state: "ready" }]))).toBe("a");
    expect(() => residentToRestore(opened([{ model: "a", state: "ready" }, { model: "b", state: "stopping" }]))).toThrow(/ambiguous/);
    expect(() => residentToRestore(opened([{ model: "a", state: "starting" }]))).toThrow(/ambiguous/);
  });

  it("binds requests to the gateway's own listener and llama-swap", async () => {
    await expect(boundFetch("http://127.0.0.1:8080")("http://10.0.0.1:8080/admin/maintenance/window")).rejects.toThrow(/approved origins/);
    expect(() => assertFixedOrigins({ GATE_B_GATEWAY_URL: "http://127.0.0.1:8080" })).toThrow(/not supported/);
    expect(() => assertFixedOrigins({ LLAMASWAP_URL: "http://other:8091" })).toThrow(/must be/);
    expect(() => assertFixedOrigins({ LLAMASWAP_URL: "http://127.0.0.1:8091/" })).not.toThrow();
    expect(gatewayOriginFromEnv("")).toBe("http://127.0.0.1:8080");
    expect(gatewayOriginFromEnv("HOMESERVER_HOST=100.64.1.2\nHOMESERVER_PORT=8080\n")).toBe("http://100.64.1.2:8080");
    expect(gatewayOriginFromEnv("HOMESERVER_HOST=0.0.0.0\n")).toBe("http://127.0.0.1:8080");
    expect(() => gatewayOriginFromEnv("HOMESERVER_HOST=8.8.8.8\n")).toThrow(/not loopback/);
    expect(() => assertKeyShape("short")).toThrow(/^M5_MAINTENANCE_KEY is missing or malformed$/);
    expect(() => assertKeyShape("a".repeat(20) + "\nX")).toThrow(/malformed/);
    expect(() => assertKeyShape("k".repeat(32))).not.toThrow();
  });

  it("proves the window by its opening time", async () => {
    const reply = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
    const signal = new AbortController().signal;
    const g = "http://127.0.0.1:8080";
    await expect(windowChecker(g, "k", "T0", reply({ active: true, evidence: { mode: "exclusive", startedAt: "T0" } }))(signal)).resolves.toBeUndefined();
    await expect(windowChecker(g, "k", "T0", reply({ active: true, evidence: { mode: "exclusive", startedAt: "T1" } }))(signal)).rejects.toThrow(/no longer active/);
    await expect(windowChecker(g, "k", "T0", reply({ active: false, evidence: null }))(signal)).rejects.toThrow(/no longer active/);
  });

  it("the summary distinguishes success from a run that never started", () => {
    expect(gateBStatusLine(null, "x")).toBe("The calibration did not start: x.");
  });
});

describe("gate B key delivery (INFER-577)", () => {
  const KEY = "hs_owner_abcdefghijklmnopqrstuvwxyz0123456789";

  it("prefers the systemd credential over the environment", () => {
    const read = (p: string): string => {
      if (p === "/run/credentials/u/maintenance-key") return `${KEY}\n`;
      throw new Error("ENOENT");
    };
    expect(readMaintenanceKey({ CREDENTIALS_DIRECTORY: "/run/credentials/u", M5_MAINTENANCE_KEY: "other" }, read)).toBe(KEY);
    expect(readMaintenanceKey({ CREDENTIALS_DIRECTORY: "/run/credentials/none", M5_MAINTENANCE_KEY: "fallback" }, read)).toBe("fallback");
    expect(readMaintenanceKey({}, read)).toBe("");
  });

  function respond(status: number, body: unknown): typeof fetch {
    return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  }

  it("--check-key names agent scope, rejection and an active window", async () => {
    const origin = "http://127.0.0.1:8080";
    expect(keyCheckProblems(await checkKey(origin, KEY, respond(403, { error: {} })))).toEqual(["the key has neither maintenance nor admin scope (HTTP 403)"]);
    expect(keyCheckProblems(await checkKey(origin, KEY, respond(401, { error: {} })))).toEqual(["the key was rejected (HTTP 401)"]);
    expect(keyCheckProblems(await checkKey(origin, KEY, respond(200, { active: true })))).toEqual(["a maintenance window is already active"]);
    expect(keyCheckProblems(await checkKey(origin, KEY, respond(200, { active: false, evidence: null })))).toEqual([]);
    expect(await checkKey(origin, KEY, respond(200, { active: false, toolChoiceNone: "strip-tools-v1" }))).toMatchObject({ toolChoiceNone: "strip-tools-v1" });
    expect(await checkKey(origin, KEY, respond(200, { active: false, toolChoiceNone: 1 }))).toMatchObject({ toolChoiceNone: null });
    const empty = await checkKey(origin, "", respond(200, { active: false }));
    expect(empty.httpStatus).toBeNull();
    expect(keyCheckProblems(empty)[0]).toMatch(/key missing or malformed/);
  });

  it("revokes only its own op-gate-b alias, over HTTP", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await selfRevoke("http://127.0.0.1:8080", KEY, "op-gate-b-20261211t020000z-k1", fetchImpl)).toBe(true);
    expect(calls).toEqual(["DELETE http://127.0.0.1:8080/admin/keys/op-gate-b-20261211t020000z-k1"]);
    expect(await selfRevoke("http://127.0.0.1:8080", KEY, "cloud-claude", fetchImpl)).toBe(false);
    expect(await selfRevoke("http://127.0.0.1:8080", KEY, undefined, fetchImpl)).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("llamaSwapDeps.warm", () => {
  const capture = (status = 200) => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status });
    }) as typeof fetch;
    return { calls, deps: llamaSwapDeps("http://127.0.0.1:8091", fetchImpl) };
  };

  it("loads a System One decision model with the typed /v1/systemone request, never a chat completion", async () => {
    for (const model of ["clef-flash", "bespoke-nimble-9b", "pplx-decider-v1-27b"]) {
      const { calls, deps } = capture();
      expect(await deps.warm(model, new AbortController().signal)).toEqual({ ok: true, status: 200 });
      expect(calls).toEqual([{ url: "http://127.0.0.1:8091/v1/systemone", body: {
        model, state: ".", questions: { warmup: { type: "noul", instructions: "Is this empty?" } },
      } }]);
    }
  });

  it("keeps the one-token chat completion for chat models", async () => {
    const { calls, deps } = capture();
    await deps.warm("qwen3-coder-next-80b", new AbortController().signal);
    expect(calls).toEqual([{ url: "http://127.0.0.1:8091/v1/chat/completions", body: {
      model: "qwen3-coder-next-80b", messages: [{ role: "user", content: "." }], max_tokens: 1, temperature: 0,
    } }]);
  });

  it("matches the reviewed manual-promotion warm-up shape for System One", () => {
    const ours = gateBWarmupRequest("clef-flash");
    const reviewed = manualWarmupRequest({ api: "systemone" } as Parameters<typeof manualWarmupRequest>[0], "clef-flash");
    expect(ours.path).toBe(reviewed.path);
    expect(Object.keys(ours.body).sort()).toEqual(Object.keys(reviewed.body).sort());
  });
});

describe("requiredUsableBytes", () => {
  it("takes the largest budgeted step, counts both models of a pair, and adds the 8 GiB floor", () => {
    const plan = buildGateBPlan({
      roster: ["u", "big1", "big2"], budgeted: new Set(["big1", "big2"]), big: ["big1", "big2"], pairs: [["big1", "big2"]],
    });
    const budgets = new Map([["big1", 59 * GIB], ["big2", 74 * GIB]]);
    expect(requiredUsableBytes(plan, budgets)).toBe((59 + 74 + 8) * GIB);
    const noPairs = buildGateBPlan({ roster: ["u", "big1", "big2"], budgeted: new Set(["big1", "big2"]), big: ["big1", "big2"] });
    expect(requiredUsableBytes(noPairs, budgets)).toBe((74 + 8) * GIB);
    // Unbudgeted models count 0; the floor still applies.
    const onlyUnbudgeted = buildGateBPlan({ roster: ["u"], budgeted: new Set(), big: [] });
    expect(requiredUsableBytes(onlyUnbudgeted, budgets)).toBe(8 * GIB);
  });
});

describe("pair budgets (INFER-624)", () => {
  it("counts the larger model when the roster has no groups, the sum otherwise", () => {
    const plan = buildGateBPlan({ roster: ["x", "y"], budgeted: new Set(["x", "y"]), big: [], pairs: [["x", "y"]] });
    const budgets = new Map([["x", 50 * GIB], ["y", 40 * GIB]]);
    const step = plan.steps.find((s) => s.kind === "pair")!;
    expect(stepRequiredBytes(step, budgets, true)).toBe(50 * GIB);
    expect(stepRequiredBytes(step, budgets, false)).toBe(90 * GIB);
    expect(requiredUsableBytes(plan, budgets, true)).toBe(58 * GIB);
    expect(requiredUsableBytes(plan, budgets)).toBe(98 * GIB);
    expect(rosterEvictsBeforeLoad("models:\n  x:\n    cmd: y\n")).toBe(true);
    expect(rosterEvictsBeforeLoad("models:\n  x: {}\ngroups:\n  g:\n    swap: false\n")).toBe(false);
    expect(rosterEvictsBeforeLoad("models:\n  x:\n    cmd: |\n      echo groups: no\n")).toBe(true);
    // INFER-746: a matrix keeps models loaded together too, in either place llama-swap reads it.
    expect(rosterEvictsBeforeLoad("matrix:\n  sets: {}\nmodels:\n  x: {}\n")).toBe(false);
    expect(rosterEvictsBeforeLoad("routing:\n  router:\n    use: matrix\nmodels:\n  x: {}\n")).toBe(false);
    // Fails closed on anything that does not prove a groupless block-YAML config (agy r1).
    expect(rosterEvictsBeforeLoad('  "a":\n  "b":\n')).toBe(false); // op gate-b's key-only roster snapshot
    expect(rosterEvictsBeforeLoad("")).toBe(false);
    expect(rosterEvictsBeforeLoad('models:\n  x: {}\n"groups":\n  g: {}\n')).toBe(false);
    expect(rosterEvictsBeforeLoad("\uFEFFmodels:\n  x: {}\ngroups: {}\n")).toBe(false);
    expect(rosterEvictsBeforeLoad('{"models": {"x": {}}}')).toBe(false);
    expect(rosterEvictsBeforeLoad("x-d: &d\n  groups: {}\n<<: *d\nmodels:\n  x: {}\n")).toBe(false);
    expect(rosterEvictsBeforeLoad("x: &g groups\n*g :\n  g: {}\nmodels:\n  x: {}\n")).toBe(false);
    expect(rosterEvictsBeforeLoad("!!str groups:\n  g: {}\nmodels:\n  x: {}\n")).toBe(false);
    expect(rosterEvictsBeforeLoad('"gro\\u0075ps":\n  g: {}\nmodels:\n  x: {}\n')).toBe(false);
    expect(rosterEvictsBeforeLoad("# c\n{ models: {x: {}}, groups: {} }\n")).toBe(false);
  });
});

describe("runHeadroom", () => {
  it("raises the need to the prior's own reload and credits its reclaim", () => {
    const budgets = new Map([["prior", 90 * GIB]]);
    const inputs = { requiredUsableBytes: 82 * GIB, budgets, reclaim: new Map([["prior", 30 * GIB]]), evictsBeforeLoad: true };
    expect(runHeadroom(inputs, "prior")).toEqual({ requiredBytes: 98 * GIB, priorReclaimBytes: 30 * GIB, budgets, evictsBeforeLoad: true, reclaim: inputs.reclaim });
    expect(runHeadroom(inputs, null)).toMatchObject({ requiredBytes: 82 * GIB, priorReclaimBytes: 0 });
    expect(runHeadroom(inputs, "unbudgeted")).toMatchObject({ requiredBytes: 82 * GIB, priorReclaimBytes: 0 });
  });
});

describe("selectPairs (INFER-558, 2026-12-19)", () => {
  it("skips the default pairs while a pair counts both budgets", () => {
    expect(selectPairs([], false)).toEqual([]);
  });
  it("uses the default pairs once eviction is verified", () => {
    expect(selectPairs([], true)).toBe(DEFAULT_PAIRS);
  });
  it("rejects a --pair without a value instead of falling back to the defaults (Codex #675 P2)", () => {
    expect(() => selectPairs(["--pair"], false)).toThrow(/--pair needs a value/);
    expect(() => selectPairs(["--pair", "--no-pairs"], false)).toThrow(/--pair needs a value/);
    expect(() => flags("--protected", ["--protected"])).toThrow(/needs a value/);
  });
  it("a group-free roster snapshot does not unlock default pairs or the larger-of-two rule (Codex #675 P3)", () => {
    const config = ["models:", '  "qwen3-coder-next-80b":', '  "gpt-oss-120b":', '  "qwen35-122b-a10b":', '  "small":', ""].join("\n");
    const budgets = "qwen3-coder-next-80b=59:43,gpt-oss-120b=74:55,qwen35-122b-a10b=94:65,small=8:4";
    const defaults = planFromSnapshot(config, budgets, []);
    expect(defaults.fileSuggestsEviction).toBe(true);
    expect(defaults.evictsBeforeLoad).toBe(false);
    expect(defaults.plan.pairs).toEqual([]);
    expect(defaults.requiredUsableBytes).toBe((74 + 8) * 1024 ** 3);
    const explicit = planFromSnapshot(config, budgets, ["--pair", "gpt-oss-120b:qwen35-122b-a10b"]);
    expect(explicit.plan.pairs).toEqual([["gpt-oss-120b", "qwen35-122b-a10b"]]);
    expect(explicit.requiredUsableBytes).toBe((74 + 94 + 8) * 1024 ** 3);
  });
  it("--models sizes the headroom by the chosen models, and refuses an empty or repeated choice (INFER-690)", () => {
    const config = ["models:", '  "qwen35-122b-a10b":', '  "loom":', ""].join("\n");
    const chosen = planFromSnapshot(config, "qwen35-122b-a10b=91:61,loom=69", ["--models", "loom"]);
    expect(chosen.plan.big).toEqual(["loom"]);
    expect(chosen.requiredUsableBytes).toBe((69 + 8) * 1024 ** 3);
    expect(() => planFromSnapshot(config, "loom=69", ["--models"])).toThrow(/needs a value/);
    expect(() => planFromSnapshot(config, "loom=69", ["--models", "loom", "--models", "loom"])).toThrow(/once/);
    expect(() => planFromSnapshot(config, "loom=69", ["--models", "loom,"])).toThrow(/not in the live roster/);
  });
  it("honours explicit choices either way", () => {
    expect(selectPairs(["--pair", "a:b"], false)).toEqual([["a", "b"]]);
    expect(selectPairs(["--no-pairs"], true)).toEqual([]);
  });
});

describe("INFER-655 gate-b runner approval guards", () => {
  const runnerSha = "a".repeat(40);
  const liveSha = "b".repeat(64);
  const rosterSha = "c".repeat(64);
  const inputsSha = "d".repeat(64);
  const gatewaySha = "e".repeat(40);
  const baseEnv: NodeJS.ProcessEnv = {
    GATE_B_APPROVED_RUNNER: runnerSha,
    GATE_B_APPROVED_CONFIG_SHA12: liveSha.slice(0, 12),
    GATE_B_APPROVED_ROSTER_SHA12: rosterSha.slice(0, 12),
    GATE_B_APPROVED_INPUTS_SHA12: inputsSha.slice(0, 12),
    GATE_B_APPROVED_LOADS: "19",
    GATE_B_APPROVED_RESIDENTS: "qwen3-30b-instruct",
    GATE_B_APPROVED_GATEWAY: gatewaySha,
  };
  const baseInputs = {
    liveConfigSha256: liveSha,
    configSha256: rosterSha,
    inputsSha256: inputsSha,
    runnerRelease: runnerSha,
    plan: { steps: [], loads: 19, unbudgeted: [], roster: [], pairs: [] },
  };

  it("passes when every approval pin matches and rejects drift on any input", () => {
    expect(gateBApprovalPinProblems(baseEnv, baseInputs, true)).toEqual([]);
    expect(gateBApprovalPinProblems({}, baseInputs, false)).toEqual([]);
    expect(gateBApprovalPinProblems(baseEnv, baseInputs, false).join(" ")).toContain("uncommitted");
    expect(gateBApprovalPinProblems(baseEnv, { ...baseInputs, runnerRelease: "f".repeat(40) }, true).join(" ")).toContain("runner checkout");
    expect(gateBApprovalPinProblems(baseEnv, { ...baseInputs, liveConfigSha256: "f".repeat(64) }, true).join(" ")).toContain("config changed");
    expect(gateBApprovalPinProblems(baseEnv, { ...baseInputs, configSha256: "f".repeat(64) }, true).join(" ")).toContain("roster snapshot");
    expect(gateBApprovalPinProblems(baseEnv, { ...baseInputs, inputsSha256: "f".repeat(64) }, true).join(" ")).toContain("gateway inputs snapshot");
    expect(gateBApprovalPinProblems(baseEnv, { ...baseInputs, plan: { ...baseInputs.plan, loads: 20 } }, true).join(" ")).toContain("load count");
    expect(gateBApprovalPinProblems({ ...baseEnv, GATE_B_APPROVED_GATEWAY: "bad" }, baseInputs, true).join(" ")).toContain("GATE_B_APPROVED_GATEWAY");
  });

  it("closes and verifies the window on multi-resident or gateway drift with zero model operations", async () => {
    expect(checkOpeningApprovalDrift(baseEnv, [{ model: "qwen3-30b-instruct" }], `${gatewaySha}\n`)).toBeNull();
    expect(checkOpeningApprovalDrift(baseEnv, [], `${gatewaySha}\n`)).toBeNull(); // TTL unload allowed

    const restorable = { plan: { steps: [], roster: ["qwen3-30b-instruct", "other"] }, budgets: new Map([["qwen3-30b-instruct", 1], ["other", 1]]) };
    // A budget, or the default plan's own step for an unbudgeted model, makes the resident restorable.
    expect(unrestorableResident("qwen3-30b-instruct", restorable)).toBeNull();
    expect(unrestorableResident(null, restorable)).toBeNull();
    expect(unrestorableResident("qwen3-30b-instruct", { plan: { steps: [{ kind: "unbudgeted", model: "qwen3-30b-instruct" }], roster: ["qwen3-30b-instruct"] }, budgets: new Map() })).toBeNull();

    for (const scenario of [
      {
        name: "two residents with unapproved extra",
        runningModels: [{ model: "qwen3-30b-instruct", state: "ready" }, { model: "unexpected-model", state: "ready" }],
        deployed: `${gatewaySha}\n`,
        expectText: "unexpected-model",
        inputs: restorable,
      },
      {
        name: "resident without a budget outside the plan (INFER-690)",
        runningModels: [{ model: "qwen3-30b-instruct", state: "ready" }],
        deployed: `${gatewaySha}\n`,
        expectText: "could not be restored",
        inputs: { plan: { steps: [{ kind: "cycle" as const, model: "loom", cycle: 1 }], roster: ["loom", "qwen3-30b-instruct"] }, budgets: new Map([["loom", 1]]) },
      },
      {
        name: "gateway redeployed after approval",
        runningModels: [{ model: "qwen3-30b-instruct", state: "ready" }],
        deployed: `${"1".repeat(40)}\n`,
        expectText: "redeployed",
        inputs: restorable,
      },
    ]) {
      const calls: string[] = [];
      let active = false;
      const mockFetch: typeof fetch = async (_input, init) => {
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as { action?: string } : null;
        calls.push(`${method}:${body?.action ?? ""}`);
        if (method === "POST" && body?.action === "open") {
          active = true;
          return new Response(JSON.stringify({
            token: "tok-1",
            evidence: { mode: "exclusive", startedAt: "2026-12-21T00:00:00Z", expiresAt: "2026-12-21T03:00:00Z", runningModels: scenario.runningModels },
          }), { status: 200 });
        }
        if (method === "POST" && body?.action === "close") {
          active = false;
          return new Response(JSON.stringify({ active: false }), { status: 200 });
        }
        return new Response(JSON.stringify({ active }), { status: 200 });
      };

      let refusedBeforeMutation = false;
      let modelOps = 0;
      let reason = "";
      const evidence = await runMaintenanceWindowCommand(
        { baseUrl: "http://127.0.0.1:8080", ttlSeconds: 3600, drainTimeoutSeconds: 60, abortBeforeExpirySeconds: 900, command: ["gate-b-calibration"] },
        {
          fetch: mockFetch,
          apiKey: "test-admin-key-12345",
          now: () => Date.parse("2026-12-21T00:00:00Z"),
          canReleaseWindow: () => refusedBeforeMutation,
          runChild: async (_cmd, opened) => {
            const opening = evaluateOpening(baseEnv, opened, scenario.deployed, scenario.inputs);
            if (!opening.ok) {
              refusedBeforeMutation = opening.refusedBeforeMutation;
              reason = opening.reason;
              return 1;
            }
            modelOps += 1;
            return 0;
          },
        },
      );
      expect(reason, scenario.name).toContain(scenario.expectText);
      expect(refusedBeforeMutation, scenario.name).toBe(true);
      expect(modelOps, scenario.name).toBe(0);
      expect(evidence.restored, scenario.name).toBe(true);
      expect(active, scenario.name).toBe(false);
      expect(calls, scenario.name).toEqual(["POST:open", "POST:close", "GET:"]);
    }

    // Ambiguous approved residency still retains the window (refusedBeforeMutation === false).
    const ambig = evaluateOpening(
      { ...baseEnv, GATE_B_APPROVED_RESIDENTS: "qwen3-30b-instruct,other" },
      { mode: "exclusive", startedAt: "2026-12-21T00:00:00Z", expiresAt: "2026-12-21T03:00:00Z", runningModels: [{ model: "qwen3-30b-instruct", state: "ready" }, { model: "other", state: "ready" }] },
      `${gatewaySha}\n`,
      { ...restorable, budgets: new Map() }, // also when a resident has no budget
    );
    expect(ambig).toMatchObject({ ok: false, refusedBeforeMutation: false });
  });
});
