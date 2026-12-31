import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { Engine, type Action, type EngineOptions } from "../src/homeserver/op/engine.js";
import { createRosterProcedure, createRosterRecoverProcedure, createRosterRemoveProcedure, createRosterResidentsProcedure, KEY_TTL_SECONDS, MAX_WINDOW_SECONDS, STOP_TIMEOUT_SECONDS } from "../src/homeserver/op/procedures/roster.js";
import { main as opMain, parseRunFlags } from "../scripts/op.js";
import { listRuns } from "../src/homeserver/op/state.js";
import type { CommandResult, RunOptions } from "../src/homeserver/op/host.js";
import { ROSTER_LIMITS, ROSTER_RUNS_ROOT } from "../src/homeserver/roster-change.js";
import { CANARY, FakeM5, HOME, LIVE, NODE, REPO, SHA, type FakeUnit } from "./op-fake-host.js";

// The fake host serves the INFER-574 fixture as deploy/roster/current.json (see roster-change.test.ts).
const CONFIG = readFileSync(new URL("./fixtures/roster-infer-574.json", import.meta.url), "utf8");
const SPEC_PATH = JSON.parse(CONFIG).spec as string;
const SPEC = readFileSync(new URL(`../${SPEC_PATH}`, import.meta.url), "utf8");
const MODEL = "qwen4-35b-a3b-q8-swarm";
const CONFIG_SHA256 = createHash("sha256").update(CONFIG).digest("hex");
const SPEC_SHA256 = createHash("sha256").update(SPEC).digest("hex");
const NOT_AFTER = "2026-12-11T06:00:00Z";

/** The fake M5 with the roster runner's dry run and receipt. */
class RosterM5 extends FakeM5 {
  dryRun: Record<string, unknown> = {};
  receipt: Record<string, unknown> = {};
  chmods: string[][] = [];

  constructor() {
    super();
    this.answer = "roster";
    this.files.set(`${REPO}/deploy/roster/current.json`, { text: CONFIG, mode: 0o644 });
    this.files.set(`${REPO}/${SPEC_PATH}`, { text: SPEC, mode: 0o644 });
  }

  override async run(command: string, args: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
    if (command === "chmod") {
      if (options.root !== true || !this.sudo) return { code: 1, stdout: "", stderr: "not root" };
      this.chmods.push([...args]);
      return { code: 0, stdout: "", stderr: "" };
    }
    return super.run(command, args, options);
  }

  protected override systemdRun(args: readonly string[]): CommandResult {
    if (!args.includes("--pipe")) return super.systemdRun(args);
    const keyFile = this.keyFileFor(args);
    const secret = keyFile === null ? undefined : this.keyFiles.get(keyFile);
    const key = [...this.keys.values()].find((k) => k.secret === secret);
    const status = key === undefined || key.status !== "active" ? 401 : key.scope === "maintenance" ? 200 : 403;
    const report = {
      dryRun: true,
      backendRequests: 0,
      gatewayRequests: 2,
      grantOnlyLive: status === 200,
      ready: status === 200 && !this.windowActive,
      problems: status === 200 ? [] : [`the key is not maintenance scope (HTTP ${status})`],
      keyCheck: { httpStatus: status, admin: status === 200, windowActive: status === 200 ? this.windowActive : null, error: null },
      ticket: "INFER-574",
      action: "add",
      model: MODEL,
      configSha256: CONFIG_SHA256,
      specSha256: SPEC_SHA256,
      ggufSha256Ok: true,
      runtimeCommitOk: true,
      rosterSize: 9,
      gatewayOrigin: "http://127.0.0.1:8080",
      runnerRelease: SHA,
      worktreeClean: true,
      protected: ["home-gateway.service", "cloudflared.service", "llama-swap.service"].map((unit) => ({ unit, activeState: "active" })),
      usableGiB: 80.1,
      oomKill: 0,
      uid: args.includes("--uid=root") ? 0 : 1000,
      ...this.dryRun,
    };
    return { code: report.ready ? 0 : 1, stdout: JSON.stringify(report, null, 2), stderr: `debug ${CANARY}\n` };
  }

  protected override outRootOf(unit: FakeUnit): string | null {
    const i = unit.argv.indexOf("--run-id");
    return i < 0 ? null : `${ROSTER_RUNS_ROOT}/${unit.argv[i + 1]!}`;
  }

