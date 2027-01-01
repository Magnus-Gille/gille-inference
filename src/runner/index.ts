/**
 * CLI entry point for the batch runner.
 *
 * Usage:
 *   tsx src/runner/index.ts --batch "v1" [options]
 *
 * Options:
 *   --batch <id>              Required. Batch identifier.
 *   --models <list>|all       Comma-separated model IDs, or "all". Default: all.
 *   --tasks <list>|all        Comma-separated task IDs, or "all". Default: all.
 *   --concurrency <n>         Max parallel inference calls, a whole number of at least 1
 *                             written with digits only. Default: 3.
 *   --resume                  Skip runs that are already completed.
 *   --dry-run                 Print what would run without calling the API.
 *   --provider <name>         "openrouter" (default) or "local".
 *   --model-map <pairs>       Comma-separated "openrouter-id=ollama-name" pairs for local provider.
 *   --skip-preflight          Skip preflight checks when using --provider local.
 *   --seed <n>|none           Sampling seed sent with every call. Default: 1. "none" sends no seed.
 *   --no-temperature-floor    LM Studio: send literal temperature 0 instead of the 0.6 floor.
 *
 * Every run row records requested_temperature, effective_temperature, seed and sampling_json.
 */

import { loadEnv } from '../env.js';
loadEnv();

import { MODELS, getModelById } from './models.js';
import { ALL_TASKS } from '../tasks/index.js';
import { runBatch } from './run-batch.js';
import { runPreflight } from './preflight.js';
import { isValidSeed, MAX_SEED } from './sampling.js';

// ─── Arg parsing ──────────────────────────────────────────────────────────────

import type { Provider } from './run-batch.js';

/**
 * Read the value at `args[i]` for a value-taking option. Fail closed (INFER-722) when the next
 * argument looks like an option, i.e. a dash not followed by a digit: `--dryrun` and `-dry-run`
 * must not be swallowed as a value, so the run names the argument and exits 1 here, before the
 * batch summary is printed, the database is opened, or a model is called. A dash followed by a
 * digit is a value (`--batch -1`, `--seed -0`) and goes on to the option's own validation.
 */
function takeValue(args: string[], i: number): string | undefined {
  const val = args[i];
  if (val !== undefined && /^-(?!\d)/.test(val)) {
    console.error(`Error: unknown argument: ${val}`);
    process.exit(1);
  }
  return val;
}

function parseArgs(argv: string[]): {
  batchId: string | null;
  modelIds: string[] | null;
  taskIds: string[] | null;
  concurrency: number;
  resume: boolean;
  dryRun: boolean;
  provider: Provider;
  localModelMap: Record<string, string>;
  skipPreflight: boolean;
  seed: number | null | undefined;
  temperatureFloor: false | undefined;
} {
  const args = argv.slice(2);
  let batchId: string | null = null;
  let modelIds: string[] | null = null;
  let taskIds: string[] | null = null;
  let concurrency = 3;
  let resume = false;
  let dryRun = false;
  let provider: Provider = 'openrouter';
  const localModelMap: Record<string, string> = {};
  let skipPreflight = false;
  let seed: number | null | undefined;
  let temperatureFloor: false | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--batch':
        batchId = takeValue(args, ++i) ?? null;
        break;
      case '--models': {
        const val = takeValue(args, ++i) ?? '';
        modelIds = val === 'all' ? null : val.split(',').map((s) => s.trim()).filter(Boolean);
        break;
      }
      case '--tasks': {
        const val = takeValue(args, ++i) ?? '';
        taskIds = val === 'all' ? null : val.split(',').map((s) => s.trim()).filter(Boolean);
        break;
      }
      case '--concurrency': {
        // Fail closed (INFER-798): parseInt() turns "abc"/"" into NaN, reads "2.5"/"3x" as 2/3,
        // and accepts 0/-2 — all of which start no workers, so the run printed "Run complete."
        // with 0 completed runs and exited 0. Every given value (the option may repeat) must be
        // a whole number of at least 1 written with digits only; leading zeros are fine ("007").
        const raw = takeValue(args, ++i);
        if (raw === undefined || !/^\d+$/.test(raw) || parseInt(raw, 10) < 1) {
          console.error(
            `Error: --concurrency must be a whole number of at least 1 written with digits only, got: ${raw === undefined ? '<missing>' : JSON.stringify(raw)}`
          );
          process.exit(1);
        }
        concurrency = parseInt(raw, 10);
        break;
      }
      case '--resume':
        resume = true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--provider':
        provider = (takeValue(args, ++i) ?? 'openrouter') as Provider;
        break;
      case '--model-map': {
        // Format: "openrouter-id=ollama-name,openrouter-id=ollama-name"
        const val = takeValue(args, ++i) ?? '';
        for (const pair of val.split(',')) {
          const [key, value] = pair.split('=');
          if (key && value) localModelMap[key.trim()] = value.trim();
        }
        break;
      }
      case '--skip-preflight':
        skipPreflight = true;
        break;
      case '--seed': {
        const val = takeValue(args, ++i) ?? '';
        if (val === 'none') {
          seed = null;
        } else {
          const n = Number(val);
          if (!isValidSeed(n)) {
            console.error(`--seed must be an integer in [0, ${MAX_SEED}] or "none", got: ${val}`);
            process.exit(1);
          }
          seed = n;
        }
        break;
      }
      case '--no-temperature-floor':
        temperatureFloor = false;
        break;
      default:
        // Fail closed (INFER-722): an unknown option or stray word — wherever it stands, also
        // next to --dry-run — must stop the run here, before the batch summary is printed, the
        // database is opened, or a model is called. Warn-and-continue could start paid calls
        // from a misspelling like --dryrun.
        console.error(`Error: unknown argument: ${arg}`);
        process.exit(1);
    }
  }

  return { batchId, modelIds, taskIds, concurrency, resume, dryRun, provider, localModelMap, skipPreflight, seed, temperatureFloor };
}

