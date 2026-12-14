import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitHostMemoryWithLease,
  decideHostMemoryAdmission,
  StartLeaseRegistry,
  type HostMemoryAdmissionConfig,
  type HostMemorySnapshot,
} from "../src/homeserver/host-memory-admission.js";
import {
  jobMemoryState,
  memoryBusyRetryAfter,
  readJobLedger,
  readJobSlice,
  type JobLedgerRead,
  type JobMemoryReaders,
  type JobSliceRead,
} from "../src/homeserver/job-memory.js";
import { StartLeaseFile, renderStartLeases } from "../src/homeserver/start-lease-file.js";
import { makeError } from "../src/homeserver/errors.js";
import { loadJobEnforceConfig } from "../src/homeserver/config.js";

// INFER-604 PR 2: the gateway's view of the M5 job queue and its start fence.

const GIB = 1024 ** 3;
const NOW_S = 1_765_700_000;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "job-mem-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function slice(anonGib: number, populated: boolean, maxGib: number | "max" = 40): JobSliceRead {
  return { missing: false, populated, memoryMax: maxGib === "max" ? Infinity : maxGib * GIB, anonShmemBytes: anonGib * GIB };
}

function ledger(runningGib: number[], status: JobLedgerRead["status"] = "ok"): JobLedgerRead {
  return { status, reservedBytes: runningGib.reduce((a, b) => a + b, 0) * GIB,
    running: runningGib.map((g) => ({ project: "dronelab", memBytes: g * GIB, deadline: NOW_S + 3600 })) };
}

