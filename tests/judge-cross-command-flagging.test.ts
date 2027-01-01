/**
 * ACCEPTANCE test for INFER-797 — when one judge's scores are already stored in
 * `judge_records`, the other judge's new row must be flagged with the same
 * `shouldFlagForReview` rule used when both judges score a run in one command,
 * and the completed pair must count once in the summary ("Flagged for review"
 * and "Agreement rate").
 *
 * Written BEFORE the implementation (red→green): pre-fix, `main` in
 * src/judge/index.ts compared the two judges only when both scored the run in
 * the same command, so a row completed against an earlier stored score was
 * never flagged and the pair never appeared in the summary.
 *
 * No network is involved: both judge modules are mocked in-process and the CLI
 * entry point is imported with a controlled `process.argv`, `EVAL_DB_PATH`, and
 * captured console output. The temporary database lives outside the repository
 * data tree, as required for test runtimes.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initDb, closeDb } from "../src/db.js";
import type { JudgeScores, ScoreLevel } from "../src/types.js";

const OPUS_MODEL = "anthropic/claude-opus-4-5";
const O4MINI_MODEL = "openai/o4-mini";
const TASK_ID = "simple-001"; // present in the task registry, so judgments do not fail early

let dir: string;
let dbPath: string;
let savedEvalDbPath: string | undefined;

function scores(
  correctness: ScoreLevel,
  completeness: ScoreLevel,
  quality: ScoreLevel
): JudgeScores {
  return { correctness, completeness, quality };
}

type JudgeOutcome =
  | { ok: true; scores: JudgeScores; rationale: string }
  | { ok: false; error: string };

/**
 * Mutable per-test judge behaviour. The mocked modules read this at call time,
 * so each test can swap outcomes (or a function of the run response) without
 * re-registering mocks.
 */
const behavior: {
  opus: JudgeOutcome | ((response: string) => JudgeOutcome);
  o4mini: JudgeOutcome | ((response: string) => JudgeOutcome);
} = {
  opus: { ok: true, scores: scores("good", "good", "good"), rationale: "mock opus" },
  o4mini: { ok: true, scores: scores("good", "good", "good"), rationale: "mock o4mini" },
};

function resolveOutcome(
  outcome: JudgeOutcome | ((response: string) => JudgeOutcome),
  response: string
): JudgeOutcome {
  return typeof outcome === "function" ? outcome(response) : outcome;
}

/** Output that proves main() reached a terminal state (summary or early exit). */
const TERMINAL_OUTPUT = /Summary:|No completed runs found|already judged|Dry run/;

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for the judge CLI to finish");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Run the judge CLI in-process with mocked judge modules. Returns everything
 * the process logged via console.log/console.error.
 */
async function runJudgeCli(args: string[]): Promise<string[]> {
  const logs: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  });
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(`STDERR ${args.map((a) => String(a)).join(" ")}`);
  });
  const savedArgv = process.argv;
  const savedExitCode = process.exitCode;
  process.argv = [savedArgv[0], savedArgv[1], ...args];
  try {
    vi.resetModules();
    vi.doMock("../src/judge/opus-judge.js", () => ({
      judgeWithOpus: async (_task: unknown, response: string) =>
        resolveOutcome(behavior.opus, response),
    }));
    vi.doMock("../src/judge/o4mini-judge.js", () => ({
      judgeWithO4Mini: async (_task: unknown, response: string) =>
        resolveOutcome(behavior.o4mini, response),
    }));
    await import("../src/judge/index.js");
    await waitFor(() => logs.some((line) => TERMINAL_OUTPUT.test(line)));
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.argv = savedArgv;
    process.exitCode = savedExitCode;
  }
  return logs;
}

/**
 * Insert one completed run row; the judge only considers status = 'completed'.
 * The `modelId` default is derived from the run id so several runs can share one
 * batch (runs is UNIQUE(batch_id, task_id, model_id)).
 */
function seedRun(
  batchId: string,
  runId: string,
  response = "test response",
  modelId = `test/model-${runId}`
): void {
  initDb(dbPath)
    .prepare(
      `INSERT INTO runs (id, batch_id, task_id, model_id, status, prompt, response, created_at)
       VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)`
    )
    .run(runId, batchId, TASK_ID, modelId, "test prompt", response, new Date().toISOString());
}

