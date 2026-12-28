import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, initDb } from "../src/db.js";
import { setConfig } from "../src/homeserver/config.js";
import { ENERGY_METHODOLOGY_VERSION, loadEnergyConfig, type ApiEmissions } from "../src/homeserver/energy.js";
import { startGateway, type GatewayHandle } from "../src/homeserver/gateway.js";
import { mintKey } from "../src/homeserver/keystore.js";
import { getRequestLog } from "../src/homeserver/request-log.js";

// The real sensor file is read too fast to show what waits for a reading, so a test can slow it down.
const sensor = vi.hoisted(() => {
  const waiting = new Set<() => void>();
  return {
    delayMs: 0,
    reads: 0,
    get pending(): number { return waiting.size; },
    release(): void { for (const go of waiting) go(); },
    wait(): Promise<void> {
      return new Promise((resolve) => {
        const go = (): void => { clearTimeout(timer); waiting.delete(go); resolve(); };
        const timer = setTimeout(go, sensor.delayMs);
        waiting.add(go);
      });
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = async (...args: Parameters<typeof original.readFile>) => {
    if (String(args[0]).endsWith("power1_average")) {
      sensor.reads += 1;
      if (sensor.delayMs > 0) await sensor.wait();
    }
    return original.readFile(...args);
  };
  return { ...original, readFile };
});

const LIMITS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 4 };
let dir: string;
let upstream: Server;
let gateway: GatewayHandle;
let failing = false;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "energy-gateway-"));
  initDb(join(dir, "test.db"));
  mkdirSync(join(dir, "hwmon", "hwmon0"), { recursive: true });
  writeFileSync(join(dir, "hwmon", "hwmon0", "name"), "amdgpu\n");
  writeFileSync(join(dir, "hwmon", "hwmon0", "power1_average"), "80000000\n");
  upstream = createServer((req, res) => {
    let body = "";
    if (failing) { req.resume(); res.writeHead(500).end(); return; }
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => setTimeout(() => {
      const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
      if (body.includes('"stream":true')) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "hej" } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "hej" }, finish_reason: "stop" }], usage }));
    }, 900)); // three busy readings (every 250 ms), at most one idle one (every second)
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const { port } = upstream.address() as { port: number };
  setConfig({
    lmStudioBaseUrl: `http://127.0.0.1:${port}/v1`, gatewayHost: "127.0.0.1", gatewayPort: 0,
    energy: loadEnergyConfig({ HOMESERVER_ENERGY_HWMON_ROOT: join(dir, "hwmon") }),
  });
  gateway = await startGateway();
});

