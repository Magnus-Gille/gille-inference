/**
 * Tests for client/hs.mjs — the friend-facing home-server CLI.
 *
 * Spins a lightweight mock HTTP server (node:http) for each test group,
 * injects a temp config dir, and uses the injectable `fetch` and `configDir`
 * parameters to keep the tests hermetic (no real network, no ~/.config/hs writes).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ── Import the CLI module under test ─────────────────────────────────────────
// Vitest/Vite resolves .mjs directly; the ?module suffix avoids caching issues.
import {
  redeem,
  listModels,
  ask,
  usage,
  loadConfig,
  saveConfig,
} from "../client/hs.mjs";

// ── Mock server helpers ───────────────────────────────────────────────────────

/** A tiny in-memory SSE payload for the ask tests. */
const SSE_HELLO_WORLD =
  'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":" world"}}]}\n\n' +
  "data: [DONE]\n\n";

/** Build a fetch() shim that talks to the given port on 127.0.0.1. */
function makeFetch(port: number): typeof globalThis.fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    // Replace any host in the URL with our mock server
    const rewritten = url.replace(/^https?:\/\/[^/]+/, `http://127.0.0.1:${port}`);
    return globalThis.fetch(rewritten, init);
  };
}

const encodeSse = (chunk: string) => new TextEncoder().encode(chunk);
const streamConfigDir = mkdtempSync(join(tmpdir(), "hs-stream-test-"));
saveConfig({ baseUrl: "http://stream.test", key: "hs_stream_test" }, streamConfigDir);

