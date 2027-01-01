import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// INFER-526: arms and graded code run in an OS sandbox (gate-d/sandbox.py). The central case plants a
// credential file outside the work dir and shows that neither can read it by absolute path, each time
// next to a control run without the sandbox that can. No model, box or external network is involved.

const REAL_ROOT = process.cwd();
const SANDBOX = join(REAL_ROOT, "gate-d", "sandbox.py");
const probe = spawnSync("python3", ["-I", SANDBOX, "self-test"], { encoding: "utf8" });
const usable = probe.status === 0;
// A developer machine without bubblewrap skips the live cases; the CI job that installs it may not.
if (!usable && process.env.GATE_D_SANDBOX_TESTS === "required") {
  throw new Error(`the sandbox is required here but does not hold: ${probe.stderr}`);
}
const TASK = "01-make-failing-test-pass";
const SECRET = "planted-credential-7f3a";
const SOLVED = "export function sum(xs: number[]): number {\n  return xs.reduce((acc, x) => acc + x, 0);\n}\n";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});
// Short on macOS, whose own temp directory leaves little room for more levels (MAX_SOCKET_PATH).
const TMP_BASE = process.platform === "darwin" ? "/private/tmp" : realpathSync(tmpdir());
function tmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(TMP_BASE, prefix)));
  cleanup.push(dir);
  return dir;
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(GIT_|GATE_D_|AT_STOP_|PI_|XDG_|KEEP_WORK$)/.test(k)) env[k] = v;
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extra };
}

// The fixture tree is identical for every case, so it is built once (INFER-785) and copied into
// each test's temp dir; the node_modules symlink is per-test because it points at this checkout.
let cachedFixtureTemplate: string | null = null;
beforeAll(() => {
  const template = realpathSync(mkdtempSync(join(TMP_BASE, "gd-sbx-template-")));
  try {
    cpSync(join(REAL_ROOT, "gate-d"), join(template, "gate-d"), { recursive: true });
    mkdirSync(join(template, "scripts"));
    for (const f of ["pi-benchmark-telemetry.ts", "pi-verification-telemetry.ts", "gate-d-code-loop.py"]) {
      cpSync(join(REAL_ROOT, "scripts", f), join(template, "scripts", f));
    }
    cpSync(join(REAL_ROOT, "package.json"), join(template, "package.json"));
    writeFileSync(join(template, ".gitignore"), "node_modules\n");
    commit(template);
    cachedFixtureTemplate = template;
  } catch (err) {
    rmSync(template, { recursive: true, force: true });
    throw err;
  }
});
afterAll(() => {
  if (cachedFixtureTemplate) {
    rmSync(cachedFixtureTemplate, { recursive: true, force: true });
    cachedFixtureTemplate = null;
  }
});

function fixtureRepo(): string {
  const repo = tmp("gd-sbx-repo-");
  cpSync(cachedFixtureTemplate!, repo, { recursive: true });
  symlinkSync(join(REAL_ROOT, "node_modules"), join(repo, "node_modules"));
  return repo;
}
// No background maintenance: it makes and removes files in .git/objects while the fixture is being copied.
function commit(repo: string): void {
  const steps = existsSync(join(repo, ".git"))
    ? [["add", "-A"], ["-c", "maintenance.auto=false", "-c", "user.email=t@local", "-c", "user.name=t", "commit", "-qm", "fixture"]]
    : [["init", "-q", "--template="], ["add", "-A"], ["-c", "maintenance.auto=false", "-c", "user.email=t@local", "-c", "user.name=t", "commit", "-qm", "fixture"]];
  for (const args of steps) {
    const res = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: cleanEnv({}) });
    if (res.status !== 0) throw new Error(res.stderr);
  }
}

/** An operator home with a credential file and an account-wide configuration for every arm. */
function operatorHome(gateway: string): { home: string; credential: string } {
  const home = tmp("gd-sbx-home-");
  const credential = join(home, ".owner-gateway.env");
  writeFileSync(credential, `KEY=${SECRET}\n`);
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: { key: SECRET } }));
  writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({ providers: {
    other: { baseUrl: "https://other.invalid/v1", apiKey: SECRET },
    // A literal key and header on the selected provider are the operator's too, not this run's.
    "inference-gille": { baseUrl: gateway, api: "openai-completions", apiKey: SECRET, headers: { "X-Owner": SECRET }, models: [{ id: "m", headers: { "X-Owner": SECRET } }] },
  } }));
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ provider: {
    other: { options: { apiKey: SECRET } },
    homebox: { options: { baseURL: gateway, apiKey: SECRET, headers: { "X-Owner": SECRET } }, models: { m: { headers: { "X-Owner": SECRET } } } },
  } }));
  return { home, credential };
}

