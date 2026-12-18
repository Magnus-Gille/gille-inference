import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { initDb } from "../src/db.js";
import type { HostMemoryReadResult } from "../src/homeserver/host-memory-admission.js";
import {
  evalCpuBaseUrl,
  evalCpuIdentityHeaders,
  evalCpuMemoryRefusal,
  parseEvalCpuModels,
  parsePositiveInt,
} from "../src/homeserver/eval-cpu-lane.js";
import { AdmissionController, AdmissionRejected } from "../src/homeserver/admission.js";

describe("parseEvalCpuModels (INFER-597)", () => {
  it("parses id=loopback /v1 pairs", () => {
    expect(parseEvalCpuModels("josev-2b=http://127.0.0.1:8111/v1, laya=http://127.0.0.1:8112/v1", ["clef-flash"]))
      .toEqual([{ id: "josev-2b", baseUrl: "http://127.0.0.1:8111/v1" }, { id: "laya", baseUrl: "http://127.0.0.1:8112/v1" }]);
    expect(parseEvalCpuModels(undefined, [])).toEqual([]);
    expect(parseEvalCpuModels("  ", [])).toEqual([]);
  });

  it.each([
    "josev-2b",
    "josev-2b=http://localhost:8111/v1",
    "josev-2b=http://100.76.72.59:8111/v1",
    "josev-2b=https://127.0.0.1:8111/v1",
    "josev-2b=http://127.0.0.1/v1",
    "josev-2b=http://127.0.0.1:8111/",
    "josev-2b=http://127.0.0.1:8111/v1/",
    "josev-2b=http://u:p@127.0.0.1:8111/v1",
    "Josev=http://127.0.0.1:8111/v1",
    "a=http://127.0.0.1:8111/v1,a=http://127.0.0.1:8112/v1",
    "a=http://127.0.0.1:8111/v1,b=http://127.0.0.1:8111/v1",
    "clef-flash=http://127.0.0.1:8111/v1",
  ])("refuses %s", (raw) => {
    expect(() => parseEvalCpuModels(raw, ["clef-flash"])).toThrow(/HOMESERVER_EVAL_CPU_MODELS/);
  });

  it("looks up a sidecar by exact id only", () => {
    const models = [{ id: "laya", baseUrl: "http://127.0.0.1:8112/v1" }];
    expect(evalCpuBaseUrl(models, "laya")).toBe("http://127.0.0.1:8112/v1");
    expect(evalCpuBaseUrl(models, "Laya")).toBeNull();
    expect(evalCpuBaseUrl(models, "clef-flash")).toBeNull();
  });

  it("parses bounded integers", () => {
    expect(parsePositiveInt("X", undefined, 4, 16)).toBe(4);
    expect(parsePositiveInt("X", "8", 4, 16)).toBe(8);
    for (const bad of ["0", "17", "1.5", "x", "-1"]) expect(() => parsePositiveInt("X", bad, 4, 16)).toThrow(/X must be/);
  });

  it("refuses below the usable free-memory floor, and when memory is unknown", () => {
    const gib = 1024 ** 3;
    expect(evalCpuMemoryRefusal({ memAvailableBytes: 9 * gib, cmaFreeBytes: null }, 8 * gib)).toBe(false);
    expect(evalCpuMemoryRefusal({ memAvailableBytes: 9 * gib, cmaFreeBytes: 2 * gib }, 8 * gib)).toBe(true);
    expect(evalCpuMemoryRefusal(null, 8 * gib)).toBe(true);
  });

  it("names the build only from an attestation", () => {
    expect(evalCpuIdentityHeaders("laya", null)).toEqual({ "x-gille-model": "laya" });
    expect(evalCpuIdentityHeaders("laya", { gguf_sha256: "a".repeat(64), runtime_commit: "b".repeat(40) })).toEqual({
      "x-gille-model": "laya", "x-gille-model-sha256": "a".repeat(64), "x-gille-runtime-commit": "b".repeat(40),
    });
  });
});

