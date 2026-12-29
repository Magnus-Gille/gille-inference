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

// ───────────────────────────────────────────────────────────────────────────────────
// INFER-724 REVIEW FINDINGS: six further defects found by the reviewer, one regression
// test each. All six FAIL against the first-attempt implementation and pass with the fix.
// ───────────────────────────────────────────────────────────────────────────────────

describe("[INFER-724 review] six findSpan defects, one test each", () => {
  it("1. fuzzy match compares numbers POSITIONALLY: wrong places and wrong counts are rejected", () => {
    // The old guard tested set membership ("every needle number appears SOMEWHERE in the
    // window"), so "3.2 … 32" was accepted against a source saying "32 … 3.2" — the numbers
    // were present but attributed to the wrong places — and a lone "5" matched inside "15".
    // Each number must stand in its place, not just somewhere.
    expect(
      findSpan(
        "East grew 3.2 percent and West grew 32 percent",
        "East grew 32 percent and West grew 3.2 percent",
        0.8
      ).matched
    ).toBe(false);
    expect(findSpan("5 percent for 5 years", "15 percent for 5 years", 0.45).matched).toBe(false);
  });

  it("2. a failing window does not mask a passing one: the right number still resolves", () => {
    // Guards applied only to the single best-scoring window let a wrong number in the
    // highest-scoring place veto a faithful window further along in the source.
    const r = findSpan(
      "Revenue grew by 32 percent overall",
      "Revenue grew by 3.2 percent overall. Revenue grew by 32 percent annually.",
      0.8
    );
    expect(r.matched).toBe(true);
    // The match must be grounded on the SECOND sentence's "32", not the first's "3.2".
    expect(r.span).toContain("32");
    expect(r.span).not.toContain("3.2");
  });

  it("3. compares digits, not floating-point values: magnitudes beyond 2^53 stay distinct", () => {
    // Number("9007199254740993") rounds onto the same double as "…992", so a one-digit-
    // different total was accepted. Values must be compared as canonical digit STRINGS.
    expect(
      findSpan(
        "The annual total was 9007199254740993 dollars",
        "The annual total was 9007199254740992 dollars",
        0.45
      ).matched
    ).toBe(false);
  });

  it("4. checks numbers glued to their unit: 32kg ≠ 3.2kg in both directions", () => {
    // Number+unit tokens ("32kg") carried value:null, so the numeric guard never saw them.
    expect(findSpan("The mass was 32kg", "The mass was 3.2kg", 0.8).matched).toBe(false);
    expect(findSpan("The mass was 3.2kg", "The mass was 32kg", 0.8).matched).toBe(false);
    // …while an identical number+unit still matches.
    expect(findSpan("The mass was 3.2kg", "The mass was 3.2kg", 0.8).matched).toBe(true);
  });

  it("5. treats trailing zeros as the same value: 3.2 = 3.20 in both directions", () => {
    // "3.20" collapsed to "320" and could never equal "3.2" → "32"; the exact path must
    // expand to the whole number run and compare canonical values instead.
    expect(findSpan("Rate was 3.2", "Rate was 3.20", 0.8).matched).toBe(true);
    expect(findSpan("Rate was 3.20", "Rate was 3.2", 0.8).matched).toBe(true);
  });

  it("6. maps span origins through the ORIGINAL string: Turkish İ lowercases to two code units", () => {
    // Lowercasing the whole haystack before recording origin indices shifted every index
    // after "İ" by one code unit (İ → "i" + combining dot), so the mapped slice was
    // misaligned on the original haystack and the quote never resolved.
    const r = findSpan("32", "İstanbul reported 32", 0.8);
    expect(r.matched).toBe(true);
    expect(r.span).toBe("32");
  });
});

