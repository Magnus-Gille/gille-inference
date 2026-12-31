/**
 * Release canary for a new model on the M5 (INFER-592, used first for INFER-583 LFM3-1.7B).
 *
 * Pure logic for scripts/release-canary.ts: the reviewed canary config (deploy/canary/current.json),
 * the argv of the transient llama-server and the two existing test scripts, the stop rules that
 * are checked every sample, and the summary. The runner runs the arms inside the repository-owned
 * exclusive maintenance window, so the transient server never competes with gateway traffic, and it
 * never touches llama-swap, the roster or the gateway configuration.
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";

import type { HostSample, ProtectedUnitState } from "./gate-b-calibration.js";
import { parseGufoArm, parseGufoConfig, type GufoArm, type GufoConfig } from "./gufo-canary.js";
import { parseLoomArm, parseLoomConfig, type LoomArm, type LoomConfig } from "./loom-canary.js";
import { hashDraftSettings, hashServerArgsForAxis, STRIX_COMPARISON_AXES, validateServerProvenance, type StrixComparisonAxis, type StrixServerProvenance, type StrixServerSummary } from "./strix-server-benchmark.js";
import { TOOL_CHOICE_NONE_CONTRACT } from "./tool-choice-none.js";

/** Optional concurrent benchmark run inside a canary arm via scripts/strix-server-benchmark.ts (INFER-645). */
export interface CanaryBenchmark {
  /** Reviewed fixture file under docs/experiments/, relative canonical path ending in .json. */
  fixtures: string;
  /** 1–4 unique concurrency levels, each integer 1–8. */
  concurrency: number[];
  /** Repetitions per fixture/concurrency (integer 1–5). */
  repetitions: number;
  /** Optional maxTokens (integer 16–4096). */
  maxTokens?: number;
  /** Optional timeoutMs (integer 10000–600000). */
  timeoutMs?: number;
  /** Quantization label for StrixServerProvenance (safe token, e.g. "Q4_K_M"). */
  quant: string;
  /** 40-char lowercase hex runtime commit for StrixServerProvenance. */
  runtimeCommit: string;
  /** Optional explicit cache_prompt value forwarded to llama-server (false = cold prompt timing). */
  cachePrompt?: boolean;
}

export interface CanaryArm {
  label: string;
  /** A required arm that fails or cannot run makes the canary NO-GO. */
  required: boolean;
  /** An optional arm starts only when at least this much child time is left. */
  minChildSecondsLeft: number;
  serverArgs: string[];
  suiteArgs: string[];
  /** 0 skips the tool-call gate for this arm. */
  toolcallTrials: number;
  /** Optional concurrent benchmark executed against the arm's loopback llama-server. */
  benchmark?: CanaryBenchmark;
  /** Runs this arm on loom-serve instead of llama-server (INFER-537); serverArgs must be empty. */
  loom?: LoomArm;
  /** Runs this arm on Gufo instead of llama-server (INFER-730); serverArgs must be empty. */
  gufo?: GufoArm;
}

export interface CanaryConfig {
  ticket: string;
  model: string;
  gguf: string;
  ggufSha256: string;
  /**
   * Optional separate draft model for block speculation (DFlash/DFlash2, INFER-647). Pinned by
   * sha256 like the main GGUF and passed as `-md` only to arms that select a draft-model spec type,
   * so control arms never load it. Both fields are present together or absent together.
   */
  draftGguf: string | null;
  draftGgufSha256: string | null;
  /**
   * Optional multimodal projector (`-mm`) for vision-enabled release canaries (INFER-647). Pinned by
   * sha256 like the main GGUF and passed as `-mm` on every arm so vision stays verified. Both fields
   * are present together or absent together.
   */
  mmproj: string | null;
  mmprojSha256: string | null;
  runtimeBin: string;
  /** Pinned AMD Loom tree for arms with `loom` (INFER-537), or null. */
  loom: LoomConfig | null;
  /** A second pinned tree, for arms with `loom.baseline`: the package the candidate is compared with (INFER-693). */
  loomBaseline: LoomConfig | null;
  /** Pinned Gufo release and weights for arms with `gufo` (INFER-730), or null. */
  gufo: GufoConfig | null;
  port: number;
  windowSeconds: number;
  /**
   * Usable host memory the canary needs before every server launch (GiB), also checked by
   * `op canary` before sudo. Below it a required arm stops the run and an optional arm is skipped,
   * so a large model never squeezes resident production models. Defaults to the 8 GiB floor.
   */
  minStartUsableGiB: number;
  arms: CanaryArm[];
}

export const CANARY_LIMITS = {
  /** Same floor as gate B and the envelope: at least 8 GiB usable host memory at every sample. */
  minUsableBytes: 8 * 1024 ** 3,
  /** At least 30 GB free on the evidence filesystem. */
  minDiskFreeBytes: 30 * 1000 ** 3,
  /** The window may never be longer than the 90 minutes of the INFER-583 envelope. */
  maxWindowSeconds: 5400,
  /** Shortest window that still leaves 20 min of work after drain, end margin and cleanup. */
  minWindowSeconds: 2400,
  /** Port range reserved for transient canary servers (5920 was qwen4, 5921 LFM3). */
  minPort: 5920,
  maxPort: 5929,
  /** Bounds for minStartUsableGiB: never below the running floor, never above the host. */
  minStartUsableGiB: 8,
  maxStartUsableGiB: 120,
} as const;

/** A plain token for argv: no shell is ever used, but odd bytes are still refused. */
const ARG = /^[A-Za-z0-9_.,:=+/-]{1,64}$/;
const LABEL = /^[a-z0-9][a-z0-9-]{0,15}$/;
const MODEL = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ABS_PATH = /^\/home\/magnus\/[A-Za-z0-9._/-]{1,200}$/;

/**
 * Flags a config may set (allow-list). Everything the runner sets itself (model, host, port, alias,
 * base URL, output paths, keys) is absent, and Python's argparse prefix abbreviations of reserved
 * flags (`--base` for `--base-url`) are refused because only exact allowed flags pass.
 */
const SERVER_FLAGS = new Set([
  "-c", "-ngl", "-ub", "-b", "-np", "--jinja", "-fa", "-ctk", "-ctv", "--cache-ram", "-t", "--no-mmap", "--metrics",
  "--ctx-checkpoints", "--checkpoint-min-step", "--cache-idle-slots", "--no-cache-idle-slots",
  // Thinking control for templates that think by default (LFM3: enable_thinking=true).
  "--reasoning", "--reasoning-budget",
  // Speculation: built-in MTP from the same GGUF (NemoChonk, llama.cpp #35052), or a DFlash/DFlash2
  // draft model whose path comes only from the config's pinned draftGguf (INFER-647), never argv.
  "--spec-type", "--spec-draft-n-max", "-ngld",
]);

