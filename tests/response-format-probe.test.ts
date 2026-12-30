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
  opts: {
    status?: number;
    finishReason?: string | null;
    captureHeader?: string | null;
    servedModel?: string | null;
  } = {},
): Response {
  const status = opts.status ?? 200;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.captureHeader !== null) {
    headers["x-content-capture"] = opts.captureHeader ?? "suppressed";
  }
  if (opts.servedModel !== null && opts.servedModel !== undefined) {
    headers["x-served-model"] = opts.servedModel;
  }
  const choice: Record<string, unknown> = { message: { content } };
  if (opts.finishReason !== null) {
    choice["finish_reason"] = opts.finishReason ?? "stop";
  }
  return new Response(
    JSON.stringify({ choices: [choice] }),
    { status, headers },
  );
}

function namedError(name: string): Error {
  const err = new Error("timed out");
  err.name = name;
  return err;
}

function makeSequenceFetch(responses: Array<Response | Error>) {
  const seen: Array<{ url: string; method: string | undefined; redirect: string | undefined; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let idx = 0;
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seen.push({
      url: String(input),
      method: init?.method,
      redirect: init?.redirect,
      headers: rawHeaders,
      body,
    });
    const next = responses[idx++];
    if (!next) throw new Error("unexpected extra fetch");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

function modelChatResponse(
  model: string,
  content: unknown,
  opts: { status?: number; finishReason?: string | null; captureHeader?: string | null; servedModel?: string | null } = {},
): Response {
  return chatResponse(content, { ...opts, servedModel: opts.servedModel === undefined ? model : opts.servedModel });
}

describe("evaluateResponseFormatContent", () => {
  it("evaluates json_object strictly as a plain JSON object", () => {
    expect(evaluateResponseFormatContent("json_object", '{"ok":true}')).toEqual({ verdict: "conformed", reasons: [] });
    expect(evaluateResponseFormatContent("json_object", "hello plain text")).toEqual({ verdict: "ignored", reasons: ["non_json_output"] });
    expect(evaluateResponseFormatContent("json_object", '["a","b"]')).toEqual({ verdict: "ignored", reasons: ["non_object_json"] });
    expect(evaluateResponseFormatContent("json_object", "42")).toEqual({ verdict: "ignored", reasons: ["non_object_json"] });
    expect(evaluateResponseFormatContent("json_object", "null")).toEqual({ verdict: "ignored", reasons: ["non_object_json"] });
  });

  it("evaluates strict json_schema keys, enum, and types", () => {
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"pass","count":1}')).toEqual({ verdict: "conformed", reasons: [] });
    expect(evaluateResponseFormatContent("json_schema", "not json")).toEqual({ verdict: "ignored", reasons: ["non_json_output"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"neutral","count":1}')).toEqual({ verdict: "ignored", reasons: ["schema_enum_violation"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"pass","count":1,"notes":"extra"}')).toEqual({ verdict: "ignored", reasons: ["schema_extra_key"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"pass"}')).toEqual({ verdict: "ignored", reasons: ["schema_missing_key"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"fail","count":"1"}')).toEqual({ verdict: "ignored", reasons: ["schema_type_violation"] });
    expect(evaluateResponseFormatContent("json_schema", '{"verdict":"fail","count":1.5}')).toEqual({ verdict: "ignored", reasons: ["schema_type_violation"] });
  });
});

describe("runResponseFormatProbe", () => {
  it("reports conformed (grammar not proven) only when control violates format and formatted conforms", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      modelChatResponse("qwen4-35b-a3b", "one two three"), // json_object control (plain text)
      modelChatResponse("qwen4-35b-a3b", '{"words":"ignored"}'), // json_object formatted (JSON object)
      modelChatResponse("qwen4-35b-a3b", '{"verdict":"neutral","count":1,"notes":"extra"}'), // json_schema control
      modelChatResponse("qwen4-35b-a3b", '{"verdict":"pass","count":1}'), // json_schema formatted
    ]);
    const report = await runResponseFormatProbe(["qwen4-35b-a3b"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      maxTokens: 512,
      fetchImpl,
    });
    expect(report).toEqual({
      source: "response-format-probe-v1",
      allConformed: true,
      abortedCaptureUnsuppressed: false,
      results: [{
        model: "qwen4-35b-a3b",
        allConformed: true,
        checks: [
          { check: "json_object", verdict: "conformed", httpStatus: 200, controlHttpStatus: 200, reasons: ["grammar_not_proven"] },
          { check: "json_schema", verdict: "conformed", httpStatus: 200, controlHttpStatus: 200, reasons: ["grammar_not_proven"] },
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
      expect(call.body["max_tokens"]).toBe(512);
    }
    expect(seen[0]!.body["response_format"]).toBeUndefined();
    expect(seen[1]!.body["response_format"]).toEqual({ type: "json_object" });
    expect(seen[2]!.body["response_format"]).toBeUndefined();
    expect(seen[3]!.body["response_format"]).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
  });

  it("reports inconclusive when the control also conforms or is inconclusive", async () => {
    const { fetchImpl } = makeSequenceFetch([
      modelChatResponse("m1", '{"already":"json"}'), // control conforms
      modelChatResponse("m1", '{"formatted":"json"}'), // formatted conforms
      new Response("upstream down", { status: 503, headers: { "x-content-capture": "suppressed" } }), // control fails
      modelChatResponse("m2", '{"formatted":"json"}'), // formatted conforms
    ]);
    const report = await runResponseFormatProbe(["m1", "m2"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "json_object",
      fetchImpl,
    });
    expect(report.allConformed).toBe(false);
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

  it("aborts the entire multi-model, multi-check probe on the first missing capture-suppression header", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      modelChatResponse("m1", "plain text", { captureHeader: null }),
    ]);
    const report = await runResponseFormatProbe(["m1", "m2"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "both",
      fetchImpl,
    });
    expect(seen).toHaveLength(1);
    expect(report.allConformed).toBe(false);
    expect(report.abortedCaptureUnsuppressed).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.checks).toEqual([{
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: null,
      controlHttpStatus: 200,
      reasons: ["content_capture_not_suppressed"],
    }]);
  });

  it("aborts the entire probe when a non-200 error response lacks capture-suppression acknowledgment", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      new Response("bad gateway", { status: 502 }),
    ]);
    const report = await runResponseFormatProbe(["m1", "m2"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "both",
      fetchImpl,
    });
    expect(seen).toHaveLength(1);
    expect(report.allConformed).toBe(false);
    expect(report.abortedCaptureUnsuppressed).toBe(true);
    expect(report.results[0]!.checks).toEqual([{
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: null,
      controlHttpStatus: 502,
      reasons: ["content_capture_not_suppressed"],
    }]);
  });

  it("rejects missing or mismatched X-Served-Model on HTTP 200 as inconclusive", async () => {
    const { fetchImpl } = makeSequenceFetch([
      modelChatResponse("m1", "plain text", { servedModel: null }),
      modelChatResponse("m1", '{"ok":true}'),
      modelChatResponse("m2", "plain text"),
      modelChatResponse("m2", '{"ok":true}', { servedModel: "other-model" }),
    ]);
    const report = await runResponseFormatProbe(["m1", "m2"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "json_object",
      fetchImpl,
    });
    expect(report.allConformed).toBe(false);
    expect(report.results[0]!.checks[0]).toEqual({
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: 200,
      controlHttpStatus: 200,
      reasons: ["control_inconclusive", "served_model_unverified"],
    });
    expect(report.results[1]!.checks[0]).toEqual({
      check: "json_object",
      verdict: "inconclusive",
      httpStatus: 200,
      controlHttpStatus: 200,
      reasons: ["served_model_mismatch"],
    });
  });

  it("classifies finish_reason=length truncation and non-stop completions as inconclusive", async () => {
    const { fetchImpl } = makeSequenceFetch([
      modelChatResponse("m1", "plain text"),
      modelChatResponse("m1", '{"truncated":', { finishReason: "length" }),
      modelChatResponse("m2", "partial", { finishReason: "content_filter" }),
      modelChatResponse("m2", '{"ok":true}'),
      modelChatResponse("m3", "plain text", { finishReason: null }),
      modelChatResponse("m3", '{"ok":true}'),
    ]);
    const report = await runResponseFormatProbe(["m1", "m2", "m3"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      mode: "json_object",
      fetchImpl,
    });
    expect(report.allConformed).toBe(false);
    expect(report.results.map((r) => r.checks[0])).toEqual([
      { check: "json_object", verdict: "inconclusive", httpStatus: 200, controlHttpStatus: 200, reasons: ["truncated_length"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 200, controlHttpStatus: 200, reasons: ["control_inconclusive", "unfinished_completion"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 200, controlHttpStatus: 200, reasons: ["control_inconclusive", "unfinished_completion"] },
    ]);
  });

  it("reports ignored verdicts and never leaks prompt, model output, or secret key", async () => {
    const leakedOutput = "SUPER_UNIQUE_MODEL_BODY_LEAK_12345";
    const { fetchImpl } = makeSequenceFetch([
      modelChatResponse("mellum", "plain text"),
      modelChatResponse("mellum", leakedOutput),
      modelChatResponse("mellum", '{"verdict":"neutral","count":1,"notes":"extra"}'),
      modelChatResponse("mellum", '{"verdict":"neutral","count":1,"notes":"' + leakedOutput + '"}'),
    ]);
    const report = await runResponseFormatProbe(["mellum"], {
      baseUrl: "https://gateway.test",
      apiKey: FAKE_KEY,
      fetchImpl,
    });
    expect(report.allConformed).toBe(false);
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

  it("maps acknowledged HTTP errors, redirects, empty content, and body failures to inconclusive without aborting", async () => {
    const suppressed = { "x-content-capture": "suppressed" };
    // Headers (and the acknowledgment) arrive, then the body stream fails.
    const failingBody = (model: string, err: Error) => new Response(
      new ReadableStream({ start: (controller) => controller.error(err) }),
      { status: 200, headers: { ...suppressed, "x-served-model": model } },
    );
    const { fetchImpl } = makeSequenceFetch([
      modelChatResponse("m1", "plain"), new Response("bad gateway body", { status: 502, headers: suppressed }),
      modelChatResponse("m2", "plain"), new Response("service unavailable", { status: 503, headers: suppressed }),
      modelChatResponse("m3", "plain"), new Response("unauthorized", { status: 401, headers: suppressed }),
      modelChatResponse("m4", "plain"), new Response(null, { status: 302, headers: { ...suppressed, location: "https://evil.test" } }),
      modelChatResponse("m5", "plain"), modelChatResponse("m5", ""),
      modelChatResponse("m6", "plain"), failingBody("m6", namedError("TimeoutError")),
      modelChatResponse("m7", "plain"), failingBody("m7", new Error("socket hang up")),
    ]);
    const report = await runResponseFormatProbe(
      ["m1", "m2", "m3", "m4", "m5", "m6", "m7"],
      { baseUrl: "https://gateway.test", apiKey: FAKE_KEY, mode: "json_object", fetchImpl },
    );
    expect(report.allConformed).toBe(false);
    expect(report.results.map((r) => r.checks[0])).toEqual([
      { check: "json_object", verdict: "inconclusive", httpStatus: 502, controlHttpStatus: 200, reasons: ["upstream_unavailable"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 503, controlHttpStatus: 200, reasons: ["upstream_unavailable"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 401, controlHttpStatus: 200, reasons: ["auth_rejected"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 302, controlHttpStatus: 200, reasons: ["unexpected_redirect"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 200, controlHttpStatus: 200, reasons: ["empty_content"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 200, controlHttpStatus: 200, reasons: ["request_timeout"] },
      { check: "json_object", verdict: "inconclusive", httpStatus: 200, controlHttpStatus: 200, reasons: ["network_error"] },
    ]);
    expect(report.abortedCaptureUnsuppressed).toBe(false);
    expect(JSON.stringify(report)).not.toContain("bad gateway body");
    expect(JSON.stringify(report)).not.toContain("socket hang up");
  });

  const unacknowledged: Array<[string, () => Response | Error, number | null, string]> = [
    ["timeout", () => namedError("TimeoutError"), null, "request_timeout"],
    ["abort error", () => namedError("AbortError"), null, "request_timeout"],
    ["network error", () => new Error("socket hang up"), null, "network_error"],
    ["301 redirect", () => new Response(null, { status: 301, headers: { location: "https://evil.test" } }), 301, "unexpected_redirect"],
    ["302 redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.test" } }), 302, "unexpected_redirect"],
    ["307 redirect", () => new Response(null, { status: 307, headers: { location: "https://evil.test" } }), 307, "unexpected_redirect"],
    ["308 redirect", () => new Response(null, { status: 308, headers: { location: "https://evil.test" } }), 308, "unexpected_redirect"],
    ["401", () => new Response("unauthorized", { status: 401 }), 401, "auth_rejected"],
    ["403", () => new Response("forbidden", { status: 403 }), 403, "auth_rejected"],
  ];

  it.each(unacknowledged)(
    "aborts the entire probe when the control call ends in an unacknowledged %s",
    async (_name, failure, status, reason) => {
      const { fetchImpl, seen } = makeSequenceFetch([failure()]);
      const report = await runResponseFormatProbe(["m1", "m2"], {
        baseUrl: "https://gateway.test", apiKey: FAKE_KEY, mode: "both", fetchImpl,
      });
      expect(seen).toHaveLength(1);
      expect(report.allConformed).toBe(false);
      expect(report.abortedCaptureUnsuppressed).toBe(true);
      expect(report.results).toEqual([{
        model: "m1",
        allConformed: false,
        checks: [{ check: "json_object", verdict: "inconclusive", httpStatus: null, controlHttpStatus: status, reasons: [reason] }],
      }]);
    },
  );

  it.each(unacknowledged)(
    "aborts the entire probe when the formatted call ends in an unacknowledged %s",
    async (_name, failure, status, reason) => {
      const { fetchImpl, seen } = makeSequenceFetch([modelChatResponse("m1", "plain"), failure()]);
      const report = await runResponseFormatProbe(["m1", "m2"], {
        baseUrl: "https://gateway.test", apiKey: FAKE_KEY, mode: "both", fetchImpl,
      });
      expect(seen).toHaveLength(2);
      expect(report.allConformed).toBe(false);
      expect(report.abortedCaptureUnsuppressed).toBe(true);
      expect(report.results).toEqual([{
        model: "m1",
        allConformed: false,
        checks: [{ check: "json_object", verdict: "inconclusive", httpStatus: status, controlHttpStatus: 200, reasons: [reason] }],
      }]);
    },
  );

  it("validates every model before sending the first request", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([]);
    await expect(runResponseFormatProbe(["m1", "bad model"], {
      baseUrl: "https://gateway.test", apiKey: FAKE_KEY, fetchImpl,
    })).rejects.toThrow("model-invalid");
    expect(seen).toHaveLength(0);
  });

  const invalidModelLists: Array<[string, readonly string[], string]> = [
    ["empty list", [], "models-required"],
    ["empty string", [""], "model-invalid"],
    ["whitespace-only string", ["   "], "model-invalid"],
    ["tab/newline-only string", ["\t\n"], "model-invalid"],
    ["leading whitespace", [" m1"], "model-invalid"],
    ["trailing whitespace", ["m1 "], "model-invalid"],
    ["embedded space", ["bad model"], "model-invalid"],
    ["leading dash", ["-m1"], "model-invalid"],
    ["illegal character", ["m1!"], "model-invalid"],
    ["empty string after a valid model", ["m1", ""], "model-invalid"],
    ["invalid model after valid models", ["m1", "m2", "bad model"], "model-invalid"],
  ];

  it.each(invalidModelLists)(
    "rejects %s before any HTTP call",
    async (_name, models, expectedError) => {
      const { fetchImpl, seen } = makeSequenceFetch([]);
      await expect(runResponseFormatProbe(models, {
        baseUrl: "https://gateway.test", apiKey: FAKE_KEY, fetchImpl,
      })).rejects.toThrow(expectedError);
      expect(seen).toHaveLength(0);
    },
  );

  // Direct library callers in untyped JS can pass non-strings; RegExp.test
  // coerces them ("null", "undefined", "123", "m1"), so these must be
  // rejected by an explicit typeof check, not by the regex alone.
  const nonStringModelLists: Array<[string, unknown, string]> = [
    ["null entry", [null], "model-invalid"],
    ["undefined entry", [undefined], "model-invalid"],
    ["numeric entry", [123], "model-invalid"],
    ["boolean entry", [true], "model-invalid"],
    ["array entry", [["m1"]], "model-invalid"],
    ["valid model followed by null", ["m1", null], "model-invalid"],
    ["bare string instead of a list", "m1", "models-required"],
    ["null instead of a list", null, "models-required"],
    ["undefined instead of a list", undefined, "models-required"],
    ["number instead of a list", 42, "models-required"],
  ];

  it.each(nonStringModelLists)(
    "rejects %s before any HTTP call",
    async (_name, models, expectedError) => {
      const { fetchImpl, seen } = makeSequenceFetch([]);
      await expect(runResponseFormatProbe(models as readonly string[], {
        baseUrl: "https://gateway.test", apiKey: FAKE_KEY, fetchImpl,
      })).rejects.toThrow(expectedError);
      expect(seen).toHaveLength(0);
    },
  );

  it("aborts on an unacknowledged timeout for a later model and never probes the remaining models", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      modelChatResponse("m1", "one two three"), // m1 json_object control
      modelChatResponse("m1", '{"words":"ignored"}'), // m1 json_object formatted
      modelChatResponse("m1", '{"verdict":"neutral","count":1,"notes":"extra"}'), // m1 json_schema control
      modelChatResponse("m1", '{"verdict":"pass","count":1}'), // m1 json_schema formatted
      namedError("TimeoutError"), // m2 json_object control: no capture ack
    ]);
    const report = await runResponseFormatProbe(["m1", "m2", "m3"], {
      baseUrl: "https://gateway.test", apiKey: FAKE_KEY, mode: "both", fetchImpl,
    });
    expect(seen).toHaveLength(5);
    expect(seen.map((call) => call.body["model"])).toEqual(["m1", "m1", "m1", "m1", "m2"]);
    expect(report.allConformed).toBe(false);
    expect(report.abortedCaptureUnsuppressed).toBe(true);
    expect(report.results).toHaveLength(2);
    expect(report.results[0]!.allConformed).toBe(true);
    expect(report.results[1]).toEqual({
      model: "m2",
      allConformed: false,
      checks: [{ check: "json_object", verdict: "inconclusive", httpStatus: null, controlHttpStatus: null, reasons: ["request_timeout"] }],
    });
  });

  it("aborts on an unacknowledged 401 on the second check's control and never sends its formatted call or the next model", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      modelChatResponse("m1", "one two three"), // m1 json_object control
      modelChatResponse("m1", '{"words":"ignored"}'), // m1 json_object formatted
      new Response("unauthorized", { status: 401 }), // m1 json_schema control: no capture ack
    ]);
    const report = await runResponseFormatProbe(["m1", "m2"], {
      baseUrl: "https://gateway.test", apiKey: FAKE_KEY, mode: "both", fetchImpl,
    });
    expect(seen).toHaveLength(3);
    expect(seen.map((call) => call.body["model"])).toEqual(["m1", "m1", "m1"]);
    expect(report.allConformed).toBe(false);
    expect(report.abortedCaptureUnsuppressed).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.checks).toEqual([
      { check: "json_object", verdict: "conformed", httpStatus: 200, controlHttpStatus: 200, reasons: ["grammar_not_proven"] },
      { check: "json_schema", verdict: "inconclusive", httpStatus: null, controlHttpStatus: 401, reasons: ["auth_rejected"] },
    ]);
  });

  it("aborts on an unacknowledged 307 redirect on the second check's formatted call and never probes the next model", async () => {
    const { fetchImpl, seen } = makeSequenceFetch([
      modelChatResponse("m1", "one two three"), // m1 json_object control
      modelChatResponse("m1", '{"words":"ignored"}'), // m1 json_object formatted
      modelChatResponse("m1", '{"verdict":"neutral","count":1,"notes":"extra"}'), // m1 json_schema control
      new Response(null, { status: 307, headers: { location: "https://evil.test" } }), // formatted: no capture ack
    ]);
    const report = await runResponseFormatProbe(["m1", "m2"], {
      baseUrl: "https://gateway.test", apiKey: FAKE_KEY, mode: "both", fetchImpl,
    });
    expect(seen).toHaveLength(4);
    expect(seen.map((call) => call.body["model"])).toEqual(["m1", "m1", "m1", "m1"]);
    expect(report.allConformed).toBe(false);
    expect(report.abortedCaptureUnsuppressed).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.checks[1]).toEqual({
      check: "json_schema", verdict: "inconclusive", httpStatus: 307, controlHttpStatus: 200, reasons: ["unexpected_redirect"],
    });
  });
});

