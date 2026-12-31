// Compiles a JSON Schema subset to a byte automaton with a small return stack.
//
// Every document the automaton accepts satisfies the schema. The automaton may
// accept fewer documents than the schema does: properties appear in declared
// order, undeclared properties are never produced, whitespace is bounded, and
// surrogate \u escapes are left out in favour of plain UTF-8. The text
// "<tool_call>" never appears unescaped, because the package would take it for
// a tool call (for Glimmer 1.5 "<|", which starts its channel markers). A schema keyword that cannot be honoured is refused, never
// ignored.

export class UnsupportedSchemaError extends Error {}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const TABLE_MAGIC = 0x32434a4c; // "LJC2"
/** Marks a table for a tool call, so that a package without tool support refuses it. */
export const TOOL_TABLE_MAGIC = 0x3243544c; // "LTC2"
export const HEADER_WORDS = 8;
const STACK_DEPTH = 32;
/** Frames of nested values. The rest of the stack holds the strings and spaces inside them. */
export const NESTING_DEPTH = 24;
export const MAX_STATES = 4096;
/** The largest table a package accepts per row. */
export const MAX_TABLE_BYTES = 262_144;
// Work limits. A short schema can expand without bound through repeated
// references or nested counts, and compilation runs on the serving thread.
const MAX_NFA_STATES = 65_536;
const MAX_SCHEMA_NODES = 4096;
const MAX_SCHEMA_DEPTH = 64;
const MAX_SUBSET_WORK = 2_000_000;
const MAX_MERGE_WORK = 10_000_000;
export const TOO_LARGE = "the schema is too large to enforce";
const MAX_REFERENCE_LENGTH = 1024;
/** Set in a move while compiling: the entered rule enters no further rules. */
const LEAF_BIT = 0x8000;
const NEXT_MASK = 0x1fff;
const NEED_SHIFT = 13;
const MAX_NEED = 7;
/** Frames that the device can push for one token. */
const MAX_TOKEN_PUSHES = 4;
const TOOL_MARKER = "<tool_call>";
/** Text that a package's output parser would take for its own markup, by wire syntax. JSON answers escape it. */
const RESPONSE_MARKERS = { qwen4: TOOL_MARKER, atem15: "<|" } as const;
const TAIL_CALL = 0xffff;

export interface Constraint {
  /** Little-endian table, in the layout documented in constraint.loom. */
  readonly table: Uint8Array;
  readonly states: number;
  readonly classes: number;
}

export interface NfaState {
  epsilon: number[];
  ranges: { low: number; high: number; target: number }[];
  calls: { rule: number; target: number }[];
}
export interface Rule {
  leaf: boolean;
  nfa: NfaState[];
  end: number;
  /** NFA states left, shared by every rule of one schema. */
  budget: { states: number };
}
export type Fragment = (rule: Rule, from: number) => number;

export const ANNOTATIONS = new Set([
  "$schema", "$comment", "$anchor", "$defs", "definitions", "title", "description", "default",
  "examples", "deprecated", "readOnly", "writeOnly",
]);
export const TYPES = ["null", "boolean", "integer", "number", "string", "array", "object"] as const;
export type TypeName = (typeof TYPES)[number];
export const KEYWORDS: Record<TypeName, readonly string[]> = {
  null: [], boolean: [], integer: [], number: [],
  string: ["minLength", "maxLength"],
  array: ["items", "minItems", "maxItems"],
  object: ["properties", "required", "additionalProperties"],
};
const MAX_REPEAT = 256;

