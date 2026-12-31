import { describe, it, expect } from "vitest";
import {
  admit,
  AdmissionController,
  AdmissionRejected,
  ADMISSION_REJECTION_WINDOW_MS,
  ADMISSION_QUEUE_VIEW_LIMIT,
  type AdmissionRequest,
} from "../src/homeserver/admission.js";

// INFER-638: content-blind occupancy view and attributable server_busy reasons.

const REJECTION_BUCKET_MS_FOR_TEST = 10_000;
const TRUST = (model: string): boolean => ["m1", "m2", "m3", "cpu-model", "image-flux"].includes(model);

function clock(startMs = Date.UTC(2026, 11, 18, 12, 0, 0)) {
  let t = startMs;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

function ownerReq(p: Partial<AdmissionRequest> = {}): AdmissionRequest {
  return { lane: "owner", requestedModel: "m1", keyMaxParallel: 4, keyInflight: 0, keyId: "alice", route: "chat", ...p };
}

function guestReq(p: Partial<AdmissionRequest> = {}): AdmissionRequest {
  return { lane: "guest", requestedModel: "m2", keyMaxParallel: 4, keyInflight: 0, keyId: "guest-1", route: "chat", ...p };
}

async function rejection(p: Promise<unknown>): Promise<AdmissionRejected> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AdmissionRejected) return err;
    throw err;
  }
  throw new Error("expected AdmissionRejected");
}

describe("admit() reject reasons", () => {
  const cfg = { ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2 };
  const base = { maxInflight: 1, inflight: 0, ownerQueued: 0, activeModel: null };

  it("labels maintenance, per-key cap and guest-at-capacity refusals", () => {
    expect(admit({ ...base, maintenanceMode: true }, guestReq(), cfg)).toMatchObject({ decision: "reject", reason: "maintenance" });
    expect(admit(base, guestReq({ keyMaxParallel: 1, keyInflight: 1 }), cfg)).toMatchObject({ decision: "reject", reason: "key_parallel_cap" });
    expect(admit(base, ownerReq({ keyMaxParallel: 0, keyInflight: 0 }), cfg)).toMatchObject({ decision: "reject", reason: "key_parallel_cap" });
    expect(admit(base, ownerReq({ keyMaxParallel: 1, keyInflight: 1 }), cfg)).toMatchObject({ decision: "queue", maxWaitMs: cfg.ownerQueueMaxMs });
    expect(admit({ ...base, inflight: 1 }, guestReq(), cfg)).toMatchObject({ decision: "reject", reason: "at_capacity" });
  });
});