describe("job memory state", () => {
  it("debits the reserved but unused part: 2 GiB anon of a 40 GiB job is a 38 GiB debit", () => {
    const s = jobMemoryState(slice(2, true), slice(2, true), ledger([40]), NOW_S);
    expect(s).toMatchObject({ active: true, unusedBytes: 38 * GIB, ledger: "ok" });
  });

  it("takes the smaller use and the larger ceiling of two readings", () => {
    const s = jobMemoryState(slice(4, true, 40), slice(2, true, 40), ledger([16]), NOW_S);
    expect(s.unusedBytes).toBe(14 * GIB);
  });

  it("without a fresh ledger: the whole ceiling while populated, nothing when empty", () => {
    expect(jobMemoryState(slice(2, true), slice(2, true), ledger([], "stale"), NOW_S)).toMatchObject({ active: true, unusedBytes: 38 * GIB });
    expect(jobMemoryState(slice(0, false), slice(0, false), ledger([], "unavailable"), NOW_S)).toMatchObject({ active: false, unusedBytes: 0 });
    // Populated without a ledger and without a finite ceiling: unknown amount, still active.
    expect(jobMemoryState(slice(1, true, "max"), slice(1, true, "max"), ledger([], "stale"), NOW_S)).toMatchObject({ active: true, unusedBytes: null });
  });

  it("a granted lease between steps (slice empty) still counts as active with its reservation", () => {
    expect(jobMemoryState(slice(0, false), slice(0, false), ledger([16]), NOW_S)).toMatchObject({ active: true, unusedBytes: 16 * GIB });
  });

  it("an unreadable slice is unknown; a missing one (not installed) is empty", () => {
    expect(jobMemoryState(null, slice(0, false), ledger([]), NOW_S)).toMatchObject({ active: null, unusedBytes: null });
    expect(readJobSlice(undefined, join(dir, "absent"))).toMatchObject({ missing: true, populated: false, anonShmemBytes: 0 });
    mkdirSync(join(dir, "s"));
    writeFileSync(join(dir, "s/cgroup.events"), "populated 1\nfrozen 0\n");
    writeFileSync(join(dir, "s/memory.max"), "max\n");
    writeFileSync(join(dir, "s/memory.stat"), "anon 1073741824\nfile 5\nshmem 1073741824\n");
    expect(readJobSlice(undefined, join(dir, "s"))).toEqual({ missing: false, populated: true, memoryMax: Infinity, anonShmemBytes: 2 * GIB });
    writeFileSync(join(dir, "s/memory.stat"), "anon x\n");
    expect(readJobSlice(undefined, join(dir, "s"))).toBeNull();
  });

  it("trusts only a fresh, well-formed ledger", () => {
    const p = join(dir, "ledger.json");
    const doc = (extra: Record<string, unknown> = {}) => JSON.stringify({ schema: "m5-jobs-ledger/v1", generated_at: NOW_S - 3,
      running: [{ kind: "job", project: "dronelab", mem_bytes: 8 * GIB, deadline: NOW_S + 100 }], ...extra });
    writeFileSync(p, doc());
    expect(readJobLedger(NOW_S, undefined, p)).toMatchObject({ status: "ok", reservedBytes: 8 * GIB });
    writeFileSync(p, doc({ generated_at: NOW_S - 120 }));
    expect(readJobLedger(NOW_S, undefined, p).status).toBe("stale");
    writeFileSync(p, doc({ schema: "other" }));
    expect(readJobLedger(NOW_S, undefined, p).status).toBe("unavailable");
    writeFileSync(p, doc({ running: [{ project: "dronelab", mem_bytes: -1 }] }));
    expect(readJobLedger(NOW_S, undefined, p).status).toBe("unavailable");
    expect(readJobLedger(NOW_S, undefined, join(dir, "nope")).status).toBe("unavailable");
  });

  it("Retry-After is the earliest job deadline, clamped to [5, 600]", () => {
    expect(memoryBusyRetryAfter(jobMemoryState(slice(1, true), slice(1, true), ledger([8]), NOW_S), 30)).toBe(600);
    const soon = { ...ledger([8]), running: [{ project: "dronelab", memBytes: 8 * GIB, deadline: NOW_S + 1 }] };
    expect(memoryBusyRetryAfter(jobMemoryState(slice(1, true), slice(1, true), soon, NOW_S), 30)).toBe(5);
    expect(memoryBusyRetryAfter(null, 30)).toBe(30);
  });

  it("the decision debits the unused job reservation, and an unknown one refuses", () => {
    const config = { modelBudgetBytes: new Map([["big", 70 * GIB]]), modelReclaimBytes: new Map<string, number>(), reserveBytes: 20 * GIB };
    const memory: HostMemorySnapshot = { memTotalBytes: 124 * GIB, memAvailableBytes: 100 * GIB, cmaFreeBytes: 0, gttUsedBytes: null, gttTotalBytes: null };
    expect(decideHostMemoryAdmission({ requestedModel: "big", running: [], memory, config }).outcome).toBe("allow");
    const d = decideHostMemoryAdmission({ requestedModel: "big", running: [], memory, config, jobUnusedBytes: 38 * GIB });
    expect([d.outcome, d.reason, d.jobDebitBytes]).toEqual(["refuse", "insufficient_memory", 38 * GIB]);
    const u = decideHostMemoryAdmission({ requestedModel: "big", running: [], memory, config, jobUnusedBytes: null });
    expect([u.outcome, u.reason]).toEqual(["refuse", "job_memory_unknown"]);
  });
});

