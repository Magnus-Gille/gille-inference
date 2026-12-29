/**
 * Orchestration benchmark CLI entry point.
 *
 * Usage:
 *   tsx src/orchestrator/index.ts --batch orch-v1 [options]
 *
 * Options:
 *   --batch <id>              Required. Batch identifier.
 *   --strategy <id>           One of: cloud-only, hybrid-gemma4, hybrid-qwen35, fully-local, all. Default: all.
 *   --tasks <list>|all        Comma-separated compound task IDs, or "all". Default: all.
 *   --resume                  Skip orchestration_runs that are already completed.
 *   --dry-run                 Print what would run without calling any API or touching the database.
 *   --verbose                 Print sub-task progress.
 *
 * Exit code: 1 when an argument is wrong (nothing is run) or when at least one job failed.
 *
 * After running, judge the results with:
 *   tsx src/judge/index.ts --batch orch-v1 --judge both
 *
 * Then analyse with:
 *   tsx src/analysis/orchestration.ts --batch orch-v1
 */

import { loadEnv } from "../env.js";
loadEnv();

import type Database from "better-sqlite3";
import { closeReadOnlyDb, initDb, openReadOnlyDb } from "../db.js";
import { COMPOUND_TASKS } from "../tasks/compound.js";
import { ALL_STRATEGIES } from "./strategies.js";
import { executeCompoundTask, findCompletedRun } from "./executor.js";

// ─── Arg parsing ──────────────────────────────────────────────────────────────

/** Mistakes stop the command here, before a database is opened or a paid call is made (INFER-743). */
function stop(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/** As in the runner: a dash not followed by a digit starts an option, never a value. */
function takeValue(args: string[], i: number): string {
  const option = args[i - 1];
  const value = args[i];
  if (value === undefined || value.trim() === "") stop(`${option} needs a value`);
  if (/^-(?!\d)/.test(value)) stop(`${option} needs a value, but is followed by ${value}`);
  return value;
}

/** The named entries in the order of `known`, or all of them for "all". Every name must exist. */
function takeNames<T extends { id: string }>(args: string[], i: number, kind: string, known: T[]): T[] {
  const value = takeValue(args, i);
  if (value.trim() === "all") return known;
  const names = value.split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) stop(`${args[i - 1]} needs a value, got "${value}"`);
  const unknown = names.filter((name) => !known.some((entry) => entry.id === name));
  if (unknown.length > 0) {
    stop(`unknown ${kind}: ${unknown.join(", ")}. Available: ${known.map((entry) => entry.id).join(", ")}`);
  }
  return known.filter((entry) => names.includes(entry.id));
}

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  let batchId: string | null = null;
  let strategies = ALL_STRATEGIES;
  let tasks = COMPOUND_TASKS;
  let resume = false;
  let dryRun = false;
  let verbose = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "--batch":
        batchId = takeValue(args, ++i);
        break;
      case "--strategy":
        strategies = takeNames(args, ++i, "strategy", ALL_STRATEGIES);
        break;
      case "--tasks":
        tasks = takeNames(args, ++i, "task", COMPOUND_TASKS);
        break;
      case "--resume":
        resume = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--verbose":
        verbose = true;
        break;
      default:
        stop(`unknown argument: ${arg}`);
    }
  }

  if (batchId === null) stop("--batch <id> is required");
  return { batchId, strategies, tasks, resume, dryRun, verbose };
}

/** For a dry run with --resume: reads a private copy, so the database is neither created nor changed. */
function openForDryRun(): Database.Database | null {
  let db: Database.Database;
  try {
    db = openReadOnlyDb();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; // no database, so nothing is done
    stop(`cannot read which jobs are done: ${(err as Error).message}. Either a run is still going, or one was interrupted; ` +
      "after an interruption, --resume without --dry-run works");
  }
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_runs'").get();
  if (table) return db;
  closeReadOnlyDb(db);
  return null;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { batchId, strategies, tasks, resume, dryRun, verbose } = parseArgs(process.argv);

  const dryRunDb = dryRun && resume ? openForDryRun() : null;
  if (!dryRun) initDb();

  const totalRuns = tasks.length * strategies.length;
  console.log(`Orchestration benchmark: ${batchId}`);
  console.log(`  Tasks:      ${tasks.length} (${tasks.map((t) => t.id).join(", ")})`);
  console.log(`  Strategies: ${strategies.length} (${strategies.map((s) => s.id).join(", ")})`);
  console.log(`  Total runs: ${totalRuns}`);
  if (resume) console.log("  Resume:     enabled (skipping completed runs)");
  if (dryRun) console.log("  Mode:       DRY RUN");
  console.log("");

  let completed = 0;
  let failed = 0;
  let skipped = 0;

  // Run sequentially — local inference can't be parallelised, and API rate limits
  // make parallelisation risky for cloud too.
  for (const strategy of strategies) {
    console.log(`\nStrategy: ${strategy.label}`);

    for (const task of tasks) {
      process.stdout.write(`  ${task.id} (${task.title})... `);

      if (dryRunDb && findCompletedRun(dryRunDb, batchId, task, strategy)) {
        skipped++;
        console.log("would be skipped (already done)");
        continue;
      }

      const result = await executeCompoundTask(task, {
        batchId,
        strategy,
        dryRun,
        resume,
        verbose,
      });

      if (dryRun) continue;

      if (result.skipped) {
        skipped++;
        console.log("skipped (already done)");
        continue;
      }

      if (result.ok) {
        completed++;
        console.log(
          `done ($${result.totalCostUsd.toFixed(4)}, ${(result.totalDurationMs / 1000).toFixed(1)}s)`
        );
      } else {
        failed++;
        console.log(`FAILED: ${result.errorMessage ?? "unknown error"}`);
      }
    }
  }

  console.log(`\n${"─".repeat(60)}`);
  if (dryRun) {
    if (dryRunDb) closeReadOnlyDb(dryRunDb);
    console.log(`Dry run: ${totalRuns - skipped} would run, ${skipped} skipped`);
    return;
  }
  console.log(`Results: ${completed} completed, ${failed} failed, ${skipped} skipped`);
  if (failed > 0) process.exitCode = 1;

  if (completed > 0) {
    console.log(`\nNext steps:`);
    console.log(`  Judge:    tsx src/judge/index.ts --batch ${batchId} --judge both`);
    console.log(`  Analyse:  tsx src/analysis/orchestration.ts --batch ${batchId}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