/** Build an injected fetch whose response body stays open until the test closes it. */
function makeStreamingFetch(
  onController: (controller: ReadableStreamDefaultController<Uint8Array>) => void
): typeof globalThis.fetch {
  return (async () => {
    const body = new ReadableStream<Uint8Array>({ start: onController });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;
}

/**
 * Start a mock HTTP server handling the main API surface:
 *  POST /portal/redeem  → 200 with key/models/tier
 *  GET  /v1/models      → OpenAI-shaped models list
 *  POST /v1/chat/completions → SSE stream "Hello world"
 *  GET  /portal/me      → usage info
 *
 * Pass `variant: "credits_exhausted"` to make /v1/chat/completions return 402.
 * Pass `variant: "stream_error"` to begin a stream then emit a terminal upstream_error frame.
 * Pass `variant: "upstream_timeout"` to return a 504 with a Retry-After header.
 */
function startMockServer(
  variant?: "credits_exhausted" | "stream_error" | "upstream_timeout" | "upstream_unavailable"
): Promise<{ port: number; stop: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const { method, url } = req;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        // ── POST /portal/redeem ──────────────────────────────────────────────
        if (method === "POST" && url === "/portal/redeem") {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(
            JSON.stringify({
              key: "hs_test123456789",
              alias: "test-guest",
              tier: "guest",
              models: ["test-model"],
              creditLimit: 50000,
            })
          );
          return;
        }

        // ── GET /v1/models ───────────────────────────────────────────────────
        if (method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
          return;
        }

        // ── POST /v1/chat/completions ─────────────────────────────────────────
        if (method === "POST" && url === "/v1/chat/completions") {
          if (variant === "credits_exhausted") {
            res.writeHead(402, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message: "Your credit balance is exhausted.",
                  type: "insufficient_quota",
                  code: "credits_exhausted",
                },
              })
            );
            return;
          }
          if (variant === "upstream_timeout") {
            res.writeHead(504, { "content-type": "application/json", "retry-after": "5" });
            res.end(
              JSON.stringify({
                error: {
                  message:
                    "The model backend timed out (it may be loading a model) — please retry in a few seconds.",
                  type: "server_error",
                  code: "upstream_timeout",
                },
              })
            );
            return;
          }
          if (variant === "upstream_unavailable") {
            // 502 with NO Retry-After header — the L1 bug rendered "(retry in undefineds)"
            // when retryAfter was absent. The fix guards it so no suffix appears.
            res.writeHead(502, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message: "The model backend is unavailable — please retry shortly.",
                  type: "server_error",
                  code: "upstream_unavailable",
                },
              })
            );
            return;
          }
          if (variant === "stream_error") {
            // Begin a valid stream, forward one content chunk, then a TERMINAL error frame
            // (mid-stream truncation) followed by [DONE] — exactly what the gateway emits.
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write('data: {"choices":[{"delta":{"content":"par"}}]}\n\n');
            res.write(
              'data: {"error":{"message":"The model backend stream ended unexpectedly — the response was truncated. Please retry.","type":"server_error","code":"upstream_error"}}\n\n'
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.end(SSE_HELLO_WORLD);
          return;
        }

        // ── GET /portal/me ───────────────────────────────────────────────────
        if (method === "GET" && url === "/portal/me") {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(
            JSON.stringify({
              tier: "guest",
              models: ["test-model"],
              creditsUsed: 100,
              creditLimit: 1000,
              rpm: 10,
              tpm: 50000,
            })
          );
          return;
        }

        // ── Fallback ─────────────────────────────────────────────────────────
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found", code: "not_found" } }));
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        port: addr.port,
        stop: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// ── Test groups ───────────────────────────────────────────────────────────────

describe("hs stream parser", () => {
  it("keeps LF-framed streams successful when [DONE] is present", async () => {
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((controller) => {
        controller.enqueue(encodeSse('data: {"choices":[{"delta":{"content":"complete"}}]}\n\n'));
        controller.enqueue(encodeSse("data: [DONE]\n\n"));
        controller.close();
      }),
      out: { write: (_value: string) => {} } as any,
    });

    await expect(pending).resolves.toBe("complete");
  });

  it("streams CRLF events before EOF when delimiters and [DONE] cross chunks", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let resolveController!: () => void;
    const controllerReady = new Promise<void>((resolve) => { resolveController = resolve; });
    const written: string[] = [];
    let resolveWritten!: () => void;
    const firstWrite = new Promise<void>((resolve) => { resolveWritten = resolve; });
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((value) => { controller = value; resolveController(); }),
      out: { write: (value: string) => { written.push(value); resolveWritten(); } } as any,
    });
    await controllerReady;

    controller.enqueue(encodeSse('data: {"choices":[{"delta":{"content":"early"}}]}\r'));
    controller.enqueue(encodeSse("\n\r"));
    controller.enqueue(encodeSse("\n"));
    const streamedBeforeEof = await Promise.race([
      firstWrite.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
    ]);

    controller.enqueue(encodeSse("data: [DO"));
    controller.enqueue(encodeSse("NE]\r"));
    controller.enqueue(encodeSse("\n\r\n"));
    controller.close();
    await expect(pending).resolves.toBe("early");
    expect(streamedBeforeEof).toBe(true);
    expect(written.join("")).toContain("early");
  });

  it("accepts [DONE] split across chunks at EOF without a trailing blank line", async () => {
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((controller) => {
        controller.enqueue(encodeSse("data: [DO"));
        controller.enqueue(encodeSse("NE]"));
        controller.close();
      }),
      out: { write: (_value: string) => {} } as any,
    });

    await expect(pending).resolves.toBe("");
  });

  it("rejects EOF without [DONE] after preserving streamed partial text", async () => {
    const written: string[] = [];
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((controller) => {
        controller.enqueue(encodeSse('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        controller.close();
      }),
      out: { write: (value: string) => { written.push(value); } } as any,
    });

    await expect(pending).rejects.toThrow(/incomplete.*\[DONE\]/i);
    expect(written.join("")).toContain("partial");
  });

  it("rejects an empty EOF without [DONE]", async () => {
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((controller) => controller.close()),
      out: { write: (_value: string) => {} } as any,
    });

    await expect(pending).rejects.toThrow(/incomplete.*\[DONE\]/i);
  });

  it("keeps a terminal error frame authoritative when EOF omits [DONE]", async () => {
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((controller) => {
        controller.enqueue(encodeSse('data: {"error":{"message":"upstream failed","code":"upstream_error"}}\n\n'));
        controller.close();
      }),
      out: { write: (_value: string) => {} } as any,
    });

    await expect(pending).rejects.toMatchObject({ message: "upstream failed", code: "upstream_error", midStream: true });
  });

  it("reads the real status and wait from an error sent after a kept-alive 200 (INFER-793)", async () => {
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((controller) => {
        controller.enqueue(encodeSse(": keepalive\n\n"));
        controller.enqueue(encodeSse('data: {"error":{"message":"busy","code":"server_busy","status":503,"retry_after_seconds":2}}\n\n'));
        controller.enqueue(encodeSse("data: [DONE]\n\n"));
        controller.close();
      }),
      out: { write: (_value: string) => {} } as any,
    });

    const err = await pending.catch((e: unknown) => e);
    expect(err).toMatchObject({ message: "busy", code: "server_busy", httpStatus: 503, retryAfter: "2" });
    expect(err).not.toHaveProperty("midStream"); // else the CLI would say "Stream truncated" for a late 400

  });

  it("keeps a terminal error frame authoritative when followed by [DONE]", async () => {
    const pending = ask({
      prompt: "test",
      model: "test-model",
      configDir: streamConfigDir,
      fetch: makeStreamingFetch((controller) => {
        controller.enqueue(encodeSse('data: {"error":{"message":"upstream failed","code":"upstream_error"}}\n\n'));
        controller.enqueue(encodeSse("data: [DONE]\n\n"));
        controller.close();
      }),
      out: { write: (_value: string) => {} } as any,
    });

    await expect(pending).rejects.toMatchObject({ message: "upstream failed", code: "upstream_error", midStream: true });
  });
});

