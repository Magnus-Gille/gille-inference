import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { main } from "../client/m5.mjs";
import { createM5Client, M5ClientError } from "../client/m5-client.mjs";
import { createMcpStdioBridge } from "../client/m5-stdio-bridge.mjs";

const SECRET = "hs_bridge_secret-never-print";

function rpcResponse(id: number, result: unknown, headers?: HeadersInit): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeBridge(
  fetch: typeof globalThis.fetch,
  options: { timeoutMs?: number; adoptionSpool?: unknown } = {},
) {
  return createM5Client({
    gatewayUrl: "https://gateway.invalid",
    profile: "codex",
    credentialStore: { resolve: async () => SECRET },
    fetch,
    timeoutMs: options.timeoutMs,
    ...(options.adoptionSpool === undefined ? {} : { adoptionSpool: options.adoptionSpool as never }),
  }).then((client) => createMcpStdioBridge({
    client,
    profile: "codex",
    ...(options.adoptionSpool === undefined ? {} : { adoptionSpool: options.adoptionSpool as never }),
  }));
}

function memorySpool({ fail = false } = {}) {
  const saved: unknown[] = [];
  return {
    saved,
    spool: {
      save: async (entry: unknown) => {
        if (fail) throw new Error("spool disk full");
        saved.push(entry);
        return "adoption-20260911T000000-deadbeef";
      },
    },
  };
}

