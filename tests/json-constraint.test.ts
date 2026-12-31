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

describe("JSON constraint review findings (INFER-694, PR #778)", () => {
  const compile = (schema: JsonValue) => compileResponseFormat({ type: "json_schema", json_schema: { schema } })!;
  const LONG = "x".repeat(150_000);

  it.each<[string, JsonValue]>([
    ["a long const", { const: LONG }],
    ["a long property name", { type: "object", properties: { [LONG]: true } }],
    ["a repeated long literal", { anyOf: Array.from({ length: 4000 }, () => ({ $ref: "#/$defs/a" })), $defs: { a: { const: LONG } } }],
    ["a large enum behind references", { type: "array", items: { anyOf: Array.from({ length: 3000 }, () => ({ $ref: "#/$defs/a" })) }, $defs: { a: { enum: Array.from({ length: 4000 }, (_, n) => n) } } }],
    ["many required names", { type: "object", properties: { a: true }, required: Array.from({ length: 300_000 }, () => "a") }],
    ["many types", { type: Array.from({ length: 300_000 }, () => "null") }],
    ["a deeply nested const", { const: JSON.parse("[".repeat(100_000) + "]".repeat(100_000)) as JsonValue }],
  ])("refuses %s quickly", (_name, schema) => {
    const start = performance.now();
    expect(() => compile(schema)).toThrow(UnsupportedSchemaError);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("turns a deeply nested format into a refusal, not an exception", () => {
    const body = { response_format: { type: "json_schema", json_schema: { schema: { const: JSON.parse("[".repeat(100_000) + "]".repeat(100_000)) } } } };
    expect(prepareLoomRequest("qwen4-35b-a3b-loom", body, new Set(["qwen4-35b-a3b-loom"]))?.param).toBe("response_format");
  });

  it.each<[JsonValue]>([
    [{ type: "object", properties: { p: { $ref: "#name" } }, $defs: { a: { $anchor: "name", type: "string" } } }],
    [{ $ref: "#/$defs/%E0%A4%A" }],
    [{ $ref: `#/${"a".repeat(2000)}` }],
    [{ type: "object", properties: { p: { $id: "other", $ref: "#/$defs/a" } }, $defs: { a: { type: "string" } } }],
  ])("refuses the reference in %j", (schema) => expect(() => compile(schema)).toThrow(UnsupportedSchemaError));

  it("accepts ordinary length limits, and enforces them", () => {
    const name = (keywords: JsonValue) => ({ type: "string", ...(keywords as object) }) as JsonValue;
    const form: JsonValue = {
      type: "object", required: Array.from({ length: 20 }, (_, i) => `f${i}`),
      properties: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, name({ minLength: 1 })])),
    };
    expect(compile(form).table.length).toBeLessThanOrEqual(MAX_TABLE_BYTES);
    for (const maxLength of [5, 50, 255]) {
      expect(matches(name({ maxLength }), JSON.stringify("å".repeat(maxLength)))).toBe(true);
      expect(matches(name({ maxLength }), JSON.stringify("å".repeat(maxLength + 1)))).toBe(false);
    }
    expect(matches(name({ minLength: 2 }), '"a"')).toBe(false);
    expect(matches(name({ minLength: 2 }), '"a\\n<b>"')).toBe(true);
    expect(matches({ type: "array", items: name({ minLength: 1, maxLength: 3 }) }, '["a", "\\u003cb"]')).toBe(true);
  });

  it("accepts an open enum", () => {
    const open: JsonValue = { anyOf: [{ enum: ["a", "bc"] }, { type: "string" }, { type: "null" }] };
    for (const text of ['"a"', '"bc"', '"bcd"', '"x"', '""', "null"]) expect(matches(open, text)).toBe(true);
    expect(matches(open, '"<tool_call>"')).toBe(false);
  });

  it("refuses numbers that are no longer what the caller wrote", () => {
    const parse = (text: string) => JSON.parse(text) as JsonValue;
    for (const text of ['{"const":1e400}', '{"enum":[9007199254740993]}', '{"const":{"a":[-1e400]}}']) {
      expect(() => compile(parse(text))).toThrow(/too large/);
    }
    const on = new Set(["qwen4-35b-a3b-loom"]);
    const format = (text: string) => ({ response_format: { type: "json_schema", json_schema: { schema: parse(text) } } });
    expect(prepareLoomRequest("qwen4-35b-a3b-loom", format('{"const":null}'), on)).toBeNull();
    expect(prepareLoomRequest("qwen4-35b-a3b-loom", format('{"const":1e400}'), on)?.param).toBe("response_format");
  });

  it("remembers a refusal", () => {
    const schema = { type: "object", properties: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`field_${i}`, { type: "null" }])) };
    const ask = () => prepareLoomRequest("qwen4-35b-a3b-loom", { response_format: { type: "json_schema", json_schema: { schema } } }, new Set(["qwen4-35b-a3b-loom"]));
    const refusal = ask();
    expect(refusal?.param).toBe("response_format");
    const start = performance.now();
    for (let i = 0; i < 20; i++) expect(ask()).toEqual(refusal);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("recognizes a recursive definition under another spelling", () => {
    const list = (ref: string): JsonValue => ({ type: "array", items: { $ref: ref } });
    expect(matches({ $ref: "#/$defs/n", $defs: { n: list("#/$defs/%6e") } }, "[[],[[]]]")).toBe(true);
  });

  it("sends an empty or decorated text format in its plain form", () => {
    for (const format of ["", { type: "text", json_schema: {} }]) {
      const body: Record<string, unknown> = { response_format: format };
      expect(prepareLoomRequest("qwen4-35b-a3b-loom", body, new Set(["qwen4-35b-a3b-loom"]))).toBeNull();
      expect(body).toEqual({ response_format: { type: "text" } });
    }
  });

  it("resolves an escaped JSON pointer", () => {
    expect(matches({ $ref: "#/$defs/a~1b%20c", $defs: { "a/b c": { type: "null" } } }, "null")).toBe(true);
  });

  it("never spells the tool marker, but can express it escaped", () => {
    expect(matches(null, '{"a":"<tool_call>"}')).toBe(false);
    expect(matches(null, '{"<tool_call>":1}')).toBe(false);
    expect(matches(null, '{"a":"<<tool_<tool_call>"}')).toBe(false);
    expect(matches(null, '{"a":"<<tool_call <b> <tool_call"}')).toBe(true);
    expect(matches(null, '{"a":"\\u003ctool_call>"}')).toBe(true);
    expect(matches({ const: "a<tool_call>" }, '"a<tool_call>"')).toBe(false);
    expect(matches({ const: "a<tool_call>" }, '"a\\u003ctool_call>"')).toBe(true);
    expect(matches({ type: "string", minLength: 1 }, '"x<tool_call>"')).toBe(false);
    expect(matches({ type: "string", minLength: 1 }, '"x<b>"')).toBe(true);
    expect(matches({ type: "string", maxLength: 20 }, '"<tool_call>"')).toBe(false);
  });

  it("never reaches a point where nothing can follow", () => {
    const deep: JsonValue = { $ref: "#/$defs/n", $defs: { n: { type: "object", required: ["k"], properties: { k: { anyOf: [{ $ref: "#/$defs/n" }, { type: "null" }] } } } } };
    // Every value of "p" would have to contain another one, so only documents without "p" exist.
    const endless: JsonValue = { type: "object", properties: { a: { type: "null" }, p: { $ref: "#/$defs/n" } }, $defs: { n: { type: "object", required: ["k"], properties: { k: { $ref: "#/$defs/n" } } } } };
    expect(() => compile({ $ref: "#/$defs/n", $defs: endless["$defs"] as JsonValue })).toThrow(/matches no document/);
    let seed = 1;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (const constraint of [compileResponseFormat({ type: "json_object" })!, compile(TREE), compile(deep), compile(endless), compile(PERSON)]) {
      for (let run = 0; run < 25; run++) {
        const matcher = new Matcher(constraint);
        for (let step = 0; step < 400; step++) {
          // Prefer the bytes that open new levels.
          const order = Array.from({ length: 256 }, (_, b) => b).sort(() => random(3) - 1);
          const wanted = random(3) > 0 ? [0x7b, 0x5b, 0x3a, 0x22, ...order] : order;
          if (!wanted.some((byte) => matcher.accept(Uint8Array.of(byte)))) {
            expect(matcher.complete).toBe(true);
            break;
          }
        }
      }
    }
    const matcher = new Matcher(compileResponseFormat({ type: "json_object" })!);
    let levels = 0;
    while (matcher.accept(encoder.encode('{"x":'))) levels++;
    expect(levels).toBeGreaterThan(20);
    expect(matcher.accept(encoder.encode(`1${"}".repeat(levels)}`)) || matcher.accept(encoder.encode(`{}${"}".repeat(levels)}`))).toBe(true);
    expect(matcher.complete).toBe(true);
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
});

