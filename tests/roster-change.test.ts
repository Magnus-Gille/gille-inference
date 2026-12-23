import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { renderManualEntry } from "../src/homeserver/manual-promotion.js";
import {
  attestationFor,
  gatewayToolChoiceNoneStripped,
  grantOnlyPolicyLists,
  sameActiveExclusiveWindow,
  grantOnlyListed,
  lastEnvValue,
  parseRosterConfig,
  ROSTER_LIMITS,
  windowHoldCovers,
  residencyMatches,
  resolvedLlamaSpec,
  resolveSpecText,
  restoreTarget,
  rosterFinishChecks,
  rosterWindowTtlSeconds,
  versionMatchesCommit,
} from "../src/homeserver/roster-change.js";
import { evidenceDir, writableByOthers } from "../scripts/roster-change.js";

// Procedure tests pin the first reviewed config (INFER-574, grant-only add); the live
// deploy/roster/current.json changes per roster change and is checked separately below.
const CONFIG_TEXT = readFileSync(new URL("./fixtures/roster-infer-574.json", import.meta.url), "utf8");
const CURRENT_TEXT = readFileSync(new URL("../deploy/roster/current.json", import.meta.url), "utf8");
const CONFIG = parseRosterConfig(CONFIG_TEXT);
const SPEC_TEXT = readFileSync(new URL(`../${CONFIG.spec}`, import.meta.url), "utf8");
const COMMIT = "74e7f44650e264c311e777cd894e24f9847dc050";

