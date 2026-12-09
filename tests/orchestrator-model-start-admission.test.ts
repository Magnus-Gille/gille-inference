import { describe, expect, it, beforeEach, vi } from "vitest";
import { StartLeaseRegistry } from "../src/homeserver/host-memory-admission.js";

const lmInferenceMock = vi.fn();
vi.mock("../src/runner/lmstudio-client.js", () => ({
  runLmStudioInference: (modelId: string, prompt: string, opts: unknown) =>
    lmInferenceMock(modelId, prompt, opts),
}));

const orinInferenceMock = vi.fn();
vi.mock("../src/homeserver/nodes.js", () => ({
  configuredDelegateModelIds: () => ["orin-model"],
  orinAllowsTask: () => true,
  runOrinInference: (modelId: string, prompt: string, opts: unknown, cfg: unknown) =>
    orinInferenceMock(modelId, prompt, opts, cfg),
}));

vi.mock("../src/homeserver/model-admin.js", () => ({
  getLoaded: async () => [{ key: "m5-model" }],
}));

const frontierMock = vi.fn();
vi.mock("../src/runner/openrouter-client.js", () => ({
  runInference: (modelId: string, prompt: string, opts: unknown) => frontierMock(modelId, prompt, opts),
}));

const recordDelegationMock = vi.fn(() => "ledger-id-1");
vi.mock("../src/homeserver/ledger.js", () => ({
  shouldDelegate: () => ({ delegate: true, reason: "test: delegate" }),
  recordDelegation: (rec: unknown) => recordDelegationMock(rec),
  getLaneEvidence: () => ({
    taskType: "test", modelId: "test-model", verifier: null, attempts: 0, passes: 0, partials: 0,
    fails: 0, errors: 0, successRate: 0, errorRate: 0, p50LatencyMs: null, p90LatencyMs: null,
    latestTs: null, sources: {},
  }),
}));

let delegate: typeof import("../src/homeserver/orchestrator.js").delegate;
let setConfig: typeof import("../src/homeserver/config.js").setConfig;
let resetConfig: typeof import("../src/homeserver/config.js").resetConfig;

function lmOk(response: string) {
  return {
    ok: true as const,
    response,
    promptTokens: 10,
    completionTokens: 20,
    durationMs: 100,
    ttftMs: 30,
    tokensPerSecond: 50,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  const orch = await import("../src/homeserver/orchestrator.js");
  const cfg = await import("../src/homeserver/config.js");
  delegate = orch.delegate;
  setConfig = cfg.setConfig;
  resetConfig = cfg.resetConfig;
  resetConfig();
  setConfig({
    accessLog: "off",
    delegationCostLog: "off",
    disagreementGate: "off",
    orin: { url: "http://orin.test", model: "orin-model", eligibleTaskTypes: ["extract"], healthTimeoutMs: 500 },
  });
  orinInferenceMock.mockResolvedValue(lmOk("ORIN ANSWER"));
  frontierMock.mockResolvedValue({ ok: true, response: "FRONTIER ANSWER" });
});

describe("delegate() — model-start admission node boundary", () => {
  it("skips the M5 admission hook for an explicitly eligible Orin run", async () => {
    const beforeModelStart = vi.fn(async () => {});

    const out = await delegate({
      nodeId: "orin",
      modelId: "orin-model",
      taskType: "extract",
      prompt: "extract the value",
      beforeModelStart,
    });

    expect(out.delegated).toBe(true);
    expect(out.output).toBe("ORIN ANSWER");
    expect(orinInferenceMock).toHaveBeenCalledTimes(1);
    expect(lmInferenceMock).not.toHaveBeenCalled();
    expect(beforeModelStart).not.toHaveBeenCalled();
  });
});

// INFER-556: the primary M5 call holds the internal start lease until the backend answers.
describe("delegate() — internal start lease", () => {
  function leased() {
    const leases = new StartLeaseRegistry();
    const beforeModelStart = vi.fn(async (model: string, options?: { callTimeoutMs?: number }) =>
      leases.acquire(model, (options?.callTimeoutMs ?? 1_000) + 30_000));
    return { leases, beforeModelStart };
  }

  it("passes the call timeout and releases on the backend answer", async () => {
    const l = leased();
    lmInferenceMock.mockImplementation(async (_m: string, _p: string, opts: { startLease?: { dispatched(): void; answered(): void } }) => {
      expect(l.leases.size).toBe(1);
      opts.startLease!.dispatched();
      opts.startLease!.answered();
      return lmOk("M5 ANSWER");
    });
    const out = await delegate({
      nodeId: "m5", modelId: "m5-model", taskType: "extract", prompt: "extract the value",
      beforeModelStart: l.beforeModelStart,
    });
    expect(out.output).toBe("M5 ANSWER");
    expect(l.beforeModelStart).toHaveBeenCalledWith("m5-model", expect.objectContaining({ callTimeoutMs: expect.any(Number) }));
    expect(l.leases.size).toBe(0);
  });

  it("keeps the lease when the call was sent but never answered (connection-level, ambiguous)", async () => {
    const l = leased();
    lmInferenceMock.mockImplementation(async (_m: string, _p: string, opts: { startLease?: { dispatched(): void } }) => {
      opts.startLease!.dispatched();
      return { ok: false, error: "LM Studio error: Connection error." };
    });
    await delegate({
      nodeId: "m5", modelId: "m5-model", taskType: "extract", prompt: "extract the value",
      beforeModelStart: l.beforeModelStart,
    });
    expect(l.leases.size).toBeGreaterThan(0);
  });

  it("releases the lease when the call left before dispatching anything", async () => {
    const l = leased();
    lmInferenceMock.mockResolvedValue({ ok: false, error: "LM Studio error: invalid URL" });
    await delegate({
      nodeId: "m5", modelId: "m5-model", taskType: "extract", prompt: "extract the value",
      beforeModelStart: l.beforeModelStart,
    });
    expect(l.leases.size).toBe(0);
  });
});
