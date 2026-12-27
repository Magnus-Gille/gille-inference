import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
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
import { AdmissionController } from "../src/homeserver/admission.js";
import { ExclusiveMaintenanceWindow, MaintenanceWindowBusyError, MaintenanceWindowDrainError } from "../src/homeserver/maintenance-window.js";
import { JobQueueHoldError, JobQueueHoldTooLongError, SocketJobWindowHold, jobdRequest, type JobWindowHold } from "../src/homeserver/job-window-hold.js";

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
    expect(jobMemoryState(slice(0, false), slice(0, false), ledger([], "stale"), NOW_S)).toMatchObject({ active: false, unusedBytes: 0 });
    // Populated without a ledger and without a finite ceiling: unknown amount, still active.
    expect(jobMemoryState(slice(1, true, "max"), slice(1, true, "max"), ledger([], "stale"), NOW_S)).toMatchObject({ active: true, unusedBytes: null });
  });

  it("a granted lease between steps (slice empty) still counts as active with its reservation", () => {
    expect(jobMemoryState(slice(0, false), slice(0, false), ledger([16]), NOW_S)).toMatchObject({ active: true, unusedBytes: 16 * GIB });
  });

  it("is active on either sign alone: processes in the slice, or a running job when the slice ceiling is zero", () => {
    expect(jobMemoryState(slice(1, true), slice(1, true), ledger([]), NOW_S)).toMatchObject({ active: true, unusedBytes: 0 });
    expect(jobMemoryState(slice(0, false, 0), slice(0, false, 0), ledger([8]), NOW_S)).toMatchObject({ active: true, unusedBytes: 0 });
    expect(jobMemoryState(slice(0, false), slice(0, false), ledger([]), NOW_S)).toMatchObject({ active: false, unusedBytes: 0 });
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
    // The slice exists but a controller file is missing (no memory controller): unknown, not "not installed".
    rmSync(join(dir, "s/memory.stat"));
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
    expect(readJobLedger(NOW_S, undefined, p).status).toBe("failed");
    writeFileSync(p, doc({ running: [{ project: "dronelab", mem_bytes: -1 }] }));
    expect(readJobLedger(NOW_S, undefined, p).status).toBe("failed");
    writeFileSync(p, doc({ generated_at: NOW_S + 60 }));
    expect(readJobLedger(NOW_S, undefined, p).status).toBe("failed");
    writeFileSync(p, "{not json");
    expect(readJobLedger(NOW_S, undefined, p).status).toBe("failed");
    expect(readJobLedger(NOW_S, undefined, join(dir, "nope")).status).toBe("missing");
    // A ledger that exists but cannot be trusted is unknown even while the slice is empty: m5-jobd
    // publishes a `starting` job before its slice is populated.
    expect(jobMemoryState(slice(0, false), slice(0, false), ledger([], "failed"), NOW_S)).toMatchObject({ active: null, unusedBytes: null });
    expect(jobMemoryState(slice(0, false), slice(0, false), ledger([], "missing"), NOW_S)).toMatchObject({ active: false, unusedBytes: 0 });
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
  const fence = () => new StartLeaseFile(join(dir, "fence.json"), new Map([["big", 70 * GIB], ["small", 8 * GIB]]), () => {});

  it("a cold start that does not fit while a job runs gets 503 m5_memory_busy, even in shadow mode", async () => {
    const r = await admitHostMemoryWithLease(conf("shadow", true), "big", { getRunning: async () => [], readMemory: memory(80), jobMemory: jobRunning, leases: new StartLeaseRegistry(), startLeaseFile: fence(), log: () => {} });
    expect(r.lease).toBeNull();
    expect(r.rejection).toMatchObject({ code: "m5_memory_busy", reason: "insufficient_memory" });
    expect(r.rejection!.retryAfterSeconds).toBeGreaterThanOrEqual(5);
    expect(r.rejection!.retryAfterSeconds).toBeLessThanOrEqual(600);
    expect(r.rejection!.message).toContain("batch jobs");
  });

  it("every refusal is enforced while jobs run, including an unknown budget", async () => {
    const r = await admitHostMemoryWithLease(conf("shadow", true), "unlisted", { getRunning: async () => [], readMemory: memory(110), jobMemory: jobRunning, leases: new StartLeaseRegistry(), startLeaseFile: fence(), log: () => {} });
    expect(r.rejection).toMatchObject({ code: "m5_memory_busy", reason: "budget_unknown" });
  });

  it("without jobs, shadow mode only observes; a fitting start and a resident model pass while jobs run", async () => {
    const shadow = await admitHostMemoryWithLease(conf("shadow", true), "big", { getRunning: async () => [], readMemory: memory(40), jobMemory: quiet, leases: new StartLeaseRegistry(), startLeaseFile: fence(), log: () => {} });
    expect(shadow.rejection).toBeNull();
    shadow.lease?.release();
    const fits = await admitHostMemoryWithLease(conf("shadow", true), "small", { getRunning: async () => [], readMemory: memory(80), jobMemory: jobRunning, leases: new StartLeaseRegistry(), startLeaseFile: fence(), log: () => {} });
    expect(fits.rejection).toBeNull();
    const resident = await admitHostMemoryWithLease(conf("shadow", true), "big", { getRunning: async () => [{ model: "big", state: "ready" }] as never, readMemory: memory(1), jobMemory: jobRunning, leases: new StartLeaseRegistry(), startLeaseFile: fence(), log: () => {} });
    expect(resident.rejection).toBeNull();
  });

  it("job enforce works with mode off, and unknown job state counts as active", async () => {
    const r = await admitHostMemoryWithLease(conf("off", true), "big", { getRunning: async () => [], readMemory: memory(110), jobMemory: readers(null, ledger([])), leases: new StartLeaseRegistry(), startLeaseFile: fence(), log: () => {} });
    expect(r.rejection).toMatchObject({ code: "m5_memory_busy", reason: "job_memory_unknown" });
    const off = await admitHostMemoryWithLease(conf("off", false), "big", { getRunning: async () => [], readMemory: memory(1), jobMemory: jobRunning, leases: new StartLeaseRegistry(), startLeaseFile: fence(), log: () => {} });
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
      leases: [{ model: "a", budget_bytes: 3, expires_at_ms: 9 }, { model: "unknown", budget_bytes: "unknown", expires_at_ms: 7 }] });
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
    // The fence path cannot be moved away from the one m5-jobd reads.
    expect(loadJobEnforceConfig({ HOMESERVER_HOST_MEMORY_JOB_ENFORCE: "on", HOMESERVER_START_LEASES_FILE: "/x/y.json" })).toEqual({ jobEnforce: true, startLeasesFile: "/run/home-gateway/start-leases.json" });
    expect(loadJobEnforceConfig({ HOMESERVER_HOST_MEMORY_JOB_ENFORCE: "off", HOMESERVER_START_LEASES_FILE: "/x/y.json" })).toEqual({ jobEnforce: false });
  });
});

