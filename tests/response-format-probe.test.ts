import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  JSON_OBJECT_CANARY_PROMPT,
  JSON_SCHEMA_CANARY_PROMPT,
  evaluateResponseFormatContent,
  runResponseFormatProbe,
} from "../src/homeserver/response-format-probe.js";

const execFileAsync = promisify(execFile);
const FAKE_KEY = "sk-synthetic-secret-token-never-log";
const CLI_PATH = resolve("scripts/response-format-probe.ts");
const TSX_BIN = resolve("node_modules/.bin/tsx");

function chatResponse(
  content: unknown,
  opts: { status?: number; finishReason?: string; captureHeader?: string | null } = {},
): Response {
  const status = opts.status ?? 200;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.captureHeader !== null) {
    headers["x-content-capture"] = opts.captureHeader ?? "suppressed";
  }
  return new Response(
    JSON.stringify({ choices: [{ finish_reason: opts.finishReason ?? "stop", message: { content } }] }),
    { status, headers },
  );
}

function makeSequenceFetch(responses: Array<Response | Error>) {
  const seen: Array<{ url: string; method: string | undefined; redirect: string | undefined; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let idx = 0;
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    seen.push({
      url: String(input),
      method: init?.method,
      redirect: init?.redirect,
      headers: rawHeaders,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    const next = responses[idx++];
    if (!next) throw new Error("unexpected extra fetch");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

describe("evaluateResponseFormatContent", () => {
  it("evaluates json_object strictly as a plain JSON object", () => {
    expect(evaluateResponseFormatContent("json_object", '{"ok":true}')).toEqual({ verdict: "enforced", reasons: [] });
    expect(evaluateResponseFormatContent("json_object", "hello plain text")).toEqual({ verdict: "ignored", reasons: ["non_json_output"] });
    expect(evaluateResponseFormatContent("json_object", '["a","b"]')).toEqual({ verdict: "ignored", reasons: ["non_object_json"] });
    expect(evaluateResponseFormatContent("json_object", "42")).toEqual({ verdict: "ignored", reasons: ["non_object_json"] });
    expect(evaluateResponseFormatContent("json_object", "null")).toEqual({ verdict: "ignored", reasons: ["non_object_json"] });
  });

  it("evaluates strict json_schema keys, enum, and types", () => {
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"pass","count":1}')).toEqual({ verdict: "enforced", reasons: [] });
    expect(evaluateResponseFormatContent("json_schema", "not json")).toEqual({ verdict: "ignored", reasons: ["non_json_output"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"neutral","count":1}')).toEqual({ verdict: "ignored", reasons: ["schema_enum_violation"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"pass","count":1,"notes":"extra"}')).toEqual({ verdict: "ignored", reasons: ["schema_extra_key"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"pass"}')).toEqual({ verdict: "ignored", reasons: ["schema_missing_key"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"fail","count":"1"}')).toEqual({ verdict: "ignored", reasons: ["schema_type_violation"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"fail","count":1.5}')).toEqual({ verdict: "ignored", reasons: ["schema_type_violation"] });
  });
});

describe("runResponseFormatProbe", () => {
  it("passes only when the control violates format and the formatted call conforms", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      chatResponse("one two three"), // json_object control (plain text)
      chatResponse('{"words":"ignored"}'), // json_object formatted (JSON object)
      chatResponse('{"verdict":"neutral","count":1,"notes":"extra"}'), // json_schema control
      chatResponse('{"verdict":"pass","count":1}'), // json_schema formatted
    ]);
    const report = await runResponseFormatProbe(["qwen4-35b-a3b"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      fetchImpl,
    });
    expect(report).toEqual({
      source: "response-format-probe-v1",
      allEnforced: true,
      results: [{
        model: "qwen4-35b-a3b",
        allEnforced: true,
        checks: [
          { check: "json_object", verdict: "enforced", httpStatus: 200, controlHttpStatus: 200, reasons: [] },
          { check: "json_schema", verdict: "enforced", httpStatus: 200, controlHttpStatus: 200, reasons: [] },
        ],
      }],
    });
    expect(seen).toHaveLength(4);
    for (const call of seen) {
      expect(call.url).toBe("https://gateway.test/v1/chat/completions");
      expect(call.redirect).toBe("manual");
      expect(call.headers["x-content-capture"]).toBe("none");
      expect(call.headers["x-traffic-purpose"]).toBe("synthetic");
      expect(call.headers["authorization"]).toBe(`Bearer ${FAKE_KEY}`);
    }
    expect(seen[0]!.body["response_format"]).toBeUndefined();
    expect(seen[1]!.body["response_format"]).toEqual({ type: "json_object" });
    expect(seen[2]!.body["response_format"]).toBeUndefined();
    expect(seen[3]!.body["response_format"]).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
  });

  it("reports inconclusive when the control also conforms or is inconclusive", async () => {
    const { fetchImpl } = makeSequenceFetch([
      chatResponse('{"already":"json"}'), // control conforms
      chatResponse('{"formatted":"json"}'), // formatted conforms
      new Response("upstream down", { status: 503 }), // control fails
      chatResponse('{"formatted":"json"}'), // formatted conforms
    ]);
    const report = await runResponseFormatProbe(["m1", "m2"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "json_object",
      fetchImpl,
    });
    expect(report.allEnforced).toBe(false);
    expect(report.results[0]!.checks[0]).toEqual({
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: 200,
      controlHttpStatus: 200,
      reasons: ["control_also_conformed"],
    });
    expect(report.results[1]!.checks[0]).toEqual({
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: 200,
      controlHttpStatus: 503,
      reasons: ["control_inconclusive", "upstream_unavailable"],
    });
  });

  it("fails closed when the gateway omits X-Content-Capture: suppressed without sending a second call", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      chatResponse("plain text", { captureHeader: null }),
    ]);
    const report = await runResponseFormatProbe(["m1"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "json_object",
      fetchImpl,
    });
    expect(seen).toHaveLength(1);
    expect(report.allEnforced).toBe(false);
    expect(report.results[0]!.checks[0]).toEqual({
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: null,
      controlHttpStatus: 200,
      reasons: ["content_capture_not_suppressed"],
    });
  });

  it("classifies finish_reason=length truncation as inconclusive rather than ignored", async () => {
    const { fetchImpl } = makeSequenceFetch([
      chatResponse("plain text"),
      chatResponse('{"truncated":', { finishReason: "length" }),
    ]);
    const report = await runResponseFormatProbe(["m1"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "json_object",
      fetchImpl,
    });
    expect(report.allEnforced).toBe(false);
    expect(report.results[0]!.checks[0]).toEqual({
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: 200,
      controlHttpStatus: 200,
      reasons: ["truncated_length"],
    });
  });

  it("reports ignored verdicts and never leaks prompt, model output, or secret key", async () => {
    const leakedOutput = "SUPER_UNIQUE_MODEL_BODY_LEAK_12345";
    const { fetchImpl } = makeSequenceFetch([
      chatResponse("plain text"),
      chatResponse(leakedOutput),
      chatResponse('{"verdict":"neutral","count":1,"notes":"extra"}'),
      chatResponse('{"verdict":"neutral","count":1,"notes":"' + leakedOutput + '"}'),
    ]);
    const report = await runResponseFormatProbe(["mellum"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      fetchImpl,
    });
    expect(report.allEnforced).toBe(false);
    expect(report.results[0]!.checks[0]).toEqual({
      check: "json_object",
      verdict: "ignored",
      httpStatus: 200,
      controlHttpStatus: 200,
      reasons: ["non_json_output"],
    });
    expect(report.results[0]!.checks[1]).toEqual({
      check: "json_schema",
      verdict: "ignored",
      httpStatus: 200,
      controlHttpStatus: 200,
      reasons: ["schema_extra_key", "schema_enum_violation"],
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(FAKE_KEY);
    expect(serialized).not.toContain(leakedOutput);
    expect(serialized).not.toContain(JSON_OBJECT_CANARY_PROMPT);
    expect(serialized).not.toContain(JSON_SCHEMA_CANARY_PROMPT);
  });

  it("maps HTTP errors, redirects, empty content, timeouts, and network throws to inconclusive", async () => {
    const timeoutErr = new Error("timed out");
    timeoutErr.name = "TimeoutError";
    const { fetchImpl } = makeSequenceFetch([
      chatResponse("plain"), new Response("bad gateway body", { status: 502 }),
      chatResponse("plain"), new Response("service unavailable", { status: 503 }),
      chatResponse("plain"), new Response("unauthorized", { status: 401 }),
      chatResponse("plain"), new Response(null, { status: 302, headers: { location: "https://evil.test" } }),
      chatResponse("plain"), chatResponse(""),
      chatResponse("plain"), timeoutErr,
      chatResponse("plain"), new Error("socket hang up"),
    ]);
    const report = await runResponseFormatProbe(
      ["m1", "m2", "m3", "m4", "m5", "m6", "m7"],
      { baseUrl: "https://gateway.test", apiKey: FAKE_KEY, mode: "json_object", fetchImpl },
    );
    expect(report.allEnforced).toBe(false);
    expect(report.results.map((r) => r.checks[0])).toEqual([
      { check: "json_object", verdict: "inconclusive", httpStatus: 502, controlHttpStatus: 200, reasons: ["upstream_unavailable"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 503, controlHttpStatus: 200, reasons: ["upstream_unavailable"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 401, controlHttpStatus: 200, reasons: ["auth_rejected"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 302, controlHttpStatus: 200, reasons: ["unexpected_redirect"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 200, controlHttpStatus: 200, reasons: ["empty_content"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: null, controlHttpStatus: 200, reasons: ["request_timeout"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: null, controlHttpStatus: 200, reasons: ["network_error"] },
    ]);
    expect(JSON.stringify(report)).not.toContain("bad gateway body");
    expect(JSON.stringify(report)).not.toContain("socket hang up");
  });
});

describe("scripts/response-format-probe.ts CLI", () => {
  it("supports --dry-run without an API key and exits 0", async () => {
    const env = { ...process.env };
    delete env["M5_API_KEY"];
    delete env["HOMESERVER_API_KEY"];
    const { stdout } = await execFileAsync(TSX_BIN, [
      CLI_PATH, "--base-url", "https://gateway.test", "--model", "qwen4-35b-a3b", "--mode", "both", "--dry-run", "--json",
    ], { env });
    const parsed = JSON.parse(stdout) as { dryRun: boolean; targets: Array<{ model: string; requestCount: number }> };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.targets).toEqual([{ model: "qwen4-35b-a3b", checks: ["json_object", "json_schema"], requestCount: 4 }]);
  });

  it("drains large piped stdout completely on dry-run without truncating JSON", async () => {
    const args = [CLI_PATH, "--base-url", "https://gateway.test", "--mode", "both", "--dry-run", "--json"];
    for (let i = 0; i < 1500; i += 1) {
      args.push("--model", `model-${String(i).padStart(4, "0")}`);
    }
    const { stdout } = await execFileAsync(TSX_BIN, args, { maxBuffer: 10 * 1024 * 1024 });
    const parsed = JSON.parse(stdout) as { dryRun: boolean; targets: unknown[] };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.targets).toHaveLength(1500);
  });

  it("rejects --api-key in argv with exit 2", async () => {
    for (const badArgs of [
      ["--api-key", FAKE_KEY],
      [`--api-key=${FAKE_KEY}`],
    ]) {
      let exitCode = 0;
      let stderr = "";
      try {
        await execFileAsync(TSX_BIN, [CLI_PATH, "--base-url", "https://gateway.test", "--model", "m", ...badArgs]);
      } catch (err) {
        const e = err as { code?: number; stderr?: string };
        exitCode = e.code ?? -1;
        stderr = e.stderr ?? "";
      }
      expect(exitCode).toBe(2);
      expect(stderr).toContain("forbidden");
      expect(stderr).not.toContain(FAKE_KEY);
    }
  });

  it("exits 1 loudly when the backend ignores response_format or is inconclusive", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "x-content-capture": "suppressed" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "hello plain text" } }] }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    try {
      const { port } = server.address() as { port: number };
      let exitCode = 0;
      let stdout = "";
      try {
        await execFileAsync(
          TSX_BIN,
          [CLI_PATH, "--base-url", `http://127.0.0.1:${port}`, "--model", "mellum", "--mode", "json_object", "--json"],
          { env: { ...process.env, M5_API_KEY: FAKE_KEY } },
        );
      } catch (err) {
        const e = err as { code?: number; stdout?: string };
        exitCode = e.code ?? -1;
        stdout = e.stdout ?? "";
      }
      expect(exitCode).toBe(1);
      const parsed = JSON.parse(stdout) as { allEnforced: boolean; results: Array<{ checks: Array<{ verdict: string; reasons: string[] }> }> };
      expect(parsed.allEnforced).toBe(false);
      expect(parsed.results[0]!.checks[0]).toMatchObject({ verdict: "ignored", reasons: ["non_json_output"] });
      expect(stdout).not.toContain(FAKE_KEY);
      expect(stdout).not.toContain("hello plain text");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
