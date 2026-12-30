import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildVibeCommandArgs,
  parseRepoNameFromRemoteUrl,
  parseVibeDogfoodArgs,
  resolveVibeClientLabel,
  summarizeVibeSessionMeta,
} from "../scripts/vibe-dogfood.js";

const BASE = ["--branch", "feat/dogfood", "--worktree", "/tmp/wt-dogfood", "--prompt", "do the thing"];

describe("parseVibeDogfoodArgs", () => {
  it("applies the documented defaults", () => {
    const opts = parseVibeDogfoodArgs(BASE);
    expect(opts.model).toBe("muse-glimmer-1.5-30b-thinkingless");
    expect(opts.maxTurns).toBe(50);
    expect(opts.vibeBin).toBe("vibe");
    expect(opts.dryRun).toBe(false);
    expect(opts.branch).toBe("feat/dogfood");
    expect(opts.worktree).toBe("/tmp/wt-dogfood");
    expect(opts.prompt).toBe("do the thing");
    expect(opts.promptFile).toBeNull();
  });

  it("accepts valid flags, including --flag=value form", () => {
    const opts = parseVibeDogfoodArgs([
      "--branch=feat/x",
      "--worktree",
      "/tmp/wt-x",
      "--model",
      "qwen3-30b-instruct",
      "--max-turns=7",
      "--prompt-file",
      "prompt.md",
      "--vibe-bin",
      "/usr/local/bin/vibe",
      "--dry-run",
    ]);
    expect(opts).toMatchObject({
      branch: "feat/x",
      worktree: "/tmp/wt-x",
      model: "qwen3-30b-instruct",
      maxTurns: 7,
      prompt: null,
      promptFile: "prompt.md",
      vibeBin: "/usr/local/bin/vibe",
      dryRun: true,
    });
  });

  it("accepts the max-turns boundaries 1 and 200", () => {
    expect(parseVibeDogfoodArgs([...BASE, "--max-turns", "1"]).maxTurns).toBe(1);
    expect(parseVibeDogfoodArgs([...BASE, "--max-turns", "200"]).maxTurns).toBe(200);
  });

  it.each(["0", "201", "-1", "1.5", "abc", "10x", ""])(
    "rejects invalid --max-turns %j",
    (value) => {
      expect(() => parseVibeDogfoodArgs([...BASE, "--max-turns", value])).toThrow(/--max-turns/);
    },
  );

  it("rejects a missing --max-turns value", () => {
    expect(() => parseVibeDogfoodArgs([...BASE, "--max-turns"])).toThrow(/--max-turns/);
  });

  it("rejects missing required flags", () => {
    expect(() => parseVibeDogfoodArgs([])).toThrow(/--branch/);
    expect(() =>
      parseVibeDogfoodArgs(["--worktree", "/tmp/wt", "--prompt", "x"]),
    ).toThrow(/--branch/);
    expect(() =>
      parseVibeDogfoodArgs(["--branch", "feat/x", "--prompt", "x"]),
    ).toThrow(/--worktree/);
    expect(() =>
      parseVibeDogfoodArgs(["--branch", "feat/x", "--worktree", "/tmp/wt"]),
    ).toThrow(/--prompt/);
  });

  it("rejects --prompt together with --prompt-file", () => {
    expect(() => parseVibeDogfoodArgs([...BASE, "--prompt-file", "p.md"])).toThrow(
      /mutually exclusive/,
    );
  });

  it("rejects unknown flags, duplicates, and empty values", () => {
    expect(() => parseVibeDogfoodArgs([...BASE, "--nope", "x"])).toThrow(/Unknown option/);
    expect(() => parseVibeDogfoodArgs([...BASE, "--model", "a", "--model", "b"])).toThrow(
      /only be specified once/,
    );
    expect(() => parseVibeDogfoodArgs([...BASE, "--model", ""])).toThrow(/--model/);
    expect(() => parseVibeDogfoodArgs([...BASE, "--branch"])).toThrow(/--branch/);
  });
});

