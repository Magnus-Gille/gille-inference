import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  KEY_SCRIPT,
  MAX_LOADS,
  OpError,
  cmdAbort,
  cmdFinish,
  cmdRun,
  cmdStatus,
  computeSchedule,
  depsMismatch,
  dryRunArgv,
  dryRunProblems,
  inUnit,
  keyCheckError,
  listenersFor,
  maskSecrets,
  parseDryRun,
  parseListeners,
  planText,
  runIdFor,
  sanitizeGatewayEnv,
  sanitizeRoster,
  startArgv,
  type ExecOptions,
  type ExecResult,
  type OpDeps,
} from "../src/homeserver/operator-gate-b.js";
import { checkMaintenanceKey, readMaintenanceKey } from "../scripts/gate-b-calibration.js";
import { childEnv, parseOptions } from "../scripts/op.js";

const NOW = Date.parse("2026-12-11T15:00:00Z");
const SHA = "a".repeat(40);
const LIVE = "b".repeat(40);
const SECRET = "hs_owner_op-gate-b-never-print";

// ---------------------------------------------------------------------------------------------
// A fake M5: systemd, sudo, git, ss, the key script and the dry run, all in memory.

interface Box {
  units: Map<string, { service: string; timer: string }>;
  keys: Set<string>;
  revoked: string[];
  windowActive: boolean;
  keyResult: "admin" | "forbidden" | "unauthorized" | "missing";
  dryRunReady: boolean;
  mintFails: boolean;
  sudoOk: boolean;
  calls: string[];
  stopsBeforeInactive: number;
}

