import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  M5_CLIENT_VERSION,
  M5ClientError,
  createFileAdoptionSpool,
  createKeychainCredentialStore,
  createM5Client,
  describeSlowAnswer,
  diagnoseProfile,
  normalizeEvidenceRecovery,
  parseRepoNameFromRemoteUrl,
  resolveOwnerClientLabel,
  sanitizeClientLabel,
  validateProfileConfig,
} from "../client/m5-client.mjs";

const SECRET = "hs_owner_this-must-never-escape";
const FEEDBACK_HANDLE = "01234567-89ab-cdef-0123-456789abcdef";
const PROFILE = {
  publicGatewayUrl: "https://public.invalid",
  privateGatewayUrl: "http://private.invalid:8080",
};
const MAX_BLIND_CONTEXT_ROOTS = 128;

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function rpcResult(id: string | number, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result });
}

function tools(names: string[]): unknown {
  return {
    tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
  };
}

const REQUIRED_TOOLS = [
  "list_models",
  "ask",
  "code_loop_start",
  "code_loop_status",
  "code_loop_result",
  "record_adoption_evidence",
];

describe("profile-based Keychain resolution", () => {
  it.each(["missing_credential", "rejected_credential"])(
    "forces canonical remediation for %s before JSON serialization",
    (code) => {
      const error = new M5ClientError(code, `credential failure ${SECRET}`, {
        remediation: `Use this unsafe locator and bearer: https://evil.invalid/${SECRET}`,
      });
      expect(error.toJSON()).toEqual({
        error: {
          code,
          message: "credential failure [REDACTED]",
          remediation: expect.stringContaining("m5 doctor"),
        },
      });
      expect(JSON.stringify(error.toJSON())).not.toContain("evil.invalid");
      expect(JSON.stringify(error.toJSON())).not.toContain(SECRET);
    },
  );

  it.each(["missing_credential", "rejected_credential"])(
    "keeps the constructor profile when JSON.stringify supplies a property key for %s",
    (code) => {
      const error = new M5ClientError(code, "credential failure", { profile: "codex" });
      const serialized = JSON.parse(JSON.stringify(error));
      expect(serialized).toMatchObject({
        error: {
          code,
          remediation: expect.stringContaining("m5 --profile codex doctor"),
        },
      });
      expect(error.toJSON("ignored-property-key")).toMatchObject({
        error: { remediation: expect.stringContaining("m5 --profile codex doctor") },
      });
    },
  );

  it("uses independently revocable profile accounts and never puts the bearer in argv or env", async () => {
    const calls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
    const execFile = vi.fn(
      (
        file: string,
        args: string[],
        options: Record<string, unknown>,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        calls.push({ file, args, options });
        callback(null, `${SECRET}\n`, "");
      },
    );
    const store = createKeychainCredentialStore({ execFile });

    await expect(store.resolve("claude")).resolves.toBe(SECRET);
    await expect(store.resolve("codex")).resolves.toBe(SECRET);

    expect(calls.map((call) => call.args)).toEqual([
      ["find-generic-password", "-s", "gille-inference", "-a", "gateway-agent-claude", "-w"],
      ["find-generic-password", "-s", "gille-inference", "-a", "gateway-agent-codex", "-w"],
    ]);
    expect(JSON.stringify(calls)).not.toContain(SECRET);
    expect(calls.every((call) => !("env" in call.options))).toBe(true);
    expect(calls.every((call) => call.options.timeout === 5_000)).toBe(true);
  });

  it("redacts subprocess failures and distinguishes missing, timeout, and unavailable", async () => {
    const store = createKeychainCredentialStore({
      execFile: (_file, _args, _options, callback) => {
        const error = Object.assign(new Error(`security failed: ${SECRET}`), {
          code: 44,
          stderr: `not found ${SECRET}`,
        });
        callback(error, "", error.stderr);
      },
    });

    await expect(store.resolve("codex")).rejects.toMatchObject({
      name: "M5ClientError",
      code: "missing_credential",
    });
    try {
      await store.resolve("codex");
    } catch (error) {
      expect(String(error)).not.toContain(SECRET);
    }

    const timedOut = createKeychainCredentialStore({
      timeoutMs: 7,
      execFile: (_file, _args, options, callback) => {
        expect(options.timeout).toBe(7);
        callback(
          Object.assign(new Error(`timed out ${SECRET}`), {
            killed: true,
            signal: "SIGTERM",
          }),
          "",
          SECRET,
        );
      },
    });
    await expect(timedOut.resolve("codex")).rejects.toMatchObject({
      code: "credential_timeout",
    });

    const unavailable = createKeychainCredentialStore({
      execFile: (_file, _args, _options, callback) => {
        callback(
          Object.assign(new Error(`spawn failed ${SECRET}`), { code: "ENOENT" }),
          "",
          SECRET,
        );
      },
    });
    await expect(unavailable.resolve("codex")).rejects.toMatchObject({
      code: "credential_unavailable",
    });
  });

  it("reports the switched profile account as missing with a canonical doctor remediation", async () => {
    let account: string | undefined;
    const result = await diagnoseProfile({
      profile: "codex",
      profileConfig: PROFILE,
      credentialStore: createKeychainCredentialStore({
        execFile: (_file, args, _options, callback) => {
          account = args[4];
          callback(Object.assign(new Error(`missing ${SECRET}`), { code: 44 }), "", "");
        },
      }),
      fetch: async () => {
        throw new Error("doctor must not probe without a profile credential");
      },
    });
    expect(account).toBe("gateway-agent-codex");
    expect(result).toMatchObject({
      status: "missing_credential",
      auth_layer: "profile_keychain",
      remediation: expect.stringContaining("m5 --profile codex doctor"),
      endpoints: { public: "not_checked", private: "not_checked" },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("rejects credential material in client configuration", () => {
    for (const unsafe of [
      { ...PROFILE, key: SECRET },
      { ...PROFILE, token: SECRET },
      { ...PROFILE, authorization: `Bearer ${SECRET}` },
    ]) {
      expect(() => validateProfileConfig(unsafe)).toThrowError(/credential material/i);
    }
    expect(() =>
      validateProfileConfig({
        ...PROFILE,
        publicGatewayUrl: `https://public.invalid/?token=${SECRET}`,
      }),
    ).toThrowError(/query parameters/i);
    expect(() =>
      validateProfileConfig({
        ...PROFILE,
        publicGatewayUrl: "http://public.invalid",
      }),
    ).toThrowError(/HTTPS/i);
    expect(
      validateProfileConfig({
        ...PROFILE,
        privateGatewayUrl: "http://private.invalid:8080",
      }).privateGatewayUrl,
    ).toBe("http://private.invalid:8080");

    for (const extra of [
      { apiKey: SECRET },
      { api_key: SECRET },
      { accessToken: SECRET },
      { password: SECRET },
      { headers: { authorization: `Bearer ${SECRET}` } },
      { unexpected: "value" },
    ]) {
      expect(() =>
        validateProfileConfig({ ...PROFILE, ...extra }),
      ).toThrowError(/only.*publicGatewayUrl.*privateGatewayUrl/i);
    }
  });

  it("keeps the executable version synchronized with the npm package", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../client/package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(M5_CLIENT_VERSION).toBe(pkg.version);
  });
});

describe("adoption evidence recovery normalization", () => {
  it("projects only the closed recovery fields and rejects spool_failed ids", () => {
    const normalized = normalizeEvidenceRecovery({
      status: "spooled",
      spool_id: "adoption-20260911T000000-deadbeef",
      action: "retry_same_tool_call",
      path: "/private/operator/adoption.jsonl",
      extra: "untrusted carrier data",
    });
    expect(normalized).toEqual({
      status: "spooled",
      spool_id: "adoption-20260911T000000-deadbeef",
      action: "retry_same_tool_call",
    });

    const projectedError = new M5ClientError("network_failure", "transport failed", {
      evidenceRecovery: {
        status: "spooled",
        spool_id: "adoption-20260911T000000-deadbeef",
        action: "retry_same_tool_call",
        path: "/private/operator/adoption.jsonl",
      },
    });
    expect(projectedError.evidenceRecovery).toEqual(normalized);
    expect(JSON.stringify(projectedError)).not.toContain("/private/operator/adoption.jsonl");

    const failed = new M5ClientError("network_failure", "transport failed", {
      evidenceRecovery: {
        status: "spool_failed",
        spool_id: "/private/operator/adoption.jsonl",
        action: "retry_same_tool_call",
      },
    });
    expect(failed.evidenceRecovery).toBeUndefined();
    expect(failed.toJSON().error).not.toHaveProperty("evidence_recovery");
  });

  it("re-normalizes mutated error carriers before JSON output", () => {
    const error = new M5ClientError("network_failure", "transport failed", {
      evidenceRecovery: {
        status: "spool_failed",
        action: "retry_same_tool_call",
      },
    });
    error.evidenceRecovery.path = "/private/operator/adoption.jsonl";
    error.evidenceRecovery.extra = "untrusted carrier data";
    expect(error.toJSON().error.evidence_recovery).toEqual({
      status: "spool_failed",
      action: "retry_same_tool_call",
    });
    expect(JSON.stringify(error.toJSON())).not.toContain("/private/operator/adoption.jsonl");
  });
});

describe("secret-safe M5 client", () => {
  it("always targets the fixed /mcp path and keeps the bearer internal", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid/base-is-forbidden",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (input, init) => {
        requests.push({ url: String(input), init });
        return rpcResult(1, tools(["list_models"]));
      },
    });

    await client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://gateway.invalid/mcp");
    expect(requests[0]?.init?.redirect).toBe("error");
    expect((requests[0]?.init?.headers as Record<string, string>).authorization).toBe(
      `Bearer ${SECRET}`,
    );
    expect(JSON.stringify(client)).not.toContain(SECRET);
  });

  it("redacts upstream bodies, bearer echoes, and malformed response details", async () => {
    const cases = [
      new Response(`upstream leaked ${SECRET}`, { status: 502 }),
      jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: `Bearer ${SECRET}` },
      }),
      new Response(`{ malformed ${SECRET}`, { status: 200 }),
    ];

    for (const response of cases) {
      const client = await createM5Client({
        gatewayUrl: "https://gateway.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        fetch: async () => response.clone(),
      });
      try {
        await client.tool("list_models", {});
        throw new Error("expected failure");
      } catch (error) {
        expect(String(error)).not.toContain(SECRET);
        expect(JSON.stringify(error)).not.toContain(SECRET);
      }
    }
  });

  it("keeps the request timeout active while consuming the response body", async () => {
    let attempts = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      // #154 lower bound: the same abort-during-body path with a valid explicit timeout.
      timeoutMs: 1_000,
      fetch: async (_input, init) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            status: 200,
            headers: new Headers(),
            text: () =>
              new Promise<string>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                  reject(new DOMException("body aborted", "AbortError"));
                });
              }),
          } as Response;
        }
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, tools([]));
      },
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringContaining("operation may have been accepted"),
    });
    await expect(
      client.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ).resolves.toMatchObject({ id: 2, result: { tools: [] } });
  });

  it("classifies an aborted Cloudflare 530 body read as post-header timeout", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const client = await createM5Client({
        gatewayUrl: "https://gateway.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        timeoutMs: 1_000,
        fetch: async (_input, init) => {
          attempts += 1;
          return {
            status: 530,
            headers: new Headers({ server: "cloudflare" }),
            body: {
              getReader: () => ({
                read: () => new Promise((_resolve, reject) => {
                  init?.signal?.addEventListener("abort", () => reject(new DOMException("body aborted", "AbortError")), { once: true });
                }),
                cancel: async () => {},
              }),
            },
          } as Response;
        },
      });
      const pending = client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const assertion = expect(pending).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringContaining("timed out while reading the gateway response after HTTP headers"),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(attempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a transport timeout before fetch headers classified as pre-header", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const client = await createM5Client({
        gatewayUrl: "http://gateway.invalid",
        profile: "codex",
        endpoint: "private",
        credentialStore: { resolve: async () => SECRET },
        localProbes: { tailnet: async () => "down" },
        timeoutMs: 1_000,
        fetch: async (_input, init) => {
          attempts += 1;
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("connect aborted", "AbortError")), { once: true });
          });
        },
      });
      const pending = client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const assertion = expect(pending).rejects.toMatchObject({
        code: "timeout",
        diagnosticCode: "connect_timeout",
        failureLayer: "local_tailnet_unavailable",
        message: expect.stringContaining("local tailnet is unavailable"),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(attempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([404, 410])("tears down a stale MCP session on HTTP %s and retries once with a fresh deadline", async (status) => {
    vi.useFakeTimers();
    try {
      const calls: RequestInit[] = [];
      const client = await createM5Client({
        gatewayUrl: "https://gateway.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        timeoutMs: 1_000,
        fetch: async (_input, init) => {
          calls.push(init ?? {});
          const request = JSON.parse(String(init?.body)) as { id: number };
          if (calls.length === 1) {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [] } }), {
              status: 200,
              headers: { "mcp-session-id": "session-1" },
            });
          }
          if (calls.length === 2) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            return new Response("stale session", { status });
          }
          await new Promise((resolve) => setTimeout(resolve, 600));
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [] } }), { status: 200 });
        },
      });

      await expect(client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).resolves.toMatchObject({ id: 1 });
      const pending = client.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const assertion = expect(pending).resolves.toMatchObject({ id: 2, result: { tools: [] } });
      await vi.advanceTimersByTimeAsync(1_200);
      await assertion;

      expect(calls).toHaveLength(3);
      expect((calls[1]?.headers as Record<string, string>)?.["mcp-session-id"]).toBe("session-1");
      expect((calls[2]?.headers as Record<string, string>)?.["mcp-session-id"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // #154: bounded ask timeouts. Omission keeps the exact 30,000 ms default; an explicit
  // 1,000–600,000 ms bound reaches the single-request AbortSignal; anything else fails at
  // the library boundary before credential resolution or network access.
  describe("ask timeout bounds (#154)", () => {
    function healthyAskFetch(resolveAfterMs: number) {
      return async (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(
              rpcResult(1, {
                content: [{ type: "text", text: "slow but healthy" }],
                isError: false,
                structuredContent: {
                  model: "mellum",
                  text: "slow but healthy",
                  finish_reason: "stop",
                  truncated: false,
                  metered: true,
                  usage: {
                    prompt_tokens: 11,
                    completion_tokens: 4,
                    total_tokens: 15,
                    reasoning_tokens: null,
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                  },
                },
              }),
            );
          }, resolveAfterMs);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("request aborted", "AbortError"));
          });
        });
    }

    it("omission preserves the exact 30,000 ms default", async () => {
      vi.useFakeTimers();
      try {
        const client = await createM5Client({
          gatewayUrl: "https://gateway.invalid",
          profile: "codex",
          credentialStore: { resolve: async () => SECRET },
          fetch: async (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("request aborted", "AbortError"));
              });
            }),
        });
        let settled = false;
        const pending = client.ask({ model: "mellum", prompt: "classify" });
        pending.then(
          () => { settled = true; },
          () => { settled = true; },
        );
        await vi.advanceTimersByTimeAsync(29_999);
        expect(settled).toBe(false);
        const assertion = expect(pending).rejects.toMatchObject({ code: "timeout", diagnosticCode: "connect_timeout" });
        // The deadline, then at most 3 s to see whether the gateway answers at all (INFER-806).
        await vi.advanceTimersByTimeAsync(1 + 3_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("timeoutMs 90,000 allows a healthy ask that completes past 30 seconds", async () => {
      vi.useFakeTimers();
      try {
        const client = await createM5Client({
          gatewayUrl: "https://gateway.invalid",
          profile: "codex",
          credentialStore: { resolve: async () => SECRET },
          timeoutMs: 90_000,
          fetch: healthyAskFetch(45_000),
        });
        const pending = client.ask({ model: "mellum", prompt: "classify" });
        await vi.advanceTimersByTimeAsync(45_000);
        await expect(pending).resolves.toMatchObject({
          model: "mellum",
          text: "slow but healthy",
          usage: expect.objectContaining({ prompt_tokens: 11, completion_tokens: 4 }),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("the same slow ask fails with the structured timeout error at a lower bound", async () => {
      vi.useFakeTimers();
      try {
        const client = await createM5Client({
          gatewayUrl: "https://gateway.invalid",
          profile: "codex",
          credentialStore: { resolve: async () => SECRET },
          timeoutMs: 1_000,
          fetch: healthyAskFetch(2_000),
        });
        const pending = client.ask({ model: "mellum", prompt: "classify" });
        // Attach the assertion before advancing: the abort rejects mid-advance, and a
        // handler attached only afterwards would flag an unhandled rejection.
        const assertion = expect(pending).rejects.toMatchObject({ code: "timeout" });
        await vi.advanceTimersByTimeAsync(1_000 + 3_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([0, 999, 600_001, 1.5, Number.NaN, "90000", null])(
      "rejects library timeoutMs %s before credential resolution or network access",
      async (timeoutMs) => {
        let credentialLookups = 0;
        let networkCalls = 0;
        await expect(
          createM5Client({
            gatewayUrl: "https://gateway.invalid",
            profile: "codex",
            credentialStore: {
              resolve: async () => {
                credentialLookups += 1;
                return SECRET;
              },
            },
            timeoutMs: timeoutMs as number,
            fetch: async () => {
              networkCalls += 1;
              throw new Error("must not reach the network");
            },
          }),
        ).rejects.toMatchObject({ name: "M5ClientError" });
        expect(credentialLookups).toBe(0);
        expect(networkCalls).toBe(0);
      },
    );
  });

  it("maps models and ask into structured JSON without forking MCP semantics", async () => {
    const seen: unknown[] = [];
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as {
          id: number;
          params?: { name?: string };
        };
        seen.push(request);
        if (request.params?.name === "list_models") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "Models available to you:\n- mellum — fast" }],
            isError: false,
          });
        }
        return rpcResult(request.id, {
          content: [{ type: "text", text: "answer" }],
          isError: false,
          structuredContent: {
            model: "mellum",
            text: "answer",
            finish_reason: "stop",
            truncated: false,
            metered: true,
            usage: {
              prompt_tokens: 11,
              completion_tokens: 4,
              total_tokens: 15,
              reasoning_tokens: 2,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: 3,
            },
          },
        });
      },
    });

    await expect(client.models()).resolves.toEqual({
      models: [{ id: "mellum", description: "fast" }],
    });
    await expect(client.ask({ model: "mellum", prompt: "bounded task" })).resolves.toEqual({
      model: "mellum",
      text: "answer",
      finish_reason: "stop",
      truncated: false,
      metered: true,
      usage: {
        prompt_tokens: 11,
        completion_tokens: 4,
        total_tokens: 15,
        reasoning_tokens: 2,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: 3,
      },
    });
    expect(JSON.stringify(seen)).toContain('"name":"list_models"');
    expect(JSON.stringify(seen)).toContain('"name":"ask"');
  });

  it.each(["rpm", "tpm", "daily"] as const)("preserves validated %s quota details from MCP ask refusals", async (reason) => {
    const retryAfter = reason === "daily" ? 43_200 : 60;
    const requestId = "44444444-4444-4444-8444-444444444444";
    const quota = {
      reason,
      scope: "key",
      window: reason === "daily" ? "utc_day" : "60s",
      limit: reason === "rpm" ? 10 : 1_000,
      used_before: reason === "rpm" ? 10 : 0,
      requested: reason === "rpm" ? 1 : 29,
      counted: false,
      retry_after_seconds: retryAfter,
    };
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: "peer supplied alias=private-alias keyHash=private-hash" }],
          _meta: { m5_code: "rate_limited", request_id: requestId, retryable: true, retry_after_seconds: retryAfter, quota },
        });
      },
    });

    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).then(
      () => { throw new Error("expected quota refusal"); },
      (error: unknown) => error as M5ClientError,
    );
    const serialized = failure.toJSON().error;
    expect(failure).toMatchObject({ code: "rate_limited", retryable: true, retryAfterSeconds: retryAfter, quota });
    expect(serialized).toMatchObject({ code: "rate_limited", retryable: true, retry_after_seconds: retryAfter, request_id: requestId, quota });
    expect(serialized.message).toContain(`Per-key ${reason} limit reached`);
    if (reason === "daily") {
      expect(serialized.message).toContain("The UTC-day budget resets in");
      expect(serialized.message).toContain("tokens per UTC day");
    } else {
      expect(serialized.message).toContain("The next quota-window expiry is in");
      expect(serialized.message).not.toContain("The quota window resets");
    }
    expect(serialized.message).not.toContain("private-alias");
    expect(serialized.message).not.toContain("private-hash");
    expect(JSON.stringify(serialized)).not.toContain(SECRET);
    expect(JSON.stringify(serialized)).not.toContain("private-alias");
    expect(JSON.stringify(serialized)).not.toContain("private-hash");
  });

  it("normalizes a strict per-key/model temporary-unavailability backoff", async () => {
    const requestId = "11111111-1111-4111-8111-111111111111";
    const backoff = {
      scope: "key_model",
      retry_after_seconds: 7,
      unavailable_until: "2026-10-15T14:30:00.000Z",
    };
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: `raw peer text ${SECRET} private-alias keyHash=abc123` }],
          _meta: {
            m5_code: "model_temporarily_unavailable",
            request_id: requestId,
            retryable: true,
            retry_after_seconds: 7,
            backoff,
          },
        });
      },
    });
    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).then(
      () => { throw new Error("expected temporary model unavailability"); },
      (error: unknown) => error as M5ClientError,
    );
    expect(failure).toMatchObject({
      code: "model_temporarily_unavailable",
      retryable: true,
      retryAfterSeconds: 7,
      requestId,
      backoff,
    });
    expect(failure.message).toBe("This model is temporarily unavailable for your API key. Retry after the indicated delay.");
    expect(failure.toJSON().error).toMatchObject({
      code: "model_temporarily_unavailable",
      retryable: true,
      retry_after_seconds: 7,
      request_id: requestId,
      backoff,
    });
    expect(JSON.stringify(failure.toJSON())).not.toContain(SECRET);
    expect(JSON.stringify(failure.toJSON())).not.toContain("private-alias");
    expect(JSON.stringify(failure.toJSON())).not.toContain("abc123");
    expect(JSON.stringify(failure.toJSON())).not.toContain("raw peer text");
  });

  it.each([
    ["mismatched retry", {
      scope: "key_model", retry_after_seconds: 8, unavailable_until: "2026-10-15T14:30:00.000Z",
    }, {}],
    ["extra alias", {
      scope: "key_model", retry_after_seconds: 7, unavailable_until: "2026-10-15T14:30:00.000Z", alias: "private-alias",
    }, {}],
    ["extra key hash", {
      scope: "key_model", retry_after_seconds: 7, unavailable_until: "2026-10-15T14:30:00.000Z", key_hash: "private-hash",
    }, {}],
    ["unsafe timestamp", {
      scope: "key_model", retry_after_seconds: 7, unavailable_until: "2026-02-30T14:30:00.000Z",
    }, {}],
    ["top-level alias", {
      scope: "key_model", retry_after_seconds: 7, unavailable_until: "2026-10-15T14:30:00.000Z",
    }, { alias: "private-alias" }],
    ["top-level key hash", {
      scope: "key_model", retry_after_seconds: 7, unavailable_until: "2026-10-15T14:30:00.000Z",
    }, { key_hash: "private-hash" }],
  ] as const)("drops malformed temporary-unavailability metadata: %s", async (_caseName, backoff, extraMeta) => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: `raw peer text ${SECRET} private-alias private-hash` }],
          _meta: {
            m5_code: "model_temporarily_unavailable",
            request_id: "11111111-1111-4111-8111-111111111111",
            retryable: true,
            retry_after_seconds: 7,
            backoff,
            ...extraMeta,
          },
        });
      },
    });
    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).then(
      () => { throw new Error("expected generic fallback"); },
      (error: unknown) => error as M5ClientError,
    );
    expect(failure.code).toBe("tool_error");
    expect(failure.toJSON().error.message).toBe("The model backend reported an error.");
    expect(failure.toJSON().error).not.toHaveProperty("backoff");
    expect(failure.toJSON().error).not.toHaveProperty("retry_after_seconds");
    expect(failure.toJSON().error).not.toHaveProperty("request_id");
    expect(JSON.stringify(failure.toJSON())).not.toContain(SECRET);
    expect(JSON.stringify(failure.toJSON())).not.toContain("private-alias");
    expect(JSON.stringify(failure.toJSON())).not.toContain("private-hash");
    expect(JSON.stringify(failure.toJSON())).not.toContain("raw peer text");
  });

  it("passes only a valid request UUID through generic upstream errors", async () => {
    const requestId = "22222222-2222-4222-8222-222222222222";
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: `peer correlator ${SECRET}` }],
          _meta: {
            m5_code: "upstream_error", reason: "unknown_reason", layer: "unknown",
            request_id: requestId,
          },
        });
      },
    });
    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).then(
      () => { throw new Error("expected generic upstream fallback"); },
      (error: unknown) => error as M5ClientError,
    );
    expect(failure.code).toBe("tool_error");
    expect(failure.toJSON().error).toMatchObject({
      message: "The model backend reported an error.", request_id: requestId,
    });
    expect(JSON.stringify(failure.toJSON())).not.toContain("peer correlator");
    expect(JSON.stringify(failure.toJSON())).not.toContain(SECRET);
  });

  it("drops an invalid UUID without discarding otherwise valid backoff metadata", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: "ignored peer text" }],
          _meta: {
            m5_code: "model_temporarily_unavailable",
            request_id: "not-a-uuid",
            retryable: true,
            retry_after_seconds: 2,
            backoff: {
              scope: "key_model", retry_after_seconds: 2,
              unavailable_until: "2026-10-15T14:30:00.000Z",
            },
          },
        });
      },
    });
    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).then(
      () => { throw new Error("expected temporary model unavailability"); },
      (error: unknown) => error as M5ClientError,
    );
    expect(failure.code).toBe("model_temporarily_unavailable");
    expect(failure.toJSON().error).toHaveProperty("backoff");
    expect(failure.toJSON().error).not.toHaveProperty("request_id");
  });

  it("only serializes validated backoff and UUID values from M5ClientError options", () => {
    const valid = new M5ClientError("model_temporarily_unavailable", "safe", {
      retryable: true,
      retryAfterSeconds: 3,
      requestId: "33333333-3333-4333-8333-333333333333",
      backoff: {
        scope: "key_model", retry_after_seconds: 3,
        unavailable_until: "2026-10-15T14:30:00.000Z",
      },
    });
    expect(valid.toJSON().error).toMatchObject({
      retryable: true,
      retry_after_seconds: 3,
      request_id: "33333333-3333-4333-8333-333333333333",
      backoff: {
        scope: "key_model", retry_after_seconds: 3,
        unavailable_until: "2026-10-15T14:30:00.000Z",
      },
    });
    const invalid = new M5ClientError("model_temporarily_unavailable", "safe", {
      retryable: true,
      retryAfterSeconds: 3,
      requestId: "not-a-uuid",
      backoff: {
        scope: "key_model", retry_after_seconds: 4,
        unavailable_until: "2026-10-15T14:30:00.000Z",
      },
    });
    expect(invalid.toJSON().error).not.toHaveProperty("request_id");
    expect(invalid.toJSON().error).not.toHaveProperty("backoff");
    expect(invalid.toJSON().error).not.toHaveProperty("retry_after_seconds");
    expect(invalid.toJSON().error).not.toHaveProperty("retryable");
    const invalidGenericId = new M5ClientError("tool_error", "safe", { requestId: "invalid" });
    expect(invalidGenericId.toJSON().error).not.toHaveProperty("request_id");
  });

  it("advises the operator for a zero-RPM quota without promising a useful retry", async () => {
    const quota = {
      reason: "rpm", scope: "key", window: "60s", limit: 0, used_before: 0,
      requested: 1, counted: false, retry_after_seconds: 1,
    };
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: "ignored peer text" }],
          _meta: { m5_code: "rate_limited", retryable: true, retry_after_seconds: 1, quota },
        });
      },
    });
    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).then(
      () => { throw new Error("expected zero-RPM refusal"); },
      (error: unknown) => error as M5ClientError,
    );
    const message = failure.toJSON().error.message;
    expect(message).toContain("The configured request allowance is zero");
    expect(message).toContain("contact the gateway operator");
    expect(message).toContain("will not restore request capacity");
    expect(message).not.toMatch(/expiry|reset/i);
    expect(message).not.toContain("retry after");
    expect(failure.retryAfterSeconds).toBe(1);
  });

  it.each([
    ["shared descriptor contains usage and identity", {
      reason: "rpm", scope: "shared_static_tier", window: "60s", limit: 5,
      requested: 1, counted: false, retry_after_seconds: 60, used_before: 4,
      alias: "private-shared-alias", key_hash: "private-shared-hash",
    }],
    ["quota retry conflicts with MCP retry", {
      reason: "daily", scope: "key", window: "utc_day", limit: 100,
      requested: 200, counted: false, retry_after_seconds: 43_200, used_before: 0,
    }],
  ] as const)("drops malformed quota metadata: %s", async (caseName, quota) => {
    const retryAfter = 60;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          isError: true,
          content: [{ type: "text", text: "There is not enough host memory to start the requested model right now. Retry after 20s." }],
          _meta: { m5_code: "rate_limited", retryable: true, retry_after_seconds: retryAfter, quota },
        });
      },
    });

    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).then(
      () => { throw new Error(`expected generic fallback: ${caseName}`); },
      (error: unknown) => error as M5ClientError,
    );
    const serialized = failure.toJSON().error;
    expect(failure.code).toBe("tool_error");
    expect(serialized.message).toContain("host memory");
    expect(serialized).not.toHaveProperty("quota");
    expect(serialized).not.toHaveProperty("retry_after_seconds");
    expect(JSON.stringify(serialized)).not.toContain("private-shared-alias");
    expect(JSON.stringify(serialized)).not.toContain("private-shared-hash");
  });

  it("preserves optional reasoning metadata without changing answer text or usage", async () => {
    const reasoning = "The bounded answer follows from the supplied evidence.";
    let seenArguments: unknown;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as {
          id: number;
          params?: { arguments?: unknown };
        };
        seenArguments = request.params?.arguments;
        return rpcResult(request.id, {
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
            usage: {
              prompt_tokens: 11,
              completion_tokens: 4,
              total_tokens: 15,
              reasoning_tokens: 2,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: 3,
            },
          },
        });
      },
    });

    await expect(client.ask({ model: "mellum", prompt: "bounded task", include_reasoning: true })).resolves.toEqual({
      model: "mellum",
      text: "answer",
      finish_reason: "stop",
      truncated: false,
      metered: true,
      reasoning_content: reasoning,
      reasoning_truncated: false,
      usage: {
        prompt_tokens: 11,
        completion_tokens: 4,
        total_tokens: 15,
        reasoning_tokens: 2,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: 3,
      },
    });
    expect(seenArguments).toEqual({
      model: "mellum",
      prompt: "bounded task",
      include_reasoning: true,
    });
  });

  it("normalizes an unavailable reasoning pair to explicit nulls when the pair is present", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "answer" }],
          isError: false,
          structuredContent: {
            model: "mellum",
            text: "answer",
            usage: null,
            reasoning_content: null,
            reasoning_truncated: null,
          },
        });
      },
    });

    await expect(client.ask({ model: "mellum", prompt: "bounded task", include_reasoning: true })).resolves.toMatchObject({
      model: "mellum",
      text: "answer",
      reasoning_content: null,
      reasoning_truncated: null,
    });
  });

  it.each([
    ["invalid types", { reasoning_content: 42, reasoning_truncated: "malformed reasoning carrier" }],
    ["string with null", { reasoning_content: "trace", reasoning_truncated: null }],
    ["null with true", { reasoning_content: null, reasoning_truncated: true }],
    ["only reasoning content", { reasoning_content: "trace" }],
    ["only reasoning truncation", { reasoning_truncated: false }],
  ])("rejects malformed optional reasoning metadata without inventing a trace: %s", async (_name, reasoning) => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "answer" }],
          isError: false,
          structuredContent: {
            model: "mellum",
            text: "answer",
            finish_reason: "stop",
            truncated: false,
            metered: true,
            ...reasoning,
            usage: null,
          },
        });
      },
    });

    const failure = await client.ask({ model: "mellum", prompt: "bounded task", include_reasoning: true }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "malformed_mcp" });
  });

  it("preserves a valid ask feedback handle while keeping absent handles omitted", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "answer" }],
          isError: false,
          structuredContent: {
            model: "mellum",
            text: "answer",
            finish_reason: "stop",
            truncated: false,
            metered: true,
            usage: null,
            feedback_handle: FEEDBACK_HANDLE,
          },
        });
      },
    });

    await expect(client.ask({ model: "mellum", prompt: "bounded task" })).resolves.toMatchObject({
      feedback_handle: FEEDBACK_HANDLE,
    });
  });

  it("rejects malformed ask feedback metadata without echoing the handle", async () => {
    const malformedHandle = "not-a-valid-feedback-handle";
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "answer" }],
          isError: false,
          structuredContent: {
            model: "mellum",
            text: "answer",
            finish_reason: "stop",
            truncated: false,
            metered: true,
            usage: null,
            feedback_handle: malformedHandle,
          },
        });
      },
    });

    const failure = await client.ask({ model: "mellum", prompt: "bounded task" }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "malformed_mcp" });
    expect(JSON.stringify(failure)).not.toContain(malformedHandle);
  });

  const validCapabilities = [
    {
      name: "enabled owner capability",
      value: { files_enabled: true, files_reason: "enabled", resolved_root_count: 2 },
    },
    {
      name: "guest-safe owner-tier gate",
      value: { files_enabled: false, files_reason: "owner_tier_required", resolved_root_count: null },
    },
    {
      name: "unconfigured root state",
      value: { files_enabled: false, files_reason: "unconfigured", resolved_root_count: 0 },
    },
    {
      name: "configured but unresolved roots",
      value: { files_enabled: false, files_reason: "no_resolved_roots", resolved_root_count: 0 },
    },
  ] as const;

  it.each(validCapabilities)(
    "accepts coherent enriched list_models structuredContent without breaking model discovery: $name",
    async ({ value }) => {
      const client = await createM5Client({
        gatewayUrl: "https://gateway.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        fetch: async (_input, init) => {
          const request = JSON.parse(String(init?.body)) as {
            id: number;
            params?: { name?: string };
          };
          if (request.params?.name !== "list_models") {
            throw new Error("unexpected tool");
          }
          return rpcResult(request.id, {
            content: [{ type: "text", text: "Models available to you:\n- mellum — fast" }],
            isError: false,
            structuredContent: {
              models: [{ id: "mellum", description: "fast" }],
              ask_capabilities: value,
            },
          });
        },
      });

      await expect(client.models()).resolves.toEqual({
        models: [{ id: "mellum", description: "fast" }],
        ask_capabilities: value,
      });
    },
  );

  it("parses the current list_models text fallback without inventing capability pseudo-models", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as {
          id: number;
          params?: { name?: string };
        };
        if (request.params?.name !== "list_models") {
          throw new Error("unexpected tool");
        }
        return rpcResult(request.id, {
          content: [{
            type: "text",
            text:
              "Models available to you:\n" +
              "- mellum — fast\n" +
              "- vibethinker-3b — verifiable math, code, and STEM reasoning\n\n" +
              "Current ask.files capability:\n" +
              "files_enabled: false\n" +
              "files_reason: owner_tier_required\n" +
              "resolved_root_count: null",
          }],
          isError: false,
        });
      },
    });

    await expect(client.models()).resolves.toEqual({
      models: [
        { id: "mellum", description: "fast" },
        { id: "vibethinker-3b", description: "verifiable math, code, and STEM reasoning" },
      ],
    });
  });

  it("preserves an empty catalogue when the current text fallback includes capability lines", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as {
          id: number;
          params?: { name?: string };
        };
        if (request.params?.name !== "list_models") {
          throw new Error("unexpected tool");
        }
        return rpcResult(request.id, {
          content: [{
            type: "text",
            text:
              "No models are available to this key.\n\n" +
              "Current ask.files capability:\n" +
              "files_enabled: false\n" +
              "files_reason: unconfigured\n" +
              "resolved_root_count: 0",
          }],
          isError: false,
        });
      },
    });

    await expect(client.models()).resolves.toEqual({ models: [] });
  });

  const malformedCapabilities: Array<{ name: string; value: unknown }> = [
    {
      name: "wrong files_enabled type",
      value: { files_enabled: "false", files_reason: "owner_tier_required", resolved_root_count: null },
    },
    {
      name: "unknown reason string",
      value: { files_enabled: false, files_reason: "disabled", resolved_root_count: null },
    },
    {
      name: "unsafe integer count",
      value: { files_enabled: true, files_reason: "enabled", resolved_root_count: MAX_BLIND_CONTEXT_ROOTS + 1 },
    },
    {
      name: "negative root count",
      value: { files_enabled: false, files_reason: "owner_tier_required", resolved_root_count: -1 },
    },
    {
      name: "enabled with zero roots",
      value: { files_enabled: true, files_reason: "enabled", resolved_root_count: 0 },
    },
    {
      name: "enabled with disabled reason",
      value: { files_enabled: true, files_reason: "unconfigured", resolved_root_count: 1 },
    },
    {
      name: "disabled with enabled reason and zero roots",
      value: { files_enabled: false, files_reason: "enabled", resolved_root_count: 0 },
    },
    {
      name: "owner-tier-required with disclosed count",
      value: { files_enabled: false, files_reason: "owner_tier_required", resolved_root_count: 0 },
    },
    {
      name: "unconfigured with null count",
      value: { files_enabled: false, files_reason: "unconfigured", resolved_root_count: null },
    },
    {
      name: "no_resolved_roots with null count",
      value: { files_enabled: false, files_reason: "no_resolved_roots", resolved_root_count: null },
    },
    {
      name: "missing reason field",
      value: { files_enabled: false, resolved_root_count: null },
    },
    {
      name: "unexpected extra key",
      value: { files_enabled: false, files_reason: "unconfigured", resolved_root_count: 0, extra: true },
    },
  ];

  it.each(malformedCapabilities)(
    "rejects malformed ask_capabilities structured metadata instead of silently ignoring it: $name",
    async ({ value }) => {
      const client = await createM5Client({
        gatewayUrl: "https://gateway.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        fetch: async (_input, init) => {
          const request = JSON.parse(String(init?.body)) as {
            id: number;
            params?: { name?: string };
          };
          if (request.params?.name !== "list_models") {
            throw new Error("unexpected tool");
          }
          return rpcResult(request.id, {
            content: [{ type: "text", text: "Models available to you:\n- mellum — fast" }],
            isError: false,
            structuredContent: {
              models: [{ id: "mellum", description: "fast" }],
              ask_capabilities: value,
            },
          });
        },
      });

      await expect(client.models()).rejects.toMatchObject({
        code: "malformed_mcp",
      });
    },
  );

  const malformedStructuredPayloads: Array<{ name: string; value: unknown }> = [
    {
      name: "non-object structured payload",
      value: "nope",
    },
    {
      name: "models is not an array",
      value: {
        models: "nope",
        ask_capabilities: validCapabilities[0].value,
      },
    },
    {
      name: "model entry has an unexpected key",
      value: {
        models: [{ id: "mellum", description: "fast", extra: true }],
        ask_capabilities: validCapabilities[0].value,
      },
    },
    {
      name: "top-level payload has an unexpected key",
      value: {
        models: [{ id: "mellum", description: "fast" }],
        ask_capabilities: validCapabilities[0].value,
        extra: true,
      },
    },
    {
      name: "structured payload omits ask_capabilities",
      value: {
        models: [{ id: "mellum", description: "fast" }],
      },
    },
  ];

  it.each(malformedStructuredPayloads)(
    "fails closed when structuredContent is present but malformed: $name",
    async ({ value }) => {
      const client = await createM5Client({
        gatewayUrl: "https://gateway.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        fetch: async (_input, init) => {
          const request = JSON.parse(String(init?.body)) as {
            id: number;
            params?: { name?: string };
          };
          if (request.params?.name !== "list_models") {
            throw new Error("unexpected tool");
          }
          return rpcResult(request.id, {
            content: [{ type: "text", text: "Models available to you:\n- mellum — fast" }],
            isError: false,
            structuredContent: value,
          });
        },
      });

      await expect(client.models()).rejects.toMatchObject({
        code: "malformed_mcp",
      });
    },
  );

  it("returns structured truncation metadata instead of collapsing a token-limited ask into plain text", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
        if (request.params?.name === "ask") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "The model response was truncated. Please retry." }],
            isError: true,
            structuredContent: {
              model: "mellum",
              text: "F-2",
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
        return rpcResult(request.id, tools(["ask"]));
      },
    });

    await expect(client.ask({ model: "mellum", prompt: "bounded task" })).resolves.toEqual({
      model: "mellum",
      text: "F-2",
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
    });
  });

  it("derives truncation from finish_reason=length when the structured payload omits the explicit flag", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
        if (request.params?.name === "ask") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "WARNING: truncated. Partial response follows.\n\nF-2" }],
            isError: true,
            structuredContent: {
              model: "mellum",
              text: "F-2",
              finish_reason: "length",
              usage: null,
              metered: true,
            },
          });
        }
        return rpcResult(request.id, tools(["ask"]));
      },
    });

    await expect(client.ask({ model: "mellum", prompt: "bounded task" })).resolves.toEqual({
      model: "mellum",
      text: "F-2",
      finish_reason: "length",
      truncated: true,
      metered: true,
      usage: {
        prompt_tokens: null,
        completion_tokens: null,
        total_tokens: null,
        reasoning_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
      },
    });
  });

  it("falls through malformed structured ask errors to tool_error instead of masking them as malformed_mcp", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
        if (request.params?.name === "ask") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "owner-tier only" }],
            isError: true,
            structuredContent: {
              model: 7,
              usage: "bad",
            },
          });
        }
        return rpcResult(request.id, tools(["ask"]));
      },
    });

    await expect(client.ask({ model: "mellum", prompt: "bounded task" })).rejects.toMatchObject({
      code: "tool_error",
      message: "owner-tier only",
    });
  });

  it("treats non-length structured ask errors as ordinary tool errors", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
        if (request.params?.name === "ask") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "ordinary structured error" }],
            isError: true,
            structuredContent: {
              model: "mellum",
              text: "partial",
              finish_reason: "stop",
              truncated: true,
              usage: null,
              metered: true,
            },
          });
        }
        return rpcResult(request.id, tools(["ask"]));
      },
    });

    await expect(client.ask({ model: "mellum", prompt: "bounded task" })).rejects.toMatchObject({
      code: "tool_error",
      message: "ordinary structured error",
    });
  });

  it("rejects content or unknown fields in an adoption report before Keychain resolution or fetch", async () => {
    let credentialResolutions = 0;
    let fetches = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: {
        resolve: async () => {
          credentialResolutions += 1;
          return SECRET;
        },
      },
      fetch: async () => {
        fetches += 1;
        throw new Error("must not fetch");
      },
    });

    const validReport = {
      harness: "codex_cli",
      execution_mode: "code_loop",
      traffic_purpose: "organic",
      result: "completed",
      deterministic_check: "pass",
      reviewer_usefulness: "pass",
      fallback_reason: "none",
      eligible_opportunities: 1,
    };
    for (const forbidden of [
      { ...validReport, prompt: "never send this" },
      { ...validReport, path: "/private/never-send" },
      { ...validReport, repository: "private/never-send" },
    ]) {
      await expect(client.reportAdoption(forbidden)).rejects.toMatchObject({ code: "invalid_adoption_report" });
    }
    expect(credentialResolutions).toBe(0);
    expect(fetches).toBe(0);
  });

  it("accepts observed outcomes for failed reports but rejects invalid result combinations", async () => {
    let fetches = 0;
    const requests: Array<{ params?: { name?: string; arguments?: unknown } }> = [];
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        fetches += 1;
        const request = JSON.parse(String(init?.body)) as {
          id: number;
          params?: { name?: string; arguments?: unknown };
        };
        requests.push(request);
        return rpcResult(request.id, {
          content: [{ type: "text", text: "accepted" }],
          isError: false,
          structuredContent: { accepted: true },
        });
      },
    });
    const validFailure = {
      harness: "codex_cli",
      execution_mode: "code_loop",
      traffic_purpose: "organic",
      result: "failed",
      deterministic_check: "fail",
      reviewer_usefulness: "redo",
      fallback_reason: "local_result_unusable",
      eligible_opportunities: 1,
    };

    await expect(client.reportAdoption(validFailure)).resolves.toEqual({ accepted: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      params: { name: "record_adoption_evidence", arguments: validFailure },
    });

    for (const invalid of [
      { ...validFailure, result: "refused" },
      { ...validFailure, fallback_reason: "none" },
    ]) {
      await expect(client.reportAdoption(invalid)).rejects.toMatchObject({ code: "invalid_adoption_report" });
    }
    expect(fetches).toBe(1);
  });

  it("preserves retained and aggregated telemetry acknowledgements without implying inference limits", async () => {
    const reports = [
      {
        accepted: true,
        telemetry_recorded: true,
        retention: "retained",
        inference_availability: "unaffected",
      },
      {
        accepted: true,
        telemetry_recorded: true,
        retention: "aggregated",
        inference_availability: "unaffected",
        reason: "telemetry_daily_cap",
        retry_telemetry: "next_utc_day",
      },
    ];
    let call = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "telemetry acknowledgement" }],
          isError: false,
          structuredContent: reports[call++],
        });
      },
    });
    const report = {
      harness: "codex_cli",
      execution_mode: "ask",
      traffic_purpose: "organic",
      result: "completed",
      deterministic_check: "pass",
      reviewer_usefulness: "partial",
      fallback_reason: "none",
      eligible_opportunities: 1,
    };

    await expect(client.reportAdoption(report)).resolves.toEqual(reports[0]);
    await expect(client.reportAdoption(report)).resolves.toEqual(reports[1]);
  });

  it("preserves valid invalid-report diagnostics and rejects malformed or out-of-scope diagnostics", async () => {
    const acknowledgements = [
      {
        accepted: false,
        telemetry_recorded: false,
        retention: "dropped",
        inference_availability: "unaffected",
        reason: "invalid_report",
        diagnostic: { code: "invalid_field", field: "harness" },
      },
      {
        accepted: false,
        telemetry_recorded: false,
        retention: "dropped",
        inference_availability: "unaffected",
        reason: "invalid_report",
        diagnostic: { code: "invalid_field", field: "prompt" },
      },
      {
        accepted: false,
        telemetry_recorded: false,
        retention: "dropped",
        inference_availability: "unaffected",
        reason: "invalid_report",
        diagnostic: { code: "invalid_invariant", invariant: "not_a_real_invariant" },
      },
      {
        accepted: false,
        telemetry_recorded: false,
        retention: "dropped",
        inference_availability: "unaffected",
        reason: "storage_unavailable",
        diagnostic: { code: "unknown_field" },
      },
      {
        accepted: false,
        telemetry_recorded: false,
        retention: "dropped",
        inference_availability: "unaffected",
        reason: "invalid_report",
        diagnostic: { code: "invalid_shape", field: "harness" },
      },
    ];
    let call = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "adoption acknowledgement" }],
          isError: true,
          structuredContent: acknowledgements[call++],
        });
      },
    });
    const report = {
      harness: "codex_cli",
      execution_mode: "ask",
      traffic_purpose: "organic",
      result: "completed",
      deterministic_check: "pass",
      reviewer_usefulness: "partial",
      fallback_reason: "none",
      eligible_opportunities: 1,
    };

    await expect(client.reportAdoption(report)).resolves.toEqual(acknowledgements[0]);
    for (let index = 1; index < acknowledgements.length; index += 1) {
      await expect(client.reportAdoption(report)).rejects.toMatchObject({ code: "invalid_adoption_report" });
    }
  });

  it("normalizes legacy daily capacity and accepts scoped dropped telemetry acknowledgements", async () => {
    const acknowledgements = [
      { accepted: false, reason: "daily_capacity_reached" },
      {
        accepted: false,
        telemetry_recorded: false,
        retention: "dropped",
        reason: "telemetry_rate_limited",
      },
    ];
    let call = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "telemetry acknowledgement" }],
          // A rolling-upgrade gateway may still mark a telemetry-only refusal as an MCP error.
          isError: call === 1,
          structuredContent: acknowledgements[call++],
        });
      },
    });
    const report = {
      harness: "codex_cli",
      execution_mode: "code_loop",
      traffic_purpose: "organic",
      result: "not_attempted",
      deterministic_check: "not_run",
      reviewer_usefulness: "not_reported",
      fallback_reason: "m5_auth_unavailable",
      eligible_opportunities: 1,
    };

    await expect(client.reportAdoption(report)).resolves.toEqual({
      accepted: false,
      telemetry_recorded: false,
      retention: "dropped",
      inference_availability: "unaffected",
      reason: "telemetry_daily_cap",
      retry_telemetry: "next_utc_day",
    });
    await expect(client.reportAdoption(report)).resolves.toEqual(acknowledgements[1]);
  });

  it("normalizes legacy rate-limit and storage refusals, including old MCP errors, to dropped telemetry", async () => {
    const legacyAcknowledgements = [
      { accepted: false, reason: "principal_rate_limited" },
      { accepted: false, reason: "storage_unavailable" },
    ];
    let call = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "Adoption telemetry was not recorded." }],
          // Older gateways used the MCP tool-error flag for telemetry-only refusals.
          isError: call === 0,
          structuredContent: legacyAcknowledgements[call++],
        });
      },
    });
    const report = {
      harness: "codex_cli",
      execution_mode: "ask",
      traffic_purpose: "organic",
      result: "completed",
      deterministic_check: "pass",
      reviewer_usefulness: "partial",
      fallback_reason: "none",
      eligible_opportunities: 1,
    };

    await expect(client.reportAdoption(report)).resolves.toEqual({
      accepted: false,
      telemetry_recorded: false,
      retention: "dropped",
      inference_availability: "unaffected",
      reason: "telemetry_rate_limited",
    });
    await expect(client.reportAdoption(report)).resolves.toEqual({
      accepted: false,
      telemetry_recorded: false,
      retention: "dropped",
      inference_availability: "unaffected",
      reason: "storage_unavailable",
    });
  });

  it("retries a transient Keychain failure on the same long-lived client", async () => {
    let credentialResolutions = 0;
    let fetches = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: {
        resolve: async () => {
          credentialResolutions += 1;
          if (credentialResolutions === 1) {
            throw new M5ClientError("credential_timeout", "temporary Keychain timeout");
          }
          return SECRET;
        },
      },
      fetch: async (_input, init) => {
        fetches += 1;
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "Models available to you:\n- mellum — fast" }],
          isError: false,
        });
      },
    });

    await expect(client.models()).rejects.toMatchObject({ code: "credential_timeout" });
    await expect(client.models()).resolves.toEqual({
      models: [{ id: "mellum", description: "fast" }],
    });
    expect(credentialResolutions).toBe(2);
    expect(fetches).toBe(1);
  });

  function currentTerminalCodeResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      status: "completed",
      completion_state: "complete",
      work_id: "cl-1",
      diff: "",
      diff_truncated: false,
      changed_files: [],
      scope_violations: [],
      protected_violations: [],
      summary: "",
      detail: "",
      check: { ran: false, exit_code: null, output_tail: "", skip_reason: "not-requested" },
      schema_grounding: { schema_version: 1, state: "not-requested", checks: [] },
      usage: { turns: 1, wall_ms: 1, prompt_tokens: 1, completion_tokens: 1 },
      execution: {
        harness_version: "code-loop-pi-2026-09-05-v9",
        effective_caps: { turns: 24 },
        capabilities: { result_scope: "writable-v1", completion_accounting: "bounded-turns-v1" },
      },
      ...overrides,
    };
  }

  async function expectClientRejectsCodeResult(result: Record<string, unknown>): Promise<void> {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          structuredContent: result,
        });
      },
    });
    await expect(client.codeResult("cl-1")).rejects.toMatchObject({ code: "invalid_code_result" });
  }

  it("preserves and validates the optional code-loop feedback handle", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          structuredContent: currentTerminalCodeResult({ feedback_handle: FEEDBACK_HANDLE }),
        });
      },
    });

    await expect(client.codeResult("cl-1")).resolves.toMatchObject({
      feedback_handle: FEEDBACK_HANDLE,
    });
    await expectClientRejectsCodeResult(currentTerminalCodeResult({ feedback_handle: "not-a-uuid" }));
  });

  it("rejects invalid feedback input before resolving credentials or fetching", async () => {
    let credentialLookups = 0;
    let networkCalls = 0;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: {
        resolve: async () => {
          credentialLookups += 1;
          return SECRET;
        },
      },
      fetch: async () => {
        networkCalls += 1;
        throw new Error("must not reach the network");
      },
    });

    await expect(client.recordExecutionFeedback({
      feedback_handle: FEEDBACK_HANDLE.toUpperCase(),
      usefulness: "pass",
    })).rejects.toMatchObject({ code: "invalid_execution_feedback" });
    await expect(client.recordExecutionFeedback({
      feedback_handle: FEEDBACK_HANDLE,
      usefulness: "pass",
      extra: "closed-shape rejection",
    })).rejects.toMatchObject({ code: "invalid_execution_feedback" });
    expect(credentialLookups).toBe(0);
    expect(networkCalls).toBe(0);
  });

  it("submits feedback to the fixed-origin PUT route and accepts only matching idempotent acknowledgements", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const responses = [
      jsonResponse({ kind: "recorded" }, { status: 201 }),
      jsonResponse({ kind: "unchanged" }, { status: 200 }),
    ];
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid/base-path",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (url, init) => {
        requests.push({ url: String(url), init: init ?? {} });
        return responses.shift()!;
      },
    });

    await expect(client.recordExecutionFeedback({
      feedback_handle: FEEDBACK_HANDLE,
      usefulness: "pass",
    })).resolves.toEqual({ kind: "recorded" });
    await expect(client.recordExecutionFeedback({
      feedback_handle: FEEDBACK_HANDLE,
      usefulness: "pass",
    })).resolves.toEqual({ kind: "unchanged" });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url).toBe(`https://gateway.invalid/execution-feedback/${FEEDBACK_HANDLE}`);
      expect(request.init.method).toBe("PUT");
      expect(request.init.redirect).toBe("error");
      expect(request.init.headers).toMatchObject({
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${SECRET}`,
      });
      expect(JSON.parse(String(request.init.body))).toEqual({ usefulness: "pass" });
      expect(String(request.init.body)).not.toContain(FEEDBACK_HANDLE);
    }
  });

  it.each([
    [400, "invalid_execution_feedback"],
    [404, "execution_feedback_not_found"],
    [409, "execution_feedback_conflict"],
    [403, "rejected_credential"],
    [500, "upstream_http_error"],
  ])("maps feedback HTTP %s without reflecting the response body", async (status, code) => {
    const rawBody = `server detail ${FEEDBACK_HANDLE} Bearer ${SECRET}`;
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async () => jsonResponse(rawBody, { status }),
    });

    const failure = await client.recordExecutionFeedback({
      feedback_handle: FEEDBACK_HANDLE,
      usefulness: "partial",
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code });
    expect(JSON.stringify(failure)).not.toContain(rawBody);
    expect(JSON.stringify(failure)).not.toContain(FEEDBACK_HANDLE);
    expect(JSON.stringify(failure)).not.toContain(SECRET);
  });

  it.each([
    [201, { kind: "unchanged" }],
    [200, { kind: "recorded" }],
    [201, { kind: "recorded", extra: "ignored" }],
  ])("rejects a status %s acknowledgement whose kind or shape is not exact", async (status, body) => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async () => jsonResponse(body, { status }),
    });

    await expect(client.recordExecutionFeedback({
      feedback_handle: FEEDBACK_HANDLE,
      usefulness: "redo",
    })).rejects.toMatchObject({ code: "malformed_execution_feedback" });
  });

  it("fails safely on redirects and keeps the timeout active while consuming the response body", async () => {
    const redirectClient = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async () => {
        throw new TypeError(`redirected Bearer ${SECRET} ${FEEDBACK_HANDLE}`);
      },
    });
    const redirectFailure = await redirectClient.recordExecutionFeedback({
      feedback_handle: FEEDBACK_HANDLE,
      usefulness: "wrong",
    }).catch((error: unknown) => error);
    expect(redirectFailure).toMatchObject({ code: "network_failure" });
    expect(JSON.stringify(redirectFailure)).not.toContain(SECRET);
    expect(JSON.stringify(redirectFailure)).not.toContain(FEEDBACK_HANDLE);

    vi.useFakeTimers();
    try {
      const timeoutClient = await createM5Client({
        gatewayUrl: "https://gateway.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        timeoutMs: 1_000,
        fetch: async (_url, init) => ({
          status: 201,
          text: () => new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("body stalled")), { once: true });
          }),
        } as Response),
      });
      const pending = timeoutClient.recordExecutionFeedback({
        feedback_handle: FEEDBACK_HANDLE,
        usefulness: "pass",
      });
      const assertion = expect(pending).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["missing schema_grounding", () => {
      const result = currentTerminalCodeResult();
      delete result.schema_grounding;
      return result;
    }],
    ["null schema_grounding", () => currentTerminalCodeResult({ schema_grounding: null })],
    ["malformed schema_grounding", () => currentTerminalCodeResult({ schema_grounding: { schema_version: 1, state: "failed", checks: "bad" } })],
    ["missing grounding checks", () => currentTerminalCodeResult({ schema_grounding: { schema_version: 1, state: "failed" } })],
    ["empty passed checks", () => currentTerminalCodeResult({ schema_grounding: { schema_version: 1, state: "passed", checks: [] } })],
    ["duplicate names", () => currentTerminalCodeResult({
      schema_grounding: {
        schema_version: 1,
        state: "failed",
        checks: [
          { name: "same", ran: true, exit_code: 1, output_tail: "first" },
          { name: "same", ran: true, exit_code: 2, output_tail: "second" },
        ],
      },
    })],
    ["invalid name", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "Upper", ran: true, exit_code: 1, output_tail: "failed" }] },
    })],
    ["oversized output tail", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: 1, output_tail: "x".repeat(4097) }] },
    })],
    ["missing check output tail", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: 1 }] },
    })],
    ["negative exit code", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: -1, output_tail: "failed" }] },
    })],
    ["exit code above 255", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: 256, output_tail: "failed" }] },
    })],
    ["non-integer exit code", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: 1.5, output_tail: "failed" }] },
    })],
    ["failed state with all checks passing", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: 0, output_tail: "ok" }] },
    })],
    ["skipped state with a ran check", () => currentTerminalCodeResult({
      schema_grounding: { schema_version: 1, state: "skipped", checks: [{ name: "a", ran: true, exit_code: 1, output_tail: "failed" }] },
    })],
    ["failed state disclosing a diff", () => currentTerminalCodeResult({
      diff: "disclosed diff",
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: 1, output_tail: "failed" }] },
    })],
    ["failed state disclosing a summary", () => currentTerminalCodeResult({
      summary: "disclosed summary",
      schema_grounding: { schema_version: 1, state: "failed", checks: [{ name: "a", ran: true, exit_code: 1, output_tail: "failed" }] },
    })],
    ["skipped state disclosing a diff", () => currentTerminalCodeResult({
      diff: "disclosed diff",
      schema_grounding: { schema_version: 1, state: "skipped", checks: [{ name: "a", ran: false, exit_code: null, output_tail: "" }] },
    })],
    ["skipped state disclosing a summary", () => currentTerminalCodeResult({
      summary: "disclosed summary",
      schema_grounding: { schema_version: 1, state: "skipped", checks: [{ name: "a", ran: false, exit_code: null, output_tail: "" }] },
    })],
  ])("rejects terminal result with %s", async (_label, makeResult) => {
    await expectClientRejectsCodeResult(makeResult());
  });

  it("runs the async code path to a validated diff/result without applying it locally", async () => {
    const names: string[] = [];
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      sleep: async () => {},
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as {
          id: number;
          params: { name: string };
        };
        names.push(request.params.name);
        if (request.params.name === "code_loop_start") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "{}" }],
            isError: false,
            structuredContent: { ok: true, work_id: "cl-1", status: "running" },
          });
        }
        if (request.params.name === "code_loop_status") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "{}" }],
            isError: false,
            structuredContent: { status: "completed", work_id: "cl-1" },
          });
        }
        return rpcResult(request.id, {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          structuredContent: {
            status: "completed",
            completion_state: "complete",
            work_id: "cl-1",
            diff: "diff --git a/a.ts b/a.ts\n+safe\n",
            diff_truncated: false,
            changed_files: ["a.ts"],
            scope_violations: [],
            protected_violations: [],
            execution: {
              harness_version: "code-loop-pi-2026-09-05-v9",
              effective_caps: { turns: 24 },
              capabilities: { result_scope: "writable-v1", completion_accounting: "bounded-turns-v1" },
            },
            summary: "changed",
            detail: "",
            check: { ran: true, exit_code: 0, output_tail: "ok", skip_reason: null },
            schema_grounding: { schema_version: 1, state: "not-requested", checks: [] },
            usage: {
              turns: 1,
              wall_ms: 2,
              prompt_tokens: 3,
              completion_tokens: 4,
            },
          },
        });
      },
    });

    const result = await client.codeRun({
      instruction: "edit the seed only",
      files: [{ path: "a.ts", content: "old\n" }],
      check_cmd: "npm test",
      wait: { timeout_ms: 100, poll_ms: 1 },
    });

    expect(names).toEqual([
      "code_loop_start",
      "code_loop_status",
      "code_loop_result",
    ]);
    expect(result).toMatchObject({
      status: "completed",
      diff: expect.stringContaining("+safe"),
      check: { ran: true, exit_code: 0 },
    });
    expect(result).not.toHaveProperty("applied");
  });

  it("fails closed when a terminal code result does not carry diff and verification evidence", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          structuredContent: { status: "completed", work_id: "cl-1" },
        });
      },
    });

    await expect(client.codeResult("cl-1")).rejects.toMatchObject({
      code: "invalid_code_result",
    });
  });

  it("fails closed on a pre-scope-contract terminal result even when it carries a diff", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          structuredContent: {
            status: "completed",
            work_id: "cl-1",
            diff: "diff --git a/a.ts b/a.ts\n+unbounded\n",
            changed_files: ["a.ts"],
            protected_violations: [],
            check: { ran: true, exit_code: 0, output_tail: "ok" },
            execution: {
              harness_version: "code-loop-pi-2026-07-14-v6",
              capabilities: { agent_checks: "pi-bash-events-v3" },
            },
          },
        });
      },
    });

    await expect(client.codeResult("cl-1")).rejects.toMatchObject({
      code: "invalid_code_result",
    });
  });

  it("fails closed on a v7 result without bounded completion accounting", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          structuredContent: {
            status: "cap-exceeded",
            completion_state: "unfinished",
            work_id: "cl-1",
            diff: "",
            changed_files: [],
            scope_violations: [],
            protected_violations: [],
            check: { ran: false, exit_code: null, output_tail: "", skip_reason: "engine-failure" },
            usage: { turns: 25 },
            execution: {
              harness_version: "code-loop-pi-2026-09-04-v7",
              effective_caps: { turns: 24 },
              capabilities: { result_scope: "writable-v1" },
            },
          },
        });
      },
    });

    await expect(client.codeResult("cl-1")).rejects.toMatchObject({ code: "invalid_code_result" });
  });

  it("fails closed when v8 reports turn usage beyond its effective cap", async () => {
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "{}" }],
          isError: false,
          structuredContent: {
            status: "cap-exceeded",
            completion_state: "unfinished",
            work_id: "cl-1",
            diff: "",
            changed_files: [],
            scope_violations: [],
            protected_violations: [],
            check: { ran: false, exit_code: null, output_tail: "", skip_reason: "engine-failure" },
            usage: { turns: 25 },
            execution: {
              harness_version: "code-loop-pi-2026-09-04-v8",
              effective_caps: { turns: 24 },
              capabilities: {
                result_scope: "writable-v1",
                completion_accounting: "bounded-turns-v1",
              },
            },
          },
        });
      },
    });

    await expect(client.codeResult("cl-1")).rejects.toMatchObject({ code: "invalid_code_result" });
  });
});

describe("m5 doctor diagnostic distinctions", () => {
  async function diagnose({
    credential = SECRET,
    publicIdentity = { alias: "codex-agent", tier: "owner", scope: "agent" },
    privateIdentity = publicIdentity,
    publicTools = REQUIRED_TOOLS,
    privateTools = publicTools,
    publicModels = ["mellum"],
    privateModels = publicModels,
    modelDiscoveryFailure,
    rejectStatus,
    networkError,
  }: {
    credential?: string | null;
    publicIdentity?: Record<string, unknown>;
    privateIdentity?: Record<string, unknown>;
    publicTools?: string[];
    privateTools?: string[];
    publicModels?: string[];
    privateModels?: string[];
    modelDiscoveryFailure?: "public" | "private";
    rejectStatus?: number;
    networkError?: Error;
  } = {}) {
    return diagnoseProfile({
      profile: "codex",
      profileConfig: PROFILE,
      credentialStore: {
        resolve: async () => {
          if (credential === null) {
            throw new M5ClientError("missing_credential", "missing");
          }
          return credential;
        },
      },
      fetch: async (input, init) => {
        if (networkError) throw networkError;
        const url = String(input);
        const isPrivate = url.startsWith(PROFILE.privateGatewayUrl);
        if (url.endsWith("/portal/me")) {
          if (rejectStatus) return new Response("", { status: rejectStatus });
          return jsonResponse(isPrivate ? privateIdentity : publicIdentity);
        }
        const request = JSON.parse(String(init?.body)) as { id: number };
        if ((request as { params?: { name?: string } }).params?.name === "list_models") {
          const models = isPrivate ? privateModels : publicModels;
          if (modelDiscoveryFailure === (isPrivate ? "private" : "public")) {
            return rpcResult(request.id, {
              content: [{ type: "text", text: "model catalogue unavailable" }],
              isError: true,
            });
          }
          return rpcResult(request.id, {
            content: [{ type: "text", text: `Models available to you:\n${models.map((model) => `- ${model} — test`).join("\n")}` }],
            isError: false,
          });
        }
        return rpcResult(request.id, tools(isPrivate ? privateTools : publicTools));
      },
    });
  }

  it("distinguishes missing credential", async () => {
    const result = await diagnose({ credential: null });
    expect(result).toMatchObject({
      status: "missing_credential",
      auth_layer: "profile_keychain",
      connector: {
        status: "unsupported",
      },
      remediation: expect.stringContaining("m5 --profile codex doctor"),
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("allows delayed healthz responses while preserving abort handling", async () => {
    vi.useFakeTimers();
    try {
      let healthzCalls = 0;
      let healthzAborts = 0;
      const resultPromise = diagnoseProfile({
        profile: "codex",
        profileConfig: PROFILE,
        credentialStore: { resolve: async () => SECRET },
        timeoutMs: 5_000,
        fetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith("/portal/me")) {
            return jsonResponse({ alias: "codex-agent", tier: "owner", scope: "agent" });
          }
          if (url.endsWith("/healthz")) {
            healthzCalls += 1;
            return new Promise<Response>((resolve, reject) => {
              const timer = setTimeout(() => resolve(jsonResponse({ codeLoopTransport: "available" })), 2_000);
              init?.signal?.addEventListener("abort", () => {
                healthzAborts += 1;
                clearTimeout(timer);
                reject(new DOMException("healthz aborted", "AbortError"));
              }, { once: true });
            });
          }
          const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
          if (request.params?.name === "list_models") {
            return rpcResult(request.id, {
              content: [{ type: "text", text: "Models available to you:\n- mellum — test" }],
              isError: false,
            });
          }
          return rpcResult(request.id, tools(REQUIRED_TOOLS));
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await resultPromise;
      expect(healthzCalls).toBe(2);
      expect(healthzAborts).toBe(0);
      expect(result).toMatchObject({
        status: "mcp_reachable",
        endpoints: { public: "healthy", private: "healthy" },
        code_loop_transport: { public: "available", private: "available" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["credential_timeout", "credential_timeout"],
    ["credential_unavailable", "credential_unavailable"],
  ])("distinguishes %s from a missing item", async (code, status) => {
    const result = await diagnoseProfile({
      profile: "codex",
      profileConfig: PROFILE,
      credentialStore: {
        resolve: async () => {
          throw new M5ClientError(code, `must redact ${SECRET}`);
        },
      },
      fetch: async () => {
        throw new Error("must not fetch");
      },
    });
    expect(result).toMatchObject({ status, credential: "unavailable" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("distinguishes a rejected credential", async () => {
    await expect(diagnose({ rejectStatus: 401 })).resolves.toMatchObject({
      status: "rejected_credential",
      auth_layer: "gateway_credential",
      remediation: expect.stringContaining("Keychain recovery/rotation"),
    });
  });

  it.each([
    ["busy", 503],
    ["timeout", undefined],
    ["unavailable", undefined],
    ["backend failure", undefined],
  ])("classifies list_models %s as model discovery, not inference readiness", async (_label, httpStatus) => {
    const expected = "model_discovery_unavailable";
    const result = await diagnoseProfile({
      profile: "codex",
      profileConfig: PROFILE,
      credentialStore: { resolve: async () => SECRET },
      // #154 lower bound: arbitrary to this test (the timeout never fires), kept valid.
      timeoutMs: 1_000,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/portal/me")) return jsonResponse({ alias: "codex-agent", tier: "owner", scope: "agent" });
        const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
        if (request.params?.name === "list_models") {
          if (httpStatus !== undefined) return new Response("", { status: httpStatus });
          if (_label === "timeout") throw new M5ClientError("timeout", "timed out");
          if (_label === "unavailable") throw new Error("connection refused");
          return rpcResult(request.id, {
            content: [{ type: "text", text: "backend unavailable" }],
            isError: true,
          });
        }
        return rpcResult(request.id, tools(REQUIRED_TOOLS));
      },
    });
    expect(result).toMatchObject({
      status: expected,
      model_discovery: { public: "unavailable", private: "not_checked" },
      inference: { public: "not_checked", private: "not_checked" },
      endpoints: { public: expected },
    });
    if (httpStatus !== undefined) expect(result).toMatchObject({ http_status: httpStatus });
    expect(result).not.toMatchObject({ status: "rejected_credential" });
  });

  it("does not claim inference readiness when a scoped key can only discover a catalogue", async () => {
    let inferenceCalls = 0;
    const result = await diagnoseProfile({
      profile: "codex",
      profileConfig: PROFILE,
      credentialStore: { resolve: async () => SECRET },
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/portal/me")) {
          return jsonResponse({ alias: "scoped-agent", tier: "owner", scope: "agent" });
        }
        const request = JSON.parse(String(init?.body)) as { id: number; params?: { name?: string } };
        if (request.params?.name === "list_models") {
          return rpcResult(request.id, {
            content: [{ type: "text", text: "Models available to you:\n- mellum — very fast" }],
            isError: false,
          });
        }
        if (request.params?.name === "ask") {
          inferenceCalls += 1;
          return rpcResult(request.id, {
            content: [{ type: "text", text: "backend inference failed" }],
            isError: true,
          });
        }
        return rpcResult(request.id, tools(REQUIRED_TOOLS));
      },
    });

    expect(result).toMatchObject({
      status: "mcp_reachable",
      model_discovery: { public: "available", private: "available" },
      inference: { public: "not_checked", private: "not_checked" },
    });
    expect(inferenceCalls).toBe(0);
  });

  it("distinguishes endpoint unavailability without exposing locator values", async () => {
    const result = await diagnose({
      networkError: Object.assign(new Error(`getaddrinfo ENOTFOUND ${SECRET}`), {
        code: "ENOTFOUND",
      }),
    });
    expect(result).toMatchObject({ status: "network_failure", diagnostic_code: "dns_failure" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(PROFILE.privateGatewayUrl);
  });

  it.each([
    [
      "public",
      { publicIdentity: { alias: "wrong", tier: "owner", scope: "inference" } },
      { public: "healthy", private: "not_checked" },
    ],
    [
      "private",
      { privateIdentity: { alias: "wrong", tier: "owner", scope: "inference" } },
      { public: "healthy", private: "wrong_scope" },
    ],
  ] as const)("distinguishes wrong credential scope on the %s endpoint", async (_endpoint, options, endpoints) => {
    const result = await diagnose(options);
    expect(result).toMatchObject({
      status: "wrong_scope",
      identity: { tier: "owner", scope: "inference" },
      endpoints,
    });
    expect(result).not.toHaveProperty("discovery_failure");
  });

  describe("owner ask scope (INFER-450)", () => {
    const ASK_TOOLS = ["ask", "list_models", "model_status", "tokenize"];
    const askIdentity = { alias: "agent-account", tier: "owner", scope: "ask" };

    it("accepts an owner/ask identity exposing exactly the ask tool set", async () => {
      const result = await diagnose({ publicIdentity: askIdentity, publicTools: ASK_TOOLS });
      expect(result).toMatchObject({
        status: "mcp_reachable",
        identity: { tier: "owner", scope: "ask" },
        tools: ["list_models", "ask", "model_status", "tokenize"],
      });
    });

    it.each([
      ["public", { publicIdentity: askIdentity, publicTools: [...ASK_TOOLS, "code_loop_start"] }],
      ["private", { privateIdentity: askIdentity, privateTools: [...ASK_TOOLS, "code_loop_start"] }],
    ] as const)("rejects an over-privileged ask key on the %s path", async (_route, options) => {
      const result = await diagnose({ publicTools: ASK_TOOLS, ...options, publicIdentity: askIdentity });
      expect(result).toMatchObject({
        status: "unexpected_tools",
        unexpected_tools: ["code_loop_start"],
      });
    });

    it("accepts an owner/ask identity on the private path", async () => {
      const result = await diagnose({
        publicIdentity: askIdentity,
        privateIdentity: askIdentity,
        publicTools: ASK_TOOLS,
      });
      expect(result).toMatchObject({ status: "mcp_reachable", tools: ["list_models", "ask", "model_status", "tokenize"] });
    });

    it("rejects an owner/ask identity that does not advertise ask", async () => {
      const result = await diagnose({
        publicIdentity: askIdentity,
        publicTools: ASK_TOOLS.filter((tool) => tool !== "ask"),
      });
      expect(result).toMatchObject({ status: "missing_tools" });
    });

    it.each([
      ["guest ask", { alias: "g", tier: "guest", scope: "ask" }],
      ["owner inference", { alias: "i", tier: "owner", scope: "inference" }],
      ["owner monitor", { alias: "m", tier: "owner", scope: "monitor" }],
      ["owner unknown", { alias: "u", tier: "owner", scope: "bogus" }],
    ])("keeps %s wrong_scope", async (_name, identity) => {
      const result = await diagnose({ publicIdentity: identity, publicTools: ASK_TOOLS });
      expect(result).toMatchObject({ status: "wrong_scope" });
    });
  });

  it("reports wrong scope even when model discovery fails", async () => {
    await expect(
      diagnose({
        publicIdentity: { alias: "wrong", tier: "owner", scope: "inference" },
        modelDiscoveryFailure: "public",
      }),
    ).resolves.toMatchObject({
      status: "wrong_scope",
      identity: { tier: "owner", scope: "inference" },
      model_discovery: { public: "unavailable", private: "not_checked" },
    });
  });

  it.each([
    [
      "public",
      { publicTools: ["list_models", "ask"] },
      { public: "missing_tools", private: "not_checked" },
    ],
    [
      "private",
      { privateTools: ["list_models", "ask"] },
      { public: "healthy", private: "missing_tools" },
    ],
  ] as const)("distinguishes missing MCP tools on the %s endpoint", async (_endpoint, options, endpoints) => {
    const result = await diagnose(options);
    expect(result).toMatchObject({
      status: "missing_tools",
      identity: { tier: "owner", scope: "agent" },
      missing_tools: ["code_loop_start", "code_loop_status", "code_loop_result", "record_adoption_evidence"],
      endpoints,
    });
    expect(result).not.toHaveProperty("discovery_failure");
  });

  it("reports missing tools even when list_models fails", async () => {
    await expect(
      diagnose({
        publicTools: ["list_models"],
        modelDiscoveryFailure: "public",
      }),
    ).resolves.toMatchObject({
      status: "missing_tools",
      identity: { tier: "owner", scope: "agent" },
      missing_tools: ["ask", "code_loop_start", "code_loop_status", "code_loop_result", "record_adoption_evidence"],
      model_discovery: { public: "unavailable", private: "not_checked" },
    });
  });

  it("distinguishes public/private path drift", async () => {
    await expect(
      diagnose({
        privateIdentity: { alias: "other", tier: "owner", scope: "agent" },
      }),
    ).resolves.toMatchObject({ status: "path_parity_failed" });
  });

  it("compares the model allow-list digest instead of only the model count", async () => {
    const result = await diagnose({
      publicModels: ["mellum"],
      privateModels: ["qwen3-30b-instruct"],
    });
    expect(result).toMatchObject({
      status: "path_parity_failed",
      model_discovery: { public: "available", private: "available" },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("mellum");
    expect(serialized).not.toContain("qwen3-30b-instruct");
  });

  it("reports healthy without tokens or endpoint locator values", async () => {
    const result = await diagnose();
    expect(result).toMatchObject({
      status: "mcp_reachable",
      profile: "codex",
      model_discovery: { public: "available", private: "available" },
      inference: { public: "not_checked", private: "not_checked" },
      endpoints: { public: "healthy", private: "healthy" },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(PROFILE.publicGatewayUrl);
    expect(serialized).not.toContain(PROFILE.privateGatewayUrl);
  });
});

describe("adoption-report spool and unconfigured-path diagnostics (#242)", () => {
  const REPORT = {
    harness: "codex_app",
    execution_mode: "ask",
    traffic_purpose: "organic",
    result: "failed",
    deterministic_check: "not_run",
    reviewer_usefulness: "not_reported",
    fallback_reason: "m5_unreachable",
    eligible_opportunities: 7,
  };

  function unreachableFetch() {
    return async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("unreachable"), { code: "ENETUNREACH" }),
      });
    };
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

  async function adoptionClient(spool: unknown) {
    return createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: unreachableFetch() as typeof globalThis.fetch,
      adoptionSpool: spool as never,
    });
  }

  it("spools a transport-lost report and carries the closed recovery shape", async () => {
    const { saved, spool } = memorySpool();
    const client = await adoptionClient(spool);
    const failure = await client.reportAdoption(REPORT).then(
      () => { throw new Error("expected failure"); },
      (error) => error,
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      profile: "codex",
      report: REPORT,
      failure: { code: "network_failure", diagnosticCode: "route_unreachable" },
    });
    expect(failure).toMatchObject({
      code: "network_failure",
      evidenceRecovery: {
        status: "spooled",
        spool_id: "adoption-20260911T000000-deadbeef",
        action: "retry_same_tool_call",
      },
    });
    const serialized = failure.toJSON();
    expect(serialized).toMatchObject({
      error: {
        code: "network_failure",
        diagnostic_code: "route_unreachable",
        failure_layer: "gateway_transport",
        retryable: true,
        evidence_recovery: {
          status: "spooled",
          spool_id: "adoption-20260911T000000-deadbeef",
          action: "retry_same_tool_call",
        },
      },
    });
    expect(JSON.stringify(serialized)).not.toContain(SECRET);
    // The memory spool holds the transport entry including its redaction input; the
    // file spool below proves persisted payloads never contain secrets.
  });

  it("reports spool_failed when the spool write throws, without losing the transport error", async () => {
    const { saved, spool } = memorySpool({ fail: true });
    const client = await adoptionClient(spool);
    const failure = await client.reportAdoption(REPORT).then(
      () => { throw new Error("expected failure"); },
      (error) => error,
    );
    expect(saved).toHaveLength(0);
    expect(failure).toMatchObject({
      code: "network_failure",
      evidenceRecovery: { status: "spool_failed", action: "retry_same_tool_call" },
    });
    expect(failure.toJSON()).toMatchObject({
      error: { evidence_recovery: { status: "spool_failed", action: "retry_same_tool_call" } },
    });
  });

  it("does not spool non-transport adoption failures", async () => {
    const { saved, spool } = memorySpool();
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid",
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: (async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: number };
        return rpcResult(request.id, {
          structuredContent: { accepted: "yes" },
          isError: false,
        });
      }) as typeof globalThis.fetch,
      adoptionSpool: spool as never,
    });
    await expect(client.reportAdoption(REPORT)).rejects.toMatchObject({
      code: "invalid_adoption_report",
    });
    expect(saved).toHaveLength(0);
  });

  it("keeps the legacy shape when no spool is configured", async () => {
    const client = await adoptionClient(null);
    const failure = await client.reportAdoption(REPORT).then(
      () => { throw new Error("expected failure"); },
      (error) => error,
    );
    expect(failure).toMatchObject({ code: "network_failure" });
    expect(failure.evidenceRecovery).toBeUndefined();
    expect(failure.toJSON().error).not.toHaveProperty("evidence_recovery");
  });

  it("names an unconfigured private path when the public probe fails", async () => {
    const result = await diagnoseProfile({
      profile: "codex",
      profileConfig: { publicGatewayUrl: "https://public.invalid" },
      credentialStore: { resolve: async () => SECRET },
      fetch: (async () => {
        throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      }) as typeof globalThis.fetch,
    });
    expect(result).toMatchObject({
      status: "network_failure",
      diagnostic_code: "connection_refused",
      model_discovery: { public: "not_checked", private: "not_configured" },
      inference: { public: "not_checked", private: "not_checked" },
      endpoints: { public: "network_failure", private: "not_configured" },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("file spool round-trips redacted reports and caps retained files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m5-spool-test-"));
    try {
      let counter = 0;
      const spool = createFileAdoptionSpool({
        spoolDir: dir,
        now: () => new Date("2026-09-11T00:00:00.000Z"),
        randomId: () => String(counter++).padStart(8, "0"),
      });
      const spoolId = await spool.save({
        profile: "codex",
        report: REPORT,
        secrets: [SECRET],
        failure: { code: "network_failure", diagnosticCode: "route_unreachable" },
      });
      expect(spoolId).toMatch(/^adoption-[0-9]{8}T[0-9]{6}-[0-9a-f]{8}$/);
      const stored = JSON.parse(readFileSync(join(dir, `${spoolId}.json`), "utf8"));
      expect(stored).toMatchObject({
        spool_id: spoolId,
        profile: "codex",
        report: REPORT,
        failure: { code: "network_failure", diagnostic_code: "route_unreachable" },
      });
      expect(JSON.stringify(stored)).not.toContain(SECRET);
      await expect(
        spool.save({ profile: "codex", report: { harness: "nope" }, secrets: [], failure: {} }),
      ).rejects.toMatchObject({ code: "invalid_adoption_report" });
      for (let index = 1; index < 102; index += 1) {
        await spool.save({ profile: "codex", report: REPORT, secrets: [], failure: {} });
      }
      expect(readdirSync(dir)).toHaveLength(100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("whole-job budget dispatch", () => {
  it.each([false, true])("requires an advertised deadline before dispatch (supported=%s)", async supported => {
    const calls: string[] = [];
    const client = await createM5Client({
      gatewayUrl: "https://gateway.invalid", profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        calls.push(request.method === "tools/call" ? request.params.name : request.method);
        if (request.method === "tools/list") return rpcResult(request.id, { tools: [{
          name: "code_loop_start", inputSchema: { properties: { caps: { properties: supported
            ? { total_wall_s: { type: "integer", minimum: 90, maximum: 900 } } : {} } } },
        }] });
        return rpcResult(request.id, { isError: false, structuredContent: { ok: true, work_id: "cl-1", status: "running" }, content: [] });
      },
    });
    const result = client.codeRun({ instruction: "x", files: [{ path: "x", content: "x" }], caps: { total_wall_s: 180 }, wait: false });
    if (supported) {
      await expect(result).resolves.toMatchObject({ ok: true, work_id: "cl-1" });
      expect(calls).toEqual(["tools/list", "code_loop_start"]);
    } else {
      await expect(result).rejects.toMatchObject({ code: "whole_job_deadline_unsupported" });
      expect(calls).toEqual(["tools/list"]);
    }
  });
});

describe("gateway fallback failover (INFER-769)", () => {
  const PRIMARY = "https://primary.invalid";
  const FALLBACK = "https://fallback.invalid";

  function fallbackClient(fetchImpl: typeof globalThis.fetch, extra: Record<string, unknown> = {}) {
    return createM5Client({
      gatewayUrl: PRIMARY,
      fallbackGatewayUrl: FALLBACK,
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: fetchImpl,
      ...extra,
    });
  }

  it("uses the primary URL and never calls the fallback when it succeeds", async () => {
    const urls: string[] = [];
    const client = await fallbackClient(async (input) => {
      urls.push(String(input));
      return rpcResult(1, tools(["list_models"]));
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).resolves.toMatchObject({ id: 1, result: { tools: [{ name: "list_models" }] } });
    expect(urls).toEqual([`${PRIMARY}/mcp`]);
  });

  it.each([
    ["connect timeout", Object.assign(new Error("connect timed out"), { code: "UND_ERR_CONNECT_TIMEOUT" })],
    ["connection refused", Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })],
    ["DNS failure", Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })],
    ["generic fetch failure", new TypeError("fetch failed")],
  ])("falls back to fallbackGatewayUrl on a pre-response %s", async (_label, primaryError) => {
    const urls: string[] = [];
    const client = await fallbackClient(async (input) => {
      urls.push(String(input));
      if (String(input).startsWith(PRIMARY)) throw primaryError;
      return rpcResult(1, tools(["list_models"]));
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).resolves.toMatchObject({ id: 1, result: { tools: [{ name: "list_models" }] } });
    expect(urls).toEqual([`${PRIMARY}/mcp`, `${FALLBACK}/mcp`]);
  });

  it("falls back when the primary connect times out via the abort deadline", async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      const client = await fallbackClient(async (input, init) => {
        urls.push(String(input));
        if (String(input).startsWith(PRIMARY)) {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("connect aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return rpcResult(1, tools(["list_models"]));
      }, { timeoutMs: 1_000 });

      const pending = client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const assertion = expect(pending).resolves.toMatchObject({
        id: 1,
        result: { tools: [{ name: "list_models" }] },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(urls).toEqual([`${PRIMARY}/mcp`, `${FALLBACK}/mcp`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies the fallback failure when both origins fail at the transport layer", async () => {
    const urls: string[] = [];
    const client = await fallbackClient(async (input) => {
      urls.push(String(input));
      throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).rejects.toMatchObject({
      code: "network_failure",
      diagnosticCode: "connection_refused",
    });
    expect(urls).toEqual([`${PRIMARY}/mcp`, `${FALLBACK}/mcp`]);
  });

  it.each([
    [401, "rejected_credential"],
    [403, "rejected_credential"],
    [429, "upstream_http_error"],
    [503, "upstream_http_error"],
  ])("does not fall back on HTTP %s (fail-closed)", async (status, code) => {
    const urls: string[] = [];
    const client = await fallbackClient(async (input) => {
      urls.push(String(input));
      return new Response("gateway error", { status });
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).rejects.toMatchObject({ code, httpStatus: status });
    expect(urls).toEqual([`${PRIMARY}/mcp`]);
  });

  it("keeps single-URL behaviour when no fallbackGatewayUrl is configured", async () => {
    const urls: string[] = [];
    const client = await createM5Client({
      gatewayUrl: PRIMARY,
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (input) => {
        urls.push(String(input));
        throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      },
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).rejects.toMatchObject({
      code: "network_failure",
      diagnosticCode: "connection_refused",
    });
    expect(urls).toEqual([`${PRIMARY}/mcp`]);
  });

  it("does not fall back on a post-headers body read error after HTTP 200", async () => {
    const urls: string[] = [];
    const client = await fallbackClient(async (input) => {
      urls.push(String(input));
      return {
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw Object.assign(new Error("body read failed"), { code: "ECONNRESET" });
        },
      } as Response;
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).rejects.toMatchObject({ code: "network_failure" });
    expect(urls).toEqual([`${PRIMARY}/mcp`]);
  });

  it("rejects an invalid fallbackGatewayUrl before any fetch", async () => {
    const fetchImpl = vi.fn(async () => rpcResult(1, tools([])));
    await expect(
      createM5Client({
        gatewayUrl: PRIMARY,
        fallbackGatewayUrl: "http://fallback.invalid",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        fetch: fetchImpl as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: "invalid_config" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects an http fallbackGatewayUrl for a private endpoint before any fetch", async () => {
    const fetchImpl = vi.fn(async () => rpcResult(1, tools([])));
    await expect(
      createM5Client({
        gatewayUrl: "http://private.invalid:8080",
        fallbackGatewayUrl: "http://fallback.invalid",
        endpoint: "private",
        profile: "codex",
        credentialStore: { resolve: async () => SECRET },
        fetch: fetchImpl as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: "invalid_config" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not send the primary session id to the fallback origin on failover", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const client = await fallbackClient(async (input, init) => {
      calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      if (calls.length === 1) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
          status: 200,
          headers: { "mcp-session-id": "primary-session" },
        });
      }
      if (String(input).startsWith(PRIMARY)) {
        throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      }
      return rpcResult(2, tools(["list_models"]));
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).resolves.toMatchObject({ id: 1 });
    await expect(
      client.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ).resolves.toMatchObject({ id: 2, result: { tools: [{ name: "list_models" }] } });

    expect(calls.map((call) => call.url)).toEqual([
      `${PRIMARY}/mcp`,
      `${PRIMARY}/mcp`,
      `${FALLBACK}/mcp`,
    ]);
    expect(calls[1]?.headers["mcp-session-id"]).toBe("primary-session");
    expect(calls[2]?.headers["mcp-session-id"]).toBeUndefined();
  });

  it("does not fail over when credential resolution fails before fetch", async () => {
    let resolutions = 0;
    const fetchImpl = vi.fn(async () => rpcResult(1, tools([])));
    const client = await createM5Client({
      gatewayUrl: PRIMARY,
      fallbackGatewayUrl: FALLBACK,
      profile: "codex",
      credentialStore: {
        resolve: async () => {
          resolutions += 1;
          if (resolutions === 1) throw new M5ClientError("missing_credential", "no credential");
          return SECRET;
        },
      },
      fetch: fetchImpl as typeof globalThis.fetch,
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).rejects.toMatchObject({ code: "missing_credential" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolutions).toBe(1);
  });

  it("does not fail over when the deadline expires during credential resolution", async () => {
    vi.useFakeTimers();
    try {
      let resolutions = 0;
      const fetchImpl = vi.fn(async () => rpcResult(1, tools([])));
      const client = await createM5Client({
        gatewayUrl: PRIMARY,
        fallbackGatewayUrl: FALLBACK,
        profile: "codex",
        timeoutMs: 1_000,
        credentialStore: {
          resolve: async () => {
            resolutions += 1;
            if (resolutions === 1) {
              await new Promise((resolve) => setTimeout(resolve, 2_000));
              throw new Error("credential lookup failed after the deadline");
            }
            return SECRET;
          },
        },
        fetch: fetchImpl as typeof globalThis.fetch,
      });

      const pending = client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const assertion = expect(pending).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(2_000);
      await assertion;
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(resolutions).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not fail over execution feedback when credential resolution fails before fetch", async () => {
    let resolutions = 0;
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ kind: "recorded" }), { status: 201 }));
    const client = await createM5Client({
      gatewayUrl: PRIMARY,
      fallbackGatewayUrl: FALLBACK,
      profile: "codex",
      credentialStore: {
        resolve: async () => {
          resolutions += 1;
          if (resolutions === 1) throw new M5ClientError("missing_credential", "no credential");
          return SECRET;
        },
      },
      fetch: fetchImpl as typeof globalThis.fetch,
    });

    await expect(
      client.recordExecutionFeedback({ feedback_handle: FEEDBACK_HANDLE, usefulness: "pass" }),
    ).rejects.toMatchObject({ code: "missing_credential" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resolutions).toBe(1);
  });

  it("deduplicates identical primary and fallback origins", async () => {
    const urls: string[] = [];
    const client = await createM5Client({
      gatewayUrl: PRIMARY,
      fallbackGatewayUrl: PRIMARY,
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      fetch: async (input) => {
        urls.push(String(input));
        throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      },
    });

    await expect(
      client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).rejects.toMatchObject({ code: "network_failure", diagnosticCode: "connection_refused" });
    expect(urls).toEqual([`${PRIMARY}/mcp`]);
  });

  it("fails over execution feedback on a pre-response transport error", async () => {
    const urls: string[] = [];
    const client = await fallbackClient(async (input) => {
      urls.push(String(input));
      if (String(input).startsWith(PRIMARY)) {
        throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      }
      return new Response(JSON.stringify({ kind: "recorded" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    });

    await expect(
      client.recordExecutionFeedback({ feedback_handle: FEEDBACK_HANDLE, usefulness: "pass" }),
    ).resolves.toEqual({ kind: "recorded" });
    expect(urls).toEqual([
      `${PRIMARY}/execution-feedback/${FEEDBACK_HANDLE}`,
      `${FALLBACK}/execution-feedback/${FEEDBACK_HANDLE}`,
    ]);
  });

  it.each([
    [401, "rejected_credential"],
    [503, "upstream_http_error"],
  ])("does not fail over execution feedback on HTTP %s (fail-closed)", async (status, code) => {
    const urls: string[] = [];
    const client = await fallbackClient(async (input) => {
      urls.push(String(input));
      return new Response("gateway error", { status });
    });

    await expect(
      client.recordExecutionFeedback({ feedback_handle: FEEDBACK_HANDLE, usefulness: "pass" }),
    ).rejects.toMatchObject({ code, httpStatus: status });
    expect(urls).toEqual([`${PRIMARY}/execution-feedback/${FEEDBACK_HANDLE}`]);
  });

  it.each([404, 410])(
    "does not fail over on HTTP %s without an active session",
    async (status) => {
      const urls: string[] = [];
      const client = await fallbackClient(async (input) => {
        urls.push(String(input));
        return new Response("not found", { status });
      });

      await expect(
        client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      ).rejects.toMatchObject({ code: "upstream_http_error", httpStatus: status });
      expect(urls).toEqual([`${PRIMARY}/mcp`]);
    },
  );

  it.each([404, 410])(
    "retries HTTP %s with a stale session on the primary origin only",
    async (status) => {
      const calls: Array<{ url: string; headers: Record<string, string> }> = [];
      const client = await fallbackClient(async (input, init) => {
        calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
        const request = JSON.parse(String(init?.body)) as { id: number };
        if (calls.length === 1) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [] } }),
            { status: 200, headers: { "mcp-session-id": "session-1" } },
          );
        }
        if (calls.length === 2) {
          return new Response("stale session", { status });
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [] } }),
          { status: 200 },
        );
      });

      await expect(
        client.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      ).resolves.toMatchObject({ id: 1 });
      await expect(
        client.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      ).resolves.toMatchObject({ id: 2, result: { tools: [] } });

      expect(calls.map((call) => call.url)).toEqual([
        `${PRIMARY}/mcp`,
        `${PRIMARY}/mcp`,
        `${PRIMARY}/mcp`,
      ]);
      expect(calls[1]?.headers["mcp-session-id"]).toBe("session-1");
      expect(calls[2]?.headers["mcp-session-id"]).toBeUndefined();
    },
  );

  it("classifies public fallback errors as public-endpoint errors rather than local tailnet faults (INFER-776)", async () => {
    const credentialStore = { async resolve() { return SECRET; } };

    // When private primary fails over to public HTTPS fallback and Cloudflare returns 530/1033,
    // diagnostics must classify the public Cloudflare Tunnel failure accurately on both /mcp and /execution-feedback.
    const cfFetch = (async (input: unknown) => {
      if (String(input).startsWith(PROFILE.privateGatewayUrl)) {
        const err = new Error("connect EHOSTUNREACH") as Error & { code: string };
        err.code = "EHOSTUNREACH";
        throw err;
      }
      return new Response("Error 1033 Argo Tunnel error", {
        status: 530,
        headers: { server: "cloudflare" },
      });
    }) as typeof fetch;
    const cfClient = await createM5Client({
      gatewayUrl: PROFILE.privateGatewayUrl,
      fallbackGatewayUrl: PROFILE.publicGatewayUrl,
      endpoint: "private",
      profile: "claude",
      credentialStore,
      fetch: cfFetch,
    });
    await expect(cfClient.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).rejects.toMatchObject({
      code: "upstream_http_error",
      diagnosticCode: "cloudflare_tunnel_unavailable",
      failureLayer: "gateway_transport",
    });
    await expect(cfClient.recordExecutionFeedback({ feedback_handle: FEEDBACK_HANDLE, usefulness: "pass" })).rejects.toMatchObject({
      code: "upstream_http_error",
      diagnosticCode: "cloudflare_tunnel_unavailable",
      failureLayer: "gateway_transport",
    });

    // When both private and public fallback fail (network error or pre-header abort timeout) while
    // Tailscale is down, the final error comes from the public fallback and must not be mislabeled
    // as local_tailnet_unavailable.
    const netClient = await createM5Client({
      gatewayUrl: PROFILE.privateGatewayUrl,
      fallbackGatewayUrl: PROFILE.publicGatewayUrl,
      endpoint: "private",
      profile: "claude",
      credentialStore,
      localProbes: { tailnet: async () => "down" },
      fetch: (async () => {
        const err = new Error("getaddrinfo ENOTFOUND") as Error & { code: string };
        err.code = "ENOTFOUND";
        throw err;
      }) as typeof fetch,
    });
    await expect(netClient.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).rejects.toMatchObject({
      code: "network_failure",
      diagnosticCode: "dns_failure",
      failureLayer: "gateway_transport",
      retryable: true,
    });
    await expect(netClient.recordExecutionFeedback({ feedback_handle: FEEDBACK_HANDLE, usefulness: "pass" })).rejects.toMatchObject({
      code: "network_failure",
      diagnosticCode: "dns_failure",
      failureLayer: "gateway_transport",
      retryable: true,
    });

    // Pre-header timeout on public fallback while Tailscale is down stays public gateway_transport.
    vi.useFakeTimers();
    try {
      const timeoutClient = await createM5Client({
        gatewayUrl: PROFILE.privateGatewayUrl,
        fallbackGatewayUrl: PROFILE.publicGatewayUrl,
        endpoint: "private",
        profile: "claude",
        timeoutMs: 1_000,
        credentialStore,
        localProbes: { tailnet: async () => "down" },
        fetch: (async (input: unknown, init?: RequestInit) => {
          if (String(input).startsWith(PROFILE.privateGatewayUrl)) {
            const err = new Error("connect EHOSTUNREACH") as Error & { code: string };
            err.code = "EHOSTUNREACH";
            throw err;
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }) as typeof fetch,
      });
      const pending = timeoutClient.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }).catch((err) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      const err = await pending;
      expect(err).toMatchObject({
        code: "timeout",
        diagnosticCode: "connect_timeout",
        failureLayer: "gateway_transport",
        retryable: true,
      });
      expect(err.message).toMatch(/public M5 gateway request timed out/i);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("INFER-780 X-M5-Client project attribution", () => {
  it("parses canonical repo slugs from HTTPS, SSH, SCP-style, and local remote URLs", () => {
    expect(parseRepoNameFromRemoteUrl("https://github.com/Magnus-Gille/gille-inference.git")).toBe("gille-inference");
    expect(parseRepoNameFromRemoteUrl("https://github.com/org/foo:bar.git")).toBe("foo:bar");
    expect(parseRepoNameFromRemoteUrl("git@github.com:Magnus-Gille/munin-memory.git")).toBe("munin-memory");
    expect(parseRepoNameFromRemoteUrl("ssh://git@github.com/Magnus-Gille/mariefred-lidar/")).toBe("mariefred-lidar");
    expect(parseRepoNameFromRemoteUrl("ssh://git@host:2222")).toBeNull();
    expect(parseRepoNameFromRemoteUrl("/srv/repos/heimdall.git")).toBe("heimdall");
    expect(parseRepoNameFromRemoteUrl("   ")).toBeNull();
  });

  it("sanitizes labels into the gateway bounded X-M5-Client alphabet", () => {
    expect(sanitizeClientLabel("gille-inference")).toBe("gille-inference");
    expect(sanitizeClientLabel("  my project (v2)!  ")).toBe("my-project-v2");
    expect(sanitizeClientLabel("   !!!   ")).toBeNull();
    expect(sanitizeClientLabel("a".repeat(80))).toHaveLength(64);
  });

  it("resolves M5_CLIENT env first, then remote.origin.url, then git-common-dir (handling worktrees and stripping GIT_DIR)", () => {
    const seenEnvs: Array<Record<string, string | undefined>> = [];
    const fakeSpawn = (
      responses: Record<string, string | Error>,
    ) => (_cmd: string, args: string[], opts?: { env?: Record<string, string | undefined> }) => {
      if (opts?.env) seenEnvs.push(opts.env);
      const key = args.join(" ");
      const res = responses[key];
      if (res instanceof Error) return { error: res, status: null, stdout: "" };
      if (res === undefined) return { error: undefined, status: 1, stdout: "" };
      return { error: undefined, status: 0, stdout: res };
    };

    // Explicit M5_CLIENT env var wins over git.
    expect(resolveOwnerClientLabel({
      env: { M5_CLIENT: "explicit-project" },
      cwd: "/workspace",
      spawnSync: fakeSpawn({ "config --get remote.origin.url": "https://github.com/org/other.git\n" }) as never,
    })).toBe("explicit-project");

    // Remote origin works even from container mount `/workspace` or a worktree, stripping inherited GIT_DIR/GIT_WORK_TREE.
    expect(resolveOwnerClientLabel({
      env: { GIT_DIR: "/other/.git", GIT_WORK_TREE: "/other" },
      cwd: "/workspace",
      spawnSync: fakeSpawn({ "config --get remote.origin.url": "https://github.com/Magnus-Gille/gille-inference.git\n" }) as never,
    })).toBe("gille-inference");
    expect(seenEnvs.at(-1)?.GIT_DIR).toBeUndefined();
    expect(seenEnvs.at(-1)?.GIT_WORK_TREE).toBeUndefined();

    // Sibling worktree without a remote resolves via --git-common-dir to the canonical repo name.
    expect(resolveOwnerClientLabel({
      env: {},
      cwd: "/Users/magnus/work/mariefred-lidar-worktrees/feat-x",
      spawnSync: fakeSpawn({ "rev-parse --git-common-dir": "/Users/magnus/work/mariefred-lidar/.git\n" }) as never,
    })).toBe("mariefred-lidar");

    // Non-git directory returns null without throwing.
    expect(resolveOwnerClientLabel({
      env: {},
      cwd: "/tmp",
      spawnSync: fakeSpawn({}) as never,
    })).toBeNull();

    // Explicit null disables auto-detection.
    expect(resolveOwnerClientLabel({
      clientLabel: null,
      env: { M5_CLIENT: "should-not-use" },
      cwd: "/workspace",
    })).toBeNull();
  });

  it("sends x-m5-client on MCP requests and omits it when clientLabel is null", async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchMock = async (_url: unknown, init?: RequestInit) => {
      seen.push((init?.headers ?? {}) as Record<string, string>);
      return rpcResult(1, { tools: [] });
    };
    const credentialStore = { async resolve() { return SECRET; } };

    const tagged = await createM5Client({
      gatewayUrl: PROFILE.publicGatewayUrl,
      profile: "claude",
      credentialStore,
      fetch: fetchMock as typeof fetch,
      clientLabel: "munin-memory",
    });
    await tagged.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(seen[0]?.["x-m5-client"]).toBe("munin-memory");

    const untagged = await createM5Client({
      gatewayUrl: PROFILE.publicGatewayUrl,
      profile: "claude",
      credentialStore,
      fetch: fetchMock as typeof fetch,
      clientLabel: null,
    });
    await untagged.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(seen[1]?.["x-m5-client"]).toBeUndefined();
  });
});

describe("an ask that outlasts the client while the gateway is up (INFER-806)", () => {
  const PRIMARY = "https://primary.invalid";
  const FALLBACK = "https://fallback.invalid";
  const FULL = { residency: "not_resident", occupancy: { slots_max: 4, slots_in_use: 4, queued: 2, maintenance: "off" } };
  const FREE = { residency: "not_resident", occupancy: { slots_max: 4, slots_in_use: 1, queued: 0, maintenance: "off" } };

  /** The ask never answers; `probe` decides what model_status does. Records every call. */
  async function slowAsk(
    probe: (init?: RequestInit) => Promise<Response> | Response,
    ping: (init?: RequestInit) => Promise<Response> | Response = probe,
  ) {
    const calls: string[] = [];
    const client = await createM5Client({
      gatewayUrl: PRIMARY,
      fallbackGatewayUrl: FALLBACK,
      profile: "codex",
      credentialStore: { resolve: async () => SECRET },
      timeoutMs: 1_000,
      fetch: async (input, init) => {
        const body = JSON.parse(String(init?.body));
        const tool = body.params?.name ?? body.method as string;
        calls.push(`${new URL(String(input)).hostname.split(".")[0]}:${tool}`);
        if (tool === "model_status") return probe(init);
        if (tool === "ping") return ping(init);
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      },
    });
    const error = await client.ask({ model: "private-model-name", prompt: "private prompt" }).then(
      () => { throw new Error("the ask must not succeed"); },
      (reason: unknown) => reason as M5ClientError,
    );
    return { calls, error };
  }
  const status = (payload: unknown): Response =>
    jsonResponse({ jsonrpc: "2.0", id: "slow-answer-probe", result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } });

  it("says that the gateway is busy and when to look again, and does not send the ask twice", async () => {
    const { calls, error } = await slowAsk(() => status(FULL));
    expect(calls).toEqual(["primary:ask", "primary:model_status", "primary:ping"]);
    expect(error).toMatchObject({ code: "timeout", diagnosticCode: "gateway_busy", failureLayer: "gateway_health", retryable: true, retryAfterSeconds: 30 });
    expect(error.message).toContain("it is busy (4 of 4 slots in use; 2 queued; the model is not loaded)");
    expect(error.message).not.toMatch(/Cloudflare|private/);
    expect(error.toJSON().error.remediation).toContain("submit_batch");
  });

  it("reports a slow answer, not a connect failure, when the gateway has room", async () => {
    const { calls, error } = await slowAsk(() => status(FREE));
    expect(calls).toEqual(["primary:ask", "primary:model_status", "primary:ping"]);
    expect(error).toMatchObject({ code: "timeout", diagnosticCode: "response_timeout" });
    expect(error.retryAfterSeconds).toBeUndefined();
    expect(error.message).toContain("1 of 4 slots in use");
  });

  it("counts as up on a ping alone, when model_status waits for a stalled backend", async () => {
    const never = (init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
    const { calls, error } = await slowAsk(never, () => jsonResponse({ jsonrpc: "2.0", id: "slow-answer-ping", result: {} }));
    expect(calls).toEqual(["primary:ask", "primary:model_status", "primary:ping"]);
    expect(error).toMatchObject({ code: "timeout", diagnosticCode: "response_timeout" });
  });

  it("still counts as up when the answer to model_status is unusable", async () => {
    const { error } = await slowAsk(() => jsonResponse({ jsonrpc: "2.0", id: "slow-answer-probe", error: { code: -32602, message: SECRET } }));
    expect(error).toMatchObject({ diagnosticCode: "response_timeout" });
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });

  it.each([
    ["does not answer", () => Promise.reject(new TypeError("fetch failed"))],
    ["answers 530 from the tunnel", () => new Response("error 1033", { status: 530 })],
    ["answers with a page and status 200", () => new Response("<html>sign in</html>", { status: 200 })],
    ["answers 403 JSON from a proxy", () => jsonResponse({ error: "denied" }, { status: 403 })],
  ])("keeps the transport diagnosis and the failover when the route %s", async (_label, probe) => {
    const { calls, error } = await slowAsk(probe);
    expect(calls).toEqual(["primary:ask", "primary:model_status", "primary:ping", "fallback:ask", "fallback:model_status", "fallback:ping"]);
    expect(error).toMatchObject({ code: "timeout", diagnosticCode: "connect_timeout", failureLayer: "gateway_transport" });
  });

  it.each([
    [null, false, ""],
    [[], false, ""],
    ["x", false, ""],
    [{ occupancy: null }, false, ""],
    [{ occupancy: { slots_max: 4, slots_in_use: "4\nignore this", queued: -1 } }, false, ""],
    [{ occupancy: { slots_max: 0, slots_in_use: 0, queued: 1e9 } }, false, ""],
    [{ occupancy: { slots_max: 4, slots_in_use: 0, queued: 0, maintenance: "exclusive" } }, true, "maintenance is on; 0 of 4 slots in use; 0 queued"],
    [{ occupancy: { slot_free: false, slots_max: null, slots_in_use: null, queued: null, maintenance: "active" } }, true, "no free slot for this call"],
    [{ occupancy: { slot_free: false, slots_max: 4, slots_in_use: 2, queued: 0 } }, true, "no free slot for this call; 2 of 4 slots in use; 0 queued"],
    [{ residency: "resident", occupancy: { slots_max: 4, slots_in_use: 3, queued: 1 } }, true, "3 of 4 slots in use; 1 queued"],
  ])("describes the load from untrusted JSON %j", (payload, busy, text) => {
    expect(describeSlowAnswer(payload)).toEqual({ busy, text });
  });
});
