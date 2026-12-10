import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, rm, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { M5_CLIENT_VERSION, M5ClientError, redactText } from "./m5-client.mjs";

export const RENDER_PROFILE = "krutrok-render";
const ROOT = "/v1/krutrok/render-jobs";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_SPEC = 256 * 1024;
const MAX_PATCH = 64 * 1024 * 1024;
const STATES = new Set(["accepted", "queued", "waiting", "preparing", "running", "packaging",
  "done", "failed", "cancelled", "rejected"]);
const MEDIA = Object.freeze({
  submit: ["application/json", 256 * 1024],
  status: ["application/json", 256 * 1024],
  cancel: ["application/json", 256 * 1024],
  log: ["text/plain", 16 * 1024 * 1024],
  result: ["application/x-tar", 1024 * 1024 * 1024],
});

export function parseRenderArgs(args, profile) {
  if (profile !== RENDER_PROFILE) {
    throw new M5ClientError("invalid_args", "Render commands require the dedicated --profile krutrok-render.");
  }
  const [operation, id, first, second] = args;
  if (!Object.hasOwn(MEDIA, operation)) {
    throw new M5ClientError("invalid_args", "Render requires submit, status, log, cancel or result.");
  }
  if (typeof id !== "string" || id.length !== 36 || !UUID.test(id)) {
    throw new M5ClientError("invalid_args", "Render requires a lowercase UUIDv4 job ID.");
  }
  const sizes = operation === "submit" ? [3, 4] : operation === "result" ? [3] : [2];
  if (!sizes.includes(args.length) || args.slice(2).some((path) => !path || path.startsWith("-"))) {
    throw new M5ClientError("invalid_args", "Usage: render submit <id> <spec.json> [patch], render result <id> <archive.tar>, or render status|log|cancel <id>.");
  }
  return { operation, id, first, second };
}

async function readFileBounded(path, limit) {
  const invalid = () => new M5ClientError("render_bad_input_file", "Render input must be a readable regular file within the size limit.");
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw invalid();
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw invalid();
    return bytes.subarray(0, offset);
  } catch {
    throw invalid();
  } finally {
    await file?.close().catch(() => {});
  }
}

async function bundle(id, first, second) {
  const spec = await readFileBounded(first, MAX_SPEC);
  let document;
  try { document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(spec)); } catch {
    throw new M5ClientError("render_bad_spec", "Render spec must be a UTF-8 JSON object.");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new M5ClientError("render_bad_spec", "Render spec must be a UTF-8 JSON object.");
  }
  const patch = second === undefined ? Buffer.alloc(0) : await readFileBounded(second, MAX_PATCH);
  const header = Buffer.alloc(52);
  header.write(`${id}KRUTROK1`, 0, "ascii");
  header.writeUInt32BE(spec.length, 44);
  header.writeUInt32BE(patch.length, 48);
  const buffers = patch.length ? [header, spec, patch] : [header, spec];
  let index = 0;
  // A non-replayable stream keeps a transport retry from issuing a second POST.
  const body = new ReadableStream({ pull(controller) {
    if (index === buffers.length) controller.close();
    else controller.enqueue(buffers[index++]);
  } });
  return { body, length: header.length + spec.length + patch.length };
}

function badResponse(message = "The gateway returned an invalid render response.") {
  return new M5ClientError("render_invalid_response", message);
}

function renderStatus(value, token) {
  if (!STATES.has(value.state)) throw badResponse();
  const status = { id: value.id, state: value.state };
  for (const field of ["detail", "commit", "updated"]) {
    if (!Object.hasOwn(value, field)) continue;
    const text = value[field];
    if (text !== null && typeof text !== "string") throw badResponse();
    status[field] = text === null ? null : redactText(text, [token]);
  }
  if (Object.hasOwn(value, "result_bytes")) {
    const size = value.result_bytes;
    if (size !== null && (!Number.isSafeInteger(size) || size < 0 || size > MEDIA.result[1])) throw badResponse();
    status.result_bytes = size;
  }
  if (Object.hasOwn(value, "steps")) {
    if (!Array.isArray(value.steps)) throw badResponse();
    status.steps = value.steps.map((step) => {
      if (!step || typeof step.tool !== "string" || !Number.isInteger(step.exit) || !Number.isInteger(step.seconds)) {
        throw badResponse();
      }
      return { tool: redactText(step.tool, [token]), exit: step.exit, seconds: step.seconds };
    });
  }
  return status;
}

function responseLength(response, operation) {
  const [media, limit] = MEDIA[operation];
  const length = response.headers.get("content-length");
  const size = Number(length);
  if (!/^(0|[1-9][0-9]*)$/.test(length ?? "") || !Number.isSafeInteger(size) || size > limit ||
      response.headers.get("content-type") !== media || response.headers.has("content-encoding")) {
    throw badResponse();
  }
  return size;
}

