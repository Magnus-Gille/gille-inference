import { afterEach, expect, it } from "vitest";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AdmissionController, AdmissionRejected } from "../src/homeserver/admission.js";

import { acquireGpuLease } from "../src/homeserver/gpu-lease.js";
import {
  GpuRecoveryPendingError, readClosedGpuRecoveryWitness, readGpuRecoveryFence,
} from "../src/homeserver/gpu-recovery-fence.js";

const scratch: string[] = [];
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "gpu-fence-"));
  scratch.push(parent);
  return { parent, uid: statSync(parent).uid, directory: join(parent, "fence") };
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const currentBoot = "11111111-2222-4333-8444-555555555555";
const runId = "1".repeat(32);
const deadlineNs = "30000000000";
const ready = JSON.stringify({ version: 1, bootId: currentBoot, state: "ready" });
const closed = JSON.stringify({
  version: 1, bootId: currentBoot, state: "closed", runId, deadlineNs,
}) + "\n";
const config = { maxInflight: 1, ownerQueueMaxMs: 100, retryAfterAtCapSeconds: 1 };
const owner = { lane: "owner", requestedModel: "fixture", keyInflight: 0, keyMaxParallel: 1 } as const;

it("does not start background GPU work after an exclusive drain", () => {
  const controller = new AdmissionController(config);
  controller.setMaintenanceMode(true, 1_000, "exclusive");
  expect(controller.tryAcquireBackground(() => {})).toBeNull();
});

function replaceWitness(directory: string, value: string): void {
  const temp = join(directory, ".next");
  writeFileSync(temp, value, { mode: 0o644, flag: "wx" });
  renameSync(temp, join(directory, "witness.json"));
}

it("keeps the production fence across local override and gateway reconstruction", async () => {
  const { directory, uid } = fixture();
  mkdirSync(directory);
  replaceWitness(directory, '{"version":1,"state":"restoring"}');
  const gpuRecoveryFenced = () => readGpuRecoveryFence(directory, uid, true, currentBoot);
  const start = () => new AdmissionController({ ...config, gpuRecoveryFenced });
  const a = start();
  a.setMaintenanceMode(false);
  await expect(a.acquire(owner)).rejects.toBeInstanceOf(AdmissionRejected);
  const restarted = start();
  expect(restarted.snapshot().maintenanceScope).toBe("exclusive");
  expect(restarted.tryAcquireBackground(() => {})).toBeNull();
  await expect(restarted.acquire({ ...owner, lane: "guest" })).rejects.toBeInstanceOf(AdmissionRejected);
  replaceWitness(directory, ready);
  const release = await restarted.acquire(owner);
  release();
});

it("requires a trusted positive witness on hosts using this contract", () => {
  const { directory, parent, uid } = fixture();
  expect(readGpuRecoveryFence(directory, uid, false, currentBoot)).toBe(false);
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(true);
  mkdirSync(directory, 0o755);
  expect(readGpuRecoveryFence(directory, uid, false, currentBoot)).toBe(true);
  const other = join(parent, "other");
  writeFileSync(other, ready);
  symlinkSync(other, join(directory, "witness.json"));
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(true);
  replaceWitness(directory, "bad record");
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(true);
  replaceWitness(directory, ready);
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(false);
  expect(readGpuRecoveryFence(directory, uid, true, null)).toBe(true);
  expect(readGpuRecoveryFence(directory, uid, true, "99999999-2222-4333-8444-555555555555")).toBe(true);
  replaceWitness(directory, ready.replace('"state":"ready"', '"state":"running","state":"ready"'));
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(true);
  replaceWitness(directory, ready + "\n");
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(false);
  expect(readGpuRecoveryFence(directory, uid + 1, true, currentBoot)).toBe(true);
  chmodSync(join(directory, "witness.json"), 0o666);
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(true);
  chmodSync(join(directory, "witness.json"), 0o644);
  chmodSync(directory, 0o777);
  expect(readGpuRecoveryFence(directory, uid, true, currentBoot)).toBe(true);
});

