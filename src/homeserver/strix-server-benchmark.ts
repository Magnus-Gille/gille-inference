import { createHash } from "node:crypto";

type JsonObject = Record<string, unknown>;

export type StrixServerTaskType = "code" | "prose" | "reasoning" | "json" | "tool";

export const STRIX_COMPARISON_AXES = ["backend", "quant", "kv", "cache", "speculation", "runtime", "parallelism"] as const;
export type StrixComparisonAxis = (typeof STRIX_COMPARISON_AXES)[number];
const STRIX_COMPARISON_AXIS_SET: ReadonlySet<string> = new Set(STRIX_COMPARISON_AXES);

export type StrixServerOracle =
  | { kind: "exact"; value: string }
  | { kind: "contains_all"; values: string[] }
  | { kind: "json_fields"; fields: Record<string, string | number | boolean | null> }
  | { kind: "tool_name"; name: string };

export interface StrixServerFixture {
  id: string;
  taskType: StrixServerTaskType;
  request: {
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    tools?: unknown[];
    tool_choice?: unknown;
    response_format?: unknown;
  };
  oracle: StrixServerOracle;
}

export interface StrixServerBenchmarkPlan {
  baseUrl: string;
  metricsUrl: string | null;
  model: string;
  fixturesPath: string;
  provenancePath: string;
  outPrefix: string;
  concurrency: number[];
  repetitions: number;
  maxTokens: number;
  timeoutMs: number;
  apiKeyEnv: string | null;
  cachePrompt?: boolean;
}

export interface StrixServerProvenance {
  schemaVersion: 1;
  modelArtifactSha256: string;
  runtimeCommit: string;
  runtimeBinarySha256: string;
  runtimeBundleSha256?: string;
  serverArgsSha256: string;
  serverArgsInvariantSha256?: string;
  /** Per-axis SHA-256 of server argv with only that axis's permitted flags stripped. */
  serverArgsAxisInvariants?: Partial<Record<StrixComparisonAxis, string>>;
  backend: "vulkan" | "hip";
  quant: string;
  kernel: string;
  mesaVersion: string | null;
  rocmVersion: string | null;
  contextSize: number;
  kvTypeK: string;
  kvTypeV: string;
  flashAttention: "on" | "off" | "auto";
  batch: number;
  ubatch: number;
  parallelism: number;
  speculation: string;
  draftDepth: number | null;
  /** Present only for a speculative arm that loads a separate drafter artifact. */
  draftArtifactSha256?: string;
  /** hashDraftSettings of the drafter placement flags; present exactly when draftArtifactSha256 is. */
  draftSettingsSha256?: string;
  /** hashDraftSettings of the draft acceptance thresholds (--spec-draft-n-min/-p-min/-p-split). */
  speculationThresholdsSha256?: string;
  cacheRamMiB: number;
  contextCheckpoints: number;
  checkpointMinStep: number;
  cacheIdleSlots: "on" | "off";
}

/** Speculation types that load a separate drafter artifact and therefore must bind its digest. */
export const EXTERNAL_DRAFTER_SPECULATION: ReadonlySet<string> = new Set([
  "draft-simple", "draft-eagle3", "draft-dflash", "draft-dspark", "draft-dflash2", "draft-lilicorr",
]);
/** Every mode provenance may claim; an unknown label must not bypass the drafter rules. */
export const KNOWN_SPECULATION: ReadonlySet<string> = new Set([
  "none", "draft-mtp", ...EXTERNAL_DRAFTER_SPECULATION,
  "ngram-simple", "ngram-map-k", "ngram-map-k4v", "ngram-mod", "ngram-cache",
]);
/** llama.cpp names a split GGUF `<stem>-NNNNN-of-NNNNN.gguf`; one digest cannot pin its other shards. */
export const SPLIT_GGUF_RE = /-\d{5}-of-\d{5}\.gguf$/i;

