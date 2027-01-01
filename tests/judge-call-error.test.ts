/**
 * Regression test for INFER-796 — a judge model call that throws must fail
 * only that judgment, not the whole `npm run run:judge` process.
 *
 * Pre-fix, `judgeWithOpus` / `judgeWithO4Mini` awaited their first
 * `callModel()` without a catch, so an HTTP error, a lost connection, or a
 * 200 reply without `choices` escaped to `main` in src/judge/index.ts, which
 * logged "Fatal:" and exited — every remaining judgment was skipped and no
 * summary was printed.
 *
 * Required behaviour, for both judges:
 * - a first call that throws returns `{ ok: false, error: <message> }`, so
 *   main prints `ERROR: <message>`, counts the failure, keeps going, and
 *   exits 1 (main's handling of `ok: false` is unchanged);
 * - the judgment fails at once: the second call is made only when the first
 *   call gave an answer that is not valid JSON;
 * - the existing retry behaviour (error thrown by the retry call) is kept.
 *
 * No network: the `openai` module is stubbed per test, as in judge.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TaskDefinition } from "../src/types.js";

const codingTask: TaskDefinition = {
  id: "test-coding-task",
  category: "simple-coding",
  title: "Implement a personnummer validator",
  prompt: "Write a TypeScript function that validates a Swedish personnummer.",
  expectedCapabilities: ["Parse personnummer format"],
  difficulty: 2,
  tags: ["typescript"],
  maxTokens: 1000,
};

/** Replace the `openai` module so `new OpenAI(...)` returns a stub client. */
function stubOpenAI(create: ReturnType<typeof vi.fn>): void {
  vi.doMock("openai", () => ({
    default: vi.fn().mockImplementation(function () {
      return { chat: { completions: { create } } };
    }),
  }));
}

beforeEach(() => {
  vi.resetModules();
  // createOpenAIClient refuses to construct a client while this is set —
  // a configuration error, not a judge call; keep it out of the way.
  delete process.env["OPENAI_CUSTOM_HEADERS"];
});

// ─── judgeWithOpus: first call throws ────────────────────────────────────────

describe("judgeWithOpus — a throwing first call (INFER-796)", () => {
  it("turns a rejected call into a failed judgment carrying the error message, with no second call", async () => {
    const create = vi.fn().mockRejectedValue(new Error("429 rate limit exceeded"));
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      // main prints this verbatim as `ERROR: <message>`
      expect(result.error).toBe("429 rate limit exceeded");
    }
    // Fails at once: a thrown call does not trigger the JSON-instruction retry.
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("fails the judgment on a 200 reply without `choices` instead of crashing the run", async () => {
    const create = vi.fn().mockResolvedValue({ error: { message: "upstream error" } });
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(typeof result.error).toBe("string");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("fails the judgment on a reply with `choices: null`", async () => {
    const create = vi.fn().mockResolvedValue({ choices: null });
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("handles a thrown value that is not an Error", async () => {
    const create = vi.fn().mockRejectedValue("connection reset");
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("connection reset");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("handles an Error with an empty message", async () => {
    const create = vi.fn().mockRejectedValue(new Error(""));
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("catches a synchronous throw from the call path", async () => {
    const create = vi.fn().mockImplementation(() => {
      throw new Error("boom");
    });
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("boom");
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// ─── judgeWithO4Mini: first call throws ──────────────────────────────────────

describe("judgeWithO4Mini — a throwing first call (INFER-796)", () => {
  it("turns a rejected call into a failed judgment carrying the error message, with no second call", async () => {
    const create = vi.fn().mockRejectedValue(new Error("429 rate limit exceeded"));
    stubOpenAI(create);

    const { judgeWithO4Mini } = await import("../src/judge/o4mini-judge.js");
    const result = await judgeWithO4Mini(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("429 rate limit exceeded");
    }
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("fails the judgment on a 200 reply without `choices`", async () => {
    const create = vi.fn().mockResolvedValue({});
    stubOpenAI(create);

    const { judgeWithO4Mini } = await import("../src/judge/o4mini-judge.js");
    const result = await judgeWithO4Mini(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(typeof result.error).toBe("string");
    expect(create).toHaveBeenCalledTimes(1);
  });
});

// ─── Retry behaviour that must not change ────────────────────────────────────

describe("retry behaviour preserved", () => {
  it("opus: a retry call that throws keeps the `Retry failed:` wording and is made (first answer was not JSON)", async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({ choices: [{ message: { content: "not valid json" } }] })
      .mockRejectedValueOnce(new Error("429 rate limit exceeded"));
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Retry failed:");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("opus: `choices: []` does not throw — empty content is not valid JSON, so the retry still happens", async () => {
    const create = vi.fn().mockResolvedValue({ choices: [] });
    stubOpenAI(create);

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const result = await judgeWithOpus(codingTask, "function foo() {}");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("JSON parse failed");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("the same failure given twice: both judges fail independently, each with its own message", async () => {
    const opusCreate = vi.fn().mockRejectedValue(new Error("opus is down"));
    const o4miniCreate = vi.fn().mockRejectedValue(new Error("o4-mini is down"));
    vi.doMock("openai", () => ({
      default: vi.fn().mockImplementation(function (options: { baseURL?: string }) {
        // Both judges build their client the same way; distinguish by call
        // order is fragile, so return a client whose create throws for
        // whichever model is requested.
        return {
          chat: {
            completions: {
              create: (params: { model?: string }) =>
                params?.model === "openai/o4-mini"
                  ? o4miniCreate(params)
                  : opusCreate(params),
            },
          },
        };
      }),
    }));

    const { judgeWithOpus } = await import("../src/judge/opus-judge.js");
    const { judgeWithO4Mini } = await import("../src/judge/o4mini-judge.js");

    const opusResult = await judgeWithOpus(codingTask, "function foo() {}");
    const o4miniResult = await judgeWithO4Mini(codingTask, "function foo() {}");

    expect(opusResult.ok).toBe(false);
    expect(o4miniResult.ok).toBe(false);
    if (!opusResult.ok) expect(opusResult.error).toBe("opus is down");
    if (!o4miniResult.ok) expect(o4miniResult.error).toBe("o4-mini is down");
  });
});