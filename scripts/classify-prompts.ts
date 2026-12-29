/**
 * classify-prompts.ts
 * Classifies each extracted prompt using z-ai/glm-4.7-flash via OpenRouter.
 *
 * Input:  data/prompts-extracted.jsonl
 * Output: data/prompts-classified.jsonl
 *
 * Usage:
 *   tsx scripts/classify-prompts.ts [--resume]
 *
 * A failed prompt is written with `classification: null` and the error. --resume tries it again.
 * --resume also keeps classified rows whose prompt is no longer extracted; run without it to drop them.
 */

import { readFileSync, writeFileSync, existsSync, appendFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import OpenAI from 'openai';
import { createOpenAIClient } from '../src/runner/openai-client.js';
import { loadEnv } from '../src/env.js';
import { isClassified, planResume, type Classification, type ClassifiedPrompt, type ExtractedPrompt } from './prompt-classification.js';

loadEnv();

const BATCH_CONCURRENCY = 20;
const PROGRESS_INTERVAL = 50;
// qwen/qwen-2.5-7b-instruct: non-reasoning, fast (~2s), cheap (~$0.004/M input).
// z-ai/glm-4.7-flash is a reasoning model that uses all tokens for internal chain-of-thought
// and returns null content unless max_tokens >> 1000, making it expensive and slow.
const MODEL = 'qwen/qwen-2.5-7b-instruct';
const MAX_PROMPT_CHARS = 2000;

function buildClassificationPrompt(promptText: string): string {
  const truncated = promptText.length > MAX_PROMPT_CHARS
    ? promptText.slice(0, MAX_PROMPT_CHARS) + '...'
    : promptText;

  return `Classify this user prompt from a Claude Code session. The user is a senior software engineer.
Output ONLY valid JSON with: category, complexity, min_model_tier, reasoning.

category options: coding|debugging|architecture|documentation|question|admin|data-analysis|communication|other
complexity options: trivial|simple|moderate|complex
min_model_tier options: edge|local-small|local-large|frontier
  - "edge" = Gemma4-E2B could handle this (simple questions, basic text, trivial code)
  - "local-small" = GLM-4.7-Flash level (moderate tasks, standard code generation)
  - "local-large" = Gemma4-26B or Qwen3.5 level (quality code, analysis, multi-step)
  - "frontier" = needs Claude/GPT-4 (complex architecture, nuanced reasoning, large context)

Prompt: """
${truncated}
"""`;
}

/** Null when the answer is not a JSON object, or a field is missing or not one of the options. */
function parseClassification(raw: string): Classification | null {
  // Strip markdown fences if present
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    const obj = JSON.parse(cleaned) as Partial<Classification>;
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;

    const validCategories = new Set(['coding', 'debugging', 'architecture', 'documentation', 'question', 'admin', 'data-analysis', 'communication', 'other']);
    const validComplexities = new Set(['trivial', 'simple', 'moderate', 'complex']);
    const validTiers = new Set(['edge', 'local-small', 'local-large', 'frontier']);

    const { category, complexity, min_model_tier } = obj;
    // No defaults: a filled-in tier would count as a real one in the shares.
    if (!category || !validCategories.has(category)) return null;
    if (!complexity || !validComplexities.has(complexity)) return null;
    if (!min_model_tier || !validTiers.has(min_model_tier)) return null;
    const reasoning = typeof obj.reasoning === 'string' ? obj.reasoning.slice(0, 200) : 'no reasoning';

    return { category, complexity, min_model_tier, reasoning };
  } catch {
    return null;
  }
}

async function classifyOne(
  client: OpenAI,
  prompt: ExtractedPrompt
): Promise<ClassifiedPrompt> {
  const systemPrompt = buildClassificationPrompt(prompt.prompt);

  try {
    const response = await client.chat.completions.create({
      model: MODEL,
      messages: [{ role: 'user', content: systemPrompt }],
      max_tokens: 200,
      temperature: 0,
    });

    const raw = response.choices[0]?.message?.content ?? '';
    const classification = parseClassification(raw);
    if (classification === null) {
      console.warn(`  Classification failed for prompt ${prompt.session_id}: the answer is not a valid classification`);
      return { ...prompt, classification, error: 'the answer is not a valid classification' };
    }
    return { ...prompt, classification };
  } catch (err) {
    console.warn(`  Classification failed for prompt ${prompt.session_id}: ${err}`);
    return { ...prompt, classification: null, error: String(err).slice(0, 200) };
  }
}