/** Canonical digest of drafter placement settings (-ngld, -devd, draft KV types), path excluded. */
export function hashDraftSettings(settings: ReadonlyArray<readonly [string, string]>): string {
  const canonical = settings.map(([flag, value]) => `${flag}=${value}`).sort();
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

const AXIS_STRIP_VALUE_FLAGS: Record<StrixComparisonAxis, ReadonlySet<string>> = {
  backend: new Set(["-dev", "--device"]),
  quant: new Set(["-m", "--model"]),
  kv: new Set(["-ctk", "--cache-type-k", "-ctv", "--cache-type-v"]),
  cache: new Set(["--cache-ram", "--ctx-checkpoints", "--checkpoint-min-step"]),
  speculation: new Set([
    "--spec-type", "--spec-draft-n-max", "-md", "--model-draft",
    "-ngld", "--n-gpu-layers-draft", "--draft-max", "--draft-min", "--draft-p-min",
  ]),
  runtime: new Set(),
  parallelism: new Set(["-np", "--parallel"]),
};

const AXIS_STRIP_BOOL_FLAGS: Partial<Record<StrixComparisonAxis, ReadonlySet<string>>> = {
  cache: new Set(["--cache-idle-slots", "--no-cache-idle-slots"]),
};

/**
 * Hash a llama-server argv with only the flags permitted for `axis` removed, so unrelated flags
 * (such as `-t` during a `parallelism` comparison) cannot change silently inside `serverArgsSha256`.
 */
export function hashServerArgsForAxis(argv: readonly string[], axis: StrixComparisonAxis): string {
  const valueFlags = AXIS_STRIP_VALUE_FLAGS[axis];
  const boolFlags = AXIS_STRIP_BOOL_FLAGS[axis];
  const stripBinary = axis === "backend" || axis === "runtime";
  const filtered: string[] = [];
  for (let i = stripBinary ? 1 : 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    const eq = token.indexOf("=");
    const name = eq > 0 ? token.slice(0, eq) : token;
    if (boolFlags?.has(name)) continue;
    if (valueFlags.has(name)) {
      if (eq < 0 && i + 1 < argv.length) i += 1;
      continue;
    }
    if (axis === "speculation" && name.startsWith("--spec-ngram-")) {
      if (eq < 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) i += 1;
      continue;
    }
    filtered.push(token);
  }
  return createHash("sha256").update(JSON.stringify(filtered)).digest("hex");
}

export interface SpeculationSnapshot {
  draftTokens: number;
  acceptedTokens: number;
  verificationSteps: number;
}

export interface SpeculationDelta extends SpeculationSnapshot {
  acceptanceRate: number | null;
}

export interface StrixServerRequestResult {
  ok: boolean;
  oraclePass: boolean;
  ttftMs: number | null;
  totalMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  promptTokensPerSecond: number | null;
  predictedTokensPerSecond: number | null;
  cachedPromptTokens: number | null;
  outputSha256: string | null;
  finishReason: string | null;
  errorClass: string | null;
}

export interface StrixServerBatch {
  fixtureId: string;
  taskType: StrixServerTaskType;
  concurrency: number;
  repetition: number;
  wallMs: number;
  speculation: SpeculationDelta | null;
  requests: StrixServerRequestResult[];
}

export interface StrixServerSummary {
  fixtureId: string;
  taskType: StrixServerTaskType;
  concurrency: number;
  batches: number;
  requests: number;
  successfulRequests: number;
  oraclePasses: number;
  successRate: number;
  oraclePassRate: number;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  p50TotalMs: number | null;
  p95TotalMs: number | null;
  aggregateTokensPerSecond: number | null;
  usefulCompletionsPerMinute: number;
  promptTokensPerSecond: number | null;
  predictedTokensPerSecond: number | null;
  cacheHitRate: number | null;
  acceptanceRate: number | null;
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._+:/-]*$/;
const FIXTURE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
const TASK_TYPES = new Set<StrixServerTaskType>(["code", "prose", "reasoning", "json", "tool"]);
const REQUEST_FIELDS = new Set(["messages", "tools", "tool_choice", "response_format"]);

function requiredValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function positiveInteger(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${flag} must be a positive integer`);
  return value;
}

function parseUrl(raw: string, flag: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${flag} must be an absolute HTTP(S) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${flag} must use HTTP(S)`);
  if (url.username || url.password || url.search || url.hash) throw new Error(`${flag} must not contain credentials, query, or fragment`);
  return url.toString().replace(/\/$/, "");
}

