import { CONTENT_CAPTURE_NONE, CONTENT_CAPTURE_SUPPRESSED } from "./content-capture.js";
import { isKeyHashActive } from "./keystore.js";
import { isOAuthGrantActive } from "./oauth.js";
import { isKeyedExposureFingerprintAvailable } from "./task-exposure.js";
import {
  ASK_BATCH_MAX_CONCURRENCY,
  ASK_BATCH_MAX_TASKS,
  badRequestTrace,
  genericToolErrorTrace,
  type McpPrincipal,
  type McpTraceOverride,
  type ToolCallOutcome,
} from "./mcp-tool-defs.js";

export interface AskBatchEntry {
  reasoning_content?: string | null;
  reasoning_truncated?: boolean | null;
  index: number;
  ok: boolean;
  model: string | null;
  text: string | null;
  finish_reason: string | null;
  truncated: boolean | null;
  usage: unknown;
  feedback_handle?: string;
  content_capture?: typeof CONTENT_CAPTURE_SUPPRESSED;
  error: { message: string; m5_code: string | null; retryable: boolean; retry_after_seconds: number | null } | null;
}

/** Content-free class of a thrown value for logs: the error's name, never its message. */
export function faultClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function askBatchEntry(index: number, out: ToolCallOutcome): AskBatchEntry {
  const structured = isPlainObject(out.structuredContent) ? out.structuredContent : null;
  const meta = out.meta ?? {};
  const retryAfter = meta["retry_after_seconds"];
  return {
    index,
    ok: !out.isError,
    model: typeof structured?.["model"] === "string" ? structured["model"] : null,
    text: structured !== null && typeof structured["text"] === "string" ? structured["text"] : (out.isError ? null : out.text),
    finish_reason: typeof structured?.["finish_reason"] === "string" ? structured["finish_reason"] : null,
    truncated: typeof structured?.["truncated"] === "boolean" ? structured["truncated"] : null,
    usage: structured?.["usage"] ?? null,
    ...(structured !== null && "reasoning_content" in structured ? {
      reasoning_content: (structured["reasoning_content"] as string | null | undefined) ?? null,
      reasoning_truncated: (structured["reasoning_truncated"] as boolean | null | undefined) ?? null,
    } : {}),
    // INFER-533: keep the per-item feedback handle a single ask would have returned.
    ...(typeof structured?.["feedback_handle"] === "string" ? { feedback_handle: structured["feedback_handle"] } : {}),
    // PR #539 Low 6: report per-item suppression so mixed-capture batches identify suppressed items.
    ...(meta["content_capture"] === CONTENT_CAPTURE_SUPPRESSED ? { content_capture: CONTENT_CAPTURE_SUPPRESSED } : {}),
    error: out.isError
      ? {
          message: out.text,
          m5_code: typeof meta["m5_code"] === "string" ? meta["m5_code"] : (structured?.["finish_reason"] === "length" ? "token_limit" : null),
          retryable: meta["retryable"] === true,
          retry_after_seconds: typeof retryAfter === "number" ? retryAfter : null,
        }
      : null,
  };
}

export function renderAskBatchText(results: readonly AskBatchEntry[]): string {
  return results.map((entry) => {
    const head = entry.ok
      ? `===== TASK ${entry.index} (${entry.model ?? "unknown"}) ok =====`
      : `===== TASK ${entry.index} failed${entry.error?.m5_code ? ` (${entry.error.m5_code})` : ""} =====`;
    const body = entry.ok ? entry.text ?? "" : [entry.error?.message ?? "", entry.text ?? ""].filter((part) => part !== "").join("\n");
    return `${head}\n${body}`;
  }).join("\n\n");
}

/** Type checks the shared ask normalizer is lenient about; a bad item fails on its own (review L5). */
export function askBatchItemProblem(task: unknown): string | null {
  if (!isPlainObject(task)) return "Each ask_batch task must be an object of ask arguments.";
  if (task["system"] !== undefined && typeof task["system"] !== "string") return "'system' must be a string.";
  const maxTokens = task["max_tokens"];
  if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens < 1)) {
    return "'max_tokens' must be a positive number.";
  }
  if (task["files"] !== undefined && (!Array.isArray(task["files"]) || task["files"].some((f) => typeof f !== "string"))) {
    return "'files' must be an array of strings.";
  }
  return null;
}

/**
 * Re-check, before each item, that the credential that authenticated the batch is still active
 * (review M4): a key revoked or rotated mid-batch must not keep spending or reading files.
 */
export function askBatchCredentialStillValid(principal: McpPrincipal): boolean {
  if (principal.oauthGrantId !== undefined && !isOAuthGrantActive(principal.oauthGrantId)) return false;
  if (principal.keyHash !== null && !isKeyHashActive(principal.keyHash)) return false;
  if (principal.revalidate !== undefined) {
    // Exact presented token (expiry/refresh) and current scope: a key narrowed in place mid-batch
    // must not keep using its old, wider scope for later items.
    const current = principal.revalidate();
    if (current === null || current.scope !== principal.scope || current.keyHash !== principal.keyHash) return false;
  }
  return true;
}