function fakeDeps(overrides: Partial<Box> = {}, answer = "gate-b"): { deps: OpDeps; box: Box; out: string[]; files: Map<string, string> } {
  const box: Box = {
    units: new Map(), keys: new Set(), revoked: [], windowActive: false, keyResult: "admin", dryRunReady: true,
    mintFails: false, sudoOk: true, calls: [], stopsBeforeInactive: 0, ...overrides,
  };
  const files = new Map<string, string>();
  const home = "/home/magnus";
  const repo = "/home/magnus/repos/gille-inference";
  files.set(`${repo}/package-lock.json`, JSON.stringify({ packages: { "": {}, "node_modules/a": { version: "1.0.0" } } }));
  files.set(`${repo}/node_modules/.package-lock.json`, JSON.stringify({ packages: { "node_modules/a": { version: "1.0.0" } } }));
  files.set("/proc/100/cgroup", "0::/system.slice/home-gateway.service\n");
  files.set("/proc/200/cgroup", "0::/system.slice/llama-swap.service\n");
  const out: string[] = [];
  let clock = NOW;
  const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
  const exec = async (command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> => {
    const line = [command, ...args].join(" ");
    box.calls.push(line);
    if (command === "git") {
      if (args.includes("status")) return ok("");
      if (args.includes("rev-parse")) return ok(`${SHA}\n`);
      return ok();
    }
    if (command === "systemctl" && args[0] === "--version") return ok("systemd 255 (255.4-1ubuntu8)\n");
    if (command === "systemctl" && args[0] === "show") {
      const name = args[1]!;
      if (name.endsWith(".service") && ["home-gateway.service", "llama-swap.service", "cloudflared.service"].includes(name)) {
        return ok(`LoadState=loaded\nActiveState=active\nMainPID=${name === "home-gateway.service" ? 100 : 200}\n`);
      }
      const base = name.replace(/\.(service|timer)$/, "");
      const u = box.units.get(base);
      if (u === undefined) return ok("LoadState=not-found\nActiveState=inactive\n");
      const st = name.endsWith(".timer") ? u.timer : u.service;
      return ok(`LoadState=loaded\nActiveState=${st}\nSubState=x\nResult=success\nExecMainStatus=0\n`);
    }
    if (command === "journalctl") return ok(`[gate-b] step 3 done ${SECRET}\n`);
    if (command !== "sudo") throw new Error(`unexpected command ${line}`);
    if (args[0] === "-v") return box.sudoOk ? ok() : { code: 1, stdout: "", stderr: "Sorry" };
    if (args[0] === "-k") return ok();
    const rest = args.slice(1);
    if (rest[0] === "cat" && rest[1]!.includes("llama-swap")) return ok(`models:\n  "gpt-oss-120b":\n    cmd: secret-cmd --api-key ${SECRET}\n  "mellum":\n`);
    if (rest[0] === "cat") return ok(`HOMESERVER_HOST=100.64.1.2\nHOMESERVER_PORT=8080\nHOMESERVER_OWNER_KEY=${SECRET}\nHOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB=gpt-oss-120b=70\n`);
    if (rest[0] === "sha256sum") return ok(`${"c".repeat(64)}  /etc/gille-inference/llama-swap/config.yaml\n`);
    if (rest[0] === "ss") return ok('LISTEN 0 511 100.64.1.2:8080 0.0.0.0:* users:(("node",pid=100,fd=20))\nLISTEN 0 511 127.0.0.1:8091 0.0.0.0:* users:(("llama-swap",pid=200,fd=3))\n');
    if (rest[0] === "/bin/sh") {
      expect(options.input).toBe(KEY_SCRIPT);
      const [, , , mode, runId] = rest;
      const alias = `op-gate-b-${runId}`;
      if (mode === "mint") {
        if (box.mintFails) return { code: 67, stdout: "", stderr: "op-error MINT_FAILED\n" };
        box.keys.add(alias);
        return ok(`op-ok minted ${alias}\n`);
      }
      box.keys.delete(alias);
      box.revoked.push(alias);
      return ok(`op-ok revoked ${alias}\n`);
    }
    if (rest[0] === "systemd-run" && rest.includes("--dry-run")) {
      const keyCheck = { result: box.keyResult, status: box.keyResult === "admin" ? 200 : 403, windowActive: box.keyResult === "admin" ? box.windowActive : null, windowExpiresAt: box.windowActive ? "2026-12-11T17:58:00Z" : null };
      return ok(JSON.stringify({
        dryRun: true, backendRequests: 0, gatewayRequests: 1, ready: box.dryRunReady && box.keyResult === "admin",
        problems: box.dryRunReady ? [] : ["usable memory below 8 GiB"], keyCheck,
        plan: { loads: 21, roster: ["gpt-oss-120b", "mellum"] }, gatewayOrigin: "http://100.64.1.2:8080",
        liveRelease: LIVE, runnerRelease: SHA, usableGiB: 90,
        protected: ["home-gateway.service", "llama-swap.service", "cloudflared.service"].map((unit) => ({ unit, activeState: "active" })),
      }));
    }
    if (rest[0] === "systemd-run") {
      const unit = rest.find((a) => a.startsWith("--unit="))!.slice("--unit=".length);
      const scheduled = rest.some((a) => a.startsWith("--on-calendar="));
      box.units.set(unit, { service: scheduled ? "inactive" : "active", timer: scheduled ? "active" : "inactive" });
      return ok();
    }
    if (rest[0] === "systemctl" && rest[1] === "stop") {
      const name = rest.at(-1)!;
      const base = name.replace(/\.(service|timer)$/, "");
      const u = box.units.get(base);
      if (u && name.endsWith(".timer")) u.timer = "inactive";
      if (u && name.endsWith(".service")) u.service = box.stopsBeforeInactive > 0 ? "deactivating" : "inactive";
      return ok();
    }
    throw new Error(`unexpected sudo ${line}`);
  };
  const deps: OpDeps = {
    exec,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      for (const u of box.units.values()) if (u.service === "deactivating" && --box.stopsBeforeInactive <= 0) u.service = "inactive";
    },
    print: (l) => out.push(l),
    ask: async (q) => { out.push(q); return answer; },
    readFile: (p) => files.get(p) ?? null,
    writeFile: (p, t) => { files.set(p, t); },
    appendFile: (p, t) => { files.set(p, (files.get(p) ?? "") + t); },
    listDir: (p) => [...new Set([...files.keys()].filter((k) => k.startsWith(`${p}/`)).map((k) => k.slice(p.length + 1).split("/")[0]!))],
    makeDir: (p) => { if (files.has(`${p}/.dir`)) return false; files.set(`${p}/.dir`, ""); return true; },
    removeDir: (p) => { for (const k of [...files.keys()]) if (k === p || k.startsWith(`${p}/`)) files.delete(k); },
    pidAlive: () => false,
    pid: 4242,
    user: "magnus",
    home,
    repoDir: repo,
    nodePath: "/usr/bin/node",
  };
  return { deps, box, out, files };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "none";
  } catch (err) {
    return err instanceof OpError ? err.code : `other: ${(err as Error).message}`;
  }
}