/** Insert a stored judge record, simulating an earlier judging command. */
function seedJudgeRecord(
  runId: string,
  judgeModel: string,
  opts: { scores?: JudgeScores; rawScores?: string; flagged?: boolean } = {}
): void {
  const raw = opts.rawScores ?? JSON.stringify(opts.scores ?? scores("good", "good", "good"));
  initDb(dbPath)
    .prepare(
      `INSERT INTO judge_records (id, run_id, judge_model, scores, rationale, flagged_for_review, created_at)
       VALUES (?, ?, ?, ?, 'seeded', ?, ?)`
    )
    .run(
      `jr-${runId}-${judgeModel.replace(/[^a-z0-9]+/gi, "-")}`,
      runId,
      judgeModel,
      raw,
      opts.flagged ? 1 : 0,
      new Date().toISOString()
    );
}

interface JudgeRow {
  judge_model: string;
  scores: string;
  flagged_for_review: number;
}

function judgeRows(runId: string): JudgeRow[] {
  return initDb(dbPath)
    .prepare(
      `SELECT judge_model, scores, flagged_for_review FROM judge_records WHERE run_id = ? ORDER BY rowid`
    )
    .all(runId) as JudgeRow[];
}

function rowFor(rows: JudgeRow[], judgeModel: string): JudgeRow | undefined {
  return rows.find((r) => r.judge_model === judgeModel);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "judge-cross-cmd-"));
  dbPath = join(dir, "eval.db");
  savedEvalDbPath = process.env["EVAL_DB_PATH"];
  process.env["EVAL_DB_PATH"] = dbPath;
});

afterAll(() => {
  closeDb();
  if (savedEvalDbPath === undefined) delete process.env["EVAL_DB_PATH"];
  else process.env["EVAL_DB_PATH"] = savedEvalDbPath;
  rmSync(dir, { recursive: true, force: true });
});

