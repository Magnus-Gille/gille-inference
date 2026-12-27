/**
 * INFER-196: Ctrl-C, a stop request and a lost terminal while the command runs. The real
 * scripts/maintenance-window.ts runs a real child; a local server plays the gateway's endpoint.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
// On Linux the command also reads the host's GPU units, and waits for new ones. That depends on what
// else the host runs and has tests of its own, so these tests take the path of any other system.
const PRELOAD = process.platform === "linux"
  ? ["--import", `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "not-linux" });')}`]
  : [];
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const servers: Server[] = [];
const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  // The whole group, so that a failed test leaves no command behind.
  for (const c of children.splice(0)) {
    try { process.kill(-c.pid!, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const s of servers.splice(0)) await new Promise<void>((done) => { s.close(() => done()); s.closeAllConnections(); });
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Records what the wrapper asks for. `holdOpen` never answers an open request; `onClose` runs before a close is answered. */
async function gateway(events: string[], { holdOpen = false, onClose }: { holdOpen?: boolean; onClose?: () => void | Promise<void> } = {}): Promise<string> {
  let active = false;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", async () => {
      const send = (value: unknown): void => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.method === "GET") return send({ active });
      const { action, token } = JSON.parse(body) as { action: string; token?: string };
      events.push(token === undefined ? action : `${action} ${token}`);
      active = action === "open";
      if (active && holdOpen) return;
      if (!active) await onClose?.();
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
    cwd: ROOT, env: { ...process.env, M5_MAINTENANCE_KEY: "test-key" }, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (c) => (output += String(c)));
  child.stderr!.on("data", (c) => (output += String(c)));
  return { child, done: new Promise((r) => child.once("close", (code) => { children.splice(children.indexOf(child), 1); r(code); })), output: () => output };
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
  // The command notes every signal and goes on until the test releases it, like a slow cleanup.
  it.each(SIGNALS)("passes every %s to the command, waits for its cleanup, then restores admission", async (signal) => {
    const events: string[] = [];
    const dir = tempDir();
    const log = join(dir, "log");
    const release = join(dir, "release");
    const read = (): string => (existsSync(log) ? readFileSync(log, "utf8") : "");
    let atClose = "";
    const url = await gateway(events, { onClose: () => { atClose = read(); } });
    const run = start(url, ["/bin/bash", "-c",
      `trap 'echo got >>"$1"' ${signal.slice(3)}; echo ready >>"$1"; until [ -e "$2" ]; do sleep 0.05; done; echo cleaned >>"$1"; exit 7`, "child", log, release]);
    await until("the command runs", () => read() === "ready\n");
    run.child.kill(signal);
    await until("the command got the signal", () => read() === "ready\ngot\n");
    // An impatient second signal must reach the command too, and must not end the wrapper.
    run.child.kill(signal);
    await until("the command got the second signal", () => read() === "ready\ngot\ngot\n");
    expect(events).toEqual(["open"]);
    writeFileSync(release, "");
    expect(await run.done, run.output()).toBe(7);
    expect(atClose).toBe("ready\ngot\ngot\ncleaned\n");
    expect(events).toEqual(["open", "close window-token"]);
    expect(run.output()).toContain('"restored":true');
  }, 30_000);

  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 1]] as const)("restores admission when the command dies of %s, and exits %i", async (signal, code) => {
    const events: string[] = [];
    const url = await gateway(events);
    const log = join(tempDir(), "log");
    const run = start(url, ["/bin/bash", "-c", 'echo ready >"$1"; exec sleep 60', "child", log]);
    await until("the command runs", () => existsSync(log));
    run.child.kill(signal);
    expect(await run.done, run.output()).toBe(code);
    expect(events).toEqual(["open", "close window-token"]);
  }, 30_000);

  it.each(SIGNALS)("still restores admission when %s arrives twice after the command has ended", async (signal) => {
    const events: string[] = [];
    let answer = (): void => undefined;
    const held = new Promise<void>((done) => { answer = done; });
    const url = await gateway(events, { onClose: () => held });
    const run = start(url, ["/bin/bash", "-c", "exit 7"]);
    await until("the close request arrives", () => events.length === 2);
    // Twice, since a handler that is used up by the first signal is not enough. Without a handler the
    // signal ends the wrapper at once, long before each pause is over.
    for (let i = 0; i < 2; i++) {
      run.child.kill(signal);
      await new Promise((done) => setTimeout(done, 200));
    }
    answer();
    expect(await run.done, run.output()).toBe(7);
    expect(run.output()).toContain('"restored":true');
  }, 30_000);

  it.each(SIGNALS)("does not start the command when %s arrives while the window opens", async (signal) => {
    const events: string[] = [];
    const url = await gateway(events, { holdOpen: true });
    const log = join(tempDir(), "log");
    const run = start(url, ["/bin/bash", "-c", 'echo ready >"$1"', "child", log]);
    await until("the open request arrives", () => events.length > 0);
    run.child.kill(signal);
    expect(await run.done).toBe(1);
    expect(run.output()).toContain(`interrupted by ${signal}`);
    expect(existsSync(log)).toBe(false);
  }, 30_000);
});
