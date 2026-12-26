import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GPU_UNIT_START_ALLOWANCE_SECONDS,
  GPU_UNIT_STOP_SECONDS,
  GPU_WINDOW_MARGIN_SECONDS,
  GPU_WINDOW_RESTORE_SECONDS,
  GpuLaunchError,
  gpuUnitLaunch,
  parseGpuLaunchArgs,
  runGpuUnitInWindow,
  type GpuLaunchDependencies,
} from "../src/homeserver/gpu-window-launcher.js";

const GIB = 1024 ** 3;
const T0 = Date.parse("2027-01-01T00:00:00.000Z");
const KEY = "secret-admin-key";
const identity = { user: "owner", uid: 1000, group: "owner", path: "/usr/bin:/bin" };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const property = (argv: string[], name: string): string | undefined => argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

/** A gateway, a systemd and a clock that advances only through sleep(). */
function rig(options: {
  /** Simulated ms until the job ends by itself. */
  jobMs?: number;
  jobExit?: number;
  grantSeconds?: number;
  residents?: Array<{ model: string; state: string; ttlSeconds: null }>;
  stopWorks?: boolean;
  usableGib?: (now: number) => number;
  oomKill?: (now: number) => number | null;
  windowHeld?: (now: number) => boolean | "error";
} = {}) {
  let now = T0;
  const events: string[] = [];
  const argvs: string[][] = [];
  const waiters: Array<{ at: number; run: () => void }> = [];
  let running = false;
  let endJob: (code: number) => void = () => undefined;
  let open = false;
  let expiresAt = "";
  const termination = new AbortController();
  const residents = options.residents ?? [];

  const deps: GpuLaunchDependencies = {
    apiKey: KEY,
    identity,
    runId: "0123abcd",
    termination: termination.signal,
    log: () => undefined,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      for (const w of waiters.splice(0)) if (w.at <= now) w.run(); else waiters.push(w);
      await new Promise((r) => setImmediate(r));
    },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "GET") {
        const held = open ? (options.windowHeld?.(now) ?? true) : false;
        if (held === "error") throw new Error("connection refused");
        return json(200, { active: held, evidence: held ? { mode: "exclusive", startedAt: new Date(T0).toISOString(), expiresAt } : null });
      }
      const body = JSON.parse(String(init?.body)) as { action: string; ttlSeconds: number };
      events.push(body.action);
      // Like the real gateway: a window that is gone answers with a token error.
      if (body.action === "close" && options.windowHeld?.(now) === false) return json(403, { error: { message: "token is invalid or expired" } });
      if (body.action === "close") { open = false; return json(200, { restored: true }); }
      open = true;
      expiresAt = new Date(now + (options.grantSeconds ?? body.ttlSeconds) * 1000).toISOString();
      return json(201, { token: "t", evidence: { mode: "exclusive", startedAt: new Date(T0).toISOString(), expiresAt, runningModels: residents } });
    }) as typeof fetch,
    startClient: (argv) => {
      argvs.push(argv);
      events.push("start");
      running = true;
      return new Promise((resolve) => {
        endJob = (code) => { if (running) { running = false; events.push("gone"); resolve(code); } };
        waiters.push({ at: now + (options.jobMs ?? 1_000), run: () => endJob(options.jobExit ?? 0) });
      });
    },
    requestStop: async () => {
      events.push("stop");
      if (options.stopWorks !== false) endJob(143);
    },
    unitIsGone: async () => !running,
    writeCommandFile: async () => { events.push("write"); return "/private/command"; },
    removeCommandFile: async () => { events.push("remove"); },
    readHost: async () => ({ usableBytes: (options.usableGib?.(now) ?? 100) * GIB, oomKill: options.oomKill === undefined ? 0 : options.oomKill(now) }),
    unloadResidents: async () => { events.push("unload"); },
    restoreResidents: async (models) => { events.push(`restore:${models.join(",")}`); },
  };
  return { deps, events, argvs, termination, at: (ms: number, run: () => void) => waiters.push({ at: T0 + ms, run }) };
}