describe("[INFER-724 second review] numbers keep their place, their value and a bounded cost", () => {
  const matched = (needle: string, hay: string, threshold = 0.8) => findSpan(needle, hay, threshold).matched;

  it("refuses a number that belongs to something else", () => {
    expect(matched("32 percent of the vote", "4 percent of the vote in 32 districts", 0.45)).toBe(false);
  });

  it("refuses the right number when it stands in an equally worded statement about something else", () => {
    expect(matched("The rate for May was 5 percent", "The rate for May was 6 percent. The rate for June was 5 percent.", 0.45)).toBe(false);
  });

  it("refuses swapped numbers whose nearest words are the same", () => {
    const claim = "May sales grew by 3.2 percent in total, June sales grew by 32 percent in total";
    const source = "May sales grew by 32 percent in total, June sales grew by 3.2 percent in total";
    expect(matched(claim, source)).toBe(false);
    expect(matched(claim, claim.replace("May sales", "May's sales"))).toBe(true);
  });

  it("accepts extra numbers in the source", () => {
    const r = findSpan("Revenue rose by 5 percent overall", "Revenue rose by 5 percent (2025). Revenue rose by 15 percent overall.", 0.8);
    expect(r.matched).toBe(true);
    expect(r.span).toBe("revenue rose by 5 percent 2025");
    expect(matched("Revenue rose sharply across the whole region", "Revenue rose sharply across the whole 2025 region")).toBe(true);
  });

  it("accepts a paraphrase right beside the number", () => {
    const claim = "The report said total enrollment was 7 people";
    expect(matched(claim, "The report said total enrollment was exactly 7 participants", 0.45)).toBe(true);
    expect(matched(claim, "The report said total enrollment was exactly 70 participants", 0.45)).toBe(false);
  });

  it("finds a repeated number that an added word pushes past the window, but no new number there", () => {
    expect(findSpan("sales rose 5 percent and costs rose 5", "sales rose 5 percent and costs rose about 5", 0.8)).toMatchObject({
      matched: true,
      span: "sales rose 5 percent and costs rose about 5",
    });
    expect(matched("Revenue grew by 32 percent", "Revenue grew by 3.2 percent. There were 32 employees.", 0.45)).toBe(false);
    expect(matched("Revenue grew by 32 percent", "Revenue grew by several percent. The 32 percent tax remained.", 0.45)).toBe(false);
  });

  it("accepts the same numbers in another order when each keeps its context", () => {
    expect(matched("in 2025 revenue grew 5 percent", "revenue grew 5 percent in 2025")).toBe(true);
    expect(matched("in 2025 revenue grew 5 percent", "revenue grew 6 percent in 2025")).toBe(false);
    const body = "sales growth ".repeat(16).trim();
    expect(matched(`in 2025 ${body}`, `${body} in 2025`)).toBe(true);
  });

  it("reads several numbers in one word one by one", () => {
    expect(matched("The panel measures 3.2x1.5 meters", "The panel measures 32x15 meters")).toBe(false);
    expect(matched("The panel measures 32x15 meters", "The panel measures 3.2x1.5 meters")).toBe(false);
    expect(matched("The panel measures 3.2x1.5 meters", "The panel measures 3.2x1.5 meters")).toBe(true);
  });

  it("checks a number whether or not a space stands before its unit", () => {
    expect(matched("the mass of the box was 32kg", "the mass of the box was 32 kg")).toBe(true);
    expect(matched("the mass of the box was 32kg", "the mass of the box was 3.2 kg")).toBe(false);
  });

  it("finds a lone number spelled with other zeros", () => {
    expect(findSpan("3.20%", "320% then 3.2%", 0.8)).toEqual({ matched: true, ratio: 1, span: "3.2" });
    expect(matched("3.20%", "3.2%")).toBe(true);
    expect(matched("7", "agent 007")).toBe(true);
    expect(matched("Q7", "Q007")).toBe(true);
    expect(matched("3.20%", "320%")).toBe(false);
  });

  it("reads a decimal without a leading zero", () => {
    expect(matched("75 percent", "It was .75 percent")).toBe(false);
    expect(matched("0.75 percent", "It was .75 percent")).toBe(true);
  });

  it("takes several periods as thousands only in groups of three", () => {
    expect(matched("1234567 users", "1.234.567 users")).toBe(true);
    expect(matched("version 123", "version 1.2.3")).toBe(false);
    expect(matched("version 1.2.3", "version 1.2.3")).toBe(true);
  });

  it("refuses everything when the threshold is not a number", () => {
    expect(matched("red books", "green frogs", Number.NaN)).toBe(false);
  });

  it("reads a long row of digits once", () => {
    for (const row of ["5".repeat(200_000), "5.".repeat(100_000) + "5", "5." + "0".repeat(200_000) + "5"]) {
      const from = performance.now();
      expect(matched("5", row, 0.45)).toBe(false);
      expect(performance.now() - from).toBeLessThan(1000);
    }
  });
});
