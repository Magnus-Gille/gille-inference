/**
 * Small, non-executing lexers for the structural source checks in
 * `model-runtime-compatibility.ts`. They recognise only what those checks need (C++ switch/case
 * arms and a Python dict-literal assignment) and fail closed on anything they cannot classify.
 *
 * Scope (INFER-546): these are not C++ or Python parsers, and the checks built on them are
 * allowlists, not general analyses. A C++ check accepts only the statement forms upstream llama.cpp
 * uses, token for token (the drafter construction as the first statement of its case arm, the
 * layer-count read as `target = E;` at the top level of the drafter's own function body); a Python
 * check reads a module-level dict literal through plain-name aliases. Every other form, however
 * valid, is "not proven", so an unusual but valid source fails the gate rather than an unusual
 * invalid one passing it. The C++ lexer marks a whole source opaque on a backslash-newline splice
 * anywhere (whitespace before the newline included) or an apostrophe or backslash in a directive,
 * and records every macro name it defines: evidence that names a macro does not count. A refusal on
 * real sources is fixed by widening the accepted form deliberately, with a test.
 */

export interface Token {
  kind: "name" | "str" | "num" | "op";
  text: string;
  /** For Python string tokens: the literal's value when it is a plain (non-f, non-bytes) string. */
  value?: string;
  /** C++: inside a preprocessor conditional. */
  conditional?: boolean;
  /** Python: the first token of a logical line that starts in column 0 (module scope). */
  col0?: boolean;
  /** Python: leading column indentation of the logical line (only set on its first token). */
  indent?: number;
  /** Python: an f-/t-string whose replacement fields hold code the lexer does not model. */
  opaque?: boolean;
}

