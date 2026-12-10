/**
 * Gateway lane for the krutrok render runner (INFER-562 step 2).
 *
 * The runner itself (deploy/krutrok-render, docs/krutrok-on-m5.md) is a root dispatcher that
 * picks up `<id>.json` (+ optional `<id>.patch`) from its queue directory and writes
 * `jobs/<id>/{status.json,log,result.tar}`. This module is the only writer of that queue from the
 * gateway: it validates the outer shape, writes the files exclusively (never through an existing
 * name), and reads back what the dispatcher wrote. The dispatcher validates the spec again and is
 * the authority; nothing here runs or parses job output.
 *
 * Access: keys with scope `render` (closed route allow-list in the gateway) and admin keys. A job
 * belongs to the key that submitted it: its id embeds a tag derived from the key hash, and every
 * read checks it. Admin keys may read any job.
 *
 * Off unless `HOMESERVER_RENDER_JOBS=on`; the gateway's OS user must then be in the
 * `krutrok-render` group (owner step in the runbook).
 */
import { closeSync, constants as fsConstants, createReadStream, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ReadStream } from "node:fs";

export interface RenderJobsConfig {
  enabled: boolean;
  stateDir: string;
  maxQueue: number;
  specMaxBytes: number;
  patchMaxBytes: number;
  logChunkBytes: number;
}

const ID_RE = /^r-[0-9a-f]{12}-[0-9]{8}t[0-9]{6}-[0-9a-f]{8}$/;
/** The part of a cache key a caller chooses; the gateway prefixes it with the key's tag. */
const USER_CACHE_RE = /^[a-z0-9][a-z0-9_-]{0,17}$/;

/**
 * Cache keys select a persistent HOME and saved files on the runner, so they are namespaced per
 * submitting key: `g<ownerTag>-<name>` (at most 32 characters, the runner's limit). Local CLI jobs
 * never get the `g` prefix unless the owner writes it.
 */
export function gatewayCacheKey(keyHash: string, requested: unknown): string {
  const name = requested === undefined ? "default" : requested;
  if (typeof name !== "string" || !USER_CACHE_RE.test(name)) {
    throw new RenderJobError(400, "spec.cache must match [a-z0-9][a-z0-9_-]{0,17}.");
  }
  return `g${ownerTag(keyHash)}-${name}`;
}

export class RenderJobError extends Error {
  constructor(public status: 400 | 404 | 409 | 413 | 429 | 503, message: string) {
    super(message);
    this.name = "RenderJobError";
  }
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[0-9]+$/.test(raw) || Number(raw) <= 0) throw new Error(`${name} must be a positive integer`);
  return Number(raw);
}

/** Reads the lane's settings; an invalid value aborts startup. Sizes match the runner's defaults. */
export function loadRenderJobsConfig(env: NodeJS.ProcessEnv = process.env): RenderJobsConfig {
  const flag = env.HOMESERVER_RENDER_JOBS ?? "off";
  if (flag !== "on" && flag !== "off") throw new Error("HOMESERVER_RENDER_JOBS must be on or off");
  const stateDir = env.HOMESERVER_RENDER_STATE_DIR ?? "/var/lib/krutrok-render";
  if (!stateDir.startsWith("/")) throw new Error("HOMESERVER_RENDER_STATE_DIR must be absolute");
  return {
    enabled: flag === "on",
    stateDir,
    maxQueue: positiveInt(env, "HOMESERVER_RENDER_MAX_QUEUE", 20),
    specMaxBytes: positiveInt(env, "HOMESERVER_RENDER_SPEC_MAX_BYTES", 262_144),
    patchMaxBytes: positiveInt(env, "HOMESERVER_RENDER_PATCH_MAX_BYTES", 16_777_216),
    logChunkBytes: 1_048_576,
  };
}

/**
 * Body cap for POST /v1/render/jobs. JSON escaping of a diff (newlines, quotes, backslashes, tabs)
 * at most doubles it; control characters escaped as \u00XX can grow six-fold and are not expected
 * in diffs, so such a patch may get 413 below its decoded cap.
 */
export function renderSubmitBodyLimit(cfg: RenderJobsConfig): number {
  return 2 * (cfg.specMaxBytes + cfg.patchMaxBytes) + 4096;
}

/** Stable per-key tag embedded in job ids (not secret; the key hash itself never leaves the box). */
export function ownerTag(keyHash: string): string {
  return createHash("sha256").update(`krutrok-render-owner:${keyHash}`).digest("hex").slice(0, 12);
}

