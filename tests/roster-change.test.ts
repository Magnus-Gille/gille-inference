import { rootOnlyPathProblem, writableByOthers } from "../src/homeserver/root-only-path.js";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { initializeConstitutionalRouteDatabase } from "../src/homeserver/constitutional-route-database.js";
import { safeValue } from "../src/homeserver/op/journal.js";
import { PromotionRolledBackError, renderManualEntry, type GufoServingSpec, type LlamaServingSpec } from "../src/homeserver/manual-promotion.js";
import type { HostSample, ProtectedUnitState } from "../src/homeserver/gate-b-calibration.js";
import type { MaintenanceWindowOpeningEvidence } from "../src/homeserver/maintenance-window-client.js";
import {
  artifactPaths,
  attestationFor,
  gufoEnvStorePaths,
  runtimeIdentity,
  gatewayToolChoiceNoneStripped,
  grantOnlyPolicyLists,
  sameActiveExclusiveWindow,
  grantOnlyListed,
  lastEnvValue,
  parseRosterConfig,
  parseRosterRemoveConfig,
  parseRosterResidentsConfig,
  promisedSetsBroken,
  residentSetsText,
  restorableUnder,
  restoreTargets,
  renderRosterSummary,
  ROSTER_LIMITS,
  windowHoldCovers,
  residencyMatches,
  resolvedRosterSpec,
  resolveSpecText,
  rosterApprovalPinProblems,
  rosterFinishChecks,
  rosterOpeningApprovalDrift,
  rosterWindowTtlSeconds,
  versionMatchesCommit,
} from "../src/homeserver/roster-change.js";
import {
  evidenceDir,
  executeRosterRecoverWindow,
  executeRosterWindow,
  gufoPinProblems,
  llamaPinProblems,
  LLAMASWAP_ORIGIN,
  ownerGitEnv,
  activeRouteProblem,
  readResidentSets,
  type RosterRecoverWindowDeps,
  type RosterRecoverWindowParams,
  type RosterWindowDeps,
  type RosterWindowParams,
} from "../scripts/roster-change.js";
import { readPendingRecovery } from "../scripts/promote-manual.js";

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
    const resolved = resolvedRosterSpec(spec, current);
    // INFER-791: the live config adds Glimmer 1.5 Thinkingless on AMD Loom from its constraint package.
    expect(current).toMatchObject({ ticket: "INFER-791", action: "add", spec: "deploy/specs/muse-glimmer-1.5-30b-thinkingless-loom.yaml", maxServed: 26, grantOnly: false });
    expect(current.loom?.launcherSha256).toBe(createHash("sha256").update(readFileSync(new URL("../deploy/loom-server.py", import.meta.url))).digest("hex"));
    const manifest = readFileSync(new URL("../deploy/canary/loom/muse-glimmer-1.5-30b-thinkingless-q4-k-m-tools-prefix-sdk-0.3.0.json", import.meta.url), "utf8");
    expect(current.loom?.manifestSha256).toBe(createHash("sha256").update(manifest).digest("hex"));
    expect(resolved.key).toBe("muse-glimmer-1.5-30b-thinkingless-loom");
    expect(resolved).toMatchObject({ runtimeKind: "loom", ctx: 131072, sessions: 4 });
    const served = (JSON.parse(manifest) as { files: Array<{ path: string; sha256: string }> }).files.find((f) => resolved.gguf.endsWith(`/tree/${f.path}`));
    expect(served?.sha256).toBe(current.ggufSha256);
  });

  it("still resolves the reviewed Qwen 4 on Loom config (INFER-812)", () => {
    const current = parseRosterConfig(readFileSync(new URL("./fixtures/roster-infer-812.json", import.meta.url), "utf8"));
    const spec = readFileSync(new URL(`../${current.spec}`, import.meta.url), "utf8");
    const resolved = resolvedRosterSpec(spec, current);
    // INFER-812: the config gave Qwen 4 on AMD Loom the package that keeps the reasoning closed.
    expect(current).toMatchObject({ ticket: "INFER-812", action: "replace", spec: "deploy/specs/qwen4-35b-a3b-loom.yaml", maxServed: 26, grantOnly: false });
    expect(current.loom?.launcherSha256).toBe(createHash("sha256").update(readFileSync(new URL("../deploy/loom-server.py", import.meta.url))).digest("hex"));
    const manifest = readFileSync(new URL("../deploy/canary/loom/qwen4-35b-a3b-ud-q4-k-xl-tools-prefix-r3-sdk-0.3.0.json", import.meta.url), "utf8");
    expect(current.loom?.manifestSha256).toBe(createHash("sha256").update(manifest).digest("hex"));
    expect(resolved.key).toBe("qwen4-35b-a3b-loom");
    expect(resolved).toMatchObject({ runtimeKind: "loom", ctx: 262144, sessions: 4 });
    const served = (JSON.parse(manifest) as { files: Array<{ path: string; sha256: string }> }).files.find((f) => resolved.gguf.endsWith(`/tree/${f.path}`));
    expect(served?.sha256).toBe(current.ggufSha256);
  });

  it("still resolves the reviewed NemoChonk on Gufo config (INFER-730)", () => {
    const current = parseRosterConfig(readFileSync(new URL("./fixtures/roster-infer-730.json", import.meta.url), "utf8"));
    const resolved = resolvedRosterSpec(readFileSync(new URL(`../${current.spec}`, import.meta.url), "utf8"), current);
    // INFER-730: NemoChonk on Gufo beside its llama.cpp entry, from the files that were measured.
    expect(current).toMatchObject({ ticket: "INFER-730", action: "add", grantOnly: false, maxServed: 26 });
    expect(current.gufo?.launcherSha256).toBe(createHash("sha256").update(readFileSync(new URL("../deploy/gufo-server.sh", import.meta.url))).digest("hex"));
    expect(resolved).toMatchObject({ runtimeKind: "gufo", key: "nemochonk-nano-95b-a7b-gufo", speculative: "mtp", ctx: 131072, sessions: 4 });
    const canary = JSON.parse(readFileSync(new URL("../deploy/canary/infer-730-gufo-nemochonk.json", import.meta.url), "utf8")) as { gufo: { weights: { path: string; sha256: string }[]; mtp: { sha256: string }; mmproj: { sha256: string }; imageSha256: string; envSha256: string } };
    const { weights, mtp, mmproj, imageSha256, envSha256 } = canary.gufo;
    expect(current.ggufSha256).toBe(weights[0]!.sha256);
    expect(current.gufo).toMatchObject({ imageSha256, envSha256, draftSha256: mtp.sha256, mmprojSha256: mmproj.sha256, shardSha256s: [weights[1]!.sha256] });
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
    expect(() => resolvedRosterSpec(SPEC_TEXT, withModels("/home/magnus/my models/"))).toThrow(/plain path/);
    expect(() => resolvedRosterSpec(SPEC_TEXT, withModels("/home/magnus/m;--x/"))).toThrow(/plain path/);
  });
});

describe("removal config (INFER-750)", () => {
  const TEXT = readFileSync(new URL("../deploy/roster/remove.json", import.meta.url), "utf8");

  it("parses the reviewed removal and refuses anything else", () => {
    expect(parseRosterRemoveConfig(TEXT)).toEqual({
      ticket: "INFER-773", action: "remove", windowSeconds: 1800,
      models: ["nemotron-3.5-lightning-30b-a3b", "ornith-1.5-35b", "qwen36-a3b", "muse-glimmer-30b"],
    });
    const bad = (patch: Record<string, unknown>): string => JSON.stringify({ ...JSON.parse(TEXT), ...patch });
    expect(() => parseRosterRemoveConfig(bad({ action: "replace" }))).toThrow(/action/);
    for (const models of [undefined, "a", [], ["../x"], ["a", 1], ["a", "a"], Array.from({ length: 9 }, (_, i) => `m${i}`)]) {
      expect(() => parseRosterRemoveConfig(bad({ models })), JSON.stringify(models)).toThrow(/models must be/);
    }
    expect(() => parseRosterRemoveConfig(bad({ models: Array.from({ length: 5 }, (_, i) => `${i}${"m".repeat(62)}`) }))).toThrow(/300 characters/);
    expect(() => parseRosterRemoveConfig(bad({ model: "a" }))).toThrow(/unknown field/);
    expect(() => parseRosterRemoveConfig(bad({ windowSeconds: 60 }))).toThrow(/windowSeconds/);
    expect(() => parseRosterRemoveConfig(bad({ spec: "deploy/specs/x.yaml" }))).toThrow(/unknown field/);
    // The change lane never takes a removal, and the other way round.
    expect(() => parseRosterConfig(TEXT)).toThrow(/unknown field/);
    expect(() => parseRosterRemoveConfig(CONFIG_TEXT)).toThrow(/unknown field/);
  });

  it("finishes only when the attestation is gone, and fails closed on a missing field", () => {
    const ok = { mode: "remove" as const, recoveryNeeded: false, windowOpened: true, windowClosed: true, closeError: null, residencyRead: true, residency: [], anomaly: null, promoteOk: true, attestationRemoved: true };
    const passes = (patch: Record<string, unknown>): boolean => rosterFinishChecks({ ...ok, ...patch }).every(([x]) => x);
    expect(passes({})).toBe(true);
    expect(passes({ promoteOk: false, attestationRemoved: false })).toBe(true);
    expect(passes({ attestationRemoved: false })).toBe(false);
    expect(passes({ attestationRemoved: undefined, promoteOk: undefined })).toBe(false);
  });

  it("needs no spec digest, but refuses one, and says in the summary that the files stay", () => {
    const env = { ROSTER_APPROVED_RUNNER: "a".repeat(40), ROSTER_APPROVED_CONFIG_SHA12: "b".repeat(12) };
    const inputs = { configSha256: "b".repeat(64), specSha256: null };
    expect(rosterApprovalPinProblems(env, inputs, "a".repeat(40), true)).toEqual([]);
    expect(rosterApprovalPinProblems({ ...env, ROSTER_APPROVED_SPEC_SHA12: "c".repeat(12) }, inputs, "a".repeat(40), true)).toEqual(["a spec digest was approved, but this change has no spec"]);
    expect(rosterApprovalPinProblems(env, { ...inputs, configSha256: "d".repeat(64) }, "a".repeat(40), true)).not.toEqual([]);
    const summary = renderRosterSummary({
      config: parseRosterRemoveConfig(TEXT), model: "a,b", verdict: "GO", promoted: true, rolledBack: false,
      restore: null, residency: [], windowClosed: true, closeError: null, anomaly: null, startError: null, backupId: "manual-promotion-backup-x",
    });
    expect(summary).toContain("- Config before the change: manual-promotion-backup-x.yaml");
    expect(summary).toContain("- Action: remove (weights and runtime stay on disk)");
    expect(summary).toContain("- Removed: yes");
  });
});

