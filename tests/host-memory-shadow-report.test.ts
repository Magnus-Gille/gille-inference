import { describe, expect, it } from "vitest";
import {
  BoundedLineSplitter,
  MAX_LINE_CHARS,
  ShadowReportBuilder,
  buildShadowReportFromText,
  parseAdmissionLine,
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
    projectedAvailableBytes: 40 * GIB,
    requiredBytes: 36 * GIB,
    suppressedLeaseBytes: 0,
    ...fields,
  });
}

describe("parseAdmissionLine", () => {
  it("reads decision lines with or without a journal prefix and skips everything else", () => {
    expect(parseAdmissionLine(line({}))).toMatchObject({ model: "gemma4", reason: "fits" });
    expect(parseAdmissionLine(line({}, ""))).toMatchObject({ model: "gemma4" });
    expect(parseAdmissionLine("Dec 09 10:00:01 m5 node[1]: unrelated log line")).toBe("skip");
    expect(parseAdmissionLine('{"event":"access","ts":"2026-12-09T10:00:00Z"}')).toBe("skip");
    expect(parseAdmissionLine("m5 node[1]: host_memory_admission {not json")).toBe("malformed");
  });

  it("treats invalid enums, timestamps, unmeasured fits and overlong lines as malformed", () => {
    expect(parseAdmissionLine(line({ outcome: "maybe" }))).toBe("malformed");
    expect(parseAdmissionLine(line({ reason: "secret prompt text" }))).toBe("malformed");
    expect(parseAdmissionLine(line({ mode: "SHADOW" }))).toBe("malformed");
    expect(parseAdmissionLine(line({ ts: "yesterday" }))).toBe("malformed");
    expect(parseAdmissionLine(line({ projectedAvailableBytes: null }))).toBe("malformed");
    expect(parseAdmissionLine(line({ requiredBytes: "36" }))).toBe("malformed");
    const long = line({ pad: "x".repeat(MAX_LINE_CHARS) });
    expect(parseAdmissionLine(long)).toBe("malformed");
  });

  it("reports unsafe model labels as other", () => {
    for (const model of ["constructor value", "__proto__", "a/b", 7, "", "x".repeat(65)]) {
      const r = parseAdmissionLine(line({ model }));
      expect(r).not.toBe("malformed");
      expect((r as { model: string }).model).toBe("other");
    }
    expect((parseAdmissionLine(line({ model: "qwen35-122b-a10b" })) as { model: string }).model).toBe("qwen35-122b-a10b");
  });
});

