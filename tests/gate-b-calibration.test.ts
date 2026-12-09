import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GATE_B_LIMITS,
  analyseGateB,
  buildGateBPlan,
  parseHostSample,
  renderGateB,
  runGateB,
  type GateBDeps,
  type HostSample,
  type LoadResult,
  type ProtectedUnitState,
} from "../src/homeserver/gate-b-calibration.js";
import {
  CLEANUP_RESERVE_S,
  envFileValue,
  parsePairs,
  parseRunning,
  residentToRestore,
  windowTtlSeconds,
} from "../scripts/gate-b-calibration.js";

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
    expect(plan.steps.filter((s) => s.kind === "cycle")).toHaveLength(15);
    expect(plan.steps.at(-1)).toEqual({ kind: "pair", model: "gpt-oss-120b", partner: "qwen35-122b-a10b" });
    expect(plan.loads).toBe(1 + 15 + 2);
  });

  it("fails closed outside the roster or the envelope", () => {
    expect(() => buildGateBPlan({ roster: ["mellum"], budgeted: new Set() })).toThrow(/not in the live roster/);
    expect(() => buildGateBPlan({ roster: BIG, budgeted: new Set(BIG), pairs: [["gpt-oss-120b", "nope"]] })).toThrow(/pair/);
    expect(() => buildGateBPlan({ roster: BIG, budgeted: new Set(BIG), pairs: [["gpt-oss-120b", "gpt-oss-120b"]] })).toThrow(/two different/);
    const seven = Array.from({ length: 7 }, () => ["gpt-oss-120b", "qwen35-122b-a10b"] as [string, string]);
    expect(() => buildGateBPlan({ roster: BIG, budgeted: new Set(BIG), pairs: seven })).toThrow(/at most 6/);
    const many = Array.from({ length: 30 }, (_, i) => `m${i}`);
    expect(() => buildGateBPlan({ roster: [...BIG, ...many], budgeted: new Set(BIG) })).toThrow(/envelope allows 40/);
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
  it("applies the gate A rule to the worst drop and the smallest reclaim", () => {
    const base = { startedAt: "", loadMs: 1, status: 200, ok: true, maxGttUsedBytes: 30 * GIB, maxPsiFullAvg10: 0 };
    const results: LoadResult[] = [
      { ...base, step: { kind: "cycle", model: "a", cycle: 1 }, model: "a", baselineUsableBytes: 100 * GIB, minUsableBytes: 70 * GIB, afterUnloadUsableBytes: 99 * GIB },
      { ...base, step: { kind: "cycle", model: "a", cycle: 2 }, model: "a", baselineUsableBytes: 100 * GIB, minUsableBytes: 75 * GIB, afterUnloadUsableBytes: 96 * GIB },
      { ...base, step: { kind: "cycle", model: "a", cycle: 3 }, model: "a", ok: false, status: 500, baselineUsableBytes: 100 * GIB, minUsableBytes: 0, afterUnloadUsableBytes: null },
    ];
    const [a] = analyseGateB(results);
    expect(a).toMatchObject({ model: "a", loads: 2, maxDropGiB: 30, minReclaimGiB: 21, proposedPeakGiB: Math.ceil(30 + 4.5), proposedReclaimGiB: Math.floor(0.85 * 21), maxGttGiB: 30 });
    expect(renderGateB(analyseGateB(results), null)).toContain("| a | 2 | 30 | 21 | 35 | 17 | 30 |");
  });
});

