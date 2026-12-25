import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const SCRIPT = join(ROOT, "scripts", "harness-session.sh");
const KEY = "test-key-should-never-hit-disk-6b1f";

// A stand-in for pi: records its argv, stdin and environment, optionally calls the gateway through
// the configured provider (the run's relay), then emits a minimal pi --mode json stream. The script
// runs pi with a cleared environment, so the fake's settings are baked in rather than passed via env.
const fakePiSource = (log: string) => `#!/usr/bin/env bash
FAKE_PI_LOG='${log}'
FAKE_PI_EXIT=$(cat "$FAKE_PI_LOG.exit" 2>/dev/null || echo 0)
FAKE_STOP=$(cat "$FAKE_PI_LOG.stop" 2>/dev/null || echo stop)
FAKE_TEXT=$(cat "$FAKE_PI_LOG.text" 2>/dev/null || true)
if [ "\${1:-}" = "--version" ]; then env > "$FAKE_PI_LOG.versionenv.$$"; echo 9.9.9-fake; exit 0; fi
printf '%s\\n' "$@" > "$FAKE_PI_LOG.args.$$"
# Like pi: --session <file> appends to that history; otherwise a new file appears in --session-dir.
sdir=""; sfile=""; prev=""
for a in "$@"; do
  [ "$prev" = "--session-dir" ] && sdir="$a"; [ "$prev" = "--session" ] && sfile="$a"; prev="$a"
done
if [ -n "$sfile" ]; then echo turn >> "$sfile"; else mkdir -p "$sdir/--ws--"; echo turn > "$sdir/--ws--/fake-$$.jsonl"; fi
cat > "$FAKE_PI_LOG.stdin.$$"
{ echo "HOME=$HOME"; echo "PWD=$PWD"; echo "KEYSET=\${HS_API_KEY:+yes}\${GW_KEY:+yes}"; \\
  echo "AGENT=$PI_CODING_AGENT_DIR"; echo "CEIL=$GIT_CEILING_DIRECTORIES"; echo "LEAK=\${LEAK_ME:-}"; \\
  echo "FUNC=$(type -t leakfn || true)"; env; } > "$FAKE_PI_LOG.env.$$"
if [ -f "$FAKE_PI_LOG.sleep" ]; then echo '{"type":"turn_start"}'; exec sleep 30; fi
if [ -f "$FAKE_PI_LOG.nostream" ]; then exit 0; fi
if [ -f "$FAKE_PI_LOG.turns" ]; then
  # One relay chat call per turn; statuses go to $FAKE_PI_LOG.calls.
  node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/models.json", "utf8"));
    const base = cfg.providers.m5.baseUrl;
    const headers = { authorization: "Bearer " + cfg.providers.m5.apiKey, "content-type": "application/json" };
    (async () => {
      const out = [];
      for (let i = 0; i < Number(process.argv[2]); i++) {
        const r = await fetch(base + "/chat/completions", { method: "POST", headers,
          body: JSON.stringify({ model: cfg.providers.m5.models[0].id }) });
        out.push(r.status); await r.text();
      }
      fs.writeFileSync(process.argv[1], JSON.stringify(out));
    })();' "$FAKE_PI_LOG.calls" "$(cat "$FAKE_PI_LOG.turns")"
fi
if [ -f "$FAKE_PI_LOG.call" ]; then
  node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/models.json", "utf8"));
    const base = cfg.providers.m5.baseUrl;
    const auth = { authorization: "Bearer " + cfg.providers.m5.apiKey };
    (async () => {
      const ok = await fetch(base + "/chat/completions", { method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ model: cfg.providers.m5.models[0].id }) });
      const otherModel = await fetch(base + "/chat/completions", { method: "POST",
        headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-oss-120b" }) });
      const denied = await fetch(base + "/admin/keys", { method: "POST", headers: auth, body: "{}" });
      const noToken = await fetch(base + "/chat/completions", { method: "POST",
        headers: { authorization: "Bearer stranger" }, body: "{}" });
      const models = await fetch(base + "/models", { headers: auth, redirect: "manual" });
      fs.writeFileSync(process.argv[1], JSON.stringify({ ok: ok.status, okBody: await ok.text(), otherModel: otherModel.status,
        denied: denied.status, noToken: noToken.status, redirect: models.status }));
    })();' "$FAKE_PI_LOG.relay"
fi
echo '{"type":"session","version":3}'
echo '{"type":"turn_start"}'
echo '{"type":"message_update","message":{"role":"assistant","content":[{"type":"text","text":"partial"}]}}'
echo '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"'"$FAKE_TEXT"'"}],"stopReason":"'"$FAKE_STOP"'","usage":{"input":120,"output":30}},"toolResults":[]}'
echo '{"type":"agent_end","messages":[]}'
exit $FAKE_PI_EXIT
`;

