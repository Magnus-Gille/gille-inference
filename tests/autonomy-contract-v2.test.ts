import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  digestJson,
  validateJournalV2,
  validateJournalV2Prefix,
} from "../src/homeserver/autonomy-contract-v1.js";

const root = new URL("../contracts/grimnir-autonomy-v2/", import.meta.url).pathname;
const fixture = (name: string): any => JSON.parse(readFileSync(join(root, "fixtures", name), "utf8"));
const artifact = (name: string): any => JSON.parse(readFileSync(join(root, name), "utf8"));

function rechain(journal: any): void {
  let previous: string | null = null;
  for (const entry of journal.entries) {
    entry.previous_receipt_digest = previous;
    entry.receipt_digest = digestJson(entry, "receipt_digest");
    previous = entry.receipt_digest;
  }
}

/** Recompute every digest after an edit, so that only the rule under test can reject the journal. */
function reseal(input: { journal: any; constitution: any; coverage: any; attestations: any }): void {
  const { journal, constitution, coverage, attestations } = input;
  constitution.constitution_digest = digestJson(constitution, "constitution_digest");
  coverage.registry_digest = digestJson(coverage, "registry_digest");
  for (const entry of attestations.attestations) entry.attestation_digest = digestJson(entry, "attestation_digest");
  attestations.registry_digest = digestJson(attestations, "registry_digest");
  journal.constitution_digest = constitution.constitution_digest;
  journal.binding.admission_coverage_digest = coverage.registry_digest;
  journal.binding_digest = digestJson(journal.binding);
  for (const entry of journal.entries) entry.binding_digest = journal.binding_digest;
  rechain(journal);
}

