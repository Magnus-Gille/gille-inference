import { afterAll, beforeAll, describe, expect, it, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Every case runs against a disposable git checkout of gate-d/, never the developer's checkout:
// run.sh restores fixtures with `git checkout`/`git clean` when it detects drift, and that must only
// ever touch a throwaway tree.
const REAL_ROOT = process.cwd();
const VARIANT = "verify-before-done.md";
const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Fixtures are created under the test process's temp dir; refuse one inside this checkout. Compare
// directory identities while walking up, so a case alias on a case-insensitive volume is caught.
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

/** The caller's environment minus every Git override, so fixture Git can only touch the fixture. */
// The stub arms here log to and read from paths outside the work dir, which the sandbox exists to
// prevent, so these suites turn it off; tests/gate-d-sandbox.test.ts covers runs with it on.
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k.startsWith("GATE_D_") || k === "KEEP_WORK") continue;
    env[k] = v;
  }
  // No user or system Git configuration (hooks, identities, rewrites, attributes) in fixture Git.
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

// The fixture tree is identical for every case, so it is built once (INFER-785) and copied into
// each test's temp dir; the node_modules symlink is per-test because it points at this checkout.
let cachedFixtureTemplate: string | null = null;
beforeAll(() => {
  const template = realpathSync(mkdtempSync(join(TMP_PARENT, "gd-fixture-template-")));
  try {
    cpSync(join(REAL_ROOT, "gate-d"), join(template, "gate-d"), { recursive: true });
    mkdirSync(join(template, "scripts"));
    for (const f of ["pi-benchmark-telemetry.ts", "pi-verification-telemetry.ts"]) cpSync(join(REAL_ROOT, "scripts", f), join(template, "scripts", f));
    // The real package.json declares ESM; without it tsx would load the telemetry collector as CJS.
    cpSync(join(REAL_ROOT, "package.json"), join(template, "package.json"));
    writeFileSync(join(template, ".gitignore"), "node_modules\ndata/\n");
    git(template, "init", "-q", "--template=");
    const top = realpathSync(git(template, "rev-parse", "--show-toplevel").trim());
    if (top !== template) throw new Error(`fixture git top level escaped to ${top}`);
    git(template, "add", "-A");
    git(template, "commit", "-q", "-m", "fixture");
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
  const repo = tmp("gd-fixture-");
  cpSync(cachedFixtureTemplate!, repo, { recursive: true });
  symlinkSync(join(REAL_ROOT, "node_modules"), join(repo, "node_modules"));
  return repo;
}

/** Fake arm executables that record their argv (and, for pi, the exact prompt bytes received). */
function fakeBin(script = ""): { bin: string; log: string } {
  const bin = tmp("gd-bin-");
  const log = join(bin, "calls.jsonl");
  for (const name of ["pi", "aider", "opencode", "qwen"]) {
    writeFileSync(
      join(bin, name),
      `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const i = args.indexOf("--append-system-prompt");
let prompt = null;
if (i >= 0) { try { prompt = fs.readFileSync(args[i + 1], "utf8"); } catch (e) { prompt = null; } }
const seeded = require("child_process").spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"]).status === 0;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, args, prompt, seeded }) + "\\n");
${script}
`,
    );
    chmodSync(join(bin, name), 0o755);
  }
  return { bin, log };
}

function calls(log: string): Array<{ name: string; args: string[]; prompt: string | null; seeded: boolean }> {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function runGateD(repo: string, bin: string, env: Record<string, string>, args: string[], script = "run.sh") {
  const work = tmp("gd-work-");
  const out = join(work, "rows.jsonl");
  const res = spawnSync("bash", [join(repo, "gate-d", script), ...args], {
    cwd: repo,
    encoding: "utf8",
    env: cleanEnv({
      GW_KEY: "test-key",
      GW: "http://127.0.0.1:9/v1",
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

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const TASK = "01-make-failing-test-pass";

describe("gate-d/run.sh pi prompt variants (INFER-519)", { timeout: 120_000 }, () => {
  it.each([
    ["../secret.md", "bare file name"],
    [".hidden.md", "bare file name"],
    ["missing-variant.md", "no such prompt variant committed"],
  ])("rejects %s before any arm runs", (value, message) => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: value }, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(message);
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("rejects untracked, edited and symlinked prompt files", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const prompts = join(repo, "gate-d", "prompts");

    writeFileSync(join(prompts, "untracked.md"), "not committed\n");
    let r = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: "untracked.md" }, ["pi", TASK]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("no such prompt variant committed");

    writeFileSync(join(prompts, VARIANT), "edited in the working tree\n");
    r = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: VARIANT }, ["pi", TASK]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("differs from HEAD");
    git(repo, "checkout", "-q", "--", "gate-d/prompts");

    const outside = join(tmp("gd-outside-"), "outside.md");
    writeFileSync(outside, "content from outside the prompts directory\n");
    symlinkSync(outside, join(prompts, "linked.md"));
    git(repo, "add", "gate-d/prompts/linked.md");
    git(repo, "commit", "-q", "-m", "symlinked variant");
    r = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: "linked.md" }, ["pi", TASK]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("regular file");

    unlinkSync(join(prompts, VARIANT));
    symlinkSync(outside, join(prompts, VARIANT));
    r = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: VARIANT }, ["pi", TASK]);
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("differs from HEAD");

    expect(calls(log)).toEqual([]);
  });

  it("refuses the variant on non-pi arms", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const { res } = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: VARIANT }, ["aider", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("pi arm only");
    expect(calls(log)).toEqual([]);
  });

  it("hands pi a private snapshot by path and records the digest of exactly its bytes, across tasks and mid-run edits", () => {
    const repo = fixtureRepo();
    const promptPath = join(repo, "gate-d", "prompts", VARIANT);
    const committed = readFileSync(promptPath, "utf8");
    // Every fake pi edits the repository copy of the prompt; later tasks must still get the snapshot.
    const { bin, log } = fakeBin(`fs.writeFileSync(${JSON.stringify(promptPath)}, "tampered mid-run\\n");`);
    const { res, out } = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: VARIANT }, ["pi", "all"]);
    expect(res.status, res.stderr).toBe(0);
    const pis = calls(log).filter((c) => c.name === "pi");
    expect(pis.length).toBe(10);
    const all = rows(out);
    expect(all).toHaveLength(10);
    for (const [n, pi] of pis.entries()) {
      const value = pi.args[pi.args.indexOf("--append-system-prompt") + 1]!;
      expect(value.startsWith("/")).toBe(true);
      expect(value.startsWith(repo)).toBe(false);
      expect(pi.prompt).toBe(committed);
      expect(all[n]!.promptVariant).toBe("verify-before-done");
      expect(all[n]!.promptSha256).toBe(sha256(committed));
    }
    // The real collector ran (ESM fixture) and the run was graded, not an arm error.
    expect(all[0]!.exitClass).toBe("G2-no-edit");
    expect(typeof all[0]!.turns).toBe("number");

    // A later invocation sees the edited working tree and fails closed instead of using it.
    const again = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: VARIANT }, ["pi", TASK]);
    expect(again.res.status).toBe(3);
    expect(again.res.stderr).toContain("differs from HEAD");
  });

  it("never lets a filename-shaped prompt select another file", () => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, "gate-d", "prompts", "filename.md"), "tsconfig.json");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "filename-shaped prompt");
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: "filename.md" }, ["pi", TASK]);
    expect(res.status, res.stderr).toBe(0);
    const pi = calls(log).find((c) => c.name === "pi")!;
    const value = pi.args[pi.args.indexOf("--append-system-prompt") + 1]!;
    expect(value).not.toBe("tsconfig.json");
    expect(value.startsWith("/")).toBe(true);
    expect(pi.prompt).toBe("tsconfig.json");
    expect(rows(out).pop()!.promptSha256).toBe(sha256("tsconfig.json"));
  });

  it("fails closed without a row when the snapshot is modified during the run", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin(
      `if (i >= 0) { fs.chmodSync(args[i + 1], 0o600); fs.writeFileSync(args[i + 1], "swapped\\n"); }`,
    );
    const { res, out } = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: VARIANT }, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("prompt snapshot");
    expect(rows(out)).toEqual([]);
    const value = calls(log).find((c) => c.name === "pi")!.args.find((a) => a.includes("gd-prompt."))!;
    expect(existsSync(value)).toBe(false);
  });

  it("refuses a prompt whose digest differs from the one a sweep pinned", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const { res } = runGateD(
      repo,
      bin,
      { GATE_D_PI_APPEND_SYSTEM: VARIANT, GATE_D_EXPECT_PROMPT_SHA: `sha256:${"0".repeat(64)}` },
      ["pi", TASK],
    );
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("this sweep started with");
    expect(calls(log)).toEqual([]);
  });

  it("ignores inherited Git overrides that point at another checkout", () => {
    const victim = tmp("gd-victim-");
    git(victim, "init", "-q");
    writeFileSync(join(victim, "keep.txt"), "victim\n");
    git(victim, "add", "-A");
    git(victim, "commit", "-q", "-m", "victim");
    writeFileSync(join(victim, "uncommitted.txt"), "work in progress\n");
    const before = git(victim, "rev-parse", "HEAD");
    const repo = fixtureRepo();
    // Dirty a fixture file so run.sh's restore path (git checkout/clean) would run if it could.
    const { bin } = fakeBin(`fs.writeFileSync(${JSON.stringify(join(repo, "gate-d", "tasks", TASK, "INSTRUCTION.md"))}, "dirty\\n");`);
    const { res } = runGateD(
      repo,
      bin,
      { GATE_D_PI_APPEND_SYSTEM: VARIANT, GIT_DIR: join(victim, ".git"), GIT_WORK_TREE: victim },
      ["pi", TASK],
    );
    expect(res.status).toBe(9);
    expect(git(victim, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(victim, "uncommitted.txt"), "utf8")).toBe("work in progress\n");
    expect(git(victim, "status", "--porcelain")).toBe("?? uncommitted.txt\n");
    // The fixture, not the victim, was restored.
    expect(readFileSync(join(repo, "gate-d", "tasks", TASK, "INSTRUCTION.md"), "utf8")).not.toBe("dirty\n");
  });

  it.runIf(existsSync("/dev/full"))("exits non-zero when the result row cannot be written", () => {
    const repo = fixtureRepo();
    const { bin } = fakeBin();
    const { res } = runGateD(repo, bin, { GATE_D_OUT: "/dev/full" }, ["pi", TASK]);
    expect(res.status).toBe(4);
    expect(res.stderr).toContain("could not append the result row");
  });

  it("hands pi an absolute snapshot path even with a relative TMPDIR, and removes the snapshot afterwards", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const work = tmp("gd-rel-");
    const out = join(work, "rows.jsonl");
    mkdirSync(join(repo, "reltmp"));
    const res = spawnSync("bash", [join(repo, "gate-d", "run.sh"), "pi", TASK], {
      cwd: repo,
      encoding: "utf8",
      env: cleanEnv({
        GW_KEY: "test-key",
        TMPDIR: "reltmp",
        CDPATH: ".",
        GATE_D_WORKROOT: join(work, "gate-d-work"),
        GATE_D_OUT: out,
        GATE_D_PI_APPEND_SYSTEM: VARIANT,
        PATH: `${bin}:${process.env.PATH}`,
      }),
      timeout: 120_000,
    });
    expect(res.status, res.stderr).toBe(0);
    const pi = calls(log).find((c) => c.name === "pi")!;
    const value = pi.args[pi.args.indexOf("--append-system-prompt") + 1]!;
    expect(value.startsWith("/")).toBe(true);
    expect(pi.prompt).toBe(readFileSync(join(repo, "gate-d", "prompts", VARIANT), "utf8"));
    expect(existsSync(value)).toBe(false);
    expect(readdirSync(join(repo, "reltmp")).filter((n) => n.startsWith("gd-prompt."))).toEqual([]);
  });

  it.each([
    ["a byte-order mark", Buffer.from([0xef, 0xbb, 0xbf, 0x78]), "byte-order mark"],
    ["malformed UTF-8", Buffer.from([0x78, 0xff, 0x78]), "valid UTF-8"],
  ])("rejects a committed prompt with %s", (_label, bytes, message) => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, "gate-d", "prompts", "odd.md"), bytes);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "odd prompt");
    const { bin, log } = fakeBin();
    const { res } = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: "odd.md" }, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(message);
    expect(calls(log)).toEqual([]);
  });

  it("ignores environment-supplied Git configuration and hooks for runner-owned commits", () => {
    const repo = fixtureRepo();
    const hooks = tmp("gd-hooks-");
    const marker = join(hooks, "fired");
    writeFileSync(join(hooks, "pre-commit"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`);
    chmodSync(join(hooks, "pre-commit"), 0o755);
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(
      repo,
      bin,
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks },
      ["pi", TASK],
    );
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(calls(log).map((c) => c.seeded)).toEqual([true]);
    expect(rows(out).pop()!.exitClass).toBe("G2-no-edit");
  });

  it("ignores an inherited Git template that would exclude fixture files from the seed commit", () => {
    const repo = fixtureRepo();
    const template = tmp("gd-template-");
    mkdirSync(join(template, "info"));
    writeFileSync(join(template, "info", "exclude"), "*.ts\n*.json\n");
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, { GIT_TEMPLATE_DIR: template }, ["pi", TASK]);
    expect(res.status, res.stderr).toBe(0);
    expect(calls(log).map((c) => c.seeded)).toEqual([true]);
    expect(rows(out).pop()!.exitClass).toBe("G2-no-edit");
  });

  it("refuses to run the arm when the seed commit fails", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(
      join(bin, "git"),
      `#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = seed ] && exit 1; done\nexec ${JSON.stringify(realGit)} "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const { res, out } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("could not create the seed commit");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("aborts when the checkout has a .git entry that Git cannot read", () => {
    const repo = fixtureRepo();
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    writeFileSync(join(repo, ".git"), "gitdir: /nonexistent/gate-d-test\n");
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, {}, ["aider", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("Git cannot read it");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("resolves the default work root from a relative TMPDIR and refuses one inside the checkout", () => {
    const repo = fixtureRepo();
    const outside = tmp("gd-cwd-");
    mkdirSync(join(outside, "reltmp"));
    mkdirSync(join(repo, "reltmp"));
    const run = (cwd: string) =>
      spawnSync("bash", [join(repo, "gate-d", "run.sh"), "--print-workroot"], {
        cwd,
        encoding: "utf8",
        env: cleanEnv({ TMPDIR: "reltmp", CDPATH: "." }),
      });
    const ok = run(outside);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toBe(join(outside, "reltmp", "gate-d-work"));
    const inside = spawnSync("bash", [join(repo, "gate-d", "run.sh"), "pi", TASK], {
      cwd: repo,
      encoding: "utf8",
      env: cleanEnv({ TMPDIR: "reltmp", GW_KEY: "test-key" }),
    });
    expect(inside.status).toBe(3);
    expect(inside.stderr).toContain("INSIDE the repo");
  });

  it("aborts on a dangling .git symlink instead of treating the checkout as a plain directory", () => {
    const repo = fixtureRepo();
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    symlinkSync("/nonexistent/gate-d-test-git", join(repo, ".git"));
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, {}, ["aider", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("Git cannot read it");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("refuses a seed that differs from the committed task tree, such as an ignored leftover file", () => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, ".gitignore"), "node_modules\ndata/\ndist/\n");
    git(repo, "commit", "-q", "-am", "ignore dist");
    mkdirSync(join(repo, "gate-d", "tasks", TASK, "repo", "dist"));
    writeFileSync(join(repo, "gate-d", "tasks", TASK, "repo", "dist", "leftover.js"), "1\n");
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("could not create the seed commit");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("accepts a seed whose file names contain quotes and backslashes (INFER-520)", () => {
    const repo = fixtureRepo();
    const dir = join(repo, "gate-d", "tasks", TASK, "repo");
    writeFileSync(join(dir, 'we"ird\\name.txt'), "1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "odd names");
    const { bin, log } = fakeBin();
    const { res } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status, res.stderr).toBe(0);
    expect(calls(log).map((c) => c.seeded)).toEqual([true]);
  });

  it("accepts a seed whose own .gitignore lists node_modules (INFER-520)", () => {
    const repo = fixtureRepo();
    const dir = join(repo, "gate-d", "tasks", TASK, "repo");
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed gitignore");
    const { bin, log } = fakeBin();
    const { res } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status, res.stderr).toBe(0);
    expect(calls(log).map((c) => c.seeded)).toEqual([true]);
  });

  it("runs from a plain deployment with no .git (INFER-520)", () => {
    const repo = fixtureRepo();
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    const { bin, log } = fakeBin();
    const { res } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status, res.stderr).toBe(0);
    expect(calls(log).map((c) => c.seeded)).toEqual([true]);
  });

  it.each([["checkout", false], ["plain deployment", true]])(
    "seed check works with a BSD-style sed that rejects -z, %s (INFER-520)",
    (_label, plain) => {
      const repo = fixtureRepo();
      if (plain) rmSync(join(repo, ".git"), { recursive: true, force: true });
      const { bin, log } = fakeBin();
      const realSed = spawnSync("bash", ["-c", "command -v sed"], { encoding: "utf8" }).stdout.trim();
      writeFileSync(
        join(bin, "sed"),
        `#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in -z|-*z*) echo "sed: illegal option -- z" >&2; exit 1;; esac; done\nexec ${JSON.stringify(realSed)} "$@"\n`,
      );
      chmodSync(join(bin, "sed"), 0o755);
      const { res } = runGateD(repo, bin, {}, ["pi", TASK]);
      expect(res.status, res.stderr).toBe(0);
      expect(calls(log).map((c) => c.seeded)).toEqual([true]);
    },
  );

  it("refuses to run a task whose seed directory is missing", () => {
    const repo = fixtureRepo();
    git(repo, "rm", "-rq", `gate-d/tasks/${TASK}/repo`);
    git(repo, "commit", "-q", "-m", "drop seed");
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("could not read the committed task tree");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("refuses a work root that names the checkout through a case alias, where the volume allows one", () => {
    const repo = fixtureRepo();
    const alias = join(dirname(repo), repo.slice(dirname(repo).length + 1).toUpperCase());
    let sameDir = false;
    try {
      const a = statSync(alias);
      const b = statSync(repo);
      sameDir = a.dev === b.dev && a.ino === b.ino;
    } catch {
      sameDir = false;
    }
    if (!sameDir) return; // case-sensitive volume: no alias exists to test
    const { bin, log } = fakeBin();
    const { res } = runGateD(repo, bin, { GATE_D_WORKROOT: join(alias, "work") }, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("INSIDE the repo");
    expect(calls(log)).toEqual([]);
  });

  // The case-alias test above returns early on a case-sensitive volume (Linux CI), so exercise the
  // identity walk itself with a symlinked spelling, which a prefix comparison would not catch.
  it("path-inside.py compares directory identities, not spellings (INFER-520)", () => {
    const repo = fixtureRepo();
    const outside = tmp("gd-alias-");
    const alias = join(outside, "alias");
    symlinkSync(repo, alias);
    const subAlias = join(outside, "sub-alias");
    symlinkSync(join(repo, "gate-d"), subAlias);
    writeFileSync(join(outside, "plain-file"), "x\n");
    const guard = (path: string, cwd = outside) => {
      const r = spawnSync("python3", [join(repo, "gate-d", "path-inside.py"), path, repo], {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
      });
      // A spawn failure, timeout or signal must not pass as a status assertion.
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(Number.isInteger(r.status)).toBe(true);
      return r.status as number;
    };
    const inside = (path: string, cwd?: string) => guard(path, cwd);
    expect(inside(repo)).toBe(1);
    expect(inside(join(repo, "gate-d", "not", "yet", "created"))).toBe(1);
    expect(inside(join(alias, "work"))).toBe(1);
    expect(inside(join(alias, "gate-d", "not-yet"))).toBe(1);
    // A symlink to a directory below the checkout root: its spelled parent is outside the checkout.
    expect(inside(join(subAlias, "missing"))).toBe(1);
    expect(inside(subAlias)).toBe(1);
    // Relative candidates, including missing ones, resolve against the current directory and finish.
    expect(inside(join("rel", "missing"))).toBe(0);
    expect(inside(join("rel", "missing"), join(repo, "gate-d"))).toBe(1);
    // A regular file used as a directory is a lookup error, never "outside".
    expect(inside(join(outside, "plain-file", "work"))).toBe(2);
    expect(inside(join(outside, "plain-file"))).toBe(2);
    // A dangling symlink whose destination would be inside the checkout is refused, not walked past.
    const dangling = join(outside, "dangling");
    symlinkSync(join(repo, "gate-d", "not-created-yet"), dangling);
    expect(inside(dangling)).toBe(2);
    expect(inside(join(dangling, "work"))).toBe(2);
    // A protected "directory" that is a regular file is an invalid invocation.
    const notDir = spawnSync("python3", [join(repo, "gate-d", "path-inside.py"), outside, join(outside, "plain-file")], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(notDir.error).toBeUndefined();
    expect(notDir.status).toBe(2);
    expect(inside(join(outside, "work"))).toBe(0);
    expect(inside(dirname(repo))).toBe(0);
    // A target that cannot be read is an error, never "outside"; run.sh refuses on any non-zero status.
    const bad = spawnSync("python3", [join(repo, "gate-d", "path-inside.py"), outside, join(outside, "missing")], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(bad.error).toBeUndefined();
    expect(bad.signal).toBeNull();
    expect(bad.status).toBe(2);
  });

  // Built as a string: path.join would normalize the ".." away before run.sh ever sees it.
  it("refuses a work root whose spelling hides a lookup error that realpath would collapse (INFER-520)", () => {
    const repo = fixtureRepo();
    const outside = tmp("gd-spelled-");
    writeFileSync(join(outside, "plain-file"), "x\n");
    const { bin, log } = fakeBin();
    for (const spelled of [`${outside}/plain-file/../work`, `${outside}/missing/../plain-file/../work`]) {
      const { res, out } = runGateD(repo, bin, { GATE_D_WORKROOT: spelled }, ["pi", TASK]);
      expect(res.status, spelled).toBe(3);
      expect(res.stderr).toContain("could not be checked");
      expect(existsSync(join(outside, "work"))).toBe(false);
      expect(rows(out)).toEqual([]);
    }
    expect(calls(log)).toEqual([]);
  });

  it("aborts when the .git entry points at a bare repository, so rev-parse prints false (INFER-520)", () => {
    const repo = fixtureRepo();
    const bare = join(tmp("gd-bare-"), "bare.git");
    git(dirname(bare), "clone", "-q", "--bare", repo, bare);
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    writeFileSync(join(repo, ".git"), `gitdir: ${bare}\n`);
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("Git cannot read it");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  // The bare case above would also fail at the later status probe, so pin the output check itself:
  // a Git that prints "false" with status 0 must stop the runner before it asks for status.
  it("aborts when rev-parse succeeds but prints false, without consulting status (INFER-520)", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const gitLog = join(bin, "git-calls.log");
    writeFileSync(
      join(bin, "git"),
      `#!/usr/bin/env bash
# Skip the -c/-C option pairs gd_git passes, so only the subcommand itself is matched.
orig=("$@")
set -- "$@" --gd-end
sub=""
while [ "$1" != --gd-end ]; do
  case "$1" in -c|-C) shift 2 ;; -*) shift ;; *) sub="$1"; break ;; esac
done
if [ "$sub" = rev-parse ] && [ "$2" = --is-inside-work-tree ]; then echo PROBE >> "$GD_GIT_LOG"; echo false; exit 0; fi
[ "$sub" = status ] && echo STATUS >> "$GD_GIT_LOG"
exec "$GD_REAL_GIT" "\${orig[@]}"
`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const { res, out } = runGateD(repo, bin, { GD_GIT_LOG: gitLog, GD_REAL_GIT: realGit }, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("Git cannot read it");
    const gitCalls = readFileSync(gitLog, "utf8");
    expect(gitCalls.split("\n").filter(Boolean)).toEqual(["PROBE"]);
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("aborts on a corrupt index, where rev-parse still prints true but status fails (INFER-520)", () => {
    const repo = fixtureRepo();
    writeFileSync(join(repo, ".git", "index"), "garbage\n");
    expect(git(repo, "rev-parse", "--is-inside-work-tree").trim()).toBe("true");
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("Git cannot read it");
    expect(calls(log)).toEqual([]);
    expect(rows(out)).toEqual([]);
  });

  it("aborts without a row when git status fails after the arm runs (INFER-520)", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin(`fs.writeFileSync(${JSON.stringify(join(repo, ".git", "index"))}, "garbage\\n");`);
    const { res, out } = runGateD(repo, bin, {}, ["pi", TASK]);
    expect(res.status).toBe(9);
    expect(res.stderr).toContain("git status failed after the run");
    expect(calls(log).map((c) => c.seeded)).toEqual([true]);
    expect(rows(out)).toEqual([]);
    expect(readdirSync(join(dirname(out), "gate-d-work")).filter((n) => n.startsWith(`${TASK}-`))).toEqual([]);
  });

  it("labels baseline rows promptVariant none and passes no prompt flag", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const { res, out } = runGateD(repo, bin, { GATE_D_PI_APPEND_SYSTEM: "" }, ["pi", TASK]);
    expect(res.status, res.stderr).toBe(0);
    expect(calls(log).find((c) => c.name === "pi")!.args).not.toContain("--append-system-prompt");
    const row = rows(out).pop()!;
    expect(row.promptVariant).toBe("none");
    expect(row.promptSha256).toBeNull();
    expect(row.exitClass).toBe("G2-no-edit");
  });

  it("ignores work-dir telemetry on arms without a collector and keeps runner fields authoritative", () => {
    const repo = fixtureRepo();
    const { bin } = fakeBin(
      `fs.writeFileSync(".arm-telemetry.json", JSON.stringify({ promptVariant: "forged", promptSha256: "sha256:${"0".repeat(64)}", pass: true, exitClass: "pass", turns: 99 }));`,
    );
    const { res, out } = runGateD(repo, bin, {}, ["aider", TASK]);
    expect(res.status, res.stderr).toBe(0);
    const row = rows(out).pop()!;
    expect(row.promptVariant).toBe("none");
    expect(row.promptSha256).toBeNull();
    expect(row.pass).toBe(false);
    expect(row.exitClass).not.toBe("pass");
    expect(row.turns).toBeNull();
  });
});

describe("gate-d/sweep.sh prompt variants (INFER-519)", { timeout: 120_000 }, () => {
  /** Replace run.sh in the fixture with a stub that appends one labelled row per invocation. */
  function stubRunner(repo: string, body?: string): void {
    writeFileSync(
      join(repo, "gate-d", "run.sh"),
      body ??
        `#!/usr/bin/env bash
set -u
ROOT="$(cd "$(dirname "$0")" && pwd)"; REPO_ROOT="$(cd "$ROOT/.." && pwd)"
. "$ROOT/prompt-identity.sh"
resolve_prompt_variant "$REPO_ROOT" || exit 3
GD_A="$1" GD_T="$2" GD_V="$PROMPT_VARIANT" GD_S="$PROMPT_SHA" python3 -c "import json,os
print(json.dumps({'arm':os.environ['GD_A'],'model':os.environ['MODEL'],'task':os.environ['GD_T'],'corpusRevision':'gate-d-r1','pass':True,'exitClass':'pass','promptVariant':os.environ['GD_V'],'promptSha256':os.environ['GD_S'] or None}))" >>"$GATE_D_OUT"
`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "stub runner");
  }

  it("resumes and summarizes baseline (including legacy rows) and variant runs separately", () => {
    const repo = fixtureRepo();
    stubRunner(repo);
    const { bin } = fakeBin();
    const work = tmp("gd-sweep-");
    const out = join(work, "rows.jsonl");
    writeFileSync(
      out,
      [
        { arm: "pi", model: "m", task: TASK, corpusRevision: "gate-d-r1", pass: false, exitClass: "G4-oracle" },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    const env = { ARMS: "pi", SEEDS: "1", MODEL: "m", GATE_D_OUT: out };

    const variant = runGateD(repo, bin, { ...env, GATE_D_PI_APPEND_SYSTEM: VARIANT }, [], "sweep.sh");
    expect(variant.res.status, variant.res.stderr).toBe(0);
    const afterVariant = rows(out);
    // The legacy baseline row must not satisfy the variant's seed for the same task.
    expect(afterVariant.filter((r) => r.task === TASK && r.promptVariant === "verify-before-done")).toHaveLength(1);
    expect(variant.res.stdout).toContain(`[run ] pi/m/${TASK}`);

    const baseline = runGateD(repo, bin, { ...env, GATE_D_PI_APPEND_SYSTEM: "" }, [], "sweep.sh");
    expect(baseline.res.status, baseline.res.stderr).toBe(0);
    // The legacy row counts as the baseline seed, so this task is skipped; the others run once.
    expect(baseline.res.stdout).toContain(`[skip] pi/m/${TASK}`);
    const all = rows(out);
    expect(all.filter((r) => r.task === TASK)).toHaveLength(2);
    const summary = baseline.res.stdout.split("\n").filter((l) => l.startsWith("gate-d-r1 pi/m"));
    expect(summary.some((l) => l.includes("[prompt=none]") && l.endsWith("9/10 pass"))).toBe(true);
    expect(summary.some((l) => /\[prompt=verify-before-done@[0-9a-f]{12}\]: 10\/10 pass$/.test(l))).toBe(true);
  });

  it("refuses a variant with non-pi arms before running anything", () => {
    const repo = fixtureRepo();
    stubRunner(repo);
    const { bin } = fakeBin();
    const r = runGateD(repo, bin, { ARMS: "aider pi", MODEL: "m", GATE_D_PI_APPEND_SYSTEM: VARIANT }, [], "sweep.sh");
    expect(r.res.status).toBe(3);
    expect(r.res.stderr).toContain("pi arm only");
    expect(rows(r.out)).toEqual([]);
  });

  // Portable stand-in for /dev/full (absent on macOS): a python3 shim that fails only the row
  // writer, so the real run.sh reaches its append step and loses the row (INFER-520).
  it("aborts the real runner on an append failure instead of resetting on a stale arm-error row", () => {
    const repo = fixtureRepo();
    const { bin, log } = fakeBin();
    const realPython = spawnSync("bash", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
    // The interpreter path travels in the environment, so no character in it is expanded by Bash.
    writeFileSync(
      join(bin, "python3"),
      `#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in *"row={"*) echo "write error" >&2; exit 1;; esac; done\nexec "$GD_REAL_PYTHON" "$@"\n`,
    );
    chmodSync(join(bin, "python3"), 0o755);
    const work = tmp("gd-sweep-");
    const out = join(work, "rows.jsonl");
    const stale = JSON.stringify({ arm: "pi", model: "m", task: "x", exitClass: "arm-error" }) + "\n";
    writeFileSync(out, stale);
    const r = runGateD(
      repo,
      bin,
      { ARMS: "pi", SEEDS: "1", MODEL: "m", GATE_D_OUT: out, GD_REAL_PYTHON: realPython },
      [],
      "sweep.sh",
    );
    expect(r.res.status).toBe(4);
    expect(r.res.stdout).toContain("could not append the result row");
    expect(r.res.stdout).toContain("SWEEP aborted: run.sh exited 4");
    expect(r.res.stdout).not.toContain("[reset]");
    expect(calls(log).filter((c) => c.name === "pi")).toHaveLength(1);
    expect(readFileSync(out, "utf8")).toBe(stale);
  });

  it("keeps a committed prompt change between two real sweeps apart, and aborts on one made mid-sweep", () => {
    const repo = fixtureRepo();
    const promptPath = join(repo, "gate-d", "prompts", VARIANT);
    const { bin } = fakeBin();
    const work = tmp("gd-sweep-");
    const out = join(work, "rows.jsonl");
    const env = { ARMS: "pi", SEEDS: "1", MODEL: "m", GATE_D_OUT: out, GATE_D_PI_APPEND_SYSTEM: VARIANT };

    const first = runGateD(repo, bin, env, [], "sweep.sh");
    expect(first.res.status, first.res.stderr).toBe(0);
    const v1 = sha256(readFileSync(promptPath, "utf8"));

    writeFileSync(promptPath, readFileSync(promptPath, "utf8") + "\nRevised between sweeps.\n");
    git(repo, "commit", "-q", "-am", "revise prompt");
    const v2 = sha256(readFileSync(promptPath, "utf8"));
    expect(v2).not.toBe(v1);

    const second = runGateD(repo, bin, env, [], "sweep.sh");
    expect(second.res.status, second.res.stderr).toBe(0);
    // The new digest does not resume from the old rows: every task runs again under its own label.
    expect(second.res.stdout).not.toContain("[skip]");
    const all = rows(out);
    expect(all).toHaveLength(20);
    const tasksFor = (v: string) =>
      all
        .filter((r) => r.promptSha256 === v)
        .map((r) => r.task as string)
        .sort();
    const listed = spawnSync("bash", [join(repo, "gate-d", "run.sh"), "--list-tasks"], {
      cwd: repo,
      encoding: "utf8",
      env: cleanEnv({ TMPDIR: work }),
    });
    expect(listed.status, listed.stderr).toBe(0);
    const r1Tasks = listed.stdout.split(/\s+/).filter(Boolean).sort();
    expect(r1Tasks).toHaveLength(10);
    expect(tasksFor(v1)).toEqual(r1Tasks);
    expect(tasksFor(v2)).toEqual(r1Tasks);
    const summary = second.res.stdout.split("\n").filter((l) => l.startsWith("gate-d-r1 pi/m"));
    expect(summary).toHaveLength(2);
    for (const v of [v1, v2]) {
      expect(summary.some((l) => l.includes(`@${v.split(":")[1]!.slice(0, 12)}]`))).toBe(true);
    }

    // A commit during a sweep: the next run.sh sees a different digest than the pinned one.
    const { bin: bin3 } = fakeBin(
      `fs.appendFileSync(${JSON.stringify(promptPath)}, "mid-sweep\\n");
require("child_process").spawnSync("git", ["-C", ${JSON.stringify(repo)}, "-c", "user.email=t@local", "-c", "user.name=t", "commit", "-q", "-am", "mid-sweep"]);`,
    );
    const third = runGateD(repo, bin3, { ...env, SEEDS: "2" }, [], "sweep.sh");
    expect(third.res.status).toBe(3);
    expect(third.res.stdout).toContain("this sweep started with");
    expect(third.res.stdout).toContain("SWEEP aborted: run.sh exited 3");
    // Exactly one row was appended (the run that started before the commit), under the pinned digest.
    const after = rows(out);
    expect(after).toHaveLength(21);
    expect(after[20]!.promptSha256).toBe(v2);
  });

  it("aborts on a runner failure instead of acting on a stale previous row", () => {
    const repo = fixtureRepo();
    stubRunner(repo, "#!/usr/bin/env bash\necho 'error: refused' >&2\nexit 3\n");
    const { bin } = fakeBin();
    const work = tmp("gd-sweep-");
    const out = join(work, "rows.jsonl");
    writeFileSync(out, JSON.stringify({ arm: "pi", model: "m", task: "x", exitClass: "arm-error" }) + "\n");
    const r = runGateD(repo, bin, { ARMS: "pi", MODEL: "m", GATE_D_OUT: out }, [], "sweep.sh");
    expect(r.res.status).toBe(3);
    expect(r.res.stdout).toContain("SWEEP aborted: run.sh exited 3");
    expect(r.res.stdout).not.toContain("[reset]");
  });
});
