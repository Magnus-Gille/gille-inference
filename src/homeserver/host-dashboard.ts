/**
 * INFER-601: the data behind the owner's host overview (GET /host, src/homeserver/host.html).
 *
 * It reads the same observer files as `host_snapshot` (docs/m5-observe.md) and collects nothing
 * itself. The report is a closed projection: only the fields the page shows, each checked for type
 * and bounded, so a new snapshot field never reaches the page by accident. Free text is the
 * observer's own content-blind alert text and vetted labels.
 */
import { join } from "node:path";
import { HOST_SNAPSHOT_STALE_SECONDS, hostSnapshotTestHooks, loadObserverSnapshot, notNewerThan, readLastLines } from "./host-snapshot.js";

const HISTORY_HOURS = 48;
/** One point per bucket holds the worst sample in it, so a short dip in free memory stays visible. */
const BUCKET_SECONDS = 600;
const GROWTH_HOURS = 24;
const MAX_HISTORY_LINES = 2_880;
const MAX_TRANSITIONS = 40;
const MAX_ALERTS_SHOWN = 100;
const MAX_ROWS = 60;
const MAX_LISTENERS = 200;
const SCOPE_ORDER = ["all", "lan-or-other", "tailnet", "loopback"];

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown, max = 300): string | null => (typeof v === "string" ? v.slice(0, max) : null);
const sum = (values: (number | null)[]): number | null => {
  const known = values.filter((v): v is number => v !== null);
  return known.length === 0 ? null : Math.round(known.reduce((a, b) => a + b, 0) * 10) / 10;
};

export interface HistoryPoint {
  /** Bucket start, epoch seconds. */
  t: number;
  /** Lowest MemAvailable, highest swap and highest GTT in the bucket, in GiB. */
  mem: number | null;
  swap: number | null;
  gtt: number | null;
}

export interface HostDashboard {
  status: "ok";
  generated_at: string | null;
  generated_epoch: number;
  age_seconds: number;
  stale: boolean;
  /** Missing or doubtful evidence: `alerts_cut`, `alerts_log`, `history_log`, `history_stale`, `processes`, `listeners`. */
  gaps: string[];
  memory: { total_gib: number | null; available_gib: number | null; swap_used_gib: number | null; swap_total_gib: number | null; swap_used_pct: number | null; limit_gib: number | null };
  gpu: { gtt_used_gib: number | null; gtt_total_gib: number | null; busy_pct: number | null };
  load: string[];
  alerts: { severity: string; kind: string | null; text: string }[];
  /** The observer publishes a bounded list; with `alerts_cut` in `gaps` both totals are minimums. */
  alerts_total: number;
  critical_total: number;
  transitions: { time: string | null; event: string; severity: string | null; text: string }[];
  history: { bucket_seconds: number; hours: number; points: HistoryPoint[] };
  /** Processes outside supervised units, largest first; growth against the oldest sample in 24 h.
   *  null when the snapshot has no process list (unknown, not "none"); `listeners` likewise. */
  unsupervised: { pid: number; program: string; user: string | null; origin: string | null; unit: string | null; rss_mib: number; gpu: boolean; growth_mib: number | null; growth_hours: number | null }[] | null;
  unsupervised_total: number;
  listeners: { scope: string; address: string; program: string | null; user: string | null; unit: string | null; supervised: boolean | null }[] | null;
  listeners_total: number;
  /** null when the kernel journal could not be read (unknown, not "none"). */
  oom_kills: { time: string | null; program: string | null; unit: string | null; rss_mib: number | null }[] | null;
}

/**
 * A loaded model, added to the report by the gateway from its own live observation (INFER-376), not
 * from the observer's files. `state` "ready" means loaded; `activity` says whether it is working.
 */
export interface HostModel {
  model: string;
  state: string;
  activity: "active" | "idle" | "unknown";
  active_count: number | null;
}

export type HostDashboardResult = HostDashboard | { status: "unavailable"; reason: string };

const minOf = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));
const maxOf = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));

export function bucketHistory(samples: unknown[], nowSeconds: number): HistoryPoint[] {
  const buckets = new Map<number, HistoryPoint>();
  for (const s of samples.map(rec)) {
    const at = Date.parse(str(s["t"]) ?? "") / 1000;
    if (!Number.isFinite(at) || at < nowSeconds - HISTORY_HOURS * 3600 || at > nowSeconds) continue;
    const t = Math.floor(at / BUCKET_SECONDS) * BUCKET_SECONDS;
    const gtt = Array.isArray(s["gtt_gib"]) ? sum(s["gtt_gib"].map(num)) : null;
    const p = buckets.get(t) ?? { t, mem: null, swap: null, gtt: null };
    buckets.set(t, {
      t,
      mem: minOf(p.mem, num(s["mem_avail_gib"])),
      swap: maxOf(p.swap, num(s["swap_gib"])),
      gtt: maxOf(p.gtt, gtt),
    });
  }
  return [...buckets.values()].sort((a, b) => a.t - b.t);
}

