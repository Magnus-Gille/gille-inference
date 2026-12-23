import { describe, expect, it } from "vitest";

import {
  compareStrixServerReports,
  parseStrixComparisonArgs,
  renderStrixComparisonMarkdown,
} from "../src/homeserver/strix-benchmark-comparison.js";
import { hashDraftSettings, hashServerArgsForAxis } from "../src/homeserver/strix-server-benchmark.js";

const provenance = {
  schemaVersion: 1 as const,
  modelArtifactSha256: "a".repeat(64),
  runtimeCommit: "b".repeat(40),
  runtimeBinarySha256: "c".repeat(64),
  serverArgsSha256: "d".repeat(64),
  backend: "vulkan" as const,
  quant: "Q4_K_M",
  kernel: "6.14.0",
  mesaVersion: "25.2.0",
  rocmVersion: "7.2.1",
  contextSize: 65536,
  kvTypeK: "q8_0",
  kvTypeV: "q8_0",
  flashAttention: "on" as const,
  batch: 2048,
  ubatch: 512,
  parallelism: 1,
  speculation: "none",
  draftDepth: null,
  cacheRamMiB: 8192,
  contextCheckpoints: 32,
  checkpointMinStep: 8192,
  cacheIdleSlots: "on" as const,
};

function report(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    model: "qwen3.6",
    fixtureSha256: "e".repeat(64),
    provenance,
    summaries: [{
      fixtureId: "code", taskType: "code", concurrency: 1, batches: 3, requests: 3,
      successfulRequests: 3, oraclePasses: 3, successRate: 1, oraclePassRate: 1,
      p50TtftMs: 100, p95TtftMs: 120, p50TotalMs: 1000, p95TotalMs: 1100,
      aggregateTokensPerSecond: 80, usefulCompletionsPerMinute: 60,
      promptTokensPerSecond: 1000, predictedTokensPerSecond: 80,
      cacheHitRate: 0.66, acceptanceRate: null,
    }],
    ...overrides,
  };
}

