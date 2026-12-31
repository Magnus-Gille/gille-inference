/**
 * manual-promotion.ts — transactional roster promotion for hand-picked models (#217).
 *
 * The retired auto-promoter (`scripts/promote-model.ts`, removed in #221) was the only path
 * with backup → apply → restart → health-check → auto-restore-on-failure safety. Hand-picked
 * models (e.g. ornith-1.5-35b) were applied by hand with no automatic rollback. This module
 * gives the manual lane the same safety property for a named model plus an explicit,
 * reviewed serving-contract spec — never a registry lookup, never more than one entry.
 *
 * Safety properties (all preserved from the retired core):
 * - additive only: an existing key is never modified, only a new key appended;
 * - served-count ceiling and one promotion per run;
 * - timestamped backup before any write; byte-identical restore + restart on ANY failure;
 * - applied bytes verified against the rendered candidate before restarting;
 * - production ownership/permissions via install(1), never a bare write;
 * - dry-run renders without touching disk, services, or the network.
 *
 * This module performs no I/O except through its explicit dependencies, so every failure
 * path above is unit-testable against temp dirs and stubbed commands.
 */

import { randomBytes } from "node:crypto";

const SPEC_FIELDS = new Set([
  "key",
  "api",
  "runtime_kind",
  "server_script",
  "checkpoint",
  "llama_server",
  "gguf",
  "runtime_bin",
  "ctx",
  "batch",
  "ngl",
  "ubatch",
  "np",
  "jinja",
  "fa",
  "cache_ram_mib",
  "ctk",
  "ctv",
  "mmproj",
  "image_min_tokens",
  "lora",
  "spec_type",
  "spec_draft_n_max",
  "ngld",
  "reasoning_format",
  "reasoning",
  "sessions",
  "speculative",
  "draft_model",
  "draft_depth",
  "memory_gib",
  "prefill_capacity",
  "prefix_cache_capacity",
  "image",
  "python",
  "ttl",
]);

const REQUIRED_SPEC_FIELDS = [
  "key",
  "gguf",
  "runtime_bin",
  "ctx",
  "ngl",
  "ubatch",
  "cache_ram_mib",
  "ctk",
  "ctv",
  "ttl",
] as const;

const KV_QUANT_RE = /^(f16|q[458]_[01])$/;
const ABSOLUTE_PATH_RE = /^\//;

export interface LlamaServingSpec {
  key: string;
  api: "chat" | "systemone";
  gguf: string;
  runtimeBin: string;
  ctx: number;
  batch: number | null;
  ngl: number;
  ubatch: number;
  np: number | null;
  jinja: boolean;
  fa: "on" | "off";
  cacheRamMib: number;
  ctk: string;
  ctv: string;
  mmproj: string | null;
  imageMinTokens: number | null;
  /**
   * Optional LoRA adapter GGUF applied at scale 1.0 on top of `gguf` (INFER harness adapters).
   * A LoRA changes the served weights, so it is a first-class artifact: it must exist on disk
   * before promotion and the served-provenance collector hashes it alongside the model.
   */
  lora: string | null;
  specType: string | null;
  specDraftNMax: number | null;
  draftModel: string | null;
  ngld: number | null;
  reasoningFormat: string | null;
  reasoning: string | null;
  ttl: number;
}

export interface NativeServingSpec {
  runtimeKind: "native";
  key: "bespoke-nimble-9b" | "pplx-decider-v1-27b";
  api: "systemone";
  runtimeBin: string;
  serverScript: string;
  checkpoint: string;
  /** INFER-731: the adapter runs these weights in a llama-server child instead of in PyTorch. */
  llama: { serverBin: string; gguf: string } | null;
  ttl: number;
}

/**
 * Gufo (INFER-545): a Strix Halo-specific engine launched natively by a reviewed sibling
 * launcher (`deploy/gufo-server.sh`) from a digest-pinned, read-only Nix closure. The launcher
 * owns the engine environment and binds loopback; the spec owns only serving parameters.
 */
export interface GufoServingSpec {
  runtimeKind: "gufo";
  key: string;
  api: "chat";
  runtimeBin: string;
  gguf: string;
  mmproj: string | null;
  ctx: number;
  sessions: number;
  /** `mtp` needs Gufo 0.45 (INFER-730); `dspark` exists only before 0.40. */
  speculative: "off" | "dspark" | "mtp";
  draftModel: string | null;
  /** Prompt-cache RAM budget; 0 disables it. */
  cacheRamMib: number;
  ttl: number;
}

/**
 * AMD Loom (INFER-537): `loom-serve` behind the reviewed launcher `deploy/loom-server.py`, from a
 * root-owned release directory that also holds the model package. The package's reviewed manifest
 * pins the weights, projector and draft heads, so the spec names only serving parameters.
 */
export interface LoomServingSpec {
  runtimeKind: "loom";
  key: string;
  api: "chat";
  /** <release>/loom-server.py */
  runtimeBin: string;
  /** Target weights (first shard) inside the release's package. */
  gguf: string;
  /** Context per session; Loom does not divide it between sessions. */
  ctx: number;
  /** Requests decoded together. */
  sessions: number;
  /** Proposals per step from the package's draft head; 0 turns speculation off. */
  draftDepth: number;
  /** Shared budget for weights, KV state and workspace. */
  memoryGib: number;
  /** Prompt tokens read per step, and so how often a prefix can be saved (INFER-745); null keeps the package's own. */
  prefillCapacity: number | null;
  /** Saved prompt prefixes; null keeps the server's own choice of at most 2. */
  prefixCacheCapacity: number | null;
  /** The package preset takes image input, and the promotion must prove it. */
  image: boolean;
  ttl: number;
}

/**
 * Nimble on AMD Loom (INFER-731): the same kind of release directory, but the launcher is
 * `deploy/loom-nimble-server.py`, which starts our System One adapter from the release. The adapter
 * needs `transformers` for the tokenizer, so the spec names a root-owned Python that has it.
 */
export interface LoomDecisionSpec {
  runtimeKind: "loom";
  key: "bespoke-nimble-9b";
  api: "systemone";
  runtimeBin: string;
  gguf: string;
  python: string;
  memoryGib: number;
  ttl: number;
}

export type ManualServingSpec = LlamaServingSpec | NativeServingSpec | GufoServingSpec | LoomServingSpec | LoomDecisionSpec;

export function manualWarmupRequest(spec: ManualServingSpec, modelId: string): {
  path: string;
  body: Record<string, unknown>;
} {
  return spec.api === "systemone"
    ? { path: "/v1/systemone", body: {
      model: modelId,
      state: "Hello",
      questions: { greeting: { type: "noul", instructions: "Is this a greeting?" } },
    } }
    : { path: "/v1/chat/completions", body: {
      model: modelId,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
    } };
}

/** 64×64 solid red PNG. */
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PQQkAAAgAsetfWiP4FgYrsKZeS0BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEDgsqnc8OJg6Ln3AAAAAElFTkSuQmCC";

export interface CapabilityProbe {
  name: "tool call" | "image";
  body: Record<string, unknown>;
  ok: (message: Record<string, unknown>) => boolean;
}

/**
 * INFER-545, INFER-537: a Gufo or Loom entry must prove the capabilities it is served for inside the promotion
 * transaction, so an engine that starts but cannot call tools or see images is rolled back.
 */