describe("scripts/response-format-probe.ts CLI", () => {
  it("supports --dry-run with --max-tokens without an API key and exits 0", async () => {
    const env = { ...process.env };
    delete env["M5_API_KEY"];
    delete env["HOMESERVER_API_KEY"];
    const { stdout } = await execFileAsync(TSX_BIN, [
      CLI_PATH, "--base-url", "https://gateway.test", "--model", "qwen4-35b-a3b", "--mode", "both", "--max-tokens", "2048", "--dry-run", "--json",
    ], { env });
    const parsed = JSON.parse(stdout) as { dryRun: boolean; maxTokens: number; targets: Array<{ model: string; maxTokensByCheck: Record<string, number>; requestCount: number }> };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.maxTokens).toBe(2048);
    expect(parsed.targets).toEqual([{
      model: "qwen4-35b-a3b",
      checks: ["json_object", "json_schema"],
      maxTokensByCheck: { json_object: 2048, json_schema: 2048 },
      requestCount: 4,
    }]);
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
      res.writeHead(200, {
        "content-type": "application/json",
        "x-content-capture": "suppressed",
        "x-served-model": "mellum",
      });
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
      const parsed = JSON.parse(stdout) as { allConformed: boolean; results: Array<{ checks: Array<{ verdict: string; reasons: string[] }> }> };
      expect(parsed.allConformed).toBe(false);
      expect(parsed.results[0]!.checks[0]).toMatchObject({ verdict: "ignored", reasons: ["non_json_output"] });
      expect(stdout).not.toContain(FAKE_KEY);
      expect(stdout).not.toContain("hello plain text");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
