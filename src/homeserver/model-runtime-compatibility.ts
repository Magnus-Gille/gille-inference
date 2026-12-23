import { createHash } from "node:crypto";

import {
  armConstructs,
  armReturnsNew,
  cppCaseArms,
  cppClassBodies,
  hasCall,
  lexCpp,
  lexPython,
  pythonDictLiteralValue,
  type Token,
} from "./source-structure.js";

interface ArchivedReleaseInspection {
  schemaVersion: number;
  model: { id: string; revision: string };
  architecture: { architectures: string[] };
  speculation: { nativeMtp: boolean };
  /** Written by release ingestion; required only for families with `requireTextModality`. */
  modality?: { kind: string };
}

export interface RuntimeCompatibilityInput {
  release: ArchivedReleaseInspection;
  /**
   * The raw top-level `architectures` value of the archived `config.json` beside `release.json`
   * (unvalidated; `undefined` when no archived config was read). Ingestion records only the nested
   * `text_config` class in `release.json`, so families with `requireDeclaredArchitecture` need this.
   */
  declaredArchitectures?: unknown;
  requestedRuntimeCommit: string;
  checkoutRuntimeCommit: string;
  checkoutSourceClean: boolean;
  sources: Record<string, string>;
}

export interface RuntimeCompatibilityCheck {
  description: string;
  passed: boolean;
}

export interface RuntimeCompatibilityEvidence {
  path: string;
  sha256: string | null;
  checks: RuntimeCompatibilityCheck[];
  passed: boolean;
}

export interface ModelRuntimeCompatibilityReport {
  schemaVersion: 1;
  model: string;
  modelRevision: string;
  requestedRuntimeCommit: string;
  runtimeCommit: string;
  checkoutSourceClean: boolean;
  selectedArchitecture: string | null;
  nativeMtpRequired: boolean;
  /**
   * Present only when the selected family checks the archived top-level architecture list: a
   * bounded, non-recursive summary (see `summarizeDeclared`), never the raw config value.
   */
  declaredArchitectures?: string | string[];
  supported: boolean;
  reasons: string[];
  evidence: RuntimeCompatibilityEvidence[];
}

export interface SourcePattern {
  description: string;
  test: (source: string) => boolean;
}

/**
 * The effective text-converter module for `architecture` in conversion/__init__.py: the value of
 * that key in the `TEXT_MODEL_MAP` dict literal (other maps, such as the multimodal-projector map,
 * name other modules for the same class), read by a non-executing Python lexer. Comments, quote
 * style, spacing and one-line or multiline layout do not matter; a duplicate key keeps its last
 * value. Returns null when the map, a plain-string entry, or a single unmutated assignment is
 * missing (fail closed).
 */
export function effectiveConverterModule(source: string, architecture: string): string | null {
  return pythonDictLiteralValue(source, "TEXT_MODEL_MAP", architecture);
}

interface SourceRequirement {
  path: string;
  tokenGroups: string[][];
  /** Structural checks a bag of independent tokens cannot express (for example, scope). */
  patterns?: SourcePattern[];
}

interface ArchitectureSupport {
  requirements: SourceRequirement[];
  mtpRequirements: SourceRequirement[];
  requireTextModality: boolean;
  /** Non-null: the release's top-level architectures must be present and all in this list. */
  declaredArchitectures: readonly string[] | null;
}

const COMMIT_RE = /^[a-f0-9]{40}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * One llama.cpp-backed model family. Adding a new official architecture (for example a future
 * Qwen generation) is one entry in `FAMILIES` once the pinned llama.cpp checkout supports it: name
 * the HF architecture classes, the GGUF/runtime arch tokens, the converter class/file, and the
 * runtime model class/file. The source-token checks below then prove support fail-closed.
 */
export interface ArchitectureFamily {
  /** Official Hugging Face `architectures` values served by this family. */
  architectures: readonly string[];
  /** `MODEL_ARCH.<ggufArch>` in gguf-py and `LLM_ARCH_<ggufArch>` in llama.cpp. */
  ggufArch: string;
  /** Lowercase arch name used by gguf-py, llama-arch.cpp, and speculative decoding. */
  runtimeName: string;
  /** Converter class in `converterFile`. */
  converterClass: string;
  /** Converter module path relative to the llama.cpp checkout. */
  converterFile: string;
  /** Runtime model class, e.g. `llama_model_qwen35`. */
  runtimeClass: string;
  /** Runtime model source path relative to the llama.cpp checkout. */
  modelFile: string;
  /**
   * Tokens that must all appear in `common/speculative.cpp` to prove native-MTP drafting. Defaults
   * to the arch-named check used for Qwen3.5. Set it only for a family whose MTP head is driven by
   * the arch-generic draft-mtp implementation and is therefore never named there.
   */
  mtpSpeculativeTokens?: readonly string[];
  /** Extra structural checks on `common/speculative.cpp` for the same arch-generic MTP case. */
  mtpSpeculativePatterns?: readonly SourcePattern[];
  /**
   * Only a release that ingestion classified as text (`modality.kind === "text"`) passes. Set it
   * for a text class that multimodal wrappers also name in `text_config.architectures`: release
   * ingestion archives that nested class, so the architecture alone cannot tell the plain text
   * model from an unreviewed wrapper. A missing or other modality fails closed.
   */
  requireTextModality?: boolean;
  /**
   * Require the archived config's raw top-level `architectures` (`declaredArchitectures` in the
   * input) to be a non-empty array of strings drawn only from `architectures`. Set it for a family
   * whose class other unreviewed wrappers nest in `text_config`: ingestion records the nested class,
   * so only the top-level list shows which model the release really is. A missing archived config,
   * or any malformed, empty or other entry, fails closed.
   */
  requireDeclaredArchitecture?: boolean;
  /**
   * Require an active (uncommented, top-level) `@ModelBase.register(...)` decorator naming the
   * architecture as a string literal in the decorator stack directly above `class <converterClass>`.
   * The lazy module map only proves which file loads, not which class that file registers.
   */
  requireConverterRegistration?: boolean;
}

