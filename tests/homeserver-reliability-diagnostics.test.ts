import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let backend: Server;
let base: string;
let stop: (() => Promise<void>) | undefined;
let failing: boolean;
let failStatus: number;
let attempts: number;
let now: number;
let admin: string;
let agent: string;
let ownerUnlimited: string;
let guest: string;
let second: string;
let runningState: string | undefined;
/** What the backend's own /slots says; undefined: the running row has no port to ask. */
let slots: unknown;
let slotReads: number;
let runningFails: boolean;
let holdNext: boolean;
let notifyHeld: (() => void) | undefined;
let releaseHeld: (() => void) | undefined;
let db: ReturnType<typeof import("../src/db.js").getDb>;
const limits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 10_000_000, maxParallel: 2 };

beforeEach(async () => {
  vi.resetModules();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  failing = true;
  failStatus = 500;
  attempts = 0;
  runningState = undefined;
  slots = undefined;
  slotReads = 0;
  runningFails = false;
  holdNext = false;
  notifyHeld = undefined;
  releaseHeld = undefined;
  backend = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      if (req.url === "/slots") { slotReads++; res.end(JSON.stringify(slots)); return; }
      if (req.url === "/running" && runningFails) { res.statusCode = 500; res.end("{}"); return; }
      res.end(JSON.stringify(req.url === "/running" ? { running: runningState === undefined ? [] : [
        { model: "fixture-model", state: runningState, cmd: "private-backend-command",
          ...(slots === undefined ? {} : { proxy: `http://127.0.0.1:${(backend.address() as AddressInfo).port}` }) },
      ] } : {
        data: [{ id: "fixture-model" }, { id: "other-model" }],
      }));
      return;
    }
    req.resume();
    req.on("end", () => {
      attempts++;
      const finish = (failed: boolean) => {
        res.statusCode = failed ? failStatus : 200;
        res.end(JSON.stringify(failed ? { error: { message: "private-backend-detail" } } : {
          choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }));
      };
      if (holdNext) {
        holdNext = false;
        releaseHeld = () => finish(false);
        notifyHeld?.();
      } else finish(failing);
    });
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const address = backend.address();
  if (address === null || typeof address === "string") throw new Error("fixture listener missing");
  vi.stubEnv("LMSTUDIO_BASE_URL", `http://127.0.0.1:${address.port}/v1`);
  vi.stubEnv("HOMESERVER_BACKEND", "llamaswap");
  vi.stubEnv("HOMESERVER_HOST", "127.0.0.1");
  vi.stubEnv("HOMESERVER_PORT", "0");
  vi.stubEnv("HOMESERVER_REQUEST_LOG", "on");
  vi.stubEnv("HOMESERVER_ACCESS_LOG", "off");
  vi.stubEnv("HOMESERVER_OWNER_REQUEST_LOG", "off");
  vi.stubEnv("HOMESERVER_API_KEYS", "fixture-legacy");
  vi.stubEnv("HOMESERVER_ADMIN_API_KEYS", "fixture-static-admin");
  vi.stubEnv("HOMESERVER_MONITOR_API_KEYS", "fixture-monitor");
  vi.stubEnv("HOMESERVER_HOST_MEMORY_ADMISSION", "off");
  vi.stubEnv("HOMESERVER_PER_REQUEST_MAX_TOKENS", "12288");
  vi.stubEnv("HOMESERVER_MODEL_MAX_TOKENS", "fixture-model=32768");
  vi.stubEnv("HOMESERVER_OWNER_MAX_TOKENS", "262144");
  const database = await import("../src/db.js");
  db = database.initDb(join(mkdtempSync(join(tmpdir(), "reliability-diagnostics-")), "fixture.db"));
  const { mintKey } = await import("../src/homeserver/keystore.js");
  admin = mintKey({ alias: "fixture-admin", tier: "owner", scope: "admin" }, limits).plaintextKey;
  agent = mintKey({ alias: "fixture-agent", tier: "owner", scope: "agent" }, limits).plaintextKey;
  ownerUnlimited = mintKey({ alias: "fixture-owner-unlimited", tier: "owner", scope: "agent" }, { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 }).plaintextKey;
  guest = mintKey({ alias: "fixture-guest", tier: "guest" }, limits).plaintextKey;
  second = mintKey({ alias: "fixture-second", tier: "owner", scope: "agent" }, limits).plaintextKey;
  const gateway = await (await import("../src/homeserver/gateway.js")).startGateway();
  base = `http://127.0.0.1:${gateway.port}`;
  stop = gateway.stop;
  await (await import("../src/homeserver/catalogue.js")).warmCatalogue();
});

