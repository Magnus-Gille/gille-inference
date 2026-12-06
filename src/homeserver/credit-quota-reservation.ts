/**
 * Atomic pre-admission reservation of lifetime credits and RPM/TPM/daily quota (INFER-531).
 *
 * Credits and the daily quota live in the same SQLite database. They used to be reserved by two
 * separate writes: debit credits, then checkQuota(), then refund the credits if quota refused or
 * threw. If another writer held the lock through both the quota write and the refund, the refund
 * failed too and the key stayed debited for work that never ran.
 *
 * Here both happen inside one IMMEDIATE transaction. A quota refusal rolls the credit debit back
 * with the transaction, and a store fault anywhere (credit debit, daily reservation, commit)
 * leaves neither debit behind, because nothing was ever committed. No compensating write is
 * needed on any failure path.
 */
import { getDb } from "../db.js";
import { reserveCredits } from "./keystore.js";
import { checkQuota, discardQuotaEvent, prepareQuotaStore, type QuotaDecision, type QuotaLimits } from "./quota.js";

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
  const db = getDb();
  prepareQuotaStore();
  let admitted: QuotaAdmitted | null = null;
  const reserve = db.transaction((): CreditQuotaOutcome => {
    const chargeCredits = request.keyHash !== null && request.creditLimit > 0;
    if (chargeCredits && !reserveCredits(request.keyHash!, request.estTokens).ok) {
      throw new Refused({ ok: false, reason: "credits" });
    }
    const decision = checkQuota(request.alias, request.limits, request.estTokens, request.now ?? Date.now());
    if (!decision.ok) throw new Refused({ ok: false, reason: "quota", decision });
    admitted = decision;
    return { ok: true, creditReserved: chargeCredits, decision };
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
