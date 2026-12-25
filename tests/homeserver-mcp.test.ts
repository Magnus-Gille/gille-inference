import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb, getDb } from "../src/db.js";
import { classifyTask } from "../src/homeserver/taxonomy.js";
import { ensureLedgerSchema, getVerdict } from "../src/homeserver/ledger.js";
import { ensureDelegationCostSchema } from "../src/homeserver/delegation-cost.js";
import { DEFAULT_POLICY } from "../src/homeserver/config.js";
import { AdmissionController } from "../src/homeserver/admission.js";
import {
  TASK_FINGERPRINT_VERSION,
  lookupTaskExposures,
  taskTextFingerprint,
} from "../src/homeserver/task-exposure.js";

/**
 * MCP Streamable-HTTP transport suite. Mirrors the portal-test harness: a controllable stub
 * upstream (so no real model is needed), keystore-only mode (a key is minted before
 * startGateway), and an ephemeral port.
 *
 * Covers: initialize / notifications/initialized / ping / tools/list / tools/call (both
 * tools), auth (401 with no key), method (405 on GET), allow-list enforcement, and that the
 * `ask` tool accrues credits through the same metered path as /v1/chat/completions.
 */

let upstream: Server;
let upstreamPort = 0;
let upstreamHits = 0;
let lastUpstreamBody = "";
let tokenizerReply: unknown = { tokens: [{ id: 1, piece: "Hej" }, { id: 2, piece: " " }, { id: 3, piece: [195] }, { id: 4, piece: [165] }] };

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/running") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: [] }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mellum", object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      upstreamHits++;
      lastUpstreamBody = Buffer.concat(chunks).toString();
      if (req.url?.startsWith("/upstream/") && req.url.endsWith("/apply-template")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt: "<|im_start|>user\nhi<|im_end|>\n" }));
        return;
      }
      if (req.url?.startsWith("/upstream/") && req.url.endsWith("/tokenize")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(tokenizerReply));
        return;
      }
      // Test hook: the sentinel model id "boom-model" forces an upstream 5xx so the failure path
      // (outcome="error" + error_class="infra") can be exercised. Other model ids are unaffected.
      let reqModel = "";
      try {
        reqModel = (JSON.parse(Buffer.concat(chunks).toString()) as { model?: string }).model ?? "";
      } catch {
        reqModel = "";
      }
      if (reqModel === "boom-model") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom" } }));
        return;
      }
      if (reqModel === "truncated-model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-truncated",
            choices: [{ message: { role: "assistant", content: "F-2" }, finish_reason: "length" }],
            usage: {
              prompt_tokens: 5,
              completion_tokens: 64,
              total_tokens: 69,
              prompt_tokens_details: { cached_tokens: 9 },
              completion_tokens_details: { reasoning_tokens: 17 },
            },
          })
        );
        return;
      }
      if (reqModel === "derived-usage-model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-derived-usage",
            choices: [{ message: { role: "assistant", content: "DERIVED USAGE" }, finish_reason: "stop" }],
            usage: {
              input_tokens: 13,
              output_tokens: 27,
            },
          })
        );
        return;
      }
      if (reqModel === "null-usage-model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-null-usage",
            choices: [{ message: { role: "assistant", content: "NULL USAGE" }, finish_reason: "stop" }],
            usage: null,
          })
        );
        return;
      }
      if (reqModel === "invalid-usage-model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-invalid-usage",
            choices: [{ message: { role: "assistant", content: "INVALID USAGE" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: -5,
              completion_tokens: 1.5,
              total_tokens: 6.5,
              prompt_tokens_details: { cached_tokens: -1 },
              completion_tokens_details: { reasoning_tokens: 2.2 },
            },
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          choices: [{ message: { role: "assistant", content: "STUBBED COMPLETION" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });
  });
  return new Promise((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      upstreamPort = (upstream.address() as { port: number }).port;
      resolve();
    })
  );
}

// Bound after dynamic import in beforeAll.
let mintKey: typeof import("../src/homeserver/keystore.js").mintKey;
let lookupKey: typeof import("../src/homeserver/keystore.js").lookupKey;
let reserveCredits: typeof import("../src/homeserver/keystore.js").reserveCredits;

let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;

const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };
const ASK_FILES_META_KEY = "gille-inference/ask_capabilities";
const MAX_BLIND_CONTEXT_ROOTS = 128;

// Two keys: an open key (empty allow-list = all models visible) and a scoped key (one model).
let openKey = "";
let scopedKey = "";
let creditKey = "";
let grantKey = "";
let utilKey = "";
let utilOneRpmKey = "";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-mcp-test-"));
  initDb(join(dir, "test.db"));
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "2";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_OWNER_MAX_TOKENS"] = "262144";
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "1";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000000";
  process.env["HOMESERVER_REDEEM_RPM"] = "10000";
  process.env["HOMESERVER_DELEGATION_COST_LOG"] = "on";
  process.env["HOMESERVER_API_KEYS"] = "test-legacy-static-a,test-legacy-static-b";
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];
  // INFER-574: one grant-only model, reachable only by a key that names it.
  process.env["HOMESERVER_GRANT_ONLY_MODELS"] = "swarm-grant-model";

  const ks = await import("../src/homeserver/keystore.js");
  mintKey = ks.mintKey;
  lookupKey = ks.lookupKey;
  reserveCredits = ks.reserveCredits;

  openKey = mintKey({ alias: "mcp-open", tier: "owner" }, DEFAULTS).plaintextKey;
  scopedKey = mintKey({ alias: "mcp-scoped", tier: "guest", modelAllowList: ["only-this-model"] }, DEFAULTS).plaintextKey;
  creditKey = mintKey({ alias: "mcp-credit", tier: "guest", creditLimit: 100_000 }, DEFAULTS).plaintextKey;
  grantKey = mintKey({ alias: "mcp-grant", tier: "guest", modelAllowList: ["swarm-grant-model"] }, DEFAULTS).plaintextKey;
  utilKey = mintKey({ alias: "rest-prompt-util", tier: "guest", modelAllowList: ["swarm-grant-model"], rpm: 100 }, DEFAULTS).plaintextKey;
  utilOneRpmKey = mintKey({ alias: "rest-prompt-util-1rpm", tier: "guest", modelAllowList: ["swarm-grant-model"], rpm: 1 }, DEFAULTS).plaintextKey;

  const gw = await import("../src/homeserver/gateway.js");
  const handle = await gw.startGateway();
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => upstream.close(() => r()));
});

function mcpUrl(): string {
  return `http://127.0.0.1:${gatewayPort}/mcp`;
}