// ─── Summary table ────────────────────────────────────────────────────────────

function printSummaryTable(stats: Record<string, { completed: number; failed: number; skipped: number }>): void {
  console.log('\n' + '─'.repeat(64));
  console.log('Per-model summary:');
  console.log('─'.repeat(64));
  const header = 'Model'.padEnd(24) + 'Completed'.padStart(12) + 'Failed'.padStart(10) + 'Skipped'.padStart(10);
  console.log(header);
  console.log('─'.repeat(64));
  for (const [modelId, s] of Object.entries(stats)) {
    const model = getModelById(modelId);
    const name = (model?.shortName ?? modelId).padEnd(24);
    const line = name + String(s.completed).padStart(12) + String(s.failed).padStart(10) + String(s.skipped).padStart(10);
    console.log(line);
  }
  console.log('─'.repeat(64));
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { batchId, modelIds, taskIds, concurrency, resume, dryRun, provider, localModelMap, skipPreflight, seed, temperatureFloor } = parseArgs(process.argv);

  if (!batchId) {
    console.error('Error: --batch <id> is required');
    process.exit(1);
  }

  // Resolve the model and task lists for display / dry-run
  const resolvedModels = modelIds
    ? MODELS.filter((m) => modelIds.includes(m.id))
    : MODELS;

  const resolvedTasks = taskIds
    ? ALL_TASKS.filter((t) => taskIds.includes(t.id))
    : ALL_TASKS;

  const totalRuns = resolvedModels.length * resolvedTasks.length;

  console.log(`Batch: ${batchId}`);
  console.log(`Models (${resolvedModels.length}): ${resolvedModels.map((m) => m.shortName).join(', ')}`);
  console.log(`Tasks (${resolvedTasks.length}): ${resolvedTasks.map((t) => t.id).join(', ')}`);
  console.log(`Total runs: ${totalRuns}`);
  console.log(`Concurrency: ${concurrency}`);
  console.log(`Provider: ${provider}`);
  console.log(`Resume: ${resume}`);

  if (dryRun) {
    console.log('\nDry run — no API calls will be made. Exiting.');
    return;
  }

  // Run preflight for local provider
  if (provider === 'local' && !skipPreflight) {
    // Collect the Ollama model names that will be used
    const resolvedModelNames = resolvedModels.map(
      (m) => localModelMap[m.id] ?? m.shortName.toLowerCase()
    );
    const preflight = await runPreflight({ requiredModelNames: resolvedModelNames });
    if (!preflight.passed) {
      process.exit(1);
    }
  }

  // Track per-model stats by running each model's tasks as a subset
  const perModelStats: Record<string, { completed: number; failed: number; skipped: number }> = {};

  // Run all models together — post-process stats from the overall result
  const result = await runBatch({
    batchId,
    modelIds: modelIds ?? undefined,
    taskIds: taskIds ?? undefined,
    concurrency,
    resume,
    provider,
    localModelMap,
    skipPreflight: true, // preflight already ran above
    seed,
    temperatureFloor,
  });

  // For per-model breakdown, query the DB after the run
  // Simple approach: show overall stats only, and label as "all models"
  console.log('\nRun complete.');
  console.log(`  Completed: ${result.completed}`);
  console.log(`  Failed:    ${result.failed}`);
  console.log(`  Skipped:   ${result.skipped}`);

  // Show per-model summary by reading the DB
  try {
    const { getDb } = await import('../db.js');
    const db = getDb();

    for (const model of resolvedModels) {
      const row = db.prepare<[string, string], { completed: number; failed: number }>(
        `SELECT
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed
         FROM runs
         WHERE batch_id = ? AND model_id = ?`
      ).get(batchId, model.id);

      perModelStats[model.id] = {
        completed: row?.completed ?? 0,
        failed: row?.failed ?? 0,
        skipped: 0,
      };
    }

    printSummaryTable(perModelStats);
  } catch {
    // Non-fatal — DB summary is a best-effort display
  }
}

main().catch((err: unknown) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
