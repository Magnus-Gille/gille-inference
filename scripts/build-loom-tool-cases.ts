/**
 * Writes deploy/canary/loom/tool-cases.json: the canary suite's forced tool calls with their compiled
 * constraints (INFER-701). The suite talks to loom-serve without the gateway, so each request is
 * prepared here by the gateway's own code. Run it after every change to src/homeserver/tool-call-constraint.ts
 * or loom-request-guard.ts; a test fails while the file is out of date.
 *
 * Usage: npx tsx scripts/build-loom-tool-cases.ts
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "../src/homeserver/json-constraint.js";
import { prepareLoomRequest } from "../src/homeserver/loom-request-guard.js";

export const TOOL_CASES_PATH = "deploy/canary/loom/tool-cases.json";
export const ATEM15_TOOL_CASES_PATH = "deploy/canary/loom/tool-cases-atem15.json";
const MODEL = "qwen4-35b-a3b-loom";
const ATEM15_MODEL = "muse-glimmer-1.5-30b-thinkingless-loom";

type Properties = { [key: string]: JsonValue };
const text: JsonValue = { type: "string" };
const integer: JsonValue = { type: "integer" };
const object = (properties: Properties, optional: string[] = []): JsonValue => ({
  type: "object", properties, required: Object.keys(properties).filter((name) => !optional.includes(name)), additionalProperties: false,
});
const tool = (name: string, description: string, parameters: JsonValue, strict = false) => ({
  type: "function", function: { name, description, parameters, ...(strict ? { strict } : {}) },
});

const weather = tool("get_weather", "Current weather in one city.", object({ city: text, unit: { type: "string", enum: ["celsius", "fahrenheit"] } }, ["unit"]));
const search = tool("search_web", "Searches the web.", object({ query: text, max_results: integer }, ["max_results"]));
const order = tool("create_order", "Creates an order in the shop.", object({
  customer: object({ name: text, city: text }), priority: { type: "string", enum: ["low", "normal", "high"] }, gift: { type: "boolean" },
  lines: { type: "array", minItems: 1, maxItems: 5, items: object({ article: text, quantity: integer }) },
}), true);
const edit = tool("write_file", "Writes a text file.", object({ path: text, content: text }));
const areas = ["calendar", "mail", "invoice", "customer", "ticket", "sensor", "backup", "report"];
const many = areas.flatMap((area) => ["list", "read", "create", "delete"].map((verb) =>
  tool(`${verb}_${area}`, `Tool to ${verb} a ${area}.`, object({ id: text, note: text, limit: integer }, ["note", "limit"]))));

const CASES: Array<{ name: string; prompt: string; request: Record<string, unknown> }> = [
  { name: "required", prompt: "What is the weather in Umeå right now?", request: { tools: [weather, search], tool_choice: "required" } },
  // The model would rather answer this one in plain text.
  { name: "reluctant", prompt: "Hi! Thanks for your help yesterday.", request: { tools: [weather, search], tool_choice: "required" } },
  {
    name: "named", prompt: "What is the weather in Umeå right now?",
    request: { tools: [weather, search], tool_choice: { type: "function", function: { name: "search_web" } } },
  },
  {
    name: "strict", prompt: "Åsa in Kiruna wants two hammers and a box of nails as a gift, and it is urgent. Create the order.",
    request: { tools: [order], tool_choice: { type: "function", function: { name: "create_order" } } },
  },
  { name: "several", prompt: "Get the weather in Oslo and in Helsinki. Call the tool once for each city.", request: { tools: [weather], tool_choice: "required" } },
  {
    name: "single", prompt: "Get the weather in Oslo and in Helsinki.",
    request: { tools: [weather], tool_choice: "required", parallel_tool_calls: false },
  },
  {
    name: "code", prompt: "Write hello.html: a page with a heading, a paragraph containing <b>bold</b> text, and a script that logs \"a < b\".",
    request: { tools: [edit], tool_choice: "required" },
  },
  { name: "many", prompt: "Show me what is in ticket T-1042.", request: { tools: many, tool_choice: "required" } },
];

export function buildToolCases(model = MODEL): string {
  const cases = CASES.map(({ name, prompt, request }) => {
    const body: Record<string, unknown> = structuredClone(request);
    const refusal = prepareLoomRequest(model, body, new Set(), new Set([model]));
    if (refusal !== null) throw new Error(`${name}: ${refusal.message}`);
    const { constraint, ...sent } = body;
    return { name, prompt, request: sent, constraint };
  });
  return `${JSON.stringify(cases, null, 1)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(TOOL_CASES_PATH, buildToolCases(MODEL));
  writeFileSync(ATEM15_TOOL_CASES_PATH, buildToolCases(ATEM15_MODEL));
}
