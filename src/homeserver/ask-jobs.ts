import { randomBytes } from "node:crypto";
import { runOutsideTrace } from "./tracing.js";

/**
 * INFER-573: asynchronous ask batch jobs.
 *
 * A caller whose MCP client gives up after ~60 s cannot run a long evaluation through `ask` or
 * `ask_batch`: the client times out, the outcome is unknown and the result is lost. A job is
 * accepted at once, runs in the gateway process, and keeps its results for a bounded time so the
 * SAME credential can fetch them later.
 *
 * This module only queues, bounds and owns jobs. It does not authorize or run inference: the caller
 * supplies a runner that dispatches each task through the ordinary single-ask path (the MCP layer
 * uses callTool("ask")), so authorization, allow-lists, credits, quotas, admission, content capture
 * and logging are exactly those of `ask`. A job adds no authority.
 *
 * Deliberate limits:
 *   - Memory only. Nothing is written to disk, so an opt-out (`content_capture: none`) job leaves no
 *     content at rest, and a gateway restart drops every job (callers then see `unknown job`).
 *   - One job runs at a time across the gateway (FIFO): the GPU is serial, and a second job would
 *     only compete with the first for the same admission and per-key parallel slots.
 *   - Every bound below is a hard cap; a request over one is refused before anything runs.
 */

export type AskJobState = "queued" | "running" | "completed" | "cancelled" | "stopped";

export type AskJobStopReason =
  | "cancelled"
  | "credential_revoked"
  | "time_limit"
  | "gateway_shutdown"
  | "credential_check_failed"
  | "internal_error";

export interface AskJobLimits {
  /** Tasks per job. */
  maxTasks: number;
  /** Queued + running jobs per credential binding. */
  maxActivePerOwner: number;
  /** Queued + running jobs across the gateway. */
  maxActiveGlobal: number;
  /**
   * Jobs kept (any state) per credential binding. At the cap a new submit evicts that binding's
   * oldest FINISHED job (never another binding's); it is refused only when none is finished.
   */
  maxRetainedPerOwner: number;
  /** Jobs kept (any state) across the gateway. */
  maxRetainedGlobal: number;
  /** How long a finished job's results are kept. */
  retentionMs: number;
  /** Wall-clock cap on one job's run; tasks not started by then are reported as not run. */
  maxRunMs: number;
  /** Stored result bytes per job; a result past the cap is replaced by an error entry. */
  maxResultBytesPerJob: number;
}

export const DEFAULT_ASK_JOB_LIMITS: Readonly<AskJobLimits> = Object.freeze({
  maxTasks: 200,
  maxActivePerOwner: 4,
  maxActiveGlobal: 8,
  maxRetainedPerOwner: 10,
  maxRetainedGlobal: 32,
  retentionMs: 24 * 60 * 60 * 1000,
  maxRunMs: 6 * 60 * 60 * 1000,
  maxResultBytesPerJob: 4 * 1024 * 1024,
});

/** Why a task produced no model answer without having been dispatched. */
export type AskJobNotRunReason = "cancelled" | AskJobStopReason | "result_too_large";

/** Supplied per job by the layer that knows how to authorize and run one task. */
export interface AskJobRunner<R> {
  /**
   * Run one task (with any retries). Must not throw; a thrown value becomes `onFault`. `signal` is
   * aborted as soon as the job is cancelled, reaches its run-time limit or the gateway stops: it
   * must prevent any attempt that has not yet been dispatched (admission waits, retry backoff)
   * and abort an attempt already at the backend, so the GPU/prefix-cache is freed at once.
   * `shouldStop` reports the same state. Resolve null when the task did not complete because of
   * that stop; the store then records the job's stop reason for it.
   */
  runTask(index: number, task: unknown, signal: AbortSignal, shouldStop: () => boolean): Promise<R | null>;
  /** The entry recorded for a task that never ran, or whose result was dropped. */
  notRun(index: number, reason: AskJobNotRunReason): R;
  /** The entry recorded when runTask threw. */
  onFault(index: number, error: unknown): R;
  /** Whether a finished entry is a success. */
  isOk(result: R): boolean;
  /** Stored size of an entry (bytes, approximate). */
  sizeOf(result: R): number;
  /**
   * Re-check, before each task, that the credential that submitted the job is still valid and
   * unchanged. Returns the task concurrency to use, or null when the credential is gone. A throw
   * (e.g. a busy database) stops the running job (fail closed) but never deletes stored results.
   */
  checkCredential(): number | null;
  /**
   * True once a credential re-check failed during execution (e.g. right before dispatch). Stops the
   * job as credential_check_failed; it never affects reads, which use a fresh checkCredential.
   */
  executionFault?(): boolean;
}