export function engineCapabilityProbes(spec: ManualServingSpec): CapabilityProbe[] {
  if (!("runtimeKind" in spec) || spec.api === "systemone") return [];
  const common = { model: spec.key, max_tokens: 2048, temperature: 0, reasoning_effort: "low" };
  const probes: CapabilityProbe[] = [{
    name: "tool call",
    body: {
      ...common,
      messages: [{ role: "user", content: "What is the weather in Uppsala? Use the tool." }],
      tools: [{ type: "function", function: {
        name: "get_weather",
        description: "Current weather for a city",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      } }],
      tool_choice: "required",
    },
    ok: (message) => {
      const call = (Array.isArray(message["tool_calls"]) ? message["tool_calls"][0] : null) as { function?: { name?: unknown; arguments?: unknown } } | null | undefined;
      if (call?.function?.name !== "get_weather" || typeof call.function.arguments !== "string") return false;
      try {
        const args = JSON.parse(call.function.arguments) as { city?: unknown } | null;
        return typeof args?.city === "string" && /uppsala/i.test(args.city);
      } catch {
        return false;
      }
    },
  }];
  if (spec.runtimeKind === "loom" ? spec.image : spec.mmproj !== null) {
    probes.push({
      name: "image",
      body: {
        ...common,
        messages: [{ role: "user", content: [
          { type: "text", text: "Which colour fills this image? Answer with one English word." },
          { type: "image_url", image_url: { url: `data:image/png;base64,${RED_PNG}` } },
        ] }],
      },
      ok: (message) => typeof message["content"] === "string" && /\bred\b/i.test(message["content"]),
    });
  }
  return probes;
}

export interface PromotionDefaults {
  configPath: string;
  llamaswapUrl: string;
  maxServed: number;
  restartCommand: string;
}

/**
 * Corrected box-layout defaults (#217). The retired script defaulted to paths that do not
 * exist here (/etc/llama-swap/config.yaml, /srv/models, /opt/llama.cpp/…); every default
 * below is the actual live layout and remains env-overridable at the CLI boundary.
 */
export const PROMOTION_DEFAULTS: PromotionDefaults = {
  configPath: "/etc/gille-inference/llama-swap/config.yaml",
  llamaswapUrl: "http://127.0.0.1:8091",
  maxServed: 12,
  restartCommand: "sudo systemctl restart llama-swap",
};

function fail(message: string): never {
  throw new Error(`[manual-promotion] ${message}`);
}

/**
 * Thrown only after a failed promotion restored the backup AND restarted the service: the live
 * config and the running service are back on the pre-promotion state. Any other error after the
 * backup was written leaves that state unknown (see recoverInterruptedPromotion).
 */
export class PromotionRolledBackError extends Error {
  constructor(message: string) {
    super(`[manual-promotion] ${message}`);
    this.name = "PromotionRolledBackError";
  }
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    fail(`spec field '${field}' must be a positive integer`);
  }
  return value;
}

function boundedInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail(`spec field '${field}' must be an integer in ${min}..${max}`);
  }
  return value;
}

function parseIntStrict(value: string, field: string): number {
  if (!/^[0-9]+$/.test(value)) fail(`spec field '${field}' must be an integer, got '${value}'`);
  return Number(value);
}

function absolutePath(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || !ABSOLUTE_PATH_RE.test(value)) {
    fail(`spec field '${field}' must be an absolute path`);
  }
  if (value.includes("\0") || value.includes("\n") || /(^|\/)(\.\.)(\/|$)/.test(value)) {
    fail(`spec field '${field}' must not contain NUL, newlines, or '..' segments`);
  }
  return value;
}

/** Paths embedded in llama-swap's command must be single, inert shell tokens. */
function commandPath(value: unknown, field: string): string {
  const path = absolutePath(value, field);
  if (!/^\/[A-Za-z0-9._/-]+$/.test(path)) fail(`spec field '${field}' has unsupported command characters`);
  return path;
}

function flagToken(value: unknown, field: string, allowed: RegExp): string {
  if (typeof value !== "string" || value.length === 0 || !allowed.test(value)) {
    fail(`spec field '${field}' has an unsupported value`);
  }
  return value;
}

/**
 * Parse a reviewed serving-contract spec. The format is a strict flat `key: value` subset —
 * one entry per line, `#` comments and blank lines allowed, scalar strings (bare or
 * single/double-quoted), integers, and booleans only. Unknown fields, duplicates, and
 * missing required fields are rejected: a spec that cannot be read exactly cannot promote.
 */
