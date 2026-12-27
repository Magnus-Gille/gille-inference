import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import type { AddressInfo } from "node:net";
import { getRunningSnapshot } from "../src/homeserver/llamaswap-admin.js";
import {
  isLoopbackOrigin,
  portFromArgv,
  portFromRunningRow,
  readUpstreamGenerations,
  startTimeFromStat,
} from "../src/homeserver/residency-generation.js";
import {
  admitHostMemoryWithLease,
  createModelStartAdmission,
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
    // Only a loopback proxy names a local process.
    expect(portFromRunningRow({ proxy: "http://localhost:5803" })).toBe(5803);
    expect(portFromRunningRow({ proxy: "http://10.0.0.5:5801", cmd: "llama-server --port 5801" })).toBeNull();
    expect(portFromRunningRow({ proxy: "not a url" })).toBeNull();
  });

  it("maps each port to boot:pid:starttime, skips exited processes and nulls ambiguous ports", async () => {
    const readText = fs({
      "/proc/sys/kernel/random/boot_id": "boot-1\n",
      "/cg": "10\n11\n12\n13\n",
      "/proc/10/cmdline": "llama-server\x00--port\x009001\x00",
      "/proc/10/stat": stat("100"),
      "/proc/11/cmdline": "wrapper\x00--port\x009002\x00",
      "/proc/11/stat": stat("110"),
      "/proc/12/cmdline": "llama-server\x00--port=9002\x00",
      "/proc/12/stat": stat("120"),
      // 13 exited between cgroup.procs and its reads.
    });
    const map = await readUpstreamGenerations({ cgroupProcsPath: "/cg", readText });
    expect(map.get(9001)).toBe("boot-1:10:100");
    expect(map.get(9002)).toBeNull();
    expect(map.size).toBe(2);
  });

  it("gives a wrapper whose child serves no identity", async () => {
    const statOf = (pid: string, ppid: string, start: string) => `${pid} (x) S ${ppid} 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 ${start} 20 21`;
    const readText = fs({
      "/proc/sys/kernel/random/boot_id": "boot-1",
      "/cg": "10\n11\n",
      "/proc/10/cmdline": "wrapper\x00--port\x009001\x00",
      "/proc/10/stat": statOf("10", "1", "100"),
      "/proc/11/cmdline": "llama-server\x00-c\x00cfg.yaml\x00",
      "/proc/11/stat": statOf("11", "10", "110"),
    });
    expect((await readUpstreamGenerations({ cgroupProcsPath: "/cg", readText })).get(9001)).toBeNull();
  });

  it("stops reading once aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const readText = vi.fn(fs({ "/proc/sys/kernel/random/boot_id": "b", "/cg": "10" }));
    await expect(readUpstreamGenerations({ cgroupProcsPath: "/cg", readText, signal: controller.signal })).rejects.toThrow();
    expect(readText).not.toHaveBeenCalled();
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
    residencyGeneration: "procfs",
  };
  const off: HostMemoryAdmissionConfig = { ...conf, residencyGeneration: "off" };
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
    const out = await admitHostMemoryWithLease(off, "b", s.deps);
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
    // A proven reload is debited once, as an in-flight start; the lease is not counted again.
    expect(changed.logs[0]).toMatchObject({ inFlightDebitBytes: 30 * GIB, leaseDebitBytes: 0, suppressedLeaseBytes: 0 });
    held2.release();
  });

  it("a held lease for a ready model with an unavailable identity is debited", async () => {
    // As above: 80 free, b needs 60 with reserve, so r's 30 GiB lease decides.
    const c: HostMemoryAdmissionConfig = { ...conf, modelBudgetBytes: new Map([["b", 50 * GIB], ["r", 30 * GIB]]), modelReclaimBytes: new Map() };
    const s = setup([g(null), g(null)], undefined, 80);
    const held = s.deps.leases.acquire("r", 60_000);
    const refused = await admitHostMemoryWithLease(c, "b", s.deps);
    expect(refused.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ leaseDebitBytes: 30 * GIB, suppressedLeaseBytes: 0, inFlightDebitBytes: 30 * GIB });
    held.release();
  });

  it("a held lease for a model that is stopping is debited", async () => {
    const c: HostMemoryAdmissionConfig = { ...conf, modelBudgetBytes: new Map([["b", 50 * GIB], ["r", 30 * GIB]]), modelReclaimBytes: new Map() };
    const s = setup([g("boot:10:100")], [{ model: "r", state: "stopping", ttlSeconds: null, port: 9001 }], 80);
    const held = s.deps.leases.acquire("r", 60_000);
    const refused = await admitHostMemoryWithLease(c, "b", s.deps);
    expect(refused.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ leaseDebitBytes: 30 * GIB, suppressedLeaseBytes: 0 });
    held.release();
  });

  it("a port change in the closing snapshot is a reload: no credit, debited once", async () => {
    const s = setup([g("boot:10:100"), g("boot:10:100")]);
    let call = 0;
    s.deps.getRunning = vi.fn(async () => [{ model: "r", state: "ready", ttlSeconds: null, port: call++ < 2 ? 9001 : 9002 }]);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", evictionCreditBytes: 0, inFlightDebitBytes: 30 * GIB });
  });

  it("a detected reload is debited, so a sample taken before it cannot yield fits", async () => {
    // 90 GiB sampled free, b needs 85: fits without credit unless r's 30 GiB replacement is debited.
    const s = setup([g("boot:10:100"), g("boot:20:900")], undefined, 90);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", projectedAvailableBytes: 60 * GIB });
  });

  it("duplicate rows for one resident, or a shared port, earn no credit", async () => {
    const dup = setup([g("boot:10:100"), g("boot:10:100")], [
      { model: "r", state: "ready", ttlSeconds: null, port: 9001 },
      { model: "r", state: "ready", ttlSeconds: null, port: 9001 },
    ]);
    expect((await admitHostMemoryWithLease(conf, "b", dup.deps)).rejection).not.toBeNull();
    expect(dup.logs[0]).toMatchObject({ creditGeneration: "unavailable", evictionCreditBytes: 0 });

    const c: HostMemoryAdmissionConfig = { ...conf, modelReclaimBytes: new Map([["r", 30 * GIB], ["q", 30 * GIB]]) };
    const shared = setup([g("boot:10:100"), g("boot:10:100")], [
      { model: "r", state: "ready", ttlSeconds: null, port: 9001 },
      { model: "q", state: "ready", ttlSeconds: null, port: 9001 },
    ]);
    expect((await admitHostMemoryWithLease(c, "b", shared.deps)).rejection).not.toBeNull();
    expect(shared.logs[0]).toMatchObject({ evictionCreditBytes: 0 });
  });

  it("without a generation source duplicate ready rows are credited only once (INFER-569)", async () => {
    const s = setup(undefined, [
      { model: "r", state: "ready", ttlSeconds: null, port: 9001 },
      { model: "r", state: "ready", ttlSeconds: null, port: 9001 },
    ]);
    const out = await admitHostMemoryWithLease(off, "b", s.deps);
    expect(s.logs[0]).toMatchObject({ evictionCreditBytes: 30 * GIB });
    out.lease?.release();
  });

  it("a port change is debited even when no credit or lease is at stake, without procfs", async () => {
    const c: HostMemoryAdmissionConfig = { ...conf, modelReclaimBytes: new Map() };
    const s = setup([g("boot:10:100")], undefined, 90);
    let call = 0;
    s.deps.getRunning = vi.fn(async () => [{ model: "r", state: "ready", ttlSeconds: null, port: call++ === 0 ? 9001 : 9002 }]);
    const out = await admitHostMemoryWithLease(c, "b", s.deps);
    expect(s.readGenerations).not.toHaveBeenCalled();
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", projectedAvailableBytes: 60 * GIB });
  });

  it("a port change survives a failed closing identity read", async () => {
    const s = setup([g("boot:10:100"), new Error("gone")], undefined, 90);
    let call = 0;
    s.deps.getRunning = vi.fn(async () => [{ model: "r", state: "ready", ttlSeconds: null, port: call++ < 2 ? 9001 : 9002 }]);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", inFlightDebitBytes: 30 * GIB });
  });

  it("counts unproven residents on their own, even next to a proven reload", async () => {
    const c: HostMemoryAdmissionConfig = {
      ...conf,
      modelBudgetBytes: new Map([["b", 75 * GIB], ["r", 30 * GIB], ["q", 5 * GIB]]),
      modelReclaimBytes: new Map([["r", 30 * GIB], ["q", 5 * GIB]]),
    };
    const rows = [
      { model: "q", state: "ready", ttlSeconds: null, port: 9001 },
      { model: "r", state: "ready", ttlSeconds: null, port: 9002 },
    ];
    // q reloads (identity changes); r's identity is unavailable (ambiguous port).
    const gens = (q: string) => new Map<number, string | null>([[9001, q], [9002, null]]);
    const s = setup([gens("boot:10:100"), gens("boot:20:900")], rows, 100);
    await admitHostMemoryWithLease(c, "b", s.deps);
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", unprovenResidents: 1, evictionCreditBytes: 0 });
  });

  it("a configured procfs generation without a reader earns no credit", async () => {
    const s = setup(undefined);
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "unavailable", evictionCreditBytes: 0 });
  });

  it("a forced reload keeps its row, so a port it shares stays ambiguous", async () => {
    // b is resident and force-reloaded; r claims the same port, so r's identity proves nothing.
    const s = setup([g("boot:10:100"), g("boot:10:100")], [
      { model: "b", state: "ready", ttlSeconds: null, port: 9001 },
      { model: "r", state: "ready", ttlSeconds: null, port: 9001 },
    ]);
    const admit = createModelStartAdmission(conf, s.deps);
    await expect(admit("b", { forceStart: true })).rejects.toThrow();
    expect(s.logs[0]).toMatchObject({ evictionCreditBytes: 0, creditGeneration: "unavailable" });
  });

  it("a reload is debited when only two snapshots show ports that differ", async () => {
    const s = setup([g("boot:10:100"), g("boot:10:100")], undefined, 90);
    let call = 0;
    s.deps.getRunning = vi.fn(async () => {
      const n = call++;
      return [n === 0 ? { model: "r", state: "ready", ttlSeconds: null } : { model: "r", state: "ready", ttlSeconds: null, port: n === 1 ? 9001 : 9002 }];
    });
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", projectedAvailableBytes: 60 * GIB });
  });

  it("a resident that vanishes and returns between snapshots is a reload", async () => {
    const s = setup([g("boot:10:100"), g("boot:10:100")], undefined, 90);
    let call = 0;
    s.deps.getRunning = vi.fn(async () => (call++ === 1 ? [] : [{ model: "r", state: "ready", ttlSeconds: null, port: 9001 }]));
    const out = await admitHostMemoryWithLease(conf, "b", s.deps);
    expect(out.rejection).toMatchObject({ reason: "insufficient_memory" });
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", projectedAvailableBytes: 60 * GIB });
  });

  it("a /running that redirects off this host yields no ports", async () => {
    const external = Object.values(networkInterfaces()).flat()
      .find((a) => a !== undefined && a.family === "IPv4" && !a.internal)?.address;
    if (external === undefined) return; // no non-loopback address to redirect to here
    const server = createServer((req, res) => {
      if (req.headers.host?.startsWith("127.0.0.1")) {
        res.writeHead(307, { location: `http://${external}:${(server.address() as AddressInfo).port}/running` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: [{ model: "r", state: "ready", proxy: "http://127.0.0.1:9001" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", () => resolve()));
    const saved = process.env["LLAMASWAP_BASE_URL"];
    process.env["LLAMASWAP_BASE_URL"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await getRunningSnapshot(undefined, { withPorts: true })).toEqual([{ model: "r", state: "ready", ttlSeconds: null }]);
    } finally {
      if (saved === undefined) delete process.env["LLAMASWAP_BASE_URL"];
      else process.env["LLAMASWAP_BASE_URL"] = saved;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("an injected reader never overrides residencyGeneration off", async () => {
    const s = setup([g("boot:10:100")]);
    const out = await admitHostMemoryWithLease(off, "b", s.deps);
    expect(s.readGenerations).not.toHaveBeenCalled();
    expect(out.rejection).toBeNull();
    expect(s.logs[0]).not.toHaveProperty("creditGeneration");
    out.lease?.release();
  });

  it("a forced reload whose middle snapshot shares the port still debits a proven port change", async () => {
    const s = setup([g("boot:10:100"), g("boot:10:100")], undefined, 90);
    let call = 0;
    s.deps.getRunning = vi.fn(async () => {
      const n = call++;
      if (n === 0) return [{ model: "r", state: "ready", ttlSeconds: null, port: 9001 }];
      if (n === 1) return [{ model: "r", state: "ready", ttlSeconds: null, port: 9001 }, { model: "b", state: "ready", ttlSeconds: null, port: 9001 }];
      return [{ model: "r", state: "ready", ttlSeconds: null, port: 9002 }];
    });
    const admit = createModelStartAdmission(conf, s.deps);
    await expect(admit("b", { forceStart: true })).rejects.toThrow();
    expect(s.logs[0]).toMatchObject({ creditGeneration: "changed", projectedAvailableBytes: 60 * GIB });
  });

  it("binds rows to local processes only for a local llama-swap", () => {
    expect(isLoopbackOrigin("http://127.0.0.1:8080")).toBe(true);
    expect(isLoopbackOrigin("http://localhost:8080")).toBe(true);
    expect(isLoopbackOrigin("http://10.0.0.5:8080")).toBe(false);
    expect(isLoopbackOrigin("not a url")).toBe(false);
  });

  it("skips the proof when no credit or lease is at stake", async () => {
    const c: HostMemoryAdmissionConfig = { ...conf, modelReclaimBytes: new Map() };
    const s = setup([g("boot:10:100")]);
    await admitHostMemoryWithLease(c, "b", s.deps);
    expect(s.readGenerations).not.toHaveBeenCalled();
    expect(s.logs[0]).toMatchObject({ creditGeneration: "not_checked" });
  });

  it("a slow generation read leaves time for the memory read and stops at the deadline", async () => {
    const s = setup([]);
    let aborted = false;
    s.deps.readGenerations = vi.fn((signal: AbortSignal) => new Promise<Map<number, string | null>>((_, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
    }));
    const readMemory = vi.fn(s.deps.readMemory);
    s.deps.readMemory = readMemory;
    const out = await admitHostMemoryWithLease(conf, "b", { ...s.deps, observationTimeoutMs: 200 });
    expect(aborted).toBe(true);
    expect(readMemory).toHaveBeenCalled();
    expect(s.logs[0]).toMatchObject({ reason: "insufficient_memory", creditGeneration: "unavailable" });
    expect(out.rejection).not.toBeNull();
  });
});