/** Spec types that need the config's pinned draft model; the runner adds `-md` for them. */
export const DRAFT_MODEL_SPEC_TYPES: ReadonlySet<string> = new Set(["draft-dflash", "draft-dflash2"]);
const SUITE_FLAGS = new Set([
  "--only", "--long-k", "--long-tolerance", "--long-max-tokens", "--text-max-tokens", "--image-max-tokens",
  "--thinking-control", "--suite-deadline", "--speed-prompts", "--temperature", "--decode-clock",
  "--speed-tasks", "--speed-reps", "--max-tokens", "--timeout", "--request-deadline", "--unique-prompts", "--paired-prompts", "--parallel", "--cache-k", "--cache-clients", "--cache-variants",
  "--json-constraint", "--json-cases", "--json-reps", "--tool-cases", "--json-tables",
]);

function fail(message: string): never {
  throw new Error(`canary config: ${message}`);
}

/** Every token that starts with "-" must be an allowed flag; values may not start with "-" except `--cache-ram -1`. */
function stringArray(value: unknown, what: string, allowed: Set<string>, hasDraftModel = false): string[] {
  if (!Array.isArray(value) || value.length > 40) fail(`${what} must be an array of at most 40 strings`);
  const out = value.map((a, i) => {
    if (typeof a !== "string" || !ARG.test(a)) fail(`${what} has an unsafe argument`);
    const isUnlimitedCacheRam = a === "-1" && i > 0 && value[i - 1] === "--cache-ram" && allowed.has("--cache-ram");
    if (a.startsWith("-") && !allowed.has(a) && !isUnlimitedCacheRam) fail(`${what} may not set ${a}`);
    return a;
  });
  // Value-restricted flags: built-in MTP, or DFlash/DFlash2 only when the config pins a draft
  // model (never n-gram or a draft path in argv); the draft length is a small integer and the
  // draft's GPU layer count a plain integer.
  out.forEach((a, i) => {
    const next = out[i + 1] ?? "";
    if (a === "--spec-type" && next !== "draft-mtp" && !(hasDraftModel && DRAFT_MODEL_SPEC_TYPES.has(next))) {
      fail(`${what} --spec-type must be draft-mtp${hasDraftModel ? ", draft-dflash or draft-dflash2" : " (DFlash needs draftGguf)"}`);
    }
    if (a === "--spec-draft-n-max" && !/^(?:[1-9]|1[0-6])$/.test(next)) fail(`${what} --spec-draft-n-max must be 1–16`);
    if (a === "-ngld" && !/^(?:0|[1-9][0-9]{0,2})$/.test(next)) fail(`${what} -ngld must be 0–999`);
  });
  for (const once of ["--spec-type", "--spec-draft-n-max", "-ngld"]) {
    if (out.filter((a) => a === once).length > 1) fail(`${what} may set ${once} once`);
  }
  if (out.includes("-ngld") && !usesDraftModel(out)) fail(`${what} -ngld needs a draft-model --spec-type`);
  return out;
}

const BENCHMARK_FIXTURES_RE = /^docs\/experiments\/[A-Za-z0-9._-]{1,100}\.json$/;
const BENCHMARK_QUANT_RE = /^[A-Za-z0-9._-]{1,32}$/;

