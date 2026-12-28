/** Scoring for the Swedish decision-model test set (INFER-732). Pure functions, no I/O. */
import { createHash } from "node:crypto";

export type DecisionQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export interface DecisionCase {
  id: string;
  tag: string;
  state: string;
  expected: Record<string, boolean | string | number>;
}

export interface DecisionSet {
  name: string;
  domains: { id: string; questions: Record<string, DecisionQuestion>; cases: DecisionCase[] }[];
}

/** One answered question. It holds ids and probabilities only, never the text. */
export interface DecisionResult {
  setSha256: string;
  model: string;
  /** Which server answered, for example "pytorch" or "llama.cpp"; two can share one model ID. */
  runtime: string;
  mode: "joint" | "single";
  caseId: string;
  question: string;
  probabilities: Record<string, number>;
  /** Wall time of the call that gave this answer; a joint call is shared by all its questions. */
  callMs: number;
}

export interface GroupScore {
  questions: number;
  correct: number;
  accuracy: number;
}

export interface DecisionReport {
  model: string;
  runtime: string;
  mode: string;
  answered: number;
  total: number;
  overall: GroupScore;
  byType: Record<string, GroupScore>;
  byDomain: Record<string, GroupScore>;
  /** Score questions whose most likely level is at most one step from the key. */
  scoreWithinOne: number | null;
  /** Mean of (confidence - correct) over ten confidence bins, weighted by size. 0 is perfect. */
  calibrationError: number;
  /** Largest share that can be answered automatically with at most this error rate, on this set. */
  automation: { maxErrorRate: number; share: number; threshold: number | null }[];
  medianCallMs: number;
  wrong: { caseId: string; question: string; tag: string; expected: string; got: string; confidence: number }[];
}