const RUN_ID = runIdFor(NOW);

describe("schedule", () => {
  it("defaults to start now and a 3 hour window; key outlives the window", () => {
    const s = computeSchedule(NOW, {});
    expect(s.startAt).toBeNull();
    expect(s.windowEnd).toBe("2026-12-11T18:00:00Z");
    expect(s.runtimeMaxSec).toBe(3 * 3600);
    expect(s.keyTtlSec).toBe(3 * 3600 + 30 * 60);
  });
  it("schedules a future start and binds the key to the window end", () => {
    const s = computeSchedule(NOW, { start: "2026-12-12T02:00:00Z", hours: "3" });
    expect(s.windowEnd).toBe("2026-12-12T05:00:00Z");
    expect(s.keyTtlSec).toBe(14 * 3600 + 30 * 60);
  });
  it.each([
    [{ hours: "4" }], [{ hours: "0.5" }], [{ start: "tomorrow" }], [{ start: "2026-12-13T02:00:00Z" }],
    [{ start: "2026-12-11T15:01:00Z" }], [{ windowEnd: "2026-12-11T17:00:00+01:00" }], [{ hours: "2", windowEnd: "2026-12-11T17:00:00Z" }],
  ])("refuses %j", (opts) => {
    expect(() => computeSchedule(NOW, opts)).toThrow(OpError);
  });
});

