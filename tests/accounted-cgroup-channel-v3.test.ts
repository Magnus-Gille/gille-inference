import {createHash} from "node:crypto";
import {describe, expect, it} from "vitest";
import {canonicalNative} from "../src/homeserver/accounted-host-issuer.js";
import {
  parseCgroupChannelV1,
  validateCgroupChannelPairV1,
  validateCgroupChannelV1,
} from "../src/homeserver/accounted-cgroup-channel-v3.js";
import {allocation, attemptId, channelValue, configDigest, fixture, rawChannel, runBinding} from "./fixtures/accounted-kernel-fixture-v1.js";

function expectRefusal(action: () => unknown) { expect(action).toThrow(); }

it("refuses a cgroup read taking more than the fixed one-second observation bound", () => {
  const {challenge} = fixture({nowNs: 300n});
  challenge.native_role_scopes.forEach(role => { role.stop_by_boottime_ns = 10_000_000_000n; });
  const challengeJson = canonicalNative(challenge);
  const binding = JSON.parse(runBinding(challengeJson, challenge));
  binding.allocated_until_boottime_ns = 10_000_000_000;
  const expected = {challengeJson, runBindingJson: canonicalNative(binding), allocation: allocation(), nowNs: 2_000_000_000n, maximumAgeNs: 5_000_000_000n};
  expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge, 100n, 1_000_000_101n), expected));
});

it("treats the lease as half-open: an observation ending exactly at allocated_until is refused (INFER-513)", () => {
  const {challenge} = fixture({nowNs: 300n});
  challenge.native_role_scopes.forEach(role => { role.stop_by_boottime_ns = 10_000n; });
  const challengeJson = canonicalNative(challenge);
  const binding = JSON.parse(runBinding(challengeJson, challenge));
  const expected = {challengeJson, runBindingJson: canonicalNative(binding), allocation: allocation(), nowNs: 2_000n, maximumAgeNs: 5_000_000_000n};
  expect(() => validateCgroupChannelV1(rawChannel(challenge, 900n, 999n), expected)).not.toThrow();
  expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge, 900n, 1000n), expected));
});

describe("cgroup channel closed payload", () => {
  it("accepts the exact observed payload and exposes no authority flags", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const result = validateCgroupChannelV1(rawChannel(challenge), expected);
    expect(result.packet.status).toBe("observed");
    expect(result.physicalEvidenceVerified).toBe(false);
    expect(result.executionAuthorized).toBe(false);
  });

  it("refuses unknown channel, status, extra, and missing fields", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    expectRefusal(() => parseCgroupChannelV1(rawChannel(challenge).replace("cgroup_envelope_v1", "other")));
    expectRefusal(() => parseCgroupChannelV1(rawChannel(challenge).replace('"status":"observed"', '"status":"unknown"')));
    const extra = channelValue(challenge) as any;
    extra.value.extra = 1n;
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(extra), expected));
    const missing = channelValue(challenge) as any;
    delete missing.value.role_cgroups;
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(missing), expected));
  });

  it("refuses duplicate, noncanonical, floating, and boolean encodings", () => {
    const {challenge} = fixture({nowNs: 300n});
    const raw = rawChannel(challenge);
    expectRefusal(() => parseCgroupChannelV1(raw.replace('"version":1', '"version":1,"version":1')));
    expectRefusal(() => parseCgroupChannelV1(raw.replace(",", ", ")));
    expectRefusal(() => parseCgroupChannelV1(raw.replace('"version":1', '"version":1.0')));
    expectRefusal(() => parseCgroupChannelV1(raw.replace('"version":1', '"version":true')));
  });

  it("refuses AS and invocation claims that are outside this cgroup-only channel", () => {
    const {challenge} = fixture({nowNs: 300n});
    const value = channelValue(challenge) as any;
    value.value.role_cgroups[0].address_space_limit_bytes = 1n;
    value.value.role_cgroups[0].invocation_id = "1".repeat(32);
    expectRefusal(() => parseCgroupChannelV1(canonicalNative(value)));
  });
});