async function processBatch(
  client: OpenAI,
  batch: ExtractedPrompt[],
  outputPath: string
): Promise<ClassifiedPrompt[]> {
  const results = await Promise.all(batch.map((p) => classifyOne(client, p)));

  // Append results to output file immediately (streaming write)
  for (const result of results) {
    appendFileSync(outputPath, JSON.stringify(result) + '\n', 'utf-8');
  }

  return results;
}

function readRows(outputPath: string): ClassifiedPrompt[] {
  if (!existsSync(outputPath)) return [];
  return readFileSync(outputPath, 'utf-8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line) as ClassifiedPrompt];
    } catch {
      return []; // half a line from an interrupted run: its prompt is classified again
    }
  });
}

async function main() {
  const resume = process.argv.includes('--resume');

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error('OPENROUTER_API_KEY environment variable is required');
    process.exit(1);
  }

  const inputPath = resolve(process.cwd(), 'data', 'prompts-extracted.jsonl');
  const outputPath = resolve(process.cwd(), 'data', 'prompts-classified.jsonl');

  if (!existsSync(inputPath)) {
    console.error(`Input file not found: ${inputPath}`);
    console.error('Run extract-prompts.ts first.');
    process.exit(1);
  }

  // Read all extracted prompts
  const rawLines = readFileSync(inputPath, 'utf-8').split('\n').filter(Boolean);
  const allPrompts: ExtractedPrompt[] = rawLines.map((line) => JSON.parse(line) as ExtractedPrompt);

  console.log(`Loaded ${allPrompts.length} prompts from ${inputPath}`);

  // Handle resume
  let promptsToClassify = allPrompts;
  if (resume) {
    const { keep, todo } = planResume(allPrompts, readRows(outputPath));
    promptsToClassify = todo;
    console.log(`Resuming: keeping ${keep.length} rows, classifying what is missing or failed`);
    // Through a temporary file, so an interruption never costs the rows that are already paid for.
    writeFileSync(`${outputPath}.tmp`, keep.map((row) => JSON.stringify(row) + '\n').join(''), 'utf-8');
    renameSync(`${outputPath}.tmp`, outputPath);
  } else {
    // Truncate output file
    writeFileSync(outputPath, '', 'utf-8');
  }

  console.log(`Classifying ${promptsToClassify.length} prompts using ${MODEL}`);
  console.log(`Concurrency: ${BATCH_CONCURRENCY}`);

  const client = createOpenAIClient({
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey,
  });

  let processed = 0;
  const startTime = Date.now();

  for (let i = 0; i < promptsToClassify.length; i += BATCH_CONCURRENCY) {
    const batch = promptsToClassify.slice(i, i + BATCH_CONCURRENCY);
    await processBatch(client, batch, outputPath);
    processed += batch.length;

    if (processed % PROGRESS_INTERVAL === 0 || processed === promptsToClassify.length) {
      const elapsed = (Date.now() - startTime) / 1000;
      const rate = processed / elapsed;
      const remaining = promptsToClassify.length - processed;
      const eta = remaining / rate;
      console.log(
        `Progress: ${processed}/${promptsToClassify.length} ` +
        `(${((processed / promptsToClassify.length) * 100).toFixed(1)}%) ` +
        `| ${rate.toFixed(1)} prompts/s | ETA: ${eta.toFixed(0)}s`
      );
    }
  }

  const rows = readRows(outputPath);
  const failed = rows.filter((row) => !isClassified(row)).length;
  console.log(`\nDone. Total classified: ${rows.length - failed}`);
  if (failed > 0) console.log(`Failed: ${failed}. Run again with --resume to retry them.`);
  console.log(`Output: ${outputPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
