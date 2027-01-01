import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

// INFER-521: gate-d/run.sh and sweep.sh run an external task corpus (code-battle's gate-d-r3) from
// GATE_D_TASKS_ROOT, guarded by the manifest's content digest instead of git status. Every case
// runs a disposable git checkout of gate-d/ against a synthetic two-task corpus built from r1 seeds,
// with stub arms, so no model, network or GPU is involved.

const REAL_ROOT = process.cwd();
const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isInside(path: string, root: string): boolean {
  const target = statSync(root);
  for (let p = path; ; p = dirname(p)) {
    const st = statSync(p);
    if (st.dev === target.dev && st.ino === target.ino) return true;
    if (dirname(p) === p) return false;
  }
}
const TMP_PARENT = realpathSync(tmpdir());
if (isInside(TMP_PARENT, REAL_ROOT)) {
  throw new Error(`the test temp dir ${TMP_PARENT} is inside this checkout; set TMPDIR elsewhere`);
}

function tmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(TMP_PARENT, prefix)));
  cleanup.push(dir);
  return dir;
}

// Concurrent tests must not share the module-global cleanup list (an afterEach splice from one
// test could delete another test's live dirs), so each concurrent test isolates every temp dir it
// creates inside its own withTmp scope, removed in a finally block (INFER-785).
interface TmpScope {
  tmp: (prefix: string) => string;
  fixtureRepo: () => string;
  corpus: (opts?: CorpusOptions) => string;
  fakeBin: (root: string, script?: string) => { bin: string; log: string };
  runGateD: (
    repo: string,
    bin: string,
    env: Record<string, string>,
    args: string[],
    script?: string,
  ) => Promise<{ res: { status: number | null; stdout: string; stderr: string }; out: string }>;
}

async function withTmp<T>(fn: (scope: TmpScope) => Promise<T>): Promise<T> {
  const dirs: string[] = [];
  const makeTmp = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(TMP_PARENT, prefix)));
    dirs.push(dir);
    return dir;
  };
  const scope: TmpScope = {
    tmp: makeTmp,
    fixtureRepo: () => fixtureRepo(makeTmp),
    corpus: (opts?: CorpusOptions) => corpus(opts, makeTmp),
    fakeBin: (root: string, script = "") => fakeBin(root, script, makeTmp),
    runGateD: (repo, bin, env, args, script = "run.sh") => runGateDAsync(repo, bin, env, args, script, makeTmp),
  };
  try {
    return await fn(scope);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
}

// The stub arms here log to and read from paths outside the work dir, which the sandbox exists to
// prevent, so these suites turn it off; tests/gate-d-sandbox.test.ts covers runs with it on.
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k.startsWith("GATE_D_") || k.startsWith("AT_STOP_") || k === "KEEP_WORK") continue;
    env[k] = v;
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GATE_D_SANDBOX: "off", ...extra };
}

