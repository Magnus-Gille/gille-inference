import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, initDb } from "../src/db.js";
import {
  checkQuota,
  checkRateWindow,
  computeOwnerTpmTokens,
  recordUsage,
  releaseQuotaReservation,
  resetQuotaWindows,
  resetRateWindows,
  snapshotQuota,
  type QuotaLimits,
} from "../src/homeserver/quota.js";

const testDirs: string[] = [];

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "hs-quota-test-"));
  testDirs.push(dir);
  initDb(join(dir, "test.db"));
});

afterAll(() => {
  closeDb();
  for (const dir of testDirs) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  resetQuotaWindows();
});

let n = 0;
function alias(): string {
  return `q-${n++}`;
}

const T0 = 1_700_000_000_000; // fixed base ms

describe("quota sliding windows", () => {
  it("initializes the daily table for each replacement database", () => {
    closeDb();
    const dirA = mkdtempSync(join(tmpdir(), "hs-quota-db-a-"));
    testDirs.push(dirA);
    const dbA = initDb(join(dirA, "test.db"));
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 1000 };

    expect(checkQuota(a, limits, 17, T0).ok).toBe(true);
    expect(
      dbA.prepare("SELECT tokens FROM key_usage_daily WHERE alias = ? AND day = ?")
        .get(a, "2023-11-14"),
    ).toEqual({ tokens: 17 });
    expect(
      dbA.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("key_usage_daily"),
    ).toEqual({ name: "key_usage_daily" });

    closeDb();
    const dirB = mkdtempSync(join(tmpdir(), "hs-quota-db-b-"));
    testDirs.push(dirB);
    const dbB = initDb(join(dirB, "test.db"));
    resetQuotaWindows();

    expect(checkQuota(a, limits, 23, T0).ok).toBe(true);
    expect(
      dbB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("key_usage_daily"),
    ).toEqual({ name: "key_usage_daily" });
    expect(
      dbB.prepare("SELECT tokens FROM key_usage_daily WHERE alias = ? AND day = ?")
        .get(a, "2023-11-14"),
    ).toEqual({ tokens: 23 });
  });

  it("RPM: blocks the 3rd request in-window, frees after 60s slide", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 2, tpm: 1_000_000, dailyTokenBudget: 0 };
    expect(checkQuota(a, limits, 1, T0).ok).toBe(true);
    expect(checkQuota(a, limits, 1, T0 + 1000).ok).toBe(true);
    const third = checkQuota(a, limits, 1, T0 + 2000);
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.reason).toBe("rpm");
      expect(third.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }
    // Advance past the window of the oldest event → slot frees.
    const later = checkQuota(a, limits, 1, T0 + 61_000);
    expect(later.ok).toBe(true);
  });

  it("TPM: blocks when estimated tokens exceed the per-minute budget", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 1000, dailyTokenBudget: 0 };
    expect(checkQuota(a, limits, 600, T0).ok).toBe(true);
    const over = checkQuota(a, limits, 600, T0 + 500);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toBe("tpm");
  });

  it("daily: recordUsage accumulates to budget; resets on a new UTC day", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 1000 };
    // Pre-admission ok at start of day.
    expect(checkQuota(a, limits, 100, T0).ok).toBe(true);
    recordUsage(a, 1000, T0);
    const blocked = checkQuota(a, limits, 1, T0 + 1000);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.reason).toBe("daily");
      expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    }
    // Next UTC day → counter resets.
    const nextDay = T0 + 24 * 60 * 60 * 1000 + 1000;
    expect(checkQuota(a, limits, 1, nextDay).ok).toBe(true);
  });

  it("dailyTokenBudget 0 means unlimited; never trips daily", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0 };
    recordUsage(a, 10_000_000, T0);
    expect(checkQuota(a, limits, 1, T0 + 1000).ok).toBe(true);
  });

  it("tpm 0 = unlimited tokens; rpm 0 blocks every request", () => {
    const aT = alias();
    expect(
      checkQuota(aT, { rpm: 1000, tpm: 0, dailyTokenBudget: 0 }, 9_999_999, T0).ok
    ).toBe(true);

    const aR = alias();
    const r = checkQuota(aR, { rpm: 0, tpm: 1_000_000, dailyTokenBudget: 0 }, 1, T0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("rpm");
  });

  it("snapshot fields populate on both ok and reject", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 2, tpm: 1000, dailyTokenBudget: 5000 };
    const ok = checkQuota(a, limits, 10, T0);
    expect(ok.snapshot.rpmLimit).toBe(2);
    expect(ok.snapshot.tpmLimit).toBe(1000);
    expect(ok.snapshot.dailyLimit).toBe(5000);
    expect(ok.snapshot.rpmUsed).toBeGreaterThanOrEqual(1);

    checkQuota(a, limits, 10, T0 + 100);
    const rej = checkQuota(a, limits, 10, T0 + 200);
    expect(rej.ok).toBe(false);
    expect(rej.snapshot.rpmUsed).toBeGreaterThanOrEqual(2);
    expect(rej.snapshot.rpmLimit).toBe(2);
  });

  it("snapshotQuota is read-only and includes an admitted reservation", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 2, tpm: 1000, dailyTokenBudget: 5000 };
    const admitted = checkQuota(a, limits, 120, T0);
    expect(admitted.ok).toBe(true);

    const before = snapshotQuota(a, limits, T0 + 100);
    const after = snapshotQuota(a, limits, T0 + 100);
    expect(before).toEqual(after);
    expect(before).toMatchObject({
      rpmUsed: 1,
      tpmUsed: 120,
      dailyUsed: 120,
      rpmLimit: 2,
      tpmLimit: 1000,
      dailyLimit: 5000,
    });
    expect(checkQuota(a, limits, 880, T0 + 200).ok).toBe(true);
  });

  it("snapshotQuota keeps aliases isolated and rolls windows and daily usage over", () => {
    const a = alias();
    const b = alias();
    const limits: QuotaLimits = { rpm: 10, tpm: 1000, dailyTokenBudget: 5000 };
    expect(checkQuota(a, limits, 200, T0).ok).toBe(true);
    expect(snapshotQuota(b, limits, T0)).toMatchObject({ rpmUsed: 0, tpmUsed: 0, dailyUsed: 0 });

    const nextDay = Date.UTC(2023, 11, 15, 0, 0, 1);
    expect(snapshotQuota(a, limits, nextDay)).toMatchObject({
      rpmUsed: 0,
      tpmUsed: 0,
      dailyUsed: 0,
      resetSeconds: 1,
    });
  });

  // ─── M1: reservation-safe daily budget under concurrency ───────────────────────────
  it("M1: daily budget is RESERVED at admission, so two racing requests cannot both pass", () => {
    const a = alias();
    // Budget 1000; each request estimates 600. Without reservation BOTH would pass the snapshot
    // read (used=0). With reservation, the first reserves 600 (now 600 used), the second sees
    // 600+600>1000 and is rejected — only the within-budget one is admitted.
    const limits: QuotaLimits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 1000 };
    const first = checkQuota(a, limits, 600, T0);
    expect(first.ok).toBe(true);
    const second = checkQuota(a, limits, 600, T0 + 1);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("daily");
  });

  it("M1: checkQuota returns a reservation handle on success", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 5000 };
    const d = checkQuota(a, limits, 100, T0);
    expect(d.ok).toBe(true);
    if (d.ok) {
      expect(d.reservation).toBeDefined();
      expect(typeof d.reservation.eventId).toBe("string");
      expect(d.reservation.reservedDaily).toBe(100);
    }
  });

  it("M1: reconciling by reservation handle adjusts the daily counter by (actual - reserved)", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 1000 };
    // Reserve 600; real usage was only 50. After reconcile, daily should reflect 50, so a second
    // 600-token request now fits (50 + 600 <= 1000).
    const first = checkQuota(a, limits, 600, T0);
    expect(first.ok).toBe(true);
    if (first.ok) recordUsage(a, 50, T0 + 10, first.reservation);
    const second = checkQuota(a, limits, 600, T0 + 20);
    expect(second.ok).toBe(true);
  });

  it("M1: a rejected request reserves NOTHING against the daily budget", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 1000 };
    // First reserves 900. Second (estimate 600) would overflow → rejected, must NOT leave its 600
    // reserved. A third 50-token request must still fit (900 + 50 <= 1000).
    const first = checkQuota(a, limits, 900, T0);
    expect(first.ok).toBe(true);
    const second = checkQuota(a, limits, 600, T0 + 1);
    expect(second.ok).toBe(false);
    const third = checkQuota(a, limits, 50, T0 + 2);
    expect(third.ok).toBe(true);
  });

  it("M1: reconciliation targets the event by id, not the latest ring entry", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1000, tpm: 10_000, dailyTokenBudget: 0 };
    // Two concurrent same-alias requests. Reconcile the FIRST after the SECOND was admitted.
    const r1 = checkQuota(a, limits, 1000, T0);
    const r2 = checkQuota(a, limits, 2000, T0 + 1);
    expect(r1.ok && r2.ok).toBe(true);
    // Reconcile request 1 to its real usage (100). This must adjust r1's event, not r2's (the
    // latest ring entry). r2's 2000 estimate stays until r2 is reconciled.
    if (r1.ok) recordUsage(a, 100, T0 + 2, r1.reservation);
    // TPM window now holds 100 (r1) + 2000 (r2) = 2100. A 7900-token request fits (2100+7900=10000).
    const probe = checkQuota(a, limits, 7900, T0 + 3);
    expect(probe.ok).toBe(true);
    // But an 7901-token request would exceed (2100+7901>10000).
    resetQuotaWindows();
    // (re-establish to assert the negative cleanly)
    const b = alias();
    const r1b = checkQuota(b, limits, 1000, T0);
    const r2b = checkQuota(b, limits, 2000, T0 + 1);
    expect(r1b.ok && r2b.ok).toBe(true);
    if (r1b.ok) recordUsage(b, 100, T0 + 2, r1b.reservation);
    const over = checkQuota(b, limits, 7901, T0 + 3);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toBe("tpm");
  });

  it("releaseQuotaReservation refunds daily debit and drops the RPM/TPM ring event (INFER-575)", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 1, tpm: 1000, dailyTokenBudget: 500 };
    const first = checkQuota(a, limits, 400, T0);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    releaseQuotaReservation(first.reservation);
    const snap = snapshotQuota(a, limits, T0 + 1);
    expect(snap.rpmUsed).toBe(0);
    expect(snap.tpmUsed).toBe(0);
    expect(snap.dailyUsed).toBe(0);
    const second = checkQuota(a, limits, 400, T0 + 2);
    expect(second.ok).toBe(true);
  });
});

