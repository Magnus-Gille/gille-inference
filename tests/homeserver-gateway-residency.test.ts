import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb, getDb } from "../src/db.js";
import { appendModelLifecycleEvent } from "../src/homeserver/model-lifecycle.js";
import type { HostMemoryReadResult } from "../src/homeserver/host-memory-admission.js";

let upstream: Server;
let upstreamPort = 0;
let runningStatus = 200;
let runningModels: unknown[] = [];
let slotsResponse: Array<{ id: number; is_processing: boolean }> = [{ id: 0, is_processing: false }];
let chatEntered: (() => void) | null = null;
let chatGate: Promise<void> | null = null;
let upstreamRequests: string[] = [];
/** 1-based /running call that sends headers and then stalls its body (INFER-355 round 2). */
let stallRunningCall: number | null = null;
let runningCalls = 0;
const servingCardsRead: string[] = [];
let servingGttOverride: number | null | undefined;
/** When set, the serving-GPU read never settles until released (a stalled sysfs read). */
let servingGttHang: Promise<null> | null = null;
/** Delay before the first /running answer, to exhaust the attribution budget. */
let slowFirstRunningMs = 0;
/** Status for the stalled call; a non-2xx status returns to the caller before its body is read. */
let stallRunningStatus = 200;
let stalledConnectionClosed = false;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let adminKey = "";
let monitorKey = "residency-monitor-static";
let guestKey = "";
let agentKey = "";

let hostMemory: HostMemoryReadResult | Error = {
  ok: true,
  memory: {
    memTotalBytes: 64 * 1024 ** 3,
    memAvailableBytes: 24 * 1024 ** 3,
    cmaFreeBytes: 2 * 1024 ** 3,
    gttUsedBytes: 18 * 1024 ** 3,
    gttTotalBytes: 32 * 1024 ** 3,
  },
};
let oomKillCount: number | null | Error = 17;

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    upstreamRequests.push(`${req.method ?? ""} ${req.url ?? ""}`);
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/running" && req.method === "GET") {
      runningCalls += 1;
      if (runningCalls === 1 && slowFirstRunningMs > 0) {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ running: runningModels }));
        }, slowFirstRunningMs);
        return;
      }
      if (stallRunningCall === runningCalls) {
        res.on("close", () => { stalledConnectionClosed = true; });
        res.writeHead(stallRunningStatus, { "content-type": "application/json" });
        res.write('{"running":[');
        return;
      }
      res.writeHead(runningStatus, { "content-type": "application/json" });
      res.end(runningStatus === 200 ? JSON.stringify({ running: runningModels }) : "unavailable");
      return;
    }
    if (path === "/slots" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(slotsResponse));
      return;
    }
    if (path === "/v1/chat/completions" && req.method === "POST") {
      if (chatGate !== null) {
        const entered = chatEntered;
        chatEntered = null;
        entered?.();
        void chatGate.then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            id: "cmpl-test",
            object: "chat.completion",
            model: "qwen-main",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        });
        return;
      }
    }
    if (path === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen-main" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  return new Promise((resolve) => {
    upstream.listen(0, "127.0.0.1", () => {
      upstreamPort = (upstream.address() as { port: number }).port;
      resolve();
    });
  });
}

