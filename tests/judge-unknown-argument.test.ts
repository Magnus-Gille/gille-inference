/**
 * ACCEPTANCE test for INFER-795 — the run:judge CLI must fail closed on arguments it does not
 * know. Pre-fix behavior: parseArgs in src/judge/index.ts skipped an argument it did not know
 * without a word and the run continued, so a misspelled `--dry-run` (e.g. `--dryrun`) judged for
 * real, with paid model calls. Required behavior: an unknown option or a stray word — wherever it
 * stands, also together with `--dry-run` — writes an error naming the argument to stderr and exits
 * 1 before the database is opened or a judge is called. Also, where an option expects its value
 * (`--batch`, `--judge`, `--task-filter`), an argument that starts with a dash not followed by a
 * digit is not a value: the run stops and names that argument, also when it is a known option such
 * as `--dry-run`. Every value of a repeated option is checked. Known options keep working as they
 * do today.
 *
 * Written BEFORE the implementation (red→green). Each case drives the real entry point
 * (src/judge/index.ts) as a subprocess, exactly as `npm run run:judge` does. The child env carries
 * an empty OPENROUTER_API_KEY — loadEnv() only fills vars that are not already set, so an empty
 * value in the child env blocks a repository .env file from supplying a real key — and
 * EVAL_DB_PATH points at a temp file, so even a pre-fix run cannot reach a paid provider or the
 * repository's data tree.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const JUDGE_CLI = join(REPO_ROOT, "src", "judge", "index.ts");
const TSX = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");

let tmpDir: string;
let dbPath: string;

// A directory per test: a case that does open the database must not fail the ones after it.
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "infer-795-"));
  dbPath = join(tmpDir, "eval.db");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function runJudge(args: readonly string[]) {
  const result = spawnSync(process.execPath, [TSX, JUDGE_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: "/usr/bin:/bin",
      NODE_NO_WARNINGS: "1",
      FORCE_COLOR: "0",
      EVAL_DB_PATH: dbPath,
      // Empty, not absent: loadEnv() only sets vars that are not already in process.env, so an
      // empty value here stops a repository .env file from leaking a real key into the child.
      OPENROUTER_API_KEY: "",
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("run:judge unknown-argument handling (INFER-795)", () => {
  it("rejects a misspelled --dryrun before any judge output, database, or model call", () => {
    const result = runJudge(["--batch", "infer-795", "--dryrun"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--dryrun");
    // The rejection must come from the unknown-argument check, and the run must not continue:
    // no dry-run banner, no judging, no database.
    expect(result.stderr).toContain("unknown argument");
    expect(result.stdout).not.toContain("Dry run");
    expect(result.stdout).not.toContain("Judging");
    expect(result.stdout).not.toContain("No completed runs found");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects a stray word standing together with --dry-run", () => {
    const result = runJudge(["--batch", "infer-795", "--dry-run", "extra-word"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("extra-word");
    expect(result.stderr).toContain("unknown argument");
    expect(result.stdout).not.toContain("Dry run");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects an unknown option standing after --dry-run", () => {
    const result = runJudge(["--batch", "infer-795", "--dry-run", "--dryrun"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--dryrun");
    expect(result.stderr).toContain("unknown argument");
    expect(result.stdout).not.toContain("Dry run");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects a stray word standing first, before every known option", () => {
    // Wherever it stands: a leading stray word is rejected as such — the unknown argument is the
    // failure cause, not a missing --batch.
    const result = runJudge(["oops", "--batch", "infer-795"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("oops");
    expect(result.stderr).toContain("unknown argument");
    expect(result.stderr).not.toContain("--batch <id> is required");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects a one-dash unknown option standing on its own", () => {
    const result = runJudge(["--batch", "x", "-dryrun"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("-dryrun");
    expect(result.stderr).toContain("unknown argument");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects an =-form option, which is not a recognized option string", () => {
    // Pre-fix: --batch=x was skipped silently, and the run died later on the missing --batch.
    const result = runJudge(["--batch=x"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--batch=x");
    expect(result.stderr).toContain("unknown argument");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects a repeated option whose second value is option-like", () => {
    // Every value is checked: the second --batch value must pass the same dash rule.
    const result = runJudge(["--batch", "good", "--batch", "--dry-run"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--dry-run");
    expect(result.stderr).toContain("unknown argument");
    expect(result.stdout).not.toContain("No completed runs found");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects a repeated option whose second value is another known option", () => {
    // Also when it is an option that is known: --judge stands where --batch expects its value.
    const result = runJudge(["--batch", "a", "--batch", "--judge"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--judge");
    expect(result.stderr).toContain("unknown argument");
    expect(result.stdout).not.toContain("No completed runs found");
    expect(existsSync(dbPath)).toBe(false);
  });

  describe.each(["--batch", "--judge", "--task-filter"])("value-taking option %s", (opt) => {
    it("rejects an option-like argument after it instead of swallowing it", () => {
      // Pre-fix: --dryrun was taken as the value; --batch/--task-filter then continued (exit 0)
      // and --judge died on its own validation without naming --dryrun.
      const result = runJudge([opt, "--dryrun"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("--dryrun");
      // The rejection must come from the unknown-argument check, not from a later validation.
      expect(result.stderr).toContain("unknown argument");
      expect(result.stdout).not.toContain("Dry run");
      expect(result.stdout).not.toContain("No completed runs found");
      expect(existsSync(dbPath)).toBe(false);
    });

    it("rejects a one-dash option-like argument after it", () => {
      const result = runJudge([opt, "-dryrun"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("-dryrun");
      expect(result.stderr).toContain("unknown argument");
      expect(existsSync(dbPath)).toBe(false);
    });
  });

  // ─── Behavior that must not change ────────────────────────────────────────────

  it("keeps --batch standing last without its value erroring as today", () => {
    const result = runJudge(["--batch"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--batch <id> is required");
    expect(result.stderr).not.toContain("unknown argument");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("keeps --judge standing last without its value erroring as today", () => {
    const result = runJudge(["--batch", "x", "--judge"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--judge must be one of");
    expect(result.stderr).not.toContain("unknown argument");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("keeps --task-filter standing last without its value working as today", () => {
    // Not part of INFER-795: any result is fine; today's result is a normal run over an empty
    // batch, which must stay unremarked.
    const result = runJudge(["--batch", "x", "--task-filter"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("No completed runs found");
    expect(result.stderr).not.toContain("unknown argument");
  });

  it("checks a repeated --judge's second value against --judge's own validation", () => {
    const result = runJudge(["--batch", "x", "--judge", "opus", "--judge", "opuss"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--judge must be one of");
    expect(result.stderr).not.toContain("unknown argument");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("keeps a dash followed by digits a value: --batch -1", () => {
    const result = runJudge(["--batch", "-1", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('batch "-1"');
    expect(result.stderr).not.toContain("unknown argument");
  });

  it("keeps an empty-string value going to the option's own check, not the unknown-argument one", () => {
    const result = runJudge(["--batch", "", "--dry-run"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--batch <id> is required");
    expect(result.stderr).not.toContain("unknown argument");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("keeps known value options working: last one counts, ordinary values accepted", () => {
    const result = runJudge([
      "--batch", "a",
      "--batch", "infer-795",
      "--judge", "opus",
      "--task-filter", "reasoning",
      "--dry-run",
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('No completed runs found for batch "infer-795"');
    expect(result.stdout).not.toContain('batch "a"');
    expect(result.stderr).not.toContain("unknown");
    // The parse succeeded, so the run got as far as opening the database.
    expect(existsSync(dbPath)).toBe(true);
  });
});
