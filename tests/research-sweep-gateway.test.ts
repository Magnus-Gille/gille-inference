/** INFER-566: the weekly research sweep reaches models only through the admitted gateway. */
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeSweepChat, resolveSweepTarget } from "../scripts/weekly-research-sweep.js";

const ROOT = resolve(import.meta.dirname, "..");
const TSX = join(ROOT, "node_modules/tsx/dist/cli.mjs");
const WRAPPER = join(ROOT, "deploy/research-sweep-weekly.sh");
const UNIT = join(ROOT, "deploy/systemd/gille-research-sweep.service");
const PANEL_UNIT = join(ROOT, "deploy/systemd/gille-research-panel.service");
const KEY = "sweep-secret-key";
const MODELS = ["big-model", "small-model"];

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((done) => { s.close(() => done()); s.closeAllConnections(); });
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "sweep-gw-"));
  dirs.push(d);
  return d;
}

interface Call { model: string; prompt: string; headers: IncomingMessage["headers"] }

/** A stand-in gateway that records every completion it is asked for. */
async function gateway(reply: (call: Call, res: ServerResponse) => void, models: string[] = MODELS): Promise<{ url: string; calls: Call[] }> {
  const calls: Call[] = [];
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      if (req.headers.authorization === undefined) res.writeHead(401).end();
      else res.writeHead(200).end(JSON.stringify({ contentCaptureOptOut: "content-capture-none-v1", tier: "owner", scope: "inference", models }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body) as { model: string; messages: { content: string }[] };
      const call = { model: parsed.model, prompt: parsed.messages.map((m) => m.content).join("\n"), headers: req.headers };
      calls.push(call);
      reply(call, res);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, calls };
}

function answer(res: ServerResponse, status: number, content: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "x-content-capture": "suppressed", ...headers });
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
}

/** Plays every role of the pipeline well enough to reach a proposal list. */
function playRoles(call: Call, res: ServerResponse): void {
  if (call.prompt.includes('"subQuestions"')) return answer(res, 200, '{"subQuestions":["q"],"queries":["llama.cpp"]}');
  if (call.prompt.includes('"tier"')) return answer(res, 200, '{"tier":"primary","claims":[{"text":"Draft models help.","quote":"Draft models help."}]}');
  if (call.prompt.includes('"sufficient"')) return answer(res, 200, '{"sufficient":true,"gaps":[],"newQueries":[]}');
  if (call.prompt.includes('"expectedGain"')) {
    return answer(res, 200, '[{"title":"Try a draft model","idea":"do it","rationale":"r","expectedGain":"speed","effort":"S","sources":["https://example.com/a"]}]');
  }
  answer(res, 200, `Draft models help [S1]. ${"More text about it. ".repeat(20)}`);
}

/** Runs the real script. Search and reader are local stand-ins, so nothing leaves the machine. */
async function runSweep(url: string, env: Record<string, string> = {}, args: string[] = ["--smoke"]): Promise<{ code: number | null; output: string; dir: string }> {
  const dir = tempDir();
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "out/proposals.json"), '{"proposals":[{"title":"last week"}]}');
  writeFileSync(join(dir, "search.sh"), `#!/usr/bin/env bash\necho "\${RESEARCH_API_KEY-unset} \${HEIMDALL_FLEET_TOKEN-unset}" >> "${dir}/search.env"\necho '[{"url":"https://example.com/a","title":"A","snippet":"s"}]'\n`);
  chmodSync(join(dir, "search.sh"), 0o755);
  const reader = createServer((_req, res) => res.end(`Draft models help. ${"Page text. ".repeat(100)}`));
  servers.push(reader);
  await new Promise<void>((done) => reader.listen(0, "127.0.0.1", done));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RESEARCH|NODE|SEARCH|READER|LMSTUDIO|HOMESERVER)_/.test(k)));
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [TSX, join(ROOT, "scripts/weekly-research-sweep.ts"), ...args], {
      cwd: dir,
      env: {
        ...inherited, RESEARCH_GATEWAY_URL: url, HOMESERVER_PORT: new URL(url).port, RESEARCH_API_KEY: KEY, HEIMDALL_FLEET_TOKEN: "fleet-secret",
        RESEARCH_PLANNER_MODEL: "big-model", RESEARCH_SYNTH_MODEL: "big-model", RESEARCH_DISTILL_MODEL: "small-model",
        RESEARCH_SWEEP_OUT: join(dir, "out"), RESEARCH_OUTPUT_DIR: join(dir, "reports"),
        SEARCH_PROVIDER: "ddgs", SEARCH_FALLBACK_PROVIDER: "ddgs", DDGS_PYTHON: "bash", DDGS_SCRIPT: join(dir, "search.sh"),
        READER_PROVIDER: "jina", JINA_BASE_URL: `http://127.0.0.1:${(reader.address() as { port: number }).port}`, ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", reject);
    child.on("close", (code) => done({ code, output, dir }));
  });
}

