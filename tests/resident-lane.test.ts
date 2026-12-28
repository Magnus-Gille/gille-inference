import { afterEach, describe, expect, it, vi } from "vitest";
import { AdmissionController, AdmissionRejected, GUEST_QUEUE_LIMIT, type AdmissionRequest } from "../src/homeserver/admission.js";
import { decideHostMemoryAdmission } from "../src/homeserver/host-memory-admission.js";
import { blocksResidentLane, mayStayLoaded, parseResidentLaneModel, parseResidentSets, residentLaneFor } from "../src/homeserver/resident-lane.js";

const NIMBLE = "nimble";
const cfg = {
  residentLaneModel: NIMBLE, residentSets: [["loom", NIMBLE]], residentLaneQueueMs: 1_000,
  ownerQueueMaxMs: 5_000, busyRetryAfterSeconds: 2, orin: { url: "", model: "orin-chat", eligibleTaskTypes: [], healthTimeoutMs: 1 }, maintenanceRetryAfterSeconds: 60,
};
let nextKey = 0;
const req = (lane: "owner" | "guest", requestedModel: string | null, extra: Partial<AdmissionRequest> = {}): AdmissionRequest =>
  ({ lane, requestedModel, keyMaxParallel: 4, keyInflight: 0, keyId: `k${nextKey++}`, route: "systemone", ...extra });