export function newState(rule: Rule): number {
  if (--rule.budget.states < 0) throw new UnsupportedSchemaError(TOO_LARGE);
  rule.nfa.push({ epsilon: [], ranges: [], calls: [] });
  return rule.nfa.length - 1;
}
export const seq = (...parts: Fragment[]): Fragment => (rule, from) => parts.reduce((at, part) => part(rule, at), from);
export const alt = (...parts: Fragment[]): Fragment => (rule, from) => {
  const end = newState(rule);
  for (const part of parts) {
    // A fresh entry keeps a loop inside one alternative from re-entering the others.
    const entry = newState(rule);
    rule.nfa[from]!.epsilon.push(entry);
    rule.nfa[part(rule, entry)]!.epsilon.push(end);
  }
  return end;
};
export const empty: Fragment = (_rule, from) => from;
export const optional = (part: Fragment): Fragment => alt(empty, part);
export const star = (part: Fragment): Fragment => (rule, from) => {
  const loop = newState(rule);
  rule.nfa[from]!.epsilon.push(loop);
  rule.nfa[part(rule, loop)]!.epsilon.push(loop);
  return loop;
};
export const range = (low: number, high: number): Fragment => (rule, from) => {
  const target = newState(rule);
  rule.nfa[from]!.ranges.push({ low, high, target });
  return target;
};
/** Built only when it is used and one state at a time, so the state budget also bounds long literals. */
const literal = (text: () => string): Fragment => (rule, from) => {
  const value = text();
  // UTF-8 is never shorter than the string, so this refuses before encoding.
  if (value.length > rule.budget.states) throw new UnsupportedSchemaError(TOO_LARGE);
  let at = from;
  for (const byte of new TextEncoder().encode(value)) at = range(byte, byte)(rule, at);
  return at;
};
export const bytes = (text: string): Fragment => literal(() => text);
/** Refuses a number that JavaScript has already changed, or may have. */
function exact(_key: string, value: unknown): unknown {
  if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new UnsupportedSchemaError("a number in the schema is too large to be exact");
  }
  return value;
}
/** JSON text with the marker escaped. A "<" in JSON text is always inside a string. */
const json = (value: JsonValue, marker: string): string => JSON.stringify(value, exact).replaceAll(marker, `\\u003c${marker.slice(1)}`);
export const repeat = (part: Fragment, minimum: number, maximum: number): Fragment => {
  let tail: Fragment = empty;
  for (let i = maximum; i > minimum; --i) {
    const next = tail;
    tail = optional(seq(part, next));
  }
  return seq(...Array.from({ length: minimum }, () => part), tail);
};

const digit = range(0x30, 0x39);
const integer = seq(optional(bytes("-")), alt(bytes("0"), seq(range(0x31, 0x39), star(digit))));
const number = seq(
  integer,
  optional(seq(bytes("."), digit, star(digit))),
  optional(seq(alt(bytes("e"), bytes("E")), optional(alt(bytes("+"), bytes("-"))), digit, star(digit))),
);
const continuation = range(0x80, 0xbf);
const hex = alt(digit, range(0x41, 0x46), range(0x61, 0x66));
const LESS_THAN = TOOL_MARKER.charCodeAt(0);
/** One plain ASCII character of a string, except the given ones. */
const ascii = (...except: number[]): Fragment => {
  const parts: Fragment[] = [];
  let low = 0x20;
  for (const stop of [0x22, 0x5c, ...except, 0x80].sort((x, y) => x - y)) {
    if (low < stop) parts.push(range(low, stop - 1));
    low = stop + 1;
  }
  return alt(...parts);
};
/** One character of two to four bytes. */
export const multibyte: readonly Fragment[] = [
  seq(range(0xc2, 0xdf), continuation),
  seq(range(0xe0, 0xe0), range(0xa0, 0xbf), continuation),
  seq(range(0xe1, 0xec), continuation, continuation),
  seq(range(0xed, 0xed), range(0x80, 0x9f), continuation),
  seq(range(0xee, 0xef), continuation, continuation),
  seq(range(0xf0, 0xf0), range(0x90, 0xbf), continuation, continuation),
  seq(range(0xf1, 0xf3), continuation, continuation, continuation),
  seq(range(0xf4, 0xf4), range(0x80, 0x8f), continuation, continuation),
];
const beyondAscii = alt(
  ...multibyte,
  seq(bytes("\\"), alt(...[...'"\\/bfnrt'].map(bytes))),
  seq(
    bytes("\\u"),
    alt(
      seq(alt(digit, range(0x41, 0x43), range(0x45, 0x46), range(0x61, 0x63), range(0x65, 0x66)), hex),
      seq(alt(bytes("D"), bytes("d")), range(0x30, 0x37)),
    ),
    hex, hex,
  ),
);
const character = alt(ascii(), beyondAscii);
/** Used where only a count is tracked: "<" must be escaped, so no marker can form. */
const countedCharacter = alt(ascii(LESS_THAN), beyondAscii);
/** Any characters that do not spell the marker, which holds one "<", at its start. */
const contentWithout = (marker: string): Fragment => (rule, from) => {
  const end = newState(rule);
  const loop = newState(rule);
  // State i has just read the first i characters of the marker. Only its first character is "<".
  const progress = Array.from({ length: marker.length }, (_, i) => (i === 0 ? loop : newState(rule)));
  rule.nfa[from]!.epsilon.push(loop);
  // Shared, so that these sequences exist once and not once per state.
  const other = newState(rule);
  rule.nfa[beyondAscii(rule, other)]!.epsilon.push(loop);
  progress.forEach((at, i) => {
    const next = marker.charCodeAt(i);
    rule.nfa[at]!.epsilon.push(end, other);
    rule.nfa[at]!.ranges.push({ low: LESS_THAN, high: LESS_THAN, target: progress[1]! });
    if (i > 0 && i + 1 < marker.length) rule.nfa[at]!.ranges.push({ low: next, high: next, target: progress[i + 1]! });
    rule.nfa[ascii(...(i === 0 ? [next] : [LESS_THAN, next]))(rule, at)]!.epsilon.push(loop);
  });
  return end;
};