describe("Strix benchmark comparison", () => {
  it("parses an explicit one-axis comparison", () => {
    expect(parseStrixComparisonArgs([
      "--control", "control.json", "--candidate", "candidate.json", "--axis", "backend", "--out", "result",
    ])).toEqual({ controlPath: "control.json", candidatePath: "candidate.json", axis: "backend", outPrefix: "result" });
  });

  it("fails closed when a supposedly controlled field changes", () => {
    const candidate = report({ provenance: { ...provenance, backend: "hip", quant: "Q5_K_M" } });
    expect(() => compareStrixServerReports(report(), candidate, "backend")).toThrow(/quant/);
  });

  it("permits only declared prompt-cache settings on the cache axis", () => {
    const candidate = report({
      provenance: {
        ...provenance,
        cacheRamMiB: 4096,
        contextCheckpoints: 16,
        serverArgsSha256: "1".repeat(64),
      },
    });
    expect(compareStrixServerReports(report(), candidate, "cache").axis).toBe("cache");
    expect(() => compareStrixServerReports(report(), {
      ...candidate,
      provenance: { ...candidate.provenance, kvTypeK: "f16" },
    }, "cache")).toThrow(/kvTypeK/);
  });

  it("binds an external drafter artifact to speculative provenance only", () => {
    const control = report({ provenance: { ...provenance, serverArgsInvariantSha256: "9".repeat(64) } });
    const candidate = report({
      provenance: {
        ...provenance,
        serverArgsInvariantSha256: "9".repeat(64),
        serverArgsSha256: "1".repeat(64),
        speculation: "draft-dspark",
        draftDepth: 3,
        draftArtifactSha256: "2".repeat(64),
        draftSettingsSha256: "4".repeat(64),
        speculationThresholdsSha256: "c".repeat(64),
      },
    });
    expect(compareStrixServerReports(control, candidate, "speculation").axis).toBe("speculation");
    // Runtime axis with the same external drafter mode on both sides: only the digest is disallowed.
    const runtimeControl = report({ provenance: { ...candidate.provenance } });
    const runtimeCandidate = report({
      provenance: { ...candidate.provenance, runtimeCommit: "8".repeat(40), runtimeBinarySha256: "8".repeat(64), draftArtifactSha256: "3".repeat(64) },
    });
    expect(() => compareStrixServerReports(runtimeControl, runtimeCandidate, "runtime")).toThrow(/draftArtifactSha256/);
    expect(compareStrixServerReports(runtimeControl, report({
      provenance: { ...runtimeCandidate.provenance, draftArtifactSha256: "2".repeat(64) },
    }), "runtime").axis).toBe("runtime");
    // Same drafter bytes but different offload (-ngld) is not a runtime-only change.
    expect(() => compareStrixServerReports(runtimeControl, report({
      provenance: { ...runtimeCandidate.provenance, draftArtifactSha256: "2".repeat(64), draftSettingsSha256: "5".repeat(64) },
    }), "runtime")).toThrow(/draftSettingsSha256/);
    // Changed draft acceptance thresholds are a speculation change, not a runtime-only change.
    expect(() => compareStrixServerReports(
      report({ provenance: { ...runtimeControl.provenance, speculationThresholdsSha256: "a".repeat(64) } }),
      report({ provenance: { ...runtimeCandidate.provenance, draftArtifactSha256: "2".repeat(64), speculationThresholdsSha256: "b".repeat(64) } }),
      "runtime",
    )).toThrow(/speculationThresholdsSha256/);
    // With both threshold digests absent, a speculative runtime comparison cannot prove thresholds held.
    const { speculationThresholdsSha256: _t1, ...noThresholdControl } = runtimeControl.provenance as any;
    expect(() => compareStrixServerReports(
      report({ provenance: noThresholdControl }),
      report({ provenance: { ...noThresholdControl, runtimeCommit: "8".repeat(40), runtimeBinarySha256: "8".repeat(64) } }),
      "runtime",
    )).toThrow(/requires speculationThresholdsSha256 on both reports/);
    // An archived direct control (no digest) compares with a fresh direct capture (empty-set digest).
    const fresh = { ...provenance, runtimeCommit: "8".repeat(40), runtimeBinarySha256: "8".repeat(64),
      serverArgsSha256: "1".repeat(64), speculationThresholdsSha256: hashDraftSettings([]) };
    expect(compareStrixServerReports(report(), report({ provenance: fresh }), "runtime").axis).toBe("runtime");
    expect(() => compareStrixServerReports(report(), report({
      provenance: { ...fresh, speculationThresholdsSha256: hashDraftSettings([["--spec-draft-p-min", "0.8"]]) },
    }), "runtime")).toThrow(/speculationThresholdsSha256/);
    // Exactly one speculative report missing its threshold digest is still refused.
    expect(() => compareStrixServerReports(
      report({ provenance: noThresholdControl }),
      report({ provenance: { ...runtimeControl.provenance, runtimeCommit: "8".repeat(40), runtimeBinarySha256: "8".repeat(64) } }),
      "runtime",
    )).toThrow(/requires speculationThresholdsSha256 on both reports/);
    // Direct-only comparisons keep working without the digest.
    expect(compareStrixServerReports(report(), report({
      provenance: { ...provenance, runtimeCommit: "8".repeat(40), runtimeBinarySha256: "8".repeat(64), serverArgsSha256: "1".repeat(64) },
    }), "runtime").axis).toBe("runtime");
    // An unknown (e.g. misspelled) mode cannot bypass the drafter digest rules.
    const { draftArtifactSha256: _a, draftSettingsSha256: _s, ...bare } = candidate.provenance;
    expect(() => compareStrixServerReports(control, report({ provenance: { ...bare, speculation: "draft-dpsark" } }), "speculation"))
      .toThrow(/speculation must be one of/);
    expect(() => compareStrixServerReports(control, report({
      provenance: { ...candidate.provenance, draftSettingsSha256: undefined },
    }), "speculation")).toThrow(/present together/);
    expect(() => compareStrixServerReports(report({
      provenance: { ...provenance, draftArtifactSha256: "2".repeat(64), draftSettingsSha256: "4".repeat(64) },
    }), candidate, "speculation")).toThrow(/requires an enabled speculative arm/);
    const { draftArtifactSha256: _omitted, draftSettingsSha256: _settings, ...withoutDigest } = candidate.provenance;
    expect(() => compareStrixServerReports(control, report({ provenance: withoutDigest }), "speculation"))
      .toThrow(/draftArtifactSha256 is required for draft-dspark/);
    expect(() => compareStrixServerReports(control, report({
      provenance: { ...candidate.provenance, speculation: "draft-mtp" },
    }), "speculation")).toThrow(/separate drafter/);
    expect(() => compareStrixServerReports(control, report({
      provenance: { ...candidate.provenance, draftArtifactSha256: "XYZ" },
    }), "speculation")).toThrow(/draftArtifactSha256/);

    // INFER-539 (Codex r7): same server argv with a different drafter revision at the same path
    // is permitted on the speculation axis when invariant and controlled fields match.
    const drafterA = report({
      provenance: {
        ...candidate.provenance,
        draftArtifactSha256: "2".repeat(64),
      },
    });
    const drafterB = report({
      provenance: {
        ...candidate.provenance,
        draftArtifactSha256: "6".repeat(64),
      },
    });
    expect(compareStrixServerReports(drafterA, drafterB, "speculation").axis).toBe("speculation");
    expect(() => compareStrixServerReports(drafterA, drafterA, "speculation"))
      .toThrow(/server arguments and drafter artifact did not change/);
  });

  it("compares identical workload cells and preserves quality as a separate gate", () => {
    const candidate = report({
      provenance: { ...provenance, backend: "hip", runtimeBinarySha256: "f".repeat(64), serverArgsSha256: "1".repeat(64) },
      summaries: [{
        ...report().summaries[0], p95TtftMs: 90, promptTokensPerSecond: 1300,
        predictedTokensPerSecond: 70, aggregateTokensPerSecond: 70, usefulCompletionsPerMinute: 66,
      }],
    });
    const comparison = compareStrixServerReports(report(), candidate, "backend");
    expect(comparison.rows[0]).toMatchObject({
      fixtureId: "code",
      qualityNonInferior: true,
      p95TtftRatio: 0.75,
      promptThroughputRatio: 1.3,
      predictedThroughputRatio: 0.875,
      usefulWorkRatio: 1.1,
    });
    expect(renderStrixComparisonMarkdown(comparison)).toContain("No automatic winner");
  });

  it("rejects missing cells instead of silently comparing unequal workloads", () => {
    const other = report({
      provenance: { ...provenance, backend: "hip", runtimeBinarySha256: "f".repeat(64) },
      summaries: [{ ...report().summaries[0], fixtureId: "other" }],
    });
    expect(() => compareStrixServerReports(report(), other, "backend")).toThrow(/cell set/);
  });

  it("enforces per-axis server argument invariants and preserves cachePrompt values in the report", () => {
    const baseArgv = ["/bin/llama-server", "-m", "model.gguf", "-np", "1", "-c", "131072", "-t", "8"];
    const np2Argv = ["/bin/llama-server", "-m", "model.gguf", "-np", "2", "-c", "131072", "-t", "8"];
    const np2ThreadsArgv = ["/bin/llama-server", "-m", "model.gguf", "-np", "2", "-c", "131072", "-t", "4"];
    const control = report({
      configuration: { cachePrompt: false },
      provenance: {
        ...provenance,
        parallelism: 1,
        serverArgsSha256: "1".repeat(64),
        serverArgsAxisInvariants: { parallelism: hashServerArgsForAxis(baseArgv, "parallelism") },
      },
    });
    const np2Ok = report({
      configuration: { cachePrompt: false },
      provenance: {
        ...provenance,
        parallelism: 2,
        serverArgsSha256: "2".repeat(64),
        serverArgsAxisInvariants: { parallelism: hashServerArgsForAxis(np2Argv, "parallelism") },
      },
    });
    expect(compareStrixServerReports(control, np2Ok, "parallelism").axis).toBe("parallelism");

    const np2Confounded = report({
      configuration: { cachePrompt: false },
      provenance: {
        ...provenance,
        parallelism: 2,
        serverArgsSha256: "3".repeat(64),
        serverArgsAxisInvariants: { parallelism: hashServerArgsForAxis(np2ThreadsArgv, "parallelism") },
      },
    });
    expect(() => compareStrixServerReports(control, np2Confounded, "parallelism"))
      .toThrow(/server arguments changed outside the permitted parallelism flags/);

    // Missing invariant on only one report fails closed.
    const missingInv = report({
      configuration: { cachePrompt: false },
      provenance: { ...provenance, parallelism: 2, serverArgsSha256: "4".repeat(64) },
    });
    expect(() => compareStrixServerReports(control, missingInv, "parallelism"))
      .toThrow(/serverArgsAxisInvariants coverage/);

    // Legacy reports without per-axis hashes still reject a changed serverArgsInvariantSha256.
    const legacyControl = report({
      provenance: { ...provenance, parallelism: 1, serverArgsSha256: "5".repeat(64), serverArgsInvariantSha256: "a".repeat(64) },
    });
    const legacyConfounded = report({
      provenance: { ...provenance, parallelism: 2, serverArgsSha256: "6".repeat(64), serverArgsInvariantSha256: "b".repeat(64) },
    });
    expect(() => compareStrixServerReports(legacyControl, legacyConfounded, "parallelism"))
      .toThrow(/serverArgsInvariantSha256/);

    // Mixed oracle grading modes are rejected even when provenance and fixtures match.
    expect(() => compareStrixServerReports(
      report({ configuration: { cachePrompt: false } }),
      report({ configuration: { cachePrompt: false, oracleGradingMode: "final-content-only" } }),
      "cache",
    )).toThrow(/oracle grading mode changed/);

    // Mixed maxTokens is rejected even when cachePrompt differs on the cache axis.
    expect(() => compareStrixServerReports(
      report({ configuration: { cachePrompt: false, maxTokens: 512 } }),
      report({ configuration: { cachePrompt: true, maxTokens: 256 } }),
      "cache",
    )).toThrow(/maxTokens/);

    // Mixed timeoutMs is rejected on single-axis comparisons just like maxTokens.
    expect(() => compareStrixServerReports(
      report({ configuration: { cachePrompt: false, timeoutMs: 300000 } }),
      report({ configuration: { cachePrompt: true, timeoutMs: 120000 } }),
      "cache",
    )).toThrow(/timeoutMs/);

    // Runtime axis keeps device selection fixed (strips only executable path).
    expect(hashServerArgsForAxis(["/opt/v1/llama-server", "-dev", "Vulkan0", "-c", "4096"], "runtime"))
      .toBe(hashServerArgsForAxis(["/opt/v2/llama-server", "-dev", "Vulkan0", "-c", "4096"], "runtime"));
    expect(hashServerArgsForAxis(["/opt/v1/llama-server", "-dev", "Vulkan0", "-c", "4096"], "runtime"))
      .not.toBe(hashServerArgsForAxis(["/opt/v2/llama-server", "-dev", "Vulkan1", "-c", "4096"], "runtime"));

    // Asymmetric cachePrompt or runtimeBundleSha256 coverage fails closed instead of claiming a change.
    expect(() => compareStrixServerReports(
      report({ configuration: { cachePrompt: true } }),
      report({}),
      "cache",
    )).toThrow(/cachePrompt coverage/);
    expect(() => compareStrixServerReports(
      report({ provenance: { ...provenance, runtimeBundleSha256: "7".repeat(64) } }),
      report({ provenance }),
      "runtime",
    )).toThrow(/runtimeBundleSha256 coverage/);

    // Cache-axis comparison records both sides' cachePrompt values in JSON and Markdown.
    const cacheCmp = compareStrixServerReports(
      report({ configuration: { cachePrompt: false } }),
      report({ configuration: { cachePrompt: true } }),
      "cache",
    );
    expect(cacheCmp.controlCachePrompt).toBe(false);
    expect(cacheCmp.candidateCachePrompt).toBe(true);
    expect(renderStrixComparisonMarkdown(cacheCmp)).toContain("Cache prompt: control **false**, candidate **true**");
  });
});
