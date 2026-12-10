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
      observeRunning: async () => [{ model: "m1", state: "ready", ttlSeconds: 30 }],
      now: () => now,
      sleep: async () => { now += 1; },
      createToken: () => "opaque-token",
    });

    const opened = await window.open({ ttlMs: 60_000, drainTimeoutMs: 100, model: "m1", purpose: "test" });
    expect(opened.evidence).toMatchObject({ mode: "exclusive", inflight: 0, ownerQueued: 0 });
    await expect(ctrl.acquire(req("owner"))).rejects.toBeInstanceOf(AdmissionRejected);
    await expect(ctrl.acquire(req("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
    await window.close(opened.token);
    expect(releases).toBe(1);
    const releaseOwner = await ctrl.acquire(req("owner"));
    releaseOwner();
  });

  it("verifies only the held, drained and unexpired window for the exact token", async () => {
    const ctrl = controller();
    let now = 1_000;
    let monotonicNow = 0;
    let held = true;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => {}, isHeld: async () => held }),
      observeRunning: async () => [],
      now: () => now,
      monotonicNow: () => monotonicNow,
      sleep: async () => {},
    });
    const opened = await window.open({ ttlMs: 1_000, drainTimeoutMs: 10, model: "m1", purpose: "test" });
    try {
      await expect(window.verify(opened.token)).resolves.toEqual(opened.evidence);
      await expect(window.verify("another-token")).rejects.toBeInstanceOf(MaintenanceWindowTokenError);
      held = false;
      await expect(window.verify(opened.token)).rejects.toThrow("ownership could not be verified");
      held = true;
      ctrl.setMaintenanceMode(false);
      await expect(window.verify(opened.token)).rejects.toThrow("exclusive admission fence is not drained");
      ctrl.setMaintenanceMode(true, 1_000, "exclusive");
      now = 2_000;
      await expect(window.verify(opened.token)).rejects.toBeInstanceOf(MaintenanceWindowTokenError);
      now = 1_000;
      monotonicNow = 1_000;
      await expect(window.verify(opened.token)).rejects.toBeInstanceOf(MaintenanceWindowTokenError);
    } finally {
      await window.close(opened.token);
    }
  });

  it("keeps status busy during release and discards a pending proof if close has started", async () => {
    const ctrl = controller();
    let resolveOwnership!: (held: boolean) => void;
    const ownership = new Promise<boolean>((resolve) => { resolveOwnership = resolve; });
    let resolveDigest!: (digest: string) => void;
    const digest = new Promise<string>((resolve) => { resolveDigest = resolve; });
    let resolveRelease!: () => void;
    const release = new Promise<void>((resolve) => { resolveRelease = resolve; });
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: () => release, isHeld: () => ownership, readRecoveryDigest: () => digest }),
      observeRunning: async () => [],
      sleep: async () => {},
    });
    const plan = { ttlMs: 60_000, drainTimeoutMs: 10, model: "m1", purpose: "test" };
    const { token } = await window.open(plan);
    const pending = window.verify(token);
    const pendingProbe = window.verifyProbeLease(token);
    const closing = window.close(token);
    try {
      expect(window.isBusy()).toBe(true);
      await expect(window.open(plan)).rejects.toBeInstanceOf(MaintenanceWindowBusyError);
      resolveOwnership(true);
      await expect(pending).rejects.toBeInstanceOf(MaintenanceWindowTokenError);
      resolveDigest("a".repeat(64));
      await expect(pendingProbe).rejects.toBeInstanceOf(MaintenanceWindowTokenError);
      expect(ctrl.snapshot().maintenanceScope).toBe("exclusive");
    } finally {
      resolveRelease();
      await closing;
    }
    expect(window.isBusy()).toBe(false);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
  });

  it("fences both lanes past the window TTL and retries an unverified close", async () => {
    let now = 0;
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20,
      retryAfterAtCapSeconds: 1, now: () => now });
    let cleanupVerified = false;
    let releases = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releases++; }, isHeld: async () => true,
        isReleased: async () => cleanupVerified }),
      observeRunning: async () => [],
      now: () => now,
      sleep: async () => {},
    });
    const plan = { ttlMs: 1_000, drainTimeoutMs: 10, model: "m1", purpose: "test" };
    const { token } = await window.open(plan);
    await expect(window.close(token)).rejects.toThrow("GPU lease retirement could not be verified");
    now = 3_000;
    expect(window.isBusy()).toBe(true);
    await expect(window.open(plan)).rejects.toBeInstanceOf(MaintenanceWindowBusyError);
    await expect(window.verify(token)).rejects.toBeInstanceOf(MaintenanceWindowTokenError);
    await expect(ctrl.acquire(req("owner"))).rejects.toBeInstanceOf(AdmissionRejected);
    await expect(ctrl.acquire(req("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
    cleanupVerified = true;
    await window.close(token);
    expect(releases).toBe(3);
    expect(window.isBusy()).toBe(false);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
  });

  it("retries a transient retirement observation without another command", async () => {
    const ctrl = controller();
    let releaseAttempts = 0;
    let observations = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releaseAttempts++; },
        isReleased: async () => ++observations === 2 }),
      observeRunning: async () => [],
      sleep: async () => {},
    });
    const { token } = await window.open({ ttlMs: 1_000, drainTimeoutMs: 10, model: "m1", purpose: "test" });
    await window.close(token);
    expect(releaseAttempts).toBe(2);
    expect(window.isBusy()).toBe(false);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
  });

  it("fails closed and releases/restores when admitted work does not drain", async () => {
    const ctrl = controller();
    const activeRelease = await ctrl.acquire(req("owner"));
    let releases = 0;
    let now = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releases++; } }),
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

  it("releases the lease and restores admission when the operator disconnects during drain", async () => {
    const ctrl = controller();
    const activeRelease = await ctrl.acquire(req("owner"));
    const abort = new AbortController();
    let releases = 0;
    const window = new ExclusiveMaintenanceWindow(ctrl, {
      acquireLease: async () => ({ release: async () => { releases++; } }),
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
      observeRunning: async () => [],
    });
    await window.open({ ttlMs: 10, drainTimeoutMs: 100, model: "m1", purpose: "test" });
    expect(ctrl.snapshot().maintenanceScope).toBe("exclusive");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(releases).toBe(1);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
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
      observeRunning: async () => [],
    });
    await window.open({ ttlMs: 1_000, drainTimeoutMs: 100, model: "m1", purpose: "test" });
    onLeaseLost?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releases).toBe(1);
    expect(ctrl.snapshot().maintenanceMode).toBe(false);
  });
});
