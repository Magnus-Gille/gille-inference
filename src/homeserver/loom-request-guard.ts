/**
 * INFER-685: requests a Loom entry would answer without honouring what the caller asked for.
 *
 * loom-serve passes `response_format`, `stop` and `tool_choice` to the package's chat program and
 * documents that a program which does not read them ignores them. The pinned Qwen 4 package reads only
 * the sampling fields, the thinking controls and `tool_choice: "none"`. A caller that asked for JSON
 * under a schema would therefore get ordinary text with HTTP 200, so the gateway refuses such a request
 * for a Loom entry with an error that names the field. The model is also never picked for a request
 * that names none.
 *
 * Not refused, because they tune an answer rather than promise its form: `min_p` and the penalties
 * (ignored by this package; see src/homeserver/README.md).
 */

/** Served ids whose engine is Loom. Update together with the roster. */
export const LOOM_MODEL_IDS: ReadonlySet<string> = new Set(["qwen4-35b-a3b-loom"]);

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** The first field this request relies on that the Loom entry would ignore, or null. */
export function unsupportedLoomField(model: string | null, body: Record<string, unknown>): string | null {
  if (model === null || !LOOM_MODEL_IDS.has(model)) return null;
  const format = body["response_format"];
  if (present(format) && (format as { type?: unknown }).type !== "text") return "response_format";
  for (const field of ["json_schema", "grammar"]) if (present(body[field])) return field;
  const stop = body["stop"];
  if (Array.isArray(stop) ? stop.some(present) : present(stop)) return "stop";
  for (const field of ["tool_choice", "function_call"]) {
    const choice = body[field];
    if (present(choice) && choice !== "auto" && choice !== "none") return field;
  }
  return null;
}

export function unsupportedLoomMessage(model: string, field: string): string {
  const advice = /tool_choice|function_call/.test(field)
    ? "Leave the field out; the model then decides itself whether to call a tool."
    : "Use 'qwen4-35b-a3b' for this request, or leave the field out.";
  return `'${model}' runs on an engine that ignores '${field}'. ${advice}`;
}