async function consumeBytes(body, expected, write) {
  let total = 0;
  if (body) {
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > expected) throw badResponse("Render response exceeds its declared length.");
      await write(chunk);
    }
  }
  if (total !== expected) throw badResponse("Render response is shorter than its declared length.");
}

async function ensureNewResult(path) {
  const exists = await lstat(path).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw new M5ClientError("render_result_path", "Could not check the local render result path.");
  });
  if (exists) throw new M5ClientError("render_result_exists", "The local render result path already exists.");
}

async function saveResult(response, size, path) {
  const expected = /^sha-256=:([A-Za-z0-9+/]{43}=):$/.exec(response.headers.get("content-digest") ?? "")?.[1];
  if (!size || !expected) throw badResponse("Render result has no valid SHA-256 digest or is empty.");
  const directory = await mkdtemp(join(dirname(path), ".krutrok-result-")).catch(() => {
    throw new M5ClientError("render_result_path", "Could not create a private temporary result directory.");
  });
  const temp = join(directory, "result");
  const hash = createHash("sha256");
  try {
    const file = await open(temp, "wx", 0o600);
    let digest;
    try {
      await consumeBytes(response.body, size, async (chunk) => {
        hash.update(chunk);
        await file.writeFile(chunk);
      });
      digest = hash.digest();
      if (digest.toString("base64") !== expected) throw badResponse("Render result digest does not match.");
      await file.sync();
    } finally {
      await file.close();
    }
    // Link publishes the verified artifact atomically and refuses an existing path, including a symlink.
    await link(temp, path);
    return { bytes: size, sha256: digest.toString("hex") };
  } finally {
    await rm(temp, { force: true });
    await rmdir(directory);
  }
}

export async function renderCommand({ args, origin, credentialStore, fetchImpl }) {
  const { operation, id, first, second } = args;
  const upload = operation === "submit" ? await bundle(id, first, second) : null;
  const path = operation === "result" ? resolve(first) : null;
  if (path) await ensureNewResult(path);
  const remediation = "Have the owner check the reserved service credential in the platform store for krutrok-render.";
  let token;
  try { token = await credentialStore.resolve(RENDER_PROFILE); } catch {
    throw new M5ClientError("render_credential_unavailable", "The render profile credential could not be resolved.", { remediation });
  }
  if (typeof token !== "string" || token.length === 0) {
    throw new M5ClientError("render_credential_unavailable", "The render profile credential is empty.", { remediation });
  }
  const suffix = operation === "submit" ? "" : `/${id}${operation === "status" ? "" : `/${operation}`}`;
  const mutates = operation === "submit" || operation === "cancel";
  // An empty stream provides cancel's required zero bytes and still prevents 421 replay.
  const body = upload?.body ?? (mutates ? new ReadableStream({ start(stream) { stream.close(); } }) : null);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), operation === "result" ? 310_000 : 70_000);
  let response;
  try {
    response = await fetchImpl(`${origin}${ROOT}${suffix}`, {
      method: mutates ? "POST" : "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        accept: MEDIA[operation][0],
        "accept-encoding": "identity",
        "user-agent": `m5-cli/${M5_CLIENT_VERSION}`,
        ...(upload ? { "content-type": "application/octet-stream" } : {}),
        ...(mutates ? { "content-length": String(upload?.length ?? 0) } : {}),
      },
      ...(body ? { body, duplex: "half" } : {}),
      signal: controller.signal,
    });
    if (response.status !== 200 && !(upload && response.status === 202)) {
      if (response.status === 401 || response.status === 403) {
        throw new M5ClientError("render_credential_rejected", "The gateway rejected the render profile credential.",
          { httpStatus: response.status, remediation });
      }
      throw new M5ClientError("render_http_error", `Render ${operation} was not accepted. Job ID: ${id}.`, { httpStatus: response.status });
    }
    const size = responseLength(response, operation);
    if (path) return { id, ...await saveResult(response, size, path) };
    const chunks = [];
    await consumeBytes(response.body, size, (chunk) => { chunks.push(chunk); });
    const raw = Buffer.concat(chunks).toString("utf8");
    if (operation === "log") return { id, log: redactText(raw, [token]) };
    let value;
    try { value = JSON.parse(raw); } catch { throw badResponse(); }
    if (!value || value.id !== id) throw badResponse();
    return operation === "status" ? renderStatus(value, token) : { id };
  } catch (error) {
    if (mutates && !(error instanceof M5ClientError && error.httpStatus >= 400 && error.httpStatus < 500)) {
      throw new M5ClientError("render_outcome_unknown", `Render ${operation} outcome is unknown. Check status with job ID ${id}.`,
        { httpStatus: response?.status });
    }
    if (error instanceof M5ClientError) throw error;
    throw new M5ClientError("render_transfer_failed", `Render ${operation} could not finish. Job ID: ${id}.`);
  } finally {
    clearTimeout(timer);
    await response?.body?.cancel().catch(() => {});
  }
}
