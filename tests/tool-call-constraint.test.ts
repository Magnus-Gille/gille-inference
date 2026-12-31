import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Matcher, MAX_TABLE_BYTES, TOOL_TABLE_MAGIC, UnsupportedSchemaError, type JsonValue } from "../src/homeserver/json-constraint.js";
import { prepareLoomRequest } from "../src/homeserver/loom-request-guard.js";
import { ATEM15_TOOL_CASES_PATH, buildToolCases, TOOL_CASES_PATH } from "../scripts/build-loom-tool-cases.js";
import { compileToolChoice, ATEM_EOM_BYTE, ATEM_MESSAGE_BYTE, ATEM_START_BYTE, type FunctionTool, type ToolCallSyntax } from "../src/homeserver/tool-call-constraint.js";

/** The text as the package's vocabulary presents it. */
const encode = (text: string): Uint8Array =>
  Buffer.concat(text.split(/(<\/?tool_call>)/).map((part) =>
    part === "<tool_call>" ? Buffer.of(0xff) : part === "</tool_call>" ? Buffer.of(0xfe) : Buffer.from(part)));
const call = (name: string, values: Record<string, string>): string =>
  `<tool_call>\n<function=${name}>\n${Object.entries(values).map(([key, value]) => `<parameter=${key}>\n${value}\n</parameter>\n`).join("")}</function>\n</tool_call>`;
function accepts(tools: FunctionTool[], text: string, parallel = false): boolean {
  const matcher = new Matcher(compileToolChoice({ tools, parallel }));
  return matcher.accept(encode(text)) && matcher.complete;
}
const tool = (properties: { [key: string]: JsonValue }, required: string[] = Object.keys(properties), strict = true): FunctionTool => ({
  name: "f", strict,
  parameters: { type: "object", properties, required, additionalProperties: false, $defs: { Color: { type: "string", enum: ["red", "blue"] }, Point: { type: "object", properties: { x: { type: "integer" } }, required: ["x"] } } },
});

