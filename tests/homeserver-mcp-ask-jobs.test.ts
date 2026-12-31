import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";

/**
 * INFER-573: asynchronous ask jobs (submit_batch / job_status / job_result / job_cancel / list_jobs)
 * run every task through the single-ask path, are visible only to the submitting credential, and
 * stop when that credential is revoked or narrowed.
 */

let upstream: Server;
let upstreamHits = 0;
let inflight = 0;
let maxInflight = 0;
let gatewayPort = 0;
let stopGateway: (() => Promise<void>) | null = null;
const keys: Record<string, string> = {};
let revokeDoomed: () => void = () => {};
let narrowKey: () => unknown = () => {};
let narrowLive: () => unknown = () => {};
let narrowHost: () => unknown = () => {};
let hold: Promise<void> | null = null;
let mcp: typeof import("../src/homeserver/mcp.js");

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "hs-ask-jobs-"));
  initDb(join(dir, "test.db"));

  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/running") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: [] }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mellum", object: "model" }, { id: "other", object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      upstreamHits++;
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ content: string }> };
      const user = body.messages[body.messages.length - 1]!.content;
      if (user.includes("REVOKE-NOW")) revokeDoomed();
      if (user.includes("NARROW-NOW")) narrowKey();
      if (user.includes("HOLD") && hold !== null) await hold;
      // INFER-779: a cancelled job aborts its in-flight fetch; the socket is gone by the time
      // the hold releases, so never write to a destroyed response (note: req.destroyed is true
      // once the request body stream finishes in Node 24, so check res.destroyed only).
      if (res.destroyed || res.writableEnded) {
        inflight--;
        return;
      }
      if (user.includes("BUSY-503")) {
        inflight--;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "busy" } }));
        return;
      }
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) {
          inflight--;
          return;
        }
        inflight--;
        const echo = /TASK-(\d+)/.exec(user)?.[0] ?? "none";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "cmpl-1",
          choices: [{ message: { role: "assistant", content: `ANSWER ${echo}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }));
      }, 10);
    });
  });
  const upstreamPort = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () =>
    resolve((upstream.address() as { port: number }).port)));

  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${upstreamPort}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_MAX_INFLIGHT"] = "8";
  process.env["HOMESERVER_PER_REQUEST_MAX_TOKENS"] = "256";
  process.env["HOMESERVER_REQUEST_LOG"] = "off";
  delete process.env["HOMESERVER_ASK_JOBS"];
  delete process.env["HOMESERVER_EXPOSURE_FINGERPRINT_KEY"];
  delete process.env["HOMESERVER_API_KEYS"];
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];
  delete process.env["HOMESERVER_MONITOR_API_KEYS"];

  const keystore = await import("../src/homeserver/keystore.js");
  const mint = (alias: string, tier: "owner" | "guest", scope: string, maxParallel: number, models: string[] = []) =>
    keystore.mintKey({ alias, tier, scope: scope as never, maxParallel, modelAllowList: models },
      { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel }).plaintextKey;
  keys["ask"] = mint("jobs-ask", "owner", "ask", 2, ["mellum"]);
  keys["other"] = mint("jobs-other", "owner", "agent", 2);
  keys["serial"] = mint("jobs-serial", "owner", "agent", 1);
  keys["guest"] = mint("jobs-guest", "guest", "inference", 2);
  keys["zero"] = mint("jobs-zero", "owner", "agent", 0);
  keys["slow"] = keystore.mintKey({ alias: "jobs-rpm1", tier: "owner", scope: "agent" as never, maxParallel: 1, modelAllowList: [] },
    { rpm: 1, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 1 }).plaintextKey;
  keys["doomed"] = mint("jobs-doomed", "owner", "agent", 1);
  revokeDoomed = () => keystore.revokeKey("jobs-doomed");
  keys["narrowed"] = mint("jobs-narrowed", "owner", "inference", 1);
  narrowKey = () => keystore.restrictKey("jobs-narrowed", { scope: "ask" });
  keys["narrowLive"] = mint("jobs-narrow-live", "owner", "inference", 1);
  narrowLive = () => keystore.restrictKey("jobs-narrow-live", { scope: "ask" });
  keys["hostNarrow"] = mint("jobs-host-narrow", "owner", "agent", 1);
  keys["hostA"] = mint("jobs-host-a", "owner", "agent", 4);
  keys["ownerInference"] = mint("jobs-owner-inference", "owner", "inference", 1);
  keys["admin"] = mint("jobs-admin", "owner", "admin", 1);
  narrowHost = () => keystore.restrictKey("jobs-host-narrow", { scope: "ask" });

  mcp = await import("../src/homeserver/mcp.js");
  const gw = await import("../src/homeserver/gateway.js");
  const handle = await gw.startGateway();
  gatewayPort = handle.port;
  stopGateway = handle.stop;
});

afterAll(async () => {
  if (stopGateway) await stopGateway();
  await new Promise<void>((r) => upstream.close(() => r()));
  delete process.env["HOMESERVER_REQUEST_LOG"];
});

beforeEach(() => {
  mcp.resetAskJobsForTests();
});

async function rpc(key: string, method: string, params?: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  });
  expect(res.status).toBe(200);
  return res.json();
}
const tool = (key: string, name: string, args: Record<string, unknown>) => rpc(key, "tools/call", { name, arguments: args });
async function admissionRejections(): Promise<{ total: number; byReason: Record<string, number> }> {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/admin/admission`, { headers: { authorization: `Bearer ${keys["admin"]}` } });
  expect(res.status).toBe(200);
  return (await res.json()).rejections;
}
const task = (n: number, extra: Record<string, unknown> = {}) => ({ model: "mellum", prompt: `TASK-${n}`, ...extra });

async function submit(key: string, tasks: unknown[]): Promise<string> {
  const body = await tool(key, "submit_batch", { tasks });
  expect(body.result.isError).toBe(false);
  return body.result.structuredContent.job_id as string;
}

describe("asynchronous ask jobs", () => {
  it("are advertised to owner minted keys only, with ask's arguments as the item schema", async () => {
    const tools = (await rpc(keys["ask"]!, "tools/list")).result.tools as Array<{ name: string; inputSchema: any }>;
    for (const name of ["submit_batch", "job_status", "job_result", "job_cancel", "list_jobs"]) {
      expect(tools.some((t) => t.name === name)).toBe(true);
    }
    const ask = tools.find((t) => t.name === "ask")!;
    const submitDef = tools.find((t) => t.name === "submit_batch")!;
    const { content_capture: _jobOnly, files: _noFiles, wait_seconds: _askOnly, project: _onJob, ...askProperties } = ask.inputSchema.properties;
    expect(submitDef.inputSchema.properties.tasks.items).toEqual({ ...ask.inputSchema, properties: askProperties });
    // An owner agent key's ask advertises files; its submit_batch items never do.
    const agentTools = (await rpc(keys["other"]!, "tools/list")).result.tools as Array<{ name: string; inputSchema: any; _meta?: unknown }>;
    expect(agentTools.find((t) => t.name === "ask")!.inputSchema.properties).toHaveProperty("files");
    const agentSubmit = agentTools.find((t) => t.name === "submit_batch")!;
    expect(agentSubmit.inputSchema.properties.tasks.items.properties).not.toHaveProperty("files");
    expect(agentSubmit._meta).toBeUndefined();
    expect(submitDef.inputSchema.properties.tasks.maxItems).toBe(200);

    const guestTools = (await rpc(keys["guest"]!, "tools/list")).result.tools as Array<{ name: string }>;
    expect(guestTools.some((t) => t.name === "submit_batch")).toBe(false);
    const guest = await tool(keys["guest"]!, "submit_batch", { tasks: [task(0)] });
    expect(guest.result.isError).toBe(true);
    expect(guest.result.content[0].text).toMatch(/Unknown tool/);
  });

  it("INFER-805: shows the named project with the job and its model calls, and keeps guests anonymous", async () => {
    const admin = async (path: string) =>
      (await fetch(`http://127.0.0.1:${gatewayPort}${path}`, { headers: { authorization: `Bearer ${keys["admin"]}` } })).json() as Promise<any>;
    // /ops/queue also lists the machine's own observer queues: point it at an empty directory.
    vi.stubEnv("HOMESERVER_HOST_SNAPSHOT_DIR", mkdtempSync(join(tmpdir(), "hs-no-snapshot-")));
    let release!: () => void;
    hold = new Promise<void>((r) => { release = r; });
    try {
      const named = await tool(keys["ask"]!, "submit_batch", { project: "munin-memory", tasks: [task(0, { prompt: "HOLD" })] });
      expect(named.result.isError).toBe(false);
      await submit(keys["other"]!, [task(1)]); // no project: the calling program's name, as in INFER-780
      const direct = tool(keys["hostA"]!, "ask", { ...task(2, { prompt: "HOLD" }), project: "heimdall" });
      const batch = tool(keys["hostA"]!, "ask_batch", { project: "hugin", tasks: [task(3, { prompt: "HOLD" })] });
      const guest = tool(keys["guest"]!, "ask", { ...task(4, { prompt: "HOLD" }), project: "guest-secret" });
      await expect.poll(async () => (await admin("/admin/admission")).slots.length).toBe(4);

      const queue = await admin("/ops/queue");
      expect(queue.items.map((i: any) => [i.source, i.state, i.client])).toEqual([
        ["ask", "running", "munin-memory"], ["ask", "waiting", "node"],
      ]);
      const live = await admin("/admin/admission");
      expect(live.slots.map((a: any) => `${a.lane}:${a.client}`).sort())
        .toEqual(["guest:null", "owner:heimdall", "owner:hugin", "owner:munin-memory"]);
      expect(JSON.stringify([queue, live])).not.toContain("guest-secret");
      release();
      for (const done of await Promise.all([direct, batch, guest])) expect(done.result.isError).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      release();
      hold = null;
      await mcp.askJobsIdleForTests();
    }
  });

  it("INFER-805: offers project to owners only and refuses a malformed one before anything runs", async () => {
    const schemas = async (key: string) => Object.fromEntries(
      ((await rpc(key, "tools/list")).result.tools as Array<{ name: string; inputSchema: any }>).map((t) => [t.name, t.inputSchema]));
    const owner = await schemas(keys["ask"]!);
    for (const name of ["ask", "ask_batch", "submit_batch"]) expect(owner[name].properties).toHaveProperty("project");
    for (const name of ["ask_batch", "submit_batch"]) expect(owner[name].properties.tasks.items.properties).not.toHaveProperty("project");
    expect(JSON.stringify(await schemas(keys["guest"]!))).not.toContain('"project"');

    const before = upstreamHits;
    for (const [name, args] of [
      ["ask", task(0, { project: "two words" })],
      ["ask_batch", { project: "", tasks: [task(0)] }],
      ["submit_batch", { project: "x".repeat(65), tasks: [task(0)] }],
      ["submit_batch", { tasks: [task(0, { project: "on-a-task" })] }],
    ] as const) {
      const out = await tool(keys["ask"]!, name, args);
      expect(out.result.isError).toBe(true);
      expect(out.result.content[0].text).toContain("project");
    }
    expect(upstreamHits).toBe(before);
    // Not given, or only padded: runs, like the header would.
    for (const project of [null, " heimdall "]) {
      expect((await tool(keys["ask"]!, "ask", task(0, { project }))).result.isError).toBe(false);
    }
  });

  it("accepts at once, runs every task through ask, and returns results in input order", async () => {
    const before = upstreamHits;
    const id = await submit(keys["ask"]!, Array.from({ length: 30 }, (_, n) => task(n)));
    expect(id).toMatch(/^job_[A-Za-z0-9_-]{24}$/);
    await mcp.askJobsIdleForTests();
    const status = (await tool(keys["ask"]!, "job_status", { job_id: id })).result.structuredContent;
    expect(status).toMatchObject({ state: "completed", task_count: 30, done: 30, succeeded: 30, failed: 0, stop_reason: null });
    expect(Date.parse(status.expires_at) - Date.parse(status.finished_at)).toBe(24 * 3600 * 1000);
    expect(upstreamHits - before).toBe(30);

    const page1 = (await tool(keys["ask"]!, "job_result", { job_id: id })).result.structuredContent;
    expect(page1.results.map((r: any) => r.index)).toEqual(Array.from({ length: 25 }, (_, n) => n));
    expect(page1.next_offset).toBe(25);
    const page2 = (await tool(keys["ask"]!, "job_result", { job_id: id, offset: 25, limit: 100 })).result.structuredContent;
    expect(page2.results.map((r: any) => r.text)).toEqual([25, 26, 27, 28, 29].map((n) => `ANSWER TASK-${n}`));
    expect(page2.next_offset).toBeNull();
    expect(page2.results[0]).toMatchObject({ ok: true, model: "mellum", finish_reason: "stop", error: null });
  });

  it("expands a template model by model, with the same authorization per task (INFER-807)", async () => {
    const template = { models: ["mellum", "other"], inputs: ["TASK-1", "TASK-2"], prompt: "Do {{input}} now", max_tokens: 20 };
    const body = await tool(keys["ask"]!, "submit_batch", { template });
    expect(body.result.structuredContent.task_count).toBe(4);
    await mcp.askJobsIdleForTests();
    const r = (await tool(keys["ask"]!, "job_result", { job_id: body.result.structuredContent.job_id })).result.structuredContent.results;
    expect(r.slice(0, 2).map((e: any) => [e.model, e.text])).toEqual([["mellum", "ANSWER TASK-1"], ["mellum", "ANSWER TASK-2"]]);
    expect(r.slice(2).map((e: any) => e.error.m5_code)).toEqual(["model_not_allowed", "model_not_allowed"]);
  });

  describe("a slow ask becomes a job (INFER-801)", () => {
    const slowAsk = (key: string, extra: Record<string, unknown> = {}) =>
      tool(key, "ask", { model: "mellum", prompt: "TASK-7 HOLD", wait_seconds: 1, ...extra });
    const held = (): (() => void) => {
      let release!: () => void;
      hold = new Promise<void>((resolve) => { release = resolve; });
      return () => { hold = null; release(); };
    };

    it("hands back a job id, sends the prompt once, and keeps the answer for the same key only", async () => {
      const release = held();
      const before = upstreamHits;
      try {
        const { result } = await slowAsk(keys["ask"]!);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(result._meta).toMatchObject({ m5_code: "answer_pending", retryable: false });
        const jobId = result._meta.job_id as string;
        expect((await tool(keys["ask"]!, "job_status", { job_id: jobId })).result.structuredContent).toMatchObject({ state: "running", done: 0 });
        expect((await tool(keys["other"]!, "job_status", { job_id: jobId })).result._meta.m5_code).toBe("unknown_job");
        release();
        await mcp.askJobsIdleForTests();
        const done = (await tool(keys["ask"]!, "job_result", { job_id: jobId })).result.structuredContent;
        expect(done).toMatchObject({ state: "completed", succeeded: 1, next_offset: null });
        expect(done.results[0]).toMatchObject({ ok: true, model: "mellum", text: "ANSWER TASK-7" });
        expect(upstreamHits).toBe(before + 1);
      } finally {
        release();
        await mcp.askJobsIdleForTests();
      }
    });

    it("answers as usual when the model is quick, and leaves no job behind", async () => {
      const { result } = await tool(keys["ask"]!, "ask", { model: "mellum", prompt: "TASK-1", wait_seconds: 1 });
      expect(result).toMatchObject({ isError: false, structuredContent: { text: "ANSWER TASK-1" } });
      expect((await tool(keys["ask"]!, "list_jobs", {})).result.structuredContent.jobs).toEqual([]);
    });

    it("does not wait behind a running batch, and job_cancel stops the model call", async () => {
      const release = held();
      try {
        const batch = await submit(keys["hostA"]!, [task(0, { prompt: "TASK-0 HOLD" })]);
        const jobId = (await slowAsk(keys["hostA"]!)).result._meta.job_id as string;
        const list = (await tool(keys["hostA"]!, "list_jobs", {})).result.structuredContent;
        expect(list.jobs.map((job: any) => [job.job_id, job.state])).toEqual([[batch, "running"], [jobId, "running"]]);
        expect(list.job_slots_free).toBe(2);
        expect((await tool(keys["hostA"]!, "job_cancel", { job_id: jobId })).result.structuredContent.state).toBe("cancelled");
        await expect.poll(async () => (await tool(keys["hostA"]!, "job_status", { job_id: jobId })).result.structuredContent.finished_at).not.toBeNull();
        expect((await tool(keys["hostA"]!, "job_status", { job_id: batch })).result.structuredContent.state).toBe("running");
      } finally {
        release();
        await mcp.askJobsIdleForTests();
      }
    });

    it("drops a kept ask before a finished batch when a new job needs room", async () => {
      mcp.resetAskJobsForTests({ maxRetainedPerOwner: 2 });
      const batch = await submit(keys["ask"]!, [task(0)]);
      await mcp.askJobsIdleForTests();
      const release = held();
      const kept = (await slowAsk(keys["ask"]!)).result._meta.job_id as string;
      release();
      await mcp.askJobsIdleForTests();
      const newest = await submit(keys["ask"]!, [task(1)]);
      await mcp.askJobsIdleForTests();
      const ids = (await tool(keys["ask"]!, "list_jobs", {})).result.structuredContent.jobs.map((job: any) => job.job_id);
      expect(ids.sort()).toEqual([batch, newest].sort());
      expect(ids).not.toContain(kept);
    });

    it("hides the answer once its key is narrowed after the job id was handed back", async () => {
      const keystore = await import("../src/homeserver/keystore.js");
      const key = keystore.mintKey({ alias: "jobs-kept-narrow", tier: "owner", scope: "agent" as never, maxParallel: 1, modelAllowList: [] },
        { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 1 }).plaintextKey;
      const release = held();
      const jobId = (await slowAsk(key)).result._meta.job_id as string;
      keystore.restrictKey("jobs-kept-narrow", { scope: "ask" });
      expect((await tool(key, "job_result", { job_id: jobId })).result._meta.m5_code).toBe("unknown_job");
      release();
      await mcp.askJobsIdleForTests();
      expect((await tool(key, "job_result", { job_id: jobId })).result._meta.m5_code).toBe("unknown_job");
    });

    it("goes on waiting when no job can be kept", async () => {
      mcp.resetAskJobsForTests({ maxActivePerOwner: 0 });
      const release = held();
      const answer = slowAsk(keys["ask"]!);
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      release();
      expect((await answer).result).toMatchObject({ isError: false, structuredContent: { text: "ANSWER TASK-7" } });
    });

    it("waits 45 s for an OAuth connector and without limit for a key, and aborts with a caller that leaves early", async () => {
      const { runAskWithWait } = await import("../src/homeserver/mcp-ask-jobs.js");
      const { AskJobStore } = await import("../src/homeserver/ask-jobs.js");
      vi.useFakeTimers();
      try {
        const start = (principal: Record<string, unknown>, clientClosed?: AbortSignal) => {
          let signal: AbortSignal | undefined;
          let settled: any = null;
          void runAskWithWait({ model: "mellum", prompt: "x" }, {
            principal: { tier: "owner", scope: "ask", keyHash: "k", ...principal }, cfg: { askJobs: "on" }, askJobs: new AskJobStore(), clientClosed,
          } as never, {
            callTool: (_name: string, _args: unknown, ctx: { signal?: AbortSignal }) => { signal = ctx.signal; return new Promise(() => {}); },
          } as never).then((out) => { settled = out; });
          return { signal: () => signal, settled: () => settled };
        };
        const gone = new AbortController();
        const [oauth, key, left] = [start({ oauthGrantId: "g" }), start({}), start({ oauthGrantId: "g" }, gone.signal)];
        gone.abort();
        expect(left.signal()?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(44_000);
        expect(oauth.settled()).toBeNull();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(oauth.settled().meta).toMatchObject({ m5_code: "answer_pending" });
        await vi.advanceTimersByTimeAsync(600_000);
        expect([key.settled(), left.settled()]).toEqual([null, null]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("refuses a bad or unusable wait_seconds before anything runs, and offers it next to the job tools only", async () => {
      const before = upstreamHits;
      for (const [key, extra] of [["ask", { wait_seconds: 0 }], ["ask", { wait_seconds: 51 }], ["ask", { wait_seconds: "5" }],
        ["other", { files: ["/x"] }], ["guest", {}]] as const) {
        expect((await slowAsk(keys[key]!, extra)).result._meta.m5_code).toBe("invalid_request");
      }
      expect((await tool(keys["ask"]!, "submit_batch", { tasks: [task(0, { wait_seconds: 5 })] })).result.isError).toBe(true);
      expect(upstreamHits).toBe(before);
      const props = async (key: string, name: string) => {
        const schema = (await rpc(key, "tools/list")).result.tools.find((t: any) => t.name === name).inputSchema;
        return name === "ask" ? schema.properties : schema.properties.tasks.items.properties;
      };
      expect(await props(keys["other"]!, "ask")).toHaveProperty("wait_seconds");
      expect(await props(keys["guest"]!, "ask")).not.toHaveProperty("wait_seconds");
      for (const name of ["ask_batch", "submit_batch"]) expect(await props(keys["other"]!, name)).not.toHaveProperty("wait_seconds");
    });
  });

  it("keeps the ask authorization per task: a model outside the key's allow-list fails on its own", async () => {
    const id = await submit(keys["ask"]!, [task(0), task(1, { model: "other" }), task(2)]);
    await mcp.askJobsIdleForTests();
    const r = (await tool(keys["ask"]!, "job_result", { job_id: id })).result.structuredContent.results;
    expect(r.map((e: any) => e.ok)).toEqual([true, false, true]);
    expect(r[1].error.m5_code).toBe("model_not_allowed");
  });

  it("is invisible to every other credential", async () => {
    const id = await submit(keys["ask"]!, [task(0)]);
    await mcp.askJobsIdleForTests();
    for (const name of ["job_status", "job_result", "job_cancel"]) {
      const body = await tool(keys["other"]!, name, { job_id: id });
      expect(body.result.isError).toBe(true);
      expect(body.result._meta.m5_code).toBe("unknown_job");
      expect(JSON.stringify(body)).not.toContain("ANSWER");
    }
    expect((await tool(keys["other"]!, "list_jobs", {})).result.structuredContent.jobs).toEqual([]);
    const mine = (await tool(keys["ask"]!, "list_jobs", {})).result.structuredContent.jobs;
    expect(mine.map((j: any) => j.job_id)).toEqual([id]);
  });

  it.each([
    ["no tasks", {}],
    ["empty tasks", { tasks: [] }],
    ["201 tasks", { tasks: Array.from({ length: 201 }, (_, n) => task(n)) }],
    ["tasks and a template together", { tasks: [task(0)], template: { models: ["mellum"], inputs: ["a"] } }],
    ["a template over the task limit", { template: { models: ["mellum", "other"], inputs: Array.from({ length: 101 }, (_, n) => `${n}`) } }],
    ["a template with files", { template: { models: ["mellum"], inputs: ["a"], files: ["/tmp/x"] } }],
    ["a template with content_capture", { template: { models: ["mellum"], inputs: ["a"], content_capture: "none" } }],
    ["a template with a bad shared field", { template: { models: ["mellum"], inputs: ["a"], max_tokens: "10" } }],
    ["unknown argument", { tasks: [task(0)], model: "mellum" }],
    ["an item without a prompt", { tasks: [task(0), { model: "mellum" }] }],
    ["a mistyped item field", { tasks: [task(0), task(1, { max_tokens: "10" })] }],
    ["a per-item content_capture", { tasks: [task(0, { content_capture: "none" })] }],
    ["a content_capture the gateway cannot honour", { tasks: [task(0)], content_capture: "none" }],
    ["a later item with a bad response_format", { tasks: [task(0), task(1, { response_format: { type: "xml" } })] }],
    ["a later item with a bad output_profile", { tasks: [task(0), task(1, { output_profile: "long" })] }],
    ["a later item with a bad reasoning_effort", { tasks: [task(0), task(1, { reasoning_effort: "max" })] }],
    ["a later item with a non-boolean include_reasoning", { tasks: [task(0), task(1, { include_reasoning: "yes" })] }],
    ["a later item with a bad traffic_purpose", { tasks: [task(0), task(1, { traffic_purpose: "prod" })] }],
    ["an item with server-side files", { tasks: [task(0, { files: ["/tmp/x"] })] }],
  ])("refuses %s before anything is queued", async (_label, args) => {
    const before = upstreamHits;
    const body = await tool(keys["ask"]!, "submit_batch", args);
    expect(body.result.isError).toBe(true);
    await mcp.askJobsIdleForTests();
    expect(upstreamHits).toBe(before);
    expect((await tool(keys["ask"]!, "list_jobs", {})).result.structuredContent.jobs).toEqual([]);
  });

  it("runs one job at a time, never above the key's max_parallel, and cancels a queued job", async () => {
    let release!: () => void;
    hold = new Promise<void>((r) => { release = r; });
    maxInflight = 0;
    const first = await submit(keys["serial"]!, [task(0, { prompt: "TASK-0 HOLD" }), task(1), task(2)]);
    const second = await submit(keys["serial"]!, [task(3), task(4)]);
    const queued = (await tool(keys["serial"]!, "job_status", { job_id: second })).result.structuredContent;
    // INFER-810: a queued caller sees what it waits for; the running job itself waits for nothing.
    expect(queued).toMatchObject({ state: "queued", queue_position: 1, waiting_for: { models: ["mellum"], tasks_left: 3, running_seconds: expect.any(Number) } });
    expect((await tool(keys["serial"]!, "job_status", { job_id: first })).result.structuredContent.waiting_for).toBeNull();
    const rejectionsBefore = await admissionRejections();
    const free = async () => (await tool(keys["serial"]!, "list_jobs", {})).result.structuredContent.job_slots_free;
    expect(await free()).toBe(2);
    await submit(keys["serial"]!, [task(5)]);
    await submit(keys["serial"]!, [task(6)]);
    expect(await free()).toBe(0);
    const fifth = await tool(keys["serial"]!, "submit_batch", { tasks: [task(7)] });
    expect(fifth.result.isError).toBe(true);
    expect(fifth.result._meta).toMatchObject({ m5_code: "job_limit", retryable: true });
    // INFER-638: the per-credential cap refusal is counted once in the admin view.
    const rejectionsAfter = await admissionRejections();
    expect(rejectionsAfter.byReason.job_key_limit).toBe(rejectionsBefore.byReason.job_key_limit + 1);
    expect(rejectionsAfter.total).toBe(rejectionsBefore.total + 1);

    const cancelled = (await tool(keys["serial"]!, "job_cancel", { job_id: second })).result.structuredContent;
    expect(cancelled).toMatchObject({ state: "cancelled", stop_reason: "cancelled", done: 2, succeeded: 0 });
    release();
    hold = null;
    await mcp.askJobsIdleForTests();
    expect(maxInflight).toBe(1);
    expect((await tool(keys["serial"]!, "job_status", { job_id: first })).result.structuredContent.state).toBe("completed");
    const r = (await tool(keys["serial"]!, "job_result", { job_id: second })).result.structuredContent.results;
    expect(r.map((e: any) => e.error.m5_code)).toEqual(["job_cancelled", "job_cancelled"]);
  });

  it("stops starting tasks once the submitting key is revoked, and then drops the job", async () => {
    const before = upstreamHits;
    const id = await submit(keys["doomed"]!, [task(0, { prompt: "TASK-0 REVOKE-NOW" }), task(1), task(2)]);
    await mcp.askJobsIdleForTests();
    expect(upstreamHits - before).toBe(1);
    // The revoked key can no longer authenticate, so nobody can read the job; it is swept.
    const other = await tool(keys["other"]!, "job_status", { job_id: id });
    expect(other.result._meta.m5_code).toBe("unknown_job");
  });

  it("stops when the key's scope is narrowed in place mid-job", async () => {
    const before = upstreamHits;
    const id = await submit(keys["narrowed"]!, [task(0, { prompt: "TASK-0 NARROW-NOW" }), task(1)]);
    await mcp.askJobsIdleForTests();
    expect(upstreamHits - before).toBe(1);
    // The credential changed, so the stopped job no longer belongs to any valid credential: dropped.
    const status = await tool(keys["narrowed"]!, "job_status", { job_id: id });
    expect(status.result._meta?.m5_code).toBe("unknown_job");
  });

  it("retries only pre-dispatch refusals, a bounded number of times, then reports them", async () => {
    const waits: number[] = [];
    mcp.resetAskJobsForTests({}, undefined, async (ms) => { waits.push(ms); });
    const before = upstreamHits;
    const id = await submit(keys["slow"]!, [task(0), task(1)]);
    await mcp.askJobsIdleForTests();
    expect(upstreamHits - before).toBe(1);
    const r = (await tool(keys["slow"]!, "job_result", { job_id: id })).result.structuredContent.results;
    expect(r[0].ok).toBe(true);
    expect(r[1]).toMatchObject({ ok: false, error: { m5_code: "rate_limited" } });
    expect(waits).toHaveLength(mcp.ASK_JOB_MAX_RETRIES);
    for (const ms of waits) {
      expect(ms).toBeGreaterThanOrEqual(1_000);
      expect(ms).toBeLessThanOrEqual(120_000);
    }
  });

  it("does not dispatch a task whose job passed its run-time limit during admission", async () => {
    // Simulates quota/admission work crossing the deadline before the deadline timer fires: the
    // job clock reads past the limit only when read from the final pre-dispatch gate, i.e. after
    // the pre-attempt stop check already passed.
    mcp.resetAskJobsForTests({}, () => Date.now() + (new Error().stack?.includes("finalGate") === true ? 7 * 3_600_000 : 0));
    const before = upstreamHits;
    const id = await submit(keys["serial"]!, [task(0), task(1)]);
    await mcp.askJobsIdleForTests();
    expect(upstreamHits - before).toBe(0);
    const status = (await tool(keys["serial"]!, "job_status", { job_id: id })).result.structuredContent;
    expect(status.state).toBe("stopped");
    const r = (await tool(keys["serial"]!, "job_result", { job_id: id })).result.structuredContent.results;
    expect(r.map((e: any) => e.error?.m5_code)).toEqual(["job_time_limit", "job_time_limit"]);
  });

  it("INFER-779: cancelling a running job aborts the in-flight request and reports cancelled at once", async () => {
    let release!: () => void;
    hold = new Promise<void>((r) => { release = r; });
    const before = upstreamHits;
    const id = await submit(keys["serial"]!, [task(0, { prompt: "TASK-0 HOLD" }), task(1), task(2)]);
    for (let i = 0; i < 50 && upstreamHits === before; i++) await new Promise((r) => setTimeout(r, 10));
    expect(upstreamHits - before).toBe(1);
    // The upstream is still held: the job must not wait for it to finish.
    const cancelled = (await tool(keys["serial"]!, "job_cancel", { job_id: id })).result.structuredContent;
    expect(cancelled).toMatchObject({ state: "cancelled", stop_reason: "cancelled" });
    expect(cancelled.state).not.toBe("running");
    // Idle resolves without releasing the hold: only an aborted in-flight fetch can do that.
    await mcp.askJobsIdleForTests();
    release();
    hold = null;
    expect(upstreamHits - before).toBe(1);
    const status = (await tool(keys["serial"]!, "job_status", { job_id: id })).result.structuredContent;
    expect(status).toMatchObject({ state: "cancelled", stop_reason: "cancelled", done: 3, succeeded: 0 });
    expect(status.finished_at).not.toBeNull();
    expect(status.expires_at).not.toBeNull();
    // The cancelled job stays queryable (retention TTL), it does not vanish as unknown.
    const again = await tool(keys["serial"]!, "job_status", { job_id: id });
    expect(again.result.isError).toBe(false);
    expect(again.result.structuredContent).toMatchObject({ state: "cancelled", stop_reason: "cancelled" });
    expect((await tool(keys["serial"]!, "list_jobs", {})).result.structuredContent.jobs.map((j: any) => j.job_id)).toContain(id);
    const r = (await tool(keys["serial"]!, "job_result", { job_id: id })).result.structuredContent.results;
    expect(r.map((e: any) => e.error?.m5_code ?? "ok")).toEqual(["job_cancelled", "job_cancelled", "job_cancelled"]);
  });

  it("INFER-779: cancelling a completed job leaves its terminal state untouched", async () => {
    const id = await submit(keys["ask"]!, [task(0)]);
    await mcp.askJobsIdleForTests();
    const cancelled = (await tool(keys["ask"]!, "job_cancel", { job_id: id })).result.structuredContent;
    expect(cancelled).toMatchObject({ state: "completed", stop_reason: null, done: 1, succeeded: 1 });
    const status = (await tool(keys["ask"]!, "job_status", { job_id: id })).result.structuredContent;
    expect(status).toMatchObject({ state: "completed", stop_reason: null });
    const r = (await tool(keys["ask"]!, "job_result", { job_id: id })).result.structuredContent.results;
    expect(r[0]).toMatchObject({ ok: true, text: "ANSWER TASK-0" });
  });

  it("hides the job tools from installed m5 clients on an ask key, but they stay callable", async () => {
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keys["ask"]}`, "user-agent": "m5-cli/1.6.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const names = ((await res.json()) as any).result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(["ask", "ask_batch", "list_models", "model_status", "tokenize"]);
    // An updated client opts in explicitly and sees them.
    const optedIn = await fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keys["ask"]}`, "user-agent": "m5-cli/1.6.0", "x-m5-client-features": "ask-jobs" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(((await optedIn.json()) as any).result.tools.map((t: any) => t.name)).toContain("submit_batch");
    const id = await submit(keys["ask"]!, [task(0)]);
    await mcp.askJobsIdleForTests();
    expect((await tool(keys["ask"]!, "job_status", { job_id: id })).result.structuredContent.state).toBe("completed");
  });

  it("INFER-594: host_snapshot is listed and callable only for owner interactive keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-host-snapshot-"));
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ schema: "m5-observe/v1", generated_epoch: Math.floor(Date.now() / 1000), generated_at: "now", alerts: [], summary_text: "M5 snapshot now\n" }));
    writeFileSync(join(dir, "snapshot.txt"), "M5 snapshot now\n");
    process.env["HOMESERVER_HOST_SNAPSHOT_DIR"] = dir;
    try {
      const names = async (key: string) => (await rpc(key, "tools/list")).result.tools.map((t: any) => t.name);
      expect(await names(keys["other"]!)).toContain("host_snapshot");
      // An ask key needs an explicit alias grant.
      expect(await names(keys["ask"]!)).not.toContain("host_snapshot");
      expect((await tool(keys["ask"]!, "host_snapshot", {})).result.content[0].text).toBe("Unknown tool 'host_snapshot'.");
      // A listed id does not help a bare ask key: only a listed connector sign-in (OAuth grant) qualifies.
      process.env["HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS"] = "jobs-ask";
      expect(await names(keys["ask"]!)).not.toContain("host_snapshot");
      expect(await names(keys["guest"]!)).not.toContain("host_snapshot");
      const ok = (await tool(keys["other"]!, "host_snapshot", {})).result;
      expect(ok.isError).toBe(false);
      expect(ok.content[0].text).toContain("M5 snapshot now");
      // Slots are released once each response is sent: sequential calls never see busy.
      for (let i = 0; i < 5; i++) expect((await tool(keys["other"]!, "host_snapshot", { view: "full" })).result.isError).toBe(false);
      const guest = (await tool(keys["guest"]!, "host_snapshot", {})).result;
      expect(guest.isError).toBe(true);
      expect(guest.content[0].text).toBe("Unknown tool 'host_snapshot'.");
    } finally {
      delete process.env["HOMESERVER_HOST_SNAPSHOT_DIR"];
      delete process.env["HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS"];
    }
  });

  it("INFER-594: host_snapshot withholds host data when its key is narrowed mid-request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-host-snapshot-"));
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ schema: "m5-observe/v1", generated_epoch: Math.floor(Date.now() / 1000), generated_at: "now", alerts: [{ key: "HOST-DATA" }], summary_text: "x\n" }));
    // A test barrier holds the request between the snapshot read and the log read.
    const hooks = (await import("../src/homeserver/host-snapshot.js")).hostSnapshotTestHooks;
    let reached!: () => void;
    const atBarrier = new Promise<void>((r) => { reached = r; });
    let open!: () => void;
    hooks.afterSnapshotRead = () => { reached(); return new Promise<void>((r) => { open = r; }); };
    process.env["HOMESERVER_HOST_SNAPSHOT_DIR"] = dir;
    try {
      const pending = tool(keys["hostNarrow"]!, "host_snapshot", { view: "alerts" });
      await atBarrier;
      narrowHost();
      open();
      const res = (await pending).result;
      expect(res.isError).toBe(true);
      expect(res._meta.m5_code).toBe("credential_revoked");
      expect(JSON.stringify(res)).not.toContain("HOST-DATA");
    } finally {
      delete hooks.afterSnapshotRead;
      delete process.env["HOMESERVER_HOST_SNAPSHOT_DIR"];
    }
  });

  it("INFER-594: host_snapshot slots over HTTP: busy beyond two, freed on finish and on client abort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-host-slots-"));
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ schema: "m5-observe/v1", generated_epoch: Math.floor(Date.now() / 1000), generated_at: "now", alerts: [], summary_text: "x\n" }));
    const hooks = (await import("../src/homeserver/host-snapshot.js")).hostSnapshotTestHooks;
    let reached = 0;
    const gates: Array<() => void> = [];
    hooks.afterSnapshotRead = () => { reached++; return new Promise<void>((r) => gates.push(r)); };
    process.env["HOMESERVER_HOST_SNAPSHOT_DIR"] = dir;
    const waitFor = async (n: number) => { for (let i = 0; i < 200 && reached < n; i++) await new Promise((r) => setTimeout(r, 5)); expect(reached).toBe(n); };
    try {
      // Two held calls: one ordinary, one whose client aborts while held.
      const first = tool(keys["hostA"]!, "host_snapshot", { view: "alerts" });
      const ac = new AbortController();
      const aborted = fetch(`http://127.0.0.1:${gatewayPort}/mcp`, {
        method: "POST", signal: ac.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${keys["hostA"]}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "host_snapshot", arguments: { view: "alerts" } } }),
      }).catch(() => null);
      await waitFor(2);
      const busy = (await tool(keys["hostA"]!, "host_snapshot", { view: "full" })).result;
      expect(busy._meta.m5_code).toBe("host_snapshot_busy");
      ac.abort();
      await aborted;
      await new Promise((r) => setTimeout(r, 50));
      delete hooks.afterSnapshotRead;
      gates.forEach((g) => g());
      expect((await first).result.isError).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      // Both slots are free again (the aborted call's included): two more held calls fit.
      reached = 0;
      hooks.afterSnapshotRead = () => { reached++; return new Promise<void>((r) => gates.push(r)); };
      const again = [tool(keys["hostA"]!, "host_snapshot", { view: "alerts" }), tool(keys["hostA"]!, "host_snapshot", { view: "alerts" })];
      await waitFor(2);
      delete hooks.afterSnapshotRead;
      gates.forEach((g) => g());
      for (const r of await Promise.all(again)) expect(r.result.isError).toBe(false);
      // Bad arguments take no slot and are a caller error.
      expect((await tool(keys["hostA"]!, "host_snapshot", { view: "nope" })).result.content[0].text).toContain("view must be one of");
    } finally {
      delete hooks.afterSnapshotRead;
      gates.forEach((g) => g());
      delete process.env["HOMESERVER_HOST_SNAPSHOT_DIR"];
    }
  });

  it("INFER-594: send phase frees the slot on a gone client, a write error, the idle timeout and the deadline", async () => {
    const { EventEmitter } = await import("node:events");
    const { vi } = await import("vitest");
    const hs = await import("../src/homeserver/host-snapshot.js");
    const ks = await import("../src/homeserver/keystore.js");
    const dir = mkdtempSync(join(tmpdir(), "hs-host-send-"));
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ schema: "m5-observe/v1", generated_epoch: Math.floor(Date.now() / 1000), generated_at: "now", alerts: [], summary_text: "x\n" }));
    process.env["HOMESERVER_HOST_SNAPSHOT_DIR"] = dir;
    const rec = ks.lookupKey(keys["hostA"]!)!;
    const principal = { alias: rec.alias, tier: rec.tier, scope: rec.scope, keyHash: rec.keyHash, modelAllowList: [], limits: { rpm: 1, tpm: 1, dailyTokenBudget: 0 },
      maxParallel: 1, creditLimit: 0, revalidate: () => ({ scope: rec.scope, keyHash: rec.keyHash }) };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "host_snapshot", arguments: {} } });
    class Res extends EventEmitter {
      closed = false; destroyed = false; writableFinished = false; writableEnded = false;
      idle: (() => void) | null = null; throwOnEnd = false;
      writeHead(): this { return this; }
      end(): this { if (this.throwOnEnd) throw new Error("write failed"); this.writableEnded = true; return this; } // never finishes
      setTimeout(_ms: number, cb: () => void): this { this.idle = cb; return this; }
      destroy(): this { if (!this.destroyed) { this.destroyed = true; this.closed = true; this.emit("close"); } return this; }
    }
    const freeSlots = (): number => {
      const got: Array<() => void> = [];
      for (let r = hs.acquireHostSnapshotSlot(); r !== null; r = hs.acquireHostSnapshotSlot()) got.push(r);
      got.forEach((r) => r());
      return got.length;
    };
    const post = (res: InstanceType<typeof Res>) => mcp.handleMcpPost(body, res as never, { principal } as never);
    try {
      expect(freeSlots()).toBe(2);
      // (a) the client was gone before the call: no slot is taken.
      const gone = new Res(); gone.closed = true;
      await post(gone);
      expect(freeSlots()).toBe(2);
      // (b) a write error frees the slot.
      const broken = new Res(); broken.throwOnEnd = true;
      await post(broken).catch(() => undefined);
      expect(freeSlots()).toBe(2);
      // (c) a stalled response holds its slot until the idle timeout destroys it.
      const stalled = new Res();
      await post(stalled);
      expect(freeSlots()).toBe(1);
      stalled.idle?.();
      expect(stalled.destroyed).toBe(true);
      expect(freeSlots()).toBe(2);
      // (d) a trickle reader (idle timer never fires) is cut at the send deadline.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const trickle = new Res();
        await post(trickle);
        expect(freeSlots()).toBe(1);
        vi.advanceTimersByTime(60_001);
        expect(trickle.destroyed).toBe(true);
        expect(freeSlots()).toBe(2);
      } finally {
        vi.useRealTimers();
      }
      // (e) a credential without a re-check hook never gets host data.
      const noHook = new Res();
      let written = "";
      noHook.end = function (this: InstanceType<typeof Res>, chunk?: unknown) { written = String(chunk); this.writableEnded = true; return this; } as never;
      await mcp.handleMcpPost(body, noHook as never, { principal: { ...principal, revalidate: undefined } } as never);
      expect(written).toContain("credential_revoked");
    } finally {
      delete process.env["HOMESERVER_HOST_SNAPSHOT_DIR"];
    }
  });

  it("INFER-594: a bare owner inference key never sees host_snapshot", async () => {
    const names = (await rpc(keys["ownerInference"]!, "tools/list")).result.tools.map((t: any) => t.name);
    expect(names).not.toContain("host_snapshot");
    expect((await tool(keys["ownerInference"]!, "host_snapshot", {})).result.content[0].text).toBe("Unknown tool 'host_snapshot'.");
  });

  it("each gateway instance owns its store: closing one leaves another working", async () => {
    const first = mcp.openAskJobs();
    const second = mcp.openAskJobs();
    await first.close();
    const owner = "key:test";
    const runner = {
      runTask: async (index: number) => ({ index, ok: true, model: null, text: "t", finish_reason: null, truncated: null, usage: null, error: null }),
      notRun: (index: number) => ({ index, ok: false, model: null, text: null, finish_reason: null, truncated: null, usage: null, error: null }),
      onFault: (index: number) => ({ index, ok: false, model: null, text: null, finish_reason: null, truncated: null, usage: null, error: null }),
      isOk: (e: { ok: boolean }) => e.ok,
      sizeOf: () => 1,
      checkCredential: () => 1,
    };
    expect(first.store.submit(owner, [{}], runner as never).ok).toBe(false);
    const sub = second.store.submit(owner, [{}], runner as never);
    expect(sub.ok).toBe(true);
    await second.store.idle();
    await second.close();
  });

  it("hides a running job from its key once the key is narrowed", async () => {
    let release!: () => void;
    hold = new Promise<void>((r) => { release = r; });
    const before = upstreamHits;
    const id = await submit(keys["narrowLive"]!, [task(0, { prompt: "TASK-0 HOLD" }), task(1)]);
    for (let i = 0; i < 50 && upstreamHits === before; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await tool(keys["narrowLive"]!, "job_status", { job_id: id })).result.structuredContent.state).toBe("running");
    narrowLive();
    expect((await tool(keys["narrowLive"]!, "job_result", { job_id: id })).result._meta.m5_code).toBe("unknown_job");
    expect((await tool(keys["narrowLive"]!, "list_jobs", {})).result.structuredContent.jobs).toEqual([]);
    release();
    hold = null;
    await mcp.askJobsIdleForTests();
    expect(upstreamHits - before).toBe(1);
    expect((await tool(keys["narrowLive"]!, "job_status", { job_id: id })).result._meta.m5_code).toBe("unknown_job");
  });

  it("returns the original job for a replayed idempotency_key instead of queuing a second", async () => {
    const before = upstreamHits;
    const first = await tool(keys["ask"]!, "submit_batch", { tasks: [task(0)], idempotency_key: "eval-run-1" });
    const again = await tool(keys["ask"]!, "submit_batch", { tasks: [task(0)], idempotency_key: "eval-run-1" });
    expect(again.result.structuredContent).toMatchObject({ job_id: first.result.structuredContent.job_id, replayed: true });
    // Another credential with the same key gets its own job.
    const other = await tool(keys["other"]!, "submit_batch", { tasks: [task(0)], idempotency_key: "eval-run-1" });
    expect(other.result.structuredContent.job_id).not.toBe(first.result.structuredContent.job_id);
    await mcp.askJobsIdleForTests();
    expect(upstreamHits - before).toBe(2);
    const bad = await tool(keys["ask"]!, "submit_batch", { tasks: [task(0)], idempotency_key: "has space" });
    expect(bad.result.isError).toBe(true);
  });

  it("refuses a job for a key with no parallel slot before queuing anything", async () => {
    const body = await tool(keys["zero"]!, "submit_batch", { tasks: [task(0)] });
    expect(body.result.isError).toBe(true);
    expect(body.result._meta.m5_code).toBe("route_not_allowed");
    expect((await tool(keys["zero"]!, "list_jobs", {})).result.structuredContent.jobs).toEqual([]);
  });

  it("refuses idempotent replay after in-place key narrowing (INFER-575)", async () => {
    const keystore = await import("../src/homeserver/keystore.js");
    const minted = keystore.mintKey(
      { alias: "jobs-idem-narrow", tier: "owner", scope: "agent", maxParallel: 2, modelAllowList: ["mellum", "other"] },
      { rpm: 100, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 },
    ).plaintextKey;
    const first = await tool(minted, "submit_batch", { tasks: [task(0)], idempotency_key: "narrow-replay-1" });
    expect(first.result.isError).toBeFalsy();
    await mcp.askJobsIdleForTests();
    keystore.updateKeyLimits("jobs-idem-narrow", { rpm: 10 });
    const replayed = await tool(minted, "submit_batch", { tasks: [task(0)], idempotency_key: "narrow-replay-1" });
    expect(replayed.result.isError).toBe(true);
    expect(replayed.result._meta.m5_code).toBe("idempotency_conflict");
    expect(replayed.result._meta.retryable).toBe(false);
  });

  it("releases RPM on undispatched server_busy inside ask jobs and honors beforeDispatch (INFER-575)", async () => {
    const keystore = await import("../src/homeserver/keystore.js");
    const { AdmissionController } = await import("../src/homeserver/admission.js");
    const { loadConfig } = await import("../src/homeserver/config.js");
    const { resetQuotaWindows, snapshotQuota } = await import("../src/homeserver/quota.js");
    resetQuotaWindows();
    keystore.mintKey(
      { alias: "jobs-rpm-retry", tier: "owner", scope: "agent", maxParallel: 1, modelAllowList: ["mellum"], creditLimit: 1000 },
      { rpm: 1, tpm: 1_000_000, dailyTokenBudget: 1000, maxParallel: 1 },
    );
    const stored = keystore.lookupActiveKeyByAlias("jobs-rpm-retry")!;
    const principal = {
      alias: "jobs-rpm-retry",
      tier: "owner" as const,
      scope: "agent" as const,
      keyHash: stored.keyHash,
      modelAllowList: ["mellum"],
      limits: { rpm: 1, tpm: 1_000_000, dailyTokenBudget: 1000 },
      maxParallel: 1,
      creditLimit: 1000,
    };
    const cfg = loadConfig();
    const inflightCounter = { inc() {}, dec() {}, current: () => 0 };
    const busyController = new AdmissionController({ maxInflight: 1, queueLimit: 0, queueTimeoutMs: 10, busyRetryAfterSeconds: 1 });
    const held = await busyController.acquire({ lane: "owner", requestedModel: "mellum", keyMaxParallel: 1, keyInflight: 0, keyId: "other", route: "ask" });
    const busyRes = await mcp.runChatCompletion(principal, cfg, busyController, inflightCounter, {
      model: "mellum",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 16,
      admissionInternal: true,
    });
    expect(busyRes.ok).toBe(false);
    expect(busyRes.ok ? "" : busyRes.code).toBe("server_busy");
    expect(snapshotQuota("jobs-rpm-retry", principal.limits).rpmUsed).toBe(0);
    expect(snapshotQuota("jobs-rpm-retry", principal.limits).dailyUsed).toBe(0);

    // Non-internal (interactive) server_busy must still count against RPM.
    const extBusy = await mcp.runChatCompletion(principal, cfg, busyController, inflightCounter, {
      model: "mellum",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 16,
    });
    expect(extBusy.ok).toBe(false);
    expect(extBusy.ok ? "" : extBusy.code).toBe("server_busy");
    expect(snapshotQuota("jobs-rpm-retry", principal.limits).rpmUsed).toBe(1);
    held();

    // Reset windows and verify beforeDispatch refuses unbilled with credits & daily refunded.
    resetQuotaWindows();
    const hitsBefore = upstreamHits;
    const blocked = await mcp.runChatCompletion(principal, cfg, new AdmissionController({ maxInflight: 2, queueLimit: 0, queueTimeoutMs: 10, busyRetryAfterSeconds: 1 }), inflightCounter, {
      model: "mellum",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 16,
      admissionInternal: true,
      beforeDispatch: () => false,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.ok ? "" : blocked.code).toBe("client_closed");
    expect(upstreamHits).toBe(hitsBefore);
    expect(snapshotQuota("jobs-rpm-retry", principal.limits).dailyUsed).toBe(0);
    expect(keystore.lookupActiveKeyByHash(stored.keyHash)?.creditsUsed).toBe(0);

    // Undispatched insufficient_memory inside ask jobs must also release the RPM ring event.
    resetQuotaWindows();
    const memRes = await mcp.runChatCompletion(
      principal,
      {
        ...cfg,
        hostMemoryAdmission: {
          ...cfg.hostMemoryAdmission,
          mode: "enforce",
          reserveBytes: 20 * 1024 ** 3,
          modelBudgetBytes: new Map([["mellum", 10 * 1024 ** 3]]),
        },
      },
      new AdmissionController({ maxInflight: 2, queueLimit: 0, queueTimeoutMs: 10, busyRetryAfterSeconds: 1 }),
      inflightCounter,
      {
        model: "mellum",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 16,
        admissionInternal: true,
      },
      {
        getRunning: async () => [],
        readMemory: async () => ({
          ok: true as const,
          memory: {
            memTotalBytes: 64 * 1024 ** 3,
            memAvailableBytes: 1 * 1024 ** 3,
            cmaFreeBytes: 0,
            gttUsedBytes: null,
            gttTotalBytes: null,
          },
        }),
      },
    );
    expect(memRes.ok).toBe(false);
    expect(memRes.ok ? "" : memRes.code).toBe("insufficient_memory");
    expect(snapshotQuota("jobs-rpm-retry", principal.limits).rpmUsed).toBe(0);
    expect(snapshotQuota("jobs-rpm-retry", principal.limits).dailyUsed).toBe(0);
  });

  it("does not retry post-dispatch upstream 503 server_busy inside ask jobs (INFER-640)", async () => {
    const before = upstreamHits;
    const id = await submit(keys["ask"]!, [task(0, { prompt: "BUSY-503" })]);
    await mcp.askJobsIdleForTests();
    expect(upstreamHits - before).toBe(1);
    const body = (await tool(keys["ask"]!, "job_result", { job_id: id })).result.structuredContent;
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({ ok: false, error: { m5_code: "server_busy", retryable: true } });
  });

  it("INFER-792: caps submit_batch concurrency by minimum per-model cap (np:1 and mixed serialize at 1; loom runs up to 3)", async () => {
    const { mintKey, hashKey } = await import("../src/homeserver/keystore.js");
    const { loadConfig } = await import("../src/homeserver/config.js");
    const { AdmissionController } = await import("../src/homeserver/admission.js");
    const { runAskJobTool } = await import("../src/homeserver/mcp-ask-jobs.js");

    const { plaintextKey } = mintKey(
      {
        alias: "infer-792-batch-cap",
        scope: "inference",
        tier: "owner",
        maxParallel: 4,
        rpm: 1000,
        tpm: 1_000_000,
        dailyTokenBudget: 0,
      },
      { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 4 },
    );
    const keyHash = hashKey(plaintextKey);
    const handle = mcp.openAskJobs();
    try {
      const runBatch = async (models: string[]): Promise<number> => {
        let active = 0;
        let peak = 0;
        const cfg = {
          ...loadConfig(),
          askJobs: "on" as const,
          maxInflight: 4,
          defaultModelMaxInflight: 1,
          modelMaxInflight: { loom: 4 },
        };
        const controller = new AdmissionController({
          maxInflight: 4,
          defaultModelMaxInflight: 1,
          modelMaxInflight: { loom: 4 },
          ownerQueueMaxMs: 5000,
          retryAfterAtCapSeconds: 2,
        });
        const ctx = {
          principal: {
            alias: "infer-792-batch-cap",
            keyHash,
            scope: "inference" as const,
            tier: "owner" as const,
            modelAllowList: [],
            limits: { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0 },
            maxParallel: 4,
            creditLimit: 0,
            revalidate: () => true,
          },
          cfg,
          controller,
          gatewayRequestId: "test:792",
          userAgent: "test",
          client: null,
          learningTaskCapabilityEpoch: { epochId: "e", secret: "s" },
          inflight: { inc() {}, dec() {}, current: () => 0 },
          clientClosed: new AbortController().signal,
          signal: new AbortController().signal,
          askJobs: handle.store,
        };
        const out = await runAskJobTool(
          "submit_batch",
          {
            tasks: models.map((model, i) => ({ prompt: `p-${i}`, model })),
          },
          ctx as never,
          {
            callTool: async (_name, args) => {
              active++;
              peak = Math.max(peak, active);
              await new Promise((r) => setTimeout(r, 25));
              active--;
              return { text: "ok", isError: false, structuredContent: { model: String(args["model"]), text: "ok" } };
            },
            askBatchMaxConcurrency: 4,
            askBatchNotRunMeta: { m5_code: "invalid_request", retryable: false },
            completeWithinBudgetProfile: "complete-within-budget",
            askBatchItemProblem: () => null,
            askBatchEntry: (index) => ({
              index,
              ok: true,
              model: models[index] ?? null,
              text: "ok",
              finish_reason: "stop",
              truncated: false,
              usage: null,
              error: null,
            }),
            renderAskBatchText: () => "ok",
            badRequestTrace: () => ({}),
            faultClass: () => "internal_error",
            isPlainObject: (v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v),
            safeCredentialCheck: () => true,
          },
        );
        expect(out.isError).toBe(false);
        await handle.store.idle();
        return peak;
      };

      expect(await runBatch(["muse", "muse", "muse", "muse"])).toBe(1);
      expect(await runBatch(["muse", "muse", "muse", "loom"])).toBe(1);
      expect(await runBatch(["loom", "loom", "loom", "loom"])).toBe(3);
    } finally {
      await handle.close();
    }
  });
});

