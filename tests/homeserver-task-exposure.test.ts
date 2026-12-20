import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  DIRECT_LOOPBACK_TRAFFIC_DISCLOSURE,
  EXACT_MATCH_SEMANTICS_DISCLOSURE,
  TASK_EXPOSURE_LOOKUP_MAX,
  TASK_FINGERPRINT_VERSION,
  backfillTaskExposures,
  canonicalTaskText,
  ensureTaskExposureSchema,
  initializeTaskExposureRegistry,
  listTaskExposureCoverageEpochs,
  lookupTaskExposures,
  parseTaskExposureLookupRequest,
  recordTaskExposure,
  runTaskExposureBackfillChunked,
  taskTextFingerprint,
  taskTextsFromMessages,
  type TaskExposureLookupRequest,
} from "../src/homeserver/task-exposure.js";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeDb(now = "2026-07-14T20:00:00.000Z"): Database.Database {
  const db = new Database(":memory:");
  ensureTaskExposureSchema(db, now);
  return db;
}

interface RawFingerprintVector {
  name: string;
  input_text: string;
  trimmed_utf8: string;
  expected_sha256: string;
}

/** Grimnir's normative bc8cf09 vectors — see tests/fixtures/learning-task-contract/PROVENANCE.md. */
const RAW_FINGERPRINT_VECTORS: RawFingerprintVector[] = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/learning-task-contract/raw-fingerprint-vectors.json", import.meta.url)),
    "utf8"
  )
);