afterAll(async () => {
  await gateway?.stop();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

function call(path: string, key: string, body?: object): Promise<Response> {
  return fetch(`http://127.0.0.1:${gateway.port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function chat(key: string, stream: boolean): Promise<ApiEmissions> {
  const res = await call("/v1/chat/completions", key, { model: "m1", stream, messages: [{ role: "user", content: "hej" }] });
  expect(res.status).toBe(200);
  const text = await res.text();
  const json = stream ? text.split("\n\n").find((event) => event.includes('"usage"'))!.slice(6) : text;
  return (JSON.parse(json) as { usage: { emissions: ApiEmissions } }).usage.emissions;
}

describe("energy through the gateway (INFER-747)", () => {
  it.each([false, true])("reports the measured energy in usage and in the request log (stream=%s)", async (stream) => {
    const alias = `energy-${stream}`;
    const { plaintextKey } = mintKey({ alias, tier: "guest" }, LIMITS);
    const reads = sensor.reads;
    const emissions = await chat(plaintextKey, stream);
    // 80 W for at least the backend's 900 ms, read at the start and then four times a second.
    expect(emissions.energy_kwh * 3.6e6).toBeGreaterThan(55);
    expect(emissions.energy_kwh * 3.6e6).toBeLessThan(400);
    expect(sensor.reads - reads).toBeGreaterThanOrEqual(3);
    expect(emissions.methodology_version).toBe(ENERGY_METHODOLOGY_VERSION);
    await vi.waitFor(() => expect(getRequestLog(20).find((row) => row.alias === alias)?.energyKwh).toBe(emissions.energy_kwh));
  });

  it("frees the slot at once, so one call at a time is never refused as busy", async () => {
    const key = mintKey({ alias: "sequential", tier: "guest" }, { ...LIMITS, maxParallel: 1 }).plaintextKey;
    failing = true;
    sensor.delayMs = 100;
    try {
      const seen = new Set<number>();
      for (let i = 0; i < 10; i++) {
        const res = await call("/v1/chat/completions", key, { model: "m1", messages: [{ role: "user", content: "hej" }] });
        await res.text();
        seen.add(res.status);
      }
      expect([...seen]).toEqual([502]);
    } finally {
      failing = false;
      sensor.delayMs = 0;
    }
  });

  it.each([
    ["chat", "/v1/chat/completions", { model: "m1", messages: [{ role: "user", content: "hej" }] }],
    ["stream", "/v1/chat/completions", { model: "m1", stream: true, messages: [{ role: "user", content: "hej" }] }],
    ["failed", "/v1/chat/completions", { model: "m1", messages: [{ role: "user", content: "hej" }] }],
  ])("never lets a response wait for the sensor (%s)", async (kind, path, body) => {
    const { plaintextKey } = mintKey({ alias: `slow-sensor-${kind}`, tier: "guest" }, LIMITS);
    failing = kind === "failed";
    await vi.waitFor(() => expect(sensor.pending).toBe(0));
    sensor.delayMs = 60_000;
    try {
      await vi.waitFor(() => expect(sensor.pending).toBe(1), { timeout: 3000 });
      const res = await call(path, plaintextKey, body);
      await res.text();
      expect(res.status).toBe(failing ? 502 : 200);
      // The row is written after everything else, so nothing in the request waited.
      await vi.waitFor(() => expect(getRequestLog(5).some((row) => row.alias === `slow-sensor-${kind}`)).toBe(true));
      expect(sensor.pending).toBe(1); // and the reading is still not there
    } finally {
      failing = false;
      sensor.delayMs = 0;
      sensor.release();
    }
  });

  it("shows a key only its own use, and the host total only to an admin key", async () => {
    const guest = mintKey({ alias: "guest-one", tier: "guest" }, LIMITS).plaintextKey;
    const other = mintKey({ alias: "guest-two", tier: "guest" }, LIMITS).plaintextKey;
    const admin = mintKey({ alias: "admin-one", tier: "owner", scope: "admin" }, LIMITS).plaintextKey;
    const emissions = await chat(guest, false);
    await vi.waitFor(() => expect(getRequestLog(20).some((row) => row.alias === "guest-one")).toBe(true));

    const own = await call("/v1/api-keys/me/usage", guest);
    expect(own.headers.get("cache-control")).toBe("no-store");
    const usage = await own.json() as Record<string, unknown>;
    expect(usage).toMatchObject({ id: "guest-one", requests: 1, measured_requests: 1, emissions: { energy_kwh: emissions.energy_kwh } });
    expect(usage).not.toHaveProperty("host");

    // A key that exists and one that does not must look the same.
    const known = await call("/v1/api-keys/guest-one/usage", other);
    const unknown = await call("/v1/api-keys/nobody/usage", other);
    expect([known.status, unknown.status]).toEqual([404, 404]);
    expect(await known.text()).toBe(await unknown.text());

    const seen = await (await call("/v1/api-keys/guest-one/usage", admin)).json();
    expect(seen).toMatchObject({ requests: 1, host: { daily: expect.any(Array) } });
    expect((await call("/v1/api-keys/me/usage?start_date=2026-01-01&end_date=2026-12-01", guest)).status).toBe(416);
    expect((await call("/v1/api-keys/me/usage?start_date=nope", guest)).status).toBe(400);
    expect((await call("/v1/api-keys/me/usage", "wrong")).status).toBe(401);
  });
});
