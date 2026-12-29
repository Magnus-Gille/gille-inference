import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb, initDb } from "../src/db.js";
import { parseUsagePeriod, queryApiKeyUsage } from "../src/homeserver/energy-usage.js";
import {
  addEmissionsToBody, EmissionsInjector, EnergyMeter, findPowerSensor, loadEnergyConfig, queryHostEnergy,
  recordHostEnergy, toApiEmissions, type ApiEmissions,
} from "../src/homeserver/energy.js";
import { recordRequestLog } from "../src/homeserver/request-log.js";

const cfg = loadEnergyConfig({});
const joules = (kwh: number): number => kwh * 3.6e6;

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "energy-")); });
afterEach(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

function meterAt(watts: number | null): {
  meter: EnergyMeter; to: (ms: number, w?: number | null) => Promise<void>; clock: { ms: number };
} {
  const clock = { ms: 0 };
  let now = watts;
  const meter = new EnergyMeter(cfg, async () => now, () => clock.ms);
  return {
    meter, clock,
    to: async (ms, w = now) => { clock.ms = ms; now = w; meter.sample(); await settled(); },
  };
}

describe("EnergyMeter", () => {
  it("gives a lone request all the power while it runs, and nobody the idle time", async () => {
    const { meter, to } = meterAt(30);
    await to(0);
    await to(1000);
    const handle = meter.begin();
    await to(1000);
    await to(2000, 90);
    await to(3000, 90);
    const reading = meter.end(handle);
    expect(joules(reading!.energyKwh)).toBeCloseTo(60 + 90, 6);
    expect(reading!.shareMs).toBe(2000);
    const host = meter.takeHostEnergy();
    expect(joules(host.energyKwh)).toBeCloseTo(30 + 150, 6);
    expect(joules(host.activeKwh)).toBeCloseTo(150, 6);
    expect(host.measuredMs).toBe(3000);
    expect(meter.takeHostEnergy().energyKwh).toBe(0);
  });

  it("splits overlapping time equally, so that the parts add up to what the machine used", async () => {
    const { meter, to, clock } = meterAt(80);
    await to(0);
    const a = meter.begin();
    await to(0);
    clock.ms = 1000; // b arrives between two readings
    const b = meter.begin();
    await to(1000);
    await to(3000);
    const first = meter.end(a);
    await to(4000);
    const second = meter.end(b);
    expect(joules(first!.energyKwh)).toBeCloseTo(80 + 80, 6);
    expect(joules(second!.energyKwh)).toBeCloseTo(80 + 80, 6);
    expect(first!.shareMs + second!.shareMs).toBe(4000);
    expect(joules(meter.takeHostEnergy().activeKwh)).toBeCloseTo(320, 6);
  });

  it("measures a request only if a reading was taken while it ran", async () => {
    const { meter, to, clock } = meterAt(30);
    await to(0);
    const short = meter.begin();
    const handle = meter.begin();
    await to(99);
    expect(meter.end(short)).toBeNull(); // that reading says what ran before it
    await to(100);
    expect(meter.end(short)).toBeNull();
    clock.ms = 200;
    const reading = meter.end(handle);
    expect(joules(reading!.energyKwh)).toBeCloseTo(0.0495 * 30 + 0.101 * 30, 6);
    clock.ms = 900;
    expect(meter.end(handle)).toEqual(reading); // ending twice changes nothing
  });

  it.each([
    ["a failed reading", async (to: (ms: number, w?: number | null) => Promise<void>) => { await to(1000, null); await to(2000, 50); }],
    ["a long gap between readings", async (to: (ms: number, w?: number | null) => Promise<void>) => { await to(9000, 50); }],
  ])("reports nothing after %s", async (_name, run) => {
    const { meter, to } = meterAt(50);
    await to(0);
    const handle = meter.begin();
    await to(0);
    await run(to);
    expect(meter.end(handle)).toBeNull();
  });

  it("does not count a reading that began with the request, however late it arrives", async () => {
    const clock = { ms: 0 };
    let arrive = (_watts: number): void => {};
    const meter = new EnergyMeter(cfg, () => new Promise((resolve) => { arrive = resolve; }), () => clock.ms, 10);
    const handle = meter.begin();
    clock.ms = 150;
    arrive(10);
    await settled();
    clock.ms = 200;
    expect(meter.end(handle)).toBeNull();
  });

  it("uses the last reading when the sensor is stuck, but not once it is too old", async () => {
    const clock = { ms: 0 };
    let reads = 0;
    const meter = new EnergyMeter(cfg, () => (reads++ < 2 ? Promise.resolve(40) : new Promise(() => {})), () => clock.ms, 40);
    const first = meter.begin();
    const second = meter.begin();
    await settled();
    clock.ms = 500;
    meter.sample();
    await settled();
    meter.sample(); // stuck
    clock.ms = 2500;
    expect(joules(meter.end(first)!.energyKwh)).toBeCloseTo(50, 6);
    clock.ms = 2501;
    expect(meter.end(second)).toBeNull();
    expect(meter.busy).toBe(false);
  });
});

describe("a slow start", () => {
  it("follows the readings taken while the request runs, not only the one at its start", async () => {
    const { meter, to, clock } = meterAt(10);
    await to(0);
    const handle = meter.begin();
    await to(0);
    await to(250, 50);
    await to(500, 90);
    clock.ms = 600;
    expect(joules(meter.end(handle)!.energyKwh)).toBeCloseTo(0.25 * 30 + 0.25 * 70 + 0.1 * 90, 6);
  });
});

describe("the published response shape", () => {
  it("matches Berget's ApiEmissions field for field", () => {
    const out = toApiEmissions({ energyKwh: 0.001, shareMs: 10_000 }, cfg);
    // 165 kg over 5 years at 10 % use, for 10 seconds.
    const embodied = 10 * 165_000 / (5 * 365.25 * 86_400 * 0.1);
    expect(out).toEqual({
      co2e_grams: 0.008 + embodied,
      energy_kwh: 0.001,
      operational: { co2e_grams: 0.008, energy_kwh: 0.001 },
      embodied: { co2e_grams: embodied },
      grid: { region: "sweden", carbon_intensity_gco2e_per_kwh: 8 },
      methodology: "https://github.com/Magnus-Gille/gille-inference/blob/main/docs/energy-methodology.md",
      methodology_version: "m5-1.0.0",
    });
  });

  it("ignores unusable settings", () => {
    const bad = loadEnergyConfig({ HOMESERVER_ENERGY_UTILIZATION: "0", HOMESERVER_ENERGY_GRID_GCO2E_PER_KWH: "x", HOMESERVER_ENERGY_EMBODIED_KG: "200" });
    expect(bad).toMatchObject({ utilization: 0.1, gridGramsPerKwh: 8, embodiedKg: 200 });
  });

  it("changes only bodies that carry usage", () => {
    const emissions = toApiEmissions({ energyKwh: 1, shareMs: 1 }, cfg);
    expect(JSON.parse(addEmissionsToBody('{"id":"x","usage":{"total_tokens":3}}', emissions)))
      .toEqual({ id: "x", usage: { total_tokens: 3, emissions } });
    for (const text of ['{"id": "x"}', '{"usage":null}', "not json"]) expect(addEmissionsToBody(text, emissions)).toBe(text);
  });
});

describe("EmissionsInjector", () => {
  const emissions = { co2e_grams: 1 } as ApiEmissions;
  async function run(chunks: string[], result: ApiEmissions | null = emissions): Promise<{ out: string; calls: number }> {
    let calls = 0;
    let out = "";
    const stream = new EmissionsInjector(() => { calls += 1; return result; });
    stream.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    const ended = new Promise((resolve) => stream.on("end", resolve));
    for (const chunk of chunks) stream.write(Buffer.from(chunk, "utf8"));
    stream.end();
    await ended;
    return { out, calls };
  }

  it("adds the figure to the final usage chunk only, wherever the bytes are cut", async () => {
    const head = ': hi\r\n\r\ndata: {"choices":[{"delta":{"content":"\\"usage\\" åäö"},"finish_reason":null}],"usage":{"total_tokens":1}}\n\n';
    const final = 'data: {"choices":[],"usage":{"total_tokens":2}}\r\n\r\n';
    const tail = "data: [DONE]\n\n";
    const expected = `${head}data: ${JSON.stringify({ choices: [], usage: { total_tokens: 2, emissions } })}\r\n\r\n${tail}`;
    const text = head + final + tail;
    for (const size of [1, 7, text.length]) {
      const chunks = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
      expect(await run(chunks)).toEqual({ out: expected, calls: 1 });
    }
  });

  it("handles a final chunk without a newline and one with a finish reason", async () => {
    const body = { choices: [{ finish_reason: "stop" }], usage: { total_tokens: 2 } };
    const { out } = await run([`data: ${JSON.stringify(body)}`]);
    expect(JSON.parse(out.slice(6))).toEqual({ ...body, usage: { total_tokens: 2, emissions } });
  });

  it("sends ordinary chunks on in the same turn", () => {
    const stream = new EmissionsInjector(() => emissions);
    stream.write('data: {"choices":[]}\n\n');
    expect(String(stream.read())).toBe('data: {"choices":[]}\n\n');
  });

  it("passes everything through when nothing was measured, and lines too long to hold", async () => {
    const plain = 'data: {"choices":[],"usage":{"total_tokens":2}}\n\n';
    expect((await run([plain], null)).out).toBe(plain);
    const long = `data: {"usage":{},"x":"${"a".repeat(1_100_000)}`;
    expect((await run([long, 'b"}\n', plain])).out).toBe(`${long}b"}\ndata: ${JSON.stringify({ choices: [], usage: { total_tokens: 2, emissions } })}\n\n`);
  });
});

describe("findPowerSensor", () => {
  function sensor(name: string, files: Record<string, string>): void {
    const at = join(dir, `hwmon${name}`);
    mkdirSync(at);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(at, file), text);
  }

  it("takes the amdgpu average, or its instantaneous reading, and nothing else", () => {
    expect(findPowerSensor(join(dir, "missing"))).toBeNull();
    sensor("0", { name: "nvme\n", power1_average: "5000000\n" });
    expect(findPowerSensor(dir)).toBeNull();
    sensor("1", { name: "amdgpu\n", power1_average: "n/a\n", power1_input: "31000000\n" });
    expect(findPowerSensor(dir)).toEqual({ path: join(dir, "hwmon1", "power1_input"), watts: 31 });
    writeFileSync(join(dir, "hwmon1", "power1_average"), "30000000\n");
    expect(findPowerSensor(dir)).toEqual({ path: join(dir, "hwmon1", "power1_average"), watts: 30 });
  });
});

