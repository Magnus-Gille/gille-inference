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

function pythonLogicalLines(source: string): Token[][] {
  const lines: Token[][] = [];
  let current: Token[] = [];
  for (const token of lexPython(source)) {
    if (token.kind === "op" && token.text === "\n") {
      if (current.length > 0) lines.push(current);
      current = [];
    } else current.push(token);
  }
  if (current.length > 0) lines.push(current);
  return lines;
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

function classHeaderHasInlineBody(line: Token[]): boolean {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const token = line[i]!;
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
    else if (depth === 0 && token.kind === "op" && token.text === ":") return i < line.length - 1;
  }
  return true;
}

function stmtMentionsModelArchAsTarget(stmt: Token[]): boolean {
  if (stmt[0]?.kind === "name" && stmt[0].text === "del") {
    return stmt.some((token, idx) =>
      token.kind === "name" && token.text === "model_arch" && stmt[idx - 1]?.text !== "."
    );
  }
  let depth = 0;
  let lastAssignIdx = -1;
  for (let i = 0; i < stmt.length; i++) {
    const token = stmt[i]!;
    if (token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{")) depth++;
    else if (token.kind === "op" && (token.text === ")" || token.text === "]" || token.text === "}") && depth > 0) depth--;
    else if (depth === 0 && token.kind === "op" && token.text.endsWith("=") && !PY_COMPARISONS.has(token.text)) {
      lastAssignIdx = i;
    }
  }
  if (lastAssignIdx < 0) return false;
  for (let i = 0; i < lastAssignIdx; i++) {
    if (stmt[i]!.kind === "name" && stmt[i]!.text === "model_arch" && stmt[i - 1]?.text !== ".") return true;
  }
  return false;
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
    // Skip keyword arguments such as `metaclass=...`.
    if (entry.length >= 2 && entry[0]!.kind === "name" && entry[1]!.kind === "op" && entry[1]!.text === "=") return true;
    for (let i = 0; i < entry.length; i++) {
      if (i % 2 === 0 && entry[i]!.kind !== "name") return false;
      if (i % 2 === 1 && (entry[i]!.kind !== "op" || entry[i]!.text !== ".")) return false;
    }
    if (entry.length % 2 === 0) return false;
    bases.push(entry[entry.length - 1]!.text);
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

function isMmprojOnlyClass(header: Token[]): boolean {
  const bases = classBaseNames(header);
  return bases !== null && bases.includes("MmprojModel") && !bases.includes("TextModel") && !bases.includes("ModelBase");
}

/**
 * True when every module-scope `class <converterClass>` body sets exactly one direct class-level
 * binding `model_arch = gguf.MODEL_ARCH.<ggufArch>` (plain or annotated), with no competing or
 * mutating class-level `model_arch` target (INFER-584). Nested suites (methods, `if False:`, etc.)
 * are skipped by column indentation. Reads code tokens only, so comments and docstrings never count.
 */
export function converterClassEmits(source: string, converterClass: string, ggufArch: string): boolean {
  const lines = pythonLogicalLines(source);
  const expectedRhs = ["gguf", ".", "MODEL_ARCH", ".", ggufArch];
  const matchesRhs = (tokens: Token[]): boolean =>
    tokens.length === expectedRhs.length && expectedRhs.every((text, k) => tokens[k]!.text === text);
  let found = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line[0]!.col0 !== true || line[0]!.text !== "class" || line[1]?.text !== converterClass) continue;
    if (classHeaderHasInlineBody(line)) return false;
    const firstBody = lines[index + 1];
    if (firstBody === undefined || firstBody[0]!.col0 === true) return false;
    const bodyIndent = firstBody[0]!.indent ?? 0;
    if (bodyIndent <= 0) return false;
    let assignments = 0;
    let correct = true;
    for (let body = index + 1; body < lines.length && lines[body]![0]!.col0 !== true; body++) {
      const statementLine = lines[body]!;
      const indent = statementLine[0]!.indent ?? 0;
      if (indent < bodyIndent) return false;
      if (indent > bodyIndent) continue;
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
        if (stmtMentionsModelArchAsTarget(stmt)) correct = false;
      }
    }
    if (assignments !== 1 || !correct) return false;
    found++;
  }
  return found > 0;
}

/**
 * True when `source`, read as Python code tokens (comments and string literals, including
 * docstrings, are not code), has at least one module-scope `class <converterClass>`, every
 * `class <converterClass>` carries `@ModelBase.register("A", "B", ...)` with plain string literals
 * naming `architecture` in its decorator stack, and no other non-`MmprojModel` module-scope class
 * registers `architecture` (INFER-584). Sharing an architecture between a text model and an
 * `MmprojModel` projector class is an upstream llama.cpp pattern and remains allowed.
 */
export function converterRegistersClass(source: string, architecture: string, converterClass: string): boolean {
  // Opaque f-/t-strings elsewhere in the module are still single string tokens; only the
  // decorator arguments must be plain literals (an f-string has no `value`, so it never counts).
  const lines = pythonLogicalLines(source);

  const registers = (line: Token[]): boolean => {
    const head = ["@", "ModelBase", ".", "register", "("];
    if (line.length < head.length + 1 || line[0]!.col0 !== true) return false;
    if (!head.every((text, index) => line[index]!.text === text)) return false;
    if (line[line.length - 1]!.text !== ")") return false;
    const args = line.slice(head.length, -1);
    const values: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const token = args[index]!;
      if (index % 2 === 0) {
        if (token.kind !== "str" || token.value === undefined || token.opaque === true) return false;
        values.push(token.value);
      } else if (token.text !== ",") return false;
    }
    return values.includes(architecture);
  };

  let matchingFound = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line[0]!.col0 !== true || line[0]!.text !== "class" || line[1]?.kind !== "name") continue;
    const className = line[1]!.text;
    let registersArch = false;
    for (let above = index - 1; above >= 0; above--) {
      const decorator = lines[above]!;
      if (decorator[0]!.col0 !== true || decorator[0]!.text !== "@") break;
      if (registers(decorator)) registersArch = true;
    }
    if (className === converterClass) {
      if (!registersArch) return false;
      matchingFound++;
    } else if (registersArch && !isMmprojOnlyClass(line)) {
      return false;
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
