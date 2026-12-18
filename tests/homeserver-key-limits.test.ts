import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDb, initDb } from "../src/db.js";
import { lookupKey, mintKey, revokeKey, updateKeyLimits } from "../src/homeserver/keystore.js";

/**
 * INFER-641: updateKeyLimits + POST /admin/keys/limits.
 */

let upstream: Server;
let upstreamPort = 0;

function startUpstream(): Promise<void> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m1", object: "model" }] }));
      return;
    }
    if (req.method === "GET" && req.url === "/running") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: [] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "cmpl-1",
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }));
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
let ownerAgentKey = "";
let ownerAgentAlias = "limits-agent";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-key-limits-test-"));
  initDb(join(dir, "test.db"));
  await startUpstream();

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_LLAMASWAP_BASE_URL"] = `http://127.0.0.1:${upstreamPort}`;
  process.env["HOMESERVER_DISABLE_RATE_LIMIT"] = "0";
  process.env["HOMESERVER_KEY_REQUIRED"] = "1";
  process.env["HOMESERVER_ALLOW_EPHEMERAL_KEYS"] = "0";
  delete process.env["HOMESERVER_OWNER_KEY"];
  delete process.env["HOMESERVER_GUEST_KEY"];

  const keystore = await import("../src/homeserver/keystore.js");
  const defaults = { rpm: 60, tpm: 100_000, dailyTokenBudget: 0, maxParallel: 1 };
  adminKey = keystore.mintKey({ alias: "limits-admin", tier: "owner", scope: "admin", maxParallel: 4 }, defaults).plaintextKey;
  ownerAgentKey = keystore.mintKey(
    { alias: ownerAgentAlias, tier: "owner", scope: "agent", rpm: 60, tpm: 100_000, maxParallel: 1 },
    defaults
  ).plaintextKey;

  const gw = await import("../src/homeserver/gateway.js");
  const { loadConfig } = await import("../src/homeserver/config.js");
  const cfg = loadConfig();
  cfg.port = 0;
  cfg.host = "127.0.0.1";
  const handle = await gw.startGateway(cfg);
  gatewayPort = handle.port;
  stopGateway = handle.close;
});

