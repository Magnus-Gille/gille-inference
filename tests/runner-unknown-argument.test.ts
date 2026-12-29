/**
 * ACCEPTANCE test for INFER-722 — the batch runner CLI must fail closed on arguments it does not
 * know. Pre-fix behavior: parseArgs only warned (console.warn) about an unknown argument and the
 * run continued, so a misspelled `--dry-run` (e.g. `--dryrun`) could start a batch of paid model
 * calls. Required behavior: an unknown option or a stray word — wherever it stands on the command
 * line, also together with `--dry-run` — writes an error naming the argument to stderr and exits 1
 * before the batch summary is printed, the database is opened, or a model is called. Known options
 * keep working as they do today.
 *
 * Written BEFORE the implementation (red→green). Each case drives the real entry point
 * (src/runner/index.ts) as a subprocess, exactly as `npm run run:eval` does. The child env
 * carries an empty OPENROUTER_API_KEY — loadEnv() only fills vars that are not already set, so
 * an empty value in the child env blocks a repository .env file from supplying a real key —
 * and EVAL_DB_PATH points at a temp file, so even a pre-fix run cannot reach a paid provider
 * or the repository's data tree.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(REPO_ROOT, "src", "runner", "index.ts");

let tmpDir: string;
let dbPath: string;

// A directory per test: a case that does open the database must not fail the ones after it.
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "infer-722-"));
  dbPath = join(tmpDir, "eval.db");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function runRunner(args: readonly string[]) {
  const result = spawnSync(process.execPath, ["--import", "tsx", RUNNER, ...args], {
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

describe("run:eval unknown-argument handling (INFER-722)", () => {
  it("rejects a misspelled --dryrun before any batch output, database, or model call", () => {
    const result = runRunner(["--batch", "infer-722", "--dryrun"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--dryrun");
    // The batch summary must not be printed and no run may be started.
    expect(result.stdout).not.toContain("Batch:");
    expect(result.stdout).not.toContain("Dry run");
    // The database must not have been opened.
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects a stray word standing together with --dry-run", () => {
    const result = runRunner(["--batch", "infer-722", "--dry-run", "extra-word"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("extra-word");
    expect(result.stdout).not.toContain("Dry run");
  });

  it("rejects an unknown option standing after --dry-run", () => {
    const result = runRunner(["--batch", "infer-722", "--dry-run", "--dryrun"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--dryrun");
    expect(result.stdout).not.toContain("Dry run");
  });

  it("rejects a stray word with no other arguments", () => {
    const result = runRunner(["oops"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("oops");
    // The unknown argument is the failure cause — not the missing --batch.
    expect(result.stderr).not.toContain("--batch <id> is required");
  });

  it("keeps --dry-run working: exits 0 with the dry-run banner and no model calls", () => {
    const result = runRunner(["--batch", "infer-722", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Batch: infer-722");
    expect(result.stdout).toContain("Dry run");
    expect(result.stderr).not.toContain("unknown");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("keeps known value options working: --models, --concurrency, --dry-run", () => {
    const result = runRunner([
      "--batch", "infer-722",
      "--models", "qwen/qwen3-14b",
      "--concurrency", "2",
      "--dry-run",
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Qwen3-14B");
    expect(result.stdout).toContain("Concurrency: 2");
  });

  // ─── INFER-722 reviewer fix: a value slot must not swallow an option-like argument ───

  it("rejects --dryrun standing where --provider expects its value", () => {
    // Pre-fix: --dryrun was taken as the provider value, the batch summary was printed, the
    // database was opened, and the batch started.
    const result = runRunner(["--batch", "x", "--provider", "--dryrun"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--dryrun");
    expect(result.stdout).not.toContain("Batch:");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects --dryrun as a provider value even when --dry-run stands at the end", () => {
    // Pre-fix: --dryrun was swallowed as the provider value and the trailing --dry-run made the
    // run exit 0 with no error at all.
    const result = runRunner(["--batch", "x", "--provider", "--dryrun", "--dry-run"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--dryrun");
    expect(result.stdout).not.toContain("Batch:");
    expect(result.stdout).not.toContain("Dry run");
  });

  it("rejects a one-dash option-like argument standing where --provider expects its value", () => {
    // Pre-fix: `-dry-run` did not start with `--`, so it was taken as the provider value, the
    // batch summary was printed, the database was opened, and the batch started.
    const result = runRunner(["--batch", "x", "--provider", "-dry-run"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown argument");
    expect(result.stderr).toContain("-dry-run");
    expect(result.stdout).not.toContain("Batch:");
    expect(existsSync(dbPath)).toBe(false);
  });

  it("rejects a one-dash option-like provider value even when --dry-run stands at the end", () => {
    // Pre-fix: `-dry-run` was swallowed as the provider value and the trailing --dry-run made
    // the run exit 0 with no error at all.
    const result = runRunner(["--batch", "x", "--provider", "-dry-run", "--dry-run"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown argument");
    expect(result.stderr).toContain("-dry-run");
    expect(result.stdout).not.toContain("Batch:");
    expect(result.stdout).not.toContain("Dry run");
  });

  it("leaves --seed -1 to the seed check, which refuses it", () => {
    const result = runRunner(["--batch", "x", "--seed", "-1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--seed");
    expect(result.stderr).toContain("-1");
    expect(result.stderr).not.toContain("unknown argument");
    expect(result.stdout).not.toContain("Batch:");
  });

  it("keeps values that are a dash and digits working, as before", () => {
    const batch = runRunner(["--batch", "-1", "--dry-run"]);
    expect(batch.status).toBe(0);
    expect(batch.stdout).toContain("Batch: -1");
    const seed = runRunner(["--batch", "x", "--seed", "-0", "--dry-run"]);
    expect(seed.status).toBe(0);
    expect(seed.stdout).toContain("Dry run");
  });

  describe.each([
    "--batch",
    "--models",
    "--tasks",
    "--concurrency",
    "--provider",
    "--model-map",
    "--seed",
  ])("value-taking option %s", (opt) => {
    it("rejects an option-like argument after it instead of swallowing it", () => {
      const result = runRunner([opt, "--dryrun"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("--dryrun");
      // The rejection must come from the unknown-argument check, not from a later validation
      // (the old seed check already exited 1 on `--seed --dryrun` with a message that merely
      // echoed the argument), so the failure text itself is asserted.
      expect(result.stderr).toContain("unknown argument");
      expect(result.stdout).not.toContain("Batch:");
      expect(result.stdout).not.toContain("Dry run");
    });
  });

  it("keeps value-taking options working when given ordinary values", () => {
    const result = runRunner([
      "--batch", "infer-722",
      "--provider", "local",
      "--seed", "5",
      "--model-map", "qwen/qwen3-14b=qwen3:14b",
      "--dry-run",
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Provider: local");
    expect(result.stdout).toContain("Dry run");
    expect(result.stderr).not.toContain("unknown");
  });
});
