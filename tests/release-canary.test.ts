import { chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CANARY_LIMITS,
  armPassed,
  buildCanaryArmProvenance,
  canaryVerdict,
  floorViolation,
  hostAnomaly,
  isEvidenceOnly,
  parseCanaryConfig,
  parseProcStatusRssBytes,
  parseVmstatSwapPages,
  readBenchmarkReport,
  readBenchmarkSummary,
  readSuiteResults,
  renderCanarySummary,
  fenceTooShortProblem,
  lateStartProblem,
  residencyProblems,
  unitLatestEndMs,
  startFloorViolation,
  serverArgv,
  suiteArgv,
  toolcallRunArgv,
  gatewayStripsToolChoiceNone,
  toolChoiceNoneModeProblem,
  pinnedInputsProblems,
  residentDriftProblem,
  gatewayRevisionProblem,
  startToolChoiceNoneCheck,
  toolcallVerdict,
  type ArmResult,
  type GuardBaseline,
} from "../src/homeserver/release-canary.js";
import type { HostSample, ProtectedUnitState } from "../src/homeserver/gate-b-calibration.js";
import { benchmarkArgv, boundFetch, DRAFT_PROBLEM_PREFIX, GATEWAY_DRIFT_PREFIX, hashRuntimeBundleNoFollow, MMPROJ_PROBLEM_PREFIX, MODEL_PROBLEM_PREFIX, pinnedFileProblem, portClosed, runArm, runCanaryArmLoop, RUNTIME_PROBLEM_PREFIX, SELF_REVOKE_ALIAS, windowTtlSeconds } from "../scripts/release-canary.js";
import { validateServerFixtures, validateServerProvenance } from "../src/homeserver/strix-server-benchmark.js";
import { compareStrixServerReports } from "../src/homeserver/strix-benchmark-comparison.js";

const TEXT = readFileSync(new URL("./fixtures/canary-lfm3.json", import.meta.url), "utf8");

function mutate(fn: (c: Record<string, unknown>) => void): string {
  const c = JSON.parse(TEXT) as Record<string, unknown>;
  fn(c);
  return JSON.stringify(c);
}

function arms(c: Record<string, unknown>): Array<Record<string, unknown>> {
  return c["arms"] as Array<Record<string, unknown>>;
}

