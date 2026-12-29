import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, writeSync, type Dirent, type Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import { CODE_LOOP_TOTAL_WALL_MAX_S, CODE_LOOP_TOTAL_WALL_MIN_S } from "./code-loop-deadline.js";
import { validateSchemaChecks } from "./code-loop-schema-checks.js";
import { validateClientRunId } from "./code-loop-store.js";
import {
  CODE_LOOP_AGENT_CHECK_ATTEMPT_MAX,
  type CodeLoopCaps,
  type CodeLoopCapsConfig,
  type CodeLoopCapsRequest,
  type CodeLoopRequest,
} from "./code-loop-types.js";
import {
  CONTENT_CAPTURE_NONE,
  CONTENT_CAPTURE_OPT_OUT_CONTRACT,
  parseContentCaptureArgument,
} from "./content-capture.js";
import { parseExecutionTrafficPurpose } from "./execution-feedback-contract.js";
import { isKeyedExposureFingerprintAvailable } from "./task-exposure.js";
import { TASK_TYPES } from "./taxonomy.js";

// ─── MCP tool catalogue contract & schema definitions ───────────────────────────────────

/** Immutable wire/harness contract identifier reported in every #247 result. */
export const CODE_LOOP_HARNESS_VERSION = "code-loop-pi-2026-09-05-v9";
export const CODE_LOOP_CAPABILITIES = {
  start_idempotency: "client-run-id-v1",
  agent_checks: "pi-bash-events-v3",
  result_scope: "writable-v1",
  completion_accounting: "bounded-turns-v1",
} as const;
export const CODE_LOOP_TOOL_CONTRACT_ADVERTISEMENT =
  `contract[harness=${CODE_LOOP_HARNESS_VERSION};agent_checks=${CODE_LOOP_CAPABILITIES.agent_checks};` +
  `result_scope=${CODE_LOOP_CAPABILITIES.result_scope};completion_accounting=${CODE_LOOP_CAPABILITIES.completion_accounting};` +
  `schema=3;max_attempts=${CODE_LOOP_AGENT_CHECK_ATTEMPT_MAX}]`;

const CODE_LOOP_TERMINAL_STATUS_ENUM = ["completed", "cap-exceeded", "degenerate", "arm-error", "orphaned"] as const;
const CODE_LOOP_JOB_STATUS_ENUM = ["running", ...CODE_LOOP_TERMINAL_STATUS_ENUM] as const;
const CODE_LOOP_REFUSAL_ENUM = [
  "deadline-exceeded", "disabled", "busy", "maintenance", "model_hold", "lease-unavailable", "cage-unavailable", "cage-transport-unavailable", "insufficient_memory", "memory_admission_unavailable", "m5_memory_busy", "invalid-request", "conflict", "admission-recovery", "content-capture-unsupported",
] as const;

const CODE_LOOP_START_OUTPUT_SCHEMA = {
  // Claude Code validates the top-level MCP output schema as an object before applying
  // JSON Schema combinators. Keep the existing response variants, but advertise that
  // required object root explicitly for interoperable clients.
  type: "object",
  oneOf: [
    {
      type: "object",
      properties: {
        work_id: { type: "string", pattern: "^cl-" },
        status: { enum: CODE_LOOP_JOB_STATUS_ENUM },
      },
      required: ["work_id", "status"],
    },
    {
      type: "object",
      properties: {
        refusal: { enum: CODE_LOOP_REFUSAL_ENUM },
      },
      required: ["refusal"],
    },
  ],
} as const;

