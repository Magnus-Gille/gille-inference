import { describe, expect, it, vi } from "vitest";

import { runStrixPrefixCacheProbe } from "../scripts/strix-prefix-cache-probe.js";

const ARGV = [
  "--base-url", "http://m5:8080/v1",
  "--model", "qwen36-a3b",
  "--provenance", "provenance.json",
  "--out", "result/prefix-cache",
  "--api-key-env", "TEST_KEY",
  "--stable-items", "1800",
  "--max-tokens", "1",
  "--timeout-ms", "180000",
  "--max-quota-retries", "2",
  "--max-retry-after-s", "60",
];

const PROVENANCE = JSON.stringify({
  schemaVersion: 1,
  modelArtifactSha256: "a".repeat(64),
  runtimeCommit: "b".repeat(40),
  runtimeBinarySha256: "c".repeat(64),
  serverArgsSha256: "d".repeat(64),
  backend: "vulkan",
  quant: "Q4_K_M",
  kernel: "6.14.0",
  mesaVersion: "26.1.4",
  rocmVersion: null,
  contextSize: 131072,
  kvTypeK: "f16",
  kvTypeV: "f16",
  flashAttention: "on",
  batch: 2048,
  ubatch: 512,
  parallelism: 1,
  speculation: "none",
  draftDepth: null,
  cacheRamMiB: 8192,
  contextCheckpoints: 32,
  checkpointMinStep: 256,
  cacheIdleSlots: "on",
});

function completion(promptN: number, cacheN: number, completionTokens = 1): Response {
  return Response.json({
    choices: [{ finish_reason: "length", message: { content: "private-model-text" } }],
    usage: {
      prompt_tokens: promptN + cacheN,
      completion_tokens: completionTokens,
      prompt_tokens_details: { cached_tokens: cacheN },
    },
    timings: {
      prompt_n: promptN,
      cache_n: cacheN,
      prompt_ms: promptN * 4,
    },
  });
}