describe("forced tool call compiler (INFER-701)", () => {
  it.each<[JsonValue, string, boolean]>([
    [{ type: "string" }, "a < b </b> </parameter\nå😀 \"q\"", true],
    [{ type: "string" }, "", true],
    [{ type: "string" }, "a\u0001", false],
    [{ type: "string", minLength: 1 }, "<b>x</b>", true],
    [{ type: "string", minLength: 1 }, "", false],
    [{ type: "string", minLength: 1 }, "\n", false],
    [{ type: "string", minLength: 1, maxLength: 3 }, "å😀b", true],
    [{ type: "string", minLength: 1, maxLength: 3 }, "abcd", false],
    [{ type: "integer" }, "-12", true],
    [{ type: "integer" }, "1.5", false],
    [{ type: "integer" }, "twelve", false],
    [{ type: ["integer", "null"] }, "null", true],
    [{ type: ["string", "null"] }, "null", true],
    [{ type: "boolean" }, "True", false],
    [{ enum: ["fast", "slow", 3] }, "slow", true],
    [{ enum: ["fast", "slow", 3] }, "3", false], // Read as the text "3".
    [{ enum: ["fast", "slow"] }, "slower", false],
    [{ type: ["string", "null"], enum: ["null", "a"] }, "null", false], // Read as null.
    [{ $ref: "#/$defs/Color" }, "red", true],
    [{ $ref: "#/$defs/Color" }, "\"red\"", false],
    [{ allOf: [{ $ref: "#/$defs/Color" }] }, "green", false],
    [{ type: "array", items: { type: "string" } }, "[\"a <tool_call>\", \"b\"]", true],
    [{ type: "array", items: { type: "string" } }, "[\"a </parameter>\"]", false],
    [{ type: "array", items: { type: "string" } }, "[\"a \\u003c/parameter>\"]", true],
    [{ type: "array", items: { type: "string" } }, "[1]", false],
    [{ type: "array", items: { $ref: "#/$defs/Point" } }, "[{\"x\":1}]", true],
    [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, "{}", false],
  ])("%j / %j -> %s", (schema, value, valid) => {
    const text = `<tool_call>\n<function=f>\n<parameter=p>\n${value}\n</parameter>\n</function>\n</tool_call>`;
    const matcher = new Matcher(compileToolChoice({ tools: [tool({ p: schema })], parallel: false }));
    // The tags inside a value are ordinary text, not tokens.
    const bytes = Buffer.concat([Buffer.of(0xff), Buffer.from(text.slice("<tool_call>".length, -"</tool_call>".length)), Buffer.of(0xfe)]);
    expect(matcher.accept(bytes) && matcher.complete).toBe(valid);
  });

  it("requires the required parameters, once each, and refuses unknown names", () => {
    const tools = [tool({ a: { type: "integer" }, ab: { type: "integer" }, c: { type: "integer" } }, ["ab"])];
    expect(accepts(tools, call("f", { ab: "1" }))).toBe(true);
    expect(accepts(tools, call("f", { a: "1", ab: "2", c: "3" }))).toBe(true);
    expect(accepts(tools, call("f", { a: "1" }))).toBe(false);
    expect(accepts(tools, call("f", { ab: "1", x: "1" }))).toBe(false);
    expect(accepts(tools, call("f", { ab: "1" }).replace("</function>", "<parameter=ab>\n1\n</parameter>\n</function>"))).toBe(false);
    expect(accepts(tools, call("g", { ab: "1" }))).toBe(false);
    expect(accepts(tools, "I will not call it.")).toBe(false);
  });

  it("repeats calls only when they may be parallel", () => {
    const tools = [tool({}), { ...tool({}), name: "fo" }];
    expect(accepts(tools, call("f", {}))).toBe(true);
    expect(accepts(tools, call("f", {}) + call("fo", {}))).toBe(false);
    expect(accepts(tools, call("f", {}) + call("fo", {}), true)).toBe(true);
    expect(accepts(tools, call("f", {}).slice(0, -"</tool_call>".length))).toBe(false);
  });

  it("enforces a strict schema or refuses, and still enforces the call without strict", () => {
    const pattern: JsonValue = { type: "string", pattern: "a" };
    expect(() => accepts([tool({ p: pattern })], "")).toThrow(UnsupportedSchemaError);
    // The parser does not follow references, so it would hand this object over as a string.
    expect(() => accepts([tool({ p: { $ref: "#/$defs/Point" } })], "")).toThrow(UnsupportedSchemaError);
    const loose = [tool({ p: pattern, n: { type: "integer" } }, ["p"], false)];
    expect(accepts(loose, call("f", { p: "b", n: "1" }))).toBe(true);
    expect(accepts(loose, call("f", { p: "b", n: "x" }))).toBe(false);
    expect(accepts(loose, call("f", { n: "1" }))).toBe(false);
    const free = [{ name: "f", parameters: { type: "object", additionalProperties: true } as JsonValue }];
    expect(accepts(free, call("f", { any: "thing" }))).toBe(true);
    expect(accepts([{ name: "f" }], call("f", {}))).toBe(true);
  });

  it("keeps what a loose tool is let off with away from a strict one", () => {
    const code: JsonValue = { type: "string", pattern: "^[0-9]+$" };
    const [loose, strict] = [{ ...tool({ code }, ["code"], false), name: "loose" }, { ...tool({ code }), name: "exact" }];
    expect(() => compileToolChoice({ tools: [loose!, strict!], parallel: false })).toThrow(UnsupportedSchemaError);
    expect(() => compileToolChoice({ tools: [strict!, loose!], parallel: false })).toThrow(UnsupportedSchemaError);
  });

  it.each<[JsonValue]>([
    [{ anyOf: [{ type: "string", minLength: 1 }, { type: ["string", "null"], enum: ["a"] }] }],
    [{ anyOf: [{ type: "string" }, { type: ["string", "null"], enum: ["a"] }] }],
    [{ anyOf: [{ type: "string", minLength: 1, maxLength: 5 }, { type: ["string", "null"], const: "a" }] }],
  ])("refuses %j, where the text null would be read as null", (schema) => {
    expect(() => accepts([tool({ p: schema })], "")).toThrow(UnsupportedSchemaError);
  });

  it("reads an escaped reference as JSON pointers do", () => {
    const tools: FunctionTool[] = [{ name: "f", strict: true, parameters: {
      type: "object", required: ["p"], properties: { p: { $ref: "#/$defs/a%20b" } },
      $defs: { "a b": { enum: ["right"] }, "a%20b": { enum: ["wrong"] } },
    } }];
    expect(accepts(tools, call("f", { p: "right" }))).toBe(true);
    expect(accepts(tools, call("f", { p: "wrong" }))).toBe(false);
  });

  it("does not stall on a long literal", () => {
    const every = Array.from({ length: 94 }, (_, i) => String.fromCharCode(0x21 + i)).filter((c) => c !== "a").join("");
    const started = performance.now();
    expect(() => compileToolChoice({ tools: [tool({ a: { const: "a".repeat(3500) }, b: { const: every } })], parallel: false })).toThrow(UnsupportedSchemaError);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("gives up the arguments of loose tools before the call when a table is too large", () => {
    const many = (strict: boolean): FunctionTool[] => Array.from({ length: 60 }, (_, i) => ({
      name: `tool_${i}`, strict,
      parameters: { type: "object", properties: Object.fromEntries(Array.from({ length: 8 }, (__, j) => [`key${i * 7919 + j}`, { enum: [`v${i * j}`, `w${i + j}`] }])) } as JsonValue,
    }));
    expect(() => compileToolChoice({ tools: many(true), parallel: true })).toThrow(UnsupportedSchemaError);
    const { table } = compileToolChoice({ tools: many(false), parallel: true });
    expect(table.length).toBeLessThanOrEqual(MAX_TABLE_BYTES);
    expect(new DataView(table.buffer).getUint32(0, true)).toBe(TOOL_TABLE_MAGIC);
    expect(accepts(many(false), call("tool_59", { anything: "x" }))).toBe(true);
    expect(accepts(many(false), call("tool_60", {}))).toBe(false);
  });
});

describe("forced tool calls in the gateway (INFER-701)", () => {
  const MODEL = "qwen4-35b-a3b-loom";
  const ids = new Set([MODEL]);
  const definition = (name: string) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } });
  const prepare = (body: Record<string, unknown>) => prepareLoomRequest(MODEL, body, ids, ids);
  const matcherOf = (body: Record<string, unknown>) => {
    const table = new Uint8Array(Buffer.from(body["constraint"] as string, "base64"));
    return new Matcher({ table, states: 0, classes: 0 });
  };

  it("is off unless the caller says that the served package enforces it", () => {
    const body = { tools: [definition("f")], tool_choice: "required" };
    expect(prepareLoomRequest(MODEL, body)).toMatchObject({ param: "tool_choice" });
    expect(prepareLoomRequest(MODEL, body, ids)).toMatchObject({ param: "tool_choice" });
  });

  it("offers every tool for required and one tool for a named function", () => {
    const required: Record<string, unknown> = { tools: [definition("f"), definition("g")], tool_choice: "required" };
    expect(prepare(required)).toBeNull();
    expect(matcherOf(required).accept(encode(call("f", {}) + call("g", {})))).toBe(true);
    const single: Record<string, unknown> = { ...required, constraint: undefined, parallel_tool_calls: false };
    expect(prepare(single)).toBeNull();
    expect(matcherOf(single).accept(encode(call("f", {}) + call("g", {})))).toBe(false);
    const named: Record<string, unknown> = { tools: required["tools"], tool_choice: { type: "function", function: { name: "g" } } };
    expect(prepare(named)).toBeNull();
    expect(matcherOf(named).accept(encode(call("g", {})))).toBe(true);
    expect(matcherOf(named).accept(encode(call("f", {})))).toBe(false);
  });

  it("sends the package the one spelling of no format that it accepts", () => {
    const body: Record<string, unknown> = { tools: [definition("f")], tool_choice: "required", response_format: { type: "text", extra: 1 } };
    expect(prepareLoomRequest(MODEL, body, new Set(), ids)).toBeNull();
    expect(body["response_format"]).toEqual({ type: "text" });
  });

  it("leaves a free choice alone", () => {
    for (const choice of [undefined, null, "auto", "none"]) {
      const body: Record<string, unknown> = { tools: [definition("f")], tool_choice: choice };
      expect(prepare(body)).toBeNull();
      expect(body["constraint"]).toBeUndefined();
    }
  });

  it.each<[Record<string, unknown>, string]>([
    [{ tool_choice: "required" }, "tools"],
    [{ tool_choice: "required", tools: [] }, "tools"],
    [{ tool_choice: "required", tools: [null] }, "tools"],
    [{ tool_choice: "required", tools: [{ type: "web_search" }] }, "tools"],
    [{ tool_choice: "required", tools: [definition("a b")] }, "tools"],
    [{ tool_choice: "required", tools: [{ type: "function", function: { name: "f", strict: true, parameters: "" } }] }, "tools"],
    [{ tool_choice: "required", tools: [definition("f"), definition("f")] }, "tools"],
    [{ tool_choice: "required", tools: [{ type: "function", function: { name: "f", strict: true, parameters: { type: "object", properties: { a: { type: "string", format: "date" } } } } }] }, "tools"],
    [{ tool_choice: { type: "function", function: { name: "g" } }, tools: [definition("f")] }, "tool_choice"],
    [{ tool_choice: { type: "function", function: null }, tools: [definition("f")] }, "tool_choice"],
    [{ tool_choice: { type: "allowed_tools" }, tools: [definition("f")] }, "tool_choice"],
    [{ tool_choice: "required", tools: [definition("f")], function_call: { name: "f" } }, "function_call"],
    [{ tool_choice: "required", tools: [definition("f")], response_format: { type: "json_object" } }, "response_format"],
    [{ tool_choice: "required", tools: [definition("f")], constraint: "x" }, "constraint"],
  ])("refuses %j", (body, param) => expect(prepare(body)).toMatchObject({ param }));
});