describe("buildVibeCommandArgs", () => {
  it("always includes --trust, auto-approve, and the bounded flags in order", () => {
    expect(
      buildVibeCommandArgs({ model: "muse-glimmer-1.5-30b-thinkingless", maxTurns: 50, prompt: "hi" }),
    ).toEqual([
      "--trust",
      "--agent",
      "auto-approve",
      "--model",
      "muse-glimmer-1.5-30b-thinkingless",
      "--max-turns",
      "50",
      "-p",
      "hi",
      "--output",
      "text",
    ]);
  });

  it("never includes secrets or keys in argv", () => {
    const secret = "sk-m5-super-secret-sentinel";
    const args = buildVibeCommandArgs({
      model: "m",
      maxTurns: 3,
      prompt: "hi",
      // A stray secret-bearing field must not leak into argv.
      M5_API_KEY: secret,
      apiKey: secret,
    } as Parameters<typeof buildVibeCommandArgs>[0]);
    expect(args.join(" ")).not.toContain(secret);
    expect(args.join(" ")).not.toContain("M5_API_KEY");
    expect(args.join(" ")).not.toContain("apiKey");
    expect(args).not.toContain(secret);
  });

  it("rejects invalid model, maxTurns, and prompt", () => {
    expect(() => buildVibeCommandArgs({ model: "", maxTurns: 1, prompt: "x" })).toThrow();
    expect(() => buildVibeCommandArgs({ model: "m", maxTurns: 0, prompt: "x" })).toThrow();
    expect(() => buildVibeCommandArgs({ model: "m", maxTurns: 201, prompt: "x" })).toThrow();
    expect(() => buildVibeCommandArgs({ model: "m", maxTurns: 1.5, prompt: "x" })).toThrow();
    expect(() => buildVibeCommandArgs({ model: "m", maxTurns: 1, prompt: "  " })).toThrow();
  });
});

const WORKTREE = "/tmp/wt-dogfood";

function realShapedMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: "abc-123",
    environment: { working_directory: WORKTREE },
    origin_directory: WORKTREE,
    checkout_root: WORKTREE,
    config: { active_model: "muse-glimmer-1.5-30b-thinkingless", model_name: "muse-glimmer-1.5-30b-thinkingless" },
    token_usage: {
      input_tokens: 1000,
      output_tokens: 100,
      total_tokens: 1100,
      cached_input_tokens: 250,
    },
    ...overrides,
  };
}

describe("summarizeVibeSessionMeta", () => {
  it("extracts tokens and computes cacheHitPct from a real-shaped meta", () => {
    expect(summarizeVibeSessionMeta(realShapedMeta(), WORKTREE)).toEqual({
      model: "muse-glimmer-1.5-30b-thinkingless",
      inputTokens: 1000,
      cachedInputTokens: 250,
      outputTokens: 100,
      totalTokens: 1100,
      cacheHitPct: 25,
    });
  });

  it("accepts a JSON string and rounds cacheHitPct to two decimals", () => {
    const meta = realShapedMeta({
      token_usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, cached_input_tokens: 1 },
    });
    expect(summarizeVibeSessionMeta(JSON.stringify(meta), WORKTREE)?.cacheHitPct).toBe(33.33);
  });

  it("falls back to model_name and computes a missing total", () => {
    const meta = realShapedMeta({
      config: { model_name: "fallback-model" },
      token_usage: { input_tokens: 200, output_tokens: 50, cached_input_tokens: 200 },
    });
    expect(summarizeVibeSessionMeta(meta, WORKTREE)).toEqual({
      model: "fallback-model",
      inputTokens: 200,
      cachedInputTokens: 200,
      outputTokens: 50,
      totalTokens: 250,
      cacheHitPct: 100,
    });
  });

  it("reports cacheHitPct 0 when there are no input tokens", () => {
    const meta = realShapedMeta({
      token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_input_tokens: 0 },
    });
    expect(summarizeVibeSessionMeta(meta, WORKTREE)?.cacheHitPct).toBe(0);
  });

  it("returns null for a session from a different worktree", () => {
    expect(summarizeVibeSessionMeta(realShapedMeta(), "/tmp/other-worktree")).toBeNull();
  });

  it("returns null for missing or malformed meta", () => {
    expect(summarizeVibeSessionMeta(null, WORKTREE)).toBeNull();
    expect(summarizeVibeSessionMeta(undefined, WORKTREE)).toBeNull();
    expect(summarizeVibeSessionMeta([], WORKTREE)).toBeNull();
    expect(summarizeVibeSessionMeta("{not json", WORKTREE)).toBeNull();
    expect(summarizeVibeSessionMeta("42", WORKTREE)).toBeNull();
    expect(summarizeVibeSessionMeta({}, WORKTREE)).toBeNull();
    expect(summarizeVibeSessionMeta({ config: { active_model: "m" } }, WORKTREE)).toBeNull();
    expect(
      summarizeVibeSessionMeta(
        { config: { active_model: "m" }, token_usage: { input_tokens: "many" } },
        WORKTREE,
      ),
    ).toBeNull();
    expect(summarizeVibeSessionMeta(realShapedMeta(), "")).toBeNull();
  });
});

