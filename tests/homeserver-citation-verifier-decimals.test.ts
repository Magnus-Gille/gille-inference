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

describe("[INFER-758] number-to-context binding, leading decimals, and sentence isolation", () => {
  const matched = (needle: string, hay: string, threshold = 0.8) => findSpan(needle, hay, threshold).matched;

  it("rejects swapped values in repeated templates at adjacent, medium, and long distances", () => {
    expect(matched("North grew 5 percent and South grew 7 percent", "North grew 7 percent and South grew 5 percent", 0.8)).toBe(false);
    expect(
      matched(
        "May sales grew by 3.2 percent in total, June sales grew by 32 percent in total",
        "May sales grew by 32 percent in total, June sales grew by 3.2 percent in total",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Alpha division annual operating margin grew by 5 percent, Beta division annual operating margin grew by 7 percent",
        "Alpha division annual operating margin grew by 7 percent, Beta division annual operating margin grew by 5 percent",
        0.8
      )
    ).toBe(false);
  });

  it("rejects swapped subjects with identical bigrams, paraphrases, commas, or partial replacement", () => {
    expect(matched("North grew 5 percent and South grew 7 percent", "South grew 5 percent and North grew 7 percent", 0.8)).toBe(false);
    expect(
      matched(
        "North grew sharply by 5 percent and South grew sharply by 7 percent",
        "South grew rapidly by 5 percent and North grew rapidly by 7 percent",
        0.45
      )
    ).toBe(false);
    expect(
      matched(
        "North grew sharply by 5 percent, South grew sharply by 7 percent",
        "South grew rapidly by 5 percent, North grew rapidly by 7 percent",
        0.45
      )
    ).toBe(false);
    expect(matched("North grew 5 percent and South grew 7 percent", "South grew 5 percent and East grew 7 percent", 0.45)).toBe(false);
  });

  it("rejects swaps across conjunctions, semicolons, single-clause pairs, and terse clauses", () => {
    expect(matched("North grew 5 percent while South grew 7 percent", "North grew 7 percent while South grew 5 percent", 0.8)).toBe(false);
    expect(matched("North grew 5 percent; South grew 7 percent", "North grew 7 percent; South grew 5 percent", 0.8)).toBe(false);
    expect(matched("From 5 million in 2024 to 7 million in 2025", "From 7 million in 2024 to 5 million in 2025", 0.45)).toBe(false);
    expect(matched("5 apples cost 7 dollars", "7 apples cost 5 dollars", 0.45)).toBe(false);
    expect(matched("North 5, South 7", "South 5, North 7", 0.45)).toBe(false);
    expect(matched("5 North, 7 South", "7 North, 5 South", 0.45)).toBe(false);
  });

  it("rejects swaps combined with clause reordering and boundary-year swaps", () => {
    expect(
      matched(
        "in 2025 North grew 5 percent and South grew 7 percent",
        "North grew 7 percent and South grew 5 percent in 2025",
        0.8
      )
    ).toBe(false);
    expect(matched("in 2025 revenue grew 5 percent", "revenue grew 2025 percent in 5", 0.45)).toBe(false);
    expect(matched("in 2025, 5 percent grew", "2025 percent grew in 5", 0.45)).toBe(false);
    expect(
      matched(
        "North grew 5 percent in 2025 and South grew 7 percent in 2026",
        "South grew 7 percent in 2025 and North grew 5 percent in 2026",
        0.8
      )
    ).toBe(false);
  });

  it("enforces one-to-one multiset consumption and standalone vs mixed alphanumeric rules", () => {
    expect(matched("5 percent for 5 years", "15 percent for 5 years", 0.45)).toBe(false);
    expect(matched("5 percent for 5 years", "Q5 percent for 5 years", 0.45)).toBe(false);
    expect(matched("Revenue grew by 3 percent in total", "Revenue grew by 4 percent in Q3", 0.45)).toBe(false);
  });

  it("normalizes leading decimal dots and slices verbatim matches accurately", () => {
    expect(matched("75 percent", "It was .75 percent", 0.8)).toBe(false);
    expect(matched("The share was 75 percent", "The share was .75 percent", 0.45)).toBe(false);
    expect(matched("75", "(.75)", 0.8)).toBe(false);
    expect(matched("75", "It was .750 percent", 0.8)).toBe(false);
    expect(matched("a.75", "a .75", 0.8)).toBe(false);

    expect(findSpan("0.75 percent", "It was .75 percent", 0.8)).toEqual({
      matched: true,
      ratio: 1,
      span: ".75 percent",
    });
    expect(findSpan(".75", "It was .75 percent", 0.8)).toEqual({
      matched: true,
      ratio: 1,
      span: ".75",
    });
    expect(findSpan(".75", "It was .750 percent", 0.8)).toEqual({
      matched: true,
      ratio: 1,
      span: ".750",
    });
    expect(matched(".75 percent", "It was 0.75 percent", 0.8)).toBe(true);
    expect(matched("75", "page.75", 0.8)).toBe(true);
    expect(matched("75", "..75", 0.8)).toBe(true);
    expect(matched(".00", "It was 0", 0.8)).toBe(true);
  });

  it("prevents cross-sentence leakage, wrong-statement ties, repeated-word shift, and multi-number reorder", () => {
    expect(matched("Revenue grew by 32 percent", "Revenue grew by 3.2 percent. There were 32 employees.", 0.45)).toBe(false);
    expect(matched("Revenue grew by 32 percent", "Revenue grew by several percent. The 32 percent tax remained.", 0.45)).toBe(false);
    expect(matched("in 2025 revenue grew 5 percent", "in 2024 revenue grew 5 percent. in 2025 costs fell 5 percent.", 0.45)).toBe(false);
    expect(matched("North grew 5 percent and South grew 7 percent", "North grew 7 percent. South grew 5 percent.", 0.45)).toBe(false);

    expect(matched("The rate for May was 5 percent", "The rate for May was 6 percent. The rate for June was 5 percent.", 0.45)).toBe(false);
    expect(matched("The May rate was 5 percent", "The May rate was 6 percent. The June rate was 5 percent.", 0.45)).toBe(false);
    expect(matched("32 percent of the vote", "4 percent of the vote in 32 districts", 0.45)).toBe(false);

    expect(matched("the 5 cat", "the 5 dog the 7 cat", 0.45)).toBe(false);
    expect(matched("the 5 cat", "the 5 dog and the 7 cat", 0.45)).toBe(false);

    expect(matched("The panel measures 3.2x1.5 meters", "The panel measures 1.5x3.2 meters", 0.8)).toBe(false);
    expect(
      matched(
        "The rate for North was 5 percent. The rate for South was 7 percent.",
        "The rate for North was 7 percent. The rate for South was 5 percent.",
        0.45
      )
    ).toBe(false);
  });

  it("preserves faithful reorders, equally worded passages, between-and clauses, semicolons, and multi-sentence needles", () => {
    const second = findSpan(
      "The item price was about 5 dollars",
      "The item price was exactly 7 USD. The item price was exactly 5 USD.",
      0.45
    );
    expect(second.matched).toBe(true);
    expect(second.span).toContain("5");
    expect(second.span).not.toContain("7");

    expect(matched("in 2025 revenue grew 5 percent", "revenue grew 5 percent in 2025", 0.8)).toBe(true);
    expect(matched("in 2025, revenue grew 5 percent", "revenue grew 5 percent in 2025", 0.8)).toBe(true);
    expect(
      matched(
        "in 2025 " + "sales growth ".repeat(16).trim(),
        "sales growth ".repeat(16).trim() + " in 2025",
        0.8
      )
    ).toBe(true);
    expect(matched("in (2025) revenue grew 5 percent", "revenue grew 5 percent in 2025", 0.8)).toBe(true);

    expect(matched("North 5 percent and South 7 percent", "South 7 percent and North 5 percent", 0.8)).toBe(true);
    expect(matched("North grew 5 percent and South grew 7 percent", "South grew 7 percent and North grew 5 percent", 0.8)).toBe(true);
    expect(
      matched(
        "May sales grew by 3.2 percent in total, June sales grew by 32 percent in total",
        "June sales grew by 32 percent in total, May sales grew by 3.2 percent in total",
        0.8
      )
    ).toBe(true);
    expect(
      matched(
        "In 2025, North grew 5 percent and South grew 7 percent",
        "North grew 5 percent and South grew 7 percent in 2025",
        0.8
      )
    ).toBe(true);
    expect(matched("North 5, South 7", "South 7, North 5", 0.45)).toBe(true);
    expect(matched("5 North, 7 South", "7 South, 5 North", 0.45)).toBe(true);

    expect(
      matched(
        "Revenue was between 5 and 7 percent and costs fell 3 percent",
        "Costs fell 3 percent and revenue was between 5 and 7 percent",
        0.8
      )
    ).toBe(true);
    expect(matched("North grew 5 percent and South grew 7 percent", "North grew 5 percent; South grew 7 percent", 0.75)).toBe(true);
    expect(
      matched(
        "North annual revenue grew 5 percent and South annual revenue grew 7 percent",
        "North annual revenue grew 5 percent; South annual revenue grew 7 percent",
        0.8
      )
    ).toBe(true);

    expect(matched("North grew 5 percent. South grew 7 percent.", "North grew 5 percent overall. South grew 7 percent overall.", 0.8)).toBe(true);
    expect(matched("North grew 5 percent. South grew 7 percent.", "North grew 5 percent and South grew 7 percent.", 0.8)).toBe(true);
  });

  it("rejects swapped subjects/numbers across non-conjunction joiners, stray commas, parenthesized numbers, and comma-free boundary years", () => {
    expect(
      matched(
        "Alpha grew 5 in 2024 before 2025 Beta grew 7",
        "Beta grew 5 in 2024 before 2025 Alpha grew 7",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Alpha grew 5 percent before 7 percent Beta grew",
        "Beta grew 5 percent before 7 percent Alpha grew",
        0.8
      )
    ).toBe(false);
    expect(matched("Alpha rose 5 before 7 Beta rose", "Beta rose 5 before 7 Alpha rose", 0.8)).toBe(false);
    expect(
      matched(
        "North rose sharply 5 percent compared to 7 percent South fell sharply",
        "South fell sharply 5 percent compared to 7 percent North rose sharply",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Alpha scored 5 points higher than 7 points Beta scored",
        "Beta scored 5 points higher than 7 points Alpha scored",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "May sales grew sharply by 3.2 percent in total annual operating profit margin and June sales grew sharply by 32 percent in total annual operating profit margin",
        "June sales grew, rapidly by 3.2 percent in total annual operating profit margin and May sales grew rapidly by 32 percent in total annual operating profit margin",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "North grew sharply by 5 percent and South grew sharply by 7 percent",
        "South grew, rapidly by 5 percent and North grew rapidly by 7 percent",
        0.45
      )
    ).toBe(false);
    expect(matched("Alpha rose (5) and (7) Beta fell", "Beta fell (5) and (7) Alpha rose", 0.45)).toBe(false);
    expect(
      matched(
        "in 2025 5 percent annual revenue growth",
        "2025 percent annual revenue growth in 5",
        0.45
      )
    ).toBe(false);
  });

  it("blocks stopword-reordered content-word bypasses", () => {
    expect(matched("a the 5 of to the cat", "the a 5 of to the dog", 0.45)).toBe(false);
    expect(matched("the in 5 of to the cat", "in the 5 of to the dog", 0.45)).toBe(false);
  });

  it("preserves within-slot number ordering for dates, scores, ratios, ranges, and respectively lists", () => {
    expect(matched("Launched on 2025-03-07 in Paris", "Launched on 2025-07-03 in Paris", 0.45)).toBe(false);
    expect(matched("Team A beat Team B 2-1 on Sunday", "Team A beat Team B 1-2 on Sunday", 0.45)).toBe(false);
    expect(matched("The ratio was 5/7 overall in total", "The ratio was 7/5 overall in total", 0.45)).toBe(false);
    expect(matched("The ratio was 5:7 overall in total", "The ratio was 7:5 overall in total", 0.45)).toBe(false);
    expect(matched("The range was 5–7 percent overall", "The range was 7–5 percent overall", 0.45)).toBe(false);
    expect(
      matched(
        "North and South grew 5, 7 percent respectively in the fiscal year ending December",
        "North and South grew 7, 5 percent respectively in the fiscal year ending December",
        0.75
      )
    ).toBe(false);
  });

  it("splits source sentences across currency, signs, emphasis, smart quotes, Unicode, symbols, parenthesized decimals, and lowercase no.", () => {
    for (const hay of [
      "Revenue grew by 3.2. $32 percent tax remained.",
      "Revenue grew by 3.2. -32 percent tax remained.",
      "Revenue grew by 3.2. **32 percent** remained.",
      "Revenue grew by 3.2. “32 percent” remained.",
      "Revenue grew by 3.2! $32 percent remained.",
      "Revenue grew by 3.2? $32 percent remained.",
      "Revenue grew by 3.2. Ü32 percent.",
      "Revenue grew by 3.2. ★ 32 percent remained.",
      "Revenue grew by 3.2. - 32 percent remained.",
      "Revenue grew by no. 32 percent remained.",
    ]) {
      expect(matched("Revenue grew by 32 percent", hay, 0.45)).toBe(false);
    }
    expect(matched("The share was 0.75 percent", "The share was 5. (.75 percent tax remained.)", 0.45)).toBe(false);
  });

  it("blocks detached short fragments and duplicate reuse in multi-sentence needles", () => {
    expect(
      matched(
        "In 2025. North grew 5 percent overall.",
        "In 2025 North fell sharply. In 2024 North grew 5 percent annually.",
        0.45
      )
    ).toBe(false);
    expect(
      matched(
        "North grew 5 percent. 2025.",
        "North grew 5 percent in 2024. Report published in 2025.",
        0.45
      )
    ).toBe(false);
    expect(
      matched(
        "Yes. Revenue grew by 5 percent overall.",
        "Yes, he disagreed. Revenue grew by 5 percent annually.",
        0.45
      )
    ).toBe(false);
    expect(
      matched(
        "North grew 5 percent. North grew 5 percent.",
        "North grew 5 percent overall.",
        0.45
      )
    ).toBe(false);
  });

  it("preserves negative signs on numbers and handles non-BMP / underscore / trailing-comma leading decimals", () => {
    expect(matched("The share was 0.75 percent", "The share was -.75 percent", 0.8)).toBe(false);
    expect(matched("Revenue grew by 5 percent", "Revenue grew by -5 percent", 0.8)).toBe(false);
    expect(findSpan("The share was -0.75 percent", "The share was -.75 percent", 0.8)).toEqual({
      matched: true,
      ratio: 1,
      span: "The share was -.75 percent",
    });
    expect(findSpan("-.75", "The share was -.75 percent", 0.8)).toEqual({
      matched: true,
      ratio: 1,
      span: "-.75",
    });
    expect(matched("-.00", "It was 0", 0.8)).toBe(true);
    expect(matched("75", "\u{1D482}.75", 0.8)).toBe(true);
    expect(matched("75", "var_.75", 0.8)).toBe(true);
    expect(findSpan("0.75", "It was .75,000 here", 0.8)).toEqual({
      matched: true,
      ratio: 1,
      span: ".75",
    });
  });

  it("accepts shared-year coordinations without commas, hard-wrapped markdown newlines, and >250k-cell repetitive passages", () => {
    expect(
      matched(
        "in 2025 North grew 5 percent and South grew 7 percent",
        "North grew 5 percent and South grew 7 percent in 2025",
        0.8
      )
    ).toBe(true);
    expect(
      matched(
        "In 2025 sales and revenue grew 5 percent",
        "Sales and revenue grew 5 percent in 2025",
        0.8
      )
    ).toBe(true);
    expect(
      matched(
        "in 2025 revenue grew 5 percent and 5 dollars",
        "revenue grew 5 percent and 5 dollars in 2025",
        0.8
      )
    ).toBe(true);
    expect(
      matched(
        "The GDP grew by 3.2 percent indeed",
        "The GDP grew by 3.2\npercent in 2023 according to the report.",
        0.8
      )
    ).toBe(true);
    expect(
      matched(
        "5 " + "alpha ".repeat(1001) + "beta",
        "5 " + "alpha ".repeat(1001) + "gamma",
        0.8
      )
    ).toBe(true);
  });

  it("bounds CPU time on adversarial tied-window LCS and reordered-block inputs", () => {
    // CPU time of this process, not wall time: other work on a busy runner must not count (INFER-818).
    const cpuMsSince = (start: NodeJS.CpuUsage): number => {
      const { user, system } = process.cpuUsage(start);
      return (user + system) / 1000;
    };
    const n1 = 300;
    const t0 = process.cpuUsage();
    findSpan("5 " + "a ".repeat(n1) + "z", "a ".repeat(n1 + 1) + "5 " + "a ".repeat(n1), 0.45);
    expect(cpuMsSince(t0)).toBeLessThan(200);

    const n2 = 200;
    const words = Array.from({ length: n2 }, (_, i) => `w${i}`);
    const t1 = process.cpuUsage();
    expect(
      matched(
        "5 " + words.join(" "),
        [...words].reverse().join(" ") + " 7",
        0.45
      )
    ).toBe(false);
    expect(cpuMsSince(t1)).toBeLessThan(200);
  });

  it("rejects numbered-entity swaps around stationary numeric blocks across non-conjunction joiners and stray commas", () => {
    expect(
      matched(
        "Phase 1 rose 5 million before 7 million Phase 2 fell",
        "Phase 2 fell 5 million before 7 million Phase 1 rose",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Region 1 rose 5 percent before 7 percent Region 2 fell",
        "Region 2 fell 5 percent before 7 percent Region 1 rose",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Unit 1 rose 5 percent before 7 percent Unit 2 grew",
        "Unit 2 grew 5 percent before 7 percent Unit 1 rose",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Team 1 won 5 points before 7 points Team 2 lost",
        "Team 2 lost 5 points before 7 points Team 1 won",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Division 1 revenue rose 5 before 7 Division 2 revenue grew",
        "Division 2 revenue grew 5 before 7 Division 1 revenue rose",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Q1 rose sharply 5 percent compared to 7 percent Q2 fell sharply",
        "Q2 fell sharply 5 percent compared to 7 percent Q1 rose sharply",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Alpha 1 scored 5 points higher than 7 points Beta 2 earned",
        "Beta 2 earned 5 points higher than 7 points Alpha 1 scored",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Alpha 2024 rose 5 percent before 7 percent Beta 2025 fell",
        "Beta 2025 fell 5 percent before 7 percent Alpha 2024 rose",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Unit 1 rose sharply by 5 percent and Unit 2 fell sharply by 7 percent",
        "Unit 2 fell, rapidly by 5 percent and Unit 1 rose rapidly by 7 percent",
        0.45
      )
    ).toBe(false);
    expect(
      matched(
        "Unit 1 rose sharply by 3.2 percent in total annual operating profit margin as Unit 2 fell sharply by 32 percent in total annual operating profit margin",
        "Unit 2 fell rapidly by 3.2 percent in total annual operating profit margin as Unit 1 rose rapidly by 32 percent in total annual operating profit margin",
        0.8
      )
    ).toBe(false);
    expect(
      matched(
        "Unit 1 rose sharply by 3.2 percent in total annual operating profit margin and Unit 2 fell sharply by 32 percent in total annual operating profit margin",
        "Unit 2 fell, rapidly by 3.2 percent in total annual operating profit margin and Unit 1 rose rapidly by 32 percent in total annual operating profit margin",
        0.8
      )
    ).toBe(false);
  });

  it("accepts faithful reorders of numberless subordinate clauses and coordinated noun phrases", () => {
    expect(matched("North grew 5 percent after South peaked", "After South peaked, North grew 5 percent", 0.45)).toBe(true);
    expect(matched("Revenue grew 5 percent when demand surged", "When demand surged, revenue grew 5 percent", 0.45)).toBe(true);
    expect(matched("Costs fell 3 percent before exports recovered", "Before exports recovered, costs fell 3 percent", 0.45)).toBe(true);
    expect(matched("Margins rose 5 percent because sales accelerated", "Because sales accelerated, margins rose 5 percent", 0.45)).toBe(true);
    expect(
      matched(
        "Revenue and profit grew sharply by 5 percent in 2025 overall",
        "Profit and revenue grew sharply by 5 percent in 2025 overall",
        0.6
      )
    ).toBe(true);
    expect(
      matched(
        "Revenue and profit grew sharply by 5 percent in 2025 across every single market globally today",
        "Profit and revenue grew sharply by 5 percent in 2025 across every single market globally today",
        0.7
      )
    ).toBe(true);
    expect(
      matched(
        "Apples or oranges cost 5 dollars each in the local market every single week",
        "Oranges or apples cost 5 dollars each in the local market every single week",
        0.7
      )
    ).toBe(true);
  });

  it("isolates markdown headings, table rows, fenced code blocks, and closing-quoted sentence endings", () => {
    for (const hay of [
      "# Revenue grew by 3.2\n32 percent remained.",
      "## Revenue grew by 3.2\n$32 percent tax remained.",
      "| Revenue grew by 3.2 |\n32 percent remained.",
      "```txt\nRevenue grew by 3.2\n32 percent remained.\n```",
      'He said "Revenue grew by 3.2!" 32 percent remained.',
      "He said “Revenue grew by 3.2.” 32 percent remained.",
    ]) {
      expect(matched("Revenue grew by 32 percent", hay, 0.45)).toBe(false);
    }
  });

  it("handles negative currency, en-dash negatives, multi-dot leading decimals, NFD marks, zero slices, tight ranges, dangling stopwords, and late-winner budget", () => {
    expect(matched("Profit was $5 million", "Profit was -$5 million", 0.8)).toBe(false);
    expect(matched("Profit was -$5 million", "Profit was $5 million", 0.8)).toBe(false);
    expect(matched("Profit was $5 million", "Profit was −$5 million", 0.8)).toBe(false);
    expect(matched("Share was $.75 today", "Share was -$.75 today", 0.8)).toBe(false);
    expect(matched("Profit was -5 dollars", "Profit was -$5 dollars", 0.8)).toBe(true);

    expect(matched("Revenue changed by 5 percent", "Revenue changed by –5 percent", 0.8)).toBe(false);
    expect(matched("0.75", "version .75.1", 0.8)).toBe(false);
    expect(matched("0.123", "code .123.456", 0.8)).toBe(false);
    expect(matched("0.75.1", ".75.1", 0.8)).toBe(true);
    expect(matched("75", "e\u0301.75", 0.8)).toBe(true);
    expect(findSpan("0", "It was -0 here", 0.8)).toEqual({ matched: true, ratio: 1, span: "0" });
    expect(matched("The rate range was 5 to 3 overall", "The rate range was 5%-3% overall", 0.45)).toBe(true);
    expect(matched("The rate range was 5 to -3 overall", "The rate range was 5%-3% overall", 0.45)).toBe(false);
    expect(
      matched(
        "in 2025 5 percent revenue grew overall",
        "2025 5 percent revenue grew overall in",
        0.45
      )
    ).toBe(false);
    expect(
      matched(
        "5 " + "a ".repeat(400) + "b c",
        ("a ".repeat(400) + "5 x y. ").repeat(3) + "5 " + "a ".repeat(400) + "b d.",
        0.45
      )
    ).toBe(true);
  });

  it("isolates markdown horizontal rules and setext underlines and advances multi-sentence exact offsets", () => {
    for (const rule of ["---", "***", "___", "===", "- - -"]) {
      expect(
        matched(
          "Revenue grew by 32 percent",
          `Revenue grew by 3.2\n${rule}\n32 percent remained.`,
          0.45
        )
      ).toBe(false);
    }
    expect(matched("5 percent. 5 percent.", "15 percent 5 percent 5 percent", 0.8)).toBe(true);
    expect(matched("5 percent. 5 percent.", "5 percent 15 percent", 0.8)).toBe(false);
  });
});
