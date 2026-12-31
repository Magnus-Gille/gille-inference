import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { initDb } from "../src/db.js";
import type { HostMemoryReadResult } from "../src/homeserver/host-memory-admission.js";
import {
  evalCpuSocketPath,
  evalCpuIdentityHeaders,
  evalCpuMemoryRefusal,
  parseEvalCpuModels,
  parsePositiveInt,
  readEvalCpuKey,
} from "../src/homeserver/eval-cpu-lane.js";
import { AdmissionController, AdmissionRejected } from "../src/homeserver/admission.js";

describe("parseEvalCpuModels (INFER-597)", () => {
  it("parses ids into per-id sockets", () => {
    expect(parseEvalCpuModels(" josev-2b, laya ", ["clef-flash"])).toEqual([
      { id: "josev-2b", socketPath: "/run/gille-eval-cpu/josev-2b/llama.sock" },
      { id: "laya", socketPath: "/run/gille-eval-cpu/laya/llama.sock" },
    ]);
    expect(parseEvalCpuModels("laya", [], "/tmp/x")).toEqual([{ id: "laya", socketPath: "/tmp/x/laya/llama.sock" }]);
    expect(parseEvalCpuModels(undefined, [])).toEqual([]);
    expect(parseEvalCpuModels("  ", [])).toEqual([]);
  });

  it.each(["Josev", "a/b", "../x", "laya,laya", "clef-flash", "embeddinggemma-2", "laya.v2", "a-very-long-model-id"])("refuses %s", (raw) => {
    expect(() => parseEvalCpuModels(raw, ["clef-flash", "embeddinggemma-2"])).toThrow(/HOMESERVER_EVAL_CPU_MODELS/);
  });

  it("refuses a relative socket directory", () => {
    expect(() => parseEvalCpuModels("laya", [], "run/x")).toThrow(/SOCKET_DIR/);
    expect(() => parseEvalCpuModels("laya", [], "/run/../etc")).toThrow(/SOCKET_DIR/);
  });

  it("looks up a sidecar by exact id only", () => {
    const models = [{ id: "laya", socketPath: "/run/gille-eval-cpu/laya/llama.sock" }];
    expect(evalCpuSocketPath(models, "laya")).toBe("/run/gille-eval-cpu/laya/llama.sock");
    expect(evalCpuSocketPath(models, "Laya")).toBeNull();
    expect(evalCpuSocketPath(models, "clef-flash")).toBeNull();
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

  it("reads only a well-formed 64-hex sidecar key", () => {
    const key = "f".repeat(64);
    expect(readEvalCpuKey("/k", "laya", (path) => { expect(path).toBe("/k/laya.key"); return key + "\n"; })).toBe(key);
    expect(readEvalCpuKey("/k", "laya", () => "short")).toBeNull();
    expect(readEvalCpuKey("/k", "laya", () => { throw new Error("ENOENT"); })).toBeNull();
    expect(readEvalCpuKey("", "laya", () => key)).toBeNull();
    expect(readEvalCpuKey("/k", "../x", () => key)).toBeNull();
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

  it("counts lane work in the drain and wakes lane waiters when the fence lifts", async () => {
    const main = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5_000, retryAfterAtCapSeconds: 1 });
    const lane = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5_000, retryAfterAtCapSeconds: 1, maintenanceSource: main });
    const owner = { lane: "owner" as const, requestedModel: "laya", keyMaxParallel: 4, keyInflight: 0 };
    const running = await lane.acquire({ ...owner, keyId: "a" });
    expect(main.snapshot().inflight).toBe(0);
    expect(main.drainSnapshot()).toEqual({ inflight: 1, ownerQueued: 0 });
    const queued = lane.acquire({ ...owner, keyId: "b" });
    expect(main.drainSnapshot()).toEqual({ inflight: 1, ownerQueued: 1 });
    main.setMaintenanceMode(true, 60_000, "exclusive");
    running(); // the slot frees while the fence holds: the waiter must stay queued
    expect(lane.drainSnapshot()).toEqual({ inflight: 0, ownerQueued: 1 });
    main.setMaintenanceMode(false); // lifting the fence must wake the lane's queue
    const release = await queued;
    release();
    expect(main.drainSnapshot()).toEqual({ inflight: 0, ownerQueued: 0 });
  });

  it("enforces a key's max_parallel across both lanes, also for queued grants", async () => {
    const main = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 5_000, retryAfterAtCapSeconds: 1 });
    const lane = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5_000, retryAfterAtCapSeconds: 1, maintenanceSource: main });
    const k = { lane: "owner" as const, requestedModel: null, keyMaxParallel: 2, keyInflight: 0, keyId: "k" };
    const other = await lane.acquire({ ...k, keyId: "other" }); // another key fills the CPU lane
    const queuedCpu = lane.acquire(k); // k queues with 0 in flight
    let queuedDone = false;
    void queuedCpu.then(() => { queuedDone = true; });
    const gpu1 = await main.acquire(k);
    const gpu2 = await main.acquire(k); // k is now at its cap of 2 on the GPU lane
    other(); // a CPU slot frees, but granting k would make 3
    await new Promise((r) => setTimeout(r, 10));
    expect(queuedDone).toBe(false);
    gpu1(); // k drops to 1: the CPU waiter fits now
    gpu2();
    (await queuedCpu)();
  });
});

