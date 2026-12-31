/**
 * Deterministic citation-enforcement pass for the deep-research harness.
 *
 * This is the single highest-value piece of glue: it maps every claim to a literal source
 * span by string-matching, with NO LLM in the loop (docs/deep-research-harness-design.md §1
 * — "deterministic glue … citation enforcement"). A claim only counts as supported if its
 * quote (or, lacking one, its claim text) actually appears — closely enough — in the cited
 * source's full markdown. Fabricated or mis-attributed claims fall out as `unresolved`, and
 * citation markers pointing at a source id we never collected fall out as `dangling`.
 *
 * Correctness is paramount and there is no model judgment anywhere here — the matching is
 * normalize-then-substring, with a token-overlap fallback for minor wording drift.
 */

import type {
  Source,
  CitationCheck,
  ClaimCitation,
  SentenceCitation,
  ReportCitationCheck,
} from "./deep-research-types.js";
import type { Verifier, VerifyResult } from "./verifier.js";

// ─── Normalization ───────────────────────────────────────────────────────────────

/**
 * Normalize for fuzzy literal matching: lowercase, strip markdown emphasis (`*_`#>`),
 * convert smart quotes to plain, replace any non-alphanumeric run with a single space, trim.
 *
 * The non-alphanumeric collapse subsumes whitespace collapsing and most punctuation, so the
 * markdown/quote handling below is really only about characters that would otherwise survive
 * as alphanumerics-adjacent noise (they don't) — we keep the explicit smart-quote mapping so a
 * curly apostrophe in "it's" degrades to a word boundary identically to a straight one.
 */
