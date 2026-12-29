import { afterEach, describe, expect, it, vi } from "vitest";
import { runLocalInference } from "../src/runner/local-client.js";

// INFER-740: half an answer from Ollama must not count as the model's whole answer.
const text = (content: string) => JSON.stringify({ message: { content }, done: false }) + "\n";
const end = (extra: object = {}) => JSON.stringify({ message: { content: "" }, done: true, done_reason: "stop", prompt_eval_count: 7, eval_count: 3, ...extra });

function stream(...chunks: string[]) {
  const encoder = new TextEncoder();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  })));
  return runLocalInference("m", "p", { maxTokens: 3 });
}

afterEach(() => vi.unstubAllGlobals());

describe("runLocalInference", () => {
  it("fails with Ollama's own error when the stream ends with one", async () => {
    expect(await stream(text("Half an"), '{"error":"model runner has unexpectedly stopped"}\n'))
      .toMatchObject({ ok: false, error: expect.stringContaining("model runner has unexpectedly stopped") });
  });

  it("fails when the stream ends without done", async () => {
    expect(await stream(text("Half an"))).toMatchObject({ ok: false, error: expect.stringContaining("ended early") });
    // A last line that was cut in the middle is not an end either.
    expect(await stream(text("Half an"), end().slice(0, 40))).toMatchObject({ ok: false, error: expect.stringContaining("ended early") });
  });

  it("reports an answer cut at the token limit as truncated, with its token counts", async () => {
    expect(await stream(text("Half an"), end({ done_reason: "length" }) + "\n"))
      .toMatchObject({ ok: false, truncated: true, finishReason: "length", promptTokens: 7, completionTokens: 3 });
  });

  it.each(["\n", ""])("returns a complete answer, last line ending in %j", async (last) => {
    expect(await stream(text("A whole "), text("answer"), end() + last))
      .toMatchObject({ ok: true, response: "A whole answer", promptTokens: 7, completionTokens: 3 });
  });
});