describe("lane controller follows the main maintenance fence (INFER-597)", () => {
  it("has its own slots but obeys guest and exclusive maintenance", async () => {
    const main = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 10, retryAfterAtCapSeconds: 1 });
    const lane = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 10, retryAfterAtCapSeconds: 1, maintenanceSource: main });
    const req = { lane: "guest" as const, requestedModel: "laya", keyMaxParallel: 4, keyInflight: 0 };
    const mainRelease = await main.acquire(req);
    const a = await lane.acquire({ ...req, keyId: "a" });
    const b = await lane.acquire({ ...req, keyId: "b" });
    await expect(lane.acquire({ ...req, keyId: "c" })).rejects.toBeInstanceOf(AdmissionRejected);
    a(); b(); mainRelease();
    main.setMaintenanceMode(true, 60_000, "guest");
    expect(lane.isMaintenanceMode()).toBe(true);
    await expect(lane.acquire(req)).rejects.toBeInstanceOf(AdmissionRejected);
    const owner = await lane.acquire({ ...req, lane: "owner" });
    owner();
    main.setMaintenanceMode(true, 60_000, "exclusive");
    await expect(lane.acquire({ ...req, lane: "owner" })).rejects.toBeInstanceOf(AdmissionRejected);
    main.setMaintenanceMode(false);
    expect(lane.maintenanceScopeNow()).toBe("off");
    (await lane.acquire(req))();
  });
});

// ─── Gateway integration ─────────────────────────────────────────────────────────────────

let gpuBackend: Server;
let evalSidecar: Server;
let gpuPort = 0;
let evalPort = 0;
let gpuSystemOneCalls = 0;
let evalCalls = 0;
let gpuHold = false;
const heldGpu: ServerResponse[] = [];
let evalSidecar2: Server;
let evalPort2 = 0;
let availableGib = 90;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let mintKey: typeof import("../src/homeserver/keystore.js").mintKey;
let attestationDir = "";
const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 4 };

