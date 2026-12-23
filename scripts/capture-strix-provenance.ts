#!/usr/bin/env tsx
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, createReadStream, fstatSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { release as kernelRelease } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  hashDraftSettings,
  SPLIT_GGUF_RE,
  validateServerProvenance,
  type StrixServerProvenance,
} from "../src/homeserver/strix-server-benchmark.js";

interface CaptureArgs {
  pid: number;
  modelArtifact: string;
  runtimeCommit: string;
  backend: "vulkan" | "hip";
  quant: string;
  contextSize: number;
  kvTypeK: string;
  kvTypeV: string;
  flashAttention: "on" | "off" | "auto";
  batch: number;
  ubatch: number;
  parallelism: number;
  speculation: string;
  draftDepth: number | null;
  cacheRamMiB: number;
  contextCheckpoints: number;
  checkpointMinStep: number;
  cacheIdleSlots: "on" | "off";
  /** Separate drafter artifact the process must load with -md; null for direct or native MTP. */
  draftArtifact: string | null;
  outPath: string;
}

interface Dependencies {
  hashFile: (path: string) => Promise<string>;
  readProcExe: (pid: number) => string;
  readProcArgs: (pid: number) => Buffer;
  kernel: () => string;
  mesa: () => string | null;
  rocm: () => string | null;
  write: (path: string, content: string) => void;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** True when capture shares the server's mount namespace, root, and mountinfo (INFER-539). */
  sameFilesystemView?: (pid: number) => boolean;
  /** Start time, executable identity, mount namespace and root of the process; must not change during capture. */
  readProcIdentity?: (pid: number) => string;
  /** Read `/proc/<pid>/maps` so artifacts are bound to the loaded dev:inode, not a pathname (INFER-539). */
  readProcMaps?: (pid: number) => string;
  /** Hash an open fd and return its sha256 plus fstat dev:ino (INFER-539). */
  hashFileWithIdentity?: (path: string) => Promise<{ sha256: string; dev: bigint; ino: bigint }>;
}

export interface ProcMapEntry {
  devMajor: bigint;
  devMinor: bigint;
  ino: bigint;
  path: string;
  deleted: boolean;
}

export function devToMajorMinor(dev: bigint): { major: bigint; minor: bigint } {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return { major, minor };
}

export function parseProcMaps(text: string): ProcMapEntry[] {
  const entries: ProcMapEntry[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    // Format: start-end perms offset dev_major:dev_minor inode [pathname]
    const match = /^\S+\s+\S+\s+\S+\s+([0-9a-fA-F]+):([0-9a-fA-F]+)\s+([0-9]+)(?:\s+(.+))?$/.exec(line);
    if (match === null) continue;
    const rawPath = match[4]?.trim() ?? "";
    if (rawPath === "" || rawPath.startsWith("[")) continue;
    const deleted = rawPath.endsWith(" (deleted)");
    const path = deleted ? rawPath.slice(0, -" (deleted)".length) : rawPath;
    entries.push({
      devMajor: BigInt(`0x${match[1]!}`),
      devMinor: BigInt(`0x${match[2]!}`),
      ino: BigInt(match[3]!),
      path,
      deleted,
    });
  }
  return entries;
}

export function assertArtifactMapped(
  maps: ProcMapEntry[],
  artifactPath: string,
  dev: bigint,
  ino: bigint,
  label: string,
): void {
  const { major, minor } = devToMajorMinor(dev);
  for (const entry of maps) {
    if (entry.path === artifactPath && entry.deleted) {
      throw new Error(`${label} mapping was deleted or replaced after launch`);
    }
    if (entry.path === artifactPath && (entry.devMajor !== major || entry.devMinor !== minor || entry.ino !== ino)) {
      throw new Error(`${label} path maps a different dev:inode than the hashed file`);
    }
  }
  const matched = maps.some((entry) =>
    !entry.deleted && entry.devMajor === major && entry.devMinor === minor && entry.ino === ino);
  if (!matched) {
    throw new Error(`${label} is not mapped by the server process with the hashed dev:inode`);
  }
}

export async function hashFileWithIdentity(path: string): Promise<{ sha256: string; dev: bigint; ino: bigint }> {
  const fd = openSync(path, "r");
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size <= 0n) {
      throw new Error(`artifact is not a non-empty regular file: ${path}`);
    }
    const sha256 = await new Promise<string>((resolveHash, reject) => {
      const hash = createHash("sha256");
      const stream = createReadStream("", { fd, autoClose: false });
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolveHash(hash.digest("hex")));
    });
    const after = fstatSync(fd, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) {
      throw new Error(`artifact changed while hashing: ${path}`);
    }
    return { sha256, dev: before.dev, ino: before.ino };
  } finally {
    closeSync(fd);
  }
}

