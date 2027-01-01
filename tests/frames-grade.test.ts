/**
 * TDD for frames-grade.ts — pure answer-normalization + match logic.
 * Red first: this file is written BEFORE the implementation.
 */

import { describe, it, expect } from "vitest";
import { normalizeAnswer, looseAnswerMatch } from "../scripts/frames-grade.js";

describe("normalizeAnswer", () => {
  it("lowercases", () => {
    expect(normalizeAnswer("Jane Ballou")).toBe("jane ballou");
  });
  it("strips punctuation", () => {
    expect(normalizeAnswer("Hello, World!")).toBe("hello world");
  });
  it("strips leading/trailing articles", () => {
    expect(normalizeAnswer("The Eiffel Tower")).toBe("eiffel tower");
    expect(normalizeAnswer("a quick fox")).toBe("quick fox");
    expect(normalizeAnswer("An apple")).toBe("apple");
  });
  it("collapses extra whitespace", () => {
    expect(normalizeAnswer("  too   many   spaces  ")).toBe("too many spaces");
  });
  it("strips digit-group separators in numbers", () => {
    // "1,234" and "1234" should normalize the same
    expect(normalizeAnswer("1,234")).toBe("1234");
    expect(normalizeAnswer("1234")).toBe("1234");
  });
  // P0.1 — decimal preservation
  it("preserves decimal points in numbers (3.14 stays 3.14)", () => {
    expect(normalizeAnswer("3.14")).toBe("3.14");
  });
  it("does NOT strip the dot from 1.5 (1.5 stays 1.5)", () => {
    expect(normalizeAnswer("1.5")).toBe("1.5");
  });
  it("strips thousands commas but not decimal points: 506,000 → 506000", () => {
    expect(normalizeAnswer("506,000")).toBe("506000");
  });
  // P0.3 — diacritic folding + framing strip
  it("folds diacritics via NFKD: Özil → Ozil", () => {
    expect(normalizeAnswer("Mesut Özil")).toBe("mesut ozil");
  });
  it("strips leading framing phrase 'This was '", () => {
    expect(normalizeAnswer("This was Mesut Ozil.")).toBe("mesut ozil");
  });
  it("strips leading framing phrase 'Her name is '", () => {
    expect(normalizeAnswer("Her name is Jane Ballou.")).toBe("jane ballou");
  });
  it("normalizes curly apostrophes same as straight ones", () => {
    // "Reve d’Or" (curly) and "Reve d'Or" (straight) should normalize identically
    expect(normalizeAnswer("Reve d’Or")).toBe(normalizeAnswer("Reve d'Or"));
  });
});

