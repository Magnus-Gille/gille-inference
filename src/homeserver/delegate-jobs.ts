import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getDb } from "../db.js";
import { AdmissionCancelled, AdmissionRejected } from "./admission.js";
import { reconcileCredits } from "./keystore.js";
import {
  claimLearningTaskAdmission,
  ensureLearningTaskAdmissionSchema,
  type LearningTaskAdmission,
  type LearningTaskAdmissionClaim,
} from "./learning-task-admission-store.js";
import type { LearningTaskGatewayEcho } from "./learning-task-contract.js";
import { recordUsage, type QuotaReservation } from "./quota.js";
import { runOutsideTrace } from "./tracing.js";

/**
 * INFER-63: durable admit-then-queue jobs for stamped `/delegate` work.
 *
 * The receipt (LearningTask admission + job row) is committed in ONE transaction before the caller
 * gets its 202, and before any queue wait, model load or inference. The job then waits for the
 * ordinary owner GPU slot in this module, not in the AdmissionController's own short owner queue.
 *
 * What is durable and what is not:
 *  - The job row is metadata plus, once finished, the outcome JSON (owner content) for
 *    `resultTtlMs`. The PROMPT is never persisted. A job that was queued or running when the
 *    gateway stopped therefore ends as `failed`/`interrupted`; it is never run again by itself.
 *  - `inferenceMayHaveStarted` is conservative: false means no model call was made for the job.
 */

export type DelegateJobState = "queued" | "running" | "completed" | "failed";

/** Closed, content-blind reasons for a job that ended without a delegation outcome. */
export type DelegateJobErrorCode =
  | "queue_timeout"
  | "credential_not_authorized"
  | "interrupted"
  | "memory_refused"
  | "internal_error";

const ERROR_MESSAGES: Record<DelegateJobErrorCode, string> = {
  queue_timeout: "The job waited longer than the gateway's queue limit for a model slot and was not run.",
  credential_not_authorized: "The key that submitted the job was no longer authorized when its turn came; it was not run.",
  interrupted: "The gateway stopped before the job finished; its outcome is not available.",
  memory_refused: "Host-memory admission refused the model start for this job.",
  internal_error: "The gateway failed while running the job; its outcome is not available.",
};

export interface DelegateJobLimits {
  /** Queued + running jobs per authenticated principal. */
  maxActivePerPrincipal: number;
  /** Queued + running jobs in the gateway; each holds its request (≤ 4 MiB) in memory. */
  maxActive: number;
  /** A job that has not got a slot after this long fails with `queue_timeout`. */
  queueMaxMs: number;
  /** How long a finished job's outcome can be fetched. */
  resultTtlMs: number;
}

export const DEFAULT_DELEGATE_JOB_LIMITS: Readonly<DelegateJobLimits> = Object.freeze({
  maxActivePerPrincipal: 16,
  maxActive: 32,
  queueMaxMs: 15 * 60_000,
  resultTtlMs: 24 * 60 * 60_000,
});

const SWEEP_INTERVAL_MS = 60_000;
const SHUTDOWN_DRAIN_MS = 10_000;
/** Bounds on the pause before asking for a slot again after a refusal (e.g. maintenance). */
const RETRY_MIN_MS = 100;
const RETRY_MAX_MS = 2_000;

export type DelegateJobRunResult =
  | { ok: true; outcome: Record<string, unknown> }
  | { ok: false; code: "memory_refused" | "internal_error"; inferenceMayHaveStarted: boolean };

/**
 * The gateway's side of one job. It must not close over the submitting request: a job outlives it,
 * and the request holds the caller's bearer token.
 */
export interface DelegateJobRunner {
  /** Is the submitting key still allowed to run this job? A throw counts as no. */
  authorized(): boolean;
  /** Ask for a GPU slot; resolves with its release. */
  acquire(signal: AbortSignal): Promise<() => void>;
  /** Run the delegation on the granted slot. Owns the release and all credit/quota settlement. */
  execute(release: () => void, queueWaitMs: number): Promise<DelegateJobRunResult>;
  /** The job ends without a slot: refund its reservations. */
  abandon(code: DelegateJobErrorCode, queueWaitMs: number): void;
}

/** Enough of the reservations to refund them after a restart, when no in-memory handle is left. */
export interface DelegateJobReservation {
  keyHash: string | null;
  creditsReserved: number;
  quota: QuotaReservation;
}

