/**
 * INFER-726 regression test — scripts/replay-gate-experiment.ts must fail closed when
 * --limit or --max-frontier-calls is given a value that is not a whole number written
 * with digits only (0 or greater), or is missing.
 *
 * Before the fix both options were parsed with an unchecked Number(...): a typo like
 * "2O" became NaN, which silently switched off the paid-call cap (frontierCalls >= NaN
 * is never true → unlimited frontier calls) and loaded no tasks with --limit. Required
 * behaviour: the script writes an error naming the option to stderr and exits 1 — also
 * under --smoke — BEFORE it creates the output directory, opens the database, or makes
 * any call. Valid values and omitted options keep working as they do today.
 *
 * The test drives the real script as a subprocess with no network: FRONTIER_KEY is
 * forced empty and EVAL_DB_PATH points at a file that does not exist, so a run that
 * slips past argument validation stops at the key gate instead of producing the
 * required option error.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "replay-gate-experiment.ts");
const TSX = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs the real script with the environment pinned so nothing can reach the network or
 * an existing database: an empty FRONTIER_KEY stops the script at its key check, and
 * EVAL_DB_PATH names a file that does not exist inside the case's temp dir.
 */
function runScript(args: string[], outDir: string): RunResult {
  const r = spawnSync(process.execPath, [TSX, SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      FRONTIER_KEY: "",
      LOCAL_URL: "http://127.0.0.1:9/v1", // unroutable: any call would fail fast, not hang
      EVAL_DB_PATH: join(outDir, "never-opened.db"),
    },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A fresh --out target that does not exist yet, for one case. The mkdtemp root is
 *  tracked so afterAll can remove it when the tests are done. */
const tempRoots: string[] = [];

function freshOutDir(): string {
  const root = mkdtempSync(join(tmpdir(), "replay-gate-args-"));
  tempRoots.push(root);
  return join(root, "out");
}

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

describe("replay-gate-experiment: numeric options fail closed (INFER-726)", () => {
  const refused: string[][] = [
    ["--limit", "2O"], // digit typo (letter O for zero)
    ["--limit", "abc"], // letters
    ["--limit", "-1"], // negative
    ["--limit", "2.5"], // decimal
    ["--limit", ""], // empty string
    ["--limit", "--smoke"], // another option in place of the value
    ["--limit"], // missing value (flag is the last argument)
    ["--max-frontier-calls", "2O"],
    ["--max-frontier-calls", "abc"],
    ["--max-frontier-calls", "-1"],
    ["--max-frontier-calls", "2.5"],
    ["--max-frontier-calls", ""],
    ["--max-frontier-calls", "--out"], // another option in place of the value
    ["--max-frontier-calls"], // missing value (flag is the last argument)
    // Repeated occurrences: EVERY one must be checked, not just the first.
    ["--limit", "5", "--limit"], // valid first, then a repeat with no usable value
  ];

  for (const args of refused) {
    const flag = args[0];
    const value = args.length > 1 ? ` ${JSON.stringify(args[1])}` : " (no value)";
    it(`refuses ${flag}${value}: exit 1, error names the option, no side effects`, () => {
      const outDir = freshOutDir();
      // A lone flag must stay the LAST argument to test a missing value; otherwise the
      // real --out goes after the case args so --out itself resolves correctly. The
      // case whose bad value IS "--out" is the exception: there --out <path> must come
      // FIRST, or the appended --out would sit in the value slot of the case's trailing
      // --out and the script would create a stray directory literally named "--out"
      // inside the repository.
      const fullArgs =
        args.length === 1 || args[1] === "--out"
          ? ["--out", outDir, ...args]
          : [...args, "--out", outDir];
      const r = runScript(fullArgs, outDir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(flag);
      // The refusal must be the option validation itself, not a later gate: with the
      // key forced empty and no database on disk, a run that got past validation would
      // stop with the FRONTIER_KEY error instead.
      expect(r.stderr).not.toContain("FRONTIER_KEY");
      expect(existsSync(outDir)).toBe(false); // output directory not created
    }, 30_000);
  }

  it("refuses a mistyped --limit even under --smoke", () => {
    const outDir = freshOutDir();
    const r = runScript(["--smoke", "--out", outDir, "--limit", "2O"], outDir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--limit");
    expect(r.stderr).not.toContain("FRONTIER_KEY");
    expect(existsSync(outDir)).toBe(false);
  }, 30_000);

  it("refuses a mistyped --max-frontier-calls even under --smoke", () => {
    const outDir = freshOutDir();
    const r = runScript(["--smoke", "--out", outDir, "--max-frontier-calls", "abc"], outDir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--max-frontier-calls");
    expect(r.stderr).not.toContain("FRONTIER_KEY");
    expect(existsSync(outDir)).toBe(false);
  }, 30_000);

  it("refuses a mistyped repeat of --max-frontier-calls even under --smoke", () => {
    const outDir = freshOutDir();
    // The first occurrence is valid; the repeated one is mistyped. Checking only the
    // first occurrence would let this through (and create the output dir).
    const r = runScript(
      ["--smoke", "--max-frontier-calls", "5", "--max-frontier-calls", "2O", "--out", outDir],
      outDir,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--max-frontier-calls");
    expect(r.stderr).not.toContain("FRONTIER_KEY");
    expect(existsSync(outDir)).toBe(false);
  }, 30_000);

  const accepted: Array<[string, string[]]> = [
    ["--limit 5", ["--limit", "5"]],
    ["--limit 0", ["--limit", "0"]],
    ["--max-frontier-calls 3", ["--max-frontier-calls", "3"]],
    ["both options omitted", []],
    ["--limit 5 --limit 9 (repeat, all valid)", ["--limit", "5", "--limit", "9"]],
  ];
  for (const [label, extra] of accepted) {
    it(`${label} passes validation and behaves as today (output dir created, stops at the missing-key gate)`, () => {
      const outDir = freshOutDir();
      const r = runScript([...extra, "--out", outDir], outDir);
      // Today's behaviour for valid input without a key: the output dir is created,
      // then the FRONTIER_KEY gate exits 1. The option must NOT be what stopped it.
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("FRONTIER_KEY");
      expect(r.stderr).not.toMatch(/expects a whole number|missing its value/);
      expect(existsSync(outDir)).toBe(true);
    }, 30_000);
  }
});