describe("tool call package files (INFER-701)", () => {
  it("gives the two call tokens bytes that no other token keeps", () => {
    const folder = mkdtempSync(join(tmpdir(), "loom-vocabulary-"));
    const source = join(folder, "tokenizer.json");
    // "ÿ" and "þ" stand for the single bytes 0xff and 0xfe in a byte-level vocabulary.
    writeFileSync(source, JSON.stringify({
      added_tokens: [{ id: 4, content: "<tool_call>" }, { id: 5, content: "</tool_call>" }, { id: 6, content: "<|im_end|>" }],
      model: { vocab: { a: 0, "ÿ": 1, "þ": 2, "Ċb": 3 } },
    }));
    const table = (...flags: string[]): Buffer => {
      const output = join(folder, "out.loom");
      expect(spawnSync("python3", ["-I", "scripts/loom-constraint-vocabulary.py", source, output, ...flags], { encoding: "utf8" }).stderr).toBe("");
      return Buffer.from(/bytes\("([0-9a-f]+)"\)/.exec(readFileSync(output, "utf8"))![1]!, "hex");
    };
    const texts = (data: Buffer): string[] => Array.from({ length: 7 }, (_, i) =>
      data.subarray(40 + data.readInt32LE(i * 4), 40 + data.readInt32LE(i * 4 + 4)).toString("latin1"));
    expect(texts(table())).toEqual(["a", "\xff", "\xfe", "\nb", "", "", ""]);
    expect(texts(table("--tool-call"))).toEqual(["a", "", "", "\nb", "\xff", "\xfe", ""]);
  });

  it("knows the table's magic in the package", () => {
    const folder = "deploy/canary/loom/qwen4-tools-package/program/shared/program/text/qwen3_8/";
    for (const file of ["constraint.loom", "constraint_request.loom"]) {
      expect(readFileSync(folder + file, "utf8")).toContain(`%tool_magic = scalar.constant ${TOOL_TABLE_MAGIC} : i32`);
    }
  });

  it("keeps the canary suite's forced calls up to date with the gateway", () => {
    expect(readFileSync(TOOL_CASES_PATH, "utf8")).toBe(buildToolCases());
    expect(readFileSync(ATEM15_TOOL_CASES_PATH, "utf8")).toBe(buildToolCases("muse-glimmer-1.5-30b-thinkingless-loom"));
  });

  it("passes the Python constraint vocabulary test suite", () => {
    const res = spawnSync("python3", ["tests/test_loom_constraint_vocabulary.py", "-v"], { encoding: "utf8" });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  });
});