const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 1 };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-residency-gateway-"));
  initDb(join(dir, "test.db"));
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["LLAMASWAP_BASE_URL"] = `http://127.0.0.1:${upstreamPort}`;
  process.env["HOMESERVER_BACKEND"] = "llamaswap";
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_ACCESS_LOG"] = "off";
  process.env["HOMESERVER_REQUEST_LOG"] = "off";
  process.env["HOMESERVER_ADMIN_API_KEYS"] = "residency-admin-static";
  process.env["HOMESERVER_MONITOR_API_KEYS"] = monitorKey;
  process.env["HOMESERVER_API_KEYS"] = "residency-user-static";
  process.env["HOMESERVER_GPU_SERVING_PCI_ADDRESS"] = "0000:C1:00.0";
  // Pin attribution settings so a local .env cannot change the expected bounds.
  process.env["HOMESERVER_GPU_UNATTRIBUTED_BASELINE_GIB"] = "4";
  process.env["HOMESERVER_GPU_MODEL_GTT_MIN_GIB"] = "";
  process.env["HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"] = "";

  const keystore = await import("../src/homeserver/keystore.js");
  const requestLog = await import("../src/homeserver/request-log.js");
  requestLog.ensureRequestLogSchema();
  adminKey = keystore.mintKey({ alias: "residency-owner-admin", tier: "owner", scope: "admin" }, DEFAULTS).plaintextKey;
  agentKey = keystore.mintKey({ alias: "residency-owner-agent", tier: "owner", scope: "agent" }, DEFAULTS).plaintextKey;
  guestKey = keystore.mintKey({ alias: "residency-guest", tier: "guest" }, DEFAULTS).plaintextKey;

  const gateway = await import("../src/homeserver/gateway.js");
  const handle = await gateway.startGateway({ hostMemoryAdmissionDependencies: {
    readMemory: async () => {
      if (hostMemory instanceof Error) throw hostMemory;
      return hostMemory;
    },
    readOomKillCount: async () => {
      if (oomKillCount instanceof Error) throw oomKillCount;
      return oomKillCount;
    },
    // The serving GPU's counter defaults to the mocked host pair; tests can give it its own value.
    readServingGttUsed: async (address: string) => {
      servingCardsRead.push(address);
      if (servingGttHang !== null) return servingGttHang;
      if (servingGttOverride !== undefined) return servingGttOverride;
      return hostMemory instanceof Error || !hostMemory.ok ? null : hostMemory.memory.gttUsedBytes;
    },
  } });
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

beforeEach(() => {
  stallRunningCall = null;
  runningCalls = 0;
  slowFirstRunningMs = 0;
  servingGttOverride = undefined;
  servingCardsRead.length = 0;
  stallRunningStatus = 200;
  stalledConnectionClosed = false;
  runningStatus = 200;
  runningModels = [];
  slotsResponse = [{ id: 0, is_processing: false }];
  chatEntered = null;
  chatGate = null;
  hostMemory = {
    ok: true,
    memory: {
      memTotalBytes: 64 * 1024 ** 3,
      memAvailableBytes: 24 * 1024 ** 3,
      cmaFreeBytes: 2 * 1024 ** 3,
      gttUsedBytes: 18 * 1024 ** 3,
      gttTotalBytes: 32 * 1024 ** 3,
    },
  };
  oomKillCount = 17;
  upstreamRequests = [];
  getDb().exec("DELETE FROM request_log");
});

function url(path: string): string {
  return `http://127.0.0.1:${gatewayPort}${path}`;
}

