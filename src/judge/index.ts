import { loadEnv } from "../env.js";
loadEnv();

import { randomUUID } from "node:crypto";
import { initDb } from "../db.js";
import { getTaskById } from "../tasks/index.js";
import { judgeWithOpus } from "./opus-judge.js";
import { judgeWithO4Mini } from "./o4mini-judge.js";
import { shouldFlagForReview } from "./aggregate.js";
import type { JudgeModel, JudgeScores, TaskCategory } from "../types.js";

// ─── CLI arg parsing ──────────────────────────────────────────────────────────

interface CliArgs {
  batchId: string;
  judge: "opus" | "o4mini" | "both";
  taskFilter?: TaskCategory;
  dryRun: boolean;
}

/**
 * Read the value at `args[i]` for a value-taking option. Fail closed (INFER-795, as in the
 * runner's takeValue, INFER-722) when the next argument looks like an option, i.e. a dash not
 * followed by a digit: `--dryrun` and `-dry-run` must not be swallowed as a value, so the run
 * names the argument and exits 1 here, before the database is opened or a judge is called.
 * A dash followed by a digit is a value (`--batch -1`) and goes on to the option's own
 * validation. Every occurrence of a repeated option is checked the same way.
 */
function takeValue(args: string[], i: number): string | undefined {
  const val = args[i];
  if (val !== undefined && /^-(?!\d)/.test(val)) {
    console.error(`Error: unknown argument: ${val}`);
    process.exit(1);
  }
  return val;
}

function parseArgs(argv: string[]): CliArgs {
  const args = argv.slice(2);
  let batchId: string | undefined;
  let judge: "opus" | "o4mini" | "both" = "both";
  let taskFilter: TaskCategory | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "--batch":
        batchId = takeValue(args, ++i);
        break;
      case "--judge": {
        const val = takeValue(args, ++i);
        if (val !== "opus" && val !== "o4mini" && val !== "both") {
          throw new Error(`--judge must be one of: opus, o4mini, both`);
        }
        judge = val;
        break;
      }
      case "--task-filter":
        taskFilter = takeValue(args, ++i) as TaskCategory;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      default:
        // Fail closed (INFER-795): an unknown option or stray word — wherever it stands, also
        // next to --dry-run — must stop the run here, before the database is opened or a judge
        // is called. Warn-and-continue could start paid calls from a misspelling like --dryrun.
        console.error(`Error: unknown argument: ${arg}`);
        process.exit(1);
    }
  }

  if (!batchId) {
    throw new Error("--batch <id> is required");
  }

  return { batchId, judge, taskFilter, dryRun };
}

// ─── DB helpers ───────────────────────────────────────────────────────────────

interface RunRow {
  id: string;
  task_id: string;
  model_id: string;
  response: string | null;
}

function getCompletedRuns(
  db: ReturnType<typeof initDb>,
  batchId: string,
  taskFilter?: TaskCategory
): RunRow[] {
  if (taskFilter) {
    return db
      .prepare(
        `SELECT r.id, r.task_id, r.model_id, r.response
         FROM runs r
         WHERE r.batch_id = ? AND r.status = 'completed'`
      )
      .all(batchId) as RunRow[];
    // Filter post-query since task category is not in the DB
  }
  return db
    .prepare(
      `SELECT id, task_id, model_id, response
       FROM runs
       WHERE batch_id = ? AND status = 'completed'`
    )
    .all(batchId) as RunRow[];
}

function existingJudgeModels(
  db: ReturnType<typeof initDb>,
  runId: string
): Set<string> {
  const rows = db
    .prepare(`SELECT judge_model FROM judge_records WHERE run_id = ?`)
    .all(runId) as Array<{ judge_model: string }>;
  return new Set(rows.map((r) => r.judge_model));
}

const SCORE_LEVELS: ReadonlySet<string> = new Set(["fail", "acceptable", "good"]);

/** Parse a stored `scores` JSON payload; null when it is not a usable JudgeScores. */
function parseStoredScores(raw: string): JudgeScores | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  for (const key of ["correctness", "completeness", "quality"] as const) {
    const value = obj[key];
    if (typeof value !== "string" || !SCORE_LEVELS.has(value)) return null;
  }
  return {
    correctness: obj["correctness"] as JudgeScores["correctness"],
    completeness: obj["completeness"] as JudgeScores["completeness"],
    quality: obj["quality"] as JudgeScores["quality"],
  };
}

/**
 * The scores stored for `judgeModel` on this run, or null when no usable stored
 * score exists. Only the exact judge-model string matches, so rows from judge
 * models other than the two pair members are ignored (INFER-797). Stored rows
 * are only read here, never changed.
 */
function getStoredJudgeScores(
  db: ReturnType<typeof initDb>,
  runId: string,
  judgeModel: JudgeModel
): JudgeScores | null {
  const row = db
    .prepare(`SELECT scores FROM judge_records WHERE run_id = ? AND judge_model = ?`)
    .get(runId, judgeModel) as { scores: string } | undefined;
  if (!row) return null;
  return parseStoredScores(row.scores);
}