export function decisionSetSha256(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function parseDecisionSet(raw: string): DecisionSet {
  const set = JSON.parse(raw) as DecisionSet;
  const ids = new Set<string>();
  for (const domain of set.domains) {
    for (const item of domain.cases) {
      if (ids.has(item.id)) throw new Error(`duplicate case ${item.id}`);
      ids.add(item.id);
      if (Object.keys(item.expected).sort().join() !== Object.keys(domain.questions).sort().join()) {
        throw new Error(`${item.id}: the key must answer every question once`);
      }
      for (const [name, question] of Object.entries(domain.questions)) {
        const value = item.expected[name];
        const type = question.type === "noul" ? "boolean" : question.type === "choice" ? "string" : "number";
        if (typeof value !== type || !optionKeys(question).includes(String(value))) {
          throw new Error(`${item.id}.${name}: the key is not one of the options`);
        }
      }
    }
  }
  return set;
}

export function optionKeys(question: DecisionQuestion): string[] {
  if (question.type === "noul") return ["false", "true"];
  return question.type === "choice" ? Object.keys(question.criteria) : question.criteria.map((_, index) => String(index));
}

/** Read the probabilities of one `/v1/systemone` answer, or throw when it does not fit the question. */
export function answerProbabilities(question: DecisionQuestion, answer: unknown): Record<string, number> {
  const value = (answer ?? {}) as { type?: unknown; noul?: unknown; probabilities?: unknown };
  const probabilities = (question.type === "noul" && typeof value.noul === "number"
    ? { false: 1 - value.noul, true: value.noul }
    : value.probabilities ?? {}) as Record<string, unknown>;
  if (value.type !== question.type) throw new Error("answer does not fit the question");
  return checkedProbabilities(question, probabilities);
}

/** Exactly one probability per option, summing to one within the gateway's own tolerance. */
function checkedProbabilities(question: DecisionQuestion, probabilities: Record<string, unknown>): Record<string, number> {
  const keys = optionKeys(question);
  if (typeof probabilities !== "object" || probabilities === null || Object.keys(probabilities).length !== keys.length) {
    throw new Error("answer does not fit the question");
  }
  const checked = Object.fromEntries(keys.map((key) => {
    const probability = probabilities[key];
    if (typeof probability !== "number" || !(probability >= 0 && probability <= 1)) throw new Error("answer does not fit the question");
    return [key, probability];
  }));
  if (Math.abs(Object.values(checked).reduce((sum, value) => sum + value, 0) - 1) > 0.02) throw new Error("answer does not fit the question");
  return checked;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] ?? 0 : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function group(rows: { correct: boolean }[]): GroupScore {
  const correct = rows.filter((row) => row.correct).length;
  return { questions: rows.length, correct, accuracy: rows.length === 0 ? 0 : correct / rows.length };
}

/** Lower the threshold one confidence value at a time and keep the lowest that meets the error rate. */
export function automationShare(rows: { confidence: number; correct: boolean }[], maxErrorRate: number) {
  const sorted = [...rows].sort((a, b) => b.confidence - a.confidence);
  let errors = 0, share = 0;
  let threshold: number | null = null;
  sorted.forEach((row, index) => {
    if (!row.correct) errors += 1;
    const lastOfTie = sorted[index + 1]?.confidence !== row.confidence;
    if (lastOfTie && errors / (index + 1) <= maxErrorRate) {
      share = (index + 1) / sorted.length;
      threshold = row.confidence;
    }
  });
  return { maxErrorRate, share, threshold };
}

export function scoreDecisions(set: DecisionSet, setSha256: string, results: DecisionResult[]): DecisionReport {
  const first = results[0];
  if (first === undefined) throw new Error("no results");
  const answers = new Map<string, DecisionResult>();
  for (const result of results) {
    if (result.setSha256 !== setSha256) throw new Error("the results come from another version of the test set");
    if (result.model !== first.model || result.runtime !== first.runtime || result.mode !== first.mode) {
      throw new Error("the results mix models, runtimes or modes");
    };
    const id = `${result.caseId}.${result.question}`;
    if (answers.has(id)) throw new Error(`duplicate result ${id}`);
    answers.set(id, result);
  }
  let total = 0;
  const rows = set.domains.flatMap((domain) => domain.cases.flatMap((item) =>
    Object.entries(domain.questions).flatMap(([name, question]) => {
      total += 1;
      const result = answers.get(`${item.id}.${name}`);
      if (result === undefined) return [];
      answers.delete(`${item.id}.${name}`);
      const [got, confidence] = Object.entries(checkedProbabilities(question, result.probabilities))
        .reduce((best, next) => (next[1] > best[1] ? next : best));
      const expected = String(item.expected[name]);
      return [{ caseId: item.id, question: name, tag: item.tag, domain: domain.id, type: question.type,
        expected, got, confidence, correct: got === expected, callMs: result.callMs }];
    })));
  if (answers.size > 0) throw new Error("results for unknown questions");
  const by = (key: "type" | "domain"): Record<string, GroupScore> =>
    Object.fromEntries([...new Set(rows.map((row) => row[key]))].map((value) => [value, group(rows.filter((row) => row[key] === value))]));
  const scores = rows.filter((row) => row.type === "score");
  const bins = Array.from({ length: 10 }, (_, bin) => rows.filter((row) => Math.min(9, Math.floor(row.confidence * 10)) === bin));
  // A joint call answers several questions but counts once.
  const calls = new Map(rows.map((row) => [`${row.caseId}.${first.mode === "joint" ? row.callMs : row.question}`, row.callMs]));
  return {
    model: first.model, runtime: first.runtime, mode: first.mode, answered: rows.length, total,
    overall: group(rows), byType: by("type"), byDomain: by("domain"),
    scoreWithinOne: scores.length === 0 ? null
      : scores.filter((row) => Math.abs(Number(row.got) - Number(row.expected)) <= 1).length / scores.length,
    calibrationError: bins.reduce((sum, bin) => bin.length === 0 ? sum
      : sum + Math.abs(bin.reduce((s, row) => s + row.confidence, 0) - group(bin).correct), 0) / rows.length,
    automation: [0.01, 0.02, 0.05].map((rate) => automationShare(rows, rate)),
    medianCallMs: median([...calls.values()]),
    wrong: rows.filter((row) => !row.correct).sort((a, b) => b.confidence - a.confidence)
      .map(({ caseId, question, tag, expected, got, confidence }) => ({ caseId, question, tag, expected, got, confidence })),
  };
}