function parseCanaryBenchmark(value: unknown, what: string): CanaryBenchmark {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${what} must be an object`);
  const raw = value as Record<string, unknown>;
  const known = new Set(["fixtures", "concurrency", "repetitions", "maxTokens", "timeoutMs", "quant", "runtimeCommit", "cachePrompt"]);
  for (const key of Object.keys(raw)) if (!known.has(key)) fail(`${what} has unknown field ${key}`);
  const fixtures = raw["fixtures"];
  if (typeof fixtures !== "string" || !BENCHMARK_FIXTURES_RE.test(fixtures) || fixtures.includes("..") || posix.normalize(fixtures) !== fixtures) {
    fail(`${what}.fixtures must be a canonical docs/experiments/<name>.json path`);
  }
  const concurrency = raw["concurrency"];
  if (!Array.isArray(concurrency) || concurrency.length < 1 || concurrency.length > 4) {
    fail(`${what}.concurrency must hold 1–4 entries`);
  }
  const seen = new Set<number>();
  for (const n of concurrency) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 8 || seen.has(n)) {
      fail(`${what}.concurrency entries must be unique integers 1–8`);
    }
    seen.add(n);
  }
  const repetitions = raw["repetitions"];
  if (typeof repetitions !== "number" || !Number.isInteger(repetitions) || repetitions < 1 || repetitions > 5) {
    fail(`${what}.repetitions must be an integer 1–5`);
  }
  const quant = raw["quant"];
  if (typeof quant !== "string" || !BENCHMARK_QUANT_RE.test(quant)) {
    fail(`${what}.quant must be a safe token`);
  }
  const runtimeCommit = raw["runtimeCommit"];
  if (typeof runtimeCommit !== "string" || !/^[0-9a-f]{40}$/.test(runtimeCommit)) {
    fail(`${what}.runtimeCommit must be 40 lowercase hex`);
  }
  const out: CanaryBenchmark = { fixtures, concurrency: [...(concurrency as number[])], repetitions, quant, runtimeCommit };
  if (Object.hasOwn(raw, "maxTokens")) {
    const maxTokens = raw["maxTokens"];
    if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 16 || maxTokens > 4096) {
      fail(`${what}.maxTokens must be an integer 16–4096`);
    }
    out.maxTokens = maxTokens;
  }
  if (Object.hasOwn(raw, "timeoutMs")) {
    const timeoutMs = raw["timeoutMs"];
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) {
      fail(`${what}.timeoutMs must be an integer 10000–600000`);
    }
    out.timeoutMs = timeoutMs;
  }
  if (Object.hasOwn(raw, "cachePrompt")) {
    if (typeof raw["cachePrompt"] !== "boolean") fail(`${what}.cachePrompt must be a boolean`);
    out.cachePrompt = raw["cachePrompt"];
  }
  return out;
}

/** True when these server args select a spec type that needs the separate draft model. */
export function usesDraftModel(serverArgs: readonly string[]): boolean {
  const i = serverArgs.indexOf("--spec-type");
  return i >= 0 && DRAFT_MODEL_SPEC_TYPES.has(serverArgs[i + 1] ?? "");
}

/** Parse and validate the reviewed canary config. Every field is required and checked. */
export function parseCanaryConfig(text: string): CanaryConfig {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    fail("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("must be an object");
  const known = new Set(["ticket", "model", "gguf", "ggufSha256", "draftGguf", "draftGgufSha256", "mmproj", "mmprojSha256", "runtimeBin", "loom", "loomBaseline", "gufo", "port", "windowSeconds", "minStartUsableGiB", "arms"]);
  for (const key of Object.keys(raw)) if (!known.has(key)) fail(`unknown field ${key}`);
  const { ticket, model, gguf, ggufSha256, runtimeBin, port, windowSeconds, arms } = raw;
  // Default only when the field is absent: an explicit null is invalid, never a lower floor.
  const minStartUsableGiB = Object.hasOwn(raw, "minStartUsableGiB") ? raw["minStartUsableGiB"] : CANARY_LIMITS.minStartUsableGiB;
  if (typeof minStartUsableGiB !== "number" || !Number.isInteger(minStartUsableGiB) || minStartUsableGiB < CANARY_LIMITS.minStartUsableGiB || minStartUsableGiB > CANARY_LIMITS.maxStartUsableGiB) {
    fail(`minStartUsableGiB must be an integer ${CANARY_LIMITS.minStartUsableGiB}–${CANARY_LIMITS.maxStartUsableGiB}`);
  }
  const loom = Object.hasOwn(raw, "loom") ? parseLoomConfig(raw["loom"], minStartUsableGiB) : null;
  const loomBaseline = Object.hasOwn(raw, "loomBaseline") ? parseLoomConfig(raw["loomBaseline"], minStartUsableGiB) : null;
  if (loomBaseline !== null) {
    if (loom === null) fail("loomBaseline needs loom");
    if (loomBaseline.root === loom.root || loomBaseline.manifest === loom.manifest) fail("loomBaseline must be another tree than loom");
    if (loomBaseline.targetSha256 !== loom.targetSha256) fail("loomBaseline and loom must serve the same target weights");
  }
  const gufo = Object.hasOwn(raw, "gufo") ? parseGufoConfig(raw["gufo"]) : null;
  if (typeof ticket !== "string" || !/^INFER-\d{1,5}$/.test(ticket)) fail("ticket must be INFER-<n>");
  if (typeof model !== "string" || !MODEL.test(model)) fail("model must be a lowercase model id");
  for (const [name, p] of [["gguf", gguf], ["runtimeBin", runtimeBin]] as const) {
    if (typeof p !== "string" || !ABS_PATH.test(p) || p.split("/").includes("..")) fail(`${name} must be an absolute path under /home/magnus`);
    if (posix.normalize(p) !== p || p.endsWith("/")) fail(`${name} must be a canonical path`);
  }
  if (typeof ggufSha256 !== "string" || !/^[0-9a-f]{64}$/.test(ggufSha256)) fail("ggufSha256 must be 64 lowercase hex");
  const hasDraftPath = Object.hasOwn(raw, "draftGguf");
  if (hasDraftPath !== Object.hasOwn(raw, "draftGgufSha256")) fail("draftGguf and draftGgufSha256 must be set together");
  const draftGguf = hasDraftPath ? raw["draftGguf"] : null;
  const draftGgufSha256 = hasDraftPath ? raw["draftGgufSha256"] : null;
  if (hasDraftPath) {
    if (typeof draftGguf !== "string" || !ABS_PATH.test(draftGguf) || draftGguf.split("/").includes("..")) fail("draftGguf must be an absolute path under /home/magnus");
    // A canonical path only (no "//", "/./" or trailing "/"), so the string comparison with gguf
    // means what it says; the runner also refuses a symlink before every launch.
    if (posix.normalize(draftGguf) !== draftGguf || draftGguf.endsWith("/")) fail("draftGguf must be a canonical path");
    if (draftGguf === gguf) fail("draftGguf must differ from gguf");
    if (typeof draftGgufSha256 !== "string" || !/^[0-9a-f]{64}$/.test(draftGgufSha256)) fail("draftGgufSha256 must be 64 lowercase hex");
  }
  const hasMmprojPath = Object.hasOwn(raw, "mmproj");
  if (hasMmprojPath !== Object.hasOwn(raw, "mmprojSha256")) fail("mmproj and mmprojSha256 must be set together");
  const mmproj = hasMmprojPath ? raw["mmproj"] : null;
  const mmprojSha256 = hasMmprojPath ? raw["mmprojSha256"] : null;
  if (hasMmprojPath) {
    if (typeof mmproj !== "string" || !ABS_PATH.test(mmproj) || mmproj.split("/").includes("..")) fail("mmproj must be an absolute path under /home/magnus");
    if (posix.normalize(mmproj) !== mmproj || mmproj.endsWith("/")) fail("mmproj must be a canonical path");
    if (mmproj === gguf) fail("mmproj must differ from gguf");
    if (hasDraftPath && mmproj === draftGguf) fail("mmproj must differ from draftGguf");
    if (typeof mmprojSha256 !== "string" || !/^[0-9a-f]{64}$/.test(mmprojSha256)) fail("mmprojSha256 must be 64 lowercase hex");
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < CANARY_LIMITS.minPort || port > CANARY_LIMITS.maxPort) {
    fail(`port must be ${CANARY_LIMITS.minPort}–${CANARY_LIMITS.maxPort}`);
  }
  if (typeof windowSeconds !== "number" || !Number.isInteger(windowSeconds) || windowSeconds < CANARY_LIMITS.minWindowSeconds || windowSeconds > CANARY_LIMITS.maxWindowSeconds) {
    fail(`windowSeconds must be ${CANARY_LIMITS.minWindowSeconds}–${CANARY_LIMITS.maxWindowSeconds}`);
  }
  if (!Array.isArray(arms) || arms.length === 0 || arms.length > 6) fail("arms must hold 1–6 arms");
  const labels = new Set<string>();
  const parsed = arms.map((a: unknown, i): CanaryArm => {
    if (typeof a !== "object" || a === null || Array.isArray(a)) fail(`arm ${i} must be an object`);
    const arm = a as Record<string, unknown>;
    const armKnown = new Set(["label", "required", "minChildSecondsLeft", "serverArgs", "suiteArgs", "toolcallTrials", "benchmark", "loom", "gufo"]);
    for (const key of Object.keys(arm)) if (!armKnown.has(key)) fail(`arm ${i} has unknown field ${key}`);
    if (typeof arm["label"] !== "string" || !LABEL.test(arm["label"]) || labels.has(arm["label"])) fail(`arm ${i} needs a unique lowercase label`);
    labels.add(arm["label"]);
    if (typeof arm["required"] !== "boolean") fail(`arm ${i} required must be true or false`);
    const left = arm["minChildSecondsLeft"] ?? 0;
    if (typeof left !== "number" || !Number.isInteger(left) || left < 0 || left > windowSeconds) fail(`arm ${i} minChildSecondsLeft is out of range`);
    const trials = arm["toolcallTrials"];
    if (typeof trials !== "number" || !Number.isInteger(trials) || trials < 0 || trials > 5) fail(`arm ${i} toolcallTrials must be 0–5`);
    const suiteArgs = stringArray(arm["suiteArgs"], `arm ${i} suiteArgs`, SUITE_FLAGS);
    const serverArgs = stringArray(arm["serverArgs"], `arm ${i} serverArgs`, SERVER_FLAGS, hasDraftPath);
    const benchmark = Object.hasOwn(arm, "benchmark") ? parseCanaryBenchmark(arm["benchmark"], `arm ${i} benchmark`) : undefined;
    const loomArm = Object.hasOwn(arm, "loom") ? parseLoomArm(arm["loom"], `arm ${i} loom`) : undefined;
    if (loomArm !== undefined) {
      if (loom === null) fail(`arm ${i} uses loom but the config pins no loom tree`);
      if (loomArm.baseline === true && loomBaseline === null) fail(`arm ${i} uses the Loom baseline but the config pins none`);
      if (serverArgs.length > 0) fail(`arm ${i} uses loom, so serverArgs (llama-server flags) must be empty`);
      if (loomArm.promptCache && !suiteArgs.includes("--unique-prompts")) fail(`arm ${i} keeps Loom's prompt cache on, so suiteArgs need --unique-prompts`);
      if (benchmark !== undefined) fail(`arm ${i} cannot combine loom with benchmark: its provenance describes llama.cpp`);
    }
    const gufoArm = Object.hasOwn(arm, "gufo") ? parseGufoArm(arm["gufo"], `arm ${i} gufo`) : undefined;
    if (gufoArm !== undefined) {
      if (gufo === null) fail(`arm ${i} uses gufo but the config pins no Gufo release`);
      if (loomArm !== undefined || benchmark !== undefined) fail(`arm ${i} cannot combine gufo with loom or benchmark`);
      if (serverArgs.length > 0) fail(`arm ${i} uses gufo, so serverArgs (llama-server flags) must be empty`);
      if (gufoArm.speculative === "mtp" && gufo.mtp === null) fail(`arm ${i} drafts with MTP but the config pins no gufo.mtp`);
      // Gufo always keeps earlier prompts, so a repeated speed prompt would skip the prefill it measures.
      if (!suiteArgs.includes("--unique-prompts")) fail(`arm ${i} uses gufo, so suiteArgs need --unique-prompts`);
      // Without --only the suite runs its default groups, images among them.
      if (gufo.mmproj === null && (!suiteArgs.includes("--only") || (suiteArgs[suiteArgs.indexOf("--only") + 1] ?? "").split(",").includes("image"))) fail(`arm ${i} tests images but the config pins no gufo.mmproj`);
    }
    if (benchmark !== undefined) {
      const parseExplicitInt = (flag: string, min: number): void => {
        const hits = serverArgs.reduce<number[]>((acc, tok, idx) => (tok === flag ? [...acc, idx] : acc), []);
        if (hits.length !== 1) fail(`arm ${i} benchmark requires exactly one explicit ${flag}`);
        const raw = serverArgs[hits[0]! + 1];
        if (raw === undefined || !/^-?\d+$/.test(raw) || Number(raw) < min || !Number.isSafeInteger(Number(raw))) {
          fail(`arm ${i} benchmark ${flag} requires an integer >= ${min}`);
        }
      };
      parseExplicitInt("-c", 1);
      parseExplicitInt("-np", 1);
      parseExplicitInt("--cache-ram", -1);
      parseExplicitInt("--ctx-checkpoints", 0);
      parseExplicitInt("--checkpoint-min-step", 0);
      const idleOnCount = serverArgs.filter((tok) => tok === "--cache-idle-slots").length;
      const idleOffCount = serverArgs.filter((tok) => tok === "--no-cache-idle-slots").length;
      if (idleOnCount + idleOffCount !== 1) {
        fail(`arm ${i} benchmark requires exactly one of --cache-idle-slots or --no-cache-idle-slots`);
      }
    }
    return {
      label: arm["label"],
      required: arm["required"],
      minChildSecondsLeft: left,
      serverArgs,
      suiteArgs,
      toolcallTrials: trials,
      ...(benchmark === undefined ? {} : { benchmark }),
      ...(loomArm === undefined ? {} : { loom: loomArm }),
      ...(gufoArm === undefined ? {} : { gufo: gufoArm }),
    };
  });
  if (!parsed.some((a) => a.required)) fail("at least one arm must be required");
  if (hasDraftPath && !parsed.some((a) => usesDraftModel(a.serverArgs))) fail("draftGguf is set but no arm uses a draft-model --spec-type");
  if (loom !== null && !parsed.some((a) => a.loom !== undefined && a.loom.baseline !== true)) fail("loom is set but no arm uses it");
  if (loomBaseline !== null && !parsed.some((a) => a.loom?.baseline === true)) fail("loomBaseline is set but no arm uses it");
  if (gufo !== null && !parsed.some((a) => a.gufo !== undefined)) fail("gufo is set but no arm uses it");
  if (hasMmprojPath && parsed.some((a) => a.benchmark !== undefined)) {
    fail("mmproj cannot be combined with benchmark arms until provenance records mmprojArtifactSha256");
  }
  if (parsed.some((a, i) => a.required && parsed.slice(0, i).some((b) => !b.required))) {
    fail("required arms must come before optional ones");
  }
  return {
    ticket, model, gguf: gguf as string, ggufSha256,
    draftGguf: draftGguf as string | null, draftGgufSha256: draftGgufSha256 as string | null,
    mmproj: mmproj as string | null, mmprojSha256: mmprojSha256 as string | null,
    runtimeBin: runtimeBin as string, loom, loomBaseline, gufo, port, windowSeconds, minStartUsableGiB, arms: parsed,
  };
}

