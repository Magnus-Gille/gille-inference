/**
 * Energy and CO2e per request (INFER-747). Method and limits: docs/energy-methodology.md.
 *
 * Power comes from the amdgpu hwmon sensor: the whole SoC, CPU included, but not memory, disk, fans
 * or power-supply losses. At each moment it is split equally between the requests active on the M5.
 * A stretch without a usable reading makes the affected requests unmeasured, never estimated.
 */
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type Database from "better-sqlite3";
import { getDb } from "../db.js";

const SAMPLE_INTERVAL_MS = 1_000;
/** Readings further apart than this are not joined into one measured stretch. */
const MAX_GAP_MS = 5_000;
/** A slow sensor may delay a response by at most this much. */
const FINAL_SAMPLE_WAIT_MS = 250;
const FLUSH_EVERY_SAMPLES = 60;
const MAX_PARTIAL_LINE_CHARS = 1024 * 1024;
const WATT_MS_PER_KWH = 3.6e9;
const SECONDS_PER_YEAR = 365.25 * 86_400;

export const ENERGY_METHODOLOGY_URL =
  "https://github.com/Magnus-Gille/gille-inference/blob/main/docs/energy-methodology.md";
/** Bump whenever a figure would come out differently for the same request. */
export const ENERGY_METHODOLOGY_VERSION = "m5-1.0.0";

export interface EnergyConfig {
  enabled: boolean;
  hwmonRoot: string;
  gridRegion: string;
  gridGramsPerKwh: number;
  embodiedKg: number;
  lifetimeYears: number;
  /** Projected share of its lifetime that the machine spends serving requests (0-1]. */
  utilization: number;
}

export function loadEnergyConfig(env: NodeJS.ProcessEnv = process.env): EnergyConfig {
  const num = (name: string, fallback: number, ok: (n: number) => boolean): number => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (Number.isFinite(value) && ok(value)) return value;
    console.warn(`[energy] ${name} is not usable; using ${fallback}`);
    return fallback;
  };
  return {
    enabled: (env["HOMESERVER_ENERGY"] ?? "on") !== "off",
    hwmonRoot: env["HOMESERVER_ENERGY_HWMON_ROOT"]?.trim() || "/sys/class/hwmon",
    gridRegion: env["HOMESERVER_ENERGY_GRID_REGION"]?.trim() || "sweden",
    gridGramsPerKwh: num("HOMESERVER_ENERGY_GRID_GCO2E_PER_KWH", 8, (n) => n >= 0),
    embodiedKg: num("HOMESERVER_ENERGY_EMBODIED_KG", 165, (n) => n >= 0),
    lifetimeYears: num("HOMESERVER_ENERGY_LIFETIME_YEARS", 5, (n) => n > 0),
    utilization: num("HOMESERVER_ENERGY_UTILIZATION", 0.1, (n) => n > 0 && n <= 1),
  };
}

/** The response shape published by Berget AI (`ApiEmissions`, @bergetai/co2-calculator, MIT). */
export interface ApiEmissions {
  co2e_grams: number;
  energy_kwh: number;
  operational: { co2e_grams: number; energy_kwh: number };
  embodied: { co2e_grams: number };
  grid: { region: string; carbon_intensity_gco2e_per_kwh: number };
  methodology: string;
  methodology_version: string;
}

export interface EnergyReading {
  energyKwh: number;
  /** Milliseconds of machine time, after sharing with concurrent requests. */
  shareMs: number;
}

export function toApiEmissions(reading: EnergyReading, cfg: EnergyConfig): ApiEmissions {
  const operational = reading.energyKwh * cfg.gridGramsPerKwh;
  const activeSeconds = cfg.lifetimeYears * SECONDS_PER_YEAR * cfg.utilization;
  const embodied = (reading.shareMs / 1000) * ((cfg.embodiedKg * 1000) / activeSeconds);
  return {
    co2e_grams: operational + embodied,
    energy_kwh: reading.energyKwh,
    operational: { co2e_grams: operational, energy_kwh: reading.energyKwh },
    embodied: { co2e_grams: embodied },
    grid: { region: cfg.gridRegion, carbon_intensity_gco2e_per_kwh: cfg.gridGramsPerKwh },
    methodology: ENERGY_METHODOLOGY_URL,
    methodology_version: ENERGY_METHODOLOGY_VERSION,
  };
}

