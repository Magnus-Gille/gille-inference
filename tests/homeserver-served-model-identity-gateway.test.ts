/**
 * INFER-343 — canonical served-model identity on the direct relay (HTTP + MCP).
 *
 * Reproduces the reported mismatch with a SYNTHETIC upstream (no live traffic): llama-server
 * (behind llama-swap) reports its own model name/path in `model` when it runs without an explicit
 * `--alias`, and the gateway used to forward that body/stream verbatim, so a caller that asked for
 * the roster ID got a different `model` back with HTTP 200.
 *
 * Contract under test: requested roster ID or an operator-declared alias of THAT roster ID
 * (rewritten to the roster ID) is success; absent `model` passes through unchanged; anything else
 * fails closed with the named `upstream_model_mismatch`, billed zero, with no served identity
 * leaked into the response.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, initDb } from "../src/db.js";
import { getRequestLog } from "../src/homeserver/request-log.js";
import { runChatCompletion } from "../src/homeserver/mcp.js";
import { AdmissionController } from "../src/homeserver/admission.js";
import { FAILURE_THRESHOLD, ModelFailureBackoff } from "../src/homeserver/model-failure-backoff.js";
import { loadConfig } from "../src/homeserver/config.js";

const ROSTER = "qwen3-30b-instruct";
// A private-looking path standing in for what llama-server reports without --alias.
const SERVED_PATH = "/home/operator/private/models/Qwen3-30B-A3B-Instruct-2507-Q4_K_M.gguf";
const OTHER_ROSTER_PATH = "/home/operator/private/models/some-other-model.gguf";
const UNKNOWN_PATH = "/home/operator/private/models/never-declared.gguf";

const unloadedIds: string[] = [];
// When set, the SSE branch writes exactly these raw strings (spaced by 10 ms) instead of the default.
let ssePlan: ((model: unknown) => string[]) | null = null;
// When true the upstream drops the connection (a real, breaker-eligible upstream_unavailable).
let dropConnection = false;
let reportedModel: unknown = SERVED_PATH;
let omitModel = false;
let responseTimings: Record<string, unknown> | undefined = undefined;
let responseContent: string | undefined = undefined;
let rawNonStreamBody: string | null = null;
let responseDelayMs = 0;
let upstream: Server;
let upstreamPort = 0;

function withModel(frame: Record<string, unknown>): Record<string, unknown> {
  return omitModel ? frame : { ...frame, model: reportedModel };
}

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/v1/models") {
        // Warms the trusted catalogue: ROSTER is a real roster ID (the llama-swap model key).
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: ROSTER, object: "model" }, { id: "some-other-model", object: "model" }] }));
        return;
      }
      if (req.method === "GET" && url === "/running") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ running: [] }));
        return;
      }
      if (req.method === "POST" && url.startsWith("/api/models/unload/")) {
        unloadedIds.push(decodeURIComponent(url.slice("/api/models/unload/".length)));
        res.writeHead(200);
        res.end("OK");
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (dropConnection) {
        req.socket.destroy();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
      const timingsField = responseTimings !== undefined ? { timings: responseTimings } : {};
      if (body.stream === true && ssePlan !== null) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const parts = ssePlan(reportedModel);
        parts.forEach((part, i) => setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          res.write(part);
          if (i === parts.length - 1) res.end();
        }, 10 * (i + 1)));
        return;
      }
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const f1 = `data: ${JSON.stringify(withModel({ id: "c1", choices: [{ delta: { role: "assistant", content: "hel" } }] }))}\n\n`;
        const f2 = `data: ${JSON.stringify(withModel({ id: "c1", choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] }))}\n\n`;
        const f3 = `data: ${JSON.stringify(withModel({ id: "c1", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }, ...timingsField }))}\n\n`;
        // Split the second frame mid-JSON across two writes to exercise reassembly.
        res.write(f1);
        setTimeout(() => res.write(f2.slice(0, 30)), 10);
        setTimeout(() => {
          res.write(f2.slice(30));
          res.write(f3);
          res.write("data: [DONE]\n\n");
          res.end();
        }, 30);
        return;
      }
      const sendNonStream = (): void => {
        res.writeHead(200, { "content-type": "application/json" });
        if (rawNonStreamBody !== null) {
          res.end(rawNonStreamBody);
          return;
        }
        res.end(
          JSON.stringify(
            withModel({
              id: "cmpl-1",
              choices: [{ index: 0, message: { role: "assistant", content: responseContent ?? "{\"ok\":true}" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
              ...timingsField,
            }),
          ),
        );
      };
      if (responseDelayMs > 0) setTimeout(sendNonStream, responseDelayMs);
      else sendNonStream();
    });
  });
  return new Promise((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      upstreamPort = (upstream.address() as { port: number }).port;
      resolve();
    }),
  );
}

let mintKey: typeof import("../src/homeserver/keystore.js").mintKey;
let lookupKey: typeof import("../src/homeserver/keystore.js").lookupKey;
let resetQuotaWindows: typeof import("../src/homeserver/quota.js").resetQuotaWindows;
let gatewayPort = 0; // enforce
let shadowPort = 0;
let offPort = 0;
const stops: Array<() => Promise<void>> = [];
let runtimeDir = "";
let aliases: Map<string, Set<string>>;
let renderMetrics: () => string;
let mcpRun: (alias: string, mode?: "enforce" | "shadow" | "off", model?: string, backoff?: ModelFailureBackoff) => Promise<{
  r: Awaited<ReturnType<typeof runChatCompletion>>;
  k: { plaintextKey: string };
}>;
const SHADOW_METRIC = "homeserver_served_model_mismatch_shadow_total";

beforeAll(async () => {
  runtimeDir = mkdtempSync(join(tmpdir(), "hs-identity-test-"));
  initDb(join(runtimeDir, "test.db"));
  await startUpstream();
  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "2";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_FEEDBACK_FILE"] = join(runtimeDir, "feedback.jsonl");
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "1000";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000000";
  process.env["HOMESERVER_CALL_TIMEOUT_MS"] = "2000";
  process.env["HOMESERVER_ADMIN_API_KEYS"] = "admin-static-key";

  const ks = await import("../src/homeserver/keystore.js");
  const q = await import("../src/homeserver/quota.js");
  const cfgMod = await import("../src/homeserver/config.js");
  const gw = await import("../src/homeserver/gateway.js");
  mintKey = ks.mintKey;
  lookupKey = ks.lookupKey;
  resetQuotaWindows = q.resetQuotaWindows;
  aliases = new Map([
    [ROSTER, new Set([SERVED_PATH])],
    ["some-other-model", new Set([OTHER_ROSTER_PATH])],
  ]);
  // Explicit, operator-declared roster -> served-identity pairs (config.servedModelAliases).
  const start = async (mode: "enforce" | "shadow" | "off"): Promise<number> => {
    cfgMod.setConfig({ servedModelAliases: aliases, servedModelIdentity: mode, recurrentModelIds: [ROSTER], poisonClearCooldownMs: 1 } as never);
    const handle = await gw.startGateway();
    stops.push(handle.stop);
    return handle.port;
  };
  gatewayPort = await start("enforce");
  shadowPort = await start("shadow");
  offPort = await start("off");
  renderMetrics = (await import("../src/homeserver/metrics.js")).renderMetrics;
  // The roster ID must be in the trusted catalogue for identity checks to apply (canonical ID).
  expect((await (await import("../src/homeserver/catalogue.js")).warmCatalogue()).has(ROSTER)).toBe(true);
});

afterAll(async () => {
  for (const stop of stops) await stop();
  await new Promise<void>((r) => upstream.close(() => r()));
  closeDb();
  rmSync(runtimeDir, { recursive: true, force: true });
});

beforeEach(() => {
  reportedModel = SERVED_PATH;
  omitModel = false;
  ssePlan = null;
  dropConnection = false;
  responseTimings = undefined;
  responseContent = undefined;
  rawNonStreamBody = null;
  responseDelayMs = 0;
  resetQuotaWindows();
});

const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 1 };

async function chat(token: string, extra: Record<string, unknown> = {}, port = gatewayPort): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      model: ROSTER,
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: { name: "r", schema: { type: "object" } } },
      ...extra,
    }),
  });
}

function lastLog(alias: string): { outcome: string; status: number; errorClass: string | null } | null {
  const row = getRequestLog(200).find((r) => r.alias === alias);
  return row ? { outcome: row.outcome, status: row.status, errorClass: row.errorClass } : null;
}

function expectNoServedIdentityLeak(): void {
  const rows = JSON.stringify(getRequestLog(500));
  for (const needle of [SERVED_PATH, UNKNOWN_PATH, OTHER_ROSTER_PATH, "/home/operator"]) {
    expect(rows).not.toContain(needle);
    expect(renderMetrics()).not.toContain(needle);
  }
}

function sseModels(text: string): unknown[] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => (JSON.parse(l.slice(6)) as { model?: unknown }).model);
}

describe("INFER-343 direct non-streaming identity", () => {
  it("a declared alias of the requested roster ID yields the canonical roster ID", async () => {
    const k = mintKey({ alias: "id-alias", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const res = await chat(k.plaintextKey);
    expect(res.status).toBe(200);
    const j = (await res.json()) as { model: string; id: string; choices: unknown[]; usage: { total_tokens: number } };
    expect(j.model).toBe(ROSTER);
    expect(j.id).toBe("cmpl-1");
    expect(j.usage.total_tokens).toBe(10);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBeGreaterThan(0);
  });

  it("an exact roster-ID response is forwarded unchanged", async () => {
    reportedModel = ROSTER;
    const k = mintKey({ alias: "id-exact", tier: "guest" }, DEFAULTS);
    const j = (await (await chat(k.plaintextKey)).json()) as { model: string };
    expect(j.model).toBe(ROSTER);
  });

  it("an undeclared served identity fails closed with a named error, billed zero, no leak", async () => {
    reportedModel = UNKNOWN_PATH;
    const k = mintKey({ alias: "id-unknown", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const res = await chat(k.plaintextKey);
    expect(res.status).toBe(502);
    const text = await res.text();
    const j = JSON.parse(text) as { error: { code: string; type: string; param: string } };
    expect(j.error.code).toBe("upstream_model_mismatch");
    expect(j.error.type).toBe("server_error");
    expect(j.error.param).toBe("model");
    expect(text).not.toContain("/home/operator");
    expect(text).not.toContain(".gguf");
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
    const log = lastLog("id-unknown");
    expect(log).toEqual({ outcome: "upstream_model_mismatch", status: 502, errorClass: "upstream_model_mismatch" });
  });

  it("an alias declared for a DIFFERENT roster ID is not accepted (no cross-model relabel)", async () => {
    reportedModel = OTHER_ROSTER_PATH;
    const k = mintKey({ alias: "id-cross", tier: "guest" }, DEFAULTS);
    const res = await chat(k.plaintextKey);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("upstream_model_mismatch");
  });

  it("a non-string or empty model is a mismatch", async () => {
    const k = mintKey({ alias: "id-garbage", tier: "guest" }, DEFAULTS);
    for (const bad of ["", 42, ["x"], {}]) {
      reportedModel = bad;
      expect((await chat(k.plaintextKey)).status).toBe(502);
    }
  });

  it("an absent model (provenance unavailable) is forwarded unchanged and never invented", async () => {
    omitModel = true;
    const k = mintKey({ alias: "id-absent", tier: "guest" }, DEFAULTS);
    const res = await chat(k.plaintextKey);
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object)).not.toContain("model");
  });
});

describe("INFER-343 direct streaming identity", () => {
  it("rewrites the model of EVERY SSE chunk for a declared alias", async () => {
    const k = mintKey({ alias: "sid-alias", tier: "guest" }, DEFAULTS);
    const res = await chat(k.plaintextKey, { stream: true });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(sseModels(text)).toEqual([ROSTER, ROSTER, ROSTER]);
    expect(text).not.toContain("/home/operator");
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(text).toContain('"content":"hel"');
    expect(text).toContain('"content":"lo"');
  });

  it("an undeclared served identity yields no content frame, a terminal named error frame, billed zero", async () => {
    reportedModel = UNKNOWN_PATH;
    const k = mintKey({ alias: "sid-unknown", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const res = await chat(k.plaintextKey, { stream: true });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('"content":"hel"');
    expect(text).not.toContain("/home/operator");
    expect(text).toContain('"code":"upstream_model_mismatch"');
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
    expect(lastLog("sid-unknown")).toEqual({ outcome: "upstream_model_mismatch", status: 200, errorClass: "upstream_model_mismatch" });
    expectNoServedIdentityLeak();
    // N2: the gateway aborted the upstream itself; a recurrent model must be poison-cleared.
    await vi.waitFor(() => expect(unloadedIds).toContain(ROSTER));
  });

  it("frames without a model are forwarded unchanged", async () => {
    omitModel = true;
    const k = mintKey({ alias: "sid-absent", tier: "guest" }, DEFAULTS);
    const text = await (await chat(k.plaintextKey, { stream: true })).text();
    expect(sseModels(text)).toEqual([undefined, undefined, undefined]);
    expect(text).toContain('"content":"hel"');
  });
});

describe("INFER-343 MCP ask identity", () => {
  const noopInflight = { inc: () => {}, dec: () => {}, current: () => 0 };
  function principalOf(rec: NonNullable<ReturnType<typeof lookupKey>>) {
    return {
      alias: rec.alias,
      tier: rec.tier,
      modelAllowList: rec.modelAllowList,
      limits: { rpm: rec.rpm, tpm: rec.tpm, dailyTokenBudget: rec.dailyTokenBudget },
      maxParallel: rec.maxParallel,
      keyHash: rec.keyHash,
      creditLimit: rec.creditLimit,
    };
  }
  const run = async (alias: string, mode: "enforce" | "shadow" | "off" = "enforce", model = ROSTER, backoff?: ModelFailureBackoff) => {
    const k = mintKey({ alias, tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const cfg = { ...loadConfig(), servedModelAliases: aliases, servedModelIdentity: mode, lmStudioBaseUrl: `http://127.0.0.1:${upstreamPort}/v1` };
    const controller = new AdmissionController({ maxInflight: 2, ownerQueueMaxMs: 1000, retryAfterAtCapSeconds: 2 });
    const r = await runChatCompletion(principalOf(lookupKey(k.plaintextKey)!), cfg, controller, noopInflight, {
      model,
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 16,
    }, undefined, backoff);
    return { r, k };
  };
  mcpRun = run;

  it("accepts a declared alias", async () => {
    const { r } = await run("mcp-id-alias");
    expect(r.ok).toBe(true);
  });

  it("rejects an undeclared served identity, billed zero, without echoing it", async () => {
    reportedModel = UNKNOWN_PATH;
    const { r, k } = await run("mcp-id-unknown");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("upstream_error");
      expect(r.traceErrorClass).toBe("upstream_model_mismatch");
      expect(r.message).not.toContain("/home/operator");
    }
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
  });

  it("accepts an absent model", async () => {
    omitModel = true;
    expect((await run("mcp-id-absent")).r.ok).toBe(true);
  });
});

describe("INFER-343 shadow mode (default rollout)", () => {
  const metricCount = (): number =>
    renderMetrics().split("\n").filter((l) => l.startsWith(SHADOW_METRIC + "{")).reduce((n, l) => n + Number(l.split(" ").pop()), 0);

  it("non-streaming: a declared alias is still rewritten", async () => {
    const k = mintKey({ alias: "sh-alias", tier: "guest" }, DEFAULTS);
    const j = (await (await chat(k.plaintextKey, {}, shadowPort)).json()) as { model: string };
    expect(j.model).toBe(ROSTER);
  });

  it("non-streaming: a mismatch passes through UNCHANGED, is billed, and is counted content-free", async () => {
    reportedModel = UNKNOWN_PATH;
    const k = mintKey({ alias: "sh-unknown", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const before = metricCount();
    const res = await chat(k.plaintextKey, {}, shadowPort);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { model: string }).model).toBe(UNKNOWN_PATH);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBeGreaterThan(0);
    expect(lastLog("sh-unknown")?.outcome).toBe("ok");
    expect(metricCount()).toBe(before + 1);
    expect(renderMetrics()).not.toContain("/home/operator");
  });

  it("streaming: alias rewritten in every frame; a mismatch streams through unchanged and is counted once", async () => {
    const k = mintKey({ alias: "sh-sid", tier: "guest" }, DEFAULTS);
    expect(sseModels(await (await chat(k.plaintextKey, { stream: true }, shadowPort)).text())).toEqual([ROSTER, ROSTER, ROSTER]);
    reportedModel = UNKNOWN_PATH;
    const before = metricCount();
    // Fresh key: the billed-amount assertion must not be satisfied by the earlier request.
    const fresh = mintKey({ alias: "sh-sid-mismatch", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    expect(lookupKey(fresh.plaintextKey)!.creditsUsed).toBe(0);
    const text = await (await chat(fresh.plaintextKey, { stream: true }, shadowPort)).text();
    expect(sseModels(text)).toEqual([UNKNOWN_PATH, UNKNOWN_PATH, UNKNOWN_PATH]);
    expect(text).toContain('"content":"hel"');
    expect(text).not.toContain("upstream_model_mismatch");
    expect(metricCount()).toBe(before + 1);
    expect(lookupKey(fresh.plaintextKey)!.creditsUsed).toBeGreaterThan(0);
  });

  it("MCP ask: mismatch succeeds (billed) and is counted", async () => {
    reportedModel = UNKNOWN_PATH;
    const before = metricCount();
    const { r, k } = await mcpRun("mcp-sh-unknown", "shadow");
    expect(r.ok).toBe(true);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBeGreaterThan(0);
    expect(metricCount()).toBe(before + 1);
  });
});

describe("INFER-343 off mode", () => {
  it("does no inspection or rewrite on any path", async () => {
    const k = mintKey({ alias: "off-k", tier: "guest" }, DEFAULTS);
    const before = renderMetrics();
    expect(((await (await chat(k.plaintextKey, {}, offPort)).json()) as { model: string }).model).toBe(SERVED_PATH);
    expect(sseModels(await (await chat(k.plaintextKey, { stream: true }, offPort)).text())).toEqual([SERVED_PATH, SERVED_PATH, SERVED_PATH]);
    reportedModel = UNKNOWN_PATH;
    const res = await chat(k.plaintextKey, {}, offPort);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { model: string }).model).toBe(UNKNOWN_PATH);
    expect(renderMetrics().split("\n").filter((l) => l.startsWith(SHADOW_METRIC + "{"))).toEqual(
      before.split("\n").filter((l) => l.startsWith(SHADOW_METRIC + "{")),
    );
  });

  it("MCP ask: mismatch succeeds", async () => {
    reportedModel = UNKNOWN_PATH;
    expect((await mcpRun("mcp-off-unknown", "off")).r.ok).toBe(true);
  });
});

describe("INFER-343 canonical roster ID (B1)", () => {
  const metricCount = (): number =>
    renderMetrics().split("\n").filter((l) => l.startsWith(SHADOW_METRIC + "{")).reduce((n, l) => n + Number(l.split(" ").pop()), 0);

  it("canonicalization only ever yields the requested roster ID or the unknown sentinel", async () => {
    const { canonicalizeModelTrusted } = await import("../src/homeserver/catalogue.js");
    expect(canonicalizeModelTrusted(ROSTER, [])).toBe(ROSTER);
    for (const spelling of ["Qwen3-30B-Instruct", ` ${ROSTER}`, "qwen3-30b", "qwen3-30b-instruct\u0000"]) {
      expect(canonicalizeModelTrusted(spelling, [])).toBe("unknown");
    }
  });

  it("shadow: an unresolved spelling is skipped and never counted (no false positives in the rollout signal)", async () => {
    const k = mintKey({ alias: "canon-spell-sh", tier: "guest" }, DEFAULTS);
    const before = metricCount();
    for (const reported of [ROSTER, SERVED_PATH, UNKNOWN_PATH]) {
      reportedModel = reported;
      const res = await chat(k.plaintextKey, { model: "Qwen3-30B-Instruct" }, shadowPort);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { model: string }).model).toBe(reported);
    }
    expect(metricCount()).toBe(before);
  });

  it("MCP shadow: a non-roster spelling is unchecked and never counted", async () => {
    const before = metricCount();
    reportedModel = UNKNOWN_PATH;
    expect((await mcpRun("mcp-spell-mm", "shadow", "Qwen3-30B-Instruct")).r.ok).toBe(true);
    expect(metricCount()).toBe(before);
  });

  it("the canonical roster ID still verifies, rewrites declared aliases and labels the metric", async () => {
    const k = mintKey({ alias: "canon-ok", tier: "guest" }, DEFAULTS);
    reportedModel = ROSTER;
    expect(((await (await chat(k.plaintextKey)).json()) as { model: string }).model).toBe(ROSTER);
    reportedModel = SERVED_PATH;
    expect(((await (await chat(k.plaintextKey)).json()) as { model: string }).model).toBe(ROSTER);
    reportedModel = UNKNOWN_PATH;
    await chat(k.plaintextKey, {}, shadowPort);
    expect(renderMetrics()).toContain(`${SHADOW_METRIC}{model="${ROSTER}"}`);
  });
});

describe("INFER-343 streaming edge cases (enforce)", () => {
  const event = (model: unknown, content: string): string =>
    `data: ${JSON.stringify({ id: "c", model, choices: [{ delta: { content } }] })}\n\n`;

  it("mismatch on a LATER frame: partial content, then the named error frame, billed 0", async () => {
    ssePlan = () => [event(ROSTER, "part"), event(UNKNOWN_PATH, "LEAK"), "data: [DONE]\n\n"];
    const k = mintKey({ alias: "later-mm", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const res = await chat(k.plaintextKey, { stream: true });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"content":"part"');
    expect(text).not.toContain("LEAK");
    expect(text).toContain('"code":"upstream_model_mismatch"');
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
    expect(lastLog("later-mm")).toEqual({ outcome: "upstream_model_mismatch", status: 200, errorClass: "upstream_model_mismatch" });
    expectNoServedIdentityLeak();
  });

  it("an unparsable JSON-looking frame that mentions model is unverifiable and fails closed", async () => {
    ssePlan = () => ['data: {"model": "oops", broken\n\n', "data: [DONE]\n\n"];
    const k = mintKey({ alias: "unparsable", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const text = await (await chat(k.plaintextKey, { stream: true })).text();
    expect(text).toContain('"code":"upstream_model_mismatch"');
    expect(text).not.toContain("oops");
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
  });

  it("CRLF / no-space framing is verified and rewritten end to end", async () => {
    ssePlan = (m) => [`data:${JSON.stringify({ model: m, choices: [{ delta: { content: "x" } }] })}\r\n\r\n`, "data: [DONE]\r\n\r\n"];
    const k = mintKey({ alias: "crlf", tier: "guest" }, DEFAULTS);
    const text = await (await chat(k.plaintextKey, { stream: true })).text();
    expect(text).toContain(`"model":"${ROSTER}"`);
    expect(text).not.toContain("/home/operator");
  });

  it("shadow counts an unverifiable frame once and passes it through", async () => {
    ssePlan = () => ['data: {"model": "oops", broken\n\n', "data: [DONE]\n\n"];
    const k = mintKey({ alias: "unparsable-sh", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const metricBefore = renderMetrics().split("\n").filter((l) => l.startsWith(SHADOW_METRIC + "{")).join("");
    const text = await (await chat(k.plaintextKey, { stream: true }, shadowPort)).text();
    expect(text).toContain("oops");
    expect(renderMetrics().split("\n").filter((l) => l.startsWith(SHADOW_METRIC + "{")).join("")).not.toBe(metricBefore);
  });
});

describe("INFER-343 enforce never forwards an unverified identity (unresolved roster ID)", () => {
  const SPELLING = "Qwen3-30B-Instruct"; // not an exact roster ID -> canonical "unknown"
  const body = (model: string) => ({ model });

  it("non-stream: the requested string as reported passes; anything else fails closed, billed 0", async () => {
    const k = mintKey({ alias: "unres-ns", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    reportedModel = SPELLING;
    const ok = await chat(k.plaintextKey, body(SPELLING));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { model: string }).model).toBe(SPELLING);
    const paid = lookupKey(k.plaintextKey)!.creditsUsed;
    for (const other of [ROSTER, SERVED_PATH, UNKNOWN_PATH]) {
      reportedModel = other;
      const res = await chat(k.plaintextKey, body(SPELLING));
      expect(res.status).toBe(502);
      const text = await res.text();
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("upstream_model_mismatch");
      expect(text).not.toContain("/home/operator");
    }
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(paid);
    expect(lastLog("unres-ns")?.outcome).toBe("upstream_model_mismatch");
  });

  it("an alias declared for the exact requested string passes and is rewritten to it", async () => {
    aliases.set(SPELLING, new Set([SERVED_PATH]));
    try {
      const k = mintKey({ alias: "unres-alias", tier: "guest" }, DEFAULTS);
      reportedModel = SERVED_PATH;
      expect(((await (await chat(k.plaintextKey, body(SPELLING))).json()) as { model: string }).model).toBe(SPELLING);
      expect(sseModels(await (await chat(k.plaintextKey, { ...body(SPELLING), stream: true })).text())).toEqual([SPELLING, SPELLING, SPELLING]);
    } finally {
      aliases.delete(SPELLING);
    }
  });

  it("an absent model still passes", async () => {
    omitModel = true;
    const k = mintKey({ alias: "unres-absent", tier: "guest" }, DEFAULTS);
    expect((await chat(k.plaintextKey, body(SPELLING))).status).toBe(200);
  });

  it("stream: the requested string passes; anything else ends with the named terminal frame, billed 0", async () => {
    const k = mintKey({ alias: "unres-st", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    reportedModel = SPELLING;
    expect(sseModels(await (await chat(k.plaintextKey, { ...body(SPELLING), stream: true })).text())).toEqual([SPELLING, SPELLING, SPELLING]);
    const paid = lookupKey(k.plaintextKey)!.creditsUsed;
    reportedModel = UNKNOWN_PATH;
    const text = await (await chat(k.plaintextKey, { ...body(SPELLING), stream: true })).text();
    expect(text).toContain('"code":"upstream_model_mismatch"');
    expect(text).not.toContain('"content":"hel"');
    expect(text).not.toContain("/home/operator");
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(paid);
  });

  it("MCP: the requested string passes; anything else is ok:false, billed 0", async () => {
    reportedModel = SPELLING;
    expect((await mcpRun("unres-mcp-ok", "enforce", SPELLING)).r.ok).toBe(true);
    reportedModel = ROSTER;
    const { r, k } = await mcpRun("unres-mcp-bad", "enforce", SPELLING);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.traceErrorClass).toBe("upstream_model_mismatch");
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
  });

  it("cold catalogue (roster ID requested, canonical unknown): same behaviour", async () => {
    const cat = await import("../src/homeserver/catalogue.js");
    const k = mintKey({ alias: "cold-cat", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    try {
      cat.resetCatalogueCache();
      reportedModel = UNKNOWN_PATH;
      const res = await chat(k.plaintextKey); // requests ROSTER while the catalogue is cold
      expect(res.status).toBe(502);
      expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
      await cat.warmCatalogue();
      cat.resetCatalogueCache();
      reportedModel = ROSTER;
      expect((await chat(k.plaintextKey)).status).toBe(200);
    } finally {
      await cat.warmCatalogue();
    }
  });

  it("off: unresolved requests are not inspected", async () => {
    reportedModel = UNKNOWN_PATH;
    const k = mintKey({ alias: "unres-off", tier: "guest" }, DEFAULTS);
    expect((await chat(k.plaintextKey, body(SPELLING), offPort)).status).toBe(200);
  });
});

describe("INFER-343 identity mismatches never feed the failure breaker (NB1)", () => {
  it("HTTP: the breaker is live in this harness (control): eligible failures open it", async () => {
    const k = mintKey({ alias: "breaker-control", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    dropConnection = true;
    for (let i = 0; i < FAILURE_THRESHOLD; i++) expect((await chat(k.plaintextKey)).status).toBe(502);
    dropConnection = false;
    const res = await chat(k.plaintextKey);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("model_temporarily_unavailable");
  });

  it("HTTP: more than the breaker threshold of enforce mismatches never opens it", async () => {
    const k = mintKey({ alias: "breaker-http", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    reportedModel = UNKNOWN_PATH;
    for (let i = 0; i < FAILURE_THRESHOLD * 2; i++) expect((await chat(k.plaintextKey)).status).toBe(502);
    reportedModel = ROSTER;
    expect((await chat(k.plaintextKey)).status).toBe(200);
  });

  it("MCP: the backoff parameter is wired (control): a tripped backoff short-circuits ask", async () => {
    const tripped = new ModelFailureBackoff([ROSTER]);
    for (let i = 0; i < FAILURE_THRESHOLD; i++) tripped.recordFailure(ROSTER, "upstream_unavailable");
    expect(tripped.observe(ROSTER)).not.toBeNull();
    const { r } = await mcpRun("breaker-mcp-control", "enforce", ROSTER, tripped);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("model_temporarily_unavailable");
  });

  it("MCP: more than the threshold of mismatches (code upstream_error) leave the breaker closed", async () => {
    const backoff = new ModelFailureBackoff([ROSTER]);
    reportedModel = UNKNOWN_PATH;
    for (let i = 0; i < FAILURE_THRESHOLD * 2; i++) {
      const { r } = await mcpRun(`breaker-mcp-${i}`, "enforce", ROSTER, backoff);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("upstream_error");
    }
    expect(backoff.observe(ROSTER)).toBeNull();
    reportedModel = ROSTER;
    expect((await mcpRun("breaker-mcp-ok", "enforce", ROSTER, backoff)).r.ok).toBe(true);
  });
});

describe("INFER-343 enforce with no usable requested model (unverifiable)", () => {
  const raw = (token: string, body: Record<string, unknown>, port = gatewayPort): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
    });

  it('model "" reaches the upstream: any reported model fails closed, absent passes (non-stream and stream)', async () => {
    const k = mintKey({ alias: "empty-model", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    reportedModel = SERVED_PATH;
    const bad = await raw(k.plaintextKey, { model: "" });
    expect(bad.status).toBe(502);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("upstream_model_mismatch");
    const st = await (await raw(k.plaintextKey, { model: "", stream: true })).text();
    expect(st).toContain('"code":"upstream_model_mismatch"');
    expect(st).not.toContain('"content":"hel"');
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
    omitModel = true;
    expect((await raw(k.plaintextKey, { model: "" })).status).toBe(200);
  });

  it("a missing or non-string model never reaches the upstream unresolved: the gateway substitutes the default roster model first", async () => {
    // parseChatBody maps non-strings to null; for an empty allow-list the gateway then picks a
    // server-chosen roster model and rewrites the body BEFORE the upstream call, so the identity
    // subject is that resolved roster ID (verified, alias rewritten), not an unverifiable one.
    const k = mintKey({ alias: "missing-model", tier: "guest" }, DEFAULTS);
    for (const body of [{}, { model: 42 }, { model: null }]) {
      reportedModel = SERVED_PATH;
      const ok = await raw(k.plaintextKey, body);
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { model: string }).model).toBe(ROSTER);
      reportedModel = UNKNOWN_PATH;
      expect((await raw(k.plaintextKey, body)).status).toBe(502);
    }
  });

  it("with a non-empty allow-list a missing model is rejected (403) before any upstream call", async () => {
    const k = mintKey({ alias: "allow-omit", tier: "guest", modelAllowList: [ROSTER] }, DEFAULTS);
    reportedModel = SERVED_PATH;
    const res = await raw(k.plaintextKey, {});
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("model_not_allowed");
  });

  it("MCP ask without a usable model while the catalogue is cold: any reported model fails closed", async () => {
    const cat = await import("../src/homeserver/catalogue.js");
    try {
      cat.resetCatalogueCache();
      reportedModel = SERVED_PATH;
      const { r, k } = await mcpRun("mcp-empty-model", "enforce", "");
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.traceErrorClass).toBe("upstream_model_mismatch");
      expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
      omitModel = true;
      expect((await mcpRun("mcp-empty-model-absent", "enforce", "")).r.ok).toBe(true);
    } finally {
      await cat.warmCatalogue();
    }
  });
});

describe("INFER-343 client-supplied model strings never become labels or log fields (N1)", () => {
  it("an unresolvable, hostile model string used as the enforce subject appears nowhere in metrics or the request log", async () => {
    const HOSTILE = 'evil"} injected_metric{x="y\nFAKE_LOG_LINE';
    const k = mintKey({ alias: "hostile-model", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    for (const [port, reported] of [[gatewayPort, HOSTILE], [gatewayPort, SERVED_PATH], [shadowPort, UNKNOWN_PATH]] as const) {
      reportedModel = reported;
      await chat(k.plaintextKey, { model: HOSTILE }, port);
      await chat(k.plaintextKey, { model: HOSTILE, stream: true }, port);
    }
    const metrics = renderMetrics();
    const rows = JSON.stringify(getRequestLog(500));
    for (const needle of ["injected_metric", "FAKE_LOG_LINE", "evil"]) {
      expect(metrics).not.toContain(needle);
      expect(rows).not.toContain(needle);
    }
    // the shadow counter, if present, is only ever labelled with the resolved roster ID
    for (const line of metrics.split("\n").filter((l) => l.startsWith(SHADOW_METRIC + "{"))) {
      expect(line).toMatch(new RegExp(`^${SHADOW_METRIC}\\{model="[A-Za-z0-9._:-]+"\\} \\d+$`));
    }
  });
});

describe("INFER-648 per-request timings and X-Served-Model header", () => {
  it("populates prefill/decode timings and token counts for non-streaming chat completions", async () => {
    responseTimings = { prompt_n: 120, prompt_ms: 456.7, predicted_n: 34, predicted_ms: 890.2 };
    const k = mintKey({ alias: "t-ns-ok", tier: "guest" }, DEFAULTS);
    const res = await chat(k.plaintextKey);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-served-model")).toBe(ROSTER);
    const entry = getRequestLog(50).find((r) => r.alias === "t-ns-ok");
    expect(entry?.prefillTokens).toBe(120);
    expect(entry?.prefillMs).toBe(456.7);
    expect(entry?.decodeTokens).toBe(34);
    expect(entry?.decodeMs).toBe(890.2);
  });

  it("populates prefill/decode timings and token counts for streaming chat completions and sets X-Served-Model before first byte", async () => {
    responseTimings = { prompt_n: 210, prompt_ms: 1500.5, predicted_n: 18, predicted_ms: 320.25 };
    const k = mintKey({ alias: "t-st-ok", tier: "guest" }, DEFAULTS);
    const res = await chat(k.plaintextKey, { stream: true });
    expect(res.status).toBe(200);
    // Header is present on the initial HTTP response before the stream body is consumed.
    expect(res.headers.get("x-served-model")).toBe(ROSTER);
    const text = await res.text();
    expect(text).toContain('"content":"hel"');
    const entry = getRequestLog(50).find((r) => r.alias === "t-st-ok");
    expect(entry?.prefillTokens).toBe(210);
    expect(entry?.prefillMs).toBe(1500.5);
    expect(entry?.decodeTokens).toBe(18);
    expect(entry?.decodeMs).toBe(320.25);
  });

  it("extracts timings from an earlier SSE frame when the trailing usage frame omits timings", async () => {
    ssePlan = (m) => [
      `data: ${JSON.stringify({ id: "c1", model: m, choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], timings: { prompt_n: 11, prompt_ms: 22.5, predicted_n: 3, predicted_ms: 44.5 } })}\n\n`,
      `data: ${JSON.stringify({ id: "c1", model: m, choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const k = mintKey({ alias: "t-st-split-timings", tier: "guest" }, DEFAULTS);
    const res = await chat(k.plaintextKey, { stream: true });
    expect(res.status).toBe(200);
    await res.text();
    const entry = getRequestLog(50).find((r) => r.alias === "t-st-split-timings");
    expect(entry?.prefillTokens).toBe(11);
    expect(entry?.prefillMs).toBe(22.5);
    expect(entry?.decodeTokens).toBe(3);
    expect(entry?.decodeMs).toBe(44.5);
  });

  it("leaves timing columns NULL when upstream omits timings (non-streaming and streaming) or returns invalid values", async () => {
    const k = mintKey({ alias: "t-ns-null", tier: "guest" }, DEFAULTS);
    await chat(k.plaintextKey);
    const ns = getRequestLog(50).find((r) => r.alias === "t-ns-null");
    expect(ns?.prefillMs).toBeNull();
    expect(ns?.decodeMs).toBeNull();
    expect(ns?.prefillTokens).toBeNull();
    expect(ns?.decodeTokens).toBeNull();

    const ks = mintKey({ alias: "t-st-null", tier: "guest" }, DEFAULTS);
    const sr = await chat(ks.plaintextKey, { stream: true });
    await sr.text();
    const st = getRequestLog(50).find((r) => r.alias === "t-st-null");
    expect(st?.prefillMs).toBeNull();
    expect(st?.decodeMs).toBeNull();
    expect(st?.prefillTokens).toBeNull();
    expect(st?.decodeTokens).toBeNull();

    responseTimings = { prompt_n: 1.5, prompt_ms: -10, predicted_n: "bad", predicted_ms: null };
    const kb = mintKey({ alias: "t-ns-bad", tier: "guest" }, DEFAULTS);
    await chat(kb.plaintextKey);
    const bad = getRequestLog(50).find((r) => r.alias === "t-ns-bad");
    expect(bad?.prefillMs).toBeNull();
    expect(bad?.decodeMs).toBeNull();
    expect(bad?.prefillTokens).toBeNull();
    expect(bad?.decodeTokens).toBeNull();
  });

  it("records queue_wait_ms when an owner request queues behind busy slots", async () => {
    responseDelayMs = 60;
    const owner = mintKey({ alias: "t-queue-owner", tier: "owner", maxParallel: 4 }, { ...DEFAULTS, maxParallel: 4 });
    // HOMESERVER_MAX_INFLIGHT=2: 3 concurrent owner requests force at least one to wait in the owner queue.
    const responses = await Promise.all([
      chat(owner.plaintextKey),
      chat(owner.plaintextKey),
      chat(owner.plaintextKey),
    ]);
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const entries = getRequestLog(50).filter((r) => r.alias === "t-queue-owner");
    expect(entries.length).toBe(3);
    expect(entries.some((r) => typeof r.queueWaitMs === "number" && r.queueWaitMs > 5)).toBe(true);
  });

  it("omits X-Served-Model for untrusted client model strings, non-streaming shadow mismatches, off mode, and 502 mismatches", async () => {
    const SPELLING = "Qwen3-30B-Instruct";
    const HOSTILE = 'evil"} injected_header';
    const k = mintKey({ alias: "h-untrusted", tier: "guest" }, DEFAULTS);

    // enforce: untrusted client spelling echoed by backend is never echoed in X-Served-Model.
    reportedModel = SPELLING;
    const r1 = await chat(k.plaintextKey, { model: SPELLING }, gatewayPort);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-served-model")).toBeNull();

    // enforce: hostile client string echoed by backend is never echoed in X-Served-Model.
    reportedModel = HOSTILE;
    const r2 = await chat(k.plaintextKey, { model: HOSTILE, stream: true }, gatewayPort);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-served-model")).toBeNull();
    await r2.text();

    // shadow: unresolved client spelling omits X-Served-Model.
    reportedModel = ROSTER;
    const r3 = await chat(k.plaintextKey, { model: SPELLING }, shadowPort);
    expect(r3.status).toBe(200);
    expect(r3.headers.get("x-served-model")).toBeNull();

    // shadow: non-streaming mismatch omits X-Served-Model rather than contradicting the backend.
    reportedModel = UNKNOWN_PATH;
    const r4 = await chat(k.plaintextKey, {}, shadowPort);
    expect(r4.status).toBe(200);
    expect(r4.headers.get("x-served-model")).toBeNull();

    // enforce: non-streaming mismatch (502) omits X-Served-Model.
    const r5 = await chat(k.plaintextKey, {}, gatewayPort);
    expect(r5.status).toBe(502);
    expect(r5.headers.get("x-served-model")).toBeNull();

    // off: identity checking is disabled, so X-Served-Model is omitted.
    reportedModel = ROSTER;
    const r6 = await chat(k.plaintextKey, {}, offPort);
    expect(r6.status).toBe(200);
    expect(r6.headers.get("x-served-model")).toBeNull();

    // shadow: verified alias sets canonical roster ID in X-Served-Model (not the raw served path).
    reportedModel = SERVED_PATH;
    const r7 = await chat(k.plaintextKey, {}, shadowPort);
    expect(r7.status).toBe(200);
    expect(r7.headers.get("x-served-model")).toBe(ROSTER);

    // shadow: streaming mismatch still sends X-Served-Model (gateway's routed roster identity)
    // before the first SSE byte and completes normally without upstream_model_mismatch.
    reportedModel = UNKNOWN_PATH;
    const r8 = await chat(k.plaintextKey, { stream: true }, shadowPort);
    expect(r8.status).toBe(200);
    expect(r8.headers.get("x-served-model")).toBe(ROSTER);
    const r8Text = await r8.text();
    expect(r8Text).toContain('"content":"hel"');
    expect(r8Text).toContain("data: [DONE]");
    expect(r8Text).not.toContain("upstream_model_mismatch");
  });

  it("retains extracted timings on a non-streaming degenerate completion while billing zero", async () => {
    responseContent = "?".repeat(405);
    responseTimings = { prompt_n: 80, prompt_ms: 123.5, predicted_n: 405, predicted_ms: 987.25 };
    const k = mintKey({ alias: "t-ns-degenerate", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const res = await chat(k.plaintextKey);
    expect(res.status).toBe(200);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
    const entry = getRequestLog(50).find((r) => r.alias === "t-ns-degenerate");
    expect(entry?.outcome).toBe("degenerate");
    expect(entry?.prefillTokens).toBe(80);
    expect(entry?.prefillMs).toBe(123.5);
    expect(entry?.decodeTokens).toBe(405);
    expect(entry?.decodeMs).toBe(987.25);
  });

  it("rejects unsafe integer token counts (1e30 -> NULL) and normalises -0 timings to 0", async () => {
    responseTimings = { prompt_n: 1e30, prompt_ms: 12.5, predicted_n: 1e30, predicted_ms: 34.5 };
    const kUnsafe = mintKey({ alias: "t-ns-unsafe-int", tier: "guest" }, DEFAULTS);
    const rUnsafe = await chat(kUnsafe.plaintextKey);
    expect(rUnsafe.status).toBe(200);
    const unsafeEntry = getRequestLog(50).find((r) => r.alias === "t-ns-unsafe-int");
    expect(unsafeEntry?.prefillTokens).toBeNull();
    expect(unsafeEntry?.decodeTokens).toBeNull();
    expect(unsafeEntry?.prefillMs).toBe(12.5);
    expect(unsafeEntry?.decodeMs).toBe(34.5);

    rawNonStreamBody = JSON.stringify({
      id: "cmpl-negzero",
      model: ROSTER,
      choices: [{ index: 0, message: { role: "assistant", content: "{\"ok\":true}" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    }).replace(
      "\"usage\":",
      "\"timings\":{\"prompt_n\":-0,\"prompt_ms\":-0,\"predicted_n\":-0,\"predicted_ms\":-0},\"usage\":",
    );
    const kNegZero = mintKey({ alias: "t-ns-negzero", tier: "guest" }, DEFAULTS);
    const rNegZero = await chat(kNegZero.plaintextKey);
    expect(rNegZero.status).toBe(200);
    const nzEntry = getRequestLog(50).find((r) => r.alias === "t-ns-negzero");
    expect(Object.is(nzEntry?.prefillTokens, 0)).toBe(true);
    expect(Object.is(nzEntry?.decodeTokens, 0)).toBe(true);
    expect(Object.is(nzEntry?.prefillMs, 0)).toBe(true);
    expect(Object.is(nzEntry?.decodeMs, 0)).toBe(true);
  });

  it("emits X-Served-Model directly from cfg.orin.model on Orin unless off or empty/unknown/none", async () => {
    const orinServer = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: { content: "orin ok" }, prompt_eval_count: 4, eval_count: 2 }));
      });
    });
    await new Promise<void>((resolve) => orinServer.listen(0, "127.0.0.1", () => resolve()));
    const orinPort = (orinServer.address() as { port: number }).port;
    const orinUrl = `http://127.0.0.1:${orinPort}`;

    const cfgMod = await import("../src/homeserver/config.js");
    const gw = await import("../src/homeserver/gateway.js");
    const prev = loadConfig();
    const cases: Array<{ label: string; model: string; mode: "enforce" | "off"; expected: string | null }> = [
      { label: "configured-enforce", model: "orin-only-model", mode: "enforce", expected: "orin-only-model" },
      { label: "configured-off", model: "orin-only-model", mode: "off", expected: null },
      { label: "unknown", model: "unknown", mode: "enforce", expected: null },
      { label: "none", model: "none", mode: "enforce", expected: null },
      { label: "empty", model: "", mode: "enforce", expected: null },
      { label: "whitespace", model: "   ", mode: "enforce", expected: null },
    ];
    try {
      for (const c of cases) {
        cfgMod.setConfig({
          orin: { url: orinUrl, model: c.model, eligibleTaskTypes: [], healthTimeoutMs: 500 },
          servedModelIdentity: c.mode,
          servedModelAliases: aliases,
          recurrentModelIds: [ROSTER],
          poisonClearCooldownMs: 1,
        } as never);
        const handle = await gw.startGateway();
        try {
          const k = mintKey({ alias: `h-orin-${c.label}`, tier: "owner", creditLimit: 1_000_000 }, DEFAULTS);
          const res = await fetch(`http://127.0.0.1:${handle.port}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${k.plaintextKey}` },
            body: JSON.stringify({
              node: "orin",
              model: c.model,
              messages: [{ role: "user", content: "hi" }],
            }),
          });
          expect(res.status, c.label).toBe(200);
          expect(res.headers.get("x-served-model"), c.label).toBe(c.expected);
        } finally {
          await handle.stop();
        }
      }
    } finally {
      cfgMod.setConfig({
        orin: prev.orin,
        servedModelIdentity: prev.servedModelIdentity,
        servedModelAliases: prev.servedModelAliases,
        recurrentModelIds: prev.recurrentModelIds,
        poisonClearCooldownMs: prev.poisonClearCooldownMs,
      } as never);
      await new Promise<void>((resolve) => orinServer.close(() => resolve()));
    }
  });
});
