import { describe, it, expect } from "vitest";
import { findSpan, normalizeForMatch } from "../src/homeserver/citation-verifier.js";

// ───────────────────────────────────────────────────────────────────────────────────
// INFER-724 REGRESSION: normalization collapses digit separators, so "3.2" and "32"
// produced the SAME token and a claim of "32 percent" was accepted from a source that
// says "3.2 percent". `findSpan` must compare numbers BY VALUE: a "." between two digits
// is a decimal point (3.2 ≠ 32, in both directions), a "," between two digits is a
// thousands separator (2,500,000 = 2500000), and a number must match as a whole
// (5 percent must not match inside 15 percent). `normalizeForMatch`'s output is unchanged.
// ───────────────────────────────────────────────────────────────────────────────────

describe("[INFER-724] decimal points survive normalization: numbers match by value", () => {
  it("rejects a claim of 32 percent against a source that says 3.2 percent (exact path)", () => {
    const hay = "Revenue grew by 3.2 percent in 2025 according to the annual report.";
    const r = findSpan("Revenue grew by 32 percent in 2025", hay, 0.8);
    expect(r.matched).toBe(false);
  });

  it("rejects a claim of 3.2 percent against a source that says 32 percent (exact path, other direction)", () => {
    const hay = "Revenue grew by 32 percent in 2025 according to the annual report.";
    const r = findSpan("Revenue grew by 3.2 percent in 2025", hay, 0.8);
    expect(r.matched).toBe(false);
  });

  it("rejects 1.5 against 15 and 0.75 against 75, in both directions", () => {
    expect(
      findSpan("the ratio settled at 1.5 after the vote", "the ratio settled at 15 after the vote", 0.8).matched
    ).toBe(false);
    expect(
      findSpan("the ratio settled at 15 after the vote", "the ratio settled at 1.5 after the vote", 0.8).matched
    ).toBe(false);
    expect(
      findSpan("the share fell to 0.75 of the prior value", "the share fell to 75 of the prior value", 0.8).matched
    ).toBe(false);
    expect(
      findSpan("the share fell to 75 of the prior value", "the share fell to 0.75 of the prior value", 0.8).matched
    ).toBe(false);
  });

  it("still matches numbers that differ only in thousands separators (comma does not change value)", () => {
    const hay = "The company raised 2,500,000 dollars in total funding last year.";
    expect(findSpan("2,500,000 dollars in total funding", hay, 0.8).matched).toBe(true);
    expect(findSpan("2500000 dollars in total funding", hay, 0.8).matched).toBe(true);
    const hay2 = "The unit price was 1,234.56 euros per item.";
    expect(findSpan("1,234.56 euros per item", hay2, 0.8).matched).toBe(true);
    expect(findSpan("1234.56 euros per item", hay2, 0.8).matched).toBe(true);
  });

  it("matches a number as a whole: 5 percent does not match inside 15 percent", () => {
    expect(findSpan("5 percent", "The fund grew 15 percent in 2025.", 0.8).matched).toBe(false);
  });

  it("matches a decimal as a whole: 3.2 percent does not match inside 13.2 percent", () => {
    expect(findSpan("3.2 percent", "The fund grew 13.2 percent in 2025.", 0.8).matched).toBe(false);
  });

  it("still matches the right place when the source holds the wrong number in another place", () => {
    const hay =
      "The first draft reported 32 percent growth, the final draft reported 3.2 percent growth.";
    const r = findSpan("3.2 percent growth", hay, 0.8);
    expect(r.matched).toBe(true);
    expect(r.span).toContain("3.2 percent growth");
  });

  it("rejects a wrong decimal in the fuzzy path too", () => {
    const hay = "The GDP grew by 32 percent in 2023 according to the report.";
    const r = findSpan("the GDP grew by 3.2 percent indeed", hay, 0.8);
    expect(r.matched).toBe(false);
  });

  it("still fuzzy-matches a faithful paraphrase that keeps the same decimal value", () => {
    const hay = "The GDP grew by 3.2 percent in 2023 according to the report.";
    const r = findSpan("the GDP grew by 3.2 percent indeed", hay, 0.8);
    expect(r.matched).toBe(true);
  });

  it("leaves normalizeForMatch's output unchanged (it collapses separators; the fix is in findSpan)", () => {
    expect(normalizeForMatch("revenue 7.5 billion")).toBe("revenue 75 billion");
    expect(normalizeForMatch("price 1,234.56 each")).toBe("price 123456 each");
    expect(normalizeForMatch("$2,500,000")).toBe("2500000");
  });
});