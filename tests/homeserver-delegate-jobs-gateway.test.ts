import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getDb, initDb } from "../src/db.js";
import type { HostMemoryReadResult } from "../src/homeserver/host-memory-admission.js";

/** INFER-63: `POST /delegate/jobs` receipts through the real gateway and a mock backend. */

const ADMIN = "admin-static-key";
const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 100_000_000, maxParallel: 4 };
const ANSWER = "synthetic-answer-7f3a";

let upstream: Server;
let upstreamUrl = "";
let inferenceCalls = 0;
/** While set, the backend holds every completion until `releaseBackend()`. */
let gate: Promise<void> | null = null;
let releaseBackend: () => void = () => {};
let backendDown = false;
let memoryAvailableGib = 90;

let port = 0;
let stop: () => Promise<void> = async () => {};
let mods: {
  startGateway: typeof import("../src/homeserver/gateway.js")["startGateway"];
  ks: typeof import("../src/homeserver/keystore.js");
  resetQuotaWindows: () => void;
  resetConfig: () => void;
};

const url = (path: string) => `http://127.0.0.1:${port}${path}`;
const headers = (token: string) => ({ "content-type": "application/json", authorization: `Bearer ${token}` });

function holdBackend(): void {
  gate = new Promise<void>((resolve) => { releaseBackend = () => { gate = null; resolve(); }; });
}

async function start(): Promise<void> {
  const handle = await mods.startGateway({
    hostMemoryAdmissionDependencies: {
      getRunning: async () => {
        if (backendDown) throw new Error("connect ECONNREFUSED");
        return [];
      },
      readMemory: async (): Promise<HostMemoryReadResult> => ({
        ok: true,
        memory: {
          memTotalBytes: 100 * 1024 ** 3, memAvailableBytes: memoryAvailableGib * 1024 ** 3,
          cmaFreeBytes: null, gttUsedBytes: null, gttTotalBytes: null,
        },
      }),
      log: () => {},
      leaseTtlMs: 1,
    },
  });
  port = handle.port;
  stop = handle.stop;
}

type Minted = { plaintextKey: string };
const mintOwner = (over: Record<string, unknown> = {}): Minted =>
  mods.ks.mintKey({ alias: `svc-hugin-${randomUUID()}`, tier: "owner", scope: "admin", ...over } as never, DEFAULTS);

async function stamped(owner: Minted, over: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const advertisement = await (await fetch(url("/v1/capabilities/learning-task"), { headers: headers(owner.plaintextKey) })).json() as { advertised_at: string };
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/hugin-learning-task-request-v1.json", import.meta.url), "utf8"));
  const stamp = fixture.learningTaskStamp;
  const at = Date.parse(advertisement.advertised_at);
  stamp.task_instance_id = `task-${randomUUID()}`;
  stamp.idempotency_key = `opaque:${randomUUID()}`;
  stamp.request_id = `opaque:${randomUUID()}`;
  stamp.expected_transport_principal_id = mods.ks.lookupKey(owner.plaintextKey)!.alias;
  stamp.source.created_at = new Date(at - 3_000).toISOString();
  stamp.source.accepted_at = new Date(at - 2_000).toISOString();
  stamp.preflight.request.request_id = `opaque:${randomUUID()}`;
  stamp.preflight.request.requested_at = new Date(at - 1_000).toISOString();
  stamp.preflight.response = advertisement;
  stamp.stamped_at = advertisement.advertised_at;
  return { ...fixture, modelId: "m1", maxTokens: 16, ...over };
}

const post = (path: string, owner: Minted, body: unknown) =>
  fetch(url(path), { method: "POST", headers: headers(owner.plaintextKey), body: JSON.stringify(body) });
const read = async (owner: Minted, id: string) =>
  await (await fetch(url(`/delegate/jobs/${id}`), { headers: headers(owner.plaintextKey) })).json() as Record<string, any>;

async function until<T>(probe: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = await probe();
    if (done(value)) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition not reached");
}
const finished = (owner: Minted, id: string) =>
  until(() => read(owner, id), (job) => job.state === "completed" || job.state === "failed");

