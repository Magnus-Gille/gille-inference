import { describe, it, expect } from "vitest";
import {
  admit,
  AdmissionController,
  AdmissionRejected,
  MAINTENANCE_RETRY_AFTER_DEFAULT,
  type AdmissionState,
  type AdmissionRequest,
} from "../src/homeserver/admission.js";

const CFG = { ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2 };

function state(p: Partial<AdmissionState> = {}): AdmissionState {
  return {
    maxInflight: 2,
    inflight: 0,
    ownerQueued: 0,
    activeModel: null,
    ...p,
  };
}

function reqFor(lane: "owner" | "guest", p: Partial<AdmissionRequest> = {}): AdmissionRequest {
  return {
    lane,
    requestedModel: null,
    keyMaxParallel: 4,
    keyInflight: 0,
    ...p,
  };
}

function acquireWithSignal(controller: AdmissionController, req: AdmissionRequest, signal?: AbortSignal) {
  return controller.acquire(req, signal);
}

function within<T>(promise: Promise<T>, timeoutMs: number): Promise<{ settled: true; value: T } | { settled: false }> {
  return Promise.race([
    promise.then((value) => ({ settled: true as const, value })),
    new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), timeoutMs)),
  ]);
}

describe("admit() pure decision", () => {
  it("admits both lanes when a slot is free", () => {
    expect(admit(state(), reqFor("owner"), CFG).decision).toBe("admit");
    expect(admit(state(), reqFor("guest"), CFG).decision).toBe("admit");
  });

  it("at cap + guest → reject 503 with the at-cap retry-after", () => {
    const r = admit(state({ inflight: 2 }), reqFor("guest"), CFG);
    expect(r.decision).toBe("reject");
    if (r.decision === "reject") {
      expect(r.status).toBe(503);
      expect(r.retryAfterSeconds).toBe(CFG.retryAfterAtCapSeconds);
    }
  });

  it("at cap + owner → queue with maxWaitMs = ownerQueueMaxMs (preemption)", () => {
    const r = admit(state({ inflight: 2 }), reqFor("owner"), CFG);
    expect(r.decision).toBe("queue");
    if (r.decision === "queue") expect(r.maxWaitMs).toBe(CFG.ownerQueueMaxMs);
  });

  it("per-key cap rejects even with global slots free", () => {
    const r = admit(state({ inflight: 0 }), reqFor("owner", { keyMaxParallel: 1, keyInflight: 1 }), CFG);
    expect(r.decision).toBe("reject");
  });

  it("per-key cap queues tracked owner with positive cap, but immediately rejects guest or zero cap", () => {
    const ownerQueued = admit(
      state({ inflight: 0 }),
      reqFor("owner", { keyId: "alice", keyMaxParallel: 2, keyInflight: 2 }),
      CFG
    );
    expect(ownerQueued).toMatchObject({ decision: "queue", maxWaitMs: CFG.ownerQueueMaxMs });

    const guestRejected = admit(
      state({ inflight: 0 }),
      reqFor("guest", { keyId: "guest-1", keyMaxParallel: 2, keyInflight: 2 }),
      CFG
    );
    expect(guestRejected).toMatchObject({
      decision: "reject",
      status: 503,
      retryAfterSeconds: 1,
      reason: "key_parallel_cap",
    });

    const ownerZeroCap = admit(
      state({ inflight: 0 }),
      reqFor("owner", { keyId: "alice", keyMaxParallel: 0, keyInflight: 0 }),
      CFG
    );
    expect(ownerZeroCap).toMatchObject({
      decision: "reject",
      status: 503,
      reason: "key_parallel_cap",
      retryAfterSeconds: 5,
    });

    for (const keyId of [undefined, ""] as const) {
      const untracked = admit(
        state({ inflight: 0 }),
        reqFor("owner", { keyId, keyMaxParallel: 1, keyInflight: 1 }),
        CFG
      );
      expect(untracked).toMatchObject({
        decision: "reject",
        status: 503,
        reason: "key_parallel_cap",
        retryAfterSeconds: 5,
      });
    }
  });

  it("wouldSwapModel reflects requestedModel vs activeModel", () => {
    const swap = admit(state({ activeModel: "a" }), reqFor("owner", { requestedModel: "b" }), CFG);
    expect(swap.wouldSwapModel).toBe(true);
    const same = admit(state({ activeModel: "a" }), reqFor("owner", { requestedModel: "a" }), CFG);
    expect(same.wouldSwapModel).toBe(false);
  });

  it("wouldSwapModel is false when no model is active or none is requested", () => {
    // The live state: activeModel is always null because setActiveModel() is unwired by
    // design (llama-swap owns swap), so wouldSwapModel never fires in v1.
    expect(
      admit(state({ activeModel: null }), reqFor("owner", { requestedModel: "b" }), CFG).wouldSwapModel
    ).toBe(false);
    expect(
      admit(state({ activeModel: "a" }), reqFor("owner", { requestedModel: null }), CFG).wouldSwapModel
    ).toBe(false);
  });
});

