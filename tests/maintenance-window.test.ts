import { describe, expect, it } from "vitest";
import { AdmissionController, AdmissionRejected } from "../src/homeserver/admission.js";
import {
  ExclusiveMaintenanceWindow,
  MaintenanceWindowBusyError,
  MaintenanceWindowDrainError,
  MaintenanceWindowTokenError,
} from "../src/homeserver/maintenance-window.js";

function controller(): AdmissionController {
  return new AdmissionController({
    maxInflight: 1,
    ownerQueueMaxMs: 20,
    retryAfterAtCapSeconds: 1,
  });
}

const req = (lane: "owner" | "guest") => ({
  lane,
  requestedModel: "m1",
  keyMaxParallel: 1,
  keyInflight: 0,
});

describe("ExclusiveMaintenanceWindow", () => {
  it("acquires the canonical lease, fences both lanes, and restores on close", async () => {
    const ctrl = controller();
    let releases = 0;
    let now = 1_000;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releases++; } }),
      residencyQuietMs: 0,
      observeRunning: async () => [{ model: "m1", state: "ready", ttlSeconds: 30 }],
      now: () => now,
      sleep: async () => { now += 1; },
      createToken: () => "opaque-token",
    });

    const opened = await window.open({ ttlMs: 60_000, drainTimeoutMs: 100, model: "m1", purpose: "test" });
    expect(opened.evidence).toMatchObject({ holdModel: "single", jobHoldExpiresAt: null });
    expect(opened.evidence).toMatchObject({ mode: "exclusive", inflight: 0, ownerQueued: 0 });
    await expect(ctrl.acquire(req("owner"))).rejects.toBeInstanceOf(AdmissionRejected);
    await expect(ctrl.acquire(req("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
    await window.close(opened.token);
    expect(releases).toBe(1);
    const releaseOwner = await ctrl.acquire(req("owner"));
    releaseOwner();
  });

  it("fails closed and releases/restores when admitted work does not drain", async () => {
    const ctrl = controller();
    const activeRelease = await ctrl.acquire(req("owner"));
    let releases = 0;
    let now = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releases++; } }),
      residencyQuietMs: 0,
      observeRunning: async () => [],
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await expect(
      window.open({ ttlMs: 1_000, drainTimeoutMs: 5, model: "m1", purpose: "test" }),
    ).rejects.toBeInstanceOf(MaintenanceWindowDrainError);
    expect(releases).toBe(1);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
    activeRelease();
  });

  it("rejects a second window and invalid release tokens", async () => {
    const ctrl = controller();
    let now = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => undefined }),
      residencyQuietMs: 0,
      observeRunning: async () => [],
      now: () => now,
      sleep: async () => { now++; },
      createToken: () => "right",
    });
    const opened = await window.open({ ttlMs: 1_000, drainTimeoutMs: 10, model: "m1", purpose: "test" });
    await expect(
      window.open({ ttlMs: 1_000, drainTimeoutMs: 10, model: "m1", purpose: "test" }),
    ).rejects.toBeInstanceOf(MaintenanceWindowBusyError);
    await expect(window.close("wrong")).rejects.toBeInstanceOf(MaintenanceWindowTokenError);
    await window.close(opened.token);
  });

  it("waits out a starting llama-swap state before returning evidence", async () => {
    const ctrl = controller();
    let calls = 0;
    let now = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => undefined }),
      residencyQuietMs: 0,
      observeRunning: async () => {
        calls++;
        return [{ model: "m1", state: calls === 1 ? "starting" : "ready", ttlSeconds: 30 }];
      },
      now: () => now,
      sleep: async () => { now++; },
    });
    const opened = await window.open({ ttlMs: 1_000, drainTimeoutMs: 10, model: "m1", purpose: "test" });
    expect(calls).toBe(3);
    await window.close(opened.token);
  });

  it("waits out an eviction and the hidden gap before an abandoned start becomes visible (INFER-698)", async () => {
    const ctrl = controller();
    let now = 0;
    // What llama-swap shows after a client left during a swap from m1 to m2.
    const residency = () => now < 3_000 ? [{ model: "m1", state: "stopping", ttlSeconds: null }]
      : now < 4_500 ? []
      : now < 9_000 ? [{ model: "m2", state: "starting", ttlSeconds: null }]
      : [{ model: "m2", state: "ready", ttlSeconds: null }];
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => undefined }),
      observeRunning: async () => residency(),
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    const opened = await window.open({ ttlMs: 60_000, drainTimeoutMs: 60_000, model: "m1", purpose: "test" });
    expect(opened.evidence.runningModels).toEqual([{ model: "m2", state: "ready", ttlSeconds: null }]);
    expect(now).toBeGreaterThanOrEqual(11_000);
    await window.close(opened.token);
  });

  it("does not count a wall-clock step as quiet time (INFER-698)", async () => {
    let elapsed = 0;
    const window = new ExclusiveMaintenanceWindow(controller(), {
      acquireLease: async () => ({ release: async () => undefined }),
      observeRunning: async () => [],
      now: () => elapsed + (elapsed >= 100 ? 5_000 : 0), // the wall clock jumps forward 5 s
      monotonicNow: () => elapsed,
      sleep: async (ms) => { elapsed += ms; },
    });
    const opened = await window.open({ ttlMs: 60_000, drainTimeoutMs: 60_000, model: "m1", purpose: "test" });
    expect(elapsed).toBeGreaterThanOrEqual(2_000);
    await window.close(opened.token);
  });

  it("refuses the window while a model is still stopping, and a drain timeout no longer than the quiet time (INFER-698)", async () => {
    const ctrl = controller();
    let now = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => undefined }),
      observeRunning: async () => [{ model: "m1", state: "stopping", ttlSeconds: null }],
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await expect(window.open({ ttlMs: 60_000, drainTimeoutMs: 10_000, model: "m1", purpose: "test" }))
      .rejects.toBeInstanceOf(MaintenanceWindowDrainError);
    await expect(window.open({ ttlMs: 60_000, drainTimeoutMs: 2_000, model: "m1", purpose: "test" }))
      .rejects.toBeInstanceOf(RangeError);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
  });

  it("releases the lease and restores admission when the operator disconnects during drain", async () => {
    const ctrl = controller();
    const activeRelease = await ctrl.acquire(req("owner"));
    const abort = new AbortController();
    let releases = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releases++; } }),
      residencyQuietMs: 0,
      observeRunning: async () => [],
      sleep: async () => { abort.abort(); },
    });
    await expect(window.open({
      ttlMs: 1_000,
      drainTimeoutMs: 100,
      model: "m1",
      purpose: "test",
      signal: abort.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(releases).toBe(1);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
    activeRelease();
  });

  it("uses the TTL as an independent automatic restore backstop", async () => {
    const ctrl = controller();
    let releases = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releases++; } }),
      residencyQuietMs: 0,
      observeRunning: async () => [],
    });
    await window.open({ ttlMs: 10, drainTimeoutMs: 100, model: "m1", purpose: "test" });
    expect(ctrl.snapshot().maintenanceScope).toBe("exclusive");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(releases).toBe(1);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
  });

  it("stays busy until a closing window has lifted its own fence (INFER-606)", async () => {
    const ctrl = controller();
    let finishRelease!: () => void;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: () => new Promise<void>((resolve) => { finishRelease = resolve; }) }),
      residencyQuietMs: 0,
      observeRunning: async () => [],
    });
    const { token } = await window.open({ ttlMs: 60_000, drainTimeoutMs: 500, model: "m1", purpose: "test" });
    const closed = window.close(token);
    let stopped = false;
    const shutdown = window.shutdown().then(() => { stopped = true; });
    expect(window.isBusy()).toBe(true);
    expect(ctrl.maintenanceScopeNow()).toBe("exclusive");
    await expect(
      window.open({ ttlMs: 60_000, drainTimeoutMs: 500, model: "m1", purpose: "test" }),
    ).rejects.toBeInstanceOf(MaintenanceWindowBusyError);
    expect(stopped).toBe(false); // shutdown waits for the restore in progress
    finishRelease();
    await closed;
    await shutdown;
    expect(window.isBusy()).toBe(false);
    expect(ctrl.maintenanceScopeNow()).toBe("off");
  });

  it.each(["guest", "exclusive"] as const)("puts back the operator's own %s fence after a failed and a closed window (INFER-606)", async (scope) => {
    let now = 0;
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20, retryAfterAtCapSeconds: 1, now: () => now });
    let state = "starting";
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => undefined }),
      residencyQuietMs: 0,
      observeRunning: async () => [{ model: "m1", state, ttlSeconds: null }],
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    ctrl.setMaintenanceMode(true, 10_000, scope);
    await expect(
      window.open({ ttlMs: 1_000, drainTimeoutMs: 100, model: "m1", purpose: "test" }),
    ).rejects.toBeInstanceOf(MaintenanceWindowDrainError);
    expect(ctrl.maintenanceScopeNow()).toBe(scope);
    state = "ready";
    const { token } = await window.open({ ttlMs: 1_000, drainTimeoutMs: 200, model: "m1", purpose: "test" });
    await window.close(token);
    expect(ctrl.maintenanceScopeNow()).toBe(scope);
    now = 10_001;
    expect(ctrl.maintenanceScopeNow()).toBe("off");
  });

  it("refuses the window when the fence expired during a slow residency read (INFER-606)", async () => {
    let now = 0;
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20, retryAfterAtCapSeconds: 1, now: () => now });
    let reads = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => undefined }),
      residencyQuietMs: 0,
      observeRunning: async () => { if (++reads === 2) now += 5_000; return []; },
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await expect(
      window.open({ ttlMs: 1_000, drainTimeoutMs: 1_000, model: "m1", purpose: "test" }),
    ).rejects.toThrow(/fence expired/);
    expect(ctrl.maintenanceScopeNow()).toBe("off");
  });

  it("never drops the operator's longer fence while a window opens slowly or closes slowly (INFER-606)", async () => {
    let now = 0;
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20, retryAfterAtCapSeconds: 1, now: () => now });
    const seen: string[] = [];
    let slowRead = true;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { now += 5_000; seen.push(ctrl.maintenanceScopeNow()); } }),
      residencyQuietMs: 0,
      observeRunning: async () => { if (slowRead) { now += 50_000; seen.push(ctrl.maintenanceScopeNow()); } return []; },
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    ctrl.setMaintenanceMode(true); // guest-only, no deadline
    const options = { ttlMs: 1_000, drainTimeoutMs: 1_000, model: "m1", purpose: "test" };
    await expect(window.open(options)).rejects.toBeInstanceOf(MaintenanceWindowDrainError);
    expect(seen).toEqual(["guest", "guest"]);
    seen.length = 0;
    slowRead = false;
    const { token } = await window.open(options);
    await window.close(token);
    expect(seen).toEqual(["exclusive"]); // the closing window's own fence outlasts its lease release
    expect(ctrl.maintenanceScopeNow()).toBe("guest");
  });

  it("does not bring back an operator fence that ran out during the window (INFER-606)", async () => {
    let now = 0;
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20, retryAfterAtCapSeconds: 1, now: () => now });
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => undefined }),
      residencyQuietMs: 0,
      observeRunning: async () => [],
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    ctrl.setMaintenanceMode(true, 1_000, "exclusive");
    const { token } = await window.open({ ttlMs: 60_000, drainTimeoutMs: 1_000, model: "m1", purpose: "test" });
    now += 2_000;
    expect(ctrl.maintenanceScopeNow()).toBe("exclusive");
    await window.close(token);
    expect(ctrl.maintenanceScopeNow()).toBe("off");
  });

  it("restores admission if the canonical lease is reclaimed", async () => {
    const ctrl = controller();
    let onLeaseLost: (() => void) | undefined;
    let releases = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async (options) => {
        onLeaseLost = options.onLeaseLost;
        return { release: async () => { releases++; } };
      },
      residencyQuietMs: 0,
      observeRunning: async () => [],
    });
    await window.open({ ttlMs: 1_000, drainTimeoutMs: 100, model: "m1", purpose: "test" });
    onLeaseLost?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releases).toBe(1);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
  });
});