beforeAll(async () => {
  initDb(join(mkdtempSync(join(tmpdir(), "hs-delegate-jobs-")), "test.db"));
  upstream = createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.setHeader("content-type", "application/json");
      if (!req.url?.endsWith("/chat/completions")) {
        res.end(JSON.stringify({ data: [{ id: "m1" }], running: [] }));
        return;
      }
      inferenceCalls++;
      if (gate !== null) await gate;
      res.setHeader("content-type", "text/event-stream");
      res.end([
        { choices: [{ delta: { content: ANSWER } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  Object.assign(process.env, {
    LMSTUDIO_BASE_URL: upstreamUrl,
    HOMESERVER_HOST: "127.0.0.1",
    HOMESERVER_PORT: "0",
    HOMESERVER_MAX_INFLIGHT: "1",
    // Shorter than the held calls below: a job must outlive the ordinary owner queue.
    HOMESERVER_OWNER_QUEUE_MAX_MS: "50",
    HOMESERVER_ADMIN_API_KEYS: ADMIN,
    HOMESERVER_HOST_MEMORY_ADMISSION: "enforce",
    HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB: "m1=60",
  });
  const gw = await import("../src/homeserver/gateway.js");
  mods = {
    startGateway: gw.startGateway,
    ks: await import("../src/homeserver/keystore.js"),
    resetQuotaWindows: (await import("../src/homeserver/quota.js")).resetQuotaWindows,
    resetConfig: (await import("../src/homeserver/config.js")).resetConfig,
  };
  mods.resetConfig();
  await start();
});

afterAll(async () => {
  releaseBackend();
  await stop();
  await new Promise<void>((r) => upstream.close(() => r()));
});

beforeEach(() => {
  inferenceCalls = 0;
  backendDown = false;
  memoryAvailableGib = 90;
  // The shared ledger must not freeze the test lane.
  try { getDb().exec("DELETE FROM delegations"); } catch { /* not created yet */ }
});

describe("POST /delegate/jobs", () => {
  it("gives a receipt while the slot is taken, then the outcome with separate timings", async () => {
    const owner = mintOwner({ creditLimit: 1_000_000 });
    const other = mintOwner();
    holdBackend();
    const holder = post("/delegate", other, { prompt: "hold", taskType: "summarize", modelId: "m1" });
    await until(() => inferenceCalls, (n) => n === 1);

    const body = await stamped(owner);
    const res = await post("/delegate/jobs", owner, body);
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const receipt = await res.json() as Record<string, any>;
    expect(receipt).toMatchObject({
      state: "queued", replayed: false, inferenceMayHaveStarted: false, error: null, result: null,
      statusPath: `/delegate/jobs/${receipt["jobId"]}`,
      timing: { startedAt: null, finishedAt: null, queueWaitMs: null, inferenceMs: null, totalMs: null },
      learningTaskGatewayEcho: { echoed_request: body["learningTaskStamp"], authentication: "gateway-owner-auth" },
    });
    // Longer than the ordinary owner queue allows.
    await new Promise((r) => setTimeout(r, 200));
    expect(await read(owner, receipt["jobId"])).toMatchObject({ state: "queued" });
    expect(inferenceCalls).toBe(1);

    releaseBackend();
    expect((await holder).status).toBe(200);
    const job = await finished(owner, receipt["jobId"]);
    expect(job).toMatchObject({
      state: "completed", inferenceMayHaveStarted: true, error: null, resultExpired: false,
      learningTaskGatewayEcho: receipt["learningTaskGatewayEcho"],
      result: { delegated: true, output: ANSWER, learningTaskGatewayEcho: receipt["learningTaskGatewayEcho"] },
      timing: { modelLoadMs: null, modelLoadIncludedIn: "inferenceMs" },
    });
    const t = job["timing"];
    expect(t.queueWaitMs).toBeGreaterThanOrEqual(190);
    expect(t.inferenceMs).toBeGreaterThanOrEqual(0);
    expect(t.inferenceMs).toBeLessThanOrEqual(t.executionMs + 1);
    expect(t.totalMs).toBe(t.queueWaitMs + t.executionMs);

    // Metered like the synchronous call: real usage, not the estimate.
    expect(mods.ks.lookupKey(owner.plaintextKey)!.creditsUsed).toBe(7);
    const alias = mods.ks.lookupKey(owner.plaintextKey)!.alias;
    const rows = getDb().prepare("SELECT route, status, admission, total_tokens FROM request_log WHERE alias = ? AND route LIKE '/delegate%' AND route <> '/delegate/jobs/:id' ORDER BY route").all(alias);
    expect(rows).toEqual([
      { route: "/delegate", status: 200, admission: "admitted", total_tokens: 7 },
      { route: "/delegate/jobs", status: 202, admission: "n/a", total_tokens: null },
    ]);
  });

  it("reports running, survives a lost connection, and never runs an exact retry twice", async () => {
    const owner = mintOwner();
    const body = await stamped(owner);
    holdBackend();
    // The caller vanishes without reading the receipt.
    await new Promise<void>((resolve) => {
      const req = httpRequest(url("/delegate/jobs"), { method: "POST", headers: headers(owner.plaintextKey) });
      req.on("error", () => {});
      req.end(JSON.stringify(body));
      void until(() => inferenceCalls, (n) => n === 1).then(() => { req.destroy(); resolve(); });
    });
    const retry = await post("/delegate/jobs", owner, body);
    expect(retry.status).toBe(200);
    const running = await retry.json() as Record<string, any>;
    expect(running).toMatchObject({ state: "running", replayed: true, inferenceMayHaveStarted: true, timing: { inferenceMs: null } });
    // The synchronous route points at the job instead of claiming that the outcome is lost for good.
    expect(await (await post("/delegate", owner, body)).json()).toMatchObject({
      learningTaskAdmission: { recovered: true, outcomeAvailable: false, jobId: running["jobId"] },
    });
    releaseBackend();
    const job = await finished(owner, running["jobId"]);
    expect(job["result"]).toMatchObject({ output: ANSWER });
    expect(await (await post("/delegate/jobs", owner, body)).json()).toEqual({ ...job, replayed: true });
    expect(await (await post("/delegate", owner, body)).json()).toEqual(job["result"]);
    expect(inferenceCalls).toBe(1);

    const changed = await post("/delegate/jobs", owner, { ...body, prompt: `${body["prompt"]} changed` });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: { code: "learning_task_conflict" } });
    expect(inferenceCalls).toBe(1);
  });

  it("runs concurrent identical submissions once", async () => {
    const owner = mintOwner();
    const body = await stamped(owner);
    const answers = await Promise.all([1, 2, 3].map(async () => {
      const res = await post("/delegate/jobs", owner, body);
      return { status: res.status, job: await res.json() as Record<string, any> };
    }));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 202]);
    expect(new Set(answers.map((a) => a.job["jobId"])).size).toBe(1);
    await finished(owner, answers[0]!.job["jobId"]);
    expect(inferenceCalls).toBe(1);
  });

  it("answers an identity first used on the synchronous route with that route's recovery", async () => {
    const owner = mintOwner();
    const body = await stamped(owner);
    expect((await post("/delegate", owner, body)).status).toBe(200);
    const res = await post("/delegate/jobs", owner, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ learningTaskAdmission: { recovered: true, outcomeAvailable: false } });
    expect(inferenceCalls).toBe(1);
  });

  it("refuses fast without a receipt, and the same request is accepted once the cause is gone", async () => {
    const owner = mintOwner();
    const body = await stamped(owner);
    const maintenance = (on: boolean) => fetch(url("/admin/maintenance"), {
      method: "POST", headers: headers(ADMIN), body: JSON.stringify(on ? { on, mode: "exclusive", ttlSeconds: 60 } : { on }),
    });

    expect((await maintenance(true)).status).toBe(200);
    const busy = await post("/delegate/jobs", owner, body);
    expect(busy.status).toBe(503);
    expect(Number(busy.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await busy.json()).toMatchObject({ error: { code: "server_busy", busy_reason: "maintenance" } });
    expect((await maintenance(false)).status).toBe(200);

    backendDown = true;
    const down = await post("/delegate/jobs", owner, body);
    expect(down.status).toBe(502);
    expect(await down.json()).toMatchObject({ error: { code: "upstream_unavailable" } });
    backendDown = false;

    const accepted = await post("/delegate/jobs", owner, body);
    expect(accepted.status).toBe(202);
    await finished(owner, (await accepted.json() as { jobId: string }).jobId);
  });

  it("refuses quota and credit limits before the receipt", async () => {
    const limited = mintOwner({ rpm: 1 });
    const first = await post("/delegate/jobs", limited, await stamped(limited));
    expect(first.status).toBe(202);
    await finished(limited, (await first.json() as { jobId: string }).jobId);
    const second = await stamped(limited);
    const refused = await post("/delegate/jobs", limited, second);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: "rate_limit_exceeded" } });
    mods.resetQuotaWindows();
    const later = await post("/delegate/jobs", limited, second);
    expect(later.status).toBe(202);
    await finished(limited, (await later.json() as { jobId: string }).jobId);

    const poor = mintOwner({ creditLimit: 5 });
    expect((await post("/delegate/jobs", poor, await stamped(poor))).status).toBe(402);
    expect(mods.ks.lookupKey(poor.plaintextKey)!.creditsUsed).toBe(0);
  });

  it("needs a stamp, an admin-scope owner key, and the submitting principal", async () => {
    const owner = mintOwner();
    const { learningTaskStamp: _stamp, ...unstamped } = await stamped(owner);
    const bad = await post("/delegate/jobs", owner, unstamped);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { param: "learningTaskStamp" } });

    const res = await post("/delegate/jobs", owner, await stamped(owner));
    const { jobId } = await res.json() as { jobId: string };
    await finished(owner, jobId);
    const stranger = mintOwner();
    const foreign = await fetch(url(`/delegate/jobs/${jobId}`), { headers: headers(stranger.plaintextKey) });
    const missing = await fetch(url(`/delegate/jobs/${randomUUID()}`), { headers: headers(stranger.plaintextKey) });
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    expect(await foreign.json()).toEqual(await missing.json());
    expect((await fetch(url("/delegate/jobs"), { headers: headers(owner.plaintextKey) })).status).toBe(404);

    const agent = mintOwner({ scope: "agent" });
    expect((await post("/delegate/jobs", agent, {})).status).toBe(403);
    expect((await fetch(url(`/delegate/jobs/${jobId}`), { headers: headers(agent.plaintextKey) })).status).toBe(403);
    expect((await fetch(url(`/delegate/jobs/${jobId}`))).status).toBe(401);
  });

  it("does not run a job whose key was revoked while it waited, and refunds it", async () => {
    const owner = mintOwner({ creditLimit: 1_000_000 });
    const alias = mods.ks.lookupKey(owner.plaintextKey)!.alias;
    holdBackend();
    const holder = post("/delegate", mintOwner(), { prompt: "hold", taskType: "summarize", modelId: "m1" });
    await until(() => inferenceCalls, (n) => n === 1);
    const { jobId } = await (await post("/delegate/jobs", owner, await stamped(owner))).json() as { jobId: string };
    expect(mods.ks.lookupKey(owner.plaintextKey)!.creditsUsed).toBeGreaterThan(0);
    expect((await fetch(url(`/admin/keys/${alias}`), { method: "DELETE", headers: headers(ADMIN) })).status).toBe(200);
    releaseBackend();
    await holder;
    const row = await until(
      () => getDb().prepare("SELECT state, error_code, inference_may_have_started AS started FROM delegate_jobs WHERE id = ?").get(jobId) as Record<string, unknown>,
      (r) => r["state"] === "failed",
    );
    expect(row).toEqual({ state: "failed", error_code: "credential_not_authorized", started: 0 });
    expect(getDb().prepare("SELECT credits_used AS n FROM api_keys WHERE alias = ?").get(alias)).toEqual({ n: 0 });
    expect(inferenceCalls).toBe(1);
  });

  it("says that nothing ran when host memory refuses the model start", async () => {
    const owner = mintOwner();
    memoryAvailableGib = 10;
    const body = await stamped(owner);
    const { jobId } = await (await post("/delegate/jobs", owner, body)).json() as { jobId: string };
    const job = await finished(owner, jobId);
    expect(job).toMatchObject({ state: "failed", error: { code: "memory_refused" }, inferenceMayHaveStarted: false, result: null });
    // The receipt stands: the identity is spent, so an exact retry reads the same job.
    memoryAvailableGib = 90;
    expect(await (await post("/delegate/jobs", owner, body)).json()).toMatchObject({ jobId, state: "failed", replayed: true });
    expect(inferenceCalls).toBe(0);
  });

  it("ends an unfinished job at restart, refunds it, and keeps finished outcomes", async () => {
    const owner = mintOwner({ creditLimit: 1_000_000 });
    const alias = mods.ks.lookupKey(owner.plaintextKey)!.alias;
    const done = await (await post("/delegate/jobs", owner, await stamped(owner))).json() as { jobId: string };
    const outcome = await finished(owner, done.jobId);

    holdBackend();
    const holder = post("/delegate", mintOwner(), { prompt: "hold", taskType: "summarize", modelId: "m1" });
    await until(() => inferenceCalls, (n) => n === 2);
    const body = await stamped(owner);
    const { jobId } = await (await post("/delegate/jobs", owner, body)).json() as { jobId: string };
    const daily = () => (getDb().prepare("SELECT tokens FROM key_usage_daily WHERE alias = ?").get(alias) as { tokens: number }).tokens;
    const reservedDaily = daily();
    // What a crash leaves behind: the row still says running, and nobody is working on it.
    const snapshot = getDb().prepare("SELECT * FROM delegate_jobs WHERE id = ?").get(jobId) as Record<string, unknown>;
    const stopping = stop();
    releaseBackend();
    await holder;
    await stopping;
    expect(getDb().prepare("SELECT state, error_code FROM delegate_jobs WHERE id = ?").get(jobId))
      .toEqual({ state: "failed", error_code: "interrupted" });
    const settledCredits = mods.ks.lookupKey(owner.plaintextKey)!.creditsUsed;
    expect(settledCredits).toBe(7);
    getDb().prepare("UPDATE delegate_jobs SET state = 'running', error_code = NULL, finished_at_ms = NULL, inference_may_have_started = 1 WHERE id = ?").run(jobId);
    getDb().prepare("UPDATE api_keys SET credits_used = credits_used + ? WHERE alias = ?").run(snapshot["credits_reserved"], alias);
    getDb().prepare("UPDATE key_usage_daily SET tokens = ? WHERE alias = ?").run(reservedDaily, alias);

    await start();
    const job = await read(owner, jobId);
    expect(job).toMatchObject({ state: "failed", error: { code: "interrupted" }, inferenceMayHaveStarted: true, result: null });
    expect(mods.ks.lookupKey(owner.plaintextKey)!.creditsUsed).toBe(settledCredits);
    expect(daily()).toBe(reservedDaily - (snapshot["quota_reserved_daily"] as number));
    // The old preflight epoch is gone, but the identity still resolves to the same job.
    expect(await (await post("/delegate/jobs", owner, body)).json()).toEqual({ ...job, replayed: true });
    expect(await read(owner, done.jobId)).toEqual(outcome);
    expect(inferenceCalls).toBe(2);
  });

  it("settles usage exactly once when the outcome cannot be stored", async () => {
    const owner = mintOwner({ creditLimit: 1_000_000 });
    const alias = mods.ks.lookupKey(owner.plaintextKey)!.alias;
    const used = () => ({
      credits: mods.ks.lookupKey(owner.plaintextKey)!.creditsUsed,
      daily: (getDb().prepare("SELECT tokens FROM key_usage_daily WHERE alias = ?").get(alias) as { tokens: number }).tokens,
    });
    const breakWrites = () => getDb().exec("CREATE TRIGGER broken BEFORE UPDATE OF state ON delegate_jobs WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'disk'); END");
    const heal = () => getDb().exec("DROP TRIGGER IF EXISTS broken");
    const run = async (): Promise<string> => {
      const calls = inferenceCalls;
      const { jobId } = await (await post("/delegate/jobs", owner, await stamped(owner))).json() as { jobId: string };
      await until(() => inferenceCalls, (n) => n === calls + 1);
      return jobId;
    };
    const reservation = (id: string) => (getDb().prepare("SELECT credits_reserved AS n FROM delegate_jobs WHERE id = ?").get(id) as { n: number }).n;
    // Earlier, legitimate usage that a second refund would eat into.
    getDb().prepare("UPDATE api_keys SET credits_used = 5000 WHERE alias = ?").run(alias);
    getDb().prepare("INSERT INTO key_usage_daily (alias, day, tokens) VALUES (?, ?, 5000)").run(alias, new Date().toISOString().slice(0, 10));
    try {
      breakWrites();
      const lost = await run();
      await stop();
      // Not settled apart from the outcome: the whole reservation is still held.
      expect(used()).toEqual({ credits: 5000 + reservation(lost), daily: 5000 + reservation(lost) });
      heal();
      await start();
      expect(await read(owner, lost)).toMatchObject({ state: "failed", error: { code: "interrupted" }, inferenceMayHaveStarted: true });
      expect(used()).toEqual({ credits: 5000, daily: 5000 });

      breakWrites();
      const kept = await run();
      await until(() => getDb().prepare("SELECT COUNT(*) AS n FROM request_log WHERE alias = ? AND route = '/delegate'").get(alias) as { n: number }, (r) => r.n === 2);
      heal();
      await stop();
      await start();
      expect(await read(owner, kept)).toMatchObject({ state: "completed", result: { output: ANSWER } });
      expect(used()).toEqual({ credits: 5007, daily: 5007 });
    } finally {
      heal();
    }
  });

  it("bounds the queue limit to a timer Node can keep", async () => {
    const { loadConfig } = await import("../src/homeserver/config.js");
    process.env["HOMESERVER_DELEGATE_JOB_QUEUE_MAX_MS"] = "2592000000";
    mods.resetConfig();
    try {
      expect(loadConfig().delegateJobQueueMaxMs).toBe(2_147_483_647);
    } finally {
      delete process.env["HOMESERVER_DELEGATE_JOB_QUEUE_MAX_MS"];
      mods.resetConfig();
    }
  });

  it("stores no prompt, and forgets the outcome when it expires", async () => {
    const owner = mintOwner();
    const secret = `prompt-marker-${randomUUID()}`;
    const { jobId } = await (await post("/delegate/jobs", owner, await stamped(owner, { prompt: secret }))).json() as { jobId: string };
    await finished(owner, jobId);
    const stored = () => JSON.stringify(getDb().prepare("SELECT * FROM delegate_jobs WHERE id = ?").get(jobId));
    expect(stored()).not.toContain(secret);
    expect(stored()).toContain(ANSWER);
    expect(JSON.stringify(getDb().prepare("SELECT * FROM request_log").all())).not.toContain(ANSWER);

    getDb().prepare("UPDATE delegate_jobs SET result_expires_at_ms = 1 WHERE id = ?").run(jobId);
    expect(await read(owner, jobId)).toMatchObject({ state: "completed", result: null, resultExpired: true });
    await stop();
    await start();
    expect(stored()).not.toContain(ANSWER);
  });

  it("shows waiting jobs in the admin view without content", async () => {
    const owner = mintOwner();
    holdBackend();
    const { jobId } = await (await fetch(url("/delegate/jobs"), {
      method: "POST", headers: { ...headers(owner.plaintextKey), "x-m5-client": "hugin" }, body: JSON.stringify(await stamped(owner)),
    })).json() as { jobId: string };
    const view = await (await fetch(url("/admin/admission"), { headers: headers(ADMIN) })).json() as Record<string, any>;
    expect(view["asyncJobs"].delegate).toEqual({
      enabled: true,
      jobs: [{ id: jobId, state: expect.stringMatching(/^(queued|running)$/), createdAt: expect.any(String), startedAt: expect.anything(), client: "hugin" }],
    });
    releaseBackend();
    await finished(owner, jobId);
  });

  it("switched off: refuses new jobs but still serves accepted ones", async () => {
    const owner = mintOwner();
    const { jobId } = await (await post("/delegate/jobs", owner, await stamped(owner))).json() as { jobId: string };
    await finished(owner, jobId);
    await stop();
    process.env["HOMESERVER_DELEGATE_JOBS"] = "off";
    mods.resetConfig();
    try {
      await start();
      expect((await post("/delegate/jobs", owner, await stamped(owner))).status).toBe(404);
      expect(await read(owner, jobId)).toMatchObject({ state: "completed", result: { output: ANSWER } });
    } finally {
      await stop();
      delete process.env["HOMESERVER_DELEGATE_JOBS"];
      mods.resetConfig();
      await start();
    }
  });
});
