import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, initDb } from "../src/db.js";
import { mintKey, lookupKey } from "../src/homeserver/keystore.js";
import { reserveCreditsAndQuota } from "../src/homeserver/credit-quota-reservation.js";
import { snapshotQuota } from "../src/homeserver/quota.js";

/**
 * INFER-531 (Codex round 2 of #555): on a fresh database the daily quota table does not exist yet.
 * RPM/TPM refusals and snapshots must not create it, because creating it needs SQLite's writer
 * lock and the gateway's SQLite calls are synchronous.
 */
describe("credit/quota refusals on a fresh store", () => {
  it("refuse over-RPM without creating the daily table while another writer holds the lock", () => {
    const dbDir = mkdtempSync(join(tmpdir(), "hs-fresh-quota-"));
    const dbPath = join(dbDir, "test.db");
    initDb(dbPath);
    try {
      const limits = { rpm: 0, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 1 };
      const minted = mintKey({ alias: "fresh-rpm", tier: "guest", creditLimit: 100_000 }, limits);
      const keyHash = lookupKey(minted.plaintextKey)!.keyHash;
      const other = new Database(dbPath);
      const table = (): unknown => other.prepare("SELECT 1 FROM sqlite_master WHERE name = 'key_usage_daily'").get();
      expect(table()).toBeUndefined();
      other.exec("BEGIN IMMEDIATE");
      try {
        const started = Date.now();
        const outcome = reserveCreditsAndQuota({
          keyHash, creditLimit: 100_000, alias: "fresh-rpm", limits, estTokens: 100,
        });
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(outcome).toMatchObject({ ok: false, reason: "quota", decision: { reason: "rpm" } });
        expect(snapshotQuota("fresh-rpm", limits).dailyUsed).toBe(0);
      } finally {
        other.exec("ROLLBACK");
      }
      expect(table()).toBeUndefined();
      other.close();
    } finally {
      closeDb();
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