interface AskJob<R> {
  id: string;
  owner: string;
  state: AskJobState;
  stopReason: AskJobStopReason | null;
  tasks: unknown[] | null;
  results: Array<R | undefined>;
  taskCount: number;
  done: number;
  succeeded: number;
  resultBytes: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  cancelRequested: boolean;
  abort: AbortController;
  runner: AskJobRunner<R>;
  /** Caller-supplied idempotency key, scoped to the owner. */
  idempotencyKey: string | null;
  /** Canonical authority/limits fingerprint recorded at submit time (INFER-575). */
  authorityFingerprint: string | null;
  /** Owner-only project or client label for the operator views (INFER-805); null when none was given. */
  client: string | null;
  /** INFER-801: a single ask that turned into a job, not a submitted batch. */
  adopted: boolean;
}

/** The running job as a waiting caller may see it: no id, owner or content. */
export interface AskJobAhead {
  /** Models of its unfinished tasks. */
  models: string[];
  tasks_left: number;
  running_seconds: number;
}

export interface AskJobSummary {
  job_id: string;
  state: AskJobState;
  stop_reason: AskJobStopReason | null;
  task_count: number;
  done: number;
  succeeded: number;
  failed: number;
  queue_position: number | null;
  /** INFER-810: while queued, what the job that runs now still has to do; null otherwise. */
  waiting_for: AskJobAhead | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** When the results are dropped; null while the job is queued or running. */
  expires_at: string | null;
}

export type AskJobSubmitRefusal = "too_many_tasks" | "owner_active_limit" | "gateway_active_limit" | "owner_retained_limit" | "gateway_retained_limit" | "credential_invalid" | "idempotency_conflict";

export class AskJobStore<R> {
  private readonly jobs = new Map<string, AskJob<R>>();
  private readonly queue: string[] = [];
  private running: string | null = null;
  private pumping: Promise<void> | null = null;
  /** INFER-801: running jobs that were asks already in flight; they never went through the queue. */
  private readonly adopted = new Set<Promise<void>>();
  private closed = false;

  constructor(
    private limits: AskJobLimits = { ...DEFAULT_ASK_JOB_LIMITS },
    private now: () => number = Date.now,
    private sleep: (ms: number, signal: AbortSignal) => Promise<void> = abortableSleep,
  ) {}

  /** Tests only: forget every job and use new limits/clock/sleep. The store must be idle. */
  resetForTests(limits: AskJobLimits, now?: () => number, sleep?: (ms: number, signal: AbortSignal) => Promise<void>): void {
    if (this.pumping !== null || this.adopted.size > 0) throw new Error("ask job store is busy");
    this.jobs.clear();
    this.queue.length = 0;
    this.limits = limits;
    this.now = now ?? Date.now;
    this.sleep = sleep ?? abortableSleep;
  }

  get jobLimits(): Readonly<AskJobLimits> {
    return this.limits;
  }

