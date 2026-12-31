/**
 * CPU eval lane (INFER-597).
 *
 * Small System One decision models that other projects evaluate in bulk (first user: drone-lab's
 * Josev-2B and Laya) run on the CPU in their own sidecars (`gille-eval-cpu@<id>.service`, `-ngl 0`,
 * no GPU device, capped memory, a UNIX socket only the gateway can reach), not in llama-swap. A
 * request to them never restarts llama-swap, never changes GPU residency and never takes the
 * serial GPU admission slot. Loading a sidecar's model is still an owner step inside the exclusive
 * maintenance window (deploy/eval-cpu/install.sh) or happens at boot before the gateway starts, and a crashed sidecar is not restarted by itself.
 *
 * The gateway still owns everything a caller sees: the key must name the model in its allow-list
 * (an open guest key never reaches it; owner keys follow the decision-model rules), quota and credits
 * are metered as for any decision model, the lane has its own small concurrency cap, the
 * maintenance fence of the main controller applies unchanged, and a request is refused with a
 * clear 503 when the host has too little free memory. Each response names the model and, when
 * its root-owned attestation is present, the GGUF sha256 and runtime commit it was served by.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One CPU eval model: its gateway id and the UNIX socket its sidecar serves on. */
export interface EvalCpuModel {
  id: string;
  socketPath: string;
}

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const KEY = /^[0-9a-f]{64}$/;
const EVAL_ID = /^[a-z0-9][a-z0-9-]{0,15}$/;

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

/**
 * Parse `HOMESERVER_EVAL_CPU_MODELS="josev-2b,laya"`. Each sidecar serves on
 * `<socketDir>/<id>/llama.sock`, a directory only its own unit can write and only root and the
 * gateway's group can enter, so no other local process can reach it or stand in for it.
 * Fails startup on a malformed or duplicate id, or one that another surface already owns
 * (`reserved`: GPU decision models, known decision ids, embedding and grant-only ids).
 */
export function parseEvalCpuModels(raw: string | undefined, reserved: readonly string[],
  socketDir = "/run/gille-eval-cpu"): EvalCpuModel[] {
  if (raw === undefined || raw.trim() === "") return [];
  if (!/^\/[A-Za-z0-9._/-]+$/.test(socketDir) || socketDir.includes("..")) {
    throw new Error("HOMESERVER_EVAL_CPU_SOCKET_DIR must be an absolute path.");
  }
  const models: EvalCpuModel[] = [];
  for (const id of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    // The id also names the sidecar's systemd dynamic user (gille-eval-cpu-<id>, at most 31 chars).
    if (!EVAL_ID.test(id)) throw new Error(`HOMESERVER_EVAL_CPU_MODELS: invalid model id '${id}' (a-z, 0-9, '-', at most 16).`);
    if (models.some((m) => m.id === id)) throw new Error(`HOMESERVER_EVAL_CPU_MODELS: duplicate model id '${id}'.`);
    if (reserved.includes(id)) {
      throw new Error(`HOMESERVER_EVAL_CPU_MODELS: '${id}' is already served by another surface; an id has one backend.`);
    }
    models.push({ id, socketPath: join(socketDir, id, "llama.sock") });
  }
  return models;
}

/** The sidecar socket for `model`, or null when it is not a CPU eval model. */
export function evalCpuSocketPath(models: readonly EvalCpuModel[], model: string): string | null {
  return models.find((m) => m.id === model)?.socketPath ?? null;
}

/** Log error class for a call to a stopped sidecar; it does not count as a model failure. */
export const EVAL_CPU_STOPPED = "eval_cpu_stopped";

/**
 * Whether a sidecar is up (INFER-803). systemd removes its socket directory when the unit stops, so
 * the socket's presence is enough; it says nothing about whether the model has finished loading.
 */
export function evalCpuRunning(socketPath: string): boolean {
  return existsSync(socketPath);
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
