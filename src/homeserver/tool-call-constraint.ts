// Compiles a forced tool call (tool_choice "required" or a named function) to
// the automaton table of json-constraint.ts, in Qwen 4's XML spelling or
// Glimmer 1.5's ATEM 1.5 spelling:
//
//   qwen4:  <tool_call>\n<function=NAME>\n<parameter=KEY>\nVALUE\n</parameter>\n</function>\n</tool_call>
//   atem15: <|start|>assistant to=NAME<|message|><atem:function_calls>\n<atem:invoke name="NAME">\n<atem:parameter name="KEY">VALUE</atem:parameter>\n</atem:invoke>\n</atem:function_calls>
//
// Control tokens are named with sentinel bytes (>= 0xf5) that no UTF-8 text
// contains, so the model cannot spell them with ordinary tokens.
//
// loom-serve turns the text into JSON arguments (tool_xml.c). A parameter whose
// schema hints only at JSON types is read as JSON, and any other parameter as
// plain text. A value the parser would read as something the schema forbids is
// not offered.
//
// As in OpenAI's API, only a tool with `strict: true` promises arguments that
// satisfy its schema. For other tools a part that cannot be enforced, or that
// does not fit, is left to the model: first the values, then the parameter
// names. A call to one of the offered tools is enforced in every case.

import {
  alt, ANNOTATIONS, buildTable, bytes, Compiler, hasType, KEYWORDS, multibyte, newState, range, repeat, seq, star,
  TOO_LARGE, TOOL_TABLE_MAGIC, TYPES, UnsupportedSchemaError,
  type Constraint, type Fragment, type JsonValue, type TypeName,
} from "./json-constraint.js";

/** The bytes that stand for the tokens <tool_call> and </tool_call>. */
export const CALL_OPEN_BYTE = 0xff;
export const CALL_CLOSE_BYTE = 0xfe;

/** The bytes that stand for the ATEM 1.5 tokens <|start|>, <|message|>, and <|eom|>. */
export const ATEM_START_BYTE = 0xff;
export const ATEM_MESSAGE_BYTE = 0xfe;
export const ATEM_EOM_BYTE = 0xfd;

export type ToolCallSyntax = "qwen4" | "atem15";

const MAX_LENGTH = 256;
const TAB = 0x09, LINE_FEED = 0x0a, RETURN = 0x0d, LESS_THAN = 0x3c;

type JsonObject = { [key: string]: JsonValue };

export interface FunctionTool {
  name: string;
  parameters?: JsonValue;
  strict?: boolean;
}
export interface ToolChoice {
  tools: readonly FunctionTool[];
  /** Whether more calls may follow the first. */
  parallel: boolean;
  /** Wire spelling of the forced tool call; defaults to "qwen4". */
  syntax?: ToolCallSyntax;
}

/** What is enforced for tools that are not strict. */
type Level = "schema" | "names" | "call";

interface SyntaxSpec {
  endTag: string;
  /** Text that the package's parser would read as something else. It cannot be written in plain text. */
  forbidden: readonly string[];
  /** What a value read as JSON escapes. It starts the end tag and every forbidden text. */
  jsonMarker: string;
  parameterOpen: string;
  valueOpen: string;
  closing: string;
  functionClose: Fragment;
  nameAllowed: (name: string) => boolean;
  freeNameCharacter: Fragment;
}

