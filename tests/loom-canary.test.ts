import { createServer, type ServerResponse } from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ATEM15_CASES_PATH, buildCases, CASES_PATH } from "../scripts/build-loom-json-cases.js";
import { boundFetch, portClosed, runArm, runCanaryArmLoop } from "../scripts/release-canary.js";
import {
  LOOM_PROBLEM_PREFIX,
  detectLoomResidencyIssue,
  loomArgv,
  loomDeployment,
  loomLoadFailure,
  loomStatusLine,
  loomTreeOf,
  loomWeightsProblem,
  parseLoomManifest,
  recordLoomStatusSnapshot,
  startLoomRelay,
  stopLoomRelay,
  socketPathProblem,
  verifyLoomTree,
  type LoomManifest,
} from "../src/homeserver/loom-canary.js";
import { parseManualSpec, type LlamaServingSpec } from "../src/homeserver/manual-promotion.js";
import { canaryVerdict, isEvidenceOnly, parseCanaryConfig, renderCanarySummary, type ArmResult, type CanaryConfig } from "../src/homeserver/release-canary.js";

const CONFIG_PATH = "deploy/canary/infer-537-loom-qwen4.json";
const XL_PATH = "deploy/canary/infer-537-loom-qwen4-xl.json";
const TOOLS_PATH = "deploy/canary/infer-701-loom-qwen4-tools.json";
const TEXT = readFileSync(CONFIG_PATH, "utf8");
const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

type Raw = Record<string, unknown> & { arms: Array<Record<string, unknown>>; loom?: Record<string, unknown> };

function mutate(fn: (c: Raw) => void): string {
  const c = JSON.parse(TEXT) as Raw;
  fn(c);
  return JSON.stringify(c);
}

/** A staged tree with a stand-in loom-serve, plus a repo directory holding its manifest. */
function stagedTree(serverSource: string): { dir: string; config: CanaryConfig; manifest: LoomManifest } {
  const dir = mkdtempSync(join(tmpdir(), "loom-"));
  const root = join(dir, "root");
  const contents: Record<string, string> = { "bin/loom-serve": serverSource, "package/model.json": "{}\n", "package/parameter/w.gguf": "weights" };
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  chmodSync(join(root, "bin/loom-serve"), 0o755);
  const text = JSON.stringify({ preset: "chat", files: Object.entries(contents).map(([path, t]) => ({ path, bytes: t.length, sha256: sha(t) })) });
  mkdirSync(join(dir, "repo/deploy/canary/loom"), { recursive: true });
  symlinkSync(join(process.cwd(), "scripts"), join(dir, "repo/scripts"));
  writeFileSync(join(dir, "repo/deploy/canary/loom/x.json"), text);
  const base = parseCanaryConfig(TEXT);
  return {
    dir,
    manifest: parseLoomManifest(text, sha(text)),
    config: { ...base, ggufSha256: sha("weights"), loom: { ...base.loom!, manifest: "deploy/canary/loom/x.json", manifestSha256: sha(text), root } },
  };
}

function fakeServer(body: string): string {
  return `#!${process.execPath}
const arg = (n) => process.argv.find((a) => a.startsWith(n + "=")).slice(n.length + 1);
const deployment = JSON.parse(require("node:fs").readFileSync(arg("--model"), "utf8"));
require("node:http").createServer((q, r) => { ${body} }).listen(arg("--listen").slice("unix:".length));
`;
}

function run(t: { dir: string; config: CanaryConfig }, port: number, suiteArgs: string[]): Promise<ArmResult> {
  const config = { ...t.config, port };
  const arm = { ...config.arms[1]!, suiteArgs };
  return runArm(
    { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: join(t.dir, "repo"), gatewayToolChoiceNone: false },
    arm, t.dir, boundFetch([`http://127.0.0.1:${port}`]), new AbortController().signal, { peakGtt: null, minUsable: null }, new Set(),
  );
}

