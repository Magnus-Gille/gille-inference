import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const SCRIPT = join(ROOT, "scripts", "harness-session.sh");
const KEY = "test-key-should-never-hit-disk-6b1f";

// A stand-in for pi: records its argv and the env it was given, then emits a minimal NDJSON stream
// shaped like pi --mode json (turn_start / turn_end with usage). The script runs pi under env -i, so
// the log path and exit code are baked into the fake rather than passed through the environment.
const fakePiSource = (log: string) => `#!/usr/bin/env bash
FAKE_PI_LOG='${log}'
FAKE_PI_EXIT=$(cat "$FAKE_PI_LOG.exit" 2>/dev/null || echo 0)
if [ "\${1:-}" = "--version" ]; then echo 9.9.9-fake; exit 0; fi
printf '%s\\n' "$@" > "$FAKE_PI_LOG.args.$$"
{ echo "HOME=$HOME"; echo "PWD=$PWD"; echo "KEYSET=\${HS_API_KEY:+yes}"; echo "AGENT=$PI_CODING_AGENT_DIR"; \
  echo "CEIL=$GIT_CEILING_DIRECTORIES"; echo "LEAK=\${LEAK_ME:-}"; } > "$FAKE_PI_LOG.env.$$"
echo '{"type":"session","version":3}'
echo '{"type":"turn_start"}'
echo '{"type":"turn_end","message":{"role":"assistant","content":[],"usage":{"input":120,"output":30}},"toolResults":[]}'
echo '{"type":"agent_end","messages":[]}'
exit $FAKE_PI_EXIT
`;

let dir: string;
let sessionsRoot: string;
let fakePi: string;
let fakeLog: string;

function run(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync("bash", [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      GW_KEY: KEY,
      GW: "https://gateway.invalid/v1",
      HARNESS_SESSION_ROOT: sessionsRoot,
      PI_BIN: fakePi,
      LEAK_ME: "operator-secret",
      ...extraEnv,
    },
  });
}

function readAll(path: string): string {
  const out: string[] = [];
  for (const e of readdirSync(path, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push(readFileSync(join(e.parentPath, e.name), "utf8"));
  }
  return out.join("\n");
}

function logs(kind: "args" | "env"): string[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith(`fake.${kind}.`))
    .map((f) => readFileSync(join(dir, f), "utf8"));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-session-test-"));
  sessionsRoot = join(dir, "sessions");
  fakePi = join(dir, "pi");
  fakeLog = join(dir, "fake");
  writeFileSync(fakePi, fakePiSource(fakeLog));
  chmodSync(fakePi, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("scripts/harness-session.sh", () => {
  it("starts a session, records token telemetry, and continues it", () => {
    const start = run(["start", "--model", "qwen4-35b-a3b", "--name", "smoke", "--prompt", "build an island"]);
    expect(start.status, start.stderr).toBe(0);
    const session = start.stdout.trim().split("\n").pop()!;
    expect(session.startsWith(sessionsRoot)).toBe(true);
    expect(session.endsWith("-qwen4-35b-a3b-smoke")).toBe(true);

    const cont = run(["continue", session, "--prompt", "add a lighthouse"]);
    expect(cont.status, cont.stderr).toBe(0);

    const meta = JSON.parse(readFileSync(join(session, "meta.json"), "utf8"));
    expect(meta.model).toBe("qwen4-35b-a3b");
    expect(meta.harness_version).toBe("9.9.9-fake");
    expect(meta.runs).toHaveLength(2);
    expect(meta.runs[0]).toMatchObject({ run: 1, status: "done", exit: 0, turns: 1, prompt_tokens: 120, completion_tokens: 30 });

    const args = logs("args").sort((a, b) => a.length - b.length);
    expect(args[0]).not.toContain("--continue");
    expect(args[1]).toContain("--continue");
    for (const a of args) expect(a).toMatch(/--provider\nm5\n--model\nqwen4-35b-a3b\n/);

    const models = JSON.parse(readFileSync(join(session, "pi-agent", "models.json"), "utf8"));
    expect(models.providers.m5.apiKey).toBe("HS_API_KEY");
    expect(models.providers.m5.baseUrl).toBe("https://gateway.invalid/v1");

    const show = run(["show", session]);
    expect(show.status).toBe(0);
    expect(show.stdout).toContain("total tokens: in=240 out=60");
  });

  it("isolates pi's environment and never writes the key to disk", () => {
    const start = run(["start", "--prompt", "hello"]);
    expect(start.status, start.stderr).toBe(0);
    const session = start.stdout.trim().split("\n").pop()!;
    const env = logs("env")[0]!;
    expect(env).toContain(`HOME=${session}/home`);
    expect(env).toContain(`PWD=${session}/workspace`);
    expect(env).toContain("KEYSET=yes");
    expect(env).toContain(`CEIL=${session}`);
    expect(env).toContain("LEAK=\n");
    expect(readAll(session)).not.toContain(KEY);
  });

  it("records a failing pi run as an error and exits non-zero", () => {
    writeFileSync(`${fakeLog}.exit`, "3\n");
    const start = run(["start", "--prompt", "hello"]);
    expect(start.status).not.toBe(0);
    const session = start.stdout.trim().split("\n").pop()!;
    const meta = JSON.parse(readFileSync(join(session, "meta.json"), "utf8"));
    expect(meta.runs[0]).toMatchObject({ status: "error", exit: 3 });
  });

  it("refuses a session root inside the checkout", () => {
    const r = run(["start", "--prompt", "hello"], { HARNESS_SESSION_ROOT: join(ROOT, "data", "harness-sessions-test") });
    rmSync(join(ROOT, "data", "harness-sessions-test"), { recursive: true, force: true });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("is inside");
  });

  it("refuses to start without a key, a prompt, or with a bad model id", () => {
    expect(run(["start", "--prompt", "x"], { GW_KEY: "" }).stderr).toContain("GW_KEY");
    expect(run(["start"]).stderr).toContain("--prompt");
    expect(run(["start", "--model", "a b", "--prompt", "x"]).stderr).toContain("invalid model");
    expect(run(["start", "--prompt", "-rf"]).stderr).toContain("must not start");
  });
});
