import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AdmissionController } from "../src/homeserver/admission.js";
import { loadConfig, type HomeserverConfig } from "../src/homeserver/config.js";
import {
  matchPromptUtilityRoute,
  promptUtilityPayload,
  promptUtilityResult,
  runPromptUtility,
  type PromptUtilityPrincipal,
} from "../src/homeserver/prompt-utils.js";
import { admitHostMemoryWithLease } from "../src/homeserver/host-memory-admission.js";
import { checkQuota, recordUsage } from "../src/homeserver/quota.js";

vi.mock("../src/homeserver/quota.js", () => ({ checkQuota: vi.fn(), recordUsage: vi.fn() }));
vi.mock("../src/homeserver/host-memory-admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/homeserver/host-memory-admission.js")>()),
  admitHostMemoryWithLease: vi.fn(),
}));

const MODEL = "qwen4-35b-a3b-q8-swarm";
const BASE = "http://127.0.0.1:4321/v1";
const swarm: PromptUtilityPrincipal = {
  alias: "agent-swarm-test", tier: "guest", scope: "inference", modelAllowList: [MODEL],
  limits: { rpm: 60, tpm: 300_000, dailyTokenBudget: 0 }, maxParallel: 1,
};
const other: PromptUtilityPrincipal = { ...swarm, alias: "other", modelAllowList: [] };

function cfg(): HomeserverConfig {
  const base = loadConfig();
  return { ...base, backend: "llamaswap", lmStudioBaseUrl: BASE, grantOnlyModels: [MODEL],
    hostMemoryAdmission: { ...base.hostMemoryAdmission, mode: "off" } };
}
const inflight = () => { let n = 0; return { inc: () => { n += 1; }, dec: () => { n -= 1; }, current: () => n, count: () => n }; };
const controller = () => new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 50, retryAfterAtCapSeconds: 3 });
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

const saved = process.env["LLAMASWAP_BASE_URL"];
beforeAll(() => { delete process.env["LLAMASWAP_BASE_URL"]; });
afterAll(() => { if (saved === undefined) delete process.env["LLAMASWAP_BASE_URL"]; else process.env["LLAMASWAP_BASE_URL"] = saved; });
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(checkQuota).mockReturnValue({ ok: true, snapshot: { rpmUsed: 1, rpmLimit: 60, tpmUsed: 0, tpmLimit: 300_000, dailyUsed: 0, dailyLimit: 0, resetSeconds: 60 },
    reservation: { alias: swarm.alias, eventId: "e", reservedDaily: 0, day: "2026-12-18" } } as ReturnType<typeof checkQuota>);
  vi.mocked(admitHostMemoryWithLease).mockResolvedValue({ rejection: null, lease: null });
});

describe("prompt utility routes", () => {
  it("matches only the two utilities under /v1/models/{id}", () => {
    expect(matchPromptUtilityRoute(`/v1/models/${MODEL}/apply-template`)).toEqual({ rawModel: MODEL, kind: "apply-template" });
    expect(matchPromptUtilityRoute(`/v1/models/${MODEL}/tokenize`)).toEqual({ rawModel: MODEL, kind: "tokenize" });
    expect(matchPromptUtilityRoute(`/v1/models/${MODEL}/completion`)).toBeNull();
    expect(matchPromptUtilityRoute(`/v1/models/a/b/tokenize`)).toBeNull();
    // Decoding (and its 400) is the gateway's job; the route still matches.
    expect(matchPromptUtilityRoute(`/v1/models/%E0/tokenize`)).toEqual({ rawModel: "%E0", kind: "tokenize" });
  });
});