const plan = (...flags: string[]) => parseGpuLaunchArgs(["--memory-max-gib", "20", "--ttl-seconds", "1800", ...flags, "--", "/opt/run", "--prompt", "private words"], "/home/owner");
const ready = [{ model: "a", state: "ready", ttlSeconds: null }, { model: "b", state: "ready", ttlSeconds: null }];

describe("GPU window launcher: arguments", () => {
  it("accepts only allow-listed settings", () => {
    expect(plan()).toMatchObject({ memoryMaxGib: 20, ttlSeconds: 1800, slug: "job", workingDirectory: "/home/owner", unloadResidents: false });
    const bad = (...a: string[]) => () => parseGpuLaunchArgs(a, "/home/owner");
    expect(bad("--", "/x")).toThrow(/--memory-max-gib/);
    expect(bad("--memory-max-gib", "20", "--deadline", "2099", "--", "/x")).toThrow(/unknown flag/);
    expect(bad("--memory-max-gib", "20", "--memory-max-gib", "90", "--", "/x")).toThrow(/duplicate/);
    expect(bad("--memory-max-gib", "20", "--memory-high-gib", "21", "--", "/x")).toThrow(/memory-high/);
    expect(bad("--memory-max-gib", "20", "--name", "a b", "--", "/x")).toThrow(/slug/);
    expect(bad("--memory-max-gib", "20", "--working-directory", "/a%h", "--", "/x")).toThrow(/plain absolute/);
    expect(bad("--memory-max-gib", "20", "--ttl-seconds", "600", "--unload-residents", "--", "/x")).toThrow(/no time for the job/);
    expect(bad("--memory-max-gib", "20", "--", "relative")).toThrow(/absolute path/);
    expect(bad("--memory-max-gib", "--", "/x")).toThrow(/requires a value/);
  });

  it("starts a bounded system unit as the owner, without the command or the key in its arguments", () => {
    const { argv, unit } = gpuUnitLaunch({ plan: plan(), identity, runId: "0123abcd", commandFile: "/private/command", runtimeSeconds: 600, now: T0 });
    expect(unit).toBe("gille-gpu-job-0123abcd.service");
    expect(argv).not.toContain("--user");
    expect(argv).toContain("--uid=owner");
    for (const p of ["Type=exec", "SupplementaryGroups=render video", "RuntimeMaxSec=600", "TimeoutStopSec=30", "OOMScoreAdjust=1000", "MemoryMax=20G", "MemorySwapMax=0", "NoNewPrivileges=yes", "KillMode=control-group"]) expect(argv).toContain(p);
    expect(argv.join(" ")).not.toContain("private words");
    expect(() => gpuUnitLaunch({ plan: plan(), identity: { ...identity, uid: 0 }, runId: "0123abcd", commandFile: "/c", runtimeSeconds: 600, now: T0 })).toThrow(/not root/);
  });
});