describe("pure checks", () => {
  it("parses ss output and matches exact and wildcard binds", () => {
    const l = parseListeners('LISTEN 0 511 0.0.0.0:8080 0.0.0.0:* users:(("node",pid=7,fd=1),("node",pid=8,fd=1))\nLISTEN 0 5 [::1]:9 [::]:*\n');
    expect(l[0]).toEqual({ host: "0.0.0.0", port: 8080, pids: [7, 8] });
    expect(listenersFor(l, "100.64.1.2", 8080)).toHaveLength(1);
    expect(listenersFor(l, "100.64.1.2", 8091)).toHaveLength(0);
    expect(inUnit("0::/system.slice/home-gateway.service\n", "home-gateway.service")).toBe(true);
    expect(inUnit("0::/user.slice/user-1000.slice/session-3.scope\n", "home-gateway.service")).toBe(false);
  });
  it("detects stale dependencies", () => {
    const lock = JSON.stringify({ packages: { "": {}, "node_modules/a": { version: "1" }, "node_modules/b": { version: "1", optional: true } } });
    expect(depsMismatch(lock, JSON.stringify({ packages: { "node_modules/a": { version: "1" } } }))).toEqual([]);
    expect(depsMismatch(lock, JSON.stringify({ packages: { "node_modules/a": { version: "2" } } }))).toEqual(["node_modules/a"]);
    expect(depsMismatch(lock, null)).toHaveLength(1);
  });
  it("snapshots carry no secrets", () => {
    const env = sanitizeGatewayEnv(`HOMESERVER_HOST=100.64.1.2\nHOMESERVER_OWNER_KEY=${SECRET}\nHOMESERVER_PORT=8080\n`);
    expect(env).toBe("HOMESERVER_HOST=100.64.1.2\nHOMESERVER_PORT=8080\n");
    expect(sanitizeRoster(`models:\n  "a":\n    cmd: x ${SECRET}\n  "b":\n`)).toBe('  "a":\n  "b":\n');
  });
  it("masks key-shaped text", () => {
    expect(maskSecrets(`key ${SECRET} and Authorization: Bearer xyz`)).toBe("key hs_*** and Authorization: Bearer ***");
  });
  it("maps the key check and judges the dry run", () => {
    expect(keyCheckError({ keyCheck: { result: "forbidden" } })).toBe("KEY_AGENT_SCOPE");
    expect(keyCheckError({ keyCheck: { result: "unauthorized" } })).toBe("KEY_UNAUTHORIZED");
    expect(keyCheckError({})).toBe("KEY_CHECK_FAILED");
    const good = {
      ready: true, backendRequests: 0, problems: [], keyCheck: { result: "admin" }, plan: { loads: 10, roster: ["a"] },
      gatewayOrigin: "http://100.64.1.2:8080", liveRelease: LIVE, runnerRelease: SHA,
      protected: ["home-gateway.service", "llama-swap.service", "cloudflared.service"].map((unit) => ({ unit, activeState: "active" })),
    };
    expect(dryRunProblems(good, { sha: SHA, gatewayOrigin: "http://100.64.1.2:8080" })).toEqual([]);
    expect(dryRunProblems({ ...good, plan: { loads: MAX_LOADS + 1, roster: ["a"] } }, { sha: SHA, gatewayOrigin: "http://100.64.1.2:8080" })).toHaveLength(1);
    expect(dryRunProblems({ ...good, backendRequests: 1 }, { sha: SHA, gatewayOrigin: "http://100.64.1.2:8080" })).toHaveLength(1);
    expect(dryRunProblems({ ...good, runnerRelease: "c".repeat(40) }, { sha: SHA, gatewayOrigin: "http://100.64.1.2:8080" })).toHaveLength(1);
    expect(() => parseDryRun("systemd: failed")).toThrow(OpError);
  });
  it("builds unit argv with a credential, never an environment file or a key", () => {
    const ctx = { user: "magnus", home: "/home/magnus", repoDir: "/r", nodePath: "/usr/bin/node", runId: RUN_ID };
    const now = startArgv(ctx, computeSchedule(NOW, {}));
    expect(now).toContain(`--unit=gate-b-${RUN_ID}`);
    expect(now).toContain(`LoadCredential=m5-maintenance-key:/run/m5-op/${RUN_ID}/m5-maintenance-key`);
    expect(now.join(" ")).not.toMatch(/EnvironmentFile|M5_MAINTENANCE_KEY|on-calendar/);
    expect(now).toContain("2026-12-11T18:00:00Z");
    const later = startArgv(ctx, computeSchedule(NOW, { start: "2026-12-12T02:00:00Z" }));
    expect(later).toContain("--on-calendar=2026-12-12 02:00:00 UTC");
    expect(dryRunArgv(ctx).slice(-2)).toEqual(["--dry-run", "--check-key"]);
  });
  it("cli helpers: options and a child environment without keys or pagers", () => {
    expect(parseOptions(["--start", "now", "--hours", "2"])).toEqual({ start: "now", hours: "2" });
    expect(() => parseOptions(["--bogus"])).toThrow();
    const env = childEnv({ TERM: "xterm-ghostty", M5_MAINTENANCE_KEY: SECRET, HOMESERVER_OWNER_KEY: SECRET });
    expect(env.TERM).toBe("dumb");
    expect(env.SYSTEMD_PAGER).toBe("cat");
    expect(env.M5_MAINTENANCE_KEY).toBeUndefined();
    expect(env.HOMESERVER_OWNER_KEY).toBeUndefined();
  });
});