export function parseManualSpec(text: string): ManualServingSpec {
  const raw = new Map<string, string>();
  for (const line of text.split("\n")) {
    const stripped = line.trim();
    if (stripped === "" || stripped.startsWith("#")) continue;
    const colon = stripped.indexOf(":");
    if (colon < 0) fail(`unparseable spec line: '${stripped.slice(0, 60)}'`);
    const field = stripped.slice(0, colon).trim();
    let value = stripped.slice(colon + 1).trim();
    if (!SPEC_FIELDS.has(field)) fail(`unknown spec field '${field}'`);
    if (raw.has(field)) fail(`duplicate spec field '${field}'`);
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    raw.set(field, value);
  }
  if (raw.get("runtime_kind") === "gufo") return parseGufoSpec(raw);
  if (raw.get("runtime_kind") === "loom") return parseLoomSpec(raw);
  const native = raw.get("runtime_kind") === "native";
  if (raw.has("runtime_kind") && !native) fail("spec field 'runtime_kind' must be 'native', 'gufo' or 'loom'");
  if (native) {
    const nativeFields = new Set(["key", "api", "runtime_kind", "runtime_bin", "server_script", "checkpoint", "ttl"]);
    const llamaFields = ["llama_server", "gguf"];
    for (const field of raw.keys()) {
      if (!nativeFields.has(field) && !llamaFields.includes(field)) fail(`field '${field}' is not supported by a native runtime`);
    }
    for (const field of nativeFields) {
      if (!raw.has(field)) fail(`missing required spec field '${field}'`);
    }
    const key = raw.get("key");
    if (key !== "bespoke-nimble-9b" && key !== "pplx-decider-v1-27b") {
      fail("native runtime key must be a reviewed decision model");
    }
    if (raw.get("api") !== "systemone") fail("native runtime requires the System One API");
    const llama = llamaFields.some((field) => raw.has(field));
    if (llama && !llamaFields.every((field) => raw.has(field))) fail("spec fields 'llama_server' and 'gguf' must be set together");
    if (llama && key !== "bespoke-nimble-9b") fail("only bespoke-nimble-9b has a reviewed llama.cpp adapter");
    // Each adapter script takes only its own arguments, so a mix-up must fail here and not at start.
    if (llama !== (raw.get("server_script") ?? "").endsWith("/systemone-nimble-llama.py")) {
      fail("'llama_server' and 'gguf' belong to systemone-nimble-llama.py, and that script needs both");
    }
    return {
      runtimeKind: "native", key, api: "systemone",
      runtimeBin: commandPath(raw.get("runtime_bin"), "runtime_bin"),
      serverScript: commandPath(raw.get("server_script"), "server_script"),
      checkpoint: commandPath(raw.get("checkpoint"), "checkpoint"),
      llama: llama ? {
        serverBin: commandPath(raw.get("llama_server"), "llama_server"),
        gguf: commandPath(raw.get("gguf"), "gguf"),
      } : null,
      ttl: boundedInt(parseIntStrict(raw.get("ttl") ?? "", "ttl"), "ttl", 60, 86400),
    };
  }
  for (const field of OTHER_ENGINE_FIELDS) {
    if (raw.has(field)) fail(`field '${field}' is not supported by the llama.cpp runtime`);
  }
  for (const field of REQUIRED_SPEC_FIELDS) {
    if (!raw.has(field)) fail(`missing required spec field '${field}'`);
  }
  const get = (field: string): string => raw.get(field) as string;
  const opt = (field: string): string | null => (raw.has(field) ? (raw.get(field) as string) : null);
  const optInt = (field: string): number | null => {
    const value = opt(field);
    return value === null ? null : positiveInt(parseIntStrict(value, field), field);
  };
  const bool = (field: string, fallback: boolean): boolean => {
    const value = opt(field);
    if (value === null) return fallback;
    if (value !== "true" && value !== "false") fail(`spec field '${field}' must be true or false`);
    return value === "true";
  };

  const fa = get("fa");
  if (fa !== "on" && fa !== "off") fail("spec field 'fa' must be 'on' or 'off'");
  const specType = opt("spec_type");
  const specDraftNMax = optInt("spec_draft_n_max");
  if ((specType === null) !== (specDraftNMax === null)) {
    fail("spec fields 'spec_type' and 'spec_draft_n_max' must be set together");
  }
  if (specType !== null) flagToken(specType, "spec_type", /^[a-z][a-z0-9-]*$/);
  const draftModel = opt("draft_model") === null ? null : commandPath(opt("draft_model"), "draft_model");
  const ngld = raw.has("ngld") ? boundedInt(parseIntStrict(get("ngld"), "ngld"), "ngld", 0, 999) : null;
  if (draftModel !== null && specType === null) {
    fail("spec field 'draft_model' requires 'spec_type' and 'spec_draft_n_max'");
  }
  if (ngld !== null && draftModel === null) {
    fail("spec field 'ngld' requires 'draft_model'");
  }
  const reasoningFormat = opt("reasoning_format");
  const reasoning = opt("reasoning");
  if ((reasoningFormat === null) !== (reasoning === null)) {
    fail("spec fields 'reasoning_format' and 'reasoning' must be set together");
  }
  const api = opt("api") ?? "chat";
  if (api !== "chat" && api !== "systemone") fail("spec field 'api' must be 'chat' or 'systemone'");

  return {
    key: flagToken(get("key"), "key", /^[a-z0-9][a-z0-9.-]{0,63}$/),
    api,
    gguf: absolutePath(get("gguf"), "gguf"),
    runtimeBin: absolutePath(get("runtime_bin"), "runtime_bin"),
    ctx: boundedInt(parseIntStrict(get("ctx"), "ctx"), "ctx", 1024, 1048576),
    batch: raw.has("batch") ? boundedInt(parseIntStrict(get("batch"), "batch"), "batch", 1, 1048576) : null,
    ngl: boundedInt(parseIntStrict(get("ngl"), "ngl"), "ngl", 0, 999),
    ubatch: boundedInt(parseIntStrict(get("ubatch"), "ubatch"), "ubatch", 1, 8192),
    np: optInt("np"),
    jinja: bool("jinja", true),
    fa,
    cacheRamMib: boundedInt(parseIntStrict(get("cache_ram_mib"), "cache_ram_mib"), "cache_ram_mib", 64, 65536),
    ctk: flagToken(get("ctk"), "ctk", KV_QUANT_RE),
    ctv: flagToken(get("ctv"), "ctv", KV_QUANT_RE),
    mmproj: opt("mmproj") === null ? null : absolutePath(opt("mmproj"), "mmproj"),
    imageMinTokens: optInt("image_min_tokens"),
    lora: opt("lora") === null ? null : commandPath(opt("lora"), "lora"),
    specType,
    specDraftNMax,
    draftModel,
    ngld,
    reasoningFormat:
      reasoningFormat === null ? null : flagToken(reasoningFormat, "reasoning_format", /^[a-z]+$/),
    reasoning: reasoning === null ? null : flagToken(reasoning, "reasoning", /^[a-z]+$/),
    ttl: boundedInt(parseIntStrict(get("ttl"), "ttl"), "ttl", 60, 86400),
  };
}

const OTHER_ENGINE_FIELDS = [
  "sessions", "speculative", "server_script", "checkpoint", "llama_server", "draft_depth", "memory_gib", "prefill_capacity",
  "prefix_cache_capacity", "image", "python",
] as const;

const GUFO_FIELDS = new Set([
  "key",
  "api",
  "runtime_kind",
  "runtime_bin",
  "gguf",
  "mmproj",
  "ctx",
  "sessions",
  "speculative",
  "draft_model",
  "cache_ram_mib",
  "ttl",
]);

function parseGufoSpec(raw: Map<string, string>): GufoServingSpec {
  for (const field of raw.keys()) {
    if (!GUFO_FIELDS.has(field)) fail(`field '${field}' is not supported by the gufo runtime`);
  }
  for (const field of ["key", "runtime_bin", "gguf", "ctx", "sessions", "speculative", "cache_ram_mib", "ttl"]) {
    if (!raw.has(field)) fail(`missing required spec field '${field}'`);
  }
  for (const [field, value] of raw) {
    if (value === "") fail(`spec field '${field}' must not be empty`);
  }
  if ((raw.get("api") ?? "chat") !== "chat") fail("gufo runtime serves the chat API only");
  const speculative = raw.get("speculative");
  if (speculative !== "off" && speculative !== "dspark" && speculative !== "mtp") fail("spec field 'speculative' must be 'off', 'dspark' or 'mtp'");
  const draft = raw.get("draft_model");
  if ((speculative !== "off") !== (draft !== undefined)) {
    fail("spec field 'draft_model' is required with speculative: dspark or mtp and forbidden otherwise");
  }
  const mmproj = raw.get("mmproj");
  return {
    runtimeKind: "gufo",
    key: flagToken(raw.get("key"), "key", /^[a-z0-9][a-z0-9.-]{0,63}$/),
    api: "chat",
    runtimeBin: commandPath(raw.get("runtime_bin"), "runtime_bin"),
    gguf: commandPath(raw.get("gguf"), "gguf"),
    mmproj: mmproj === undefined ? null : commandPath(mmproj, "mmproj"),
    ctx: boundedInt(parseIntStrict(raw.get("ctx") ?? "", "ctx"), "ctx", 1024, 1048576),
    sessions: boundedInt(parseIntStrict(raw.get("sessions") ?? "", "sessions"), "sessions", 1, 16),
    speculative,
    draftModel: draft === undefined ? null : commandPath(draft, "draft_model"),
    // Gufo's prompt cache otherwise defaults to half of free RAM (up to 32 GiB) inside the
    // shared llama-swap cgroup; the reviewed contract always states it explicitly.
    cacheRamMib: boundedInt(parseIntStrict(raw.get("cache_ram_mib") ?? "", "cache_ram_mib"), "cache_ram_mib", 0, 32768),
    ttl: boundedInt(parseIntStrict(raw.get("ttl") ?? "", "ttl"), "ttl", 60, 86400),
  };
}

const LOOM_FIELDS = [
  "key", "runtime_kind", "runtime_bin", "gguf", "ctx", "sessions", "draft_depth", "memory_gib", "image", "ttl",
] as const;
const LOOM_OPTIONAL_FIELDS = ["prefill_capacity", "prefix_cache_capacity"] as const;

const LOOM_DECISION_FIELDS = ["key", "api", "runtime_kind", "runtime_bin", "gguf", "python", "memory_gib", "ttl"] as const;

