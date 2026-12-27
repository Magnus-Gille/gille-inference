import { afterEach, describe, expect, it, vi } from "vitest";
import {
  admitHostMemory,
  admitHostMemoryWithLease,
  StartLeaseRegistry,
  type StartLease,
  abandonedStartLeaseMs,
  parseBackendStartTimeoutSeconds,
  dispatchHoldingLease,
  decideHostMemoryAdmission,
  parseHostMemoryBudgets,
  parseHostMemoryMode,
  parseOomKillCount,
  readOomKillCount,
  readPciDeviceGttUsed,
  readHostMemory,
  type HostMemoryAdmissionConfig,
  type HostMemorySnapshot,
} from "../src/homeserver/host-memory-admission.js";

const GIB = 1024 ** 3;

function gibMap(entries: Record<string, number>): Map<string, number> {
  return new Map(Object.entries(entries).map(([k, v]) => [k, Math.round(v * GIB)]));
}

/** `reclaimGib` is the declared lower bound on memory released by evicting a model. */
function cfg(
  budgetsGib: Record<string, number>,
  reserveGib = 12,
  reclaimGib: Record<string, number> = {},
): Pick<HostMemoryAdmissionConfig, "modelBudgetBytes" | "modelReclaimBytes" | "reserveBytes"> {
  return {
    modelBudgetBytes: gibMap(budgetsGib),
    modelReclaimBytes: gibMap(reclaimGib),
    reserveBytes: Math.round(reserveGib * GIB),
  };
}

function mem(totalGib: number, availableGib: number): HostMemorySnapshot {
  return {
    memTotalBytes: Math.round(totalGib * GIB),
    memAvailableBytes: Math.round(availableGib * GIB),
    cmaFreeBytes: null,
    gttUsedBytes: null,
    gttTotalBytes: null,
  };
}