  override completeRunner(unitName: string, options: { clean?: boolean; selfRevoke?: boolean } = {}): void {
    const unit = this.units.get(unitName)!;
    const clean = options.clean ?? true;
    const outRoot = this.outRootOf(unit)!;
    const alias = (unit.argv.find((a) => a.startsWith("Environment=ROSTER_KEY_ALIAS=")) ?? "").split("=")[2] ?? "";
    if (clean) {
      this.windowActive = false;
      this.running = [{ model: "qwen3-30b-instruct", state: "ready" }];
      if (options.selfRevoke !== false && this.keys.has(alias)) {
        this.keys.get(alias)!.status = "revoked";
        this.revokedBySelf = true;
      }
    }
    const dir = `${outRoot}/2026-12-11T02-00-05-000Z`;
    this.files.set(`${dir}/receipt.json`, {
      text: JSON.stringify({
        verdict: clean ? "GO" : "NO-GO",
        startError: null,
        promoteError: null,
        closeError: clean ? null : "maintenance window retained until server expiry",
        windowOpened: true,
        windowClosed: clean,
        promoted: true,
        rolledBack: false,
        recoveryNeeded: false,
        restoreTarget: "qwen3-30b-instruct",
        residency: [],
        residencyRead: true,
        anomaly: null,
        attestationWritten: clean,
        keySelfRevoked: clean && options.selfRevoke !== false,
        ...this.receipt,
      }),
      mode: 0o600,
    });
    this.files.set(`${dir}/summary.md`, { text: `# Roster change ${MODEL} (INFER-574)\n\n- Result: **GO**\n${CANARY}\n`, mode: 0o600 });
    unit.activeState = "inactive";
    unit.subState = "dead";
    unit.result = clean ? "success" : "exit-code";
  }
}

function engine(host: FakeM5, extra: Partial<EngineOptions> = {}): Engine {
  return new Engine(createRosterProcedure(), { host, repo: REPO, node: NODE, pollMs: 1_000, progressMs: 60_000, ...extra });
}

async function act(host: FakeM5, action: Action): Promise<number> {
  return engine(host).dispatch(action);
}

function errorCode(host: FakeM5): string | null {
  const line = [...host.out].reverse().find((l) => l.startsWith("FEL "));
  return line === undefined ? null : line.slice(4).split(":")[0]!;
}

function finishOnWait(host: RosterM5, options: { clean?: boolean; selfRevoke?: boolean } = {}): void {
  host.onSleep = () => {
    for (const [name, unit] of host.units) {
      if (unit.activeState === "active" && !name.endsWith("-dryrun.service")) host.completeRunner(name, options);
    }
  };
}

