import { describe, expect, it, vi } from "vitest";
import {
  admitHostMemoryWithLease,
  createModelStartAdmission,
  HostMemoryAdmissionError,
  NO_START_LEASE,
  START_LEASE_GRACE_MS,
  StartLeaseRegistry,
  ABANDONED_START_LEASE_MS,
  startLeaseGuard,
  type HostMemoryAdmissionConfig,
} from "../src/homeserver/host-memory-admission.js";

const GIB = 2 ** 30;
function fixture(mode: "off" | "shadow" | "enforce") {
  const log = vi.fn();
  const getRunning = vi.fn(async () => [] as import("../src/homeserver/model-admin-contract.js").RunningSnapshotEntry[]);
  const readMemory = vi.fn(async () => ({ ok: true as const, memory: {
    memTotalBytes: 100 * GIB, memAvailableBytes: 10 * GIB,
    cmaFreeBytes: null, gttUsedBytes: null, gttTotalBytes: null,
  } }));
  const label = vi.fn(() => "known-model");
  const guard = createModelStartAdmission({ mode, modelBudgetBytes: new Map([["big", 60 * GIB]]),
    modelReclaimBytes: new Map(), reserveBytes: 12 * GIB, retryAfterSeconds: 9 },
    { getRunning, readMemory, log, leases: new StartLeaseRegistry() }, label);
  return { guard, log, getRunning, readMemory, label };
}

describe("model-start admission boundary", () => {
  it("enforce raises a typed refusal before the caller's backend side effect", async () => {
    const f = fixture("enforce"); const backend = vi.fn();
    await expect((async () => { await f.guard("big"); backend(); })()).rejects.toMatchObject({
      rejection: { code: "insufficient_memory", retryAfterSeconds: 9 },
    });
    await expect(f.guard("big")).rejects.toBeInstanceOf(HostMemoryAdmissionError);
    expect(backend).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ model: "known-model", enforced: true }));
  });
  it("shadow observes the same refusal but permits the backend", async () => {
    const f = fixture("shadow"); await f.guard("big");
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ outcome: "refuse", enforced: false }));
  });
  it("a forced reload must be checked even while the requested model is resident", async () => {
    const f = fixture("enforce");
    f.getRunning.mockResolvedValue([{ model: "big", state: "ready", ttlSeconds: null }]);
    await f.guard("big");
    expect(f.readMemory).not.toHaveBeenCalled();
    await expect(f.guard("big", { forceStart: true })).rejects.toBeInstanceOf(HostMemoryAdmissionError);
    expect(f.readMemory).toHaveBeenCalledOnce();
  });
  it("a broken trusted label lookup cannot refuse shadow execution", async () => {
    const f = fixture("shadow");
    f.label.mockImplementation(() => { throw new Error("label unavailable"); });
    await f.guard("big");
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ model: "unknown", enforced: false }));
  });
  it("off performs no observations or label lookup", async () => {
    const f = fixture("off"); await f.guard("big");
    expect(f.getRunning).not.toHaveBeenCalled(); expect(f.readMemory).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled(); expect(f.label).not.toHaveBeenCalled();
  });
});

