import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { CaptureSuppressionError, JobAuthError, JobBusyError, JudgeIdentityError, judgeOnce, judgeWithRetry, resolveHarvestTarget } from "../scripts/harvest-verdicts.js";
import { makeError } from "../src/homeserver/errors.js";
import { parseLatestHarvestRun } from "../scripts/post-harvest-decision-panel.js";

const ROOT = join(__dirname, "..");
const WRAPPER = join(ROOT, "deploy", "harvest-nightly.sh");
const JUDGE = "gpt-oss-120b";
const SUPPRESSED = { "content-type": "application/json", "x-content-capture": "suppressed", "x-served-model": JUDGE };
const PASS = JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"verdict":"pass","score":1,"reason":"ok"}' } }] });

let server: Server | null = null;
const dirs: string[] = [];

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "hv-gw-"));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function startMockGateway(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, body: string) => void,
  key: Record<string, unknown> = {},
): Promise<string> {
  server = createServer((req, res) => {
    // Like the real gateway: no key, no answer. This serves the job's own check of its target.
    if (req.method === "GET") {
      if (req.headers.authorization === undefined) res.writeHead(401).end();
      else res.writeHead(200).end(JSON.stringify({ contentCaptureOptOut: "content-capture-none-v1", tier: "owner", scope: "inference", models: [JUDGE], ...key }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected tcp address");
  return `http://127.0.0.1:${addr.port}/v1`;
}

function seedRequests(dbPath: string, rows: number): void {
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE owner_request_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, alias TEXT NOT NULL, model TEXT,
    route TEXT NOT NULL, messages_json TEXT NOT NULL, completion TEXT NOT NULL, prompt_tokens INTEGER, completion_tokens INTEGER,
    latency_ms INTEGER, tok_per_sec REAL, outcome TEXT NOT NULL, content_capture TEXT)`);
  const insert = db.prepare(`INSERT INTO owner_request_log (ts, alias, model, route, messages_json, completion, completion_tokens, outcome)
    VALUES (?, 'test-owner', 'qwen-coder', 'chat', ?, ?, 20, 'ok')`);
  for (let i = 0; i < rows; i++) {
    insert.run(new Date().toISOString(), JSON.stringify([{ role: "user", content: `prompt ${i} that is definitely long enough to pass the twenty character floor` }]), `answer ${i}`);
  }
  db.close();
}

/** Runs the real script against `rows` logged requests and reads back the verifiers it wrote. With `dbPath` it reuses an earlier run's database. */
async function runCli(url: string, rows: number, opts: { started?: (child: ChildProcess) => void; dbPath?: string; flags?: string[] } = {}): Promise<{ code: number | null; stdout: string; stderr: string; verdicts: string[]; dbPath: string }> {
  const dbPath = opts.dbPath ?? join(makeTempDir(), "eval.db");
  if (opts.dbPath === undefined) seedRequests(dbPath, rows);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HARVEST_") && !k.startsWith("NODE_")));
  const child = spawn(join(ROOT, "node_modules/.bin/tsx"), [join(ROOT, "scripts/harvest-verdicts.ts"), "--mode", "shadow", "--n", "10", "--recent", "24h", ...(opts.flags ?? [])], {
    env: { ...inherited, EVAL_DB_PATH: dbPath, HARVEST_GATEWAY_URL: url, HOMESERVER_PORT: new URL(url).port, HARVEST_API_KEY: "cli-test-secret", HARVEST_CALL_TIMEOUT_MS: "5000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  opts.started?.(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
  child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
  const code = await new Promise<number | null>((done, reject) => { child.on("error", reject); child.on("close", done); });
  const after = new Database(dbPath, { readonly: true });
  const verdicts = (after.prepare("SELECT verifier FROM delegations").all() as { verifier: string }[]).map((v) => v.verifier);
  after.close();
  return { code, stdout, stderr, verdicts, dbPath };
}

describe("INFER-567 harvest-verdicts gateway admission", () => {
  it("rejects --api-key in argv", () => {
    expect(() => resolveHarvestTarget(["--api-key", "secret"], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1" }))
      .toThrow(/--api-key in argv is forbidden/);
    expect(() => resolveHarvestTarget(["--api-key=secret"], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1" }))
      .toThrow(/--api-key in argv is forbidden/);
  });

  it("rejects missing URL, direct backend port 8091 (v4/v6), LMSTUDIO_BASE_URL origin, embedded creds, and non-http protocols", () => {
    expect(() => resolveHarvestTarget([], { HARVEST_API_KEY: "k" })).toThrow(/HARVEST_GATEWAY_URL/);
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8091/v1", HARVEST_API_KEY: "k" }))
      .toThrow(/direct backend port 8091/);
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://localhost:8091/v1", HARVEST_API_KEY: "k" }))
      .toThrow(/direct backend port 8091/);
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://[::1]:8091/v1", HARVEST_API_KEY: "k" }))
      .toThrow(/direct backend port 8091/);
    expect(() => resolveHarvestTarget([], {
      HARVEST_GATEWAY_URL: "http://127.0.0.1:1234/v1",
      HARVEST_API_KEY: "k",
    })).toThrow(/direct backend origin/);
    expect(() => resolveHarvestTarget([], {
      HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1",
      LMSTUDIO_BASE_URL: "http://127.0.0.1:8080/v1",
      HARVEST_API_KEY: "k",
    })).toThrow(/direct backend origin/);
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://user:pass@127.0.0.1:8080/v1", HARVEST_API_KEY: "k" }))
      .toThrow(/embedded credentials/);
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "ftp://127.0.0.1:8080/v1", HARVEST_API_KEY: "k" }))
      .toThrow(/http: or https:/);
  });

  it("requires a single non-empty key from HARVEST_API_KEY or a mode-0600 non-symlink key file", () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "harvest.key");
    writeFileSync(keyPath, "tok-from-file\n", { mode: 0o600 });
    expect(resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1", HARVEST_API_KEY_FILE: keyPath }))
      .toEqual({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: "tok-from-file" });

    expect(resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://127.0.0.1:3033/v1/", HOMESERVER_PORT: "3033", HARVEST_API_KEY: "tok-env" }))
      .toEqual({ baseUrl: "http://127.0.0.1:3033/v1", apiKey: "tok-env" });

    // Reject both key sources at once.
    expect(() => resolveHarvestTarget([], {
      HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1",
      HARVEST_API_KEY: "a",
      HARVEST_API_KEY_FILE: keyPath,
    })).toThrow(/not both/);

    // Reject missing key.
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1" }))
      .toThrow(/required/);

    // Reject world/group-readable key file.
    chmodSync(keyPath, 0o644);
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1", HARVEST_API_KEY_FILE: keyPath }))
      .toThrow(/0600/);

    // Reject symlinked key file.
    chmodSync(keyPath, 0o600);
    const linkPath = join(dir, "link.key");
    symlinkSync(keyPath, linkPath);
    expect(() => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1", HARVEST_API_KEY_FILE: linkPath }))
      .toThrow(/non-symlink/);
  });

  it("accepts only this machine's gateway: a loopback or Tailscale address with its port", () => {
    const at = (url: string) => () => resolveHarvestTarget([], { HARVEST_GATEWAY_URL: url, HARVEST_API_KEY: "k" });
    expect(at("http://127.0.0.1:8080/v1")).not.toThrow();
    expect(at("https://gw.example:8080/v1")).toThrow(/loopback or Tailscale/);
    expect(at("http://127.0.0.1:3033/v1")).toThrow(/gateway's port 8080/);
    expect(() => resolveHarvestTarget(["--gateway-url", "http://127.0.0.1:8080/v1"], { HARVEST_API_KEY: "k" })).toThrow(/not supported/);
  });

  it("sends Bearer auth + X-Content-Capture: none and fails closed without suppressed ack", async () => {
    let seenAuth = "";
    let seenCapture = "";
    const url = await startMockGateway((req, res) => {
      seenAuth = String(req.headers.authorization ?? "");
      seenCapture = String(req.headers["x-content-capture"] ?? "");
      res.writeHead(200, { "content-type": "application/json" }); // deliberately omit echo header!
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"verdict":"pass","score":1,"reason":"ok"}' } }] }));
    });
    await expect(judgeOnce(url, "gpt-oss-120b", "sys", "usr", undefined, 256, "secret-tok-123"))
      .rejects.toBeInstanceOf(CaptureSuppressionError);
    expect(seenAuth).toBe("Bearer secret-tok-123");
    expect(seenCapture).toBe("none");
  });

  it("refuses 302 redirects and redacts echoed keys even across the 160-char snippet boundary", async () => {
    let targetHits = 0;
    const redirectTarget = createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "content-type": "application/json", "x-content-capture": "suppressed" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"verdict":"pass","score":1,"reason":"ok"}' } }] }));
    });
    await new Promise<void>((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve));
    const targetAddr = redirectTarget.address();
    if (targetAddr === null || typeof targetAddr === "string") throw new Error("expected tcp address");
    try {
      const url = await startMockGateway((_req, res) => {
        res.writeHead(302, { location: `http://127.0.0.1:${targetAddr.port}/v1/chat/completions` });
        res.end();
      });
      await expect(judgeOnce(url, "gpt-oss-120b", "sys", "usr", undefined, 256, "secret-tok-redir"))
        .rejects.toThrow();
      expect(targetHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => redirectTarget.close(() => resolve()));
    }

    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;

    const secret = "secret-boundary-token-987654";
    const errUrl = await startMockGateway((_req, res) => {
      res.writeHead(400, { "content-type": "text/plain", "x-content-capture": "suppressed" });
      res.end("x".repeat(150) + secret + " tail");
    });
    await expect(judgeOnce(errUrl, "gpt-oss-120b", "sys", "usr", undefined, 256, secret))
      .rejects.toSatisfy((err: Error) => err.message.includes("[REDACTED]") && !err.message.includes("secret-boundary"));
  });

  it("aborts a multi-row CLI run immediately on missing X-Content-Capture: suppressed without sending row 2", async () => {
    let hits = 0;
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json", "x-served-model": JUDGE }).end(PASS);
    });
    const r = await runCli(url, 2);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("X-Content-Capture: suppressed");
    expect(hits).toBe(1);
    expect(r.verdicts).toEqual([]);
  });

  it("writes the verdicts, each naming the judge that the gateway confirmed", async () => {
    const url = await startMockGateway((_req, res) => res.writeHead(200, SUPPRESSED).end(PASS));
    const r = await runCli(url, 2);
    expect(r.code, r.stderr).toBe(0);
    expect(r.verdicts).toEqual([`harvest-shadow:llm-judge:${JUDGE}`, `harvest-shadow:llm-judge:${JUDGE}`]);
  });

  it("sends no prompt when the key is not the job's own", async () => {
    let hits = 0;
    for (const key of [{ models: [JUDGE, "other"] }, { tier: "guest" }, { scope: "admin" }]) {
      const url = await startMockGateway((_req, res) => { hits += 1; res.writeHead(200, SUPPRESSED).end(PASS); }, key);
      const r = await runCli(url, 1);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("limited to gpt-oss-120b");
      await new Promise<void>((done) => server!.close(() => done()));
      server = null;
    }
    expect(hits).toBe(0);
  }, 15_000);

  it("stops when the gateway stays busy, keeps what it graded and does not blame the judge", async () => {
    let hits = 0;
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      if (hits === 1) res.writeHead(200, SUPPRESSED).end(PASS);
      else res.writeHead(503, { ...SUPPRESSED, "retry-after": "0" }).end("{}");
    });
    const r = await runCli(url, 6);
    expect(r.code).toBe(1);
    expect(hits).toBe(1 + 3 * 4); // three rows, each tried four times
    expect(r.stderr).toContain("2 sampled requests were not judged");
    expect(r.stdout).toMatch(/judge-err 0,.*gateway-busy 3,/);
    expect(r.verdicts).toHaveLength(1);
  });

  it("gives no summary to publish when the gateway was busy for every row", async () => {
    const url = await startMockGateway((_req, res) => res.writeHead(503, { ...SUPPRESSED, "retry-after": "0" }).end("{}"));
    const r = await runCli(url, 1);
    expect(r.code).toBe(1);
    expect(r.stdout).not.toContain("sampled / graded");
  });

  const { "x-served-model": _served, ...unnamed } = SUPPRESSED;
  it.each([
    ["another model", 200, { ...SUPPRESSED, "x-served-model": "another-model" }, PASS],
    ["no model", 200, unnamed, PASS],
    ["an answer that the gateway withholds", 502, unnamed, JSON.stringify(makeError("upstream_model_mismatch").body)],
  ] as const)("writes no verdict from an unconfirmed judge (%s), and stops after three", async (_what, status, headers, body) => {
    let hits = 0;
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      res.writeHead(status, headers).end(body);
    });
    const r = await runCli(url, 5);
    expect(r.code).toBe(1);
    expect(hits).toBe(3);
    expect(r.verdicts).toEqual([]);
  });

  it("keeps earlier verdicts when the key stops working", async () => {
    let hits = 0;
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      if (hits === 1) res.writeHead(200, SUPPRESSED).end(PASS);
      else res.writeHead(401, SUPPRESSED).end("{}");
    });
    const rejected = await runCli(url, 3);
    expect(rejected.code).toBe(1);
    expect(hits).toBe(2);
    expect(rejected.verdicts).toHaveLength(1);
  });

  it("keeps earlier verdicts when the run is killed", async () => {
    let hits = 0;
    let kill = (): void => undefined;
    const held = await startMockGateway((_req, res) => {
      hits += 1;
      if (hits === 1) res.writeHead(200, SUPPRESSED).end(PASS);
      else kill(); // the second answer never comes
    });
    const killed = await runCli(held, 3, { started: (child) => { kill = () => child.kill("SIGTERM"); } });
    expect(killed.code).not.toBe(0);
    expect(hits).toBe(2);
    expect(killed.verdicts).toHaveLength(1);
  });

  // Live verdicts as `<request id>:<policy>`, after a first run whose verdicts are then made stale.
  const live = (dbPath: string): string[] => {
    const db = new Database(dbPath, { readonly: true });
    const found = db.prepare("SELECT notes, judge_policy AS policy FROM delegations WHERE superseded_at IS NULL").all() as { notes: string; policy: string }[];
    db.close();
    return found.map((v) => `${/#(\d+)/.exec(v.notes)![1]}:${v.policy === "old" ? "old" : "new"}`).sort();
  };
  // The policy is part of the id, so a row from an older policy also has another id.
  const staleRun = async (url: string): Promise<string> => {
    const { dbPath, code } = await runCli(url, 2);
    expect(code).toBe(0);
    const db = new Database(dbPath);
    db.exec("UPDATE delegations SET judge_policy = 'old', id = id || '-old'");
    db.close();
    return dbPath;
  };

  it("a regrade that stops halfway has replaced only the verdicts it made", async () => {
    let hits = 0;
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      if (hits <= 3) res.writeHead(200, SUPPRESSED).end(PASS);
      else res.writeHead(401, SUPPRESSED).end("{}");
    });
    const dbPath = await staleRun(url);
    expect((await runCli(url, 2, { dbPath, flags: ["--rejudge-existing"] })).code).toBe(1);
    expect(hits).toBe(4);
    const after = live(dbPath);
    expect(after.map((v) => v.split(":")[0])).toEqual(["1", "2"]);
    expect(after.map((v) => v.split(":")[1]).sort()).toEqual(["new", "old"]);
  }, 15_000);

  it("a dry run changes no verdict, also when it regrades", async () => {
    const url = await startMockGateway((_req, res) => res.writeHead(200, SUPPRESSED).end(PASS));
    const dbPath = await staleRun(url);
    for (const flags of [["--dry-run"], ["--dry-run", "--rejudge-existing"]]) {
      const r = await runCli(url, 2, { dbPath, flags });
      expect(r.code).toBe(0);
      expect(r.verdicts).toHaveLength(2);
      expect(live(dbPath)).toEqual(["1:old", "2:old"]);
    }
  }, 15_000);

  it("takes the error code from the gateway's error, not from text that mentions one", async () => {
    const answers: [number, unknown][] = [
      [502, { error: { message: "not upstream_model_mismatch", code: "upstream_unavailable" } }],
      [503, makeError("m5_memory_busy").body],
    ];
    const url = await startMockGateway((_req, res) => {
      const [status, body] = answers.shift()!;
      res.writeHead(status, SUPPRESSED).end(JSON.stringify(body));
    });
    const call = () => judgeOnce(url, JUDGE, "sys", "usr", undefined, 256, "k");
    const other = await call().catch((e: unknown) => e as Error);
    expect(other).not.toBeInstanceOf(JudgeIdentityError);
    expect(String(other)).toContain("[upstream_unavailable]");
    await expect(call()).rejects.toThrow("[m5_memory_busy]");
  });

  it("honours X-Content-Capture: suppressed, redacts echoed key on error, and retries 503 using Retry-After", async () => {
    let hits = 0;
    const sleeps: number[] = [];
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      res.setHeader("x-content-capture", "suppressed");
      res.setHeader("x-served-model", JUDGE);
      if (hits === 1) {
        res.writeHead(503, { "content-type": "application/json", "retry-after": "7" });
        res.end(JSON.stringify({ error: { message: "busy secret-tok-xyz" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"verdict":"pass","score":1,"reason":"ok"}' } }] }));
    });

    await expect(judgeOnce(url, "gpt-oss-120b", "sys", "usr", undefined, 256, "secret-tok-xyz"))
      .rejects.toSatisfy((err: Error) => err.message.includes("HTTP 503") && !err.message.includes("secret-tok-xyz"));

    hits = 0;
    const out = await judgeWithRetry(
      (maxTokens) => judgeOnce(url, "gpt-oss-120b", "sys", "usr", undefined, maxTokens, "secret-tok-xyz"),
      { retries: 2, sleep: async (ms) => { sleeps.push(ms); } },
    );
    expect(out).toContain('"pass"');
    expect(hits).toBe(2);
    expect(sleeps).toEqual([7000]);
  });

  it("never repeats a rejected key, an unconfirmed judge or a call that may be running", async () => {
    let hits = 0;
    let mode: "auth" | "identity" | "broken" = "auth";
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      if (mode === "auth") res.writeHead(401, SUPPRESSED).end("{}");
      else if (mode === "identity") res.writeHead(200, { ...SUPPRESSED, "x-served-model": "another-model" }).end(PASS);
      else res.destroy();
    });
    const call = () => judgeWithRetry((n) => judgeOnce(url, JUDGE, "sys", "usr", undefined, n, "k"), { sleep: async () => {} });
    await expect(call()).rejects.toBeInstanceOf(JobAuthError);
    mode = "identity";
    await expect(call()).rejects.toBeInstanceOf(JudgeIdentityError);
    mode = "broken";
    await expect(call()).rejects.not.toBeInstanceOf(JobBusyError);
    expect(hits).toBe(3);
  });
});