afterEach(async () => {
  releaseHeld?.();
  await stop?.();
  stop = undefined;
  await new Promise<void>((resolve) => backend.close(() => resolve()));
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function chat(key = agent, model = "fixture-model") {
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "synthetic" }], max_tokens: 16 }),
  });
}

async function ask(key = agent) {
  return (await fetch(`${base}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "ask", arguments: { model: "fixture-model", prompt: "synthetic", max_tokens: 16 },
    } }),
  })).json();
}

describe("reliability failure evidence and operator access", () => {
  it("backs off only the failing key/model across HTTP and MCP without another backend attempt", async () => {
    for (let i = 0; i < 3; i++) expect((await ask()).result.isError).toBe(true);
    expect(attempts).toBe(3);
    const blocked = await chat();
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({ error: {
      code: "model_temporarily_unavailable", backoff: {
        scope: "key_model", retry_after_seconds: 30,
        unavailable_until: new Date(now + 30_000).toISOString(),
      },
    } });
    expect(blocked.headers.get("retry-after")).toBe("30");
    expect(attempts).toBe(3);
    expect((await chat(second)).status).toBe(502);
    expect(attempts).toBe(4);
    expect((await chat(agent, "other-model")).status).toBe(502);
    expect(attempts).toBe(5);
    now += 30_001;
    failing = false;
    expect((await chat()).status).toBe(200);
    expect(attempts).toBe(6);
  });

  it("gives an MCP backoff a safe structured reason and logs its own correlation ID", async () => {
    for (let i = 0; i < 3; i++) await chat();
    const result = (await ask()).result;
    expect(result.isError).toBe(true);
    expect(result._meta).toMatchObject({ m5_code: "model_temporarily_unavailable", retryable: true,
      retry_after_seconds: 30, backoff: { scope: "key_model" } });
    expect(result._meta.request_id).toMatch(/^[0-9a-f-]{36}$/);
    const row = db.prepare("SELECT id, alias, error_class, admission FROM request_log WHERE id = ?")
      .get(result._meta.request_id);
    expect(row).toMatchObject({ alias: "fixture-agent", error_class: "model_temporarily_unavailable", admission: "n/a" });
    expect(JSON.stringify(result)).not.toContain("private-backend-detail");
    expect(attempts).toBe(3);
  });

  it("does not share a key-model failure guard between unidentifiable static callers", async () => {
    for (let i = 0; i < 4; i++) expect((await chat("fixture-legacy")).status).toBe(502);
    expect(attempts).toBe(4);
  });

  it("keeps the fixed backoff when an earlier admitted request finishes successfully", async () => {
    const held = new Promise<void>((resolve) => { notifyHeld = resolve; });
    holdNext = true;
    const earlierRequest = chat();
    await held;
    for (let i = 0; i < 3; i++) expect((await ask()).result.isError).toBe(true);
    expect(attempts).toBe(4);
    now += 1_000;
    releaseHeld?.();
    releaseHeld = undefined;
    expect((await earlierRequest).status).toBe(200);
    const blocked = await chat();
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get("retry-after")).toBe("29");
    expect(attempts).toBe(4);
    now += 29_001;
    failing = false;
    expect((await chat()).status).toBe(200);
    expect(attempts).toBe(5);
  });

  it("exposes bounded retained incident rows only to a minted owner-admin", async () => {
    await ask();
    const url = `${base}/ops/incidents?from=${now - 1000}&to=${now}&limit=20`;
    for (const key of [agent, guest, "fixture-monitor", "fixture-static-admin"]) {
      expect((await fetch(url, { headers: { authorization: `Bearer ${key}` } })).status).toBe(403);
    }
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: { authorization: `Bearer ${admin}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ status: "available", coverage: "retained_rows_only", causality: "not_established" });
    expect(body.requests).toContainEqual(expect.objectContaining({ caller_alias: "fixture-agent", route: "/mcp/ask" }));
    expect(JSON.stringify(body)).not.toMatch(/key_hash|private-backend-detail|synthetic/);
  });

  it("rejects malformed or excessive incident windows with a fixed non-reflecting error", async () => {
    for (const query of ["from=private-secret&to=1", "from=0&to=86400001", `from=${now}&to=${now}&limit=501`]) {
      const response = await fetch(`${base}/ops/incidents?${query}`, { headers: { authorization: `Bearer ${admin}` } });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("private-secret");
    }
  });

  it("observes only granted model residency and the caller's limits without implying loadability", async () => {
    const rpc = async (model: string, key = agent) => (await fetch(`${base}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
        name: "model_status", arguments: { model },
      } }),
    })).json();
    const result = (await rpc("fixture-model")).result;
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ model: "fixture-model", residency: "not_resident",
      source: "backend_catalogue_running_snapshot", inference: "not_checked", loadable_now: "unknown",
      swap_cost_ms: null, protected: "unknown", backoff: null,
      occupancy: {
        slot_free: true, slots_max: 2, slots_in_use: 0, queued: 0, maintenance: "off", model_in_flight: 0,
        caller_key_in_flight: 0, caller_key_queued: 0, caller_key_holds_slot: false,
        caller_key_oldest_inflight_ms: null,
      },
      limits: {
        scope: "key",
        rpm: { limit: 1000, window: "60s" },
        max_parallel: 2,
        default_max_output_tokens: 12288,
        max_output_tokens: 32768,
      } });
    const unlimitedRes = (await rpc("fixture-model", ownerUnlimited)).result;
    expect(unlimitedRes.structuredContent.limits).toMatchObject({
      default_max_output_tokens: 12288,
      max_output_tokens: 262144,
    });
    const guestRes = (await rpc("fixture-model", guest)).result;
    expect(guestRes.structuredContent.limits).toMatchObject({
      default_max_output_tokens: 12288,
      max_output_tokens: 32768,
    });
    expect(JSON.stringify(result)).not.toMatch(/fixture-agent|key_hash|private-backend-detail|command/);
    expect((await rpc("ungranted-private-input")).result.isError).toBe(true);
    const shared = (await rpc("fixture-model", "fixture-legacy")).result;
    expect(shared.structuredContent.limits.scope).toBe("shared_static_tier");
    for (const [state, residency] of [["loading", "unknown"], ["ready", "resident"], ["unloading", "unknown"]]) {
      runningState = state;
      const observation = (await rpc("fixture-model")).result;
      expect(observation.structuredContent.residency).toBe(residency);
      expect(observation.structuredContent.loadable_now).toBe("unknown");
      expect(JSON.stringify(observation)).not.toContain("private-backend-command");
    }
    expect(attempts).toBe(0);
  });

  it("says in model_status whether a resident model is working, and never guesses (INFER-376)", async () => {
    const status = async (key = agent, model = "fixture-model") => (await (await fetch(`${base}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "model_status", arguments: { model } } }),
    })).json()).result.structuredContent;
    const observed_at = new Date(now).toISOString();
    const unknown = (reason: string) => ({ state: "unknown", reason, coverage: null, active_count: null, observed_at: null });

    expect(await status()).toMatchObject({ residency: "not_resident", activity: null });

    runningState = "ready";
    slots = [{ id: 0, is_processing: false }];
    expect(await status()).toMatchObject({ residency: "resident", activity: {
      state: "idle", reason: null, coverage: "all_backend_traffic", active_count: 0, observed_at } });

    // Work that bypasses the gateway: its own count is zero, the backend's slot is not.
    slots = [{ id: 0, is_processing: true }, { id: 1, is_processing: false }];
    expect(await status()).toMatchObject({ residency: "resident", occupancy: { model_in_flight: 0 }, activity: {
      state: "active", coverage: "all_backend_traffic", active_count: 1, observed_at } });

    // Another model's status does not read this model's slots, and a guest causes no read at all.
    const before = slotReads;
    expect(await status(agent, "other-model")).toMatchObject({ residency: "not_resident", activity: null });
    expect(await status(guest)).toMatchObject({ residency: "resident", activity: null });
    expect(slotReads).toBe(before);

    slots = { error: "private-backend-detail" };
    expect(await status()).toMatchObject({ residency: "resident", activity: unknown("partial_coverage") });
    runningState = "starting";
    expect(await status()).toMatchObject({ residency: "unknown", activity: unknown("partial_coverage") });
    runningFails = true;
    expect(await status()).toMatchObject({ residency: "unavailable", activity: unknown("partial_coverage") });
    runningFails = false;

    // A request that the gateway has admitted is work, also before the model is loaded.
    runningState = undefined;
    const held = new Promise<void>((resolve) => { notifyHeld = resolve; });
    holdNext = true;
    const request = chat(second);
    await held;
    expect(await status()).toMatchObject({ residency: "not_resident", activity: {
      state: "active", coverage: "gateway_admitted_only", active_count: 1 } });
    releaseHeld?.();
    releaseHeld = undefined;
    await request;
  });

  it("reports content-blind live occupancy in model_status and busy_reason + no-store on HTTP 503 server_busy", async () => {
    const rpc = async (model: string, key = agent) => (await fetch(`${base}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {
        name: "model_status", arguments: { model },
      } }),
    })).json();

    // Hold one of the two GPU slots with `second` on `other-model`.
    const heldOther = new Promise<void>((resolve) => { notifyHeld = resolve; });
    holdNext = true;
    const otherReq = chat(second, "other-model");
    await heldOther;
    const releaseFirst = releaseHeld;
    releaseHeld = undefined;
    let releaseSecond: (() => void) | undefined;
    let secondReq: ReturnType<typeof chat> | undefined;
    try {
      now += 250;

      // `agent` sees that a slot is occupied, without alias, client, or other-model leakage.
      const seenByAgent = (await rpc("fixture-model", agent)).result;
      expect(seenByAgent.isError).toBe(false);
      expect(seenByAgent.structuredContent.occupancy).toEqual({
        slot_free: true,
        slots_max: 2,
        slots_in_use: 1,
        queued: 0,
        maintenance: "off",
        model_in_flight: 0,
        caller_key_in_flight: 0,
        caller_key_queued: 0,
        caller_key_holds_slot: false,
        caller_key_oldest_inflight_ms: null,
      });
      expect(JSON.stringify(seenByAgent)).not.toMatch(/fixture-second|other-model/);

      // Guest never sees global slot counts, owner queue depth, or per-model counts.
      const seenByGuest = (await rpc("fixture-model", guest)).result;
      expect(seenByGuest.isError).toBe(false);
      expect(seenByGuest.structuredContent.occupancy).toEqual({
        slot_free: true,
        slots_max: null,
        slots_in_use: null,
        queued: null,
        maintenance: "off",
        model_in_flight: null,
        caller_key_in_flight: 0,
        caller_key_queued: 0,
        caller_key_holds_slot: false,
        caller_key_oldest_inflight_ms: null,
      });
      expect(JSON.stringify(seenByGuest)).not.toMatch(/fixture-second|other-model/);

      // `second` sees its own slot and age on `other-model`.
      const seenBySecond = (await rpc("other-model", second)).result;
      expect(seenBySecond.structuredContent.occupancy).toEqual({
        slot_free: true,
        slots_max: 2,
        slots_in_use: 1,
        queued: 0,
        maintenance: "off",
        model_in_flight: 1,
        caller_key_in_flight: 1,
        caller_key_queued: 0,
        caller_key_holds_slot: true,
        caller_key_oldest_inflight_ms: 250,
      });

      // Shared static key (guest tier) never sees global or per-key counts.
      const seenByLegacy = (await rpc("fixture-model", "fixture-legacy")).result;
      expect(seenByLegacy.structuredContent.occupancy).toMatchObject({
        slot_free: true,
        slots_max: null,
        slots_in_use: null,
        queued: null,
        model_in_flight: null,
        caller_key_in_flight: 0,
        caller_key_queued: 0,
        caller_key_holds_slot: false,
        caller_key_oldest_inflight_ms: null,
      });

      // Occupy the second GPU slot so guest gets HTTP 503 server_busy with busy_reason: "at_capacity".
      const heldSecond = new Promise<void>((resolve) => { notifyHeld = resolve; });
      holdNext = true;
      secondReq = chat(second, "other-model");
      await heldSecond;
      releaseSecond = releaseHeld;
      releaseHeld = undefined;

      const busy = await chat(guest, "fixture-model");
      expect(busy.status).toBe(503);
      expect(busy.headers.get("cache-control")).toBe("no-store");
      expect(Number(busy.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(await busy.json()).toMatchObject({
        error: { code: "server_busy", busy_reason: "at_capacity" },
      });
    } finally {
      failing = false;
      releaseFirst?.();
      releaseSecond?.();
      await Promise.allSettled([otherReq, ...(secondReq ? [secondReq] : [])]);
    }
    expect((await otherReq).status).toBe(200);
    expect((await secondReq!).status).toBe(200);

    // Maintenance fence: guests see coarse "active" and receive busy_reason: "maintenance".
    const maintOn = await fetch(`${base}/admin/maintenance`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    expect(maintOn.status).toBe(200);
    expect((await rpc("fixture-model", guest)).result.structuredContent.occupancy).toMatchObject({
      slot_free: false,
      maintenance: "active",
      slots_max: null,
      slots_in_use: null,
      queued: null,
      model_in_flight: null,
    });
    expect((await rpc("fixture-model", agent)).result.structuredContent.occupancy).toMatchObject({
      slot_free: true,
      maintenance: "guest",
    });
    const maintBusy = await chat(guest, "fixture-model");
    expect(maintBusy.status).toBe(503);
    expect(maintBusy.headers.get("cache-control")).toBe("no-store");
    expect(await maintBusy.json()).toMatchObject({
      error: { code: "server_busy", busy_reason: "maintenance" },
    });
  });

  it("maps upstream HTTP 503 and 429 on MCP ask to retryable server_busy without tripping failure backoff", async () => {
    const ask = async (model: string, key = agent) => (await fetch(`${base}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {
        name: "ask", arguments: { model, prompt: "ping" },
      } }),
    })).json();
    failing = true;
    // Exceed FAILURE_THRESHOLD (3) so a regression that records backoff on 503/429 trips it.
    const statuses = [503, 503, 503, 429];
    for (const status of statuses) {
      failStatus = status;
      const body = (await ask("fixture-model")).result;
      expect(body.isError).toBe(true);
      expect(body.content[0].text).toMatch(/server is busy/i);
      expect(body._meta).toMatchObject({
        m5_code: "server_busy",
        retryable: true,
        busy_reason: "upstream_busy",
      });
      expect(typeof body._meta.retry_after_seconds).toBe("number");
      expect(JSON.stringify(body)).not.toContain("private-backend-detail");
    }
    expect(attempts).toBe(statuses.length);
    const rows = db.prepare(
      "SELECT status, outcome, error_class, total_tokens FROM request_log WHERE route = '/mcp/ask' ORDER BY id ASC"
    ).all() as Array<{ status: number; outcome: string; error_class: string; total_tokens: number | null }>;
    expect(rows).toEqual(statuses.map(() => (
      { status: 503, outcome: "upstream_unavailable", error_class: "server_busy", total_tokens: null }
    )));
    const used = db.prepare("SELECT credits_used FROM api_keys WHERE alias = 'fixture-agent'").get() as { credits_used: number };
    expect(used.credits_used).toBe(0);
  });
});