// ─── Gateway integration ─────────────────────────────────────────────────────────────────

let gpuBackend: Server;
let evalSidecar: Server;
let gpuPort = 0;
let socketDir = "";
let gpuSystemOneCalls = 0;
let evalCalls = 0;
let gpuHold = false;
const heldGpu: ServerResponse[] = [];
let evalSidecar2: Server;

let availableGib = 90;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let mintKey: typeof import("../src/homeserver/keystore.js").mintKey;
let attestationDir = "";
let keyDir = "";
const SIDECAR_KEY = "e".repeat(64);
let lastEvalAuth: string | undefined;
let evalHold: ((res: ServerResponse) => void) | null = null;
const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 4 };

function decisionAnswer(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ answers: { urgent: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 0 } }));
}

function listenSocket(server: Server, path: string): Promise<void> {
  return new Promise((resolve) => server.listen(path, () => resolve()));
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-cpu-lane-"));
  initDb(join(dir, "test.db"));
  attestationDir = join(dir, "attestations");
  mkdirSync(attestationDir, { mode: 0o755 });
  chmodSync(attestationDir, 0o755);
  writeFileSync(join(attestationDir, "laya.json"), JSON.stringify({
    schema: 1, model: "laya", ggufFile: "Laya-Q8_0.gguf",
    ggufSha256: "ac6a51fd7a7907bc9dd61e85f7e6b989f57a635e2232a8f0345f5c51ca6cb3ea",
    runtimeCommit: "8ea3a8cca4b68d767486c86d16d291d6884ffcd3", specSha256: "c".repeat(64),
    attestedAt: "2026-12-17T22:00:00Z",
  }), { mode: 0o644 });
  chmodSync(join(attestationDir, "laya.json"), 0o644);
  keyDir = join(dir, "keys");
  mkdirSync(keyDir, { mode: 0o750 });
  writeFileSync(join(keyDir, "laya.key"), SIDECAR_KEY + "\n", { mode: 0o640 });
  writeFileSync(join(keyDir, "josev-2b.key"), SIDECAR_KEY + "\n", { mode: 0o640 });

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
      if (req.url === "/v1/systemone") {
        lastEvalAuth = req.headers.authorization;
        if (req.headers.authorization !== `Bearer ${SIDECAR_KEY}`) { res.writeHead(401); res.end(); return; }
        evalCalls += 1;
        if (evalHold !== null) { const hold = evalHold; evalHold = null; hold(res); return; }
        decisionAnswer(res); return;
      }
      res.writeHead(404); res.end();
    });
  };
  evalSidecar = createServer(sidecar);
  evalSidecar2 = createServer(sidecar);
  gpuPort = await listen(gpuBackend);
  socketDir = join(dir, "sock");
  mkdirSync(join(socketDir, "josev-2b"), { recursive: true });
  mkdirSync(join(socketDir, "laya"), { recursive: true });
  await listenSocket(evalSidecar, join(socketDir, "josev-2b", "llama.sock"));
  await listenSocket(evalSidecar2, join(socketDir, "laya", "llama.sock"));

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${gpuPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "1";
  process.env["HOMESERVER_OWNER_QUEUE_MAX_MS"] = "500";
  process.env["HOMESERVER_BUSY_RETRY_AFTER_S"] = "2";
  process.env["HOMESERVER_SYSTEMONE_MODELS"] = "clef-flash";
  process.env["HOMESERVER_EVAL_CPU_MODELS"] = "josev-2b,laya";
  process.env["HOMESERVER_EVAL_CPU_SOCKET_DIR"] = socketDir;
  process.env["HOMESERVER_EVAL_CPU_MAX_INFLIGHT"] = "2";
  process.env["HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB"] = "8";
  process.env["HOMESERVER_MODEL_ATTESTATION_DIR"] = attestationDir;
  process.env["HOMESERVER_EVAL_CPU_KEY_DIR"] = keyDir;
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
    "HOMESERVER_MODEL_ATTESTATION_DIR", "HOMESERVER_EVAL_CPU_KEY_DIR", "HOMESERVER_EVAL_CPU_SOCKET_DIR", "HOMESERVER_HOST_MEMORY_ADMISSION", "HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"]) delete process.env[name];
});

