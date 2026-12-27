/**
 * INFER-627: exact prompt-token counting over REST. Two native llama-server utilities, reached only
 * through gateway auth, the key's model allow-list (grant-only included), quota, GPU admission and
 * host-memory admission, exactly like the MCP `tokenize` tool:
 *
 *   POST /v1/models/{model}/apply-template  body: a chat-completions body  -> { prompt }
 *   POST /v1/models/{model}/tokenize        body: { content, add_special?, parse_special?, with_pieces? } -> { tokens }
 *
 * Both reach the same llama-swap upstream (`/upstream/{model}/…`) that serves the model's chat
 * completions, so the template and tokenizer are the attested server's own. The gateway forwards
 * chat bodies to that server with their template fields untouched (messages, tools, tool_choice,
 * chat_template_kwargs, reasoning…), except that tool_choice "none" drops tools and tool_choice
 * (INFER-608, applied here too), so apply-template on the same body yields the prompt the
 * completion will see. No generation, no estimate, no content logging; each call counts as one
 * request against the key's rate limit and charges no tokens or credits.
 */
import { backendInit } from "./backend-fetch.js";
import { lookupActiveKeyByAlias, type KeyScope } from "./keystore.js";
import type { HomeserverConfig } from "./config.js";
import type { QuotaLimits } from "./quota.js";
import { AdmissionController, AdmissionRejected } from "./admission.js";
import { admitHostMemoryWithLease, dispatchHoldingLease, type HostMemoryAdmissionDeps, type StartLease } from "./host-memory-admission.js";
import { getRunningSnapshot } from "./model-admin.js";
import { assertModelKey } from "./model-admin-contract.js";
import { isSystemOneDecisionModel } from "./systemone-request.js";
import { grantOnlyDenied } from "./grant-only-models.js";
import { isEmbeddingModel } from "./embedding-request.js";
import { checkQuota, recordUsage, type QuotaDecision } from "./quota.js";
import { busyMessage, classifyUpstreamError, toBusyReason, type BusyReason, type ErrorCode } from "./errors.js";
import { stripToolsForToolChoiceNone } from "./tool-choice-none.js";

export type PromptUtility = "apply-template" | "tokenize";
export const PROMPT_UTILITY_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const ROUTE = /^\/v1\/models\/([^/]+)\/(apply-template|tokenize)$/;

/** The model id and utility of a prompt-utility path, or null for any other path. */
/** The raw (still percent-encoded) model segment and utility of a prompt-utility path, or null. */
export function matchPromptUtilityRoute(path: string): { rawModel: string; kind: PromptUtility } | null {
  const m = ROUTE.exec(path);
  return m === null ? null : { rawModel: m[1]!, kind: m[2] as PromptUtility };
}

/** Chat fields the gateway never forwards upstream (or that only steer the gateway itself). */
const GATEWAY_ONLY_CHAT_FIELDS = ["model", "node", "maxTokens", "id_slot", "n_cache_reuse", "stream", "stream_options"];
const TOKENIZE_FLAGS = ["add_special", "parse_special", "with_pieces"] as const;

export type PayloadResult = { ok: true; payload: Record<string, unknown> } | { ok: false; message: string };