/** The amdgpu power file and its reading, or null on a host without one. */
export function findPowerSensor(root: string): { path: string; watts: number } | null {
  let entries: string[];
  try {
    entries = readdirSync(root).sort();
  } catch {
    return null;
  }
  for (const entry of entries) {
    try {
      if (readFileSync(join(root, entry, "name"), "utf8").trim() !== "amdgpu") continue;
    } catch {
      continue;
    }
    for (const file of ["power1_average", "power1_input"]) {
      const path = join(root, entry, file);
      try {
        const watts = parseMicrowatts(readFileSync(path, "utf8"));
        if (watts !== null) return { path, watts };
      } catch {
        // Not present or not readable: try the next one.
      }
    }
  }
  return null;
}

function parseMicrowatts(text: string): number | null {
  const trimmed = text.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) / 1e6 : null;
}

export interface EnergyHandle {
  wattMs: number;
  shareMs: number;
  complete: boolean;
  ended: boolean;
}

export interface HostEnergy {
  energyKwh: number;
  /** The part used while at least one request was active. */
  activeKwh: number;
  measuredMs: number;
}

export class EnergyMeter {
  private readonly active = new Set<EnergyHandle>();
  /** Stretches since the last reading, each with an unchanged set of active requests. */
  private pending: { ms: number; handles: EnergyHandle[] }[] = [];
  private segmentStart: number;
  private last: { at: number; watts: number } | null = null;
  private inFlight: Promise<void> | null = null;
  /** The current read has already kept one response waiting; no other waits for it. */
  private stalled = false;
  private host: HostEnergy = { energyKwh: 0, activeKwh: 0, measuredMs: 0 };

  constructor(
    readonly config: EnergyConfig,
    private readonly readWatts: () => Promise<number | null>,
    private readonly now: () => number = () => performance.now(),
    /** A reading taken just now, so that a request in the first moments is measured too. */
    initialWatts: number | null = null,
  ) {
    this.segmentStart = this.now();
    if (initialWatts !== null) this.last = { at: this.segmentStart, watts: initialWatts };
  }

  begin(): EnergyHandle {
    this.cut(this.now());
    const handle: EnergyHandle = { wattMs: 0, shareMs: 0, complete: true, ended: false };
    this.active.add(handle);
    void this.sample();
    return handle;
  }

  /** Take one reading and settle everything since the previous one. Concurrent callers share it. */
  sample(): Promise<void> {
    this.inFlight ??= this.readWatts()
      .catch(() => null)
      .then((watts) => this.apply(watts))
      .finally(() => { this.inFlight = null; this.stalled = false; });
    return this.inFlight;
  }

  /** Stop counting. The stretch since the last reading uses that reading. Idempotent. */
  end(handle: EnergyHandle): EnergyReading | null {
    if (!handle.ended) {
      const at = this.now();
      this.cut(at);
      for (const { ms, handles } of this.pending) {
        if (handles.includes(handle)) this.credit(handle, ms, handles.length, this.last?.watts ?? null);
      }
      handle.ended = true;
      this.active.delete(handle);
    }
    return handle.complete ? { energyKwh: handle.wattMs / WATT_MS_PER_KWH, shareMs: handle.shareMs } : null;
  }