function pythonLogicalLines(source: string): Token[][] | null {
  const tokens = lexPython(source);
  if (tokens.opaque === true) return null;
  const lines: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    if (token.kind === "op" && token.text === "\n") {
      if (current.length > 0) lines.push(current);
      current = [];
    } else current.push(token);
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

const PY_COMPOUND_HEADS = new Set(["if", "elif", "else", "for", "async", "while", "try", "except", "finally", "with", "match", "case"]);
// Full Python AST semantics beyond this fail-closed lexical allowlist are tracked in INFER-553.
const PY_REFLECTIVE = new Set(["getattr", "setattr", "delattr", "globals", "locals", "vars", "exec", "eval", "__setattr__", "__delattr__", "__dict__", "builtins", "__builtins__"]);
const PY_MUTATING_REFLECTIVE = new Set(["getattr", "setattr", "delattr", "__setattr__", "__delattr__", "__dict__", "globals", "vars", "exec", "eval", "builtins", "__builtins__"]);
const PY_DUNDER_REFLECTIVE = new Set(["__setattr__", "__delattr__", "__dict__", "builtins", "__builtins__"]);

function topLevelColonIndex(tokens: Token[]): number {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
    else if (depth === 0 && token.kind === "op" && token.text === ":") return i;
  }
  return -1;
}

function classHeaderHasInlineBody(line: Token[]): boolean {
  const colon = topLevelColonIndex(line);
  return colon < 0 || colon < line.length - 1;
}

function hasReflectiveName(line: Token[]): boolean {
  return line.some((token, idx) =>
    token.kind === "name" && PY_REFLECTIVE.has(token.text)
    && (PY_DUNDER_REFLECTIVE.has(token.text) || line[idx - 1]?.text !== ".")
  );
}

function hasMutatingReflectiveName(line: Token[]): boolean {
  return line.some((token, idx) =>
    token.kind === "name" && PY_MUTATING_REFLECTIVE.has(token.text)
    && (PY_DUNDER_REFLECTIVE.has(token.text) || line[idx - 1]?.text !== ".")
  );
}

function containsModelArchAttr(line: Token[]): boolean {
  for (let i = 0; i + 1 < line.length; i++) {
    if (line[i]!.kind === "op" && line[i]!.text === "." && line[i + 1]!.kind === "name" && line[i + 1]!.text === "model_arch") {
      return true;
    }
  }
  return false;
}

function stmtMutatesModelArchAttr(stmt: Token[]): boolean {
  const isModelArchAttr = (i: number) =>
    i + 1 < stmt.length
    && stmt[i]!.kind === "op" && stmt[i]!.text === "."
    && stmt[i + 1]!.kind === "name" && stmt[i + 1]!.text === "model_arch";
  if (stmt[0]?.kind === "name" && stmt[0].text === "del") {
    return stmt.some((_, i) => isModelArchAttr(i));
  }
  for (let i = 0; i + 2 < stmt.length; i++) {
    if (isModelArchAttr(i) && stmt[i + 2]!.kind === "op" && stmt[i + 2]!.text === ":=") return true;
  }
  // Match every `for` target (statement-level or comprehension/generator at any bracket depth).
  for (let k = 0; k < stmt.length; k++) {
    if (stmt[k]!.kind !== "name" || stmt[k]!.text !== "for" || stmt[k - 1]?.text === ".") continue;
    let depth = 0;
    for (let i = k + 1; i < stmt.length; i++) {
      const token = stmt[i]!;
      if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
      else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}")) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && token.kind === "name" && token.text === "in") break;
      if (isModelArchAttr(i)) return true;
    }
  }
  for (let i = 0; i + 1 < stmt.length; i++) {
    if (stmt[i]!.kind !== "name" || stmt[i]!.text !== "as") continue;
    let depth = 0;
    for (let k = i + 1; k < stmt.length; k++) {
      const token = stmt[k]!;
      if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
      else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
      else if (depth === 0 && token.kind === "op" && (token.text === "," || token.text === ":")) break;
      if (isModelArchAttr(k)) return true;
    }
  }
  let depth = 0;
  let lastAssignIdx = -1;
  for (let i = 0; i < stmt.length; i++) {
    const token = stmt[i]!;
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
    else if (depth === 0 && token.kind === "op" && token.text.endsWith("=") && !PY_COMPARISONS.has(token.text) && token.text !== ":=") {
      lastAssignIdx = i;
    }
  }
  if (lastAssignIdx >= 0) {
    for (let i = 0; i + 1 < lastAssignIdx; i++) {
      if (isModelArchAttr(i)) return true;
    }
  }
  return false;
}

function lineMutatesModelArchAttr(line: Token[]): boolean {
  const colon = line[0]?.kind === "name" && (PY_COMPOUND_HEADS.has(line[0].text) || line[0].text === "def" || line[0].text === "class")
    ? topLevelColonIndex(line)
    : -1;
  if (colon >= 0) {
    if (stmtMutatesModelArchAttr(line.slice(0, colon))) return true;
    const inline = line.slice(colon + 1);
    return inline.length > 0 && splitTopLevelSemicolons(inline).some((s) => stmtMutatesModelArchAttr(s));
  }
  return splitTopLevelSemicolons(line).some((s) => stmtMutatesModelArchAttr(s));
}

function isModelBaseExampleDecorator(line: Token[]): boolean {
  const head = ["@", "ModelBase", ".", "example", "("];
  return line.length >= head.length + 1
    && line[0]!.col0 === true
    && head.every((text, index) => line[index]!.text === text)
    && line[line.length - 1]!.text === ")";
}

function isModelBaseRegisterPlain(line: Token[]): boolean {
  const head = ["@", "ModelBase", ".", "register", "("];
  if (line.length < head.length + 1 || line[0]!.col0 !== true) return false;
  if (!head.every((text, index) => line[index]!.text === text)) return false;
  if (line[line.length - 1]!.text !== ")") return false;
  let args = line.slice(head.length, -1);
  if (args.length > 0 && args[args.length - 1]!.kind === "op" && args[args.length - 1]!.text === ",") {
    args = args.slice(0, -1);
  }
  if (args.length === 0) return false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (index % 2 === 0) {
      if (token.kind !== "str" || token.value === undefined || token.opaque === true) return false;
    } else if (token.text !== ",") return false;
  }
  return true;
}

function lineMentionsBareName(line: Token[], target: string): boolean {
  return line.some((token, idx) =>
    token.kind === "name" && token.text === target && line[idx - 1]?.text !== "."
  );
}

