/**
 * Gate C evidence for host-memory admission (INFER-555, INFER-352, ADR-008).
 *
 * Reads the gateway's content-blind `host_memory_admission` decision records (one JSON object per
 * line, as the gateway writes them to stdout/journal) and aggregates what gate C needs before
 * enforce can be considered:
 *  - decisions by outcome and reason, per model;
 *  - allows that only fit because of eviction credit, because a held lease for a `ready` model was
 *    suppressed, or because of both together (all rest on the same-id reload gap, INFER-557);
 *  - concurrency (decisions with a lease or in-flight debit, or refused for an unbudgeted concurrent
 *    start) and mutex contention (`admission_busy`), counted separately;
 *  - the margin of allows (projected minus required);
 *  - shadow refusals, i.e. starts enforce would have blocked;
 *  - observation failures (residency/memory/revalidation), counted, never quoted.
 *
 * Content-blind by construction (Codex round 1 on #563): only enumerated decision values and model
 * labels of a fixed safe shape reach the output; anything else is counted as malformed or reported
 * as the model `other`. Records are aggregated one line at a time, so memory stays bounded.
 *
 * It cannot by itself prove "no false allow": that needs the realised memory minimum after each
 * allow, which the decision log does not hold. The report says so and takes the host oom_kill
 * counter delta as the outer check.
 */

const GIB = 1024 ** 3;

/** Longest line considered; a longer line is counted as malformed and never parsed. */
export const MAX_LINE_CHARS = 64 * 1024;

const MODES = new Set(["off", "shadow", "enforce"]);
const OUTCOMES = new Set(["not_needed", "allow", "refuse"]);
const REASONS = new Set([
  "already_resident", "start_in_progress", "budget_unknown", "host_memory_unknown",
  "insufficient_memory", "inflight_budget_unknown", "admission_busy", "job_memory_unknown",
  "start_fence_unavailable", "fits",
]);
/** The gateway logs trusted catalogue labels or "unknown"; anything else is reported as "other". */
const GENERATION_STATUSES = new Set(["proven", "changed", "unavailable", "not_checked"]);
const MODEL_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export interface AdmissionConfigSnapshot {
  ts: number;
  mode: string;
  budgetCount: number;
  reclaimCount: number;
  reserveGiB: number | null;
  jobEnforce: boolean | null;
}

export interface StartupConfigSummary {
  bounds: { since: string | null; until: string | null };
  count: number;
  baselineBudgets: number | null;
  malformedLines: number;
  coverageComplete: boolean;
  minBudgets: number | null;
  maxBudgets: number | null;
  latestBudgets: number | null;
  latestMode: string | null;
  latestJobEnforce: boolean | null;
  anyActiveZeroBudgets: boolean;
}

