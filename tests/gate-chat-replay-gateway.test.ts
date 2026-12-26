/** INFER-565: the nightly replay reaches models only through the admitted gateway. */
import { afterEach, describe, expect, it } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import {
  MAX_CONSECUTIVE_BLOCKED_ROWS,
  ReplayAuthError,
  ReplayBusyError,
  checkReplayGateway,
  cooldownAfterRowMs,
  readFlag,
  replayOnce,
  replayWithRetry,
  resolveReplayTarget,
} from "../scripts/gate-chat-replay.js";
import { CaptureSuppressionError, isOwnAddress } from "../src/homeserver/gateway-job-client.js";

const ROOT = resolve(import.meta.dirname, "..");
const TSX = join(ROOT, "node_modules/tsx/dist/cli.mjs");
const SCRIPT = join(ROOT, "scripts/gate-chat-replay.ts");
const WRAPPER = join(ROOT, "deploy/gate-chat-replay-nightly.sh");
const KEY = "replay-secret-key";
const MESSAGES = [{ role: "user" as const, content: "hello" }];

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((done) => s.close(() => done()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "replay-gw-"));
  dirs.push(d);
  return d;
}

async function gateway(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void, optOut = true, key: Record<string, unknown> = {}): Promise<string> {
  const server = createServer((req, res) => {
    // Like the real gateway: no key, no answer. This serves the job's own check of its target.
    if (req.method === "GET") {
      if (req.headers.authorization === undefined) res.writeHead(401).end();
      else res.writeHead(200).end(JSON.stringify(req.url === "/portal/me" && optOut
        ? { contentCaptureOptOut: "content-capture-none-v1", tier: "owner", scope: "inference", models: ["second-model"], ...key } : {}));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => handler(req, res, body));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
}

function answer(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "x-content-capture": "suppressed", "x-served-model": "second-model", ...headers });
  res.end(JSON.stringify(body));
}
const completion = (content: string) => ({ choices: [{ message: { content } }] });

function seedDb(dir: string, rows: number): string {
  const path = join(dir, "eval.db");
  const db = new Database(path);
  db.exec(`CREATE TABLE owner_request_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, alias TEXT, model TEXT,
    route TEXT, messages_json TEXT, completion TEXT, prompt_tokens INTEGER, completion_tokens INTEGER,
    latency_ms INTEGER, tok_per_sec REAL, outcome TEXT, content_capture TEXT)`);
  const insert = db.prepare(`INSERT INTO owner_request_log (ts, alias, model, route, messages_json, completion, completion_tokens, outcome)
    VALUES (?, 'owner', 'served-model', 'chat', ?, 'the served answer', 5, 'ok')`);
  for (let i = 0; i < rows; i++) {
    insert.run(new Date().toISOString(), JSON.stringify([{ role: "user", content: `request ${i}: please explain this topic in some detail` }]));
  }
  db.close();
  return path;
}

