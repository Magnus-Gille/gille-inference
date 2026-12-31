/**
 * Writes deploy/canary/loom/json-cases.json and json-cases-atem15.json (Glimmer 1.5): the canary suite's JSON cases with their compiled
 * constraints (INFER-693). The suite talks to loom-serve without the gateway, so it needs the table
 * the gateway would send. Run it after every change to src/homeserver/json-constraint.ts; a test
 * fails while the file is out of date.
 *
 * Usage: npx tsx scripts/build-loom-json-cases.ts
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compileResponseFormat, type JsonValue, type ResponseFormat } from "../src/homeserver/json-constraint.js";

export const CASES_PATH = "deploy/canary/loom/json-cases.json";
export const ATEM15_CASES_PATH = "deploy/canary/loom/json-cases-atem15.json";

const text: JsonValue = { type: "string" };
const integer: JsonValue = { type: "integer" };
const number: JsonValue = { type: "number" };
const object = (properties: { [key: string]: JsonValue }, optional: string[] = []): JsonValue => ({
  type: "object", properties, required: Object.keys(properties).filter((name) => !optional.includes(name)), additionalProperties: false,
});

const SCHEMAS: Array<{ name: string; prompt: string; schema: JsonValue | null }> = [
  { name: "object", schema: null, prompt: "Describe the planet Mars as a JSON object with a few fields of your choice." },
  {
    name: "person", schema: object({ name: { type: "string", minLength: 1, maxLength: 60 }, age: integer, role: { enum: ["engineer", "nurse", "teacher"] }, email: { type: ["string", "null"] } }, ["email"]),
    prompt: "Extract the person: \"Åsa Lindqvist, 41, has taught maths at a school in Umeå for ten years.\"",
  },
  {
    name: "invoice", prompt: "Invent a plausible invoice from a Swedish hardware store with three lines and fill in every field.",
    schema: object({
      invoice_number: text, issue_date: text, due_date: text, currency: { enum: ["SEK", "EUR", "USD"] }, seller_name: text,
      seller_street: text, seller_city: text, seller_country: text, buyer_name: text, buyer_street: text, buyer_city: text,
      buyer_country: text, payment_terms_days: integer, reference: { type: ["string", "null"] }, net_total: number,
      vat_rate: number, vat_total: number, gross_total: number, paid: { type: "boolean" },
      lines: { type: "array", minItems: 1, maxItems: 5, items: object({ description: text, quantity: integer, unit_price: number }) },
    }),
  },
  {
    name: "tree", prompt: "Give the chapter outline of a short book about bread baking: three chapters, each with two sections.",
    schema: {
      $ref: "#/$defs/node",
      $defs: { node: { type: "object", properties: { title: text, children: { type: "array", items: { $ref: "#/$defs/node" } } }, required: ["title", "children"], additionalProperties: false } },
    },
  },
  {
    name: "union", prompt: "The user says: \"Remind me to water the plants in 20 minutes.\" Choose the matching action.",
    schema: { anyOf: [
      object({ action: { const: "remind" }, text, minutes: integer }),
      object({ action: { const: "search" }, query: text }),
      object({ action: { const: "none" }, reason: text }),
    ] },
  },
  {
    name: "list", prompt: "List four Nordic capitals with their country and approximate population.",
    schema: { type: "array", minItems: 4, maxItems: 4, items: object({ city: text, country: text, population: integer }) },
  },
];

export function buildCases(syntax: "qwen4" | "atem15" = "qwen4"): string {
  const cases = SCHEMAS.map(({ name, prompt, schema }) => {
    const format: ResponseFormat = schema === null ? { type: "json_object" } : { type: "json_schema", json_schema: { name, strict: true, schema } };
    return { name, prompt, response_format: format, constraint: Buffer.from(compileResponseFormat(format, syntax)!.table).toString("base64") };
  });
  return `${JSON.stringify(cases, null, 1)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(CASES_PATH, buildCases());
  writeFileSync(ATEM15_CASES_PATH, buildCases("atem15"));
}
