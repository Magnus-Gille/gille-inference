/**
 * INFER-685: requests a Loom entry would answer without honouring what the caller asked for.
 *
 * loom-serve passes `response_format`, `stop` and `tool_choice` to the package's chat program and
 * documents that a program which does not read them ignores them. The stock Qwen 4 package reads only
 * the sampling fields, the thinking controls and `tool_choice: "none"`. A caller that asked for JSON
 * under a schema would therefore get ordinary text with HTTP 200, so the gateway refuses such a request
 * for a Loom entry with an error that names the field. A request that names no model gets a loaded Loom
 * entry only when that entry can honour every field of it (loomCanServe), and never causes one to load.
 *
 * Not refused, because they tune an answer rather than promise its form: `min_p` and the penalties
 * (ignored by this package; see src/homeserver/README.md).
 *
 * INFER-694, INFER-701: our changed package enforces an output constraint that it takes compiled, in
 * `constraint`. The gateway then compiles `response_format`, or `tools` when `tool_choice` demands a
 * call, and sets that field itself. It does so only while the roster's attestation says that this
 * package is served (loomConstraintIds): the stock package ignores the field without an error.
 */

import { createHash } from "node:crypto";

import { compileResponseFormat, UnsupportedSchemaError, type JsonValue, type ResponseFormat } from "./json-constraint.js";
import { readAttestedManifest } from "./grant-only-models.js";
import { compileToolChoice, type FunctionTool, type ToolChoice } from "./tool-call-constraint.js";

/** Served ids whose engine is Loom. Update together with the roster. */
export const LOOM_MODEL_IDS: ReadonlySet<string> = new Set(["qwen4-35b-a3b-loom"]);

/**
 * Package manifests whose programs enforce JSON formats and forced tool calls, by sha256:
 * deploy/canary/loom/qwen4-35b-a3b-ud-q4-k-xl-tools-sdk-0.3.0.json, and the same package with the repaired
 * server (INFER-745, …-tools-prefix-sdk-0.3.0.json). A new package gets its own line after its own
 * measurement. The tables in json-constraint.ts and tool-call-constraint.ts must match it.
 */
export const LOOM_CONSTRAINT_MANIFESTS: ReadonlySet<string> = new Set([
  "6a12716d98d2fc8a634c99d99dd64cb9f521e26d1815c18cfe1eadc28fa2366b",
  "00280e852cfabbe8b494c2571907bbfc775a0c25698f491ecb795b51a626941a",
]);

const NONE: ReadonlySet<string> = new Set<string>();

/** `model` when the package served for it now enforces constraints, otherwise nothing. */
export function loomConstraintIds(
  cfg: { modelAttestationDir?: string; modelAttestationOwnerUid?: number }, model: string | null | undefined,
): ReadonlySet<string> {
  if (model === null || model === undefined || !LOOM_MODEL_IDS.has(model)) return NONE;
  const manifest = readAttestedManifest(cfg.modelAttestationDir ?? "", model, cfg.modelAttestationOwnerUid ?? 0);
  return manifest !== null && LOOM_CONSTRAINT_MANIFESTS.has(manifest) ? new Set([model]) : NONE;
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** 1e400 parses to Infinity, which would be written, and so cached, as null. */
function finite(_key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) throw new UnsupportedSchemaError("a number is too large");
  return value;
}

const COMPILED_LIMIT = 32;
/** Keyed by digest: a format or a list of tools can be megabytes long. */
const compiled = new Map<string, string | UnsupportedSchemaError>();