describe("decideHostMemoryAdmission", () => {
  it("already resident (ready) needs no start", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [{ model: "big", state: "ready" }],
      memory: null,
      config: cfg({}),
    });
    expect([d.outcome, d.reason]).toEqual(["not_needed", "already_resident"]);
  });

  it.each(["stopping", "stopped", "shutdown", "something-new"])(
    "the requested model in state %s does not bypass the check",
    (state) => {
      const running = [{ model: "big", state }];
      const noBudget = decideHostMemoryAdmission({ requestedModel: "big", running, memory: mem(100, 90), config: cfg({}) });
      expect([noBudget.outcome, noBudget.reason]).toEqual(["refuse", "budget_unknown"]);
      const noMemory = decideHostMemoryAdmission({ requestedModel: "big", running, memory: null, config: cfg({ big: 10 }) });
      expect([noMemory.outcome, noMemory.reason]).toEqual(["refuse", "host_memory_unknown"]);
      // Its own reclaim estimate is never credited to itself.
      const self = decideHostMemoryAdmission({
        requestedModel: "big", running, memory: mem(100, 20), config: cfg({ big: 60 }, 12, { big: 60 }),
      });
      expect([self.outcome, self.evictionCreditBytes]).toEqual(["refuse", 0]);
    },
  );

  it("present in the starting state is a start in progress", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [{ model: "big", state: "starting" }],
      memory: null,
      config: cfg({}),
    });
    expect([d.outcome, d.reason]).toEqual(["not_needed", "start_in_progress"]);
  });

  it("fits only thanks to eviction credit of another ready model", () => {
    const config = cfg({ big: 48, other: 40 }, 12, { other: 40 });
    const input = { requestedModel: "big", memory: mem(100, 20), config };
    const without = decideHostMemoryAdmission({ ...input, running: [] });
    expect(without.reason).toBe("insufficient_memory");
    const withCredit = decideHostMemoryAdmission({ ...input, running: [{ model: "other", state: "ready" }] });
    expect([withCredit.outcome, withCredit.reason]).toEqual(["allow", "fits"]);
    expect(withCredit.evictionCreditBytes).toBe(40 * GIB);
    expect(withCredit.projectedAvailableBytes).toBe(60 * GIB);
    expect(withCredit.requiredBytes).toBe(60 * GIB);
  });

  it("INFER-569 credits each resident model once even if /running or creditRunning lists duplicates", () => {
    const config = cfg({ big: 48, other: 40 }, 12, { other: 25 });
    const dupes = [
      { model: "other", state: "ready" },
      { model: "other", state: "ready" },
    ];
    // 20 GiB free + 25 GiB (once) = 45 GiB < 60 GiB required (double count would give 70 GiB -> false allow).
    const viaRunning = decideHostMemoryAdmission({
      requestedModel: "big",
      running: dupes,
      memory: mem(100, 20),
      config,
    });
    expect(viaRunning.evictionCreditBytes).toBe(25 * GIB);
    expect([viaRunning.outcome, viaRunning.reason]).toEqual(["refuse", "insufficient_memory"]);

    const viaCreditRunning = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [{ model: "other", state: "ready" }],
      creditRunning: dupes,
      memory: mem(100, 20),
      config,
    });
    expect(viaCreditRunning.evictionCreditBytes).toBe(25 * GIB);
    expect([viaCreditRunning.outcome, viaCreditRunning.reason]).toEqual(["refuse", "insufficient_memory"]);

    const mixedStates = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [
        { model: "other", state: "stopping" },
        { model: "other", state: "ready" },
      ],
      memory: mem(100, 20),
      config,
    });
    expect(mixedStates.evictionCreditBytes).toBe(25 * GIB);
  });

  it("refuses an over-budget request", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [],
      memory: mem(100, 50),
      config: cfg({ big: 60 }),
    });
    expect([d.outcome, d.reason]).toEqual(["refuse", "insufficient_memory"]);
  });

  it("a resident model without a declared reclaim estimate gives no credit, even with a peak budget", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [{ model: "mystery", state: "ready" }],
      memory: mem(100, 20),
      config: cfg({ big: 60, mystery: 50 }),
    });
    expect(d.evictionCreditBytes).toBe(0);
    expect(d.outcome).toBe("refuse");
  });

  it("another model in a non-ready state gives no credit", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [{ model: "other", state: "stopping" }],
      memory: mem(100, 20),
      config: cfg({ big: 60, other: 40 }, 12, { other: 40 }),
    });
    expect(d.evictionCreditBytes).toBe(0);
    expect(d.outcome).toBe("refuse");
  });

  it("reserve boundary: exactly equal passes, one byte short refuses", () => {
    const config = cfg({ big: 60 }, 12);
    const exact: HostMemorySnapshot = { ...mem(200, 0), memAvailableBytes: 72 * GIB };
    expect(decideHostMemoryAdmission({ requestedModel: "big", running: [], memory: exact, config }).outcome).toBe("allow");
    const short = { ...exact, memAvailableBytes: 72 * GIB - 1 };
    expect(decideHostMemoryAdmission({ requestedModel: "big", running: [], memory: short, config }).outcome).toBe("refuse");
  });

  it("budget unknown refuses", () => {
    const d = decideHostMemoryAdmission({ requestedModel: "big", running: [], memory: mem(100, 90), config: cfg({}) });
    expect([d.outcome, d.reason]).toEqual(["refuse", "budget_unknown"]);
  });

  it("host memory unknown refuses", () => {
    const d = decideHostMemoryAdmission({ requestedModel: "big", running: [], memory: null, config: cfg({ big: 10 }) });
    expect([d.outcome, d.reason]).toEqual(["refuse", "host_memory_unknown"]);
  });

  it("residency unknown gives no credit", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: null,
      memory: mem(100, 20),
      config: cfg({ big: 60, other: 40 }, 12, { other: 40 }),
    });
    expect(d.residencyKnown).toBe(false);
    expect(d.evictionCreditBytes).toBe(0);
    expect(d.outcome).toBe("refuse");
  });

  it("caps credit at used memory", () => {
    // Declared 90 GiB resident, but only 30 GiB of the host is actually in use.
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [{ model: "other", state: "ready" }],
      memory: mem(100, 70),
      config: cfg({ big: 80, other: 90 }, 12, { other: 90 }),
    });
    expect(d.evictionCreditBytes).toBe(30 * GIB);
    expect(d.projectedAvailableBytes).toBe(100 * GIB);
  });

  it("a peak budget is not eviction credit: other tenants plus a small resident footprint refuse", () => {
    // 100 GiB host, 20 GiB available. The resident model's peak budget is 60 GiB but it actually
    // releases about 20 GiB; unrelated tenants hold the rest. Crediting the peak would approve a
    // 60 GiB start that cannot fit.
    const input = { requestedModel: "big", running: [{ model: "other", state: "ready" }], memory: mem(100, 20) };
    const d = decideHostMemoryAdmission({ ...input, config: cfg({ big: 60, other: 60 }, 12, { other: 20 }) });
    expect(d.evictionCreditBytes).toBe(20 * GIB);
    expect(d.projectedAvailableBytes).toBe(40 * GIB);
    expect([d.outcome, d.reason]).toEqual(["refuse", "insufficient_memory"]);
    const undeclared = decideHostMemoryAdmission({ ...input, config: cfg({ big: 60, other: 60 }) });
    expect(undeclared.evictionCreditBytes).toBe(0);
  });

  it("fits on raw MemAvailable but is refused once free CMA is subtracted", () => {
    const base = { requestedModel: "big", running: [], config: cfg({ big: 60 }) };
    const raw = mem(120, 75);
    expect(decideHostMemoryAdmission({ ...base, memory: raw }).outcome).toBe("allow");
    const d = decideHostMemoryAdmission({ ...base, memory: { ...raw, cmaFreeBytes: 13 * GIB } });
    expect([d.outcome, d.reason]).toEqual(["refuse", "insufficient_memory"]);
    expect(d.memAvailableBytes).toBe(75 * GIB);
    expect(d.cmaFreeBytes).toBe(13 * GIB);
    expect(d.usableAvailableBytes).toBe(62 * GIB);
    expect(d.projectedAvailableBytes).toBe(62 * GIB);
  });

  it("CmaFree absent behaves as before; CMA larger than MemAvailable floors usable at 0", () => {
    const base = { requestedModel: "big", running: [], config: cfg({ big: 60 }) };
    const d = decideHostMemoryAdmission({ ...base, memory: mem(120, 75) });
    expect([d.cmaFreeBytes, d.usableAvailableBytes]).toEqual([null, 75 * GIB]);
    const floored = decideHostMemoryAdmission({ ...base, memory: { ...mem(120, 5), cmaFreeBytes: 9 * GIB } });
    expect(floored.usableAvailableBytes).toBe(0);
  });

  it("the eviction credit cap does not hand free CMA memory back as capacity", () => {
    // 30 GiB is in use, so eviction can release at most 30 GiB. The 10 GiB of free CMA is neither
    // usable nor recoverable: 60 usable + 30 credit = 90, short of 80 + 12.
    const d = decideHostMemoryAdmission({
      requestedModel: "big",
      running: [{ model: "other", state: "ready" }],
      memory: { ...mem(100, 70), cmaFreeBytes: 10 * GIB },
      config: cfg({ big: 80, other: 90 }, 12, { other: 90 }),
    });
    expect(d.evictionCreditBytes).toBe(30 * GIB);
    expect(d.projectedAvailableBytes).toBe(90 * GIB);
    expect([d.outcome, d.reason]).toEqual(["refuse", "insufficient_memory"]);
  });

  it("carries GTT as evidence without affecting the decision", () => {
    const base = { requestedModel: "big", running: [], config: cfg({ big: 60 }) };
    const a = decideHostMemoryAdmission({ ...base, memory: { ...mem(100, 80), gttUsedBytes: 1, gttTotalBytes: 2 } });
    const b = decideHostMemoryAdmission({ ...base, memory: mem(100, 80) });
    expect(a.outcome).toBe(b.outcome);
    expect([a.gttUsedBytes, a.gttTotalBytes]).toEqual([1, 2]);
  });

  // ILLUSTRATIVE numbers only: NOT measured on the host, chosen to show the incident shape.
  describe("incident shape (illustrative, not measured)", () => {
    const config = cfg({ "model-a": 70, "model-b": 92 }, 12, { "model-a": 60 });
    const running = [{ model: "model-a", state: "ready" }];
    it("refused when other tenants hold memory (MemAvailable 30 GiB)", () => {
      const d = decideHostMemoryAdmission({ requestedModel: "model-b", running, memory: mem(122.7, 30), config });
      expect([d.outcome, d.reason]).toEqual(["refuse", "insufficient_memory"]);
    });
    it("allowed with MemAvailable 50 GiB", () => {
      const d = decideHostMemoryAdmission({ requestedModel: "model-b", running, memory: mem(122.7, 50), config });
      expect([d.outcome, d.reason]).toEqual(["allow", "fits"]);
    });
  });
});

describe("parseHostMemoryBudgets", () => {
  it("parses valid entries including decimals and drops invalid ones by name", () => {
    const { budgets, reclaim, invalid } = parseHostMemoryBudgets("a=70, b=1.5,c=0,d=-3,e=abc,f,=5,g=Infinity");
    expect(budgets.get("a")).toBe(70 * GIB);
    expect(budgets.get("b")).toBe(Math.round(1.5 * GIB));
    expect([...budgets.keys()]).toEqual(["a", "b"]);
    expect(reclaim.size).toBe(0);
    expect(invalid).toEqual(["c", "d", "e", "f", "(empty)", "g"]);
  });
  it("parses an optional reclaim estimate and drops the whole entry when it is invalid", () => {
    const { budgets, reclaim, invalid } = parseHostMemoryBudgets("a=70:55.5,b=40,c=50:60,d=50:x,e=50:,f=50:0,g=50:50");
    expect([...budgets.keys()]).toEqual(["a", "b", "g"]);
    expect(reclaim.get("a")).toBe(Math.round(55.5 * GIB));
    expect(reclaim.has("b")).toBe(false);
    expect(reclaim.get("g")).toBe(50 * GIB);
    // A reclaim estimate above the peak, non-numeric, empty or zero invalidates the entry.
    expect(invalid).toEqual(["c", "d", "e", "f"]);
  });
  it("a model id listed twice is ambiguous: every entry for it is dropped, with its reclaim estimate", () => {
    const { budgets, reclaim, invalid } = parseHostMemoryBudgets("other=60:50,other=10,big=50,other=5:5");
    expect([...budgets.keys()]).toEqual(["big"]);
    expect(reclaim.size).toBe(0);
    expect(invalid).toEqual(["other", "other", "other"]);
  });
  it.each(["other=60:50,other=bad", "other=bad,other=60:50", "other=60:50,other", "other,other=60:50"])(
    "a malformed duplicate also makes the id ambiguous: %s",
    (raw) => {
      const { budgets, reclaim, invalid } = parseHostMemoryBudgets(raw);
      expect(budgets.size).toBe(0);
      expect(reclaim.size).toBe(0);
      expect(invalid).toEqual(["other", "other"]);
    },
  );
  it("validates the converted byte value, not the GiB text", () => {
    // 1e-100 GiB rounds to 0 bytes and 1e300 GiB overflows a safe integer.
    const { budgets, reclaim, invalid } = parseHostMemoryBudgets("tiny=1e-100,huge=1e300:1e300,big=60:1e300,ok=1");
    expect([...budgets.keys()]).toEqual(["ok"]);
    expect(reclaim.size).toBe(0);
    expect(invalid).toEqual(["tiny", "huge", "big"]);
    for (const v of budgets.values()) expect(Number.isSafeInteger(v) && v > 0).toBe(true);
  });
  it("unset or blank yields nothing", () => {
    expect(parseHostMemoryBudgets(undefined)).toEqual({ budgets: new Map(), reclaim: new Map(), invalid: [] });
    expect(parseHostMemoryBudgets("  ")).toEqual({ budgets: new Map(), reclaim: new Map(), invalid: [] });
  });
});

