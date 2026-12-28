import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { main as opMain, parseRunFlags } from "../scripts/op.js";
import { approvalFingerprint, Engine, type Action, type EngineOptions } from "../src/homeserver/op/engine.js";
import { createCanaryProcedure, KEY_TTL_SECONDS, RUNTIME_MAX_SECONDS, STOP_TIMEOUT_SECONDS, unitRuntimeMaxSeconds, WINDOW_SECONDS } from "../src/homeserver/op/procedures/canary.js";
import { dryRunArgv, startArgv } from "../src/homeserver/op/systemd.js";
import { procedures } from "../src/homeserver/op/registry.js";
import { listRuns, saveState } from "../src/homeserver/op/state.js";
import type { CommandResult } from "../src/homeserver/op/host.js";
import { CANARY, CONFIG_SHA, FakeM5, HOME, LIVE, NODE, REPO, SHA } from "./op-fake-host.js";

const NOT_AFTER = "2026-12-11T06:00:00Z";

const CONFIG = readFileSync(new URL("./fixtures/canary-lfm3.json", import.meta.url), "utf8");

/** The fake M5 with the canary runner's dry run and receipt instead of gate B's. */
class CanaryM5 extends FakeM5 {
  dryRun: Record<string, unknown> = {};
  receipt: Record<string, unknown> = {};

  constructor() {
    super();
    this.answer = "canary";
    this.files.set(`${REPO}/deploy/canary/current.json`, { text: CONFIG, mode: 0o644 });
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
      gatewayRequests: 1,
      gatewayToolChoiceNone: true,
      ready: status === 200 && !this.windowActive,
      problems: status === 200 ? [] : [`the key is not maintenance scope (HTTP ${status})`],
      keyCheck: { httpStatus: status, admin: status === 200, windowActive: status === 200 ? this.windowActive : null, error: null },
      ticket: "INFER-583",
      model: "lfm3-1.7b",
      port: 5921,
      ggufSha256Ok: true,
      gatewayOrigin: "http://127.0.0.1:8080",
      runnerRelease: SHA,
      protected: ["home-gateway.service", "llama-swap.service", "cloudflared.service"].map((unit) => ({ unit, activeState: "active" })),
      usableGiB: 57.2,
      oomKill: 0,
      diskFreeGB: 250,
      uid: 1000,
      ...this.dryRun,
    };
    return { code: report.ready ? 0 : 1, stdout: JSON.stringify(report, null, 2), stderr: `debug ${CANARY}\n` };
  }

  override completeRunner(unitName: string, options: { clean?: boolean; selfRevoke?: boolean } = {}): void {
    const unit = this.units.get(unitName)!;
    const clean = options.clean ?? true;
    const outRoot = this.outRootOf(unit)!;
    const alias = (unit.argv.find((a) => a.startsWith("Environment=CANARY_KEY_ALIAS=")) ?? "").split("=")[2] ?? "";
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
        verdict: "GO",
        stopReason: null,
        startError: null,
        closeError: clean ? null : "maintenance window retained until server expiry",
        windowOpened: true,
        windowClosed: clean,
        serversStopped: clean,
        residency: [],
        residencyRead: true,
        anomaly: null,
        keySelfRevoked: clean && options.selfRevoke !== false,
        ...this.receipt,
      }),
      mode: 0o600,
    });
    this.files.set(`${dir}/summary.md`, { text: `## Release canary lfm3-1.7b (INFER-583)\n\nVerdict: **GO**\n${CANARY}\n`, mode: 0o600 });
    unit.activeState = "inactive";
    unit.subState = "dead";
    unit.result = clean ? "success" : "exit-code";
  }
}

function engine(host: FakeM5, extra: Partial<EngineOptions> = {}): Engine {
  return new Engine(createCanaryProcedure(), { host, repo: REPO, node: NODE, pollMs: 1_000, progressMs: 60_000, ...extra });
}

function journalText(host: FakeM5): string {
  return [...host.files.entries()].filter(([p]) => p.endsWith("journal.jsonl")).map(([, f]) => f.text).join("");
}

async function act(host: FakeM5, action: Action): Promise<number> {
  return engine(host).dispatch(action);
}

function errorCode(host: FakeM5): string | null {
  const line = [...host.out].reverse().find((l) => l.startsWith("FEL "));
  return line === undefined ? null : line.slice(4).split(":")[0]!;
}

function expectClean(host: FakeM5): void {
  expect(host.activeKeys()).toEqual([]);
  expect(host.activeUnits()).toEqual([]);
  expect(host.keyFiles.size).toBe(0);
  expect(host.runDirs.size).toBe(0);
  expect(host.windowActive).toBe(false);
}

/** The runner finishes on the engine's first wait. */
function finishOnWait(host: CanaryM5, options: { clean?: boolean; selfRevoke?: boolean } = {}): void {
  host.onSleep = () => {
    for (const [name, unit] of host.units) {
      if (unit.activeState === "active" && !name.endsWith("-dryrun.service")) host.completeRunner(name, options);
    }
  };
}