function defaultMetricsUrl(baseUrl: string): string | null {
  const url = new URL(baseUrl);
  if (!url.hostname.match(/^(127\.0\.0\.1|localhost|::1)$/)) return null;
  url.pathname = "/metrics";
  return url.toString();
}

export function parseStrixServerBenchmarkArgs(argv: string[]): StrixServerBenchmarkPlan {
  let baseUrl: string | null = null;
  let metricsUrl: string | null | undefined;
  let model: string | null = null;
  let fixturesPath: string | null = null;
  let provenancePath: string | null = null;
  let outPrefix: string | null = null;
  let concurrency = [1, 2, 4, 8];
  let repetitions = 3;
  let maxTokens = 128;
  let timeoutMs = 300_000;
  let apiKeyEnv: string | null = null;
  let cachePrompt: boolean | undefined;

  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    const next = (): string => {
      const value = requiredValue(argv, index, flag);
      index++;
      return value;
    };
    if (flag === "--base-url") baseUrl = parseUrl(next(), flag);
    else if (flag === "--metrics-url") metricsUrl = next() === "none" ? null : parseUrl(argv[index]!, flag);
    else if (flag === "--model") model = next();
    else if (flag === "--fixtures") fixturesPath = next();
    else if (flag === "--provenance") provenancePath = next();
    else if (flag === "--out") outPrefix = next();
    else if (flag === "--concurrency") {
      concurrency = [...new Set(next().split(",").map((value) => positiveInteger(value.trim(), flag)))].sort((a, b) => a - b);
    } else if (flag === "--repetitions") repetitions = positiveInteger(next(), flag);
    else if (flag === "--max-tokens") maxTokens = positiveInteger(next(), flag);
    else if (flag === "--timeout-ms") timeoutMs = positiveInteger(next(), flag);
    else if (flag === "--api-key-env") {
      apiKeyEnv = next();
      if (!ENV_RE.test(apiKeyEnv)) throw new Error("--api-key-env must name an uppercase environment variable");
    } else if (flag === "--cache-prompt") {
      const raw = next();
      if (raw !== "true" && raw !== "false") throw new Error("--cache-prompt must be true or false");
      cachePrompt = raw === "true";
    } else throw new Error(`unrecognized argument: ${flag}`);
  }

  if (baseUrl === null) throw new Error("--base-url is required");
  if (model === null || !MODEL_RE.test(model)) throw new Error("--model is required and must be a safe model identifier");
  if (fixturesPath === null || fixturesPath.trim() === "") throw new Error("--fixtures is required");
  if (provenancePath === null || provenancePath.trim() === "") throw new Error("--provenance is required");
  if (outPrefix === null || outPrefix.trim() === "") throw new Error("--out is required");
  return {
    baseUrl,
    metricsUrl: metricsUrl === undefined ? defaultMetricsUrl(baseUrl) : metricsUrl,
    model,
    fixturesPath,
    provenancePath,
    outPrefix,
    concurrency,
    repetitions,
    maxTokens,
    timeoutMs,
    apiKeyEnv,
    ...(cachePrompt === undefined ? {} : { cachePrompt }),
  };
}

function requiredString(record: JsonObject, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`provenance.${key} must be a non-empty string`);
  return value;
}