/** Encode ATEM 1.5 control tokens to their sentinel bytes (0xff, 0xfe, 0xfd). */
const encodeAtem = (text: string): Uint8Array =>
  Buffer.concat(text.split(/(<\|start\|>|<\|message\|>|<\|eom\|>)/).map((part) =>
    part === "<|start|>" ? Buffer.of(ATEM_START_BYTE)
      : part === "<|message|>" ? Buffer.of(ATEM_MESSAGE_BYTE)
        : part === "<|eom|>" ? Buffer.of(ATEM_EOM_BYTE)
          : Buffer.from(part)));

/** Format a single ATEM 1.5 tool call body right after `<|start|>assistant` (matches Glimmer 1.5 `@chat_end`). */
const atemCall = (name: string, values: Record<string, string>): string =>
  ` to=${name}<|message|><atem:function_calls>\n<atem:invoke name="${name}">\n${Object.entries(values).map(([key, value]) => `<atem:parameter name="${key}">${value}</atem:parameter>\n`).join("")}</atem:invoke>\n</atem:function_calls>`;

/** Feed bytes one byte at a time through Matcher, verifying incremental acceptance. */
function acceptBytesOneByOne(matcher: Matcher, input: Uint8Array): boolean {
  for (let i = 0; i < input.length; i += 1) {
    if (!matcher.accept(input.subarray(i, i + 1))) return false;
  }
  return matcher.complete;
}

function acceptsAtem(tools: FunctionTool[], text: string, parallel = false): boolean {
  const matcher = new Matcher(compileToolChoice({ tools, parallel, syntax: "atem15" }));
  return acceptBytesOneByOne(matcher, encodeAtem(text));
}