describe("retry-after is the time until the oldest event leaves the window", () => {
  it("for the per-key rpm window", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 2, tpm: 1_000_000, dailyTokenBudget: 0 };
    checkQuota(a, limits, 1, T0);
    checkQuota(a, limits, 1, T0 + 10_000);
    expect(checkQuota(a, limits, 1, T0 + 20_500)).toMatchObject({ ok: false, reason: "rpm", retryAfterSeconds: 40 });
    expect(snapshotQuota(a, limits, T0 + 59_999).resetSeconds).toBe(1);
  });

  it("for a per-bucket rate window", () => {
    resetRateWindows();
    expect(checkRateWindow("ip", 2, 60_000, T0)).toEqual({ ok: true, retryAfterSeconds: 0 });
    expect(checkRateWindow("ip", 2, 60_000, T0 + 10_000).ok).toBe(true);
    expect(checkRateWindow("ip", 2, 60_000, T0 + 20_500)).toEqual({ ok: false, retryAfterSeconds: 40 });
    // Another bucket is unaffected, and a refused call is not counted.
    expect(checkRateWindow("other", 2, 60_000, T0 + 20_500).ok).toBe(true);
    expect(checkRateWindow("ip", 2, 60_000, T0 + 60_000).ok).toBe(true);
    expect(checkRateWindow("ip", 2, 60_000, T0 + 60_001)).toEqual({ ok: false, retryAfterSeconds: 10 });
  });

  it("a limit of zero disables the bucket throttle", () => {
    for (let i = 0; i < 5; i++) expect(checkRateWindow("off", 0, 60_000, T0)).toEqual({ ok: true, retryAfterSeconds: 0 });
  });
});

