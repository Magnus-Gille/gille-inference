/**
 * Models that stay loaded together, and the resident lane (INFER-746).
 *
 * llama-swap can keep several models loaded when its config has a `matrix` of allowed combinations.
 * The gateway has to know the same combinations: a model that stays loaded gives no eviction credit,
 * and one small decision model that is always loaded can have its own slot instead of competing for
 * the shared ones. `HOMESERVER_RESIDENT_SETS` declares them; it must match the live llama-swap config.
 * Both settings are empty by default, which keeps one model at a time and the shared slots.
 */

import { AdmissionController, type AdmissionSlotView } from "./admission.js";
import type { HomeserverConfig } from "./config.js";

export type ResidentSets = ReadonlyArray<readonly string[]>;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Parse `a+b,a+c`: each comma-separated entry names models that may be loaded together. Invalid input aborts startup. */
export function parseResidentSets(raw: string | undefined): string[][] {
  const sets: string[][] = [];
  for (const entry of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const members = entry.split("+").map((s) => s.trim());
    if (members.length < 2 || members.some((m) => !MODEL_ID.test(m)) || new Set(members).size !== members.length) {
      throw new Error("HOMESERVER_RESIDENT_SETS must be comma-separated sets of at least two different model ids joined by '+'.");
    }
    sets.push(members);
  }
  return sets;
}

/** True when some declared set lets both models be loaded at once. */
export function mayStayLoaded(sets: ResidentSets | undefined, a: string, b: string): boolean {
  return a === b || (sets ?? []).some((set) => set.includes(a) && set.includes(b));
}

/** The lane's model must be a GPU decision model that some set keeps loaded beside another model. */
export function parseResidentLaneModel(raw: string | undefined, gpuDecisionModels: readonly string[], sets: ResidentSets): string | null {
  const model = raw?.trim() ?? "";
  if (model === "") return null;
  if (!gpuDecisionModels.includes(model)) throw new Error("HOMESERVER_RESIDENT_LANE_MODEL must be listed in HOMESERVER_SYSTEMONE_MODELS.");
  if (!sets.some((set) => set.includes(model))) throw new Error("HOMESERVER_RESIDENT_LANE_MODEL must be a member of a set in HOMESERVER_RESIDENT_SETS.");
  return model;
}

/** Routes whose backends are not llama-swap, so their work never decides which model is loaded. */
const OTHER_BACKEND_ROUTES = new Set(["audio", "image", "embedding"]);

/**
 * True when a running shared-slot request uses a model that the lane's model would have to evict.
 * A request that names no model (a delegate call before routing) cannot be judged and does not block.
 */
export function blocksResidentLane(slot: Pick<AdmissionSlotView, "model" | "route">, laneModel: string, sets: ResidentSets): boolean {
  return slot.model !== null && !OTHER_BACKEND_ROUTES.has(slot.route ?? "") && !mayStayLoaded(sets, laneModel, slot.model);
}

type LaneConfig = Pick<HomeserverConfig, "residentLaneModel" | "residentSets" | "residentLaneQueueMs" | "ownerQueueMaxMs" | "orin" | "busyRetryAfterSeconds" | "maintenanceRetryAfterSeconds">;

const lanes = new WeakMap<AdmissionController, AdmissionController>();

/** The lane for `model`, or null when it uses the shared slots. One lane per main controller. */
export function residentLaneFor(controller: AdmissionController, cfg: LaneConfig, model: string): AdmissionController | null {
  const laneModel = cfg.residentLaneModel ?? null;
  if (laneModel === null || model !== laneModel) return null;
  let lane = lanes.get(controller);
  if (lane === undefined) {
    const queueMs = cfg.residentLaneQueueMs ?? 10_000;
    lane = new AdmissionController({
      laneName: "resident",
      // The decision-model adapters answer one HTTP request at a time.
      maxInflight: 1,
      ownerQueueMaxMs: Math.min(cfg.ownerQueueMaxMs, 30_000),
      guestQueueMaxMs: queueMs,
      retryAfterAtCapSeconds: cfg.busyRetryAfterSeconds,
      maintenanceRetryAfterSeconds: cfg.maintenanceRetryAfterSeconds,
      maintenanceSource: controller,
      // Chat on the Orin node holds a shared slot but loads nothing on this GPU.
      gpuLane: { blockedBy: (slot) => slot.model !== cfg.orin.model && blocksResidentLane(slot, laneModel, cfg.residentSets ?? []) },
    });
    lanes.set(controller, lane);
  }
  return lane;
}
