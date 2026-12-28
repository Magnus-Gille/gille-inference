#!/usr/bin/env tsx
/**
 * Run and score the Swedish decision-model test set (INFER-732).
 *
 *   npx tsx scripts/decision-sv-eval.ts run --url <gateway>/v1/systemone --model <id> --out <file.jsonl> [--single]
 *   npx tsx scripts/decision-sv-eval.ts score --out <file.jsonl> [--json]
 *
 * `run` sends one request at a time and continues where the file ends. The key comes from
 * DECISION_EVAL_KEY, never from an argument. `--single` asks one question per call, to see
 * whether questions in the same call influence each other. `score` works offline.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { answerProbabilities, decisionSetSha256, parseDecisionSet, scoreDecisions, type DecisionReport, type DecisionResult } from "../src/analysis/decision-sv.js";

const SET = new URL("../benchmarks/decision-sv/v1.json", import.meta.url);
const TIMEOUT_MS = 600_000;

function readResults(path: string): DecisionResult[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as DecisionResult);
}

const percent = (value: number): string => `${(value * 100).toFixed(1)} %`;

function format(report: DecisionReport): string {
  const line = (name: string, score: { correct: number; questions: number; accuracy: number }): string =>
    `  ${name.padEnd(14)} ${score.correct}/${score.questions}  ${percent(score.accuracy)}`;
  return [
    `${report.model} (${report.mode}): ${report.answered} of ${report.total} questions answered${report.answered < report.total ? " (INCOMPLETE)" : ""}`,
    line("all", report.overall),
    ...Object.entries(report.byType).map(([name, score]) => line(name, score)),
    ...Object.entries(report.byDomain).map(([name, score]) => line(name, score)),
    `  score within one level: ${report.scoreWithinOne === null ? "n/a" : percent(report.scoreWithinOne)}`,
    `  calibration error: ${report.calibrationError.toFixed(3)}`,
    ...report.automation.map((a) => `  at most ${percent(a.maxErrorRate)} errors: ${percent(a.share)} automatic, threshold ${a.threshold?.toFixed(3) ?? "none"}`),
    `  median call: ${report.medianCallMs} ms`,
    ...report.wrong.map((w) => `  wrong ${w.caseId}.${w.question} [${w.tag}]: ${w.got} (${w.confidence.toFixed(2)}), key ${w.expected}`),
  ].join("\n");
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    url: { type: "string" }, model: { type: "string" }, out: { type: "string" },
    single: { type: "boolean", default: false }, json: { type: "boolean", default: false },
  } });
  const out = values.out;
  if (out === undefined || (positionals[0] !== "run" && positionals[0] !== "score")) throw new Error("usage: run|score --out <file.jsonl>; see the file header");
  const raw = readFileSync(SET, "utf8");
  const set = parseDecisionSet(raw), setSha256 = decisionSetSha256(raw);
  if (positionals[0] === "score") {
    const report = scoreDecisions(set, setSha256, readResults(out));
    console.log(values.json ? JSON.stringify(report, null, 2) : format(report));
    return;
  }
  const { url, model } = values;
  if (url === undefined || model === undefined) throw new Error("run needs --url and --model");
  const mode = values.single ? "single" : "joint";
  const existing = readResults(out);
  // Refuse to continue a file from another model, mode or test set.
  if (existing.length > 0) {
    scoreDecisions(set, setSha256, existing);
    if (existing[0]?.model !== model || existing[0].mode !== mode) throw new Error(`${out} holds another model or mode`);
  }
  const done = new Set(existing.map((row) => `${row.caseId}.${row.question}`));
  const key = process.env["DECISION_EVAL_KEY"];
  for (const domain of set.domains) {
    for (const item of domain.cases) {
      const open = Object.entries(domain.questions).filter(([name]) => !done.has(`${item.id}.${name}`));
      for (const questions of mode === "single" ? open.map((entry) => [entry]) : open.length > 0 ? [Object.entries(domain.questions)] : []) {
        const started = performance.now();
        const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model, state: item.state, questions: Object.fromEntries(questions) }) });
        // Stop instead of retrying: a busy gateway has other users. The next run continues here.
        if (!response.ok) throw new Error(`${item.id}: status ${response.status}; run again to continue`);
        const payload = await response.json() as { answers?: Record<string, unknown> };
        const callMs = Math.round(performance.now() - started);
        const rows = questions.filter(([name]) => !done.has(`${item.id}.${name}`)).map(([name, question]): DecisionResult => ({ setSha256, model, mode, caseId: item.id, question: name,
          probabilities: answerProbabilities(question, payload.answers?.[name]), callMs }));
        appendFileSync(out, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
      }
      console.error(item.id);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "failed");
  process.exitCode = 1;
});