/**
 * Benchmark, Loom and Gufo arms compare engines or settings. Their run is evidence for a decision,
 * never a release GO, and the compared model may already be resident in llama-swap.
 */
export function isEvidenceOnly(config: Pick<CanaryConfig, "arms">): boolean {
  return config.arms.some((a) => a.benchmark !== undefined || a.loom !== undefined || a.gufo !== undefined);
}

/** Why the first server may not start, or null: usable memory below the config's start floor. */
export function startFloorViolation(config: Pick<CanaryConfig, "minStartUsableGiB">, usableBytes: number): string | null {
  const floor = config.minStartUsableGiB * 1024 ** 3;
  if (usableBytes >= floor) return null;
  return `usable memory ${(usableBytes / 1024 ** 3).toFixed(1)} GiB is below the start floor of ${config.minStartUsableGiB} GiB`;
}

/** The unit may start at most this long after the planned start (its RuntimeMaxSec assumes it). */
export const MAX_START_DELAY_MS = 60_000;

/** systemd stop grace for the canary unit (KillMode=mixed, then SIGKILL). */
export const CANARY_STOP_TIMEOUT_SECONDS = 5 * 60;
/**
 * The unit, including its stop grace, must be gone before the gateway fence ends. The runner asks
 * for a fence ending at most 180 s before the approved window end (60 s drain + 120 s end margin);
 * 60 s cover the allowed late start, another 60 s are slack for GPU teardown after SIGKILL, and
 * 10 s absorb the runner's whole-second TTL and the open request's own latency.
 */
export const CANARY_UNIT_FENCE_MARGIN_SECONDS = 180 + 60 + 60 + 10;
/** Slack the granted fence must leave after the unit's worst-case end. */
const FENCE_SLACK_MS = 60_000;

export function unitRuntimeMaxSeconds(windowSeconds: number): number {
  return windowSeconds - CANARY_STOP_TIMEOUT_SECONDS - CANARY_UNIT_FENCE_MARGIN_SECONDS;
}

/** Latest moment the unit can still exist: latest allowed start + RuntimeMaxSec + stop grace. */
export function unitLatestEndMs(windowEndMs: number, windowSeconds: number): number {
  const latestStart = windowEndMs - windowSeconds * 1000 + MAX_START_DELAY_MS;
  return latestStart + (unitRuntimeMaxSeconds(windowSeconds) + CANARY_STOP_TIMEOUT_SECONDS) * 1000;
}