describe("m5 stdio MCP conformance", () => {
  it("covers initialize, tools/list, tools/call, and notifications with session continuity", async () => {
    const seen: Array<{
      url: string;
      request: Record<string, unknown>;
      headers: Record<string, string>;
    }> = [];
    const bridge = await makeBridge(async (input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        id?: number;
        method: string;
      };
      seen.push({
        url: String(input),
        request,
        headers: init?.headers as Record<string, string>,
      });
      if (request.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (request.method === "initialize") {
        return rpcResponse(
          request.id!,
          {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "m5-local-models", version: "1.0.0" },
          },
          { "mcp-session-id": "session-1" },
        );
      }
      if (request.method === "tools/list") {
        return rpcResponse(request.id!, {
          tools: [{ name: "ask", inputSchema: { type: "object" } }],
        });
      }
      return rpcResponse(request.id!, {
        content: [{ type: "text", text: "local answer" }],
        isError: false,
      });
    });

    const initialize = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
    );
    const notification = await bridge.handleLine(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    );
    const list = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
    );
    const call = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ask","arguments":{"model":"mellum","prompt":"hi"}}}',
    );

    expect(JSON.parse(initialize!)).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-06-18" },
    });
    expect(notification).toBeNull();
    expect(JSON.parse(list!)).toMatchObject({
      id: 2,
      result: { tools: [{ name: "ask" }] },
    });
    expect(JSON.parse(call!)).toMatchObject({
      id: 3,
      result: { content: [{ text: "local answer" }], isError: false },
    });
    expect(seen.every((entry) => entry.url === "https://gateway.invalid/mcp")).toBe(true);
    expect(seen.slice(1).every((entry) => entry.headers["mcp-session-id"] === "session-1")).toBe(
      true,
    );
    expect(JSON.stringify([initialize, list, call])).not.toContain(SECRET);
  });

  it("forwards response_format and include_reasoning while keeping reasoning outside the answer text", async () => {
    let upstreamRequest: Record<string, unknown> | undefined;
    const reasoning = "The model's private trace is carried separately.";
    const bridge = await makeBridge(async (_input, init) => {
      upstreamRequest = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const id = upstreamRequest.id as number;
      return rpcResponse(id, {
        content: [{ type: "text", text: "answer" }],
        isError: false,
        structuredContent: {
          model: "mellum",
          text: "answer",
          finish_reason: "stop",
          truncated: false,
          metered: true,
          reasoning_content: reasoning,
          reasoning_truncated: false,
          usage: null,
        },
      });
    });

    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "ask",
        arguments: { model: "mellum", prompt: "bounded", include_reasoning: true, response_format: { type: "json_object" } },
      },
    }));
    const parsed = JSON.parse(response!);
    const result = parsed.result;

    expect((upstreamRequest?.params as { arguments?: unknown }).arguments).toEqual({
      model: "mellum",
      prompt: "bounded",
      include_reasoning: true,
      response_format: { type: "json_object" },
    });
    expect(result.structuredContent).toMatchObject({
      text: "answer",
      reasoning_content: reasoning,
      reasoning_truncated: false,
    });
    expect(result.content).toEqual([{ type: "text", text: "answer" }]);
    expect(result.content[0].text).not.toContain(reasoning);
  });

  it("handles 202/no-body notifications and rejects no-body request responses", async () => {
    const bridge = await makeBridge(async () => new Response(null, { status: 202 }));

    await expect(
      bridge.handleLine('{"jsonrpc":"2.0","method":"notifications/progress"}'),
    ).resolves.toBeNull();
    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":5,"method":"tools/list"}',
    );
    expect(JSON.parse(response!)).toMatchObject({
      id: 5,
      error: { code: -32603, message: expect.stringMatching(/empty response/i) },
    });
  });

  it("returns local parse/shape errors without sending malformed JSON-RPC upstream", async () => {
    let calls = 0;
    const bridge = await makeBridge(async () => {
      calls += 1;
      throw new Error("must not be called");
    });

    expect(JSON.parse((await bridge.handleLine("{nope"))!)).toMatchObject({
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    expect(
      JSON.parse((await bridge.handleLine('{"jsonrpc":"1.0","id":1,"method":"x"}'))!),
    ).toMatchObject({
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
    expect(calls).toBe(0);
  });

  it("redacts timeouts and upstream failures, then reconnects on the next message", async () => {
    let attempt = 0;
    const bridge = await makeBridge(
      async (_input, init) => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new Error(`request timed out with Bearer ${SECRET}`));
            });
          });
        }
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResponse(request.id, { tools: [] });
      },
      // #154 lower bound: the same abort-driven redaction path with a valid timeout.
      { timeoutMs: 1_000 },
    );

    const failed = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":10,"method":"tools/list"}',
    );
    const recovered = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":11,"method":"tools/list"}',
    );

    expect(JSON.parse(failed!)).toMatchObject({
      id: 10,
      error: {
        code: -32603,
        message: expect.stringMatching(/timed out/i),
        data: {
          m5_code: "timeout",
          diagnostic_code: "connect_timeout",
          failure_layer: "connector_transport",
          retryable: true,
          remediation: expect.stringContaining("m5 --profile codex doctor"),
        },
      },
    });
    expect(JSON.parse(failed!).error.message).toContain("public M5 gateway request timed out before any HTTP response");
    expect(failed).not.toContain(SECRET);
    expect(JSON.parse(recovered!)).toMatchObject({
      id: 11,
      result: { tools: [] },
    });
  });

  it("shows a host that a slow ask met a busy gateway, not a broken connector (INFER-806)", async () => {
    const bridge = await makeBridge(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { id: number; params?: { name: string } };
      if (request.params?.name === "model_status") {
        return rpcResponse(request.id, {
          content: [], structuredContent: { residency: "resident", occupancy: { slots_max: 4, slots_in_use: 4, queued: 0, maintenance: "off" } },
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }, { timeoutMs: 1_000 });
    const response = JSON.parse((await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "ask", arguments: { model: "m", prompt: "p" } },
    })))!);
    expect(response.error.message).toContain("4 of 4 slots in use");
    expect(response.error.message).toContain("[diagnostic_code=gateway_busy; failure_layer=gateway_health; retryable=true]");
    expect(response.error.data).toMatchObject({
      m5_code: "timeout", diagnostic_code: "gateway_busy", failure_layer: "gateway_health", retry_after_seconds: 30,
      remediation: expect.stringContaining("model_status"),
    });
  });

  it("reports a redacted list_models connector timeout after fetch observes abort", async () => {
    let observedAbort = false;
    const bridge = await makeBridge(
      async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          observedAbort = true;
          reject(new Error(`request timed out with Bearer ${SECRET} at https://timeout.invalid/raw`));
        });
      }),
      // Keep this on the supported lower bound while exercising the real AbortController path.
      { timeoutMs: 1_000 },
    );
    const request = {
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: {
        name: "list_models",
        arguments: {
          credential: SECRET,
          locator: "https://timeout.invalid/raw",
          request_tag: "raw-list-models-timeout-params",
        },
      },
    };

    const response = await bridge.handleLine(JSON.stringify(request));
    const parsed = JSON.parse(response!);
    expect(observedAbort).toBe(true);
    expect(parsed).toMatchObject({
      id: 24,
      error: {
        code: -32603,
        data: {
          m5_code: "timeout",
          diagnostic_code: "connect_timeout",
          failure_layer: "connector_transport",
          retryable: true,
          remediation:
            "Retry the same operation once. If it still fails, run m5 --profile codex doctor; the standalone doctor tests the configured profile path and explicitly reports that it cannot inspect the host connector session itself.",
        },
      },
    });
    expect(response).not.toContain(SECRET);
    expect(response).not.toContain("timeout.invalid");
    expect(response).not.toContain("raw-list-models-timeout-params");
    expect(parsed.error.data).not.toHaveProperty("params");
  });

  it("retries code_loop_result once with the same work id after a transient transport failure", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const bridge = await makeBridge(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(request);
      if (requests.length === 1) {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
        });
      }
      return rpcResponse(Number(request.id), {
        content: [{ type: "text", text: "{}" }],
        isError: false,
        structuredContent: {
          status: "cap-exceeded",
          work_id: "cl-terminal",
          diff: "",
          check: { ran: false },
        },
      });
    });
    const message = {
      jsonrpc: "2.0",
      id: 19,
      method: "tools/call",
      params: { name: "code_loop_result", arguments: { work_id: "cl-terminal" } },
    };

    const response = await bridge.handleLine(JSON.stringify(message));

    expect(requests).toEqual([message, message]);
    expect(JSON.parse(response!)).toMatchObject({
      id: 19,
      result: {
        isError: false,
        structuredContent: { status: "cap-exceeded", work_id: "cl-terminal" },
      },
    });
  });

  it("reports exhausted code_loop_result recovery separately from an unknown or lost result", async () => {
    let calls = 0;
    const bridge = createMcpStdioBridge({
      client: {
        rpc: async () => {
          calls += 1;
          throw new M5ClientError("network_failure", "temporary result fetch failure", {
            diagnosticCode: "connection_reset",
            failureLayer: "gateway_transport",
            retryable: true,
          });
        },
      },
      profile: "codex",
    });

    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "code_loop_result", arguments: { work_id: "cl-terminal" } },
    }));

    expect(calls).toBe(2);
    expect(JSON.parse(response!)).toMatchObject({
      id: 20,
      error: {
        code: -32603,
        data: {
          m5_code: "network_failure",
          retryable: true,
          result_recovery: {
            status: "retry_exhausted",
            automatic_retries: 1,
            action: "retry_same_work_id",
          },
        },
      },
    });
  });

  it("reports an exhausted automatic retry when the second failure changes category", async () => {
    let calls = 0;
    const bridge = createMcpStdioBridge({
      client: {
        rpc: async () => {
          calls += 1;
          if (calls === 1) {
            throw new M5ClientError("network_failure", "temporary result fetch failure", {
              diagnosticCode: "connection_reset",
              failureLayer: "gateway_transport",
              retryable: true,
            });
          }
          throw new M5ClientError("rejected_credential", "credential rotated", {
            failureLayer: "authentication",
            retryable: false,
          });
        },
      },
      profile: "codex",
    });

    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "code_loop_result", arguments: { work_id: "cl-terminal" } },
    }));

    expect(calls).toBe(2);
    expect(JSON.parse(response!)).toMatchObject({
      id: 22,
      error: {
        code: -32603,
        data: {
          m5_code: "rejected_credential",
          retryable: false,
          result_recovery: {
            status: "retry_exhausted",
            automatic_retries: 1,
            action: "follow_error_remediation",
          },
        },
      },
    });
  });

  it("does not retry a non-retryable first code_loop_result failure", async () => {
    let calls = 0;
    const bridge = createMcpStdioBridge({
      client: {
        rpc: async () => {
          calls += 1;
          throw new M5ClientError("rejected_credential", "credential rejected", {
            failureLayer: "authentication",
            retryable: false,
          });
        },
      },
      profile: "codex",
    });

    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "code_loop_result", arguments: { work_id: "cl-terminal" } },
    }));

    expect(calls).toBe(1);
    const parsed = JSON.parse(response!);
    expect(parsed).toMatchObject({
      id: 23,
      error: {
        code: -32603,
        data: { m5_code: "rejected_credential", retryable: false },
      },
    });
    expect(parsed.error.data).not.toHaveProperty("result_recovery");
  });

  it.each([
    {
      label: "unknown",
      payload: { error: "unknown work_id", work_id: "cl-terminal" },
    },
    {
      label: "lost",
      payload: {
        status: "cap-exceeded",
        work_id: "cl-terminal",
        error: "terminal result unavailable after restart",
      },
    },
  ])("does not transport-retry a structured $label result", async ({ payload }) => {
    let calls = 0;
    const bridge = await makeBridge(async (_input, init) => {
      calls += 1;
      const request = JSON.parse(String(init?.body)) as { id: number };
      return rpcResponse(request.id, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        isError: true,
        structuredContent: payload,
      });
    });

    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "code_loop_result", arguments: { work_id: "cl-terminal" } },
    }));

    expect(calls).toBe(1);
    expect(JSON.parse(response!)).toMatchObject({
      id: 21,
      result: { isError: true, structuredContent: payload },
    });
  });

  it.each([
    ["dns_failure", "ENOTFOUND"],
    ["dns_failure", "EAI_AGAIN"],
    ["connection_refused", "ECONNREFUSED"],
    ["route_unreachable", "ENETUNREACH"],
    ["tls_failure", "CERT_HAS_EXPIRED"],
  ])("returns a redacted connector-layer %s diagnostic", async (diagnosticCode, causeCode) => {
    const bridge = await makeBridge(async () => {
      throw Object.assign(new TypeError(`fetch failed ${SECRET}`), {
        cause: Object.assign(new Error(`transport failed at https://private.invalid/${SECRET}`), {
          code: causeCode,
        }),
      });
    });

    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"ask","arguments":{"model":"mellum","prompt":"bounded"}}}',
    );
    const parsed = JSON.parse(response!);
    expect(parsed).toMatchObject({
      id: 15,
      error: {
        code: -32603,
        data: {
          m5_code: "network_failure",
          diagnostic_code: diagnosticCode,
          failure_layer: "connector_transport",
          retryable: true,
          remediation: expect.stringContaining("m5 --profile codex doctor"),
        },
      },
    });
    expect(response).not.toContain(SECRET);
    expect(response).not.toContain("private.invalid");
  });

  it("reports a redacted list_models DNS cause as a connector transport failure", async () => {
    const bridge = await makeBridge(async () => {
      throw Object.assign(new TypeError(`fetch failed with Bearer ${SECRET}`), {
        cause: Object.assign(
          new Error(`getaddrinfo ENOTFOUND dns-only.invalid/${SECRET}`),
          { code: "ENOTFOUND" },
        ),
      });
    });
    const request = {
      jsonrpc: "2.0",
      id: 25,
      method: "tools/call",
      params: {
        name: "list_models",
        arguments: {
          credential: SECRET,
          locator: "https://dns-only.invalid/raw",
          request_tag: "raw-list-models-dns-params",
        },
      },
    };

    const response = await bridge.handleLine(JSON.stringify(request));
    const parsed = JSON.parse(response!);
    expect(parsed).toMatchObject({
      id: 25,
      error: {
        code: -32603,
        data: {
          m5_code: "network_failure",
          diagnostic_code: "dns_failure",
          failure_layer: "connector_transport",
          retryable: true,
          remediation:
            "Retry the same operation once. If it still fails, run m5 --profile codex doctor; the standalone doctor tests the configured profile path and explicitly reports that it cannot inspect the host connector session itself.",
        },
      },
    });
    expect(response).not.toContain(SECRET);
    expect(response).not.toContain("dns-only.invalid");
    expect(response).not.toContain("raw-list-models-dns-params");
    expect(parsed.error.data).not.toHaveProperty("params");
  });

  it("bounds malformed cyclic cause traversal and returns the residual category", async () => {
    const cyclic = Object.assign(new TypeError("fetch failed"), { code: "UNKNOWN_TRANSPORT" }) as Error & {
      cause?: unknown;
    };
    cyclic.cause = cyclic;
    const bridge = await makeBridge(async () => { throw cyclic; });
    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":18,"method":"tools/list"}',
    );
    expect(JSON.parse(response!)).toMatchObject({
      error: {
        data: {
          m5_code: "network_failure",
          diagnostic_code: "network_failure",
          failure_layer: "connector_transport",
        },
      },
    });
  });

  it("spools an adoption-report outage with a stable failing layer instead of losing it", async () => {
    const { saved, spool } = memorySpool();
    const bridge = await makeBridge(async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("unreachable"), { code: "ENETUNREACH" }),
      });
    }, { adoptionSpool: spool });
    const report = {
      harness: "codex_app",
      execution_mode: "ask",
      traffic_purpose: "organic",
      result: "failed",
      deterministic_check: "not_run",
      reviewer_usefulness: "not_reported",
      fallback_reason: "m5_unreachable",
      eligible_opportunities: 7,
    };
    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "record_adoption_evidence", arguments: report },
    }));
    const parsed = JSON.parse(response!);
    expect(parsed).toMatchObject({
      error: {
        data: {
          m5_code: "network_failure",
          diagnostic_code: "route_unreachable",
          failure_layer: "connector_transport",
          retryable: true,
          remediation: expect.stringContaining("m5 --profile codex doctor"),
          evidence_recovery: {
            status: "spooled",
            spool_id: "adoption-20260911T000000-deadbeef",
            action: "retry_same_tool_call",
          },
        },
      },
    });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ profile: "codex", report });
    expect(response).not.toContain("codex_app");
    expect(response).not.toContain("eligible_opportunities");
  });

  it("keeps the legacy not_recorded contract when no spool is configured", async () => {
    const bridge = await makeBridge(async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("unreachable"), { code: "ENETUNREACH" }),
      });
    }, { adoptionSpool: null });
    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 116,
      method: "tools/call",
      params: {
        name: "record_adoption_evidence",
        arguments: {
          harness: "codex_app",
          execution_mode: "ask",
          traffic_purpose: "organic",
          result: "failed",
          deterministic_check: "not_run",
          reviewer_usefulness: "not_reported",
          fallback_reason: "m5_unreachable",
          eligible_opportunities: 7,
        },
      },
    }));
    expect(JSON.parse(response!)).toMatchObject({
      error: {
        data: {
          evidence_recovery: { status: "not_recorded", action: "retry_same_tool_call" },
        },
      },
    });
  });

  it("reports spool_failed without changing the transport diagnosis", async () => {
    const { spool } = memorySpool({ fail: true });
    const bridge = await makeBridge(async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("unreachable"), { code: "ENETUNREACH" }),
      });
    }, { adoptionSpool: spool });
    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 216,
      method: "tools/call",
      params: {
        name: "record_adoption_evidence",
        arguments: {
          harness: "codex_app",
          execution_mode: "ask",
          traffic_purpose: "organic",
          result: "failed",
          deterministic_check: "not_run",
          reviewer_usefulness: "not_reported",
          fallback_reason: "m5_unreachable",
          eligible_opportunities: 7,
        },
      },
    }));
    expect(JSON.parse(response!)).toMatchObject({
      error: {
        data: {
          m5_code: "network_failure",
          diagnostic_code: "route_unreachable",
          failure_layer: "connector_transport",
          evidence_recovery: { status: "spool_failed", action: "retry_same_tool_call" },
        },
      },
    });
  });

  it("rejects spool_failed carriers that include a spool id", async () => {
    const error = new M5ClientError("network_failure", "transport failed", {
      retryable: true,
    });
    // Simulate a malformed carrier arriving after the client error was constructed.
    // The bridge must apply the same strict contract as the client serializer.
    error.evidenceRecovery = {
      status: "spool_failed",
      spool_id: "/private/operator/adoption.jsonl",
      action: "retry_same_tool_call",
    };
    const bridge = createMcpStdioBridge({
      client: { rpc: async () => { throw error; } },
      profile: "codex",
      adoptionSpool: null,
    });
    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 217,
      method: "tools/call",
      params: {
        name: "record_adoption_evidence",
        arguments: {
          harness: "codex_app",
          execution_mode: "ask",
          traffic_purpose: "organic",
          result: "failed",
          deterministic_check: "not_run",
          reviewer_usefulness: "not_reported",
          fallback_reason: "m5_unreachable",
          eligible_opportunities: 7,
        },
      },
    }));
    const parsed = JSON.parse(response!);
    expect(parsed.error.data.evidence_recovery).toEqual({
      status: "not_recorded",
      action: "retry_same_tool_call",
    });
    expect(response).not.toContain("/private/operator/adoption.jsonl");
  });

  it("returns a deterministic failing layer for list_models on a dead connector route", async () => {
    const { saved, spool } = memorySpool();
    const bridge = await makeBridge(async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("unreachable"), { code: "ENETUNREACH" }),
      });
    }, { adoptionSpool: spool });
    const response = await bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 316,
      method: "tools/call",
      params: { name: "list_models", arguments: {} },
    }));
    expect(JSON.parse(response!)).toMatchObject({
      error: {
        data: {
          m5_code: "network_failure",
          diagnostic_code: "route_unreachable",
          failure_layer: "connector_transport",
          retryable: true,
          remediation: expect.stringContaining("m5 --profile codex doctor"),
        },
      },
    });
    expect(saved).toHaveLength(0);
  });

  it("distinguishes gateway health failures from connector transport failures", async () => {
    const bridge = await makeBridge(async () => new Response("", { status: 503 }));
    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":17,"method":"tools/list"}',
    );
    expect(JSON.parse(response!)).toMatchObject({
      error: {
        message: expect.stringContaining("gateway_http_error"),
        data: {
          m5_code: "upstream_http_error",
          diagnostic_code: "gateway_http_error",
          failure_layer: "gateway_health",
          http_status: 503,
          retryable: true,
        },
      },
    });
  });

  it("explains a Cloudflare 1033 tunnel failure in the visible MCP error", async () => {
    const bridge = await makeBridge(async () => new Response(
      "<html><title>Error 1033</title><p>private data must not echo</p></html>",
      { status: 530, headers: { server: "cloudflare", "content-type": "text/html" } },
    ));
    const response = JSON.parse((await bridge.handleLine(
      '{"jsonrpc":"2.0","id":18,"method":"tools/list"}',
    ))!);
    expect(response.error.message).toContain("Cloudflare Tunnel");
    expect(response.error.message).toContain("cloudflared");
    expect(response.error.message).not.toContain("private data");
    expect(response.error.data).toMatchObject({
      diagnostic_code: "cloudflare_tunnel_unavailable",
      http_status: 530,
      failure_layer: "gateway_transport",
    });
  });

  it("explains a 502 without inventing a specific upstream cause", async () => {
    const bridge = await makeBridge(async () => new Response("internal secret", { status: 502 }));
    const response = JSON.parse((await bridge.handleLine(
      '{"jsonrpc":"2.0","id":19,"method":"tools/list"}',
    ))!);
    expect(response.error.message).toContain("HTTP 502");
    expect(response.error.message).toContain("specific cause is unknown");
    expect(response.error.message).not.toContain("internal secret");
    expect(response.error.data).toMatchObject({
      diagnostic_code: "gateway_http_error",
      http_status: 502,
      failure_layer: "gateway_health",
    });
  });

  it("does not call every Cloudflare 530 a tunnel outage", async () => {
    const bridge = await makeBridge(async () => new Response(
      "<title>Error 1016</title>", { status: 530, headers: { server: "cloudflare" } },
    ));
    const response = JSON.parse((await bridge.handleLine(
      '{"jsonrpc":"2.0","id":20,"method":"tools/list"}',
    ))!);
    expect(response.error.message).toContain("HTTP 530");
    expect(response.error.message).not.toContain("no healthy cloudflared");
    expect(response.error.data.diagnostic_code).toBe("cloudflare_origin_unresolved");
  });

  it("preserves a confirmed private tailnet failure in the visible bridge error", async () => {
    const client = await createM5Client({
      gatewayUrl: "http://private.invalid:8080",
      endpoint: "private",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      timeoutMs: 1_000,
      localProbes: { tailnet: async () => "down" },
      fetch: (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    });
    const bridge = createMcpStdioBridge({ client, profile: "codex" });
    const response = JSON.parse((await bridge.handleLine(
      '{"jsonrpc":"2.0","id":21,"method":"tools/list"}',
    ))!);
    expect(response.error.message).toContain("local tailnet is unavailable");
    expect(response.error.data.failure_layer).toBe("local_tailnet_unavailable");
    expect(response.error.data.remediation).toContain("Tailscale");
  });

  it("reconnects once without a stale HTTP MCP session", async () => {
    const sessions: Array<string | undefined> = [];
    let calls = 0;
    const bridge = await makeBridge(async (_input, init) => {
      calls += 1;
      const headers = init?.headers as Record<string, string>;
      sessions.push(headers["mcp-session-id"]);
      const request = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
      };
      if (calls === 1) {
        return rpcResponse(request.id, { protocolVersion: "2025-06-18" }, {
          "mcp-session-id": "stale-session",
        });
      }
      if (calls === 2) return new Response(null, { status: 404 });
      return rpcResponse(request.id, { tools: [] });
    });

    await bridge.handleLine('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
    const recovered = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
    );

    expect(sessions).toEqual([undefined, "stale-session", undefined]);
    expect(JSON.parse(recovered!)).toMatchObject({
      id: 2,
      result: { tools: [] },
    });
  });

  it("redacts malformed upstream JSON-RPC error messages before stdout", async () => {
    const bridge = await makeBridge(async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32000, message: `upstream echoed ${SECRET}` },
        }),
        { status: 200 },
      ),
    );

    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    );
    expect(response).not.toContain(SECRET);
    expect(response).toContain("[REDACTED]");
  });

  it.each(["missing_credential", "rejected_credential"])(
    "preserves the M5 %s category and canonical redacted remediation",
    async (code) => {
      const bridge = createMcpStdioBridge({
        client: {
          rpc: async () => {
            throw new M5ClientError(
              code,
              `gateway rejected Bearer ${SECRET}`,
              { remediation: `Run curl https://unsafe.invalid/${SECRET}` },
            );
          },
        },
        profile: "codex",
      });

      const response = await bridge.handleLine(
        '{"jsonrpc":"2.0","id":14,"method":"tools/list"}',
      );
      const parsed = JSON.parse(response!);
      expect(parsed).toMatchObject({
        id: 14,
        error: {
          code: -32603,
          data: {
            m5_code: code,
            remediation: expect.stringContaining("Keychain recovery/rotation"),
          },
        },
      });
      expect(parsed.error.message).toContain("m5 --profile codex doctor");
      expect(response).not.toContain(SECRET);
      expect(response).not.toContain("unsafe.invalid");
    },
  );

  it("projects only validated model backoff metadata from M5 client errors", async () => {
    const bridge = createMcpStdioBridge({
      client: {
        rpc: async () => {
          throw new M5ClientError("model_temporarily_unavailable", "ignored peer text", {
            retryable: true,
            retryAfterSeconds: 5,
            requestId: "77777777-7777-4777-8777-777777777777",
            backoff: {
              scope: "key_model",
              retry_after_seconds: 5,
              unavailable_until: "2026-10-15T14:30:00.000Z",
            },
          });
        },
      },
      profile: "codex",
    });

    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":15,"method":"tools/list"}',
    );
    const parsed = JSON.parse(response!);
    expect(parsed).toMatchObject({
      id: 15,
      error: {
        message: "This model is temporarily unavailable for your API key. Retry after the indicated delay.",
        data: {
          m5_code: "model_temporarily_unavailable",
          request_id: "77777777-7777-4777-8777-777777777777",
          retry_after_seconds: 5,
          backoff: {
            scope: "key_model",
            retry_after_seconds: 5,
            unavailable_until: "2026-10-15T14:30:00.000Z",
          },
        },
      },
    });
    expect(response).not.toContain("ignored peer text");
    expect(parsed.error.data).not.toHaveProperty("quota");
  });

  it("rejects a mismatched upstream response id as malformed JSON-RPC", async () => {
    const bridge = await makeBridge(async () => rpcResponse(999, { tools: [] }));

    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":12,"method":"tools/list"}',
    );
    expect(JSON.parse(response!)).toMatchObject({
      id: 12,
      error: { code: -32603, message: expect.stringMatching(/malformed JSON-RPC/i) },
    });
  });

  it.each([
    {},
    { code: "-32000", message: "wrong code type" },
    { code: -32000.5, message: "fractional code" },
    { code: -32000, message: 42 },
  ])("rejects malformed upstream JSON-RPC error envelope %#", async (error) => {
    const bridge = await makeBridge(async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 13, error }),
        { status: 200 },
      ),
    );

    const response = await bridge.handleLine(
      '{"jsonrpc":"2.0","id":13,"method":"tools/list"}',
    );
    expect(JSON.parse(response!)).toMatchObject({
      id: 13,
      error: { code: -32603, message: expect.stringMatching(/malformed JSON-RPC/i) },
    });
  });
});