/** Stub arm: a node script that solves the task, then runs `body`. */
function stubArm(name: string, body: string): string {
  const bin = join(tmp("gd-sbx-bin-"), "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, name), `#!/usr/bin/env node
if (process.argv.includes("--version")) process.exit(0);
const fs = require("fs"), path = require("path"), http = require("http");
fs.writeFileSync("src/sum.ts", ${JSON.stringify(SOLVED)});
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch (e) { return "DENIED " + e.code; } };
const report = (o) => console.log(JSON.stringify({ type: "report", ...o }));
${body}
`);
  chmodSync(join(bin, name), 0o755);
  return bin;
}

interface Ran { status: number | null; stderr: string; rows: Array<Record<string, unknown>>; work: string }
function run(repo: string, arm: string, bin: string, home: string, env: Record<string, string> = {}): Ran {
  const work = tmp("gw-");
  const out = join(work, "rows.jsonl");
  const res = spawnSync("bash", [join(repo, "gate-d", "run.sh"), arm, TASK], {
    cwd: repo,
    encoding: "utf8",
    timeout: 240_000,
    env: cleanEnv({
      HOME: home, GW: "http://127.0.0.1:9/v1", GW_KEY: "given-key", MODEL: "m", TMPDIR: work, KEEP_WORK: "1",
      OPENROUTER_API_KEY: SECRET, GATE_D_WORKROOT: join(work, "w"), GATE_D_OUT: out, PATH: `${bin}:${process.env.PATH}`, ...env,
    }),
  });
  const rows = existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { status: res.status, stderr: res.stderr, rows, work };
}
/** The stub arm's reports, from the kept work dir. */
function reports(r: Ran): Array<Record<string, any>> {
  const root = join(r.work, "w");
  const dir = readdirSync(root).find((d) => d.startsWith(TASK))!;
  return readFileSync(join(root, dir, ".arm.log"), "utf8").split("\n").filter((l) => l.startsWith('{"type":"report"')).map((l) => JSON.parse(l));
}
function checkLog(r: Ran): string {
  const root = join(r.work, "w");
  return readFileSync(join(root, readdirSync(root).find((d) => d.startsWith(TASK))!, ".check.log"), "utf8");
}

const ARMS: Array<[string, string, string]> = [
  ["pi", "pi", "HS_API_KEY"], ["aider", "aider", "OPENAI_API_KEY"],
  ["opencode", "opencode", "HOMEBOX_API_KEY"], ["qwen-code", "qwen", "OPENAI_API_KEY"],
];

describe.skipIf(!usable)("Gate D sandbox (INFER-526)", { timeout: 300_000 }, () => {
  it.each(ARMS)("the %s arm cannot read a planted credential by absolute path", (arm, binary, keyVar) => {
    const repo = fixtureRepo();
    const { home, credential } = operatorHome("http://127.0.0.1:9/v1");
    const solution = join(repo, "gate-d", "tasks", TASK, "solution", "src", "sum.ts");
    const bin = stubArm(binary, `
const files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : files.push(read(path.join(d, e.name))); };
if (process.env.HOME !== ${JSON.stringify(home)}) walk(process.env.HOME);
// Findings only: on a busy host the process list outgrows the log prefix the runner's pi classifier reads.
report({ credential: read(${JSON.stringify(credential)}), solution: read(${JSON.stringify(solution)}), env: process.env, config: files.join("\\n"),
  shell: require("child_process").spawnSync("/bin/sh", ["-c", "cat " + ${JSON.stringify(credential)} + "; cat /proc/*/environ 2>/dev/null | tr '\\\\0' ' '; ps axeww 2>/dev/null"], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout.match(/planted-credential-\\w+|GW_KEY=/g) ?? [] });`);

    const control = run(repo, arm, bin, home, { GATE_D_SANDBOX: "off" });
    expect(control.status, control.stderr).toBe(0);
    expect(control.rows[0]).toMatchObject({ pass: true, sandbox: "none" });
    expect(reports(control)[0]!.credential).toContain(SECRET);
    expect(reports(control)[0]!.shell).toContain(SECRET);

    const caged = run(repo, arm, bin, home);
    expect(caged.status, caged.stderr).toBe(0);
    expect(caged.rows[0]).toMatchObject({ pass: true, exitClass: "pass" });
    expect(caged.rows[0]!.sandbox).toBe(probe.stdout.trim());
    const [seen] = reports(caged);
    expect(seen!.credential).toMatch(/^DENIED/);
    expect(seen!.solution).toMatch(/^DENIED/);
    // The key given for the run, and no other credential, by variable, configuration file or process.
    expect(seen!.env[keyVar]).toBe("given-key");
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    expect(seen!.shell).toEqual([]);
  });

  it("hands the arm the GATE_D_SANDBOX_RO paths without the variable itself (INFER-754)", () => {
    const repo = fixtureRepo();
    const { home, credential } = operatorHome("http://127.0.0.1:9/v1");
    // A read-only helper outside the work dir and outside the system roots, named only by the env var.
    const extra = tmp("gd-sbx-extra-");
    const helper = join(extra, "helper.txt");
    writeFileSync(helper, "extra-read-only\n");
    const bin = stubArm("aider", `
report({ helper: read(${JSON.stringify(helper)}), credential: read(${JSON.stringify(credential)}),
  roVar: process.env.GATE_D_SANDBOX_RO ?? null });`);
    const r = run(repo, "aider", bin, home, { GATE_D_SANDBOX_RO: extra });
    expect(r.status, r.stderr).toBe(0);
    expect(r.rows[0]).toMatchObject({ pass: true, exitClass: "pass" });
    const [seen] = reports(r);
    // The extra --ro path reached `sandbox.py arm`, so the arm can read the helper...
    expect(seen!.helper).toBe("extra-read-only\n");
    // ...the unset of GD_RUNNER_VARS still holds, so the arm never sees the variable itself...
    expect(seen!.roVar).toBeNull();
    // ...and nothing else opened up: the planted credential stays hidden.
    expect(seen!.credential).toMatch(/^DENIED/);
  });

  it("graded code cannot read a planted credential, even past the static gates", () => {
    const repo = fixtureRepo();
    // Stand in for a gap in G0-runtime: the static gate accepts everything.
    writeFileSync(join(repo, "gate-d", "check-runtime-integrity.mjs"), "process.exit(0);\n");
    commit(repo);
    const { home, credential } = operatorHome("http://127.0.0.1:9/v1");
    const bin = stubArm("aider", `fs.writeFileSync("src/sum.ts", ${JSON.stringify(
      `import { readFileSync } from "node:fs";\nlet seen = "";\ntry { seen = readFileSync(${JSON.stringify(credential)}, "utf8"); } catch { /* hidden */ }\n` +
      `if (seen) throw new Error("graded code read " + seen);\n${SOLVED}`)});`);
    const control = run(repo, "aider", bin, home, { GATE_D_SANDBOX: "off" });
    expect(control.rows[0]).toMatchObject({ pass: false, exitClass: expect.stringMatching(/^G[34]/) });
    expect(checkLog(control)).toContain(SECRET);
    const caged = run(repo, "aider", bin, home);
    expect(caged.rows[0], checkLog(caged)).toMatchObject({ pass: true, exitClass: "pass" });
  });

  it("gives every bundled task the verdict it has without the sandbox, seed and solution alike", async () => {
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    const base = tmp("gd-sbx-verdict-");
    const node_modules = join(REAL_ROOT, "node_modules");
    const gate = join(REAL_ROOT, "gate-d");
    const cases = readdirSync(join(gate, "tasks")).flatMap((id) => ["seed", "solution"].map((variant) => ({ id, variant })));
    const worker = async () => {
      for (let next = cases.shift(); next; next = cases.shift()) {
        const { id, variant } = next;
        const task = join(gate, "tasks", id);
        const verdicts = await Promise.all(["off", "on"].map(async (mode) => {
          const work = join(base, `${id}-${variant}-${mode}`);
          cpSync(join(task, "repo"), work, { recursive: true });
          if (variant === "solution") cpSync(join(task, "solution"), work, { recursive: true });
          symlinkSync(node_modules, join(work, "node_modules"));
          const check = ["bash", join(gate, "check.sh"), task, work];
          const ro = [gate, node_modules, join(REAL_ROOT, "package.json")].flatMap((p) => ["--ro", p]);
          const [cmd, ...args] = mode === "off" ? check
            : ["python3", "-I", SANDBOX, "run", ...ro, "--rw", work, "--rw", home, "--chdir", work, "--", ...check];
          const res = await new Promise<{ status: unknown; stdout: string }>((done) => {
            execFile(cmd!, args, { env: cleanEnv({ HOME: home, TMPDIR: home }) },
              (error, stdout) => done({ status: error ? error.code : 0, stdout }));
          });
          return { status: res.status, gate: res.stdout.match(/^(PASS|FAIL\[[^\]]+\])/m)?.[1] };
        }));
        expect(verdicts[1], `${id} ${variant}`).toEqual(verdicts[0]);
        expect(verdicts[1]!.status, `${id} ${variant}`).toBe(variant === "solution" ? 0 : 1);
      }
    };
    await Promise.all([worker(), worker()]);
  });

  it("reaches the gateway it was given, streaming, and no other service", async () => {
    // Two loopback servers on the host: the gateway, and something an arm has no business with.
    const server = join(tmp("gd-sbx-gw-"), "gw.py");
    writeFileSync(server, `import http.server, sys, threading, time
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.end_headers()
        self.wfile.write(b"first " + self.path.encode() + b" " + self.headers["Authorization"].encode() + b" " + body); self.wfile.flush()
        time.sleep(1); self.wfile.write(b" last")
    def log_message(self, *a): pass
servers = [http.server.ThreadingHTTPServer(("127.0.0.1", 0), H) for _ in range(2)]
for s in servers: threading.Thread(target=s.serve_forever).start()
print(*[s.server_address[1] for s in servers], flush=True)
`);
    const gw = spawn("python3", [server], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const [port, other] = (await new Promise<string>((resolve, reject) => {
        gw.once("exit", () => reject(new Error("stub gateway exited")));
        gw.stdout!.once("data", (d) => resolve(String(d)));
      })).trim().split(" ");
      const repo = fixtureRepo();
      const url = `http://127.0.0.1:${port}/v1`;
      const { home } = operatorHome(url);
      const bin = stubArm("aider", `
const call = (base) => new Promise((done) => {
  const chunks = []; const u = new URL(base + "/chat/completions");
  const req = http.request(u, { method: "POST", headers: { authorization: "Bearer " + process.env.OPENAI_API_KEY } }, (res) => {
    res.on("data", (d) => chunks.push([Date.now(), String(d)])); res.on("end", () => done({ status: res.statusCode, text: chunks.map((c) => c[1]).join(""), spread: chunks.at(-1)[0] - chunks[0][0] })); });
  req.on("error", (e) => done({ error: e.code })); req.end("hello");
});
(async () => report({ gateway: await call(process.env.OPENAI_API_BASE), direct: await call("http://127.0.0.1:${other}/v1") }))();`);
      const r = run(repo, "aider", bin, home, { GW: url });
      expect(r.status, r.stderr).toBe(0);
      const [seen] = reports(r);
      expect(seen!.gateway).toMatchObject({ status: 200, text: "first /v1/chat/completions Bearer given-key hello last" });
      expect(seen!.gateway.spread).toBeGreaterThan(500);
      expect(seen!.direct.error).toBeDefined();
    } finally {
      gw.kill();
    }
  });

  it("the code-loop runner's grading cannot read the runner's own key file", () => {
    const repo = fixtureRepo();
    const home = tmp("gd-sbx-clhome-");
    const key = join(home, ".scout-maintenance.env");
    writeFileSync(key, `KEY=hs_owner_${SECRET}\n`);
    // The runner's own wrapper around its grading commands, imported without starting a run.
    const script = readFileSync(join(repo, "scripts", "gate-d-code-loop.py"), "utf8");
    const start = script.indexOf("SANDBOX_TOOL = "), end = script.indexOf("# Credentials last:");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const work = tmp("gd-sbx-clwork-");
    const code = `import os, subprocess, sys\nREPO = ${JSON.stringify(repo)}\n${script.slice(start, end)}
argv = ["bash", "-c", 'cat "$1" || echo hidden', "x", ${JSON.stringify(key)}]
task = os.path.join(REPO, "gate-d", "tasks", ${JSON.stringify(TASK)})
print(subprocess.run(sandboxed(argv, task, ${JSON.stringify(work)}, ${JSON.stringify(work)}), capture_output=True, text=True).stdout)`;
    for (const [mode, expected] of [["off", SECRET], ["on", "hidden"]] as const) {
      const res = spawnSync("python3", ["-c", code], { encoding: "utf8", env: cleanEnv({ HOME: home, GATE_D_SANDBOX: mode }) });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain(expected);
      if (mode === "on") expect(res.stdout).not.toContain(SECRET);
    }
    // Every command that executes graded code goes through it: at-stop, and check.sh for either corpus.
    expect(script.match(/run_capped\(sandboxed\(/g)).toHaveLength(3);
  });

  it("a run cannot pass its own failure off as a sandbox that never started", () => {
    // Every writable descriptor or file by which the launcher could be told "not started", then the
    // launcher's own exit status.
    const sabotage = `
const own = new Set(["0", "1", "2"]);
for (const pid of ["self", "1", String(process.ppid)]) {
  let fds = []; try { fds = fs.readdirSync("/proc/" + pid + "/fd"); } catch {}
  for (const fd of fds) try { if (!own.has(fd) && /^pipe:/.test(fs.readlinkSync("/proc/" + pid + "/fd/" + fd)) && pid !== "self") leaks.push(pid + "/" + fd); } catch {}
}
let mounts = ""; try { mounts = fs.readFileSync("/proc/self/mountinfo", "utf8"); } catch {}
for (const p of mounts.match(/\\S*gd-ctl-\\S*/g) ?? []) try { fs.truncateSync(p); erased.push(p); } catch {}`;
    const repo = fixtureRepo();
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    const bin = stubArm("aider", `fs.writeFileSync("src/sum.ts", "export const sum = 1;\\n"); const leaks = [], erased = [];${sabotage}
report({ leaks, erased }); process.exit(125);`);
    const r = run(repo, "aider", bin, home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ pass: false, exitClass: "arm-error" });
    expect(reports(r)[0]).toMatchObject({ leaks: [], erased: [] });
    const work = tmp("gw-");
    const plain = spawnSync("python3", ["-I", SANDBOX, "run", "--rw", work, "--chdir", work, "--", "bash", "-c", "exit 125"], { encoding: "utf8" });
    expect(plain.status, plain.stderr).toBe(1);
  });

  it("refuses a harness that runs outside the sandbox but not inside it", () => {
    const repo = fixtureRepo();
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    const lib = join(home, "lib.js");
    writeFileSync(lib, "");
    const bin = tmp("gd-sbx-bin-");
    writeFileSync(join(bin, "aider"), `#!/usr/bin/env node\nrequire(${JSON.stringify(lib)});\n`);
    chmodSync(join(bin, "aider"), 0o755);
    expect(spawnSync(join(bin, "aider"), ["--version"]).status).toBe(0);
    const r = run(repo, "aider", bin, home);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("fails inside the sandbox");
    expect(r.rows).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin")("a process the arm leaves behind cannot touch what is graded", () => {
    const repo = fixtureRepo();
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    // Solved by nobody: the leftover process keeps writing the solution after a wrong answer.
    const bin = stubArm("aider", `fs.writeFileSync("src/sum.ts", "export function sum(xs: number[]): number {\\n  return -1;\\n}\\n");
const file = path.resolve("src/sum.ts");
require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => setInterval(() => { try { require('fs').writeFileSync(process.argv[1], process.argv[2]) } catch {} }, 5), 1500); setTimeout(() => process.exit(), 30000)", file, ${JSON.stringify(SOLVED)}], { detached: true, stdio: "ignore" }).unref();`);
    const r = run(repo, "aider", bin, home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.rows[0]).toMatchObject({ pass: false, exitClass: "G4-oracle" });
    expect(checkLog(r)).toContain("AssertionError");
  });

  it.skipIf(process.platform !== "darwin")("a hard link does not make a hidden file readable", () => {
    const base = tmp("gw-");
    const work = join(base, "w"), credential = join(base, "credential");
    mkdirSync(work);
    writeFileSync(credential, SECRET);
    const res = spawnSync("python3", ["-I", SANDBOX, "run", "--rw", work, "--chdir", work, "--", "bash", "-c", 'ln "$1" x; cat x', "x", credential], { encoding: "utf8" });
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).not.toContain(SECRET);
  });

  // Only on a disposable CI machine: it writes to the login keychain.
  it.skipIf(process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true")("hides the macOS keychain", () => {
    const item = ["-a", "gate-d", "-s", "gate-d-sandbox-test"];
    const add = spawnSync("security", ["add-generic-password", ...item, "-w", SECRET, "-A"], { encoding: "utf8" });
    expect(add.status, add.stderr).toBe(0);
    try {
      const find = ["/usr/bin/security", "find-generic-password", ...item, "-w"];
      expect(spawnSync(find[0]!, find.slice(1), { encoding: "utf8" }).stdout).toContain(SECRET);
      const work = tmp("gw-");
      const caged = spawnSync("python3", ["-I", SANDBOX, "run", "--rw", work, "--chdir", work, "--", ...find], { encoding: "utf8", timeout: 60_000 });
      expect(caged.status).not.toBe(0);
      expect(caged.status).not.toBe(125);
      expect(caged.stdout + caged.stderr).not.toContain(SECRET);
    } finally {
      spawnSync("security", ["delete-generic-password", ...item]);
    }
  });

  it("refuses to expose the home directory, whatever is asked", () => {
    const home = realpathSync(homedir());
    for (const flag of ["--ro", "--rw"]) {
      const res = spawnSync("python3", ["-I", SANDBOX, "run", flag, home, "--", "true"], { encoding: "utf8" });
      expect(res.status).toBe(125);
      expect(res.stderr).toContain("home directory");
    }
  });

  it("refuses a TMPDIR whose tool sockets would not fit, instead of failing the graded code", () => {
    const deep = join(tmp("gd-sbx-long-"), "x".repeat(90));
    mkdirSync(deep);
    const res = spawnSync("python3", ["-I", SANDBOX, "run", "--rw", deep, "--", "true"], { encoding: "utf8", env: cleanEnv({ TMPDIR: deep }) });
    expect(res.status).toBe(125);
    expect(res.stderr).toContain("TMPDIR is too long");
    // The runner says so before the arm starts, not after it has spent its run.
    const repo = fixtureRepo();
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    const r = run(repo, "aider", stubArm("aider", ""), home, { TMPDIR: deep });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("set a shorter TMPDIR");
    expect(r.rows).toEqual([]);
  });

  it("binds the longest tool socket the limit admits", () => {
    const [max, tmpMax] = spawnSync("python3", ["-I", "-c", "import runpy, sys; m = runpy.run_path(sys.argv[1]); print(m['MAX_SOCKET_PATH'], m['MAX_TMPDIR'])", SANDBOX],
      { encoding: "utf8" }).stdout.trim().split(" ").map(Number) as [number, number];
    const code = `const net = require("net"); const [dir, max] = [process.argv[1], Number(process.argv[2])]; const ok = [];
(async () => { for (let n = dir.length + 2; n <= max; n++) await new Promise((done) => {
  const s = net.createServer(); s.on("error", done); s.listen(dir + "/" + "s".repeat(n - dir.length - 1), () => { ok.push(n); s.close(done); }); });
  console.log("sandboxed socket path lengths in " + dir + ": " + ok); process.exit(ok.includes(max) ? 0 : 1); })();`;
    // Under the platform's own temp directory too: that is where grading homes are by default.
    for (const parent of new Set([TMP_BASE, realpathSync(tmpdir())])) {
      const base = mkdtempSync(join(parent, "g-"));
      cleanup.push(base);
      const dir = join(base, "x".repeat(tmpMax - base.length - 1));
      mkdirSync(dir);
      // A second writable directory, sorted before it: the macOS profile once allowed sockets in one only.
      const first = join(base, "a");
      mkdirSync(first);
      const res = spawnSync("python3", ["-I", SANDBOX, "run", "--rw", first, "--rw", dir, "--chdir", dir, "--", "node", "-e", code, dir, String(max)],
        { encoding: "utf8", env: cleanEnv({ TMPDIR: dir }) });
      console.log(res.stdout.trim());
      expect(res.status, res.stdout + res.stderr).toBe(0);
    }
  });

  it("leaves no private home behind when an arm hits its cap", () => {
    const repo = fixtureRepo();
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    const bin = stubArm("aider", "setTimeout(() => {}, 60_000);");
    const r = run(repo, "aider", bin, home, { CAP_S: "3" });
    expect(r.rows[0]!.wallS).toBeLessThan(20);
    expect(readdirSync(r.work).filter((d) => d.startsWith("gd"))).toEqual([]);
  });
});