/** The upstream body for one utility call, from the caller's parsed JSON body (pure). */
export function promptUtilityPayload(kind: PromptUtility, body: unknown, urlModel: string): PayloadResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: "The request body must be a JSON object." };
  }
  const obj = body as Record<string, unknown>;
  if (kind === "apply-template") {
    if (!Array.isArray(obj["messages"]) || obj["messages"].length === 0) {
      return { ok: false, message: "apply-template needs a non-empty messages array (a chat-completions body)." };
    }
    // Image or audio parts cost tokens the text template cannot show: no count beats an undercount.
    const nonText = (obj["messages"] as unknown[]).some((m) => {
      const content = typeof m === "object" && m !== null ? (m as Record<string, unknown>)["content"] : undefined;
      return Array.isArray(content) && content.some((part) =>
        typeof part !== "object" || part === null || (part as Record<string, unknown>)["type"] !== "text");
    });
    if (nonText) return { ok: false, message: "apply-template counts text only; messages with image, audio or other non-text parts are not supported." };
    // A count for another model or runtime than the completion would use is worse than none.
    if (obj["model"] !== undefined && obj["model"] !== urlModel) {
      return { ok: false, message: "The body's model differs from the model in the path." };
    }
    if (obj["node"] !== undefined && obj["node"] !== "m5") {
      return { ok: false, message: "Prompt utilities run only on the M5's llama.cpp servers; remove node or set it to m5." };
    }
    const payload: Record<string, unknown> = { ...obj };
    for (const field of GATEWAY_ONLY_CHAT_FIELDS) delete payload[field];
    // INFER-608: count the prompt /v1/chat/completions would send, which drops tools for "none".
    stripToolsForToolChoiceNone(payload);
    return { ok: true, payload };
  }
  const unknownKey = Object.keys(obj).find((k) => k !== "content" && !(TOKENIZE_FLAGS as readonly string[]).includes(k));
  if (unknownKey !== undefined) return { ok: false, message: `tokenize accepts only content, ${TOKENIZE_FLAGS.join(", ")}; got '${unknownKey}'.` };
  if (typeof obj["content"] !== "string") return { ok: false, message: "tokenize needs content as a string." };
  const payload: Record<string, unknown> = { content: obj["content"] };
  for (const flag of TOKENIZE_FLAGS) {
    if (obj[flag] === undefined) continue;
    if (typeof obj[flag] !== "boolean") return { ok: false, message: `${flag} must be true or false.` };
    payload[flag] = obj[flag];
  }
  return { ok: true, payload };
}

function isTokenEntry(t: unknown): boolean {
  if (Number.isSafeInteger(t)) return (t as number) >= 0;
  if (typeof t !== "object" || t === null || Array.isArray(t)) return false;
  const e = t as Record<string, unknown>;
  if (!Number.isSafeInteger(e["id"]) || (e["id"] as number) < 0) return false;
  const piece = e["piece"];
  return typeof piece === "string" ||
    (Array.isArray(piece) && piece.every((b) => Number.isInteger(b) && (b as number) >= 0 && (b as number) <= 255));
}

/** The exact fields returned to the caller, or null when the upstream answer is not the native shape. */
export function promptUtilityResult(kind: PromptUtility, upstream: unknown): Record<string, unknown> | null {
  if (typeof upstream !== "object" || upstream === null || Array.isArray(upstream)) return null;
  const u = upstream as Record<string, unknown>;
  if (kind === "apply-template") return typeof u["prompt"] === "string" ? { prompt: u["prompt"] } : null;
  return Array.isArray(u["tokens"]) && u["tokens"].every(isTokenEntry) ? { tokens: u["tokens"] } : null;
}

export interface PromptUtilityPrincipal {
  alias: string;
  tier: "owner" | "guest";
  scope: KeyScope;
  modelAllowList: string[];
  limits: QuotaLimits;
  maxParallel: number;
  keyHash?: string | null;
}

export interface PromptUtilityContext {
  cfg: HomeserverConfig;
  principal: PromptUtilityPrincipal;
  controller: AdmissionController;
  hostMemoryAdmission?: HostMemoryAdmissionDeps;
  inflight: { inc(alias: string): void; dec(alias: string): void; current(alias: string): number };
  clientClosed?: AbortSignal;
  /** Owner-only bounded client label for `GET /admin/admission` (INFER-663). */
  client?: string | null;
  /** Test seam; production uses the global fetch. */
  fetchImpl?: typeof fetch;
}

export type PromptUtilityOutcome =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; code: ErrorCode | "client_closed"; message: string; retryAfterSeconds?: number; busyReason?: BusyReason;
      /** The failed quota decision, so the gateway answers with the shared 429 detail and headers. */
      quota?: Extract<QuotaDecision, { ok: false }> };

class InvalidUtilityResponse extends Error {}

async function readBounded(response: Response): Promise<unknown> {
  if (!response.body) throw new InvalidUtilityResponse();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PROMPT_UTILITY_MAX_RESPONSE_BYTES) throw new InvalidUtilityResponse();
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw new InvalidUtilityResponse();
    throw error;
  }
}

const fail = (code: ErrorCode | "client_closed", message: string, retryAfterSeconds?: number): PromptUtilityOutcome =>
  ({ ok: false, code, message, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) });

