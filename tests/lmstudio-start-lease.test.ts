/**
 * INFER-556 (Codex round 1 on #562): a leased LM Studio/llama-swap call reports dispatch and answer
 * at the transport, makes a single attempt, and reports an HTTP error at its headers, before the SDK
 * reads the error body. Runs the real OpenAI SDK against a loopback server.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runLmStudioInference } from "../src/runner/lmstudio-client.js";

let server: Server | null = null;
const savedBase = process.env["LMSTUDIO_BASE_URL"];

afterEach(async () => {
  if (server !== null) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  if (savedBase === undefined) delete process.env["LMSTUDIO_BASE_URL"];
  else process.env["LMSTUDIO_BASE_URL"] = savedBase;
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<number> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${port}/v1`;
  return port;
}

function hooks() {
  const events: string[] = [];
  let onAnswer: () => void = () => {};
  const answered = new Promise<void>((resolve) => { onAnswer = resolve; });
  return {
    events,
    answered,
    lease: {
      dispatched: () => { events.push("dispatched"); },
      answered: () => { events.push("answered"); onAnswer(); },
    },
  };
}

describe("runLmStudioInference start lease", () => {
  it("answers at the stream's headers and returns the content", async () => {
    await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const h = hooks();
    const r = await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(r.ok).toBe(true);
    expect(h.events).toEqual(["dispatched", "answered"]);
  });

  it("reports an HTTP error at its headers, before the body is read, and does not retry", async () => {
    let requests = 0;
    const h = hooks();
    await serve((_req, res) => {
      requests += 1;
      res.writeHead(500, { "content-type": "application/json" });
      res.write("{");
      // The body completes only after the lease was answered: a release that waited for the
      // body would deadlock here and time the test out.
      void h.answered.then(() => res.end('"error":{"message":"load failed"}}'));
    });
    const r = await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(r.ok).toBe(false);
    expect(requests).toBe(1);
    expect(h.events).toEqual(["dispatched", "answered"]);
  });

  it("a refused connection is proven unsent and answers the lease", async () => {
    const port = await serve((_req, res) => res.end());
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${port}/v1`;
    const h = hooks();
    const r = await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(r.ok).toBe(false);
    expect(h.events).toEqual(["dispatched", "answered"]);
  });

  it("a reset after the request was sent stays ambiguous", async () => {
    await serve((req) => { req.socket.destroy(); });
    const h = hooks();
    const r = await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(r.ok).toBe(false);
    expect(h.events).toEqual(["dispatched"]);
  });

  it("a request that could not even be built is never marked dispatched", async () => {
    process.env["LMSTUDIO_BASE_URL"] = "not a url";
    const h = hooks();
    const r = await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(r.ok).toBe(false);
    expect(h.events).toEqual([]);
  });

  it("does not follow a redirect: one POST per lease, answered at the 307", async () => {
    let requests = 0;
    await serve((_req, res) => {
      requests += 1;
      res.writeHead(307, { location: "/v1/chat/completions" });
      res.end();
    });
    const h = hooks();
    const r = await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(r.ok).toBe(false);
    expect(requests).toBe(1);
    expect(h.events).toEqual(["dispatched", "answered"]);
  });

  it("asks for an uncompressed answer, so headers are visible before any body", async () => {
    let encoding: string | undefined;
    await serve((req, res) => {
      encoding = req.headers["accept-encoding"];
      res.writeHead(500, { "content-type": "application/json" });
      res.end("{}");
    });
    const h = hooks();
    await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(encoding).toBe("identity");
  });

  it("a non-HTTP backend URL is refused before dispatch", async () => {
    process.env["LMSTUDIO_BASE_URL"] = "ftp://127.0.0.1/v1";
    const h = hooks();
    const r = await runLmStudioInference("m", "p", { startLease: h.lease });
    expect(r.ok).toBe(false);
    expect(h.events).toEqual([]);
  });

  it("a header value with a trailing newline never leaves a stale lease", async () => {
    let requests = 0;
    let authorization: string | undefined;
    await serve((req, res) => {
      requests += 1;
      authorization = req.headers.authorization;
      res.writeHead(500, { "content-type": "application/json" });
      res.end("{}");
    });
    const savedKey = process.env["LMSTUDIO_API_KEY"];
    // openai 4 + node-fetch rejected the raw value without a socket after dispatch was marked
    // (Codex round 3 on #562). openai 6 normalises it through Headers, so it is sent and answered.
    process.env["LMSTUDIO_API_KEY"] = "synthetic-key\n";
    try {
      const h = hooks();
      await runLmStudioInference("m", "p", { startLease: h.lease });
      expect(requests).toBe(1);
      expect(h.events).toEqual(["dispatched", "answered"]);
      // The header copy keeps the SDK's auth header (Codex round 4 on #562).
      expect(authorization).toBe("Bearer synthetic-key");
    } finally {
      if (savedKey === undefined) delete process.env["LMSTUDIO_API_KEY"];
      else process.env["LMSTUDIO_API_KEY"] = savedKey;
    }
  });

  it("a 421 answer is not replayed: one POST per lease", async () => {
    let posts = 0;
    let body = "";
    let contentLength: string | undefined;
    await serve((req, res) => {
      posts += 1;
      contentLength = req.headers["content-length"];
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => { res.writeHead(421, { "content-type": "application/json" }); res.end("{}"); });
    });
    const h = hooks();
    // A multi-byte prompt: Content-Length must count bytes, not UTF-16 code units.
    const r = await runLmStudioInference("m", "räksmörgås 🦊", { startLease: h.lease });
    expect(r.ok).toBe(false);
    expect(posts).toBe(1);
    expect(JSON.parse(body)).toMatchObject({ model: "m" });
    expect(body).toContain("räksmörgås 🦊");
    // Same framing as a string body: no chunked transfer-encoding for the backend to handle.
    expect(contentLength).toBe(String(Buffer.byteLength(body)));
    expect(h.events).toEqual(["dispatched", "answered"]);
  });

  it("a URL fetch would refuse without a socket is refused before dispatch", async () => {
    for (const base of ["http://user:pw@127.0.0.1:1234/v1", "http://127.0.0.1:6666/v1"]) {
      process.env["LMSTUDIO_BASE_URL"] = base;
      const h = hooks();
      const r = await runLmStudioInference("m", "p", { startLease: h.lease });
      expect(r.ok).toBe(false);
      expect(h.events).toEqual([]);
    }
  });
});