  /** Like `end`, with a fresh reading first, so that a short request is not judged by an idle one. */
  async finish(handle: EnergyHandle): Promise<EnergyReading | null> {
    if (!handle.ended && !this.stalled) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.sample(),
        new Promise<void>((resolve) => { 
          timer = setTimeout(() => { this.stalled = true; resolve(); }, FINAL_SAMPLE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    return this.end(handle);
  }

  /** Host energy since the previous call. */
  takeHostEnergy(): HostEnergy {
    const taken = this.host;
    this.host = { energyKwh: 0, activeKwh: 0, measuredMs: 0 };
    return taken;
  }

  returnHostEnergy(taken: HostEnergy): void {
    this.host.energyKwh += taken.energyKwh;
    this.host.activeKwh += taken.activeKwh;
    this.host.measuredMs += taken.measuredMs;
  }

  private cut(at: number): void {
    const ms = at - this.segmentStart;
    if (this.last === null || at - this.last.at > MAX_GAP_MS) {
      // Too long without a reading: nothing since the last one can be measured.
      for (const { handles } of this.pending) for (const handle of handles) if (!handle.ended) handle.complete = false;
      if (ms > 0) for (const handle of this.active) handle.complete = false;
      this.pending = [];
      this.last = null;
      this.segmentStart = at;
      return;
    }
    if (ms > 0) this.pending.push({ ms, handles: [...this.active] });
    this.segmentStart = at;
  }

  private credit(handle: EnergyHandle, ms: number, sharers: number, watts: number | null): void {
    if (watts === null) handle.complete = false;
    else handle.wattMs += (watts * ms) / sharers;
    handle.shareMs += ms / sharers;
  }

  private apply(watts: number | null): void {
    const at = this.now();
    this.cut(at);
    const mean = watts !== null && this.last !== null ? (this.last.watts + watts) / 2 : null;
    for (const { ms, handles } of this.pending) {
      for (const handle of handles) if (!handle.ended) this.credit(handle, ms, handles.length, mean);
      if (mean === null) continue;
      const kwh = (mean * ms) / WATT_MS_PER_KWH;
      this.host.energyKwh += kwh;
      this.host.measuredMs += ms;
      if (handles.length > 0) this.host.activeKwh += kwh;
    }
    this.pending = [];
    this.last = watts === null ? null : { at, watts };
  }
}

// ─── The gateway's own meter ───────────────────────────────────────────────────────────

let installed: EnergyMeter | null = null;

/** Null when switched off or when this host has no sensor: nothing is then reported anywhere. */
export function energyMeter(): EnergyMeter | null {
  return installed;
}

export function startEnergyMeter(cfg: EnergyConfig): { stop: () => void } {
  const sensor = cfg.enabled ? findPowerSensor(cfg.hwmonRoot) : null;
  if (sensor === null) {
    installed = null;
    if (cfg.enabled) console.warn("[energy] no amdgpu power sensor; energy is not reported");
    return { stop: () => {} };
  }
  const meter = new EnergyMeter(
    cfg, async () => parseMicrowatts(await readFile(sensor.path, "utf8")), undefined, sensor.watts);
  installed = meter;
  const flush = (): void => {
    const taken = meter.takeHostEnergy();
    try {
      recordHostEnergy(taken);
    } catch (error) {
      meter.returnHostEnergy(taken);
      console.warn("[energy] host total not saved:", error instanceof Error ? error.name : "unknown");
    }
  };
  let samples = 0;
  const timer = setInterval(() => {
    void meter.sample();
    samples += 1;
    if (samples % FLUSH_EVERY_SAMPLES === 0) flush();
  }, SAMPLE_INTERVAL_MS);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
      flush();
      if (installed === meter) installed = null;
    },
  };
}

// ─── Host total per UTC day ────────────────────────────────────────────────────────────

const hostSchemaReady = new WeakSet<Database.Database>();

function energyDb(): Database.Database {
  const db = getDb();
  if (!hostSchemaReady.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS energy_daily (
        day         TEXT PRIMARY KEY,
        energy_kwh  REAL NOT NULL,
        active_kwh  REAL NOT NULL,
        measured_ms REAL NOT NULL
      )
    `);
    hostSchemaReady.add(db);
  }
  return db;
}

export function recordHostEnergy(energy: HostEnergy, now = Date.now()): void {
  if (energy.measuredMs <= 0) return;
  energyDb().prepare(`
    INSERT INTO energy_daily (day, energy_kwh, active_kwh, measured_ms)
    VALUES (@day, @energyKwh, @activeKwh, @measuredMs)
    ON CONFLICT(day) DO UPDATE SET
      energy_kwh = energy_kwh + excluded.energy_kwh,
      active_kwh = active_kwh + excluded.active_kwh,
      measured_ms = measured_ms + excluded.measured_ms
  `).run({ day: new Date(now).toISOString().slice(0, 10), ...energy });
}

export interface HostEnergyDay {
  date: string;
  energy_kwh: number;
  active_kwh: number;
  measured_hours: number;
}

export function queryHostEnergy(startDate: string, endDate: string): HostEnergyDay[] {
  return energyDb().prepare(`
    SELECT day AS date, energy_kwh, active_kwh, measured_ms / 3600000.0 AS measured_hours
    FROM energy_daily WHERE day >= ? AND day <= ? ORDER BY day
  `).all(startDate, endDate) as HostEnergyDay[];
}

// ─── Putting the figure into an OpenAI response ────────────────────────────────────────

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Add `usage.emissions` to a complete JSON body. Any other body is returned as it was. */
export function addEmissionsToBody(text: string, emissions: ApiEmissions): string {
  try {
    const body = JSON.parse(text) as unknown;
    if (!isObject(body) || !isObject(body["usage"])) return text;
    return JSON.stringify({ ...body, usage: { ...body["usage"], emissions } });
  } catch {
    return text;
  }
}

/** A chunk that closes the completion: no choices left, or one with a finish reason. */
function isFinalUsageChunk(body: unknown): body is JsonObject & { usage: JsonObject } {
  if (!isObject(body) || !isObject(body["usage"])) return false;
  const choices = body["choices"];
  return !Array.isArray(choices) || choices.length === 0
    || choices.some((choice) => isObject(choice) && typeof choice["finish_reason"] === "string");
}

function mayCarryUsage(line: string): boolean {
  return line.startsWith("data:") && line.includes('"usage"');
}

/**
 * Adds `usage.emissions` to the final usage chunk of an SSE stream. Every other line passes through
 * unchanged, as soon as it is complete. Never fails a stream.
 */
export class EmissionsInjector extends Transform {
  private readonly decoder = new StringDecoder("utf8");
  private partial = "";
  /** Inside a line too long to hold: passed through until it ends. */
  private oversized = false;

  constructor(private readonly finish: () => Promise<ApiEmissions | null>) {
    super();
  }

  private async line(line: string): Promise<string> {
    if (!mayCarryUsage(line)) return line;
    try {
      const body = JSON.parse(line.slice(5)) as unknown;
      if (!isFinalUsageChunk(body)) return line;
      const emissions = await this.finish();
      if (emissions === null) return line;
      const eol = /\r?\n$/.exec(line)?.[0] ?? "";
      return `data: ${JSON.stringify({ ...body, usage: { ...body.usage, emissions } })}${eol}`;
    } catch {
      return line;
    }
  }

  /** The complete lines so far. A line too long to hold comes in pieces, never examined. */
  private completeLines(text: string, final: boolean): { text: string; whole: boolean }[] {
    this.partial += text;
    const lines: { text: string; whole: boolean }[] = [];
    let start = 0;
    for (let newline = this.partial.indexOf("\n"); newline !== -1; newline = this.partial.indexOf("\n", start)) {
      lines.push({ text: this.partial.slice(start, newline + 1), whole: !this.oversized });
      this.oversized = false;
      start = newline + 1;
    }
    this.partial = this.partial.slice(start);
    if (this.partial !== "" && (final || this.oversized || this.partial.length > MAX_PARTIAL_LINE_CHARS)) {
      lines.push({ text: this.partial, whole: final && !this.oversized });
      this.oversized = true;
      this.partial = "";
    }
    return lines;
  }

  private forward(text: string, final: boolean, callback: TransformCallback): void {
    const lines = this.completeLines(text, final);
    const done = (out: string): void => callback(null, out === "" ? undefined : out);
    // Ordinary chunks go out at once, so that a stream cut short keeps its order.
    if (!lines.some((line) => line.whole && mayCarryUsage(line.text))) {
      done(lines.map((line) => line.text).join(""));
      return;
    }
    void (async () => {
      let out = "";
      for (const line of lines) out += line.whole ? await this.line(line.text) : line.text;
      return out;
    })().then(done);
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.forward(this.decoder.write(chunk), false, callback);
  }

  override _flush(callback: TransformCallback): void {
    this.forward(this.decoder.end(), true, callback);
  }
}