describe("op gate-b run", () => {
  it("goes from checks to a running unit with one confirmation, never touching the key", async () => {
    const { deps, box, out, files } = fakeDeps();
    await cmdRun(deps, {});
    const sudoCalls = box.calls.filter((c) => c.startsWith("sudo"));
    expect(sudoCalls[0]).toBe("sudo -v");
    expect(box.calls.findIndex((c) => c.startsWith("sudo"))).toBeGreaterThan(box.calls.findIndex((c) => c.includes("merge-base")));
    expect(box.calls.at(-1)).toBe("sudo -k");
    expect(box.units.get(`gate-b-${RUN_ID}`)).toEqual({ service: "active", timer: "inactive" });
    expect(box.keys.has(`op-gate-b-${RUN_ID}`)).toBe(true);
    expect(box.calls.some((c) => /git (-C \S+ )?(checkout|reset|pull)|npm/.test(c))).toBe(false);
    const state = JSON.parse(files.get(`/home/magnus/m5-op/gate-b/${RUN_ID}/state.json`)!);
    expect(state.phase).toBe("started");
    // canary: nothing secret reaches the owner's terminal or the files the tool writes
    const everything = [...out, ...files.values()].join("\n");
    expect(everything).not.toContain(SECRET);
    expect(files.get("/home/magnus/gate-b/gateway-inputs.env")).toBe("HOMESERVER_HOST=100.64.1.2\nHOMESERVER_PORT=8080\nHOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB=gpt-oss-120b=70\n");
    expect(files.has("/home/magnus/m5-op/gate-b.lock/pid")).toBe(false);
  });

  it("an agent-scope key is named and revoked; nothing starts", async () => {
    const { deps, box } = fakeDeps({ keyResult: "forbidden" });
    expect(await code(cmdRun(deps, {}))).toBe("KEY_AGENT_SCOPE");
    expect(box.revoked).toEqual([`op-gate-b-${RUN_ID}`]);
    expect(box.units.size).toBe(0);
  });

  it("an active window stops the flow before confirmation and revokes the key", async () => {
    const { deps, box, out } = fakeDeps({ windowActive: true });
    expect(await code(cmdRun(deps, {}))).toBe("WINDOW_ACTIVE");
    expect(out.some((l) => l.startsWith("Type"))).toBe(false);
    expect(box.revoked).toHaveLength(1);
  });

  it("a failed dry run lists the problems and revokes", async () => {
    const { deps, box, out } = fakeDeps({ dryRunReady: false });
    expect(await code(cmdRun(deps, {}))).toBe("DRY_RUN_FAILED");
    expect(out.join("\n")).toContain("usable memory below 8 GiB");
    expect(box.revoked).toHaveLength(1);
  });

  it("anything but the confirm word cancels and revokes", async () => {
    const { deps, box } = fakeDeps({}, "yes");
    expect(await code(cmdRun(deps, {}))).toBe("CANCELLED");
    expect(box.revoked).toHaveLength(1);
    expect(box.units.size).toBe(0);
  });

  it("a failed mint is reported by code and starts nothing", async () => {
    const { deps, box } = fakeDeps({ mintFails: true });
    expect(await code(cmdRun(deps, {}))).toBe("MINT_FAILED");
    expect(box.calls.some((c) => c.includes("systemd-run"))).toBe(false);
  });

  it("refuses a second run while one is in progress, and never starts an existing unit again", async () => {
    const { deps, box } = fakeDeps();
    await cmdRun(deps, {});
    const before = box.calls.filter((c) => c.includes("systemd-run")).length;
    expect(await code(cmdRun(deps, {}))).toBe("RUN_IN_PROGRESS");
    expect(box.calls.filter((c) => c.includes("systemd-run")).length).toBe(before);
  });

  it("revokes the key of a run that crashed before its unit started, then starts over", async () => {
    const { deps, box, files } = fakeDeps();
    const old = "20261211t140000z";
    files.set(`/home/magnus/m5-op/gate-b/${old}/state.json`, JSON.stringify({ runId: old, phase: "minted", unit: `gate-b-${old}`, alias: `op-gate-b-${old}`, keyExpiresAt: "2026-12-11T20:00:00Z", windowEnd: "2026-12-11T17:00:00Z" }));
    await cmdRun(deps, {});
    expect(box.revoked).toContain(`op-gate-b-${old}`);
    expect(JSON.parse(files.get(`/home/magnus/m5-op/gate-b/${old}/state.json`)!).phase).toBe("aborted");
    expect(box.units.has(`gate-b-${RUN_ID}`)).toBe(true);
  });

  it("refuses while another op command holds the lock", async () => {
    const { deps, files } = fakeDeps();
    files.set("/home/magnus/m5-op/gate-b.lock/.dir", "");
    files.set("/home/magnus/m5-op/gate-b.lock/pid", "999\n");
    deps.pidAlive = () => true;
    expect(await code(cmdRun(deps, {}))).toBe("LOCKED");
  });

  it("names a refused sudo", async () => {
    const { deps } = fakeDeps({ sudoOk: false });
    expect(await code(cmdRun(deps, {}))).toBe("SUDO_FAILED");
  });

  it("plan prints every step without running anything", () => {
    const { deps, box } = fakeDeps();
    const text = planText(deps, { start: "2026-12-12T02:00:00Z" }).join("\n");
    expect(text).toContain("sudo -n /bin/sh -s -- mint");
    expect(text).toContain(`gate-b-${RUN_ID}`);
    expect(box.calls).toEqual([]);
  });
});

