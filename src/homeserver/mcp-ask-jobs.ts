import { ASK_JOB_TEMPLATE_MAX_MODELS, expandAskJobTemplate } from "./ask-job-template.js";
import { createHash, randomUUID } from "node:crypto";
import { effectiveModelCap, type AdmissionRejectionReason } from "./admission.js";
import {
  AskJobStore,
  DEFAULT_ASK_JOB_LIMITS,
  type AskJobLimits,
  type AskJobNotRunReason,
  type AskJobSubmitRefusal,
} from "./ask-jobs.js";
import { CONTENT_CAPTURE_NONE, CONTENT_CAPTURE_SUPPRESSED } from "./content-capture.js";
import { lookupActiveKeyByHash } from "./keystore.js";
import { ASK_WAIT_MAX_SECONDS, ASK_WAIT_OAUTH_DEFAULT_SECONDS, PROJECT_PROPERTY } from "./mcp-tool-defs.js";
import { normalizeAskArgs } from "./mcp-ask-arguments.js";
import { isOAuthGrantUsable } from "./oauth.js";
import { parseResponseFormat } from "./response-format.js";
import { isKeyedExposureFingerprintAvailable } from "./task-exposure.js";
import type {
  AskBatchEntry,
  McpPrincipal,
  McpToolDef,
  McpTraceOverride,
  ToolCallContext,
  ToolCallOutcome,
} from "./mcp.js";

// ─── INFER-573: asynchronous ask jobs ────────────────────────────────────────────────

export const ASK_JOB_TOOL_NAMES = ["submit_batch", "job_status", "job_result", "job_cancel", "list_jobs"] as const;
export type AskJobToolName = (typeof ASK_JOB_TOOL_NAMES)[number];

export function isAskJobToolName(name: string): name is AskJobToolName {
  return (ASK_JOB_TOOL_NAMES as readonly string[]).includes(name);
}

/** INFER-638: async-job submission refusals that mean "busy": per-credential vs gateway-wide caps. */
const ASK_JOB_BUSY_REASONS: ReadonlyMap<AskJobSubmitRefusal, AdmissionRejectionReason> = new Map([
  ["owner_active_limit", "job_key_limit"],
  ["owner_retained_limit", "job_key_limit"],
  ["gateway_active_limit", "job_gateway_limit"],
  ["gateway_retained_limit", "job_gateway_limit"],
]);

/**
 * Only refusals that happen BEFORE dispatch and bill nothing are retried inside a job. An upstream
 * timeout or backend error may already have used the GPU, so it is reported, never repeated.
 */
const ASK_JOB_RETRY_CODES: ReadonlySet<string> = new Set([
  "server_busy",
  "model_temporarily_unavailable",
  "rate_limited",
  "insufficient_memory",
  "m5_memory_busy",
]);
export const ASK_JOB_MAX_RETRIES = 3;
const ASK_JOB_RETRY_MIN_MS = 1_000;
const ASK_JOB_RETRY_MAX_MS = 120_000;
const ASK_JOB_RETRY_DEFAULT_MS = 15_000;
const ASK_JOB_RESULT_PAGE_DEFAULT = 25;
const ASK_JOB_RESULT_PAGE_MAX = 100;

const ASK_JOB_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const ASK_JOB_SHUTDOWN_DRAIN_MS = 10_000;
export type AskJobStoreHandle = AskJobStore<AskBatchEntry>;
/** Stores of the gateway instances currently open in this process (test helpers reach them here). */
const liveAskJobStores = new Set<AskJobStoreHandle>();

/**
 * Gateway start: a job store owned by ONE gateway instance, swept on a timer so expired results
 * (and jobs of revoked credentials) are dropped even when nobody calls a job tool. The caller
 * passes `store` to MCP dispatch and calls `close` on stop; other instances are unaffected.
 */
