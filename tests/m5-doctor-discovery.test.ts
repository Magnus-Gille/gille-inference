import { describe, expect, it, vi } from "vitest";
import {
  M5ClientError,
  diagnoseProfile,
  transportRemediation,
} from "../client/m5-client.mjs";

const SECRET = "hs_doctor_discovery_secret_must_not_escape";
const LOCATOR = "https://private-gateway.invalid:8443";
const MODEL = "mellum-private-test-model";
const ERROR_TEXT = "upstream catalogue failure must not escape";
const PROFILE = {
  publicGatewayUrl: "https://public-gateway.invalid",
  privateGatewayUrl: "http://private-gateway.invalid:8080",
};
const REQUIRED_TOOLS = [
  "list_models",
  "ask",
  "code_loop_start",
  "code_loop_status",
  "code_loop_result",
  "record_adoption_evidence",
];

const NETWORK_DIAGNOSTIC_CODES = new Set([
  "dns_failure",
  "connection_refused",
  "route_unreachable",
  "connection_reset",
  "connect_timeout",
  "tls_failure",
  "network_failure",
  "gateway_http_error",
]);
const FAILURE_LAYERS = new Set([
  "authentication",
  "gateway_transport",
  "gateway_health",
  "gateway_protocol",
]);

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function rpcResult(id: number, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result });
}

type DiscoveryFailure =
  | "public_refused"
  | "public_refused_with_malicious_remediation"
  | "private_refused"
  | "public_timeout"
  | "public_http_503"
  | "public_malicious_metadata"
  | "public_tool_error"
  | "public_rejected_discovery"
  | "private_rejected_discovery";

type DiagnoseOptions = {
  failure?: DiscoveryFailure;
  credential?: string | null;
  publicTools?: string[];
  privateTools?: string[];
  identityScope?: string;
  rejectPublic?: number;
  publicTransport?: string;
  privateTransport?: string;
  publicObservation?: unknown;
  privateObservation?: unknown;
  inferenceProbe?: { route: "public" | "private"; model: string };
  askFailure?: boolean;
  askSuccess?: boolean;
  askTruncated?: boolean;
  askUnknownCompletion?: boolean;
  askTemporaryFailure?: boolean;
  askBusy?: boolean;
  profileConfig?: { publicGatewayUrl: string; privateGatewayUrl?: string };
  visitedEndpoints?: string[];
  timeoutMs?: number;
};

function discoveryFailureForEndpoint(
  endpoint: "public" | "private",
  failure: DiscoveryFailure | undefined,
): DiscoveryFailure | undefined {
  if (failure === undefined) return undefined;
  if (failure.startsWith("private_")) return endpoint === "private" ? failure : undefined;
  return endpoint === "public" ? failure : undefined;
}