afterAll(async () => {
  await stopGateway?.();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const url = (p: string) => `http://127.0.0.1:${gatewayPort}${p}`;
const auth = (key: string) => ({ authorization: `Bearer ${key}`, "content-type": "application/json" });

describe("updateKeyLimits (keystore)", () => {
  it("updates a subset of limits in place without rotating the key", () => {
    const minted = mintKey(
      { alias: "ks-limits-1", tier: "owner", scope: "agent", rpm: 60, tpm: 100_000, dailyTokenBudget: 0, maxParallel: 1 },
      { rpm: 60, tpm: 100_000, dailyTokenBudget: 0, maxParallel: 1 }
    );
    const updated = updateKeyLimits("ks-limits-1", { maxParallel: 32, tpm: 5_000_000 });
    expect(updated).toMatchObject({
      alias: "ks-limits-1",
      rpm: 60,
      tpm: 5_000_000,
      dailyTokenBudget: 0,
      maxParallel: 32,
    });
    expect(lookupKey(minted.plaintextKey)).toMatchObject({
      alias: "ks-limits-1",
      rpm: 60,
      tpm: 5_000_000,
      maxParallel: 32,
    });
  });

  it("returns null for missing, revoked, or expired keys", () => {
    expect(updateKeyLimits("does-not-exist", { maxParallel: 8 })).toBeNull();
    mintKey({ alias: "ks-revoked", tier: "owner" }, { rpm: 60, tpm: 60_000, dailyTokenBudget: 0, maxParallel: 1 });
    revokeKey("ks-revoked");
    expect(updateKeyLimits("ks-revoked", { maxParallel: 8 })).toBeNull();

    mintKey({ alias: "ks-expired", tier: "owner" }, { rpm: 60, tpm: 60_000, dailyTokenBudget: 0, maxParallel: 1 });
    getDb().prepare("UPDATE api_keys SET expires_at = '2000-01-01T00:00:00.000Z' WHERE alias = ?").run("ks-expired");
    expect(updateKeyLimits("ks-expired", { maxParallel: 8 })).toBeNull();
  });

  it("rejects empty updates and negative/non-integer values", () => {
    expect(() => updateKeyLimits("ks-limits-1", {})).toThrow();
    expect(() => updateKeyLimits("ks-limits-1", { maxParallel: -1 })).toThrow();
    expect(() => updateKeyLimits("ks-limits-1", { rpm: 1.5 })).toThrow();
    expect(() => updateKeyLimits("ks-limits-1", { tpm: Number.NaN })).toThrow();
    expect(() => updateKeyLimits("ks-limits-1", { rpm: { toString: null } as unknown as number })).toThrow();
    try {
      updateKeyLimits("ks-limits-1", { rpm: "hs_owner_secret_sample" as unknown as number });
      expect.unreachable("expected InvalidParamError");
    } catch (err) {
      expect((err as Error).message).not.toContain("hs_owner_secret_sample");
    }
  });

  it("updates active keys with >200-char aliases", () => {
    const longAlias = "a".repeat(205);
    mintKey({ alias: longAlias, tier: "owner" }, { rpm: 60, tpm: 60_000, dailyTokenBudget: 0, maxParallel: 1 });
    expect(updateKeyLimits(longAlias, { maxParallel: 16 })).toMatchObject({ alias: longAlias, maxParallel: 16 });
  });
});

describe("POST /admin/keys/limits (gateway)", () => {
  it("requires admin scope (401 unauthenticated, 403 non-admin)", async () => {
    const noAuth = await fetch(url("/admin/keys/limits"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alias: ownerAgentAlias, maxParallel: 32 }),
    });
    expect(noAuth.status).toBe(401);

    const nonAdmin = await fetch(url("/admin/keys/limits"), {
      method: "POST",
      headers: auth(ownerAgentKey),
      body: JSON.stringify({ alias: ownerAgentAlias, maxParallel: 32 }),
    });
    expect(nonAdmin.status).toBe(403);
  });

  it("updates limits immediately and returns 404/400 on missing/invalid input", async () => {
    const bad = await fetch(url("/admin/keys/limits"), {
      method: "POST",
      headers: auth(adminKey),
      body: JSON.stringify({ alias: ownerAgentAlias, maxParallel: -5 }),
    });
    expect(bad.status).toBe(400);

    const missing = await fetch(url("/admin/keys/limits"), {
      method: "POST",
      headers: auth(adminKey),
      body: JSON.stringify({ alias: "hs_owner_missing_secret", maxParallel: 32 }),
    });
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain("hs_owner_missing_secret");

    const badObj = await fetch(url("/admin/keys/limits"), {
      method: "POST",
      headers: auth(adminKey),
      body: JSON.stringify({ alias: ownerAgentAlias, rpm: { toString: null } }),
    });
    expect(badObj.status).toBe(400);

    const badSecret = await fetch(url("/admin/keys/limits"), {
      method: "POST",
      headers: auth(adminKey),
      body: JSON.stringify({ alias: ownerAgentAlias, rpm: "hs_owner_never_echo_this" }),
    });
    expect(badSecret.status).toBe(400);
    expect(await badSecret.text()).not.toContain("hs_owner_never_echo_this");

    const ok = await fetch(url("/admin/keys/limits"), {
      method: "POST",
      headers: auth(adminKey),
      body: JSON.stringify({ alias: ownerAgentAlias, maxParallel: 32, rpm: 1200, tpm: 5_000_000 }),
    });
    expect(ok.status).toBe(200);
    const body = await ok.json() as { key: { alias: string; maxParallel: number; rpm: number; tpm: number } };
    expect(body.key).toMatchObject({
      alias: ownerAgentAlias,
      maxParallel: 32,
      rpm: 1200,
      tpm: 5_000_000,
    });
    expect(lookupKey(ownerAgentKey)).toMatchObject({
      alias: ownerAgentAlias,
      maxParallel: 32,
      rpm: 1200,
      tpm: 5_000_000,
    });
  });

  it("refuses a queued waiter when its live cap is lowered to 0 while waiting (review P1)", async () => {
    const { AdmissionController, AdmissionRejected } = await import("../src/homeserver/admission.js");
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2 });
    const releaseFirst = await ctrl.acquire({ lane: "owner", requestedModel: "m1", keyMaxParallel: 2, keyInflight: 0, keyId: "other" });
    let liveCap = 2;
    const queued = ctrl.acquire({
      lane: "owner",
      requestedModel: "m1",
      keyMaxParallel: 2,
      keyInflight: 0,
      keyId: "target",
      resolveKeyMaxParallel: () => liveCap,
    });
    liveCap = 0;
    releaseFirst();
    await expect(queued).rejects.toBeInstanceOf(AdmissionRejected);
  });

  it("isolates a throwing live cap lookup and still drains the next waiter (review P2)", async () => {
    const { AdmissionController, AdmissionRejected } = await import("../src/homeserver/admission.js");
    const ctrl = new AdmissionController({ maxInflight: 1, ownerQueueMaxMs: 5000, retryAfterAtCapSeconds: 2 });
    const releaseFirst = await ctrl.acquire({ lane: "owner", requestedModel: "m1", keyMaxParallel: 2, keyInflight: 0, keyId: "other" });
    let shouldThrow = false;
    const throwingWaiter = ctrl.acquire({
      lane: "owner",
      requestedModel: "m1",
      keyMaxParallel: 2,
      keyInflight: 0,
      keyId: "broken",
      resolveKeyMaxParallel: () => {
        if (shouldThrow) throw new Error("db error");
        return 2;
      },
    });
    const healthyWaiter = ctrl.acquire({
      lane: "owner",
      requestedModel: "m1",
      keyMaxParallel: 2,
      keyInflight: 0,
      keyId: "healthy",
    });
    shouldThrow = true;
    expect(() => releaseFirst()).not.toThrow();
    await expect(throwingWaiter).rejects.toBeInstanceOf(AdmissionRejected);
    const releaseHealthy = await healthyWaiter;
    releaseHealthy();
  });
});