export function codeLoopToolDefs(): unknown[] {
  return [
    {
      name: "code_loop_start",
      description:
        "OWNER-ONLY. Start an ASYNC sandboxed agentic coding run on the box: a pi subprocess (native " +
        "tool-calling, read/edit/write/bash) drives the local coding model inside an OS cage against " +
        "caller-supplied seed files. An optional client_run_id makes start durable and idempotent. " +
        "Returns a work_id immediately; poll code_loop_status and fetch " +
        "code_loop_result. The deliverable is a git diff vs the seed commit — the box never touches a " +
        "live checkout. Provide the files the task needs (≤64 / ≤2MB), the instruction, and optionally " +
        `an owner-authored check_cmd + writable/protected globs. Omit writable for seeded-only scope. ${CODE_LOOP_TOOL_CONTRACT_ADVERTISEMENT}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          client_run_id: {
            type: "string",
            pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
            description: "optional durable caller idempotency key (client-run-id-v1)",
          },
          learning_task_stamp: {
            type: "object",
            description:
              "optional Grimnir LearningTaskContract v1 Hugin request stamp; requires an exact " +
              "fresh authenticated preflight and is echoed only after durable admission",
          },
          instruction: { type: "string", minLength: 1, description: "the complete self-contained task prompt" },
          traffic_purpose: { type: "string", enum: ["organic", "evaluation", "synthetic"] },
          files: {
            type: "array",
            description: "seed files (relative paths); required in Phase 1",
            minItems: 1,
            maxItems: 64,
            items: {
              type: "object",
              additionalProperties: false,
              properties: { path: { type: "string" }, content: { type: "string" } },
              required: ["path", "content"],
            },
          },
          check_cmd: { type: "string", description: "owner-authored verification command run in the sandbox post-loop (120s cap)" },
          schema_checks: {
            type: "array", minItems: 1, maxItems: 8,
            description: "Required for unit-test-gen: owner-authored behavioral checks of the supplied schema, not syntax checks. All must exit zero; failures withhold diff and summary. Shared 120s post-check budget. Protect verifier/reference files and keep them outside writable scope.",
            items: { type: "object", additionalProperties: false, required: ["name", "command"], properties: {
              name: { type: "string", pattern: "^[a-z0-9][a-z0-9._:-]{0,79}$" },
              command: { type: "string", minLength: 1, maxLength: 8192 },
            } },
          },
          writable: {
            type: "array",
            items: { type: "string" },
            description: "enforceable returned-change paths/globs; omitted means exact seeded files only",
          },
          protected: { type: "array", items: { type: "string" }, description: "globs whose modification is reported at exit" },
          task_type: { type: "string", enum: TASK_TYPES.map((task) => task.id), description: "optional canonical task vocabulary; omit to classify from instruction" },
          ...(isKeyedExposureFingerprintAvailable() ? { content_capture: {
            type: "string",
            enum: [CONTENT_CAPTURE_NONE],
            description:
              `optional per-call opt-out (${CONTENT_CAPTURE_OPT_OUT_CONTRACT}): 'none' keeps per-turn owner-log rows, the ledger ` +
              "row and the durable run record metadata-only, holds the result in memory only, and deletes the sandbox once " +
              "cleanup is proved; refused as content-capture-unsupported where per-turn suppression is unavailable",
          } } : {}),
          caps: {
            type: "object",
            additionalProperties: false,
            properties: {
              wall_s: { type: "number" },
              turns: { type: "number" },
              completion_tokens: { type: "number" },
              total_wall_s: { type: "integer", minimum: CODE_LOOP_TOTAL_WALL_MIN_S, maximum: CODE_LOOP_TOTAL_WALL_MAX_S, description: "optional whole-job budget from start admission through terminal cleanup; reserves 75s for cleanup and forbids later phases after the work cutoff" },
              edit_deadline_turn: {
                type: "integer",
                minimum: 1,
                description: "optional first edit/write deadline; must be <= effective turns",
              },
            },
          },
        },
        required: ["instruction", "files"],
      },
      outputSchema: CODE_LOOP_START_OUTPUT_SCHEMA,
    },
    {
      name: "code_loop_status",
      description: "OWNER-ONLY. Poll async code_loop state.",
      inputSchema: { type: "object", additionalProperties: false, properties: { work_id: { type: "string", minLength: 1 } }, required: ["work_id"] },
      outputSchema: { type: "object", oneOf: [
        { type: "object", properties: { status: { enum: CODE_LOOP_JOB_STATUS_ENUM } }, required: ["status"] },
        { type: "object", properties: { error: { const: "unknown work_id" } }, required: ["error"] },
      ] },
    },
    {
      name: "code_loop_result",
      description:
        "OWNER-ONLY. Fetch async code_loop result.",
      inputSchema: { type: "object", additionalProperties: false, properties: { work_id: { type: "string", minLength: 1 } }, required: ["work_id"] },
      outputSchema: { type: "object", oneOf: [
        { type: "object", properties: { status: { const: "running" } }, required: ["status"] },
        { type: "object", properties: { status: { enum: CODE_LOOP_TERMINAL_STATUS_ENUM }, error: { const: "terminal result unavailable after restart" } }, required: ["status", "error"] },
        { type: "object", not: { required: ["error"] }, properties: { status: { enum: CODE_LOOP_TERMINAL_STATUS_ENUM } }, required: ["status"] },
        { type: "object", properties: { error: { const: "unknown work_id" } }, required: ["error"] },
      ] },
    },
  ];
}

// ─── Caps ───────────────────────────────────────────────────────────────────────────────

function clampInt(v: number | undefined, def: number, max: number): number {
  if (v === undefined || !Number.isFinite(v)) return def;
  return Math.min(Math.max(Math.floor(v), 1), max);
}

export function clampCaps(req: CodeLoopCapsRequest | undefined, c: CodeLoopCapsConfig): CodeLoopCaps {
  const turns = clampInt(req?.turns, c.turnsDefault, c.turnsMax);
  const deadline = req?.edit_deadline_turn;
  return {
    wall_s: clampInt(req?.wall_s, c.wallSDefault, c.wallSMax),
    ...(req?.total_wall_s === undefined ? {} : { total_wall_s: req.total_wall_s }),
    turns,
    completion_tokens: clampInt(req?.completion_tokens, c.tokensDefault, c.tokensMax),
    ...(typeof deadline === "number" && Number.isInteger(deadline) && deadline >= 1 && deadline <= turns
      ? { edit_deadline_turn: deadline }
      : {}),
  };
}

// ─── Request validation ─────────────────────────────────────────────────────────────────

const MAX_FILES = 64;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_SCOPE_PATTERNS = 64;
const MAX_SCOPE_PATTERN_BYTES = 512;

const GENERATED_ARTIFACT_DIRS = new Set([
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".hypothesis",
  ".tox",
  ".nox",
  ".cache",
]);
const GENERATED_ARTIFACT_EXTENSIONS = [".pyc", ".pyo", ".class", ".tsbuildinfo"] as const;

/** Generated interpreter/build cache artifacts never enter a returned code-loop diff. */
export function isGeneratedCodeLoopArtifact(path: string): boolean {
  const components = path.split("/");
  return components.some((component) => GENERATED_ARTIFACT_DIRS.has(component)) ||
    components.some((component) => GENERATED_ARTIFACT_EXTENSIONS.some((extension) => component.endsWith(extension)));
}

export function normalizeRelativeCodeLoopPath(value: string, label: string, allowGlob: boolean): string {
  if (value.length === 0 || value.includes("\0")) {
    throw new Error(`code-loop: ${label} must be a non-empty path without NUL bytes.`);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_SCOPE_PATTERN_BYTES) {
    throw new Error(`code-loop: ${label} is too long.`);
  }
  // The sandbox is POSIX. Refuse alternate separator and drive-letter spellings rather than let
  // admission, filesystem materialization, and result matching interpret the same bytes differently.
  if (value.includes("\\") || isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error(`code-loop: ${label} must be a relative POSIX path.`);
  }
  const normalized: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (normalized.length === 0) throw new Error(`code-loop: ${label} escapes the sandbox.`);
      normalized.pop();
      continue;
    }
    if (!allowGlob && /[*?\[\]]/.test(part)) {
      throw new Error(`code-loop: ${label} '${value}' must name a file, not a glob.`);
    }
    normalized.push(part);
  }
  if (normalized.length === 0) throw new Error(`code-loop: ${label} resolves to the sandbox root.`);
  if (normalized.some((part) => part.toLowerCase() === ".git")) {
    throw new Error(`code-loop: ${label} targets a .git directory.`);
  }
  return normalized.join("/");
}

function normalizeCodeLoopScopePattern(value: string, label: string): string {
  // Do not give `..` glob components normalization semantics: an allowlist should be readable
  // byte-for-byte and never rely on traversal before matching.
  if (value.split("/").some((part) => part === "..")) {
    throw new Error(`code-loop: ${label} contains a '..' component.`);
  }
  return normalizeRelativeCodeLoopPath(value, label, true);
}

export function effectiveWritableGlobs(req: CodeLoopRequest): string[] {
  return req.writable === undefined
    ? req.files.map((file) => normalizeRelativeCodeLoopPath(file.path, "seed path", false))
    : req.writable.map((pattern) => normalizeCodeLoopScopePattern(pattern, "writable scope"));
}

export function normalizedProtectedGlobs(req: CodeLoopRequest): string[] {
  return req.protected === undefined
    ? []
    : req.protected.map((pattern) => normalizeCodeLoopScopePattern(pattern, "protected scope"));
}

export type ValidateResult =
  | { ok: true; caps: CodeLoopCaps }
  | { ok: false; message: string };

export type StructuralValidateResult =
  | { ok: true }
  | { ok: false; message: string };

/** Immutable shape/size checks required before safely deriving the durable request identity. */
export function validateCodeLoopRequestStructure(req: CodeLoopRequest): StructuralValidateResult {
  if (!parseExecutionTrafficPurpose(req.traffic_purpose).ok) return { ok: false, message: "Invalid traffic_purpose." };
  const capture = parseContentCaptureArgument(req.content_capture);
  if (!capture.ok) return { ok: false, message: capture.message };
  const schemaError = validateSchemaChecks(req.schema_checks);
  if (schemaError !== null) return { ok: false, message: schemaError };
  try {
    validateClientRunId(req.client_run_id);
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  if (typeof req.instruction !== "string" || req.instruction.trim() === "") {
    return { ok: false, message: "`instruction` is required." };
  }
  if (!Array.isArray(req.files) || req.files.length === 0) {
    return { ok: false, message: "`files` is required in Phase 1 (inline seeding) — provide at least one file." };
  }
  if (req.files.length > MAX_FILES) {
    return { ok: false, message: `Too many seed files (${req.files.length} > ${MAX_FILES}).` };
  }
  let total = 0;
  const seenPaths = new Set<string>();
  for (const f of req.files) {
    if (typeof f.path !== "string" || typeof f.content !== "string") {
      return { ok: false, message: "Each seed file needs a string `path` and string `content`." };
    }
    let normalizedPath: string;
    try {
      normalizedPath = normalizeRelativeCodeLoopPath(f.path, "seed path", false);
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
    if (seenPaths.has(normalizedPath)) return { ok: false, message: `Duplicate seed path '${f.path}'.` };
    seenPaths.add(normalizedPath);
    total += Buffer.byteLength(f.content, "utf8");
  }
  if (total > MAX_TOTAL_BYTES) {
    return { ok: false, message: `Seed content too large (${total} bytes > ${MAX_TOTAL_BYTES}).` };
  }
  for (const field of ["writable", "protected"] as const) {
    const patterns = req[field];
    if (patterns === undefined) continue;
    if (!Array.isArray(patterns)) {
      return { ok: false, message: `\`${field}\` must be an array of relative paths or globs.` };
    }
    if (patterns.length > MAX_SCOPE_PATTERNS) {
      return { ok: false, message: `Too many ${field} scope entries (${patterns.length} > ${MAX_SCOPE_PATTERNS}).` };
    }
    for (const pattern of patterns) {
      if (typeof pattern !== "string") {
        return { ok: false, message: `Each ${field} scope entry must be a string.` };
      }
      try {
        normalizeCodeLoopScopePattern(pattern, `${field} scope`);
      } catch (err) {
        return { ok: false, message: (err as Error).message };
      }
    }
  }
  // With the safe default the seed is the writable contract. A seed that is unconditionally
  // filtered from results makes that contract impossible, so refuse it before durable admission.
  if (req.writable === undefined) {
    for (const path of seenPaths) {
      if (isGeneratedCodeLoopArtifact(path)) {
        return { ok: false, message: `Seed path '${path}' is a generated cache/bytecode artifact and cannot be writable.` };
      }
    }
  }
  const totalWall = req.caps?.total_wall_s;
  if (totalWall !== undefined && (typeof totalWall !== "number" || !Number.isInteger(totalWall) || totalWall < CODE_LOOP_TOTAL_WALL_MIN_S || totalWall > CODE_LOOP_TOTAL_WALL_MAX_S)) {
    return { ok: false, message: `\`caps.total_wall_s\` must be an integer between ${CODE_LOOP_TOTAL_WALL_MIN_S} and ${CODE_LOOP_TOTAL_WALL_MAX_S}.` };
  }
  const rawDeadline = req.caps?.edit_deadline_turn;
  if (rawDeadline !== undefined) {
    if (typeof rawDeadline !== "number" || !Number.isInteger(rawDeadline) || rawDeadline < 1) {
      return { ok: false, message: "`caps.edit_deadline_turn` must be a positive integer." };
    }
  }
  return { ok: true };
}

