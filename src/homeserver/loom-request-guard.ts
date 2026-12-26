/**
 * INFER-685: requests a Loom entry would answer without honouring what the caller asked for.
 *
 * loom-serve passes `response_format`, `stop` and `tool_choice` to the package's chat program and
 * documents that a program which does not read them ignores them. The pinned Qwen 4 package reads only
 * the sampling fields, the thinking controls and `tool_choice: "none"`. A caller that asked for JSON
 * under a schema would therefore get ordinary text with HTTP 200. llama.cpp enforces all three, so the
 * gateway refuses such a request for a Loom entry with a 400 that names the field.
 *
 * Not refused, because they tune an answer rather than promise its form: `min_p` and the penalties
 * (ignored by this package; see src/homeserver/README.md).
 */

/** Served ids whose engine is Loom. Update together with the roster. */
export const LOOM_MODEL_IDS: ReadonlySet<string> = new Set(["qwen4-35b-a3b-loom"]);

/** The first field this request relies on that the Loom entry would ignore, or null. */
export function unsupportedLoomField(model: string | null, body: Record<string, unknown>): string | null {
  if (model === null || !LOOM_MODEL_IDS.has(model)) return null;
  const format = body["response_format"];
  if (format !== undefined && format !== null && (format as { type?: unknown }).type !== "text") return "response_format";
  const stop = body["stop"];
  if (stop !== undefined && stop !== null && !(Array.isArray(stop) && stop.length === 0) && stop !== "") return "stop";
  const choice = body["tool_choice"];
  if (choice !== undefined && choice !== null && choice !== "auto" && choice !== "none") return "tool_choice";
  return null;
}

export function unsupportedLoomMessage(model: string, field: string): string {
  return `'${model}' runs on an engine that ignores '${field}'. Use a llama.cpp model such as 'qwen4-35b-a3b' for this request, or leave the field out.`;
}