async function rpc(body: unknown, key = openKey): Promise<Response> {
  return fetch(mcpUrl(), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

function askCapability(tool: {
  annotations?: unknown;
  _meta?: Record<string, unknown>;
}): { files_enabled: boolean; files_reason: string; resolved_root_count: number | null } {
  expect(tool.annotations).toBeUndefined();
  const capability = tool._meta?.[ASK_FILES_META_KEY] as Record<string, unknown> | undefined;
  expect(capability).toBeDefined();
  expect(Object.keys(capability!).sort()).toEqual([
    "files_enabled",
    "files_reason",
    "resolved_root_count",
  ]);
  expect(typeof capability!.files_enabled).toBe("boolean");
  expect([
    "enabled",
    "owner_tier_required",
    "unconfigured",
    "no_resolved_roots",
  ]).toContain(capability!.files_reason);
  const count = capability!.resolved_root_count;
  expect(
    count === null || (
      Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= MAX_BLIND_CONTEXT_ROOTS
    )
  ).toBe(true);
  return capability! as {
    files_enabled: boolean;
    files_reason: string;
    resolved_root_count: number | null;
  };
}

// ─── initialize ─────────────────────────────────────────────────────────────────────

describe("MCP tokenize", () => {
  const call = (args: unknown, key = openKey) => rpc({ jsonrpc: "2.0", id: 438, method: "tools/call", params: { name: "tokenize", arguments: args } }, key);
  it("advertises a dedicated deterministic tool", async () => {
    const body = await (await rpc({ jsonrpc: "2.0", id: 438, method: "tools/list" })).json();
    expect(body.result.tools.find((tool: { name: string }) => tool.name === "tokenize")).toMatchObject({
      inputSchema: { required: ["model", "text"], additionalProperties: false },
      outputSchema: { type: "object", required: expect.arrayContaining(["model", "count", "tokens", "pieces"]) },
    });
  });
  it("returns exact native IDs and byte pieces without generation or credit charges", async () => {
    const before = lookupKey(creditKey)!.creditsUsed;
    const body = await (await call({ model: "mellum", text: "Hej å" }, creditKey)).json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toEqual({ model: "mellum", count: 4, tokens: [1, 2, 3, 4], pieces: ["Hej", " ", [195], [165]], add_special: false, parse_special: false });
    expect(JSON.parse(lastUpstreamBody)).toEqual({ content: "Hej å", add_special: false, parse_special: false, with_pieces: true });
    expect(lookupKey(creditKey)!.creditsUsed).toBe(before);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
  });
  it("enforces the key model grant before contacting the backend", async () => {
    const before = upstreamHits;
    const body = await (await call({ model: "mellum", text: "Hej" }, scopedKey)).json();
    expect(body.result.isError).toBe(true);
    expect(body.result._meta.m5_code).toBe("model_not_allowed");
    expect(upstreamHits).toBe(before);
  });
});

describe("MCP initialize", () => {
  it("returns protocolVersion + capabilities.tools + serverInfo and an Mcp-Session-Id header", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeTruthy();
    const j = (await res.json()) as {
      jsonrpc: string;
      id: number;
      result: { protocolVersion: string; capabilities: { tools: unknown }; serverInfo: { name: string; version: string } };
    };
    expect(j.jsonrpc).toBe("2.0");
    expect(j.id).toBe(1);
    expect(j.result.protocolVersion).toBe("2025-06-18");
    expect(j.result.capabilities.tools).toBeDefined();
    expect(j.result.serverInfo.name).toBe("m5-local-models");
    expect(j.result.serverInfo.version).toBe("1.0.0");
  });
});

// ─── notifications/initialized ────────────────────────────────────────────────────────

describe("MCP notifications/initialized", () => {
  it("returns 202 with an empty body (no id)", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });
});

// ─── ping ─────────────────────────────────────────────────────────────────────────────

describe("MCP ping", () => {
  it("returns an empty result object", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 7, method: "ping" });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { id: number; result: unknown };
    expect(j.id).toBe(7);
    expect(j.result).toEqual({});
  });
});

// ─── tools/list ──────────────────────────────────────────────────────────────────────

describe("MCP tools/list", () => {
  it("lists list_models and ask with inputSchemas and spec-compliant blind-context metadata for an owner key by default", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          _meta?: Record<string, unknown>;
          annotations?: { files_enabled: boolean; files_reason: string; resolved_root_count: number | null };
          inputSchema: { type: string; properties: Record<string, unknown> };
          outputSchema?: Record<string, unknown>;
        }>;
      };
    };
    const names = j.result.tools.map((t) => t.name);
    expect(names).toContain("list_models");
    expect(names).toContain("ask");
    const ask = j.result.tools.find((t) => t.name === "ask")!;
    expect(ask.inputSchema.type).toBe("object");
    expect(ask.inputSchema.properties).toHaveProperty("model");
    expect(ask.inputSchema.properties).toHaveProperty("prompt");
    expect(ask.inputSchema.properties).toHaveProperty("delegator_model_id");
    expect(askCapability(ask)).toEqual({
      files_enabled: false,
      files_reason: "unconfigured",
      resolved_root_count: 0,
    });
    expect(ask.description).toContain("Call list_models for the live, content-blind ask.files capability state before using file attachments.");
    expect(ask.description).not.toMatch(/currently disabled/i);
    expect(ask.outputSchema).toMatchObject({
      type: "object",
      properties: {
        model: { type: "string" },
        text: { type: "string" },
        finish_reason: {},
        truncated: {},
        usage: { type: "object" },
        metered: { const: true },
      },
    });
    const list = j.result.tools.find((t) => t.name === "list_models")!;
    expect(list.inputSchema.type).toBe("object");
    expect(list.outputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["models", "ask_capabilities"],
    });
    expect(JSON.stringify(list.outputSchema)).toContain("files_reason");
  });

  it("tells a guest key that files are unavailable before any root/config check", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 21, method: "tools/list" }, scopedKey);
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        tools: Array<{
          name: string;
          description: string;
          _meta?: Record<string, unknown>;
          annotations?: { files_enabled: boolean; files_reason: string; resolved_root_count: number | null };
        }>;
      };
    };
    const ask = j.result.tools.find((t) => t.name === "ask")!;
    expect(askCapability(ask)).toEqual({
      files_enabled: false,
      files_reason: "owner_tier_required",
      resolved_root_count: null,
    });
    expect(ask.description).not.toMatch(/guest-tier keys are rejected before any blind-context root check/i);
  });
});

// ─── tools/call list_models ─────────────────────────────────────────────────────────

