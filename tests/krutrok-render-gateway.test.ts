import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "vitest";
import {
  admitRenderRequest,
  forwardRenderRequest,
  KRUTROK_RENDER_PRINCIPAL,
} from "../src/homeserver/krutrok-render-gateway.js";

const root = "/v1/krutrok/render-jobs";
const job = root + "/deadbeef-0000-4000-8000-0123456789ab";
function contentDigest(data: string | Buffer): string {
  return `sha-256=:${createHash("sha256").update(data).digest("base64")}:`;
}

const principal = { logicalAlias: KRUTROK_RENDER_PRINCIPAL, tier: "owner", scope: "agent", keyHash: "fixture" };

test("recognizes each canonical render operation only", () => {
  for (const [method, path, operation] of [
    ["POST", root, "submit"],
    ["GET", job, "status"],
    ["GET", job + "/log", "log"],
    ["POST", job + "/cancel", "cancel"],
    ["GET", job + "/result", "result"],
  ] as const) {
    assert.deepEqual(admitRenderRequest(method, path, path, principal), { kind: "accepted", operation });
  }
  for (const [method, raw, path] of [
    ["GET", "/healthz", "/healthz"],
    ["POST", "/mcp", "/mcp"],
    ["POST", "/v1/chat/completions", "/v1/chat/completions"],
    ["POST", "/admin/maintenance/window", "/admin/maintenance/window"],
    ["GET", job + "?other=1", job],
    ["GET", job + "/%6cog", job + "/%6cog"],
    ["DELETE", job, job],
    ["GET", job + "/cancel", job + "/cancel"],
    ["GET", root + "/bad-id", root + "/bad-id"],
  ] as const) {
    assert.deepEqual(admitRenderRequest(method, raw, path, principal), { kind: "forbidden" });
  }
});

test("requires a real owner service key and preserves unrelated routing", () => {
  assert.deepEqual(admitRenderRequest("POST", root, root, null), { kind: "unauthenticated" });
  for (const key of [
    { ...principal, logicalAlias: "ordinary-owner" },
    { ...principal, tier: "guest" },
    { ...principal, scope: "admin" },
    { ...principal, keyHash: null },
    { ...principal, oauthGrantId: "fixture" },
  ]) {
    assert.deepEqual(admitRenderRequest("POST", root, root, key), { kind: "forbidden" });
  }
  assert.deepEqual(admitRenderRequest("GET", "/healthz", "/healthz", null), { kind: "outside" });
});

async function close(server: Server): Promise<void> {
  const done = once(server, "close");
  server.close();
  server.closeAllConnections();
  await done;
}

test("relays approved content over the local socket and strips credentials", async () => {
  const dir = await mkdtemp("/tmp/kr-render-test-");
  const socketPath = join(dir, "run.sock");
  const observed: { headers: Record<string, unknown>; body: string }[] = [];
  const broker = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    observed.push({ headers: req.headers, body });
    const result = req.url?.endsWith("/result") === true;
    const data = Buffer.from(result ? "tar-fixture" : "{}");
    const missingDigest = req.url === root + "/deadbeef-0000-4000-8000-0123456789ac/result";
    res.writeHead(result ? 200 : 202, {
      "Content-Type": result ? "application/x-tar" : "application/json",
      "Content-Length": data.length,
      "Set-Cookie": "should-not-forward=yes",
      ...(result && !missingDigest ? { "Content-Digest": contentDigest(data) } : {}),
    });
    res.end(data);
  });
  const gateway = createServer((req, res) => {
    const path = req.url ?? "/";
    const access = admitRenderRequest(req.method ?? "", path, path, principal);
    assert.equal(access.kind, "accepted");
    if (access.kind === "accepted") void forwardRenderRequest(req, res, path, access.operation, socketPath);
  });
  try {
    await once(broker.listen(socketPath), "listening");
    await once(gateway.listen(0, "127.0.0.1"), "listening");
    const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
    const upload = await fetch(url + root, {
      method: "POST",
      body: '{"spec":{"commit":"main"}}',
      headers: { "content-type": "application/octet-stream", authorization: "Bearer synthetic", cookie: "synthetic=yes" },
    });
    assert.equal(upload.status, 202);
    await upload.text();
    assert.equal(observed[0]?.headers.authorization, undefined);
    assert.equal(observed[0]?.headers.cookie, undefined);
    assert.equal(observed[0]?.body, '{"spec":{"commit":"main"}}');
    const result = await fetch(url + job + "/result");
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("set-cookie"), null);
    assert.equal(result.headers.get("content-digest"), contentDigest("tar-fixture"));
    assert.equal(result.headers.get("content-disposition"), 'attachment; filename="result.tar"');
    assert.equal(await result.text(), "tar-fixture");
    const rejected = await fetch(url + root, { method: "POST", body: "not JSON content type" });
    assert.equal(rejected.status, 400);
    await rejected.text();
    assert.equal(observed.length, 2);
    const missing = await fetch(url + root + "/deadbeef-0000-4000-8000-0123456789ac/result");
    assert.equal(missing.status, 502);
    assert.equal(missing.headers.get("content-digest"), null);
    await missing.text();
  } finally {
    if (gateway.listening) await close(gateway);
    if (broker.listening) await close(broker);
    await rm(dir, { recursive: true, force: true });
  }
});