describe("activeRouteProblem (INFER-773)", () => {
  it("reads the adopted database that gateway.env names, and refuses one it cannot read", () => {
    const dir = mkdtempSync(join(tmpdir(), "routes-"));
    try {
      const path = join(dir, "m5-routing.db");
      const env = `HOMESERVER_ROUTING_TABLE_PATH=${path}\n`;
      initializeConstitutionalRouteDatabase(path, JSON.stringify({ routing: { sql: { model: "gone-1" }, rewrite: { model: null } } }));
      expect(activeRouteProblem(["gone-2", "gone-1"], env)).toMatch(/still sends sql to gone-1;/);
      expect(activeRouteProblem(["gone-2"], env)).toBeNull();
      // op hides a detail over 400 characters, so a long list of routes is shortened.
      const many = join(dir, "many.json");
      writeFileSync(many, JSON.stringify({ routing: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`task-type-${i}`, { model: "nemotron-3.5-lightning-30b-a3b" }])) }));
      const long = activeRouteProblem(["nemotron-3.5-lightning-30b-a3b"], `HOMESERVER_ROUTING_TABLE_PATH=${many}\n`) ?? "";
      expect(long).toMatch(/and 17 more;/);
      expect(safeValue(long)).toBe(long);
      expect(activeRouteProblem(["gone-2"], `${env}HOMESERVER_ROUTING_TABLE_PATH=${path}.absent\n`)).toMatch(/cannot be read/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resident sets config (INFER-746)", () => {
  const TEXT = readFileSync(new URL("../deploy/roster/residents.json", import.meta.url), "utf8");
  const RAW = JSON.parse(TEXT) as Record<string, unknown>;
  const parse = (patch: Record<string, unknown>) => () => parseRosterResidentsConfig(JSON.stringify({ ...RAW, ...patch }));

  it("parses the reviewed config and the way back, and refuses anything else", () => {
    const config = parseRosterResidentsConfig(TEXT);
    expect(residentSetsText(config.sets)).toBe("qwen4-35b-a3b-loom+bespoke-nimble-9b");
    expect(config.minFreeGib).toBe(20);
    expect(parse({ sets: [], ttl: { "qwen4-35b-a3b-loom": 1800 } })().sets).toEqual([]);
    for (const patch of [
      { extra: 1 }, { action: "remove" }, { ticket: "x" }, { sets: [["a"]] }, { sets: [["a", "a"]] }, { sets: [["a", "b & c"]] },
      { sets: "a+b" }, { ttl: [] }, { ttl: { "qwen4-35b-a3b-loom": 5 } }, { ttl: { other: 0 } }, { minFreeGib: 2 }, { windowSeconds: 60 },
    ]) expect(parse(patch), JSON.stringify(patch)).toThrow();
  });

  it("names the sets the gateway still counts on that would go away", () => {
    expect(promisedSetsBroken("a+b,c+b", [["a", "b"]])).toEqual([["c", "b"]]);
    expect(promisedSetsBroken("a+b", [["a", "b", "c"]])).toEqual([]);
    expect(promisedSetsBroken(undefined, [])).toEqual([]);
  });

  it("finishes only when the models were proven loaded together", () => {
    const ok = { mode: "residents" as const, recoveryNeeded: false, windowOpened: true, windowClosed: true, closeError: null, residencyRead: true, residency: [], anomaly: null, promoteOk: true, promoted: true, residentsProven: true };
    const passes = (patch: Record<string, unknown>): boolean => rosterFinishChecks({ ...ok, ...patch }).every(([x]) => x);
    expect(passes({})).toBe(true);
    expect(passes({ residentsProven: undefined })).toBe(false);
    expect(passes({ promoteOk: false, promoted: false, residentsProven: false })).toBe(true);
  });
});

describe("spec resolution", () => {
  it("resolves every placeholder and renders a llama.cpp chat spec", () => {
    const spec = resolvedRosterSpec(SPEC_TEXT, CONFIG);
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
    expect(() => resolvedRosterSpec(SPEC_TEXT, other)).toThrow(/runtimeCommit/);
  });

  it("pins, verifies, rejects split files, and attests llama.cpp draft_model and mmproj (INFER-768)", async () => {
    const glimmerSpecText = readFileSync(new URL("../deploy/specs/muse-glimmer-1.5-30b-thinkingless.yaml", import.meta.url), "utf8");
    const glimmerConfigText = JSON.stringify({
      ticket: "INFER-768",
      action: "add",
      spec: "deploy/specs/muse-glimmer-1.5-30b-thinkingless.yaml",
      resolve: {
        "/operator-resolve/models/": "/home/magnus/models/",
        "/operator-resolve/llama-runtime/": "/home/magnus/llama.cpp/",
      },
      ggufSha256: "0acd1cb62b6f9cbfd421e7ddaf9306a12818931addf1278238d7401f69dae5c2",
      mmprojSha256: "c4710bf65bd1434e801932207a8912944b0b00153c748949fd76b266f7e5eb48",
      draftSha256: "f60ab6dee1087d830cea161e8b9aa0190fe4e1dd857a78caa892aa2664f461d2",
      runtimeCommit: "055a5ff6dc75d2d1bd8b98ea808ee3dac367a904",
      windowSeconds: 1800,
      maxServed: 26,
      grantOnly: false,
    });
    const current = parseRosterConfig(glimmerConfigText);
    expect(current.ticket).toBe("INFER-768");
    expect(current.action).toBe("add");
    expect(current.spec).toBe("deploy/specs/muse-glimmer-1.5-30b-thinkingless.yaml");
    expect(current.ggufSha256).toBe("0acd1cb62b6f9cbfd421e7ddaf9306a12818931addf1278238d7401f69dae5c2");
    expect(current.mmprojSha256).toBe("c4710bf65bd1434e801932207a8912944b0b00153c748949fd76b266f7e5eb48");
    expect(current.draftSha256).toBe("f60ab6dee1087d830cea161e8b9aa0190fe4e1dd857a78caa892aa2664f461d2");
    expect(current.runtimeCommit).toBe("055a5ff6dc75d2d1bd8b98ea808ee3dac367a904");

    const spec = resolvedRosterSpec(glimmerSpecText, current) as LlamaServingSpec;
    expect(spec.specType).toBe("draft-dflash");
    expect(spec.specDraftNMax).toBe(6);
    expect(spec.ngld).toBe(999);
    expect(spec.draftModel).toBe("/home/magnus/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf");
    expect(artifactPaths(spec)).toEqual([
      "/home/magnus/models/muse-glimmer-1.5-30b-thinkingless/Muse-Glimmer-1.5-30B-Thinkingless-Q4_K_M.gguf",
      "/home/magnus/llama.cpp/releases/055a5ff6dc75d2d1bd8b98ea808ee3dac367a904/bin/llama-server",
      "/home/magnus/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      "/home/magnus/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
    ]);

    const att = attestationFor({ spec, config: current, specSha256: "b".repeat(64), at: new Date("2026-12-30T10:00:00Z") });
    expect(att).toMatchObject({
      model: "muse-glimmer-1.5-30b-thinkingless",
      ggufFile: "Muse-Glimmer-1.5-30B-Thinkingless-Q4_K_M.gguf",
      ggufSha256: current.ggufSha256,
      mmprojFile: "mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      mmprojSha256: current.mmprojSha256,
      draftFile: "dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
      draftSha256: current.draftSha256,
      runtimeCommit: current.runtimeCommit,
      ticket: "INFER-768",
    });
    expect(JSON.stringify(att)).not.toContain("/home/");

    // Fail-closed config/spec checks
    const { draftSha256: _noDraft, ...missingDraft } = current;
    expect(() => resolvedRosterSpec(glimmerSpecText, missingDraft)).toThrow(/draftSha256 is required/);
    expect(() => resolvedRosterSpec(SPEC_TEXT, { ...CONFIG, draftSha256: "a".repeat(64) })).toThrow(/draftSha256 is only allowed/);
    expect(() => resolvedRosterSpec(SPEC_TEXT, { ...CONFIG, mmprojSha256: "a".repeat(64) })).toThrow(/mmprojSha256 is only allowed/);
    expect(() => parseRosterConfig(JSON.stringify({ ...current, draftSha256: "not-hex" }))).toThrow(/draftSha256/);
    expect(() => parseRosterConfig(JSON.stringify({ ...current, mmprojSha256: "not-hex" }))).toThrow(/mmprojSha256/);
    expect(() => resolvedRosterSpec(glimmerSpecText.replaceAll("dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf", "dflash-00001-of-00002.gguf"), current)).toThrow(/split file/);
    expect(() => resolvedRosterSpec(glimmerSpecText.replaceAll("mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf", "mmproj-00001-of-00002.gguf"), current)).toThrow(/split file/);

    // On-disk sha256 verification via llamaPinProblems
    const dir = mkdtempSync(join(tmpdir(), "llama-pins-"));
    try {
      const draftPath = join(dir, "draft.gguf");
      const mmprojPath = join(dir, "mmproj.gguf");
      writeFileSync(draftPath, "draft-bytes", { mode: 0o644 });
      writeFileSync(mmprojPath, "mmproj-bytes", { mode: 0o644 });
      const draftHash = createHash("sha256").update("draft-bytes").digest("hex");
      const mmprojHash = createHash("sha256").update("mmproj-bytes").digest("hex");
      const localSpec: LlamaServingSpec = { ...spec, draftModel: draftPath, mmproj: mmprojPath };
      const localConfig = { ...current, draftSha256: draftHash, mmprojSha256: mmprojHash };
      expect(await llamaPinProblems(localSpec, localConfig)).toEqual([]);
      expect(await llamaPinProblems(localSpec, { ...localConfig, draftSha256: "0".repeat(64) })).toEqual([
        "the draft model sha256 does not match the config",
      ]);
      expect(await llamaPinProblems(localSpec, { ...localConfig, mmprojSha256: "0".repeat(64) })).toEqual([
        "the mmproj sha256 does not match the config",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Top-level draftSha256/mmprojSha256 must be rejected on non-llama.cpp configs (gufo/loom/native).
    const sha = "a".repeat(64);
    const nonLlamaConfigs = [
      {
        label: "gufo",
        raw: {
          ticket: "INFER-545", action: "replace", spec: "deploy/specs/inkling-2-mini.yaml",
          resolve: { "/operator-resolve/models/": "/home/magnus/models/" }, ggufSha256: sha,
          gufo: { imageSha256: sha, launcherSha256: sha, envSha256: sha, draftSha256: sha, mmprojSha256: sha },
          windowSeconds: 1800, maxServed: 26, grantOnly: false,
        },
      },
      {
        label: "loom",
        raw: {
          ticket: "INFER-812", action: "replace", spec: "deploy/specs/qwen4-35b-a3b-loom.yaml",
          resolve: {}, ggufSha256: sha,
          loom: { manifestSha256: sha, launcherSha256: sha },
          windowSeconds: 1800, maxServed: 26, grantOnly: false,
        },
      },
      {
        label: "native",
        raw: {
          ticket: "INFER-731", action: "replace", spec: "deploy/specs/bespoke-nimble-9b.yaml",
          resolve: {}, ggufSha256: sha,
          native: { release: "b".repeat(40), serverScriptSha256: sha },
          windowSeconds: 1800, maxServed: 26, grantOnly: false,
        },
      },
    ];
    for (const { label, raw } of nonLlamaConfigs) {
      expect(() => parseRosterConfig(JSON.stringify({ ...raw, draftSha256: sha })), `${label} draftSha256`).toThrow(/only valid with runtimeCommit/);
      expect(() => parseRosterConfig(JSON.stringify({ ...raw, mmprojSha256: sha })), `${label} mmprojSha256`).toThrow(/only valid with runtimeCommit/);
    }
  });
});

describe("Gufo specs (INFER-545)", () => {
  const GUFO_SPEC = readFileSync(new URL("../deploy/specs/inkling-2-mini.yaml", import.meta.url), "utf8");
  const IMAGE = "5a8127b92935f89954c87d0f394baf2d29bb2a84957baf2e3759da97503040f0";
  const base = {
    ticket: "INFER-545", action: "replace", spec: "deploy/specs/inkling-2-mini.yaml",
    resolve: { "/operator-resolve/models/": "/home/magnus/models/" },
    ggufSha256: "a".repeat(64), windowSeconds: 1800, maxServed: 21, grantOnly: false,
    gufo: { imageSha256: IMAGE, launcherSha256: "b".repeat(64), envSha256: "c".repeat(64), draftSha256: "d".repeat(64), mmprojSha256: "e".repeat(64) },
  };
  const parse = (patch: Record<string, unknown> = {}): ReturnType<typeof parseRosterConfig> => parseRosterConfig(JSON.stringify({ ...base, ...patch }));
  const pins = (patch: Record<string, unknown>): Record<string, unknown> => ({ gufo: { ...base.gufo, ...patch } });

  it("resolves the reviewed spec with pins and attests the image, not a llama.cpp commit", () => {
    const config = parse();
    const spec = resolvedRosterSpec(GUFO_SPEC, config);
    expect(spec).toMatchObject({ runtimeKind: "gufo", key: "inkling-2-mini", speculative: "dspark" });
    expect(artifactPaths(spec)).toEqual([
      "/home/magnus/models/inkling-2-mini-unsloth/Inkling-2-Mini-UD-Q4_K_XL.gguf",
      "/opt/gille-inference/gufo/0.38.1-5a8127b92935/bin/gufo-server.sh",
      "/home/magnus/models/inkling-2-mini-unsloth/mmproj-BF16.gguf",
      "/home/magnus/models/inkling-2-mini-unsloth/dspark-Inkling-2-Mini-Q8_0.gguf",
    ]);
    expect(runtimeIdentity(config)).toBe(IMAGE);
    const a = attestationFor({ spec, config, specSha256: "f".repeat(64), at: new Date(0) });
    expect(a.runtimeImageSha256).toBe(IMAGE);
    expect("runtimeCommit" in a).toBe(false);
  });

  it("refuses missing, mixed or mismatched runtime pins", () => {
    expect(() => parse({ gufo: undefined })).toThrow(/exactly one/);
    expect(() => parse({ runtimeCommit: COMMIT })).toThrow(/exactly one/);
    expect(() => parse(pins({ envSha256: undefined }))).toThrow(/envSha256/);
    expect(() => parse(pins({ launcherSha256: "short" }))).toThrow(/launcherSha256/);
    expect(() => parse(pins({ extra: "a".repeat(64) }))).toThrow(/unknown field/);
    expect(() => resolvedRosterSpec(GUFO_SPEC, parse(pins({ imageSha256: "0".repeat(64) })))).toThrow(/release directory/);
    expect(() => resolvedRosterSpec(GUFO_SPEC, parse(pins({ draftSha256: undefined })))).toThrow(/draftSha256/);
    expect(() => resolvedRosterSpec(GUFO_SPEC, parse(pins({ mmprojSha256: undefined })))).toThrow(/mmprojSha256/);
    expect(() => resolvedRosterSpec(GUFO_SPEC, parse({ gufo: undefined, runtimeCommit: COMMIT }))).toThrow(/needs gufo pins/);
    const userOwned = GUFO_SPEC.replace("runtime_bin: /opt/gille-inference/gufo/", "runtime_bin: /operator-resolve/models/");
    expect(() => resolvedRosterSpec(userOwned, parse())).toThrow(/release directory/);
    expect(() => resolvedRosterSpec(SPEC_TEXT, { ...CONFIG, runtimeCommit: undefined, gufo: base.gufo })).toThrow(/needs runtimeCommit/);
  });

  it("pins every shard of a split GGUF, as the reviewed config does (INFER-730)", async () => {
    const text = readFileSync(new URL("../deploy/specs/nemochonk-nano-95b-a7b-gufo.yaml", import.meta.url), "utf8");
    const canary = JSON.parse(readFileSync(new URL("../deploy/canary/infer-730-gufo-nemochonk.json", import.meta.url), "utf8")) as {
      gufo: { launcher: string; imageSha256: string; launcherSha256: string; envSha256: string; weights: { path: string; sha256: string }[]; mtp: { path: string; sha256: string }; mmproj: { path: string; sha256: string } };
    };
    const { weights, mtp, mmproj, launcher, ...release } = canary.gufo;
    const good = {
      ...base, action: "add", spec: "deploy/specs/nemochonk-nano-95b-a7b-gufo.yaml", ggufSha256: weights[0]!.sha256,
      gufo: { ...release, draftSha256: mtp.sha256, mmprojSha256: mmproj.sha256, shardSha256s: [weights[1]!.sha256] },
    };
    // The entry serves exactly the files that were measured.
    const spec = resolvedRosterSpec(text, parseRosterConfig(JSON.stringify(good)));
    expect(artifactPaths(spec)).toEqual([weights[0]!.path, launcher, mmproj.path, mtp.path, weights[1]!.path]);

    const withShards = (shardSha256s: unknown): (() => unknown) => () => resolvedRosterSpec(text, parseRosterConfig(JSON.stringify({ ...good, gufo: { ...good.gufo, shardSha256s } })));
    expect(withShards(undefined)).toThrow(/every shard/);
    expect(withShards(["a".repeat(64), "b".repeat(64)])).toThrow(/every shard/);
    expect(withShards(["short"])).toThrow(/shardSha256s/);
    expect(withShards("a".repeat(64))).toThrow(/shardSha256s/);
    const { shardSha256s: _shards, ...unsharded } = good.gufo;
    for (const name of ["-00002-of-00002", "-01-of-02", "-1-of-2", "-00001-of-000002", "-00001-of-00000"]) {
      expect(() => resolvedRosterSpec(text.replace("-00001-of-00002", name), parseRosterConfig(JSON.stringify({ ...good, gufo: unsharded }))), name).toThrow(/first shard/);
    }
    expect(() => resolvedRosterSpec(text.replace("mmproj-BF16.gguf", "mmproj-1-of-2.gguf"), parseRosterConfig(JSON.stringify(good)))).toThrow(/split files/);
    expect(() => resolvedRosterSpec(text.replace("Preview-Q8_0.gguf", "Preview-Q8_0-00001-of-00002.gguf"), parseRosterConfig(JSON.stringify(good)))).toThrow(/split files/);
    expect(() => resolvedRosterSpec(GUFO_SPEC, parse(pins({ shardSha256s: ["a".repeat(64)] })))).toThrow(/every shard/);

    const dir = mkdtempSync(join(tmpdir(), "gufo-shards-"));
    const store = `/nix/store/${"a".repeat(32)}-gufo-0.45.0/bin/gufo`;
    const file = (name: string, body: string): string => { writeFileSync(join(dir, name), body, { mode: 0o755 }); return createHash("sha256").update(body).digest("hex"); };
    const local = { ...spec, runtimeBin: join(dir, "gufo-server.sh"), gguf: join(dir, "m-00001-of-00002.gguf"), draftModel: null, mmproj: null } as GufoServingSpec;
    const gufo = { imageSha256: release.imageSha256, launcherSha256: file("gufo-server.sh", "#!/bin/sh\n"), envSha256: file("gufo-runtime.env", `GUFO_BIN=${store}\n`), shardSha256s: [file("m-00002-of-00002.gguf", "two")] };
    const check = (): Promise<string[]> => gufoPinProblems(local, parseRosterConfig(JSON.stringify({ ...good, gufo })), () => null);
    expect(await check()).toEqual([]);
    file("m-00002-of-00002.gguf", "changed");
    expect(await check()).toEqual([expect.stringMatching(/GGUF shard 2 sha256 does not match/)]);
  });

  it("refuses a grant-only Gufo entry, whose attestation the gateway would not publish", () => {
    expect(() => resolvedRosterSpec(GUFO_SPEC, parse({ grantOnly: true }))).toThrow(/grant-only/);
  });

  it("compares every pinned file and store path, and reports each mismatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gufo-pins-"));
    const store = `/nix/store/${"a".repeat(32)}-gufo-0.38.1/bin/gufo`;
    const file = (name: string, text: string): string => { writeFileSync(join(dir, name), text, { mode: 0o755 }); return createHash("sha256").update(text).digest("hex"); };
    const good = {
      imageSha256: IMAGE, launcherSha256: file("gufo-server.sh", "#!/bin/sh\n"), envSha256: file("gufo-runtime.env", `GUFO_BIN=${store}\n`),
      draftSha256: file("draft.gguf", "draft"), mmprojSha256: file("mmproj.gguf", "mmproj"),
    };
    const spec = { ...resolvedRosterSpec(GUFO_SPEC, parse()), runtimeBin: join(dir, "gufo-server.sh"), draftModel: join(dir, "draft.gguf"), mmproj: join(dir, "mmproj.gguf") } as GufoServingSpec;
    const check = (patch: Record<string, string> = {}, pathProblem: (p: string) => string | null = () => null): Promise<string[]> =>
      gufoPinProblems(spec, parse({ gufo: { ...good, ...patch } }), pathProblem);
    expect(await check()).toEqual([]);
    for (const name of ["launcherSha256", "envSha256", "draftSha256", "mmprojSha256"]) {
      expect(await check({ [name]: "0".repeat(64) })).toEqual([expect.stringMatching(/sha256 does not match/)]);
    }
    expect(await check({}, (p) => (p === store ? `${p} is not root-owned` : null))).toEqual([`${store} is not root-owned`]);
    expect(await check({ envSha256: file("gufo-runtime.env", "GUFO_BIN=/home/magnus/gufo\n") })).toEqual([expect.stringMatching(/malformed/)]);
  });

  it("reads only plain store paths from the env file", () => {
    const store = `/nix/store/${"a".repeat(32)}-gufo-0.38.1`;
    expect(gufoEnvStorePaths(`GUFO_BIN=${store}/bin/gufo\nROCM_PATH=${store}\n`)).toEqual([`${store}/bin/gufo`, store]);
    expect(gufoEnvStorePaths(`ROCM_PATH=${store}\n`)).toBeNull();
    expect(gufoEnvStorePaths(`GUFO_BIN=${store}/../x\n`)).toBeNull();
    expect(gufoEnvStorePaths("GUFO_BIN=/home/magnus/gufo\n")).toBeNull();
    expect(gufoEnvStorePaths(`GUFO_BIN=${store}\nLD_PRELOAD=${store}\n`)).toBeNull();
  });

  it("accepts a runtime path only when every component is owned by root and closed to others", () => {
    expect(rootOnlyPathProblem("/usr/bin")).toBeNull();
    expect(rootOnlyPathProblem("/usr/missing-gufo")).toMatch(/missing/);
    const dir = mkdtempSync(join(tmpdir(), "gufo-path-"));
    // /tmp is world-writable, so nothing below it can qualify.
    expect(rootOnlyPathProblem(dir, process.getuid!())).toMatch(/writable|not root-owned/);
    symlinkSync("/usr/bin", join(dir, "link"));
    expect(rootOnlyPathProblem(join(dir, "link"), process.getuid!())).toMatch(/symlink/);
  });
});

describe("runtime and residency", () => {
  it("matches llama-server --version against the full commit", () => {
    expect(versionMatchesCommit("version: 1.1.0-dev (build 3287, commit 74e7f446)\nbuilt with cc", COMMIT)).toBe(true);
    expect(versionMatchesCommit("version: 1 (build 1, commit 8086439a)", COMMIT)).toBe(false);
    expect(versionMatchesCommit("no commit here", COMMIT)).toBe(false);
  });

  it("restores several ready models only when a resident set holds them all, and refuses other residency", () => {
    const both = [{ model: "a", state: "ready" }, { model: "b", state: "ready" }];
    expect(restoreTargets([])).toEqual([]);
    expect(restoreTargets([{ model: "a", state: "ready" }, { model: "b", state: "stopping" }])).toEqual(["a"]);
    expect(() => restoreTargets(both)).toThrow(/ambiguous/);
    expect(() => restoreTargets(both, [["a", "c"], ["b", "c"]])).toThrow(/ambiguous/);
    expect(restoreTargets(both, [["a", "b"]])).toEqual(["a", "b"]);
  });

  it("restores only the chat model when the sets no longer keep both loaded (INFER-746)", () => {
    const both = ["bespoke-nimble-9b", "qwen4-35b-a3b-loom"];
    expect(restorableUnder(both, [["qwen4-35b-a3b-loom", "bespoke-nimble-9b"]])).toEqual(both);
    expect(restorableUnder(both, [])).toEqual(["qwen4-35b-a3b-loom"]);
    expect(restorableUnder(["bespoke-nimble-9b"], [])).toEqual(["bespoke-nimble-9b"]);
    expect(restorableUnder([], [])).toEqual([]);
  });

  it("accepts residency only when it is exactly the restore target, ready", () => {
    expect(residencyMatches([{ model: "a", state: "ready" }], ["a"])).toEqual([]);
    expect(residencyMatches([], [])).toEqual([]);
    expect(residencyMatches([], ["a"])).toEqual(["a was not restored"]);
    expect(residencyMatches([{ model: "a", state: "starting" }], ["a"])).toHaveLength(2);
    expect(residencyMatches([{ model: "a", state: "ready" }, { model: "new", state: "ready" }], ["a"])).toEqual(["new is resident (ready)"]);
    expect(residencyMatches([{ model: "a", state: "ready" }], ["a", "b"])).toEqual(["b was not restored"]);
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
    const spec = resolvedRosterSpec(SPEC_TEXT, CONFIG);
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

describe("executeRosterWindow state machine (INFER-609)", () => {
  const BASE_NOW = Date.parse("2026-12-23T12:00:00.000Z");
  const WINDOW_EXPIRES = "2026-12-23T12:30:00.000Z";
  const HOLD_EXPIRES = "2026-12-23T12:35:00.000Z";
  const GATEWAY = "http://127.0.0.1:8080";
  const PREV_MODEL = "qwen3-30b-instruct";
  const ALIAS = "op-roster-20261223-k1";

  const unitState = (unit: string, overrides: Partial<ProtectedUnitState> = {}): ProtectedUnitState => ({
    unit,
    activeState: "active",
    mainPid: "100",
    restarts: "0",
    memoryLimits: "",
    ...overrides,
  });

  const sample = (oomKill = 8): HostSample => ({
    atMs: BASE_NOW,
    memTotalBytes: 128 * 1024 ** 3,
    memAvailableBytes: 80 * 1024 ** 3,
    usableBytes: 80 * 1024 ** 3,
    swapUsedBytes: 0,
    psiSomeAvg10: 0,
    psiFullAvg10: 0,
    oomKill,
    swapIn: 0,
    swapOut: 0,
    gpuBusyPct: null,
  });

  const openedEvidence = (): MaintenanceWindowOpeningEvidence => ({
    mode: "exclusive",
    startedAt: "2026-12-23T12:00:00.000Z",
    expiresAt: WINDOW_EXPIRES,
    holdModel: "single",
    runningModels: [{ model: PREV_MODEL, state: "ready" }],
    jobHoldExpiresAt: HOLD_EXPIRES,
  } as unknown as MaintenanceWindowOpeningEvidence);

  function harness(opts: {
    configPatch?: Partial<ReturnType<typeof parseRosterConfig>>;
    runningSequence?: Array<Array<{ model: string; state: string }>>;
    modelsListed?: string[];
    windowActiveAfter?: boolean;
    windowProbeBody?: Record<string, unknown>;
    windowProbeStatus?: number;
    promote?: RosterWindowDeps["promoteTransactionally"];
    /** Remove these models instead of changing the CONFIG entry (INFER-750). */
    removeModels?: string[];
    /** What the gateway's routing table says inside the window (INFER-773). */
    routed?: string;
    remove?: RosterWindowDeps["removeTransactionally"];
    /** Change the resident sets instead (INFER-746), from `liveSets`. */
    residents?: string[][];
    liveSets?: string[][];
    residentsUnchanged?: boolean;
    openedModels?: string[];
    usableGib?: number;
    removeAttestation?: (key: string) => void;
    pendingAfterFail?: boolean;
    unitsAfter?: ProtectedUnitState[];
    swapStateAfter?: string;
    oomAfter?: number;
    writeAttestation?: (key: string, body: string) => void;
    deadlineAt?: number;
    controller?: AbortController;
    openingApprovalDrift?: RosterWindowDeps["openingApprovalDrift"];
  } = {}) {
    const config = { ...CONFIG, ...opts.configPatch };
    const spec = resolvedRosterSpec(SPEC_TEXT, config);
    const params: RosterWindowParams = {
      ...(opts.residents !== undefined
        ? { config: { ticket: "INFER-746", action: "residents" as const, sets: opts.residents, ttl: {}, minFreeGib: 20, windowSeconds: 1800 } }
        : opts.removeModels === undefined
        ? { config, spec, specSha256: "f".repeat(64) }
        : { config: { ticket: "INFER-750", action: "remove" as const, models: opts.removeModels, windowSeconds: 1800 } }),
      gatewayOrigin: GATEWAY,
      apiKey: "hs_admin_" + "a".repeat(32),
      ttlSeconds: 1800,
      baseline: {
        oomKill: 8,
        protectedUnits: [
          unitState("home-gateway.service"),
          unitState("cloudflared.service"),
          unitState("claude-rc.service"),
        ],
      },
    };
    const runningQueue = [...(opts.runningSequence ?? [
      [{ model: PREV_MODEL, state: "ready" }],
      [],
      [{ model: PREV_MODEL, state: "ready" }],
    ])];
    const events: string[] = [];
    let liveSets = opts.liveSets ?? [];
    const evidence = (): MaintenanceWindowOpeningEvidence => ({
      ...openedEvidence(),
      ...(opts.openedModels === undefined ? {} : { runningModels: opts.openedModels.map((model) => ({ model, state: "ready" })) }),
    } as MaintenanceWindowOpeningEvidence);
    let released: boolean | null = null;
    let deletedKey = false;
    let sampleCalls = 0;
    let readUnitsCalls = 0;
    const controller = opts.controller ?? new AbortController();
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === `${LLAMASWAP_ORIGIN}/running`) {
        events.push("running");
        const next = runningQueue.length > 1 ? runningQueue.shift()! : runningQueue[0]!;
        return Response.json({ running: next });
      }
      if (url === `${LLAMASWAP_ORIGIN}/api/models/unload`) {
        events.push("unload");
        return new Response("", { status: 200 });
      }
      if (url === `${LLAMASWAP_ORIGIN}/v1/models`) {
        return Response.json({ data: (opts.modelsListed ?? [PREV_MODEL, spec.key]).map((id) => ({ id })) });
      }
      if (url.startsWith(`${LLAMASWAP_ORIGIN}/v1/`)) {
        events.push(opts.residents === undefined ? "restore" : `load:${(JSON.parse(String(init?.body)) as { model: string }).model}`);
        return Response.json({ ok: true });
      }
      if (url === `${GATEWAY}/admin/maintenance/window`) {
        if ((opts.windowProbeStatus ?? 200) !== 200) {
          return new Response("err", { status: opts.windowProbeStatus });
        }
        return Response.json(opts.windowProbeBody ?? {
          active: opts.windowActiveAfter ?? false,
          toolChoiceNone: "strip-tools-v1",
          evidence: {
            mode: "exclusive",
            startedAt: "2026-12-23T12:00:00.000Z",
            expiresAt: WINDOW_EXPIRES,
            holdModel: "single",
          },
        });
      }
      if (url === `${GATEWAY}/admin/keys/${encodeURIComponent(ALIAS)}` && init?.method === "DELETE") {
        deletedKey = true;
        return new Response("", { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const promoteTransactionally = vi.fn<RosterWindowDeps["promoteTransactionally"]>(
      opts.promote ?? (async () => {
        events.push("promote");
        return { unchanged: false } as Awaited<ReturnType<RosterWindowDeps["promoteTransactionally"]>>;
      }),
    );
    const removeTransactionally = vi.fn<RosterWindowDeps["removeTransactionally"]>(opts.remove ?? (async (key) => {
      events.push(`remove:${key}`);
      return { key, backupPath: "b", restored: false };
    }));
    const residentsTransactionally = vi.fn<RosterWindowDeps["residentsTransactionally"]>(async (change, { prove }) => {
      if (opts.residentsUnchanged === true) {
        await prove();
        return { key: "resident sets", backupPath: "", restored: false, unchanged: true };
      }
      events.push("write-sets");
      try {
        await prove();
      } catch (err) {
        throw new PromotionRolledBackError(err instanceof Error ? err.message : "failed");
      }
      liveSets = change.sets;
      return { key: "resident sets", backupPath: "b", restored: false };
    });
    const removeAttestation = vi.fn(opts.removeAttestation ?? ((key: string) => { events.push(`rm-att:${key}`); }));
    const writeAttestation = vi.fn(opts.writeAttestation ?? ((key: string) => { events.push(`wr-att:${key}`); }));
    const deps: RosterWindowDeps = {
      fetch: fetchImpl as typeof fetch,
      promoteTransactionally,
      removeTransactionally,
      residentsTransactionally,
      readResidentSets: () => liveSets,
      activeRouteProblem: () => opts.routed ?? null,
      promotionPending: () => opts.pendingAfterFail ?? false,
      readUnits: async (units) => {
        readUnitsCalls++;
        if (units.length === 1 && units[0] === "llama-swap.service") {
          return [unitState("llama-swap.service", { activeState: opts.swapStateAfter ?? "active" })];
        }
        if (readUnitsCalls > 0 && opts.unitsAfter) return opts.unitsAfter;
        return units.map((u) => unitState(u));
      },
      readSample: async () => {
        sampleCalls++;
        return { ...sample(opts.oomAfter ?? (sampleCalls >= 0 ? 8 : 8)), ...(opts.usableGib === undefined ? {} : { usableBytes: opts.usableGib * 1024 ** 3 }) };
      },
      runMaintenanceWindowCommand: async (_cfg, io) => {
        let childRc = 1;
        let err: unknown = null;
        try {
          childRc = await io.runChild(
            ["roster-change"],
            evidence(),
            io.signal,
            opts.deadlineAt ?? (BASE_NOW + 1800 * 1000),
          );
        } catch (e) {
          err = e;
        }
        released = io.canReleaseWindow();
        if (!released) {
          throw new Error("maintenance window retained until server expiry");
        }
        if (err !== null) throw err;
        return { exitCode: childRc, opened: openedEvidence() } as unknown as Awaited<ReturnType<RosterWindowDeps["runMaintenanceWindowCommand"]>>;
      },
      removeAttestation,
      writeAttestation,
      now: () => BASE_NOW,
      sleep: async () => undefined,
      signal: controller.signal,
      log: () => undefined,
      rosterKeyAlias: ALIAS,
      ...(opts.openingApprovalDrift === undefined ? {} : { openingApprovalDrift: opts.openingApprovalDrift }),
    };
    return {
      run: () => executeRosterWindow(params, deps),
      events,
      promoteTransactionally,
      removeTransactionally,
      residentsTransactionally,
      removeAttestation,
      writeAttestation,
      getReleased: () => released,
      getDeletedKey: () => deletedKey,
    };
  }

  it("stops before any change and releases the window when the approval drifted after opening (INFER-671)", async () => {
    const seen: string[][] = [];
    const h = harness({ openingApprovalDrift: (models) => { seen.push(models.map((m) => m.model)); return "the gateway was redeployed since the owner's approval"; } });
    const res = await h.run();
    expect(seen).toEqual([[PREV_MODEL]]);
    expect(res.verdict).toBe("NO-GO");
    expect(res.mutated).toBe(false);
    expect(res.promoted).toBe(false);
    expect(h.promoteTransactionally).not.toHaveBeenCalled();
    expect(h.removeAttestation).not.toHaveBeenCalled();
    expect(h.getReleased()).toBe(true);
    expect(res.childError).toContain("redeployed since the owner's approval");
  });

  it("goes ahead when the approval check finds no drift (INFER-671)", async () => {
    const h = harness({ openingApprovalDrift: () => null });
    expect((await h.run()).verdict).toBe("GO");
  });

  it("returns GO, writes attestation, restores residency, releases window, and self-revokes key on happy path", async () => {
    const h = harness();
    const res = await h.run();
    expect(res).toMatchObject({
      verdict: "GO",
      endStateVerified: true,
      windowOpened: true,
      windowClosed: true,
      promoted: true,
      promoteOk: true,
      rolledBack: false,
      recoveryNeeded: false,
      mutated: true,
      restoreTarget: PREV_MODEL,
      residency: [],
      residencyRead: true,
      anomaly: null,
      attestationWritten: true,
      keySelfRevoked: true,
      closeError: null,
    });
    expect(h.getReleased()).toBe(true);
    expect(h.getDeletedKey()).toBe(true);
    expect(h.events).toContain("unload");
    expect(h.events).toContain("restore");
  });

  it("returns GO with promoted=false when live entry already matches spec", async () => {
    const h = harness({
      promote: async () => ({ unchanged: true } as Awaited<ReturnType<RosterWindowDeps["promoteTransactionally"]>>),
    });
    const res = await h.run();
    expect(res).toMatchObject({ verdict: "GO", promoted: false, promoteOk: true, attestationWritten: true });
    expect(h.getReleased()).toBe(true);
  });

  it("retains window and skips unload/restore when recovery record remains", async () => {
    const h = harness({
      promote: async () => { throw new Error("crash mid-write"); },
      pendingAfterFail: true,
      windowActiveAfter: true,
    });
    const res = await h.run();
    expect(res.verdict).toBe("NO-GO");
    expect(res.recoveryNeeded).toBe(true);
    expect(res.windowClosed).toBe(false);
    expect(res.closeError).toBe("maintenance window retained until server expiry");
    expect(res.keySelfRevoked).toBe(false);
    expect(h.getReleased()).toBe(false);
    expect(h.events).not.toContain("unload");
    expect(h.events).not.toContain("restore");
    expect(h.writeAttestation).not.toHaveBeenCalled();
  });

  it("retains window when residency cannot be restored", async () => {
    const h = harness({
      runningSequence: [
        [{ model: PREV_MODEL, state: "ready" }],
        [],
        [{ model: "wrong-model", state: "ready" }],
      ],
      windowActiveAfter: true,
    });
    const res = await h.run();
    expect(res.verdict).toBe("NO-GO");
    expect(res.residency.length).toBeGreaterThan(0);
    expect(res.closeError).toBe("maintenance window retained until server expiry");
    expect(h.getReleased()).toBe(false);
    expect(h.getDeletedKey()).toBe(false);
  });

  it("retains window on OOM kill, guarded unit restart, or inactive llama-swap", async () => {
    const oom = harness({ oomAfter: 9, windowActiveAfter: true });
    const oomRes = await oom.run();
    expect(oomRes.anomaly).toMatch(/OOM/i);
    expect(oomRes.closeError).toBe("maintenance window retained until server expiry");
    expect(oom.getReleased()).toBe(false);

    const restart = harness({
      unitsAfter: [
        unitState("home-gateway.service", { restarts: "1" }),
        unitState("cloudflared.service"),
        unitState("claude-rc.service"),
      ],
      windowActiveAfter: true,
    });
    const restartRes = await restart.run();
    expect(restartRes.verdict).toBe("NO-GO");
    expect(restartRes.closeError).toBe("maintenance window retained until server expiry");
    expect(restart.getReleased()).toBe(false);

    const swapDown = harness({ swapStateAfter: "failed", windowActiveAfter: true });
    const swapRes = await swapDown.run();
    expect(swapRes.anomaly).toContain("llama-swap.service is failed");
    expect(swapRes.closeError).toBe("maintenance window retained until server expiry");
    expect(swapDown.getReleased()).toBe(false);
  });

  it("retains window and skips unload/restore on promotion lock contention", async () => {
    const h = harness({
      promote: async () => { throw new Error("another promotion holds the llama-swap lock"); },
      windowActiveAfter: true,
    });
    const res = await h.run();
    expect(res.verdict).toBe("NO-GO");
    expect(res.anomaly).toContain("promote-manual holds");
    expect(res.closeError).toBe("maintenance window retained until server expiry");
    expect(h.getReleased()).toBe(false);
    expect(h.events).not.toContain("unload");
  });

  it("releases window cleanly on PromotionRolledBackError with verdict NO-GO and no attestation", async () => {
    const h = harness({
      promote: async () => { throw new PromotionRolledBackError("warm-up failed"); },
      pendingAfterFail: false,
    });
    const res = await h.run();
    expect(res).toMatchObject({
      verdict: "NO-GO",
      endStateVerified: true,
      rolledBack: true,
      promoteOk: false,
      attestationWritten: false,
      windowClosed: true,
      closeError: null,
      residency: [],
    });
    expect(h.getReleased()).toBe(true);
    expect(h.writeAttestation).not.toHaveBeenCalled();
  });

  it("returns NO-GO if attestation write fails even after clean window release", async () => {
    const h = harness({
      writeAttestation: () => { throw new Error("ENOSPC"); },
    });
    const res = await h.run();
    expect(res).toMatchObject({
      verdict: "NO-GO",
      endStateVerified: true,
      promoteOk: true,
      attestationWritten: false,
      windowClosed: true,
    });
    expect(h.getReleased()).toBe(true);
  });

  it("refuses to start mutation when remaining budget is below mutationBudgetSeconds", async () => {
    const h = harness({
      deadlineAt: BASE_NOW + (ROSTER_LIMITS.mutationBudgetSeconds - 1) * 1000,
    });
    const res = await h.run();
    expect(res.verdict).toBe("NO-GO");
    expect(res.mutated).toBe(false);
    expect(res.closeError).toBe(null);
    expect(h.promoteTransactionally).not.toHaveBeenCalled();
    expect(h.getReleased()).toBe(true);
  });

  it("stops before mutation on pre-aborted SIGTERM and finishes cleanly when SIGTERM fires mid-transaction", async () => {
    const pre = new AbortController();
    pre.abort(new Error("interrupted by SIGTERM"));
    const hPre = harness({ controller: pre });
    const resPre = await hPre.run();
    expect(resPre.mutated).toBe(false);
    expect(hPre.promoteTransactionally).not.toHaveBeenCalled();
    expect(hPre.getReleased()).toBe(true);

    const mid = new AbortController();
    const hMid = harness({
      controller: mid,
      promote: async () => {
        mid.abort(new Error("interrupted by SIGTERM"));
        return { unchanged: false } as Awaited<ReturnType<RosterWindowDeps["promoteTransactionally"]>>;
      },
    });
    const resMid = await hMid.run();
    expect(resMid).toMatchObject({ verdict: "GO", mutated: true, attestationWritten: true, residency: [] });
    expect(hMid.getReleased()).toBe(true);
  });

  it("removes an entry, then its attestation, and restores the model that was loaded (INFER-750)", async () => {
    const h = harness({ removeModels: ["gone-1"], modelsListed: [PREV_MODEL, "gone-1"] });
    const res = await h.run();
    expect(res).toMatchObject({
      verdict: "GO", promoted: true, promoteOk: true, attestationWritten: false, attestationRemoved: true, backupId: "b",
      restoreTarget: PREV_MODEL, residency: [], residencyRead: true, windowClosed: true, keySelfRevoked: true,
    });
    expect(h.removeTransactionally).toHaveBeenCalledWith(["gone-1"], { restartCommand: ["/usr/bin/systemctl", "restart", "llama-swap"] });
    expect(h.events.filter((e) => e !== "running")).toEqual(["remove:gone-1", "rm-att:gone-1", "unload", "restore"]);
    expect(h.promoteTransactionally).not.toHaveBeenCalled();
    expect(h.writeAttestation).not.toHaveBeenCalled();
  });

  it("does not remove the model that is loaded, and changes nothing (INFER-750)", async () => {
    const h = harness({ removeModels: ["gone-1", PREV_MODEL], modelsListed: [PREV_MODEL, "gone-1"] });
    const res = await h.run();
    expect(res).toMatchObject({ verdict: "NO-GO", mutated: false, attestationRemoved: false, windowClosed: true });
    expect(res.childError).toContain("is loaded");
    expect(h.removeTransactionally).not.toHaveBeenCalled();
    expect(h.getReleased()).toBe(true);
  });

  it("does not start a removal of a model that llama-swap does not list (INFER-750)", async () => {
    const h = harness({ removeModels: ["gone-1"], modelsListed: [PREV_MODEL] });
    const res = await h.run();
    expect(res).toMatchObject({ verdict: "NO-GO", mutated: false, windowClosed: true });
    expect(res.childError).toContain("does not list gone-1");
    expect(h.removeTransactionally).not.toHaveBeenCalled();
  });

  it("keeps the attestation when a removal rolls back, and is NO-GO when it cannot be deleted (INFER-750)", async () => {
    const back = harness({ removeModels: ["gone-1"], modelsListed: [PREV_MODEL, "gone-1"], remove: async () => { throw new PromotionRolledBackError("restored"); } });
    expect(await back.run()).toMatchObject({ verdict: "NO-GO", rolledBack: true, promoted: false, windowClosed: true, residency: [] });
    expect(back.removeAttestation).not.toHaveBeenCalled();
    const stuck = harness({ removeModels: ["gone-1"], modelsListed: [PREV_MODEL, "gone-1"], removeAttestation: () => { throw new Error("EROFS"); } });
    expect(await stuck.run()).toMatchObject({ verdict: "NO-GO", promoted: true, attestationRemoved: false });
  });

  it("removes several entries in one go, and is NO-GO when one is unlisted or keeps its attestation (INFER-773)", async () => {
    const batch = { removeModels: ["gone-1", "gone-2"], modelsListed: [PREV_MODEL, "gone-1", "gone-2"] };
    const h = harness(batch);
    expect(await h.run()).toMatchObject({ verdict: "GO", attestationRemoved: true, restoreTarget: PREV_MODEL });
    expect(h.removeTransactionally).toHaveBeenCalledTimes(1);
    expect(h.events.filter((e) => e !== "running")).toEqual(["remove:gone-1,gone-2", "rm-att:gone-1", "rm-att:gone-2", "unload", "restore"]);
    const unlisted = harness({ ...batch, modelsListed: [PREV_MODEL, "gone-1"] });
    expect(await unlisted.run()).toMatchObject({ verdict: "NO-GO", mutated: false, windowClosed: true });
    expect(unlisted.removeTransactionally).not.toHaveBeenCalled();
    const routed = harness({ ...batch, routed: "the gateway's routing table still sends sql to gone-2" });
    expect(await routed.run()).toMatchObject({ verdict: "NO-GO", mutated: false, windowClosed: true, childError: expect.stringContaining("still sends sql") as string });
    expect(routed.removeTransactionally).not.toHaveBeenCalled();
    const left = harness({ ...batch, removeAttestation: (key) => { if (key === "gone-1") throw new Error("EROFS"); } });
    expect(await left.run()).toMatchObject({ verdict: "NO-GO", promoted: true, attestationRemoved: false });
    expect(left.removeAttestation).toHaveBeenCalledWith("gone-2");
  });

  it("retains the window when an interrupted removal leaves its recovery record (INFER-750)", async () => {
    const h = harness({ removeModels: ["gone-1"], modelsListed: [PREV_MODEL, "gone-1"], remove: async () => { throw new Error("crash"); }, pendingAfterFail: true, windowActiveAfter: true });
    expect(await h.run()).toMatchObject({ verdict: "NO-GO", recoveryNeeded: true, windowClosed: false });
    expect(h.events).not.toContain("unload");
  });

  const LOOM = "qwen4-35b-a3b-loom";
  const NIMBLE = "bespoke-nimble-9b";
  const ready = (...models: string[]) => models.map((model) => ({ model, state: "ready" }));
  const residentsRun = { residents: [[LOOM, NIMBLE]], modelsListed: [LOOM, NIMBLE, PREV_MODEL] };

  it("writes the resident sets, proves the first one loaded together, and restores what was loaded (INFER-746)", async () => {
    const h = harness({ ...residentsRun, openedModels: [LOOM], runningSequence: [ready(LOOM), ready(LOOM, NIMBLE), [], ready(LOOM)] });
    expect(await h.run()).toMatchObject({
      verdict: "GO", promoted: true, residentsProven: true, proof: { usableGib: 80 }, backupId: "b",
      restoreTarget: LOOM, residency: [], windowClosed: true, keySelfRevoked: true,
    });
    expect(h.events.filter((e) => e !== "running")).toEqual(["write-sets", `load:${LOOM}`, `load:${NIMBLE}`, `load:${LOOM}`, `load:${NIMBLE}`, "unload", `load:${LOOM}`]);
    expect(h.removeAttestation).not.toHaveBeenCalled();
    expect(h.writeAttestation).not.toHaveBeenCalled();
  });

  it("rolls the resident sets back when a model is evicted or too little memory is left (INFER-746)", async () => {
    const evicted = harness({ ...residentsRun, openedModels: [LOOM], runningSequence: [ready(LOOM), ready(NIMBLE), [], ready(LOOM)] });
    const a = await evicted.run();
    expect(a).toMatchObject({ verdict: "NO-GO", rolledBack: true, promoted: false, residentsProven: false, windowClosed: true, residency: [] });
    expect(a.promoteError).toContain("do not stay loaded together");
    const tight = harness({ ...residentsRun, usableGib: 19.96, openedModels: [LOOM], runningSequence: [ready(LOOM), ready(LOOM, NIMBLE), [], ready(LOOM)] });
    const b = await tight.run();
    expect(b).toMatchObject({ verdict: "NO-GO", rolledBack: true, proof: null, windowClosed: true });
    expect(b.promoteError).toContain("only 19.9 GiB usable");
  });

  it("proves an unchanged config again, and is NO-GO when that fails (INFER-746)", async () => {
    const h = harness({ ...residentsRun, liveSets: [[LOOM, NIMBLE]], residentsUnchanged: true, usableGib: 10, openedModels: [LOOM], runningSequence: [ready(LOOM), ready(LOOM, NIMBLE), [], ready(LOOM)] });
    expect(await h.run()).toMatchObject({ verdict: "NO-GO", promoted: false, residentsProven: false, windowClosed: true, residency: [] });
  });

  it("restores both residents after an ordinary change of another entry (INFER-746)", async () => {
    const h = harness({ liveSets: [[LOOM, NIMBLE]], modelsListed: [LOOM, NIMBLE, PREV_MODEL], openedModels: [LOOM, NIMBLE], runningSequence: [ready(LOOM, NIMBLE), [], ready(LOOM, NIMBLE)] });
    expect(await h.run()).toMatchObject({ verdict: "GO", attestationWritten: true, restoreTarget: `${LOOM}, ${NIMBLE}`, residency: [] });
  });

  it("reads grouping it did not write as no sets, so other roster runs keep working (INFER-746)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "sets-")), "c.yaml");
    writeFileSync(path, "groups:\n  g: {}\nmodels:\n  a:\n    ttl: 1\n");
    expect(readResidentSets(path)).toEqual([]);
    expect(() => readResidentSets(`${path}.absent`)).toThrow();
  });

  it("restores both residents after the config is unchanged, and only the chat model once the sets are gone (INFER-746)", async () => {
    const liveSets = [[LOOM, NIMBLE]];
    const keep = harness({ ...residentsRun, liveSets, residentsUnchanged: true, openedModels: [NIMBLE, LOOM], runningSequence: [ready(NIMBLE, LOOM), ready(NIMBLE, LOOM), [], ready(NIMBLE, LOOM)] });
    expect(await keep.run()).toMatchObject({ verdict: "GO", promoted: false, proof: { usableGib: 80 }, backupId: null, restoreTarget: `${NIMBLE}, ${LOOM}`, residency: [] });
    const back = harness({ ...residentsRun, residents: [], liveSets, openedModels: [NIMBLE, LOOM], runningSequence: [ready(NIMBLE, LOOM), [], ready(LOOM)] });
    expect(await back.run()).toMatchObject({ verdict: "GO", promoted: true, residentsProven: true, proof: null, restoreTarget: LOOM, residency: [] });
  });

  it("does not start with two loaded models that no resident set holds (INFER-746)", async () => {
    const h = harness({ ...residentsRun, openedModels: [LOOM, PREV_MODEL], runningSequence: [ready(LOOM, PREV_MODEL)] });
    expect(await h.run()).toMatchObject({ verdict: "NO-GO", mutated: false, windowClosed: true });
    expect(h.residentsTransactionally).not.toHaveBeenCalled();
  });

  it("aborts before mutation when requireToolChoiceNoneStrip re-check fails or window mismatches", async () => {
    const dropped = harness({
      configPatch: { requireToolChoiceNoneStrip: true },
      windowProbeBody: {
        active: true,
        toolChoiceNone: "raw",
        evidence: {
          mode: "exclusive",
          startedAt: "2026-12-23T12:00:00.000Z",
          expiresAt: WINDOW_EXPIRES,
          holdModel: "single",
        },
      },
    });
    const rDropped = await dropped.run();
    expect(rDropped.verdict).toBe("NO-GO");
    expect(rDropped.mutated).toBe(false);
    expect(rDropped.closeError).toBe(null);
    expect(rDropped.childError).toBe("Error");
    expect(dropped.promoteTransactionally).not.toHaveBeenCalled();

    const mismatch = harness({
      configPatch: { requireToolChoiceNoneStrip: true },
      windowProbeBody: {
        active: true,
        toolChoiceNone: "strip-tools-v1",
        evidence: {
          mode: "exclusive",
          startedAt: "2026-12-23T11:59:00.000Z",
          expiresAt: WINDOW_EXPIRES,
          holdModel: "single",
        },
      },
    });
    const rMismatch = await mismatch.run();
    expect(rMismatch.verdict).toBe("NO-GO");
    expect(rMismatch.mutated).toBe(false);
    expect(rMismatch.closeError).toBe(null);
    expect(rMismatch.childError).toBe("Error");
    expect(mismatch.promoteTransactionally).not.toHaveBeenCalled();
  });
});

describe("executeRosterRecoverWindow (INFER-620)", () => {
  const GATEWAY = "http://127.0.0.1:8080";
  const KEY = "hs_admin_" + "a".repeat(32);
  const ALIAS = "op-roster-rec-20261223-k1";
  const PREV_MODEL = "qwen3-30b-instruct";
  const BASE_NOW = Date.parse("2026-12-23T12:00:00.000Z");
  const WINDOW_EXPIRES = "2026-12-23T12:30:00.000Z";
  const BACKUP_ID = "manual-promotion-backup-20261223T115000Z-abcdef12";

  const unitState = (unit: string, overrides: Partial<ProtectedUnitState> = {}): ProtectedUnitState => ({
    unit, activeState: "active", mainPid: "100", restarts: "0", memoryLimits: "", ...overrides,
  });
  const sample = (oomKill = 8): HostSample => ({
    timestamp: BASE_NOW,
    usableBytes: 80 * 1024 ** 3,
    availableBytes: 80 * 1024 ** 3,
    swapUsedBytes: 0,
    psiSomeAvg10: 0,
    psiFullAvg10: 0,
    oomKill,
    anonBytes: 0,
    fileBytes: 0,
  } as unknown as HostSample);
  const openedEvidence = (): MaintenanceWindowOpeningEvidence => ({
    mode: "exclusive",
    startedAt: "2026-12-23T12:00:00.000Z",
    expiresAt: WINDOW_EXPIRES,
    holdModel: "single",
    jobHoldExpiresAt: WINDOW_EXPIRES,
    runningModels: [{ model: PREV_MODEL, state: "ready" }],
  } as unknown as MaintenanceWindowOpeningEvidence);

  function recoverHarness(opts: {
    pendingBefore?: boolean;
    pendingAfter?: boolean;
    recover?: RosterRecoverWindowDeps["recoverTransactionally"];
    runningAfter?: Array<{ model: string; state: string }>;
    oomAfter?: number;
    windowActiveAfter?: boolean;
    modelsListed?: string[];
    /** Loaded when the window opens, instead of PREV_MODEL alone (INFER-746). */
    openedModels?: string[];
    setsAfter?: string[][];
  } = {}) {
    const opened = (opts.openedModels ?? [PREV_MODEL]).map((model) => ({ model, state: "ready" }));
    let pending = opts.pendingBefore ?? true;
    let runningCalls = 0;
    let released = false;
    let deletedKey = false;
    const baseline = {
      oomKill: 8,
      protectedUnits: [unitState("home-gateway.service"), unitState("cloudflared.service"), unitState("claude-rc.service")],
    };
    const params: RosterRecoverWindowParams = { gatewayOrigin: GATEWAY, apiKey: KEY, ttlSeconds: 1620, baseline };
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${LLAMASWAP_ORIGIN}/running`) {
        runningCalls++;
        const next = runningCalls === 1
          ? opened
          : runningCalls === 2
            ? []
            : (opts.runningAfter ?? [{ model: PREV_MODEL, state: "ready" }]);
        return Response.json({ running: next });
      }
      if (url === `${LLAMASWAP_ORIGIN}/api/models/unload`) return new Response("", { status: 200 });
      if (url === `${LLAMASWAP_ORIGIN}/v1/models`) {
        return Response.json({ data: (opts.modelsListed ?? [PREV_MODEL]).map((id) => ({ id })) });
      }
      if (url.startsWith(`${LLAMASWAP_ORIGIN}/v1/`)) return Response.json({ ok: true });
      if (url === `${GATEWAY}/admin/maintenance/window`) {
        return Response.json({
          active: opts.windowActiveAfter ?? false,
          evidence: { mode: "exclusive", startedAt: "2026-12-23T12:00:00.000Z", expiresAt: WINDOW_EXPIRES, holdModel: "single" },
        });
      }
      if (url === `${GATEWAY}/admin/keys/${encodeURIComponent(ALIAS)}` && init?.method === "DELETE") {
        deletedKey = true;
        return new Response("", { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const recoverTransactionally = vi.fn<RosterRecoverWindowDeps["recoverTransactionally"]>(
      opts.recover ?? (async () => {
        pending = opts.pendingAfter ?? false;
        return { recovered: true, backupId: BACKUP_ID };
      }),
    );
    const deps: RosterRecoverWindowDeps = {
      fetch: fetchImpl as typeof fetch,
      recoverTransactionally,
      readResidentSets: () => opts.setsAfter ?? [],
      promotionPending: () => pending,
      readUnits: async (units) => units.map((u) => unitState(u)),
      readSample: async () => sample(opts.oomAfter ?? 8),
      runMaintenanceWindowCommand: async (_cfg, io) => {
        let childRc = 1;
        let err: unknown = null;
        try {
          childRc = await io.runChild(["roster-recover"], { ...openedEvidence(), runningModels: opened } as MaintenanceWindowOpeningEvidence, io.signal, BASE_NOW + 1800 * 1000);
        } catch (e) {
          err = e;
        }
        released = io.canReleaseWindow();
        if (!released) throw new Error("maintenance window retained until server expiry");
        if (err !== null) throw err;
        return { exitCode: childRc, opened: openedEvidence() } as unknown as Awaited<ReturnType<RosterRecoverWindowDeps["runMaintenanceWindowCommand"]>>;
      },
      now: () => BASE_NOW,
      sleep: async () => undefined,
      signal: new AbortController().signal,
      log: () => undefined,
      rosterKeyAlias: ALIAS,
    };
    return {
      run: () => executeRosterRecoverWindow(params, deps),
      recoverTransactionally,
      getReleased: () => released,
      getDeletedKey: () => deletedKey,
    };
  }

  it("recovers inside the window, restores residency, releases window, and self-revokes key", async () => {
    const h = recoverHarness();
    const res = await h.run();
    expect(res).toMatchObject({
      mode: "recover",
      verdict: "GO",
      endStateVerified: true,
      windowOpened: true,
      windowClosed: true,
      recovered: true,
      recoveredBackupId: BACKUP_ID,
      recoveryNeeded: false,
      mutated: true,
      restoreTarget: PREV_MODEL,
      residency: [],
      residencyRead: true,
      anomaly: null,
      keySelfRevoked: true,
      closeError: null,
    });
    expect(h.getReleased()).toBe(true);
    expect(h.getDeletedKey()).toBe(true);
    expect(rosterFinishChecks(res).every(([ok]) => ok)).toBe(true);
    // Recover mode fails closed on false, string, or missing `recovered`.
    expect(rosterFinishChecks({ ...res, recovered: false }).some(([ok]) => !ok)).toBe(true);
    expect(rosterFinishChecks({ ...res, recovered: "true" }).some(([ok]) => !ok)).toBe(true);
    expect(rosterFinishChecks({ ...res, recovered: undefined }).some(([ok]) => !ok)).toBe(true);
    // Omitted mode falls back to change checks requiring attestation.
    const noMode = { ...res, mode: undefined, promoted: true, attestationWritten: false };
    expect(rosterFinishChecks(noMode).some(([ok]) => !ok)).toBe(true);
  });

  it("recovers an interrupted change of resident sets with two models loaded (INFER-746)", async () => {
    const both = ["bespoke-nimble-9b", "qwen4-35b-a3b-loom"];
    const rows = both.map((model) => ({ model, state: "ready" }));
    const gone = recoverHarness({ openedModels: both, modelsListed: both, runningAfter: [rows[1]!] });
    expect(await gone.run()).toMatchObject({ verdict: "GO", recovered: true, restoreTarget: both[1], residency: [] });
    const kept = recoverHarness({ openedModels: both, modelsListed: both, setsAfter: [both], runningAfter: rows });
    expect(await kept.run()).toMatchObject({ verdict: "GO", restoreTarget: both.join(", "), residency: [] });
  });

  it("refuses without mutating when promote.pending is absent", async () => {
    const h = recoverHarness({ pendingBefore: false });
    const res = await h.run();
    expect(res.verdict).toBe("NO-GO");
    expect(res.mutated).toBe(false);
    expect(res.closeError).toBe(null);
    expect(h.recoverTransactionally).not.toHaveBeenCalled();
    expect(h.getReleased()).toBe(true);
  });

  it("retains the window when recovery fails and promote.pending remains", async () => {
    const h = recoverHarness({
      pendingAfter: true,
      windowActiveAfter: true,
      recover: async () => { throw new Error("restart command exited 1"); },
    });
    const res = await h.run();
    expect(res.verdict).toBe("NO-GO");
    expect(res.recoveryNeeded).toBe(true);
    expect(res.closeError).toBe("maintenance window retained until server expiry");
    expect(h.getReleased()).toBe(false);
    expect(h.getDeletedKey()).toBe(false);
  });

  it("retains the window on lock contention", async () => {
    const h = recoverHarness({
      pendingAfter: true,
      windowActiveAfter: true,
      recover: async () => { throw new Error("[promote-manual] another promotion holds /etc/llama-swap.promote.lock (pid 42)"); },
    });
    const res = await h.run();
    expect(res.verdict).toBe("NO-GO");
    expect(res.anomaly).toBe("another promote-manual holds the llama-swap lock");
    expect(res.closeError).toBe("maintenance window retained until server expiry");
    expect(h.getReleased()).toBe(false);
    expect(h.getDeletedKey()).toBe(false);
  });

  it("retains the window when residency cannot be restored or OOM increases", async () => {
    const badResidency = recoverHarness({ runningAfter: [], windowActiveAfter: true });
    const r1 = await badResidency.run();
    expect(r1.verdict).toBe("NO-GO");
    expect(r1.closeError).toBe("maintenance window retained until server expiry");
    expect(badResidency.getReleased()).toBe(false);

    const oom = recoverHarness({ oomAfter: 9, windowActiveAfter: true });
    const r2 = await oom.run();
    expect(r2.verdict).toBe("NO-GO");
    expect(r2.anomaly).toMatch(/OOM/i);
    expect(r2.closeError).toBe("maintenance window retained until server expiry");
    expect(oom.getReleased()).toBe(false);
  });

  it("validates pending recovery journal id and backup existence (INFER-620 P2-2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "promote-rec-"));
    const cfg = join(dir, "config.yaml");
    expect(readPendingRecovery(cfg)).toEqual({ pending: false });

    const journal = `${cfg}.promote.pending`;
    writeFileSync(journal, "../../etc/passwd\n");
    expect(() => readPendingRecovery(cfg)).toThrow(/invalid backup id/);

    writeFileSync(journal, `${BACKUP_ID}\n`);
    expect(readPendingRecovery(cfg)).toEqual({
      pending: true,
      backupId: BACKUP_ID,
      backupPath: join(dir, `${BACKUP_ID}.yaml`),
      backupExists: false,
    });

    writeFileSync(join(dir, `${BACKUP_ID}.yaml`), "models: {}\n");
    expect(readPendingRecovery(cfg)).toEqual({
      pending: true,
      backupId: BACKUP_ID,
      backupPath: join(dir, `${BACKUP_ID}.yaml`),
      backupExists: true,
    });
  });
});

describe("agent start pins (INFER-671)", () => {
  const RUNNER = "a".repeat(40);
  const GW = "b".repeat(40);
  const inputs = { configSha256: "c".repeat(64), specSha256: "d".repeat(64) };
  const typed = { ROSTER_APPROVED_RUNNER: RUNNER, ROSTER_APPROVED_CONFIG_SHA12: "c".repeat(12), ROSTER_APPROVED_SPEC_SHA12: "d".repeat(12) };
  const agent = { ...typed, ROSTER_APPROVED_RESIDENTS: "qwen3-30b-instruct", ROSTER_APPROVED_GATEWAY: GW };

  it("accepts matching pins for a typed and an agent start, and an old op that sets none", () => {
    expect(rosterApprovalPinProblems({}, inputs, null, false)).toEqual([]);
    expect(rosterApprovalPinProblems(typed, inputs, RUNNER, true)).toEqual([]);
    expect(rosterApprovalPinProblems(agent, inputs, RUNNER, true)).toEqual([]);
  });

  it("refuses a changed config, spec or checkout, a dirty worktree, and missing agent facts", () => {
    expect(rosterApprovalPinProblems(typed, { ...inputs, configSha256: "e".repeat(64) }, RUNNER, true)).toEqual(["the config changed since the dry run"]);
    expect(rosterApprovalPinProblems(typed, { ...inputs, specSha256: "e".repeat(64) }, RUNNER, true)).toEqual(["the spec changed since the dry run"]);
    expect(rosterApprovalPinProblems(typed, inputs, "f".repeat(40), true)).toEqual(["the runner checkout changed since the dry run"]);
    expect(rosterApprovalPinProblems(typed, inputs, RUNNER, false)[0]).toContain("uncommitted changes");
    expect(rosterApprovalPinProblems({ ...typed, ROSTER_APPROVED_SPEC_SHA12: undefined }, inputs, RUNNER, true)).toEqual(["the approved spec digest (ROSTER_APPROVED_SPEC_SHA12) is missing or invalid"]);
    expect(rosterApprovalPinProblems({ ROSTER_APPROVED_GATEWAY: GW }, inputs, RUNNER, true).join("; ")).toMatch(/ROSTER_APPROVED_CONFIG_SHA12.*ROSTER_APPROVED_RUNNER.*ROSTER_APPROVED_SPEC_SHA12.*ROSTER_APPROVED_RESIDENTS/);
    expect(rosterApprovalPinProblems({ ...agent, ROSTER_APPROVED_GATEWAY: "short" }, inputs, RUNNER, true)).toEqual(["the approved gateway commit (ROSTER_APPROVED_GATEWAY) is missing or invalid"]);
    expect(rosterApprovalPinProblems({ ...agent, ROSTER_APPROVED_RESIDENTS: "bad model!" }, inputs, RUNNER, true)).toEqual(["the approved resident set (ROSTER_APPROVED_RESIDENTS) is invalid"]);
  });

  it("detects resident or gateway drift after the window opens, and ignores a typed start", () => {
    expect(rosterOpeningApprovalDrift(typed, [{ model: "x" }], null)).toBeNull();
    expect(rosterOpeningApprovalDrift(agent, [{ model: "qwen3-30b-instruct" }], `${GW}\n`)).toBeNull();
    expect(rosterOpeningApprovalDrift(agent, [], `${GW}\n`)).toBeNull();
    expect(rosterOpeningApprovalDrift(agent, [{ model: "gemma4" }], `${GW}\n`)).toContain("gemma4 not in the approved set");
    expect(rosterOpeningApprovalDrift(agent, [{ model: "qwen3-30b-instruct" }], `${"e".repeat(40)}\n`)).toContain("redeployed");
    expect(rosterOpeningApprovalDrift(agent, [{ model: "qwen3-30b-instruct" }], null)).toContain("missing or unreadable");
  });
});

describe("owner git environment (INFER-671)", () => {
  it("carries the owner's HOME so git reads the same global excludes as op", () => {
    expect(ownerGitEnv("/home/magnus")).toEqual({ PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/home/magnus" });
    expect(ownerGitEnv(undefined)).toEqual({ PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" });
    expect(ownerGitEnv("relative")).not.toHaveProperty("HOME");
  });
});