  submit(
    owner: string,
    tasks: unknown[],
    runner: AskJobRunner<R>,
    idempotencyKey: string | null = null,
    authorityFingerprint: string | null = null,
    client: string | null = null,
  ):
    { ok: true; summary: AskJobSummary; replayed: boolean } | { ok: false; reason: AskJobSubmitRefusal } {
    if (this.closed) return { ok: false, reason: "gateway_active_limit" };
    this.sweep();
    if (idempotencyKey !== null) {
      // A retried submission (e.g. after a lost response) returns the original job, not a second one.
      const prior = [...this.jobs.values()].find((job) => job.owner === owner && job.idempotencyKey === idempotencyKey);
      if (prior !== undefined) {
        // Same authorization as job_status: a job whose credential no longer checks out (narrowed,
        // revoked, or a lookup that failed) is not disclosed, and no duplicate is queued.
        if (typeof safeCheck(prior.runner) !== "number") return { ok: false, reason: "credential_invalid" };
        // Refuse replay if the key's allow-list/limits changed in place since the job was accepted.
        if (prior.authorityFingerprint !== null && authorityFingerprint !== null && prior.authorityFingerprint !== authorityFingerprint) {
          return { ok: false, reason: "idempotency_conflict" };
        }
        return { ok: true, summary: this.summarize(prior), replayed: true };
      }
    }
    if (tasks.length < 1 || tasks.length > this.limits.maxTasks) return { ok: false, reason: "too_many_tasks" };
    const refusal = this.makeRoom(owner);
    if (refusal !== null) return { ok: false, reason: refusal };
    const job = this.create(owner, tasks, runner, new AbortController(), client, idempotencyKey, authorityFingerprint);
    this.queue.push(job.id);
    this.kick();
    return { ok: true, summary: this.summarize(job), replayed: false };
  }

  /**
   * INFER-801: keep the answer of a single ask that is already in flight as a one-task job, so its
   * caller can stop waiting and fetch it later. It runs at once beside the queue, because it already
   * holds its own admission slot (or its place in line for one). `abort` must stop that ask; the
   * runner's `runTask` waits for it. Same caps, credential checks, run-time limit and retention as
   * a submitted job.
   */
  adopt(owner: string, runner: AskJobRunner<R>, abort: AbortController, client: string | null = null):
    { ok: true; summary: AskJobSummary } | { ok: false; reason: AskJobSubmitRefusal } {
    if (this.closed) return { ok: false, reason: "gateway_active_limit" };
    this.sweep();
    const refusal = this.makeRoom(owner);
    if (refusal !== null) return { ok: false, reason: refusal };
    const job = this.create(owner, [null], runner, abort, client, null, null);
    job.adopted = true;
    const running: Promise<void> = this.runSafely(job).finally(() => { this.adopted.delete(running); });
    this.adopted.add(running);
    return { ok: true, summary: this.summarize(job) };
  }

