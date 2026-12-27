import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { resetConfig } from "../src/homeserver/config.js";
import { AdmissionController } from "../src/homeserver/admission.js";
import { getRunningSnapshotWithActivity } from "../src/homeserver/llamaswap-admin.js";

let servers: Server[] = [];

async function listen(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
): Promise<{ port: number; url: string }> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const addr = s.address();
  if (addr === null || typeof addr === "string") throw new Error("expected tcp address");
  return { port: addr.port, url: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  delete process.env["LLAMASWAP_BASE_URL"];
  resetConfig();
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("INFER-376 direct loopback /slots backend activity probe", () => {
  it("reports idle and active counts from /slots without leaking ports, cmd, or params", async () => {
    let slotCalls = 0;
    const idleSlot = await listen((req, res) => {
      slotCalls++;
      expect(req.url).toBe("/slots");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false, params: { secret_param: "never-leak" } }]));
    });
    const busySlot = await listen((_req, res) => {
      slotCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([
        { id: 0, is_processing: true },
        { id: 1, is_processing: false },
        { id: 2, is_processing: true },
      ]));
    });
    const loadingSlot = await listen((_req, res) => {
      slotCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    });
    const swap = await listen((req, res) => {
      expect(req.url).toBe("/running"); // never hits /upstream/<model>/...
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        running: [
          { model: "idle-model", state: "ready", ttl: 600, proxy: idleSlot.url, cmd: "llama-server --secret-flag xyz" },
          { model: "busy-model", state: "ready", ttl: 600, cmd: `llama-server --port ${busySlot.port}` },
          { model: "loading-model", state: "loading", ttl: 600, proxy: loadingSlot.url },
        ],
      }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swap.url;
    resetConfig();

    const snap = await getRunningSnapshotWithActivity();
    expect(slotCalls).toBe(2); // loading entry was NOT probed
    expect(snap.backendActivity.status).toBe("probed");
    expect(snap.backendActivity.coverage).toBe("all_backend_traffic");
    expect(snap.backendActivity.observedAt).not.toBeNull();
    expect(snap.activitySamplesByModel["idle-model"]?.[0]).toMatchObject({
      coverage: "all_backend_traffic",
      activeCount: 0,
    });
    expect(snap.activitySamplesByModel["busy-model"]?.[0]).toMatchObject({
      coverage: "all_backend_traffic",
      activeCount: 2,
    });
    expect(snap.activitySamplesByModel["loading-model"]).toBeUndefined();
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("secret_param");
    expect(serialized).not.toContain("secret-flag");
    expect(serialized).not.toContain(String(idleSlot.port));
    expect(serialized).not.toContain(String(busySlot.port));
    expect(serialized).not.toContain("proxy");

    // Asked about one model, it reads that model's slots only and still lists every entry.
    const one = await getRunningSnapshotWithActivity(undefined, { onlyModel: "busy-model" });
    expect(slotCalls).toBe(3);
    expect(one.running).toHaveLength(3);
    expect(Object.keys(one.activitySamplesByModel)).toEqual(["busy-model"]);
    expect(one.backendActivity.status).toBe("probed");
  });

  it("fails closed on 501 --no-slots, empty arrays, invalid JSON, non-boolean is_processing, redirects (verified unfollowed), and oversized bodies", async () => {
    let redirectTargetHits = 0;
    const redirectTarget = await listen((_req, res) => {
      redirectTargetHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    });
    const cases: Array<(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void> = [
      (_req, res) => { res.writeHead(501); res.end("not implemented"); },
      (_req, res) => { res.writeHead(200); res.end("[]"); },
      (_req, res) => { res.writeHead(200); res.end("not json"); },
      (_req, res) => { res.writeHead(200); res.end(JSON.stringify([{ id: 0, is_processing: "false" }])); },
      (_req, res) => { res.writeHead(302, { location: `${redirectTarget.url}/slots` }); res.end(); },
      (_req, res) => { res.writeHead(200); res.end("x".repeat(600 * 1024)); },
    ];
    for (const handler of cases) {
      const slot = await listen(handler);
      const swap = await listen((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          running: [{ model: "m", state: "ready", ttl: 60, proxy: slot.url }],
        }));
      });
      process.env["LLAMASWAP_BASE_URL"] = swap.url;
      resetConfig();
      const snap = await getRunningSnapshotWithActivity();
      expect(snap.backendActivity).toEqual({ status: "unavailable", coverage: null, observedAt: null });
      expect(snap.activitySamplesByModel["m"]).toBeUndefined();
    }
    expect(redirectTargetHits).toBe(0);
  });

  it("aborts stalled /slots headers and stalled /slots bodies within the 1 s bound", async () => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const stallHeaders = await listen((_req, res) => {
      const t = setTimeout(() => { res.writeHead(200); res.end("[]"); }, 5_000);
      t.unref?.();
      timers.push(t);
    });
    const stallBody = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('[{"id":0,');
      const t = setTimeout(() => { res.end('"is_processing":false}]'); }, 5_000);
      t.unref?.();
      timers.push(t);
    });
    const swap = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        running: [
          { model: "stall-hdr", state: "ready", ttl: 60, proxy: stallHeaders.url },
          { model: "stall-body", state: "ready", ttl: 60, proxy: stallBody.url },
        ],
      }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swap.url;
    resetConfig();
    const start = Date.now();
    const snap = await getRunningSnapshotWithActivity();
    expect(Date.now() - start).toBeLessThan(3_000);
    expect(snap.backendActivity).toEqual({ status: "unavailable", coverage: null, observedAt: null });
    expect(snap.activitySamplesByModel["stall-hdr"]).toBeUndefined();
    expect(snap.activitySamplesByModel["stall-body"]).toBeUndefined();
    for (const t of timers) clearTimeout(t);
  });

  it("fails closed when /running origin or final URL after redirect is non-loopback", async () => {
    let slotCalls = 0;
    const slot = await listen((_req, res) => {
      slotCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    });
    // Case 1: configured non-loopback origin (mocked fetch so no external network call occurs).
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      running: [{ model: "m", state: "ready", ttl: 60, proxy: slot.url }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    process.env["LLAMASWAP_BASE_URL"] = "http://remote.example:8091";
    resetConfig();
    const nonLoopback = await getRunningSnapshotWithActivity();
    expect(nonLoopback.backendActivity).toEqual({ status: "unavailable", coverage: null, observedAt: null });
    expect(slotCalls).toBe(0);

    // Case 2: loopback origin whose response reports a non-loopback final URL.
    vi.stubGlobal("fetch", async () => {
      const resp = new Response(JSON.stringify({
        running: [{ model: "m", state: "ready", ttl: 60, proxy: slot.url }],
      }), { status: 200, headers: { "content-type": "application/json" } });
      Object.defineProperty(resp, "url", { value: "http://remote.example:8091/running" });
      return resp;
    });
    process.env["LLAMASWAP_BASE_URL"] = "http://127.0.0.1:8091";
    resetConfig();
    const redirected = await getRunningSnapshotWithActivity();
    expect(redirected.backendActivity).toEqual({ status: "unavailable", coverage: null, observedAt: null });
    expect(slotCalls).toBe(0);
    vi.unstubAllGlobals();
  });

  it("handles two ready rows for the same model and prototype-named models safely", async () => {
    const idleA = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    });
    const busyB = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: true }]));
    });
    const badC = await listen((_req, res) => {
      res.writeHead(501);
      res.end("no slots");
    });

    // Both clean -> summed activeCount; plus prototype name "constructor" works cleanly.
    const ctorSlot = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    });
    const swapClean = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        running: [
          { model: "dup", state: "ready", ttl: 60, proxy: idleA.url },
          { model: "dup", state: "ready", ttl: 60, proxy: busyB.url },
          { model: "constructor", state: "ready", ttl: 60, proxy: ctorSlot.url },
        ],
      }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swapClean.url;
    resetConfig();
    const clean = await getRunningSnapshotWithActivity();
    expect(clean.backendActivity.status).toBe("probed");
    expect(clean.activitySamplesByModel["dup"]?.[0]?.activeCount).toBe(1);
    expect(clean.activitySamplesByModel["constructor"]?.[0]?.activeCount).toBe(0);

    // One failing + sibling active -> positive evidence still reported.
    const swapPartialActive = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        running: [
          { model: "dup", state: "ready", ttl: 60, proxy: busyB.url },
          { model: "dup", state: "ready", ttl: 60, proxy: badC.url },
        ],
      }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swapPartialActive.url;
    resetConfig();
    const partialActive = await getRunningSnapshotWithActivity();
    expect(partialActive.backendActivity.status).toBe("partial");
    expect(partialActive.activitySamplesByModel["dup"]?.[0]?.activeCount).toBe(1);

    // One failing + sibling idle -> fails closed (no idle claim).
    const swapPartialIdle = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        running: [
          { model: "dup", state: "ready", ttl: 60, proxy: idleA.url },
          { model: "dup", state: "ready", ttl: 60, proxy: badC.url },
        ],
      }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swapPartialIdle.url;
    resetConfig();
    const partialIdle = await getRunningSnapshotWithActivity();
    expect(partialIdle.backendActivity.status).toBe("partial");
    expect(partialIdle.activitySamplesByModel["dup"]).toBeUndefined();
  });

  it("reports partial when one ready model probes cleanly and another fails", async () => {
    const okSlot = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    });
    const badSlot = await listen((_req, res) => {
      res.writeHead(501);
      res.end("no slots");
    });
    const swap = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        running: [
          { model: "ok-model", state: "ready", ttl: 60, proxy: okSlot.url },
          { model: "bad-model", state: "ready", ttl: 60, proxy: badSlot.url },
        ],
      }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swap.url;
    resetConfig();
    const snap = await getRunningSnapshotWithActivity();
    expect(snap.backendActivity.status).toBe("partial");
    expect(snap.backendActivity.coverage).toBe("all_backend_traffic");
    expect(snap.activitySamplesByModel["ok-model"]?.[0]?.activeCount).toBe(0);
    expect(snap.activitySamplesByModel["bad-model"]).toBeUndefined();
  });

  it("refuses ambiguous duplicate ports across running entries and returns not_probed when nothing is ready", async () => {
    let slotCalls = 0;
    const sharedSlot = await listen((_req, res) => {
      slotCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    });
    const swap = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        running: [
          { model: "a", state: "ready", ttl: 60, proxy: sharedSlot.url },
          { model: "b", state: "ready", ttl: 60, proxy: sharedSlot.url },
        ],
      }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swap.url;
    resetConfig();
    const snap = await getRunningSnapshotWithActivity();
    expect(slotCalls).toBe(0);
    expect(snap.backendActivity.status).toBe("unavailable");

    const swapEmpty = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: [{ model: "a", state: "unloading", ttl: 60, proxy: sharedSlot.url }] }));
    });
    process.env["LLAMASWAP_BASE_URL"] = swapEmpty.url;
    resetConfig();
    const snapEmpty = await getRunningSnapshotWithActivity();
    expect(slotCalls).toBe(0);
    expect(snapEmpty.backendActivity).toEqual({ status: "not_probed", coverage: null, observedAt: null });
  });

  it("tracks per-model in-flight count accurately in AdmissionController.modelInFlight", async () => {
    const ctrl = new AdmissionController({ maxInflight: 4, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 1 });
    expect(ctrl.modelInFlight("qwen-main")).toBe(0);
    const releaseA = await ctrl.acquire({ lane: "owner", requestedModel: "qwen-main", keyId: "k1", keyMaxParallel: 4 });
    const releaseB = await ctrl.acquire({ lane: "owner", requestedModel: "other-model", keyId: "k2", keyMaxParallel: 4 });
    expect(ctrl.modelInFlight("qwen-main")).toBe(1);
    expect(ctrl.modelInFlight("other-model")).toBe(1);
    expect(ctrl.modelInFlight("cold-model")).toBe(0);
    releaseA();
    expect(ctrl.modelInFlight("qwen-main")).toBe(0);
    releaseB();
    expect(ctrl.modelInFlight("other-model")).toBe(0);
  });
});
