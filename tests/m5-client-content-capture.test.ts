import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { createM5Client, M5ClientError } from "../client/m5-client.mjs";
import { main } from "../client/m5.mjs";
import { createMcpStdioBridge } from "../client/m5-stdio-bridge.mjs";

/**
 * #487 — the m5 client never sends content under `content_capture:"none"` to a gateway that does
 * not advertise the opt-out for that tool (an older gateway would silently ignore the argument and
 * capture the content), and fails closed when an advertising gateway does not confirm it.
 */

const SECRET = "hs_owner_content_capture_secret";
const CANARY = "CANARY_CLIENT_RESTRICTED_PROMPT";

function rpcResult(id: number, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: { "content-type": "application/json" } });
}

const ASK_STRUCTURED = {
  model: "m1", text: "answer", finish_reason: "stop", truncated: false, metered: true,
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, reasoning_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null },
};

interface Stub {
  calls: string[];
  bodies: string[];
  fetch: (url: unknown, init?: RequestInit) => Promise<Response>;
}

function stub(opts: { advertised: boolean; echo: boolean; startResult?: Record<string, unknown>; batchOk?: boolean; batchTruncated?: boolean; batchCode?: string | null; batchRefusal?: string; batchMalformed?: unknown; batchRpcError?: unknown; rpcErrorId?: null; envelopeExtra?: Record<string, unknown> }): Stub {
  const calls: string[] = [];
  const bodies: string[] = [];
  const capture = opts.advertised ? { content_capture: { type: "string", enum: ["none"] } } : {};
  return {
    calls,
    bodies,
    fetch: async (_url, init) => {
      const body = String(init?.body);
      bodies.push(body);
      const request = JSON.parse(body) as { id: number; method: string; params: { name?: string } };
      calls.push(request.method === "tools/call" ? request.params.name! : request.method);
      if (request.method === "tools/list") {
        return rpcResult(request.id, { tools: [
          { name: "ask", inputSchema: { type: "object", properties: { model: { type: "string" }, ...capture } } },
          { name: "ask_batch", inputSchema: { type: "object", properties: { tasks: { type: "array" }, ...capture } } },
          { name: "submit_batch", inputSchema: { type: "object", properties: { tasks: { type: "array" }, ...capture } } },
          { name: "code_loop_start", inputSchema: { type: "object", properties: {
            instruction: { type: "string" }, ...capture,
            caps: { type: "object", properties: { total_wall_s: { type: "integer", minimum: 90, maximum: 900 } } },
          } } },
        ] });
      }
      if (request.params.name === "ask") {
        return rpcResult(request.id, {
          content: [{ type: "text", text: "answer" }], isError: false, structuredContent: ASK_STRUCTURED,
          ...(opts.echo ? { _meta: { content_capture: "suppressed" } } : {}),
        });
      }
      if (request.params.name === "submit_batch") {
        if (opts.batchRefusal !== undefined) {
          return rpcResult(request.id, { content: [{ type: "text", text: `submit_batch: refused. ${CANARY}` }], isError: true,
            _meta: { m5_code: opts.batchRefusal, retryable: true } });
        }
        const job = { job_id: "job_x", state: "queued", task_count: 1 };
        return rpcResult(request.id, { content: [{ type: "text", text: "Accepted" }], isError: false, structuredContent: job,
          ...(opts.echo ? { _meta: { content_capture: "suppressed" } } : {}) });
      }
      if (request.params.name === "ask_batch") {
        if ("batchMalformed" in opts) return rpcResult(request.id, opts.batchMalformed);
        if ("batchRpcError" in opts) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: "rpcErrorId" in opts ? opts.rpcErrorId : request.id, error: opts.batchRpcError, ...opts.envelopeExtra }),
            { status: 200, headers: { "content-type": "application/json" } });
        }
        if (opts.batchRefusal !== undefined) {
          // A whole-batch refusal: text only, no results.
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...opts.envelopeExtra,
            result: { content: [{ type: "text", text: `ask_batch: refused. ${CANARY}` }], isError: true,
              _meta: { m5_code: opts.batchRefusal, retryable: false, partial: "leftover" }, partial: [{ text: "leftover" }] } }),
            { status: 200, headers: { "content-type": "application/json" } });
        }
        const ok = opts.batchOk ?? true;
        const entry = opts.batchTruncated
          ? { index: 0, ok: false, model: "m1", text: "partial answer", finish_reason: "length", truncated: true, usage: null,
            error: { message: "Stopped at the token limit.", m5_code: "token_limit", retryable: false, retry_after_seconds: null } }
          : { index: 0, ok, model: ok ? "m1" : null, text: ok ? "answer" : null, finish_reason: ok ? "stop" : null,
            truncated: ok ? false : null, usage: null,
            error: ok ? null : { message: "Not started.", m5_code: opts.batchCode === undefined ? "client_closed" : opts.batchCode, retryable: true, retry_after_seconds: null } };
        return rpcResult(request.id, {
          content: [{ type: "text", text: "batch" }], isError: !ok,
          structuredContent: { results: [entry], succeeded: ok ? 1 : 0, failed: ok ? 0 : 1 },
          ...(opts.echo ? { _meta: { content_capture: "suppressed" } } : {}),
        });
      }
      const started = opts.startResult ?? { work_id: "cl-20261020-00000001", status: "running", ...(opts.echo ? { content_capture: "suppressed" } : {}) };
      return rpcResult(request.id, { content: [{ type: "text", text: JSON.stringify(started) }], isError: false, structuredContent: started });
    },
  };
}

