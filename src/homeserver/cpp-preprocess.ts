/**
 * Tokens of a C++ source after preprocessing, for the structural checks in `source-structure.ts`
 * (INFER-553). The host compiler's preprocessor removes comments and compiled-out code and expands
 * macros; nothing is compiled or executed.
 *
 * Two things are kept that plain preprocessing would lose, because the real build's configuration
 * is unknown here:
 * - Code under a conditional (other than `#if 0`) is marked `conditional`, whether or not this run
 *   kept it, so a check can refuse it as evidence. Marker identifiers are placed around each
 *   outermost conditional group before preprocessing; a marker that does not come out again was
 *   not at a real directive (say, inside a comment), and the source is refused.
 * - A macro defined or undefined under a conditional is never expanded. Its name stays in the
 *   tokens and is listed in `conditionalMacros`.
 *
 * `#include` lines are dropped: only the file itself is evidence, and a macro defined in a header
 * is not expanded. Anything else this module or the preprocessor cannot handle makes the source
 * `opaque`: nothing may be proven from it. A missing compiler is an operator error and throws.
 */
import { spawnSync } from "node:child_process";

import { memoizeBySource } from "./source-memo.js";

export interface Token {
  kind: "name" | "str" | "num" | "op";
  text: string;
  /** Inside (or standing in for) code under a preprocessor conditional. */
  conditional?: boolean;
}

export type CppTokens = Token[] & { opaque?: boolean; conditionalMacros?: Set<string> };

const COMPILERS = ["c++", "g++", "clang++"];
// -undef and -nostdinc keep the result independent of the host.
const PREPROCESS = ["-x", "c++", "-std=gnu++17", "-E", "-P", "-undef", "-nostdinc", "-w", "-"];
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const MARKER = "infer553_conditional_";
const MARKER_TOKEN = new RegExp(`^${MARKER}(begin|end)_([0-9]+)$`);

/** A directive line, allowing for a comment that ends on it: groups are the keyword and the rest. */
const DIRECTIVE = /^(?:.*\*\/)?[^\S\n]*#[^\S\n]*([a-z_]\w*)(.*)$/;

function opaque(): CppTokens {
  return Object.assign([] as Token[], { opaque: true });
}