describe("looseAnswerMatch", () => {
  it("exact match after normalization", () => {
    expect(looseAnswerMatch("France", "France")).toBe(true);
  });
  it("case + punctuation diff", () => {
    expect(looseAnswerMatch("france!", "FRANCE")).toBe(true);
  });
  it("substring: gold inside predicted", () => {
    // predicted = "Her name is Jane Ballou." → framing stripped → "jane ballou" exact match
    expect(looseAnswerMatch("Jane Ballou", "Her name is Jane Ballou.")).toBe(true);
  });
  it("substring: predicted inside gold (short pred in longer gold)", () => {
    expect(looseAnswerMatch("The quick brown fox", "fox")).toBe(true);
  });
  it("numeric equality: comma-formatted vs plain", () => {
    expect(looseAnswerMatch("1,234", "1234")).toBe(true);
  });
  it("numeric equality: floats", () => {
    expect(looseAnswerMatch("3.14", "3.14")).toBe(true);
  });
  it("date format same value", () => {
    // Both normalize to the same string
    expect(looseAnswerMatch("1989", "1989")).toBe(true);
  });
  it("word-spelled number does NOT match (falls to judge)", () => {
    // "42" vs "forty-two": normalized forms are "42" and "fortytwo" → not substring match
    expect(looseAnswerMatch("42", "forty-two")).toBe(false);
  });
  it("unrelated answers do not match", () => {
    expect(looseAnswerMatch("Germany", "France")).toBe(false);
  });
  it("partial overlap not a match: 'cat' in 'concatenate' — substring on WORDS not chars", () => {
    // We want word-level substring, not char-level
    // "cat" should NOT match "concatenate" (it's a char substr but not a word substr)
    expect(looseAnswerMatch("cat", "concatenate")).toBe(false);
  });

  // P0.1 — decimal vs integer: must NOT conflate
  it("3.14 vs 314 → false (decimal ≠ integer)", () => {
    expect(looseAnswerMatch("3.14", "314")).toBe(false);
  });
  it("1.5 vs 15 → false (decimal ≠ integer)", () => {
    expect(looseAnswerMatch("1.5", "15")).toBe(false);
  });
  it("506,000 vs 506000 → true (thousands separator)", () => {
    expect(looseAnswerMatch("506,000", "506000")).toBe(true);
  });

  // P0.2 — over-permissive substring false positives
  it("unit-only single-word predicted inside long gold → false", () => {
    // "Years" is a single token matching inside "98 Years (Arlington, TX & Rubik's Cube)"
    expect(looseAnswerMatch("98 Years (Arlington, TX & Rubik's Cube)", "Years")).toBe(false);
  });
  it("single numeric predicted in non-numeric gold phrase → false", () => {
    // "10" matching inside "10 years" via substring should NOT score
    expect(looseAnswerMatch("10 years", "10")).toBe(false);
  });
  it("negation: predicted appears after 'not' in predicted string → false", () => {
    // "Germany, not France" — gold is "France", predicted says NOT France
    expect(looseAnswerMatch("France", "Germany, not France")).toBe(false);
  });

  // P0.3 — diacritic + framing: SHOULD match
  it("diacritic fold: Mesut Özil matches This was Mesut Ozil.", () => {
    expect(looseAnswerMatch("This was Mesut Ozil.", "Mesut Özil")).toBe(true);
  });
  it("curly apostrophe: Reve d’Or matches Reve d'Or", () => {
    expect(looseAnswerMatch("Reve d’Or", "Reve d'Or")).toBe(true);
  });
});

// INFER-799: sign-aware grading — a number and its negative must not match.
describe("normalizeAnswer keeps sign minus signs", () => {
  it("preserves a leading minus sign", () => {
    expect(normalizeAnswer("-5")).toBe("-5");
  });
  it("normalizes Unicode minus U+2212 to ASCII minus", () => {
    expect(normalizeAnswer("−5")).toBe("-5");
  });
  it("preserves the sign through framing prefixes", () => {
    expect(normalizeAnswer("The answer is -5")).toBe("-5");
    expect(normalizeAnswer("This was −5")).toBe("-5");
  });
  it("preserves the sign after an opening bracket", () => {
    expect(normalizeAnswer("(-5)")).toBe("-5");
    expect(normalizeAnswer("[−5]")).toBe("-5");
    expect(normalizeAnswer("{-5}")).toBe("-5");
  });
  it("preserves the sign after a qualifying quote (straight or curly)", () => {
    expect(normalizeAnswer("\"-5\"")).toBe("-5");
    expect(normalizeAnswer("‘−5’")).toBe("-5");
    expect(normalizeAnswer("(\"-5\")")).toBe("-5");
  });
  it("keeps thousands stripping and decimals under the sign", () => {
    expect(normalizeAnswer("-1,234")).toBe("-1234");
    expect(normalizeAnswer("-5.0")).toBe("-5.0");
  });
  it("keeps suffixes that follow the signed number", () => {
    // "°" is non-ASCII and is dropped by the NFKD fold, as today for "5°C" → "5c"
    expect(normalizeAnswer("-5°C")).toBe("-5c");
    expect(normalizeAnswer("-10kg")).toBe("-10kg");
  });
  it("treats hyphens as before: 2019-2020, 5%-10%, 5'-6', 2019 - 2020", () => {
    expect(normalizeAnswer("2019-2020")).toBe("2019 2020");
    expect(normalizeAnswer("5%-10%")).toBe("5 10");
    expect(normalizeAnswer("5'-6'")).toBe("5 6");
    expect(normalizeAnswer("2019 - 2020")).toBe("2019 2020");
  });
});

