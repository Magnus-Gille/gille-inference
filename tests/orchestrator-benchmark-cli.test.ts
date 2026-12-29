import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// INFER-739 and INFER-743: the real command against a stand-in for Ollama. The strategy
// "fully-local" makes no paid call, and the empty key stops the others.
const ROOT = resolve(import.meta.dirname, "..");
const JOB = ["--strategy", "fully-local", "--tasks", "ct-001"];

let dir: string;
let dbPath: string;
let ollama: Server;
let calls: number;
/** What the model says to call number n, or null for an error. */
let answer: (n: number) => string | null;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orch-cli-"));
  dbPath = join(dir, "data", "eval.db");
  calls = 0;
  answer = (n) => `answer ${n}`;
  ollama = createServer((req, res) => {
    req.resume();
    const content = answer(++calls);
    if (content === null) return void res.writeHead(500).end("broken");
    res.end(JSON.stringify({ message: { content }, done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 5 }) + "\n");
  });
  await new Promise<void>((done) => ollama.listen(0, "127.0.0.1", done));
});
afterEach(async () => {
  await new Promise((done) => ollama.close(done));
  rmSync(dir, { recursive: true, force: true });
});

function run(...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/orchestrator/index.ts"), ...args], {
      cwd: ROOT,
      env: {
        PATH: "/usr/bin:/bin", NODE_NO_WARNINGS: "1", EVAL_DB_PATH: dbPath, OPENROUTER_API_KEY: "",
        OLLAMA_BASE_URL: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`,
      },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

function withDb<T>(use: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  try { return use(db); } finally { db.close(); }
}
const runs = () => withDb((db) => db.prepare("SELECT * FROM runs ORDER BY batch_id").all() as Array<Record<string, unknown>>);
const job = (batch = "b") => withDb((db) => db.prepare("SELECT * FROM orchestration_runs WHERE batch_id = ?").get(batch) as Record<string, unknown>);
const judge = (runId: unknown) => withDb((db) =>
  db.prepare("INSERT INTO judge_records (id, run_id, judge_model, scores, rationale, created_at) VALUES (?, ?, 'j', '{}', '', '')").run(`j-${runId}`, runId));
const judged = () => withDb((db) => db.prepare("SELECT run_id FROM judge_records").pluck().all());

describe("wrong arguments stop the command before anything runs", () => {
  it.each([
    [["--batch", "b", "--dryrun"], "--dryrun"],
    [["--batch", "b", "word"], "word"],
    [["--batch", "--dry-run"], "--batch needs a value"],
    [["--batch", ""], "--batch needs a value"],
    [["--batch", "b", "--tasks"], "--tasks needs a value"],
    [["--batch", "b", "--tasks", ","], "--tasks needs a value"],
    [["--batch", "b", "--strategy", "--resume"], "--strategy needs a value"],
    [["--batch", "b", "--tasks", "ct-001,ct-999"], "ct-999"],
    [["--batch", "b", "--strategy", "fully-local,typo"], "typo"],
    [JOB, "--batch <id> is required"],
  ])("%j", async (args, message) => {
    const result = await run(...(args as string[]));
    expect(result).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining(message as string) });
    expect(calls).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe("a dry run", () => {
  it("creates no database", async () => {
    for (const extra of [[], ["--resume"]]) {
      const result = await run("--batch", "b", ...JOB, "--dry-run", ...extra);
      expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining("Dry run: 1 would run, 0 skipped") });
    }
    expect(existsSync(join(dir, "data"))).toBe(false);
    expect(calls).toBe(0);
  });

  it("with --resume shows what is done, and leaves the database as it was", async () => {
    await run("--batch", "b", ...JOB);
    const before = readFileSync(dbPath);
    calls = 0;
    const result = await run("--batch", "b", "--strategy", "fully-local", "--tasks", "ct-001,ct-002", "--dry-run", "--resume");
    expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining("Dry run: 1 would run, 1 skipped") });
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(calls).toBe(0);
  });
});

describe("a dry run with --resume during another run", () => {
  it("says why it cannot look, and what works instead", async () => {
    await run("--batch", "b", ...JOB);
    const open = new Database(dbPath); // the changes stay in the WAL file while this is open
    try {
      open.prepare("UPDATE orchestration_runs SET status = 'running'").run();
      expect(await run("--batch", "b", ...JOB, "--dry-run", "--resume"))
        .toMatchObject({ status: 1, stdout: "", stderr: expect.stringMatching(/still going.*--resume without --dry-run/) });
    } finally {
      open.close();
    }
  });
});

describe("a job that is run again", () => {
  it("counts a finished job as skipped with --resume", async () => {
    await run("--batch", "b", ...JOB);
    const first = runs();
    const result = await run("--batch", "b", ...JOB, "--resume");
    expect(result).toMatchObject({ status: 0, stdout: expect.stringContaining("0 completed, 0 failed, 1 skipped") });
    expect(runs()).toEqual(first);
  });

  it("replaces the answer and drops the scores of the earlier one", async () => {
    await run("--batch", "other", ...JOB);
    calls = 0;
    answer = (n) => (n === 1 ? null : `first ${n}`);
    const failed = await run("--batch", "b", ...JOB);
    expect(failed).toMatchObject({ status: 1, stdout: expect.stringContaining("0 completed, 1 failed") });
    const [old, other] = runs();
    expect(old!["response"]).toMatch(/^first/);
    judge(old!["id"]);
    judge(other!["id"]);

    answer = () => "second";
    expect((await run("--batch", "b", ...JOB, "--resume")).status).toBe(0);
    const [latest, untouched] = runs();
    expect(latest).toMatchObject({
      response: "second", prompt_tokens: job()["total_prompt_tokens"], completion_tokens: job()["total_completion_tokens"],
      duration_ms: job()["total_duration_ms"], cost_usd: job()["total_cost_usd"],
    });
    expect(latest!["completion_tokens"]).toBeGreaterThan(old!["completion_tokens"] as number);
    expect(job()["shadow_run_id"]).toBe(latest!["id"]);
    expect(untouched).toEqual(other);
    expect(judged()).toEqual([other!["id"]]);
  });

  it("leaves no earlier answer behind when it gives none", async () => {
    await run("--batch", "b", ...JOB);
    judge(runs()[0]!["id"]);
    answer = () => null;
    // The next job is still tried after the first one failed.
    const result = await run("--batch", "b", "--strategy", "fully-local", "--tasks", "ct-001,ct-002");
    expect(result).toMatchObject({ status: 1, stdout: expect.stringContaining("0 completed, 2 failed, 0 skipped") });
    expect(runs()).toEqual([]);
    expect(judged()).toEqual([]);
    expect(job()).toMatchObject({ status: "failed", shadow_run_id: null, final_output: null });
  });
});
