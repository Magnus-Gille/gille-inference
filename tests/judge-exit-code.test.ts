/**
 * ACCEPTANCE test for INFER-725 — `npm run run:judge` must exit 1 when at least one
 * judgment in the run failed, so calling scripts can see that scores are missing.
 *
 * Written BEFORE the implementation (red→green): pre-fix, src/judge/index.ts always
 * exited 0 even when its summary printed "Errors: N".
 *
 * No network is involved: a run whose task is missing from the task registry fails
 * before any judge API call is made. Seeding two such runs proves the loop does not
 * stop at the first failure — every remaining pending judgment is still attempted
 * and counted, and the summary is still printed.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initDb, closeDb } from "../src/db.js";

const REPO_ROOT = resolve(__dirname, "..");
const JUDGE_CLI = join(REPO_ROOT, "src", "judge", "index.ts");
const TSX = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");

let dir: string;
let dbPath: string;

function runJudge(
  args: string[]
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [TSX, JUDGE_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, EVAL_DB_PATH: dbPath },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Insert one completed run row; the judge only considers status = 'completed'. */
function seedRun(batchId: string, runId: string, taskId: string): void {
  initDb(dbPath)
    .prepare(
      `INSERT INTO runs (id, batch_id, task_id, model_id, status, prompt, response, created_at)
       VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)`
    )
    .run(
      runId,
      batchId,
      taskId,
      "test/model",
      "test prompt",
      "test response",
      new Date().toISOString()
    );
}

/** Insert stored judge records so the run counts as already judged. */
function seedJudgeRecords(runId: string, judgeModels: string[]): void {
  const db = initDb(dbPath);
  for (const judgeModel of judgeModels) {
    db.prepare(
      `INSERT INTO judge_records (id, run_id, judge_model, scores, rationale, flagged_for_review, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`
    ).run(
      `jr-${runId}-${judgeModel.replace(/[^a-z0-9]+/gi, "-")}`,
      runId,
      judgeModel,
      JSON.stringify({ correctness: "good", completeness: "good", quality: "good" }),
      "seeded",
      new Date().toISOString()
    );
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "judge-exit-code-test-"));
  dbPath = join(dir, "eval.db");
});

afterAll(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

describe("run:judge exit code (INFER-725)", () => {
  it("RED/GREEN acceptance: a judgment failure exits 1 without stopping the run", () => {
    // Two runs whose tasks are not in the registry: both judge models are pending
    // for each (fresh DB), so 4 judgments are attempted and all 4 fail.
    seedRun("batch-fail", "run-a", "task-not-in-registry-a");
    seedRun("batch-fail", "run-b", "task-not-in-registry-b");

    const r = runJudge(["--batch", "batch-fail"]);

    // …the process must report failure…
    expect(r.status).toBe(1);
    // …the registry miss is surfaced…
    expect(r.stderr).toMatch(/not found in registry/i);
    // …the run was NOT stopped at the first failure: all 4 pending judgments were
    // attempted and counted, and the summary is still printed.
    expect(r.stdout).toMatch(/Errors:\s+4/);
    expect(r.stdout).toMatch(/Summary:/);
  });

  it("exits 0 with --dry-run even when judgments would fail", () => {
    seedRun("batch-dry", "run-dry", "task-not-in-registry-dry");

    const r = runJudge(["--batch", "batch-dry", "--dry-run"]);

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Dry run/);
  });

  it("exits 0 when there is nothing left to judge (all runs already judged)", () => {
    seedRun("batch-done", "run-done", "task-not-in-registry-done");
    seedJudgeRecords("run-done", [
      "anthropic/claude-opus-4-5",
      "openai/o4-mini",
    ]);

    const r = runJudge(["--batch", "batch-done"]);

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/already judged/i);
  });

  it("exits 0 when there are no completed runs to judge", () => {
    const r = runJudge(["--batch", "batch-empty"]);

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/No completed runs found/i);
  });
});