describe("MCP tools/call list_models", () => {
  it("returns structured blind-context discovery for structured-capable callers when the feature is unset/default-disabled", async () => {
    const res = await rpc(
      { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "list_models", arguments: {} } },
      openKey
    );
    expect(res.status).toBe(200);
    // INFER-604: tool results (which may carry m5_memory_busy) are never cached.
    expect(res.headers.get("cache-control")).toBe("no-store");
    const j = (await res.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
        structuredContent?: { ask_capabilities: { files_enabled: boolean; files_reason: string; resolved_root_count: number | null } };
      };
    };
    expect(j.result.isError).toBe(false);
    expect(j.result.structuredContent?.ask_capabilities).toEqual({
      files_enabled: false,
      files_reason: "unconfigured",
      resolved_root_count: 0,
    });
    expect(j.result.content[0]!.text).toContain("Current ask.files capability:");
    expect(j.result.content[0]!.text).toContain("files_reason: unconfigured");
    expect(j.result.content[0]!.text).not.toContain("- files_reason: unconfigured");
  });

  it("keeps the published m5-cli/1.2.0 wire contract text-only", async () => {
    const res = await fetch(mcpUrl(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${openKey}`,
        "user-agent": "m5-cli/1.2.0",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 302,
        method: "tools/call",
        params: { name: "list_models", arguments: {} },
      }),
    });
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
        structuredContent?: unknown;
      };
    };
    expect(j.result.isError).toBe(false);
    expect(j.result.structuredContent).toBeUndefined();
    expect(j.result.content[0]!.text).toContain("Current ask.files capability:");
    expect(j.result.content[0]!.text).toContain("files_reason: unconfigured");
  });

  it("a scoped key sees only its allow-listed model", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_models", arguments: {} } }, scopedKey);
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
        structuredContent?: { ask_capabilities: { files_enabled: boolean; files_reason: string; resolved_root_count: number | null } };
      };
    };
    expect(j.result.isError).toBe(false);
    expect(j.result.content[0]!.text).toContain("only-this-model");
    expect(j.result.structuredContent?.ask_capabilities).toEqual({
      files_enabled: false,
      files_reason: "owner_tier_required",
      resolved_root_count: null,
    });
    expect(j.result.content[0]!.text).toContain("files_reason: owner_tier_required");
    expect(j.result.content[0]!.text).not.toContain("- files_reason: owner_tier_required");
  });

  it("describes VibeThinker as a verifiable-reasoning specialist", async () => {
    const vibeKey = mintKey(
      { alias: "mcp-vibethinker", tier: "guest", modelAllowList: ["vibethinker-3b"] },
      DEFAULTS
    ).plaintextKey;
    const res = await rpc(
      { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "list_models", arguments: {} } },
      vibeKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result: { content: Array<{ type: string; text: string }> } };
    expect(j.result.content[0]!.text).toContain(
      "vibethinker-3b — verifiable math, code, and STEM reasoning"
    );
  });
});

// ─── tools/call ask (valid model) ────────────────────────────────────────────────────

describe("MCP tools/call ask", () => {
  it("advertises optional structured-output formats to owner and guest callers", async () => {
    for (const key of [openKey, scopedKey]) {
      const body = await (await rpc({ jsonrpc: "2.0", id: 390, method: "tools/list" }, key)).json();
      const ask = body.result.tools.find((tool: { name: string }) => tool.name === "ask");
      expect(ask.inputSchema.properties.response_format).toMatchObject({
        type: "object",
        oneOf: [
          { properties: { type: { enum: ["text", "json_object"] } }, required: ["type"] },
          { properties: { type: { const: "json_schema" }, json_schema: { required: ["name", "schema"] } }, required: ["type", "json_schema"] },
        ],
      });
      expect(ask.inputSchema.required).not.toContain("response_format");
    }
  });

  it.each([
    [{ type: "text", ignored: "drop" }, { type: "text" }],
    [{ type: "json_object", ignored: "drop" }, { type: "json_object" }],
    [{
      type: "json_schema",
      ignored: "drop",
      json_schema: {
        name: "answer-v1",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false },
        strict: true,
        ignored: "drop",
      },
    }, {
      type: "json_schema",
      json_schema: {
        name: "answer-v1",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false },
        strict: true,
      },
    }],
  ])("forwards sanitized response_format %j unchanged to the backend", async (responseFormat, expected) => {
    const beforeHits = upstreamHits;
    const beforeCredits = lookupKey(creditKey)!.creditsUsed;
    const body = await (await rpc({
      jsonrpc: "2.0", id: 391, method: "tools/call",
      params: { name: "ask", arguments: { model: "any-model", prompt: "Return JSON.", response_format: responseFormat } },
    }, creditKey)).json();
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(lastUpstreamBody)).toEqual({
      model: "any-model", messages: [{ role: "user", content: "Return JSON." }], max_tokens: 256,
      response_format: expected,
    });
    expect(upstreamHits).toBe(beforeHits + 1);
    expect(lookupKey(creditKey)!.creditsUsed - beforeCredits).toBe(10);
  });

  it("preserves the exact default backend body when response_format is omitted", async () => {
    const body = await (await rpc({
      jsonrpc: "2.0", id: 392, method: "tools/call",
      params: { name: "ask", arguments: { model: "any-model", prompt: "Default text." } },
    })).json();
    expect(body.result.isError).toBe(false);
    expect(lastUpstreamBody).toBe(JSON.stringify({
      model: "any-model", messages: [{ role: "user", content: "Default text." }], max_tokens: 256,
    }));
  });

  it.each([
    null, "json", [], {}, { type: "yaml" },
    { type: "json_schema" },
    { type: "json_schema", json_schema: null },
    { type: "json_schema", json_schema: { schema: {} } },
    { type: "json_schema", json_schema: { name: "has space", schema: {} } },
    { type: "json_schema", json_schema: { name: "a".repeat(65), schema: {} } },
    { type: "json_schema", json_schema: { name: "answer" } },
    { type: "json_schema", json_schema: { name: "answer", schema: [] } },
  ].map((responseFormat) => ({ responseFormat })))("rejects invalid response_format $responseFormat before admission, credits, or inference", async ({ responseFormat }) => {
    const beforeHits = upstreamHits;
    const beforeCredits = lookupKey(creditKey)!.creditsUsed;
    const acquire = vi.spyOn(AdmissionController.prototype, "acquire");
    try {
      const body = await (await rpc({
        jsonrpc: "2.0", id: 393, method: "tools/call",
        params: { name: "ask", arguments: { model: "any-model", prompt: "Return JSON.", response_format: responseFormat } },
      }, creditKey)).json();
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toMatch(/response_format/);
      expect(acquire).not.toHaveBeenCalled();
      expect(upstreamHits).toBe(beforeHits);
      expect(lookupKey(creditKey)!.creditsUsed).toBe(beforeCredits);
    } finally {
      acquire.mockRestore();
    }
  });

  it("advertises and applies the complete-within-budget profile for gpt-oss", async () => {
    const listed = await rpc({ jsonrpc: "2.0", id: 39, method: "tools/list" });
    const listedJson = (await listed.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> };
    };
    const ask = listedJson.result.tools.find((tool) => tool.name === "ask")!;
    expect(ask.inputSchema.properties["output_profile"]).toEqual({
      type: "string",
      enum: ["complete-within-budget"],
      description: expect.stringMatching(/section|structure|budget/i),
    });

    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 39.1,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: {
            model: "gpt-oss-120b",
            prompt: "Return exactly three compact sections within 700 words.",
            system: "Use plain text.",
            max_tokens: 1200,
            output_profile: "complete-within-budget",
          },
        },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const sent = JSON.parse(lastUpstreamBody) as {
      reasoning_effort?: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(sent.reasoning_effort).toBe("low");
    expect(sent.messages).toHaveLength(2);
    expect(sent.messages[0]).toMatchObject({ role: "system" });
    expect(sent.messages[0]!.content).toContain("Use plain text.");
    expect(sent.messages[0]!.content).toMatch(/complete every explicitly requested section/i);
    expect(sent.messages[0]!.content).toMatch(/compress/i);
    expect(sent.messages[0]!.content).toMatch(/stop immediately.*do not re-evaluate/i);
    expect(sent.messages[0]!.content.indexOf("Use plain text.")).toBeLessThan(
      sent.messages[0]!.content.indexOf("Output contract:")
    );
    expect(sent.messages[1]).toEqual({
      role: "user",
      content: "Return exactly three compact sections within 700 words.",
    });
  });

  it("rejects unknown output profiles before admission or upstream work", async () => {
    const before = upstreamHits;
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 39.2,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: { model: "any-model", prompt: "hello", output_profile: "verbose" },
        },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toMatch(/output_profile.*complete-within-budget/i);
    expect(upstreamHits).toBe(before);
  });

  it("does not enable model-specific reasoning controls for misleading non-gpt-oss model ids", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 39.3,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: {
            model: "not-gpt-oss-fake",
            prompt: "Return both requested sections.",
            output_profile: "complete-within-budget",
          },
        },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const sent = JSON.parse(lastUpstreamBody) as Record<string, unknown>;
    expect(sent).not.toHaveProperty("reasoning_effort");
  });

  it("holds a guest ask to the VibeThinker token allowance", async () => {
    const vibeGuest = mintKey(
      { alias: "mcp-vibethinker-cap", tier: "guest", modelAllowList: ["vibethinker-3b"] },
      DEFAULTS
    ).plaintextKey;
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "vibethinker-3b", prompt: "solve", max_tokens: 99999 } },
      },
      vibeGuest
    );
    expect(res.status).toBe(200);
    expect((JSON.parse(lastUpstreamBody) as Record<string, unknown>)["max_tokens"]).toBe(32768);
  });

  it("forwards explicit sampler controls and the VibeThinker token allowance", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: {
            model: "vibethinker-3b",
            prompt: "solve",
            max_tokens: 99999,
            temperature: 1,
            top_p: 0.95,
            top_k: 0,
            min_p: 0,
          },
        },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const sent = JSON.parse(lastUpstreamBody) as Record<string, unknown>;
    expect(sent).toMatchObject({
      model: "vibethinker-3b",
      // openKey is owner-tier: an explicit request is bounded by ownerMaxTokens, not the model cap.
      max_tokens: 99999,
      temperature: 1,
      top_p: 0.95,
      top_k: 0,
      min_p: 0,
    });
  });

  it("returns the stubbed completion text and accrues credits for a credit-limited key", async () => {
    const before = lookupKey(creditKey)!.creditsUsed;
    const res = await rpc(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt: "hello" } } },
      creditKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
        structuredContent: {
          model: string;
          text: string;
          finish_reason: string | null;
          truncated: boolean | null;
          metered: boolean;
          usage: {
            prompt_tokens: number | null;
            completion_tokens: number | null;
            total_tokens: number | null;
            reasoning_tokens: number | null;
            cache_creation_input_tokens: number | null;
            cache_read_input_tokens: number | null;
          };
        };
      };
    };
    expect(j.result.isError).toBe(false);
    expect(j.result.content[0]!.text).toBe("STUBBED COMPLETION");
    expect(j.result.structuredContent).toEqual({
      model: "any-model",
      text: "STUBBED COMPLETION",
      finish_reason: "stop",
      truncated: false,
      metered: true,
      usage: {
        prompt_tokens: 5,
        completion_tokens: 5,
        total_tokens: 10,
        reasoning_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
      },
    });
    // The stub reports total_tokens: 10 — credits must reflect real usage.
    const after = lookupKey(creditKey)!.creditsUsed;
    expect(after - before).toBe(10);
  });

  it("surfaces token-limit truncation as a tool error with structured finish-reason and usage metadata", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "truncated-model", prompt: "hello", max_tokens: 64 } },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        isError: boolean;
        structuredContent: {
          model: string;
          text: string;
          finish_reason: string | null;
          truncated: boolean | null;
          metered: boolean;
          usage: {
            prompt_tokens: number | null;
            completion_tokens: number | null;
            total_tokens: number | null;
            reasoning_tokens: number | null;
            cache_creation_input_tokens: number | null;
            cache_read_input_tokens: number | null;
          };
        };
      };
    };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0]!.text).toMatch(/truncated/i);
    expect(j.result.content[0]!.text).toContain("F-2");
    expect(j.result.content[0]!.text).toMatch(/billable|metered/i);
    expect(j.result.structuredContent).toEqual({
      model: "truncated-model",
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

  it("derives total usage from input_tokens plus output_tokens and reconciles credits to the real total", async () => {
    const before = lookupKey(creditKey)!.creditsUsed;
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 44,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "derived-usage-model", prompt: "hello" } },
      },
      creditKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        isError: boolean;
        structuredContent: {
          usage: {
            prompt_tokens: number | null;
            completion_tokens: number | null;
            total_tokens: number | null;
          };
          metered: boolean;
        };
      };
    };
    expect(j.result.isError).toBe(false);
    expect(j.result.structuredContent).toMatchObject({
      metered: true,
      usage: {
        prompt_tokens: 13,
        completion_tokens: 27,
        total_tokens: 40,
      },
    });
    const after = lookupKey(creditKey)!.creditsUsed;
    expect(after - before).toBe(40);
  });

  it("tolerates a null usage object and surfaces content-blind null counters", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 45,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "null-usage-model", prompt: "hello" } },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        isError: boolean;
        structuredContent: {
          model: string;
          text: string;
          metered: boolean;
          usage: {
            prompt_tokens: number | null;
            completion_tokens: number | null;
            total_tokens: number | null;
            reasoning_tokens: number | null;
            cache_creation_input_tokens: number | null;
            cache_read_input_tokens: number | null;
          };
        };
      };
    };
    expect(j.result.isError).toBe(false);
    expect(j.result.structuredContent).toEqual({
      model: "null-usage-model",
      feedback_handle: expect.any(String),
      text: "NULL USAGE",
      finish_reason: "stop",
      truncated: false,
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

  it("drops negative and non-integer usage counters instead of trusting malformed numbers", async () => {
    const before = lookupKey(creditKey)!.creditsUsed;
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 46,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "invalid-usage-model", prompt: "abcd" } },
      },
      creditKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: {
        isError: boolean;
        structuredContent: {
          usage: {
            prompt_tokens: number | null;
            completion_tokens: number | null;
            total_tokens: number | null;
            reasoning_tokens: number | null;
            cache_read_input_tokens: number | null;
          };
        };
      };
    };
    expect(j.result.isError).toBe(false);
    expect(j.result.structuredContent.usage).toEqual({
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
      reasoning_tokens: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
    });
    const after = lookupKey(creditKey)!.creditsUsed;
    expect(after - before).toBe(1);
  });

  it("M3: an ask call feeds usage into /metrics (tokens + credits counters increment)", async () => {
    // Run an ask, then read /metrics through the same gateway and assert the token + credit
    // counters are present (the MCP path must call recordRequest, not silently skip it).
    await rpc(
      { jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt: "hello" } } },
      creditKey
    );
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/metrics`, {
      headers: { authorization: `Bearer ${openKey}` },
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("homeserver_tokens_total");
    expect(body).toContain("homeserver_credits_consumed_total");
  });

  it("returns a clear tool error for malformed delegator_model_id", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "any-model", prompt: "hello", delegator_model_id: 123 } },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0]!.text).toContain("delegator_model_id");
  });

  it("a model NOT in the key's allow-list returns isError with no upstream call", async () => {
    const hitsBefore = upstreamHits;
    const res = await rpc(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ask", arguments: { model: "forbidden-model", prompt: "hi" } } },
      scopedKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result: { content: Array<{ type: string; text: string }>; isError: boolean } };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0]!.text).toMatch(/not permitted/i);
    expect(upstreamHits).toBe(hitsBefore); // no inference ran
  });
});