describe("roster config", () => {
  it("parses the reviewed live config and resolves its spec", () => {
    const current = parseRosterConfig(CURRENT_TEXT);
    const spec = readFileSync(new URL(`../${current.spec}`, import.meta.url), "utf8");
    const resolved = resolvedLlamaSpec(spec, current);
    expect(resolved.gguf.startsWith("/home/magnus/models/")).toBe(true);
    // INFER-647: the live config replaces muse-glimmer-1.5-30b Q8_0 with Meta QAD INT4-Q4_K on 055a5ff6 (Q8_0 mmproj, 128K, one slot).
    expect(current).toMatchObject({ ticket: "INFER-647", action: "replace", grantOnly: false, maxServed: 21, runtimeCommit: "055a5ff6dc75d2d1bd8b98ea808ee3dac367a904" });
    expect(resolved).toMatchObject({
      key: "muse-glimmer-1.5-30b",
      gguf: "/home/magnus/models/muse-glimmer-1.5-30b/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
      mmproj: "/home/magnus/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      ctx: 131072,
      np: 1,
    });
    const entry = renderManualEntry(resolved);
    expect(entry).toContain(" -c 131072 -np 1 ");
    expect(entry).toContain("-mm /home/magnus/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf");
  });

  it("parses the INFER-574 fixture config", () => {
    expect(CONFIG.action).toBe("add");
    expect(CONFIG.windowSeconds).toBe(1800);
    expect(CONFIG.runtimeCommit).toBe(COMMIT);
  });

  it("rejects unknown fields, bad actions, short commits and paths outside /home/magnus", () => {
    const base = JSON.parse(CONFIG_TEXT) as Record<string, unknown>;
    const bad = (patch: Record<string, unknown>): string => JSON.stringify({ ...base, ...patch });
    expect(() => parseRosterConfig(bad({ extra: 1 }))).toThrow(/unknown field/);
    expect(() => parseRosterConfig(bad({ action: "remove" }))).toThrow(/action/);
    expect(() => parseRosterConfig(bad({ runtimeCommit: "74e7f446" }))).toThrow(/runtimeCommit/);
    expect(() => parseRosterConfig(bad({ spec: "../etc/passwd.yaml" }))).toThrow(/spec/);
    expect(() => parseRosterConfig(bad({ resolve: { "/operator-resolve/models/": "/etc/" } }))).toThrow(/resolve value/);
    expect(() => parseRosterConfig(bad({ resolve: { "/operator-resolve/models/": "/home/magnus/../root/" } }))).toThrow(/resolve value/);
    expect(() => parseRosterConfig(bad({ windowSeconds: 7200 }))).toThrow(/windowSeconds/);
    expect(() => parseRosterConfig(bad({ maxServed: 31 }))).toThrow(/maxServed/);
    expect(() => parseRosterConfig(bad({ maxServed: undefined }))).toThrow(/maxServed/);
    expect(() => parseRosterConfig(bad({ grantOnly: undefined }))).toThrow(/grantOnly/);
    expect(() => parseRosterConfig(bad({ grantOnly: "yes" }))).toThrow(/grantOnly/);
    expect(() => parseRosterConfig(bad({ requireToolChoiceNoneStrip: "yes" }))).toThrow(/requireToolChoiceNoneStrip/);
    expect(parseRosterConfig(bad({ requireToolChoiceNoneStrip: true })).requireToolChoiceNoneStrip).toBe(true);
    expect(parseRosterConfig(bad({ requireToolChoiceNoneStrip: false })).requireToolChoiceNoneStrip).toBe(false);
    expect(parseRosterConfig(bad({ requireToolChoiceNoneStrip: undefined })).requireToolChoiceNoneStrip).toBeUndefined();
  });

  it("requires the exact strip-tools-v1 gateway capability when gated", () => {
    expect(gatewayToolChoiceNoneStripped("strip-tools-v1")).toBe(true);
    expect(gatewayToolChoiceNoneStripped("raw")).toBe(false);
    expect(gatewayToolChoiceNoneStripped(null)).toBe(false);
    expect(gatewayToolChoiceNoneStripped(undefined)).toBe(false);
  });

  it("confirms the exact opened exclusive maintenance window before mutation", () => {
    const opened = { startedAt: "2026-12-21T18:00:00.000Z", expiresAt: "2026-12-21T18:27:00.000Z", holdModel: "single" };
    const good = { active: true, evidence: { mode: "exclusive", ...opened }, toolChoiceNone: "strip-tools-v1" };
    expect(sameActiveExclusiveWindow(good, opened)).toBe(true);
    expect(sameActiveExclusiveWindow({ ...good, active: false }, opened)).toBe(false);
    expect(sameActiveExclusiveWindow({ ...good, evidence: { ...good.evidence, startedAt: "2026-12-21T18:01:00.000Z" } }, opened)).toBe(false);
    expect(sameActiveExclusiveWindow({ ...good, evidence: { ...good.evidence, expiresAt: "2026-12-21T18:28:00.000Z" } }, opened)).toBe(false);
    expect(sameActiveExclusiveWindow({ ...good, evidence: { ...good.evidence, holdModel: "renew" } }, opened)).toBe(false);
    expect(sameActiveExclusiveWindow({ ...good, evidence: null }, opened)).toBe(false);
    expect(sameActiveExclusiveWindow(null, opened)).toBe(false);
  });

  it("checks the gateway's grant-only list exactly, as config.ts splits it", () => {
    expect(CONFIG.grantOnly).toBe(true);
    expect(grantOnlyListed("a, qwen4-35b-a3b-q8-swarm ,b", "qwen4-35b-a3b-q8-swarm")).toBe(true);
    expect(grantOnlyListed("qwen4-35b-a3b-q8-swarm-old", "qwen4-35b-a3b-q8-swarm")).toBe(false);
    expect(grantOnlyListed(undefined, "qwen4-35b-a3b-q8-swarm")).toBe(false);
    // systemd's EnvironmentFile= keeps the last assignment.
    expect(lastEnvValue("HOMESERVER_GRANT_ONLY_MODELS=qwen4-35b-a3b-q8-swarm\nHOMESERVER_GRANT_ONLY_MODELS=\n", "HOMESERVER_GRANT_ONLY_MODELS")).toBe("");
    expect(lastEnvValue("X=1\nexport HOMESERVER_GRANT_ONLY_MODELS='a,b'\n", "HOMESERVER_GRANT_ONLY_MODELS")).toBe("a,b");
  });

  it("accepts only a well-formed running policy that names the key", () => {
    expect(grantOnlyPolicyLists({ grantOnlyModels: ["qwen4-35b-a3b-q8-swarm"] }, "qwen4-35b-a3b-q8-swarm")).toBe(true);
    expect(grantOnlyPolicyLists({ grantOnlyModels: [] }, "qwen4-35b-a3b-q8-swarm")).toBe(false);
    expect(grantOnlyPolicyLists({ grantOnlyModels: "qwen4-35b-a3b-q8-swarm" }, "qwen4-35b-a3b-q8-swarm")).toBe(false);
    expect(grantOnlyPolicyLists({ grantOnlyModels: ["qwen4-35b-a3b-q8-swarm", 3] }, "qwen4-35b-a3b-q8-swarm")).toBe(false);
    expect(grantOnlyPolicyLists(null, "qwen4-35b-a3b-q8-swarm")).toBe(false);
  });

  it("starts a change only inside a window covered by one job-queue hold", () => {
    const end = "2026-12-15T13:00:00.000Z";
    expect(windowHoldCovers({ expiresAt: end })).toMatch(/older gateway/);
    expect(windowHoldCovers({ holdModel: "single", expiresAt: end, jobHoldExpiresAt: null })).toBeNull();
    expect(windowHoldCovers({ holdModel: "single", expiresAt: end, jobHoldExpiresAt: "2026-12-15T13:00:05.000Z" })).toBeNull();
    expect(windowHoldCovers({ holdModel: "single", expiresAt: end, jobHoldExpiresAt: "2026-12-15T12:59:00.000Z" })).toMatch(/ends before/);
    expect(windowHoldCovers({ holdModel: "single", expiresAt: end })).toMatch(/missing/);
    expect(windowHoldCovers({ holdModel: "single", jobHoldExpiresAt: null })).toMatch(/expiresAt/);
  });


  it("refuses artifact paths that would add bytes to llama-swap's cmd", () => {
    const base = JSON.parse(CONFIG_TEXT) as Record<string, unknown>;
    const withModels = (dir: string): ReturnType<typeof parseRosterConfig> =>
      ({ ...parseRosterConfig(JSON.stringify(base)), resolve: { ...CONFIG.resolve, "/operator-resolve/models/": dir } });
    expect(() => resolvedLlamaSpec(SPEC_TEXT, withModels("/home/magnus/my models/"))).toThrow(/plain path/);
    expect(() => resolvedLlamaSpec(SPEC_TEXT, withModels("/home/magnus/m;--x/"))).toThrow(/plain path/);
  });
});