  /** Check the caps for one more job of `owner`, evicting its own oldest finished jobs if needed. */
  private makeRoom(owner: string): AskJobSubmitRefusal | null {
    const active = (job: AskJob<R>) => job.state === "queued" || job.state === "running";
    const mineNow = () => [...this.jobs.values()].filter((job) => job.owner === owner);
    if (mineNow().filter(active).length >= this.limits.maxActivePerOwner) return "owner_active_limit";
    if ([...this.jobs.values()].filter(active).length >= this.limits.maxActiveGlobal) return "gateway_active_limit";
    // Make room by evicting this owner's own oldest finished jobs, never another owner's.
    const evictable = mineNow().filter((job) => !active(job))
      // A kept single ask goes before a submitted batch, whose results took more to produce.
      .sort((a, b) => Number(b.adopted) - Number(a.adopted) || (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    const mustFree = Math.max(
      mineNow().length - this.limits.maxRetainedPerOwner + 1,
      this.jobs.size - this.limits.maxRetainedGlobal + 1,
      0,
    );
    if (mustFree > evictable.length) {
      return mineNow().length >= this.limits.maxRetainedPerOwner ? "owner_retained_limit" : "gateway_retained_limit";
    }
    for (const job of evictable.slice(0, mustFree)) this.jobs.delete(job.id);
    return null;
  }

  private create(
    owner: string,
    tasks: unknown[],
    runner: AskJobRunner<R>,
    abort: AbortController,
    client: string | null,
    idempotencyKey: string | null,
    authorityFingerprint: string | null,
  ): AskJob<R> {
    const job: AskJob<R> = {
      id: `job_${randomBytes(18).toString("base64url")}`,
      owner,
      state: "queued",
      stopReason: null,
      tasks: [...tasks],
      results: new Array(tasks.length),
      taskCount: tasks.length,
      done: 0,
      succeeded: 0,
      resultBytes: 0,
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
      cancelRequested: false,
      abort,
      runner,
      idempotencyKey,
      authorityFingerprint,
      client,
      adopted: false,
    };
    this.jobs.set(job.id, job);
    return job;
  }

  /** The job if it exists AND belongs to `owner`; a foreign id is indistinguishable from an unknown one. */
  private owned(owner: string, id: unknown): AskJob<R> | null {
    if (typeof id !== "string") return null;
    this.sweep();
    const job = this.jobs.get(id);
    if (job === undefined || job.owner !== owner) return null;
    // The binding alone is not enough: a key narrowed (scope/tier changed), revoked or expired
    // while its job runs must not read results produced under its former authority. A failing
    // lookup also refuses (fail closed) without deleting anything.
    return typeof safeCheck(job.runner) === "number" ? job : null;
  }

  /**
   * How many more jobs `owner` could submit now (INFER-807), so a caller can check before it writes
   * out a large submission. Finished jobs make room by eviction; the answer is not a reservation.
   */
  freeSlots(owner: string): number {
    this.sweep();
    if (this.closed) return 0;
    const all = [...this.jobs.values()];
    const mine = all.filter((job) => job.owner === owner);
    const active = (jobs: AskJob<R>[]) => jobs.filter((job) => job.state === "queued" || job.state === "running").length;
    const evictable = mine.length - active(mine);
    return Math.max(0, Math.min(
      this.limits.maxActivePerOwner - active(mine),
      this.limits.maxActiveGlobal - active(all),
      this.limits.maxRetainedPerOwner - mine.length + evictable,
      this.limits.maxRetainedGlobal - all.length + evictable,
    ));
  }

  status(owner: string, id: unknown): AskJobSummary | null {
    const job = this.owned(owner, id);
    return job === null ? null : this.summarize(job);
  }

  list(owner: string): AskJobSummary[] {
    this.sweep();
    return [...this.jobs.values()]
      .filter((job) => job.owner === owner && typeof safeCheck(job.runner) === "number")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((job) => this.summarize(job));
  }

  /**
   * INFER-638: queued and running jobs across every owner, for the admin occupancy view. The owner
   * binding is a credential hash, so it is deliberately left out; the job's tasks show up under
   * their key alias in the admission slots while they run.
   */
  activeAcrossOwners(): Array<AskJobSummary & { client: string | null }> {
    // No sweep(): an admin read must never drop a job (sweep deletes on a failed credential check).
    return [...this.jobs.values()]
      .filter((job) => job.state === "queued" || job.state === "running")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((job) => ({ ...this.summarize(job), client: job.client }));
  }

  /** Finished entries from `offset`, in index order, up to `limit` or the first unfinished task. */
  results(owner: string, id: unknown, offset: number, limit: number):
    { summary: AskJobSummary; results: R[]; nextOffset: number | null } | null {
    const job = this.owned(owner, id);
    if (job === null) return null;
    // Only the contiguous finished run from `offset`: the cursor stops at the first unfinished
    // task, so a client paging a running job never skips a task that finishes later.
    const end = Math.min(job.taskCount, offset + limit);
    const results: R[] = [];
    let index = offset;
    for (; index < end; index++) {
      const entry = job.results[index];
      if (entry === undefined) break;
      results.push(entry);
    }
    return { summary: this.summarize(job), results, nextOffset: index < job.taskCount ? index : null };
  }

  /**
   * Stop starting tasks. A queued job finishes at once. A running job is reported as cancelled
   * immediately (INFER-779): `cancelRequested` + `stopReason: "cancelled"` are set and the job
   * signal is aborted, which interrupts admission waits, retry backoff and any in-flight upstream
   * fetch. The job stays in the store (internal state still `running` until its workers settle)
   * so `job_status` keeps reporting the cancelled state, and `run()` finalizes it as cancelled
   * with a `finishedAt` once the aborted attempts settle — retained for the normal retention TTL.
   * Cancelling a finished job is a no-op that returns its terminal summary unchanged.
   */
  cancel(owner: string, id: unknown): AskJobSummary | null {
    const job = this.owned(owner, id);
    if (job === null) return null;
    if (job.state === "queued") {
      const at = this.queue.indexOf(job.id);
      if (at >= 0) this.queue.splice(at, 1);
      this.fillNotRun(job, "cancelled");
      this.finish(job, "cancelled", "cancelled");
    } else if (job.state === "running") {
      job.cancelRequested = true;
      job.stopReason = "cancelled";
      job.abort.abort(); // interrupts admission waits, retry backoff and in-flight upstream fetches
    }
    return this.summarize(job);
  }

  /**
   * Gateway stop: no new task starts; queued jobs are marked stopped and the running job stops
   * before its next task. When `drainTimeoutMs > 0`, waits up to that bound for any already
   * dispatched attempt to finish and settle its reservations before returning (INFER-575).
   */
  async shutdown(drainTimeoutMs = 0): Promise<boolean> {
    this.closed = true;
    for (const id of this.queue.splice(0)) {
      const job = this.jobs.get(id);
      if (job === undefined) continue;
      this.fillNotRun(job, "gateway_shutdown");
      this.finish(job, "stopped", "gateway_shutdown");
    }
    // The queued ones are finished above, so what is still running is the pump's job and adopted asks.
    for (const job of this.jobs.values()) if (job.state === "running") job.abort.abort();
    if (this.pumping === null && this.adopted.size === 0) return true;
    if (drainTimeoutMs <= 0) return false;
    let drained = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([this.pumping, ...this.adopted]).then(() => { drained = true; }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, drainTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    return drained;
  }

  /** Resolves once the queue is drained (tests). */
  async idle(): Promise<void> {
    while (this.pumping !== null || this.adopted.size > 0) await Promise.all([this.pumping, ...this.adopted]);
  }

  private kick(): void {
    if (this.pumping !== null || this.closed) return;
    // The pump outlives the request that started it and runs other credentials' jobs too: it must
    // not inherit that request's trace context (traceparent/tracestate would leak across callers).
    this.pumping = runOutsideTrace(() => (async () => {
      try {
        while (!this.closed && this.queue.length > 0) {
          const id = this.queue.shift()!;
          const job = this.jobs.get(id);
          if (job === undefined || job.state !== "queued") continue;
          this.running = id;
          await this.runSafely(job);
          this.running = null;
        }
      } finally {
        this.pumping = null;
      }
    })());
  }

  private async runSafely(job: AskJob<R>): Promise<void> {
    try {
      await this.run(job);
    } catch {
      // A defect in a runner callback must not leave the job "running" (and counted as
      // active) forever, nor surface as an unhandled rejection. Content-free on purpose.
      console.warn("ask job: run failed inside the gateway", { reason: "internal_error" });
      for (let index = 0; index < job.taskCount; index++) {
        if (job.results[index] === undefined) {
          try {
            this.record(job, index, job.runner.notRun(index, "internal_error"), true);
          } catch {
            // leave the index empty; the job is still finished below
          }
        }
      }
      this.finish(job, "stopped", "internal_error");
    }
  }

  private async run(job: AskJob<R>): Promise<void> {
    job.state = "running";
    job.startedAt = this.now();
    const deadline = job.startedAt + this.limits.maxRunMs;
    const tasks = job.tasks ?? [];
    let next = 0;
    let stop: AskJobStopReason | null = null;
    const stopWith = (reason: AskJobStopReason): void => {
      if (stop === null) stop = reason;
      // Any stop also interrupts attempts not yet dispatched (admission waits, retry backoff).
      job.abort.abort();
    };
    let deadlineHit = false;
    const deadlineTimer = setTimeout(() => { deadlineHit = true; job.abort.abort(); }, Math.max(0, deadline - this.now()));
    deadlineTimer.unref?.();
    const shouldStop = (): boolean => {
      if (job.cancelRequested || stop !== null) return true;
      if (safeFault(job.runner)) { stopWith("credential_check_failed"); return true; }
      if (deadlineHit || this.now() >= deadline) { stopWith("time_limit"); return true; }
      if (job.abort.signal.aborted) { stopWith("gateway_shutdown"); return true; }
      return false;
    };
    const nextIndex = (): number | null => {
      if (next >= tasks.length || shouldStop()) return null;
      return next++;
    };

    const credentialStop = (check: number | null | undefined): AskJobStopReason | null => {
      if (typeof check === "number") return null;
      if (check === undefined) {
        console.warn("ask job: credential check failed", { reason: "credential_check_failed" });
        return "credential_check_failed";
      }
      return "credential_revoked";
    };
    const firstCheck = safeCheck(job.runner);
    const firstStop = credentialStop(firstCheck);
    if (firstStop !== null) stopWith(firstStop);
    const concurrency = Math.max(1, Math.min(typeof firstCheck === "number" ? firstCheck : 1, tasks.length));
    const worker = async (): Promise<void> => {
      try {
        await workerLoop();
      } catch (error) {
        // A runner defect: stop the job and abort siblings' undispatched attempts at once; the
        // queue advances only after every worker has settled (one job at a time on the GPU).
        stopWith("internal_error");
        throw error;
      }
    };
    const workerLoop = async (): Promise<void> => {
      for (;;) {
        const index = nextIndex();
        if (index === null) return;
        // Re-check before EVERY task: a key revoked, expired or changed mid-job stops spending.
        const taskStop = safeFault(job.runner) ? "credential_check_failed" : credentialStop(safeCheck(job.runner));
        if (taskStop !== null) {
          stopWith(taskStop); // this index is marked not-run below
          return;
        }
        let result: R | null;
        try {
          result = await job.runner.runTask(index, tasks[index], job.abort.signal, shouldStop);
        } catch (error) {
          result = job.runner.onFault(index, error);
        }
        if (result === null) {
          shouldStop(); // fix the stop reason; this index is marked not-run below
          continue;
        }
        this.record(job, index, result);
      }
    };
    try {
      if (stop === null) {
        const settled = await Promise.allSettled(Array.from({ length: concurrency }, () => worker()));
        const failed = settled.find((outcome) => outcome.status === "rejected");
        if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
      }
    } finally {
      clearTimeout(deadlineTimer);
    }
    // A fault latched during the last tasks still stops (not completes) the job.
    if (stop === null && !job.cancelRequested && safeFault(job.runner)) stopWith("credential_check_failed");

    const reason: AskJobNotRunReason = job.cancelRequested && stop === null ? "cancelled" : (stop ?? "cancelled");
    this.fillNotRun(job, reason);
    if (stop !== null && !job.cancelRequested) this.finish(job, "stopped", stop);
    else if (job.cancelRequested) this.finish(job, "cancelled", "cancelled");
    else this.finish(job, "completed", null);
  }

  /**
   * Store one entry. Answers count against the per-job byte cap; an answer past it is replaced by
   * a `result_too_large` status entry. Status entries (not run, too large) are small and bounded by
   * the task count, so they never count against the cap and always keep their own reason.
   */
  private record(job: AskJob<R>, index: number, result: R, status = false): void {
    if (job.results[index] !== undefined) return;
    let entry = result;
    if (!status) {
      const size = safeSize(job.runner, entry);
      if (job.resultBytes + size > this.limits.maxResultBytesPerJob) {
        entry = job.runner.notRun(index, "result_too_large");
      } else {
        job.resultBytes += size;
      }
    }
    job.results[index] = entry;
    job.done++;
    if (job.runner.isOk(entry)) job.succeeded++;
  }

  private fillNotRun(job: AskJob<R>, reason: AskJobNotRunReason): void {
    for (let index = 0; index < job.taskCount; index++) {
      if (job.results[index] === undefined) this.record(job, index, job.runner.notRun(index, reason), true);
    }
  }

  private finish(job: AskJob<R>, state: AskJobState, reason: AskJobStopReason | null): void {
    job.state = state;
    job.stopReason = reason;
    job.finishedAt = this.now();
    job.tasks = null; // drop the prompts as soon as nothing will run them
  }

  /** Periodic cleanup, independent of job traffic (see openAskJobs in mcp.ts). */
  sweepNow(): void {
    this.sweep();
  }

  /**
   * Drop expired jobs, and every finished job whose credential no longer authenticates. A check
   * that throws (a transient lookup failure) drops nothing.
   */
  private sweep(): void {
    const now = this.now();
    for (const job of [...this.jobs.values()]) {
      const expired = job.finishedAt !== null && now - job.finishedAt >= this.limits.retentionMs;
      if (expired) {
        this.jobs.delete(job.id);
        continue;
      }
      if (job.state === "running" || safeCheck(job.runner) !== null) continue;
      // Definitively invalid credential (not a lookup that threw): drop the job; a queued one
      // also leaves the queue so it stops counting against the active caps.
      if (job.state === "queued") {
        const at = this.queue.indexOf(job.id);
        if (at >= 0) this.queue.splice(at, 1);
      }
      this.jobs.delete(job.id);
    }
  }

  private ahead(): AskJobAhead | null {
    const job = this.running === null ? undefined : this.jobs.get(this.running);
    if (job === undefined) return null;
    const models = new Set<string>();
    (job.tasks ?? []).forEach((task, index) => {
      const model = job.results[index] === undefined ? (task as { model?: unknown } | null)?.model : undefined;
      // A model id is caller input: show another caller only what looks like one.
      if (typeof model === "string" && /^[A-Za-z0-9._:/-]{1,128}$/.test(model)) models.add(model);
    });
    return {
      models: [...models],
      tasks_left: job.taskCount - job.done,
      running_seconds: Math.max(0, Math.round((this.now() - (job.startedAt ?? this.now())) / 1000)),
    };
  }

  private summarize(job: AskJob<R>): AskJobSummary {
    const position = job.state === "queued" ? this.queue.indexOf(job.id) : -1;
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    // INFER-779: a running job whose cancel was requested is already cancelled from the caller's
    // point of view, even while its aborted attempts settle. The internal state stays `running`
    // until `run()` finalizes it, so the job is not dropped or evicted mid-drain.
    const cancelling = job.state === "running" && job.cancelRequested;
    return {
      job_id: job.id,
      state: cancelling ? "cancelled" : job.state,
      stop_reason: cancelling ? "cancelled" : job.stopReason,
      task_count: job.taskCount,
      done: job.done,
      succeeded: job.succeeded,
      failed: job.done - job.succeeded,
      // 0 = next to run; counts the running job as ahead of every queued one.
      queue_position: position < 0 ? null : position + (this.running !== null ? 1 : 0),
      waiting_for: job.state === "queued" ? this.ahead() : null,
      created_at: iso(job.createdAt)!,
      started_at: iso(job.startedAt),
      finished_at: iso(job.finishedAt),
      expires_at: job.finishedAt === null ? null : iso(job.finishedAt + this.limits.retentionMs),
    };
  }

  /** Exposed for the runner's retry backoff so tests can replace time. */
  wait(ms: number, signal: AbortSignal): Promise<void> {
    return this.sleep(ms, signal);
  }
}

/** The runner's credential check: a concurrency, null when the credential is gone, undefined if it threw. */
function safeCheck<R>(runner: AskJobRunner<R>): number | null | undefined {
  try {
    return runner.checkCredential();
  } catch {
    return undefined;
  }
}

function safeFault<R>(runner: AskJobRunner<R>): boolean {
  try {
    return runner.executionFault?.() === true;
  } catch {
    return true;
  }
}

function safeSize<R>(runner: AskJobRunner<R>, result: R): number {
  try {
    const size = runner.sizeOf(result);
    return Number.isFinite(size) && size >= 0 ? size : 0;
  } catch {
    return 0;
  }
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}