describe("task-text fingerprint contract (#257)", () => {
  it("matches Hugin's exact JS trim + UTF-8 SHA-256 contract", () => {
    expect(canonicalTaskText(" \tÅngström\r\n")).toBe("Ångström");
    expect(taskTextFingerprint(" \tÅngström\r\n")).toEqual({
      version: TASK_FINGERPRINT_VERSION,
      sha256: sha256("Ångström"),
    });
  });

  it("does not normalize internal whitespace or Unicode composition", () => {
    expect(taskTextFingerprint("a  b").sha256).not.toBe(taskTextFingerprint("a b").sha256);
    expect(taskTextFingerprint("é").sha256).not.toBe(taskTextFingerprint("e\u0301").sha256);
  });

  it("extracts string and OpenAI text-part user turns without including system/assistant text", () => {
    expect(taskTextsFromMessages([
      { role: "system", content: "secret system" },
      { role: "user", content: " task one " },
      { role: "assistant", content: "answer" },
      { role: "user", content: [{ type: "text", text: "task " }, { type: "image_url", image_url: {} }, { type: "text", text: "two" }] },
    ])).toEqual([" task one ", "task two"]);
  });
});
describe("task exposure storage and lookup", () => {
  it("returns first/last seen plus deduplicated lane/model/harness metadata", () => {
    const db = makeDb();
    const task = "Implement the bounded exposure registry";
    recordTaskExposure({
      taskText: task,
      lane: "delegate",
      modelId: "mellum",
      harnessId: "delegate-local",
      eventKey: "event-1",
      ts: "2026-07-14T20:01:00.000Z",
    }, db);
    recordTaskExposure({
      taskText: `\n${task}\t`,
      lane: "code-loop",
      modelId: "qwen3-coder-next-80b",
      harnessId: "code-loop-pi-v6",
      eventKey: "event-2",
      ts: "2026-07-14T20:02:00.000Z",
    }, db);
    // Stable event keys make retries/backfills idempotent.
    expect(recordTaskExposure({
      taskText: task,
      lane: "delegate",
      eventKey: "event-1",
      ts: "2026-07-14T20:03:00.000Z",
    }, db)).toBe(false);

    const known = taskTextFingerprint(task).sha256;
    const unknown = sha256("never seen");
    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [known, unknown],
    }, db, "2026-07-14T20:03:00.000Z");

    expect(response.coverage).toMatchObject({
      coverage_complete: true,
      from: "2026-07-14T20:00:00.000Z",
      through: "2026-07-14T20:03:00.000Z",
      historical_backfill_complete: false,
    });
    expect(response.results[0]).toEqual({
      fingerprint_sha256: known,
      identity_kind: "rendered-prompt",
      seen: true,
      first_seen_at: "2026-07-14T20:01:00.000Z",
      last_seen_at: "2026-07-14T20:02:00.000Z",
      lanes: ["code-loop", "delegate"],
      model_ids: ["mellum", "qwen3-coder-next-80b"],
      harness_ids: ["code-loop-pi-v6", "delegate-local"],
      unseen_claim_supported: true,
      includes_legacy_inexact: false,
      external_surfaces: [],
    });
    expect(response.results[1]).toMatchObject({
      fingerprint_sha256: unknown,
      identity_kind: "rendered-prompt",
      seen: false,
      first_seen_at: null,
      last_seen_at: null,
      lanes: [],
      model_ids: [],
      harness_ids: [],
      unseen_claim_supported: true,
    });
  });

  it("stores no raw task text", () => {
    const db = makeDb();
    const marker = "RAW_TASK_MUST_NOT_LAND_257";
    recordTaskExposure({ taskText: marker, lane: "chat", eventKey: "privacy" }, db);
    const row = db.prepare(`SELECT * FROM task_exposure_events`).get() as Record<string, unknown>;
    expect(JSON.stringify(row)).not.toContain(marker);
    expect(Object.keys(row)).not.toContain("prompt");
    expect(Object.keys(row)).not.toContain("task_text");
  });

  it("starts a new honest coverage epoch after a captured write gap", () => {
    const db = makeDb("2026-07-14T20:00:00.000Z");
    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES (?, ?)`).run(
      "first_live_capture_gap_at",
      "2026-07-14T20:05:00.000Z"
    );
    const request: TaskExposureLookupRequest = {
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [sha256("unknown after gap")],
    };

    expect(lookupTaskExposures(request, db, "2026-07-14T20:06:00.000Z").coverage)
      .toMatchObject({ coverage_complete: false, from: "2026-07-14T20:00:00.000Z" });

    initializeTaskExposureRegistry(db, "2026-07-14T21:00:00.000Z");
    expect(lookupTaskExposures(request, db, "2026-07-14T21:01:00.000Z").coverage)
      .toMatchObject({ coverage_complete: true, from: "2026-07-14T21:00:00.000Z" });
  });
});

describe("historical exposure backfill", () => {
  it("never holds more than a few owner-log payloads in memory per read (INFER-646)", () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL,
        content_capture TEXT
      );
    `);
    const insert = db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?, ?)`);
    // Sparse ids (gaps, including id <= 0), filtered routes, suppressed rows, and corrupt JSON exactly
    // on the 1024-id page boundaries. Excluded and corrupt rows carry out-of-range timestamps, so
    // from/through would expose them if they were aggregated.
    let expectedScanned = 0;
    let expectedImported = 0;
    let eligibleSeen = 0;
    db.transaction(() => {
      insert.run(-5, "2026-07-11T10:00:00.000Z", "chat", JSON.stringify([{ role: "user", content: "negative id task" }]), null);
      insert.run(0, "2026-07-11T10:00:00.000Z", "mcp", JSON.stringify([{ role: "user", content: "zero id task" }]), null);
      expectedScanned += 2;
      expectedImported += 2;
      eligibleSeen += 2;
      for (let n = 1; n <= 2600; n++) {
        const id = n * 3;
        const ts = `2026-07-${String(10 + (n % 5)).padStart(2, "0")}T10:00:00.000Z`;
        if (n % 97 === 0) {
          insert.run(id, "2026-01-01T00:00:00.000Z", "embeddings", JSON.stringify([{ role: "user", content: `skip ${n}` }]), null);
          continue;
        }
        if (n % 89 === 0) {
          insert.run(id, "2026-12-31T00:00:00.000Z", "chat", JSON.stringify([{ role: "user", content: `hidden ${n}` }]), "suppressed");
          continue;
        }
        eligibleSeen++;
        expectedScanned++;
        if ([1024, 1025, 2048, 2049].includes(eligibleSeen)) {
          insert.run(id, "2026-01-02T00:00:00.000Z", "mcp", "{not json", null);
        } else {
          insert.run(id, ts, n % 2 === 0 ? "mcp" : "chat",
            JSON.stringify([{ role: "user", content: `owner task ${n}` }]), null);
          expectedImported++;
        }
      }
    })();
    expect(eligibleSeen).toBeGreaterThan(2049);

    let maxPayloadsPerRead = 0;
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = realPrepare(sql);
      if (!/FROM\s+owner_request_log/i.test(sql) || !/messages_json/i.test(sql)) return stmt;
      const track = (rows: number) => { maxPayloadsPerRead = Math.max(maxPayloadsPerRead, rows); };
      const realAll = stmt.all.bind(stmt);
      const realGet = stmt.get.bind(stmt);
      (stmt as unknown as { all: typeof stmt.all }).all = ((...args: unknown[]) => {
        const rows = (realAll as (...a: unknown[]) => unknown[])(...args);
        track(rows.length);
        return rows;
      }) as typeof stmt.all;
      (stmt as unknown as { get: typeof stmt.get }).get = ((...args: unknown[]) => {
        const row = (realGet as (...a: unknown[]) => unknown)(...args);
        track(row === undefined ? 0 : 1);
        return row;
      }) as typeof stmt.get;
      // An open read cursor while the backfill inserts in the same transaction is not allowed here;
      // payload reads must complete per call so the bound above is observable.
      (stmt as unknown as { iterate: unknown }).iterate = () => {
        throw new Error("owner_request_log payloads must be read with bounded all()/get() calls");
      };
      return stmt;
    }) as typeof db.prepare;

    const first = backfillTaskExposures(db, "2026-07-14T20:04:00.000Z");
    expect(first).toMatchObject({
      ownerRowsScanned: expectedScanned,
      eventsImported: expectedImported,
      sourceFrom: "2026-07-10T10:00:00.000Z",
      sourceThrough: "2026-07-14T10:00:00.000Z",
    });
    expect(maxPayloadsPerRead).toBeGreaterThan(0);
    expect(maxPayloadsPerRead).toBe(1);
    expect(backfillTaskExposures(db, "2026-07-14T20:05:00.000Z").eventsImported).toBe(0);

    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [
        taskTextFingerprint("owner task 2").sha256,
        taskTextFingerprint("owner task 2599").sha256,
        taskTextFingerprint("negative id task").sha256,
        taskTextFingerprint("zero id task").sha256,
        taskTextFingerprint("hidden 89").sha256,
        taskTextFingerprint("skip 97").sha256,
      ],
    }, db, "2026-07-14T20:06:00.000Z");
    expect(response.results.map((row) => row.seen)).toEqual([true, true, true, true, false, false]);
  });

  it("imports full owner messages and provably-complete excerpts idempotently, skipping truncation", () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL
      );
      CREATE TABLE delegations (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT
      );
    `);
    db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`).run(
      1,
      "2026-07-10T10:00:00.000Z",
      "mcp",
      JSON.stringify([{ role: "user", content: "full historical owner task" }])
    );
    db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`).run(
      "d-short",
      "2026-07-11T10:00:00.000Z",
      "gateway",
      "mellum",
      "short direct delegate"
    );
    db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`).run(
      "d-long",
      "2026-07-12T10:00:00.000Z",
      "code-loop",
      "qwen3-coder-next-80b",
      "x".repeat(280)
    );

    const first = backfillTaskExposures(db, "2026-07-14T20:04:00.000Z");
    const second = backfillTaskExposures(db, "2026-07-14T20:05:00.000Z");
    expect(first).toMatchObject({
      ownerRowsScanned: 1,
      delegationRowsScanned: 2,
      eventsImported: 2,
      rowsSkippedInexact: 1,
    });
    expect(second.eventsImported).toBe(0);

    const fingerprints = [
      taskTextFingerprint("full historical owner task").sha256,
      taskTextFingerprint("short direct delegate").sha256,
      taskTextFingerprint("x".repeat(280)).sha256,
    ];
    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints,
    }, db, "2026-07-14T20:06:00.000Z");
    expect(response.results.map((row) => row.seen)).toEqual([true, true, false]);
    expect(response.results[0]?.lanes).toEqual(["mcp-ask"]);
    expect(response.results[1]).toMatchObject({ lanes: ["delegate"], model_ids: ["mellum"] });
    expect(response.coverage).toMatchObject({
      historical_backfill_complete: false,
      historical_events_imported: 2,
      historical_rows_skipped_inexact: 1,
      historical_backfill_from: "2026-07-10T10:00:00.000Z",
      historical_backfill_through: "2026-07-12T10:00:00.000Z",
    });
  });

  it("persists per-version high-water marks and scans only the delta on subsequent calls (INFER-649)", () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL
      );
      CREATE TABLE delegations (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT
      );
    `);
    const insertOwner = db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`);
    const insertDeleg = db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`);
    db.transaction(() => {
      for (let i = 1; i <= 550; i++) {
        const ts = `2026-07-10T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
        insertOwner.run(i, ts, "chat", JSON.stringify([{ role: "user", content: `owner hwm ${i}` }]));
        const excerpt = i % 100 === 0 ? "x".repeat(280) : `deleg hwm ${i}`;
        insertDeleg.run(`d-${i}`, ts, "gateway", "mellum", excerpt);
      }
    })();

    let ownerPayloadReads = 0;
    let ownerIdProbes = 0;
    let delegationPageReads = 0;
    let maxDelegationRowsPerRead = 0;
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = realPrepare(sql);
      if (/FROM\s+owner_request_log/i.test(sql) && /messages_json/i.test(sql)) {
        const realGet = stmt.get.bind(stmt);
        (stmt as unknown as { get: typeof stmt.get }).get = ((...args: unknown[]) => {
          ownerPayloadReads++;
          return (realGet as (...a: unknown[]) => unknown)(...args);
        }) as typeof stmt.get;
      } else if (/FROM\s+owner_request_log/i.test(sql)) {
        const realAll = stmt.all.bind(stmt);
        (stmt as unknown as { all: typeof stmt.all }).all = ((...args: unknown[]) => {
          ownerIdProbes++;
          return (realAll as (...a: unknown[]) => unknown[])(...args);
        }) as typeof stmt.all;
      }
      if (/FROM\s+delegations/i.test(sql)) {
        expect(sql).toMatch(/LIMIT/i);
        if (!/ORDER BY ts DESC, id DESC LIMIT 1/i.test(sql)) expect(sql).not.toMatch(/\browid\b/i);
        const realAll = stmt.all.bind(stmt);
        (stmt as unknown as { all: typeof stmt.all }).all = ((...args: unknown[]) => {
          delegationPageReads++;
          const rows = (realAll as (...a: unknown[]) => unknown[])(...args);
          maxDelegationRowsPerRead = Math.max(maxDelegationRowsPerRead, rows.length);
          return rows;
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.prepare;

    const first = backfillTaskExposures(db, "2026-07-14T20:04:00.000Z");
    expect(first).toMatchObject({
      ownerRowsScanned: 550,
      delegationRowsScanned: 550,
      eventsImported: 550 + 545,
      rowsSkippedInexact: 5,
    });
    expect(maxDelegationRowsPerRead).toBeGreaterThan(0);
    expect(maxDelegationRowsPerRead).toBeLessThanOrEqual(256);

    const getMeta = (key: string) =>
      (db.prepare(`SELECT value FROM task_exposure_meta WHERE key = ?`).get(key) as { value: string } | undefined)?.value;
    expect(getMeta(`backfill_owner_cursor:${TASK_FINGERPRINT_VERSION}`)).toBe("550");
    expect(JSON.parse(getMeta(`backfill_delegation_cursor:${TASK_FINGERPRINT_VERSION}`)!)).toEqual({ ts: "2026-07-10T09:10:00.000Z", id: "d-550" });
    expect(getMeta("historical_backfill_completed_at")).toBe("2026-07-14T20:04:00.000Z");

    // Second call with no new rows: 1 keyset probe per table returning 0 rows, 0 payload reads.
    ownerPayloadReads = 0;
    ownerIdProbes = 0;
    delegationPageReads = 0;
    const idle = backfillTaskExposures(db, "2026-07-14T20:05:00.000Z");
    expect(idle).toEqual({
      ownerRowsScanned: 0,
      delegationRowsScanned: 0,
      eventsImported: 0,
      rowsSkippedInexact: 0,
      sourceFrom: null,
      sourceThrough: null,
    });
    expect(ownerIdProbes).toBe(1);
    expect(ownerPayloadReads).toBe(0);
    expect(delegationPageReads).toBe(1);

    // Append new rows after the cursor and verify only the delta is scanned and imported.
    insertOwner.run(551, "2026-07-14T19:00:00.000Z", "mcp", JSON.stringify([{ role: "user", content: "owner delta 551" }]));
    insertDeleg.run("d-551", "2026-07-14T18:00:00.000Z", "gateway", "mellum", "deleg delta 551");
    insertDeleg.run("d-552", "2026-07-14T19:30:00.000Z", "gateway", "mellum", "y".repeat(280));
    ownerPayloadReads = 0;
    ownerIdProbes = 0;
    delegationPageReads = 0;

    const delta = backfillTaskExposures(db, "2026-07-14T20:06:00.000Z");
    expect(delta).toEqual({
      ownerRowsScanned: 1,
      delegationRowsScanned: 2,
      eventsImported: 2,
      rowsSkippedInexact: 1,
      sourceFrom: "2026-07-14T18:00:00.000Z",
      sourceThrough: "2026-07-14T19:30:00.000Z",
    });
    expect(ownerIdProbes).toBe(1);
    expect(ownerPayloadReads).toBe(1);
    expect(delegationPageReads).toBe(1);
    expect(getMeta(`backfill_owner_cursor:${TASK_FINGERPRINT_VERSION}`)).toBe("551");
    expect(JSON.parse(getMeta(`backfill_delegation_cursor:${TASK_FINGERPRINT_VERSION}`)!)).toEqual({ ts: "2026-07-14T19:30:00.000Z", id: "d-552" });

    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [
        taskTextFingerprint("owner delta 551").sha256,
        taskTextFingerprint("deleg delta 551").sha256,
      ],
    }, db, "2026-07-14T20:07:00.000Z");
    expect(response.results.map((r) => r.seen)).toEqual([true, true]);
    expect(response.coverage).toMatchObject({
      historical_events_imported: 550 + 545 + 2,
      historical_rows_skipped_inexact: 6,
      historical_backfill_from: "2026-07-10T00:01:00.000Z",
      historical_backfill_through: "2026-07-14T19:30:00.000Z",
    });
  });

  it("commits per bounded chunk so a mid-backfill crash resumes with exact metadata and zero duplicates (INFER-649)", () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL
      );
      CREATE TABLE delegations (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT
      );
    `);
    const insertOwner = db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`);
    const insertDeleg = db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`);
    db.transaction(() => {
      for (let i = 1; i <= 520; i++) {
        const ts = `2026-07-10T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
        insertOwner.run(i, ts, "chat", JSON.stringify([{ role: "user", content: `crash owner ${i}` }]));
      }
      for (let i = 1; i <= 520; i++) {
        const ts = `2026-07-11T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
        const excerpt = i === 10 || i === 300 ? "z".repeat(280) : `crash deleg ${i}`;
        insertDeleg.run(`cd-${i}`, ts, "gateway", "mellum", excerpt);
      }
    })();

    const realPrepare = db.prepare.bind(db);
    let failOnOwnerPayload = 260;
    let ownerPayloadSeen = 0;
    let failOnDelegPage = 0;
    let delegPageSeen = 0;
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = realPrepare(sql);
      if (/FROM\s+owner_request_log/i.test(sql) && /messages_json/i.test(sql)) {
        const realGet = stmt.get.bind(stmt);
        (stmt as unknown as { get: typeof stmt.get }).get = ((...args: unknown[]) => {
          ownerPayloadSeen++;
          if (failOnOwnerPayload > 0 && ownerPayloadSeen === failOnOwnerPayload) {
            throw new Error("simulated crash in owner chunk 2");
          }
          return (realGet as (...a: unknown[]) => unknown)(...args);
        }) as typeof stmt.get;
      }
      if (/FROM\s+delegations/i.test(sql)) {
        const realAll = stmt.all.bind(stmt);
        (stmt as unknown as { all: typeof stmt.all }).all = ((...args: unknown[]) => {
          delegPageSeen++;
          if (failOnDelegPage > 0 && delegPageSeen === failOnDelegPage) {
            throw new Error("simulated crash in delegation chunk 2");
          }
          return (realAll as (...a: unknown[]) => unknown[])(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.prepare;

    const getMeta = (key: string) =>
      (db.prepare(`SELECT value FROM task_exposure_meta WHERE key = ?`).get(key) as { value: string } | undefined)?.value;
    const countEvents = () =>
      (db.prepare(`SELECT COUNT(*) AS n FROM task_exposure_events WHERE event_key LIKE 'backfill:%'`).get() as { n: number }).n;

    // Crash inside owner chunk 2: chunk 1 (256 rows) must remain committed.
    expect(() => backfillTaskExposures(db, "2026-07-14T20:04:00.000Z")).toThrow("simulated crash in owner chunk 2");
    expect(getMeta(`backfill_owner_cursor:${TASK_FINGERPRINT_VERSION}`)).toBe("256");
    expect(getMeta(`backfill_delegation_cursor:${TASK_FINGERPRINT_VERSION}`)).toBeUndefined();
    expect(getMeta("historical_events_imported")).toBe("256");
    expect(getMeta("historical_backfill_from")).toBe("2026-07-10T00:01:00.000Z");
    expect(getMeta("historical_backfill_through")).toBe("2026-07-10T04:16:00.000Z");
    expect(getMeta("historical_backfill_completed_at")).toBeUndefined();
    expect(countEvents()).toBe(256);

    // Resume, then crash before delegation chunk 2: all 520 owner rows + delegation chunk 1 (256 rows) committed.
    failOnOwnerPayload = 0;
    failOnDelegPage = 2;
    ownerPayloadSeen = 0;
    delegPageSeen = 0;
    expect(() => backfillTaskExposures(db, "2026-07-14T20:05:00.000Z")).toThrow("simulated crash in delegation chunk 2");
    expect(ownerPayloadSeen).toBe(264);
    expect(getMeta(`backfill_owner_cursor:${TASK_FINGERPRINT_VERSION}`)).toBe("520");
    expect(JSON.parse(getMeta(`backfill_delegation_cursor:${TASK_FINGERPRINT_VERSION}`)!)).toEqual({ ts: "2026-07-11T04:16:00.000Z", id: "cd-256" });
    expect(getMeta("historical_events_imported")).toBe(String(520 + 255));
    expect(getMeta("historical_rows_skipped_inexact")).toBe("1");
    expect(getMeta("historical_backfill_completed_at")).toBeUndefined();
    expect(countEvents()).toBe(520 + 255);

    // Final resume completes only remaining delegation rows with zero duplicates.
    failOnDelegPage = 0;
    ownerPayloadSeen = 0;
    const resumed = backfillTaskExposures(db, "2026-07-14T20:06:00.000Z");
    expect(ownerPayloadSeen).toBe(0);
    expect(resumed).toEqual({
      ownerRowsScanned: 0,
      delegationRowsScanned: 264,
      eventsImported: 263,
      rowsSkippedInexact: 1,
      sourceFrom: "2026-07-11T04:17:00.000Z",
      sourceThrough: "2026-07-11T08:40:00.000Z",
    });
    expect(JSON.parse(getMeta(`backfill_delegation_cursor:${TASK_FINGERPRINT_VERSION}`)!)).toEqual({ ts: "2026-07-11T08:40:00.000Z", id: "cd-520" });
    expect(getMeta("historical_events_imported")).toBe(String(520 + 518));
    expect(getMeta("historical_rows_skipped_inexact")).toBe("2");
    expect(getMeta("historical_backfill_from")).toBe("2026-07-10T00:01:00.000Z");
    expect(getMeta("historical_backfill_through")).toBe("2026-07-11T08:40:00.000Z");
    expect(getMeta("historical_backfill_completed_at")).toBe("2026-07-14T20:06:00.000Z");
    expect(countEvents()).toBe(520 + 518);
  });

  it("does not double-count or transiently drop historical_rows_skipped_inexact across multi-chunk pre-cursor upgrades (INFER-649)", () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL
      );
      CREATE TABLE delegations (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT
      );
    `);
    db.transaction(() => {
      db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`).run(
        Number.MIN_SAFE_INTEGER, "2026-07-10T00:00:00.000Z", "chat",
        JSON.stringify([{ role: "user", content: "min safe integer id task" }])
      );
      const ins = db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`);
      for (let i = 1; i <= 300; i++) {
        const ts = `2026-07-10T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
        ins.run(`pre-${i}`, ts, "gateway", "mellum", i <= 260 ? "q".repeat(280) : `short ${i}`);
      }
    })();
    // Pre-INFER-649 DB with prior metadata + an unrelated prior fingerprint version cursor.
    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES ('historical_rows_skipped_inexact', '260')`).run();
    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES ('historical_events_imported', '40')`).run();
    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES ('historical_backfill_completed_at', '2026-07-14T20:00:00.000Z')`).run();
    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES ('backfill_owner_cursor:legacy-v0', '999999')`).run();

    // Crash after delegation chunk 1: visible historical_rows_skipped_inexact stays 260 (no transient drop to 256).
    const realPrepare = db.prepare.bind(db);
    let delegCalls = 0;
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = realPrepare(sql);
      if (/FROM\s+delegations/i.test(sql) && /LIMIT\s+256/i.test(sql)) {
        const realAll = stmt.all.bind(stmt);
        (stmt as unknown as { all: typeof stmt.all }).all = ((...args: unknown[]) => {
          delegCalls++;
          if (delegCalls === 2) throw new Error("interrupt after deleg chunk 1");
          return (realAll as (...a: unknown[]) => unknown[])(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.prepare;

    expect(() => backfillTaskExposures(db, "2026-07-14T20:04:00.000Z")).toThrow("interrupt after deleg chunk 1");
    expect((db.prepare(`SELECT value FROM task_exposure_meta WHERE key = 'historical_rows_skipped_inexact'`).get() as { value: string }).value).toBe("260");

    // Finish upgrade + confirm MIN_SAFE_INTEGER id was imported in chunk 1 despite legacy-v0 cursor.
    (db as unknown as { prepare: typeof db.prepare }).prepare = realPrepare;
    const done = backfillTaskExposures(db, "2026-07-14T20:05:00.000Z");
    expect(done.ownerRowsScanned).toBe(0);
    expect((db.prepare(`SELECT value FROM task_exposure_meta WHERE key = 'historical_rows_skipped_inexact'`).get() as { value: string }).value).toBe("260");
    const lookup = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [taskTextFingerprint("min safe integer id task").sha256],
    }, db, "2026-07-14T20:06:00.000Z");
    expect(lookup.results[0]?.seen).toBe(true);
  });

  it("supports deferBackfill: true and cooperative abortable chunked backfill (INFER-649)", async () => {
    const db = makeDb("2026-07-14T20:00:00.000Z");
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL
      );
      CREATE TABLE delegations (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT
      );
    `);
    db.transaction(() => {
      const insertOwner = db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`);
      const insertDeleg = db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`);
      for (let i = 1; i <= 300; i++) {
        const ts = `2026-07-12T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
        insertOwner.run(i, ts, "chat", JSON.stringify([{ role: "user", content: `deferred owner ${i}` }]));
        insertDeleg.run(`dd-${i}`, ts, "gateway", "mellum", `deferred deleg ${i}`);
      }
    })();
    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES ('first_live_capture_gap_at', '2026-07-14T20:05:00.000Z')`).run();

    const realPrepare = db.prepare.bind(db);
    let sourcePayloadOrScanReads = 0;
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      if (/FROM\s+(owner_request_log|delegations)/i.test(sql) && /messages_json|prompt_excerpt/i.test(sql)) {
        sourcePayloadOrScanReads++;
      }
      return realPrepare(sql);
    }) as typeof db.prepare;

    const initSummary = initializeTaskExposureRegistry(db, "2026-07-14T21:00:00.000Z", { deferBackfill: true });
    expect(sourcePayloadOrScanReads).toBe(0);
    // Live post-listen traffic inserted after init must not be double-backfilled as legacy-inexact.
    db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`).run(
      301, "2026-07-14T21:00:00.500Z", "chat", JSON.stringify([{ role: "user", content: "live post-listen task" }])
    );
    db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`).run(
      "dd-301", "2026-07-14T21:00:00.500Z", "gateway", "mellum", "live post-listen deleg"
    );
    expect(initSummary).toEqual({
      ownerRowsScanned: 0,
      delegationRowsScanned: 0,
      eventsImported: 0,
      rowsSkippedInexact: 0,
      sourceFrom: null,
      sourceThrough: null,
    });
    expect(listTaskExposureCoverageEpochs(db)).toHaveLength(2);
    expect(lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [sha256("after restart")],
    }, db, "2026-07-14T21:00:01.000Z").coverage).toMatchObject({
      coverage_complete: true,
      from: "2026-07-14T21:00:00.000Z",
      historical_events_imported: 0,
    });

    // Abort immediately after chunk 1 completes by aborting inside a payload read in chunk 1.
    const abortController = new AbortController();
    let payloadReads = 0;
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = realPrepare(sql);
      if (/FROM\s+owner_request_log/i.test(sql) && /messages_json/i.test(sql)) {
        const realGet = stmt.get.bind(stmt);
        (stmt as unknown as { get: typeof stmt.get }).get = ((...args: unknown[]) => {
          payloadReads++;
          if (payloadReads === 10) abortController.abort();
          return (realGet as (...a: unknown[]) => unknown)(...args);
        }) as typeof stmt.get;
      }
      return stmt;
    }) as typeof db.prepare;

    const partial = await runTaskExposureBackfillChunked(db, "2026-07-14T21:00:02.000Z", {
      signal: abortController.signal,
    });
    expect(partial.ownerRowsScanned).toBe(256);
    expect(partial.delegationRowsScanned).toBe(0);
    expect(partial.eventsImported).toBe(256);

    // Finish remaining chunks cooperatively and observe yielding *between* chunks (not only before chunk 1).
    let chunkSteps = 0;
    let yieldsBetweenChunks = 0;
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = realPrepare(sql);
      if (/FROM\s+delegations/i.test(sql) && /LIMIT\s+256/i.test(sql)) {
        const realAll = stmt.all.bind(stmt);
        (stmt as unknown as { all: typeof stmt.all }).all = ((...args: unknown[]) => {
          chunkSteps++;
          if (chunkSteps === 1) {
            setImmediate(() => { yieldsBetweenChunks++; });
          }
          return (realAll as (...a: unknown[]) => unknown[])(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.prepare;
    const rest = await runTaskExposureBackfillChunked(db, "2026-07-14T21:00:03.000Z");
    expect(yieldsBetweenChunks).toBe(1);
    const liveTaskLookup = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [
        taskTextFingerprint("live post-listen task").sha256,
        taskTextFingerprint("live post-listen deleg").sha256,
      ],
    }, db, "2026-07-14T21:00:03.500Z");
    expect(liveTaskLookup.results.map((r) => r.seen)).toEqual([false, false]);
    expect(rest).toMatchObject({
      ownerRowsScanned: 44,
      delegationRowsScanned: 300,
      eventsImported: 344,
      rowsSkippedInexact: 0,
    });

    // Closed DB exits cleanly instead of rejecting.
    db.close();
    await expect(runTaskExposureBackfillChunked(db, "2026-07-14T21:00:04.000Z")).resolves.toEqual({
      ownerRowsScanned: 0,
      delegationRowsScanned: 0,
      eventsImported: 0,
      rowsSkippedInexact: 0,
      sourceFrom: null,
      sourceThrough: null,
    });
  });
  it("handles 64-bit owner ids > MAX_SAFE_INTEGER, equal-ts delegation boundaries, DELETE+VACUUM, and exact-256 finalize (INFER-649)", async () => {
    const db = makeDb("2026-07-14T20:00:00.000Z");
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL
      );
      CREATE TABLE delegations (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT
      );
    `);
    const insOwner = db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`);
    const insDeleg = db.prepare(`INSERT INTO delegations VALUES (?, ?, ?, ?, ?)`);
    db.transaction(() => {
      // Exact 256 owner rows ending above Number.MAX_SAFE_INTEGER with consecutive odd 64-bit integers.
      for (let i = 1; i <= 254; i++) {
        insOwner.run(i, "2026-07-10T01:00:00.000Z", "chat", JSON.stringify([{ role: "user", content: `safe owner ${i}` }]));
      }
      insOwner.run(9007199254740993n, "2026-07-10T02:00:00.000Z", "chat", JSON.stringify([{ role: "user", content: "big odd 1" }]));
      insOwner.run(9007199254740995n, "2026-07-10T03:00:00.000Z", "mcp", JSON.stringify([{ role: "user", content: "big odd 2" }]));
      // 260 delegations sharing the same timestamp (tie-broken by id across chunk boundary).
      for (let i = 1; i <= 260; i++) {
        insDeleg.run(`eq-${String(i).padStart(3, "0")}`, "2026-07-11T00:00:00.000Z", "gateway", "mellum", `equal ts ${i}`);
      }
    })();

    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES ('historical_backfill_completed_at', '2026-07-14T19:00:00.000Z')`).run();
    // Defer boot, abort after exact-256 owner chunk (before empty probe), then verify pending_finalize updates completed_at on resume.
    initializeTaskExposureRegistry(db, "2026-07-14T20:01:00.000Z", { deferBackfill: true });
    const ac = new AbortController();
    let idPages = 0;
    const realPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = realPrepare(sql);
      if (/SELECT id\s+FROM owner_request_log/i.test(sql)) {
        const realAll = stmt.all.bind(stmt);
        (stmt as unknown as { all: typeof stmt.all }).all = ((...args: unknown[]) => {
          idPages++;
          if (idPages === 2) ac.abort();
          return (realAll as (...a: unknown[]) => unknown[])(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.prepare;
    await runTaskExposureBackfillChunked(db, "2026-07-14T20:01:05.000Z", { signal: ac.signal });
    (db as unknown as { prepare: typeof db.prepare }).prepare = realPrepare;

    // Delete earlier delegations + VACUUM (which renumbers rowids) before resuming; (ts, id) cursor must still finish eq-001..eq-260.
    db.prepare(`DELETE FROM delegations WHERE id IN ('eq-001', 'eq-002')`).run();
    db.exec(`VACUUM`);

    // A full backfillTaskExposures clears any stale deferred ceiling and completes cleanly.
    const resumed = backfillTaskExposures(db, "2026-07-14T20:02:00.000Z");
    expect(resumed).toMatchObject({ ownerRowsScanned: 0, delegationRowsScanned: 258, eventsImported: 258 });
    expect((db.prepare(`SELECT value FROM task_exposure_meta WHERE key = 'historical_backfill_completed_at'`).get() as { value: string }).value).toBe("2026-07-14T20:02:00.000Z");

    const lookup = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [
        taskTextFingerprint("big odd 1").sha256,
        taskTextFingerprint("big odd 2").sha256,
        taskTextFingerprint("equal ts 256").sha256,
        taskTextFingerprint("equal ts 260").sha256,
      ],
    }, db, "2026-07-14T20:03:00.000Z");
    expect(lookup.results.map((r) => r.seen)).toEqual([true, true, true, true]);
  });
});

