/**
 * scripts/release-canary-suite.py must be fail-closed: each regression below once produced a PASS
 * for a broken endpoint (Codex review of #548). A deterministic stub stands in for llama-server.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SUITE = resolve(__dirname, "..", "scripts", "release-canary-suite.py");
const STUB = resolve(__dirname, "fixtures", "release-canary-stub.py");

let stub: ChildProcess | null = null;
let dir: string | null = null;

afterEach(() => {
  stub?.kill();
  stub = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

async function startStub(mode: string): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), "canary-"));
  const portFile = join(dir, "port");
  stub = spawn("python3", [STUB, portFile, mode], { stdio: "ignore" });
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 20 && readFileSync(portFile, "utf8") === ""; i++) await new Promise((r) => setTimeout(r, 50));
  return `http://127.0.0.1:${readFileSync(portFile, "utf8")}`;
}

type Result = { name: string; passed: boolean; [key: string]: unknown };

function runSuite(baseUrl: string, extra: string[], env: NodeJS.ProcessEnv = {}) {
  const out = join(dir!, "out");
  const proc = spawnSync(
    "python3",
    [SUITE, "--base-url", baseUrl, "--model", "m", "--out-dir", out, "--long-k", "2", "--speed-prompts", "50",
      "--speed-reps", "2", "--timeout", "20", ...extra],
    { encoding: "utf8", env: { ...process.env, CANARY_API_KEY: "", ...env } }
  );
  const results: Result[] = existsSync(join(out, "results.json"))
    ? (JSON.parse(readFileSync(join(out, "results.json"), "utf8")).results as Result[])
    : [];
  return { status: proc.status, stderr: proc.stderr, byName: Object.fromEntries(results.map((r) => [r.name, r])) };
}

describe("release-canary-suite", () => {
  it("passes every group against a well-behaved endpoint", async () => {
    const url = await startStub("good");
    const run = runSuite(url, ["--creative-out", join(dir!, "tree.html")]);
    expect(Object.values(run.byName).filter((r) => !r.passed)).toEqual([]);
    expect(run.status).toBe(0);
    expect(run.byName["speed-50"]!.decode_tps_median).toBe(42);
    expect(run.byName["speed-50"]!.draft_acceptance).toBe(0.7);
  });

  it.each([
    ["stream_error", "speed-50"],
    ["no_done", "speed-50"],
    ["tiny_prompt", "long-2k"],
    ["no_reasoning", "reasoning-high"],
    ["reversed_image", "image"],
    ["constant_image", "image"],
    ["json_float", "text-json"],
  ])("fails closed in mode %s on %s", async (mode, check) => {
    const url = await startStub(mode);
    const run = runSuite(url, ["--only", "text,reasoning,image,long,speed"]);
    expect(run.byName[check]?.passed).toBe(false);
    expect(run.status).toBe(1);
  });

  it("fails the creative check when the HTML loads an external stylesheet", async () => {
    const url = await startStub("external_html");
    const run = runSuite(url, ["--only", "creative", "--creative-out", join(dir!, "tree.html")]);
    expect(run.byName.creative?.passed).toBe(false);
    expect(run.byName.creative?.external_markers).toContain("<link");
  });

  it.each([
    [["--speed-reps", "0"]],
    [["--only", "text,speeed"]],
    [["--only", "creative"]],
    [["--long-k", "0"]],
  ])("rejects invalid arguments %j", async (args) => {
    const url = await startStub("good");
    const run = runSuite(url, args);
    expect(run.status).not.toBe(0);
    expect(run.stderr.length).toBeGreaterThan(0);
  });

  it("refuses to send a bearer token over cleartext HTTP to a non-loopback host", async () => {
    dir = mkdtempSync(join(tmpdir(), "canary-"));
    const run = runSuite("http://gateway.example.net", ["--only", "text"], { CANARY_API_KEY: "secret" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/cleartext HTTP/);
  });
});