describe("hs-cli — redeem", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer());
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
  });

  afterAll(async () => { await stop(); });

  it("redeem stores the key in config", async () => {
    const result = await redeem({
      code: "inv_testcode",
      baseUrl: `http://127.0.0.1:${port}`,
      configDir,
      fetch: makeFetch(port),
    });

    expect(result.key).toBe("hs_test123456789");
    expect(result.tier).toBe("guest");
    expect(result.models).toEqual(["test-model"]);

    // Verify the key was persisted to disk
    const stored = loadConfig(configDir);
    expect(stored).not.toBeNull();
    expect(stored!.key).toBe("hs_test123456789");
    expect(stored!.baseUrl).toBe(`http://127.0.0.1:${port}`);
  });
});

describe("hs-cli — listModels", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer());
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
    // Pre-seed config so listModels doesn't need redeem
    saveConfig({ baseUrl: `http://127.0.0.1:${port}`, key: "hs_test123456789" }, configDir);
  });

  afterAll(async () => { await stop(); });

  it("listModels returns model ids", async () => {
    const ids = await listModels({ configDir, fetch: makeFetch(port) });
    expect(ids).toEqual(["test-model"]);
  });
});

describe("hs-cli — ask (streaming)", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer());
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
    saveConfig({ baseUrl: `http://127.0.0.1:${port}`, key: "hs_test123456789" }, configDir);
  });

  afterAll(async () => { await stop(); });

  it("ask streams concatenated content 'Hello world'", async () => {
    const tokens: string[] = [];
    // Inject a no-op WriteStream-like sink to capture tokens
    const out = { write: (s: string) => { tokens.push(s); } };

    const result = await ask({
      prompt: "say hello",
      model: "test-model",
      configDir,
      fetch: makeFetch(port),
      out: out as any,
    });

    // The return value is the concatenated content (without the trailing newline from out.write)
    expect(result).toBe("Hello world");
    // Tokens should have been written incrementally
    expect(tokens.join("")).toContain("Hello");
    expect(tokens.join("")).toContain("world");
  });

  it("ask auto-selects first model when none specified", async () => {
    const out = { write: (_s: string) => {} };
    const result = await ask({
      prompt: "test",
      configDir,
      fetch: makeFetch(port),
      out: out as any,
    });
    expect(result).toBe("Hello world");
  });

  it("ask forwards explicit sampler and max-token controls", async () => {
    let sent: Record<string, unknown> | null = null;
    const baseFetch = makeFetch(port);
    const captureFetch: typeof globalThis.fetch = (input, init) => {
      if (init?.body && typeof init.body === "string") sent = JSON.parse(init.body) as Record<string, unknown>;
      return baseFetch(input, init);
    };
    await ask({
      prompt: "solve",
      model: "vibethinker-3b",
      maxTokens: 20_000,
      temperature: 1,
      topP: 0.95,
      topK: 0,
      minP: 0,
      configDir,
      fetch: captureFetch,
      out: { write: () => {} },
    });
    expect(sent).toMatchObject({
      model: "vibethinker-3b",
      max_tokens: 20_000,
      temperature: 1,
      top_p: 0.95,
      top_k: 0,
      min_p: 0,
    });
  });
});

describe("hs-cli — usage", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer());
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
    saveConfig({ baseUrl: `http://127.0.0.1:${port}`, key: "hs_test123456789" }, configDir);
  });

  afterAll(async () => { await stop(); });

  it("usage returns credits info", async () => {
    const info = await usage({ configDir, fetch: makeFetch(port) });
    expect(info.tier).toBe("guest");
    expect(info.models).toEqual(["test-model"]);
    expect(info.creditsUsed).toBe(100);
    expect(info.creditLimit).toBe(1000);
  });
});

describe("hs-cli — 402 credits_exhausted", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer("credits_exhausted"));
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
    saveConfig({ baseUrl: `http://127.0.0.1:${port}`, key: "hs_test123456789" }, configDir);
  });

  afterAll(async () => { await stop(); });

  it("ask surfaces 402 error with credits message", async () => {
    const out = { write: (_s: string) => {} };
    await expect(
      ask({
        prompt: "hello",
        model: "test-model",
        configDir,
        fetch: makeFetch(port),
        out: out as any,
      })
    ).rejects.toMatchObject({
      httpStatus: 402,
      message: expect.stringContaining("credit"),
    });
  });
});

