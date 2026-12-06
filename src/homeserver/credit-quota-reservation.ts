/**
 * Atomic pre-admission reservation of lifetime credits and RPM/TPM/daily quota (INFER-531).
 *
 * Credits and the daily quota live in the same SQLite database. They used to be reserved by two
 * separate writes: debit credits, then checkQuota(), then refund the credits if quota refused or
 * threw. If another writer held the lock through both the quota write and the refund, the refund
 * failed too and the key stayed debited for work that never ran.
 *
 * Refusals that need no write are decided first with read-only checks (credits that would not
 * fit, then the in-memory RPM/TPM windows), so they never wait on SQLite's writer lock, and keys
 * without a credit cap skip the transaction. Otherwise the credit debit and checkQuota() run
 * inside one IMMEDIATE transaction. A daily-budget refusal rolls the credit debit back with the
 * transaction, and a store fault anywhere (credit debit, daily reservation, commit)
 * leaves neither debit behind, because nothing was ever committed. No compensating write is
 * needed on any failure path.
 */
import { getDb } from "../db.js";
import { creditsWouldFit, reserveCredits } from "./keystore.js";
import {
  checkQuota,
  discardQuotaEvent,
  prepareQuotaStore,
  quotaWindowRefusal,
  type QuotaDecision,
  type QuotaLimits,
} from "./quota.js";

type QuotaAdmitted = Extract<QuotaDecision, { ok: true }>;
type QuotaRefused = Extract<QuotaDecision, { ok: false }>;

export type CreditQuotaOutcome =
  | { ok: true; creditReserved: boolean; decision: QuotaAdmitted }
  | { ok: false; reason: "credits" }
  | { ok: false; reason: "quota"; decision: QuotaRefused };

export interface CreditQuotaRequest {
  /** null for keys without a credit row (legacy static tokens): no credit debit. */
  keyHash: string | null;
  /** 0 = uncapped: no credit debit, as on the existing paths. */
  creditLimit: number;
  alias: string;
  limits: QuotaLimits;
  estTokens: number;
  now?: number;
}

class Refused extends Error {
  constructor(readonly outcome: Exclude<CreditQuotaOutcome, { ok: true }>) {
    super("credit/quota reservation refused");
  }
}

export function reserveCreditsAndQuota(request: CreditQuotaRequest): CreditQuotaOutcome {
  const chargeCredits = request.keyHash !== null && request.creditLimit > 0;
  // No credit debit to keep atomic: checkQuota() alone, exactly as before INFER-531. It refuses
  // RPM/TPM from the in-memory windows before it writes anything.
  if (!chargeCredits) {
    const decision = checkQuota(request.alias, request.limits, request.estTokens, request.now ?? Date.now());
    return decision.ok ? { ok: true, creditReserved: false, decision } : { ok: false, reason: "quota", decision };
  }
  // Keep 402 ahead of 429, as before: a read-only credit probe (the debit itself is below).
  if (!creditsWouldFit(request.keyHash!, request.estTokens)) return { ok: false, reason: "credits" };
  // RPM/TPM refusals are decided from the in-memory windows: refuse them before taking SQLite's
  // writer lock, so an over-window request never waits on another writer (Codex review of #555).
  const windowRefusal = quotaWindowRefusal(request.alias, request.limits, request.estTokens, request.now ?? Date.now());
  if (windowRefusal !== null) return { ok: false, reason: "quota", decision: windowRefusal };
  const db = getDb();
  prepareQuotaStore();
  let admitted: QuotaAdmitted | null = null;
  const reserve = db.transaction((): CreditQuotaOutcome => {
    if (!reserveCredits(request.keyHash!, request.estTokens).ok) {
      throw new Refused({ ok: false, reason: "credits" });
    }
    // Sample the clock only once the writer lock is held, so a lock wait across UTC midnight
    // debits the right day and the RPM/TPM event is not backdated (Codex round 3 of #555).
    const decision = checkQuota(request.alias, request.limits, request.estTokens, request.now ?? Date.now());
    if (!decision.ok) throw new Refused({ ok: false, reason: "quota", decision });
    admitted = decision;
    return { ok: true, creditReserved: true, decision };
  });
  try {
    return reserve.immediate();
  } catch (error) {
    if (error instanceof Refused) return error.outcome;
    // The transaction rolled back the credit debit and the daily reservation. checkQuota() also
    // added an in-memory RPM/TPM event before a failed COMMIT; drop it so it is not counted.
    if (admitted !== null) discardQuotaEvent((admitted as QuotaAdmitted).reservation);
    throw error;
  }
}