describe("parseHostMemoryMode / config", () => {
  it("defaults to off for unset or invalid", () => {
    expect(parseHostMemoryMode(undefined)).toBe("off");
    expect(parseHostMemoryMode("on")).toBe("off");
    expect(parseHostMemoryMode("shadow")).toBe("shadow");
    expect(parseHostMemoryMode("enforce")).toBe("enforce");
  });
  describe("loadConfig", () => {
    const keys = [
      "HOMESERVER_HOST_MEMORY_ADMISSION",
      "HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB",
      "HOMESERVER_HOST_MEMORY_RESERVE_GIB",
      "HOMESERVER_HOST_MEMORY_RETRY_AFTER_SECONDS",
    ];
    afterEach(() => { for (const k of keys) delete process.env[k]; });
    // loadConfig() caches per module instance, so load a fresh module for each env.
    const freshLoad = async () => {
      vi.resetModules();
      return (await import("../src/homeserver/config.js")).loadConfig();
    };
    it("defaults: off, no budgets, 20 GiB reserve, 30 s", async () => {
      for (const k of keys) delete process.env[k];
      const c = (await freshLoad()).hostMemoryAdmission;
      expect(c.mode).toBe("off");
      expect(c.modelBudgetBytes.size).toBe(0);
      expect(c.reserveBytes).toBe(20 * GIB);
      expect(c.retryAfterSeconds).toBe(30);
    });
    it("reads the env vars", async () => {
      process.env["HOMESERVER_HOST_MEMORY_ADMISSION"] = "enforce";
      process.env["HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"] = "m=10:8";
      process.env["HOMESERVER_HOST_MEMORY_RESERVE_GIB"] = "4";
      process.env["HOMESERVER_HOST_MEMORY_RETRY_AFTER_SECONDS"] = "7";
      const c = (await freshLoad()).hostMemoryAdmission;
      expect([c.mode, c.modelBudgetBytes.get("m"), c.reserveBytes, c.retryAfterSeconds]).toEqual(["enforce", 10 * GIB, 4 * GIB, 7]);
      expect(c.modelReclaimBytes.get("m")).toBe(8 * GIB);
    });
  });
});