/** Why no server may start under this granted fence, or null (fence covers the unit plus slack). */
export function fenceTooShortProblem(fenceExpiresAtMs: number, windowEndMs: number, windowSeconds: number): string | null {
  const needed = unitLatestEndMs(windowEndMs, windowSeconds) + FENCE_SLACK_MS;
  if (Number.isFinite(fenceExpiresAtMs) && fenceExpiresAtMs >= needed) return null;
  return `the granted fence ends ${Number.isFinite(fenceExpiresAtMs) ? new Date(fenceExpiresAtMs).toISOString() : "at an unreadable time"}, before the unit's latest end plus slack (${new Date(needed).toISOString()})`;
}

/** Why the runner may not start this late, or null. windowEnd = planned start + windowSeconds. */
export function lateStartProblem(nowMs: number, windowEndMs: number, windowSeconds: number): string | null {
  const delay = nowMs - (windowEndMs - windowSeconds * 1000);
  if (delay <= MAX_START_DELAY_MS) return null;
  return `the unit started ${Math.round(delay / 1000)} s after the planned start (at most ${MAX_START_DELAY_MS / 1000} s); its lifetime would outlast the fence`;
}

export function canaryOrigin(config: CanaryConfig): string {
  return `http://127.0.0.1:${config.port}`;
}

/**
 * argv of the transient llama-server: loopback only, the model's own alias, no API surface extras.
 * The pinned draft model is added only for an arm that selects a draft-model spec type.
 */
export function serverArgv(config: CanaryConfig, arm: CanaryArm): string[] {
  const draft = config.draftGguf !== null && usesDraftModel(arm.serverArgs) ? ["-md", config.draftGguf] : [];
  const mmproj = config.mmproj !== null ? ["-mm", config.mmproj] : [];
  return [
    config.runtimeBin,
    "-m", config.gguf,
    ...draft,
    ...mmproj,
    "--alias", config.model,
    "--host", "127.0.0.1",
    "--port", String(config.port),
    "--no-webui",
    ...arm.serverArgs,
  ];
}

export function suiteArgv(python: string, repo: string, config: CanaryConfig, arm: CanaryArm, outDir: string): string[] {
  return [
    python, "-I", `${repo}/scripts/release-canary-suite.py`,
    "--base-url", canaryOrigin(config),
    "--model", config.model,
    "--out-dir", outDir,
    ...arm.suiteArgs,
  ];
}

/**
 * INFER-608: the canary may judge tool_choice "none" as the gateway forwards it only when the
 * serving gateway advertises the strip contract on GET /admin/maintenance/window (gateway-local, no
 * backend request); otherwise the raw request blocks.
 */
export function gatewayStripsToolChoiceNone(windowStatus: unknown): boolean {
  return windowStatus !== null && typeof windowStatus === "object" && (windowStatus as Record<string, unknown>)["toolChoiceNone"] === TOOL_CHOICE_NONE_CONTRACT;
}

/**
 * Start-time mode check (INFER-608). `statusProblems` are keyCheckProblems of the window status read
 * just before the window would open. An unreadable or unusable status stops preflight and leaves the
 * mode unknown (null); only a valid status is compared with the mode the owner confirmed.
 */
export function startToolChoiceNoneCheck(statusProblems: string[], status: unknown, confirmed: string | undefined): { problems: string[]; mode: boolean | null } {
  if (statusProblems.length > 0) return { problems: statusProblems.map((p) => `gateway status at start: ${p}`), mode: null };
  const mode = gatewayStripsToolChoiceNone(status);
  const problem = toolChoiceNoneModeProblem(confirmed, mode);
  return { problems: problem === null ? [] : [problem], mode };
}

/**
 * INFER-655: the live runner must run the commit and config the dry run saw (and an owner's chat
 * approval named). Missing pins are a problem, never a pass.
 */
export function pinnedInputsProblems(approvedConfig12: string | undefined, approvedRunner: string | undefined, configSha256: string, runnerRelease: string | null, worktreeClean: boolean): string[] {
  const out: string[] = [];
  if (!worktreeClean) out.push("the runner checkout has uncommitted changes (or git status failed)");
  if (approvedConfig12 === undefined || !/^[0-9a-f]{12}$/.test(approvedConfig12)) out.push("the approved config digest (CANARY_APPROVED_CONFIG_SHA12) is missing or invalid");
  else if (!configSha256.startsWith(approvedConfig12)) out.push("the config changed since the dry run");
  if (approvedRunner === undefined || !/^[0-9a-f]{40}$/.test(approvedRunner)) out.push("the approved runner commit (CANARY_APPROVED_RUNNER) is missing or invalid");
  else if (runnerRelease !== approvedRunner) out.push("the runner checkout changed since the dry run");
  return out;
}

/**
 * INFER-655: an agent start fixes the llama-swap models the owner saw loaded ("-" = none). After the
 * drain, a resident outside that set stops the run before any canary server starts; fewer is fine
 * (a model may have unloaded by its TTL). Undefined = a typed start at the terminal (no set fixed).
 */
export function residentDriftProblem(approved: string | undefined, running: ReadonlyArray<{ model: string }>): string | null {
  if (approved === undefined) return null;
  if (!/^(-|[A-Za-z0-9_.:-]{1,80}(,[A-Za-z0-9_.:-]{1,80}){0,15})$/.test(approved)) return "the approved resident set (CANARY_APPROVED_RESIDENTS) is invalid";
  const allowed = new Set(approved === "-" ? [] : approved.split(","));
  const extra = [...new Set(running.map((r) => r.model))].filter((m) => !allowed.has(m)).sort();
  return extra.length === 0 ? null : `resident models changed since the owner's approval: ${extra.join(", ")} not in the approved set`;
}

/** Where the gateway deploy records its live commit (removed first and rewritten last by a deploy). */
export const GATEWAY_DEPLOYED_COMMIT_PATH = "/home/magnus/home-server-eval/.deployed-commit";

/**
 * INFER-655: an agent start fixes the live gateway commit the owner approved. Read right after the
 * window opens: a different or missing marker (a deploy in progress removes it first) stops the run
 * before any canary server starts. Undefined approval = a typed start (no commit fixed).
 */
export function gatewayRevisionProblem(approved: string | undefined, deployedText: string | null): string | null {
  if (approved === undefined) return null;
  if (!/^[0-9a-f]{40}$/.test(approved)) return "the approved gateway commit (CANARY_APPROVED_GATEWAY) is invalid";
  const live = (deployedText ?? "").trim();
  if (!/^[0-9a-f]{40}$/.test(live)) return "the gateway's .deployed-commit is missing or unreadable (a deploy may be in progress)";
  return live === approved ? null : `the gateway was redeployed since the owner's approval (${approved.slice(0, 12)} → ${live.slice(0, 12)})`;
}

/** The mode the owner confirmed from the dry run must equal the live one at start (INFER-608). */
export function toolChoiceNoneModeProblem(confirmed: string | undefined, live: boolean): string | null {
  if (confirmed !== "gateway" && confirmed !== "raw") return "the confirmed tool_choice none mode (CANARY_TOOL_CHOICE_NONE) is missing or invalid";
  const want = live ? "gateway" : "raw";
  return confirmed === want ? null : `the gateway's tool_choice none mode changed since the dry run (confirmed ${confirmed}, now ${want})`;
}

