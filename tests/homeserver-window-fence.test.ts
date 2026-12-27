import { describe, expect, it } from "vitest";
import { AdmissionController, type AdmissionRequest } from "../src/homeserver/admission.js";

const owner: AdmissionRequest = { lane: "owner", requestedModel: "a", keyMaxParallel: 9, keyInflight: 0, keyId: "k" };

/** One busy slot with an owner queued behind it; `admitted` turns true once the owner gets in. */
async function queuedOwner(maintenanceSource?: AdmissionController) {
  const c = new AdmissionController({
    maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 1,
    ...(maintenanceSource === undefined ? {} : { maintenanceSource }),
  });
  const releaseFirst = await c.acquire(owner);
  const state = { admitted: false };
  const waiter = c.acquire(owner).then((release) => { state.admitted = true; return release; });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { c, releaseFirst, state, waiter, settle };
}

describe("exclusive window fence and the owner queue (INFER-709)", () => {
  it("holds a queued owner while the fence is up and admits it when the fence is lifted", async () => {
    const { c, releaseFirst, state, waiter, settle } = await queuedOwner();
    c.setWindowFence(30_000);
    releaseFirst();
    await settle();
    expect(state.admitted).toBe(false);

    c.setWindowFence(30_000); // renewing the backstop is not a lift
    await settle();
    expect(state.admitted).toBe(false);

    c.setWindowFence(null);
    await settle();
    expect(state.admitted).toBe(true);
    (await waiter)();
  });

  it("wakes an owner queued on a linked CPU lane when the fence is lifted", async () => {
    const gpu = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 60_000, retryAfterAtCapSeconds: 1 });
    const { releaseFirst, state, waiter, settle } = await queuedOwner(gpu);
    gpu.setWindowFence(30_000);
    releaseFirst();
    await settle();
    expect(state.admitted).toBe(false);

    gpu.setWindowFence(null);
    await settle();
    expect(state.admitted).toBe(true);
    (await waiter)();
  });

  it("keeps the queue held when the operator's exclusive fence is still up", async () => {
    const { c, releaseFirst, state, waiter, settle } = await queuedOwner();
    c.setMaintenanceMode(true, undefined, "exclusive");
    c.setWindowFence(30_000);
    releaseFirst();
    c.setWindowFence(null);
    await settle();
    expect(state.admitted).toBe(false);

    c.setMaintenanceMode(false);
    await settle();
    expect(state.admitted).toBe(true);
    (await waiter)();
  });
});
