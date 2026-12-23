/**
 * Tokens of a C++ source after preprocessing, for the structural checks in `source-structure.ts`
 * (INFER-553). Nothing is compiled or executed.
 *
 * The real build's configuration and headers are unknown here, so the work is split:
 * - `prepare` removes comments, resolves the directives that need a configuration, and marks what
 *   depends on one. Code under a conditional (other than `#if 0`) stays recognisable as such, and a
 *   macro defined or undefined under a conditional is never expanded. Of each conditional, only
 *   the first branch that may be compiled is kept, for its bracket structure and negative evidence.
 * - The host compiler's preprocessor then expands the unconditional macros of the file. It sees
 *   only `#define` and `#undef`, so its answer does not depend on the host or its headers.
 *
 * `#include` lines are dropped: only the file itself is evidence, and a macro defined in a header
 * is not expanded. Anything `prepare` or the preprocessor cannot handle makes the source `opaque`:
 * nothing may be proven from it. A missing or broken compiler is an operator error and throws.
 */
import { spawnSync } from "node:child_process";

import { memoizeBySource } from "./source-memo.js";

export interface Token {
  kind: "name" | "str" | "num" | "op";
  text: string;
  /** Inside (or standing in for) code under a preprocessor conditional. */
  conditional?: boolean;
  /** The name of a macro that some configurations define and others do not. */
  conditionalMacro?: boolean;
}

export type CppTokens = Token[] & {
  opaque?: boolean;
  /** Names used in conditional branches that were left out in favour of another branch. */
  omittedNames?: Set<string>;
};

const COMPILERS = ["c++", "g++", "clang++"];
const PREPROCESS = ["-x", "c++", "-std=gnu++17", "-E", "-P", "-undef", "-nostdinc", "-w", "-"];
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Identifiers this module adds to the text. A prefixed name can neither be expanded nor pasted into
// an unprefixed one, and it carries its mark wherever a macro moves it.
const RESERVED = "infer553_";
const IN_CONDITIONAL = `${RESERVED}c_`;
const CONDITIONAL_MACRO = `${RESERVED}m_`;
const GROUP_MARKER = new RegExp(`^${RESERVED}(begin|end)_([0-9]+)$`);

const RAW_STRING = String.raw`(?<raw>(?:u8|[uUL])?R"(?<delim>[^()\\\s]{0,16})\([^]*?\)\k<delim>")`;
const LITERALS = [
  String.raw`(?<str>(?:u8|[uUL])?"(?:[^"\\\n]|\\[^\n])*")`,
  String.raw`(?<char>(?:u8|[uUL])?'(?:[^'\\\n]|\\[^\n])*')`,
];
const WORDS = [
  String.raw`(?<name>[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)`,
  String.raw`(?<num>\.?[0-9](?:[eEpP][+-]|'?[\w.])*)`,
];

/** Source pieces before preprocessing. */
const PIECE = new RegExp(
  [
    RAW_STRING,
    String.raw`(?<comment>\/\*[^]*?\*\/|\/\/[^\n]*)`,
    ...LITERALS,
    ...WORDS,
    String.raw`(?<space>[ \t\f\v]+)`,
    String.raw`(?<op><%|%>|%:|[^])`,
  ].join("|"),
  "y",
);

/** Preprocessed tokens. */
const TOKEN = new RegExp(
  [
    String.raw`(?<space>[ \t\f\v\n]+)`,
    ...LITERALS,
    ...WORDS,
    String.raw`(?<op><<=|>>=|\.\.\.|::|->|&&|\|\||[=!<>+\-*/%&|^]=|\+\+|--|<%|%>|<:(?!:[^:>])|:>|[^"'\\#])`,
  ].join("|"),
  "y",
);
const DIGRAPHS: Record<string, string> = { "<%": "{", "%>": "}", "<:": "[", ":>": "]" };

interface Piece {
  text: string;
  isName: boolean;
}

function opaque(): CppTokens {
  return Object.assign([] as Token[], { opaque: true });
}

/**
 * The source's lines after translation phases 1 to 3: spliced lines joined, comments replaced by a
 * space and raw strings by `""`, so every remaining line is one logical line. Null when the text
 * uses a form this does not read exactly as a compiler would.
 */