/** Mutable deployment policy; exact durable recovery must be checked before consulting this. */
export function validateCodeLoopCaps(
  req: CodeLoopCapsRequest | undefined,
  capsConfig: CodeLoopCapsConfig,
): ValidateResult {
  const caps = clampCaps(req, capsConfig);
  const rawDeadline = req?.edit_deadline_turn;
  if (rawDeadline !== undefined) {
    if (rawDeadline > caps.turns) {
      return {
        ok: false,
        message: `\`caps.edit_deadline_turn\` (${rawDeadline}) must be <= effective turns (${caps.turns}).`,
      };
    }
  }
  return { ok: true, caps };
}

/** Public compatibility validator used by callers that need both structure and current policy. */
export function validateCodeLoopRequest(req: CodeLoopRequest, capsConfig: CodeLoopCapsConfig): ValidateResult {
  const structural = validateCodeLoopRequestStructure(req);
  if (!structural.ok) return structural;
  return validateCodeLoopCaps(req.caps, capsConfig);
}

const EDIT_DEADLINE_POLICY_VERSION = 1;

/** Stable prompt wrapper. With no deadline the original instruction is returned byte-for-byte. */
export function applyEditDeadlinePolicy(instruction: string, deadlineTurn: number | undefined): string {
  if (deadlineTurn === undefined) return instruction;
  return (
    `[code_loop edit-deadline policy v${EDIT_DEADLINE_POLICY_VERSION}]\n` +
    `Complete your first file mutation using the edit or write tool no later than agent turn ${deadlineTurn}. ` +
    "Inspect only what you need, then edit. The harness will terminate the run if the deadline is missed.\n" +
    "[/code_loop edit-deadline policy]\n\n" +
    instruction
  );
}