export function validateServerProvenance(value: unknown): StrixServerProvenance {
  const record = object(value, "provenance");
  if (record["schemaVersion"] !== 1) throw new Error("provenance.schemaVersion must be 1");
  const hashFields = ["modelArtifactSha256", "runtimeBinarySha256", "serverArgsSha256"] as const;
  for (const field of hashFields) {
    if (!/^[a-f0-9]{64}$/.test(requiredString(record, field))) throw new Error(`provenance.${field} must be a lowercase SHA-256`);
  }
  const runtimeCommit = requiredString(record, "runtimeCommit");
  if (!/^[a-f0-9]{40}$/.test(runtimeCommit)) throw new Error("provenance.runtimeCommit must be a full Git revision");
  const backend = record["backend"];
  if (backend !== "vulkan" && backend !== "hip") throw new Error("provenance.backend must be vulkan or hip");
  const flashAttention = record["flashAttention"];
  if (flashAttention !== "on" && flashAttention !== "off" && flashAttention !== "auto") throw new Error("provenance.flashAttention is invalid");
  const nullableString = (key: string): string | null => {
    const item = record[key];
    if (item === null) return null;
    if (typeof item !== "string" || item.length === 0) throw new Error(`provenance.${key} must be a string or null`);
    return item;
  };
  const positive = (key: string): number => {
    const item = record[key];
    if (!Number.isInteger(item) || (item as number) <= 0) throw new Error(`provenance.${key} must be a positive integer`);
    return item as number;
  };
  const nonNegative = (key: string): number => {
    const item = record[key];
    if (!Number.isInteger(item) || (item as number) < 0) throw new Error(`provenance.${key} must be a non-negative integer`);
    return item as number;
  };
  const cacheRamMiB = record["cacheRamMiB"];
  if (!Number.isInteger(cacheRamMiB) || (cacheRamMiB as number) < -1) {
    throw new Error("provenance.cacheRamMiB must be -1 or a non-negative integer");
  }
  const draftDepth = record["draftDepth"];
  if (draftDepth !== null && (!Number.isInteger(draftDepth) || (draftDepth as number) <= 0)) throw new Error("provenance.draftDepth must be null or a positive integer");
  const cacheIdleSlots = record["cacheIdleSlots"];
  if (cacheIdleSlots !== "on" && cacheIdleSlots !== "off") throw new Error("provenance.cacheIdleSlots must be on or off");
  const serverArgsInvariantSha256 = record["serverArgsInvariantSha256"];
  if (serverArgsInvariantSha256 !== undefined &&
      (typeof serverArgsInvariantSha256 !== "string" || !/^[a-f0-9]{64}$/.test(serverArgsInvariantSha256))) {
    throw new Error("provenance.serverArgsInvariantSha256 must be a lowercase SHA-256 when present");
  }
  const rawAxisInvariants = record["serverArgsAxisInvariants"];
  let serverArgsAxisInvariants: Partial<Record<StrixComparisonAxis, string>> | undefined;
  if (rawAxisInvariants !== undefined) {
    const mapObj = object(rawAxisInvariants, "provenance.serverArgsAxisInvariants");
    serverArgsAxisInvariants = {};
    for (const [k, val] of Object.entries(mapObj)) {
      if (!STRIX_COMPARISON_AXIS_SET.has(k)) {
        throw new Error(`provenance.serverArgsAxisInvariants contains unknown axis: ${k}`);
      }
      if (typeof val !== "string" || !/^[a-f0-9]{64}$/.test(val)) {
        throw new Error(`provenance.serverArgsAxisInvariants.${k} must be a lowercase SHA-256`);
      }
      serverArgsAxisInvariants[k as StrixComparisonAxis] = val;
    }
  }
  const runtimeBundleSha256 = record["runtimeBundleSha256"];
  if (runtimeBundleSha256 !== undefined &&
      (typeof runtimeBundleSha256 !== "string" || !/^[a-f0-9]{64}$/.test(runtimeBundleSha256))) {
    throw new Error("provenance.runtimeBundleSha256 must be a lowercase SHA-256 when present");
  }
  if (!KNOWN_SPECULATION.has(String(record["speculation"]))) {
    throw new Error(`provenance.speculation must be one of ${[...KNOWN_SPECULATION].join(", ")}`);
  }
  const draftArtifactSha256 = record["draftArtifactSha256"];
  const draftSettingsSha256 = record["draftSettingsSha256"];
  if ((draftArtifactSha256 === undefined) !== (draftSettingsSha256 === undefined)) {
    throw new Error("provenance.draftArtifactSha256 and draftSettingsSha256 must be present together");
  }
  const speculationThresholdsSha256 = record["speculationThresholdsSha256"];
  if (speculationThresholdsSha256 !== undefined &&
      (typeof speculationThresholdsSha256 !== "string" || !/^[a-f0-9]{64}$/.test(speculationThresholdsSha256))) {
    throw new Error("provenance.speculationThresholdsSha256 must be a lowercase SHA-256 when present");
  }
  if (draftSettingsSha256 !== undefined && (typeof draftSettingsSha256 !== "string" || !/^[a-f0-9]{64}$/.test(draftSettingsSha256))) {
    throw new Error("provenance.draftSettingsSha256 must be a lowercase SHA-256 when present");
  }
  const externalDrafter = EXTERNAL_DRAFTER_SPECULATION.has(String(record["speculation"]));
  if (draftArtifactSha256 !== undefined) {
    if (typeof draftArtifactSha256 !== "string" || !/^[a-f0-9]{64}$/.test(draftArtifactSha256)) {
      throw new Error("provenance.draftArtifactSha256 must be a lowercase SHA-256 when present");
    }
    if (!externalDrafter || draftDepth === null) {
      throw new Error("provenance.draftArtifactSha256 requires an enabled speculative arm with a separate drafter");
    }
  } else if (externalDrafter) {
    throw new Error(`provenance.draftArtifactSha256 is required for ${String(record["speculation"])}`);
  }
  return {
    schemaVersion: 1,
    modelArtifactSha256: requiredString(record, "modelArtifactSha256"),
    runtimeCommit,
    runtimeBinarySha256: requiredString(record, "runtimeBinarySha256"),
    ...(runtimeBundleSha256 === undefined ? {} : { runtimeBundleSha256 }),
    serverArgsSha256: requiredString(record, "serverArgsSha256"),
    ...(serverArgsInvariantSha256 === undefined ? {} : { serverArgsInvariantSha256 }),
    ...(serverArgsAxisInvariants === undefined ? {} : { serverArgsAxisInvariants }),
    backend,
    quant: requiredString(record, "quant"),
    kernel: requiredString(record, "kernel"),
    mesaVersion: nullableString("mesaVersion"),
    rocmVersion: nullableString("rocmVersion"),
    contextSize: positive("contextSize"),
    kvTypeK: requiredString(record, "kvTypeK"),
    kvTypeV: requiredString(record, "kvTypeV"),
    flashAttention,
    batch: positive("batch"),
    ubatch: positive("ubatch"),
    parallelism: positive("parallelism"),
    speculation: requiredString(record, "speculation"),
    draftDepth: draftDepth as number | null,
    ...(draftArtifactSha256 === undefined ? {} : {
      draftArtifactSha256: draftArtifactSha256 as string,
      draftSettingsSha256: draftSettingsSha256 as string,
    }),
    ...(speculationThresholdsSha256 === undefined ? {} : { speculationThresholdsSha256: speculationThresholdsSha256 as string }),
    cacheRamMiB: cacheRamMiB as number,
    contextCheckpoints: nonNegative("contextCheckpoints"),
    checkpointMinStep: nonNegative("checkpointMinStep"),
    cacheIdleSlots,
  };
}

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as JsonObject;
}

