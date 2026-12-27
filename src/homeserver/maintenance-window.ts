import { randomUUID, timingSafeEqual } from "node:crypto";
import type { AdmissionController } from "./admission.js";
import { JobQueueHoldError, JobQueueHoldTooLongError, type JobQueueHold, type JobWindowHold } from "./job-window-hold.js";

/** Margin on the job-queue hold beyond the window's end (INFER-604). */
const JOB_HOLD_MARGIN_S = 5;
/** How long the fence stands at most while an ended window releases its GPU lease. */
const CLOSE_FENCE_MS = 30_000;
/**
 * How long residency must be observed unchanged, with no model starting or stopping, before the
 * window opens (INFER-698). llama-swap finishes a swap it has begun even when the client is gone,
 * and between accepting the request, stopping the evicted model and starting the new one `/running`
 * shows no sign of the new model. Those gaps measured a few milliseconds; this leaves a wide margin.
 */
const RESIDENCY_QUIET_MS = 2_000;
/** llama-swap states that change on their own. A `stopping` model may be making room for a start. */
const TRANSITIONAL_STATES: ReadonlySet<string> = new Set(["starting", "stopping"]);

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
  /** Always "single": the window is covered by one confirmed job-queue hold (or none is needed). */
  holdModel: "single";
  /** When the job-queue hold expires; null when the queue is not installed and no hold is taken. */
  jobHoldExpiresAt: string | null;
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
  /** Defaults to RESIDENCY_QUIET_MS. */
  residencyQuietMs?: number;
  now?: () => number;
  /** Elapsed time for the quiet period, unaffected by clock adjustments. Defaults to `now` when that is injected. */
  monotonicNow?: () => number;
  sleep?: (ms: number) => Promise<void>;
  createToken?: () => string;
}

interface ActiveWindow {
  token: string;
  lease: MaintenanceGpuLease;
  /** The job-queue hold; one confirmed hold covers the whole window (never renewed). */
  jobHold: JobQueueHold | null;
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
 * has shown the same residency, with no model starting or stopping, for RESIDENCY_QUIET_MS. A TTL timer restores both resources even if
 * the operator client disappears.
 *
 * This class deliberately never executes the operator's command. The client process retains its
 * existing authority; the gateway lends it only a bounded exclusion window.
 */
export class ExclusiveMaintenanceWindow {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly createToken: () => string;
  private readonly residencyQuietMs: number;
  private readonly monotonicNow: () => number;
  private opening = false;
  private active: ActiveWindow | null = null;
  /** The restore of a window that has ended but still holds its fence, GPU lease or job hold. */
  private closing: Promise<void> | null = null;