const CPP_PUNCT = ["::", "->", "<<=", ">>=", "...", "&&", "||", "==", "!=", "<=", ">=", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="];

/** Python tokens; `opaque` marks a source with an unclosed or unmodelled string (fail closed). */
export type PyTokens = Token[] & { opaque?: boolean };

/** C++ tokens; `opaque` marks a source using a form the lexer does not model (fail closed). */
export type CppTokens = Token[] & { opaque?: boolean; defines?: Set<string> };

/**
 * End index (exclusive) of a raw string literal `[u8|u|U|L]R"delim(...)delim"` starting at `i`,
 * or null when none starts there. A raw string with no closing delimiter runs to the end.
 */
function rawStringAt(source: string, i: number): number | null {
  if (i > 0 && /[A-Za-z0-9_]/.test(source[i - 1]!)) return null; // inside an identifier
  const raw = /^(?:u8|u|U|L)?R"([^()\\\s]{0,16})\(/.exec(source.slice(i, i + 24));
  if (!raw) return null;
  const close = `)${raw[1]}"`;
  const end = source.indexOf(close, i + raw[0].length);
  return end < 0 ? source.length : end + close.length;
}

/**
 * Index of the newline that ends the `//` comment starting at `i` (or the source length). A
 * backslash-newline splice (translation phase 2) continues the comment onto the next line.
 */
function lineCommentEnd(source: string, i: number): number {
  const n = source.length;
  while (i < n && source[i] !== "\n") {
    if (source[i] === "\\" && source[i + 1] === "\n") i += 2;
    else if (source[i] === "\\" && source[i + 1] === "\r" && source[i + 2] === "\n") i += 3;
    else i++;
  }
  return i;
}

/**
 * Tokenise C++: comments, string/char literals (including raw strings) and preprocessor lines are
 * not code. Code inside `#if 0` (up to its `#else`/`#elif`/`#endif`) is dropped; any other code
 * under a preprocessor conditional is kept but marked `conditional`, so a check can refuse to
 * count it as unconditional evidence.
 */
export function lexCpp(source: string): CppTokens {
  const tokens: CppTokens = [];
  // INFER-546: forms this lexer does not model fail closed instead of being guessed at. A
  // backslash-newline splice anywhere (it can continue a comment or string onto code), or an
  // apostrophe or backslash in a directive (char literals, digit separators, escapes), makes the
  // whole source opaque: no structural check may be proven from it.
  // Compilers also accept horizontal whitespace between the backslash and the newline.
  if (/\\[ \t\f\v]*\r?\n/.test(source)) tokens.opaque = true;
  // Codex r15: a leading byte-order mark is not code (the directive after it is still a
  // directive), and the digraph/trigraph spellings of `#` (`%:`, `??=`) are not modelled.
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  if (source.includes("%:") || source.includes("??=")) tokens.opaque = true;
  // Bracket digraphs (`<%` `%>` `<:` `:>`) are not tokenised as brackets (Codex r16). `<::` is not
  // a digraph unless followed by `:` or `>` ([lex.pptoken]).
  if (/<%|%>|:>|<:(?!:(?![:>]))/.test(source)) tokens.opaque = true;
  // One entry per open #if: whether the current branch is compiled out.
  const conditionals: { inactive: boolean }[] = [];
  const inactive = () => conditionals.some((c) => c.inactive);
  let i = 0;
  let lineStart = true;
  const n = source.length;
  const push = (t: Token) => {
    if (!inactive()) tokens.push(conditionals.length > 0 ? { ...t, conditional: true } : t);
  };
  while (i < n) {
    const c = source[i]!;
    if (c === "\n") {
      lineStart = true;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v") {
      i++;
      continue;
    }
    // Comments are whitespace to the preprocessor (INFER-546): a block comment, even one that
    // spans lines, leaves a directive that follows it at the start of its line.
    if (c === "/" && source[i + 1] === "/") {
      i = lineCommentEnd(source, i);
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (lineStart && c === "#") {
      // Preprocessor directive, including backslash continuations. Comments (a block comment may
      // continue it past a newline) and string literals inside it are skipped as units.
      let text = "";
      i++;
      while (i < n && source[i] !== "\n") {
        if (source[i] === "\\" && source[i + 1] === "\n") {
          i += 2;
        } else if (source[i] === "/" && source[i + 1] === "*") {
          const end = source.indexOf("*/", i + 2);
          i = end < 0 ? n : end + 2;
          text += " ";
        } else if (source[i] === "/" && source[i + 1] === "/") {
          // A backslash-newline splice continues the comment, and with it the directive.
          i = lineCommentEnd(source, i);
        } else if (source[i] === "'" || source[i] === "\\") {
          tokens.opaque = true;
          text += source[i];
          i++;
        } else if (rawStringAt(source, i) !== null) {
          // A raw string is skipped whole (its body may hold quotes or comment markers).
          const end = rawStringAt(source, i)!;
          text += '""';
          i = end;
        } else if (source[i] === '"' || source[i] === "'") {
          const quote = source[i]!;
          let j = i + 1;
          while (j < n && source[j] !== quote && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
          const closed = source[j] === quote;
          // The opacity rule covers quoted text too (Codex r17).
          if (/['\\]/.test(source.slice(i + 1, j))) tokens.opaque = true;
          text += source.slice(i, closed ? j + 1 : j);
          i = closed ? j + 1 : j;
        } else {
          text += source[i];
          i++;
        }
      }
      const directive = text.trim();
      const word = /^(\w+)\s*(.*)$/s.exec(directive);
      const kind = word?.[1] ?? "";
      if (kind === "define") {
        // Every macro name, active or not: a check refuses evidence that names one (INFER-546).
        const macro = /^[A-Za-z_]\w*/.exec(word![2]!);
        if (macro) (tokens.defines ??= new Set()).add(macro[0]);
      } else if (kind === "if" || kind === "ifdef" || kind === "ifndef") {
        conditionals.push({ inactive: kind === "if" && /^0+$/.test(word![2]!.trim()) });
      } else if ((kind === "else" || kind === "elif" || kind === "elifdef" || kind === "elifndef") && conditionals.length) {
        const top = conditionals[conditionals.length - 1]!;
        // The branch after `#if 0` may compile; it stays conditional.
        top.inactive = false;
      } else if (kind === "endif") {
        conditionals.pop();
      }
      continue;
    }
    lineStart = false;
    const rawEnd = rawStringAt(source, i);
    if (rawEnd !== null) {
      i = rawEnd;
      push({ kind: "str", text: '""' });
      continue;
    }
    const prefixed = /^(?:u8|u|U|L)(?=["'])/.exec(source.slice(i, i + 3));
    if (c === '"' || c === "'" || prefixed) {
      const start = prefixed ? i + prefixed[0].length : i;
      const quote = source[start]!;
      let j = start + 1;
      while (j < n && source[j] !== quote && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      i = j + 1;
      push({ kind: quote === '"' ? "str" : "num", text: quote === '"' ? '""' : "'c'" });
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i, i + 256));
    if (name) {
      push({ kind: "name", text: name[0] });
      i += name[0].length;
      continue;
    }
    const num = /^\.?[0-9](?:[0-9A-Za-z_.']|[eEpP][+-])*/.exec(source.slice(i, i + 128));
    if (num) {
      push({ kind: "num", text: num[0] });
      i += num[0].length;
      continue;
    }
    const punct = CPP_PUNCT.find((p) => source.startsWith(p, i)) ?? c;
    push({ kind: "op", text: punct });
    i += punct.length;
  }
  return tokens;
}

const OPENERS = new Set(["(", "[", "{"]);
const CLOSERS = new Set([")", "]", "}"]);

/** The whole case expression is one identifier, optionally qualified (`a::b::LABEL`). */
function isQualifiedLabel(expr: Token[], label: string): boolean {
  if (expr.length === 0 || expr[expr.length - 1]!.text !== label) return false;
  let k = expr[0]!.text === "::" ? 1 : 0;
  for (; k < expr.length; k += 2) {
    if (expr[k]!.kind !== "name") return false;
    if (k + 1 < expr.length && expr[k + 1]!.text !== "::") return false;
  }
  return true;
}

/** A half-open token range `[start, end)` into one token array. */
export interface TokenRange {
  start: number;
  end: number;
}

/**
 * Token ranges of every arm labelled `case <label>:` in every `switch` statement, found in one
 * linear pass. An arm runs from its label to the next label of the same switch (at the switch
 * body's own depth) or to the switch's closing brace, so code after the switch never belongs to
 * its last arm, and labels of nested switches are not peers. The case expression must be exactly
 * the (optionally qualified) enumerator, and the label must not sit under a preprocessor
 * conditional. Arms are returned as ranges, never copies, so nested matching arms cost nothing
 * extra (INFER-546). Unbalanced input yields only the arms that closed.
 */
export function cppCaseArms(tokens: CppTokens, label: string): TokenRange[] {
  const arms: TokenRange[] = [];
  interface Frame {
    bodyDepth: number;
    labels: { at: number; after: number; isTarget: boolean }[];
    /** Inside parentheses or brackets, such as a macro argument (Codex r15): never evidence. */
    discarded: boolean;
  }
  const frames: Frame[] = [];
  let depth = 0;
  let parenDepth = 0;
  let pendingSwitch: number | null = null; // depth of a `switch` keyword awaiting its body
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === "op" && OPENERS.has(t.text)) {
      if (t.text === "{" && pendingSwitch === depth) {
        frames.push({ bodyDepth: depth + 1, labels: [], discarded: parenDepth > 0 });
        pendingSwitch = null;
      }
      if (t.text !== "{") parenDepth++;
      depth++;
      continue;
    }
    if (t.kind === "op" && CLOSERS.has(t.text)) {
      depth--;
      if (t.text !== "}") parenDepth = Math.max(0, parenDepth - 1);
      const top = frames[frames.length - 1];
      if (t.text === "}" && top && depth === top.bodyDepth - 1) {
        frames.pop();
        top.labels.forEach((l, idx) => {
          if (!l.isTarget || top.discarded) return;
          const end = idx + 1 < top.labels.length ? top.labels[idx + 1]!.at : k;
          arms.push({ start: l.after, end });
        });
      }
      continue;
    }
    if (t.kind === "op" && t.text === ";" && pendingSwitch === depth) pendingSwitch = null;
    if (t.kind !== "name") continue;
    if (t.text === "switch") {
      pendingSwitch = depth;
      continue;
    }
    const top = frames[frames.length - 1];
    if ((t.text === "case" || t.text === "default") && top && depth === top.bodyDepth) {
      let colon = k + 1;
      while (colon < tokens.length && !(tokens[colon]!.kind === "op" && tokens[colon]!.text === ":")) colon++;
      const labelTokens = tokens.slice(k, Math.min(colon + 1, tokens.length));
      const isTarget = t.text === "case" && isQualifiedLabel(tokens.slice(k + 1, colon), label)
        && labelTokens.every((x) => !x.conditional && !(x.kind === "name" && tokens.defines?.has(x.text)));
      top.labels.push({ at: k, after: colon + 1, isTarget });
      k = colon;
    }
  }
  return arms;
}

/**
 * C++ keywords and alternative tokens that may never stand where these checks expect an ordinary
 * identifier (a receiver, an argument, an assignment target).
 */
const CPP_KEYWORDS = new Set([
  "alignas", "alignof", "and", "and_eq", "asm", "auto", "bitand", "bitor", "bool", "break", "case", "catch", "char",
  "class", "compl", "concept", "const", "consteval", "constexpr", "constinit", "const_cast", "continue", "co_await",
  "co_return", "co_yield", "decltype", "default", "delete", "do", "double", "dynamic_cast", "else", "enum",
  "explicit", "export", "extern", "float", "for", "friend", "goto", "if", "inline", "int", "long", "mutable",
  "namespace", "new", "noexcept", "not", "not_eq", "operator", "or", "or_eq", "private", "protected", "public",
  "register", "reinterpret_cast", "requires", "return", "short", "signed", "sizeof", "static", "static_assert",
  "static_cast", "struct", "switch", "template", "this", "thread_local", "throw", "try", "typedef", "typeid",
  "typename", "union", "unsigned", "using", "virtual", "void", "volatile", "while", "xor", "xor_eq",
  // Literals spelled as names (Codex r15): never an identifier chain.
  "nullptr", "true", "false",
]);

const conditionalPrefixes = new WeakMap<Token[], Uint32Array>();

/**
 * True when any token in `tokens[from..to)` is preprocessor-conditional. Prefix counts are
 * computed once per token array, so overlapping ranges (nested arms) cost O(1) each (INFER-546).
 */
function anyConditional(tokens: Token[], from: number, to: number): boolean {
  let prefix = conditionalPrefixes.get(tokens);
  if (prefix === undefined) {
    prefix = new Uint32Array(tokens.length + 1);
    for (let k = 0; k < tokens.length; k++) prefix[k + 1] = prefix[k]! + (tokens[k]!.conditional ? 1 : 0);
    conditionalPrefixes.set(tokens, prefix);
  }
  const lo = Math.max(0, Math.min(from, tokens.length));
  const hi = Math.max(lo, Math.min(to, tokens.length));
  return prefix[hi]! - prefix[lo]! > 0;
}

/**
 * Length of `[::]std::make_unique<[::]className>(` at `k`, or 0.
 */
function constructionAt(tokens: Token[], k: number, className: string): number {
  let j = k;
  if (tokens[j]?.text === "::") j++;
  const head = ["std", "::", "make_unique", "<"];
  if (!head.every((w, off) => tokens[j + off]?.text === w)) return 0;
  j += head.length;
  if (tokens[j]?.text === "::") j++;
  if (tokens[j]?.text !== className || tokens[j + 1]?.text !== ">" || tokens[j + 2]?.text !== "(") return 0;
  return j + 3 - k;
}

/**
 * End (exclusive) of a plain argument list starting at `j` and closed by the `)` it returns the
 * index of, or -1: comma-separated operands, each a number or an identifier chain such as
 * `config.params` or `a->b::c`, with no keyword, call, operator or nested bracket. Evaluating such
 * operands cannot transfer control (INFER-546).
 */
function plainArguments(tokens: Token[], j: number, end: number): number {
  if (tokens[j]?.text === ")") return j;
  for (;;) {
    const t = tokens[j];
    if (j >= end || t === undefined) return -1;
    if (t.kind === "num" && PLAIN_INTEGER.test(t.text)) j++;
    else if (t.kind === "name" && !CPP_KEYWORDS.has(t.text)) {
      j++;
      while ([".", "->", "::"].includes(tokens[j]?.text ?? "") && tokens[j + 1]?.kind === "name"
        && !CPP_KEYWORDS.has(tokens[j + 1]!.text)) j += 2;
    } else return -1;
    if (tokens[j]?.text === ")") return j;
    if (tokens[j]?.text !== ",") return -1;
    j++;
  }
}

/** A plain decimal integer literal: no suffix, so never a user-defined literal (`0_count`). */
const PLAIN_INTEGER = /^[0-9]+$/;

/** True when no identifier in `tokens[from..to]` is the name of a macro the source defines. */
function noMacros(tokens: CppTokens, from: number, to: number): boolean {
  const defined = tokens.defines;
  if (defined === undefined) return true;
  for (let x = from; x <= to; x++) if (tokens[x]!.kind === "name" && defined.has(tokens[x]!.text)) return false;
  return true;
}

/**
 * True when the arm's first statement constructs `className` in one of the forms upstream
 * llama.cpp uses (INFER-546), token for token:
 *   `return [::]std::make_unique<[::]className>(args);`
 *   `receiver.push_back([::]std::make_unique<[::]className>(args));` (or `->push_back`)
 * optionally as the first statement of a `{ ... }` block that opens the arm. `args` are plain
 * operands (identifier chains and numbers). The arm must hold no preprocessor-conditional code, and
 * no identifier in the statement may be a macro the source defines. Every other form, however
 * valid, is "not proven": widening it is a deliberate change with a test.
 */
export function armConstructs(tokens: CppTokens, arm: TokenRange, className: string): boolean {
  if (anyConditional(tokens, arm.start, arm.end)) return false;
  const start = tokens[arm.start]?.text === "{" ? arm.start + 1 : arm.start;
  const at = (j: number) => (j < arm.end ? tokens[j]?.text : undefined);
  let j = start;
  let pushBack = false;
  if (at(j) === "return") {
    j++;
  } else if (tokens[j]?.kind === "name" && !CPP_KEYWORDS.has(at(j)!) && (at(j + 1) === "." || at(j + 1) === "->")
    && at(j + 2) === "push_back" && at(j + 3) === "(") {
    pushBack = true;
    j += 4;
  } else return false;
  const length = constructionAt(tokens, j, className);
  if (length === 0) return false;
  j = plainArguments(tokens, j + length, arm.end);
  if (j < 0) return false;
  j++;
  if (pushBack) {
    if (at(j) !== ")") return false;
    j++;
  }
  return at(j) === ";" && noMacros(tokens, start, j);
}

/**
 * True when the arm's first statement returns `new [::]<className>(args);` with plain operands
 * (INFER-584), optionally as the first statement of a `{ ... }` block that opens the arm. The arm
 * must hold no preprocessor-conditional code, and no identifier in the statement may be a macro
 * the source defines. Like `armConstructs`, `cppCaseArms` inspects active `switch` arms anywhere
 * in the file rather than restricting to a named enclosing function.
 */
export function armReturnsNew(tokens: CppTokens, arm: TokenRange, className: string): boolean {
  if (anyConditional(tokens, arm.start, arm.end)) return false;
  const start = tokens[arm.start]?.text === "{" ? arm.start + 1 : arm.start;
  const at = (j: number) => (j < arm.end ? tokens[j]?.text : undefined);
  let j = start;
  if (at(j) !== "return" || at(j + 1) !== "new") return false;
  j += 2;
  if (at(j) === "::") j++;
  if (at(j) !== className || at(j + 1) !== "(") return false;
  j = plainArguments(tokens, j + 2, arm.end);
  if (j < 0) return false;
  j++;
  return at(j) === ";" && noMacros(tokens, start, j);
}

/**
 * Body ranges of `struct|class <name> ... { ... }` definitions (not forward declarations), or
 * null when a head names the type in a form this allowlist cannot classify (Codex r13): a
 * template specialization, or a base clause other than plain access specifiers and qualified
 * names, a qualified name (`ns::X {`), a definition that is not at file scope, or a body that
 * never closes. Attributes before the name are skipped. Any other `struct|class X` (`const struct X &d`, `struct X *p`,
 * `struct X d{}`) is an elaborated type use, not a body.
 */
const CLASS_ATTRIBUTE_HEADS = new Set(["alignas", "__attribute__", "__declspec"]);
const SIMPLE_BASE_TOKENS = new Set(["public", "protected", "private", "virtual", ",", "::"]);

export function cppClassBodies(tokens: Token[], name: string): TokenRange[] | null {
  const bodies: TokenRange[] = [];
  const skipBalanced = (j: number): number => {
    // tokens[j] is an opener; return the index after its matching closer, or -1 when it never closes.
    let depth = 0;
    for (; j < tokens.length; j++) {
      if (OPENERS.has(tokens[j]!.text)) depth++;
      else if (CLOSERS.has(tokens[j]!.text) && --depth === 0) return j + 1;
    }
    return -1;
  };
  // The drafter name must denote the class itself (Codex r17): a macro of that name, a `using`
  // alias, or a typedef/declaration that ends at the name could make an unqualified construction
  // name another type.
  if ((tokens as CppTokens).defines?.has(name)) return null;
  for (let k = 1; k < tokens.length; k++) {
    if (tokens[k]!.text !== name) continue;
    const prev = tokens[k - 1]!;
    if (prev.text === "using") return null;
    if (tokens[k + 1]?.text === ";" && (prev.kind === "name" || prev.text === ">" || prev.text === "*" || prev.text === "&")
      && prev.text !== "struct" && prev.text !== "class") return null;
  }
  let braceDepth = 0;
  let parenDepth = 0;
  for (let k = 0; k + 1 < tokens.length; k++) {
    const text = tokens[k]!.text;
    if (text === "{") braceDepth++;
    else if (text === "}") braceDepth--;
    else if (text === "(" || text === "[") parenDepth++;
    else if (text === ")" || text === "]") parenDepth = Math.max(0, parenDepth - 1);
    if (!(text === "struct" || text === "class")) continue;
    let j = k + 1;
    for (;;) {
      const t = tokens[j]?.text;
      if (t === "[" && tokens[j + 1]?.text === "[") j = skipBalanced(j);
      else if (t !== undefined && CLASS_ATTRIBUTE_HEADS.has(t) && tokens[j + 1]?.text === "(") j = skipBalanced(j + 1);
      else break;
      if (j < 0) return null;
    }
    const nameStart = j;
    if (tokens[j]?.text === "::") j++;
    if (tokens[j]?.kind !== "name") continue;
    while (tokens[j + 1]?.text === "::" && tokens[j + 2]?.kind === "name") j += 2;
    if (tokens[j]!.text !== name) {
      // A head that names the type after something else (`struct API X {`, a macro-decorated
      // head) is not classified (Codex r15).
      // A function-like decorator's arguments (`struct API(x) X {`) are skipped (Codex r16).
      for (let m = j + 1; m < tokens.length; m++) {
        const t = tokens[m]!.text;
        if (t === "(") {
          const after = skipBalanced(m);
          if (after < 0) return null;
          m = after - 1;
          continue;
        }
        if (t === "{" || t === ";" || t === ")" || t === "=" || t === "," || t === "&" || t === "*") break;
        if (t === name) return null;
      }
      continue;
    }
    const qualified = j !== nameStart;
    j++;
    if (tokens[j]?.text === "final") j++;
    const next = tokens[j]?.text;
    if (next === "<") return null;
    // A name after the class name that is a macro, or is followed by `{` (`struct X API_FINAL {}`),
    // is not classified (Codex r17).
    if (tokens[j]?.kind === "name" && ((tokens as CppTokens).defines?.has(next!) || tokens[j + 1]?.text === "{")) return null;
    if (next === ":") {
      j++;
      while (j < tokens.length && tokens[j]!.text !== "{") {
        if (tokens[j]!.kind !== "name" && !SIMPLE_BASE_TOKENS.has(tokens[j]!.text)) return null;
        j++;
      }
    } else if (next !== "{") continue;
    if (tokens[j]?.text !== "{") return null;
    // Codex r14: only an unqualified definition at file scope is the type the factory constructs
    // (`other::X` or a definition inside a namespace or function may be a different type), and only
    // a body whose closing brace exists is a definition.
    // Inside parentheses or brackets (a macro argument such as `OMIT(struct X {...};)`) is not
    // file scope either (Codex r16).
    if (qualified || braceDepth !== 0 || parenDepth !== 0) return null;
    // The head itself must be unconditional and macro-free (Codex r15): under `#if`/`#else` the
    // shared body may belong to another type.
    if (anyConditional(tokens, k, j + 1)) return null;
    for (let m = k; m <= j; m++) if (tokens[m]!.kind === "name" && (tokens as CppTokens).defines?.has(tokens[m]!.text)) return null;
    const after = skipBalanced(j);
    if (after < 0) return null;
    bodies.push({ start: j + 1, end: after - 1 });
    if (bodies.length > 1) return bodies; // callers require exactly one; stop scanning early
  }
  return bodies;
}

/** Index of the opener matching the closer at `close`, scanning back no further than `lower`. */
function matchingOpener(tokens: Token[], close: number, lower: number): number {
  let depth = 0;
  for (let j = close; j >= lower; j--) {
    const t = tokens[j]!.text;
    if (CLOSERS.has(t)) depth++;
    else if (OPENERS.has(t) && --depth === 0) return j;
  }
  return -1;
}

/**
 * True when the `{` at `open` is the body of a function or constructor: it follows the `)` of a
 * parameter or member-initializer list whose `(` follows an ordinary identifier (not a lambda's
 * `]`, not `requires`, `if`, `decltype` or another keyword).
 */
function functionBody(tokens: Token[], open: number, lower: number): boolean {
  if (tokens[open - 1]?.text !== ")") return false;
  const paren = matchingOpener(tokens, open - 1, lower);
  const name = paren > lower ? tokens[paren - 1] : undefined;
  if (name === undefined || name.kind !== "name" || CPP_KEYWORDS.has(name.text)) return false;
  // A `friend` function defined in the class is a free function, not a member (Codex r15).
  // Balanced groups in the declaration (`decltype(int{})`) are skipped (Codex r16).
  for (let j = paren - 2; j >= lower; j--) {
    const t = tokens[j]!.text;
    if (t === ")" || t === "]") {
      j = matchingOpener(tokens, j, lower);
      if (j <= lower) return false;
      continue;
    }
    if (t === ";" || t === "{" || t === "}" || t === ":") break;
    if (t === "friend") return false;
  }
  return true;
}

/** Wrappers (casts, std::max/min) accepted around the layer-count read; deeper nesting is refused. */
const MAX_LAYER_READ_WRAPPERS = 8;

/** Casts accepted around the layer-count read: `(int)` and the fixed-width integer types. */
const INTEGER_CASTS = new Set(["int", "int32_t", "uint32_t", "int64_t", "uint64_t", "size_t"]);

/**
 * End (exclusive) of a layer-count expression at `j` that evaluates `callee(...)`, or -1:
 *   E := callee(A) | (int) E | std::max(N, E) | std::max(E, N) | std::min(...) likewise
 *   A := plain operands, or one `llama_get_model(plain operands)`
 * where N is a number. Nothing else is accepted (INFER-546).
 */
function layerReadAt(tokens: Token[], j: number, end: number, callee: string, depth = 0): number {
  if (depth > MAX_LAYER_READ_WRAPPERS) return -1;
  const at = (x: number) => (x < end ? tokens[x]?.text : undefined);
  if (at(j) === callee && at(j + 1) === "(") {
    let k = j + 2;
    if (at(k) === "llama_get_model" && at(k + 1) === "(") {
      k = plainArguments(tokens, k + 2, end);
      if (k < 0) return -1;
      k++;
      return at(k) === ")" ? k + 1 : -1;
    }
    k = plainArguments(tokens, k, end);
    return k < 0 ? -1 : k + 1;
  }
  if (at(j) === "(" && INTEGER_CASTS.has(at(j + 1) ?? "") && at(j + 2) === ")") return layerReadAt(tokens, j + 3, end, callee, depth + 1);
  if (at(j) === "std" && at(j + 1) === "::" && (at(j + 2) === "max" || at(j + 2) === "min") && at(j + 3) === "(") {
    let k = j + 4;
    if (tokens[k]?.kind === "num" && PLAIN_INTEGER.test(tokens[k]!.text) && at(k + 1) === ",") {
      k = layerReadAt(tokens, k + 2, end, callee, depth + 1);
      if (k < 0) return -1;
    } else {
      k = layerReadAt(tokens, k, end, callee, depth + 1);
      if (k < 0 || at(k) !== "," || tokens[k + 1]?.kind !== "num" || !PLAIN_INTEGER.test(tokens[k + 1]!.text)) return -1;
      k += 2;
    }
    return at(k) === ")" ? k + 1 : -1;
  }
  return -1;
}

/**
 * True when `body` (a class body) holds a statement `target = E;` that reads the layer count
 * through `callee` (see `layerReadAt`), standing at the top level of one of the class's own
 * function or constructor bodies (INFER-546). The statement starts after `;`, `{` or `}`, no
 * preprocessor-conditional token appears from the body's `{` through it, and none of its
 * identifiers is a macro the source defines.
 * Every other form, however valid, is "not proven".
 */
export function hasCall(tokens: CppTokens, body: TokenRange, callee: string): boolean {
  const stack: number[] = [];
  // Each body's opening brace is classified once (a rescan per assignment is quadratic).
  const bodies = new Map<number, boolean>();
  for (let k = body.start; k < body.end; k++) {
    const t = tokens[k]!;
    if (t.kind === "op" && OPENERS.has(t.text)) {
      stack.push(k);
      continue;
    }
    if (t.kind === "op" && CLOSERS.has(t.text)) {
      stack.pop();
      continue;
    }
    if (stack.length !== 1 || t.kind !== "name" || CPP_KEYWORDS.has(t.text) || tokens[k + 1]?.text !== "=") continue;
    const open = stack[0]!;
    const prev = tokens[k - 1]!.text;
    if (tokens[open]!.text !== "{" || tokens[open]!.conditional || !(prev === ";" || prev === "{" || prev === "}")) continue;
    let isFunction = bodies.get(open);
    if (isFunction === undefined) {
      isFunction = functionBody(tokens, open, body.start);
      bodies.set(open, isFunction);
    }
    if (!isFunction) continue;
    const end = layerReadAt(tokens, k + 2, body.end, callee);
    if (end < 0 || tokens[end]?.text !== ";") continue;
    // Any conditional token from the body's `{` through the statement could remove a `;` or `}`
    // that makes the assignment a statement of its own (INFER-546).
    if (!anyConditional(tokens, open, end + 1) && noMacros(tokens, k, end)) return true;
  }
  return false;
}

/**
 * True when every replacement field of an f-/t-string body is a plain name or attribute chain,
 * optionally with `!r`/`!s`/`!a` and a format spec. `{{` and `}}` are literal only outside a
 * field; any brace inside a field (a nested field in a format spec is evaluated code) refuses
 * the string (INFER-546).
 */
function simpleReplacementFields(body: string): boolean {
  let i = 0;
  while (i < body.length) {
    const c = body[i]!;
    if (c === "}") {
      if (body[i + 1] !== "}") return false;
      i += 2;
      continue;
    }
    if (c !== "{") {
      i++;
      continue;
    }
    if (body[i + 1] === "{") {
      i += 2;
      continue;
    }
    const close = body.indexOf("}", i + 1);
    if (close < 0) return false;
    const field = body.slice(i + 1, close);
    if (field.includes("{")) return false;
    if (!/^\s*[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*\s*(?:![rsa])?(?::[^{}]*)?$/.test(field)) return false;
    i = close + 1;
  }
  return true;
}

const MAX_PY_INTERP_DEPTH = 64;

/**
 * Scan one `{...}` replacement field inside a Python 3.12+ (PEP 701) f-/t-string, starting right
 * after the opening `{`. Handles nested strings (including same-delimiter quotes), comments,
 * newlines, balanced `()`/`[]`/`{}`, and format specs after a top-level `:`.
 * Returns `{ end, ok }` where `end` is just past the closing `}`.
 */
function scanPythonField(source: string, start: number, depth: number): { end: number; ok: boolean } {
  if (depth > MAX_PY_INTERP_DEPTH) return { end: source.length, ok: false };
  const n = source.length;
  let j = start;
  let exprDepth = 0;
  let inFormatSpec = false;
  while (j < n) {
    const c = source[j]!;
    if (inFormatSpec) {
      if (c === "}") return { end: j + 1, ok: true };
      if (c === "{") {
        const nested = scanPythonField(source, j + 1, depth);
        if (!nested.ok) return nested;
        j = nested.end;
        continue;
      }
      j++;
      continue;
    }
    if (c === "#") {
      while (j < n && source[j] !== "\n") j++;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      exprDepth++;
      j++;
      continue;
    }
    if (c === ")" || c === "]") {
      if (exprDepth === 0) return { end: j, ok: false };
      exprDepth--;
      j++;
      continue;
    }
    if (c === "}") {
      if (exprDepth === 0) return { end: j + 1, ok: true };
      exprDepth--;
      j++;
      continue;
    }
    if (c === ":" && exprDepth === 0) {
      inFormatSpec = true;
      j++;
      continue;
    }
    const str = /^([rRbBuUfFtT]{0,2})('''|"""|'|")/.exec(source.slice(j, j + 5));
    if (str && (str[1]!.length === 0 || j === 0 || !/[A-Za-z0-9_]/.test(source[j - 1]!))) {
      const nestedPrefix = str[1]!.toLowerCase();
      const nestedQuote = str[2]!;
      const bodyStart = j + str[0].length;
      if (/[ft]/.test(nestedPrefix)) {
        const nested = scanPythonInterpolatedString(
          source,
          bodyStart,
          nestedQuote,
          nestedPrefix.includes("r"),
          depth + 1,
        );
        if (!nested.ok) return { end: nested.end, ok: false };
        j = nested.end + nestedQuote.length;
      } else {
        let k = bodyStart;
        let ok = false;
        while (k < n) {
          if (source.startsWith(nestedQuote, k)) {
            ok = true;
            break;
          }
          if (nestedQuote.length === 1 && source[k] === "\n") break;
          if (source[k] === "\\") {
            k += source[k + 1] === "\r" && source[k + 2] === "\n" ? 3 : 2;
            continue;
          }
          k++;
        }
        if (!ok) return { end: k, ok: false };
        j = k + nestedQuote.length;
      }
      continue;
    }
    j++;
  }
  return { end: n, ok: false };
}

/**
 * Scan the body of a Python 3.12+ (PEP 701) f-/t-string starting just past its opening quote.
 * Returns `{ end, ok, body }` where `end` is the index of the closing quote when `ok` is true.
 */
function scanPythonInterpolatedString(
  source: string,
  start: number,
  quote: string,
  isRaw: boolean,
  depth = 0,
): { end: number; ok: boolean; body: string } {
  if (depth > MAX_PY_INTERP_DEPTH) return { end: source.length, ok: false, body: "" };
  const n = source.length;
  let j = start;
  while (j < n) {
    if (source.startsWith(quote, j)) {
      return { end: j, ok: true, body: source.slice(start, j) };
    }
    const c = source[j]!;
    if (quote.length === 1 && c === "\n") {
      return { end: j, ok: false, body: source.slice(start, j) };
    }
    if (c === "\\") {
      if (!isRaw && source[j + 1] === "N" && source[j + 2] === "{") {
        const close = source.indexOf("}", j + 3);
        const nl = quote.length === 1 ? source.indexOf("\n", j + 3) : -1;
        if (close < 0 || (nl >= 0 && nl < close)) {
          const end = close < 0 ? (nl >= 0 ? nl : n) : nl;
          return { end, ok: false, body: source.slice(start, end) };
        }
        j = close + 1;
        continue;
      }
      if (source[j + 1] === "\\" || source[j + 1] === "'" || source[j + 1] === "\"") {
        j += 2;
        continue;
      }
      if (!isRaw && (source[j + 1] === "\n" || (source[j + 1] === "\r" && source[j + 2] === "\n"))) {
        j += source[j + 1] === "\n" ? 2 : 3;
        continue;
      }
      // Never swallow `{` (PEP 701: `f"\{x}"` and `rf"\{x}"` start a replacement field).
      j += 1;
      continue;
    }
    if (c === "{") {
      if (source[j + 1] === "{") {
        j += 2;
        continue;
      }
      const field = scanPythonField(source, j + 1, depth);
      if (!field.ok) return { end: field.end, ok: false, body: source.slice(start, field.end) };
      j = field.end;
      continue;
    }
    j++;
  }
  return { end: n, ok: false, body: source.slice(start, n) };
}

/**
 * Tokenise Python enough to read literals: comments, strings (all prefixes, triple quotes, and
 * PEP 701 f-/t-strings), brackets, indentation, and logical lines. A `"\n"` op token ends each
 * logical line outside brackets; the first token of a logical line carries its column `indent`
 * and is marked `col0` when `indent === 0` (module scope). Any unclosed or over-nested string
 * marks the whole returned `PyTokens` array `opaque` so callers fail closed.
 */
export function lexPython(source: string): PyTokens {
  const tokens: PyTokens = [];
  let i = 0;
  const n = source.length;
  let depth = 0;
  let atLineStart = true;
  let lineIndent = 0;
  const push = (t: Token) => {
    if (atLineStart) {
      tokens.push(lineIndent === 0 ? { ...t, col0: true, indent: 0 } : { ...t, indent: lineIndent });
      atLineStart = false;
    } else tokens.push(t);
  };
  while (i < n) {
    const c = source[i]!;
    if (c === "#") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (c === "\\" && (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))) {
      i += source[i + 1] === "\n" ? 2 : 3;
      continue;
    }
    if (c === "\n") {
      if (depth === 0) {
        if (!atLineStart) tokens.push({ kind: "op", text: "\n" });
        atLineStart = true;
        lineIndent = 0;
      }
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f") {
      if (atLineStart) {
        if (c === " ") lineIndent += 1;
        else if (c === "\t") lineIndent = Math.floor(lineIndent / 8 + 1) * 8;
        else if (c === "\f") lineIndent = 0;
      }
      i++;
      continue;
    }
    const str = /^([rRbBuUfFtT]{0,2})('''|"""|'|")/.exec(source.slice(i, i + 5));
    if (str) {
      const prefix = str[1]!.toLowerCase();
      const quote = str[2]!;
      if (/[ft]/.test(prefix)) {
        const scanned = scanPythonInterpolatedString(source, i + str[0].length, quote, prefix.includes("r"));
        if (!scanned.ok) tokens.opaque = true;
        i = scanned.ok ? scanned.end + quote.length : scanned.end;
        // An f-/t-string's replacement fields are code. Only plain names and attribute chains (with
        // an optional conversion and format spec) are modelled; anything else (a call, a walrus, a
        // subscript, or an unclosed literal) marks the token opaque (INFER-546 / INFER-584).
        // A t-string keeps its interpolated values as objects (Python 3.14+), so any replacement
        // field in one could alias the map: not modelled (Codex r15).
        const interpolated = !scanned.ok
          || !simpleReplacementFields(scanned.body)
          || (prefix.includes("t") && scanned.body.replace(/\{\{|\}\}/g, "").includes("{"));
        push({ kind: "str", text: "str", ...(interpolated ? { opaque: true } : {}) });
        continue;
      }
      let j = i + str[0].length;
      let body = "";
      let ok = false;
      while (j < n) {
        if (source.startsWith(quote, j)) {
          ok = true;
          break;
        }
        if (quote.length === 1 && source[j] === "\n") break;
        if (source[j] === "\\") {
          body += source.slice(j, j + 2);
          j += 2;
          continue;
        }
        body += source[j];
        j++;
      }
      if (!ok) tokens.opaque = true;
      i = ok ? j + quote.length : j;
      const plain = ok && (prefix === "r" || (prefix === "" && !body.includes("\\")));
      push({ kind: "str", text: "str", ...(plain ? { value: body } : {}) });
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i, i + 256));
    if (name) {
      push({ kind: "name", text: name[0] });
      i += name[0].length;
      continue;
    }
    const num = /^\.?[0-9][0-9A-Za-z_.]*/.exec(source.slice(i, i + 128));
    if (num) {
      push({ kind: "num", text: num[0] });
      i += num[0].length;
      continue;
    }
    const op =
      ["**=", "//=", ">>=", "<<=", "**", "//", "==", "!=", "<=", ">=", "->", ":=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "@="].find(
        (p) => source.startsWith(p, i)
      ) ?? c;
    if (op === "(" || op === "[" || op === "{") depth++;
    else if ((op === ")" || op === "]" || op === "}") && depth > 0) depth--;
    push({ kind: "op", text: op });
    i += op.length;
  }
  return tokens;
}

const MUTATING_METHODS = new Set(["update", "pop", "popitem", "setdefault", "clear", "__setitem__", "__delitem__", "__ior__"]);
const COMPARISONS = new Set(["==", "!=", "<=", ">="]);

function isAssignOp(t: Token | undefined): boolean {
  return t?.kind === "op" && t.text.endsWith("=") && !COMPARISONS.has(t.text);
}

/** True when the use of a name at `k` writes through it (item assignment, del, mutating method). */
function writesThrough(tokens: Token[], k: number, start: number): boolean {
  const prev = tokens[k - 1]?.text;
  if (prev === "del" || prev === "global" || prev === "nonlocal") return true;
  if (tokens[start]?.text === "del") return true;
  const next = tokens[k + 1];
  if (next?.text === "." && MUTATING_METHODS.has(tokens[k + 2]?.text ?? "")) return true;
  if (next?.text === "[") {
    let close = k + 1;
    let d = 0;
    for (; close < tokens.length; close++) {
      if (tokens[close]!.text === "[") d++;
      else if (tokens[close]!.text === "]" && --d === 0) break;
    }
    if (isAssignOp(tokens[close + 1])) return true;
  }
  return false;
}

/** Names that rebind or mutate module state reflectively; any of them refuses the module. */
const PYTHON_REFLECTIVE = new Set([
  "global", "nonlocal", "exec", "eval", "setattr", "delattr", "globals", "locals", "vars", "__dict__",
  // Object-graph access can recover the dict behind a view (Codex r16).
  "gc", "ctypes", "get_referents", "get_referrers",
  // Attribute and module lookup by string (Codex r17).
  "getattr", "__getattribute__", "modules",
]);

/** Python's hard keywords: never an assignment target. */
const PYTHON_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
  "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

interface AssignmentChain {
  /** Top-level `=` positions on the logical line, in order. */
  equals: number[];
  /** For each `=` in order: the plain-name target before it, or null when that target is not plain. */
  targets: Array<string | null>;
  /** Position of the first `=` whose target is not a plain name (Infinity when none). */
  badAt: number;
  /** How many leading targets have already been handed out by `newChainTargetsBefore`. */
  consumed: number;
  /** Position of the first top-level augmented assignment operator (`+=`, `|=`, ...), or Infinity. */
  augmented: number;
  /** The line has `for`, `with`, `as` or `del`, whose targets bind or unbind without `=` (Codex r15, r16). */
  bindsTargets: boolean;
}

/**
 * Parse the assignment chain of the simple statement starting at `start` once (INFER-546). The
 * statement ends at the end of its logical line or at a top-level `;`.
 */
function assignmentChain(tokens: Token[], start: number): AssignmentChain {
  const equals: number[] = [];
  let augmented = Infinity;
  let bindsTargets = false;
  let depth = 0;
  for (let j = start; j < tokens.length && tokens[j]!.text !== "\n"; j++) {
    const t = tokens[j]!.text;
    if (t === ";" && depth === 0) break;
    if (t === "for" || t === "with" || t === "as" || t === "del") bindsTargets = true;
    if (t === "(" || t === "[" || t === "{") depth++;
    else if (t === ")" || t === "]" || t === "}") depth--;
    else if (t === "=" && depth === 0 && tokens[j]!.kind === "op") equals.push(j);
    else if (depth === 0 && augmented === Infinity && isAssignOp(tokens[j])) augmented = j;
  }
  const targets: Array<string | null> = [];
  let badAt = Infinity;
  let from = start;
  for (const [index, eq] of equals.entries()) {
    const head = tokens[from];
    // `else: x = ...` is a compound-statement header, not an annotated target (INFER-546).
    const plain = head?.kind === "name" && !PYTHON_KEYWORDS.has(head.text)
      && (eq === from + 1 || (index === 0 && tokens[from + 1]?.text === ":"));
    targets.push(plain ? head.text : null);
    if (!plain && badAt === Infinity) badAt = eq;
    from = eq + 1;
  }
  return { equals, targets, badAt, consumed: 0, augmented, bindsTargets };
}

/** Methods that only read a mapping. */
const PYTHON_READ_METHODS = new Set(["keys", "values", "items", "get", "copy"]);

function isStatementEnd(t: Token | undefined): boolean {
  return t === undefined || t.text === "\n" || t.text === ";";
}

/**
 * True when the tracked name at `k` is used in one of the read forms the scan models (Codex r13):
 * `X.keys()`-style read methods; `X["key"]` or `X[name]` not followed by another subscript,
 * attribute, call or assignment; membership or iteration (`in X`); the single argument of a reading
 * builtin (`len(X)`); or the whole right-hand side of a plain binding (`a = X`, `a = B if c else X`),
 * which the alias scan then follows.
 */
function classifyUse(tokens: Token[], k: number, chain: AssignmentChain): "read" | "alias" | null {
  const read = isClassifiedRead(tokens, k, chain);
  if (read) return "read";
  const prev = tokens[k - 1]?.text;
  const lastEquals = chain.equals[chain.equals.length - 1];
  if (lastEquals === undefined || k < lastEquals || !isStatementEnd(tokens[k + 1])) return null;
  if (prev === "=") return k - 1 === lastEquals ? "alias" : null;
  if (prev !== "else") return null;
  // The conditional must be the whole right-hand side (Codex r17): no yield, await or lambda.
  for (let j = lastEquals + 1; j < k; j++) if (["yield", "await", "lambda"].includes(tokens[j]!.text)) return null;
  return "alias";
}

function isClassifiedRead(tokens: Token[], k: number, chain: AssignmentChain): boolean {
  const next = tokens[k + 1]?.text;
  const prev = tokens[k - 1]?.text;
  if (next === ".") return PYTHON_READ_METHODS.has(tokens[k + 2]?.text ?? "") && tokens[k + 3]?.text === "(";
  if (next === "[") {
    const inner = tokens[k + 2];
    if (!(inner?.kind === "str" || inner?.kind === "name") || tokens[k + 3]?.text !== "]") return false;
    const after = tokens[k + 4];
    // On a line with `for`/`with`/`as`, the subscript may be a binding target (Codex r15).
    return !chain.bindsTargets && !["[", ".", "("].includes(after?.text ?? "") && !isAssignOp(after);
  }
  // Membership or iteration (`k in X`, `for k in X`) runs the dict's own __contains__/__iter__.
  // Nothing else is a read (Codex r14): not a call argument (a builtin's name can be rebound), not a
  // comparison operand (__eq__ can return its operand), not the left of `in`.
  // The map must be the whole operand (Codex r15): `for r in X, Y:` iterates a tuple of maps.
  return prev === "in" && IN_OPERAND_END.has(next ?? "\n");
}

/** Tokens that may follow the map when it is the whole right operand of `in`. */
const IN_OPERAND_END = new Set([":", "\n", ";", ")", "]", "}", "for"]);

/** True when every assignment target before token `k` on the chain's line is a plain name. */
function plainTargetsBefore(chain: AssignmentChain, k: number): boolean {
  return chain.badAt >= k;
}

/**
 * The plain-name targets before token `k` not handed out by an earlier call for the same line
 * (`a = b = ...` gives a, b), so a long chain is walked once in total; null when a target before
 * `k` is not a plain name.
 */
function newChainTargetsBefore(chain: AssignmentChain, k: number): string[] | null {
  if (!plainTargetsBefore(chain, k)) return null;
  const out: string[] = [];
  let e = chain.consumed;
  for (; e < chain.equals.length && chain.equals[e]! < k; e++) out.push(chain.targets[e]!);
  chain.consumed = e;
  return out;
}

/**
 * The value `name[key]` takes from the unconditional module-scope dict literal `name = {...}`
 * (optionally annotated), reading the literal without executing it. Python keeps the last
 * duplicate key, so the last entry wins. Returns null (fail closed) when:
 * - the column-0 assignment is missing, or the name is bound anywhere else (any scope, any form);
 * - the literal holds anything other than plain string keys and values;
 * - the name, or an alias bound to it as a whole right-hand side (`a = name`, `a = b = name`,
 *   `a = B if c else name`), is used in any form other than an allowlisted read (see
 *   `isClassifiedRead`): item assignment, `del`, a mutating or unknown method, an argument to an
 *   unknown function, a container display, and so on;
 * - the module uses an assignment expression (`:=`), `global`/`nonlocal`, reflective access
 *   (`setattr`, `globals()`, `vars()`, `exec`, ...), or an f-/t-string replacement field other than
 *   a plain name or attribute chain, anywhere.
 */
export function pythonDictLiteralValue(source: string, name: string, key: string): string | null {
  const tokens = lexPython(source);
  if (tokens.opaque === true) return null;
  // INFER-546: forms that can bind or mutate a name without a plain assignment the alias scan
  // models (an assignment expression, a global/nonlocal declaration, reflective access) make the
  // whole module "not proven".
  if (tokens.some((t, i) => t.opaque === true || (t.kind === "op" && t.text === ":=")
    || (t.kind === "name" && PYTHON_REFLECTIVE.has(t.text))
    // A wildcard import can rebind the map without naming it (Codex r15).
    || (t.text === "*" && tokens[i - 1]?.text === "import"))) return null;
  let assignment = -1;
  const tracked = new Set([name]);
  // First token of each token's simple statement (a logical line, split at top-level `;`),
  // computed once: a per-token walk back is quadratic.
  const lineStarts: number[] = new Array(tokens.length);
  for (let k = 0, start = 0, depth = 0; k < tokens.length; k++) {
    lineStarts[k] = start;
    const t = tokens[k]!.text;
    if (t === "(" || t === "[" || t === "{") depth++;
    else if (t === ")" || t === "]" || t === "}") depth = Math.max(0, depth - 1);
    if (t === "\n") {
      start = k + 1;
      depth = 0;
    } else if (t === ";" && depth === 0) start = k + 1;
  }
  const chains = new Map<number, AssignmentChain>();
  const chainAt = (start: number): AssignmentChain => {
    let chain = chains.get(start);
    if (chain === undefined) {
      chain = assignmentChain(tokens, start);
      chains.set(start, chain);
    }
    return chain;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k]!;
      if (t.kind !== "name" || !tracked.has(t.text)) continue;
      // An attribute spelled like a tracked alias (`Converter.registry` after a class-body
      // `registry = TEXT_MODEL_MAP`) may be that alias: not modelled (Codex r16). An attribute
      // named like the map itself belongs to another object.
      // Codex r17: a dotted name spelled like the map may be the same binding
      // (`sys.modules[__name__].TEXT_MODEL_MAP`), so any dotted use is not modelled either.
      if (tokens[k - 1]?.text === ".") return null;
      const start = lineStarts[k]!;
      const next = tokens[k + 1];
      if (t.text === name) {
        const isBinding =
          isAssignOp(next) || (start === k && next?.text === ":") || next?.text === ":=" ||
          ["as", "for", "import", "def", "class"].includes(tokens[k - 1]?.text ?? "");
        if (isBinding) {
          if (start !== k || !t.col0 || !(next?.text === "=" || next?.text === ":")) return null;
          if (assignment >= 0 && assignment !== k) return null;
          assignment = k;
          continue;
        }
      } else if (start === k && (next?.text === "=" || next?.text === ":")) {
        continue; // rebinding an alias (not an item of it) is harmless
      } else if (next?.text === "=" && tokens[k - 1]?.text === "=" && plainTargetsBefore(chainAt(start), k)) {
        continue; // a later target of a plain-name chain (`a = b = ...`): a rebinding, not a write
      }
      // INFER-546: anywhere else on the left of a top-level `=` (inside a tuple, list or
      // parenthesised target, a subscript, an annotation) the name may be written through in a
      // form the scan does not model: not proven.
      const chain = chainAt(start);
      const equals = chain.equals;
      if (equals.length > 0 && k < equals[equals.length - 1]!) return null;
      // Codex r12: likewise anywhere left of an augmented assignment (`v[0]["k"] += ...`), at any
      // subscript depth.
      if (chain.augmented !== Infinity && k < chain.augmented) return null;
      if (writesThrough(tokens, k, start) || isAssignOp(next)) return null; // e.g. `alias |= overrides`
      // Codex r13: every remaining use must be an allowlisted read or a whole-right-hand-side alias;
      // anything else (a method call after a subscript, an argument to an unknown function, a
      // container display) is not proven.
      const use = classifyUse(tokens, k, chain);
      if (use === null) return null;
      // `a = b = <expression mentioning a tracked name>` makes every target an alias (INFER-546).
      // A target that is not a plain name (subscript, attribute, tuple) cannot be followed: fail closed.
      // Only a whole right-hand side (`a = X`, `a = b = X`, `a = B if c else X`) binds new names to
      // the map itself; a read yields a key, value or copy, which cannot write through to it.
      if (use === "alias" && start !== k) {
        const targets = newChainTargetsBefore(chainAt(start), k);
        if (targets === null) return null;
        for (const target of targets) {
          if (!tracked.has(target)) {
            tracked.add(target);
            changed = true;
          }
        }
      }
    }
  }
  if (assignment < 0) return null;
  // Skip the optional annotation up to the top-level `=`, which must be followed by `{`.
  let k = assignment + 1;
  let d = 0;
  for (; k < tokens.length; k++) {
    const t = tokens[k]!.text;
    if (t === "\n") return null;
    if (t === "(" || t === "[" || t === "{") d++;
    else if (t === ")" || t === "]" || t === "}") d--;
    else if (t === "=" && d === 0) break;
  }
  if (tokens[k + 1]?.text !== "{") return null;
  // Parse `{ "k": "v", ... }` strictly.
  let value: string | null = null;
  let p = k + 2;
  for (;;) {
    if (tokens[p]?.text === "}") break;
    const kTok = tokens[p];
    const colon = tokens[p + 1];
    const vTok = tokens[p + 2];
    if (kTok?.kind !== "str" || kTok.value === undefined || colon?.text !== ":") return null;
    if (vTok?.kind !== "str" || vTok.value === undefined) return null;
    p += 3;
    if (kTok.value === key) value = vTok.value;
    if (tokens[p]?.text === ",") {
      p++;
      continue;
    }
    if (tokens[p]?.text === "}") break;
    return null;
  }
  // The statement must end after the closing brace.
  const tail = tokens[p + 1];
  if (tail !== undefined && tail.text !== "\n" && tail.text !== ";") return null;
  return value;
}