function parseLoomDecisionSpec(raw: Map<string, string>): LoomDecisionSpec {
  for (const field of raw.keys()) {
    if (!(LOOM_DECISION_FIELDS as readonly string[]).includes(field)) fail(`field '${field}' is not supported by a loom decision model`);
  }
  for (const field of LOOM_DECISION_FIELDS) {
    if (!raw.has(field)) fail(`missing required spec field '${field}'`);
  }
  const key = raw.get("key");
  if (key !== "bespoke-nimble-9b") fail("only bespoke-nimble-9b has a reviewed Loom adapter");
  return {
    runtimeKind: "loom", key, api: "systemone",
    runtimeBin: commandPath(raw.get("runtime_bin"), "runtime_bin"),
    gguf: commandPath(raw.get("gguf"), "gguf"),
    python: commandPath(raw.get("python"), "python"),
    // The adapter's own bounds.
    memoryGib: boundedInt(parseIntStrict(raw.get("memory_gib") ?? "", "memory_gib"), "memory_gib", 11, 32),
    ttl: boundedInt(parseIntStrict(raw.get("ttl") ?? "", "ttl"), "ttl", 60, 86400),
  };
}

function parseLoomSpec(raw: Map<string, string>): LoomServingSpec | LoomDecisionSpec {
  if (raw.get("api") === "systemone") return parseLoomDecisionSpec(raw);
  for (const field of raw.keys()) {
    if (field !== "api" && !([...LOOM_FIELDS, ...LOOM_OPTIONAL_FIELDS] as readonly string[]).includes(field)) fail(`field '${field}' is not supported by the loom runtime`);
  }
  for (const field of LOOM_FIELDS) {
    if (!raw.has(field)) fail(`missing required spec field '${field}'`);
  }
  if ((raw.get("api") ?? "chat") !== "chat") fail("loom spec field 'api' must be 'chat' or 'systemone'");
  const image = raw.get("image");
  if (image !== "true" && image !== "false") fail("spec field 'image' must be true or false");
  // The same bounds as deploy/loom-server.py, so a bad value fails in review, not at start.
  const int = (field: string, min: number, max: number): number => boundedInt(parseIntStrict(raw.get(field) ?? "", field), field, min, max);
  return {
    runtimeKind: "loom",
    key: flagToken(raw.get("key"), "key", /^[a-z0-9][a-z0-9.-]{0,63}$/),
    api: "chat",
    runtimeBin: commandPath(raw.get("runtime_bin"), "runtime_bin"),
    gguf: commandPath(raw.get("gguf"), "gguf"),
    ctx: int("ctx", 4096, 262144),
    sessions: int("sessions", 1, 8),
    draftDepth: int("draft_depth", 0, 7),
    // The llama-swap unit is capped at 96 GiB; the rest is for the host side of the engine.
    memoryGib: int("memory_gib", 8, 88),
    prefillCapacity: raw.has("prefill_capacity") ? int("prefill_capacity", 64, 32_768) : null,
    prefixCacheCapacity: raw.has("prefix_cache_capacity") ? int("prefix_cache_capacity", 1, 64) : null,
    image: image === "true",
    ttl: int("ttl", 60, 86400),
  };
}

/**
 * All files of a served GGUF, in order. The engines are given the first shard of a split model and
 * open the others beside it, so whoever checks or pins the model must cover every one.
 */
export function ggufShards(first: string): string[] {
  const m = /^(.*)-00001-of-(\d{5})\.gguf$/.exec(first);
  if (m === null) return [first];
  return Array.from({ length: Number(m[2]) }, (_, i) => `${m[1]}-${String(i + 1).padStart(5, "0")}-of-${m[2]}.gguf`);
}

/** Paths a spec requires on disk before the roster may be touched. */
function requiredArtifacts(spec: ManualServingSpec): Array<readonly [string, string]> {
  if ("runtimeKind" in spec && spec.runtimeKind === "native") {
    return [["runtime binary", spec.runtimeBin], ["server script", spec.serverScript], ["checkpoint", spec.checkpoint],
      ...(spec.llama === null ? [] : [
        ["llama-server", spec.llama.serverBin], ["gguf", spec.llama.gguf],
        // The llama.cpp adapter loads the PyTorch adapter's contract code from the same directory.
        ["shared adapter script", spec.serverScript.replace(/[^/]+$/, "systemone-native-server.py")],
      ] as [string, string][])];
  }
  if ("runtimeKind" in spec) {
    const paths: Array<readonly [string, string]> = [["runtime launcher", spec.runtimeBin], ["served GGUF", spec.gguf]];
    if (spec.runtimeKind === "loom") return spec.api === "systemone" ? [...paths, ["Python runtime", spec.python]] : paths;
    for (const shard of ggufShards(spec.gguf).slice(1)) paths.push(["served GGUF shard", shard]);
    if (spec.mmproj !== null) paths.push(["served mmproj", spec.mmproj]);
    if (spec.draftModel !== null) paths.push(["draft model", spec.draftModel]);
    return paths;
  }
  const paths: Array<readonly [string, string]> = [["served GGUF", spec.gguf]];
  if (spec.mmproj !== null) paths.push(["served mmproj", spec.mmproj]);
  if (spec.lora !== null) paths.push(["served LoRA adapter", spec.lora]);
  if (spec.draftModel !== null) paths.push(["served draft model", spec.draftModel]);
  return paths;
}

/**
 * Render one llama-swap model entry block in the exact house format (2-space key, `cmd: |`
 * stanza, `ttl:`), with the full modern flag set the retired minimal template could not
 * express. Field order mirrors the shipped qwen38-27b / ornith-1.5-35b entries so a rendered
 * candidate diffs cleanly against reviewed stanzas. Pure and deterministic.
 */