export function normalizeForMatch(s: string): string {
  return (
    s
      .toLowerCase()
      // Smart quotes / dashes → plain so they normalize identically to their ASCII forms.
      .replace(/[‘’‚‛]/g, "'")
      .replace(/[“”„‟]/g, '"')
      .replace(/[–—‒―]/g, "-")
      // Markdown emphasis / structure markers are pure noise for literal matching.
      .replace(/[*_`#>~]/g, " ")
      // KEEP NUMBERS ATOMIC: collapse digit-group separators that sit BETWEEN two digits
      // ("2,500,000" / "1.234" → "2500000" / "1234") BEFORE the general non-alnum collapse,
      // so a number stays a single token. Otherwise "$2,500,000" fragments into 3 tokens and a
      // fabricated "9,500,000" matches "2,500,000" by token-overlap. Run twice to catch the
      // overlapping separator in triple groups (the first pass consumes alternate separators).
      .replace(/(\d)[,.](\d)/g, "$1$2")
      .replace(/(\d)[,.](\d)/g, "$1$2")
      // Any run of non-alphanumeric characters becomes a single space.
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
  );
}

// ─── Content-token & negation helpers ──────────────────────────────────────────────

/** Minimal English stopword set — words that carry no claim content for matching purposes. */
const STOPWORDS = new Set<string>([
  "a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "by", "for", "with",
  "as", "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that",
  "these", "those", "from", "into", "than", "then", "so", "such", "they", "them", "their",
  "he", "she", "his", "her", "we", "our", "you", "your", "i", "me", "my", "had", "has",
  "have", "do", "does", "did", "will", "would", "can", "could", "should", "may", "might",
  "must", "shall", "if", "about", "over", "under", "between", "while", "during", "out", "up",
]);

/** Negation tokens whose presence on only one side flips the meaning of an otherwise-similar span. */
const NEGATION_TOKENS = new Set<string>([
  "no", "not", "never", "cannot", "none", "without", "fails", "fail", "false", "neither", "nor",
]);

/**
 * Directional / magnitude antonyms. A single edge-word swap ("increase" → "reduce") breaks too
 * few bigrams to drop the overlap below threshold, yet inverts a quantitative claim — the same
 * failure mode the negation guard handles, one level out. We only reject a CLEAN opposite (one
 * side purely "up", the other purely "down"); a sentence mentioning both directions is "mixed"
 * and never triggers the guard (conservative — avoid false rejects).
 *
 * DELIBERATELY restricted to unambiguous directional VERBS. Comparative adjectives / prepositions
 * (more/less/fewer/higher/lower/greater/up/down) and noun-or-polysemous forms (gain/loss/growth/
 * contract/slow) were intentionally EXCLUDED: they appear constantly in non-directional prose, and
 * including them produced false-REJECTs (a legitimately grounded sentence whose best-overlap window
 * happened to contain an opposite comparative). NOTE: this covers the common directional class only;
 * open-ended quality antonyms (clean/dangerous, effective/harmful) and unlisted verbs are a
 * documented residual of string-overlap matching — the unsupported-sentence list is the backstop.
 */
const DIR_UP = new Set<string>([
  "increase", "increases", "increased", "increasing", "rise", "rises", "rose", "risen", "rising",
  "grow", "grows", "grew", "grown", "growing", "surge", "surged", "surges", "soar", "soared", "soars",
  "expand", "expands", "expanded", "expanding", "climb", "climbed", "climbing", "accelerate", "accelerated",
]);
const DIR_DOWN = new Set<string>([
  "decrease", "decreases", "decreased", "decreasing", "reduce", "reduces", "reduced", "reducing",
  "fall", "falls", "fell", "fallen", "falling", "drop", "drops", "dropped", "dropping",
  "decline", "declines", "declined", "declining", "shrink", "shrinks", "shrank", "shrunk",
  "plummet", "plummeted", "plummets", "plunge", "plunged", "plunges", "collapse", "collapsed",
]);

/** Net direction of a token list: "up"/"down" if only one polarity present, else "mixed"/"none". */
function direction(tokens: string[]): "up" | "down" | "mixed" | "none" {
  let up = false;
  let down = false;
  for (const t of tokens) {
    if (DIR_UP.has(t)) up = true;
    if (DIR_DOWN.has(t)) down = true;
  }
  if (up && down) return "mixed";
  if (up) return "up";
  if (down) return "down";
  return "none";
}

const isDigitCode = (code: number): boolean => code >= 48 && code <= 57;

/**
 * One spelling per numeric value: "2,500,000" → "2500000", "3.20" → "3.2", "007" → "7". A comma
 * between digits groups thousands; a single period is a decimal point. Several periods are
 * thousands only in the shape "1.234.567"; anything else ("10.0.0.1", "0.123.456") is kept as written. Works on
 * digits, never on a JavaScript number, so long totals keep their last digits.
 */
function canonicalNumber(raw: string): string {
  let digits = raw.includes(",") ? raw.replaceAll(",", "") : raw;
  let point = digits.indexOf(".");
  if (point !== -1 && digits.includes(".", point + 1)) {
    if (!/^[1-9]\d{0,2}(?:\.\d{3})+$/.test(digits)) return digits;
    digits = digits.replaceAll(".", "");
    point = -1;
  }
  let from = 0;
  const wholeEnd = point === -1 ? digits.length : point;
  while (from < wholeEnd - 1 && digits[from] === "0") from++;
  let to = digits.length;
  if (point !== -1) {
    while (digits[to - 1] === "0") to--;
    if (to === point + 1) to = point;
  }
  return digits.slice(from, to);
}

/** The end (exclusive) of the number whose first digit is at `from`, with the separators inside it. */
function numberEnd(s: string, from: number): number {
  let to = from + 1;
  for (;;) {
    const code = s.charCodeAt(to);
    if (isDigitCode(code)) to++;
    else if ((code === 44 || code === 46) && isDigitCode(s.charCodeAt(to + 1))) to += 2; // "," or "."
    else return to;
  }
}

const isClauseBreakCode = (code: number): boolean =>
  code === 44 || // ,
  code === 59 || // ;
  code === 58 || // :
  code === 40 || // (
  code === 41 || // )
  code === 91 || // [
  code === 93 || // ]
  (code >= 0x2012 && code <= 0x2015); // – — ‒ ―

/** Return the full Unicode character immediately before `index`, handling UTF-16 surrogate pairs. */
function prevCharBefore(s: string, index: number): string {
  if (index <= 0) return "";
  const code = s.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
    const high = s.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return s.slice(index - 2, index);
  }
  return s[index - 1]!;
}

/** True when `s[pos]` is a leading decimal point (`.d`) not preceded by a letter, digit, combining mark, dot, or underscore. */
function isLeadingDecimalPoint(s: string, pos: number): boolean {
  return (
    s.charCodeAt(pos) === 46 &&
    isDigitCode(s.charCodeAt(pos + 1)) &&
    (pos === 0 || !/[\p{L}\p{N}\p{M}._]/u.test(prevCharBefore(s, pos)))
  );
}

const isCurrencyCode = (code: number): boolean =>
  code === 36 || // $
  code === 0xa2 || // ¢
  code === 0xa3 || // £
  code === 0xa5 || // ¥
  code === 0x20a9 || // ₩
  code === 0x20ac || // €
  code === 0x20b9 || // ₹
  code === 0x20bd; // ₽

/** True when `s[pos]` is a unary minus (`-`, `−`, or `–`) before a number (optionally with currency), not a hyphen or range dash. */
function isUnaryMinusAt(s: string, pos: number): boolean {
  const code = s.charCodeAt(pos);
  if (code !== 45 && code !== 0x2212 && code !== 0x2013) return false;
  let numPos = pos + 1;
  if (numPos < s.length && isCurrencyCode(s.charCodeAt(numPos))) numPos++;
  const next = s.charCodeAt(numPos);
  const startsNum = isDigitCode(next) || (next === 46 && isDigitCode(s.charCodeAt(numPos + 1)));
  if (!startsNum) return false;
  if (pos === 0) return true;
  const prev = prevCharBefore(s, pos);
  return !/[\p{L}\p{N}\p{M})\]%‰°]/u.test(prev);
}

/**
 * End (exclusive) of a leading-decimal number starting at `dotPos`. Consumes fractional
 * digits and chained `.digits` (so `.75.1` stays `0.75.1` rather than splitting into `0.75 1`),
 * while stopping before commas (so `.75,000` stays `0.75`).
 */
function leadingDecimalEnd(s: string, dotPos: number): number {
  let to = dotPos + 1;
  for (;;) {
    const code = s.charCodeAt(to);
    if (isDigitCode(code)) to++;
    else if (code === 46 && isDigitCode(s.charCodeAt(to + 1))) to += 2;
    else return to;
  }
}

/**
 * Unified single-pass scanner for `matchText` and `matchTokensWithBreaks`.
 * Keeps numeric values canonical (INFER-724), normalizes leading decimal points (`.75` -> `0.75`)
 * and preserves unary minus (`-.75` -> `-0.75`, `-5` -> `-5`) so negative values never match
 * positive ones (INFER-758).
 */
function scanMatchText(
  s: string,
  trackOrigin: boolean,
  trackBreaks: boolean
): { text: string; origin: Int32Array; breakBefore: boolean[] } {
  // "İ" would lowercase to two characters and shift the positions of everything after it.
  const lower = s.split("İ").map((part) => part.toLowerCase()).join("İ");
  let text = "";
  const origin = trackOrigin ? new Int32Array(2 * s.length + 1) : new Int32Array(0);
  const breakBefore: boolean[] = [];
  let length = 0;
  let pendingSpace = false; // a run of other characters becomes at most one space
  let pendingBreak = false;

  let i = 0;
  while (i < lower.length) {
    const from = i;
    const code = lower.charCodeAt(i++);
    const digit = isDigitCode(code);
    const leadingPoint = !digit && isLeadingDecimalPoint(lower, from);
    const unaryMinus = !digit && !leadingPoint && isUnaryMinusAt(lower, from);
    if (!digit && !leadingPoint && !unaryMinus && !(code >= 97 && code <= 122) && code !== 0x130) {
      pendingSpace = true;
      if (trackBreaks && isClauseBreakCode(code)) pendingBreak = true;
      continue;
    }
    if (length === 0) {
      if (trackBreaks) {
        breakBefore.push(pendingBreak);
        pendingBreak = false;
      }
    } else if (pendingSpace) {
      text += " ";
      if (trackOrigin) origin[length] = from;
      length++;
      if (trackBreaks) {
        breakBefore.push(pendingBreak);
        pendingBreak = false;
      }
    }
    // The second half of a lowercased "İ" is a combining dot, which separates like any mark.
    pendingSpace = code === 0x130;
    if (unaryMinus) {
      let numStart = from + 1;
      if (numStart < lower.length && isCurrencyCode(lower.charCodeAt(numStart))) numStart++;
      let raw: string;
      if (lower.charCodeAt(numStart) === 46) {
        i = leadingDecimalEnd(lower, numStart);
        raw = "0" + lower.slice(numStart, i);
      } else {
        i = numberEnd(lower, numStart);
        raw = lower.slice(numStart, i);
      }
      const canon = canonicalNumber(raw);
      const number = canon === "0" ? "0" : "-" + canon;
      text += number;
      if (trackOrigin) origin.fill(canon === "0" ? numStart : from, length, length + number.length);
      length += number.length;
      continue;
    }
    if (digit || leadingPoint) {
      if (leadingPoint) {
        i = leadingDecimalEnd(lower, from);
        const number = canonicalNumber("0" + lower.slice(from, i));
        text += number;
        if (trackOrigin) origin.fill(from, length, length + number.length);
        length += number.length;
        continue;
      }
      while (isDigitCode(lower.charCodeAt(i))) i++;
      const separator = lower.charCodeAt(i) === 44 || lower.charCodeAt(i) === 46; // "," or "."
      if ((separator && isDigitCode(lower.charCodeAt(i + 1))) || (code === 48 && i > from + 1)) {
        i = numberEnd(lower, i - 1);
        const number = canonicalNumber(lower.slice(from, i));
        text += number;
        if (trackOrigin) origin.fill(from, length, length + number.length);
        length += number.length;
        continue;
      }
    } else if (code !== 0x130) {
      for (let next = lower.charCodeAt(i); next >= 97 && next <= 122; next = lower.charCodeAt(i)) i++;
    }
    text += code === 0x130 ? "i" : i === from + 1 ? lower[from]! : lower.slice(from, i);
    if (trackOrigin) {
      for (let at = from; at < i; at++) origin[length++] = at;
    } else {
      length += code === 0x130 ? 1 : i - from;
    }
  }
  return { text, origin, breakBefore };
}

function matchText(s: string): { text: string; origin: Int32Array } {
  const { text, origin } = scanMatchText(s, true, false);
  return { text, origin };
}

function matchTokensWithBreaks(s: string): { tokens: string[]; breakBefore: boolean[] } {
  const { text, breakBefore } = scanMatchText(s, false, true);
  return { tokens: text.length === 0 ? [] : text.split(" "), breakBefore };
}

/** Where `needle` stands in `hay` (both from `matchText`) at or after `fromIndex` with its numbers whole, or -1. */
function indexOfWhole(needle: string, hay: string, fromIndex = 0): number {
  const inNumber = (at: number): boolean => {
    const c = hay.charCodeAt(at);
    return isDigitCode(c) || c === 46 || (c === 45 && isDigitCode(hay.charCodeAt(at + 1)));
  };
  const isWordOrNum = (at: number): boolean => {
    const c = hay.charCodeAt(at);
    return isDigitCode(c) || c === 46 || c === 45 || (c >= 97 && c <= 122);
  };
  const at = hay.indexOf(needle, fromIndex);
  if (at === -1) return -1;
  const after = at + needle.length;
  if (!(inNumber(at) && isWordOrNum(at - 1)) && !(inNumber(after - 1) && isWordOrNum(after))) return at;
  // The first place cuts a number ("5" in "15", "-5", or "q5"). Marking every number boundary
  // not adjacent to a letter lets one plain search pass over all such places in linear time.
  const mark = (text: string): string =>
    text.replace(/-?\d+(?:\.\d+)*/g, (m, offset: number, src: string) => {
      const prev = src.charCodeAt(offset - 1);
      const next = src.charCodeAt(offset + m.length);
      const left = prev >= 97 && prev <= 122 ? "" : "|";
      const right = next >= 97 && next <= 122 ? "" : "|";
      return `${left}${m}${right}`;
    });
  const marked = mark(hay);
  const markedNeedle = mark(needle);
  let startMarked = 0;
  if (fromIndex > 0) {
    let orig = 0;
    while (startMarked < marked.length && orig < fromIndex) {
      if (marked.charCodeAt(startMarked) !== 124) orig++;
      startMarked++;
    }
  }
  const found = marked.indexOf(markedNeedle, startMarked);
  return found === -1 ? -1 : found - (marked.slice(0, found).match(/\|/g)?.length ?? 0);
}

// ─── Number-to-context binding (INFER-758) ───────────────────────────────────────

interface Piece {
  text: string;
  kind: "word" | "num";
  standalone: boolean;
  clauseId: number;
}

const CLAUSE_CONJ = new Set<string>([
  "and", "but", "while", "whereas", "yet", "although", "though", "however", "or", "nor",
]);

function parsePieces(tokens: string[], breakBefore: boolean[]): Piece[] {
  const out: Piece[] = [];
  let clauseId = 0;
  for (let t = 0; t < tokens.length; t++) {
    if (breakBefore[t]) clauseId++;
    const tok = tokens[t]!;
    const isStandalone = !/[a-z]/.test(tok);
    const parts = tok.match(/-?\d+(?:\.\d+)*|[a-z]+/g) ?? [];
    for (const p of parts) {
      const c0 = p.charCodeAt(0);
      const kind: "word" | "num" = c0 === 45 || isDigitCode(c0) ? "num" : "word";
      out.push({ text: p, kind, standalone: kind === "num" && isStandalone, clauseId });
    }
  }
  return out;
}

function numMatches(n: Piece, w: Piece): boolean {
  return n.kind === "num" && w.kind === "num" && n.text === w.text && (!n.standalone || w.standalone);
}

/**
 * Exact bipartite multiset capacity check: standalone needle numbers must match standalone
 * window numbers; mixed alphanumeric needle numbers ("32kg") may match standalone or mixed.
 */
function numsSatisfy(needed: Piece[], avail: Piece[]): boolean {
  if (needed.length === 0) return true;
  const standaloneNeed = new Map<string, number>();
  const mixedNeed = new Map<string, number>();
  for (const p of needed) {
    if (p.kind !== "num") continue;
    const m = p.standalone ? standaloneNeed : mixedNeed;
    m.set(p.text, (m.get(p.text) ?? 0) + 1);
  }
  if (standaloneNeed.size === 0 && mixedNeed.size === 0) return true;
  const standaloneAvail = new Map<string, number>();
  const mixedAvail = new Map<string, number>();
  for (const p of avail) {
    if (p.kind !== "num") continue;
    const m = p.standalone ? standaloneAvail : mixedAvail;
    m.set(p.text, (m.get(p.text) ?? 0) + 1);
  }
  for (const [v, sNeed] of standaloneNeed) {
    if ((standaloneAvail.get(v) ?? 0) < sNeed) return false;
  }
  for (const [v, mNeed] of mixedNeed) {
    const sNeed = standaloneNeed.get(v) ?? 0;
    const sLeft = (standaloneAvail.get(v) ?? 0) - sNeed;
    const mAvail = mixedAvail.get(v) ?? 0;
    if (sLeft + mAvail < mNeed) return false;
  }
  return true;
}

/**
 * Exact ordered subsequence match within a single wordless slot (dates, scores, ratios,
 * ranges, and "respectively" pairs must preserve order while still allowing extra source numbers).
 */
function numsSubsequence(needed: Piece[], avail: Piece[]): boolean {
  if (needed.length === 0) return true;
  let j = 0;
  for (let i = 0; i < needed.length; i++) {
    const np = needed[i]!;
    while (j < avail.length && !numMatches(np, avail[j]!)) j++;
    if (j === avail.length) return false;
    j++;
  }
  return true;
}

function extractWords(pieces: Piece[]): { words: Piece[]; pos: number[] } {
  const words: Piece[] = [];
  const pos: number[] = [];
  for (let i = 0; i < pieces.length; i++) {
    if (pieces[i]!.kind === "word") {
      words.push(pieces[i]!);
      pos.push(i);
    }
  }
  return { words, pos };
}

function sliceNumbers(pieces: Piece[], lo: number, hi: number): Piece[] {
  const out: Piece[] = [];
  for (let i = lo; i < hi; i++) {
    if (pieces[i]!.kind === "num") out.push(pieces[i]!);
  }
  return out;
}

const MAX_LCS_CELLS = 250_000;
const MAX_REORDER_BLOCKS = 64;
const MAX_GAP_SEARCH_STATES = 1024;

interface BindBudget {
  cellsRemaining: number;
}

/**
 * Optimal LCS of word lists `nw` and `ww` maximizing `(len, adj, -gap)` where `adj` counts
 * consecutive matched pairs `(ni+1, wi+1)` and `gap = wi_last - wi_first`.
 */
function optimalWordLcs(nw: Piece[], ww: Piece[], budget: BindBudget): { ni: number; wi: number }[] | null {
  const n = nw.length;
  const m = ww.length;
  if (n === 0 || m === 0) return [];
  const cells = n * m;
  if (cells > MAX_LCS_CELLS || cells > budget.cellsRemaining) return null;
  budget.cellsRemaining -= cells;

  const cols = m + 1;
  // Prefix-best over all matched pairs (i', j') with i' < i, j' < j, maximizing (len, adj, firstW).
  const prefLen = new Int32Array((n + 1) * cols);
  const prefAdj = new Int32Array((n + 1) * cols);
  const prefFirstW = new Int32Array((n + 1) * cols).fill(-1);
  const prefI = new Int32Array((n + 1) * cols).fill(-1);
  const prefJ = new Int32Array((n + 1) * cols).fill(-1);

  const endLen = new Int32Array(n * m);
  const endAdj = new Int32Array(n * m);
  const endFirstW = new Int32Array(n * m).fill(-1);
  const prevI = new Int32Array(n * m).fill(-1);
  const prevJ = new Int32Array(n * m).fill(-1);

  const betterPrefix = (
    l1: number,
    a1: number,
    f1: number,
    l2: number,
    a2: number,
    f2: number
  ): boolean => l1 !== l2 ? l1 > l2 : a1 !== a2 ? a1 > a2 : f1 > f2;

  let bestLen = 0;
  let bestAdj = -1;
  let bestNegGap = -1_000_000_000;
  let bestI = -1;
  let bestJ = -1;

  for (let i = 0; i < n; i++) {
    const nText = nw[i]!.text;
    for (let j = 0; j < m; j++) {
      const pIdx = i * cols + j;
      let curLen = 0;
      let curAdj = 0;
      let curFirstW = -1;
      let curPrevI = -1;
      let curPrevJ = -1;

      if (nText === ww[j]!.text) {
        // Option 1: start a length-1 sequence at (i, j)
        curLen = 1;
        curAdj = 0;
        curFirstW = j;

        // Option 2: extend best non-adjacent prefix in [0..i-1] x [0..j-1]
        const pl = prefLen[pIdx]!;
        if (pl > 0) {
          const candLen = pl + 1;
          const candAdj = prefAdj[pIdx]!;
          const candFirstW = prefFirstW[pIdx]!;
          if (betterPrefix(candLen, candAdj, candFirstW, curLen, curAdj, curFirstW)) {
            curLen = candLen;
            curAdj = candAdj;
            curFirstW = candFirstW;
            curPrevI = prefI[pIdx]!;
            curPrevJ = prefJ[pIdx]!;
          }
        }

        // Option 3: extend adjacent predecessor (i - 1, j - 1)
        if (i > 0 && j > 0) {
          const aIdx = (i - 1) * m + (j - 1);
          const al = endLen[aIdx]!;
          if (al > 0) {
            const candLen = al + 1;
            const candAdj = endAdj[aIdx]! + 1;
            const candFirstW = endFirstW[aIdx]!;
            if (betterPrefix(candLen, candAdj, candFirstW, curLen, curAdj, curFirstW)) {
              curLen = candLen;
              curAdj = candAdj;
              curFirstW = candFirstW;
              curPrevI = i - 1;
              curPrevJ = j - 1;
            }
          }
        }

        const eIdx = i * m + j;
        endLen[eIdx] = curLen;
        endAdj[eIdx] = curAdj;
        endFirstW[eIdx] = curFirstW;
        prevI[eIdx] = curPrevI;
        prevJ[eIdx] = curPrevJ;

        const negGap = -(j - curFirstW);
        if (
          curLen > bestLen ||
          (curLen === bestLen &&
            (curAdj > bestAdj || (curAdj === bestAdj && negGap > bestNegGap)))
        ) {
          bestLen = curLen;
          bestAdj = curAdj;
          bestNegGap = negGap;
          bestI = i;
          bestJ = j;
        }
      }

      // Update prefix table at (i + 1, j + 1) from top (i, j + 1), left (i + 1, j), and (i, j)
      const topIdx = i * cols + (j + 1);
      const leftIdx = (i + 1) * cols + j;
      let outLen = prefLen[topIdx]!;
      let outAdj = prefAdj[topIdx]!;
      let outFirstW = prefFirstW[topIdx]!;
      let outI = prefI[topIdx]!;
      let outJ = prefJ[topIdx]!;

      if (betterPrefix(prefLen[leftIdx]!, prefAdj[leftIdx]!, prefFirstW[leftIdx]!, outLen, outAdj, outFirstW)) {
        outLen = prefLen[leftIdx]!;
        outAdj = prefAdj[leftIdx]!;
        outFirstW = prefFirstW[leftIdx]!;
        outI = prefI[leftIdx]!;
        outJ = prefJ[leftIdx]!;
      }
      if (curLen > 0 && betterPrefix(curLen, curAdj, curFirstW, outLen, outAdj, outFirstW)) {
        outLen = curLen;
        outAdj = curAdj;
        outFirstW = curFirstW;
        outI = i;
        outJ = j;
      }

      const dstIdx = (i + 1) * cols + (j + 1);
      prefLen[dstIdx] = outLen;
      prefAdj[dstIdx] = outAdj;
      prefFirstW[dstIdx] = outFirstW;
      prefI[dstIdx] = outI;
      prefJ[dstIdx] = outJ;
    }
  }

  const pairs: { ni: number; wi: number }[] = [];
  let ci = bestI;
  let cj = bestJ;
  while (ci !== -1 && cj !== -1) {
    pairs.push({ ni: ci, wi: cj });
    const eIdx = ci * m + cj;
    ci = prevI[eIdx]!;
    cj = prevJ[eIdx]!;
  }
  pairs.reverse();
  return pairs;
}

function checkAlignedSlots(
  needle: Piece[],
  window: Piece[],
  nPos: number[],
  wPos: number[],
  pairs: { ni: number; wi: number }[]
): boolean {
  let prevN = -1;
  let prevW = -1;
  for (const { ni, wi } of pairs) {
    const curN = nPos[ni]!;
    const curW = wPos[wi]!;
    if (!numsSubsequence(sliceNumbers(needle, prevN + 1, curN), sliceNumbers(window, prevW + 1, curW))) {
      return false;
    }
    prevN = curN;
    prevW = curW;
  }
  return numsSubsequence(sliceNumbers(needle, prevN + 1, needle.length), sliceNumbers(window, prevW + 1, window.length));
}

function splitClauses(pieces: Piece[]): Piece[][] {
  const clauses: Piece[][] = [];
  let current: Piece[] = [];
  let currentHasWord = false;
  let inBetween = false;
  let prevClauseId = pieces.length > 0 ? pieces[0]!.clauseId : 0;

  const hasWordAheadInClause = (fromIdx: number, clauseId: number): boolean => {
    for (let k = fromIdx; k < pieces.length && pieces[k]!.clauseId === clauseId; k++) {
      if (pieces[k]!.kind === "word") return true;
    }
    return false;
  };

  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i]!;
    if (p.clauseId !== prevClauseId) {
      if (current.length > 0) clauses.push(current);
      current = [];
      currentHasWord = false;
      inBetween = false;
      prevClauseId = p.clauseId;
    }
    if (p.kind === "word" && p.text === "between") {
      inBetween = true;
      current.push(p);
      currentHasWord = true;
      continue;
    }
    if (p.kind === "word" && CLAUSE_CONJ.has(p.text)) {
      if (p.text === "and" && inBetween) {
        inBetween = false;
        current.push(p);
        currentHasWord = true;
        continue;
      }
      if (currentHasWord && hasWordAheadInClause(i + 1, p.clauseId)) {
        clauses.push(current);
        current = [];
        currentHasWord = false;
        inBetween = false;
        continue;
      }
    }
    current.push(p);
    if (p.kind === "word") currentHasWord = true;
  }
  if (current.length > 0) clauses.push(current);
  return clauses;
}

function clauseWordOverlap(a: Piece[], b: Piece[]): { content: number; total: number } {
  const avail = new Map<string, number>();
  for (const p of b) {
    if (p.kind === "word") avail.set(p.text, (avail.get(p.text) ?? 0) + 1);
  }
  let content = 0;
  let total = 0;
  for (const p of a) {
    if (p.kind !== "word") continue;
    const left = avail.get(p.text) ?? 0;
    if (left > 0) {
      avail.set(p.text, left - 1);
      total++;
      if (!STOPWORDS.has(p.text)) content++;
    }
  }
  return { content, total };
}

interface WordBlock {
  nStart: number;
  nEnd: number;
  wStart: number;
  wEnd: number;
  len: number;
}

/**
 * Greedy contiguous word-block partition with ordered interior slot checks, monotone
 * order-preserving boundary gap matching, content-word guard, and inverted-block ownership
 * verification (Step 5a-3b).
 */
function bindReorderedBlocks(
  needle: Piece[],
  window: Piece[],
  nw: Piece[],
  nPos: number[],
  ww: Piece[],
  wPos: number[],
  nwHasContent: boolean,
  budget: BindBudget
): boolean {
  const cells = nw.length * ww.length;
  if (cells > MAX_LCS_CELLS || cells > budget.cellsRemaining) return false;
  budget.cellsRemaining -= cells;

  const nUsed = new Uint8Array(nw.length);
  const wUsed = new Uint8Array(ww.length);
  const blocks: WordBlock[] = [];

  for (;;) {
    if (blocks.length >= MAX_REORDER_BLOCKS) return false;
    let bestContent = -1;
    let bestLen = 0;
    let bestNS = 0;
    let bestWS = 0;

    for (let ns = 0; ns < nw.length; ns++) {
      if (nUsed[ns]) continue;
      for (let ws = 0; ws < ww.length; ws++) {
        if (wUsed[ws] || nw[ns]!.text !== ww[ws]!.text) continue;
        // Only start at the beginning of a maximal unmatched run
        if (ns > 0 && ws > 0 && !nUsed[ns - 1] && !wUsed[ws - 1] && nw[ns - 1]!.text === ww[ws - 1]!.text) {
          continue;
        }
        let len = 0;
        let content = 0;
        while (
          ns + len < nw.length &&
          ws + len < ww.length &&
          !nUsed[ns + len] &&
          !wUsed[ws + len] &&
          nw[ns + len]!.text === ww[ws + len]!.text
        ) {
          if (!STOPWORDS.has(nw[ns + len]!.text)) content++;
          len++;
        }
        if (
          content > bestContent ||
          (content === bestContent &&
            (len > bestLen ||
              (len === bestLen &&
                (ns < bestNS || (ns === bestNS && ws < bestWS)))))
        ) {
          bestContent = content;
          bestLen = len;
          bestNS = ns;
          bestWS = ws;
        }
      }
    }

    if (bestLen === 0) break;
    for (let q = 0; q < bestLen; q++) {
      nUsed[bestNS + q] = 1;
      wUsed[bestWS + q] = 1;
    }
    blocks.push({
      nStart: bestNS,
      nEnd: bestNS + bestLen - 1,
      wStart: bestWS,
      wEnd: bestWS + bestLen - 1,
      len: bestLen,
    });
  }

  blocks.sort((a, b) => a.nStart - b.nStart);

  const blockHasContent: boolean[] = blocks.map((b) => {
    for (let q = b.nStart; q <= b.nEnd; q++) {
      if (!STOPWORDS.has(nw[q]!.text)) return true;
    }
    return false;
  });
  if (nwHasContent && !blockHasContent.some(Boolean)) return false;

  // Verify interior slots of every block in order and consume matched interior window numbers.
  const nHandled = new Uint8Array(needle.length);
  const wConsumed = new Uint8Array(window.length);
  const blockHasNum = new Uint8Array(blocks.length);

  for (let t = 0; t < blocks.length; t++) {
    const b = blocks[t]!;
    for (let q = 0; q < b.len - 1; q++) {
      const nLo = nPos[b.nStart + q]! + 1;
      const nHi = nPos[b.nStart + q + 1]!;
      const wLo = wPos[b.wStart + q]! + 1;
      const wHi = wPos[b.wStart + q + 1]!;

      const nIdx: number[] = [];
      for (let i = nLo; i < nHi; i++) {
        if (needle[i]!.kind === "num") {
          nIdx.push(i);
          nHandled[i] = 1;
        }
      }
      if (nIdx.length === 0) continue;

      let wCursor = wLo;
      for (const ni of nIdx) {
        const np = needle[ni]!;
        let found = -1;
        for (let wi = wCursor; wi < wHi; wi++) {
          if (!wConsumed[wi] && numMatches(np, window[wi]!)) {
            found = wi;
            break;
          }
        }
        if (found === -1) return false;
        wConsumed[found] = 1;
        wCursor = found + 1;
      }
      blockHasNum[t] = 1;
    }
  }

  // Build window edge buckets wLeft(B) and wRight(B) for each block (in window order).
  const wLeftBuckets: number[][] = [];
  const wRightBuckets: number[][] = [];
  for (const b of blocks) {
    let prevW = b.wStart - 1;
    while (prevW >= 0 && !wUsed[prevW]) prevW--;
    const leftLo = prevW === -1 ? 0 : wPos[prevW]! + 1;
    const leftHi = wPos[b.wStart]!;
    const leftBucket: number[] = [];
    for (let i = leftLo; i < leftHi; i++) {
      if (window[i]!.kind === "num" && !wConsumed[i]) leftBucket.push(i);
    }
    wLeftBuckets.push(leftBucket);

    let nextW = b.wEnd + 1;
    while (nextW < ww.length && !wUsed[nextW]) nextW++;
    const rightLo = wPos[b.wEnd]! + 1;
    const rightHi = nextW === ww.length ? window.length : wPos[nextW]!;
    const rightBucket: number[] = [];
    for (let i = rightLo; i < rightHi; i++) {
      if (window[i]!.kind === "num" && !wConsumed[i]) rightBucket.push(i);
    }
    wRightBuckets.push(rightBucket);
  }

  // Group remaining (non-interior) needle numbers by their gap (leftIdx, rightIdx).
  interface BoundaryGap {
    leftIdx: number;
    rightIdx: number;
    nums: number[];
  }
  const gaps: BoundaryGap[] = [];
  for (let i = 0; i < needle.length; i++) {
    if (needle[i]!.kind !== "num" || nHandled[i]) continue;
    let leftIdx = -1;
    let rightIdx = -1;
    for (let t = 0; t < blocks.length; t++) {
      const b = blocks[t]!;
      if (nPos[b.nEnd]! < i) leftIdx = t;
      else if (nPos[b.nStart]! > i) {
        rightIdx = t;
        break;
      }
    }
    const last = gaps[gaps.length - 1];
    if (last && last.leftIdx === leftIdx && last.rightIdx === rightIdx) {
      last.nums.push(i);
    } else {
      gaps.push({ leftIdx, rightIdx, nums: [i] });
    }
  }

  // Structural validity of the block permutation after boundary numbers are assigned:
  // 1. A block holding a bound number cannot act as a stationary pivot between two swapped
  //    content-bearing blocks (B_i < B_m < B_j in needle, B_j < B_m < B_i in window). This
  //    rejects subject swaps around stationary numbers (even for numbered entities like
  //    "Phase 1" / "Phase 2" or "Q1" / "Q2") while preserving faithful reorders of numberless
  //    subordinate clauses ("after South peaked") and coordinated noun phrases ("Revenue and profit").
  //    Conservative trade-off: this also rejects double-sided reorders where two content-bearing
  //    modifiers swap across a stationary numeric block (e.g. "Last year ... 5 percent ... overall"
  //    vs "Overall ... 5 percent ... last year"), preferring fail-closed swap rejection.
  // 2. A dangling stopword-only block with no bound number cannot move out of order to the
  //    window edge past a numeric block (e.g. "in 2025 5 percent..." vs "2025 5 percent... in").
  const blockOrderValid = (): boolean => {
    for (let m = 1; m < blocks.length - 1; m++) {
      if (!blockHasNum[m]) continue;
      const mW = blocks[m]!.wStart;
      let hasLeftMovedRight = false;
      for (let i = 0; i < m; i++) {
        if (blockHasContent[i] && blocks[i]!.wStart > mW) {
          hasLeftMovedRight = true;
          break;
        }
      }
      if (!hasLeftMovedRight) continue;
      for (let j = m + 1; j < blocks.length; j++) {
        if (blockHasContent[j] && blocks[j]!.wStart < mW) return false;
      }
    }
    for (let t = 0; t < blocks.length; t++) {
      if (blockHasContent[t] || blockHasNum[t]) continue;
      const b = blocks[t]!;
      const atEdge = b.wStart === 0 || b.wEnd === ww.length - 1;
      if (!atEdge) continue;
      for (let u = 0; u < blocks.length; u++) {
        if (!blockHasNum[u]) continue;
        if ((t < u && b.wStart > blocks[u]!.wStart) || (t > u && b.wStart < blocks[u]!.wStart)) {
          return false;
        }
      }
    }
    return true;
  };

  if (gaps.length === 0) return blockOrderValid();
  if (blocks.length === 0) return false;

  // Match an ordered slice of needle number indices into an ordered window bucket, consuming
  // matched window indices greedily left-to-right (optimal for ordered subsequence matching).
  const matchIntoBucket = (nIndices: number[], bucket: number[]): number[] | null => {
    if (nIndices.length === 0) return [];
    const chosen: number[] = [];
    let cursor = 0;
    for (const ni of nIndices) {
      const np = needle[ni]!;
      let found = -1;
      for (let k = cursor; k < bucket.length; k++) {
        const wi = bucket[k]!;
        if (!wConsumed[wi] && numMatches(np, window[wi]!)) {
          found = k;
          break;
        }
      }
      if (found === -1) return null;
      chosen.push(bucket[found]!);
      cursor = found + 1;
    }
    return chosen;
  };

  let states = 0;
  const solveGap = (gIdx: number): boolean => {
    if (++states > MAX_GAP_SEARCH_STATES) return false;
    if (gIdx === gaps.length) return blockOrderValid();

    const gap = gaps[gIdx]!;
    const { leftIdx, rightIdx, nums } = gap;

    if (leftIdx === -1) {
      if (rightIdx === -1) return false;
      const chosen = matchIntoBucket(nums, wLeftBuckets[rightIdx]!);
      if (chosen === null) return false;
      const prevHas = blockHasNum[rightIdx]!;
      for (const wi of chosen) wConsumed[wi] = 1;
      if (chosen.length > 0) blockHasNum[rightIdx] = 1;
      const ok = solveGap(gIdx + 1);
      for (const wi of chosen) wConsumed[wi] = 0;
      blockHasNum[rightIdx] = prevHas;
      return ok;
    }

    if (rightIdx === -1) {
      const chosen = matchIntoBucket(nums, wRightBuckets[leftIdx]!);
      if (chosen === null) return false;
      const prevHas = blockHasNum[leftIdx]!;
      for (const wi of chosen) wConsumed[wi] = 1;
      if (chosen.length > 0) blockHasNum[leftIdx] = 1;
      const ok = solveGap(gIdx + 1);
      for (const wi of chosen) wConsumed[wi] = 0;
      blockHasNum[leftIdx] = prevHas;
      return ok;
    }

    // Both leftIdx and rightIdx exist: try monotone split points p (0..nums.length) so
    // nums[0..p-1] bind in-order to wRight(leftIdx) and nums[p..end] bind in-order to
    // wLeft(rightIdx), preventing cross-over swaps within the same gap while respecting clauseId.
    const leftClause = nw[blocks[leftIdx]!.nEnd]!.clauseId;
    const rightClause = nw[blocks[rightIdx]!.nStart]!.clauseId;
    for (let p = 0; p <= nums.length; p++) {
      let clauseOk = true;
      for (let k = 0; k < p; k++) {
        const c = needle[nums[k]!]!.clauseId;
        if (c === rightClause && c !== leftClause) {
          clauseOk = false;
          break;
        }
      }
      if (!clauseOk) continue;
      for (let k = p; k < nums.length; k++) {
        const c = needle[nums[k]!]!.clauseId;
        if (c === leftClause && c !== rightClause) {
          clauseOk = false;
          break;
        }
      }
      if (!clauseOk) continue;

      const leftChosen = matchIntoBucket(nums.slice(0, p), wRightBuckets[leftIdx]!);
      if (leftChosen === null) continue;
      for (const wi of leftChosen) wConsumed[wi] = 1;

      const rightChosen = matchIntoBucket(nums.slice(p), wLeftBuckets[rightIdx]!);
      if (rightChosen !== null) {
        const prevLeft = blockHasNum[leftIdx]!;
        const prevRight = blockHasNum[rightIdx]!;
        for (const wi of rightChosen) wConsumed[wi] = 1;
        if (leftChosen.length > 0) blockHasNum[leftIdx] = 1;
        if (rightChosen.length > 0) blockHasNum[rightIdx] = 1;
        const ok = solveGap(gIdx + 1);
        for (const wi of rightChosen) wConsumed[wi] = 0;
        blockHasNum[leftIdx] = prevLeft;
        blockHasNum[rightIdx] = prevRight;
        if (ok) {
          for (const wi of leftChosen) wConsumed[wi] = 0;
          return true;
        }
      }
      for (const wi of leftChosen) wConsumed[wi] = 0;
    }
    return false;
  };

  return solveGap(0);
}

function bindSingleClause(
  needle: Piece[],
  window: Piece[],
  allowClauseBijection: boolean,
  budget: BindBudget
): boolean {
  const needleNums = needle.filter((p) => p.kind === "num");
  if (needleNums.length === 0) return true;
  const windowNums = window.filter((p) => p.kind === "num");

  // Step 5a-1: exact bipartite multiset capacity check.
  if (!numsSatisfy(needleNums, windowNums)) return false;

  const { words: nw, pos: nPos } = extractWords(needle);
  const { words: ww, pos: wPos } = extractWords(window);

  if (nw.length === 0) {
    return (
      needleNums.length === windowNums.length &&
      needleNums.every((np, idx) => numMatches(np, windowNums[idx]!))
    );
  }

  const nwHasContent = nw.some((w) => !STOPWORDS.has(w.text));

  // Step 5a-2: in-order word-LCS alignment.
  if (nw.length === ww.length && nw.every((w, idx) => w.text === ww[idx]!.text)) {
    const pairs = nw.map((_, idx) => ({ ni: idx, wi: idx }));
    return checkAlignedSlots(needle, window, nPos, wPos, pairs);
  }

  // Fallback for very long sentences exceeding MAX_LCS_CELLS: trim identical piece prefix/suffix
  // (matching both words and numbers identically) so long repetitive passages still resolve.
  if (nw.length * ww.length > MAX_LCS_CELLS) {
    let pref = 0;
    const minLen = Math.min(needle.length, window.length);
    while (
      pref < minLen &&
      needle[pref]!.kind === window[pref]!.kind &&
      (needle[pref]!.kind === "word"
        ? needle[pref]!.text === window[pref]!.text
        : numMatches(needle[pref]!, window[pref]!))
    ) {
      pref++;
    }
    let suff = 0;
    while (
      pref + suff < minLen &&
      needle[needle.length - 1 - suff]!.kind === window[window.length - 1 - suff]!.kind &&
      (needle[needle.length - 1 - suff]!.kind === "word"
        ? needle[needle.length - 1 - suff]!.text === window[window.length - 1 - suff]!.text
        : numMatches(needle[needle.length - 1 - suff]!, window[window.length - 1 - suff]!))
    ) {
      suff++;
    }
    if (pref > 0 || suff > 0) {
      const subN = needle.slice(pref, needle.length - suff);
      const subW = window.slice(pref, window.length - suff);
      if (!subN.some((p) => p.kind === "num")) {
        if (!nwHasContent) return true;
        for (let i = 0; i < pref; i++) {
          if (needle[i]!.kind === "word" && !STOPWORDS.has(needle[i]!.text)) return true;
        }
        for (let i = needle.length - suff; i < needle.length; i++) {
          if (needle[i]!.kind === "word" && !STOPWORDS.has(needle[i]!.text)) return true;
        }
        return false;
      }
      return bindSingleClause(subN, subW, allowClauseBijection, budget);
    }
    return false;
  }

  const lcs = optimalWordLcs(nw, ww, budget);
  if (lcs === null) return false;

  const matchedN = new Uint8Array(nw.length);
  const matchedW = new Uint8Array(ww.length);
  for (const { ni, wi } of lcs) {
    matchedN[ni] = 1;
    matchedW[wi] = 1;
  }

  const unmatchedNTexts = new Set<string>();
  for (let i = 0; i < nw.length; i++) {
    if (!matchedN[i]) unmatchedNTexts.add(nw[i]!.text);
  }
  let hasReorderedWord = false;
  for (let j = 0; j < ww.length; j++) {
    if (!matchedW[j] && unmatchedNTexts.has(ww[j]!.text)) {
      hasReorderedWord = true;
      break;
    }
  }

  if (!hasReorderedWord) {
    // If the needle has content words, require at least one matched content word so a number
    // cannot bind solely via a stopword (e.g. "the 5 cat" matching window "the 5 dog").
    if (nwHasContent && !lcs.some(({ ni }) => !STOPWORDS.has(nw[ni]!.text))) {
      return false;
    }
    return checkAlignedSlots(needle, window, nPos, wPos, lcs);
  }

  // Step 5a-3a: non-identity clause bijection (catches swapped subjects/clauses with paraphrases
  // without breaking shared sentence-level modifiers that move from start to end across "and").
  if (allowClauseBijection) {
    const nc = splitClauses(needle);
    const wc = splitClauses(window);
    if (
      nc.length >= 2 &&
      nc.length === wc.length &&
      nc.every((c) => c.some((p) => p.kind === "word")) &&
      wc.every((c) => c.some((p) => p.kind === "word"))
    ) {
      const match: number[] = [];
      const usedW = new Set<number>();
      let bijection = true;
      for (let i = 0; i < nc.length; i++) {
        let bestJ = -1;
        let bestContent = -1;
        let bestTotal = -1;
        let tied = false;
        for (let j = 0; j < wc.length; j++) {
          const score = clauseWordOverlap(nc[i]!, wc[j]!);
          if (
            score.content > bestContent ||
            (score.content === bestContent && score.total > bestTotal)
          ) {
            bestContent = score.content;
            bestTotal = score.total;
            bestJ = j;
            tied = false;
          } else if (score.content === bestContent && score.total === bestTotal) {
            tied = true;
          }
        }
        if (bestJ === -1 || tied || usedW.has(bestJ)) {
          bijection = false;
          break;
        }
        usedW.add(bestJ);
        match.push(bestJ);
      }
      if (bijection && !match.every((j, i) => j === i)) {
        return nc.every((clause, i) => bindSingleClause(clause, wc[match[i]!]!, false, budget));
      }
    }
  }

  // Step 5a-3b: greedy contiguous word-block partition + ordered interior slots + boundary gaps.
  return bindReorderedBlocks(needle, window, nw, nPos, ww, wPos, nwHasContent, budget);
}

/**
 * Verify that every number in `needle` binds to a matching number in `window` with one-to-one
 * consumption and consistent word-context alignment (INFER-758).
 */
function numbersBind(needle: Piece[], window: Piece[], budget: BindBudget): boolean {
  return bindSingleClause(needle, window, true, budget);
}

/** Distinct non-stopword tokens in a needle — the actual claim content. */
function distinctContentTokens(tokens: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of tokens) if (!STOPWORDS.has(t)) out.add(t);
  return out;
}

/**
 * Does the token list contain a negation? Handles the "n't" contraction too: normalization
 * strips the apostrophe so "isn't" → "isn t", leaving a bare "t" — we treat a standalone "t"
 * immediately following a verb-ish token as too noisy, so instead we detect "n't" on the RAW
 * text separately (see `hasNegation`).
 */
function hasNegationTokens(tokens: string[]): boolean {
  for (const t of tokens) if (NEGATION_TOKENS.has(t)) return true;
  return false;
}

/** Negation detection over the ORIGINAL string: explicit tokens OR an "n't" contraction. */
function hasNegation(original: string, tokens: string[]): boolean {
  if (hasNegationTokens(tokens)) return true;
  return /n['’]t\b/i.test(original);
}

// ─── Bigram scoring ────────────────────────────────────────────────────────────────

/** Consecutive token pairs ("a b c" → ["a b", "b c"]). A single token yields the token itself. */
function bigrams(tokens: string[]): string[] {
  if (tokens.length <= 1) return [...tokens];
  const out: string[] = [];
  for (let i = 0; i < tokens.length - 1; i++) out.push(tokens[i] + " " + tokens[i + 1]);
  return out;
}

function bigramCounts(tokens: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const b of bigrams(tokens)) counts.set(b, (counts.get(b) ?? 0) + 1);
  return counts;
}

/** Exact integer multiset intersection count of `needleBigrams` with `bigrams(windowTokens)`. */
function countBigramHits(needleBigrams: Map<string, number>, windowTokens: string[]): number {
  const seen = new Map<string, number>();
  let hits = 0;
  for (const b of bigrams(windowTokens)) {
    const cap = needleBigrams.get(b);
    if (cap === undefined) continue;
    const used = seen.get(b) ?? 0;
    if (used < cap) {
      hits++;
      seen.set(b, used + 1);
    }
  }
  return hits;
}

function maskNumberToken(token: string): string {
  return token.replace(/-?\d+(?:\.\d+)*/g, "#");
}

function tokenize(s: string): string[] {
  const n = normalizeForMatch(s);
  return n.length === 0 ? [] : n.split(" ");
}

function exactSlice(haystack: string, hay: { text: string; origin: Int32Array }, at: number, needleLen: number): string {
  const last = hay.origin[at + needleLen - 1]!;
  const lastCode = haystack.charCodeAt(last);
  let end: number;
  if (isDigitCode(lastCode)) {
    end = numberEnd(haystack, last);
  } else if (lastCode === 46 && isDigitCode(haystack.charCodeAt(last + 1))) {
    end = leadingDecimalEnd(haystack, last);
  } else if (lastCode === 45 || lastCode === 0x2212 || lastCode === 0x2013) {
    let ns = last + 1;
    if (ns < haystack.length && isCurrencyCode(haystack.charCodeAt(ns))) ns++;
    if (haystack.charCodeAt(ns) === 46 && isDigitCode(haystack.charCodeAt(ns + 1))) {
      end = leadingDecimalEnd(haystack, ns);
    } else if (isDigitCode(haystack.charCodeAt(ns))) {
      end = numberEnd(haystack, ns);
    } else {
      end = last + 1;
    }
  } else {
    end = last + 1;
  }
  return haystack.slice(hay.origin[at]!, end);
}

interface ConsumedTokenRange {
  sentenceIdx: number;
  startTok: number;
  endTok: number;
}

function rangesOverlap(
  consumed: ConsumedTokenRange[],
  sentenceIdx: number,
  startTok: number,
  endTok: number
): boolean {
  for (const r of consumed) {
    if (r.sentenceIdx === sentenceIdx && startTok < r.endTok && r.startTok < endTok) return true;
  }
  return false;
}

/**
 * Match a single needle sentence against pre-split source sentences without ever sliding a
 * window across sentence boundaries (INFER-758).
 *
 * Tie-breaking order `(hits DESC, maskedHits DESC, numbersBind DESC, earliestStart ASC)`
 * deliberately evaluates `maskedHits` before `numbersBind` and negation/direction guards
 * (conservative against false accepts: a closer-worded wrong-number/negated passage wins
 * the window and is then rejected by the guards rather than skipping to a weaker passage).
 */
function matchOneNeedle(
  needle: string,
  haySentences: string[],
  threshold: number,
  checkExactAndTrivial: boolean,
  consumed?: ConsumedTokenRange[]
): SpanMatch {
  if (checkExactAndTrivial) {
    // Enforce trivial-needle guard BEFORE exact matching on multi-sentence needles so short
    // fragments ("In 2025.", "Yes.") cannot detach and match unrelated sentences.
    if (distinctContentTokens(tokenize(needle)).size < 2) {
      return { matched: false, span: "", ratio: 0 };
    }
    const needleText = matchText(needle).text;
    if (needleText.length === 0) return { matched: false, ratio: 0 };
    const needleTokCount = needleText.split(" ").length;
    for (let sIdx = 0; sIdx < haySentences.length; sIdx++) {
      const hs = haySentences[sIdx]!;
      const hay = matchText(hs);
      let searchFrom = 0;
      while (searchFrom <= hay.text.length - needleText.length) {
        const at = indexOfWhole(needleText, hay.text, searchFrom);
        if (at === -1) break;
        let startTok = 0;
        for (let k = 0; k < at; k++) if (hay.text.charCodeAt(k) === 32) startTok++;
        const endTok = startTok + needleTokCount;
        if (!consumed || !rangesOverlap(consumed, sIdx, startTok, endTok)) {
          if (consumed) consumed.push({ sentenceIdx: sIdx, startTok, endTok });
          return { matched: true, span: exactSlice(hs, hay, at, needleText.length), ratio: 1 };
        }
        searchFrom = at + 1;
      }
    }
  }

  const { tokens: needleTokens, breakBefore: needleBreakBefore } = matchTokensWithBreaks(needle);
  if (needleTokens.length === 0) return { matched: false, ratio: 0 };

  const needleParsed = parsePieces(needleTokens, needleBreakBefore);
  const needleHasNumbers = needleParsed.some((p) => p.kind === "num");
  const needleBigrams = bigramCounts(needleTokens);
  const nbLen = Math.max(1, needleTokens.length - 1);
  const maskedNeedleBigrams = needleHasNumbers
    ? bigramCounts(needleTokens.map(maskNumberToken))
    : null;

  const budget: BindBudget = { cellsRemaining: 500_000 };
  const winSize = needleTokens.length;
  let best: {
    sentenceIdx: number;
    startTok: number;
    endTok: number;
    tokens: string[];
    breaks: boolean[];
    hits: number;
    maskedHits: number | null;
    bound: boolean | null;
  } | null = null;

  for (let sIdx = 0; sIdx < haySentences.length; sIdx++) {
    const haySentence = haySentences[sIdx]!;
    const { tokens: sTokens, breakBefore: sBreaks } = matchTokensWithBreaks(haySentence);
    if (sTokens.length === 0) continue;

    const lastStart = Math.max(0, sTokens.length - winSize);
    for (let start = 0; start <= lastStart; start++) {
      const end = Math.min(start + winSize, sTokens.length);
      if (consumed && rangesOverlap(consumed, sIdx, start, end)) continue;

      const wTokens = sTokens.slice(start, end);
      const wBreaks = sBreaks.slice(start, end);
      wBreaks[0] = false;

      const hits = countBigramHits(needleBigrams, wTokens);
      if (best === null || hits > best.hits) {
        best = {
          sentenceIdx: sIdx,
          startTok: start,
          endTok: end,
          tokens: wTokens,
          breaks: wBreaks,
          hits,
          maskedHits: null,
          bound: null,
        };
        continue;
      }
      if (!needleHasNumbers || hits < best.hits) continue;

      if (best.maskedHits === null) {
        best.maskedHits = countBigramHits(maskedNeedleBigrams!, best.tokens.map(maskNumberToken));
      }
      const wMaskedHits = countBigramHits(maskedNeedleBigrams!, wTokens.map(maskNumberToken));
      if (wMaskedHits > best.maskedHits) {
        best = {
          sentenceIdx: sIdx,
          startTok: start,
          endTok: end,
          tokens: wTokens,
          breaks: wBreaks,
          hits,
          maskedHits: wMaskedHits,
          bound: null,
        };
        continue;
      }
      if (wMaskedHits < best.maskedHits) continue;

      if (best.bound === null) {
        best.bound = numbersBind(needleParsed, parsePieces(best.tokens, best.breaks), budget);
      }
      if (!best.bound) {
        const wBound = numbersBind(needleParsed, parsePieces(wTokens, wBreaks), budget);
        if (wBound) {
          best = {
            sentenceIdx: sIdx,
            startTok: start,
            endTok: end,
            tokens: wTokens,
            breaks: wBreaks,
            hits,
            maskedHits: wMaskedHits,
            bound: true,
          };
        }
      }
    }
  }

  if (best === null) return { matched: false, ratio: 0 };
  if (needleHasNumbers && best.bound === null) {
    // Use a dedicated final-check budget so earlier tie-breaking cannot starve the winning window.
    best.bound = numbersBind(needleParsed, parsePieces(best.tokens, best.breaks), {
      cellsRemaining: MAX_LCS_CELLS,
    });
  }

  const bestRatio = best.hits / nbLen;
  const span = best.tokens.join(" ");

  // ── (5a) Numeric binding guard: every needle number must bind to its context in the window. ──
  if (needleHasNumbers && !best.bound) {
    return { matched: false, span, ratio: bestRatio };
  }

  // ── (5b) Negation polarity guard: reject a one-sided negation mismatch. ──
  const needleNeg = hasNegation(needle, needleTokens);
  const windowNeg = hasNegation(span, best.tokens);
  if (needleNeg !== windowNeg) {
    return { matched: false, span, ratio: bestRatio };
  }

  // ── (5c) Directional-antonym guard: reject a clean up-vs-down inversion (increase/reduce …). ──
  const needleDir = direction(needleTokens);
  const windowDir = direction(best.tokens);
  if ((needleDir === "up" && windowDir === "down") || (needleDir === "down" && windowDir === "up")) {
    return { matched: false, span, ratio: bestRatio };
  }

  const matched = bestRatio >= threshold;
  if (matched && consumed) {
    consumed.push({ sentenceIdx: best.sentenceIdx, startTok: best.startTok, endTok: best.endTok });
  }
  return { matched, span, ratio: bestRatio };
}

// ─── Span matching ───────────────────────────────────────────────────────────────

export interface SpanMatch {
  matched: boolean;
  span?: string;
  ratio: number;
}

/**
 * Find whether `needle` appears (closely enough) in `haystack`.
 *
 *  1. Normalize both. Empty needle → {matched:false, ratio:0}.
 *  2. Exact normalized substring → {matched:true, ratio:1, span:<original haystack slice>}.
 *     Numbers compare by value and only as a whole: "5" is not found in "15" or "5.2".
 *  3. Trivial-needle guard (#4): if the needle has fewer than 2 distinct CONTENT tokens
 *     (non-stopwords), do NOT fall through to fuzzy matching — an exact substring is required,
 *     so a stopword-only / single-content-word quote cannot be inflated to a match by overlap.
 *  4. Else segment the source into sentences (`splitSourceSentences`) and slide a token window
 *     strictly within each sentence, scoring by BIGRAM multiset hits with deterministic
 *     tie-breaking `(hits DESC, maskedHits DESC, numbersBind DESC, earliestStart ASC)`.
 *     Multi-sentence needles match sentence-by-sentence.
 *  5. GUARDS applied to the best window, independent of the ratio:
 *       - Numeric binding guard (#1, INFER-758): every needle number must bind one-to-one to
 *         its aligned context in the window.
 *       - Negation polarity (#2): if exactly one of {needle, best window} is negated, reject.
 *       - Directional antonym: reject clean up-vs-down inversion.
 *     matched = bestRatio >= threshold AND all guards pass.
 */
export function findSpan(needle: string, haystack: string, threshold: number): SpanMatch {
  const needleText = matchText(needle).text;
  if (needleText.length === 0) return { matched: false, ratio: 0 };

  // ── (2) Exact normalized-substring fast path, recovering the original haystack slice. ──
  const hay = matchText(haystack);
  const at = indexOfWhole(needleText, hay.text);
  if (at !== -1) {
    return { matched: true, span: exactSlice(haystack, hay, at, needleText.length), ratio: 1 };
  }

  // ── (3) Trivial-needle guard: too little content to fuzzy-match safely. ──
  // With <2 distinct content tokens, the only honest evidence is a literal substring (handled
  // above). Anything else (stopword padding, a lone repeated word) must NOT fuzzy-resolve.
  if (distinctContentTokens(tokenize(needle)).size < 2) {
    return { matched: false, span: "", ratio: 0 };
  }

  // ── (4) Sentence-bounded sliding token-window BIGRAM overlap over the haystack. ──
  if (hay.text.length === 0) return { matched: false, ratio: 0 };
  const haySentences = splitSourceSentences(haystack);
  if (haySentences.length === 0) return { matched: false, ratio: 0 };

  const needleSentences = splitSourceSentences(needle);
  if (needleSentences.length >= 2) {
    const consumed: ConsumedTokenRange[] = [];
    const matchedSpans: string[] = [];
    let minRatio = 1;
    let matchedAny = false;
    for (const ns of needleSentences) {
      if (matchText(ns).text.length === 0) continue;
      matchedAny = true;
      const r = matchOneNeedle(ns, haySentences, threshold, true, consumed);
      if (!r.matched) return { matched: false, span: r.span ?? "", ratio: r.ratio };
      if (r.span) matchedSpans.push(r.span);
      if (r.ratio < minRatio) minRatio = r.ratio;
    }
    if (!matchedAny) return { matched: false, ratio: 0 };
    return { matched: true, span: matchedSpans.join(" "), ratio: minRatio };
  }

  return matchOneNeedle(needle, haySentences, threshold, false);
}

// ─── Citation-marker extraction ──────────────────────────────────────────────────

// Require MATCHED delimiters: `[ … ]` OR `( … )` only — `[S1)` / `(S2]` must NOT extract (#7).
// Two alternatives, each closing with the partner of its opener.
const MARKER_RE = /\[\s*((?:s\d+\s*,\s*)*s\d+)\s*\]|\(\s*((?:s\d+\s*,\s*)*s\d+)\s*\)/gi;

/**
 * Extract citation markers like `[S1]`, `[S2, S3]`, `[S4][S5]`, `(S6)` from a report →
 * unique source ids in first-seen order, e.g. `["S1","S2","S3"]`. Case-insensitive on the S;
 * ids are normalized to an uppercase `S`.
 */
export function extractCitedSourceIds(reportMarkdown: string): string[] {
  const seen = new Set<string>();
  const order: string[] = [];
  let m: RegExpExecArray | null;
  MARKER_RE.lastIndex = 0;
  while ((m = MARKER_RE.exec(reportMarkdown)) !== null) {
    const group = m[1] ?? m[2]!; // bracket group OR paren group: one-or-more "s<digits>", comma-sep
    for (const raw of group.split(",")) {
      const id = canonicalId(raw.trim());
      if (id && !seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
  }
  return order;
}

/** "s7" / "S7" → "S7"; anything not matching the sN shape → "". */
function canonicalId(raw: string): string {
  const m = /^s(\d+)$/i.exec(raw.trim());
  return m ? `S${m[1]}` : "";
}

/** Strip every `[S#]`/`(S#)` citation marker from a sentence (so they don't pollute matching). */
const MARKER_STRIP_RE = /\[\s*(?:s\d+\s*,\s*)*s\d+\s*\]|\(\s*(?:s\d+\s*,\s*)*s\d+\s*\)/gi;

/** Common abbreviations whose trailing period is NOT a sentence boundary (avoids over-splitting). */
const ABBREVIATIONS = new Set<string>([
  "dr", "mr", "mrs", "ms", "prof", "st", "jr", "sr", "vs", "etc", "al", "fig", "figs", "eq", "eqs",
  "no", "nos", "vol", "vols", "pp", "cf", "approx", "inc", "ltd", "co", "e.g", "i.e", "u.s", "u.k",
  "ca", "est", "ref", "refs", "sec", "ch", "ed", "eds", "repr",
]);

/**
 * True when `s` ends in a known abbreviation — i.e. its trailing period is a FALSE sentence
 * boundary. Citation markers are stripped first so a real sentence ending in "[S1]." is never
 * mistaken for an abbreviation. We do NOT treat a bare single-letter token as an initial: that
 * over-merged real sentences ending in a one-letter word ("…earned grade A. It exceeded…"); an
 * un-merged initial ("J. Smith found X [S1]") degrades gracefully — the "J." fragment is dropped
 * as too-short and the marker stays with its content.
 */
function endsWithAbbreviation(s: string): boolean {
  const cleaned = s.replace(MARKER_STRIP_RE, " ").trimEnd();
  const m = cleaned.match(/([A-Za-z][A-Za-z.]*)\.$/);
  if (!m) return false;
  return ABBREVIATIONS.has(m[1]!.toLowerCase());
}

/**
 * Abbreviation check for `splitSourceSentences`: matches `endsWithAbbreviation`, except
 * lowercase `"no."` (as in `"The answer was no. 32 percent..."`) is treated as a sentence end,
 * while capitalized `"No."` (as in `"No. 5"`) stays merged.
 */
function endsWithSourceAbbreviation(s: string): boolean {
  const cleaned = s.replace(MARKER_STRIP_RE, " ").trimEnd();
  const m = cleaned.match(/([A-Za-z][A-Za-z.]*)\.$/);
  if (!m) return false;
  if (m[1] === "no") return false;
  return ABBREVIATIONS.has(m[1]!.toLowerCase());
}

/**
 * Source-safe sentence splitter for the fuzzy path of `findSpan` (INFER-758). Preserves
 * hard-wrapped prose across single newlines, isolates markdown headings, table rows, and
 * fenced code lines as separate segments, splits on terminal punctuation (including closing
 * quotes/brackets) followed by whitespace, and re-merges known abbreviations without
 * splitting on semicolons.
 */
function splitSourceSentences(s: string): string[] {
  const blocks: string[] = [];
  let proseBuf = "";
  let inFence = false;
  const flushProse = (): void => {
    if (proseBuf.length > 0) {
      blocks.push(proseBuf);
      proseBuf = "";
    }
  };

  for (const rawLine of s.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      flushProse();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (trimmed.length > 0) blocks.push(trimmed);
      continue;
    }
    if (trimmed.length === 0) {
      flushProse();
      continue;
    }
    // Markdown thematic breaks (---, ***, ___) and setext heading underlines (===)
    // separate adjacent blocks and are not prose content.
    const compactRule = trimmed.replace(/\s+/g, "");
    if (/^([-*_])\1{2,}$/.test(compactRule) || /^={3,}$/.test(compactRule)) {
      flushProse();
      continue;
    }
    // Headings and table rows are standalone blocks (never merged with adjacent lines).
    if (/^#{1,6}\s/.test(trimmed) || /^\|/.test(trimmed)) {
      flushProse();
      blocks.push(trimmed);
      continue;
    }
    // List items and blockquotes start a new block (hard-wrapped continuation lines may follow).
    if (/^(?:[-*+]\s|\d+[.)]\s|>\s)/.test(trimmed)) {
      flushProse();
      proseBuf = trimmed;
      continue;
    }
    proseBuf = proseBuf.length > 0 ? `${proseBuf} ${trimmed}` : trimmed;
  }
  flushProse();

  const out: string[] = [];
  for (const line of blocks) {
    const merged: string[] = [];
    for (const part of line.split(/(?<=[.!?]["'”’)\]]*)\s+/)) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && endsWithSourceAbbreviation(prev)) {
        merged[merged.length - 1] = `${prev} ${part}`;
      } else {
        merged.push(part);
      }
    }
    for (const part of merged) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

// ─── Sentence segmentation (for report-sentence verification) ─────────────────────

/**
 * Split a synthesized report BODY (markdown prose, NOT the rendered report — which carries a
 * deterministic `## Sources` list whose `[S#]` lines would be mis-read as cited sentences) into
 * gradeable sentences.
 *
 *  - A heading line (`#`…`######`) is dropped ONLY when it carries no citation — a heading that
 *    cites a source is a CLAIM (the model can emit one as `### Foo [S1]`) and must be graded, so
 *    its `#` prefix is stripped and it flows through (else a hallucination hides in a heading).
 *  - A leading list marker / blockquote (`- `, `* `, `1. `, `> `) is stripped.
 *  - Within a line, split on `.?!` followed by whitespace and the start of a new sentence
 *    (uppercase, digit, or an opening citation bracket). A `.` BETWEEN two digits (a decimal)
 *    is never a boundary because it is not followed by whitespace, so "3.2" stays intact.
 *  - Fragments split at a known abbreviation / initial ("et al. Found", "Fig. 3", "vs. X") are
 *    re-merged (a false boundary), so the [S#] marker is not detached from its content.
 */
export function splitSentences(body: string): string[] {
  const out: string[] = [];
  for (const rawLine of body.split(/\n+/)) {
    let line = rawLine.trim();
    if (line.length === 0) continue;
    if (/^#{1,6}\s/.test(line)) {
      if (extractCitedSourceIds(line).length === 0) continue; // structural heading, no citation
      line = line.replace(/^#{1,6}\s+/, ""); // a CITED heading is a claim → strip marker, grade it
    }
    line = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s+)/, ""); // strip a leading list/quote marker
    // Greedy split, then re-merge any fragment whose predecessor ended at a false (abbreviation) boundary.
    const merged: string[] = [];
    for (const part of line.split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/)) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && endsWithAbbreviation(prev)) merged[merged.length - 1] = `${prev} ${part}`;
      else merged.push(part);
    }
    for (const part of merged) {
      const s = part.trim();
      if (s.length > 0) out.push(s);
    }
  }
  return out;
}

// ─── Report-sentence citation check (Phase-2: closes the synthesis-hallucination gap) ──
// `SentenceCitation` / `ReportCitationCheck` are declared in deep-research-types.ts (the shared
// contract), mirroring how `CitationCheck` / `ClaimCitation` live there.

/**
 * Verify the SYNTHESIZED report against its own citations: every sentence carrying an `[S#]`
 * marker must have its content actually appear — via the same hardened `findSpan` (numeric &
 * negation guards intact) — in the cited source's evidence. Evidence = the source's full page
 * markdown PLUS that source's distilled claim texts+quotes (the synthesizer writes FROM the
 * notes, so a faithful paraphrase of a given claim is legitimately grounded). A sentence whose
 * content is in NONE of its cited sources is `unsupported` — the deterministic signal for
 * "synthesis invented a sentence and cited a source that doesn't say it".
 *
 * This complements `checkCitations` (which verifies distilled-claim → source): a report can have
 * perfect distilled-claim precision yet still over-claim in prose; only this pass catches that.
 */
export function verifyReportSentences(opts: {
  reportBody: string;
  sources: Source[];
  notes?: { sourceId: string; claims: { text: string; quote: string }[] }[];
  /** Span match threshold. Lower than the quote threshold — report prose paraphrases. Default 0.45,
   *  calibrated against the 2026-06-20 live M5 dogfood: genuine over-claims clustered <=0.30, faithful
   *  paraphrases >=0.43, so 0.45 credits paraphrase yet flags over-claims. The numeric/negation/antonym
   *  guards reject fabrications independent of the ratio, so the floor stays safe. */
  threshold?: number;
  /** Min distinct content tokens for a sentence to be graded (avoids splitter-fragment noise).
   *  Default 2 — `findSpan` itself requires ≥2 distinct content tokens, so a 2-content-token cited
   *  sentence is verifiable and a terse fabrication ("Cancer cured [S1]") must not skip the gate. */
  minContentTokens?: number;
}): ReportCitationCheck {
  const threshold = opts.threshold ?? 0.45;
  const minContentTokens = opts.minContentTokens ?? 2;

  // Per canonical source id, the evidence search space: page markdown + that source's claims.
  const evidence = new Map<string, string>();
  for (const s of opts.sources) evidence.set(canonicalId(s.id) || s.id, s.markdown);
  for (const n of opts.notes ?? []) {
    const id = canonicalId(n.sourceId) || n.sourceId;
    const extra = n.claims.map((c) => `${c.text} ${c.quote}`).join("\n");
    evidence.set(id, `${evidence.get(id) ?? ""}\n${extra}`);
  }

  const supported: SentenceCitation[] = [];
  const unsupported: SentenceCitation[] = [];
  let uncitedSentenceCount = 0;

  for (const sentence of splitSentences(opts.reportBody)) {
    const citedSourceIds = extractCitedSourceIds(sentence);
    const text = sentence.replace(MARKER_STRIP_RE, " ").replace(/\s+/g, " ").trim();
    const contentTokenCount = distinctContentTokens(tokenize(text)).size;

    if (citedSourceIds.length === 0) {
      // Uncited: only count substantive sentences (a transition / heading-ish line is noise).
      if (contentTokenCount >= minContentTokens) uncitedSentenceCount++;
      continue;
    }

    // Cited but too little content to verify deterministically → don't grade it either way.
    if (contentTokenCount < minContentTokens) continue;

    let best: { id: string; span: SpanMatch } | null = null;
    for (const id of citedSourceIds) {
      const cid = canonicalId(id) || id;
      const hay = evidence.get(cid);
      if (hay === undefined) continue; // dangling citation: nothing collected for this id
      const span = findSpan(text, hay, threshold);
      if (span.matched) {
        best = { id: cid, span };
        break;
      }
      if (!best || span.ratio > best.span.ratio) best = { id: cid, span };
    }

    const rec: SentenceCitation = { sentence: text, citedSourceIds, matchRatio: best?.span.ratio ?? 0 };
    if (best && best.span.matched) {
      rec.supportedBy = best.id;
      rec.matchedSpan = best.span.span;
      supported.push(rec);
    } else {
      unsupported.push(rec);
    }
  }

  const total = supported.length + unsupported.length;
  const precision = total === 0 ? 1 : supported.length / total;
  return { supported, unsupported, uncitedSentenceCount, precision };
}

// ─── Auto-attribution (reverse citation) — for non-citing synths (e.g. Tongyi-DR) ──

export interface AutoAttributeOptions {
  /** Span match threshold for attributing a source to a sentence. Mirrors the report-sentence
   *  verifier default (0.45) so a sentence that auto-cites is one the verifier will then accept. */
  threshold?: number;
  /** Min distinct content tokens before a sentence is eligible for attribution. Default 2 —
   *  matches `verifyReportSentences` (and `findSpan` itself requires ≥2 distinct content tokens). */
  minContentTokens?: number;
}

/**
 * Deterministically attach `[S#]` markers to a NON-citing report body, by reverse-matching each
 * substantive uncited sentence against the read sources with the SAME hardened matcher the trust
 * anchor uses (`findSpan` + the numeric/negation/antonym guards). This makes a grounded-but-uncited
 * report (the Tongyi-DR failure mode: it answers from the read pages but omits inline citations)
 * verifiable by `verifyReportSentences` — WITHOUT a model call and WITHOUT ever fabricating a link:
 * a sentence whose content is in NO source stays uncited (and is correctly flagged unsupported).
 *
 * Faithfulness contract:
 *  - A sentence that ALREADY carries an `[S#]` marker is left exactly as-is (no double-cite, no
 *    override — the model's own attribution wins). This also makes the pass idempotent.
 *  - The guards in `findSpan` block the common fabrication classes: a wrong number, a flipped
 *    negation, or a clean directional inversion can never resolve regardless of surface overlap.
 *    NOTE: auto-attribution is exactly as strong as the existing trust anchor and no stronger — it
 *    inherits `findSpan`'s documented residual (a single proper-noun/entity swap, e.g. "Lyon" for
 *    "Paris", can still clear the bigram threshold). Because it attributes at the SAME threshold the
 *    verifier grades with, it never marks anything the verifier would then reject; the unsupported-
 *    sentence list and human review remain the backstop for the residual entity-swap class. We do
 *    NOT broaden `findSpan` here (it is shared by `checkCitations` and the ledger verifier).
 *  - Structural lines that a trailing marker would corrupt or that the verifier never grades —
 *    fenced code blocks, markdown table rows, horizontal rules, and uncited headings — are skipped.
 *  - Original line structure (headings, list/quote markers, blank lines, intra-line spacing between
 *    sentences) is preserved; only the marker is appended to the matching sentence.
 *
 * Returns the body with markers appended. No side effects; never throws on empty input.
 */
export function autoAttributeCitations(
  reportBody: string,
  sources: Source[],
  opts: AutoAttributeOptions = {}
): string {
  const threshold = opts.threshold ?? 0.45;
  const minContentTokens = opts.minContentTokens ?? 2;

  // Evidence search space per canonical source id (page markdown only — the agent reads full pages,
  // there is no distilled-notes stage here). Preserve source order for deterministic best-match ties.
  const evidence: { id: string; markdown: string }[] = sources.map((s) => ({
    id: canonicalId(s.id) || s.id,
    markdown: s.markdown,
  }));

  // Process line-by-line so headings / list markers / blank lines survive unchanged. Split each
  // prose line into sentence segments + their trailing whitespace separators, attribute, rejoin.
  // Track fenced code blocks so we never rewrite code (or anything inside a ``` fence).
  const outLines: string[] = [];
  let inFence = false;
  for (const rawLine of reportBody.split("\n")) {
    const trimmed = rawLine.trim();
    // Toggle on a ``` / ~~~ code fence; the fence line and its contents are emitted verbatim.
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      outLines.push(rawLine);
      continue;
    }
    if (inFence) {
      outLines.push(rawLine);
      continue;
    }
    if (trimmed.length === 0) {
      outLines.push(rawLine);
      continue;
    }
    // Skip structural lines the verifier does not grade and that a trailing marker would corrupt:
    //  - markdown table rows (`| … |`) and separator rows — a marker breaks the cell grid;
    //  - horizontal rules (`---` / `***` / `___`).
    if (/^\|/.test(trimmed) || /^([-*_])\1{2,}$/.test(trimmed.replace(/\s+/g, ""))) {
      outLines.push(rawLine);
      continue;
    }
    // A structural heading with NO citation is not graded by the verifier → leave it untouched.
    // (A cited heading, like other cited sentences, is preserved as-is by the per-sentence guard.)
    if (/^#{1,6}\s/.test(trimmed) && extractCitedSourceIds(trimmed).length === 0) {
      outLines.push(rawLine);
      continue;
    }

    // Preserve the leading indentation + any list/quote/heading prefix; only rewrite the prose body.
    const prefixMatch = rawLine.match(/^(\s*(?:#{1,6}\s+)?(?:[-*+]\s+|\d+[.)]\s+|>\s+)?)/);
    const prefix = prefixMatch ? prefixMatch[0]! : "";
    const rest = rawLine.slice(prefix.length);

    outLines.push(prefix + attributeWithinLine(rest, evidence, threshold, minContentTokens));
  }
  return outLines.join("\n");
}

/**
 * Attribute markers to the sentences within one prose line, preserving the inter-sentence
 * whitespace. We split capturing the boundary whitespace so it can be re-emitted verbatim, mirroring
 * `splitSentences`' boundary regex; abbreviation false-boundaries are re-merged the same way.
 */
function attributeWithinLine(
  line: string,
  evidence: { id: string; markdown: string }[],
  threshold: number,
  minContentTokens: number
): string {
  // Split into [segment, sep, segment, sep, …] by capturing the boundary whitespace.
  const parts = line.split(/((?<=[.!?])\s+(?=["'(\[]?[A-Z0-9]))/);
  // Re-merge a fragment whose predecessor ended at an abbreviation (false boundary), carrying its sep.
  const merged: { text: string; sep: string }[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i] ?? "";
    const sep = parts[i + 1] ?? "";
    const prev = merged[merged.length - 1];
    if (prev !== undefined && endsWithAbbreviation(prev.text)) {
      prev.text = `${prev.text}${prev.sep}${text}`;
      prev.sep = sep;
    } else {
      merged.push({ text, sep });
    }
  }

  let out = "";
  for (const { text, sep } of merged) {
    out += attributeSentence(text, evidence, threshold, minContentTokens) + sep;
  }
  return out;
}

/** Append a best-matching `[S#]` to ONE sentence segment if it is uncited, substantive, and grounded. */
function attributeSentence(
  segment: string,
  evidence: { id: string; markdown: string }[],
  threshold: number,
  minContentTokens: number
): string {
  if (segment.trim().length === 0) return segment;
  // Already cited (model's own attribution wins) → leave untouched. Keeps the pass idempotent.
  if (extractCitedSourceIds(segment).length > 0) return segment;

  const text = segment.replace(MARKER_STRIP_RE, " ").replace(/\s+/g, " ").trim();
  if (distinctContentTokens(tokenize(text)).size < minContentTokens) return segment;

  // Best matching source across ALL sources (first-match-wins on ties for determinism).
  let best: { id: string; ratio: number } | null = null;
  for (const e of evidence) {
    const span = findSpan(text, e.markdown, threshold);
    if (span.matched && (best === null || span.ratio > best.ratio)) {
      best = { id: e.id, ratio: span.ratio };
    }
  }
  if (!best) return segment; // no grounded source → stays uncited (verifier will flag it)

  // Append the marker, preserving the segment's trailing sentence punctuation/whitespace shape:
  // insert the marker BEFORE a trailing period/!/? if present (so "Foo. [S1]" not "Foo [S1].").
  return appendMarker(segment, best.id);
}

/**
 * Append `[Sx]` to a sentence segment BEFORE its terminal punctuation, matching the codebase
 * citation convention ("Foo bar [S1]."), e.g. "Paris is the capital of France." →
 * "Paris is the capital of France [S1].". Placing the marker before the period keeps `[S1]`
 * attached to its sentence under `splitSentences`' boundary regex (which would otherwise split a
 * post-period "[S1]" into its own segment), and makes the pass idempotent. A segment with no
 * terminal punctuation gets the marker at the end with a leading space.
 */
function appendMarker(segment: string, id: string): string {
  const m = segment.match(/^([\s\S]*?)([.!?]+)(\s*)$/);
  if (m) return `${m[1].trimEnd()} [${id}]${m[2]}${m[3]}`;
  return `${segment} [${id}]`;
}

// ─── Per-claim citation check ────────────────────────────────────────────────────

export interface CitationClaim {
  claimText: string;
  sourceId: string;
  quote?: string;
}

/**
 * For each claim: locate its `Source` by id. If missing → unresolved (dangling citation).
 * Else `findSpan(quote ?? claimText, source.markdown, threshold)`. Build a `CitationCheck`
 * with resolved/unresolved arrays + precision = resolved / (resolved + unresolved), or 1
 * when there are no claims.
 */
export function checkCitations(claims: CitationClaim[], sources: Source[], threshold: number): CitationCheck {
  // Canonicalize source ids on BOTH sides (#5): a claim citing "s1" must resolve against a
  // source whose id is "S1" / "s1". Fall back to the raw id for any non-`sN`-shaped id so a
  // bespoke id scheme still matches itself exactly.
  const byId = new Map<string, Source>();
  for (const s of sources) byId.set(canonicalId(s.id) || s.id, s);

  const resolved: ClaimCitation[] = [];
  const unresolved: ClaimCitation[] = [];

  for (const claim of claims) {
    const source = byId.get(canonicalId(claim.sourceId) || claim.sourceId);
    if (!source) {
      // Dangling citation: the cited source was never collected.
      unresolved.push({ claimText: claim.claimText, sourceId: claim.sourceId, matchRatio: 0 });
      continue;
    }
    const needle = claim.quote ?? claim.claimText;
    const span = findSpan(needle, source.markdown, threshold);
    const cite: ClaimCitation = {
      claimText: claim.claimText,
      sourceId: claim.sourceId,
      matchRatio: span.ratio,
    };
    if (span.matched) {
      cite.matchedSpan = span.span;
      resolved.push(cite);
    } else {
      unresolved.push(cite);
    }
  }

  const total = resolved.length + unresolved.length;
  const precision = total === 0 ? 1 : resolved.length / total;
  return { resolved, unresolved, precision };
}

// ─── Ledger verifier ─────────────────────────────────────────────────────────────

/**
 * A `Verifier` for the ledger. The graded `output` is the synthesized report markdown.
 * Grades on `checkCitations(claims, sources, threshold).precision` AND flags dangling `[Sx]`
 * markers in the report that reference a source id not in `sources`.
 *
 *  - pass    if precision >= minPrecision AND no dangling markers,
 *  - partial if precision in [0.5, minPrecision) (and no dangling markers),
 *  - fail    otherwise (precision < 0.5, OR any dangling marker present).
 *
 * `score` = precision (the report-level citation precision), regardless of dangling markers,
 * so the ledger keeps a continuous signal even when a dangling marker forces a non-pass.
 */
export function citationsResolved(opts: {
  sources: Source[];
  claims: CitationClaim[];
  threshold?: number; // default 0.8 (span match)
  minPrecision?: number; // default 0.9 (report-level)
}): Verifier {
  const threshold = opts.threshold ?? 0.8;
  const minPrecision = opts.minPrecision ?? 0.9;

  return (output: string): VerifyResult => {
    const check = checkCitations(opts.claims, opts.sources, threshold);
    const precision = check.precision;

    // Flag any citation marker in the report that points at an uncollected source id.
    // Canonicalize the known ids the SAME way `extractCitedSourceIds` canonicalizes markers (#5),
    // so a source whose id is "s1" is not mis-flagged as dangling for an "[S1]" marker.
    const knownIds = new Set(opts.sources.map((s) => canonicalId(s.id) || s.id));
    const cited = extractCitedSourceIds(output);
    const dangling = cited.filter((id) => !knownIds.has(id));

    const summary = `precision ${precision.toFixed(2)} (${check.resolved.length}/${
      check.resolved.length + check.unresolved.length
    } claims resolved)`;

    if (dangling.length > 0) {
      const note = `${summary}; dangling markers: ${dangling.join(", ")}`;
      // Dangling markers force a non-pass; severity tracks precision.
      const outcome = precision < 0.5 ? "fail" : "partial";
      return { outcome, score: precision, notes: note };
    }

    // No-inline-marker guard (#6): a report that makes claims but carries ZERO inline [S#]
    // markers has cited nothing — it must not score as a clean pass however well the claims
    // string-match. (A report with no claims at all is vacuously fine — nothing to cite.)
    if (opts.claims.length > 0 && cited.length === 0) {
      const note = `${summary}; no inline citation markers in report`;
      const outcome = precision < 0.5 ? "fail" : "partial";
      return { outcome, score: precision, notes: note };
    }

    if (precision >= minPrecision) return { outcome: "pass", score: precision, notes: summary };
    if (precision >= 0.5) return { outcome: "partial", score: precision, notes: summary };
    return { outcome: "fail", score: precision, notes: summary };
  };
}
