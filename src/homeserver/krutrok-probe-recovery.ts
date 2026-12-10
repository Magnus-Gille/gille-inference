import type { ChildProcess } from "node:child_process";
import { addAbortSignal, type Readable, type Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { isGpuRecoveryRun } from "./gpu-recovery-fence.js";
import { KRUTROK_OPERATOR_ORIGIN } from "./krutrok-operator-socket.js";
import { parseProbeHealth, sameIds, type KrutrokProtectedInventory } from "./krutrok-protected-state.js";
import { readBounded } from "./strix-residency.js";

const MAX_REQUEST = 190;

/** Only call for the still-owned child started with detached: true in this diagnostic. */
export function stopKrutrokRecoveryGroup(child: ChildProcess): void {
  if (child.pid === undefined || child.pid < 2 || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function observeKrutrokRecovery(
  requests: Readable,
  replies: Writable,
  options: { fetch: typeof fetch; apiKey: string; inventory: KrutrokProtectedInventory; signal: AbortSignal },
): Promise<void> {
  const signal = options.signal;
  signal.throwIfAborted();
  let wire = Buffer.alloc(0);
  for await (const chunk of addAbortSignal(signal, requests)) {
    if (!Buffer.isBuffer(chunk) || wire.length + chunk.length > MAX_REQUEST) {
      throw new Error("Krutrök recovery request exceeded its frame bound");
    }
    wire = Buffer.concat([wire, chunk]);
  }
  signal.throwIfAborted();
  if (wire.length === 0 || wire.indexOf(10) !== wire.length - 1) {
    throw new Error("expected one complete Krutrök recovery frame");
  }
  const frame = wire.subarray(0, -1).toString("latin1");
  const parts = frame.split(" ");
  const [action, nonce, bootId, runId, deadlineNs, leaseDigest] = parts;
  const run = { bootId, runId, deadlineNs };
  if (parts.length !== 6 || action !== "observe-recovery" || nonce?.length !== 16 || !/^[0-9a-f]{16}$/.test(nonce)
    || !isGpuRecoveryRun(run) || leaseDigest?.length !== 64 || !/^[0-9a-f]{64}$/.test(leaseDigest)) {
    throw new Error("malformed Krutrök recovery frame");
  }
  const response = await options.fetch(KRUTROK_OPERATOR_ORIGIN + "/admin/maintenance/window", {
    method: "POST",
    headers: { authorization: "Bearer " + options.apiKey, "content-type": "application/json" },
    body: JSON.stringify({ action, ...run, leaseDigest }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
    redirect: "error",
    cache: "no-store",
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Krutrök recovery observation was refused");
  }
  const proof = JSON.parse(await readBounded(response, 64 * 1024)) as unknown;
  if (typeof proof !== "object" || proof === null || Array.isArray(proof)) {
    throw new Error("invalid Krutrök recovery observation");
  }
  const fields = proof as Record<string, unknown>;
  const mutex = fields["mutexState"];
  if (Object.keys(fields).length !== 7 || fields["observed"] !== true
    || fields["bootId"] !== bootId || fields["runId"] !== runId || fields["deadlineNs"] !== deadlineNs
    || fields["leaseDigest"] !== leaseDigest || (mutex !== "absent" && mutex !== "matched")) {
    throw new Error("Krutrök recovery observation did not match the requested run and lease");
  }
  const health = parseProbeHealth(fields["probeHealth"]);
  const inventory = options.inventory;
  if (!Number.isSafeInteger(health.oomKills) || !sameIds(health.residentModels, inventory.residentModels)
    || (health.imageModels === null || inventory.imageModels === null
      ? health.imageModels !== inventory.imageModels : !sameIds(health.imageModels, inventory.imageModels))) {
    throw new Error("Krutrök recovery observation did not match the approved inventory");
  }
  signal.throwIfAborted();
  const written = finished(replies, { readable: false, signal, cleanup: true });
  replies.end([frame, mutex, String(health.oomKills)].join(" ") + "\n");
  await written;
}