it("reads only the canonical current closed witness and returns a replacement-sensitive stamp", () => {
  const { directory, uid } = fixture();
  mkdirSync(directory);
  replaceWitness(directory, closed);
  const expected = { bootId: currentBoot, runId, deadlineNs };
  const first = readClosedGpuRecoveryWitness(directory, uid, currentBoot, expected);
  expect(first).toEqual(expect.any(String));
  expect(first?.length).toBeGreaterThan(0);

  replaceWitness(directory, closed);
  const second = readClosedGpuRecoveryWitness(directory, uid, currentBoot, expected);
  expect(second).toEqual(expect.any(String));
  expect(second).not.toBe(first);
});

it("rejects ready, mismatched, noncanonical, linked, and misowned closed witnesses", () => {
  const { directory, parent, uid } = fixture();
  mkdirSync(directory);
  const expected = { bootId: currentBoot, runId, deadlineNs };
  replaceWitness(directory, ready);
  expect(readClosedGpuRecoveryWitness(directory, uid, currentBoot, expected)).toBeNull();
  replaceWitness(directory, closed.replace(`"runId":"${runId}"`, `"runId":"${"2".repeat(32)}"`));
  expect(readClosedGpuRecoveryWitness(directory, uid, currentBoot, expected)).toBeNull();
  replaceWitness(directory, closed.slice(0, -1));
  expect(readClosedGpuRecoveryWitness(directory, uid, currentBoot, expected)).toBeNull();
  replaceWitness(directory, `${closed}\n`);
  expect(readClosedGpuRecoveryWitness(directory, uid, currentBoot, expected)).toBeNull();
  const outside = join(parent, "outside.json");
  writeFileSync(outside, closed);
  rmSync(join(directory, "witness.json"));
  symlinkSync(outside, join(directory, "witness.json"));
  expect(readClosedGpuRecoveryWitness(directory, uid, currentBoot, expected)).toBeNull();
  replaceWitness(directory, closed);
  expect(readClosedGpuRecoveryWitness(directory, uid + 1, currentBoot, expected)).toBeNull();
  expect(readClosedGpuRecoveryWitness(directory, uid, "99999999-2222-4333-8444-555555555555", expected)).toBeNull();
});

it("refuses direct GPU leases when the host witness is fenced", async () => {
  const { directory, parent, uid } = fixture();
  const dir = join(parent, "leases");
  const recoveryFenced = () => readGpuRecoveryFence(directory, uid, true, currentBoot);
  await expect(acquireGpuLease({ dir, model: "fixture", recoveryFenced })).rejects.toBeInstanceOf(GpuRecoveryPendingError);
  expect(existsSync(dir)).toBe(false);
  mkdirSync(directory);
  replaceWitness(directory, ready);
  const lease = await acquireGpuLease({ dir, model: "fixture", recoveryFenced });
  await lease.release();
  expect(readdirSync(dir)).toEqual([]);
});

it("rechecks the host fence after taking the canonical lease and drops the ticket on refusal", async () => {
  const { parent } = fixture();
  const dir = join(parent, "leases");
  const recoveryFenced = () => existsSync(join(dir, ".holder"));
  await expect(acquireGpuLease({ dir, model: "fixture", recoveryFenced })).rejects.toBeInstanceOf(GpuRecoveryPendingError);
  expect(readdirSync(dir)).toEqual([]);
});

it("drains administrative model mutations without letting new ones cross the fence", () => {
  const controller = new AdmissionController(config);
  const release = controller.beginHostModelMutation();
  expect(controller.snapshot().inflight).toBe(1);
  controller.setMaintenanceMode(true, 1_000, "exclusive");
  expect(() => controller.beginHostModelMutation()).toThrow(AdmissionRejected);
  release();
  expect(controller.snapshot().inflight).toBe(0);
});