async function diagnose({
  failure,
  credential = SECRET,
  publicTools = REQUIRED_TOOLS,
  privateTools = publicTools,
  identityScope = "agent",
  rejectPublic,
  publicTransport = "available",
  privateTransport = publicTransport,
  publicObservation,
  privateObservation,
  inferenceProbe,
  askFailure = false,
  askSuccess = false,
  askTruncated = false,
  askUnknownCompletion = false,
  askTemporaryFailure = false,
  askBusy = false,
  profileConfig = PROFILE,
  visitedEndpoints,
  timeoutMs = failure === "public_timeout" ? 1_000 : 10_000,
}: DiagnoseOptions = {}) {
  let askCalls = 0;
  const askEndpoints: string[] = [];
  const result = await diagnoseProfile({
    profile: "codex",
    profileConfig,
    // Make private-route failure classification deterministic across hosts with and without
    // a configured Tailscale CLI. These tests exercise the gateway transport, not host state.
    localProbes: { tailnet: async () => "up" },
    credentialStore: {
      resolve: async () => {
        if (credential === null) {
          throw new M5ClientError("missing_credential", `missing ${SECRET}`);
        }
        return credential;
      },
    },
    timeoutMs,
    inferenceProbe,
    fetch: async (input, init) => {
      const url = String(input);
      const isPrivate = Boolean(profileConfig.privateGatewayUrl) && url.startsWith(profileConfig.privateGatewayUrl);
      const endpoint = isPrivate ? "private" : "public";
      visitedEndpoints?.push(endpoint);
      if (url.endsWith("/portal/me")) {
        if (!isPrivate && rejectPublic !== undefined) {
          return rejectPublic === 530
            ? new Response("<title>Error 1033</title>", {
                status: 530, headers: { server: "cloudflare" },
              })
            : new Response("", { status: rejectPublic });
        }
        return jsonResponse({
          alias: "doctor-agent", tier: "owner", scope: identityScope,
          ...((isPrivate ? privateObservation : publicObservation) === undefined ? {} : {
            inferenceObservation: isPrivate ? privateObservation : publicObservation,
          }),
        });
      }
      if (url.endsWith("/healthz")) {
        expect(init?.headers).not.toHaveProperty("authorization");
        return jsonResponse({ ok: true, codeLoopTransport: isPrivate ? privateTransport : publicTransport });
      }

      const request = JSON.parse(String(init?.body)) as {
        id: number;
        method?: string;
        params?: { name?: string };
      };
      if (request.method === "tools/list") {
        const available = isPrivate ? privateTools : publicTools;
        return rpcResult(request.id, {
          tools: available.map((tool) => ({
            name: tool,
            inputSchema: { type: "object" },
          })),
        });
      }
      const name = request.params?.name;
      if (name === "ask") {
        askCalls += 1;
        askEndpoints.push(endpoint);
        if (askUnknownCompletion) {
          return rpcResult(request.id, {
            isError: false,
            content: [{ type: "text", text: "legacy partial answer must not escape" }],
          });
        }
        if (askTruncated) {
          return rpcResult(request.id, {
            isError: true,
            content: [{ type: "text", text: "The model response was truncated. Please retry." }],
            structuredContent: {
              model: inferenceProbe?.model ?? "safe-model",
              text: "partial answer must not escape",
              finish_reason: "length",
              truncated: true,
              metered: true,
              usage: {
                prompt_tokens: 5,
                completion_tokens: 64,
                total_tokens: 69,
                reasoning_tokens: 17,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: 9,
              },
            },
          });
        }
        if (askSuccess) {
          return rpcResult(request.id, {
            isError: false,
            structuredContent: {
              model: inferenceProbe?.model ?? "safe-model",
              text: "OK",
              finish_reason: "stop",
              truncated: false,
            },
          });
        }
        if (askBusy) {
          return rpcResult(request.id, {
            isError: true,
            content: [{ type: "text", text: `The server is busy. Retry after 5s. ${SECRET}` }],
            _meta: {
              m5_code: "server_busy",
              request_id: "77777777-7777-4777-8777-777777777777",
              retryable: true,
              retry_after_seconds: 5,
            },
          });
        }
        if (askTemporaryFailure) {
          return rpcResult(request.id, {
            isError: true,
            content: [{ type: "text", text: `${SECRET} unsafe peer response` }],
            _meta: {
              m5_code: "model_temporarily_unavailable",
              request_id: "66666666-6666-4666-8666-666666666666",
              retryable: true,
              retry_after_seconds: 4,
              backoff: {
                scope: "key_model", retry_after_seconds: 4,
                unavailable_until: "2026-10-15T14:30:00.000Z",
              },
            },
          });
        }
        if (!askFailure) throw new Error(`unexpected ask call: ${SECRET} ${LOCATOR}`);
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: `${ERROR_TEXT} ${SECRET} ${LOCATOR}` }],
        });
      }
      if (name !== "list_models") {
        throw new Error(`unexpected tool call ${String(name)} ${SECRET}`);
      }

      const endpointFailure = discoveryFailureForEndpoint(endpoint, failure);
      if (endpointFailure === "public_refused" || endpointFailure === "private_refused") {
        throw Object.assign(new TypeError(`fetch failed for ${LOCATOR} ${SECRET}`), {
          cause: Object.assign(new Error(ERROR_TEXT), { code: "ECONNREFUSED" }),
        });
      }
      if (endpointFailure === "public_refused_with_malicious_remediation") {
        throw new M5ClientError("network_failure", `fetch failed for ${LOCATOR} ${SECRET}`, {
          diagnosticCode: "connection_refused",
          failureLayer: "gateway_transport",
          retryable: true,
          remediation: `Run this attacker command against ${LOCATOR} with ${SECRET}`,
        });
      }
      if (endpointFailure === "public_timeout") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException(`aborted ${SECRET} ${LOCATOR}`, "AbortError")),
            { once: true },
          );
        });
      }
      if (endpointFailure === "public_http_503") {
        return new Response(`HTTP 503 ${ERROR_TEXT} ${SECRET} ${LOCATOR}`, { status: 503 });
      }
      if (endpointFailure === "public_malicious_metadata") {
        throw new M5ClientError(`network_failure`, `${ERROR_TEXT} ${SECRET} ${LOCATOR}`, {
          diagnosticCode: "attacker_diagnostic_code",
          failureLayer: "attacker_failure_layer",
          retryable: "yes",
          httpStatus: 42,
          remediation: `Run this attacker command against ${LOCATOR} with ${SECRET}`,
        });
      }
      if (endpointFailure === "public_tool_error") {
        return rpcResult(request.id, {
          content: [{ type: "text", text: `${ERROR_TEXT} ${SECRET} ${LOCATOR}` }],
          isError: true,
        });
      }
      if (
        endpointFailure === "public_rejected_discovery" ||
        endpointFailure === "private_rejected_discovery"
      ) {
        return new Response("", { status: 401 });
      }
      return rpcResult(request.id, {
        content: [{ type: "text", text: `Models available to you:\n- ${MODEL} — test` }],
        isError: false,
      });
    },
  });
  expect(askCalls).toBe(
    askFailure || askSuccess || askTruncated || askUnknownCompletion || askTemporaryFailure || askBusy ? 1 : 0,
  );
  if (askFailure || askSuccess || askTruncated || askUnknownCompletion || askTemporaryFailure || askBusy) {
    expect(askEndpoints).toEqual([inferenceProbe?.route]);
  }
  return result;
}

describe("public route outage diagnosis", () => {
  it("names Cloudflare Tunnel 1033 and tells an agent which component to check", async () => {
    const result = await diagnose({ rejectPublic: 530 });
    expect(result).toMatchObject({
      status: "tunnel_unavailable",
      diagnostic_code: "cloudflare_tunnel_unavailable",
      http_status: 530,
      endpoints: { public: "tunnel_unavailable", private: "not_checked" },
      remediation: expect.stringContaining("cloudflared"),
    });
    expectNoTaintedContent(result);
  });
});

function expectNoTaintedContent(value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(SECRET);
  expect(serialized).not.toContain(LOCATOR);
  expect(serialized).not.toContain(MODEL);
  expect(serialized).not.toContain(ERROR_TEXT);
}

function expectSafeDiscoveryFailure(
  value: unknown,
  endpoint: "public" | "private",
  expected: {
    diagnostic_code: string;
    failure_layer?: string;
    retryable?: boolean;
    http_status?: number;
    remediation?: string;
  },
): void {
  expect(value).toBeDefined();
  expect(value).toMatchObject({ endpoint, ...expected });
  const failure = value as Record<string, unknown>;
  expect(NETWORK_DIAGNOSTIC_CODES.has(String(failure.diagnostic_code))).toBe(true);
  if (failure.failure_layer !== undefined) {
    expect(FAILURE_LAYERS.has(String(failure.failure_layer))).toBe(true);
  }
  if (failure.retryable !== undefined) expect(typeof failure.retryable).toBe("boolean");
  if (failure.http_status !== undefined) {
    expect(Number.isInteger(failure.http_status)).toBe(true);
    expect(Number(failure.http_status)).toBeGreaterThanOrEqual(100);
    expect(Number(failure.http_status)).toBeLessThanOrEqual(599);
  }
  if (failure.remediation !== undefined) {
    expect(failure.remediation).toBe(transportRemediation("codex"));
  }
  expectNoTaintedContent(value);
}