// ─── Seed containment (hardened: lexical + realpath + wx) ───────────────────────────────

/**
 * Materialize seed files into the sandbox with a HARDENED containment check (design §5):
 *   1. lexical: relative, no traversal, no absolute, no NUL, never into .git/
 *   2. realpath: the resolved PARENT directory must be inside the sandbox realpath (defeats a
 *      symlink-parent escape — the pure-lexical resolveContained() alone does NOT stop this)
 *   3. wx: create with O_WRONLY|O_CREAT|O_EXCL — never follow/overwrite a pre-existing entry
 */
export function seedSandbox(sandboxDir: string, files: Array<{ path: string; content: string }>): void {
  // Absolutize FIRST: resolve() below returns absolute paths, so a RELATIVE sandboxDir (the
  // live default workroot is ./data/code-loop-work) would fail every startsWith comparison and
  // refuse ALL seeds — found by the first live smoke, 2026-07-02.
  const baseAbs = resolve(sandboxDir);
  const baseReal = realpathSync(baseAbs);
  assertNoPreexistingAgentGit(baseAbs);
  for (const f of files) {
    const rel = normalizeRelativeCodeLoopPath(f.path, "seed path", false);
    // Lexical containment against the (non-realpath) base, mirroring resolveContained().
    const lexical = resolve(baseAbs, rel);
    if (lexical !== baseAbs && !lexical.startsWith(baseAbs + sep)) {
      throw new Error(`code-loop: seed path '${rel}' escapes the sandbox — refusing.`);
    }
    // Reject any component that is `.git` (protect the diff baseline + host git ops).
    if (/(^|[\\/])\.git([\\/]|$)/i.test(rel)) {
      throw new Error(`code-loop: seed path '${rel}' targets a .git directory — refusing.`);
    }
    // Create parent dirs lexically, THEN realpath-verify the parent is still inside the sandbox.
    const parentLexical = dirname(lexical);
    mkdirSync(parentLexical, { recursive: true });
    const parentReal = realpathSync(parentLexical);
    if (parentReal !== baseReal && !parentReal.startsWith(baseReal + sep)) {
      throw new Error(`code-loop: seed path '${rel}' resolves (via a symlink) outside the sandbox — refusing.`);
    }
    // wx creation: O_EXCL means we never follow a symlink at the target nor overwrite an entry.
    let fd: number;
    try {
      fd = openSync(lexical, "wx");
    } catch (err) {
      throw new Error(`code-loop: cannot create seed file '${rel}' (exists or symlinked): ${(err as Error).message}`);
    }
    try {
      writeSync(fd, f.content);
    } finally {
      closeSync(fd);
    }
  }
}