describe("looseAnswerMatch is sign-aware (INFER-799)", () => {
  it("-5 does not match 5", () => {
    expect(looseAnswerMatch("-5", "5")).toBe(false);
  });
  it("5 does not match \"The answer is -5\"", () => {
    expect(looseAnswerMatch("5", "The answer is -5")).toBe(false);
  });
  it("either order: 5 vs -5 → false", () => {
    expect(looseAnswerMatch("5", "-5")).toBe(false);
  });
  it("same sign still matches, alone and in a sentence", () => {
    expect(looseAnswerMatch("-5", "-5")).toBe(true);
    expect(looseAnswerMatch("-5", "the answer is -5")).toBe(true);
    expect(looseAnswerMatch("-5", "It was -5")).toBe(true);
    expect(looseAnswerMatch("-5", "This was -5")).toBe(true);
    expect(looseAnswerMatch("−5", "−5")).toBe(true);
    expect(looseAnswerMatch("-5", "−5")).toBe(true);
    expect(looseAnswerMatch("−5", "5")).toBe(false);
    expect(looseAnswerMatch("5", "−5")).toBe(false);
  });
  it("sign positions: opening brackets and qualifying quotes", () => {
    expect(looseAnswerMatch("-5", "(-5)")).toBe(true);
    expect(looseAnswerMatch("-5", "[-5]")).toBe(true);
    expect(looseAnswerMatch("-5", "{-5}")).toBe(true);
    expect(looseAnswerMatch("-5", "‘-5’")).toBe(true);
    expect(looseAnswerMatch("-5", "“−5”")).toBe(true);
    expect(looseAnswerMatch("-5", "(\"-5\")")).toBe(true);
  });
  it("what follows the number does not matter: the sign survives, and matching follows the same word rules as positive numbers", () => {
    // "-5" is negative (sign survives); "-5c" is not the word "-5", exactly as
    // "5" does not match "5°C" today — such pairs fall through to the LLM judge.
    expect(normalizeAnswer("-5°C")).toBe("-5c");
    expect(looseAnswerMatch("5", "5°C")).toBe(false);
    expect(looseAnswerMatch("-5", "-5°C")).toBe(false);
    expect(looseAnswerMatch("-10", "-10kg")).toBe(false);
  });
  it("negative numbers follow the same rules as positive ones", () => {
    expect(looseAnswerMatch("-1,234", "-1234")).toBe(true);
    expect(looseAnswerMatch("-5.0", "-5")).toBe(true);
    expect(looseAnswerMatch("-5", "It fell to -5 that night")).toBe(true);
    expect(looseAnswerMatch("-5", "answer:\n-5")).toBe(true);
    expect(looseAnswerMatch("-5", "-5 -5")).toBe(true);
  });
  it("negation guards still apply to signed numbers", () => {
    expect(looseAnswerMatch("-5", "It was not -5")).toBe(false);
    expect(looseAnswerMatch("-5", "never -5")).toBe(false);
  });
  it("a signed numeric predicted does not match a numeric gold phrase (mirrors the unsigned rule)", () => {
    // predicted "-10" must not score against gold "-10 years", just as "10" does not match "10 years"
    expect(looseAnswerMatch("-10 years", "-10")).toBe(false);
    // the other direction is unchanged from today: gold "-10" is found inside
    // predicted "-10 years", exactly as gold "10" is found inside "10 years"
    expect(looseAnswerMatch("10", "10 years")).toBe(true);
    expect(looseAnswerMatch("-10", "-10 years")).toBe(true);
  });
  it("empty and whitespace-only predicted never match", () => {
    expect(looseAnswerMatch("-5", "")).toBe(false);
    expect(looseAnswerMatch("-5", "   ")).toBe(false);
  });
  it("hyphens in non-sign positions behave as before", () => {
    expect(looseAnswerMatch("2019-2020", "2019 2020")).toBe(true);
    expect(looseAnswerMatch("5%-10%", "5 10")).toBe(true);
    expect(looseAnswerMatch("5'-6'", "5 6")).toBe(true);
    expect(looseAnswerMatch("2019 - 2020", "2019 2020")).toBe(true);
    // minus after "=" is not a sign position → stripped as punctuation, as today
    expect(looseAnswerMatch("-5", "x=-5")).toBe(false);
    // a quote after a digit is not a qualifying quote → hyphen → "5 5" ≠ "-5"
    expect(looseAnswerMatch("-5", "5\"-5\"")).toBe(false);
  });
});