describe("canary config", () => {
  it("accepts the reviewed INFER-583 config", () => {
    const c = parseCanaryConfig(TEXT);
    expect(c.model).toBe("lfm3-1.7b");
    expect(c.ggufSha256).toBe("8f6b24182258205e9e01e21f1f24a1f208c1e8115578825d202ce39976af20b6");
    expect(c.windowSeconds).toBeLessThanOrEqual(CANARY_LIMITS.maxWindowSeconds);
    expect(c.arms.map((a) => [a.label, a.required])).toEqual([["f16-nothink", true]]);
    expect(c.arms[0]!.serverArgs.slice(-2)).toEqual(["--reasoning", "off"]);
  });

  it.each([
    ["a reserved server flag", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--host", "0.0.0.0"]; }],
    ["a reserved flag with =", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--port=8091"]; }],
    ["an api key flag", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--api-key-file", "/x"]; }],
    ["an argparse abbreviation of --base-url", (c: Record<string, unknown>) => { arms(c)[0]!["suiteArgs"] = ["--base", "http://127.0.0.1:8091"]; }],
    ["an argparse abbreviation of --creative-out", (c: Record<string, unknown>) => { arms(c)[0]!["suiteArgs"] = ["--creative", "/home/magnus/x.html"]; }],
    ["an unknown server flag", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--rpc", "10.0.0.1:50052"]; }],
    ["a window too short for cleanup", (c: Record<string, unknown>) => { c["windowSeconds"] = 1800; }],
    ["a suite base-url override", (c: Record<string, unknown>) => { arms(c)[0]!["suiteArgs"] = ["--base-url", "http://127.0.0.1:8080"]; }],
    ["a shell metacharacter", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["-c", "1;rm"]; }],
    ["a GGUF outside /home/magnus", (c: Record<string, unknown>) => { c["gguf"] = "/etc/passwd"; }],
    ["a path with ..", (c: Record<string, unknown>) => { c["runtimeBin"] = "/home/magnus/../root/x"; }],
    ["a port outside the canary range", (c: Record<string, unknown>) => { c["port"] = 8091; }],
    ["a window over 90 minutes", (c: Record<string, unknown>) => { c["windowSeconds"] = 7200; }],
    ["an unknown field", (c: Record<string, unknown>) => { c["extra"] = 1; }],
    ["an unknown arm field", (c: Record<string, unknown>) => { arms(c)[0]!["env"] = {}; }],
    ["no required arm", (c: Record<string, unknown>) => { arms(c)[0]!["required"] = false; }],
    ["a required arm after an optional one", (c: Record<string, unknown>) => { (c["arms"] as unknown[]).unshift({ ...arms(c)[0]!, label: "opt", required: false }); }],
    ["duplicate labels", (c: Record<string, unknown>) => { (c["arms"] as unknown[]).push({ ...arms(c)[0]!, required: false }); }],
    ["--reasoning-format (leaves thoughts in content)", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--reasoning-format", "none"]; }],
    ["--reasoning-budget-message", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--reasoning-budget-message", "x"]; }],
    ["--chat-template", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--chat-template", "chatml"]; }],
    ["a flag=value form", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--reasoning-budget=0"]; }],
    ["a negative value", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--reasoning-budget", "-1"]; }],
    ["a bad sha256", (c: Record<string, unknown>) => { c["ggufSha256"] = "abc"; }],
    ["a draft model path (only built-in MTP is allowed)", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--spec-draft-model", "/home/magnus/x.gguf"]; }],
    ["a draft model download", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--spec-draft-hf", "x/y"]; }],
    ["a start floor below the running floor", (c: Record<string, unknown>) => { c["minStartUsableGiB"] = 4; }],
    ["a start floor above the host", (c: Record<string, unknown>) => { c["minStartUsableGiB"] = 200; }],
    ["an explicit null start floor", (c: Record<string, unknown>) => { c["minStartUsableGiB"] = null; }],
    ["a speculative type other than built-in MTP", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--spec-type", "ngram-mod"]; }],
    ["a non-numeric draft length", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--spec-draft-n-max", "--jinja"]; }],
    ["a draft length over 16", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--spec-draft-n-max", "64"]; }],
    ["--spec-type without a value", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--spec-type"]; }],
    ["a fractional start floor", (c: Record<string, unknown>) => { c["minStartUsableGiB"] = 60.5; }],
  ])("refuses %s", (_name, fn) => {
    expect(() => parseCanaryConfig(mutate(fn))).toThrow(/canary config/);
  });

  it("accepts the reviewed INFER-637 NemoChonk Nano config (kept as a fixture)", () => {
    const c = parseCanaryConfig(readFileSync(new URL("./fixtures/canary-nemochonk.json", import.meta.url), "utf8"));
    expect(c.ticket).toBe("INFER-637");
    expect(c.ggufSha256).toBe("53b0abb97ec5ca6525bcfe12ff88abf8aa6dee3ea8633bfe5a3e615c3260a514");
    expect(c.runtimeBin).toBe("/home/magnus/llama.cpp/releases/87a9305f08205364d0b1c3fcee77ef72f6477501/bin/llama-server");
    expect(c.minStartUsableGiB).toBe(72);
    expect(c.arms.map((a) => [a.label, a.required])).toEqual([["bf16-mxfp4", true], ["nomtp", false], ["mtp2", false]]);
    // The MTP arm differs from its control only by the speculative flags.
    const [control, mtp] = [c.arms[1]!, c.arms[2]!];
    expect(mtp.serverArgs).toEqual([...control.serverArgs, "--spec-type", "draft-mtp", "--spec-draft-n-max", "2"]);
    expect(mtp.suiteArgs).toEqual(control.suiteArgs);
  });

  it("accepts the reviewed live config (INFER-637 NemoChonk canary 2)", () => {
    const c = parseCanaryConfig(readFileSync(new URL("../deploy/canary/current.json", import.meta.url), "utf8"));
    expect(c.ticket).toBe("INFER-637");
    expect(c.ggufSha256).toBe("53b0abb97ec5ca6525bcfe12ff88abf8aa6dee3ea8633bfe5a3e615c3260a514");
    expect(c.runtimeBin).toBe("/home/magnus/llama.cpp/releases/87a9305f08205364d0b1c3fcee77ef72f6477501/bin/llama-server");
    expect(c.minStartUsableGiB).toBe(72);
    // mtp2 runs before its control so the MTP measurement is the one a short window keeps.
    expect(c.arms.map((a) => [a.label, a.required])).toEqual([["bf16-mxfp4", true], ["mtp2", false], ["nomtp", false]]);
    // The MTP arm differs from its control only by the speculative flags.
    const [mtp, control] = [c.arms[1]!, c.arms[2]!];
    expect(mtp.serverArgs).toEqual([...control.serverArgs, "--spec-type", "draft-mtp", "--spec-draft-n-max", "2"]);
    expect(mtp.suiteArgs).toEqual(control.suiteArgs);
    expect(mtp.minChildSecondsLeft).toBe(control.minChildSecondsLeft);
    // Startup must fit between the start floor and the suite deadline.
    expect(mtp.suiteArgs[mtp.suiteArgs.indexOf("--suite-deadline") + 1]).toBe("600");
    expect(mtp.minChildSecondsLeft).toBe(900);
    // The template always thinks: the needle answers need room (canary 1 capped them at 50 tokens).
    const bf16 = c.arms[0]!.suiteArgs;
    expect(bf16[bf16.indexOf("--long-max-tokens") + 1]).toBe("2048");
  });

  it("refuses a unit that starts more than 60 s after the planned start", () => {
    const end = Date.parse("2026-12-21T01:30:00Z");
    expect(lateStartProblem(end - 5400_000 + 30_000, end, 5400)).toBeNull();
    expect(lateStartProblem(end - 5400_000 + 61_000, end, 5400)).toMatch(/61 s after the planned start/);
  });

  it("starts no server unless the granted fence outlives the unit's latest end", () => {
    const end = Date.parse("2026-12-21T01:30:00Z");
    for (const win of [2400, 5400]) {
      // The runner requests a fence ending 180 s before the window end: that must suffice.
      expect(fenceTooShortProblem(end - 180_000, end, win)).toBeNull();
      expect(unitLatestEndMs(end, win) + 60_000).toBeLessThanOrEqual(end - 180_000);
      // A gateway that grants less is refused.
      expect(fenceTooShortProblem(end - 600_000, end, win)).toMatch(/granted fence ends/);
    }
    expect(fenceTooShortProblem(Number.NaN, end, 5400)).toMatch(/unreadable/);
    // Realistic grants: the runner asks for a whole-second TTL at any millisecond of the unit's
    // allowed start delay, and the gateway opens the fence some time after the request.
    for (const win of [2400, 5400]) {
      const plannedStart = end - win * 1000;
      for (const startDelayMs of [0, 123, 999, 30_500, 60_000]) {
        for (const openLatencyMs of [0, 250, 2_000]) {
          const requestAt = plannedStart + startDelayMs;
          const ttl = windowTtlSeconds(requestAt, end, win);
          const expiresAt = requestAt + openLatencyMs + ttl * 1000;
          expect(fenceTooShortProblem(expiresAt, end, win)).toBeNull();
        }
      }
    }
  });

  it("defaults the start floor to the running floor and enforces a configured one", () => {
    const base = parseCanaryConfig(TEXT);
    expect(base.minStartUsableGiB).toBe(CANARY_LIMITS.minStartUsableGiB);
    const big = parseCanaryConfig(mutate((c) => { c["minStartUsableGiB"] = 72; }));
    expect(big.minStartUsableGiB).toBe(72);
    expect(startFloorViolation(big, 80 * 1024 ** 3)).toBeNull();
    expect(startFloorViolation(big, 71.5 * 1024 ** 3)).toBe("usable memory 71.5 GiB is below the start floor of 72 GiB");
    expect(startFloorViolation(base, 8 * 1024 ** 3)).toBeNull();
  });

  it("accepts the reviewed INFER-647 Glimmer 1.5 INT4 + DFlash-2 config (kept as a fixture)", () => {
    const c = parseCanaryConfig(readFileSync(new URL("./fixtures/canary-glimmer15.json", import.meta.url), "utf8"));
    expect(c.ticket).toBe("INFER-647");
    expect(c.ggufSha256).toBe("ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91");
    expect(c.draftGgufSha256).toBe("f60ab6dee1087d830cea161e8b9aa0190fe4e1dd857a78caa892aa2664f461d2");
    expect(c.arms.map((a) => [a.label, a.required])).toEqual([["int4", true], ["dflash15", true], ["dflash8", false]]);
    // Matched arms: each DFlash arm differs from the control only by the speculative flags, and the
    // shared suite settings (prompt sizes, output budget, thinking control) are identical.
    const [control, d15, d8] = c.arms as [typeof c.arms[0], typeof c.arms[0], typeof c.arms[0]];
    expect(d15.serverArgs).toEqual([...control.serverArgs, "--spec-type", "draft-dflash", "--spec-draft-n-max", "15", "-ngld", "999"]);
    expect(d8.serverArgs).toEqual([...control.serverArgs, "--spec-type", "draft-dflash", "--spec-draft-n-max", "8", "-ngld", "999"]);
    expect(d15.suiteArgs).toEqual(control.suiteArgs);
    expect(d8.suiteArgs.slice(2, -2)).toEqual(control.suiteArgs.slice(2, -2));
    // The control arm never loads the drafter; every DFlash arm gets it once, right after -m.
    expect(serverArgv(c, control)).not.toContain("-md");
    for (const arm of c.arms.slice(1)) {
      const argv = serverArgv(c, arm);
      expect(argv.slice(1, 5)).toEqual(["-m", c.gguf, "-md", c.draftGguf]);
      expect(argv.filter((a) => a === "-md")).toHaveLength(1);
    }
  });

  it("accepts the INFER-647 Glimmer 1.5 INT4 + vision canary config and pins mmproj (INFER-647)", () => {
    const c = parseCanaryConfig(readFileSync(new URL("../deploy/canary/infer-647-glimmer15-int4.json", import.meta.url), "utf8"));
    expect(c.ticket).toBe("INFER-647");
    expect(c.model).toBe("muse-glimmer-1.5-30b");
    expect(c.ggufSha256).toBe("ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91");
    expect(c.mmprojSha256).toBe("c4710bf65bd1434e801932207a8912944b0b00153c748949fd76b266f7e5eb48");
    expect(c.arms).toHaveLength(1);
    expect(c.arms[0]!.label).toBe("int4-vision");
    const argv = serverArgv(c, c.arms[0]!);
    expect(argv.slice(1, 5)).toEqual(["-m", c.gguf, "-mm", c.mmproj]);
    expect(argv.filter((a) => a === "-mm")).toHaveLength(1);
    expect(c.arms[0]!.suiteArgs).toContain("--thinking-control");
    expect(c.arms[0]!.suiteArgs).toContain("effort-low");
    expect(c.arms[0]!.suiteArgs).toContain("--text-max-tokens");
    expect(c.arms[0]!.suiteArgs).toContain("--image-max-tokens");
  });

  it("accepts the INFER-744 Glimmer 1.5 DFlash drafter verification gate config", () => {
    const c = parseCanaryConfig(readFileSync(new URL("../deploy/canary/infer-744-glimmer-drafter-gate.json", import.meta.url), "utf8"));
    const prev = parseCanaryConfig(readFileSync(new URL("../deploy/canary/infer-744-glimmer-draft-and-loom.json", import.meta.url), "utf8"));
    const vision = parseCanaryConfig(readFileSync(new URL("../deploy/canary/infer-647-glimmer15-int4.json", import.meta.url), "utf8"));
    expect(c.ticket).toBe("INFER-744");
    expect(c.model).toBe("muse-glimmer-1.5-30b");
    expect(c.gguf).toBe(prev.gguf);
    expect(c.ggufSha256).toBe(prev.ggufSha256);
    expect(c.draftGguf).toBe(prev.draftGguf);
    expect(c.draftGgufSha256).toBe(prev.draftGgufSha256);
    expect(c.mmproj).toBe(vision.mmproj);
    expect(c.mmprojSha256).toBe(vision.mmprojSha256);
    expect(c.runtimeBin).toBe(prev.runtimeBin);
    expect(c.windowSeconds).toBe(3600);
    expect(c.minStartUsableGiB).toBe(32);
    expect(isEvidenceOnly(c)).toBe(false);
    expect(c.arms).toHaveLength(1);
    const arm = c.arms[0]!;
    const prevArm = prev.arms.find((a) => a.label === "llama-draft6")!;
    expect(arm.label).toBe("llama-draft6");
    expect(arm.required).toBe(true);
    expect(arm.serverArgs).toEqual(prevArm.serverArgs);
    expect(arm.toolcallTrials).toBe(3);
    const argv = serverArgv(c, arm);
    expect(argv.slice(1, 7)).toEqual(["-m", c.gguf, "-md", c.draftGguf, "-mm", c.mmproj]);
    expect(argv.filter((a) => a === "-md")).toHaveLength(1);
    expect(argv.filter((a) => a === "-mm")).toHaveLength(1);
    const onlyIdx = arm.suiteArgs.indexOf("--only");
    expect(onlyIdx).toBeGreaterThanOrEqual(0);
    expect(arm.suiteArgs[onlyIdx + 1]!.split(",")).toEqual(["text", "image", "json", "forced"]);
    expect(arm.suiteArgs).toContain("--thinking-control");
    expect(arm.suiteArgs).toContain("effort-low");
    expect(arm.suiteArgs).toContain("--text-max-tokens");
    expect(arm.suiteArgs).toContain("--image-max-tokens");
  });

  it("accepts the INFER-768 Glimmer Thinkingless + DFlash + vision canary config", () => {
    const c = parseCanaryConfig(readFileSync(new URL("../deploy/canary/infer-768-glimmer-thinkingless-dflash.json", import.meta.url), "utf8"));
    expect(c.ticket).toBe("INFER-768");
    expect(c.model).toBe("muse-glimmer-1.5-30b");
    expect(isEvidenceOnly(c)).toBe(false);
    expect(c.gguf).toBe("/home/magnus/models/muse-glimmer-1.5-30b-thinkingless/Muse-Glimmer-1.5-30B-Thinkingless-Q4_K_M.gguf");
    expect(c.ggufSha256).toBe("0acd1cb62b6f9cbfd421e7ddaf9306a12818931addf1278238d7401f69dae5c2");
    expect(c.draftGguf).toBe("/home/magnus/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf");
    expect(c.draftGgufSha256).toBe("f60ab6dee1087d830cea161e8b9aa0190fe4e1dd857a78caa892aa2664f461d2");
    expect(c.mmproj).toBe("/home/magnus/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf");
    expect(c.mmprojSha256).toBe("c4710bf65bd1434e801932207a8912944b0b00153c748949fd76b266f7e5eb48");
    expect(c.runtimeBin).toBe("/home/magnus/llama.cpp/releases/055a5ff6dc75d2d1bd8b98ea808ee3dac367a904/bin/llama-server");
    expect(c.port).toBe(5924);
    expect(c.windowSeconds).toBe(3600);
    expect(c.minStartUsableGiB).toBe(32);
    expect(c.arms).toHaveLength(1);
    const arm = c.arms[0]!;
    expect(arm.label).toBe("thinkless-draft6");
    expect(arm.required).toBe(true);
    expect(arm.toolcallTrials).toBe(3);
    expect(arm.serverArgs.slice(-6)).toEqual(["--spec-type", "draft-dflash", "--spec-draft-n-max", "6", "-ngld", "999"]);
    const argv = serverArgv(c, arm);
    expect(argv.slice(0, 7)).toEqual([c.runtimeBin, "-m", c.gguf, "-md", c.draftGguf, "-mm", c.mmproj]);
    expect(argv.filter((a) => a === "-md")).toHaveLength(1);
    expect(argv.filter((a) => a === "-mm")).toHaveLength(1);
    expect(arm.suiteArgs).toEqual([
      "--only", "text,speed,image,json,forced",
      "--speed-prompts", "4000,16000",
      "--speed-tasks", "story,code",
      "--speed-reps", "2",
      "--json-reps", "2",
      "--thinking-control", "effort-low",
      "--text-max-tokens", "1024",
      "--image-max-tokens", "1024",
      "--max-tokens", "1024",
      "--temperature", "0",
      "--suite-deadline", "1800",
    ]);
  });

  describe("pinned multimodal projector (mmproj, INFER-647)", () => {
    const MMPROJ = "/home/magnus/models/mmproj.gguf";
    const SHA = "b".repeat(64);
    it.each([
      ["mmproj without sha256", (c: Record<string, unknown>) => { c["mmproj"] = MMPROJ; }],
      ["mmproj sha256 without path", (c: Record<string, unknown>) => { c["mmprojSha256"] = SHA; }],
      ["mmproj outside /home/magnus", (c: Record<string, unknown>) => { c["mmproj"] = "/tmp/m.gguf"; c["mmprojSha256"] = SHA; }],
      ["mmproj with ..", (c: Record<string, unknown>) => { c["mmproj"] = "/home/magnus/../root/m.gguf"; c["mmprojSha256"] = SHA; }],
      ["mmproj equal to gguf", (c: Record<string, unknown>) => { c["mmproj"] = c["gguf"]; c["mmprojSha256"] = SHA; }],
      ["mmproj equal to draftGguf", (c: Record<string, unknown>) => { c["draftGguf"] = MMPROJ; c["draftGgufSha256"] = SHA; arms(c)[0]!["serverArgs"] = ["--spec-type", "draft-dflash"]; c["mmproj"] = MMPROJ; c["mmprojSha256"] = SHA; }],
      ["bad mmproj sha256", (c: Record<string, unknown>) => { c["mmproj"] = MMPROJ; c["mmprojSha256"] = "xyz"; }],
      ["null mmproj", (c: Record<string, unknown>) => { c["mmproj"] = null; c["mmprojSha256"] = SHA; }],
      ["non-canonical mmproj path", (c: Record<string, unknown>) => { c["mmproj"] = "/home/magnus//models/m.gguf"; c["mmprojSha256"] = SHA; }],
      ["mmproj combined with a benchmark arm", (c: Record<string, unknown>) => {
        c["mmproj"] = MMPROJ;
        c["mmprojSha256"] = SHA;
        arms(c)[0]!["serverArgs"] = ["-c", "8192", "-np", "1", "--cache-ram", "2048", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192", "--cache-idle-slots"];
        arms(c)[0]!["benchmark"] = { fixtures: "docs/experiments/qwen4-parallel-batching-fixtures.json", concurrency: [1], repetitions: 1, quant: "Q4_K_M", runtimeCommit: "a".repeat(40) };
      }],
    ])("refuses %s", (_name, fn) => {
      expect(() => parseCanaryConfig(mutate(fn))).toThrow(/canary config/);
    });
  });

  describe("separate draft model (DFlash)", () => {
    const DRAFT = "/home/magnus/models/d.gguf";
    const SHA = "a".repeat(64);
    const withDraft = (c: Record<string, unknown>, serverArgs: string[]): void => {
      c["draftGguf"] = DRAFT;
      c["draftGgufSha256"] = SHA;
      arms(c)[0]!["serverArgs"] = serverArgs;
    };

    it("accepts DFlash and DFlash2 with a pinned draft and adds -md only to those arms", () => {
      for (const type of ["draft-dflash", "draft-dflash2"]) {
        const c = parseCanaryConfig(mutate((x) => withDraft(x, ["-c", "8192", "--spec-type", type, "--spec-draft-n-max", "15", "-ngld", "999"])));
        expect(c.draftGguf).toBe(DRAFT);
        expect(serverArgv(c, c.arms[0]!).slice(1, 5)).toEqual(["-m", c.gguf, "-md", DRAFT]);
      }
      const mtp = parseCanaryConfig(mutate((x) => withDraft(x, ["-c", "8192", "--spec-type", "draft-mtp"]) || arms(x).push({ ...arms(x)[0]!, label: "d", required: false, serverArgs: ["--spec-type", "draft-dflash"] })));
      expect(serverArgv(mtp, mtp.arms[0]!)).not.toContain("-md");
      const plain = parseCanaryConfig(TEXT);
      expect(plain.draftGguf).toBeNull();
      expect(serverArgv(plain, plain.arms[0]!)).not.toContain("-md");
    });

    it.each([
      ["DFlash without a pinned draft", (c: Record<string, unknown>) => { arms(c)[0]!["serverArgs"] = ["--spec-type", "draft-dflash"]; }],
      ["a draft path without its sha256", (c: Record<string, unknown>) => { c["draftGguf"] = DRAFT; }],
      ["a draft sha256 without its path", (c: Record<string, unknown>) => { c["draftGgufSha256"] = SHA; }],
      ["a draft outside /home/magnus", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["draftGguf"] = "/tmp/d.gguf"; }],
      ["a draft path with ..", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["draftGguf"] = "/home/magnus/../root/d.gguf"; }],
      ["a draft equal to the main GGUF", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["draftGguf"] = c["gguf"]; }],
      ["a bad draft sha256", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["draftGgufSha256"] = "abc"; }],
      ["a null draft", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["draftGguf"] = null; }],
      ["a pinned draft no arm uses", (c: Record<string, unknown>) => { withDraft(c, ["-c", "8192"]); }],
      ["a draft path in argv", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash", "-md", DRAFT]); }],
      ["n-gram speculation even with a draft", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "ngram-mod"]); }],
      ["two spec types", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash", "--spec-type", "draft-mtp"]); }],
      ["-ngld without DFlash", (c: Record<string, unknown>) => { withDraft(c, ["-ngld", "999"]); arms(c).push({ ...arms(c)[0]!, label: "d", required: false, serverArgs: ["--spec-type", "draft-dflash"] }); }],
      ["a non-numeric -ngld", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash", "-ngld", "all"]); }],
      ["an -ngld over 999", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash", "-ngld", "1000"]); }],
      ["a duplicate -ngld", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash", "-ngld", "999", "-ngld", "0"]); }],
      ["a duplicate draft length", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash", "--spec-draft-n-max", "15", "--spec-draft-n-max", "4"]); }],
      ["a non-canonical draft path (//)", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["draftGguf"] = "/home/magnus//models/d.gguf"; }],
      ["a non-canonical draft path (/./)", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["draftGguf"] = "/home/magnus/./models/d.gguf"; }],
      ["a non-canonical gguf that names the draft", (c: Record<string, unknown>) => { withDraft(c, ["--spec-type", "draft-dflash"]); c["gguf"] = "/home/magnus/models//d.gguf"; }],
    ])("refuses %s", (_name, fn) => {
      expect(() => parseCanaryConfig(mutate(fn))).toThrow(/canary config/);
    });
  });

  it("accepts the thinking controls", () => {
    for (const extra of [["--reasoning", "off"], ["--reasoning-budget", "0"], ["--reasoning", "off", "--reasoning-budget", "0"]]) {
      expect(() => parseCanaryConfig(mutate((c) => { arms(c)[0]!["serverArgs"] = ["-c", "8192", ...extra]; }))).not.toThrow();
    }
  });

  it("builds loopback-only argv and never passes the key", () => {
    const c = parseCanaryConfig(TEXT);
    const arm = c.arms[0]!;
    const server = serverArgv(c, arm);
    expect(server.slice(0, 10)).toEqual([c.runtimeBin, "-m", c.gguf, "--alias", "lfm3-1.7b", "--host", "127.0.0.1", "--port", "5921", "--no-webui"]);
    expect(server).toContain("262144");
    const suite = suiteArgv("/usr/bin/python3", "/repo", c, arm, "/out/suite");
    expect(suite.slice(0, 9)).toEqual(["/usr/bin/python3", "-I", "/repo/scripts/release-canary-suite.py", "--base-url", "http://127.0.0.1:5921", "--model", "lfm3-1.7b", "--out-dir", "/out/suite"]);
    expect(toolcallRunArgv("/usr/bin/python3", "/repo", c, arm, "/out/t.jsonl", false)).toContain("http://127.0.0.1:5921/v1");
    // INFER-608: the gateway-forwarded tool_choice none mode only when the serving gateway strips.
    expect(toolcallRunArgv("/usr/bin/python3", "/repo", c, arm, "/out/t.jsonl", false)).not.toContain("--gateway-tool-choice-none");
    expect(toolcallRunArgv("/usr/bin/python3", "/repo", c, arm, "/out/t.jsonl", true)).toContain("--gateway-tool-choice-none");
    expect(gatewayStripsToolChoiceNone({ active: false, toolChoiceNone: "strip-tools-v1" })).toBe(true);
    // The confirmed mode from the dry run must match the live one at start.
    expect(toolChoiceNoneModeProblem("gateway", true)).toBeNull();
    expect(toolChoiceNoneModeProblem("raw", false)).toBeNull();
    expect(toolChoiceNoneModeProblem("raw", true)).toMatch(/changed since the dry run/);
    expect(toolChoiceNoneModeProblem("gateway", false)).toMatch(/changed since the dry run/);
    expect(toolChoiceNoneModeProblem(undefined, true)).toMatch(/missing or invalid/);
    expect(toolChoiceNoneModeProblem("yes", false)).toMatch(/missing or invalid/);
    // At start, an unusable status stops preflight with the mode unknown, whatever was confirmed.
    const ok = { active: false, toolChoiceNone: "strip-tools-v1" };
    expect(startToolChoiceNoneCheck([], ok, "gateway")).toEqual({ problems: [], mode: true });
    expect(startToolChoiceNoneCheck([], { active: false }, "raw")).toEqual({ problems: [], mode: false });
    for (const statusProblem of ["the key check failed: timeout", "the key check returned HTTP 502", "the window status is malformed", "a maintenance window is already active"]) {
      for (const confirmed of ["raw", "gateway"]) {
        const r = startToolChoiceNoneCheck([statusProblem], ok, confirmed);
        expect(r.mode).toBeNull();
        expect(r.problems).toEqual([`gateway status at start: ${statusProblem}`]);
      }
    }
    for (const h of [null, {}, { ok: true }, { toolChoiceNone: "strip-tools-v0" }, { toolChoiceNone: true }, "strip-tools-v1"]) {
      expect(gatewayStripsToolChoiceNone(h)).toBe(false);
    }
  });
});

const GIB = 1024 ** 3;
const units: ProtectedUnitState[] = [{ unit: "llama-swap.service", activeState: "active", mainPid: "300", restarts: "0", memoryLimits: "" }];
const baseline: GuardBaseline = { oomKill: 4, protectedUnits: units };
function sample(over: Partial<HostSample> = {}): HostSample {
  return { t: 0, usableBytes: 40 * GIB, memAvailableBytes: 40 * GIB, gttUsedBytes: null, psiFullAvg10: 0, oomKill: 4, ...over };
}

describe("canary stop rules", () => {
  it("passes a healthy sample", () => {
    expect(hostAnomaly(baseline, sample(), units)).toBeNull();
    expect(floorViolation(sample(), 100e9)).toBeNull();
  });
  it.each([
    ["an OOM kill", sample({ oomKill: 5 }), units, /oom_kill rose/],
    ["unreadable oom_kill", sample({ oomKill: null }), units, /unreadable/],
    ["a restarted unit", sample(), [{ ...units[0]!, mainPid: "301" }], /llama-swap.service changed/],
    ["a vanished unit", sample(), [], /no longer visible/],
  ] as const)("flags %s as a host anomaly", (_n, s, now, re) => {
    expect(hostAnomaly(baseline, s, [...now])).toMatch(re);
  });
  it("flags a unit change even when memory is below its floor in the same sample", () => {
    const low = sample({ usableBytes: 7 * GIB });
    expect(floorViolation(low, 100e9)).toMatch(/below 8 GiB/);
    expect(hostAnomaly(baseline, low, [{ ...units[0]!, restarts: "1" }])).toMatch(/changed/);
  });
  it.each([
    ["memory below 8 GiB", sample({ usableBytes: 7.9 * GIB }), 100e9, /below 8 GiB/],
    ["disk below 30 GB", sample(), 29e9, /below 30 GB/],
    ["unreadable disk", sample(), null, /unreadable/],
  ] as const)("stops on %s as a floor", (_n, s, disk, re) => {
    expect(floorViolation(s, disk)).toMatch(re);
  });
});

function arm(over: Partial<ArmResult> = {}): ArmResult {
  return {
    label: "f16", required: true, skipped: null, serverReady: true, loadSeconds: 12, suiteExit: 0, suitePassed: 9, suiteTotal: 9,
    failedChecks: [], toolcallVerdict: "QUALIFIED", peakGttBytes: 6 * GIB, minUsableBytes: 50 * GIB, serverStopped: true, error: null, ...over,
  };
}

describe("canary verdict", () => {
  it("is GO only when every required arm passed and no stop rule fired", () => {
    expect(canaryVerdict([arm(), arm({ label: "q8kv", required: false, suiteExit: 1 })], null)).toBe("GO");
    expect(canaryVerdict([arm({ toolcallVerdict: "NOT_QUALIFIED" })], null)).toBe("NO-GO");
    expect(canaryVerdict([arm({ suiteExit: 1 })], null)).toBe("NO-GO");
    expect(canaryVerdict([arm({ serverStopped: false })], null)).toBe("NO-GO");
    expect(canaryVerdict([arm({ skipped: "stopped" })], null)).toBe("NO-GO");
    expect(canaryVerdict([arm()], "oom_kill rose from 4 to 5")).toBe("NO-GO");
    expect(canaryVerdict([], null)).toBe("NO-GO");
    expect(armPassed(arm({ toolcallVerdict: null }))).toBe(true);
  });

  it("reads only counts and check names from the suite, never answers", () => {
    const text = JSON.stringify({ results: [{ name: "text-math", passed: true, answer: "SECRET" }, { name: "long-200k", passed: false }, { name: "bad name; rm", passed: false }] });
    expect(readSuiteResults(text)).toEqual({ passed: 1, total: 3, failed: ["long-200k", "<check>"] });
    expect(readSuiteResults("nope")).toBeNull();
    expect(readSuiteResults(null)).toBeNull();
  });

  it("reads the tool-call verdict word and trusts QUALIFIED only with exit 0", () => {
    expect(toolcallVerdict("label x: NOT_QUALIFIED (2 reasons)", 2)).toBe("NOT_QUALIFIED");
    expect(toolcallVerdict("label x: QUALIFIED", 0)).toBe("QUALIFIED");
    expect(toolcallVerdict("label x: QUALIFIED\nwarning: 3 corrupt lines", 2)).toBe("INCOMPLETE");
    expect(toolcallVerdict("", 0)).toBe("INCOMPLETE");
  });

  it("flags residency that appeared during the window, not models that left", () => {
    expect(residencyProblems([{ model: "a" }, { model: "b" }], [{ model: "a" }], "lfm3-1.7b")).toEqual([]);
    expect(residencyProblems([{ model: "a" }], [{ model: "a" }, { model: "c" }], "lfm3-1.7b")).toEqual(["c became resident during the window"]);
    expect(residencyProblems([], [{ model: "lfm3-1.7b" }], "lfm3-1.7b")).toEqual(["lfm3-1.7b is resident in llama-swap"]);
    expect(residencyProblems([{ model: "qwen4-35b-a3b" }], [{ model: "qwen4-35b-a3b" }], "qwen4-35b-a3b", true)).toEqual([]);
    expect(residencyProblems([{ model: "a" }], [{ model: "qwen4-35b-a3b" }], "qwen4-35b-a3b", true)).toEqual(["qwen4-35b-a3b is resident in llama-swap"]);
  });

  it("renders a summary table", () => {
    const md = renderCanarySummary({ config: parseCanaryConfig(TEXT), verdict: "GO", arms: [arm(), arm({ label: "q8kv", required: false, skipped: "only 5 min left" })], stopReason: null, windowClosed: true, closeError: null, residency: [] });
    expect(md).toContain("tool_choice none: raw request (blocking)");
    expect(renderCanarySummary({ config: parseCanaryConfig(TEXT), verdict: "GO", arms: [arm()], stopReason: null, windowClosed: true, closeError: null, residency: [], gatewayToolChoiceNone: true }))
      .toContain("strip verified on the gateway");
    expect(md).toContain("Verdict: **GO**");
    expect(md).toContain("| f16 | yes | 12 | 9/9 | QUALIFIED | 6.0 GiB | 50.0 GiB | yes |");
    expect(md).toContain("| q8kv (optional) | no: only 5 min left |");
    expect(md).toContain("Window released and verified closed: yes");
  });
});

describe("canary runner helpers", () => {
  it("bounds the window TTL by the approved end and the config", () => {
    const now = Date.parse("2026-12-14T12:00:00Z");
    expect(windowTtlSeconds(now, now + 5400_000, 5400)).toBe(5400 - 180);
    expect(windowTtlSeconds(now, now + 9000_000, 5400)).toBe(5400 - 180);
    expect(() => windowTtlSeconds(now, now + 1800_000, 5400)).toThrow(/20 minutes/);
  });

  it("revokes only its own op-canary alias", () => {
    expect(SELF_REVOKE_ALIAS.test("op-canary-20261214t120000z-k1")).toBe(true);
    expect(SELF_REVOKE_ALIAS.test("op-gate-b-20261214t120000z-k1")).toBe(false);
    expect(SELF_REVOKE_ALIAS.test("gateway-owner-r3")).toBe(false);
  });

  it("refuses requests outside the approved origins", async () => {
    await expect(boundFetch(["http://127.0.0.1:8080"])("http://127.0.0.1:9999/x")).rejects.toThrow(/approved origins/);
  });

  it("accepts a pinned draft only as a matching regular file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-draft-"));
    const file = join(dir, "d.gguf");
    writeFileSync(file, "draft bytes");
    const sha = createHash("sha256").update("draft bytes").digest("hex");
    expect(await pinnedFileProblem(file, sha, "draft GGUF")).toBeNull();
    expect(await pinnedFileProblem(file, "0".repeat(64), "draft GGUF")).toBe("the draft GGUF sha256 does not match the config");
    expect(await pinnedFileProblem(join(dir, "missing.gguf"), sha, "draft GGUF")).toBe("the draft GGUF cannot be read");
    const link = join(dir, "link.gguf");
    symlinkSync(file, link);
    expect(await pinnedFileProblem(link, sha, "draft GGUF")).toBe("the draft GGUF is not a regular file");
    // A FIFO without a writer must be refused at once, not block the event loop on open.
    const fifo = join(dir, "fifo.gguf");
    execFileSync("mkfifo", [fifo]);
    expect(await pinnedFileProblem(fifo, sha, "draft GGUF")).toBe("the draft GGUF is not a regular file");
  }, 10_000);

  it("sees whether a port is closed", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    expect(await portClosed(port)).toBe(false);
    await new Promise<void>((r) => server.close(() => r()));
    expect(await portClosed(port)).toBe(true);
  });
});

describe("canary arm against a stand-in server", () => {
  it("starts the server, waits for health, runs the suite, then stops it and closes the port", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-arm-"));
    const bin = join(dir, "fake-llama-server");
    // Answers /health with 200 and everything else with 500, so the suite fails fast.
    writeFileSync(bin, `#!${process.execPath}\nconst port = Number(process.argv[process.argv.indexOf("--port") + 1]);\nrequire("node:http").createServer((q, r) => { r.statusCode = q.url === "/health" ? 200 : 500; r.end("{}"); }).listen(port, "127.0.0.1");\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5929 };
    const arm = { ...config.arms[0]!, suiteArgs: ["--only", "text", "--thinking-control", "none", "--suite-deadline", "20", "--timeout", "5"], toolcallTrials: 0 };
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5929"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
    );
    expect(result.serverReady).toBe(true);
    expect(result.suiteExit).not.toBe(0);
    expect(result.serverStopped).toBe(true);
    expect(servers.size).toBe(0);
    expect(await portClosed(5929)).toBe(true);
    expect(existsSync(join(dir, "f16-nothink", "server.log"))).toBe(true);
    expect(readFileSync(join(dir, "f16-nothink", "suite.log"), "utf8").length).toBeGreaterThan(0);
  }, 60_000);

  it("kills the suite and stops the server when a stop rule aborts the arm", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-abort-"));
    const bin = join(dir, "fake-llama-server");
    // Healthy, but every completion hangs: only the abort can end the suite.
    writeFileSync(bin, `#!${process.execPath}\nconst port = Number(process.argv[process.argv.indexOf("--port") + 1]);\nrequire("node:http").createServer((q, r) => { if (q.url === "/health") { r.end("{}"); } }).listen(port, "127.0.0.1");\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5928 };
    const arm = { ...config.arms[0]!, suiteArgs: ["--only", "text", "--thinking-control", "none", "--suite-deadline", "600"], toolcallTrials: 0 };
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("oom_kill rose")), 3_000);
    const started = Date.now();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5928"]), stop.signal, { peakGtt: null, minUsable: null }, new Set(),
    );
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(result.error).toBe("stopped");
    expect(result.serverStopped).toBe(true);
    expect(await portClosed(5928)).toBe(true);
  }, 60_000);

  it("refuses a changed or symlinked draft before a DFlash arm starts any server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-draftarm-"));
    const draft = join(dir, "d.gguf");
    writeFileSync(draft, "draft bytes");
    const sha = createHash("sha256").update("draft bytes").digest("hex");
    const base = { ...parseCanaryConfig(TEXT), runtimeBin: join(dir, "does-not-exist"), gguf: join(dir, "x.gguf"), port: 5926 };
    const arm = { ...base.arms[0]!, serverArgs: ["--spec-type", "draft-dflash"] };
    const inputsFor = (config: typeof base): Parameters<typeof runArm>[0] => ({ config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() });
    const link = join(dir, "link.gguf");
    symlinkSync(draft, link);
    for (const [path, pinned, expected] of [[draft, "0".repeat(64), "the draft GGUF sha256 does not match the config"], [link, sha, "the draft GGUF is not a regular file"]] as const) {
      const servers = new Set<never>();
      const result = await runArm(inputsFor({ ...base, draftGguf: path, draftGgufSha256: pinned }), arm, dir, boundFetch(["http://127.0.0.1:5926"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers);
      expect(result.error).toBe(expected);
      expect(result.error!.startsWith(DRAFT_PROBLEM_PREFIX)).toBe(true);
      expect(result.serverReady).toBe(false);
      expect(servers.size).toBe(0);
      expect(existsSync(join(dir, arm.label, "server.log"))).toBe(false);
    }
  });

  it("does not launch when a stop rule fires while the draft is being hashed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-hashabort-"));
    const draft = join(dir, "d.gguf");
    writeFileSync(draft, "draft bytes");
    const sha = createHash("sha256").update("draft bytes").digest("hex");
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: join(dir, "does-not-exist"), gguf: join(dir, "x.gguf"), port: 5925, draftGguf: draft, draftGgufSha256: sha };
    const arm = { ...config.arms[0]!, serverArgs: ["--spec-type", "draft-dflash"] };
    const stop = new AbortController();
    const servers = new Set<never>();
    // runArm passes its first abort check synchronously, then awaits the hash; the abort lands then.
    const pending = runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5925"]), stop.signal, { peakGtt: null, minUsable: null }, servers,
    );
    stop.abort(new Error("oom_kill rose"));
    const result = await pending;
    expect(result.error).toBe("stopped");
    expect(servers.size).toBe(0);
    expect(existsSync(join(dir, arm.label, "server.log"))).toBe(false);
  });

  it("does not launch when .deployed-commit drifts during draft hashing (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-hashdrift-"));
    const draft = join(dir, "d.gguf");
    writeFileSync(draft, "draft bytes");
    const sha = createHash("sha256").update("draft bytes").digest("hex");
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5924, draftGguf: draft, draftGgufSha256: sha };
    const arm = { ...config.arms[0]!, serverArgs: ["--spec-type", "draft-dflash"] };
    const approved = "a".repeat(40);
    let live: string | null = `${approved}\n`;
    const servers = new Set<never>();
    // runArm awaits draft hashing before calling checkApprovedGateway synchronously right before spawn.
    const pending = runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5924"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, live),
    );
    live = null;
    const result = await pending;
    expect(result.error).toMatch(new RegExp(`^${GATEWAY_DRIFT_PREFIX}.*missing`));
    expect(result.serverStopped).toBe(true);
    expect(servers.size).toBe(0);
    expect(existsSync(spawned)).toBe(false);
    expect(existsSync(join(dir, arm.label, "server.log"))).toBe(false);
  });

  it("does not launch when the exclusive window is lost during draft hashing (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-windrift-"));
    const draft = join(dir, "d.gguf");
    writeFileSync(draft, "draft bytes");
    const sha = createHash("sha256").update("draft bytes").digest("hex");
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5923, draftGguf: draft, draftGgufSha256: sha };
    const arm = { ...config.arms[0]!, serverArgs: ["--spec-type", "draft-dflash"] };
    const approved = "a".repeat(40);
    let rechecked = 0;
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5923"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, `${approved}\n`),
      async () => {
        rechecked += 1;
        return "maintenance window changed (startedAt mismatch)";
      },
    );
    expect(rechecked).toBe(1);
    expect(result.error).toMatch(/maintenance window changed/);
    expect(result.serverStopped).toBe(true);
    expect(servers.size).toBe(0);
    expect(existsSync(spawned)).toBe(false);
    expect(existsSync(join(dir, arm.label, "server.log"))).toBe(false);
  });

  it("refuses a mismatched mmproj, stops on window-revalidation swap, and trips the arm loop (INFER-647)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-mmproj-"));
    const mmproj = join(dir, "mmproj.gguf");
    writeFileSync(mmproj, "projector bytes");
    const sha = createHash("sha256").update("projector bytes").digest("hex");
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const base = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5920, mmproj };
    const arm = base.arms[0]!;
    const servers = new Set<never>();

    // 1. Hash mismatch blocks before spawn.
    const bad = await runArm(
      { config: { ...base, mmprojSha256: "0".repeat(64) }, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5920"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
    );
    expect(bad.error?.startsWith(MMPROJ_PROBLEM_PREFIX)).toBe(true);
    expect(bad.serverStopped).toBe(true);
    expect(existsSync(spawned)).toBe(false);

    // 2. Swapping mmproj during window revalidation blocks before spawn.
    const approved = "a".repeat(40);
    const swapped = await runArm(
      { config: { ...base, mmprojSha256: sha }, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5920"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, `${approved}\n`),
      async () => {
        writeFileSync(mmproj, "tampered projector bytes");
        return null;
      },
    );
    expect(swapped.error).toMatch(new RegExp(`^${MMPROJ_PROBLEM_PREFIX}changed while revalidating`));
    expect(swapped.serverStopped).toBe(true);
    expect(existsSync(spawned)).toBe(false);

    // 3. Even an optional arm returning an mmproj error trips the run loop.
    const tripped: string[] = [];
    const results: ArmResult[] = [];
    const optArm = { ...arm, label: "opt-mm", required: false };
    const stopAc = new AbortController();
    await runCanaryArmLoop({
      config: { ...base, mmprojSha256: sha, arms: [optArm] },
      childDeadlineAt: Date.now() + 1800_000,
      signal: stopAc.signal,
      getStopReason: () => tripped[0] ?? null,
      trip: (reason) => { tripped.push(reason); stopAc.abort(new Error(reason)); },
      checkWindow: async () => ({ active: true, evidence: { mode: "exclusive" } }),
      approvedGateway: undefined,
      readUsableBytes: async () => 64 * 1024 ** 3,
      activeServersCount: () => 0,
      skippedArm: (a, reason) => ({ label: a.label, required: a.required, skipped: reason, serverReady: false, suiteExit: null, suitePassed: 0, suiteFailed: 0, toolcallVerdict: null, toolcallExit: null, peakGttBytes: null, minUsableBytes: null, serverStopped: true, error: null }),
      executeArm: async (a) => ({ label: a.label, required: a.required, skipped: null, serverReady: false, suiteExit: null, suitePassed: 0, suiteFailed: 0, toolcallVerdict: null, toolcallExit: null, peakGttBytes: null, minUsableBytes: null, serverStopped: true, error: `${MMPROJ_PROBLEM_PREFIX}sha256 does not match the config` }),
      arms: results,
    });
    expect(tripped).toEqual([`${MMPROJ_PROBLEM_PREFIX}sha256 does not match the config`]);
  });

  it("does not launch when the draft GGUF changes during window revalidation (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-draftswap-"));
    const draft = join(dir, "d.gguf");
    writeFileSync(draft, "draft bytes");
    const sha = createHash("sha256").update("draft bytes").digest("hex");
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5922, draftGguf: draft, draftGgufSha256: sha };
    const arm = { ...config.arms[0]!, serverArgs: ["--spec-type", "draft-dflash"] };
    const approved = "a".repeat(40);
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5922"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, `${approved}\n`),
      async () => {
        writeFileSync(draft, "tampered draft bytes");
        return null;
      },
    );
    expect(result.error).toMatch(new RegExp(`^${DRAFT_PROBLEM_PREFIX}changed while revalidating`));
    expect(result.serverStopped).toBe(true);
    expect(servers.size).toBe(0);
    expect(existsSync(spawned)).toBe(false);
    expect(existsSync(join(dir, arm.label, "server.log"))).toBe(false);
  });

  it("does not launch a non-draft arm when the exclusive window is lost before spawn (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-nondraft-win-"));
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5921 };
    const arm = config.arms[0]!;
    const approved = "a".repeat(40);
    let rechecked = 0;
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5921"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, `${approved}\n`),
      async () => {
        rechecked += 1;
        return "maintenance window changed (startedAt mismatch)";
      },
    );
    expect(rechecked).toBe(1);
    expect(result.error).toMatch(/maintenance window changed/);
    expect(result.serverStopped).toBe(true);
    expect(servers.size).toBe(0);
    expect(existsSync(spawned)).toBe(false);
    expect(existsSync(join(dir, arm.label, "server.log"))).toBe(false);
  });

  it("does not launch when memory falls below the start floor during window revalidation (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-floorafterwin-"));
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5920 };
    const arm = config.arms[0]!;
    const approved = "a".repeat(40);
    let usableTooLow = false;
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5920"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, `${approved}\n`),
      async () => {
        usableTooLow = true;
        return null;
      },
      () => usableTooLow ? { reason: "usable memory 6.0 GiB is below the start floor of 72 GiB", fatal: false } : null,
    );
    expect(result.skipped).toMatch(/below the start floor/);
    expect(result.error).toBeNull();
    expect(result.serverStopped).toBe(true);
    expect(servers.size).toBe(0);
    expect(existsSync(spawned)).toBe(false);
    expect(existsSync(join(dir, arm.label, "server.log"))).toBe(false);
  });

  it("reports gateway drift instead of a floor skip when both occur before spawn (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-drift-over-floor-"));
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5920 };
    const arm = config.arms[0]!;
    const approved = "a".repeat(40);
    let live: string | null = `${approved}\n`;
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5920"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, live),
      async () => {
        live = null;
        return null;
      },
      () => ({ reason: "usable memory 6.0 GiB is below the start floor of 72 GiB", fatal: false }),
      () => "only 1 min left",
    );
    expect(result.error).toMatch(new RegExp(`^${GATEWAY_DRIFT_PREFIX}.*missing`));
    expect(result.skipped).toBeNull();
    expect(existsSync(spawned)).toBe(false);
  });

  it("skips an optional arm when time budget drops during window revalidation (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-timebudget-"));
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5920 };
    const arm = { ...config.arms[0]!, required: false };
    const approved = "a".repeat(40);
    let expired = false;
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5920"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, `${approved}\n`),
      async () => {
        expired = true;
        return null;
      },
      () => null,
      () => (expired ? "only 4 min left" : null),
    );
    expect(result.skipped).toBe("only 4 min left");
    expect(result.error).toBeNull();
    expect(result.serverStopped).toBe(true);
    expect(existsSync(spawned)).toBe(false);
  });

  it("refuses to launch a required arm when the child deadline is reached before spawn (INFER-657)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-deadline-"));
    const spawned = join(dir, "SPAWNED");
    const bin = join(dir, "fake-llama-server");
    writeFileSync(bin, `#!/bin/sh\ntouch '${spawned}'\n`);
    chmodSync(bin, 0o755);
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: bin, gguf: join(dir, "x.gguf"), port: 5920 };
    const arm = { ...config.arms[0]!, required: true };
    const approved = "a".repeat(40);
    const servers = new Set<never>();
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      arm, dir, boundFetch(["http://127.0.0.1:5920"]), new AbortController().signal, { peakGtt: null, minUsable: null }, servers,
      () => gatewayRevisionProblem(approved, `${approved}\n`),
      async () => null,
      () => null,
      () => "deadline reached",
    );
    expect(result.skipped).toBe("deadline reached");
    expect(result.serverStopped).toBe(true);
    expect(servers.size).toBe(0);
    expect(existsSync(spawned)).toBe(false);
  });

  it("never starts a server for an arm whose signal is already aborted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-preabort-"));
    const config = { ...parseCanaryConfig(TEXT), runtimeBin: join(dir, "does-not-exist"), gguf: join(dir, "x.gguf"), port: 5927 };
    const stop = new AbortController();
    stop.abort(new Error("oom_kill rose"));
    const result = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd() },
      config.arms[0]!, dir, boundFetch(["http://127.0.0.1:5927"]), stop.signal, { peakGtt: null, minUsable: null }, new Set(),
    );
    expect(result.error).toBe("stopped");
    expect(result.serverReady).toBe(false);
    expect(existsSync(join(dir, "f16-nothink", "server.log"))).toBe(false);
  });
});

