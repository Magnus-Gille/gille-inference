import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { createServer, request, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";

const operator = vi.hoisted(() => ({ port: 0 }));
const recoveryFixture = vi.hoisted(() => {
  const state = {
    fenced: false,
    witness: null as string | null,
    duringHealth: undefined as (() => void) | undefined,
  };
  const bootId = "12345678-1234-4234-8234-123456789abc";
  const runId = "a".repeat(32);
  const deadlineNs = "1700000000000";
  const leaseDigest = "b".repeat(64);
  const closedGpuRecoveryWitness = vi.fn((expected: { bootId: string; runId: string; deadlineNs: string }) => {
    if (expected.bootId !== bootId || expected.runId !== runId || expected.deadlineNs !== deadlineNs) return null;
    return state.witness;
  });
  return {
    state,
    bootId,
    runId,
    deadlineNs,
    leaseDigest,
    isGpuRecoveryFenced: vi.fn(() => state.fenced),
    closedGpuRecoveryWitness,
  };
});
vi.mock("../src/homeserver/krutrok-operator-socket.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/homeserver/krutrok-operator-socket.js")>();
  return {
    ...actual,
    // Preserve the private dispatch path without provisioning a real root-owned socket.
    listenOnKrutrokOperatorSocket: async (server: Server) => {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      operator.port = (server.address() as { port: number }).port;
    },
  };
});
vi.mock("../src/homeserver/gpu-recovery-fence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/homeserver/gpu-recovery-fence.js")>();
  return { ...actual, isGpuRecoveryFenced: recoveryFixture.isGpuRecoveryFenced,
    closedGpuRecoveryWitness: recoveryFixture.closedGpuRecoveryWitness };
});

const FIXTURE_LEASE_DIGEST = "b".repeat(64);

/**
 * Integration coverage for bench/maintenance mode (#108) over the live gateway:
 *   • /admin/maintenance is admin-gated (guest → 403) and returns the status schema.
 *   • POST validates the body — missing / non-boolean / a bare JSON `null` all → 400 (not 500).
 *   • Toggling {on:true} makes a GUEST /v1/chat/completions return 503 server_busy with the
 *     configured Retry-After, while an OWNER request is still served; {on:false} restores guests.
 * Runs in its own process (vitest isolates files), with its own DB + env + module graph.
 */

let upstream: Server;
let upstreamPort = 0;

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });
  });
  return new Promise((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      upstreamPort = (upstream.address() as { port: number }).port;
      resolve();
    })
  );
}

const RETRY_AFTER = 17; // distinctive value so the header assertion is unambiguous
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let ownerKey = "";
let guestKey = "";
let windowLeaseReleases = 0;
let probeOomKills: number | null = 0;
let gpuLeaseDir = "";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-maint-test-"));
  gpuLeaseDir = join(dir, "leases");
  mkdirSync(gpuLeaseDir, { mode: 0o700 });
  initDb(join(dir, "test.db"));
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_KRUTROK_OPERATOR_SOCKET"] = "on";
  process.env["HOMESERVER_GPU_LEASE_DIR"] = gpuLeaseDir;
  process.env["HOMESERVER_MAX_INFLIGHT"] = "2";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "1000";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000000";
  process.env["HOMESERVER_MAINTENANCE_RETRY_AFTER_S"] = String(RETRY_AFTER);
  // Boot with maintenance OFF; the tests engage it at runtime via the admin route.
  delete process.env["HOMESERVER_MAINTENANCE_MODE"];
  delete process.env["HOMESERVER_API_KEYS"];
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];
  delete process.env["HOMESERVER_IMAGE_URL"];

  const ks = await import("../src/homeserver/keystore.js");
  const defs = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };
  ownerKey = ks.mintKey({ alias: "maint-owner", tier: "owner", scope: "admin" }, defs).plaintextKey;
  // Guest needs the model on its allow-list to be served when maintenance is off.
  guestKey = ks.mintKey({ alias: "maint-guest", tier: "guest", modelAllowList: ["m1"] }, defs).plaintextKey;

  const gw = await import("../src/homeserver/gateway.js");
  const handle = await gw.startGateway({
    hostMemoryAdmissionDependencies: {
      getRunning: async () => [{ model: "m1", state: "ready", ttlSeconds: 30 }],
      readOomKillCount: async () => {
        const mutation = recoveryFixture.state.duringHealth;
        recoveryFixture.state.duringHealth = undefined;
        mutation?.();
        return probeOomKills;
      },
    },
    maintenanceWindowDependencies: {
      acquireLease: async () => ({
        release: async () => { windowLeaseReleases++; },
        isHeld: async () => true,
        readRecoveryDigest: async () => FIXTURE_LEASE_DIGEST,
      }),
      observeRunning: async () => [{ model: "m1", state: "ready", ttlSeconds: 30 }],
    },
  });
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => upstream.close(() => r()));
});