/** Compiles one schema. `marker` is the text that must never appear unescaped inside a string. */
export class Compiler {
  readonly rules: Rule[] = [];
  private readonly budget = { states: MAX_NFA_STATES };
  private nodes = 0;
  protected depth = 0;
  protected readonly references = new Map<string, number>();
  protected readonly active: string[] = [];
  private readonly space: Fragment;
  private readonly text: Fragment;
  /** One counted character each, so that a count costs two states and not a whole character automaton. */
  private readonly shortCharacter: Fragment;
  private readonly countedCharacter: Fragment;
  /** The rest of a string without a maximum, with its closing quote. */
  private readonly tail: Fragment;
  /** Spell the next string out, so that it can be told apart from literals beside it. */
  private inlineText = false;
  private readonly anyValue: Fragment;
  private readonly anyObject: Fragment;
  /** Changed between tools, whose schemas each resolve their own references. */
  protected root: JsonValue;
  private readonly marker: string;
  private readonly content: Fragment;

  constructor(root: JsonValue, marker: string = TOOL_MARKER) {
    this.root = root;
    this.marker = marker;
    const content = contentWithout(marker);
    this.content = content;
    this.rules.push({ leaf: false, nfa: [], end: 0, budget: this.budget }); // The document, filled in last.
    const space = this.reserve(true);
    const text = this.reserve(true);
    const value = this.reserve(false);
    const [short, counted, tail] = [this.reserve(true), this.reserve(true), this.reserve(true)];
    this.define(space, alt(bytes(" "), seq(bytes("\n"), repeat(bytes(" "), 0, 32))));
    this.define(text, seq(bytes('"'), content, bytes('"')));
    this.define(short, character);
    this.define(counted, countedCharacter);
    this.define(tail, seq(content, bytes('"')));
    this.shortCharacter = this.call(short);
    this.countedCharacter = this.call(counted);
    this.tail = this.call(tail);
    this.space = optional(this.call(space));
    this.text = this.call(text);
    this.anyValue = this.call(value);
    this.anyObject = this.map(this.anyValue);
    this.define(value, alt(
      this.text, number, bytes("true"), bytes("false"), bytes("null"),
      this.anyObject, this.list(this.anyValue, 0, Infinity),
    ));
  }

  compile(format: "json_object" | "json_schema"): void {
    this.define(0, format === "json_object" ? this.anyObject : this.schema(this.root, "#"));
  }

  protected reserve(leaf: boolean): number {
    this.rules.push({ leaf, nfa: [], end: 0, budget: this.budget });
    return this.rules.length - 1;
  }
  protected define(index: number, body: Fragment): void {
    const rule = this.rules[index]!;
    newState(rule);
    rule.end = body(rule, 0);
  }
  protected call(target: number): Fragment {
    return (rule, from) => {
      const end = newState(rule);
      rule.nfa[from]!.calls.push({ rule: target, target: end });
      return end;
    };
  }
  private list(item: Fragment, minimum: number, maximum: number): Fragment {
    const next = seq(bytes(","), this.space, item, this.space);
    const first = seq(item, this.space);
    let body: Fragment;
    if (maximum === 0) body = empty;
    else {
      const rest = maximum === Infinity
        ? seq(...Array.from({ length: Math.max(0, minimum - 1) }, () => next), star(next))
        : repeat(next, Math.max(0, minimum - 1), maximum - 1);
      body = seq(first, rest);
      if (minimum === 0) body = optional(body);
    }
    return seq(bytes("["), this.space, body, bytes("]"));
  }
  private map(value: Fragment): Fragment {
    const entry = seq(this.text, bytes(":"), this.space, value, this.space);
    return seq(bytes("{"), this.space, optional(seq(entry, star(seq(bytes(","), this.space, entry)))), bytes("}"));
  }

  /** Counts the parts of the schema as they expand, before any work is done for each of them. */
  protected charge(parts: number): void {
    this.nodes += parts;
    if (this.nodes > MAX_SCHEMA_NODES) throw new UnsupportedSchemaError(TOO_LARGE);
  }

  protected schema(schema: JsonValue, path: string): Fragment {
    this.charge(1);
    if (this.depth >= MAX_SCHEMA_DEPTH) throw new UnsupportedSchemaError(TOO_LARGE);
    ++this.depth;
    const fragment = this.fragment(schema, path);
    --this.depth;
    return fragment;
  }