describe("resolveSweepTarget", () => {
  it("requires the gateway's own address and port and refuses the backend", () => {
    const ok = { RESEARCH_GATEWAY_URL: "http://127.0.0.1:8080/v1", RESEARCH_API_KEY: KEY };
    expect(resolveSweepTarget([], ok)).toEqual({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: KEY });
    expect(() => resolveSweepTarget([], { ...ok, RESEARCH_GATEWAY_URL: "http://127.0.0.1:8091/v1" })).toThrow(/port 8091/);
    expect(() => resolveSweepTarget([], { ...ok, RESEARCH_GATEWAY_URL: "https://api.example.com/v1" })).toThrow(/loopback or Tailscale/);
    expect(() => resolveSweepTarget([], { RESEARCH_API_KEY: KEY })).toThrow(/RESEARCH_GATEWAY_URL is required/);
    expect(() => resolveSweepTarget([], { RESEARCH_GATEWAY_URL: ok.RESEARCH_GATEWAY_URL })).toThrow(/RESEARCH_API_KEY/);
  });
});

describe("makeSweepChat", () => {
  it("waits as Retry-After asks, and stops for good after three calls that stay busy", async () => {
    const { url, calls } = await gateway((_c, res) => answer(res, 503, "busy", { "retry-after": "7" }));
    const waits: number[] = [];
    const chat = makeSweepChat({ baseUrl: url, apiKey: KEY }, { sleep: async (ms) => void waits.push(ms) });
    const call = () => chat.forModel("big-model")({ prompt: "p" });
    for (let i = 0; i < 2; i++) await expect(call()).rejects.toThrow(/HTTP 503/);
    expect(chat.stopped()).toBeNull();
    await expect(call()).rejects.toThrow(/HTTP 503/);
    expect(chat.stopped()).not.toBeNull();
    expect(calls).toHaveLength(12);
    // Three retries per call, and the cooldown before the second and the third call.
    expect(waits).toEqual(Array<number>(11).fill(7000));
    await expect(call()).rejects.toThrow(/HTTP 503/);
    expect(calls).toHaveLength(12);
  });

  it("stops at once when capture is not suppressed or the key is rejected, but not on another failure", async () => {
    for (const [status, headers, stops] of [[200, { "x-content-capture": "stored" }, true], [403, {}, true], [500, {}, false]] as const) {
      const { url } = await gateway((_c, res) => answer(res, status, "x", { ...headers }));
      const chat = makeSweepChat({ baseUrl: url, apiKey: KEY });
      await expect(chat.forModel("big-model")({ prompt: "p" })).rejects.toThrow();
      expect(chat.stopped() !== null, String(status)).toBe(stops);
    }
  });
});