describe("MCP grant-only models (INFER-574)", () => {
  const call = (name: string, args: unknown, key: string) =>
    rpc({ jsonrpc: "2.0", id: 574, method: "tools/call", params: { name, arguments: args } }, key);
  type ToolResult = { result: { content: Array<{ type: string; text: string }>; isError: boolean } };

  it("an open key cannot ask for it or read its status, and nothing reaches the backend", async () => {
    const hitsBefore = upstreamHits;
    const ask = (await (await call("ask", { model: "swarm-grant-model", prompt: "hi" }, openKey)).json()) as ToolResult;
    expect(ask.result.isError).toBe(true);
    expect(ask.result.content[0]!.text).toMatch(/not permitted/i);
    const status = (await (await call("model_status", { model: "swarm-grant-model" }, openKey)).json()) as ToolResult;
    expect(status.result.isError).toBe(true);
    expect(status.result.content[0]!.text).toMatch(/not available to this key/);
    expect(upstreamHits).toBe(hitsBefore);
  });

  it("a key that names it lists it and can ask it", async () => {
    const listed = (await (await call("list_models", {}, grantKey)).json()) as ToolResult;
    expect(listed.result.content[0]!.text).toContain("swarm-grant-model");
    const hitsBefore = upstreamHits;
    const ask = (await (await call("ask", { model: "swarm-grant-model", prompt: "hi" }, grantKey)).json()) as ToolResult;
    expect(ask.result.isError).toBe(false);
    expect(upstreamHits).toBe(hitsBefore + 1);
  });
});