  private fragment(schema: JsonValue, path: string): Fragment {
    const inlineText = this.inlineText;
    this.inlineText = false;
    if (schema === true) return this.anyValue;
    if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
      throw new UnsupportedSchemaError(`${path}: a schema must be an object or true`);
    }
    // Below the root, "$id" changes what the references inside it mean.
    const keys = Object.keys(schema).filter((key) => !ANNOTATIONS.has(key) && !(key === "$id" && schema === this.root));
    const alone = (key: string): void => {
      const other = keys.find((candidate) => candidate !== key && candidate !== "type");
      if (other !== undefined) throw new UnsupportedSchemaError(`${path}: "${key}" together with "${other}" is not supported`);
    };
    if ("$ref" in schema) {
      const other = keys.find((candidate) => candidate !== "$ref");
      if (other !== undefined) throw new UnsupportedSchemaError(`${path}: "$ref" together with "${other}" is not supported`);
      return this.reference(schema["$ref"]!, path);
    }
    for (const key of ["anyOf", "allOf"] as const) {
      if (!(key in schema)) continue;
      const other = keys.find((candidate) => candidate !== key);
      if (other !== undefined) throw new UnsupportedSchemaError(`${path}: "${key}" together with "${other}" is not supported`);
      const branches = schema[key]!;
      if (!Array.isArray(branches) || branches.length === 0) throw new UnsupportedSchemaError(`${path}/${key}: expected a non-empty array`);
      this.charge(branches.length);
      if (key === "allOf" && branches.length > 1) throw new UnsupportedSchemaError(`${path}/allOf: more than one branch is not supported`);
      const literals = branches.some((branch) => branch !== null && typeof branch === "object" && ("const" in branch || "enum" in branch));
      return alt(...branches.map((branch, i) => {
        this.inlineText = literals;
        return this.schema(branch, `${path}/${key}/${i}`);
      }));
    }
    const types = this.types(schema, path);
    if ("const" in schema || "enum" in schema) {
      const key = "const" in schema ? "const" : "enum";
      alone(key);
      const values = key === "const" ? [schema["const"]!] : schema["enum"]!;
      if (!Array.isArray(values)) throw new UnsupportedSchemaError(`${path}/enum: expected an array`);
      this.charge(values.length);
      const allowed = values.filter((value) => types === undefined || types.some((type) => hasType(value, type)));
      if (allowed.length === 0) throw new UnsupportedSchemaError(`${path}/${key}: no value matches "type"`);
      return alt(...allowed.map((value) => literal(() => json(value, this.marker))));
    }
    // An untyped schema with keywords for one type also admits every other
    // type. Producing just that type keeps the result valid.
    const implied = TYPES.filter((type) => KEYWORDS[type].some((key) => key in schema));
    const produced = types ?? implied;
    for (const key of keys) {
      if (key === "type" || produced.some((type) => KEYWORDS[type].includes(key))) continue;
      throw new UnsupportedSchemaError(`${path}: keyword "${key}" is not supported`);
    }
    if (produced.length === 0) return this.anyValue;
    return alt(...produced.map((type) => this.typed(type, schema, path, inlineText)));
  }

  protected types(schema: { [key: string]: JsonValue }, path: string): TypeName[] | undefined {
    if (!("type" in schema)) return undefined;
    const value = schema["type"]!;
    const names = Array.isArray(value) ? value : [value];
    this.charge(names.length);
    if (names.length === 0 || names.some((name) => !TYPES.includes(name as TypeName))) {
      throw new UnsupportedSchemaError(`${path}/type: unknown type`);
    }
    // Every integer is a number; keeping both would be ambiguous.
    return [...new Set(names as TypeName[])].filter((name) => name !== "integer" || !names.includes("number"));
  }

  private typed(type: TypeName, schema: { [key: string]: JsonValue }, path: string, inlineText: boolean): Fragment {
    const bound = (key: string, fallback: number): number => {
      const value = schema[key];
      if (value === undefined) return fallback;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_REPEAT) {
        throw new UnsupportedSchemaError(`${path}/${key}: must be an integer from 0 to ${MAX_REPEAT}`);
      }
      return value;
    };
    switch (type) {
      case "null": return bytes("null");
      case "boolean": return alt(bytes("true"), bytes("false"));
      case "integer": return integer;
      case "number": return number;
      case "string": {
        const minimum = bound("minLength", 0);
        const maximum = bound("maxLength", Infinity);
        if (minimum > maximum) throw new UnsupportedSchemaError(`${path}: minLength exceeds maxLength`);
        if (minimum === 0 && maximum === Infinity) return inlineText ? seq(bytes('"'), this.content, bytes('"')) : this.text;
        if (maximum === Infinity) return seq(bytes('"'), repeat(this.countedCharacter, minimum, minimum), this.tail);
        const one = maximum < this.marker.length ? this.shortCharacter : this.countedCharacter;
        return seq(bytes('"'), repeat(one, minimum, maximum), bytes('"'));
      }
      case "array": {
        const minimum = bound("minItems", 0);
        const maximum = bound("maxItems", Infinity);
        if (minimum > maximum) throw new UnsupportedSchemaError(`${path}: minItems exceeds maxItems`);
        return this.list(this.schema(schema["items"] ?? true, `${path}/items`), minimum, maximum);
      }
      case "object": return this.object(schema, path);
    }
  }

  private object(schema: { [key: string]: JsonValue }, path: string): Fragment {
    const properties = schema["properties"] ?? {};
    const required = schema["required"] ?? [];
    const additional = schema["additionalProperties"] ?? true;
    if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
      throw new UnsupportedSchemaError(`${path}/properties: expected an object`);
    }
    if (!Array.isArray(required) || required.some((name) => typeof name !== "string")) {
      throw new UnsupportedSchemaError(`${path}/required: expected an array of names`);
    }
    const names = Object.keys(properties);
    this.charge(names.length + required.length);
    const missing = required.find((name) => !names.includes(name as string));
    if (missing !== undefined) throw new UnsupportedSchemaError(`${path}/required: "${String(missing)}" is not in "properties"`);
    if (names.length === 0 && additional !== false) {
      return additional === true ? this.anyObject : this.map(this.schema(additional, `${path}/additionalProperties`));
    }
    const members = names.map((name) => ({
      required: required.includes(name),
      body: seq(literal(() => `${json(name, this.marker)}:`), this.space, this.schema(properties[name]!, `${path}/properties/${name}`), this.space),
    }));
    const comma = seq(bytes(","), this.space);
    return seq(bytes("{"), this.space, (rule, from) => {
      // Two frontiers: nothing written yet, and at least one member written.
      let bare: number | undefined = from;
      let written: number | undefined;
      for (const member of members) {
        const next = newState(rule);
        if (bare !== undefined) rule.nfa[member.body(rule, bare)]!.epsilon.push(next);
        if (written !== undefined) rule.nfa[seq(comma, member.body)(rule, written)]!.epsilon.push(next);
        if (!member.required && written !== undefined) rule.nfa[written]!.epsilon.push(next);
        if (member.required) bare = undefined;
        written = next;
      }
      const end = newState(rule);
      if (bare !== undefined) rule.nfa[bare]!.epsilon.push(end);
      if (written !== undefined) rule.nfa[written]!.epsilon.push(end);
      return end;
    }, bytes("}"));
  }

  /** The one spelling of a reference that is used to look it up. */
  protected target(raw: JsonValue | undefined, path: string): string {
    let target: string | undefined;
    try {
      // One spelling per definition, or a recursive one would not be recognized.
      if (typeof raw === "string" && raw.length <= MAX_REFERENCE_LENGTH) target = decodeURIComponent(raw);
    } catch { /* refused below */ }
    if (target === undefined || (target !== "#" && !target.startsWith("#/"))) {
      throw new UnsupportedSchemaError(`${path}/$ref: only "#" and "#/..." references are supported`);
    }
    return target;
  }

  private reference(raw: JsonValue, path: string): Fragment {
    const target = this.target(raw, path);
    // A definition expands in place so that anyOf can look inside it. Only a
    // definition that contains itself needs a rule and the return stack.
    if (!this.active.includes(target)) {
      this.active.push(target);
      try {
        return this.schema(this.resolve(target, path), target);
      } finally {
        this.active.pop();
      }
    }
    let index = this.references.get(target);
    if (index === undefined) {
      index = this.reserve(false);
      this.references.set(target, index);
      const saved = this.active.splice(0, this.active.length, target);
      const body = this.schema(this.resolve(target, path), target);
      this.active.splice(0, this.active.length, ...saved);
      this.define(index, body);
    }
    return this.call(index);
  }

  protected resolve(target: string, path: string): JsonValue {
    let value: JsonValue | undefined = this.root;
    for (const part of target.split("/").slice(1)) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      value = value !== null && typeof value === "object" && Object.hasOwn(value, key)
        ? (value as { [key: string]: JsonValue })[key] : undefined;
    }
    if (value === undefined) throw new UnsupportedSchemaError(`${path}/$ref: "${target}" does not exist`);
    return value;
  }
}