function url(path: string): string {
  return `http://127.0.0.1:${gatewayPort}${path}`;
}
function auth(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}`, "content-type": "application/json" };
}
function chat(key: string): Promise<Response> {
  return fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: auth(key),
    body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
  });
}
async function setMaintenance(key: string, on: boolean): Promise<Response> {
  return fetch(url("/admin/maintenance"), {
    method: "POST",
    headers: auth(key),
    body: JSON.stringify({ on }),
  });
}

describe("/admin/maintenance — admin gating + body validation (#108)", () => {
  afterAll(async () => {
    await setMaintenance(ownerKey, false); // leave the box un-reserved for sibling describes
  });

  it("GET as a guest is 403 (admin-only)", async () => {
    const res = await fetch(url("/admin/maintenance"), { method: "GET", headers: auth(guestKey) });
    expect(res.status).toBe(403);
  });

  it("POST as a guest is 403 (admin-only)", async () => {
    const res = await setMaintenance(guestKey, true);
    expect(res.status).toBe(403);
  });

  it("GET as owner returns the status schema, maintenance:false at boot", async () => {
    const res = await fetch(url("/admin/maintenance"), { method: "GET", headers: auth(ownerKey) });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { maintenance: boolean; maxInflight: number };
    expect(j.maintenance).toBe(false);
    expect(typeof j.maxInflight).toBe("number");
  });

  it("POST {on:true} as owner flips it on and echoes the new state", async () => {
    const res = await setMaintenance(ownerKey, true);
    expect(res.status).toBe(200);
    const j = (await res.json()) as { maintenance: boolean };
    expect(j.maintenance).toBe(true);
    await setMaintenance(ownerKey, false);
  });

  for (const [label, body] of [
    ["missing on", "{}"],
    ["non-boolean on", '{"on":"yes"}'],
    ["a bare null body", "null"],
    ["a JSON array body", "[1,2]"],
  ] as const) {
    it(`POST with ${label} → 400 (never a 500)`, async () => {
      const res = await fetch(url("/admin/maintenance"), {
        method: "POST",
        headers: auth(ownerKey),
        body,
      });
      expect(res.status).toBe(400);
      const j = (await res.json()) as { error: { code: string } };
      expect(j.error.code).toBe("invalid_request_error");
    });
  }
});

describe("maintenance mode gates guest traffic on the live route (#108)", () => {
  afterAll(async () => {
    await setMaintenance(ownerKey, false);
  });

  it("guest chat is served when maintenance is off", async () => {
    await setMaintenance(ownerKey, false);
    const res = await chat(guestKey);
    expect(res.status).toBe(200);
  });

  it("guest chat is 503 server_busy with the configured Retry-After when on; owner still served", async () => {
    await setMaintenance(ownerKey, true);

    const g = await chat(guestKey);
    expect(g.status).toBe(503);
    expect(g.headers.get("retry-after")).toBe(String(RETRY_AFTER));
    const gj = (await g.json()) as { error: { code: string } };
    expect(gj.error.code).toBe("server_busy");

    const o = await chat(ownerKey);
    expect(o.status).toBe(200); // owners are never blocked by maintenance

    await setMaintenance(ownerKey, false);
    const again = await chat(guestKey);
    expect(again.status).toBe(200); // toggling off restores guest service
  });
});

describe("exclusive maintenance fences every inference lane (#196)", () => {
  afterAll(async () => {
    await setMaintenance(ownerKey, false);
  });

  it("requires a bounded TTL for exclusive mode", async () => {
    const res = await fetch(url("/admin/maintenance"), {
      method: "POST",
      headers: auth(ownerKey),
      body: JSON.stringify({ on: true, mode: "exclusive" }),
    });
    expect(res.status).toBe(400);
  });

  it("blocks owner and guest, reports the actual mode, then restores both", async () => {
    const engaged = await fetch(url("/admin/maintenance"), {
      method: "POST",
      headers: auth(ownerKey),
      body: JSON.stringify({ on: true, mode: "exclusive", ttlSeconds: 60 }),
    });
    expect(engaged.status).toBe(200);
    expect(await engaged.json()).toMatchObject({ maintenance: true, mode: "exclusive" });

    expect((await chat(ownerKey)).status).toBe(503);
    expect((await chat(guestKey)).status).toBe(503);

    const restored = await setMaintenance(ownerKey, false);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ maintenance: false, mode: "off" });
    expect((await chat(ownerKey)).status).toBe(200);
    expect((await chat(guestKey)).status).toBe(200);
  });
});

describe("repository-owned exclusive window API couples the fence to the GPU lease (#196)", () => {
  it("opens only after lease + stable residency and closes with the opaque token", async () => {
    const opened = await fetch(url("/admin/maintenance/window"), {
      method: "POST",
      headers: auth(ownerKey),
      body: JSON.stringify({ action: "open", ttlSeconds: 60, drainTimeoutSeconds: 2 }),
    });
    expect(opened.status).toBe(201);
    const body = await opened.json() as { token: string; evidence: { mode: string } };
    expect(body.token.length).toBeGreaterThan(0);
    expect(body.evidence.mode).toBe("exclusive");
    expect((await chat(ownerKey)).status).toBe(503);
    expect((await chat(guestKey)).status).toBe(503);

    const bypass = await setMaintenance(ownerKey, false);
    expect(bypass.status).toBe(503);
    expect((await chat(ownerKey)).status).toBe(503);

    const status = await fetch(url("/admin/maintenance/window"), {
      method: "GET",
      headers: auth(ownerKey),
    });
    const statusBody = await status.json() as Record<string, unknown>;
    expect(statusBody.active).toBe(true);
    expect(JSON.stringify(statusBody)).not.toContain(body.token);

    const closed = await fetch(url("/admin/maintenance/window"), {
      method: "POST",
      headers: auth(ownerKey),
      body: JSON.stringify({ action: "close", token: body.token }),
    });
    expect(closed.status).toBe(200);
    expect(windowLeaseReleases).toBeGreaterThan(0);
    expect((await chat(ownerKey)).status).toBe(200);
    expect((await chat(guestKey)).status).toBe(200);
  });

  it("restricts verification to the admin and the exact active window token", async () => {
    const request = (key: string, body: Record<string, unknown>) => fetch(url("/admin/maintenance/window"), {
      method: "POST", headers: auth(key), body: JSON.stringify(body),
    });
    const opened = await request(ownerKey, { action: "open", ttlSeconds: 60, drainTimeoutSeconds: 2 });
    expect(opened.status).toBe(201);
    const { token, evidence } = await opened.json() as { token: string; evidence: unknown };
    try {
      expect((await request(guestKey, { action: "verify", token })).status).toBe(403);
      expect((await request(ownerKey, { action: "verify", token: "foreign-token" })).status).toBe(403);
      const verified = await request(ownerKey, { action: "verify", token });
      expect(verified.status).toBe(200);
      expect(await verified.json()).toEqual({ verified: true, evidence });
      expect((await request(guestKey, { action: "verify", token, probeHealth: true })).status).toBe(403);
      expect((await request(ownerKey, { action: "verify", token: "foreign-token", probeHealth: true })).status).toBe(403);
      const protectedProof = await request(ownerKey, { action: "verify", token, probeHealth: true });
      expect(protectedProof.status).toBe(200);
      expect(await protectedProof.json()).toEqual({
        verified: true, evidence, probeHealth: { residentModels: ["m1"], oomKills: 0, imageModels: null },
      });
      expect(operator.port).toBeGreaterThan(0);
      const operatorProof = (key: string, windowToken: string) => fetch(
        `http://127.0.0.1:${operator.port}/admin/maintenance/window`, {
          method: "POST", headers: auth(key),
          body: JSON.stringify({ action: "verify", token: windowToken, probeHealth: true }),
        },
      );
      expect((await operatorProof(guestKey, token)).status).toBe(403);
      expect((await operatorProof(ownerKey, "foreign-token")).status).toBe(403);
      const bound = await operatorProof(ownerKey, token);
      expect(bound.status).toBe(200);
      expect(await bound.json()).toEqual({
        verified: true, evidence, probeHealth: { residentModels: ["m1"], oomKills: 0, imageModels: null },
        leaseDigest: FIXTURE_LEASE_DIGEST,
      });
      probeOomKills = null;
      const unavailable = await request(ownerKey, { action: "verify", token, probeHealth: true });
      expect(unavailable.status).toBe(503);
    } finally {
      probeOomKills = 0;
      await request(ownerKey, { action: "close", token });
    }
    expect((await request(ownerKey, { action: "verify", token })).status).toBe(403);
  });

  it("returns fresh protected evidence after an authenticated owned close", async () => {
    const windowRequest = (key: string, body: Record<string, unknown>) => fetch(url("/admin/maintenance/window"), {
      method: "POST", headers: auth(key), body: JSON.stringify(body),
    });
    const opened = await windowRequest(ownerKey, { action: "open", ttlSeconds: 60, drainTimeoutSeconds: 2 });
    expect(opened.status).toBe(201);
    const { token } = await opened.json() as { token: string };
    const close = { action: "close", token, probeHealth: true };
    expect((await windowRequest(guestKey, close)).status).toBe(403);
    expect((await windowRequest(ownerKey, { ...close, token: "foreign-token" })).status).toBe(403);
    const retired = await windowRequest(ownerKey, close);
    expect(retired.status).toBe(200);
    expect(await retired.json()).toEqual({
      restored: true, active: false, probeHealth: { residentModels: ["m1"], oomKills: 0, imageModels: null },
    });
    expect((await windowRequest(ownerKey, close)).status).toBe(403);
  });

  it("keeps the managed fence when an earlier legacy toggle finishes later", async () => {
    const body = JSON.stringify({ on: false });
    const legacy = request(url("/admin/maintenance"), {
      method: "POST",
      headers: { ...auth(ownerKey), expect: "100-continue", "content-length": Buffer.byteLength(body) },
    });
    try {
      const continued = once(legacy, "continue");
      legacy.flushHeaders();
      await continued;
      const opened = await fetch(url("/admin/maintenance/window"), {
        method: "POST", headers: auth(ownerKey),
        body: JSON.stringify({ action: "open", ttlSeconds: 60, drainTimeoutSeconds: 2 }),
      });
      expect(opened.status).toBe(201);
      const { token } = await opened.json() as { token: string };
      try {
        const finished = once(legacy, "response") as Promise<[IncomingMessage]>;
        legacy.end(body);
        const [response] = await finished;
        response.resume();
        expect(response.statusCode).toBe(503);
        expect((await chat(ownerKey)).status).toBe(503);
        expect((await chat(guestKey)).status).toBe(503);
      } finally {
        await fetch(url("/admin/maintenance/window"), {
          method: "POST", headers: auth(ownerKey), body: JSON.stringify({ action: "close", token }),
        });
      }
    } finally {
      legacy.destroy();
    }
  });

  it("fails closed for a wrong release token", async () => {
    const opened = await fetch(url("/admin/maintenance/window"), {
      method: "POST",
      headers: auth(ownerKey),
      body: JSON.stringify({ action: "open", ttlSeconds: 60, drainTimeoutSeconds: 2 }),
    });
    const body = await opened.json() as { token: string };
    const refused = await fetch(url("/admin/maintenance/window"), {
      method: "POST",
      headers: auth(ownerKey),
      body: JSON.stringify({ action: "close", token: "wrong" }),
    });
    expect(refused.status).toBe(403);
    expect((await chat(ownerKey)).status).toBe(503);
    await fetch(url("/admin/maintenance/window"), {
      method: "POST",
      headers: auth(ownerKey),
      body: JSON.stringify({ action: "close", token: body.token }),
    });
  });
});