describe("ADR-008 journal-v2 conformance", () => {
  const constitution = artifact("constitution.json");
  const coverage = fixture("coverage-armed-canary.json");
  const attestations = artifact("owner-attestations.json");

  it.each([
    "journal-happy-commit.json",
    "journal-r-exact-revert.json",
    "journal-r-forward-recovery.json",
    "journal-terminally-blocked.json",
  ])("accepts the exact merged upstream fixture %s", (name) => {
    expect(validateJournalV2(fixture(name), constitution, coverage, attestations)).toMatchObject({
      terminal: expect.any(String),
    });
  });

  it("rejects watch receipt after the 300 second apply/readback/verify budget", () => {
    const journal = fixture("journal-happy-commit.json");
    journal.entries.find((entry: any) => entry.phase === "watch").recorded_at = "2026-07-27T00:05:00.001Z";
    rechain(journal);
    expect(() => validateJournalV2(journal, constitution, coverage, attestations)).toThrow(/apply.*budget/);
  });

  it("rejects an interrupted prefix whose apply receipt alone exceeded the 300 second budget", () => {
    const journal = fixture("journal-happy-commit.json");
    journal.entries = journal.entries.slice(0, 2);
    journal.entries[1].recorded_at = "2026-07-27T00:05:00.001Z";
    rechain(journal);
    expect(() => validateJournalV2(journal, constitution, coverage, attestations)).toThrow(/apply receipt.*budget/);
  });

  it("rejects commit before 3600 seconds and after the 300 second grace", () => {
    const early = fixture("journal-happy-commit.json");
    early.entries.at(-1).recorded_at = "2026-07-27T01:04:59.999Z";
    rechain(early);
    expect(() => validateJournalV2(early, constitution, coverage, attestations)).toThrow(/minimum durable watch/);

    const late = fixture("journal-happy-commit.json");
    late.entries.find((entry: any) => entry.phase === "verify").recorded_at = "2026-07-27T00:04:59Z";
    late.entries.find((entry: any) => entry.phase === "watch").recorded_at = "2026-07-27T00:04:59Z";
    late.entries.at(-1).recorded_at = "2026-07-27T01:09:59.001Z";
    rechain(late);
    expect(() => validateJournalV2(late, constitution, coverage, attestations)).toThrow(/post-watch grace/);
  });

  type Parts = { journal: any; constitution: any; coverage: any; attestations: any };
  const row = (parts: Parts) => parts.coverage.domains.find((candidate: any) => candidate.domain === parts.journal.domain);
  const attestation = (parts: Parts) =>
    parts.attestations.attestations.find((candidate: any) => candidate.domain === parts.journal.domain);
  const phase = (parts: Parts, name: string) => parts.journal.entries.find((entry: any) => entry.phase === name);

  it.each<[reason: string, name: string, edit: (parts: Parts) => void]>([
    ["malformed journal envelope", "happy-commit", (p) => { p.journal.extensions = ["x"]; }],
    ["journal domain is not an approved class", "happy-commit", (p) => { p.constitution.autonomous_classes = []; }],
    ["invalid closed journal binding", "happy-commit", (p) => { p.journal.binding.canary.watch_deadline = "2026-07-27T01:00:00Z"; }],
    ["journal binding identities invalid", "happy-commit", (p) => { p.journal.binding.watchdog_identity = p.journal.binding.controller_identity; }],
    ["journal binding formats invalid", "happy-commit", (p) => { p.journal.binding.candidate_digest = "sha256:short"; }],
    ["journal immutable binding mismatch", "happy-commit", (p) => { p.journal.binding.canary.target_count = 2; }],
    ["journal immutable binding mismatch", "happy-commit", (p) => { p.journal.binding.recovery.class = "R-forward"; }],
    ["journal admission coverage mismatch", "happy-commit", (p) => { p.coverage.global_state = "disarmed"; }],
    ["invalid closed journal coverage row", "happy-commit", (p) => { row(p).extra = true; }],
    ["invalid closed journal coverage binding", "happy-commit", (p) => { row(p).bindings[0].extra = true; }],
    ["journal exact owner-controlled coverage binding mismatch", "happy-commit", (p) => { row(p).coverage = "armed-fleet"; }],
    ["journal exact owner-controlled coverage binding mismatch", "happy-commit", (p) => {
      p.journal.binding.writer_owner = "another-writer";
      row(p).bindings[0].writer_owner = "another-writer";
    }],
    ["journal owner attestation registry mismatch", "happy-commit", (p) => { p.attestations.extensions = ["x"]; }],
    ["invalid closed journal owner attestation", "happy-commit", (p) => { attestation(p).extra = true; }],
    ["journal exact target owner attestation mismatch", "happy-commit", (p) => { attestation(p).configuration_owner = "someone-else"; }],
    ["journal authority identity does not match coverage", "happy-commit", (p) => { p.journal.binding.watchdog_identity = "another-watchdog"; }],
    ["journal deadline exceeds constitutional bound", "happy-commit", (p) => { p.journal.binding.deadline = "2026-07-29T00:00:00Z"; }],
    ["malformed or tampered journal receipt", "happy-commit", (p) => { phase(p, "verify").outcome = "applied"; }],
    ["malformed or tampered journal receipt", "happy-commit", (p) => { phase(p, "verify").entry_id = phase(p, "apply").entry_id; }],
    ["invalid journal quarantine or terminal reason", "happy-commit", (p) => { phase(p, "verify").quarantine.state = "maybe"; }],
    ["journal content references are not opaque", "happy-commit", (p) => { phase(p, "verify").content_refs = ["ref:/etc/passwd"]; }],
    ["illegal journal transition prepare -> verify", "happy-commit", (p) => {
      p.journal.entries.splice(1, 1);
      p.journal.entries.forEach((entry: any, index: number) => { entry.sequence = index + 1; });
    }],
    ["late admission or mutation phase", "happy-commit", (p) => { phase(p, "commit").recorded_at = "2026-07-27T01:10:00.001Z"; }],
    ["journal executor role mismatch", "r-exact-revert", (p) => { phase(p, "revert").executor_identity = p.journal.binding.controller_identity; }],
    ["unknown was not declared by controller or watchdog", "r-exact-revert", (p) => { phase(p, "unknown").executor_identity = p.journal.binding.recovery_worker_identity; }],
    ["terminal or recovery reason is missing", "r-exact-revert", (p) => { phase(p, "disarm").terminal_reason_digest = null; }],
    ["terminally blocked attempt is not quarantined", "terminally-blocked", (p) => { phase(p, "terminally-blocked").quarantine.state = "not-applicable"; }],
    ["invalid recovery coverage transition", "r-exact-revert", (p) => { phase(p, "disarm").coverage_transition.to_state = "armed-fleet"; }],
    ["invalid recovery coverage transition", "r-exact-revert", (p) => { phase(p, "disarm").coverage_transition.from_state = "armed-fleet"; }],
    ["invalid recovery coverage transition", "r-exact-revert", (p) => { phase(p, "disarm").coverage_transition.target_scope_digest = `sha256:${"9".repeat(64)}`; }],
    ["invalid recovery coverage transition", "r-exact-revert", (p) => { phase(p, "disarm").coverage_transition.actor_identity = p.journal.binding.controller_identity; }],
    ["non-recovery phase changed coverage", "r-exact-revert", (p) => { phase(p, "apply").coverage_transition = phase(p, "disarm").coverage_transition; }],
    ["journal does not start prepared", "r-exact-revert", (p) => {
      p.journal.entries.shift();
      p.journal.entries.forEach((entry: any, index: number) => { entry.sequence = index + 1; });
    }],
    ["journal has no explicit terminal state", "happy-commit", (p) => { p.journal.entries.pop(); }],
    ["R-forward disarm lacks recover and quarantine", "r-forward-recovery", (p) => { phase(p, "quarantine").quarantine.state = "not-applicable"; }],
  ])("rejects a fully re-sealed journal: %s", (reason, name, edit) => {
    const parts: Parts = structuredClone({ journal: fixture(`journal-${name}.json`), constitution, coverage, attestations });
    const validate = () => validateJournalV2(parts.journal, parts.constitution, parts.coverage, parts.attestations);
    reseal(parts);
    expect(validate).not.toThrow();
    edit(parts);
    reseal(parts);
    expect(validate).toThrow(`ADR-008 authorization rejected: ${reason}`);
  });

  it.each<[reason: string, edit: (journal: any) => void]>([
    ["journal constitution binding mismatch", (journal) => { journal.constitution_digest = `sha256:${"0".repeat(64)}`; }],
    ["journal immutable binding mismatch", (journal) => { journal.binding_digest = `sha256:${"0".repeat(64)}`; }],
    ["malformed or tampered journal receipt", (journal) => {
      const verify = journal.entries.find((entry: any) => entry.phase === "verify");
      verify.previous_receipt_digest = `sha256:${"0".repeat(64)}`;
      verify.receipt_digest = digestJson(verify, "receipt_digest");
    }],
  ])("rejects a journal whose own digests do not match: %s", (reason, edit) => {
    const journal = fixture("journal-happy-commit.json");
    edit(journal);
    expect(() => validateJournalV2(journal, constitution, coverage, attestations)).toThrow(reason);
  });

  it("rejects a prefix that commits without a watch receipt", () => {
    const journal = fixture("journal-happy-commit.json");
    journal.entries = [{ ...journal.entries.at(-1), sequence: 1, recorded_at: "2026-07-27T00:00:01Z" }];
    rechain(journal);
    expect(() => validateJournalV2Prefix(journal, constitution, coverage, attestations)).toThrow("commit lacks durable watch receipt");
  });
});