export interface DelegateJobTiming {
  acceptedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Receipt to GPU slot. For a job that never got a slot: receipt to its end. */
  queueWaitMs: number | null;
  /** GPU slot to the end: memory admission, inference, verification and any fallback call. */
  executionMs: number | null;
  /** The local model call of the outcome; null when it reported none. Includes any model load. */
  inferenceMs: number | null;
  /** Always null today: the gateway cannot see load time apart from the model call. */
  modelLoadMs: null;
  modelLoadIncludedIn: "inferenceMs";
  /** Receipt to the end. */
  totalMs: number | null;
}

export interface DelegateJobView {
  jobId: string;
  state: DelegateJobState;
  statusPath: string;
  inferenceMayHaveStarted: boolean;
  timing: DelegateJobTiming;
  error: { code: DelegateJobErrorCode; message: string } | null;
  /** The same body a synchronous `POST /delegate` returns with 200. */
  result: Record<string, unknown> | null;
  resultExpiresAt: string | null;
  resultExpired: boolean;
  learningTaskGatewayEcho: LearningTaskGatewayEcho;
}

interface JobRow {
  id: string;
  admission_record_id: string;
  principal_id: string;
  state: DelegateJobState;
  error_code: DelegateJobErrorCode | null;
  inference_may_have_started: number;
  accepted_at_ms: number;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  inference_ms: number | null;
  result_json: string | null;
  result_expires_at_ms: number | null;
  key_hash: string | null;
  credits_reserved: number;
  quota_day: string;
  quota_reserved_daily: number;
  gateway_echo_json: string;
}

const initialized = new WeakSet<Database.Database>();