  constructor(
    private readonly controller: AdmissionController,
    private readonly deps: MaintenanceWindowDependencies,
  ) {
    this.now = deps.now ?? Date.now;
    this.monotonicNow = deps.monotonicNow ?? deps.now ?? (() => performance.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.createToken = deps.createToken ?? randomUUID;
    this.residencyQuietMs = deps.residencyQuietMs ?? RESIDENCY_QUIET_MS;
  }

  status(): MaintenanceWindowEvidence | null {
    return this.active?.evidence ?? null;
  }

  isBusy(): boolean {
    return this.opening || this.closing !== null || this.active !== null;
  }

  async open(options: MaintenanceWindowOptions): Promise<OpenMaintenanceWindowResult> {
    if (this.isBusy()) {
      throw new MaintenanceWindowBusyError("an exclusive maintenance window is already active");
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
      throw new RangeError("ttlMs must be finite and greater than zero");
    }
    if (!Number.isFinite(options.drainTimeoutMs) || options.drainTimeoutMs <= 0) {
      throw new RangeError("drainTimeoutMs must be finite and greater than zero");
    }
    if (options.drainTimeoutMs <= this.residencyQuietMs) {
      throw new RangeError(`the drain timeout must be longer than the ${this.residencyQuietMs / 1000}s that model residency must stay unchanged`);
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
      // Both drain phases may use a full drainTimeoutMs each. One confirmed hold must cover both
      // and the whole window: a renewal that failed mid-window could only end the window early
      // under a runner that still trusts its expiry, so a window the queue cannot hold in one go
      // is refused instead.
      if (this.deps.jobHold !== undefined) {
        const neededS = Math.ceil((options.ttlMs + 2 * options.drainTimeoutMs) / 1000) + JOB_HOLD_MARGIN_S;
        // Counted from before the request, so the expiry is never later than m5-jobd's own.
        const holdAskedAtMs = this.now();
        try {
          jobHold = await this.deps.jobHold.hold(neededS);
        } catch (error) {
          if (error instanceof JobQueueHoldTooLongError) {
            throw new RangeError(`the M5 job queue holds at most ${error.maxTtlS}s; shorten the window (ttl plus twice the drain timeout plus ${JOB_HOLD_MARGIN_S}s)`);
          }
          if (error instanceof JobQueueHoldError) throw new MaintenanceWindowBusyError(error.message);
          throw error;
        }
        if (jobHold !== null && jobHold.ttlS < neededS) {
          throw new RangeError(`the M5 job queue holds at most ${jobHold.ttlS}s; shorten the window (ttl plus twice the drain timeout plus ${JOB_HOLD_MARGIN_S}s)`);
        }
        if (jobHold !== null) jobHoldExpiresAtMs = holdAskedAtMs + jobHold.ttlS * 1000;
        operationAbort.signal.throwIfAborted();
      }
      // Cover both bounded drain phases as well as the requested command window. Once the drain is
      // proven, renew to the exact operator TTL so evidence and automatic restore agree.
      this.controller.setWindowFence(options.ttlMs + 2 * options.drainTimeoutMs);
      fenceEngaged = true;
      await this.waitForDrain(options.drainTimeoutMs, operationAbort.signal);
      const runningModels = await this.waitForStableResidency(options.drainTimeoutMs, operationAbort.signal);
      operationAbort.signal.throwIfAborted();
      // A slow observation can outlast the fence, and then a request may have started a model.
      if (this.controller.maintenanceScopeNow() !== "exclusive") {
        throw new MaintenanceWindowDrainError("the fence expired before the drain was proven; retry the window");
      }
      // Let the manager's release timer run before the controller's lazy fallback can admit a
      // request. The extra second is only an ordering guard; evidence still names the requested
      // window deadline, and closeInternal restores both resources together.
      this.controller.setWindowFence(options.ttlMs + 1_000);
      const startedAtMs = this.now();
      // The drain may have overrun its budget (a slow last observation): the hold must still cover
      // the whole window from now, or the window is refused rather than granted short.
      if (jobHold !== null && jobHoldExpiresAtMs < startedAtMs + options.ttlMs + JOB_HOLD_MARGIN_S * 1000) {
        throw new MaintenanceWindowDrainError("the drain took longer than the job-queue hold allows; retry the window");
      }
      const token = this.createToken();
      const evidence: MaintenanceWindowEvidence = {
        mode: "exclusive",
        startedAt: new Date(startedAtMs).toISOString(),
        expiresAt: new Date(startedAtMs + options.ttlMs).toISOString(),
        holdModel: "single",
        jobHoldExpiresAt: jobHold !== null ? new Date(jobHoldExpiresAtMs).toISOString() : null,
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
      this.active = { token, lease, timer, evidence, jobHold };
      jobHold = null; // owned by the active window from here on
      return { token, evidence };
    } catch (error) {
      if (fenceEngaged) this.controller.setWindowFence(null);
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
    else await this.closing;
  }

  private async closeInternal(token: string): Promise<void> {
    const active = this.active;
    if (active === null || !tokensEqual(token, active.token)) return;
    this.active = null;
    clearTimeout(active.timer);
    this.closing = this.restore(active).finally(() => { this.closing = null; });
    await this.closing;
  }

  private async restore(active: ActiveWindow): Promise<void> {
    try {
      // The window's fence may have a second left; it must outlast a slow lease release.
      this.controller.setWindowFence(CLOSE_FENCE_MS);
      await active.lease.release();
    } finally {
      this.controller.setWindowFence(null);
      // Released last: no job may start before the GPU work is fenced off again.
      if (active.jobHold !== null) await this.deps.jobHold?.release(active.jobHold.id);
    }
  }

  private async waitForDrain(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = this.now() + timeoutMs;
    while (true) {
      signal?.throwIfAborted();
      // Includes the CPU eval lane's work (INFER-597), which follows this fence.
      const state = this.controller.drainSnapshot();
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
    // When the first snapshot of the current unchanged run was in hand.
    let quietSince = 0;
    while (true) {
      signal?.throwIfAborted();
      const askedAt = this.monotonicNow();
      const snapshot = await this.deps.observeRunning();
      const canonical = JSON.stringify(
        [...snapshot].sort((a, b) => a.model.localeCompare(b.model)),
      );
      if (snapshot.some((entry) => TRANSITIONAL_STATES.has(entry.state))) {
        previous = null;
      } else if (canonical !== previous) {
        previous = canonical;
        quietSince = this.monotonicNow();
      } else if (askedAt - quietSince >= this.residencyQuietMs) {
        return JSON.parse(canonical) as Array<{ model: string; state: string; ttlSeconds: number | null }>;
      }
      if (this.now() >= deadline) {
        throw new MaintenanceWindowDrainError("llama-swap residency did not become stable before timeout");
      }
      await this.sleep(Math.min(100, Math.max(1, deadline - this.now())));
    }
  }
}