describe("weekly-research-sweep run", () => {
  it("makes every model call through the gateway, suppressed, and writes proposals", async () => {
    const { url, calls } = await gateway(playRoles);
    const r = await runSweep(url);
    expect(r.output).toContain("parsed 1 proposal(s)");
    expect(r.code).toBe(0);
    expect(new Set(calls.map((c) => c.model))).toEqual(new Set(MODELS));
    for (const c of calls) {
      expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(c.headers["x-content-capture"]).toBe("none");
    }
    expect(readFileSync(join(r.dir, "out-smoke/proposals.json"), "utf8")).toContain("Try a draft model");
    expect(readFileSync(join(r.dir, "out/proposals.json"), "utf8")).toContain("last week"); // a smoke run leaves it
    expect(readFileSync(join(r.dir, "search.env"), "utf8")).toBe("unset unset\n");
    expect(r.output).not.toContain(KEY);
    // The journal gets no model-written query and no page address.
    expect(r.output).not.toMatch(/"llama\.cpp"|example\.com/);
    // The job needs no database: nothing but its own output is written.
    expect(readdirSync(r.dir).sort()).toEqual(["out", "out-smoke", "reports-smoke", "search.env", "search.sh"]);
  });

  it("stops after one call, without last week's result, when the gateway would store the prompts", async () => {
    const { url, calls } = await gateway((_c, res) => answer(res, 200, "x", { "x-content-capture": "stored" }));
    const r = await runSweep(url, {}, ["--max", "3"]);
    expect(r.code).toBe(1);
    expect(r.output).toContain("stopping the sweep");
    expect(calls).toHaveLength(1);
    expect(existsSync(join(r.dir, "search.env"))).toBe(false); // no search after the fatal answer
    expect(existsSync(join(r.dir, "out/proposals.json"))).toBe(false);
  });

  it("sends no prompt with a key that is not limited to the sweep's models", async () => {
    const { url, calls } = await gateway(playRoles, [...MODELS, "third-model"]);
    const r = await runSweep(url);
    expect(r.code).toBe(1);
    expect(r.output).toContain("limited to big-model, small-model");
    expect(calls).toHaveLength(0);
  });

  it("does not repeat a page whose call failed, and repeats a malformed answer once", async () => {
    const isDistill = (c: Call): boolean => c.prompt.includes('"tier"');
    for (const [status, expected] of [[402, 1], [200, 2]] as const) {
      const { url, calls } = await gateway((c, res) => (isDistill(c) ? answer(res, status, "not json") : playRoles(c, res)));
      expect((await runSweep(url)).code).toBe(1);
      expect(calls.filter(isDistill), String(status)).toHaveLength(expected);
    }
  });

  it("makes no proposals out of a failed report or a report without claims, and logs no response text", async () => {
    for (const [marker, status, content] of [["DISTILLED NOTES", 500, "leaked-body"], ['"tier"', 200, '{"tier":"primary","claims":[]}']] as const) {
      const { url, calls } = await gateway((c, res) => (c.prompt.includes(marker) ? answer(res, status, content) : playRoles(c, res)));
      const r = await runSweep(url);
      expect(r.code, marker).toBe(1);
      expect(calls.some((c) => c.prompt.includes('"expectedGain"')), marker).toBe(false);
      expect(r.output).not.toContain("leaked-body");
      if (status === 500) expect(r.output).toContain("big-model call failed: HTTP 500");
    }
  });

  it("fails when the last answer holds no proposals", async () => {
    const { url } = await gateway((c, res) => (c.prompt.includes('"expectedGain"') ? answer(res, 200, "no list here") : playRoles(c, res)));
    const r = await runSweep(url);
    expect(r.output).toContain("parsed 0 proposal(s)");
    expect(r.code).toBe(1);
  });

  it("makes no proposals out of a week without sources", async () => {
    const { url, calls } = await gateway(playRoles);
    const r = await runSweep(url, { DDGS_PYTHON: "false" });
    expect(r.code).toBe(1);
    expect(r.output).toContain("search failed (1)");
    expect(r.output).toContain("no research summaries collected");
    expect(calls.some((c) => c.prompt.includes('"expectedGain"'))).toBe(false);
  });
});

