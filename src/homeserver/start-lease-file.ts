/**
 * The gateway's half of the INFER-604 start fence: model cold starts this gateway has admitted (or
 * is deciding about), published for the M5 job queue daemon `m5-jobd`.
 *
 * m5-jobd marks a job `starting` in its ledger, then reads this file; the gateway writes this file
 * (its own candidate included) before it reads the job slice, the ledger and host memory. Of two
 * concurrent starts, at least one therefore sees the other and backs off.
 *
 * Contract (docs/m5-jobs.md, read by deploy/m5-jobs/m5-jobd.py):
 *   {"schema": "home-gateway-start-leases/v1",
 *    "leases": [{"model": str, "budget_bytes": int >= 0 | "unknown", "expires_at_ms": int}]}
 * One entry per model (the latest expiry wins). m5-jobd treats anything else as an unknown cold
 * start and starts nothing. The file is replaced atomically (write a private temp file, rename), is
 * mode 0600 in the gateway's own RuntimeDirectory, and holds model ids and sizes only.
 */

import { closeSync, constants as fsConstants, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PublishedStart } from "./host-memory-admission.js";

export const START_LEASES_SCHEMA = "home-gateway-start-leases/v1";
export const DEFAULT_START_LEASES_PATH = "/run/home-gateway/start-leases.json";

export function renderStartLeases(starts: readonly PublishedStart[], budgets: ReadonlyMap<string, number>): string {
  const byModel = new Map<string, number>();
  for (const s of starts) {
    if (!Number.isFinite(s.expiresAtMs)) continue;
    // Only configured model ids are written; anything else (a caller's raw string) is "unknown".
    const key = budgets.has(s.model) ? s.model : "unknown";
    byModel.set(key, Math.max(byModel.get(key) ?? 0, Math.ceil(s.expiresAtMs)));
  }
  const leases = [...byModel].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([model, exp]) => ({
    model: model.slice(0, 128),
    budget_bytes: model === "unknown" ? "unknown" as const : budgets.get(model) ?? "unknown",
    expires_at_ms: exp,
  }));
  return `${JSON.stringify({ schema: START_LEASES_SCHEMA, leases })}\n`;
}

export class StartLeaseFile {
  private seq = 0;
  /**
   * Cold-start candidates still being decided (published before the decision's reads). Every
   * write includes them, so a rewrite from the lease registry (another request releasing its lease
   * meanwhile) can never drop a pending candidate from the fence.
   */
  private readonly pending = new Map<number, PublishedStart>();
  private pendingSeq = 0;

  constructor(
    readonly path: string,
    private readonly budgets: ReadonlyMap<string, number>,
    private readonly log: (message: string) => void = (m) => console.warn(m),
  ) {}

  /** Add a pending candidate and publish it with `starts`; returns its handle, or null on failure. */
  publishPending(candidate: PublishedStart, starts: readonly PublishedStart[]): number | null {
    const id = ++this.pendingSeq;
    this.pending.set(id, candidate);
    if (this.write(starts)) return id;
    this.pending.delete(id);
    return null;
  }

  /** Drop a pending candidate (decided) and publish `starts`. */
  settlePending(id: number | null, starts: readonly PublishedStart[]): boolean {
    if (id !== null) this.pending.delete(id);
    return this.write(starts);
  }

  /** Forget a pending candidate without writing (the caller writes next). */
  dropPending(id: number | null): void {
    if (id !== null) this.pending.delete(id);
  }

  /**
   * Replace the file with `starts` plus every pending candidate. Returns false (and logs the
   * error class once per call) on failure.
   */
  write(starts: readonly PublishedStart[]): boolean {
    const text = renderStartLeases([...starts, ...this.pending.values()], this.budgets);
    const tmp = join(dirname(this.path), `.start-leases.${process.pid}.${++this.seq}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
      const data = Buffer.from(text, "utf8");
      let off = 0;
      while (off < data.length) {
        const n = writeSync(fd, data, off, data.length - off);
        if (n <= 0) throw new Error("short write");
        off += n;
      }
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, this.path);
      return true;
    } catch (err) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* already failing */ }
      }
      try { unlinkSync(tmp); } catch { /* may not exist */ }
      const code = (err as NodeJS.ErrnoException).code ?? "error";
      this.log(`[start-fence] cannot write the start-lease file (${code})`);
      return false;
    }
  }
}