export function openAskJobs(): { store: AskJobStoreHandle; close: (drainTimeoutMs?: number) => Promise<void> } {
  const store = new AskJobStore<AskBatchEntry>({ ...DEFAULT_ASK_JOB_LIMITS });
  liveAskJobStores.add(store);
  const timer = setInterval(() => {
    try {
      store.sweepNow();
    } catch {
      console.warn("ask job: periodic sweep failed", { reason: "internal_error" });
    }
  }, ASK_JOB_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return {
    store,
    close: async (drainTimeoutMs = ASK_JOB_SHUTDOWN_DRAIN_MS) => {
      clearInterval(timer);
      liveAskJobStores.delete(store);
      const drained = await store.shutdown(drainTimeoutMs);
      if (!drained) {
        console.warn("ask job: shutdown drain timed out with an attempt still in flight", { drain_timeout_ms: drainTimeoutMs });
      }
    },
  };
}

/** Tests only: forget every job of every open gateway's store, with optional limits/clock/sleep. */
export function resetAskJobsForTests(
  limits: Partial<AskJobLimits> = {},
  now?: () => number,
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
): void {
  for (const store of liveAskJobStores) store.resetForTests({ ...DEFAULT_ASK_JOB_LIMITS, ...limits }, now, sleep);
}

/** Tests only: resolves when no job is queued or running in any open gateway's store. */
export async function askJobsIdleForTests(): Promise<void> {
  for (const store of liveAskJobStores) await store.idle();
}

/**
 * The credential a job is bound to: the exact OAuth grant, or the exact minted key. Null (no jobs)
 * for guests and for static keys, which have no revocable identity to re-check between tasks.
 */
export function askJobOwner(principal: McpPrincipal): string | null {
  if (principal.tier !== "owner" || principal.keyHash === null) return null;
  return principal.oauthGrantId !== undefined ? `oauth:${principal.oauthGrantId}` : `key:${principal.keyHash}`;
}

export interface AskJobToolDefDeps {
  askBatchMaxConcurrency: number;
  withoutProperty: <T extends { properties?: Record<string, unknown>; required?: readonly string[] }>(schema: T, name: string) => T;
}

export interface AskJobRunnerDeps {
  callTool: (name: string, args: Record<string, unknown>, ctx: ToolCallContext) => Promise<ToolCallOutcome>;
  askBatchMaxConcurrency: number;
  askBatchNotRunMeta: { readonly m5_code: "invalid_request"; readonly retryable: false };
  completeWithinBudgetProfile: "complete-within-budget";
  askBatchItemProblem: (task: unknown) => string | null;
  askBatchEntry: (index: number, out: ToolCallOutcome) => AskBatchEntry;
  renderAskBatchText: (results: readonly AskBatchEntry[]) => string;
  badRequestTrace: () => McpTraceOverride;
  faultClass: (error: unknown) => string;
  isPlainObject: (value: unknown) => value is Record<string, unknown>;
  safeCredentialCheck: (principal: McpPrincipal) => boolean;
}

/**
 * Syntax of one submit_batch item, checked at submission with the same validators `ask` uses, so a
 * malformed item refuses the whole job before any task runs. Authorization, allow-lists, files,
 * credits and admission stay with each task at execution time.
 */
function askJobItemProblem(task: unknown, deps: Pick<AskJobRunnerDeps, "askBatchItemProblem" | "completeWithinBudgetProfile">): string | null {
  const basic = deps.askBatchItemProblem(task);
  if (basic !== null) return basic;
  const item = task as Record<string, unknown>;
  if (typeof item["model"] !== "string" || typeof item["prompt"] !== "string") return "'model' and 'prompt' must be strings.";
  if ("content_capture" in item) return "set content_capture on the job, not on single tasks.";
  if ("project" in item) return "set project on the job, not on single tasks.";
  // Stored answers outlive the dispatch, so a file grant removed later could not be enforced on
  // them: server-side attachments are refused in jobs (use ask or ask_batch for those).
  if (item["files"] !== undefined) return "'files' attachments are not available in asynchronous jobs; use ask or ask_batch.";
  if ("wait_seconds" in item) return "'wait_seconds' is for a single ask; a job never waits.";
  if (item["response_format"] !== undefined) {
    const parsed = parseResponseFormat(item["response_format"], "response_format");
    if (!parsed.ok) return parsed.message;
  }
  if (item["include_reasoning"] !== undefined && typeof item["include_reasoning"] !== "boolean") {
    return "'include_reasoning' must be a boolean.";
  }
  const normalized = normalizeAskArgs(item, deps.completeWithinBudgetProfile);
  return normalized.ok ? null : normalized.message;
}

function submitBatchDescription(askBatchMaxConcurrency: number): string {
  return (
    `Start an ASYNCHRONOUS batch of 1–${DEFAULT_ASK_JOB_LIMITS.maxTasks} independent ask tasks and return at once with a job_id. ` +
    "Use it for work that would outlast an MCP client timeout (an evaluation over many cases, a cold model load). " +
    "Each item takes the ask tool's arguments and runs through exactly the same authorization, model allow-list, " +
    "credits, quotas, admission and content capture as a single ask (set content_capture and project on the job, not on items). " +
    "Give 'tasks', or 'template' to run the same inputs on one or more models without repeating shared text. " +
    "Server-side `files` attachments are not available in jobs (use ask or ask_batch). Pass an idempotency_key to make a retried submission safe. " +
    "Only the job store is memory-only: each task is an ordinary ask, so owner content logging applies unless content_capture is 'none'. " +
    "One job runs at a time on the gateway (FIFO); inside a job tasks run at most min(key max_parallel - 1, " +
    `gateway slots - 1, minimum per-model cap across tasks, ${askBatchMaxConcurrency}) at a time (at least 1), leaving a slot for interactive calls. A task refused before dispatch as busy, rate-limited or short of memory is retried ` +
    `up to ${ASK_JOB_MAX_RETRIES} times with backoff; other failures are reported, not retried. ` +
    "Then poll job_status and read job_result (paged, input order). Results live in gateway memory only, for " +
    `${DEFAULT_ASK_JOB_LIMITS.retentionMs / 3_600_000} h after the job finishes; a gateway restart drops them (job_status then says unknown job: resubmit). ` +
    "Only the credential that submitted a job (the same key, or the same OAuth grant) can see or cancel it. " +
    `Limits: ${DEFAULT_ASK_JOB_LIMITS.maxActivePerOwner} queued or running and ${DEFAULT_ASK_JOB_LIMITS.maxRetainedPerOwner} kept jobs per credential (a new job evicts your oldest finished one), ` +
    `${DEFAULT_ASK_JOB_LIMITS.maxRunMs / 3_600_000} h run time per job.`
  );
}

export function askJobToolDefs(askDef: McpToolDef, deps: AskJobToolDefDeps): McpToolDef[] {
  const jobId = { type: "string", description: "the job_id returned by submit_batch" };
  const idOnly = { type: "object", additionalProperties: false, properties: { job_id: jobId }, required: ["job_id"] };
  return [
    {
      name: "submit_batch",
      description: submitBatchDescription(deps.askBatchMaxConcurrency),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          tasks: {
            type: "array",
            minItems: 1,
            maxItems: DEFAULT_ASK_JOB_LIMITS.maxTasks,
            description: `1–${DEFAULT_ASK_JOB_LIMITS.maxTasks} independent ask calls; each item takes the ask tool's arguments`,
            // Attachments are refused in jobs (see askJobItemProblem), so they are not advertised.
            items: ["content_capture", "files", "project"].reduce((schema, name) => deps.withoutProperty(schema, name), askDef.inputSchema),
          },
          template: {
            type: "object",
            description: "instead of 'tasks': run every input on every model without repeating anything. Other ask arguments (system, max_tokens, " +
              "temperature, reasoning_effort, response_format, …) apply to all tasks. Order: all inputs on the first model, then on the next, " +
              "so result index = model position × number of inputs + input position",
            properties: {
              models: { type: "array", minItems: 1, maxItems: ASK_JOB_TEMPLATE_MAX_MODELS, items: { type: "string" }, description: "model ids" },
              inputs: { type: "array", minItems: 1, maxItems: DEFAULT_ASK_JOB_LIMITS.maxTasks, items: { type: "string" },
                description: `models × inputs may be at most ${DEFAULT_ASK_JOB_LIMITS.maxTasks} tasks` },
              prompt: { type: "string", description: "optional prompt around each input; must contain {{input}}. Default: the input alone" },
            },
            required: ["models", "inputs"],
          },
          project: PROJECT_PROPERTY,
          idempotency_key: {
            type: "string",
            pattern: "^[A-Za-z0-9_.:-]{1,128}$",
            description: "optional: resubmitting with the same key (same credential and content_capture) returns the original job instead of queuing a second one, e.g. after a lost response",
          },
          ...(isKeyedExposureFingerprintAvailable() ? {
            content_capture: {
              type: "string",
              enum: [CONTENT_CAPTURE_NONE],
              description: "optional opt-out applied to every task (same contract as ask.content_capture)",
            },
          } : {}),
        },
      },
    },
    {
      name: "job_status",
      description: "State and progress of one of your asynchronous ask jobs: queued, running, completed, cancelled or stopped (with stop_reason), task counts, queue position, what the running job ahead still has to do while yours is queued (waiting_for: models, tasks_left, running_seconds), and when its results expire.",
      inputSchema: idOnly,
    },
    {
      name: "job_result",
      description:
        `Finished task results of one of your asynchronous ask jobs, in input order, paged by offset/limit (default ${ASK_JOB_RESULT_PAGE_DEFAULT}, max ${ASK_JOB_RESULT_PAGE_MAX}). ` +
        "Each entry has the same shape as an ask_batch result. A page stops at the first task still pending, and next_offset then points at it (poll again); next_offset is null once every task is read. " +
        "Can be read while the job runs and until its results expire.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          job_id: jobId,
          offset: { type: "integer", minimum: 0, description: "first task index (default 0)" },
          limit: { type: "integer", minimum: 1, maximum: ASK_JOB_RESULT_PAGE_MAX, description: `page size (default ${ASK_JOB_RESULT_PAGE_DEFAULT})` },
        },
        required: ["job_id"],
      },
    },
    {
      name: "job_cancel",
      description: "Cancel one of your asynchronous ask jobs: no further task starts and any task in flight is aborted at once. The job is reported as cancelled (stop_reason 'cancelled') immediately and stays queryable until its results expire. Results already produced stay readable.",
      inputSchema: idOnly,
    },
    {
      name: "list_jobs",
      description: "Your asynchronous ask jobs still held by the gateway (oldest first), with the same fields as job_status, and job_slots_free: how many more jobs you could submit now (check it before writing out a large submit_batch; it is not a reservation).",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
  ];
}

