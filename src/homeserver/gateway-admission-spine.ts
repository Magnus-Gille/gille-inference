import type { ServerResponse } from "node:http";
import type { JsonSink } from "./gateway-http-utils.js";
import { HANDLER_OWNED_OUTCOMES } from "./gateway-chat-helpers.js";
import { settleEnergy, startEnergy, type LogCtx } from "./gateway-telemetry.js";
import { embeddingGranted, systemOneGranted } from "./gateway-utility-handlers.js";
import { lookupActiveKeyByAlias, creditsWouldFit, reconcileCredits, recordUsage as recordCreditUsage, type Tier } from "./keystore.js";
import { computeOwnerTpmTokens, recordUsage, type QuotaDecision, type QuotaReservation } from "./quota.js";
import type { PrincipalContext } from "./gateway-principal.js";
import { describeQuotaFailure } from "./quota-error.js";
import { reserveCreditsAndQuota } from "./credit-quota-reservation.js";
import { AdmissionCancelled, AdmissionController, AdmissionRejected, type Lane } from "./admission.js";
import { makeError, sendError, toBusyReason } from "./errors.js";
import { recordAdmissionRejection, recordRateLimited, recordTtft, inflightInc, inflightDec } from "./metrics.js";
import type { DelegateJobUsage } from "./delegate-jobs.js";
import { sseKeepaliveFor } from "./sse-keepalive.js";
import { beginTraceSpan, withTraceSpan } from "./tracing.js";

// ─── Per-key in-flight tracking ──────────────────────────────────────────────────────

export const keyInflight = new Map<string, number>();
// One CPU embedding call per gateway instance matches the sidecar's single server slot and
// prevents queued sidecar calls from occupying every shared GPU admission slot.
export const embeddingInFlight = new WeakSet<AdmissionController>();

export function incInflight(alias: string): void {
  keyInflight.set(alias, (keyInflight.get(alias) ?? 0) + 1);
}
export function decInflight(alias: string): void {
  const n = (keyInflight.get(alias) ?? 1) - 1;
  if (n <= 0) keyInflight.delete(alias);
  else keyInflight.set(alias, n);
}
/**
 * INFER-573: the per-key in-flight tracker handed to MCP. Module-scoped on purpose: a closure
 * created inside `handleRequest` would keep that request (and its Authorization header) reachable
 * from any async job that stores the tracker.
 */
export const MCP_KEY_INFLIGHT = {
  inc: incInflight,
  dec: decInflight,
  current: (alias: string): number => keyInflight.get(alias) ?? 0,
};

/**
 * Shared settlement tail for synchronous requests holding an admission slot. `quotaUsage` keeps each
 * route's unit (tokens, audio seconds, or images) separate from `actualCredits`. A failed call
 * passes zero so the exact quota/credit reservations are released. Async image workers settle in
 * their own lifecycle and do not use this helper.
 */
export function settlePostAdmissionUsage(input: {
  release: () => void;
  principal: Pick<PrincipalContext, "alias" | "tier" | "keyHash">;
  node?: "m5" | "orin";
  quotaUsage: number;
  /** Optional 60s TPM window charge when owner prefix-cache discount applies (INFER-784). */
  tpmQuotaUsage?: number;
  quotaReservation: QuotaReservation;
  creditReserved: boolean;
  reservedCredits: number;
  actualCredits: number;
  /** Set when the caller settles the reservations itself, together with its own durable state. */
  settleUsage?: ((usage: DelegateJobUsage) => void) | undefined;
}): void {
  input.release();
  decInflight(input.principal.alias);
  inflightDec(input.principal.tier, input.node);
  if (input.settleUsage !== undefined) {
    input.settleUsage({
      quotaTokens: input.quotaUsage,
      creditTokens: input.actualCredits,
      ...(input.tpmQuotaUsage !== undefined ? { tpmTokens: input.tpmQuotaUsage } : {}),
    });
    return;
  }
  recordUsage(
    input.principal.alias,
    input.quotaUsage,
    Date.now(),
    input.quotaReservation,
    input.tpmQuotaUsage !== undefined ? { tpmTokens: input.tpmQuotaUsage } : undefined,
  );
  if (input.principal.keyHash !== null) {
    if (input.creditReserved) {
      reconcileCredits(input.principal.keyHash, input.reservedCredits, input.actualCredits);
    } else {
      recordCreditUsage(input.principal.keyHash, input.actualCredits);
    }
  }
}