describe("lookup request validation", () => {
  const good = sha256("good");

  it("accepts only the exact version and lowercase SHA-256 values", () => {
    expect(parseTaskExposureLookupRequest({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [good],
    })).toEqual({
      ok: true,
      value: { fingerprint_version: TASK_FINGERPRINT_VERSION, fingerprints: [good] },
    });
    expect(parseTaskExposureLookupRequest({ fingerprint_version: "v0", fingerprints: [good] })).toMatchObject({ ok: false, param: "fingerprint_version" });
    expect(parseTaskExposureLookupRequest({ fingerprint_version: TASK_FINGERPRINT_VERSION, fingerprints: [good.toUpperCase()] })).toMatchObject({ ok: false, param: "fingerprints" });
  });

  it("enforces non-empty, bounded, duplicate-free batches", () => {
    expect(parseTaskExposureLookupRequest({ fingerprint_version: TASK_FINGERPRINT_VERSION, fingerprints: [] })).toMatchObject({ ok: false });
    expect(parseTaskExposureLookupRequest({ fingerprint_version: TASK_FINGERPRINT_VERSION, fingerprints: [good, good] })).toMatchObject({ ok: false });
    expect(parseTaskExposureLookupRequest({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: Array.from({ length: TASK_EXPOSURE_LOOKUP_MAX + 1 }, (_, i) => sha256(String(i))),
    })).toMatchObject({ ok: false });
  });
});

