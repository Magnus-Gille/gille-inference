import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compileResponseFormat, Matcher, MAX_TABLE_BYTES, UnsupportedSchemaError, type JsonValue } from "../src/homeserver/json-constraint.js";
import { prepareLoomRequest } from "../src/homeserver/loom-request-guard.js";

const encoder = new TextEncoder();
function matches(schema: JsonValue | null, text: string): boolean {
  const matcher = new Matcher(compileResponseFormat(
    schema === null ? { type: "json_object" } : { type: "json_schema", json_schema: { schema } })!);
  return matcher.accept(encoder.encode(text)) && matcher.complete;
}

const PERSON: JsonValue = {
  type: "object", required: ["name", "tag"], additionalProperties: false,
  properties: { name: { type: "string" }, age: { type: "integer" }, tag: { enum: ["a", "ab", "b\"c"] } },
};
const TREE: JsonValue = {
  $ref: "#/$defs/n",
  $defs: { n: { type: "object", required: ["v", "kids"], properties: { v: { type: "number" }, kids: { type: "array", items: { $ref: "#/$defs/n" } } } } },
};
const PAIR: JsonValue = { type: "array", items: { type: "boolean" }, minItems: 2, maxItems: 3 };
const SHORT: JsonValue = { type: "string", minLength: 1, maxLength: 2 };

describe("JSON constraint compiler (INFER-694)", () => {
  it.each([
    [null, "{\"a\":[1,2,{\"b\":null}],\"c\":\"å\\n\\u00e5😀\",\"d\":-1.5e+3}", true],
    [null, "[1]", false],
    [null, "{\"a\":01}", false],
    [null, "{\"a\":1", false],
    [null, "{\"a\":1,}", false],
    [null, "{\"a\":\"\\ud83d\"}", false],
    [null, `{"a":${"[".repeat(20)}${"]".repeat(20)}}`, true],
    [null, `{"a":${"[".repeat(40)}${"]".repeat(40)}}`, false],
    [PERSON, "{\"name\":\"x\",\"age\":3,\"tag\":\"ab\"}", true],
    [PERSON, "{\"name\":\"x\",\"tag\":\"b\\\"c\"}", true],
    [PERSON, "{\"age\":3,\"tag\":\"a\"}", false],
    [PERSON, "{\"name\":\"x\",\"tag\":\"c\"}", false],
    [PERSON, "{\"name\":\"x\",\"age\":3.5,\"tag\":\"a\"}", false],
    [PERSON, "{\"name\":\"x\",\"tag\":\"a\",\"z\":1}", false],
    [TREE, "{\"v\":1,\"kids\":[{\"v\":3e1,\"kids\":[]}]}", true],
    [TREE, "{\"v\":1,\"kids\":[{\"v\":2}]}", false],
    [PAIR, "[true]", false],
    [PAIR, "[true, false]", true],
    [PAIR, "[true,true,true,true]", false],
    [SHORT, "\"å😀\"", true],
    [SHORT, "\"abc\"", false],
  ])("%j / %s -> %s", (schema, text, valid) => expect(matches(schema as JsonValue | null, text)).toBe(valid));

  it.each<[JsonValue]>([
    [{ type: "string", pattern: "a" }], [{ type: "string", format: "date" }], [{ type: "integer", minimum: 1 }],
    [{ oneOf: [{ type: "null" }] }], [{ $ref: "#" }], [false], [{ type: "object", required: ["a"] }],
  ])("refuses %j instead of ignoring part of it", (schema) => {
    expect(() => matches(schema, "")).toThrow(UnsupportedSchemaError);
  });
});

describe("JSON constraint limits (INFER-694)", () => {
  const compile = (schema: JsonValue) => compileResponseFormat({ type: "json_schema", json_schema: { schema } })!;
  const fields = (count: number): JsonValue => {
    const names = Array.from({ length: count }, (_, i) => `field_${i}`);
    return { type: "object", required: names, properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])) };
  };

  it("fits an ordinary schema with 40 required fields", () => {
    expect(compile(fields(40)).table.length).toBeLessThanOrEqual(MAX_TABLE_BYTES);
  });

  const doubled = Object.fromEntries(Array.from({ length: 40 }, (_, i) =>
    [`d${i}`, i === 39 ? { type: "integer" } : { type: "object", properties: { a: { $ref: `#/$defs/d${i + 1}` }, b: { $ref: `#/$defs/d${i + 1}` } } }]));
  let nested: JsonValue = { type: "string", maxLength: 256 };
  for (let i = 0; i < 6; ++i) nested = { type: "array", items: nested, maxItems: 256 };
  let deep: JsonValue = { type: "string" };
  for (let i = 0; i < 3000; ++i) deep = { type: "array", items: deep };
  it.each<[string, JsonValue]>([
    ["references that double", { $ref: "#/$defs/d0", $defs: doubled }],
    ["nested counts", nested],
    ["deep nesting", deep],
    ["many fields", fields(400)],
    ["a long enum", { enum: Array.from({ length: 5000 }, (_, i) => `value ${i * 7919}`) }],
  ])("refuses %s quickly", (_name, schema) => {
    const started = performance.now();
    expect(() => compile(schema)).toThrow(UnsupportedSchemaError);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("Loom request preparation (INFER-694)", () => {
  const LOOM = "qwen4-35b-a3b-loom";
  const ON = new Set([LOOM]);
  const json = () => ({ response_format: { type: "json_schema", json_schema: { name: "p", schema: PERSON } } }) as Record<string, unknown>;

  it("keeps refusing JSON formats while no installed package enforces them", () => {
    const body = json();
    expect(prepareLoomRequest(LOOM, body)?.param).toBe("response_format");
    expect(body["constraint"]).toBeUndefined();
  });

  it("sets a table the reference matcher agrees with", () => {
    const body = json();
    expect(prepareLoomRequest(LOOM, body, ON)).toBeNull();
    const table = new Uint8Array(Buffer.from(body["constraint"] as string, "base64"));
    const matcher = new Matcher({ table, states: 0, classes: 0 });
    expect(matcher.accept(encoder.encode("{\"name\":\"x\",\"tag\":\"a\"}")) && matcher.complete).toBe(true);
    expect(table.length).toBeLessThanOrEqual(MAX_TABLE_BYTES);
  });

  it("leaves other models and plain text alone", () => {
    for (const [model, body] of [["qwen4-35b-a3b", json()], [LOOM, { response_format: { type: "text" } }], [LOOM, {}]] as const) {
      const before = JSON.stringify(body);
      expect(prepareLoomRequest(model, body as Record<string, unknown>, ON)).toBeNull();
      expect(JSON.stringify(body)).toBe(before);
    }
  });

  it.each([
    [{ constraint: "AAAA" }, "constraint"],
    [{ ...json(), constraint: "AAAA" }, "constraint"],
    [{ ...json(), stop: "x" }, "stop"],
    [{ ...json(), tools: [{ type: "function" }] }, "response_format"],
    [{ response_format: { type: "json_schema" } }, "response_format"],
    [{ response_format: { type: "xml" } }, "response_format"],
    [{ response_format: { type: "json_schema", json_schema: { schema: { type: "string", pattern: "a" } } } }, "response_format"],
  ])("refuses %j", (body, param) => {
    expect(prepareLoomRequest(LOOM, body as Record<string, unknown>, ON)?.param).toBe(param);
  });

  it("is wired into the chat route", () => {
    const gateway = readFileSync(new URL("../src/homeserver/gateway.ts", import.meta.url), "utf8");
    expect(gateway).toContain("prepareLoomRequest(parsed.model, parsed.obj)");
  });
});
