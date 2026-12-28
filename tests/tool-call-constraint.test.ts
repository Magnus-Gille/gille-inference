import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Matcher, MAX_TABLE_BYTES, TOOL_TABLE_MAGIC, UnsupportedSchemaError, type JsonValue } from "../src/homeserver/json-constraint.js";
import { LOOM_TOOL_CHOICE_MODEL_IDS, prepareLoomRequest } from "../src/homeserver/loom-request-guard.js";
import { buildToolCases, TOOL_CASES_PATH } from "../scripts/build-loom-tool-cases.js";
import { compileToolChoice, type FunctionTool } from "../src/homeserver/tool-call-constraint.js";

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

  it("is off for every served model", () => {
    expect(LOOM_TOOL_CHOICE_MODEL_IDS.size).toBe(0);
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
  });
});
