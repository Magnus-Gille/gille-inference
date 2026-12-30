import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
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
  /** Inline prompt text, or null when --prompt-file was used. */
  prompt: string | null;
  /** Path to a prompt file, or null when --prompt was used. */
  promptFile: string | null;
  vibeBin: string;
  dryRun: boolean;
}

export interface VibeCommandOptions {
  model: string;
  maxTurns: number;
  prompt: string;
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
  --model <alias>       Model alias (default: ${DEFAULT_MODEL})
  --max-turns <n>       Turn bound, integer ${MIN_MAX_TURNS}..${MAX_MAX_TURNS} (default: ${DEFAULT_MAX_TURNS})
  --prompt <text>       Prompt text (required unless --prompt-file is given)
  --prompt-file <path>  File containing the prompt (required unless --prompt is given)
  --vibe-bin <path>     vibe executable (default: ${DEFAULT_VIBE_BIN})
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

export function parseVibeDogfoodArgs(argv: string[]): VibeDogfoodOptions {
  let branch: string | null = null;
  let worktree: string | null = null;
  let model = DEFAULT_MODEL;
  let maxTurns = DEFAULT_MAX_TURNS;
  let prompt: string | null = null;
  let promptFile: string | null = null;
  let vibeBin = DEFAULT_VIBE_BIN;
  let dryRun = false;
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
    } else if (flag === "--branch") {
      markSeen(flag);
      branch = requireNonEmpty(valueFor(flag), flag);
      if (/\s/.test(branch)) fail("--branch must not contain whitespace");
    } else if (flag === "--worktree") {
      markSeen(flag);
      worktree = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--model") {
      markSeen(flag);
      model = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--max-turns") {
      markSeen(flag);
      maxTurns = parseMaxTurns(valueFor(flag));
    } else if (flag === "--prompt") {
      markSeen(flag);
      prompt = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--prompt-file") {
      markSeen(flag);
      promptFile = requireNonEmpty(valueFor(flag), flag);
    } else if (flag === "--vibe-bin") {
      markSeen(flag);
      vibeBin = requireNonEmpty(valueFor(flag), flag);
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

  return { branch, worktree, model, maxTurns, prompt, promptFile, vibeBin, dryRun };
}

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
  // Deliberately no key/secret parameter: credentials travel only via the
  // child process environment (M5_API_KEY), never in argv.
  return [
    "--trust",
    "--agent",
    "auto-approve",
    "--model",
    opts.model,
    "--max-turns",
    String(opts.maxTurns),
    "-p",
    opts.prompt,
    "--output",
    "text",
  ];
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

function linkNodeModules(repoRoot: string, worktreeDir: string): boolean {
  const source = path.join(repoRoot, "node_modules");
  const target = path.join(worktreeDir, "node_modules");
  if (!existsSync(source) || existsSync(target)) return false;
  symlinkSync(source, target, "dir");
  return true;
}

function unlinkNodeModules(worktreeDir: string): void {
  const target = path.join(worktreeDir, "node_modules");
  try {
    if (lstatSync(target).isSymbolicLink()) rmSync(target, { force: true });
  } catch {
    // Already gone or not a symlink: nothing to clean up.
  }
}

function findSessionSummary(worktreeDir: string): VibeSessionSummary | null {
  const unifiedDir = path.join(homedir(), ".vibe", "logs", "session", "unified");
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
      sessions.push({ metaPath, mtimeMs: statSync(metaPath).mtimeMs });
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

export function main(argv: string[] = process.argv.slice(2)): number {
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
  const vibeArgs = buildVibeCommandArgs({ model: opts.model, maxTurns: opts.maxTurns, prompt });
  const plannedClient = (existsSync(worktreeDir) ? resolveVibeClientLabel(worktreeDir, process.env) : null)
    ?? resolveVibeClientLabel(process.cwd(), process.env);

  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          branch: opts.branch,
          worktree: worktreeDir,
          model: opts.model,
          maxTurns: opts.maxTurns,
          vibeBin: opts.vibeBin,
          client: plannedClient,
          args: vibeArgs,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const apiKey = process.env.M5_API_KEY;
  if (!apiKey) {
    console.error("M5_API_KEY is not set; refusing to run vibe without it");
    return 1;
  }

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
    const result = spawnSync(opts.vibeBin, vibeArgs, {
      cwd: worktreeDir,
      stdio: "inherit",
      env: {
        ...process.env,
        M5_API_KEY: apiKey,
        ...(clientLabel === null ? {} : { M5_CLIENT: clientLabel }),
      },
    });
    if (result.error) {
      console.error(`failed to run ${opts.vibeBin}: ${result.error.message}`);
      return 1;
    }
    const summary = findSessionSummary(worktreeDir);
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
  process.exitCode = main();
}