test("delivers an early broker rejection without waiting for the rest of the upload", async () => {
  const dir = await mkdtemp("/tmp/kr-render-test-");
  const socketPath = join(dir, "run.sock");
  const broker = createServer((_req, res) => {
    res.writeHead(429, { "Content-Length": "0" });
    res.end();
  });
  const gateway = createServer((req, res) => {
    void forwardRenderRequest(req, res, root, "submit", socketPath);
  });
  try {
    await once(broker.listen(socketPath), "listening");
    await once(gateway.listen(0, "127.0.0.1"), "listening");
    const client = request({
      host: "127.0.0.1",
      port: (gateway.address() as AddressInfo).port,
      path: root,
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "Content-Length": "32" },
      signal: AbortSignal.timeout(1_500),
    });
    client.write("{");
    const [response] = await once(client, "response");
    assert.equal(response.statusCode, 429);
    assert.equal(response.headers.connection, "close");
    let body = "";
    for await (const chunk of response) body += chunk;
    assert.equal(JSON.parse(body).error.code, "render_broker_429");
  } finally {
    if (gateway.listening) await close(gateway);
    if (broker.listening) await close(broker);
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["truncated", "wrong digest"])("records a %s result as failed after sending the HTTP status", async (failure) => {
  const dir = await mkdtemp("/tmp/kr-render-test-");
  const socketPath = join(dir, "run.sock");
  const lifecycle = new EventEmitter();
  const broker = createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/x-tar",
      "Content-Length": "32",
      "Content-Digest": contentDigest("x".repeat(32)),
    });
    res.write("part");
    lifecycle.once("received", () => {
      if (failure === "truncated") res.destroy();
      else res.end("x".repeat(28));
    });
  });
  const resultPath = job + "/result";
  const gateway = createServer(async (req, res) => {
    lifecycle.emit("completed", await forwardRenderRequest(req, res, resultPath, "result", socketPath));
  });
  const signal = AbortSignal.timeout(1_500);
  try {
    await once(broker.listen(socketPath), "listening");
    await once(gateway.listen(0, "127.0.0.1"), "listening");
    const complete = once(lifecycle, "completed");
    const client = request({
      host: "127.0.0.1",
      port: (gateway.address() as AddressInfo).port,
      path: resultPath,
      signal,
    });
    client.end();
    const [response] = await once(client, "response");
    assert.equal(response.statusCode, 200);
    const [chunk] = await once(response, "data", { signal });
    assert.equal(String(chunk), "part");
    let bytes = 4;
    response.on("data", (part: Buffer) => { bytes += part.length; });
    const incomplete = once(response, "aborted", { signal });
    response.on("error", () => {});
    lifecycle.emit("received");
    await incomplete;
    assert.ok(bytes < 32);
    assert.deepEqual((await complete)[0], {
      status: 200,
      outcome: "error",
      errorClass: "invalid_render_broker_response",
    });
  } finally {
    if (gateway.listening) await close(gateway);
    if (broker.listening) await close(broker);
    await rm(dir, { recursive: true, force: true });
  }
});
