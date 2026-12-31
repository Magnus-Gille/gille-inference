/**
 * Admission control — the gateway spine.
 *
 * A single GPU-slot budget (HOMESERVER_MAX_INFLIGHT) is shared across a two-lane priority
 * scheme. `admit()` is the pure chokepoint that lets owner traffic preempt guests under
 * contention: owners wait in a bounded queue (up to ownerQueueMaxMs) on either global capacity
 * or a positive tracked per-key cap; guests get an immediate, honest 503 the moment all slots
 * or their per-key cap are busy. A per-key in-flight cap (rule 1) stops a single key monopolizing
 * the box.
 *
 * The model-affinity hook (wouldSwapModel) is surfaced for metrics only and is NOT enforced.
 * On the M5 the serving topology is gateway → llama-swap → llama-server (see
 * docs/adr-004-m5-routing-ownership.md and bosgame-m5-architecture.md), so model swapping is
 * owned by llama-swap (co-resident models routed by the request's `model` field), not by this
 * gateway. setActiveModel()/wouldSwapModel are therefore inert by design — reserved for a
 * hypothetical future topology where the gateway itself owns swap.
 */

import { randomUUID } from "node:crypto";

export type Lane = "owner" | "guest";
export type MaintenanceScope = "guest" | "exclusive";

/** Longest model hold one call can set (INFER-700); the same admin can extend it before it ends. */
export const MODEL_HOLD_MAX_MS = 48 * 3_600_000;
/** Longest Retry-After on a refusal by a model hold: the hold can be lifted before its deadline. */
const MODEL_HOLD_RETRY_AFTER_MAX_S = 900;

/**
 * Longest Retry-After on a refusal for lack of a slot (INFER-640). Below 60 s, because common SDKs
 * ignore a longer wait and fall back to their own, much shorter, backoff.
 */
export const BUSY_RETRY_AFTER_MAX_S = 30;
/** A key refused again within this time is still in the same busy spell. */
const BUSY_SPELL_GAP_MS = 90_000;

/** Admin view of an active model hold (INFER-700). */
export interface ModelHoldStatus {
  /** Changes when a new hold starts, so a runner can tell that its own hold was lost. */
  id: string;
  /** Exactly one of `model` and `key` is set. */
  model: string | null;
  key: string | null;
  startedAt: string;
  expiresAt: string;
  /** Held slots running anything the hold would refuse, plus unloads still being sent. */
  otherInflight: number;
  /** True once nothing admitted before the hold can still swap the model. */
  ready: boolean;
}

/** A second hold was asked for while one for another model or key is active. */
export class ModelHoldConflictError extends Error {}

/** What a hold serves: one model for every owner key, or one owner key (its alias) with any model (INFER-751). */
export type ModelHoldFor = { model: string } | { key: string };

function holdServes(held: ModelHoldFor, model: string | null, keyId: string | null | undefined): boolean {
  return "key" in held ? keyId === held.key : model === held.model;
}

function sameHold(a: ModelHoldFor, b: ModelHoldFor): boolean {
  return "key" in a ? "key" in b && a.key === b.key : "model" in b && a.model === b.model;
}

export function effectiveModelCap(
  maxInflight: number,
  model: string | null | undefined,
  modelMaxInflight?: Readonly<Record<string, number>> | ReadonlyMap<string, number>,
  defaultModelMaxInflight?: number,
): number {
  let raw: number | undefined;
  if (model !== null && model !== undefined && modelMaxInflight !== undefined) {
    if (modelMaxInflight instanceof Map) {
      raw = modelMaxInflight.get(model);
    } else if (Object.hasOwn(modelMaxInflight, model)) {
      raw = (modelMaxInflight as Readonly<Record<string, number>>)[model];
    }
  }
  return Math.min(maxInflight, raw ?? defaultModelMaxInflight ?? maxInflight);
}

export interface AdmissionState {
  maxInflight: number;
  inflight: number; // total slots in use across both lanes
  ownerQueued: number; // owner requests parked waiting for a slot
  activeModel: string | null;
  /** Optional per-request active count for req.requestedModel (defaults to 0 in admit()). */
  modelInflight?: number;
  /** Optional effective cap for req.requestedModel (defaults to maxInflight in admit()). */
  modelMaxInflight?: number;
  /**
   * Bench / maintenance mode (issue #108). When true, GUEST admission is refused outright
   * (503 + Retry-After) regardless of free slots, while OWNER traffic proceeds normally
   * (admit / owner-queue). Lets a heavy batch or benchmarking job reserve the box without a
   * guest session crashing into it. Optional → undefined is treated as false (off).
   */
  maintenanceMode?: boolean;
  /** Which lanes the maintenance fence covers. Omitted keeps legacy guest-only behavior. */
  maintenanceScope?: MaintenanceScope;
  /** INFER-700, INFER-751: only owner requests that this serves are admitted. Omitted = no hold. */
  modelHold?: { serves: ModelHoldFor; retryAfterSeconds: number };
}

/**
 * Why a request was refused as busy with a 503 (INFER-638): `server_busy`, or `m5_memory_busy`
 * for `memory_admission`. The first five come from the
 * controller itself. The gateway records `memory_admission` when host-memory admission refuses a
 * model start, `lane_busy` when a single-flight lane (audio upload, embedding) is occupied, and
 * `upstream_busy` when an admitted request's backend answered 503 and the client got `server_busy`,
 * `gpu_lease` when a code_loop start could not take the GPU lease, and `job_key_limit` /
 * `job_gateway_limit` when an async ask-job submission hit a per-credential or gateway-wide cap.
 */
export type AdmissionRejectionReason =
  | "maintenance"
  | "model_hold"
  | "key_parallel_cap"
  | "at_capacity"
  | "owner_queue_timeout"
  | "memory_admission"
  | "lane_busy"
  | "upstream_busy"
  | "gpu_lease"
  | "job_key_limit"
  | "job_gateway_limit";

export const ADMISSION_REJECTION_REASONS: readonly AdmissionRejectionReason[] = Object.freeze([
  "maintenance",
  "model_hold",
  "key_parallel_cap",
  "at_capacity",
  "owner_queue_timeout",
  "memory_admission",
  "lane_busy",
  "upstream_busy",
  "gpu_lease",
  "job_key_limit",
  "job_gateway_limit",
]);

/** Most queued waiters one occupancy snapshot lists per controller; `queuedTotal` counts them all. */
export const ADMISSION_QUEUE_VIEW_LIMIT = 50;

/** Rolling window over which `occupancy().rejections` counts refusals. */
export const ADMISSION_REJECTION_WINDOW_MS = 5 * 60_000;
const REJECTION_BUCKET_MS = 10_000;

export type AdmissionResult =
  | { decision: "admit" }
  | { decision: "queue"; maxWaitMs: number } // owners; guests only where guestQueueMaxMs is set
  | { decision: "reject"; status: 503; retryAfterSeconds: number; reason: AdmissionRejectionReason };

export interface AdmissionRequest {
  lane: Lane;
  /**
   * Optional true caller lane for activity reporting and client-label gating (INFER-663) when a
   * shared worker schedules on a different admission lane (e.g. guest async image jobs scheduled
   * via the owner-lane `image-worker`). Defaults to `lane`.
   */
  activityLane?: Lane;
  requestedModel: string | null;
  keyMaxParallel: number; // per-key in-flight cap
  keyInflight: number; // this key's current in-flight count (caller snapshot; controller also tracks internally)
  keyId?: string; // stable identity for this key; required for drainQueue per-key re-check
  /** Short fixed route label for the admin occupancy view (INFER-638), e.g. `chat`, `ask`. */
  route?: string;
  /**
   * Optional bounded client identifier for the admin occupancy view (INFER-663), e.g. from
   * `X-M5-Client` or first `User-Agent` token. Strictly owner-only: forced to `null` for any
   * non-owner lane.
   */
  client?: string | null;
  /**
   * Hash of the caller's own minted key, for the growing Retry-After (INFER-640). Omitted for shared
   * static keys, whose aliases stand for several callers: a wait that grew with one caller's
   * refusals would show them to another.
   */
  isolatedKey?: string;
  /** Live cap lookup for queued owner waiters when key limits change in place (INFER-641). */
  resolveKeyMaxParallel?: () => number | undefined;
  /** Occupancy-view attribution when `keyId`/`requestedModel` describe a worker, not the caller. */
  displayKey?: string;
  displayModel?: string | null;
  /**
   * A gateway-internal retry loop (the async image worker) whose refusals are not client-visible;
   * they are left out of the busy-refusal counts.
   */
  internalRetry?: boolean;
}