/** Validate the binary LTC2 table layout against constraint_request.loom invariants. */
function assertValidLtc2Table(table: Uint8Array): void {
  expect(table.byteLength % 4).toBe(0);
  expect(table.byteLength).toBeLessThanOrEqual(MAX_TABLE_BYTES);
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const magic = view.getUint32(0, true);
  const states = view.getUint32(4, true);
  const classes = view.getUint32(8, true);
  const start = view.getUint32(12, true);
  const words = view.getUint32(16, true);
  expect(magic).toBe(TOOL_TABLE_MAGIC);
  expect(states).toBeGreaterThan(0);
  expect(states).toBeLessThanOrEqual(4096);
  expect(classes).toBeGreaterThan(0);
  expect(classes).toBeLessThanOrEqual(256);
  expect(start).toBeLessThan(states);
  const cells = states * (classes + 1);
  expect(cells).toBeLessThanOrEqual(65464);
  expect(words).toBe(72 + cells);
  expect(words * 4).toBe(table.byteLength);
  expect(words * 4).toBeLessThanOrEqual(262144);
  for (let b = 0; b < 256; b += 1) {
    expect(table[32 + b]!).toBeLessThan(classes);
  }
  for (let s = 0; s < states; s += 1) {
    const rowBase = (72 + s * (classes + 1)) * 4;
    const accept = view.getInt32(rowBase + classes * 4, true);
    expect(accept === 0 || accept === 1).toBe(true);
    for (let c = 0; c < classes; c += 1) {
      const move = view.getUint32(rowBase + c * 4, true);
      if (move === 0) continue;
      const next = (move & 0x1fff) - 1;
      const target = move >>> 16;
      expect(next).toBeGreaterThanOrEqual(0);
      expect(next).toBeLessThan(states);
      if (target !== 0 && target !== 0xffff) {
        expect(target - 1).toBeLessThan(states);
      }
    }
  }
}