const UNKNOWN_JOB_TEXT =
  "Unknown job. Jobs are visible only to the credential that submitted them, and live in gateway memory: " +
  "a gateway restart, the retention period ending, or revoking the key drops them. Resubmit if needed.";

function askJobRefusalText(reason: AskJobSubmitRefusal, limits: Readonly<AskJobLimits>): string {
  switch (reason) {
    case "too_many_tasks":
      return `submit_batch requires 'tasks': an array of 1–${limits.maxTasks} ask argument objects.`;
    case "owner_active_limit":
      return `Not accepted: this credential already has ${limits.maxActivePerOwner} queued or running jobs. Wait for one to finish or cancel one.`;
    case "gateway_active_limit":
      return "Not accepted: the gateway job queue is full. Retry later.";
    case "owner_retained_limit":
      return `Not accepted: this credential already holds ${limits.maxRetainedPerOwner} jobs. Finished jobs are dropped when their results expire.`;
    case "gateway_retained_limit":
      return "Not accepted: the gateway holds its maximum number of jobs. Retry later.";
    case "credential_invalid":
      return "Not accepted: the job this idempotency_key names is no longer available to this credential. Nothing was queued.";
    case "idempotency_conflict":
      return "Not accepted: this credential's allow-list or limits changed since the job for this idempotency_key was accepted. Use a new idempotency_key to resubmit.";
  }
}

