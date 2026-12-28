import { describe, expect, it } from "vitest";
import { AdmissionController, AdmissionRejected, MODEL_HOLD_MAX_MS, ModelHoldConflictError, type AdmissionRequest } from "../src/homeserver/admission.js";

const req = (requestedModel: string | null, extra: Partial<AdmissionRequest> = {}): AdmissionRequest =>
  ({ lane: "owner", requestedModel, keyMaxParallel: 9, keyInflight: 0, keyId: "k", ...extra });

function setup(maxInflight = 2) {
  const clock = { wall: 1_000_000, mono: 0 };
  const c = new AdmissionController({ maxInflight, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 1, now: () => clock.wall, monotonicNow: () => clock.mono });
  return { c, clock };
}
const refusal = (p: Promise<unknown>): Promise<AdmissionRejected> => p.then(() => { throw new Error("admitted"); }, (e: AdmissionRejected) => e);

describe("model hold (INFER-700)", () => {
  it("admits only owners asking for the held model", async () => {
    const { c } = setup();
    c.setModelHold({ model: "a" }, 60_000);
    for (const r of [req("b"), req(null), req("a", { lane: "guest" }), req("b", { lane: "guest" })]) {
      expect(await refusal(c.acquire(r))).toMatchObject({ reason: "model_hold", retryAfterSeconds: 60 });
    }
    (await c.acquire(req("a")))();
    expect(c.occupancy().rejections.byReason.model_hold).toBe(4);
  });

  it("is not ready until earlier work for other models, unnamed work and unloads have finished", async () => {
    const { c } = setup(4);
    const releases = [await c.acquire(req("b")), await c.acquire(req(null)), await c.acquire(req("a"))];
    const unloaded = c.beginUnload()!;
    expect(c.setModelHold({ model: "a" }, 60_000)).toMatchObject({ ready: false, otherInflight: 3 });
    expect(c.beginUnload()).toBeNull();
    releases[0]!(); releases[1]!(); unloaded(); unloaded();
    expect(c.modelHoldStatus()).toMatchObject({ ready: true, otherInflight: 0 });
    releases[2]!();
  });

  it("refuses queued owners for other models at once, at full capacity, and keeps the others", async () => {
    const { c } = setup(1);
    const release = await c.acquire(req("b"));
    const other = refusal(c.acquire(req("b")));
    const held = c.acquire(req("a"));
    c.setModelHold({ model: "a" }, 60_000);
    expect((await other).reason).toBe("model_hold");
    release();
    (await held)();
  });

  it("settles every refused waiter when the hold ends during the sweep", async () => {
    let mono = 0;
    let step = 0;
    const c = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 1, monotonicNow: () => (mono += step) });
    const release = await c.acquire(req("b"));
    const waiting = [refusal(c.acquire(req("b"))), refusal(c.acquire(req(null))), refusal(c.acquire(req("c")))];
    step = 1; // every clock read moves time on, so a 2 ms hold ends mid-sweep
    c.setModelHold({ model: "a" }, 2);
    expect((await Promise.all(waiting)).map((e) => e.reason)).toEqual(["model_hold", "model_hold", "model_hold"]);
    release();
  });

  it("answers with a status when the hold ends inside the call that sets it", async () => {
    let mono = 0;
    const c = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 1, monotonicNow: () => (mono += 10) });
    const release = await c.acquire(req("b"));
    const waiting = refusal(c.acquire(req("b")));
    expect(c.setModelHold({ model: "a" }, 1)).toMatchObject({ model: "a", ready: false });
    expect((await waiting).clientMessage).toMatch(/until \d{4}-/);
    expect(c.modelHoldStatus()).toBeNull();
    expect(c.modelHoldRefusal()).toBeNull();
    release();
  });

  it("is what a guest is told when guest maintenance is on too", async () => {
    const { c } = setup();
    c.setMaintenanceMode(true);
    c.setModelHold({ model: "a" }, 60_000);
    expect((await refusal(c.acquire(req("b", { lane: "guest" })))).reason).toBe("model_hold");
    c.setWindowFence(1_000);
    expect((await refusal(c.acquire(req("a")))).reason).toBe("maintenance");
  });

  it("aborts background work and starts none", async () => {
    const { c } = setup();
    let aborted = 0;
    const release = c.tryAcquireBackground(() => { aborted++; })!;
    c.setModelHold({ model: "a" }, 60_000);
    expect(aborted).toBe(1);
    expect(c.modelHoldStatus()!.ready).toBe(false);
    release();
    expect(c.modelHoldStatus()!.ready).toBe(true);
    expect(c.tryAcquireBackground(() => {})).toBeNull();
  });

  it("ends at its deadline without any call, whatever the wall clock does", async () => {
    const { c, clock } = setup();
    const id = c.setModelHold({ model: "a" }, 60_000).id;
    clock.wall -= 10_000_000; clock.mono = 59_000;
    expect(await refusal(c.acquire(req("b")))).toMatchObject({ retryAfterSeconds: 1 });
    clock.mono = 60_000;
    (await c.acquire(req("b", { lane: "guest" })))();
    expect(c.modelHoldStatus()).toBeNull();
    expect(c.setModelHold({ model: "a" }, 1_000).id).not.toBe(id);
  });

  it("caps Retry-After, requires a bounded deadline and refuses to replace another model's hold", () => {
    const { c } = setup();
    for (const ttl of [0, -1, Number.NaN, Infinity, MODEL_HOLD_MAX_MS + 1]) expect(() => c.setModelHold({ model: "a" }, ttl)).toThrow(RangeError);
    const { id } = c.setModelHold({ model: "a" }, MODEL_HOLD_MAX_MS);
    expect(c.modelHoldRefusal()!.retryAfterSeconds).toBe(900);
    expect(() => c.setModelHold({ model: "b" }, 1_000)).toThrow(ModelHoldConflictError);
    expect(c.setModelHold({ model: "a" }, 1_000).id).toBe(id);
  });

  it("stands apart from the maintenance fences and leaves the CPU lane open", async () => {
    const { c } = setup();
    const lane = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 1, retryAfterAtCapSeconds: 1, maintenanceSource: c });
    c.setModelHold({ model: "a" }, 60_000);
    c.setMaintenanceMode(true); c.setMaintenanceMode(false);
    c.setWindowFence(1_000); c.setWindowFence(null);
    expect(c.modelHoldActive()).toBe(true);
    (await lane.acquire(req("cpu", { lane: "guest" })))();
    c.setMaintenanceMode(true);
    c.clearModelHold();
    expect(c.maintenanceScopeNow()).toBe("guest");
  });

  it("shows callers only whether they can be served", () => {
    const { c } = setup();
    c.setModelHold({ model: "a" }, 60_000);
    expect(c.callerOccupancy("k", "a", "owner")).toMatchObject({ slot_free: true, maintenance: "model_hold" });
    expect(c.callerOccupancy("k", "b", "owner").slot_free).toBe(false);
    c.setMaintenanceMode(true);
    expect(c.callerOccupancy("k", "b", "owner")).toMatchObject({ slot_free: false, maintenance: "model_hold" });
    expect(c.callerOccupancy("k", "a", "guest")).toMatchObject({ slot_free: false, maintenance: "active" });
  });

  it("serves one key with any model and nobody else (INFER-751)", async () => {
    const { c } = setup(1);
    const release = await c.acquire(req("a"));
    const other = refusal(c.acquire(req("a", { keyId: "other" })));
    const own = c.acquire(req("b"));
    expect(c.setModelHold({ key: "k" }, 60_000)).toMatchObject({ model: null, key: "k", ready: true, otherInflight: 0 });
    expect((await other).reason).toBe("model_hold");
    release();
    (await own)();
    for (const r of [req("b", { keyId: "other" }), req("b", { keyId: undefined }), req("b", { lane: "guest" })]) {
      expect((await refusal(c.acquire(r))).reason).toBe("model_hold");
    }
    expect(c.callerOccupancy("k", "b", "owner").slot_free).toBe(true);
    expect(c.callerOccupancy("other", "b", "owner").slot_free).toBe(false);
  });

  it("is not ready for a key until other keys' work has finished, and is not replaced by a model hold", async () => {
    const { c } = setup(2);
    const release = await c.acquire(req("a", { keyId: "other" }));
    const { id } = c.setModelHold({ key: "k" }, 60_000);
    expect(c.modelHoldStatus()!.ready).toBe(false);
    release();
    expect(c.modelHoldStatus()!.ready).toBe(true);
    for (const serves of [{ model: "k" }, { key: "other" }]) expect(() => c.setModelHold(serves, 1_000)).toThrow(ModelHoldConflictError);
    expect(c.setModelHold({ key: "k" }, 1_000).id).toBe(id);
  });
});
