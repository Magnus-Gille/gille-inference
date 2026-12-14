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
 * The gateway publishes it next to the model id in GET /v1/models so a caller can pin a build
 * without seeing host paths. It never contains a path; anything malformed is not published.
 */
import { readFileSync } from "node:fs";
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
const cache = new Map<string, { at: number; value: PublishedAttestation | null }>();

/** The attestation for `modelId` from `dir`, cached for 30 s; null when absent or invalid. */
export function readAttestation(
  dir: string,
  modelId: string,
  now: () => number = Date.now,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): PublishedAttestation | null {
  if (dir === "" || !MODEL_ID.test(modelId)) return null;
  const key = `${dir}\0${modelId}`;
  const hit = cache.get(key);
  if (hit !== undefined && now() - hit.at < CACHE_TTL_MS) return hit.value;
  let value: PublishedAttestation | null = null;
  try {
    value = parseAttestation(read(join(dir, `${modelId}.json`)), modelId);
  } catch {
    value = null;
  }
  cache.set(key, { at: now(), value });
  return value;
}

export function clearAttestationCacheForTests(): void {
  cache.clear();
}