async function getResidency(token?: string): Promise<Response> {
  return fetch(url("/models/residency"), {
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
}

function insertSuccessfulUse(
  model: string,
  ts: number,
  alias: string | null = null,
  node: "m5" | "orin" = "m5",
): void {
  getDb()
    .prepare(
      `INSERT INTO request_log (id, ts, alias, model, node, route, status, outcome, total_ms)
       VALUES (@id, @ts, @alias, @model, @node, @route, @status, @outcome, 1)`
    )
    .run({
      id: `residency-${node}-${ts}`,
      ts,
      alias,
      model,
      node,
      route: "/v1/chat/completions",
      status: 200,
      outcome: "ok",
    });
}

function insertLifecycleStart(model: string, ts: number): void {
  appendModelLifecycleEvent({
    ts: new Date(ts).toISOString(),
    model,
    event: "ready",
    state: "ready",
    ttlSeconds: 60,
    cause: "snapshot",
  });
}

const UNKNOWN_ESTIMATE_ATTRIBUTION = {
  status: "unknown",
  reason: "estimate_missing",
  unattributedGpuBytes: null,
  unattributedGpuBytesMin: null,
  residentGttMinBytes: null,
  residentPeakBytes: null,
  residentWithoutEstimate: 1,
  baselineBytes: 4 * 1024 ** 3,
  inUseWhileNothingResident: null,
  exceedsBaseline: null,
  mayExceedBaseline: null,
  estimateBasis: "declared_peak_and_gtt_min",
  residencyCheck: "model_ids_only",
};

describe("GET /models/residency", () => {
  it("reports GPU memory in use while nothing is resident (INFER-355)", async () => {
    runningModels = [];
    const response = await getResidency(monitorKey);
    expect(response.status).toBe(200);
    const body = await response.json() as { gpuAttribution: Record<string, unknown> };
    expect(body.gpuAttribution).toEqual({
      status: "nothing_resident",
      reason: null,
      unattributedGpuBytes: 18 * 1024 ** 3,
      unattributedGpuBytesMin: 18 * 1024 ** 3,
      residentGttMinBytes: 0,
      residentPeakBytes: 0,
      residentWithoutEstimate: 0,
      baselineBytes: 4 * 1024 ** 3,
      inUseWhileNothingResident: true,
      exceedsBaseline: true,
      mayExceedBaseline: true,
      estimateBasis: "declared_peak_and_gtt_min",
      residencyCheck: "model_ids_only",
    });
  });

  it("returns the diagnostic with unknown attribution when the second snapshot stalls mid-body", async () => {
    runningModels = [];
    stallRunningCall = 2;
    const started = Date.now();
    const response = await getResidency(monitorKey);
    expect(response.status).toBe(200);
    const body = await response.json() as { models: unknown[]; hostMemory: unknown; gpuAttribution: Record<string, unknown> };
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(body.models).toEqual([]);
    expect(body.hostMemory).toBeDefined();
    expect(body.gpuAttribution).toMatchObject({ status: "unknown", reason: "residency_unknown" });
  }, 10_000);

  it("closes a second probe whose non-2xx body stalls", async () => {
    runningModels = [];
    stallRunningCall = 2;
    stallRunningStatus = 503;
    const response = await getResidency(monitorKey);
    const body = await response.json() as { gpuAttribution: Record<string, unknown> };
    expect(body.gpuAttribution).toMatchObject({ status: "unknown", reason: "residency_unknown" });
    for (let i = 0; i < 50 && !stalledConnectionClosed; i++) await new Promise((r) => setTimeout(r, 20));
    expect(stalledConnectionClosed).toBe(true);
  }, 10_000);

  it("skips the optional GTT and second-snapshot reads when a slow first snapshot used the budget", async () => {
    runningModels = [];
    slowFirstRunningMs = 2_600;
    stallRunningCall = 2; // would hang for the full probe timeout if it were attempted
    const started = Date.now();
    const response = await getResidency(monitorKey);
    const elapsed = Date.now() - started;
    expect(response.status).toBe(200);
    const body = await response.json() as { models: unknown[]; gpuAttribution: Record<string, unknown> };
    expect(body.models).toEqual([]);
    // Neither optional read was attempted, so there is no counter to attribute.
    expect(body.gpuAttribution).toMatchObject({ status: "unknown", reason: "gtt_unavailable" });
    expect(runningCalls).toBe(1);
    // The budget was spent before the GTT read could start, so it was not attempted either.
    expect(servingCardsRead).toEqual([]);
    expect(elapsed).toBeLessThan(3_500);
  }, 10_000);

  it("keeps GPU attribution unknown when DRM counters are missing (INFER-355)", async () => {
    hostMemory = { ok: true, memory: {
      memTotalBytes: 64 * 1024 ** 3,
      memAvailableBytes: 24 * 1024 ** 3,
      cmaFreeBytes: null,
      gttUsedBytes: null,
      gttTotalBytes: null,
    } };
    const response = await getResidency(monitorKey);
    const body = await response.json() as { gpuAttribution: Record<string, unknown> };
    expect(body.gpuAttribution).toMatchObject({ status: "unknown", reason: "gtt_unavailable", unattributedGpuBytes: null });
  });

  it("caps a stalled GTT read by the little budget that is left", async () => {
    runningModels = [];
    slowFirstRunningMs = 2_450; // about 50 ms of the 2.5 s budget remain
    let release!: () => void;
    servingGttHang = new Promise<null>((resolve) => { release = () => resolve(null); });
    try {
      const started = Date.now();
      const body = await (await getResidency(monitorKey)).json() as { gpuAttribution: Record<string, unknown> };
      const elapsed = Date.now() - started;
      expect(servingCardsRead).toHaveLength(1);
      expect(body.gpuAttribution).toMatchObject({ status: "unknown", reason: "gtt_unavailable" });
      // A fixed 250 ms timeout would answer at about 2.7 s.
      expect(elapsed).toBeLessThan(2_640);
    } finally {
      release();
      servingGttHang = null;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }, 10_000);

  it("keeps at most one serving-GPU read outstanding while sysfs stalls", async () => {
    runningModels = [];
    let release!: () => void;
    servingGttHang = new Promise<null>((resolve) => { release = () => resolve(null); });
    try {
      for (let i = 0; i < 3; i++) {
        const body = await (await getResidency(monitorKey)).json() as { gpuAttribution: Record<string, unknown> };
        expect(body.gpuAttribution).toMatchObject({ status: "unknown", reason: "gtt_unavailable" });
      }
      expect(servingCardsRead).toHaveLength(1);
    } finally {
      release();
      servingGttHang = null;
      await new Promise((resolve) => setImmediate(resolve));
    }
    await getResidency(monitorKey);
    expect(servingCardsRead).toHaveLength(2); // a settled read frees the slot
  });

  it("attributes the serving GPU's counter, not the first readable card's", async () => {
    runningModels = [];
    servingGttOverride = 6 * 1024 ** 3; // the host pair (first card) reports 18 GiB
    const response = await getResidency(monitorKey);
    const body = await response.json() as { hostMemory: Record<string, unknown>; gpuAttribution: Record<string, unknown> };
    expect(servingCardsRead).toEqual(["0000:c1:00.0"]);
    expect(body.hostMemory.gttUsedBytes).toBe(18 * 1024 ** 3);
    expect(body.gpuAttribution).toMatchObject({ status: "nothing_resident", unattributedGpuBytes: 6 * 1024 ** 3 });
  });

  it("returns the safe diagnostic and narrow last-use shape to an admin", async () => {
    const ts = Date.now() - 1_000;
    runningModels = [
      {
        model: "qwen-main",
        state: "ready",
        ttl: 60,
        cmd: "llama-server --api-key secret",
        proxy: "http://127.0.0.1:9000",
        requestId: "raw-request-id",
        keyHash: "raw-key-hash",
        tokens: 99,
        content: "raw-content",
        ip: "192.0.2.1",
      },
    ];
    insertSuccessfulUse("qwen-main", ts, "residency-owner");
    insertSuccessfulUse("qwen-main", ts + 500, "orin-owner-must-not-escape", "orin");

    const response = await getResidency(adminKey);
    expect(response.status).toBe(200);
    const body = await response.json() as { models: Array<Record<string, unknown>> };
    // Without a current lifecycle epoch, lastUse is evidence only; retention must fail closed.
    expect(body).toEqual({
      hostMemory: {
        status: "available",
        memTotalBytes: 64 * 1024 ** 3,
        memAvailableBytes: 24 * 1024 ** 3,
        cmaFreeBytes: 2 * 1024 ** 3,
        gttUsedBytes: 18 * 1024 ** 3,
        gttTotalBytes: 32 * 1024 ** 3,
        gttAccounting: "unattributed",
      },
      gpuAttribution: UNKNOWN_ESTIMATE_ATTRIBUTION,
      resourceEvidence: {
        admissionMode: "off",
        oom: { status: "available", oomKillCount: 17, observedAt: expect.any(String) },
      },
      activityEvidence: {
        gateway: { coverage: "gateway_admitted_only", perModel: true, inflight: 0, ownerQueued: 0, maintenance: "off", observedAt: expect.any(String) },
        backend: { status: "unavailable", coverage: null, observedAt: null },
      },
      models: [
        {
          model: "qwen-main",
          state: "ready",
          ttl: 60,
          classification: "unknown",
          activity: { state: "unknown", reason: "partial_coverage", coverage: null, activeCount: null, observedAtMs: null },
          lastUse: {
            ts,
            alias: "residency-owner",
            route: "/v1/chat/completions",
            outcome: "ok",
          },
        },
      ],
    });
    expect(Object.keys(body.models[0] ?? {}).sort()).toEqual([
      "activity",
      "classification",
      "lastUse",
      "model",
      "state",
      "ttl",
    ]);
    expect(JSON.stringify(body)).not.toMatch(/cmd|proxy|request.?id|key.?hash|token|content|ip|secret/i);
    expect(upstreamRequests.filter((request) => request === "GET /running").length).toBeGreaterThanOrEqual(1);
    expect(upstreamRequests.some((request) => request.startsWith("POST "))).toBe(false);
  });

  it("allows the existing read-only monitor principal", async () => {
    const ts = Date.now() - 1_000;
    runningModels = [{ model: "qwen-main", state: "ready", ttl: 60 }];
    insertSuccessfulUse("qwen-main", ts, "residency-owner-secret-alias");
    insertLifecycleStart("qwen-main", ts);

    const response = await getResidency(monitorKey);
    expect(response.status).toBe(200);
    const body = await response.json() as { models: Array<Record<string, unknown>> };
    expect(body).toEqual({
      hostMemory: {
        status: "available",
        memTotalBytes: 64 * 1024 ** 3,
        memAvailableBytes: 24 * 1024 ** 3,
        cmaFreeBytes: 2 * 1024 ** 3,
        gttUsedBytes: 18 * 1024 ** 3,
        gttTotalBytes: 32 * 1024 ** 3,
        gttAccounting: "unattributed",
      },
      gpuAttribution: UNKNOWN_ESTIMATE_ATTRIBUTION,
      resourceEvidence: {
        admissionMode: "off",
        oom: { status: "available", oomKillCount: 17, observedAt: expect.any(String) },
      },
      activityEvidence: {
        gateway: { coverage: "gateway_admitted_only", perModel: true, inflight: 0, ownerQueued: 0, maintenance: "off", observedAt: expect.any(String) },
        backend: { status: "unavailable", coverage: null, observedAt: null },
      },
      models: [
        {
          model: "qwen-main",
          state: "ready",
          ttl: 60,
          classification: "ttl_retained",
          activity: { state: "unknown", reason: "partial_coverage", coverage: null, activeCount: null, observedAtMs: null },
          lastUse: {
            ts,
            route: "/v1/chat/completions",
            outcome: "ok",
          },
        },
      ],
    });
    expect(body.models[0]?.lastUse).not.toHaveProperty("alias");
    expect(JSON.stringify(body)).not.toContain("residency-owner-secret-alias");
  });

  it("reports idle from /slots zero, active from /slots positive, and active when gateway has an in-flight request despite /slots zero (INFER-376)", async () => {
    runningModels = [{ model: "qwen-main", state: "ready", ttl: 60, proxy: `http://127.0.0.1:${upstreamPort}` }];

    // 1. Backend /slots reports all idle, gateway idle -> activity is idle with all_backend_traffic coverage.
    slotsResponse = [{ id: 0, is_processing: false }];
    const idleResp = await getResidency(monitorKey);
    expect(idleResp.status).toBe(200);
    const idleBody = await idleResp.json() as {
      activityEvidence: { backend: { status: string; coverage: string | null }; gateway: { inflight: number; perModel: boolean } };
      models: Array<{ activity: { state: string; reason: string | null; coverage: string | null; activeCount: number | null } }>;
    };
    expect(idleBody.activityEvidence.backend).toMatchObject({ status: "probed", coverage: "all_backend_traffic" });
    expect(idleBody.activityEvidence.gateway).toMatchObject({ inflight: 0, perModel: true });
    expect(idleBody.models[0]?.activity).toMatchObject({
      state: "idle",
      reason: null,
      coverage: "all_backend_traffic",
      activeCount: 0,
    });

    // 2. Backend /slots reports active (direct loopback bypass included) -> activity is active.
    slotsResponse = [{ id: 0, is_processing: true }, { id: 1, is_processing: false }];
    const busyResp = await getResidency(monitorKey);
    expect(busyResp.status).toBe(200);
    const busyBody = await busyResp.json() as {
      models: Array<{ activity: { state: string; reason: string | null; coverage: string | null; activeCount: number | null } }>;
    };
    expect(busyBody.models[0]?.activity).toMatchObject({
      state: "active",
      reason: null,
      coverage: "all_backend_traffic",
      activeCount: 1,
    });

    // 3. Gateway has an in-flight request while backend /slots reports 0 -> positive sample wins (active).
    slotsResponse = [{ id: 0, is_processing: false }];
    let releaseChat!: () => void;
    chatGate = new Promise<void>((resolve) => { releaseChat = resolve; });
    const enteredPromise = new Promise<void>((resolve) => { chatEntered = resolve; });
    const chatPromise = fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-main", messages: [{ role: "user", content: "hi" }] }),
    });
    await enteredPromise;
    try {
      const gwBusyResp = await getResidency(monitorKey);
      expect(gwBusyResp.status).toBe(200);
      const gwBusyBody = await gwBusyResp.json() as {
        activityEvidence: { backend: { status: string }; gateway: { inflight: number } };
        models: Array<{ activity: { state: string; reason: string | null; activeCount: number | null } }>;
      };
      expect(gwBusyBody.activityEvidence.backend.status).toBe("probed");
      expect(gwBusyBody.activityEvidence.gateway.inflight).toBe(1);
      expect(gwBusyBody.models[0]?.activity).toMatchObject({
        state: "active",
        reason: null,
        activeCount: 1,
      });
    } finally {
      releaseChat();
      await chatPromise;
      chatGate = null;
    }
  });

  it("marks missing DRM counters unknown and leaves RAM evidence available", async () => {
    hostMemory = { ok: true, memory: {
      memTotalBytes: 64 * 1024 ** 3,
      memAvailableBytes: 24 * 1024 ** 3,
      cmaFreeBytes: null,
      gttUsedBytes: null,
      gttTotalBytes: null,
    } };
    const response = await getResidency(monitorKey);
    expect(response.status).toBe(200);
    const body = await response.json() as { hostMemory: Record<string, unknown> };
    expect(body.hostMemory).toEqual({
      status: "available",
      memTotalBytes: 64 * 1024 ** 3,
      memAvailableBytes: 24 * 1024 ** 3,
      cmaFreeBytes: null,
      gttUsedBytes: null,
      gttTotalBytes: null,
      gttAccounting: "unknown",
    });
    expect(body).toMatchObject({
      resourceEvidence: {
        admissionMode: "off",
        oom: { status: "available", oomKillCount: 17, observedAt: expect.any(String) },
      },
    });
  });

  it("returns explicit unknown host-memory accounting when the host reader fails", async () => {
    hostMemory = { ok: false, error: "private host reader error" };
    const response = await getResidency(monitorKey);
    expect(response.status).toBe(200);
    const body = await response.json() as { hostMemory: Record<string, unknown> };
    expect(body.hostMemory).toEqual({
      status: "unknown",
      memTotalBytes: null,
      memAvailableBytes: null,
      cmaFreeBytes: null,
      gttUsedBytes: null,
      gttTotalBytes: null,
      gttAccounting: "unknown",
    });
    expect(JSON.stringify(body)).not.toContain("private host reader error");
    expect(body).toMatchObject({
      resourceEvidence: {
        admissionMode: "off",
        oom: { status: "available", oomKillCount: 17, observedAt: expect.any(String) },
      },
    });
  });

  it("returns unknown OOM evidence without exposing a reader failure", async () => {
    oomKillCount = new Error("private oom reader exception");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await getResidency(monitorKey);
      expect(response.status).toBe(200);
      const body = await response.json() as Record<string, unknown>;
      expect(body).toMatchObject({
        resourceEvidence: {
          admissionMode: "off",
          oom: { status: "unknown", oomKillCount: null, observedAt: null },
        },
      });
      expect(JSON.stringify(body)).not.toContain("private oom reader exception");
      expect(JSON.stringify(warning.mock.calls)).not.toContain("private oom reader exception");
    } finally {
      warning.mockRestore();
    }
  });

  it("keeps thrown reader details out of the residency response", async () => {
    hostMemory = new Error("private host reader exception");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await getResidency(monitorKey);
      expect(response.status).toBe(200);
      const body = await response.json() as { hostMemory: Record<string, unknown> };
      expect(body.hostMemory.status).toBe("unknown");
      expect(JSON.stringify(body)).not.toContain("private host reader exception");
      expect(warning).toHaveBeenCalledWith("[model-residency] host memory reader failed", "Error");
      expect(JSON.stringify(warning.mock.calls)).not.toContain("private host reader exception");
    } finally {
      warning.mockRestore();
    }
  });

  it("fails closed for unauthenticated, guest, ordinary agent, and legacy user callers", async () => {
    for (const token of [undefined, guestKey, agentKey, "residency-user-static"]) {
      const response = await getResidency(token);
      expect(response.status).toBe(token === undefined ? 401 : 403);
    }
    expect(upstreamRequests.some((request) => request === "GET /running")).toBe(false);
  });

  it("returns a safe 503 without a models array when the backend snapshot is unavailable", async () => {
    runningStatus = 503;
    runningModels = [{ model: "qwen-main", state: "ready", cmd: "secret" }];

    const response = await getResidency(adminKey);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      status: "unavailable",
      resourceEvidence: {
        admissionMode: "off",
        oom: { status: "available", oomKillCount: 17, observedAt: expect.any(String) },
      },
    });
    expect(upstreamRequests.filter((request) => request === "GET /running").length).toBeGreaterThanOrEqual(1);
    expect(upstreamRequests.some((request) => request.startsWith("POST "))).toBe(false);
  });

  it.each([[null], [{}]])("returns 503 for malformed /running entries %j", async (running) => {
    runningModels = running;

    const response = await getResidency(adminKey);
    expect(response.status).toBe(503);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "unavailable",
      resourceEvidence: {
        admissionMode: "off",
        oom: { status: "available", oomKillCount: 17, observedAt: expect.any(String) },
      },
    });
    expect(body).not.toHaveProperty("models");
  });
});