async function client(s: Stub) {
  return createM5Client({ gatewayUrl: "https://gateway.invalid", profile: "codex", credentialStore: { resolve: async () => SECRET }, fetch: s.fetch });
}

describe("ask content_capture:'none'", () => {
  it("preflights the live schema, sends the opt-out, and reports the confirmed marker", async () => {
    const s = stub({ advertised: true, echo: true });
    const result = await (await client(s)).ask({ model: "m1", prompt: CANARY, content_capture: "none" });
    expect(result).toMatchObject({ text: "answer", content_capture: "suppressed" });
    expect(s.calls).toEqual(["tools/list", "ask"]);
    expect(JSON.parse(s.bodies[1]!).params.arguments.content_capture).toBe("none");
  });

  it("never sends the prompt to a gateway that does not advertise the opt-out", async () => {
    const s = stub({ advertised: false, echo: false });
    await expect((await client(s)).ask({ model: "m1", prompt: CANARY, content_capture: "none" }))
      .rejects.toMatchObject({ code: "content_capture_unsupported" });
    expect(s.calls).toEqual(["tools/list"]);
    expect(s.bodies.join("\n")).not.toContain(CANARY);
  });

  it("fails closed when the gateway does not confirm suppression", async () => {
    const s = stub({ advertised: true, echo: false });
    await expect((await client(s)).ask({ model: "m1", prompt: CANARY, content_capture: "none" }))
      .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
  });

  it("rejects an unknown value before any network call", async () => {
    const s = stub({ advertised: true, echo: true });
    await expect((await client(s)).ask({ model: "m1", prompt: CANARY, content_capture: "metadata" }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(s.calls).toEqual([]);
  });

  it("an ordinary ask is unchanged (no preflight, no marker)", async () => {
    const s = stub({ advertised: true, echo: false });
    const result = await (await client(s)).ask({ model: "m1", prompt: "plain" });
    expect(result).not.toHaveProperty("content_capture");
    expect(s.calls).toEqual(["ask"]);
  });
});

describe("code run content_capture:'none'", () => {
  const input = { instruction: CANARY, files: [{ path: "a.txt", content: CANARY }], content_capture: "none", wait: false };

  it("preflights once (also covering total_wall_s) and returns the confirmed start", async () => {
    const s = stub({ advertised: true, echo: true });
    const started = await (await client(s)).codeRun({ ...input, caps: { total_wall_s: 180 } });
    expect(started).toMatchObject({ work_id: "cl-20261020-00000001", content_capture: "suppressed" });
    expect(s.calls).toEqual(["tools/list", "code_loop_start"]);
  });

  it("never dispatches seed content to a gateway that does not advertise the opt-out", async () => {
    const s = stub({ advertised: false, echo: false });
    await expect((await client(s)).codeRun(input)).rejects.toMatchObject({ code: "content_capture_unsupported" });
    expect(s.calls).toEqual(["tools/list"]);
    expect(s.bodies.join("\n")).not.toContain(CANARY);
  });

  it("fails closed when an accepted start is not confirmed as suppressed", async () => {
    const s = stub({ advertised: true, echo: false });
    await expect((await client(s)).codeRun(input)).rejects.toMatchObject({ code: "content_capture_unconfirmed" });
  });

  it("returns a structured refusal unchanged", async () => {
    const refusal = { refusal: "content-capture-unsupported", message: "no relay" };
    const s = stub({ advertised: true, echo: false, startResult: refusal });
    await expect((await client(s)).codeRun(input)).resolves.toMatchObject(refusal);
  });
});

describe("m5 CLI --content-capture", () => {
  function sink() {
    let value = "";
    return { stream: { write(chunk: string) { value += chunk; return true; } }, text: () => value };
  }
  const configLoader = () => ({ version: 1, profiles: { codex: { publicGatewayUrl: "https://public.invalid", privateGatewayUrl: "http://private.invalid:8080" } } });

  it("adds content_capture:'none' to a direct ask", async () => {
    const s = stub({ advertised: true, echo: true });
    const output = sink();
    const error = sink();
    const exit = await main(["--profile", "codex", "--content-capture", "none", "ask"], {
      input: Readable.from([JSON.stringify({ model: "m1", prompt: CANARY })]),
      output: output.stream, error: error.stream, configLoader,
      credentialStore: { resolve: async () => SECRET }, fetch: s.fetch,
    });
    expect(error.text()).toBe("");
    expect(exit).toBe(0);
    expect(JSON.parse(output.text())).toMatchObject({ content_capture: "suppressed" });
    expect(JSON.parse(s.bodies[1]!).params.arguments.content_capture).toBe("none");
  });

  it.each([
    ["an unknown value", ["--profile", "codex", "--content-capture", "full", "ask"]],
    ["a missing value", ["--profile", "codex", "--content-capture"]],
    ["a duplicate", ["--profile", "codex", "--content-capture", "none", "--content-capture", "none", "ask"]],
    ["a command that carries no content", ["--profile", "codex", "--content-capture", "none", "models"]],
  ])("rejects %s before any network access", async (_label, argv) => {
    const s = stub({ advertised: true, echo: true });
    const error = sink();
    const exit = await main(argv, {
      input: Readable.from(["{}"]), output: sink().stream, error: error.stream, configLoader,
      credentialStore: { resolve: async () => SECRET }, fetch: s.fetch,
    });
    expect(exit).toBe(1);
    expect(JSON.parse(error.text()).error.code).toBe("invalid_args");
    expect(s.calls).toEqual([]);
  });
});

describe("stdio MCP bridge content_capture:'none'", () => {
  async function bridge(s: Stub) {
    return createMcpStdioBridge({ client: await client(s), profile: "codex" });
  }
  const call = (name: string, args: Record<string, unknown>) =>
    JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

  it("forwards an ask after the schema preflight and passes the confirmed result through", async () => {
    const s = stub({ advertised: true, echo: true });
    const out = JSON.parse((await (await bridge(s)).handleLine(call("ask", { model: "m1", prompt: CANARY, content_capture: "none" })))!);
    expect(out.result._meta.content_capture).toBe("suppressed");
    expect(s.calls).toEqual(["tools/list", "ask"]);
  });

  it("refuses to forward to a gateway that does not advertise the opt-out", async () => {
    const s = stub({ advertised: false, echo: false });
    const out = JSON.parse((await (await bridge(s)).handleLine(call("code_loop_start", { ...{ instruction: CANARY, files: [] }, content_capture: "none" })))!);
    expect(out.error.data.m5_code).toBe("content_capture_unsupported");
    expect(s.calls).toEqual(["tools/list"]);
    expect(s.bodies.join("\n")).not.toContain(CANARY);
  });

  it("turns an unconfirmed success into an error", async () => {
    const s = stub({ advertised: true, echo: false });
    const out = JSON.parse((await (await bridge(s)).handleLine(call("ask", { model: "m1", prompt: CANARY, content_capture: "none" })))!);
    expect(out.error.data.m5_code).toBe("content_capture_unconfirmed");
    expect(JSON.stringify(out)).not.toContain("answer");
  });

  it("rejects an unknown value without any gateway call", async () => {
    const s = stub({ advertised: true, echo: true });
    const out = JSON.parse((await (await bridge(s)).handleLine(call("ask", { model: "m1", prompt: CANARY, content_capture: "partial" })))!);
    expect(out.error.data.m5_code).toBe("invalid_input");
    expect(s.calls).toEqual([]);
  });

  it("leaves an ordinary ask untouched", async () => {
    const s = stub({ advertised: true, echo: false });
    const out = JSON.parse((await (await bridge(s)).handleLine(call("ask", { model: "m1", prompt: "plain" })))!);
    expect(out.result.isError).toBe(false);
    expect(s.calls).toEqual(["ask"]);
  });
});

describe("generic client entry points cannot bypass the guard", () => {
  it("client.tool('ask', …) preflights and refuses an unadvertised gateway", async () => {
    const s = stub({ advertised: false, echo: false });
    await expect((await client(s)).tool("ask", { model: "m1", prompt: CANARY, content_capture: "none" }))
      .rejects.toMatchObject({ code: "content_capture_unsupported" });
    expect(s.calls).toEqual(["tools/list"]);
    expect(s.bodies.join("\n")).not.toContain(CANARY);
  });

  it("client.rpc(tools/call code_loop_start) preflights and requires confirmation", async () => {
    const message = { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "code_loop_start", arguments: { instruction: CANARY, files: [], content_capture: "none" } } };
    const unsupported = stub({ advertised: false, echo: false });
    await expect((await client(unsupported)).rpc(message)).rejects.toMatchObject({ code: "content_capture_unsupported" });
    expect(unsupported.bodies.join("\n")).not.toContain(CANARY);
    const unconfirmed = stub({ advertised: true, echo: false });
    await expect((await client(unconfirmed)).rpc(message)).rejects.toMatchObject({ code: "content_capture_unconfirmed" });
    const confirmed = stub({ advertised: true, echo: true });
    await expect((await client(confirmed)).rpc(message)).resolves.toMatchObject({ result: { structuredContent: { content_capture: "suppressed" } } });
  });

  // INFER-533: ask_batch carries the same opt-out as ask, so it takes the same preflight and
  // confirmation instead of reaching an older gateway that would ignore the argument.
  it("client.tool('ask_batch', …) with top-level content_capture is preflighted and confirmed", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const unsupported = stub({ advertised: false, echo: false });
    await expect((await client(unsupported)).tool("ask_batch", args)).rejects.toMatchObject({ code: "content_capture_unsupported" });
    expect(unsupported.calls).toEqual(["tools/list"]);
    expect(unsupported.bodies.join("\n")).not.toContain(CANARY);
    const unconfirmed = stub({ advertised: true, echo: false });
    await expect((await client(unconfirmed)).tool("ask_batch", args)).rejects.toMatchObject({ code: "content_capture_unconfirmed" });
    const confirmed = stub({ advertised: true, echo: true });
    await expect((await client(confirmed)).tool("ask_batch", args)).resolves.toBeDefined();
    expect(confirmed.calls).toEqual(["tools/list", "ask_batch"]);
  });

  // INFER-573: submit_batch carries the same job-level opt-out as ask_batch.
  it("client.tool('submit_batch', …) with content_capture is preflighted and confirmed; per-task opt-out refused", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const unsupported = stub({ advertised: false, echo: false });
    await expect((await client(unsupported)).tool("submit_batch", args)).rejects.toMatchObject({ code: "content_capture_unsupported" });
    expect(unsupported.bodies.join("\n")).not.toContain(CANARY);
    const unconfirmed = stub({ advertised: true, echo: false });
    await expect((await client(unconfirmed)).tool("submit_batch", args)).rejects.toMatchObject({ code: "content_capture_unconfirmed" });
    const confirmed = stub({ advertised: true, echo: true });
    await expect((await client(confirmed)).tool("submit_batch", args)).resolves.toBeDefined();
    const perTask = stub({ advertised: true, echo: true });
    await expect((await client(perTask)).tool("submit_batch", { tasks: [{ model: "m1", prompt: CANARY, content_capture: "none" }] }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(perTask.bodies.join("\n")).not.toContain(CANARY);
    // INFER-807: the same for the compact form.
    const inTemplate = stub({ advertised: true, echo: true });
    await expect((await client(inTemplate)).tool("submit_batch", { template: { models: ["m1"], inputs: [CANARY], content_capture: "none" } }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(inTemplate.bodies.join("\n")).not.toContain(CANARY);
  });

  it.each(["invalid_request", "content_capture_unavailable", "job_limit", "route_not_allowed", "invalid_api_key"])(
    "passes through an unconfirmed submit_batch refusal that queued nothing (%s), with fixed text", async (code) => {
      const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
      const refused = stub({ advertised: true, echo: false, batchRefusal: code });
      const out = await (await client(refused)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "submit_batch", arguments: args } });
      expect(out).toMatchObject({ result: { isError: true, _meta: { m5_code: code } } });
      expect(JSON.stringify(out)).not.toContain(CANARY);
    });

  it.each(["invalid_request", "content_capture_unavailable"])(
    "passes through an unconfirmed whole-batch refusal the gateway marks as not run (%s)", async (code) => {
      const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
      const refused = stub({ advertised: true, echo: false, batchRefusal: code });
      await expect((await client(refused)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
        .resolves.toMatchObject({ result: { isError: true, _meta: { m5_code: code } } });
    });

  it.each([["not started", "client_closed"], ["refused by its own check", null], ["refused for an unmarked reason", "route_not_allowed"]])(
    "an unconfirmed batch with item results is refused even when every item was %s", async (_label, code) => {
      const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
      const none = stub({ advertised: true, echo: false, batchOk: false, batchCode: code });
      await expect((await client(none)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
        .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
    });

  it.each([["a string", "done"], ["null", null], ["an array", []]])(
    "refuses an opt-out batch whose success result is %s", async (_label, malformed) => {
      const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
      const bad = stub({ advertised: true, echo: false, batchMalformed: malformed });
      await expect((await client(bad)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
        .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
    });

  it("sends the snapshot it validated even if the caller changes its arguments during the preflight", async () => {
    const s = stub({ advertised: true, echo: true });
    const args: Record<string, unknown> = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const c = await client(s);
    const pending = c.rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } });
    delete args["content_capture"]; // mutated while tools/list is awaited
    await pending;
    expect(s.calls).toEqual(["tools/list", "ask_batch"]);
    expect(JSON.parse(s.bodies[1]!).params.arguments.content_capture).toBe("none");
  });

  it.each([
    ["on the batch", { tasks: [{ model: "m1", prompt: CANARY }], content_capture: undefined }],
    ["on a task", { tasks: [{ model: "m1", prompt: CANARY, content_capture: undefined }], content_capture: "none" }],
  ])("refuses an explicit undefined content_capture %s before anything is sent", async (_label, args) => {
    const s = stub({ advertised: true, echo: true });
    await expect((await client(s)).tool("ask_batch", args as Record<string, unknown>)).rejects.toMatchObject({ code: "invalid_input" });
    expect(s.calls).toEqual([]);
  });

  it("sends the envelope it inspected even if the caller turns a discovery call into an opt-out batch", async () => {
    const s = stub({ advertised: true, echo: true });
    const envelope: Record<string, unknown> = { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} };
    const pending = (await client(s)).rpc(envelope);
    envelope["method"] = "tools/call";
    envelope["params"] = { name: "ask_batch", arguments: { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" } };
    await pending;
    expect(s.calls).toEqual(["tools/list"]);
    expect(s.bodies.join("\n")).not.toContain(CANARY);
  });

  it.each([["missing", undefined], ["an object", { nested: true }]])(
    "refuses an unconfirmed not-run refusal whose text is %s", async (_label, text) => {
      const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
      const odd = stub({ advertised: true, echo: false, batchMalformed: {
        content: [{ type: "text", ...(text === undefined ? {} : { text }) }], isError: true, _meta: { m5_code: "invalid_request" } } });
      await expect((await client(odd)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
        .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
    });

  it("refuses an unconfirmed not-run refusal that is not a single text block", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const odd = stub({ advertised: true, echo: false, batchMalformed: {
      content: [{ type: "resource", resource: { uri: "x", text: "y" } }], isError: true, _meta: { m5_code: "invalid_request" } } });
    await expect((await client(odd)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
  });

  it("passes through a bare JSON-RPC error for an opt-out batch", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const bare = stub({ advertised: true, echo: false, batchRpcError: { code: -32601, message: "Method not found" } });
    await expect((await client(bare)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .resolves.toMatchObject({ error: { code: -32601 } });
  });

  it("hands on only the validated fields of a pre-dispatch RPC error (Codex r10)", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const s = stub({ advertised: true, echo: false, batchRpcError: { code: -32601, message: `Method not found: ${CANARY}` },
      envelopeExtra: { data: { results: [{ index: 0, text: "partial answer" }] } } });
    const out = await (await client(s)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } });
    expect(out).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32601, message: "Method not found" } });
    expect(JSON.stringify(out)).not.toContain(CANARY);
  });

  it("passes through a parse error with a null id under the request's own id (Codex r12)", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const s = stub({ advertised: true, echo: false, batchRpcError: { code: -32700, message: "Parse error" }, rpcErrorId: null });
    const out = await (await client(s)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } });
    expect(out).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32700, message: "Parse error" } });
  });

  it("still rejects a null id on any other error (Codex r12)", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const s = stub({ advertised: true, echo: false, batchRpcError: { code: -32601, message: "Method not found" }, rpcErrorId: null });
    await expect((await client(s)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .rejects.toMatchObject({ code: "malformed_mcp" });
  });

  it("refuses an opt-out notification (no id) before anything is sent (Codex r12)", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const s = stub({ advertised: true, echo: true });
    await expect((await client(s)).rpc({ jsonrpc: "2.0", method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(s.calls).toEqual([]);
  });

  it("refuses a callable envelope whose toJSON would send an opt-out batch (Codex r12)", async () => {
    const s = stub({ advertised: true, echo: true });
    const envelope = Object.assign(() => undefined, {
      toJSON: () => ({ jsonrpc: "2.0", id: 7, method: "tools/call",
        params: { name: "ask_batch", arguments: { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" } } }),
    });
    await expect((await client(s)).rpc(envelope as unknown as Record<string, unknown>)).rejects.toMatchObject({ code: "invalid_input" });
    expect(s.calls).toEqual([]);
    expect(s.bodies.join("\n")).not.toContain(CANARY);
  });

  it("gives a fixed diagnostic when a caller's getter throws the client's own error class (Codex r12)", async () => {
    const s = stub({ advertised: true, echo: true });
    const task = { model: "m1", get prompt(): string { throw new M5ClientError("tool_error", `leak ${CANARY}`); } };
    const error = await (await client(s)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "ask_batch", arguments: { tasks: [task], content_capture: "none" } } }).then(() => null, (e: unknown) => e as { code?: string; message?: string });
    expect(error).toMatchObject({ code: "invalid_input" });
    expect(String(error?.message)).not.toContain(CANARY);
    expect(s.calls).toEqual([]);
  });

  it("refuses a plain wrapper whose toJSON turns it into a batch of calls (Codex r13)", async () => {
    const s = stub({ advertised: true, echo: true });
    const envelope = { toJSON: () => [{ jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "ask_batch", arguments: { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" } } }] };
    await expect((await client(s)).rpc(envelope as unknown as Record<string, unknown>)).rejects.toMatchObject({ code: "invalid_input" });
    expect(s.calls).toEqual([]);
  });

  it("gives a fixed diagnostic when a proxy trap throws during the envelope check (Codex r13)", async () => {
    const s = stub({ advertised: true, echo: true });
    const envelope = new Proxy({}, { getPrototypeOf: () => { throw new Error(CANARY); } });
    const error = await (await client(s)).rpc(envelope).then(() => null, (e: unknown) => e as { code?: string; message?: string });
    expect(error).toMatchObject({ code: "invalid_input" });
    expect(String(error?.message)).not.toContain(CANARY);
    expect(s.calls).toEqual([]);
  });

  it("restores the request id on a null-id parse error for an ordinary call too (Codex r13)", async () => {
    const s = stub({ advertised: true, echo: false, batchRpcError: { code: -32700, message: "Parse error" }, rpcErrorId: null });
    const out = await (await client(s)).rpc({ jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "ask_batch", arguments: { tasks: [{ model: "m1", prompt: "x" }] } } });
    expect(out).toMatchObject({ id: 9, error: { code: -32700 } });
  });

  it("keeps a rebuilt refusal's id inside the redaction boundary (Codex r13)", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const s = stub({ advertised: true, echo: false, batchRefusal: "invalid_request" });
    const out = await (await client(s)).rpc({ jsonrpc: "2.0", id: `id-${SECRET}`, method: "tools/call", params: { name: "ask_batch", arguments: args } });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it.each([["an object", { n: 1 }], ["an array", [1]], ["a non-finite number", Number.NaN]])(
    "refuses an opt-out call whose id is %s before anything is sent (Codex r14)", async (_label, id) => {
      const s = stub({ advertised: true, echo: true });
      await expect((await client(s)).rpc({ jsonrpc: "2.0", id, method: "tools/call",
        params: { name: "ask_batch", arguments: { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" } } }))
        .rejects.toMatchObject({ code: "invalid_input" });
      expect(s.calls).toEqual([]);
    });

  it("rethrows a fresh guard diagnostic, not a guard error the caller changed (Codex r14)", async () => {
    const s = stub({ advertised: true, echo: true });
    const c = await client(s);
    const branded = await c.ask({ model: "m1", prompt: "x", content_capture: "bad" as "none" }).then(() => null, (e: unknown) => e as Error);
    expect(branded).toMatchObject({ code: "invalid_input" });
    branded!.message = `annotated ${CANARY}`;
    const task = { model: "m1", get prompt(): string { throw branded; } };
    const error = await c.rpc({ jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "ask_batch", arguments: { tasks: [task], content_capture: "none" } } }).then(() => null, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: "invalid_input" });
    expect(String(error?.message)).not.toContain(CANARY);
  });

  it("accepts a plain envelope created in another realm (Codex r15)", async () => {
    const { runInNewContext } = await import("node:vm");
    const s = stub({ advertised: true, echo: true });
    const envelope = runInNewContext(`({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })`) as Record<string, unknown>;
    await expect((await client(s)).rpc(envelope)).resolves.toMatchObject({ id: 4 });
    expect(s.calls).toEqual(["tools/list"]);
  });

  it("keeps a null id on an invalid-request error for a request whose id is not valid (Codex r15)", async () => {
    const s = stub({ advertised: true, echo: false, batchRpcError: { code: -32600, message: "Invalid Request" }, rpcErrorId: null });
    const out = await (await client(s)).rpc({ jsonrpc: "2.0", id: { bad: true }, method: "tools/call",
      params: { name: "ask_batch", arguments: { tasks: [{ model: "m1", prompt: "x" }] } } });
    expect(out).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it("hands on only the validated fields of a not-run batch refusal (Codex r10)", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const s = stub({ advertised: true, echo: false, batchRefusal: "invalid_request", envelopeExtra: { data: "leftover" } });
    const out = await (await client(s)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } });
    expect(out).toEqual({ jsonrpc: "2.0", id: 7, result: {
      content: [{ type: "text", text: "ask_batch was refused before any task ran (invalid_request)." }], isError: true,
      _meta: { m5_code: "invalid_request", retryable: false } } });
    expect(JSON.stringify(out)).not.toContain("leftover");
    expect(JSON.stringify(out)).not.toContain(CANARY);
  });

  it.each([
    ["a throwing toJSON", () => ({ tasks: [{ model: "m1", prompt: "x", toJSON: () => { throw new Error(CANARY); } }], content_capture: "none" })],
    ["a cycle", () => { const task: Record<string, unknown> = { model: "m1", prompt: "x" }; task[CANARY] = task; return { tasks: [task], content_capture: "none" }; }],
  ])("refuses arguments with %s with a fixed diagnostic and sends nothing (Codex r11)", async (_label, make) => {
    const s = stub({ advertised: true, echo: true });
    const error = await (await client(s)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: make() } })
      .then(() => null, (e: unknown) => e as { code?: string; message?: string });
    expect(error).toMatchObject({ code: "invalid_input" });
    expect(String(error?.message)).not.toContain(CANARY);
    expect(s.calls).toEqual([]);
  });

  it.each([
    ["carries data", { code: -32603, message: "Internal error", data: { results: [{ index: 0, text: "partial answer" }] } }],
    ["has another field", { code: -32603, message: "Internal error", results: [] }],
    ["is a bare internal error (Codex r9)", { code: -32603, message: "Internal error after: partial answer" }],
    ["is a bare invalid-params error (Codex r9)", { code: -32602, message: "Invalid params" }],
  ])("refuses an opt-out batch whose JSON-RPC error %s", async (_label, error) => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const s = stub({ advertised: true, echo: false, batchRpcError: error });
    await expect((await client(s)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
  });

  it("an unconfirmed text-only batch error without a not-run code is refused", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const unknown = stub({ advertised: true, echo: false, batchRefusal: "upstream_error" });
    await expect((await client(unknown)).rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
  });

  it("an unconfirmed ask_batch whose failed items carry partial answers is refused", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const truncated = stub({ advertised: true, echo: false, batchOk: false, batchTruncated: true });
    await expect((await client(truncated)).rpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
  });

  it("an unconfirmed ask_batch whose items failed after dispatch is refused", async () => {
    const args = { tasks: [{ model: "m1", prompt: CANARY }], content_capture: "none" };
    const upstream = stub({ advertised: true, echo: false, batchOk: false, batchCode: "upstream_error" });
    await expect((await client(upstream)).rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ask_batch", arguments: args } }))
      .rejects.toMatchObject({ code: "content_capture_unconfirmed" });
  });

  it("validates content_capture on every task, not only up to the first opt-out", async () => {
    const s = stub({ advertised: true, echo: true });
    await expect((await client(s)).tool("ask_batch", { content_capture: "none", tasks: [
      { model: "m1", prompt: CANARY, content_capture: "none" },
      { model: "m1", prompt: CANARY, content_capture: "all" },
    ] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(s.calls).toEqual([]);
  });

  it("refuses an opt-out on a single task unless the batch carries it, before any network call", async () => {
    const s = stub({ advertised: true, echo: true });
    await expect((await client(s)).tool("ask_batch", { tasks: [{ model: "m1", prompt: CANARY, content_capture: "none" }] }))
      .rejects.toMatchObject({ code: "invalid_input" });
    await expect((await client(s)).tool("ask_batch", { tasks: [{ model: "m1", prompt: CANARY, content_capture: "all" }], content_capture: "none" }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(s.calls).toEqual([]);
    await expect((await client(s)).tool("ask_batch", { tasks: [{ model: "m1", prompt: CANARY, content_capture: "none" }], content_capture: "none" }))
      .resolves.toBeDefined();
    expect(s.calls).toEqual(["tools/list", "ask_batch"]);
  });

  it("an ask_batch without content_capture is not preflighted", async () => {
    const s = stub({ advertised: false, echo: false });
    await (await client(s)).tool("ask_batch", { tasks: [{ model: "m1", prompt: "hi" }] });
    expect(s.calls).toEqual(["ask_batch"]);
  });
});
