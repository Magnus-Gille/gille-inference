import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, initDb } from "../src/db.js";
import { resetConfig } from "../src/homeserver/config.js";

// A .env in the working directory could point this test at a real backend.
vi.mock("../src/env.js", () => ({ loadEnv: () => undefined }));
// The real client would pause the job queue of a host that runs m5-jobd.
vi.mock("../src/homeserver/job-window-hold.js", async (original) => ({
  ...await original<typeof import("../src/homeserver/job-window-hold.js")>(),
  SocketJobWindowHold: class { async hold() { return null; } async release() {} },
}));

/**
 * INFER-698 with the gateway's real window wiring: its own /running reader and GPU lease.
 * The stub behaves as llama-swap v227, v242 and v262 were observed to: once a swap has begun it is
 * finished although the client is gone, and until the new model starts only the evicted one shows.
 */
const STOP_MS = 700;
const GAP_MS = 300;
const START_MS = 700;

let upstream: Server;
let swapBegan: number | null = null;
let chatReceived!: () => void;
const chatSeen = new Promise<void>((resolve) => { chatReceived = resolve; });
let port = 0;
let stop: (() => Promise<void>) | null = null;
let ownerKey = "";
let dir = "";
const previousEnv = { ...process.env };

function residency(): Array<{ model: string; state: string }> {
  if (swapBegan === null) return [{ model: "a", state: "ready" }];
  const t = Date.now() - swapBegan;
  if (t < STOP_MS) return [{ model: "a", state: "stopping" }];
  if (t < STOP_MS + GAP_MS) return [];
  return [{ model: "b", state: t < STOP_MS + GAP_MS + START_MS ? "starting" : "ready" }];
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "hs-abandoned-start-"));
  initDb(join(dir, "test.db"));
  upstream = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/v1/chat/completions") {
        swapBegan = Date.now();
        chatReceived();
        return; // never answered: the client leaves first
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/running" ? { running: residency() } : { data: [{ id: "a" }, { id: "b" }] }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  Object.assign(process.env, {
    LMSTUDIO_BASE_URL: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`,
    HOMESERVER_BACKEND: "llamaswap",
    HOMESERVER_HOST: "127.0.0.1",
    HOMESERVER_PORT: "0",
    HOMESERVER_GPU_LEASE_DIR: join(dir, "leases"),
    // Never the host's own GPU lock or code-loop workroot.
    HOMESERVER_GPU_LOCK_FILE: join(dir, "gpu.flock"),
    HOMESERVER_CODE_LOOP: "off",
  });
  for (const key of ["LLAMASWAP_BASE_URL", "HOMESERVER_API_KEYS", "HOMESERVER_ADMIN_API_KEYS", "HOMESERVER_MAINTENANCE_MODE",
    "HOMESERVER_STARTUP_EXCLUSIVE_UNTIL", "HOMESERVER_HOST_MEMORY_ADMISSION", "HOMESERVER_HOST_MEMORY_JOB_ENFORCE"]) delete process.env[key];
  resetConfig();
  const { mintKey } = await import("../src/homeserver/keystore.js");
  ownerKey = mintKey({ alias: "abandoned-start", tier: "owner", scope: "admin" }, { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 }).plaintextKey;
  const handle = await (await import("../src/homeserver/gateway.js")).startGateway();
  port = handle.port;
  stop = handle.stop;
});

afterAll(async () => {
  await stop?.();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  resetConfig();
});

const post = (path: string, body: unknown, signal?: AbortSignal): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`, {
  method: "POST",
  headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
  body: JSON.stringify(body),
  ...(signal ? { signal } : {}),
});

describe("a model start whose client has left (INFER-698)", () => {
  it("keeps the exclusive window closed until the start has finished", async () => {
    const client = new AbortController();
    const call = post("/v1/chat/completions", { model: "b", messages: [{ role: "user", content: "hi" }] }, client.signal);
    call.catch(() => undefined);
    await chatSeen;
    client.abort();
    await expect(call).rejects.toThrow();

    const opened = await post("/admin/maintenance/window", { action: "open", ttlSeconds: 60, drainTimeoutSeconds: 20 });
    expect(opened.status).toBe(201);
    const { token, evidence } = await opened.json() as { token: string; evidence: { runningModels: unknown } };
    expect(evidence.runningModels).toEqual([{ model: "b", state: "ready", ttlSeconds: null }]);
    expect((await post("/admin/maintenance/window", { action: "close", token })).status).toBe(200);
  }, 15_000);
});