export function hasType(value: JsonValue, type: TypeName): boolean {
  switch (type) {
    case "null": return value === null;
    case "array": return Array.isArray(value);
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    default: return typeof value === type;
  }
}

interface DfaState {
  accept: boolean;
  /** Encoded transition per byte; 0 rejects. */
  moves: Int32Array;
}

function closure(nfa: NfaState[], seeds: Iterable<number>): number[] {
  const seen = new Set(seeds);
  const work = [...seen];
  for (let at = work.pop(); at !== undefined; at = work.pop()) {
    for (const next of nfa[at]!.epsilon) if (!seen.has(next)) { seen.add(next); work.push(next); }
  }
  // States without outgoing symbols only matter when they end the rule.
  return [...seen].sort((a, b) => a - b);
}

/** Bytes that can start each rule. Rules never match the empty string. */
function firstBytes(rules: Rule[]): boolean[][] {
  const first = rules.map(() => new Array<boolean>(256).fill(false));
  const entry = rules.map((rule) => closure(rule.nfa, [0]));
  for (let changed = true; changed;) {
    changed = false;
    rules.forEach((rule, index) => {
      const mark = (byte: number): void => {
        if (!first[index]![byte]) { first[index]![byte] = true; changed = true; }
      };
      for (const at of entry[index]!) {
        for (const edge of rule.nfa[at]!.ranges) for (let b = edge.low; b <= edge.high; ++b) mark(b);
        for (const edge of rule.nfa[at]!.calls) first[edge.rule]!.forEach((set, b) => { if (set) mark(b); });
      }
    });
  }
  return first;
}

