/**
 * AMD Loom (`loom-serve`) as a second engine for the release canary (INFER-537).
 *
 * The reviewed config names a pinned manifest (deploy/canary/loom/<name>.json) and the directory it
 * was staged into (scripts/stage-loom-canary.py). The manifest pins every file loom-serve may read:
 *
 *   <root>/bin/<sdk files>        loom-serve and its two shared libraries
 *   <root>/package/<model files>  model card, Loom programs, tokenizer and weights
 *
 * loom-serve's HTTP listener also carries unauthenticated model administration (register, drain,
 * remove), so it never gets a TCP port: it listens on a UNIX socket inside the arm's 0700
 * directory, and the runner relays only GET /health and POST /v1/chat/completions to the canary's
 * loopback port.
 */
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readdirSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { join, posix } from "node:path";

export interface LoomConfig {
  /** Repo-relative pinned manifest, deploy/canary/loom/<name>.json. */
  manifest: string;
  manifestSha256: string;
  /** Staged tree on the M5: <root>/bin and <root>/package, nothing else. */
  root: string;
  /** `--memory_bytes` budget; weights, KV state and workspace all live inside it. */
  memoryGiB: number;
  /** Set when the Loom arms serve other target weights than the config's `gguf` (candidate vs production). */
  targetSha256: string | null;
}

/** Per-arm execution settings; they override the package preset in the generated deployment. */
export interface LoomArm {
  contextCapacity: number;
  /** Proposals per step from the package's MTP head (it allows 7); 0 turns speculation off. */
  draftDepth: number;
  /** Requests decoded together; 1 unless the arm measures parallel use. */
  rows: number;
  /** Leave the package's prompt caches on. Speed prompts must then be unique (--unique-prompts). */
  promptCache: boolean;
  /** Prompt tokens per prefill step; prefixes are saved only at its multiples. Default: the package's. */
  prefillCapacity?: number;
  /** Saved prefixes; loom-serve picks at most 2 by itself. Needs promptCache. */
  prefixCacheCapacity?: number;
  /** Runs the config's `loomBaseline` tree instead of `loom` (INFER-693). */
  baseline?: boolean;
}

export interface LoomManifestFile {
  /** Path below <root>, starting with bin/ or package/. */
  path: string;
  bytes: number;
  sha256: string;
}

export interface LoomManifest {
  preset: string;
  files: LoomManifestFile[];
}

/** Budget bounds; the start floor must cover the budget plus the 8 GiB running floor. */
export const LOOM_MEMORY_GIB = { min: 8, max: 96, hostReserve: 8 } as const;
export const LOOM_PROBLEM_PREFIX = "the Loom tree ";
/** The package publisher's own device setting: the completion worker never stops polling. */
export const LOOM_DEVICE = "amdgpu://?completion_spin_ns=4294967295";
/** sockaddr_un.sun_path holds 108 bytes including the terminating NUL. */
const MAX_SOCKET_PATH_BYTES = 107;
const MAX_RELAY_BODY_BYTES = 8 * 1024 * 1024;

const SHA256 = /^[0-9a-f]{64}$/;
const MANIFEST = /^deploy\/canary\/loom\/[a-z0-9][a-z0-9.-]{0,63}\.json$/;
const ROOT = /^\/home\/magnus\/[A-Za-z0-9._/-]{1,200}$/;
const FILE = /^(?:bin|package)\/[A-Za-z0-9._/-]{1,200}$/;

function fail(message: string): never {
  throw new Error(`canary config: ${message}`);
}

