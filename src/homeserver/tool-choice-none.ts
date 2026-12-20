/**
 * INFER-608: `tool_choice: "none"` must mean no tool call reaches the caller.
 *
 * llama.cpp's chat handlers (74e7f446 and 87a9305, e.g. common/parsers/qwen3-coder.cpp) turn the
 * tool parser and grammar off for `none` but still pass `tools` to the chat template, which renders
 * them into the prompt. A model that still wants to call then writes the raw call markup
 * (`<tool_call>…`, `[TOOL_CALLS]…`) into `content` (LFM3 canary INFER-583, NemoChonk canary
 * INFER-637). The gateway therefore removes `tools` and `tool_choice` before forwarding, so the
 * template never sees them and the model answers in plain text.
 *
 * Exception: a history with `tool_reference` content parts (deferred tools, e.g. LFM3) needs the
 * tool definitions in the template; such a request is forwarded unchanged.
 */

/** Advertised on GET /admin/maintenance/window so a release canary can verify the serving gateway strips. */
export const TOOL_CHOICE_NONE_CONTRACT = "strip-tools-v1";

function hasToolReference(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => {
    const content = (m as { content?: unknown } | null)?.content;
    return Array.isArray(content) && content.some((part) => (part as { type?: unknown } | null)?.type === "tool_reference");
  });
}

/** Mutates a parsed chat body; returns true when tools were removed. */
export function stripToolsForToolChoiceNone(body: Record<string, unknown>): boolean {
  if (body["tool_choice"] !== "none") return false;
  if (hasToolReference(body["messages"])) return false;
  delete body["tools"];
  delete body["tool_choice"];
  return true;
}
