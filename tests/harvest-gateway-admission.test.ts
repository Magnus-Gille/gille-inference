import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureSuppressionError, judgeOnce, judgeWithRetry, resolveHarvestTarget } from "../scripts/harvest-verdicts.js";

const WRAPPER = join(__dirname, "..", "deploy", "harvest-nightly.sh");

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
): Promise<string> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("expected tcp address");
  return `http://127.0.0.1:${addr.port}/v1`;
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
      HARVEST_GATEWAY_URL: "http://127.0.0.1:9999/v1",
      LMSTUDIO_BASE_URL: "http://127.0.0.1:9999/v1",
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

    // Strip trailing slashes and accept --gateway-url override.
    expect(resolveHarvestTarget(["--gateway-url", "https://gw.example/v1/"], { HARVEST_API_KEY: "tok-env" }))
      .toEqual({ baseUrl: "https://gw.example/v1", apiKey: "tok-env" });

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
    const dir = makeTempDir();
    const dbPath = join(dir, "eval.db");
    const keyPath = join(dir, "harvest.key");
    writeFileSync(keyPath, "cli-test-secret\n", { mode: 0o600 });
    const Database = (await import("better-sqlite3")).default;
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS owner_request_log (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        ts                TEXT NOT NULL,
        alias             TEXT NOT NULL,
        model             TEXT,
        route             TEXT NOT NULL,
        messages_json     TEXT NOT NULL,
        completion        TEXT NOT NULL,
        prompt_tokens     INTEGER,
        completion_tokens INTEGER,
        latency_ms        INTEGER,
        tok_per_sec       REAL,
        outcome           TEXT NOT NULL,
        content_capture   TEXT
      );
    `);
    const nowIso = new Date().toISOString();
    const ins = db.prepare(
      `INSERT INTO owner_request_log (ts, alias, model, route, messages_json, completion, completion_tokens, outcome)
       VALUES (?, 'test-owner', ?, 'chat', ?, ?, 20, 'ok')`,
    );
    ins.run(nowIso, "qwen-coder", JSON.stringify([{ role: "user", content: "first prompt that is definitely long enough to pass the twenty character floor" }]), "first answer");
    ins.run(nowIso, "qwen-coder", JSON.stringify([{ role: "user", content: "second prompt that is definitely long enough to pass the twenty character floor" }]), "second answer");
    db.close();

    let hits = 0;
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" }); // missing X-Content-Capture: suppressed
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"verdict":"pass","score":1,"reason":"ok"}' } }] }));
    });
    const tsxBin = join(__dirname, "..", "node_modules", ".bin", "tsx");
    const script = join(__dirname, "..", "scripts", "harvest-verdicts.ts");
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(tsxBin, [script, "--mode", "shadow", "--n", "10", "--recent", "24h"], {
        env: {
          ...process.env,
          EVAL_DB_PATH: dbPath,
          HARVEST_GATEWAY_URL: url,
          HARVEST_API_KEY_FILE: keyPath,
          HARVEST_CALL_TIMEOUT_MS: "5000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr }));
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("X-Content-Capture: suppressed");
    expect(hits).toBe(1);
  });

  it("honours X-Content-Capture: suppressed, redacts echoed key on error, and retries 503 using Retry-After", async () => {
    let hits = 0;
    const sleeps: number[] = [];
    const url = await startMockGateway((_req, res) => {
      hits += 1;
      res.setHeader("x-content-capture", "suppressed");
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

  it("deploy/harvest-nightly.sh passes syntax check, avoids direct bypass, and checks descendants", () => {
    execFileSync("bash", ["-n", WRAPPER]);
    const src = readFileSync(WRAPPER, "utf8");
    const codeOnly = src.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    expect(codeOnly).not.toContain("LMSTUDIO_BASE_URL");
    expect(codeOnly).not.toContain("gpu run --model");
    expect(codeOnly).toContain("HARVEST_GATEWAY_URL");
    expect(codeOnly).toContain("HARVEST_API_KEY_FILE");
    expect(codeOnly).toContain("pgrep -f");
    expect(codeOnly).toContain("flock");
    expect(codeOnly).toContain("LOCK_DIR");
  });
});
