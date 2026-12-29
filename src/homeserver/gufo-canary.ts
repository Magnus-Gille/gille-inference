/**
 * Gufo as another engine for the release canary (INFER-730).
 *
 * The reviewed config names a root-installed Gufo release (scripts/stage-gufo-runtime.sh install) and
 * every weight file with its sha256. Gufo runs through the same launcher as in production
 * (deploy/gufo-server.sh), which binds loopback itself; its state directory is the arm's own, so a
 * canary never touches the state of the Gufo that llama-swap runs.
 */
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { rootOnlyPathProblem } from "./root-only-path.js";

export interface GufoFile {
  path: string;
  sha256: string;
}

export interface GufoConfig {
  /** /opt/gille-inference/gufo/<version>-<digest12>/bin/gufo-server.sh */
  launcher: string;
  /** Digest of the image the closure came from; its first 12 characters name the release directory. */
  imageSha256: string;
  launcherSha256: string;
  envSha256: string;
  /** All shards in order. Gufo is given the first and finds the others beside it. */
  weights: GufoFile[];
  mtp: GufoFile | null;
  mmproj: GufoFile | null;
}

/** Per-arm execution settings. */
export interface GufoArm {
  /** Context tokens per session. */
  context: number;
  /** Requests decoded together. */
  sessions: number;
  speculative: "mtp" | "off";
  /** RAM for saved prompts; always explicit, because Gufo's own default is half of the free memory. */
  cacheRamGiB: number;
}

export const GUFO_PROBLEM_PREFIX = "the Gufo release ";

const SHA256 = /^[0-9a-f]{64}$/;
const LAUNCHER = /^\/opt\/gille-inference\/gufo\/\d+\.\d+\.\d+-([0-9a-f]{12})\/bin\/gufo-server\.sh$/;
const WEIGHTS = /^\/home\/magnus\/[A-Za-z0-9._/-]{1,200}\.gguf$/;
const SHARD = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/;

function fail(message: string): never {
  throw new Error(`canary config: ${message}`);
}

function record(value: unknown, what: string, known: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${what} must be an object`);
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!known.includes(key)) fail(`${what} has unknown field ${key}`);
  return raw;
}

function integer(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(`${what} must be an integer ${min}–${max}`);
  return value;
}

function digest(value: unknown, what: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) fail(`${what} must be 64 lowercase hex`);
  return value;
}

function pinnedFile(value: unknown, what: string): GufoFile {
  const raw = record(value, what, ["path", "sha256"]);
  const { path } = raw;
  if (typeof path !== "string" || !WEIGHTS.test(path) || path.split("/").includes("..") || posix.normalize(path) !== path) {
    fail(`${what}.path must be a canonical .gguf path under /home/magnus`);
  }
  return { path, sha256: digest(raw["sha256"], `${what}.sha256`) };
}

export function parseGufoConfig(value: unknown): GufoConfig {
  const raw = record(value, "gufo", ["launcher", "imageSha256", "launcherSha256", "envSha256", "weights", "mtp", "mmproj"]);
  const imageSha256 = digest(raw["imageSha256"], "gufo.imageSha256");
  const { launcher } = raw;
  if (typeof launcher !== "string" || LAUNCHER.exec(launcher)?.[1] !== imageSha256.slice(0, 12)) {
    fail("gufo.launcher must be /opt/gille-inference/gufo/<version>-<first 12 of imageSha256>/bin/gufo-server.sh");
  }
  if (!Array.isArray(raw["weights"]) || raw["weights"].length < 1 || raw["weights"].length > 20) fail("gufo.weights must hold 1–20 files");
  const weights = raw["weights"].map((f: unknown, i) => pinnedFile(f, `gufo.weights[${i}]`));
  // Gufo opens the other shards by itself, so a set that is not pinned completely would load unpinned bytes.
  const first = SHARD.exec(weights[0]!.path);
  const expected = first === null
    ? [weights[0]!.path]
    : Array.from({ length: Number(first[3]) }, (_, i) => `${first[1]}-${String(i + 1).padStart(5, "0")}-of-${first[3]}.gguf`);
  if (weights.map((f) => f.path).join("\n") !== expected.join("\n")) fail("gufo.weights must list every shard of one model, in order");
  const mtp = raw["mtp"] === undefined ? null : pinnedFile(raw["mtp"], "gufo.mtp");
  const mmproj = raw["mmproj"] === undefined ? null : pinnedFile(raw["mmproj"], "gufo.mmproj");
  const paths = [...weights, mtp, mmproj].flatMap((f) => (f === null ? [] : [f.path]));
  if (new Set(paths).size !== paths.length) fail("gufo names the same file twice");
  return {
    launcher, imageSha256,
    launcherSha256: digest(raw["launcherSha256"], "gufo.launcherSha256"),
    envSha256: digest(raw["envSha256"], "gufo.envSha256"),
    weights, mtp, mmproj,
  };
}

export function parseGufoArm(value: unknown, what: string): GufoArm {
  const raw = record(value, what, ["context", "sessions", "speculative", "cacheRamGiB"]);
  const { speculative } = raw;
  if (speculative !== "mtp" && speculative !== "off") fail(`${what}.speculative must be mtp or off`);
  return {
    context: integer(raw["context"], `${what}.context`, 4096, 1_048_576),
    sessions: integer(raw["sessions"], `${what}.sessions`, 1, 8),
    speculative,
    cacheRamGiB: integer(raw["cacheRamGiB"], `${what}.cacheRamGiB`, 1, 32),
  };
}

export function gufoArgv(gufo: GufoConfig, arm: GufoArm, model: string, port: number): string[] {
  return [
    gufo.launcher,
    "--port", String(port),
    "--model", gufo.weights[0]!.path,
    "--served-model-name", model,
    "--context", String(arm.context),
    "--sessions", String(arm.sessions),
    ...(gufo.mmproj === null ? [] : ["--mmproj", gufo.mmproj.path]),
    "--speculative", arm.speculative,
    ...(arm.speculative === "mtp" && gufo.mtp !== null ? ["--mtp-model", gufo.mtp.path] : []),
    "--cache-ram-bytes", String(arm.cacheRamGiB * 1024 ** 3),
  ];
}

const envFile = (gufo: GufoConfig): string => join(dirname(gufo.launcher), "gufo-runtime.env");

function pinnedFiles(gufo: GufoConfig): GufoFile[] {
  return [
    { path: gufo.launcher, sha256: gufo.launcherSha256 },
    { path: envFile(gufo), sha256: gufo.envSha256 },
    ...gufo.weights,
    ...(gufo.mtp === null ? [] : [gufo.mtp]),
    ...(gufo.mmproj === null ? [] : [gufo.mmproj]),
  ];
}

/** Stat fingerprint of every pinned file, or null when one is missing or not a regular file. */
export function snapshotGufo(gufo: GufoConfig): string | null {
  try {
    return JSON.stringify(pinnedFiles(gufo).map(({ path }) => {
      const st = lstatSync(path, { bigint: true });
      if (!st.isFile()) throw new Error("not a regular file");
      return `${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    }));
  } catch {
    return null;
  }
}