describe("agy round 1 regressions (INFER-604 PR 2)", () => {
  function conf(mode: HostMemoryAdmissionConfig["mode"], jobEnforce: boolean): HostMemoryAdmissionConfig {
    return { mode, jobEnforce, modelBudgetBytes: new Map([["big", 70 * GIB], ["small", 8 * GIB]]),
      modelReclaimBytes: new Map(), reserveBytes: 20 * GIB, retryAfterSeconds: 30 };
  }
  const memory = (availGib: number) => async () => ({ ok: true as const,
    memory: { memTotalBytes: 124 * GIB, memAvailableBytes: availGib * GIB, cmaFreeBytes: 0, gttUsedBytes: null, gttTotalBytes: null } });
  const quiet: JobMemoryReaders = { readSlice: () => ({ missing: false, populated: false, memoryMax: 40 * GIB, anonShmemBytes: 0 }), readLedger: () => ({ status: "ok", reservedBytes: 0, running: [] }) };
  const running: JobMemoryReaders = { readSlice: () => ({ missing: false, populated: true, memoryMax: 40 * GIB, anonShmemBytes: 2 * GIB }),
    readLedger: () => ({ status: "ok", reservedBytes: 40 * GIB, running: [{ project: "dronelab", memBytes: 40 * GIB, deadline: null }] }) };
  const exploding: JobMemoryReaders = { readSlice: () => { throw new Error("must not read"); }, readLedger: () => { throw new Error("must not read"); } };
  const brokenFence = () => new StartLeaseFile(join(dir, "missing-dir", "f.json"), new Map(), () => {});
  const okFence = () => new StartLeaseFile(join(dir, "f.json"), new Map([["big", 70 * GIB], ["small", 8 * GIB]]), () => {});

  it("a failed fence is enforced even when the decision already refuses", async () => {
    const r = await admitHostMemoryWithLease(conf("shadow", true), "unlisted", { getRunning: async () => [], readMemory: memory(110), jobMemory: quiet, leases: new StartLeaseRegistry(), startLeaseFile: brokenFence(), log: () => {} });
    expect(r.lease).toBeNull();
    expect(r.rejection?.code).toBe("m5_memory_busy");
  });

  it("job enforce without a start-lease file refuses cold starts", async () => {
    const r = await admitHostMemoryWithLease(conf("shadow", true), "small", { getRunning: async () => [], readMemory: memory(110), jobMemory: quiet, leases: new StartLeaseRegistry(), log: () => {} });
    expect(r.rejection).toMatchObject({ reason: "start_fence_unavailable" });
  });

  it("without job enforce nothing about jobs is read, debited or answered as m5_memory_busy", async () => {
    const shadow = await admitHostMemoryWithLease(conf("shadow", false), "big", { getRunning: async () => [], readMemory: memory(95), jobMemory: exploding, leases: new StartLeaseRegistry(), log: () => {} });
    expect(shadow.rejection).toBeNull();
    shadow.lease?.release();
    const lines: Array<Record<string, unknown>> = [];
    const enforce = await admitHostMemoryWithLease(conf("enforce", false), "unlisted", { getRunning: async () => [], readMemory: memory(110), jobMemory: running, leases: new StartLeaseRegistry(), log: (l) => { lines.push(l as Record<string, unknown>); } });
    expect(enforce.rejection?.code).toBe("memory_admission_unavailable");
    expect(lines[0]).toMatchObject({ jobLedger: "off", jobsActive: false });
    const fits = await admitHostMemoryWithLease(conf("enforce", false), "big", { getRunning: async () => [], readMemory: memory(95), jobMemory: running, leases: new StartLeaseRegistry(), log: () => {} });
    expect(fits.rejection).toBeNull();
    fits.lease?.release();
  });

  it("joining a model that is still starting keeps it published; a ready one is not", async () => {
    const path = join(dir, "f.json");
    const leases = new StartLeaseRegistry();
    const file = okFence();
    leases.onChange(() => { file.write(leases.startLeases()); });
    const join1 = await admitHostMemoryWithLease(conf("shadow", true), "big", { getRunning: async () => [{ model: "big", state: "starting" }] as never, readMemory: memory(1), jobMemory: quiet, leases, startLeaseFile: file, log: () => {} });
    expect(JSON.parse(readFileSync(path, "utf8")).leases.map((l: { model: string }) => l.model)).toEqual(["big"]);
    join1.lease!.release();
    expect(JSON.parse(readFileSync(path, "utf8")).leases).toEqual([]);
  });

  it("a busy admission mutex is enforced under job enforce even when no job runs", async () => {
    const leases = new StartLeaseRegistry();
    let releaseFirst!: () => void;
    const first = admitHostMemoryWithLease(conf("shadow", true), "big", {
      getRunning: () => new Promise((resolve) => { releaseFirst = () => resolve([]); }),
      readMemory: memory(110), jobMemory: quiet, leases, startLeaseFile: okFence(), log: () => {}, observationTimeoutMs: 2_000,
    });
    const second = await admitHostMemoryWithLease(conf("shadow", true), "small", { getRunning: async () => [], readMemory: memory(110), jobMemory: quiet, leases, startLeaseFile: okFence(), log: () => {}, observationTimeoutMs: 20 });
    expect(second.lease).toBeNull();
    expect(second.rejection).toMatchObject({ code: "insufficient_memory", reason: "admission_busy" });
    releaseFirst();
    (await first).lease?.release();
  });
});

