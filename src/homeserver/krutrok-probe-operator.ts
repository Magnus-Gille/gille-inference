/** Owner-invoked entry point for the approved, local Krutrök accounting probe. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createKrutrokOperatorFetch, KRUTROK_OPERATOR_ORIGIN } from "./krutrok-operator-socket.js";
import { runKrutrokMaintenanceBridge, type KrutrokMaintenanceBridgeDependencies } from "./krutrok-maintenance-bridge.js";
import { approvedInventory } from "./krutrok-protected-state.js";
import { observeKrutrokRecovery, stopKrutrokRecoveryGroup } from "./krutrok-probe-recovery.js";
import { digestGpuLeaseRootIdentity } from "./gpu-lease-observation.js";

const STAGE = "/run/krutrok-gpu-supervisor";
const DIGEST = z.string().regex(/^[0-9a-f]{64}$/);
const INPUT_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const SUPERVISOR_REAP_MS = 5_000;
const operatorSchema = z.object({
  version: z.literal(1),
  launcherSha256: DIGEST,
  approvalSha256: DIGEST,
  gatewayUid: z.number().int().min(1).max(4_294_967_294),
  ttlSeconds: z.number().int().min(1).max(86_400),
  drainTimeoutSeconds: z.number().int().min(1).max(600),
  abortBeforeExpirySeconds: z.number().int().min(1),
  inventory: z.unknown(),
}).strict();
const quarantineBindingSchema = z.object({
  version: z.literal(1),
  operation: z.enum(["retain-orphan", "restore-quarantined"]),
  operatorSha256: DIGEST,
  launchSha256: DIGEST,
  bootId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
  runId: z.string().regex(/^[0-9a-f]{32}$/),
  gatewayUid: z.number().int().min(1).max(2_147_483_647),
  notAfterEpochMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  leaseRoot: z.tuple([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    z.number().int().positive().max(Number.MAX_SAFE_INTEGER)]),
  resumeIntentSha256: DIGEST.nullable().optional(),
});

function checkStage(): void {
  for (const path of ["/", "/run", STAGE]) {
    const st = lstatSync(path);
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) !== 0
      || (path === STAGE && (st.mode & 0o777) !== 0o700)) {
      throw new Error("unsafe Krutrök supervisor staging directory");
    }
  }
}

function verifiedBytes(fd: number, digest: string, maximum: number, mode: number): Buffer {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n
    || (before.mode & 0o7777n) !== BigInt(mode) || before.size <= 0n || before.size > BigInt(maximum)) {
    throw new Error("unsafe Krutrök supervisor input");
  }
  const bytes = Buffer.alloc(Number(before.size));
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (count === 0) throw new Error("truncated Krutrök supervisor input");
    offset += count;
  }
  const after = fstatSync(fd, { bigint: true });
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
    || createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error("Krutrök supervisor input does not match its approved digest");
  }
  return bytes;
}

function readApprovedJson(path: string, digest: string): unknown {
  const fd = openSync(path, INPUT_FLAGS);
  try {
    return JSON.parse(verifiedBytes(fd, digest, 16_384, 0o600).toString("utf8")) as unknown;
  } finally {
    closeSync(fd);
  }
}

function startSupervisor(archive: number, approvalDigest: string, expiresAt: number,
                         deadlineAt: number, signal: AbortSignal): ReturnType<KrutrokMaintenanceBridgeDependencies["startSupervisor"]> {
  signal.throwIfAborted();
  const reapAfter = expiresAt - Date.now() + SUPERVISOR_REAP_MS;
  if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now() || deadlineAt >= expiresAt
    || !Number.isSafeInteger(reapAfter) || reapAfter <= 0 || reapAfter > 86_405_000) {
    throw new Error("invalid Krutrök supervisor deadline");
  }
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-B", "/proc/self/fd/5", approvalDigest, String(deadlineAt)], {
    // Terminal signals belong to the operator. The peer only receives cooperative cancellation.
    detached: true,
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: "/nonexistent" },
    stdio: ["ignore", "inherit", "inherit", "pipe", "pipe", archive],
  });
  const replies = child.stdio[3];
  const requests = child.stdio[4];
  if (!(replies instanceof Writable) || !(requests instanceof Readable)) {
    child.kill("SIGKILL");
    throw new Error("Krutrök supervisor did not receive its control descriptors");
  }

  replies.on("error", (error) => requests.destroy(error));

  let ready = false;
  let cancelled = false;
  const cancel = (): void => {
    if (ready && signal.aborted && !cancelled) {
      cancelled = true;
      child.kill("SIGUSR1");
    }
  };
  const observePeer = (): void => {
    if (requests.readableLength === 0) return;
    ready = true;
    requests.removeListener("readable", observePeer);
    cancel();
  };
  requests.on("readable", observePeer);
  signal.addEventListener("abort", cancel, { once: true });
  const reapTimer = setTimeout(() => child.kill("SIGKILL"), reapAfter);
  reapTimer.unref();
  const completion = new Promise<number>((resolve) => {
    const finish = (code: number): void => {
      clearTimeout(reapTimer);
      signal.removeEventListener("abort", cancel);
      requests.removeListener("readable", observePeer);
      resolve(code);
    };
    child.once("error", () => finish(1));
    child.once("exit", (code) => finish(code ?? 1));
  });
  return { requests, replies, completion };
}

function approvedOperatorPlan(operatorDigest: string, apiKey: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (process.platform !== "linux" || process.getuid?.() !== 0 || process.geteuid?.() !== 0) {
    throw new Error("Krutrök probe requires the approved Linux root operator");
  }
  if (!DIGEST.safeParse(operatorDigest).success || !apiKey || process.execArgv.length > 0
    || Object.keys(process.env).some((key) => /^(?:NODE_OPTIONS|NODE_USE_ENV_PROXY|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)$/i.test(key))) {
    throw new Error("Krutrök probe requires an approved operator digest and a clean operator environment");
  }
  checkStage();
  return operatorSchema.parse(readApprovedJson(`${STAGE}/operator.json`, operatorDigest));
}

export async function runApprovedKrutrokProbe(operatorDigest: string, apiKey: string, signal: AbortSignal) {
  const plan = approvedOperatorPlan(operatorDigest, apiKey, signal);
  if (plan.abortBeforeExpirySeconds >= plan.ttlSeconds) {
    throw new Error("Krutrök probe requires a bounded cleanup reserve");
  }
  const inventory = approvedInventory(plan.inventory);
  const approval = z.object({ notAfterEpochMs: z.number().int().min(1).max(8_640_000_000_000_000) })
    .parse(readApprovedJson(`${STAGE}/approval.json`, plan.approvalSha256));
  const archive = openSync(`${STAGE}/krutrok-probe.pyz`, INPUT_FLAGS);
  let completion: Promise<number> | undefined;
  try {
    verifiedBytes(archive, plan.launcherSha256, 512 * 1024, 0o400);
    return await runKrutrokMaintenanceBridge({
      baseUrl: KRUTROK_OPERATOR_ORIGIN, ttlSeconds: plan.ttlSeconds, drainTimeoutSeconds: plan.drainTimeoutSeconds,
      abortBeforeExpirySeconds: plan.abortBeforeExpirySeconds,
    }, {
      apiKey,
      fetch: createKrutrokOperatorFetch(plan.gatewayUid),
      signal,
      approvedInventory: inventory,
      approvedExpiresAt: new Date(approval.notAfterEpochMs).toISOString(),
      startSupervisor: (opened, workSignal, deadlineAt) => {
        const peer = startSupervisor(archive, plan.approvalSha256, Date.parse(opened.expiresAt), deadlineAt, workSignal);
        completion = peer.completion;
        return peer;
      },
    });
  } finally {
    closeSync(archive);
    // After any transport failure, wait for the bounded host peer. Its durable fence
    // remains in place if peer exit occurs without verified retirement.
    await completion;
  }
}

export function runApprovedKrutrokRecoveryObservation(
  operatorDigest: string, apiKey: string, signal: AbortSignal,
): Promise<void> {
  return runRecoveryOperator(operatorDigest, apiKey, signal);
}

export function runApprovedKrutrokOrphanRetention(
  operatorDigest: string, recoveryDigest: string, apiKey: string, signal: AbortSignal,
): Promise<void> {
  return runRecoveryOperator(operatorDigest, apiKey, signal, { digest: recoveryDigest, restoreOnly: false });
}

export function runApprovedKrutrokOrphanRestoration(
  operatorDigest: string, readinessDigest: string, apiKey: string, signal: AbortSignal,
): Promise<void> {
  return runRecoveryOperator(operatorDigest, apiKey, signal, { digest: readinessDigest, restoreOnly: true });
}

async function runRecoveryOperator(
  operatorDigest: string, apiKey: string, signal: AbortSignal,
  operation?: { digest: string; restoreOnly: boolean },
): Promise<void> {
  const plan = approvedOperatorPlan(operatorDigest, apiKey, signal);
  const inventory = approvedInventory(plan.inventory);
  if (operation !== undefined && (!DIGEST.safeParse(operation.digest).success || operation.digest === plan.approvalSha256)) {
    throw new Error("Krutrök orphan recovery requires a distinct approved recovery digest");
  }
  const restoreOnly = operation?.restoreOnly === true;
  const approvalName = restoreOnly ? "readiness-approval.json" : "quarantine-approval.json";
  const recovery = operation === undefined ? undefined
    : quarantineBindingSchema.parse(readApprovedJson(`${STAGE}/${approvalName}`, operation.digest));
  if (recovery !== undefined && (recovery.operation !== (restoreOnly ? "restore-quarantined" : "retain-orphan")
    || recovery.operatorSha256 !== operatorDigest || recovery.launchSha256 !== plan.approvalSha256
    || recovery.gatewayUid !== plan.gatewayUid || recovery.notAfterEpochMs <= Date.now()
    || (restoreOnly && recovery.resumeIntentSha256 == null))) {
    throw new Error("Krutrök orphan recovery did not match the live operator approval");
  }
  const leaseRootDigest = recovery === undefined ? null
    : digestGpuLeaseRootIdentity({ dev: recovery.leaseRoot[0], ino: recovery.leaseRoot[1] });
  const quarantine = recovery === undefined || leaseRootDigest === null ? undefined
    : { bootId: recovery.bootId, runId: recovery.runId, leaseRootDigest, requireAbsent: restoreOnly };
  if (recovery !== undefined && quarantine === undefined) throw new Error("invalid approved lease root");
  const archive = openSync(`${STAGE}/krutrok-probe.pyz`, INPUT_FLAGS);
  try {
    verifiedBytes(archive, plan.launcherSha256, 512 * 1024, 0o400);
    const fetch = createKrutrokOperatorFetch(plan.gatewayUid);
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(recovery === undefined ? 18_000 : 35_000)]);
    bounded.throwIfAborted();
    const command = operation === undefined ? ["--observe-recovery", plan.approvalSha256]
      : [restoreOnly ? "--restore-quarantined" : "--quarantine-orphan",
        operatorDigest, plan.approvalSha256, operation.digest];
    const child = spawn("/usr/bin/python3", ["-I", "-S", "-B", "/proc/self/fd/5", ...command], {
      detached: true,
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: "/nonexistent" },
      stdio: ["ignore", "inherit", "inherit", "pipe", "pipe", archive,
        ...(recovery === undefined ? [] : ["pipe", "pipe"] as const)],
    });
    let childError: Error | undefined;
    child.on("error", (error) => { childError = error; });
    const completion = new Promise<number | null>((resolve) => child.once("close", resolve));
    let stopRequested = false;
    const stop = (): void => {
      if (stopRequested) return;
      stopRequested = true;
      try {
        stopKrutrokRecoveryGroup(child);
      } catch {
        childError ??= new Error("could not stop the Krutrök recovery process group");
      }
    };
    bounded.addEventListener("abort", stop, { once: true });
    try {
      const [replies, requests] = [child.stdio[3], child.stdio[4]];
      if (!(replies instanceof Writable) || !(requests instanceof Readable)) {
        throw new Error("Krutrök recovery peer did not receive its control descriptors");
      }
      const options = { fetch, inventory, signal: bounded, apiKey };
      if (quarantine === undefined) {
        await observeKrutrokRecovery(requests, replies, options);
      } else {
        const descriptors: ReadonlyArray<Readable | Writable | null | undefined> = child.stdio;
        const [finalReplies, finalRequests] = [descriptors[6], descriptors[7]];
        if (!(finalReplies instanceof Writable) || !(finalRequests instanceof Readable)) {
          throw new Error("Krutrök quarantine peer did not receive its second control pair");
        }
        const first = await observeKrutrokRecovery(requests, replies, { ...options, quarantine });
        await observeKrutrokRecovery(finalRequests, finalReplies, {
          ...options, quarantine: { ...quarantine, afterRetention: first },
        });
      }
      if (await completion !== 0 || childError) throw new Error("Krutrök recovery peer failed");
      bounded.throwIfAborted();
    } finally {
      bounded.removeEventListener("abort", stop);
      stop();
      await completion;
    }
  } finally {
    closeSync(archive);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const observe = args[0] === "--observe-recovery";
  const quarantine = args[0] === "--quarantine-orphan";
  const restore = args[0] === "--restore-quarantined";
  const operatorDigest = args[observe || quarantine || restore ? 1 : 0];
  if (operatorDigest === undefined || args.length !== (quarantine || restore ? 3 : observe ? 2 : 1)) {
    console.error("usage: node krutrok-probe-operator.mjs [--observe-recovery] OPERATOR_SHA256"
      + " | --quarantine-orphan OPERATOR_SHA256 RECOVERY_SHA256"
      + " | --restore-quarantined OPERATOR_SHA256 READINESS_SHA256");
    process.exitCode = 2;
    return;
  }
  const cancelled = new AbortController();
  const requestCancel = (): void => cancelled.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, requestCancel);
  try {
    const apiKey = process.env.M5_MAINTENANCE_KEY ?? "";
    if (quarantine) {
      await runApprovedKrutrokOrphanRetention(operatorDigest, args[2]!, apiKey, cancelled.signal);
    } else if (restore) {
      await runApprovedKrutrokOrphanRestoration(operatorDigest, args[2]!, apiKey, cancelled.signal);
    } else if (observe) {
      await runApprovedKrutrokRecoveryObservation(operatorDigest, apiKey, cancelled.signal);
    } else {
      const receipt = await runApprovedKrutrokProbe(operatorDigest, apiKey, cancelled.signal);
      console.log(JSON.stringify(receipt));
      process.exitCode = receipt.childExitCode;
    }
  } catch {
    // A gateway error body is not safe for the operator receipt or logs.
    console.error("Krutrök probe failed. Check gateway and host recovery state before another attempt.");
    process.exitCode = 1;
  } finally {
    for (const name of signals) process.removeListener(name, requestCancel);
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