describe("payloads", () => {
  it("forwards a chat body to apply-template without gateway-only fields", () => {
    const r = promptUtilityPayload("apply-template", {
      model: MODEL, messages: [{ role: "user", content: "hi" }], tools: [{ type: "function" }], tool_choice: "auto",
      stream: true, stream_options: {}, id_slot: 2, chat_template_kwargs: { enable_thinking: false },
    }, MODEL);
    expect(r).toEqual({ ok: true, payload: { messages: [{ role: "user", content: "hi" }], tools: [{ type: "function" }], tool_choice: "auto",
      chat_template_kwargs: { enable_thinking: false } } });
    expect(promptUtilityPayload("apply-template", { messages: [] }, MODEL).ok).toBe(false);
    expect(promptUtilityPayload("apply-template", [1], MODEL).ok).toBe(false);
  });

  it("counts what chat completions sends: tool_choice none drops the tools (INFER-608)", () => {
    const msgs = [{ role: "user", content: "hi" }];
    expect(promptUtilityPayload("apply-template", { messages: msgs, tools: [{ type: "function" }], tool_choice: "none" }, MODEL))
      .toEqual({ ok: true, payload: { messages: msgs } });
  });

  it("refuses a chat body for another model or runtime", () => {
    const msgs = [{ role: "user", content: "hi" }];
    expect(promptUtilityPayload("apply-template", { model: "other", messages: msgs }, MODEL).ok).toBe(false);
    expect(promptUtilityPayload("apply-template", { node: "orin", messages: msgs }, MODEL).ok).toBe(false);
    expect(promptUtilityPayload("apply-template", { node: "m5", messages: msgs }, MODEL).ok).toBe(true);
    const image = [{ role: "user", content: [{ type: "text", text: "x" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] }];
    expect(promptUtilityPayload("apply-template", { messages: image }, MODEL).ok).toBe(false);
    expect(promptUtilityPayload("apply-template", { messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }, MODEL).ok).toBe(true);
  });

  it("allows only content and the three native flags for tokenize", () => {
    expect(promptUtilityPayload("tokenize", { content: "x", add_special: true, with_pieces: false }, MODEL))
      .toEqual({ ok: true, payload: { content: "x", add_special: true, with_pieces: false } });
    expect(promptUtilityPayload("tokenize", { content: "x", model: MODEL }, MODEL).ok).toBe(false);
    expect(promptUtilityPayload("tokenize", { content: 3 }, MODEL).ok).toBe(false);
    expect(promptUtilityPayload("tokenize", { content: "x", add_special: "yes" }, MODEL).ok).toBe(false);
  });

  it("returns only the native result fields and refuses any other shape", () => {
    expect(promptUtilityResult("apply-template", { prompt: "<|im_start|>", extra: 1 })).toEqual({ prompt: "<|im_start|>" });
    expect(promptUtilityResult("tokenize", { tokens: [1, 2, 3] })).toEqual({ tokens: [1, 2, 3] });
    expect(promptUtilityResult("tokenize", { tokens: [{ id: 7, piece: "a" }, { id: 8, piece: [32] }] })).not.toBeNull();
    expect(promptUtilityResult("tokenize", { tokens: [-1] })).toBeNull();
    expect(promptUtilityResult("tokenize", { tokens: "1,2" })).toBeNull();
    expect(promptUtilityResult("apply-template", { prompt: 1 })).toBeNull();
  });
});

describe("runPromptUtility", () => {
  const run = (kind: "apply-template" | "tokenize", body: unknown, principal = swarm, fetchImpl?: typeof fetch) =>
    runPromptUtility(kind, MODEL, body, { cfg: cfg(), principal, controller: controller(), inflight: inflight(), ...(fetchImpl ? { fetchImpl } : {}) });

  it("calls the model's own llama-swap upstream and returns the exact native answer", async () => {
    const f = vi.fn(async () => json({ tokens: [1, 2, 3] }));
    const out = await run("tokenize", { content: "hello", add_special: true }, swarm, f as unknown as typeof fetch);
    expect(out).toEqual({ ok: true, body: { tokens: [1, 2, 3] } });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://127.0.0.1:4321/upstream/${MODEL}/tokenize`);
    expect(JSON.parse(init.body as string)).toEqual({ content: "hello", add_special: true });
    expect(checkQuota).toHaveBeenCalledWith(swarm.alias, swarm.limits, 0);
    expect(recordUsage).toHaveBeenCalledWith(swarm.alias, 0, expect.any(Number), expect.anything());
  });

  it("keeps grant-only models closed to keys without the grant, before quota or upstream", async () => {
    const f = vi.fn();
    const out = await run("apply-template", { messages: [{ role: "user", content: "x" }] }, other, f as unknown as typeof fetch);
    expect(out).toMatchObject({ ok: false, code: "model_not_allowed" });
    expect(f).not.toHaveBeenCalled();
    expect(checkQuota).not.toHaveBeenCalled();
  });

  it("refuses when host memory admission refuses, without calling upstream", async () => {
    vi.mocked(admitHostMemoryWithLease).mockResolvedValue({ rejection: { code: "m5_memory_busy", message: "busy", retryAfterSeconds: 30 }, lease: null } as Awaited<ReturnType<typeof admitHostMemoryWithLease>>);
    const f = vi.fn();
    const out = await run("tokenize", { content: "x" }, swarm, f as unknown as typeof fetch);
    expect(out).toMatchObject({ ok: false, code: "m5_memory_busy", retryAfterSeconds: 30 });
    expect(f).not.toHaveBeenCalled();
  });

  it("never estimates: a missing endpoint or a wrong shape is an error", async () => {
    expect(await run("tokenize", { content: "x" }, swarm, (async () => json({}, 404)) as unknown as typeof fetch))
      .toMatchObject({ ok: false, code: "upstream_unavailable" });
    expect(await run("apply-template", { messages: [{ role: "user", content: "x" }] }, swarm, (async () => json({ text: "x" })) as unknown as typeof fetch))
      .toMatchObject({ ok: false, code: "upstream_unavailable" });
    expect(await run("tokenize", { content: "x" }, swarm, (async () => json({ error: "bad" }, 400)) as unknown as typeof fetch))
      .toMatchObject({ ok: false, code: "invalid_request_error" });
  });

  it("stops the upstream call when the caller disconnects", async () => {
    const gone = new AbortController();
    const f = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      gone.abort();
    }));
    const out = await runPromptUtility("tokenize", MODEL, { content: "x" }, { cfg: cfg(), principal: swarm, controller: controller(), inflight: inflight(),
      clientClosed: gone.signal, fetchImpl: f as unknown as typeof fetch });
    expect(out).toMatchObject({ ok: false, code: "client_closed" });
  });

  it("refuses an over-limit rate before admission", async () => {
    vi.mocked(checkQuota).mockReturnValue({ ok: false, retryAfterSeconds: 7 } as unknown as ReturnType<typeof checkQuota>);
    const f = vi.fn();
    expect(await run("tokenize", { content: "x" }, swarm, f as unknown as typeof fetch)).toMatchObject({ ok: false, code: "rate_limit_exceeded", retryAfterSeconds: 7 });
    expect(f).not.toHaveBeenCalled();
  });
});