function runReplay(dir: string, dbPath: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  mkdirSync(join(dir, "data"), { recursive: true });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("REPLAY_") && !k.startsWith("NODE_")));
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [TSX, SCRIPT, "--n", "10", "--recent", "24h", "--trend-jsonl", "data/trend.jsonl"], {
      cwd: dir,
      env: { ...inherited, ...(env["REPLAY_GATEWAY_URL"] ? { HOMESERVER_PORT: new URL(env["REPLAY_GATEWAY_URL"]).port } : {}), EVAL_DB_PATH: dbPath, HOMESERVER_DISAGREEMENT_GATE_MODEL: "second-model", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

describe("replay gateway target", () => {
  it("requires a gateway URL and refuses the backend, argv keys and a missing key", () => {
    const ok = { REPLAY_GATEWAY_URL: "http://127.0.0.1:8080/v1/", REPLAY_API_KEY: KEY };
    expect(resolveReplayTarget([], ok)).toEqual({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: KEY });
    expect(() => resolveReplayTarget([], { REPLAY_API_KEY: KEY })).toThrow(/^REPLAY_GATEWAY_URL is required/);
    expect(() => resolveReplayTarget([], { ...ok, REPLAY_GATEWAY_URL: "http://localhost:8091/v1" })).toThrow(/port 8091/);
    expect(() => resolveReplayTarget([], ok, { backendBaseUrl: "http://127.0.0.1:8080/v1" })).toThrow(/backend origin/);
    for (const spelling of ["localhost", "127.0.0.2", "[::1]"]) {
      expect(() => resolveReplayTarget([], ok, { backendBaseUrl: `http://${spelling}:8080/v1` })).toThrow(/backend origin/);
    }
    for (const suffix of ["?token=abc", "#frag", "?"]) {
      const error = (() => { try { resolveReplayTarget([], { ...ok, REPLAY_GATEWAY_URL: ok.REPLAY_GATEWAY_URL + suffix }); } catch (e) { return String(e); } return ""; })();
      expect(error).toMatch(/query string or fragment/);
      expect(error).not.toContain("abc");
    }
    expect(() => resolveReplayTarget(["--api-key=x"], ok)).toThrow(/argv is forbidden/);
    expect(() => resolveReplayTarget([], { REPLAY_GATEWAY_URL: ok.REPLAY_GATEWAY_URL })).toThrow(/REPLAY_API_KEY_FILE is required/);
  });

  it("sends the key only to a loopback or Tailscale address", () => {
    const at = (host: string) => () => resolveReplayTarget([], { REPLAY_GATEWAY_URL: `http://${host}:8080/v1`, REPLAY_API_KEY: KEY });
    for (const host of ["127.0.0.1", "localhost", "[::1]", "100.64.0.10", `100.${127}.1.2`]) expect(at(host)).not.toThrow();
    for (const host of ["api.example.com", "192.168.1.5", "100.63.1.2", "100.128.1.2", "0.0.0.0", "100.64.0.10.example.com"]) {
      expect(at(host), host).toThrow(/loopback or Tailscale/);
    }
  });

  it("accepts only the gateway's port and refuses --gateway-url", () => {
    const env = { REPLAY_GATEWAY_URL: "http://127.0.0.1:3033/v1", REPLAY_API_KEY: KEY };
    expect(() => resolveReplayTarget([], env)).toThrow(/gateway's port 8080/);
    expect(() => resolveReplayTarget([], { ...env, HOMESERVER_PORT: "3033" })).not.toThrow();
    for (const args of [["--gateway-url", "http://127.0.0.1:8080/v1"], ["--gateway-url=x"]]) {
      expect(() => resolveReplayTarget(args, { ...env, HOMESERVER_PORT: "3033" })).toThrow(/not supported/);
    }
  });

  it("refuses to run with an environment proxy for fetch", () => {
    const env = { REPLAY_GATEWAY_URL: "http://127.0.0.1:8080/v1", REPLAY_API_KEY: KEY };
    expect(() => resolveReplayTarget([], { ...env, NODE_USE_ENV_PROXY: "1" })).toThrow(/NODE_USE_ENV_PROXY/);
    for (const NODE_OPTIONS of ["--use-env-proxy", "--use_env_proxy"]) {
      expect(() => resolveReplayTarget([], { ...env, NODE_OPTIONS })).toThrow(/NODE_USE_ENV_PROXY/);
    }
  });

  it("refuses a malformed key without showing it", () => {
    const error = (() => { try { resolveReplayTarget([], { REPLAY_GATEWAY_URL: "http://127.0.0.1:8080/v1", REPLAY_API_KEY: "part-one\npart-two" }); } catch (e) { return String(e); } return ""; })();
    expect(error).toMatch(/malformed key/);
    expect(error).not.toContain("part-");
  });

  it("never echoes a key passed by mistake after a flag", () => {
    const error = (() => { try { readFlag(["--recent", `--api-key=${KEY}`], "--recent"); } catch (e) { return String(e); } return ""; })();
    expect(error).toMatch(/--recent: missing value/);
    expect(error).not.toContain(KEY);
  });

  it("does not take harvest's settings", () => {
    expect(() => resolveReplayTarget([], { HARVEST_GATEWAY_URL: "http://127.0.0.1:8080/v1", HARVEST_API_KEY: KEY })).toThrow(/REPLAY_GATEWAY_URL/);
  });
});

describe("checkReplayGateway", () => {
  it("sends nothing to an address of another machine", async () => {
    await expect(checkReplayGateway({ baseUrl: "http://100.64.0.10:8080/v1", apiKey: KEY }, "m")).rejects.toThrow(/not provably an address/);
  });

  it("accepts only an owner inference key for the one model", async () => {
    const refuse = () => { throw new Error("no completion expected"); };
    await expect(checkReplayGateway({ baseUrl: await gateway(refuse), apiKey: KEY }, "second-model")).resolves.toBeUndefined();
    for (const key of [{ tier: "guest" }, { scope: "admin" }, { models: [] }, { models: ["second-model", "other"] }]) {
      await expect(checkReplayGateway({ baseUrl: await gateway(refuse, true, key), apiKey: KEY }, "second-model"), JSON.stringify(key))
        .rejects.toBeInstanceOf(ReplayAuthError);
    }
  });

  it("trusts no address when the kernel lets any address be bound", async () => {
    await expect(isOwnAddress("127.0.0.1", false)).resolves.toBe(true);
    await expect(isOwnAddress("127.0.0.1", true)).resolves.toBe(false);
  });

  it("keeps the Retry-After of either check", async () => {
    for (const busyWithKey of [false, true]) {
      const server = createServer((req, res) => {
        if ((req.headers.authorization !== undefined) === busyWithKey) res.writeHead(503, { "retry-after": "60" }).end();
        else res.writeHead(401).end();
      });
      servers.push(server);
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
      await expect(checkReplayGateway({ baseUrl, apiKey: KEY }, "m")).rejects.toMatchObject({ retryAfterMs: 60_000 });
    }
  });
});

describe("replayOnce", () => {
  it("does not score an answer that the gateway did not verify as the secondary model", async () => {
    for (const served of ["", "other-model"]) {
      const baseUrl = await gateway((_req, res) => answer(res, 200, completion("hi"), { "x-served-model": served }));
      await expect(replayOnce({ baseUrl, apiKey: KEY }, "second-model", MESSAGES, 64)).rejects.toThrow(/not verified as second-model/);
    }
  });

  it("authenticates and suppresses content capture", async () => {
    let seen: { headers: IncomingMessage["headers"]; body: Record<string, unknown> } | undefined;
    const baseUrl = await gateway((req, res, body) => {
      seen = { headers: req.headers, body: JSON.parse(body) as Record<string, unknown> };
      answer(res, 200, completion("hi"));
    });
    await expect(replayOnce({ baseUrl, apiKey: KEY }, "second-model", MESSAGES, 64)).resolves.toBe("hi");
    expect(seen?.headers["authorization"]).toBe(`Bearer ${KEY}`);
    expect(seen?.headers["x-content-capture"]).toBe("none");
    expect(seen?.body).toEqual({ model: "second-model", messages: MESSAGES, max_tokens: 64, temperature: 0 });
  });

  it("classifies missing suppression, auth failure and busy, and redacts the key", async () => {
    const bare = await gateway((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(completion("hi")));
    });
    await expect(replayOnce({ baseUrl: bare, apiKey: KEY }, "second-model", MESSAGES, 64)).rejects.toBeInstanceOf(CaptureSuppressionError);

    const denied = await gateway((_req, res) => answer(res, 401, { error: `bad key ${KEY}` }));
    const authError = await replayOnce({ baseUrl: denied, apiKey: KEY }, "second-model", MESSAGES, 64).catch((e: unknown) => e);
    expect(authError).toBeInstanceOf(ReplayAuthError);
    expect(String(authError)).not.toContain(KEY);

    const busy = await gateway((_req, res) => answer(res, 503, { error: "maintenance" }, { "retry-after": "7" }));
    await expect(replayOnce({ baseUrl: busy, apiKey: KEY }, "second-model", MESSAGES, 64)).rejects.toMatchObject({ retryAfterMs: 7000 });
  });
});

describe("replayOnce with a body that breaks off", () => {
  it.each([[401, ReplayAuthError], [503, ReplayBusyError]])("still classifies HTTP %i", async (status, type) => {
    const baseUrl = await gateway((_req, res) => {
      res.writeHead(status, { "x-content-capture": "suppressed", "content-length": "100", "retry-after": "9" });
      res.write("partial");
      setTimeout(() => res.destroy(), 20);
    });
    const error = await replayOnce({ baseUrl, apiKey: KEY }, "second-model", MESSAGES, 64).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(type);
    if (error instanceof ReplayBusyError) expect(error.retryAfterMs).toBe(9000);
  });
});

it("counts a refused connection as retryable", async () => {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  await new Promise<void>((done) => server.close(() => done()));
  await expect(replayOnce({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: KEY }, "second-model", MESSAGES, 64)).rejects.toBeInstanceOf(ReplayBusyError);
});

describe("replayWithRetry", () => {
  it("waits for Retry-After and is bounded; other failures are not retried", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => { sleeps.push(ms); };
    let calls = 0;
    await expect(replayWithRetry(async () => {
      calls++;
      if (calls === 1) throw new ReplayBusyError("busy", 7000);
      if (calls === 2) throw new ReplayBusyError("busy");
      return "ok";
    }, { sleep })).resolves.toBe("ok");
    expect(sleeps).toEqual([7000, 15_000]);

    calls = 0;
    await expect(replayWithRetry(async () => { calls++; throw new ReplayBusyError("busy", 0); }, { sleep, retries: 2 })).rejects.toBeInstanceOf(ReplayBusyError);
    expect(calls).toBe(3);

    calls = 0;
    await expect(replayWithRetry(async () => { calls++; throw new Error("HTTP 500"); }, { sleep })).rejects.toThrow("HTTP 500");
    expect(calls).toBe(1);
  });
});

describe("cooldown between rows", () => {
  it("is the busy response's Retry-After, and nothing after other failures", () => {
    expect(cooldownAfterRowMs(new ReplayBusyError("busy", 60_000))).toBe(60_000);
    expect(cooldownAfterRowMs(new ReplayBusyError("busy"))).toBe(15_000);
    expect(cooldownAfterRowMs(new Error("HTTP 500"))).toBe(0);
  });

  it("delays the next row's first request", async () => {
    const at: number[] = [];
    const gw = await gateway((_req, res) => {
      at.push(Date.now());
      // Only the last retry of the first row asks for a pause.
      if (at.length <= 4) answer(res, 503, { error: "busy" }, { "retry-after": at.length === 4 ? "2" : "0" });
      else answer(res, 200, completion("the served answer"));
    });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 2), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(0);
    expect(at).toHaveLength(5);
    expect(at[4]! - at[3]!).toBeGreaterThanOrEqual(1900);
  }, 30_000);
});