describe("AdmissionController", () => {
  it("cancels a queued owner, removes it from FIFO, and releases no slot or per-key capacity", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    const releaseHolder = await ctrl.acquire(reqFor("owner", { keyId: "holder", keyMaxParallel: 1 }));
    const cancelledSignal = new AbortController();
    const cancelledResult = acquireWithSignal(
      ctrl,
      reqFor("owner", { keyId: "alice", keyMaxParallel: 1 }),
      cancelledSignal.signal,
    ).then(
      (release) => { release(); return { kind: "resolved" as const }; },
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    const nextSameKey = acquireWithSignal(ctrl, reqFor("owner", { keyId: "alice", keyMaxParallel: 1 })).then(
      (release) => { release(); return "admitted" as const; },
      () => "rejected" as const,
    );

    try {
      await Promise.resolve();
      expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 2 });
      cancelledSignal.abort();

      const cancellation = await within(cancelledResult, 100);
      expect(cancellation.settled).toBe(true);
      if (cancellation.settled) {
        expect(cancellation.value.kind).toBe("rejected");
        if (cancellation.value.kind === "rejected") {
          expect(cancellation.value.error).toBeInstanceOf(Error);
          expect((cancellation.value.error as Error).name).toBe("AdmissionCancelled");
        }
      }
      expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 1 });

      releaseHolder();
      expect(await within(nextSameKey, 250)).toMatchObject({ settled: true, value: "admitted" });
      expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
    } finally {
      releaseHolder();
    }
  });

  it("does not preempt background work for an already-aborted owner", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    let abortCalls = 0;
    const releaseBackground = ctrl.tryAcquireBackground(() => { abortCalls++; })!;
    const signal = new AbortController();
    signal.abort();
    const acquisition = acquireWithSignal(ctrl, reqFor("owner"), signal.signal).then(
      (release) => { release(); return { kind: "resolved" as const }; },
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );

    try {
      const result = await within(acquisition, 100);
      expect(result.settled).toBe(true);
      if (result.settled) {
        expect(result.value.kind).toBe("rejected");
        if (result.value.kind === "rejected") {
          expect((result.value.error as Error).name).toBe("AdmissionCancelled");
        }
      }
      expect(abortCalls).toBe(0);
      expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 0 });
    } finally {
      releaseBackground();
      await within(acquisition, 100);
    }
  });

  it("does not acquire after cancellation while draining background work", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    let abortCalls = 0;
    const releaseBackground = ctrl.tryAcquireBackground(() => { abortCalls++; })!;
    const signal = new AbortController();
    const acquisition = acquireWithSignal(ctrl, reqFor("owner"), signal.signal).then(
      (release) => { release(); return { kind: "resolved" as const }; },
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );

    try {
      await Promise.resolve();
      expect(abortCalls).toBe(1);
      expect(ctrl.snapshot().inflight).toBe(1);
      signal.abort();
      releaseBackground();

      const result = await within(acquisition, 100);
      expect(result.settled).toBe(true);
      if (result.settled) {
        expect(result.value.kind).toBe("rejected");
        if (result.value.kind === "rejected") {
          expect((result.value.error as Error).name).toBe("AdmissionCancelled");
        }
      }
      expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
    } finally {
      releaseBackground();
      await within(acquisition, 100);
    }
  });

  it("preempts and drains a background lease before admitting a real request", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2 });
    let aborts = 0;
    let releaseBackground!: () => void;
    const release = ctrl.tryAcquireBackground(() => { aborts++; releaseBackground(); });
    expect(release).not.toBeNull();
    releaseBackground = release!;
    expect(ctrl.snapshot().inflight).toBe(1);
    const owner = ctrl.acquire(reqFor("owner"));
    await Promise.resolve();
    expect(aborts).toBe(1);
    const releaseOwner = await owner;
    expect(ctrl.snapshot().inflight).toBe(1);
    releaseOwner();
    expect(ctrl.snapshot().inflight).toBe(0);
  });

  it("does not reserve a background lease while real work is active", async () => {
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2 });
    const owner = await ctrl.acquire(reqFor("owner"));
    expect(ctrl.tryAcquireBackground(() => undefined)).toBeNull();
    owner();
  });
  it("guest rejects immediately at cap while owner queues then admits on release", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 1,
      ownerQueueMaxMs: 1000,
      retryAfterAtCapSeconds: 2,
    });

    const ownerReq = reqFor("owner");
    const release1 = await ctrl.acquire(ownerReq);
    expect(ctrl.snapshot().inflight).toBe(1);

    // Guest hits a busy box → immediate rejection.
    await expect(ctrl.acquire(reqFor("guest"))).rejects.toBeInstanceOf(AdmissionRejected);

    // Owner queues, then is admitted when the held slot frees.
    let secondAdmitted = false;
    const secondP = ctrl.acquire(reqFor("owner")).then((rel) => {
      secondAdmitted = true;
      return rel;
    });
    // Not yet admitted while slot is held.
    await new Promise((r) => setTimeout(r, 20));
    expect(secondAdmitted).toBe(false);

    release1();
    const release2 = await secondP;
    expect(secondAdmitted).toBe(true);
    release2();
  });

  it("owner queue times out to AdmissionRejected when no slot frees in time", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 1,
      ownerQueueMaxMs: 30,
      retryAfterAtCapSeconds: 2,
    });
    const release = await ctrl.acquire(reqFor("owner"));
    await expect(ctrl.acquire(reqFor("owner"))).rejects.toBeInstanceOf(AdmissionRejected);
    release();
  });

  it("per-key cap rejects through the controller even with a free global slot", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 1000,
      retryAfterAtCapSeconds: 2,
    });
    await expect(
      ctrl.acquire(reqFor("owner", { keyMaxParallel: 1, keyInflight: 1 }))
    ).rejects.toBeInstanceOf(AdmissionRejected);
  });

  it("owner exceeding per-key cap queues (while other keys proceed) and admits on same-key release", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 1000,
      retryAfterAtCapSeconds: 2,
    });
    const rel1 = await ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 2, keyInflight: 0 }));
    const rel2 = await ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 2, keyInflight: 1 }));

    // Guest hitting its own cap still gets an immediate 503 with Retry-After: 1.
    const guestErr = await ctrl.acquire(
      reqFor("guest", { keyId: "guest-1", keyMaxParallel: 1, keyInflight: 1 })
    ).then(
      (rel) => { rel(); return null; },
      (err: unknown) => err,
    );
    expect(guestErr).toBeInstanceOf(AdmissionRejected);
    expect(guestErr).toMatchObject({ reason: "key_parallel_cap", retryAfterSeconds: 1 });

    // Third owner request for alice queues even though 2 global slots are free.
    let alice3Admitted = false;
    const alice3P = ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 2, keyInflight: 2 })).then((rel) => {
      alice3Admitted = true;
      return rel;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(alice3Admitted).toBe(false);
    expect(ctrl.snapshot()).toMatchObject({ inflight: 2, ownerQueued: 1 });

    // Another key is unaffected while alice is queued on her own cap.
    const bobRel = await ctrl.acquire(reqFor("owner", { keyId: "bob", keyMaxParallel: 1, keyInflight: 0 }));
    expect(ctrl.snapshot()).toMatchObject({ inflight: 3, ownerQueued: 1 });
    bobRel();
    expect(alice3Admitted).toBe(false);

    rel1();
    const rel3 = await alice3P;
    expect(alice3Admitted).toBe(true);
    expect(ctrl.snapshot()).toMatchObject({ inflight: 2, ownerQueued: 0 });
    rel2();
    rel3();
    expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
  });

  it("owner queued on per-key cap times out with owner_queue_timeout and Retry-After", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 30,
      retryAfterAtCapSeconds: 2,
    });
    const rel1 = await ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 0 }));
    const err = await ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 1 })).then(
      (rel) => { rel(); return null; },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AdmissionRejected);
    expect(err).toMatchObject({ reason: "owner_queue_timeout", retryAfterSeconds: 2 });
    expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 0 });
    expect(ctrl.occupancy().rejections.byReason.owner_queue_timeout).toBe(1);
    rel1();
  });

  it("owner with zero per-key cap rejects immediately with key_parallel_cap", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const start = Date.now();
    const err = await ctrl.acquire(reqFor("owner", { keyId: "disabled", keyMaxParallel: 0, keyInflight: 0 })).then(
      (rel) => { rel(); return null; },
      (e: unknown) => e,
    );
    expect(Date.now() - start).toBeLessThan(2500);
    expect(err).toBeInstanceOf(AdmissionRejected);
    expect(err).toMatchObject({ reason: "key_parallel_cap", retryAfterSeconds: 5 });
  });

  it("owner with undefined or empty keyId at cap rejects immediately with key_parallel_cap", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    for (const keyId of [undefined, ""] as const) {
      const start = Date.now();
      const err = await ctrl.acquire(reqFor("owner", { keyId, keyMaxParallel: 1, keyInflight: 1 })).then(
        (rel) => { rel(); return null; },
        (e: unknown) => e,
      );
      expect(Date.now() - start).toBeLessThan(2500);
      expect(err).toBeInstanceOf(AdmissionRejected);
      expect(err).toMatchObject({ reason: "key_parallel_cap", retryAfterSeconds: 5 });
    }
    expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
    expect(ctrl.occupancy().rejections.byReason.key_parallel_cap).toBe(2);
  });

  it("live cap raised while A2 waits does not let arriving A3 bypass per-key FIFO", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 1000,
      retryAfterAtCapSeconds: 2,
    });
    let liveCap = 1;
    const resolveKeyMaxParallel = () => liveCap;
    const events: string[] = [];

    const rel1 = await ctrl.acquire(
      reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 0, resolveKeyMaxParallel })
    );
    const a2P = ctrl.acquire(
      reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 1, resolveKeyMaxParallel })
    ).then((rel) => { events.push("A2"); return rel; });

    expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 1 });

    // Raise the live cap while A2 is queued (before kickQueue runs).
    liveCap = 2;
    const a3P = ctrl.acquire(
      reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 1, resolveKeyMaxParallel })
    ).then((rel) => { events.push("A3"); return rel; });

    // The freed per-key capacity goes to the head waiter A2 at once (no idle slot until a
    // release), while A3 stays queued behind it.
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["A2"]);
    expect(ctrl.snapshot()).toMatchObject({ inflight: 2, ownerQueued: 1 });

    // Another key can still take the fast path while alice's remaining waiter stays queued.
    const bobRel = await ctrl.acquire(reqFor("owner", { keyId: "bob", keyMaxParallel: 1, keyInflight: 0 }));
    bobRel();

    rel1();
    const [rel2, rel3] = await Promise.all([a2P, a3P]);
    expect(events).toEqual(["A2", "A3"]);
    rel2();
    rel3();
    expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
  });

  it("live cap lowered while queued enforces the lowered cap on drain (including rejection at 0 and undefined fallback)", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 2,
      ownerQueueMaxMs: 1000,
      retryAfterAtCapSeconds: 2,
    });
    let liveCap: number | undefined = 2;
    const resolveKeyMaxParallel = () => liveCap;
    const events: string[] = [];

    const b1 = await ctrl.acquire(reqFor("owner", { keyId: "blocker", keyMaxParallel: 4, keyInflight: 0 }));
    const b2 = await ctrl.acquire(reqFor("owner", { keyId: "blocker", keyMaxParallel: 4, keyInflight: 1 }));
    const a1P = ctrl.acquire(
      reqFor("owner", { keyId: "alice", keyMaxParallel: 2, keyInflight: 0, resolveKeyMaxParallel })
    ).then((rel) => { events.push("A1"); return rel; });
    const a2P = ctrl.acquire(
      reqFor("owner", { keyId: "alice", keyMaxParallel: 2, keyInflight: 0, resolveKeyMaxParallel })
    ).then((rel) => { events.push("A2"); return rel; });

    // Lower live cap from 2 to 1 while both alice requests are queued.
    liveCap = 1;
    b1();
    b2();
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["A1"]);
    expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 1 });

    // Lower live cap to 0 and drain: A2 must reject immediately as key_parallel_cap.
    const a2ErrP = a2P.then(
      (rel) => { rel(); return null; },
      (e: unknown) => e,
    );
    liveCap = 0;
    const relA1 = await a1P;
    relA1();
    const a2Err = await a2ErrP;
    expect(a2Err).toBeInstanceOf(AdmissionRejected);
    expect(a2Err).toMatchObject({ reason: "key_parallel_cap", retryAfterSeconds: 2 });
    expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });

    // Snapshot fallback: when lookup returns 1 at enqueue and undefined at drain, the enqueue-time
    // live cap (1) is kept instead of falling back to the stale req.keyMaxParallel (2).
    const c1 = await ctrl.acquire(reqFor("owner", { keyId: "blocker", keyMaxParallel: 4, keyInflight: 0 }));
    const c2 = await ctrl.acquire(reqFor("owner", { keyId: "blocker", keyMaxParallel: 4, keyInflight: 1 }));
    let fallbackCap: number | undefined = 1;
    const fallbackEvents: string[] = [];
    const f1P = ctrl.acquire(
      reqFor("owner", { keyId: "carol", keyMaxParallel: 2, keyInflight: 0, resolveKeyMaxParallel: () => fallbackCap })
    ).then((rel) => { fallbackEvents.push("F1"); return rel; });
    const f2P = ctrl.acquire(
      reqFor("owner", { keyId: "carol", keyMaxParallel: 2, keyInflight: 0, resolveKeyMaxParallel: () => fallbackCap })
    ).then((rel) => { fallbackEvents.push("F2"); return rel; });
    fallbackCap = undefined;
    c1();
    c2();
    await new Promise((r) => setTimeout(r, 20));
    expect(fallbackEvents).toEqual(["F1"]);
    const relF1 = await f1P;
    relF1();
    const relF2 = await f2P;
    relF2();
    expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
  });

  it("live cap lookup failure rejects immediately with key_parallel_cap", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const start = Date.now();
    const err = await ctrl.acquire(
      reqFor("owner", {
        keyId: "alice",
        keyMaxParallel: 2,
        keyInflight: 0,
        resolveKeyMaxParallel: () => { throw new Error("lookup failed"); },
      })
    ).then(
      (rel) => { rel(); return null; },
      (e: unknown) => e,
    );
    expect(Date.now() - start).toBeLessThan(2500);
    expect(err).toBeInstanceOf(AdmissionRejected);
    expect(err).toMatchObject({ reason: "key_parallel_cap", retryAfterSeconds: 2 });
    expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
    expect(ctrl.occupancy().rejections.byReason.key_parallel_cap).toBe(1);
  });

  it("removes a disconnected owner waiting on its per-key cap without leaking waiters or slots", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 1000,
      retryAfterAtCapSeconds: 2,
    });
    const rel1 = await ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 0 }));
    const ac = new AbortController();
    const cancelledP = acquireWithSignal(
      ctrl,
      reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 1 }),
      ac.signal,
    ).then(
      (rel) => { rel(); return { kind: "resolved" as const }; },
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    const nextP = ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 1 })).then((rel) => {
      return rel;
    });

    try {
      expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 2 });
      expect(ctrl.occupancy().queued.every((q) => q.keyCapped)).toBe(true);
      ac.abort();

      const cancelled = await within(cancelledP, 100);
      expect(cancelled.settled).toBe(true);
      if (cancelled.settled && cancelled.value.kind === "rejected") {
        expect((cancelled.value.error as Error).name).toBe("AdmissionCancelled");
      }
      expect(ctrl.snapshot()).toMatchObject({ inflight: 1, ownerQueued: 1 });
      expect(ctrl.occupancy().rejections.total).toBe(0);

      rel1();
      const relNext = await within(nextP, 250);
      expect(relNext.settled).toBe(true);
      if (relNext.settled) relNext.value();
      expect(ctrl.snapshot()).toMatchObject({ inflight: 0, ownerQueued: 0 });
    } finally {
      rel1();
    }
  });

  it("INFER-528: a stale caller per-key count cannot exceed max_parallel", async () => {
    const ctrl = new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    // Both callers snapshot keyInflight=0 because the gateway increments its own counter only
    // after the async host-memory check; the controller's own count must still hold the cap.
    const first = await ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 1, keyInflight: 0 }));
    await expect(
      ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 1, keyInflight: 0 }))
    ).rejects.toBeInstanceOf(AdmissionRejected);
    // Another key is unaffected, and the first key regains capacity on release.
    const other = await ctrl.acquire(reqFor("owner", { keyId: "k2", keyMaxParallel: 1, keyInflight: 0 }));
    first();
    const again = await ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 1, keyInflight: 0 }));
    again();
    other();
  });

  it("setActiveModel updates the snapshot (the intentionally-unwired model-swap hook)", () => {
    const ctrl = new AdmissionController({
      maxInflight: 2,
      ownerQueueMaxMs: 1000,
      retryAfterAtCapSeconds: 2,
    });
    // Default: the gateway tracks no active model — setActiveModel() is never called in v1
    // because llama-swap owns model swapping (see ADR-004). The hook stays covered so it
    // does not silently rot if a future topology needs gateway-owned swap.
    expect(ctrl.snapshot().activeModel).toBe(null);
    ctrl.setActiveModel("flagship");
    expect(ctrl.snapshot().activeModel).toBe("flagship");
    ctrl.setActiveModel(null);
    expect(ctrl.snapshot().activeModel).toBe(null);
  });

  // M2 regression: queued owner requests from the same key must NOT be admitted concurrently
  // when the key has maxParallel:1.  Before the fix, drainQueue() resolved all queued waiters
  // in a tight while-loop without re-checking the per-key cap, so two requests from the same
  // key could both get a slot at the same time.
  it("M2: drainQueue re-checks per-key cap — second same-key owner waits until first releases", async () => {
    // maxInflight:2 so there are two global slots available when the blocker releases;
    // both queued requests would be admitted simultaneously without the fix.
    const ctrl = new AdmissionController({
      maxInflight: 2,
      ownerQueueMaxMs: 2000,
      retryAfterAtCapSeconds: 2,
    });

    // Occupy both global slots so all new arrivals must queue.
    const blocker1 = await ctrl.acquire(reqFor("owner", { keyId: "blocker", keyMaxParallel: 10, keyInflight: 0 }));
    const blocker2 = await ctrl.acquire(reqFor("owner", { keyId: "blocker", keyMaxParallel: 10, keyInflight: 1 }));
    expect(ctrl.snapshot().inflight).toBe(2);

    // Two requests from the SAME key "alice" with maxParallel:1 — they queue.
    // keyInflight is 0 for both at enqueue time (the controller must track internally).
    const events: string[] = [];

    const p1 = ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 0 })).then((rel) => {
      events.push("alice-1-admitted");
      return rel;
    });
    const p2 = ctrl.acquire(reqFor("owner", { keyId: "alice", keyMaxParallel: 1, keyInflight: 0 })).then((rel) => {
      events.push("alice-2-admitted");
      return rel;
    });

    // Both are queued — neither admitted yet.
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toHaveLength(0);

    // Release both global slots at once — without the fix both alice requests resolve.
    blocker1();
    blocker2();

    // Give drainQueue a tick to run.
    await new Promise((r) => setTimeout(r, 20));

    // With the fix: only ONE of the two alice requests may be admitted (keyMaxParallel:1).
    expect(events).toHaveLength(1);
    expect(events[0]).toBe("alice-1-admitted"); // FIFO order

    // The second alice is still waiting.  Release the first; now the second can proceed.
    const release1 = await p1;
    release1();

    await new Promise((r) => setTimeout(r, 20));
    expect(events).toHaveLength(2);
    expect(events[1]).toBe("alice-2-admitted");

    const release2 = await p2;
    release2();
  });
});