/** One admitted GPU slot, content-blind (INFER-638). */
export interface AdmissionSlotView {
  id: number;
  kind: "request" | "background";
  lane: Lane | null;
  key: string | null;
  /** Owner-only bounded client label (INFER-663); always `null` for guest and background slots. */
  client: string | null;
  model: string | null;
  route: string | null;
  admittedAt: string;
  ageMs: number;
  /** True when the request waited in the owner queue before admission. */
  queued: boolean;
}

/** One owner request waiting for a slot, content-blind (INFER-638). */
export interface AdmissionQueuedView {
  id: number;
  position: number;
  lane: Lane;
  key: string | null;
  /** Owner-only bounded client label (INFER-663); always `null` for non-owner lanes. */
  client: string | null;
  model: string | null;
  route: string | null;
  enqueuedAt: string;
  waitMs: number;
  /** True when this waiter is held back by its own key's parallel cap, not a global slot. */
  keyCapped: boolean;
}

/** One active GPU/lane slot for `GET /ops/summary` `liveActivity` (INFER-780). */
export interface LiveActivityActiveItem {
  tier: Lane;
  /** Owner-only bounded client/project label; always `null` for guest traffic. */
  client: string | null;
  model: string | null;
  route: string;
  elapsedMs: number;
}

/** One queued request waiting for a slot in `GET /ops/summary` `liveActivity` (INFER-780). */
export interface LiveActivityWaitingItem {
  tier: Lane;
  /** Owner-only bounded client/project label; always `null` for guest traffic. */
  client: string | null;
  model: string | null;
  route: string;
  waitMs: number;
}

/** Content-blind live active & waiting attribution across GPU and linked lanes (INFER-780). */
export interface M5LiveActivity {
  active: LiveActivityActiveItem[];
  waiting: LiveActivityWaitingItem[];
}

/**
 * Top-level owner-vs-guest summary on `GET /admin/admission` (INFER-663) so the owner can tell at
 * a glance whether their own sessions/tools or guest traffic are using the box.
 */
export interface AdmissionActivitySummary {
  ownerActive: boolean;
  guestActive: boolean;
  ownerInflight: number;
  guestInflight: number;
  backgroundInflight: number;
  ownerQueued: number;
  guestQueued: number;
  /** GPU + linked lanes combined. */
  totalOwnerInflight: number;
  totalGuestInflight: number;
}

/** A linked lane controller (e.g. the CPU eval lane) shown beside the GPU slots. */
export interface AdmissionLaneOccupancy {
  lane: string;
  maxInflight: number;
  inflight: number;
  slots: AdmissionSlotView[];
  queued: AdmissionQueuedView[];
  queuedTotal: number;
}

export interface CallerOccupancy {
  /** Whether a slot is immediately available to this caller's lane without queueing. */
  slot_free: boolean;
  /** Owner-only aggregate GPU slot cap; `null` for guest callers. */
  slots_max: number | null;
  /** Owner-only aggregate GPU slots in use; `null` for guest callers. */
  slots_in_use: number | null;
  /** Owner-only owner-queue depth; `null` for guest callers. */
  queued: number | null;
  /**
   * Owners see the exact fence (`off` | `guest` | `exclusive`, or `model_hold` while a model hold is
   * active without an exclusive fence, INFER-700); guests see only `off` | `active`.
   */
  maintenance: MaintenanceScope | "model_hold" | "off" | "active";
  /** Owner-only active slots running this model; `null` for guest callers. */
  model_in_flight: number | null;
  /** Direct admitted requests held by this minted key (async image worker slots excluded). */
  caller_key_in_flight: number;
  caller_key_queued: number;
  caller_key_holds_slot: boolean;
  caller_key_oldest_inflight_ms: number | null;
}

export interface AdmissionOccupancy {
  observedAt: string;
  coverage: "gateway_admitted_only";
  maxInflight: number;
  inflight: number;
  maintenance: MaintenanceScope | "off";
  /** INFER-700: the active model hold, or null. */
  modelHold: ModelHoldStatus | null;
  /** Owner-vs-guest live activity summary across GPU and linked lanes (INFER-663). */
  activity: AdmissionActivitySummary;
  slots: AdmissionSlotView[];
  /** The oldest ADMISSION_QUEUE_VIEW_LIMIT waiters; `queuedTotal` is the full depth. */
  queued: AdmissionQueuedView[];
  queuedTotal: number;
  /** Linked lanes with their own slots (CPU, or the resident model's GPU lane); their refusals count in `rejections`. */
  lanes: AdmissionLaneOccupancy[];
  rejections: {
    windowSeconds: number;
    total: number;
    byReason: Record<AdmissionRejectionReason, number>;
  };
}

export interface AdmissionConfig {
  ownerQueueMaxMs: number;
  /** INFER-746: how long a guest may wait for a slot. Omitted or 0 = guests never queue (the shared slots). */
  guestQueueMaxMs?: number;
  retryAfterAtCapSeconds: number;
  /**
   * Retry-After (seconds) returned on a guest 503 caused by maintenance mode (issue #108).
   * Heavy jobs run for minutes, so this is typically larger than the at-capacity value.
   * Optional → defaults to MAINTENANCE_RETRY_AFTER_DEFAULT inside admit().
   */
  maintenanceRetryAfterSeconds?: number;
}

/** Default Retry-After for a maintenance-mode guest rejection when cfg omits it. */
export const MAINTENANCE_RETRY_AFTER_DEFAULT = 30;

/**
 * THE admission decision. Pure: same inputs → same output.
 *
 * Rules (in order):
 *  0. Model hold (INFER-700) + guest, or owner asking for anything but the held model → reject 503.
 *     A request that names no model is refused too: its target is not known here.
 *  0b. Maintenance mode + guest → reject 503, Retry-After = maintenanceRetryAfterSeconds
 *     (issue #108: a heavy job has reserved the box; owners are unaffected and fall through).
 *  1. Per-key cap: keyInflight >= keyMaxParallel → queue for owner when keyMaxParallel > 0
 *     and keyId is non-empty (maxWaitMs = ownerQueueMaxMs); otherwise reject 503
 *     (Retry-After = ownerQueueMaxMs/1000 for owner, 1 for guest). The controller lengthens the
 *     guest waits here and in rule 3 while a minted key keeps being refused (guestRetryAfter).
 *  2. Free slot (inflight < maxInflight) → admit.
 *  3. At cap + guest → reject 503, Retry-After = retryAfterAtCapSeconds.
 *  4. At cap + owner → queue, maxWaitMs = ownerQueueMaxMs.
 *
 * On a controller with `guestQueueMaxMs` (the resident lane, INFER-746), a tracked guest with a positive
 * cap queues that long in rules 1 and 3 instead of being refused.
 */
export function admit(
  state: AdmissionState,
  req: AdmissionRequest,
  cfg: AdmissionConfig
): AdmissionResult & { wouldSwapModel: boolean } {
  const wouldSwapModel =
    req.requestedModel !== null &&
    state.activeModel !== null &&
    req.requestedModel !== state.activeModel;

  // Rule 0 — a model hold, ahead of guest maintenance so that its longer wait is the one reported.
  // Guests are refused even for the held model: they would take a slot.
  if (
    state.modelHold !== undefined &&
    state.maintenanceScope !== "exclusive" &&
    (req.lane === "guest" || !holdServes(state.modelHold.serves, req.requestedModel, req.keyId))
  ) {
    return {
      decision: "reject",
      status: 503,
      retryAfterSeconds: state.modelHold.retryAfterSeconds,
      reason: "model_hold",
      wouldSwapModel,
    };
  }

  // Rule 0b — guest maintenance turns guests away; an explicitly owner-approved exclusive
  // window turns every inference lane away. The latter is intentionally a distinct state so a
  // benchmark can prove that owner traffic cannot change model residency underneath it.
  if (
    state.maintenanceMode === true &&
    (req.lane === "guest" || state.maintenanceScope === "exclusive")
  ) {
    return {
      decision: "reject",
      status: 503,
      retryAfterSeconds: cfg.maintenanceRetryAfterSeconds ?? MAINTENANCE_RETRY_AFTER_DEFAULT,
      reason: "maintenance",
      wouldSwapModel,
    };
  }

  const guestWaitMs =
    req.lane === "guest" && req.keyMaxParallel > 0 && req.keyId !== undefined && req.keyId !== "" ? (cfg.guestQueueMaxMs ?? 0) : 0;

  // Rule 1 — per-key cap.
  if (req.keyInflight >= req.keyMaxParallel) {
    // Owners with a positive cap and a tracked non-empty keyId wait in the bounded owner queue
    // (re-checked in drainQueue) instead of failing immediately with 503. Guests, zero/negative
    // caps, and untracked requests (missing or empty keyId) still reject immediately.
    if (req.lane === "owner" && req.keyMaxParallel > 0 && req.keyId !== undefined && req.keyId !== "") {
      return { decision: "queue", maxWaitMs: cfg.ownerQueueMaxMs, wouldSwapModel };
    }
    if (guestWaitMs > 0) return { decision: "queue", maxWaitMs: guestWaitMs, wouldSwapModel };
    const retryAfterSeconds =
      req.lane === "owner" ? Math.max(1, Math.ceil(cfg.ownerQueueMaxMs / 1000)) : 1;
    return { decision: "reject", status: 503, retryAfterSeconds, reason: "key_parallel_cap", wouldSwapModel };
  }

  // Rule 2 — free slot (both global and per-model).
  const modelCap = state.modelMaxInflight === undefined
    ? state.maxInflight
    : Math.min(state.maxInflight, state.modelMaxInflight);
  const modelActive = state.modelInflight ?? 0;
  if (state.inflight < state.maxInflight && modelActive < modelCap) {
    return { decision: "admit", wouldSwapModel };
  }

  // Rule 3 — at cap, guest.
  if (req.lane === "guest") {
    if (guestWaitMs > 0) return { decision: "queue", maxWaitMs: guestWaitMs, wouldSwapModel };
    return {
      decision: "reject",
      status: 503,
      retryAfterSeconds: cfg.retryAfterAtCapSeconds,
      reason: "at_capacity",
      wouldSwapModel,
    };
  }

  // Rule 4 — at cap, owner queues.
  return { decision: "queue", maxWaitMs: cfg.ownerQueueMaxMs, wouldSwapModel };
}