describe("canonical logical-task identity — dual recording (#4)", () => {
  it("records rendered-prompt AND canonical-raw as separate rows for stamped traffic", () => {
    const db = makeDb();
    const rendered = "SYSTEM: you are Hugin.\n\nTASK: Implement the exposure registry dual-identity feature.";
    const canonicalDigest = sha256("Implement the exposure registry dual-identity feature.");
    recordTaskExposure({
      taskText: rendered,
      lane: "delegate",
      modelId: "mellum",
      harnessId: "delegate-local",
      canonicalFingerprintSha256: canonicalDigest,
      eventKey: "stamped-1",
      ts: "2026-07-14T20:01:00.000Z",
    }, db);

    const renderedFp = taskTextFingerprint(rendered).sha256;
    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [renderedFp],
      canonical: [{ fingerprint_sha256: canonicalDigest }],
    }, db, "2026-07-14T20:02:00.000Z");

    expect(response.results).toHaveLength(2);
    expect(response.results[0]).toMatchObject({
      fingerprint_sha256: renderedFp,
      identity_kind: "rendered-prompt",
      seen: true,
    });
    expect(response.results[1]).toMatchObject({
      fingerprint_sha256: canonicalDigest,
      identity_kind: "canonical-raw",
      seen: true,
      lanes: ["delegate"],
      model_ids: ["mellum"],
      harness_ids: ["delegate-local"],
    });
    // Two physically separate rows, not one row wearing two hats.
    const rowCount = (db.prepare(`SELECT COUNT(*) AS n FROM task_exposure_events`).get() as { n: number }).n;
    expect(rowCount).toBe(2);
  });

  it("finds a context-wrapped Hugin task by its canonical identity even though the rendered prompt differs", () => {
    const db = makeDb();
    // The rendered prompt Hugin's context/system wrapping produced — NOT what raw_fingerprint hashes.
    const wrappedPrompt = "You are operating under Hugin's nightly harness.\n\n---\nSummarize the incident.\n---\nRespond in one paragraph.";
    const rawLogicalTask = "Summarize the incident.";
    const canonicalDigest = taskTextFingerprint(rawLogicalTask).sha256;
    expect(taskTextFingerprint(wrappedPrompt).sha256).not.toBe(canonicalDigest); // genuinely different bytes

    recordTaskExposure({
      taskText: wrappedPrompt,
      lane: "delegate",
      modelId: "mellum",
      harnessId: "delegate-local",
      canonicalFingerprintSha256: canonicalDigest,
    }, db);

    // A caller who only ever sees the raw logical task (never the rendered/wrapped form) can still
    // prove exposure — this is the whole point of AC1.
    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [],
      canonical: [{
        fingerprint_sha256: canonicalDigest,
        exact_bytes: { encoding: "utf-8", byte_length: Buffer.byteLength(rawLogicalTask, "utf8"), text: rawLogicalTask },
      }],
    }, db);
    expect(response.results[0]).toMatchObject({ seen: true, identity_kind: "canonical-raw", unseen_claim_supported: true });

    // The RENDERED fingerprint of the raw logical task (as if it had been sent unwrapped) was never
    // recorded — confirms the two identities are genuinely independent lookups, not aliases.
    const rawAsRenderedFp = taskTextFingerprint(rawLogicalTask).sha256;
    const rendered = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [rawAsRenderedFp],
    }, db);
    expect(rendered.results[0]).toMatchObject({ seen: false });
  });

  it("never persists raw task content for either identity — only their digests", () => {
    const db = makeDb();
    const marker = "RAW_TASK_MUST_NOT_LAND_4";
    const canonicalMarker = "CANONICAL_RAW_MUST_NOT_LAND_4";
    recordTaskExposure({
      taskText: marker,
      lane: "delegate",
      canonicalFingerprintSha256: sha256(canonicalMarker),
    }, db);
    const rows = db.prepare(`SELECT * FROM task_exposure_events`).all() as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toContain(marker);
      expect(JSON.stringify(row)).not.toContain(canonicalMarker);
      expect(Object.keys(row)).not.toContain("prompt");
      expect(Object.keys(row)).not.toContain("task_text");
      expect(Object.keys(row)).not.toContain("raw_text");
    }
  });
});