export async function runPromptUtility(kind: PromptUtility, model: string, body: unknown, ctx: PromptUtilityContext): Promise<PromptUtilityOutcome> {
  try { assertModelKey(model); }
  catch { return fail("invalid_request_error", "Invalid model id; use an id from GET /v1/models."); }
  const { principal, cfg } = ctx;
  if ((principal.modelAllowList.length && !principal.modelAllowList.includes(model)) ||
      grantOnlyDenied(model, cfg.grantOnlyModels, principal.modelAllowList)) {
    return fail("model_not_allowed", "This key is not permitted to use the requested model.");
  }
  if (cfg.backend !== "llamaswap" || isSystemOneDecisionModel(model, cfg.systemOneModels) || isEmbeddingModel(model)) {
    return fail("invalid_request_error", "Prompt utilities exist only for llama.cpp chat models served through llama-swap. No count was estimated.");
  }
  const built = promptUtilityPayload(kind, body, model);
  if (!built.ok) return fail("invalid_request_error", built.message);
  const quota = checkQuota(principal.alias, principal.limits, 0);
  if (!quota.ok) return { ...fail("rate_limit_exceeded", "Request rate limit exceeded.", quota.retryAfterSeconds), quota } as PromptUtilityOutcome;
  let release: (() => void) | undefined;
  let startLease: StartLease | null = null;
  let dispatched = false;
  let counted = false;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    release = await ctx.controller.acquire({ lane: principal.tier, requestedModel: model, keyMaxParallel: principal.maxParallel,
      keyInflight: ctx.inflight.current(principal.alias), keyId: principal.alias, route: `prompt_${kind}`,
      client: principal.tier === "owner" ? (ctx.client ?? null) : null,
      ...(principal.keyHash !== undefined && principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}) });
    ctx.inflight.inc(principal.alias); counted = true;
    const admission = await admitHostMemoryWithLease(cfg.hostMemoryAdmission, model, ctx.hostMemoryAdmission ?? { getRunning: getRunningSnapshot });
    startLease = admission.lease;
    const memory = admission.rejection;
    if (memory !== null) {
      ctx.controller.recordRejection("memory_admission");
      return fail(memory.code, memory.message, memory.retryAfterSeconds ?? undefined);
    }
    if (ctx.clientClosed?.aborted === true) return fail("client_closed", "Not run: the client disconnected during admission.");
    // The same llama-swap instance that serves this gateway's chat completions (lmStudioBaseUrl),
    // never a separately configured one: the template and tokenizer must be the completion's own.
    const origin = cfg.lmStudioBaseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
    // The native endpoint may cold-load the model first; use the configured upstream deadline.
    timer = setTimeout(() => abort.abort(), cfg.callTimeoutMs);
    dispatched = true;
    const doFetch = ctx.fetchImpl ?? fetch;
    const response = await dispatchHoldingLease(startLease, () => doFetch(`${origin}/upstream/${encodeURIComponent(model)}/${kind}`, backendInit({
      method: "POST", redirect: "manual",
      signal: ctx.clientClosed ? AbortSignal.any([abort.signal, ctx.clientClosed]) : abort.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(built.payload),
    }, cfg.callTimeoutMs)));
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      return fail("upstream_unavailable", "The model backend is unavailable.");
    }
    if (response.status === 400) {
      await response.body?.cancel().catch(() => undefined);
      return fail("invalid_request_error", `The model server refused this ${kind} request.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return fail("upstream_unavailable", `The model server's ${kind} endpoint is unavailable. No count was estimated.`);
    }
    const result = promptUtilityResult(kind, await readBounded(response));
    if (result === null) throw new InvalidUtilityResponse();
    return { ok: true, body: result };
  } catch (error) {
    if (ctx.clientClosed?.aborted === true) return fail("client_closed", "Stopped: the client disconnected.");
    if (error instanceof AdmissionRejected) {
      const busyReason = toBusyReason(error.reason);
      return { ...fail("server_busy", error.clientMessage ?? busyMessage(busyReason, error.retryAfterSeconds), error.retryAfterSeconds),
        ...(busyReason === undefined ? {} : { busyReason }) } as PromptUtilityOutcome;
    }
    if (error instanceof InvalidUtilityResponse) return fail("upstream_unavailable", "The model server did not return a bounded native result. No count was estimated.");
    const kindOfError = classifyUpstreamError(error);
    if (kindOfError !== null) return fail(kindOfError, kindOfError === "upstream_timeout" ? "The request timed out." : "The model backend is unavailable.");
    throw error;
  } finally {
    if (!dispatched) startLease?.release();
    if (timer !== undefined) clearTimeout(timer);
    abort.abort();
    if (counted) ctx.inflight.dec(principal.alias);
    release?.();
    recordUsage(principal.alias, 0, Date.now(), quota.reservation);
  }
}
