/**
 * Gate C evidence for host-memory admission (INFER-555, INFER-352, ADR-008).
 *
 * Reads the gateway's content-blind `host_memory_admission` decision records (one JSON object per
 * line, as the gateway writes them to stdout/journal) and aggregates what gate C needs before
 * enforce can be considered:
 *  - decisions by outcome and reason, per model;
 *  - allows that only fit because of eviction credit, and allows that only fit because a held lease
 *    for a `ready` model was suppressed (both rest on the same-id reload gap, INFER-557);
 *  - concurrency (decisions with a lease or in-flight debit);
 *  - the margin of allows (projected minus required);
 *  - shadow refusals, i.e. starts enforce would have blocked;
 *  - observation failures (residency/memory/revalidation), counted, never quoted.
 *
 * Pure and read-only: no host access, no model names beyond the gateway's own canonical labels,
 * and no prompt or key material (the records contain none). It cannot by itself prove "no false
 * allow": that needs the realised memory minimum after each allow, which the decision log does not
 * hold. The report says so and takes the host oom_kill counter delta as the outer check.
 */

export interface AdmissionRecord {
  ts: string;
  mode: string;
  model: string;
  outcome: string;
  reason: string;
  enforced?: boolean;
  requiredBytes?: number | null;
  projectedAvailableBytes?: number | null;
  evictionCreditBytes?: number | null;
  inFlightDebitBytes?: number | null;
  leaseDebitBytes?: number | null;
  suppressedLeaseBytes?: number | null;
  usableAvailableBytes?: number | null;
  revalidation?: unknown;
  activeLeases?: number;
  residencyError?: unknown;
  memoryError?: unknown;
}

const GIB = 1024 ** 3;

/**
 * Extract decision records from raw log text. Each line may carry a journal prefix before the JSON
 * object. Lines that are not admission decisions, or not valid JSON, are counted and skipped.
 */
export function parseAdmissionLog(text: string): { records: AdmissionRecord[]; skippedLines: number } {
  const records: AdmissionRecord[] = [];
  let skippedLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("host_memory_admission")) continue;
    const start = line.indexOf("{");
    if (start < 0) { skippedLines += 1; continue; }
    let value: unknown;
    try {
      value = JSON.parse(line.slice(start));
    } catch {
      skippedLines += 1;
      continue;
    }
    if (!isRecord(value)) { skippedLines += 1; continue; }
    records.push(value);
  }
  return { records, skippedLines };
}

