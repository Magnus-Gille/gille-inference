#!/usr/bin/env tsx
/**
 * Run and score the Swedish decision-model test set (INFER-732).
 *
 *   npx tsx scripts/decision-sv-eval.ts run --url <gateway>/v1/systemone --model <id> --runtime <label> --out <file.jsonl> [--single]
 *   npx tsx scripts/decision-sv-eval.ts score --out <file.jsonl> [--json]
 *
 * `run` sends one request at a time and continues where the file ends. The key comes from
 * DECISION_EVAL_API_KEY or the file in DECISION_EVAL_API_KEY_FILE, never from an argument, and goes only
 * to the gateway: https, loopback or a Tailscale IPv4 address, and never the backend itself.
 * `--runtime` names the server behind the ID (for example pytorch or llama.cpp), so that two
 * servers with the same model ID never end up in one file. `--single` asks one question per call, to see
 * whether questions in the same call influence each other. `score` works offline.
 */
import { appendFileSync, existsSync, readFileSync, statSync, truncateSync } from "node:fs";
import { parseArgs } from "node:util";
import { answerProbabilities, decisionSetSha256, parseDecisionSet, scoreDecisions, type DecisionReport, type DecisionResult } from "../src/analysis/decision-sv.js";
import { isPrivateGatewayHost, resolveGatewayJobTarget } from "../src/homeserver/gateway-job-client.js";

const SET = new URL("../benchmarks/decision-sv/v1.json", import.meta.url);
const TIMEOUT_MS = 600_000;

function readResults(path: string): DecisionResult[] {
  if (!existsSync(path)) return [];
  return completeLines(path).split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as DecisionResult);
}

/** Every record ends with a newline, so text after the last one is an interrupted write: ask again. */
function completeLines(path: string): string {
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

/** The shared job rules (no direct backend, no credentials in the URL), and no key over plain public http. */
function target(url: string): { baseUrl: string; apiKey: string } {
  const resolved = resolveGatewayJobTarget({ envPrefix: "DECISION_EVAL", job: "the decision test set",
    args: process.argv.slice(2), gatewayUrlFlag: url, env: process.env });
  const { protocol, hostname } = new URL(resolved.baseUrl);
  if (protocol !== "https:" && !isPrivateGatewayHost(hostname)) {
    throw new Error("--url must be https, or http to loopback or a Tailscale IPv4 address");
  }
  return resolved;
}

const percent = (value: number): string => `${(value * 100).toFixed(1)} %`;

function format(report: DecisionReport): string {
  const line = (name: string, score: { correct: number; questions: number; accuracy: number }): string =>
    `  ${name.padEnd(14)} ${score.correct}/${score.questions}  ${percent(score.accuracy)}`;
  return [
    `${report.model} on ${report.runtime} (${report.mode}): ${report.answered} of ${report.total} questions answered${report.answered < report.total ? " (INCOMPLETE)" : ""}`,
    line("all", report.overall),
    ...Object.entries(report.byType).map(([name, score]) => line(name, score)),
    ...Object.entries(report.byDomain).map(([name, score]) => line(name, score)),
    `  score within one level: ${report.scoreWithinOne === null ? "n/a" : percent(report.scoreWithinOne)}`,
    `  calibration error: ${report.calibrationError.toFixed(3)}`,
    ...report.automation.map((a) => `  at most ${percent(a.maxErrorRate)} errors: ${percent(a.share)} automatic, threshold ${a.threshold ?? "none"}`),
    `  median call: ${report.medianCallMs} ms`,
    ...report.wrong.map((w) => `  wrong ${w.caseId}.${w.question} [${w.tag}]: ${w.got} (${w.confidence.toFixed(2)}), key ${w.expected}`),
  ].join("\n");
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    url: { type: "string" }, model: { type: "string" }, runtime: { type: "string" }, out: { type: "string" },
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
  const { model, runtime } = values;
  if (values.url === undefined || !model || !runtime) throw new Error("run needs --url, --model and --runtime");
  const { baseUrl, apiKey } = target(values.url);
  const mode = values.single ? "single" : "joint";
  const existing = readResults(out);
  // Refuse to continue a file from another model, runtime, mode or test set.
  if (existing.length > 0) {
    scoreDecisions(set, setSha256, existing);
    if (existing[0]?.model !== model || existing[0].runtime !== runtime || existing[0].mode !== mode) {
      throw new Error(`${out} holds another model, runtime or mode`);
    }
  }
  if (existsSync(out)) {
    const kept = Buffer.byteLength(completeLines(out));
    // Cut an interrupted record, but never empty a file that may be something else.
    if (kept === 0 && statSync(out).size > 0) throw new Error(`${out} holds no complete result; remove it or choose another file`);
    truncateSync(out, kept);
  }
  const done = new Set(existing.map((row) => `${row.caseId}.${row.question}`));
  for (const domain of set.domains) {
    for (const item of domain.cases) {
      const open = Object.entries(domain.questions).filter(([name]) => !done.has(`${item.id}.${name}`));
      for (const questions of mode === "single" ? open.map((entry) => [entry]) : open.length > 0 ? [Object.entries(domain.questions)] : []) {
        const started = performance.now();
        const response = await fetch(baseUrl, { method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, state: item.state, questions: Object.fromEntries(questions) }) });
        // Stop instead of retrying: a busy gateway has other users. The next run continues here.
        if (!response.ok) throw new Error(`${item.id}: status ${response.status}; run again to continue`);
        const payload = await response.json() as { answers?: Record<string, unknown> };
        const callMs = Math.round(performance.now() - started);
        const rows = questions.filter(([name]) => !done.has(`${item.id}.${name}`)).map(([name, question]): DecisionResult => ({ setSha256, model, runtime, mode, caseId: item.id, question: name,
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