// #105 follow-up: an unattended evaluation job may engage maintenance mode around
// an ephemeral GPU test window via this exact HTTP route. ttlSeconds is the crash-safety net —
// if the job dies before it can POST {on:false}, guests must not stay locked out forever.
describe("/admin/maintenance ttlSeconds — auto-expiry safety net (#105)", () => {
  afterAll(async () => {
    await setMaintenance(ownerKey, false);
  });

  async function setMaintenanceWithTtl(key: string, on: boolean, ttlSeconds: number): Promise<Response> {
    return fetch(url("/admin/maintenance"), {
      method: "POST",
      headers: auth(key),
      body: JSON.stringify({ on, ttlSeconds }),
    });
  }

  it("accepts ttlSeconds and echoes maintenance:true immediately", async () => {
    const res = await setMaintenanceWithTtl(ownerKey, true, 60);
    expect(res.status).toBe(200);
    const j = (await res.json()) as { maintenance: boolean };
    expect(j.maintenance).toBe(true);
    await setMaintenance(ownerKey, false);
  });

  for (const bad of [-1, 0, NaN, Infinity, "60"]) {
    it(`rejects an invalid ttlSeconds (${String(bad)}) with 400, never a 500`, async () => {
      const res = await fetch(url("/admin/maintenance"), {
        method: "POST",
        headers: auth(ownerKey),
        body: JSON.stringify({ on: true, ttlSeconds: bad }),
      });
      expect(res.status).toBe(400);
      const j = (await res.json()) as { error: { code: string } };
      expect(j.error.code).toBe("invalid_request_error");
    });
  }

  it("self-expires and lets guest traffic back in with NO further calls (simulated crashed job)", async () => {
    await setMaintenanceWithTtl(ownerKey, true, 0.05); // 50ms — deliberately never turned off again

    const blocked = await chat(guestKey);
    expect(blocked.status).toBe(503);

    await new Promise((r) => setTimeout(r, 150));

    const recovered = await chat(guestKey);
    expect(recovered.status).toBe(200);
  });

  // A caller that mirrors the same JSON shape for both on/off calls (e.g. always includes
  // ttlSeconds) must not get spuriously rejected turning maintenance OFF — ttlSeconds is
  // provably irrelevant when on:false (admission.ts discards it), so validating it here would
  // reject a semantically-valid request for no reason.
  for (const irrelevant of [0, -1, NaN, "60"]) {
    it(`ignores an invalid ttlSeconds (${String(irrelevant)}) when on:false — never 400s`, async () => {
      const res = await setMaintenanceWithTtl(ownerKey, false, irrelevant as number);
      expect(res.status).toBe(200);
      const j = (await res.json()) as { maintenance: boolean };
      expect(j.maintenance).toBe(false);
    });
  }
});