function logicalLines(source: string): Piece[][] | null {
  let text = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  // Compilers allow blanks between the backslash and the newline.
  const splice = /\\[ \t\f\v]*\n/g;
  // Splices are undone inside raw strings, and trigraphs can spell `#` or a splice.
  if (/[\r\0]|\?\?[=/]/.test(text) || (text.search(splice) >= 0 && /(?<![\w$])(?:u8|[uUL])?R"/.test(text))) return null;
  text = text.replace(splice, "");
  if (text.includes(RESERVED)) return null;

  const lines: Piece[][] = [[]];
  PIECE.lastIndex = 0;
  while (PIECE.lastIndex < text.length) {
    const from = PIECE.lastIndex;
    const match = PIECE.exec(text)!; // the last alternative takes any character
    const { raw, comment, name, op } = match.groups!;
    const line = lines[lines.length - 1]!;
    if (op === "\n") {
      lines.push([]);
      continue;
    }
    // An unclosed comment or raw string.
    if (op === "/" && text[from + 1] === "*") return null;
    if (name !== undefined && /^(?:u8|[uUL])?R$/.test(name) && text[from + name.length] === '"') return null;
    // An unpaired quote is legal in skipped code and `#error` text, but compilers may then read the
    // rest of the line as one token, so a comment must not start there.
    if (op === '"' || op === "'") {
      const end = text.indexOf("\n", from);
      if (text.slice(from, end < 0 ? text.length : end).includes("/*")) return null;
    }
    line.push({
      text: raw !== undefined ? '""' : comment !== undefined ? " " : match[0],
      isName: name !== undefined,
    });
  }
  return lines;
}

interface Directive {
  keyword: string;
  rest: Piece[];
}

function directiveOf(line: Piece[]): Directive | null {
  const code = line.filter((piece) => piece.text.trim() !== "");
  if (code[0]?.text !== "#" && code[0]?.text !== "%:") return null;
  return { keyword: code[1]?.text ?? "", rest: code.slice(2) };
}

/** Directives that carry no evidence and no macro definitions of this file. */
const IGNORED_DIRECTIVES = new Set(["", "include", "include_next", "import", "line", "ident", "warning"]);

interface Prepared {
  text: string;
  groups: { off: boolean }[];
  omittedNames: Set<string>;
}

/**
 * Text for the preprocessor, with each outermost conditional group between two markers. `groups`
 * says for each whether it is a plain `#if 0`, which no configuration compiles.
 */
function prepare(source: string): Prepared | null {
  const lines = logicalLines(source);
  if (lines === null) return null;
  const directives = lines.map(directiveOf);

  const conditionalMacros = new Set<string>();
  let depth = 0;
  for (const directive of directives) {
    if (directive === null) continue;
    const { keyword, rest } = directive;
    if (/^if(?:n?def)?$/.test(keyword)) depth++;
    else if (keyword === "endif") depth--;
    else if (keyword === "define" || keyword === "undef") {
      if (rest[0]?.isName !== true) return null;
      if (depth > 0) conditionalMacros.add(rest[0].text);
    }
    if (depth < 0) return null;
  }
  if (depth !== 0) return null;

  const out: string[] = [];
  const groups: { off: boolean }[] = [];
  const omittedNames = new Set<string>();
  // One entry per open conditional: whether its current branch is kept, whether one was, and
  // whether the current branch is an `#if 0` one.
  const open: { kept: boolean; done: boolean; never: boolean }[] = [];
  const render = (line: Piece[]) => line.map((piece) =>
    !piece.isName ? piece.text
      : open.length > 0 ? IN_CONDITIONAL + piece.text
      : conditionalMacros.has(piece.text) ? CONDITIONAL_MACRO + piece.text
      : piece.text).join("");
  for (const [at, directive] of directives.entries()) {
    if (directive === null) {
      if (open.every((conditional) => conditional.kept)) out.push(render(lines[at]!));
      else if (!open.some((conditional) => conditional.never)) {
        for (const piece of lines[at]!) if (piece.isName) omittedNames.add(piece.text);
      }
      continue;
    }
    const { keyword, rest } = directive;
    if (/^if(?:n?def)?$/.test(keyword)) {
      const never = keyword === "if" && rest.length === 1 && /^0+$/.test(rest[0]!.text);
      if (open.length === 0) out.push(`${RESERVED}begin_${groups.push({ off: never }) - 1}`);
      open.push({ kept: !never, done: !never, never });
    } else if (/^el(?:se|if|ifdef|ifndef)$/.test(keyword)) {
      const top = open[open.length - 1];
      if (top === undefined) return null;
      top.kept = !top.done;
      top.done = true;
      top.never = false;
      if (open.length === 1) groups[groups.length - 1]!.off = false;
    } else if (keyword === "endif") {
      open.pop();
      if (open.length === 0) out.push(`${RESERVED}end_${groups.length - 1}`);
    } else if (keyword === "define" || keyword === "undef") {
      if (open.length === 0 && !conditionalMacros.has(rest[0]!.text)) out.push(render(lines[at]!));
    } else if (keyword === "pragma") {
      if (rest[0]?.text === "push_macro" || rest[0]?.text === "pop_macro") return null;
    } else if (open.length === 0 && !IGNORED_DIRECTIVES.has(keyword)) {
      return null; // an unconditional `#error`, or a directive with an unknown effect
    }
  }
  return { text: `${out.join("\n")}\n`, groups, omittedNames };
}

function runCompiler(compiler: string, text: string): string | null {
  const child = spawnSync(compiler, PREPROCESS, {
    input: text,
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", LC_ALL: "C" },
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: 30_000,
  });
  return child.error || child.status !== 0 ? null : child.stdout;
}

let workingCompiler: string | undefined;

/** The first compiler that preprocesses a trivial source: one can be installed but not usable. */
function findCompiler(): string {
  workingCompiler ??= COMPILERS.find((name) => runCompiler(name, "#define A b\nA\n")?.trim() === "b");
  if (workingCompiler === undefined) {
    throw new Error(`a working C++ compiler (${COMPILERS.join(", ")}) is required to check C++ sources`);
  }
  return workingCompiler;
}

function tokenize(text: string, groups: { off: boolean }[]): Token[] | null {
  const tokens: Token[] = [];
  let open: number | null = null;
  let next = 0;
  let lineStart = true;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    if (lineStart && text[TOKEN.lastIndex] === "#") {
      // Only a `_Pragma` leaves a line like this; it is not code.
      const from = TOKEN.lastIndex;
      const end = text.indexOf("\n", from);
      const line = text.slice(from, end < 0 ? text.length : end);
      if (!/^#\s*pragma\b/.test(line) || /\b(?:push|pop)_macro\b/.test(line)) return null;
      TOKEN.lastIndex = from + line.length;
      continue;
    }
    const match = TOKEN.exec(text);
    if (match === null) return null; // an unclosed literal or stray character
    const { space, str, char, name, num } = match.groups!;
    lineStart = space !== undefined && (space.includes("\n") || lineStart);
    if (space !== undefined) continue;
    const marker = name === undefined ? null : GROUP_MARKER.exec(name);
    if (marker !== null) {
      // A macro may drop, repeat or reorder its arguments: every group must come out once, in order.
      const group = Number(marker[2]);
      if (marker[1] === "begin") {
        if (open !== null || group !== next || group >= groups.length) return null;
        open = next++;
        // Something else may be compiled here than the branch that was kept.
        if (!groups[group]!.off) tokens.push({ kind: "op", text: "#", conditional: true });
      } else {
        if (open !== group) return null;
        open = null;
      }
      continue;
    }
    const token: Token = str !== undefined ? { kind: "str", text: '""' }
      : char !== undefined ? { kind: "num", text: "'c'" }
      : name !== undefined ? { kind: "name", text: name }
      : num !== undefined ? { kind: "num", text: num }
      : { kind: "op", text: DIGRAPHS[match[0]] ?? match[0] };
    if (open !== null) token.conditional = true;
    if (token.text.startsWith(IN_CONDITIONAL)) {
      token.text = token.text.slice(IN_CONDITIONAL.length);
      token.conditional = true;
    } else if (token.text.startsWith(CONDITIONAL_MACRO)) {
      token.text = token.text.slice(CONDITIONAL_MACRO.length);
      token.conditionalMacro = true;
    }
    tokens.push(token);
  }
  return open === null && next === groups.length ? tokens : null;
}

/** Preprocess and tokenise a C++ source. Do not modify the returned array: it is remembered. */
export const lexCpp: (source: string) => CppTokens = memoizeBySource((source: string): CppTokens => {
  const prepared = prepare(source);
  const output = prepared === null ? null : runCompiler(findCompiler(), prepared.text);
  const tokens = output === null ? null : tokenize(output, prepared!.groups);
  return tokens === null ? opaque() : Object.assign(tokens, { omittedNames: prepared!.omittedNames });
});