describe("local build_run MCP tool", () => {
  it("advertises and executes build_run locally without forwarding it", async () => {
    const calls: unknown[]=[];
    const bridge=createMcpStdioBridge({client:{rpc:async (message:unknown)=>{calls.push(message);return {jsonrpc:"2.0",id:1,result:{tools:[]}};}},profile:"codex",buildConfig:{version:1,sshTarget:"m5-build"},buildRunner:async (options:any)=>({exit_code:4,truncated:{stdout:false,stderr:false},stdout:"out",stderr:"err",cwd:options.cwd,command:options.command})} as any);
    const listed=JSON.parse((await bridge.handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}'))!);
    expect(listed.result.tools).toContainEqual(expect.objectContaining({name:"build_run"}));
    const called=JSON.parse((await bridge.handleLine(JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"build_run",arguments:{cwd:"/tmp/worktree",command:["echo","--help"],toolchain:"stable",pull:[]}}})))!);
    expect(called.result.content[0].text).toContain('"exit_code":4');
    expect(calls).toHaveLength(1); expect(JSON.stringify(calls)).not.toContain("build_run");
  });
});

describe("mixed-health connector regression (#242)", () => {
  // Reproduction from 2026-09-04: discovery succeeds, the first ask times out at the
  // connector transport, and the prescribed identical retry is refused as busy.
  const BUSY_REQUEST_ID = "42424242-4242-4242-8242-424242424242";
  const LIST_MODELS = '{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"list_models","arguments":{}}}';
  const ASK = (id: number) => JSON.stringify({
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "ask", arguments: { model: "gpt-oss-120b", prompt: "draft", max_tokens: 64 } },
  });

  function mixedHealthFetch() {
    let asks = 0;
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
      if (request.params?.name === "list_models") {
        return rpcResponse(request.id, {
          content: [{ type: "text", text: "Models available to you:\n- gpt-oss-120b — test" }],
          isError: false,
        });
      }
      if (request.params?.name === "ask") {
        asks += 1;
        if (asks === 1) {
          // Never reaches the gateway: hang until the client deadline aborts it.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(Object.assign(new Error("connect timeout to gateway.invalid"), { code: "UND_ERR_CONNECT_TIMEOUT" }));
            }, { once: true });
          });
        }
        return rpcResponse(request.id, {
          content: [{ type: "text", text: "The server is busy. Retry after 5s." }],
          isError: true,
          _meta: { m5_code: "server_busy", request_id: BUSY_REQUEST_ID, retryable: true, retry_after_seconds: 5 },
        });
      }
      // The route is down when the first ask times out, so the follow-up check fails too (INFER-806).
      if (request.params?.name === "model_status" || request.method === "ping") throw new TypeError("fetch failed");
      return rpcResponse(request.id, { tools: [] });
    }) as typeof fetch;
    return { fetchImpl, asks: () => asks };
  }

  it("names a distinct layer for discovery ok, ask connector timeout, and busy retry", async () => {
    const { fetchImpl, asks } = mixedHealthFetch();
    const bridge = await makeBridge(fetchImpl, { timeoutMs: 1_000 });

    const discovery = JSON.parse((await bridge.handleLine(LIST_MODELS))!);
    expect(discovery.result.isError).toBe(false);

    const first = JSON.parse((await bridge.handleLine(ASK(32)))!);
    expect(first.error.data).toMatchObject({
      m5_code: "timeout",
      failure_layer: "connector_transport",
      retryable: true,
    });
    // No response arrived, so delivery is unknown and the client has no gateway id to report;
    // the retry's id below belongs to the retry alone (ADR-007).
    expect(first.error.data).not.toHaveProperty("request_id");
    expect(first.error.message).toContain("failure_layer=connector_transport");

    const retry = JSON.parse((await bridge.handleLine(ASK(33)))!);
    const retryText = JSON.stringify(retry);
    // The busy refusal is an admission answer from a reachable gateway, not a transport fault.
    expect(retry.error).toBeUndefined();
    expect(retry.result.isError).toBe(true);
    expect(retry.result._meta).toMatchObject({
      m5_code: "server_busy",
      request_id: BUSY_REQUEST_ID,
      retryable: true,
      retry_after_seconds: 5,
    });
    expect(retryText).not.toContain("connector_transport");
    expect(asks()).toBe(2);

    for (const line of [discovery, first, retry]) {
      const serialized = JSON.stringify(line);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain("gateway.invalid");
    }
  });
});