describe("ATEM 1.5 forced tool call compiler (INFER-790)", () => {
  it.each<[JsonValue, string, boolean]>([
    [{ type: "string" }, "a < b </b> </atem:param</atem:parameter\nå😀 \"q\"", true],
    [{ type: "string" }, "", true],
    [{ type: "string" }, "a\u0001", false],
    [{ type: "string", minLength: 1 }, "<b>x</b>", true],
    [{ type: "string", minLength: 1 }, "", false],
    [{ type: "string", minLength: 1 }, "\n", false],
    [{ type: "string", minLength: 1, maxLength: 3 }, "å😀b", true],
    [{ type: "string", minLength: 1, maxLength: 3 }, "abcd", false],
    [{ type: "integer" }, "-12", true],
    [{ type: "integer" }, "1.5", false],
    [{ type: "boolean" }, "true", true],
    [{ type: "boolean" }, "True", false],
    [{ type: ["integer", "null"] }, "null", true],
    [{ type: ["string", "null"] }, "null", true],
    [{ enum: ["fast", "slow", 3] }, "slow", true],
    [{ enum: ["fast", "slow", 3] }, "3", false],
    [{ enum: ["fast", "slow"] }, "slower", false],
    [{ enum: ["ok", "bad</atem:parameter>x"] }, "ok", true],
    [{ enum: ["ok", "bad</atem:parameter>x"] }, "bad</atem:parameter>x", false],
    [{ enum: ["ok", "trail\r"] }, "trail\r", false],
    [{ const: "fixed" }, "fixed", true],
    [{ const: "fixed" }, "other", false],
    [{ type: ["string", "null"], enum: ["null", "a"] }, "null", false],
    [{ $ref: "#/$defs/Color" }, "red", true],
    [{ $ref: "#/$defs/Color" }, "\"red\"", false],
    [{ allOf: [{ $ref: "#/$defs/Color" }] }, "green", false],
    // The package rewrites the call in Qwen 4's spelling, where "</parameter>" ends the value early.
    [{ type: "string" }, "a</parameter>b", false],
    [{ type: "string" }, "<</parameter>", false],
    [{ type: "string" }, "</atem:</parameter>", false],
    [{ type: "string" }, "</</param</parameters></parameter", true],
    [{ type: "string", minLength: 1 }, "<</parameter>", false],
    [{ type: "string" }, "a\r", false],
    [{ type: "string" }, "a\r</atem:parameter\r", false],
    [{ type: "string" }, "\ra\r\r\n", true],
    [{ type: "string" }, "\r<</</b>\r</", true],
    [{ enum: ["ok", "bad</parameter>x"] }, "bad</parameter>x", false],
    [{ type: "array", items: { type: "string" } }, "[\"a </parameter>\"]", false],
    [{ type: "array", items: { type: "string" } }, "[\"a \\u003c/parameter>\"]", true],
    [{ type: "array", items: { type: "string" } }, "[\"a </atem:parameter>\"]", false],
    [{ type: "array", items: { type: "string" } }, "[\"a \\u003c/atem:parameter>\"]", true],
    [{ type: "array", items: { $ref: "#/$defs/Point" } }, "[{\"x\":1}]", true],
  ])("%j / %j -> %s", (schema, value, valid) => {
    const compiled = compileToolChoice({ tools: [tool({ p: schema })], parallel: false, syntax: "atem15" });
    assertValidLtc2Table(compiled.table);
    const matcher = new Matcher(compiled);
    const prefix = Buffer.concat([
      Buffer.from(" to=f"),
      Buffer.of(ATEM_MESSAGE_BYTE),
      Buffer.from('<atem:function_calls>\n<atem:invoke name="f">\n<atem:parameter name="p">'),
    ]);
    const suffix = Buffer.from("</atem:parameter>\n</atem:invoke>\n</atem:function_calls>");
    const bytes = Buffer.concat([prefix, Buffer.from(value), suffix]);
    expect(acceptBytesOneByOne(matcher, bytes)).toBe(valid);
  });

  it("rejects raw sentinel bytes 0xfd, 0xfe, 0xff injected inside a parameter value", () => {
    const compiled = compileToolChoice({ tools: [tool({ p: { type: "string" } })], parallel: false, syntax: "atem15" });
    const prefix = Buffer.concat([
      Buffer.from(" to=f"),
      Buffer.of(ATEM_MESSAGE_BYTE),
      Buffer.from('<atem:function_calls>\n<atem:invoke name="f">\n<atem:parameter name="p">a'),
    ]);
    const suffix = Buffer.from("b</atem:parameter>\n</atem:invoke>\n</atem:function_calls>");
    for (const sentinel of [ATEM_EOM_BYTE, ATEM_MESSAGE_BYTE, ATEM_START_BYTE]) {
      const matcher = new Matcher(compiled);
      expect(acceptBytesOneByOne(matcher, Buffer.concat([prefix, Buffer.of(sentinel), suffix]))).toBe(false);
    }
  });

  it("enforces required/optional/unknown/duplicate parameters, empty properties, and name matching", () => {
    const tools = [tool({ a: { type: "integer" }, ab: { type: "integer" }, c: { type: "integer" } }, ["ab"])];
    expect(acceptsAtem(tools, atemCall("f", { ab: "1" }))).toBe(true);
    expect(acceptsAtem(tools, atemCall("f", { a: "1", ab: "2", c: "3" }))).toBe(true);
    expect(acceptsAtem(tools, atemCall("f", { a: "1" }))).toBe(false);
    expect(acceptsAtem(tools, atemCall("f", { ab: "1", x: "1" }))).toBe(false);
    expect(acceptsAtem(
      tools,
      atemCall("f", { ab: "1" }).replace("</atem:invoke>", '<atem:parameter name="ab">1</atem:parameter>\n</atem:invoke>'),
    )).toBe(false);
    // Empty properties
    expect(acceptsAtem([tool({})], atemCall("f", {}))).toBe(true);
    // Mismatched channel target `to=f` vs `<atem:invoke name="g">`
    const mismatched = ' to=f<|message|><atem:function_calls>\n<atem:invoke name="g">\n</atem:invoke>\n</atem:function_calls>';
    expect(acceptsAtem([tool({}), { ...tool({}), name: "g" }], mismatched)).toBe(false);
    // Plain text rejected
    expect(acceptsAtem(tools, "I will not call it.")).toBe(false);
  });

  it("enforces ATEM 1.5 parallel and <|eom|> separator rules", () => {
    const tools = [tool({}), { ...tool({}), name: "fo" }];
    const c1 = atemCall("f", {});
    const c2 = atemCall("fo", {});

    // parallel: false accepts call and call<|eom|>, rejects second call, double <|eom|>, leading <|eom|>, concatenated calls
    expect(acceptsAtem(tools, c1, false)).toBe(true);
    expect(acceptsAtem(tools, `${c1}<|eom|>`, false)).toBe(true);
    expect(acceptsAtem(tools, `${c1}<|eom|><|start|>assistant${c2}`, false)).toBe(false);
    expect(acceptsAtem(tools, `${c1}<|eom|><|eom|>`, false)).toBe(false);
    expect(acceptsAtem(tools, `<|eom|>${c1}`, false)).toBe(false);
    expect(acceptsAtem(tools, `${c1}${c2}`, false)).toBe(false);

    // parallel: true accepts call, call<|eom|>, call<|eom|><|start|>assistant+call, ...; rejects missing header/separator
    expect(acceptsAtem(tools, c1, true)).toBe(true);
    expect(acceptsAtem(tools, `${c1}<|eom|>`, true)).toBe(true);
    expect(acceptsAtem(tools, `${c1}<|eom|><|start|>assistant${c2}`, true)).toBe(true);
    expect(acceptsAtem(tools, `${c1}<|eom|><|start|>assistant${c2}<|eom|>`, true)).toBe(true);
    expect(acceptsAtem(tools, `${c1}<|eom|>${c2}`, true)).toBe(false);
    expect(acceptsAtem(tools, `${c1}${c2}`, true)).toBe(false);
    expect(acceptsAtem(tools, `<|eom|>${c1}`, true)).toBe(false);
    expect(acceptsAtem(tools, `${c1}<|eom|><|eom|><|start|>assistant${c2}`, true)).toBe(false);
  });

  it("handles strict vs loose fallback, cache isolation, and anyOf null ambiguity", () => {
    const pattern: JsonValue = { type: "string", pattern: "a" };
    expect(() => acceptsAtem([tool({ p: pattern })], "")).toThrow(UnsupportedSchemaError);
    const loose = [tool({ p: pattern, n: { type: "integer" } }, ["p"], false)];
    expect(acceptsAtem(loose, atemCall("f", { p: "b", n: "1" }))).toBe(true);
    expect(acceptsAtem(loose, atemCall("f", { p: "b", n: "x" }))).toBe(false);

    const [looseTool, strictTool] = [{ ...tool({ p: pattern }, ["p"], false), name: "loose" }, { ...tool({ p: pattern }), name: "exact" }];
    expect(() => compileToolChoice({ tools: [looseTool!, strictTool!], parallel: false, syntax: "atem15" })).toThrow(UnsupportedSchemaError);
    expect(() => compileToolChoice({ tools: [strictTool!, looseTool!], parallel: false, syntax: "atem15" })).toThrow(UnsupportedSchemaError);

    const ambiguous: JsonValue = { anyOf: [{ type: "string", minLength: 1 }, { type: ["string", "null"], enum: ["a"] }] };
    expect(() => compileToolChoice({ tools: [tool({ p: ambiguous })], parallel: false, syntax: "atem15" })).toThrow(UnsupportedSchemaError);
  });

  it("enforces ATEM 1.5 name safety and rejects unknown runtime syntax", () => {
    for (const badToolName of ["self", "user", "commentary", "developer", 'bad"name', "bad<name", "bad name", "a&b", "a'b"]) {
      expect(() => compileToolChoice({ tools: [{ name: badToolName }], parallel: false, syntax: "atem15" })).toThrow(UnsupportedSchemaError);
    }
    // Declared parameter names containing '"', '&', or "'" are refused.
    for (const badParam of ['bad"param', "bad&param", "bad'param"]) {
      expect(() => compileToolChoice({
        tools: [tool({ [badParam]: { type: "string" } })],
        parallel: false,
        syntax: "atem15",
      })).toThrow(UnsupportedSchemaError);
    }

    // Free-parameter fallback rejects '"', '&', and "'" in parameter names.
    const free: FunctionTool[] = [{ name: "f", parameters: { type: "object", additionalProperties: true } as JsonValue }];
    expect(acceptsAtem(free, atemCall("f", { ok_param: "val" }))).toBe(true);
    expect(acceptsAtem(free, atemCall("f", { 'bad"param': "val" }))).toBe(false);
    expect(acceptsAtem(free, atemCall("f", { "bad&param": "val" }))).toBe(false);
    expect(acceptsAtem(free, atemCall("f", { "bad'param": "val" }))).toBe(false);

    // Unknown or null runtime syntax throws UnsupportedSchemaError.
    for (const badSyntax of ["unknown", "toString", null]) {
      expect(() => compileToolChoice({
        tools: [tool({})],
        parallel: false,
        syntax: badSyntax as unknown as ToolCallSyntax,
      })).toThrow(UnsupportedSchemaError);
    }
  });

  it("fits 60-tool parallel: true fallback within LTC2 limits", () => {
    const many = (strict: boolean): FunctionTool[] => Array.from({ length: 60 }, (_, i) => ({
      name: `tool_${i}`,
      strict,
      parameters: {
        type: "object",
        properties: Object.fromEntries(Array.from({ length: 8 }, (__, j) => [`key${i * 7919 + j}`, { enum: [`v${i * j}`, `w${i + j}`] }])),
      } as JsonValue,
    }));
    expect(() => compileToolChoice({ tools: many(true), parallel: true, syntax: "atem15" })).toThrow(UnsupportedSchemaError);
    const compiled = compileToolChoice({ tools: many(false), parallel: true, syntax: "atem15" });
    assertValidLtc2Table(compiled.table);
    expect(acceptBytesOneByOne(new Matcher(compiled), encodeAtem(atemCall("tool_59", { anything: "x" })))).toBe(true);
    expect(acceptBytesOneByOne(new Matcher(compiled), encodeAtem(atemCall("tool_60", {})))).toBe(false);
  });
});