function determinize(rules: Rule[]): { states: DfaState[]; start: number } {
  const first = firstBytes(rules);
  const states: DfaState[] = [];
  const pending: { rule: Rule; set: number[]; index: number }[] = [];
  const known = rules.map(() => new Map<string, number>());
  let work = 0;
  const intern = (ruleIndex: number, seeds: Iterable<number>): number => {
    const rule = rules[ruleIndex]!;
    const set = closure(rule.nfa, seeds).filter((at) =>
      at === rule.end || rule.nfa[at]!.ranges.length > 0 || rule.nfa[at]!.calls.length > 0);
    work += set.length;
    if (work > MAX_SUBSET_WORK) throw new UnsupportedSchemaError(TOO_LARGE);
    const key = set.join();
    let index = known[ruleIndex]!.get(key);
    if (index === undefined) {
      index = states.length;
      if (index >= MAX_STATES) throw new UnsupportedSchemaError(TOO_LARGE);
      states.push({ accept: set.includes(rule.end), moves: new Int32Array(256) });
      known[ruleIndex]!.set(key, index);
      pending.push({ rule, set, index });
    }
    return index;
  };
  // Rules that the document never enters take no room in the table.
  const start = intern(0, [0]);
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const { rule, set, index } = item;
    const ruleIndex = rules.indexOf(rule);
    const ranges = set.flatMap((at) => rule.nfa[at]!.ranges);
    const calls = set.flatMap((at) => rule.nfa[at]!.calls);
    const cache = new Map<string, number>();
    // Only a byte where some edge starts or stops can behave unlike the one before it.
    const breaks = new Uint8Array(257);
    for (const edge of ranges) breaks[edge.low] = breaks[edge.high + 1] = 1;
    for (const target of new Set(calls.map((edge) => edge.rule))) {
      first[target]!.forEach((set, b) => { if (set !== (b > 0 && first[target]![b - 1])) breaks[b] = 1; });
    }
    const moves = states[index]!.moves;
    for (let byte = 0; byte < 256; ++byte) {
      if (breaks[byte] === 0) {
        if (byte > 0) moves[byte] = moves[byte - 1]!;
        continue;
      }
      const targets = ranges.filter((edge) => edge.low <= byte && byte <= edge.high).map((edge) => edge.target);
      const called = calls.filter((edge) => first[edge.rule]![byte]);
      if (targets.length === 0 && called.length === 0) continue;
      const callee = called[0]?.rule;
      if (called.length > 0 && (targets.length > 0 || called.some((edge) => edge.rule !== callee))) {
        throw new UnsupportedSchemaError(
          `alternatives that both start with ${JSON.stringify(String.fromCharCode(byte))} cannot be told apart`);
      }
      const key = `${callee ?? "-"}:${(callee === undefined ? targets : called.map((edge) => edge.target)).join()}`;
      let move = cache.get(key);
      if (move === undefined) {
        if (callee === undefined) move = intern(ruleIndex, targets) + 1;
        else {
          const target = intern(ruleIndex, called.map((edge) => edge.target));
          move = ((target + 1) << 16) | (intern(callee, [0]) + 1) | (rules[callee]!.leaf ? LEAF_BIT : 0);
        }
        cache.set(key, move);
      }
      moves[byte] = move;
    }
  }
  // Returning to a finished state is pure bookkeeping, so jump without a frame.
  const finished = states.map((state) => state.accept && state.moves.every((move) => move === 0));
  for (const state of states) {
    state.moves.forEach((move, byte) => {
      const target = move >>> 16;
      if (target !== 0 && finished[target - 1]) state.moves[byte] = (TAIL_CALL << 16) | (move & 0xffff);
    });
  }
  limitNesting(states, start);
  return { states, start };
}