export class AdmissionRejected extends Error {
  constructor(
    public retryAfterSeconds: number,
    public reason: AdmissionRejectionReason = "at_capacity",
    /** Caller-safe explanation, when the default busy message would mislead. */
    public clientMessage?: string,
  ) {
    super("server_busy");
    this.name = "AdmissionRejected";
  }
}

function emptyRejectionCounts(): Record<AdmissionRejectionReason, number> {
  return { maintenance: 0, model_hold: 0, key_parallel_cap: 0, at_capacity: 0, owner_queue_timeout: 0, memory_admission: 0, lane_busy: 0, upstream_busy: 0, gpu_lease: 0,
    job_key_limit: 0, job_gateway_limit: 0 };
}

interface SlotMeta {
  id: number;
  kind: "request" | "background";
  lane: Lane | null;
  activityLane: Lane | null;
  key: string | null;
  keyId: string | null;
  client: string | null;
  model: string | null;
  requestedModel: string | null;
  route: string | null;
  admittedAtMs: number;
  queued: boolean;
}

/**
 * Model ids reach admission from request bodies (an owner with an empty allow-list may name any
 * string), so the view shows a model only when the caller-supplied predicate vouches for it as a
 * server-owned id, and the bounded sentinel "unknown" otherwise. Without a predicate nothing is
 * trusted.
 */
export type TrustedModelPredicate = (model: string) => boolean;
function displayModel(value: string | null, trusted: TrustedModelPredicate | undefined): string | null {
  if (value === null) return null;
  return typeof value === "string" && trusted?.(value) === true ? value : "unknown";
}

function slotMeta(id: number, req: AdmissionRequest, admittedAtMs: number, queued: boolean): SlotMeta {
  const activityLane = req.activityLane ?? req.lane;
  return {
    id,
    kind: "request",
    lane: req.lane,
    activityLane,
    key: req.displayKey ?? req.keyId ?? null,
    keyId: req.keyId ?? null,
    // Strictly owner-only: guest traffic stays label-blind even if scheduled on the owner lane
    // or if a caller passes `client`.
    client: activityLane === "owner" ? (req.client ?? null) : null,
    model: req.displayModel !== undefined ? req.displayModel : req.requestedModel,
    requestedModel: req.requestedModel,
    route: req.route ?? null,
    admittedAtMs,
    queued,
  };
}

export class AdmissionCancelled extends Error {
  constructor() {
    super("client_closed");
    this.name = "AdmissionCancelled";
  }
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (err: AdmissionRejected | AdmissionCancelled) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
  keyId: string | undefined; // carried for per-key re-check in drainQueue
  keyMaxParallel: number; // cap at enqueue time
  id: number; // occupancy-view identity, reused as the slot id on admission
  req: AdmissionRequest;
  enqueuedAtMs: number;
}

/** Most guests that wait at once where guests may queue; the next one is refused at once. */
export const GUEST_QUEUE_LIMIT = 8;

/**
 * Stateful controller wrapping admit() with real slot acquire/release and an async owner
 * queue. Guests queue only on a controller with `guestQueueMaxMs`; owners wait up to ownerQueueMaxMs for a global slot or a positive
 * tracked per-key cap to free.
 */
export class AdmissionController {
  private maxInflight: number;
  private ownerQueueMaxMs: number;
  private readonly guestQueueMaxMs: number;
  private guestWake: NodeJS.Timeout | undefined;
  private retryAfterAtCapSeconds: number;
  private maintenanceRetryAfterSeconds: number;
  private inflight = 0;
  private activeModel: string | null = null;
  private maintenanceMode: boolean;
  private maintenanceScope: MaintenanceScope = "guest";
  /** Separate from process-local window ownership: shutdown/close cannot clear this fence. */
  private readonly startupExclusiveUntilMs: number | null;
  /**
   * Auto-expiry safety net (#105 follow-up): if a batch job that engaged maintenance mode dies
   * uncleanly (crash, OOM, SIGKILL) before turning it back off, a plain boolean would stay stuck
   * ON forever, silently 503ing every guest with no recovery. When set, maintenance mode is only
   * reported/enforced as engaged until this wall-clock deadline; past it, it self-heals to off on
   * the next read — no timer, no persistence, just a lazy check against `now()`.
   */
  private maintenanceExpiresAtMs: number | null = null;
  private windowFenceExpiresAtMs: number | null = null;
  /** INFER-700. Its deadline runs on the monotonic clock; `expiresAtMs` is only for display. */
  private modelHold: { id: string; serves: ModelHoldFor; startedAtMs: number; expiresAtMs: number; deadlineMs: number } | null = null;
  /** Admin unloads being sent; each can evict the held model. */
  private pendingUnloads = 0;
  /** Owners, then (only where guests may queue) guests, each in arrival order. */
  private ownerWaiters: Waiter[] = [];
  /** Per-key in-flight tracking for drainQueue re-check. Only populated for requests that carry a keyId. */
  private keyInflight = new Map<string, number>();
  /** A single preemptible, lowest-priority measurement lease (never a caller request). */
  private background: { abort: () => void; drained: Promise<void>; release: () => void } | null = null;
  /** INFER-638: content-blind metadata for each held slot, for the admin occupancy view. */
  private slots = new Map<number, SlotMeta>();
  private nextOccupancyId = 1;
  /** Rejection counts in fixed time buckets; pruned to the rolling window on every write/read. */
  private rejectionBuckets: Array<{ startMs: number; counts: Record<AdmissionRejectionReason, number> }> = [];
  /** Per minted guest key: when its current run of slot refusals began and when the last one was (monotonic). */
  private busySpells = new Map<string, { sinceMs: number; lastMs: number }>();
  private now: () => number;
  /** Clock for the rejection window; monotonic in production, the injected clock in tests. */
  private monotonicNow: () => number;
  /**
   * INFER-597: a lane controller (the CPU eval lane) has its own slots but no fence of its own:
   * it obeys the main controller's maintenance state, so an exclusive window closes every lane.
   */
  private readonly maintenanceSource: AdmissionController | null;
  /**
   * INFER-746: set on a linked lane whose model runs on the shared GPU. Such a lane also obeys the main
   * controller's model hold and background lease, and waits while a shared slot runs a model that
   * its own model would evict.
   */
  private readonly gpuLane: { blockedBy: (slot: Pick<AdmissionSlotView, "model" | "route">) => boolean } | null;
  /** Lane controllers that follow this one's fence (drain includes them; lifting it wakes them). */
  private readonly lanes: AdmissionController[] = [];
  /** Name of this controller when it is a linked lane, for the occupancy view (INFER-638). */
  private readonly laneName: string;
  /** Per-model concurrent in-flight request caps (INFER-792). */
  private readonly modelMaxInflight: Map<string, number>;
  /** Default per-model concurrent in-flight cap for unlisted/null models (INFER-792). */
  private readonly defaultModelMaxInflight: number | undefined;