function readProcIdentity(pid: number): string {
  // Field 22 of /proc/<pid>/stat (after the parenthesised comm) is the start time in clock ticks.
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const exe = statSync(`/proc/${pid}/exe`, { bigint: true });
  const root = statSync(`/proc/${pid}/root`, { bigint: true });
  return JSON.stringify([
    startTime, readlinkSync(`/proc/${pid}/exe`, "utf8"), `${exe.dev}:${exe.ino}`,
    readlinkSync(`/proc/${pid}/ns/mnt`, "utf8"), `${root.dev}:${root.ino}`,
  ]);
}

function sameFilesystemView(pid: number): boolean {
  try {
    if (readlinkSync(`/proc/${pid}/ns/mnt`, "utf8") !== readlinkSync("/proc/self/ns/mnt", "utf8")) return false;
    const target = statSync(`/proc/${pid}/root`, { bigint: true });
    const self = statSync("/", { bigint: true });
    if (target.dev !== self.dev || target.ino !== self.ino) return false;
    // Codex r5 (INFER-539): a non-recursive bind of `/` can share ns/mnt and root dev:ino
    // while hiding child mounts; compare mountinfo so both processes see the same mounts.
    return readFileSync(`/proc/${pid}/mountinfo`, "utf8") === readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return false;
  }
}

function nextValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function positive(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${flag} must be a positive integer`);
  return value;
}

function nonNegative(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${flag} must be a non-negative integer`);
  return value;
}

function cacheRamMiB(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < -1) throw new Error("--cache-ram-mib must be -1 or a non-negative integer");
  return value;
}

export function parseCaptureArgs(argv: string[]): CaptureArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (!flag.startsWith("--")) throw new Error(`unrecognized argument: ${flag}`);
    if (values.has(flag)) throw new Error(`duplicate argument: ${flag}`);
    values.set(flag, nextValue(argv, index, flag));
    index++;
  }
  const required = (flag: string): string => {
    const value = values.get(flag);
    if (value === undefined || value.trim() === "") throw new Error(`${flag} is required`);
    return value;
  };
  const backend = required("--backend");
  if (backend !== "vulkan" && backend !== "hip") throw new Error("--backend must be vulkan or hip");
  const flashAttention = required("--fa");
  if (flashAttention !== "on" && flashAttention !== "off" && flashAttention !== "auto") throw new Error("--fa must be on, off, or auto");
  const draftRaw = required("--draft-depth");
  const draftDepth = draftRaw === "none" ? null : positive(draftRaw, "--draft-depth");
  const cacheIdleSlots = required("--cache-idle-slots");
  if (cacheIdleSlots !== "on" && cacheIdleSlots !== "off") throw new Error("--cache-idle-slots must be on or off");
  return {
    pid: positive(required("--pid"), "--pid"),
    modelArtifact: required("--model-artifact"),
    runtimeCommit: required("--runtime-commit"),
    backend,
    quant: required("--quant"),
    contextSize: positive(required("--context"), "--context"),
    kvTypeK: required("--kv-k"),
    kvTypeV: required("--kv-v"),
    flashAttention,
    batch: positive(required("--batch"), "--batch"),
    ubatch: positive(required("--ubatch"), "--ubatch"),
    parallelism: positive(required("--parallelism"), "--parallelism"),
    speculation: required("--speculation"),
    draftDepth,
    cacheRamMiB: cacheRamMiB(required("--cache-ram-mib")),
    contextCheckpoints: nonNegative(required("--ctx-checkpoints"), "--ctx-checkpoints"),
    checkpointMinStep: nonNegative(required("--checkpoint-min-step"), "--checkpoint-min-step"),
    cacheIdleSlots,
    draftArtifact: values.get("--draft-artifact") ?? null,
    outPath: required("--out"),
  };
}

async function hashFile(path: string): Promise<string> {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size <= 0) throw new Error(`artifact is not a non-empty regular file: ${path}`);
  return await new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