describe("pinnedInputsProblems (INFER-655)", () => {
  const cfg = "c".repeat(64);
  const runner = "a".repeat(40);
  it("passes when the unit runs the dry run's commit and config", () => {
    expect(pinnedInputsProblems(cfg.slice(0, 12), runner, cfg, runner, true)).toEqual([]);
  });
  it("refuses a dirty worktree", () => {
    expect(pinnedInputsProblems(cfg.slice(0, 12), runner, cfg, runner, false)).toEqual([expect.stringMatching(/uncommitted/)]);
  });
  it.each([
    ["missing config pin", undefined, runner, cfg, runner, /CANARY_APPROVED_CONFIG_SHA12/],
    ["invalid config pin", "XYZ", runner, cfg, runner, /CANARY_APPROVED_CONFIG_SHA12/],
    ["changed config", "d".repeat(12), runner, cfg, runner, /config changed/],
    ["missing runner pin", cfg.slice(0, 12), undefined, cfg, runner, /CANARY_APPROVED_RUNNER/],
    ["short runner pin", cfg.slice(0, 12), runner.slice(0, 12), cfg, runner, /CANARY_APPROVED_RUNNER/],
    ["changed checkout", cfg.slice(0, 12), runner, cfg, "b".repeat(40), /runner checkout changed/],
    ["unreadable checkout", cfg.slice(0, 12), runner, cfg, null, /runner checkout changed/],
  ])("refuses a %s", (_n, c12, r, sha, live, re) => {
    const out = pinnedInputsProblems(c12 as string | undefined, r as string | undefined, sha as string, live as string | null, true);
    expect(out.length).toBe(1);
    expect(out[0]).toMatch(re as RegExp);
  });
});

