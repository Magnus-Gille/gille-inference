import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// INFER-757: a cloud answer cut at the token limit is a failure, as from the local models, and what
// it used is still recorded. The mock stands in for the SDK client, so nothing reaches the network.
const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../src/runner/openai-client.js", () => ({ createOpenAIClient: () => ({ chat: { completions: { create } } }) }));

import { closeDb, getDb, initDb } from "../src/db.js";
import { executeCompoundTask } from "../src/orchestrator/executor.js";
import { ALL_STRATEGIES } from "../src/orchestrator/strategies.js";
import { runInference } from "../src/runner/openrouter-client.js";
import { runBatch } from "../src/runner/run-batch.js";
import { COMPOUND_TASKS } from "../src/tasks/compound.js";

const answer = (finish_reason: string | null, content: string | null = "Half an answ", extra: object = {}) => ({
  provider: "P",
  choices: [{ finish_reason, message: { role: "assistant", content, ...extra } }],
  usage: { prompt_tokens: 1000, completion_tokens: 500 },
});
const used = { promptTokens: 1000, completionTokens: 500, provider: "P", durationMs: expect.any(Number) };

let dir: string;
beforeEach(() => {
  vi.stubEnv("OPENROUTER_API_KEY", "test");
  vi.spyOn(console, "log").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "cut-answer-"));
  initDb(join(dir, "eval.db"));
});
afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  create.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runInference", () => {
  it.each([
    ["text", answer("length")],
    ["reasoning only", answer("length", null, { reasoning_content: "Let me think" })],
    ["nothing visible", answer("length", "")],
    ["every allowed token used, with another reason", answer("tool_calls")],
  ])("fails an answer cut at the token limit (%s), without a paid retry", async (_, completion) => {
    create.mockResolvedValue(completion);
    const result = await runInference("m", "p", { maxTokens: 500 });
    expect(result).toMatchObject({ ok: false, truncated: true, finishReason: completion.choices[0]!.finish_reason, error: expect.stringContaining("max_tokens=500"), ...used });
    expect(result).not.toHaveProperty("response");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("fails when the provider breaks off or says nothing", async () => {
    create.mockResolvedValueOnce(answer("error")).mockResolvedValueOnce(answer("stop", " "));
    const broken = await runInference("m", "p");
    expect(broken).toMatchObject({ ok: false, finishReason: "error", ...used });
    expect(broken).not.toHaveProperty("truncated");
    expect(await runInference("m", "p")).toMatchObject({ ok: false, error: expect.stringContaining("Empty response"), ...used });
  });

  it("leaves the counts out of a failure when the provider sends none", async () => {
    create.mockResolvedValue({ ...answer("length"), usage: undefined });
    const result = await runInference("m", "p");
    expect(result).toMatchObject({ ok: false, truncated: true });
    expect(result).not.toHaveProperty("completionTokens");
    await runBatch({ batchId: "b", modelIds: ["qwen/qwen3-14b"], taskIds: ["simple-001"] });
    expect(getDb().prepare("SELECT status, completion_tokens, cost_usd FROM runs").get())
      .toEqual({ status: "failed", completion_tokens: null, cost_usd: null });
  });

  it.each(["stop", null])("returns a whole answer (finish_reason %s)", async (reason) => {
    create.mockResolvedValue(answer(reason, "A whole answer"));
    expect(await runInference("m", "p")).toMatchObject({ ok: true, response: "A whole answer", ...used });
  });

  it("believes stop for an answer that ends exactly at the limit", async () => {
    create.mockResolvedValue(answer("stop", "Yes"));
    expect(await runInference("m", "p", { maxTokens: 500 })).toMatchObject({ ok: true, response: "Yes" });
  });
});

describe("what a cut answer used is recorded", () => {
  it("by the batch runner, which runs the task again next time", async () => {
    const batch = { batchId: "b", modelIds: ["qwen/qwen3-14b"], taskIds: ["simple-001"] };
    const row = () => getDb().prepare("SELECT * FROM runs").get() as Record<string, unknown>;
    create.mockResolvedValue(answer("length"));
    expect(await runBatch(batch)).toMatchObject({ completed: 0, failed: 1 });
    const cut = row();
    expect(cut).toMatchObject({ status: "failed", response: null, prompt_tokens: 1000, completion_tokens: 500, provider: "P" });
    expect(cut["cost_usd"]).toBeGreaterThan(0);

    create.mockResolvedValue(answer("stop", "A whole answer"));
    expect(await runBatch(batch)).toMatchObject({ completed: 1, failed: 0 });
    expect(row()).toMatchObject({ status: "completed", response: "A whole answer", error_message: null, cost_usd: cut["cost_usd"] });
  });

  it("by the orchestrator, where the job fails", async () => {
    const strategy = ALL_STRATEGIES.find((s) => s.id === "cloud-only")!;
    const task = COMPOUND_TASKS[0]!;
    create.mockResolvedValue(answer("stop", "whole")).mockResolvedValueOnce(answer("length"));
    expect(await executeCompoundTask(task, { batchId: "b", strategy })).toMatchObject({ ok: false });
    const calls = task.subTasks.length + 1;
    expect(create).toHaveBeenCalledTimes(calls);
    const job = getDb().prepare("SELECT * FROM orchestration_runs").get() as Record<string, unknown>;
    expect(job).toMatchObject({ status: "failed", total_prompt_tokens: 1000 * calls, total_completion_tokens: 500 * calls });
    const [first, second] = JSON.parse(job["sub_task_results_json"] as string) as Array<Record<string, unknown>>;
    expect(first).toMatchObject({ ok: false, output: "", completionTokens: 500, costUsd: second!["costUsd"] });
  });
});