function decisionAnswer(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ answers: { urgent: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 0 } }));
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-cpu-lane-"));
  initDb(join(dir, "test.db"));
  attestationDir = join(dir, "attestations");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(attestationDir, { mode: 0o755 });
  chmodSync(attestationDir, 0o755);
  writeFileSync(join(attestationDir, "laya.json"), JSON.stringify({
    schema: 1, model: "laya", ggufFile: "Laya-Q8_0.gguf",
    ggufSha256: "ac6a51fd7a7907bc9dd61e85f7e6b989f57a635e2232a8f0345f5c51ca6cb3ea",
    runtimeCommit: "8ea3a8cca4b68d767486c86d16d291d6884ffcd3", specSha256: "c".repeat(64),
    attestedAt: "2026-12-17T22:00:00Z",
  }), { mode: 0o644 });
  chmodSync(join(attestationDir, "laya.json"), 0o644);

  gpuBackend = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/running") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ running: [] })); return; }
      if (req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "m1" }, { id: "clef-flash" }] })); return; }
      if (req.url?.endsWith("/systemone")) {
        gpuSystemOneCalls += 1;
        if (gpuHold) heldGpu.push(res); else decisionAnswer(res);
        return;
      }
      res.writeHead(404); res.end();
    });
  });
  const sidecar = (req: IncomingMessage, res: ServerResponse): void => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/v1/systemone") { evalCalls += 1; decisionAnswer(res); return; }
      res.writeHead(404); res.end();
    });
  };
  evalSidecar = createServer(sidecar);
  evalSidecar2 = createServer(sidecar);
  gpuPort = await listen(gpuBackend);
  evalPort = await listen(evalSidecar);
  evalPort2 = await listen(evalSidecar2);

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${gpuPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "1";
  process.env["HOMESERVER_OWNER_QUEUE_MAX_MS"] = "500";
  process.env["HOMESERVER_BUSY_RETRY_AFTER_S"] = "2";
  process.env["HOMESERVER_SYSTEMONE_MODELS"] = "clef-flash";
  process.env["HOMESERVER_EVAL_CPU_MODELS"] = `josev-2b=http://127.0.0.1:${evalPort}/v1,laya=http://127.0.0.1:${evalPort2}/v1`;
  process.env["HOMESERVER_EVAL_CPU_MAX_INFLIGHT"] = "2";
  process.env["HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB"] = "8";
  process.env["HOMESERVER_MODEL_ATTESTATION_DIR"] = attestationDir;
  process.env["HOMESERVER_HOST_MEMORY_ADMISSION"] = "enforce";
  process.env["HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"] = "m1=60,clef-flash=20";
  process.env["HOMESERVER_ADMIN_API_KEYS"] = "admin-static-key";
  process.env["HOMESERVER_API_KEYS"] = "";

  const cfgMod = await import("../src/homeserver/config.js");
  cfgMod.resetConfig();
  const cfg = cfgMod.loadConfig();
  expect(cfg.systemOneModels).toEqual(["clef-flash", "josev-2b", "laya"]);
  cfg.modelAttestationOwnerUid = process.getuid?.() ?? 0;
  const gw = await import("../src/homeserver/gateway.js");
  mintKey = (await import("../src/homeserver/keystore.js")).mintKey;
  const handle = await gw.startGateway({
    hostMemoryAdmissionDependencies: {
      getRunning: async () => [],
      readMemory: async (): Promise<HostMemoryReadResult> => ({
        ok: true,
        memory: { memTotalBytes: 128 * 1024 ** 3, memAvailableBytes: availableGib * 1024 ** 3, cmaFreeBytes: null, gttUsedBytes: null, gttTotalBytes: null },
      }),
      log: () => {},
      leaseTtlMs: 1,
    },
  });
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => gpuBackend.close(() => r()));
  await new Promise<void>((r) => evalSidecar.close(() => r()));
  await new Promise<void>((r) => evalSidecar2.close(() => r()));
  for (const name of ["HOMESERVER_EVAL_CPU_MODELS", "HOMESERVER_EVAL_CPU_MAX_INFLIGHT", "HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB",
    "HOMESERVER_MODEL_ATTESTATION_DIR", "HOMESERVER_HOST_MEMORY_ADMISSION", "HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"]) delete process.env[name];
});

beforeEach(() => {
  gpuSystemOneCalls = 0;
  evalCalls = 0;
  availableGib = 90;
});

const url = (path: string): string => `http://127.0.0.1:${gatewayPort}${path}`;
const decide = (token: string, model: string): Promise<Response> => fetch(url("/v1/systemone"), {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ model, state: "x", questions: { urgent: { type: "noul", instructions: "Urgent?" } } }),
});