describe("ask job service allow-list (Codex round 9)", () => {
  it("carries only gateway-lifetime services into a job, never per-request values", () => {
    const requestOnly = { token: "Bearer secret-token" };
    const ctx = {
      principal: { alias: "x", revalidate: () => requestOnly },
      cfg: {}, controller: {}, gatewayRequestId: "opaque:1", userAgent: "ua", client: "owner-session-x",
      learningTaskCapabilityEpoch: {}, inflight: { inc() {}, dec() {}, current: () => 0 },
      clientClosed: new AbortController().signal, signal: new AbortController().signal,
      askJobs: {}, clientFeatures: ["ask-jobs"], jobStillAuthorized: () => requestOnly !== null,
      somethingNew: () => requestOnly,
    } as never;
    const picked = mcp.askJobServices(ctx);
    expect(Object.keys(picked).sort()).toEqual(
      [...mcp.ASK_JOB_SERVICE_KEYS].filter((k) => k !== "hostMemoryAdmission" && k !== "contentCapture").sort());
    expect(picked.userAgent).toBeNull();
    expect(picked.gatewayRequestId).not.toBe("opaque:1");
    for (const forbidden of ["principal", "client", "clientClosed", "signal", "askJobs", "clientFeatures", "jobStillAuthorized", "somethingNew"]) {
      expect(picked).not.toHaveProperty(forbidden);
    }
  });

  it("hands MCP a module-scoped in-flight tracker, not a closure inside the request handler", async () => {
    const { readFileSync } = await import("node:fs");
    const gatewaySrc = readFileSync(new URL("../src/homeserver/gateway.ts", import.meta.url), "utf8");
    const spineSrc = readFileSync(new URL("../src/homeserver/gateway-admission-spine.ts", import.meta.url), "utf8");
    const call = gatewaySrc.slice(gatewaySrc.indexOf("const mcpResult = await handleMcpPost("));
    const ctxLiteral = call.slice(0, call.indexOf("});"));
    expect(ctxLiteral).toContain("inflight: MCP_KEY_INFLIGHT,");
    expect(ctxLiteral).not.toMatch(/=>/);
    expect(gatewaySrc).toMatch(/\bMCP_KEY_INFLIGHT\b[\s\S]*from\s+["']\.\/gateway-admission-spine\.js["']/);
    expect(spineSrc).toMatch(/^export const MCP_KEY_INFLIGHT = \{/m);
  });
});
