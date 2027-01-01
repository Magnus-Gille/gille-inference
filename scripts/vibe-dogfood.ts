import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  realpathSync,
  type Dirent,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_MODEL = "muse-glimmer-1.5-30b-thinkingless";
export const DEFAULT_MAX_TURNS = 50;
export const DEFAULT_VIBE_BIN = "vibe";
export const MIN_MAX_TURNS = 1;
export const MAX_MAX_TURNS = 200;
export const DEFAULT_MAX_RETRIES = 3;
export const MIN_MAX_RETRIES = 0;
export const MAX_MAX_RETRIES = 10;

/** Prompt sent with `--resume <id>` when retrying after a transient gateway failure (INFER-781). */
export const RESUME_PROMPT =
  "Continue from where you left off after the transient gateway retry.";

/** Qualified models eligible for `--model auto`, in preference order (INFER-775). */
export const QUALIFIED_AUTO_MODELS = [
  "muse-glimmer-1.5-30b-thinkingless",
  "qwen4-35b-a3b-loom",
] as const;

export type QualifiedAutoModel = (typeof QUALIFIED_AUTO_MODELS)[number];

/** Model-aware default turn bound; explicit `--max-turns` always wins. */
export function defaultMaxTurnsForModel(model: string): number {
  switch (model) {
    case "muse-glimmer-1.5-30b-thinkingless":
    case "muse-glimmer-1.5-30b-thinkingless-loom":
      return 45;
    case "qwen4-35b-a3b-loom":
      return 60;
    default:
      return DEFAULT_MAX_TURNS;
  }
}

export interface ResolveAutoModelOptions {
  gatewayUrl?: string | null;
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface GatewayModelEntry {
  key?: unknown;
  id?: unknown;
  loaded?: unknown;
  state?: unknown;
}

function isLoadedModel(entry: GatewayModelEntry): boolean {
  return entry.loaded === true || entry.state === "loaded" || entry.state === "resident";
}

function buildGatewayModelsUrl(rawGatewayUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawGatewayUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/v1" || pathname.endsWith("/v1")) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  }
  parsed.pathname = `${pathname}/models`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/**
 * Resident-aware `--model auto` resolution (INFER-775). Queries `${gatewayUrl}/models`
 * (normalizing optional trailing `/v1`, stripping query/fragment, requiring http/https)
 * with a short bounded timeout and returns the first qualified model that is
 * currently loaded, in preference order. Any failure — missing/invalid gateway URL,
 * network error, non-200 status, malformed JSON, or an idle GPU — falls back
 * to DEFAULT_MODEL without throwing.
 */
export async function resolveAutoModel(options: ResolveAutoModelOptions = {}): Promise<string> {
  const gatewayUrl = typeof options.gatewayUrl === "string" ? options.gatewayUrl.trim() : "";
  if (gatewayUrl === "") return DEFAULT_MODEL;
  const modelsUrl = buildGatewayModelsUrl(gatewayUrl);
  if (modelsUrl === null) return DEFAULT_MODEL;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 3000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return DEFAULT_MODEL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    const trimmedKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
    if (trimmedKey !== "") {
      headers.Authorization = `Bearer ${trimmedKey}`;
    }
    const response = await fetchImpl(modelsUrl, {
      headers,
      signal: controller.signal,
    });
    if (typeof response.status === "number" && response.status !== 200) return DEFAULT_MODEL;
    if (typeof response.status !== "number" && response.ok === false) return DEFAULT_MODEL;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return DEFAULT_MODEL;
    }
    if (!isRecord(body) || !Array.isArray(body.models)) return DEFAULT_MODEL;
    const entries: GatewayModelEntry[] = [];
    for (const candidate of body.models) {
      if (isRecord(candidate)) entries.push(candidate as GatewayModelEntry);
    }
    for (const qualified of QUALIFIED_AUTO_MODELS) {
      const match = entries.find(
        (entry) => (entry.key === qualified || entry.id === qualified) && isLoadedModel(entry),
      );
      if (match !== undefined) return qualified;
    }
    return DEFAULT_MODEL;
  } catch {
    return DEFAULT_MODEL;
  } finally {
    clearTimeout(timer);
  }
}

export interface ResolveM5ApiKeyOptions {
  env?: Record<string, string | undefined>;
  platform?: string;
  spawnImpl?: (
    command: string,
    args: string[],
    options: { timeout: number; encoding: "utf8" },
  ) => { stdout?: unknown; status?: number | null; error?: unknown };
}

/**
 * Resolve the owner M5 API key (INFER-775). `M5_API_KEY` in the environment
 * wins. On macOS only, fall back to the Keychain entry for the gateway owner.
 * The key is never logged and never placed in argv; callers pass it only via
 * the child process environment. Returns null when unavailable.
 */