describe("op gate-b status, finish, abort", () => {
  async function started(overrides: Partial<Box> = {}) {
    const f = fakeDeps(overrides);
    await cmdRun(f.deps, {});
    return f;
  }

  it("finish refuses while the unit runs", async () => {
    const { deps } = await started();
    expect(await code(cmdFinish(deps))).toBe("STILL_RUNNING");
  });

  it("finish keeps the key while the window is held", async () => {
    const { deps, box } = await started();
    box.units.get(`gate-b-${RUN_ID}`)!.service = "failed";
    box.windowActive = true;
    expect(await code(cmdFinish(deps))).toBe("WINDOW_HELD");
    expect(box.revoked).toEqual([]);
  });

  it("finish verifies the window, revokes the key and prints the summary", async () => {
    const { deps, box, out, files } = await started();
    box.units.get(`gate-b-${RUN_ID}`)!.service = "inactive";
    const outDir = `/home/magnus/m5-op/gate-b/${RUN_ID}/runner/2026-12-11T15-00-00-000Z`;
    files.set(`${outDir}/receipt.json`, JSON.stringify({ outcome: { aborted: null, safeToRelease: true }, startError: null, closeError: null, restored: "mellum" }));
    files.set(`${outDir}/summary.md`, "| model | peak |\n");
    await cmdFinish(deps);
    expect(box.revoked).toEqual([`op-gate-b-${RUN_ID}`]);
    expect(out.join("\n")).toContain("| model | peak |");
    expect(out.join("\n")).toContain("restored resident: mellum");
    expect(JSON.parse(files.get(`/home/magnus/m5-op/gate-b/${RUN_ID}/state.json`)!).phase).toBe("finished");
  });

  it("finish reports a missing receipt after revoking", async () => {
    const { deps, box } = await started();
    box.units.get(`gate-b-${RUN_ID}`)!.service = "inactive";
    expect(await code(cmdFinish(deps))).toBe("RECEIPT_MISSING");
    expect(box.revoked).toHaveLength(1);
  });

  it("abort stops a running unit gracefully, then revokes", async () => {
    const { deps, box, files } = await started({ stopsBeforeInactive: 2 });
    await cmdAbort(deps);
    expect(box.calls.some((c) => c.includes(`systemctl stop --no-block gate-b-${RUN_ID}.service`))).toBe(true);
    expect(box.units.get(`gate-b-${RUN_ID}`)!.service).toBe("inactive");
    expect(box.revoked).toEqual([`op-gate-b-${RUN_ID}`]);
    expect(JSON.parse(files.get(`/home/magnus/m5-op/gate-b/${RUN_ID}/state.json`)!).phase).toBe("aborted");
  });

  it("abort cancels a scheduled timer", async () => {
    const f = fakeDeps();
    await cmdRun(f.deps, { start: "2026-12-12T02:00:00Z" });
    expect(f.box.units.get(`gate-b-${RUN_ID}`)).toEqual({ service: "inactive", timer: "active" });
    await cmdAbort(f.deps);
    expect(f.box.units.get(`gate-b-${RUN_ID}`)!.timer).toBe("inactive");
    expect(f.box.revoked).toHaveLength(1);
  });

  it("status masks journal lines and warns when finish is due", async () => {
    const { deps, box, out } = await started();
    box.units.get(`gate-b-${RUN_ID}`)!.service = "inactive";
    out.length = 0;
    await cmdStatus(deps);
    expect(out.join("\n")).not.toContain(SECRET);
    expect(out.join("\n")).toContain("finish");
  });
});