export function toolcallRunArgv(python: string, repo: string, config: CanaryConfig, arm: CanaryArm, outFile: string, gatewayToolChoiceNone: boolean): string[] {
  return [
    python, "-I", `${repo}/scripts/toolcall-agentic-gate.py`, "run",
    "--base-url", `${canaryOrigin(config)}/v1`,
    "--model", config.model,
    "--label", `${config.model}-${arm.label}`,
    "--out", outFile,
    "--trials", String(arm.toolcallTrials),
    ...(gatewayToolChoiceNone ? ["--gateway-tool-choice-none"] : []),
  ];
}

export function toolcallSummarizeArgv(python: string, repo: string, outFile: string): string[] {
  return [python, "-I", `${repo}/scripts/toolcall-agentic-gate.py`, "summarize", outFile];
}

// ─── Stop rules ──────────────────────────────────────────────────────────────────────────

export interface GuardBaseline {
  oomKill: number;
  protectedUnits: ProtectedUnitState[];
}

/**
 * Host anomalies (AGENTS.md envelope rule: fail closed and require new confirmation): a new OOM
 * kill, an unreadable OOM counter, or a protected unit that changed state, main PID or restarts.
 * Checked on every sample whatever else fired, and never masked by a memory or disk stop.
 */
export function hostAnomaly(baseline: GuardBaseline, sample: HostSample, protectedNow: ProtectedUnitState[]): string | null {
  if (sample.oomKill === null) return "oom_kill became unreadable";
  if (sample.oomKill !== baseline.oomKill) return `oom_kill rose from ${baseline.oomKill} to ${sample.oomKill}`;
  for (const before of baseline.protectedUnits) {
    const now = protectedNow.find((u) => u.unit === before.unit);
    if (now === undefined) return `${before.unit} is no longer visible`;
    if (now.activeState !== before.activeState || now.mainPid !== before.mainPid || now.restarts !== before.restarts) {
      return `${before.unit} changed (${before.activeState}/${before.mainPid}/${before.restarts} → ${now.activeState}/${now.mainPid}/${now.restarts})`;
    }
  }
  return null;
}

/** Floors that end the arms but still allow releasing the window: memory ≥ 8 GiB, disk ≥ 30 GB. */
export function floorViolation(sample: HostSample, diskFreeBytes: number | null): string | null {
  if (sample.usableBytes < CANARY_LIMITS.minUsableBytes) {
    return `usable memory ${(sample.usableBytes / 1024 ** 3).toFixed(1)} GiB is below 8 GiB`;
  }
  if (diskFreeBytes === null) return "free disk space is unreadable";
  if (diskFreeBytes < CANARY_LIMITS.minDiskFreeBytes) return `free disk ${(diskFreeBytes / 1000 ** 3).toFixed(1)} GB is below 30 GB`;
  return null;
}

// ─── Residency ───────────────────────────────────────────────────────────────────────────

/**
 * llama-swap residency after the arms may only have lost models (a TTL can expire during the
 * window); a model that appeared, or the canary's own model in llama-swap (unless this is a
 * same-model benchmark spike and that model was already resident before the window opened), means
 * something loaded around the fence.
 */
export function residencyProblems(
  before: Array<{ model: string }>,
  after: Array<{ model: string }>,
  canaryModel: string,
  allowPreResident = false,
): string[] {
  const had = new Set(before.map((r) => r.model));
  const out: string[] = [];
  for (const row of after) {
    if (row.model === canaryModel && (!allowPreResident || !had.has(row.model))) {
      out.push(`${row.model} is resident in llama-swap`);
    } else if (!had.has(row.model)) {
      out.push(`${row.model} became resident during the window`);
    }
  }
  return out;
}

// ─── Summary ─────────────────────────────────────────────────────────────────────────────

function flagValue(args: readonly string[], flag: string): string | null {
  const i = args.lastIndexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1]! : null;
}