export function renderManualEntry(spec: ManualServingSpec): string {
  if ("runtimeKind" in spec && spec.runtimeKind === "gufo") {
    // Gufo answers 503 on every route until loaded and exposes /ready for exactly this check.
    // --served-model-name keeps the INFER-343 served identity equal to the roster key.
    const lines = [
      `  "${spec.key}":`,
      "    cmd: |",
      `      ${spec.runtimeBin} --port \${PORT}`,
      `      --model ${spec.gguf} --served-model-name ${spec.key}`,
      `      --context ${spec.ctx} --sessions ${spec.sessions}`,
    ];
    if (spec.mmproj !== null) lines.push(`      --mmproj ${spec.mmproj}`);
    lines.push(
      spec.draftModel !== null
        ? `      --speculative ${spec.speculative} --${spec.speculative}-model ${spec.draftModel}`
        : "      --speculative off",
    );
    lines.push(`      --cache-ram-bytes ${spec.cacheRamMib * 1024 * 1024}`);
    lines.push("    checkEndpoint: /ready", `    ttl: ${spec.ttl}`, "");
    return lines.join("\n");
  }
  if ("runtimeKind" in spec && spec.runtimeKind === "loom" && spec.api === "systemone") {
    return [
      `  "${spec.key}":`,
      "    cmd: |",
      `      ${spec.runtimeBin} --port \${PORT}`,
      `      --model ${spec.gguf} --served-model-name ${spec.key}`,
      `      --python ${spec.python} --memory-gib ${spec.memoryGib}`,
      "    checkEndpoint: /health",
      `    ttl: ${spec.ttl}`,
      "",
    ].join("\n");
  }
  if ("runtimeKind" in spec && spec.runtimeKind === "loom") {
    // The gateway reads the context length from --ctx-size and the evidence identity from --model.
    return [
      `  "${spec.key}":`,
      "    cmd: |",
      `      ${spec.runtimeBin} --port \${PORT}`,
      `      --model ${spec.gguf} --served-model-name ${spec.key}`,
      `      --ctx-size ${spec.ctx} --rows ${spec.sessions} --draft-depth ${spec.draftDepth}`,
      `      --memory-gib ${spec.memoryGib}` +
        (spec.prefillCapacity === null ? "" : ` --prefill-capacity ${spec.prefillCapacity}`) +
        (spec.prefixCacheCapacity === null ? "" : ` --prefix-cache-capacity ${spec.prefixCacheCapacity}`),
      "    checkEndpoint: /health",
      `    ttl: ${spec.ttl}`,
      "",
    ].join("\n");
  }
  if ("runtimeKind" in spec && spec.runtimeKind === "native") {
    return [
      `  "${spec.key}":`,
      "    cmd: |",
      `      ${spec.runtimeBin} ${spec.serverScript} --model ${spec.key} --checkpoint ${spec.checkpoint} --port \${PORT}`,
      ...(spec.llama === null ? [] : [`      --llama-server ${spec.llama.serverBin} --gguf ${spec.llama.gguf}`]),
      "    checkEndpoint: /health",
      `    ttl: ${spec.ttl}`,
      "",
    ].join("\n");
  }
  const lines = [
    `  "${spec.key}":`,
    `    cmd: |`,
    `      ${spec.runtimeBin}`,
    `      --host 127.0.0.1 --port \${PORT}`,
    `      -m ${spec.gguf}`,
    // INFER-343: llama-server reports the GGUF file name as `model` unless aliased; under
    // HOMESERVER_SERVED_MODEL_IDENTITY=enforce that is a served-identity mismatch and every
    // completion for the new roster entry is withheld. Serve the roster key as the identity.
    `      --alias ${spec.key}`,
  ];
  if (spec.mmproj !== null) lines.push(`      -mm ${spec.mmproj}`);
  if (spec.imageMinTokens !== null) lines.push(`      --image-min-tokens ${spec.imageMinTokens}`);
  if (spec.lora !== null) lines.push(`      --lora ${spec.lora}`);
  lines.push(
    `      -ngl ${spec.ngl}` +
      (spec.batch !== null ? ` -b ${spec.batch}` : "") +
      ` -ub ${spec.ubatch} -c ${spec.ctx}` +
      (spec.np !== null ? ` -np ${spec.np}` : "") +
      (spec.jinja ? " --jinja" : "") +
      ` -fa ${spec.fa}`,
  );
  if (spec.specType !== null) {
    lines.push(
      `      --spec-type ${spec.specType} --spec-draft-n-max ${spec.specDraftNMax as number}` +
      (spec.draftModel !== null ? ` -md ${spec.draftModel}` : "") +
      (spec.ngld !== null ? ` -ngld ${spec.ngld}` : ""),
    );
  }
  if (spec.reasoningFormat !== null) {
    lines.push(`      --reasoning-format ${spec.reasoningFormat} --reasoning ${spec.reasoning as string}`);
  }
  lines.push(`      --cache-ram ${spec.cacheRamMib} -ctk ${spec.ctk} -ctv ${spec.ctv}`);
  lines.push(`    ttl: ${spec.ttl}`);
  lines.push("");
  return lines.join("\n");
}

/**
 * The set of model keys already present in the top-level `models:` block (ignores keys in other
 * sections such as `groups:`, and catches double-quoted, single-quoted and bare keys).
 */
