import { existingKeys } from "../src/homeserver/manual-promotion.js";
import { describe, expect, it } from "vitest";

import { approvalFingerprint, Engine, type Action, type EngineOptions } from "../src/homeserver/op/engine.js";
import { childEnvironment } from "../src/homeserver/op/host.js";
import { safeValue } from "../src/homeserver/op/journal.js";
import { keysCommand } from "../src/homeserver/op/keys-command.js";
import { createGateBProcedure, KEY_TTL_SECONDS, listenerPids, RUNTIME_MAX_SECONDS, WINDOW_SECONDS } from "../src/homeserver/op/procedures/gate-b.js";
import { listRuns } from "../src/homeserver/op/state.js";
import { resetFailedUnit, startArgv } from "../src/homeserver/op/systemd.js";
import { CANARY, CONFIG_SHA, FakeM5, InjectedCrash, LIVE, NODE, REPO, SHA } from "./op-fake-host.js";

const NOT_AFTER = "2026-12-11T06:00:00Z";

function engine(host: FakeM5, extra: Partial<EngineOptions> = {}): Engine {
  return new Engine(createGateBProcedure(), { host, repo: REPO, node: NODE, pollMs: 1_000, progressMs: 60_000, ...extra });
}

async function act(host: FakeM5, action: Action): Promise<number> {
  return engine(host).dispatch(action);
}

function errorCode(host: FakeM5): string | null {
  const line = [...host.out].reverse().find((l) => l.startsWith("FEL "));
  return line === undefined ? null : line.slice(4).split(":")[0]!;
}

function startedUnit(host: FakeM5): string {
  return [...host.units.keys()][0]!;
}

function expectClean(host: FakeM5): void {
  expect(host.activeKeys()).toEqual([]);
  expect(host.activeUnits()).toEqual([]);
  expect(host.keyFiles.size).toBe(0);
  expect(host.runDirs.size).toBe(0);
  expect(host.windowActive).toBe(false);
}

function expectNoCanary(host: FakeM5): void {
  expect(host.everythingVisible()).not.toContain("CANARY");
}

describe("op gate-b happy path", () => {
  it("goes from clean checkout to a started unit with one confirmation, then finishes and revokes", async () => {
    const host = new FakeM5();
    expect(await act(host, "run")).toBe(0);
    const unit = startedUnit(host);
    expect(unit).toMatch(/^gate-b-20261211t020000z\.service$/);
    // The key reached the unit only through LoadCredential, and the source file is gone.
    const argv = host.units.get(unit)!.argv;
    expect(argv).toContain(`LoadCredential=maintenance-key:/run/m5-op/gate-b-20261211t020000z/maintenance-key`);
    expect(argv.join(" ")).not.toMatch(/M5_MAINTENANCE_KEY|hs_owner_/);
    expect(host.keyFiles.size).toBe(0);
    expect(host.activeKeys()).toHaveLength(1);
    const key = host.keys.get(host.activeKeys()[0]!)!;
    expect(key.scope).toBe("maintenance");
    expect(host.out.join("\n")).not.toMatch(/\badmin\b(?!\/)/);
    // Lifetimes: runtime < window end < key expiry with margin.
    const windowEnd = Date.parse(argv[argv.indexOf("--window-end") + 1]!);
    expect(windowEnd - host.t).toBe(WINDOW_SECONDS * 1000);
    expect(argv).toContain(`RuntimeMaxSec=${RUNTIME_MAX_SECONDS}`);
    expect(RUNTIME_MAX_SECONDS * 1000).toBeLessThan(windowEnd - host.t);
    expect(Date.parse(key.expiresAt)).toBeGreaterThan(windowEnd + 16 * 60_000);
    expect(host.sudo).toBe(false); // sudo -k at the end
    expect(host.sudoValidations).toBe(1);
    expect(host.out.join("\n")).toContain("npm run op -- gate-b finish");

    expect(await act(host, "status")).toBe(0);
    expect(host.out.join("\n")).toContain("step 1/30");

    host.onSleep = () => { if (host.units.get(unit)!.activeState === "active") host.completeRunner(unit, { selfRevoke: false }); };
    host.out = [];
    expect(await act(host, "finish")).toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("| gpt-oss-120b | 5 |");
    expect(text).toContain("OK  llama-swap kör nu qwen3-30b-instruct");
    expectClean(host);
    expect(listRuns(host, "gate-b")[0]!.phase).toBe("finished");
    expectNoCanary(host);
  });

  it("plan changes nothing and lists every root command", async () => {
    const host = new FakeM5();
    expect(await act(host, "plan")).toBe(0);
    expect(host.rootCommands).toEqual([]);
    expect(host.sudoValidations).toBe(0);
    const text = host.out.join("\n");
    for (const cmd of ["grep -E", "sha256sum", "ss -ltnpH", "mint", "systemd-run --unit=<körning>-dryrun", "remove-key", "revoke"]) expect(text).toContain(cmd);
    expect(listRuns(host, "gate-b")).toEqual([]);
  });

  it("finish accepts a run whose key already revoked itself", async () => {
    const host = new FakeM5();
    await act(host, "run");
    host.completeRunner(startedUnit(host));
    expect(host.revokedBySelf).toBe(true);
    expect(await act(host, "finish")).toBe(0);
    expect(host.out.join("\n")).toContain("enheten återkallade sin egen");
    expectClean(host);
  });
});