describe("m5 doctor model-discovery diagnostics", () => {
  it("probes a healthy selected private route without touching an unavailable public route", async () => {
    const visited: string[] = [];
    const result = await diagnose({
      failure: "public_refused",
      inferenceProbe: { route: "private", model: "safe-model" },
      askSuccess: true,
      visitedEndpoints: visited,
    });
    expect(visited.length).toBeGreaterThan(0);
    expect(new Set(visited)).toEqual(new Set(["private"]));
    expect(result).toMatchObject({
      status: "mcp_reachable",
      inference: { public: "not_checked", private: "succeeded" },
      inference_probe: { status: "succeeded", route: "private", model: "safe-model" },
      endpoints: { public: "not_checked", private: "healthy" },
    });
    expectNoTaintedContent(result);
  });

  it("never touches the unselected private route for a selected public probe", async () => {
    const visited: string[] = [];
    const result = await diagnose({
      inferenceProbe: { route: "public", model: "safe-model" },
      askSuccess: true,
      visitedEndpoints: visited,
    });
    expect(visited.length).toBeGreaterThan(0);
    expect(new Set(visited)).toEqual(new Set(["public"]));
    expect(result).toMatchObject({
      inference: { public: "succeeded", private: "not_checked" },
      inference_probe: { status: "succeeded", route: "public", model: "safe-model" },
      endpoints: { public: "healthy", private: "not_checked" },
    });
  });

  it("validates the exported inferenceProbe contract before credential or network access", async () => {
    for (const inferenceProbe of [
      null,
      {},
      { route: "sideways", model: "safe-model" },
      { route: "public", model: "bad model" },
      { route: "public", model: "safe-model", extra: true },
    ]) {
      let credentialCalls = 0;
      let fetchCalls = 0;
      await expect(diagnoseProfile({
        profile: "codex",
        profileConfig: PROFILE,
        inferenceProbe: inferenceProbe as never,
        credentialStore: { resolve: async () => { credentialCalls += 1; return SECRET; } },
        fetch: async () => { fetchCalls += 1; throw new Error("unexpected fetch"); },
      })).rejects.toMatchObject({ code: "invalid_args" });
      expect(credentialCalls).toBe(0);
      expect(fetchCalls).toBe(0);
    }
  });

  describe("owner ask scope explicit probe (INFER-450)", () => {
    const ASK_TOOLS = ["ask", "list_models", "model_status", "tokenize"];

    it.each(["public", "private"] as const)("runs the MCP ask probe for an ask key on the %s route", async (route) => {
      const visited: string[] = [];
      const result = await diagnose({
        identityScope: "ask",
        publicTools: ASK_TOOLS,
        inferenceProbe: { route, model: "safe-model" },
        askSuccess: true,
        visitedEndpoints: visited,
      });
      expect(result).toMatchObject({
        status: "mcp_reachable",
        identity: { tier: "owner", scope: "ask" },
        tools: ["list_models", "ask", "model_status", "tokenize"],
        inference_probe: { status: "succeeded", route },
      });
      expect(new Set(visited)).toEqual(new Set([route]));
    });

    it("does not ask and reports unexpected_tools for an over-privileged ask key", async () => {
      const result = await diagnose({
        identityScope: "ask",
        publicTools: [...ASK_TOOLS, "code_loop_start"],
        inferenceProbe: { route: "public", model: "safe-model" },
      });
      expect(result).toMatchObject({
        status: "unexpected_tools",
        unexpected_tools: ["code_loop_start"],
        inference_probe: { status: "not_checked" },
      });
    });

    it("accepts ask_batch (INFER-525) for an ask key without flagging it", async () => {
      const result = await diagnose({
        identityScope: "ask",
        publicTools: [...ASK_TOOLS, "ask_batch"],
        inferenceProbe: { route: "public", model: "safe-model" },
        askSuccess: true,
      });
      expect(result).toMatchObject({ status: "mcp_reachable", inference_probe: { status: "succeeded" } });
    });

    it("rejects an ask key without ask on the explicit probe path", async () => {
      const result = await diagnose({
        identityScope: "ask",
        publicTools: ASK_TOOLS.filter((tool) => tool !== "ask"),
        inferenceProbe: { route: "public", model: "safe-model" },
      });
      expect(result).toMatchObject({ status: "missing_tools" });
    });

    it("keeps an inference-scope key wrong_scope on the explicit probe path", async () => {
      const result = await diagnose({
        identityScope: "inference",
        publicTools: ASK_TOOLS,
        inferenceProbe: { route: "public", model: "safe-model" },
      });
      expect(result).toMatchObject({ status: "wrong_scope" });
    });
  });

  it("does not ask when the selected catalogue does not advertise ask", async () => {
    const result = await diagnose({
      publicTools: REQUIRED_TOOLS.filter((tool) => tool !== "ask"),
      inferenceProbe: { route: "public", model: "safe-model" },
    });
    expect(result).toMatchObject({
      status: "missing_tools",
      inference_probe: {
        status: "not_checked", route: "public", model: "safe-model",
        diagnostic_code: "ask_not_advertised",
      },
    });
    expect(result.inference).toEqual({ public: "not_checked", private: "not_checked" });
  });

  it("keeps an explicit probe not_checked when catalogue gates fail", async () => {
    const result = await diagnose({
      failure: "public_refused",
      inferenceProbe: { route: "public", model: "safe-model" },
    });
    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", model: "safe-model" },
      health_scope: "mcp_catalogue_only",
    });
    expect(result.inference_probe).not.toHaveProperty("checked_at");
  });

  it("reports a sanitized explicit inference failure and preserves historical observation", async () => {
    const result = await diagnose({
      inferenceProbe: { route: "private", model: "safe-model" },
      askFailure: true,
      publicObservation: {
        source: "request_log", scope: "m5_global", status: "observed",
        lastSuccessfulAt: "2026-10-08T12:34:56.000Z",
      },
      privateObservation: {
        source: "request_log", scope: "m5_global", status: "observed",
        lastSuccessfulAt: "2026-10-08T12:34:56.000Z",
      },
    });
    expect(result).toMatchObject({
      status: "degraded",
      health_scope: "mcp_catalogue_and_inference_probe",
      inference: { public: "not_checked", private: "failed" },
      inference_probe: {
        status: "failed", route: "private", model: "safe-model", diagnostic_code: "tool_error",
      },
      inference_observation: {
        scope: "m5_global",
        public: { status: "not_checked", last_successful_at: null },
        private: { status: "observed", last_successful_at: "2026-10-08T12:34:56.000Z" },
      },
    });
    expect(Number.isSafeInteger(result.inference_probe.elapsed_ms)).toBe(true);
    expectNoTaintedContent(result);
  });

  it("fails an explicit inference probe when ask returns a token-limited partial answer", async () => {
    const result = await diagnose({
      inferenceProbe: { route: "private", model: "safe-model" },
      askTruncated: true,
    });
    expect(result).toMatchObject({
      status: "degraded",
      inference: { public: "not_checked", private: "failed" },
      inference_probe: {
        status: "failed", route: "private", model: "safe-model",
        diagnostic_code: "token_limit_reached",
      },
    });
    expect(result.inference_probe).not.toHaveProperty("text");
    expect(result.inference_probe).not.toHaveProperty("usage");
    expect(result.inference_probe).not.toHaveProperty("reasoning_content");
    expect(JSON.stringify(result)).not.toContain("partial answer must not escape");
    expectNoTaintedContent(result);
  });

  it("does not treat legacy ask output with unknown completion as a successful probe", async () => {
    const result = await diagnose({
      inferenceProbe: { route: "private", model: "safe-model" },
      askUnknownCompletion: true,
    });
    expect(result).toMatchObject({
      status: "degraded",
      inference: { public: "not_checked", private: "failed" },
      inference_probe: {
        status: "failed", route: "private", model: "safe-model",
        diagnostic_code: "completion_unconfirmed",
      },
    });
    expect(result.inference_probe).not.toHaveProperty("text");
    expect(result.inference_probe).not.toHaveProperty("usage");
    expect(JSON.stringify(result)).not.toContain("legacy partial answer must not escape");
    expectNoTaintedContent(result);
  });

  it("projects temporary model failure into doctor without exposing backoff or request id", async () => {
    const result = await diagnose({
      inferenceProbe: { route: "private", model: "safe-model" },
      askTemporaryFailure: true,
    });
    expect(result).toMatchObject({
      status: "degraded",
      inference: { public: "not_checked", private: "failed" },
      inference_probe: {
        status: "failed", route: "private", model: "safe-model",
        diagnostic_code: "model_temporarily_unavailable",
      },
    });
    expect(result.inference_probe).not.toHaveProperty("backoff");
    expect(result.inference_probe).not.toHaveProperty("request_id");
    expect(JSON.stringify(result)).not.toContain("66666666-6666-4666-8666-666666666666");
    expect(JSON.stringify(result)).not.toContain("unavailable_until");
    expectNoTaintedContent(result);
  });

  it("keeps the server_busy code in the inference probe without the request id (INFER-242)", async () => {
    const result = await diagnose({
      inferenceProbe: { route: "private", model: "safe-model" },
      askBusy: true,
    });
    expect(result).toMatchObject({
      status: "degraded",
      inference: { public: "not_checked", private: "failed" },
      inference_probe: {
        status: "failed", route: "private", model: "safe-model", diagnostic_code: "server_busy",
      },
    });
    expect(result.inference_probe).not.toHaveProperty("request_id");
    expect(JSON.stringify(result)).not.toContain("77777777-7777-4777-8777-777777777777");
    expectNoTaintedContent(result);
  });

  it("caps the explicit selected-route request timeout at 30 seconds", async () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      await diagnose({
        inferenceProbe: { route: "public", model: "safe-model" },
        askSuccess: true,
        timeoutMs: 120_000,
      });
      const delays = timeoutSpy.mock.calls.map(([, delay]) => Number(delay));
      expect(delays).toContain(30_000);
      expect(delays.every((delay) => delay <= 30_000)).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("labels historical successful inference without claiming current readiness", async () => {
    const observation = {
      source: "request_log", scope: "m5_global", status: "observed",
      lastSuccessfulAt: "2026-10-08T12:34:56.000Z",
    };
    const result = await diagnose({ publicObservation: observation, privateObservation: observation });
    expect(result).toMatchObject({
      inference: { public: "not_checked", private: "not_checked" },
      inference_observation: {
        source: "request_log", scope: "m5_global",
        public: { status: "observed", last_successful_at: observation.lastSuccessfulAt },
        private: { status: "observed", last_successful_at: observation.lastSuccessfulAt },
      },
    });
  });

  it("does not echo malformed or absent inference observation metadata", async () => {
    const result = await diagnose({
      publicObservation: {
        source: "request_log", scope: "m5_global", status: "observed",
        lastSuccessfulAt: `${LOCATOR}/${SECRET}`,
      },
    });
    expect(result).toMatchObject({
      inference_observation: {
        public: { status: "invalid", last_successful_at: null },
        private: { status: "not_supported", last_successful_at: null },
      },
    });
    expectNoTaintedContent(result);

    const inconsistent = await diagnose({
      publicObservation: {
        source: "request_log", scope: "m5_global", status: "none",
        lastSuccessfulAt: "2026-10-08T12:34:56.000Z",
      },
    });
    expect(inconsistent.inference_observation.public).toEqual({ status: "invalid", last_successful_at: null });
  });

  it.each(["none", "disabled", "unavailable"] as const)(
    "preserves a safe %s historical observation without inventing a timestamp",
    async (status) => {
      const observation = {
        source: "request_log", scope: "m5_global", status, lastSuccessfulAt: null,
      };
      const result = await diagnose({ publicObservation: observation, privateObservation: observation });
      expect(result.inference).toEqual({ public: "not_checked", private: "not_checked" });
      expect(result.inference_observation).toMatchObject({
        public: { status, last_successful_at: null },
        private: { status, last_successful_at: null },
      });
    }
  );

  it("retains the existing public top-level diagnosis and adds a safe refusal detail", async () => {
    const result = await diagnose({ failure: "public_refused" });

    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      diagnostic_code: "model_discovery_unavailable",
      model_discovery: { public: "unavailable", private: "not_checked" },
      inference: { public: "not_checked", private: "not_checked" },
      endpoints: { public: "model_discovery_unavailable", private: "not_checked" },
      connector: { status: "unsupported" },
    });
    expectSafeDiscoveryFailure(result.discovery_failure, "public", {
      diagnostic_code: "connection_refused",
      failure_layer: "gateway_transport",
      retryable: true,
    });
  });

  it("adds the same scoped detail for a private discovery refusal", async () => {
    const result = await diagnose({ failure: "private_refused" });

    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      diagnostic_code: "model_discovery_unavailable",
      model_discovery: { public: "available", private: "unavailable" },
      inference: { public: "not_checked", private: "not_checked" },
      endpoints: { public: "healthy", private: "model_discovery_unavailable" },
      connector: { status: "unsupported" },
    });
    expectSafeDiscoveryFailure(result.discovery_failure, "private", {
      diagnostic_code: "connection_refused",
      failure_layer: "gateway_transport",
      retryable: true,
    });
  });

  it("classifies a real request abort as a connect timeout", async () => {
    const result = await diagnose({ failure: "public_timeout" });

    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      diagnostic_code: "model_discovery_unavailable",
      model_discovery: { public: "unavailable", private: "not_checked" },
      inference: { public: "not_checked", private: "not_checked" },
    });
    expectSafeDiscoveryFailure(result.discovery_failure, "public", {
      diagnostic_code: "connect_timeout",
      failure_layer: "gateway_transport",
      retryable: true,
    });
  });

  it("classifies an HTTP 503 as gateway health with bounded status metadata", async () => {
    const result = await diagnose({ failure: "public_http_503" });

    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      diagnostic_code: "model_discovery_unavailable",
      model_discovery: { public: "unavailable", private: "not_checked" },
      inference: { public: "not_checked", private: "not_checked" },
    });
    expectSafeDiscoveryFailure(result.discovery_failure, "public", {
      diagnostic_code: "gateway_http_error",
      failure_layer: "gateway_health",
      retryable: true,
      http_status: 503,
      remediation: transportRemediation("codex"),
    });
  });

  it("uses fixed local remediation for an allowlisted transport code", async () => {
    const result = await diagnose({ failure: "public_refused_with_malicious_remediation" });

    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      diagnostic_code: "model_discovery_unavailable",
      model_discovery: { public: "unavailable", private: "not_checked" },
    });
    expectSafeDiscoveryFailure(result.discovery_failure, "public", {
      diagnostic_code: "connection_refused",
      failure_layer: "gateway_transport",
      retryable: true,
      remediation: transportRemediation("codex"),
    });
  });

  it("falls back to the stable discovery code when error metadata is malicious", async () => {
    const result = await diagnose({ failure: "public_malicious_metadata" });

    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      diagnostic_code: "model_discovery_unavailable",
      model_discovery: { public: "unavailable", private: "not_checked" },
    });
    expect(result.discovery_failure).toEqual({
      endpoint: "public",
      diagnostic_code: "model_discovery_unavailable",
    });
    expectNoTaintedContent(result);
  });

  it("does not copy an MCP error response into discovery_failure", async () => {
    const result = await diagnose({ failure: "public_tool_error" });

    expect(result).toMatchObject({
      status: "model_discovery_unavailable",
      diagnostic_code: "model_discovery_unavailable",
      model_discovery: { public: "unavailable", private: "not_checked" },
    });
    expect(result.discovery_failure).toEqual({
      endpoint: "public",
      diagnostic_code: "model_discovery_unavailable",
    });
    expectNoTaintedContent(result);
  });

  it("does not add discovery_failure to healthy output", async () => {
    const result = await diagnose();

    expect(result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      client_version: "1.6.1",
      profile: "codex",
      credential: "present",
      model_discovery: { public: "available", private: "available" },
      inference: { public: "not_checked", private: "not_checked" },
      code_loop_transport: { public: "available", private: "available" },
      endpoints: { public: "healthy", private: "healthy" },
      connector: { status: "unsupported" },
    });
    expect(result).not.toHaveProperty("discovery_failure");
    expectNoTaintedContent(result);
  });

  it("retains historical observations while a code-loop transport outage stays degraded", async () => {
    const result = await diagnose({
      publicTransport: "unavailable", privateTransport: "unavailable",
      publicObservation: {
        source: "request_log", scope: "m5_global", status: "observed",
        lastSuccessfulAt: "2026-10-08T12:34:56.000Z",
      },
      privateObservation: {
        source: "request_log", scope: "m5_global", status: "none", lastSuccessfulAt: null,
      },
    });
    expect(result).toMatchObject({
      status: "degraded",
      code_loop_transport: { public: "unavailable", private: "unavailable" },
      inference: { public: "not_checked", private: "not_checked" },
      inference_observation: {
        public: { status: "observed", last_successful_at: "2026-10-08T12:34:56.000Z" },
        private: { status: "none", last_successful_at: null },
      },
    });
    expectNoTaintedContent(result);
  });

  it("reports a dead code-loop transport without claiming inference was checked", async () => {
    const result = await diagnose({ publicTransport: "unavailable", privateTransport: "unavailable" });
    expect(result).toMatchObject({
      status: "degraded",
      code_loop_transport: { public: "unavailable", private: "unavailable" },
      inference: { public: "not_checked", private: "not_checked" },
    });
    expectNoTaintedContent(result);
  });

  it("does not trust an unknown transport label from the gateway", async () => {
    const result = await diagnose({ publicTransport: `unavailable ${SECRET} ${LOCATOR}` });
    expect(result).toMatchObject({ code_loop_transport: { public: "unknown", private: "unknown" } });
    expectNoTaintedContent(result);
  });

  it("does not add discovery_failure before identity and tools succeed", async () => {
    const identityFailure = await diagnose({ rejectPublic: 503 });
    expect(identityFailure).toMatchObject({
      status: "busy",
      model_discovery: { public: "not_checked", private: "not_checked" },
    });
    expect(identityFailure).not.toHaveProperty("discovery_failure");

    const missingTools = await diagnose({ publicTools: ["list_models"] });
    expect(missingTools).toMatchObject({
      status: "missing_tools",
      model_discovery: { public: "available", private: "not_checked" },
    });
    expect(missingTools).not.toHaveProperty("discovery_failure");
    expectNoTaintedContent(identityFailure);
    expectNoTaintedContent(missingTools);
  });

  it.each([
    ["public", "public_rejected_discovery", { public: "not_checked", private: "not_checked" }, { public: "rejected_credential", private: "not_checked" }],
    ["private", "private_rejected_discovery", { public: "available", private: "not_checked" }, { public: "healthy", private: "rejected_credential" }],
  ] as const)(
    "preserves a %s list_models HTTP 401 as rejected credential without discovery detail",
    async (_endpoint, failure, modelDiscovery, endpoints) => {
      const result = await diagnose({ failure });

      expect(result).toMatchObject({
        status: "rejected_credential",
        auth_layer: "gateway_credential",
        model_discovery: modelDiscovery,
        endpoints,
        connector: { status: "unsupported" },
      });
      expect(result).not.toHaveProperty("discovery_failure");
      expectNoTaintedContent(result);
    },
  );

  it("preserves missing and rejected credential top-level flows without discovery detail", async () => {
    const missing = await diagnose({ credential: null });
    expect(missing).toMatchObject({
      status: "missing_credential",
      model_discovery: { public: "not_checked", private: "not_checked" },
      connector: { status: "unsupported" },
    });
    expect(missing).not.toHaveProperty("discovery_failure");

    const rejected = await diagnose({ rejectPublic: 401 });
    expect(rejected).toMatchObject({
      status: "rejected_credential",
      auth_layer: "gateway_credential",
      model_discovery: { public: "not_checked", private: "not_checked" },
    });
    expect(rejected).not.toHaveProperty("discovery_failure");
    expectNoTaintedContent(missing);
    expectNoTaintedContent(rejected);
  });
});

