import type { ChildProcess } from "node:child_process";
import { addAbortSignal, type Readable, type Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { isGpuRecoveryRun } from "./gpu-recovery-fence.js";
import { KRUTROK_OPERATOR_ORIGIN } from "./krutrok-operator-socket.js";
import { parseProbeHealth, sameIds, type KrutrokProtectedInventory } from "./krutrok-protected-state.js";
import { readBounded } from "./strix-residency.js";

const MAX_REQUEST = 190;
const MAX_QUARANTINE_REQUEST = 257;
const DIGEST = /^[0-9a-f]{64}$/;

export interface QuarantineObservationBinding {
  bootId: string;
  runId: string;
  leaseRootDigest: string;
  requireAbsent?: boolean;
  afterRetention?: { leaseDigest: string; deadlineNs: string };
}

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
  options: { fetch: typeof fetch; apiKey: string; inventory: KrutrokProtectedInventory; signal: AbortSignal;
    quarantine?: QuarantineObservationBinding },
): Promise<{ leaseDigest: string; deadlineNs: string }> {
  const { signal, quarantine } = options;
  const maximum = quarantine === undefined ? MAX_REQUEST : MAX_QUARANTINE_REQUEST;
  signal.throwIfAborted();
  let wire = Buffer.alloc(0);
  for await (const chunk of addAbortSignal(signal, requests)) {
    if (!Buffer.isBuffer(chunk) || wire.length + chunk.length > maximum) {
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
  const [action, nonce, bootId, runId, deadlineNs, leaseDigest, leaseRootDigest] = parts;
  const run = { bootId, runId, deadlineNs };
  if (parts.length !== (quarantine === undefined ? 6 : 7)
    || action !== (quarantine === undefined ? "observe-recovery" : "observe-quarantine")
    || nonce === undefined || !/^[0-9a-f]{16}$/.test(nonce)
    || !isGpuRecoveryRun(run) || leaseDigest === undefined || !DIGEST.test(leaseDigest)
    || (quarantine !== undefined && (bootId !== quarantine.bootId || runId !== quarantine.runId
      || leaseRootDigest === undefined || !DIGEST.test(leaseRootDigest) || leaseRootDigest !== quarantine.leaseRootDigest
      || (quarantine.afterRetention !== undefined && (leaseDigest !== quarantine.afterRetention.leaseDigest
        || run.deadlineNs !== quarantine.afterRetention.deadlineNs))))) {
    throw new Error("malformed or unbound Krutrök recovery frame");
  }
  const response = await options.fetch(KRUTROK_OPERATOR_ORIGIN + "/admin/maintenance/window", {
    method: "POST",
    headers: { authorization: "Bearer " + options.apiKey, "content-type": "application/json" },
    body: JSON.stringify({ action, ...run, leaseDigest,
      ...(leaseRootDigest === undefined ? {} : { leaseRootDigest }) }),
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
  if (Object.keys(fields).length !== (quarantine === undefined ? 7 : 8) || fields["observed"] !== true
    || fields["bootId"] !== bootId || fields["runId"] !== runId || fields["deadlineNs"] !== deadlineNs
    || fields["leaseDigest"] !== leaseDigest || fields["leaseRootDigest"] !== leaseRootDigest
    || (mutex !== "absent" && (mutex !== "matched" || quarantine?.requireAbsent === true
      || quarantine?.afterRetention !== undefined))) {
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
  return { leaseDigest, deadlineNs: run.deadlineNs };
}