describe("op roster", () => {
  it("runs start to verified finish as a root unit with one confirmation", async () => {
    const host = new RosterM5();
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    const [unitName, unit] = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))!;
    expect(unitName).toBe("roster-20261211t020000z.service");
    const argv = unit.argv;
    expect(argv).toContain("--uid=root");
    expect(argv).toContain("NoNewPrivileges=yes");
    expect(argv).toContain("LoadCredential=maintenance-key:/run/m5-op/roster-20261211t020000z/maintenance-key");
    expect(argv.join(" ")).not.toMatch(/M5_MAINTENANCE_KEY|hs_owner_/);
    expect(argv.join(" ")).not.toMatch(/ROSTER_GATEWAY_ENV|--out-root/);
    expect(argv).toContain("Environment=ROSTER_KEY_ALIAS=op-roster-20261211t020000z-k1");
    expect(argv.slice(argv.indexOf("scripts/roster-change.ts"))).toEqual([
      "scripts/roster-change.ts", "--config", "deploy/roster/current.json",
      "--window-end", "2026-12-11T02:30:00Z", "--run-id", "roster-20261211t020000z",
    ]);
    expect(argv).toContain("RuntimeMaxSec=1680");
    expect(argv).toContain(`TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`);
    expect(KEY_TTL_SECONDS).toBeGreaterThan(MAX_WINDOW_SECONDS + STOP_TIMEOUT_SECONDS);
    // Evidence is root-owned under /var/lib/m5-roster: the operator tool creates nothing there.
    expect([...host.files.keys()].some((f) => f.includes("/eval-runs/roster"))).toBe(false);
    // Nothing on the box changes before the typed confirmation: the runner locks the artifacts.
    expect(host.chmods).toEqual([]);
    // A stop never cuts the runner's mutation budget (promotion, rollback, unload, restore).
    expect(STOP_TIMEOUT_SECONDS).toBeGreaterThan(ROSTER_LIMITS.mutationBudgetSeconds);
    const text = host.out.join("\n");
    expect(text).toContain("Resultat: GO");
    expect(text).toContain("OK  llama-swap har samma laddade modell som före fönstret");
    expect(text).toContain("Återladdad modell: qwen3-30b-instruct");
    expect(host.activeKeys()).toEqual([]);
    expect(host.activeUnits()).toEqual([]);
    expect(host.windowActive).toBe(false);
    expect(listRuns(host, "roster")[0]!.phase).toBe("finished");
    expect(host.everythingVisible()).not.toContain("CANARY");
  });

  it("pins the typed start to the dry run's commit, config and spec, but fixes no approval (INFER-671)", async () => {
    const host = new RosterM5();
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    const argv = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))![1].argv;
    expect(argv).toContain(`Environment=ROSTER_APPROVED_RUNNER=${SHA}`);
    expect(argv).toContain(`Environment=ROSTER_APPROVED_CONFIG_SHA12=${CONFIG_SHA256.slice(0, 12)}`);
    expect(argv).toContain(`Environment=ROSTER_APPROVED_SPEC_SHA12=${SPEC_SHA256.slice(0, 12)}`);
    expect(argv.some((a) => a.startsWith("Environment=ROSTER_APPROVED_RESIDENTS="))).toBe(false);
    expect(argv.some((a) => a.startsWith("Environment=ROSTER_APPROVED_GATEWAY="))).toBe(false);
    const dry = [...host.units.entries()].find(([n]) => n.endsWith("-dryrun.service"));
    if (dry !== undefined) expect(dry[1].argv.some((a) => a.startsWith("Environment=ROSTER_APPROVED_"))).toBe(false);
  });

  it("refuses a dry run that reports no config or spec digest, or an unclean checkout (INFER-671)", async () => {
    for (const bad of [{ specSha256: null }, { configSha256: "x" }, { configSha256: "c".repeat(64) }, { specSha256: "d".repeat(64) }, { worktreeClean: false }, { worktreeClean: undefined }]) {
      const host = new RosterM5();
      host.dryRun = bad;
      expect(await act(host, "run")).toBe(1);
      expect(errorCode(host)).toBe("DRY_RUN_FAILED");
      expect(host.activeUnits()).toEqual([]);
    }
  });

  it("refuses an agent start past --not-after or without a readable gateway commit (INFER-671)", async () => {
    const approved = {
      runner: SHA.slice(0, 12), model: MODEL, action: "add", config: CONFIG_SHA256.slice(0, 12), spec: SPEC_SHA256.slice(0, 12),
      gguf: "346e63634df6", runtime: "74e7f44650e2", gateway: LIVE.slice(0, 12),
    };
    const expired = new RosterM5();
    expired.answer = null;
    expect(await engine(expired, { agentApproval: { ref: "cmsg_exp", expect: approved, notAfter: "2026-12-11T02:10:00Z", residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
    expect(errorCode(expired)).toBe("APPROVAL_EXPIRED");
    expect(expired.sudoValidations).toBe(0);
    expect(expired.activeUnits()).toEqual([]);

    const noMarker = new RosterM5();
    noMarker.answer = null;
    noMarker.files.delete("/home/magnus/home-server-eval/.deployed-commit");
    expect(await engine(noMarker, { agentApproval: { ref: "cmsg_nomarker", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
    expect(errorCode(noMarker)).toBe("APPROVAL_MISMATCH");
    expect(noMarker.activeUnits()).toEqual([]);
  });

  it("starts without the typed word when every approved fact matches (INFER-671), then finishes and revokes", async () => {
    const approved = {
      runner: SHA.slice(0, 12), model: MODEL, action: "add", config: CONFIG_SHA256.slice(0, 12), spec: SPEC_SHA256.slice(0, 12),
      gguf: "346e63634df6", runtime: "74e7f44650e2", gateway: LIVE.slice(0, 12),
    };
    const host = new RosterM5();
    host.answer = null;
    finishOnWait(host);
    expect(await engine(host, { agentApproval: { ref: "cmsg_roster1", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
    const argv = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))![1].argv;
    expect(argv).toContain("Environment=ROSTER_APPROVED_RESIDENTS=qwen3-30b-instruct");
    expect(argv).toContain(`Environment=ROSTER_APPROVED_GATEWAY=${LIVE}`);
    expect(argv).toContain(`Environment=ROSTER_APPROVED_SPEC_SHA12=${SPEC_SHA256.slice(0, 12)}`);
    expect(host.out.join("\n")).toContain("Resultat: GO");
    expect(host.activeKeys()).toEqual([]);
    expect(host.activeUnits()).toEqual([]);
  });

  it("refuses an agent start when any approved fact differs, and a second start with the same reference (INFER-671)", async () => {
    const approved = {
      runner: SHA.slice(0, 12), model: MODEL, action: "add", config: CONFIG_SHA256.slice(0, 12), spec: SPEC_SHA256.slice(0, 12),
      gguf: "346e63634df6", runtime: "74e7f44650e2", gateway: LIVE.slice(0, 12),
    };
    for (const bad of [
      { ...approved, model: "other-model" },
      { ...approved, action: "replace" },
      { ...approved, spec: "d".repeat(12) },
      { ...approved, gguf: "e".repeat(12) },
      { ...approved, runtime: "f".repeat(12) },
      { ...approved, gateway: "e".repeat(12) },
    ]) {
      const host = new RosterM5();
      host.answer = null;
      expect(await engine(host, { agentApproval: { ref: "cmsg_mismatch", expect: bad, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_MISMATCH");
      expect(host.activeUnits()).toEqual([]);
      expect(await act(host, "abort")).toBe(0);
      expect(host.activeKeys()).toEqual([]);
    }
    const once = new RosterM5();
    once.answer = null;
    finishOnWait(once);
    expect(await engine(once, { agentApproval: { ref: "cmsg_once", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
    expect(await engine(once, { agentApproval: { ref: "cmsg_once", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
    expect(errorCode(once)).toBe("APPROVAL_USED");
  });

  it("refuses a dry run that did not run as root", async () => {
    const host = new RosterM5();
    host.dryRun = { uid: 1000 };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("DRY_RUN_FAILED");
    expect(host.out.join("\n")).toContain("torrkörningen körde inte som root");
  });

  it("refuses a dry run for another model or action than the config", async () => {
    const host = new RosterM5();
    host.dryRun = { action: "replace" };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("DRY_RUN_FAILED");
    expect(host.out.join("\n")).toContain("modell eller åtgärd skiljer sig från configen");
  });

  it("refuses when the running gateway does not hide the grant-only model", async () => {
    const host = new RosterM5();
    host.dryRun = { grantOnlyLive: false };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("DRY_RUN_FAILED");
    expect(host.out.join("\n")).toContain("gatewayen döljer inte modellen");
    expect([...host.units.keys()].filter((n) => !n.endsWith("-dryrun.service"))).toHaveLength(0);
  });

  it("finishes a window that changed nothing as a clean NO-GO and shows why it stopped", async () => {
    const host = new RosterM5();
    host.receipt = {
      verdict: "NO-GO", mutated: false, promoted: false, residencyRead: false, residency: [], attestationWritten: false,
      childError: "the maintenance window is not covered by one job-queue hold: the job-queue hold ends before the window",
    };
    finishOnWait(host);
    await act(host, "run");
    const text = host.out.join("\n");
    expect(text).toContain("OK  llama-swap rördes inte (inget ändrades i fönstret)");
    expect(text).toContain("Stoppade före ändringen: the maintenance window is not covered by one job-queue hold");
    expect(text).toContain("Resultat: NO-GO");
    expect(text).not.toContain("NEJ ");
  });

  it("refuses a runtime that does not report the pinned commit", async () => {
    const host = new RosterM5();
    host.dryRun = { runtimeCommitOk: false };
    expect(await act(host, "run")).toBe(1);
    expect(host.out.join("\n")).toContain("runtimen stämmer inte med den pinnade versionen");
  });

  it("does not finish while residency is not restored, and abort cleans up", async () => {
    const host = new RosterM5();
    host.receipt = { residency: ["qwen3-30b-instruct was not restored"], verdict: "NO-GO" };
    finishOnWait(host, { clean: false });
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.out.join("\n")).toContain("NEJ llama-swap har samma laddade modell som före fönstret");
    expect(host.activeKeys()).toHaveLength(1);
    expect(await act(host, "abort")).toBe(0);
    expect(host.activeKeys()).toEqual([]);
  });

  it("does not finish when an interrupted promotion is left, and says so on abort", async () => {
    const host = new RosterM5();
    host.receipt = { recoveryNeeded: true, promoteError: "restart command exited 1", verdict: "NO-GO" };
    finishOnWait(host, { clean: false });
    expect(await act(host, "run")).toBe(1);
    expect(host.out.join("\n")).toContain("NEJ ingen avbruten ändring");
    host.out = [];
    expect(await act(host, "abort")).toBe(0);
    expect(host.out.join("\n")).toContain("En avbruten ändring finns kvar");
  });

  it("ignores a forged mode: recover field inside a normal roster receipt (INFER-620 P2-1)", async () => {
    const host = new RosterM5();
    host.receipt = { mode: "recover", recovered: true, promoted: true, attestationWritten: false, verdict: "GO" };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.out.join("\n")).toContain("NEJ attesteringen är skriven");
  });

  it("finishes a rolled-back change as verified but NO-GO", async () => {
    const host = new RosterM5();
    host.receipt = { promoted: false, rolledBack: true, promoteError: "warm-up HTTP 500", verdict: "NO-GO", attestationWritten: false };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("Resultat: NO-GO");
    expect(text).toContain("återställd till förra configen");
  });

  it("refuses to start next to a running canary unit", async () => {
    const host = new RosterM5();
    const orig = host.run.bind(host);
    host.run = async (command, args, options) => {
      if (command === "systemctl" && args[0] === "list-units" && args[1] === "canary-*") {
        return { code: 0, stdout: "canary-20261211t010000z.service loaded active running canary\n", stderr: "" };
      }
      return orig(command, args, options);
    };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("OTHER_CANARY_UNIT");
    expect(host.sudoValidations).toBe(0);
  });

  it("stops at preflight when the spec still has an unresolved placeholder", async () => {
    const host = new RosterM5();
    host.files.set(`${REPO}/deploy/roster/current.json`, { text: CONFIG.replace('    "/operator-resolve/llama-runtime/": "/home/magnus/llama.cpp/"\n', "").replace('/models/",', '/models/"'), mode: 0o644 });
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("CONFIG_INVALID");
    expect(host.sudoValidations).toBe(0);
  });

  it("refuses dry run when requireToolChoiceNoneStrip is set and gateway lacks strip-tools-v1", async () => {
    const gated = JSON.stringify({ ...JSON.parse(CONFIG), requireToolChoiceNoneStrip: true });
    const host = new RosterM5();
    host.files.set(`${REPO}/deploy/roster/current.json`, { text: gated, mode: 0o644 });
    host.dryRun = { gatewayToolChoiceNone: false };
    expect(await act(host, "run")).toBe(1);
    expect(host.out.join("\n")).toContain("strip-tools-v1");
  });

  it("allows dry run when requireToolChoiceNoneStrip is set and gateway advertises strip-tools-v1", async () => {
    const gated = JSON.stringify({ ...JSON.parse(CONFIG), requireToolChoiceNoneStrip: true });
    const host = new RosterM5();
    host.files.set(`${REPO}/deploy/roster/current.json`, { text: gated, mode: 0o644 });
    host.dryRun = { gatewayToolChoiceNone: true, configSha256: createHash("sha256").update(gated).digest("hex") };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    expect(host.out.join("\n")).toContain("Resultat: GO");
  });
});

class RosterRecoverM5 extends FakeM5 {
  dryRun: Record<string, unknown> = {};
  receipt: Record<string, unknown> = {};

  constructor() {
    super();
    this.answer = "recover";
  }

  protected override systemdRun(args: readonly string[]): CommandResult {
    if (!args.includes("--pipe")) return super.systemdRun(args);
    const keyFile = this.keyFileFor(args);
    const secret = keyFile === null ? undefined : this.keyFiles.get(keyFile);
    const key = [...this.keys.values()].find((k) => k.secret === secret);
    const status = key === undefined || key.status !== "active" ? 401 : key.scope === "maintenance" ? 200 : 403;
    const report = {
      dryRun: true,
      mode: "recover",
      backendRequests: 0,
      gatewayRequests: 1,
      pendingRecovery: true,
      backupId: "manual-promotion-backup-20261223T115000Z-abcdef12",
      backupExists: true,
      ready: status === 200 && !this.windowActive,
      problems: status === 200 ? [] : [`the key is not maintenance scope (HTTP ${status})`],
      keyCheck: { httpStatus: status, admin: status === 200, windowActive: status === 200 ? this.windowActive : null, error: null },
      gatewayOrigin: "http://127.0.0.1:8080",
      runnerRelease: SHA,
      protected: ["home-gateway.service", "cloudflared.service", "llama-swap.service"].map((unit) => ({ unit, activeState: "active" })),
      usableGiB: 80.1,
      oomKill: 0,
      uid: args.includes("--uid=root") ? 0 : 1000,
      ...this.dryRun,
    };
    return { code: report.ready ? 0 : 1, stdout: JSON.stringify(report, null, 2), stderr: `debug ${CANARY}\n` };
  }

  protected override outRootOf(unit: FakeUnit): string | null {
    const i = unit.argv.indexOf("--run-id");
    return i < 0 ? null : `${ROSTER_RUNS_ROOT}/${unit.argv[i + 1]!}`;
  }

  override completeRunner(unitName: string, options: { clean?: boolean } = {}): void {
    const unit = this.units.get(unitName)!;
    const clean = options.clean ?? true;
    const outRoot = this.outRootOf(unit)!;
    const alias = (unit.argv.find((a) => a.startsWith("Environment=ROSTER_KEY_ALIAS=")) ?? "").split("=")[2] ?? "";
    if (clean) {
      this.windowActive = false;
      this.running = [{ model: "qwen3-30b-instruct", state: "ready" }];
      if (this.keys.has(alias)) {
        this.keys.get(alias)!.status = "revoked";
        this.revokedBySelf = true;
      }
    }
    const dir = `${outRoot}/2026-12-23T12-00-05-000Z`;
    this.files.set(`${dir}/receipt.json`, {
      text: JSON.stringify({
        mode: "recover",
        verdict: clean ? "GO" : "NO-GO",
        startError: null,
        promoteError: null,
        closeError: clean ? null : "maintenance window retained until server expiry",
        windowOpened: true,
        windowClosed: clean,
        recovered: clean,
        recoveredBackupId: clean ? "manual-promotion-backup-20261223T115000Z-abcdef12" : null,
        recoveryNeeded: !clean,
        mutated: true,
        restoreTarget: "qwen3-30b-instruct",
        residency: [],
        residencyRead: true,
        anomaly: null,
        keySelfRevoked: clean,
        ...this.receipt,
      }),
      mode: 0o600,
    });
    this.files.set(`${dir}/summary.md`, { text: "# Roster recovery (INFER-620)\n\n- Result: **GO**\n", mode: 0o600 });
    unit.activeState = "inactive";
    unit.subState = "dead";
    unit.result = clean ? "success" : "exit-code";
  }
}

describe("op roster remove (INFER-750)", () => {
  const REMOVE = readFileSync(new URL("../deploy/roster/remove.json", import.meta.url), "utf8");
  const REMOVED = "nemotron-3.5-lightning-30b-a3b,ornith-1.5-35b,qwen36-a3b,qwen38-27b,muse-glimmer-30b";
  const REMOVE_SHA256 = createHash("sha256").update(REMOVE).digest("hex");
  const removeEngine = (host: FakeM5, extra: Partial<EngineOptions> = {}) =>
    new Engine(createRosterRemoveProcedure(), { host, repo: REPO, node: NODE, pollMs: 1_000, progressMs: 60_000, ...extra });
  const removeHost = (): RosterM5 => {
    const host = new RosterM5();
    host.answer = "remove";
    host.files.set(`${REPO}/deploy/roster/remove.json`, { text: REMOVE, mode: 0o644 });
    host.dryRun = {
      ticket: "INFER-773", action: "remove", model: REMOVED, mode: "remove", removable: true, gatewayRequests: 1,
      configSha256: REMOVE_SHA256, specSha256: undefined, ggufSha256Ok: undefined, runtimeCommitOk: undefined, grantOnlyLive: undefined,
    };
    host.receipt = { attestationWritten: false, attestationRemoved: true, promoteOk: true };
    return host;
  };

  it("runs the removal as root with its own config, one confirmation and a verified finish", async () => {
    const host = removeHost();
    finishOnWait(host);
    expect(await removeEngine(host).dispatch("run")).toBe(0);
    const [unitName, unit] = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))!;
    expect(unitName).toBe("roster-rm-20261211t020000z.service");
    expect(unit.argv.slice(unit.argv.indexOf("scripts/roster-change.ts"))).toEqual([
      "scripts/roster-change.ts", "--remove", "--config", "deploy/roster/remove.json",
      "--window-end", "2026-12-11T02:30:00Z", "--run-id", "roster-rm-20261211t020000z",
    ]);
    expect(unit.argv).toContain(`Environment=ROSTER_APPROVED_CONFIG_SHA12=${REMOVE_SHA256.slice(0, 12)}`);
    expect(unit.argv.some((a) => a.startsWith("Environment=ROSTER_APPROVED_SPEC_SHA12="))).toBe(false);
    const text = host.out.join("\n");
    expect(text).toContain(`ta bort ${REMOVED.replaceAll(",", ", ")} (INFER-773)`);
    expect(text).toContain("OK  de borttagna modellernas attesteringar är också borta");
    expect(text).toContain("Resultat: GO");
    expect(host.activeKeys()).toEqual([]);
    // `roster` never adopts a `roster-rm` run.
    expect(listRuns(host, "roster-rm")).toHaveLength(1);
    expect(listRuns(host, "roster")).toEqual([]);
  });

  it("takes the list of models as an approval fact on the command line", () => {
    const flags = parseRunFlags(["--approved-by-chat", "cmsg_abc123", "--not-after", "2026-12-20T23:00Z", "--residents", "-", "--expect", "runner=aaaaaaaaaaaa", "--expect", `model=${REMOVED}`]);
    expect(flags?.agentApproval?.expect["model"]).toBe(REMOVED);
  });

  it("starts after a chat approval only when model, action, config and gateway match", async () => {
    const approved = { runner: SHA.slice(0, 12), model: REMOVED, action: "remove", config: REMOVE_SHA256.slice(0, 12), gateway: LIVE.slice(0, 12) };
    const start = async (ref: string, expected: Record<string, string>): Promise<{ code: number; host: RosterM5 }> => {
      const host = removeHost();
      host.answer = null;
      finishOnWait(host);
      const code = await removeEngine(host, { agentApproval: { ref, expect: expected, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run");
      return { code, host };
    };
    expect((await start("cmsg_rm_ok", approved)).code).toBe(0);
    for (const patch of [{ model: "other" }, { action: "replace" }, { config: "0".repeat(12) }, { gateway: "0".repeat(12) }]) {
      const { code, host } = await start("cmsg_rm_bad", { ...approved, ...patch });
      expect(code).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_MISMATCH");
      expect(host.activeUnits()).toEqual([]);
    }
  });

  it("stops before the start when the live config cannot lose the entry, and does not finish with the attestation left", async () => {
    const refused = removeHost();
    refused.dryRun = { ...refused.dryRun, removable: false };
    expect(await removeEngine(refused).dispatch("run")).toBe(1);
    expect(errorCode(refused)).toBe("DRY_RUN_FAILED");
    const left = removeHost();
    left.receipt = { attestationWritten: false, attestationRemoved: false, promoteOk: true };
    finishOnWait(left);
    expect(await removeEngine(left).dispatch("run")).toBe(1);
    expect(errorCode(left)).toBe("FINISH_NOT_VERIFIED");
  });

  it("leaves another procedure's key alone on abort", async () => {
    const host = removeHost();
    host.receipt = { attestationWritten: false, attestationRemoved: false, promoteOk: true };
    finishOnWait(host, { clean: false });
    expect(await removeEngine(host).dispatch("run")).toBe(1);
    expect(host.activeKeys()).toHaveLength(1);
    await act(host, "abort"); // `op roster abort`
    expect(host.activeKeys()).toHaveLength(1);
    expect(await removeEngine(host).dispatch("abort")).toBe(0);
    expect(host.activeKeys()).toEqual([]);
  });

  it("is reached with `op roster remove`, and its plan changes nothing", async () => {
    const host = removeHost();
    expect(await opMain(["roster", "remove", "plan"], host)).toBe(0);
    expect(host.out.join("\n")).toContain("--remove --dry-run --check-key");
    expect(host.units.size).toBe(0);
  });
});

describe("op roster residents (INFER-746)", () => {
  const TEXT = readFileSync(new URL("../deploy/roster/residents.json", import.meta.url), "utf8");
  const SHA256 = createHash("sha256").update(TEXT).digest("hex");
  const residentsHost = (dryRun: Record<string, unknown> = {}, receipt: Record<string, unknown> = {}): RosterM5 => {
    const host = new RosterM5();
    host.answer = "residents";
    host.files.set(`${REPO}/deploy/roster/residents.json`, { text: TEXT, mode: 0o644 });
    host.dryRun = {
      ticket: "INFER-746", action: "residents", model: "qwen4-35b-a3b-loom+bespoke-nimble-9b", mode: "residents", applicable: true, liveSets: "none", gatewayRequests: 1,
      configSha256: SHA256, specSha256: undefined, ggufSha256Ok: undefined, runtimeCommitOk: undefined, grantOnlyLive: undefined, ...dryRun,
    };
    host.receipt = { attestationWritten: false, residentsProven: true, promoteOk: true, ...receipt };
    finishOnWait(host);
    return host;
  };
  const residentsEngine = (host: FakeM5, extra: Partial<EngineOptions> = {}) =>
    new Engine(createRosterResidentsProcedure(), { host, repo: REPO, node: NODE, pollMs: 1_000, progressMs: 60_000, ...extra });

  it("runs as root with its own config, one confirmation and a verified finish", async () => {
    const host = residentsHost();
    expect(await residentsEngine(host).dispatch("run")).toBe(0);
    const unit = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))![1];
    expect(unit.argv.slice(unit.argv.indexOf("scripts/roster-change.ts"))).toEqual([
      "scripts/roster-change.ts", "--residents", "--config", "deploy/roster/residents.json",
      "--window-end", "2026-12-11T02:30:00Z", "--run-id", "roster-res-20261211t020000z",
    ]);
    const text = host.out.join("\n");
    expect(text).toContain("laddade ihop blir qwen4-35b-a3b-loom+bespoke-nimble-9b, nu none");
    expect(text).toContain("Resultat: GO");
    expect(host.activeKeys()).toEqual([]);
    expect(listRuns(host, "roster")).toEqual([]);
  });

  it("does not start when the live config cannot take the change, nor finish without the proof", async () => {
    const refused = residentsHost({ applicable: false });
    expect(await residentsEngine(refused).dispatch("run")).toBe(1);
    expect(errorCode(refused)).toBe("DRY_RUN_FAILED");
    const unproven = residentsHost({}, { residentsProven: false });
    expect(await residentsEngine(unproven).dispatch("run")).toBe(1);
    expect(errorCode(unproven)).toBe("FINISH_NOT_VERIFIED");
  });

  it("starts after a chat approval only when action, config and gateway match", async () => {
    const approved = { runner: SHA.slice(0, 12), action: "residents", config: SHA256.slice(0, 12), gateway: LIVE.slice(0, 12) };
    for (const [patch, code] of [[{}, 0], [{ config: "0".repeat(12) }, 1]] as const) {
      const host = residentsHost();
      host.answer = null;
      const agentApproval = { ref: "cmsg_res", expect: { ...approved, ...patch }, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" };
      expect(await residentsEngine(host, { agentApproval }).dispatch("run")).toBe(code);
    }
  });

  it("is reached with `op roster residents`, and its plan changes nothing", async () => {
    const host = residentsHost();
    expect(await opMain(["roster", "residents", "plan"], host)).toBe(0);
    expect(host.out.join("\n")).toContain("--residents --dry-run --check-key");
    expect(host.units.size).toBe(0);
  });
});

describe("op roster recover (INFER-620)", () => {
  const recoverEngine = (host: FakeM5) =>
    new Engine(createRosterRecoverProcedure(), { host, repo: REPO, node: NODE, pollMs: 1_000, progressMs: 60_000 });

  it("plans and runs fenced recovery via roster-rec as root with recover confirmation", async () => {
    const host = new RosterRecoverM5();
    expect(await recoverEngine(host).dispatch("plan")).toBe(0);
    expect(host.out.join("\n")).toContain("--recover --dry-run --check-key");
    host.out = [];
    host.onSleep = () => {
      for (const [name, unit] of host.units) {
        if (unit.activeState === "active" && !name.endsWith("-dryrun.service")) host.completeRunner(name);
      }
    };
    expect(await recoverEngine(host).dispatch("run")).toBe(0);
    const [unitName, unit] = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))!;
    expect(unitName).toMatch(/^roster-rec-/);
    expect(unit.argv).toContain("--uid=root");
    expect(unit.argv.slice(unit.argv.indexOf("scripts/roster-change.ts"))).toEqual([
      "scripts/roster-change.ts", "--recover",
      "--window-end", expect.stringMatching(/Z$/), "--run-id", expect.stringMatching(/^roster-rec-/),
    ]);
    expect(host.out.join("\n")).toContain("OK  avbruten ändring återställd från säkerhetskopia");
    expect(host.out.join("\n")).toContain("Resultat: GO");
    expect(host.activeKeys()).toEqual([]);
  });

  it("refuses dry run when promote.pending or backup is missing", async () => {
    const host = new RosterRecoverM5();
    host.dryRun = { pendingRecovery: false, backupExists: false, ready: false };
    expect(await recoverEngine(host).dispatch("run")).toBe(1);
    expect(errorCode(host)).toBe("DRY_RUN_FAILED");
    expect(host.out.join("\n")).toContain("promote.pending");
  });

  it("routes `op roster recover` through scripts/op.ts and rejects --approved-by-chat", async () => {
    const host = new RosterRecoverM5();
    expect(await opMain(["roster", "recover", "plan"], host)).toBe(0);
    expect(host.out.join("\n")).toContain("INFER-620");
    host.out = [];
    expect(await opMain([
      "roster", "recover", "--approved-by-chat", "msg-123456", "--not-after", "2026-12-23T18:00:00Z",
      "--residents", "-", "--expect", `runner=${SHA.slice(0, 12)}`,
    ], host)).toBe(1);
    expect(errorCode(host)).toBe("AGENT_START_NOT_ALLOWED");
  });

  it("does not finish when recovery is incomplete and abort cleans up", async () => {
    const host = new RosterRecoverM5();
    host.onSleep = () => {
      for (const [name, unit] of host.units) {
        if (unit.activeState === "active" && !name.endsWith("-dryrun.service")) host.completeRunner(name, { clean: false });
      }
    };
    expect(await recoverEngine(host).dispatch("run")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.activeKeys()).toHaveLength(1);
    expect(await recoverEngine(host).dispatch("abort")).toBe(0);
    expect(host.activeKeys()).toEqual([]);
  });
});
