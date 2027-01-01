/**
 * INFER-807: `submit_batch {template}`. A caller whose own model has to write out every argument
 * sends the inputs and the shared fields once, and the gateway expands them to ordinary job tasks.
 * Expansion only: every task is then validated, authorized and run exactly like a listed one.
 */
const PLACEHOLDER = "{{input}}";
export const ASK_JOB_TEMPLATE_MAX_MODELS = 8;
/** Expanded prompts are checked against this before any is built: inputs × prompt multiplies fast. */
export const ASK_JOB_TEMPLATE_MAX_CHARS = 8_000_000;

export type AskJobTemplateResult =
  | { ok: true; tasks: Record<string, unknown>[] }
  | { ok: false; message: string };

const refuse = (message: string): AskJobTemplateResult => ({ ok: false, message: `template: ${message}` });
const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item !== "");

/**
 * Tasks in the order model by model, all inputs of one before the next, so a job over models that
 * do not fit in memory together swaps once per model. Task index = model index × inputs + input index.
 */
export function expandAskJobTemplate(template: unknown, maxTasks: number): AskJobTemplateResult {
  if (typeof template !== "object" || template === null || Array.isArray(template)) return refuse("must be an object.");
  const { models, inputs, prompt = PLACEHOLDER, ...shared } = template as Record<string, unknown>;
  for (const field of ["model", "files", "content_capture"]) {
    if (field in shared) {
      return refuse(field === "model" ? "use 'models', a list." : field === "files"
        ? "'files' attachments are not available in asynchronous jobs." : "set content_capture on the job, not in the template.");
    }
  }
  if (!isTextList(models) || models.length > ASK_JOB_TEMPLATE_MAX_MODELS || new Set(models).size !== models.length) {
    return refuse(`'models' must be 1–${ASK_JOB_TEMPLATE_MAX_MODELS} different model ids.`);
  }
  if (!isTextList(inputs)) return refuse("'inputs' must be a non-empty array of non-empty strings.");
  const count = models.length * inputs.length;
  if (count > maxTasks) return refuse(`${models.length} models × ${inputs.length} inputs is ${count} tasks; the limit is ${maxTasks}.`);
  if (typeof prompt !== "string" || !prompt.includes(PLACEHOLDER)) return refuse(`'prompt' must be a string that contains ${PLACEHOLDER}.`);
  // split/join, not replace(): an input may hold "$&" or the placeholder itself.
  const parts = prompt.split(PLACEHOLDER);
  const fixedChars = prompt.length - (parts.length - 1) * PLACEHOLDER.length;
  const chars = inputs.reduce((sum, input) => sum + fixedChars + (parts.length - 1) * input.length, 0) * models.length;
  if (chars > ASK_JOB_TEMPLATE_MAX_CHARS) return refuse(`the expanded prompts are ${chars} characters; the limit is ${ASK_JOB_TEMPLATE_MAX_CHARS}.`);
  const prompts = inputs.map((input) => parts.join(input));
  return { ok: true, tasks: models.flatMap((model) => prompts.map((text) => ({ ...shared, model, prompt: text }))) };
}