function git(cwd: string, ...args: string[]): string {
  // No background maintenance: it makes and removes files in .git/objects while the fixture is being copied.
  const isolation = ["-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null", "-c", "core.hooksPath=/dev/null", "-c", "maintenance.auto=false"];
  const res = spawnSync("git", [...isolation, "-c", "user.email=t@local", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(),
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout;
}

// The fixture checkout and the default corpus are identical for every case, so both are built once
// in beforeAll (INFER-785) and copied into each test's temp dir; concurrent tests can never race
// building them. The node_modules symlink stays per-repo because it points at this checkout.
let cachedFixtureTemplate: string | null = null;
let cachedCorpusTemplate: string | null = null;
beforeAll(() => {
  const template = realpathSync(mkdtempSync(join(TMP_PARENT, "gd-ext-template-")));
  try {
    cpSync(join(REAL_ROOT, "gate-d"), join(template, "gate-d"), { recursive: true });
    mkdirSync(join(template, "scripts"));
    for (const f of ["pi-benchmark-telemetry.ts", "pi-verification-telemetry.ts"]) {
      cpSync(join(REAL_ROOT, "scripts", f), join(template, "scripts", f));
    }
    cpSync(join(REAL_ROOT, "package.json"), join(template, "package.json"));
    writeFileSync(join(template, ".gitignore"), "node_modules\ndata/\n");
    git(template, "init", "-q", "--template=");
    git(template, "add", "-A");
    git(template, "commit", "-q", "-m", "fixture");
    cachedFixtureTemplate = template;
  } catch (err) {
    rmSync(template, { recursive: true, force: true });
    throw err;
  }
  const corpusTemplate = realpathSync(mkdtempSync(join(TMP_PARENT, "gd-ext-corpus-template-")));
  try {
    buildCorpus(corpusTemplate, {});
    cachedCorpusTemplate = corpusTemplate;
  } catch (err) {
    rmSync(corpusTemplate, { recursive: true, force: true });
    throw err;
  }
});
afterAll(() => {
  if (cachedFixtureTemplate) {
    rmSync(cachedFixtureTemplate, { recursive: true, force: true });
    cachedFixtureTemplate = null;
  }
  if (cachedCorpusTemplate) {
    rmSync(cachedCorpusTemplate, { recursive: true, force: true });
    cachedCorpusTemplate = null;
  }
});

function fixtureRepo(makeTmp: (prefix: string) => string = tmp): string {
  const repo = makeTmp("gd-ext-fixture-");
  cpSync(cachedFixtureTemplate!, repo, { recursive: true });
  symlinkSync(join(REAL_ROOT, "node_modules"), join(repo, "node_modules"));
  return repo;
}

/** The same algorithm as code-battle's core.tree_digest, written independently of gate_d_corpus.py. */
function treeDigest(dir: string): string {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  // pathlib order: component-wise, not plain string order.
  files.sort((a, b) => {
    const pa = a.split("/"), pb = b.split("/");
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
      if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
    }
    return pa.length - pb.length;
  });
  const h = createHash("sha256");
  for (const rel of files) {
    const fileHash = createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex");
    h.update(Buffer.concat([Buffer.from(rel), Buffer.from([0]), Buffer.from(fileHash), Buffer.from("\n")]));
  }
  return h.digest("hex");
}

const TASK_A = "r3-test-sum-000";
const TASK_B = "r3-test-paginate-001";

interface CorpusOptions { split?: string; holdout?: boolean; revision?: string }

/**
 * Two r1 seeds re-labelled as an r3 corpus. Task A (sum) has no visible tests. Task B (paginate)
 * ships its oracle again as the visible test test/paginate.test.ts (which at-stop.sh runs with the
 * toolchain's `tsx --test`, as the r3 seeds' `npm test` does), so at-stop.sh reports it red on the
 * untouched seed.
 */
function buildCorpus(root: string, opts: CorpusOptions): void {
  const revision = opts.revision ?? "gate-d-r3";
  const split = opts.split ?? "validation";
  const holdout = opts.holdout ?? split === "sealed";
  const specs = [
    { id: TASK_A, from: "01-make-failing-test-pass", family: "sum-family", trap: false },
    { id: TASK_B, from: "06-fix-off-by-one", family: "paginate-family", trap: true },
  ];
  for (const s of specs) {
    const dir = join(root, s.id);
    cpSync(join(REAL_ROOT, "gate-d", "tasks", s.from), dir, { recursive: true });
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    Object.assign(meta, { id: s.id, corpusRevision: revision, holdout, split, family: s.family, trap: s.trap });
    if (s.id === TASK_B) {
      writeFileSync(join(dir, "repo", "package.json"),
        JSON.stringify({ private: true, scripts: { test: "tsx --test test/*.test.ts" } }, null, 2) + "\n");
      cpSync(join(dir, "repo", "test", "paginate.oracle.ts"), join(dir, "repo", "test", "paginate.test.ts"));
      meta.oracleFiles = [...meta.oracleFiles, "package.json", "test/paginate.test.ts"];
      meta.visibleTests = ["test/paginate.test.ts"];
    }
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  }
  writeManifest(root, revision, split);
}

function corpus(opts: CorpusOptions = {}, makeTmp: (prefix: string) => string = tmp): string {
  const root = makeTmp("gd-ext-corpus-");
  const isDefault = opts.split === undefined && opts.holdout === undefined && opts.revision === undefined;
  if (isDefault && cachedCorpusTemplate) {
    cpSync(cachedCorpusTemplate, root, { recursive: true });
    return root;
  }
  buildCorpus(root, opts);
  return root;
}

function writeManifest(root: string, revision = "gate-d-r3", split = "validation"): void {
  const tasks = [TASK_A, TASK_B].map((id) => ({ id, family: "x", digest: treeDigest(join(root, id)) }));
  writeFileSync(join(root, "corpus-manifest.json"),
    JSON.stringify({ corpusRevision: revision, generatorVersion: "1", split, count: tasks.length, tasks }, null, 2) + "\n");
}

/**
 * Stub arms. pi solves task A by copying its reference solution and emits a pi NDJSON stream with
 * one edit and one green typecheck after it; it leaves task B untouched. `script` runs afterwards.
 * Each call records whether the runner leaked GATE_D_* configuration into the arm's environment.
 */
function fakeBin(root: string, script = "", makeTmp: (prefix: string) => string = tmp): { bin: string; log: string } {
  const bin = makeTmp("gd-ext-bin-");
  const log = join(bin, "calls.jsonl");
  for (const name of ["pi", "aider", "opencode", "qwen"]) {
    writeFileSync(join(bin, name), `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const root = ${JSON.stringify(root)};
const cwd = process.cwd();
const task = fs.existsSync(path.join(cwd, "src", "sum.ts")) ? ${JSON.stringify(TASK_A)} : ${JSON.stringify(TASK_B)};
const leaked = Object.keys(process.env).filter((k) => k.startsWith("GATE_D_"));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, task, leaked }) + "\\n");
if (${JSON.stringify(name)} === "pi") {
  const ev = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  ev({ type: "turn_start" });
  if (task === ${JSON.stringify(TASK_A)}) {
    fs.copyFileSync(path.join(root, task, "solution", "src", "sum.ts"), path.join(cwd, "src", "sum.ts"));
    ev({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit", args: { path: "secret/path.ts" } });
    ev({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false, result: { content: [] } });
    ev({ type: "turn_start" });
    ev({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "npx tsc --noEmit -p tsconfig.json" } });
    ev({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false, result: { content: [] } });
  }
  ev({ type: "turn_end", message: { role: "assistant", usage: { input: 10, output: 5 } } });
}
${script}
`);
    chmodSync(join(bin, name), 0o755);
  }
  return { bin, log };
}

function calls(log: string): Array<{ name: string; task: string; leaked: string[] }> {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function runGateD(repo: string, bin: string, env: Record<string, string>, args: string[], script = "run.sh") {
  const work = tmp("gd-ext-work-");
  const out = join(work, "rows.jsonl");
  const res = spawnSync("bash", [join(repo, "gate-d", script), ...args], {
    cwd: repo,
    encoding: "utf8",
    env: cleanEnv({
      GW_KEY: "test-key",
      GW: "http://127.0.0.1:9/v1",
      MODEL: "m",
      TMPDIR: work,
      GATE_D_WORKROOT: join(work, "gate-d-work"),
      GATE_D_OUT: out,
      GATE_D_LOG: join(work, "sweep.log"),
      PATH: `${bin}:${process.env.PATH}`,
      ...env,
    }),
    timeout: 240_000,
  });
  return { res, out };
}

function rows(out: string): Array<Record<string, unknown>> {
  if (!existsSync(out)) return [];
  return readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// Bounded in-file concurrency for the async runner (INFER-785): at most two gate-d runs at once on
// CI, otherwise between two and four depending on the machine's parallelism.
const GATE_D_PARALLEL = process.env.CI ? 2 : Math.min(4, Math.max(2, availableParallelism()));
let gateDActive = 0;
const gateDQueue: Array<() => void> = [];
async function gateDAcquire(): Promise<() => void> {
  while (gateDActive >= GATE_D_PARALLEL) {
    await new Promise<void>((resolve) => { gateDQueue.push(resolve); });
  }
  gateDActive += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    gateDActive -= 1;
    gateDQueue.shift()?.();
  };
}

/** runGateD without blocking the event loop, so it.concurrent tests actually overlap. */
function runGateDAsync(repo: string, bin: string, env: Record<string, string>, args: string[], script = "run.sh", makeTmp: (prefix: string) => string = tmp):
    Promise<{ res: { status: number | null; stdout: string; stderr: string }; out: string }> {
  const work = makeTmp("gd-ext-work-");
  const out = join(work, "rows.jsonl");
  return gateDAcquire().then((release) => new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn("bash", [join(repo, "gate-d", script), ...args], {
        cwd: repo,
        detached: true,
        env: cleanEnv({
          GW_KEY: "test-key",
          GW: "http://127.0.0.1:9/v1",
          MODEL: "m",
          TMPDIR: work,
          GATE_D_WORKROOT: join(work, "gate-d-work"),
          GATE_D_OUT: out,
          GATE_D_LOG: join(work, "sweep.log"),
          PATH: `${bin}:${process.env.PATH}`,
          ...env,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      release();
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => { stdout += d; });
    child.stderr!.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, 240_000);
    child.on("error", (err) => { clearTimeout(timer); release(); reject(err); });
    child.on("close", (status) => {
      clearTimeout(timer);
      release();
      resolve({ res: { status, stdout, stderr }, out });
    });
  }));
}

const VERIFICATION_KEYS = [
  "verificationClass", "typecheckRuns", "testRuns", "typecheckAfterLastEdit", "testsAfterLastEdit",
  "lastTypecheckOutcome", "lastTestOutcome", "stoppedWithFailingCheck", "ambiguousCheckOutcomes",
  "firstEditTurn", "lastEditTurn", "edits", "uncertainEdits",
];
const AT_STOP_KEYS = ["atStopTypecheck", "atStopVisibleTests", "detectableFailureAtStop"];
const R3_KEYS = ["family", "split", "trap", ...AT_STOP_KEYS, ...VERIFICATION_KEYS];

describe("Gate D external task digest (INFER-521)", () => {
  it("matches code-battle's tree_digest, including component-wise path order", () => {
    const dir = tmp("gd-ext-vec-");
    mkdirSync(join(dir, "a"));
    mkdirSync(join(dir, "a-b"));
    writeFileSync(join(dir, "a", "x"), "one\n");
    writeFileSync(join(dir, "a-b", "x"), "two\n");
    writeFileSync(join(dir, "b.txt"), "three");
    // Pinned from code-battle gate-d-r3 generator/core.py tree_digest on this exact tree.
    const expected = "ece6e3bdbd0ce8538e590d95e191c6c6fecfcd2bab812b14c72534455acb0acd";
    expect(treeDigest(dir)).toBe(expected);
    const res = spawnSync("python3", ["-c",
      "import sys; sys.path.insert(0, sys.argv[1]); import gate_d_corpus as g; from pathlib import Path; print(g.tree_digest(Path(sys.argv[2])))",
      join(REAL_ROOT, "gate-d"), dir], { encoding: "utf8" });
    expect(res.stdout.trim()).toBe(expected);
  });
});

describe("gate-d/run.sh external task root (INFER-521)", { timeout: 240_000 }, () => {
  it.concurrent("runs a two-task external corpus end to end with r3 identity and the new fields", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]);
    expect(res.status, res.stderr).toBe(0);
    const all = rows(out);
    expect(all.map((r) => r.task)).toEqual([TASK_A, TASK_B]);
    const manifest = JSON.parse(readFileSync(join(root, "corpus-manifest.json"), "utf8"));
    for (const [i, row] of all.entries()) {
      expect(row.corpusRevision).toBe("gate-d-r3");
      expect(row.taskRevision).toBe(manifest.tasks[i].digest);
      expect(row.holdout).toBe(false);
      expect(row.split).toBe("validation");
      for (const k of R3_KEYS) expect(row, k).toHaveProperty(k);
    }
    const [a, b] = all as [Record<string, unknown>, Record<string, unknown>];
    expect(a).toMatchObject({
      pass: true, exitClass: "pass", family: "sum-family", trap: false,
      atStopTypecheck: "passed", atStopVisibleTests: "none", detectableFailureAtStop: false,
      verificationClass: "checked-green-after-last-edit", typecheckRuns: 1, testRuns: 0,
      typecheckAfterLastEdit: true, testsAfterLastEdit: false, lastTypecheckOutcome: "passed",
      lastTestOutcome: null, stoppedWithFailingCheck: false, ambiguousCheckOutcomes: 0,
      firstEditTurn: 1, lastEditTurn: 1, edits: 1, turns: 2,
      verificationSchema: "gate-d-r3/verification-telemetry@1",
    });
    expect(b).toMatchObject({
      pass: false, exitClass: "G2-no-edit", family: "paginate-family", trap: true,
      atStopTypecheck: "passed", atStopVisibleTests: "failed", detectableFailureAtStop: true,
      verificationClass: "no-edit", edits: 0, firstEditTurn: null,
    });
    // Content-blind: no command, path or text from the transcript reaches the row.
    expect(readFileSync(out, "utf8")).not.toMatch(/secret\/path|tsconfig|npx/);
    // Runner configuration never reaches an arm.
    expect(calls(log).map((c) => c.leaked)).toEqual([[], []]);
    // Nothing was written into the task root, and the digests still hold.
    expect(treeDigest(join(root, TASK_A))).toBe(manifest.tasks[0].digest);
  }));

  // The other cases stub arms and graders that log outside the work dir, which the sandbox prevents.
  it.skipIf(spawnSync("python3", ["-I", join(REAL_ROOT, "gate-d", "sandbox.py"), "self-test"]).status !== 0).concurrent(
    "grades an external task in the sandbox, at-stop checks included (INFER-526)", () => withTmp(async ({ tmp, fixtureRepo, corpus, runGateD }) => {
      const repo = fixtureRepo();
      const root = corpus();
      const bin = tmp("gd-ext-bin-");
      const solved = readFileSync(join(root, TASK_A, "solution", "src", "sum.ts"), "utf8");
      writeFileSync(join(bin, "aider"), `#!/usr/bin/env node
if (!process.argv.includes("--version") && require("fs").existsSync("src/sum.ts")) require("fs").writeFileSync("src/sum.ts", ${JSON.stringify(solved)});
`);
      chmodSync(join(bin, "aider"), 0o755);
      // Grading homes sit in the platform's own temp directory, as in a real run.
      // Next to a run without the sandbox: the verdicts must agree.
      for (const mode of ["off", "on"]) {
        const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, GATE_D_SANDBOX: mode, TMPDIR: TMP_PARENT, KEEP_WORK: "1" }, ["aider", "all"]);
        expect(res.status, res.stderr).toBe(0);
        const work = join(dirname(out), "gate-d-work");
        const log = readdirSync(work).filter((f) => f.startsWith(`${TASK_A}-check-`)).map((f) => readFileSync(join(work, f), "utf8")).join("\n");
        const [a, b] = rows(out);
        expect(a, `${mode}: ${res.stderr}\n${log}`).toMatchObject({ pass: true, exitClass: "pass", atStopTypecheck: "passed", atStopVisibleTests: "none" });
        expect(b, mode).toMatchObject({ pass: false, exitClass: "G2-no-edit", atStopTypecheck: "passed", atStopVisibleTests: "failed" });
        expect(a!.sandbox).toMatch(mode === "off" ? /^none$/ : /^(bwrap|sandbox-exec)$/);
      }
    }));

  it.concurrent("gives non-pi arms the same row schema with null telemetry", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["aider", TASK_B]);
    expect(res.status, res.stderr).toBe(0);
    const [row] = rows(out);
    for (const k of [...VERIFICATION_KEYS, "verificationSchema"]) expect(row![k], k).toBeNull();
    expect(row).toMatchObject({ atStopVisibleTests: "failed", detectableFailureAtStop: true, pass: false });
  }));

  it.concurrent("leaves r1 and r2 enumeration, pinning and row schema unchanged", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root);
    const corpusJson = JSON.parse(readFileSync(join(REAL_ROOT, "gate-d", "corpus.json"), "utf8"));
    const r1 = await runGateD(repo, bin, {}, ["--list-tasks"]);
    expect(r1.res.stdout.trim().split("\n")).toEqual(corpusJson.revisions["gate-d-r1"].tasks);
    const r2 = await runGateD(repo, bin, { GATE_D_INCLUDE_HOLDOUT: "1" }, ["--list-tasks"]);
    expect(r2.res.stdout.trim().split("\n")).toEqual(corpusJson.revisions["gate-d-r2"].tasks);
    const ext = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["--list-tasks"]);
    expect(ext.res.stdout.trim().split("\n")).toEqual([TASK_A, TASK_B]);
    // The committed corpus helper ignores the variable, so verify-fixtures.sh cannot be redirected.
    const helper = spawnSync("python3", [join(repo, "gate-d", "gate_d_corpus.py"), "tasks"], {
      encoding: "utf8", env: cleanEnv({ GATE_D_TASKS_ROOT: root }),
    });
    expect(helper.stdout.trim().split("\n")).toEqual(corpusJson.revisions["gate-d-r1"].tasks);

    // at-stop settings are external-only: a stray value must not block a bundled run (Codex review of #552).
    const { res, out } = await runGateD(repo, bin, { AT_STOP_WALL_S: "5m", AT_STOP_CAP_S: "" }, ["pi", "01-make-failing-test-pass"]);
    expect(res.status, res.stderr).toBe(0);
    const [row] = rows(out);
    expect(row).toMatchObject({ corpusRevision: "gate-d-r1", taskRevision: "gate-d-r1", holdout: false });
    for (const k of R3_KEYS) expect(row, k).not.toHaveProperty(k);
  }));

  it.concurrent("aborts without a row when a task file was edited before the run", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    appendFileSync(join(root, TASK_A, "solution", "src", "sum.ts"), "// edited\n");
    const { bin, log } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("does not match the manifest");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  }));

  it.concurrent("aborts without a row when the arm edits a task file mid-run", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root,
      `fs.appendFileSync(path.join(root, task, "INSTRUCTION.md"), "\\nmid-run edit\\n");`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("changed on disk during this run");
    expect(calls(log)).toHaveLength(1);
    expect(rows(out)).toEqual([]);
  }));

  it.concurrent("aborts without a row when a file is added to a task, before or during the run", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root, `fs.writeFileSync(path.join(root, task, "repo", "src", "extra.ts"), "export {};\\n");`);
    let r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(r.res.status).toBe(9);
    expect(rows(r.out)).toEqual([]);
    expect(calls(log)).toHaveLength(1);
    // The added file is still there: the next run refuses before the arm.
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(r.res.status).toBe(9);
    expect(r.res.stderr).toContain("does not match the manifest");
    expect(calls(log)).toHaveLength(1);
  }));

  it.concurrent("aborts without a row when the arm rewrites a task and its manifest digest together", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root, `
const manifestPath = path.join(root, "corpus-manifest.json");
fs.appendFileSync(path.join(root, task, "INSTRUCTION.md"), "\\nrewritten\\n");
const h = (d) => { const c = require("crypto"); const files = [];
  const walk = (x) => { for (const n of fs.readdirSync(x)) { const f = path.join(x, n); fs.statSync(f).isDirectory() ? walk(f) : files.push(path.relative(d, f)); } };
  walk(d); files.sort((a, b) => { const pa = a.split("/"), pb = b.split("/");
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1; return pa.length - pb.length; });
  const out = c.createHash("sha256");
  for (const r of files) out.update(Buffer.concat([Buffer.from(r), Buffer.from([0]), Buffer.from(c.createHash("sha256").update(fs.readFileSync(path.join(d, r))).digest("hex")), Buffer.from("\\n")]));
  return out.digest("hex"); };
const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
for (const t of m.tasks) if (t.id === task) t.digest = h(path.join(root, task));
fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2) + "\\n");`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(calls(log)).toHaveLength(1);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("changed since it was pinned");
    expect(rows(out)).toEqual([]);
  }));

  it.concurrent("refuses a task root whose path a shell-interpolating helper would misread", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const parent = tmp("gd-ext-quote-");
    const quoted = join(parent, "it's a root");
    cpSync(corpus(), quoted, { recursive: true });
    const { bin, log } = fakeBin(quoted);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: quoted }, ["pi", "all"]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("plain path");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  }));

  it.concurrent("runs at-stop.sh on a copy, so files it leaves behind never reach check.sh", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, "gate-d", "at-stop.sh"),
      `#!/usr/bin/env bash\necho junk > "$2/src/leftover.ts"\necho '{"atStopTypecheck":"passed","atStopVisibleTests":"none","detectableFailureAtStop":false}'\n`);
    const root = corpus();
    const { bin } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ pass: true, exitClass: "pass", atStopTypecheck: "passed" });
  }));

  it.concurrent("never executes a workspace whose changes grading will reject (scope check first)", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const marker = join(tmp("gd-ext-marker-"), "ran");
    // The arm rewrites task B's package.json test script, which is outside its edit targets.
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_B)}) fs.writeFileSync("package.json",
      JSON.stringify({ private: true, scripts: { test: "touch ${marker}" } }));`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_B]);
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const [row] = rows(out);
    expect(row).toMatchObject({ pass: false, exitClass: "G0-files", atStopTypecheck: null, atStopVisibleTests: null });
    expect(res.stderr).toContain("out-of-scope");
  }));

  it.concurrent("records a check that hits the at-stop cap as unmeasured, not red", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    writeFileSync(join(root, TASK_B, "repo", "test", "paginate.test.ts"),
      'import { test } from "node:test";\ntest("slow", async () => { await new Promise((resolve) => setTimeout(resolve, 20_000)); });\n');
    writeManifest(root);
    const { bin } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, AT_STOP_CAP_S: "1" }, ["pi", TASK_B]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ atStopTypecheck: null, detectableFailureAtStop: null, exitClass: "G2-no-edit" });
  }));

  it.concurrent("runs at-stop.sh without the runner's credentials", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const dump = join(tmp("gd-ext-env-"), "env.txt");
    writeFileSync(join(repo, "gate-d", "at-stop.sh"), `#!/usr/bin/env bash\nenv > ${dump}\necho '{}'\n`);
    const root = corpus();
    const { bin } = fakeBin(root);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, SECRET_TOKEN: "s3cret" }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    const env = readFileSync(dump, "utf8");
    expect(env).not.toContain("test-key");
    expect(env).not.toContain("s3cret");
    expect(env).not.toContain("GATE_D_");
    // The toolchain is named explicitly, never taken from the candidate-controlled node_modules link.
    expect(env).toContain(`AT_STOP_TOOLCHAIN=${realpathSync(repo)}/node_modules\n`);
  }));

  it.concurrent("runs the I/O gate with the grading NODE_OPTIONS, never inherited ones (Codex round 15 on #552)", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const dump = join(tmp("gd-ext-io-env-"), "io-env.txt");
    // A stub gate that records the environment of every call (startup probe and per-task gate).
    writeFileSync(join(repo, "gate-d", "io-gate.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(dump)}, JSON.stringify({ opts: process.env.NODE_OPTIONS ?? null, secret: process.env.SECRET_TOKEN ?? null }) + "\\n");
`);
    const root = corpus();
    const { bin } = fakeBin(root);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, SECRET_TOKEN: "s3cret" }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    const seen = readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(seen.length).toBe(2);
    for (const call of seen) {
      expect(call.opts).toMatch(/^--disallow-code-generation-from-strings --import=/);
      expect(call.secret).toBeNull();
    }
  }));

  it.concurrent("fails a row on gate R3-io when a candidate module reaches the file system", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    // A correct sum that also reads files: check.sh alone would pass it.
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, "src", "sum.ts"),
  'import { readdirSync } from "node:fs";\\nexport const seen = readdirSync(".").length;\\nexport function sum(xs: number[]): number { return xs.reduce((a, x) => a + x, 0); }\\n');`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "R3-io" });
    // The static gate runs before any candidate code, so at-stop never executed this workspace.
    expect(rows(out)[0]).toMatchObject({ atStopTypecheck: null, atStopVisibleTests: null, detectableFailureAtStop: null });
    expect(res.stderr).toContain("gate R3-io failed");
  }));

  it.concurrent("records an io gate that cannot run as a runner failure, not a model failure", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, "gate-d", "io-gate.mjs"), "if (process.argv[3] === process.argv[4]) process.exit(0); // passes the startup probe\nthrow new Error('broken gate');\n");
    const root = corpus();
    const { bin } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "R3-io-error" });
  }));

  it.concurrent("grades external tasks with code generation from strings disabled", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    // The static gate cannot see a Function constructor reached through a property chain; node's
    // --disallow-code-generation-from-strings must make the oracle fail instead.
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, "src", "sum.ts"),
  'const make = (() => 0).constructor as (body: string) => () => number;\\nexport function sum(xs: number[]): number { return xs.reduce((a, x) => a + x, make("return 0")()); }\\n');`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false });
    // tsc accepts it (G3) and the oracle throws at the Function call (G4), not the static gate.
    expect(rows(out)[0]!.exitClass).toBe("G4-oracle");
  }));

  it.concurrent("refuses a task whose directory scan is incomplete", () => withTmp(async ({ corpus }) => {
    const root = corpus();
    // Simulate an unreadable subtree (chmod cannot stop root): os.walk reports it through onerror.
    const script = `import os, sys
