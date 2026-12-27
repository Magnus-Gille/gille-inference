/**
 * INFER-196: Ctrl-C, a stop request and a lost terminal while the command runs. The real
 * scripts/maintenance-window.ts runs a real child; a local server plays the gateway's endpoint.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
// Without a running systemd the unit guard cannot read the host and the command refuses to start.
// There the test covers the path without a guard, which is what a host that is not Linux gets.
const NO_SYSTEMD = process.platform === "linux" && !existsSync("/run/systemd/system");
const PRELOAD = NO_SYSTEMD
  ? ["--import", `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "not-linux" });')}`]
  : [];

const servers: Server[] = [];
const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const s of servers.splice(0)) await new Promise<void>((done) => { s.close(() => done()); s.closeAllConnections(); });
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Records what the wrapper asks for. `holdOpen` never answers an open request. */
async function gateway(events: string[], holdOpen = false): Promise<string> {
  let active = false;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", () => {
      const send = (value: unknown): void => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.method === "GET") return send({ active });
      const { action, token } = JSON.parse(body) as { action: string; token?: string };
      events.push(token === undefined ? action : `${action} ${token}`);
      active = action === "open";
      if (active && holdOpen) return;
      const now = Date.now();
      send(active
        ? { token: "window-token", evidence: { mode: "exclusive", startedAt: new Date(now).toISOString(), expiresAt: new Date(now + 300_000).toISOString(), runningModels: [] } }
        : { restored: true });
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function start(url: string, command: string[]): { child: ChildProcess; done: Promise<number | null>; output: () => string } {
  const child = spawn(process.execPath, ["--import", "tsx", ...PRELOAD, join(ROOT, "scripts/maintenance-window.ts"),
    "--base-url", url, "--ttl-seconds", "300", "--", ...command], {
    cwd: ROOT, env: { ...process.env, M5_MAINTENANCE_KEY: "test-key" }, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (c) => (output += String(c)));
  child.stderr!.on("data", (c) => (output += String(c)));
  return { child, done: new Promise((r) => child.once("close", (code) => r(code))), output: () => output };
}

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "maintenance-signal-"));
  dirs.push(d);
  return d;
}

describe("maintenance:run and signals", () => {
  // A child that cleans up on the signal and ends with a code of its own.
  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("passes %s to the command, waits for its cleanup, then restores admission", async (signal) => {
    const events: string[] = [];
    const url = await gateway(events);
    const log = join(tempDir(), "log");
    const run = start(url, ["/bin/bash", "-c", `trap 'trap "" ${signal.slice(3)}; echo got-${signal} >>"$1"; sleep 0.3; echo cleaned >>"$1"; exit 7' ${signal.slice(3)}; echo ready >>"$1"; while :; do sleep 0.05; done`, "child", log]);
    await until("the command runs", () => existsSync(log));
    expect(events).toEqual(["open"]);
    run.child.kill(signal);
    await until("the command got the signal", () => readFileSync(log, "utf8").includes("got-"));
    // An impatient second signal while the command cleans up must not end the wrapper.
    run.child.kill(signal);
    expect(events).toEqual(["open"]);
    expect(await run.done, run.output()).toBe(7);
    expect(readFileSync(log, "utf8")).toBe(`ready\ngot-${signal}\ncleaned\n`);
    expect(events).toEqual(["open", "close window-token"]);
    expect(run.output()).toContain('"restored":true');
  }, 30_000);

  it("restores admission when the command dies of SIGINT, and exits 130", async () => {
    const events: string[] = [];
    const url = await gateway(events);
    const log = join(tempDir(), "log");
    const run = start(url, ["/bin/bash", "-c", 'echo ready >"$1"; exec sleep 60', "child", log]);
    await until("the command runs", () => existsSync(log));
    run.child.kill("SIGINT");
    expect(await run.done, run.output()).toBe(130);
    expect(events).toEqual(["open", "close window-token"]);
  }, 30_000);

  it("does not start the command when it is interrupted while the window opens", async () => {
    const events: string[] = [];
    const url = await gateway(events, true);
    const log = join(tempDir(), "log");
    const run = start(url, ["/bin/bash", "-c", 'echo ready >"$1"', "child", log]);
    await until("the open request arrives", () => events.length > 0);
    run.child.kill("SIGINT");
    expect(await run.done).toBe(1);
    expect(run.output()).toContain("interrupted by SIGINT");
    expect(existsSync(log)).toBe(false);
  }, 30_000);
});
