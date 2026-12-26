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
 *
 * INFER-694: a package that enforces an output constraint takes it compiled, in `constraint`. For the
 * ids in LOOM_CONSTRAINED_MODEL_IDS the gateway compiles `response_format` and sets that field itself.
 */

import { createHash } from "node:crypto";

import { compileResponseFormat, UnsupportedSchemaError, type ResponseFormat } from "./json-constraint.js";

/** Served ids whose engine is Loom. Update together with the roster. */
export const LOOM_MODEL_IDS: ReadonlySet<string> = new Set(["qwen4-35b-a3b-loom"]);

/**
 * Loom ids whose installed package enforces `constraint` (INFER-693). Empty until such a package is
 * live: the stock package ignores the field, so an id listed too early would lose the guarantee.
 */
export const LOOM_CONSTRAINED_MODEL_IDS: ReadonlySet<string> = new Set<string>();

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** 1e400 parses to Infinity, which would be written, and so cached, as null. */
function finite(_key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) throw new UnsupportedSchemaError("a number is too large");
  return value;
}

const COMPILED_LIMIT = 32;
/** Keyed by digest: a format can be megabytes long. */
const compiled = new Map<string, string | UnsupportedSchemaError>();

/** The base64 table for a format, or its refusal; repeated formats reuse either. */
function constraintFor(format: ResponseFormat): string {
  let key: string;
  try {
    key = createHash("sha256").update(JSON.stringify(format, finite)).digest("hex");
  } catch (error) {
    if (error instanceof RangeError) throw new UnsupportedSchemaError("the schema is nested too deeply");
    throw error;
  }
  let table = compiled.get(key);
  if (table === undefined) {
    try {
      table = Buffer.from(compileResponseFormat(format)!.table).toString("base64");
    } catch (error) {
      if (!(error instanceof UnsupportedSchemaError)) throw error;
      table = error;
    }
    if (compiled.size >= COMPILED_LIMIT) compiled.delete(compiled.keys().next().value!);
    compiled.set(key, table);
  }
  if (table instanceof UnsupportedSchemaError) throw table;
  return table;
}

export interface LoomRefusal {
  param: string;
  message: string;
}

/**
 * Prepares a chat request for a Loom entry, or says why it cannot be served as asked. A JSON format is
 * compiled into `constraint` where the package enforces it. A caller never supplies `constraint`.
 */
export function prepareLoomRequest(
  model: string | null, body: Record<string, unknown>,
  constrainedIds: ReadonlySet<string> = LOOM_CONSTRAINED_MODEL_IDS,
): LoomRefusal | null {
  if (model === null || !LOOM_MODEL_IDS.has(model)) return null;
  if (body["constraint"] !== undefined) {
    return { param: "constraint", message: "'constraint' is set by the gateway. Send 'response_format' instead." };
  }
  const format = body["response_format"] as { type?: unknown; json_schema?: { schema?: unknown } | null } | null | undefined;
  const enforce = constrainedIds.has(model) && present(format) && format!.type !== "text";
  const ignored = unsupportedLoomField(model, enforce ? { ...body, response_format: undefined } : body);
  if (ignored !== null) return { param: ignored, message: unsupportedLoomMessage(model, ignored) };
  if (!enforce) {
    // The constrained package refuses any other spelling of "no format".
    if (constrainedIds.has(model) && format !== undefined && format !== null) body["response_format"] = { type: "text" };
    return null;
  }
  const refuse = (message: string): LoomRefusal => ({ param: "response_format", message });
  if (Array.isArray(body["tools"]) && body["tools"].length > 0) {
    return refuse(`'${model}' cannot combine a JSON 'response_format' with 'tools'. Leave one of them out.`);
  }
  if (format!.type !== "json_object" && (format!.type !== "json_schema" || format!.json_schema?.schema === undefined)) {
    return refuse("'response_format' must be text, json_object, or json_schema with a schema.");
  }
  try {
    body["constraint"] = constraintFor(format as ResponseFormat);
  } catch (error) {
    if (!(error instanceof UnsupportedSchemaError)) throw error;
    return refuse(`'${model}' cannot enforce this schema: ${error.message}`);
  }
  return null;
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