function setup() {
  const main = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 5_000, retryAfterAtCapSeconds: 2 });
  return { main, lane: residentLaneFor(main, cfg, NIMBLE)! };
}
const refusal = (p: Promise<unknown>): Promise<AdmissionRejected> => p.then(() => { throw new Error("admitted"); }, (e: AdmissionRejected) => e);
/** Whether `p` has settled once pending microtasks ran. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  return done;
}

afterEach(() => { vi.useRealTimers(); });

describe("resident settings (INFER-746)", () => {
  it("parses sets and answers which models may be loaded together", () => {
    const sets = parseResidentSets(" loom + nimble , q30+nimble ");
    expect(sets).toEqual([["loom", "nimble"], ["q30", "nimble"]]);
    expect(mayStayLoaded(sets, "nimble", "q30")).toBe(true);
    expect(mayStayLoaded(sets, "loom", "q30")).toBe(false);
    expect(mayStayLoaded([], "loom", "loom")).toBe(true);
    expect(parseResidentSets(undefined)).toEqual([]);
  });

  it.each(["loom", "loom+", "loom+loom", "loom+a b", "+"])("refuses the set %s", (raw) => {
    expect(() => parseResidentSets(raw)).toThrow(/HOMESERVER_RESIDENT_SETS/);
  });

  it("wants the lane's model to be a GPU decision model in a set", () => {
    expect(parseResidentLaneModel(undefined, [], [])).toBeNull();
    expect(parseResidentLaneModel(NIMBLE, [NIMBLE], cfg.residentSets)).toBe(NIMBLE);
    expect(() => parseResidentLaneModel(NIMBLE, ["clef"], cfg.residentSets)).toThrow(/SYSTEMONE_MODELS/);
    expect(() => parseResidentLaneModel(NIMBLE, [NIMBLE], [])).toThrow(/RESIDENT_SETS/);
  });

  it("is off by default and applies to one model only", () => {
    const { main } = setup();
    expect(residentLaneFor(main, { ...cfg, residentLaneModel: null }, NIMBLE)).toBeNull();
    expect(residentLaneFor(main, cfg, "loom")).toBeNull();
    expect(residentLaneFor(main, cfg, NIMBLE)).toBe(residentLaneFor(main, cfg, NIMBLE));
  });

  it("ignores work on other backends and work that names no model", () => {
    expect(blocksResidentLane({ model: "big", route: "chat" }, NIMBLE, cfg.residentSets)).toBe(true);
    expect(blocksResidentLane({ model: "loom", route: "chat" }, NIMBLE, cfg.residentSets)).toBe(false);
    expect(blocksResidentLane({ model: null, route: "delegate" }, NIMBLE, cfg.residentSets)).toBe(false);
    expect(blocksResidentLane({ model: "embed", route: "embedding" }, NIMBLE, cfg.residentSets)).toBe(false);
  });
});

describe("resident lane admission (INFER-746)", () => {
  it("serves a guest while both shared slots are taken by a model that stays loaded beside it", async () => {
    const { main, lane } = setup();
    const chats = [await main.acquire(req("owner", "loom")), await main.acquire(req("owner", "loom"))];
    expect((await refusal(main.acquire(req("guest", NIMBLE)))).reason).toBe("at_capacity");
    const release = await lane.acquire(req("guest", NIMBLE));
    expect(main.modelInFlight(NIMBLE)).toBe(1);
    release();
    chats.forEach((r) => r());
  });

  it("lets a guest wait for the slot and then says at_capacity", async () => {
    vi.useFakeTimers();
    const { lane } = setup();
    const first = await lane.acquire(req("guest", NIMBLE));
    const second = lane.acquire(req("guest", NIMBLE));
    expect(await settled(second)).toBe(false);
    first();
    const release = await second;
    const late = refusal(lane.acquire(req("guest", NIMBLE)));
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await late).reason).toBe("at_capacity");
    release();
  });

  it("bounds the waiting guests and puts owners ahead of them", async () => {
    const { lane } = setup();
    const running = await lane.acquire(req("guest", NIMBLE));
    const guests = Array.from({ length: GUEST_QUEUE_LIMIT }, () => lane.acquire(req("guest", NIMBLE)));
    expect((await refusal(lane.acquire(req("guest", NIMBLE)))).reason).toBe("at_capacity");
    const owner = lane.acquire(req("owner", NIMBLE));
    running();
    const releaseOwner = await owner;
    expect(await settled(guests[0]!)).toBe(false);
    releaseOwner();
    for (const g of guests) (await g)();
  });

  it("waits while a shared slot runs a model that it would evict", async () => {
    const { main, lane } = setup();
    const big = await main.acquire(req("owner", "big"));
    const waiting = lane.acquire(req("guest", NIMBLE));
    expect(await settled(waiting)).toBe(false);
    expect(lane.callerOccupancy("x", NIMBLE, "guest").slot_free).toBe(false);
    big();
    (await waiting)();
  });

  it("obeys a model hold, for new and waiting requests, and counts towards its readiness", async () => {
    const { main, lane } = setup();
    const running = await lane.acquire(req("guest", NIMBLE));
    const waiting = [refusal(lane.acquire(req("guest", NIMBLE))), refusal(lane.acquire(req("owner", NIMBLE)))];
    expect(main.setModelHold({ model: "loom" }, 60_000)).toMatchObject({ ready: false, otherInflight: 1 });
    expect((await Promise.all(waiting)).map((e) => e.reason)).toEqual(["model_hold", "model_hold"]);
    expect((await refusal(lane.acquire(req("guest", NIMBLE)))).reason).toBe("model_hold");
    running();
    expect(main.modelHoldStatus()).toMatchObject({ ready: true, otherInflight: 0 });
    main.clearModelHold();
    (await lane.acquire(req("guest", NIMBLE)))();
  });

  it("refuses waiting guests, not owners, when the hold is for its own model", async () => {
    const { main, lane } = setup();
    const running = await lane.acquire(req("owner", NIMBLE));
    const guest = refusal(lane.acquire(req("guest", NIMBLE)));
    const owner = lane.acquire(req("owner", NIMBLE));
    main.setModelHold({ model: NIMBLE }, 60_000);
    expect((await guest).reason).toBe("model_hold");
    running();
    (await owner)();
  });

  it("keeps waiting guests back during guest maintenance and serves them after it", async () => {
    const { main, lane } = setup();
    const running = await lane.acquire(req("guest", NIMBLE));
    const guest = lane.acquire(req("guest", NIMBLE));
    main.setMaintenanceMode(true, 60_000, "guest");
    running();
    expect(await settled(guest)).toBe(false);
    (await lane.acquire(req("owner", NIMBLE)))();
    main.setMaintenanceMode(false);
    (await guest)();
  });

  it("keeps background measurement off the GPU, and interrupts it", async () => {
    const { main, lane } = setup();
    const running = await lane.acquire(req("guest", NIMBLE));
    expect(main.tryAcquireBackground(() => {})).toBeNull();
    running();
    let release!: () => void;
    const abort = vi.fn(() => release());
    release = main.tryAcquireBackground(abort)!;
    (await lane.acquire(req("guest", NIMBLE)))();
    expect(abort).toHaveBeenCalledOnce();
  });

  it("holds a key's parallel cap across the lane and the shared slots", async () => {
    const { main, lane } = setup();
    const key = { keyId: "one", keyMaxParallel: 1 };
    const chat = await main.acquire(req("guest", "loom", key));
    const waiting = lane.acquire(req("guest", NIMBLE, key));
    expect(await settled(waiting)).toBe(false);
    chat();
    (await waiting)();
  });

  it("does not let one key fill the guests' queue", async () => {
    const { main, lane } = setup();
    const key = { keyId: "greedy", keyMaxParallel: 1 };
    const chat = await main.acquire(req("guest", "loom", key));
    const own = lane.acquire(req("guest", NIMBLE, key));
    expect((await refusal(lane.acquire(req("guest", NIMBLE, key)))).reason).toBe("key_parallel_cap");
    (await lane.acquire(req("guest", NIMBLE)))();
    chat();
    (await own)();
  });

  it("tells a guest held back by its own cap so", async () => {
    vi.useFakeTimers();
    const { main, lane } = setup();
    const key = { keyId: "one", keyMaxParallel: 1 };
    const chat = await main.acquire(req("guest", "loom", key));
    const late = refusal(lane.acquire(req("guest", NIMBLE, key)));
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await late).reason).toBe("key_parallel_cap");
    chat();
  });

  it("wakes waiting guests when guest maintenance expires by itself", async () => {
    vi.useFakeTimers();
    const { main, lane } = setup();
    const running = await lane.acquire(req("guest", NIMBLE));
    const guest = lane.acquire(req("guest", NIMBLE));
    main.setMaintenanceMode(true, 200, "guest");
    running();
    expect(await settled(guest)).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    (await guest)();
  });

  it("counts lane work as GPU work and ignores chat on the Orin node", async () => {
    const { main, lane } = setup();
    const orin = await main.acquire(req("owner", "orin-chat", { route: "chat" }));
    const release = await lane.acquire(req("guest", NIMBLE));
    expect(main.gpuSnapshot()).toMatchObject({ inflight: 2, maxInflight: 3 });
    expect(main.snapshot().inflight).toBe(1);
    release(); orin();
  });

  it("drops a guest that leaves while waiting", async () => {
    const { lane } = setup();
    const running = await lane.acquire(req("guest", NIMBLE));
    const gone = new AbortController();
    const waiting = lane.acquire(req("guest", NIMBLE), gone.signal).then(() => "admitted", () => "cancelled");
    gone.abort();
    expect(await waiting).toBe("cancelled");
    running();
    expect(lane.drainSnapshot()).toEqual({ inflight: 0, ownerQueued: 0 });
  });
});

describe("memory for models that stay loaded (INFER-746)", () => {
  const GIB = 1024 ** 3;
  const decide = (residentSets: string[][], requestedModel = NIMBLE) => decideHostMemoryAdmission({
    requestedModel,
    running: [{ model: "loom", state: "ready" }],
    memory: { memTotalBytes: 128 * GIB, memAvailableBytes: 25 * GIB, cmaFreeBytes: null, gttUsedBytes: null, gttTotalBytes: null },
    config: {
      modelBudgetBytes: new Map([[NIMBLE, 13 * GIB], ["big", 60 * GIB]]), modelReclaimBytes: new Map([["loom", 60 * GIB]]),
      reserveBytes: 20 * GIB, residentSets,
    },
  });

  it("gives no eviction credit for a model that is not evicted", () => {
    expect(decide([])).toMatchObject({ outcome: "allow", evictionCreditBytes: 60 * GIB });
    expect(decide([["loom", NIMBLE]])).toMatchObject({ outcome: "refuse", evictionCreditBytes: 0 });
    expect(decide([["loom", NIMBLE]], "big")).toMatchObject({ outcome: "allow", evictionCreditBytes: 60 * GIB });
  });
});