describe("gate-chat-replay run", () => {
  it("refuses to start without a gateway and never touches the configured backend", async () => {
    let backendHits = 0;
    const backend = await gateway((_req, res) => { backendHits++; answer(res, 200, completion("x")); });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 2), { LMSTUDIO_BASE_URL: backend });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("REPLAY_GATEWAY_URL");
    expect(backendHits).toBe(0);
  }, 30_000);

  it("replays through the gateway only and stamps the secondary model in the trend", async () => {
    let backendHits = 0;
    let gatewayHits = 0;
    const backend = await gateway((_req, res) => { backendHits++; answer(res, 200, completion("x")); });
    const gw = await gateway((_req, res) => { gatewayHits++; answer(res, 200, completion("the served answer")); });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 2), { LMSTUDIO_BASE_URL: backend, REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(0);
    expect([gatewayHits, backendHits]).toEqual([2, 0]);
    const trend = JSON.parse(readFileSync(join(dir, "data/trend.jsonl"), "utf8")) as Record<string, unknown>;
    expect(trend).toMatchObject({ n: 2, secondaryErrors: 0, secondaryModel: "second-model" });
    expect(r.stdout + r.stderr).not.toContain(KEY);
  }, 30_000);

  it("aborts after one call when the gateway would log the replay as real traffic", async () => {
    let hits = 0;
    const gw = await gateway((_req, res) => { hits++; res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(completion("x"))); });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 3), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(1);
    expect(hits).toBe(1);
    expect(existsSync(join(dir, "data/trend.jsonl"))).toBe(false);
  }, 30_000);

  it("sends no key and no prompt to a server that answers without a key", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => { seen.push(`${req.method} ${req.headers.authorization ?? "-"}`); res.writeHead(200).end("{}"); });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 2), {
      REPLAY_GATEWAY_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, REPLAY_API_KEY: KEY,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("is not the gateway");
    expect(seen).toEqual(["GET -"]);
  }, 30_000);

  it("sends no prompt to a gateway that does not advertise the opt-out", async () => {
    let hits = 0;
    const gw = await gateway((_req, res) => { hits++; answer(res, 200, completion("x")); }, false);
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 2), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("no prompt was sent");
    expect(hits).toBe(0);
  }, 30_000);

  it("does not repeat a request whose connection breaks after it was sent", async () => {
    let hits = 0;
    const gw = await gateway((_req, res) => { hits++; if (hits === 1) res.destroy(); else answer(res, 200, completion("the served answer")); });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 2), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(0);
    expect(hits).toBe(2); // one per row
    expect(JSON.parse(readFileSync(join(dir, "data/trend.jsonl"), "utf8"))).toMatchObject({ n: 1, secondaryErrors: 1 });
  }, 30_000);

  it("stops after one request when the gateway redirects, and never follows it", async () => {
    let hits = 0;
    let targetHits = 0;
    const elsewhere = await gateway((_req, res) => { targetHits++; answer(res, 200, completion("x")); });
    const gw = await gateway((_req, res) => { hits++; answer(res, 307, {}, { location: `${elsewhere}/chat/completions` }); });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 4), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(1);
    expect([hits, targetHits]).toEqual([1, 0]);
  }, 30_000);

  it("stops when the gateway verifies no answer's model", async () => {
    let hits = 0;
    const gw = await gateway((_req, res) => { hits++; answer(res, 200, completion("x"), { "x-served-model": "" }); });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 6), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(1);
    expect(hits).toBe(MAX_CONSECUTIVE_BLOCKED_ROWS);
    expect(r.stderr).toContain("did not verify the model");
    expect(existsSync(join(dir, "data/trend.jsonl"))).toBe(false);
  }, 30_000);

  it("yields when the gateway stays busy and records no fire-rate", async () => {
    let hits = 0;
    const gw = await gateway((_req, res) => { hits++; answer(res, 503, { error: "maintenance" }, { "retry-after": "0" }); });
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 6), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(1);
    expect(hits).toBe(MAX_CONSECUTIVE_BLOCKED_ROWS * 4); // one call and three retries per row
    expect(r.stderr).toContain("3 sampled requests were not sent");
    expect(existsSync(join(dir, "data/trend.jsonl"))).toBe(false);
  }, 30_000);
});