describe("Strix prefix-cache probe CLI", () => {
  it("honors Retry-After, emits no prompt/model/credential content, and exits one on regression", async () => {
    const responses = [
      new Response("quota", { status: 429, headers: { "retry-after": "1" } }),
      completion(26_835, 0),
      completion(16, 26_819),
      completion(27_153, 0),
      completion(16, 27_137),
      completion(90, 27_137),
      completion(500, 26_727),
    ];
    const fetchImpl = vi.fn(async () => responses.shift()!);
    const sleep = vi.fn(async () => undefined);
    const writePair = vi.fn(() => ({ jsonPath: "result.json", markdownPath: "result.md" }));

    const exit = await runStrixPrefixCacheProbe(ARGV, {
      fetchImpl: fetchImpl as typeof fetch,
      sleep,
      now: () => "2026-08-15T19:00:00.000Z",
      monotonicMs: (() => { let value = 0; return () => value += 10; })(),
      env: { TEST_KEY: "secret" },
      readFile: () => PROVENANCE,
      writePair,
      sourceRevision: () => "e".repeat(40),
      stdout: vi.fn(),
      stderr: vi.fn(),
    });

    expect(exit).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    for (const [, init] of fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(init.headers).toMatchObject({ "x-content-capture": "none" });
    }
    expect(sleep).toHaveBeenCalledWith(1000);
    const [, json, markdown] = writePair.mock.calls[0]!;
    expect(JSON.parse(json).analysis.state).toBe("regression");
    expect(JSON.parse(json).probeCommit).toBe("e".repeat(40));
    expect(JSON.parse(json).toolChoiceNoneForwarding).toEqual({
      mode: "not_applicable",
      source: "no_stress_cycles",
      probeHttpStatus: null,
    });
    expect(json).not.toContain("private-model-text");
    expect(json).not.toContain("secret");
    expect(json).not.toContain("synthetic_fact");
    expect(markdown).toContain("extended-tool-turn-repeat");
    expect(markdown).toContain("regression");
  });

  it("fails closed before transport when the credential is absent", async () => {
    const fetchImpl = vi.fn();
    const exit = await runStrixPrefixCacheProbe(ARGV, {
      fetchImpl: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      now: () => "2026-08-15T19:00:00.000Z",
      monotonicMs: () => 0,
      env: {},
      readFile: () => PROVENANCE,
      writePair: vi.fn(() => ({ jsonPath: "x", markdownPath: "y" })),
      sourceRevision: () => "e".repeat(40),
      stdout: vi.fn(),
      stderr: vi.fn(),
    });
    expect(exit).toBe(2);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("runs checkpoint-crossing generations before one exact final audit", async () => {
    const responses = [
      Response.json({ active: false, toolChoiceNone: "strip-tools-v1" }),
      completion(26_835, 0),
      completion(16, 26_819),
      completion(27_153, 0),
      completion(16, 27_137),
      completion(90, 27_137),
      completion(90, 27_137),
      completion(27_400, 0, 384),
      completion(460, 27_400, 384),
      completion(120, 27_740),
    ];
    const fetchImpl = vi.fn(async () => responses.shift()!);
    const writePair = vi.fn(() => ({ jsonPath: "result.json", markdownPath: "result.md" }));

    const exit = await runStrixPrefixCacheProbe([
      ...ARGV,
      "--stress-cycles", "2",
      "--stress-max-tokens", "384",
    ], {
      fetchImpl: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      now: () => "2026-08-15T19:00:00.000Z",
      monotonicMs: (() => { let value = 0; return () => value += 10; })(),
      env: { TEST_KEY: "secret" },
      readFile: () => PROVENANCE,
      writePair,
      sourceRevision: () => "e".repeat(40),
      stdout: vi.fn(),
      stderr: vi.fn(),
    });

    expect(exit).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(10);
    expect(fetchImpl.mock.calls[0]![0]).toBe("http://m5:8080/admin/maintenance/window");
    expect((fetchImpl.mock.calls[0]![1] as RequestInit).headers).toEqual({ authorization: "Bearer secret" });
    const generationOne = JSON.parse(fetchImpl.mock.calls[7]![1]!.body as string);
    const generationTwo = JSON.parse(fetchImpl.mock.calls[8]![1]!.body as string);
    const finalAudit = JSON.parse(fetchImpl.mock.calls[9]![1]!.body as string);
    expect(generationOne).toMatchObject({ max_tokens: 384, tool_choice: "none" });
    expect(generationTwo).toMatchObject({ max_tokens: 384, tool_choice: "none" });
    expect(finalAudit).toMatchObject({ max_tokens: 1, tool_choice: "none" });
    expect(finalAudit.messages).toEqual(generationTwo.messages);
    const [, json, markdown] = writePair.mock.calls[0]!;
    const artifact = JSON.parse(json);
    expect(artifact.toolChoiceNoneForwarding).toEqual({
      mode: "strip-tools-v1",
      source: "gateway_window_probe",
      probeHttpStatus: 200,
    });
    expect(artifact.stressAnalysis).toMatchObject({
      state: "healthy",
      checkpointCrossingCycles: 2,
      finalAuditEvalTokens: 120,
    });
    expect(json).not.toContain("private-model-text");
    expect(markdown).toContain("Checkpoint-crossing generations: 2/2");
    expect(markdown).toContain("`strip-tools-v1`");
    expect(markdown).toContain("INFER-608");
  });

  it("distinguishes raw, direct, and unknown tool_choice none forwarding modes and hashes mode into plan SHA", async () => {
    const runStress = async (extraArgs: string[], windowReply: Response | Error) => {
      const responses: Array<Response | Error> = [
        ...(extraArgs.includes("--tool-choice-none-mode") ? [] : [windowReply]),
        completion(26_835, 0),
        completion(16, 26_819),
        completion(27_153, 0),
        completion(16, 27_137),
        completion(90, 27_137),
        completion(90, 27_137),
        completion(27_400, 0, 384),
        completion(120, 27_280),
      ];
      const fetchImpl = vi.fn(async () => {
        const next = responses.shift()!;
        if (next instanceof Error) throw next;
        return next;
      });
      const writePair = vi.fn(() => ({ jsonPath: "result.json", markdownPath: "result.md" }));
      const exit = await runStrixPrefixCacheProbe([
        ...ARGV,
        "--stress-cycles", "1",
        "--stress-max-tokens", "384",
        ...extraArgs,
      ], {
        fetchImpl: fetchImpl as typeof fetch,
        sleep: async () => undefined,
        now: () => "2026-08-15T19:00:00.000Z",
        monotonicMs: (() => { let value = 0; return () => value += 10; })(),
        env: { TEST_KEY: "secret" },
        readFile: () => PROVENANCE,
        writePair,
        sourceRevision: () => "e".repeat(40),
        stdout: vi.fn(),
        stderr: vi.fn(),
      });
      return { exit, fetchImpl, artifact: JSON.parse(writePair.mock.calls[0]![1]) };
    };

    const stripped = await runStress([], Response.json({ active: false, toolChoiceNone: "strip-tools-v1" }));
    expect(stripped.artifact.toolChoiceNoneForwarding).toEqual({
      mode: "strip-tools-v1",
      source: "gateway_window_probe",
      probeHttpStatus: 200,
    });

    const raw = await runStress([], Response.json({ active: false }));
    expect(raw.artifact.toolChoiceNoneForwarding).toEqual({
      mode: "raw",
      source: "gateway_window_probe",
      probeHttpStatus: 200,
    });

    const direct = await runStress(["--tool-choice-none-mode", "direct"], Response.json({}));
    expect(direct.fetchImpl).toHaveBeenCalledTimes(8);
    expect(direct.artifact.toolChoiceNoneForwarding).toEqual({
      mode: "direct",
      source: "cli_flag",
      probeHttpStatus: null,
    });

    const httpErr = await runStress([], new Response("denied", { status: 403 }));
    expect(httpErr.exit).toBe(0);
    expect(httpErr.artifact.toolChoiceNoneForwarding).toEqual({
      mode: "unknown",
      source: "probe_http_error",
      probeHttpStatus: 403,
    });

    const netErr = await runStress([], new Error("timeout"));
    expect(netErr.exit).toBe(0);
    expect(netErr.artifact.toolChoiceNoneForwarding).toEqual({
      mode: "unknown",
      source: "probe_error",
      probeHttpStatus: null,
    });

    // Different forwarding modes must yield distinct syntheticPlanSha256 values.
    expect(new Set([
      stripped.artifact.syntheticPlanSha256,
      raw.artifact.syntheticPlanSha256,
      direct.artifact.syntheticPlanSha256,
    ]).size).toBe(3);

    // Invalid --tool-choice-none-mode fails closed before any HTTP call.
    const badFetch = vi.fn();
    const badExit = await runStrixPrefixCacheProbe([...ARGV, "--tool-choice-none-mode", "bogus"], {
      fetchImpl: badFetch as typeof fetch,
      sleep: async () => undefined,
      now: () => "2026-08-15T19:00:00.000Z",
      monotonicMs: () => 0,
      env: { TEST_KEY: "secret" },
      readFile: () => PROVENANCE,
      writePair: vi.fn(() => ({ jsonPath: "x", markdownPath: "y" })),
      sourceRevision: () => "e".repeat(40),
      stdout: vi.fn(),
      stderr: vi.fn(),
    });
    expect(badExit).toBe(2);
    expect(badFetch).not.toHaveBeenCalled();
  });
});