function record(value: unknown, what: string, known: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${what} must be an object`);
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!known.includes(key)) fail(`${what} has unknown field ${key}`);
  return raw;
}

function integer(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(`${what} must be an integer ${min}–${max}`);
  return value;
}

export function parseLoomConfig(value: unknown, minStartUsableGiB: number): LoomConfig {
  const raw = record(value, "loom", ["manifest", "manifestSha256", "root", "memoryGiB", "targetSha256"]);
  const { manifest, manifestSha256, root } = raw;
  const targetSha256 = raw["targetSha256"] ?? null;
  if (targetSha256 !== null && (typeof targetSha256 !== "string" || !SHA256.test(targetSha256))) fail("loom.targetSha256 must be 64 lowercase hex");
  if (typeof manifest !== "string" || !MANIFEST.test(manifest)) fail("loom.manifest must be deploy/canary/loom/<name>.json");
  if (typeof manifestSha256 !== "string" || !SHA256.test(manifestSha256)) fail("loom.manifestSha256 must be 64 lowercase hex");
  if (typeof root !== "string" || !ROOT.test(root) || root.split("/").includes("..") || posix.normalize(root) !== root || root.endsWith("/")) {
    fail("loom.root must be a canonical absolute path under /home/magnus");
  }
  const memoryGiB = integer(raw["memoryGiB"], "loom.memoryGiB", LOOM_MEMORY_GIB.min, LOOM_MEMORY_GIB.max);
  if (minStartUsableGiB < memoryGiB + LOOM_MEMORY_GIB.hostReserve) {
    fail(`minStartUsableGiB must be at least loom.memoryGiB + ${LOOM_MEMORY_GIB.hostReserve}`);
  }
  return { manifest, manifestSha256, root, memoryGiB, targetSha256 };
}

/** The pinned tree an arm runs, or null for a llama.cpp arm. */
export function loomTreeOf(config: { loom: LoomConfig | null; loomBaseline: LoomConfig | null }, arm: { loom?: LoomArm }): LoomConfig | null {
  if (arm.loom === undefined) return null;
  return arm.loom.baseline === true ? config.loomBaseline : config.loom;
}

export function parseLoomArm(value: unknown, what: string): LoomArm {
  const raw = record(value, what, ["contextCapacity", "draftDepth", "rows", "promptCache", "prefillCapacity", "prefixCacheCapacity", "baseline"]);
  const promptCache = raw["promptCache"] ?? false;
  if (typeof promptCache !== "boolean") fail(`${what}.promptCache must be true or false`);
  const optional = (name: "prefillCapacity" | "prefixCacheCapacity", min: number, max: number): Partial<LoomArm> =>
    Object.hasOwn(raw, name) ? { [name]: integer(raw[name], `${what}.${name}`, min, max) } : {};
  if (Object.hasOwn(raw, "prefixCacheCapacity") && !promptCache) fail(`${what}.prefixCacheCapacity needs promptCache`);
  const baseline = raw["baseline"] ?? false;
  if (typeof baseline !== "boolean") fail(`${what}.baseline must be true or false`);
  return {
    contextCapacity: integer(raw["contextCapacity"], `${what}.contextCapacity`, 4096, 262_144),
    draftDepth: integer(raw["draftDepth"], `${what}.draftDepth`, 0, 7),
    rows: integer(raw["rows"] ?? 1, `${what}.rows`, 1, 4),
    promptCache,
    ...optional("prefillCapacity", 64, 32_768),
    ...optional("prefixCacheCapacity", 1, 64),
    ...(baseline ? { baseline } : {}),
  };
}

/** Two trees are comparable only when every weight file is the same; null when it is. */
export function loomWeightsProblem(tree: LoomManifest, baseline: LoomManifest): string | null {
  const weights = (m: LoomManifest) => m.files.filter((f) => /\.(?:gguf|safetensors)$/.test(f.path)).map((f) => `${f.path} ${f.sha256}`).sort().join("\n");
  return weights(tree) === weights(baseline) ? null : `${LOOM_PROBLEM_PREFIX}and its baseline pin different weight files`;
}

/** Parse the pinned manifest; provenance fields used only by the stage script are ignored here. */
export function parseLoomManifest(text: string, expectedSha256: string): LoomManifest {
  if (createHash("sha256").update(text).digest("hex") !== expectedSha256) fail("the Loom manifest sha256 does not match the config");
  const raw = JSON.parse(text) as { preset?: unknown; files?: unknown };
  if (typeof raw.preset !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(raw.preset)) fail("the Loom manifest needs a preset");
  if (!Array.isArray(raw.files) || raw.files.length === 0 || raw.files.length > 200) fail("the Loom manifest must hold 1–200 files");
  const seen = new Set<string>();
  const files = raw.files.map((entry: unknown): LoomManifestFile => {
    const f = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const { path, bytes, sha256 } = f;
    if (typeof path !== "string" || !FILE.test(path) || path.split("/").includes("..") || posix.normalize(path) !== path || path.endsWith("/") || seen.has(path)) {
      fail("the Loom manifest has an unsafe or repeated path");
    }
    seen.add(path);
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1) fail(`the Loom manifest has no size for ${path}`);
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) fail(`the Loom manifest has no sha256 for ${path}`);
    return { path, bytes, sha256 };
  });
  for (const needed of ["bin/loom-serve", "package/model.json"]) if (!seen.has(needed)) fail(`the Loom manifest lacks ${needed}`);
  return { preset: raw.preset, files };
}

/**
 * Stat fingerprint of the whole staged tree, or null when it holds anything but directories and
 * regular files. Compared around hashing and again right before spawn.
 */
export function snapshotLoomTree(root: string): string | null {
  const rows: string[] = [];
  const walk = (dir: string, rel: string): boolean => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const path = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(full, { bigint: true });
      if (st.isDirectory()) {
        if (!walk(full, path)) return false;
      } else if (st.isFile()) {
        rows.push(`${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
      } else {
        return false;
      }
    }
    return true;
  };
  try {
    return lstatSync(root).isDirectory() && walk(root, "") ? JSON.stringify(rows) : null;
  } catch {
    return null;
  }
}

