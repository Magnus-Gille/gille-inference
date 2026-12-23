/**
 * Structural checks on preprocessed C++ (`cpp-preprocess.ts`) for
 * `model-runtime-compatibility.ts`; Python sources are checked in `python-source-ast.ts`.
 *
 * Scope (INFER-546, INFER-553): the compiler's own preprocessor handles comments, directives,
 * splices and macros, so these matchers see only the tokens that are compiled. They are allowlists,
 * not a C++ parser: a check accepts only the statement forms upstream llama.cpp uses, token for
 * token (the construction as the first statement of its case arm, the layer-count read as
 * `target = E;` at the top level of the drafter's own function body). Every other form, however
 * valid, is "not proven", so an unusual but valid source fails the gate rather than an unusual
 * invalid one passing it. A refusal on real sources is fixed by widening the accepted form
 * deliberately, with a test.
 */
import type { CppTokens, Token } from "./cpp-preprocess.js";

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
    /**
     * Inside parentheses or brackets, such as a macro argument (Codex r15), or anywhere in a
     * requires-expression, which is never evaluated (INFER-553): never evidence.
     */
    discarded: boolean;
  }
  const frames: Frame[] = [];
  let depth = 0;
  let parenDepth = 0;
  let pendingSwitch: number | null = null; // depth of a `switch` keyword awaiting its body
  let requiresDepth: number | null = null; // depth of the outermost open requires-expression body
  const openers: number[] = [];
  let closedOpener = -1; // the opener of the group that closed last
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === "op" && OPENERS.has(t.text)) {
      if (t.text === "{" && pendingSwitch === depth) {
        frames.push({ bodyDepth: depth + 1, labels: [], discarded: parenDepth > 0 || requiresDepth !== null });
        pendingSwitch = null;
      }
      // `requires {` or `requires (params) {`
      const head = tokens[k - 1]?.text === ")" ? closedOpener - 1 : k - 1;
      if (t.text === "{" && requiresDepth === null && tokens[head]?.text === "requires") requiresDepth = depth;
      openers.push(k);
      if (t.text !== "{") parenDepth++;
      depth++;
      continue;
    }
    if (t.kind === "op" && CLOSERS.has(t.text)) {
      depth--;
      closedOpener = openers.pop() ?? -1;
      if (depth === requiresDepth) requiresDepth = null;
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
        && labelTokens.every((x) => !x.conditional && !(x.kind === "name" && tokens.conditionalMacros?.has(x.text)));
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

/**
 * True when no identifier in `tokens[from..to]` is a macro the source defines only under some
 * configurations. Unconditional macros are already expanded.
 */
function noMacros(tokens: CppTokens, from: number, to: number): boolean {
  const defined = tokens.conditionalMacros;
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
 * no identifier in the statement may be a conditionally defined macro. Every other form, however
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
 * the source defines conditionally. Like `armConstructs`, `cppCaseArms` inspects active `switch` arms anywhere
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
  if ((tokens as CppTokens).conditionalMacros?.has(name)) return null;
  for (let k = 1; k < tokens.length; k++) {
    if (tokens[k]!.text !== name) continue;
    const prev = tokens[k - 1]!;
    if (prev.text === "using") return null;
    // `using other::X;` makes an unqualified X name another type (INFER-553).
    if (tokens[k + 1]?.text === ";" || tokens[k + 1]?.text === ",") {
      let q = k;
      while (tokens[q - 1]?.text === "::") q -= tokens[q - 2]?.kind === "name" && tokens[q - 2]!.text !== "using" ? 2 : 1;
      if (q < k && (tokens[q - 1]?.text === "using" || tokens[q - 1]?.text === "typename" || tokens[q - 1]?.text === ",")) return null;
    }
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
    if (tokens[j]?.kind === "name" && ((tokens as CppTokens).conditionalMacros?.has(next!) || tokens[j + 1]?.text === "{")) return null;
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
    for (let m = k; m <= j; m++) if (tokens[m]!.kind === "name" && (tokens as CppTokens).conditionalMacros?.has(tokens[m]!.text)) return null;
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
 * identifiers is a conditionally defined macro.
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