describe("hs-cli — mid-stream upstream_error frame (R6)", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer("stream_error"));
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
    saveConfig({ baseUrl: `http://127.0.0.1:${port}`, key: "hs_test123456789" }, configDir);
  });

  afterAll(async () => { await stop(); });

  it("ask forwards streamed tokens then THROWS a clear truncation error on a terminal error frame", async () => {
    const tokens: string[] = [];
    const out = { write: (s: string) => { tokens.push(s); } };
    await expect(
      ask({ prompt: "hello", model: "test-model", configDir, fetch: makeFetch(port), out: out as any })
    ).rejects.toMatchObject({
      code: "upstream_error",
      message: expect.stringMatching(/truncated|unexpectedly/i),
    });
    // The partial content that DID arrive was still streamed to the user before the error.
    expect(tokens.join("")).toContain("par");
  });
});

describe("hs-cli — 504 upstream_timeout with Retry-After (R6)", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer("upstream_timeout"));
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
    saveConfig({ baseUrl: `http://127.0.0.1:${port}`, key: "hs_test123456789" }, configDir);
  });

  afterAll(async () => { await stop(); });

  it("ask surfaces a 504 upstream_timeout error carrying the Retry-After hint", async () => {
    const out = { write: (_s: string) => {} };
    await expect(
      ask({ prompt: "hello", model: "test-model", configDir, fetch: makeFetch(port), out: out as any })
    ).rejects.toMatchObject({
      httpStatus: 504,
      code: "upstream_timeout",
      retryAfter: "5",
    });
  });
});

describe("hs-cli — 502 upstream_unavailable with NO Retry-After (L1)", () => {
  let port = 0;
  let stop: () => Promise<void>;
  let configDir: string;

  beforeAll(async () => {
    ({ port, stop } = await startMockServer("upstream_unavailable"));
    configDir = mkdtempSync(join(tmpdir(), "hs-test-"));
    saveConfig({ baseUrl: `http://127.0.0.1:${port}`, key: "hs_test123456789" }, configDir);
  });

  afterAll(async () => { await stop(); });

  it("502 with no Retry-After header renders no 'retry in' suffix (L1 fix)", async () => {
    // L1: the 502 branch previously appended "(retry in ${err.retryAfter}s)" unconditionally,
    // producing "(retry in undefineds)" when retryAfter was absent. The fix guards it with
    // err.retryAfter ? ... so no suffix appears when the header is missing.
    const out = { write: (_s: string) => {} };
    const thrownErr = await ask({
      prompt: "hello",
      model: "test-model",
      configDir,
      fetch: makeFetch(port),
      out: out as any,
    }).catch((e: unknown) => e);

    // The error should be thrown (it's a 502)
    expect(thrownErr).toBeInstanceOf(Error);
    const err = thrownErr as Error & { httpStatus?: number; retryAfter?: string };
    expect(err.httpStatus).toBe(502);
    // The error message must NOT contain "retry in undefineds" (or any undefined suffix).
    expect(err.message).not.toContain("undefined");
    // retryAfter should be absent (no Retry-After header was sent)
    expect(err.retryAfter).toBeUndefined();
  });
});

describe("hs-cli — backend failures sent as 503 behind Cloudflare (INFER-804)", () => {
  it.each([
    ["upstream_unavailable", "Backend unavailable: "],
    ["upstream_model_mismatch", "Backend unavailable: "],
    ["upstream_timeout", "Backend timeout: "],
    ["server_busy", "Server busy: "],
  ])("labels a 503 %s by its code", async (code, label) => {
    const server = createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "m", type: "server_error", code } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const home = mkdtempSync(join(tmpdir(), "hs-test-"));
      saveConfig({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, key: "hs_test" }, join(home, ".config", "hs"));
      const stderr = await new Promise<string>((resolve) => {
        execFile(process.execPath, ["client/hs.mjs", "ask", "hello", "--model", "m"], { env: { PATH: process.env["PATH"], HOME: home } }, (_e, _out, err) => resolve(err));
      });
      expect(stderr).toContain(label);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

it("hs still says that a streamed answer was cut off when the model did not match", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"par"}}]}\n\ndata: {"error":{"message":"m","type":"server_error","code":"upstream_model_mismatch"}}\n\n');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const home = mkdtempSync(join(tmpdir(), "hs-test-"));
    saveConfig({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, key: "hs_test" }, join(home, ".config", "hs"));
    const stderr = await new Promise<string>((resolve) => {
      execFile(process.execPath, ["client/hs.mjs", "ask", "hello", "--model", "m"], { env: { PATH: process.env["PATH"], HOME: home } }, (_e, _out, err) => resolve(err));
    });
    expect(stderr).toContain("Stream truncated: ");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

describe("hs-cli — config loading", () => {
  it("loadConfig returns null when no config exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-test-empty-"));
    expect(loadConfig(dir)).toBeNull();
  });

  it("saveConfig + loadConfig round-trips correctly", () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-test-roundtrip-"));
    saveConfig({ baseUrl: "https://example.com", key: "hs_mykey" }, dir);
    const cfg = loadConfig(dir);
    expect(cfg).toEqual({ baseUrl: "https://example.com", key: "hs_mykey" });
  });
});