export function readSandboxEntries(directory: string): Array<{ name: string; absolutePath: string; stat: Stats }> {
  let names: Dirent[];
  try {
    names = readdirSync(directory, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot inspect sandbox path '${directory}': ${(err as Error).message}`);
  }
  const entries: Array<{ name: string; absolutePath: string; stat: Stats }> = [];
  for (const entry of names) {
    const absolutePath = join(directory, entry.name);
    let stat: Stats;
    try {
      stat = lstatSync(absolutePath);
    } catch (err) {
      throw new Error(`cannot inspect sandbox path '${absolutePath}': ${(err as Error).message}`);
    }
    entries.push({ name: entry.name, absolutePath, stat });
  }
  return entries;
}

/**
 * The nested agent repository is compatibility state, never host authority. Refuse to run a
 * host-side seed against a re-entered sandbox whose `.git` already exists: reading its config
 * during `git add` could activate an agent-controlled clean filter, and `git commit` could run a
 * post-commit hook. A fresh `mkdtemp` sandbox has no such entry; this is a fail-closed guard for
 * recovery/re-entry and for direct callers of seedSandbox.
 */
export function assertNoPreexistingAgentGit(sandboxDir: string): void {
  const walk = (directory: string): void => {
    for (const entry of readSandboxEntries(directory)) {
      if (entry.name.toLowerCase() === ".git") {
        throw new Error("code-loop: pre-existing agent Git metadata is not trusted — refusing to seed");
      }
      if (entry.stat.isSymbolicLink()) continue;
      if (entry.stat.isDirectory()) walk(entry.absolutePath);
    }
  };
  walk(sandboxDir);
}