describe("runGateB", () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  const unit: ProtectedUnitState = { unit: "llama-swap.service", activeState: "active", mainPid: "10", restarts: "0", memoryLimits: "x" };

  function fakeHost(opts: { modelBytes?: number; oomAt?: number; strayResident?: string; protectedChangeAt?: number } = {}) {
    const resident = new Set<string>();
    const calls: string[] = [];
    let protectedReads = 0;
    const deps: GateBDeps = {
      now: () => Date.now(),
      sleep: (ms, signal) => new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const t = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
      }),
      readSample: async (): Promise<HostSample> => ({
        t: Date.now(),
        usableBytes: 100 * GIB - resident.size * (opts.modelBytes ?? 20 * GIB),
        memAvailableBytes: 100 * GIB,
        gttUsedBytes: resident.size * GIB,
        psiFullAvg10: 0,
        oomKill: opts.oomAt !== undefined && Date.now() >= opts.oomAt ? 1 : 0,
      }),
      readProtected: async () => {
        protectedReads += 1;
        return [opts.protectedChangeAt !== undefined && protectedReads >= opts.protectedChangeAt ? { ...unit, mainPid: "11" } : unit];
      },
      running: async () => [...resident].map((model) => ({ model, state: "ready" })),
      warm: async (model) => {
        calls.push(`warm ${model}`);
        await new Promise((r) => setTimeout(r, 1_000));
        resident.clear();
        resident.add(model);
        if (opts.strayResident) resident.add(opts.strayResident);
        return { ok: true, status: 200 };
      },
      unloadAll: async () => { calls.push("unload"); resident.clear(); },
      writeSample: () => {},
      log: () => {},
    };
    return { deps, calls, resident };
  }

  it("measures each step and always ends unloaded", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost();
    const promise = runGateB(plan, host.deps, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(120_000);
    const outcome = await promise;
    expect(outcome.aborted).toBeNull();
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]).toMatchObject({ model: "a", ok: true, baselineUsableBytes: 100 * GIB, minUsableBytes: 80 * GIB, afterUnloadUsableBytes: 100 * GIB });
    expect(host.calls.at(-1)).toBe("unload");
    expect(host.resident.size).toBe(0);
  });

  it("aborts on an oom_kill increase and still unloads", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(), big: [] });
    const host = fakeHost({ oomAt: 15_000 });
    const promise = runGateB(plan, host.deps, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(200_000);
    const outcome = await promise;
    expect(outcome.aborted).toBe("oom_kill counter increased");
    expect(host.resident.size).toBe(0);
    expect(host.calls.at(-1)).toBe("unload");
  });

  it("aborts when usable memory falls below 8 GiB", async () => {
    const plan = buildGateBPlan({ roster: ["a"], budgeted: new Set(), big: [] });
    const host = fakeHost({ modelBytes: 95 * GIB });
    const promise = runGateB(plan, host.deps, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await promise).aborted).toBe("usable memory fell below 8 GiB");
    expect(host.resident.size).toBe(0);
  });

  it("aborts on an unplanned resident or a protected-unit change", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(), big: [] });
    const stray = fakeHost({ strayResident: "b" });
    const p1 = runGateB(plan, stray.deps, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await p1).aborted).toBe("a model the step did not load became resident");
    expect(stray.resident.size).toBe(0);

    const changed = fakeHost({ protectedChangeAt: 2 });
    const p2 = runGateB(plan, changed.deps, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(200_000);
    const out = await p2;
    expect(out.aborted).toMatch(/protected service changed/);
    expect(out.results).toHaveLength(0);
  });

  it("stops when the maintenance window signal ends", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(), big: [] });
    const host = fakeHost();
    const window = new AbortController();
    const promise = runGateB(plan, host.deps, window.signal);
    await vi.advanceTimersByTimeAsync(5_000);
    window.abort(new Error("window ending"));
    await vi.advanceTimersByTimeAsync(10_000);
    const outcome = await promise;
    expect(outcome.aborted).toBe("the maintenance window is ending");
    expect(host.resident.size).toBe(0);
  });

  it("records eviction on a pair step", async () => {
    const plan = buildGateBPlan({ roster: ["a", "b"], budgeted: new Set(["a", "b"]), big: [], pairs: [["a", "b"]] });
    const host = fakeHost();
    const promise = runGateB(plan, host.deps, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(200_000);
    const outcome = await promise;
    expect(outcome.aborted).toBeNull();
    expect(outcome.results[0]).toMatchObject({ model: "a", evicted: ["a"] });
    expect(host.calls).toContain("warm b");
  });
});

describe("gate B CLI helpers", () => {
  it("bounds the TTL by the approved window end and refuses a short remainder", () => {
    const end = Date.parse("2026-12-10T05:00:00Z");
    expect(windowTtlSeconds(Date.parse("2026-12-10T02:00:00Z"), end)).toBe(3 * 3600 - 60 - 120);
    expect(windowTtlSeconds(Date.parse("2026-12-10T01:00:00Z"), end)).toBe(GATE_B_LIMITS.maxWindowMs / 1000);
    expect(() => windowTtlSeconds(Date.parse("2026-12-10T04:30:00Z"), end)).toThrow(/30 minutes/);
    expect(CLEANUP_RESERVE_S).toBeLessThan(windowTtlSeconds(Date.parse("2026-12-10T02:00:00Z"), end));
  });

  it("parses env files, pairs and /running", () => {
    expect(envFileValue("A=1\nexport HOMESERVER_X=\"a=1:2,b=3\"\n", "HOMESERVER_X")).toBe("a=1:2,b=3");
    expect(envFileValue("A=1\n", "B")).toBeUndefined();
    expect(parsePairs(["a:b"])).toEqual([["a", "b"]]);
    expect(() => parsePairs(["a"])).toThrow(/a:b/);
    expect(parseRunning({ running: [{ model: "a", state: "ready", cmd: "x" }] })).toEqual([{ model: "a", state: "ready" }]);
    expect(() => parseRunning({})).toThrow(/malformed/);
  });

  it("restores at most one ready resident", () => {
    const opened = (rows: Array<{ model: string; state: string }>) => ({ mode: "exclusive" as const, startedAt: "", expiresAt: "", runningModels: rows.map((r) => ({ ...r, ttlSeconds: null })) });
    expect(residentToRestore(opened([]))).toBeNull();
    expect(residentToRestore(opened([{ model: "a", state: "ready" }, { model: "b", state: "stopping" }]))).toBe("a");
    expect(() => residentToRestore(opened([{ model: "a", state: "ready" }, { model: "b", state: "ready" }]))).toThrow(/ambiguous/);
  });
});
