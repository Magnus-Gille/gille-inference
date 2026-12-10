import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";
import { resetConfig } from "../src/homeserver/config.js";
import { mintKey, revokeKey, type KeyDefaults } from "../src/homeserver/keystore.js";
import { startGateway } from "../src/homeserver/gateway.js";
import {
  loadRenderJobsConfig, matchRenderRoute, ownerTag, RenderJobError, RenderJobs, type RenderJobsConfig,
} from "../src/homeserver/render-jobs.js";

/**
 * INFER-562 step 2: the gateway lane of the krutrok render runner. The runner (deploy/krutrok-render)
 * owns validation and execution; the gateway writes the queue exclusively, scopes every read to the
 * submitting key, and exposes nothing to keys without scope `render` (admin aside).
 */

const DEFAULTS: KeyDefaults = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "render-jobs-"));
  mkdirSync(join(dir, "incoming"));
  mkdirSync(join(dir, "jobs"));
  return dir;
}

function cfgFor(dir: string, over: Partial<RenderJobsConfig> = {}): RenderJobsConfig {
  return { ...loadRenderJobsConfig({ HOMESERVER_RENDER_JOBS: "on", HOMESERVER_RENDER_STATE_DIR: dir }), ...over };
}

/** What the runner's dispatcher writes for a job (dispatch.sh / job.py status). */
function finishJob(dir: string, id: string, state: string, result?: Buffer, log = "step output\n"): void {
  const jd = join(dir, "jobs", id);
  mkdirSync(jd, { recursive: true });
  writeFileSync(join(jd, "log"), log);
  if (result) writeFileSync(join(jd, "result.tar"), result);
  writeFileSync(join(jd, "status.json"), JSON.stringify({ id, state, result_bytes: result ? result.length : null }));
}

const alice = { keyHash: "a".repeat(64), isAdmin: false };
const bob = { keyHash: "b".repeat(64), isAdmin: false };
const admin = { keyHash: "c".repeat(64), isAdmin: true };

