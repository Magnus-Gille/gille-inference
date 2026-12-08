import { describe, expect, it } from "vitest";
import {
  buildShadowReport,
  parseAdmissionLog,
  renderShadowReport,
} from "../src/homeserver/host-memory-shadow-report.js";

const GIB = 1024 ** 3;
function line(fields: Record<string, unknown>, prefix = "Dec 09 10:00:00 m5 node[1]: "): string {
  return prefix + JSON.stringify({
    event: "host_memory_admission",
    ts: "2026-12-09T10:00:00.000Z",
    mode: "shadow",
    model: "gemma4",
    outcome: "allow",
    reason: "fits",
    enforced: false,
    ...fields,
  });
}

describe("parseAdmissionLog", () => {
  it("reads decision lines with or without a journal prefix and skips everything else", () => {
    const text = [
      line({}),
      line({}, ""),
      "Dec 09 10:00:01 m5 node[1]: unrelated log line",
      '{"event":"access","ts":"2026-12-09T10:00:00Z"}',
      "Dec 09 10:00:02 m5 node[1]: host_memory_admission {not json",
      line({ model: 7 }),
    ].join("\n");
    const { records, skippedLines } = parseAdmissionLog(text);
    expect(records).toHaveLength(2);
    expect(skippedLines).toBe(2);
  });
});

describe("buildShadowReport", () => {
  const allow = (projectedGiB: number, requiredGiB: number, extra: Record<string, unknown> = {}) => line({
    projectedAvailableBytes: projectedGiB * GIB,
    requiredBytes: requiredGiB * GIB,
    ...extra,
  });

  it("flags allows that only fit through eviction credit or a suppressed lease", () => {
    const { records, skippedLines } = parseAdmissionLog([
      allow(40, 36),
      allow(40, 36, { evictionCreditBytes: 10 * GIB }),
      allow(40, 36, { evictionCreditBytes: 2 * GIB }),
      allow(40, 36, { suppressedLeaseBytes: 24 * GIB }),
    ].join("\n"));
    const r = buildShadowReport(records, skippedLines);
    expect(r.checkedAllows).toBe(4);
    expect(r.creditDependentAllows).toBe(1);
    expect(r.suppressionDependentAllows).toBe(1);
    expect(r.concurrentDecisions).toBe(1);
    expect(r.perModel["gemma4"]!.minAllowMarginGiB).toBe(4);
  });

  it("counts shadow refusals as would-block, but not enforced refusals", () => {
    const { records } = parseAdmissionLog([
      line({ outcome: "refuse", reason: "insufficient_memory", model: "qwen35-122b-a10b" }),
      line({ outcome: "refuse", reason: "budget_unknown", model: "flint" }),
      line({ outcome: "refuse", reason: "insufficient_memory", mode: "enforce", enforced: true }),
    ].join("\n"));
    const r = buildShadowReport(records, 0);
    expect(r.wouldBlock).toBe(2);
    expect(r.perModel["qwen35-122b-a10b"]!.wouldBlock).toBe(1);
    expect(r.byReason).toMatchObject({ insufficient_memory: 2, budget_unknown: 1 });
    expect(r.caveats.join(" ")).toContain("enforce-mode");
  });

  it("filters by window and reports observation failures without quoting them", () => {
    const { records } = parseAdmissionLog([
      line({ ts: "2026-12-08T20:00:00.000Z" }),
      line({ ts: "2026-12-09T00:00:00.000Z", residencyError: "secret detail", revalidation: "failed" }),
      line({ ts: "2026-12-09T06:00:00.000Z", memoryError: "x" }),
      line({ ts: "2026-12-12T00:00:00.000Z" }),
    ].join("\n"));
    const r = buildShadowReport(records, 0, {
      since: "2026-12-08T20:59:00Z", until: "2026-12-12T00:00:00Z", oomKillStart: 78, oomKillEnd: 78,
    });
    expect(r.records).toBe(2);
    expect(r.window.hours).toBe(6);
    expect(r.observationFailures).toEqual({ residency: 1, memory: 1, revalidationFailed: 1 });
    expect(r.oomKillDelta).toBe(0);
    const md = renderShadowReport(r);
    expect(md).not.toContain("secret detail");
    expect(md).toContain("| gemma4 | 2 |");
  });

  it("rejects an invalid window bound", () => {
    expect(() => buildShadowReport([], 0, { since: "yesterday" })).toThrow(/--since/);
  });

  it("handles an empty log", () => {
    const r = buildShadowReport([], 0);
    expect(r.records).toBe(0);
    expect(renderShadowReport(r)).toContain("0 decisions");
  });
});
