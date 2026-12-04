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
}

const CPP_PUNCT = ["::", "->", "<<=", ">>=", "...", "&&", "||", "==", "!=", "<=", ">=", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="];

/** Tokenise C++: comments, string/char literals (including raw strings) and preprocessor lines are not code. */
export function lexCpp(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let lineStart = true;
  const n = source.length;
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
      while (i < n && source[i] !== "\n") {
        if (source[i] === "\\" && source[i + 1] === "\n") i += 2;
        else i++;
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
      tokens.push({ kind: "str", text: '""' });
      continue;
    }
    const prefixed = /^(?:u8|u|U|L)(?=["'])/.exec(source.slice(i, i + 3));
    if (c === '"' || c === "'" || prefixed) {
      const start = prefixed ? i + prefixed[0].length : i;
      const quote = source[start]!;
      let j = start + 1;
      while (j < n && source[j] !== quote && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      i = j + 1;
      tokens.push({ kind: quote === '"' ? "str" : "num", text: quote === '"' ? '""' : "'c'" });
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i, i + 256));
    if (name) {
      tokens.push({ kind: "name", text: name[0] });
      i += name[0].length;
      continue;
    }
    const num = /^\.?[0-9](?:[0-9A-Za-z_.']|[eEpP][+-])*/.exec(source.slice(i, i + 128));
    if (num) {
      tokens.push({ kind: "num", text: num[0] });
      i += num[0].length;
      continue;
    }
    const punct = CPP_PUNCT.find((p) => source.startsWith(p, i)) ?? c;
    tokens.push({ kind: "op", text: punct });
    i += punct.length;
  }
  return tokens;
}

function matching(tokens: Token[], open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const closeText = pairs[tokens[open]!.text]!;
  const openText = tokens[open]!.text;
  let depth = 0;
  for (let k = open; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind !== "op") continue;
    if (t.text === openText) depth++;
    else if (t.text === closeText && --depth === 0) return k;
  }
  return -1;
}

/**
 * Token ranges of every arm labelled `case <label>:` in every `switch` statement. An arm runs
 * from its label to the next label of the same switch (at the switch body's own brace depth) or
 * to the switch's closing brace, so code after the switch never belongs to its last arm. Labels
 * of nested switches are not peers. An unbalanced switch yields no arms (fail closed).
 */
export function cppCaseArms(tokens: Token[], label: string): Token[][] {
  const arms: Token[][] = [];
  for (let s = 0; s < tokens.length; s++) {
    if (tokens[s]!.kind !== "name" || tokens[s]!.text !== "switch" || tokens[s + 1]?.text !== "(") continue;
    const condEnd = matching(tokens, s + 1);
    if (condEnd < 0 || tokens[condEnd + 1]?.text !== "{") continue;
    const bodyStart = condEnd + 1;
    const bodyEnd = matching(tokens, bodyStart);
    if (bodyEnd < 0) continue;
    // Peer labels: `case ... :` / `default :` at relative depth 0, skipping nested switch bodies.
    const labels: { at: number; after: number; isTarget: boolean }[] = [];
    let depth = 0;
    for (let k = bodyStart + 1; k < bodyEnd; k++) {
      const t = tokens[k]!;
      if (t.kind === "op" && (t.text === "{" || t.text === "(" || t.text === "[")) depth++;
      else if (t.kind === "op" && (t.text === "}" || t.text === ")" || t.text === "]")) depth--;
      else if (depth === 0 && t.kind === "name" && (t.text === "case" || t.text === "default")) {
        let colon = k + 1;
        while (colon < bodyEnd && !(tokens[colon]!.kind === "op" && tokens[colon]!.text === ":")) colon++;
        const labelTokens = tokens.slice(k + 1, colon).map((x) => x.text);
        const isTarget =
          t.text === "case" &&
          (labelTokens.join("") === label || labelTokens.join("").endsWith(`::${label}`));
        labels.push({ at: k, after: colon + 1, isTarget });
        k = colon;
      }
    }
    labels.forEach((l, idx) => {
      if (!l.isTarget) return;
      const end = idx + 1 < labels.length ? labels[idx + 1]!.at : bodyEnd;
      arms.push(tokens.slice(l.after, end));
    });
  }
  return arms;
}

const EXIT_KEYWORDS = new Set(["break", "return", "continue", "throw", "goto", "co_return"]);

/**
 * True when the arm, before its first exit keyword (any `break`/`return`/`continue`/`throw`/
 * `goto`, conservatively including nested ones), contains the call
 * `std::make_unique<className>(`.
 */
export function armConstructs(arm: Token[], className: string): boolean {
  const want = ["std", "::", "make_unique", "<", className, ">", "("];
  for (let k = 0; k < arm.length; k++) {
    if (arm[k]!.kind === "name" && EXIT_KEYWORDS.has(arm[k]!.text)) return false;
    if (want.every((w, off) => arm[k + off]?.text === w)) return true;
  }
  return false;
}

/** Tokenise Python enough to read literals: comments, strings (all prefixes, triple quotes), brackets. */
export function lexPython(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i]!;
    if (c === "#") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      tokens.push({ kind: "op", text: "\n" });
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\\") {
      i++;
      continue;
    }
    const str = /^([rRbBuUfFtT]{0,2})('''|"""|'|")/.exec(source.slice(i, i + 5));
    if (str && (str[1] === "" || /^[A-Za-z]/.test(c))) {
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
      const plain = ok && prefix === "" && !body.includes("\\");
      tokens.push({ kind: "str", text: "str", ...(plain || (ok && prefix === "r") ? { value: body } : {}) });
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i, i + 256));
    if (name) {
      tokens.push({ kind: "name", text: name[0] });
      i += name[0].length;
      continue;
    }
    const num = /^\.?[0-9][0-9A-Za-z_.]*/.exec(source.slice(i, i + 128));
    if (num) {
      tokens.push({ kind: "num", text: num[0] });
      i += num[0].length;
      continue;
    }
    const op = ["**=", "//=", ">>=", "<<=", "**", "//", "==", "!=", "<=", ">=", "->", ":=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "@="].find((p) => source.startsWith(p, i)) ?? c;
    tokens.push({ kind: "op", text: op });
    i += op.length;
  }
  return tokens;
}

const MUTATING_METHODS = new Set(["update", "pop", "popitem", "setdefault", "clear", "__setitem__", "__delitem__", "__ior__"]);

/**
 * The value `name[key]` takes from the module-level dict literal `name = {...}` (optionally
 * annotated), reading the literal without executing it. Python keeps the last duplicate key, so
 * the last entry wins. Returns null (fail closed) when the assignment is missing or repeated, when
 * the literal holds anything other than plain string keys and values, or when the module mutates
 * or rebinds the name anywhere else.
 */
export function pythonDictLiteralValue(source: string, name: string, key: string): string | null {
  const tokens = lexPython(source);
  let assignment = -1;
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === "op" && "([{".includes(t.text) && t.text.length === 1) depth++;
    else if (t.kind === "op" && ")]}".includes(t.text) && t.text.length === 1) depth--;
    if (t.kind !== "name" || t.text !== name) continue;
    const atStatementStart = depth === 0 && (k === 0 || tokens[k - 1]!.text === "\n");
    const next = tokens[k + 1];
    if (atStatementStart && (next?.text === "=" || next?.text === ":")) {
      if (assignment >= 0) return null; // rebinding
      assignment = k;
      continue;
    }
    // Any other use must be a read: no item/augmented assignment, deletion, or mutating method.
    if (tokens[k - 1]?.text === "del" || tokens[k - 1]?.text === "global") return null;
    if (next?.text === "=" || (next?.kind === "op" && next.text.endsWith("=") && !["==", "!=", "<=", ">="].includes(next.text))) return null;
    if (next?.text === "." && MUTATING_METHODS.has(tokens[k + 2]?.text ?? "")) return null;
    if (next?.text === "[") {
      let close = k + 1;
      let d = 0;
      for (; close < tokens.length; close++) {
        if (tokens[close]!.text === "[") d++;
        else if (tokens[close]!.text === "]" && --d === 0) break;
      }
      const after = tokens[close + 1];
      if (after?.kind === "op" && after.text.endsWith("=") && !["==", "!=", "<=", ">="].includes(after.text)) return null;
    }
  }
  if (assignment < 0) return null;
  // Skip the optional annotation up to the top-level `=`, which must be followed by `{`.
  let k = assignment + 1;
  let d = 0;
  for (; k < tokens.length; k++) {
    const t = tokens[k]!.text;
    if (t === "\n" && d === 0) return null;
    if ("([{".includes(t) && t.length === 1) d++;
    else if (")]}".includes(t) && t.length === 1) d--;
    else if (t === "=" && d === 0) break;
  }
  if (tokens[k + 1]?.text !== "{") return null;
  // Parse `{ "k": "v", ... }` strictly.
  let value: string | null = null;
  let p = k + 2;
  const skipNewlines = () => {
    while (tokens[p]?.text === "\n") p++;
  };
  for (;;) {
    skipNewlines();
    if (tokens[p]?.text === "}") break;
    const kTok = tokens[p];
    const colon = tokens[p + 1];
    if (kTok?.kind !== "str" || kTok.value === undefined || colon?.text !== ":") return null;
    p += 2;
    skipNewlines();
    const vTok = tokens[p];
    if (vTok?.kind !== "str" || vTok.value === undefined) return null;
    p++;
    skipNewlines();
    if (kTok.value === key) value = vTok.value;
    if (tokens[p]?.text === ",") {
      p++;
      continue;
    }
    skipNewlines();
    if (tokens[p]?.text === "}") break;
    return null;
  }
  // The statement must end after the closing brace.
  const tail = tokens[p + 1];
  if (tail !== undefined && tail.text !== "\n" && tail.text !== ";") return null;
  return value;
}