const SPECULATION_VALUE_FLAGS = new Set([
  "--spec-type",
  "--spec-draft-n",
  "--spec-draft-n-min",
  "--spec-draft-n-max",
  "--spec-draft-p-min",
  "--spec-draft-p-split",
]);
// Drafter-only flags: like the --spec-* values they may differ only between speculative arms.
const DRAFT_MODEL_FLAGS = new Set(["-md", "--model-draft", "--spec-draft-model"]);
const DRAFT_VALUE_FLAGS = new Set([
  ...DRAFT_MODEL_FLAGS,
  "-ngld", "--gpu-layers-draft", "--n-gpu-layers-draft", "--spec-draft-ngl",
  "-devd", "--device-draft", "--spec-draft-device",
  "-ctkd", "--cache-type-k-draft", "--spec-draft-type-k",
  "-ctvd", "--cache-type-v-draft", "--spec-draft-type-v",
]);
const ALL_SPECULATION_VALUE_FLAGS = new Set([...SPECULATION_VALUE_FLAGS, ...DRAFT_VALUE_FLAGS]);
const DRAFT_SETTING_ALIASES = new Map<string, string>([
  ["-ngld", "-ngld"], ["--gpu-layers-draft", "-ngld"], ["--n-gpu-layers-draft", "-ngld"], ["--spec-draft-ngl", "-ngld"],
  ["-devd", "-devd"], ["--device-draft", "-devd"], ["--spec-draft-device", "-devd"],
  ["-ctkd", "-ctkd"], ["--cache-type-k-draft", "-ctkd"], ["--spec-draft-type-k", "-ctkd"],
  ["-ctvd", "-ctvd"], ["--cache-type-v-draft", "-ctvd"], ["--spec-draft-type-v", "-ctvd"],
]);

interface ObservedSpeculationArgs {
  invariantSha256: string;
  speculation: string | null;
  draftDepth: number | null;
  draftModel: string | null;
  draftSettingsSha256: string;
  thresholdsSha256: string;
  noMmap: boolean;
}

const THRESHOLD_FLAGS = ["--spec-draft-n-min", "--spec-draft-p-min", "--spec-draft-p-split"] as const;

function analyzeServerArgs(procArgs: Buffer): ObservedSpeculationArgs {
  let decoded: string;
  try {
    // Lossy decoding would map distinct byte paths onto one U+FFFD spelling and hash the wrong file.
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(procArgs);
  } catch {
    throw new Error("server process argv is not valid UTF-8");
  }
  const argv = decoded.split("\0");
  if (argv.at(-1) === "") argv.pop();
  const invariant: string[] = [];
  const speculationValues = new Map<string, string>();
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    const inlineFlag = [...ALL_SPECULATION_VALUE_FLAGS].find((flag) => token.startsWith(`${flag}=`));
    const flag = inlineFlag ?? (ALL_SPECULATION_VALUE_FLAGS.has(token) ? token : null);
    if (flag !== null) {
      const alias = DRAFT_MODEL_FLAGS.has(flag) ? "-md" : DRAFT_SETTING_ALIASES.get(flag) ?? flag;
      if (speculationValues.has(alias)) throw new Error(`duplicate speculation argument: ${flag}`);
      const value = inlineFlag === undefined ? argv[index + 1] : token.slice(flag.length + 1);
      if (value === undefined || value === "" || (inlineFlag === undefined && value.startsWith("--"))) {
        throw new Error(`speculation argument requires a value: ${flag}`);
      }
      speculationValues.set(alias, value);
      if (inlineFlag === undefined) index++;
      continue;
    }
    if (token.startsWith("--spec-")) throw new Error(`unsupported speculation argument: ${token}`);
    invariant.push(token);
  }
  const depthFlags = ["--spec-draft-n", "--spec-draft-n-max"].filter((flag) => speculationValues.has(flag));
  if (depthFlags.length > 1) throw new Error(`ambiguous speculation draft depth flags: ${depthFlags.join(", ")}`);
  const rawDepth = depthFlags.length === 0 ? null : speculationValues.get(depthFlags[0]!)!;
  const draftDepth = rawDepth === null ? null : Number(rawDepth);
  if (draftDepth !== null && (!Number.isSafeInteger(draftDepth) || draftDepth <= 0)) {
    throw new Error("captured speculation draft depth must be a positive integer");
  }
  return {
    invariantSha256: createHash("sha256").update(JSON.stringify(invariant)).digest("hex"),
    speculation: speculationValues.get("--spec-type") ?? null,
    draftDepth,
    draftModel: speculationValues.get("-md") ?? null,
    draftSettingsSha256: hashDraftSettings([...new Set(DRAFT_SETTING_ALIASES.values())]
      .filter((flag) => speculationValues.has(flag))
      .map((flag) => [flag, speculationValues.get(flag)!] as const)),
    thresholdsSha256: hashDraftSettings(THRESHOLD_FLAGS
      .filter((flag) => speculationValues.has(flag))
      .map((flag) => [flag, speculationValues.get(flag)!] as const)),
    noMmap: argv.includes("--no-mmap"),
  };
}

