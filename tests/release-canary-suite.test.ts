/**
 * scripts/release-canary-suite.py must be fail-closed: each regression below once produced a PASS
 * for a broken endpoint (Codex review of #548). A deterministic stub stands in for llama-server.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SUITE = resolve(__dirname, "..", "scripts", "release-canary-suite.py");
const STUB = resolve(__dirname, "fixtures", "release-canary-stub.py");

let stub: ChildProcess | null = null;
let dir: string | null = null;

afterEach(() => {
  stub?.kill();
  stub = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

async function startStub(mode: string): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), "canary-"));
  const portFile = join(dir, "port");
  stub = spawn("python3", [STUB, portFile, mode], { stdio: "ignore" });
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 20 && readFileSync(portFile, "utf8") === ""; i++) await new Promise((r) => setTimeout(r, 50));
  return `http://127.0.0.1:${readFileSync(portFile, "utf8")}`;
}

type Result = { name: string; passed: boolean; [key: string]: unknown };

function runSuite(baseUrl: string, extra: string[], env: NodeJS.ProcessEnv = {}) {
  const out = join(dir!, "out");
  const proc = spawnSync(
    "python3",
    [SUITE, "--base-url", baseUrl, "--model", "m", "--out-dir", out, "--long-k", "2", "--speed-prompts", "50",
      "--speed-reps", "2", "--timeout", "20", ...extra],
    { encoding: "utf8", env: { ...process.env, CANARY_API_KEY: "", ...env } }
  );
  const results: Result[] = existsSync(join(out, "results.json"))
    ? (JSON.parse(readFileSync(join(out, "results.json"), "utf8")).results as Result[])
    : [];
  return { status: proc.status, stderr: proc.stderr, byName: Object.fromEntries(results.map((r) => [r.name, r])) };
}

describe("release-canary-suite", () => {
  it("passes every group against a well-behaved endpoint", async () => {
    const url = await startStub("good");
    const run = runSuite(url, ["--creative-out", join(dir!, "tree.html")]);
    expect(Object.keys(run.byName).sort()).toEqual(
      ["creative", "image", "long-2k", "model-identity", "reasoning-high", "reasoning-off", "speed-50", "text-arith",
        "text-json", "text-swedish"].sort()
    );
    expect(Object.values(run.byName).filter((r) => !r.passed)).toEqual([]);
    expect(run.status).toBe(0);
    expect(run.byName["speed-50"]!.decode_tps_median).toBe(42);
    expect(run.byName["speed-50"]!.draft_acceptance).toBe(0.7);
  });

  it("keeps the text and time of a refused request, also from a stream's own process (INFER-745)", async () => {
    const url = await startStub("refused");
    const run = runSuite(url, ["--only", "text,parallel", "--parallel", "2", "--unique-prompts"]);
    expect(run.byName["text-arith"]).toMatchObject({ passed: false, at: expect.stringMatching(/Z$/), body: expect.stringContaining("text service is stopping") });
    expect(run.byName["parallel-2"]!.passed).toBe(false);
    expect(JSON.stringify(run.byName["parallel-2"])).toContain("text service is stopping");
  });

  it.each([
    ["stream_error", "speed-50"],
    ["no_done", "speed-50"],
    ["tiny_prompt", "long-2k"],
    ["no_reasoning", "reasoning-high"],
    ["reversed_image", "image"],
    ["constant_image", "image"],
    ["contradicted_image", "image"],
    ["flat_reasoning_off", "reasoning-off"],
    ["json_float", "text-json"],
    ["spaced_word", "text-swedish"],
    ["trailing_dots", "text-arith"],
    ["extra_digit", "long-2k"],
    ["no_timings", "speed-50"],
  ])("fails closed in mode %s on %s", async (mode, check) => {
    const url = await startStub(mode);
    const run = runSuite(url, ["--only", "text,reasoning,image,long,speed"]);
    expect(run.byName[check]?.passed).toBe(false);
    expect(run.status).toBe(1);
  });

  it.each(["50", "100", "4000"])(
    "fails closed when the endpoint reports a speed prompt far below %s tokens, keeping the calibration",
    async (size) => {
      const url = await startStub("tiny_prompt");
      const run = runSuite(url, ["--only", "speed", "--speed-prompts", size]);
      const check = run.byName[`speed-${size}`]!;
      expect(check.passed).toBe(false);
      expect(check.size_verified).toBe(false);
      expect(check.last_measured_prompt_tokens).toBe(12);
      expect(JSON.stringify(check.calibration)).toMatch(/"prompt_tokens": ?12/);
      expect(run.status).toBe(1);
    }
  );

  it("measures an engine without timings by the client clock only when asked to", async () => {
    const url = await startStub("loom_030");
    const speed = (...extra: string[]): Result => runSuite(url, ["--only", "speed", ...extra]).byName["speed-50"]!;
    expect(speed().passed).toBe(false);
    const check = speed("--decode-clock", "client");
    expect(check.passed).toBe(true);
    expect(check.decode_sources).toEqual(["client-span"]);
    expect(check.cached_prompt_tokens).toEqual([0, 0]);
    expect(check.decode_tps_server_median).toBeNull();
    // 100 tokens after the first over 79 gaps of at least 5 ms.
    expect(check.decode_tps_median).toBeGreaterThan(20);
    expect(check.decode_tps_median).toBeLessThan(254);
  });

  const CLIENT = ["--decode-clock", "client", "--temperature", "0", "--speed-reps", "2"];

  it("measures sampling, parallel streams and a cached second turn only when asked", async () => {
    const url = await startStub("loom_030");
    const run = runSuite(url, ["--only", "sampling,parallel,cache", "--parallel", "2,4", "--cache-k", "2", ...CLIENT]);
    expect(Object.values(run.byName).filter((r) => !r.passed)).toEqual([]);
    expect(Object.keys(run.byName).sort()).toEqual(["cache-2k", "model-identity", "parallel-2", "parallel-4", "sampling-correct",
      "sampling-seeds", "sampling-speed", "sampling-spread", "sampling-top-k-1"]);
    expect(run.byName["cache-2k"]!.cached_prompt_tokens).toEqual([0, 1000]);
    expect(run.byName["sampling-spread"]!.counts).toEqual({ blue: 40 });
    // Streams overlap: four together finish far faster than four in a row.
    const [two, four] = ["parallel-2", "parallel-4"].map((n) => run.byName[n]!.aggregate_tps_median as number);
    expect(four!).toBeGreaterThan(two! * 1.3);
  }, 60_000);

  it.each([
    ["loom_crossed", "parallel-2"],
    ["stream_error", "parallel-2"],
    ["loom_fixed_seed", "sampling-seeds"],
    ["loom_garbled", "sampling-correct"],
  ])("fails closed in mode %s on %s", async (mode, check) => {
    const run = runSuite(await startStub(mode), ["--only", "sampling,parallel", "--parallel", "2", ...CLIENT]);
    expect(run.byName[check]?.passed).toBe(false);
    expect(run.status).toBe(1);
  }, 60_000);

  it("gives every speed prompt its own first line with --unique-prompts, so a prompt cache never hits", async () => {
    const url = await startStub("loom_caching");
    const speed = (...extra: string[]): Result => runSuite(url, ["--only", "speed", ...CLIENT, ...extra]).byName["speed-50"]!;
    expect(speed().cached_prompt_tokens).toEqual([0, 1000]);
    const unique = speed("--unique-prompts");
    expect(unique.cached_prompt_tokens).toEqual([0, 0]);
    expect(unique.passed).toBe(true);
  });

  it("repeats one series of distinct first lines with --paired-prompts", async () => {
    const run = pythonUnit([
      "import types",
      "series = lambda paired: (lambda a: [canary.speed_note(a, c) for c in (100, 100, 400, 100)])(types.SimpleNamespace(paired_prompts=paired, speed_notes={}))",
      "print(series(True) == series(True), len(set(series(True))), series(False) == series(False))",
    ].join("\n"));
    expect([run.stderr, run.stdout.trim()]).toEqual(["", "True 4 False"]);
    expect(runSuite(await startStub("good"), ["--only", "speed", "--paired-prompts"]).stderr).toMatch(/needs --unique-prompts/);
  });

  it("fails unique speed prompts and the cache group when the endpoint reports no cached tokens", async () => {
    const run = runSuite(await startStub("good"), ["--only", "speed,cache", "--cache-k", "2", "--unique-prompts"]);
    expect(run.byName["speed-50"]).toMatchObject({ passed: false, cache_ok: false, size_verified: true });
    expect(run.byName["cache-2k"]!.passed).toBe(false);
  });

  it("lets several conversations take turns with --cache-clients", async () => {
    const url = await startStub("loom_caching");
    const run = runSuite(url, ["--only", "cache", "--cache-k", "2", "--cache-clients", "3", ...CLIENT]);
    expect(run.byName["cache-2k-x3"]).toMatchObject({ passed: true, cached_prompt_tokens: [1000, 1000, 1000] });
    expect((run.byName["cache-2k-x3"] as unknown as { runs: unknown[] }).runs).toHaveLength(6);
    expect(runSuite(url, ["--only", "cache", "--cache-clients", "9"]).stderr).toMatch(/--cache-clients must be/);
  });

  it("repeats a question, and sends a reasoned answer back with and without the reasoning", async () => {
    const url = await startStub("loom_thinking");
    const run = runSuite(url, ["--only", "cache", "--cache-k", "2", "--cache-variants", "repeat,reasoning-kept,reasoning-dropped", ...CLIENT]);
    expect(run.byName["cache-2k-repeat"]).toMatchObject({ passed: true, cached_prompt_tokens: [0, 1000] });
    // The stub reuses a reasoned turn only when the reasoning comes back, as loom-serve does.
    expect(run.byName["cache-2k-reasoning-kept"]).toMatchObject({ passed: true, answer_complete: true, cached_prompt_tokens: [0, 1000] });
    expect(run.byName["cache-2k-reasoning-dropped"]).toMatchObject({ passed: true, answer_complete: true, cached_prompt_tokens: [0, 0] });
    expect(runSuite(url, ["--only", "cache", "--cache-variants", "reasoning"]).stderr).toMatch(/--cache-variants must be/);
  });

  it("fails a reasoning variant when the endpoint never reasons", async () => {
    const run = runSuite(await startStub("loom_caching"), ["--only", "cache", "--cache-k", "2", "--cache-variants", "reasoning-dropped", ...CLIENT]);
    expect(run.byName["cache-2k-reasoning-dropped"]).toMatchObject({ passed: false, answer_complete: false });
  });

  it("refuses a client-clock rate from a buffered answer", async () => {
    const url = await startStub("loom_buffered");
    const check = runSuite(url, ["--only", "speed", "--decode-clock", "client"]).byName["speed-50"]!;
    expect(check.passed).toBe(false);
    expect(check.decode_sources).toEqual(["unavailable"]);
  });

  it("measures speed on code beside prose, each under its own name", async () => {
    const run = runSuite(await startStub("good"), ["--only", "speed", "--speed-tasks", "story,code", "--speed-prompts", "100"]);
    expect(Object.keys(run.byName).filter((name) => name.startsWith("speed-")).sort()).toEqual(["speed-100", "speed-code-100"]);
    expect(run.byName["speed-code-100"]).toMatchObject({ passed: true, size_verified: true });
    expect(runSuite(await startStub("good"), ["--only", "speed", "--speed-tasks", "poem"]).stderr).toMatch(/--speed-tasks must be/);
  });

  it("calibrates small speed prompts within a tight tolerance", async () => {
    const url = await startStub("good");
    const run = runSuite(url, ["--only", "speed", "--speed-prompts", "50,100"]);
    for (const size of [50, 100]) {
      const check = run.byName[`speed-${size}`]!;
      expect(check.passed).toBe(true);
      expect(Math.abs((check.prompt_tokens as number) - size)).toBeLessThanOrEqual(size * 0.15 + 8);
    }
  });

  it("reports MTP acceptance only from complete draft counter pairs", async () => {
    const url = await startStub("partial_draft");
    const run = runSuite(url, ["--only", "speed", "--speed-prompts", "100"]);
    expect(run.byName["speed-100"]!.draft_acceptance).toBeNull();
    expect(run.byName["speed-100"]!.draft_coverage).toMatch(/^0\/[1-9] runs$/);
  });

  it.each([
    ["no_reasoning_fields", "reasoning-off"],
    ["no_reasoning_fields", "reasoning-high"],
    ["blank_reasoning", "reasoning-high"],
    ["off_missing", "reasoning-off"],
  ])("does not certify a reasoning mode without evidence (%s -> %s)", async (mode, check) => {
    const url = await startStub(mode);
    const run = runSuite(url, ["--only", "reasoning"]);
    expect(run.byName[check]?.passed).toBe(false);
    expect(run.byName[check]?.mode).toBe("unverified");
  });

  it("bounds a non-streamed response body", async () => {
    const url = await startStub("huge_body");
    const run = runSuite(url, ["--only", "text", "--max-response-bytes", "1048576"]);
    expect(run.byName["text-arith"]?.passed).toBe(false);
    expect(run.byName["text-arith"]?.limit).toBe("total_bytes");
  });

  it.each([
    ["slow_headers", ["--only", "text"], "text-arith"],
    ["late_done", ["--only", "speed", "--speed-prompts", "100"], "speed-100"],
  ])("enforces the wall-clock deadline across the whole exchange (%s)", async (mode, flags, check) => {
    const url = await startStub(mode);
    const started = Date.now();
    const run = runSuite(url, [...flags, "--request-deadline", "1"]);
    expect(run.byName[check]?.passed).toBe(false);
    expect(run.byName[check]?.limit).toBe("deadline");
    expect(Date.now() - started).toBeLessThan(20000);
  });

  it.each([
    ["wrong_model", "mismatch"],
    ["no_model", "unverified"],
  ])("does not attribute results to the requested model when the endpoint reports %s", async (mode, verdict) => {
    const url = await startStub(mode);
    const run = runSuite(url, ["--only", "text,speed"]);
    expect(run.byName["model-identity"]?.passed).toBe(false);
    expect(run.byName["model-identity"]?.verdict).toBe(verdict);
    expect(run.status).toBe(1);
  });

  it("accepts an explicitly allowed model alias", async () => {
    const url = await startStub("wrong_model");
    const run = runSuite(url, ["--only", "text", "--accept-model", "fallback-model"]);
    expect(run.byName["model-identity"]?.passed).toBe(true);
  });

  it("stops scheduling checks at the suite deadline", async () => {
    const url = await startStub("slow_headers");
    const started = Date.now();
    const run = runSuite(url, ["--only", "text", "--suite-deadline", "2"]);
    expect(Object.values(run.byName).some((r) => r.limit === "suite_deadline")).toBe(true);
    expect(Object.values(run.byName).filter((r) => r.name.startsWith("text-")).every((r) => !r.passed)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10000);
  });

  it("reads a flat usage.reasoning_tokens count as reasoning evidence", async () => {
    const url = await startStub("flat_reasoning_high");
    const run = runSuite(url, ["--only", "reasoning"]);
    expect(run.byName["reasoning-high"]?.passed).toBe(true);
    expect(run.byName["reasoning-high"]?.reasoning_tokens).toBe(11);
  });

  it.each([
    ["kwargs", true],
    ["effort", false],
  ])("selects thinking with --thinking-control %s on a gateway that rejects effort off", async (control, passes) => {
    const url = await startStub("strict_effort");
    const run = runSuite(url, ["--only", "text,reasoning", "--thinking-control", control]);
    expect(run.byName["text-arith"]?.passed).toBe(passes);
    expect(run.byName["reasoning-off"]?.passed).toBe(passes);
    expect(run.byName["reasoning-high"]?.passed).toBe(true);
  });

  it("reports reasoning modes as unverified when no thinking control is sent", async () => {
    const url = await startStub("good");
    const run = runSuite(url, ["--only", "text,reasoning", "--thinking-control", "none"]);
    expect(run.byName["text-arith"]?.passed).toBe(true);
    expect(run.byName["reasoning-off"]?.mode).toBe("unverified");
    expect(run.status).toBe(1);
  });

  it("starts no request once the suite budget is spent", async () => {
    const url = await startStub("slow_image");
    const run = runSuite(url, ["--only", "image", "--suite-deadline", "1"]);
    expect(run.byName.image?.passed).toBe(false);
    const posts = readFileSync(join(dir!, "port.posts"), "utf8").trim().split("\n");
    expect(posts).toHaveLength(1);
  });

  it("caps a complete SSE line that crosses the limit in its final chunk", async () => {
    const url = await startStub("long_line");
    const run = runSuite(url, ["--only", "speed", "--speed-prompts", "100", "--max-line-bytes", "2048"]);
    expect(run.byName["speed-100"]?.passed).toBe(false);
    expect(run.byName["speed-100"]?.limit).toBe("line_bytes");
  });

  // INFER-546: CR, LF and CRLF each end an SSE line.
  it.each(["cr_lines", "crlf_lines"])("reads an SSE stream whose lines end in %s", async (mode) => {
    const url = await startStub(mode);
    const run = runSuite(url, ["--only", "speed", "--speed-prompts", "100"]);
    expect(run.byName["speed-100"]?.passed).toBe(true);
    expect(run.byName["speed-100"]?.decode_tps_median).toBe(42);
  });

  it("resolves a host name through the bounded resolver", async () => {
    const url = (await startStub("good")).replace("127.0.0.1", "localhost");
    const run = runSuite(url, ["--only", "text"]);
    expect(run.byName["text-arith"]?.passed).toBe(true);
  });

  it("rejects boolean throughput telemetry", async () => {
    const url = await startStub("bool_timings");
    const run = runSuite(url, ["--only", "speed", "--speed-prompts", "100"]);
    expect(run.byName["speed-100"]?.passed).toBe(false);
    expect(run.byName["speed-100"]?.decode_tps_median).toBeNull();
  });

  it("bounds an endless stream by the request deadline", async () => {
    const url = await startStub("endless_stream");
    const started = Date.now();
    const run = runSuite(url, ["--only", "speed", "--speed-prompts", "100", "--request-deadline", "1"]);
    expect(run.byName["speed-100"]?.passed).toBe(false);
    expect(run.byName["speed-100"]?.limit).toBe("deadline");
    expect(Date.now() - started).toBeLessThan(15000);
  });

  it.each([
    ["external_html", false],
    ["relative_script", false],
    ["data_url_html", true],
    ["srcset_mixed", false],
    ["srcset_data", true],
    ["srcset_encoded", false],
    ["js_data", true],
    ["svg_namespace", true],
  ])("screens generated HTML for second-file or network resources (%s -> %s)", async (mode, passes) => {
    const url = await startStub(mode);
    const run = runSuite(url, ["--only", "creative", "--creative-out", join(dir!, "tree.html")]);
    expect(run.byName.creative?.passed).toBe(passes);
  });

  it("records why an answer is empty: finish_reason, completion tokens and reasoning length (INFER-583)", async () => {
    const url = await startStub("thinking_budget");
    const run = runSuite(url, ["--only", "text,long", "--thinking-control", "none"]);
    const attempt = (run.byName["long-2k"]?.attempts as Array<Record<string, unknown>>)[0]!;
    expect(run.byName["long-2k"]?.passed).toBe(false);
    expect(attempt).toMatchObject({ answer: "", finish_reason: "length", completion_tokens: 5 });
    expect(attempt["reasoning_chars"] as number).toBeGreaterThan(0);
    expect(run.byName["text-arith"]).toMatchObject({ passed: false, finish_reason: "length" });
    // Never the reasoning text itself.
    expect(JSON.stringify(run.byName)).not.toContain("Let me look");
  });

  it("--long-max-tokens gives an always-thinking model room to answer the needle (INFER-637)", async () => {
    const url = await startStub("thinking_budget");
    const run = runSuite(url, ["--only", "text,long", "--thinking-control", "none", "--long-max-tokens", "1024"]);
    expect(run.byName["long-2k"]?.passed).toBe(true);
    expect((run.byName["long-2k"]?.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({ found: true, finish_reason: "stop" });
  });

  it("records a normal stop on a good endpoint", async () => {
    const url = await startStub("good");
    const run = runSuite(url, ["--only", "text,long"]);
    expect(run.byName["text-arith"]).toMatchObject({ passed: true, finish_reason: "stop", reasoning_chars: expect.any(Number) });
    expect((run.byName["long-2k"]?.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({ found: true, finish_reason: "stop" });
  });

  it("bounds long-context calibration when the endpoint reports an implausible prompt size", async () => {
    const url = await startStub("tiny_prompt");
    const started = Date.now();
    const run = runSuite(url, ["--only", "long", "--long-k", "128"]);
    expect(run.byName["long-128k"]?.passed).toBe(false);
    expect(JSON.stringify(run.byName["long-128k"]?.attempts)).toMatch(/calibration/);
    expect((run.byName["long-128k"]?.attempts as unknown[]).length).toBeLessThanOrEqual(2);
    expect(Date.now() - started).toBeLessThan(15000);
  });

  it("never routes requests through an environment proxy, even for loopback", async () => {
    const proxyUrl = await startStub("proxy");
    const proxyPortFile = join(dir!, "port");
    const proxyStub = stub;
    stub = null;
    const proxyDir = dir;
    dir = null;
    try {
      const url = await startStub("good");
      const run = runSuite(url, ["--only", "text"], {
        CANARY_API_KEY: "secret",
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        NO_PROXY: "",
        no_proxy: "",
      });
      expect(run.byName["text-arith"]?.passed).toBe(true);
      expect(existsSync(`${proxyPortFile}.hits`)).toBe(false);
    } finally {
      proxyStub?.kill();
      if (proxyDir) rmSync(proxyDir, { recursive: true, force: true });
    }
  });

  it.each([
    [["--speed-reps", "0"]],
    [["--speed-prompts", "8"]],
    [["--suite-deadline", "nan"]],
    [["--suite-deadline", "inf"]],
    [["--timeout", "inf"]],
    [["--only", "text,speeed"]],
    [["--only", "creative"]],
    [["--only", "text,reasoning,image,long,speed,creative"]],
    [["--long-k", "0"]],
    [["--long-max-tokens", "4"]],
    [["--long-max-tokens", "9000"]],
  ])("rejects invalid arguments %j", async (args) => {
    const url = await startStub("good");
    const run = runSuite(url, args);
    expect(run.status).not.toBe(0);
    expect(run.stderr.length).toBeGreaterThan(0);
  });

  it("refuses to send a bearer token over cleartext HTTP to a non-loopback host", async () => {
    dir = mkdtempSync(join(tmpdir(), "canary-"));
    const run = runSuite("http://gateway.example.net", ["--only", "text"], { CANARY_API_KEY: "secret" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/cleartext HTTP/);
  });
});

/** Runs a snippet against the canary module loaded in-process (its file name is not importable). */
function pythonUnit(snippet: string) {
  const program = [
    "import importlib.util, sys, types",
    `spec = importlib.util.spec_from_file_location("canary", ${JSON.stringify(SUITE)})`,
    "canary = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(canary)",
    snippet,
  ].join("\n");
  return spawnSync("python3", ["-I", "-c", program], { encoding: "utf8" });
}