describe("INFER-776 MCP launcher Tailscale-first failover wiring", () => {
  const PRIVATE_URL = "http://private.tailnet.invalid:8080";
  const PUBLIC_URL = "https://public.tunnel.invalid";

  it("wires privateGatewayUrl -> publicGatewayUrl failover into m5 mcp under --endpoint auto", async () => {
    const calls: Array<{ url: string; sessionId: string | undefined }> = [];
    let privateUp = true;
    const answers: string[] = [];

    const exitCode = await main(["--profile", "codex", "--endpoint", "auto", "mcp"], {
      input: Readable.from([]),
      output: { write: () => true },
      error: { write: () => true },
      configLoader: () => ({
        version: 1,
        profiles: { codex: { publicGatewayUrl: PUBLIC_URL, privateGatewayUrl: PRIVATE_URL } },
      }),
      credentialStore: { resolve: async () => SECRET },
      fetch: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url, sessionId: headers["mcp-session-id"] });
        const request = JSON.parse(String(init?.body)) as { id: number };
        if (url.startsWith(PRIVATE_URL)) {
          if (!privateUp) {
            const err = new Error("connect EHOSTUNREACH") as Error & { code: string };
            err.code = "EHOSTUNREACH";
            throw err;
          }
          return rpcResponse(request.id, { tools: [{ name: "ask" }] }, { "mcp-session-id": "private-sess" });
        }
        return rpcResponse(request.id, { tools: [{ name: "ask" }] }, { "mcp-session-id": "public-sess" });
      },
      bridgeRunner: async ({ bridge }) => {
        answers.push((await bridge.handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}'))!);
        // Simulate going off-Tailnet mid-session: next RPC fails over cleanly without leaking private session id.
        privateUp = false;
        answers.push((await bridge.handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/list"}'))!);
      },
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      { url: `${PRIVATE_URL}/mcp`, sessionId: undefined },
      { url: `${PRIVATE_URL}/mcp`, sessionId: "private-sess" },
      { url: `${PUBLIC_URL}/mcp`, sessionId: undefined },
    ]);
    expect(JSON.parse(answers[0]!)).toMatchObject({ id: 1, result: { tools: [{ name: "ask" }] } });
    expect(JSON.parse(answers[1]!)).toMatchObject({ id: 2, result: { tools: [{ name: "ask" }] } });
    expect(JSON.stringify(answers)).not.toContain(SECRET);
  });
});