export function hashServerArgsInvariant(procArgs: Buffer): string {
  return analyzeServerArgs(procArgs).invariantSha256;
}

function commandVersion(command: string, args: string[], pattern: RegExp): string | null {
  try {
    const output = execFileSync(command, args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
    return output.match(pattern)?.[1] ?? output.trim().split("\n")[0]?.slice(0, 200) ?? null;
  } catch { return null; }
}

function rocmVersion(): string | null {
  try { return readFileSync("/opt/rocm/.info/version", "utf8").trim() || null; }
  catch { return commandVersion("rocminfo", ["--version"], /(?:version|rocminfo)\s*[: ]\s*([^\n]+)/i); }
}

function atomicWrite(path: string, content: string): void {
  const resolved = resolve(path);
  mkdirSync(dirname(resolved), { recursive: true });
  const temporary = `${resolved}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temporary, resolved);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Preserve original failure. */ }
    throw error;
  }
}

const DEFAULT_DEPS: Dependencies = {
  hashFile,
  readProcExe: (pid) => readlinkSync(`/proc/${pid}/exe`, "utf8"),
  readProcArgs: (pid) => readFileSync(`/proc/${pid}/cmdline`),
  readProcMaps: (pid) => readFileSync(`/proc/${pid}/maps`, "utf8"),
  hashFileWithIdentity,
  kernel: kernelRelease,
  mesa: () => commandVersion("vulkaninfo", ["--summary"], /Mesa\s+([0-9]+(?:\.[0-9]+){1,3})/i),
  rocm: rocmVersion,
  write: atomicWrite,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

export async function runCaptureStrixProvenance(argv: string[], deps: Dependencies = DEFAULT_DEPS): Promise<number> {
  try {
    const args = parseCaptureArgs(argv);
    const identity = (deps.readProcIdentity ?? readProcIdentity)(args.pid);
    const runtimeBinary = deps.readProcExe(args.pid);
    if (runtimeBinary.endsWith(" (deleted)")) {
      throw new Error("server runtime binary was deleted or replaced after launch");
    }
    const procArgs = deps.readProcArgs(args.pid);
    if (procArgs.byteLength === 0) throw new Error("server process has an empty command line");
    const observedSpeculation = analyzeServerArgs(procArgs);
    const declaredDirect = args.speculation === "none" && args.draftDepth === null;
    const observedDirect = (observedSpeculation.speculation === null || observedSpeculation.speculation === "none") &&
      observedSpeculation.draftDepth === null;
    if (declaredDirect !== observedDirect || (!declaredDirect && args.speculation !== observedSpeculation.speculation)) {
      throw new Error("declared speculation mode does not match the captured process argv");
    }
    if (args.draftDepth !== observedSpeculation.draftDepth) {
      throw new Error("declared draft depth does not match the captured process argv");
    }
    if (observedSpeculation.draftModel !== null && (declaredDirect || observedSpeculation.speculation === null)) {
      throw new Error("captured process loads a drafter without an enabled speculative arm");
    }
    if (observedSpeculation.draftModel !== null && !observedSpeculation.draftModel.startsWith("/")) {
      // A relative -md resolves against the server's cwd, not ours; refuse rather than hash another file.
      throw new Error("captured process loads its drafter from a relative path; restart it with an absolute -md");
    }
    if (args.draftArtifact !== observedSpeculation.draftModel) {
      throw new Error("declared --draft-artifact does not match the drafter in the captured process argv");
    }
    if (args.draftArtifact !== null) {
      if (SPLIT_GGUF_RE.test(args.draftArtifact)) {
        throw new Error("captured drafter is a split GGUF; one digest cannot pin its other shards");
      }
      // An absolute path only names the same bytes when capture shares the server's mount view.
      if (!(deps.sameFilesystemView ?? sameFilesystemView)(args.pid)) {
        throw new Error("capture does not share the server's mount namespace and root; drafter path is ambiguous");
      }
    }
    const mapsBefore = deps.readProcMaps ? parseProcMaps(deps.readProcMaps(args.pid)) : null;
    if (mapsBefore !== null && observedSpeculation.noMmap) {
      throw new Error("loaded-artifact binding via /proc/<pid>/maps is unavailable when the server runs with --no-mmap");
    }
    let modelArtifactSha256: string;
    let runtimeBinarySha256: string;
    let draftArtifactSha256: string | null = null;
    let modelId: { dev: bigint; ino: bigint } | null = null;
    let draftId: { dev: bigint; ino: bigint } | null = null;
    if (mapsBefore !== null && deps.hashFileWithIdentity !== undefined) {
      // Hash the kernel's loaded executable inode directly rather than a pathname.
      runtimeBinarySha256 = (await deps.hashFileWithIdentity(`/proc/${args.pid}/exe`)).sha256;
      const model = await deps.hashFileWithIdentity(args.modelArtifact);
      assertArtifactMapped(mapsBefore, args.modelArtifact, model.dev, model.ino, "model artifact");
      modelArtifactSha256 = model.sha256;
      modelId = { dev: model.dev, ino: model.ino };
      if (args.draftArtifact !== null) {
        const draft = await deps.hashFileWithIdentity(args.draftArtifact);
        assertArtifactMapped(mapsBefore, args.draftArtifact, draft.dev, draft.ino, "draft artifact");
        draftArtifactSha256 = draft.sha256;
        draftId = { dev: draft.dev, ino: draft.ino };
      }
    } else {
      modelArtifactSha256 = await deps.hashFile(args.modelArtifact);
      runtimeBinarySha256 = await deps.hashFile(runtimeBinary);
      if (args.draftArtifact !== null) {
        draftArtifactSha256 = await deps.hashFile(args.draftArtifact);
      }
    }
    const provenance: StrixServerProvenance = validateServerProvenance({
      schemaVersion: 1,
      modelArtifactSha256,
      runtimeCommit: args.runtimeCommit,
      runtimeBinarySha256,
      serverArgsSha256: createHash("sha256").update(procArgs).digest("hex"),
      serverArgsInvariantSha256: observedSpeculation.invariantSha256,
      backend: args.backend,
      quant: args.quant,
      kernel: deps.kernel(),
      mesaVersion: deps.mesa(),
      rocmVersion: deps.rocm(),
      contextSize: args.contextSize,
      kvTypeK: args.kvTypeK,
      kvTypeV: args.kvTypeV,
      flashAttention: args.flashAttention,
      batch: args.batch,
      ubatch: args.ubatch,
      parallelism: args.parallelism,
      speculation: args.speculation,
      draftDepth: args.draftDepth,
      ...(args.draftArtifact === null ? {} : {
        draftArtifactSha256: draftArtifactSha256!,
        draftSettingsSha256: observedSpeculation.draftSettingsSha256,
      }),
      speculationThresholdsSha256: observedSpeculation.thresholdsSha256,
      cacheRamMiB: args.cacheRamMiB,
      contextCheckpoints: args.contextCheckpoints,
      checkpointMinStep: args.checkpointMinStep,
      cacheIdleSlots: args.cacheIdleSlots,
    });
    // Hashing is asynchronous: the process must still have the same argv, mappings and filesystem view now.
    if ((deps.readProcIdentity ?? readProcIdentity)(args.pid) !== identity ||
        !deps.readProcArgs(args.pid).equals(procArgs) ||
        (args.draftArtifact !== null && !(deps.sameFilesystemView ?? sameFilesystemView)(args.pid))) {
      throw new Error("server process identity, argv or filesystem view changed during capture");
    }
    if (deps.readProcMaps !== undefined && modelId !== null) {
      const mapsAfter = parseProcMaps(deps.readProcMaps(args.pid));
      assertArtifactMapped(mapsAfter, args.modelArtifact, modelId.dev, modelId.ino, "model artifact");
      if (args.draftArtifact !== null && draftId !== null) {
        assertArtifactMapped(mapsAfter, args.draftArtifact, draftId.dev, draftId.ino, "draft artifact");
      }
    }
    deps.write(args.outPath, `${JSON.stringify(provenance, null, 2)}\n`);
    deps.stdout(JSON.stringify({ status: "complete", outPath: resolve(args.outPath), pid: args.pid }));
    return 0;
  } catch (error) {
    deps.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCaptureStrixProvenance(process.argv.slice(2));
}