function primitiveRecord(value: unknown, label: string): Record<string, string | number | boolean | null> {
  const parsed = object(value, label);
  for (const [key, item] of Object.entries(parsed)) {
    if (item !== null && !["string", "number", "boolean"].includes(typeof item)) {
      throw new Error(`${label}.${key} must be a JSON primitive`);
    }
  }
  return parsed as Record<string, string | number | boolean | null>;
}

function parseOracle(value: unknown, label: string): StrixServerOracle {
  const oracle = object(value, label);
  if (oracle["kind"] === "exact" && typeof oracle["value"] === "string") return { kind: "exact", value: oracle["value"] };
  if (oracle["kind"] === "contains_all" && Array.isArray(oracle["values"]) && oracle["values"].every((item) => typeof item === "string" && item.length > 0)) {
    return { kind: "contains_all", values: oracle["values"] as string[] };
  }
  if (oracle["kind"] === "json_fields") return { kind: "json_fields", fields: primitiveRecord(oracle["fields"], `${label}.fields`) };
  if (oracle["kind"] === "tool_name" && typeof oracle["name"] === "string" && FIXTURE_ID_RE.test(oracle["name"])) {
    return { kind: "tool_name", name: oracle["name"] };
  }
  throw new Error(`${label} has an unsupported oracle`);
}