export interface AdmissionRecord {
  ts: number;
  mode: string;
  model: string;
  outcome: string;
  reason: string;
  enforced: boolean | null;
  requiredBytes: number | null;
  projectedAvailableBytes: number | null;
  evictionCreditBytes: number | null;
  inFlightDebitBytes: number | null;
  leaseDebitBytes: number | null;
  suppressedLeaseBytes: number | null;
  activeLeases: number | null;
  /** INFER-557 residency generation status, when the gateway logs one. */
  creditGeneration: string | null;
  unprovenResidents: number | null;
  revalidationFailed: boolean;
  residencyError: boolean;
  memoryError: boolean;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isActiveZeroBudget(c: AdmissionConfigSnapshot): boolean {
  return c.budgetCount === 0 && (c.mode !== "off" || c.jobEnforce === true);
}

/**
 * Parse one content-free startup configuration line emitted by the gateway (INFER-582).
 * `skip` = not a config line; `malformed` = looks like one but fails validation.
 */
export function parseAdmissionConfigLine(line: string): AdmissionConfigSnapshot | "skip" | "malformed" {
  if (!line.includes("host_memory_admission_config")) return "skip";
  if (line.length > MAX_LINE_CHARS) return "malformed";
  const start = line.indexOf("{");
  if (start < 0) return "malformed";
  let value: unknown;
  try {
    value = JSON.parse(line.slice(start));
  } catch {
    return "malformed";
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "malformed";
  const v = value as Record<string, unknown>;
  if (v["event"] !== "host_memory_admission_config") return "skip";
  const ts = typeof v["ts"] === "string" ? Date.parse(v["ts"]) : Number.NaN;
  const mode = v["mode"];
  const budgetCount = nonNegInt(v["budgetCount"]);
  const reclaimCount = nonNegInt(v["reclaimCount"]);
  if (Number.isNaN(ts)) return "malformed";
  if (typeof mode !== "string" || !MODES.has(mode)) return "malformed";
  if (budgetCount === null || reclaimCount === null) return "malformed";
  const rawReserve = num(v["reserveGiB"]);
  return {
    ts,
    mode,
    budgetCount,
    reclaimCount,
    reserveGiB: rawReserve !== null && rawReserve >= 0 ? rawReserve : null,
    jobEnforce: typeof v["jobEnforce"] === "boolean" ? v["jobEnforce"] : null,
  };
}

/**
 * Parse one log line. `skip` = not an admission decision; `malformed` = looks like one but fails
 * validation (counted, never echoed); `legacy` = a decision from before start leases (counted apart).
 */
export function parseAdmissionLine(line: string): AdmissionRecord | "skip" | "malformed" | "legacy" {
  if (!line.includes("host_memory_admission")) return "skip";
  if (line.length > MAX_LINE_CHARS) return "malformed";
  const start = line.indexOf("{");
  if (start < 0) return "malformed";
  let value: unknown;
  try {
    value = JSON.parse(line.slice(start));
  } catch {
    return "malformed";
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "malformed";
  const v = value as Record<string, unknown>;
  if (v["event"] !== "host_memory_admission") return "skip";
  // Decisions from before start leases (#553) carry no `suppressedLeaseBytes` field at all: their
  // lease debit was never measured, so they must not count toward gate C (Codex round 2 on #563).
  // The `admission_busy` short form never carries measurements and is lease-era by its reason.
  if (!("suppressedLeaseBytes" in v) && v["reason"] !== "admission_busy") return "legacy";
  const ts = typeof v["ts"] === "string" ? Date.parse(v["ts"]) : Number.NaN;
  const mode = v["mode"];
  const outcome = v["outcome"];
  const reason = v["reason"];
  if (Number.isNaN(ts)) return "malformed";
  if (typeof mode !== "string" || !MODES.has(mode)) return "malformed";
  if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) return "malformed";
  if (typeof reason !== "string" || !REASONS.has(reason)) return "malformed";
  const rawModel = v["model"];
  const model = typeof rawModel === "string" && MODEL_LABEL.test(rawModel) ? rawModel : "other";
  const record: AdmissionRecord = {
    ts,
    mode,
    model,
    outcome,
    reason,
    enforced: typeof v["enforced"] === "boolean" ? v["enforced"] : null,
    requiredBytes: num(v["requiredBytes"]),
    projectedAvailableBytes: num(v["projectedAvailableBytes"]),
    evictionCreditBytes: num(v["evictionCreditBytes"]),
    inFlightDebitBytes: num(v["inFlightDebitBytes"]),
    leaseDebitBytes: num(v["leaseDebitBytes"]),
    suppressedLeaseBytes: num(v["suppressedLeaseBytes"]),
    activeLeases: num(v["activeLeases"]),
    creditGeneration: typeof v["creditGeneration"] === "string" && GENERATION_STATUSES.has(v["creditGeneration"]) ? v["creditGeneration"] : null,
    unprovenResidents: num(v["unprovenResidents"]),
    revalidationFailed: v["revalidation"] === "failed",
    residencyError: v["residencyError"] !== undefined,
    memoryError: v["memoryError"] !== undefined,
  };
  // A checked allow must carry its measurements, or it would inflate the percentages' denominator.
  if (reason === "fits" && (record.projectedAvailableBytes === null || record.requiredBytes === null || record.suppressedLeaseBytes === null)) return "malformed";
  return record;
}

export interface ModelSummary {
  decisions: number;
  byReason: Record<string, number>;
  checkedAllows: number;
  wouldBlock: number;
  creditDependentAllows: number;
  suppressionDependentAllows: number;
  residencyDependentAllows: number;
  /** Smallest projected-minus-required margin among checked allows, in GiB. */
  minAllowMarginGiB: number | null;
}

export interface ShadowReport {
  /**
   * Span of the eligible (lease-era, in-range) decisions. `durationMs` is exact; `hours` is rounded
   * DOWN to 0.1 h, so a window never reads as reaching a threshold it has not reached.
   */
  window: { from: string | null; to: string | null; durationMs: number | null; hours: number | null };
  records: number;
  malformedLines: number;
  /** Decisions from before start leases (#553): not measured, excluded from every gate C total. */
  legacyRecords: number;
  modes: Record<string, number>;
  byOutcome: Record<string, number>;
  byReason: Record<string, number>;
  /** Allows decided by the memory check (reason `fits`), all with their measurements. */
  checkedAllows: number;
  creditDependentAllows: number;
  suppressionDependentAllows: number;
  /** Allows that would not fit without credit and suppressed leases together (the INFER-557 risk). */
  residencyDependentAllows: number;
  /** Decisions with any lease, in-flight or suppressed debit, or refused for an unbudgeted concurrent start. */
  concurrentDecisions: number;
  /** Decisions that could not get the decision mutex in time (`admission_busy`). */
  contendedDecisions: number;
  /** Shadow-mode refusals: starts enforce would have blocked. */
  wouldBlock: number;
  observationFailures: { residency: number; memory: number; revalidationFailed: number };
  /**
   * INFER-557: decisions by residency-generation status, and decisions that left at least one
   * resident unproven (identity unavailable), counted even when the status reads `changed`.
   */
  residencyGeneration: { byStatus: Record<string, number>; decisionsWithUnprovenResidents: number };
  /** INFER-582: bounded summary of declared-budget counts observed at gateway startups. */
  startupConfigs: StartupConfigSummary;
  oomKillDelta: number | null;
  perModel: Record<string, ModelSummary>;
  caveats: string[];
}

export interface ReportOptions {
  since?: string;
  until?: string;
  /** Host oom_kill counter at the window's start and end (from /proc/vmstat or /models/residency). */
  oomKillStart?: number;
  oomKillEnd?: number;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sorted(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));
}

interface ModelAcc {
  decisions: number;
  byReason: Map<string, number>;
  checkedAllows: number;
  wouldBlock: number;
  creditDependentAllows: number;
  suppressionDependentAllows: number;
  residencyDependentAllows: number;
  minAllowMarginGiB: number | null;
}

/** Streaming aggregator: add one line at a time, then build the report. */
export class ShadowReportBuilder {
  private readonly sinceMs: number | null;
  private readonly untilMs: number | null;
  private records = 0;
  private malformed = 0;
  private legacy = 0;
  private first = Number.POSITIVE_INFINITY;
  private last = Number.NEGATIVE_INFINITY;
  private readonly modes = new Map<string, number>();
  private readonly byOutcome = new Map<string, number>();
  private readonly byReason = new Map<string, number>();
  private readonly perModel = new Map<string, ModelAcc>();
  private checkedAllows = 0;
  private creditDependent = 0;
  private suppressionDependent = 0;
  private residencyDependent = 0;
  private concurrent = 0;
  private contended = 0;
  private wouldBlock = 0;
  private readonly failures = { residency: 0, memory: 0, revalidationFailed: 0 };
  private readonly generationStatus = new Map<string, number>();
  private unprovenDecisions = 0;
  private startupConfigCount = 0;
  private startupConfigMalformed = 0;
  private baselineConfig: AdmissionConfigSnapshot | null = null;
  private inWindowActiveZeroBudgets = false;
  private minBudgets = Number.POSITIVE_INFINITY;
  private maxBudgets = Number.NEGATIVE_INFINITY;
  private earliestConfigTs = Number.POSITIVE_INFINITY;
  private latestConfigTs = Number.NEGATIVE_INFINITY;
  private latestBudgets: number | null = null;
  private latestMode: string | null = null;
  private latestJobEnforce: boolean | null = null;