describe("op gate-b named failures from 2026-12-10", () => {
  it("an agent-scope key is KEY_AGENT_SCOPE and starts nothing", async () => {
    const host = new FakeM5();
    host.mintMode = "agent-scope";
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("KEY_AGENT_SCOPE");
    expect(host.units.size).toBe(0);
    expect(await act(host, "abort")).toBe(0);
    expectClean(host);
  });

  it("MainPID=0 is GATEWAY_NO_PID before sudo", async () => {
    const host = new FakeM5();
    host.gatewayPid = 0;
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("GATEWAY_NO_PID");
    expect(host.sudoValidations).toBe(0);
  });

  it("a CHDIR mint failure is KEY_MINT_CHDIR and leaves no key", async () => {
    const host = new FakeM5();
    host.mintMode = "chdir";
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("KEY_MINT_CHDIR");
    expect(host.activeKeys()).toEqual([]);
  });

  it("an empty or ambiguous mint output is KEY_OUTPUT_INVALID and the alias is revoked", async () => {
    const host = new FakeM5();
    host.mintMode = "invalid";
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("KEY_OUTPUT_INVALID");
    expect(host.activeKeys()).toEqual([]);
  });

  it("children never get a pager or a TERM without terminfo", () => {
    const env = childEnvironment({ TERM: "xterm-ghostty", PATH: "/usr/bin", SECRET: "x" }, () => false);
    expect(env["TERM"]).toBe("xterm-256color");
    expect(env["SYSTEMD_PAGER"]).toBe("cat");
    expect(env["PAGER"]).toBe("cat");
    expect(env["SECRET"]).toBeUndefined();
    expect(childEnvironment({ TERM: "xterm-256color" }, () => true)["TERM"]).toBe("xterm-256color");
  });

  it("no confirmation in a terminal starts nothing", async () => {
    const host = new FakeM5();
    host.answer = null;
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("CONFIRM_REQUIRED");
    host.answer = "ja";
    host.out = [];
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("NOT_CONFIRMED");
    expect(host.units.size).toBe(0);
    // The second attempt reused the first key instead of minting another.
    expect(host.keys.size).toBe(1);
  });

  it("refuses a different checkout sha on resume", async () => {
    const host = new FakeM5();
    host.answer = "nej";
    await act(host, "run");
    const state = listRuns(host, "gate-b")[0]!;
    state.sha = "d".repeat(40);
    host.writePrivate(`/home/magnus/m5-op/runs/${state.runId}/state.json`, JSON.stringify(state));
    host.answer = "gate-b";
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("SHA_CHANGED");
  });

  it("never starts a unit twice", async () => {
    const host = new FakeM5();
    await act(host, "run");
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("UNIT_EXISTS");
    expect(host.units.size).toBe(1);
  });

  it("re-mints after a reboot cleared /run and revokes the old alias", async () => {
    const host = new FakeM5();
    host.answer = "nej";
    await act(host, "run");
    const first = host.activeKeys()[0]!;
    host.reboot();
    host.answer = "gate-b";
    expect(await act(host, "run")).toBe(0);
    expect(host.keys.get(first)!.status).toBe("revoked");
    expect(host.activeKeys()).toHaveLength(1);
    expect(host.activeKeys()[0]).toMatch(/-k2$/);
  });

  it("re-mints when the key would expire before the unit could finish", async () => {
    const host = new FakeM5();
    host.answer = "nej";
    await act(host, "run");
    host.t += (KEY_TTL_SECONDS - 3 * 3600) * 1000; // less than runtime + stop + margin left
    host.answer = "gate-b";
    expect(await act(host, "run")).toBe(0);
    expect(host.activeKeys()[0]).toMatch(/-k2$/);
  });

  it("finish trusts the runner's proof when traffic swapped models after the window (INFER-558)", async () => {
    const host = new FakeM5();
    await act(host, "run");
    host.completeRunner(startedUnit(host), { selfRevoke: false });
    host.running = [{ model: "gemma4", state: "ready" }];
    host.out = [];
    expect(await act(host, "finish")).toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("INFO llama-swap kör inte längre bara qwen3-30b-instruct");
    expect(text).toContain("| gpt-oss-120b | 5 |");
    expectClean(host);
  });

  it("finish says the live state is unknown when /running cannot be read after a proven run", async () => {
    const host = new FakeM5();
    await act(host, "run");
    host.completeRunner(startedUnit(host), { selfRevoke: false });
    host.getJson = async () => { throw new Error("connection refused"); };
    host.out = [];
    expect(await act(host, "finish")).toBe(0);
    const text = host.out.join("\n");
    expect(text).toContain("kunde inte läsas; det aktuella läget är okänt");
    expect(text).not.toContain("kör inte längre");
    expectClean(host);
  });

  it("a held window is reported and finish keeps the key for abort", async () => {
    const host = new FakeM5();
    await act(host, "run");
    host.completeRunner(startedUnit(host), { clean: false });
    host.windowActive = true;
    expect(await act(host, "finish")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.activeKeys()).toHaveLength(1);
    host.out = [];
    expect(await act(host, "abort")).toBe(0);
    expect(host.out.join("\n")).toContain("Servern släpper det själv vid sin TTL");
    expect(host.activeKeys()).toEqual([]);
  });

  it("abort stops a dry-run unit left running by an interrupted run despite its short stop timeout", async () => {
    const host = new FakeM5();
    host.answer = "nej";
    await act(host, "run");
    const runId = listRuns(host, "gate-b")[0]!.runId;
    host.units.set(`${runId}-dryrun.service`, { activeState: "active", subState: "running", result: "success", timeoutStop: "1min 30s", argv: [] });
    expect(await act(host, "abort")).toBe(0);
    expect(host.activeUnits()).toEqual([]);
    expectClean(host);
  });

  it("a new run in the same second after abort gets its own id and never reuses a revoked alias", async () => {
    const host = new FakeM5();
    host.answer = "nej";
    await act(host, "run");
    const first = host.activeKeys()[0]!;
    expect(await act(host, "abort")).toBe(0);
    expect(host.keys.get(first)!.status).toBe("revoked");
    host.answer = "gate-b";
    expect(await act(host, "run")).toBe(0);
    const runs = listRuns(host, "gate-b");
    expect(runs.map((r) => r.phase)).toEqual(["aborted", "started"]);
    expect(runs[1]!.runId).toBe(`${runs[0]!.runId}-2`);
    expect(host.activeKeys()).toEqual([`op-${runs[1]!.runId}-k1`]);
    expect(host.keys.get(first)!.status).toBe("revoked");
  });

  it("a second invocation while one holds the lock is LOCKED", async () => {
    const host = new FakeM5();
    host.tryLock("/home/magnus/m5-op/lock");
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("LOCKED");
  });
});