describe("deploy/harvest-nightly.sh and its unit", () => {
  // pgrep sees the whole host, including runs that other test files start, so it is stubbed: the
  // wrapper under test is the real file with a stub directory put first on its fixed PATH.
  function fakeRepo(exitCode: number, { running = "", summary = true } = {}): string {
    const dir = makeTempDir();
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/pgrep"), `#!/usr/bin/env bash\ngrep -q -- "$2" <<< ${JSON.stringify(running)}\n`);
    chmodSync(join(dir, "bin/pgrep"), 0o755);
    const source = readFileSync(WRAPPER, "utf8");
    const patched = source.replace("export PATH=", `export PATH=${join(dir, "bin")}:`);
    expect(patched).not.toBe(source);
    writeFileSync(join(dir, "wrapper.sh"), patched);
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "data/harvest-trend.log"), "sampled / graded .......... 40 / 40  (an earlier night)\n");
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    const tsx = join(dir, "node_modules/.bin/tsx");
    writeFileSync(tsx, `#!/usr/bin/env bash\necho "ARGS $*"\n${summary ? 'case "$1" in *harvest-verdicts.ts) echo "sampled / graded .......... 1 / 1  (x)";; esac\n' : ""}exit ${exitCode}\n`);
    chmodSync(tsx, 0o755);
    return dir;
  }
  const run = (dir: string, extra: Record<string, string> = {}) => new Promise<number | null>((done) => {
    spawn("bash", [join(dir, "wrapper.sh")], { env: { PATH: process.env["PATH"], HOME: dir, HARVEST_REPO: dir, HEIMDALL_PANELS_URL: "x", ...extra }, stdio: "ignore" }).on("close", done);
  });
  const log = (dir: string) => readFileSync(join(dir, "data/harvest-trend.log"), "utf8");
  const onLinux = it.skipIf(process.platform !== "linux");

  it("takes no GPU lease and names no backend", () => {
    execFileSync("bash", ["-n", WRAPPER]);
    const code = readFileSync(WRAPPER, "utf8").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    expect(code).not.toMatch(/cli\.ts gpu run|LMSTUDIO|8091/);
  });

  it("has a unit with the identity, mounts and hardening of the nightly replay", () => {
    const read = (name: string) => readFileSync(join(ROOT, "deploy/systemd", name), "utf8");
    const own = read("gille-harvest.service");
    // Each unit hides the settings and key of the other.
    const others = (job: string) => ["env", "key"].map((f) => `InaccessiblePaths=-/etc/gille-inference/gateway/${job}.${f}\n`).join("");
    const hardening = (unit: string, other: string) => {
      expect(unit).toContain(others(other));
      return unit.slice(unit.indexOf("TimeoutStartSec=")).replace(others(other), "");
    };
    expect(hardening(own, "replay")).toBe(hardening(read("gille-gate-chat-replay.service"), "harvest"));
    for (const line of ["User=gille-gateway", "EnvironmentFile=/etc/gille-inference/gateway/harvest.env", "After=home-gateway.service gille-gate-chat-replay.service",
      "ExecStart=/bin/bash /home/magnus/home-server-eval/deploy/harvest-nightly.sh"]) {
      expect(own.split("\n")).toContain(line);
    }
  });

  onLinux("runs in shadow mode, reports the exit code and pushes only a run with a summary", async () => {
    for (const [exitCode, summary] of [[0, true], [1, true], [1, false]] as const) {
      const dir = fakeRepo(exitCode, { summary });
      expect(await run(dir)).toBe(exitCode);
      expect(log(dir)).toContain("ARGS scripts/harvest-verdicts.ts --mode shadow --judge-model gpt-oss-120b --n 40 --recent 24h\n");
      expect(log(dir).includes("ARGS scripts/post-harvest-decision-panel.ts")).toBe(summary);
    }
  });

  onLinux("keeps a smoke run out of the ledger, Heimdall and the panel's view of the log", async () => {
    const dir = fakeRepo(0);
    const summary = (n: number) => `sampled / graded .......... ${n} / ${n}  (judge-err 0, parse-fail 0)\n`;
    const real = `===== 2026-12-26T04:30:00Z mode=shadow judge=${JUDGE} n=40 recent=24h =====\n${summary(33)}`;
    writeFileSync(join(dir, "data/harvest-trend.log"), real);
    expect(await run(dir, { HARVEST_SMOKE: "1", HARVEST_N: "40" })).toBe(0);
    expect(log(dir)).toContain("--n 2 --recent 24h --dry-run\n");
    expect(log(dir)).not.toContain("ARGS scripts/post-harvest-decision-panel.ts");
    expect(parseLatestHarvestRun(log(dir) + summary(2))?.graded).toBe(33);
  });

  onLinux("passes a regrade on, and takes 0 as off", async () => {
    const dir = fakeRepo(0);
    expect(await run(dir, { HARVEST_REJUDGE: "1", HARVEST_SMOKE: "0" })).toBe(0);
    expect(log(dir)).toContain("--n 40 --recent 24h --rejudge-existing\n");
  });

  onLinux("skips while an old harvest or lease waiter is alive or the lock is held, and fails when it cannot look", async () => {
    for (const running of ["node tsx scripts/harvest-verdicts.ts --n 40", "node tsx src/homeserver/cli.ts gpu run --model harvest --eta 30m"]) {
      const dir = fakeRepo(0, { running });
      expect(await run(dir)).toBe(0);
      expect(log(dir)).toContain("SKIP: a prior harvest or lease-waiter");
      expect(log(dir)).not.toContain("ARGS");
    }
    const locked = fakeRepo(0);
    // A pgrep that would fail the run shows that the lock is tried first.
    writeFileSync(join(locked, "bin/pgrep"), "#!/usr/bin/env bash\nexit 3\n");
    const holder = spawn("bash", ["-c", 'exec 9>"$1"; flock 9; echo held; exec sleep 30', "holder", join(locked, "data/.harvest-nightly.flock")]);
    await new Promise((done) => holder.stdout.once("data", done));
    try {
      expect(await run(locked)).toBe(0);
      expect(log(locked)).toContain("SKIP: lock held");
      // The skipped start must not cut the running harvest's block in two.
      const header = `===== 2026-12-27T04:30:00Z mode=shadow judge=${JUDGE} n=40 recent=24h =====\n`;
      expect(parseLatestHarvestRun(`${header}${log(locked).slice(log(locked).indexOf("[harvest]"))}sampled / graded .......... 40 / 30  (judge-err 10, parse-fail 0)\n`)?.graded).toBe(30);
      expect(log(locked)).not.toContain("ARGS");
    } finally {
      holder.kill();
      await new Promise((done) => holder.once("close", done));
    }
    const blind = fakeRepo(0);
    writeFileSync(join(blind, "bin/pgrep"), "#!/usr/bin/env bash\nexit 3\n");
    expect(await run(blind)).toBe(1);
    expect(log(blind)).not.toContain("ARGS");
  });
});
