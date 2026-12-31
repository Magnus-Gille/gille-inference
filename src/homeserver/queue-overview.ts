/**
 * INFER-753: what runs and waits on the M5, for `GET /ops/queue` (Heimdall's M5 page).
 *
 * Two kinds of source: the host observer's snapshot (the heavy-job queue and the eval queue, both
 * outside the gateway) and the gateway's own jobs, model calls and closures. The result is a
 * closed projection for a monitor key: project and plan names, trusted model ids, states, counts
 * and times. Never a prompt, an answer, a job id or a key alias. The gateway's own jobs also carry
 * the owner's project label (INFER-805); a guest's never do. A source that could not be read is
 * named in `unknown`, so an empty list is never mistaken for an idle machine.
 */
import { HOST_SNAPSHOT_STALE_SECONDS, loadObserverSnapshot, type ObserverSnapshot } from "./host-snapshot.js";
import { OWNER_CLIENT_HEADER_RE } from "./gateway-principal.js";
import type { ModelHoldStatus } from "./admission.js";

const MAX_ITEMS = 100;
const MAX_PLANNED = 10;
const LABEL = /^[A-Za-z0-9._+:/-]{1,100}$/;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);
const label = (v: unknown): string | null => (typeof v === "string" && LABEL.test(v) ? v : null);
const client = (v: unknown): string | null => (typeof v === "string" && OWNER_CLIENT_HEADER_RE.test(v) ? v : null);
const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
/** Epoch seconds from the observer as ISO time; null for anything no clock could have said. */
const iso = (v: unknown): string | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1e11 ? new Date(v * 1000).toISOString() : null;

export type QueueSource = "evals" | "jobs" | "ask" | "delegate" | "image" | "code_loop";

export interface QueueItem {
  source: QueueSource;
  /** Eval plan, project of a heavy job, or image model; null where the source has no public name. */
  name: string | null;
  /**
   * Project an owner named for a gateway job, else the program that sent it (its User-Agent). Null
   * for guests, for an unlabelled caller, and for work outside the gateway, whose project is `name`.
   */
  client: string | null;
  /** `unknown`: the queue lists it, but its state could not be read. */
  state: "running" | "waiting" | "unknown";
  queuedAt: string | null;
  startedAt: string | null;
  /** Latest end of a running heavy job. */
  endsBy: string | null;
  /** Why it waits, when the source says: a short code such as `evals_paused` or `no_free_slot`. */
  waitsFor: string | null;
  /** Tasks finished of tasks submitted, for a batch. */
  progress: { done: number; total: number } | null;
}

export interface QueueOverview {
  schema: "m5-queue/v1";
  generatedAt: string;
  /** Running first, then waiting in each queue's own order. At most 100; `total` counts all. */
  items: QueueItem[];
  total: number;
  /** Admitted model calls right now, those of the listed jobs included: not to be added to `items`. */
  modelCalls: { running: number; waiting: number };
  /** What holds work back right now. `name` is the held model, null for a held key. */
  blocks: { kind: "maintenance" | "model_hold" | "key_hold" | "evals_paused"; name: string | null; since: string | null; until: string | null }[];
  planned: { action: "evals_resume" | "evals_pause"; at: string }[];
  /** Sources that could not be read: their work may exist and is not listed. */
  unknown: ("jobs" | "evals" | "evals_plan")[];
}

export interface GatewayQueueState {
  ask: { state: string; tasks: number; done: number; createdAt: string; startedAt: string | null; client: string | null }[];
  delegate: { state: string; createdAt: string; startedAt: string | null; client: string | null }[];
  image: { total: number; jobs: { model: string; state: string; createdAt: string; client: string | null }[] };
  codeLoopActive: boolean;
  modelCalls: { running: number; waiting: number };
  modelHold: ModelHoldStatus | null;
  /** `off`, or the active fence; the times are known for an exclusive window only. */
  maintenance: { scope: string; startedAt: string | null; expiresAt: string | null };
}

const item = (source: QueueSource, name: string | null, state: QueueItem["state"], more: Partial<QueueItem> = {}): QueueItem =>
  ({ source, name, client: null, state, queuedAt: null, startedAt: null, endsBy: null, waitsFor: null, progress: null, ...more });
const jobState = (state: string): QueueItem["state"] => (state === "running" ? "running" : "waiting");