function isRecord(value: unknown): value is AdmissionRecord {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v["event"] === "host_memory_admission"
    && typeof v["ts"] === "string"
    && typeof v["mode"] === "string"
    && typeof v["model"] === "string"
    && typeof v["outcome"] === "string"
    && typeof v["reason"] === "string";
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export interface ModelSummary {
  decisions: number;
  byReason: Record<string, number>;
  /** Allows decided by the memory check (reason `fits`). */
  checkedAllows: number;
  /** Shadow-mode refusals: starts enforce would have blocked. */
  wouldBlock: number;
  creditDependentAllows: number;
  suppressionDependentAllows: number;
  /** Smallest projected-minus-required margin among checked allows, in GiB. */
  minAllowMarginGiB: number | null;
}

export interface ShadowReport {
  window: { from: string | null; to: string | null; hours: number | null };
  records: number;
  skippedLines: number;
  modes: Record<string, number>;
  byOutcome: Record<string, number>;
  byReason: Record<string, number>;
  checkedAllows: number;
  creditDependentAllows: number;
  suppressionDependentAllows: number;
  /** Decisions with any lease or in-flight debit, or a held lease (concurrent starts). */
  concurrentDecisions: number;
  wouldBlock: number;
  observationFailures: { residency: number; memory: number; revalidationFailed: number };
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

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

export function buildShadowReport(
  records: AdmissionRecord[],
  skippedLines: number,
  options: ReportOptions = {},
): ShadowReport {
  const sinceMs = options.since === undefined ? null : Date.parse(options.since);
  const untilMs = options.until === undefined ? null : Date.parse(options.until);
  if (sinceMs !== null && Number.isNaN(sinceMs)) throw new Error("invalid --since timestamp");
  if (untilMs !== null && Number.isNaN(untilMs)) throw new Error("invalid --until timestamp");

  const inWindow = records.filter((r) => {
    const t = Date.parse(r.ts);
    if (Number.isNaN(t)) return false;
    if (sinceMs !== null && t < sinceMs) return false;
    if (untilMs !== null && t >= untilMs) return false;
    return true;
  });

  const report: ShadowReport = {
    window: { from: null, to: null, hours: null },
    records: inWindow.length,
    skippedLines,
    modes: {},
    byOutcome: {},
    byReason: {},
    checkedAllows: 0,
    creditDependentAllows: 0,
    suppressionDependentAllows: 0,
    concurrentDecisions: 0,
    wouldBlock: 0,
    observationFailures: { residency: 0, memory: 0, revalidationFailed: 0 },
    oomKillDelta: options.oomKillStart !== undefined && options.oomKillEnd !== undefined
      ? options.oomKillEnd - options.oomKillStart : null,
    perModel: {},
    caveats: [
      "A false allow (an allow whose realised minimum usable memory fell below the reserve) is not visible in the decision log; use the oom_kill delta and host memory samples for that criterion.",
      "Credit- and suppression-dependent allows rest on residency continuity that /running cannot prove (INFER-557); they are the allows enforce must not trust until a residency generation exists.",
    ],
  };

  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const r of inWindow) {
    const t = Date.parse(r.ts);
    first = Math.min(first, t);
    last = Math.max(last, t);
    bump(report.modes, r.mode);
    bump(report.byOutcome, r.outcome);
    bump(report.byReason, r.reason);
    const m = (report.perModel[r.model] ??= {
      decisions: 0, byReason: {}, checkedAllows: 0, wouldBlock: 0,
      creditDependentAllows: 0, suppressionDependentAllows: 0, minAllowMarginGiB: null,
    });
    m.decisions += 1;
    bump(m.byReason, r.reason);

    if (r.residencyError !== undefined) report.observationFailures.residency += 1;
    if (r.memoryError !== undefined) report.observationFailures.memory += 1;
    if (r.revalidation === "failed") report.observationFailures.revalidationFailed += 1;

    const leaseDebit = num(r.leaseDebitBytes) ?? 0;
    const inFlight = num(r.inFlightDebitBytes) ?? 0;
    const suppressed = num(r.suppressedLeaseBytes) ?? 0;
    if (leaseDebit > 0 || inFlight > 0 || suppressed > 0 || (r.activeLeases ?? 0) > 0) report.concurrentDecisions += 1;

    if (r.outcome === "refuse" && r.enforced !== true) {
      report.wouldBlock += 1;
      m.wouldBlock += 1;
    }

    if (r.outcome === "allow" && r.reason === "fits") {
      report.checkedAllows += 1;
      m.checkedAllows += 1;
      const projected = num(r.projectedAvailableBytes);
      const required = num(r.requiredBytes);
      if (projected !== null && required !== null) {
        const margin = (projected - required) / GIB;
        m.minAllowMarginGiB = m.minAllowMarginGiB === null ? margin : Math.min(m.minAllowMarginGiB, margin);
        const credit = num(r.evictionCreditBytes) ?? 0;
        if (credit > 0 && projected - credit < required) {
          report.creditDependentAllows += 1;
          m.creditDependentAllows += 1;
        }
        if (suppressed > 0 && projected - suppressed < required) {
          report.suppressionDependentAllows += 1;
          m.suppressionDependentAllows += 1;
        }
      }
    }
  }
  if (inWindow.length > 0) {
    report.window = {
      from: new Date(first).toISOString(),
      to: new Date(last).toISOString(),
      hours: Math.round(((last - first) / 3_600_000) * 10) / 10,
    };
  }
  if (report.modes["enforce"] !== undefined) {
    report.caveats.push("The window contains enforce-mode decisions; wouldBlock counts shadow refusals only.");
  }
  return report;
}

/** Render the report as Markdown for a ticket comment (aggregate numbers only). */
export function renderShadowReport(report: ShadowReport): string {
  const lines: string[] = [];
  const pct = (n: number, d: number): string => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)} %`);
  lines.push(`## Host-memory admission shadow report`);
  lines.push("");
  lines.push(`Window: ${report.window.from ?? "-"} to ${report.window.to ?? "-"} (${report.window.hours ?? 0} h), ${report.records} decisions, ${report.skippedLines} unparsable lines skipped.`);
  lines.push(`Modes: ${Object.entries(report.modes).map(([k, v]) => `${k} ${v}`).join(", ") || "-"}.`);
  lines.push("");
  lines.push(`- Checked allows (\`fits\`): ${report.checkedAllows}`);
  lines.push(`- Allows that need eviction credit: ${report.creditDependentAllows} (${pct(report.creditDependentAllows, report.checkedAllows)})`);
  lines.push(`- Allows that need a suppressed lease: ${report.suppressionDependentAllows} (${pct(report.suppressionDependentAllows, report.checkedAllows)})`);
  lines.push(`- Shadow refusals (enforce would block): ${report.wouldBlock}`);
  lines.push(`- Decisions with concurrent starts: ${report.concurrentDecisions}`);
  lines.push(`- Observation failures: residency ${report.observationFailures.residency}, memory ${report.observationFailures.memory}, revalidation ${report.observationFailures.revalidationFailed}`);
  lines.push(`- oom_kill delta: ${report.oomKillDelta ?? "not given"}`);
  lines.push("");
  lines.push(`| Model | Decisions | Checked allows | Would block | Credit-dependent | Suppression-dependent | Min allow margin (GiB) | Reasons |`);
  lines.push(`| --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const [model, m] of Object.entries(report.perModel).sort(([a], [b]) => a.localeCompare(b))) {
    const reasons = Object.entries(m.byReason).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(", ");
    const margin = m.minAllowMarginGiB === null ? "-" : m.minAllowMarginGiB.toFixed(1);
    lines.push(`| ${model} | ${m.decisions} | ${m.checkedAllows} | ${m.wouldBlock} | ${m.creditDependentAllows} | ${m.suppressionDependentAllows} | ${margin} | ${reasons} |`);
  }
  lines.push("");
  for (const caveat of report.caveats) lines.push(`> ${caveat}`);
  return `${lines.join("\n")}\n`;
}