/** The base64 table for a format or a forced call, or its refusal; repeated requests reuse either. */
function constraintFor(source: { format: ResponseFormat } | { choice: ToolChoice }): string {
  let key: string;
  try {
    key = createHash("sha256").update(JSON.stringify(source, finite)).digest("hex");
  } catch (error) {
    if (error instanceof RangeError) throw new UnsupportedSchemaError("the schema is nested too deeply");
    throw error;
  }
  let table = compiled.get(key);
  if (table === undefined) {
    try {
      const constraint = "format" in source ? compileResponseFormat(source.format)! : compileToolChoice(source.choice);
      table = Buffer.from(constraint.table).toString("base64");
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

/** The llama.cpp entry of the same model: it takes what the Loom entry refuses. */
const LOOM_RESERVE = "qwen4-35b-a3b";

export interface LoomRefusal {
  param: string;
  message: string;
}

/** Whether `tool_choice` demands a call. */
function forcesCall(choice: unknown): boolean {
  return choice === "required"
    || (typeof choice === "object" && choice !== null && (choice as { type?: unknown }).type === "function");
}

/** Compiles the call that `tool_choice` demands into `constraint`, or says why it cannot be enforced. */
function prepareToolChoice(model: string, body: Record<string, unknown>): LoomRefusal | null {
  const refuse = (param: string, message: string): LoomRefusal => ({ param, message });
  const entries = body["tools"];
  if (!Array.isArray(entries) || entries.length === 0) return refuse("tools", "'tool_choice' demands a call, but 'tools' is empty.");
  const tools: FunctionTool[] = [];
  const names = new Set<string>();
  for (const entry of entries as Array<{ type?: unknown; function?: { name?: unknown; parameters?: unknown; strict?: unknown } | null } | null>) {
    const name = entry?.function?.name;
    if (entry?.type !== "function" || typeof name !== "string") return refuse("tools", `'${model}' can only be made to call tools of type 'function'.`);
    // The package has the same rule.
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) return refuse("tools", "A tool name must be 1 to 128 letters, digits, '_', '-' or '.'.");
    if (names.has(name)) return refuse("tools", `The tool '${name}' is listed twice.`);
    names.add(name);
    const { parameters, strict } = entry.function!;
    tools.push({ name, strict: strict === true, ...(parameters !== undefined && parameters !== null ? { parameters: parameters as JsonValue } : {}) });
  }
  const choice = body["tool_choice"] as "required" | { function?: { name?: unknown } | null };
  let choices = tools;
  if (choice !== "required") {
    choices = tools.filter((tool) => tool.name === choice.function?.name);
    if (choices.length === 0) return refuse("tool_choice", "'tool_choice' names a function that is not in 'tools'.");
  }
  try {
    body["constraint"] = constraintFor({ choice: { tools: choices, parallel: choice === "required" && body["parallel_tool_calls"] !== false } });
  } catch (error) {
    if (!(error instanceof UnsupportedSchemaError)) throw error;
    return refuse("tools", `'${model}' cannot enforce this call: ${error.message}`);
  }
  return null;
}

/**
 * Prepares a chat request for a Loom entry, or says why it cannot be served as asked. A JSON format
 * or a forced tool call is compiled into `constraint` where the package enforces it. A caller never
 * supplies `constraint`.
 */
export function prepareLoomRequest(
  model: string | null, body: Record<string, unknown>,
  constrainedIds: ReadonlySet<string> = NONE,
  toolChoiceIds: ReadonlySet<string> = NONE,
): LoomRefusal | null {
  if (model === null || !LOOM_MODEL_IDS.has(model)) return null;
  if (body["constraint"] !== undefined) {
    return { param: "constraint", message: "'constraint' is set by the gateway. Send 'response_format' or 'tool_choice' instead." };
  }
  const format = body["response_format"] as { type?: unknown; json_schema?: { schema?: unknown } | null } | null | undefined;
  const enforce = constrainedIds.has(model) && present(format) && format!.type !== "text";
  const forced = toolChoiceIds.has(model) && forcesCall(body["tool_choice"]);
  if (enforce && forced) {
    return { param: "response_format", message: `'${model}' cannot combine a JSON 'response_format' with a forced tool call. Leave one of them out.` };
  }
  const ignored = unsupportedLoomField(model, {
    ...body, ...(enforce ? { response_format: undefined } : {}), ...(forced ? { tool_choice: undefined } : {}),
  });
  if (ignored !== null) return { param: ignored, message: unsupportedLoomMessage(model, ignored) };
  if (!enforce) {
    // The constrained package refuses any other spelling of "no format".
    if ((constrainedIds.has(model) || toolChoiceIds.has(model)) && format !== undefined && format !== null) body["response_format"] = { type: "text" };
    return forced ? prepareToolChoice(model, body) : null;
  }
  const refuse = (message: string): LoomRefusal => ({ param: "response_format", message });
  if (Array.isArray(body["tools"]) && body["tools"].length > 0) {
    return refuse(`'${model}' cannot combine a JSON 'response_format' with 'tools'. Leave one of them out.`);
  }
  if (format!.type !== "json_object" && (format!.type !== "json_schema" || format!.json_schema?.schema === undefined)) {
    return refuse("'response_format' must be text, json_object, or json_schema with a schema.");
  }
  try {
    body["constraint"] = constraintFor({ format: format as ResponseFormat });
  } catch (error) {
    if (!(error instanceof UnsupportedSchemaError)) throw error;
    return refuse(`'${model}' cannot enforce this schema: ${error.message}. Simplify it, or try '${LOOM_RESERVE}', which supports other schema rules.`);
  }
  return null;
}

/**
 * Chat fields that the gateway or the pinned package handles, or that prepareLoomRequest judges. A field
 * not listed here is ignored by the package (`min_p`, `logprobs`, `reasoning_budget_tokens`) or not needed.
 */
const LOOM_READ_FIELDS: ReadonlySet<string> = new Set([
  "model", "node", "messages", "n", "user", "stream", "stream_options", "max_tokens", "maxTokens", "max_completion_tokens",
  "temperature", "top_p", "top_k", "seed", "chat_template_kwargs", "reasoning_effort",
  "tools", "tool_choice", "parallel_tool_calls", "response_format",
  "stop", "grammar", "json_schema", "function_call", "constraint",
]);
const LOOM_READ_TEMPLATE_FIELDS: ReadonlySet<string> = new Set(["enable_thinking", "preserve_thinking", "reasoning_effort"]);

/** The package's effort levels. Names on the same level are the same setting; level 0 is no thinking. */
const LOOM_EFFORT_LEVELS: ReadonlyMap<unknown, number> = new Map([
  ["off", 0], ["none", 0], ["minimal", 1], ["low", 1], ["medium", 2], ["high", 2], ["xhigh", 3], ["max", 3],
]);

/** Whether the package accepts the values of the sampling and thinking fields. Null counts as absent. */
function acceptedValues(body: Record<string, unknown>, template: Record<string, unknown>): boolean {
  const number = (field: string, valid: (value: number) => boolean): boolean => {
    const value = body[field] ?? null;
    return value === null || (typeof value === "number" && valid(value));
  };
  if (!number("temperature", (v) => v >= 0) || !number("top_p", (v) => v > 0 && v <= 1)) return false;
  // llama.cpp takes a negative top_k as "off"; the package rejects it.
  if (!number("top_k", (v) => Number.isInteger(v) && v >= 0 && v <= 2147483647) || !number("seed", Number.isSafeInteger)) return false;
  const thinking = template["enable_thinking"] ?? null;
  if ([thinking, template["preserve_thinking"] ?? null].some((v) => v !== null && typeof v !== "boolean")) return false;
  const efforts = [body["reasoning_effort"], template["reasoning_effort"]].filter((v) => v !== undefined && v !== null);
  const levels = new Set(efforts.map((v) => LOOM_EFFORT_LEVELS.get(v)));
  if (levels.has(undefined) || levels.size > 1) return false;
  const [level] = levels;
  return level === undefined || thinking === null || thinking === level > 0;
}

function onlyReadFields(body: Record<string, unknown>): boolean {
  for (const [field, value] of Object.entries(body)) {
    if (value === undefined || value === null || (field === "min_p" && value === 0)) continue;
    if (!LOOM_READ_FIELDS.has(field)) return false;
  }
  const sent = body["chat_template_kwargs"] ?? {};
  if (typeof sent !== "object" || Array.isArray(sent)) return false;
  const template = sent as Record<string, unknown>;
  if (Object.keys(template).some((key) => !LOOM_READ_TEMPLATE_FIELDS.has(key)) || !acceptedValues(body, template)) return false;
  // One call at most is enforced only for a call that is demanded.
  return body["parallel_tool_calls"] !== false || forcesCall(body["tool_choice"]);
}

/**
 * Whether a loaded Loom entry can honour every field of a request that names no model. Stricter than
 * prepareLoomRequest, which lets tuning fields through for a caller that chose Loom. Leaves `body` unchanged.
 */
export function loomCanServe(
  cfg: Parameters<typeof loomConstraintIds>[0], model: string, body: Record<string, unknown>,
): boolean {
  const enforcing = loomConstraintIds(cfg, model);
  return onlyReadFields(body) && prepareLoomRequest(model, { ...body }, enforcing, enforcing) === null;
}

/**
 * What a delegated call sends for `format`. Other engines take the format as it is. A Loom entry gets
 * it with its table. Where it cannot be enforced, a format that only the task type implied is left out,
 * and one that the caller asked for is an error.
 */
export function delegatedFormat<Format>(
  cfg: Parameters<typeof loomConstraintIds>[0], model: string, format: Format | undefined, explicit: boolean,
): { responseFormat?: Format; constraint?: string } {
  if (format === undefined) return {};
  if (!LOOM_MODEL_IDS.has(model)) return { responseFormat: format };
  const body: Record<string, unknown> = { response_format: format };
  const refusal = prepareLoomRequest(model, body, loomConstraintIds(cfg, model));
  if (refusal === null) return { responseFormat: format, ...(body["constraint"] === undefined ? {} : { constraint: body["constraint"] as string }) };
  if (explicit) throw new Error(refusal.message);
  return {};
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
    : `Use '${LOOM_RESERVE}' for this request, or leave the field out.`;
  return `'${model}' runs on an engine that ignores '${field}'. ${advice}`;
}