  constructor(private readonly options: ReportOptions = {}) {
    this.sinceMs = options.since === undefined ? null : Date.parse(options.since);
    this.untilMs = options.until === undefined ? null : Date.parse(options.until);
    if (this.sinceMs !== null && Number.isNaN(this.sinceMs)) throw new Error("invalid --since timestamp");
    if (this.untilMs !== null && Number.isNaN(this.untilMs)) throw new Error("invalid --until timestamp");
    for (const value of [options.oomKillStart, options.oomKillEnd]) {
      if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0)) throw new Error("invalid oom_kill counter");
    }
  }

  addLine(line: string): void {
    const configParsed = parseAdmissionConfigLine(line);
    if (configParsed !== "skip") {
      if (configParsed === "malformed") { this.startupConfigMalformed += 1; return; }
      this.addConfig(configParsed);
      return;
    }
    const parsed = parseAdmissionLine(line);
    if (parsed === "skip") return;
    if (parsed === "malformed") { this.malformed += 1; return; }
    if (parsed === "legacy") { this.legacy += 1; return; }
    this.add(parsed);
  }

  addConfig(c: AdmissionConfigSnapshot): void {
    if (this.untilMs !== null && c.ts >= this.untilMs) return;
    if (this.sinceMs !== null && c.ts < this.sinceMs) {
      if (this.baselineConfig === null || c.ts >= this.baselineConfig.ts) {
        this.baselineConfig = c;
      }
      return;
    }
    this.startupConfigCount += 1;
    if (isActiveZeroBudget(c)) this.inWindowActiveZeroBudgets = true;
    this.minBudgets = Math.min(this.minBudgets, c.budgetCount);
    this.maxBudgets = Math.max(this.maxBudgets, c.budgetCount);
    this.earliestConfigTs = Math.min(this.earliestConfigTs, c.ts);
    if (c.ts >= this.latestConfigTs) {
      this.latestConfigTs = c.ts;
      this.latestBudgets = c.budgetCount;
      this.latestMode = c.mode;
      this.latestJobEnforce = c.jobEnforce;
    }
  }

  /**
   * A line cut at MAX_LINE_CHARS by a bounded reader: counted as malformed only if its kept prefix
   * shows it is an admission decision or startup config line; unrelated overlong lines are ignored.
   */
  addOverlongLine(prefix: string): void {
    if (prefix.includes("host_memory_admission_config")) this.startupConfigMalformed += 1;
    else if (prefix.includes("host_memory_admission")) this.malformed += 1;
  }

  add(r: AdmissionRecord): void {
    if (this.sinceMs !== null && r.ts < this.sinceMs) return;
    if (this.untilMs !== null && r.ts >= this.untilMs) return;
    this.records += 1;
    this.first = Math.min(this.first, r.ts);
    this.last = Math.max(this.last, r.ts);
    bump(this.modes, r.mode);
    bump(this.byOutcome, r.outcome);
    bump(this.byReason, r.reason);
    let m = this.perModel.get(r.model);
    if (m === undefined) {
      m = {
        decisions: 0, byReason: new Map(), checkedAllows: 0, wouldBlock: 0, creditDependentAllows: 0,
        suppressionDependentAllows: 0, residencyDependentAllows: 0, minAllowMarginGiB: null,
      };
      this.perModel.set(r.model, m);
    }
    m.decisions += 1;
    bump(m.byReason, r.reason);

    if (r.residencyError) this.failures.residency += 1;
    if (r.memoryError) this.failures.memory += 1;
    if (r.revalidationFailed) this.failures.revalidationFailed += 1;
    if (r.creditGeneration !== null) bump(this.generationStatus, r.creditGeneration);
    if ((r.unprovenResidents ?? 0) > 0) this.unprovenDecisions += 1;

    if (r.reason === "admission_busy") {
      this.contended += 1;
    } else if (
      r.reason === "inflight_budget_unknown"
      || (r.leaseDebitBytes ?? 0) > 0 || (r.inFlightDebitBytes ?? 0) > 0
      || (r.suppressedLeaseBytes ?? 0) > 0 || (r.activeLeases ?? 0) > 0
    ) {
      this.concurrent += 1;
    }

    if (r.outcome === "refuse" && r.mode === "shadow" && r.enforced !== true) {
      this.wouldBlock += 1;
      m.wouldBlock += 1;
    }

    if (r.outcome === "allow" && r.reason === "fits" && r.projectedAvailableBytes !== null && r.requiredBytes !== null) {
      this.checkedAllows += 1;
      m.checkedAllows += 1;
      const projected = r.projectedAvailableBytes;
      const required = r.requiredBytes;
      const margin = (projected - required) / GIB;
      m.minAllowMarginGiB = m.minAllowMarginGiB === null ? margin : Math.min(m.minAllowMarginGiB, margin);
      const credit = Math.max(0, r.evictionCreditBytes ?? 0);
      const suppressed = Math.max(0, r.suppressedLeaseBytes ?? 0);
      if (credit > 0 && projected - credit < required) { this.creditDependent += 1; m.creditDependentAllows += 1; }
      if (suppressed > 0 && projected - suppressed < required) { this.suppressionDependent += 1; m.suppressionDependentAllows += 1; }
      if (credit + suppressed > 0 && projected - credit - suppressed < required) { this.residencyDependent += 1; m.residencyDependentAllows += 1; }
    }
  }

  build(): ShadowReport {
    const { oomKillStart, oomKillEnd } = this.options;
    let oomKillDelta: number | null = null;
    const caveats = [
      "A false allow (an allow whose realised minimum usable memory fell below the reserve) is not visible in the decision log; use the oom_kill delta and host memory samples for that criterion.",
      "Residency-dependent allows (credit and suppressed leases together) rest on residency continuity that /running cannot prove (INFER-557); enforce must not trust them until a residency generation exists. The count is a lower bound: a suppressed lease of a model without a declared budget logs no suppressed bytes.",
    ];
    if (oomKillStart !== undefined && oomKillEnd !== undefined) {
      if (oomKillEnd >= oomKillStart) oomKillDelta = oomKillEnd - oomKillStart;
      else caveats.push("The oom_kill counter went down (a reboot or reset in the window), so no delta is reported.");
    }
    if (this.modes.has("enforce")) caveats.push("The window contains enforce-mode decisions; wouldBlock counts shadow refusals only.");
    const perModel: Record<string, ModelSummary> = {};
    for (const [model, m] of [...this.perModel].sort(([a], [b]) => a.localeCompare(b))) {
      perModel[model] = { ...m, byReason: sorted(m.byReason) };
    }
    const hasRecords = this.records > 0;
    return {
      window: hasRecords
        ? {
          from: new Date(this.first).toISOString(),
          to: new Date(this.last).toISOString(),
          durationMs: this.last - this.first,
          hours: Math.floor(((this.last - this.first) / 3_600_000) * 10) / 10,
        }
        : { from: null, to: null, durationMs: null, hours: null },
      records: this.records,
      malformedLines: this.malformed,
      legacyRecords: this.legacy,
      modes: sorted(this.modes),
      byOutcome: sorted(this.byOutcome),
      byReason: sorted(this.byReason),
      checkedAllows: this.checkedAllows,
      creditDependentAllows: this.creditDependent,
      suppressionDependentAllows: this.suppressionDependent,
      residencyDependentAllows: this.residencyDependent,
      concurrentDecisions: this.concurrent,
      contendedDecisions: this.contended,
      wouldBlock: this.wouldBlock,
      observationFailures: { ...this.failures },
      residencyGeneration: { byStatus: sorted(this.generationStatus), decisionsWithUnprovenResidents: this.unprovenDecisions },
      startupConfigs: (() => {
        const bounds = {
          since: this.sinceMs === null ? null : new Date(this.sinceMs).toISOString(),
          until: this.untilMs === null ? null : new Date(this.untilMs).toISOString(),
        };
        const emptyRange = this.sinceMs !== null && this.untilMs !== null && this.untilMs <= this.sinceMs;
        if (emptyRange) {
          return {
            bounds,
            count: 0,
            baselineBudgets: null,
            malformedLines: this.startupConfigMalformed,
            coverageComplete: false,
            minBudgets: null,
            maxBudgets: null,
            latestBudgets: null,
            latestMode: null,
            latestJobEnforce: null,
            anyActiveZeroBudgets: false,
          };
        }
        const baseline = this.baselineConfig !== null && (this.sinceMs === null || this.earliestConfigTs !== this.sinceMs)
          ? this.baselineConfig
          : null;
        const hasInWindow = this.startupConfigCount > 0;
        if (!hasInWindow && baseline === null) {
          return {
            bounds,
            count: 0,
            baselineBudgets: null,
            malformedLines: this.startupConfigMalformed,
            coverageComplete: false,
            minBudgets: null,
            maxBudgets: null,
            latestBudgets: null,
            latestMode: null,
            latestJobEnforce: null,
            anyActiveZeroBudgets: false,
          };
        }
        const minBudgets = hasInWindow
          ? (baseline === null ? this.minBudgets : Math.min(baseline.budgetCount, this.minBudgets))
          : baseline!.budgetCount;
        const maxBudgets = hasInWindow
          ? (baseline === null ? this.maxBudgets : Math.max(baseline.budgetCount, this.maxBudgets))
          : baseline!.budgetCount;
        return {
          bounds,
          count: this.startupConfigCount,
          baselineBudgets: baseline === null ? null : baseline.budgetCount,
          malformedLines: this.startupConfigMalformed,
          coverageComplete: this.startupConfigMalformed === 0,
          minBudgets,
          maxBudgets,
          latestBudgets: hasInWindow ? this.latestBudgets : baseline!.budgetCount,
          latestMode: hasInWindow ? this.latestMode : baseline!.mode,
          latestJobEnforce: hasInWindow ? this.latestJobEnforce : baseline!.jobEnforce,
          anyActiveZeroBudgets: this.inWindowActiveZeroBudgets || (baseline !== null && isActiveZeroBudget(baseline)),
        };
      })(),
      oomKillDelta,
      perModel,
      caveats,
    };
  }
}