/** The directive's text without comments, or null when a block comment runs past its line. */
function withoutComments(text: string): string | null {
  const bare = text.replace(/\/\*.*?\*\//g, " ");
  return bare.includes("/*") ? null : bare.replace(/\/\/.*$/, "");
}

/**
 * The source with markers around each outermost conditional group, conditionally defined macros
 * left undefined, and includes dropped; or null for a form this does not handle.
 */
function prepare(source: string): { text: string; conditionalMacros: Set<string>; groups: { off: boolean }[] } | null {
  let text = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  // The digraph `%:`, the trigraphs `??=` and `??/` (a splice) and a comment between `#` and its
  // keyword would hide a directive from DIRECTIVE.
  if (/[\r\0]|%:|\?\?[=/]|#\s*\/\*/.test(text) || text.includes(MARKER)) return null;
  // Translation phase 2: join spliced lines (compilers allow blanks after the backslash). Inside a
  // raw string a splice is content, which no check reads.
  text = text.replace(/\\[^\S\n]*\n/g, "");

  const lines = text.split("\n");
  const groups: { off: boolean }[] = [];
  const conditionalMacros = new Set<string>();
  const macroLines: { at: number; name: string }[] = [];
  let depth = 0;
  for (let at = 0; at < lines.length; at++) {
    const directive = DIRECTIVE.exec(lines[at]!);
    if (directive === null) continue;
    const keyword = directive[1]!;
    if (keyword === "if" || keyword === "ifdef" || keyword === "ifndef") {
      if (depth++ === 0) {
        lines[at] = `${MARKER}begin_${groups.length}\n${lines[at]!}`;
        groups.push({ off: keyword === "if" && /^\s*0+\s*$/.test(withoutComments(directive[2]!) ?? "") });
      }
    } else if (keyword.startsWith("el")) {
      if (depth === 0) return null;
      if (depth === 1) groups[groups.length - 1]!.off = false; // this branch may be compiled
    } else if (keyword === "endif") {
      if (depth === 0) return null;
      if (--depth === 0) lines[at] += `\n${MARKER}end_${groups.length - 1}`;
    } else if (keyword === "define" || keyword === "undef") {
      const name = /^(?:\s|\/\*.*?\*\/)*([A-Za-z_]\w*)/.exec(directive[2]!);
      if (name === null) return null;
      macroLines.push({ at, name: name[1]! });
      if (depth > 0) conditionalMacros.add(name[1]!);
    } else if (keyword.startsWith("include")) {
      if (withoutComments(directive[2]!) === null) return null;
      lines[at] = "";
    }
  }
  if (depth !== 0) return null;
  for (const { at, name } of macroLines) {
    if (!conditionalMacros.has(name)) continue;
    if (withoutComments(lines[at]!) === null) return null; // dropping it would expose the comment's text
    lines[at] = "";
  }
  return { text: `${lines.join("\n")}\n`, conditionalMacros, groups };
}

function runPreprocessor(text: string): string | null {
  for (const compiler of COMPILERS) {
    const child = spawnSync(compiler, PREPROCESS, {
      input: text,
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", LC_ALL: "C" },
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: 30_000,
    });
    if ((child.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
    return child.error || child.status !== 0 ? null : child.stdout;
  }
  throw new Error(`a C++ compiler (${COMPILERS.join(", ")}) is required to check C++ sources`);
}

// One preprocessed token, or white space, at the current position. Raw strings come first because
// their body may hold anything.
const TOKEN = new RegExp(
  [
    String.raw`(?<space>\s+)`,
    String.raw`(?<raw>(?:u8|[uUL])?R"(?<delim>[^()\\\s]{0,16})\([^]*?\)\k<delim>")`,
    String.raw`(?<str>(?:u8|[uUL])?"(?:[^"\\\n]|\\.)*")`,
    String.raw`(?<char>(?:u8|[uUL])?'(?:[^'\\\n]|\\.)*')`,
    String.raw`(?<name>[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)`,
    String.raw`(?<num>\.?[0-9](?:[eEpP][+-]|'?[\w.])*)`,
    String.raw`(?<op><<=|>>=|\.\.\.|::|->|&&|\|\||[=!<>+\-*/%&|^]=|\+\+|--|<%|%>|<:(?!:[^:>])|:>|[^"'\\#])`,
  ].join("|"),
  "y",
);
const DIGRAPHS: Record<string, string> = { "<%": "{", "%>": "}", "<:": "[", ":>": "]" };

function tokenize(text: string, groups: { off: boolean }[]): Token[] | null {
  const tokens: Token[] = [];
  let open: number | null = null;
  let next = 0;
  let lineStart = true;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    if (lineStart && text[TOKEN.lastIndex] === "#") {
      // Only pragmas survive preprocessing; they are not code.
      const from = TOKEN.lastIndex;
      const end = text.indexOf("\n", from);
      const line = text.slice(from, end < 0 ? text.length : end);
      if (!/^#\s*pragma\b[^"']*$/.test(line)) return null;
      TOKEN.lastIndex = from + line.length;
      continue;
    }
    const match = TOKEN.exec(text);
    if (match === null) return null; // an unclosed literal or stray character
    const { space, raw, str, char, name, num } = match.groups!;
    lineStart = space !== undefined && (space.includes("\n") || lineStart);
    if (space !== undefined) continue;
    const marker = name === undefined ? null : MARKER_TOKEN.exec(name);
    if (marker !== null) {
      // Every group must come out whole and in order.
      const group = Number(marker[2]);
      if (marker[1] === "begin") {
        if (open !== null || group !== next) return null;
        open = next++;
        // Something may be compiled here even when this run left nothing behind.
        if (!groups[group]!.off) tokens.push({ kind: "op", text: "#", conditional: true });
      } else {
        if (open !== group) return null;
        open = null;
      }
      continue;
    }
    const token: Token = raw !== undefined || str !== undefined ? { kind: "str", text: '""' }
      : char !== undefined ? { kind: "num", text: "'c'" }
      : name !== undefined ? { kind: "name", text: name }
      : num !== undefined ? { kind: "num", text: num }
      : { kind: "op", text: DIGRAPHS[match[0]] ?? match[0] };
    tokens.push(open === null ? token : { ...token, conditional: true });
  }
  return open === null && next === groups.length ? tokens : null;
}

/** Preprocess and tokenise a C++ source. Do not modify the returned array: it is remembered. */
export const lexCpp: (source: string) => CppTokens = memoizeBySource((source: string): CppTokens => {
  const prepared = prepare(source);
  const output = prepared === null ? null : runPreprocessor(prepared.text);
  const tokens = output === null ? null : tokenize(output, prepared!.groups);
  return tokens === null ? opaque() : Object.assign(tokens, { conditionalMacros: prepared!.conditionalMacros });
});