const SYNTAX_SPECS: Record<ToolCallSyntax, SyntaxSpec> = {
  qwen4: {
    endTag: "</parameter>",
    forbidden: [],
    jsonMarker: "</parameter>",
    parameterOpen: "parameter=",
    valueOpen: ">\n",
    closing: "\n</parameter>",
    functionClose: seq(bytes("/function>\n"), range(CALL_CLOSE_BYTE, CALL_CLOSE_BYTE)),
    nameAllowed: (name) => /^[^\s<>\p{Cc}]+$/u.test(name) && !/\p{Surrogate}/u.test(name),
    freeNameCharacter: alt(range(0x21, 0x3b), range(0x3d, 0x3d), range(0x3f, 0x7e)),
  },
  atem15: {
    endTag: "</atem:parameter>",
    // The package rewrites the call in Qwen 4's spelling before loom-serve parses it.
    // The rewritten value ends in a line break, and the parser removes "\r\n" as a whole.
    forbidden: ["</parameter>", "\r</atem:parameter>"],
    jsonMarker: "</",
    parameterOpen: 'atem:parameter name="',
    valueOpen: '">',
    closing: "</atem:parameter>",
    functionClose: bytes("/atem:invoke>\n</atem:function_calls>"),
    nameAllowed: (name) => /^[^\s<>"&'\p{Cc}]+$/u.test(name) && !/\p{Surrogate}/u.test(name),
    freeNameCharacter: alt(range(0x21, 0x21), range(0x23, 0x25), range(0x28, 0x3b), range(0x3d, 0x3d), range(0x3f, 0x7e)),
  },
};

/** Reserved ATEM 1.5 channel targets that must never be used as tool names. */
const ATEM_RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["self", "user", "commentary", "developer"]);

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

interface Hints { text: boolean; null: boolean; json: boolean }

/** The type hints that loom-serve's parser takes from a parameter schema. It follows no references. */
function hintsOf(schema: JsonValue | undefined): Hints {
  const hints: Hints = { text: false, null: false, json: false };
  const visit = (value: JsonValue | undefined): boolean => {
    if (typeof value === "string") {
      if (value === "string") hints.text = true;
      else if (value === "null") hints.null = true;
      else if (TYPES.includes(value as TypeName)) hints.json = true;
      else return false;
      return true;
    }
    if (Array.isArray(value)) return value.map(visit).includes(true);
    return isObject(value) && (visit(value["type"]) || visit(value["anyOf"]) || visit(value["oneOf"]));
  };
  if (isObject(schema)) visit(schema);
  return hints;
}

/** One ASCII character of plain text, except the given ones. */
const ascii = (...except: number[]): Fragment => {
  const parts: Fragment[] = [];
  const add = (low: number, high: number): void => {
    for (const stop of [...except].sort((x, y) => x - y)) {
      if (stop < low || stop > high) continue;
      if (low < stop) parts.push(range(low, stop - 1));
      low = stop + 1;
    }
    if (low <= high) parts.push(range(low, high));
  };
  add(TAB, LINE_FEED);
  add(RETURN, RETURN);
  add(0x20, 0x7f);
  return alt(...parts);
};
/** One character of plain text, except the given ASCII ones. */
const plain = (...except: number[]): Fragment => alt(ascii(...except), ...multibyte);

/** Zero or one repetition of a fragment. */
const optional = (fragment: Fragment): Fragment => (rule, from) => {
  const end = newState(rule);
  rule.nfa[from]!.epsilon.push(end);
  rule.nfa[fragment(rule, from)]!.epsilon.push(end);
  return end;
};

/** Any text without a forbidden one, up to and including the first end tag. */
function makeTextToEnd(endTag: string, forbidden: readonly string[]): Fragment {
  return (rule, from) => {
    const loop = newState(rule);
    const end = newState(rule);
    // A state for each text that starts the end tag or a forbidden text.
    const tags = [endTag, ...forbidden];
    const progress = new Map<string, number>([["", loop]]);
    for (const tag of tags) {
      for (let length = 1; length < tag.length; ++length) {
        const read = tag.slice(0, length);
        if (!progress.has(read)) progress.set(read, newState(rule));
      }
    }
    rule.nfa[from]!.epsilon.push(loop);
    // Shared, so that these sequences exist once and not once per state.
    const other = newState(rule);
    rule.nfa[alt(...multibyte)(rule, other)]!.epsilon.push(loop);
    const characters = [...new Set(tags.join(""))];
    for (const [read, at] of progress) {
      const special: number[] = [];
      for (const character of characters) {
        const text = read + character;
        // The longest end of the text that still starts a tag.
        let kept = text;
        while (!progress.has(kept) && kept !== "") kept = kept.slice(1);
        const stops = forbidden.some((tag) => text.endsWith(tag));
        const ends = !stops && text.endsWith(endTag);
        if (!stops && !ends && kept === "") continue;
        const byte = character.charCodeAt(0);
        special.push(byte);
        if (!stops) rule.nfa[at]!.ranges.push({ low: byte, high: byte, target: ends ? end : progress.get(kept)! });
      }
      rule.nfa[at]!.epsilon.push(other);
      rule.nfa[ascii(...special)(rule, at)]!.epsilon.push(loop);
    }
    return end;
  };
}

