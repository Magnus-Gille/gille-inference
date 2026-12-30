import {createHash} from "node:crypto";
import {describe, expect, it} from "vitest";
import {canonicalNative} from "../src/homeserver/accounted-host-issuer.js";
import {
  digestAccountedAllocationIntentV3,
  verifyAccountedAllocationIntentReceiptV3,
} from "../src/homeserver/accounted-allocation-intent-v3.js";
import {
  digestAccountedNativeEnvelopeV3,
  digestAccountedNativeRoleScopesV3,
} from "../src/homeserver/accounted-native-envelope-v3.js";
import {validateCgroupChannelV1} from "../src/homeserver/accounted-cgroup-channel-v3.js";
import {
  allocation,
  attemptId,
  bootId,
  challengeValue,
  configDigest,
  rawChannel,
  releaseDigest,
  revision,
  uuidA,
  uuidB,
  uuidC,
} from "./fixtures/accounted-kernel-fixture-v1.js";

const H = (n: string) => n.repeat(64);
const sha = (domain: string, value: unknown) =>
  createHash("sha256").update(domain + "\n" + canonicalNative(value)).digest("hex");
const DESCRIPTOR = "7d97cb1f350f1aaa25b9abfef518f5b8f5b42af77ace1dfa49216692e42f5bde";
const LEDGER_REVISION = H("f");

function expectCode(action: () => unknown, code: string) {
  try {
    action();
  } catch (error) {
    expect((error as {code?: unknown}).code).toBe(code);
    return;
  }
  throw new Error(`expected refusal with code ${code}, but the call succeeded`);
}

function intent(overrides: Record<string, unknown> = {}): any {
  const allocationBody = {
    chargedMemoryMaxBytes: 16 * 1024 * 1024,
    swapMaxBytes: 0,
    cpuQuotaMicros: 1000,
    cpuPeriodMicros: 100000,
    tasksMax: 4,
    addressSpaceLimitBytes: 128 * 1024 * 1024,
  };
  return {
    version: 1,
    host_boot_id: bootId,
    mandate_id: uuidA,
    native_attempt_id: attemptId,
    request_id: uuidB,
    policy_attempt_id: uuidC,
    lease_id: H("5"),
    owner_authorization_digest: H("6"),
    owner_allocation: {...allocationBody, digest: sha("gille-inference/accounted/owner-allocation/v1", allocationBody)},
    brokkr_source_revision: revision,
    brokkr_config_digest: H("7"),
    brokkr_release_digest: H("8"),
    descriptor_digest: DESCRIPTOR,
    issuer_release_digest: H("9"),
    producer_release_digest: H("a"),
    producer_config_digest: H("b"),
    allocated_from_boottime_ns: "1000000000",
    allocated_until_boottime_ns: "31100000000",
    ...overrides,
  };
}

function binding(overrides: Record<string, unknown> = {}): any {
  return {
    version: 1n,
    mandate_id: uuidA,
    native_attempt_id: attemptId,
    request_id: uuidB,
    policy_attempt_id: uuidC,
    challenge_digest: H("c"),
    owner_envelope_digest: H("d"),
    brokkr_source_revision: revision,
    brokkr_config_digest: H("7"),
    brokkr_release_digest: H("8"),
    descriptor_digest: DESCRIPTOR,
    issuer_release_digest: H("9"),
    producer_release_digest: H("a"),
    producer_config_digest: H("b"),
    boot_id: bootId,
    observer_instance_digest: H("1"),
    sequence: 1n,
    native_envelope_digest: H("2"),
    native_role_scopes_digest: H("3"),
    lease_id: H("5"),
    ledger_revision: LEDGER_REVISION,
    allocated_from_boottime_ns: 1000000000n,
    allocated_until_boottime_ns: 31100000000n,
    ...overrides,
  };
}

/** The shape `ledger.read()` returns: a reservation plus its ledger revision. */
function readReceipt(intentValue: any = intent(), overrides: Record<string, unknown> = {}): any {
  return {
    ledgerRevision: LEDGER_REVISION,
    hostBootId: bootId,
    reservation: {intent: intentValue, intentDigest: digestAccountedAllocationIntentV3(intentValue)},
    actualAllocationVerified: false,
    executionAuthorized: false,
    ...overrides,
  };
}

