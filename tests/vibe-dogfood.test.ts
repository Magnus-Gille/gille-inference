import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_MODEL,
  MAX_MAX_RETRIES,
  MIN_MAX_RETRIES,
  QUALIFIED_AUTO_MODELS,
  RESUME_PROMPT,
  buildVibeCommandArgs,
  computeRetryDelayMs,
  defaultMaxTurnsForModel,
  findLatestSessionId,
  findSessionSummary,
  formatVibeStreamEvent,
  linkNodeModules,
  nodeModulesProblem,
  parseRepoNameFromRemoteUrl,
  parseTransientVibeFailure,
  parseVibeDogfoodArgs,
  resolveAutoModel,
  resolveM5ApiKey,
  resolveVibeClientLabel,
  runVibeStreaming,
  runVibeText,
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
    expect(opts.maxRetries).toBe(DEFAULT_MAX_RETRIES);
    expect(opts.thinking).toBeNull();
  });

  it("applies model-aware default max-turns and lets explicit --max-turns win (INFER-775)", () => {
    expect(defaultMaxTurnsForModel("muse-glimmer-1.5-30b-thinkingless")).toBe(45);
    expect(defaultMaxTurnsForModel("muse-glimmer-1.5-30b-thinkingless-loom")).toBe(45);
    expect(defaultMaxTurnsForModel("qwen4-35b-a3b-loom")).toBe(60);
    expect(defaultMaxTurnsForModel("nemochonk-nano-95b-a7b-gufo")).toBe(50);

    const glimmerLoomOpts = parseVibeDogfoodArgs([...BASE, "--model", "muse-glimmer-1.5-30b-thinkingless-loom"]);
    expect(glimmerLoomOpts.maxTurns).toBe(45);
    expect(glimmerLoomOpts.maxTurnsExplicit).toBe(false);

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

describe("INFER-781 --max-retries and --thinking parsing", () => {
  it("defaults maxRetries to 3 and thinking to null", () => {
    const opts = parseVibeDogfoodArgs(BASE);
    expect(opts.maxRetries).toBe(3);
    expect(DEFAULT_MAX_RETRIES).toBe(3);
    expect(opts.thinking).toBeNull();
  });

  it("accepts the max-retries boundaries 0 and 10 and the --flag=value form", () => {
    expect(MIN_MAX_RETRIES).toBe(0);
    expect(MAX_MAX_RETRIES).toBe(10);
    expect(parseVibeDogfoodArgs([...BASE, "--max-retries", "0"]).maxRetries).toBe(0);
    expect(parseVibeDogfoodArgs([...BASE, "--max-retries", "10"]).maxRetries).toBe(10);
    expect(parseVibeDogfoodArgs([...BASE, "--max-retries=5"]).maxRetries).toBe(5);
  });

  it.each(["11", "-1", "1.5", "abc", "10x", ""])(
    "rejects invalid --max-retries %j",
    (value) => {
      expect(() => parseVibeDogfoodArgs([...BASE, "--max-retries", value])).toThrow(/--max-retries/);
    },
  );

  it("rejects a missing --max-retries value", () => {
    expect(() => parseVibeDogfoodArgs([...BASE, "--max-retries"])).toThrow(/--max-retries/);
  });

  it("accepts --thinking off and on", () => {
    expect(parseVibeDogfoodArgs([...BASE, "--thinking", "off"]).thinking).toBe("off");
    expect(parseVibeDogfoodArgs([...BASE, "--thinking=on"]).thinking).toBe("on");
  });

  it.each(["high", "OFF", "yes", ""])(
    "rejects invalid --thinking %j",
    (value) => {
      expect(() => parseVibeDogfoodArgs([...BASE, "--thinking", value])).toThrow(/--thinking/);
    },
  );

  it("rejects a missing --thinking value and duplicate flags", () => {
    expect(() => parseVibeDogfoodArgs([...BASE, "--thinking"])).toThrow(/--thinking/);
    expect(() =>
      parseVibeDogfoodArgs([...BASE, "--thinking", "off", "--thinking", "on"]),
    ).toThrow(/only be specified once/);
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

  it("passes --thinking through only when off or on (INFER-781)", () => {
    const base = { model: "m", maxTurns: 3, prompt: "hi" };
    const off = buildVibeCommandArgs({ ...base, thinking: "off" });
    expect(off).toContain("--thinking");
    expect(off[off.indexOf("--thinking") + 1]).toBe("off");
    const on = buildVibeCommandArgs({ ...base, thinking: "on" });
    expect(on[on.indexOf("--thinking") + 1]).toBe("on");
    // Omitted or null leaves argv 100% unchanged.
    expect(buildVibeCommandArgs({ ...base, thinking: null })).toEqual(buildVibeCommandArgs(base));
    expect(buildVibeCommandArgs(base)).not.toContain("--thinking");
  });

  it("resumes with --resume <id> and the fixed continuation prompt instead of the original (INFER-781)", () => {
    const args = buildVibeCommandArgs({
      model: "m",
      maxTurns: 3,
      prompt: "the original prompt",
      resumeSessionId: "sess-abc-123",
    });
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe("sess-abc-123");
    expect(args).not.toContain("the original prompt");
    expect(args).toContain(RESUME_PROMPT);
    expect(args[args.indexOf("-p") + 1]).toBe(RESUME_PROMPT);
  });

  it("treats empty or null resumeSessionId as a clean run (INFER-781)", () => {
    const base = { model: "m", maxTurns: 3, prompt: "hi" };
    expect(buildVibeCommandArgs({ ...base, resumeSessionId: "" })).toEqual(
      buildVibeCommandArgs(base),
    );
    expect(buildVibeCommandArgs({ ...base, resumeSessionId: null })).toEqual(
      buildVibeCommandArgs(base),
    );
    expect(buildVibeCommandArgs({ ...base, resumeSessionId: "" })).not.toContain("--resume");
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

describe("INFER-781 parseTransientVibeFailure", () => {
  it.each(["upstream_unavailable", "upstream_timeout"])("does not resume after %s, which is a 503 on the public route (INFER-804)", (code) => {
    expect(parseTransientVibeFailure(`HTTP 503 {"error":{"code":"${code}"}}`)).toBeNull();
    expect(parseTransientVibeFailure("HTTP 503 {}")).not.toBeNull();
    // An earlier backend failure does not hide a retryable refusal that ended the run.
    expect(parseTransientVibeFailure(`HTTP 503 {"code":"${code}"}\nHTTP 429 retry-after: 9`)).toEqual({ statusCode: 429, retryAfterSeconds: 9 });
  });

  it("detects a real-shaped 503 queue timeout with a Retry-After hint", () => {
    const stderr = [
      "Error: POST /v1/chat/completions failed: 503 Service Unavailable",
      "server_busy: model loading, retry after 30s",
    ].join("\n");
    expect(parseTransientVibeFailure(stderr)).toEqual({
      statusCode: 503,
      retryAfterSeconds: 30,
    });
  });

  it("detects a real-shaped 429 tokens-per-minute rate limit", () => {
    const stderr =
      "Error: gateway rate_limit: 429 Too Many Requests (tokens per minute exceeded); Retry-After: 45";
    expect(parseTransientVibeFailure(stderr)).toEqual({
      statusCode: 429,
      retryAfterSeconds: 45,
    });
  });

  it("recognizes status/503, Python SDK Status 503/429, and Error code: 503/429 forms without a hint", () => {
    expect(parseTransientVibeFailure("upstream status/503")).toEqual({
      statusCode: 503,
      retryAfterSeconds: null,
    });
    expect(parseTransientVibeFailure("upstream status/429")).toEqual({
      statusCode: 429,
      retryAfterSeconds: null,
    });
    expect(parseTransientVibeFailure("API error occurred: Status 503")).toEqual({
      statusCode: 503,
      retryAfterSeconds: null,
    });
    expect(parseTransientVibeFailure("Error code: 429 - {'error': {'type': 'rate_limit'}}")).toEqual({
      statusCode: 429,
      retryAfterSeconds: null,
    });
  });

  it("parses 'retry after N seconds', ms units, and JSON retry_after_seconds without misparsing words starting with 'm'", () => {
    expect(
      parseTransientVibeFailure("503 Service Unavailable, retry after 60 seconds")
        ?.retryAfterSeconds,
    ).toBe(60);
    expect(
      parseTransientVibeFailure("503 Service Unavailable, retry after 500ms")?.retryAfterSeconds,
    ).toBe(1);
    expect(
      parseTransientVibeFailure("503 Service Unavailable, retry after 2 more attempts")
        ?.retryAfterSeconds,
    ).toBe(2);
    expect(
      parseTransientVibeFailure('HTTP 503 {"code":"server_busy","retry_after_seconds":15}')
        ?.retryAfterSeconds,
    ).toBe(15);
  });

  it("clamps Retry-After to [1, 120] seconds", () => {
    expect(
      parseTransientVibeFailure("503 Service Unavailable, retry after 0s")?.retryAfterSeconds,
    ).toBe(1);
    expect(
      parseTransientVibeFailure("429 Too Many Requests, Retry-After: 500")?.retryAfterSeconds,
    ).toBe(120);
  });

  it.each([
    "400 Bad Request: invalid request body",
    "401 Unauthorized: invalid API credentials",
    "403 Forbidden: access denied",
    "404 Not Found: unknown model",
    "402 credits_exhausted: payment required",
    "503 tests passed, 1 failed",
    "at src/foo.ts:429:12",
    "listening on port 5030 (ref INFER-503)",
    "test name: server_busy handling works",
    "session completed successfully",
    "exit status 0",
    "",
  ])("returns null for non-transient or incidental output %j", (text) => {
    expect(parseTransientVibeFailure(text)).toBeNull();
  });
});

describe("INFER-781 computeRetryDelayMs", () => {
  it("honors an explicit Retry-After up to 120s (1s floor) and guards non-finite inputs", () => {
    expect(computeRetryDelayMs(1, 5)).toBe(5000);
    expect(computeRetryDelayMs(1, 0)).toBe(1000);
    expect(computeRetryDelayMs(1, 90)).toBe(90_000);
    expect(computeRetryDelayMs(1, 300)).toBe(120_000);
    expect(computeRetryDelayMs(0, null)).toBe(2000);
    expect(computeRetryDelayMs(Number.NaN, Number.NaN)).toBe(2000);
  });

  it("applies bounded exponential backoff without a hint", () => {
    expect(computeRetryDelayMs(1, null)).toBe(2000);
    expect(computeRetryDelayMs(2, null)).toBe(4000);
    expect(computeRetryDelayMs(3, null)).toBe(8000);
    // 2000 * 2^9 = 1_024_000 ms is capped at the 60s default.
    expect(computeRetryDelayMs(10, null)).toBe(60_000);
  });

  it("respects custom base and max delays", () => {
    expect(computeRetryDelayMs(1, null, 500, 1000)).toBe(500);
    expect(computeRetryDelayMs(3, null, 500, 1000)).toBe(1000);
    expect(computeRetryDelayMs(1, 2, 500, 1500)).toBe(1500);
  });
});

describe("INFER-781 findLatestSessionId", () => {
  function sessionMeta(sessionId: string, worktree: string): string {
    return JSON.stringify({
      session_id: sessionId,
      environment: { working_directory: worktree },
      config: { active_model: "muse-glimmer-1.5-30b-thinkingless" },
    });
  }

  it("returns the newest session id for the worktree, honoring minMtimeMs", () => {
    const base = mkdtempSync(join(tmpdir(), "vibe-session-id-"));
    try {
      const oldSession = join(base, "old-session");
      const newSession = join(base, "new-session");
      mkdirSync(oldSession, { recursive: true });
      mkdirSync(newSession, { recursive: true });
      const oldMetaPath = join(oldSession, "meta.json");
      const newMetaPath = join(newSession, "meta.json");
      writeFileSync(oldMetaPath, sessionMeta("old-sess", WORKTREE));
      writeFileSync(newMetaPath, sessionMeta("new-sess", WORKTREE));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(oldMetaPath, oldTime, oldTime);

      const cutoffMs = Date.now() - 5_000;
      expect(findLatestSessionId(WORKTREE, cutoffMs, base)).toBe("new-sess");
      // Without a cutoff the stale session still matches, newest first.
      expect(findLatestSessionId(WORKTREE, undefined, base)).toBe("new-sess");
      // A cutoff in the future rejects everything.
      expect(findLatestSessionId(WORKTREE, Date.now() + 60_000, base)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("isolates sessions by worktree directory and skips unattributed or flag-like session_ids", () => {
    const base = mkdtempSync(join(tmpdir(), "vibe-session-iso-"));
    try {
      const otherSession = join(base, "other-session");
      const unattributed = join(base, "unattributed-session");
      const flagSession = join(base, "flag-session");
      mkdirSync(otherSession, { recursive: true });
      mkdirSync(unattributed, { recursive: true });
      mkdirSync(flagSession, { recursive: true });
      writeFileSync(join(otherSession, "meta.json"), sessionMeta("other-sess", "/tmp/other-worktree"));
      writeFileSync(
        join(unattributed, "meta.json"),
        JSON.stringify({ session_id: "unattributed-sess", config: { active_model: "m" } }),
      );
      writeFileSync(join(flagSession, "meta.json"), sessionMeta("--agent", WORKTREE));
      expect(findLatestSessionId(WORKTREE, undefined, base)).toBeNull();
      expect(() =>
        buildVibeCommandArgs({ model: "m", maxTurns: 5, prompt: "hi", resumeSessionId: "--agent" }),
      ).toThrow(/resumeSessionId/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("runVibeText tees redacted stderr asynchronously without leaking active secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-text-runner-"));
    try {
      const syntheticVal = ["hs", "owner", "c".repeat(20)].join("_");
      const fakeBin = join(dir, "fake-vibe-text.mjs");
      writeFileSync(
        fakeBin,
        `process.stderr.write("HTTP 503 Service Unavailable auth=${syntheticVal} Retry after 2s\\n"); process.exit(2);\n`,
      );
      const teed: string[] = [];
      const captured: string[] = [];
      const res = await runVibeText(process.execPath, [fakeBin], dir, process.env, {
        redactSecrets: [syntheticVal],
        writeStderr: (chunk) => teed.push(chunk),
        onStderr: (chunk) => captured.push(chunk),
      });
      expect(res.status).toBe(2);
      expect(teed.join("")).not.toContain(syntheticVal);
      expect(teed.join("")).toContain("[REDACTED]");
      expect(captured.join("")).not.toContain(syntheticVal);
      expect(parseTransientVibeFailure(captured.join(""))).toEqual({
        statusCode: 503,
        retryAfterSeconds: 2,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when the unified directory is missing or metas are malformed", () => {
    const base = mkdtempSync(join(tmpdir(), "vibe-session-missing-"));
    try {
      expect(findLatestSessionId(WORKTREE, undefined, join(base, "nope"))).toBeNull();
      const broken = join(base, "broken-session");
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, "meta.json"), "{not json");
      expect(findLatestSessionId(WORKTREE, undefined, base)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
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

  it("includes maxRetries and thinking in the dry-run plan (INFER-781)", () => {
    const env = { ...process.env };
    delete env.M5_API_KEY;
    const stdout = execFileSync(
      process.execPath,
      ["--import", "tsx", "scripts/vibe-dogfood.ts", ...BASE, "--max-retries", "5", "--thinking", "off", "--dry-run"],
      { encoding: "utf8", env },
    );
    const plan = JSON.parse(stdout) as {
      dryRun: boolean;
      maxRetries: number;
      thinking: string | null;
      args: string[];
    };
    expect(plan.dryRun).toBe(true);
    expect(plan.maxRetries).toBe(5);
    expect(plan.thinking).toBe("off");
    expect(plan.args[plan.args.indexOf("--thinking") + 1]).toBe("off");
    expect(plan.args).not.toContain("--resume");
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

    // Staged/un-dogfooded Glimmer Loom is NOT auto-selected even when resident (INFER-791).
    const stagedOnly = await resolveAutoModel({
      gatewayUrl: "https://inference.example.com",
      fetchImpl: (async () => ({
        status: 200,
        ok: true,
        json: async () => ({
          models: [modelEntry("muse-glimmer-1.5-30b-thinkingless-loom", { loaded: true })],
        }),
      })) as unknown as typeof fetch,
    });
    expect(stagedOnly).toBe(DEFAULT_MODEL);

    const stagedWithQwen4 = await resolveAutoModel({
      gatewayUrl: "https://inference.example.com",
      fetchImpl: (async () => ({
        status: 200,
        ok: true,
        json: async () => ({
          models: [
            modelEntry("muse-glimmer-1.5-30b-thinkingless-loom", { loaded: true }),
            { id: QUALIFIED_AUTO_MODELS[1], state: "resident" },
          ],
        }),
      })) as unknown as typeof fetch,
    });
    expect(stagedWithQwen4).toBe("qwen4-35b-a3b-loom");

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
    const state = { step: 0 };
    const effectLine = JSON.stringify({
      type: "effect",
      title: "file_system.edit",
      state: {
        status: "completed",
        display: { success: true, verb: "Edited", message: "scripts/vibe-dogfood.ts" },
      },
    });
    expect(formatVibeStreamEvent(effectLine, state)).toBe(
      "[step 1] Edited scripts/vibe-dogfood.ts",
    );

    const failedEffect = JSON.stringify({
      type: "effect",
      detail: { toolName: "bash", display: { verb: "Ran", message: "npm test", success: false } },
      state: { status: "failed" },
    });
    expect(formatVibeStreamEvent(failedEffect, state)).toBe(
      "[step 2] Ran npm test (failed)",
    );

    const fakeBearer = ["Bear", "er ", "sentinel", "12345"].join("");
    const toolCall = JSON.stringify({
      type: "tool_call",
      tool_name: "bash",
      command: `curl -H 'Authorization: ${fakeBearer}' https://inference.example.com`,
    });
    const scrubbed = formatVibeStreamEvent(toolCall, state);
    expect(scrubbed).toContain("[step 3] bash:");
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).not.toContain("sentinel12345");

    expect(formatVibeStreamEvent(JSON.stringify({ type: "reasoning", text: "internal" }), state)).toBeNull();
    expect(formatVibeStreamEvent(JSON.stringify({ type: "message", role: "user", content: [] }), state)).toBeNull();
    expect(formatVibeStreamEvent("not json", state)).toBeNull();
    expect(formatVibeStreamEvent("", state)).toBeNull();
    expect(state.step).toBe(3);
  });

  it("scrubs M5 hs_owner_ keys, active secrets, ANSI codes, and numbers entries although turnId stays the same", () => {
    const state = { step: 0 };
    const syntheticM5 = ["hs", "owner", "a".repeat(20)].join("_");
    const customRuntimeVal = ["custom", "runtime", "val", "9999"].join("-");
    const line1 = JSON.stringify({
      type: "effect",
      turnId: "turn-1",
      detail: { display: { settledVerb: "Ran", settledMessage: `\x1b[31mecho ${syntheticM5} ${customRuntimeVal}\x1b[0m` } },
    });
    const out1 = formatVibeStreamEvent(line1, state, [customRuntimeVal]);
    expect(out1).toBe("[step 1] Ran echo [REDACTED] [REDACTED]");

    // vibe keeps one turnId for the whole prompt (INFER-811), so every entry counts.
    const line2 = JSON.stringify({
      type: "message",
      role: "assistant",
      turnId: "turn-1",
      content: [{ type: "text", text: "Finished editing." }],
    });
    expect(formatVibeStreamEvent(line2, state, [customRuntimeVal])).toBe("[step 2] Finished editing.");

        const line3 = JSON.stringify({
      type: "message",
      role: "assistant",
      turnId: "turn-2",
      text: "x".repeat(200),
    });
    const out3 = formatVibeStreamEvent(line3, state);
    expect(out3?.startsWith("[step 3] ")).toBe(true);
    expect(out3?.endsWith("…")).toBe(true);
    expect(out3!.length).toBeLessThanOrEqual("[step 3] ".length + 120);

    // An update of the entry shown last keeps its number; a call that did not complete is marked.
    const write = (status: string) => formatVibeStreamEvent(JSON.stringify({
      type: "effect", id: "e9", turnId: "turn-2", title: "file_system.write_file", state: { status },
      detail: { toolName: "file_system.write_file", display: { message: "file_system.write_file" } },
    }), state);
    expect(write("running")).toBe("[step 4] file_system.write_file (running)");
    expect(write("skipped")).toBe("[step 4] file_system.write_file (skipped)");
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
      const res = await runVibeStreaming(process.execPath, [fakeBin], dir, process.env, {
        writeProgress: (line) => lines.push(line),
        redactSecrets: [syntheticToken],
      });
      expect(res.status).toBe(0);
      expect(lines).toEqual([
        "[step 1] Edited åäö-fil.ts [REDACTED]",
        "[step 2] Klart!",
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

describe("INFER-811 nodeModulesProblem", () => {
  const worktree = (entry: string | null): string => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-modules-"));
    if (entry !== null) {
      mkdirSync(join(dir, "node_modules", "vitest"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "vitest", "package.json"), JSON.stringify({ name: "vitest", type: "module", exports: { "./node": "./node.js" } }));
      writeFileSync(join(dir, "node_modules", "vitest", "node.js"), entry);
    }
    return dir;
  };

  it("names the cause and the repair when the test runner cannot load", () => {
    const problem = nodeModulesProblem(worktree("import '@rolldown/binding-wasm32-wasi';"));
    expect(problem).toContain("@rolldown/binding-wasm32-wasi");
    expect(problem).toMatch(/npm ci/);
  });

  it("is silent for a working install and for a project without vitest", () => {
    expect(nodeModulesProblem(worktree("export {};"))).toBeNull();
    expect(nodeModulesProblem(worktree(null))).toBeNull();
    expect(nodeModulesProblem(process.cwd())).toBeNull();
  });
});