function positiveFlagInt(args: readonly string[], flag: string, fallback: number): number {
  const raw = flagValue(args, flag);
  if (raw === null) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function nonNegativeFlagInt(args: readonly string[], flag: string, fallback: number): number {
  const raw = flagValue(args, flag);
  if (raw === null) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Construct and validate a StrixServerProvenance document for a canary arm with `benchmark`
 * configured, bound to the exact argv passed to llama-server.
 */
export function buildCanaryArmProvenance(input: {
  config: CanaryConfig;
  arm: CanaryArm;
  runtimeBinarySha256: string;
  runtimeBundleSha256?: string | null;
  kernel: string;
  mesaVersion?: string | null;
}): StrixServerProvenance {
  const { config, arm } = input;
  if (arm.benchmark === undefined) fail(`arm ${arm.label} has no benchmark config`);
  const argv = serverArgv(config, arm);
  const specFlags = new Set(["--spec-type", "--spec-draft-n-max", "-md", "-ngld"]);
  const invariantArgv: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (specFlags.has(argv[i]!)) { i += 1; continue; }
    invariantArgv.push(argv[i]!);
  }
  const faRaw = flagValue(arm.serverArgs, "-fa");
  const flashAttention: "on" | "off" | "auto" = faRaw === "on" || faRaw === "off" ? faRaw : "auto";
  const speculation = flagValue(arm.serverArgs, "--spec-type") ?? "none";
  const depthRaw = flagValue(arm.serverArgs, "--spec-draft-n-max");
  const draftDepth = depthRaw === null ? null : Number(depthRaw);
  const cacheRamRaw = flagValue(arm.serverArgs, "--cache-ram");
  const cacheRamMiB = cacheRamRaw === null ? 0 : Number(cacheRamRaw);
  const hasExternalDrafter = usesDraftModel(arm.serverArgs) && config.draftGgufSha256 !== null;
  const ngldRaw = flagValue(arm.serverArgs, "-ngld");
  const draftSettings = ngldRaw === null ? [] : ([["-ngld", ngldRaw]] as const);
  const cacheIdleSlots: "on" | "off" = arm.serverArgs.includes("--cache-idle-slots") ? "on" : "off";
  const raw: StrixServerProvenance = {
    schemaVersion: 1,
    modelArtifactSha256: config.ggufSha256,
    runtimeCommit: arm.benchmark.runtimeCommit,
    runtimeBinarySha256: input.runtimeBinarySha256,
    ...(typeof input.runtimeBundleSha256 === "string" && /^[0-9a-f]{64}$/.test(input.runtimeBundleSha256)
      ? { runtimeBundleSha256: input.runtimeBundleSha256 }
      : {}),
    serverArgsSha256: createHash("sha256").update(JSON.stringify(argv)).digest("hex"),
    serverArgsInvariantSha256: createHash("sha256").update(JSON.stringify(invariantArgv)).digest("hex"),
    serverArgsAxisInvariants: Object.fromEntries(
      STRIX_COMPARISON_AXES.map((axis) => [axis, hashServerArgsForAxis(argv, axis)]),
    ) as Record<StrixComparisonAxis, string>,
    backend: "vulkan",
    quant: arm.benchmark.quant,
    kernel: input.kernel,
    mesaVersion: input.mesaVersion ?? null,
    rocmVersion: null,
    contextSize: positiveFlagInt(arm.serverArgs, "-c", 4096),
    kvTypeK: flagValue(arm.serverArgs, "-ctk") ?? "f16",
    kvTypeV: flagValue(arm.serverArgs, "-ctv") ?? "f16",
    flashAttention,
    batch: positiveFlagInt(arm.serverArgs, "-b", 2048),
    ubatch: positiveFlagInt(arm.serverArgs, "-ub", 512),
    parallelism: positiveFlagInt(arm.serverArgs, "-np", 1),
    speculation,
    draftDepth: draftDepth !== null && Number.isInteger(draftDepth) && draftDepth > 0 ? draftDepth : null,
    ...(hasExternalDrafter ? {
      draftArtifactSha256: config.draftGgufSha256!,
      draftSettingsSha256: hashDraftSettings(draftSettings),
    } : {}),
    speculationThresholdsSha256: hashDraftSettings([]),
    cacheRamMiB: Number.isInteger(cacheRamMiB) && cacheRamMiB >= -1 ? cacheRamMiB : 0,
    contextCheckpoints: nonNegativeFlagInt(arm.serverArgs, "--ctx-checkpoints", 0),
    checkpointMinStep: nonNegativeFlagInt(arm.serverArgs, "--checkpoint-min-step", 0),
    cacheIdleSlots,
  };
  return validateServerProvenance(raw);
}

/**
 * Parse a content-free summary and aggregate oracle outcome from scripts/strix-server-benchmark.ts
 * JSON output (never prompts, responses, or output hashes). Percentiles are computed only from
 * underlying request samples in `batches`, never by averaging per-fixture percentiles.
 */
export function readBenchmarkReport(text: string | null): { summary: string; allOraclesPassed: boolean } | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { summaries?: unknown; batches?: unknown };
    if (!Array.isArray(parsed.summaries) || parsed.summaries.length === 0) return null;
    const byN = new Map<number, { req: number; ok: number; pass: number; tokens: number; wallMs: number; ttfts: number[] }>();
    let totalReq = 0;
    let totalPass = 0;
    for (const row of parsed.summaries as Partial<StrixServerSummary>[]) {
      if (typeof row !== "object" || row === null || typeof row.concurrency !== "number" || !Number.isInteger(row.concurrency)) return null;
      const bucket = byN.get(row.concurrency) ?? { req: 0, ok: 0, pass: 0, tokens: 0, wallMs: 0, ttfts: [] };
      const req = typeof row.requests === "number" && Number.isFinite(row.requests) ? row.requests : 0;
      const ok = typeof row.successfulRequests === "number" && Number.isFinite(row.successfulRequests) ? row.successfulRequests : 0;
      const pass = typeof row.oraclePasses === "number" && Number.isFinite(row.oraclePasses) ? row.oraclePasses : 0;
      bucket.req += req;
      bucket.ok += ok;
      bucket.pass += pass;
      totalReq += req;
      totalPass += pass;
      byN.set(row.concurrency, bucket);
    }
    if (Array.isArray(parsed.batches)) {
      for (const batch of parsed.batches as Array<{ concurrency?: unknown; wallMs?: unknown; requests?: unknown }>) {
        if (typeof batch !== "object" || batch === null || typeof batch.concurrency !== "number" || !Array.isArray(batch.requests)) continue;
        const bucket = byN.get(batch.concurrency);
        if (bucket === undefined) continue;
        if (typeof batch.wallMs === "number" && Number.isFinite(batch.wallMs) && batch.wallMs > 0) bucket.wallMs += batch.wallMs;
        for (const r of batch.requests as Array<{ ok?: unknown; ttftMs?: unknown; completionTokens?: unknown }>) {
          if (typeof r !== "object" || r === null || r.ok !== true) continue;
          if (typeof r.ttftMs === "number" && Number.isFinite(r.ttftMs)) bucket.ttfts.push(r.ttftMs);
          if (typeof r.completionTokens === "number" && Number.isFinite(r.completionTokens)) bucket.tokens += r.completionTokens;
        }
      }
    }
    const pct = (xs: number[], f: number): number | null => {
      if (xs.length === 0) return null;
      const sorted = [...xs].sort((a, b) => a - b);
      return sorted[Math.max(0, Math.ceil(f * sorted.length) - 1)]!;
    };
    const summary = [...byN.entries()].sort(([a], [b]) => a - b).map(([n, b]) => {
      const tok = b.wallMs > 0 && b.tokens > 0 ? b.tokens / (b.wallMs / 1000) : null;
      const p50 = pct(b.ttfts, 0.5);
      const p95 = pct(b.ttfts, 0.95);
      const ttft = p50 === null || p95 === null ? "" : ` ttft=${Math.round(p50)}/${Math.round(p95)}ms`;
      return `N=${n}: ${b.pass}/${b.req} ok${b.ok === b.req ? "" : ` (${b.ok} http)`}${tok === null ? "" : ` ${tok.toFixed(1)} tok/s`}${ttft}`;
    }).join("; ");
    return { summary, allOraclesPassed: totalReq > 0 && totalPass === totalReq };
  } catch {
    return null;
  }
}

export function readBenchmarkSummary(text: string | null): string | null {
  return readBenchmarkReport(text)?.summary ?? null;
}

export interface ArmResult {
  label: string;
  required: boolean;
  /** Why the arm did not run (time, an earlier stop), or null when it ran. */
  skipped: string | null;
  serverReady: boolean;
  /** Seconds from spawn to /health 200. */
  loadSeconds: number | null;
  suiteExit: number | null;
  suiteRequired?: boolean;
  suitePassed: number | null;
  suiteTotal: number | null;
  failedChecks: string[];
  toolcallVerdict: string | null;
  toolcallRequired?: boolean;
  benchmarkExit?: number | null;
  benchmarkRequired?: boolean;
  benchmarkSummary?: string | null;
  benchmarkOraclesPassed?: boolean | null;
  peakGttBytes: number | null;
  peakServerRssBytes?: number | null;
  swapInPagesDelta?: number | null;
  swapOutPagesDelta?: number | null;
  minUsableBytes: number | null;
  serverStopped: boolean;
  error: string | null;
  /** Sanitized single-line Loom diagnostic when mid-run residency loss or loom_route_error occurred (INFER-745). */
  loomDiagnostic?: string | null;
}

/** Parse peak resident memory from `/proc/<pid>/status` (prefers VmHWM, falls back to VmRSS). */
export function parseProcStatusRssBytes(statusText: string): number | null {
  const hwm = /^VmHWM:\s+(\d+)\s+kB$/m.exec(statusText);
  if (hwm !== null) return Number(hwm[1]) * 1024;
  const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(statusText);
  if (rss !== null) return Number(rss[1]) * 1024;
  return null;
}

/** Parse cumulative swap-in/out page counters from `/proc/vmstat`. */
export function parseVmstatSwapPages(vmstatText: string): { pswpin: number; pswpout: number } | null {
  const pin = /^pswpin\s+(\d+)$/m.exec(vmstatText);
  const pout = /^pswpout\s+(\d+)$/m.exec(vmstatText);
  if (pin === null || pout === null) return null;
  return { pswpin: Number(pin[1]), pswpout: Number(pout[1]) };
}