describe("REST prompt utilities (INFER-627)", () => {
  const post = (path: string, body: unknown, key?: string) => fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  });

  it("gives a granted key the model server's own template and tokens", async () => {
    const applied = await post("/v1/models/swarm-grant-model/apply-template", { messages: [{ role: "user", content: "hi" }], tools: [] }, utilKey);
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ prompt: "<|im_start|>user\nhi<|im_end|>\n" });
    expect(JSON.parse(lastUpstreamBody)).toEqual({ messages: [{ role: "user", content: "hi" }], tools: [] });
    tokenizerReply = { tokens: [11, 12] };
    const tok = await post("/v1/models/swarm-grant-model/tokenize", { content: "hi", add_special: true }, utilKey);
    expect(tok.status).toBe(200);
    expect(await tok.json()).toEqual({ tokens: [11, 12] });
    expect(JSON.parse(lastUpstreamBody)).toEqual({ content: "hi", add_special: true });
  });

  it("keeps the grant-only model closed to other keys and to anonymous callers", async () => {
    const hitsBefore = upstreamHits;
    const denied = await post("/v1/models/swarm-grant-model/tokenize", { content: "hi" }, openKey);
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("model_not_allowed");
    expect((await post("/v1/models/swarm-grant-model/tokenize", { content: "hi" })).status).toBe(401);
    expect(upstreamHits).toBe(hitsBefore);
  });

  it("keeps the model segment out of the route log even for an early refusal", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((line: unknown) => { logs.push(String(line)); return true; }) as typeof process.stdout.write);
    try {
      await post("/v1/models/secret-model-name/tokenize", { content: "hi" });
    } finally {
      spy.mockRestore();
    }
    const line = logs.find((l) => l.includes("gateway_request"));
    expect(line).toBeDefined();
    expect(line).toContain("/v1/models/:model/tokenize");
    expect(line).not.toContain("secret-model-name");
  });

  it("answers a malformed model encoding with 400", async () => {
    const r = await post("/v1/models/%E0/tokenize", { content: "hi" }, utilKey);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("invalid_request_error");
  });

  it("gives a quota refusal the shared 429 detail and rate-limit headers", async () => {
    expect((await post("/v1/models/swarm-grant-model/tokenize", { content: "hi" }, utilOneRpmKey)).status).toBe(200);
    const r = await post("/v1/models/swarm-grant-model/tokenize", { content: "hi" }, utilOneRpmKey);
    expect(r.status).toBe(429);
    expect(r.headers.get("x-ratelimit-limit")).toBe("1");
    expect(r.headers.get("retry-after")).not.toBeNull();
    const body = (await r.json()) as { error: { code: string; quota: { reason: string; scope: string } } };
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(body.error.quota).toMatchObject({ reason: "rpm", scope: "key" });
  });

  it("rejects a body that is not JSON", async () => {
    const r = await fetch(`http://127.0.0.1:${gatewayPort}/v1/models/swarm-grant-model/tokenize`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${utilKey}` }, body: "{",
    });
    expect(r.status).toBe(400);
  });
});

// ─── blind-context (#128) default-disabled posture ────────────────────────────────────
// This suite's gateway never sets HOMESERVER_BLIND_CONTEXT_ROOTS, so it exercises the
// SHIPPED default: the feature is off. Full expansion / tier-enforcement / path-safety
// coverage (with a configured allowlist root) lives in homeserver-mcp-blind-context.test.ts —
// a dedicated gateway instance, since HOMESERVER_BLIND_CONTEXT_ROOTS is read once into the
// process-wide config singleton and must not be mutated out from under this file's other tests.

describe("MCP blind-context (#128): disabled by default", () => {
  it("an OWNER key supplying `files` on an unconfigured server gets an actionable 'disabled' error, no upstream call", async () => {
    const hitsBefore = upstreamHits;
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "any-model", prompt: "hi", files: ["/etc/hostname"] } },
      },
      openKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result: { content: Array<{ type: string; text: string }>; isError: boolean } };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0]!.text).toMatch(/HOMESERVER_BLIND_CONTEXT_ROOTS/);
    expect(upstreamHits).toBe(hitsBefore);
  });

  it("a GUEST key supplying `files` is rejected on TIER before the disabled-roots check ever runs", async () => {
    const hitsBefore = upstreamHits;
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: { name: "ask", arguments: { model: "any-model", prompt: "hi", files: ["/etc/hostname"] } },
      },
      scopedKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result: { content: Array<{ type: string; text: string }>; isError: boolean } };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0]!.text).toMatch(/owner-tier/i);
    expect(upstreamHits).toBe(hitsBefore);
  });
});

// ─── auth + method ───────────────────────────────────────────────────────────────────

describe("MCP auth + method", () => {
  it("no bearer key → 401 enveloped", async () => {
    const res = await fetch(mcpUrl(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "initialize" }),
    });
    expect(res.status).toBe(401);
    const j = (await res.json()) as { error: { code: string } };
    expect(j.error.code).toBe("invalid_api_key");
  });

  it("GET /mcp → 405", async () => {
    const res = await fetch(mcpUrl(), { method: "GET", headers: { authorization: `Bearer ${openKey}` } });
    expect(res.status).toBe(405);
  });

  it("an unknown method returns a JSON-RPC -32601 error", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 11, method: "no/such/method" });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { error?: { code: number } };
    expect(j.error?.code).toBe(-32601);
  });

  it("malformed JSON returns a JSON-RPC -32700 parse error", async () => {
    const res = await fetch(mcpUrl(), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${openKey}` },
      body: "{not json",
    });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { error?: { code: number } };
    expect(j.error?.code).toBe(-32700);
  });
});