describe("AdmissionController.occupancy(TRUST)", () => {
  it("is empty on a fresh controller", () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2, now: c.now });
    const occ = ctrl.occupancy(TRUST);
    expect(occ).toMatchObject({
      observedAt: new Date(c.now()).toISOString(),
      coverage: "gateway_admitted_only",
      maxInflight: 2,
      inflight: 0,
      maintenance: "off",
      activity: {
        ownerActive: false,
        guestActive: false,
        ownerInflight: 0,
        guestInflight: 0,
        backgroundInflight: 0,
        ownerQueued: 0,
        guestQueued: 0,
        totalOwnerInflight: 0,
        totalGuestInflight: 0,
      },
      slots: [],
      queued: [],
      lanes: [],
      rejections: { windowSeconds: ADMISSION_REJECTION_WINDOW_MS / 1000, total: 0 },
    });
    expect(Object.values(occ.rejections.byReason).every((n) => n === 0)).toBe(true);
  });

  it("lists held slots and the owner queue with ages, then drops released entries", async () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2, now: c.now });
    const releaseA = await ctrl.acquire(ownerReq({ keyId: "alice", requestedModel: "m1", route: "chat" }));
    c.advance(1_000);
    const releaseB = await ctrl.acquire(guestReq({ keyId: "guest-1", requestedModel: "m2", route: "ask" }));
    c.advance(500);
    const waiting = ctrl.acquire(ownerReq({ keyId: "bob", requestedModel: "m3", route: "tokenize" }));
    c.advance(250);

    let occ = ctrl.occupancy(TRUST);
    expect(occ.inflight).toBe(2);
    expect(occ.slots).toEqual([
      expect.objectContaining({ kind: "request", lane: "owner", key: "alice", model: "m1", route: "chat", ageMs: 1_750, queued: false }),
      expect.objectContaining({ kind: "request", lane: "guest", key: "guest-1", model: "m2", route: "ask", ageMs: 750, queued: false }),
    ]);
    expect(occ.queued).toEqual([
      expect.objectContaining({ position: 0, lane: "owner", key: "bob", model: "m3", route: "tokenize", waitMs: 250, keyCapped: false }),
    ]);

    releaseA();
    releaseA(); // idempotent: must not drop another slot
    const releaseC = await waiting;
    occ = ctrl.occupancy(TRUST);
    expect(occ.inflight).toBe(2);
    expect(occ.queued).toEqual([]);
    expect(occ.slots.map((s) => s.key)).toEqual(["guest-1", "bob"]);
    expect(occ.slots.find((s) => s.key === "bob")).toMatchObject({ queued: true, ageMs: 0 });

    releaseB();
    releaseC();
    expect(ctrl.occupancy(TRUST)).toMatchObject({ inflight: 0, slots: [], queued: [] });
  });

  it("lists at most ADMISSION_QUEUE_VIEW_LIMIT waiters and reports the full depth (review P2, round 3)", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2 });
    const release = await ctrl.acquire(ownerReq({ keyId: "alice" }));
    const abort = new AbortController();
    const waiting = Array.from({ length: ADMISSION_QUEUE_VIEW_LIMIT + 10 }, (_, i) =>
      ctrl.acquire(ownerReq({ keyId: `k${i}` }), abort.signal).catch(() => null));
    const occ = ctrl.occupancy(TRUST);
    expect(occ.queued).toHaveLength(ADMISSION_QUEUE_VIEW_LIMIT);
    expect(occ.queuedTotal).toBe(ADMISSION_QUEUE_VIEW_LIMIT + 10);
    expect(occ.queued[0]).toMatchObject({ position: 0, key: "k0" });
    abort.abort();
    await Promise.all(waiting);
    expect(ctrl.occupancy(TRUST)).toMatchObject({ queued: [], queuedTotal: 0 });
    release();
  });

  it("flags a waiter held back by its own key cap", async () => {
    const ctrl = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2 });
    const alice = ownerReq({ keyId: "alice", keyMaxParallel: 2 });
    const releaseA = await ctrl.acquire(alice);
    const releaseBob = await ctrl.acquire(ownerReq({ keyId: "bob" }));
    const waitingB = ctrl.acquire(alice);
    const waitingC = ctrl.acquire(alice);
    expect(ctrl.occupancy(TRUST).queued.map((q) => q.keyCapped)).toEqual([false, false]);

    releaseBob(); // admits alice B; alice C now waits on alice's own cap, not a global slot
    const releaseB = await waitingB;
    expect(ctrl.occupancy(TRUST).queued).toEqual([expect.objectContaining({ key: "alice", position: 0, keyCapped: true })]);

    releaseA();
    const releaseC = await waitingC;
    releaseB();
    releaseC();
    expect(ctrl.occupancy(TRUST)).toMatchObject({ inflight: 0, slots: [], queued: [] });
  });

  it("shows the background measurement lease as its own kind", () => {
    const ctrl = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    const release = ctrl.tryAcquireBackground(() => {});
    expect(release).not.toBeNull();
    expect(ctrl.occupancy(TRUST).slots).toEqual([
      expect.objectContaining({ kind: "background", lane: null, key: null, model: null, route: "background" }),
    ]);
    release!();
    expect(ctrl.occupancy(TRUST).slots).toEqual([]);
  });

  it("removes a cancelled waiter without counting a rejection", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2 });
    const release = await ctrl.acquire(ownerReq({ keyId: "alice" }));
    const abort = new AbortController();
    const waiting = ctrl.acquire(ownerReq({ keyId: "bob" }), abort.signal);
    abort.abort();
    await expect(waiting).rejects.toThrow("client_closed");
    expect(ctrl.occupancy(TRUST)).toMatchObject({ queued: [], rejections: { total: 0 } });
    release();
  });
});