function ensureSchema(db: Database.Database): void {
  if (initialized.has(db)) return;
  ensureLearningTaskAdmissionSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS delegate_jobs (
      id                         TEXT PRIMARY KEY,
      admission_record_id        TEXT NOT NULL UNIQUE,
      principal_id               TEXT NOT NULL,
      state                      TEXT NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'failed')),
      error_code                 TEXT,
      inference_may_have_started INTEGER NOT NULL DEFAULT 0,
      accepted_at_ms             INTEGER NOT NULL,
      started_at_ms              INTEGER,
      finished_at_ms             INTEGER,
      inference_ms               INTEGER,
      result_json                TEXT,
      result_expires_at_ms       INTEGER,
      key_hash                   TEXT,
      credits_reserved           INTEGER NOT NULL DEFAULT 0,
      quota_day                  TEXT NOT NULL,
      quota_reserved_daily       INTEGER NOT NULL,
      gateway_echo_json          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_delegate_jobs_state ON delegate_jobs(state);
  `);
  initialized.add(db);
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function toView(row: JobRow, now: number): DelegateJobView {
  const expired = row.state === "completed"
    && (row.result_json === null || (row.result_expires_at_ms !== null && row.result_expires_at_ms <= now));
  return {
    jobId: row.id,
    state: row.state,
    statusPath: `/delegate/jobs/${row.id}`,
    inferenceMayHaveStarted: row.inference_may_have_started === 1,
    timing: {
      acceptedAt: iso(row.accepted_at_ms)!,
      startedAt: iso(row.started_at_ms),
      finishedAt: iso(row.finished_at_ms),
      queueWaitMs: row.started_at_ms !== null ? row.started_at_ms - row.accepted_at_ms
        : row.finished_at_ms !== null ? row.finished_at_ms - row.accepted_at_ms : null,
      executionMs: row.started_at_ms !== null && row.finished_at_ms !== null ? row.finished_at_ms - row.started_at_ms : null,
      inferenceMs: row.inference_ms,
      modelLoadMs: null,
      modelLoadIncludedIn: "inferenceMs",
      totalMs: row.finished_at_ms !== null ? row.finished_at_ms - row.accepted_at_ms : null,
    },
    error: row.error_code === null ? null : { code: row.error_code, message: ERROR_MESSAGES[row.error_code] },
    result: expired || row.result_json === null ? null : JSON.parse(row.result_json) as Record<string, unknown>,
    resultExpiresAt: iso(row.result_expires_at_ms),
    resultExpired: expired,
    learningTaskGatewayEcho: JSON.parse(row.gateway_echo_json) as LearningTaskGatewayEcho,
  };
}

/** The caller's own job, or null. Another principal's job is indistinguishable from a missing one. */
export function getDelegateJob(principalId: string, id: string, db: Database.Database = getDb(), now = Date.now()): DelegateJobView | null {
  ensureSchema(db);
  const row = db.prepare(`SELECT * FROM delegate_jobs WHERE id = ? AND principal_id = ?`).get(id, principalId) as JobRow | undefined;
  return row === undefined ? null : toView(row, now);
}

/** The job created with an admission, or null when that admission came from a synchronous call. */
export function getDelegateJobByAdmission(admissionRecordId: string, db: Database.Database = getDb(), now = Date.now()): DelegateJobView | null {
  ensureSchema(db);
  const row = db.prepare(`SELECT * FROM delegate_jobs WHERE admission_record_id = ?`).get(admissionRecordId) as JobRow | undefined;
  return row === undefined ? null : toView(row, now);
}

function measuredInferenceMs(outcome: Record<string, unknown>): number | null {
  const metrics = outcome["metrics"];
  const latency = typeof metrics === "object" && metrics !== null ? (metrics as Record<string, unknown>)["latencyMs"] : null;
  return typeof latency === "number" && Number.isFinite(latency) ? Math.round(latency) : null;
}

export type DelegateJobSubmission =
  | { kind: "accepted"; job: DelegateJobView }
  | Exclude<LearningTaskAdmissionClaim, { kind: "claimed" }>;

interface LiveJob {
  id: string;
  principalId: string;
  acceptedAtMs: number;
  runner: DelegateJobRunner;
}

/** The jobs of ONE gateway instance. */
export class DelegateJobQueue {
  private readonly waiting = new Map<string, LiveJob[]>();
  private readonly pumps = new Set<string>();
  private readonly work = new Set<Promise<void>>();
  private readonly active = new Map<string, number>();
  private readonly closing = new AbortController();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(readonly limits: DelegateJobLimits = { ...DEFAULT_DELEGATE_JOB_LIMITS }) {
    this.sweepTimer = setInterval(() => {
      try {
        this.sweep();
      } catch {
        console.warn("delegate job: result sweep failed", { reason: "internal_error" });
      }
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  /**
   * End the jobs a previous process left behind and refund their reservations. Call it once this
   * instance owns the port, so that a second gateway that fails to bind cannot end live jobs.
   */
  recover(): number {
    const db = getDb();
    ensureSchema(db);
    const orphans = db.prepare(`SELECT * FROM delegate_jobs WHERE state IN ('queued', 'running')`).all() as JobRow[];
    let ended = 0;
    for (const row of orphans) {
      // State change and refund commit together: a crash here can neither lose nor repeat a refund.
      db.transaction(() => {
        if (!this.settle(row.id, { state: "failed", code: "interrupted" })) return;
        ended++;
        if (row.key_hash !== null && row.credits_reserved > 0) reconcileCredits(row.key_hash, row.credits_reserved, 0);
        // The in-memory minute window did not survive the restart; only the daily counter did.
        recordUsage(row.principal_id, 0, Date.now(), {
          alias: row.principal_id, eventId: "", reservedDaily: row.quota_reserved_daily, day: row.quota_day,
        });
      }).immediate();
    }
    this.sweep();
    return ended;
  }

  /** Which cap a new job would exceed, if any. Checked before anything is reserved or claimed. */
  capacityRefusal(principalId: string): "job_key_limit" | "job_gateway_limit" | "closing" | null {
    if (this.closing.signal.aborted) return "closing";
    if ((this.active.get(principalId) ?? 0) >= this.limits.maxActivePerPrincipal) return "job_key_limit";
    return this.activeCount() >= this.limits.maxActive ? "job_gateway_limit" : null;
  }

  activeCount(): number {
    let total = 0;
    for (const n of this.active.values()) total += n;
    return total;
  }

  /** Content-blind list of queued and running jobs for the admin admission view. */
  activeJobs(): Array<{ id: string; state: string; createdAt: string; startedAt: string | null }> {
    const db = getDb();
    ensureSchema(db);
    const rows = db.prepare(
      `SELECT id, state, accepted_at_ms, started_at_ms FROM delegate_jobs
        WHERE state IN ('queued', 'running') ORDER BY accepted_at_ms, rowid LIMIT ?`,
    ).all(this.limits.maxActive) as Array<Pick<JobRow, "id" | "state" | "accepted_at_ms" | "started_at_ms">>;
    return rows.map((r) => ({ id: r.id, state: r.state, createdAt: iso(r.accepted_at_ms)!, startedAt: iso(r.started_at_ms) }));
  }

  /**
   * Commit the receipt and queue the job. Anything but `accepted` changed nothing: the caller must
   * release the reservations it made.
   */
  submit(
    admission: Omit<LearningTaskAdmission, "admissionRecordId">,
    reservation: DelegateJobReservation,
    /** Called once, after the receipt is committed. */
    createRunner: (admission: LearningTaskAdmission) => DelegateJobRunner,
  ): DelegateJobSubmission {
    const db = getDb();
    ensureSchema(db);
    const id = randomUUID();
    const acceptedAtMs = Date.now();
    const committed = db.transaction((): LearningTaskAdmissionClaim => {
      const claim = claimLearningTaskAdmission(admission, db);
      if (claim.kind !== "claimed") return claim;
      db.prepare(`
        INSERT INTO delegate_jobs (
          id, admission_record_id, principal_id, state, accepted_at_ms,
          key_hash, credits_reserved, quota_day, quota_reserved_daily, gateway_echo_json
        ) VALUES (
          @id, @admissionRecordId, @principalId, 'queued', @acceptedAtMs,
          @keyHash, @creditsReserved, @quotaDay, @quotaReservedDaily, @echo
        )
      `).run({
        id,
        admissionRecordId: claim.record.admissionRecordId,
        principalId: admission.principalId,
        acceptedAtMs,
        keyHash: reservation.keyHash,
        creditsReserved: reservation.creditsReserved,
        quotaDay: reservation.quota.day,
        quotaReservedDaily: reservation.quota.reservedDaily,
        echo: JSON.stringify(claim.record.gatewayEcho),
      });
      return claim;
    }).immediate();
    if (committed.kind !== "claimed") return committed;
    // Read before the pump starts, so the receipt always says `queued`.
    const job = getDelegateJob(admission.principalId, id, db, acceptedAtMs)!;

    this.active.set(admission.principalId, (this.active.get(admission.principalId) ?? 0) + 1);
    const queue = this.waiting.get(admission.principalId) ?? [];
    queue.push({ id, principalId: admission.principalId, acceptedAtMs, runner: createRunner(committed.record) });
    this.waiting.set(admission.principalId, queue);
    this.pump(admission.principalId);
    return { kind: "accepted", job };
  }

  /** Forget outcomes past their retention. The content-blind row stays. */
  sweep(now = Date.now()): void {
    const db = getDb();
    ensureSchema(db);
    db.prepare(`UPDATE delegate_jobs SET result_json = NULL WHERE result_json IS NOT NULL AND result_expires_at_ms <= ?`).run(now);
  }

  /**
   * Stop taking jobs, end the queued ones, and give running ones a bounded time to finish. One that
   * is still running afterwards is ended by `recover()` at the next start.
   */
  async close(drainTimeoutMs = SHUTDOWN_DRAIN_MS): Promise<void> {
    clearInterval(this.sweepTimer);
    this.closing.abort();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), drainTimeoutMs); });
    const drained = await Promise.race([this.idle().then(() => true), timeout]);
    clearTimeout(timer);
    if (!drained) console.warn("delegate job: shutdown drain timed out with a job still running");
  }

  /** Resolves when no job is queued or running. */
  async idle(): Promise<void> {
    while (this.work.size > 0) await Promise.all(this.work);
  }

  private track(work: Promise<void>): void {
    this.work.add(work);
    void work.finally(() => this.work.delete(work));
  }

  /**
   * One pump per principal. Only its oldest job competes for a slot, so a long job queue never fills
   * the owner lane ahead of interactive callers, and jobs start in the order they were accepted.
   */
  private pump(principalId: string): void {
    if (this.pumps.has(principalId)) return;
    this.pumps.add(principalId);
    // Not in the submitting request's trace: the pump also runs jobs of later requests.
    this.track(runOutsideTrace(async () => {
      try {
        const queue = this.waiting.get(principalId)!;
        for (let job = queue.shift(); job !== undefined; job = queue.shift()) await this.start(job);
      } finally {
        // No await since the queue was seen empty, so no job can have been added in between.
        this.waiting.delete(principalId);
        this.pumps.delete(principalId);
      }
    }));
  }

  /** Wait for a slot, then hand the job to its own task. Resolves when the next job may compete. */
  private async start(job: LiveJob): Promise<void> {
    const deadline = job.acceptedAtMs + this.limits.queueMaxMs;
    const expiry = new AbortController();
    const timer = setTimeout(() => expiry.abort(), Math.max(0, deadline - Date.now()));
    const signal = AbortSignal.any([this.closing.signal, expiry.signal]);
    let release: (() => void) | null = null;
    let refusal: DelegateJobErrorCode | null = null;
    try {
      while (release === null && refusal === null) {
        if (this.closing.signal.aborted) refusal = "interrupted";
        else if (expiry.signal.aborted) refusal = "queue_timeout";
        else if (!isAuthorized(job.runner)) refusal = "credential_not_authorized";
        else {
          try {
            release = await job.runner.acquire(signal);
          } catch (error) {
            if (error instanceof AdmissionRejected) {
              // A full owner-queue wait already passed; every other refusal answered at once.
              if (error.reason !== "owner_queue_timeout") await pause(error.retryAfterSeconds * 1000, signal);
            } else if (!(error instanceof AdmissionCancelled)) throw error;
          }
        }
      }
      // The wait may have outlived the key, the deadline or the gateway.
      if (release !== null) {
        if (this.closing.signal.aborted) refusal = "interrupted";
        else if (!isAuthorized(job.runner)) refusal = "credential_not_authorized";
      }
    } catch {
      refusal = "internal_error";
    } finally {
      clearTimeout(timer);
    }

    if (release !== null && refusal === null) {
      const startedAtMs = Date.now();
      try {
        // Durable BEFORE any model work, so that a crash can never hide a possible inference.
        if (getDb().prepare(
          `UPDATE delegate_jobs SET state = 'running', started_at_ms = ?, inference_may_have_started = 1
            WHERE id = ? AND state = 'queued'`,
        ).run(startedAtMs, job.id).changes === 1) {
          this.track(this.run(job, release, startedAtMs - job.acceptedAtMs));
          return;
        }
      } catch {
        // Fall through: nothing ran.
      }
      refusal = "internal_error";
    }
    release?.();
    try {
      job.runner.abandon(refusal!, Date.now() - job.acceptedAtMs);
    } catch {
      console.warn("delegate job: reservation refund failed", { reason: "internal_error" });
    }
    this.finish(job, { state: "failed", code: refusal! });
  }

  private async run(job: LiveJob, release: () => void, queueWaitMs: number): Promise<void> {
    let result: DelegateJobRunResult;
    try {
      result = await job.runner.execute(release, queueWaitMs);
    } catch {
      result = { ok: false, code: "internal_error", inferenceMayHaveStarted: true };
    }
    this.finish(job, result.ok
      ? { state: "completed", outcome: result.outcome }
      : { state: "failed", code: result.code, inferenceMayHaveStarted: result.inferenceMayHaveStarted });
  }

  private finish(job: LiveJob, end: JobEnd): void {
    const left = (this.active.get(job.principalId) ?? 1) - 1;
    if (left > 0) this.active.set(job.principalId, left);
    else this.active.delete(job.principalId);
    try {
      this.settle(job.id, end);
    } catch {
      // The row stays unfinished and is ended as `interrupted` at the next start.
      console.warn("delegate job: outcome could not be stored", { reason: "internal_error" });
    }
  }

  private settle(id: string, end: JobEnd): boolean {
    const now = Date.now();
    const completed = end.state === "completed";
    return getDb().prepare(`
      UPDATE delegate_jobs
         SET state = @state, error_code = @code, finished_at_ms = @now, inference_ms = @inferenceMs,
             result_json = @result, result_expires_at_ms = @expires,
             inference_may_have_started = COALESCE(@started, inference_may_have_started)
       WHERE id = @id AND state IN ('queued', 'running')
    `).run({
      id,
      now,
      state: end.state,
      code: completed ? null : end.code,
      inferenceMs: completed ? measuredInferenceMs(end.outcome) : null,
      result: completed ? JSON.stringify(end.outcome) : null,
      expires: completed ? now + this.limits.resultTtlMs : null,
      started: !completed && end.inferenceMayHaveStarted !== undefined ? Number(end.inferenceMayHaveStarted) : null,
    }).changes === 1;
  }
}

type JobEnd =
  | { state: "completed"; outcome: Record<string, unknown> }
  | { state: "failed"; code: DelegateJobErrorCode; inferenceMayHaveStarted?: boolean };

function isAuthorized(runner: DelegateJobRunner): boolean {
  try {
    return runner.authorized();
  } catch {
    return false;
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, ms)));
    signal.addEventListener("abort", done, { once: true });
  });
}