describe("GPU window launcher: unit entry", () => {
  const entry = (command: string[], latestStart: number) => {
    const dir = mkdtempSync(join(tmpdir(), "gpu-entry-"));
    try {
      const file = join(dir, "command");
      writeFileSync(file, command.map((a) => `${a}\0`).join(""));
      const { argv } = gpuUnitLaunch({ plan: plan(), identity, runId: "0123abcd", commandFile: file, runtimeSeconds: 600, now: (latestStart - GPU_UNIT_START_ALLOWANCE_SECONDS) * 1000 });
      const args = argv.slice(argv.indexOf("/bin/bash") + 1);
      return spawnSync("bash", args, { encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const soon = () => Math.floor(Date.now() / 1000) + 30;

  it("passes the exact arguments through, including empty, spaced, quoted and multi-line ones", () => {
    const args = ["", "a b", "$HOME", "\"q\"'", "line1\nline2", "-n", "%h"];
    const r = entry([process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args], soon());
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(args);
  });

  it("reports a job killed by a signal as a failure, not as the clean exit systemd would see", () => {
    for (const [signal, code] of [["TERM", 143], ["PIPE", 141], ["KILL", 137]] as const) {
      expect(entry(["/bin/bash", "-c", `kill -${signal} $$`], soon()).status).toBe(code);
    }
  });

  it("refuses a start that comes too late, and an empty command file", () => {
    const late = entry(["/bin/echo", "ran"], Math.floor(Date.now() / 1000) - 5);
    expect([late.status, late.stdout]).toEqual([75, ""]);
    expect(entry([], soon()).status).toBe(74);
  });
});

describe("GPU window launcher: lifecycle", () => {
  it("releases the window only after the unit is gone", async () => {
    const r = rig({ jobExit: 3 });
    const outcome = await runGpuUnitInWindow(plan(), r.deps);
    expect(r.events).toEqual(["open", "write", "start", "gone", "remove", "close"]);
    expect(outcome).toMatchObject({ exitCode: 3, stopReason: null, windowLost: false, residentsRestored: null });
    expect(JSON.stringify(outcome)).not.toContain(KEY);
    expect(JSON.stringify(r.argvs)).not.toContain(KEY);
  });

  it("derives the unit's hard end from the expiry the gateway granted, not from the request", async () => {
    const r = rig({ grantSeconds: 900 });
    await runGpuUnitInWindow(plan(), r.deps);
    const runtime = Number(property(r.argvs[0]!, "RuntimeMaxSec"));
    expect(GPU_UNIT_START_ALLOWANCE_SECONDS + runtime + GPU_UNIT_STOP_SECONDS + GPU_WINDOW_MARGIN_SECONDS).toBe(900);
  });

  it("reserves restoration time when residents are unloaded, and restores them inside the window", async () => {
    const r = rig({ residents: ready });
    const outcome = await runGpuUnitInWindow(plan("--unload-residents"), r.deps);
    expect(r.events).toEqual(["open", "unload", "write", "start", "gone", "remove", "restore:a,b", "close"]);
    expect(Number(property(r.argvs[0]!, "RuntimeMaxSec"))).toBe(1800 - 30 - 60 - GPU_WINDOW_MARGIN_SECONDS - GPU_WINDOW_RESTORE_SECONDS);
    expect(outcome.residentsRestored).toBe(true);
  });

  it("starts nothing when the granted window is too short, and releases it", async () => {
    const r = rig({ grantSeconds: 200 });
    await expect(runGpuUnitInWindow(plan(), r.deps)).rejects.toThrow(/too short/);
    expect(r.events).toEqual(["open", "write", "remove", "close"]);
  });

  it("starts nothing without memory for the whole cap plus the host floor", async () => {
    const r = rig({ usableGib: () => 27.9 });
    await expect(runGpuUnitInWindow(plan(), r.deps)).rejects.toThrow(/too little free memory/);
    expect(r.events).toEqual(["open", "close"]);
  });

  it("starts nothing when the gateway does not report our window, and leaves residents alone", async () => {
    const r = rig({ residents: ready, windowHeld: () => false });
    await expect(runGpuUnitInWindow(plan("--unload-residents"), r.deps)).rejects.toThrow(/no longer reports/);
    expect(r.events).not.toContain("start");
    expect(r.events.some((e) => e.startsWith("restore"))).toBe(false);
  });

  it("stops the unit on an operator signal, proves it gone, then releases", async () => {
    const r = rig({ jobMs: 10 * 60_000 });
    r.at(20_000, () => r.termination.abort(new Error("interrupted by SIGTERM")));
    const outcome = await runGpuUnitInWindow(plan(), r.deps);
    expect(r.events).toEqual(["open", "write", "start", "stop", "gone", "remove", "close"]);
    expect(outcome).toMatchObject({ exitCode: 143, stopReason: "interrupted by SIGTERM" });
  });

  it("keeps the window fenced when the unit cannot be proven stopped", async () => {
    const r = rig({ jobMs: 10 * 3600_000, stopWorks: false, residents: ready });
    r.at(20_000, () => r.termination.abort(new Error("interrupted by SIGINT")));
    await expect(runGpuUnitInWindow(plan("--unload-residents"), r.deps)).rejects.toThrow(/retained until server expiry/);
    expect(r.events.filter((e) => e === "stop").length).toBeGreaterThan(1);
    expect(r.events).not.toContain("close");
    expect(r.events.some((e) => e.startsWith("restore"))).toBe(false);
  });

  it("does not trust a dead start client: the unit itself must be gone", async () => {
    const r = rig({ jobMs: 10 * 3600_000 });
    const start = r.deps.startClient;
    r.deps.startClient = (argv) => { void start(argv); return Promise.reject(new Error("client crashed")); };
    await expect(runGpuUnitInWindow(plan(), r.deps)).rejects.toThrow("client crashed");
    expect(r.events).toEqual(["open", "write", "start", "stop", "gone", "remove", "close"]);
    // Not before the latest start: systemd could still have been about to act on the request.
    expect(r.deps.now()).toBeGreaterThan(T0 + GPU_UNIT_START_ALLOWANCE_SECONDS * 1000);
  });

  it("stops the unit when the window is lost or cannot be verified", async () => {
    const lost = rig({ jobMs: 3600_000, windowHeld: (now) => now < T0 + 30_000 });
    const error = await runGpuUnitInWindow(plan(), lost.deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GpuLaunchError);
    expect((error as GpuLaunchError).message).toMatch(/job was stopped: the gateway no longer reports.*token is invalid/);
    expect((error as GpuLaunchError).outcome).toMatchObject({ windowLost: true, exitCode: 1, window: null, stopReason: expect.stringMatching(/no longer reports/) });
    expect(lost.events).toContain("stop");

    const blip = rig({ jobMs: 60_000, windowHeld: (now) => (now > T0 + 20_000 && now < T0 + 30_000 ? "error" : true) });
    expect(await runGpuUnitInWindow(plan(), blip.deps)).toMatchObject({ stopReason: null, exitCode: 0 });

    const down = rig({ jobMs: 3600_000, windowHeld: (now) => (now > T0 + 20_000 && now < T0 + 60_000 ? "error" : true) });
    expect((await runGpuUnitInWindow(plan(), down.deps)).stopReason).toMatch(/could not be verified/);
  });

  it("stops the unit on low host memory, an OOM kill or an unreadable counter", async () => {
    for (const [options, reason] of [
      [{ usableGib: (now: number) => (now < T0 + 20_000 ? 100 : 7) }, /below 8 GiB/],
      [{ oomKill: (now: number) => (now < T0 + 20_000 ? 4 : 5) }, /OOM counter/],
      [{ oomKill: (now: number) => (now < T0 + 20_000 ? 4 : null) }, /OOM counter/],
    ] as const) {
      const r = rig({ jobMs: 3600_000, ...options });
      const outcome = await runGpuUnitInWindow(plan(), r.deps);
      expect(outcome.stopReason).toMatch(reason);
      expect(outcome.exitCode).not.toBe(0);
      expect(r.events.at(-1)).toBe("close");
    }
  });

  it("refuses to unload when a resident is not ready, and reports a failed restoration", async () => {
    const r = rig({ residents: [{ model: "a", state: "stopping", ttlSeconds: null }] });
    await expect(runGpuUnitInWindow(plan("--unload-residents"), r.deps)).rejects.toThrow(/nothing was unloaded/);
    expect(r.events).toEqual(["open", "close"]);

    const failing = rig({ residents: ready });
    failing.deps.restoreResidents = async () => { throw new Error("HTTP 500"); };
    expect(await runGpuUnitInWindow(plan("--unload-residents"), failing.deps)).toMatchObject({ exitCode: 1, residentsRestored: false });
  });
});
