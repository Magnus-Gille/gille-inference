/**
 * Whether this gateway is busy, published for `m5-restart-guard` (INFER-681), which decides whether
 * the M5 may take its nightly planned restart. Root can then see a model hold, a maintenance fence
 * and inference without an admin key.
 *
 * Contract (docs/m5-restart-guard.md, read by deploy/restart-guard/m5-restart-guard.py):
 *   {"schema": "home-gateway-activity/v1", "written_at_ms": int, "started_at_ms": int,
 *    "last_inference_at_ms": int | null, "inflight": int, "queued": int, "async_jobs": int | null,
 *    "model_hold": bool, "maintenance": "off" | "guest" | "exclusive"}
 * `async_jobs` is null when a job store could not be read; the reader then assumes the gateway is
 * busy, as it does for a missing or old file. Counts, flags and times only: no model, key or content.
 *
 * The file is replaced atomically, mode 0600, in the gateway's own RuntimeDirectory, which systemd
 * removes when the gateway stops.
 */

import { closeSync, constants as fsConstants, existsSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const GATEWAY_ACTIVITY_SCHEMA = "home-gateway-activity/v1";
export const DEFAULT_GATEWAY_ACTIVITY_PATH = "/run/home-gateway/activity.json";
export const GATEWAY_ACTIVITY_INTERVAL_MS = 15_000;

export interface GatewayActivity {
  lastInferenceAtMs: number | null;
  inflight: number;
  queued: number;
  asyncJobs: number | null;
  modelHold: boolean;
  maintenance: "off" | "guest" | "exclusive";
}

export interface GatewayActivityPublisher {
  publish(): boolean;
  stop(): void;
}

function writeActivity(path: string, text: string): void {
  const tmp = join(dirname(path), `.activity.${process.pid}.tmp`);
  try { unlinkSync(tmp); } catch { /* normally absent */ }
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * Publish now and then every `intervalMs`. Returns null where the directory does not exist (a
 * development machine, or a unit without RuntimeDirectory=home-gateway). A failed read or write is
 * logged once until it works again; the old file then ages and the reader stops trusting it.
 */
export function startGatewayActivityPublisher(
  read: () => GatewayActivity,
  options: { path?: string; intervalMs?: number; now?: () => number; log?: (message: string) => void } = {},
): GatewayActivityPublisher | null {
  const path = options.path ?? DEFAULT_GATEWAY_ACTIVITY_PATH;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.warn(message));
  if (!existsSync(dirname(path))) return null;
  const startedAtMs = now();
  let failing = false;
  const publish = (): boolean => {
    try {
      const a = read();
      writeActivity(path, `${JSON.stringify({
        schema: GATEWAY_ACTIVITY_SCHEMA,
        written_at_ms: now(),
        started_at_ms: startedAtMs,
        last_inference_at_ms: a.lastInferenceAtMs,
        inflight: a.inflight,
        queued: a.queued,
        async_jobs: a.asyncJobs,
        model_hold: a.modelHold,
        maintenance: a.maintenance,
      })}\n`);
      failing = false;
      return true;
    } catch (err) {
      if (!failing) log(`[activity-file] cannot publish gateway activity (${(err as NodeJS.ErrnoException).code ?? "error"}); planned restarts wait until it works again`);
      failing = true;
      return false;
    }
  };
  publish();
  const timer = setInterval(publish, options.intervalMs ?? GATEWAY_ACTIVITY_INTERVAL_MS);
  timer.unref();
  return { publish, stop: () => clearInterval(timer) };
}