describe("CLI --dry-run", () => {
  it("prints the planned worktree and secret-free argv and exits 0", () => {
    const env = { ...process.env };
    delete env.M5_API_KEY;
    const stdout = execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/vibe-dogfood.ts", ...BASE, "--dry-run"],
      { encoding: "utf8", env },
    );
    const plan = JSON.parse(stdout) as { worktree: string; args: string[]; dryRun: boolean };
    expect(plan.dryRun).toBe(true);
    expect(plan.worktree).toBe(WORKTREE);
    expect(plan.args).toContain("--trust");
    expect(plan.args).toContain("--agent");
    expect(plan.args).toContain("auto-approve");
    expect(stdout).not.toContain("M5_API_KEY");
  });

  it("resolves --prompt-file in dry-run without needing M5_API_KEY", () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-dogfood-test-"));
    try {
      const promptFile = join(dir, "prompt.md");
      writeFileSync(promptFile, "file prompt\n");
      const env = { ...process.env };
      delete env.M5_API_KEY;
      const stdout = execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/vibe-dogfood.ts",
          "--branch",
          "feat/dogfood",
          "--worktree",
          WORKTREE,
          "--prompt-file",
          promptFile,
          "--dry-run",
        ],
        { encoding: "utf8", env },
      );
      const plan = JSON.parse(stdout) as { args: string[]; client: string | null };
      expect(plan.args[plan.args.indexOf("-p") + 1]).toBe("file prompt");
      expect(plan.client).toBe(resolveVibeClientLabel(process.cwd(), env));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("INFER-780 resolveVibeClientLabel", () => {
  it("parses remote URLs and prefers M5_CLIENT env when set", () => {
    expect(parseRepoNameFromRemoteUrl("git@github.com:Magnus-Gille/munin-memory.git")).toBe("munin-memory");
    expect(parseRepoNameFromRemoteUrl("https://github.com/org/foo:bar.git")).toBe("foo:bar");
    expect(parseRepoNameFromRemoteUrl("ssh://git@host:2222")).toBeNull();
    expect(resolveVibeClientLabel(process.cwd(), { M5_CLIENT: "custom-proj" })).toBe("custom-proj");
    expect(resolveVibeClientLabel(process.cwd(), {})).toBeTruthy();
  });

  it("collapses a sibling git worktree without a remote to the canonical repository name", () => {
    const base = mkdtempSync(join(tmpdir(), "vibe-wt-client-"));
    try {
      const repoDir = join(base, "mariefred-lidar");
      const wtDir = join(base, "mariefred-lidar-worktrees", "feat-test");
      execFileSync("git", ["init", repoDir], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
      writeFileSync(join(repoDir, "README.md"), "hi\n");
      execFileSync("git", ["-C", repoDir, "add", "README.md"], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "worktree", "add", "-b", "feat-test", wtDir], { stdio: "ignore" });

      expect(resolveVibeClientLabel(wtDir, {})).toBe("mariefred-lidar");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("returns null in a non-git directory without M5_CLIENT", () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-nogit-"));
    try {
      expect(resolveVibeClientLabel(dir, {})).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