export function armPassed(r: ArmResult): boolean {
  if (r.skipped !== null || r.error !== null || !r.serverReady || !r.serverStopped) return false;
  if (r.toolcallRequired === true && r.toolcallVerdict !== "QUALIFIED") return false;
  if (r.toolcallVerdict !== null && r.toolcallVerdict !== "QUALIFIED") return false;
  if (r.suiteRequired === true && r.suiteExit !== 0) return false;
  if (r.benchmarkRequired === true && (r.benchmarkExit !== 0 || r.benchmarkOraclesPassed !== true)) return false;
  const hasSuite = r.suiteExit !== null;
  const hasBenchmark = r.benchmarkExit !== undefined && r.benchmarkExit !== null;
  if (!hasSuite && !hasBenchmark) return false;
  if (hasSuite && r.suiteExit !== 0) return false;
  if (hasBenchmark && r.benchmarkExit !== 0) return false;
  if (hasBenchmark && r.benchmarkOraclesPassed !== true) return false;
  return true;
}

export type Verdict = "GO" | "NO-GO" | "EVIDENCE_ONLY";

export function canaryVerdict(arms: ArmResult[], stopReason: string | null, hasBenchmark = false): Verdict {
  if (stopReason !== null) return "NO-GO";
  const required = arms.filter((a) => a.required);
  if (!(required.length > 0 && required.every(armPassed))) return "NO-GO";
  // Benchmark configs collect throughput/headroom evidence without evaluating spike GO/HOLD thresholds.
  if (hasBenchmark || arms.some((a) => a.benchmarkExit !== undefined && a.benchmarkExit !== null)) return "EVIDENCE_ONLY";
  return "GO";
}

/** Suite results.json → counts and failed check names (names only, never answers). */
export function readSuiteResults(text: string | null): { passed: number; total: number; failed: string[] } | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { results?: unknown };
    if (!Array.isArray(parsed.results)) return null;
    const rows = parsed.results.filter((r): r is { name?: unknown; passed?: unknown } => typeof r === "object" && r !== null);
    const failed = rows.filter((r) => r.passed !== true).map((r) => (typeof r.name === "string" && /^[A-Za-z0-9._-]{1,40}$/.test(r.name) ? r.name : "<check>"));
    return { passed: rows.length - failed.length, total: rows.length, failed };
  } catch {
    return null;
  }
}

/**
 * The toolcall gate's verdict from `summarize`. QUALIFIED counts only with exit code 0: the gate
 * exits 2 when its evidence file has corrupt or invalid lines even if the table says QUALIFIED.
 */
export function toolcallVerdict(stdout: string, exitCode: number): string {
  const m = /\b(NOT_QUALIFIED|QUALIFIED|INCOMPLETE)\b/.exec(stdout);
  const word = m === null ? null : m[1]!;
  if (word === "QUALIFIED") return exitCode === 0 ? "QUALIFIED" : "INCOMPLETE";
  return word ?? "INCOMPLETE";
}

function gib(bytes: number | null): string {
  return bytes === null ? "-" : `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

export function renderCanarySummary(input: {
  config: CanaryConfig;
  verdict: Verdict;
  arms: ArmResult[];
  stopReason: string | null;
  windowClosed: boolean;
  closeError: string | null;
  residency: string[];
  gatewayToolChoiceNone?: boolean;
}): string {
  const showBench = input.arms.some((a) => (a.benchmarkExit !== undefined && a.benchmarkExit !== null) || (a.benchmarkSummary !== undefined && a.benchmarkSummary !== null));
  const lines = [
    `## Release canary ${input.config.model} (${input.config.ticket})`,
    "",
    `Verdict: **${input.verdict}**${input.verdict === "EVIDENCE_ONLY" ? showBench ? " (evidence collected; evaluate spike thresholds from benchmark.json)" : " (evidence collected; compare the arms' suite/results.json)" : ""}${input.stopReason === null ? "" : ` (stopped: ${input.stopReason})`}`,
    "",
    showBench
      ? "| Arm | Ran | Load s | Suite | Benchmark | Tool calls | Peak GTT | Peak RSS | Swap in/out | Min usable | Server stopped |"
      : "| Arm | Ran | Load s | Suite | Tool calls | Peak GTT | Min usable | Server stopped |",
    showBench
      ? "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
      : "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...input.arms.map((a) => {
      const bench = a.benchmarkSummary ?? (a.benchmarkExit === undefined || a.benchmarkExit === null ? "-" : `exit ${a.benchmarkExit}`);
      const suite = a.suiteTotal === null ? (a.suiteExit === null ? "-" : `exit ${a.suiteExit}`) : `${a.suitePassed}/${a.suiteTotal}`;
      const swap = (a.swapInPagesDelta === undefined || a.swapInPagesDelta === null) && (a.swapOutPagesDelta === undefined || a.swapOutPagesDelta === null)
        ? "-"
        : `${a.swapInPagesDelta ?? "?"}/${a.swapOutPagesDelta ?? "?"}`;
      return showBench
        ? `| ${a.label}${a.required ? "" : " (optional)"} | ${a.skipped === null ? (a.error === null ? "yes" : `error: ${a.error}`) : `no: ${a.skipped}`} | ${a.loadSeconds === null ? "-" : a.loadSeconds.toFixed(0)} | ${suite} | ${bench} | ${a.toolcallVerdict ?? "-"} | ${gib(a.peakGttBytes)} | ${gib(a.peakServerRssBytes ?? null)} | ${swap} | ${gib(a.minUsableBytes)} | ${a.serverStopped ? "yes" : "NO"} |`
        : `| ${a.label}${a.required ? "" : " (optional)"} | ${a.skipped === null ? (a.error === null ? "yes" : `error: ${a.error}`) : `no: ${a.skipped}`} | ${a.loadSeconds === null ? "-" : a.loadSeconds.toFixed(0)} | ${suite} | ${a.toolcallVerdict ?? "-"} | ${gib(a.peakGttBytes)} | ${gib(a.minUsableBytes)} | ${a.serverStopped ? "yes" : "NO"} |`;
    }),
    "",
  ];
  const failed = input.arms.flatMap((a) => a.failedChecks.map((c) => `${a.label}:${c}`));
  if (failed.length > 0) lines.push(`Failed checks: ${failed.join(", ")}`, "");
  const loomDiagnostics = input.arms.flatMap((a) => (a.loomDiagnostic ? [`${a.label}: ${a.loomDiagnostic}`] : []));
  if (loomDiagnostics.length > 0) lines.push(`Loom diagnostics: ${loomDiagnostics.join("; ")}`, "");
  lines.push(`Window released and verified closed: ${input.windowClosed && input.closeError === null ? "yes" : `NO${input.closeError === null ? "" : ` (${input.closeError})`}`}`);
  lines.push(`llama-swap residency: ${input.residency.length === 0 ? "unchanged (nothing new loaded)" : input.residency.join("; ")}`);
  lines.push(`Tool-call gate, tool_choice none: ${input.gatewayToolChoiceNone ? "as the serving gateway forwards it (strip verified on the gateway, INFER-608); valid only behind a gateway that strips, and not for tool_reference histories" : "raw request (blocking)"}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}