describe("gate-chat-replay trend honesty", () => {
  it("writes no 0% row when the few eligible requests all fail before the busy stop", async () => {
    const gw = await gateway((_req, res) => answer(res, 503, { error: "maintenance" }, { "retry-after": "0" }));
    const dir = tempDir();
    const r = await runReplay(dir, seedDb(dir, 1), { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(1);
    expect(existsSync(join(dir, "data/trend.jsonl"))).toBe(false);
  }, 30_000);

  it("reports only the attempted requests' time range after an early stop", async () => {
    let hits = 0;
    const gw = await gateway((_req, res) => {
      hits++;
      if (hits === 1) answer(res, 200, completion("the served answer"));
      else answer(res, 503, { error: "maintenance" }, { "retry-after": "0" });
    });
    const dir = tempDir();
    const dbPath = seedDb(dir, 6);
    const db = new Database(dbPath);
    const stamp = (id: number) => new Date(Date.now() - (10 - id) * 60_000).toISOString();
    const stamps = [1, 2, 3, 4, 5, 6].map((id) => {
      const ts = stamp(id);
      db.prepare("UPDATE owner_request_log SET ts = ? WHERE id = ?").run(ts, id);
      return ts;
    });
    db.close();
    const r = await runReplay(dir, dbPath, { REPLAY_GATEWAY_URL: gw, REPLAY_API_KEY: KEY });
    expect(r.code).toBe(1);
    // Newest first: ids 6, 5, 4 and 3 were attempted; 2 and 1 were not.
    expect(JSON.parse(readFileSync(join(dir, "data/trend.jsonl"), "utf8"))).toMatchObject({
      n: 1, secondaryErrors: 3, stoppedEarly: true, sampledFrom: stamps[2], sampledTo: stamps[5],
    });
  }, 30_000);
});

describe("deploy/gate-chat-replay-nightly.sh", () => {
  // pgrep sees the whole host, including replays that other test files spawn, so it is stubbed: the
  // wrapper under test is the real file with a stub directory put first on its fixed PATH.
  function fakeRepo(exitCode: number, running = "", trendRow = true): string {
    const dir = tempDir();
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/pgrep"), `#!/usr/bin/env bash\ngrep -q -- "$2" <<< ${JSON.stringify(running)}\n`);
    chmodSync(join(dir, "bin/pgrep"), 0o755);
    const source = readFileSync(WRAPPER, "utf8");
    const patched = source.replace("export PATH=", `export PATH=${join(dir, "bin")}:`);
    expect(patched).not.toBe(source);
    writeFileSync(join(dir, "wrapper.sh"), patched);
    mkdirSync(join(dir, "data"));
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    const tsx = join(dir, "node_modules/.bin/tsx");
    writeFileSync(tsx, `#!/usr/bin/env bash\necho "ARGS $*"\n${trendRow ? 'case "$1" in *gate-chat-replay.ts) echo "{}" >> data/gate-chat-replay-trend.jsonl;; esac\n' : ""}exit ${exitCode}\n`);
    chmodSync(tsx, 0o755);
    return dir;
  }
  const run = (dir: string, extra: Record<string, string> = {}) => new Promise<number | null>((done) => {
    spawn("bash", [join(dir, "wrapper.sh")], { env: { PATH: process.env["PATH"], HOME: dir, REPLAY_REPO: dir, ...extra }, stdio: "ignore" }).on("close", done);
  });
  const log = (dir: string) => readFileSync(join(dir, "data/gate-chat-replay-trend.log"), "utf8");

  it("has a unit with the mounts of the isolated gateway jobs", () => {
    const unit = readFileSync(join(ROOT, "deploy/systemd/gille-gate-chat-replay.service"), "utf8");
    const isolation = readFileSync(join(ROOT, "scripts/service-isolation.sh"), "utf8");
    // Every hardening line of render_common must be in the hand-written unit too.
    const common = /render_common\(\) \{[^]*?<<'EOF'\n([^]*?)\nEOF/.exec(isolation)![1]!.split("\n").filter((l) => !l.startsWith("#"));
    expect(common.length).toBeGreaterThan(10);
    for (const line of [...common, "User=gille-gateway", "BindPaths=/var/lib/gille-inference/gateway/data:/home/magnus/home-server-eval/data",
      "ExecStart=/bin/bash /home/magnus/home-server-eval/deploy/gate-chat-replay-nightly.sh"]) {
      expect(unit.split("\n")).toContain(line);
    }
    expect(unit).not.toMatch(/^EnvironmentFile=.*gateway\.env/m);
  });

  it("takes no GPU lease and names no backend", () => {
    const code = readFileSync(WRAPPER, "utf8").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    execFileSync("bash", ["-n", WRAPPER]);
    expect(code).not.toMatch(/cli\.ts gpu run|LMSTUDIO|8091/);
  });

  it.skipIf(process.platform !== "linux")("runs the replay and reports its exit code", async () => {
    const ok = fakeRepo(0);
    expect(await run(ok)).toBe(0);
    expect(log(ok)).toContain("ARGS scripts/gate-chat-replay.ts --n 60 --recent 24h --trend-jsonl");
    const bad = fakeRepo(1);
    expect(await run(bad)).toBe(1);
    expect(log(bad)).toContain("FAILED or stopped early (exit 1)");
  });

  it.skipIf(process.platform !== "linux")("pushes to Heimdall only when the run added a trend row", async () => {
    for (const [exitCode, trendRow] of [[0, true], [1, true], [1, false]] as const) {
      const dir = fakeRepo(exitCode, "", trendRow);
      writeFileSync(join(dir, ".heimdall-push.env"), "HEIMDALL_PANELS_URL=x\n");
      writeFileSync(join(dir, "data/gate-chat-replay-trend.jsonl"), "{}\n"); // an earlier night
      expect(await run(dir)).toBe(exitCode);
      expect(log(dir).includes("ARGS scripts/post-offloadability-panel.ts")).toBe(trendRow);
    }
  });

  it.skipIf(process.platform !== "linux")("skips while another run holds the lock", async () => {
    const dir = fakeRepo(0);
    const holder = spawn("bash", ["-c", 'exec 9>"$1"; flock 9; echo held; exec sleep 30', "holder", join(dir, "data/.gate-chat-replay.flock")]);
    await new Promise((done) => holder.stdout.once("data", done));
    try {
      expect(await run(dir)).toBe(0);
      expect(log(dir)).toContain("SKIP: lock held");
      expect(log(dir)).not.toContain("ARGS");
    } finally {
      holder.kill();
      await new Promise((done) => holder.once("close", done));
    }
  });

  it.skipIf(process.platform !== "linux")("keeps a smoke run out of the trend and Heimdall", async () => {
    const dir = fakeRepo(0);
    writeFileSync(join(dir, ".heimdall-push.env"), "HEIMDALL_PANELS_URL=x\n");
    expect(await run(dir, { REPLAY_SMOKE: "1", REPLAY_N: "60" })).toBe(0);
    expect(log(dir)).toMatch(/--n 2 .*gate-chat-replay-smoke\.jsonl/);
    expect(log(dir)).not.toContain("ARGS scripts/post-offloadability-panel.ts");
  });

  it.skipIf(process.platform !== "linux")("fails when flock itself fails", async () => {
    const dir = fakeRepo(0);
    writeFileSync(join(dir, "bin/flock"), "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(join(dir, "bin/flock"), 0o755);
    expect(await run(dir)).toBe(1);
  });

  it.skipIf(process.platform !== "linux")("does not start when pgrep cannot look", async () => {
    const dir = fakeRepo(0);
    writeFileSync(join(dir, "bin/pgrep"), "#!/usr/bin/env bash\nexit 3\n");
    expect(await run(dir)).toBe(1);
    expect(existsSync(join(dir, "data/gate-chat-replay-trend.log"))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("skips while an old replay or lease waiter is alive", async () => {
    for (const running of [
      "node tsx scripts/gate-chat-replay.ts --n 60",
      "node tsx src/homeserver/cli.ts gpu run --model gate-chat-replay --eta 30m",
    ]) {
      const dir = fakeRepo(0, running);
      expect(await run(dir)).toBe(0);
      expect(log(dir)).toContain("SKIP: a prior replay or lease-waiter");
      expect(log(dir)).not.toContain("ARGS");
    }
  });
});