/**
 * `pid program user` -> its oldest history sample of the last 24 h, never one from before the
 * process with that pid started (`starts`): pids are reused, and always after a reboot.
 */
function firstSeen(samples: unknown[], nowSeconds: number, starts: Map<number, number>): Map<string, { at: number; rss: number }> {
  const first = new Map<string, { at: number; rss: number }>();
  for (const s of samples.map(rec)) {
    const at = Date.parse(str(s["t"]) ?? "") / 1000;
    if (!Number.isFinite(at) || at < nowSeconds - GROWTH_HOURS * 3600 || at > nowSeconds || !Array.isArray(s["unsupervised"])) continue;
    for (const row of s["unsupervised"] as unknown[]) {
      if (!Array.isArray(row)) continue;
      const start = starts.get(num(row[0]) ?? -1);
      if (start === undefined || at < start) continue;
      const rss = num(row[3]);
      const key = JSON.stringify([row[0], row[1], row[2]]);
      const known = first.get(key);
      if (rss !== null && (known === undefined || at < known.at)) first.set(key, { at, rss });
    }
  }
  return first;
}

export async function readHostDashboard(options: { dir?: string; nowMs?: number } = {}): Promise<HostDashboardResult> {
  const nowMs = options.nowMs ?? Date.now();
  const loaded = await loadObserverSnapshot({ ...options, nowMs });
  if ("problem" in loaded) return { status: "unavailable", reason: loaded.problem };
  const { dir, snap, ageSeconds, stale } = loaded;
  // Without its alert list a snapshot cannot say that there are no alerts.
  if (!Array.isArray(snap["alerts"])) return { status: "unavailable", reason: "the snapshot has no alert list" };
  if (hostSnapshotTestHooks.afterSnapshotRead !== undefined) await hostSnapshotTestHooks.afterSnapshotRead();
  const generated = snap["generated_epoch"] as number;
  // After a clock step back a dead observer's last snapshot would look fresh until the clock catches up.
  if (generated - nowMs / 1000 > HOST_SNAPSHOT_STALE_SECONDS) return { status: "unavailable", reason: "the snapshot is dated in the future; check the clock and the observer" };
  // A sample from a newer run than the snapshot is left out, like a newer transition.
  const notNewerSample = (e: unknown): boolean => !(Date.parse(str(rec(e)["t"]) ?? "") / 1000 > generated);
  const [transitions, history] = await Promise.all([
    readLastLines(join(dir, "alerts.jsonl"), MAX_TRANSITIONS, notNewerThan(snap)),
    readLastLines(join(dir, "history.jsonl"), MAX_HISTORY_LINES, notNewerSample),
  ]);
  const entries = "lines" in transitions ? transitions.lines : [];
  const samples = "lines" in history ? history.lines : [];
  const points = bucketHistory(samples, generated);

  const gaps: string[] = [];
  // An empty or absent alerts log means that nothing has been raised yet, unless the snapshot or the
  // history names an alert: then the log has been lost.
  const raised = [snap, ...samples.map(rec)].some((s) => Array.isArray(s["alerts"]) && s["alerts"].length > 0);
  if (transitions.status === "unreadable" || transitions.status === "partial" || (entries.length === 0 && raised)) gaps.push("alerts_log");
  if (history.status !== "ok" || samples.length === 0) gaps.push("history_log");
  const newest = Date.parse(str(rec(samples.at(-1))["t"]) ?? "") / 1000;
  if (samples.length > 0 && !(generated - newest <= HOST_SNAPSHOT_STALE_SECONDS)) gaps.push("history_stale");

  const memory = rec(snap["memory"]);
  const cards = list(snap["gpu"]);
  // The observer's own marker for a cut list (collect.py) says something about the list and is no alert.
  const published = list(snap["alerts"]);
  const alerts = published.filter((a) => a["key"] !== "alerts-truncated");
  if (alerts.length < published.length) gaps.unshift("alerts_cut");
  if (!Array.isArray(snap["processes"])) gaps.push("processes");
  if (!Array.isArray(snap["listeners"])) gaps.push("listeners");
  const loose = list(snap["processes"])
    .filter((p) => p["supervised"] !== true && num(p["pid"]) !== null)
    .sort((a, b) => (num(b["rss_mib"]) ?? 0) - (num(a["rss_mib"]) ?? 0));
  const starts = new Map(loose.flatMap((p) => {
    const start = num(p["start"]);
    return start === null ? [] : [[p["pid"] as number, start] as const];
  }));
  const first = firstSeen(samples, generated, starts);
  // Widest exposure first, before the cap: an unknown scope counts as the widest.
  const listeners = list(snap["listeners"])
    .sort((a, b) => SCOPE_ORDER.indexOf(String(a["scope"])) - SCOPE_ORDER.indexOf(String(b["scope"])));
  return {
    status: "ok",
    generated_at: str(snap["generated_at"], 40),
    generated_epoch: generated,
    age_seconds: ageSeconds,
    stale,
    gaps,
    memory: {
      total_gib: num(memory["total_gib"]),
      available_gib: num(memory["available_gib"]),
      swap_used_gib: num(memory["swap_used_gib"]),
      swap_total_gib: num(memory["swap_total_gib"]),
      swap_used_pct: num(memory["swap_used_pct"]),
      limit_gib: num(rec(snap["policy"])["mem_available_min_gib"]),
    },
    gpu: {
      gtt_used_gib: sum(cards.map((c) => num(c["gtt_used_gib"]))),
      gtt_total_gib: sum(cards.map((c) => num(c["gtt_total_gib"]))),
      busy_pct: cards.map((c) => num(c["busy_pct"])).reduce(maxOf, null),
    },
    load: Array.isArray(snap["loadavg"]) ? snap["loadavg"].slice(0, 3).map((v) => String(v).slice(0, 12)) : [],
    alerts: alerts
      .map((a) => ({ severity: a["severity"] === "critical" ? "critical" : "warning", kind: str(a["kind"], 60), text: str(a["text"]) ?? str(a["key"]) ?? "?" }))
      .sort((a, b) => Number(b.severity === "critical") - Number(a.severity === "critical"))
      .slice(0, MAX_ALERTS_SHOWN),
    alerts_total: alerts.length,
    critical_total: alerts.filter((a) => a["severity"] === "critical").length,
    transitions: entries.map(rec).reverse().map((e) => ({
      time: str(e["time"], 40),
      event: e["event"] === "cleared" ? "cleared" : "raised",
      severity: str(e["severity"], 20),
      text: str(e["text"]) ?? str(e["key"]) ?? "?",
    })),
    history: { bucket_seconds: BUCKET_SECONDS, hours: HISTORY_HOURS, points },
    unsupervised: !Array.isArray(snap["processes"]) ? null : loose.slice(0, MAX_ROWS).map((p) => {
      const rss = num(p["rss_mib"]) ?? 0;
      const from = first.get(JSON.stringify([p["pid"], p["comm"], p["user"]]));
      return {
        pid: num(p["pid"]) as number,
        program: str(p["comm"], 80) ?? "?",
        user: str(p["user"], 80),
        origin: str(p["origin"], 40),
        unit: str(p["unit"], 200),
        rss_mib: rss,
        gpu: p["gpu"] !== null && p["gpu"] !== undefined && p["gpu"] !== false,
        growth_mib: from === undefined ? null : Math.round(rss - from.rss),
        growth_hours: from === undefined ? null : Math.max(0, Math.round((generated - from.at) / 360) / 10),
      };
    }),
    unsupervised_total: loose.length,
    listeners: !Array.isArray(snap["listeners"]) ? null : listeners.slice(0, MAX_LISTENERS).map((l) => ({
      scope: str(l["scope"], 20) ?? "?",
      address: `${str(l["proto"], 8) ?? "?"} ${str(l["addr"], 80) ?? "?"}:${num(l["port"]) ?? "?"}`,
      program: str(l["comm"], 80),
      user: str(l["user"], 80),
      unit: str(l["unit"], 200),
      supervised: typeof l["supervised"] === "boolean" ? l["supervised"] : null,
    })),
    listeners_total: listeners.length,
    oom_kills: Array.isArray(snap["oom_kills"])
      ? list(snap["oom_kills"]).slice(-20).reverse().map((e) => ({
          time: str(e["time"], 40), program: str(e["comm"], 80), unit: str(e["unit"], 200), rss_mib: num(e["anon_rss_mib"]),
        }))
      : null,
  };
}