describe("canonical lookup: recomputation vs label, never a bare-label negative claim (#4 AC2/AC3)", () => {
  it("recomputes and accepts Grimnir's normative bc8cf09 raw-fingerprint vectors", () => {
    expect(RAW_FINGERPRINT_VECTORS.length).toBeGreaterThanOrEqual(2);
    for (const vector of RAW_FINGERPRINT_VECTORS) {
      expect(taskTextFingerprint(vector.input_text)).toEqual({
        version: TASK_FINGERPRINT_VERSION,
        sha256: vector.expected_sha256,
      });
      const parsed = parseTaskExposureLookupRequest({
        fingerprint_version: TASK_FINGERPRINT_VERSION,
        fingerprints: [],
        canonical: [{
          fingerprint_sha256: vector.expected_sha256,
          exact_bytes: {
            encoding: "utf-8",
            byte_length: Buffer.byteLength(vector.input_text, "utf8"),
            text: vector.input_text,
          },
        }],
      });
      expect(parsed).toMatchObject({ ok: true });
    }
  });

  it("rejects a byte_length that does not match the exact UTF-8 length of the supplied text", () => {
    const vector = RAW_FINGERPRINT_VECTORS[0]!;
    const parsed = parseTaskExposureLookupRequest({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [],
      canonical: [{
        fingerprint_sha256: vector.expected_sha256,
        exact_bytes: {
          encoding: "utf-8",
          byte_length: Buffer.byteLength(vector.input_text, "utf8") + 1, // wrong on purpose
          text: vector.input_text,
        },
      }],
    });
    expect(parsed).toMatchObject({ ok: false, param: "canonical" });
    if (!parsed.ok) expect(parsed.message).toMatch(/byte_length/);
  });

  it("rejects a mismatched byte vector: a label that does not match the recomputed digest", () => {
    const vector = RAW_FINGERPRINT_VECTORS[0]!;
    const parsed = parseTaskExposureLookupRequest({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [],
      canonical: [{
        fingerprint_sha256: sha256("this is not the digest of the supplied bytes"),
        exact_bytes: {
          encoding: "utf-8",
          byte_length: Buffer.byteLength(vector.input_text, "utf8"),
          text: vector.input_text,
        },
      }],
    });
    expect(parsed).toMatchObject({ ok: false, param: "canonical" });
    if (!parsed.ok) expect(parsed.message).toMatch(/recomputed/);
  });

  it("a bare canonical label may report positive seen evidence but never supports an unseen claim", () => {
    const db = makeDb();
    const vector = RAW_FINGERPRINT_VECTORS[0]!;
    recordTaskExposure({
      taskText: "some rendered prompt text",
      lane: "code-loop",
      canonicalFingerprintSha256: vector.expected_sha256,
    }, db);

    const seenByLabel = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [],
      canonical: [{ fingerprint_sha256: vector.expected_sha256 }],
    }, db);
    expect(seenByLabel.results[0]).toMatchObject({ seen: true, unseen_claim_supported: false });

    const neverSeenByLabel = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [],
      canonical: [{ fingerprint_sha256: sha256("genuinely never recorded anywhere") }],
    }, db);
    // Fails closed: a bare label reporting seen:false is NOT trustworthy freshness evidence.
    expect(neverSeenByLabel.results[0]).toMatchObject({ seen: false, unseen_claim_supported: false });
  });
});