describe("run:judge flags pairs completed against already-stored scores (INFER-797)", () => {
  beforeEach(() => {
    behavior.opus = { ok: true, scores: scores("good", "good", "good"), rationale: "mock opus" };
    behavior.o4mini = { ok: true, scores: scores("good", "good", "good"), rationale: "mock o4mini" };
  });

  it("flags the new row when the other judge was stored by an earlier command (opus stored, o4mini now)", async () => {
    seedRun("batch-797-a", "run-a");
    seedJudgeRecord("run-a", OPUS_MODEL, { scores: scores("fail", "good", "good") });

    const logs = await runJudgeCli(["--batch", "batch-797-a", "--judge", "o4mini"]);

    const rows = judgeRows("run-a");
    expect(rows).toHaveLength(2);
    // The new row carries the pair's flag, by the same rule as a one-command pair.
    expect(rowFor(rows, O4MINI_MODEL)?.flagged_for_review).toBe(1);
    // The already-stored row is not changed.
    expect(rowFor(rows, OPUS_MODEL)?.flagged_for_review).toBe(0);
    expect(JSON.parse(rowFor(rows, OPUS_MODEL)?.scores ?? "{}")).toEqual(
      scores("fail", "good", "good")
    );
    // The completed pair counts in the summary, exactly once.
    const out = logs.join("\n");
    expect(out).toMatch(/Flagged for review:\s+1/);
    expect(out).toMatch(/Agreement rate:\s+0%/);
  });

  it("flags the new row in the opposite order too (o4mini stored, opus now)", async () => {
    seedRun("batch-797-b", "run-b");
    seedJudgeRecord("run-b", O4MINI_MODEL, { scores: scores("fail", "good", "good") });

    const logs = await runJudgeCli(["--batch", "batch-797-b", "--judge", "opus"]);

    const rows = judgeRows("run-b");
    expect(rows).toHaveLength(2);
    expect(rowFor(rows, OPUS_MODEL)?.flagged_for_review).toBe(1);
    expect(rowFor(rows, O4MINI_MODEL)?.flagged_for_review).toBe(0);
    const out = logs.join("\n");
    expect(out).toMatch(/Flagged for review:\s+1/);
    expect(out).toMatch(/Agreement rate:\s+0%/);
  });

  it("counts an agreeing pair completed across commands and does not copy the stored row's flag", async () => {
    seedRun("batch-797-c", "run-c");
    // Stored row is flagged (e.g. from an earlier pair); the new scores agree with it.
    seedJudgeRecord("run-c", OPUS_MODEL, {
      scores: scores("good", "good", "good"),
      flagged: true,
    });
    behavior.o4mini = {
      ok: true,
      scores: scores("acceptable", "good", "good"),
      rationale: "mock o4mini",
    };

    const logs = await runJudgeCli(["--batch", "batch-797-c", "--judge", "o4mini"]);

    const rows = judgeRows("run-c");
    // The new row agrees with the stored scores → not flagged, even though the
    // stored row's own flag is 1. Neither row's flag influences the other.
    expect(rowFor(rows, O4MINI_MODEL)?.flagged_for_review).toBe(0);
    expect(rowFor(rows, OPUS_MODEL)?.flagged_for_review).toBe(1);
    const out = logs.join("\n");
    expect(out).toMatch(/Flagged for review:\s+0/);
    expect(out).toMatch(/Agreement rate:\s+100%/);
  });

  it("ignores stored rows from judge models other than the two pair members", async () => {
    seedRun("batch-797-d", "run-d");
    // A third judge model, and a lookalike string that is a different model id:
    // neither is a pair member, so neither may serve as the partner.
    seedJudgeRecord("run-d", "anthropic/claude-sonnet-4-5", {
      scores: scores("fail", "fail", "fail"),
    });
    seedJudgeRecord("run-d", "OpenAI/o4-MINI", { scores: scores("fail", "fail", "fail") });
    seedJudgeRecord("run-d", O4MINI_MODEL, { scores: scores("good", "good", "good") });

    const logs = await runJudgeCli(["--batch", "batch-797-d", "--judge", "opus"]);

    const rows = judgeRows("run-d");
    expect(rows).toHaveLength(4);
    // The new row pairs only with the real o4-mini row: they agree → not flagged.
    expect(rowFor(rows, OPUS_MODEL)?.flagged_for_review).toBe(0);
    // The other-model rows are untouched.
    expect(rowFor(rows, "anthropic/claude-sonnet-4-5")?.flagged_for_review).toBe(0);
    expect(rowFor(rows, "OpenAI/o4-MINI")?.flagged_for_review).toBe(0);
    const out = logs.join("\n");
    expect(out).toMatch(/Flagged for review:\s+0/);
    expect(out).toMatch(/Agreement rate:\s+100%/);
  });

  it("counts the pair exactly once when --judge both completes it against a stored score", async () => {
    seedRun("batch-797-e", "run-e");
    seedJudgeRecord("run-e", OPUS_MODEL, { scores: scores("fail", "good", "good") });
    behavior.o4mini = {
      ok: true,
      scores: scores("good", "good", "good"),
      rationale: "mock o4mini",
    };

    const logs = await runJudgeCli(["--batch", "batch-797-e", "--judge", "both"]);

    // Only o4-mini was pending; the pair is completed against the stored opus row.
    const out = logs.join("\n");
    expect(out).toMatch(/Judged:\s+1/);
    expect(out).toMatch(/Flagged for review:\s+1/);
    expect(out).toMatch(/Agreement rate:\s+0%/);
    expect(rowFor(judgeRows("run-e"), O4MINI_MODEL)?.flagged_for_review).toBe(1);
  });

  it("does not count a pair whose both rows were already stored before the command", async () => {
    seedRun("batch-797-f", "run-f-stored");
    seedJudgeRecord("run-f-stored", OPUS_MODEL, {
      scores: scores("fail", "good", "good"),
      flagged: true,
    });
    seedJudgeRecord("run-f-stored", O4MINI_MODEL, { scores: scores("good", "good", "good") });
    seedRun("batch-797-f", "run-f-new");
    behavior.opus = { ok: true, scores: scores("good", "good", "good"), rationale: "mock opus" };
    behavior.o4mini = {
      ok: true,
      scores: scores("acceptable", "good", "good"),
      rationale: "mock o4mini",
    };

    const logs = await runJudgeCli(["--batch", "batch-797-f", "--judge", "both"]);

    // Only run-f-new's in-command pair counts: judged 2, no flags, 100% agreement.
    // The pre-stored divergent pair of run-f-stored must not leak into the counts.
    const out = logs.join("\n");
    expect(out).toMatch(/Judged:\s+2/);
    expect(out).toMatch(/Flagged for review:\s+0/);
    expect(out).toMatch(/Agreement rate:\s+100%/);
    // Stored rows are unchanged.
    const stored = judgeRows("run-f-stored");
    expect(stored).toHaveLength(2);
    expect(rowFor(stored, OPUS_MODEL)?.flagged_for_review).toBe(1);
    expect(rowFor(stored, O4MINI_MODEL)?.flagged_for_review).toBe(0);
  });

  it("keeps the one-command pair behaviour unchanged", async () => {
    seedRun("batch-797-g", "run-g");
    behavior.opus = { ok: true, scores: scores("fail", "good", "good"), rationale: "mock opus" };
    behavior.o4mini = {
      ok: true,
      scores: scores("good", "good", "good"),
      rationale: "mock o4mini",
    };

    const logs = await runJudgeCli(["--batch", "batch-797-g", "--judge", "both"]);

    const rows = judgeRows("run-g");
    // As today: the flag lands on the row inserted when the pair completes
    // (the second judge of the command).
    expect(rowFor(rows, O4MINI_MODEL)?.flagged_for_review).toBe(1);
    expect(rowFor(rows, OPUS_MODEL)?.flagged_for_review).toBe(0);
    const out = logs.join("\n");
    expect(out).toMatch(/Flagged for review:\s+1/);
    expect(out).toMatch(/Agreement rate:\s+0%/);
  });

  it("treats an unusable stored score as no partner: no flag, no pair counted, no crash", async () => {
    seedRun("batch-797-h", "run-h1");
    seedRun("batch-797-h", "run-h2");
    seedRun("batch-797-h", "run-h3");
    seedJudgeRecord("run-h1", O4MINI_MODEL, { rawScores: "not json at all" });
    seedJudgeRecord("run-h2", O4MINI_MODEL, { rawScores: "{}" });
    seedJudgeRecord("run-h3", O4MINI_MODEL, {
      rawScores: JSON.stringify({ correctness: "good" }),
    });

    const logs = await runJudgeCli(["--batch", "batch-797-h", "--judge", "opus"]);

    for (const runId of ["run-h1", "run-h2", "run-h3"]) {
      const rows = judgeRows(runId);
      // No usable partner score → the new row is not flagged and the pair is
      // not counted (same as when no partner row exists at all).
      expect(rowFor(rows, OPUS_MODEL)?.flagged_for_review).toBe(0);
    }
    const out = logs.join("\n");
    expect(out).toMatch(/Judged:\s+3/);
    expect(out).toMatch(/Flagged for review:\s+0/);
    expect(out).not.toMatch(/Agreement rate/);
    // The malformed stored rows are untouched.
    expect(rowFor(judgeRows("run-h1"), O4MINI_MODEL)?.scores).toBe("not json at all");
    expect(rowFor(judgeRows("run-h2"), O4MINI_MODEL)?.scores).toBe("{}");
  });

  it("does not count a pair or print an agreement rate when only one judge runs and nothing is stored", async () => {
    seedRun("batch-797-i", "run-i");

    const logs = await runJudgeCli(["--batch", "batch-797-i", "--judge", "opus"]);

    expect(rowFor(judgeRows("run-i"), OPUS_MODEL)?.flagged_for_review).toBe(0);
    const out = logs.join("\n");
    expect(out).toMatch(/Flagged for review:\s+0/);
    expect(out).not.toMatch(/Agreement rate/);
  });

  it("counts each pair once in a mixed batch: one pair in-command, one via a stored score", async () => {
    seedRun("batch-797-j", "run-j1", "in-command");
    seedRun("batch-797-j", "run-j2", "stored-partner");
    seedJudgeRecord("run-j2", OPUS_MODEL, { scores: scores("fail", "good", "good") });
    behavior.o4mini = (response: string) =>
      response === "stored-partner"
        ? { ok: true, scores: scores("good", "good", "good"), rationale: "mock o4mini" }
        : { ok: true, scores: scores("acceptable", "good", "good"), rationale: "mock o4mini" };

    const logs = await runJudgeCli(["--batch", "batch-797-j", "--judge", "both"]);

    // run-j1: both judges ran here, scores agree → counted as agreement.
    // run-j2: o4-mini ran here against the stored opus "fail" → counted as flagged.
    // Each pair exactly once.
    const out = logs.join("\n");
    expect(out).toMatch(/Judged:\s+3/);
    expect(out).toMatch(/Flagged for review:\s+1/);
    expect(out).toMatch(/Agreement rate:\s+50%/);
    expect(rowFor(judgeRows("run-j1"), O4MINI_MODEL)?.flagged_for_review).toBe(0);
    expect(rowFor(judgeRows("run-j2"), O4MINI_MODEL)?.flagged_for_review).toBe(1);
  });

  it("re-running the same command changes nothing and counts nothing again", async () => {
    seedRun("batch-797-k", "run-k");
    seedJudgeRecord("run-k", OPUS_MODEL, { scores: scores("fail", "good", "good") });
    behavior.o4mini = {
      ok: true,
      scores: scores("good", "good", "good"),
      rationale: "mock o4mini",
    };

    await runJudgeCli(["--batch", "batch-797-k", "--judge", "o4mini"]);
    const logs2 = await runJudgeCli(["--batch", "batch-797-k", "--judge", "o4mini"]);

    // Both rows are now stored: the second command judges nothing and counts
    // nothing; the pair still counts only from the first completion.
    const out = logs2.join("\n");
    expect(out).toMatch(/already judged/i);
    expect(out).not.toMatch(/Summary:/);
    const rows = judgeRows("run-k");
    expect(rows).toHaveLength(2);
    expect(rowFor(rows, O4MINI_MODEL)?.flagged_for_review).toBe(1);
    expect(rowFor(rows, OPUS_MODEL)?.flagged_for_review).toBe(0);
  });
});
