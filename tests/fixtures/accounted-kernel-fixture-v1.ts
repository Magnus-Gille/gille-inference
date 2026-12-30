import {createHash} from "node:crypto";
import {canonicalNative} from "../../src/homeserver/accounted-host-issuer.js";
import {digestAccountedNativeEnvelopeV3,digestAccountedNativeRoleScopesV3} from "../../src/homeserver/accounted-native-envelope-v3.js";

// Shared kernel/cgroup test builders for the accounted-* suites. The defaults
// below reproduce the original per-file builders exactly; callers that need a
// different digest or window pass explicit overrides instead of redefining
// the builder.

export const attemptId = "a".repeat(32);
export const parentUnit = `brokkr_accounted_${attemptId}.slice`;
export const parentPath = `/${parentUnit}`;
export const workerUnit = `brokkr-accounted-eval-${attemptId}.service`;
export const observerUnit = `brokkr-accounted-observer-${attemptId}.service`;
export const recoveryUnit = `brokkr-accounted-recovery-${attemptId}.service`;
export const bootId = "11111111-1111-4111-8111-111111111111";
export const uuidA = "22222222-2222-4222-8222-222222222222";
export const uuidB = "33333333-3333-4333-8333-333333333333";
export const uuidC = "44444444-4444-4444-8444-444444444444";
export const revision = "b".repeat(40);
export const configDigest = "c".repeat(64);
export const releaseDigest = "d".repeat(64);
export const descriptor = "7d97cb1f350f1aaa25b9abfef518f5b8f5b42af77ace1dfa49216692e42f5bde";

export const parentLimits = () => ({memory_bytes: 128n * 1024n * 1024n, cpu_quota_us: 9000n, cpu_period_us: 100000n, pids_max: 12n, swap_bytes: 0n});
export const childLimits = (memory: bigint, cpu: bigint, pids: bigint) => ({memory_bytes: memory, cpu_quota_us: cpu, cpu_period_us: 100000n, pids_max: pids, swap_bytes: 0n});
export const workerLimits = () => childLimits(64n * 1024n * 1024n, 2000n, 4n);
export const observerLimits = () => childLimits(32n * 1024n * 1024n, 1000n, 4n);
export const recoveryLimits = () => childLimits(32n * 1024n * 1024n, 1000n, 4n);

export function identity(path: string, inode: bigint, invocation: string) { return {boot_id: bootId, invocation_id: invocation, cgroup_path: path, cgroup_device: 77n, cgroup_inode: inode, namespace_inodes: {mnt: inode + 10n, net: inode + 11n, ipc: inode + 12n, pid: inode === 101n ? 114n : 115n}}; }

export interface ChallengeValueOverrides {
  observedBoottimeNs?: bigint;
  releaseId?: string;
  configDigest?: string;
  startedBoottimeLowerNs?: bigint;
  stopByBoottimeNs?: bigint;
}

export function challengeValue(overrides: ChallengeValueOverrides = {}) {
  const observed = overrides.observedBoottimeNs ?? 200n;
  const releaseId = overrides.releaseId ?? releaseDigest;
  const cfgDigest = overrides.configDigest ?? configDigest;
  const started = overrides.startedBoottimeLowerNs ?? 50n;
  const stopBy = overrides.stopByBoottimeNs ?? 500n;
  const wi = identity(`${parentPath}/${workerUnit}`, 101n, "1".repeat(32));
  return {version: 2n, attempt_id: attemptId, unit: workerUnit, source_revision: revision, release_id: releaseId, config_digest: cfgDigest, descriptor_digest: descriptor,
    identity: wi, limits: {memory_bytes: 64n * 1024n * 1024n, cpu_quota_us: 2000n, cpu_period_us: 100000n, pids_max: 4n}, observed_boottime_ns: observed,
    native_envelope: {version: 1n, unit: parentUnit, cgroup_path: parentPath, cgroup_device: 77n, cgroup_inode: 100n, limits: parentLimits()},
    native_role_scopes: [
      {role: "worker" as const, unit: workerUnit, identity: wi, limits: workerLimits(), address_space_limit_bytes: 16n * 1024n * 1024n, started_boottime_lower_ns: started, stop_by_boottime_ns: stopBy},
      {role: "observer" as const, unit: observerUnit, identity: identity(`${parentPath}/${observerUnit}`, 102n, "2".repeat(32)), limits: observerLimits(), address_space_limit_bytes: 16n * 1024n * 1024n, started_boottime_lower_ns: started, stop_by_boottime_ns: stopBy},
      {role: "recovery" as const, unit: recoveryUnit, identity: identity(`${parentPath}/${recoveryUnit}`, 103n, "3".repeat(32)), limits: recoveryLimits(), address_space_limit_bytes: 16n * 1024n * 1024n, started_boottime_lower_ns: started, stop_by_boottime_ns: stopBy},
    ]};
}

export function allocation() { return {chargedMemoryMaxBytes: 128 * 1024 * 1024, swapMaxBytes: 0, cpuQuotaMicros: 9000, cpuPeriodMicros: 100000, tasksMax: 12, addressSpaceLimitBytes: 16 * 1024 * 1024}; }

