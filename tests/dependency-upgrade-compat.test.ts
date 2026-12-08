import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOpenAIClient, sharedDispatcherFor, AMBIENT_HEADER_ENV } from "../src/runner/openai-client.js";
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
});