describe("fail-closed negative claims + structural disclosures (#4 AC3/AC4/AC6)", () => {
  it("degrades unseen_claim_supported to false (never seen itself) when live capture is unhealthy", () => {
    const db = makeDb("2026-07-14T20:00:00.000Z");
    db.prepare(`INSERT INTO task_exposure_meta (key, value) VALUES (?, ?)`).run(
      "first_live_capture_gap_at",
      "2026-07-14T20:05:00.000Z"
    );
    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [sha256("anything")],
    }, db, "2026-07-14T20:06:00.000Z");
    expect(response.coverage.coverage_complete).toBe(false);
    expect(response.results[0]).toMatchObject({ seen: false, unseen_claim_supported: false });
  });

  it("discloses the direct-loopback exclusion and exact-match-only contracts on every response", () => {
    const db = makeDb();
    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [sha256("x")],
    }, db);
    expect(response.coverage.direct_loopback_traffic).toEqual(DIRECT_LOOPBACK_TRAFFIC_DISCLOSURE);
    expect(response.coverage.direct_loopback_traffic.captured).toBe(false);
    expect(response.coverage.exact_match_semantics).toEqual(EXACT_MATCH_SEMANTICS_DISCLOSURE);
    expect(response.coverage.exact_match_semantics.contamination_proof).toBe(false);
  });
});