// INFER-556: internal starters hold a start lease like forwarded requests (ADR-008).
describe("internal start leases", () => {
  const config = (mode: "shadow" | "enforce"): HostMemoryAdmissionConfig => ({
    mode,
    modelBudgetBytes: new Map([["a", 50 * GIB], ["b", 50 * GIB]]),
    modelReclaimBytes: new Map(),
    reserveBytes: 12 * GIB,
    retryAfterSeconds: 9,
  });
  function shared(mode: "shadow" | "enforce", now = () => performance.now()) {
    const leases = new StartLeaseRegistry(now);
    const log = vi.fn();
    const deps = {
      getRunning: vi.fn(async () => [] as import("../src/homeserver/model-admin-contract.js").RunningSnapshotEntry[]),
      readMemory: vi.fn(async () => ({ ok: true as const, memory: {
        memTotalBytes: 128 * GIB, memAvailableBytes: 100 * GIB,
        cmaFreeBytes: null, gttUsedBytes: null, gttTotalBytes: null,
      } })),
      log,
      leases,
    };
    return { leases, log, deps, internal: createModelStartAdmission(config(mode), deps) };
  }

  it("an admitted internal start not yet visible in /running is debited by a concurrent forwarded start", async () => {
    const s = shared("enforce");
    const lease = await s.internal("a");
    expect(s.leases.size).toBe(1);
    // 50 (held lease) + 50 + 12 reserve > 100 available: the forwarded start must not fit.
    const forwarded = await admitHostMemoryWithLease(config("enforce"), "b", s.deps);
    expect(forwarded.rejection).toMatchObject({ code: "insufficient_memory" });
    lease.release();
    const again = await admitHostMemoryWithLease(config("enforce"), "b", s.deps);
    expect(again.rejection).toBeNull();
    again.lease?.release();
    expect(s.leases.size).toBe(0);
  });

  it("a forwarded start's lease is debited against a later internal start", async () => {
    const s = shared("enforce");
    const forwarded = await admitHostMemoryWithLease(config("enforce"), "a", s.deps);
    expect(forwarded.rejection).toBeNull();
    await expect(s.internal("b")).rejects.toBeInstanceOf(HostMemoryAdmissionError);
    forwarded.lease?.release();
  });

  it("shadow logs the refusal, lets the internal start through and still holds its lease", async () => {
    const s = shared("shadow");
    const first = await s.internal("a");
    const second = await s.internal("b");
    expect(s.log).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "refuse", enforced: false }));
    expect(s.leases.size).toBe(2);
    first.release();
    second.release();
    expect(s.leases.size).toBe(0);
  });

  it("an enforced refusal holds no lease", async () => {
    const s = shared("enforce");
    const held = await s.internal("a");
    await expect(s.internal("b")).rejects.toBeInstanceOf(HostMemoryAdmissionError);
    expect(s.leases.size).toBe(1);
    held.release();
  });

  it("the lease lives for the caller's own call timeout plus the grace period", async () => {
    let now = 0;
    const s = shared("enforce", () => now);
    await s.internal("a", { callTimeoutMs: 600_000 });
    now = 600_000 + START_LEASE_GRACE_MS - 1;
    expect(s.leases.active()).toHaveLength(1);
    now = 600_000 + START_LEASE_GRACE_MS;
    expect(s.leases.active()).toHaveLength(0);
  });

  it("off mode returns the no-op lease without touching a registry", async () => {
    const leases = new StartLeaseRegistry();
    const internal = createModelStartAdmission({ ...config("enforce"), mode: "off" },
      { getRunning: vi.fn(), leases });
    expect(await internal("a")).toBe(NO_START_LEASE);
    expect(leases.size).toBe(0);
  });
});

describe("startLeaseGuard", () => {
  function held() {
    const leases = new StartLeaseRegistry();
    return { leases, lease: leases.acquire("a", 60_000) };
  }
  it("settle before dispatch releases (cancel, thrown setup, or a request that was never built)", () => {
    const h = held();
    startLeaseGuard(h.lease).settle();
    expect(h.leases.size).toBe(0);
  });
  it("after dispatch, settle keeps the lease and the answer releases it", () => {
    const h = held();
    const guard = startLeaseGuard(h.lease);
    guard.hooks!.dispatched();
    guard.settle();
    expect(h.leases.size).toBe(1);
    guard.hooks!.answered();
    expect(h.leases.size).toBe(0);
  });
  it("settle after an unanswered dispatch bounds the lease by the start, not the call (INFER-691)", () => {
    let now = 0;
    const leases = new StartLeaseRegistry(() => now);
    const guard = startLeaseGuard(leases.acquire("a", 4 * 3_600_000));
    guard.hooks!.dispatched();
    guard.settle();
    now = ABANDONED_START_LEASE_MS - 1;
    expect(leases.active()).toHaveLength(1);
    now += 1;
    expect(leases.active()).toHaveLength(0);
  });
  it("gives no hooks without a real lease, so the transport keeps its retries", () => {
    expect(startLeaseGuard(undefined).hooks).toBeUndefined();
    expect(startLeaseGuard(null).hooks).toBeUndefined();
    expect(startLeaseGuard(NO_START_LEASE).hooks).toBeUndefined();
    startLeaseGuard(undefined).settle();
  });
});
