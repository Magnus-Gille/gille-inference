/**
 * Small, non-executing lexers for the structural source checks in
 * `model-runtime-compatibility.ts`. They recognise only what those checks need (C++ switch/case
 * arms and a Python dict-literal assignment) and fail closed on anything they cannot classify.
 *
 * Scope (INFER-546): these are not C++ or Python parsers. A check accepts only the narrow forms
 * real llama.cpp uses (a straight-line `std::make_unique<D>(...)` statement in a plain case arm, a
 * direct call in an expression context, a module-level dict literal read through plain-name
 * aliases) and refuses every other form, so an unusual but valid source fails the gate rather
 * than an unusual invalid one passing it. The C++ lexer marks a whole source opaque (nothing is
 * proven from it) on a backslash-newline splice anywhere (whitespace before the newline included),
 * or an apostrophe or backslash in a directive. A case arm with any preprocessor-conditional code
 * proves nothing, and constructions count only at statement level or in the argument list of a
 * call that cannot be read as a declaration. A refusal
 * on real sources is fixed by widening the accepted form deliberately, with a test.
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
}

const CPP_PUNCT = ["::", "->", "<<=", ">>=", "...", "&&", "||", "==", "!=", "<=", ">=", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="];

/** C++ tokens; `opaque` marks a source using a form the lexer does not model (fail closed). */
export type CppTokens = Token[] & { opaque?: boolean };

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
      if (kind === "if" || kind === "ifdef" || kind === "ifndef") {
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
export function cppCaseArms(tokens: Token[], label: string): TokenRange[] {
  const arms: TokenRange[] = [];
  interface Frame {
    bodyDepth: number;
    labels: { at: number; after: number; isTarget: boolean }[];
  }
  const frames: Frame[] = [];
  let depth = 0;
  let pendingSwitch: number | null = null; // depth of a `switch` keyword awaiting its body
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === "op" && OPENERS.has(t.text)) {
      if (t.text === "{" && pendingSwitch === depth) {
        frames.push({ bodyDepth: depth + 1, labels: [] });
        pendingSwitch = null;
      }
      depth++;
      continue;
    }
    if (t.kind === "op" && CLOSERS.has(t.text)) {
      depth--;
      const top = frames[frames.length - 1];
      if (t.text === "}" && top && depth === top.bodyDepth - 1) {
        frames.pop();
        top.labels.forEach((l, idx) => {
          if (!l.isTarget) return;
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
        && labelTokens.every((x) => !x.conditional);
      top.labels.push({ at: k, after: colon + 1, isTarget });
      k = colon;
    }
  }
  return arms;
}

const EXIT_KEYWORDS = new Set(["break", "return", "continue", "throw", "goto", "co_return"]);
const UNEVALUATED = new Set(["decltype", "sizeof", "noexcept", "typeid", "alignof", "requires", "static_assert"]);
/** Keywords that make the rest of their statement conditional or repeated. */
const CONTROL_KEYWORDS = new Set(["if", "else", "while", "for", "do", "switch", "try", "catch", "co_await", "co_yield"]);
/** Keywords after which an expression starts (not declaration specifiers such as `decltype`). */
const EXPRESSION_INTRODUCERS = new Set(["return", "co_return", "co_await", "co_yield", "throw", "case", "else", "do"]);
/** Operators after which the right operand is evaluated only conditionally. */
const CONDITIONAL_OPS = new Set(["?", "&&", "||"]);
/** The alternative spellings of `&&` and `||` (lexed as names). */
const CONDITIONAL_WORDS = new Set(["and", "or"]);
/** Tokens after which a `{` opens a statement block (not a braced initializer). */
const BLOCK_AFTER = new Set([";", "{", "}", ":", ")", "else", "do", "try"]);
/** Tokens after which a `{` opens a plain, unconditional compound statement. */
const PLAIN_BLOCK_AFTER = new Set([";", "{", "}", ":"]);

/**
 * Length of `[::]std::make_unique<[::]className>(` at `k`, or 0. The template argument may carry a
 * leading global qualifier; another namespace or a member access before `std` does not count.
 */
function constructionAt(tokens: Token[], k: number, className: string): number {
  let j = k;
  const prevToken = tokens[k - 1];
  const prev = prevToken?.text;
  if (prev === "::" || prev === "." || prev === "->") return 0;
  if (tokens[j]?.text === "::") {
    // A leading global qualifier only at an expression start: `vendor::std::...` is another namespace.
    if (prevToken !== undefined && ((prevToken.kind === "name" && !EXPRESSION_INTRODUCERS.has(prevToken.text))
      || prev === ">" || prev === ")" || prev === "]")) return 0;
    j++;
  }
  const head = ["std", "::", "make_unique", "<"];
  if (!head.every((w, off) => tokens[j + off]?.text === w)) return 0;
  j += head.length;
  if (tokens[j]?.text === "::") j++;
  if (tokens[j]?.text !== className || tokens[j + 1]?.text !== ">" || tokens[j + 2]?.text !== "(") return 0;
  j += 3;
  for (let x = k; x < j; x++) if (tokens[x]!.conditional) return 0;
  return j - k;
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
 * For each token of `range`, whether it sits inside an unevaluated operand: an enclosing `(` right
 * after `decltype`, `sizeof`, ... at any depth, or an enclosing requires-expression body. Every
 * enclosing bracket counts, so braces or statements earlier in the same operand (a braced
 * initializer, a lambda body) cannot hide the unevaluated context. One forward pass keeps a check
 * linear in the range (INFER-546).
 */
function unevaluatedFlags(tokens: Token[], range: TokenRange): Uint8Array {
  const flags = new Uint8Array(Math.max(0, range.end - range.start));
  const stack: Array<{ index: number; unevaluated: boolean }> = [];
  /** Opener index of the bracket closed by the token at each index (only `)` is looked up). */
  const openerOf = new Map<number, number>();
  for (let k = range.start; k < range.end; k++) {
    const inside = stack.length > 0 && stack[stack.length - 1]!.unevaluated;
    flags[k - range.start] = inside ? 1 : 0;
    const t = tokens[k]!.text;
    if (OPENERS.has(t)) {
      const before = k > range.start ? tokens[k - 1]!.text : "";
      let own = t === "(" && UNEVALUATED.has(before);
      if (t === "{") {
        if (before === "requires") own = true;
        else if (before === ")") {
          const open = openerOf.get(k - 1);
          if (open !== undefined && open > range.start && tokens[open - 1]!.text === "requires") own = true;
        }
      }
      stack.push({ index: k, unevaluated: inside || own });
    } else if (CLOSERS.has(t) && stack.length > 0) {
      openerOf.set(k, stack.pop()!.index);
    }
  }
  return flags;
}

/**
 * True when the `(` at `k` opens the argument list of a call that cannot be read as a declaration
 * (INFER-546). The callee is a name, or a template-id `name<...>`, optionally qualified, reached
 * through `.`/`->` or standing where an expression starts. A type-like token before it (a name such
 * as `void`, `>`, `*`, `&`, `)`, `]`) could make the parentheses a parameter list, whose default
 * arguments are not evaluated, so those are refused (failing closed on a few real expressions).
 */
function callArgumentList(tokens: Token[], k: number, lower: number): boolean {
  let callee = k - 1;
  if (callee < lower) return false;
  if (tokens[callee]!.text === ">") {
    let depth = 0;
    for (; callee >= lower; callee--) {
      const t = tokens[callee]!.text;
      if (t === ">") depth++;
      else if (t === "<" && --depth === 0) break;
      else if (t === ";" || t === "{" || t === "}") return false;
    }
    callee--;
  }
  const name = tokens[callee];
  if (callee < lower || name === undefined || name.kind !== "name"
    || CONTROL_KEYWORDS.has(name.text) || UNEVALUATED.has(name.text) || EXPRESSION_INTRODUCERS.has(name.text)) return false;
  let j = callee;
  while (j - 2 >= lower && tokens[j - 1]!.text === "::" && tokens[j - 2]!.kind === "name") j -= 2;
  if (j - 1 >= lower && tokens[j - 1]!.text === "::") j--;
  if (j - 1 < lower) return true; // at the arm's start: a statement start
  const before = tokens[j - 1]!;
  if (before.text === "." || before.text === "->") return true;
  if (before.kind === "name") return EXPRESSION_INTRODUCERS.has(before.text);
  return !DECLARATOR_BEFORE.has(before.text);
}

/** Tokens that can end a type, so a name after them may be declared rather than called. */
const DECLARATOR_BEFORE = new Set([">", "*", "&", "&&", ")", "]", "::"]);

/**
 * True when the arm evaluates `std::make_unique<className>(...)` unconditionally (INFER-546):
 * - before the arm's first exit keyword (`break`, `continue`, `throw`, `goto`, including nested
 *   ones), or inside the expression of its first `return`;
 * - in a straight-line statement: no `if`/`else`/loop/`switch`/`try` keyword and no `?`, `&&` or
 *   `||` earlier in that statement, and nested only in the statement's own parentheses (a call's
 *   arguments) and in plain compound statements `{ ... }`, never in a lambda body, a control
 *   statement's block, a subscript or an unevaluated operand;
 * - with no preprocessor conditional on the construction or on any enclosing bracket.
 */
export function armConstructs(tokens: Token[], arm: TokenRange, className: string): boolean {
  interface Frame {
    /** `{` of a statement block; statement state lives in these frames. */
    block: boolean;
    /** Every enclosing frame up to the arm admits an unconditional construction. */
    ok: boolean;
    /** The current statement in this block already saw a control keyword or conditional operator. */
    tainted: boolean;
    /** The current statement in this block is a `return`. */
    inReturn: boolean;
    /** The nearest enclosing block frame (itself for a block), cached so lookups are constant-time. */
    stmt: Frame | null;
  }
  const root: Frame = { block: true, ok: true, tainted: false, inReturn: false, stmt: null };
  root.stmt = root;
  const frames: Frame[] = [root];
  const blockFrame = (): Frame => frames[frames.length - 1]!.stmt!;
  let statementStart = true;
  // A preprocessor conditional anywhere in the arm can remove a `;` or `}` that the scan would
  // read as a statement boundary, so such an arm proves nothing (INFER-546).
  for (let k = arm.start; k < arm.end; k++) if (tokens[k]!.conditional) return false;
  let flags: Uint8Array | null = null;
  for (let k = arm.start; k < arm.end; k++) {
    const t = tokens[k]!;
    const top = frames[frames.length - 1]!;
    const stmt = blockFrame();
    if (t.kind === "op" && OPENERS.has(t.text)) {
      const prev = k > arm.start ? tokens[k - 1]!.text : ":";
      if (t.text === "{" && top.block && BLOCK_AFTER.has(prev)) {
        const plain = PLAIN_BLOCK_AFTER.has(prev) && statementStart;
        const frame: Frame = { block: true, ok: top.ok && plain && !t.conditional, tainted: false, inReturn: false, stmt: null };
        frame.stmt = frame;
        frames.push(frame);
        statementStart = true;
      } else {
        // Only a call's argument list is an evaluated context; a lambda's or declaration's
        // parameter list (default arguments) is not.
        const argumentList = t.text === "(" && callArgumentList(tokens, k, arm.start);
        frames.push({ block: false, ok: top.ok && argumentList && !t.conditional, tainted: false, inReturn: false, stmt: top.stmt });
        statementStart = false;
      }
      continue;
    }
    if (t.kind === "op" && CLOSERS.has(t.text)) {
      const closed = frames.length > 1 ? frames.pop()! : top;
      if (closed.block) {
        // A block ends the statement it belongs to.
        const outer = blockFrame();
        if (outer.inReturn) return false;
        outer.tainted = false;
        statementStart = true;
      }
      continue;
    }
    if (t.kind === "op" && t.text === ";" && top === stmt) {
      if (stmt.inReturn) return false; // the first return ended without constructing
      stmt.tainted = false;
      statementStart = true;
      continue;
    }
    if (t.kind === "op" && t.text === ":" && statementStart) continue; // a label stays at statement start
    statementStart = false;
    if (t.kind === "name" && EXIT_KEYWORDS.has(t.text)) {
      if (t.text !== "return" && t.text !== "co_return") return false;
      if (stmt.inReturn) return false;
      stmt.inReturn = true;
      continue;
    }
    // An unevaluated operator (`sizeof x`, `decltype(...)`) anywhere earlier in the statement makes
    // the rest of it suspect too, parenthesised or not.
    if ((t.kind === "name" && (CONTROL_KEYWORDS.has(t.text) || UNEVALUATED.has(t.text) || CONDITIONAL_WORDS.has(t.text)))
      || (t.kind === "op" && CONDITIONAL_OPS.has(t.text))) {
      stmt.tainted = true;
      continue;
    }
    const length = constructionAt(tokens, k, className);
    if (length > 0 && top.ok && !stmt.tainted) {
      flags ??= unevaluatedFlags(tokens, arm);
      if (flags[k - arm.start] === 0) return true;
    }
  }
  return false;
}

/**
 * Body ranges of `struct|class <name> ... { ... }` definitions (not forward declarations).
 */
export function cppClassBodies(tokens: Token[], name: string): TokenRange[] {
  const bodies: TokenRange[] = [];
  for (let k = 0; k + 1 < tokens.length; k++) {
    if (!(tokens[k]!.text === "struct" || tokens[k]!.text === "class") || tokens[k + 1]!.text !== name) continue;
    let open = k + 2;
    while (open < tokens.length && tokens[open]!.text !== "{" && tokens[open]!.text !== ";") open++;
    if (tokens[open]?.text !== "{") continue;
    let depth = 0;
    for (let j = open; j < tokens.length; j++) {
      if (OPENERS.has(tokens[j]!.text)) depth++;
      else if (CLOSERS.has(tokens[j]!.text) && --depth === 0) {
        bodies.push({ start: open + 1, end: j });
        break;
      }
    }
  }
  return bodies;
}

/**
 * Tokens that may directly precede a function call used as an expression (a `)` is checked
 * separately). A type name, `*`, `&` or `>` before the callee reads as a declaration
 * (`int f(const T *);`), so it is not a call (INFER-546); a few real expressions such as
 * `a * f(x)` are refused with them, failing closed.
 */
const CALL_CONTEXT = new Set([
  "(", "[", "{", "}", ";", ",", "=", "?", ":", "!", "~", "+", "-", "/", "%", "^", "|", "<<", ">>",
  "==", "!=", "<=", ">=", "&&", "||", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>=",
  "return", "co_return", "co_await", "throw",
]);

/** True when `range` of `tokens` contains an unconditional, evaluated call `callee(` used as an expression. */
export function hasCall(tokens: Token[], range: TokenRange, callee: string): boolean {
  let flags: Uint8Array | null = null;
  for (let k = range.start; k < range.end; k++) {
    const t = tokens[k]!;
    if (t.kind !== "name" || t.text !== callee || t.conditional || tokens[k + 1]?.text !== "(") continue;
    const prev = k > range.start ? tokens[k - 1]! : undefined;
    if (prev === undefined || prev.kind === "str") continue;
    if (prev.text === ")") {
      // `(int) f(x)` and `if (c) f(x)` are calls; `decltype(x) f(...)` declares f.
      const open = matchingOpener(tokens, k - 1, range.start);
      const before = open > range.start ? tokens[open - 1]! : undefined;
      if (open < 0 || (before !== undefined && before.kind === "name"
        && !CONTROL_KEYWORDS.has(before.text) && !EXPRESSION_INTRODUCERS.has(before.text))) continue;
    } else if (!CALL_CONTEXT.has(prev.text)) continue;
    flags ??= unevaluatedFlags(tokens, range);
    if (flags[k - range.start] === 0) return true;
  }
  return false;
}

/**
 * Tokenise Python enough to read literals: comments, strings (all prefixes, triple quotes),
 * brackets, and logical lines. A `"\n"` op token ends each logical line outside brackets; the first
 * token of a logical line that starts in column 0 is marked `col0` (module scope).
 */
export function lexPython(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  let depth = 0;
  let atLineStart = true;
  let lineIndented = false;
  const push = (t: Token) => {
    if (atLineStart) {
      tokens.push(lineIndented ? t : { ...t, col0: true });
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
        lineIndented = false;
      }
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f") {
      if (atLineStart) lineIndented = true;
      i++;
      continue;
    }
    const str = /^([rRbBuUfFtT]{0,2})('''|"""|'|")/.exec(source.slice(i, i + 5));
    if (str) {
      const prefix = str[1]!.toLowerCase();
      const quote = str[2]!;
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
}

/** Parse the assignment chain of the logical line starting at `start` once (INFER-546). */
function assignmentChain(tokens: Token[], start: number): AssignmentChain {
  const equals: number[] = [];
  let depth = 0;
  for (let j = start; j < tokens.length && tokens[j]!.text !== "\n"; j++) {
    const t = tokens[j]!.text;
    if (t === "(" || t === "[" || t === "{") depth++;
    else if (t === ")" || t === "]" || t === "}") depth--;
    else if (t === "=" && depth === 0 && tokens[j]!.kind === "op") equals.push(j);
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
  return { equals, targets, badAt, consumed: 0 };
}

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
 * - the module writes through the name, or through an alias bound from a logical line that
 *   mentions it (`alias = ... name ...`), by item assignment, `del`, or a mutating method.
 */
export function pythonDictLiteralValue(source: string, name: string, key: string): string | null {
  const tokens = lexPython(source);
  let assignment = -1;
  const tracked = new Set([name]);
  // First token of each token's logical line, computed once (a per-token walk back is quadratic).
  const lineStarts: number[] = new Array(tokens.length);
  for (let k = 0, start = 0; k < tokens.length; k++) {
    lineStarts[k] = start;
    if (tokens[k]!.text === "\n") start = k + 1;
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
      if (tokens[k - 1]?.text === ".") continue; // attribute of something else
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
      if (writesThrough(tokens, k, start) || isAssignOp(next)) return null; // e.g. `alias |= overrides`
      // `a = b = <expression mentioning a tracked name>` makes every target an alias (INFER-546).
      // A target that is not a plain name (subscript, attribute, tuple) cannot be followed: fail closed.
      if (start !== k) {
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