describe("shadow report", () => {
  const allow = (projectedGiB: number, requiredGiB: number, extra: Record<string, unknown> = {}) => line({
    projectedAvailableBytes: projectedGiB * GIB,
    requiredBytes: requiredGiB * GIB,
    ...extra,
  });

  it("flags allows that only fit through eviction credit, a suppressed lease, or both together", () => {
    const r = buildShadowReportFromText([
      allow(40, 36),
      allow(40, 36, { evictionCreditBytes: 10 * GIB }),
      allow(40, 36, { evictionCreditBytes: 2 * GIB }),
      allow(40, 36, { suppressedLeaseBytes: 24 * GIB }),
      // Neither alone is decisive, together they are (the INFER-557 risk).
      allow(30, 20, { evictionCreditBytes: 8 * GIB, suppressedLeaseBytes: 8 * GIB }),
    ].join("\n"));
    expect(r.checkedAllows).toBe(5);
    expect(r.creditDependentAllows).toBe(1);
    expect(r.suppressionDependentAllows).toBe(1);
    expect(r.residencyDependentAllows).toBe(3);
    expect(r.perModel["gemma4"]!.minAllowMarginGiB).toBe(4);
  });

  it("counts only the combined case when neither credit nor suppression alone is decisive", () => {
    const r = buildShadowReportFromText(allow(30, 20, { evictionCreditBytes: 8 * GIB, suppressedLeaseBytes: 8 * GIB }));
    expect(r.creditDependentAllows).toBe(0);
    expect(r.suppressionDependentAllows).toBe(0);
    expect(r.residencyDependentAllows).toBe(1);
  });

  it("counts unbudgeted concurrent starts as concurrent and admission_busy as contended", () => {
    const r = buildShadowReportFromText([
      line({ outcome: "refuse", reason: "inflight_budget_unknown", projectedAvailableBytes: null }),
      line({ outcome: "refuse", reason: "admission_busy", projectedAvailableBytes: null }),
      allow(40, 36, { leaseDebitBytes: 4 * GIB }),
      allow(40, 36),
    ].join("\n"));
    expect(r.concurrentDecisions).toBe(2);
    expect(r.contendedDecisions).toBe(1);
  });

  it("counts shadow refusals as would-block, but not enforce-mode refusals", () => {
    const r = buildShadowReportFromText([
      line({ outcome: "refuse", reason: "insufficient_memory", model: "qwen35-122b-a10b" }),
      line({ outcome: "refuse", reason: "budget_unknown", model: "flint" }),
      line({ outcome: "refuse", reason: "insufficient_memory", mode: "enforce", enforced: true }),
      // An enforce-mode refusal that lacks the enforced flag is still not a shadow refusal.
      line({ outcome: "refuse", reason: "insufficient_memory", mode: "enforce", enforced: undefined }),
      line({ outcome: "refuse", reason: "insufficient_memory", enforced: true }),
    ].join("\n"));
    expect(r.wouldBlock).toBe(2);
    expect(r.perModel["qwen35-122b-a10b"]!.wouldBlock).toBe(1);
    expect(r.byReason).toMatchObject({ insufficient_memory: 4, budget_unknown: 1 });
    expect(r.caveats.join(" ")).toContain("enforce-mode");
  });

  it("filters by window, counts malformed lines and reports observation failures without quoting them", () => {
    const r = buildShadowReportFromText([
      line({ ts: "2026-12-08T20:00:00.000Z" }),
      line({ ts: "2026-12-09T00:00:00.000Z", residencyError: "secret detail", revalidation: "failed" }),
      line({ ts: "2026-12-09T06:00:00.000Z", memoryError: "x" }),
      line({ ts: "2026-12-12T00:00:00.000Z" }),
      line({ reason: "leaked prompt" }),
    ].join("\n"), {
      since: "2026-12-08T21:34:00Z", until: "2026-12-12T00:00:00Z", oomKillStart: 78, oomKillEnd: 78,
    });
    expect(r.records).toBe(2);
    expect(r.malformedLines).toBe(1);
    expect(r.window.hours).toBe(6);
    expect(r.observationFailures).toEqual({ residency: 1, memory: 1, revalidationFailed: 1 });
    expect(r.oomKillDelta).toBe(0);
    const md = renderShadowReport(r);
    expect(md).not.toContain("secret detail");
    expect(md).not.toContain("leaked prompt");
    expect(md).toContain("| gemma4 | 2 |");
  });

  it("reports no oom delta when the counter went down", () => {
    const r = buildShadowReportFromText("", { oomKillStart: 80, oomKillEnd: 3 });
    expect(r.oomKillDelta).toBeNull();
    expect(r.caveats.join(" ")).toContain("went down");
  });

  it("rejects invalid window bounds and oom counters", () => {
    expect(() => new ShadowReportBuilder({ since: "yesterday" })).toThrow(/--since/);
    expect(() => new ShadowReportBuilder({ until: "soon" })).toThrow(/--until/);
    expect(() => new ShadowReportBuilder({ oomKillStart: -1 })).toThrow(/oom_kill/);
    expect(() => new ShadowReportBuilder({ oomKillEnd: 1.5 })).toThrow(/oom_kill/);
  });

  it("handles an empty log", () => {
    const r = buildShadowReportFromText("");
    expect(r.records).toBe(0);
    expect(r.window).toEqual({ from: null, to: null, durationMs: null, hours: null });
    expect(renderShadowReport(r)).toContain("0 decisions");
  });

  it("keeps pre-lease decisions out of every gate C total and the window", () => {
    const legacy = (ts: string) => line({ ts, suppressedLeaseBytes: undefined });
    const r = buildShadowReportFromText([
      legacy("2026-12-06T00:00:00.000Z"),
      legacy("2026-12-07T00:00:00.000Z"),
      line({ ts: "2026-12-09T00:00:00.000Z" }),
      line({ outcome: "refuse", reason: "admission_busy", suppressedLeaseBytes: undefined, ts: "2026-12-09T01:00:00.000Z" }),
    ].join("\n"));
    expect(r.legacyRecords).toBe(2);
    expect(r.records).toBe(2);
    expect(r.checkedAllows).toBe(1);
    expect(r.window.hours).toBe(1);
    expect(parseAdmissionLine(line({ suppressedLeaseBytes: null }))).toBe("malformed");
  });

  it("never rounds the window up to a threshold it has not reached", () => {
    const r = buildShadowReportFromText([
      line({ ts: "2026-12-08T21:34:00.000Z" }),
      line({ ts: "2026-12-11T21:32:00.000Z" }),
    ].join("\n"));
    expect(r.window.durationMs).toBe((71 * 60 + 58) * 60_000);
    expect(r.window.hours).toBe(71.9);
    expect(renderShadowReport(r)).toContain("(71.9 h)");
  });
});

describe("residency generation in the report", () => {
  it("tallies generation statuses and decisions with unproven residents", () => {
    const r = buildShadowReportFromText([
      line({ creditGeneration: "changed", unprovenResidents: 1 }),
      line({ creditGeneration: "proven", unprovenResidents: 0 }),
      line({ creditGeneration: "free text" }),
      line({}),
    ].join("\n"));
    expect(r.residencyGeneration).toEqual({ byStatus: { changed: 1, proven: 1 }, decisionsWithUnprovenResidents: 1 });
    expect(renderShadowReport(r)).toContain("decisions with unproven residents: 1");
    expect(renderShadowReport(r)).not.toContain("free text");
  });
});

describe("BoundedLineSplitter", () => {
  function split(chunks: string[], cap: number) {
    const out: Array<[string, boolean]> = [];
    const s = new BoundedLineSplitter((line, overlong) => out.push([line, overlong]), cap);
    for (const c of chunks) s.push(c);
    s.end();
    return out;
  }

  it("splits across chunks and strips CR", () => {
    expect(split(["ab", "c\r\nde", "f\n", "g"], 10)).toEqual([["abc", false], ["def", false], ["g", false]]);
  });

  it("caps an overlong line while reading and discards the rest through its newline", () => {
    expect(split(["0123", "456789", "abc\nok\n"], 5)).toEqual([["01234", true], ["ok", false]]);
  });

  it("counts an overlong line as malformed only when it is an admission decision", () => {
    const b = new ShadowReportBuilder();
    b.addOverlongLine("unrelated text");
    b.addOverlongLine('{"event":"host_memory_admission","pad":"xxx');
    expect(b.build().malformedLines).toBe(1);
  });
});