describe("INFER-784 owner TPM prefix-cache discount", () => {
  it("computeOwnerTpmTokens discounts confirmed cached prompt tokens for owner only and never discounts completion tokens", () => {
    // Owner with valid prompt/completion split: 1000 total - 700 cached = 300 uncached TPM tokens.
    expect(
      computeOwnerTpmTokens({
        tier: "owner",
        totalTokens: 1000,
        promptTokens: 800,
        completionTokens: 200,
        cachedPromptTokens: 700,
      }),
    ).toBe(300);

    // Guest tier NEVER gets a TPM discount even at 95% cache hit.
    expect(
      computeOwnerTpmTokens({
        tier: "guest",
        totalTokens: 1000,
        promptTokens: 900,
        completionTokens: 100,
        cachedPromptTokens: 855,
      }),
    ).toBe(1000);

    // Completion tokens are NEVER discounted even if upstream reports cachedPromptTokens > promptTokens or totalTokens.
    expect(
      computeOwnerTpmTokens({
        tier: "owner",
        totalTokens: 300,
        promptTokens: 200,
        completionTokens: 100,
        cachedPromptTokens: 999,
      }),
    ).toBe(100);

    // Missing promptTokens still bounds discount by (totalTokens - completionTokens).
    expect(
      computeOwnerTpmTokens({
        tier: "owner",
        totalTokens: 500,
        promptTokens: null,
        completionTokens: 120,
        cachedPromptTokens: 450,
      }),
    ).toBe(120);

    // Fail-closed when completionTokens is null (even if promptTokens is present or > totalTokens),
    // or when cachedPromptTokens is invalid/0.
    expect(
      computeOwnerTpmTokens({
        tier: "owner",
        totalTokens: 500,
        promptTokens: null,
        completionTokens: null,
        cachedPromptTokens: 400,
      }),
    ).toBe(500);
    expect(
      computeOwnerTpmTokens({
        tier: "owner",
        totalTokens: 300,
        promptTokens: 500,
        completionTokens: null,
        cachedPromptTokens: 300,
      }),
    ).toBe(300);
    for (const bad of [null, undefined, 0, -5, 12.5, Number.NaN]) {
      expect(
        computeOwnerTpmTokens({
          tier: "owner",
          totalTokens: 500,
          promptTokens: 400,
          completionTokens: 100,
          cachedPromptTokens: bad,
        }),
      ).toBe(500);
    }
  });

  it("recordUsage({ tpmTokens }) refunds 60s TPM window while preserving RPM, daily budget, clamping, and concurrent event isolation", () => {
    const a = alias();
    const limits: QuotaLimits = { rpm: 10, tpm: 1_000, dailyTokenBudget: 2_000 };

    const r1 = checkQuota(a, limits, 900, T0);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    // Actual total = 800, confirmed cached = 700 -> tpmTokens = 100.
    recordUsage(a, 800, T0 + 1, r1.reservation, { tpmTokens: 100 });

    const snap1 = snapshotQuota(a, limits, T0 + 2);
    expect(snap1.tpmUsed).toBe(100);
    expect(snap1.rpmUsed).toBe(1);
    expect(snap1.dailyUsed).toBe(800);

    // A second warm request (estimate 850) now fits in 60s TPM (100 + 850 <= 1000)!
    const r2 = checkQuota(a, limits, 850, T0 + 3);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    // Clamping: negative tpmTokens clamps to 0, tpmTokens > actualTokens clamps to actualTokens.
    const r3 = checkQuota(a, { rpm: 10, tpm: 10_000, dailyTokenBudget: 10_000 }, 500, T0 + 4);
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    recordUsage(a, 400, T0 + 5, r2.reservation, { tpmTokens: -50 });
    recordUsage(a, 200, T0 + 6, r3.reservation, { tpmTokens: 999 });
    const snap2 = snapshotQuota(a, { rpm: 10, tpm: 10_000, dailyTokenBudget: 10_000 }, T0 + 7);
    expect(snap2.tpmUsed).toBe(100 + 0 + 200);
    expect(snap2.rpmUsed).toBe(3);
    expect(snap2.dailyUsed).toBe(800 + 400 + 200);
  });
});