function askJobNotRunEntry(index: number, reason: AskJobNotRunReason): AskBatchEntry {
  const [message, code, retryable]: [string, string, boolean] =
    reason === "cancelled" ? ["Not run: the job was cancelled.", "job_cancelled", false]
    : reason === "credential_revoked" ? ["Not run: the key or grant that submitted this job was revoked, expired or changed.", "invalid_api_key", false]
    : reason === "time_limit" ? ["Not run: the job reached its run-time limit.", "job_time_limit", true]
    : reason === "gateway_shutdown" ? ["Not run: the gateway stopped.", "gateway_shutdown", true]
    : reason === "internal_error" ? ["Not run: the job failed inside the gateway.", "upstream_error", false]
    : reason === "credential_check_failed" ? ["Not run: the gateway could not re-check the credential that submitted this job.", "upstream_error", true]
    : ["The answer was dropped: this job's stored results reached their size cap.", "result_too_large", false];
  return {
    index, ok: false, model: null, text: null, finish_reason: null, truncated: null, usage: null,
    error: { message, m5_code: code, retryable, retry_after_seconds: null },
  };
}

function askJobOnlyArgs(
  args: Record<string, unknown>,
  allowed: readonly string[],
  tool: string,
  deps: Pick<AskJobRunnerDeps, "askBatchNotRunMeta" | "badRequestTrace">,
): ToolCallOutcome | null {
  const unknown = Object.keys(args).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    return { text: `${tool}: unknown argument '${unknown}'.`, isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
  }
  return null;
}

function unknownJob(deps: Pick<AskJobRunnerDeps, "badRequestTrace">): ToolCallOutcome {
  return { text: UNKNOWN_JOB_TEXT, isError: true, meta: { m5_code: "unknown_job", retryable: false }, trace: deps.badRequestTrace() };
}

/**
 * INFER-573: the gateway services an async job keeps, picked field by field. A job outlives its
 * submitting request, so nothing per-request may be carried: every value here is created once per
 * gateway (module or factory scope) and holds no reference to a request, its headers or its token.
 * Adding a ToolCallContext field does not carry it into jobs; add it here only if it meets that rule.
 */
export const ASK_JOB_SERVICE_KEYS = [
  "cfg", "controller", "gatewayRequestId", "userAgent", "learningTaskCapabilityEpoch",
  "hostMemoryAdmission", "inflight", "contentCapture",
] as const;
type AskJobServices = Pick<ToolCallContext, (typeof ASK_JOB_SERVICE_KEYS)[number]>;
export function askJobServices(ctx: ToolCallContext): AskJobServices {
  return {
    cfg: ctx.cfg,
    controller: ctx.controller,
    // The submitting request's id and raw User-Agent header are not kept: job-local values instead.
    gatewayRequestId: `opaque:ask-job:${randomUUID()}`,
    userAgent: null,
    learningTaskCapabilityEpoch: ctx.learningTaskCapabilityEpoch,
    ...(ctx.hostMemoryAdmission === undefined ? {} : { hostMemoryAdmission: ctx.hostMemoryAdmission }),
    inflight: ctx.inflight,
    ...(ctx.contentCapture === undefined ? {} : { contentCapture: ctx.contentCapture }),
  };
}

/**
 * INFER-801: one `ask` whose caller stops waiting after `wait_seconds`. The ask runs exactly as it
 * otherwise would. If it is still going then, the job store takes it over as a one-task job and the
 * caller gets the job id. Nothing is sent twice, and a caller that leaves before that still aborts
 * the ask. When no job can be kept (no credential to bind it to, store full, attachments), the call
 * simply goes on waiting.
 */