describe("KEY_SCRIPT (shell, against stub binaries)", () => {
  function setup(mintOutput: string) {
    const dir = mkdtempSync(join(tmpdir(), "op-key-"));
    const bin = join(dir, "bin");
    execFileSync("mkdir", ["-p", bin, join(dir, "run")]);
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub("systemctl", "echo 100");
    // nsenter -t PID -m -- sh -c SCRIPT sh keys-args...: act like the live CLI.
    stub("nsenter", `shift 8; echo "$*" >> "${dir}/calls"; case "$1" in mint) printf '%s' "${mintOutput.replace(/"/g, '\\"')}";; revoke) echo "✓ revoked '$3'";; esac`);
    stub("install", `while [ $# -gt 1 ]; do shift; done; mkdir -p "$1"`);
    const script = KEY_SCRIPT.replaceAll("/run/m5-op", join(dir, "run"));
    const run = (...args: string[]) => {
      try {
        return { code: 0, stdout: execFileSync("/bin/sh", ["-s", "--", ...args], { input: script, env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }) };
      } catch (err) {
        const e = err as { status: number; stdout: string; stderr: string };
        return { code: e.status, stdout: e.stdout, stderr: e.stderr };
      }
    };
    return { dir, run };
  }

  it("mints into the credential file without printing the key, and revokes", () => {
    const { dir, run } = setup(`✓ minted owner key 'x'\n\n  ${SECRET}\n\n`);
    const minted = run("mint", RUN_ID, "12600");
    expect(minted.code).toBe(0);
    expect(minted.stdout).toBe(`op-ok minted op-gate-b-${RUN_ID}\n`);
    expect(minted.stdout).not.toContain(SECRET);
    expect(readFileSync(join(dir, "run", RUN_ID, "m5-maintenance-key"), "utf8")).toBe(SECRET);
    expect(readFileSync(join(dir, "calls"), "utf8")).toContain(`mint --alias op-gate-b-${RUN_ID} --tier owner --scope admin --ttl 12600`);
    expect(run("mint", RUN_ID, "12600").stderr).toContain("op-error KEY_FILE_EXISTS");
    const revoked = run("revoke", RUN_ID);
    expect(revoked.stdout).toBe(`op-ok revoked op-gate-b-${RUN_ID}\n`);
    expect(existsSync(join(dir, "run", RUN_ID))).toBe(false);
  });

  it("revokes when the mint output does not hold exactly one key", () => {
    const { dir, run } = setup("✓ minted\n");
    const res = run("mint", RUN_ID, "100");
    expect(res.code).toBe(68);
    expect(res.stderr).toContain("op-error MINT_OUTPUT_INVALID");
    expect(readFileSync(join(dir, "calls"), "utf8")).toContain(`revoke --alias op-gate-b-${RUN_ID}`);
    expect(existsSync(join(dir, "run", RUN_ID, "m5-maintenance-key"))).toBe(false);
  });

  it("rejects malformed run ids and ttls before touching anything", () => {
    const { dir, run } = setup("");
    expect(run("mint", "../etc", "1").code).toBe(64);
    expect(run("mint", RUN_ID, "1;rm").code).toBe(64);
    expect(existsSync(join(dir, "calls"))).toBe(false);
  });
});

describe("runner key handling (INFER-577)", () => {
  it("prefers the systemd credential over the environment", () => {
    const read = (p: string) => (p === "/run/creds/m5-maintenance-key" ? `${SECRET}\n` : null);
    expect(readMaintenanceKey({ CREDENTIALS_DIRECTORY: "/run/creds", M5_MAINTENANCE_KEY: "env" }, read)).toBe(SECRET);
    expect(readMaintenanceKey({ CREDENTIALS_DIRECTORY: "/run/other", M5_MAINTENANCE_KEY: "env" }, read)).toBe("env");
    expect(readMaintenanceKey({}, read)).toBe("");
  });

  it("classifies the key by one GET of the window", async () => {
    const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    expect(await checkMaintenanceKey("http://127.0.0.1:8080", SECRET, answer(200, { active: false, evidence: null }))).toEqual({ result: "admin", status: 200, windowActive: false, windowExpiresAt: null });
    expect((await checkMaintenanceKey("http://127.0.0.1:8080", SECRET, answer(200, { active: true, evidence: { expiresAt: "2026-12-11T17:58:00Z" } }))).windowExpiresAt).toBe("2026-12-11T17:58:00Z");
    expect((await checkMaintenanceKey("http://127.0.0.1:8080", SECRET, answer(403, {}))).result).toBe("forbidden");
    expect((await checkMaintenanceKey("http://127.0.0.1:8080", SECRET, answer(401, {}))).result).toBe("unauthorized");
    expect((await checkMaintenanceKey("http://127.0.0.1:8080", "", answer(200, {}))).result).toBe("missing");
    const broken = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    expect((await checkMaintenanceKey("http://127.0.0.1:8080", SECRET, broken)).result).toBe("error");
  });
});