describe("MCP ask quota rejection detail", () => {
  it("does not expose shared usage from another legacy static token", async () => {
    const call = { jsonrpc: "2.0", id: 348, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt: "1234", max_tokens: 10 } } };
    const first = await rpc(call, "test-legacy-static-a");
    const firstBody = (await first.json()) as { result: { isError: boolean } };
    expect(firstBody.result.isError).toBe(false);

    const second = await rpc(call, "test-legacy-static-b");
    const secondBody = (await second.json()) as {
      result: { isError: boolean; content: Array<{ text: string }>; _meta: { quota?: Record<string, unknown> } };
    };
    expect(secondBody.result.isError).toBe(true);
    expect(secondBody.result.content[0]?.text).toContain("Shared static-tier rpm limit reached");
    expect(secondBody.result.content[0]?.text).toContain("the shared static-tier bucket");
    expect(secondBody.result._meta.quota).toMatchObject({
      reason: "rpm", scope: "shared_static_tier", window: "60s", limit: 1, requested: 1, counted: false,
    });
    expect(secondBody.result._meta.quota).not.toHaveProperty("used_before");

    const collidingKey = mintKey(
      { alias: "static:user", tier: "guest" },
      { rpm: 1, tpm: 1_000, dailyTokenBudget: 0, maxParallel: 2 }
    ).plaintextKey;
    const collision = await rpc(call, collidingKey);
    const collisionBody = (await collision.json()) as {
      result: { isError: boolean; content: Array<{ text: string }>; _meta: { quota?: Record<string, unknown> } };
    };
    expect(collisionBody.result.isError).toBe(true);
    expect(collisionBody.result.content[0]?.text).toContain("Shared static-tier rpm limit reached");
    expect(collisionBody.result.content[0]?.text).toContain("the shared static-tier bucket");
    expect(collisionBody.result._meta.quota).toMatchObject({ scope: "shared_static_tier", counted: false });
    expect(collisionBody.result._meta.quota).not.toHaveProperty("used_before");
  });

  it.each([
    {
      reason: "rpm",
      limits: { rpm: 0, tpm: 1_000, dailyTokenBudget: 0, maxParallel: 2 },
      expected: { window: "60s", limit: 0, used_before: 0, requested: 1 },
    },
    {
      reason: "tpm",
      limits: { rpm: 100, tpm: 1, dailyTokenBudget: 0, maxParallel: 2 },
      expected: { window: "60s", limit: 1, used_before: 0, requested: 11 },
    },
    {
      reason: "daily",
      limits: { rpm: 100, tpm: 1_000, dailyTokenBudget: 1, maxParallel: 2 },
      expected: { window: "utc_day", limit: 1, used_before: 0, requested: 11 },
    },
  ])("returns safe $reason quota details for an uncounted rejection", async ({ reason, limits, expected }) => {
    const key = mintKey({ alias: `mcp-quota-${reason}`, tier: "guest" }, limits).plaintextKey;
    const res = await rpc(
      { jsonrpc: "2.0", id: 349, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt: "1234", max_tokens: 10 } } },
      key
    );
    const j = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }>; _meta?: Record<string, unknown>; structuredContent?: unknown };
    };
    expect(j.result.isError).toBe(true);
    const message = j.result.content[0]?.text ?? "";
    expect(message).toContain(`Per-key ${reason} limit reached`);
    expect(message).toContain("your own API key");
    expect(message).toContain(reason === "rpm" ? "requests per minute" : reason === "tpm" ? "token per minute" : "token per UTC day");
    expect(message).toContain("This rejected request was not counted.");
    if (reason === "rpm") {
      expect(message).toContain("contact the gateway operator");
      expect(message).not.toMatch(/expiry|reset/i);
      expect(message).not.toContain("retry after");
    } else if (reason === "daily") {
      expect(message).toContain("The UTC-day budget resets in");
      expect(message).toContain("token per UTC day");
    } else {
      expect(message).toContain("The next quota-window expiry is in");
      expect(message).not.toContain("The quota window resets");
    }
    expect(j.result.structuredContent).toBeUndefined();
    expect(j.result._meta).toMatchObject({
      m5_code: "rate_limited",
      retryable: true,
      quota: {
        reason,
        scope: "key",
        ...expected,
        counted: false,
        retry_after_seconds: expect.any(Number),
      },
    });
    expect(Object.keys(j.result._meta!.quota as Record<string, unknown>).sort()).toEqual([
      "counted",
      "limit",
      "reason",
      "requested",
      "retry_after_seconds",
      "scope",
      "used_before",
      "window",
    ]);
    expect(j.result._meta).not.toHaveProperty("alias");
    expect(j.result._meta).not.toHaveProperty("key");
    expect(j.result._meta).not.toHaveProperty("model");
    expect(j.result._meta).not.toHaveProperty("ip");
    const quota = j.result._meta!.quota as { retry_after_seconds: number };
    if (reason === "rpm") {
      expect(message).toContain("contact the gateway operator");
      expect(message).not.toContain("retry after");
    } else {
      expect(message).toContain(`retry after ${quota.retry_after_seconds} ${quota.retry_after_seconds === 1 ? "second" : "seconds"}`);
    }
    if (reason === "daily") {
      expect(message).toContain(`UTC-day budget resets in ${quota.retry_after_seconds} ${quota.retry_after_seconds === 1 ? "second" : "seconds"}`);
    }
  });
});

// ─── #357: machine-readable ask failure cause ────────────────────────────────────────
describe("askFailureMeta", () => {
  const base = { ok: false as const, message: "m", traceOutcome: "o", traceErrorClass: "c" };
  it("names the code, says whether a retry can help, and carries the delay when known", async () => {
    const { askFailureMeta } = await import("../src/homeserver/mcp.js");
    expect(askFailureMeta({ ...base, code: "insufficient_memory", retryAfterSeconds: 30 })).toEqual({
      m5_code: "insufficient_memory", retryable: true, retry_after_seconds: 30,
    });
    expect(askFailureMeta({ ...base, code: "m5_memory_busy", retryAfterSeconds: 45 })).toEqual({
      m5_code: "m5_memory_busy", retryable: true, retry_after_seconds: 45,
    });
    expect(askFailureMeta({ ...base, code: "memory_admission_unavailable" })).toEqual({
      m5_code: "memory_admission_unavailable", retryable: false,
    });
    expect(askFailureMeta({ ...base, code: "server_busy", retryAfterSeconds: 5 })).toEqual({
      m5_code: "server_busy", retryable: true, retry_after_seconds: 5,
    });
    expect(askFailureMeta({ ...base, code: "server_busy", retryAfterSeconds: 5, busyReason: "upstream_busy" })).toEqual({
      m5_code: "server_busy", retryable: true, retry_after_seconds: 5, busy_reason: "upstream_busy",
    });
    expect(askFailureMeta({ ...base, code: "rate_limited", retryAfterSeconds: 48 })).toMatchObject({ retryable: true, retry_after_seconds: 48 });
    expect(askFailureMeta({ ...base, code: "credits_exhausted" })).toEqual({ m5_code: "credits_exhausted", retryable: false });
    // The gateway cannot tell whether an upstream model error is transient, so it does not claim to.
    expect(askFailureMeta({ ...base, code: "upstream_error" })).toEqual({ m5_code: "upstream_error" });
    expect(askFailureMeta({
      ...base,
      code: "upstream_error",
      reason: "upstream_connection_failed",
      layer: "model_backend",
      retryAfterSeconds: 2,
    })).toEqual({
      m5_code: "upstream_error",
      reason: "upstream_connection_failed",
      layer: "model_backend",
      retryable: true,
      retry_after_seconds: 2,
    });
    expect(askFailureMeta({
      ...base,
      code: "upstream_error",
      reason: "upstream_timeout",
      layer: "model_backend",
      retryAfterSeconds: 7,
    })).toEqual({
      m5_code: "upstream_error",
      reason: "upstream_timeout",
      layer: "model_backend",
      retryable: true,
      retry_after_seconds: 7,
    });
  });
});