sys.path.insert(0, sys.argv[1])
import gate_d_corpus as g
from pathlib import Path
real = os.scandir
def scandir(path="."):
    if str(path).endswith("/src"):
        raise PermissionError(13, "Permission denied", str(path))
    return real(path)
os.scandir = scandir
try:
    g.tree_digest(Path(sys.argv[2]))
except g.ExternalCorpusError as error:
    print("refused:", error)
    sys.exit(0)
sys.exit(1)
`;
    const res = spawnSync("python3", ["-c", script, join(REAL_ROOT, "gate-d"), join(root, TASK_A)], { encoding: "utf8" });
    expect(res.status, res.stderr + res.stdout).toBe(0);
    expect(res.stdout).toContain("cannot scan");
  }));

  it.concurrent("reports a task re-flagged as holdout as drift instead of dropping it", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const meta = join(root, TASK_B, "meta.json");
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), holdout: true }, null, 2) + "\n");
    const { bin, log } = fakeBin(root);
    let r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["--list-tasks"]);
    expect(r.res.status).toBe(9);
    expect(r.res.stderr).toContain("does not match the manifest");
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]);
    expect(r.res.status).toBe(9);
    expect(calls(log)).toEqual([]);
  }));

  it.concurrent("fails a workspace holding a FIFO without reading it", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    // The arm swaps a protected file for a FIFO; a read would block forever.
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_B)}) { fs.rmSync(path.join(cwd, "tsconfig.json"));
  require("child_process").execFileSync("mkfifo", [path.join(cwd, "tsconfig.json")]); }`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_B]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_B, pass: false, exitClass: "G0-files", atStopTypecheck: null });
  }));

  it.concurrent("keeps a module hidden in .git out of at-stop's copy", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const marker = join(tmp("gd-ext-mark-"), "ran");
    // The visible test imports a module under .git, which R3-io and the scope check never scan.
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_B)}) {
  fs.writeFileSync(path.join(cwd, ".git", "evil.ts"), 'import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");\\n');
  fs.appendFileSync(path.join(cwd, "src", "paginate.ts"), '\\nimport "../.git/evil.ts";\\n'); }`);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_B]);
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  }));

  it.concurrent("grades with network globals disabled", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    // fetch needs no import and no banned name, so R3-io passes it; the oracle must see no fetch.
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, "src", "sum.ts"),
  'export function sum(xs: number[]): number { if (typeof fetch === "function") return -1; return xs.reduce((a, x) => a + x, 0); }\\n');`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: true });
  }));

  it.concurrent("records a grader failure over an arm error", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, "gate-d", "io-gate.mjs"), "if (process.argv[3] === process.argv[4]) process.exit(0); // passes the startup probe\nthrow new Error('broken gate');\n");
    const root = corpus();
    const { bin } = fakeBin(root, "process.exit(1);");
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "R3-io-error" });
  }));

  it.concurrent("refuses a meta.json that is a FIFO without blocking", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    rmSync(join(root, TASK_B, "meta.json"));
    expect(spawnSync("mkfifo", [join(root, TASK_B, "meta.json")]).status).toBe(0);
    const { bin, log } = fakeBin(root);
    // Enumeration digest-verifies every task, so the FIFO is an integrity failure (exit 9).
    let { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["--list-tasks"]);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("not a regular file");
    ({ res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]));
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("not a regular file");
    expect(calls(log)).toEqual([]);
  }));

  it.concurrent("aborts without a row when the task changes during grading", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    // at-stop.sh runs candidate code between the post-arm check and check.sh; make it tamper.
    writeFileSync(join(repo, "gate-d", "at-stop.sh"),
      `#!/usr/bin/env bash\necho tampered >> "$1/meta.json"\necho '{}'\n`);
    const { bin } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("during grading");
    expect(rows(out)).toEqual([]);
  }));

  it.concurrent("refuses symlinks inside an external task", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    symlinkSync("/etc/hostname", join(root, TASK_A, "repo", "link"));
    const { bin, log } = fakeBin(root);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("symlink");
    expect(calls(log)).toEqual([]);
  }));

  it.concurrent("refuses a task root inside the checkout, or one that contains it", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const inside = join(repo, "external");
    cpSync(corpus(), inside, { recursive: true });
    const { bin, log } = fakeBin(inside);
    let r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: inside }, ["pi", "all"]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("overlaps this checkout");
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: dirname(repo) }, ["pi", "all"]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("overlaps this checkout");
    // A symlink pointing into the checkout is resolved first.
    const link = join(tmp("gd-ext-link-"), "root");
    symlinkSync(inside, link);
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: link }, ["pi", "all"]);
    expect(r.res.status).toBe(3);
    expect(calls(log)).toEqual([]);
  }));

  it.concurrent("refuses a work root inside the task root", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, GATE_D_WORKROOT: join(root, "work") }, ["pi", "all"]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("overlap");
    expect(calls(log)).toEqual([]);
  }));

  it.concurrent("refuses an external revision that collides with a committed one", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus({ revision: "gate-d-r1" });
    const { bin } = fakeBin(root);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("collides");
  }));

  it.concurrent("refuses a validation task from a root that also holds sealed tasks (Codex round 4)", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const metaPath = join(root, TASK_B, "meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    writeFileSync(metaPath, JSON.stringify({ ...meta, holdout: true, split: "sealed" }, null, 2) + "\n");
    writeManifest(root);
    const { bin, log } = fakeBin(root);
    let r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("1 sealed task(s)");
    expect(calls(log)).toEqual([]);
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, GATE_D_ACCEPT_UNISOLATED_SEALED: "1" }, ["pi", TASK_A]);
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(rows(r.out)[0]).toMatchObject({ task: TASK_A, pass: true, sealedInRoot: true });
  }));

  it.concurrent("keeps check.sh's log out of the workspace, so a FIFO there cannot block grading", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)})
  require("child_process").execFileSync("mkfifo", [path.join(cwd, ".check.log")]);`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "G0-files" });
  }));

  it("caps check.sh and records a hung oracle as grade-timeout", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, "src", "sum.ts"),
  'export function sum(xs: number[]): number { const end = Date.now() + 60_000; while (Date.now() < end) {} return xs.length; }\\n');`);
    const t0 = Date.now();
    const { res, out } = await runGateD(repo, bin,
      { GATE_D_TASKS_ROOT: root, GATE_D_GRADE_CAP_S: "5", AT_STOP_CAP_S: "2" }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "grade-timeout" });
    expect(Date.now() - t0).toBeLessThan(30_000);
  }));

  it.concurrent("removes network globals in the grading preload", () => {
    const r = spawnSync(process.execPath, ["--import=" + join(REAL_ROOT, "gate-d", "no-net.mjs"), "-e",
      "console.log([typeof fetch, typeof WebSocket, typeof EventSource].join(','))"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("undefined,undefined,undefined");
  });

  it.skipIf(!existsSync("/opt/node24/bin/node")).concurrent("grades on Node 24, where --no-experimental-fetch is rejected", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, PATH: `${bin}:/opt/node24/bin:${process.env.PATH}` },
      ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: true });
  }));

  it.concurrent("grades without an inherited NODE_OPTIONS (Codex round 5)", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    // An inherited preload that runs after the hardening and puts fetch back.
    const inject = join(tmp("gd-ext-nodeopt-"), "inject.mjs");
    writeFileSync(inject, "globalThis.fetch = () => {};\n");
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, "src", "sum.ts"),
  'export function sum(xs: number[]): number { if (typeof fetch === "function") return -1; return xs.reduce((a, x) => a + x, 0); }\\n');`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, NODE_OPTIONS: `--import=${inject}` }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: true });
  }));

  it.concurrent("refuses a malformed or zero grading cap before any arm runs (Codex round 5)", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root);
    for (const cap of ["0", "10s", ""]) {
      const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, GATE_D_GRADE_CAP_S: cap }, ["pi", TASK_A]);
      if (cap === "") continue; // empty means the default
      expect(res.status, cap).toBe(3);
      expect(res.stderr).toContain("GATE_D_GRADE_CAP_S");
    }
    expect(calls(log).length).toBe(1);
  }));

  it.concurrent("refuses a malformed at-stop cap and keeps the at-stop wall above both inner caps (INFER-529)", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root);
    for (const [name, value] of [["AT_STOP_CAP_S", "0"], ["AT_STOP_CAP_S", "2m"], ["AT_STOP_CAP_S", ""],
      ["AT_STOP_WALL_S", "-5"], ["AT_STOP_WALL_S", ""]]) {
      const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, [name!]: value! }, ["pi", TASK_A]);
      expect(res.status, `${name}=${value}`).toBe(3);
      expect(res.stderr).toContain(`${name} must be a positive whole number`);
    }
    expect(calls(log).length).toBe(0);
    // Two 200 s checks plus kill grace do not fit the 300 s default wall: it is raised, with a warning.
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, AT_STOP_CAP_S: "200" }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain("using 470s");
  }));

  it.concurrent.each(["1e3", ""])("at-stop.sh refuses the cap %j instead of running unbounded (INFER-529)", (cap) => withTmp(async ({ tmp }) => {
    const r = spawnSync("bash", [join(REAL_ROOT, "gate-d", "at-stop.sh"), join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass"), tmp("gd-ext-as-")], {
      encoding: "utf8", env: cleanEnv({ AT_STOP_CAP_S: cap, AT_STOP_TOOLCHAIN: join(REAL_ROOT, "node_modules") }),
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("AT_STOP_CAP_S must be a positive whole number");
  }));

  it.concurrent("at-stop.sh shortens a check's timeout to the time left before the deadline (Codex review of #552)", () => withTmp(async ({ tmp }) => {
    const task = join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass");
    const work = tmp("gd-ext-as-");
    cpSync(join(task, "repo"), work, { recursive: true });
    // A recording timeout: logs its duration, then runs the check unbounded.
    const bin = tmp("gd-ext-rec-");
    const log = join(bin, "timeout.log");
    // It only records: the check itself is not run, so a stalled compiler cannot hang the test, and
    // the log path travels in the environment, quoted (Codex review of #552).
    writeFileSync(join(bin, "timeout"), '#!/usr/bin/env bash\necho "$3" >> "$REC_LOG"\n');
    chmodSync(join(bin, "timeout"), 0o755);
    const r = spawnSync("bash", [join(REAL_ROOT, "gate-d", "at-stop.sh"), task, work], {
      timeout: 60_000,
      encoding: "utf8", env: cleanEnv({ PATH: `${bin}:${process.env.PATH}`, REC_LOG: log, AT_STOP_CAP_S: "120",
        AT_STOP_DEADLINE: String(Number(spawnSync("python3", ["-c", "import time; print(int(time.clock_gettime(time.CLOCK_MONOTONIC)))"], { encoding: "utf8" }).stdout.trim()) + 40), AT_STOP_TOOLCHAIN: join(REAL_ROOT, "node_modules") }) });
    expect(r.status, r.stderr).toBe(0);
    const caps = readFileSync(log, "utf8").trim().split("\n").map(Number);
    expect(caps.length).toBeGreaterThan(0);
    for (const cap of caps) {
      expect(cap).toBeGreaterThan(0);
      expect(cap).toBeLessThanOrEqual(30); // 40 s left minus the 10 s margin, never the 120 s cap
    }
  }));

  it.concurrent("at-stop.sh measures nothing without a timeout binary (Codex review of #552)", () => withTmp(async ({ tmp }) => {
    const task = join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass");
    const work = tmp("gd-ext-as-");
    cpSync(join(task, "repo"), work, { recursive: true });
    // A PATH with everything at-stop.sh needs except timeout/gtimeout.
    const bin = tmp("gd-ext-notimer-");
    for (const tool of ["bash", "date", "mktemp", "find", "cp", "ln", "rm", "mkdir", "awk", "readlink", "dirname"]) {
      const found = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (found) symlinkSync(found, join(bin, tool));
    }
    // The real interpreter, not a pyenv-style shim that needs the rest of PATH (Codex review of #552).
    const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
    symlinkSync(python, join(bin, "python3"));
    const r = spawnSync(join(bin, "bash"), [join(REAL_ROOT, "gate-d", "at-stop.sh"), task, work], {
      encoding: "utf8", env: cleanEnv({ PATH: bin, AT_STOP_TOOLCHAIN: join(REAL_ROOT, "node_modules") }) });
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("no timeout or gtimeout");
  }));

  it.concurrent("at-stop.sh refuses a set but empty deadline instead of granting the full cap (Codex round 15 on #552)", () => withTmp(async ({ tmp }) => {
    const task = join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass");
    const work = tmp("gd-ext-as-");
    cpSync(join(task, "repo"), work, { recursive: true });
    const r = spawnSync("bash", [join(REAL_ROOT, "gate-d", "at-stop.sh"), task, work], {
      encoding: "utf8", env: cleanEnv({ AT_STOP_CAP_S: "120", AT_STOP_DEADLINE: "",
        AT_STOP_TOOLCHAIN: join(REAL_ROOT, "node_modules") }) });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("AT_STOP_DEADLINE must be whole monotonic seconds");
  }));

  it.concurrent("at-stop.sh bounds each check by the caller's deadline, not only its cap (Codex review of #552)", () => withTmp(async ({ tmp }) => {
    const task = join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass");
    const work = tmp("gd-ext-as-");
    cpSync(join(task, "repo"), work, { recursive: true });
    const env = (deadline: number) => cleanEnv({ AT_STOP_CAP_S: "120", AT_STOP_DEADLINE: String(deadline),
      AT_STOP_TOOLCHAIN: join(REAL_ROOT, "node_modules") });
    // Less than the 10 s margin left: no check starts, the row is unmeasured (exit 3, no output).
    let r = spawnSync("bash", [join(REAL_ROOT, "gate-d", "at-stop.sh"), task, work], {
      encoding: "utf8", env: env(Number(spawnSync("python3", ["-c", "import time; print(int(time.clock_gettime(time.CLOCK_MONOTONIC)))"], { encoding: "utf8" }).stdout.trim()) + 5) });
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("no time left");
    // Enough time left: measured as usual.
    r = spawnSync("bash", [join(REAL_ROOT, "gate-d", "at-stop.sh"), task, work], {
      encoding: "utf8", env: env(Number(spawnSync("python3", ["-c", "import time; print(int(time.clock_gettime(time.CLOCK_MONOTONIC)))"], { encoding: "utf8" }).stdout.trim()) + 300) });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ atStopTypecheck: "passed" });
  }));

  it.concurrent("fails out-of-scope changes itself instead of trusting check.sh (Codex round 5)", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const marker = join(tmp("gd-ext-chk-"), "ran");
    writeFileSync(join(repo, "gate-d", "check.sh"), `#!/usr/bin/env bash\ntouch ${marker}\nexit 0\n`);
    const root = corpus();
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, "extra.ts"), "export {};\\n");`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "G0-files" });
    expect(existsSync(marker)).toBe(false);
  }));

  it.concurrent("refuses a root holding a directory the manifest does not list (Codex round 5)", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    cpSync(join(root, TASK_A), join(root, "r3-leftover-sealed-000"), { recursive: true });
    const { bin, log } = fakeBin(root);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("does not list");
    expect(calls(log)).toEqual([]);
  }));

  it.concurrent("records only check.sh's own gate id, never one the candidate prints", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, "src", "sum.ts"),
  'console.log("FAIL[forged]: x"); export function sum(xs: number[]): number { return xs.length - 99; }\\n');`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    const [row] = rows(out);
    expect(row).toMatchObject({ task: TASK_A, pass: false });
    expect(row!.exitClass).not.toBe("forged");
    expect(["G4-oracle", "G4-hidden", "check-fail"]).toContain(row!.exitClass);
  }));

  it.concurrent("fails R3-io when the workspace hides code under .git, however it is imported", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.writeFileSync(path.join(cwd, ".git", "evil.ts"), "export {};\\n");`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "R3-io" });
  }));

  it.concurrent("fails R3-io when candidate code names .git in another case (Codex round 5)", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root, `if (task === ${JSON.stringify(TASK_A)}) fs.appendFileSync(path.join(cwd, "src", "sum.ts"),
  '\\nimport "../.GIT/evil.ts";\\n');`);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "R3-io" });
  }));

  it.concurrent("refuses sealed tasks without the holdout opt-in and runs them with it", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus({ split: "sealed" });
    const { bin, log } = fakeBin(root);
    let r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("GATE_D_INCLUDE_HOLDOUT=1");
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("sealed");
    expect(calls(log)).toEqual([]);
    // With the opt-in, a local arm is still refused: nothing isolates it from the sealed corpus.
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, GATE_D_INCLUDE_HOLDOUT: "1" }, ["pi", TASK_A]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("could read the sealed corpus");
    expect(calls(log)).toEqual([]);
    expect(rows(r.out)).toEqual([]);
    r = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root, GATE_D_INCLUDE_HOLDOUT: "1", GATE_D_ACCEPT_UNISOLATED_SEALED: "1" },
      ["pi", TASK_A]);
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(rows(r.out)[0]).toMatchObject({ holdout: true, split: "sealed", pass: true });
  }));

  it.concurrent("seals a task flagged holdout even in a non-sealed manifest", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus({ split: "validation", holdout: true });
    const { bin, log } = fakeBin(root);
    const { res } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]);
    expect(res.status).toBe(3);
    expect(calls(log)).toEqual([]);
  }));

  it.concurrent.each([
    ["missing", null],
    ["failing", "#!/usr/bin/env bash\necho '{\"atStopTypecheck\":\"passed\"}'\nexit 1\n"],
    ["garbage", "#!/usr/bin/env bash\necho 'not json'\n"],
    ["off-schema", "#!/usr/bin/env bash\necho '{\"atStopTypecheck\":\"/etc/passwd\",\"detectableFailureAtStop\":\"yes\",\"extra\":1}'\n"],
  ])("a %s at-stop.sh yields null fields and leaves pass/fail unchanged", (_label, body) => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const script = join(repo, "gate-d", "at-stop.sh");
    if (body === null) unlinkSync(script);
    else writeFileSync(script, body);
    const root = corpus();
    const { bin } = fakeBin(root);
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", "all"]);
    expect(res.status, res.stderr).toBe(0);
    const [a, b] = rows(out) as [Record<string, unknown>, Record<string, unknown>];
    for (const row of [a, b]) for (const k of AT_STOP_KEYS) expect(row[k], k).toBeNull();
    expect(a).not.toHaveProperty("extra");
    expect([a.pass, a.exitClass, b.pass, b.exitClass]).toEqual([true, "pass", false, "G2-no-edit"]);
  }));
});

it("refuses a nested gate-d/node_modules typescript instead of loading it (Codex review of #552)", () => {
  // A verifier bundle whose gate-d/ holds its own typescript: a bare import would bind that one.
  const bundle = tmp("gd-ext-bundle-");
  mkdirSync(join(bundle, "gate-d", "node_modules", "typescript"), { recursive: true });
  cpSync(join(REAL_ROOT, "gate-d", "io-gate.mjs"), join(bundle, "gate-d", "io-gate.mjs"));
  const marker = join(bundle, "nested-loaded");
  writeFileSync(join(bundle, "gate-d", "node_modules", "typescript", "package.json"), '{"name":"typescript","main":"index.js"}');
  writeFileSync(join(bundle, "gate-d", "node_modules", "typescript", "index.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); module.exports = {};`);
  symlinkSync(join(REAL_ROOT, "node_modules"), join(bundle, "node_modules"));
  const seed = join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass", "repo");
  const r = spawnSync(process.execPath, [join(bundle, "gate-d", "io-gate.mjs"), join(bundle, "node_modules"), seed, seed], {
    encoding: "utf8",
  });
  // Exit 2 (setup error, a runner failure): check.sh's helpers would bind that nested compiler.
  expect(r.status, r.stderr).toBe(2);
  expect(r.stderr).toContain("helpers would load typescript");
  expect(existsSync(marker)).toBe(false);
  // A partial install (no package.json) still shadows the pinned compiler for the helpers.
  rmSync(join(bundle, "gate-d", "node_modules", "typescript", "package.json"));
  const partial = spawnSync(process.execPath, [join(bundle, "gate-d", "io-gate.mjs"), join(bundle, "node_modules"), seed, seed], {
    encoding: "utf8",
  });
  expect(partial.status, partial.stderr).toBe(2);
  expect(existsSync(marker)).toBe(false);
  // An empty nested node_modules is harmless: the helpers still resolve the pinned compiler.
  rmSync(join(bundle, "gate-d", "node_modules", "typescript"), { recursive: true });
  const ok = spawnSync(process.execPath, [join(bundle, "gate-d", "io-gate.mjs"), join(bundle, "node_modules"), seed, seed], {
    encoding: "utf8",
  });
  expect(ok.status, ok.stderr).toBe(0);
});