describe("legacy row disclosure (#4 AC7)", () => {
  it("finds pre-discriminator backfilled rows via a rendered-prompt query and flags them inexact", () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE owner_request_log (
        id INTEGER PRIMARY KEY, ts TEXT NOT NULL, route TEXT NOT NULL, messages_json TEXT NOT NULL
      );
      CREATE TABLE delegations (
        id TEXT PRIMARY KEY, ts TEXT NOT NULL, source TEXT, model_id TEXT NOT NULL, prompt_excerpt TEXT
      );
    `);
    db.prepare(`INSERT INTO owner_request_log VALUES (?, ?, ?, ?)`).run(
      1, "2026-07-10T10:00:00.000Z", "mcp",
      JSON.stringify([{ role: "user", content: "legacy historical owner task" }])
    );
    backfillTaskExposures(db, "2026-07-14T20:04:00.000Z");

    const legacyRow = db.prepare(
      `SELECT identity_kind, coverage_epoch_id FROM task_exposure_events WHERE event_key LIKE 'backfill:%'`
    ).get() as { identity_kind: string; coverage_epoch_id: string };
    expect(legacyRow.identity_kind).toBe("legacy-inexact");
    expect(legacyRow.coverage_epoch_id).toBe("legacy-pre-epoch");

    const fp = taskTextFingerprint("legacy historical owner task").sha256;
    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [fp],
    }, db, "2026-07-14T20:06:00.000Z");
    expect(response.results[0]).toMatchObject({ seen: true, includes_legacy_inexact: true });

    // A canonical-raw query must NOT match a legacy rendered-prompt-shaped row — different domains.
    const canonicalMiss = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [],
      canonical: [{ fingerprint_sha256: fp }],
    }, db, "2026-07-14T20:06:00.000Z");
    expect(canonicalMiss.results[0]).toMatchObject({ seen: false });
  });

  it("migrates a pre-#4 database in place and discloses its existing rows as legacy-inexact", () => {
    // Simulate a DB created by the ORIGINAL #257 schema (no identity_kind/coverage_epoch_id at all).
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE task_exposure_events (
        event_key          TEXT PRIMARY KEY,
        ts                 TEXT NOT NULL,
        fingerprint_version TEXT NOT NULL,
        fingerprint_sha256 TEXT NOT NULL,
        lane               TEXT NOT NULL,
        model_id           TEXT,
        harness_id         TEXT
      );
      CREATE TABLE task_exposure_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const preMigrationFp = taskTextFingerprint("pre-existing #257-era row").sha256;
    db.prepare(
      `INSERT INTO task_exposure_events (event_key, ts, fingerprint_version, fingerprint_sha256, lane, model_id, harness_id)
       VALUES ('pre-migration-1', '2026-07-01T00:00:00.000Z', ?, ?, 'delegate', 'mellum', 'delegate-local')`
    ).run(TASK_FINGERPRINT_VERSION, preMigrationFp);

    ensureTaskExposureSchema(db, "2026-07-14T20:00:00.000Z");

    const migratedRow = db.prepare(
      `SELECT identity_kind, coverage_epoch_id FROM task_exposure_events WHERE event_key = 'pre-migration-1'`
    ).get() as { identity_kind: string; coverage_epoch_id: string };
    expect(migratedRow).toEqual({ identity_kind: "legacy-inexact", coverage_epoch_id: "legacy-pre-epoch" });

    const response = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [preMigrationFp],
    }, db, "2026-07-14T20:01:00.000Z");
    expect(response.results[0]).toMatchObject({ seen: true, includes_legacy_inexact: true });
  });
});

describe("coverage-epoch behavior across a simulated restart (#4)", () => {
  it("boots a single epoch with no gap, then mints a fresh epoch with a measured gap on restart", () => {
    const db = makeDb("2026-07-14T20:00:00.000Z");
    const bootEpochs = listTaskExposureCoverageEpochs(db);
    expect(bootEpochs).toHaveLength(1);
    expect(bootEpochs[0]).toMatchObject({ previousEpochId: null, previousEpochLastSeenAt: null, gapMs: null });

    const beforeRestart = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [sha256("x")],
    }, db, "2026-07-14T20:00:30.000Z");
    expect(beforeRestart.coverage.restart_count).toBe(0);
    expect(beforeRestart.coverage.total_restart_gap_ms).toBe(0);
    const firstEpochId = beforeRestart.coverage.coverage_epoch_id;

    recordTaskExposure({
      taskText: "last thing recorded before the restart",
      lane: "delegate",
      ts: "2026-07-14T20:01:00.000Z",
    }, db);

    // A genuine gateway restart: initializeTaskExposureRegistry, not another ensureSchema-only call.
    initializeTaskExposureRegistry(db, "2026-07-14T20:10:00.000Z");

    const epochsAfterRestart = listTaskExposureCoverageEpochs(db);
    expect(epochsAfterRestart).toHaveLength(2);
    expect(epochsAfterRestart[1]).toMatchObject({
      previousEpochId: firstEpochId,
      previousEpochLastSeenAt: "2026-07-14T20:01:00.000Z",
      // 20:10:00 - 20:01:00 = 9 minutes.
      gapMs: 9 * 60 * 1000,
    });

    const afterRestart = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [sha256("x")],
    }, db, "2026-07-14T20:10:30.000Z");
    expect(afterRestart.coverage.coverage_epoch_id).not.toBe(firstEpochId);
    expect(afterRestart.coverage.coverage_epoch_id).toBe(epochsAfterRestart[1]!.epochId);
    expect(afterRestart.coverage.restart_count).toBe(1);
    expect(afterRestart.coverage.total_restart_gap_ms).toBe(9 * 60 * 1000);
  });

  it("does not rotate an epoch on an ordinary (non-restart) ensureTaskExposureSchema call", () => {
    const db = makeDb("2026-07-14T20:00:00.000Z");
    const before = listTaskExposureCoverageEpochs(db);
    recordTaskExposure({ taskText: "ordinary live write", lane: "chat" }, db);
    ensureTaskExposureSchema(db); // no-op past the first call within one process (initialized WeakSet)
    const after = listTaskExposureCoverageEpochs(db);
    expect(after).toEqual(before);
  });
});