async function sha256NoFollow(path: string): Promise<string> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream("", { fd, autoClose: false, start: 0 })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** Prove that <root> holds exactly the manifest's files, byte for byte. */
export async function verifyLoomTree(root: string, manifest: LoomManifest): Promise<{ problem: string | null; snapshot: string | null }> {
  const bad = (detail: string): { problem: string; snapshot: null } => ({ problem: `${LOOM_PROBLEM_PREFIX}${detail}`, snapshot: null });
  const before = snapshotLoomTree(root);
  if (before === null) return bad("is missing, unreadable or holds something other than regular files");
  const present = (JSON.parse(before) as string[]).map((row) => row.slice(0, row.indexOf(":")));
  const pinned = new Set(manifest.files.map((f) => f.path));
  const extra = present.find((path) => !pinned.has(path));
  if (extra !== undefined) return bad("holds a file the manifest does not pin");
  for (const file of manifest.files) {
    if (!present.includes(file.path)) return bad(`lacks ${file.path}`);
    try {
      if ((await sha256NoFollow(join(root, file.path))) !== file.sha256) return bad(`has the wrong sha256 for ${file.path}`);
    } catch {
      return bad(`has an unreadable ${file.path}`);
    }
  }
  if (snapshotLoomTree(root) !== before) return bad("changed during verification");
  return { problem: null, snapshot: before };
}

/**
 * The deployment document for one arm. No prefix, session or checkpoint cache unless the arm asks
 * for them: the suite repeats the same prompt by default, and a cached prefix would report a
 * prefill that never ran.
 */
export function loomDeployment(root: string, preset: string, model: string, arm: LoomArm): Record<string, unknown> {
  return {
    name: model,
    model: { path: `${root}/package/model.json`, preset },
    definition: {
      kind: "text",
      rows: arm.rows,
      context_capacity: arm.contextCapacity,
      draft_depth: arm.draftDepth,
      ...(arm.prefillCapacity === undefined ? {} : { prefill_capacity: arm.prefillCapacity }),
      ...(arm.prefixCacheCapacity === undefined ? {} : { prefix_cache_capacity: arm.prefixCacheCapacity }),
      ...(arm.promptCache ? {} : { prefix_cache_capacity: 0, session_cache_capacity: 0, checkpoint_capacity: 0 }),
    },
  };
}

export function loomArgv(loom: LoomConfig, deploymentPath: string, socketPath: string): string[] {
  return [
    `${loom.root}/bin/loom-serve`,
    `--device=${LOOM_DEVICE}`,
    `--memory_bytes=${loom.memoryGiB}gib`,
    "--model_capacity=1",
    `--listen=unix:${socketPath}`,
    `--model=${deploymentPath}`,
  ];
}

export function socketPathProblem(path: string): string | null {
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH_BYTES ? null : "the Loom socket path is too long";
}

/** loom-serve keeps running after a failed model load, so /health alone would wait out the timeout. */
export function loomLoadFailure(statusText: string): string | null {
  try {
    const parsed = JSON.parse(statusText) as { data?: Array<{ loom?: { registration?: unknown; error?: { message?: unknown } } }> };
    const failed = parsed.data?.find((m) => m.loom?.registration === "failed");
    if (failed === undefined) return null;
    const message = failed.loom?.error?.message;
    return typeof message === "string" ? message.slice(0, 4000) : "no reason given";
  } catch {
    return null;
  }
}

export interface LoomResidencyDiagnostic {
  /** Whether `/v1/status` or suite/toolcall evidence reported mid-run residency loss. */
  residencyDropped: boolean;
  /** Count of `loom_route_error` / "model residency is waiting for capacity" responses observed. */
  routeErrorCount: number;
  /** Sanitized single-line diagnostic summary (no host paths or prompts), or null when clean. */
  summary: string | null;
}