// ─── M2a: model_not_allowed increments /metrics ───────────────────────────────────────
// Codex MEDIUM finding: a disallowed-model rejection was invisible in /metrics (only the
// outer transport /mcp row with model="none"/outcome="ok" reached Prometheus). After the
// fix, a model_not_allowed ask must emit a recordRequest with outcome="forbidden" so
// homeserver_requests_total carries the rejection.

/** Sum all homeserver_requests_total counter values whose labels include outcome="forbidden". */
function forbiddenRequestCount(metricsText: string): number {
  let total = 0;
  for (const line of metricsText.split("\n")) {
    if (line.startsWith("homeserver_requests_total") && line.includes('outcome="forbidden"')) {
      const m = /\}\s+([\d.e+]+)$/.exec(line.trimEnd());
      if (m) total += parseFloat(m[1]!);
    }
  }
  return total;
}

describe("MCP M2a: model_not_allowed increments /metrics", () => {
  it("a disallowed-model ask increments homeserver_requests_total{outcome=forbidden} and still returns isError", async () => {
    // Read metrics BEFORE the disallowed ask — capture current forbidden sum.
    const metricsBefore = await fetch(`http://127.0.0.1:${gatewayPort}/metrics`, {
      headers: { authorization: `Bearer ${openKey}` },
    }).then((r) => r.text());
    const forbiddenBefore = forbiddenRequestCount(metricsBefore);

    // Trigger a model_not_allowed rejection via the scopedKey (allow-list = ["only-this-model"]).
    const res = await rpc(
      { jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "ask", arguments: { model: "banned-model", prompt: "hi" } } },
      scopedKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      result: { isError: boolean; content: Array<{ type: string; text: string }>; _meta?: Record<string, unknown>; structuredContent?: unknown };
    };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0]!.text).toMatch(/not permitted/i);
    // #357: the cause is machine-readable in `_meta`, never in `structuredContent`, which is
    // reserved for the declared output shape of a successful ask.
    expect(j.result._meta).toEqual({ m5_code: "model_not_allowed", retryable: false,
      request_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/) });
    expect(j.result.structuredContent).toBeUndefined();

    // Read metrics AFTER — the forbidden counter sum must have grown by exactly 1.
    const metricsAfter = await fetch(`http://127.0.0.1:${gatewayPort}/metrics`, {
      headers: { authorization: `Bearer ${openKey}` },
    }).then((r) => r.text());
    const forbiddenAfter = forbiddenRequestCount(metricsAfter);
    expect(forbiddenAfter).toBe(forbiddenBefore + 1);
  });
});

// ─── M2b: credits_exhausted uses status=402 / outcome="credits_exhausted" ─────────────
// Codex MEDIUM finding: the MCP path was logging status=429 / outcome="rate_limited" for
// lifetime-credit exhaustion. The HTTP path uses status=402 / outcome="credits_exhausted".
// After the fix, both the request_log row and the recordRequest outcome label must match.

describe("MCP M2b: credits_exhausted outcome alignment", () => {
  it("an ask on a fully-exhausted credit key records outcome=credits_exhausted in /metrics (not rate_limited)", async () => {
    // Mint a key with a tiny credit limit (10 tokens) and exhaust it via reserveCredits.
    const exhaustedKey = mintKey({ alias: "mcp-exhausted", tier: "guest", creditLimit: 10 }, DEFAULTS).plaintextKey;
    const exhaustedRecord = lookupKey(exhaustedKey)!;
    // Reserve 10 tokens (the full limit) — subsequent reserveCredits calls will fail.
    reserveCredits(exhaustedRecord.keyHash, 10);

    // Read metrics BEFORE the credits-exhausted ask.
    const metricsBefore = await fetch(`http://127.0.0.1:${gatewayPort}/metrics`, {
      headers: { authorization: `Bearer ${openKey}` },
    }).then((r) => r.text());
    const exhaustedBefore = (metricsBefore.match(/outcome="credits_exhausted"/g) ?? []).length;

    // Trigger the credits_exhausted path — any model is fine (open allow-list key).
    const res = await rpc(
      { jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt: "hello" } } },
      exhaustedKey
    );
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result: { isError: boolean; content: Array<{ type: string; text: string }> } };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0]!.text).toMatch(/credit/i);

    // Read metrics AFTER — outcome="credits_exhausted" must have appeared (not "rate_limited").
    const metricsAfter = await fetch(`http://127.0.0.1:${gatewayPort}/metrics`, {
      headers: { authorization: `Bearer ${openKey}` },
    }).then((r) => r.text());
    const exhaustedAfter = (metricsAfter.match(/outcome="credits_exhausted"/g) ?? []).length;
    expect(exhaustedAfter).toBeGreaterThan(exhaustedBefore);

    // Strengthen (Codex M2b LOW): the durable request_log row must carry the aligned
    // 402/credits_exhausted tuple, and a lifetime-credit exhaustion must NOT be logged
    // or counted as rate_limited.
    const row = getDb()
      .prepare(
        "SELECT status, outcome, error_class FROM request_log WHERE alias = 'mcp-exhausted' AND route = '/mcp/ask' ORDER BY ts DESC LIMIT 1"
      )
      .get() as { status: number; outcome: string; error_class: string } | undefined;
    expect(row).toBeTruthy();
    expect(row!.status).toBe(402);
    expect(row!.outcome).toBe("credits_exhausted");
    expect(row!.error_class).toBe("credits_exhausted");

    const rateLimitedRows = (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM request_log WHERE alias = 'mcp-exhausted' AND outcome = 'rate_limited'")
        .get() as { n: number }
    ).n;
    expect(rateLimitedRows).toBe(0);

    const quotaRateLimited = (txt: string): number => {
      const m = txt.match(/^homeserver_rate_limited_total\{surface="quota"\}\s+([0-9.]+)/m);
      return m ? Number(m[1]) : 0;
    };
    expect(quotaRateLimited(metricsAfter)).toBe(quotaRateLimited(metricsBefore));
  });
});