describe("render job queue (INFER-562)", () => {
  it("is off by default and rejects malformed settings", () => {
    expect(loadRenderJobsConfig({}).enabled).toBe(false);
    expect(() => loadRenderJobsConfig({ HOMESERVER_RENDER_JOBS: "yes" })).toThrow(/on or off/);
    expect(() => loadRenderJobsConfig({ HOMESERVER_RENDER_STATE_DIR: "relative" })).toThrow(/absolute/);
    expect(() => loadRenderJobsConfig({ HOMESERVER_RENDER_MAX_QUEUE: "0" })).toThrow(/positive integer/);
  });

  it("writes the patch, then the spec, under an id tagged with the submitting key", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir), () => new Date("2026-12-10T07:01:02Z"));
    const out = jobs.submit(alice, { spec: { commit: "abc", steps: [] }, patch: "diff --git a/x b/x\n" });
    expect(out.state).toBe("queued");
    expect(out.id).toMatch(new RegExp(`^r-${ownerTag(alice.keyHash)}-20261210t070102-[0-9a-f]{8}$`));
    expect(out.id).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/); // the runner's own id rule
    const names = readdirSync(join(dir, "incoming")).sort();
    expect(names).toEqual([`${out.id}.json`, `${out.id}.patch`]);
    expect(JSON.parse(readFileSync(join(dir, "incoming", `${out.id}.json`), "utf8")))
      .toEqual({ commit: "abc", steps: [], cache: `g${ownerTag(alice.keyHash)}-default` });
    expect(readFileSync(join(dir, "incoming", `${out.id}.patch`), "utf8")).toBe("diff --git a/x b/x\n");
    expect(jobs.status(alice, out.id)).toEqual({ id: out.id, state: "queued" });
  });

  it("namespaces the runner cache per submitting key", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir));
    const a = jobs.submit(alice, { spec: { cache: "art" } });
    const b = jobs.submit(bob, { spec: { cache: "art" } });
    const cacheOf = (id: string) => JSON.parse(readFileSync(join(dir, "incoming", `${id}.json`), "utf8")).cache as string;
    expect(cacheOf(a.id)).toBe(`g${ownerTag(alice.keyHash)}-art`);
    expect(cacheOf(b.id)).not.toBe(cacheOf(a.id));
    expect(cacheOf(a.id)).toMatch(/^[a-z0-9][a-z0-9_-]{0,31}$/); // the runner's cache rule
    expect(() => jobs.submit(alice, { spec: { cache: "x".repeat(19) } })).toThrow(/spec.cache/);
    expect(() => jobs.submit(alice, { spec: { cache: "../x" } })).toThrow(/spec.cache/);
  });

  it("refuses bad shapes, oversize parts, a full queue and keys without identity", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir, { specMaxBytes: 64, patchMaxBytes: 8, maxQueue: 1 }));
    const code = (fn: () => unknown): number | undefined => {
      try {
        fn();
      } catch (err) {
        return err instanceof RenderJobError ? err.status : -1;
      }
      return undefined;
    };
    expect(code(() => jobs.submit(alice, []))).toBe(400);
    expect(code(() => jobs.submit(alice, { spec: {}, extra: 1 }))).toBe(400);
    expect(code(() => jobs.submit(alice, { spec: "x" }))).toBe(400);
    expect(code(() => jobs.submit(alice, { spec: {}, patch: 3 }))).toBe(400);
    expect(code(() => jobs.submit(alice, { spec: { x: "y".repeat(100) } }))).toBe(413);
    expect(code(() => jobs.submit(alice, { spec: {}, patch: "123456789" }))).toBe(413);
    expect(code(() => jobs.submit({ keyHash: null, isAdmin: true }, { spec: {} }))).toBe(400);
    jobs.submit(alice, { spec: {} });
    expect(code(() => jobs.submit(bob, { spec: {} }))).toBe(429);
    expect(code(() => new RenderJobs(cfgFor(join(dir, "missing"))).submit(alice, { spec: {} }))).toBe(503);
  });

  it("shows a job only to the key that submitted it, and to admin keys", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir));
    const { id } = jobs.submit(alice, { spec: {} });
    expect(() => jobs.status(bob, id)).toThrow(RenderJobError);
    expect(() => jobs.log(bob, id, 0)).toThrow(RenderJobError);
    expect(() => jobs.cancel(bob, id)).toThrow(RenderJobError);
    expect(() => jobs.result(bob, id)).toThrow(RenderJobError);
    expect(jobs.status(admin, id).state).toBe("queued");
    expect(() => jobs.status(alice, "../../etc")).toThrow(RenderJobError);
    expect(() => jobs.status(alice, `${id}\n`)).toThrow(RenderJobError);
  });

  it("reads status, log chunks and only a committed result", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir, { logChunkBytes: 4 }));
    const { id } = jobs.submit(alice, { spec: {} });
    finishJob(dir, id, "running", undefined, "0123456789");
    expect(jobs.log(alice, id, 0)).toEqual({ bytes: Buffer.from("0123"), next: 4 });
    expect(jobs.log(alice, id, 8)).toEqual({ bytes: Buffer.from("89"), next: 10 });
    expect(jobs.log(alice, id, 99).bytes.length).toBe(0);
    expect(() => jobs.result(alice, id)).toThrow(/no result/);
    // A tar whose size differs from the committed status is not served.
    finishJob(dir, id, "done", Buffer.from("TAR"));
    writeFileSync(join(dir, "jobs", id, "result.tar"), "TAR-but-longer");
    expect(() => jobs.result(alice, id)).toThrow(/no result/);
    finishJob(dir, id, "done", Buffer.from("TAR"));
    expect(jobs.result(alice, id).size).toBe(3);
    jobs.result(alice, id).stream.destroy();
  });

  it("does not follow symlinks the dispatcher did not make", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir));
    const { id } = jobs.submit(alice, { spec: {} });
    finishJob(dir, id, "done", Buffer.from("TAR"));
    const secret = join(dir, "secret");
    writeFileSync(secret, "SECRET");
    const jd = join(dir, "jobs", id);
    for (const name of ["log", "result.tar"]) {
      const p = join(jd, name);
      writeFileSync(p, "");
      unlinkSync(p);
      symlinkSync(secret, p);
    }
    expect(jobs.log(alice, id, 0).bytes.length).toBe(0);
    expect(() => jobs.result(alice, id)).toThrow(/no result/);
  });

  it("cancels a live job exactly once and refuses an ended one", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir));
    const { id } = jobs.submit(alice, { spec: {} });
    expect(jobs.cancel(alice, id)).toEqual({ id, cancel: "requested" });
    expect(jobs.cancel(alice, id)).toEqual({ id, cancel: "requested" });
    expect(existsSync(join(dir, "incoming", `${id}.cancel`))).toBe(true);
    finishJob(dir, id, "done");
    expect(() => jobs.cancel(alice, id)).toThrow(/already ended/);
  });

  it("never creates a cancel marker through an existing symlink", () => {
    const dir = stateDir();
    const jobs = new RenderJobs(cfgFor(dir));
    const { id } = jobs.submit(alice, { spec: {} });
    const target = join(dir, "target");
    writeFileSync(target, "keep");
    symlinkSync(target, join(dir, "incoming", `${id}.cancel`));
    expect(() => jobs.cancel(alice, id)).not.toThrow();
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("matches only the lane's routes", () => {
    expect(matchRenderRoute("POST", "/v1/render/jobs")).toEqual({ route: "/v1/render/jobs" });
    expect(matchRenderRoute("GET", "/v1/render/jobs")).toBeNull();
    expect(matchRenderRoute("GET", "/v1/render/jobs/x/log")?.route).toBe("/v1/render/jobs/:id/log");
    expect(matchRenderRoute("GET", "/v1/render/jobs/x/cancel")).toBeNull();
    expect(matchRenderRoute("POST", "/v1/render/jobs/x/cancel")?.action).toBe("cancel");
    expect(matchRenderRoute("GET", "/v1/render/jobs/x/y/log")).toBeNull();
    expect(matchRenderRoute("GET", "/v1/render/other")).toBeNull();
  });
});