describe("spec resolution", () => {
  it("resolves every placeholder and renders a llama.cpp chat spec", () => {
    const spec = resolvedLlamaSpec(SPEC_TEXT, CONFIG);
    expect(spec.key).toBe("qwen4-35b-a3b-q8-swarm");
    expect(spec.gguf).toBe("/home/magnus/models/qwen4-35b-a3b/Qwen4-35B-A3B-Q8_0.gguf");
    expect(spec.runtimeBin).toBe(`/home/magnus/llama.cpp/releases/${COMMIT}/bin/llama-server`);
    expect(spec.reasoning).toBe("off");
    expect(spec.ctk).toBe("f16");
    expect(spec.mmproj).toBeNull();
  });

  it("refuses a placeholder that stays unresolved or a mapping the spec does not use", () => {
    expect(() => resolveSpecText(SPEC_TEXT, { "/operator-resolve/models/": "/home/magnus/models/" })).toThrow(/unresolved/);
    expect(() => resolveSpecText(SPEC_TEXT, { ...CONFIG.resolve, "/operator-resolve/other/": "/home/magnus/x/" })).toThrow(/not used/);
  });

  it("refuses a runtime that is not the release directory of the pinned commit", () => {
    const other = { ...CONFIG, runtimeCommit: "0".repeat(40) };
    expect(() => resolvedLlamaSpec(SPEC_TEXT, other)).toThrow(/runtimeCommit/);
  });
});

