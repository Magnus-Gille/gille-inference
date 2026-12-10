import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../m5.mjs";

const profile = "krutrok-render";
const id = "12345678-4321-4000-8000-0123456789ab";
const origin = "https://render.fixture.invalid";
const route = "/v1/krutrok/render-jobs";
const key = "fixture-render-bearer";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "krutrok-client-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spec = join(dir, "job.json");
  const patch = join(dir, "job.patch");
  const result = join(dir, "result.tar");
  writeFileSync(spec, '{"commit":"main","steps":[{"argv":["godot","--headless"]}]}');
  writeFileSync(patch, "fixture patch\n");
  return { dir, spec, patch, result };
}

async function run(args, fetch, overrides = {}) {
  let output = "";
  let errors = "";
  let reads = 0;
  const code = await main(["--profile", profile, "render", ...args], {
    configLoader: () => ({ profiles: { [profile]: { publicGatewayUrl: origin } } }),
    credentialStore: { resolve: (name) => { assert.equal(name, profile); reads++; return key; } },
    output: { write: (chunk) => { output += chunk; } },
    error: { write: (chunk) => { errors += chunk; } },
    fetch,
    ...overrides,
  });
  return { code, output, errors, reads };
}

function response(data, type = "application/json", status = 200, headers = {}) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return new Response(body, { status, headers: {
    "content-type": type,
    "content-length": String(body.length),
    ...headers,
  } });
}

test("render submit sends exactly one fixed bundle and keeps the supplied ID on retry", async (t) => {
  const f = fixture(t);
  const frames = [];
  const fetch = async (url, request) => {
    assert.equal(url, origin + route);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    assert.equal(request.headers["content-type"], "application/octet-stream");
    const bytes = Buffer.from(await new Response(request.body).arrayBuffer());
    assert.equal(request.headers["content-length"], String(bytes.length));
    frames.push(bytes);
    if (frames.length === 1) throw new Error("fixture connection lost");
    return response(JSON.stringify({ id }), "application/json", 200);
  };
  const lost = await run(["submit", id, f.spec, f.patch], fetch);
  assert.equal(lost.code, 1);
  assert.equal(frames.length, 1);
  assert.match(lost.errors, /outcome is unknown/);
  assert.match(lost.errors, new RegExp(id));
  const replay = await run(["submit", id, f.spec, f.patch], fetch);
  assert.equal(replay.code, 0, replay.errors);
  assert.deepEqual(frames[0], frames[1]);
  assert.equal(frames[0].toString("ascii", 0, 44), `${id}KRUTROK1`);
  const spec = readFileSync(f.spec);
  const patch = readFileSync(f.patch);
  assert.equal(frames[0].readUInt32BE(44), spec.length);
  assert.equal(frames[0].readUInt32BE(48), patch.length);
  assert.deepEqual(frames[0].subarray(52), Buffer.concat([spec, patch]));
  assert.deepEqual(JSON.parse(replay.output), { id });
});

test("render rejects a malformed job identifier before gateway or credential access", async () => {
  for (const invalid of ["../models", `${id}\n`]) {
    const result = await run(["status", invalid], () => assert.fail("gateway contacted"));
    assert.equal(result.code, 1);
    assert.equal(result.reads, 0);
    assert.match(result.errors, /UUIDv4/);
  }
});

test("render status, log and cancel stay on the reserved path and redact credentials", async () => {
  const requests = [];
  const fetch = async (url, { method }) => {
    requests.push([url, method]);
    if (url.endsWith("/log")) return response(`job line ${key}`, "text/plain");
    if (method === "POST") return response(JSON.stringify({ id }));
    return response(JSON.stringify({ id, state: "running", detail: key }));
  };
  const status = await run(["status", id], fetch);
  const log = await run(["log", id], fetch);
  const cancel = await run(["cancel", id], fetch);
  assert.deepEqual(requests, [
    [`${origin}${route}/${id}`, "GET"],
    [`${origin}${route}/${id}/log`, "GET"],
    [`${origin}${route}/${id}/cancel`, "POST"],
  ]);
  assert.equal(JSON.parse(status.output).detail, "[REDACTED]");
  assert.equal(JSON.parse(log.output).log, "job line [REDACTED]");
  assert.deepEqual(JSON.parse(cancel.output), { id });
});

test("render status redacts a bearer even when the JSON used Unicode escapes", async () => {
  const result = await run(["status", id], async () => response(
    `{"id":"${id}","state":"running","detail":"fixture-render-bear\\u0065r","fixture-render-bear\\u0065r":"unexpected"}`,
  ));
  assert.equal(result.code, 0, result.errors);
  assert.equal(JSON.parse(result.output).detail, "[REDACTED]");
  assert.doesNotMatch(result.output, /fixture-render-bearer|unexpected/);
});

test("render result checks length and SHA-256 before publishing a private file", async (t) => {
  const f = fixture(t);
  const bytes = Buffer.from("fixture archive\n");
  const hash = createHash("sha256").update(bytes).digest("base64");
  const valid = await run(["result", id, f.result], async (url) => {
    assert.equal(url, `${origin}${route}/${id}/result`);
    return response(bytes, "application/x-tar", 200, { "content-digest": `sha-256=:${hash}:` });
  });
  assert.equal(valid.code, 0, valid.errors);
  assert.deepEqual(readFileSync(f.result), bytes);
  assert.equal(statSync(f.result).mode & 0o777, 0o600);
  assert.equal(JSON.parse(valid.output).bytes, bytes.length);
});

