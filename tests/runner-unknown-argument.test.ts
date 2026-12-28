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
 * (src/runner/index.ts) as a subprocess, exactly as `npm run run:eval` does. The child env carries
 * no OPENROUTER_API_KEY and EVAL_DB_PATH points at a temp file, so even a pre-fix run cannot reach
 * a paid provider or the repository's data tree.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(REPO_ROOT, "src", "runner", "index.ts");

let tmpDir: string;
let dbPath: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "infer-722-"));
  dbPath = join(tmpDir, "eval.db");
});

afterAll(() => {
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
});