function insertJudgeRecord(
  db: ReturnType<typeof initDb>,
  runId: string,
  judgeModel: JudgeModel,
  scores: JudgeScores,
  rationale: string,
  flaggedForReview: boolean
): void {
  db.prepare(
    `INSERT INTO judge_records (id, run_id, judge_model, scores, rationale, flagged_for_review, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    randomUUID(),
    runId,
    judgeModel,
    JSON.stringify(scores),
    rationale,
    flaggedForReview ? 1 : 0,
    new Date().toISOString()
  );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const db = initDb();

  // Fetch completed runs
  let runs = getCompletedRuns(db, args.batchId, args.taskFilter);

  // Apply task-filter if specified (post-query category filter)
  if (args.taskFilter) {
    runs = runs.filter((r) => {
      const task = getTaskById(r.task_id);
      return task?.category === args.taskFilter;
    });
  }

  if (runs.length === 0) {
    console.log(`No completed runs found for batch "${args.batchId}".`);
    return;
  }

  // Determine which judge models to run
  const judgeModels: JudgeModel[] = [];
  if (args.judge === "opus" || args.judge === "both") {
    judgeModels.push("anthropic/claude-opus-4-5");
  }
  if (args.judge === "o4mini" || args.judge === "both") {
    judgeModels.push("openai/o4-mini");
  }

  // Determine what needs judging
  type PendingEntry = { run: RunRow; judgeModel: JudgeModel };
  const pending: PendingEntry[] = [];

  for (const run of runs) {
    const existing = existingJudgeModels(db, run.id);
    for (const judgeModel of judgeModels) {
      if (!existing.has(judgeModel)) {
        pending.push({ run, judgeModel });
      }
    }
  }

  if (args.dryRun) {
    console.log(
      `Dry run — would judge ${pending.length} run/judge combinations:`
    );
    for (const { run, judgeModel } of pending) {
      console.log(`  run=${run.id} task=${run.task_id} judge=${judgeModel}`);
    }
    return;
  }

  if (pending.length === 0) {
    console.log(`All runs in batch "${args.batchId}" are already judged.`);
    return;
  }

  console.log(
    `Judging ${pending.length} run/judge combinations for batch "${args.batchId}"...`
  );

  let judged = 0;
  let flaggedCount = 0;
  let errors = 0;

  // Track pairs for agreement rate
  const agreementPairs: Array<{ agrees: boolean }> = [];

  // Group pending by run ID to detect when both judges are done for a run
  const scoresByRun = new Map<
    string,
    { opus?: JudgeScores; o4mini?: JudgeScores }
  >();

  for (const { run, judgeModel } of pending) {
    const task = getTaskById(run.task_id);
    if (!task) {
      console.error(`  WARN: task "${run.task_id}" not found in registry — skipping`);
      errors++;
      continue;
    }

    const response = run.response ?? "";
    process.stdout.write(
      `  ${judgeModel} / run=${run.id} task=${run.task_id} ... `
    );

    let result;
    if (judgeModel === "anthropic/claude-opus-4-5") {
      result = await judgeWithOpus(task, response);
    } else {
      result = await judgeWithO4Mini(task, response);
    }

    if (!result.ok) {
      console.log(`ERROR: ${result.error}`);
      errors++;
      continue;
    }

    // Determine flagging — need both judges' scores for the run
    const runEntry = scoresByRun.get(run.id) ?? {};
    if (judgeModel === "anthropic/claude-opus-4-5") {
      runEntry.opus = result.scores;
    } else {
      runEntry.o4mini = result.scores;
    }
    scoresByRun.set(run.id, runEntry);

    let flagged = false;
    let pairCompleted = false;
    if (runEntry.opus && runEntry.o4mini) {
      flagged = shouldFlagForReview(runEntry.opus, runEntry.o4mini);
      pairCompleted = true;
    } else {
      // INFER-797: the other judge may already have stored a score for this run
      // (e.g. an earlier `--judge opus` command, or an interrupted run). Compare
      // the new scores against the stored member of the pair with the same rule,
      // so this row is flagged when the judges disagree by 2 steps and the pair
      // counts in the summary exactly like a pair completed in one command.
      // A pair counts once: if the partner had been judged in this command, the
      // branch above would have completed it instead.
      const isNewOpus = judgeModel === "anthropic/claude-opus-4-5";
      const partnerScores = getStoredJudgeScores(
        db,
        run.id,
        isNewOpus ? "openai/o4-mini" : "anthropic/claude-opus-4-5"
      );
      if (partnerScores) {
        flagged = shouldFlagForReview(
          isNewOpus ? result.scores : partnerScores,
          isNewOpus ? partnerScores : result.scores
        );
        pairCompleted = true;
      }
    }
    if (pairCompleted) {
      const agrees = !flagged;
      agreementPairs.push({ agrees });
      if (flagged) flaggedCount++;
    }

    insertJudgeRecord(db, run.id, judgeModel, result.scores, result.rationale, flagged);
    judged++;
    console.log(
      `done (correctness=${result.scores.correctness} completeness=${result.scores.completeness} quality=${result.scores.quality})`
    );
  }

  // agreementPairs holds every pair this command completed: both judges ran
  // here, or one judge ran here against a score stored before the command
  // started (INFER-797). A pair whose both rows were already stored is not
  // completed here and does not count.
  const agreementRate =
    agreementPairs.length > 0
      ? Math.round(
          (agreementPairs.filter((p) => p.agrees).length /
            agreementPairs.length) *
            100
        )
      : null;

  console.log("\nSummary:");
  console.log(`  Judged:           ${judged}`);
  console.log(`  Flagged for review: ${flaggedCount}`);
  if (agreementRate !== null) {
    console.log(`  Agreement rate:   ${agreementRate}%`);
  }
  if (errors > 0) {
    console.log(`  Errors:           ${errors}`);
    // INFER-725: a run with failed judgments must not look successful to the
    // calling script. The summary above is still printed, and every remaining
    // judgment was still attempted; only the process exit code changes.
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