// ─── Spine wrapper ─────────────────────────────────────────────────────────────────

/**
 * Logging-aware spine wrapper: same semantics as admitAndMeter but also updates the
 * per-request LogCtx with admission outcome, quota/busy error class, token counts,
 * and status. The LogCtx is emitted by handleRequest's finally block.
 *
 * handleChatProxy and handleDelegate return the actual token count used; for admission
 * and quota rejections the token count remains null (no inference ran).
 */
export async function admitAndMeterLogged(
  res: ServerResponse,
  controller: AdmissionController,
  principal: PrincipalContext,
  requestedModel: string | null,
  estTokens: number,
  lctx: LogCtx,
  handler: () => Promise<MeteredResult>,
  surface: "chat" | "systemone" | "embedding" = "chat",
  /** Occupancy-view route label when it differs from `surface` (INFER-638), e.g. `delegate`. */
  admissionRoute?: string,
  /** Owner-only bounded client label for the occupancy view (INFER-663). */
  client: string | null = null,
): Promise<void> {
  // Lifetime credit cap (non-resetting). Refuse BEFORE any inference if the key has spent
  // its budget. Distinct from the daily-resetting quota below: this never frees up on its own.
  //
  // Done as an ATOMIC conditional reservation, not a snapshot read: the principal's
  // creditsUsed was read at auth time and could be stale, and two concurrent requests could
  // both pass a snapshot gate then both accrue real usage, overspending the cap (MEDIUM-1/2).
  // reserveCredits() debits `reserve` in a single conditional UPDATE that only succeeds while
  // the key is still under its limit; SQLite serializes the writes, so the cap holds under
  // concurrency. We reconcile reserve→real after the call. keyHash null = no credit row
  // (legacy static keys) → skip; those are uncapped by design.
  //
  // INFER-531: this early step is a read-only probe that keeps 402 ahead of the allow-list checks.
  // The authoritative debit is made together with the quota reservation in ONE SQLite transaction
  // (reserveCreditsAndQuota, below), so a quota refusal or a store fault never leaves a credit
  // debit that a second, possibly failing, refund write would have to undo.
  const creditReserve = estTokens;
  let creditReserved = false;
  const creditsExhausted = (): void => sendCreditsExhausted(res, lctx);
  if (principal.keyHash !== null && principal.creditLimit > 0 && !creditsWouldFit(principal.keyHash, creditReserve)) {
    creditsExhausted();
    return;
  }

  // Unwind the credit reservation on any pre-inference rejection below (allow-list / quota /
  // busy): reconcile reserve→0 so a request that never ran is not charged. Idempotent.
  const releaseReserve = (): void => {
    if (creditReserved) {
      reconcileCredits(principal.keyHash!, creditReserve, 0);
      creditReserved = false;
    }
  };
  const admissionTrace = beginTraceSpan("admission", {});
  let admissionTraceOutcome: string | null = null;
  const finishAdmissionTrace = (outcome: string): void => {
    if (admissionTraceOutcome !== null) return;
    admissionTraceOutcome = outcome;
    admissionTrace.finish({
      endedAtMs: Date.now(),
      outcome,
      errorClass: lctx.errorClass ?? (outcome === "error" ? "internal_error" : undefined),
    });
  };
  // Observe close before acquire: a completed request body is not a live response socket.
  const admissionGone = new AbortController();
  const onAdmissionClose = (): void => {
    if (!res.writableEnded) admissionGone.abort();
  };
  res.once("close", onAdmissionClose);
  if (res.destroyed && !res.writableEnded) admissionGone.abort();
  const admissionResult = await admissionTrace.run(async () => {
    let reservation: QuotaReservation | null = null;
    let release: (() => void) | null = null;
    let admissionThrew = false;
    try {
      if (admissionGone.signal.aborted) throw new AdmissionCancelled();
      // Model allow-list check.
      if (surface === "systemone" && (requestedModel === null || !systemOneGranted(principal, requestedModel))) {
        releaseReserve();
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "model_not_allowed";
        lctx.admission = "n/a";
        sendError(res, makeError("model_not_allowed", { param: "model" }));
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (surface === "embedding" && (requestedModel === null || !embeddingGranted(principal, requestedModel))) {
        releaseReserve();
        lctx.status = 403;
        lctx.outcome = "forbidden";
        lctx.errorClass = "model_not_allowed";
        lctx.admission = "n/a";
        sendError(res, makeError("model_not_allowed", { param: "model" }));
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (surface === "chat" && principal.modelAllowList.length > 0) {
        if (requestedModel === null) {
          releaseReserve();
          lctx.status = 403;
          lctx.outcome = "forbidden";
          lctx.errorClass = "model_not_allowed";
          lctx.admission = "n/a";
          sendError(
            res,
            makeError("model_not_allowed", {
              param: "model",
              message: `Your API key must specify a 'model'. Allowed models: ${principal.modelAllowList.join(", ")}.`,
            }),
          );
          finishAdmissionTrace(lctx.outcome);
          return { admitted: false as const };
        }
        if (!principal.modelAllowList.includes(requestedModel)) {
          releaseReserve();
          lctx.status = 403;
          lctx.outcome = "forbidden";
          lctx.errorClass = "model_not_allowed";
          lctx.admission = "n/a";
          sendError(
            res,
            makeError("model_not_allowed", {
              param: "model",
              message: `Your API key is not permitted to use model '${requestedModel}'.`,
            }),
          );
          finishAdmissionTrace(lctx.outcome);
          return { admitted: false as const };
        }
      }

      // Credits + quota in one transaction (INFER-531). On success this returns the quota
      // reservation handle (M1): the daily budget is debited atomically here, and the handle lets
      // recordUsage() reconcile the exact event + daily delta. A refusal leaves nothing debited.
      const reserved = reserveCreditsAndQuota({
        keyHash: principal.keyHash,
        creditLimit: principal.creditLimit,
        alias: principal.alias,
        limits: principal.limits,
        estTokens: creditReserve,
      });
      if (!reserved.ok && reserved.reason === "credits") {
        // A concurrent request spent the remaining credits after the early probe.
        creditsExhausted();
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (!reserved.ok) {
        sendQuotaRefusal(res, lctx, reserved.decision, estTokens, principal);
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }

      creditReserved = reserved.creditReserved;
      reservation = reserved.decision.reservation;

      // Admission.
      const admitStart = Date.now();
      release = await withTraceSpan("queue", {}, async () =>
        controller.acquire({
          lane: principal.tier as Lane,
          requestedModel,
          keyMaxParallel: principal.maxParallel,
          keyInflight: keyInflight.get(principal.alias) ?? 0,
          keyId: principal.alias,
          route: admissionRoute ?? surface,
          client,
          ...(principal.keyHash !== null
            ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
            : {}),
        }, admissionGone.signal),
      );
      // A grant and disconnect can meet before this continuation runs. Release that grant
      // through the same rollback path instead of starting any M5 or Orin handler.
      if (admissionGone.signal.aborted || (res.destroyed && !res.writableEnded)) {
        throw new AdmissionCancelled();
      }
      // queueWaitMs > 0 only when the owner had to wait (the acquire resolved via drainQueue).
      // For a direct admit it rounds to ~0ms, which we record as null (not meaningful).
      const waited = Date.now() - admitStart;
      lctx.queueWaitMs = waited > 5 ? waited : null;
      lctx.admission = "admitted";
      finishAdmissionTrace("ok");
      return { admitted: true as const, release, reservation };
    } catch (err) {
      if (err instanceof AdmissionCancelled) {
        release?.();
        releaseReserve();
        if (reservation !== null) recordUsage(principal.alias, 0, Date.now(), reservation);
        lctx.status = 499;
        lctx.outcome = "client_closed";
        lctx.errorClass = "client_closed";
        lctx.admission = "n/a";
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      if (err instanceof AdmissionRejected) {
        releaseReserve();
        // M1: the quota check already DEBITED the daily estimate; a request rejected at admission
        // never ran, so roll that reservation back (reconcile to 0) — otherwise a busy box would
        // silently burn each rejected request's estimate against the caller's daily budget.
        if (reservation !== null) recordUsage(principal.alias, 0, Date.now(), reservation);
        sendAdmissionBusy(res, lctx, principal.tier, err);
        finishAdmissionTrace(lctx.outcome);
        return { admitted: false as const };
      }
      release?.();
      releaseReserve();
      if (reservation !== null) recordUsage(principal.alias, 0, Date.now(), reservation);
      admissionThrew = true;
      throw err;
    } finally {
      finishAdmissionTrace(admissionThrew ? "error" : (lctx.outcome === "ok" ? "ok" : lctx.outcome));
    }
  }).finally(() => res.off("close", onAdmissionClose));
  if (!admissionResult.admitted) return;
  await runAdmitted({
    res, principal, lctx, surface, handler,
    release: admissionResult.release,
    reservation: admissionResult.reservation,
    creditReserved,
    creditReserve,
  });
}

export function sendCreditsExhausted(res: ServerResponse, lctx: LogCtx): void {
  lctx.status = 402;
  lctx.outcome = "credits_exhausted";
  lctx.errorClass = "credits_exhausted";
  lctx.admission = "n/a";
  sendError(res, makeError("credits_exhausted"));
}

export function sendQuotaRefusal(
  res: ServerResponse,
  lctx: LogCtx,
  q: Extract<QuotaDecision, { ok: false }>,
  estTokens: number,
  principal: PrincipalContext,
): void {
  const failure = describeQuotaFailure(q, estTokens, principal);
  lctx.status = 429;
  lctx.outcome = "rate_limited";
  lctx.errorClass = "rate_limit_exceeded";
  lctx.retryAfterS = q.retryAfterSeconds;
  lctx.admission = "n/a";
  recordRateLimited("quota");
  sendError(
    res,
    makeError("rate_limit_exceeded", {
      retryAfterSeconds: q.retryAfterSeconds,
      message: failure.message,
      quota: failure.quota,
      rateLimit: failure.rateLimit,
    }),
  );
}

export function sendAdmissionBusy(res: ServerResponse, lctx: LogCtx, tier: Tier, err: AdmissionRejected): void {
  lctx.status = 503;
  lctx.outcome = "busy";
  lctx.errorClass = "server_busy";
  lctx.retryAfterS = err.retryAfterSeconds;
  lctx.admission = "busy";
  recordAdmissionRejection(tier);
  sendError(res, makeError("server_busy", { message: err.clientMessage, retryAfterSeconds: err.retryAfterSeconds, busyReason: toBusyReason(err.reason) }));
}

/**
 * The second half of the spine: run `handler` on a slot that is already held, then release the slot
 * and settle credits and quota from its real usage. Shared by the synchronous routes and the async
 * `/delegate/jobs` runner (INFER-63).
 */
export async function runAdmitted(input: {
  res: JsonSink;
  principal: Pick<PrincipalContext, "alias" | "tier" | "keyHash">;
  lctx: LogCtx;
  surface: "chat" | "systemone" | "embedding";
  handler: () => Promise<MeteredResult>;
  release: () => void;
  reservation: QuotaReservation;
  creditReserved: boolean;
  creditReserve: number;
  settleUsage?: (usage: DelegateJobUsage) => void;
}): Promise<void> {
  const { res, principal, lctx, surface, handler, release, reservation, creditReserved, creditReserve } = input;
  startEnergy(lctx);
  incInflight(principal.alias);
  // Content-blind concurrency gauge: increment on admission acquire, decrement on release (below).
  inflightInc(principal.tier, lctx.node === "orin" ? "orin" : "m5");
  // C2 (HIGH): start at 0, NOT estTokens. The real usage is assigned only after handler()
  // RESOLVES successfully; if the upstream throws (timeout / connection reset / stream error)
  // actualTokens stays 0, so the finally block reconciles the credit reservation and the quota
  // estimate to ZERO — a failed request is never billed at the full estimate.
  let actualTokens = 0;
  let actualCreditTokens = 0;
  let cachedPromptTokens: number | null = null;
  let creditsCharged = 0;
  // A background measurement must not observe the foreground request as active. Defer it
  // until this wrapper has released the admission lease and completed accounting.
  let afterRelease: (() => void) | undefined;
  try {
    const result = await handler();
    actualTokens = result.totalTokens;
    actualCreditTokens = result.billableTokens ?? result.totalTokens;
    cachedPromptTokens = result.cachedPromptTokens ?? null;
    afterRelease = result.afterRelease;
    // R6: the handler may already have classified a DISTINCT failure outcome (an upstream
    // connection/timeout failure, or a mid-stream abort that cannot change the already-sent 200
    // status). Preserve that — do NOT clobber it with the generic ok/error derivation below.
    // HANDLER_OWNED_OUTCOMES is the small allow-list of outcomes the handler sets itself.
    const handlerOwned = HANDLER_OWNED_OUTCOMES.has(lctx.outcome) ||
      ((surface === "systemone" || surface === "chat") && lctx.outcome === "bad_request");
    // handler() (handleChatProxy or handleDelegate) writes its own status before returning.
    // Best-effort: read res.statusCode if it was set.
    if (!handlerOwned) {
      // A late error went out inside a 200 stream (INFER-793): log the real status.
      const sent = sseKeepaliveFor(res)?.lateErrorStatus ?? res.statusCode;
      lctx.status = sent > 0 ? sent : 200;
      lctx.outcome = lctx.status < 400 ? "ok" : "error";
    }
    // M3: carry the real prompt/completion breakdown so the token + credit Prometheus counters
    // increment for real traffic (the record site reads these from lctx).
    lctx.promptTokens = result.promptTokens;
    lctx.completionTokens = result.completionTokens;
    lctx.totalTokens = actualTokens;
    lctx.ttftMs = result.ttftMs;
    lctx.prefillMs = result.prefillMs ?? null;
    lctx.decodeMs = result.decodeMs ?? null;
    lctx.prefillTokens = result.prefillTokens ?? null;
    lctx.decodeTokens = result.decodeTokens ?? null;
    // C3: use the handler's canonicalized served model when present; otherwise KEEP the route's
    // already-canonicalized lctx.model (set before the spine ran). Never the raw request string,
    // and never an extra async call here — settling credits/quota in the finally must not be
    // delayed behind a listModels() round-trip.
    if (result.canonicalModel !== null) lctx.model = result.canonicalModel;
    // Content-blind TTFT histogram (streaming only — non-streaming leaves ttftMs null). Label is
    // the canonical served model only.
    if (result.ttftMs !== null) recordTtft(lctx.model, result.ttftMs);
  } finally {
    settleEnergy(lctx);
    const tpmQuotaUsage = computeOwnerTpmTokens({
      tier: principal.tier,
      totalTokens: actualTokens,
      promptTokens: lctx.promptTokens,
      completionTokens: lctx.completionTokens,
      cachedPromptTokens,
    });
    settlePostAdmissionUsage({
      release,
      principal,
      node: lctx.node === "orin" ? "orin" : "m5",
      quotaUsage: actualTokens,
      tpmQuotaUsage,
      quotaReservation: reservation,
      creditReserved,
      reservedCredits: creditReserve,
      actualCredits: actualCreditTokens,
      settleUsage: input.settleUsage,
    });
    if (principal.keyHash !== null) creditsCharged = actualCreditTokens;
    // M3: feed the credits charged for this request into the metrics record site.
    lctx.creditsCharged = creditsCharged;
    afterRelease?.();
  }
}

/**
 * Structured outcome of a metered handler (chat proxy / delegate). Carries the token breakdown
 * (M3 — so the Prometheus token + credit counters actually increment for real traffic) and the
 * credits charged for this request (the reconciled real usage, or 0 for an errored call).
 *
 * canonicalModel is a model string SAFE to use as a metrics/log label (C3). A null value means the
 * handler has no safer served-model override, so the spine preserves the route's already-
 * canonicalized label rather than leaking the raw, user-controlled `model` field.
 */
export interface MeteredResult {
  totalTokens: number;
  /** Validated native decision billing; resource quotas always use totalTokens. */
  billableTokens?: number;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Backend-confirmed prefix-cached prompt tokens, used only for owner 60s TPM discounting (INFER-784). */
  cachedPromptTokens?: number | null;
  canonicalModel: string | null;
  /** Time-to-first-token (ms) for a streaming completion; null for non-streaming / no content. */
  ttftMs: number | null;
  /** Prefill duration (ms) from upstream timings.prompt_ms; null when unavailable. */
  prefillMs?: number | null;
  /** Decode duration (ms) from upstream timings.predicted_ms; null when unavailable. */
  decodeMs?: number | null;
  /** Newly evaluated prompt tokens from upstream timings.prompt_n; null when unavailable. */
  prefillTokens?: number | null;
  /** Predicted tokens from upstream timings.predicted_n; null when unavailable. */
  decodeTokens?: number | null;
  /** Best-effort work that must start only once this request's lease is released. */
  afterRelease?: () => void;
  /** Trace-only semantic classification; HTTP/access/request-log outcomes remain in lctx. */
  traceOutcome?: string;
  traceErrorClass?: string;
}
