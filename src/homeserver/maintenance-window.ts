import { randomUUID, timingSafeEqual } from "node:crypto";
import type { AdmissionController } from "./admission.js";
import { JobQueueHoldError, type JobQueueHold, type JobWindowHold } from "./job-window-hold.js";

/** Renew a job-queue hold this long before it expires (INFER-604). */
const JOB_HOLD_RENEW_EARLY_MS = 60_000;
const JOB_HOLD_MARGIN_S = 5;

export interface MaintenanceGpuLease {
  release(): Promise<void>;
}

export interface MaintenanceWindowOptions {
  ttlMs: number;
  drainTimeoutMs: number;
  model: string;
  purpose: string;
  signal?: AbortSignal;
}

export interface MaintenanceWindowEvidence {
  mode: "exclusive";
  startedAt: string;
  expiresAt: string;
  inflight: number;
  ownerQueued: number;
  runningModels: Array<{ model: string; state: string; ttlSeconds: number | null }>;
}

export interface OpenMaintenanceWindowResult {
  token: string;
  evidence: MaintenanceWindowEvidence;
}

export class MaintenanceWindowBusyError extends Error {}
export class MaintenanceWindowDrainError extends Error {}
export class MaintenanceWindowTokenError extends Error {}
export class MaintenanceWindowLeaseLostError extends Error {}

export interface MaintenanceWindowDependencies {
  acquireLease(options: {
    model: string;
    purpose: string;
    etaMs: number;
    signal?: AbortSignal;
    onLeaseLost?: () => void;
  }): Promise<MaintenanceGpuLease>;
  observeRunning(): Promise<Array<{ model: string; state: string; ttlSeconds: number | null }>>;
  /**
   * INFER-604: holds the M5 job queue for the window's lifetime (no job starts; refused while a
   * job runs). Absent = no job queue on this host.
   */
  jobHold?: JobWindowHold;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  createToken?: () => string;
}

interface ActiveWindow {
  token: string;
  lease: MaintenanceGpuLease;
  /** The current job-queue hold and its expiry; renewed until the window ends. */
  jobHold: { hold: JobQueueHold; expiresAtMs: number; renewTimer: NodeJS.Timeout | null } | null;
  timer: NodeJS.Timeout;
  evidence: MaintenanceWindowEvidence;
}

function tokensEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

/**
 * Owns the process-local half of issue #196's maintenance contract. The gateway process acquires
 * the canonical filesystem lease using its isolated service identity, then engages the distinct
 * all-traffic admission fence and refuses success until admitted work has drained and llama-swap
 * reports a stable, non-starting residency snapshot. A TTL timer restores both resources even if
 * the operator client disappears.
 *
 * This class deliberately never executes the operator's command. The client process retains its
 * existing authority; the gateway lends it only a bounded exclusion window.
 */
export class ExclusiveMaintenanceWindow {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly createToken: () => string;
  private opening = false;
  private active: ActiveWindow | null = null;