export async function runAskWithWait(
  args: Record<string, unknown>,
  ctx: ToolCallContext,
  deps: Pick<AskJobRunnerDeps, "callTool" | "askBatchEntry" | "askBatchNotRunMeta" | "badRequestTrace" | "faultClass">,
): Promise<ToolCallOutcome> {
  const { wait_seconds: requested, ...askArgs } = args;
  const refuse = (text: string): ToolCallOutcome =>
    ({ text: `${text} This call was not run.`, isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() });
  if (requested !== undefined && (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1 || requested > ASK_WAIT_MAX_SECONDS)) {
    return refuse(`ask: 'wait_seconds' must be an integer 1–${ASK_WAIT_MAX_SECONDS}.`);
  }
  const { principal, askJobs: store } = ctx;
  const owner = askJobOwner(principal);
  const hasFiles = Array.isArray(askArgs["files"]) ? askArgs["files"].length > 0 : askArgs["files"] !== undefined;
  const canKeep = ctx.cfg.askJobs === "on" && owner !== null && store !== undefined;
  if (requested !== undefined && !canKeep) return refuse("ask: 'wait_seconds' needs an owner key or grant that can use asynchronous jobs.");
  // As in submit_batch: a stored answer outlives its dispatch, so a file grant removed later could not be enforced on it.
  if (requested !== undefined && hasFiles) return refuse("ask: 'wait_seconds' cannot be combined with 'files'.");
  const waitSeconds = requested ?? (principal.oauthGrantId !== undefined ? ASK_WAIT_OAUTH_DEFAULT_SECONDS : null);
  if (!canKeep || hasFiles || waitSeconds === null) return deps.callTool("ask", askArgs, ctx);

  // The same identity rule as submit_batch: before dispatch, when the job starts and on every read.
  const bound = { keyHash: principal.keyHash!, oauthGrantId: principal.oauthGrantId, scope: principal.scope, tier: principal.tier };
  const stillAuthorized = (): boolean => jobCredentialRecord(bound) !== null;
  const abort = new AbortController();
  const clientClosed = ctx.clientClosed;
  const onClientClosed = (): void => abort.abort();
  if (clientClosed?.aborted === true) abort.abort();
  else clientClosed?.addEventListener("abort", onClientClosed, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = deps.callTool("ask", askArgs, { ...ctx, clientClosed: abort.signal, signal: abort.signal, askStillAuthorized: stillAuthorized });
    const early = await Promise.race([
      pending,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitSeconds * 1000); }),
    ]);
    if (early !== null) return early;
    if (abort.signal.aborted) return await pending;

    const kept = store.adopt(owner, {
      checkCredential: () => (stillAuthorized() ? 1 : null),
      isOk: (entry) => entry.ok,
      sizeOf: (entry) => Buffer.byteLength(JSON.stringify(entry), "utf8"),
      notRun: askJobNotRunEntry,
      onFault: (index, error) => {
        console.warn("ask job: kept ask failed inside the gateway", { reason: deps.faultClass(error) });
        return deps.askBatchEntry(index, { text: "This ask failed inside the gateway.", isError: true,
          meta: { m5_code: "upstream_error", retryable: false } });
      },
      runTask: async (index, _task, signal) => {
        const entry = deps.askBatchEntry(index, await pending);
        return !entry.ok && entry.error?.m5_code === "client_closed" && signal.aborted ? null : entry;
      },
    }, abort, typeof askArgs["project"] === "string" ? askArgs["project"].trim() : ctx.client ?? null);
    if (!kept.ok) return await pending;
    pending.catch(() => {}); // a job stopped before its task started never awaits it
    const suppressed = askArgs["content_capture"] === CONTENT_CAPTURE_NONE || ctx.contentCapture === "suppressed";
    return {
      text: `The answer is not ready after ${waitSeconds} s. The call goes on as job ${kept.summary.job_id}: do not send it again. ` +
        "Poll job_status with that job_id, then read the answer with job_result.",
      // An error with no structuredContent: a caller that expects ask's output must not read this as an answer.
      isError: true,
      meta: { m5_code: "answer_pending", retryable: false, job_id: kept.summary.job_id,
        ...(suppressed ? { content_capture: CONTENT_CAPTURE_SUPPRESSED } : {}) },
      trace: { traceOutcome: "ok" },
    };
  } finally {
    clearTimeout(timer);
    clientClosed?.removeEventListener("abort", onClientClosed);
  }
}

/** The active key record a job is bound to, or null once the key or grant no longer carries the same authority. */
function jobCredentialRecord(bound: { keyHash: string; oauthGrantId: string | undefined; scope: McpPrincipal["scope"]; tier: McpPrincipal["tier"] }) {
  // OAuth: the grant must be active AND still hold a live access or refresh token, so a job
  // survives access-token expiry while refresh is possible, but not a grant nobody can use.
  if (bound.oauthGrantId !== undefined && !isOAuthGrantUsable(bound.oauthGrantId)) return null;
  const rec = lookupActiveKeyByHash(bound.keyHash);
  if (rec === null || rec.scope !== bound.scope || rec.tier !== bound.tier) return null;
  // max_parallel 0 blocks inference for the key: the job has no authority left to run.
  return rec.maxParallel <= 0 ? null : rec;
}