/**
 * Splits a character stream into lines without ever holding more than MAX_LINE_CHARS of one line:
 * the rest of an overlong line is discarded up to its newline (Codex round 2 on #563).
 */
export class BoundedLineSplitter {
  private buffer = "";
  private overlong = false;

  constructor(private readonly onLine: (line: string, overlong: boolean) => void, private readonly cap = MAX_LINE_CHARS) {}

  push(chunk: string): void {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      const end = nl < 0 ? chunk.length : nl;
      this.append(chunk.slice(start, end));
      if (nl < 0) return;
      this.emit();
      start = nl + 1;
    }
  }

  end(): void {
    if (this.buffer !== "" || this.overlong) this.emit();
  }

  private append(part: string): void {
    if (this.overlong) return;
    if (this.buffer.length + part.length > this.cap) {
      this.buffer += part.slice(0, this.cap - this.buffer.length);
      this.overlong = true;
      return;
    }
    this.buffer += part;
  }

  private emit(): void {
    const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
    const overlong = this.overlong;
    this.buffer = "";
    this.overlong = false;
    this.onLine(line, overlong);
  }
}

/** Convenience for whole-text input (tests, small exports). */
export function buildShadowReportFromText(text: string, options: ReportOptions = {}): ShadowReport {
  const builder = new ShadowReportBuilder(options);
  for (const line of text.split(/\r?\n/)) builder.addLine(line);
  return builder.build();
}