/**
 * Line indices at module or class-execution scope (skipping `def` / `async def` bodies, while
 * keeping the `def` / `async def` header lines themselves).
 */
function nonDefScopeLineIndices(lines: Token[][]): number[] {
  const indices: number[] = [];
  let skipIndent: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const indent = line[0]!.indent ?? 0;
    if (skipIndent !== null) {
      if (indent > skipIndent) continue;
      skipIndent = null;
    }
    indices.push(i);
    const isDef = line[0]?.kind === "name" && (
      line[0].text === "def" || (line[0].text === "async" && line[1]?.text === "def")
    );
    if (isDef) {
      const colon = topLevelColonIndex(line);
      if (colon >= 0 && colon === line.length - 1) skipIndent = indent;
    }
  }
  return indices;
}

/**
 * True when a Python simple statement binds, rebinds, aliases, imports, captures, declares
 * `global`/`nonlocal`, or deletes `target` (excluding attribute accesses like `self.<target>`).
 * When `allowPlainImport` is true, `import <target>` / `from m import <target>` without an `as`
 * rename is allowed.
 */
function stmtBindsOrDeletesName(
  stmt: Token[],
  target: string,
  opts: { allowPlainImport?: boolean } = {},
): boolean {
  if (stmt.length === 0) return false;
  const isTarget = (idx: number) =>
    stmt[idx]?.kind === "name" && stmt[idx]!.text === target && stmt[idx - 1]?.text !== ".";

  // `def target`, `async def target`, `class target`.
  if (stmt[0]?.kind === "name" && (stmt[0].text === "def" || stmt[0].text === "class") && isTarget(1)) return true;
  if (stmt[0]?.kind === "name" && stmt[0].text === "async" && stmt[1]?.text === "def" && isTarget(2)) return true;

  // `del ... target ...` / `global ... target ...` / `nonlocal ... target ...`
  if (stmt[0]?.kind === "name" && (stmt[0].text === "del" || stmt[0].text === "global" || stmt[0].text === "nonlocal")) {
    return stmt.some((_, idx) => idx >= 1 && isTarget(idx));
  }

  // `case` pattern capture: any bare non-dotted name in the pattern (before top-level `if` guard)
  // not followed by `(` or `=` binds that name (e.g. `case target:`, `case {"k": target}:`).
  if (stmt[0]?.kind === "name" && stmt[0].text === "case") {
    let depth = 0;
    for (let i = 1; i < stmt.length; i++) {
      const token = stmt[i]!;
      if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
      else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
      else if (depth === 0 && token.kind === "name" && token.text === "if") break;
      else if (depth === 0 && token.kind === "op" && token.text === ":") break;
      if (isTarget(i) && stmt[i + 1]?.text !== "(" && stmt[i + 1]?.text !== "=") return true;
    }
  }

  // `as <target>` including bracketed targets (`with ctx() as (a, target):`, `except E as target:`).
  for (let i = 0; i + 1 < stmt.length; i++) {
    if (stmt[i]!.kind !== "name" || stmt[i]!.text !== "as") continue;
    let depth = 0;
    for (let k = i + 1; k < stmt.length; k++) {
      const token = stmt[k]!;
      if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
      else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
      else if (depth === 0 && token.kind === "op" && (token.text === "," || token.text === ":")) break;
      if (isTarget(k)) return true;
    }
  }

  // `import target` / `from ... import target` (when not allowed as plain import).
  if (stmt[0]?.kind === "name" && (stmt[0].text === "import" || stmt[0].text === "from")) {
    if (opts.allowPlainImport !== true) {
      let seenImport = stmt[0].text === "import";
      for (let i = 1; i < stmt.length; i++) {
        if (!seenImport) {
          if (stmt[i]!.kind === "name" && stmt[i]!.text === "import") seenImport = true;
          continue;
        }
        if (isTarget(i) && stmt[i + 1]?.text !== "as") return true;
      }
    }
    return false;
  }

  // `for ... target ... in ...` / `async for ... target ... in ...`
  const forIdx = stmt[0]?.text === "for" ? 0 : stmt[0]?.text === "async" && stmt[1]?.text === "for" ? 1 : -1;
  if (forIdx >= 0) {
    let depth = 0;
    for (let i = forIdx + 1; i < stmt.length; i++) {
      const token = stmt[i]!;
      if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
      else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
      else if (depth === 0 && token.kind === "name" && token.text === "in") break;
      if (isTarget(i)) return true;
    }
  }

  // Walrus `target :=` at any bracket depth.
  for (let i = 0; i + 1 < stmt.length; i++) {
    if (isTarget(i) && stmt[i + 1]!.kind === "op" && stmt[i + 1]!.text === ":=") return true;
  }

  // Annotated assignment `target: ... = ...` at top level.
  if (isTarget(0) && stmt[1]?.kind === "op" && stmt[1].text === ":") {
    let depth = 0;
    for (let i = 2; i < stmt.length; i++) {
      const token = stmt[i]!;
      if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
      else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
      else if (depth === 0 && token.kind === "op" && token.text === "=") return true;
    }
  }

  // Plain/augmented/chained/tuple assignment targeting `target` before the rightmost top-level assign op.
  let depth = 0;
  let lastAssignIdx = -1;
  for (let i = 0; i < stmt.length; i++) {
    const token = stmt[i]!;
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
    else if (depth === 0 && token.kind === "op" && token.text.endsWith("=") && !PY_COMPARISONS.has(token.text) && token.text !== ":=") {
      lastAssignIdx = i;
    }
  }
  if (lastAssignIdx >= 0) {
    for (let i = 0; i < lastAssignIdx; i++) {
      if (isTarget(i)) return true;
    }
  }
  return false;
}

function lineTouchesName(line: Token[], target: string, opts: { allowPlainImport?: boolean } = {}): boolean {
  const colon = line[0]?.kind === "name" && (PY_COMPOUND_HEADS.has(line[0].text) || line[0].text === "def" || line[0].text === "class")
    ? topLevelColonIndex(line)
    : -1;
  if (colon >= 0) {
    if (stmtBindsOrDeletesName(line.slice(0, colon), target, opts)) return true;
    const inline = line.slice(colon + 1);
    return inline.length > 0 && splitTopLevelSemicolons(inline).some((s) => stmtBindsOrDeletesName(s, target, opts));
  }
  return splitTopLevelSemicolons(line).some((s) => stmtBindsOrDeletesName(s, target, opts));
}

