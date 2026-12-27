import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { getDb, initDb } from "../src/db.js";
import { AdmissionController } from "../src/homeserver/admission.js";
import {
  DEFAULT_DELEGATE_JOB_LIMITS,
  DelegateJobQueue,
  getDelegateJob,
  type DelegateJobErrorCode,
  type DelegateJobLimits,
  type DelegateJobRunner,
} from "../src/homeserver/delegate-jobs.js";
import { createLearningTaskGatewayEcho, parseHuginRequestStamp } from "../src/homeserver/learning-task-contract.js";

/** INFER-63: queue order, waiting and stop rules, against a real admission controller. */

const fixture = JSON.parse(readFileSync(new URL("./fixtures/hugin-learning-task-request-v1.json", import.meta.url), "utf8"));
const open: DelegateJobQueue[] = [];

function queue(limits: Partial<DelegateJobLimits> = {}): DelegateJobQueue {
  const q = new DelegateJobQueue({ ...DEFAULT_DELEGATE_JOB_LIMITS, ...limits });
  open.push(q);
  return q;
}

function admission(principalId: string) {
  const stamp = parseHuginRequestStamp({
    ...fixture.learningTaskStamp,
    task_instance_id: `task-${randomUUID()}`,
    idempotency_key: `opaque:${randomUUID()}`,
    request_id: `opaque:${randomUUID()}`,
    expected_transport_principal_id: principalId,
  });
  return {
    principalId, clientId: stamp.client_id, taskInstanceId: stamp.task_instance_id, attemptId: stamp.attempt_id,
    requestId: stamp.request_id, idempotencyKey: stamp.idempotency_key, requestFingerprint: `sha256:${"a".repeat(64)}`,
    surface: "delegate" as const,
    gatewayEcho: createLearningTaskGatewayEcho(stamp, {
      authenticatedPrincipalId: principalId, authentication: "gateway-owner-auth",
      gatewayRequestId: `opaque:${randomUUID()}`, admissionId: `opaque:${randomUUID()}`, admittedAt: new Date(),
    }),
  };
}

const controller = (over = {}) => new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 20, retryAfterAtCapSeconds: 1, ...over });

function submit(q: DelegateJobQueue, c: AdmissionController, log: string[], name: string, over: Partial<DelegateJobRunner> = {}, principal = "p") {
  const abandoned: DelegateJobErrorCode[] = [];
  const out = q.submit(admission(principal), { keyHash: null, creditsReserved: 0, quota: { alias: principal, eventId: "e", reservedDaily: 0, day: "2026-12-27" } }, () => ({
    authorized: () => true,
    acquire: (signal) => c.acquire({ lane: "owner", requestedModel: null, keyMaxParallel: 4, keyInflight: 0, keyId: principal, internalRetry: true }, signal),
    execute: async (release) => {
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`end ${name}`);
      release();
      return { ok: true, outcome: { name }, usage: { quotaTokens: 0, creditTokens: 0 } };
    },
    abandoned: (code) => { abandoned.push(code); },
    ...over,
  }));
  if (out.kind !== "accepted") throw new Error(out.kind);
  return { id: out.job.jobId, abandoned, view: () => getDelegateJob(principal, out.job.jobId)! };
}

beforeAll(() => { initDb(join(mkdtempSync(join(tmpdir(), "delegate-queue-")), "t.db")); });
afterEach(async () => { await Promise.all(open.splice(0).map((q) => q.close())); });