describe("op canary", () => {
  it("is registered next to gate-b", () => {
    expect(procedures().map((p) => p.name)).toEqual(["gate-b", "canary", "roster", "roster-rec", "roster-rm", "roster-res"]);
  });

  it("runs start to verified finish in one command with one confirmation", async () => {
    const host = new CanaryM5();
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    const [unitName, unit] = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))!;
    expect(unitName).toBe("canary-20261211t020000z.service");
    const argv = unit.argv;
    expect(argv).toContain("LoadCredential=maintenance-key:/run/m5-op/canary-20261211t020000z/maintenance-key");
    expect(argv.join(" ")).not.toMatch(/M5_MAINTENANCE_KEY|hs_owner_/);
    expect(argv).toContain(`Environment=CANARY_GATEWAY_ENV=${HOME}/canary/gateway-inputs.env`);
    expect(argv).toContain("Environment=CANARY_KEY_ALIAS=op-canary-20261211t020000z-k1");
    expect(argv.slice(argv.indexOf("scripts/release-canary.ts"))).toEqual([
      "scripts/release-canary.ts", "--config", "deploy/canary/current.json",
      "--window-end", "2026-12-11T03:30:00Z", "--out-root", `${HOME}/eval-runs/canary/canary-20261211t020000z`,
    ]);
    expect(argv).toContain(`RuntimeMaxSec=${RUNTIME_MAX_SECONDS}`);
    expect(argv).toContain(`TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`);
    // The host guard (INFER-595) took render/video from the owner; the unit grants them itself.
    expect(argv).toContain("SupplementaryGroups=render video");
    // Lifetimes: unit runtime + stop grace end before the gateway fence (window end - 180 s), with
    // the allowed start delay; the key outlives the window.
    expect(RUNTIME_MAX_SECONDS + STOP_TIMEOUT_SECONDS + 60).toBeLessThanOrEqual(WINDOW_SECONDS - 180);
    expect(unitRuntimeMaxSeconds(2400) + STOP_TIMEOUT_SECONDS + 60).toBeLessThanOrEqual(2400 - 180);
    expect(KEY_TTL_SECONDS).toBeGreaterThan(WINDOW_SECONDS + STOP_TIMEOUT_SECONDS);
    const text = host.out.join("\n");
    expect(text).toContain("Resultat: GO");
    expect(text).toContain("OK  fönstret släppt och verifierat stängt av gatewayen");
    expect(text).toContain("Verdict: **GO**");
    expect(text).not.toContain("När den är klar");
    expect(host.sudoValidations).toBe(2);
    expect(host.sudo).toBe(false);
    expectClean(host);
    expect(listRuns(host, "canary")[0]!.phase).toBe("finished");
    expect(host.everythingVisible()).not.toContain("CANARYzzzz");
  });

  it("gives the runner only the listener and GPU address, never secrets or budgets", async () => {
    const host = new CanaryM5();
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    const snapshot = host.readText(`${HOME}/canary/gateway-inputs.env`)!;
    expect(snapshot).toBe("HOMESERVER_HOST=127.0.0.1\nHOMESERVER_PORT=8080\n");
    expect(host.mode(`${HOME}/canary/gateway-inputs.env`)).toBe(0o600);
    expect(host.mode(`${HOME}/canary`)).toBe(0o700);
  });

  it("stops before start when the runner's dry run finds a problem", async () => {
    const host = new CanaryM5();
    host.dryRun = { ggufSha256Ok: false, ready: false, problems: ["the GGUF sha256 does not match the config"] };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("DRY_RUN_FAILED");
    expect(host.activeUnits()).toEqual([]);
    expect(host.windowActive).toBe(false);
    expect(await act(host, "abort")).toBe(0);
    expectClean(host);
  });

  it("refuses a dry run that reports another model or port than the config", async () => {
    const host = new CanaryM5();
    host.dryRun = { port: 5920 };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("DRY_RUN_FAILED");
    expect(host.out.join("\n")).toContain("modell eller port skiljer sig från configen");
  });

  it("refuses a dry run whose pinned draft model hash is not confirmed", async () => {
    const host = new CanaryM5();
    const withDraft = JSON.parse(CONFIG) as Record<string, unknown> & { arms: Array<Record<string, unknown>> };
    withDraft["draftGguf"] = "/home/magnus/models/d.gguf";
    withDraft["draftGgufSha256"] = "a".repeat(64);
    withDraft.arms[0]!["serverArgs"] = ["-c", "8192", "--spec-type", "draft-dflash", "--spec-draft-n-max", "15"];
    host.files.set(`${REPO}/deploy/canary/current.json`, { text: JSON.stringify(withDraft), mode: 0o644 });
    for (const reported of [null, false]) {
      host.dryRun = { draftGgufSha256Ok: reported };
      expect(await act(host, "run")).toBe(1);
      expect(errorCode(host)).toBe("DRY_RUN_FAILED");
      expect(host.out.join("\n")).toContain("draft-GGUF-hashen stämmer inte");
      expect(host.activeUnits()).toEqual([]);
      expect(await act(host, "abort")).toBe(0);
    }
  });

  it("refuses a dry run whose pinned mmproj hash is not confirmed (INFER-647)", async () => {
    const host = new CanaryM5();
    const withMmproj = JSON.parse(CONFIG) as Record<string, unknown>;
    withMmproj["mmproj"] = "/home/magnus/models/mmproj.gguf";
    withMmproj["mmprojSha256"] = "b".repeat(64);
    host.files.set(`${REPO}/deploy/canary/current.json`, { text: JSON.stringify(withMmproj), mode: 0o644 });
    for (const reported of [null, false]) {
      host.dryRun = { mmprojSha256Ok: reported };
      expect(await act(host, "run")).toBe(1);
      expect(errorCode(host)).toBe("DRY_RUN_FAILED");
      expect(host.out.join("\n")).toContain("mmproj-hashen stämmer inte");
      expect(host.activeUnits()).toEqual([]);
      expect(await act(host, "abort")).toBe(0);
    }
  });

  it("shows before confirmation how tool_choice none will be graded (INFER-608)", async () => {
    const on = new CanaryM5();
    finishOnWait(on);
    expect(await act(on, "run")).toBe(0);
    expect(on.out.join("\n")).toContain("som gatewayen skickar det");
    expect([...on.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))![1].argv).toContain("Environment=CANARY_TOOL_CHOICE_NONE=gateway");
    const off = new CanaryM5();
    off.dryRun = { gatewayToolChoiceNone: false };
    finishOnWait(off);
    expect(await act(off, "run")).toBe(0);
    expect(off.out.join("\n")).toContain("rått anrop som blockerar");
    expect([...off.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))![1].argv).toContain("Environment=CANARY_TOOL_CHOICE_NONE=raw");
  });

  describe("agent start after the owner's yes in chat (INFER-655)", () => {
    const approved = { runner: SHA.slice(0, 12), model: "lfm3-1.7b", config: CONFIG_SHA.slice(0, 12), toolChoiceNone: "gateway", gateway: LIVE.slice(0, 12) };

    it("starts without the typed word when every approved fact matches, and journals the approval", async () => {
      const host = new CanaryM5();
      host.answer = null; // no terminal
      host.dryRun = { configSha256: CONFIG_SHA };
      finishOnWait(host);
      expect(await engine(host, { agentApproval: { ref: "cmsg_approval1", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
      expect(host.out.join("\n")).toContain("Start godkänd av ägaren i chatten");
      expect(host.out.join("\n")).toContain("Resultat: GO");
      expect(journalText(host)).toContain(`"approvalRef":"${approvalFingerprint("cmsg_approval1")}"`);
      expect(journalText(host)).not.toContain("cmsg_approval1");
      expectClean(host);
    });

    it("journals a fingerprint of a long realistic message id, never the id or a redaction", async () => {
      const ref = "cmsg_01C5sjKbRgH7dnyFLd3bhbfwC14VBgQ15j5QLK87FkZK6E";
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      finishOnWait(host);
      expect(await engine(host, { agentApproval: { ref, expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
      expect(journalText(host)).toContain(`"approvalRef":"${approvalFingerprint(ref)}"`);
      expect(journalText(host)).not.toContain(ref);
      expect(journalText(host)).not.toContain("[ej visad]");
    });

    it("one yes starts at most one run: the same approval is refused the second time", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      finishOnWait(host);
      expect(await engine(host, { agentApproval: { ref: "cmsg_once", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
      const before = host.sudoValidations;
      expect(await engine(host, { agentApproval: { ref: "cmsg_once", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_USED");
      expect(host.sudoValidations).toBe(before);
      expect(host.activeUnits()).toEqual([]);
      expect(host.activeKeys()).toEqual([]);
    });

    it("a mismatched attempt does not consume the approval", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_retry", expect: { ...approved, model: "other" }, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_MISMATCH");
      expect(await act(host, "abort")).toBe(0);
      finishOnWait(host);
      expect(await engine(host, { agentApproval: { ref: "cmsg_retry", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
    });

    it("refuses to start when the checkout moved after the dry run", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      host.headMovesAfter = 1;
      expect(await engine(host, { agentApproval: { ref: "cmsg_moved", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("CHECKOUT_CHANGED");
      expect(host.activeUnits()).toEqual([]);
      expect(listRuns(host, "canary").every((r) => r.startIntentAt === null && r.data["approvalRefSha256"] === undefined)).toBe(true);
    });

    it("binds the approval with the start intent and journals the unit first", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_bind", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" }, noWait: true }).dispatch("run")).toBe(0);
      const run = listRuns(host, "canary").find((r) => r.startIntentAt !== null)!;
      expect(run.data["approvalRefSha256"]).toBe(approvalFingerprint("cmsg_bind"));
      expect(journalText(host)).toMatch(/"event":"start-intent".*"unit":"[^"]+"/);
    });

    it("refuses an approval whose end time has passed, before sudo or a key", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_old", expect: approved, notAfter: "2026-12-11T01:59:00Z", residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_EXPIRED");
      expect(host.sudoValidations).toBe(0);
      expect(host.keys.size).toBe(0);
    });

    it("refuses when the window would end after the approved end time, and starts nothing", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      // The window is 90 min from 02:00; the yes covers only until 03:00.
      expect(await engine(host, { agentApproval: { ref: "cmsg_short", expect: approved, notAfter: "2026-12-11T03:00:00Z", residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_EXPIRED");
      expect(host.activeUnits()).toEqual([]);
      expect(listRuns(host, "canary").every((r) => r.startIntentAt === null)).toBe(true);
    });

    it("writes the exact launch to the run directory before starting, never the key", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_launch", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" }, noWait: true }).dispatch("run")).toBe(0);
      const launchPath = [...host.files.keys()].find((p) => /\/launch-[0-9a-f]{12}\.json$/.test(p))!;
      const launch = JSON.parse(host.files.get(launchPath)!.text) as { unit: string; argv: string[] };
      expect(launch.argv[0]).toBe("systemd-run");
      expect(launch.argv.join(" ")).toContain("--window-end");
      expect(host.files.get(launchPath)!.text).not.toContain("hs_owner_");
      expect(journalText(host)).toMatch(/"event":"start-intent".*"launcher":"[0-9a-f]{64}"/);
    });

    it("passes the approved resident set to the live unit only", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_res", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct,gpt-oss-120b" }, noWait: true }).dispatch("run")).toBe(0);
      const live = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))![1].argv;
      expect(live).toContain("Environment=CANARY_APPROVED_RESIDENTS=qwen3-30b-instruct,gpt-oss-120b");
      expect(live).toContain(`Environment=CANARY_APPROVED_GATEWAY=${LIVE}`);
    });

    it("refuses before sudo when the window could not end before the approved end time", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_tight", expect: approved, notAfter: "2026-12-11T03:00:00Z", residents: "-" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_EXPIRED");
      expect(host.sudoValidations).toBe(0);
      expect(host.keys.size).toBe(0);
    });

    it("a typed start carries no resident set", async () => {
      const host = new CanaryM5();
      host.answer = "canary";
      finishOnWait(host);
      expect(await act(host, "run")).toBe(0);
      for (const [, unit] of host.units) expect(unit.argv.join(" ")).not.toMatch(/CANARY_APPROVED_(RESIDENTS|GATEWAY)/);
    });

    it("pins the dry run's commit and config into the unit environment", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_pin", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" }, noWait: true }).dispatch("run")).toBe(0);
      const argv = [...host.units.entries()].find(([n]) => !n.endsWith("-dryrun.service"))![1].argv;
      expect(argv).toContain(`Environment=CANARY_APPROVED_RUNNER=${SHA}`);
      expect(argv).toContain(`Environment=CANARY_APPROVED_CONFIG_SHA12=${CONFIG_SHA.slice(0, 12)}`);
    });

    it.each([
      ["another config", { config: "d".repeat(12) }],
      ["another grading mode", { toolChoiceNone: "raw" }],
      ["another runner", { runner: "b".repeat(12) }],
      ["another model", { model: "other" }],
    ])("refuses %s and starts nothing", async (_name, change) => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_approval1", expect: { ...approved, ...change }, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_MISMATCH");
      expect(host.activeUnits()).toEqual([]);
      expect(await act(host, "abort")).toBe(0);
    });

    it("refuses when the gateway was redeployed since the ask, or its commit is unreadable", async () => {
      for (const deployed of ["c".repeat(40), null]) {
        const host = new CanaryM5();
        host.answer = null;
        host.dryRun = { configSha256: CONFIG_SHA };
        if (deployed === null) host.files.delete("/home/magnus/home-server-eval/.deployed-commit");
        else host.files.set("/home/magnus/home-server-eval/.deployed-commit", { text: `${deployed}\n`, mode: 0o644 });
        expect(await engine(host, { agentApproval: { ref: "cmsg_gw", expect: approved, notAfter: NOT_AFTER, residents: "-" } }).dispatch("run")).toBe(1);
        expect(errorCode(host)).toBe("APPROVAL_MISMATCH");
        expect(host.activeUnits()).toEqual([]);
      }
    });

    it("refuses a missing or an extra fact", async () => {
      for (const expectFacts of [{ runner: approved.runner, model: approved.model, config: approved.config }, { ...approved, extra: "x" }]) {
        const host = new CanaryM5();
        host.answer = null;
        host.dryRun = { configSha256: CONFIG_SHA };
        expect(await engine(host, { agentApproval: { ref: "cmsg_approval1", expect: expectFacts, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
        expect(errorCode(host)).toBe("APPROVAL_MISMATCH");
        expect(host.activeUnits()).toEqual([]);
      }
    });

    it("--no-wait returns after a verified start; finish completes later", async () => {
      const host = new CanaryM5();
      host.answer = null;
      host.dryRun = { configSha256: CONFIG_SHA };
      expect(await engine(host, { agentApproval: { ref: "cmsg_approval1", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" }, noWait: true }).dispatch("run")).toBe(0);
      expect(host.out.join("\n")).toContain("Startad utan att vänta");
      expect(host.activeUnits().length).toBe(1);
      finishOnWait(host);
      expect(await act(host, "finish")).toBe(0);
      expectClean(host);
    });

    it("without an approval a non-terminal run still needs the typed word", async () => {
      const host = new CanaryM5();
      host.answer = null;
      expect(await act(host, "run")).toBe(1);
      expect(errorCode(host)).toBe("CONFIRM_REQUIRED");
      expect(host.activeUnits()).toEqual([]);
    });
  });

  it("shows the confirmed draft hash in the dry-run summary", async () => {
    const host = new CanaryM5();
    const withDraft = JSON.parse(CONFIG) as Record<string, unknown> & { arms: Array<Record<string, unknown>> };
    withDraft["draftGguf"] = "/home/magnus/models/d.gguf";
    withDraft["draftGgufSha256"] = "a".repeat(64);
    withDraft.arms[0]!["serverArgs"] = ["-c", "8192", "--spec-type", "draft-dflash", "--spec-draft-n-max", "15"];
    host.files.set(`${REPO}/deploy/canary/current.json`, { text: JSON.stringify(withDraft), mode: 0o644 });
    host.dryRun = { draftGgufSha256Ok: true };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    expect(host.out.join("\n")).toContain("draft-GGUF-hash OK: ja");
  });

  it("keeps the key and reports when the end state is not verified, and abort cleans up", async () => {
    const host = new CanaryM5();
    finishOnWait(host, { clean: false });
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.out.join("\n")).toContain("NEJ den tillfälliga modellservern är stoppad och porten stängd");
    expect(host.activeKeys()).toHaveLength(1);
    expect(await act(host, "abort")).toBe(0);
    expect(host.activeKeys()).toEqual([]);
    expect(host.keyFiles.size).toBe(0);
    expect(host.runDirs.size).toBe(0);
  });

  it("fails a residency change even when the arms passed", async () => {
    const host = new CanaryM5();
    host.receipt = { residency: ["gpt-oss-120b became resident during the window"] };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
  });

  it("stops at preflight with an invalid config and never asks for sudo", async () => {
    const host = new CanaryM5();
    host.files.set(`${REPO}/deploy/canary/current.json`, { text: CONFIG.replace('"--jinja"', '"--host"'), mode: 0o644 });
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("CONFIG_INVALID");
    expect(host.sudoValidations).toBe(0);
  });

  it("refuses to start next to a running gate-b unit", async () => {
    const host = new CanaryM5();
    const orig = host.run.bind(host);
    host.run = async (command, args, options) => {
      if (command === "systemctl" && args[0] === "list-units" && args[1] === "gate-b-*") {
        return { code: 0, stdout: "gate-b-20261211t010000z.service loaded active running gate-b\n", stderr: "" };
      }
      return orig(command, args, options);
    };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("OTHER_CANARY_UNIT");
    expect(host.sudoValidations).toBe(0);
  });

  it("can be finished later when the wait is interrupted", async () => {
    const host = new CanaryM5();
    let waits = 0;
    host.onSleep = () => {
      waits += 1;
      if (waits === 1) throw new Error("terminal closed");
    };
    expect(await act(host, "run")).toBe(1);
    expect(host.activeUnits()).toHaveLength(1);
    finishOnWait(host);
    host.out = [];
    expect(await act(host, "finish")).toBe(0);
    expect(host.out.join("\n")).toContain("Resultat: GO");
    expectClean(host);
  });

  it("does not finish while a host anomaly keeps the window fenced", async () => {
    const host = new CanaryM5();
    host.receipt = { anomaly: "oom_kill rose from 4 to 5", stopReason: "oom_kill rose from 4 to 5", verdict: "NO-GO" };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.out.join("\n")).toContain("NEJ ingen OOM-kill och inga ändrade skyddade tjänster");
  });

  it("does not trust a receipt that says no window opened unless the gateway confirmed none is active", async () => {
    const host = new CanaryM5();
    host.receipt = { windowOpened: false, windowClosed: false, startError: "opening exclusive maintenance window failed: HTTP 504", closeError: "opening exclusive maintenance window failed: HTTP 504" };
    finishOnWait(host, { selfRevoke: false });
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.activeKeys()).toHaveLength(1);
  });

  it("accepts a run that never opened a window when the gateway confirms none is active", async () => {
    const host = new CanaryM5();
    host.receipt = { windowOpened: false, windowClosed: true, startError: "preflight failed: port 5921 is already in use", residencyRead: false, verdict: "NO-GO" };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    expect(host.out.join("\n")).toContain("Resultat: NO-GO");
  });

  it("does not hold the lock while it waits, so stop and abort stay available", async () => {
    const host = new CanaryM5();
    let lockedDuringWait: boolean | null = null;
    host.onSleep = () => {
      lockedDuringWait ??= host.locks.size > 0;
      for (const [name, unit] of host.units) {
        if (unit.activeState === "active" && !name.endsWith("-dryrun.service")) host.completeRunner(name);
      }
    };
    expect(await act(host, "run")).toBe(0);
    expect(lockedDuringWait).toBe(false);
    expect(host.locks.size).toBe(0);
  });

  it("refuses to finish a run that was aborted while it waited", async () => {
    const host = new CanaryM5();
    let aborted = false;
    host.onSleep = () => {
      if (aborted) return;
      aborted = true;
      // Another terminal aborts: the unit stops and the run is marked aborted.
      for (const [name, unit] of host.units) if (unit.activeState === "active" && !name.endsWith("-dryrun.service")) host.completeRunner(name);
      const state = listRuns(host, "canary")[0]!;
      host.files.set(`${HOME}/m5-op/runs/${state.runId}/state.json`, { text: JSON.stringify({ ...state, phase: "aborted" }), mode: 0o600 });
    };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("NO_RUN");
  });

  it("abort reports the window as released only on the gateway's own answer", async () => {
    const host = new CanaryM5();
    host.receipt = { windowOpened: false, windowClosed: false, startError: "opening exclusive maintenance window failed: HTTP 504" };
    finishOnWait(host, { selfRevoke: false });
    expect(await act(host, "run")).toBe(1);
    host.out = [];
    expect(await act(host, "abort")).toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("Fönstret är inte bevisat släppt");
    expect(text).not.toContain("Gatewayen bekräftade");
  });

  it("plan shows the config's own window", async () => {
    const host = new CanaryM5();
    host.files.set(`${REPO}/deploy/canary/current.json`, { text: CONFIG.replace('"windowSeconds": 5400', '"windowSeconds": 3600'), mode: 0o644 });
    expect(await act(host, "plan")).toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("RuntimeMaxSec=2990s");
    expect(text).toContain("senast 60 min efter start");
  });

  it("refuses a run below the config's start floor before sudo or a key", async () => {
    const host = new CanaryM5();
    host.files.set(`${REPO}/deploy/canary/current.json`, { text: CONFIG.replace('"windowSeconds": 5400,', '"windowSeconds": 5400,\n  "minStartUsableGiB": 120,'), mode: 0o644 });
    expect(await act(host, "run")).not.toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("startgolv 120 GiB");
    expect(host.sudoValidations).toBe(0);
    expect([...host.units.keys()]).toEqual([]);
  });

  it("never gives the dry-run unit the GPU groups", () => {
    const spec = { name: "canary-x", uid: "magnus", workingDirectory: "/r", environment: {}, properties: ["SupplementaryGroups=render video"], credentials: [], command: ["node"] };
    expect(dryRunArgv(spec)).not.toContain("SupplementaryGroups=render video");
    expect(startArgv(spec)).toContain("SupplementaryGroups=render video");
  });

  it("plan discloses the GPU group grant of the start step (ADR-011 plan contract)", async () => {
    const host = new CanaryM5();
    expect(await act(host, "plan")).toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("SupplementaryGroups=render video (GPU-åtkomst)");
    expect(text).toContain("systemd-run --unit=<körning> -p 'SupplementaryGroups=render video'");
  });
});

describe("op CLI run flags (INFER-655)", () => {
  it("parses an approval with facts and --no-wait, and refuses anything loose", async () => {
    const { parseRunFlags } = await import("../scripts/op.js");
    expect(parseRunFlags([])).toEqual({});
    expect(parseRunFlags(["--approved-by-chat", "cmsg_abc123", "--not-after", "2026-12-20T23:00Z", "--residents", "qwen4-35b-a3b,muse-glimmer", "--expect", "runner=aaaaaaaaaaaa", "--expect", "toolChoiceNone=gateway", "--no-wait"]))
      .toEqual({ agentApproval: { ref: "cmsg_abc123", expect: { runner: "aaaaaaaaaaaa", toolChoiceNone: "gateway" }, notAfter: "2026-12-20T23:00Z", residents: "qwen4-35b-a3b,muse-glimmer" }, noWait: true });
    expect(parseRunFlags(["--approved-by-chat", "cmsg_abc123", "--not-after", "2026-12-20T23:00Z", "--residents", "-", "--expect", "runner=aaaaaaaaaaaa"])?.agentApproval?.residents).toBe("-");
    for (const bad of [
      ["--approved-by-chat", "cmsg_abc123", "--not-after", "2026-12-20T23:00Z", "--residents", "-"], // no runner
      ["--approved-by-chat", "cmsg_abc123", "--residents", "-", "--expect", "runner=aaaaaaaaaaaa"], // no end time
      ["--approved-by-chat", "cmsg_abc123", "--not-after", "2026-12-20T23:00Z", "--expect", "runner=aaaaaaaaaaaa"], // no resident set
      ["--approved-by-chat", "cmsg_abc123", "--not-after", "2026-12-20T23:00Z", "--residents", "a b", "--expect", "runner=aaaaaaaaaaaa"],
      ["--approved-by-chat", "cmsg_abc123", "--not-after", "2026-12-20 23:00", "--residents", "-", "--expect", "runner=aaaaaaaaaaaa"], // not UTC Z
      ["--not-after", "2026-12-20T23:00Z"], // end time without an approval
      ["--residents", "-"], // resident set without an approval
      ["--approved-by-chat", "--no-wait", "--not-after", "2026-12-20T23:00Z", "--residents", "-", "--expect", "runner=aaaaaaaaaaaa"], // unset id
      ["--approved-by-chat", "-cmsg_abc", "--not-after", "2026-12-20T23:00Z", "--residents", "-", "--expect", "runner=aaaaaaaaaaaa"],
      ["--expect", "runner=aaaaaaaaaaaa"], // facts without an approval
      ["--approved-by-chat", "x y", "--expect", "runner=a"],
      ["--approved-by-chat", "cmsg_abc123", "--expect", "runner=a", "--expect", "runner=b"],
      ["--approved-by-chat", "cmsg_abc123", "--expect", "runner"],
      ["--approved-by-chat", "cmsg_abc123", "--expect", "runner=a;rm"],
      ["--approved-by-chat"],
      ["--yes"],
      ["--no-wait", "--no-wait"],
    ]) expect(parseRunFlags(bad)).toBeNull();
  });
});

describe("op canary runs from a read-only copy of the verified commit (INFER-656)", () => {
  it("stages git archive + node_modules, runs dry run and unit from it, and removes it at finish", async () => {
    const host = new CanaryM5();
    finishOnWait(host);
    let stagedSeen = false;
    const origRun = host.run.bind(host);
    host.run = async (command, args, options) => {
      if (command === "systemd-run" && !stagedSeen) {
        const stage = `${HOME}/m5-op/stage/canary-20261211t020000z`;
        stagedSeen = host.readText(`${stage}/.op-release`) === `${SHA}\n` && host.readText(`${stage}/deploy/canary/current.json`) !== null
          && host.readText(`${stage}/node_modules/tsx/package.json`) !== null;
      }
      return origRun(command, args, options);
    };
    expect(await act(host, "run")).toBe(0);
    expect(stagedSeen).toBe(true);
    for (const [, unit] of host.units) expect(unit.argv).toContain(`WorkingDirectory=${HOME}/m5-op/stage/canary-20261211t020000z`);
    expect(host.chmods).toContain(`-R a-w ${HOME}/m5-op/stage/canary-20261211t020000z`);
    expect(host.list(`${HOME}/m5-op/stage`)).toEqual([]);
  });

  it("stops before the key when the copy cannot be made", async () => {
    const host = new CanaryM5();
    host.stageFails = "tar";
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("STAGE_FAILED");
    expect(host.activeUnits()).toEqual([]);
    expect(host.activeKeys()).toEqual([]);
  });

  it("abort removes the copy", async () => {
    const host = new CanaryM5();
    host.answer = null;
    host.dryRun = { configSha256: CONFIG_SHA };
    expect(await engine(host, { agentApproval: { ref: "cmsg_abort", expect: { runner: SHA.slice(0, 12), model: "lfm3-1.7b", config: CONFIG_SHA.slice(0, 12), toolChoiceNone: "gateway", gateway: LIVE.slice(0, 12) }, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" }, noWait: true }).dispatch("run")).toBe(0);
    expect(host.list(`${HOME}/m5-op/stage`).length).toBe(1);
    expect(await act(host, "abort")).toBe(0);
    expect(host.list(`${HOME}/m5-op/stage`)).toEqual([]);
  });

  it("a stage that cannot be removed does not block key revocation on abort", async () => {
    const host = new CanaryM5();
    host.answer = null;
    host.dryRun = { configSha256: CONFIG_SHA };
    expect(await engine(host, { agentApproval: { ref: "cmsg_stuck", expect: { runner: SHA.slice(0, 12), model: "lfm3-1.7b", config: CONFIG_SHA.slice(0, 12), toolChoiceNone: "gateway", gateway: LIVE.slice(0, 12) }, notAfter: NOT_AFTER, residents: "-" }, noWait: true }).dispatch("run")).toBe(0);
    const remove = host.remove.bind(host);
    host.remove = (path: string) => {
      if (path.includes("/m5-op/stage/")) throw new Error("EACCES");
      remove(path);
    };
    expect(await act(host, "abort")).toBe(0);
    expect(host.activeKeys()).toEqual([]);
    expect(host.out.join("\n")).toContain("kunde inte tas bort");
  });

  it("removes a leftover staging tarball", async () => {
    const host = new CanaryM5();
    host.stageFails = "tar";
    expect(await act(host, "run")).toBe(1);
    expect(await act(host, "abort")).toBe(0);
    expect([...host.files.keys()].some((p) => p.endsWith(".tar"))).toBe(false);
  });

  it("the next run removes a copy left by a closed run", async () => {
    const host = new CanaryM5();
    const leftover = `${HOME}/m5-op/stage/canary-20261210t010000z`;
    const unknown = `${HOME}/m5-op/stage/canary-20261209t010000z`;
    saveState(host, { version: 1, procedure: "canary", runId: "canary-20261210t010000z", createdAt: "2026-12-10T01:00:00.000Z", sha: SHA, phase: "finished",
      keyGeneration: 1, keyAlias: null, keyExpiresAt: null, startIntentAt: "2026-12-10T01:01:00.000Z", startedAt: "2026-12-10T01:01:01.000Z", data: {}, intents: [] });
    host.files.set(unknown, { text: "", mode: 0o500 }); // no readable run state: left alone
    host.files.set(leftover, { text: "", mode: 0o500 });
    host.files.set(`${leftover}/package.json`, { text: "{}", mode: 0o444 });
    host.files.set(`${leftover}.tar`, { text: "tar", mode: 0o600 });
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    expect([...host.files.keys()].some((p) => p.startsWith(leftover))).toBe(false);
    expect(host.files.has(unknown)).toBe(true);
  });

  it("records the dry-run launch before starting it", async () => {
    const host = new CanaryM5();
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    const path = [...host.files.keys()].find((p) => /\/launch-dryrun-[0-9a-f]{12}\.json$/.test(p))!;
    const rec = JSON.parse(host.files.get(path)!.text) as { unit: string; release: string; argv: string[] };
    expect(rec.unit).toBe("canary-20261211t020000z-dryrun");
    expect(rec.release).toBe(SHA);
    expect(rec.argv.join(" ")).toContain("--dry-run");
    expect(host.files.get(path)!.text).not.toContain("hs_owner_");
    expect(journalText(host)).toMatch(/"event":"dry-run-intent"/);
  });

  it("supports --config <name> strictly for canary plan|run (INFER-645)", async () => {
    expect(parseRunFlags(["--config", "infer-645-qwen4-parallel"])).toEqual({ configName: "infer-645-qwen4-parallel" });
    expect(parseRunFlags(["--models", "qwen4-35b-a3b-loom,qwen4-35b-a3b"])).toEqual({ models: "qwen4-35b-a3b-loom,qwen4-35b-a3b" });
    for (const bad of ["", "--no-wait", "a,,b", "a,", "a b", "a;b"]) expect(parseRunFlags(["--models", bad])).toBeNull();
    expect(parseRunFlags(["--models", "a", "--models", "b"])).toBeNull();
    expect(parseRunFlags(["--config", "../secret"])).toBeNull();
    expect(parseRunFlags(["--config", "current.json"])).toBeNull();
    expect(parseRunFlags(["--config", "a/b"])).toBeNull();
    expect(parseRunFlags(["--config", "foo", "--config", "bar"])).toBeNull();

    const host = new CanaryM5();
    expect(await opMain(["canary", "plan", "--config", "infer-645-qwen4-parallel"], host)).toBe(0);
    expect(host.out.join("\n")).toContain("deploy/canary/infer-645-qwen4-parallel.json");
    expect(host.out.join("\n")).toContain("Nästa steg: npm run op -- canary run --config infer-645-qwen4-parallel");

    const badProc = new CanaryM5();
    expect(await opMain(["gate-b", "plan", "--config", "infer-645-qwen4-parallel"], badProc)).toBe(2);

    const badAction = new CanaryM5();
    expect(await opMain(["canary", "status", "--config", "infer-645-qwen4-parallel"], badAction)).toBe(2);
  });

  it("pins runtimeBinarySha256 from dry run into the live unit env (INFER-645)", async () => {
    const host = new CanaryM5();
    const binSha = "c".repeat(64);
    host.dryRun = { runtimeBinarySha256: binSha };
    finishOnWait(host);
    expect(await act(host, "run")).toBe(0);
    const liveUnit = [...host.units.entries()].find(([name]) => !name.endsWith("-dryrun.service"))![1];
    expect(liveUnit.argv).toContain(`Environment=CANARY_APPROVED_RUNTIME_SHA256=${binSha}`);
  });

  it("binds chat approval to runtime digest for benchmark configs (INFER-645)", async () => {
    const spikeObj = JSON.parse(readFileSync(new URL("../deploy/canary/infer-645-qwen4-parallel.json", import.meta.url), "utf8")) as Record<string, unknown>;
    spikeObj["minStartUsableGiB"] = 40;
    const spikeConfig = JSON.stringify(spikeObj);
    const binSha = "d".repeat(64);
    const spikeSha = "e".repeat(64);
    const host = new CanaryM5();
    host.files.set(`${REPO}/deploy/canary/current.json`, { text: spikeConfig, mode: 0o644 });
    host.answer = null;
    host.dryRun = { model: "qwen4-35b-a3b", port: 5920, configSha256: spikeSha, runtimeBinarySha256: binSha };
    const mismatch = await engine(host, {
      agentApproval: {
        ref: "cmsg_bad_rt",
        expect: { runner: SHA.slice(0, 12), model: "qwen4-35b-a3b", config: spikeSha.slice(0, 12), toolChoiceNone: "gateway", gateway: LIVE.slice(0, 12), runtime: "0".repeat(12) },
        notAfter: NOT_AFTER,
        residents: "-",
      },
      noWait: true,
    }).dispatch("run");
    expect(mismatch).toBe(1);
    expect(errorCode(host)).toBe("APPROVAL_MISMATCH");

    const host2 = new CanaryM5();
    host2.files.set(`${REPO}/deploy/canary/current.json`, { text: spikeConfig, mode: 0o644 });
    host2.answer = null;
    host2.dryRun = { model: "qwen4-35b-a3b", port: 5920, configSha256: spikeSha, runtimeBinarySha256: binSha };
    const ok = await engine(host2, {
      agentApproval: {
        ref: "cmsg_ok_rt",
        expect: { runner: SHA.slice(0, 12), model: "qwen4-35b-a3b", config: spikeSha.slice(0, 12), toolChoiceNone: "gateway", gateway: LIVE.slice(0, 12), runtime: binSha.slice(0, 12) },
        notAfter: NOT_AFTER,
        residents: "-",
      },
      noWait: true,
    }).dispatch("run");
    expect(ok).toBe(0);
    expect(host2.out.join("\n")).toContain(`Runtime-bunt SHA-256: ${binSha.slice(0, 12)}`);
  });

  it("preserves the selected --config on bare resume and rejects conflicting explicit --config (INFER-645)", async () => {
    const spikeObj = JSON.parse(readFileSync(new URL("../deploy/canary/infer-645-qwen4-parallel.json", import.meta.url), "utf8")) as Record<string, unknown>;
    spikeObj["minStartUsableGiB"] = 40;
    const spikeConfig = JSON.stringify(spikeObj);
    const namedPath = `${REPO}/deploy/canary/infer-645-qwen4-parallel.json`;
    // Test with registry directly so explicitConfig=true is set as op.ts does.
    const hostNamed = new CanaryM5();
    hostNamed.files.set(namedPath, { text: spikeConfig, mode: 0o644 });
    hostNamed.stageFails = "tar";
    const namedProc = procedures({ canaryConfigPath: "deploy/canary/infer-645-qwen4-parallel.json" }).find((p) => p.name === "canary")!;
    expect(await new Engine(namedProc, { host: hostNamed, repo: REPO, node: NODE }).dispatch("run")).toBe(1);
    const saved = listRuns(hostNamed, "canary")[0]!;
    expect(saved.data["configPath"]).toBe("deploy/canary/infer-645-qwen4-parallel.json");

    // Bare canary plan also previews the saved named configuration (and explicit conflict fails with CONFIG_MISMATCH).
    hostNamed.out = [];
    const barePlanProc = procedures().find((p) => p.name === "canary")!;
    expect(await new Engine(barePlanProc, { host: hostNamed, repo: REPO, node: NODE }).dispatch("plan")).toBe(0);
    expect(hostNamed.out.join("\n")).toContain("qwen4-35b-a3b (INFER-645)");
    hostNamed.out = [];
    const conflictPlanProc = procedures({ canaryConfigPath: "deploy/canary/current.json" }).find((p) => p.name === "canary")!;
    expect(await new Engine(conflictPlanProc, { host: hostNamed, repo: REPO, node: NODE }).dispatch("plan")).toBe(1);
    expect(errorCode(hostNamed)).toBe("CONFIG_MISMATCH");

    // Resume with bare op canary run (no --config) MUST keep the named config, not fall back to current.json.
    hostNamed.stageFails = null;
    hostNamed.out = [];
    const defaultProc = procedures().find((p) => p.name === "canary")!;
    expect(await new Engine(defaultProc, { host: hostNamed, repo: REPO, node: NODE }).dispatch("run")).toBe(1);
    expect(hostNamed.out.join("\n")).toContain("Config: qwen4-35b-a3b (INFER-645)");
    expect(hostNamed.out.join("\n")).toContain("modell eller port skiljer sig från configen");
    const dryRunPath = [...hostNamed.files.keys()].find((p) => /\/launch-dryrun-[0-9a-f]{12}\.json$/.test(p))!;
    expect(hostNamed.files.get(dryRunPath)!.text).toContain("deploy/canary/infer-645-qwen4-parallel.json");

    // Resume with a different explicit --config MUST fail with CONFIG_MISMATCH before sudo/start.
    hostNamed.out = [];
    const beforeSudo = hostNamed.sudoValidations;
    const otherProc = procedures({ canaryConfigPath: "deploy/canary/current.json" }).find((p) => p.name === "canary")!;
    expect(await new Engine(otherProc, { host: hostNamed, repo: REPO, node: NODE }).dispatch("run")).toBe(1);
    expect(errorCode(hostNamed)).toBe("CONFIG_MISMATCH");
    expect(hostNamed.sudoValidations).toBe(beforeSudo);

    // Default run (current.json) also rejects resuming with a different explicit --config.
    const hostDefault = new CanaryM5();
    hostDefault.files.set(namedPath, { text: spikeConfig, mode: 0o644 });
    hostDefault.stageFails = "tar";
    expect(await engine(hostDefault).dispatch("run")).toBe(1);
    expect(listRuns(hostDefault, "canary")[0]!.data["configPath"]).toBe("deploy/canary/current.json");
    hostDefault.out = [];
    const beforeDefaultSudo = hostDefault.sudoValidations;
    const conflictProc = procedures({ canaryConfigPath: "deploy/canary/infer-645-qwen4-parallel.json" }).find((p) => p.name === "canary")!;
    expect(await new Engine(conflictProc, { host: hostDefault, repo: REPO, node: NODE }).dispatch("run")).toBe(1);
    expect(errorCode(hostDefault)).toBe("CONFIG_MISMATCH");
    expect(hostDefault.sudoValidations).toBe(beforeDefaultSudo);

    // Legacy open run saved without configPath is implicitly bound to deploy/canary/current.json.
    const hostLegacy = new CanaryM5();
    hostLegacy.files.set(namedPath, { text: spikeConfig, mode: 0o644 });
    saveState(hostLegacy, {
      version: 1, procedure: "canary", runId: "canary-20261211t010000z", createdAt: "2026-12-11T01:00:00.000Z", sha: SHA,
      phase: "created", keyGeneration: 1, keyAlias: null, keyExpiresAt: null, startIntentAt: null, startedAt: null,
      data: { configSha12: CONFIG_SHA.slice(0, 12) }, intents: [{ at: "2026-12-11T01:00:01.000Z", action: "prepare" }],
    });
    hostLegacy.out = [];
    const legacyConflict = procedures({ canaryConfigPath: "deploy/canary/infer-645-qwen4-parallel.json" }).find((p) => p.name === "canary")!;
    expect(await new Engine(legacyConflict, { host: hostLegacy, repo: REPO, node: NODE }).dispatch("run")).toBe(1);
    expect(errorCode(hostLegacy)).toBe("CONFIG_MISMATCH");
  });
});