describe("maintenance window holds the job queue (INFER-604)", () => {
  const ctrl = () => new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20, retryAfterAtCapSeconds: 1 });
  const base = (hold: JobWindowHold, events: string[]) => ({
    acquireLease: async () => ({ release: async () => { events.push("gpu-release"); } }),
    residencyQuietMs: 0,
    observeRunning: async () => [],
    jobHold: hold,
    sleep: async () => {},
  });

  it("holds the queue for the drain plus the window and releases it on close", async () => {
    const events: string[] = [];
    const hold: JobWindowHold = { hold: async (ttl) => { events.push(`hold:${ttl}`); return { id: "h1", ttlS: ttl }; }, release: async (id) => { events.push(`release:${id}`); } };
    const w = new ExclusiveMaintenanceWindow(ctrl(), base(hold, events));
    const opened = await w.open({ ttlMs: 60_000, drainTimeoutMs: 10_000, model: "m", purpose: "t" });
    // Window + both drain phases + 5 s margin.
    expect(events).toEqual(["hold:85"]);
    expect(opened.evidence.holdModel).toBe("single");
    expect(opened.evidence.jobHoldExpiresAt).not.toBeNull();
    expect(Date.parse(opened.evidence.jobHoldExpiresAt!)).toBeGreaterThanOrEqual(Date.parse(opened.evidence.expiresAt));
    await w.close(opened.token);
    expect(events).toEqual(["hold:85", "gpu-release", "release:h1"]);
  });

  it("a window longer than one confirmed hold is refused (never renewed mid-window)", async () => {
    const events: string[] = [];
    const hold: JobWindowHold = {
      hold: async (ttl) => { events.push(`hold:${ttl}`); return { id: "h1", ttlS: Math.min(ttl, 30) }; },
      release: async (id) => { events.push(`release:${id}`); },
    };
    const w = new ExclusiveMaintenanceWindow(ctrl(), base(hold, events));
    await expect(w.open({ ttlMs: 60_000, drainTimeoutMs: 10_000, model: "m", purpose: "t" })).rejects.toThrow(RangeError);
    expect(events).toEqual(["hold:85", "release:h1", "gpu-release"]);
    expect(w.isBusy()).toBe(false);
  });

  it("a window above the queue's hold ceiling is refused without pausing the queue", async () => {
    const events: string[] = [];
    const hold: JobWindowHold = {
      hold: async (ttl) => { events.push(`hold:${ttl}`); throw new JobQueueHoldTooLongError(30); },
      release: async (id) => { events.push(`release:${id}`); },
    };
    const w = new ExclusiveMaintenanceWindow(ctrl(), base(hold, events));
    await expect(w.open({ ttlMs: 60_000, drainTimeoutMs: 10_000, model: "m", purpose: "t" })).rejects.toThrow(/holds at most 30s/);
    expect(events).toEqual(["hold:85", "gpu-release"]);
    expect(w.isBusy()).toBe(false);
  });

  it("refuses the window when a slow drain leaves the hold shorter than the window", async () => {
    const events: string[] = [];
    let now = 0;
    let calls = 0;
    const hold: JobWindowHold = { hold: async (ttl) => { events.push(`hold:${ttl}`); return { id: "h1", ttlS: ttl }; }, release: async (id) => { events.push(`release:${id}`); } };
    const w = new ExclusiveMaintenanceWindow(ctrl(), {
      ...base(hold, events),
      now: () => now,
      // Only the second (stabilising) residency observation is slow: residency is proven stable,
      // but it ends 9 s after a 1 s drain budget, so only the post-drain hold check can refuse.
      residencyQuietMs: 0,
      observeRunning: async () => { calls += 1; if (calls === 2) now += 9_000; return []; },
    });
    await expect(w.open({ ttlMs: 60_000, drainTimeoutMs: 1_000, model: "m", purpose: "t" })).rejects.toThrow(/job-queue hold/);
    expect(calls).toBe(2);
    expect(events).toEqual(["hold:67", "release:h1", "gpu-release"]);
  });

  it("a running job (or no answer) refuses the window as busy and gives the GPU lease back", async () => {
    const events: string[] = [];
    const hold: JobWindowHold = { hold: async () => { throw new JobQueueHoldError("batch jobs are running"); }, release: async () => {} };
    const w = new ExclusiveMaintenanceWindow(ctrl(), base(hold, events));
    await expect(w.open({ ttlMs: 1_000, drainTimeoutMs: 100, model: "m", purpose: "t" })).rejects.toBeInstanceOf(MaintenanceWindowBusyError);
    expect(events).toEqual(["gpu-release"]);
    expect(w.isBusy()).toBe(false);
  });

  it("socket client: not installed only when socket and slice are absent and enforcement is off", async () => {
    const enoent = async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); };
    expect(await new SocketJobWindowHold({ jobEnforce: false, sliceDir: join(dir, "none"), request: enoent }).hold(30)).toBeNull();
    await expect(new SocketJobWindowHold({ jobEnforce: true, sliceDir: join(dir, "none"), request: enoent }).hold(30)).rejects.toBeInstanceOf(JobQueueHoldError);
    await expect(new SocketJobWindowHold({ jobEnforce: false, sliceDir: dir, request: enoent }).hold(30)).rejects.toBeInstanceOf(JobQueueHoldError);
    const refused = async () => ({ ok: false, error: "jobs_active" });
    await expect(new SocketJobWindowHold({ jobEnforce: false, request: refused }).hold(30)).rejects.toThrow(/batch jobs are running/);
    const granted = async () => ({ ok: true, id: "abc" });
    expect(await new SocketJobWindowHold({ jobEnforce: true, request: granted }).hold(30)).toEqual({ id: "abc", ttlS: 30 });
    // Above the daemon's ceiling: no second (shorter) hold is taken; the maximum is reported.
    const asked: number[] = [];
    const capped = async (_p: string, r: Record<string, unknown>) => {
      asked.push(r["ttl_s"] as number);
      return (r["ttl_s"] as number) > 14_400 ? { ok: false, error: "bad_ttl", max_ttl_s: 14_400 } : { ok: true, id: "c" };
    };
    const err = await new SocketJobWindowHold({ jobEnforce: true, request: capped }).hold(14_465).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobQueueHoldTooLongError);
    expect((err as JobQueueHoldTooLongError).maxTtlS).toBe(14_400);
    expect(asked).toEqual([14_465]);
  });

  it("socket client sends a caller-generated UUID id and releases it best-effort on timeout/disconnect (INFER-622)", async () => {
    const calls: Record<string, unknown>[] = [];
    const timeoutReq = async (_p: string, r: Record<string, unknown>) => {
      calls.push(r);
      if (r["op"] === "window_hold") throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
      return { ok: true };
    };
    await expect(new SocketJobWindowHold({ jobEnforce: true, request: timeoutReq }).hold(60)).rejects.toBeInstanceOf(JobQueueHoldError);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ op: "window_hold", ttl_s: 60, allow_running: false });
    expect(String(calls[0]!["id"])).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(calls[1]).toEqual({ op: "window_release", id: calls[0]!["id"] });

    // When not installed (ENOENT + jobEnforce: false + slice absent), does not fire a release.
    const enoentCalls: Record<string, unknown>[] = [];
    const enoentReq = async (_p: string, r: Record<string, unknown>) => {
      enoentCalls.push(r);
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    };
    expect(await new SocketJobWindowHold({ jobEnforce: false, sliceDir: join(dir, "absent"), request: enoentReq }).hold(30)).toBeNull();
    expect(enoentCalls).toHaveLength(1);

    // Malformed ok:true receipt releases the caller-generated hold id best-effort.
    const badReceiptCalls: Record<string, unknown>[] = [];
    const badReceiptReq = async (_p: string, r: Record<string, unknown>) => {
      badReceiptCalls.push(r);
      return { ok: true };
    };
    await expect(new SocketJobWindowHold({ jobEnforce: true, request: badReceiptReq }).hold(30)).rejects.toBeInstanceOf(JobQueueHoldError);
    expect(badReceiptCalls).toHaveLength(2);
    expect(badReceiptCalls[1]).toEqual({ op: "window_release", id: badReceiptCalls[0]!["id"] });
  });

  it("socket client speaks one newline-JSON frame per connection", async () => {
    const { createServer } = await import("node:net");
    const sock = join(dir, "jobd.sock");
    const seen: unknown[] = [];
    const server = createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        if (buf.includes("\n")) { seen.push(JSON.parse(buf.split("\n")[0]!)); c.end(`${JSON.stringify({ ok: true, id: "h9" })}\n`); }
      });
    });
    await new Promise<void>((r) => server.listen(sock, r));
    try {
      expect(await jobdRequest(sock, { op: "window_hold", ttl_s: 30, allow_running: false })).toEqual({ ok: true, id: "h9" });
      expect(seen).toEqual([{ op: "window_hold", ttl_s: 30, allow_running: false }]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("pending cold-start candidates stay in the fence (Codex P1 on #606)", () => {
  it("a lease released while a decision is pending does not drop the pending candidate", async () => {
    const path = join(dir, "start-leases.json");
    const leases = new StartLeaseRegistry();
    const file = new StartLeaseFile(path, new Map([["big", 70 * GIB], ["small", 8 * GIB]]), () => {});
    leases.onChange(() => { file.write(leases.startLeases()); });
    const other = leases.acquire("small", 60_000);
    let seen: unknown = null;
    const conf: HostMemoryAdmissionConfig = { mode: "shadow", jobEnforce: true, modelBudgetBytes: new Map([["big", 70 * GIB], ["small", 8 * GIB]]),
      modelReclaimBytes: new Map(), reserveBytes: 20 * GIB, retryAfterSeconds: 30 };
    const quiet: JobMemoryReaders = { readSlice: () => ({ missing: false, populated: false, memoryMax: 40 * GIB, anonShmemBytes: 0 }), readLedger: () => ({ status: "ok", reservedBytes: 0, running: [] }) };
    const r = await admitHostMemoryWithLease(conf, "big", {
      getRunning: async () => [],
      readMemory: async () => {
        other.release(); // another request finishes meanwhile and the listener rewrites the file
        seen = JSON.parse(readFileSync(path, "utf8"));
        return { ok: true as const, memory: { memTotalBytes: 124 * GIB, memAvailableBytes: 110 * GIB, cmaFreeBytes: 0, gttUsedBytes: null, gttTotalBytes: null } };
      },
      jobMemory: quiet, leases, startLeaseFile: file, log: () => {},
    });
    expect((seen as { leases: Array<{ model: string }> }).leases.map((l) => l.model)).toEqual(["big"]);
    expect(r.rejection).toBeNull();
    expect(JSON.parse(readFileSync(path, "utf8")).leases.map((l: { model: string }) => l.model)).toEqual(["big"]);
    r.lease!.release();
    expect(JSON.parse(readFileSync(path, "utf8")).leases).toEqual([]);
  });
});

describe("two-sided start fence against m5-jobd (INFER-604 Klart när #6)", () => {
  const JOBD = join(process.cwd(), "deploy/m5-jobs/m5-jobd.py");
  // m5-jobd's own reader of the gateway file and its own start rule, on the bytes the gateway wrote.
  const PY = `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("m5jobd", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
doc = json.load(open(sys.argv[2]))
fake = types.SimpleNamespace(gateway_leases=doc["leases_path"])
lease_bytes, unknown = m.Host.gateway_start_leases(fake, doc["now"])
pol = m.parse_policy(doc["policy"])
state = {"jobs": doc["jobs"], "leases": [], "holds": [], "last_start_seq": {}}
cand = [j for j in state["jobs"] if j["state"] == "queued"][0]
mem = dict(doc["memory"], gateway_lease_bytes=lease_bytes, gateway_unknown=unknown, host_guard_lift=False)
print(json.dumps({"lease_bytes": lease_bytes, "unknown": unknown, "blocked": m.fit_check(state, pol, mem, cand, doc["now"])}))
`;
  const policy = {
    schema: "m5-jobs-policy/v1", jobs_max_gib: 40, floor_gib: 20, global_slots: 1, max_queued_per_project: 10,
    owner_aging_hours: 6, max_hold_hours: 4, readers: [], window_clients: [],
    projects: { dronelab: { account: "nobody", max_mem_gib: 40, max_runtime_hours: 2, commands: { eval: { exe: "/x" } } } },
  };
  const job = { id: "j1", project: "dronelab", class: "project", seq: 1, enqueued_at: 0, mem_bytes: 40 * GIB, state: "queued" };
  const hostMem = { available: 95 * GIB, cma_free: 0, slice_max: 40 * GIB, slice_anon_shmem: 0, slice_populated: false };
  const conf: HostMemoryAdmissionConfig = { mode: "shadow", jobEnforce: true, modelBudgetBytes: new Map([["big", 70 * GIB]]),
    modelReclaimBytes: new Map(), reserveBytes: 20 * GIB, retryAfterSeconds: 30 };
  const memory = async () => ({ ok: true as const,
    memory: { memTotalBytes: 124 * GIB, memAvailableBytes: 95 * GIB, cmaFreeBytes: 0, gttUsedBytes: null, gttTotalBytes: null } });

  function jobdSees(leasesPath: string): { lease_bytes: number; unknown: boolean; blocked: string | null } {
    const p = join(dir, "decide.json");
    writeFileSync(p, JSON.stringify({ leases_path: leasesPath, now: Date.now() / 1000, policy, jobs: [job], memory: hostMem }));
    const r = spawnSync("python3", ["-I", "-c", PY, JOBD, p], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }
  // The ledger as m5-jobd publishes a job it is starting (slice not yet populated).
  const ledgerWith = (starting: boolean): JobMemoryReaders => ({
    readSlice: () => ({ missing: false, populated: false, memoryMax: 40 * GIB, anonShmemBytes: 0 }),
    readLedger: () => starting
      ? { status: "ok", reservedBytes: 40 * GIB, running: [{ project: "dronelab", memBytes: 40 * GIB, deadline: null }] }
      : { status: "ok", reservedBytes: 0, running: [] },
  });

  it("simultaneous: both have published before either reads, and neither starts", async () => {
    const path = join(dir, "start-leases.json");
    const snapshot = join(dir, "at-read.json");
    const file = new StartLeaseFile(path, conf.modelBudgetBytes, () => {});
    const r = await admitHostMemoryWithLease(conf, "big", {
      getRunning: async () => [],
      // m5-jobd reads the gateway file at the same moment the gateway reads memory.
      readMemory: async () => { writeFileSync(snapshot, readFileSync(path)); return memory(); },
      jobMemory: ledgerWith(true), leases: new StartLeaseRegistry(), startLeaseFile: file, log: () => {},
    });
    expect(r.rejection?.code).toBe("m5_memory_busy");
    expect(jobdSees(snapshot)).toEqual({ lease_bytes: 70 * GIB, unknown: false, blocked: "host_memory" });
    // The refused candidate is withdrawn, so the job goes ahead on its next tick.
    expect(jobdSees(path).blocked).toBeNull();
  });

  it("gateway first: an admitted cold start keeps the job out until its lease ends", async () => {
    const path = join(dir, "start-leases.json");
    const leases = new StartLeaseRegistry();
    const file = new StartLeaseFile(path, conf.modelBudgetBytes, () => {});
    leases.onChange(() => { file.write(leases.startLeases()); });
    const r = await admitHostMemoryWithLease(conf, "big", { getRunning: async () => [], readMemory: memory, jobMemory: ledgerWith(false), leases, startLeaseFile: file, log: () => {} });
    expect(r.rejection).toBeNull();
    expect(jobdSees(path).blocked).toBe("host_memory");
    r.lease!.release();
    expect(jobdSees(path).blocked).toBeNull();
  });

  it("job first: a job published as starting keeps the cold start out", async () => {
    const r = await admitHostMemoryWithLease(conf, "big", { getRunning: async () => [], readMemory: memory, jobMemory: ledgerWith(true), leases: new StartLeaseRegistry(), startLeaseFile: new StartLeaseFile(join(dir, "s.json"), conf.modelBudgetBytes, () => {}), log: () => {} });
    expect(r.rejection).toMatchObject({ code: "m5_memory_busy", reason: "insufficient_memory" });
  });
});