test("failed result verification leaves no archive, temporary file or overwritten target", async (t) => {
  const f = fixture(t);
  const wrongDigest = Buffer.alloc(32).toString("base64");
  const fetch = async () => response("wrong bytes", "application/x-tar", 200, {
    "content-digest": `sha-256=:${wrongDigest}:`,
  });
  const invalid = await run(["result", id, f.result], fetch);
  assert.equal(invalid.code, 1);
  assert.match(invalid.errors, /digest/);
  assert.deepEqual(readdirSync(f.dir).sort(), ["job.json", "job.patch"]);
  symlinkSync(f.patch, f.result);
  const already = await run(["result", id, f.result], () => assert.fail("gateway contacted"));
  assert.equal(already.code, 1);
  assert.equal(already.reads, 0);
  assert.equal(readFileSync(f.patch, "utf8"), "fixture patch\n");
});

test("render publication preserves a result created after the request started", async (t) => {
  const f = fixture(t);
  const bytes = Buffer.from("fixture archive\n");
  const hash = createHash("sha256").update(bytes).digest("base64");
  const valid = await run(["result", id, f.result], async () => {
    writeFileSync(f.result, "concurrent output\n");
    return response(bytes, "application/x-tar", 200, { "content-digest": `sha-256=:${hash}:` });
  });
  assert.equal(valid.code, 1);
  assert.equal(readFileSync(f.result, "utf8"), "concurrent output\n");
  assert.deepEqual(readdirSync(f.dir).sort(), ["job.json", "job.patch", "result.tar"]);
});

test("render does not relay gateway error bodies or pass bearer credentials on redirects", async () => {
  const result = await run(["status", id], async (_url, request) => {
    assert.equal(request.redirect, "error");
    return response(`reflected ${key} and private route`, "text/plain", 403);
  });
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.errors).error.http_status, 403);
  assert.doesNotMatch(result.errors, /fixture-render-bearer|private route/);
});

test("render refuses other profiles before looking up credentials", async () => {
  const refused = await main(["--profile", "claude", "render", "status", id], {
    configLoader: () => assert.fail("config accessed"),
    credentialStore: { resolve: () => assert.fail("credential accessed") },
    error: { write() {} },
    fetch: () => assert.fail("gateway contacted"),
  });
  assert.equal(refused, 1);
});

test("the dedicated render profile cannot mint a general agent credential or start MCP", async () => {
  for (const name of [profile, "KrutrOK-render"]) {
    for (const command of ["provision", "mcp"]) {
      let diagnostic = "";
      let touched = false;
      const shouldNotRun = () => { touched = true; throw new Error("unexpected call"); };
      const refused = await main(["--profile", name, command], {
        configLoader: shouldNotRun,
        credentialStore: { resolve: shouldNotRun },
        provisioner: shouldNotRun,
        bridgeRunner: shouldNotRun,
        error: { write: (chunk) => { diagnostic += chunk; } },
        fetch: shouldNotRun,
      });
      assert.equal(refused, 1);
      assert.equal(touched, false);
      assert.match(diagnostic, /only supports render commands/);
    }
  }
});

test("render without a private route reports render-specific recovery without reading a credential", async () => {
  const result = await run(["status", id, "--private"], () => assert.fail("gateway contacted"));
  assert.equal(result.code, 1);
  assert.equal(result.reads, 0);
  assert.match(result.errors, /approved gateway route/);
  assert.doesNotMatch(result.errors, /doctor/);
});

test("a failed mutation response leaves a reconcilable job ID", async () => {
  const result = await run(["cancel", id], async () => response("", "application/json", 503));
  const failure = JSON.parse(result.errors).error;
  assert.equal(failure.code, "render_outcome_unknown");
  assert.equal(failure.http_status, 503);
  assert.match(failure.message, new RegExp(id));
});

test("real Node HTTP sends the render stream with an exact Content-Length", async (t) => {
  const f = fixture(t);
  const observed = [];
  let replyStatus = 202;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    observed.push({ path: req.url, headers: req.headers, bytes: Buffer.concat(chunks) });
    const body = JSON.stringify({ id });
    res.writeHead(replyStatus, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections?.(); return new Promise((done) => server.close(done)); });
  const privateGatewayUrl = `http://127.0.0.1:${server.address().port}`;
  const submit = () => run(["submit", id, f.spec, "--private"], globalThis.fetch, {
    configLoader: () => ({ profiles: { [profile]: { publicGatewayUrl: origin, privateGatewayUrl } } }),
  });
  const result = await submit();
  assert.equal(result.code, 0, result.errors);
  assert.equal(observed[0].path, route);
  assert.equal(observed[0].headers["content-length"], String(observed[0].bytes.length));
  assert.equal(observed[0].headers["transfer-encoding"], undefined);
  assert.equal(observed[0].bytes.readUInt32BE(48), 0);
  assert.deepEqual(observed[0].bytes.subarray(52), readFileSync(f.spec));
  replyStatus = 421;
  const misdirected = await submit();
  assert.equal(JSON.parse(misdirected.errors).error.http_status, 421);
  assert.equal(observed.length, 2);
  const cancelled = await run(["cancel", id, "--private"], globalThis.fetch, {
    configLoader: () => ({ profiles: { [profile]: { publicGatewayUrl: origin, privateGatewayUrl } } }),
  });
  assert.equal(JSON.parse(cancelled.errors).error.http_status, 421);
  assert.equal(observed.length, 3);
  assert.equal(observed[2].headers["content-length"], "0");
  assert.equal(observed[2].headers["transfer-encoding"], undefined);
});