export function resolveM5ApiKey(options: ResolveM5ApiKeyOptions = {}): string | null {
  const env = options.env ?? process.env;
  const fromEnv = typeof env.M5_API_KEY === "string" ? env.M5_API_KEY.trim() : "";
  if (fromEnv !== "") return fromEnv;
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;
  const service =
    typeof env.GILLE_KEYCHAIN_SERVICE === "string" && env.GILLE_KEYCHAIN_SERVICE.trim() !== ""
      ? env.GILLE_KEYCHAIN_SERVICE.trim()
      : "gille-inference";
  const account =
    typeof env.GILLE_KEYCHAIN_ACCOUNT === "string" && env.GILLE_KEYCHAIN_ACCOUNT.trim() !== ""
      ? env.GILLE_KEYCHAIN_ACCOUNT.trim()
      : "gateway-owner";
  const spawnImpl =
    options.spawnImpl ??
    (spawnSync as unknown as NonNullable<ResolveM5ApiKeyOptions["spawnImpl"]>);
  try {
    const result = spawnImpl(
      "security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { timeout: 5000, encoding: "utf8" },
    );
    if (result.error || result.status !== 0) return null;
    const stdout =
      typeof result.stdout === "string"
        ? result.stdout
        : result.stdout && typeof (result.stdout as { toString?: unknown }).toString === "function"
          ? String(result.stdout)
          : "";
    const trimmed = stdout.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

const OWNER_CLIENT_LABEL_RE = /^[A-Za-z0-9._:@/-]{1,64}$/;

/** Sanitize a project slug into the gateway's bounded `X-M5-Client` alphabet (INFER-780). */
export function sanitizeClientLabel(value: string): string | null {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._:@/-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return cleaned.length > 0 && OWNER_CLIENT_LABEL_RE.test(cleaned) ? cleaned : null;
}

/** Extract the canonical repository slug from a git remote URL (HTTPS, SSH, SCP-style, or path). */
export function parseRepoNameFromRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  let pathPart = trimmed;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname.replace(/\/+$/, "");
    } catch {
      return null;
    }
    if (pathPart.length === 0) return null;
  } else if (/^[^/]+:/.test(trimmed) && !/^[A-Za-z]:\\/.test(trimmed)) {
    pathPart = trimmed.slice(trimmed.indexOf(":") + 1).replace(/\/+$/, "");
  }
  const slashIdx = pathPart.lastIndexOf("/");
  const segment = (slashIdx >= 0 ? pathPart.slice(slashIdx + 1) : pathPart).replace(/\.git$/i, "");
  return sanitizeClientLabel(segment);
}

function cleanGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  delete cleaned.GIT_DIR;
  delete cleaned.GIT_WORK_TREE;
  delete cleaned.GIT_INDEX_FILE;
  delete cleaned.GIT_COMMON_DIR;
  return cleaned;
}

