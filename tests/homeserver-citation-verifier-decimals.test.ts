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

describe("[INFER-724] number values at the edges", () => {
  const matched = (needle: string, hay: string, threshold = 0.8) => findSpan(needle, hay, threshold).matched;

  it("finds the right number although an equally worded sentence before it holds a wrong one", () => {
    const r = findSpan("Revenue grew by 32 percent overall", "Revenue grew by 3.2 percent overall. Revenue grew by 32 percent annually.", 0.8);
    expect(r.matched).toBe(true);
    expect(r.span).toContain("grew by 32");
    expect(r.span).not.toContain("3.2");
  });

  it("does not take the number from another statement", () => {
    expect(matched("32 percent of the vote", "4 percent of the vote in 32 districts", 0.45)).toBe(false);
    expect(matched("The rate for May was 5 percent", "The rate for May was 6 percent. The rate for June was 5 percent.", 0.45)).toBe(false);
    expect(matched("Revenue grew by 32 percent", "Revenue grew by several percent. The 32 percent tax remained.", 0.45)).toBe(false);
    expect(matched("Revenue grew by 3 percent in total", "Revenue grew by 4 percent in Q3", 0.45)).toBe(false);
  });

  it("compares digits, so long totals keep their last ones", () => {
    expect(matched("The annual total was 9007199254740993 dollars", "The annual total was 9007199254740992 dollars", 0.45)).toBe(false);
  });

  it("checks a number written together with letters", () => {
    expect(matched("The mass was 32kg", "The mass was 3.2kg")).toBe(false);
    expect(matched("The mass was 3.2kg", "The mass was 32kg")).toBe(false);
    expect(matched("The mass was 3.2kg", "The mass was 3.2kg")).toBe(true);
    for (const same of ["32 kg", "32 kilograms"]) {
      expect(matched("the mass of the whole box was 32kg", `the mass of the whole box was ${same}`)).toBe(true);
    }
    for (const other of ["3.2 kg", "45 kilograms"]) {
      expect(matched("the mass of the whole box was 32kg", `the mass of the whole box was ${other}`)).toBe(false);
    }
    expect(matched("Sales rose sharply in Q3", "Sales rose sharply in Q. 3 stores closed.", 0.45)).toBe(false);
    expect(matched("revenue rose sharply in all regions in Q3", "revenue rose sharply in all regions in Q4")).toBe(false);
  });

  it("reads several numbers in one word one by one", () => {
    expect(matched("The panel measures 3.2x1.5 meters", "The panel measures 32x15 meters")).toBe(false);
    expect(matched("The panel measures 32x15 meters", "The panel measures 3.2x1.5 meters")).toBe(false);
    expect(matched("The panel measures 3.2x1.5 meters", "The panel measures 3.2x1.5 meters")).toBe(true);
  });

  it("ignores zeros that do not change the value", () => {
    expect(matched("Rate was 3.2", "Rate was 3.20")).toBe(true);
    expect(matched("Rate was 3.20", "Rate was 3.2")).toBe(true);
    expect(findSpan("3.20%", "320% then 3.2%", 0.8)).toEqual({ matched: true, ratio: 1, span: "3.2" });
    expect(matched("3.20%", "320%")).toBe(false);
    expect(matched("7", "agent 007")).toBe(true);
    expect(matched("Q7", "Q007")).toBe(true);
  });

  it("takes several periods as thousands only in groups of three", () => {
    expect(matched("1234567 users", "1.234.567 users")).toBe(true);
    expect(matched("version 123", "version 1.2.3")).toBe(false);
    expect(matched("version 1", "version 0.000.001")).toBe(false);
    expect(matched("version 123456", "version 0.123.456")).toBe(false);
    expect(matched("version 1.2.3", "version 1.2.3")).toBe(true);
  });

  it("accepts extra numbers, a paraphrase beside the number and another order, as before", () => {
    expect(matched("Revenue rose by 5 percent overall", "Revenue rose by 5 percent (2025). Revenue rose by 15 percent overall.")).toBe(true);
    expect(matched("The report said total enrollment was 7 people", "The report said total enrollment was exactly 7 participants", 0.45)).toBe(true);
    expect(matched("in 2025 revenue grew 5 percent", "revenue grew 5 percent in 2025")).toBe(true);
    expect(matched("North 5 percent and South 7 percent", "South 7 percent and North 5 percent")).toBe(true);
  });

  it("needs as many words as before for a loose match", () => {
    expect(matched("from 3.2 to 32", "3.2 to 32", 0.45)).toBe(false);
    expect(matched("from 3.2 to 3.20", "3.2 to 3.20", 0.45)).toBe(true);
  });

  it("returns the right slice after a letter that lowercases to two characters", () => {
    expect(findSpan("32", "İstanbul reported 32", 0.8)).toEqual({ matched: true, ratio: 1, span: "32" });
  });

  it("reads a long row of digits once", () => {
    for (const row of ["5".repeat(200_000), "5.".repeat(100_000) + "5", "5." + "0".repeat(200_000) + "5"]) {
      const from = performance.now();
      expect(matched("5", row, 0.45)).toBe(false);
      expect(performance.now() - from).toBeLessThan(1000);
    }
  });

  it("does not start over at every overlapping place", () => {
    const n = 100_000; // starting over took 0.8 seconds at a third of this and grew with the square
    const from = performance.now();
    expect(matched("a55".repeat(n) + "a5", "a55".repeat(2 * n), 0.45)).toBe(false);
    expect(performance.now() - from).toBeLessThan(1000);
  });
});