// ─── tools/call ask → delegations ledger (owner usage telemetry, RQ6/RQ7) ────────────
//
// Every owner `ask` should self-record to the capability ledger with a classified task_type,
// so the real Claude→local offload channel becomes a task-typed usage dataset. Owner-tier +
// minted-key ONLY (mirrors owner-log) so no GUEST content is ever excerpted. These rows are
// usage-only — outcome "unverified" — so they never affect capability VERDICT math.
describe("MCP ask → delegations ledger (owner usage telemetry)", () => {
  // Only these cost fixtures need a historical date; other MCP scopes stay real.
  // Row queries use insertion order because earlier scopes have real timestamps.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-01T12:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  beforeAll(() => {
    ensureLedgerSchema();
    ensureDelegationCostSchema();
  });
  const mcpAskDelegations = (): number =>
    (getDb().prepare("SELECT COUNT(*) AS n FROM delegations WHERE source = 'mcp-ask'").get() as { n: number }).n;

  it("records an owner ask in the content-blind cross-client exposure registry", async () => {
    const prompt = "MCP_EXPOSURE_RAW_MARKER_257";
    const res = await rpc(
      { jsonrpc: "2.0", id: 205, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt } } },
      openKey
    );
    expect(res.status).toBe(200);

    const fingerprint = taskTextFingerprint(prompt).sha256;
    const exposure = lookupTaskExposures({
      fingerprint_version: TASK_FINGERPRINT_VERSION,
      fingerprints: [fingerprint],
    });
    expect(exposure.results[0]).toMatchObject({
      seen: true,
      lanes: ["mcp-ask"],
      harness_ids: ["mcp-ask"],
    });
    // The test upstream has no trusted /models catalogue, so the gateway intentionally omits an
    // unverified caller label instead of publishing it as canonical model metadata.
    expect(exposure.results[0]?.model_ids).toEqual([]);
    const stored = getDb().prepare(
      `SELECT * FROM task_exposure_events WHERE fingerprint_sha256 = ?`
    ).get(fingerprint) as Record<string, unknown>;
    expect(JSON.stringify(stored)).not.toContain(prompt);
  });

  it("records an owner ask as an unverified mcp-ask delegation tagged with the classified task_type", async () => {
    const prompt = "Summarize the following text in one sentence: the quick brown fox jumps over the lazy dog.";
    const before = mcpAskDelegations();
    const res = await rpc(
      { jsonrpc: "2.0", id: 200, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt } } },
      openKey
    );
    expect(res.status).toBe(200);
    expect(mcpAskDelegations()).toBe(before + 1);

    const row = getDb()
      .prepare("SELECT task_type, model_id, outcome, source, completion_tokens FROM delegations WHERE source = 'mcp-ask' ORDER BY rowid DESC LIMIT 1")
      .get() as { task_type: string; model_id: string; outcome: string; source: string; completion_tokens: number | null };
    expect(row.source).toBe("mcp-ask");
    expect(row.outcome).toBe("unverified");
    expect(row.model_id).toBe("any-model");
    // Wired through the REAL classifier (not hardcoded): equals classifyTask(prompt).
    expect(row.task_type).toBe(classifyTask(prompt).taskType);
    expect(row.task_type.length).toBeGreaterThan(0);
    expect(row.completion_tokens).toBe(5); // from the stub upstream usage
  });

  it("uses the per-call delegator_model_id for owner ask savings accounting", async () => {
    const prompt = "Classify this one word as positive or negative: excellent.";
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 204,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: {
            model: "any-model",
            prompt,
            delegator_model_id: "openai/gpt-5.5",
          },
        },
      },
      openKey
    );
    expect(res.status).toBe(200);

    const row = getDb()
      .prepare(
        "SELECT source, delegator_model, delegator_model_source, cost_status, actual_baseline_cost_usd, potential_savings_actual_usd, delegate_policy_mode, delegate_policy_action FROM delegation_costs WHERE source = 'mcp-ask' ORDER BY rowid DESC LIMIT 1"
      )
      .get() as {
        source: string;
        delegator_model: string | null;
        delegator_model_source: string | null;
        cost_status: string;
        actual_baseline_cost_usd: number | null;
        potential_savings_actual_usd: number;
        delegate_policy_mode: string | null;
        delegate_policy_action: string | null;
      };
    expect(row.source).toBe("mcp-ask");
    expect(row.delegator_model).toBe("openai/gpt-5.5");
    // #83 regression: the MCP `ask` surface must persist the STAMPED delegator model, distinguish
    // it from a merely-defaulted attribution, and book a real non-zero actual-baseline cost — the
    // exact scenario ($0.00 actual savings reported across all 432 rows) that motivated this fix.
    expect(row.delegator_model_source).toBe("stamped");
    expect(row.actual_baseline_cost_usd).toBeGreaterThan(0);
    expect(row.cost_status).toBe("unverified");
    expect(row.potential_savings_actual_usd).toBeGreaterThan(0);
    // #202: the primary real offload channel is policy-evaluated for evidence, but this trace
    // remains annotation-only and never changes the already-served MCP response.
    expect(row.delegate_policy_mode).toBe("shadow");
    expect(row.delegate_policy_action).toBe("shadow");
  });

  it("does NOT record a delegation for a GUEST ask (guest content is never excerpted)", async () => {
    const before = mcpAskDelegations();
    const res = await rpc(
      { jsonrpc: "2.0", id: 201, method: "tools/call", params: { name: "ask", arguments: { model: "any-model", prompt: "guest private prompt" } } },
      creditKey
    );
    expect(res.status).toBe(200);
    expect(mcpAskDelegations()).toBe(before); // unchanged — no guest row
  });

  it("records an owner upstream FAILURE as outcome='error' + error_class='infra' (kept out of verdict math)", async () => {
    const before = mcpAskDelegations();
    const res = await rpc(
      { jsonrpc: "2.0", id: 202, method: "tools/call", params: { name: "ask", arguments: { model: "boom-model", prompt: "Translate to Swedish: good morning." } } },
      openKey
    );
    expect(res.status).toBe(200); // MCP transport is 200; the tool result carries the upstream error
    expect(mcpAskDelegations()).toBe(before + 1);

    const row = getDb()
      .prepare("SELECT task_type, model_id, outcome, error_class FROM delegations WHERE source = 'mcp-ask' ORDER BY rowid DESC LIMIT 1")
      .get() as { task_type: string; model_id: string; outcome: string; error_class: string | null };
    expect(row.model_id).toBe("boom-model");
    expect(row.outcome).toBe("error");
    expect(row.error_class).toBe("infra");
    // Invariant: usage-telemetry rows (unverified successes AND infra errors) never feed verdicts.
    expect(getVerdict(row.task_type, "boom-model", DEFAULT_POLICY).attempts).toBe(0);
  });

  it("does NOT record a delegation for a pre-admission rejected owner ask (admitted-only contract)", async () => {
    // Owner key restricted to one model → asking a different model is rejected BEFORE admission,
    // so no inference ran and nothing is recorded to the ledger (it lives in request_log instead).
    const restrictedOwner = mintKey(
      { alias: "mcp-owner-restricted", tier: "owner", modelAllowList: ["only-allowed"] },
      DEFAULTS
    ).plaintextKey;
    const before = mcpAskDelegations();
    const res = await rpc(
      { jsonrpc: "2.0", id: 203, method: "tools/call", params: { name: "ask", arguments: { model: "some-other-model", prompt: "hi" } } },
      restrictedOwner
    );
    expect(res.status).toBe(200);
    expect(mcpAskDelegations()).toBe(before); // unchanged — pre-admission reject is not a delegation
  });
});