/** Render the report as Markdown for a ticket comment (aggregate numbers only). */
export function renderShadowReport(report: ShadowReport): string {
  const lines: string[] = [];
  const pct = (n: number, d: number): string => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)} %`);
  lines.push(`## Host-memory admission shadow report`);
  lines.push("");
  lines.push(`Window: ${report.window.from ?? "-"} to ${report.window.to ?? "-"} (${report.window.hours ?? 0} h), ${report.records} decisions, ${report.malformedLines} malformed decision lines and ${report.legacyRecords} pre-lease decisions skipped.`);
  lines.push(`Modes: ${Object.entries(report.modes).map(([k, v]) => `${k} ${v}`).join(", ") || "-"}.`);
  lines.push("");
  lines.push(`- Checked allows (\`fits\`, measured): ${report.checkedAllows}`);
  lines.push(`- Allows that need eviction credit: ${report.creditDependentAllows} (${pct(report.creditDependentAllows, report.checkedAllows)})`);
  lines.push(`- Allows that need a suppressed lease: ${report.suppressionDependentAllows} (${pct(report.suppressionDependentAllows, report.checkedAllows)})`);
  lines.push(`- Allows that need credit and suppressed leases together (residency-dependent): ${report.residencyDependentAllows} (${pct(report.residencyDependentAllows, report.checkedAllows)})`);
  lines.push(`- Shadow refusals (enforce would block): ${report.wouldBlock}`);
  lines.push(`- Decisions with concurrent starts: ${report.concurrentDecisions}; mutex contention (\`admission_busy\`): ${report.contendedDecisions}`);
  lines.push(`- Observation failures: residency ${report.observationFailures.residency}, memory ${report.observationFailures.memory}, revalidation ${report.observationFailures.revalidationFailed}`);
  const generation = Object.entries(report.residencyGeneration.byStatus).map(([k, v]) => `${k} ${v}`).join(", ");
  lines.push(`- Residency generation: ${generation || "not logged"}; decisions with unproven residents: ${report.residencyGeneration.decisionsWithUnprovenResidents}`);
  {
    const sc = report.startupConfigs;
    const boundsLabel = sc.bounds.since !== null && sc.bounds.until !== null
      ? `${sc.bounds.since}..${sc.bounds.until}`
      : sc.bounds.since !== null
        ? `since ${sc.bounds.since}`
        : sc.bounds.until !== null
          ? `before ${sc.bounds.until}`
          : "all input";
    const malformedSuffix = sc.malformedLines > 0 ? ` (${sc.malformedLines} malformed startup config line(s) skipped)` : "";
    if (sc.count === 0 && sc.baselineBudgets === null) {
      const incompleteWarning = sc.malformedLines > 0 ? " — WARNING: startup config coverage incomplete" : "";
      lines.push(`- Declared budgets at startup (${boundsLabel}): unavailable${malformedSuffix}${incompleteWarning}`);
    } else {
      const warnings: string[] = [];
      if (sc.malformedLines > 0) warnings.push("WARNING: startup config coverage incomplete");
      if (sc.anyActiveZeroBudgets) warnings.push("WARNING: 0 declared budgets");
      if (sc.minBudgets !== sc.maxBudgets) warnings.push("WARNING: budget count changed across restarts");
      const suffix = warnings.length > 0 ? ` — ${warnings.join("; ")}` : "";
      const scope = sc.count === 0
        ? "baseline active at range start; 0 startup(s) in range"
        : sc.baselineBudgets === null
          ? `min ${sc.minBudgets}, max ${sc.maxBudgets} across ${sc.count} startup(s) in range`
          : `baseline ${sc.baselineBudgets}, min ${sc.minBudgets}, max ${sc.maxBudgets} across ${sc.count} startup(s) in range`;
      const summary = sc.malformedLines > 0
        ? `incomplete (last parsed ${sc.latestBudgets}; ${scope})`
        : `${sc.latestBudgets} (${scope})`;
      lines.push(`- Declared budgets at startup (${boundsLabel}): ${summary}${malformedSuffix}${suffix}`);
    }
  }
  lines.push(`- oom_kill delta: ${report.oomKillDelta ?? "not available"}`);
  lines.push("");
  lines.push(`| Model | Decisions | Checked allows | Would block | Credit-dependent | Suppression-dependent | Residency-dependent | Min allow margin (GiB) | Reasons |`);
  lines.push(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const [model, m] of Object.entries(report.perModel)) {
    const reasons = Object.entries(m.byReason).map(([k, v]) => `${k} ${v}`).join(", ");
    const margin = m.minAllowMarginGiB === null ? "-" : m.minAllowMarginGiB.toFixed(1);
    lines.push(`| ${model} | ${m.decisions} | ${m.checkedAllows} | ${m.wouldBlock} | ${m.creditDependentAllows} | ${m.suppressionDependentAllows} | ${m.residencyDependentAllows} | ${margin} | ${reasons} |`);
  }
  lines.push("");
  for (const caveat of report.caveats) lines.push(`> ${caveat}`);
  return `${lines.join("\n")}\n`;
}