describe("usage per key", () => {
  it("checks the period like Berget: 90 days at most, 416 above", () => {
    const period = (query: string) => parseUsagePeriod(new URLSearchParams(query), Date.parse("2026-12-28T14:00:00Z"));
    expect(period("")).toEqual({ ok: true, startDate: "2026-11-29", endDate: "2026-12-28" });
    expect(period("start_date=2026-09-30&end_date=2026-12-28")).toMatchObject({ ok: true });
    expect(period("start_date=2026-09-29&end_date=2026-12-28")).toMatchObject({ ok: false, status: 416 });
    for (const bad of ["start_date=2026-02-30", "end_date=x", "start_date=2026-12-29"]) {
      expect(period(bad)).toMatchObject({ ok: false, status: 400 });
    }
  });

  it("sums one key's admitted requests and says how many were measured", () => {
    initDb(join(dir, "test.db"));
    const row = (over: Partial<Parameters<typeof recordRequestLog>[0]>): void => recordRequestLog({
      requestId: Math.random().toString(36), alias: "a", tier: "guest", keyHash: "h1", model: "m1",
      route: "/v1/chat/completions", status: 200, outcome: "ok", errorClass: null, promptTokens: 10,
      completionTokens: 5, totalTokens: 15, queueWaitMs: null, ttftMs: null, totalMs: 1, admission: "admitted", ...over,
    });
    row({ energyKwh: 0.002, energyShareMs: 1000 });
    row({ energyKwh: 0.001, energyShareMs: 500, model: "m2" });
    row({ model: "m2" });
    row({ keyHash: "h2", energyKwh: 9, energyShareMs: 9 }); // the same alias, another key
    row({ admission: "busy" });
    row({ route: "/mcp" });
    row({ route: "/admin/models/load" });
    row({ node: "orin" });
    const today = new Date().toISOString().slice(0, 10);
    const period = { startDate: today, endDate: today };
    const usage = queryApiKeyUsage(getDb(), { alias: "a", keyHash: "h1" }, period, cfg);
    expect(usage).toMatchObject({ requests: 3, measured_requests: 2, prompt_tokens: 30, completion_tokens: 15 });
    expect(usage.emissions).toEqual(toApiEmissions({ energyKwh: 0.003, shareMs: 1500 }, cfg));
    const plan = getDb().prepare("EXPLAIN QUERY PLAN SELECT 1 FROM request_log WHERE alias = 'a' AND +node = 'm5' AND ts >= 1 AND ts < 2").all();
    expect(JSON.stringify(plan)).toContain("idx_request_log_alias_ts");
    expect(usage.daily.map((d) => [d.date, d.requests])).toEqual([[today, 3]]);
    expect(usage.models.map((m) => [m.model, m.requests, m.measured_requests])).toEqual([["m1", 1, 1], ["m2", 2, 1]]);
    expect(queryApiKeyUsage(getDb(), { alias: "none", keyHash: "x" }, period, cfg))
      .toMatchObject({ requests: 0, emissions: null, daily: [], models: [] });
  });

  it("adds up the host total per day", () => {
    initDb(join(dir, "test.db"));
    const at = Date.parse("2026-12-28T12:00:00Z");
    recordHostEnergy({ energyKwh: 0, activeKwh: 0, measuredMs: 0 }, at);
    expect(queryHostEnergy("2026-12-28", "2026-12-28")).toEqual([]);
    recordHostEnergy({ energyKwh: 0.5, activeKwh: 0.25, measuredMs: 1_800_000 }, at);
    recordHostEnergy({ energyKwh: 0.5, activeKwh: 0.25, measuredMs: 1_800_000 }, at);
    expect(queryHostEnergy("2026-12-28", "2026-12-28")).toEqual([
      { date: "2026-12-28", energy_kwh: 1, active_kwh: 0.5, measured_hours: 1 },
    ]);
  });
});