/**
 * Rewrites the moves to their final form, with the nesting frames that finishing the document will
 * still take. The device refuses a move that needs more frames than are left, so an answer never
 * reaches a point where nothing can follow. A move that can never lead to a document is removed.
 */
function limitNesting(states: DfaState[], start: number): void {
  const parts = (move: number) => ({
    next: (move & (LEAF_BIT - 1)) - 1,
    back: move >>> 16 === 0 || move >>> 16 === TAIL_CALL ? undefined : (move >>> 16) - 1,
    frames: move >>> 16 === 0 || move >>> 16 === TAIL_CALL || (move & LEAF_BIT) !== 0 ? 0 : 1,
  });
  const needs = new Array<number>(states.length).fill(Infinity);
  const moveNeed = (move: number): number => {
    const { next, back, frames } = parts(move);
    return Math.max(needs[next]! + frames, back === undefined ? 0 : needs[back]!);
  };
  // States settle in order of need, each one once.
  const users: { state: number; move: number }[][] = states.map(() => []);
  const levels: number[][] = [[]];
  states.forEach((state, index) => {
    if (state.accept) levels[0]!.push(index);
    for (const move of new Set(state.moves)) {
      if (move === 0) continue;
      const { next, back } = parts(move);
      users[next]!.push({ state: index, move });
      if (back !== undefined && back !== next) users[back]!.push({ state: index, move });
    }
  });
  for (let level = 0; level < levels.length; ++level) {
    const queue = levels[level] ?? [];
    for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
      if (needs[at]! <= level) continue;
      needs[at] = level;
      for (const { state, move } of users[at]!) {
        const need = moveNeed(move);
        if (need < needs[state]!) (levels[need] ??= []).push(state);
      }
    }
  }
  if (needs[start] === Infinity) throw new UnsupportedSchemaError("the schema matches no document");
  for (const state of states) {
    state.moves.forEach((move, byte) => {
      if (move === 0) return;
      const need = moveNeed(move);
      if (need !== Infinity && need > MAX_NEED) throw new UnsupportedSchemaError(TOO_LARGE);
      state.moves[byte] = need === Infinity ? 0 : (move & 0xffff0000) | (need << NEED_SHIFT) | (parts(move).next + 1);
    });
  }
  // A token of one byte must always fit, or a permitted byte could be out of reach.
  for (const state of states) {
    state.moves.forEach((first, byte) => {
      let pushes = 0;
      for (let move = first, steps = 0; move >>> 16 !== 0; move = states[(move & NEXT_MASK) - 1]!.moves[byte]!) {
        if (move >>> 16 !== TAIL_CALL) ++pushes;
        if (pushes > MAX_TOKEN_PUSHES || ++steps > 32) throw new UnsupportedSchemaError(TOO_LARGE);
      }
    });
  }
}

/**
 * Merges states that behave alike, which saves room when many parts of a table repeat. Each round can
 * be as little as one step along a long literal, so past the work limit the states stay as they are.
 */
function minimize({ states, start }: { states: DfaState[]; start: number }): { states: DfaState[]; start: number } {
  // Bytes that behave alike in every state need only one look.
  const columns = new Map<string, number>();
  for (let byte = 0; byte < 256; ++byte) {
    const key = states.map((state) => state.moves[byte]).join();
    if (!columns.has(key)) columns.set(key, byte);
  }
  const looks = [...columns.values()];
  let group: number[] = states.map((state) => (state.accept ? 1 : 0));
  /** The move with its states replaced by their groups. */
  const grouped = (move: number): number => {
    if (move === 0) return 0;
    const back = move >>> 16;
    return ((back === 0 || back === TAIL_CALL ? back : group[back - 1]! + 1) << 16)
      | (move & 0xffff & ~NEXT_MASK) | (group[(move & NEXT_MASK) - 1]! + 1);
  };
  let work = 0;
  for (let count = new Set(group).size; ;) {
    work += states.length * looks.length;
    if (work > MAX_MERGE_WORK) return { states, start };
    const known = new Map<string, number>();
    const next = states.map((state, index) => {
      const key = `${group[index]}:${looks.map((byte) => grouped(state.moves[byte]!)).join()}`;
      let found = known.get(key);
      if (found === undefined) known.set(key, found = known.size);
      return found;
    });
    group = next;
    if (known.size === count) break;
    count = known.size;
  }
  const merged: DfaState[] = [];
  states.forEach((state, index) => {
    if (group[index] === merged.length) merged.push({ accept: state.accept, moves: state.moves.map(grouped) });
  });
  return { states: merged, start: group[start]! };
}

