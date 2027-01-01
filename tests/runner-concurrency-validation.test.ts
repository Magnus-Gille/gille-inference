/**
 * ACCEPTANCE test for INFER-798 — the batch runner CLI must validate `--concurrency` instead of
 * handing whatever `parseInt` produces to the worker pool. Pre-fix behavior: `--concurrency abc`
 * became NaN, `Math.min(NaN, …)` started no workers, the run printed "Run complete." with 0
 * completed runs and exited 0; `0` and `-2` were accepted too, and `2.5` and `3x` were read as 2
 * and 3. Required behavior: when `--concurrency` is given and its value is missing, or is not a
 * whole number of at least 1 written with digits only, the command writes an error naming
 * `--concurrency` to stderr and exits 1 — before the batch summary is printed, the database is
 * opened, or a model is called, also with `--dry-run` and `--provider local`. Everything else
 * keeps working as today: valid values (also large ones and ones with leading zeros), the default
 * when the option is left out, the last value counts when several are valid, and the existing
 * unknown-argument error when the next argument is another option.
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
  tmpDir = mkdtempSync(join(tmpdir(), "infer-798-"));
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

/** The INFER-798 rejection contract: exit 1, an error naming --concurrency on stderr, and none
 * of the side effects a valid run has (no batch summary, no dry-run banner, no "Run complete.",
 * no database file). */
function expectConcurrencyRejection(result: ReturnType<typeof runRunner>): void {
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("--concurrency");
  expect(result.stdout).not.toContain("Batch:");
  expect(result.stdout).not.toContain("Dry run");
  expect(result.stdout).not.toContain("Run complete");
  expect(existsSync(dbPath)).toBe(false);
}

describe("run:eval --concurrency validation (INFER-798)", () => {
  describe.each([
    ["letters", "abc"],
    ["zero", "0"],
    ["all zeros", "00"],
    ["negative", "-2"],
    ["negative one", "-1"],
    ["negative zero", "-0"],
    ["decimal fraction", "2.5"],
    ["whole-looking decimal", "3.0"],
    ["trailing letter", "3x"],
    ["empty string", ""],
    ["plus sign", "+3"],
    ["exponent notation", "1e3"],
    ["leading space", " 3"],
    ["trailing space", "3 "],
    ["fullwidth digit", "３"],
    ["hex-like", "0x10"],
    ["comma list", "1,0"],
    ["underscore digits", "1_0"],
    ["word", "Infinity"],
  ])("rejects --concurrency %s (value %j)", (_label, value) => {
    it("writes an error naming --concurrency to stderr and exits 1", () => {
      const result = runRunner(["--batch", "infer-798", "--concurrency", value]);
      expectConcurrencyRejection(result);
    });
  });

  it("rejects --concurrency standing at the end with no value at all", () => {
    // Pre-fix: the missing value silently fell back to the default of 3.
    expectConcurrencyRejection(runRunner(["--batch", "infer-798", "--dry-run", "--concurrency"]));
    expectConcurrencyRejection(runRunner(["--batch", "infer-798", "--concurrency"]));
  });

  it("checks every value when --concurrency is given more than once", () => {
    // A valid value earlier must not excuse a later invalid one, and an invalid first value
    // must not silently fall back to the later valid one.
    expectConcurrencyRejection(
      runRunner(["--batch", "infer-798", "--concurrency", "2", "--concurrency", "abc"])
    );
    expectConcurrencyRejection(
      runRunner(["--batch", "infer-798", "--concurrency", "abc", "--concurrency", "5"])
    );
  });

  it("rejects an invalid value also with --dry-run", () => {
    // Pre-fix: the dry-run banner printed and the run exited 0.
    expectConcurrencyRejection(
      runRunner(["--batch", "infer-798", "--dry-run", "--concurrency", "abc"])
    );
  });

  it("rejects an invalid value also with --provider local", () => {
    // Pre-fix: the batch summary printed and the run went on to preflight/the local path.
    expectConcurrencyRejection(
      runRunner(["--batch", "infer-798", "--provider", "local", "--concurrency", "abc", "--dry-run"])
    );
    expectConcurrencyRejection(
      runRunner(["--batch", "infer-798", "--provider", "local", "--concurrency", "abc"])
    );
  });

  it("rejects dash-and-digit values through --concurrency validation, not the unknown-argument check", () => {
    // `-1`/`-0` are dash followed by a digit, so takeValue() lets them through as values
    // (like `--batch -1`); the concurrency check must be what rejects them.
    const result = runRunner(["--batch", "infer-798", "--concurrency", "-1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--concurrency");
    expect(result.stderr).not.toContain("unknown argument");
    expect(result.stdout).not.toContain("Batch:");
  });

  // ─── Preserved behavior: these pass before and after the fix ───

  it("keeps the existing unknown-argument error when another option stands in the value slot", () => {
    const result = runRunner(["--batch", "infer-798", "--concurrency", "--dry-run"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown argument");
    expect(result.stderr).toContain("--dry-run");
    expect(result.stdout).not.toContain("Batch:");
  });

  it("keeps valid values working: plain, minimum, leading zeros, and large", () => {
    const plain = runRunner(["--batch", "infer-798", "--concurrency", "2", "--dry-run"]);
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain("Concurrency: 2");
    expect(existsSync(dbPath)).toBe(false);

    const minimum = runRunner(["--batch", "infer-798", "--concurrency", "1", "--dry-run"]);
    expect(minimum.status).toBe(0);
    expect(minimum.stdout).toContain("Concurrency: 1");

    const leadingZeros = runRunner(["--batch", "infer-798", "--concurrency", "007", "--dry-run"]);
    expect(leadingZeros.status).toBe(0);
    expect(leadingZeros.stdout).toContain("Concurrency: 7");

    const large = runRunner(["--batch", "infer-798", "--concurrency", "99999999999999999999", "--dry-run"]);
    expect(large.status).toBe(0);
    // Below 1e21 a JS number prints in full digits, as it does today.
    expect(large.stdout).toContain("Concurrency: 100000000000000000000");
  });

  it("keeps the last value counting when several are valid", () => {
    const result = runRunner(["--batch", "infer-798", "--concurrency", "2", "--concurrency", "5", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Concurrency: 5");
  });

  it("keeps the default working when the option is left out", () => {
    const result = runRunner(["--batch", "infer-798", "--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Concurrency: 3");
  });

  it("keeps valid values working with --provider local", () => {
    const result = runRunner([
      "--batch", "infer-798",
      "--provider", "local",
      "--concurrency", "4",
      "--dry-run",
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Provider: local");
    expect(result.stdout).toContain("Concurrency: 4");
  });
});