describe("occupancy attribution and content-blindness (review findings)", () => {
  it("shows only models the trust predicate vouches for (review P1, rounds 1–2)", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2 });
    const free = "please summarise: the secret plan";
    const release = await ctrl.acquire(ownerReq({ keyId: "alice", requestedModel: free }));
    const waiting = ctrl.acquire(ownerReq({ keyId: "bob", requestedModel: "sk-live-0123456789abcdef" }));
    const occ = ctrl.occupancy(TRUST);
    expect(JSON.stringify(occ)).not.toContain("secret plan");
    expect(JSON.stringify(occ)).not.toContain("sk-live");
    expect(occ.slots[0].model).toBe("unknown");
    expect(occ.queued[0].model).toBe("unknown");
    release();
    const releaseBob = await waiting;
    releaseBob();
    const trustedHold = await ctrl.acquire(ownerReq({ keyId: "carol", requestedModel: "m1" }));
    expect(ctrl.occupancy(TRUST).slots[0].model).toBe("m1");
    // Without a predicate nothing is trusted.
    expect(ctrl.occupancy().slots[0].model).toBe("unknown");
    trustedHold();
  });

  it("does not mutate the rejection window on read", () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2, now: c.now });
    ctrl.recordRejection("lane_busy");
    c.advance(ADMISSION_REJECTION_WINDOW_MS * 2);
    const before = (ctrl as unknown as { rejectionBuckets: unknown[] }).rejectionBuckets.length;
    expect(ctrl.occupancy().rejections.total).toBe(0);
    expect((ctrl as unknown as { rejectionBuckets: unknown[] }).rejectionBuckets.length).toBe(before);
  });

  it("summarises owner vs guest activity across GPU and linked lanes and strips guest client labels (INFER-663)", async () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2, now: c.now });
    const evalLane = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2, now: c.now, maintenanceSource: ctrl, laneName: "eval_cpu" });

    const releaseOwner = await ctrl.acquire(ownerReq({ keyId: "alice", requestedModel: "m1", route: "chat", client: "opencode-1" }));
    const releaseGuest = await ctrl.acquire(guestReq({ keyId: "guest-1", requestedModel: "m2", route: "chat", client: "should-be-dropped" }));
    const releaseEvalOwner = await evalLane.acquire(ownerReq({ keyId: "alice", requestedModel: "cpu-model", route: "systemone", client: "eval-runner" }));
    const waitingOwner = ctrl.acquire(ownerReq({ keyId: "bob", requestedModel: "m3", route: "chat", client: "cli-bob" }));

    const occ = ctrl.occupancy(TRUST);
    expect(occ.activity).toEqual({
      ownerActive: true,
      guestActive: true,
      ownerInflight: 1,
      guestInflight: 1,
      backgroundInflight: 0,
      ownerQueued: 1,
      guestQueued: 0,
      totalOwnerInflight: 2,
      totalGuestInflight: 1,
    });
    expect(occ.slots.find((s) => s.lane === "owner")?.client).toBe("opencode-1");
    expect(occ.slots.find((s) => s.lane === "guest")?.client).toBeNull();
    expect(JSON.stringify(occ)).not.toContain("should-be-dropped");
    expect(occ.queued[0]?.client).toBe("cli-bob");

    releaseGuest();
    const occ2 = ctrl.occupancy(TRUST);
    expect(occ2.activity.guestActive).toBe(false);
    expect(occ2.activity.ownerActive).toBe(true);
    expect(occ2.activity.totalGuestInflight).toBe(0);
    expect(occ2.activity.ownerInflight).toBe(2);

    releaseOwner();
    const releaseBob = await waitingOwner;
    releaseBob();
    releaseEvalOwner();
    expect(ctrl.occupancy(TRUST).activity).toMatchObject({ ownerActive: false, guestActive: false, totalOwnerInflight: 0, totalGuestInflight: 0 });
  });

  it("attributes guest async image jobs scheduled on the owner lane as guest activity and strips client labels (INFER-663)", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 2 });
    const releaseBlocker = await ctrl.acquire(ownerReq({ keyId: "alice", requestedModel: "m1", route: "chat", client: "alice-cli" }));

    // Guest async image job queued behind alice on the owner-lane image-worker.
    const guestJobPromise = ctrl.acquire(ownerReq({
      keyId: "image-worker",
      displayKey: "guest-img",
      displayModel: "image-flux",
      route: "image",
      activityLane: "guest",
      client: "should-be-dropped",
      internalRetry: true,
    }));
    const whileQueued = ctrl.occupancy(TRUST);
    expect(whileQueued.activity).toMatchObject({
      ownerActive: true,
      guestActive: true,
      ownerInflight: 1,
      guestInflight: 0,
      ownerQueued: 0,
      guestQueued: 1,
    });
    expect(whileQueued.queued[0]).toMatchObject({ lane: "owner", key: "guest-img", client: null });
    expect(JSON.stringify(whileQueued)).not.toContain("should-be-dropped");

    // Once alice finishes, only the guest image job holds the GPU.
    releaseBlocker();
    const releaseGuestJob = await guestJobPromise;
    const whileRunning = ctrl.occupancy(TRUST);
    expect(whileRunning.activity).toMatchObject({
      ownerActive: false,
      guestActive: true,
      ownerInflight: 0,
      guestInflight: 1,
      ownerQueued: 0,
      guestQueued: 0,
      totalOwnerInflight: 0,
      totalGuestInflight: 1,
    });
    expect(whileRunning.slots[0]).toMatchObject({ lane: "owner", key: "guest-img", client: null, model: "image-flux", route: "image" });
    releaseGuestJob();
    expect(ctrl.occupancy(TRUST).activity).toMatchObject({ ownerActive: false, guestActive: false, totalOwnerInflight: 0, totalGuestInflight: 0 });
  });

  it("shows display attribution instead of the worker identity", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    const release = await ctrl.acquire(ownerReq({
      keyId: "image-worker", requestedModel: null, route: "image", displayKey: "carol", displayModel: "image-flux",
    }));
    expect(ctrl.occupancy(TRUST).slots[0]).toMatchObject({ key: "carol", model: "image-flux", route: "image" });
    release();
  });
});