describe("residentDriftProblem (INFER-655)", () => {
  const running = (...m: string[]) => m.map((model) => ({ model }));
  it("a typed start fixes no set", () => {
    expect(residentDriftProblem(undefined, running("x"))).toBeNull();
  });
  it("allows the approved set or fewer", () => {
    expect(residentDriftProblem("a,b", running("a", "b"))).toBeNull();
    expect(residentDriftProblem("a,b", running("b"))).toBeNull();
    expect(residentDriftProblem("-", running())).toBeNull();
  });
  it("stops on a model outside the approved set", () => {
    expect(residentDriftProblem("a", running("a", "c"))).toMatch(/c not in the approved set/);
    expect(residentDriftProblem("-", running("a"))).toMatch(/a not in the approved set/);
  });
  it("refuses an invalid set", () => {
    expect(residentDriftProblem("a b", running())).toMatch(/invalid/);
    expect(residentDriftProblem("", running())).toMatch(/invalid/);
  });
});

describe("gatewayRevisionProblem (INFER-655)", () => {
  const a = "a".repeat(40);
  it("a typed start fixes no commit", () => expect(gatewayRevisionProblem(undefined, null)).toBeNull());
  it("passes on the approved commit", () => expect(gatewayRevisionProblem(a, `${a}\n`)).toBeNull());
  it("stops on another commit", () => expect(gatewayRevisionProblem(a, "b".repeat(40))).toMatch(/redeployed/));
  it("stops when the marker is missing (deploy in progress)", () => {
    expect(gatewayRevisionProblem(a, null)).toMatch(/missing/);
    expect(gatewayRevisionProblem(a, "")).toMatch(/missing/);
  });
  it("refuses an invalid approval", () => expect(gatewayRevisionProblem("abc", `${a}\n`)).toMatch(/invalid/));
});

