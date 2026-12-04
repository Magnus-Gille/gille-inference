#!/usr/bin/env node
// Loopback auth relay for scripts/harness-session.sh.
//
// pi talks to http://127.0.0.1:<port>/v1 without any credential; this relay adds the gateway key
// and forwards to the real gateway. The key arrives as the first line of stdin, so it is never in
// argv, in pi's environment, or on disk, and pi's bash tool cannot print it. A tool can still send
// requests through the open loopback port while the run lasts; that spends the same metered key
// but does not disclose it. Only POST /v1/chat/completions and GET /v1/models are forwarded.
//
// Usage: node harness-session-proxy.mjs <upstream /v1 base>   (key on stdin; prints the port)
import http from "node:http";
import https from "node:https";

const upstreamArg = process.argv[2];
let upstream;
try {
  upstream = new URL(upstreamArg ?? "");
} catch {
  console.error("harness-session-proxy: usage: harness-session-proxy.mjs <upstream /v1 base>");
  process.exit(2);
}
if (!/^https?:$/.test(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
  console.error("harness-session-proxy: upstream must be a plain http(s) URL");
  process.exit(2);
}
const basePath = upstream.pathname.replace(/\/+$/, "");
const client = upstream.protocol === "https:" ? https : http;
const ALLOWED = new Map([
  ["/v1/chat/completions", "POST"],
  ["/v1/models", "GET"],
]);
// Hop-by-hop and identity headers never cross the relay.
const DROP = new Set(["host", "authorization", "connection", "keep-alive", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "cookie"]);

function readKey() {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      if (buf.length > 4096) reject(new Error("key input too long"));
    });
    process.stdin.on("end", () => resolve(buf.split("\n")[0].trim()));
    process.stdin.on("error", reject);
  });
}

const key = await readKey().catch((e) => {
  console.error(`harness-session-proxy: ${e.message}`);
  process.exit(2);
});
if (!key) {
  console.error("harness-session-proxy: empty key on stdin");
  process.exit(2);
}

const server = http.createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  if (ALLOWED.get(path) !== req.method) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not forwarded by harness-session proxy" } }));
    req.resume();
    return;
  }
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!DROP.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
  }
  headers.authorization = `Bearer ${key}`;
  const up = client.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || undefined,
      method: req.method,
      path: basePath + path.slice("/v1".length),
      headers,
    },
    (upRes) => {
      const out = {};
      for (const [name, value] of Object.entries(upRes.headers)) {
        if (!DROP.has(name.toLowerCase()) && value !== undefined) out[name] = value;
      }
      res.writeHead(upRes.statusCode ?? 502, out);
      upRes.pipe(res);
    },
  );
  up.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "upstream gateway unreachable" } }));
  });
  req.on("aborted", () => up.destroy());
  req.pipe(up);
});

server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`${server.address().port}\n`);
});
// The runner stops the relay when the run ends; also stop if it loses its parent's stdout.
process.stdout.on("error", () => process.exit(0));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