export function validateServerFixtures(value: unknown): StrixServerFixture[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("fixture file must be a non-empty array");
  const ids = new Set<string>();
  return value.map((item, index) => {
    const fixture = object(item, `fixture[${index}]`);
    const id = fixture["id"];
    const taskType = fixture["taskType"];
    if (typeof id !== "string" || !FIXTURE_ID_RE.test(id)) throw new Error(`fixture id is unsafe at index ${index}`);
    if (ids.has(id)) throw new Error(`duplicate fixture id: ${id}`);
    ids.add(id);
    if (typeof taskType !== "string" || !TASK_TYPES.has(taskType as StrixServerTaskType)) throw new Error(`fixture ${id} has invalid taskType`);
    const request = object(fixture["request"], `fixture ${id}.request`);
    for (const key of Object.keys(request)) {
      if (!REQUEST_FIELDS.has(key)) throw new Error(`fixture ${id} request field is not allowed: ${key}`);
    }
    if (!Array.isArray(request["messages"]) || request["messages"].length === 0) throw new Error(`fixture ${id} needs messages`);
    const messages = request["messages"].map((message, messageIndex) => {
      const parsed = object(message, `fixture ${id}.messages[${messageIndex}]`);
      if (!["system", "user", "assistant"].includes(String(parsed["role"])) || typeof parsed["content"] !== "string") {
        throw new Error(`fixture ${id} has an invalid message`);
      }
      return parsed as { role: "system" | "user" | "assistant"; content: string };
    });
    return {
      id,
      taskType: taskType as StrixServerTaskType,
      request: {
        messages,
        ...(Array.isArray(request["tools"]) ? { tools: request["tools"] } : {}),
        ...(request["tool_choice"] !== undefined ? { tool_choice: request["tool_choice"] } : {}),
        ...(request["response_format"] !== undefined ? { response_format: request["response_format"] } : {}),
      },
      oracle: parseOracle(fixture["oracle"], `fixture ${id}.oracle`),
    };
  });
}

export function evaluateServerOutput(
  oracle: StrixServerOracle,
  output: { content: string; toolNames: string[] }
): boolean {
  if (oracle.kind === "exact") return output.content.trim() === oracle.value;
  if (oracle.kind === "contains_all") return oracle.values.every((value) => output.content.includes(value));
  if (oracle.kind === "tool_name") return output.toolNames.includes(oracle.name);
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.content);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  return Object.entries(oracle.fields).every(([key, value]) => Object.is((parsed as JsonObject)[key], value));
}

function counter(text: string, name: string): number {
  let total = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith(name)) continue;
    const match = line.match(/(?:\{[^}]*\})?\s+(-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)$/i);
    if (match !== null) total += Number(match[1]);
  }
  return total;
}

export function parsePrometheusSpeculation(text: string): SpeculationSnapshot {
  return {
    draftTokens: counter(text, "llamacpp:spec_decode_num_draft_tokens_total"),
    acceptedTokens: counter(text, "llamacpp:spec_decode_num_accepted_tokens_total"),
    verificationSteps: counter(text, "llamacpp:spec_decode_num_drafts_total"),
  };
}

export function speculationDelta(before: SpeculationSnapshot, after: SpeculationSnapshot): SpeculationDelta {
  const draftTokens = Math.max(0, after.draftTokens - before.draftTokens);
  const acceptedTokens = Math.max(0, after.acceptedTokens - before.acceptedTokens);
  const verificationSteps = Math.max(0, after.verificationSteps - before.verificationSteps);
  return {
    draftTokens,
    acceptedTokens,
    verificationSteps,
    acceptanceRate: draftTokens > 0 ? acceptedTokens / draftTokens : null,
  };
}