const LOOM_SAFE_STATE = /^[a-z0-9_-]{1,32}$/i;
const LOOM_LOSS_STATE_RE = /^(?:waiting[_ ]for[_ ]capacity|dropped|evicted|unloaded)$/i;
const LOOM_RESIDENCY_LOSS_VALUE_RE = /(?:drop|evict|unload|wait)/i;
const LOOM_ROUTE_ERROR_RE = /loom_route_error/gi;
const LOOM_WAITING_CAPACITY_RE = /model residency is waiting for capacity/gi;

/** One line of loom-status.jsonl: what the engine said about itself, and how long it took to answer. */
export function loomStatusLine(at: string, milliseconds: number, statusText: string | null, phase?: string): string {
  let model: unknown = null;
  try {
    const { registration, error, status } = (JSON.parse(statusText ?? "") as { data: Array<{ loom: Record<string, unknown> }> }).data[0]!.loom;
    model = { registration, error, status };
  } catch { /* no answer, or not a status document */ }
  return `${JSON.stringify({ at, milliseconds, answered: statusText !== null, ...(phase === undefined ? {} : { phase }), model })}\n`;
}

/** Take one best-effort `/v1/status` snapshot (bounded timeout) and append it to `loom-status.jsonl`. */
export async function recordLoomStatusSnapshot(
  socketPath: string,
  statusLogPath: string,
  timeoutMs = 2_000,
  phase?: "final",
): Promise<string | null> {
  const asked = Date.now();
  const text = await socketGet(socketPath, "/v1/status", timeoutMs);
  try {
    appendFileSync(statusLogPath, loomStatusLine(new Date(asked).toISOString(), Date.now() - asked, text, phase), { mode: 0o600 });
  } catch { /* best-effort diagnostic capture */ }
  return text;
}

/** Summarize mid-run residency loss or `loom_route_error` responses without leaking raw paths or prompts. */
export function detectLoomResidencyIssue(
  finalStatusText: string | null,
  evidenceTexts: readonly string[],
  wasReady = true,
): LoomResidencyDiagnostic {
  if (!wasReady) {
    return { residencyDropped: false, routeErrorCount: 0, summary: null };
  }
  let residencyState: string | null = null;
  if (finalStatusText !== null) {
    try {
      const model = (JSON.parse(finalStatusText) as { data?: Array<{ loom?: { registration?: unknown; error?: { message?: unknown }; status?: Record<string, unknown> } }> }).data?.[0]?.loom;
      if (model !== undefined) {
        const reg = typeof model.registration === "string" && LOOM_SAFE_STATE.test(model.registration) ? model.registration : null;
        const errMsg = typeof model.error?.message === "string" ? model.error.message : null;
        const status = model.status;
        if (reg !== null && reg !== "ready") {
          residencyState = `registration=${reg}`;
        } else if (errMsg !== null && /residency|capacity/i.test(errMsg)) {
          residencyState = "status error mentions residency/capacity";
        } else if (status !== undefined && status !== null && typeof status === "object") {
          if (status["resident"] === false) {
            residencyState = "status.resident=false";
          } else if (typeof status["residency"] === "string" && LOOM_RESIDENCY_LOSS_VALUE_RE.test(status["residency"])) {
            residencyState = LOOM_SAFE_STATE.test(status["residency"]) ? `status=${status["residency"]}` : "status reports residency loss";
          } else {
            for (const key of ["phase", "state"] as const) {
              const value = status[key];
              if (typeof value === "string" && LOOM_LOSS_STATE_RE.test(value)) {
                residencyState = `status=${value}`;
                break;
              }
            }
          }
        }
      }
    } catch { /* non-JSON status text ignored */ }
  }
  let routeErrorCount = 0;
  for (const text of evidenceTexts) {
    const routeErrors = text.match(LOOM_ROUTE_ERROR_RE)?.length ?? 0;
    const waiting = text.match(LOOM_WAITING_CAPACITY_RE)?.length ?? 0;
    // One HTTP 503 JSON body contains both fields; count per response rather than double-counting.
    routeErrorCount += Math.max(routeErrors, waiting);
  }
  const residencyDropped = residencyState !== null || routeErrorCount > 0;
  if (!residencyDropped) {
    return { residencyDropped: false, routeErrorCount: 0, summary: null };
  }
  const parts: string[] = [];
  if (residencyState !== null) parts.push(residencyState);
  if (routeErrorCount > 0) parts.push(`${routeErrorCount} loom_route_error/waiting-for-capacity occurrence${routeErrorCount === 1 ? "" : "s"}`);
  return {
    residencyDropped: true,
    routeErrorCount,
    summary: `residency loss detected (${parts.join("; ")})`,
  };
}