describe("Loom canary config", () => {
  it("accepts the reviewed INFER-537 config and its pinned manifest", () => {
    const c = parseCanaryConfig(TEXT);
    const manifest = parseLoomManifest(readFileSync(c.loom!.manifest, "utf8"), c.loom!.manifestSha256);
    expect(c.arms.map((a) => [a.label, a.required, a.loom?.draftDepth])).toEqual([["llama-prod", true, undefined], ["loom-mtp2", true, 2], ["loom-nomtp", false, 0]]);
    // Same target weights and same questions on both engines.
    expect(manifest.files.find((f) => f.path.endsWith("Q4_K_M.gguf"))!.sha256).toBe(c.ggufSha256);
    expect(new Set(c.arms.map((a) => a.suiteArgs.join(" "))).size).toBe(1);
    // Neither engine reports an explicit "no reasoning" signal, so that check would force a NO-GO.
    expect(c.arms[0]!.suiteArgs[c.arms[0]!.suiteArgs.indexOf("--only") + 1]).toBe("text,long,speed");
    expect(c.arms[0]!.suiteArgs[c.arms[0]!.suiteArgs.indexOf("--temperature") + 1]).toBe("0");
    expect(c.arms[0]!.suiteArgs[c.arms[0]!.suiteArgs.indexOf("--decode-clock") + 1]).toBe("client");
    expect(isEvidenceOnly(c)).toBe(true);
  });

  it("accepts the reviewed INFER-537 candidate config: production llama.cpp against the newer package", () => {
    const c = parseCanaryConfig(readFileSync(XL_PATH, "utf8"));
    const manifest = parseLoomManifest(readFileSync(c.loom!.manifest, "utf8"), c.loom!.manifestSha256);
    expect(c.arms.map((a) => [a.label, a.required, a.toolcallTrials])).toEqual([["loom-xl", true, 2], ["llama-prod", false, 2]]);
    expect(manifest.files.some((f) => f.sha256 === c.ggufSha256)).toBe(false);
    expect(manifest.files.some((f) => f.sha256 === c.loom!.targetSha256)).toBe(true);
    expect(c.arms[0]!.suiteArgs).toEqual(c.arms[1]!.suiteArgs);
    const { definition } = loomDeployment("/r", manifest.preset, c.model, c.arms[0]!.loom!) as { definition: object };
    // Prompt caches stay at the package's own settings, so every speed prompt must be new.
    expect(definition).toEqual({ kind: "text", rows: 4, context_capacity: 262144, draft_depth: 7 });
    expect(c.arms[0]!.suiteArgs).toContain("--unique-prompts");
  });

  it.each([
    ["nemochonk-nano-95b-a7b", "deploy/canary/infer-537-loom-nemochonk-xl.json", "chat-256k", "deploy/specs/nemochonk-nano-95b-a7b.yaml", null],
    // INFER-537 ran before INFER-744/INFER-768 bumped muse-glimmer-1.5-30b cache_ram_mib from 2048 to 16384.
    ["muse-glimmer-1.5-30b", "deploy/canary/infer-537-loom-glimmer-xl.json", "chat-64k", "deploy/specs/muse-glimmer-1.5-30b.yaml", 2048],
  ])("accepts the INFER-537 config for %s and measures it against its production settings", (model, path, preset, specPath, historicalCacheRamMib) => {
    const c = parseCanaryConfig(readFileSync(path, "utf8"));
    const manifest = parseLoomManifest(readFileSync(c.loom!.manifest, "utf8"), c.loom!.manifestSha256);
    expect([c.model, manifest.preset]).toEqual([model, preset]);
    expect(manifest.files.some((f) => f.sha256 === c.loom!.targetSha256)).toBe(true);
    const spec = parseManualSpec(readFileSync(specPath, "utf8")) as LlamaServingSpec;
    expect(c.runtimeBin.split("/").at(-3)).toBe(spec.runtimeBin.split("/").at(-3));
    expect(c.gguf.split("/").at(-1)).toBe(spec.gguf.split("/").at(-1));
    const flags = c.arms[1]!.serverArgs.join(" ");
    expect(flags).toBe(`-c ${spec.ctx} -ngl ${spec.ngl} -ub ${spec.ubatch} -np ${spec.np} --jinja -fa ${spec.fa} -ctk ${spec.ctk} -ctv ${spec.ctv} --cache-ram ${historicalCacheRamMib ?? spec.cacheRamMib}`);
    const options = (args: string[]): Record<string, string> => {
      const pairs = args.filter((a) => a !== "--unique-prompts");
      return Object.fromEntries(Array.from({ length: pairs.length / 2 }, (_, i) => [pairs[2 * i]!, pairs[2 * i + 1]!]));
    };
    const [loom, prod] = [options(c.arms[0]!.suiteArgs), options(c.arms[1]!.suiteArgs)];
    // The one-slot reference arm runs fewer repetitions and one parallel round so that it can finish.
    expect({ ...prod, "--speed-reps": "3", "--parallel": "2,4", "--suite-deadline": loom["--suite-deadline"] }).toEqual(loom);
    // The sampling checks allow at most 96 answer tokens, which a model that always thinks spends first.
    expect(loom["--only"]).toBe("text,long,speed,parallel,cache");
    expect(c.arms[1]!.minChildSecondsLeft).toBeGreaterThan(Number(prod["--suite-deadline"]));
  });

  it("passes an arm's prefill step and number of saved prefixes to loom-serve", () => {
    const c = JSON.parse(readFileSync(XL_PATH, "utf8")) as Raw;
    Object.assign(c.arms[0]!["loom"] as object, { prefillCapacity: 4096, prefixCacheCapacity: 16 });
    const arm = parseCanaryConfig(JSON.stringify(c)).arms[0]!.loom!;
    expect(loomDeployment("/r", "chat", "m", arm)).toMatchObject({ definition: { prefill_capacity: 4096, prefix_cache_capacity: 16 } });
  });

  it("INFER-745: changes only the server and its cache settings between the Loom arms", () => {
    const c = parseCanaryConfig(readFileSync("deploy/canary/infer-745-loom-qwen4-cache.json", "utf8"));
    const live = parseCanaryConfig(readFileSync("deploy/canary/infer-701-loom-qwen4-tools.json", "utf8"));
    const files = (loom: { manifest: string; manifestSha256: string }, dir: string) =>
      parseLoomManifest(readFileSync(loom.manifest, "utf8"), loom.manifestSha256).files.filter((f) => f.path.startsWith(dir));
    // The baseline is the tree in production; the other tree has its package and another server.
    expect(c.loomBaseline).toEqual(live.loom);
    expect(files(c.loom!, "package/")).toEqual(files(c.loomBaseline!, "package/"));
    const [stock, dense, llama, fixed] = c.arms;
    expect(stock!.loom).toEqual({ ...live.arms[0]!.loom, baseline: true });
    expect(fixed!.loom).toEqual({ ...live.arms[0]!.loom, prefixCacheCapacity: 16 });
    expect(dense!.loom).toEqual({ ...fixed!.loom, prefillCapacity: 4096 });
    expect(llama!.serverArgs).toEqual(live.arms[2]!.serverArgs);
    for (const arm of c.arms) expect(arm.suiteArgs.join(" ")).toContain("--cache-k 12,40 --cache-clients 5 --cache-variants repeat,reasoning-kept,reasoning-dropped");
    expect(dense!.suiteArgs[1]).toContain("json,forced");
    // An optional arm starts only with room for its model load as well: a suite that is cut off saves nothing.
    for (const arm of c.arms.slice(1)) expect(arm.minChildSecondsLeft).toBe(Number(arm.suiteArgs[arm.suiteArgs.indexOf("--suite-deadline") + 1]) + 200);
  });

  it("INFER-745: the second run repeats the repaired arms with a new server build and all guards", () => {
    const first = parseCanaryConfig(readFileSync("deploy/canary/infer-745-loom-qwen4-cache.json", "utf8"));
    const c = parseCanaryConfig(readFileSync("deploy/canary/infer-745-loom-qwen4-cache-r2.json", "utf8"));
    const files = (loom: { manifest: string; manifestSha256: string }, dir: string) =>
      parseLoomManifest(readFileSync(loom.manifest, "utf8"), loom.manifestSha256).files.filter((f) => f.path.startsWith(dir));
    expect(files(c.loom!, "package/")).toEqual(files(first.loom!, "package/"));
    // The first build could not load the package, and its tree still exists on the machine.
    expect(files(c.loom!, "bin/")[0]!.sha256).not.toBe(files(first.loom!, "bin/")[0]!.sha256);
    expect(c.loom!.root).not.toBe(first.loom!.root);
    // INFER-744 runs the same build, not the broken one.
    const glimmer = parseCanaryConfig(readFileSync("deploy/canary/infer-744-glimmer-draft-and-loom.json", "utf8"));
    expect(files(c.loom!, "bin/")).toEqual(files(glimmer.loom!, "bin/"));
    const [dense, fixed] = c.arms;
    expect([dense!.loom, fixed!.loom]).toEqual([first.arms[1]!.loom, first.arms[3]!.loom]);
    // Comparable with the first run's live and llama.cpp arms, and both settings are fully checked.
    for (const arm of c.arms) expect([arm.suiteArgs, arm.toolcallTrials]).toEqual([first.arms[1]!.suiteArgs, 2]);
    expect(fixed!.minChildSecondsLeft).toBe(1400);
  });

  it("INFER-745: the full-memory run repeats the second run's arms with a smaller budget and more streams than rows", () => {
    const second = parseCanaryConfig(readFileSync("deploy/canary/infer-745-loom-qwen4-cache-r2.json", "utf8"));
    const c = parseCanaryConfig(readFileSync("deploy/canary/infer-745-loom-qwen4-full-memory.json", "utf8"));
    // The second run's smaller peak was 48.5 GiB, with the same 100K prompts.
    expect(c.loom).toEqual({ ...second.loom!, memoryGiB: 40 });
    expect(c.arms.map((a) => [a.label, a.loom])).toEqual(second.arms.map((a) => [a.label, a.loom]));
    for (const arm of c.arms) expect(arm.suiteArgs.join(" ")).toMatch(/^--only text,speed,parallel,cache,json,forced --json-constraint .*--speed-prompts 100000 .*--parallel 4,6 --cache-k 12,40 --cache-clients 5/);
  });

  it("INFER-812: measures the live Qwen 4 package with one changed program, at the live settings", () => {
    const live = parseCanaryConfig(readFileSync("deploy/canary/infer-745-loom-qwen4-cache-r2.json", "utf8"));
    const c = parseCanaryConfig(readFileSync("deploy/canary/infer-812-loom-qwen4-reasoning.json", "utf8"));
    const files = (loom: { manifest: string; manifestSha256: string }) => parseLoomManifest(readFileSync(loom.manifest, "utf8"), loom.manifestSha256).files;
    const before = files(live.loom!);
    const changed = files(c.loom!).filter((f, i) => JSON.stringify(f) !== JSON.stringify(before[i]));
    expect(files(c.loom!)).toHaveLength(before.length);
    expect(changed.map((f) => f.path)).toEqual(["package/program/shared/motif/sequence/qwen3_8/constraint.loom"]);
    expect(c.loom!.root).not.toBe(live.loom!.root);
    expect(c.arms).toEqual([live.arms[0]]);
  });

  it("INFER-744: compares production Glimmer, its drafter and Loom with the repaired prefix cache", () => {
    const c = parseCanaryConfig(readFileSync("deploy/canary/infer-744-glimmer-draft-and-loom.json", "utf8"));
    const before = parseCanaryConfig(readFileSync("deploy/canary/infer-537-loom-glimmer-xl.json", "utf8"));
    const files = (loom: { manifest: string; manifestSha256: string }) => parseLoomManifest(readFileSync(loom.manifest, "utf8"), loom.manifestSha256).files;
    // Only the server differs from the package measured before: programs, tokenizer and weights are the same.
    const packageOf = (loom: { manifest: string; manifestSha256: string }) => files(loom).filter((f) => f.path.startsWith("package/"));
    expect(packageOf(c.loom!)).toEqual(packageOf(before.loom!));
    expect(files(c.loom!).filter((f) => f.path.startsWith("bin/")).map((f) => f.path)).toEqual(["bin/loom-serve"]);
    const [loom, prod, draft] = c.arms;
    expect(loom!.loom).toEqual(before.arms[0]!.loom);
    expect(prod!.serverArgs).toEqual(before.arms[1]!.serverArgs);
    expect(draft!.serverArgs).toEqual([...prod!.serverArgs, "--spec-type", "draft-dflash", "--spec-draft-n-max", "6", "-ngld", "999"]);
    // The same questions in every arm; only the time limit differs.
    const questions = c.arms.map((a) => a.suiteArgs.filter((_, i) => a.suiteArgs[i - 1] !== "--suite-deadline").join(" "));
    expect(new Set(questions).size).toBe(1);
    expect(questions[0]).toContain("--speed-tasks story,code");
  });

  it("INFER-789: pins Glimmer 1.5 Thinkingless on Loom with DFlash, sessions=4, regular tool calls and text-only", () => {
    const c = parseCanaryConfig(readFileSync("deploy/canary/infer-789-loom-glimmer-thinkingless.json", "utf8"));
    const base = parseCanaryConfig(readFileSync("deploy/canary/infer-744-glimmer-draft-and-loom.json", "utf8"));
    const manifestText = readFileSync(c.loom!.manifest, "utf8");
    const manifest = parseLoomManifest(manifestText, c.loom!.manifestSha256);
    const rawManifest = JSON.parse(manifestText) as { files: Array<{ path: string; bytes: number; sha256: string; linkFrom?: string; url?: string }> };
    const baseManifest = parseLoomManifest(readFileSync(base.loom!.manifest, "utf8"), base.loom!.manifestSha256);

    expect(c.ticket).toBe("INFER-789");
    expect(c.model).toBe("muse-glimmer-1.5-30b-thinkingless-loom");
    expect(isEvidenceOnly(c)).toBe(true);
    expect(c.gguf).toBe("/home/magnus/models/muse-glimmer-1.5-30b-thinkingless/Muse-Glimmer-1.5-30B-Thinkingless-Q4_K-loom.gguf");
    expect(c.ggufSha256).toBe("70b64b2e0ddd08511c980a7effb2a62bae18c9915ecf175ec56b39ccc5e9f3bc");
    expect(c.mmproj).toBeNull();
    expect(c.mmprojSha256).toBeNull();
    expect(c.draftGguf).toBeNull();
    expect(c.loom!.targetSha256).toBeNull();
    expect(manifest.preset).toBe("chat-64k");

    // Target GGUF is swapped to Thinkingless Q4_K_M via linkFrom; every other pinned file matches INFER-744 (loom-serve-0.3.0-prefix-r2 + DFlash).
    const targetPath = "package/parameter/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf";
    const targetEntry = rawManifest.files.find((f) => f.path === targetPath)!;
    expect(targetEntry).toEqual({
      path: targetPath,
      bytes: 15686273472,
      sha256: "70b64b2e0ddd08511c980a7effb2a62bae18c9915ecf175ec56b39ccc5e9f3bc",
      linkFrom: "/home/magnus/models/muse-glimmer-1.5-30b-thinkingless/Muse-Glimmer-1.5-30B-Thinkingless-Q4_K-loom.gguf",
    });
    expect(manifest.files.filter((f) => f.path !== targetPath)).toEqual(baseManifest.files.filter((f) => f.path !== targetPath));
    // Text-only: no mmproj or vision programs in the manifest.
    expect(manifest.files.some((f) => /mmproj|vision/i.test(f.path))).toBe(false);

    expect(c.arms).toHaveLength(1);
    expect(c.windowSeconds).toBe(4800);
    const arm = c.arms[0]!;
    expect(arm.label).toBe("loom-dflash");
    expect(arm.required).toBe(true);
    expect(arm.serverArgs).toEqual([]);
    expect(arm.loom).toEqual({ contextCapacity: 131072, draftDepth: 7, rows: 4, promptCache: true });
    expect(arm.toolcallTrials).toBe(3);
    const onlyGroups = arm.suiteArgs[arm.suiteArgs.indexOf("--only") + 1]!.split(",");
    expect(onlyGroups).not.toContain("image");
    expect(onlyGroups).toEqual(["text", "speed", "parallel", "cache"]);
    expect(arm.suiteArgs).toContain("--unique-prompts");
    expect(loomDeployment(c.loom!.root, manifest.preset, c.model, arm.loom!)).toMatchObject({
      name: "muse-glimmer-1.5-30b-thinkingless-loom",
      definition: { kind: "text", rows: 4, context_capacity: 131072, draft_depth: 7 },
    });
  });

  it("INFER-790: pins Glimmer 1.5 Thinkingless constrained Loom package (JSON + ATEM 1.5 forced tool calls)", () => {
    const c = parseCanaryConfig(readFileSync("deploy/canary/infer-790-loom-glimmer-tools.json", "utf8"));
    const manifestText = readFileSync(c.loom!.manifest, "utf8");
    const manifest = parseLoomManifest(manifestText, c.loom!.manifestSha256);
    const rawManifest = JSON.parse(manifestText) as {
      files: Array<{ path: string; bytes: number; sha256: string; repoFile?: string; generator?: string }>;
    };

    expect(c.ticket).toBe("INFER-790");
    expect(c.model).toBe("muse-glimmer-1.5-30b-thinkingless-loom");
    expect(isEvidenceOnly(c)).toBe(true);
    expect(manifest.preset).toBe("chat-64k");
    expect(manifest.files.some((f) => /mmproj|vision/i.test(f.path))).toBe(false);

    // Every repoFile entry in the manifest must exist on disk and match its pinned byte size and SHA-256.
    const repoEntries = rawManifest.files.filter((f) => f.repoFile !== undefined);
    expect(repoEntries.length).toBeGreaterThanOrEqual(8);
    for (const entry of repoEntries) {
      const bytes = readFileSync(entry.repoFile!);
      expect(bytes.byteLength, entry.repoFile).toBe(entry.bytes);
      expect(sha(bytes), entry.repoFile).toBe(entry.sha256);
    }

    // Both generators (vocabulary + llm.loom patcher) are wired.
    expect(rawManifest.files.find((f) => f.path === "package/program/constraint_vocabulary.loom")?.generator).toBe("constraint-vocabulary-glimmer15");
    expect(rawManifest.files.find((f) => f.path === "package/program/llm.loom")?.generator).toBe("patch-glimmer15-llm");

    const arm = c.arms[0]!;
    expect(arm.label).toBe("loom-tools");
    expect(arm.required).toBe(true);
    expect(arm.suiteArgs).toContain("--json-constraint");
    expect(arm.suiteArgs[arm.suiteArgs.indexOf("--tool-cases") + 1]).toBe("tool-cases-atem15.json");
    expect(arm.suiteArgs[arm.suiteArgs.indexOf("--json-tables") + 1]).toBe("json-cases-atem15.json");
    const onlyGroups = arm.suiteArgs[arm.suiteArgs.indexOf("--only") + 1]!.split(",");
    expect(onlyGroups).toEqual(["text", "speed", "parallel", "cache", "json", "forced"]);
  });

  it("INFER-790: the run with Unsloth's ordinary weights changes only the weight file", () => {
    const load = (name: string) => {
      const c = parseCanaryConfig(readFileSync(`deploy/canary/${name}.json`, "utf8"));
      const text = readFileSync(c.loom!.manifest, "utf8");
      parseLoomManifest(text, c.loom!.manifestSha256);
      return { c, files: (JSON.parse(text) as { files: Array<{ path: string; sha256: string; url?: string }> }).files };
    };
    const measured = load("infer-790-loom-glimmer-tools");
    const ordinary = load("infer-790-loom-glimmer-ud-tools");
    const weights = "package/parameter/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf";
    expect(ordinary.files.filter((f) => f.path !== weights)).toEqual(measured.files.filter((f) => f.path !== weights));
    const file = ordinary.files.find((f) => f.path === weights)!;
    expect(file.sha256).toBe(ordinary.c.ggufSha256);
    expect(file.url).toContain("https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF/resolve/");
    expect(ordinary.c.gguf).toBe(`${ordinary.c.loom!.root}/${weights}`);
    expect(ordinary.c.arms[0]!.loom).toEqual(measured.c.arms[0]!.loom);
    // Ordinary Glimmer reasons more, so the suite may take longer. Nothing else differs.
    const args = (c: typeof ordinary.c) => c.arms[0]!.suiteArgs.filter((_, i, all) => all[i - 1] !== "--suite-deadline");
    expect(args(ordinary.c)).toEqual(args(measured.c));
  });

  it("INFER-789: load-check.py supports linkFrom-only weight entries without KeyError", () => {
    const dir = mkdtempSync(join(tmpdir(), "loom-load-check-"));
    const smallSrc = join(dir, "small.gguf");
    writeFileSync(smallSrc, "small-weights");
    const largeSrc = join(dir, "large.gguf");
    writeFileSync(largeSrc, Buffer.alloc(128, 0x42));
    const script = `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("lc", "deploy/canary/loom/loom-serve-prefix/load-check.py")
lc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lc)
lc.HEAD = 32
root = pathlib.Path(sys.argv[1])
lc.fetch({"path": "package/parameter/small.gguf", "bytes": 13, "sha256": "${sha("small-weights")}", "linkFrom": sys.argv[2]}, root)
lc.fetch({"path": "package/parameter/large.gguf", "bytes": 128, "sha256": "${"0".repeat(64)}", "linkFrom": sys.argv[3]}, root)
assert (root / "package/parameter/small.gguf").read_bytes() == b"small-weights"
large_out = root / "package/parameter/large.gguf"
assert large_out.stat().st_size == 128
assert large_out.read_bytes()[:32] == b"\\x42" * 32
try:
    lc.fetch({"path": "package/parameter/missing.gguf", "bytes": 10, "sha256": "${"0".repeat(64)}", "linkFrom": str(root / "nope.gguf")}, root)
    raise AssertionError("expected SystemExit")
except SystemExit as e:
    assert "local linkFrom is missing and manifest has no url" in str(e), str(e)
print("OK")
`;
    const res = spawnSync("python3", ["-I", "-c", script, join(dir, "out"), smallSrc, largeSrc], { encoding: "utf8" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("OK");
  });

  it.each([
    ["a Loom arm without a pinned tree", (c: Raw) => { delete c.loom; }],
    ["a pinned tree no arm uses", (c: Raw) => { c.arms = [c.arms[0]!]; }],
    ["llama-server flags on a Loom arm", (c: Raw) => { c.arms[1]!["serverArgs"] = ["-c", "4096"]; }],
    ["a budget the start floor does not cover", (c: Raw) => { c.loom!["memoryGiB"] = 65; }],
    ["a tree outside /home/magnus", (c: Raw) => { c.loom!["root"] = "/opt/loom"; }],
    ["a tree path with ..", (c: Raw) => { c.loom!["root"] = "/home/magnus/loom/../x"; }],
    ["a manifest outside deploy/canary/loom", (c: Raw) => { c.loom!["manifest"] = "deploy/canary/current.json"; }],
    ["an unknown loom field", (c: Raw) => { c.loom!["listen"] = "0.0.0.0:80"; }],
    ["an unknown loom arm field", (c: Raw) => { (c.arms[1]!["loom"] as Record<string, unknown>)["device"] = "task"; }],
    ["prompt caches with repeated prompts", (c: Raw) => { (c.arms[1]!["loom"] as Record<string, unknown>)["promptCache"] = true; }],
    ["more rows than the package serves", (c: Raw) => { (c.arms[1]!["loom"] as Record<string, unknown>)["rows"] = 5; }],
    ["saved prefixes with the caches off", (c: Raw) => { (c.arms[1]!["loom"] as Record<string, unknown>)["prefixCacheCapacity"] = 16; }],
    ["a prefill step above the package's limit", (c: Raw) => { (c.arms[1]!["loom"] as Record<string, unknown>)["prefillCapacity"] = 65_536; }],
    ["a malformed target sha256", (c: Raw) => { c.loom!["targetSha256"] = "abc"; }],
    ["a draft depth the package refuses", (c: Raw) => { (c.arms[1]!["loom"] as Record<string, unknown>)["draftDepth"] = 8; }],
  ])("refuses %s", (_name, fn) => {
    expect(() => parseCanaryConfig(mutate(fn))).toThrow(/canary config/);
  });

  describe("INFER-693: the changed package beside the stock one", () => {
    const path = "deploy/canary/infer-693-loom-qwen4-json.json";
    const text = readFileSync(path, "utf8");
    const config = parseCanaryConfig(text);
    const changed = (fn: (c: Raw & { loomBaseline?: Record<string, unknown> }) => void) => {
      const c = JSON.parse(text) as Raw;
      fn(c);
      return () => parseCanaryConfig(JSON.stringify(c));
    };

    it("runs both trees on the same weights and settings", () => {
      const [json, stock] = config.arms;
      expect(loomTreeOf(config, json!)).toBe(config.loom);
      expect(loomTreeOf(config, stock!)).toBe(config.loomBaseline);
      expect({ ...stock!.loom, baseline: undefined }).toEqual({ ...json!.loom, baseline: undefined });
      expect(config.loomBaseline).toEqual(parseCanaryConfig(readFileSync(XL_PATH, "utf8")).loom);
      expect(json!.suiteArgs).toContain("--json-constraint");
    });

    it.each([[path, "constraint-vocabulary"], [TOOLS_PATH, "constraint-vocabulary-tools"]])("%s pins the stock files plus the changed ones, whose repository copies match", (file, generator) => {
      const config = parseCanaryConfig(readFileSync(file, "utf8"));
      type Entry = { path: string; bytes: number; sha256: string; repoFile?: string; generator?: string };
      const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { files: Entry[] };
      parseLoomManifest(readFileSync(config.loom!.manifest, "utf8"), config.loom!.manifestSha256);
      const stock = new Map(read(config.loomBaseline!.manifest).files.map((f) => [f.path, f.sha256]));
      const differing = read(config.loom!.manifest).files.filter((f) => stock.get(f.path) !== f.sha256);
      expect(differing).toHaveLength(15);
      expect(differing.filter((f) => f.generator === generator)).toHaveLength(1);
      for (const f of differing) if (f.repoFile !== undefined) expect(sha(readFileSync(f.repoFile))).toBe(f.sha256);
      expect(differing.every((f) => f.repoFile !== undefined || f.generator !== undefined)).toBe(true);
      expect(differing.some((f) => /\.gguf$|^bin\//.test(f.path))).toBe(false);
    });

    it("measures forced tool calls on the same baseline, with the tables the gateway would send (INFER-701)", () => {
      const tools = parseCanaryConfig(readFileSync(TOOLS_PATH, "utf8"));
      expect(tools.loomBaseline).toEqual(config.loomBaseline);
      expect(tools.loom!.root).not.toBe(config.loom!.root);
      expect(tools.arms.map((arm) => [arm.suiteArgs.includes("--json-constraint"), arm.suiteArgs[1]!.split(",").includes("forced")])).toEqual([[true, true], [false, false], [false, true]]);
    });

    it("refuses trees whose weight files differ, also beyond the target's first shard", () => {
      const read = (tree: { manifest: string; manifestSha256: string }) => parseLoomManifest(readFileSync(tree.manifest, "utf8"), tree.manifestSha256);
      const [json, stock] = [read(config.loom!), read(config.loomBaseline!)];
      expect(loomWeightsProblem(json, stock)).toBeNull();
      const files = stock.files.map((f) => (f.path.endsWith("-00002-of-00002.gguf") ? { ...f, sha256: "0".repeat(64) } : f));
      expect(loomWeightsProblem(json, { ...stock, files })).toMatch(/different weight files/);
    });

    it("keeps the suite's compiled constraints up to date with the gateway's compiler", () => {
      expect(readFileSync(CASES_PATH, "utf8")).toBe(buildCases());
      expect(readFileSync(ATEM15_CASES_PATH, "utf8")).toBe(buildCases("atem15"));
    });

    it("refuses a baseline that is missing, unused, the same tree or other weights", () => {
      expect(changed((c) => { delete c.loomBaseline; })).toThrow(/pins none/);
      expect(changed((c) => { c.arms.splice(1, 1); })).toThrow(/loomBaseline is set but no arm/);
      expect(changed((c) => { c.loomBaseline = c.loom!; })).toThrow(/another tree/);
      expect(changed((c) => { delete c.loomBaseline!["targetSha256"]; })).toThrow(/same target weights/);
    });
  });

  it("refuses a manifest with another sha256 or an escaping path", () => {
    expect(() => parseLoomManifest("{}", "0".repeat(64))).toThrow(/sha256 does not match/);
    const text = JSON.stringify({ preset: "chat", files: [{ path: "bin/../../x", bytes: 1, sha256: "0".repeat(64) }] });
    expect(() => parseLoomManifest(text, sha(text))).toThrow(/unsafe or repeated path/);
  });

  it("never gives loom-serve a TCP port and turns its caches off", () => {
    const c = parseCanaryConfig(TEXT);
    const argv = loomArgv(c.loom!, "/run/d.json", "/run/s.sock");
    expect(argv.filter((a) => a.startsWith("--listen"))).toEqual(["--listen=unix:/run/s.sock"]);
    expect(argv).toContain("--memory_bytes=60gib");
    expect(loomDeployment("/r", "chat", c.model, c.arms[1]!.loom!)).toMatchObject({
      name: "qwen4-35b-a3b",
      definition: { draft_depth: 2, prefix_cache_capacity: 0, session_cache_capacity: 0, checkpoint_capacity: 0 },
    });
    expect(socketPathProblem(`/${"x".repeat(120)}`)).not.toBeNull();
  });

  it("reports evidence, never GO, for a run with Loom arms", () => {
    const passed = { required: true, skipped: null, serverReady: true, suiteExit: 0, suitePassed: 1, suiteTotal: 1, failedChecks: [], toolcallVerdict: null, serverStopped: true, error: null } as unknown as ArmResult;
    expect(canaryVerdict([passed], null, isEvidenceOnly(parseCanaryConfig(TEXT)))).toBe("EVIDENCE_ONLY");
  });
});

describe("pinned Loom tree", () => {
  it("accepts exactly the pinned files and refuses changed, extra, missing or linked ones", async () => {
    const good = stagedTree("x");
    expect((await verifyLoomTree(good.config.loom!.root, good.manifest)).problem).toBeNull();
    const cases: Array<[RegExp, (root: string) => void]> = [
      [/wrong sha256 for package\/parameter\/w.gguf/, (root) => writeFileSync(join(root, "package/parameter/w.gguf"), "other!!")],
      [/does not pin/, (root) => writeFileSync(join(root, "bin/extra.so"), "x")],
      [/other than regular files/, (root) => symlinkSync("/etc/passwd", join(root, "package/link"))],
    ];
    for (const [expected, change] of cases) {
      const t = stagedTree("x");
      change(t.config.loom!.root);
      const { problem } = await verifyLoomTree(t.config.loom!.root, t.manifest);
      expect(problem).toMatch(expected);
      expect(problem!.startsWith(LOOM_PROBLEM_PREFIX)).toBe(true);
    }
    const lacking = { ...good.manifest, files: [...good.manifest.files, { path: "package/gone", bytes: 1, sha256: "0".repeat(64) }] };
    expect((await verifyLoomTree(good.config.loom!.root, lacking)).problem).toMatch(/lacks package\/gone/);
  });
});

describe("Loom arm against a stand-in server", () => {
  it("relays only the test routes, runs the suite and closes the port", async () => {
    // Health is fine only when the deployment names the canary model; status shows it ready.
    const t = stagedTree(fakeServer(`
      const hit = q.method + " " + q.url;
      const log = (line) => require("node:fs").appendFileSync(arg("--model") + ".hits", line + "\\n");
      log(hit);
      if (q.method === "POST") { let body = ""; q.on("data", (c) => { body += c; }); q.on("end", () => { log("temperature " + JSON.parse(body).temperature); r.statusCode = 500; r.end("{}"); }); return; }
      if (hit === "GET /health") { r.statusCode = deployment.name === "qwen4-35b-a3b" ? 200 : 503; return r.end("{}"); }
      if (hit === "GET /v1/status") return r.end('{"data":[]}');
      r.statusCode = 500; r.end("{}");`));
    const pending = run(t, 5927, ["--only", "text", "--thinking-control", "none", "--suite-deadline", "20", "--timeout", "5", "--temperature", "0"]);
    const dir = join(t.dir, "loom-mtp2");
    let admin = 0;
    while (admin === 0) {
      admin = await fetch("http://127.0.0.1:5927/v1/models/register", { method: "POST", body: "{}" }).then((r) => r.status, () => 0);
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = await pending;
    expect(admin).toBe(404);
    expect(result.serverReady).toBe(true);
    expect(result.serverStopped).toBe(true);
    expect(await portClosed(5927)).toBe(true);
    const hits = readFileSync(join(dir, "loom-deployment.json.hits"), "utf8");
    expect(hits).toContain("POST /v1/chat/completions");
    expect(hits).toContain("temperature 0");
    expect(hits).not.toContain("register");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  }, 60_000);

  it("lets at most `rows` requests into the engine and starts the next when one ends or leaves (INFER-745)", async () => {
    const socket = join(mkdtempSync(join(tmpdir(), "loom-relay-")), "s");
    const held: ServerResponse[] = [];
    let inside = 0;
    let most = 0;
    const engine = createServer((q, r) => {
      if (q.method === "GET") return r.end(JSON.stringify({ data: [{ loom: { status: { active_requests: inside, queued_requests: 0 } } }] }));
      most = Math.max(most, (inside += 1));
      q.resume();
      held.push(r);
      // As the engine: a request whose client left keeps its row for a while.
      r.on("close", () => { if (r.writableFinished) inside -= 1; else setTimeout(() => { inside -= 1; }, 2_000); });
    });
    await new Promise<void>((done) => engine.listen(socket, done));
    const relay = await startLoomRelay(5929, socket, 2);
    const post = (signal?: AbortSignal, body = "{}"): Promise<string | null> =>
      fetch("http://127.0.0.1:5929/v1/chat/completions", { method: "POST", body, ...(signal === undefined ? {} : { signal }) }).then((r) => r.text(), () => null);
    const reached = async (n: number): Promise<void> => { for (let i = 0; i < 300 && held.length < n; i += 1) await new Promise((r) => setTimeout(r, 20)); expect(held.length).toBe(n); };
    const [leave, waiter] = [new AbortController(), new AbortController()];
    const first = [post(leave.signal), post()];
    await reached(2);
    const rest = [post(waiter.signal, JSON.stringify({ x: "a".repeat(900_000) })), post(), post()];
    await new Promise((r) => setTimeout(r, 300));
    expect(held.length).toBe(2);
    expect((await fetch("http://127.0.0.1:5929/health")).status).toBe(200); // never waits
    waiter.abort(); // leaves while it waits: never reaches the engine
    leave.abort();
    await reached(3);
    held.slice(1, 3).forEach((r) => r.end("ok"));
    await reached(4);
    held[3]!.end("ok");
    expect((await Promise.all([...first, ...rest])).filter((x) => x !== null)).toHaveLength(3);
    expect(most).toBe(2);
    // Steady requests of 0.6 s are both recent and counted: the place of one that left must still come back.
    held.length = 0;
    const gone = new AbortController();
    void post(gone.signal);
    await reached(1);
    gone.abort();
    let on = true;
    const steady = [1, 2, 3].map(async () => { while (on) await post(); });
    const answer = setInterval(() => { for (const r of held.slice(1)) if (!r.writableEnded) setTimeout(() => r.end("ok"), 600); }, 100);
    for (let i = 0; i < 400 && inside < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 4_000));
    let both = 0;
    for (let i = 0; i < 50; i += 1) { both += Number(inside === 2); await new Promise((r) => setTimeout(r, 20)); }
    on = false;
    await Promise.all(steady);
    clearInterval(answer);
    expect(both).toBeGreaterThan(25);
    expect(most).toBe(2);
    await stopLoomRelay(relay);
    engine.close();
  }, 20_000);

  it("captures a final status snapshot and residency-drop diagnostic when loom-serve loses capacity (INFER-745)", async () => {
    const t = stagedTree(fakeServer(`
      if (q.method === "POST") {
        globalThis.dropped = true;
        r.writeHead(503, { "content-type": "application/json" });
        return r.end(JSON.stringify({ error: { message: "model residency is waiting for capacity", type: "loom_route_error" } }));
      }
      if (q.url === "/health") return r.end("{}");
      if (q.url === "/v1/status") {
        const state = globalThis.dropped
          ? { registration: "waiting_for_capacity", status: { phase: "waiting_for_capacity", active_requests: 0, queued_requests: 0 } }
          : { registration: "ready", status: { phase: "idle", active_requests: 0, queued_requests: 0 } };
        return r.end(JSON.stringify({ data: [{ loom: state }] }));
      }
      r.statusCode = 404; r.end("{}");`));
    const result = await run(t, 5926, ["--only", "text", "--thinking-control", "none", "--suite-deadline", "20", "--timeout", "5", "--temperature", "0"]);
    const dir = join(t.dir, "loom-mtp2");
    expect(result.serverReady).toBe(true);
    expect(result.serverStopped).toBe(true);
    const statusPath = join(dir, "loom-status.jsonl");
    expect(existsSync(statusPath)).toBe(true);
    const statusLines = readFileSync(statusPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { phase?: string; answered: boolean; model: { registration: string } | null });
    const finalLine = statusLines.find((l) => l.phase === "final");
    expect(finalLine).toMatchObject({ answered: true, phase: "final", model: { registration: "waiting_for_capacity" } });
    expect(result.loomDiagnostic).toMatch(/residency loss detected/);
    expect(result.loomDiagnostic).toMatch(/waiting_for_capacity/);
    expect(result.loomDiagnostic).toMatch(/loom_route_error/);
    const diag = JSON.parse(readFileSync(join(dir, "loom-residency-diagnostic.json"), "utf8")) as { residencyDropped: boolean; routeErrorCount: number; finalStatusAnswered: boolean };
    expect(diag.residencyDropped).toBe(true);
    expect(diag.routeErrorCount).toBeGreaterThan(0);
    expect(diag.finalStatusAnswered).toBe(true);
  }, 60_000);

  it("stops at once with the reason when the model fails to load", async () => {
    const t = stagedTree(fakeServer(`
      if (q.url === "/v1/status") return r.end(JSON.stringify({ data: [{ loom: { registration: "failed", error: { message: "RESOURCE_EXHAUSTED" } } }] }));
      r.statusCode = 503; r.end("{}");`));
    const started = Date.now();
    const result = await run(t, 5922, ["--only", "text"]);
    expect(result.error).toMatch(/^the model failed to load/);
    expect(readFileSync(join(t.dir, "loom-mtp2/loom-load-failure.txt"), "utf8")).toBe("RESOURCE_EXHAUSTED\n");
    expect(result.serverReady).toBe(false);
    expect(result.serverStopped).toBe(true);
    expect(result.suiteExit).toBeNull();
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(loomLoadFailure("not json")).toBeNull();
    const line = (text: string | null): unknown => JSON.parse(loomStatusLine("t", 7, text));
    expect(line(JSON.stringify({ data: [{ loom: { registration: "ready", status: { phase: "idle" }, other: 1 } }] })))
      .toEqual({ at: "t", milliseconds: 7, answered: true, model: { registration: "ready", status: { phase: "idle" } } });
    expect(line("not json")).toMatchObject({ answered: true, model: null });
    expect(line(null)).toMatchObject({ answered: false, model: null });
    expect(JSON.parse(loomStatusLine("t", 7, null, "final"))).toEqual({ at: "t", milliseconds: 7, answered: false, phase: "final", model: null });
    expect(detectLoomResidencyIssue(JSON.stringify({ data: [{ loom: { registration: "ready", status: { phase: "idle" } } }] }), [], true))
      .toEqual({ residencyDropped: false, routeErrorCount: 0, summary: null });
    expect(detectLoomResidencyIssue(
      JSON.stringify({ data: [{ loom: { registration: "ready", status: { phase: "waiting_for_capacity" } } }] }),
      [JSON.stringify({ error: { message: "model residency is waiting for capacity", type: "loom_route_error" } })],
      true,
    )).toEqual({
      residencyDropped: true,
      routeErrorCount: 1,
      summary: "residency loss detected (status=waiting_for_capacity; 1 loom_route_error/waiting-for-capacity occurrence)",
    });
    // Never classify startup failure as mid-run residency loss when wasReady is false.
    expect(detectLoomResidencyIssue(
      JSON.stringify({ data: [{ loom: { registration: "failed", error: { message: "waiting for capacity" }, status: { phase: "waiting_for_capacity" } } }] }),
      [JSON.stringify({ error: { message: "model residency is waiting for capacity", type: "loom_route_error" } })],
      false,
    )).toEqual({ residencyDropped: false, routeErrorCount: 0, summary: null });
    // Structured status check avoids cross-key false positives.
    expect(detectLoomResidencyIssue(
      JSON.stringify({ data: [{ loom: { registration: "ready", status: { residency: "loaded", allow_eviction: true } } }] }),
      [],
      true,
    )).toEqual({ residencyDropped: false, routeErrorCount: 0, summary: null });
    // Null/non-JSON status still reports residency loss from multiple HTTP 503 evidence hits.
    const errBody = JSON.stringify({ error: { message: "model residency is waiting for capacity", type: "loom_route_error" } });
    expect(detectLoomResidencyIssue(null, [`${errBody}\n${errBody}`, errBody], true)).toEqual({
      residencyDropped: true,
      routeErrorCount: 3,
      summary: "residency loss detected (3 loom_route_error/waiting-for-capacity occurrences)",
    });
    expect(detectLoomResidencyIssue("not json", [errBody], true)).toEqual({
      residencyDropped: true,
      routeErrorCount: 1,
      summary: "residency loss detected (1 loom_route_error/waiting-for-capacity occurrence)",
    });
    const config = parseCanaryConfig(TEXT);
    const cleanArm = { label: "loom-mtp2", required: true, skipped: null, serverReady: true, loadSeconds: 10, suiteExit: 0, suitePassed: 1, suiteTotal: 1, failedChecks: [], toolcallVerdict: null, peakGttBytes: null, minUsableBytes: null, serverStopped: true, error: null };
    const cleanSummary = renderCanarySummary({ config, verdict: "EVIDENCE_ONLY", arms: [cleanArm], stopReason: null, windowClosed: true, closeError: null, residency: [] });
    expect(cleanSummary).not.toContain("Loom diagnostics:");
    const droppedSummary = renderCanarySummary({
      config,
      verdict: "EVIDENCE_ONLY",
      arms: [{ ...cleanArm, loomDiagnostic: "residency loss detected (registration=waiting_for_capacity)" }],
      stopReason: null,
      windowClosed: true,
      closeError: null,
      residency: [],
    });
    expect(droppedSummary).toContain("Loom diagnostics: loom-mtp2: residency loss detected (registration=waiting_for_capacity)");
  }, 60_000);

  it("enforces a hard total deadline in recordLoomStatusSnapshot against a slow-drip response (INFER-745)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loom-drip-"));
    const socket = join(dir, "s");
    const statusLog = join(dir, "loom-status.jsonl");
    const timers: NodeJS.Timeout[] = [];
    const server = createServer((_q, r) => {
      r.writeHead(200, { "content-type": "application/json" });
      r.write("{");
      const timer = setInterval(() => {
        if (!r.destroyed) r.write(" ");
      }, 40);
      timers.push(timer);
      r.on("close", () => clearInterval(timer));
    });
    await new Promise<void>((done) => server.listen(socket, done));
    try {
      const started = Date.now();
      const text = await recordLoomStatusSnapshot(socket, statusLog, 200, "final");
      expect(text).toBeNull();
      expect(Date.now() - started).toBeLessThan(1_000);
      const line = JSON.parse(readFileSync(statusLog, "utf8").trim()) as { answered: boolean; phase?: string; model: unknown };
      expect(line).toMatchObject({ answered: false, phase: "final", model: null });
    } finally {
      for (const t of timers) clearInterval(t);
      server.close();
    }
  });

  it("refuses a manifest that pins other target weights than the llama.cpp arm", async () => {
    const t = stagedTree("x");
    const result = await run({ ...t, config: { ...t.config, ggufSha256: "0".repeat(64) } }, 5923, ["--only", "text"]);
    expect(result.error!.startsWith(LOOM_PROBLEM_PREFIX)).toBe(true);
    expect(existsSync(join(t.dir, "loom-mtp2", "server.log"))).toBe(false);
    // Naming Loom's own target passes that check; a target the manifest lacks does not.
    for (const [target, refused] of [[sha("weights"), false], ["1".repeat(64), true]] as const) {
      const u = stagedTree("#!/bin/false\n");
      const other = await run({ ...u, config: { ...u.config, ggufSha256: "0".repeat(64), loom: { ...u.config.loom!, targetSha256: target } } }, 5923, ["--only", "text"]);
      expect(other.error!.startsWith(LOOM_PROBLEM_PREFIX)).toBe(refused);
    }
  });

  it("never starts a changed tree, and that stops the whole run even on an optional arm", async () => {
    const t = stagedTree("x");
    writeFileSync(join(t.config.loom!.root, "bin/loom-serve"), "y");
    const result = await run(t, 5921, ["--only", "text"]);
    expect(result.error).toMatch(/wrong sha256 for bin\/loom-serve/);
    expect(existsSync(join(t.dir, "loom-mtp2", "server.log"))).toBe(false);
    const trips: string[] = [];
    await runCanaryArmLoop({
      config: { ...t.config, arms: [{ ...t.config.arms[2]!, minChildSecondsLeft: 0 }] },
      childDeadlineAt: Date.now() + 1e6, signal: new AbortController().signal, getStopReason: () => null, trip: (r) => trips.push(r),
      checkWindow: async () => undefined, approvedGateway: undefined, readUsableBytes: async () => 100 * 1024 ** 3,
      executeArm: async () => result, skippedArm: () => result, activeServersCount: () => 0,
    });
    expect(trips).toEqual([result.error]);
  });
});

describe("stage-loom-canary.py", () => {
  function fixture(): { repo: string; root: string; local: string; stage: (...args: string[]) => ReturnType<typeof spawnSync> } {
    const repo = mkdtempSync(join(tmpdir(), "loom-stage-"));
    const [root, local] = [join(repo, "out/tree"), join(repo, "local.gguf")];
    writeFileSync(local, "weights");
    const wheel = join(repo, "out/tree.whl");
    mkdirSync(join(repo, "out"));
    execFileSync("python3", ["-I", "-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z: z.writestr('s/loom-serve','bin')", wheel]);
    const manifest = JSON.stringify({
      preset: "chat",
      sdk: { wheelUrl: "https://files.pythonhosted.org/none.whl", wheelSha256: sha(readFileSync(wheel)) },
      files: [
        { path: "bin/loom-serve", bytes: 3, sha256: sha("bin"), wheelMember: "s/loom-serve" },
        { path: "package/w.gguf", bytes: 7, sha256: sha("weights"), linkFrom: local },
      ],
    });
    writeFileSync(join(repo, "m.json"), manifest);
    writeFileSync(join(repo, "c.json"), JSON.stringify({ loom: { manifest: "m.json", manifestSha256: sha(manifest), root } }));
    return { repo, root, local, stage: (...args) => spawnSync("python3", ["-I", "scripts/stage-loom-canary.py", "--repo", repo, "--min-free-gb", "0", ...args, "c.json"], { encoding: "utf8" }) };
  }

  it("links the local weights, unpacks the SDK and is a no-op the second time", () => {
    const f = fixture();
    expect(f.stage("--dry-run").status).toBe(0);
    expect(existsSync(f.root)).toBe(false);
    expect(f.stage().status).toBe(0);
    expect(statSync(join(f.root, "package/w.gguf")).ino).toBe(statSync(f.local).ino);
    expect(statSync(join(f.root, "bin/loom-serve")).mode & 0o111).not.toBe(0);
    const again = f.stage();
    expect(again.status).toBe(0);
    expect(String(again.stdout).match(/^present/gm)).toHaveLength(2);
  });

  it("refuses a linked server that is not executable, before and after staging", () => {
    const f = fixture();
    const server = join(f.repo, "loom-serve");
    writeFileSync(server, "own", { mode: 0o644 });
    const manifest = JSON.stringify({ preset: "chat", sdk: {}, files: [{ path: "bin/loom-serve", bytes: 3, sha256: sha("own"), linkFrom: server }] });
    writeFileSync(join(f.repo, "m.json"), manifest);
    writeFileSync(join(f.repo, "c.json"), JSON.stringify({ loom: { manifest: "m.json", manifestSha256: sha(manifest), root: f.root } }));
    expect(String(f.stage().stderr)).toMatch(/not executable/);
    expect(existsSync(f.root)).toBe(false);
    chmodSync(server, 0o555);
    expect(f.stage().status).toBe(0);
    chmodSync(server, 0o444);
    expect(String(f.stage().stderr)).toMatch(/not executable/);
  });

  it("refuses differing local weights without a download, foreign files and too little disk", () => {
    const f = fixture();
    writeFileSync(f.local, "changed");
    expect(String(f.stage().stderr)).toMatch(/local copy is missing or differs/);
    const g = fixture();
    mkdirSync(join(g.root, "package"), { recursive: true });
    writeFileSync(join(g.root, "package/w.gguf"), "foreign");
    expect(String(g.stage().stderr)).toMatch(/exists with other content/);
    expect(readFileSync(join(g.root, "package/w.gguf"), "utf8")).toBe("foreign");
    expect(String(fixture().stage("--min-free-gb", "9999999").stderr)).toMatch(/less than/);
  });

  it("copies pinned repository files and generates the vocabulary from the staged tokenizer", () => {
    const f = fixture();
    const tokenizer = JSON.stringify({ added_tokens: [{ id: 2 }], model: { vocab: { a: 0, "\u0120b": 1, "<end>": 2 } } });
    const program = "// changed program\n";
    const [source, generated] = [join(f.repo, "source.json"), join(f.repo, "generated.loom")];
    writeFileSync(source, tokenizer);
    expect(spawnSync("python3", ["-I", "scripts/loom-constraint-vocabulary.py", source, generated], { encoding: "utf8" }).stderr).toBe("");
    const vocabulary = readFileSync(generated, "utf8");
    // "a", " b" and no text for the control token: offsets 0, 1, 3, 3.
    expect(vocabulary).toContain('bytes("00000000010000000300000003000000' + "00".repeat(8) + '612062")');
    const repoFile = "deploy/canary/loom/pkg/a.loom";
    mkdirSync(join(f.repo, "deploy/canary/loom/pkg"), { recursive: true });
    mkdirSync(join(f.repo, "scripts"));
    writeFileSync(join(f.repo, "scripts/loom-constraint-vocabulary.py"), readFileSync("scripts/loom-constraint-vocabulary.py"));
    writeFileSync(join(f.repo, repoFile), program);
    writeFileSync(join(f.repo, "tokenizer.json"), tokenizer);
    const pin = (path: string, text: string, more: object) => ({ path, bytes: Buffer.byteLength(text), sha256: sha(text), ...more });
    const write = (repo: string) => {
      const manifest = JSON.stringify({ preset: "chat", sdk: {}, files: [
        pin("package/v.loom", vocabulary, { generator: "constraint-vocabulary" }),
        pin("package/a.loom", program, { repoFile: repo }),
        pin("package/tokenizer.json", tokenizer, { linkFrom: join(f.repo, "tokenizer.json") }),
      ] });
      writeFileSync(join(f.repo, "m.json"), manifest);
      writeFileSync(join(f.repo, "c.json"), JSON.stringify({ loom: { manifest: "m.json", manifestSha256: sha(manifest), root: f.root } }));
    };
    write("deploy/canary/loom/../../../tokenizer.json");
    expect(String(f.stage().stderr)).toMatch(/unsafe repository path/);
    write(repoFile);
    const staged = f.stage();
    expect(staged.stderr).toBe("");
    expect(readFileSync(join(f.root, "package/v.loom"), "utf8")).toBe(vocabulary);
    expect(readFileSync(join(f.root, "package/a.loom"), "utf8")).toBe(program);
    writeFileSync(join(f.repo, repoFile), "// other\n");
    expect(f.stage().status).toBe(0);
    expect(readFileSync(join(f.root, "package/a.loom"), "utf8")).toBe(program);

    // The tool variant of the table gives the two call tags a byte each.
    const calls = JSON.stringify({ added_tokens: [{ id: 2, content: "<tool_call>" }, { id: 3, content: "</tool_call>" }], model: { vocab: { a: 0, b: 1 } } });
    writeFileSync(join(f.repo, "tokenizer.json"), calls);
    writeFileSync(source, calls);
    expect(spawnSync("python3", ["-I", "scripts/loom-constraint-vocabulary.py", source, generated, "--tool-call"], { encoding: "utf8" }).stderr).toBe("");
    const manifest = JSON.stringify({ preset: "chat", sdk: {}, files: [
      pin("package/v.loom", readFileSync(generated, "utf8"), { generator: "constraint-vocabulary-tools" }),
      pin("package/tokenizer.json", calls, { linkFrom: join(f.repo, "tokenizer.json") }),
    ] });
    writeFileSync(join(f.repo, "m.json"), manifest);
    writeFileSync(join(f.repo, "c.json"), JSON.stringify({ loom: { manifest: "m.json", manifestSha256: sha(manifest), root: join(f.repo, "tools") } }));
    expect(f.stage().stderr).toBe("");
    expect(readFileSync(join(f.repo, "tools/package/v.loom"), "utf8")).toContain("6162fffe");
  });

  it("stages the baseline first and never downloads what it should hold", () => {
    const f = fixture();
    const pin = (path: string, text: string, more: object) => ({ path, bytes: text.length, sha256: sha(text), ...more });
    const baselineRoot = join(f.repo, "baseline");
    writeFileSync(join(f.repo, "source.gguf"), "weights");
    const tree = (name: string, root: string, linkFrom: string) => {
      const manifest = JSON.stringify({ preset: "chat", sdk: {}, files: [pin("package/w.gguf", "weights", { linkFrom, url: "https://huggingface.co/x" })] });
      writeFileSync(join(f.repo, name), manifest);
      return { manifest: name, manifestSha256: sha(manifest), root };
    };
    writeFileSync(join(f.repo, "c.json"), JSON.stringify({
      loom: tree("m.json", f.root, join(baselineRoot, "package/w.gguf")), loomBaseline: tree("b.json", baselineRoot, join(f.repo, "source.gguf")),
    }));
    expect(String(f.stage().stderr)).toMatch(/stage it first with --baseline/);
    expect(f.stage("--baseline").status).toBe(0);
    expect(f.stage().status).toBe(0);
    expect(readFileSync(join(f.root, "package/w.gguf"), "utf8")).toBe("weights");
  });
});