  constructor(cfg: {
    maxInflight: number;
    modelMaxInflight?: Record<string, number>;
    defaultModelMaxInflight?: number;
    ownerQueueMaxMs: number;
    retryAfterAtCapSeconds: number;
    maintenanceRetryAfterSeconds?: number;
    maintenanceMode?: boolean;
    startupExclusiveUntilMs?: number;
    /** Injectable clock (tests). Defaults to Date.now. */
    now?: () => number;
    /** Follow this controller's maintenance fence instead of keeping one (INFER-597). */
    maintenanceSource?: AdmissionController;
    /** Let guests wait this long for a slot (INFER-746). Default 0: they never queue. */
    guestQueueMaxMs?: number;
    /** This linked lane's model runs on the GPU (INFER-746); needs `maintenanceSource`. */
    gpuLane?: { blockedBy: (slot: Pick<AdmissionSlotView, "model" | "route">) => boolean };
    /** Label for a linked lane in the occupancy view (INFER-638). */
    laneName?: string;
    /** Injectable monotonic clock for the rejection window (tests). Defaults to `now`, else performance.now. */
    monotonicNow?: () => number;
  }) {
    this.laneName = cfg.laneName ?? "lane";
    this.maintenanceSource = cfg.maintenanceSource ?? null;
    this.gpuLane = cfg.gpuLane ?? null;
    this.guestQueueMaxMs = cfg.guestQueueMaxMs ?? 0;
    if (this.gpuLane !== null && this.maintenanceSource === null) throw new Error("a GPU lane needs its main controller");
    if (this.maintenanceSource !== null) {
      // INFER-597: one per-key in-flight map for the main controller and its lanes, so a key's
      // max_parallel holds for immediate and queued grants across both lanes.
      this.maintenanceSource.lanes.push(this);
      this.keyInflight = this.maintenanceSource.keyInflight;
    }
    this.maxInflight = cfg.maxInflight;
    this.modelMaxInflight = new Map<string, number>();
    if (cfg.modelMaxInflight !== undefined) {
      for (const [model, cap] of Object.entries(cfg.modelMaxInflight)) {
        if (model === "" || !Number.isSafeInteger(cap) || cap < 1) {
          throw new RangeError("modelMaxInflight entries must map non-empty model ids to positive safe integers");
        }
        this.modelMaxInflight.set(model, cap);
      }
    }
    if (
      cfg.defaultModelMaxInflight !== undefined &&
      (!Number.isSafeInteger(cfg.defaultModelMaxInflight) || cfg.defaultModelMaxInflight < 1)
    ) {
      throw new RangeError("defaultModelMaxInflight must be a positive safe integer");
    }
    this.defaultModelMaxInflight = cfg.defaultModelMaxInflight;
    this.ownerQueueMaxMs = cfg.ownerQueueMaxMs;
    this.retryAfterAtCapSeconds = cfg.retryAfterAtCapSeconds;
    this.maintenanceRetryAfterSeconds =
      cfg.maintenanceRetryAfterSeconds ?? MAINTENANCE_RETRY_AFTER_DEFAULT;
    this.maintenanceMode = cfg.maintenanceMode ?? false;
    this.now = cfg.now ?? Date.now;
    this.monotonicNow = cfg.monotonicNow ?? cfg.now ?? (() => performance.now());
    if (cfg.startupExclusiveUntilMs !== undefined && !Number.isSafeInteger(cfg.startupExclusiveUntilMs)) {
      throw new Error("startupExclusiveUntilMs must be an integer epoch timestamp");
    }
    this.startupExclusiveUntilMs = cfg.startupExclusiveUntilMs ?? null;
  }

  /** The operator deadline survives process reconstruction without extending its duration. */
  private startupExclusiveActive(): boolean {
    return this.startupExclusiveUntilMs !== null && this.now() < this.startupExclusiveUntilMs;
  }

  private effectiveMaintenanceMode(): boolean {
    if (this.maintenanceSource !== null) return this.maintenanceSource.maintenanceScopeNow() !== "off";
    if (this.startupExclusiveActive() || this.windowFenceActive()) return true;
    if (!this.maintenanceMode) return false;
    if (this.maintenanceExpiresAtMs !== null && this.now() > this.maintenanceExpiresAtMs) {
      return false;
    }
    return true;
  }

  /**
   * In-flight and queued work on this controller and every lane that follows its fence. An
   * exclusive window drains on this, so CPU eval work still running counts too (INFER-597).
   */
  drainSnapshot(): { inflight: number; ownerQueued: number } {
    let inflight = this.inflight, ownerQueued = this.ownerWaiters.length;
    for (const lane of this.lanes) {
      const s = lane.drainSnapshot();
      inflight += s.inflight;
      ownerQueued += s.ownerQueued;
    }
    return { inflight, ownerQueued };
  }

  /** The controller that owns the GPU's hold and background lease: the main one, also for a GPU lane. */
  private gpuRoot(): AdmissionController {
    return this.gpuLane !== null ? this.maintenanceSource! : this;
  }

  private gpuLanes(): AdmissionController[] {
    return this.lanes.filter((lane) => lane.gpuLane !== null);
  }

  private slotFree(): boolean {
    if (this.inflight >= this.maxInflight) return false;
    if (this.gpuLane === null) return true;
    for (const slot of this.maintenanceSource!.slots.values()) if (this.gpuLane.blockedBy(slot)) return false;
    return true;
  }

  /** The fence in force now: "off", guest-only, or exclusive (every lane). */
  maintenanceScopeNow(): MaintenanceScope | "off" {
    return this.effectiveMaintenanceScope();
  }

  private effectiveMaintenanceScope(): MaintenanceScope | "off" {
    if (this.maintenanceSource !== null) return this.maintenanceSource.maintenanceScopeNow();
    if (this.startupExclusiveActive() || this.windowFenceActive()) return "exclusive";
    return this.effectiveMaintenanceMode() ? this.maintenanceScope : "off";
  }