describe("op gate-b crash injection", () => {
  // Count the host calls of a full run so every step can be interrupted.
  async function callsOfFullRun(): Promise<number> {
    const host = new FakeM5();
    await act(host, "run");
    return host.calls;
  }

  it("an interruption at any step followed by abort leaves no key, unit, window or /run file", async () => {
    const total = await callsOfFullRun();
    expect(total).toBeGreaterThan(20);
    for (let n = 1; n <= total; n += 1) {
      const host = new FakeM5();
      host.crashAt = n;
      await act(host, "run").catch((e: unknown) => { if (!(e instanceof InjectedCrash)) throw e; });
      host.crashAt = null;
      host.locks.clear(); // a killed process leaves a stale lock; the real lock detects the dead pid
      expect(await act(host, "abort"), `abort after crash at ${n}`).toBe(0);
      expect(host.activeKeys(), `keys after crash at ${n}`).toEqual([]);
      expect(host.activeUnits(), `units after crash at ${n}`).toEqual([]);
      expect(host.keyFiles.size, `key files after crash at ${n}`).toBe(0);
      expect(host.windowActive, `window after crash at ${n}`).toBe(false);
      expectNoCanary(host);
    }
  });

  it("an interruption at any step followed by run and finish also ends clean", async () => {
    const total = await callsOfFullRun();
    for (let n = 1; n <= total; n += 1) {
      const host = new FakeM5();
      host.crashAt = n;
      await act(host, "run");
      host.crashAt = null;
      host.locks.clear();
      host.out = [];
      const again = await act(host, "run");
      if (again !== 0) expect(errorCode(host), `rerun after crash at ${n}`).toBe("UNIT_EXISTS");
      const unit = [...host.units.keys()][0];
      if (unit !== undefined && host.units.get(unit)!.activeState === "active") host.completeRunner(unit);
      if (unit === undefined) {
        // Crashed after the start intent but before the unit existed: only abort is allowed.
        expect(await act(host, "abort")).toBe(0);
      } else {
        expect(await act(host, "finish"), `finish after crash at ${n}`).toBe(0);
      }
      expectClean(host);
    }
  });
});