export function existingKeys(configText: string): Set<string> {
  const keys = new Set<string>();
  const lines = configText.split(/\r?\n/);
  const modelsStart = lines.findIndex((line) => /^models:\s*(?:#.*)?$/.test(line));
  if (modelsStart < 0) return keys;
  let modelsEnd = modelsStart + 1;
  while (modelsEnd < lines.length && !/^[^\s#]/.test(lines[modelsEnd] as string)) modelsEnd += 1;
  const headerRe = /^  (?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+)):\s*(?:#.*)?$/;
  for (let i = modelsStart + 1; i < modelsEnd; i += 1) {
    const m = headerRe.exec(lines[i] as string);
    const key = m?.[1] ?? m?.[2] ?? m?.[3];
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

/**
 * Safe to append a model entry at EOF? Only when `models:` is the LAST top-level key —
 * otherwise an appended 2-space-indented block would land under a later top-level map and
 * corrupt the config. No YAML parser dependency, so guard structurally and ABORT if unsafe.
 */
export function modelsIsLastTopLevel(configText: string): boolean {
  const topLevel = [...configText.matchAll(/^([A-Za-z][\w-]*):/gm)];
  const modelsIdx = topLevel.findIndex((m) => m[1] === "models");
  return modelsIdx >= 0 && modelsIdx === topLevel.length - 1;
}

export interface PromotionCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ManualPromotionDeps {
  readConfig: () => string;
  fileExists: (path: string) => boolean;
  writeBackup: (backupPath: string, content: string) => Promise<void>;
  applyConfig: (content: string) => Promise<void>;
  readBackConfig: () => string;
  restoreBackup: (backupPath: string) => Promise<void>;
  runCommand: (argv: string[]) => Promise<PromotionCommandResult>;
  modelsListed: () => Promise<string[]>;
  warmupModel: (key: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  maxServed?: number;
  restartCommand?: string[];
  listTimeoutMs?: number;
}

export interface ManualPromotionResult {
  key: string;
  backupPath: string;
  restored: boolean;
  /** True when a replacement rendered byte-identical config: nothing written or restarted. */
  unchanged?: boolean;
}

/**
 * Replace exactly one entry block inside the top-level `models:` map with `block`. Pure.
 *
 * The entry is located only inside `models:` (which ends at the next top-level key), by its
 * header line in either quoted or bare form, optionally followed by a comment. The block ends
 * at the next line indented two spaces or less that is not blank or a comment, so a sibling in
 * any key style or a following top-level section is never swallowed. Any ambiguity — the key
 * absent, duplicated, or also present outside `models:` — fails before anything is written,
 * and the result is checked to differ from the input only inside that entry.
 */
export function replaceEntryBlock(configText: string, key: string, block: string): string {
  const { lines, start, end } = locateEntry(configText, key);
  const replacement = block.endsWith("\n") ? block.slice(0, -1).split("\n") : block.split("\n");
  return spliceEntry(lines, start, end, replacement);
}

/**
 * Remove the named entry blocks, exactly one per key, from the top-level `models:` map (INFER-750,
 * several at once since INFER-773). Pure. Uses the same locator as a replacement. Refuses to empty the
 * map, and refuses while any line that stays and is not a comment still names a key or one of the
 * entries' own aliases (a preload hook, a group member), or uses a YAML anchor that a removed entry
 * defines: the rest of the config would then point at something gone. Entries that go together may name
 * each other.
 * It does not look for shared weight files; deleting files is a separate step with its own check. But
 * a path of another entry with a directory named exactly like the key also refuses, on the safe side.
 */
export function removeEntryBlocks(configText: string, keys: readonly string[]): string {
  const code = (text: string[]): string[] => text.filter((line) => !/^\s*#/.test(line));
  let result = configText;
  /** The line number in `configText` of each line that is left. */
  const numbers = configText.split("\n").map((_, index) => index + 1);
  const blocks: Array<{ key: string; block: string[] }> = [];
  // The locator refuses a key that another entry uses as a field name. That entry may be going too, so
  // go around until nothing more can be cut: the order of the keys then never decides the outcome.
  for (let waiting = [...keys]; waiting.length > 0;) {
    const blocked: string[] = [];
    let problem: unknown;
    for (const key of waiting) {
      try {
        const cut = cutEntry(result, key);
        result = cut.rest;
        numbers.splice(cut.start, cut.block.length);
        blocks.push({ key, block: code(cut.block) });
      } catch (err) {
        problem ??= err;
        blocked.push(key);
      }
    }
    if (blocked.length === waiting.length) throw problem;
    waiting = blocked;
  }
  const left = result.split("\n");
  const rest = code(left);
  const lineNaming = (name: string): string | undefined => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mention = new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?![A-Za-z0-9._-])`);
    return rest.find((line) => mention.test(line));
  };
  for (const { key, block } of blocks) {
    const naming = [key, ...entryAliases(block)].map(lineNaming).find((line) => line !== undefined);
    if (naming !== undefined) {
      // A directory with the model's name counts too; the line number tells the operator which it is.
      fail(`the config still names '${key}' or one of its aliases outside the removed entries (line ${numbers[left.indexOf(naming)]}) — refusing to remove it`);
    }
    const anchors = block.flatMap((line) => [...line.matchAll(/(?:^|[\s:,[{])&([A-Za-z0-9_-]+)/g)].map((m) => m[1] as string));
    if (anchors.some((anchor) => rest.some((line) => new RegExp(`\\*${anchor}(?![A-Za-z0-9_-])`).test(line)))) {
      fail(`the config still uses a YAML anchor defined in '${key}' — refusing to remove it`);
    }
  }
  if (existingKeys(result).size === 0) fail(`${keys.map((key) => `'${key}'`).join(", ")}: no other entry — refusing to empty the roster`);
  return result;
}

/** The text without one entry, and the entry's own lines with the index of the first. */
function cutEntry(configText: string, key: string): { rest: string; start: number; block: string[] } {
  const located = locateEntry(configText, key);
  const { lines, start } = located;
  let { end } = located;
  // The locator leaves trailing comments to the next entry. One indented deeper than an entry header
  // belongs to this entry; left behind it could become part of the previous entry's `cmd: |` text.
  for (let i = end; i < lines.length && /^(?:\s*|\s{3,}#.*)$/.test(lines[i] as string); i += 1) {
    if (/^\s{3,}#/.test(lines[i] as string)) end = i + 1;
  }
  return { rest: spliceEntry(lines, start, end, []), start, block: lines.slice(start, end) };
}

/** What `op roster residents` changes (INFER-746): the sets kept loaded together, and entry idle timeouts. */
export interface ResidentChange {
  /** Each set names models that may be loaded together; none removes the block again. */
  sets: string[][];
  /** New `ttl:` per entry, in seconds; 0 never unloads by itself. */
  ttl: Record<string, number>;
}

const RESIDENTS_BEGIN = "# BEGIN resident sets (INFER-746), written by `op roster residents`; keep HOMESERVER_RESIDENT_SETS the same";
const RESIDENTS_END = "# END resident sets";

/** The llama-swap `matrix` for the sets. Variables, because v227 accepts only short alphanumeric names in a set. */
function renderResidentBlock(sets: string[][]): string[] {
  const models = [...new Set(sets.flat())];
  const name = (model: string): string => `m${models.indexOf(model) + 1}`;
  return [
    RESIDENTS_BEGIN,
    "routing:",
    "  router:",
    "    use: matrix",
    "    settings:",
    "      matrix:",
    "        vars:",
    ...models.map((model) => `          ${name(model)}: "${model}"`),
    "        sets:",
    ...sets.map((set, i) => `          s${i + 1}: "${set.map(name).join(" & ")}"`),
    RESIDENTS_END,
  ];
}

/** Lines of our own block, or null without one. Anything else that groups models, or an edited block, throws. */
function residentBlock(lines: string[]): { start: number; end: number; sets: string[][] } | null {
  const start = lines.indexOf(RESIDENTS_BEGIN);
  const end = lines.indexOf(RESIDENTS_END);
  const outside = start < 0 && end < 0 ? lines : [...lines.slice(0, start), ...lines.slice(end + 1)];
  if ((start < 0) !== (end < 0) || end < start || outside.some((line) => line === RESIDENTS_BEGIN || line === RESIDENTS_END || /^["']?(?:routing|matrix|groups)["']?\s*:/.test(line))) {
    fail("the config groups models in a way `op roster residents` did not write — refusing");
  }
  if (start < 0) return null;
  const block = lines.slice(start, end + 1);
  const vars = new Map(block.flatMap((line) => [...line.matchAll(/^ {10}(m\d+): "([^"]+)"$/g)].map((m) => [m[1]!, m[2]!] as const)));
  const sets = block.flatMap((line) => [...line.matchAll(/^ {10}s\d+: "([^"]+)"$/g)].map((m) => m[1]!.split(" & ").map((v) => vars.get(v) ?? "")));
  if (renderResidentBlock(sets).join("\n") !== block.join("\n")) fail("the resident sets in the config were edited by hand — refusing");
  return { start, end, sets };
}

/** The sets that `op roster residents` wrote into this config; none without its block. */
export function residentSetsIn(configText: string): string[][] {
  return residentBlock(configText.split("\n"))?.sets ?? [];
}

/** Write (or, without sets, remove) the resident block just before `models:`, and set the entries' `ttl:`. Pure. */
export function applyResidentChange(configText: string, change: ResidentChange): string {
  const keys = existingKeys(configText);
  for (const model of new Set([...change.sets.flat(), ...Object.keys(change.ttl)])) {
    if (!keys.has(model)) fail(`'${model}' is not in the roster`);
  }
  let text = configText;
  for (const [model, ttl] of Object.entries(change.ttl)) {
    const { lines, start, end } = locateEntry(text, model);
    const at = lines.slice(start, end).flatMap((line, i) => (/^ {4}ttl:\s*\d+\s*$/.test(line) ? [start + i] : []));
    if (at.length !== 1) fail(`expected exactly one plain 'ttl:' in '${model}', found ${at.length}`);
    text = spliceEntry(lines, at[0]!, at[0]! + 1, [`    ttl: ${ttl}`]);
  }
  const lines = text.split("\n");
  const block = residentBlock(lines);
  for (const model of new Set(block?.sets.flat() ?? [])) {
    if (change.sets.some((set) => set.includes(model)) || !keys.has(model)) continue;
    const entry = locateEntry(text, model);
    if (entry.lines.slice(entry.start, entry.end).some((line) => /^ {4}ttl:\s*0+\s*$/.test(line))) fail(`'${model}' leaves the resident sets but keeps ttl 0; give it a ttl`);
  }
  if (block !== null) lines.splice(block.start, block.end - block.start + 1);
  const models = lines.flatMap((line, i) => (/^models:\s*(?:#.*)?$/.test(line) ? [i] : []));
  if (models.length !== 1) fail("expected exactly one top-level 'models:' map");
  if (change.sets.length > 0) lines.splice(models[0]!, 0, ...renderResidentBlock(change.sets));
  return lines.join("\n");
}

/** The names in an entry's own `aliases:` list, in flow or block style. */
function entryAliases(block: string[]): string[] {
  const at = block.findIndex((line) => /^\s+["']?aliases["']?:/.test(line));
  if (at === -1) return [];
  const header = block[at] as string;
  const indent = header.search(/\S/);
  const list = [header.slice(header.indexOf(":") + 1)];
  // List items may sit at the header's own indent; the next key there ends the list.
  for (const line of block.slice(at + 1)) {
    const depth = line.search(/\S/);
    if (depth !== -1 && (depth < indent || (depth === indent && !/^\s*[-\]]/.test(line)))) break;
    list.push(line);
  }
  return list.flatMap((line) => line.replace(/\s#.*$/, "").match(/[A-Za-z0-9._/:-]*[A-Za-z0-9][A-Za-z0-9._/:-]*/g) ?? []);
}

function locateEntry(configText: string, key: string): { lines: string[]; start: number; end: number } {
  const lines = configText.split("\n");
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`^ {2}(?:"${escaped}"|'${escaped}'|${escaped}):\\s*(?:#.*)?$`);
  const anywhereRe = new RegExp(`^\\s*(?:"${escaped}"|'${escaped}'|${escaped}):`);
  const modelsStarts = lines.flatMap((line, index) => (/^models:\s*(?:#.*)?$/.test(line) ? [index] : []));
  if (modelsStarts.length !== 1) fail("expected exactly one top-level 'models:' map");
  const modelsStart = modelsStarts[0] as number;
  let modelsEnd = modelsStart + 1;
  while (modelsEnd < lines.length && !/^[^\s#]/.test(lines[modelsEnd] as string)) modelsEnd += 1;
  const starts: number[] = [];
  lines.forEach((line, index) => {
    if (!anywhereRe.test(line)) return;
    if (index > modelsStart && index < modelsEnd && headerRe.test(line)) starts.push(index);
    else fail(`key '${key}' also appears outside a models entry header (line ${index + 1}) — refusing`);
  });
  if (starts.length !== 1) fail(`expected exactly one entry '${key}', found ${starts.length}`);
  const start = starts[0] as number;
  let end = start + 1;
  while (end < modelsEnd && !/^ {0,2}[^\s#]/.test(lines[end] as string)) end += 1;
  // Keep trailing blank/comment lines that separate this entry from the next one.
  while (end > start + 1 && /^\s*(?:#.*)?$/.test(lines[end - 1] as string)) end -= 1;
  return { lines, start, end };
}

function spliceEntry(lines: string[], start: number, end: number, replacement: string[]): string {
  const result = [...lines.slice(0, start), ...replacement, ...lines.slice(end)];
  const prefix = lines.slice(0, start).join("\n");
  const suffix = lines.slice(end).join("\n");
  const joined = result.join("\n");
  if (!joined.startsWith(prefix) || !joined.endsWith(suffix)) fail("replacement changed bytes outside the entry");
  return joined;
}

/**
 * How a replacement differs from the live entry, without quoting it (INFER-731). `replaceEntryBlock`
 * drops every field the spec does not render, such as `env:` or `aliases:`, so name those first.
 * `identical` also answers whether a rollback spec describes the entry that is live today.
 */
export function compareLiveEntry(configText: string, spec: ManualServingSpec): { identical: boolean; droppedFields: string[] } {
  const { lines, start, end } = locateEntry(configText, spec.key);
  // The entry's own fields share the indentation of the first one; anything deeper belongs to a field.
  const fields = (block: string[]): string[] => {
    const found = block.slice(1).flatMap((line) => {
      const m = /^( {3,})(["']?)([A-Za-z][A-Za-z0-9_-]*)\2\s*:/.exec(line);
      return m === null ? [] : [{ indent: m[1]!.length, name: m[3]! }];
    });
    return found.filter((field) => field.indent === found[0]!.indent).map((field) => field.name);
  };
  const rendered = renderManualEntry(spec);
  const kept = new Set(fields(rendered.split("\n")));
  const live = lines.slice(start, end);
  return {
    identical: replaceEntryBlock(configText, spec.key, rendered) === configText,
    droppedFields: [...new Set(fields(live))].filter((field) => !kept.has(field)),
  };
}

export interface ManualPromotionOptions {
  /**
   * INFER-545: swap the runtime of an entry that is already served, under the same backup →
   * apply → verify → restart → health → warm-up → restore-on-failure transaction. Without it
   * promotion stays additive only.
   */
  replace?: boolean;
}

/**
 * Apply one hand-picked roster entry transactionally. Pre-write guards (existing key,
 * ceiling, structural safety, artifact presence) fail before any backup is taken; once the
 * backup exists, ANY later failure restores the exact prior bytes and restarts the service
 * before the error surfaces. Never modifies an existing entry unless `replace` is set, and then
 * only that one entry; never promotes two models.
 */
export async function applyManualPromotion(
  spec: ManualServingSpec,
  deps: ManualPromotionDeps,
  options: ManualPromotionOptions = {},
): Promise<ManualPromotionResult> {
  const maxServed = deps.maxServed ?? PROMOTION_DEFAULTS.maxServed;
  const replace = options.replace === true;

  const configText = deps.readConfig();
  const keys = existingKeys(configText);
  if (replace) {
    // The scoped scanner (inside `models:`, any key style) is the single authority for replace:
    // it rejects a missing, duplicated or ambiguous key before any backup.
    replaceEntryBlock(configText, spec.key, `  "${spec.key}":\n`);
  } else {
    if (keys.has(spec.key)) {
      fail(`refusing to modify existing entry '${spec.key}' — promotion is additive only`);
    }
    if (keys.size >= maxServed) {
      fail(`served-count ceiling reached (${keys.size}/${maxServed}) — prune the model list first`);
    }
    if (!modelsIsLastTopLevel(configText)) {
      fail("config has a top-level key after `models:` — refusing to append (would corrupt)");
    }
  }
  for (const [label, path] of requiredArtifacts(spec)) {
    if (!deps.fileExists(path)) fail(`${label} not present on disk: ${path}`);
  }

  const entryBlock = renderManualEntry(spec);
  const newText = replace
    ? replaceEntryBlock(configText, spec.key, entryBlock)
    : configText.endsWith("\n")
      ? configText + entryBlock
      : configText + "\n" + entryBlock;
  if (newText === configText) return { key: spec.key, backupPath: "", restored: false, unchanged: true };
  const backupPath = await applyConfigTransaction(configText, newText, deps, async (deadline) => {
    let listed = false;
    while (Date.now() < deadline) {
      try {
        if ((await deps.modelsListed()).includes(spec.key)) {
          listed = true;
          break;
        }
      } catch {
        // Service still coming up after restart — retry until deadline.
      }
      await deps.sleep(2000);
    }
    if (!listed) throw new Error(`'${spec.key}' did not appear in /v1/models within timeout`);
    await deps.warmupModel(spec.key);
  });
  return { key: spec.key, backupPath, restored: false };
}

/**
 * Remove served entries under the same transaction (INFER-750, INFER-773): backup → apply → read back →
 * restart once → verify → restore on any failure. Verified means the service lists exactly the models it
 * listed before, without these. Weights and runtime stay on disk; deleting them is a separate step.
 */
export async function applyManualRemoval(
  keys: readonly string[],
  deps: Omit<ManualPromotionDeps, "fileExists" | "warmupModel" | "maxServed">,
): Promise<ManualPromotionResult> {
  const configText = deps.readConfig();
  const newText = removeEntryBlocks(configText, keys);
  const before = await deps.modelsListed();
  const unlisted = keys.find((key) => !before.includes(key));
  if (unlisted !== undefined) fail(`the running service does not list '${unlisted}' — it does not run the config on disk`);
  const want = before.filter((id) => !keys.includes(id)).sort().join("\n");
  const backupPath = await applyConfigTransaction(configText, newText, deps, (deadline) =>
    verifyListed(deps, deadline, want, `/v1/models is not the previous list without ${keys.join(", ")}`));
  return { key: keys.join(","), backupPath, restored: false };
}

/**
 * Change which models stay loaded together, under the same transaction (INFER-746). Verified means that
 * the service lists the models it listed before and that `prove` holds; otherwise the old config returns.
 */
export async function applyManualResidents(
  change: ResidentChange,
  deps: Omit<ManualPromotionDeps, "fileExists" | "warmupModel" | "maxServed">,
  prove: () => Promise<void>,
): Promise<ManualPromotionResult> {
  const configText = deps.readConfig();
  const newText = applyResidentChange(configText, change);
  const key = "resident sets";
  if (newText === configText) {
    // The same text proves nothing: the memory floor, a member's spec or the running service may differ.
    await prove();
    return { key, backupPath: "", restored: false, unchanged: true };
  }
  const want = (await deps.modelsListed()).sort().join("\n");
  const backupPath = await applyConfigTransaction(configText, newText, deps, async (deadline) => {
    await verifyListed(deps, deadline, want, "/v1/models is not the previous list");
    await prove();
  });
  return { key, backupPath, restored: false };
}

/** Wait until the restarted service answers, then require exactly the models in `want` (sorted, one per line). */
async function verifyListed(deps: Pick<ManualPromotionDeps, "modelsListed" | "sleep">, deadline: number, want: string, problem: string): Promise<void> {
  let after: string[] | null = null;
  while (after === null && Date.now() < deadline) {
    try {
      after = await deps.modelsListed();
    } catch {
      // Service still coming up after restart — retry until deadline.
      await deps.sleep(2000);
    }
  }
  if (after === null) throw new Error("the service did not answer /v1/models within timeout");
  if ([...after].sort().join("\n") !== want) throw new Error(problem);
}

/** Backup → apply → read back → restart → `verify`; any failure after the backup restores the exact prior bytes. */
async function applyConfigTransaction(
  configText: string,
  newText: string,
  deps: Omit<ManualPromotionDeps, "fileExists" | "warmupModel" | "maxServed">,
  verify: (deadline: number) => Promise<void>,
): Promise<string> {
  const restartCommand = deps.restartCommand ?? PROMOTION_DEFAULTS.restartCommand.split(" ");
  const listTimeoutMs = deps.listTimeoutMs ?? 60_000;
  const stamp = deps
    .now()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+$/, "");
  const backupPath = `manual-promotion-backup-${stamp}-${randomBytes(4).toString("hex")}`;

  const rollback = async (cause: unknown): Promise<never> => {
    const msg = cause instanceof Error ? cause.message : String(cause);
    try {
      await deps.restoreBackup(backupPath);
    } catch (restoreError) {
      const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
      fail(`FAILED (${msg}) and rollback restore failed (${detail}) — inspect the service manually`);
    }
    try {
      const restarted = await deps.runCommand(restartCommand);
      if (restarted.code !== 0) throw new Error(`restart command exited ${restarted.code}`);
    } catch (restartError) {
      const detail = restartError instanceof Error ? restartError.message : String(restartError);
      fail(`FAILED (${msg}) and restart after rollback failed (${detail}) — inspect the service manually`);
    }
    // A rollback counts as complete only once the restored bytes are live on disk and the
    // restarted service answers again; otherwise the caller must keep its recovery record.
    if (deps.readBackConfig() !== configText) {
      fail(`FAILED (${msg}) and the restored config differs from the backup — inspect the service manually`);
    }
    if (!(await serviceAnswers(deps, listTimeoutMs))) {
      fail(`FAILED (${msg}) and the service did not answer after rollback — inspect the service manually`);
    }
    throw new PromotionRolledBackError(`FAILED (${msg}) — restored backup and restarted the service`);
  };

  await deps.writeBackup(backupPath, configText);
  try {
    await deps.applyConfig(newText);
    if (deps.readBackConfig() !== newText) {
      throw new Error("applied bytes differ from the rendered candidate");
    }
    const restart = await deps.runCommand(restartCommand);
    if (restart.code !== 0) throw new Error(`restart command exited ${restart.code}`);
    await verify(Date.now() + listTimeoutMs);
  } catch (error) {
    await rollback(error);
  }
  return backupPath;
}

export interface PromotionRecoveryDeps {
  readBackup: (backupPath: string) => string;
  restoreBackup: (backupPath: string) => Promise<void>;
  readBackConfig: () => string;
  runCommand: (argv: string[]) => Promise<PromotionCommandResult>;
  modelsListed: () => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  restartCommand?: string[];
  listTimeoutMs?: number;
}

/**
 * Finish an interrupted promotion (INFER-545). A promotion that died after writing its backup may
 * have left the new config on disk while the service still runs the old one, so a retry must not
 * trust "unchanged". Recovery restores the recorded pre-promotion bytes, verifies them, restarts
 * the service and waits until it lists models again; the operator then reruns the promotion.
 */
export async function recoverInterruptedPromotion(backupPath: string, deps: PromotionRecoveryDeps): Promise<void> {
  const restartCommand = deps.restartCommand ?? PROMOTION_DEFAULTS.restartCommand.split(" ");
  const listTimeoutMs = deps.listTimeoutMs ?? 60_000;
  const expected = deps.readBackup(backupPath);
  await deps.restoreBackup(backupPath);
  if (deps.readBackConfig() !== expected) fail("recovery: restored bytes differ from the backup");
  const restart = await deps.runCommand(restartCommand);
  if (restart.code !== 0) fail(`recovery: restart command exited ${restart.code}`);
  if (!(await serviceAnswers(deps, listTimeoutMs))) {
    fail("recovery: service did not answer /v1/models within timeout after restart");
  }
}

/** Poll /v1/models until it answers (at least one attempt) or the deadline passes. */
async function serviceAnswers(
  deps: Pick<PromotionRecoveryDeps, "modelsListed" | "sleep">,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await deps.modelsListed();
      return true;
    } catch {
      // Service still coming up after restart — retry until deadline.
    }
    if (Date.now() >= deadline) return false;
    await deps.sleep(2000);
  }
}

/**
 * A chat warm-up succeeds only on a complete, parsed completion: at least one choice, and when the
 * response names a model it must be the requested one. HTTP 200 alone is not proof of serving.
 */
export function validateChatWarmupResponse(payload: unknown, modelId: string, allowToolCalls = false): void {
  const body = payload as { model?: unknown; choices?: unknown } | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("chat warm-up returned no JSON object");
  if (!Array.isArray(body.choices) || body.choices.length === 0) fail("chat warm-up returned no choices");
  const first = body.choices[0] as { message?: unknown; finish_reason?: unknown } | null;
  if (!first || typeof first !== "object" || Array.isArray(first)) fail("chat warm-up choice has no message");
  const msg = first.message;
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    fail("chat warm-up choice has no message");
  }
  const m = msg as { role?: unknown; content?: unknown; reasoning_content?: unknown };
  if (m.role !== "assistant") fail(`chat warm-up message role must be 'assistant', got '${String(m.role)}'`);
  const hasContent = typeof m.content === "string" && m.content.length > 0;
  const hasReasoning = typeof m.reasoning_content === "string" && m.reasoning_content.length > 0;
  // With max_tokens: 1, reasoning models can emit only a stripped <think> token so content is ""
  // (or null) while finish_reason is "length". Accept that when role is assistant.
  const truncatedReasoning = first.finish_reason === "length" && (typeof m.content === "string" || m.content === null);
  const hasToolCalls = allowToolCalls && Array.isArray((msg as { tool_calls?: unknown }).tool_calls);
  if (!hasContent && !hasReasoning && !truncatedReasoning && !hasToolCalls) {
    fail("chat warm-up assistant message has neither content nor reasoning_content");
  }
  if (body.model !== undefined && body.model !== modelId) {
    fail(`chat warm-up answered as '${String(body.model)}', expected '${modelId}'`);
  }
}