describe("CPU eval lane through the gateway (INFER-597)", () => {
  it("routes a granted eval model to its sidecar and names the attested build", async () => {
    const key = mintKey({ alias: `dronelab-eval-${randomUUID()}`, tier: "guest", modelAllowList: ["josev-2b", "laya"], creditLimit: 100000 }, DEFAULTS);
    const res = await decide(key.plaintextKey, "laya");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-gille-model")).toBe("laya");
    expect(res.headers.get("x-gille-model-sha256")).toBe("ac6a51fd7a7907bc9dd61e85f7e6b989f57a635e2232a8f0345f5c51ca6cb3ea");
    expect(res.headers.get("x-gille-runtime-commit")).toBe("8ea3a8cca4b68d767486c86d16d291d6884ffcd3");
    expect(evalCalls).toBe(1);
    expect(gpuSystemOneCalls).toBe(0);
    const josev = await decide(key.plaintextKey, "josev-2b");
    expect(josev.status).toBe(200);
    expect(josev.headers.get("x-gille-model")).toBe("josev-2b");
    expect(josev.headers.get("x-gille-model-sha256")).toBeNull();
  });

  it("never serves an eval model to a key without an explicit grant", async () => {
    const open = mintKey({ alias: `open-${randomUUID()}`, tier: "guest", creditLimit: 100000 }, DEFAULTS);
    const other = mintKey({ alias: `clef-${randomUUID()}`, tier: "guest", modelAllowList: ["clef-flash"], creditLimit: 100000 }, DEFAULTS);
    expect((await decide(open.plaintextKey, "laya")).status).toBe(403);
    expect((await decide(other.plaintextKey, "laya")).status).toBe(403);
    expect(evalCalls).toBe(0);
    const models = await (await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${open.plaintextKey}` } })).json() as { data: Array<{ id: string }> };
    expect(models.data.map((m) => m.id)).not.toContain("laya");
  });

  it("lists granted eval models with their attestation", async () => {
    const key = mintKey({ alias: `list-${randomUUID()}`, tier: "guest", modelAllowList: ["laya"], creditLimit: 100000 }, DEFAULTS);
    const models = await (await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${key.plaintextKey}` } })).json() as { data: Array<Record<string, any>> };
    const laya = models.data.find((m) => m["id"] === "laya");
    expect(laya).toMatchObject({ lane: "eval-cpu", attestation: { gguf_file: "Laya-Q8_0.gguf" } });
    expect(models.data.map((m) => m["id"])).not.toContain("josev-2b");
  });

  it("does not take the GPU slot: an eval request runs while a GPU decision request holds it", async () => {
    const clefKey = mintKey({ alias: `clef-hold-${randomUUID()}`, tier: "guest", modelAllowList: ["clef-flash"], creditLimit: 100000 }, DEFAULTS);
    const evalKey = mintKey({ alias: `eval-${randomUUID()}`, tier: "guest", modelAllowList: ["laya"], creditLimit: 100000 }, DEFAULTS);
    gpuHold = true;
    const holding = decide(clefKey.plaintextKey, "clef-flash");
    const deadline = Date.now() + 2000;
    while (heldGpu.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(gpuSystemOneCalls).toBe(1);
    // A second GPU request is refused at the cap (guest, one slot) ...
    expect((await decide(clefKey.plaintextKey, "clef-flash")).status).toBe(503);
    // ... but the eval lane answers.
    expect((await decide(evalKey.plaintextKey, "laya")).status).toBe(200);
    gpuHold = false;
    for (const res of heldGpu.splice(0)) decisionAnswer(res);
    expect((await holding).status).toBe(200);
  });

  it("refuses with m5_memory_busy below the free-memory floor without calling the sidecar", async () => {
    const key = mintKey({ alias: `mem-${randomUUID()}`, tier: "guest", modelAllowList: ["laya"], creditLimit: 100000 }, DEFAULTS);
    availableGib = 4;
    const res = await decide(key.plaintextKey, "laya");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("m5_memory_busy");
    expect(evalCalls).toBe(0);
  });

  it("closes under the main exclusive maintenance fence", async () => {
    const key = mintKey({ alias: `fence-${randomUUID()}`, tier: "guest", modelAllowList: ["laya"], creditLimit: 100000 }, DEFAULTS);
    const admin = { "content-type": "application/json", authorization: "Bearer admin-static-key" };
    const on = await fetch(url("/admin/maintenance"), { method: "POST", headers: admin, body: JSON.stringify({ on: true, ttlSeconds: 60 }) });
    expect(on.status).toBe(200);
    try {
      expect((await decide(key.plaintextKey, "laya")).status).toBe(503);
      expect(evalCalls).toBe(0);
    } finally {
      await fetch(url("/admin/maintenance"), { method: "POST", headers: admin, body: JSON.stringify({ on: false }) });
    }
    expect((await decide(key.plaintextKey, "laya")).status).toBe(200);
  });
});