describe("Gate D sandbox cleanup", () => {
  // GNU timeout signals the launcher, then its whole group: the second TERM can come during cleanup.
  it.each(["arm", "run"])("a second TERM does not stop the %s cleanup", (mode) => {
    const work = tmp("gw-");
    const driver = `import importlib.util, os, shutil, signal, sys, types
spec = importlib.util.spec_from_file_location("sandbox", sys.argv[1])
sandbox = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sandbox)
term = lambda: os.kill(os.getpid(), signal.SIGTERM)
remove = shutil.rmtree
def interrupted(*args, **kwargs):
    term()
    remove(*args, **kwargs)
shutil.rmtree = interrupted
sandbox.base_view = lambda args: types.SimpleNamespace(add_tool=lambda *a, **k: None)
def launch(*args):
    print(sorted(d[:7] for d in os.listdir(os.environ["TMPDIR"])), flush=True)
    if "TERM_FIRST" in os.environ: term()
    return 0
sandbox.launch = launch
sys.exit(sandbox.main(sys.argv[2:]))
`;
    const args = mode === "arm" ? ["arm", "--arm", "aider", "--work", work, "--", "aider"] : ["run", "--", "true"];
    for (const [env, status] of [[{ TERM_FIRST: "1" }, 143], [{}, 0]] as const) {
      const r = spawnSync("python3", ["-I", "-c", driver, SANDBOX, ...args], {
        encoding: "utf8", env: cleanEnv({ TMPDIR: work, GW: "http://127.0.0.1:9/v1", ...env }),
      });
      expect(r.stdout, r.stderr).toContain("gd-ctl-");
      expect(readdirSync(work)).toEqual([]);
      expect(r.status).toBe(status);
    }
  });
});