describe("AdmissionController rejection reasons", () => {
  it("counts each controller refusal under its reason and carries it on the error", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20, retryAfterAtCapSeconds: 2 });
    const release = await ctrl.acquire(ownerReq({ keyId: "alice", keyMaxParallel: 1 }));

    expect((await rejection(ctrl.acquire(guestReq()))).reason).toBe("at_capacity");
    expect((await rejection(ctrl.acquire(guestReq({ keyId: "guest-1", keyMaxParallel: 1, keyInflight: 1 })))).reason).toBe("key_parallel_cap");
    expect((await rejection(ctrl.acquire(ownerReq({ keyId: "bob" })))).reason).toBe("owner_queue_timeout");
    expect(ctrl.occupancy(TRUST).queued).toEqual([]);

    ctrl.setMaintenanceMode(true);
    expect((await rejection(ctrl.acquire(guestReq()))).reason).toBe("maintenance");
    ctrl.setMaintenanceMode(false);

    ctrl.recordRejection("memory_admission");
    ctrl.recordRejection("lane_busy");

    expect(ctrl.occupancy(TRUST).rejections).toMatchObject({
      total: 6,
      byReason: {
        at_capacity: 1,
        key_parallel_cap: 1,
        owner_queue_timeout: 1,
        maintenance: 1,
        memory_admission: 1,
        lane_busy: 1,
      },
    });
    release();
  });

  it("keeps AdmissionRejected backward compatible", () => {
    const err = new AdmissionRejected(3);
    expect(err.message).toBe("server_busy");
    expect(err.retryAfterSeconds).toBe(3);
    expect(err.reason).toBe("at_capacity");
  });

  it("forgets refusals older than the rolling window", () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2, now: c.now });
    ctrl.recordRejection("lane_busy");
    c.advance(ADMISSION_REJECTION_WINDOW_MS / 2);
    ctrl.recordRejection("memory_admission");
    expect(ctrl.occupancy(TRUST).rejections.total).toBe(2);

    c.advance(ADMISSION_REJECTION_WINDOW_MS / 2 + 20_000);
    expect(ctrl.occupancy(TRUST).rejections).toMatchObject({ total: 1, byReason: { lane_busy: 0, memory_admission: 1 } });

    c.advance(ADMISSION_REJECTION_WINDOW_MS);
    expect(ctrl.occupancy(TRUST).rejections.total).toBe(0);
  });

  it("expires refusals on the monotonic clock even when the wall clock steps back (review P2, round 2)", () => {
    const wall = clock();
    const mono = clock(0);
    const ctrl = new AdmissionController({
      maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2, now: wall.now, monotonicNow: mono.now,
    });
    wall.advance(3_600_000);
    ctrl.recordRejection("at_capacity");
    wall.advance(-3_600_000); // NTP step back an hour
    mono.advance(ADMISSION_REJECTION_WINDOW_MS + REJECTION_BUCKET_MS_FOR_TEST);
    expect(ctrl.occupancy().rejections.total).toBe(0);
  });

  it("stays bounded when the wall clock steps backwards (review P2)", () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2, now: c.now });
    for (let i = 0; i < 1_000; i++) {
      ctrl.recordRejection("at_capacity");
      c.advance(i % 2 === 0 ? 60_000 : -60_000);
    }
    const buckets = (ctrl as unknown as { rejectionBuckets: unknown[] }).rejectionBuckets.length;
    expect(buckets).toBeLessThanOrEqual(2);
    expect(ctrl.occupancy(TRUST).rejections.byReason.at_capacity).toBe(1_000);
  });

  it("leaves gateway-internal retries out of the counts (review P2)", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 10, retryAfterAtCapSeconds: 2 });
    const release = await ctrl.acquire(ownerReq({ keyId: "alice" }));
    await rejection(ctrl.acquire(ownerReq({ keyId: "image-worker", internalRetry: true })));
    ctrl.setMaintenanceMode(true);
    await rejection(ctrl.acquire(guestReq({ internalRetry: true })));
    ctrl.setMaintenanceMode(false);
    expect(ctrl.occupancy(TRUST).rejections.total).toBe(0);
    release();
  });

  it("counts a linked lane's refusals on the root and lists the lane's slots (review P1)", async () => {
    const root = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    const lane = new AdmissionController({
      maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2, maintenanceSource: root, laneName: "eval_cpu",
    });
    const release = await lane.acquire(guestReq({ keyId: "guest-1", requestedModel: "cpu-model", route: "systemone" }));
    expect((await rejection(lane.acquire(guestReq({ keyId: "guest-2" })))).reason).toBe("at_capacity");
    lane.recordRejection("memory_admission");

    const occ = root.occupancy(TRUST);
    expect(occ.slots).toEqual([]);
    expect(occ.lanes).toEqual([
      expect.objectContaining({
        lane: "eval_cpu", maxInflight: 1, inflight: 1, queued: [],
        slots: [expect.objectContaining({ key: "guest-1", model: "cpu-model", route: "systemone" })],
      }),
    ]);
    expect(occ.rejections).toMatchObject({ total: 2, byReason: { at_capacity: 1, memory_admission: 1 } });
    release();
    expect(root.occupancy(TRUST).lanes[0]).toMatchObject({ inflight: 0, slots: [] });
  });

  it("bounds rejection memory to the window's buckets", () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2, now: c.now });
    for (let i = 0; i < 10_000; i++) {
      ctrl.recordRejection("at_capacity");
      c.advance(1_000);
    }
    const buckets = (ctrl as unknown as { rejectionBuckets: unknown[] }).rejectionBuckets.length;
    expect(buckets).toBeLessThanOrEqual(ADMISSION_REJECTION_WINDOW_MS / 10_000 + 1);
  });

  it("returns content-blind callerOccupancy with raw keyId matching and queue counts", async () => {
    const c = clock();
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2, now: c.now });
    expect(ctrl.callerOccupancy("alice", "m1")).toEqual({
      slot_free: true, slots_max: 1, slots_in_use: 0, queued: 0, maintenance: "off", model_in_flight: 0,
      caller_key_in_flight: 0, caller_key_queued: 0, caller_key_holds_slot: false,
      caller_key_oldest_inflight_ms: null,
    });

    const releaseAlice = await ctrl.acquire(ownerReq({ keyId: "alice", displayKey: "masked-alice", requestedModel: "m1" }));
    c.advance(300);
    const ac = new AbortController();
    const bobWait = ctrl.acquire(ownerReq({ keyId: "bob", requestedModel: "m2" }), ac.signal);
    const aliceWait = ctrl.acquire(ownerReq({ keyId: "alice", requestedModel: "m1" }), ac.signal);
    c.advance(100);

    // Matches raw keyId even when displayKey differs, never exposes displayKey/bob/m2.
    const aliceOcc = ctrl.callerOccupancy("alice", "m1");
    expect(aliceOcc).toEqual({
      slot_free: false, slots_max: 1, slots_in_use: 1, queued: 2, maintenance: "off", model_in_flight: 1,
      caller_key_in_flight: 1, caller_key_queued: 1, caller_key_holds_slot: true,
      caller_key_oldest_inflight_ms: 400,
    });
    expect(ctrl.callerOccupancy("bob", "m1")).toEqual({
      slot_free: false, slots_max: 1, slots_in_use: 1, queued: 2, maintenance: "off", model_in_flight: 1,
      caller_key_in_flight: 0, caller_key_queued: 1, caller_key_holds_slot: false,
      caller_key_oldest_inflight_ms: null,
    });
    expect(ctrl.callerOccupancy(undefined, "m1")).toEqual({
      slot_free: false, slots_max: 1, slots_in_use: 1, queued: 2, maintenance: "off", model_in_flight: 1,
      caller_key_in_flight: 0, caller_key_queued: 0, caller_key_holds_slot: false,
      caller_key_oldest_inflight_ms: null,
    });
    // Guest callers never observe global slot counts, owner queue depth, or per-model counts.
    expect(ctrl.callerOccupancy("guest-1", "m1", "guest")).toEqual({
      slot_free: false, slots_max: null, slots_in_use: null, queued: null, maintenance: "off",
      model_in_flight: null, caller_key_in_flight: 0, caller_key_queued: 0,
      caller_key_holds_slot: false, caller_key_oldest_inflight_ms: null,
    });

    ctrl.setMaintenanceMode(true, undefined, "guest");
    expect(ctrl.callerOccupancy("bob", "m2").maintenance).toBe("guest");
    expect(ctrl.callerOccupancy("guest-1", "m2", "guest").maintenance).toBe("active");
    expect(ctrl.callerOccupancy("guest-1", "m2", "guest").slot_free).toBe(false);

    ac.abort();
    await expect(bobWait).rejects.toThrow();
    await expect(aliceWait).rejects.toThrow();
    releaseAlice();
  });

  it("INFER-792: callerOccupancy reflects per-model slot_free while keeping guest aggregate fields null", async () => {
    const c = clock();
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
      now: c.now,
    });
    const relMuse = await ctrl.acquire(ownerReq({ keyId: "alice", keyMaxParallel: 4, requestedModel: "muse" }));
    // muse is at its per-model cap (1/1) while global inflight is 1/4
    expect(ctrl.callerOccupancy("alice", "muse", "owner")).toMatchObject({
      slot_free: false,
      slots_max: 4,
      slots_in_use: 1,
      model_in_flight: 1,
    });
    // loom still has room (0/4) and global has room (1/4)
    expect(ctrl.callerOccupancy("alice", "loom", "owner")).toMatchObject({
      slot_free: true,
      slots_max: 4,
      slots_in_use: 1,
      model_in_flight: 0,
    });
    // Guest sees slot_free per model without leaking global/model counts
    expect(ctrl.callerOccupancy("guest-1", "muse", "guest")).toEqual({
      slot_free: false,
      slots_max: null,
      slots_in_use: null,
      queued: null,
      maintenance: "off",
      model_in_flight: null,
      caller_key_in_flight: 0,
      caller_key_queued: 0,
      caller_key_holds_slot: false,
      caller_key_oldest_inflight_ms: null,
    });
    expect(ctrl.callerOccupancy("guest-1", "loom", "guest")).toEqual({
      slot_free: true,
      slots_max: null,
      slots_in_use: null,
      queued: null,
      maintenance: "off",
      model_in_flight: null,
      caller_key_in_flight: 0,
      caller_key_queued: 0,
      caller_key_holds_slot: false,
      caller_key_oldest_inflight_ms: null,
    });
    relMuse();
  });
});