function encode({ states, start }: { states: DfaState[]; start: number }, magic: number): Constraint {
  // Bytes that behave alike in every state share one column.
  const columns = new Map<string, number>();
  const classOf = new Uint8Array(256);
  const sample: number[] = [];
  for (let byte = 0; byte < 256; ++byte) {
    const key = states.map((state) => state.moves[byte]).join();
    let column = columns.get(key);
    if (column === undefined) {
      column = columns.size;
      columns.set(key, column);
      sample.push(byte);
    }
    classOf[byte] = column;
  }
  const classes = columns.size;
  const stride = classes + 1;
  const words = HEADER_WORDS + 64 + states.length * stride;
  if (words * 4 > MAX_TABLE_BYTES) throw new UnsupportedSchemaError(TOO_LARGE);
  const table = new Uint8Array(words * 4);
  const view = new DataView(table.buffer);
  [magic, states.length, classes, start, words].forEach((word, i) => view.setUint32(i * 4, word, true));
  table.set(classOf, HEADER_WORDS * 4);
  states.forEach((state, row) => {
    const origin = (HEADER_WORDS + 64 + row * stride) * 4;
    sample.forEach((byte, column) => view.setInt32(origin + column * 4, state.moves[byte]!, true));
    view.setInt32(origin + classes * 4, state.accept ? 1 : 0, true);
  });
  return { table, states: states.length, classes };
}

export function buildTable(compiler: Compiler, magic: number, minimal = false): Constraint {
  const automaton = determinize(compiler.rules);
  return encode(minimal ? minimize(automaton) : automaton, magic);
}

export type ResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; json_schema: { name?: string; strict?: boolean; schema: JsonValue } };

/** Returns undefined for plain text. Throws UnsupportedSchemaError for a schema it cannot honour. */
export function compileResponseFormat(format: ResponseFormat, syntax: keyof typeof RESPONSE_MARKERS = "qwen4"): Constraint | undefined {
  if (format.type === "text") return undefined;
  try {
    const compiler = new Compiler(format.type === "json_schema" ? format.json_schema.schema : true, RESPONSE_MARKERS[syntax]);
    compiler.compile(format.type);
    return buildTable(compiler, TABLE_MAGIC);
  } catch (error) {
    // The compiler is recursive: a deeply nested schema or literal can exhaust the call stack.
    if (error instanceof RangeError) throw new UnsupportedSchemaError(TOO_LARGE);
    throw error;
  }
}

/** Reference interpreter, used to check the device implementation. */
export class Matcher {
  private readonly words: Int32Array;
  private readonly classOf: Uint8Array;
  private readonly classes: number;
  state: number;
  stack: number[] = [];

  constructor(constraint: Constraint) {
    this.words = new Int32Array(constraint.table.buffer.slice(0));
    this.classOf = constraint.table.slice(HEADER_WORDS * 4, HEADER_WORDS * 4 + 256);
    this.classes = this.words[2]!;
    this.state = this.words[3]!;
  }
  private at(state: number, column: number): number {
    return this.words[HEADER_WORDS + 64 + state * (this.classes + 1) + column]!;
  }
  /** Consumes the bytes and returns true, or changes nothing and returns false. */
  accept(input: Uint8Array): boolean {
    let state = this.state;
    const stack = [...this.stack];
    for (let i = 0; i < input.length;) {
      const move = this.at(state, this.classOf[input[i]!]!);
      const next = (move & NEXT_MASK) - 1;
      const target = move >>> 16;
      if (move === 0) {
        if (this.at(state, this.classes) === 0 || stack.length === 0) return false;
        state = stack.pop()!;
      } else {
        const need = (move & 0xffff) >>> NEED_SHIFT;
        if (need > 0 && stack.length + need > NESTING_DEPTH) return false;
        if (target === 0) ++i;
        else if (target !== TAIL_CALL && stack.push(target - 1) > STACK_DEPTH) return false;
        state = next;
      }
    }
    this.state = state;
    this.stack = stack;
    return true;
  }
  get complete(): boolean {
    return [this.state, ...this.stack].every((state) => this.at(state, this.classes) !== 0);
  }
}