describe("ATEM 1.5 forced tool calls in the gateway (INFER-790)", () => {
  const GLIMMER = "muse-glimmer-1.5-30b-thinkingless-loom";
  const QWEN = "qwen4-35b-a3b-loom";
  const glimmerIds = new Set([GLIMMER]);
  const qwenIds = new Set([QWEN]);
  const definition = (name: string) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } });
  const matcherOf = (body: Record<string, unknown>) => {
    const table = new Uint8Array(Buffer.from(body["constraint"] as string, "base64"));
    assertValidLtc2Table(table);
    return new Matcher({ table, states: 0, classes: 0 });
  };

  it("is off without capability set", () => {
    const body = { tools: [definition("f")], tool_choice: "required" };
    expect(prepareLoomRequest(GLIMMER, body)).toMatchObject({ param: "tool_choice" });
    expect(prepareLoomRequest(GLIMMER, body, glimmerIds)).toMatchObject({ param: "tool_choice" });
  });

  it("emits ATEM 1.5 LTC2 for required (parallel/single) and named function, and rejects invalid combos", () => {
    const required: Record<string, unknown> = { tools: [definition("f"), definition("g")], tool_choice: "required" };
    expect(prepareLoomRequest(GLIMMER, required, glimmerIds, glimmerIds)).toBeNull();
    expect(acceptBytesOneByOne(matcherOf(required), encodeAtem(`${atemCall("f", {})}<|eom|><|start|>assistant${atemCall("g", {})}`))).toBe(true);

    const single: Record<string, unknown> = { tools: [definition("f"), definition("g")], tool_choice: "required", parallel_tool_calls: false };
    expect(prepareLoomRequest(GLIMMER, single, glimmerIds, glimmerIds)).toBeNull();
    expect(acceptBytesOneByOne(matcherOf(single), encodeAtem(atemCall("f", {})))).toBe(true);
    expect(acceptBytesOneByOne(matcherOf(single), encodeAtem(`${atemCall("f", {})}<|eom|><|start|>assistant${atemCall("g", {})}`))).toBe(false);

    const named: Record<string, unknown> = { tools: [definition("f"), definition("g")], tool_choice: { type: "function", function: { name: "g" } } };
    expect(prepareLoomRequest(GLIMMER, named, glimmerIds, glimmerIds)).toBeNull();
    expect(acceptBytesOneByOne(matcherOf(named), encodeAtem(atemCall("g", {})))).toBe(true);
    expect(acceptBytesOneByOne(matcherOf(named), encodeAtem(atemCall("f", {})))).toBe(false);

    expect(prepareLoomRequest(GLIMMER, { tools: [definition("f")], tool_choice: "required", constraint: "x" }, glimmerIds, glimmerIds)).toMatchObject({ param: "constraint" });
    expect(prepareLoomRequest(GLIMMER, { tools: [definition("f")], tool_choice: "required", response_format: { type: "json_object" } }, glimmerIds, glimmerIds)).toMatchObject({ param: "response_format" });
  });

  it("keeps Qwen 4 and Glimmer cache entries disjoint for identical tool definitions", () => {
    const qwenBody: Record<string, unknown> = { tools: [definition("f")], tool_choice: "required" };
    const glimmerBody: Record<string, unknown> = { tools: [definition("f")], tool_choice: "required" };
    expect(prepareLoomRequest(QWEN, qwenBody, qwenIds, qwenIds)).toBeNull();
    expect(prepareLoomRequest(GLIMMER, glimmerBody, glimmerIds, glimmerIds)).toBeNull();
    expect(qwenBody["constraint"]).not.toBe(glimmerBody["constraint"]);
    expect(matcherOf(qwenBody).accept(encode(call("f", {})))).toBe(true);
    expect(acceptBytesOneByOne(matcherOf(glimmerBody), encodeAtem(atemCall("f", {})))).toBe(true);
    expect(acceptBytesOneByOne(matcherOf(glimmerBody), encode(call("f", {})))).toBe(false);
  });
});