export function runBinding(challengeJson: string, challenge: ReturnType<typeof challengeValue>) {
  return canonicalNative({version: 1n, mandate_id: uuidA, native_attempt_id: attemptId, request_id: uuidB, policy_attempt_id: uuidC,
    challenge_digest: createHash("sha256").update(challengeJson).digest("hex"), owner_envelope_digest: "e".repeat(64), brokkr_source_revision: revision, brokkr_config_digest: configDigest, brokkr_release_digest: releaseDigest,
    descriptor_digest: descriptor, issuer_release_digest: "f".repeat(64), producer_release_digest: "1".repeat(64), producer_config_digest: "2".repeat(64), boot_id: bootId, observer_instance_digest: "3".repeat(64), sequence: 1n,
    native_envelope_digest: digestAccountedNativeEnvelopeV3(challenge.native_envelope), native_role_scopes_digest: digestAccountedNativeRoleScopesV3(challenge.native_role_scopes), lease_id: "4".repeat(64), ledger_revision: "5".repeat(64), allocated_from_boottime_ns: 50n, allocated_until_boottime_ns: 1000n});
}

export interface FixtureOverrides {
  nowNs?: bigint;
}

export function fixture(overrides: FixtureOverrides = {}) {
  const challenge = challengeValue(), challengeJson = canonicalNative(challenge);
  const bindingJson = runBinding(challengeJson, challenge);
  const expected = {challengeJson, runBindingJson: bindingJson, allocation: allocation(), nowNs: overrides.nowNs ?? 400n, maximumAgeNs: 5_000_000_000n};
  return {challenge, challengeJson, bindingJson, expected};
}

// Kernel-counters callers historically used this name for the same builder.
export const expectedValue = fixture;

export function roleScopes(challenge: ReturnType<typeof challengeValue>) { return challenge.native_role_scopes.map(r => ({role: r.role, unit: r.unit, cgroup_path: r.identity.cgroup_path, cgroup_device: r.identity.cgroup_device, cgroup_inode: r.identity.cgroup_inode, limits: r.limits})); }

// The cgroup_envelope_v1 channel projection of a challenge.
export function channelValue(challenge: ReturnType<typeof challengeValue>, from = 100n, until = 200n) {
  return {version: 1n, status: "observed" as const, channel: "cgroup_envelope_v1" as const, brokkr_config_digest: configDigest,
    value: {version: 1n, kind: "cgroup_envelope_observation" as const, attempt_id: attemptId,
      native_envelope: challenge.native_envelope, role_cgroups: roleScopes(challenge),
      observed_from_boottime_ns: from, observed_until_boottime_ns: until}};
}

export function rawChannel(challenge: ReturnType<typeof challengeValue>, from = 100n, until = 200n) {
  return canonicalNative(channelValue(challenge, from, until));
}

export const cpu = (n: bigint) => `usage_usec ${100n+n}\nuser_usec ${80n+n}\nsystem_usec 7\nnr_periods ${10n+n}\nnr_throttled ${2n+n}\nthrottled_usec ${5n+n}\nnr_bursts ${n}\nburst_usec ${n}`;
export const memoryStat = (n: bigint) => `anon ${10n+n}\nfile ${20n+n}\nkernel ${30n+n}\nsock ${n}`;
export const memoryEvents = (n: bigint) => `low ${n}\nhigh ${n}\nmax ${n}\noom ${n}\noom_kill ${n}\noom_group_kill ${n}`;
const pidsEvents = (n: bigint) => `max ${n}`;
export function makePacket(from = 100n, until = 200n, counterBase = 0n) {
  const {challenge} = fixture();
  const scopes = [{scope: "parent", cgroup_device: 77n, cgroup_inode: 100n, memoryLimit: 128n * 1024n * 1024n, pidsLimit: 12n},
    {scope: "worker", cgroup_device: 77n, cgroup_inode: 101n, memoryLimit: 64n * 1024n * 1024n, pidsLimit: 4n},
    {scope: "observer", cgroup_device: 77n, cgroup_inode: 102n, memoryLimit: 32n * 1024n * 1024n, pidsLimit: 4n},
    {scope: "recovery", cgroup_device: 77n, cgroup_inode: 103n, memoryLimit: 32n * 1024n * 1024n, pidsLimit: 4n}];
  const makePass = (base: bigint, lo: bigint, hi: bigint) => ({observed_from_boottime_ns: lo, observed_until_boottime_ns: hi,
      scope_samples: scopes.map((s, i) => ({scope: s.scope, cgroup_device: s.cgroup_device, cgroup_inode: s.cgroup_inode, cpu_stat: cpu(base + BigInt(i)), memory_stat: memoryStat(base), memory_current: String(1_000_000n + base), memory_events_local: memoryEvents(base), pids_current: String(2n), pids_events_local: pidsEvents(base)}))});
  return {version: 1n, status: "observed" as const, channel: "cgroup_kernel_charges_v1" as const, brokkr_config_digest: configDigest,
    value: {version: 1n, kind: "cgroup_kernel_charges_observation" as const, attempt_id: attemptId, native_envelope: challenge.native_envelope, role_cgroups: roleScopes(challenge),
      observed_from_boottime_ns: from, observed_until_boottime_ns: until, passes: [makePass(counterBase, from + 10n, from + 20n), makePass(counterBase + 1n, from + 70n, from + 80n)]}};
}
export function canonicalPacket(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null || typeof value !== "object") return String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalPacket).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonicalPacket((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
export function raw(packet = makePacket()) { return canonicalPacket(packet); }