describe("runtime and residency", () => {
  it("matches llama-server --version against the full commit", () => {
    expect(versionMatchesCommit("version: 1.1.0-dev (build 3287, commit 74e7f446)\nbuilt with cc", COMMIT)).toBe(true);
    expect(versionMatchesCommit("version: 1 (build 1, commit 8086439a)", COMMIT)).toBe(false);
    expect(versionMatchesCommit("no commit here", COMMIT)).toBe(false);
  });

  it("restores at most one ready model and refuses ambiguous residency", () => {
    expect(restoreTarget([])).toEqual({ model: null });
    expect(restoreTarget([{ model: "a", state: "ready" }, { model: "b", state: "stopping" }])).toEqual({ model: "a" });
    expect(() => restoreTarget([{ model: "a", state: "ready" }, { model: "b", state: "ready" }])).toThrow(/ambiguous/);
  });

  it("accepts residency only when it is exactly the restore target, ready", () => {
    expect(residencyMatches([{ model: "a", state: "ready" }], "a")).toEqual([]);
    expect(residencyMatches([], null)).toEqual([]);
    expect(residencyMatches([], "a")).toEqual(["a was not restored"]);
    expect(residencyMatches([{ model: "a", state: "starting" }], "a")).toHaveLength(2);
    expect(residencyMatches([{ model: "a", state: "ready" }, { model: "new", state: "ready" }], "a")).toEqual(["new is resident (ready)"]);
  });

  it("keeps work time inside the approved window", () => {
    expect(rosterWindowTtlSeconds(0, 1800_000, 1800)).toBe(1620);
    expect(rosterWindowTtlSeconds(0, 3600_000, 1800)).toBe(1620);
    expect(() => rosterWindowTtlSeconds(0, 1400_000, 1800)).toThrow(/23 minutes/);
    // The shortest allowed window still leaves the GGUF hash time above the TTL floor.
    expect(ROSTER_LIMITS.minWindowSeconds - 180 - ROSTER_LIMITS.minWorkSeconds).toBeGreaterThanOrEqual(240);
    expect(rosterFinishChecks({ recoveryNeeded: false, windowOpened: true, windowClosed: true, closeError: null, residencyRead: true, residency: [], anomaly: null, promoteOk: true, attestationWritten: false }).every(([ok]) => ok)).toBe(false);
    // The TTL floor holds drain, the whole mutation budget and the abort margin.
    expect(ROSTER_LIMITS.minWorkSeconds).toBeGreaterThanOrEqual(
      ROSTER_LIMITS.drainSeconds + ROSTER_LIMITS.mutationBudgetSeconds + ROSTER_LIMITS.abortBeforeExpirySeconds,
    );
  });

  it("flags group- or world-writable artifacts", () => {
    expect(writableByOthers(0o100644)).toBe(false);
    expect(writableByOthers(0o100664)).toBe(true);
    expect(writableByOthers(0o100646)).toBe(true);
  });
});

describe("attestation and finish", () => {
  it("publishes the file name and hashes, never the path", () => {
    const spec = resolvedLlamaSpec(SPEC_TEXT, CONFIG);
    const a = attestationFor({ spec, config: CONFIG, specSha256: "a".repeat(64), at: new Date("2026-12-15T10:00:00Z") });
    expect(a).toEqual({
      schema: 1,
      model: "qwen4-35b-a3b-q8-swarm",
      ggufFile: "Qwen4-35B-A3B-Q8_0.gguf",
      ggufSha256: CONFIG.ggufSha256,
      runtimeCommit: COMMIT,
      specSha256: "a".repeat(64),
      ticket: "INFER-574",
      attestedAt: "2026-12-15T10:00:00.000Z",
    });
    expect(JSON.stringify(a)).not.toContain("/home/");
  });

  it("fails closed on a missing or malformed receipt field", () => {
    const good = { recoveryNeeded: false, windowOpened: true, windowClosed: true, closeError: null, residencyRead: true, residency: [], anomaly: null };
    expect(rosterFinishChecks(good).every(([ok]) => ok)).toBe(true);
    for (const key of Object.keys(good)) {
      const broken = { ...good } as Record<string, unknown>;
      delete broken[key];
      if (key === "windowOpened") continue; // absent means "opened": the stricter checks apply
      expect(rosterFinishChecks(broken).every(([ok]) => ok)).toBe(false);
    }
    // A window that changed nothing is clean only if no residency mismatch was observed.
    const untouched = { ...good, mutated: false, residencyRead: false };
    expect(rosterFinishChecks(untouched).every(([ok]) => ok)).toBe(true);
    expect(rosterFinishChecks({ ...untouched, residency: ["qwen3-30b-instruct was not ready"] }).every(([ok]) => ok)).toBe(false);
    // A changed roster without its attestation is not a GO.
    expect(rosterFinishChecks({ ...good, promoted: true, attestationWritten: false }).every(([ok]) => ok)).toBe(false);
    expect(rosterFinishChecks({ ...good, promoted: true, attestationWritten: true }).every(([ok]) => ok)).toBe(true);
  });
});

describe("evidence directory", () => {
  it("refuses a run id that is not an op run id", () => {
    expect(() => evidenceDir("../etc", "s")).toThrow(/run-id/);
    expect(() => evidenceDir("Roster x", "s")).toThrow(/run-id/);
  });

  it("refuses a parent that others can write, whoever runs the test", () => {
    const parent = mkdtempSync(join(tmpdir(), "roster-"));
    chmodSync(parent, 0o777);
    expect(() => evidenceDir("roster-1", "s", `${parent}/a/runs`)).toThrow(/root-only/);
  });
});