function runGitCapture(args: string[], cwd: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const res = spawnSync("git", args, {
      cwd,
      env: cleanGitEnv(env),
      encoding: "utf8",
      maxBuffer: 4096,
      timeout: 1_000,
      killSignal: "SIGTERM",
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
    const trimmed = res.stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the canonical `M5_CLIENT` / `X-M5-Client` project label for a vibe dogfood run (INFER-780).
 * Precedence: `M5_CLIENT` env var → `remote.origin.url` repo slug → `git rev-parse --git-common-dir`
 * canonical repo directory (correctly collapsing `<repo>-worktrees/<branch>` to `<repo>`).
 */
export function resolveVibeClientLabel(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (typeof env.M5_CLIENT === "string") {
    const fromEnv = sanitizeClientLabel(env.M5_CLIENT);
    if (fromEnv !== null) return fromEnv;
  }
  const remoteUrl = runGitCapture(["config", "--get", "remote.origin.url"], dir, env);
  if (remoteUrl !== null) {
    const fromRemote = parseRepoNameFromRemoteUrl(remoteUrl);
    if (fromRemote !== null) return fromRemote;
  }
  const commonDir = runGitCapture(["rev-parse", "--git-common-dir"], dir, env);
  if (commonDir !== null) {
    const resolved = path.resolve(dir, commonDir);
    const base = path.basename(resolved);
    const candidate = base === ".git" ? path.basename(path.dirname(resolved)) : base.replace(/\.git$/i, "");
    return sanitizeClientLabel(candidate);
  }
  return null;
}

export interface VibeDogfoodOptions {
  branch: string;
  worktree: string;
  model: string;
  maxTurns: number;
  /** Whether `--max-turns` was explicitly passed (vs. the model-aware default). */
  maxTurnsExplicit: boolean;
  /** Inline prompt text, or null when --prompt-file was used. */
  prompt: string | null;
  /** Path to a prompt file, or null when --prompt was used. */
  promptFile: string | null;
  vibeBin: string;
  dryRun: boolean;
  /** Gateway URL for `--model auto` residency checks, or null to use M5_GATEWAY_URL. */
  gatewayUrl: string | null;
  /** Use `--output streaming` and format turn progress from the NDJSON stream. */
  streamProgress: boolean;
  /** Bounded automatic retries on transient gateway 503/429 failures (INFER-781). */
  maxRetries: number;
  /** Optional `--thinking off|on` passthrough to vibe, or null to omit. */
  thinking: "off" | "on" | null;
}

export interface VibeCommandOptions {
  model: string;
  maxTurns: number;
  prompt: string;
  /** When true, use `--output streaming` instead of `--output text`. */
  streamProgress?: boolean;
  /** When "off" or "on", pass `--thinking <value>` through to vibe (INFER-781). */
  thinking?: "off" | "on" | null;
  /** When a non-empty session id, resume it with `--resume <id>` instead of the original prompt. */
  resumeSessionId?: string | null;
}

export interface VibeSessionSummary {
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Percentage of input tokens served from cache, 0-100, rounded to 2 decimals. */
  cacheHitPct: number;
}

const USAGE = `Usage: npx tsx scripts/vibe-dogfood.ts --branch <name> --worktree <path> (--prompt <text> | --prompt-file <path>) [options]

Runs a bounded mistral-vibe dogfooding task in an isolated git worktree
created from origin/main. M5_API_KEY is read from the environment, passed
only through the child process environment, and never printed or placed
in argv.

Options:
  --branch <name>       Branch to create/use in the worktree (required)
  --worktree <path>     Worktree directory (required)
  --model <alias>       Model alias, or "auto" to pick a resident qualified model
                        (default: ${DEFAULT_MODEL}; "auto" falls back to ${DEFAULT_MODEL} when idle)
  --max-turns <n>       Turn bound, integer ${MIN_MAX_TURNS}..${MAX_MAX_TURNS}
                        (default: model-aware, see defaultMaxTurnsForModel)
  --gateway-url <url>   Gateway URL for --model auto (default: $M5_GATEWAY_URL)
  --stream-progress     Use --output streaming and print one numbered line per step
  --prompt <text>       Prompt text (required unless --prompt-file is given)
  --prompt-file <path>  File containing the prompt (required unless --prompt is given)
  --vibe-bin <path>     vibe executable (default: ${DEFAULT_VIBE_BIN})
  --max-retries <n>     Automatic retries on transient gateway 503/429 failures,
                        integer ${MIN_MAX_RETRIES}..${MAX_MAX_RETRIES} (default: ${DEFAULT_MAX_RETRIES})
  --thinking <off|on>   Pass --thinking off|on through to vibe (default: unset)
  --dry-run             Print the planned worktree and vibe argv, then exit 0
  -h, --help            Show this help`;

function fail(message: string): never {
  throw new Error(message);
}

function takeValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    fail(`${flag} requires a value`);
  }
  return value;
}

function requireNonEmpty(value: string, flag: string): string {
  if (value.trim() === "") fail(`${flag} must not be empty`);
  return value;
}

function parseMaxTurns(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) {
    fail(`--max-turns must be an integer from ${MIN_MAX_TURNS} to ${MAX_MAX_TURNS}, got ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_MAX_TURNS || value > MAX_MAX_TURNS) {
    fail(`--max-turns must be an integer from ${MIN_MAX_TURNS} to ${MAX_MAX_TURNS}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseMaxRetries(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) {
    fail(`--max-retries must be an integer from ${MIN_MAX_RETRIES} to ${MAX_MAX_RETRIES}, got ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_MAX_RETRIES || value > MAX_MAX_RETRIES) {
    fail(`--max-retries must be an integer from ${MIN_MAX_RETRIES} to ${MAX_MAX_RETRIES}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseThinking(raw: string): "off" | "on" {
  if (raw !== "off" && raw !== "on") {
    fail(`--thinking must be "off" or "on", got ${JSON.stringify(raw)}`);
  }
  return raw;
}

export function parseVibeDogfoodArgs(argv: string[]): VibeDogfoodOptions {
  let branch: string | null = null;
  let worktree: string | null = null;
  let model = DEFAULT_MODEL;
  let maxTurnsValue: number | null = null;
  let maxTurnsExplicit = false;
  let prompt: string | null = null;
  let promptFile: string | null = null;
  let vibeBin = DEFAULT_VIBE_BIN;
  let dryRun = false;
  let gatewayUrl: string | null = null;
  let streamProgress = false;
  let maxRetries = DEFAULT_MAX_RETRIES;
  let thinking: "off" | "on" | null = null;
  const seen = new Set<string>();

  const markSeen = (flag: string): void => {
    if (seen.has(flag)) fail(`${flag} may only be specified once`);
    seen.add(flag);
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    // Support both `--flag value` and `--flag=value`.
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
    const valueFor = (name: string): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = takeValue(argv, index, name);
      index += 1;
      return value;
    };

    if (flag === "-h" || flag === "--help") {
      fail(USAGE);
    } else if (flag === "--dry-run") {
      if (inlineValue !== undefined) fail("--dry-run does not take a value");
      markSeen(flag);
      dryRun = true;
    } else if (flag === "--stream-progress") {
      if (inlineValue !== undefined) fail("--stream-progress does not take a value");
      markSeen(flag);
      streamProgress = true;
    } else if (flag === "--branch") {
      markSeen(flag);
      branch = requireNonEmpty(valueFor(flag), flag);
      if (branch.startsWith("-")) {
        fail("--branch must not start with '-' (flag injection guard)");
      }
      if (/\s/.test(branch)) fail("--branch must not contain whitespace");
    } else if (flag === "--worktree") {
      markSeen(flag);
      worktree = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--model") {
      markSeen(flag);
      model = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--gateway-url") {
      markSeen(flag);
      gatewayUrl = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--max-turns") {
      markSeen(flag);
      maxTurnsValue = parseMaxTurns(valueFor(flag));
      maxTurnsExplicit = true;
    } else if (flag === "--prompt") {
      markSeen(flag);
      prompt = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--prompt-file") {
      markSeen(flag);
      promptFile = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--vibe-bin") {
      markSeen(flag);
      vibeBin = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--max-retries") {
      markSeen(flag);
      maxRetries = parseMaxRetries(valueFor(flag));
    } else if (flag === "--thinking") {
      markSeen(flag);
      thinking = parseThinking(valueFor(flag));
    } else {
      fail(`Unknown option: ${arg}`);
    }
  }

  if (branch === null) fail("--branch is required");
  if (worktree === null) fail("--worktree is required");
  if (prompt !== null && promptFile !== null) {
    fail("--prompt and --prompt-file are mutually exclusive");
  }
  if (prompt === null && promptFile === null) {
    fail("one of --prompt or --prompt-file is required");
  }

  const maxTurns = maxTurnsExplicit ? maxTurnsValue! : defaultMaxTurnsForModel(model);
  return {
    branch,
    worktree,
    model,
    maxTurns,
    maxTurnsExplicit,
    prompt,
    promptFile,
    vibeBin,
    dryRun,
    gatewayUrl,
    streamProgress,
    maxRetries,
    thinking,
  };
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function buildVibeCommandArgs(opts: VibeCommandOptions): string[] {
  if (typeof opts.model !== "string" || opts.model.trim() === "") {
    fail("--model must be a non-empty string");
  }
  if (!Number.isInteger(opts.maxTurns) || opts.maxTurns < MIN_MAX_TURNS || opts.maxTurns > MAX_MAX_TURNS) {
    fail(`--max-turns must be an integer from ${MIN_MAX_TURNS} to ${MAX_MAX_TURNS}`);
  }
  if (typeof opts.prompt !== "string" || opts.prompt.trim() === "") {
    fail("prompt must be a non-empty string");
  }
  let resumeSessionId: string | null = null;
  if (typeof opts.resumeSessionId === "string" && opts.resumeSessionId.trim() !== "") {
    const trimmed = opts.resumeSessionId.trim();
    if (!SAFE_SESSION_ID_RE.test(trimmed)) {
      fail("resumeSessionId must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/ (no leading '-' or whitespace)");
    }
    resumeSessionId = trimmed;
  }
  // Deliberately no key/secret parameter: credentials travel only via the
  // child process environment (M5_API_KEY), never in argv.
  const args: string[] = [
    "--trust",
    "--agent",
    "auto-approve",
    "--model",
    opts.model,
    "--max-turns",
    String(opts.maxTurns),
  ];
  if (resumeSessionId !== null) {
    // `vibe --resume <id>` accepts `-p` (verified against `vibe --help`), so the
    // retry resumes the interrupted session with a fixed continuation prompt
    // instead of replaying the original one.
    args.push("--resume", resumeSessionId, "-p", RESUME_PROMPT);
  } else {
    args.push("-p", opts.prompt);
  }
  args.push("--output", opts.streamProgress ? "streaming" : "text");
  if (opts.thinking === "off" || opts.thinking === "on") {
    args.push("--thinking", opts.thinking);
  }
  return args;
}

export interface VibeStreamProgressState {
  /** Displayed events so far. vibe gives the whole prompt one turnId and no per-call marker, so its turns cannot be counted. */
  step: number;
  lastEntryId?: string;
}

const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]+/g;
const STREAM_SECRET_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]+|hs_[a-z]+_[A-Za-z0-9_-]{16,}|inv_[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{8,}|(?:M5_API_KEY|API_KEY|TOKEN|SECRET)\s*=\s*\S+)/gi;
const MAX_STREAM_LINE_CHARS = 262_144;

function sanitizeStreamSnippet(raw: string, redactSecrets: readonly string[] = [], maxLen = 120): string {
  let cleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  for (const secret of redactSecrets) {
    if (secret.length > 0 && cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }
  cleaned = cleaned.replace(STREAM_SECRET_RE, "[REDACTED]");
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/** `[step N]` moves with every new entry; an update of the entry shown last keeps its number. */
function stepLabel(state: VibeStreamProgressState, entryId: string | null): string {
  if (entryId === null || state.lastEntryId !== entryId) state.step += 1;
  state.lastEntryId = entryId ?? undefined;
  return `[step ${state.step}]`;
}

/**
 * Format one NDJSON line from `vibe --output streaming` into a concise 1-line
 * progress update (INFER-779 part 2). Returns null for non-displayable,
 * reasoning, user, or malformed lines, strips ANSI/control characters, and
 * scrubs secret-shaped tokens as well as any active secret values passed in.
 */
export function formatVibeStreamEvent(
  line: string,
  state: VibeStreamProgressState,
  redactSecrets: readonly string[] = [],
): string | null {
  const trimmed = line.trim();
  if (trimmed === "" || !trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const eventType = nonEmptyString(parsed.type);
  if (eventType === null) return null;
  const entryId = nonEmptyString(parsed.id);

  // Real vibe --output streaming tool execution events (`type: "effect"`).
  if (eventType === "effect") {
    const stateObj = isRecord(parsed.state) ? parsed.state : null;
    const detailObj = isRecord(parsed.detail) ? parsed.detail : null;
    const displayObj =
      (stateObj && isRecord(stateObj.display) ? stateObj.display : null) ??
      (detailObj && isRecord(detailObj.display) ? detailObj.display : null) ??
      (isRecord(parsed.display) ? parsed.display : null);

    const verb =
      nonEmptyString(displayObj?.settledVerb) ??
      nonEmptyString(displayObj?.verb) ??
      nonEmptyString(detailObj?.toolName) ??
      nonEmptyString(parsed.title);
    const msg =
      nonEmptyString(displayObj?.settledMessage) ??
      nonEmptyString(displayObj?.message) ??
      "";
    if (verb === null && msg === "") return null;

    // Anything but a completed call is marked, so that a write that never happened does not look done.
    const status = nonEmptyString(stateObj?.status);
    const mark = displayObj?.success === false || status === "error" ? "failed"
      : status !== null && status !== "completed" ? sanitizeStreamSnippet(status, redactSecrets, 20) : null;
    const body = sanitizeStreamSnippet([verb, msg === verb ? null : msg].filter(Boolean).join(" "), redactSecrets);
    if (body === "") return null;
    return `${stepLabel(state, entryId)} ${body}${mark === null ? "" : ` (${mark})`}`;
  }

  // Generic tool_call / tool_result shapes for cross-version resilience.
  if (eventType === "tool_call" || eventType === "tool_result") {
    const toolName =
      nonEmptyString(parsed.tool_name) ??
      nonEmptyString(parsed.toolName) ??
      nonEmptyString(parsed.name);
    const target =
      nonEmptyString(parsed.message) ??
      nonEmptyString(parsed.command) ??
      nonEmptyString(parsed.path) ??
      "";
    if (toolName === null && target === "") return null;
    const body = sanitizeStreamSnippet(
      toolName !== null && target !== "" ? `${toolName}: ${target}` : (toolName ?? target),
      redactSecrets,
    );
    if (body === "") return null;
    // A tool_call and its tool_result are two entries of one call.
    const callId = nonEmptyString(parsed.toolCallId) ?? nonEmptyString(parsed.tool_call_id) ?? entryId;
    const failed = isRecord(parsed.error) || nonEmptyString(parsed.error) !== null;
    return `${stepLabel(state, callId)} ${body}${failed ? " (failed)" : ""}`;
  }

  // Concise assistant text message (never leak user prompts or raw reasoning events).
  if (eventType === "message" && parsed.role === "assistant") {
    let text = nonEmptyString(parsed.text) ?? "";
    if (text === "" && Array.isArray(parsed.content)) {
      const parts: string[] = [];
      for (const item of parsed.content) {
        if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
          parts.push(item.text);
        }
      }
      text = parts.join(" ");
    }
    const snippet = sanitizeStreamSnippet(text, redactSecrets);
    if (snippet === "") return null;
    return `${stepLabel(state, entryId)} ${snippet}`;
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function pickNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = finiteNonNegative(record[key]);
    if (value !== null) return value;
  }
  return null;
}

function normalizeDir(value: string): string {
  return path.resolve(value);
}

function metaDirectories(meta: Record<string, unknown>): string[] {
  const dirs: string[] = [];
  const environment = isRecord(meta.environment) ? meta.environment : null;
  for (const candidate of [
    environment?.working_directory,
    meta.origin_directory,
    meta.checkout_root,
  ]) {
    const dir = nonEmptyString(candidate);
    if (dir !== null) dirs.push(normalizeDir(dir));
  }
  return dirs;
}

export function summarizeVibeSessionMeta(
  metaJson: unknown,
  worktreeDir: string,
): VibeSessionSummary | null {
  let meta: unknown = metaJson;
  if (typeof metaJson === "string") {
    try {
      meta = JSON.parse(metaJson) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(meta)) return null;
  if (typeof worktreeDir !== "string" || worktreeDir.trim() === "") return null;

  // If the meta records where the session ran, it must be this worktree;
  // metas without any directory identity are accepted on token/model alone.
  const dirs = metaDirectories(meta);
  if (dirs.length > 0 && !dirs.includes(normalizeDir(worktreeDir))) return null;

  const config = isRecord(meta.config) ? meta.config : null;
  const model =
    nonEmptyString(config?.active_model) ??
    nonEmptyString(config?.model_name) ??
    nonEmptyString(meta.model) ??
    nonEmptyString(meta.model_name);
  if (model === null) return null;

  const usage = isRecord(meta.token_usage)
    ? meta.token_usage
    : isRecord(meta.usage)
      ? meta.usage
      : null;
  if (usage === null) return null;

  const inputTokens = pickNumber(usage, ["input_tokens", "inputTokens"]);
  const outputTokens = pickNumber(usage, ["output_tokens", "outputTokens"]);
  if (inputTokens === null || outputTokens === null) return null;

  const cachedInputTokens =
    pickNumber(usage, ["cached_input_tokens", "cachedInputTokens", "cache_read_input_tokens"]) ?? 0;
  const totalTokens =
    pickNumber(usage, ["total_tokens", "totalTokens"]) ?? inputTokens + outputTokens;
  const cacheHitPct =
    inputTokens === 0
      ? 0
      : Math.round(((cachedInputTokens / inputTokens) * 100) * 100) / 100;

  return { model, inputTokens, cachedInputTokens, outputTokens, totalTokens, cacheHitPct };
}

function resolvePrompt(opts: VibeDogfoodOptions): string {
  if (opts.prompt !== null) return opts.prompt;
  if (opts.promptFile === null) fail("one of --prompt or --prompt-file is required");
  const text = readFileSync(opts.promptFile, "utf8").trim();
  if (text === "") fail(`--prompt-file ${opts.promptFile} is empty`);
  return text;
}

function runGit(args: string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, stdio: "inherit" });
  if (result.error) fail(`failed to run git ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0) fail(`git ${args.join(" ")} exited with status ${result.status ?? "unknown"}`);
}

function ensureWorktree(branch: string, worktreeDir: string): void {
  if (existsSync(worktreeDir)) return;
  const repoRootResult = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  if (repoRootResult.error || repoRootResult.status !== 0) {
    fail("could not determine the git repository root; run from inside the repository");
  }
  const repoRoot = repoRootResult.stdout.trim();
  const branchExists =
    spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: repoRoot,
    }).status === 0;
  if (branchExists) {
    runGit(["worktree", "add", worktreeDir, branch], repoRoot);
  } else {
    runGit(["worktree", "add", "-b", branch, worktreeDir, "origin/main"], repoRoot);
  }
}

export function linkNodeModules(repoRoot: string, worktreeDir: string): boolean {
  const source = path.resolve(repoRoot, "node_modules");
  const target = path.resolve(worktreeDir, "node_modules");
  if (!existsSync(source)) return false;
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() && !existsSync(target)) {
      // Replace dangling symlink cleanly instead of failing with EEXIST on symlinkSync.
      rmSync(target, { force: true });
    } else {
      return false;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      throw error;
    }
  }
  symlinkSync(source, target, "dir");
  return true;
}

/**
 * INFER-811: load the test runner in the worktree before the model starts. A node_modules built for
 * another platform exists and looks complete, but every test then fails at startup and the model
 * spends its turns on the environment. Returns null when it loads or the project has no vitest.
 */
export function nodeModulesProblem(worktreeDir: string): string | null {
  const modules = path.join(worktreeDir, "node_modules");
  if (!existsSync(path.join(modules, "vitest", "package.json"))) return null;
  // vitest/node pulls in vite and its native bundler, which `vitest --version` does not.
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('vitest/node'); process.exit(0)"], {
    cwd: worktreeDir, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "ignore", "pipe"],
  });
  if (run.status === 0) return null;
  const reason = run.error?.message
    ?? run.stderr.split("\n").find((line) => /^(?:\w*Error|\s*\[cause\])/.test(line))?.trim() ?? `exit ${run.status ?? run.signal}`;
  const owner = path.dirname(realpathSync(modules));
  return `vitest does not load on this machine (${reason}). Run \`npm ci\` in ${owner} and start again. The model was not started.`;
}

export function unlinkNodeModules(worktreeDir: string): void {
  const target = path.join(worktreeDir, "node_modules");
  try {
    if (lstatSync(target).isSymbolicLink()) rmSync(target, { force: true });
  } catch {
    // Already gone or not a symlink: nothing to clean up.
  }
}

export function findSessionSummary(
  worktreeDir: string,
  minMtimeMs?: number,
  unifiedDir: string = path.join(homedir(), ".vibe", "logs", "session", "unified"),
): VibeSessionSummary | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(unifiedDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const sessions: { metaPath: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(unifiedDir, entry.name, "meta.json");
    try {
      const mtimeMs = statSync(metaPath).mtimeMs;
      if (minMtimeMs !== undefined && mtimeMs < minMtimeMs) continue;
      sessions.push({ metaPath, mtimeMs });
    } catch {
      // No readable meta.json for this session; skip it.
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { metaPath } of sessions) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
    } catch {
      continue;
    }
    const summary = summarizeVibeSessionMeta(parsed, worktreeDir);
    if (summary !== null) return summary;
  }
  return null;
}

export interface TransientVibeFailure {
  statusCode: 429 | 503;
  retryAfterSeconds: number | null;
}

const RETRY_AFTER_RE =
  /(?:retry[-_ ]?after[:\s]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s(?:ec(?:onds?)?)?|m(?:in(?:utes?)?)?)?\b|"retry_after_seconds"\s*:\s*(\d+(?:\.\d+)?))/i;

function extractRetryAfterSeconds(text: string): number | null {
  const match = RETRY_AFTER_RE.exec(text);
  if (match === null) return null;
  const raw = Number(match[1] ?? match[3]);
  if (!Number.isFinite(raw)) return null;
  const unit = (match[2] ?? "").toLowerCase();
  const seconds =
    unit === "ms" || unit.startsWith("millisecond")
      ? raw / 1000
      : unit === "m" || unit.startsWith("min")
        ? raw * 60
        : raw;
  if (!Number.isFinite(seconds)) return null;
  // Clamp to a sane [1, 120] second window; a missing/zero hint still gets 1s.
  return Math.min(120, Math.max(1, Math.round(seconds)));
}

/**
 * Detect a transient gateway failure in vibe stderr/stdout (INFER-781): HTTP 503
 * (queue busy / model loading) or HTTP 429 (rate limit), with an optional
 * Retry-After hint clamped to [1, 120] seconds. Requires HTTP/status/gateway
 * error context so incidental numbers ("503 tests passed", line numbers, ports)
 * never trigger false-positive retries.
 */
export function parseTransientVibeFailure(stderrOrStdout: string): TransientVibeFailure | null {
  if (typeof stderrOrStdout !== "string" || stderrOrStdout === "") return null;
  // On the public route these arrive as 503 too (INFER-804). A backend that is down, or a call that
  // used its whole timeout, is not a busy server: a resume could hold the GPU for as long again.
  // Only what follows the last such line can still be a retryable refusal.
  const backendFailure = [...stderrOrStdout.matchAll(/\bupstream_(?:unavailable|timeout|model_mismatch)\b[^\n]*/gi)].at(-1);
  const text = backendFailure === undefined ? stderrOrStdout : stderrOrStdout.slice(backendFailure.index + backendFailure[0].length);

  const transient503 =
    /\b503\s+Service\s+Unavailable\b/i.test(text) ||
    /\bHTTP(?:\/[\d.]+)?\s+503\b/i.test(text) ||
    /\bstatus(?:_code|\s*code)?\s*[:=/]\s*503\b/i.test(text) ||
    /\bstatus\s+503\b/i.test(text) ||
    /\berror\s+code\s*[:=]\s*503\b/i.test(text) ||
    /\/status\/503\b/i.test(text) ||
    /\bThe\s+server\s+is\s+busy\b/i.test(text) ||
    /"(?:m5_)?code"\s*:\s*"server_busy"/i.test(text) ||
    /\b(?:m5_code|error(?:_code)?)\s*[:=]\s*["']?server_busy\b/i.test(text);
  const transient429 =
    /\b429\s+Too\s+Many\s+Requests\b/i.test(text) ||
    /\bHTTP(?:\/[\d.]+)?\s+429\b/i.test(text) ||
    /\bstatus(?:_code|\s*code)?\s*[:=/]\s*429\b/i.test(text) ||
    /\bstatus\s+429\b/i.test(text) ||
    /\berror\s+code\s*[:=]\s*429\b/i.test(text) ||
    /\/status\/429\b/i.test(text) ||
    /\bPer-key\s+(?:rpm|tpm|daily)\s+limit\s+reached\b/i.test(text) ||
    /"(?:m5_)?code"\s*:\s*"rate_limit(?:_exceeded)?"/i.test(text) ||
    /\b(?:m5_code|error(?:_code)?)\s*[:=]\s*["']?rate_limit(?:_exceeded)?\b/i.test(text);

  let statusCode: 429 | 503 | null = null;
  if (transient503) statusCode = 503;
  else if (transient429) statusCode = 429;
  if (statusCode === null) return null;

  return { statusCode, retryAfterSeconds: extractRetryAfterSeconds(text) };
}

export const DEFAULT_MAX_RETRY_AFTER_MS = 120_000;

/**
 * Bounded retry delay (INFER-781). An explicit Retry-After hint wins, floored at
 * 1s and capped at 120s by default (or `maxDelayMs` when explicitly supplied);
 * otherwise bounded exponential backoff from `baseDelayMs` capped at `maxDelayMs`
 * (default 60s).
 */
export function computeRetryDelayMs(
  attempt: number,
  retryAfterSeconds: number | null,
  baseDelayMs = 2_000,
  maxDelayMs?: number,
): number {
  const backoffCapMs = maxDelayMs ?? 60_000;
  const retryAfterCapMs = maxDelayMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
  if (retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds)) {
    return Math.min(retryAfterCapMs, Math.max(1_000, Math.round(retryAfterSeconds * 1_000)));
  }
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.trunc(attempt) : 1;
  return Math.min(backoffCapMs, baseDelayMs * 2 ** (safeAttempt - 1));
}

/**
 * Newest session id for `--resume` after a transient failure (INFER-781).
 * Requires explicit worktree directory attribution (`dirs.length > 0`) and a
 * strict flag-safe session id so `--resume` under `--agent auto-approve` can
 * never resume an unattributed workspace or inject CLI flags.
 */
export function findLatestSessionId(
  worktreeDir: string,
  minMtimeMs?: number,
  unifiedDir: string = path.join(homedir(), ".vibe", "logs", "session", "unified"),
): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(unifiedDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const sessions: { metaPath: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(unifiedDir, entry.name, "meta.json");
    try {
      const mtimeMs = statSync(metaPath).mtimeMs;
      if (minMtimeMs !== undefined && mtimeMs < minMtimeMs) continue;
      sessions.push({ metaPath, mtimeMs });
    } catch {
      // No readable meta.json for this session; skip it.
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { metaPath } of sessions) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const dirs = metaDirectories(parsed);
    if (dirs.length === 0 || !dirs.includes(normalizeDir(worktreeDir))) continue;
    const sessionId = nonEmptyString(parsed.session_id)?.trim() ?? null;
    if (sessionId !== null && SAFE_SESSION_ID_RE.test(sessionId)) return sessionId;
  }
  return null;
}

/** Scrub active secrets and known credential patterns from multi-line text (e.g. intercepted stderr). */
export function redactTextSecrets(text: string, redactSecrets: readonly string[] = []): string {
  let cleaned = text;
  for (const secret of redactSecrets) {
    if (secret.length > 0 && cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }
  return cleaned.replace(STREAM_SECRET_RE, "[REDACTED]");
}

/** Keep only the trailing `maxChars` UTF-16 code units without splitting a surrogate pair. */
function appendStderrTail(tail: string, chunk: string, maxChars = 16 * 1024): string {
  const next = tail + chunk;
  if (next.length <= maxChars) return next;
  let start = next.length - maxChars;
  const code = next.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < next.length) {
    start += 1;
  }
  return next.slice(start);
}

/** Sleep that resolves with the interrupting signal if SIGINT/SIGTERM arrives early, else null. */
async function sleepWithCancellation(ms: number): Promise<NodeJS.Signals | null> {
  return await new Promise((resolve) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    };
    const onSigInt = (): void => {
      cleanup();
      resolve("SIGINT");
    };
    const onSigTerm = (): void => {
      cleanup();
      resolve("SIGTERM");
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, ms);
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
  });
}

function signalExitCode(signal: NodeJS.Signals): number {
  return signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;
}

export interface VibeRunResult {
  status: number | null;
  signal?: NodeJS.Signals | null;
  receivedSignal?: NodeJS.Signals | null;
  error?: Error;
}

function attachRedactedStderrPipe(
  stderrStream: NodeJS.ReadableStream | null,
  redactSecrets: readonly string[],
  writeStderr: (chunk: string) => void,
  onStderr?: (chunk: string) => void,
): { flush: () => void } {
  if (!stderrStream) return { flush: () => {} };
  stderrStream.setEncoding("utf8");
  let pending = "";
  const emit = (line: string): void => {
    const safe = redactTextSecrets(line, redactSecrets);
    writeStderr(safe);
    onStderr?.(safe);
  };
  stderrStream.on("data", (chunk: string) => {
    pending += chunk;
    let nl = pending.indexOf("\n");
    while (nl !== -1) {
      emit(pending.slice(0, nl + 1));
      pending = pending.slice(nl + 1);
      nl = pending.indexOf("\n");
    }
    if (pending.length > MAX_STREAM_LINE_CHARS) {
      emit(pending);
      pending = "";
    }
  });
  return {
    flush: () => {
      if (pending.length > 0) {
        emit(pending);
        pending = "";
      }
    },
  };
}

export async function runVibeText(
  vibeBin: string,
  vibeArgs: string[],
  worktreeDir: string,
  env: NodeJS.ProcessEnv,
  options: {
    writeStderr?: (chunk: string) => void;
    redactSecrets?: readonly string[];
    onStderr?: (chunk: string) => void;
  } = {},
): Promise<VibeRunResult> {
  const writeStderr = options.writeStderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const redactSecrets = options.redactSecrets ?? [];
  return await new Promise((resolve) => {
    const child = spawn(vibeBin, vibeArgs, {
      cwd: worktreeDir,
      stdio: ["inherit", "inherit", "pipe"],
      env,
    });
    const stderrPipe = attachRedactedStderrPipe(child.stderr, redactSecrets, writeStderr, options.onStderr);
    let settled = false;
    let receivedSignal: NodeJS.Signals | null = null;

    const onSigInt = (): void => {
      receivedSignal = "SIGINT";
      try { child.kill("SIGINT"); } catch {}
    };
    const onSigTerm = (): void => {
      receivedSignal = "SIGTERM";
      try { child.kill("SIGTERM"); } catch {}
    };
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const finish = (result: VibeRunResult): void => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      resolve({ ...result, receivedSignal });
    };

    child.on("error", (error) => finish({ status: null, error }));
    child.on("close", (code, signal) => {
      stderrPipe.flush();
      finish({ status: code, signal });
    });
  });
}

export async function runVibeStreaming(
  vibeBin: string,
  vibeArgs: string[],
  worktreeDir: string,
  env: NodeJS.ProcessEnv,
  options: {
    writeProgress?: (line: string) => void;
    writeStderr?: (chunk: string) => void;
    redactSecrets?: readonly string[];
    /** Receives redacted stderr chunks (INFER-781); stderr is still teed to process.stderr. */
    onStderr?: (chunk: string) => void;
  } = {},
): Promise<VibeRunResult> {
  const writeProgress = options.writeProgress ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const writeStderr = options.writeStderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const redactSecrets = options.redactSecrets ?? [];
  return await new Promise((resolve) => {
    const child = spawn(vibeBin, vibeArgs, {
      cwd: worktreeDir,
      stdio: ["inherit", "pipe", "pipe"],
      env,
    });
    child.stdout?.setEncoding("utf8");
    const stderrPipe = attachRedactedStderrPipe(child.stderr, redactSecrets, writeStderr, options.onStderr);
    const state: VibeStreamProgressState = { step: 0 };
    let buffer = "";
    let discardingOversizedLine = false;
    let settled = false;
    let receivedSignal: NodeJS.Signals | null = null;

    const onSigInt = (): void => {
      receivedSignal = "SIGINT";
      try { child.kill("SIGINT"); } catch {}
    };
    const onSigTerm = (): void => {
      receivedSignal = "SIGTERM";
      try { child.kill("SIGTERM"); } catch {}
    };
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const finish = (result: VibeRunResult): void => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      resolve({ ...result, receivedSignal });
    };

    const flushLine = (line: string): void => {
      const formatted = formatVibeStreamEvent(line, state, redactSecrets);
      if (formatted !== null) {
        writeProgress(formatted);
      }
    };
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (discardingOversizedLine) {
          discardingOversizedLine = false;
        } else {
          flushLine(line);
        }
        newlineIdx = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_STREAM_LINE_CHARS) {
        buffer = "";
        discardingOversizedLine = true;
      }
    });
    child.on("error", (error) => finish({ status: null, error }));
    child.on("close", (code, signal) => {
      stderrPipe.flush();
      if (!discardingOversizedLine && buffer.trim() !== "") flushLine(buffer);
      finish({ status: code, signal });
    });
  });
}

