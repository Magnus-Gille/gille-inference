import { describe, expect, it, vi } from "vitest";
import {
  portFromArgv,
  portFromRunningRow,
  readUpstreamGenerations,
  startTimeFromStat,
} from "../src/homeserver/residency-generation.js";
import {
  admitHostMemoryWithLease,
  StartLeaseRegistry,
  type HostMemoryAdmissionConfig,
} from "../src/homeserver/host-memory-admission.js";

const GIB = 1024 ** 3;

describe("residency generation reader", () => {
  const stat = (start: string) => `1234 (llama server (x)) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 ${start} 20 21`;
  function fs(files: Record<string, string>) {
    return async (path: string) => {
      if (!(path in files)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files[path]!;
    };
  }

  it("parses ports and start times", () => {
    expect(portFromArgv(["llama-server", "--host", "127.0.0.1", "--port", "9001"])).toBe(9001);
    expect(portFromArgv(["x", "--port=9002"])).toBe(9002);
    expect(portFromArgv(["x", "--port", "9001", "--port", "9002"])).toBeNull();
    expect(portFromArgv(["x", "--port", "abc"])).toBeNull();
    expect(portFromArgv(["x"])).toBeNull();
    expect(startTimeFromStat(stat("777"))).toBe("777");
    expect(startTimeFromStat("garbage")).toBeNull();
    expect(portFromRunningRow({ proxy: "http://127.0.0.1:5801" })).toBe(5801);
    expect(portFromRunningRow({ cmd: "llama-server --port 5802 -m x.gguf" })).toBe(5802);
    expect(portFromRunningRow({})).toBeNull();
  });

  it("maps each port to boot:pid:starttime, skips exited processes and nulls ambiguous ports", async () => {
    const readText = fs({
      "/proc/sys/kernel/random/boot_id": "boot-1\n",
      "/cg": "10\n11\n12\n13\n",
      "/proc/10/cmdline": "llama-server\0--port\09001\0",
      "/proc/10/stat": stat("100"),
      "/proc/11/cmdline": "wrapper\0--port\09002\0",
      "/proc/11/stat": stat("110"),
      "/proc/12/cmdline": "llama-server\0--port=9002\0",
      "/proc/12/stat": stat("120"),
      // 13 exited between cgroup.procs and its reads.
    });
    const map = await readUpstreamGenerations({ cgroupProcsPath: "/cg", readText });
    expect(map.get(9001)).toBe("boot-1:10:100");
    expect(map.get(9002)).toBeNull();
    expect(map.size).toBe(2);
  });

  it("throws when the cgroup cannot be read", async () => {
    await expect(readUpstreamGenerations({ cgroupProcsPath: "/cg", readText: fs({ "/proc/sys/kernel/random/boot_id": "b" }) }))
      .rejects.toThrow();
  });
});

describe("eviction credit with a residency generation (INFER-557)", () => {
  // b needs 75 + 10 reserve = 85; 60 GiB free, so it fits only with r's 30 GiB reclaim credit.
  const conf: HostMemoryAdmissionConfig = {
    mode: "enforce",
    modelBudgetBytes: new Map([["b", 75 * GIB], ["r", 30 * GIB]]),
    modelReclaimBytes: new Map([["r", 30 * GIB]]),
    reserveBytes: 10 * GIB,
    retryAfterSeconds: 30,
  };
  function setup(generations: Array<Map<number, string | null> | Error> | undefined, rows = [{ model: "r", state: "ready", ttlSeconds: null, port: 9001 }], availableGib = 60) {
    const logs: Record<string, unknown>[] = [];
    let call = 0;
    const readGenerations = generations === undefined ? undefined : vi.fn(async () => {
      const next = generations[Math.min(call++, generations.length - 1)]!;
      if (next instanceof Error) throw next;
      return next;
    });
    const deps = {
      leases: new StartLeaseRegistry(),
      getRunning: vi.fn(async () => rows),
      readMemory: async () => ({ ok: true as const, memory: {
        memTotalBytes: 128 * GIB, memAvailableBytes: availableGib * GIB, cmaFreeBytes: null, gttUsedBytes: null, gttTotalBytes: null,
      } }),
      log: (r: Record<string, unknown>) => logs.push(r),
      ...(readGenerations === undefined ? {} : { readGenerations }),
    };
    return { deps, logs, readGenerations };
  }
  const g = (id: string | null) => new Map([[9001, id]]);

  it("a stable process identity keeps the credit", async () => {
    const s = setup([g("boot:10:100"), g("boot:10:100")]);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toBeNull();
    expect(s.logs[0]).toMatchObject({ creditGeneration: "proven", evictionCreditBytes: 30 * GIB, creditDeniedBytes: 0 });
    out.lease?.release();
  });

  it("a same-id reload between the reads earns no credit", async () => {
    const s = setup([g("boot:10:100"), g("boot:20:900")]);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", evictionCreditBytes: 0, creditDeniedBytes: 30 * GIB });
  });

  it("an unavailable or ambiguous identity earns no credit and never throws", async () => {
    for (const gens of [[new Error("EACCES")], [g(null), g(null)], [g("boot:10:100"), new Error("gone")]]) {
      const s = setup(gens);
      const out = await admitHostMemoryWithLease(conf, "b", s.deps);
      expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
      expect(s.logs[0]).toMatchObject({ creditGeneration: "unavailable", evictionCreditBytes: 0 });
    }
  });

  it("a row without a port earns no credit", async () => {
    const s = setup([g("boot:10:100")], [{ model: "r", state: "ready", ttlSeconds: null } as never]);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).not.toBeNull();
    expect(s.logs[0]).toMatchObject({ creditGeneration: "unavailable" });
  });

  it("without a generation source the decision is unchanged and logs no generation fields", async () => {
    const s = setup(undefined);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toBeNull();
    expect(s.logs[0]).not.toHaveProperty("creditGeneration");
    out.lease?.release();
  });

  it("the resident fast path reads no process identity", async () => {
    const s = setup([g("boot:10:100")]);
    const out = await admitHostMemoryWithLease(conf, "r", s.deps);
    expect(out.rejection).toBeNull();
    expect(s.readGenerations).not.toHaveBeenCalled();
    out.lease?.release();
  });

  it("a held lease for a ready model is suppressed only with a proven identity", async () => {
    // No reclaim credit here: 80 free, b needs 60 with reserve; r's held lease (30) decides.
    const c: HostMemoryAdmissionConfig = { ...conf, modelBudgetBytes: new Map([["b", 50 * GIB], ["r", 30 * GIB]]), modelReclaimBytes: new Map() };
    const proven = setup([g("boot:10:100"), g("boot:10:100")], undefined, 80);
    const held = proven.deps.leases.acquire("r", 60_000);
    const ok = await admitHostMemoryWithLease(c, "b", proven.deps);
    expect(ok.rejection).toBeNull();
    expect(proven.logs[0]).toMatchObject({ suppressedLeaseBytes: 30 * GIB, leaseDebitBytes: 0 });
    held.release();
    ok.lease?.release();

    const changed = setup([g("boot:10:100"), g("boot:20:900")], undefined, 80);
    const held2 = changed.deps.leases.acquire("r", 60_000);
    const refused = await admitHostMemoryWithLease(c, "b", changed.deps);
    expect(refused.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(changed.logs[0]).toMatchObject({ leaseDebitBytes: 30 * GIB, suppressedLeaseBytes: 0 });
    held2.release();
  });
});