/** GET over the arm's UNIX socket with a hard total deadline; null while the server is not listening yet. */
export function socketGet(socketPath: string, path: string, timeoutMs = 5_000): Promise<string | null> {
  return new Promise((done) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      done(value);
    };
    const req = request({ socketPath, path, method: "GET", timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
      res.on("error", () => finish(null));
    });
    const deadline = setTimeout(() => {
      req.destroy(new Error("timeout"));
      finish(null);
    }, timeoutMs);
    deadline.unref?.();
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

/** How many requests the engine itself counts, running and queued; null without an answer. */
async function engineLoad(socketPath: string): Promise<number | null> {
  try {
    const { status } = (JSON.parse((await socketGet(socketPath, "/v1/status", 2_000)) ?? "") as { data: Array<{ loom: { status: Record<string, unknown> } }> }).data[0]!.loom;
    const load = Number(status["active_requests"]) + Number(status["queued_requests"]);
    return Number.isInteger(load) ? load : null;
  } catch {
    return null;
  }
}

/**
 * Loopback relay to the arm's socket. Everything except the two test routes is refused. As in
 * deploy/loom-server.py, at most `rows` chat requests are in the engine at once and the rest wait
 * here in order; one whose client left counts until the engine has let go of it.
 */
export function startLoomRelay(port: number, socketPath: string, rows: number): Promise<Server> {
  /** When each request in the engine got its place. */
  const inside = new Map<object, number>();
  const waiting: Array<() => void> = [];
  let leaving = 0;
  let heldSince = 0;
  const givePlaces = (): void => {
    while (waiting.length > 0 && inside.size < rows && heldSince === 0) {
      const start = waiting.shift()!;
      inside.set(start, Date.now());
      start();
    }
  };
  // The same rule and times as leave_when_settled in deploy/loom-server.py.
  const leaveWhenSettled = async (start: () => void): Promise<void> => {
    const began = Date.now();
    let holdAt = began + 2_000;
    leaving += 1;
    while (server.listening) {
      const asked = Date.now();
      const load = await engineLoad(socketPath);
      const recent = [...inside.values()].filter((since) => since > asked - 1_000).length;
      if (Date.now() - began >= 120_000 || (load !== null && load + recent < inside.size)) break;
      if (heldSince > 0 && asked > heldSince + 1_000) heldSince = 0;
      else if (heldSince === 0 && asked >= holdAt) {
        heldSince = Date.now();
        holdAt = asked + 10_000;
      }
      givePlaces();
      await new Promise((done) => setTimeout(done, 50));
    }
    leaving -= 1;
    if (leaving === 0) heldSince = 0;
    inside.delete(start);
    givePlaces();
  };
  const server = createServer((req, res) => {
    const refuse = (status: number): void => {
      res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end("{}");
    };
    const chat = req.method === "POST" && req.url === "/v1/chat/completions";
    if (!chat && !(req.method === "GET" && req.url === "/health")) return refuse(404);
    const headers: Record<string, string> = { host: "localhost" };
    for (const name of ["content-type", "accept"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const forward = (body: Buffer | null, ended: (complete: boolean) => void): void => {
      let complete = false;
      if (body !== null) headers["content-length"] = String(body.length);
      const upstream = request({ socketPath, path: req.url, method: req.method, headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, { "content-type": answer.headers["content-type"] ?? "application/json" });
        res.flushHeaders();
        answer.on("error", () => res.destroy());
        answer.on("end", () => { complete = answer.complete; });
        answer.pipe(res);
      });
      upstream.on("error", () => { if (res.headersSent) res.destroy(); else refuse(503); });
      upstream.on("close", () => ended(complete));
      // A client that gives up (deadline, stop rule) must also end the generation upstream.
      res.on("close", () => upstream.destroy());
      upstream.end(body ?? undefined);
    };
    if (!chat) return forward(null, () => {});
    // Read before it waits, so that a client that leaves is noticed also behind a large body.
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_RELAY_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_RELAY_BODY_BYTES) return refuse(413);
      if (res.destroyed) return;
      const start = (): void => forward(Buffer.concat(chunks), (complete) => { if (complete) { inside.delete(start); givePlaces(); } else void leaveWhenSettled(start); });
      waiting.push(start);
      givePlaces();
      res.on("close", () => { const i = waiting.indexOf(start); if (i >= 0) waiting.splice(i, 1); });
    });
  });
  return new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); done(server); });
  });
}

export function stopLoomRelay(server: Server): Promise<void> {
  return new Promise((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}