function recoveryRequest(key: string, privateListener: boolean, body: Record<string, unknown>): Promise<Response> {
  const endpoint = privateListener
    ? `http://127.0.0.1:${operator.port}/admin/maintenance/window`
    : url("/admin/maintenance/window");
  return fetch(endpoint, { method: "POST", headers: auth(key), body: JSON.stringify(body) });
}

function recoveryBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "observe-recovery",
    bootId: recoveryFixture.bootId,
    runId: recoveryFixture.runId,
    deadlineNs: recoveryFixture.deadlineNs,
    leaseDigest: recoveryFixture.leaseDigest,
    ...overrides,
  };
}

function resetRecoveryFixture(): void {
  rmSync(join(gpuLeaseDir, ".holder"), { recursive: true, force: true });
  recoveryFixture.state.fenced = true;
  recoveryFixture.state.witness = recoveryFixture.leaseDigest;
  recoveryFixture.state.duringHealth = undefined;
}

const MATCHING_OWNER_ID = "12345678-1234-4234-8234-123456789abc";
const FOREIGN_OWNER_ID = "87654321-4321-4321-8432-cba987654321";
function leaseDigest(id: string, pid: number): string {
  const lock = lstatSync(join(gpuLeaseDir, ".holder"));
  return createHash("sha256")
    .update(JSON.stringify(["gpu-lease-recovery-v1", id, pid, lock.dev, lock.ino]), "ascii")
    .digest("hex");
}