describe("op building blocks", () => {
  it("safeValue refuses key-shaped values but keeps digests", () => {
    expect(safeValue(CANARY)).toBe("[ej visad]");
    expect(safeValue("a".repeat(40))).toBe("a".repeat(40));
    expect(safeValue("c".repeat(64))).toBe("c".repeat(64));
    expect(safeValue("abcDEF0123456789abcDEF0123456789abcDEFghij")).toBe("[ej visad]");
    expect(safeValue("op-gate-b-20261211t020000z-12-k3")).toBe("op-gate-b-20261211t020000z-12-k3");
    expect(safeValue("line\nbreak")).toBe("[ej visad]");
    expect(safeValue("op-gate-b-20261211t020000z-k1")).toBe("op-gate-b-20261211t020000z-k1");
  });

  it("finds listener pids for loopback, wildcard and tailnet origins", () => {
    const ss = [
      'LISTEN 0 511 100.64.0.10:8080 0.0.0.0:* users:(("node",pid=11,fd=20))',
      'LISTEN 0 511 0.0.0.0:8091 0.0.0.0:* users:(("llama-swap",pid=22,fd=3))',
      'LISTEN 0 511 127.0.0.1:9090 0.0.0.0:* users:(("x",pid=33,fd=3))',
    ].join("\n");
    expect(listenerPids(ss, "http://100.64.0.10:8080")).toEqual([11]);
    expect(listenerPids(ss, "http://127.0.0.1:8080")).toEqual([]);
    expect(listenerPids(ss, "http://127.0.0.1:8091")).toEqual([22]);
  });

  it("refuses unsafe unit environment values", () => {
    expect(() => startArgv({ name: "x", uid: "magnus", workingDirectory: "/r", environment: { A: "a b" }, properties: [], credentials: [], command: ["node"] })).toThrow();
  });

  it("keys sweep revokes only op keys without an open run", async () => {
    const host = new FakeM5();
    host.answer = "nej";
    await act(host, "run"); // open run with one key
    host.keys.set("op-gate-b-20261201t000000z-k1", { scope: "admin", status: "active", expiresAt: new Date(host.t + 3_600_000).toISOString(), secret: `${CANARY}old` });
    host.runDirs.add("gate-b-20261201t000000z");
    host.out = [];
    expect(await keysCommand(host, [createGateBProcedure()], false)).toBe(0);
    expect(host.out.join("\n")).toContain("op-gate-b-20261201t000000z-k1");
    expect(host.out.join("\n")).not.toContain("cloud-claude");
    expect(await keysCommand(host, [createGateBProcedure()], true)).toBe(0);
    expect(host.keys.get("op-gate-b-20261201t000000z-k1")!.status).toBe("revoked");
    expect(host.activeKeys()).toHaveLength(1);
    expect(host.runDirs.has("gate-b-20261201t000000z")).toBe(false);
    expectNoCanary(host);
  });

  it("starts without the typed word when every approved fact matches (INFER-655), then finishes and revokes", async () => {
    const approved = { runner: SHA.slice(0, 12), config: CONFIG_SHA.slice(0, 12), loads: "19", gateway: LIVE.slice(0, 12) };
    const host = new FakeM5();
    host.answer = null;
    expect(await engine(host, { agentApproval: { ref: "cmsg_gateb1", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
    const unit = startedUnit(host);
    const argv = host.units.get(unit)!.argv;
    expect(argv).toContain(`Environment=GATE_B_APPROVED_RUNNER=${SHA}`);
    expect(argv).toContain(`Environment=GATE_B_APPROVED_CONFIG_SHA12=${CONFIG_SHA.slice(0, 12)}`);
    expect(argv).toContain("Environment=GATE_B_APPROVED_LOADS=19");
    expect(argv.some((a) => /^Environment=GATE_B_APPROVED_ROSTER_SHA12=[0-9a-f]{12}$/.test(a))).toBe(true);
    expect(argv.some((a) => /^Environment=GATE_B_APPROVED_INPUTS_SHA12=[0-9a-f]{12}$/.test(a))).toBe(true);
    expect(argv).toContain("Environment=GATE_B_APPROVED_RESIDENTS=qwen3-30b-instruct");
    expect(argv).toContain(`Environment=GATE_B_APPROVED_GATEWAY=${LIVE}`);
    const run = listRuns(host, "gate-b")[0]!;
    expect(run.data["approvalRefSha256"]).toBe(approvalFingerprint("cmsg_gateb1"));
    const journal = [...host.files.entries()].filter(([p]) => p.endsWith("journal.jsonl")).map(([, f]) => f.text).join("\n");
    expect(journal).toContain(`"approvalRef":"${approvalFingerprint("cmsg_gateb1")}"`);
    expect(journal).not.toContain("cmsg_gateb1");
    host.completeRunner(unit);
    expect(await act(host, "finish")).toBe(0);
    expectClean(host);
  });

  it("binds a run to the models named with --models, in the plan, the unit and the approval (INFER-690)", async () => {
    const models = "qwen4-35b-a3b-loom,nemochonk-nano-95b-a7b";
    const withModels = (host: FakeM5, chosen: string | undefined, extra: Partial<EngineOptions> = {}): Engine =>
      new Engine(createGateBProcedure(undefined, chosen), { host, repo: REPO, node: NODE, pollMs: 1_000, progressMs: 60_000, ...extra });
    const plan = { steps: [], loads: 10, unbudgeted: [], cycled: models.split(","), roster: ["qwen3-30b-instruct", "gpt-oss-120b"] };
    const approved = { runner: SHA.slice(0, 12), config: CONFIG_SHA.slice(0, 12), loads: "10", gateway: LIVE.slice(0, 12), models };
    const approval = (ref: string, expect: Record<string, string>) => ({ agentApproval: { ref, expect, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } });

    const host = new FakeM5();
    host.answer = null;
    host.dryRunExtra = { plan };
    expect(await withModels(host, models, approval("cmsg_models1", approved)).dispatch("run")).toBe(0);
    const argv = host.units.get(startedUnit(host))!.argv;
    expect(argv[argv.indexOf("--models") + 1]).toBe(models);

    // An approval that does not name the models does not cover them.
    const { models: _omitted, ...unnamed } = approved;
    const silent = new FakeM5();
    silent.answer = null;
    silent.dryRunExtra = { plan };
    expect(await withModels(silent, models, approval("cmsg_models2", unnamed)).dispatch("run")).toBe(1);
    expect(errorCode(silent)).toBe("APPROVAL_MISMATCH");
    // The open run keeps its choice: another one is refused before sudo, none resumes it.
    const sudoBefore = silent.sudoValidations;
    silent.out = [];
    expect(await withModels(silent, undefined).dispatch("plan")).toBe(0);
    expect(silent.out.join("\n")).toContain(`Mäter bara ${models}`);
    expect(await withModels(silent, "gpt-oss-120b").dispatch("run")).toBe(1);
    expect(errorCode(silent)).toBe("MODELS_MISMATCH");
    expect(silent.sudoValidations).toBe(sudoBefore);
    expect(await withModels(silent, undefined, approval("cmsg_models3", approved)).dispatch("run")).toBe(0);
    expect(silent.units.get(startedUnit(silent))!.argv).toContain(models);

    // A runner that planned something else starts nothing.
    const other = new FakeM5();
    other.dryRunExtra = { plan: { ...plan, cycled: ["gpt-oss-120b"] } };
    expect(await withModels(other, models).dispatch("run")).toBe(1);
    expect(other.activeUnits()).toEqual([]);
  });

  it("refuses agent start when any approved fact differs, the approval expired, or the ref was already used", async () => {
    const approved = { runner: SHA.slice(0, 12), config: CONFIG_SHA.slice(0, 12), loads: "19", gateway: LIVE.slice(0, 12) };
    for (const bad of [
      { ...approved, config: "d".repeat(12) },
      { ...approved, loads: "20" },
      { ...approved, gateway: "e".repeat(12) },
    ]) {
      const host = new FakeM5();
      host.answer = null;
      expect(await engine(host, { agentApproval: { ref: "cmsg_mismatch", expect: bad, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
      expect(errorCode(host)).toBe("APPROVAL_MISMATCH");
      expect(host.activeUnits()).toEqual([]);
      expect(await act(host, "abort")).toBe(0);
      expectClean(host);
    }

    const expired = new FakeM5();
    expired.answer = null;
    expect(await engine(expired, { agentApproval: { ref: "cmsg_expired", expect: approved, notAfter: "2026-12-11T04:00:00Z", residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
    expect(errorCode(expired)).toBe("APPROVAL_EXPIRED");
    expect(expired.sudoValidations).toBe(0);

    const once = new FakeM5();
    once.answer = null;
    expect(await engine(once, { agentApproval: { ref: "cmsg_once", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
    expect(await engine(once, { agentApproval: { ref: "cmsg_once", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
    expect(errorCode(once)).toBe("APPROVAL_USED");

    const manual = new FakeM5();
    manual.answer = null;
    expect(await act(manual, "run")).toBe(1);
    expect(errorCode(manual)).toBe("CONFIRM_REQUIRED");

    // Live llama-swap config drift right before launch fails closed before start intent.
    const drifted = new FakeM5();
    drifted.answer = null;
    const origRun = drifted.run.bind(drifted);
    let sums = 0;
    drifted.run = async (cmd, args, opts) => {
      if (cmd === "sha256sum") {
        sums += 1;
        if (sums >= 1) return { code: 0, stdout: `${"f".repeat(64)}  /etc/gille-inference/llama-swap/config.yaml\n`, stderr: "" };
      }
      return origRun(cmd, args, opts);
    };
    expect(await engine(drifted, { agentApproval: { ref: "cmsg_drift", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
    expect(errorCode(drifted)).toBe("APPROVAL_MISMATCH");
    expect(drifted.activeUnits()).toEqual([]);

    // Failed single-read snapshot-config in prepare() fails closed with SNAPSHOT_FAILED.
    const snapFail = new FakeM5();
    snapFail.answer = null;
    const origSnapRun = snapFail.run.bind(snapFail);
    snapFail.run = async (cmd, args, opts) => {
      if (cmd === "/bin/sh" && args[2] === "snapshot-config") {
        return { code: 0, stdout: "OP_RESULT=SNAPSHOT_FAILED\n", stderr: "" };
      }
      return origSnapRun(cmd, args, opts);
    };
    expect(await engine(snapFail, { agentApproval: { ref: "cmsg_snap_fail", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(1);
    expect(errorCode(snapFail)).toBe("SNAPSHOT_FAILED");
    expect(snapFail.activeUnits()).toEqual([]);

    // Mixed CRLF/LF model headers from snapshot-config are both preserved (POSIX [[:space:]] parity).
    const mixedCrlf = new FakeM5();
    mixedCrlf.answer = null;
    const origMixedRun = mixedCrlf.run.bind(mixedCrlf);
    mixedCrlf.run = async (cmd, args, opts) => {
      if (cmd === "/bin/sh" && args[2] === "snapshot-config") {
        return { code: 0, stdout: `OP_SHA256=${CONFIG_SHA}\n  "qwen3-30b-instruct":\r\n  "gpt-oss-120b":\nOP_RESULT=OK\n`, stderr: "" };
      }
      return origMixedRun(cmd, args, opts);
    };
    expect(await engine(mixedCrlf, { agentApproval: { ref: "cmsg_crlf", expect: approved, notAfter: NOT_AFTER, residents: "qwen3-30b-instruct" } }).dispatch("run")).toBe(0);
    const snapshot = mixedCrlf.files.get("/home/magnus/gate-b/roster.yaml")?.text ?? "";
    expect(snapshot).toBe('models:\n  "qwen3-30b-instruct":\n  "gpt-oss-120b":\n');
    // The runner reads the snapshot with existingKeys(); it must see the same roster (INFER-558).
    expect([...existingKeys(snapshot)]).toEqual(["qwen3-30b-instruct", "gpt-oss-120b"]);
  });
});

describe("op transient unit reset-failed", () => {
  it("abort resets failed state on both the main unit and its dry-run unit", async () => {
    const host = new FakeM5();
    expect(await act(host, "run")).toBe(0);
    const unit = startedUnit(host);
    const runId = unit.replace(/\.service$/, "");
    host.completeRunner(unit, { clean: false });
    host.windowActive = false;
    host.units.get(unit)!.activeState = "failed";
    host.units.get(unit)!.subState = "failed";
    host.units.set(`${runId}-dryrun.service`, { activeState: "failed", subState: "failed", result: "exit-code", timeoutStop: "1min 30s", argv: [] });

    expect(await act(host, "abort")).toBe(0);
    expect(host.units.get(unit)!.activeState).toBe("inactive");
    expect(host.units.get(`${runId}-dryrun.service`)!.activeState).toBe("inactive");
    expect(host.rootCommands).toContainEqual(["systemctl", "reset-failed", "--", unit]);
    expect(host.rootCommands).toContainEqual(["systemctl", "reset-failed", "--", `${runId}-dryrun.service`]);
    expectClean(host);
  });

  it("resetFailedUnit rejects empty, leading-hyphen, or non-service names and never runs global reset-failed", async () => {
    const host = new FakeM5();
    await expect(resetFailedUnit(host, "")).rejects.toThrow(/unsafe unit name/);
    await expect(resetFailedUnit(host, "--all")).rejects.toThrow(/unsafe unit name/);
    await expect(resetFailedUnit(host, "--all.service")).rejects.toThrow(/unsafe unit name/);
    await expect(resetFailedUnit(host, "roster-1.service --all")).rejects.toThrow(/unsafe unit name/);
    expect(host.rootCommands).toEqual([]);
  });

  it("finish and abort still complete cleanly when systemctl reset-failed returns non-zero or rejects", async () => {
    const finishHost = new FakeM5();
    expect(await act(finishHost, "run")).toBe(0);
    const finishUnit = startedUnit(finishHost);
    finishHost.completeRunner(finishUnit, { clean: true, selfRevoke: false });
    finishHost.units.get(finishUnit)!.activeState = "failed";
    finishHost.units.get(finishUnit)!.subState = "failed";
    const origFinishRun = finishHost.run.bind(finishHost);
    finishHost.run = async (cmd, args, opts) => {
      if (cmd === "systemctl" && args[0] === "reset-failed") {
        return { code: 1, stdout: "", stderr: "Failed to reset failed state" };
      }
      return origFinishRun(cmd, args, opts);
    };
    expect(await act(finishHost, "finish")).toBe(0);
    expect(listRuns(finishHost, "gate-b")[0]!.phase).toBe("finished");

    const abortHost = new FakeM5();
    expect(await act(abortHost, "run")).toBe(0);
    const abortUnit = startedUnit(abortHost);
    abortHost.completeRunner(abortUnit, { clean: false });
    abortHost.units.get(abortUnit)!.activeState = "failed";
    abortHost.units.get(abortUnit)!.subState = "failed";
    const origAbortRun = abortHost.run.bind(abortHost);
    abortHost.run = async (cmd, args, opts) => {
      if (cmd === "systemctl" && args[0] === "reset-failed") {
        throw new Error("simulated host failure");
      }
      return origAbortRun(cmd, args, opts);
    };
    expect(await act(abortHost, "abort")).toBe(0);
    expect(listRuns(abortHost, "gate-b")[0]!.phase).toBe("aborted");
  });

  it("finish resets a failed unit only after verifyFinish succeeds, and never when unverified", async () => {
    const host = new FakeM5();
    expect(await act(host, "run")).toBe(0);
    const unit = startedUnit(host);
    host.completeRunner(unit, { clean: false });
    host.units.get(unit)!.activeState = "failed";
    host.units.get(unit)!.subState = "failed";
    host.windowActive = true;

    // Unverified finish must leave the failed unit untouched for inspection / abort.
    expect(await act(host, "finish")).toBe(1);
    expect(errorCode(host)).toBe("FINISH_NOT_VERIFIED");
    expect(host.units.get(unit)!.activeState).toBe("failed");

    // Once proof succeeds, finish clears the failed state after verifying.
    host.completeRunner(unit, { clean: true, selfRevoke: false });
    host.units.get(unit)!.activeState = "failed";
    host.units.get(unit)!.subState = "failed";
    expect(await act(host, "finish")).toBe(0);
    expect(host.units.get(unit)!.activeState).toBe("inactive");
    expect(host.rootCommands).toContainEqual(["systemctl", "reset-failed", "--", unit]);
    expectClean(host);
  });

  it("does not run reset-failed when the unit exited cleanly", async () => {
    const host = new FakeM5();
    expect(await act(host, "run")).toBe(0);
    const unit = startedUnit(host);
    host.completeRunner(unit, { clean: true, selfRevoke: false });
    expect(await act(host, "finish")).toBe(0);
    expect(host.rootCommands.filter((c) => c[0] === "systemctl" && c[1] === "reset-failed")).toEqual([]);
  });

  it("resets a dry-run unit left in failed state when dryRun fails", async () => {
    const host = new FakeM5();
    host.dryRunExtra = { ready: false, problems: ["simulated dry-run failure"] };
    const origRun = host.run.bind(host);
    host.run = async (cmd, args, opts) => {
      const res = await origRun(cmd, args, opts);
      if (cmd === "systemd-run" && args.includes("--pipe")) {
        const unitArg = args.find((a) => a.startsWith("--unit="))!.slice("--unit=".length);
        host.units.set(`${unitArg}.service`, { activeState: "failed", subState: "failed", result: "exit-code", timeoutStop: "1min 30s", argv: [...args] });
      }
      return res;
    };
    expect(await act(host, "run")).toBe(1);
    expect(errorCode(host)).toBe("DRY_RUN_FAILED");
    const runId = listRuns(host, "gate-b")[0]!.runId;
    expect(host.units.get(`${runId}-dryrun.service`)!.activeState).toBe("inactive");
    expect(host.rootCommands).toContainEqual(["systemctl", "reset-failed", "--", `${runId}-dryrun.service`]);
  });
});