  /**
   * Resolves with a release() fn on admit; throws AdmissionRejected on guest-busy or
   * owner-queue-timeout, or AdmissionCancelled when its caller leaves. release() is idempotent.
   */
  async acquire(req: AdmissionRequest, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new AdmissionCancelled();
    // A real request always wins. Abort and drain background work before applying its ordinary
    // owner/guest admission decision; this prevents a shadow job from causing a 503 or GPU swap.
    const background = this.gpuRoot().background;
    if (background !== null) {
      background.abort();
      if (signal === undefined) {
        await background.drained;
      } else {
        let cancel!: () => void;
        const cancelled = new Promise<never>((_resolve, reject) => {
          cancel = () => reject(new AdmissionCancelled());
        });
        signal.addEventListener("abort", cancel, { once: true });
        try {
          if (signal.aborted) cancel();
          await Promise.race([background.drained, cancelled]);
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      }
    }
    if (signal?.aborted) throw new AdmissionCancelled();
    // Re-resolve live per-key cap after any background drain so a cap lowered to 0 takes effect.
    let liveKeyMaxParallel = req.keyMaxParallel;
    if (req.resolveKeyMaxParallel !== undefined) {
      try {
        liveKeyMaxParallel = req.resolveKeyMaxParallel() ?? req.keyMaxParallel;
      } catch {
        if (req.internalRetry !== true) this.recordRejection("key_parallel_cap");
        throw this.unreadableCapRefusal();
      }
    }
    // INFER-528: the caller's per-key count is incremented only after its own async work (host
    // memory admission) completes, so it can lag behind slots this controller already granted.
    // Decide on the larger of the two, as queued admission already does via drainQueue.
    const hasKeyId = req.keyId !== undefined && req.keyId !== "";
    const ownKeyInflight = req.keyId !== undefined ? (this.keyInflight.get(req.keyId) ?? 0) : 0;
    const state = this.state();
    // A free slot that would evict a model at work counts as taken.
    const baseState = this.slotFree() ? state : { ...state, inflight: state.maxInflight };
    const baseDecision = admit(
      {
        ...baseState,
        modelInflight: this.activeForModel(req.requestedModel),
        modelMaxInflight: this.effectiveModelCap(req.requestedModel),
      },
      { ...req, keyMaxParallel: liveKeyMaxParallel, keyInflight: Math.max(req.keyInflight, ownKeyInflight) },
      {
        ownerQueueMaxMs: this.ownerQueueMaxMs,
        guestQueueMaxMs: this.guestQueueMaxMs,
        retryAfterAtCapSeconds: this.retryAfterAtCapSeconds,
        maintenanceRetryAfterSeconds: this.maintenanceRetryAfterSeconds,
      }
    );
    // Preserve per-key FIFO: when this key already has queued owner waiters, do not let a new
    // owner request bypass them on the fast path after a live cap increase.
    let decision: AdmissionResult & { wouldSwapModel: boolean } =
      baseDecision.decision === "admit" &&
      (req.lane === "owner" || this.guestQueueMaxMs > 0) &&
      hasKeyId &&
      this.ownerWaiters.some((w) => w.keyId === req.keyId)
        ? { decision: "queue" as const, maxWaitMs: req.lane === "owner" ? this.ownerQueueMaxMs : this.guestQueueMaxMs, wouldSwapModel: baseDecision.wouldSwapModel }
        : baseDecision;
    const waitingGuests = decision.decision === "queue" && req.lane === "guest" ? this.ownerWaiters.filter((w) => w.req.lane === "guest") : [];
    if (waitingGuests.filter((w) => w.keyId === req.keyId).length >= liveKeyMaxParallel && waitingGuests.length > 0) {
      // One key may not fill the queue that the other guests share.
      decision = { decision: "reject", status: 503, retryAfterSeconds: 1, reason: "key_parallel_cap", wouldSwapModel: decision.wouldSwapModel };
    } else if (waitingGuests.length >= GUEST_QUEUE_LIMIT) {
      decision = { decision: "reject", status: 503, retryAfterSeconds: this.retryAfterAtCapSeconds, reason: "at_capacity", wouldSwapModel: decision.wouldSwapModel };
    }

    if (decision.decision === "admit") {
      this.inflight++;
      this.incKeyInflight(req.keyId);
      if (req.isolatedKey !== undefined) this.busySpells.delete(req.isolatedKey);
      const id = this.nextOccupancyId++;
      this.slots.set(id, slotMeta(id, req, this.now(), false));
      return this.makeRelease(req.keyId, id);
    }
    if (decision.decision === "reject") {
      if (req.internalRetry !== true) this.recordRejection(decision.reason);
      throw decision.reason === "model_hold"
        ? this.modelHoldRefusal() ?? new AdmissionRejected(decision.retryAfterSeconds, decision.reason)
        : liveKeyMaxParallel <= 0 && decision.reason === "key_parallel_cap"
          ? this.zeroCapRefusal(decision.retryAfterSeconds)
          : new AdmissionRejected(this.guestRetryAfter(req, decision), decision.reason);
    }
    // queue (owners; guests only where guestQueueMaxMs is set)
    return new Promise<() => void>((resolve, reject) => {
      let waiter!: Waiter;
      const discard = (error: AdmissionRejected | AdmissionCancelled): void => {
        const idx = this.ownerWaiters.indexOf(waiter);
        if (idx < 0) return; // Already admitted or settled.
        this.ownerWaiters.splice(idx, 1);
        waiter.cleanup();
        if (error instanceof AdmissionRejected && req.internalRetry !== true) this.recordRejection(error.reason);
        reject(error);
        this.drainQueue();
      };
      const cancel = () => discard(new AdmissionCancelled());
      const timer = setTimeout(() => discard(req.lane === "guest"
        ? this.guestQueueTimeout(req)
        // The caller has already waited the whole queue bound and lost its place, so it is asked
        // back soon: a retry waits in the queue, not outside it.
        : new AdmissionRejected(this.retryAfterAtCapSeconds, "owner_queue_timeout"),
      ), decision.maxWaitMs);
      waiter = {
        resolve, reject, timer,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        },
        keyId: req.keyId,
        keyMaxParallel: liveKeyMaxParallel,
        id: this.nextOccupancyId++,
        req,
        enqueuedAtMs: this.now(),
      };
      // Owners go ahead of waiting guests, which is what the guests' own refusal does elsewhere.
      const firstGuest = req.lane === "owner" ? this.ownerWaiters.findIndex((w) => w.req.lane === "guest") : -1;
      if (firstGuest < 0) this.ownerWaiters.push(waiter);
      else this.ownerWaiters.splice(firstGuest, 0, waiter);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      // Queued only to keep per-key FIFO while capacity is free: let the head waiter take it now.
      else if (baseDecision.decision === "admit") this.drainQueue();
    });
  }

  /**
   * Reserve the GPU for best-effort measurement only if completely idle. The returned release
   * must run once the work settles. Every later normal acquire aborts and awaits that release.
   */
  tryAcquireBackground(abort: () => void): (() => void) | null {
    if (this.modelHoldActive() || this.background !== null || this.inflight !== 0 || this.ownerWaiters.length !== 0) return null;
    if (this.gpuLanes().some((lane) => lane.inflight !== 0 || lane.ownerWaiters.length !== 0)) return null;
    this.inflight++;
    const id = this.nextOccupancyId++;
    this.slots.set(id, {
      id, kind: "background", lane: null, activityLane: null, key: null, keyId: null, client: null, model: null, requestedModel: null, route: "background",
      admittedAtMs: this.now(), queued: false,
    });
    let released = false;
    let resolveDrained!: () => void;
    const drained = new Promise<void>((resolve) => { resolveDrained = resolve; });
    const release = () => {
      if (released) return;
      released = true;
      if (this.background?.release === release) this.background = null;
      this.slots.delete(id);
      this.inflight--;
      resolveDrained();
      this.drainQueue();
    };
    this.background = { abort, drained, release };
    return release;
  }

  /**
   * Retry-After for a guest refusal that ends when a slot opens (INFER-640). The gateway cannot know when
   * that is, so the wait grows with how long this key has been turned away: the decision's own wait at first, then
   * as long again as the spell has lasted, up to BUSY_RETRY_AFTER_MAX_S. Elapsed time rather than
   * a count, so a burst of parallel requests or a client that ignores the hint is not pushed out
   * faster than one that waits. An admitted request ends the spell. Advice only: a retry that comes
   * early is judged like any other.
   */
  private guestRetryAfter(req: AdmissionRequest, decision: { retryAfterSeconds: number; reason: AdmissionRejectionReason }): number {
    const base = decision.retryAfterSeconds;
    if (decision.reason !== "at_capacity" && decision.reason !== "key_parallel_cap") return base;
    if (req.lane !== "guest" || req.isolatedKey === undefined) return base;
    const nowMs = this.monotonicNow();
    for (const [key, spell] of this.busySpells) {
      if (nowMs - spell.lastMs > BUSY_SPELL_GAP_MS) this.busySpells.delete(key);
    }
    const spell = this.busySpells.get(req.isolatedKey) ?? { sinceMs: nowMs, lastMs: nowMs };
    spell.lastMs = nowMs;
    this.busySpells.set(req.isolatedKey, spell);
    return Math.max(base, Math.min(BUSY_RETRY_AFTER_MAX_S, Math.ceil((nowMs - spell.sinceMs) / 1000)));
  }

  /** A guest that waited its whole bound: say what it waited for. */
  private guestQueueTimeout(req: AdmissionRequest): AdmissionRejected {
    if (this.effectiveMaintenanceScope() !== "off") return new AdmissionRejected(this.maintenanceRetryAfterSeconds, "maintenance");
    const capped = (this.keyInflight.get(req.keyId!) ?? 0) >= req.keyMaxParallel;
    const decision = { retryAfterSeconds: this.retryAfterAtCapSeconds, reason: capped ? "key_parallel_cap" as const : "at_capacity" as const };
    return new AdmissionRejected(this.guestRetryAfter(req, decision), decision.reason);
  }

  /** A key whose parallel limit is 0 can never be admitted; the usual "wait" would mislead. */
  private zeroCapRefusal(retryAfterSeconds: number): AdmissionRejected {
    return new AdmissionRejected(retryAfterSeconds, "key_parallel_cap",
      "The server is busy for your API key: the key's parallel limit is 0, so it cannot run any request. Retrying will not help until the operator raises the limit.");
  }

  private unreadableCapRefusal(): AdmissionRejected {
    return new AdmissionRejected(this.retryAfterAtCapSeconds, "key_parallel_cap",
      `The server is busy: it could not read the parallel limit of your API key just now. This is not a problem with your request. Retry after ${this.retryAfterAtCapSeconds}s.`);
  }

  private incKeyInflight(keyId: string | undefined): void {
    if (keyId === undefined) return;
    this.keyInflight.set(keyId, (this.keyInflight.get(keyId) ?? 0) + 1);
  }

  private decKeyInflight(keyId: string | undefined): void {
    if (keyId === undefined) return;
    const n = (this.keyInflight.get(keyId) ?? 1) - 1;
    if (n <= 0) this.keyInflight.delete(keyId);
    else this.keyInflight.set(keyId, n);
  }

