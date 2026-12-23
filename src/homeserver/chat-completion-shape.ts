/**
 * Content-blind shape of one chat completion (INFER-640): whether the backend produced any text,
 * reasoning or tool call, and why it said it stopped. It holds booleans and a closed finish reason,
 * never text, so it is safe for the access log and /metrics.
 */

export type CompletionFinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "other" | "none";

/** `reasoning_only` and `empty` are the completions an agent harness shows as "no response". */
export type CompletionShape = "content" | "tool_calls" | "reasoning_only" | "empty";

const FINISH_REASONS: ReadonlySet<string> = new Set(["stop", "length", "tool_calls", "content_filter"]);

interface ChatPart {
  content?: unknown;
  reasoning_content?: unknown;
  reasoning?: unknown;
  tool_calls?: unknown;
  function_call?: unknown;
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

export class ChatCompletionShape {
  private hasContent = false;
  private hasReasoning = false;
  private hasToolCalls = false;
  private finish: CompletionFinishReason = "none";
  private done = false;
  private errorFrame = false;

  /**
   * Observe complete SSE lines and return their concatenated `choices[0].delta.content`.
   * A partial or non-JSON line contributes nothing; this never throws on one.
   */
  feedSse(sse: string): string {
    let out = "";
    for (const raw of sse.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice("data:".length).trim();
      if (payload === "") continue;
      if (payload === "[DONE]") {
        this.done = true;
        continue;
      }
      let frame: unknown;
      try {
        frame = JSON.parse(payload);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue;
      }
      if (frame === null || typeof frame !== "object") continue;
      const { choices, error } = frame as { choices?: unknown; error?: unknown };
      if (error !== undefined && error !== null) this.errorFrame = true;
      out += this.observeChoices(choices, "delta");
    }
    return out;
  }

  /** Observe a parsed non-streaming body's `choices`. */
  feedBody(choices: unknown): void {
    this.observeChoices(choices, "message");
  }

  private observeChoices(choices: unknown, key: "delta" | "message"): string {
    if (!Array.isArray(choices)) return "";
    let first = "";
    choices.forEach((choice: unknown, index) => {
      if (choice === null || typeof choice !== "object") return;
      const { finish_reason: finish, [key]: part } = choice as { finish_reason?: unknown; delta?: ChatPart; message?: ChatPart };
      if (isText(finish)) this.finish = FINISH_REASONS.has(finish) ? (finish as CompletionFinishReason) : "other";
      if (part === null || typeof part !== "object") return;
      if (isText(part.content)) {
        this.hasContent = true;
        if (index === 0) first = part.content;
      } else if (Array.isArray(part.content) && part.content.length > 0) {
        this.hasContent = true;
      }
      if (isText(part.reasoning_content) || isText(part.reasoning)) this.hasReasoning = true;
      if ((Array.isArray(part.tool_calls) && part.tool_calls.length > 0) ||
          (part.function_call !== undefined && part.function_call !== null)) this.hasToolCalls = true;
    });
    return first;
  }

  get finishReason(): CompletionFinishReason {
    return this.finish;
  }

  get shape(): CompletionShape {
    if (this.hasToolCalls) return "tool_calls";
    if (this.hasContent) return "content";
    return this.hasReasoning ? "reasoning_only" : "empty";
  }

  /**
   * A stream that closed without a finish reason, a `[DONE]` marker or an error frame was cut off,
   * even when the socket closed cleanly.
   */
  get streamTerminated(): boolean {
    return this.done || this.finish !== "none" || this.errorFrame;
  }
}
