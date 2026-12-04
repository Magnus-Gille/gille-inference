#!/usr/bin/env node
// Loopback auth relay for scripts/harness-session.sh.
//
// pi talks to http://127.0.0.1:<port>/v1 with a random per-run relay token; this relay checks that
// token, swaps in the gateway key and forwards to the real gateway. Key and token arrive as the
// first two lines of stdin, so neither is in argv or in pi's environment, and the gateway key is
// never on disk. Only POST /v1/chat/completions and GET /v1/models are forwarded. A tool inside
// pi's run can read the relay token from pi's config and call those routes while the run lasts;
// that spends the same metered key but does not disclose it.
//
// Usage: node harness-session-proxy.mjs <upstream /v1 base> <runner pid>
//        (stdin: key, newline, relay token; prints the listening port on stdout)
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream";

function fail(message) {
  console.error(`harness-session-proxy: ${message}`);
  process.exit(2);
}

let upstream;
try {
  upstream = new URL(process.argv[2] ?? "");
} catch {
  fail("usage: harness-session-proxy.mjs <upstream /v1 base> <runner pid>");
}
if (!/^https?:$/.test(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
  fail("upstream must be a plain http(s) URL");
}
// The real key goes upstream: refuse plaintext http to anything but loopback.
if (upstream.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(upstream.hostname)) {
  fail("plain http is only allowed to a loopback gateway; use https");
}
const runnerPid = Number(process.argv[3]);
if (!Number.isInteger(runnerPid) || runnerPid <= 1) fail("a runner pid is required");

const basePath = upstream.pathname.replace(/\/+$/, "");
const client = upstream.protocol === "https:" ? https : http;
// URL.hostname keeps an IPv6 literal's brackets; http.request needs the bare address.
const upstreamHost = upstream.hostname.replace(/^\[(.*)\]$/, "$1");
const ALLOWED = new Map([
  ["/v1/chat/completions", "POST"],
  ["/v1/models", "GET"],
]);
// Hop-by-hop and identity headers never cross the relay.
const DROP = new Set(["host", "authorization", "connection", "keep-alive", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "cookie"]);

function readSecrets() {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      if (buf.length > 8192) reject(new Error("secret input too long"));
    });
    process.stdin.on("end", () => {
      const [key = "", token = ""] = buf.split("\n").map((l) => l.trim());
      resolve({ key, token });
    });
    process.stdin.on("error", reject);
  });
}

const { key, token } = await readSecrets().catch((e) => fail(e.message));
if (!key || token.length < 32) fail("stdin must carry the gateway key and a relay token");
const expected = Buffer.from(`Bearer ${token}`);

function authorized(header) {
  if (typeof header !== "string") return false;
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

function reject(res, req, status, message) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message } }));
  req.resume();
}

const server = http.createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  if (!authorized(req.headers.authorization)) return reject(res, req, 401, "harness-session relay token required");
  if (ALLOWED.get(path) !== req.method) return reject(res, req, 404, "not forwarded by harness-session relay");
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!DROP.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
  }
  headers.authorization = `Bearer ${key}`;
  const up = client.request(
    {
      protocol: upstream.protocol,
      hostname: upstreamHost,
      port: upstream.port || undefined,
      method: req.method,
      path: basePath + path.slice("/v1".length),
      headers,
    },
    (upRes) => {
      // Never let pi follow a redirect away from the session's gateway with the history in the body.
      if ((upRes.statusCode ?? 0) >= 300 && (upRes.statusCode ?? 0) < 400) {
        upRes.resume();
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream redirect refused by harness-session relay" } }));
        return;
      }
      const out = {};
      for (const [name, value] of Object.entries(upRes.headers)) {
        if (!DROP.has(name.toLowerCase()) && value !== undefined) out[name] = value;
      }
      res.writeHead(upRes.statusCode ?? 502, out);
      // A broken upstream stream ends pi's response instead of leaving it waiting.
      pipeline(upRes, res, () => {});
    },
  );
  up.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream gateway unreachable" } }));
    } else {
      res.destroy();
    }
  });
  // If pi goes away before the response completes, cancel the gateway request so the gateway's
  // disconnect handling can stop inference on the shared GPU.
  res.on("close", () => {
    if (!res.writableFinished) up.destroy();
  });
  pipeline(req, up, () => {});
});

server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`${server.address().port}\n`);
});

// Supervision: stop when the runner is gone, even if it died without running its EXIT trap.
setInterval(() => {
  try {
    process.kill(runnerPid, 0);
  } catch {
    process.exit(0);
  }
}, 1000).unref();
process.on("SIGTERM", () => process.exit(0));
