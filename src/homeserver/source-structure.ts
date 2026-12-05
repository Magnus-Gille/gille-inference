/**
 * Small, non-executing lexers for the structural source checks in
 * `model-runtime-compatibility.ts`. They recognise only what those checks need (C++ switch/case
 * arms and a Python dict-literal assignment) and fail closed on anything they cannot classify.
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

/**
 * Tokenise C++: comments, string/char literals (including raw strings) and preprocessor lines are
 * not code. Code inside `#if 0` (up to its `#else`/`#elif`/`#endif`) is dropped; any other code
 * under a preprocessor conditional is kept but marked `conditional`, so a check can refuse to
 * count it as unconditional evidence.
 */
export function lexCpp(source: string): Token[] {
  const tokens: Token[] = [];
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
    if (lineStart && c === "#") {
      // Preprocessor directive, including backslash continuations.
      const start = i;
      while (i < n && source[i] !== "\n") {
        if (source[i] === "\\" && source[i + 1] === "\n") i += 2;
        else i++;
      }
      const directive = source.slice(start + 1, i).replace(/\/\/.*$|\/\*.*?\*\//g, "").trim();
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
    if (c === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    const raw = /^(?:u8|u|U|L)?R"([^()\\\s]{0,16})\(/.exec(source.slice(i, i + 24));
    if (raw) {
      const close = `)${raw[1]}"`;
      const end = source.indexOf(close, i + raw[0].length);
      i = end < 0 ? n : end + close.length;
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

/**
 * Token ranges of every arm labelled `case <label>:` in every `switch` statement, found in one
 * linear pass. An arm runs from its label to the next label of the same switch (at the switch
 * body's own depth) or to the switch's closing brace, so code after the switch never belongs to
 * its last arm, and labels of nested switches are not peers. The case expression must be exactly
 * the (optionally qualified) enumerator. Unbalanced input yields only the arms that closed.
 */
export function cppCaseArms(tokens: Token[], label: string): Token[][] {
  const arms: Token[][] = [];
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
          arms.push(tokens.slice(l.after, end));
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
      const isTarget = t.text === "case" && isQualifiedLabel(tokens.slice(k + 1, colon), label);
      top.labels.push({ at: k, after: colon + 1, isTarget });
      k = colon;
    }
  }
  return arms;
}

const EXIT_KEYWORDS = new Set(["break", "return", "continue", "throw", "goto", "co_return"]);
const UNEVALUATED = new Set(["decltype", "sizeof", "noexcept", "typeid", "alignof", "requires", "static_assert"]);

function constructionAt(tokens: Token[], k: number, className: string): boolean {
  const want = ["std", "::", "make_unique", "<", className, ">", "("];
  return want.every((w, off) => tokens[k + off]?.text === w) && want.every((_, off) => !tokens[k + off]!.conditional);
}

/** True when token `k` sits inside an unevaluated operand such as `decltype(...)` or `sizeof(...)`. */
function unevaluated(tokens: Token[], k: number): boolean {
  let depth = 0;
  for (let j = k - 1; j >= 0; j--) {
    const t = tokens[j]!.text;
    if (t === ")") depth++;
    else if (t === "(") {
      if (depth === 0) {
        if (UNEVALUATED.has(tokens[j - 1]?.text ?? "")) return true;
      } else depth--;
    } else if (t === "{" || t === "}" || t === ";") return false;
  }
  return false;
}

/**
 * True when the arm evaluates `std::make_unique<className>(...)` unconditionally before it exits:
 * in a statement before the first exit keyword (any `break`/`continue`/`throw`/`goto`, including
 * nested ones), or as the operand of the first `return`. Constructions inside unevaluated operands
 * (`decltype`, `sizeof`, ...) or under a preprocessor conditional do not count.
 */
export function armConstructs(arm: Token[], className: string): boolean {
  for (let k = 0; k < arm.length; k++) {
    const t = arm[k]!;
    if (t.kind === "name" && EXIT_KEYWORDS.has(t.text)) {
      if (t.text !== "return" && t.text !== "co_return") return false;
      // `return <expr>;` constructs if the expression does, before its terminating `;`.
      for (let j = k + 1; j < arm.length && arm[j]!.text !== ";"; j++) {
        if (constructionAt(arm, j, className) && !unevaluated(arm, j)) return true;
      }
      return false;
    }
    if (constructionAt(arm, k, className) && !unevaluated(arm, k)) return true;
  }
  return false;
}

/**
 * Body tokens of `struct|class <name> ... { ... }` definitions (not forward declarations).
 */
export function cppClassBodies(tokens: Token[], name: string): Token[][] {
  const bodies: Token[][] = [];
  for (let k = 0; k + 1 < tokens.length; k++) {
    if (!(tokens[k]!.text === "struct" || tokens[k]!.text === "class") || tokens[k + 1]!.text !== name) continue;
    let open = k + 2;
    while (open < tokens.length && tokens[open]!.text !== "{" && tokens[open]!.text !== ";") open++;
    if (tokens[open]?.text !== "{") continue;
    let depth = 0;
    for (let j = open; j < tokens.length; j++) {
      if (OPENERS.has(tokens[j]!.text)) depth++;
      else if (CLOSERS.has(tokens[j]!.text) && --depth === 0) {
        bodies.push(tokens.slice(open + 1, j));
        break;
      }
    }
  }
  return bodies;
}

/** True when `tokens` contain an unconditional, evaluated call `callee(`. */
export function hasCall(tokens: Token[], callee: string): boolean {
  return tokens.some(
    (t, k) =>
      t.kind === "name" && t.text === callee && !t.conditional && tokens[k + 1]?.text === "(" &&
      tokens[k - 1]?.text !== "::" && tokens[k - 1]?.text !== "." && tokens[k - 1]?.text !== "->" &&
      !unevaluated(tokens, k)
  );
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

/** Index of the first token of the logical line containing `k`. */
function lineStartOf(tokens: Token[], k: number): number {
  let j = k;
  while (j > 0 && tokens[j - 1]!.text !== "\n") j--;
  return j;
}

/** True when the use of a name at `k` writes through it (item assignment, del, mutating method). */
function writesThrough(tokens: Token[], k: number): boolean {
  const prev = tokens[k - 1]?.text;
  if (prev === "del" || prev === "global" || prev === "nonlocal") return true;
  if (tokens[lineStartOf(tokens, k)]?.text === "del") return true;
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
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k]!;
      if (t.kind !== "name" || !tracked.has(t.text)) continue;
      if (tokens[k - 1]?.text === ".") continue; // attribute of something else
      const start = lineStartOf(tokens, k);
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
      }
      if (writesThrough(tokens, k) || isAssignOp(next)) return null; // e.g. `alias |= overrides`
      // `alias = <expression mentioning a tracked name>` makes the alias tracked too.
      const head = tokens[start];
      const bindsHead =
        tokens[start + 1]?.text === "=" ||
        (tokens[start + 1]?.text === ":" && tokens.slice(start + 2, k).some((x) => x.text === "="));
      if (head?.kind === "name" && bindsHead && start !== k && !tracked.has(head.text)) {
        tracked.add(head.text);
        changed = true;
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