const PY_COMPARISONS = new Set(["==", "!=", "<=", ">="]);

function splitTopLevelSemicolons(tokens: Token[]): Token[][] {
  const parts: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
    if (depth === 0 && token.kind === "op" && token.text === ";") {
      if (current.length > 0) parts.push(current);
      current = [];
    } else current.push(token);
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function classBaseNames(header: Token[]): string[] | null {
  if (header[2]?.kind !== "op" || header[2].text !== "(") return [];
  let depth = 0;
  let closeIdx = -1;
  for (let i = 2; i < header.length; i++) {
    const token = header[i]!;
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}")) {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) return null;
  const bases: string[] = [];
  let entry: Token[] = [];
  const flush = (): boolean => {
    if (entry.length === 0) return true;
    // Allow only bare identifier bases — reject dotted names (`evil.MmprojModel`) and keyword
    // arguments (`metaclass=...`) so a metaclass cannot mutate `model_arch` before registration.
    if (entry.length !== 1 || entry[0]!.kind !== "name") return false;
    bases.push(entry[0]!.text);
    return true;
  };
  depth = 0;
  for (let i = 3; i < closeIdx; i++) {
    const token = header[i]!;
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
    if (depth === 0 && token.kind === "op" && token.text === ",") {
      if (!flush()) return null;
      entry = [];
    } else entry.push(token);
  }
  if (!flush()) return null;
  return bases;
}

/**
 * Classify how a module-scope class body at `classLineIdx` binds `model_arch`:
 * - `"exact"`: exactly one direct class-level binding `model_arch = gguf.MODEL_ARCH.<expectedArch>`
 *   (plain or annotated), and no other mutation/delete/global/reflective access in execution scope.
 * - `"untouched"`: zero bindings/deletes/globals/reflective calls touching `model_arch`.
 * - `"invalid"`: inline header, dedent, competing/wrong/compound binding, `global`/`nonlocal`,
 *   reflective call, or any other unmodelled form.
 */
function classBodyModelArchState(
  lines: Token[][],
  classLineIdx: number,
  expectedArch: string,
): "exact" | "untouched" | "invalid" {
  const line = lines[classLineIdx]!;
  if (classHeaderHasInlineBody(line)) return "invalid";
  const firstBody = lines[classLineIdx + 1];
  if (firstBody === undefined || firstBody[0]!.col0 === true) return "invalid";
  const bodyIndent = firstBody[0]!.indent ?? 0;
  if (bodyIndent <= 0) return "invalid";
  const expectedRhs = ["gguf", ".", "MODEL_ARCH", ".", expectedArch];
  const matchesRhs = (tokens: Token[]): boolean =>
    tokens.length === expectedRhs.length && expectedRhs.every((text, k) => tokens[k]!.text === text);
  let assignments = 0;
  let correct = true;
  let skipIndent: number | null = null;
  for (let body = classLineIdx + 1; body < lines.length && lines[body]![0]!.col0 !== true; body++) {
    const statementLine = lines[body]!;
    const indent = statementLine[0]!.indent ?? 0;
    if (indent < bodyIndent) return "invalid";
    if (skipIndent !== null) {
      if (indent > skipIndent) continue;
      skipIndent = null;
    }
    if (hasReflectiveName(statementLine)) return "invalid";
    const isDefOrClass = statementLine[0]?.kind === "name" && (
      statementLine[0].text === "def"
      || statementLine[0].text === "class"
      || (statementLine[0].text === "async" && statementLine[1]?.text === "def")
    );
    if (isDefOrClass) {
      if (lineTouchesName(statementLine, "model_arch")) correct = false;
      const colon = topLevelColonIndex(statementLine);
      if (colon >= 0 && colon === statementLine.length - 1) skipIndent = indent;
      continue;
    }
    if (indent > bodyIndent) {
      if (lineTouchesName(statementLine, "model_arch")) correct = false;
      continue;
    }
    if (statementLine[0]?.kind === "name" && PY_COMPOUND_HEADS.has(statementLine[0].text)) {
      if (lineTouchesName(statementLine, "model_arch")) correct = false;
      continue;
    }
    for (const stmt of splitTopLevelSemicolons(statementLine)) {
      if (stmt[0]?.kind === "name" && stmt[0].text === "model_arch" && stmt[1]?.kind === "op" && stmt[1].text === "=") {
        assignments++;
        if (!matchesRhs(stmt.slice(2))) correct = false;
        continue;
      }
      if (stmt[0]?.kind === "name" && stmt[0].text === "model_arch" && stmt[1]?.kind === "op" && stmt[1].text === ":") {
        let depth = 0;
        let eqIdx = -1;
        for (let i = 2; i < stmt.length; i++) {
          const token = stmt[i]!;
          if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
          else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
          else if (depth === 0 && token.kind === "op" && token.text === "=") {
            eqIdx = i;
            break;
          }
        }
        if (eqIdx >= 0) {
          assignments++;
          if (!matchesRhs(stmt.slice(eqIdx + 1))) correct = false;
        }
        continue;
      }
      if (stmtBindsOrDeletesName(stmt, "model_arch")) correct = false;
    }
  }
  if (!correct || assignments > 1) return "invalid";
  return assignments === 1 ? "exact" : "untouched";
}

/**
 * True when every module-scope `class <converterClass>` body sets exactly one direct class-level
 * binding `model_arch = gguf.MODEL_ARCH.<ggufArch>` (plain or annotated), with no competing or
 * mutating class-level `model_arch` target anywhere outside `def`/`async def`/nested `class`
 * bodies, no reflective calls at module/class-execution scope, and no module-scope mutation of
 * `<converterClass>.model_arch` (INFER-584). Class-level `if`/`for`/`while`/`try`/`with`/`match`
 * blocks execute at class creation time, so their bindings are checked rather than skipped.
 */
export function converterClassEmits(source: string, converterClass: string, ggufArch: string): boolean {
  const lines = pythonLogicalLines(source);
  if (lines === null) return false;
  for (const line of lines) {
    if (hasMutatingReflectiveName(line)) return false;
    if (lineMutatesModelArchAttr(line)) return false;
    if (lineTouchesName(line, "ModelBase", { allowPlainImport: true })) return false;
  }
  for (const idx of nonDefScopeLineIndices(lines)) {
    const line = lines[idx]!;
    if (hasReflectiveName(line)) return false;
    if (containsModelArchAttr(line)) return false;
    const isModuleClassHeader = line[0]!.col0 === true && line[0]!.text === "class";
    if (!isModuleClassHeader) {
      if (lineMentionsBareName(line, converterClass)) return false;
    } else {
      const colon = topLevelColonIndex(line);
      if (colon >= 0 && colon < line.length - 1 && lineMentionsBareName(line.slice(colon + 1), converterClass)) {
        return false;
      }
    }
  }
  let found = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line[0]!.col0 !== true || line[0]!.text !== "class" || line[1]?.text !== converterClass) continue;
    if (classBaseNames(line) === null) return false;
    for (let above = index - 1; above >= 0; above--) {
      const decorator = lines[above]!;
      if (decorator[0]!.col0 !== true || decorator[0]!.text !== "@") break;
      if (!isModelBaseRegisterPlain(decorator) && !isModelBaseExampleDecorator(decorator)) return false;
    }
    if (classBodyModelArchState(lines, index, ggufArch) !== "exact") return false;
    found++;
  }
  return found > 0;
}