  private makeRelease(keyId: string | undefined, slotId: number): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.slots.delete(slotId);
      this.inflight--;
      this.decKeyInflight(keyId);
      this.drainQueue();
      // The per-key count is shared with linked lanes (INFER-597): a waiter there that was held
      // back by its key's cap may fit now.
      const root = this.maintenanceSource ?? this;
      for (const linked of [root, ...root.lanes]) if (linked !== this) linked.drainQueue();
    };
  }

  /** Re-evaluate queued waiters after an out-of-band limit change (INFER-641). */
  kickQueue(): void {
    this.drainQueue();
    for (const lane of this.lanes) lane.drainQueue();
  }

  private drainQueue(): void {
    // Owner waiters that pre-date an exclusive window must not slip through when the current
    // holder releases. They remain queued until the window is explicitly restored or their
    // ordinary bounded queue deadline expires.
    const scope = this.effectiveMaintenanceScope();
    if (scope === "exclusive") return;
    // Iterate rather than shift-first: a waiter may be capped at its per-key limit
    // even when a global slot is free (M2 fix).  Skip over still-capped waiters and
    // admit the next one that fits, preserving FIFO within the same key.
    let i = 0;
    while (i < this.ownerWaiters.length && this.slotFree()) {
      const w = this.ownerWaiters[i];
      // Guest maintenance that began while a guest waited holds it back like a new one.
      if (scope !== "off" && w.req.lane === "guest") {
        i++;
        continue;
      }
      // Re-check per-key cap using the controller's own tracking and any live cap lookup.
      const currentKeyInflight = w.keyId !== undefined ? (this.keyInflight.get(w.keyId) ?? 0) : 0;
      let liveCap = w.keyMaxParallel;
      if (w.req.resolveKeyMaxParallel !== undefined) {
        try {
          liveCap = w.req.resolveKeyMaxParallel() ?? w.keyMaxParallel;
        } catch {
          this.ownerWaiters.splice(i, 1);
          w.cleanup();
          if (w.req.internalRetry !== true) this.recordRejection("key_parallel_cap");
          w.reject(this.unreadableCapRefusal());
          continue;
        }
      }
      if (liveCap <= 0) {
        this.ownerWaiters.splice(i, 1);
        w.cleanup();
        if (w.req.internalRetry !== true) this.recordRejection("key_parallel_cap");
        w.reject(this.zeroCapRefusal(this.retryAfterAtCapSeconds));
        continue;
      }
      if (currentKeyInflight >= liveCap) {
        // This waiter is capped; leave it queued and try the next one.
        i++;
        continue;
      }
      if (!this.modelSlotFree(w.req.requestedModel)) {
        // This model is at its per-model cap; leave waiter queued and scan ahead (no HoL blocking).
        i++;
        continue;
      }
      // Preserve headroom for earlier waiters on the same key blocked by their per-model caps:
      // sum min(earlierCountForModel, effectiveModelCap(model)) across distinct models so
      // releasing any of those blocked models cannot starve an earlier waiter or lose its turn.
      if (w.keyId !== undefined && w.keyId !== "") {
        let earlierByModel: Map<string | null, number> | null = null;
        for (let j = 0; j < i; j++) {
          const earlier = this.ownerWaiters[j]!;
          if (earlier.keyId === w.keyId) {
            if (earlierByModel === null) earlierByModel = new Map();
            earlierByModel.set(
              earlier.req.requestedModel,
              (earlierByModel.get(earlier.req.requestedModel) ?? 0) + 1,
            );
          }
        }
        if (earlierByModel !== null) {
          let reserved = 0;
          for (const [model, count] of earlierByModel) {
            reserved += Math.min(count, this.effectiveModelCap(model));
          }
          if (currentKeyInflight + reserved >= liveCap) {
            i++;
            continue;
          }
        }
      }
      // Admit this waiter.
      this.ownerWaiters.splice(i, 1);
      w.cleanup();
      this.inflight++;
      this.incKeyInflight(w.keyId);
      if (w.req.isolatedKey !== undefined) this.busySpells.delete(w.req.isolatedKey);
      this.slots.set(w.id, slotMeta(w.id, w.req, this.now(), true));
      w.resolve(this.makeRelease(w.keyId, w.id));
    }
  }

  /**
   * Count a `server_busy` refusal (INFER-638). The controller records its own decisions; the
   * gateway calls this for refusals it makes before reaching the controller (maintenance
   * pre-checks, host-memory admission) so every 503 is attributable in the occupancy view.
   */
  recordRejection(reason: AdmissionRejectionReason): void {
    // A linked lane's refusals are client-visible busy answers too; count them on the root.
    if (this.maintenanceSource !== null) {
      this.maintenanceSource.recordRejection(reason);
      return;
    }
    // Monotonic time: a wall-clock step can neither reorder the buckets nor keep a refusal
    // visible past the window.
    const nowMs = this.monotonicNow();
    this.pruneRejections(nowMs);
    let bucket = this.rejectionBuckets[this.rejectionBuckets.length - 1];
    const startMs = Math.max(nowMs - (nowMs % REJECTION_BUCKET_MS), bucket?.startMs ?? -Infinity);
    if (bucket === undefined || bucket.startMs !== startMs) {
      bucket = { startMs, counts: emptyRejectionCounts() };
      this.rejectionBuckets.push(bucket);
    }
    bucket.counts[reason]++;
  }

  private pruneRejections(nowMs: number): void {
    const cutoff = nowMs - ADMISSION_REJECTION_WINDOW_MS;
    while (this.rejectionBuckets.length > 0 && this.rejectionBuckets[0].startMs + REJECTION_BUCKET_MS <= cutoff) {
      this.rejectionBuckets.shift();
    }
  }

  private activeForModel(model: string | null): number {
    let count = 0;
    for (const s of this.slots.values()) {
      if (s.kind === "request" && s.requestedModel === model) count++;
    }
    return count;
  }

  private effectiveModelCap(model: string | null): number {
    return effectiveModelCap(this.maxInflight, model, this.modelMaxInflight, this.defaultModelMaxInflight);
  }

  private modelSlotFree(model: string | null): boolean {
    return this.activeForModel(model) < this.effectiveModelCap(model);
  }

  /** Read-only count of currently admitted gateway requests targeting `model`. */
  modelInFlight(model: string): number {
    let count = 0;
    for (const controller of [this, ...this.gpuLanes()]) {
      for (const s of controller.slots.values()) if (s.model === model) count++;
    }
    return count;
  }

  /**
   * Content-blind slot/queue summary for one caller and one already-authorized model (INFER-640,
   * INFER-666). Never returns other callers' aliases, hashes, client labels, or ungranted models.
   * Guest callers receive only `slot_free`, coarse `maintenance` (`"off"` | `"active"`), and
   * their own minted-key counts — never global slot counts, owner queue depth, per-model
   * occupancy, or maintenance scope. When `keyId` is omitted or empty (shared static keys),
   * per-key counts stay zero/`false`/`null` so one caller cannot observe another static caller's
   * activity. Matches raw `keyId`, so async image jobs admitted under the shared `image-worker`
   * are counted in owner aggregate fields but not in `caller_key_*`.
   */
  callerOccupancy(
    keyId: string | undefined,
    model: string,
    tier: "owner" | "guest" = "owner",
  ): CallerOccupancy {
    const nowMs = this.now();
    const isOwner = tier === "owner";
    const scope = this.effectiveMaintenanceScope();
    const trackKey = keyId !== undefined && keyId !== "";
    let modelInFlight = 0;
    let callerKeyInFlight = 0;
    let oldestAdmittedAtMs: number | null = null;
    for (const s of this.slots.values()) {
      if (isOwner && s.model === model) modelInFlight++;
      if (trackKey && s.keyId === keyId) {
        callerKeyInFlight++;
        if (oldestAdmittedAtMs === null || s.admittedAtMs < oldestAdmittedAtMs) {
          oldestAdmittedAtMs = s.admittedAtMs;
        }
      }
    }
    let callerKeyQueued = 0;
    if (trackKey) {
      for (const w of this.ownerWaiters) {
        if (w.keyId === keyId) callerKeyQueued++;
      }
    }
    const held = this.activeModelHold();
    const slotFree = this.slotFree() && this.modelSlotFree(model) && (isOwner
      ? scope !== "exclusive" && (held === null || holdServes(held.serves, model, keyId))
      : scope === "off" && held === null);
    const fence = scope !== "exclusive" && held !== null ? "model_hold" : scope;
    return {
      slot_free: slotFree,
      slots_max: isOwner ? this.maxInflight : null,
      slots_in_use: isOwner ? this.inflight : null,
      queued: isOwner ? this.ownerWaiters.length : null,
      maintenance: isOwner ? fence : (fence === "off" ? "off" : "active"),
      model_in_flight: isOwner ? modelInFlight : null,
      caller_key_in_flight: callerKeyInFlight,
      caller_key_queued: callerKeyQueued,
      caller_key_holds_slot: callerKeyInFlight > 0,
      caller_key_oldest_inflight_ms:
        oldestAdmittedAtMs === null ? null : Math.max(0, nowMs - oldestAdmittedAtMs),
    };
  }

  /**
   * Content-blind snapshot of who holds the GPU slots and who waits for one (INFER-638). Carries
   * key aliases, model ids, route labels and timings only — never request content. Covers work
   * admitted through this controller; direct backend or loopback traffic is not represented.
   */
  occupancy(trustedModel?: TrustedModelPredicate): AdmissionOccupancy {
    const nowMs = this.now();
    // Read-only: expired buckets are skipped here and dropped by the next recordRejection().
    const cutoff = this.monotonicNow() - ADMISSION_REJECTION_WINDOW_MS;
    const byReason = emptyRejectionCounts();
    for (const bucket of this.rejectionBuckets) {
      if (bucket.startMs + REJECTION_BUCKET_MS <= cutoff) continue;
      for (const reason of ADMISSION_REJECTION_REASONS) byReason[reason] += bucket.counts[reason];
    }
    const countSlots = (slots: Iterable<SlotMeta>) => {
      let owner = 0;
      let guest = 0;
      let background = 0;
      for (const s of slots) {
        if (s.kind === "background") background++;
        else if (s.activityLane === "owner") owner++;
        else if (s.activityLane === "guest") guest++;
      }
      return { owner, guest, background };
    };
    const countQueued = (waiters: readonly Waiter[]) => {
      let owner = 0;
      let guest = 0;
      for (const w of waiters) {
        const activityLane = w.req.activityLane ?? w.req.lane;
        if (activityLane === "owner") owner++;
        else if (activityLane === "guest") guest++;
      }
      return { owner, guest };
    };
    const gpuSlots = countSlots(this.slots.values());
    const gpuQueued = countQueued(this.ownerWaiters);
    let totalOwnerInflight = gpuSlots.owner;
    let totalGuestInflight = gpuSlots.guest;
    let totalOwnerQueued = gpuQueued.owner;
    let totalGuestQueued = gpuQueued.guest;
    for (const lane of this.lanes) {
      const ls = countSlots(lane.slots.values());
      const lq = countQueued(lane.ownerWaiters);
      totalOwnerInflight += ls.owner;
      totalGuestInflight += ls.guest;
      totalOwnerQueued += lq.owner;
      totalGuestQueued += lq.guest;
    }
    return {
      observedAt: new Date(nowMs).toISOString(),
      coverage: "gateway_admitted_only",
      maxInflight: this.maxInflight,
      inflight: this.inflight,
      maintenance: this.effectiveMaintenanceScope(),
      modelHold: this.modelHoldStatus(trustedModel),
      activity: {
        ownerActive: totalOwnerInflight > 0 || totalOwnerQueued > 0,
        guestActive: totalGuestInflight > 0 || totalGuestQueued > 0,
        ownerInflight: gpuSlots.owner,
        guestInflight: gpuSlots.guest,
        backgroundInflight: gpuSlots.background,
        ownerQueued: gpuQueued.owner,
        guestQueued: gpuQueued.guest,
        totalOwnerInflight,
        totalGuestInflight,
      },
      slots: this.slotViews(nowMs, trustedModel),
      queued: this.queuedViews(nowMs, trustedModel),
      queuedTotal: this.ownerWaiters.length,
      lanes: this.lanes.map((lane) => ({
        lane: lane.laneName,
        maxInflight: lane.maxInflight,
        inflight: lane.inflight,
        slots: lane.slotViews(nowMs, trustedModel),
        queued: lane.queuedViews(nowMs, trustedModel),
        queuedTotal: lane.ownerWaiters.length,
      })),
      rejections: {
        windowSeconds: ADMISSION_REJECTION_WINDOW_MS / 1000,
        total: ADMISSION_REJECTION_REASONS.reduce((sum, reason) => sum + byReason[reason], 0),
        byReason,
      },
    };
  }

  /**
   * Content-blind live active & waiting attribution for `GET /ops/summary` (INFER-780).
   * Spans the main GPU controller and every linked lane, using each request's true `activityLane`
   * so guest async image jobs scheduled via the owner-lane worker still appear as `tier: "guest"`
   * with `client: null`. Never exposes key aliases, hashes, or content; untrusted models collapse
   * to `"unknown"` via `trustedModel`.
   */
  liveActivity(trustedModel?: TrustedModelPredicate): M5LiveActivity {
    const nowMs = this.now();
    const activeEntries: Array<{ admittedAtMs: number; id: number; item: LiveActivityActiveItem }> = [];
    const waitingEntries: Array<{ enqueuedAtMs: number; id: number; item: LiveActivityWaitingItem }> = [];

    for (const controller of [this, ...this.lanes]) {
      for (const s of controller.slots.values()) {
        if (s.kind === "background") continue;
        if (s.activityLane !== "owner" && s.activityLane !== "guest") continue;
        activeEntries.push({
          admittedAtMs: s.admittedAtMs,
          id: s.id,
          item: {
            tier: s.activityLane,
            client: s.activityLane === "owner" ? s.client : null,
            model: displayModel(s.model, trustedModel),
            route: s.route ?? "unknown",
            elapsedMs: Math.max(0, nowMs - s.admittedAtMs),
          },
        });
      }
      for (const w of controller.ownerWaiters) {
        const tier = w.req.activityLane ?? w.req.lane;
        if (tier !== "owner" && tier !== "guest") continue;
        const rawModel = w.req.displayModel !== undefined ? w.req.displayModel : w.req.requestedModel;
        waitingEntries.push({
          enqueuedAtMs: w.enqueuedAtMs,
          id: w.id,
          item: {
            tier,
            client: tier === "owner" ? (w.req.client ?? null) : null,
            model: displayModel(rawModel, trustedModel),
            route: w.req.route ?? "unknown",
            waitMs: Math.max(0, nowMs - w.enqueuedAtMs),
          },
        });
      }
    }

    activeEntries.sort((a, b) => a.admittedAtMs - b.admittedAtMs || a.id - b.id);
    waitingEntries.sort((a, b) => a.enqueuedAtMs - b.enqueuedAtMs || a.id - b.id);
    return {
      active: activeEntries.map((entry) => entry.item),
      waiting: waitingEntries.slice(0, ADMISSION_QUEUE_VIEW_LIMIT).map((entry) => entry.item),
    };
  }

  private slotViews(nowMs: number, trustedModel: TrustedModelPredicate | undefined): AdmissionSlotView[] {
    return [...this.slots.values()]
      .sort((a, b) => a.admittedAtMs - b.admittedAtMs || a.id - b.id)
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        lane: s.lane,
        key: s.key,
        client: s.activityLane === "owner" ? s.client : null,
        model: displayModel(s.model, trustedModel),
        route: s.route,
        admittedAt: new Date(s.admittedAtMs).toISOString(),
        ageMs: Math.max(0, nowMs - s.admittedAtMs),
        queued: s.queued,
      }));
  }

  private queuedViews(nowMs: number, trustedModel: TrustedModelPredicate | undefined): AdmissionQueuedView[] {
    return this.ownerWaiters.slice(0, ADMISSION_QUEUE_VIEW_LIMIT).map((w, index) => {
      const meta = slotMeta(w.id, w.req, w.enqueuedAtMs, false);
      let liveCap = w.keyMaxParallel;
      if (w.req.resolveKeyMaxParallel !== undefined) {
        try {
          liveCap = w.req.resolveKeyMaxParallel() ?? w.keyMaxParallel;
        } catch {
          liveCap = 0;
        }
      }
      return {
        id: w.id,
        position: index,
        lane: w.req.lane,
        key: meta.key,
        client: meta.activityLane === "owner" ? meta.client : null,
        model: displayModel(meta.model, trustedModel),
        route: meta.route,
        enqueuedAt: new Date(w.enqueuedAtMs).toISOString(),
        waitMs: Math.max(0, nowMs - w.enqueuedAtMs),
        keyCapped: w.keyId !== undefined && (this.keyInflight.get(w.keyId) ?? 0) >= liveCap,
      };
    });
  }

  private state(): AdmissionState {
    const scope = this.effectiveMaintenanceScope();
    const held = this.activeModelHold();
    return {
      maxInflight: this.maxInflight,
      inflight: this.inflight,
      ownerQueued: this.ownerWaiters.length,
      activeModel: this.activeModel,
      maintenanceMode: scope !== "off",
      maintenanceScope: scope === "off" ? undefined : scope,
      ...(held === null ? {} : { modelHold: { serves: held.serves, retryAfterSeconds: this.modelHoldRetryAfter(held) } }),
    };
  }

  /**
   * Toggle bench / maintenance mode (issue #108). When on, new GUEST admissions are refused
   * (503 + Retry-After); owner traffic is unaffected and already-admitted guests run to
   * completion (we never abort in-flight work). Idempotent. Returns the resulting state.
   *
   * `ttlMs` (#105 follow-up) bounds how long "on" stays engaged even if nobody ever calls this
   * again with `false` — the safety net for an unattended job that crashes mid-window. Omit for
   * the original unlimited-duration behavior (a human/script is expected to turn it back off).
   * Each call replaces any previous TTL rather than stacking; turning off always clears it.
   */
  setMaintenanceMode(
    on: boolean,
    ttlMs?: number,
    scope: MaintenanceScope = "guest"
  ): boolean {
    this.maintenanceMode = on;
    this.maintenanceScope = on ? scope : "guest";
    this.maintenanceExpiresAtMs = on && ttlMs !== undefined ? this.now() + ttlMs : null;
    clearTimeout(this.guestWake);
    if (on && ttlMs !== undefined && this.gpuLanes().length > 0) {
      // Guests can wait in a GPU lane, and a fence that expires tells nobody.
      this.guestWake = setTimeout(() => { for (const lane of this.gpuLanes()) lane.drainQueue(); },
        // Past the deadline by a margin: the timer and the fence read different clocks. Capped at setTimeout's limit.
        Math.min(ttlMs + 50, 2 ** 31 - 1));
      this.guestWake.unref();
    }
    if (!on) {
      this.drainQueue();
      // Lanes keep their own queues; a lifted fence must wake them too (INFER-597).
      for (const lane of this.lanes) lane.drainQueue();
    }
    return this.effectiveMaintenanceMode();
  }

  /**
   * The exclusive window's own fence, beside the operator's `setMaintenanceMode` one, so that neither
   * shortens or lifts the other (INFER-606). `ttlMs` is the backstop; null lifts the window's fence.
   */
  setWindowFence(ttlMs: number | null): void {
    this.windowFenceExpiresAtMs = ttlMs === null ? null : this.now() + ttlMs;
    if (ttlMs === null && this.effectiveMaintenanceScope() !== "exclusive") {
      this.drainQueue();
      for (const lane of this.lanes) lane.drainQueue();
    }
  }

  /**
   * INFER-700: reserve the GPU lane for one model, or for one owner key with any model (INFER-751), until
   * a deadline. From this call on, guests and every other owner request are refused; owners already
   * queued with one are refused at once and background work is aborted. Admitted requests run to
   * completion, so the caller starts its own work only when the status says `ready`. Kept apart from both maintenance fences: neither lifts
   * the other. Linked CPU lanes are not covered, because they never load a GPU model; a GPU lane is (INFER-746).
   * Extending the active hold keeps its id; a hold for another model or key must be lifted first.
   */
  setModelHold(serves: ModelHoldFor, ttlMs: number): ModelHoldStatus {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MODEL_HOLD_MAX_MS) {
      throw new RangeError("a model hold needs a deadline within 48 hours");
    }
    const active = this.activeModelHold();
    if (active !== null && !sameHold(active.serves, serves)) {
      throw new ModelHoldConflictError("a model hold for another model or key is active");
    }
    const nowMs = this.now();
    // Used below instead of the field: a very short hold can end before this call returns.
    const hold = {
      id: active?.id ?? randomUUID(),
      serves,
      startedAtMs: active?.startedAtMs ?? nowMs,
      expiresAtMs: nowMs + ttlMs,
      deadlineMs: this.monotonicNow() + ttlMs,
    };
    this.modelHold = hold;
    this.background?.abort();
    // drainQueue() only walks the queue while a slot is free, so sweep it here.
    const rejection = this.modelHoldRejectionOf(hold);
    const held = [this, ...this.gpuLanes()];
    for (const controller of held) controller.refuseWaitersNotServed(serves, rejection);
    const status = this.modelHoldStatusOf(hold);
    for (const controller of held) controller.drainQueue();
    return status;
  }

  private refuseWaitersNotServed(serves: ModelHoldFor, rejection: AdmissionRejected): void {
    const served = (w: Waiter): boolean => w.req.lane === "owner" && holdServes(serves, w.req.requestedModel, w.keyId);
    const refused = this.ownerWaiters.filter((w) => !served(w));
    this.ownerWaiters = this.ownerWaiters.filter(served);
    for (const w of refused) {
      w.cleanup();
      if (w.req.internalRetry !== true) this.recordRejection("model_hold");
      w.reject(rejection);
    }
  }

  /** Lift the hold. Nothing waits on it, so nothing needs waking. */
  clearModelHold(): void {
    this.modelHold = null;
  }

  modelHoldActive(): boolean {
    return this.activeModelHold() !== null;
  }

  /** The active hold, or null. A model id is shown only when `trusted` (if given) vouches for it. */
  modelHoldStatus(trusted?: TrustedModelPredicate): ModelHoldStatus | null {
    const held = this.activeModelHold();
    return held === null ? null : this.modelHoldStatusOf(held, trusted);
  }

  private modelHoldStatusOf(held: NonNullable<AdmissionController["modelHold"]>, trusted?: TrustedModelPredicate): ModelHoldStatus {
    let otherInflight = this.pendingUnloads;
    for (const controller of [this, ...this.gpuLanes()]) {
      for (const slot of controller.slots.values()) if (!holdServes(held.serves, slot.model, slot.keyId)) otherInflight++;
    }
    return {
      id: held.id,
      model: "key" in held.serves ? null : trusted === undefined ? held.serves.model : displayModel(held.serves.model, trusted),
      key: "key" in held.serves ? held.serves.key : null,
      startedAt: new Date(held.startedAtMs).toISOString(),
      expiresAt: new Date(held.expiresAtMs).toISOString(),
      otherInflight,
      ready: otherInflight === 0,
    };
  }

  /** Register an operator unload before it is sent; null while a hold forbids it. Call the result when it settles. */
  beginUnload(): (() => void) | null {
    if (this.modelHoldActive()) return null;
    this.pendingUnloads++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.pendingUnloads--;
    };
  }

  /** The refusal every surface gives while a hold is active, or null without one: one read decides both. */
  modelHoldRefusal(): AdmissionRejected | null {
    const held = this.activeModelHold();
    return held === null ? null : this.modelHoldRejectionOf(held);
  }

  /** Names no model, key or project. */
  private modelHoldRejectionOf(held: NonNullable<AdmissionController["modelHold"]>): AdmissionRejected {
    return new AdmissionRejected(
      this.modelHoldRetryAfter(held),
      "model_hold",
      `The server is reserved for a long evaluation run until ${new Date(held.expiresAtMs).toISOString()} at the latest and does not take this request meanwhile. This is not a problem with your request.`,
    );
  }

  private activeModelHold(): NonNullable<AdmissionController["modelHold"]> | null {
    if (this.gpuLane !== null) return this.maintenanceSource!.activeModelHold();
    if (this.modelHold !== null && this.monotonicNow() >= this.modelHold.deadlineMs) this.modelHold = null;
    return this.modelHold;
  }

  private modelHoldRetryAfter(held: NonNullable<AdmissionController["modelHold"]>): number {
    const remaining = Math.ceil((held.deadlineMs - this.monotonicNow()) / 1000);
    return Math.min(MODEL_HOLD_RETRY_AFTER_MAX_S, Math.max(1, remaining));
  }

  private windowFenceActive(): boolean {
    return this.windowFenceExpiresAtMs !== null && this.now() <= this.windowFenceExpiresAtMs;
  }

  /** Whether maintenance/bench mode is currently engaged. */
  isMaintenanceMode(): boolean {
    return this.effectiveMaintenanceMode();
  }

  snapshot(): AdmissionState {
    return this.state();
  }

  /** `snapshot()` with the work and slots of linked GPU lanes added: everything admitted to the GPU. */
  gpuSnapshot(): AdmissionState {
    const state = this.state();
    for (const lane of this.gpuLanes()) {
      state.inflight += lane.inflight;
      state.ownerQueued += lane.ownerWaiters.length;
      state.maxInflight += lane.maxInflight;
    }
    return state;
  }

  /**
   * Records the model currently resident, feeding the wouldSwapModel telemetry hook.
   * INTENTIONALLY UNWIRED in v1: the M5 topology delegates model swapping to llama-swap
   * (gateway → llama-swap → llama-server), so the gateway neither swaps models nor reliably
   * knows the resident set. Wiring this from release() would track a stale value — worse than
   * tracking nothing. Kept (with test coverage) for a future gateway-owned-swap topology; see
   * ADR-004 follow-up #3.
   */
  setActiveModel(model: string | null): void {
    this.activeModel = model;
  }
}