describe("verifyAccountedAllocationIntentReceiptV3", () => {
  it("accepts a receipt whose reservation matches the run binding", () => {
    const result = verifyAccountedAllocationIntentReceiptV3(binding(), readReceipt());
    expect(result).toEqual({
      leaseId: H("5"),
      ledgerRevision: LEDGER_REVISION,
      intentDigest: digestAccountedAllocationIntentV3(intent()),
      hostBootId: bootId,
      physicalEvidenceVerified: false,
      executionAuthorized: false,
    });
  });

  it("accepts a canonical run-binding string and a reserve receipt merged with its reservation", () => {
    const intentValue = intent();
    const receipt = {
      status: "reserved",
      reason: "intent_persisted",
      intentDigest: digestAccountedAllocationIntentV3(intentValue),
      ledgerRevision: LEDGER_REVISION,
      attemptConsumed: true,
      actualAllocationVerified: false,
      executionAuthorized: false,
      reservation: {intent: intentValue, intentDigest: digestAccountedAllocationIntentV3(intentValue)},
    };
    expect(verifyAccountedAllocationIntentReceiptV3(canonicalNative(binding()), receipt).leaseId).toBe(H("5"));
  });

  it("refuses a mismatched lease_id", () => {
    expectCode(
      () => verifyAccountedAllocationIntentReceiptV3(binding({lease_id: H("6")}), readReceipt()),
      "lease_receipt_lease_id_mismatch",
    );
    // A receipt-level lease_id that disagrees with its own reservation is
    // refused even when the binding matches the reservation.
    expectCode(
      () => verifyAccountedAllocationIntentReceiptV3(binding(), readReceipt(intent(), {lease_id: H("6")})),
      "lease_receipt_lease_id_mismatch",
    );
  });

  it("refuses a mismatched ledger_revision", () => {
    expectCode(
      () => verifyAccountedAllocationIntentReceiptV3(binding({ledger_revision: H("e")}), readReceipt()),
      "lease_receipt_ledger_revision_mismatch",
    );
    expectCode(
      () => verifyAccountedAllocationIntentReceiptV3(binding(), readReceipt(intent(), {ledgerRevision: H("e")})),
      "lease_receipt_ledger_revision_mismatch",
    );
  });

  it("refuses a mismatched host_boot_id", () => {
    expectCode(
      () => verifyAccountedAllocationIntentReceiptV3(binding({boot_id: "99999999-9999-4999-8999-999999999999"}), readReceipt()),
      "lease_receipt_host_boot_id_mismatch",
    );
    expectCode(
      () => verifyAccountedAllocationIntentReceiptV3(binding(), readReceipt(intent(), {hostBootId: "99999999-9999-4999-8999-999999999999"})),
      "lease_receipt_host_boot_id_mismatch",
    );
  });

  it("refuses a forged intent_digest and a swapped receipt with a recomputed digest", () => {
    const forged = readReceipt();
    forged.reservation.intentDigest = H("0");
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), forged), "lease_receipt_intent_digest_mismatch");

    // A different reservation, honestly digested, still does not bind this run.
    const swapped = readReceipt(intent({lease_id: H("c"), mandate_id: "55555555-5555-4555-8555-555555555555"}));
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), swapped), "lease_receipt_lease_id_mismatch");
    const swappedSameLease = readReceipt(intent({mandate_id: "55555555-5555-4555-8555-555555555555"}));
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), swappedSameLease), "lease_receipt_binding_mismatch");
  });

  it("refuses missing receipt fields", () => {
    const noRevision = readReceipt();
    delete noRevision.ledgerRevision;
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), noRevision), "lease_receipt_ledger_revision_missing");

    expectCode(
      () => verifyAccountedAllocationIntentReceiptV3(binding(), readReceipt(intent(), {reservation: null})),
      "lease_receipt_reservation_missing",
    );
    const noIntent = readReceipt();
    delete noIntent.reservation.intent;
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), noIntent), "lease_receipt_reservation_intent_missing");

    const noDigest = readReceipt();
    delete noDigest.reservation.intentDigest;
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), noDigest), "lease_receipt_intent_digest_missing");

    // A bare reserve() receipt carries no reservation, so it cannot bind a run.
    const bareReserve = {
      status: "reserved",
      reason: "intent_persisted",
      intentDigest: digestAccountedAllocationIntentV3(intent()),
      ledgerRevision: LEDGER_REVISION,
      attemptConsumed: true,
      actualAllocationVerified: false,
      executionAuthorized: false,
    };
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), bareReserve), "lease_receipt_reservation_missing");

    const refused = {...bareReserve, status: "refused", reason: "global_reservation_exists"};
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), refused), "lease_receipt_not_reserved");
  });

  it("refuses malformed bindings and receipts instead of coercing them", () => {
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding({lease_id: "not-a-digest"}), readReceipt()), "lease_receipt_binding_invalid");
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), null), "lease_receipt_invalid");
    expectCode(() => verifyAccountedAllocationIntentReceiptV3(binding(), readReceipt(intent(), {ledgerRevision: "xyz"})), "lease_receipt_ledger_revision_invalid");
  });
});