function containsAttrChain(line: Token[], obj: string, attr: string): boolean {
  for (let i = 0; i + 2 < line.length; i++) {
    if (line[i]!.kind === "name" && line[i]!.text === obj && line[i + 1]!.kind === "op" && line[i + 1]!.text === "."
      && line[i + 2]!.kind === "name" && line[i + 2]!.text === attr) return true;
  }
  return false;
}

function containsRegisterAttr(line: Token[]): boolean {
  for (let i = 0; i + 1 < line.length; i++) {
    if (line[i]!.kind === "op" && line[i]!.text === "." && line[i + 1]!.kind === "name" && line[i + 1]!.text === "register") {
      return true;
    }
  }
  return false;
}

/**
 * True when `source`, read as Python code tokens (comments and string literals, including
 * docstrings, are not code), has at least one module-scope `class <converterClass>`, every
 * `class <converterClass>` carries `@ModelBase.register("A", "B", ...)` with plain string literals
 * naming `architecture` in its decorator stack, no unrecognised `.register` attribute access or
 * reflective call exists at module/class-execution scope, `MmprojModel` is not shadowed/rebound in
 * the module, and no other class registers `architecture` unless it transitively inherits only from
 * unshadowed bare `MmprojModel` companions whose own class bodies leave `model_arch` untouched or
 * set `gguf.MODEL_ARCH.MMPROJ` (matching upstream `conversion/base.py`) (INFER-584).
 */
export function converterRegistersClass(source: string, architecture: string, converterClass: string): boolean {
  const lines = pythonLogicalLines(source);
  if (lines === null) return false;

  const scopeIndices = nonDefScopeLineIndices(lines);
  // Fail closed on mutating reflective calls anywhere (including `def` bodies), reflective calls
  // at module/class-execution scope, or any MmprojModel shadowing/capture.
  for (const line of lines) {
    if (hasMutatingReflectiveName(line)) return false;
    if (lineMutatesModelArchAttr(line)) return false;
    if (lineTouchesName(line, "ModelBase", { allowPlainImport: true })) return false;
    if (lineTouchesName(line, "MmprojModel", { allowPlainImport: true })) return false;
  }
  for (const idx of scopeIndices) {
    if (hasReflectiveName(lines[idx]!)) return false;
  }

  const registersArchIn = (line: Token[]): boolean => {
    const headLen = 5; // @ ModelBase . register (
    const args = line.slice(headLen, -1);
    for (let index = 0; index < args.length; index += 2) {
      if (args[index]?.kind === "str" && args[index]?.value === architecture) return true;
    }
    return false;
  };

  // Collect all module-scope classes, their base-class lists, and their decorator stacks.
  const localClasses = new Map<string, { lineIndex: number; bases: string[] | null } | null>();
  const recognizedDecorators = new Set<number>();
  const classEntries: { name: string; registersArch: boolean; decoratorIndices: number[] }[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line[0]!.col0 !== true || line[0]!.text !== "class" || line[1]?.kind !== "name") continue;
    const className = line[1]!.text;
    localClasses.set(className, localClasses.has(className) ? null : { lineIndex: index, bases: classBaseNames(line) });
    let registersArch = false;
    const decoratorIndices: number[] = [];
    for (let above = index - 1; above >= 0; above--) {
      const decorator = lines[above]!;
      if (decorator[0]!.col0 !== true || decorator[0]!.text !== "@") break;
      decoratorIndices.push(above);
      if (containsAttrChain(decorator, "ModelBase", "register")) {
        if (!isModelBaseRegisterPlain(decorator)) return false;
        recognizedDecorators.add(above);
        if (registersArchIn(decorator)) registersArch = true;
      } else if (containsRegisterAttr(decorator)) {
        return false;
      }
    }
    classEntries.push({ name: className, registersArch, decoratorIndices });
  }

  // Reject any `.register` attribute access anywhere outside recognised col0 class decorators.
  for (let index = 0; index < lines.length; index++) {
    if (recognizedDecorators.has(index)) continue;
    if (containsRegisterAttr(lines[index]!)) return false;
  }

  const hasOnlyAllowedDecorators = (decoratorIndices: number[]): boolean =>
    decoratorIndices.every((idx) =>
      isModelBaseRegisterPlain(lines[idx]!) || isModelBaseExampleDecorator(lines[idx]!)
    );

  const isProvenMmproj = (className: string, activePath = new Set<string>()): boolean => {
    const entry = localClasses.get(className);
    if (!entry || !entry.bases || entry.bases.length === 0 || activePath.has(className)) return false;
    // Reject any rebinding, capture, or deletion of this class name anywhere (including `def` bodies).
    for (let idx = 0; idx < lines.length; idx++) {
      if (idx === entry.lineIndex) continue;
      if (lineTouchesName(lines[idx]!, className, { allowPlainImport: false })) return false;
    }
    // Upstream conversion/base.py selects MMPROJ by class model_arch == gguf.MODEL_ARCH.MMPROJ.
    const archState = classBodyModelArchState(lines, entry.lineIndex, "MMPROJ");
    if (archState === "invalid") return false;
    activePath.add(className);
    try {
      let foundMmproj = false;
      for (const base of entry.bases) {
        if (base === "TextModel" || base === "ModelBase") return false;
        if (base === "MmprojModel") foundMmproj = true;
        else if (isProvenMmproj(base, activePath)) foundMmproj = true;
        else return false;
      }
      return foundMmproj;
    } finally {
      activePath.delete(className);
    }
  };

  let matchingFound = 0;
  for (const entry of classEntries) {
    if (entry.name === converterClass) {
      if (!entry.registersArch || !hasOnlyAllowedDecorators(entry.decoratorIndices)) return false;
      matchingFound++;
    } else if (entry.registersArch) {
      if (!hasOnlyAllowedDecorators(entry.decoratorIndices) || !isProvenMmproj(entry.name)) return false;
    }
  }
  return matchingFound > 0;
}