describe("release-canary-suite internals (INFER-546)", () => {
  it("splits SSE lines on CR, LF and a CRLF split across reads, and caps the retained line", () => {
    const run = pythonUnit([
      "class Resp:",
      "    def __init__(self, chunks): self.chunks = list(chunks)",
      "    def read1(self, n): return self.chunks.pop(0) if self.chunks else b''",
      "    read = read1",
      "args = types.SimpleNamespace(max_line_bytes=8, max_response_bytes=10**9, request_deadline=60)",
      "lines = list(canary.bounded_lines(Resp([b'data: a\\r', b'\\ndata: b\\r\\r', b'x\\ny']), args, float('inf')))",
      "print(lines == [b'data: a', b'data: b', b'', b'x', b'y'])",
      "try:",
      "    list(canary.bounded_lines(Resp([b'123456789\\r']), args, float('inf')))",
      "    print('no limit')",
      "except canary.ResponseLimit as exc:",
      "    print(exc.limit)",
      "runs = list(canary.bounded_lines(Resp([b'\\r' * 100000]), args, float('inf')))",
      "print(len(runs) == 100000 and all(line == b'' for line in runs))",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim().split("\n")).toEqual(["True", "line_bytes", "True"]);
  });

  it("abandons a name lookup that outlives the request's time", () => {
    const run = pythonUnit([
      "import socket, time",
      "socket.getaddrinfo = lambda *a, **k: time.sleep(5)",
      "started = time.monotonic()",
      "try:",
      "    canary.resolve_bounded('slow.invalid', 80, 0.3)",
      "    print('resolved')",
      "except TimeoutError:",
      "    print('timeout', time.monotonic() - started < 2)",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("timeout True");
  });

  it("starts no second lookup while an abandoned one for the endpoint still runs (Codex r7)", () => {
    const run = pythonUnit([
      "import socket, threading, time",
      "calls = []",
      "def slow(*a, **k):",
      "    calls.append(1); time.sleep(5)",
      "socket.getaddrinfo = slow",
      "outcomes = []",
      "for _ in range(5):",
      "    try:",
      "        canary.resolve_bounded('slow.invalid', 80, 0.2)",
      "    except TimeoutError:",
      "        outcomes.append('timeout')",
      "print(len(calls), outcomes.count('timeout'), threading.active_count() <= 2)",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("1 5 True");
  });

  it("keeps a lookup pending when the request deadline interrupts the wait (Codex r8)", () => {
    const run = pythonUnit([
      "import socket, threading, time, types",
      "calls = []",
      "def slow(*a, **k):",
      "    calls.append(1); time.sleep(5)",
      "socket.getaddrinfo = slow",
      "args = types.SimpleNamespace(timeout=10)",
      "outcomes = []",
      "for _ in range(3):",
      "    try:",
      "        with canary.wall_clock(args, time.monotonic() + 1.0):",
      "            canary.resolve_bounded('slow.invalid', 80, 10)",
      "    except canary.ResponseLimit as exc:",
      "        outcomes.append(exc.limit)",
      "    except TimeoutError:",
      "        outcomes.append('pending')",
      "print(len(calls), outcomes)",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("1 ['deadline', 'pending', 'pending']");
  });

  it("lets the next request retry after a lookup worker failed to start (Codex r10)", () => {
    const run = pythonUnit([
      "import socket, threading",
      "socket.getaddrinfo = lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 80))]",
      "real = threading.Thread.start",
      "failures = [1]",
      "def flaky(self):",
      "    if failures:",
      "        failures.pop()",
      "        raise RuntimeError('can\\'t start new thread')",
      "    return real(self)",
      "threading.Thread.start = flaky",
      "try:",
      "    canary.resolve_bounded('host.invalid', 80, 2)",
      "except RuntimeError:",
      "    print('first failed')",
      "print(len(canary.resolve_bounded('host.invalid', 80, 2)))",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("first failed\n1");
  });

  it("imports and serves plain HTTP on a Python without ssl (Codex r7)", () => {
    const program = [
      "import sys, http.client, urllib.request",
      "for module, name in ((http.client, 'HTTPSConnection'), (urllib.request, 'HTTPSHandler')):",
      "    if hasattr(module, name): delattr(module, name)",
      "import importlib.util",
      `spec = importlib.util.spec_from_file_location("canary", ${JSON.stringify(SUITE)})`,
      "canary = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(canary)",
      "print(len(canary.BOUNDED_HANDLERS))",
    ].join("\n");
    const run = spawnSync("python3", ["-I", "-c", program], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("1");
  });

  it("hands a non-OS resolver error back to the caller", () => {
    const run = pythonUnit([
      "import socket",
      "def bad(*a, **k): raise UnicodeError('label too long')",
      "socket.getaddrinfo = bad",
      "try:",
      "    canary.resolve_bounded('x' * 64 + '.invalid', 80, 2)",
      "except UnicodeError as exc:",
      "    print('unicode', exc)",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("unicode label too long");
  });

  it("sends a zone-scoped IPv6 literal through the bounded resolver (Codex r2)", () => {
    const run = pythonUnit([
      "import socket",
      "server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(1)",
      "calls = []",
      "def fake(host, port, *a, **k):",
      "    calls.append(host)",
      "    return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', server.getsockname())]",
      "socket.getaddrinfo = fake",
      "sock = canary.bounded_create_connection(('fe80::1%lo', server.getsockname()[1]), 2)",
      "print(calls, sock.getpeername() == server.getsockname())",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("['fe80::1%lo'] True");
  });

  it("connects to an IP literal without calling the resolver", () => {
    const run = pythonUnit([
      "import socket",
      "server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(1)",
      "def stuck(*a, **k): raise AssertionError('resolver called')",
      "socket.getaddrinfo = stuck",
      "sock = canary.bounded_create_connection(server.getsockname(), 2)",
      "print('connected', sock.getpeername() == server.getsockname())",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("connected True");
  });

  it("supports --thinking-control effort-low with raised text/image budgets while keeping reasoning-off unverified (INFER-647)", async () => {
    const url = await startStub("effort_low_only");
    const run = runSuite(url, [
      "--only", "text,image,reasoning",
      "--thinking-control", "effort-low",
      "--text-max-tokens", "1024",
      "--image-max-tokens", "1024",
    ]);
    expect(run.byName["text-arith"]?.passed).toBe(true);
    expect(run.byName["text-swedish"]?.passed).toBe(true);
    expect(run.byName["text-json"]?.passed).toBe(true);
    expect(run.byName["image"]?.passed).toBe(true);
    expect((run.byName["image"]?.answers as Array<Record<string, unknown>>)[0]?.finish_reason).toBe("stop");
    expect(run.byName["reasoning-off"]?.passed).toBe(false);
    expect(run.byName["reasoning-off"]?.mode).toBe("unverified");
  });

  it("stops speed calibration early when chars=0 exceeds the target bucket (INFER-647)", async () => {
    const url = await startStub("floor_prompt");
    const run = runSuite(url, ["--only", "speed", "--speed-prompts", "100"]);
    const check = run.byName["speed-100"]!;
    expect(check.passed).toBe(false);
    expect(check.size_verified).toBe(false);
    expect(check.last_measured_prompt_tokens).toBe(168);
    expect(check.calibration).toHaveLength(3); // 2 probes showing no drop + floor entry
    expect(JSON.stringify(check.calibration)).toContain("floor: template + instruction exceeds target");
    expect(run.status).toBe(1);
  });

  it("judges JSON answers by their schema and never passes an unfinished or unknown one (INFER-693)", () => {
    const run = pythonUnit([
      "import json",
      "cases = {c['name']: c for c in json.loads(canary.JSON_CASES.read_text())}",
      "v = lambda name, value, finish='stop': canary.json_verdict(cases[name], value if isinstance(value, str) else json.dumps(value), finish)",
      "print(v('person', {'name': 'x', 'age': 41, 'role': 'nurse'}), v('person', {'name': 'x', 'age': 41.5, 'role': 'nurse'}), v('person', {'name': 'x', 'age': 1, 'role': 'nurse', 'z': 1}), v('person', {'name': '', 'age': 1, 'role': 'nurse'}), sep='|')",
      "print(v('tree', {'title': 'a', 'children': [{'title': 'b', 'children': []}]}), v('tree', {'title': 'a', 'children': [{'title': 'b'}]}), sep='|')",
      "print(v('union', {'action': 'search', 'query': 'x'}), v('union', {'action': 'search', 'text': 'x'}), v('object', []), sep='|')",
      "print(v('object', '{', 'length'), v('object', 'Sure: {}'), v('object', '{\"a\": NaN}'), v('object', '{\"a\": -Infinity}'), sep='|')",
      "print(canary.satisfies(float('inf'), {'type': 'number'}, {}), canary.satisfies(float('inf'), {'type': 'integer'}, {}), canary.satisfies(True, {'enum': [0, 1]}, {}), canary.satisfies([1.0], {'const': [1]}, {}), sep='|')",
      "try: canary.satisfies(1, {'minimum': 0}, {})\nexcept RuntimeError as e: print(e)",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim().split("\n")).toEqual([
      "valid|breaks the schema|breaks the schema|breaks the schema", "valid|breaks the schema", "valid|breaks the schema|breaks the schema",
      "unfinished (length)|not JSON|not JSON|not JSON", "False|False|False|True", "the validator does not know ['minimum']",
    ]);
  });

  it("judges demanded tool calls by choice, count and schema, also when streamed (INFER-701)", () => {
    const run = pythonUnit([
      "import json",
      "cases = {c['name']: c for c in json.loads(canary.TOOL_CASES.read_text())}",
      "call = lambda name, **a: {'function': {'name': name, 'arguments': json.dumps(a)}}",
      "v = lambda case, *calls, finish='tool_calls': canary.forced_verdict(cases[case], list(calls), finish)",
      "oslo, web = call('get_weather', city='Oslo'), call('search_web', query='x')",
      "print(v('required', oslo), v('required', oslo, web), v('required', finish='stop'), v('required', call('other')), v('required', oslo, finish='length'), v('named', web, finish='stop'), v('required', oslo, finish='other'), sep='|')",
      "print(v('named', web), v('named', oslo), v('named', web, web), v('single', oslo, oslo), sep='|')",
      "print(v('required', call('get_weather', city=1)), v('required', call('get_weather')), v('required', {'function': {'name': 'get_weather', 'arguments': '{'}}), sep='|')",
      "parts = [{'index': 0, 'function': {'name': 'get_weather', 'arguments': ''}}, {'index': 0, 'function': {'arguments': '{\"city\": '}}, {'index': 1, 'function': {'name': 'search_web', 'arguments': '{\"query\": \"x\"}'}}, {'index': 0, 'function': {'arguments': '\"Oslo\"}'}}]",
      "print(v('required', *canary.joined_calls(parts)), len(canary.joined_calls(parts)))",
      "class A: json_constraint = True",
      "print(sorted(canary.forced_fields(A, cases['single'])))",
    ].join("\n"));
    expect(run.stderr).toBe("");
    expect(run.stdout.trim().split("\n")).toEqual([
      "valid|valid|no call|called other|unfinished (length)|valid|finish_reason other", "valid|called get_weather|more than one call|more than one call",
      "arguments break the schema|arguments break the schema|arguments are not a JSON text", "valid 2",
      "['constraint', 'parallel_tool_calls', 'tool_choice', 'tools']",
    ]);
  });
});
