import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { answerProbabilities, automationShare, decisionSetSha256, optionKeys, parseDecisionSet, scoreDecisions, type DecisionResult } from "../src/analysis/decision-sv.js";
import { parseSystemOneBody } from "../src/homeserver/systemone-request.js";

const raw = readFileSync(new URL("../benchmarks/decision-sv/v1.json", import.meta.url), "utf8");
const set = parseDecisionSet(raw);

function results(wrongCase?: string): DecisionResult[] {
  return set.domains.flatMap((domain) => domain.cases.flatMap((item) => Object.entries(domain.questions).map(([question, definition]) => {
    const keys = optionKeys(definition), right = String(item.expected[question]);
    const pick = item.id === wrongCase ? keys.find((key) => key !== right) : right;
    return { setSha256: "s", model: "m", runtime: "r", mode: "joint" as const, caseId: item.id, question, callMs: 10,
      probabilities: Object.fromEntries(keys.map((key) => [key, key === pick ? 1 : 0])) };
  })));
}

describe("Swedish decision test set (INFER-732)", () => {
  it("holds about 200 questions that the gateway accepts", () => {
    let count = 0;
    for (const domain of set.domains) for (const item of domain.cases) {
      count += Object.keys(domain.questions).length;
      expect(() => parseSystemOneBody(JSON.stringify({ model: "clef-flash", state: item.state, questions: domain.questions }))).not.toThrow();
    }
    expect(count).toBe(210);
  });

  it("refuses a key that is not one of the options", () => {
    expect(() => parseDecisionSet(raw.replace('"arendetyp": "leverans"', '"arendetyp": "frakt"'))).toThrow(/not one of the options/);
  });

  it("scores right and wrong answers and lists the wrong ones", () => {
    expect(scoreDecisions(set, "s", results())).toMatchObject({ answered: 210, total: 210, overall: { accuracy: 1 }, calibrationError: 0, wrong: [] });
    const report = scoreDecisions(set, "s", results("regler-01"));
    expect(report.overall.correct).toBe(207);
    expect(report.wrong.map((row) => row.caseId)).toEqual(["regler-01", "regler-01", "regler-01"]);
    expect(report.calibrationError).toBeCloseTo(3 / 210);
  });

  it("reports missing answers and refuses mixed, duplicate or outdated results", () => {
    const all = results();
    expect(scoreDecisions(set, "s", all.slice(1))).toMatchObject({ answered: 209, total: 210 });
    expect(() => scoreDecisions(set, "other", all)).toThrow(/another version/);
    expect(() => scoreDecisions(set, "s", [...all, all[0] as DecisionResult])).toThrow(/duplicate/);
    expect(() => scoreDecisions(set, "s", all.map((row, index) => index === 3 ? { ...row, model: "n" } : row))).toThrow(/mix/);
  });

  it("refuses saved results without a full probability distribution", () => {
    for (const probabilities of [{}, { false: 1 }, { false: 0.2, true: 0.2 }, { false: 0.5, true: Number.NaN }, { nej: 1, ja: 0 }] as Record<string, number>[]) {
      const [first, ...rest] = results();
      expect(() => scoreDecisions(set, "s", [{ ...first as DecisionResult, probabilities }, ...rest])).toThrow(/does not fit/);
    }
    expect(() => scoreDecisions(set, "s", results().map((row, index) => index === 3 ? { ...row, runtime: "other" } : row))).toThrow(/mix/);
  });

  it("takes the median over calls and not over answers", () => {
    const cases = set.domains.flatMap((domain) => domain.cases.map((item) => item.id));
    const timed = results().map((row) => ({ ...row, callMs: cases.indexOf(row.caseId) < 35 ? 10 : 100 }));
    expect(scoreDecisions(set, "s", timed).medianCallMs).toBe(55);
    // The third case was interrupted and finished in a second call: four calls, nine answers.
    const split = results().slice(0, 9).map((row, index) => ({ ...row, callMs: index < 6 ? [10, 10, 10, 20, 20, 20][index] as number : [70, 80, 80][index - 6] as number }));
    expect(scoreDecisions(set, "s", split).medianCallMs).toBe(45);
  });

  it("finds the automatic share without splitting equal confidence", () => {
    const rows = [[0.9, true], [0.8, true], [0.7, false], [0.7, true], [0.6, false]].map(([confidence, correct]) => ({ confidence: confidence as number, correct: correct as boolean }));
    expect(automationShare(rows, 0)).toEqual({ maxErrorRate: 0, share: 0.4, threshold: 0.8 });
    expect(automationShare(rows, 0.25)).toEqual({ maxErrorRate: 0.25, share: 0.8, threshold: 0.7 });
    expect(automationShare(rows.slice(4), 0)).toEqual({ maxErrorRate: 0, share: 0, threshold: null });
  });

  it("prints a threshold that still gives the promised share", () => {
    const out = join(mkdtempSync(join(tmpdir(), "decision-sv-")), "r.jsonl");
    writeFileSync(out, results().map((row) => {
      const others = (1 - 0.9049) / (Object.keys(row.probabilities).length - 1);
      return `${JSON.stringify({ ...row, setSha256: decisionSetSha256(raw), probabilities: Object.fromEntries(
        Object.entries(row.probabilities).map(([key, value]) => [key, value === 1 ? 0.9049 : others])) })}\n`;
    }).join(""));
    const text = execFileSync(process.execPath, ["--import", "tsx", "scripts/decision-sv-eval.ts", "score", "--out", out], { encoding: "utf8" });
    expect(text).toContain("100.0 % automatic, threshold 0.9049\n");
  });

  it("rejects an answer that does not fit the question", () => {
    const question = { type: "choice" as const, instructions: "x", criteria: { a: "A", b: "B" } };
    expect(answerProbabilities(question, { type: "choice", probabilities: { b: 0.7, a: 0.3 } })).toEqual({ a: 0.3, b: 0.7 });
    expect(() => answerProbabilities(question, { type: "choice", probabilities: { a: 1 } })).toThrow();
    expect(() => answerProbabilities(question, { type: "score", probabilities: { a: 0.5, b: 0.5 } })).toThrow();
    expect(answerProbabilities({ type: "noul", instructions: "x" }, { type: "noul", noul: 0.25 })).toEqual({ false: 0.75, true: 0.25 });
  });

  it("stops on a busy gateway and continues in the same file", async () => {
    let calls = 0;
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; }).on("end", () => {
        calls += 1;
        if (calls === 3) { response.writeHead(503).end(); return; }
        const { questions } = JSON.parse(body) as { questions: Record<string, { type: string; criteria?: object }> };
        response.end(JSON.stringify({ answers: Object.fromEntries(Object.entries(questions).map(([name, q]) => {
          const keys = Object.keys(q.criteria ?? {});
          return [name, q.type === "noul" ? { type: "noul", noul: 0.5 }
            : { type: q.type, probabilities: Object.fromEntries(keys.map((key) => [key, 1 / keys.length])) }];
        })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const out = join(mkdtempSync(join(tmpdir(), "decision-sv-")), "r.jsonl");
    const args = ["--import", "tsx", "scripts/decision-sv-eval.ts"];
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/systemone`;
    let stderr = "";
    const run = (runtime = "r", url = local, file = out): Promise<number | null> => new Promise((resolve) => {
      stderr = "";
      spawn(process.execPath, [...args, "run", "--url", url, "--model", "m", "--runtime", runtime, "--out", file],
        { env: { ...process.env, DECISION_EVAL_API_KEY: "x", LMSTUDIO_BASE_URL: "http://127.0.0.1:9/v1" } })
        .on("close", resolve).stderr.on("data", (chunk) => { stderr += chunk; });
    });
    try {
      expect(await run()).toBe(1);
      expect(readFileSync(out, "utf8").trim().split("\n")).toHaveLength(6);
      appendFileSync(out, '{"setSha256":"interr');
      expect(await run("other")).toBe(1);
      expect(await run()).toBe(0);
      expect(calls).toBe(71);
      const report = JSON.parse(execFileSync(process.execPath, [...args, "score", "--json", "--out", out], { encoding: "utf8" })) as { answered: number };
      expect(report.answered).toBe(210);
      writeFileSync(out, readFileSync(out, "utf8").replaceAll('"model":"m"', '"model":"other"'));
      expect(await run()).toBe(1);
      expect(stderr).toMatch(/another model/);
      for (const [url, message] of [
        ["http://example.com/v1/systemone", /must be https/],
        ["http://u:p@127.0.0.1/v1/systemone", /credentials/],
        ["http://127.0.0.1:8091/v1/systemone", /direct backend/],
        ["http://127.0.0.1:9/v1/systemone", /direct backend/],
      ] as const) {
        expect(await run("r", url, `${out}.new`)).toBe(1);
        expect(stderr).toMatch(message);
      }
      writeFileSync(`${out}.new`, '{"something":"else"}');
      expect(await run("r", local, `${out}.new`)).toBe(1);
      expect(readFileSync(`${out}.new`, "utf8")).toBe('{"something":"else"}');
      expect(calls).toBe(71);
    } finally {
      server.close();
    }
  }, 60_000);
});