beforeEach(() => {
  lastEvalAuth = undefined;
  gpuSystemOneCalls = 0;
  evalCalls = 0;
  availableGib = 90;
});

const url = (path: string): string => `http://127.0.0.1:${gatewayPort}${path}`;
const decide = (token: string, model: string, extra: Record<string, string> = {}): Promise<Response> => fetch(url("/v1/systemone"), {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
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
    expect(lastEvalAuth).toBe(`Bearer ${SIDECAR_KEY}`);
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
    expect(laya).toMatchObject({ lane: "eval-cpu", available: true, attestation: { gguf_file: "Laya-Q8_0.gguf" } });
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

  it("leaves out the build headers when the attestation changed while the call ran", async () => {
    const key = mintKey({ alias: `gen-${randomUUID()}`, tier: "guest", modelAllowList: ["laya"], creditLimit: 100000 }, DEFAULTS);
    const path = join(attestationDir, "laya.json");
    const { readFileSync } = await import("node:fs");
    const original = readFileSync(path, "utf8");
    evalHold = (res) => {
      // An upgrade replaced the attestation while this (old) generation was answering.
      writeFileSync(join(attestationDir, ".tmp"), original.replace("ac6a51fd", "00000000"), { mode: 0o644 });
      chmodSync(join(attestationDir, ".tmp"), 0o644);
      renameSync(join(attestationDir, ".tmp"), path);
      decisionAnswer(res);
    };
    try {
      const res = await decide(key.plaintextKey, "laya");
      expect(res.status).toBe(200);
      expect(res.headers.get("x-gille-model")).toBe("laya");
      expect(res.headers.get("x-gille-model-sha256")).toBeNull();
      expect(res.headers.get("x-gille-runtime-commit")).toBeNull();
    } finally {
      evalHold = null;
      writeFileSync(join(attestationDir, ".tmp"), original, { mode: 0o644 });
      chmodSync(join(attestationDir, ".tmp"), 0o644);
      renameSync(join(attestationDir, ".tmp"), path);
    }
  });

  it("says a stopped sidecar is down, in the model list and in every answer, also through Cloudflare", async () => {
    const key = mintKey({ alias: `gone-${randomUUID()}`, tier: "guest", modelAllowList: ["laya"], creditLimit: 100000 }, DEFAULTS);
    await new Promise<void>((r) => evalSidecar2.close(() => r()));
    try {
      // More calls than the failure cooldown allows: the reason must not turn into "try again later".
      for (let i = 0; i < 5; i++) {
        const res = await decide(key.plaintextKey, "laya");
        expect(res.status).toBe(502);
        expect(((await res.json()) as any).error).toMatchObject({ code: "upstream_unavailable", message: expect.stringContaining("not running") });
      }
      const viaCloudflare = await decide(key.plaintextKey, "laya", { "cf-ray": "test" });
      expect(viaCloudflare.status).toBe(503);
      expect(viaCloudflare.headers.get("x-gille-status")).toBe("502");
      expect(((await viaCloudflare.json()) as any).error.code).toBe("upstream_unavailable");
      const models = await (await fetch(url("/v1/models"), { headers: { authorization: `Bearer ${key.plaintextKey}` } })).json() as { data: Array<Record<string, any>> };
      expect(models.data.find((m) => m["id"] === "laya")).toMatchObject({ available: false });
      // While the owner restarts it in an exclusive window, waiting does help.
      const admin = { "content-type": "application/json", authorization: "Bearer admin-static-key" };
      const fence = (body: object) => fetch(url("/admin/maintenance"), { method: "POST", headers: admin, body: JSON.stringify(body) });
      expect((await fence({ on: true, mode: "exclusive", ttlSeconds: 60 })).status).toBe(200);
      try {
        const fenced = await decide(key.plaintextKey, "laya");
        expect(fenced.status).toBe(503);
        expect(fenced.headers.get("retry-after")).not.toBeNull();
        expect(((await fenced.json()) as any).error.code).toBe("server_busy");
      } finally {
        await fence({ on: false });
      }
    } finally {
      await listenSocket(evalSidecar2, join(socketDir, "laya", "llama.sock"));
    }
  });

  it("refuses without dispatch when the sidecar key is missing (fail closed)", async () => {
    const key = mintKey({ alias: `nokey-${randomUUID()}`, tier: "guest", modelAllowList: ["laya"], creditLimit: 100000 }, DEFAULTS);
    renameSync(join(keyDir, "laya.key"), join(keyDir, "laya.key.off"));
    try {
      const res = await decide(key.plaintextKey, "laya");
      expect(res.status).toBe(502);
      expect(evalCalls).toBe(0);
      expect(lastEvalAuth).toBeUndefined();
    } finally {
      renameSync(join(keyDir, "laya.key.off"), join(keyDir, "laya.key"));
    }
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

describe("CPU eval lane sidecars across a reboot (INFER-803)", () => {
  const read = (file: string): string => readFileSync(new URL(`../deploy/eval-cpu/${file}`, import.meta.url), "utf8");

  it("starts at boot and holds the gateway until it answers, but never restarts itself", () => {
    const unit = read("gille-eval-cpu@.service").split("\n");
    expect(unit).toContain("WantedBy=multi-user.target");
    expect(unit).toContain("Before=home-gateway.service");
    expect(unit).toContain("Restart=no");
    expect(unit.some((line) => line.startsWith("ExecStartPost=/usr/bin/timeout 60 ") && line.includes("/health"))).toBe(true);
  });

  // "static" is what a unit installed before INFER-803 reports, and is-enabled exits 0 for it: the
  // first upgrade on a live host must not mistake it for enabled.
  it.each([["enabled", 0, true], ["enabled-runtime", 0, true], ["static", 0, false], ["disabled", 1, false], ["not-found", 4, false]] as const)(
    "reads the boot state %s (exit %i) as starts at boot = %s", (state, code, expected) => {
      const helper = read("install.sh").split("\n").find((line) => line.startsWith("starts_at_boot()"));
      const run = spawnSync("bash", ["-c", `set -euo pipefail\nsystemctl() { echo ${state}; return ${code}; }\n${helper}\nif starts_at_boot x; then echo yes; else echo no; fi`], { encoding: "utf8" });
      expect(run.stdout.trim()).toBe(expected ? "yes" : "no");
    });

  describe("start-check", () => {
    const GIB = 1048576;
    const check = (opts: { gateway?: string; attested?: boolean; freeGib?: number; instances?: number; permitMs?: number }) => {
      const dir = mkdtempSync(join(tmpdir(), "eval-start-check-"));
      for (const sub of ["permits", "etc", "att", "bin"]) mkdirSync(join(dir, sub));
      for (let i = 0; i < (opts.instances ?? 2); i++) writeFileSync(join(dir, "etc", `m${i}.env`), "");
      if (opts.attested ?? true) writeFileSync(join(dir, "att", "laya.json"), "{}");
      if (opts.permitMs !== undefined) writeFileSync(join(dir, "permits", "laya"), `${Date.now() + opts.permitMs}\n`);
      writeFileSync(join(dir, "meminfo"), `MemAvailable: ${((opts.freeGib ?? 100) + 1) * GIB} kB\nCmaFree: ${GIB} kB\n`);
      writeFileSync(join(dir, "bin", "systemctl"), `#!/bin/sh\necho "${opts.gateway ?? "inactive"}"\n`, { mode: 0o755 });
      const script = read("start-check.sh")
        .replace(/^PERMITS=.*$/m, `PERMITS=${dir}/permits`).replace(/^ETC=.*$/m, `ETC=${dir}/etc`)
        .replace(/^ATT=.*$/m, `ATT=${dir}/att`).replace(/^MEMINFO=.*$/m, `MEMINFO=${dir}/meminfo`);
      const run = spawnSync("bash", ["-c", script, "start-check", "laya"], { encoding: "utf8", env: { PATH: `${dir}/bin:${process.env["PATH"]}` } });
      return { ok: run.status === 0, why: run.stderr };
    };

    it("lets an attested instance load at boot, before the gateway runs", () => {
      expect(check({})).toEqual({ ok: true, why: "" });
      expect(check({ freeGib: 22 }).ok).toBe(true);
    });

    it.each([
      ["the gateway already serves", { gateway: "active" }, "gateway is active"],
      ["the gateway is starting", { gateway: "activating" }, "gateway is activating"],
      ["the gateway's state is unknown", { gateway: "" }, "unknown state"],
      ["it is not attested", { attested: false }, "no attestation"],
      ["memory is short for all instances together", { freeGib: 21 }, "only 21 GiB"],
      ["the installer's permit has ended", { gateway: "active", permitMs: -1000 }, "gateway is active"],
    ])("refuses when %s", (_label, opts, why) => {
      const out = check(opts);
      expect(out.ok).toBe(false);
      expect(out.why).toContain(why);
    });

    it("lets install.sh add load inside its window, beside a fenced gateway", () => {
      expect(check({ gateway: "active", attested: false, permitMs: 60_000 }).ok).toBe(true);
    });

    it("is what the unit runs, with the unit's own memory cap", () => {
      const unit = read("gille-eval-cpu@.service").split("\n");
      expect(unit).toContain("ExecCondition=+/opt/gille-inference/eval-cpu/start-check %i");
      expect(unit).toContain("MemoryMax=6G");
      expect(read("start-check.sh")).toContain("\nINSTANCE_GIB=6\n");
    });
  });

  it("is enabled only once attested, and disabled before a new run, on failure and on removal", () => {
    const script = read("install.sh");
    const add = script.slice(script.indexOf("\nadd)"), script.indexOf("\nremove)"));
    expect(add.slice(add.indexOf("  fail() {"), add.indexOf("  set -E\n"))).toContain('systemctl disable "$unit"');
    const run = add.slice(add.indexOf("  ARMED=1\n"));
    const order = ['systemctl disable "$unit"', 'systemctl restart "$unit"', "returned no noul probability",
      "an OOM kill happened during start", 'mv -f "$tmp" "$ATT/$id.json"', 'systemctl enable "$unit"', "trap - ERR TERM INT HUP"];
    const at = order.map((step) => run.indexOf(step));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(script.slice(script.indexOf("\nremove)"))).toContain('systemctl disable "gille-eval-cpu@$id"');
  });
});