// A stand-in gateway that records the Authorization header and path of each request.
const UPSTREAM = `
const http = require("http"); const fs = require("fs");
const log = process.argv[2];
const s = http.createServer((q, r) => { q.resume(); q.on("end", () => {
  fs.appendFileSync(log, JSON.stringify({ path: q.url, auth: q.headers.authorization ?? null }) + "\\n");
  if (q.url.endsWith("/models")) { r.writeHead(307, { location: "https://elsewhere.invalid/v1/models" }); r.end(); return; }
  r.writeHead(200, { "content-type": "application/json" }); r.end('{"upstream":true}'); }); });
s.listen(0, "127.0.0.1", () => process.stdout.write(String(s.address().port) + "\\n"));
`;

let dir: string;
let sessionsRoot: string;
let fakePi: string;
let fakeLog: string;
let upstream: ChildProcess | null = null;

function run(args: string[], extraEnv: Record<string, string> = {}, cwd = ROOT) {
  return spawnSync("bash", [SCRIPT, ...args], {
    cwd,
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

const sessionOf = (r: { stdout: string }) => r.stdout.trim().split("\n").pop()!;
const metaOf = (session: string) => JSON.parse(readFileSync(join(session, "meta.json"), "utf8"));

function readAll(path: string): string {
  const out: string[] = [];
  for (const e of readdirSync(path, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push(readFileSync(join(e.parentPath, e.name), "utf8"));
  }
  return out.join("\n");
}

function logs(kind: "args" | "env" | "stdin" | "versionenv"): string[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith(`fake.${kind}.`))
    .map((f) => readFileSync(join(dir, f), "utf8"));
}

async function startUpstream(log: string): Promise<number> {
  writeFileSync(join(dir, "upstream.cjs"), UPSTREAM);
  upstream = spawn(process.execPath, [join(dir, "upstream.cjs"), log], { stdio: ["ignore", "pipe", "inherit"] });
  return await new Promise<number>((resolve) => {
    upstream!.stdout!.once("data", (d: Buffer) => resolve(Number(d.toString().trim())));
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-session-test-"));
  sessionsRoot = join(realpathSync(dir), "sessions");
  fakePi = join(dir, "pi");
  fakeLog = join(dir, "fake");
  writeFileSync(fakePi, fakePiSource(fakeLog));
  chmodSync(fakePi, 0o755);
});

afterEach(() => {
  upstream?.kill();
  upstream = null;
  rmSync(dir, { recursive: true, force: true });
});

describe("scripts/harness-session.sh", { timeout: 30_000 }, () => {
  it("starts a session, records token telemetry, and continues it", () => {
    const start = run(["start", "--model", "qwen4-35b-a3b", "--name", "smoke", "--prompt", "build an island"]);
    expect(start.status, start.stderr).toBe(0);
    const session = sessionOf(start);
    expect(session.startsWith(sessionsRoot)).toBe(true);
    expect(session.endsWith("-qwen4-35b-a3b-smoke")).toBe(true);

    const cont = run(["continue", session, "--prompt", "add a lighthouse"]);
    expect(cont.status, cont.stderr).toBe(0);

    const meta = metaOf(session);
    expect(meta).toMatchObject({ model: "qwen4-35b-a3b", harness_version: "9.9.9-fake", context: 131072 });
    expect(meta.runs).toHaveLength(2);
    expect(meta.runs[0]).toMatchObject({ run: 1, status: "done", exit: 0, turns: 1, prompt_tokens: 120, completion_tokens: 30 });

    const args = logs("args").sort((a, b) => a.length - b.length);
    // The follow-up resumes exactly the history file the first run created.
    expect(args[0]).not.toContain("--session\n");
    expect(meta.pi_session).toMatch(/^--ws--\/fake-\d+\.jsonl$/);
    expect(args[1]).toContain(`--session\n${session}/sessions/${meta.pi_session}\n`);
    expect(readFileSync(join(session, "sessions", meta.pi_session), "utf8")).toBe("turn\nturn\n");
    for (const a of args) {
      expect(a).toMatch(/--provider\nm5\n--model\nqwen4-35b-a3b\n/);
      expect(a).toContain("--no-context-files");
      expect(a).not.toContain("island");
    }
    // The prompt reaches pi on stdin, not argv.
    expect(logs("stdin").sort()).toEqual(["add a lighthouse\n", "build an island\n"]);

    // pi's provider is the run's loopback relay: no gateway URL and no key in the file.
    const models = JSON.parse(readFileSync(join(session, "pi-agent", "models.json"), "utf8"));
    expect(models.providers.m5.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(models.providers.m5.compat.maxTokensField).toBe("max_tokens");
    expect(models.providers.m5.apiKey).not.toBe(KEY);
    expect(JSON.stringify(models)).not.toContain("gateway.invalid");

    // Per-token message_update events are not retained.
    expect(readFileSync(join(session, "runs", "001", "events.ndjson"), "utf8")).not.toContain("message_update");

    const show = run(["show", session]);
    expect(show.status).toBe(0);
    expect(show.stdout).toContain("in=240 out=60");
  });

  it("gives pi no key, no operator variables and no exported functions", () => {
    const start = run(["start", "--prompt", "hello"], { "BASH_FUNC_leakfn%%": "() { echo leaked; }" });
    expect(start.status, start.stderr).toBe(0);
    const session = sessionOf(start);
    const env = logs("env")[0]!;
    expect(env).toContain(`HOME=${session}/home`);
    expect(env).toContain(`PWD=${session}/workspace`);
    expect(env).toContain("KEYSET=\n");
    expect(env).toContain(`CEIL=${session}`);
    expect(env).toContain("LEAK=\n");
    expect(env).toContain("FUNC=\n");
    expect(env).not.toContain(KEY);
    expect(env).not.toContain("operator-secret");
    // The version probe runs under the same clean launcher.
    const versionEnv = logs("versionenv")[0]!;
    expect(versionEnv).not.toContain(KEY);
    expect(versionEnv).not.toContain("operator-secret");
    expect(versionEnv).not.toContain("leakfn");
    expect(readAll(session)).not.toContain(KEY);
  });

  it("relays only allowed gateway routes and adds the key itself", async () => {
    const upstreamLog = join(dir, "upstream.log");
    const port = await startUpstream(upstreamLog);
    writeFileSync(`${fakeLog}.call`, "");
    const start = run(["start", "--prompt", "hello"], { GW: `http://127.0.0.1:${port}/v1` });
    expect(start.status, start.stderr).toBe(0);
    const relay = JSON.parse(readFileSync(`${fakeLog}.relay`, "utf8"));
    // An upstream redirect is refused, so pi can never follow it away from the session's gateway.
    expect(relay).toMatchObject({ ok: 200, okBody: '{"upstream":true}', otherModel: 403, denied: 404, noToken: 401, redirect: 502 });
    const seen = readFileSync(upstreamLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(seen).toEqual([
      { path: "/v1/chat/completions", auth: `Bearer ${KEY}` },
      { path: "/v1/models", auth: `Bearer ${KEY}` },
    ]);
    expect(readAll(sessionOf(start))).not.toContain(KEY);
  });

  it("long profile: needs a done criterion, appends it to every prompt, and checks the DONE: answer", () => {
    expect(run(["start", "--profile", "long", "--prompt", "hello"]).status).not.toBe(0);
    expect(run(["start", "--done", "tests pass", "--prompt", "hello"]).status).not.toBe(0);
    expect(run(["start", "--profile", "short", "--done", "x", "--prompt", "hello"]).status).not.toBe(0);
    writeFileSync(`${fakeLog}.text`, "DONE: ran npm test, all green");
    const start = run(["start", "--profile", "long", "--done", "npm test passes", "--prompt", "build it"]);
    expect(start.status, start.stderr).toBe(0);
    const session = sessionOf(start);
    expect(metaOf(session)).toMatchObject({ profile: "long", done_criterion: "npm test passes", cap_s: 43200, max_turns: 600 });
    expect(metaOf(session).runs[0]).toMatchObject({ status: "done" });
    const prompt = readFileSync(join(session, "runs", "001", "prompt.md"), "utf8");
    expect(prompt).toContain("build it");
    expect(prompt).toContain("Done criterion for this task: npm test passes");
    writeFileSync(`${fakeLog}.text`, "BLOCKED: no network");
    const blocked = run(["continue", session, "--prompt", "go on"]);
    expect(blocked.status).not.toBe(0);
    expect(metaOf(session).runs[1]).toMatchObject({ status: "blocked" });
    expect(readFileSync(join(session, "runs", "002", "prompt.md"), "utf8")).toContain("npm test passes");
    writeFileSync(`${fakeLog}.text`, "I think it is fine");
    expect(run(["continue", session, "--prompt", "again"]).status).not.toBe(0);
    expect(metaOf(session).runs[2]).toMatchObject({ status: "unverified" });
  });

  it("refuses model calls beyond --max-turns before they reach the gateway", async () => {
    const upstreamLog = join(dir, "upstream.log");
    const port = await startUpstream(upstreamLog);
    writeFileSync(`${fakeLog}.turns`, "5\n");
    const start = run(["start", "--max-turns", "3", "--prompt", "loop"], { GW: `http://127.0.0.1:${port}/v1` });
    expect(start.status).not.toBe(0);
    const session = sessionOf(start);
    expect(JSON.parse(readFileSync(`${fakeLog}.calls`, "utf8"))).toEqual([200, 200, 200, 429, 429]);
    expect(readFileSync(upstreamLog, "utf8").trim().split("\n")).toHaveLength(3);
    expect(metaOf(session).runs[0]).toMatchObject({ status: "turn-cap" });
    expect(metaOf(session)).toMatchObject({ max_turns: 3, cap_s: 3600 });
  });

  it("does not cap a run that finishes on its last allowed model call", async () => {
    const port = await startUpstream(join(dir, "upstream.log"));
    writeFileSync(`${fakeLog}.turns`, "1\n");
    const start = run(["start", "--max-turns", "1", "--prompt", "once"], { GW: `http://127.0.0.1:${port}/v1` });
    expect(start.status, start.stderr).toBe(0);
    expect(metaOf(sessionOf(start)).runs[0]).toMatchObject({ status: "done" });
  });

  it("records a run interrupted by a signal before releasing the lock", async () => {
    writeFileSync(`${fakeLog}.sleep`, "");
    const child = spawn("bash", [SCRIPT, "start", "--prompt", "long"], { cwd: ROOT,
      env: { PATH: process.env["PATH"] ?? "", HOME: dir, GW_KEY: KEY, GW: "https://gateway.invalid/v1",
        HARNESS_SESSION_ROOT: sessionsRoot, PI_BIN: fakePi } });
    let out = "";
    child.stdout!.on("data", (d: Buffer) => { out += d.toString(); });
    for (let i = 0; i < 100 && !readdirSync(dir).some((f) => f.startsWith("fake.stdin.")); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 300));
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    const session = out.trim().split("\n").pop()!;
    expect(metaOf(session).runs).toEqual([expect.objectContaining({ run: 1, status: "interrupted", exit: 143 })]);
  });

  it("refuses a model whose spec is not a chat model", () => {
    const r = run(["start", "--model", "clef-flash", "--prompt", "hi"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("api: systemone");
  });

  it("records a failing pi run as an error and exits non-zero", () => {
    writeFileSync(`${fakeLog}.exit`, "3\n");
    const start = run(["start", "--prompt", "hello"]);
    expect(start.status).not.toBe(0);
    expect(metaOf(sessionOf(start)).runs[0]).toMatchObject({ status: "error", exit: 3 });
  });

  it("treats a zero exit after an errored turn as turn-error, not done", () => {
    writeFileSync(`${fakeLog}.stop`, "error\n");
    const start = run(["start", "--prompt", "hello"]);
    expect(start.status).not.toBe(0);
    expect(metaOf(sessionOf(start)).runs[0]).toMatchObject({ status: "turn-error", exit: 0, last_stop_reason: "error" });
  });

  it("does not count a truncated or missing final turn as done", () => {
    writeFileSync(`${fakeLog}.stop`, "length\n");
    const truncated = run(["start", "--prompt", "hello"]);
    expect(truncated.status).not.toBe(0);
    expect(metaOf(sessionOf(truncated)).runs[0]).toMatchObject({ status: "truncated", exit: 0 });
    rmSync(`${fakeLog}.stop`);
    writeFileSync(`${fakeLog}.nostream`, "");
    const silent = run(["start", "--prompt", "hello"]);
    expect(silent.status).not.toBe(0);
    expect(metaOf(sessionOf(silent)).runs[0]).toMatchObject({ status: "no-turn", exit: 0 });
  });

  it("treats a final tool-use turn as unfinished and allocates distinct same-second sessions", () => {
    writeFileSync(`${fakeLog}.stop`, "toolUse\n");
    const a = run(["start", "--prompt", "hello"]);
    const b = run(["start", "--prompt", "hello"]);
    expect(metaOf(sessionOf(a)).runs[0]).toMatchObject({ status: "unfinished", exit: 0 });
    expect(sessionOf(a)).not.toBe(sessionOf(b));
    expect(metaOf(sessionOf(b)).runs).toHaveLength(1);
  });

  it("stops pi before releasing the lock when the runner is signalled", async () => {
    writeFileSync(`${fakeLog}.sleep`, "");
    const child = spawn("bash", [SCRIPT, "start", "--prompt", "hello"], {
      cwd: ROOT,
      env: { PATH: process.env["PATH"] ?? "", HOME: dir, GW_KEY: KEY, GW: "https://gateway.invalid/v1",
        HARNESS_SESSION_ROOT: sessionsRoot, PI_BIN: fakePi },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout!.on("data", (d: Buffer) => { out += d.toString(); });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    let pidFile = "";
    for (let i = 0; i < 100 && !pidFile; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const session = out.trim().split("\n").pop();
      if (session && existsSync(join(session, "runs", "001", "pi.pid"))) pidFile = join(session, "runs", "001", "pi.pid");
    }
    expect(pidFile).not.toBe("");
    await new Promise((r) => setTimeout(r, 300));
    const piPid = Number(readFileSync(pidFile, "utf8").trim());
    child.kill("SIGTERM");
    expect(await exited).toBe(143);
    const session = out.trim().split("\n").pop()!;
    expect(existsSync(join(session, ".lock"))).toBe(false);
    expect(() => process.kill(piPid, 0)).toThrow();
  }, 20000);

  it("adopts the history of an interrupted first run when it is unambiguous", () => {
    const session = sessionOf(run(["start", "--prompt", "hello"]));
    const meta = metaOf(session);
    writeFileSync(join(session, "meta.json"), JSON.stringify({ ...meta, pi_session: null }));
    const r = run(["continue", session, "--prompt", "again"]);
    expect(r.status, r.stderr).toBe(0);
    expect(metaOf(session).pi_session).toBe(meta.pi_session);
  });

  it("sizes output and compaction budgets to the context window", () => {
    const small = run(["start", "--model", "no-such-model", "--context", "8192", "--prompt", "hello"]);
    expect(small.status, small.stderr).toBe(0);
    const session = sessionOf(small);
    expect(metaOf(session).max_tokens).toBe(2048);
    const settings = JSON.parse(readFileSync(join(session, "pi-agent", "settings.json"), "utf8"));
    expect(settings.compaction).toEqual({ enabled: true, reserveTokens: 2048, keepRecentTokens: 2048 });
    const tooBig = run(["start", "--model", "no-such-model", "--context", "8192", "--max-tokens", "4096", "--prompt", "x"]);
    expect(tooBig.status).toBe(2);
    expect(tooBig.stderr).toContain("quarter");
  });

  it("binds a session to the gateway it started with", () => {
    const start = run(["start", "--prompt", "hello"]);
    const r = run(["continue", sessionOf(start), "--prompt", "again"], { GW: "https://other.invalid/v1" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("refusing to continue");
    expect(r.stderr).not.toContain("other.invalid");
    expect(logs("args")).toHaveLength(1);
  });

  it("refuses to continue without the saved pi history", () => {
    const session = sessionOf(run(["start", "--prompt", "hello"]));
    rmSync(join(session, "sessions"), { recursive: true, force: true });
    const r = run(["continue", session, "--prompt", "again"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("no saved pi history");
    expect(logs("args")).toHaveLength(1);
  });

  it("rejects a gateway URL carrying credentials without echoing it", () => {
    const r = run(["start", "--prompt", "x"], { GW: "https://user:s3cret@gateway.invalid/v1?k=v" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("plain gateway");
    expect(r.stderr).not.toContain("s3cret");
  });

  it("takes the context window from the model's spec and requires it otherwise", () => {
    const inkling = run(["start", "--model", "inkling-2-mini", "--prompt", "hello"]);
    expect(inkling.status, inkling.stderr).toBe(0);
    expect(metaOf(sessionOf(inkling)).context).toBe(65536);
    const unknown = run(["start", "--model", "no-such-model", "--prompt", "hello"]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("--context");
    const explicit = run(["start", "--model", "no-such-model", "--context", "8192", "--prompt", "hello"]);
    expect(explicit.status, explicit.stderr).toBe(0);
    // A multi-slot server gives each request one slot's share of -c (INFER-627: 147456 / 4).
    const swarm = run(["start", "--model", "qwen4-35b-a3b-q8-swarm", "--prompt", "hello"]);
    expect(swarm.status, swarm.stderr).toBe(0);
    expect(metaOf(sessionOf(swarm)).context).toBe(36864);
  });

  it("allocates run ids above every recorded and retained run", () => {
    const session = sessionOf(run(["start", "--prompt", "one"]));
    expect(run(["continue", session, "--prompt", "two"]).status).toBe(0);
    rmSync(join(session, "runs", "002"), { recursive: true });
    expect(run(["continue", session, "--prompt", "three"]).status).toBe(0);
    expect(metaOf(session).runs.map((r: { run: number }) => r.run)).toEqual([1, 2, 3]);
    expect(existsSync(join(session, "runs", "003"))).toBe(true);
  });

  it("refuses a session root inside the checkout without creating it", () => {
    const fixture = mkdtempSync(join(ROOT, ".harness-session-test-"));
    try {
      const root = join(fixture, "root");
      const r = run(["start", "--prompt", "hello"], { HARNESS_SESSION_ROOT: root });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("is inside");
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("refuses to continue when the workspace now points into the checkout", () => {
    const start = run(["start", "--prompt", "hello"]);
    expect(start.status, start.stderr).toBe(0);
    const session = sessionOf(start);
    const fixture = mkdtempSync(join(ROOT, ".harness-session-test-"));
    try {
      rmSync(join(session, "workspace"), { recursive: true, force: true });
      symlinkSync(fixture, join(session, "workspace"));
      const r = run(["continue", session, "--prompt", "again"]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("workspace");
      expect(logs("args")).toHaveLength(1);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("refuses a second run while the session is locked", () => {
    const session = sessionOf(run(["start", "--prompt", "hello"]));
    cpSync(join(session, "home"), join(session, ".lock"), { recursive: true });
    const r = run(["continue", session, "--prompt", "again"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(".lock");
  });

  it("resolves a relative PI_BIN before changing into the workspace", () => {
    const r = run(["start", "--prompt", "hello"], { PI_BIN: "./pi" }, dir);
    expect(r.status, r.stderr).toBe(0);
  });

  it("refuses to start without a key, a gateway, or a prompt, or with a bad model id", () => {
    expect(run(["start", "--prompt", "x"], { GW_KEY: "" }).stderr).toContain("GW_KEY");
    expect(run(["start", "--prompt", "x"], { GW: "" }).stderr).toContain("set GW");
    expect(run(["start", "--prompt", "x"], { GW: "http://gateway.invalid/v1" }).stderr).toContain("loopback");
    expect(run(["start"]).stderr).toContain("--prompt");
    expect(run(["start", "--model", "a b", "--prompt", "x"]).stderr).toContain("invalid model");
  });
});
