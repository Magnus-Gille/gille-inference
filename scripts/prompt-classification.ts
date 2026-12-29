/** The row format that classify-prompts.ts writes and analyze-prompts.ts reads. */

export interface ExtractedPrompt {
  project: string;
  prompt: string;
  char_count: number;
  session_id: string;
}

export interface Classification {
  category: 'coding' | 'debugging' | 'architecture' | 'documentation' | 'question' | 'admin' | 'data-analysis' | 'communication' | 'other';
  complexity: 'trivial' | 'simple' | 'moderate' | 'complex';
  min_model_tier: 'edge' | 'local-small' | 'local-large' | 'frontier';
  reasoning: string;
}

export type ClassifiedPrompt = ExtractedPrompt &
  ({ classification: Classification } | { classification: null; error: string });

export type SuccessfulPrompt = ExtractedPrompt & { classification: Classification };

/** Files from before INFER-741 hold failures as `other` / `simple` / `local-small` with this reason. */
const OLD_FAILURE_REASON = 'classification failed';

export function isClassified(row: ClassifiedPrompt): row is SuccessfulPrompt {
  return row.classification != null && row.classification.reasoning !== OLD_FAILURE_REASON;
}

const keyOf = (row: ExtractedPrompt): string => JSON.stringify([row.session_id, row.prompt]);

/**
 * Splits a resumed run into the rows to keep and the prompts to classify, so that the output ends
 * up with one row per extracted prompt. The same text can occur twice in a session: each occurrence
 * takes one row. A classified row whose prompt is no longer in the input is kept, since it cannot be
 * made again; a failed one is dropped, since nothing can retry it.
 */
export function planResume(
  prompts: ExtractedPrompt[],
  rows: ClassifiedPrompt[]
): { keep: ClassifiedPrompt[]; todo: ExtractedPrompt[] } {
  const wanted = new Map<string, number>();
  for (const prompt of prompts) wanted.set(keyOf(prompt), (wanted.get(keyOf(prompt)) ?? 0) + 1);

  const kept = new Map<string, number>();
  const keep = rows.filter((row) => {
    const key = keyOf(row);
    const count = wanted.get(key);
    if (!isClassified(row)) return false;
    if (count === undefined) return true;
    if ((kept.get(key) ?? 0) >= count) return false;
    kept.set(key, (kept.get(key) ?? 0) + 1);
    return true;
  });

  const todo = prompts.filter((prompt) => {
    const key = keyOf(prompt);
    const left = kept.get(key) ?? 0;
    if (left > 0) kept.set(key, left - 1);
    return left === 0;
  });
  return { keep, todo };
}