// Bench / maintenance mode (#108): a heavy job reserves the box — guests are refused outright
// (503 + Retry-After) while owner traffic is never blocked by it.
describe("bench/maintenance mode (#108)", () => {
  describe("admit() pure rule", () => {
    it("exclusive maintenance rejects both owner and guest even when slots are free", () => {
      for (const lane of ["owner", "guest"] as const) {
        const r = admit(
          state({ maintenanceMode: true, maintenanceScope: "exclusive", inflight: 0, maxInflight: 4 }),
          reqFor(lane),
          CFG
        );
        expect(r.decision).toBe("reject");
      }
    });

    it("maintenance + guest → reject 503 with the maintenance retry-after", () => {
      const r = admit(state({ maintenanceMode: true }), reqFor("guest"), {
        ...CFG,
        maintenanceRetryAfterSeconds: 45,
      });
      expect(r.decision).toBe("reject");
      if (r.decision === "reject") {
        expect(r.status).toBe(503);
        expect(r.retryAfterSeconds).toBe(45);
      }
    });

    it("maintenance + guest uses the default retry-after when cfg omits it", () => {
      const r = admit(state({ maintenanceMode: true }), reqFor("guest"), CFG);
      expect(r.decision).toBe("reject");
      if (r.decision === "reject")
        expect(r.retryAfterSeconds).toBe(MAINTENANCE_RETRY_AFTER_DEFAULT);
    });

    it("maintenance + guest is refused even with free slots", () => {
      const r = admit(state({ maintenanceMode: true, inflight: 0, maxInflight: 4 }), reqFor("guest"), CFG);
      expect(r.decision).toBe("reject");
    });

    it("maintenance does NOT block owners — admit on a free slot", () => {
      expect(admit(state({ maintenanceMode: true }), reqFor("owner"), CFG).decision).toBe("admit");
    });

    it("maintenance + owner at cap still queues (never rejected by maintenance)", () => {
      const r = admit(state({ maintenanceMode: true, inflight: 2 }), reqFor("owner"), CFG);
      expect(r.decision).toBe("queue");
    });

    it("maintenance off (undefined) leaves guest admission unchanged", () => {
      expect(admit(state(), reqFor("guest"), CFG).decision).toBe("admit");
    });
  });

  describe("AdmissionController toggle", () => {
    const baseCfg = { maxInflight: 4, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 };

    it("setMaintenanceMode flips the snapshot + isMaintenanceMode", () => {
      const ctrl = new AdmissionController(baseCfg);
      expect(ctrl.isMaintenanceMode()).toBe(false);
      expect(ctrl.snapshot().maintenanceMode).toBe(false);
      expect(ctrl.setMaintenanceMode(true)).toBe(true);
      expect(ctrl.isMaintenanceMode()).toBe(true);
      expect(ctrl.snapshot().maintenanceMode).toBe(true);
      ctrl.setMaintenanceMode(false);
      expect(ctrl.snapshot().maintenanceMode).toBe(false);
    });

    it("starts engaged when constructed with maintenanceMode:true", () => {
      const ctrl = new AdmissionController({ ...baseCfg, maintenanceMode: true });
      expect(ctrl.isMaintenanceMode()).toBe(true);
    });

    it("guest is rejected while on, owner still flows, guest admitted after off", async () => {
      const ctrl = new AdmissionController(baseCfg);
      ctrl.setMaintenanceMode(true);
      await expect(ctrl.acquire(reqFor("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
      const ownerRel = await ctrl.acquire(reqFor("owner")); // owner unaffected
      ownerRel();
      ctrl.setMaintenanceMode(false);
      const guestRel = await ctrl.acquire(reqFor("guest")); // now allowed
      expect(ctrl.snapshot().inflight).toBe(1);
      guestRel();
    });

    it("the maintenance rejection carries the configured retry-after", async () => {
      const ctrl = new AdmissionController({
        ...baseCfg,
        maintenanceRetryAfterSeconds: 42,
        maintenanceMode: true,
      });
      await expect(ctrl.acquire(reqFor("guest"))).rejects.toMatchObject({ retryAfterSeconds: 42 });
    });

    it("keeps guest-only and exclusive maintenance behavior distinct", async () => {
      const ctrl = new AdmissionController(baseCfg);
      ctrl.setMaintenanceMode(true, 60_000, "guest");
      expect(ctrl.snapshot().maintenanceScope).toBe("guest");
      const ownerRelease = await ctrl.acquire(reqFor("owner"));
      ownerRelease();

      ctrl.setMaintenanceMode(true, 60_000, "exclusive");
      expect(ctrl.snapshot().maintenanceScope).toBe("exclusive");
      await expect(ctrl.acquire(reqFor("owner"))).rejects.toBeInstanceOf(AdmissionRejected);
      await expect(ctrl.acquire(reqFor("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
    });

    it("does not admit an already queued owner after exclusive mode engages", async () => {
      const ctrl = new AdmissionController({
        maxInflight: 1,
        ownerQueueMaxMs: 25,
        retryAfterAtCapSeconds: 2,
      });
      const firstRelease = await ctrl.acquire(reqFor("owner"));
      const queued = ctrl.acquire(reqFor("owner"));
      expect(ctrl.snapshot().ownerQueued).toBe(1);
      ctrl.setMaintenanceMode(true, 60_000, "exclusive");
      firstRelease();
      expect(ctrl.snapshot().inflight).toBe(0);
      await expect(queued).rejects.toBeInstanceOf(AdmissionRejected);
    });
  });

  // #105 follow-up: an unattended evaluation job may engage maintenance mode around
  // an ephemeral GPU test window. If that job dies uncleanly (OOM, SIGKILL, crash) before it can
  // call setMaintenanceMode(false), a plain boolean toggle would stay stuck ON forever — silently
  // 503ing every guest with no auto-recovery. A TTL closes that hole: the mode self-expires even
  // if nobody ever calls it off again.
  describe("AdmissionController maintenance-mode TTL auto-expiry", () => {
    const baseCfg = { maxInflight: 4, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 };

    it("is still engaged before the TTL elapses", () => {
      let t = 0;
      const ctrl = new AdmissionController({ ...baseCfg, now: () => t });
      ctrl.setMaintenanceMode(true, 60_000);
      t += 59_999;
      expect(ctrl.isMaintenanceMode()).toBe(true);
      expect(ctrl.snapshot().maintenanceMode).toBe(true);
    });

    it("self-expires the instant the TTL elapses, with no further calls", () => {
      let t = 0;
      const ctrl = new AdmissionController({ ...baseCfg, now: () => t });
      ctrl.setMaintenanceMode(true, 60_000);
      t += 60_001;
      expect(ctrl.isMaintenanceMode()).toBe(false);
      expect(ctrl.snapshot().maintenanceMode).toBe(false);
    });

    it("an expired TTL actually lets a stuck-crashed job's guests back in", async () => {
      let t = 0;
      const ctrl = new AdmissionController({ ...baseCfg, now: () => t });
      ctrl.setMaintenanceMode(true, 60_000); // job "crashes" here, never calls setMaintenanceMode(false)
      await expect(ctrl.acquire(reqFor("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
      t += 60_001;
      const rel = await ctrl.acquire(reqFor("guest")); // self-healed, no manual intervention
      rel();
    });

    it("omitting ttlMs preserves the old unlimited-duration behavior", () => {
      let t = 0;
      const ctrl = new AdmissionController({ ...baseCfg, now: () => t });
      ctrl.setMaintenanceMode(true);
      t += 1_000_000_000;
      expect(ctrl.isMaintenanceMode()).toBe(true);
    });

    it("setMaintenanceMode(false) clears a pending TTL so a later on-without-ttl doesn't inherit it", () => {
      let t = 0;
      const ctrl = new AdmissionController({ ...baseCfg, now: () => t });
      ctrl.setMaintenanceMode(true, 60_000);
      ctrl.setMaintenanceMode(false);
      ctrl.setMaintenanceMode(true); // re-engaged with no ttl this time
      t += 1_000_000;
      expect(ctrl.isMaintenanceMode()).toBe(true);
    });

    it("re-engaging replaces any previous TTL rather than stacking", () => {
      let t = 0;
      const ctrl = new AdmissionController({ ...baseCfg, now: () => t });
      ctrl.setMaintenanceMode(true, 60_000); // expiry at t=60_000
      t += 30_000; // t=30_000 — old expiry (60_000) hasn't passed yet
      ctrl.setMaintenanceMode(true, 60_000); // renewed from t=30_000, new expiry at t=90_000
      t += 59_999; // t=89_999 — old expiry (60_000) is long past, renewed one (90_000) isn't yet
      expect(ctrl.isMaintenanceMode()).toBe(true);
      t += 2; // t=90_001 — past the renewed expiry
      expect(ctrl.isMaintenanceMode()).toBe(false);
    });
  });

  describe("startup exclusive fence", () => {
    const baseCfg = { maxInflight: 4, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 };
    type ControllerConfig = ConstructorParameters<typeof AdmissionController>[0];

    function startupController(deadlineMs: number, now: () => number): AdmissionController {
      return new AdmissionController({
        ...baseCfg,
        now,
        startupExclusiveUntilMs: deadlineMs,
      } as ControllerConfig);
    }

    it("rejects both owner and guest before the absolute deadline", async () => {
      const ctrl = startupController(2_000, () => 1_000);
      await expect(ctrl.acquire(reqFor("owner"))).rejects.toBeInstanceOf(AdmissionRejected);
      await expect(ctrl.acquire(reqFor("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
    });

    it("cannot be cleared by maintenance shutdown", async () => {
      const ctrl = startupController(2_000, () => 1_000);
      ctrl.setMaintenanceMode(true, 60_000, "exclusive");
      ctrl.setMaintenanceMode(false);
      await expect(ctrl.acquire(reqFor("owner"))).rejects.toBeInstanceOf(AdmissionRejected);
      await expect(ctrl.acquire(reqFor("guest"))).rejects.toBeInstanceOf(AdmissionRejected);
    });

    it("survives controller reconstruction, then expires without extending across reconstruction", async () => {
      let now = 1_000;
      const deadline = 2_000;
      const first = startupController(deadline, () => now);
      await expect(first.acquire(reqFor("guest"))).rejects.toBeInstanceOf(AdmissionRejected);

      const reconstructed = startupController(deadline, () => now);
      await expect(reconstructed.acquire(reqFor("owner"))).rejects.toBeInstanceOf(AdmissionRejected);

      now = deadline + 1;
      const guestRelease = await reconstructed.acquire(reqFor("guest"));
      guestRelease();
      const ownerRelease = await reconstructed.acquire(reqFor("owner"));
      ownerRelease();
    });
  });
});

describe("Retry-After while a key keeps being refused (INFER-640)", () => {
  const setup = (maxInflight = 1) => {
    const clock = { ms: 0 };
    const ctrl = new AdmissionController({
      maxInflight, ownerQueueMaxMs: 120_000, retryAfterAtCapSeconds: 2, monotonicNow: () => clock.ms,
    });
    const refuse = async (keyId: string | undefined, over: Partial<AdmissionRequest> = {}): Promise<AdmissionRejected> => {
      const err = await ctrl.acquire(reqFor("guest", { keyId, isolatedKey: keyId, ...over })).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(AdmissionRejected);
      return err as AdmissionRejected;
    };
    return { clock, ctrl, refuse };
  };

  it("grows with the time the key has been turned away, up to 30 s, for a client that waits as told", async () => {
    const { clock, ctrl, refuse } = setup();
    await ctrl.acquire(reqFor("owner", { keyId: "owner" }));
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const { retryAfterSeconds } = await refuse("guest-a");
      waits.push(retryAfterSeconds);
      clock.ms += retryAfterSeconds * 1000;
    }
    expect(waits).toEqual([2, 2, 4, 8, 16, 30, 30, 30]);
    expect((await refuse("guest-b")).retryAfterSeconds).toBe(2);
  });

  it("does not grow for a burst of parallel requests", async () => {
    const { ctrl, refuse } = setup();
    await ctrl.acquire(reqFor("owner", { keyId: "owner" }));
    for (let i = 0; i < 20; i++) expect((await refuse("guest-a")).retryAfterSeconds).toBe(2);
  });

  it("starts over once the key is admitted, and after 90 s without a refusal", async () => {
    const { clock, ctrl, refuse } = setup();
    let release = await ctrl.acquire(reqFor("owner", { keyId: "owner" }));
    await refuse("guest-a");
    clock.ms += 20_000;
    expect((await refuse("guest-a")).retryAfterSeconds).toBe(20);
    release();
    (await ctrl.acquire(reqFor("guest", { keyId: "guest-a", isolatedKey: "guest-a" })))();
    release = await ctrl.acquire(reqFor("owner", { keyId: "owner" }));
    expect((await refuse("guest-a")).retryAfterSeconds).toBe(2);
    clock.ms += 90_001;
    expect((await refuse("guest-a")).retryAfterSeconds).toBe(2);
    release();
  });

  it("starts at 1 s for a guest at its own parallel cap, and never grows for a shared static key", async () => {
    const { clock, ctrl, refuse } = setup(2);
    const capped = { keyMaxParallel: 1, keyInflight: 1 };
    expect(await refuse("guest-a", capped)).toMatchObject({ reason: "key_parallel_cap", retryAfterSeconds: 1 });
    clock.ms += 10_000;
    expect(await refuse("guest-a", capped)).toMatchObject({ reason: "key_parallel_cap", retryAfterSeconds: 10 });
    await ctrl.acquire(reqFor("owner", { keyId: "o1" }));
    await ctrl.acquire(reqFor("owner", { keyId: "o2" }));
    for (let i = 0; i < 2; i++) {
      expect((await refuse("static:user", { isolatedKey: undefined })).retryAfterSeconds).toBe(2);
      clock.ms += 10_000;
    }
  });

  it("says that waiting will not help a key whose parallel limit is 0", async () => {
    const { refuse } = setup();
    expect((await refuse("guest-a", { keyMaxParallel: 0 })).clientMessage).toMatch(/limit is 0.*Retrying will not help/);
  });
});

describe("INFER-792 per-model capacity in admit() and AdmissionController", () => {
  it("admit() enforces modelInflight < min(maxInflight, modelMaxInflight) and fails closed on 0", () => {
    const cfg = { ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2 };
    const guestReq = reqFor("guest", { requestedModel: "muse", keyMaxParallel: 4 });
    const ownerReq = reqFor("owner", { requestedModel: "muse", keyMaxParallel: 4 });

    // Room in both global and model -> admit
    expect(
      admit(
        { maxInflight: 4, inflight: 1, ownerQueued: 0, activeModel: "loom", modelInflight: 0, modelMaxInflight: 1 },
        guestReq,
        cfg,
      ).decision,
    ).toBe("admit");

    // Global free (1/4) but model full (1/1) -> guest rejects at_capacity, owner queues
    const guestRefused = admit(
      { maxInflight: 4, inflight: 1, ownerQueued: 0, activeModel: "muse", modelInflight: 1, modelMaxInflight: 1 },
      guestReq,
      cfg,
    );
    expect(guestRefused).toMatchObject({ decision: "reject", status: 503, reason: "at_capacity" });
    expect(
      admit(
        { maxInflight: 4, inflight: 1, ownerQueued: 0, activeModel: "muse", modelInflight: 1, modelMaxInflight: 1 },
        ownerReq,
        cfg,
      ),
    ).toMatchObject({ decision: "queue", maxWaitMs: 5000 });

    // Clamps modelMaxInflight > maxInflight
    expect(
      admit(
        { maxInflight: 2, inflight: 2, ownerQueued: 0, activeModel: "loom", modelInflight: 2, modelMaxInflight: 4 },
        guestReq,
        cfg,
      ),
    ).toMatchObject({ decision: "reject", reason: "at_capacity" });

    // Fails closed when modelMaxInflight is 0
    expect(
      admit(
        { maxInflight: 4, inflight: 0, ownerQueued: 0, activeModel: null, modelInflight: 0, modelMaxInflight: 0 },
        guestReq,
        cfg,
      ),
    ).toMatchObject({ decision: "reject", reason: "at_capacity" });
  });

  it("enforces per-model caps under global cap 4: unlisted caps at 1 while loom admits 3 more", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4, gufo: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const rMuse1 = await ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "muse" }));
    // 2nd guest on muse gets 503 at_capacity even though 3 global slots are free
    await expect(
      ctrl.acquire(reqFor("guest", { keyId: "g1", keyMaxParallel: 4, requestedModel: "muse" })),
    ).rejects.toMatchObject({ reason: "at_capacity" });
    // 2nd owner on muse queues
    let muse2Admitted = false;
    const muse2Promise = ctrl
      .acquire(reqFor("owner", { keyId: "o2", keyMaxParallel: 4, requestedModel: "muse" }))
      .then((rel) => {
        muse2Admitted = true;
        return rel;
      });
    await Promise.resolve();
    expect(muse2Admitted).toBe(false);
    // Loom still admits 3 concurrent requests filling global cap 4
    const rLoom1 = await ctrl.acquire(reqFor("owner", { keyId: "o3", keyMaxParallel: 4, requestedModel: "loom" }));
    const rLoom2 = await ctrl.acquire(reqFor("owner", { keyId: "o3", keyMaxParallel: 4, requestedModel: "loom" }));
    const rLoom3 = await ctrl.acquire(reqFor("owner", { keyId: "o3", keyMaxParallel: 4, requestedModel: "loom" }));
    expect(ctrl.snapshot().inflight).toBe(4);
    expect(muse2Admitted).toBe(false);

    rMuse1();
    const rMuse2 = await muse2Promise;
    expect(muse2Admitted).toBe(true);
    rMuse2();
    rLoom1();
    rLoom2();
    rLoom3();
  });

  it("avoids head-of-line blocking and prevents starvation when releasing slots", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    // B1 (cap 1) + A1..A3 (cap 4) active -> inflight = 4
    const rB1 = await ctrl.acquire(reqFor("owner", { keyId: "kb1", keyMaxParallel: 4, requestedModel: "muse" }));
    const rA1 = await ctrl.acquire(reqFor("owner", { keyId: "ka1", keyMaxParallel: 4, requestedModel: "loom" }));
    const rA2 = await ctrl.acquire(reqFor("owner", { keyId: "ka2", keyMaxParallel: 4, requestedModel: "loom" }));
    const rA3 = await ctrl.acquire(reqFor("owner", { keyId: "ka3", keyMaxParallel: 4, requestedModel: "loom" }));

    // Queue [B2, A4]
    const order: string[] = [];
    const pB2 = ctrl.acquire(reqFor("owner", { keyId: "kb2", keyMaxParallel: 4, requestedModel: "muse" })).then((r) => {
      order.push("B2");
      return r;
    });
    const pA4 = ctrl.acquire(reqFor("owner", { keyId: "ka4", keyMaxParallel: 4, requestedModel: "loom" })).then((r) => {
      order.push("A4");
      return r;
    });

    // Release A1 -> B2 is model-capped, so A4 is admitted immediately (no HoL blocking)
    rA1();
    const rA4 = await pA4;
    expect(order).toEqual(["A4"]);

    // Queue A5 behind B2, then release B1 -> B2 is admitted immediately ahead of A5 (no starvation)
    const pA5 = ctrl.acquire(reqFor("owner", { keyId: "ka5", keyMaxParallel: 4, requestedModel: "loom" })).then((r) => {
      order.push("A5");
      return r;
    });
    rB1();
    const rB2 = await pB2;
    expect(order).toEqual(["A4", "B2"]);

    rA2();
    const rA5 = await pA5;
    expect(order).toEqual(["A4", "B2", "A5"]);
    rB2();
    rA3();
    rA4();
    rA5();
  });

  it("preserves global-slot FIFO when A1..A4 fill global cap and queue is [B2, A5]", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const rA1 = await ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 4, requestedModel: "loom" }));
    const rA2 = await ctrl.acquire(reqFor("owner", { keyId: "k2", keyMaxParallel: 4, requestedModel: "loom" }));
    const rA3 = await ctrl.acquire(reqFor("owner", { keyId: "k3", keyMaxParallel: 4, requestedModel: "loom" }));
    const rA4 = await ctrl.acquire(reqFor("owner", { keyId: "k4", keyMaxParallel: 4, requestedModel: "loom" }));

    const order: string[] = [];
    const pB2 = ctrl.acquire(reqFor("owner", { keyId: "kb", keyMaxParallel: 4, requestedModel: "muse" })).then((r) => {
      order.push("B2");
      return r;
    });
    const pA5 = ctrl.acquire(reqFor("owner", { keyId: "k5", keyMaxParallel: 4, requestedModel: "loom" })).then((r) => {
      order.push("A5");
      return r;
    });

    rA1();
    const rB2 = await pB2;
    expect(order).toEqual(["B2"]);
    rA2();
    const rA5 = await pA5;
    expect(order).toEqual(["B2", "A5"]);
    rB2();
    rA3();
    rA4();
    rA5();
  });

  it("allows same key queued on full model B to immediately admit free model A when headroom remains", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const rB1 = await ctrl.acquire(reqFor("owner", { keyId: "other", keyMaxParallel: 4, requestedModel: "muse" }));
    // k1 (maxParallel: 2) queues on full model muse
    const pB2 = ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 2, requestedModel: "muse" }));
    // First free-model call leaves 1 key slot of headroom for pB2 -> admits immediately
    const rA1 = await ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 2, requestedModel: "loom" }));
    expect(ctrl.snapshot().inflight).toBe(2);
    // Second free-model call would consume k1's last key slot and starve pB2 -> waits behind pB2
    let a2Admitted = false;
    const pA2 = ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 2, requestedModel: "loom" })).then((r) => {
      a2Admitted = true;
      return r;
    });
    await Promise.resolve();
    expect(a2Admitted).toBe(false);
    // When muse releases while rA1 is still active, pB2 takes its turn immediately
    rB1();
    const rB2 = await pB2;
    expect(a2Admitted).toBe(false);
    rA1();
    const rA2 = await pA2;
    expect(a2Admitted).toBe(true);
    rB2();
    rA2();
  });

  it("does not starve a key's queued waiter on full model B when keyMaxParallel is 1", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const rB1 = await ctrl.acquire(reqFor("owner", { keyId: "other", keyMaxParallel: 4, requestedModel: "muse" }));
    const order: string[] = [];
    const pB2 = ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 1, requestedModel: "muse" })).then((r) => {
      order.push("B2");
      return r;
    });
    // With keyMaxParallel: 1, rA1 must not steal k1's only slot ahead of pB2
    const pA1 = ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 1, requestedModel: "loom" })).then((r) => {
      order.push("A1");
      return r;
    });
    await Promise.resolve();
    expect(order).toEqual([]);
    // Releasing muse immediately admits pB2 (preserving k1's turn on muse)
    rB1();
    const rB2 = await pB2;
    expect(order).toEqual(["B2"]);
    rB2();
    const rA1 = await pA1;
    expect(order).toEqual(["B2", "A1"]);
    rA1();
  });

  it("reserves headroom across multiple distinct blocked models for the same key", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const rMuse = await ctrl.acquire(reqFor("owner", { keyId: "other1", keyMaxParallel: 4, requestedModel: "muse" }));
    const rFoo = await ctrl.acquire(reqFor("owner", { keyId: "other2", keyMaxParallel: 4, requestedModel: "foo" }));

    // k1 (maxParallel: 3) queues pB2 (muse) then pC2 (foo) -> 2 distinct blocked models require 2 reserved slots
    const pB2 = ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 3, requestedModel: "muse" }));
    const pC2 = ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 3, requestedModel: "foo" }));

    // rA1 (loom): 0 + 2 < 3 -> admitted immediately, leaving 2 slots for pB2 and pC2
    const rA1 = await ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 3, requestedModel: "loom" }));
    // rA2 (loom): 1 + 2 >= 3 -> waits behind pB2 and pC2 so neither can be starved
    let a2Admitted = false;
    const pA2 = ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 3, requestedModel: "loom" })).then((r) => {
      a2Admitted = true;
      return r;
    });
    await Promise.resolve();
    expect(a2Admitted).toBe(false);

    // Releasing muse admits pB2, then releasing foo admits pC2 immediately while rA1 is still active
    rMuse();
    const rB2 = await pB2;
    rFoo();
    const rC2 = await pC2;
    expect(a2Admitted).toBe(false);

    rA1();
    const rA2 = await pA2;
    expect(a2Admitted).toBe(true);
    rB2();
    rC2();
    rA2();
  });

  it("caps requestedModel: null under defaultModelMaxInflight and separates displayModel from requestedModel", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { "sdxl-turbo": 2, "image-fast": 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    // requestedModel: null with displayModel: "image-flux" shares the null bucket (cap 1)
    const rNull1 = await ctrl.acquire(
      reqFor("owner", { keyId: "k1", keyMaxParallel: 4, requestedModel: null, displayModel: "image-flux" }),
    );
    await expect(
      ctrl.acquire(reqFor("guest", { keyId: "g1", keyMaxParallel: 4, requestedModel: null })),
    ).rejects.toMatchObject({ reason: "at_capacity" });

    // requestedModel: "sdxl-turbo", displayModel: "image-fast" tracks under "sdxl-turbo" (cap 2), not "image-fast" (cap 4)
    const rSd1 = await ctrl.acquire(
      reqFor("owner", { keyId: "k2", keyMaxParallel: 4, requestedModel: "sdxl-turbo", displayModel: "image-fast" }),
    );
    const rSd2 = await ctrl.acquire(
      reqFor("owner", { keyId: "k2", keyMaxParallel: 4, requestedModel: "sdxl-turbo", displayModel: "image-fast" }),
    );
    await expect(
      ctrl.acquire(
        reqFor("guest", { keyId: "g2", keyMaxParallel: 4, requestedModel: "sdxl-turbo", displayModel: "image-fast" }),
      ),
    ).rejects.toMatchObject({ reason: "at_capacity" });

    rNull1();
    rSd1();
    rSd2();
  });

  it("validates constructor caps fail-closed and isolates against post-construction mutation", async () => {
    expect(
      () => new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2, modelMaxInflight: { loom: 0 } }),
    ).toThrow(RangeError);
    expect(
      () => new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2, modelMaxInflight: { loom: -1 } }),
    ).toThrow(RangeError);
    expect(
      () => new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2, modelMaxInflight: { loom: 1.5 } }),
    ).toThrow(RangeError);
    expect(
      () => new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2, modelMaxInflight: { "": 2 } }),
    ).toThrow(RangeError);
    expect(
      () => new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2, defaultModelMaxInflight: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2, defaultModelMaxInflight: 1.5 }),
    ).toThrow(RangeError);

    const caps: Record<string, number> = { loom: 1 };
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
      modelMaxInflight: caps,
      defaultModelMaxInflight: 1,
    });
    caps["loom"] = 4; // post-construction mutation must have no effect
    const r1 = await ctrl.acquire(reqFor("owner", { keyId: "k1", keyMaxParallel: 4, requestedModel: "loom" }));
    await expect(
      ctrl.acquire(reqFor("guest", { keyId: "g1", keyMaxParallel: 4, requestedModel: "loom" })),
    ).rejects.toMatchObject({ reason: "at_capacity" });
    r1();
  });

  it("combines model_hold with per-model caps (loom admits 4; np:1 admits 1 and queues 2nd)", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      defaultModelMaxInflight: 1,
      modelMaxInflight: { loom: 4 },
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    ctrl.setModelHold({ model: "loom" }, 60_000);
    const l1 = await ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "loom" }));
    const l2 = await ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "loom" }));
    const l3 = await ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "loom" }));
    const l4 = await ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "loom" }));
    expect(ctrl.snapshot().inflight).toBe(4);
    l1();
    l2();
    l3();
    l4();
    ctrl.clearModelHold();

    ctrl.setModelHold({ model: "muse" }, 60_000);
    const m1 = await ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "muse" }));
    let m2Ready = false;
    const pM2 = ctrl.acquire(reqFor("owner", { keyId: "o2", keyMaxParallel: 4, requestedModel: "muse" })).then((r) => {
      m2Ready = true;
      return r;
    });
    await Promise.resolve();
    expect(m2Ready).toBe(false);
    m1();
    const m2 = await pM2;
    expect(m2Ready).toBe(true);
    m2();
    ctrl.clearModelHold();
  });

  it("stays 100% backwards-compatible when modelMaxInflight and defaultModelMaxInflight are omitted", async () => {
    const ctrl = new AdmissionController({
      maxInflight: 4,
      ownerQueueMaxMs: 5000,
      retryAfterAtCapSeconds: 2,
    });
    const rels = await Promise.all([
      ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "muse" })),
      ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: "muse" })),
      ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: null })),
      ctrl.acquire(reqFor("owner", { keyId: "o1", keyMaxParallel: 4, requestedModel: null })),
    ]);
    expect(ctrl.snapshot().inflight).toBe(4);
    rels.forEach((r) => r());
  });
});