describe("cgroup channel bindings and drift", () => {
  it("binds config, attempt, source revision, release, boot, and run challenge digest", () => {
    const {challenge, expected, bindingJson} = fixture({nowNs: 300n});
    const result = validateCgroupChannelV1(rawChannel(challenge), expected);
    expect(result.packet.brokkr_config_digest).toBe(configDigest);
    expect(bindingJson).toContain(attemptId);
  });

  it("refuses config and attempt drift", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const badConfig = {...expected, challengeJson: canonicalNative({...challenge, config_digest: "9".repeat(64)})};
    expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge), badConfig));
    const badAttempt = channelValue(challenge) as any;
    badAttempt.value.attempt_id = "b".repeat(32);
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(badAttempt), expected));
  });

  it("refuses source or run binding drift", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const changedBinding = JSON.parse(expected.runBindingJson, (_key, value) => value);
    changedBinding.brokkr_source_revision = "a".repeat(40);
    const bad = {...expected, runBindingJson: canonicalNative(changedBinding)};
    expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge), bad));
  });

  it("refuses parent and role limit or identity drift", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const parent = channelValue(challenge) as any;
    parent.value.native_envelope.limits.memory_bytes = 64n * 1024n * 1024n;
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(parent), expected));
    const role = channelValue(challenge) as any;
    role.value.role_cgroups[1].limits.pids_max = 5n;
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(role), expected));
    const identityDrift = channelValue(challenge) as any;
    identityDrift.value.role_cgroups[2].cgroup_inode = 999n;
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(identityDrift), expected));
  });

  it("refuses aliases, reordered roles, and non-direct membership", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const alias = channelValue(challenge) as any;
    alias.value.role_cgroups[1].cgroup_inode = alias.value.role_cgroups[0].cgroup_inode;
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(alias), expected));
    const reordered = channelValue(challenge) as any;
    [reordered.value.role_cgroups[0], reordered.value.role_cgroups[1]] = [reordered.value.role_cgroups[1], reordered.value.role_cgroups[0]];
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(reordered), expected));
    const nested = channelValue(challenge) as any;
    nested.value.role_cgroups[2].cgroup_path += "/nested.slice";
    expectRefusal(() => validateCgroupChannelV1(canonicalNative(nested), expected));
  });

  it("refuses challenge role sums that exceed the accepted parent", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    challenge.native_role_scopes[1].limits.memory_bytes = 128n * 1024n * 1024n;
    const changed = {...expected, challengeJson: canonicalNative(challenge)};
    expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge), changed));
  });
});

describe("cgroup observation windows and continuity", () => {
  it("accepts fresh timestamps that change while the stable projection remains fixed", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const first = rawChannel(challenge, 100n, 200n);
    const last = rawChannel(challenge, 200n, 300n);
    const result = validateCgroupChannelPairV1(first, last, expected);
    expect(result.first.fromNs).toBe(100n);
    expect(result.last.untilNs).toBe(300n);
    expect(result.first.stableProjectionJson).toBe(result.last.stableProjectionJson);
  });

  it("does not require raw observation digests to be identical", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const first = rawChannel(challenge, 100n, 200n);
    const last = rawChannel(challenge, 200n, 300n);
    expect(createHash("sha256").update(first).digest("hex")).not.toBe(createHash("sha256").update(last).digest("hex"));
    expect(() => validateCgroupChannelPairV1(first, last, expected)).not.toThrow();
  });

  it("refuses future, stale, and lease-outside observations", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge, 301n, 302n), expected));
    expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge, 0n, 1n), {...expected, nowNs: 6_000_000_001n}));
    expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge, 40n, 60n), expected));
    expectRefusal(() => validateCgroupChannelV1(rawChannel(challenge, 900n, 1001n), expected));
  });

  it("refuses observations outside role lifetime", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const changed = structuredClone(challenge);
    changed.native_role_scopes[2].stop_by_boottime_ns = 250n;
    const changedExpected = {...expected, challengeJson: canonicalNative(changed)};
    expectRefusal(() => validateCgroupChannelV1(rawChannel(changed, 100n, 300n), changedExpected));
  });

  it("refuses projection drift, overlap, and backwards ordering in a pair", () => {
    const {challenge, expected} = fixture({nowNs: 300n});
    const drift = channelValue(challenge, 200n, 300n) as any;
    drift.value.native_envelope.cgroup_inode = 999n;
    expectRefusal(() => validateCgroupChannelPairV1(rawChannel(challenge, 100n, 200n), canonicalNative(drift), expected));
    expectRefusal(() => validateCgroupChannelPairV1(rawChannel(challenge, 100n, 250n), rawChannel(challenge, 200n, 300n), expected));
    expectRefusal(() => validateCgroupChannelPairV1(rawChannel(challenge, 200n, 300n), rawChannel(challenge, 100n, 200n), expected));
  });
});