/** A character that neither starts a tag nor belongs to the line break that the parser removes. */
const counted = plain(LESS_THAN, LINE_FEED, RETURN);

class ToolCompiler extends Compiler {
  private readonly level: Level;
  private readonly syntax: ToolCallSyntax;
  private readonly spec: SyntaxSpec;
  private readonly values = new Map<string, Fragment>();
  private readonly textToEnd: Fragment;
  private readonly closing: Fragment;
  private readonly parameterOpen: Fragment;
  private readonly functionClose: Fragment;
  private readonly anyText: Fragment;
  private readonly countedCall: Fragment;
  private readonly atemCallsOpen?: Fragment;
  /** Set by texts(): whether null itself is allowed, and whether some text is not a fixed literal. */
  private admitsNull = false;
  private freeText = false;

  constructor(level: Level, syntax: ToolCallSyntax, spec: SyntaxSpec) {
    super(true, spec.jsonMarker);
    this.level = level;
    this.syntax = syntax;
    this.spec = spec;
    this.textToEnd = makeTextToEnd(spec.endTag, spec.forbidden);
    this.closing = bytes(spec.closing);
    // Shared, because every parameter of every tool repeats them.
    this.parameterOpen = this.shared(true, bytes(spec.parameterOpen));
    this.functionClose = this.shared(true, spec.functionClose);
    this.anyText = this.shared(true, seq(bytes(spec.valueOpen), this.textToEnd, bytes("\n")));
    this.countedCall = this.shared(true, counted);
    if (syntax === "atem15") {
      this.atemCallsOpen = this.shared(true, bytes('<atem:function_calls>\n<atem:invoke name="'));
    }
  }

  compileCalls({ tools, parallel }: ToolChoice): void {
    if (this.syntax === "atem15") {
      for (const tool of tools) {
        if (!this.spec.nameAllowed(tool.name)) {
          throw new UnsupportedSchemaError(`tool name ${JSON.stringify(tool.name)} cannot be written in an ATEM 1.5 tool call`);
        }
        if (ATEM_RESERVED_TOOL_NAMES.has(tool.name)) {
          throw new UnsupportedSchemaError(`tool name ${JSON.stringify(tool.name)} is reserved in ATEM 1.5`);
        }
      }
      // Glimmer 1.5's @chat_end emits `<|start|>assistant` (and the GPU constraint state machine
      // also consumes `<|start|>assistant` after a reasoning block), so the first call starts with
      // ` to=<tool><|message|>...` and subsequent parallel calls re-open with `<|eom|><|start|>assistant`.
      const callBody = seq(
        bytes(" to="),
        alt(...tools.map((tool) => seq(
          bytes(tool.name),
          range(ATEM_MESSAGE_BYTE, ATEM_MESSAGE_BYTE),
          this.atemCallsOpen!,
          bytes(`${tool.name}">\n<`),
          this.parameters(tool),
        ))),
      );
      if (!parallel) {
        this.define(0, seq(callBody, optional(range(ATEM_EOM_BYTE, ATEM_EOM_BYTE))));
        return;
      }
      // Single-copy loop avoids duplicating `callBody` in the NFA and doubling pre-minimization DFA states.
      const calls: Fragment = (rule, from) => {
        const loop = newState(rule);
        rule.nfa[from]!.epsilon.push(loop);
        const afterCall = callBody(rule, loop);
        const afterEom = range(ATEM_EOM_BYTE, ATEM_EOM_BYTE)(rule, afterCall);
        const afterNextHeader = seq(range(ATEM_START_BYTE, ATEM_START_BYTE), bytes("assistant"))(rule, afterEom);
        rule.nfa[afterNextHeader]!.epsilon.push(loop);
        const end = newState(rule);
        rule.nfa[afterCall]!.epsilon.push(end);
        rule.nfa[afterEom]!.epsilon.push(end);
        return end;
      };
      this.define(0, calls);
      return;
    }
    const call = seq(
      range(CALL_OPEN_BYTE, CALL_OPEN_BYTE), bytes("\n<function="),
      alt(...tools.map((tool) => seq(bytes(`${tool.name}>\n<`), this.parameters(tool)))),
    );
    this.define(0, parallel ? seq(call, star(call)) : call);
  }

