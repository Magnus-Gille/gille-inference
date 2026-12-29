/**
 * Grant-only models and model attestations (INFER-574).
 *
 * A grant-only model is served by llama-swap like any other, but the gateway treats it as absent
 * for every key that does not name it in its own model allow-list: it is not listed, not picked
 * when a request names no model, not chosen by delegation, and a request that names it is refused
 * with model_not_allowed. The first use is a Qwen4 build pinned for one project's experiments
 * (agent-swarm), which must not become a customer model by being added to the roster.
 *
 * An attestation is the record the roster procedure (scripts/roster-change.ts, INFER-607) writes,
 * root-owned, after a verified change: GGUF file name and sha256, runtime commit and spec hash.
 * The gateway publishes it next to a grant-only model's id in GET /v1/models, which only keys
 * granted that model see, so the granted caller can pin a build without seeing host paths. Other
 * models publish no release metadata. It never contains a path; anything malformed, or any file
 * that is not root-only, is not published.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/** Models a request without an explicit grant must never reach (decision, embedding and grant-only). */
export function autoExcludedModels(cfg: { systemOneModels: readonly string[]; grantOnlyModels?: readonly string[] }): string[] {
  return [...cfg.systemOneModels, ...(cfg.grantOnlyModels ?? [])];
}

/** True when `model` is grant-only and the key's own allow-list does not name it. */
export function grantOnlyDenied(model: string | null, grantOnlyModels: readonly string[] | undefined, modelAllowList: readonly string[]): boolean {
  return model !== null && (grantOnlyModels ?? []).includes(model) && !modelAllowList.includes(model);
}

export interface PublishedAttestation {
  gguf_file: string;
  gguf_sha256: string;
  runtime_commit: string;
  spec_sha256: string;
  attested_at: string;
}

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.gguf$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;

/** Strict parse of one attestation file; null for anything that is not exactly the schema. */
export function parseAttestation(text: string, modelId: string): PublishedAttestation | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r["schema"] !== 1 || r["model"] !== modelId) return null;
  const { ggufFile, ggufSha256, runtimeCommit, specSha256, attestedAt } = r;
  if (typeof ggufFile !== "string" || !FILE.test(ggufFile)) return null;
  if (typeof ggufSha256 !== "string" || !HEX64.test(ggufSha256)) return null;
  if (typeof runtimeCommit !== "string" || !HEX40.test(runtimeCommit)) return null;
  if (typeof specSha256 !== "string" || !HEX64.test(specSha256)) return null;
  if (typeof attestedAt !== "string" || !Number.isFinite(Date.parse(attestedAt))) return null;
  return { gguf_file: ggufFile, gguf_sha256: ggufSha256, runtime_commit: runtimeCommit, spec_sha256: specSha256, attested_at: attestedAt };
}

const CACHE_TTL_MS = 30_000;
const MAX_ATTESTATION_BYTES = 4096;
const cache = new Map<string, { at: number; stamp: string; value: PublishedAttestation | null }>();

/** Identity of the file now (inode, mtime, size), or "missing": a replaced file is re-read at once. */
export function fileStamp(dir: string, file: string): string {
  try {
    const st = lstatSync(join(dir, file));
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

/**
 * Read an attestation only when both the directory and the file are owned by `ownerUid` (root in
 * production; tests pass their own uid), not writable by
 * group or others, the file is a regular file (no symlink is followed) and at most 4 KiB.
 * Anything else reads as absent: a file that someone other than root could have written is not
 * an attestation.
 */
export function readRootOwnedFile(dir: string, file: string, ownerUid = 0): string {
  const d = statSync(dir);
  if (!d.isDirectory() || d.uid !== ownerUid || (d.mode & 0o022) !== 0) throw new Error("attestation directory is not root-only");
  const fd = openSync(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== ownerUid || (st.mode & 0o022) !== 0 || st.size > MAX_ATTESTATION_BYTES) {
      throw new Error("attestation file is not a small root-only file");
    }
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * The attestation for `modelId` from `dir`; null when absent, unsafe or invalid. Cached for up to
 * 30 s, but only while the file's identity is unchanged: a roster change that replaces or removes
 * it is visible on the next request (Codex r1 on INFER-574).
 */
export function readAttestation(
  dir: string,
  modelId: string,
  now: () => number = Date.now,
  read: (dir: string, file: string) => string = readRootOwnedFile,
  stamp: (dir: string, file: string) => string = fileStamp,
): PublishedAttestation | null {
  if (dir === "" || !MODEL_ID.test(modelId)) return null;
  const key = `${dir}\0${modelId}`;
  const current = stamp(dir, `${modelId}.json`);
  const hit = cache.get(key);
  if (hit !== undefined && hit.stamp === current && now() - hit.at < CACHE_TTL_MS) return hit.value;
  let value: PublishedAttestation | null = null;
  try {
    value = parseAttestation(read(dir, `${modelId}.json`), modelId);
  } catch {
    value = null;
  }
  cache.set(key, { at: now(), stamp: current, value });
  return value;
}

/**
 * The sha256 of the Loom package manifest that the roster procedure attested for `modelId` (INFER-701);
 * null when there is no such attestation or it is unsafe or invalid. The roster procedure removes the
 * file before it changes the entry, so the value always describes what is served. Not cached.
 */
export function readAttestedManifest(dir: string, modelId: string, ownerUid = 0): string | null {
  if (dir === "" || !MODEL_ID.test(modelId)) return null;
  try {
    const raw = JSON.parse(readRootOwnedFile(dir, `${modelId}.json`, ownerUid)) as Record<string, unknown> | null;
    const digest = raw?.["runtimeManifestSha256"];
    return raw?.["schema"] === 1 && raw["model"] === modelId && typeof digest === "string" && HEX64.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

export function clearAttestationCacheForTests(): void {
  cache.clear();
}