describe("runCanaryArmLoop per-arm gateway revision check (INFER-657)", () => {
  const approved = "a".repeat(40);
  const baseConfig = parseCanaryConfig(TEXT);
  const templateArm = baseConfig.arms[0]!;
  const twoArmConfig = {
    ...baseConfig,
    arms: [
      { ...templateArm, label: "bf16-mxfp4", required: true },
      { ...templateArm, label: "mtp2", required: false },
      { ...templateArm, label: "nomtp", required: false },
    ],
  };
  const skipped = (arm: { label: string; required: boolean }, reason: string): ArmResult => ({
    label: arm.label,
    required: arm.required,
    skipped: reason,
    serverReady: false,
    loadSeconds: null,
    suiteExit: null,
    suitePassed: null,
    suiteTotal: null,
    failedChecks: [],
    toolcallVerdict: null,
    peakGttBytes: null,
    minUsableBytes: null,
    serverStopped: true,
    error: null,
  });
  const okArm = (arm: { label: string; required: boolean }): ArmResult => ({
    ...skipped(arm, ""),
    skipped: null,
    serverReady: true,
    suiteExit: 0,
    suitePassed: 10,
    suiteTotal: 10,
    toolcallVerdict: "QUALIFIED",
  });

  it("stops before arm 2 when .deployed-commit is removed between arm 1 and arm 2", async () => {
    let live: string | null = `${approved}\n`;
    let stopReason: string | null = null;
    const ac = new AbortController();
    const started: string[] = [];
    const results = await runCanaryArmLoop({
      config: twoArmConfig,
      childDeadlineAt: Date.now() + 3600_000,
      signal: ac.signal,
      getStopReason: () => stopReason,
      trip: (reason) => {
        if (stopReason === null) stopReason = reason;
        ac.abort(new Error(reason));
      },
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => live,
      readUsableBytes: async () => 100 * 1024 ** 3,
      executeArm: async (arm) => {
        started.push(arm.label);
        live = null; // simulated deploy invalidating .deployed-commit before arm 2
        return okArm(arm);
      },
      skippedArm: skipped,
      activeServersCount: () => 0,
    });

    expect(started).toEqual(["bf16-mxfp4"]);
    expect(stopReason).toMatch(/missing/);
    expect(results[1]?.skipped).toMatch(/missing/);
    expect(results[2]?.skipped).toMatch(/missing/);
    expect(canaryVerdict(results, stopReason)).toBe("NO-GO");
  });

  it("stops before arm 2 when .deployed-commit changes to another SHA", async () => {
    let live: string | null = `${approved}\n`;
    let stopReason: string | null = null;
    const ac = new AbortController();
    const started: string[] = [];
    const results = await runCanaryArmLoop({
      config: twoArmConfig,
      childDeadlineAt: Date.now() + 3600_000,
      signal: ac.signal,
      getStopReason: () => stopReason,
      trip: (reason) => {
        if (stopReason === null) stopReason = reason;
        ac.abort(new Error(reason));
      },
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => live,
      readUsableBytes: async () => 100 * 1024 ** 3,
      executeArm: async (arm) => {
        started.push(arm.label);
        live = `${"b".repeat(40)}\n`;
        return okArm(arm);
      },
      skippedArm: skipped,
      activeServersCount: () => 0,
    });

    expect(started).toEqual(["bf16-mxfp4"]);
    expect(stopReason).toMatch(/redeployed/);
    expect(results[1]?.skipped).toMatch(/redeployed/);
    expect(canaryVerdict(results, stopReason)).toBe("NO-GO");
  });

  it("runs all arms when .deployed-commit stays unchanged", async () => {
    let stopReason: string | null = null;
    const ac = new AbortController();
    const started: string[] = [];
    const results = await runCanaryArmLoop({
      config: twoArmConfig,
      childDeadlineAt: Date.now() + 3600_000,
      signal: ac.signal,
      getStopReason: () => stopReason,
      trip: (reason) => {
        if (stopReason === null) stopReason = reason;
        ac.abort(new Error(reason));
      },
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => `${approved}\n`,
      readUsableBytes: async () => 100 * 1024 ** 3,
      executeArm: async (arm) => {
        started.push(arm.label);
        return okArm(arm);
      },
      skippedArm: skipped,
      activeServersCount: () => 0,
    });

    expect(started).toEqual(["bf16-mxfp4", "mtp2", "nomtp"]);
    expect(stopReason).toBeNull();
    expect(canaryVerdict(results, stopReason)).toBe("GO");
  });

  it.each([
    ["starts a later arm once the stopped server's memory is back", 71.5, 30_000, null],
    ["skips it when the memory stays away", 0, 1, /below the start floor/],
  ])("%s (INFER-693)", async (_name, late, floorWaitMs, skip) => {
    const readings = [100, late, 100].map((gib) => gib * 1024 ** 3);
    const results = await runCanaryArmLoop({
      config: { ...twoArmConfig, minStartUsableGiB: 72, arms: twoArmConfig.arms.slice(0, 2).map((arm, i) => ({ ...arm, required: i === 0, minChildSecondsLeft: 0 })) },
      childDeadlineAt: Date.now() + 3600_000,
      signal: new AbortController().signal,
      getStopReason: () => null,
      trip: (reason) => { throw new Error(reason); },
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => `${approved}\n`,
      readUsableBytes: async () => (skip === null ? readings.shift()! : readings.length > 2 ? readings.shift()! : 0),
      floorWaitMs,
      executeArm: async (arm) => okArm(arm),
      skippedArm: skipped,
      activeServersCount: () => 0,
    });
    if (skip === null) expect(results[1]!.skipped).toBeNull();
    else expect(results[1]!.skipped).toMatch(skip);
  });

  it("names the real stop reason when the run stops while an arm waits for memory (INFER-693)", async () => {
    const ac = new AbortController();
    const readings = [100, 0].map((gib) => gib * 1024 ** 3);
    const results = await runCanaryArmLoop({
      config: { ...twoArmConfig, minStartUsableGiB: 72, arms: twoArmConfig.arms.slice(0, 2).map((arm) => ({ ...arm, minChildSecondsLeft: 0 })) },
      childDeadlineAt: Date.now() + 3600_000,
      signal: ac.signal,
      getStopReason: () => (ac.signal.aborted ? "window lost" : null),
      trip: () => undefined,
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => `${approved}\n`,
      readUsableBytes: async () => { if (readings.length === 1) setTimeout(() => ac.abort(new Error("x")), 20); return readings.shift()!; },
      floorWaitMs: 30_000,
      executeArm: async (arm) => okArm(arm),
      skippedArm: skipped,
      activeServersCount: () => 0,
    });
    expect(results[1]!.skipped).toBe("window lost");
  });

  it("stops before executeArm when .deployed-commit drifts during readUsableBytes()", async () => {
    let live: string | null = `${approved}\n`;
    let stopReason: string | null = null;
    const ac = new AbortController();
    const started: string[] = [];
    const results = await runCanaryArmLoop({
      config: twoArmConfig,
      childDeadlineAt: Date.now() + 3600_000,
      signal: ac.signal,
      getStopReason: () => stopReason,
      trip: (reason) => {
        if (stopReason === null) stopReason = reason;
        ac.abort(new Error(reason));
      },
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => live,
      readUsableBytes: async () => {
        live = null; // simulated deploy starts while sampling memory before arm 1
        return 100 * 1024 ** 3;
      },
      executeArm: async (arm) => {
        started.push(arm.label);
        return okArm(arm);
      },
      skippedArm: skipped,
      activeServersCount: () => 0,
    });

    expect(started).toEqual([]);
    expect(stopReason).toMatch(/missing/);
    expect(results[0]?.skipped).toMatch(/missing/);
    expect(canaryVerdict(results, stopReason)).toBe("NO-GO");
  });

  it("preserves completed arm results in caller's arms array when a later arm throws", async () => {
    const arms: ArmResult[] = [];
    const ac = new AbortController();
    let stopReason: string | null = null;
    await expect(runCanaryArmLoop({
      config: twoArmConfig,
      childDeadlineAt: Date.now() + 3600_000,
      signal: ac.signal,
      getStopReason: () => stopReason,
      trip: (reason) => {
        if (stopReason === null) stopReason = reason;
        ac.abort(new Error(reason));
      },
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => `${approved}\n`,
      readUsableBytes: async () => 100 * 1024 ** 3,
      executeArm: async (arm) => {
        if (arm.label === "mtp2") throw new Error("log open failed");
        return okArm(arm);
      },
      skippedArm: skipped,
      activeServersCount: () => 0,
      arms,
    })).rejects.toThrow("log open failed");

    expect(arms.map((a) => a.label)).toEqual(["bf16-mxfp4"]);
    expect(arms[0]?.serverReady).toBe(true);
  });

  it("trips on required start-floor skip from executeArm, skips optional cleanly, and trips on fatal unreadable floor", async () => {
    const runWith = async (armToSkip: string, fatal: boolean) => {
      let stopReason: string | null = null;
      const ac = new AbortController();
      const results = await runCanaryArmLoop({
        config: twoArmConfig,
        childDeadlineAt: Date.now() + 3600_000,
        signal: ac.signal,
        getStopReason: () => stopReason,
        trip: (reason) => {
          if (stopReason === null) stopReason = reason;
          ac.abort(new Error(reason));
        },
        checkWindow: async () => undefined,
        approvedGateway: approved,
        readDeployedCommit: () => `${approved}\n`,
        readUsableBytes: async () => 100 * 1024 ** 3,
        executeArm: async (arm) => {
          if (arm.label === armToSkip) {
            const reason = fatal ? "start floor unreadable: ENOENT" : "usable memory 60.0 GiB is below the start floor of 72 GiB";
            return { ...skipped(arm, reason), error: fatal ? reason : null };
          }
          return okArm(arm);
        },
        skippedArm: skipped,
        activeServersCount: () => 0,
      });
      return { stopReason, results };
    };

    const optSkip = await runWith("mtp2", false);
    expect(optSkip.stopReason).toBeNull();
    expect(optSkip.results[1]?.skipped).toMatch(/below the start floor/);
    expect(optSkip.results[2]?.serverReady).toBe(true);
    expect(canaryVerdict(optSkip.results, optSkip.stopReason)).toBe("GO");

    const reqSkip = await runWith("bf16-mxfp4", false);
    expect(reqSkip.stopReason).toMatch(/below the start floor/);
    expect(canaryVerdict(reqSkip.results, reqSkip.stopReason)).toBe("NO-GO");

    const optFatal = await runWith("mtp2", true);
    expect(optFatal.stopReason).toMatch(/start floor unreadable/);
    expect(canaryVerdict(optFatal.results, optFatal.stopReason)).toBe("NO-GO");
  });

  it("reports gateway drift instead of a floor skip when both occur during readUsableBytes()", async () => {
    let live: string | null = `${approved}\n`;
    let stopReason: string | null = null;
    const ac = new AbortController();
    const results = await runCanaryArmLoop({
      config: twoArmConfig,
      childDeadlineAt: Date.now() + 3600_000,
      signal: ac.signal,
      getStopReason: () => stopReason,
      trip: (reason) => {
        if (stopReason === null) stopReason = reason;
        ac.abort(new Error(reason));
      },
      checkWindow: async () => undefined,
      approvedGateway: approved,
      readDeployedCommit: () => live,
      readUsableBytes: async () => {
        live = null;
        return 1 * 1024 ** 3; // below start floor at the same time
      },
      executeArm: async (arm) => okArm(arm),
      skippedArm: skipped,
      activeServersCount: () => 0,
    });

    expect(stopReason).toMatch(/missing/);
    expect(results[0]?.skipped).toMatch(/missing/);
    expect(canaryVerdict(results, stopReason)).toBe("NO-GO");
  });
});