  private shared(leaf: boolean, body: Fragment): Fragment {
    const index = this.reserve(leaf);
    this.define(index, body);
    return this.call(index);
  }

  /** Everything after the "<" that follows the function's opening tag. */
  private parameters(tool: FunctionTool): Fragment {
    const level = tool.strict === true ? "schema" : this.level;
    if (level === "call") return this.freeParameters();
    this.root = tool.parameters ?? {};
    this.references.clear();
    // Only a value with references means something else in another tool.
    for (const key of this.values.keys()) if (key.includes('"$ref"')) this.values.delete(key);
    try {
      return this.declaredParameters(tool, level);
    } catch (error) {
      if (tool.strict === true || !(error instanceof UnsupportedSchemaError)) throw error;
      return this.freeParameters();
    }
  }

  private freeParameters(): Fragment {
    const nameCharacter = this.spec.freeNameCharacter;
    return seq(star(seq(this.parameterOpen, nameCharacter, star(nameCharacter), this.anyText, bytes("<"))), this.functionClose);
  }

  private declaredParameters(tool: FunctionTool, level: Level): Fragment {
    const path = `${tool.name}: #`;
    const schema = this.root;
    if (!isObject(schema)) throw new UnsupportedSchemaError(`${path}: parameters must be an object schema`);
    if (schema["type"] !== undefined && schema["type"] !== "object") {
      throw new UnsupportedSchemaError(`${path}: parameters must have type "object"`);
    }
    const unknown = Object.keys(schema).find((key) =>
      key !== "type" && key !== "$id" && !ANNOTATIONS.has(key) && !KEYWORDS.object.includes(key));
    if (unknown !== undefined) throw new UnsupportedSchemaError(`${path}: keyword "${unknown}" is not supported`);
    const properties = schema["properties"] ?? {};
    const required = schema["required"] ?? [];
    if (!isObject(properties)) throw new UnsupportedSchemaError(`${path}/properties: expected an object`);
    if (!Array.isArray(required)) throw new UnsupportedSchemaError(`${path}/required: expected an array of names`);
    const names = Object.keys(properties);
    this.charge(names.length + required.length);
    const missing = required.find((name) => typeof name !== "string" || !names.includes(name));
    if (missing !== undefined) throw new UnsupportedSchemaError(`${path}/required: ${JSON.stringify(missing)} is not in "properties"`);
    const additional = schema["additionalProperties"];
    if (names.length === 0 && additional !== undefined && additional !== false) {
      if (tool.strict !== true) return this.freeParameters();
      throw new UnsupportedSchemaError(`${path}: strict parameters must be declared in "properties"`);
    }
    const members = names.map((name) => {
      if (!this.spec.nameAllowed(name)) {
        throw new UnsupportedSchemaError(`${path}/properties: the name ${JSON.stringify(name)} cannot be written in a tool call`);
      }
      const value = level === "schema" ? this.value(properties[name]!, `${path}/properties/${name}`, tool.strict === true) : this.anyText;
      return { required: required.includes(name), body: seq(this.parameterOpen, bytes(name), value, bytes("<")) };
    });
    return seq((rule, from) => members.reduce((at, member) => {
      const next = newState(rule);
      rule.nfa[member.body(rule, at)]!.epsilon.push(next);
      if (!member.required) rule.nfa[at]!.epsilon.push(next);
      return next;
    }, from), this.functionClose);
  }