/** A lookup error fails only this item closed (logged without content), never the whole batch. */
export function safeCredentialCheck(principal: McpPrincipal): boolean {
  try {
    return askBatchCredentialStillValid(principal);
  } catch (error) {
    console.warn("ask_batch credential re-check failed", { reason: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/** Marks a whole-batch refusal returned before any task ran (INFER-533). */
export const ASK_BATCH_NOT_RUN_META = Object.freeze({ m5_code: "invalid_request", retryable: false });

/**
 * INFER-525: run several independent `ask` tasks in one tool call. Every task is dispatched through
 * callTool("ask") itself, so authorization, model allow-lists, files grants, credits, quotas,
 * admission, logging and metering are exactly those of a single ask — the batch adds no authority.
 * Concurrency is bounded by the key's own max_parallel (and ASK_BATCH_MAX_CONCURRENCY) so a batch
 * cannot exceed the key's parallel limit by itself.
 */
export async function runAskBatch<Ctx extends { principal: McpPrincipal; signal?: AbortSignal }>(
  args: Record<string, unknown>,
  ctx: Ctx,
  callAsk: (taskArgs: Record<string, unknown>, ctx: Ctx) => Promise<ToolCallOutcome>,
): Promise<ToolCallOutcome> {
  const unknownKeys = Object.keys(args).filter((key) => key !== "tasks" && key !== "content_capture");
  if (unknownKeys.length > 0) {
    return { text: `ask_batch: unknown argument '${unknownKeys[0]}'.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  const tasks = args["tasks"];
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > ASK_BATCH_MAX_TASKS) {
    return { text: `ask_batch requires 'tasks': an array of 1–${ASK_BATCH_MAX_TASKS} ask argument objects.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  const batchCapture = args["content_capture"];
  if (batchCapture !== undefined && batchCapture !== CONTENT_CAPTURE_NONE) {
    return { text: `ask_batch: 'content_capture' must be '${CONTENT_CAPTURE_NONE}' when given.`, isError: true, meta: ASK_BATCH_NOT_RUN_META, trace: badRequestTrace() };
  }
  if (batchCapture === CONTENT_CAPTURE_NONE && !isKeyedExposureFingerprintAvailable()) {
    return {
      text: "content_capture 'none' is not available on this gateway (exposure fingerprint key not provisioned); nothing was run.",
      isError: true,
      meta: { m5_code: "content_capture_unavailable", retryable: false },
      trace: badRequestTrace(),
    };
  }

  const results: AskBatchEntry[] = new Array(tasks.length);
  const traces: Array<McpTraceOverride | undefined> = new Array(tasks.length);
  const concurrency = Math.max(1, Math.min(ctx.principal.maxParallel > 0 ? ctx.principal.maxParallel : 1, ASK_BATCH_MAX_CONCURRENCY, tasks.length));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const index = next++;
      const task = tasks[index];
      let out: ToolCallOutcome;
      const invalid = askBatchItemProblem(task);
      if (ctx.signal?.aborted === true) {
        // The client is gone: never START another billable task for a response nobody reads.
        out = { text: "Not started: the client disconnected before this task began.", isError: true,
          meta: { m5_code: "client_closed", retryable: true }, trace: { traceOutcome: "client_closed" } };
      } else if (!safeCredentialCheck(ctx.principal)) {
        out = { text: "Not started: this key or its grant was revoked or expired during the batch.", isError: true,
          meta: { m5_code: "invalid_api_key", retryable: false },
          trace: { traceOutcome: "auth_failed", traceErrorClass: "invalid_api_key" } };
      } else if (invalid !== null) {
        out = { text: invalid, isError: true, trace: badRequestTrace() };
      } else {
        const item = task as Record<string, unknown>;
        // A task's own content_capture is validated by ask itself; the batch value fills the gap.
        const taskArgs = batchCapture === undefined || "content_capture" in item ? item : { ...item, content_capture: batchCapture };
        try {
          out = await callAsk(taskArgs, ctx);
        } catch (error) {
          // INFER-533: keep the cause (its class only, never content) of an item turned into an error.
          console.warn("ask_batch: task failed inside the gateway", { index, reason: faultClass(error) });
          out = { text: "This task failed inside the gateway; other tasks were not affected.", isError: true,
            meta: { m5_code: "upstream_error", retryable: false }, trace: genericToolErrorTrace() };
        }
      }
      results[index] = askBatchEntry(index, out);
      traces[index] = out.trace ?? (out.isError ? genericToolErrorTrace() : undefined);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const succeeded = results.filter((entry) => entry.ok).length;
  const failed = results.length - succeeded;
  const structuredContent = { results, succeeded, failed };
  return {
    text: renderAskBatchText(results),
    isError: succeeded === 0,
    structuredContent,
    // INFER-533: every task of an accepted opt-out batch runs, if at all, with content_capture
    // "none" (a task's own value can only be "none"; anything else is refused before dispatch), so
    // the batch confirms suppression whatever its items' outcomes. A client then needs no guess
    // about which failed items never ran.
    ...(batchCapture === CONTENT_CAPTURE_NONE ? { meta: { content_capture: CONTENT_CAPTURE_SUPPRESSED } } : {}),
    ...(succeeded === 0 ? { trace: traces.find((trace) => trace !== undefined) ?? genericToolErrorTrace() } : {}),
  };
}
