// Adds the compiled constraint to an OpenAI chat request for the changed package.
//
// The package reads only `constraint`. It does not compile `response_format` or
// `tool_choice` itself, so a client or a proxy has to do that before sending.

import { compileResponseFormat, UnsupportedSchemaError, type JsonValue, type ResponseFormat } from "./json-constraint.js";
import { compileToolChoice, type FunctionTool } from "./tool-call-constraint.js";

/** Glimmer 1.5 writes tool calls and channel markers in another way than Qwen 4. */
const SYNTAX = "atem15";

type Request = { [key: string]: unknown };

const base64 = (table: Uint8Array): string => Buffer.from(table).toString("base64");

/** Returns the request to send. Throws UnsupportedSchemaError when it cannot be enforced. */
export function prepareRequest(request: Request): Request {
  const body = { ...request };
  const format = body["response_format"] as ResponseFormat | null | undefined;
  const choice = body["tool_choice"] as string | { type?: string; function?: { name?: string } } | null | undefined;
  const wantsJson = format !== undefined && format !== null && format.type !== "text";
  const forcesCall = choice === "required" || (typeof choice === "object" && choice !== null && choice.type === "function");
  const tools = (body["tools"] ?? []) as Array<{ type?: string; function?: { name?: string; parameters?: JsonValue; strict?: boolean } }>;

  if (body["constraint"] !== undefined) throw new UnsupportedSchemaError("the request already has a constraint");
  if (wantsJson && (forcesCall || tools.length > 0)) {
    throw new UnsupportedSchemaError("a JSON response_format cannot be combined with tools");
  }
  if (wantsJson) {
    if (format.type !== "json_object" && (format.type !== "json_schema" || format.json_schema?.schema === undefined)) {
      throw new UnsupportedSchemaError("response_format must be text, json_object, or json_schema with a schema");
    }
    body["constraint"] = base64(compileResponseFormat(format, SYNTAX)!.table);
    return body;
  }
  // The package refuses every other spelling of "no format".
  if (format !== undefined) body["response_format"] = { type: "text" };
  if (!forcesCall) return body;

  const names = new Set<string>();
  const offered = tools.map((tool): FunctionTool => {
    const { name, parameters, strict } = tool.function ?? {};
    if (tool.type !== "function" || name === undefined || !/^[A-Za-z0-9_.-]{1,128}$/.test(name) || names.has(name)) {
      throw new UnsupportedSchemaError("every tool needs type 'function' and its own name of 1 to 128 letters, digits, '_', '-' or '.'");
    }
    names.add(name);
    return { name, strict: strict === true, ...(parameters !== undefined && parameters !== null ? { parameters } : {}) };
  });
  const allowed = choice === "required" ? offered : offered.filter(({ name }) => name === (choice as { function?: { name?: string } }).function?.name);
  if (allowed.length === 0) throw new UnsupportedSchemaError("tool_choice demands a tool that is not in tools");
  body["constraint"] = base64(compileToolChoice({
    tools: allowed, parallel: choice === "required" && body["parallel_tool_calls"] !== false, syntax: SYNTAX,
  }).table);
  return body;
}