describe("render lane through the gateway (INFER-562)", () => {
  let stop: (() => Promise<void>) | null = null;
  let port = 0;
  let dir = "";
  const keys: Record<string, string> = {};

  beforeAll(async () => {
    initDb(join(mkdtempSync(join(tmpdir(), "hs-render-")), "test.db"));
    dir = stateDir();
    process.env["HOMESERVER_HOST"] = "127.0.0.1";
    process.env["HOMESERVER_PORT"] = "0";
    process.env["LMSTUDIO_BASE_URL"] = "http://127.0.0.1:59999/v1";
    process.env["HOMESERVER_RENDER_JOBS"] = "on";
    process.env["HOMESERVER_RENDER_STATE_DIR"] = dir;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    keys["renderA"] = mintKey({ alias: "krutrok-render-a", tier: "guest", scope: "render" }, DEFAULTS).plaintextKey;
    keys["renderB"] = mintKey({ alias: "krutrok-render-b", tier: "guest", scope: "render" }, DEFAULTS).plaintextKey;
    keys["admin"] = mintKey({ alias: "render-admin", tier: "owner", scope: "admin" }, DEFAULTS).plaintextKey;
    keys["agent"] = mintKey({ alias: "render-agent", tier: "owner", scope: "agent" }, DEFAULTS).plaintextKey;
    keys["inference"] = mintKey({ alias: "render-inference", tier: "guest", scope: "inference" }, DEFAULTS).plaintextKey;
    resetConfig();
    const handle = await startGateway();
    port = handle.port;
    stop = handle.stop;
  });

  afterAll(async () => {
    if (stop) await stop();
    delete process.env["HOMESERVER_RENDER_JOBS"];
    delete process.env["HOMESERVER_RENDER_STATE_DIR"];
    vi.restoreAllMocks();
    resetConfig();
  });

  const call = (key: string | null, method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("runs the whole cycle for a render key: submit, status, log, cancel, result", async () => {
    const res = await call(keys["renderA"]!, "POST", "/v1/render/jobs", { spec: { commit: "abc", steps: [] } });
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    expect((await (await call(keys["renderA"]!, "GET", `/v1/render/jobs/${id}`)).json()).state).toBe("queued");
    const queuedLog = await call(keys["renderA"]!, "GET", `/v1/render/jobs/${id}/log`);
    expect(queuedLog.status).toBe(200);
    expect(await queuedLog.text()).toBe("");
    expect((await call(keys["renderA"]!, "POST", `/v1/render/jobs/${id}/cancel`)).status).toBe(202);
    finishJob(dir, id, "done", Buffer.from("TARBYTES"), "hello\n");
    const log = await call(keys["renderA"]!, "GET", `/v1/render/jobs/${id}/log?offset=2`);
    expect(await log.text()).toBe("llo\n");
    expect(log.headers.get("x-log-next-offset")).toBe("6");
    expect(log.headers.get("content-type")).toMatch(/^text\/plain/);
    const result = await call(keys["renderA"]!, "GET", `/v1/render/jobs/${id}/result`);
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe("application/x-tar");
    expect(Buffer.from(await result.arrayBuffer()).toString()).toBe("TARBYTES");
    expect((await call(keys["renderA"]!, "POST", `/v1/render/jobs/${id}/cancel`)).status).toBe(409);
    expect((await call(keys["renderA"]!, "GET", `/v1/render/jobs/${id}/log?offset=-1`)).status).toBe(400);
    // Another render key sees nothing; admin may read.
    expect((await call(keys["renderB"]!, "GET", `/v1/render/jobs/${id}`)).status).toBe(404);
    expect((await call(keys["renderB"]!, "GET", `/v1/render/jobs/${id}/result`)).status).toBe(404);
    expect((await call(keys["admin"]!, "GET", `/v1/render/jobs/${id}`)).status).toBe(200);
  });

  it("confines render keys to the lane and /healthz", async () => {
    const k = keys["renderA"]!;
    expect((await call(k, "GET", "/healthz")).status).not.toBe(403);
    for (const [method, path] of [
      ["POST", "/v1/chat/completions"], ["GET", "/v1/models"], ["POST", "/mcp"], ["GET", "/portal/me"],
      ["GET", "/admin/keys"], ["GET", "/ledger"], ["GET", "/metrics"], ["POST", "/delegate"],
      ["GET", "/v1/render/jobs"], ["GET", "/v1/render/other"],
    ] as const) {
      expect((await call(k, method, path, method === "POST" ? {} : undefined)).status, `${method} ${path}`).toBe(403);
    }
  });

  it("refuses the lane to every other scope and to anonymous callers", async () => {
    for (const name of ["agent", "inference"]) {
      expect((await call(keys[name]!, "POST", "/v1/render/jobs", { spec: {} })).status, name).toBe(403);
    }
    expect((await call(null, "POST", "/v1/render/jobs", { spec: {} })).status).toBe(401);
    expect(readdirSync(join(dir, "incoming")).filter((n) => n.endsWith(".json"))).toHaveLength(1);
  });

  it("limits each key to 120 lane requests a minute", async () => {
    const id = "r-000000000000-20261210t000000-00000000";
    let last = 0;
    for (let i = 0; i < 121; i++) last = (await call(keys["renderB"]!, "GET", `/v1/render/jobs/${id}`)).status;
    expect(last).toBe(429);
    // Another key keeps its own budget.
    expect((await call(keys["renderA"]!, "GET", `/v1/render/jobs/${id}`)).status).toBe(404);
  });

  it("refuses to queue for a key revoked while its upload was in flight", async () => {
    const key = mintKey({ alias: "krutrok-render-late", tier: "guest", scope: "render" }, DEFAULTS).plaintextKey;
    const before = readdirSync(join(dir, "incoming")).filter((n) => n.endsWith(".json")).length;
    const body = JSON.stringify({ spec: { cache: "x" } });
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port, method: "POST", path: "/v1/render/jobs",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.write(body.slice(0, 5));
      setTimeout(() => {
        revokeKey("krutrok-render-late");
        req.end(body.slice(5));
      }, 100);
    });
    expect(status).toBe(403);
    expect(readdirSync(join(dir, "incoming")).filter((n) => n.endsWith(".json")).length).toBe(before);
  });

  it("maps body errors to 400/413 without writing anything", async () => {
    const before = readdirSync(join(dir, "incoming")).length;
    const bad = await fetch(`http://127.0.0.1:${port}/v1/render/jobs`, {
      method: "POST",
      headers: { authorization: `Bearer ${keys["renderA"]!}`, "content-type": "application/json" },
      body: "{not json",
    });
    expect(bad.status).toBe(400);
    expect((await call(keys["renderA"]!, "POST", "/v1/render/jobs", { spec: { x: "y".repeat(300_000) } })).status).toBe(413);
    expect(readdirSync(join(dir, "incoming")).length).toBe(before);
  });
});