describe("JSON answers for Glimmer 1.5 (INFER-790, PR #924)", () => {
  const matches15 = (schema: JsonValue, text: string): boolean => {
    const matcher = new Matcher(compileResponseFormat({ type: "json_schema", json_schema: { schema } }, "atem15")!);
    return matcher.accept(encoder.encode(text)) && matcher.complete;
  };
  // The package's output parser takes a channel marker for the end of the message, also inside a string.
  it.each<[JsonValue, string, boolean]>([
    [{ type: "string" }, "\"<|eom|>\"", false],
    [{ type: "string" }, "\"a<<|start|>\"", false],
    [{ type: "string" }, "\"\\u003c|eom|>\"", true],
    [{ type: "string" }, "\"a < b | c << d <b>\"", true],
    [{ type: "string", minLength: 1 }, "\"<|\"", false],
    [{ type: "string", maxLength: 1 }, "\"<\"", true],
    [{ const: "<|eom|>" }, "\"<|eom|>\"", false],
    [{ const: "<|eom|>" }, "\"\\u003c|eom|>\"", true],
    [{ type: "object", properties: { "<|k": { type: "null" } } }, "{\"\\u003c|k\":null}", true],
    [{ type: "object", properties: { "<|k": { type: "null" } } }, "{\"<|k\":null}", false],
  ])("%j / %s -> %s", (schema, text, valid) => expect(matches15(schema, text)).toBe(valid));

  it("is chosen by the model and cached apart from Qwen 4's table", () => {
    const table = (model: string): unknown => {
      const body: Record<string, unknown> = { response_format: { type: "json_schema", json_schema: { schema: { const: "<|eom|>" } } } };
      expect(prepareLoomRequest(model, body, new Set([model]))).toBeNull();
      return body["constraint"];
    };
    const qwen = table("qwen4-35b-a3b-loom");
    const glimmer = table("muse-glimmer-1.5-30b-thinkingless-loom");
    expect(glimmer).not.toBe(qwen);
    expect(table("qwen4-35b-a3b-loom")).toBe(qwen);
  });
});