/** Filesystem mtime granularity slack (ms) so fast runs on coarse-mtime filesystems are not dropped. */
const SESSION_MTIME_SLACK_MS = 1_000;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let opts: VibeDogfoodOptions;
  try {
    opts = parseVibeDogfoodArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  let prompt: string;
  try {
    prompt = resolvePrompt(opts);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const worktreeDir = path.resolve(opts.worktree);
  const plannedClient = (existsSync(worktreeDir) ? resolveVibeClientLabel(worktreeDir, process.env) : null)
    ?? resolveVibeClientLabel(process.cwd(), process.env);

  // Keep --dry-run strictly offline and credential-free (never touch Keychain or network).
  if (opts.dryRun) {
    const dryRunModel = opts.model === "auto" ? DEFAULT_MODEL : opts.model;
    const dryRunMaxTurns = opts.maxTurnsExplicit
      ? opts.maxTurns
      : defaultMaxTurnsForModel(dryRunModel);
    const dryRunArgs = buildVibeCommandArgs({
      model: dryRunModel,
      maxTurns: dryRunMaxTurns,
      prompt,
      streamProgress: opts.streamProgress,
      thinking: opts.thinking,
    });
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          branch: opts.branch,
          worktree: worktreeDir,
          model: dryRunModel,
          autoModel: opts.model === "auto",
          maxTurns: dryRunMaxTurns,
          streamProgress: opts.streamProgress,
          maxRetries: opts.maxRetries,
          thinking: opts.thinking,
          vibeBin: opts.vibeBin,
          client: plannedClient,
          args: dryRunArgs,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const apiKey = resolveM5ApiKey({ env: process.env });
  if (!apiKey) {
    console.error("M5_API_KEY is not set (and macOS Keychain lookup unavailable); refusing to run vibe without it");
    return 1;
  }

  const gatewayUrl = opts.gatewayUrl ?? process.env.M5_GATEWAY_URL ?? null;
  const resolvedModel =
    opts.model === "auto"
      ? await resolveAutoModel({ gatewayUrl, apiKey })
      : opts.model;
  const resolvedMaxTurns = opts.maxTurnsExplicit
    ? opts.maxTurns
    : defaultMaxTurnsForModel(resolvedModel);

  try {
    ensureWorktree(opts.branch, worktreeDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const repoRootResult = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  const repoRoot = repoRootResult.status === 0 ? repoRootResult.stdout.trim() : process.cwd();
  const clientLabel = resolveVibeClientLabel(worktreeDir, process.env)
    ?? resolveVibeClientLabel(repoRoot, process.env);

  let linkedNodeModules = false;
  try {
    linkedNodeModules = linkNodeModules(repoRoot, worktreeDir);
    const modulesProblem = nodeModulesProblem(worktreeDir);
    if (modulesProblem !== null) {
      console.error(modulesProblem);
      return 1;
    }
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      M5_API_KEY: apiKey,
      ...(clientLabel === null ? {} : { M5_CLIENT: clientLabel }),
    };
    const runStartedMs = Date.now() - SESSION_MTIME_SLACK_MS;
    // Bounded retry-with-resume loop for transient gateway 503/429 failures (INFER-781).
    let attempt = 0;
    let resumeSessionId: string | null = null;
    let result: VibeRunResult;
    for (;;) {
      const vibeArgs = buildVibeCommandArgs({
        model: resolvedModel,
        maxTurns: resolvedMaxTurns,
        prompt,
        streamProgress: opts.streamProgress,
        thinking: opts.thinking,
        resumeSessionId,
      });
      let stderrTail = "";
      const onStderr = (chunk: string): void => {
        stderrTail = appendStderrTail(stderrTail, chunk);
      };
      result = opts.streamProgress
        ? await runVibeStreaming(opts.vibeBin, vibeArgs, worktreeDir, childEnv, {
            redactSecrets: [apiKey],
            onStderr,
          })
        : await runVibeText(opts.vibeBin, vibeArgs, worktreeDir, childEnv, {
            redactSecrets: [apiKey],
            onStderr,
          });
      if (result.error) {
        console.error(`failed to run ${opts.vibeBin}: ${result.error.message}`);
        return 1;
      }
      const interruptedSignal =
        result.receivedSignal ??
        (result.signal === "SIGINT" || result.signal === "SIGTERM" ? result.signal : null);
      if (interruptedSignal !== null) {
        return signalExitCode(interruptedSignal);
      }
      const exitStatus = result.status ?? 1;
      if (exitStatus !== 0 && attempt < opts.maxRetries) {
        const failure = parseTransientVibeFailure(stderrTail);
        if (failure !== null) {
          attempt += 1;
          const delayMs = computeRetryDelayMs(attempt, failure.retryAfterSeconds);
          process.stderr.write(
            `[vibe-dogfood] transient HTTP ${failure.statusCode}; retrying (${attempt}/${opts.maxRetries}) in ${Math.ceil(delayMs / 1000)}s...\n`,
          );
          const sleepSignal = await sleepWithCancellation(delayMs);
          if (sleepSignal !== null) return signalExitCode(sleepSignal);
          resumeSessionId = findLatestSessionId(worktreeDir, runStartedMs);
          continue;
        }
      }
      break;
    }
    const summary = findSessionSummary(worktreeDir, runStartedMs);
    if (summary !== null) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.error(`no matching vibe session meta found for ${worktreeDir}`);
    }
    return result.status ?? 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    if (linkedNodeModules) unlinkNodeModules(worktreeDir);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