function confirmRecoveryMutex(id = MATCHING_OWNER_ID, pid = process.pid): string {
  mkdirSync(join(gpuLeaseDir, ".holder"), { mode: 0o700 });
  writeFileSync(join(gpuLeaseDir, ".holder", "owner.json"), JSON.stringify({
    id,
    pid,
    heartbeatAt: Date.now(),
    host: "fixture",
  }), { mode: 0o600 });
  return leaseDigest(id, pid);
}

describe("operator-only recovery observation", () => {
  afterEach(() => {
    recoveryFixture.state.fenced = false;
    recoveryFixture.state.witness = null;
    recoveryFixture.state.duringHealth = undefined;
    rmSync(join(gpuLeaseDir, ".holder"), { recursive: true, force: true });
  });

  it("returns an uncached positive observation for an absent mutex", async () => {
    resetRecoveryFixture();
    const response = await recoveryRequest(ownerKey, true, recoveryBody());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      observed: true,
      bootId: recoveryFixture.bootId,
      runId: recoveryFixture.runId,
      deadlineNs: recoveryFixture.deadlineNs,
      leaseDigest: recoveryFixture.leaseDigest,
      mutexState: "absent",
      probeHealth: { residentModels: ["m1"], imageModels: null, oomKills: 0 },
    });
    expect(existsSync(join(gpuLeaseDir, ".holder"))).toBe(false);
  });

  it("attests the approved queue inode only through the private owner channel", async () => {
    resetRecoveryFixture();
    const queue = lstatSync(gpuLeaseDir);
    const leaseRootDigest = createHash("sha256")
      .update(JSON.stringify(["gpu-lease-root-v1", queue.dev, queue.ino]), "ascii").digest("hex");
    const request = recoveryBody({ action: "observe-quarantine", leaseRootDigest });
    expect((await recoveryRequest(ownerKey, false, request)).status).toBe(403);
    expect((await recoveryRequest(guestKey, true, request)).status).toBe(403);
    expect((await recoveryRequest(ownerKey, true, { ...request, leaseRootDigest: "a".repeat(64) })).status).toBe(503);
    expect((await recoveryRequest(ownerKey, true, recoveryBody({ action: "observe-quarantine" }))).status).toBe(400);
    const response = await recoveryRequest(ownerKey, true, request);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ leaseRootDigest, mutexState: "absent" });
    expect(existsSync(join(gpuLeaseDir, ".holder"))).toBe(false);
  });

  it("confirms a matching mutex without clearing it", async () => {
    resetRecoveryFixture();
    const digest = confirmRecoveryMutex();
    const response = await recoveryRequest(ownerKey, true, recoveryBody({ leaseDigest: digest }));
    expect(response.status).toBe(200);
    expect((await response.json()).mutexState).toBe("matched");
    expect(existsSync(join(gpuLeaseDir, ".holder", "owner.json"))).toBe(true);
  });

  it("allows the action only through the private operator transport and owner auth", async () => {
    resetRecoveryFixture();
    expect((await recoveryRequest(ownerKey, false, recoveryBody())).status).toBe(403);
    expect((await recoveryRequest(guestKey, true, recoveryBody())).status).toBe(403);
    expect((await recoveryRequest(ownerKey, true, recoveryBody())).status).toBe(200);
  });

  it("rejects malformed or extra fields on the private operator route", async () => {
    resetRecoveryFixture();
    expect((await recoveryRequest(ownerKey, true, recoveryBody({ runId: "bad" }))).status).toBe(400);
    expect((await recoveryRequest(ownerKey, true, { ...recoveryBody(), extra: true })).status).toBe(400);
  });

  it("fails closed when the recovery fence is missing or changes during health collection", async () => {
    resetRecoveryFixture();
    recoveryFixture.state.fenced = false;
    expect((await recoveryRequest(ownerKey, true, recoveryBody())).status).toBe(503);

    resetRecoveryFixture();
    recoveryFixture.state.witness = null;
    expect((await recoveryRequest(ownerKey, true, recoveryBody())).status).toBe(503);

    resetRecoveryFixture();
    expect((await recoveryRequest(ownerKey, true, recoveryBody({ runId: "d".repeat(32) }))).status).toBe(503);

    resetRecoveryFixture();
    recoveryFixture.state.duringHealth = () => { recoveryFixture.state.witness = "c".repeat(64); };
    expect((await recoveryRequest(ownerKey, true, recoveryBody())).status).toBe(503);
  });

  it("fails closed when the canonical lease root is replaced during health collection", async () => {
    resetRecoveryFixture();
    const moved = `${gpuLeaseDir}.replaced`;
    rmSync(moved, { recursive: true, force: true });
    recoveryFixture.state.duringHealth = () => {
      renameSync(gpuLeaseDir, moved);
      mkdirSync(gpuLeaseDir, { mode: 0o700 });
    };
    try {
      expect((await recoveryRequest(ownerKey, true, recoveryBody())).status).toBe(503);
    } finally {
      if (existsSync(moved)) {
        rmSync(gpuLeaseDir, { recursive: true, force: true });
        renameSync(moved, gpuLeaseDir);
      }
    }
  });

  it("fails closed for foreign or unknown mutex state", async () => {
    resetRecoveryFixture();
    confirmRecoveryMutex(FOREIGN_OWNER_ID);
    expect((await recoveryRequest(ownerKey, true, recoveryBody({
      leaseDigest: leaseDigest(MATCHING_OWNER_ID, process.pid),
    }))).status).toBe(503);

    resetRecoveryFixture();
    mkdirSync(join(gpuLeaseDir, ".holder"), { mode: 0o700 });
    writeFileSync(join(gpuLeaseDir, ".holder", "owner.json"), "not-json", { mode: 0o600 });
    expect((await recoveryRequest(ownerKey, true, recoveryBody())).status).toBe(503);
  });

  it("refuses observation while an exclusive maintenance window is busy", async () => {
    resetRecoveryFixture();
    const opened = await fetch(url("/admin/maintenance/window"), {
      method: "POST", headers: auth(ownerKey),
      body: JSON.stringify({ action: "open", ttlSeconds: 60, drainTimeoutSeconds: 2 }),
    });
    expect(opened.status).toBe(201);
    const { token } = await opened.json() as { token: string };
    try {
      expect((await recoveryRequest(ownerKey, true, recoveryBody())).status).toBe(503);
    } finally {
      await fetch(url("/admin/maintenance/window"), {
        method: "POST", headers: auth(ownerKey), body: JSON.stringify({ action: "close", token }),
      });
    }
  });
});
