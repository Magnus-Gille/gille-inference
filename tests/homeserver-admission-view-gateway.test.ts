import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";

/**
 * INFER-638: GET /admin/admission over the live gateway.
 *   • admin-only, with the same denial as /admin/maintenance for other keys;
 *   • shows a request held in flight by alias, model and route;
 *   • never carries request content (a unique prompt marker must not appear).
 */

const PROMPT_MARKER = "INFER638-SECRET-PROMPT-MARKER";

let upstream: Server;
let upstreamPort = 0;
let holdUpstream: (() => void) | null = null;
let upstreamEntered: (() => void) | null = null;
let catalogueFetches = 0;

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    // llama-swap catalogue: the server-owned model ids the admin view may show.
    if (req.method === "GET" && req.url === "/v1/models") {
      catalogueFetches++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m1", object: "model" }] }));
      return;
    }
    if (req.method === "GET" && req.url === "/running") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: [] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const reply = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "cmpl-1",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }));
      };
      if (Buffer.concat(chunks).toString("utf8").includes(PROMPT_MARKER)) {
        holdUpstream = reply;
        upstreamEntered?.();
      } else {
        reply();
      }
    });
  });
  return new Promise((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      upstreamPort = (upstream.address() as { port: number }).port;
      resolve();
    })
  );
}

let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
let adminKey = "";
let ownerInferenceKey = "";
let guestKey = "";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-admission-view-test-"));
  initDb(join(dir, "test.db"));
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_BACKEND"] = "llamaswap";
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "2";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "1000";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000000";
  delete process.env["HOMESERVER_MAINTENANCE_MODE"];
  delete process.env["HOMESERVER_API_KEYS"];
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];

  const ks = await import("../src/homeserver/keystore.js");
  const defs = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };
  adminKey = ks.mintKey({ alias: "view-admin", tier: "owner", scope: "admin" }, defs).plaintextKey;
  ownerInferenceKey = ks.mintKey({ alias: "view-owner", tier: "owner" }, defs).plaintextKey;
  guestKey = ks.mintKey({ alias: "view-guest", tier: "guest", modelAllowList: ["m1"] }, defs).plaintextKey;

  const gw = await import("../src/homeserver/gateway.js");
  const handle = await gw.startGateway();
  await (await import("../src/homeserver/catalogue.js")).warmCatalogue();
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  holdUpstream?.();
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => upstream.close(() => r()));
});