describe("gateway admission with job enforce", () => {
  function conf(mode: HostMemoryAdmissionConfig["mode"], jobEnforce: boolean, budgets: Record<string, number> = { big: 70, small: 8 }): HostMemoryAdmissionConfig {
    return { mode, jobEnforce, modelBudgetBytes: new Map(Object.entries(budgets).map(([k, v]) => [k, v * GIB])),
      modelReclaimBytes: new Map(), reserveBytes: 20 * GIB, retryAfterSeconds: 30 };
  }
  const readers = (s: JobSliceRead | null, l: JobLedgerRead): JobMemoryReaders => ({ readSlice: () => s, readLedger: () => l });
  const memory = (availGib: number) => async () => ({ ok: true as const,
    memory: { memTotalBytes: 124 * GIB, memAvailableBytes: availGib * GIB, cmaFreeBytes: 0, gttUsedBytes: null, gttTotalBytes: null } });
  const jobRunning = readers(slice(38, true), { ...ledger([40]), running: [{ project: "dronelab", memBytes: 40 * GIB, deadline: Date.now() / 1000 + 120 }] });
  const quiet = readers(slice(0, false), ledger([]));

  it("a cold start that does not fit while a job runs gets 503 m5_memory_busy, even in shadow mode", async () => {
    const r = await admitHostMemoryWithLease(conf("shadow", true), "big", { getRunning: async () => [], readMemory: memory(80), jobMemory: jobRunning, leases: new StartLeaseRegistry(), log: () => {} });
    expect(r.lease).toBeNull();
    expect(r.rejection).toMatchObject({ code: "m5_memory_busy", reason: "insufficient_memory" });
    expect(r.rejection!.retryAfterSeconds).toBeGreaterThanOrEqual(5);
    expect(r.rejection!.retryAfterSeconds).toBeLessThanOrEqual(600);
    expect(r.rejection!.message).toContain("batch jobs");
  });

  it("every refusal is enforced while jobs run, including an unknown budget", async () => {
    const r = await admitHostMemoryWithLease(conf("shadow", true), "unlisted", { getRunning: async () => [], readMemory: memory(110), jobMemory: jobRunning, leases: new StartLeaseRegistry(), log: () => {} });
    expect(r.rejection).toMatchObject({ code: "m5_memory_busy", reason: "budget_unknown" });
  });

  it("without jobs, shadow mode only observes; a fitting start and a resident model pass while jobs run", async () => {
    const shadow = await admitHostMemoryWithLease(conf("shadow", true), "big", { getRunning: async () => [], readMemory: memory(40), jobMemory: quiet, leases: new StartLeaseRegistry(), log: () => {} });
    expect(shadow.rejection).toBeNull();
    shadow.lease?.release();
    const fits = await admitHostMemoryWithLease(conf("shadow", true), "small", { getRunning: async () => [], readMemory: memory(80), jobMemory: jobRunning, leases: new StartLeaseRegistry(), log: () => {} });
    expect(fits.rejection).toBeNull();
    const resident = await admitHostMemoryWithLease(conf("shadow", true), "big", { getRunning: async () => [{ model: "big", state: "ready" }] as never, readMemory: memory(1), jobMemory: jobRunning, leases: new StartLeaseRegistry(), log: () => {} });
    expect(resident.rejection).toBeNull();
  });

  it("job enforce works with mode off, and unknown job state counts as active", async () => {
    const r = await admitHostMemoryWithLease(conf("off", true), "big", { getRunning: async () => [], readMemory: memory(110), jobMemory: readers(null, ledger([])), leases: new StartLeaseRegistry(), log: () => {} });
    expect(r.rejection).toMatchObject({ code: "m5_memory_busy", reason: "job_memory_unknown" });
    const off = await admitHostMemoryWithLease(conf("off", false), "big", { getRunning: async () => [], readMemory: memory(1), jobMemory: jobRunning, leases: new StartLeaseRegistry(), log: () => {} });
    expect(off).toEqual({ rejection: null, lease: null });
  });

  it("publishes its own candidate before reading memory and withdraws it when refused", async () => {
    const path = join(dir, "start-leases.json");
    const file = new StartLeaseFile(path, new Map([["big", 70 * GIB]]), () => {});
    let seenAtRead: unknown = null;
    const r = await admitHostMemoryWithLease(conf("shadow", true), "big", {
      getRunning: async () => [],
      readMemory: async () => { seenAtRead = JSON.parse(readFileSync(path, "utf8")); return memory(80)(); },
      jobMemory: jobRunning, leases: new StartLeaseRegistry(), startLeaseFile: file, log: () => {},
    });
    expect(seenAtRead).toMatchObject({ schema: "home-gateway-start-leases/v1", leases: [{ model: "big", budget_bytes: 70 * GIB }] });
    expect(r.rejection?.code).toBe("m5_memory_busy");
    expect(JSON.parse(readFileSync(path, "utf8")).leases).toEqual([]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps an admitted start published until its lease is released, and never a resident request", async () => {
    const path = join(dir, "start-leases.json");
    const leases = new StartLeaseRegistry();
    const file = new StartLeaseFile(path, new Map([["small", 8 * GIB]]), () => {});
    leases.onChange(() => { file.write(leases.startLeases()); });
    const r = await admitHostMemoryWithLease(conf("shadow", true), "small", { getRunning: async () => [], readMemory: memory(80), jobMemory: quiet, leases, startLeaseFile: file, log: () => {} });
    expect(JSON.parse(readFileSync(path, "utf8")).leases.map((l: { model: string }) => l.model)).toEqual(["small"]);
    r.lease!.release();
    expect(JSON.parse(readFileSync(path, "utf8")).leases).toEqual([]);
    const resident = await admitHostMemoryWithLease(conf("shadow", true), "small", { getRunning: async () => [{ model: "small", state: "ready" }] as never, readMemory: memory(80), jobMemory: quiet, leases, startLeaseFile: file, log: () => {} });
    expect(resident.lease).not.toBeNull();
    expect(JSON.parse(readFileSync(path, "utf8")).leases).toEqual([]);
  });

  it("refuses a cold start when the start fence cannot be published and job enforce is on", async () => {
    const file = new StartLeaseFile(join(dir, "missing-dir", "start-leases.json"), new Map(), () => {});
    const r = await admitHostMemoryWithLease(conf("shadow", true), "small", { getRunning: async () => [], readMemory: memory(110), jobMemory: quiet, leases: new StartLeaseRegistry(), startLeaseFile: file, log: () => {} });
    expect(r.rejection).toMatchObject({ reason: "start_fence_unavailable" });
  });
});

describe("start-lease file, error envelope and config", () => {
  it("renders one entry per model with the latest expiry and an unknown budget as a string", () => {
    const text = renderStartLeases([{ model: "a", expiresAtMs: 5 }, { model: "a", expiresAtMs: 9 }, { model: "b", expiresAtMs: 7 }], new Map([["a", 3]]));
    expect(JSON.parse(text)).toEqual({ schema: "home-gateway-start-leases/v1",
      leases: [{ model: "a", budget_bytes: 3, expires_at_ms: 9 }, { model: "b", budget_bytes: "unknown", expires_at_ms: 7 }] });
  });

  it("m5_memory_busy is a 503 with clamped Retry-After and no-store", () => {
    const e = makeError("m5_memory_busy", { retryAfterSeconds: 4000 });
    expect(e.status).toBe(503);
    expect(e.headers).toMatchObject({ "Retry-After": "600", "Cache-Control": "no-store" });
    expect(e.body.error).toMatchObject({ type: "server_error", param: null, code: "m5_memory_busy" });
    expect(makeError("m5_memory_busy", { retryAfterSeconds: 1 }).headers["Retry-After"]).toBe("5");
  });

  it("job enforce always publishes the start fence", () => {
    expect(loadJobEnforceConfig({})).toEqual({ jobEnforce: false });
    expect(loadJobEnforceConfig({ HOMESERVER_HOST_MEMORY_JOB_ENFORCE: "on" })).toEqual({ jobEnforce: true, startLeasesFile: "/run/home-gateway/start-leases.json" });
    expect(loadJobEnforceConfig({ HOMESERVER_HOST_MEMORY_JOB_ENFORCE: "off", HOMESERVER_START_LEASES_FILE: "/x/y.json" })).toEqual({ jobEnforce: false, startLeasesFile: "/x/y.json" });
  });
});
