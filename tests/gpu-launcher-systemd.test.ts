/**
 * INFER-599 against a real systemd, on a disposable GitHub-hosted runner only (it starts system
 * units through sudo). A small local HTTP server plays the gateway's maintenance endpoint.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GPU_UNIT_STOP_SECONDS } from "../src/homeserver/gpu-window-launcher.js";

const live = process.env["GPU_LAUNCHER_LIVE"] === "1" && process.env["RUNNER_ENVIRONMENT"] === "github-hosted";
const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups) c(); });

// The launcher reads what llama-swap holds before it releases the window.
beforeAll(async () => {
  if (!live) return;
  const swap = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"running":[]}'); });
  await new Promise<void>((resolve, reject) => { swap.once("error", reject); swap.listen(8091, "127.0.0.1", resolve); });
  cleanups.push(() => swap.close());
});

async function gateway(grantSeconds: number) {
  const events: Array<{ action: string; at: number }> = [];
  let evidence: Record<string, unknown> | null = null;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += String(c); });
    req.on("end", () => {
      const send = (status: number, value: unknown): void => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.method === "GET") return send(200, { active: evidence !== null, evidence });
      const { action } = JSON.parse(body) as { action: string };
      events.push({ action, at: Date.now() });
      if (action === "close") { evidence = null; return send(200, { restored: true }); }
      evidence = { mode: "exclusive", startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + grantSeconds * 1000).toISOString(), runningModels: [] };
      return send(201, { token: "live-token", evidence });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, events, expiresAt: () => Date.parse(String(evidence?.["expiresAt"])) };
}

function start(script: string, args: string[]) {
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", script, ...args], {
    env: { ...process.env, M5_MAINTENANCE_KEY: "live-secret" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (c) => { output += String(c); });
  child.stderr!.on("data", (c) => { output += String(c); });
  const done = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, done, output: () => output };
}

const active = (unit: string): boolean => spawnSync("systemctl", ["is-active", unit], { encoding: "utf8" }).stdout.trim() === "active";
async function until(what: string, check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
const launcher = (url: string, name: string, ...command: string[]) =>
  start("scripts/maintenance-gpu.ts", ["--base-url", url, "--ttl-seconds", "300", "--memory-max-gib", "1", "--name", name, "--", ...command]);
const unitOf = (output: string): string => /starting (gille-gpu-\S+\.service)/.exec(output)?.[1] ?? "";

describe.skipIf(!live).concurrent("GPU launcher on a real systemd", () => {
  it("runs the job as the owner with the GPU groups and passes its exit code on", async () => {
    const g = await gateway(300);
    const dir = mkdtempSync(join(tmpdir(), "gpu-live-"));
    const script = join(dir, "job.sh");
    writeFileSync(script, `id -un >${dir}/out; id -nG >>${dir}/out; cat /proc/self/cgroup /proc/self/oom_score_adj >>${dir}/out; grep NoNewPrivs /proc/self/status >>${dir}/out; echo "\${M5_MAINTENANCE_KEY:-nokey}" >>${dir}/out; sudo -n true && echo escalated >>${dir}/out; ls /run/user/$(id -u) >/dev/null 2>&1 && echo user-manager >>${dir}/out; exit 3\n`);
    const run = launcher(g.url, "normal", "/bin/bash", script, "argument-not-in-journal");
    expect(await run.done, run.output()).toBe(3);
    const out = readFileSync(join(dir, "out"), "utf8");
    expect(out.split("\n")[0]).toBe(process.env["USER"]);
    expect(out).toMatch(/\brender\b/);
    expect(out).toMatch(/\bvideo\b/);
    expect(out).toContain(`/system.slice/${unitOf(run.output())}`);
    expect(out).toContain("\n1000\n");
    expect(out).toMatch(/NoNewPrivs:\s+1/);
    expect(out).toContain("nokey");
    expect(out).not.toContain("escalated");
    expect(out).not.toContain("user-manager");
    expect(g.events.map((e) => e.action)).toEqual(["open", "close"]);
    const journal = spawnSync("sudo", ["-n", "journalctl", "--no-pager", "--since", "-10min"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    expect(journal.stdout).toContain(unitOf(run.output()));
    expect(journal.stdout).not.toContain("argument-not-in-journal");
    expect(journal.stdout).not.toContain("live-secret");
  }, 60_000);

  it("stops the unit and then releases the window on SIGTERM", async () => {
    const g = await gateway(300);
    const run = launcher(g.url, "term", "/usr/bin/sleep", "600");
    await until("the unit runs", () => unitOf(run.output()) !== "" && active(unitOf(run.output())), 30_000);
    const unit = unitOf(run.output());
    run.child.kill("SIGTERM");
    expect(await run.done, run.output()).not.toBe(0);
    expect(active(unit)).toBe(false);
    expect(g.events.map((e) => e.action)).toEqual(["open", "close"]);
  }, 60_000);

  it("works through npm run, and reports a unit stopped from outside as a failure", async () => {
    const g = await gateway(300);
    const dir = mkdtempSync(join(tmpdir(), "gpu-live-"));
    const child = spawn("npm", ["run", "maintenance:gpu", "--", "--base-url", g.url, "--ttl-seconds", "300", "--memory-max-gib", "1", "--name", "npm",
      "--evidence", join(dir, "result.json"), "--", "/usr/bin/sleep", "600"], { env: { ...process.env, M5_MAINTENANCE_KEY: "live-secret" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stderr.on("data", (c) => { output += String(c); });
    child.stdout.resume();
    const done = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    await until("the unit runs", () => unitOf(output) !== "" && active(unitOf(output)), 30_000);
    spawnSync("sudo", ["-n", "systemctl", "stop", unitOf(output)]);
    expect(await done, output).toBe(143);
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).toMatchObject({ exitCode: 143, stopReason: null, error: null });
    expect(g.events.map((e) => e.action)).toEqual(["open", "close"]);
  }, 60_000);

  it("ends a stubborn unit within the stop time the window reserves", async () => {
    const g = await gateway(300);
    // The first process leaves late, its child ignores TERM: systemd then starts a second timeout.
    const run = launcher(g.url, "stubborn", "/bin/bash", "-c", "(trap '' TERM; while :; do /usr/bin/sleep 1; done) & trap '/usr/bin/sleep 20; exit 0' TERM; wait");
    await until("the unit runs", () => unitOf(run.output()) !== "" && active(unitOf(run.output())), 30_000);
    await new Promise((r) => setTimeout(r, 1_000));
    const asked = Date.now();
    run.child.kill("SIGTERM");
    expect(await run.done, run.output()).not.toBe(0);
    expect(Date.now() - asked).toBeLessThan((GPU_UNIT_STOP_SECONDS + 5) * 1000);
    expect(g.events.map((e) => e.action)).toEqual(["open", "close"]);
  }, 110_000);

  it("ends the unit before the fence expires when the launcher is killed", async () => {
    // 215 s granted: 65 s for the job.
    const g = await gateway(215);
    const run = launcher(g.url, "kill", "/usr/bin/sleep", "600");
    await until("the unit runs", () => unitOf(run.output()) !== "" && active(unitOf(run.output())), 30_000);
    const unit = unitOf(run.output());
    run.child.kill("SIGKILL");
    await run.done;
    expect(active(unit)).toBe(true);
    await until("systemd ends the unit", () => !active(unit), 100_000);
    expect(Date.now()).toBeLessThan(g.expiresAt());
    expect(g.events.map((e) => e.action)).toEqual(["open"]);
  }, 150_000);

});

// Not concurrent: maintenance:run waits for every new GPU unit on the host, also another test's.
describe.skipIf(!live)("maintenance:run on a real systemd", () => {
  it("maintenance:run keeps the window when only the driver dies and its unit lives on", async () => {
    const g = await gateway(300);
    const unit = `gille-gpu-orphan-${process.pid}.service`;
    const run = start("scripts/maintenance-window.ts", ["--base-url", g.url, "--ttl-seconds", "300", "--", "/bin/bash", "-c",
      `sudo -n systemd-run --quiet --collect --unit=${unit} -p SupplementaryGroups=render /usr/bin/sleep 20; kill -9 $$`]);
    await until("the wrapper waits for the orphan", () => run.output().includes(unit), 30_000);
    const seen = Date.now();
    // An impatient second and third Ctrl-C must not abandon the window.
    for (const s of ["SIGINT", "SIGTERM"] as const) run.child.kill(s);
    expect(await run.done, run.output()).not.toBe(0);
    expect(run.output()).toContain(unit);
    expect(active(unit)).toBe(false);
    expect(g.events.map((e) => e.action)).toEqual(["open", "close"]);
    expect(g.events[1]!.at - seen).toBeGreaterThan(10_000);
  }, 90_000);

  const wrapper = (url: string, driver: string) =>
    start("scripts/maintenance-window.ts", ["--base-url", url, "--ttl-seconds", "300", "--", "/bin/bash", "-c", driver]);

  it("keeps the window for a start that systemd has only queued", async () => {
    const g = await gateway(300);
    const unit = `gille-gpu-queued-${process.pid}.service`;
    const blocker = `gille-blocker-${process.pid}.service`;
    const run = wrapper(g.url, `sudo -n systemd-run --quiet --collect --no-block --unit=${blocker} -p Type=oneshot /usr/bin/sleep 10
      sudo -n systemd-run --quiet --collect --no-block --unit=${unit} -p After=${blocker} -p SupplementaryGroups=render /usr/bin/sleep 5`);
    await until("the wrapper waits for the queued unit", () => run.output().includes(unit), 30_000);
    expect(active(unit)).toBe(false);
    const seen = Date.now();
    expect(await run.done, run.output()).toBe(0);
    expect(g.events[1]!.at - seen).toBeGreaterThan(9_000);
  }, 60_000);

  it("keeps the window for a process that outlives its failed unit", async () => {
    const g = await gateway(300);
    const unit = `gille-gpu-leftover-${process.pid}.service`;
    cleanups.push(() => { spawnSync("sudo", ["-n", "systemctl", "reset-failed", unit]); });
    const run = wrapper(g.url, `sudo -n systemd-run --quiet --unit=${unit} -p KillMode=process -p SupplementaryGroups=render /bin/bash -c '/usr/bin/sleep 12 & exit 1'; sleep 2`);
    await until("the wrapper waits for the leftover", () => run.output().includes(unit), 30_000);
    expect(active(unit)).toBe(false);
    const seen = Date.now();
    expect(await run.done, run.output()).toBe(0);
    expect(g.events[1]!.at - seen).toBeGreaterThan(5_000);
  }, 60_000);
});