  constructor(
    private readonly controller: AdmissionController,
    private readonly deps: MaintenanceWindowDependencies,
  ) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.createToken = deps.createToken ?? randomUUID;
  }

  status(): MaintenanceWindowEvidence | null {
    return this.active?.evidence ?? null;
  }

  isBusy(): boolean {
    return this.opening || this.active !== null;
  }

  async open(options: MaintenanceWindowOptions): Promise<OpenMaintenanceWindowResult> {
    if (this.opening || this.active !== null) {
      throw new MaintenanceWindowBusyError("an exclusive maintenance window is already active");
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
      throw new RangeError("ttlMs must be finite and greater than zero");
    }
    if (!Number.isFinite(options.drainTimeoutMs) || options.drainTimeoutMs <= 0) {
      throw new RangeError("drainTimeoutMs must be finite and greater than zero");
    }

    this.opening = true;
    let lease: MaintenanceGpuLease | null = null;
    let jobHold: JobQueueHold | null = null;
    let jobHoldExpiresAtMs = 0;
    let fenceEngaged = false;
    const operationAbort = new AbortController();
    const abortFromClient = (): void => operationAbort.abort();
    options.signal?.addEventListener("abort", abortFromClient, { once: true });
    if (options.signal?.aborted === true) operationAbort.abort();
    const onLeaseLost = (): void => {
      operationAbort.abort(new MaintenanceWindowLeaseLostError("GPU lease was reclaimed"));
      if (lease !== null && this.active?.lease === lease) {
        void this.closeInternal(this.active.token).catch((error) => {
          console.error("[maintenance-window] lease-loss restore failed:", error);
        });
      }
    };
    try {
      operationAbort.signal.throwIfAborted();
      lease = await this.deps.acquireLease({
        model: options.model,
        purpose: options.purpose,
        etaMs: options.ttlMs,
        signal: operationAbort.signal,
        onLeaseLost,
      });
      // INFER-604: hold the job queue before anything else, for the drain plus the window (plus a
      // margin); a running job or an unprovable hold refuses the window as busy.
      // Both drain phases may use a full drainTimeoutMs each; the hold is renewed once the window
      // really starts and then before it expires, so it covers the whole window.
      if (this.deps.jobHold !== undefined) {
        const holdStartMs = this.now();
        try {
          jobHold = await this.deps.jobHold.hold(Math.ceil((options.ttlMs + 2 * options.drainTimeoutMs) / 1000) + JOB_HOLD_MARGIN_S);
        } catch (error) {
          if (error instanceof JobQueueHoldError) throw new MaintenanceWindowBusyError(error.message);
          throw error;
        }
        if (jobHold !== null) jobHoldExpiresAtMs = holdStartMs + jobHold.ttlS * 1000;
        operationAbort.signal.throwIfAborted();
      }
      // Cover both bounded drain phases as well as the requested command window. Once the drain is
      // proven, renew to the exact operator TTL so evidence and automatic restore agree.
      this.controller.setMaintenanceMode(true, options.ttlMs + 2 * options.drainTimeoutMs, "exclusive");
      fenceEngaged = true;
      await this.waitForDrain(options.drainTimeoutMs, operationAbort.signal);
      const runningModels = await this.waitForStableResidency(options.drainTimeoutMs, operationAbort.signal);
      operationAbort.signal.throwIfAborted();
      // Let the manager's release timer run before the controller's lazy fallback can admit a
      // request. The extra second is only an ordering guard; evidence still names the requested
      // window deadline, and closeInternal restores both resources together.
      this.controller.setMaintenanceMode(true, options.ttlMs + 1_000, "exclusive");
      const startedAtMs = this.now();
      // The window now runs from here: make sure the job-queue hold covers its end (plus margin);
      // if not, take a fresh one before answering and drop the old one.
      if (jobHold !== null && jobHoldExpiresAtMs < startedAtMs + options.ttlMs + JOB_HOLD_MARGIN_S * 1000) {
        const fresh = await this.takeJobHold(Math.ceil(options.ttlMs / 1000) + JOB_HOLD_MARGIN_S);
        await this.deps.jobHold?.release(jobHold.id);
        jobHold = fresh.hold;
        jobHoldExpiresAtMs = fresh.expiresAtMs;
      }
      const token = this.createToken();
      const evidence: MaintenanceWindowEvidence = {
        mode: "exclusive",
        startedAt: new Date(startedAtMs).toISOString(),
        expiresAt: new Date(startedAtMs + options.ttlMs).toISOString(),
        inflight: 0,
        ownerQueued: 0,
        runningModels,
      };
      const timer = setTimeout(() => {
        void this.closeInternal(token).catch((error) => {
          console.error("[maintenance-window] automatic restore failed:", error);
        });
      }, options.ttlMs);
      timer.unref();
      this.active = {
        token, lease, timer, evidence,
        jobHold: jobHold === null ? null : { hold: jobHold, expiresAtMs: jobHoldExpiresAtMs, renewTimer: null },
      };
      jobHold = null; // owned by the active window from here on
      this.scheduleJobHoldRenewal(token, startedAtMs + options.ttlMs);
      return { token, evidence };
    } catch (error) {
      if (fenceEngaged) this.controller.setMaintenanceMode(false);
      if (jobHold !== null) await this.deps.jobHold?.release(jobHold.id);
      if (lease !== null) await lease.release();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", abortFromClient);
      this.opening = false;
    }
  }

  async close(token: string): Promise<void> {
    if (this.active === null || !tokensEqual(token, this.active.token)) {
      throw new MaintenanceWindowTokenError("maintenance window token is invalid or expired");
    }
    await this.closeInternal(token);
  }

  async shutdown(): Promise<void> {
    if (this.active !== null) await this.closeInternal(this.active.token);
  }

  private async closeInternal(token: string): Promise<void> {
    const active = this.active;
    if (active === null || !tokensEqual(token, active.token)) return;
    this.active = null;
    clearTimeout(active.timer);
    if (active.jobHold?.renewTimer) clearTimeout(active.jobHold.renewTimer);
    try {
      await active.lease.release();
    } finally {
      this.controller.setMaintenanceMode(false);
      // Released last: no job may start before the GPU work is fenced off again.
      if (active.jobHold !== null) await this.deps.jobHold?.release(active.jobHold.hold.id);
    }
  }

  private async takeJobHold(ttlS: number): Promise<{ hold: JobQueueHold; expiresAtMs: number }> {
    const startMs = this.now();
    let hold: JobQueueHold | null;
    try {
      hold = await this.deps.jobHold!.hold(ttlS);
    } catch (error) {
      if (error instanceof JobQueueHoldError) throw new MaintenanceWindowBusyError(error.message);
      throw error;
    }
    // The queue answered before; a "not installed" answer now cannot prove the window is held.
    if (hold === null) throw new MaintenanceWindowBusyError("the M5 job queue disappeared while holding it");
    return { hold, expiresAtMs: startMs + hold.ttlS * 1000 };
  }

  /** Renew the job-queue hold before it expires, until the window ends; failing closes the window. */
  private scheduleJobHoldRenewal(token: string, windowEndsAtMs: number): void {
    const active = this.active;
    if (active === null || active.token !== token || active.jobHold === null) return;
    const held = active.jobHold;
    if (held.expiresAtMs >= windowEndsAtMs + JOB_HOLD_MARGIN_S * 1000) return;
    const early = Math.min(JOB_HOLD_RENEW_EARLY_MS, held.hold.ttlS * 500);
    const delay = Math.max(1_000, held.expiresAtMs - early - this.now());
    held.renewTimer = setTimeout(() => {
      void (async () => {
        if (this.active !== active) return;
        try {
          const remainingS = Math.ceil((windowEndsAtMs - this.now()) / 1000) + JOB_HOLD_MARGIN_S;
          const fresh = await this.takeJobHold(Math.max(10, remainingS));
          if (this.active !== active) {
            await this.deps.jobHold?.release(fresh.hold.id);
            return;
          }
          const old = held.hold.id;
          active.jobHold = { hold: fresh.hold, expiresAtMs: fresh.expiresAtMs, renewTimer: null };
          await this.deps.jobHold?.release(old);
          this.scheduleJobHoldRenewal(token, windowEndsAtMs);
        } catch (error) {
          console.error("[maintenance-window] job-queue hold renewal failed; closing the window:", error);
          await this.closeInternal(token);
        }
      })().catch((error) => console.error("[maintenance-window] job-queue hold renewal failed:", error));
    }, delay);
    held.renewTimer.unref();
  }

  private async waitForDrain(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = this.now() + timeoutMs;
    while (true) {
      signal?.throwIfAborted();
      const state = this.controller.snapshot();
      if (state.inflight === 0 && state.ownerQueued === 0) return;
      if (this.now() >= deadline) {
        throw new MaintenanceWindowDrainError(
          `inference did not drain before timeout (inflight=${state.inflight}, ownerQueued=${state.ownerQueued})`,
        );
      }
      await this.sleep(Math.min(100, Math.max(1, deadline - this.now())));
    }
  }

  private async waitForStableResidency(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Array<{ model: string; state: string; ttlSeconds: number | null }>> {
    const deadline = this.now() + timeoutMs;
    let previous: string | null = null;
    while (true) {
      signal?.throwIfAborted();
      const snapshot = await this.deps.observeRunning();
      const canonical = JSON.stringify(
        [...snapshot].sort((a, b) => a.model.localeCompare(b.model)),
      );
      if (!snapshot.some((entry) => entry.state === "starting") && canonical === previous) {
        return JSON.parse(canonical) as Array<{ model: string; state: string; ttlSeconds: number | null }>;
      }
      if (this.now() >= deadline) {
        throw new MaintenanceWindowDrainError("llama-swap residency did not become stable before timeout");
      }
      previous = canonical;
      await this.sleep(Math.min(100, Math.max(1, deadline - this.now())));
    }
  }
}