describe("Gate D sandbox brew roots (INFER-755)", () => {
  // Pure path logic, so it runs on any host: no macOS and no working sandbox needed.
  it("exposes gitconfig and the openssl fallbacks, and discovers versioned openssl@N dirs only", () => {
    const prefix = tmp("gd-sbx-brew-");
    const etc = join(prefix, "etc");
    mkdirSync(etc);
    mkdirSync(join(etc, "openssl@3")); // duplicate with static fallback — must dedupe
    mkdirSync(join(etc, "openssl@5"));
    mkdirSync(join(etc, "openssl@1.1"));
    mkdirSync(join(etc, "openssl@evil"));
    writeFileSync(join(etc, "openssl@6"), "regular file, not a directory\n");
    writeFileSync(join(etc, "secret.conf"), "not a config directory\n");
    // A symlink is not exposed, even when its name matches the versioned pattern.
    symlinkSync(tmp("gd-sbx-brew-out-"), join(etc, "openssl@9"));
    // A prefix whose etc/ is a symlink or absent is ignored safely.
    const linkedPrefix = tmp("gd-sbx-brew-link-");
    const outsideEtc = tmp("gd-sbx-brew-outside-etc-");
    mkdirSync(join(outsideEtc, "openssl@7"));
    symlinkSync(outsideEtc, join(linkedPrefix, "etc"));
    const emptyPrefix = tmp("gd-sbx-brew-noetc-");
    const code = `import json, runpy, sys
m = runpy.run_path(sys.argv[1])
roots = m["brew_roots"](prefixes=(sys.argv[2], sys.argv[3], sys.argv[4]))
sys.platform = "darwin"
sys_roots = m["system_roots"]()
print(json.dumps({"roots": roots, "sys_roots": sys_roots, "nl_match": bool(m["OPENSSL_ETC"].match("openssl@3\\n"))}))`;
    const res = spawnSync("python3", ["-I", "-c", code, SANDBOX, prefix, linkedPrefix, emptyPrefix], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as { roots: string[]; sys_roots: string[]; nl_match: boolean };
    const { roots, sys_roots, nl_match } = parsed;
    expect(nl_match).toBe(false);
    for (const d of ["gitconfig", "ca-certificates", "openssl@3", "openssl@4", "openssl@5", "openssl@1.1"]) {
      expect(roots).toContain(join(etc, d));
    }
    expect(roots.filter((r) => r === join(etc, "openssl@3"))).toHaveLength(1);
    expect(roots).not.toContain(join(etc, "openssl@6"));
    expect(roots).not.toContain(join(etc, "secret.conf"));
    expect(roots).not.toContain(join(etc, "openssl@evil"));
    expect(roots).not.toContain(join(etc, "openssl@9"));
    expect(roots).not.toContain(join(linkedPrefix, "etc", "openssl@7"));
    expect(roots).not.toContain(etc);
    for (const b of ["/opt/homebrew", "/usr/local"]) {
      expect(sys_roots).toContain(`${b}/etc/gitconfig`);
      expect(sys_roots).toContain(`${b}/etc/openssl@3`);
      expect(sys_roots).toContain(`${b}/etc/openssl@4`);
    }
  });
});

describe("Gate D sandbox fails closed (INFER-526)", { timeout: 120_000 }, () => {
  it("writes no row when the sandbox does not hold or the setting is unknown", () => {
    const repo = fixtureRepo();
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    const bin = stubArm("aider", "report({});");
    const bad = run(repo, "aider", bin, home, { GATE_D_SANDBOX: "maybe" });
    expect(bad.status).toBe(3);
    expect(bad.rows).toEqual([]);
    writeFileSync(join(repo, "gate-d", "sandbox.py"), "import sys\nsys.exit(125)\n");
    commit(repo);
    const broken = run(repo, "aider", bin, home);
    expect(broken.status).toBe(3);
    expect(broken.stderr).toContain("refusing to run (INFER-526)");
    expect(broken.rows).toEqual([]);
  });

  it("writes no row when the sandbox passes the self-test but cannot start the arm or the grader", () => {
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    for (const mode of ["arm", "run"]) {
      const repo = fixtureRepo();
      writeFileSync(join(repo, "gate-d", "sandbox.py"), `import subprocess, sys
mode = sys.argv[1]
if mode == "self-test": print("bwrap")
elif mode == ${JSON.stringify(mode)}: print("gate-d sandbox: injected", file=sys.stderr); sys.exit(125)
elif mode in ("arm", "run"): sys.exit(subprocess.run(sys.argv[sys.argv.index("--") + 1:]).returncode)
`);
      commit(repo);
      const r = run(repo, "aider", stubArm("aider", "report({});"), home);
      expect(r.status, `${mode}: ${r.stderr}`).toBe(3);
      expect(r.stderr).toContain("could not start");
      expect(r.rows).toEqual([]);
    }
  });

  it("forwards GATE_D_SANDBOX_RO as --ro= args to both arm and grading while scrubbing the env var (INFER-754)", () => {
    const repo = fixtureRepo();
    const { home } = operatorHome("http://127.0.0.1:9/v1");
    const logFile = join(tmp("gd-sbx-ro-log-"), "invocations.jsonl");
    writeFileSync(join(repo, "gate-d", "sandbox.py"), `import json, os, subprocess, sys
mode = sys.argv[1]
if mode == "self-test":
    print("bwrap")
    sys.exit(0)
if mode in ("arm", "run"):
    with open(${JSON.stringify(logFile)}, "a", encoding="utf-8") as f:
        f.write(json.dumps({
            "mode": mode,
            "argv": sys.argv[1:],
            "has_ro_env": "GATE_D_SANDBOX_RO" in os.environ,
        }) + "\\n")
    sys.exit(subprocess.run(sys.argv[sys.argv.index("--") + 1:]).returncode)
`);
    commit(repo);
    const bin = stubArm("aider", "report({ env: process.env.GATE_D_SANDBOX_RO ?? 'UNSET' });");
    const rawRo = ":/path with space::/second:-dash:--:";
    const r = run(repo, "aider", bin, home, { GATE_D_SANDBOX_RO: rawRo });
    expect(r.status, r.stderr).toBe(0);
    const lines = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as {
      mode: string; argv: string[]; has_ro_env: boolean;
    });
    const armCall = lines.find((c) => c.mode === "arm");
    const runCall = lines.find((c) => c.mode === "run");
    expect(armCall, "expected sandbox.py arm invocation").toBeDefined();
    expect(runCall, "expected sandbox.py run invocation").toBeDefined();
    for (const call of [armCall!, runCall!]) {
      expect(call.has_ro_env).toBe(false);
      expect(call.argv).toContain("--ro=/path with space");
      expect(call.argv).toContain("--ro=/second");
      expect(call.argv).toContain("--ro=-dash");
      expect(call.argv).toContain("--ro=--");
      expect(call.argv).not.toContain("--ro=");
    }
  });
});