  /** The end of the opening tag, the value and the end tag. */
  private value(schema: JsonValue, path: string, strict: boolean): Fragment {
    // What a loose tool is let off with must not reach a strict one.
    const key = `${strict ? "strict" : "loose"}:${JSON.stringify(schema)}`;
    let fragment = this.values.get(key);
    if (fragment === undefined) {
      const rules = this.rules.length;
      try {
        fragment = this.spelled(schema, path);
      } catch (error) {
        if (strict || !(error instanceof UnsupportedSchemaError)) throw error;
        // Only the abandoned value refers to the rules that were added for it.
        this.rules.length = rules;
        this.references.clear();
        this.active.length = 0;
        this.depth = 0;
        fragment = this.anyText;
      }
      this.values.set(key, fragment);
    }
    return fragment;
  }

  private spelled(schema: JsonValue, path: string): Fragment {
    const hints = hintsOf(schema);
    if (hints.json && !hints.text) {
      return this.shared(false, seq(bytes(this.spec.valueOpen), this.schema(schema, path), this.closing, bytes("\n")));
    }
    this.admitsNull = this.freeText = false;
    const options = this.texts(schema, path, hints, true, 0);
    if (hints.null && this.freeText && !this.admitsNull) {
      throw new UnsupportedSchemaError(`${path}: the engine would read the text "null" as null, which the schema does not allow`);
    }
    if (options.length === 0) {
      throw new UnsupportedSchemaError(`${path}: the engine reads this parameter as text, which the schema does not allow`);
    }
    if (options.includes(this.textToEnd)) return this.anyText;
    return this.shared(false, seq(bytes(this.spec.valueOpen), alt(...options), bytes("\n")));
  }

  /**
   * The texts, each with its end tag, that the parser reads as a value the schema allows. `alone` is
   * false inside alternatives, where a shared rule could not be told apart from a literal.
   */
  private texts(schema: JsonValue, path: string, hints: Hints, alone: boolean, depth: number): Fragment[] {
    this.charge(1);
    if (depth > 16) throw new UnsupportedSchemaError(TOO_LARGE);
    const anything = (): Fragment[] => {
      this.admitsNull = true;
      return [this.textToEnd];
    };
    if (schema === true) return anything();
    if (!isObject(schema)) throw new UnsupportedSchemaError(`${path}: a schema must be an object or true`);
    const keys = Object.keys(schema).filter((key) => !ANNOTATIONS.has(key));
    const only = (key: string): void => {
      const other = keys.find((candidate) => candidate !== key);
      if (other !== undefined) throw new UnsupportedSchemaError(`${path}: "${key}" together with "${other}" is not supported`);
    };
    if ("$ref" in schema) {
      only("$ref");
      const target = this.target(schema["$ref"], path);
      return this.texts(this.resolve(target, path), target, hints, alone, depth + 1);
    }
    for (const key of ["anyOf", "allOf"] as const) {
      if (!(key in schema)) continue;
      only(key);
      const branches = schema[key];
      if (!Array.isArray(branches) || branches.length === 0) throw new UnsupportedSchemaError(`${path}/${key}: expected a non-empty array`);
      if (key === "allOf" && branches.length > 1) throw new UnsupportedSchemaError(`${path}/allOf: more than one branch is not supported`);
      return branches.flatMap((branch, i) => this.texts(branch, `${path}/${key}/${i}`, hints, alone && branches.length === 1, depth + 1));
    }
    const types = this.types(schema, path);
    const nullText = seq(bytes("null"), this.closing);
    if ("const" in schema || "enum" in schema) {
      const key = "const" in schema ? "const" : "enum";
      const other = keys.find((candidate) => candidate !== key && candidate !== "type");
      if (other !== undefined) throw new UnsupportedSchemaError(`${path}: "${key}" together with "${other}" is not supported`);
      const values = key === "const" ? [schema["const"]!] : schema["enum"]!;
      if (!Array.isArray(values)) throw new UnsupportedSchemaError(`${path}/enum: expected an array`);
      this.charge(values.length);
      return values.filter((value) => types === undefined || types.some((type) => hasType(value, type))).flatMap((value) => {
        if (value === null) {
          this.admitsNull = true;
          return hints.null ? [nullText] : [];
        }
        if (typeof value !== "string" || !writable(value, [this.spec.endTag, ...this.spec.forbidden]) || (hints.null && value.trim() === "null")) return [];
        return [seq(bytes(value), this.closing)];
      });
    }
    const implied = TYPES.filter((type) => KEYWORDS[type].some((key) => key in schema));
    const produced = types ?? implied;
    for (const key of keys) {
      if (key === "type" || produced.some((type) => KEYWORDS[type].includes(key))) continue;
      throw new UnsupportedSchemaError(`${path}: keyword "${key}" is not supported`);
    }
    if (produced.length === 0) return anything();
    const options: Fragment[] = [];
    if (produced.includes("null")) {
      this.admitsNull = true;
      if (hints.null) options.push(nullText);
    }
    if (produced.includes("string")) {
      this.freeText = true;
      options.push(this.string(schema, path, alone && options.length === 0));
    }
    return options;
  }