describe("readHostMemory", () => {
  const meminfo = "MemTotal:       1048576 kB\nMemFree: 1 kB\nMemAvailable:    524288 kB\nCmaFree:          1024 kB\n";
  const files = (m: Record<string, string>) => async (p: string): Promise<string> => {
    const v = m[p];
    if (v === undefined) throw new Error(`ENOENT: ${p}`);
    return v;
  };

  it("reads meminfo and the first readable GTT pair", async () => {
    const r = await readHostMemory(files({
      "/proc/meminfo": meminfo,
      "/sys/class/drm/card1/device/mem_info_gtt_used": "1234\n",
      "/sys/class/drm/card1/device/mem_info_gtt_total": "5678\n",
    }));
    expect(r).toEqual({
      ok: true,
      memory: { memTotalBytes: 1024 ** 3, memAvailableBytes: 512 * 1024 ** 2, cmaFreeBytes: 1024 * 1024, gttUsedBytes: 1234, gttTotalBytes: 5678 },
    });
  });

  it("stops at the first readable GTT pair so a later card cannot stall admission", async () => {
    const reads: string[] = [];
    const r = await readHostMemory(async (path: string) => {
      reads.push(path);
      if (path === "/proc/meminfo") return meminfo;
      if (path.startsWith("/sys/class/drm/card0/")) return "1\n";
      return new Promise<string>(() => {}); // a later card would hang
    });
    expect(r.ok && r.memory).toMatchObject({ gttUsedBytes: 1, gttTotalBytes: 1 });
    expect(reads.some((path) => path.includes("card1"))).toBe(false);
  });

  it("reads the serving GPU's GTT by PCI address and rejects anything else", async () => {
    const read = async (path: string) => {
      if (path === "/sys/bus/pci/devices/0000:c1:00.0/mem_info_gtt_used") return "4096\n";
      throw new Error("absent");
    };
    expect(await readPciDeviceGttUsed("0000:c1:00.0", read)).toBe(4096);
    expect(await readPciDeviceGttUsed("0000:c2:00.0", read)).toBeNull();
    const spy = vi.fn(read);
    for (const invalid of ["card0", "../0000:c1:00.0", "0000:c1:00.0/../x", "0000:C1:00.0 "]) {
      expect(await readPciDeviceGttUsed(invalid, spy)).toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("absent CmaFree line gives null", async () => {
    const r = await readHostMemory(files({ "/proc/meminfo": "MemTotal: 1048576 kB\nMemAvailable: 524288 kB\n" }));
    expect(r.ok && r.memory.cmaFreeBytes).toBe(null);
  });

  it("missing GTT files give null GTT fields but a valid snapshot", async () => {
    const r = await readHostMemory(files({ "/proc/meminfo": meminfo }));
    expect(r.ok).toBe(true);
    if (r.ok) expect([r.memory.gttUsedBytes, r.memory.gttTotalBytes]).toEqual([null, null]);
  });

  it("unreadable meminfo is an explicit failure carrying the cause", async () => {
    const r = await readHostMemory(files({}));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("ENOENT: /proc/meminfo");
  });

  it("unparseable meminfo is an explicit failure", async () => {
    const r = await readHostMemory(files({ "/proc/meminfo": "garbage" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/MemTotal/);
  });
});

describe("OOM kill counter", () => {
  it("parses the exact cumulative oom_kill counter", () => {
    expect(parseOomKillCount("nr_free_pages 42\noom_kill 17\n")).toBe(17);
    expect(parseOomKillCount("oom_kill 9007199254740991\n")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    "",
    "oom_kill",
    "oom_kill -1",
    "oom_kill 1.5",
    "oom_kill 9007199254740992",
    "oom_kill 17 extra",
    "oom_kill 17\noom_kill broken\n",
    "oom_kill broken\noom_kill 17\n",
  ])("rejects malformed or unsafe counter %j", (text) => {
    expect(parseOomKillCount(text)).toBeNull();
  });

  it("reads the counter through the injected file reader", async () => {
    await expect(readOomKillCount(async (path) => {
      expect(path).toBe("/proc/vmstat");
      return "oom_kill 23\n";
    })).resolves.toBe(23);
    await expect(readOomKillCount(async () => { throw new Error("private vmstat error"); })).resolves.toBeNull();
  });
});

describe("admitHostMemory orchestration", () => {
  const base = (mode: HostMemoryAdmissionConfig["mode"]): HostMemoryAdmissionConfig => ({
    mode,
    ...cfg({ big: 60 }),
    retryAfterSeconds: 30,
  });

  it("off performs no I/O", async () => {
    let calls = 0;
    const r = await admitHostMemory(base("off"), "big", { leases: new StartLeaseRegistry(),
      getRunning: async () => { calls++; return []; },
      readMemory: async () => { calls++; return { ok: false, error: "x" }; },
      log: () => { calls++; },
    });
    expect(r).toBeNull();
    expect(calls).toBe(0);
  });

  it("shadow logs one content-free record and never rejects", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = await admitHostMemory(base("shadow"), "big", { leases: new StartLeaseRegistry(),
      getRunning: async () => [],
      readMemory: async () => ({ ok: true, memory: mem(100, 10) }),
      log: (rec) => logs.push(rec),
    }, "big");
    expect(r).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: "host_memory_admission", mode: "shadow", model: "big", outcome: "refuse", reason: "insufficient_memory", enforced: false });
  });

  it("enforce rejects with the right code, without byte numbers in the message", async () => {
    const r = await admitHostMemory(base("enforce"), "big", { leases: new StartLeaseRegistry(),
      getRunning: async () => [],
      readMemory: async () => ({ ok: true, memory: mem(100, 10) }),
      log: () => {},
    });
    expect(r).toMatchObject({ code: "insufficient_memory", retryAfterSeconds: 30 });
    expect(r!.message).toContain("big");
    expect(r!.message).not.toMatch(/\d{6,}/);
  });

  it("residency failure and memory failure are recorded, not swallowed", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = await admitHostMemory(base("enforce"), "big", { leases: new StartLeaseRegistry(),
      getRunning: async () => { throw new Error("running down"); },
      readMemory: async () => ({ ok: false, error: "meminfo gone" }),
      log: (rec) => logs.push(rec),
    });
    expect(r).toMatchObject({ code: "memory_admission_unavailable", retryAfterSeconds: null, reason: "host_memory_unknown" });
    expect(logs[0]).toMatchObject({ residencyError: "running down", memoryError: "meminfo gone", residencyKnown: false });
  });

  it("logs only the caller's trusted label, never the raw requested model text", async () => {
    const logs: Record<string, unknown>[] = [];
    const secretShaped = "sk-live-0123456789abcdef-not-a-model";
    for (const label of [null, "unknown"]) {
      const r = await admitHostMemory(base("enforce"), secretShaped, { leases: new StartLeaseRegistry(),
        getRunning: async () => [],
        readMemory: async () => ({ ok: true, memory: mem(100, 90) }),
        log: (rec) => logs.push(rec),
      }, label);
      // The caller still sees its own input echoed in the refusal.
      expect(r).toMatchObject({ code: "memory_admission_unavailable", reason: "budget_unknown" });
      expect(r!.message).toContain(secretShaped);
    }
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l["model"])).toEqual(["unknown", "unknown"]);
    expect(JSON.stringify(logs)).not.toContain("sk-live");
  });

  it("a resident model in a non-start state is still checked and logged", async () => {
    const logs: Record<string, unknown>[] = [];
    const r = await admitHostMemory(base("enforce"), "big", { leases: new StartLeaseRegistry(),
      getRunning: async () => [{ model: "big", state: "stopping", ttlSeconds: null }],
      readMemory: async () => ({ ok: true, memory: mem(100, 10) }),
      log: (rec) => logs.push(rec),
    }, "big");
    expect(r).toMatchObject({ code: "insufficient_memory" });
    expect(logs).toHaveLength(1);
  });

  it("shadow never fails a request: throwing log sink, non-Error rejections", async () => {
    const r = await admitHostMemory(base("shadow"), "big", { leases: new StartLeaseRegistry(),
      getRunning: () => Promise.reject(undefined),
      readMemory: () => Promise.reject(null),
      log: () => { throw new Error("sink down"); },
    }, "big");
    expect(r).toBeNull();
    // A rejection value that cannot be converted to a string, and a getter that throws synchronously.
    const logs: Record<string, unknown>[] = [];
    const unprintable = await admitHostMemory(base("shadow"), "big", { leases: new StartLeaseRegistry(),
      getRunning: () => Promise.reject(Object.create(null)),
      readMemory: () => { throw Object.create(null); },
      log: (rec) => logs.push(rec),
    }, "big");
    expect(unprintable).toBeNull();
    expect(logs[0]).toMatchObject({ residencyError: "unprintable error value", memoryError: "unprintable error value" });
  });

  it("an expired residency observation is cancelled, and both observations share one deadline", async () => {
    let seen: AbortSignal | undefined;
    let settled = false;
    // Fake time: the answer comes at the one shared deadline, however slow the runner is. With a
    // deadline per observation it would take 120 ms.
    vi.useFakeTimers();
    try {
      const pending = admitHostMemory(base("enforce"), "big", { leases: new StartLeaseRegistry(),
        getRunning: (signal) => { seen = signal; return new Promise(() => {}); },
        readMemory: () => new Promise(() => {}),
        log: () => {},
        observationTimeoutMs: 60,
      }, "big").finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(59);
      expect(settled).toBe(false);
      expect(seen?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(seen?.aborted).toBe(true);
      expect(await pending).toMatchObject({ code: "memory_admission_unavailable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a completed observation is not aborted", async () => {
    let seen: AbortSignal | undefined;
    await admitHostMemory(base("shadow"), "big", { leases: new StartLeaseRegistry(),
      getRunning: async (signal) => { seen = signal; return []; },
      readMemory: async () => ({ ok: true, memory: mem(100, 90) }),
      log: () => {},
    }, "big");
    expect(seen?.aborted).toBe(false);
  });

  it("a throwing log sink does not turn an enforce allow into a failure", async () => {
    const r = await admitHostMemory(base("enforce"), "big", { leases: new StartLeaseRegistry(),
      getRunning: async () => [],
      readMemory: async () => ({ ok: true, memory: mem(100, 90) }),
      log: () => { throw new Error("sink down"); },
    }, "big");
    expect(r).toBeNull();
  });

  it("observations that never settle are bounded by the deadline", async () => {
    const never = <T>(): Promise<T> => new Promise<T>(() => {});
    const logs: Record<string, unknown>[] = [];
    const admitHung = async (mode: "shadow" | "enforce") => {
      let settled = false;
      const pending = admitHostMemory(base(mode), "big", { leases: new StartLeaseRegistry(),
        getRunning: () => never(),
        readMemory: () => never(),
        log: (rec) => logs.push(rec),
        observationTimeoutMs: 25,
      }, "big").finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(25);
      expect(settled).toBe(true);
      return pending;
    };
    vi.useFakeTimers();
    try {
      expect(await admitHung("shadow")).toBeNull();
      expect(logs[0]).toMatchObject({ residencyKnown: false, reason: "host_memory_unknown" });
      expect(String(logs[0]!["residencyError"])).toContain("timed out");
      // The residency read used the whole budget, so the memory read is skipped, not granted more.
      expect(String(logs[0]!["memoryError"])).toMatch(/timed out|deadline exhausted/);
      // Enforce fails closed on the same condition instead of hanging.
      expect(await admitHung("enforce")).toMatchObject({ code: "memory_admission_unavailable", reason: "host_memory_unknown" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("concurrent model starts (INFER-352)", () => {
  it("debits another model's start that has not reached ready", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "b",
      running: [{ model: "a", state: "starting" }],
      memory: mem(128, 80),
      config: cfg({ a: 40, b: 40 }),
    });
    // 80 usable - 40 in flight = 40 < 40 + 12 reserve.
    expect([d.outcome, d.reason, d.inFlightDebitBytes]).toEqual(["refuse", "insufficient_memory", 40 * GIB]);
  });

  it("debits each starting model once and never the requested model itself", () => {
    const d = decideHostMemoryAdmission({
      requestedModel: "b",
      running: [{ model: "a", state: "starting" }, { model: "a", state: "starting" }, { model: "b", state: "stopped" }],
      memory: mem(128, 100),
      config: cfg({ a: 40, b: 40 }),
    });
    expect(d.inFlightDebitBytes).toBe(40 * GIB);
    expect(d.outcome).toBe("allow");
  });
});

describe("start leases (INFER-352, ADR-008)", () => {
  const conf = (mode: HostMemoryAdmissionConfig["mode"], budgets: Record<string, number> = { a: 40, b: 40 }): HostMemoryAdmissionConfig => ({
    mode,
    ...cfg(budgets, 10),
    retryAfterSeconds: 30,
  });
  const deps = (leases: StartLeaseRegistry, running: () => Array<{ model: string; state: string }> = () => [], availableGib = 100) => ({
    leases,
    getRunning: async () => running() as never,
    readMemory: async () => ({ ok: true as const, memory: mem(128, availableGib) }),
    log: () => {},
  });

  it("debits a concurrent admitted start that /running does not show yet, until it is released", async () => {
    const leases = new StartLeaseRegistry();
    // 100 GiB free; each start needs 40 + 10 reserve. Both fit alone, not together.
    const first = await admitHostMemoryWithLease(conf("enforce"), "a", deps(leases, () => [], 85));
    expect(first).toMatchObject({ rejection: null });
    expect(first.lease).not.toBeNull();
    const second = await admitHostMemoryWithLease(conf("enforce"), "b", deps(leases, () => [], 85));
    expect(second.rejection).toMatchObject({ code: "insufficient_memory", reason: "insufficient_memory" });
    expect(second.lease).toBeNull();
    first.lease!.release();
    first.lease!.release(); // idempotent
    const third = await admitHostMemoryWithLease(conf("enforce"), "b", deps(leases, () => [], 85));
    expect(third.rejection).toBeNull();
  });

  it("linearizes concurrent decisions: the second sees the first's lease", async () => {
    const leases = new StartLeaseRegistry();
    const slowRunning = async () => { await new Promise((r) => setTimeout(r, 20)); return []; };
    const d = (model: string) => ({ ...deps(leases, () => [], 85), getRunning: slowRunning as never });
    const [x, y] = await Promise.all([
      admitHostMemoryWithLease(conf("enforce"), "a", d("a")),
      admitHostMemoryWithLease(conf("enforce"), "b", d("b")),
    ]);
    expect([x.rejection === null, y.rejection === null]).toEqual([true, false]);
  });

  it("checks a second request for an already-leased model normally, with its own lease", async () => {
    const leases = new StartLeaseRegistry();
    const logs: Record<string, unknown>[] = [];
    const first = await admitHostMemoryWithLease(conf("enforce"), "a", deps(leases, () => [], 85));
    const second = await admitHostMemoryWithLease(conf("enforce"), "a", { ...deps(leases, () => [], 85), log: (r) => logs.push(r) });
    // Its own model's lease is not debited, so it fits; a stranded lease never skips the check.
    expect(second.rejection).toBeNull();
    expect(logs[0]).toMatchObject({ outcome: "allow", reason: "fits", leaseDebitBytes: 0 });
    first.lease!.release();
    // The second holder still covers the start: b is still refused.
    const b = await admitHostMemoryWithLease(conf("enforce"), "b", deps(leases, () => [], 85));
    expect(b.rejection).not.toBeNull();
    second.lease!.release();
    expect(leases.size).toBe(0);
  });

  it("admitHostMemory (internal starters) never leaves a lease behind", async () => {
    const leases = new StartLeaseRegistry();
    expect(await admitHostMemory(conf("enforce"), "a", deps(leases, () => [], 85))).toBeNull();
    expect(leases.size).toBe(0);
  });

  it("does not debit leases of a model a snapshot shows starting or ready, and never double-counts", async () => {
    const leases = new StartLeaseRegistry();
    const first = await admitHostMemoryWithLease(conf("enforce"), "a", deps(leases, () => [], 85));
    expect(first.lease).not.toBeNull();
    // /running now shows a starting: only the stateless debit applies, once.
    const logs: Record<string, unknown>[] = [];
    await admitHostMemoryWithLease(conf("shadow"), "b", { ...deps(leases, () => [{ model: "a", state: "starting" }], 85), log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ inFlightDebitBytes: 40 * GIB, leaseDebitBytes: 0 });
    // a is ready: its memory is already out of MemAvailable, so its lease is held but not debited.
    const readyLogs: Record<string, unknown>[] = [];
    await admitHostMemoryWithLease(conf("shadow"), "b", { ...deps(leases, () => [{ model: "a", state: "ready" }], 85), log: (r) => readyLogs.push(r) });
    expect(readyLogs[0]).toMatchObject({ leaseDebitBytes: 0, suppressedLeaseBytes: 40 * GIB });
    expect(leases.active().map((l) => l.model)).toContain("a");
  });

  it("drops a lease nobody released at its deadline", async () => {
    let now = 0;
    const leases = new StartLeaseRegistry(() => now);
    const first = await admitHostMemoryWithLease(conf("enforce"), "a", { ...deps(leases, () => [], 85), leaseTtlMs: 1000 });
    expect(first.lease).not.toBeNull();
    now = 999;
    expect((await admitHostMemoryWithLease(conf("enforce"), "b", deps(leases, () => [], 85))).rejection).not.toBeNull();
    now = 1000;
    expect((await admitHostMemoryWithLease(conf("enforce"), "b", deps(leases, () => [], 85))).rejection).toBeNull();
  });

  it("enforce refuses while a concurrent start of undeclared size is in progress; shadow only logs it", async () => {
    const running = () => [{ model: "mystery", state: "starting" }];
    const enforce = await admitHostMemoryWithLease(conf("enforce"), "a", deps(new StartLeaseRegistry(), running));
    expect(enforce.rejection).toMatchObject({ code: "insufficient_memory", reason: "inflight_budget_unknown", retryAfterSeconds: 30 });
    const logs: Record<string, unknown>[] = [];
    const shadow = await admitHostMemoryWithLease(conf("shadow"), "a", { ...deps(new StartLeaseRegistry(), running), log: (r) => logs.push(r) });
    expect(shadow.rejection).toBeNull();
    expect(shadow.lease).not.toBeNull();
    expect(logs[0]).toMatchObject({ outcome: "refuse", reason: "inflight_budget_unknown", enforced: false });
  });

  it("shadow leases every start it lets through, even a refused one; off leases nothing", async () => {
    const leases = new StartLeaseRegistry();
    const refusedInShadow = await admitHostMemoryWithLease(conf("shadow"), "a", deps(leases, () => [], 5));
    expect(refusedInShadow).toMatchObject({ rejection: null });
    expect(refusedInShadow.lease).not.toBeNull();
    const off = await admitHostMemoryWithLease(conf("off"), "a", deps(leases));
    expect(off).toEqual({ rejection: null, lease: null });
    // A resident model needs no start, but its request holds a pinned lease in case it is evicted
    // before it is served.
    refusedInShadow.lease!.release();
    const resident = await admitHostMemoryWithLease(conf("enforce"), "b", deps(leases, () => [{ model: "b", state: "ready" }]));
    expect(resident.rejection).toBeNull();
    expect(resident.lease).not.toBeNull();
    resident.lease!.release();
  });

  it("a request for a ready model holds a pinned lease while another start could evict it", async () => {
    const leases = new StartLeaseRegistry();
    const c = { mode: "enforce" as const, ...cfg({ a: 50, b: 30, c: 55 }, 10), retryAfterSeconds: 30 };
    const competing = await admitHostMemoryWithLease(c, "b", deps(leases, () => [{ model: "a", state: "ready" }], 100));
    expect(competing.lease).not.toBeNull();
    // a is ready, but b's start may evict it before this request is served.
    const forA = await admitHostMemoryWithLease(c, "a", deps(leases, () => [{ model: "a", state: "ready" }], 100));
    expect(forA.rejection).toBeNull();
    expect(forA.lease).not.toBeNull();
    // An observation of the old a instance does not retire the pinned lease.
    const other = await admitHostMemoryWithLease(c, "c", deps(leases, () => [{ model: "a", state: "ready" }], 100));
    other.lease?.release();
    expect(leases.active().map((l) => l.model).sort()).toEqual(["a", "b"]);
    competing.lease!.release();
    // a was evicted and its reload is queued, absent from /running: its lease debits it.
    const logs: Record<string, unknown>[] = [];
    const late = await admitHostMemoryWithLease(c, "c", { ...deps(leases, () => [], 80), log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ leaseDebitBytes: 50 * GIB });
    expect(late.rejection).toMatchObject({ reason: "insufficient_memory" });
    forA.lease!.release();
  });

  it("a ready observation never ends an unanswered request's lease", async () => {
    const leases = new StartLeaseRegistry();
    const c = { mode: "shadow" as const, ...cfg({ a: 50, b: 10, c: 55 }, 10), retryAfterSeconds: 30 };
    const logs: Record<string, unknown>[] = [];
    // A1 starts a; A2 joins the visible start; A1 is answered.
    const a1 = await admitHostMemoryWithLease(c, "a", deps(leases, () => [], 200));
    const a2 = await admitHostMemoryWithLease(c, "a", deps(leases, () => [{ model: "a", state: "starting" }], 200));
    a1.lease!.release();
    // B sees a ready; A2 is still unanswered, so its lease survives.
    const b = await admitHostMemoryWithLease(c, "b", deps(leases, () => [{ model: "a", state: "ready" }], 200));
    // B evicted a; A2's reload is queued and absent from /running.
    await admitHostMemoryWithLease(c, "c", { ...deps(leases, () => [{ model: "b", state: "ready" }], 80), log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ leaseDebitBytes: 50 * GIB, outcome: "refuse" });
    a2.lease!.release();
    b.lease!.release();
  });

  it("a ready row the recheck no longer shows does not hide that model's lease", async () => {
    // a is pinned by an in-flight request; b's start (leased) evicts it between c's two reads.
    const leases = new StartLeaseRegistry();
    const c = { mode: "enforce" as const, ...cfg({ a: 50, b: 10, c: 55 }, 10), retryAfterSeconds: 30 };
    const forB = leases.acquire("b", 60_000);
    const forA = leases.acquire("a", 60_000);
    let calls = 0;
    const getRunning = async () => (calls++ === 0 ? [{ model: "a", state: "ready" }] : [{ model: "b", state: "ready" }]) as never;
    const logs: Record<string, unknown>[] = [];
    const result = await admitHostMemoryWithLease(c, "c", { ...deps(leases, () => [], 80), getRunning, log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ inFlightDebitBytes: 60 * GIB });
    expect(result.rejection).toMatchObject({ reason: "insufficient_memory" });
    forA.release();
    forB.release();
  });

  it("a residency read that hangs after a long queue wait stays an observation failure", async () => {
    const leases = new StartLeaseRegistry();
    let unblock!: () => void;
    const holder = leases.exclusive(() => new Promise<void>((resolve) => { unblock = resolve; }));
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => { readStarted = resolve; });
    const getRunning = () => { readStarted(); return new Promise<never>(() => {}); };
    // Fake time: 60 of 100 ms go to queueing, then the residency read starts and hangs until the
    // deadline. No dependence on the runner's scheduling.
    vi.useFakeTimers();
    try {
      const pending = admitHostMemoryWithLease(conf("enforce"), "a", { ...deps(leases), getRunning, observationTimeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(60);
      unblock();
      await holder;
      await started;
      await vi.advanceTimersByTimeAsync(100);
      expect((await pending).rejection).toMatchObject({ code: "memory_admission_unavailable", reason: "host_memory_unknown" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("budget used up by queueing before the memory read is a transient busy refusal", async () => {
    const leases = new StartLeaseRegistry();
    let unblock!: () => void;
    const holder = leases.exclusive(() => new Promise<void>((resolve) => { unblock = resolve; }));
    const readMemory = vi.fn(async () => ({ ok: true as const, memory: mem(128, 100) }));
    // Fake time: the residency read "takes" 20 ms, after 45 ms of the 60 ms budget went to waiting.
    const getRunning = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 20);
      return [] as never;
    });
    vi.useFakeTimers();
    try {
      const pending = admitHostMemoryWithLease(conf("enforce"), "a", { ...deps(leases), getRunning, readMemory, observationTimeoutMs: 60 });
      await vi.advanceTimersByTimeAsync(45);
      unblock();
      await holder;
      const result = await pending;
      expect(getRunning).toHaveBeenCalled();
      expect(result.rejection).toMatchObject({ code: "insufficient_memory", reason: "admission_busy" });
      expect(readMemory).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("credits eviction only for residents still ready after the memory read", async () => {
    const c = { mode: "enforce" as const, ...cfg({ a: 50, b: 55, r: 30 }, 10, { r: 30 }), retryAfterSeconds: 30 };
    const setup = async () => {
      const leases = new StartLeaseRegistry();
      const a = await admitHostMemoryWithLease(c, "a", deps(leases, () => [], 100));
      expect(a.rejection).toBeNull();
      return leases;
    };
    // r is ready in the first snapshot, then evicted by a's start before the memory read: 90 GiB
    // free already includes r's memory. Crediting it again would project 90 + 30 - 50 = 70 >= 65.
    const snapshots = (second: () => Array<{ model: string; state: string }>) => {
      let calls = 0;
      return async () => (calls++ === 0 ? [{ model: "r", state: "ready" }] : second()) as never;
    };
    const evicted = { ...deps(await setup(), () => [], 90), getRunning: snapshots(() => []) };
    expect((await admitHostMemoryWithLease(c, "b", evicted)).rejection).toMatchObject({ reason: "insufficient_memory" });
    const unknownLogs: Record<string, unknown>[] = [];
    const unknown = { ...deps(await setup(), () => [], 90), getRunning: snapshots(() => { throw new Error("down"); }), log: (r: Record<string, unknown>) => unknownLogs.push(r) };
    expect((await admitHostMemoryWithLease(c, "b", unknown)).rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(unknownLogs[0]).toMatchObject({ revalidation: "failed" });
    // Still ready after the read: its memory is still in use, so the credit stands.
    const stillReady = { ...deps(await setup(), () => [], 90), getRunning: snapshots(() => [{ model: "r", state: "ready" }]) };
    expect((await admitHostMemoryWithLease(c, "b", stillReady)).rejection).toBeNull();
  });

  it("bounds the decision-mutex wait by the admission deadline and never runs an expired decision", async () => {
    const leases = new StartLeaseRegistry();
    let unblock!: () => void;
    const holder = leases.exclusive(() => new Promise<void>((resolve) => { unblock = resolve; }));
    const getRunning = vi.fn(async () => [] as never);
    const logs: Record<string, unknown>[] = [];
    const waiting = { ...deps(leases), getRunning, observationTimeoutMs: 20, log: (r: Record<string, unknown>) => logs.push(r) };
    const enforce = await admitHostMemoryWithLease(conf("enforce"), "a", waiting);
    expect(enforce).toMatchObject({ rejection: { code: "insufficient_memory", reason: "admission_busy", retryAfterSeconds: 30 }, lease: null });
    const shadow = await admitHostMemoryWithLease(conf("shadow"), "a", waiting);
    expect(shadow.rejection).toBeNull();
    expect(shadow.lease).not.toBeNull();
    expect(logs.map((r) => r.reason)).toEqual(["admission_busy", "admission_busy"]);
    unblock();
    await holder;
    // The shadow busy lease never had its residency observed: a ready snapshot does not retire it.
    (await admitHostMemoryWithLease(conf("shadow"), "b", { ...deps(leases, () => [{ model: "a", state: "ready" }]), log: () => {} })).lease?.release();
    expect(leases.active().map((l) => l.model)).toContain("a");
    shadow.lease!.release();
    // The queue still advances, and neither expired waiter ran its decision.
    expect((await admitHostMemoryWithLease(conf("enforce"), "a", { ...deps(leases), getRunning })).rejection).toBeNull();
    expect(getRunning).toHaveBeenCalledTimes(1);
  });

  it("debits a start that appears only in the second snapshot", async () => {
    // x is an internal starter (no lease) that evicted r between the two reads.
    const c = { mode: "enforce" as const, ...cfg({ x: 50, b: 55, r: 30 }, 10, { r: 30 }), retryAfterSeconds: 30 };
    let calls = 0;
    const getRunning = async () => (calls++ === 0 ? [{ model: "r", state: "ready" }] : [{ model: "x", state: "starting" }]) as never;
    const logs: Record<string, unknown>[] = [];
    const b = await admitHostMemoryWithLease(c, "b", { ...deps(new StartLeaseRegistry(), () => [], 90), getRunning, log: (r) => logs.push(r) });
    expect(b.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(logs[0]).toMatchObject({ evictionCreditBytes: 0, inFlightDebitBytes: 50 * GIB });
  });

  it("an older snapshot never retires a lease issued after it was requested, and still debits it", async () => {
    const leases = new StartLeaseRegistry();
    const c = conf("shadow", { a: 40, b: 40, r: 30 });
    let late: StartLease | null = null;
    const logs: Record<string, unknown>[] = [];
    const getRunning = async () => {
      // A shadow lease for r is issued outside the mutex while this snapshot is in flight.
      late ??= leases.acquire("r", 60_000);
      return [{ model: "r", state: "ready" }] as never;
    };
    await admitHostMemoryWithLease(c, "b", { ...deps(leases, () => [], 100), getRunning, log: (r) => logs.push(r) });
    expect(leases.active().map((l) => l.model).sort()).toEqual(["b", "r"]);
    expect(logs[0]).toMatchObject({ leaseDebitBytes: 30 * GIB });
    late!.release();
  });

  it("debits a lease granted while the memory read runs", async () => {
    const leases = new StartLeaseRegistry();
    const c = conf("shadow", { a: 40, b: 40, r: 30 });
    let late: StartLease | null = null;
    const logs: Record<string, unknown>[] = [];
    const readMemory = async () => {
      late ??= leases.acquire("r", 60_000);
      return { ok: true as const, memory: mem(128, 100) };
    };
    await admitHostMemoryWithLease(c, "b", { ...deps(leases), readMemory, log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ leaseDebitBytes: 30 * GIB });
    late!.release();
  });

  it("debits a lease granted and released while the observations run", async () => {
    const leases = new StartLeaseRegistry();
    const c = conf("shadow", { a: 40, b: 40, r: 30 });
    const logs: Record<string, unknown>[] = [];
    const readMemory = async () => {
      // A short shadow start: leased and already answered before the memory read returns.
      leases.acquire("r", 60_000).release();
      return { ok: true as const, memory: mem(128, 100) };
    };
    await admitHostMemoryWithLease(c, "b", { ...deps(leases), readMemory, log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ leaseDebitBytes: 30 * GIB, activeLeases: 1 });
  });

  it("debits a resident that is reloading at revalidation", async () => {
    // x was ready, was evicted before the memory sample, and is starting again at the recheck.
    const c = { mode: "enforce" as const, ...cfg({ x: 50, b: 55 }, 10), retryAfterSeconds: 30 };
    let calls = 0;
    const getRunning = async () => (calls++ === 0 ? [{ model: "x", state: "ready" }] : [{ model: "x", state: "starting" }]) as never;
    const logs: Record<string, unknown>[] = [];
    const b = await admitHostMemoryWithLease(c, "b", { ...deps(new StartLeaseRegistry(), () => [], 90), getRunning, log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ inFlightDebitBytes: 50 * GIB });
    expect(b.rejection).toMatchObject({ reason: "insufficient_memory" });
  });

  it("debits another model that is already ready at revalidation but was absent before", async () => {
    // x started (unleased) and allocated after the memory sample; r stays resident.
    const c = { mode: "enforce" as const, ...cfg({ x: 50, b: 75, r: 30 }, 10, { r: 30 }), retryAfterSeconds: 30 };
    let calls = 0;
    const getRunning = async () => (calls++ === 0
      ? [{ model: "r", state: "ready" }]
      : [{ model: "r", state: "ready" }, { model: "x", state: "ready" }]) as never;
    const logs: Record<string, unknown>[] = [];
    const b = await admitHostMemoryWithLease(c, "b", { ...deps(new StartLeaseRegistry(), () => [], 90), getRunning, log: (r) => logs.push(r) });
    expect(logs[0]).toMatchObject({ evictionCreditBytes: 30 * GIB, inFlightDebitBytes: 50 * GIB });
    expect(b.rejection).toMatchObject({ reason: "insufficient_memory" });
  });

  it("an expired waiter never runs its decision, even when the handoff beats its timer", async () => {
    const leases = new StartLeaseRegistry();
    const holder = leases.exclusive(async () => {
      await Promise.resolve();
      const until = Date.now() + 40;
      while (Date.now() < until) { /* block timers past the waiter's deadline */ }
    });
    const critical = vi.fn(async () => "ran");
    const waiter = leases.exclusive(critical, 10, () => "expired");
    await holder;
    expect(await waiter).toBe("expired");
    expect(critical).not.toHaveBeenCalled();
    // The queue still advances.
    expect(await leases.exclusive(async () => "next")).toBe("next");
  });

  it("a request joining a visible start holds a lease that survives an unavailable snapshot", async () => {
    const leases = new StartLeaseRegistry();
    const joined = await admitHostMemoryWithLease(conf("enforce"), "a", deps(leases, () => [{ model: "a", state: "starting" }], 85));
    expect(joined.rejection).toBeNull();
    expect(joined.lease).not.toBeNull();
    // The next snapshot fails: a's start is still debited through the lease, so b does not fit.
    const unavailable = { ...deps(leases, () => [], 85), getRunning: async () => { throw new Error("down"); } };
    const b = await admitHostMemoryWithLease(conf("enforce"), "b", unavailable);
    expect(b.rejection).toMatchObject({ code: "insufficient_memory" });
    joined.lease!.release();
    expect((await admitHostMemoryWithLease(conf("enforce"), "b", unavailable)).rejection).toBeNull();
  });

  it("a TLS verification failure is proven not sent", async () => {
    const registry = new StartLeaseRegistry();
    for (const code of ["DEPTH_ZERO_SELF_SIGNED_CERT", "INVALID_PURPOSE"]) {
      const tls = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("tls"), { code }) });
      await expect(dispatchHoldingLease(registry.acquire("a", 60_000), async () => { throw tls; })).rejects.toThrow("fetch failed");
      expect(registry.size).toBe(0);
    }
  });

  it("dispatchHoldingLease releases only when every nested or aggregated failure is proven not sent", async () => {
    const registry = new StartLeaseRegistry();
    const take = () => registry.acquire("a", 60_000);
    const refused = (): Error => Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    const allRefused = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new AggregateError([refused(), refused()], "all"), { code: "ECONNREFUSED" }),
    });
    await expect(dispatchHoldingLease(take(), async () => { throw allRefused; })).rejects.toThrow("fetch failed");
    expect(registry.size).toBe(0);
    const mixed = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new AggregateError([refused(), Object.assign(new Error("reset"), { code: "ECONNRESET" })], "mixed"), { code: "ECONNREFUSED" }),
    });
    await expect(dispatchHoldingLease(take(), async () => { throw mixed; })).rejects.toThrow("fetch failed");
    expect(registry.size).toBe(1);
    const nested = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("wrap"), { cause: refused() }) });
    await expect(dispatchHoldingLease(take(), async () => { throw nested; })).rejects.toThrow("fetch failed");
    expect(registry.size).toBe(1);
    const hiddenReset = Object.assign(new AggregateError([refused()], "agg"), {
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    });
    await expect(dispatchHoldingLease(take(), async () => { throw hiddenReset; })).rejects.toThrow("agg");
    expect(registry.size).toBe(2);
    const shared = refused();
    const twice = new AggregateError([shared, shared], "twice");
    await expect(dispatchHoldingLease(take(), async () => { throw twice; })).rejects.toThrow("twice");
    expect(registry.size).toBe(2);
    const cyclic: Record<string, unknown> = new Error("loop") as never;
    cyclic.cause = cyclic;
    await expect(dispatchHoldingLease(take(), async () => { throw cyclic; })).rejects.toThrow("loop");
    expect(registry.size).toBe(3);
  });

  it("dispatchHoldingLease releases on an answer or a pre-dispatch throw, never on a failed call", async () => {
    const registry = new StartLeaseRegistry();
    const take = () => registry.acquire("a", 60_000);
    expect(await dispatchHoldingLease(take(), async () => "ok")).toBe("ok");
    expect(registry.size).toBe(0);
    expect(() => dispatchHoldingLease(take(), () => { throw new Error("stringify failed"); })).toThrow("stringify failed");
    expect(registry.size).toBe(0);
    await expect(dispatchHoldingLease(take(), async () => { throw new Error("aborted"); })).rejects.toThrow("aborted");
    expect(registry.size).toBe(1);
    for (const code of ["ECONNREFUSED", "ERR_INVALID_URL", "UND_ERR_CONNECT_TIMEOUT", "ENOTFOUND"]) {
      const notSent = Object.assign(new TypeError("fetch failed"), { cause: { code } });
      await expect(dispatchHoldingLease(take(), async () => { throw notSent; })).rejects.toThrow("fetch failed");
      expect(registry.size, code).toBe(1);
    }
    const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    await expect(dispatchHoldingLease(take(), async () => { throw reset; })).rejects.toThrow("fetch failed");
    expect(registry.size).toBe(2);
  });

  it("an abandoned call keeps its lease for the start bound, not for the whole call timeout (INFER-691)", async () => {
    const fourHours = 4 * 3_600_000;
    const bound = abandonedStartLeaseMs(900)!;
    expect(bound).toBe(1_830_000); // eviction and load may each take the backend's whole timeout
    let now = 0;
    const registry = new StartLeaseRegistry(() => now, bound);
    let changes = 0;
    registry.onChange(() => { changes++; });
    const debit = async () => (await admitHostMemoryWithLease(conf("enforce"), "b", deps(registry, () => [], 85))).rejection;
    const lease = registry.acquire("a", fourHours);
    now = 60_000;
    await expect(dispatchHoldingLease(lease, async () => { throw new DOMException("gone", "AbortError"); })).rejects.toThrow("gone");
    expect(changes).toBe(2); // acquired, then republished for m5-jobd with the shorter expiry
    expect(registry.startLeases()[0]!.expiresAtMs - Date.now()).toBeLessThanOrEqual(bound);
    now = 120_000;
    lease.abandon(); // a second report does not restart the clock
    now = 60_000 + bound - 1;
    expect(await debit()).toMatchObject({ reason: "insufficient_memory" });
    now += 1;
    expect(await debit()).toBeNull();
  });

  it("without a declared backend timeout an abandoned lease keeps its deadline (INFER-691)", () => {
    let now = 0;
    const registry = new StartLeaseRegistry(() => now, abandonedStartLeaseMs(parseBackendStartTimeoutSeconds(undefined)));
    registry.acquire("a", 4 * 3_600_000).abandon();
    now = 4 * 3_600_000 - 1;
    expect(registry.active()).toHaveLength(1);
    expect(["900", " 1 ", "0", "-5", "1.5", "15m", "86401", ""].map(parseBackendStartTimeoutSeconds))
      .toEqual([900, 1, undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it("a call still waiting keeps its lease to the call deadline, and abandoning never extends one (INFER-691)", () => {
    const bound = abandonedStartLeaseMs(900)!;
    let now = 0;
    const registry = new StartLeaseRegistry(() => now, bound);
    registry.acquire("waiting", 4 * 3_600_000);
    registry.acquire("short", 1_000).abandon();
    now = 1_000;
    expect(registry.active().map((l) => l.model)).toEqual(["waiting"]);
    now = bound + 1;
    expect(registry.active().map((l) => l.model)).toEqual(["waiting"]);
  });
});