describe("deploy/research-sweep-weekly.sh and its unit", () => {
  function fakeRepo(exitCode: number, running = ""): string {
    const dir = tempDir();
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/pgrep"), `#!/usr/bin/env bash\ngrep -qE -- "$3" <<< ${JSON.stringify(running)} && echo 4242\n`);
    writeFileSync(join(dir, "bin/ps"), "#!/usr/bin/env bash\necho someone\n");
    for (const name of ["pgrep", "ps"]) chmodSync(join(dir, "bin", name), 0o755);
    mkdirSync(join(dir, "scripts"));
    copyFileSync(join(ROOT, "scripts/check-paused-jobs.sh"), join(dir, "scripts/check-paused-jobs.sh"));
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out/proposals.json"), "last week");
    writeFileSync(join(dir, "out/publish-due"), "");
    const source = readFileSync(WRAPPER, "utf8");
    const patched = source.replace("export PATH=", `export PATH=${join(dir, "bin")}:`);
    expect(patched).not.toBe(source);
    writeFileSync(join(dir, "wrapper.sh"), patched);
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    const tsx = join(dir, "node_modules/.bin/tsx");
    writeFileSync(tsx, `#!/usr/bin/env bash\necho "ARGS $* out=$RESEARCH_SWEEP_OUT key=\${RESEARCH_API_KEY-}"\nexit ${exitCode}\n`);
    chmodSync(tsx, 0o755);
    return dir;
  }
  const run = (dir: string, extra: Record<string, string> = {}) => new Promise<{ code: number | null; out: string }>((done) => {
    let out = "";
    const child = spawn("bash", [join(dir, "wrapper.sh")], {
      env: { PATH: process.env["PATH"], RESEARCH_SWEEP_REPO: dir, RESEARCH_SWEEP_OUT: join(dir, "out"), RESEARCH_OUTPUT_DIR: "/s/rep", RESEARCH_API_KEY: "k", ...extra },
    });
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out }));
  });

  it("asks for the panel after success and after failure, and keeps the sweep's exit code", async () => {
    for (const code of [0, 1]) {
      const dir = fakeRepo(code);
      const r = await run(dir);
      expect(existsSync(join(dir, "out/proposals.json"))).toBe(false); // last week's list
      expect(r.code).toBe(code);
      expect(r.out).toBe(`ARGS scripts/weekly-research-sweep.ts out=${dir}/out key=k\n`);
      expect(existsSync(join(dir, "out/publish-due"))).toBe(true);
    }
  });

  it("creates its output directory on the first run", async () => {
    const dir = fakeRepo(0);
    rmSync(join(dir, "out"), { recursive: true });
    expect((await run(dir)).code).toBe(0);
    expect(existsSync(join(dir, "out/publish-due"))).toBe(true);
  });

  it("refuses to run with the Heimdall token anywhere in its process tree", async () => {
    const dir = fakeRepo(0);
    expect(await run(dir, { HEIMDALL_FLEET_TOKEN: "t" })).toEqual({ code: 1, out: "" });
    expect(existsSync(join(dir, "out/publish-due"))).toBe(false);
  });

  it("keeps a smoke run away from the real output and Heimdall", async () => {
    const dir = fakeRepo(0);
    const r = await run(dir, { RESEARCH_SWEEP_SMOKE: "1" });
    expect(r.out).toBe(`ARGS scripts/weekly-research-sweep.ts --smoke out=${dir}/out key=k\n`);
    expect(existsSync(join(dir, "out/proposals.json"))).toBe(true);
    expect(existsSync(join(dir, "out/publish-due"))).toBe(false);
  });

  it("skips while something from the old job is alive, and fails when it cannot look", async () => {
    for (const running of [
      "bash /home/x/weekly-research-sweep.sh",
      "node tsx src/homeserver/deep-research-cli.ts run --query q",
      "node tsx src/homeserver/cli.ts gpu run --model research-sweep --eta 120m",
    ]) {
      const dir = fakeRepo(0, running);
      const r = await run(dir);
      expect(existsSync(join(dir, "out/publish-due"))).toBe(false);
      expect(r).toMatchObject({ code: 0, out: expect.stringContaining("SKIP") });
      expect(r.out).not.toContain("ARGS");
    }
    const dir = fakeRepo(0);
    writeFileSync(join(dir, "bin/pgrep"), "#!/usr/bin/env bash\nexit 3\n");
    expect(await run(dir)).toEqual({ code: 1, out: "" });
  });

  it("closes loopback and the gateway's own data to the unit", () => {
    const unit = readFileSync(UNIT, "utf8").split("\n");
    const isolation = readFileSync(join(ROOT, "scripts/service-isolation.sh"), "utf8");
    const common = /render_common\(\) \{[^]*?<<'EOF'\n([^]*?)\nEOF/.exec(isolation)![1]!.split("\n").filter((l) => !l.startsWith("#"));
    expect(common.length).toBeGreaterThan(10);
    for (const line of [...common, "DynamicUser=true", "IPAddressDeny=localhost", "Environment=SEARCH_FALLBACK_PROVIDER=ddgs READER_FALLBACK_PROVIDER=jina", "InaccessiblePaths=-/var/lib/gille-inference", "InaccessiblePaths=-/etc/gille-inference",
      "ExecStart=/bin/bash /home/magnus/home-server-eval/deploy/research-sweep-weekly.sh"]) {
      expect(unit).toContain(line);
    }
  });

  it("gives the Heimdall token to a unit of its own that starts when the sweep has ended", () => {
    const sweep = readFileSync(UNIT, "utf8");
    const panel = readFileSync(PANEL_UNIT, "utf8");
    for (const line of ["After", "OnSuccess", "OnFailure"]) expect(sweep).toContain(`\n${line}=gille-research-panel.service\n`);
    expect(sweep).not.toContain("research-panel.env");
    expect(panel).toContain("\nEnvironmentFile=/etc/gille-inference/research-panel.env\n");
    expect(panel).not.toContain("research-sweep.env");
    const hardening = (unit: string) => unit.slice(unit.indexOf("BindReadOnlyPaths="));
    expect(hardening(panel)).toBe(hardening(sweep));
  });
});