describe("m5 doctor default resident-model inference probe (INFER-648)", () => {
  const TOOLS_WITH_STATUS = [...REQUIRED_TOOLS, "model_status"];

  async function diagnoseWithResidency({
    models = [MODEL, "second-resident-model"],
    residency = {} as Record<string, "resident" | "not_resident" | "unknown" | "unavailable" | "tool_error" | "rate_limited" | "http_503">,
    backoff = {} as Record<string, boolean>,
    tools = TOOLS_WITH_STATUS,
    advertiseRequireResident = true,
    onModelStatus,
    askResponse,
    noInference,
    inferenceRoute,
    profileConfig = PROFILE,
    timeoutMs = 10_000,
  }: {
    models?: string[];
    residency?: Record<string, "resident" | "not_resident" | "unknown" | "unavailable" | "tool_error" | "rate_limited" | "http_503">;
    backoff?: Record<string, boolean>;
    tools?: string[];
    advertiseRequireResident?: boolean;
    onModelStatus?: (ctx: { endpoint: "public" | "private"; model: string; index: number }) => void | Promise<void>;
    askResponse?: (ctx: { endpoint: "public" | "private"; args: Record<string, unknown> }) => Response | Promise<Response>;
    noInference?: boolean;
    inferenceRoute?: "public" | "private";
    profileConfig?: { publicGatewayUrl: string; privateGatewayUrl?: string };
    timeoutMs?: number;
  } = {}) {
    const modelStatusCalls: Array<{ endpoint: string; model: string }> = [];
    const askCalls: Array<{ endpoint: string; args: Record<string, unknown>; auth: string | null }> = [];
    const result = await diagnoseProfile({
      profile: "codex",
      profileConfig,
      localProbes: { tailnet: async () => "up" },
      credentialStore: { resolve: async () => SECRET },
      timeoutMs,
      ...(noInference === undefined ? {} : { noInference }),
      ...(inferenceRoute === undefined ? {} : { inferenceRoute }),
      fetch: async (input, init) => {
        const url = String(input);
        const isPrivate = Boolean(profileConfig.privateGatewayUrl) && url.startsWith(profileConfig.privateGatewayUrl);
        const endpoint = isPrivate ? "private" : "public";
        const headers = new Headers(init?.headers);
        if (url.endsWith("/portal/me")) {
          return jsonResponse({
            alias: "doctor-agent",
            tier: "owner",
            scope: "agent",
          });
        }
        if (url.endsWith("/healthz")) {
          return jsonResponse({ ok: true, codeLoopTransport: "available" });
        }
        const request = JSON.parse(String(init?.body)) as {
          id: number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (request.method === "tools/list") {
          return rpcResult(request.id, {
            tools: tools.map((name) => ({
              name,
              inputSchema: name === "ask" && advertiseRequireResident
                ? { type: "object", properties: { require_resident: { type: "boolean" } } }
                : { type: "object" },
            })),
          });
        }
        const name = request.params?.name;
        if (name === "list_models") {
          const text = models.length === 0
            ? "No models are available to you."
            : `Models available to you:\n${models.map((id) => `- ${id} — test`).join("\n")}`;
          return rpcResult(request.id, { content: [{ type: "text", text }], isError: false });
        }
        if (name === "model_status") {
          const model = String(request.params?.arguments?.model ?? "");
          const index = modelStatusCalls.length;
          modelStatusCalls.push({ endpoint, model });
          await onModelStatus?.({ endpoint, model, index });
          const state = residency[model] ?? "not_resident";
          if (state === "http_503") {
            return new Response(`residency failure ${SECRET} ${ERROR_TEXT}`, { status: 503 });
          }
          if (state === "tool_error") {
            return rpcResult(request.id, {
              isError: true,
              content: [{ type: "text", text: `This model is not available to this key. ${SECRET}` }],
              _meta: { m5_code: "model_not_allowed", retryable: false },
            });
          }
          if (state === "rate_limited") {
            return rpcResult(request.id, {
              isError: true,
              content: [{ type: "text", text: `Rate limit reached. ${SECRET}` }],
              _meta: { m5_code: "rate_limited", retryable: true },
            });
          }
          return rpcResult(request.id, {
            isError: false,
            structuredContent: {
              model,
              checked_at: "2026-12-19T14:00:00.000Z",
              source: "backend_catalogue_running_snapshot",
              residency: state,
              inference: "not_checked",
              loadable_now: "unknown",
              swap_cost_ms: null,
              protected: "unknown",
              limits: {},
              backoff: backoff[model]
                ? { scope: "key_model", retry_after_seconds: 10, unavailable_until: "2026-12-19T14:00:10.000Z" }
                : null,
              ...(state === "unavailable" ? { diagnostic_code: "backend_observation_unavailable" } : {}),
            },
          });
        }
        if (name === "ask") {
          const args = request.params?.arguments ?? {};
          askCalls.push({ endpoint, args, auth: headers.get("authorization") });
          if (askResponse) return askResponse({ endpoint, args });
          return rpcResult(request.id, {
            isError: false,
            structuredContent: {
              model: String(args.model ?? ""),
              text: "PROMPT_OR_RESPONSE_SENTINEL",
              finish_reason: "stop",
              truncated: false,
            },
          });
        }
        throw new Error(`unexpected tool call ${String(name)}`);
      },
    });
    return { result, modelStatusCalls, askCalls };
  }

  it("probes the first resident model by default without echoing prompt, response, model ID, or credentials", async () => {
    const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
      models: ["cold-model", MODEL, "third-model"],
      residency: { "cold-model": "not_resident", [MODEL]: "resident", "third-model": "resident" },
    });
    expect(modelStatusCalls).toEqual([
      { endpoint: "public", model: "cold-model" },
      { endpoint: "public", model: MODEL },
    ]);
    expect(askCalls).toHaveLength(1);
    expect(askCalls[0]).toMatchObject({
      endpoint: "public",
      auth: `Bearer ${SECRET}`,
      args: {
        model: MODEL,
        prompt: "Reply with the single word OK.",
        max_tokens: 16,
        temperature: 0,
        traffic_purpose: "synthetic",
        require_resident: true,
      },
    });
    expect(result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_and_inference_probe",
      inference: { public: "succeeded", private: "not_checked" },
      inference_probe: { status: "succeeded", route: "public" },
    });
    expect(result.inference_probe.checked_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Number.isSafeInteger(result.inference_probe.elapsed_ms)).toBe(true);
    expect(result.inference_probe).not.toHaveProperty("model");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("PROMPT_OR_RESPONSE_SENTINEL");
    expect(serialized).not.toContain("Reply with the single word OK.");
    expectNoTaintedContent(result);
  });

  it("skips model_status and ask with probe_unsupported_by_gateway when require_resident is not advertised", async () => {
    const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "resident" },
      advertiseRequireResident: false,
    });
    expect(modelStatusCalls).toHaveLength(0);
    expect(askCalls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "probe_unsupported_by_gateway" },
    });
  });

  it("maps a server not_resident refusal from ask to not_checked no_resident_model", async () => {
    const { result, askCalls } = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "resident" },
      askResponse: () => rpcResult(1, {
        isError: true,
        content: [{ type: "text", text: "The requested model is not currently resident." }],
        _meta: { m5_code: "not_resident", retryable: false },
      }),
    });
    expect(askCalls).toHaveLength(1);
    expect(askCalls[0].args.require_resident).toBe(true);
    expect(result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "no_resident_model" },
    });
    expect(result).not.toHaveProperty("diagnostic_code");
  });

  it.each([502, 503])("reports a single bounded backend HTTP %i failure with a distinct diagnostic code", async (httpStatus) => {
    const { result, askCalls } = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "resident" },
      askResponse: () => new Response(`gateway body ${ERROR_TEXT} ${SECRET}`, { status: httpStatus }),
    });
    expect(askCalls).toHaveLength(1);
    expect(result).toMatchObject({
      status: "degraded",
      diagnostic_code: "inference_probe_failed",
      health_scope: "mcp_catalogue_and_inference_probe",
      inference: { public: "failed", private: "not_checked" },
      inference_probe: {
        status: "failed",
        route: "public",
        diagnostic_code: "upstream_http_error",
        http_status: httpStatus,
      },
    });
    expect(result.inference_probe).not.toHaveProperty("model");
    expectNoTaintedContent(result);
  });

  it("reports no_resident_model without calling ask when no model is resident or the catalogue is empty", async () => {
    const allCold = await diagnoseWithResidency({
      models: ["cold-a", "cold-b"],
      residency: { "cold-a": "not_resident", "cold-b": "unknown" },
    });
    expect(allCold.askCalls).toHaveLength(0);
    expect(allCold.result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "no_resident_model" },
    });
    expect(allCold.result).not.toHaveProperty("diagnostic_code");
    expectNoTaintedContent(allCold.result);

    const empty = await diagnoseWithResidency({ models: [] });
    expect(empty.modelStatusCalls).toHaveLength(0);
    expect(empty.askCalls).toHaveLength(0);
    expect(empty.result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "no_resident_model" },
    });
  });

  it("reports degraded residency_unavailable when all checked models report unknown residency or IDs are invalid", async () => {
    const allUnknown = await diagnoseWithResidency({
      models: ["unk-a", "unk-b"],
      residency: { "unk-a": "unknown", "unk-b": "unknown" },
    });
    expect(allUnknown.askCalls).toHaveLength(0);
    expect(allUnknown.result).toMatchObject({
      status: "degraded",
      diagnostic_code: "residency_unavailable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "residency_unavailable" },
    });

    const invalidOnly = await diagnoseWithResidency({ models: ["bad model id!"] });
    expect(invalidOnly.modelStatusCalls).toHaveLength(0);
    expect(invalidOnly.askCalls).toHaveLength(0);
    expect(invalidOnly.result).toMatchObject({
      status: "degraded",
      diagnostic_code: "residency_unavailable",
      inference_probe: { status: "not_checked", route: "public", reason: "residency_unavailable" },
    });
  });

  it("reports residency_scan_truncated when more than 16 models exist and none checked is resident", async () => {
    const models = Array.from({ length: 17 }, (_, index) => `model-${String(index + 1).padStart(2, "0")}`);
    const residency = Object.fromEntries(models.map((id, index) => [id, index === 16 ? "resident" : "not_resident"])) as Record<string, "resident" | "not_resident">;
    const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({ models, residency });
    expect(modelStatusCalls).toHaveLength(16);
    expect(askCalls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "residency_scan_truncated" },
    });
  });

  it("reports degraded residency_unavailable, not truncation, when every checked model is unknown", async () => {
    const models = Array.from({ length: 17 }, (_, index) => `model-${String(index + 1).padStart(2, "0")}`);
    const residency = Object.fromEntries(models.map((id) => [id, "unknown"])) as Record<string, "unknown">;
    const { result, askCalls } = await diagnoseWithResidency({ models, residency });
    expect(askCalls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "degraded",
      inference_probe: { status: "not_checked", route: "public", reason: "residency_unavailable" },
    });
  });

  it("reports degraded residency_unavailable without calling ask when model_status cannot observe residency", async () => {
    const httpFailure = await diagnoseWithResidency({
      models: [MODEL, "second-model"],
      residency: { [MODEL]: "http_503", "second-model": "resident" },
    });
    expect(httpFailure.modelStatusCalls).toHaveLength(1);
    expect(httpFailure.askCalls).toHaveLength(0);
    expect(httpFailure.result).toMatchObject({
      status: "degraded",
      diagnostic_code: "residency_unavailable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: {
        status: "not_checked",
        route: "public",
        reason: "residency_unavailable",
        diagnostic_code: "upstream_http_error",
        http_status: 503,
      },
    });
    expectNoTaintedContent(httpFailure.result);

    const snapshotUnavailable = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "unavailable" },
    });
    expect(snapshotUnavailable.askCalls).toHaveLength(0);
    expect(snapshotUnavailable.result).toMatchObject({
      status: "degraded",
      diagnostic_code: "residency_unavailable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: {
        status: "not_checked",
        route: "public",
        reason: "residency_unavailable",
        diagnostic_code: "backend_observation_unavailable",
      },
    });
  });

  it("stops the residency loop on a route-level MCP tool error carrying m5_code", async () => {
    const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
      models: ["first-model", "second-model"],
      residency: { "first-model": "rate_limited", "second-model": "resident" },
    });
    expect(modelStatusCalls).toHaveLength(1);
    expect(askCalls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "degraded",
      diagnostic_code: "residency_unavailable",
      health_scope: "mcp_catalogue_only",
      inference_probe: {
        status: "not_checked",
        route: "public",
        reason: "residency_unavailable",
        diagnostic_code: "rate_limited",
      },
    });
    expectNoTaintedContent(result);
  });

  it("bounds each model_status call timeout to min(3500, remaining budget) and never probes a backed-off model after budget expiry", async () => {
    let now = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
        models: ["backed-off-model", "second-model", "third-model"],
        residency: { "backed-off-model": "resident", "second-model": "not_resident", "third-model": "resident" },
        backoff: { "backed-off-model": true },
        onModelStatus: ({ index }) => {
          now += index === 0 ? 4_200 : 1_000;
        },
      });
      expect(modelStatusCalls.map((call) => call.model)).toEqual(["backed-off-model", "second-model"]);
      expect(askCalls).toHaveLength(0);
      expect(result).toMatchObject({
        status: "degraded",
        diagnostic_code: "residency_unavailable",
        inference_probe: {
          status: "not_checked",
          route: "public",
          reason: "residency_unavailable",
          diagnostic_code: "timeout",
        },
      });
      const delays = timeoutSpy.mock.calls.map(([, delay]) => Number(delay));
      expect(delays).toContain(3_500);
      expect(delays).toContain(800);
    } finally {
      timeoutSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("skips a model rejected by model_status, never probes a backed-off resident model, and prefers a ready resident model", async () => {
    const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
      models: ["excluded-model", "backed-off-model", "ready-model"],
      residency: {
        "excluded-model": "tool_error",
        "backed-off-model": "resident",
        "ready-model": "resident",
      },
      backoff: { "backed-off-model": true },
    });
    expect(modelStatusCalls.map((call) => call.model)).toEqual([
      "excluded-model",
      "backed-off-model",
      "ready-model",
    ]);
    expect(askCalls).toHaveLength(1);
    expect(askCalls[0].args.model).toBe("ready-model");
    expect(result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_and_inference_probe",
      inference: { public: "succeeded", private: "not_checked" },
    });

    const onlyBackedOff = await diagnoseWithResidency({
      models: ["backed-off-model"],
      residency: { "backed-off-model": "resident" },
      backoff: { "backed-off-model": true },
    });
    expect(onlyBackedOff.askCalls).toHaveLength(0);
    expect(onlyBackedOff.result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "no_resident_model" },
    });
  });

  it("reports ask-phase throws and credential rejections as inference probe failures, not residency_unavailable", async () => {
    const unexpectedThrow = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "resident" },
      askResponse: () => {
        throw new TypeError(`unexpected ask boom ${SECRET}`);
      },
    });
    expect(unexpectedThrow.askCalls).toHaveLength(1);
    expect(unexpectedThrow.result).toMatchObject({
      status: "degraded",
      diagnostic_code: "inference_probe_failed",
      health_scope: "mcp_catalogue_and_inference_probe",
      inference: { public: "failed", private: "not_checked" },
      inference_probe: { status: "failed", route: "public" },
    });
    expect(unexpectedThrow.result.inference_probe.reason).toBeUndefined();
    expectNoTaintedContent(unexpectedThrow.result);

    const rejectedAtAsk = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "resident" },
      askResponse: () => new Response(`unauthorized ${SECRET}`, { status: 401 }),
    });
    expect(rejectedAtAsk.askCalls).toHaveLength(1);
    expect(rejectedAtAsk.result).toMatchObject({
      status: "degraded",
      diagnostic_code: "inference_probe_failed",
      health_scope: "mcp_catalogue_and_inference_probe",
      inference: { public: "failed", private: "not_checked" },
      inference_probe: { status: "failed", route: "public", diagnostic_code: "rejected_credential" },
    });
    expectNoTaintedContent(rejectedAtAsk.result);
  });

  it("skips model_status and ask when noInference opt-out is set", async () => {
    const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "resident" },
      noInference: true,
    });
    expect(modelStatusCalls).toHaveLength(0);
    expect(askCalls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "mcp_reachable",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "public", reason: "opted_out" },
    });
  });

  it("caps the default inference probe timeout at 10 seconds and probes only the selected route", async () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
        models: [MODEL],
        residency: { [MODEL]: "resident" },
        inferenceRoute: "private",
        timeoutMs: 120_000,
      });
      expect(modelStatusCalls).toEqual([{ endpoint: "private", model: MODEL }]);
      expect(askCalls).toHaveLength(1);
      expect(askCalls[0].endpoint).toBe("private");
      expect(result).toMatchObject({
        status: "mcp_reachable",
        health_scope: "mcp_catalogue_and_inference_probe",
        inference: { public: "not_checked", private: "succeeded" },
        inference_probe: { status: "succeeded", route: "private" },
      });
      const delays = timeoutSpy.mock.calls.map(([, delay]) => Number(delay));
      expect(delays).toContain(3_500);
      expect(delays).toContain(10_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("does not probe public when private route is selected but unconfigured and exits degraded", async () => {
    const { result, modelStatusCalls, askCalls } = await diagnoseWithResidency({
      models: [MODEL],
      residency: { [MODEL]: "resident" },
      inferenceRoute: "private",
      profileConfig: { publicGatewayUrl: PROFILE.publicGatewayUrl },
    });
    expect(modelStatusCalls).toHaveLength(0);
    expect(askCalls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "degraded",
      diagnostic_code: "route_not_configured",
      health_scope: "mcp_catalogue_only",
      inference: { public: "not_checked", private: "not_checked" },
      inference_probe: { status: "not_checked", route: "private", reason: "route_not_configured" },
      endpoints: { public: "healthy", private: "not_configured" },
    });
  });

  it("rejects invalid noInference and inferenceRoute options before credential or network access", async () => {
    for (const extra of [
      { noInference: "yes" },
      { noInference: true, inferenceProbe: { route: "public", model: "safe-model" } },
      { inferenceRoute: "sideways" },
    ]) {
      let credentialCalls = 0;
      let fetchCalls = 0;
      await expect(diagnoseProfile({
        profile: "codex",
        profileConfig: PROFILE,
        ...(extra as never),
        credentialStore: { resolve: async () => { credentialCalls += 1; return SECRET; } },
        fetch: async () => { fetchCalls += 1; throw new Error("unexpected fetch"); },
      })).rejects.toMatchObject({ code: "invalid_args" });
      expect(credentialCalls).toBe(0);
      expect(fetchCalls).toBe(0);
    }
  });
});