describe("INFER-645 benchmark config, provenance, and summary", () => {
  const spikeText = readFileSync(new URL("../deploy/canary/infer-645-qwen4-parallel.json", import.meta.url), "utf8");
  const baseBench = {
    fixtures: "docs/experiments/qwen4-parallel-batching-fixtures.json",
    concurrency: [1, 2, 4],
    repetitions: 3,
    quant: "Q4_K_M",
    runtimeCommit: "74e7f44650e264c311e777cd894e24f9847dc050",
  };

  it("accepts deploy/canary/infer-645-qwen4-parallel.json (4 arms A-D) with valid provenance and calibrated fixtures", () => {
    const config = parseCanaryConfig(spikeText);
    expect(config.ticket).toBe("INFER-645");
    expect(config.model).toBe("qwen4-35b-a3b");
    expect(config.arms).toHaveLength(4);
    expect(config.arms.map((a) => a.label)).toEqual([
      "arm-a-np1-128k",
      "arm-b-np2-128k",
      "arm-c-np2-256k",
      "arm-d-np4-128k",
    ]);
    const fixtures = validateServerFixtures(JSON.parse(readFileSync(new URL("../docs/experiments/qwen4-parallel-batching-fixtures.json", import.meta.url), "utf8")));
    expect(fixtures.map((f) => f.id)).toContain("long-4k-needle");
    expect(fixtures.map((f) => f.id)).toContain("long-16k-needle");
    const binSha = "b".repeat(64);
    for (const arm of config.arms) {
      const prov = buildCanaryArmProvenance({ config, arm, runtimeBinarySha256: binSha, kernel: "6.12.0" });
      expect(() => validateServerProvenance(prov)).not.toThrow();
      expect(prov.quant).toBe("Q4_K_M");
      expect(prov.kvTypeK).toBe("q8_0");
      expect(prov.kvTypeV).toBe("q8_0");
      expect(prov.cacheRamMiB).toBe(16384);
      expect(prov.contextCheckpoints).toBe(32);
      expect(prov.checkpointMinStep).toBe(8192);
      expect(prov.cacheIdleSlots).toBe("on");
      expect(prov.serverArgsInvariantSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(prov.speculationThresholdsSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(prov.runtimeBundleSha256).toBeUndefined();
      const argv = benchmarkArgv("/usr/bin/node", "/repo", config, arm, "/tmp/prov.json", "/tmp/bench");
      expect(argv).toContain("--metrics-url");
      expect(argv).toContain(`http://127.0.0.1:${config.port}/metrics`);
      expect(argv).toContain("1,2,4");
      expect(argv).toContain("--cache-prompt");
      expect(argv).toContain("false");
    }
    const bundleSha = "e".repeat(64);
    const provA = buildCanaryArmProvenance({ config, arm: config.arms[0]!, runtimeBinarySha256: binSha, runtimeBundleSha256: bundleSha, kernel: "6.12.0" });
    const provB = buildCanaryArmProvenance({ config, arm: config.arms[1]!, runtimeBinarySha256: binSha, runtimeBundleSha256: bundleSha, kernel: "6.12.0" });
    expect(provA.parallelism).toBe(1);
    expect(provB.parallelism).toBe(2);
    expect(buildCanaryArmProvenance({ config, arm: config.arms[3]!, runtimeBinarySha256: binSha, kernel: "6.12.0" }).parallelism).toBe(4);
    expect(buildCanaryArmProvenance({ config, arm: config.arms[2]!, runtimeBinarySha256: binSha, kernel: "6.12.0" }).contextSize).toBe(262144);
    const dummySummary = {
      fixtureId: "f1", taskType: "reasoning" as const, concurrency: 2, batches: 1, requests: 2, successfulRequests: 2, oraclePasses: 2,
      successRate: 1, oraclePassRate: 1, p50TtftMs: 1000, p95TtftMs: 1200, p50TotalMs: 2000, p95TotalMs: 2200,
      aggregateTokensPerSecond: 50, usefulCompletionsPerMinute: 30, promptTokensPerSecond: 1000, predictedTokensPerSecond: 40,
      cacheHitRate: 0, acceptanceRate: null,
    };
    const cmp = compareStrixServerReports(
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: provA, configuration: { cachePrompt: false }, summaries: [dummySummary] },
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: provB, configuration: { cachePrompt: false }, summaries: [{ ...dummySummary, aggregateTokensPerSecond: 80 }] },
      "parallelism",
    );
    expect(provA.serverArgsAxisInvariants?.parallelism).toMatch(/^[0-9a-f]{64}$/);
    expect(provA.serverArgsAxisInvariants?.parallelism).toBe(provB.serverArgsAxisInvariants?.parallelism);
    expect(cmp.rows[0]?.aggregateThroughputRatio).toBeCloseTo(1.6);
    expect(() => compareStrixServerReports(
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: provA, configuration: { cachePrompt: false }, summaries: [dummySummary] },
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: provB, configuration: { cachePrompt: true }, summaries: [dummySummary] },
      "parallelism",
    )).toThrow(/cachePrompt/);
    // Different runtimeBundleSha256 fails on parallelism axis.
    expect(() => compareStrixServerReports(
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: provA, configuration: { cachePrompt: false }, summaries: [dummySummary] },
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: { ...provB, runtimeBundleSha256: "1".repeat(64) }, configuration: { cachePrompt: false }, summaries: [dummySummary] },
      "parallelism",
    )).toThrow(/runtimeBundleSha256/);
    // cachePrompt change counts as a valid change on the cache axis.
    const cacheCmp = compareStrixServerReports(
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: provA, configuration: { cachePrompt: false }, summaries: [dummySummary] },
      { schemaVersion: 1, model: config.model, fixtureSha256: "f".repeat(64), provenance: provA, configuration: { cachePrompt: true }, summaries: [dummySummary] },
      "cache",
    );
    expect(cacheCmp.rows).toHaveLength(1);
  });

  it("refuses invalid benchmark configs, missing explicit cache flags, and keeps empty suiteArgs valid for non-benchmark arms", () => {
    const withBench = (b: unknown, extraArgs: string[] = ["--cache-ram", "16384", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192", "--cache-idle-slots"]) => mutate((c) => {
      const arm = (c["arms"] as Array<Record<string, unknown>>)[0]!;
      arm["suiteArgs"] = [];
      arm["serverArgs"] = [...(arm["serverArgs"] as string[]), ...extraArgs];
      arm["benchmark"] = b;
    });
    expect(() => parseCanaryConfig(withBench({ ...baseBench, fixtures: "../etc/passwd.json" }))).toThrow(/fixtures/);
    expect(() => parseCanaryConfig(withBench({ ...baseBench, fixtures: "docs/experiments/../secret.json" }))).toThrow(/fixtures/);
    expect(() => parseCanaryConfig(withBench({ ...baseBench, concurrency: [2, 2] }))).toThrow(/concurrency/);
    expect(() => parseCanaryConfig(withBench({ ...baseBench, concurrency: [9] }))).toThrow(/concurrency/);
    expect(() => parseCanaryConfig(withBench({ ...baseBench, repetitions: 0 }))).toThrow(/repetitions/);
    expect(() => parseCanaryConfig(withBench({ ...baseBench, runtimeCommit: "short" }))).toThrow(/runtimeCommit/);
    expect(() => parseCanaryConfig(withBench({ ...baseBench, extra: true }))).toThrow(/unknown field/);
    expect(() => parseCanaryConfig(withBench(baseBench, []))).toThrow(/--cache-ram/);
    expect(() => parseCanaryConfig(mutate((c) => {
      const arm = (c["arms"] as Array<Record<string, unknown>>)[0]!;
      arm["suiteArgs"] = [];
      arm["serverArgs"] = ["-c", "4096", "--cache-ram", "16384", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192", "--cache-idle-slots"];
      arm["benchmark"] = baseBench;
    }))).toThrow(/-np/);
    expect(() => parseCanaryConfig(withBench(baseBench, ["--cache-ram", "16384"]))).toThrow(/--ctx-checkpoints/);
    expect(() => parseCanaryConfig(withBench(baseBench, ["--cache-ram", "-1", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192", "--cache-idle-slots"]))).not.toThrow();
    expect(() => parseCanaryConfig(withBench(baseBench, ["--cache-ram", "16384", "--ctx-checkpoints", "-1", "--checkpoint-min-step", "8192", "--cache-idle-slots"]))).toThrow(/may not set -1/);
    expect(() => parseCanaryConfig(withBench(baseBench, ["--cache-ram", "16384", "--ctx-checkpoints", "abc", "--checkpoint-min-step", "8192", "--cache-idle-slots"]))).toThrow(/--ctx-checkpoints/);
    expect(() => parseCanaryConfig(withBench(baseBench, ["--cache-ram", "16384", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192", "--ctx-checkpoints", "16", "--cache-idle-slots"]))).toThrow(/--ctx-checkpoints/);
    expect(() => parseCanaryConfig(withBench(baseBench, ["--cache-ram", "16384", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192"]))).toThrow(/--cache-idle-slots/);
    expect(() => parseCanaryConfig(withBench(baseBench, ["--cache-ram", "16384", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192", "--cache-idle-slots", "--no-cache-idle-slots"]))).toThrow(/--cache-idle-slots/);
    expect(() => parseCanaryConfig(mutate((c) => {
      const arm = (c["arms"] as Array<Record<string, unknown>>)[0]!;
      arm["suiteArgs"] = [];
    }))).not.toThrow();
  });

  it("parses content-free benchmark summaries using raw request samples for throughput and percentiles", () => {
    const summary = readBenchmarkSummary(JSON.stringify({
      summaries: [
        { fixtureId: "short", concurrency: 1, requests: 3, successfulRequests: 3, oraclePasses: 3, aggregateTokensPerSecond: 40.2, p50TtftMs: 100, p95TtftMs: 120 },
        { fixtureId: "long", concurrency: 1, requests: 1, successfulRequests: 1, oraclePasses: 1, aggregateTokensPerSecond: 20.0, p50TtftMs: 5000, p95TtftMs: 5000 },
        { fixtureId: "short", concurrency: 2, requests: 6, successfulRequests: 6, oraclePasses: 5, aggregateTokensPerSecond: 72.4, p50TtftMs: 1800, p95TtftMs: 2400 },
      ],
      batches: [
        {
          concurrency: 1,
          wallMs: 4000,
          requests: [
            { ok: true, ttftMs: 100, completionTokens: 20 },
            { ok: true, ttftMs: 110, completionTokens: 20 },
            { ok: true, ttftMs: 120, completionTokens: 20 },
            { ok: true, ttftMs: 5000, completionTokens: 100 },
          ],
        },
      ],
    }));
    // N=1 uses total tokens / total wallMs (160 / 4.0 = 40.0 tok/s) and raw TTFTs [100, 110, 120, 5000]; N=2 omits both.
    expect(summary).toBe("N=1: 4/4 ok 40.0 tok/s ttft=110/5000ms; N=2: 5/6 ok");
    expect(readBenchmarkSummary("{broken")).toBeNull();
    expect(readBenchmarkSummary(JSON.stringify({ summaries: [] }))).toBeNull();
  });

  it("evaluates armPassed and canaryVerdict accurately for benchmark arms", () => {
    const base: ArmResult = {
      label: "a", required: true, skipped: null, serverReady: true, loadSeconds: 10,
      suiteExit: null, suitePassed: null, suiteTotal: null, failedChecks: [], toolcallVerdict: null,
      benchmarkExit: null, benchmarkSummary: null, benchmarkOraclesPassed: null,
      peakGttBytes: null, minUsableBytes: null, serverStopped: true, error: null,
    };
    expect(armPassed(base)).toBe(false);
    expect(armPassed({ ...base, suiteExit: 0 })).toBe(true);
    expect(canaryVerdict([{ ...base, suiteExit: 0 }], null)).toBe("GO");
    expect(armPassed({ ...base, benchmarkExit: 0, benchmarkOraclesPassed: true })).toBe(true);
    expect(canaryVerdict([{ ...base, benchmarkExit: 0, benchmarkOraclesPassed: true }], null)).toBe("EVIDENCE_ONLY");
    expect(armPassed({ ...base, benchmarkExit: 0, benchmarkOraclesPassed: false })).toBe(false);
    expect(armPassed({ ...base, benchmarkExit: 0, benchmarkOraclesPassed: null })).toBe(false);
    expect(canaryVerdict([{ ...base, benchmarkExit: 0, benchmarkOraclesPassed: false }], null)).toBe("NO-GO");
    expect(canaryVerdict([{ ...base, suiteExit: 0 }], null, true)).toBe("EVIDENCE_ONLY");
    expect(armPassed({ ...base, benchmarkExit: 2 })).toBe(false);
    expect(armPassed({ ...base, suiteExit: 0, benchmarkExit: 0, benchmarkOraclesPassed: true })).toBe(true);
    expect(armPassed({ ...base, suiteRequired: true, suiteExit: null, benchmarkRequired: true, benchmarkExit: 0, benchmarkOraclesPassed: true })).toBe(false);
    expect(armPassed({ ...base, benchmarkRequired: true, benchmarkExit: null, suiteRequired: true, suiteExit: 0 })).toBe(false);
    expect(armPassed({ ...base, toolcallRequired: true, toolcallVerdict: null, suiteExit: 0 })).toBe(false);
    expect(armPassed({ ...base, toolcallRequired: true, toolcallVerdict: "QUALIFIED", suiteExit: 0 })).toBe(true);
    expect(canaryVerdict([{ ...base, suiteRequired: true, suiteExit: null, benchmarkRequired: true, benchmarkExit: 0, benchmarkOraclesPassed: true }], null, true)).toBe("NO-GO");
    expect(armPassed({ ...base, suiteExit: 0, benchmarkExit: 1 })).toBe(false);
    expect(armPassed({ ...base, suiteExit: 1, benchmarkExit: 0 })).toBe(false);
    expect(readBenchmarkReport(JSON.stringify({ summaries: [{ concurrency: 1, requests: 3, successfulRequests: 3, oraclePasses: 2 }] }))?.allOraclesPassed).toBe(false);
    expect(readBenchmarkReport(JSON.stringify({ summaries: [{ concurrency: 1, requests: 3, successfulRequests: 3, oraclePasses: 3 }] }))?.allOraclesPassed).toBe(true);
  });

  it("includes benchmark column and EVIDENCE_ONLY wording in renderCanarySummary", () => {
    const config = parseCanaryConfig(spikeText);
    const md = renderCanarySummary({
      config,
      verdict: "EVIDENCE_ONLY",
      arms: [{
        label: "arm-a-np1-128k", required: true, skipped: null, serverReady: true, loadSeconds: 12,
        suiteExit: null, suitePassed: null, suiteTotal: null, failedChecks: [], toolcallVerdict: null,
        benchmarkExit: 0, benchmarkSummary: "N=1: 3/3 ok 40.2 tok/s",
        peakGttBytes: 25 * 1024 ** 3, minUsableBytes: 70 * 1024 ** 3, serverStopped: true, error: null,
      }],
      stopReason: null,
      windowClosed: true,
      closeError: null,
      residency: [],
    });
    expect(md).toContain("Verdict: **EVIDENCE_ONLY**");
    expect(md).toContain("evaluate spike thresholds from benchmark.json");
    expect(md).toContain("| Benchmark |");
    expect(md).toContain("| Peak RSS |");
    expect(md).toContain("| Swap in/out |");
    expect(md).toContain("N=1: 3/3 ok 40.2 tok/s");
  });

  it("parses server RSS and vmstat swap counters for spike headroom reporting", () => {
    expect(parseProcStatusRssBytes("Name:\tllama-server\nVmHWM:\t44040192 kB\nVmRSS:\t41943040 kB\n")).toBe(44040192 * 1024);
    expect(parseProcStatusRssBytes("Name:\tllama-server\nVmRSS:\t1024 kB\n")).toBe(1024 * 1024);
    expect(parseProcStatusRssBytes("Name:\tllama-server\n")).toBeNull();
    expect(parseVmstatSwapPages("nr_free_pages 123\npswpin 42\npswpout 9\n")).toEqual({ pswpin: 42, pswpout: 9 });
    expect(parseVmstatSwapPages("nr_free_pages 123\n")).toBeNull();

    const config = parseCanaryConfig(spikeText);
    const md = renderCanarySummary({
      config,
      verdict: "EVIDENCE_ONLY",
      arms: [{
        label: "arm-c-np2-256k", required: true, skipped: null, serverReady: true, loadSeconds: 18,
        suiteExit: null, suitePassed: null, suiteTotal: null, failedChecks: [], toolcallVerdict: null,
        benchmarkExit: 0, benchmarkSummary: "N=2: 7/7 ok 61.2 tok/s",
        peakGttBytes: 38 * 1024 ** 3, peakServerRssBytes: 52 * 1024 ** 3,
        swapInPagesDelta: 0, swapOutPagesDelta: 0,
        minUsableBytes: 42 * 1024 ** 3, serverStopped: true, error: null,
      }],
      stopReason: null,
      windowClosed: true,
      closeError: null,
      residency: [],
    });
    expect(md).toContain("52.0 GiB");
    expect(md).toContain("| 0/0 |");
  });

  it("fails closed when a benchmark arm runs without runtime digests or after bundled lib drift", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-bench-bin-"));
    const binDir = join(dir, "bin");
    const spawned = join(dir, "SPAWNED");
    const bin = join(binDir, "fake-llama-server");
    const lib = join(binDir, "libggml.so.1");
    const gguf = join(dir, "x.gguf");
    execFileSync("mkdir", ["-p", binDir]);
    const binBytes = `#!/bin/sh\ntouch '${spawned}'\n`;
    writeFileSync(bin, binBytes);
    writeFileSync(lib, "original-lib");
    writeFileSync(gguf, "original-model");
    chmodSync(bin, 0o755);
    const binSha = createHash("sha256").update(binBytes).digest("hex");
    const ggufSha = createHash("sha256").update("original-model").digest("hex");
    const bundleSha = (await hashRuntimeBundleNoFollow(bin)).bundleSha256;
    const config = {
      ...parseCanaryConfig(TEXT),
      runtimeBin: bin,
      gguf,
      ggufSha256: ggufSha,
      port: 5926,
      arms: [{ label: "bench", required: true, minChildSecondsLeft: 0, serverArgs: ["-c", "4096", "-np", "1", "--cache-ram", "16384", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192", "--cache-idle-slots", "--metrics"], suiteArgs: [], toolcallTrials: 0, benchmark: baseBench }],
    };
    const missing = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd(), gatewayToolChoiceNone: false, runtimeBinarySha256: null, runtimeBundleSha256: null },
      config.arms[0]!, dir, boundFetch(["http://127.0.0.1:5926"]), new AbortController().signal, { peakGtt: null, minUsable: null }, new Set(),
    );
    expect(missing.error).toMatch(new RegExp(`^${RUNTIME_PROBLEM_PREFIX}sha256 missing`));
    expect(missing.serverStopped).toBe(true);
    expect(existsSync(spawned)).toBe(false);

    const mismatch = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd(), gatewayToolChoiceNone: false, runtimeBinarySha256: "0".repeat(64), runtimeBundleSha256: bundleSha },
      config.arms[0]!, dir, boundFetch(["http://127.0.0.1:5926"]), new AbortController().signal, { peakGtt: null, minUsable: null }, new Set(),
    );
    expect(mismatch.error).toMatch(new RegExp(`^${RUNTIME_PROBLEM_PREFIX}sha256 changed`));
    expect(mismatch.serverStopped).toBe(true);
    expect(existsSync(spawned)).toBe(false);

    const swapDuringWindow = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd(), gatewayToolChoiceNone: false, runtimeBinarySha256: binSha, runtimeBundleSha256: bundleSha },
      config.arms[0]!, dir, boundFetch(["http://127.0.0.1:5926"]), new AbortController().signal, { peakGtt: null, minUsable: null }, new Set(),
      undefined,
      async () => {
        writeFileSync(lib, "tampered-lib");
        return null;
      },
    );
    expect(swapDuringWindow.error).toMatch(new RegExp(`^${RUNTIME_PROBLEM_PREFIX}bundle changed while revalidating`));
    expect(swapDuringWindow.serverStopped).toBe(true);
    expect(existsSync(spawned)).toBe(false);

    // Model GGUF swapped during window revalidation fails closed without spawning.
    writeFileSync(lib, "original-lib");
    const restoredBundleSha = (await hashRuntimeBundleNoFollow(bin)).bundleSha256;
    const modelSwapDuringWindow = await runArm(
      { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd(), gatewayToolChoiceNone: false, runtimeBinarySha256: binSha, runtimeBundleSha256: restoredBundleSha },
      config.arms[0]!, dir, boundFetch(["http://127.0.0.1:5926"]), new AbortController().signal, { peakGtt: null, minUsable: null }, new Set(),
      undefined,
      async () => {
        writeFileSync(gguf, "tampered-model");
        return null;
      },
    );
    expect(modelSwapDuringWindow.error).toMatch(new RegExp(`^${MODEL_PROBLEM_PREFIX}changed while revalidating`));
    expect(modelSwapDuringWindow.serverStopped).toBe(true);
    expect(existsSync(spawned)).toBe(false);

    // Suite-only arm in a mixed config still enforces the run's runtime pin before launch.
    const suiteOnlyArm = { label: "suite-only", required: false, minChildSecondsLeft: 0, serverArgs: ["-c", "4096", "-np", "1"], suiteArgs: ["--only", "text"], toolcallTrials: 0 };
    const mixedConfig = { ...config, arms: [config.arms[0]!, suiteOnlyArm] };
    const mixedDrift = await runArm(
      { config: mixedConfig, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: process.cwd(), gatewayToolChoiceNone: false, runtimeBinarySha256: binSha, runtimeBundleSha256: "f".repeat(64) },
      suiteOnlyArm, dir, boundFetch(["http://127.0.0.1:5926"]), new AbortController().signal, { peakGtt: null, minUsable: null }, new Set(),
    );
    expect(mixedDrift.error).toMatch(new RegExp(`^${RUNTIME_PROBLEM_PREFIX}bundle sha256 changed`));
    expect(existsSync(spawned)).toBe(false);

    // A symlink escaping bin/ is rejected by hashRuntimeBundleNoFollow.
    const outside = join(dir, "outside.so");
    writeFileSync(outside, "evil");
    symlinkSync(outside, join(binDir, "libescape.so"));
    await expect(hashRuntimeBundleNoFollow(bin)).rejects.toThrow(/escapes bin\/|unreadable/);
  });
});