describe("DelegateJobQueue", () => {
  it("runs one principal's jobs in order and lets only the oldest compete for the slot", async () => {
    const q = queue();
    const c = controller();
    const log: string[] = [];
    const hold = await c.acquire({ lane: "owner", requestedModel: null, keyMaxParallel: 4, keyInflight: 0, keyId: "interactive" });
    const jobs = ["a", "b", "c"].map((n) => submit(q, c, log, n));
    await new Promise((r) => setTimeout(r, 10));
    expect(c.snapshot().ownerQueued).toBe(1);
    // Past the ordinary owner queue bound: the oldest job keeps its turn.
    await new Promise((r) => setTimeout(r, 60));
    hold();
    await q.idle();
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    expect(jobs.map((j) => j.view().state)).toEqual(["completed", "completed", "completed"]);
  });

  it("starts the next job at once when there is a second slot", async () => {
    const q = queue();
    const c = controller({ maxInflight: 2 });
    const log: string[] = [];
    submit(q, c, log, "a");
    submit(q, c, log, "b");
    await q.idle();
    expect(log.slice(0, 2)).toEqual(["start a", "start b"]);
  });

  it("does not block a maintenance drain, and resumes when the window ends", async () => {
    const q = queue();
    const c = controller();
    c.setMaintenanceMode(true, undefined, "exclusive");
    const log: string[] = [];
    const job = submit(q, c, log, "a");
    await new Promise((r) => setTimeout(r, 50));
    expect(c.drainSnapshot()).toEqual({ inflight: 0, ownerQueued: 0 });
    expect(job.view().state).toBe("queued");
    c.setMaintenanceMode(false);
    await q.idle();
    expect(job.view().state).toBe("completed");
  });

  it("fails a job that waited past the queue limit without running it", async () => {
    const q = queue({ queueMaxMs: 60 });
    const c = controller();
    const hold = await c.acquire({ lane: "owner", requestedModel: null, keyMaxParallel: 4, keyInflight: 0, keyId: "x" });
    const log: string[] = [];
    const job = submit(q, c, log, "a");
    await q.idle();
    hold();
    expect(log).toEqual([]);
    expect(job.abandoned).toEqual(["queue_timeout"]);
    const view = job.view();
    expect(view).toMatchObject({ state: "failed", error: { code: "queue_timeout" }, inferenceMayHaveStarted: false, timing: { executionMs: null } });
    expect(view.timing.queueWaitMs).toBeGreaterThanOrEqual(55);
    expect(c.occupancy().rejections.total).toBe(0);
  });

  it("caps active jobs per principal and for the gateway", async () => {
    const q = queue({ maxActivePerPrincipal: 1, maxActive: 2 });
    const c = controller();
    submit(q, c, [], "a", {}, "p1");
    expect(q.capacityRefusal("p1")).toBe("job_key_limit");
    expect(q.capacityRefusal("p2")).toBeNull();
    submit(q, c, [], "b", {}, "p2");
    expect(q.capacityRefusal("p3")).toBe("job_gateway_limit");
    await q.idle();
    expect(q.capacityRefusal("p1")).toBeNull();
  });

  it("on close ends queued jobs, lets the running one finish, and takes no more", async () => {
    const q = queue();
    const c = controller();
    const log: string[] = [];
    const a = submit(q, c, log, "a");
    const b = submit(q, c, log, "b");
    await new Promise((r) => setTimeout(r, 1));
    await q.close();
    expect(a.view().state).toBe("completed");
    expect(b.view()).toMatchObject({ state: "failed", error: { code: "interrupted" }, inferenceMayHaveStarted: false });
    expect(b.abandoned).toEqual(["interrupted"]);
    expect(q.capacityRefusal("p")).toBe("closing");
    expect(c.snapshot().inflight).toBe(0);
  });

  it("keeps an outcome it could not store, and stores it at the next sweep", async () => {
    const q = queue({ maxActivePerPrincipal: 1 });
    getDb().exec("CREATE TRIGGER broken BEFORE UPDATE OF state ON delegate_jobs WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'disk'); END");
    let job: ReturnType<typeof submit>;
    try {
      job = submit(q, controller(), [], "a");
      await q.idle();
      q.sweep();
      expect(job.view().state).toBe("running");
      expect(q.capacityRefusal("p")).toBe("job_key_limit");
    } finally {
      getDb().exec("DROP TRIGGER broken");
    }
    q.sweep();
    expect(job.view()).toMatchObject({ state: "completed", result: { name: "a" } });
    expect(q.capacityRefusal("p")).toBeNull();
  });

  it("tries only once per sweep while another process holds the database lock", async () => {
    const q = queue();
    const c = controller({ maxInflight: 3 });
    const db = getDb();
    const timeout = db.pragma("busy_timeout", { simple: true }) as number;
    const other = new Database(db.name);
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const jobs = ["a", "b", "c"].map((name) => submit(q, c, [], name, {
      execute: async (release) => {
        await gate;
        release();
        return { ok: true, outcome: { name }, usage: { quotaTokens: 0, creditTokens: 0 } };
      },
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(jobs.map((j) => j.view().state)).toEqual(["running", "running", "running"]);
    db.pragma("busy_timeout = 600");
    try {
      other.exec("BEGIN IMMEDIATE");
      finish();
      await q.idle();
      const startedAt = Date.now();
      q.sweep();
      expect(Date.now() - startedAt).toBeLessThan(1150);
      expect(jobs.map((j) => j.view().state)).toEqual(["running", "running", "running"]);
    } finally {
      if (other.inTransaction) other.exec("ROLLBACK");
      other.close();
      db.pragma(`busy_timeout = ${timeout}`);
    }
    q.sweep();
    expect(jobs.map((j) => j.view().state)).toEqual(["completed", "completed", "completed"]);
  });

  it("leaves no receipt when the job cannot be set up", async () => {
    const q = queue();
    const request = admission("p-setup");
    const reservation = { keyHash: null, creditsReserved: 0, quota: { alias: "p-setup", eventId: "e", reservedDaily: 0, day: "2026-12-27" } };
    expect(() => q.submit(request, reservation, () => { throw new Error("setup"); })).toThrow("setup");
    expect(q.activeCount()).toBe(0);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM delegate_jobs WHERE principal_id = 'p-setup'").get()).toEqual({ n: 0 });
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM learning_task_admissions WHERE principal_id = 'p-setup'").get()).toEqual({ n: 0 });
  });

  it("does not spin when the owner queue has no waiting time", async () => {
    const q = queue({ queueMaxMs: 350 });
    const c = controller({ ownerQueueMaxMs: 0 });
    const hold = await c.acquire({ lane: "owner", requestedModel: null, keyMaxParallel: 4, keyInflight: 0, keyId: "x" });
    let asked = 0;
    submit(q, c, [], "a", {
      acquire: (signal) => {
        asked++;
        return c.acquire({ lane: "owner", requestedModel: null, keyMaxParallel: 4, keyInflight: 0, keyId: "p", internalRetry: true }, signal);
      },
    });
    await q.idle();
    hold();
    expect(asked).toBeGreaterThan(1);
    expect(asked).toBeLessThan(8);
  });

  it("treats a failed key lookup as not authorized and a thrown run as a possible inference", async () => {
    const q = queue();
    const c = controller();
    const blocked = submit(q, c, [], "a", { authorized: () => { throw new Error("db"); } });
    const broken = submit(q, c, [], "b", { execute: async (release) => { release(); throw new Error("boom"); } });
    await q.idle();
    expect(blocked.view()).toMatchObject({ error: { code: "credential_not_authorized" }, inferenceMayHaveStarted: false });
    expect(broken.view()).toMatchObject({ state: "failed", error: { code: "internal_error" }, inferenceMayHaveStarted: true });
  });
});
