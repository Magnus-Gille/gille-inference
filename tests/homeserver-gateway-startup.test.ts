import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { initDb } from "../src/db.js";
import { initializeGatewayRegistries, startGateway } from "../src/homeserver/gateway.js";
import { TASK_FINGERPRINT_VERSION, listTaskExposureCoverageEpochs, lookupTaskExposures, taskTextFingerprint } from "../src/homeserver/task-exposure.js";

describe("gateway registry startup diagnostics", () => {
  it("attributes roster-proposal schema initialization failures to roster proposals", () => {
    const original = new TypeError("existing roster_proposals schema is incompatible");
    try {
      initializeGatewayRegistries({
        initializeTaskExposureRegistry: () => {},
        ensureRosterProposalSchema: () => {
          throw original;
        },
        expireRosterProposals: () => {},
      });
      throw new Error("expected roster-proposal initialization to fail");
    } catch (error) {
      const wrapped = error as Error & { cause?: unknown };
      expect(wrapped.message).toBe(
        "Could not initialize roster proposal registry: existing roster_proposals schema is incompatible",
      );
      expect(wrapped.cause).toBe(original);
      expect((wrapped.cause as Error).stack).toBe(original.stack);
    }
  });

  it("retains task-exposure attribution for task-exposure registry failures", () => {
    const original = new RangeError("task exposure schema is incompatible");
    try {
      initializeGatewayRegistries({
        initializeTaskExposureRegistry: () => {
          throw original;
        },
        ensureRosterProposalSchema: () => {},
        expireRosterProposals: () => {},
      });
      throw new Error("expected task-exposure initialization to fail");
    } catch (error) {
      const wrapped = error as Error & { cause?: unknown };
      expect(wrapped.message).toBe(
        "Could not initialize task exposure registry: task exposure schema is incompatible",
      );
      expect(wrapped.cause).toBe(original);
      expect((wrapped.cause as Error).stack).toBe(original.stack);
    }
  });

  it("forwards deferBackfill when deferTaskExposureBackfill is enabled (INFER-649)", () => {
    const calls: unknown[][] = [];
    initializeGatewayRegistries(
      {
        initializeTaskExposureRegistry: (...args: unknown[]) => {
          calls.push(args);
        },
        ensureRosterProposalSchema: () => {},
        expireRosterProposals: () => {},
      },
      { deferTaskExposureBackfill: true },
    );
    expect(calls).toEqual([[undefined, undefined, { deferBackfill: true }]]);
  });

  it("startGateway opens the listener before running historical backfill and stops cleanly on stop()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-infer649-"));
    const dbPath = join(dir, "eval.db");
    const prevEnv = { ...process.env };
    try {
      const seedDb = new Database(dbPath);
      seedDb.exec(`
        CREATE TABLE owner_request_log (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL);
        CREATE TABLE delegations (id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT);
      `);
      seedDb.prepare(`INSERT INTO owner_request_log VALUES (1, '2026-07-10T00:00:00.000Z', 'chat', ?)`).run(
        JSON.stringify([{ role: "user", content: "startup deferred task" }])
      );
      seedDb.close();

      process.env["EVAL_DB_PATH"] = dbPath;
      process.env["HOMESERVER_HOST"] = "127.0.0.1";
      process.env["HOMESERVER_PORT"] = "0";
      process.env["HOMESERVER_DISABLE_STATIC_KEYS"] = "off";
      process.env["HOMESERVER_ACCESS_LOG"] = "off";
      process.env["HOMESERVER_REQUEST_LOG"] = "off";
      process.env["HOMESERVER_OWNER_REQUEST_LOG"] = "off";
      process.env["HOMESERVER_SERVED_MODEL_IDENTITY"] = "off";
      process.env["HOMESERVER_EXPOSURE_FINGERPRINT_KEY"] = "";
      const db = initDb();
      const handle = await startGateway();
      expect(handle.port).toBeGreaterThan(0);
      expect(listTaskExposureCoverageEpochs(db).length).toBeGreaterThanOrEqual(1);
      const fp = taskTextFingerprint("startup deferred task").sha256;
      // Backfill must NOT have run before server.listen() resolved.
      expect(lookupTaskExposures({ fingerprint_version: TASK_FINGERPRINT_VERSION, fingerprints: [fp] }, db).results[0]?.seen).toBe(false);
      // Let the deferred chunk runner execute on the next event-loop turns.
      for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
      expect(lookupTaskExposures({ fingerprint_version: TASK_FINGERPRINT_VERSION, fingerprints: [fp] }, db).results[0]?.seen).toBe(true);
      await handle.stop();
      db.close();
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in prevEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevEnv);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
