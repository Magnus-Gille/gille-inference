import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_MODEL,
  QUALIFIED_AUTO_MODELS,
  buildVibeCommandArgs,
  defaultMaxTurnsForModel,
  findSessionSummary,
  formatVibeStreamEvent,
  linkNodeModules,
  parseRepoNameFromRemoteUrl,
  parseVibeDogfoodArgs,
  resolveAutoModel,
  resolveM5ApiKey,
  resolveVibeClientLabel,
  runVibeStreaming,
  summarizeVibeSessionMeta,
  unlinkNodeModules,
} from "../scripts/vibe-dogfood.js";

const BASE = ["--branch", "feat/dogfood", "--worktree", "/tmp/wt-dogfood", "--prompt", "do the thing"];

describe("parseVibeDogfoodArgs", () => {
  it("applies the documented defaults (including model-aware max-turns)", () => {
    const opts = parseVibeDogfoodArgs(BASE);
    expect(opts.model).toBe("muse-glimmer-1.5-30b-thinkingless");
    expect(opts.maxTurns).toBe(45);
    expect(opts.maxTurnsExplicit).toBe(false);
    expect(opts.streamProgress).toBe(false);
    expect(opts.gatewayUrl).toBeNull();
    expect(opts.vibeBin).toBe("vibe");
    expect(opts.dryRun).toBe(false);
    expect(opts.branch).toBe("feat/dogfood");
    expect(opts.worktree).toBe("/tmp/wt-dogfood");
    expect(opts.prompt).toBe("do the thing");
    expect(opts.promptFile).toBeNull();
  });

  it("applies model-aware default max-turns and lets explicit --max-turns win (INFER-775)", () => {
    expect(defaultMaxTurnsForModel("muse-glimmer-1.5-30b-thinkingless")).toBe(45);
    expect(defaultMaxTurnsForModel("qwen4-35b-a3b-loom")).toBe(60);
    expect(defaultMaxTurnsForModel("nemochonk-nano-95b-a7b-gufo")).toBe(50);

    const loomOpts = parseVibeDogfoodArgs([...BASE, "--model", "qwen4-35b-a3b-loom"]);
    expect(loomOpts.maxTurns).toBe(60);
    expect(loomOpts.maxTurnsExplicit).toBe(false);

    const otherOpts = parseVibeDogfoodArgs([...BASE, "--model", "other-model"]);
    expect(otherOpts.maxTurns).toBe(50);
    expect(otherOpts.maxTurnsExplicit).toBe(false);

    const overrideOpts = parseVibeDogfoodArgs([
      ...BASE,
      "--model",
      "qwen4-35b-a3b-loom",
      "--max-turns",
      "12",
    ]);
    expect(overrideOpts.maxTurns).toBe(12);
    expect(overrideOpts.maxTurnsExplicit).toBe(true);
  });

  it("accepts --model auto, --gateway-url, and --stream-progress", () => {
    const opts = parseVibeDogfoodArgs([
      ...BASE,
      "--model",
      "auto",
      "--gateway-url",
      "https://inference.example.com",
      "--stream-progress",
    ]);
    expect(opts.model).toBe("auto");
    expect(opts.gatewayUrl).toBe("https://inference.example.com");
    expect(opts.streamProgress).toBe(true);
  });

  it("rejects leading-dash --branch values (flag injection guard)", () => {
    expect(() =>
      parseVibeDogfoodArgs(["--branch", "-evil", "--worktree", "/tmp/wt", "--prompt", "hi"]),
    ).toThrow(/--branch/);
    expect(() =>
      parseVibeDogfoodArgs(["--branch=--upload-pack=x", "--worktree", "/tmp/wt", "--prompt", "hi"]),
    ).toThrow(/--branch/);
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

  it("uses --output streaming when streamProgress is true", () => {
    const args = buildVibeCommandArgs({
      model: "muse-glimmer-1.5-30b-thinkingless",
      maxTurns: 45,
      prompt: "hi",
      streamProgress: true,
    });
    expect(args.slice(-2)).toEqual(["--output", "streaming"]);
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

describe("INFER-775 resolveAutoModel", () => {
  it("picks the resident qualified model in preference order", async () => {
    expect(QUALIFIED_AUTO_MODELS).toEqual([
      "muse-glimmer-1.5-30b-thinkingless",
      "qwen4-35b-a3b-loom",
    ]);

    const modelEntry = (name: string, props: Record<string, unknown>) => ({ key: name, ...props });
    const seenHeaders: Record<string, string>[] = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://inference.example.com/models");
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return {
        status: 200,
        ok: true,
        json: async () => ({
          models: [
            modelEntry("nemochonk-nano-95b-a7b-gufo", { loaded: true }),
            modelEntry(QUALIFIED_AUTO_MODELS[1], { loaded: true }),
          ],
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const picked = await resolveAutoModel({
      gatewayUrl: "https://inference.example.com/",
      apiKey: "test-key",
      fetchImpl: fetchMock,
    });
    expect(picked).toBe("qwen4-35b-a3b-loom");
    expect(seenHeaders[0]?.Authorization).toBe("Bearer test-key");

    // When both qualified models are resident, preference order picks Glimmer first.
    const bothLoaded = await resolveAutoModel({
      gatewayUrl: "https://inference.example.com",
      fetchImpl: (async () => ({
        status: 200,
        ok: true,
        json: async () => ({
          models: [
            { id: QUALIFIED_AUTO_MODELS[1], state: "resident" },
            modelEntry(QUALIFIED_AUTO_MODELS[0], { state: "loaded" }),
          ],
        }),
      })) as unknown as typeof fetch,
    });
    expect(bothLoaded).toBe("muse-glimmer-1.5-30b-thinkingless");
  });

  it("falls back safely to DEFAULT_MODEL when idle, missing URL, non-200, malformed, or network error", async () => {
    const modelEntry = (name: string, props: Record<string, unknown>) => ({ key: name, ...props });
    expect(await resolveAutoModel({})).toBe(DEFAULT_MODEL);
    expect(
      await resolveAutoModel({
        gatewayUrl: "https://inference.example.com",
        fetchImpl: (async () => ({
          status: 200,
          ok: true,
          json: async () => ({ models: [modelEntry(QUALIFIED_AUTO_MODELS[1], { loaded: false })] }),
        })) as unknown as typeof fetch,
      }),
    ).toBe(DEFAULT_MODEL);
    expect(
      await resolveAutoModel({
        gatewayUrl: "https://inference.example.com",
        fetchImpl: (async () => ({
          status: 503,
          ok: false,
          json: async () => ({}),
        })) as unknown as typeof fetch,
      }),
    ).toBe(DEFAULT_MODEL);
    expect(
      await resolveAutoModel({
        gatewayUrl: "https://inference.example.com",
        fetchImpl: (async () => ({
          status: 200,
          ok: true,
          json: async () => {
            throw new SyntaxError("bad json");
          },
        })) as unknown as typeof fetch,
      }),
    ).toBe(DEFAULT_MODEL);
    expect(
      await resolveAutoModel({
        gatewayUrl: "https://inference.example.com",
        fetchImpl: (async () => {
          throw new Error("ECONNREFUSED");
        }) as unknown as typeof fetch,
      }),
    ).toBe(DEFAULT_MODEL);
  });

  it("normalizes /v1 suffixes, strips query/fragment, trims apiKey, and rejects non-HTTP(S) URLs", async () => {
    const modelEntry = (name: string, props: Record<string, unknown>) => ({ key: name, ...props });
    const seenUrls: string[] = [];
    const seenAuth: Array<string | undefined> = [];
    const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(String(url));
      seenAuth.push(((init?.headers ?? {}) as Record<string, string>).Authorization);
      return {
        status: 200,
        ok: true,
        json: async () => ({ models: [modelEntry(QUALIFIED_AUTO_MODELS[1], { loaded: true })] }),
      } as unknown as Response;
    }) as typeof fetch;

    expect(
      await resolveAutoModel({
        gatewayUrl: "https://inference.example.com/v1/?foo=1#bar",
        apiKey: "  trimmed-key \n",
        fetchImpl: fetchMock,
      }),
    ).toBe("qwen4-35b-a3b-loom");
    expect(seenUrls).toEqual(["https://inference.example.com/models"]);
    expect(seenAuth).toEqual(["Bearer trimmed-key"]);

    // Non-HTTP(S) scheme must never invoke fetch or transmit Authorization.
    let called = false;
    expect(
      await resolveAutoModel({
        gatewayUrl: "file:///etc/passwd",
        apiKey: "should-not-send",
        fetchImpl: (async () => {
          called = true;
          throw new Error("must not call");
        }) as unknown as typeof fetch,
      }),
    ).toBe(DEFAULT_MODEL);
    expect(called).toBe(false);
  });
});

describe("INFER-775 resolveM5ApiKey", () => {
  it("prefers trimmed M5_API_KEY env var without invoking security", () => {
    let called = false;
    const key = resolveM5ApiKey({
      env: { M5_API_KEY: "  env-secret-value \n" },
      platform: "darwin",
      spawnImpl: () => {
        called = true;
        return { status: 0, stdout: "keychain-value\n" };
      },
    });
    expect(key).toBe("env-secret-value");
    expect(called).toBe(false);
  });

  it("queries macOS Keychain only on darwin when M5_API_KEY is absent", () => {
    let calledArgs: string[] = [];
    const darwinKey = resolveM5ApiKey({
      env: {},
      platform: "darwin",
      spawnImpl: (cmd, args) => {
        expect(cmd).toBe("security");
        calledArgs = args;
        return { status: 0, stdout: "keychain-secret\n" };
      },
    });
    expect(darwinKey).toBe("keychain-secret");
    expect(calledArgs).toEqual([
      "find-generic-password",
      "-s",
      "gille-inference",
      "-a",
      "gateway-owner",
      "-w",
    ]);

    let linuxCalled = false;
    const linuxKey = resolveM5ApiKey({
      env: {},
      platform: "linux",
      spawnImpl: () => {
        linuxCalled = true;
        return { status: 0, stdout: "nope" };
      },
    });
    expect(linuxKey).toBeNull();
    expect(linuxCalled).toBe(false);

    const failedKeychain = resolveM5ApiKey({
      env: {},
      platform: "darwin",
      spawnImpl: () => ({ status: 44, stdout: "" }),
    });
    expect(failedKeychain).toBeNull();
  });
});

describe("INFER-779 formatVibeStreamEvent", () => {
  it("formats real vibe effect and assistant events and ignores reasoning/user/malformed lines", () => {
    const state = { turn: 0, maxTurns: 45 };
    const effectLine = JSON.stringify({
      type: "effect",
      title: "file_system.edit",
      state: {
        status: "completed",
        display: { success: true, verb: "Edited", message: "scripts/vibe-dogfood.ts" },
      },
    });
    expect(formatVibeStreamEvent(effectLine, state)).toBe(
      "[turn 1/45] Edited scripts/vibe-dogfood.ts",
    );

    const failedEffect = JSON.stringify({
      type: "effect",
      detail: { toolName: "bash", display: { verb: "Ran", message: "npm test", success: false } },
      state: { status: "failed" },
    });
    expect(formatVibeStreamEvent(failedEffect, state)).toBe(
      "[turn 2/45] Ran npm test (failed)",
    );

    const fakeBearer = ["Bear", "er ", "sentinel", "12345"].join("");
    const toolCall = JSON.stringify({
      type: "tool_call",
      tool_name: "bash",
      command: `curl -H 'Authorization: ${fakeBearer}' https://inference.example.com`,
    });
    const scrubbed = formatVibeStreamEvent(toolCall, state);
    expect(scrubbed).toContain("[turn 3/45] bash:");
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).not.toContain("sentinel12345");

    expect(formatVibeStreamEvent(JSON.stringify({ type: "reasoning", text: "internal" }), state)).toBeNull();
    expect(formatVibeStreamEvent(JSON.stringify({ type: "message", role: "user", content: [] }), state)).toBeNull();
    expect(formatVibeStreamEvent("not json", state)).toBeNull();
    expect(formatVibeStreamEvent("", state)).toBeNull();
    expect(state.turn).toBe(3);
  });

  it("scrubs M5 hs_owner_ keys, active secrets, ANSI codes, and dedupes turnId across events", () => {
    const state = { turn: 0, maxTurns: 45 };
    const syntheticM5 = ["hs", "owner", "a".repeat(20)].join("_");
    const customRuntimeVal = ["custom", "runtime", "val", "9999"].join("-");
    const line1 = JSON.stringify({
      type: "effect",
      turnId: "turn-1",
      detail: { display: { settledVerb: "Ran", settledMessage: `\x1b[31mecho ${syntheticM5} ${customRuntimeVal}\x1b[0m` } },
    });
    const out1 = formatVibeStreamEvent(line1, state, [customRuntimeVal]);
    expect(out1).toBe("[turn 1/45] Ran echo [REDACTED] [REDACTED]");

    // Same turnId on assistant text should NOT increment turn count again.
    const line2 = JSON.stringify({
      type: "message",
      role: "assistant",
      turnId: "turn-1",
      content: [{ type: "text", text: "Finished editing." }],
    });
    expect(formatVibeStreamEvent(line2, state, [customRuntimeVal])).toBe("[turn 1/45] Finished editing.");

    // New turnId increments turn count to 2.
    const line3 = JSON.stringify({
      type: "message",
      role: "assistant",
      turnId: "turn-2",
      text: "x".repeat(200),
    });
    const out3 = formatVibeStreamEvent(line3, state);
    expect(out3?.startsWith("[turn 2/45] ")).toBe(true);
    expect(out3?.endsWith("…")).toBe(true);
    expect(out3!.length).toBeLessThanOrEqual("[turn 2/45] ".length + 120);
  });
});

describe("INFER-779 runVibeStreaming & offline --dry-run --model auto", () => {
  it("streams chunk-split multi-byte UTF-8 NDJSON, scrubs active secrets, and flushes trailing lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-stream-runner-"));
    try {
      const syntheticToken = ["hs", "owner", "b".repeat(20)].join("_");
      const fakeBin = join(dir, "fake-vibe.mjs");
      writeFileSync(
        fakeBin,
        `
const ev1 = JSON.stringify({ type: "effect", turnId: "t1", state: { status: "completed", display: { verb: "Edited", message: "åäö-fil.ts ${syntheticToken}", success: true } } }) + "\\n";
const ev2 = JSON.stringify({ type: "message", role: "assistant", turnId: "t2", text: "Klart!" }); // no trailing newline
const buf1 = Buffer.from(ev1, "utf8");
// Split right inside a multi-byte UTF-8 character ("å")
const splitAt = buf1.indexOf(0xc3) + 1;
process.stdout.write(buf1.subarray(0, splitAt));
setTimeout(() => {
  process.stdout.write(buf1.subarray(splitAt));
  process.stdout.write(ev2);
}, 10);
`,
      );
      const lines: string[] = [];
      const res = await runVibeStreaming(process.execPath, [fakeBin], dir, process.env, 45, {
        writeProgress: (line) => lines.push(line),
        redactSecrets: [syntheticToken],
      });
      expect(res.status).toBe(0);
      expect(lines).toEqual([
        "[turn 1/45] Edited åäö-fil.ts [REDACTED]",
        "[turn 2/45] Klart!",
      ]);
      expect(lines.join("\n")).not.toContain(syntheticToken);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps --dry-run --model auto strictly offline and credential-free", () => {
    const env = { ...process.env, M5_GATEWAY_URL: "http://127.0.0.1:1" };
    delete env.M5_API_KEY;
    const stdout = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/vibe-dogfood.ts",
        ...BASE,
        "--model",
        "auto",
        "--stream-progress",
        "--dry-run",
      ],
      { encoding: "utf8", env },
    );
    const plan = JSON.parse(stdout) as {
      dryRun: boolean;
      model: string;
      autoModel: boolean;
      maxTurns: number;
      streamProgress: boolean;
      args: string[];
    };
    expect(plan.dryRun).toBe(true);
    expect(plan.autoModel).toBe(true);
    expect(plan.model).toBe(DEFAULT_MODEL);
    expect(plan.maxTurns).toBe(45);
    expect(plan.streamProgress).toBe(true);
    expect(plan.args.slice(-2)).toEqual(["--output", "streaming"]);
  });
});

describe("PR #886 hardenings: linkNodeModules & findSessionSummary mtime filtering", () => {
  it("replaces a dangling node_modules symlink cleanly without EEXIST", () => {
    const base = mkdtempSync(join(tmpdir(), "vibe-link-test-"));
    try {
      const repoRoot = join(base, "repo");
      const wtDir = join(base, "wt");
      mkdirSync(join(repoRoot, "node_modules"), { recursive: true });
      mkdirSync(wtDir, { recursive: true });
      // Create a dangling symlink at wtDir/node_modules
      symlinkSync(join(base, "deleted-target"), join(wtDir, "node_modules"), "dir");
      expect(lstatSync(join(wtDir, "node_modules")).isSymbolicLink()).toBe(true);

      const linked = linkNodeModules(repoRoot, wtDir);
      expect(linked).toBe(true);
      expect(readlinkSync(join(wtDir, "node_modules"))).toBe(join(repoRoot, "node_modules"));

      unlinkNodeModules(wtDir);
      expect(() => lstatSync(join(wtDir, "node_modules"))).toThrow();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("ignores stale session meta.json files older than minMtimeMs", () => {
    const base = mkdtempSync(join(tmpdir(), "vibe-session-mtime-"));
    try {
      const oldSession = join(base, "old-session");
      const newSession = join(base, "new-session");
      mkdirSync(oldSession, { recursive: true });
      mkdirSync(newSession, { recursive: true });

      const oldMetaPath = join(oldSession, "meta.json");
      const newMetaPath = join(newSession, "meta.json");
      writeFileSync(
        oldMetaPath,
        JSON.stringify(realShapedMeta({ config: { active_model: "stale-model" } })),
      );
      writeFileSync(
        newMetaPath,
        JSON.stringify(realShapedMeta({ config: { active_model: "fresh-model" } })),
      );

      const oldTime = new Date(Date.now() - 60_000);
      const cutoffMs = Date.now() - 5_000;
      utimesSync(oldMetaPath, oldTime, oldTime);

      expect(findSessionSummary(WORKTREE, cutoffMs, base)?.model).toBe("fresh-model");
      // Cutoff strictly in the future rejects both stale and current metas.
      expect(findSessionSummary(WORKTREE, Date.now() + 60_000, base)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
