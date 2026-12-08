import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOpenAIClient, requestedRetryDelayMs, sharedDispatcherFor, AMBIENT_HEADER_ENV } from "../src/runner/openai-client.js";
import OpenAI from "openai";
import { isRetryableError } from "../src/runner/openrouter-client.js";
import { legacyUtcDatetime } from "../src/homeserver/zod-compat.js";
import { controlledInstallObservationBaseSchema } from "../src/homeserver/controlled-install.js";

const saved = { ...process.env };
// A developer shell may already set these; every test starts from a clean SDK environment.
beforeEach(() => {
  for (const key of [AMBIENT_HEADER_ENV, "OPENAI_LOG", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"]) delete process.env[key];
});
afterEach(() => {
  for (const key of [AMBIENT_HEADER_ENV, "OPENAI_LOG", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("zod 4 keeps the zod 3 UTC timestamp grammar (INFER-554)", () => {
  it.each([
    ["2026-12-08T12:30Z", true],
    ["2026-12-08T12:30:00Z", true],
    ["2026-12-08T12:30:00.123Z", true],
    ["2026-02-30T12:30:00Z", false],
    ["2026-12-08T12:30:00+01:00", false],
    ["2026-12-08 12:30:00Z", false],
  ])("%s -> %s", (value, ok) => {
    expect(legacyUtcDatetime().safeParse(value).success).toBe(ok);
    expect(controlledInstallObservationBaseSchema.shape.observedAt.safeParse(value).success).toBe(ok);
  });
});

describe("createOpenAIClient isolates provider clients from ambient OpenAI env (INFER-554)", () => {
  it("refuses to build a client while OPENAI_CUSTOM_HEADERS is set", () => {
    process.env[AMBIENT_HEADER_ENV] = "Authorization: Bearer other-gateway";
    expect(() => createOpenAIClient({ baseURL: "https://openrouter.ai/api/v1", apiKey: "k" }))
      .toThrow(/OPENAI_CUSTOM_HEADERS/);
  });

  it("keeps SDK logging off and drops OpenAI account headers even when the env sets them", () => {
    process.env["OPENAI_LOG"] = "debug";
    process.env["OPENAI_ORG_ID"] = "org-ambient";
    process.env["OPENAI_PROJECT_ID"] = "proj-ambient";
    const client = createOpenAIClient({ baseURL: "http://127.0.0.1:9/v1", apiKey: "k" });
    expect(client.logLevel).toBe("off");
    expect(client.organization).toBeNull();
    expect(client.project).toBeNull();
    expect(client.timeout).toBe(600_000);
  });

  it("shares one keep-alive transport per timeout across per-call clients", () => {
    expect(sharedDispatcherFor(600_000)).toBe(sharedDispatcherFor(600_000));
    expect(sharedDispatcherFor(900_000)).not.toBe(sharedDispatcherFor(600_000));
  });

  it("sends only the destination's own credential", async () => {
    let seen: Headers | undefined;
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      seen = new Headers(req.headers as Record<string, string>);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      process.env["OPENAI_ORG_ID"] = "org-ambient";
      const client = createOpenAIClient({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "dest-key", timeout: 900_000 });
      await client.models.list();
      expect(seen?.get("authorization")).toBe("Bearer dest-key");
      expect(seen?.get("openai-organization")).toBeNull();
    } finally {
      server.close();
    }
  });

  it("surfaces a 429 whose Retry-After exceeds 60 s instead of sleeping until it (openai 4 parity)", async () => {
    const { createServer } = await import("node:http");
    let calls = 0;
    const server = createServer((_req, res) => {
      calls++;
      res.statusCode = 429;
      res.setHeader("retry-after", "3600");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { message: "daily quota exhausted" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      const client = createOpenAIClient({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "k", maxRetries: 2 });
      const started = Date.now();
      const error = await client.models.list().then(() => null, (e: unknown) => e as { status?: number; headers?: Headers });
      expect(error?.status).toBe(429);
      expect(error?.headers?.get("retry-after")).toBe("3600");
      expect(calls).toBe(1);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      server.close();
    }
  });

  it("parses Retry-After the way the SDK does", () => {
    expect(requestedRetryDelayMs(new Headers({ "retry-after": "3600" }))).toBe(3_600_000);
    expect(requestedRetryDelayMs(new Headers({ "retry-after-ms": "250" }))).toBe(250);
    expect(requestedRetryDelayMs(new Headers({ "retry-after": "Thu, 01 Jan 2099 00:00:00 GMT" }), 0)).toBeGreaterThan(60_000);
    expect(requestedRetryDelayMs(new Headers())).toBeNull();
  });

  async function serveRetrying(status: number, headers: Record<string, string>) {
    const { createServer } = await import("node:http");
    const times: number[] = [];
    const server = createServer((_req, res) => {
      times.push(Date.now());
      res.statusCode = status;
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { message: "busy" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const client = createOpenAIClient({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "k", maxRetries: 2 });
    const error = await client.models.list().then(() => null, (e: unknown) => e as { status?: number });
    server.close();
    return { error, times };
  }

  it.each([
    ["exactly 60 s", { "retry-after": "60" }],
    ["an hour with an affirmative x-should-retry", { "retry-after": "3600", "x-should-retry": "true" }],
  ])("surfaces %s at once", async (_label, headers) => {
    const { error, times } = await serveRetrying(429, headers);
    expect(error?.status).toBe(429);
    expect(times).toHaveLength(1);
  });

  it.each([
    ["Retry-After: 0", { "retry-after": "0" }],
    ["Retry-After-ms: 0", { "retry-after-ms": "0" }],
    ["an unparseable Retry-After", { "retry-after": "soon" }],
  ])("backs off instead of retrying instantly on %s", async (_label, hint) => {
    const { error, times } = await serveRetrying(503, hint);
    expect(error?.status).toBe(503);
    expect(times).toHaveLength(3);
    // SDK default backoff: >= 0.375 s then >= 0.75 s (jitter takes up to 25 %).
    expect(times[2]! - times[0]!).toBeGreaterThan(1_000);
  });

  it("the OpenRouter runner does not re-retry a response the client marked terminal", () => {
    const terminal = OpenAI.APIError.generate(429, { error: { message: "quota" } }, undefined, new Headers({ "retry-after": "120", "x-should-retry": "false" }));
    const transient = OpenAI.APIError.generate(429, { error: { message: "slow down" } }, undefined, new Headers({ "retry-after": "2" }));
    expect(isRetryableError(terminal)).toBe(false);
    expect(isRetryableError(transient)).toBe(true);
  });
});