async function sha256NoFollow(path: string): Promise<string> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream("", { fd, autoClose: false, start: 0 })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/**
 * The /nix/store paths in a gufo-runtime.env (written by stage-gufo-runtime.sh); null unless every
 * line is one of its four keys with a plain store path, and GUFO_BIN is there.
 */
export function gufoEnvStorePaths(text: string): string[] | null {
  const paths: string[] = [];
  let bin = false;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const m = /^(GUFO_BIN|ROCM_PATH|GUFO_SDK_DIR|LOCALE_ARCHIVE)=(\/nix\/store\/[a-z0-9]{32}-[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*)$/.exec(line);
    if (m === null || m[2]!.split("/").some((part) => part === ".." || part === ".")) return null;
    if (m[1] === "GUFO_BIN") bin = true;
    paths.push(m[2]!);
  }
  return bin ? paths : null;
}

/**
 * Prove the pins. The launcher, its env file and the store paths it names must be root-only; the
 * closure behind them was verified against its approved manifest when it was installed.
 */
export async function verifyGufo(
  gufo: GufoConfig,
  pathProblem: (path: string) => string | null = rootOnlyPathProblem,
): Promise<{ problem: string | null; snapshot: string | null }> {
  const bad = (detail: string): { problem: string; snapshot: null } => ({ problem: `${GUFO_PROBLEM_PREFIX}${detail}`, snapshot: null });
  const env = envFile(gufo);
  for (const path of [gufo.launcher, env]) {
    const problem = pathProblem(path);
    if (problem !== null) return bad(`is not safe: ${problem}`);
  }
  const before = snapshotGufo(gufo);
  if (before === null) return bad("lacks a pinned file, or one is not a regular file");
  try {
    accessSync(gufo.launcher, constants.X_OK);
    for (const file of pinnedFiles(gufo)) {
      if ((await sha256NoFollow(file.path)) !== file.sha256) return bad(`has the wrong sha256 for ${file.path}`);
    }
    const store = gufoEnvStorePaths(readFileSync(env, "utf8"));
    if (store === null) return bad("has a malformed env file");
    for (const path of store) {
      const problem = pathProblem(path);
      if (problem !== null) return bad(`is not safe: ${problem}`);
    }
  } catch {
    return bad("cannot be read or its launcher is not executable");
  }
  if (snapshotGufo(gufo) !== before) return bad("changed during verification");
  return { problem: null, snapshot: before };
}