/**
 * The arch-generic MTP drafter must be constructed by executable code in a
 * `COMMON_SPECULATIVE_TYPE_DRAFT_MTP` arm of some `switch` itself: the arm's first statement is
 * `X.push_back(std::make_unique<common_speculative_impl_draft_mtp>(args));` or
 * `return std::make_unique<common_speculative_impl_draft_mtp>(args);`, exactly (see
 * `armConstructs`). Arms are found with a C++ lexer that ignores comments, string literals and
 * preprocessor lines and tracks brace depth, so a commented-out construction, a fall-through to
 * another arm, or code after the switch does not count; any other form fails closed.
 */
export const DRAFT_MTP_CASE_CONSTRUCTS_DRAFTER: SourcePattern = {
  description: "COMMON_SPECULATIVE_TYPE_DRAFT_MTP case body constructs common_speculative_impl_draft_mtp",
  test: (source) => {
    const tokens = lexCpp(source);
    if (tokens.opaque) return false;
    return cppCaseArms(tokens, "COMMON_SPECULATIVE_TYPE_DRAFT_MTP").some((arm) =>
      armConstructs(tokens, arm, "common_speculative_impl_draft_mtp")
    );
  },
};

/**
 * The draft-mtp drafter's own function body assigns the layer count read through
 * `llama_model_n_layer_nextn(...)` (reads the MTP head), in the allowlisted form `hasCall` accepts.
 */
export const DRAFT_MTP_READS_NEXTN_LAYERS: SourcePattern = {
  description: "common_speculative_impl_draft_mtp calls llama_model_n_layer_nextn",
  test: (source) => {
    const tokens = lexCpp(source);
    if (tokens.opaque) return false;
    // Exactly one definition (INFER-546): with two (say a global one and a namespaced one), the
    // layer read could come from a different type than the one the switch arm constructs.
    const bodies = cppClassBodies(tokens, "common_speculative_impl_draft_mtp");
    return bodies !== null && bodies.length === 1 && hasCall(tokens, bodies[0]!, "llama_model_n_layer_nextn");
  },
};