export function buildQueueOverview(observer: ObserverSnapshot | { problem: string }, own: GatewayQueueState, nowMs: number): QueueOverview {
  const items: QueueItem[] = [];
  const blocks: QueueOverview["blocks"] = [];
  const planned: QueueOverview["planned"] = [];
  const unknown: QueueOverview["unknown"] = [];
  let hidden = 0;

  // A snapshot from the future is as unusable as an old one: a stopped observer would look alive.
  const usable = !("problem" in observer) && !observer.stale
    && (observer.snap["generated_epoch"] as number) - nowMs / 1000 <= HOST_SNAPSHOT_STALE_SECONDS;
  const snap = usable ? (observer as ObserverSnapshot).snap : {};

  const jobs = rec(snap["jobs"]);
  if (jobs["status"] === "ok") {
    const waiting = list(jobs["queue"]);
    for (const r of list(jobs["running"])) {
      items.push(item("jobs", label(r["project"]), "running", { startedAt: iso(r["started_at"]), endsBy: iso(r["deadline"]) }));
    }
    waiting.forEach((r, i) => items.push(item("jobs", label(r["project"]), "waiting", {
      queuedAt: iso(r["enqueued_at"]), waitsFor: i === 0 ? label(jobs["blocked"]) : null,
    })));
    hidden += Math.max(0, count(jobs["queued_total"]) - waiting.length);
  } else if (jobs["status"] !== "absent") unknown.push("jobs");

  const evals = rec(snap["evals"]);
  if (evals["status"] === "ok") {
    const plans = list(evals["plans"]);
    const paused = evals["paused"] === true;
    for (const p of plans) {
      const state = p["state"] === "running" ? "running" : p["state"] === "queued" || p["state"] === "waiting" ? "waiting" : "unknown";
      items.push(item("evals", label(p["name"]), state, {
        queuedAt: iso(p["queued_at"]), startedAt: iso(p["started_at"]), waitsFor: state === "waiting" && paused ? "evals_paused" : null,
      }));
    }
    hidden += Math.max(0, count(evals["plans_total"]) - plans.length);
    if (paused) blocks.push({ kind: "evals_paused", name: null, since: null, until: null });
    if (!Array.isArray(evals["planned"])) unknown.push("evals_plan");
    for (const p of list(evals["planned"]).slice(0, MAX_PLANNED)) {
      const at = iso(p["at"]);
      const action = p["action"] === "resume" ? "evals_resume" : p["action"] === "pause" ? "evals_pause" : null;
      // The snapshot is up to a few minutes old: a switch that has just happened is no plan.
      if (at !== null && action !== null && Date.parse(at) > nowMs) planned.push({ action, at });
    }
  } else if (evals["status"] !== "absent") unknown.push("evals");

  for (const j of own.ask) {
    items.push(item("ask", null, jobState(j.state), { client: client(j.client), queuedAt: j.createdAt, startedAt: j.startedAt, progress: { done: j.done, total: j.tasks } }));
  }
  for (const j of own.delegate) items.push(item("delegate", null, jobState(j.state), { client: client(j.client), queuedAt: j.createdAt, startedAt: j.startedAt }));
  for (const j of own.image.jobs) items.push(item("image", label(j.model), jobState(j.state), { client: client(j.client), queuedAt: j.createdAt }));
  hidden += Math.max(0, own.image.total - own.image.jobs.length);
  if (own.codeLoopActive) items.push(item("code_loop", null, "running"));

  if (own.maintenance.scope !== "off") {
    blocks.push({ kind: "maintenance", name: null, since: own.maintenance.startedAt, until: own.maintenance.expiresAt });
  }
  if (own.modelHold !== null) {
    // INFER-751: the alias of a held key stays with GET /admin/maintenance/model-hold.
    const { model, startedAt, expiresAt } = own.modelHold;
    blocks.push({ kind: model === null ? "key_hold" : "model_hold", name: label(model), since: startedAt, until: expiresAt });
  }

  const order = { running: 0, waiting: 1, unknown: 2 };
  items.sort((a, b) => order[a.state] - order[b.state]); // stable: each queue keeps its own order
  return {
    schema: "m5-queue/v1",
    generatedAt: new Date(nowMs).toISOString(),
    items: items.slice(0, MAX_ITEMS),
    total: items.length + hidden,
    modelCalls: own.modelCalls,
    blocks,
    planned,
    unknown,
  };
}

export async function readQueueOverview(own: () => GatewayQueueState, options: { dir?: string; nowMs?: number } = {}): Promise<QueueOverview> {
  const observer = await loadObserverSnapshot(options);
  return buildQueueOverview(observer, own(), options.nowMs ?? Date.now());
}