function url(path: string): string {
  return `http://127.0.0.1:${gatewayPort}${path}`;
}
function auth(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}`, "content-type": "application/json" };
}

describe("GET /admin/admission (INFER-638)", () => {
  it("denies non-admin keys exactly like /admin/maintenance", async () => {
    for (const key of [guestKey, ownerInferenceKey]) {
      const view = await fetch(url("/admin/admission"), { headers: auth(key) });
      const maintenance = await fetch(url("/admin/maintenance"), { headers: auth(key) });
      expect(view.status).toBe(maintenance.status);
      expect(view.status).toBe(403);
      expect((await view.json()).error.code).toBe((await maintenance.json()).error.code);
    }
    const anonymous = await fetch(url("/admin/admission"));
    expect(anonymous.status).toBe(401);
  });

  it("returns the idle shape to an admin key", async () => {
    const res = await fetch(url("/admin/admission"), { headers: auth(adminKey) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      coverage: "gateway_admitted_only",
      maxInflight: 2,
      inflight: 0,
      maintenance: "off",
      slots: [],
      queued: [],
      lanes: [],
      rejections: { windowSeconds: 300, total: 0 },
      asyncJobs: {
        ask: { enabled: true, jobs: [] },
        image: { enabled: false, total: 0, jobs: [] },
      },
    });
    expect(body.asyncJobs.notCovered.map((s: { store: string }) => s.store)).toEqual(["code_loop", "render"]);
    expect(Number.isNaN(Date.parse(body.observedAt))).toBe(false);
  });

  it("shows an in-flight request by alias, model and route without its content", async () => {
    const entered = new Promise<void>((resolve) => { upstreamEntered = resolve; });
    const pending = fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: auth(guestKey),
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: PROMPT_MARKER }] }),
    });
    await entered;

    const res = await fetch(url("/admin/admission"), { headers: auth(adminKey) });
    const raw = await res.text();
    expect(res.status).toBe(200);
    expect(raw).not.toContain(PROMPT_MARKER);
    expect(raw).not.toContain(guestKey);
    const body = JSON.parse(raw);
    expect(body.inflight).toBe(1);
    expect(body.activity).toEqual({
      ownerActive: false,
      guestActive: true,
      ownerInflight: 0,
      guestInflight: 1,
      backgroundInflight: 0,
      ownerQueued: 0,
      guestQueued: 0,
      totalOwnerInflight: 0,
      totalGuestInflight: 1,
    });
    expect(body.slots).toEqual([
      expect.objectContaining({ kind: "request", lane: "guest", key: "view-guest", client: null, model: "m1", route: "chat", queued: false }),
    ]);
    expect(Object.keys(body.slots[0]).sort()).toEqual(
      ["admittedAt", "ageMs", "client", "id", "key", "kind", "lane", "model", "queued", "route"],
    );

    holdUpstream?.();
    holdUpstream = null;
    expect((await pending).status).toBe(200);
    const after = await (await fetch(url("/admin/admission"), { headers: auth(adminKey) })).json();
    expect(after).toMatchObject({ inflight: 0, slots: [] });
  });

  it("shows only server-owned model ids, never a caller's free-form model string (review P1)", async () => {
    // Identifier-shaped but not served: still not echoed.
    const freeModel = "sk-live-" + PROMPT_MARKER;
    const entered = new Promise<void>((resolve) => { upstreamEntered = resolve; });
    const pending = fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: auth(ownerInferenceKey),
      body: JSON.stringify({ model: freeModel, messages: [{ role: "user", content: PROMPT_MARKER }] }),
    });
    await entered;
    const raw = await (await fetch(url("/admin/admission"), { headers: auth(adminKey) })).text();
    expect(raw).not.toContain(PROMPT_MARKER);
    expect(raw).not.toContain("sk-live-");
    expect(JSON.parse(raw).slots).toEqual([expect.objectContaining({ key: "view-owner", model: "unknown", route: "chat" })]);
    holdUpstream?.();
    holdUpstream = null;
    await pending;
  });

  it("attributes owner client via X-M5-Client or User-Agent token, drops malformed headers, and hides guest headers (INFER-663)", async () => {
    const cases: Array<{ label: string; key: string; headers: Record<string, string>; expectedClient: string | null; expectedOwnerActive: boolean; expectedGuestActive: boolean }> = [
      { label: "owner X-M5-Client", key: ownerInferenceKey, headers: { "x-m5-client": "opencode-session-1", "user-agent": "ignored/1.0" }, expectedClient: "opencode-session-1", expectedOwnerActive: true, expectedGuestActive: false },
      { label: "owner User-Agent fallback", key: ownerInferenceKey, headers: { "user-agent": "hs-cli/1.0 (macOS)" }, expectedClient: "hs-cli/1.0", expectedOwnerActive: true, expectedGuestActive: false },
      { label: "owner malformed X-M5-Client falls back to UA", key: ownerInferenceKey, headers: { "x-m5-client": "bad header with spaces", "user-agent": "curl/8.7.1" }, expectedClient: "curl/8.7.1", expectedOwnerActive: true, expectedGuestActive: false },
      { label: "guest X-M5-Client never leaked", key: guestKey, headers: { "x-m5-client": "guest-secret-label", "user-agent": "guest-ua/1.0" }, expectedClient: null, expectedOwnerActive: false, expectedGuestActive: true },
    ];
    for (const c of cases) {
      const entered = new Promise<void>((resolve) => { upstreamEntered = resolve; });
      const pending = fetch(url("/v1/chat/completions"), {
        method: "POST",
        headers: { ...auth(c.key), ...c.headers },
        body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: PROMPT_MARKER }] }),
      });
      await entered;
      const raw = await (await fetch(url("/admin/admission"), { headers: auth(adminKey) })).text();
      const body = JSON.parse(raw);
      expect(body.slots[0]?.client, c.label).toBe(c.expectedClient);
      expect(body.activity.ownerActive, c.label).toBe(c.expectedOwnerActive);
      expect(body.activity.guestActive, c.label).toBe(c.expectedGuestActive);
      if (c.key === guestKey) {
        expect(raw).not.toContain("guest-secret-label");
        expect(raw).not.toContain("guest-ua/1.0");
      }
      holdUpstream?.();
      holdUpstream = null;
      expect((await pending).status).toBe(200);
    }
  });

  it("extractOwnerClientLabel validates headers, falls back to UA token, and hides guests (INFER-663)", async () => {
    const { extractOwnerClientLabel } = await import("../src/homeserver/gateway.js");
    const max64 = "a".repeat(64);
    const over65 = "a".repeat(65);
    expect(extractOwnerClientLabel({ "x-m5-client": "" }, "owner")).toBeNull();
    expect(extractOwnerClientLabel({ "x-m5-client": "   " }, "owner")).toBeNull();
    expect(extractOwnerClientLabel({ "x-m5-client": max64 }, "owner")).toBe(max64);
    expect(extractOwnerClientLabel({ "x-m5-client": over65 }, "owner")).toBeNull();
    expect(extractOwnerClientLabel({ "x-m5-client": "one, two" }, "owner")).toBeNull();
    expect(extractOwnerClientLabel({ "x-m5-client": ["first-client", "second-client"] }, "owner")).toBe("first-client");
    expect(extractOwnerClientLabel({ "user-agent": "   opencode/1.2 (macOS arm64)" }, "owner")).toBe("opencode/1.2");
    expect(extractOwnerClientLabel({ "x-m5-client": "bad space", "user-agent": "hs-cli/2.0 extra" }, "owner")).toBe("hs-cli/2.0");
    expect(extractOwnerClientLabel({ "x-m5-client": "secret", "user-agent": "ua/1.0" }, "guest")).toBeNull();
  });

  it("never triggers a catalogue refresh (a backend call) while reading a stale catalogue (review P1, round 3)", async () => {
    const catalogue = await import("../src/homeserver/catalogue.js");
    const entered = new Promise<void>((resolve) => { upstreamEntered = resolve; });
    const pending = fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: auth(guestKey),
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: PROMPT_MARKER }] }),
    });
    await entered;
    await new Promise((r) => setTimeout(r, 50)); // let any refresh the chat path kicked settle
    catalogue.resetCatalogueCache(); // stale and empty: a get() here would start a refresh
    const before = catalogueFetches;
    const body = await (await fetch(url("/admin/admission"), { headers: auth(adminKey) })).json();
    await new Promise((r) => setTimeout(r, 50));
    expect(catalogueFetches).toBe(before);
    expect(body.slots).toEqual([expect.objectContaining({ key: "view-guest", model: "unknown" })]);
    holdUpstream?.();
    holdUpstream = null;
    expect((await pending).status).toBe(200);
    await catalogue.warmCatalogue();
  });
});
