/**
 * CPU eval lane (INFER-597).
 *
 * Small System One decision models that other projects evaluate in bulk (first user: drone-lab's
 * Josev-2B and Laya) run on the CPU in their own loopback sidecars (`gille-eval-cpu@<id>.service`,
 * `-ngl 0`, no GPU device, capped memory), not in llama-swap. So a request to them never restarts
 * llama-swap, never changes GPU residency and never takes the serial GPU admission slot; the
 * INFER-563 exclusive-window rule for llama-swap changes does not apply to them.
 *
 * The gateway still owns everything a caller sees: the key must be granted the model explicitly
 * (System One grant or model allow-list; an open guest key never reaches it), quota and credits
 * are metered as for any decision model, the lane has its own small concurrency cap, the
 * maintenance fence of the main controller applies unchanged, and a request is refused with a
 * clear 503 when the host has too little free memory. Each response names the model and, when
 * its root-owned attestation is present, the GGUF sha256 and runtime commit it was served by.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** One CPU eval model: its gateway id and the loopback OpenAI-style `/v1` base of its sidecar. */
export interface EvalCpuModel {
  id: string;
  baseUrl: string;
}

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

function parseLoopbackV1(raw: string, id: string): string {
  const message = `HOMESERVER_EVAL_CPU_MODELS: '${id}' needs an explicit loopback URL http://127.0.0.1:<port>/v1.`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(message);
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port ||
      parsed.pathname !== "/v1" || parsed.username || parsed.password || parsed.search || parsed.hash ||
      raw !== `${parsed.origin}/v1`) {
    throw new Error(message);
  }
  return raw;
}

/**
 * Parse `HOMESERVER_EVAL_CPU_MODELS="id=http://127.0.0.1:8111/v1,id2=http://127.0.0.1:8112/v1"`.
 * Fails startup on a malformed entry, a duplicate id or port, or an id that the GPU roster's
 * decision-model list (`reserved`) already serves: one id has exactly one backend.
 */
export function parseEvalCpuModels(raw: string | undefined, reserved: readonly string[]): EvalCpuModel[] {
  if (raw === undefined || raw.trim() === "") return [];
  const models: EvalCpuModel[] = [];
  const ids = new Set<string>();
  const ports = new Set<string>();
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf("=");
    if (eq <= 0) throw new Error("HOMESERVER_EVAL_CPU_MODELS entries must be id=http://127.0.0.1:<port>/v1.");
    const id = entry.slice(0, eq).trim();
    if (!MODEL_ID.test(id)) throw new Error(`HOMESERVER_EVAL_CPU_MODELS: invalid model id '${id}'.`);
    if (ids.has(id)) throw new Error(`HOMESERVER_EVAL_CPU_MODELS: duplicate model id '${id}'.`);
    if (reserved.includes(id)) {
      throw new Error(`HOMESERVER_EVAL_CPU_MODELS: '${id}' is already a GPU decision model; an id has one backend.`);
    }
    const baseUrl = parseLoopbackV1(entry.slice(eq + 1).trim(), id);
    const port = new URL(baseUrl).port;
    if (ports.has(port)) throw new Error(`HOMESERVER_EVAL_CPU_MODELS: port ${port} is used twice.`);
    ids.add(id);
    ports.add(port);
    models.push({ id, baseUrl });
  }
  return models;
}

const KEY = /^[0-9a-f]{64}$/;

/**
 * The bearer key the gateway presents to `model`'s sidecar (INFER-597): one line of 64 hex
 * characters in `<dir>/<id>.key`, written by install.sh as root:<gateway group> 0640. null when it
 * is missing, unreadable or malformed; the caller then refuses without dispatching (fail closed).
 */
export function readEvalCpuKey(dir: string, model: string,
  read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | null {
  if (dir === "" || !MODEL_ID.test(model)) return null;
  try {
    const key = read(join(dir, `${model}.key`)).trim();
    return KEY.test(key) ? key : null;
  } catch {
    return null;
  }
}

/** The sidecar base for `model`, or null when it is not a CPU eval model. */
export function evalCpuBaseUrl(models: readonly EvalCpuModel[], model: string): string | null {
  return models.find((m) => m.id === model)?.baseUrl ?? null;
}

/** Positive integer env setting with a default; anything else aborts startup. */
export function parsePositiveInt(name: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer from 1 to ${max}.`);
  }
  return value;
}

/**
 * Free-memory floor for the lane: refuse (503 m5_memory_busy) when usable MemAvailable
 * (MemAvailable minus free CMA pages) is below `minAvailableBytes`. The sidecars are small and
 * capped by their own MemoryMax, so this is a guard against adding load to a host that a GPU
 * model or a batch job already fills, not a budget. Unknown memory refuses too (fail closed).
 */
export function evalCpuMemoryRefusal(
  snapshot: { memAvailableBytes: number; cmaFreeBytes: number | null } | null,
  minAvailableBytes: number,
): boolean {
  if (snapshot === null) return true;
  const usable = Math.max(0, snapshot.memAvailableBytes - (snapshot.cmaFreeBytes ?? 0));
  return usable < minAvailableBytes;
}

/** Response headers that name the serving build; only fields from a valid attestation. */
export function evalCpuIdentityHeaders(
  model: string,
  attestation: { gguf_sha256: string; runtime_commit: string } | null,
): Record<string, string> {
  return {
    "x-gille-model": model,
    ...(attestation === null ? {} : {
      "x-gille-model-sha256": attestation.gguf_sha256,
      "x-gille-runtime-commit": attestation.runtime_commit,
    }),
  };
}