export async function runAskJobTool(
  name: AskJobToolName,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
  deps: AskJobRunnerDeps,
): Promise<ToolCallOutcome> {
  const owner = askJobOwner(ctx.principal);
  const store = ctx.askJobs;
  if (ctx.cfg.askJobs !== "on" || owner === null || store === undefined) {
    return { text: `Unknown tool '${name}'.`, isError: true, trace: deps.badRequestTrace() };
  }
  // The exact presented credential must still authenticate now (it may have expired or been
  // rotated while the request body was read); grant-level validity only continues accepted jobs.
  if (!deps.safeCredentialCheck(ctx.principal)) {
    return { text: "This key or its grant was revoked or expired; nothing was done.", isError: true,
      meta: { m5_code: "invalid_api_key", retryable: false },
      trace: { traceOutcome: "auth_failed", traceErrorClass: "invalid_api_key" } };
  }

  if (name === "list_jobs") {
    const bad = askJobOnlyArgs(args, [], name, deps);
    if (bad !== null) return bad;
    const structuredContent = { jobs: store.list(owner), job_slots_free: store.freeSlots(owner) };
    return { text: JSON.stringify(structuredContent), isError: false, structuredContent };
  }

  if (name === "job_status" || name === "job_cancel") {
    const bad = askJobOnlyArgs(args, ["job_id"], name, deps);
    if (bad !== null) return bad;
    const summary = name === "job_status" ? store.status(owner, args["job_id"]) : store.cancel(owner, args["job_id"]);
    if (summary === null) return unknownJob(deps);
    return { text: JSON.stringify(summary), isError: false, structuredContent: summary };
  }

  if (name === "job_result") {
    const bad = askJobOnlyArgs(args, ["job_id", "offset", "limit"], name, deps);
    if (bad !== null) return bad;
    const offset = args["offset"] ?? 0;
    const limit = args["limit"] ?? ASK_JOB_RESULT_PAGE_DEFAULT;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 ||
        typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > ASK_JOB_RESULT_PAGE_MAX) {
      return { text: `job_result: 'offset' must be an integer ≥ 0 and 'limit' an integer 1–${ASK_JOB_RESULT_PAGE_MAX}.`,
        isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
    }
    const page = store.results(owner, args["job_id"], offset, limit);
    if (page === null) return unknownJob(deps);
    const structuredContent = { ...page.summary, results: page.results, next_offset: page.nextOffset };
    const head = `job ${page.summary.job_id}: ${page.summary.state}, ${page.summary.done}/${page.summary.task_count} done` +
      (page.nextOffset === null ? "" : `, next_offset ${page.nextOffset}`);
    return { text: page.results.length === 0 ? head : `${head}\n\n${deps.renderAskBatchText(page.results)}`, isError: false, structuredContent };
  }

  // submit_batch
  const bad = askJobOnlyArgs(args, ["tasks", "template", "content_capture", "idempotency_key"], name, deps);
  if (bad !== null) return bad;
  const idempotencyKey = args["idempotency_key"];
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey))) {
    return { text: "submit_batch: 'idempotency_key' must be 1–128 characters of A–Z, a–z, 0–9, '_', '.', ':' or '-'.",
      isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
  }
  if ((args["tasks"] === undefined) === (args["template"] === undefined)) {
    return { text: "submit_batch: give either 'tasks' or 'template'. Nothing was queued.", isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
  }
  let tasks = args["tasks"];
  if (args["template"] !== undefined) {
    const expanded = expandAskJobTemplate(args["template"], store.jobLimits.maxTasks);
    if (!expanded.ok) {
      return { text: `submit_batch: ${expanded.message} Nothing was queued.`, isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
    }
    tasks = expanded.tasks;
  }
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > store.jobLimits.maxTasks) {
    return { text: askJobRefusalText("too_many_tasks", store.jobLimits), isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
  }
  const batchCapture = args["content_capture"];
  if (batchCapture !== undefined && batchCapture !== CONTENT_CAPTURE_NONE) {
    return { text: `submit_batch: 'content_capture' must be '${CONTENT_CAPTURE_NONE}' when given.`, isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
  }
  if ((batchCapture === CONTENT_CAPTURE_NONE || ctx.contentCapture === "suppressed") && !isKeyedExposureFingerprintAvailable()) {
    return {
      text: "content_capture 'none' is not available on this gateway (exposure fingerprint key not provisioned); nothing was run.",
      isError: true,
      meta: { m5_code: "content_capture_unavailable", retryable: false },
      trace: deps.badRequestTrace(),
    };
  }
  // Refuse the whole job up front for a malformed item: a job must not run half of a bad request.
  for (let index = 0; index < tasks.length; index++) {
    const problem = askJobItemProblem(tasks[index], deps);
    if (problem !== null) {
      return { text: `submit_batch: task ${index}: ${problem} Nothing was queued.`, isError: true, meta: deps.askBatchNotRunMeta, trace: deps.badRequestTrace() };
    }
  }

  // The job never keeps the presented credential (or a closure over it): it re-checks the bound
  // grant and key by identity before each task and refreshes allow-lists and limits from the
  // keystore, so a key narrowed, rotated, revoked or expired mid-job stops or narrows the job.
  const { revalidate: _presented, ...submitted } = ctx.principal;
  const keyHash = ctx.principal.keyHash!;
  const grantId = ctx.principal.oauthGrantId;
  let current: McpPrincipal = submitted;
  // A lookup that threw in the final pre-dispatch check is an execution fault: the store stops the
  // job as credential_check_failed even if the lookup recovers. Reads still use a fresh check.
  let lookupFailed = false;
  // Computed now: no callback below may close over `ctx`, whose principal holds the bearer.
  const gatewaySlots = (ctx.cfg.maxInflight > 0 ? ctx.cfg.maxInflight : 1) - 1;
  const batchModelCap = tasks.reduce<number>((cap, task) => {
    const model = typeof (task as Record<string, unknown>)["model"] === "string"
      ? (task as Record<string, unknown>)["model"] as string
      : null;
    return Math.min(
      cap,
      effectiveModelCap(ctx.cfg.maxInflight, model, ctx.cfg.modelMaxInflight, ctx.cfg.defaultModelMaxInflight),
    );
  }, ctx.cfg.maxInflight > 0 ? ctx.cfg.maxInflight : 1);
  const maxConcurrencyCap = Math.min(gatewaySlots, batchModelCap, deps.askBatchMaxConcurrency);
  const checkCredential = (): number | null => {
    const rec = jobCredentialRecord({ keyHash, oauthGrantId: grantId, scope: submitted.scope, tier: submitted.tier });
    if (rec === null) return null;
    current = {
      ...submitted,
      modelAllowList: rec.modelAllowList,
      limits: { rpm: rec.rpm, tpm: rec.tpm, dailyTokenBudget: rec.dailyTokenBudget },
      maxParallel: rec.maxParallel,
      creditLimit: rec.creditLimit,
    };
    // Leave one of the key's parallel slots, and one of the gateway's admission slots, free for
    // interactive calls when there is more than one.
    const keySlots = (rec.maxParallel > 0 ? rec.maxParallel : 1) - 1;
    return Math.max(1, Math.min(keySlots, maxConcurrencyCap));
  };
  // Long-lived gateway services only, picked by an explicit allow-list: neither the submitting
  // request's abort/close signals, its principal (whose revalidate closure holds the presented
  // token), nor any other per-request value is carried into the job.
  const jobCtxBase = askJobServices(ctx);
  // The owner's project label is the one request value a job keeps (INFER-805): display only.
  const client = ctx.client ?? null;
  const jobStillAuthorized = (): boolean => {
    // Latched: once a pre-dispatch lookup failed, no attempt of this job dispatches again.
    if (lookupFailed) return false;
    try {
      return checkCredential() !== null;
    } catch {
      lookupFailed = true;
      return false;
    }
  };

  // A credential that cannot run inference now (e.g. max_parallel 0) is refused before queuing.
  let usable: number | null;
  try {
    usable = checkCredential();
  } catch {
    usable = null;
  }
  if (usable === null) {
    return { text: "submit_batch: this credential cannot run inference jobs right now (no parallel slot, or its grant has no live token). Nothing was queued.",
      isError: true, meta: { m5_code: "route_not_allowed", retryable: false }, trace: { traceOutcome: "forbidden", traceErrorClass: "route_not_allowed" } };
  }

  const submitted_ = store.submit(owner, tasks, {
    checkCredential,
    executionFault: () => lookupFailed,
    isOk: (entry) => entry.ok,
    sizeOf: (entry) => Buffer.byteLength(JSON.stringify(entry), "utf8"),
    notRun: askJobNotRunEntry,
    onFault: (index, error) => {
      console.warn("ask job: task failed inside the gateway", { index, reason: deps.faultClass(error) });
      return deps.askBatchEntry(index, { text: "This task failed inside the gateway; other tasks were not affected.", isError: true,
        meta: { m5_code: "upstream_error", retryable: false } });
    },
    runTask: async (index, task, signal, shouldStop) => {
      const item = task as Record<string, unknown>;
      const taskArgs = batchCapture === undefined ? item : { ...item, content_capture: batchCapture };
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted || shouldStop()) return null;
        // `signal` also reaches admission (a cancelled or expired job leaves the GPU queue and
        // releases its reservations) and, via the upstream fetch signal, an attempt already at
        // the backend (INFER-779: job_cancel aborts in-flight generation, freeing the GPU).
        // The final pre-dispatch gate also re-reads the job's stop state (deadline included), so
        // quota or admission work that crosses the run-time limit cannot still dispatch.
        let stoppedAtGate = false;
        const finalGate = (): boolean => {
          if (signal.aborted || shouldStop()) { stoppedAtGate = true; return false; }
          return jobStillAuthorized();
        };
        const beforeDispatch = (): boolean => {
          if (signal.aborted || shouldStop()) { stoppedAtGate = true; return false; }
          return true;
        };
        const out = await deps.callTool("ask", taskArgs, { ...jobCtxBase, client, principal: current, clientClosed: signal, signal, jobStillAuthorized: finalGate, jobBeforeDispatch: beforeDispatch });
        const entry = deps.askBatchEntry(index, out);
        const code = entry.error?.m5_code ?? null;
        // Stopped (cancel, run-time limit, shutdown) before this attempt reached the backend, or
        // aborted in flight by the job signal (INFER-779): not run, so the store records the
        // job's stop reason for it instead of a spurious client_closed entry.
        if (!entry.ok && code === "client_closed" && signal.aborted) return null;
        // Refused at the final gate because the job stopped (e.g. its deadline passed): not run.
        if (stoppedAtGate && !entry.ok) return null;
        // The final pre-dispatch lookup failed for THIS attempt (refused before dispatch, unbilled):
        // let the store stop the job. A sibling's answer that did reach the backend is kept.
        if (lookupFailed && !entry.ok && code === "invalid_api_key") return null;
        // INFER-640: upstream 503/429 already crossed dispatch; do not auto-retry inside ask jobs.
        if (out.meta?.["busy_reason"] === "upstream_busy") return entry;
        // INFER-700: a hold can last for hours; report it instead of holding the only job runner.
        if (out.meta?.["busy_reason"] === "model_hold") return entry;
        if (entry.ok || code === null || !ASK_JOB_RETRY_CODES.has(code) || attempt >= ASK_JOB_MAX_RETRIES || signal.aborted || shouldStop()) {
          return entry;
        }
        const hinted = entry.error?.retry_after_seconds;
        // A refusal that cannot clear within the retry window (e.g. a daily quota until midnight)
        // is reported with its own hint instead of holding the only job runner with futile retries.
        if (typeof hinted === "number" && hinted * 1000 > ASK_JOB_RETRY_MAX_MS) return entry;
        // A quota that waiting cannot satisfy (rpm 0, or a request larger than the whole window's
        // allowance) is reported at once.
        const quota = deps.isPlainObject(out.meta?.["quota"]) ? out.meta["quota"] : null;
        if (quota !== null && typeof quota["limit"] === "number" && typeof quota["requested"] === "number" &&
            ((quota["reason"] === "rpm" && quota["limit"] <= 0) || (quota["limit"] > 0 && quota["requested"] > quota["limit"]))) {
          return entry;
        }
        const delay = typeof hinted === "number" && Number.isFinite(hinted) ? hinted * 1000 : ASK_JOB_RETRY_DEFAULT_MS * (attempt + 1);
        await store.wait(Math.min(ASK_JOB_RETRY_MAX_MS, Math.max(ASK_JOB_RETRY_MIN_MS, delay)), signal);
        if (signal.aborted || shouldStop()) return null;
        if (!jobStillAuthorized()) return entry;
      }
    },
  }, idempotencyKey === undefined ? null
    // Scoped by the capture mode too, so a replay can never confirm a suppression the original lacked.
    : `${batchCapture === CONTENT_CAPTURE_NONE || ctx.contentCapture === "suppressed" ? "suppressed" : "default"}:${idempotencyKey as string}`,
  createHash("sha256").update(JSON.stringify({
    scope: current.scope,
    tier: current.tier,
    modelAllowList: [...current.modelAllowList].sort(),
    limits: current.limits,
    maxParallel: current.maxParallel,
    creditLimit: current.creditLimit,
  })).digest("hex"), client);
  if (!submitted_.ok) {
    // INFER-638: a job-store capacity refusal is a retryable busy answer; count it once here.
    const busyReason = ASK_JOB_BUSY_REASONS.get(submitted_.reason);
    if (busyReason !== undefined) ctx.controller.recordRejection(busyReason);
    return { text: askJobRefusalText(submitted_.reason, store.jobLimits), isError: true,
      meta: submitted_.reason === "credential_invalid" ? { m5_code: "invalid_api_key", retryable: false }
        : submitted_.reason === "idempotency_conflict" ? { m5_code: "idempotency_conflict", retryable: false }
        : { m5_code: submitted_.reason === "too_many_tasks" ? "invalid_request" : "job_limit", retryable: submitted_.reason !== "too_many_tasks" },
      trace: deps.badRequestTrace() };
  }
  const summary = submitted_.summary;
  return {
    text: submitted_.replayed
      ? `Already accepted as job ${summary.job_id} (same idempotency_key); nothing new was queued.`
      : `Accepted job ${summary.job_id} with ${summary.task_count} tasks. Poll job_status, then read job_result.`,
    isError: false,
    structuredContent: { ...summary, replayed: submitted_.replayed },
    ...(batchCapture === CONTENT_CAPTURE_NONE || ctx.contentCapture === "suppressed" ? { meta: { content_capture: CONTENT_CAPTURE_SUPPRESSED } } : {}),
  };
}