  private string(schema: JsonObject, path: string, alone: boolean): Fragment {
    const bound = (key: string, fallback: number): number => {
      const value = schema[key];
      if (value === undefined) return fallback;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_LENGTH) {
        throw new UnsupportedSchemaError(`${path}/${key}: must be an integer from 0 to ${MAX_LENGTH}`);
      }
      return value;
    };
    const minimum = bound("minLength", 0);
    const maximum = bound("maxLength", Infinity);
    if (minimum > maximum) throw new UnsupportedSchemaError(`${path}: minLength exceeds maxLength`);
    const one = alone ? this.countedCall : counted;
    if (maximum !== Infinity) return seq(repeat(one, minimum, maximum), this.closing);
    if (minimum === 0) return this.textToEnd;
    const start = repeat(one, minimum, minimum);
    if (minimum > 1) return seq(start, this.textToEnd);
    // One character is often asked for, and markup often starts with "<". It must not start the end tag.
    const tag = seq(bytes("<"), star(bytes("<")), plain(LESS_THAN, 0x2f));
    return seq(alt(start, tag), this.textToEnd);
  }
}

/** Whether the parser gives the text back unchanged. */
function writable(value: string, tags: readonly string[]): boolean {
  return !/\p{Surrogate}/u.test(value) && !tags.some((tag) => value.includes(tag)) && !value.endsWith("\r") && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}

/** Throws UnsupportedSchemaError when the call, or the schema of a strict tool, cannot be enforced. */
export function compileToolChoice(choice: ToolChoice): Constraint {
  const syntax = choice.syntax === undefined ? "qwen4" : choice.syntax;
  if (typeof syntax !== "string" || !Object.hasOwn(SYNTAX_SPECS, syntax)) {
    throw new UnsupportedSchemaError(`unsupported tool call syntax: ${String(syntax)}`);
  }
  const spec = SYNTAX_SPECS[syntax as ToolCallSyntax];
  for (const level of ["schema", "names", "call"] as const) {
    try {
      const compiler = new ToolCompiler(level, syntax as ToolCallSyntax, spec);
      compiler.compileCalls(choice);
      return buildTable(compiler, TOOL_TABLE_MAGIC, true);
    } catch (error) {
      const refusal = error instanceof RangeError ? new UnsupportedSchemaError(TOO_LARGE) : error;
      if (!(refusal instanceof UnsupportedSchemaError) || level === "call") throw refusal;
    }
  }
  throw new UnsupportedSchemaError(TOO_LARGE);
}