function requirements(architecture: string, family: ArchitectureFamily): ArchitectureSupport {
  const { ggufArch, runtimeName, converterClass, converterFile, runtimeClass, modelFile } = family;
  const mtpSpeculativeTokens = family.mtpSpeculativeTokens ?? [
    runtimeName,
    "MTP",
    "common_speculative_impl_draft_mtp",
  ];
  const converterModule = converterFile.replace(/^conversion\//, "").replace(/\.py$/, "");
  return {
    requirements: [
      {
        path: "conversion/__init__.py",
        // The effective (last active) registry entry for this class must name the module, so an
        // unrelated qwen4exp entry, a commented-out entry, or an overriding duplicate cannot pass.
        tokenGroups: [],
        patterns: [
          {
            description: `effective registry entry maps "${architecture}" to "${converterModule}"`,
            test: (source) => effectiveConverterModule(source, architecture) === converterModule,
          },
        ],
      },
      {
        path: converterFile,
        tokenGroups: [
          [architecture],
          [`class ${converterClass}`],
          [`MODEL_ARCH.${ggufArch}`],
        ],
        ...(family.requireConverterRegistration === true
          ? {
              patterns: [
                {
                  description: `active @ModelBase.register("${architecture}") decorates class ${converterClass}`,
                  test: (source: string) => converterRegistersClass(source, architecture, converterClass),
                },
                {
                  description: `class ${converterClass} itself sets model_arch = gguf.MODEL_ARCH.${ggufArch}`,
                  test: (source: string) => converterClassEmits(source, converterClass, ggufArch),
                },
              ],
            }
          : {}),
      },
      {
        path: "gguf-py/gguf/constants.py",
        tokenGroups: [[ggufArch, `"${runtimeName}"`]],
      },
      {
        path: "src/llama-arch.cpp",
        tokenGroups: [[`LLM_ARCH_${ggufArch}`, `"${runtimeName}"`]],
      },
      {
        path: "src/llama-model.cpp",
        tokenGroups: [[`case LLM_ARCH_${ggufArch}`, `new ${runtimeClass}`]],
        patterns: [
          {
            description: `active case LLM_ARCH_${ggufArch} arm returns new ${runtimeClass}(...)`,
            test: (source: string) => {
              const tokens = lexCpp(source);
              if (tokens.opaque) return false;
              return cppCaseArms(tokens, `LLM_ARCH_${ggufArch}`).some((arm) =>
                armReturnsNew(tokens, arm, runtimeClass)
              );
            },
          },
        ],
      },
      {
        path: modelFile,
        tokenGroups: [
          [`${runtimeClass}::load_arch_hparams`],
          [`${runtimeClass}::build_arch_graph`],
        ],
      },
    ],
    requireTextModality: family.requireTextModality === true,
    declaredArchitectures: family.requireDeclaredArchitecture === true ? family.architectures : null,
    mtpRequirements: [
      {
        path: modelFile,
        tokenGroups: [[`${runtimeClass}::graph_mtp::graph_mtp`, "LLM_GRAPH_TYPE_DECODER_MTP"]],
      },
      {
        path: "common/speculative.cpp",
        tokenGroups: [[...mtpSpeculativeTokens]],
        ...(family.mtpSpeculativePatterns ? { patterns: [...family.mtpSpeculativePatterns] } : {}),
      },
    ],
  };
}

export const FAMILIES: readonly ArchitectureFamily[] = [
  {
    architectures: ["Qwen3_5ForConditionalGeneration", "Qwen3_5ForCausalLM"],
    ggufArch: "QWEN35",
    runtimeName: "qwen35",
    converterClass: "Qwen3_5TextModel",
    converterFile: "conversion/qwen.py",
    runtimeClass: "llama_model_qwen35",
    modelFile: "src/models/qwen35.cpp",
  },
  {
    architectures: ["Qwen3_5MoeForConditionalGeneration", "Qwen3_5MoeForCausalLM"],
    ggufArch: "QWEN35MOE",
    runtimeName: "qwen35moe",
    converterClass: "Qwen3_5MoeTextModel",
    converterFile: "conversion/qwen.py",
    runtimeClass: "llama_model_qwen35moe",
    modelFile: "src/models/qwen35moe.cpp",
  },
  {
    // Qwen 4 (Qwen/Qwen4-35B-A3B, 2026-12-04). Upstream llama.cpp 74e7f446 ("model: qwen4", #33626)
    // maps the official Qwen4 and Qwen4Moe classes onto the existing qwen4exp runtime
    // (Qwen3.8-Flash-Next). The MTP head ships as a separate sidecar GGUF and is drafted by the
    // arch-generic draft-mtp implementation, which never names the architecture.
    architectures: [
      "Qwen4MoeForConditionalGeneration",
      "Qwen4MoeForCausalLM",
      "Qwen4ForConditionalGeneration",
      "Qwen4ForCausalLM",
    ],
    ggufArch: "QWEN4EXP",
    runtimeName: "qwen4exp",
    converterClass: "Qwen4ExpTextModel",
    converterFile: "conversion/qwen4exp.py",
    runtimeClass: "llama_model_qwen4exp",
    modelFile: "src/models/qwen4exp.cpp",
    // The patterns prove the draft-mtp case itself builds the drafter and that the drafter's own
    // definition queries the model's MTP layer count.
    mtpSpeculativeTokens: ["common_speculative_impl_draft_mtp"],
    mtpSpeculativePatterns: [DRAFT_MTP_CASE_CONSTRUCTS_DRAFTER, DRAFT_MTP_READS_NEXTN_LAYERS],
  },
  {
    // Liquid AI LFM3 text model (LiquidAI/LFM3-1.7B, 2026-10-27; INFER-583). Supported upstream since
    // llama.cpp b11960 (v0.8.0); the production runtime 74e7f446 contains it. Only the text class
    // is listed: the VL/Omni/Audio/d1 variants need projector or decision-head serving that has not
    // been reviewed here. LFM3 has no MTP head, so releases declare nativeMtp=false.
    architectures: ["Lfm3ForCausalLM"],
    ggufArch: "LFM3",
    runtimeName: "lfm3",
    converterClass: "LFM3Model",
    converterFile: "conversion/lfm3.py",
    runtimeClass: "llama_model_lfm3",
    modelFile: "src/models/lfm3.cpp",
    // The VL, Omni, Audio and d1 wrappers nest Lfm3ForCausalLM in text_config.architectures, and
    // ingestion archives that nested class: require the top-level class and a text release.
    requireTextModality: true,
    requireDeclaredArchitecture: true,
    requireConverterRegistration: true,
  },
];

export function buildSupport(families: readonly ArchitectureFamily[]): Map<string, ArchitectureSupport> {
  const support = new Map<string, ArchitectureSupport>();
  for (const family of families) {
    for (const architecture of family.architectures) {
      if (support.has(architecture)) throw new Error(`duplicate architecture family: ${architecture}`);
      support.set(architecture, requirements(architecture, family));
    }
  }
  return support;
}

const SUPPORT = buildSupport(FAMILIES);

export function runtimeCompatibilitySourcePaths(): string[] {
  const paths = new Set<string>();
  for (const support of SUPPORT.values()) {
    for (const requirement of [...support.requirements, ...support.mtpRequirements]) {
      paths.add(requirement.path);
    }
  }
  return [...paths].sort();
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function inspectRequirement(
  requirement: SourceRequirement,
  sources: Record<string, string>
): RuntimeCompatibilityEvidence {
  const source = sources[requirement.path];
  if (source === undefined) {
    return {
      path: requirement.path,
      sha256: null,
      checks: [{ description: "required source file is present", passed: false }],
      passed: false,
    };
  }
  const checks = [
    ...requirement.tokenGroups.map((tokens) => ({
      description: `contains ${tokens.join(" + ")}`,
      passed: tokens.every((token) => source.includes(token)),
    })),
    ...(requirement.patterns ?? []).map((item) => ({
      description: item.description,
      passed: item.test(source),
    })),
  ];
  return {
    path: requirement.path,
    sha256: sha256(source),
    checks,
    passed: checks.every((check) => check.passed),
  };
}

function mergeEvidence(evidence: RuntimeCompatibilityEvidence[]): RuntimeCompatibilityEvidence[] {
  const merged = new Map<string, RuntimeCompatibilityEvidence>();
  for (const item of evidence) {
    const prior = merged.get(item.path);
    if (prior === undefined) {
      merged.set(item.path, item);
    } else {
      prior.checks.push(...item.checks);
      prior.passed = prior.passed && item.passed;
    }
  }
  return [...merged.values()].sort((left, right) => left.path.localeCompare(right.path));
}

const MAX_DECLARED_ENTRIES = 16;

/**
 * Bounded, non-recursive summary of an untrusted top-level `architectures` value: strings are kept
 * (truncated), every other entry becomes `<type>`, and at most 16 entries are listed. A non-array
 * becomes a single type label. Safe to stringify whatever the config contains.
 */
export function summarizeDeclared(value: unknown): string | string[] {
  // Only identifier-shaped strings are echoed; anything else (Markdown, backticks, spaces) becomes
  // a fixed label so reports can never render untrusted text.
  const label = (item: unknown): string =>
    typeof item === "string"
      ? /^[A-Za-z0-9_]{1,120}$/.test(item)
        ? item
        : "<invalid string>"
      : `<${item === null ? "null" : Array.isArray(item) ? "array" : typeof item}>`;
  if (value === undefined) return "<no archived config>";
  if (!Array.isArray(value)) return label(value);
  const entries = value.slice(0, MAX_DECLARED_ENTRIES).map(label);
  if (value.length > MAX_DECLARED_ENTRIES) entries.push(`<${value.length - MAX_DECLARED_ENTRIES} more>`);
  return entries;
}

export function inspectModelRuntimeCompatibility(
  input: RuntimeCompatibilityInput
): ModelRuntimeCompatibilityReport {
  if (input.release.schemaVersion !== 1) throw new Error("unsupported release inspection schema");
  if (!MODEL_ID_RE.test(input.release.model.id)) throw new Error("release model id is malformed");
  if (!COMMIT_RE.test(input.release.model.revision)) throw new Error("release revision is not immutable");
  if (!COMMIT_RE.test(input.requestedRuntimeCommit)) {
    throw new Error("requested runtime commit must be an immutable lowercase 40-character revision");
  }
  if (!COMMIT_RE.test(input.checkoutRuntimeCommit)) {
    throw new Error("checkout runtime commit must be an immutable lowercase 40-character revision");
  }
  if (!Array.isArray(input.release.architecture.architectures)) {
    throw new Error("release architecture list is malformed");
  }

  const reasons: string[] = [];
  if (input.checkoutRuntimeCommit !== input.requestedRuntimeCommit) {
    reasons.push(
      `runtime commit mismatch: requested ${input.requestedRuntimeCommit}, checkout ${input.checkoutRuntimeCommit}`
    );
  }
  if (!input.checkoutSourceClean) {
    reasons.push("runtime checkout has tracked modifications in compatibility-critical sources");
  }

  const architectureNames = [...new Set(input.release.architecture.architectures)];
  const supportedNames = architectureNames.filter((architecture) => SUPPORT.has(architecture));
  let selectedArchitecture: string | null = null;
  if (architectureNames.length !== 1 || supportedNames.length !== 1) {
    if (supportedNames.length === 0) {
      reasons.push(
        `unsupported official architecture: ${architectureNames.length === 0 ? "none" : architectureNames.join(", ")}`
      );
    } else {
      reasons.push("release must name exactly one supported architecture");
    }
  } else {
    selectedArchitecture = supportedNames[0]!;
  }

  let evidence: RuntimeCompatibilityEvidence[] = [];
  let checkedDeclared = false;
  if (selectedArchitecture !== null) {
    const support = SUPPORT.get(selectedArchitecture)!;
    if (support.declaredArchitectures !== null) {
      checkedDeclared = true;
      const declared: unknown = input.declaredArchitectures;
      const allowed = support.declaredArchitectures;
      const valid =
        Array.isArray(declared) &&
        declared.length > 0 &&
        declared.every((name: unknown) => typeof name === "string" && allowed.includes(name));
      if (!valid) {
        reasons.push(
          `${selectedArchitecture} requires an archived top-level architecture list drawn only from ${allowed.join(", ")}; found ${JSON.stringify(summarizeDeclared(declared))}`
        );
      }
    }
    if (support.requireTextModality && input.release.modality?.kind !== "text") {
      reasons.push(
        `${selectedArchitecture} is accepted only for a text release; release modality is ${input.release.modality?.kind ?? "missing"}`
      );
    }
    const required = input.release.speculation.nativeMtp
      ? [...support.requirements, ...support.mtpRequirements]
      : support.requirements;
    evidence = mergeEvidence(required.map((requirement) => inspectRequirement(requirement, input.sources)));
    for (const item of evidence) {
      for (const check of item.checks) {
        if (!check.passed) reasons.push(`${item.path}: ${check.description} is not proven`);
      }
    }
  }

  return {
    schemaVersion: 1,
    model: input.release.model.id,
    modelRevision: input.release.model.revision,
    requestedRuntimeCommit: input.requestedRuntimeCommit,
    runtimeCommit: input.checkoutRuntimeCommit,
    checkoutSourceClean: input.checkoutSourceClean,
    selectedArchitecture,
    nativeMtpRequired: input.release.speculation.nativeMtp,
    ...(checkedDeclared ? { declaredArchitectures: summarizeDeclared(input.declaredArchitectures) } : {}),
    supported: reasons.length === 0 && selectedArchitecture !== null,
    reasons,
    evidence,
  };
}

export function renderModelRuntimeCompatibilityMarkdown(
  report: ModelRuntimeCompatibilityReport
): string {
  const lines = [
    "# Model runtime compatibility report",
    "",
    `**Runtime compatibility: ${report.supported ? "PASS" : "FAIL"}**`,
    "",
    `- Model: \`${report.model}\``,
    `- Model revision: \`${report.modelRevision}\``,
    `- Requested llama.cpp revision: \`${report.requestedRuntimeCommit}\``,
    `- Checkout revision: \`${report.runtimeCommit}\``,
    `- Compatibility-critical checkout sources clean: ${report.checkoutSourceClean ? "yes" : "no"}`,
    `- Official architecture: ${report.selectedArchitecture === null ? "unsupported/ambiguous" : `\`${report.selectedArchitecture}\``}`,
    `- Native MTP required: ${report.nativeMtpRequired ? "yes" : "no"}`,
    ...("declaredArchitectures" in report
      ? [`- Archived top-level architectures (config.json): \`${JSON.stringify(report.declaredArchitectures)}\``]
      : []),
    "",
    "## Decision reasons",
    "",
    ...(report.reasons.length === 0 ? ["- None; every required proof passed."] : report.reasons.map((reason) => `- ${reason}`)),
    "",
    "## Source SHA-256 evidence",
    "",
    "| Source | SHA-256 | Checks | Result |",
    "|---|---|---|---|",
    ...report.evidence.map(
      (item) =>
        `| \`${item.path}\` | \`${item.sha256 ?? "missing"}\` | ${item.checks.map((check) => `${check.passed ? "PASS" : "FAIL"}: ${check.description}`).join("<br>")} | ${item.passed ? "PASS" : "FAIL"} |`
    ),
    "",
    "A PASS proves only source-level converter/runtime wiring at the named revisions. It does not prove a successful build, reference parity, backend correctness, performance, or deployment readiness.",
    "",
  ];
  return lines.join("\n");
}