describe("cgroup channel allocation-intent receipt binding", () => {
  // A challenge/binding pair whose 35-second lease window a valid intent can
  // actually describe (the shared fixture's 950ns window cannot).
  function channelFixture() {
    const challenge = challengeValue({observedBoottimeNs: 200n, startedBoottimeLowerNs: 100n, stopByBoottimeNs: 35_000_000_100n});
    const challengeJson = canonicalNative(challenge);
    const runBindingValue = {
      version: 1n,
      mandate_id: uuidA,
      native_attempt_id: attemptId,
      request_id: uuidB,
      policy_attempt_id: uuidC,
      challenge_digest: createHash("sha256").update(challengeJson).digest("hex"),
      owner_envelope_digest: H("e"),
      brokkr_source_revision: revision,
      brokkr_config_digest: configDigest,
      brokkr_release_digest: releaseDigest,
      descriptor_digest: DESCRIPTOR,
      issuer_release_digest: H("f"),
      producer_release_digest: H("1"),
      producer_config_digest: H("2"),
      boot_id: bootId,
      observer_instance_digest: H("3"),
      sequence: 1n,
      native_envelope_digest: digestAccountedNativeEnvelopeV3(challenge.native_envelope),
      native_role_scopes_digest: digestAccountedNativeRoleScopesV3(challenge.native_role_scopes),
      lease_id: H("4"),
      ledger_revision: H("5"),
      allocated_from_boottime_ns: 100n,
      allocated_until_boottime_ns: 35_000_000_100n,
    };
    const channelIntent = intent({
      brokkr_config_digest: configDigest,
      brokkr_release_digest: releaseDigest,
      issuer_release_digest: H("f"),
      producer_release_digest: H("1"),
      producer_config_digest: H("2"),
      lease_id: H("4"),
      allocated_from_boottime_ns: "100",
      allocated_until_boottime_ns: "35000000100",
    });
    const receipt = {
      ledgerRevision: H("5"),
      hostBootId: bootId,
      reservation: {intent: channelIntent, intentDigest: digestAccountedAllocationIntentV3(channelIntent)},
      actualAllocationVerified: false,
      executionAuthorized: false,
    };
    const expected = {
      challengeJson,
      runBindingJson: canonicalNative(runBindingValue),
      allocation: allocation(),
      nowNs: 300n,
      maximumAgeNs: 5_000_000_000n,
    };
    return {challenge, expected, receipt, runBindingValue};
  }

  it("accepts a channel observation when the receipt matches the run binding", () => {
    const {challenge, expected, receipt} = channelFixture();
    expect(() => validateCgroupChannelV1(rawChannel(challenge, 100n, 200n), {...expected, allocationIntentReceipt: receipt})).not.toThrow();
    // Omitting the receipt preserves the previous behaviour for existing callers.
    expect(() => validateCgroupChannelV1(rawChannel(challenge, 100n, 200n), expected)).not.toThrow();
  });

  it("refuses a channel observation whose run binding lease_id does not match the receipt", () => {
    const {challenge, expected, receipt, runBindingValue} = channelFixture();
    const drifted = {...expected, runBindingJson: canonicalNative({...runBindingValue, lease_id: H("6")})};
    expectCode(
      () => validateCgroupChannelV1(rawChannel(challenge, 100n, 200n), {...drifted, allocationIntentReceipt: receipt}),
      "lease_receipt_lease_id_mismatch",
    );
  });

  it("refuses a channel observation whose run binding ledger_revision does not match the receipt", () => {
    const {challenge, expected, receipt, runBindingValue} = channelFixture();
    const drifted = {...expected, runBindingJson: canonicalNative({...runBindingValue, ledger_revision: H("9")})};
    expectCode(
      () => validateCgroupChannelV1(rawChannel(challenge, 100n, 200n), {...drifted, allocationIntentReceipt: receipt}),
      "lease_receipt_ledger_revision_mismatch",
    );
  });

  it("refuses a channel observation when the supplied receipt is missing its reservation", () => {
    const {challenge, expected} = channelFixture();
    expectCode(
      () => validateCgroupChannelV1(rawChannel(challenge, 100n, 200n), {...expected, allocationIntentReceipt: {ledgerRevision: H("5")}}),
      "lease_receipt_reservation_missing",
    );
  });
});
