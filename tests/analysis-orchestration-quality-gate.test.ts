import { describe, it, expect } from "vitest";
import {
  buildStrategyComparisonMarkdown,
  formatSignedDelta,
  type StrategyStats,
} from "../src/analysis/orchestration.js";

// INFER-737: the quality gate used Math.abs(scoreDelta), so a strategy that
// BEAT cloud-only (e.g. 2.00 vs 1.00) was marked as failing. The gate must
// fail only when the strategy is more than 0.30 points WORSE than the
// baseline, and the delta must be printed with an explicit sign.

function makeStats(
  strategyId: string,
  label: string,
  avgScore: number,
  avgCostUsd = 0.01
): StrategyStats {
  return {
    strategyId,
    label,
    tasksCompleted: 7,
    tasksJudged: 7,
    avgScore,
    avgCostUsd,
    totalCostUsd: avgCostUsd * 7,
    avgDurationMs: 1000,
    scoresByTask: {},
  };
}

function render(baselineScore: number, hybridScore: number): string {
  const statsMap = new Map<string, StrategyStats>([
    ["cloud-only", makeStats("cloud-only", "cloud-only", baselineScore)],
    ["hybrid-gemma4", makeStats("hybrid-gemma4", "hybrid-gemma4", hybridScore)],
  ]);
  return buildStrategyComparisonMarkdown("test-batch", statsMap, []);
}

function qualityLine(md: string): string {
  const line = md
    .split("\n")
    .find((l) => l.startsWith("- Quality:"));
  expect(line, "expected a '- Quality:' line in the decision framework").toBeDefined();
  return line!;
}

describe("formatSignedDelta", () => {
  it("prefixes positive deltas with +", () => {
    expect(formatSignedDelta(1)).toBe("+1.00");
    expect(formatSignedDelta(0.3)).toBe("+0.30");
  });

  it("keeps the - sign on negative deltas", () => {
    expect(formatSignedDelta(-0.4)).toBe("-0.40");
  });

  it("never renders -0.00 for zero or negative sub-cent deltas rounding to zero", () => {
    expect(formatSignedDelta(0)).toBe("+0.00");
    expect(formatSignedDelta(-0)).toBe("+0.00");
    expect(formatSignedDelta(1e-13)).toBe("+0.00");
    expect(formatSignedDelta(-1e-13)).toBe("+0.00");
    expect(formatSignedDelta(-0.004)).toBe("+0.00");
    expect(formatSignedDelta(-0.0049)).toBe("+0.00");
    expect(formatSignedDelta(-0.0051)).toBe("-0.01");
    expect(formatSignedDelta(Number.NaN)).toBe("NaN");
  });
});

describe("orchestration quality gate (INFER-737)", () => {
  it("passes a strategy that beats cloud-only (exact repro: 1.00 vs 2.00)", () => {
    const md = render(1.0, 2.0);
    expect(qualityLine(md)).toBe(
      "- Quality: ✓ delta = +1.00 (threshold: >= -0.30)"
    );
  });

  it("passes equal scores and shows +0.00, never -0.00", () => {
    const md = render(1.5, 1.5);
    expect(qualityLine(md)).toBe(
      "- Quality: ✓ delta = +0.00 (threshold: >= -0.30)"
    );
    expect(qualityLine(md)).not.toContain("-0.00");
  });

  it("passes an exact -0.30 delta (within threshold)", () => {
    const md = render(1.5, 1.2);
    expect(qualityLine(md)).toBe(
      "- Quality: ✓ delta = -0.30 (threshold: >= -0.30)"
    );
  });

  it("passes an exact -0.30 delta despite floating-point noise (1.0 vs 1.3)", () => {
    // 1.0 - 1.3 = -0.30000000000000004 in IEEE 754; the gate must still pass.
    const md = render(1.3, 1.0);
    expect(qualityLine(md)).toBe(
      "- Quality: ✓ delta = -0.30 (threshold: >= -0.30)"
    );
  });

  it("fails a delta slightly worse than the threshold (-0.31)", () => {
    const md = render(1.5, 1.19);
    expect(qualityLine(md)).toBe(
      "- Quality: ✗ delta = -0.31 (threshold: >= -0.30)"
    );
  });

  it("fails a clearly worse delta (-0.60)", () => {
    const md = render(1.8, 1.2);
    expect(qualityLine(md)).toBe(
      "- Quality: ✗ delta = -0.60 (threshold: >= -0.30)"
    );
  });

  it("states the gate as 'within 0.3 points of (or above) cloud-only'", () => {
    const md = render(1.0, 2.0);
    expect(md).toContain(
      "scores within **0.3 points** of (or above) cloud-only"
    );
  });

  it("keeps the quality-delta table and decision framework consistent without -0.00", () => {
    const md = render(1.5, 1.496);
    expect(md).toContain("| hybrid-gemma4 | +0.00 |");
    expect(qualityLine(md)).toBe("- Quality: ✓ delta = +0.00 (threshold: >= -0.30)");
    expect(md).not.toContain("-0.00");
  });

  it("fails closed on non-finite score deltas (NaN and Infinity)", () => {
    expect(qualityLine(render(1.5, Number.NaN))).toContain("- Quality: ✗");
    expect(qualityLine(render(1.5, Number.POSITIVE_INFINITY))).toContain("- Quality: ✗");
    expect(qualityLine(render(1.5, Number.NEGATIVE_INFINITY))).toContain("- Quality: ✗");
  });

  it("reaches Verdict: JUSTIFIED when beating baseline alongside cost and coverage gates", () => {
    const statsMap = new Map<string, StrategyStats>([
      ["cloud-only", makeStats("cloud-only", "cloud-only", 1.0, 0.1)],
      [
        "hybrid-gemma4",
        {
          ...makeStats("hybrid-gemma4", "hybrid-gemma4", 2.0, 0.02),
          scoresByTask: { t1: 2, t2: 2, t3: 2, t4: 2, t5: 2 },
        },
      ],
    ]);
    const md = buildStrategyComparisonMarkdown("test-batch", statsMap, []);
    expect(qualityLine(md)).toBe("- Quality: ✓ delta = +1.00 (threshold: >= -0.30)");
    expect(md).toContain("- **Verdict: JUSTIFIED**");
  });
});