function stamp(now: Date): string {
  const iso = now.toISOString(); // 2026-12-10T07:01:02.345Z
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}t${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

export interface RenderPrincipal {
  keyHash: string | null;
  isAdmin: boolean;
}

export class RenderJobs {
  constructor(private cfg: RenderJobsConfig, private now: () => Date = () => new Date()) {}

  private get incoming(): string {
    return join(this.cfg.stateDir, "incoming");
  }

  private jobDir(id: string): string {
    return join(this.cfg.stateDir, "jobs", id);
  }

  /** A well-formed id that the principal may see. */
  private checkId(principal: RenderPrincipal, id: string): void {
    if (!ID_RE.test(id)) throw new RenderJobError(404, "No such render job.");
    if (principal.isAdmin) return;
    if (principal.keyHash === null || id.slice(2, 14) !== ownerTag(principal.keyHash)) {
      throw new RenderJobError(404, "No such render job.");
    }
  }

  /** Writes `bytes` to `name` in the queue through an exclusively created temporary file. */
  private put(name: string, bytes: Buffer): void {
    const tmp = join(this.incoming, `.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o640);
    try {
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    } catch (err) {
      closeSync(fd);
      unlinkSync(tmp);
      throw err;
    }
    closeSync(fd);
    // Not link(): the runner takes only files with one link. Ids are fresh (see submit), so the
    // rename does not replace an entry.
    renameSync(tmp, join(this.incoming, name));
  }

  private queued(): number {
    return readdirSync(this.incoming).filter((n) => n.endsWith(".json") && !n.startsWith(".")).length;
  }

  /** 429 when the queue is full, 503 when it cannot be read; checked before a body is read. */
  assertRoom(): void {
    let count: number;
    try {
      count = this.queued();
    } catch {
      throw new RenderJobError(503, "The render runner is not installed or not reachable.");
    }
    if (count >= this.cfg.maxQueue) throw new RenderJobError(429, `The render queue is full (${this.cfg.maxQueue} jobs).`);
  }

  submit(principal: RenderPrincipal, body: unknown): { id: string; state: "queued" } {
    if (principal.keyHash === null) throw new RenderJobError(400, "Render jobs need a keystore key.");
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new RenderJobError(400, 'The body must be {"spec": {...}, "patch": "<optional git diff>"}.');
    }
    const { spec, patch, ...rest } = body as Record<string, unknown>;
    if (Object.keys(rest).length > 0) throw new RenderJobError(400, "Only spec and patch are accepted.");
    if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
      throw new RenderJobError(400, "spec must be a JSON object (see docs/krutrok-on-m5.md).");
    }
    if (patch !== undefined && typeof patch !== "string") throw new RenderJobError(400, "patch must be a string.");
    const namespaced = { ...(spec as Record<string, unknown>), cache: gatewayCacheKey(principal.keyHash, (spec as Record<string, unknown>).cache) };
    const specBytes = Buffer.from(JSON.stringify(namespaced), "utf8");
    if (specBytes.length > this.cfg.specMaxBytes) throw new RenderJobError(413, `spec is larger than ${this.cfg.specMaxBytes} bytes.`);
    const patchBytes = patch === undefined ? null : Buffer.from(patch, "utf8");
    if (patchBytes !== null && patchBytes.length > this.cfg.patchMaxBytes) {
      throw new RenderJobError(413, `patch is larger than ${this.cfg.patchMaxBytes} bytes.`);
    }
    this.assertRoom();
    // An id is used only if none of its queue entries or its job directory exist yet, so a
    // submission never replaces or joins another one.
    let id = "";
    for (let attempt = 0; attempt < 8 && id === ""; attempt++) {
      const candidate = `r-${ownerTag(principal.keyHash)}-${stamp(this.now())}-${randomBytes(4).toString("hex")}`;
      const taken = [`${candidate}.json`, `${candidate}.patch`, `${candidate}.cancel`].some((n) => this.present(join(this.incoming, n)))
        || this.present(this.jobDir(candidate));
      if (!taken) id = candidate;
    }
    if (id === "") throw new RenderJobError(503, "Could not allocate a job id.");
    try {
      if (patchBytes !== null) this.put(`${id}.patch`, patchBytes);
    } catch {
      throw new RenderJobError(503, "The render queue cannot be written.");
    }
    try {
      // The spec goes last: its arrival is what starts the dispatcher.
      this.put(`${id}.json`, specBytes);
    } catch {
      if (patchBytes !== null) {
        try {
          unlinkSync(join(this.incoming, `${id}.patch`));
        } catch {
          // the dispatcher prunes orphaned patches
        }
      }
      throw new RenderJobError(503, "The render queue cannot be written.");
    }
    return { id, state: "queued" };
  }

  status(principal: RenderPrincipal, id: string): Record<string, unknown> {
    this.checkId(principal, id);
    try {
      return JSON.parse(readFileSync(join(this.jobDir(id), "status.json"), "utf8")) as Record<string, unknown>;
    } catch {
      // Not picked up yet (or between the dispatcher's first writes).
      if (this.exists(join(this.incoming, `${id}.json`))) return { id, state: "queued" };
      // The dispatcher may have published its status and taken the spec between the two reads.
      try {
        return JSON.parse(readFileSync(join(this.jobDir(id), "status.json"), "utf8")) as Record<string, unknown>;
      } catch {
        throw new RenderJobError(404, "No such render job.");
      }
    }
  }

  private present(path: string): boolean {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }

  private exists(path: string): boolean {
    try {
      closeSync(openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW));
      return true;
    } catch {
      return false;
    }
  }

  /** Up to logChunkBytes of the job log from `offset`; `next` is where the following read starts. */
  log(principal: RenderPrincipal, id: string, offset: number): { bytes: Buffer; next: number } {
    this.checkId(principal, id);
    let fd: number;
    try {
      fd = openSync(join(this.jobDir(id), "log"), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch {
      this.status(principal, id); // 404 for an unknown job, empty log for a queued one
      return { bytes: Buffer.alloc(0), next: 0 };
    }
    try {
      const size = fstatSync(fd).size;
      const start = Math.min(Math.max(0, offset), size);
      const buf = Buffer.alloc(Math.min(this.cfg.logChunkBytes, size - start));
      const n = buf.length === 0 ? 0 : readSync(fd, buf, 0, buf.length, start);
      return { bytes: buf.subarray(0, n), next: start + n };
    } finally {
      closeSync(fd);
    }
  }

  cancel(principal: RenderPrincipal, id: string): { id: string; cancel: "requested" } {
    const current = this.status(principal, id);
    if (["done", "failed", "cancelled", "rejected"].includes(String(current.state))) {
      throw new RenderJobError(409, `The job has already ended (${String(current.state)}).`);
    }
    try {
      closeSync(openSync(join(this.incoming, `${id}.cancel`), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o640));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new RenderJobError(503, "The cancel request cannot be written.");
    }
    return { id, cancel: "requested" };
  }

  /**
   * The committed result tar as a stream with its size, or 404 while there is none. Same rule as
   * the runner's client: the status must be done/failed and name the tar's exact size.
   */
  result(principal: RenderPrincipal, id: string): { stream: ReadStream; size: number } {
    const current = this.status(principal, id);
    const size = current.result_bytes;
    if (!["done", "failed"].includes(String(current.state)) || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
      throw new RenderJobError(404, "This job has no result (yet).");
    }
    let fd: number;
    try {
      fd = openSync(join(this.jobDir(id), "result.tar"), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch {
      throw new RenderJobError(404, "This job has no result (yet).");
    }
    const st = fstatSync(fd);
    if (!st.isFile() || st.size !== size) {
      closeSync(fd);
      throw new RenderJobError(404, "This job has no result (yet).");
    }
    return { stream: createReadStream("", { fd, autoClose: true, start: 0, end: size - 1 }), size };
  }
}

/** Route shapes of the lane, for the gateway's closed allow-list of the `render` scope. */
export function matchRenderRoute(method: string, path: string): { route: string; id?: string; action?: "log" | "cancel" | "result" } | null {
  if (path === "/v1/render/jobs") return method === "POST" ? { route: "/v1/render/jobs" } : null;
  const m = /^\/v1\/render\/jobs\/([^/]+)(?:\/(log|cancel|result))?$/.exec(path);
  if (!m) return null;
  const id = m[1]!;
  const action = m[2] as "log" | "cancel" | "result" | undefined;
  if (action === "cancel") return method === "POST" ? { route: "/v1/render/jobs/:id/cancel", id, action } : null;
  if (method !== "GET") return null;
  return action === undefined ? { route: "/v1/render/jobs/:id", id } : { route: `/v1/render/jobs/:id/${action}`, id, action };
}
