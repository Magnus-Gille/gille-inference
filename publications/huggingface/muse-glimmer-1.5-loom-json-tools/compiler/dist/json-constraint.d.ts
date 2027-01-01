export declare class UnsupportedSchemaError extends Error {
}
export type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
export declare const TABLE_MAGIC = 843270732;
/** Marks a table for a tool call, so that a package without tool support refuses it. */
export declare const TOOL_TABLE_MAGIC = 843273292;
export declare const HEADER_WORDS = 8;
/** Frames of nested values. The rest of the stack holds the strings and spaces inside them. */
export declare const NESTING_DEPTH = 24;
export declare const MAX_STATES = 4096;
/** The largest table a package accepts per row. */
export declare const MAX_TABLE_BYTES = 262144;
export declare const TOO_LARGE = "the schema is too large to enforce";
/** Text that a package's output parser would take for its own markup, by wire syntax. JSON answers escape it. */
declare const RESPONSE_MARKERS: {
    readonly qwen4: "<tool_call>";
    readonly atem15: "<|";
};
export interface Constraint {
    /** Little-endian table, in the layout documented in constraint.loom. */
    readonly table: Uint8Array;
    readonly states: number;
    readonly classes: number;
}
export interface NfaState {
    epsilon: number[];
    ranges: {
        low: number;
        high: number;
        target: number;
    }[];
    calls: {
        rule: number;
        target: number;
    }[];
}
export interface Rule {
    leaf: boolean;
    nfa: NfaState[];
    end: number;
    /** NFA states left, shared by every rule of one schema. */
    budget: {
        states: number;
    };
}
export type Fragment = (rule: Rule, from: number) => number;
export declare const ANNOTATIONS: Set<string>;
export declare const TYPES: readonly ["null", "boolean", "integer", "number", "string", "array", "object"];
export type TypeName = (typeof TYPES)[number];
export declare const KEYWORDS: Record<TypeName, readonly string[]>;
export declare function newState(rule: Rule): number;
export declare const seq: (...parts: Fragment[]) => Fragment;
export declare const alt: (...parts: Fragment[]) => Fragment;
export declare const empty: Fragment;
export declare const optional: (part: Fragment) => Fragment;
export declare const star: (part: Fragment) => Fragment;
export declare const range: (low: number, high: number) => Fragment;
export declare const bytes: (text: string) => Fragment;
export declare const repeat: (part: Fragment, minimum: number, maximum: number) => Fragment;
/** One character of two to four bytes. */
export declare const multibyte: readonly Fragment[];
/** Compiles one schema. `marker` is the text that must never appear unescaped inside a string. */
export declare class Compiler {
    readonly rules: Rule[];
    private readonly budget;
    private nodes;
    protected depth: number;
    protected readonly references: Map<string, number>;
    protected readonly active: string[];
    private readonly space;
    private readonly text;
    /** One counted character each, so that a count costs two states and not a whole character automaton. */
    private readonly shortCharacter;
    private readonly countedCharacter;
    /** The rest of a string without a maximum, with its closing quote. */
    private readonly tail;
    /** Spell the next string out, so that it can be told apart from literals beside it. */
    private inlineText;
    private readonly anyValue;
    private readonly anyObject;
    /** Changed between tools, whose schemas each resolve their own references. */
    protected root: JsonValue;
    private readonly marker;
    private readonly content;
    constructor(root: JsonValue, marker?: string);
    compile(format: "json_object" | "json_schema"): void;
    protected reserve(leaf: boolean): number;
    protected define(index: number, body: Fragment): void;
    protected call(target: number): Fragment;
    private list;
    private map;
    /** Counts the parts of the schema as they expand, before any work is done for each of them. */
    protected charge(parts: number): void;
    protected schema(schema: JsonValue, path: string): Fragment;
    private fragment;
    protected types(schema: {
        [key: string]: JsonValue;
    }, path: string): TypeName[] | undefined;
    private typed;
    private object;
    /** The one spelling of a reference that is used to look it up. */
    protected target(raw: JsonValue | undefined, path: string): string;
    private reference;
    protected resolve(target: string, path: string): JsonValue;
}
export declare function hasType(value: JsonValue, type: TypeName): boolean;
export declare function buildTable(compiler: Compiler, magic: number, minimal?: boolean): Constraint;
export type ResponseFormat = {
    type: "text";
} | {
    type: "json_object";
} | {
    type: "json_schema";
    json_schema: {
        name?: string;
        strict?: boolean;
        schema: JsonValue;
    };
};
/** Returns undefined for plain text. Throws UnsupportedSchemaError for a schema it cannot honour. */
export declare function compileResponseFormat(format: ResponseFormat, syntax?: keyof typeof RESPONSE_MARKERS): Constraint | undefined;
/** Reference interpreter, used to check the device implementation. */
export declare class Matcher {
    private readonly words;
    private readonly classOf;
    private readonly classes;
    state: number;
    stack: number[];
    constructor(constraint: Constraint);
    private at;
    /** Consumes the bytes and returns true, or changes nothing and returns false. */
    accept(input: Uint8Array): boolean;
    get complete(): boolean;
}
export {};
