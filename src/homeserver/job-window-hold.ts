/**
 * INFER-604: the exclusive GPU maintenance window holds the M5 job queue (`m5-jobd`) for its whole
 * lifetime. While a hold is active `m5-jobd` starts no job, and it refuses the hold while a job
 * runs (or its slice state is unknown), so an evaluation load never lands on top of a batch job.
 *
 * Protocol: one newline-terminated JSON request per connection on the root daemon's AF_UNIX socket
 * (`/run/m5-jobs/sock/jobd.sock`, ACL for `gille-gateway`), one newline-terminated JSON response.
 */
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { statSync } from "node:fs";
import { JOB_SLICE_DIR } from "./job-memory.js";

export const DEFAULT_JOBD_SOCKET = "/run/m5-jobs/sock/jobd.sock";
const FRAME_MAX = 32 * 1024;

/** The requested hold is longer than m5-jobd's ceiling; no hold was taken. */
export class JobQueueHoldTooLongError extends RangeError {
  constructor(readonly maxTtlS: number) {
    super(`the M5 job queue holds at most ${maxTtlS}s; shorten the window`);
    this.name = "JobQueueHoldTooLongError";
  }
}

export class JobQueueHoldError extends Error {}

export interface JobQueueHold {
  id: string;
  /** Seconds actually granted (may be less than asked: m5-jobd caps a hold at its max_hold_s). */
  ttlS: number;
}

export interface JobWindowHold {
  /**
   * Holds the job queue for up to `ttlS` seconds. Returns the hold, or null when the job queue is
   * not installed (and job enforcement is off). Throws JobQueueHoldError when it cannot prove it.
   */
  hold(ttlS: number): Promise<JobQueueHold | null>;
  /** Best effort: the hold also expires on its own. */
  release(id: string): Promise<void>;
}

/** One request/response exchange with m5-jobd. Rejects with a code-carrying error on socket faults. */
export function jobdRequest(
  socketPath: string,
  request: Record<string, unknown>,
  timeoutMs = 2_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const sock = connect({ path: socketPath });
    let buf = "";
    let done = false;
    const finish = (err: Error | null, value?: Record<string, unknown>): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err !== null) reject(err);
      else resolve(value!);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error("m5-jobd timeout"), { code: "ETIMEDOUT" })), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify(request)}\n`));
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > FRAME_MAX) return finish(new Error("m5-jobd response too large"));
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const parsed: unknown = JSON.parse(buf.slice(0, nl));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return finish(new Error("m5-jobd response is not an object"));
        }
        finish(null, parsed as Record<string, unknown>);
      } catch {
        finish(new Error("m5-jobd response is not JSON"));
      }
    });
    sock.on("error", (err) => finish(err));
    sock.on("close", () => finish(new Error("m5-jobd closed the connection without a response")));
  });
}

function isEnoent(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export interface SocketJobWindowHoldOptions {
  socketPath?: string;
  sliceDir?: string;
  /** With job enforcement on, a missing queue is a fault, never "not installed". */
  jobEnforce: boolean;
  request?: typeof jobdRequest;
}

export class SocketJobWindowHold implements JobWindowHold {
  private readonly socketPath: string;
  private readonly sliceDir: string;
  private readonly request: typeof jobdRequest;

  constructor(private readonly options: SocketJobWindowHoldOptions) {
    this.socketPath = options.socketPath ?? DEFAULT_JOBD_SOCKET;
    this.sliceDir = options.sliceDir ?? JOB_SLICE_DIR;
    this.request = options.request ?? jobdRequest;
  }

  async hold(ttlS: number): Promise<JobQueueHold | null> {
    const asked = Math.max(10, Math.ceil(ttlS));
    const holdId = randomUUID();
    let response: Record<string, unknown>;
    try {
      response = await this.request(this.socketPath, { op: "window_hold", id: holdId, ttl_s: asked, allow_running: false });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && !this.options.jobEnforce && isEnoent(this.sliceDir)) return null;
      // INFER-622: m5-jobd may have recorded the hold before a timeout or disconnect.
      await this.release(holdId);
      throw new JobQueueHoldError("the M5 job queue could not be held (no answer from m5-jobd)");
    }
    // Longer than the daemon's ceiling: a shorter hold could not cover the window, so none is
    // taken (the queue is not paused for a window that will not open) and the caller is told the
    // maximum.
    const max = response.max_ttl_s;
    if (response.ok !== true && response.error === "bad_ttl"
      && typeof max === "number" && Number.isSafeInteger(max) && max >= 10 && max < asked) {
      throw new JobQueueHoldTooLongError(max);
    }
    if (response.ok === true && typeof response.id === "string" && response.id.length > 0) return { id: response.id, ttlS: asked };
    if (response.ok === true) {
      await this.release(holdId);
      throw new JobQueueHoldError("the M5 job queue returned a malformed hold receipt");
    }
    const reason = typeof response.error === "string" && /^[a-z_]{1,40}$/.test(response.error) ? response.error : "refused";
    throw new JobQueueHoldError(
      reason === "jobs_active"
        ? "batch jobs are running on the M5, so an exclusive window cannot open now"
        : `the M5 job queue refused the hold (${reason})`,
    );
  }

  async release(id: string): Promise<void> {
    try {
      await this.request(this.socketPath, { op: "window_release", id });
    } catch {
      // The hold expires on its own at its TTL.
    }
  }
}