export function outputSha256(content: string, toolNames: string[]): string {
  return createHash("sha256").update(JSON.stringify({ content, toolNames })).digest("hex");
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]!;
}

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function aggregateServerBatches(batches: StrixServerBatch[]): StrixServerSummary[] {
  const groups = new Map<string, StrixServerBatch[]>();
  for (const batch of batches) {
    const key = `${batch.fixtureId}\u0000${batch.taskType}\u0000${batch.concurrency}`;
    groups.set(key, [...(groups.get(key) ?? []), batch]);
  }
  return [...groups.values()].map((group) => {
    const first = group[0]!;
    const requests = group.flatMap((batch) => batch.requests);
    const successful = requests.filter((request) => request.ok);
    const passed = requests.filter((request) => request.oraclePass);
    const ttfts = successful.flatMap((request) => request.ttftMs === null ? [] : [request.ttftMs]);
    const totals = successful.map((request) => request.totalMs);
    const completionTokens = successful.reduce((sum, request) => sum + (request.completionTokens ?? 0), 0);
    const wallMs = group.reduce((sum, batch) => sum + batch.wallMs, 0);
    const promptRates = successful.flatMap((request) => request.promptTokensPerSecond === null ? [] : [request.promptTokensPerSecond]);
    const predictedRates = successful.flatMap((request) => request.predictedTokensPerSecond === null ? [] : [request.predictedTokensPerSecond]);
    const cacheKnown = successful.filter((request) => request.cachedPromptTokens !== null);
    const specDraft = group.reduce((sum, batch) => sum + (batch.speculation?.draftTokens ?? 0), 0);
    const specAccepted = group.reduce((sum, batch) => sum + (batch.speculation?.acceptedTokens ?? 0), 0);
    return {
      fixtureId: first.fixtureId,
      taskType: first.taskType,
      concurrency: first.concurrency,
      batches: group.length,
      requests: requests.length,
      successfulRequests: successful.length,
      oraclePasses: passed.length,
      successRate: requests.length === 0 ? 0 : successful.length / requests.length,
      oraclePassRate: requests.length === 0 ? 0 : passed.length / requests.length,
      p50TtftMs: percentile(ttfts, 0.5),
      p95TtftMs: percentile(ttfts, 0.95),
      p50TotalMs: percentile(totals, 0.5),
      p95TotalMs: percentile(totals, 0.95),
      aggregateTokensPerSecond: wallMs > 0 ? completionTokens / (wallMs / 1000) : null,
      usefulCompletionsPerMinute: wallMs > 0 ? passed.length / (wallMs / 60_000) : 0,
      promptTokensPerSecond: mean(promptRates),
      predictedTokensPerSecond: mean(predictedRates),
      cacheHitRate: cacheKnown.length === 0 ? null : cacheKnown.filter((request) => (request.cachedPromptTokens ?? 0) > 0).length / cacheKnown.length,
      acceptanceRate: specDraft > 0 ? specAccepted / specDraft : null,
    };
  }).sort((left, right) => left.fixtureId.localeCompare(right.fixtureId) || left.concurrency - right.concurrency);
}

function format(value: number | null, digits = 1): string {
  return value === null ? "n/a" : value.toFixed(digits);
}

export function renderStrixServerMarkdown(input: {
  model: string;
  startedAt: string;
  endpointOrigin: string;
  fixtureSha256: string;
  summaries: StrixServerSummary[];
  limits: string[];
}): string {
  const lines = [
    `# Strix server benchmark — ${input.model}`,
    "",
    `Started: ${input.startedAt}`,
    `Endpoint origin: ${input.endpointOrigin}`,
    `Fixture SHA-256: \`${input.fixtureSha256}\``,
    "",
    "| Fixture | Type | N | Success | Oracle | PP tok/s | TG tok/s | p95 TTFT ms | Aggregate tok/s | Useful/min | Cache hit | Spec accept |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const row of input.summaries) {
    lines.push(`| ${row.fixtureId} | ${row.taskType} | ${row.concurrency} | ${format(row.successRate * 100)}% | ${format(row.oraclePassRate * 100)}% | ${format(row.promptTokensPerSecond)} | ${format(row.predictedTokensPerSecond)} | ${format(row.p95TtftMs, 0)} | ${format(row.aggregateTokensPerSecond)} | ${format(row.usefulCompletionsPerMinute)} | ${row.cacheHitRate === null ? "n/a" : `${format(row.cacheHitRate * 100)}%`} | ${row.acceptanceRate === null ? "n/a" : `${format(row.acceptanceRate * 100)}%`} |`);
  }
  lines.push("", "## Measurement limits", "", ...input.limits.map((limit) => `- ${limit}`));
  return `${lines.join("\n")}\n`;
}