it("a verifier copied without its node_modules is a setup error (exit 2), not a violation (Codex review of #552)", () => {
  const bundle = tmp("gd-ext-bundle-");
  mkdirSync(join(bundle, "gate-d"));
  cpSync(join(REAL_ROOT, "gate-d", "io-gate.mjs"), join(bundle, "gate-d", "io-gate.mjs"));
  const r = spawnSync(process.execPath, [join(bundle, "gate-d", "io-gate.mjs"), join(REAL_ROOT, "node_modules"), ".", "."], {
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(2);
  expect(r.stderr).toContain("toolchain must match the verifier installation");
});

it.each([["seed", 0], ["work", 1]])("a missing %s directory is an io-gate setup error (Codex review of #552)", (_label, which) => {
  const seed = join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass", "repo");
  const dirs = [seed, seed];
  dirs[which as number] = join(tmp("gd-ext-missing-"), "absent");
  const r = spawnSync(process.execPath, [join(REAL_ROOT, "gate-d", "io-gate.mjs"), join(REAL_ROOT, "node_modules"), ...dirs], {
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(2);
});

it("requires the I/O gate's own TypeScript installation", () => {
  const wrongToolchain = tmp("gd-ext-unused-toolchain-");
  const r = spawnSync(process.execPath, [join(REAL_ROOT, "gate-d", "io-gate.mjs"), wrongToolchain, ".", "."], {
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(2);
  expect(r.stderr).toContain("toolchain must match the verifier installation");
});

describe("scripts/gate-d-code-loop.py external task root (INFER-521)", { timeout: 60_000 }, () => {
  function codeLoop(repo: string, args: string[], env: Record<string, string> = {}) {
    cpSync(join(REAL_ROOT, "scripts", "gate-d-code-loop.py"), join(repo, "scripts", "gate-d-code-loop.py"));
    const work = tmp("gd-ext-cl-");
    return spawnSync("python3", [join(repo, "scripts", "gate-d-code-loop.py"), ...args], {
      encoding: "utf8",
      env: cleanEnv({ GATE_D_CL_REPO: repo, GATE_D_CL_RESULTS: join(work, "cl.jsonl"), ...env }),
    });
  }

  it("lists and scores the external corpus without credentials", () => {
    const repo = fixtureRepo();
    const root = corpus();
    let r = codeLoop(repo, ["--tasks-root", root, "--list-tasks"]);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ corpusRevision: "gate-d-r3", tasks: [TASK_A, TASK_B] });
    r = codeLoop(repo, ["--scoreboard-only"], { GATE_D_TASKS_ROOT: root });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("no acceptance gate");
    expect(r.stdout).toContain('"verdict": "REPORT"');
  });

  it.each([125, 126, 127])("excludes legacy external grader exit %i from completed results (INFER-529)", (checkExit) => {
    const repo = fixtureRepo();
    const root = corpus();
    const results = join(tmp("gd-ext-cl-"), "cl.jsonl");
    const rows = [TASK_A, TASK_B].map((id, index) => JSON.stringify({
      id,
      corpusRevision: "gate-d-r3",
      taskRevision: treeDigest(join(root, id)),
      holdout: false,
      passed: false,
      check_exit: index === 0 ? checkExit : 1,
    }));
    writeFileSync(results, rows.join("\n") + "\n");

    const r = codeLoop(repo, ["--tasks-root", root, "--scoreboard-only"], { GATE_D_CL_RESULTS: results });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`${TASK_A}: MISSING`);
    expect(r.stdout).toContain('"completed": 1');
    expect(r.stdout).toContain('"passed": 0');
  });

  it("defaults to the checkout that holds the script", () => {
    const repo = fixtureRepo();
    const root = corpus();
    cpSync(join(REAL_ROOT, "scripts", "gate-d-code-loop.py"), join(repo, "scripts", "gate-d-code-loop.py"));
    const r = spawnSync("python3", [join(repo, "scripts", "gate-d-code-loop.py"), "--tasks-root", root, "--list-tasks"], {
      encoding: "utf8", env: cleanEnv({ GATE_D_CL_RESULTS: join(tmp("gd-ext-cl-"), "cl.jsonl") }),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ tasks: [TASK_A, TASK_B] });
  });

  it("re-verifies the task before writing a start-refused row (Codex round 4)", async () => {
    const repo = fixtureRepo();
    const root = corpus();
    const home = tmp("gd-ext-home-");
    writeFileSync(join(home, ".scout-maintenance.env"), "KEY=hs_owner_test\n");
    // A stub gateway that edits the task while refusing the start.
    const server = join(home, "gw.py");
    writeFileSync(server, `import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        with open(sys.argv[2], "a") as f: f.write("tampered\\n")
        body = json.dumps({"result": {"content": [{"text": json.dumps({"refusal": "busy"})}]}}).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
`);
    const { spawn } = await import("node:child_process");
    const gw = spawn("python3", [server, "x", join(root, TASK_A, "INSTRUCTION.md")], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const port = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("stub gateway did not start within 10 s")), 10_000);
        gw.once("error", (e) => { clearTimeout(timer); reject(e); });
        gw.once("exit", (code) => { clearTimeout(timer); reject(new Error(`stub gateway exited (${code})`)); });
        gw.stdout!.once("data", (d) => { clearTimeout(timer); resolve(String(d).trim()); });
      });
      const results = join(tmp("gd-ext-cl-"), "cl.jsonl");
      cpSync(join(REAL_ROOT, "scripts", "gate-d-code-loop.py"), join(repo, "scripts", "gate-d-code-loop.py"));
      const r = spawnSync("python3", [join(repo, "scripts", "gate-d-code-loop.py"), "--tasks-root", root, TASK_A], {
        encoding: "utf8",
        env: cleanEnv({ HOME: home, GATE_D_CL_REPO: repo, GATE_D_CL_RESULTS: results,
          GATE_D_CL_GATEWAY: `http://127.0.0.1:${port}/mcp` }),
        timeout: 60_000,
      });
      expect(r.status, r.stderr).toBe(9);
      expect(r.stderr).toContain("changed during a refused start");
      expect(existsSync(results) ? readFileSync(results, "utf8").trim() : "").toBe("");
    } finally {
      gw.kill();
    }
  });

  /** A unified diff of `edits` (path -> new content) against TASK_A's seed, as the gateway returns it. */
  function seedDiff(root: string, edits: Record<string, string>): string {
    const d = tmp("gd-ext-diff-");
    cpSync(join(root, TASK_A, "repo"), d, { recursive: true });
    git(d, "init", "-q", "--template=");
    git(d, "add", "-A");
    git(d, "commit", "-q", "-m", "seed");
    for (const [rel, content] of Object.entries(edits)) writeFileSync(join(d, rel), content);
    return git(d, "diff");
  }

  /**
   * The grading path end to end (INFER-529): a stub MCP gateway accepts the start, reports the loop
   * done and returns `diff`; the runner applies it to a pristine seed copy and grades it locally.
   */
  async function gradeThroughStub(repo: string, root: string, diff: string, env: Record<string, string> = {}) {
    const home = tmp("gd-ext-home-");
    writeFileSync(join(home, ".scout-maintenance.env"), "KEY=hs_owner_test\n");
    writeFileSync(join(home, "diff.patch"), diff);
    const server = join(home, "gw.py");
    writeFileSync(server, `import http.server, json, sys
diff = open(sys.argv[1]).read()
# Shaped like the gateway's real responses (CODE_LOOP_START_OUTPUT_SCHEMA): a cl- work id and the
# terminal status "completed".
WID = "cl-20261206-0123abcd"  # the gateway's cl-YYYYMMDD-<8 hex> form
replies = {"code_loop_start": {"work_id": WID, "status": "running"},
           "code_loop_status": {"status": "completed"},
           "code_loop_result": {"status": "completed", "diff": diff, "summary": "stub"}}
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        name, arguments = req["params"]["name"], req["params"]["arguments"]
        # Like the gateway, status and result look the work id up.
        if name != "code_loop_start" and arguments.get("work_id") != WID:
            reply = {"refusal": "unknown work_id"}
        else:
            reply = replies.get(name, {"refusal": "unknown tool"})
        body = json.dumps({"result": {"content": [{"text": json.dumps(reply)}]}}).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
`);
    const { spawn } = await import("node:child_process");
    const gw = spawn("python3", [server, join(home, "diff.patch")], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      // Fail fast if the stub cannot start (for example, no loopback bind in a sandbox).
      const port = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("stub gateway did not start within 10 s")), 10_000);
        gw.once("error", (e) => { clearTimeout(timer); reject(e); });
        gw.once("exit", (code) => { clearTimeout(timer); reject(new Error(`stub gateway exited (${code})`)); });
        gw.stdout!.once("data", (d) => { clearTimeout(timer); resolve(String(d).trim()); });
      });
      const results = join(tmp("gd-ext-cl-"), "cl.jsonl");
      cpSync(join(REAL_ROOT, "scripts", "gate-d-code-loop.py"), join(repo, "scripts", "gate-d-code-loop.py"));
      const r = spawnSync("python3", [join(repo, "scripts", "gate-d-code-loop.py"), "--tasks-root", root, TASK_A], {
        encoding: "utf8",
        env: cleanEnv({ HOME: home, GATE_D_CL_REPO: repo, GATE_D_CL_RESULTS: results, GATE_D_CL_POLL_S: "0.05",
          GATE_D_CL_GATEWAY: `http://127.0.0.1:${port}/mcp`, ...env }),
        timeout: 120_000,
      });
      const rows = existsSync(results)
        ? readFileSync(results, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];
      return { r, rows, results };
    } finally {
      gw.kill();
    }
  }

  const SOLVED = "export function sum(xs: number[]): number {\n  return xs.reduce((acc, x) => acc + x, 0);\n}\n";
  const SPAWNS = 'import { execSync } from "node:child_process";\n' +
    "export function sum(xs: number[]): number {\n  execSync(\"true\");\n  return xs.reduce((acc, x) => acc + x, 0);\n}\n";

  it("grades a returned diff: applied, at-stop measured, check.sh passes (INFER-529)", async () => {
    const repo = fixtureRepo();
    const root = corpus();
    const { r, rows } = await gradeThroughStub(repo, root, seedDiff(root, { "src/sum.ts": SOLVED }));
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: TASK_A, applied: true, io_gate: "pass", check_exit: 0, check_tail: "pass",
      passed: true, atStopTypecheck: "passed", atStopVisibleTests: "none", detectableFailureAtStop: false });
    expect(rows[0]).not.toHaveProperty("scope");
  });

  it("scores R3-io ahead of an out-of-scope change, as run.sh does (INFER-529)", async () => {
    const repo = fixtureRepo();
    const root = corpus();
    const diff = seedDiff(root, { "src/sum.ts": SPAWNS, "tsconfig.json": "{}\n" });
    const { r, rows } = await gradeThroughStub(repo, root, diff);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(rows[0]).toMatchObject({ applied: true, io_gate: "R3-io", scope: "G0-files", check_exit: null,
      check_tail: "R3-io", passed: false, atStopTypecheck: null });
  });

  it("a scope check that cannot run is a runner failure even when R3-io also fails (INFER-529)", async () => {
    const repo = fixtureRepo();
    const root = corpus();
    // The fixture checkout's own corpus module, so the failure is injected without touching the runner.
    appendFileSync(join(repo, "gate-d", "gate_d_corpus.py"),
      "\n\ndef scope_violations(task_dir, work_dir):\n    raise OSError('injected: workspace unreadable')\n");
    const { r, rows, results } = await gradeThroughStub(repo, root, seedDiff(root, { "src/sum.ts": SPAWNS }));
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(rows[0]).toMatchObject({ io_gate: "R3-io", scope: "grade-error", check_exit: null,
      check_tail: "grade-error", passed: false });
    // Not a completed task: resume retries it and the scoreboard leaves it out.
    const board = codeLoop(repo, ["--tasks-root", root, "--scoreboard-only"], { GATE_D_CL_RESULTS: results });
    expect(board.status, board.stderr).toBe(0);
    expect(board.stdout).toContain(`${TASK_A}: MISSING`);
    expect(board.stdout).toContain('"completed": 0');
  });

  it("refuses a malformed hidden-oracle path before any work (Codex review of #552)", () => {
    const repo = fixtureRepo();
    const root = corpus();
    const meta = JSON.parse(readFileSync(join(root, TASK_A, "meta.json"), "utf8"));
    for (const bad of [["test/sum.oracle.ts"], [], null, "", undefined]) {
      Object.assign(meta, { hiddenOracle: true, oracleCmd: bad });
      writeFileSync(join(root, TASK_A, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
      writeManifest(root);
      const r = codeLoop(repo, ["--tasks-root", root, "--list-tasks"]);
      expect(r.status, `${JSON.stringify(bad)}: ${r.stderr}`).toBe(9);
      expect(r.stderr).toContain("'oracleCmd' must be a path");
    }
  });

  it("refuses escaping or absolute hidden-oracle paths (INFER-527)", () => {
    const repo = fixtureRepo();
    const root = corpus();
    const meta = JSON.parse(readFileSync(join(root, TASK_A, "meta.json"), "utf8"));
    for (const bad of ["../escape.ts", "/abs/oracle.ts", "a/../b.ts", "test/ok.ts\nrm", "node_modules/x/index.js", ".git/hooks/x", "./oracle.ts", ".arm.log"]) {
      Object.assign(meta, { hiddenOracle: "oracle/hidden.ts", oracleCmd: bad });
      writeFileSync(join(root, TASK_A, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
      writeManifest(root);
      const r = codeLoop(repo, ["--tasks-root", root, "--list-tasks"]);
      expect(r.status, `${JSON.stringify(bad)}: ${r.stderr}`).toBe(9);
      expect(r.stderr).toContain("'oracleCmd' must");
    }
    for (const badHidden of ["../secret.ts", "/abs/secret.ts", "./secret.ts", true, ["oracle/x.ts"]]) {
      Object.assign(meta, { hiddenOracle: badHidden, oracleCmd: "test/sum.oracle.ts" });
      writeFileSync(join(root, TASK_A, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
      writeManifest(root);
      const r = codeLoop(repo, ["--tasks-root", root, "--list-tasks"]);
      expect(r.status, `hiddenOracle=${JSON.stringify(badHidden)}: ${r.stderr}`).toBe(9);
      expect(r.stderr).toContain("'hiddenOracle' must");
    }
  });

  it("excludes start-refused rows from completion and marks scoreboard INCOMPLETE (INFER-527)", () => {
    const repo = fixtureRepo();
    const root = corpus();
    const results = join(tmp("gd-ext-cl-"), "cl.jsonl");
    const rows = [
      {
        id: TASK_A,
        corpusRevision: "gate-d-r3",
        taskRevision: treeDigest(join(root, TASK_A)),
        holdout: false,
        status: "start-refused",
        passed: false,
      },
      {
        id: TASK_B,
        corpusRevision: "gate-d-r3",
        taskRevision: treeDigest(join(root, TASK_B)),
        holdout: false,
        status: "done",
        passed: true,
        check_exit: 0,
      },
    ];
    writeFileSync(results, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const r = codeLoop(repo, ["--tasks-root", root, "--scoreboard-only"], { GATE_D_CL_RESULTS: results });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`${TASK_A}: MISSING`);
    expect(r.stdout).toContain("REPORT (INCOMPLETE)");
    expect(r.stdout).toContain('"completed": 1');
    expect(r.stdout).toContain('"incomplete": true');
  });

  it("both runners refuse a nested gate-d typescript before any arm or remote work (Codex review of #552)", () => {
    const repo = fixtureRepo();
    const root = corpus();
    mkdirSync(join(repo, "gate-d", "node_modules", "typescript"), { recursive: true });
    writeFileSync(join(repo, "gate-d", "node_modules", "typescript", "package.json"), '{"name":"typescript"}');
    const { bin, log } = fakeBin(root);
    const shell = runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(shell.res.status, shell.res.stderr).toBe(3);
    expect(shell.res.stderr).toContain("R3-io gate cannot run");
    expect(calls(log).length).toBe(0);
    const home = tmp("gd-ext-home-");
    writeFileSync(join(home, ".scout-maintenance.env"), "KEY=hs_owner_test\n");
    const r = codeLoop(repo, ["--tasks-root", root, TASK_A], { HOME: home, GATE_D_CL_GATEWAY: "http://127.0.0.1:9/mcp" });
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain("R3-io gate cannot run");
  });

  it("the code-loop runner probes the I/O gate with the grading NODE_OPTIONS (Codex round 15 on #552)", () => {
    const repo = fixtureRepo();
    const root = corpus();
    const dump = join(tmp("gd-ext-io-env-"), "io-env.txt");
    // A gate that cannot run stops the runner with exit 3; it must have seen the grading options.
    writeFileSync(join(repo, "gate-d", "io-gate.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(dump)}, JSON.stringify({ opts: process.env.NODE_OPTIONS ?? null }) + "\\n");
process.exit(2);
`);
    const home = tmp("gd-ext-home-");
    writeFileSync(join(home, ".scout-maintenance.env"), "KEY=hs_owner_test\n");
    const r = codeLoop(repo, ["--tasks-root", root, TASK_A], { HOME: home, GATE_D_CL_GATEWAY: "http://127.0.0.1:9/mcp" });
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain("R3-io gate cannot run");
    expect(JSON.parse(readFileSync(dump, "utf8").trim()).opts).toMatch(/^--disallow-code-generation-from-strings --import=/);
  });

  it("a non-UTF-8 file name in a task is an integrity refusal, not a crash (Codex review of #552)", (ctx) => {
    const repo = fixtureRepo();
    const root = corpus();
    // Exit 42 exactly when the filesystem rejects the name with this platform's EILSEQ (macOS APFS):
    // skip visibly there; any other setup failure fails the test.
    const made = spawnSync("python3", ["-c", [
      "import errno, os, sys",
      "try: open(os.path.join(os.fsencode(sys.argv[1]), b'bad\\xff.ts'), 'wb').close()",
      "except OSError as e: sys.exit(42 if e.errno == errno.EILSEQ else 1)",
    ].join("\n"), join(root, TASK_A, "repo")], { encoding: "utf8" });
    if (made.status === 42) ctx.skip();
    expect(made.status, made.stderr).toBe(0);
    const r = codeLoop(repo, ["--tasks-root", root, "--list-tasks"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toContain("Traceback");
    expect(r.stderr).toContain("not valid UTF-8");
  });

  it("refuses a task whose edit list is malformed before any remote work (Codex review of #552)", () => {
    const repo = fixtureRepo();
    const root = corpus();
    const meta = JSON.parse(readFileSync(join(root, TASK_A, "meta.json"), "utf8"));
    meta.edit = [{ path: "src/sum.ts" }];
    writeFileSync(join(root, TASK_A, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
    writeManifest(root);
    const home = tmp("gd-ext-home-");
    writeFileSync(join(home, ".scout-maintenance.env"), "KEY=hs_owner_test\n");
    // Port 9 (discard) is never reached: the task is refused first.
    const r = codeLoop(repo, ["--tasks-root", root, TASK_A], { HOME: home, GATE_D_CL_GATEWAY: "http://127.0.0.1:9/mcp" });
    // Refused as an integrity failure (exit 9, as run.sh) while the corpus loads, before any work.
    expect(r.status, r.stderr).toBe(9);
    expect(r.stderr).toContain("'edit' must be a list of paths");
    // run.sh refuses it through the same check, before the arm.
    const { bin, log } = fakeBin(root);
    const shell = runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(shell.res.status).toBe(9);
    expect(shell.res.stderr).toContain("'edit' must be a list of paths");
    expect(calls(log).length).toBe(0);
  });

  it("reports a bad poll setting as a configuration error even without credentials (Codex review of #552)", () => {
    const repo = fixtureRepo();
    const root = corpus();
    const r = codeLoop(repo, ["--tasks-root", root, TASK_A], { HOME: tmp("gd-ext-home-"), GATE_D_CL_POLL_S: "bad" });
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain("GATE_D_CL_POLL_S");
  });

  it.each(["0", "-1", "2m", "", "86401"])("refuses AT_STOP_CAP_S=%j before any task (INFER-529)", (cap) => {
    const repo = fixtureRepo();
    const root = corpus();
    const home = tmp("gd-ext-home-");
    writeFileSync(join(home, ".scout-maintenance.env"), "KEY=hs_owner_test\n");
    const r = codeLoop(repo, ["--tasks-root", root, TASK_A], { HOME: home, AT_STOP_CAP_S: cap,
      GATE_D_CL_GATEWAY: "http://127.0.0.1:9/mcp" });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("AT_STOP_CAP_S must be a positive whole number");
  });

  it("refuses sealed tasks without the opt-in and a root inside the checkout", () => {
    const repo = fixtureRepo();
    const sealed = corpus({ split: "sealed" });
    let r = codeLoop(repo, ["--tasks-root", sealed, "--list-tasks"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--include-holdout");
    r = codeLoop(repo, ["--tasks-root", sealed, "--include-holdout", "--list-tasks"]);
    expect(r.status, r.stderr).toBe(0);
    const inside = join(repo, "external");
    cpSync(corpus(), inside, { recursive: true });
    r = codeLoop(repo, ["--tasks-root", inside, "--list-tasks"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("overlaps this checkout");
  });
});

describe("gate-d/sweep.sh external task root (INFER-521)", { timeout: 240_000 }, () => {
  it.concurrent("resumes and summarizes by corpus revision and task digest", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root);
    const work = tmp("gd-ext-sweep-");
    const env = {
      GATE_D_TASKS_ROOT: root, ARMS: "pi", SEEDS: "1",
      GATE_D_OUT: join(work, "rows.jsonl"), GATE_D_LOG: join(work, "sweep.log"),
    };
    let r = await runGateD(repo, bin, env, [], "sweep.sh");
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(calls(log)).toHaveLength(2);
    expect(r.res.stdout).toContain("gate-d-r3 pi/m [prompt=none]: 1/2 pass");

    r = await runGateD(repo, bin, env, [], "sweep.sh");
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(calls(log)).toHaveLength(2);

    // Re-generating task B (new content, new manifest digest) re-runs only task B, and its old row
    // no longer counts in the summary.
    appendFileSync(join(root, TASK_B, "INSTRUCTION.md"), "\nRegenerated.\n");
    writeManifest(root);
    r = await runGateD(repo, bin, env, [], "sweep.sh");
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(calls(log).map((c) => c.task)).toEqual([TASK_A, TASK_B, TASK_B]);
    expect(r.res.stdout).toContain("gate-d-r3 pi/m [prompt=none]: 1/2 pass");
    expect(rows(env.GATE_D_OUT)).toHaveLength(3);
  }));

  it.concurrent("does not count rows whose R3-io gate could not run, so a repaired sweep finishes", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root);
    const work = tmp("gd-ext-sweep-");
    const env = {
      GATE_D_TASKS_ROOT: root, ARMS: "pi", SEEDS: "1",
      GATE_D_OUT: join(work, "rows.jsonl"), GATE_D_LOG: join(work, "sweep.log"),
    };
    const gate = join(repo, "gate-d", "io-gate.mjs");
    const original = readFileSync(gate);
    writeFileSync(gate, "if (process.argv[3] === process.argv[4]) process.exit(0); // passes the startup probe\nthrow new Error('broken gate');\n");
    let r = await runGateD(repo, bin, env, [], "sweep.sh");
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(rows(env.GATE_D_OUT).map((x) => x.exitClass)).toEqual(["R3-io-error", "R3-io-error"]);
    expect(r.res.stdout).not.toContain("pass");
    writeFileSync(gate, original);
    r = await runGateD(repo, bin, env, [], "sweep.sh");
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(calls(log)).toHaveLength(4);
    expect(r.res.stdout).toContain("gate-d-r3 pi/m [prompt=none]: 1/2 pass");
  }));

  it.concurrent("never counts validation rows toward a sealed run of the same task bytes", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin, log } = fakeBin(root);
    const work = tmp("gd-ext-sweep-");
    const env = {
      GATE_D_TASKS_ROOT: root, ARMS: "pi", SEEDS: "1",
      GATE_D_OUT: join(work, "rows.jsonl"), GATE_D_LOG: join(work, "sweep.log"),
    };
    let r = await runGateD(repo, bin, env, [], "sweep.sh");
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(calls(log)).toHaveLength(2);
    // Same task bytes and digests, now under a sealed manifest.
    writeManifest(root, "gate-d-r3", "sealed");
    r = await runGateD(repo, bin, { ...env, GATE_D_INCLUDE_HOLDOUT: "1", GATE_D_ACCEPT_UNISOLATED_SEALED: "1" }, [], "sweep.sh");
    expect(r.res.status, r.res.stderr).toBe(0);
    expect(calls(log)).toHaveLength(4);
    expect(rows(env.GATE_D_OUT).map((x) => x.holdout)).toEqual([false, false, true, true]);
  }));

  it.concurrent("aborts without a row when the manifest changes after the sweep pinned it", () => withTmp(async ({ tmp, fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    // The first arm rewrites the manifest: its own post-arm check refuses, before any row.
    const { bin, log } = fakeBin(root,
      `const m = path.join(root, "corpus-manifest.json"); fs.writeFileSync(m, fs.readFileSync(m, "utf8") + " ");`);
    const work = tmp("gd-ext-sweep-");
    const { res } = await runGateD(repo, bin, {
      GATE_D_TASKS_ROOT: root, ARMS: "pi", SEEDS: "1",
      GATE_D_OUT: join(work, "rows.jsonl"), GATE_D_LOG: join(work, "sweep.log"),
    }, [], "sweep.sh");
    expect(res.status).toBe(9);
    expect(res.stdout + res.stderr).toContain("changed since it was pinned");
    expect(calls(log)).toHaveLength(1);
    expect(rows(join(work, "rows.jsonl"))).toEqual([]);
  }));
});

describe("gate-d/check.sh single-pass manifest parser (INFER-785)", () => {
  const CHECK_SH = join(REAL_ROOT, "gate-d", "check.sh");
  const TASK_01 = join(REAL_ROOT, "gate-d", "tasks", "01-make-failing-test-pass");

  function prepareCheckTask(mutateMeta: (metaPath: string) => void): { taskDir: string; workDir: string } {
    const taskDir = tmp("gd-check-task-");
    cpSync(TASK_01, taskDir, { recursive: true });
    mutateMeta(join(taskDir, "meta.json"));
    const workDir = tmp("gd-check-work-");
    cpSync(join(taskDir, "repo"), workDir, { recursive: true });
    cpSync(join(taskDir, "solution"), workDir, { recursive: true });
    symlinkSync(join(REAL_ROOT, "node_modules"), join(workDir, "node_modules"));
    return { taskDir, workDir };
  }

  function runCheck(taskDir: string, workDir: string) {
    return spawnSync("bash", [CHECK_SH, taskDir, workDir], { encoding: "utf8", env: cleanEnv() });
  }

  it("handles newlines, quotes, and spaces in structural assertions", () => {
    const { taskDir, workDir } = prepareCheckTask((metaPath) => {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      meta.structural = "msg='hello \"world\"'\n[ \"$msg\" = 'hello \"world\"' ]";
      writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
    });
    const res = runCheck(taskDir, workDir);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("PASS");
  });

  it("fails closed with G0-meta on missing or malformed meta.json", () => {
    for (const mutate of [
      (p: string) => unlinkSync(p),
      (p: string) => writeFileSync(p, "{not json"),
      (p: string) => writeFileSync(p, "[]\n"),
    ]) {
      const { taskDir, workDir } = prepareCheckTask(mutate);
      const res = runCheck(taskDir, workDir);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toContain("FAIL[G0-meta]");
    }
  });

  it("rejects embedded NUL bytes that could spoof NUL-delimited framing", () => {
    const { taskDir, workDir } = prepareCheckTask((metaPath) => {
      writeFileSync(metaPath, JSON.stringify({
        hiddenOracle: "fake_hidden\u0000fake_oracle",
        oracleCmd: "fake_struct",
        structural: "fake_af",
        testAssertionGate: { file: "fake_as", subject: "0", minimum: "1" },
        edit: ["2"],
        oracleFiles: ["real_oracle"],
      }) + "\n");
    });
    const res = runCheck(taskDir, workDir);
    expect(res.status).not.toBe(0);
    expect(res.stdout).toContain("FAIL[G0-meta]");
  });

  it.each<unknown>(["bad", true, 123, ["x"], null, { file: "a.ts" }])(
    "fails closed with G0-meta on malformed testAssertionGate=%j",
    (badGate) => {
      const { taskDir, workDir } = prepareCheckTask((metaPath) => {
        const meta = JSON.parse(readFileSync(metaPath, "utf8"));
        meta.testAssertionGate = badGate;
        writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
      });
      const res = runCheck(taskDir, workDir);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toContain("FAIL[G0-meta]");
    },
  );

  it.each<[string, unknown]>([
    ["edit", false],
    ["edit", 0],
    ["edit", ""],
    ["edit", {}],
    ["edit", null],
    ["oracleFiles", false],
    ["oracleFiles", 0],
    ["oracleFiles", ""],
    ["oracleFiles", {}],
    ["oracleFiles", null],
  ])("fails closed with G0-meta on falsy non-list %s=%j", (field, badVal) => {
    const { taskDir, workDir } = prepareCheckTask((metaPath) => {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      meta[field] = badVal;
      writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
    });
    const res = runCheck(taskDir, workDir);
    expect(res.status).not.toBe(0);
    expect(res.stdout).toContain("FAIL[G0-meta]");
  });

  it("propagates FAIL[G0-meta] through run.sh on external runs without rewriting to check-fail", () => withTmp(async ({ fixtureRepo, corpus, fakeBin, runGateD }) => {
    const repo = fixtureRepo();
    const root = corpus();
    const { bin } = fakeBin(root);
    // Stub check.sh to emit FAIL[G0-meta] so run.sh's external-run exit-class allowlist is exercised.
    writeFileSync(join(repo, "gate-d", "check.sh"), "#!/usr/bin/env bash\necho 'FAIL[G0-meta]: malformed manifest'\nexit 1\n");
    const { res, out } = await runGateD(repo, bin, { GATE_D_TASKS_ROOT: root }, ["pi", TASK_A]);
    expect(res.status, res.stderr).toBe(0);
    expect(rows(out)[0]).toMatchObject({ task: TASK_A, pass: false, exitClass: "G0-meta" });
  }));
});
