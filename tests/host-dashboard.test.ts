import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { initDb } from "../src/db.js";
import { resetConfig } from "../src/homeserver/config.js";
import { startGateway } from "../src/homeserver/gateway.js";
import { bucketHistory, readHostDashboard, type HostDashboard, type HostModel } from "../src/homeserver/host-dashboard.js";
import { mintKey, revokeKey, type KeyDefaults, type KeyScope, type Tier } from "../src/homeserver/keystore.js";
import { acquireHostSnapshotSlot, HOST_SNAPSHOT_MAX_CONCURRENT, hostSnapshotTestHooks, releaseSlotWhenSent } from "../src/homeserver/host-snapshot.js";

/**
 * INFER-601: the owner's host overview. GET /host is a page without data; GET /ops/host is the
 * data, for a minted owner key with scope agent or admin only. The page's own `host-core` script is
 * run from the shipped HTML, on a report built from fixture observer files.
 */
const EPOCH = Math.floor(Date.now() / 60_000) * 60;
const iso = (epoch: number) => new Date(epoch * 1000).toISOString().replace(".000Z", "Z");
const DEFAULTS: KeyDefaults = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };

let dir: string;

function snapshot(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "m5-observe/v1", host: "m5", generated_epoch: EPOCH, generated_at: iso(EPOCH), summary_text: "x",
    loadavg: ["1.10", "0.90", "0.80"],
    memory: { total_gib: 124.9, available_gib: 21.4, swap_used_gib: 3.2, swap_total_gib: 8, swap_used_pct: 40 },
    gpu: [{ card: "card1", gtt_used_gib: 71.5, gtt_total_gib: 110, vram_used_gib: 0.4, vram_total_gib: 0.5, busy_pct: 93 }],
    policy: { mem_available_min_gib: 16 },
    alerts: [
      { key: "swap-high", kind: "memory", severity: "warning", text: "swap 59 % used" },
      { key: "l", kind: "exposed_listener", severity: "critical", text: "<img src=x onerror=alert(1)> listens" },
    ],
    processes: [
      { pid: 10, comm: "llama-server", user: "llama", origin: "system-unit", unit: "llama-swap.service", supervised: true, rss_mib: 40_000, gpu: { uses_gpu: true } },
      { pid: 20, comm: "node", user: "magnus", origin: "tmux", unit: "tmux-spawn-1.scope", supervised: false, rss_mib: 900, start: EPOCH - 90_000, gpu: null, cmd: { program: "node", argc: 3 } },
      { pid: 30, comm: "python3", user: "magnus", origin: "login-session", unit: "session-4.scope", supervised: false, rss_mib: 3072, start: EPOCH - 90_000, gpu: { uses_gpu: true, gtt_mib: 100 } },
    ],
    listeners: [
      { proto: "tcp", addr: "127.0.0.1", port: 8091, scope: "loopback", comm: "llama-swap", user: "llama", unit: "llama-swap.service", supervised: true, pid: 9 },
      { proto: "tcp", addr: "0.0.0.0", port: 22, scope: "all", comm: null, user: "root", unit: null, supervised: null, pid: null },
      { proto: "tcp", addr: "100.64.0.10", port: 9000, scope: "tailnet", comm: "python3", user: "magnus", unit: "session-4.scope", supervised: false, pid: 30 },
    ],
    oom_kills: [{ time: iso(EPOCH - 7200), pid: 5, comm: "llama-server", uid: 994, unit: "x.service", anon_rss_mib: 51_200 }],
    sessions: [{ id: "4", remote_host: "100.64.1.2" }],
    ...extra,
  };
}
function files(snap: Record<string, unknown> = snapshot()): void {
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snap));
  writeFileSync(join(dir, "alerts.jsonl"), [
    { time: iso(EPOCH - 600), event: "raised", severity: "critical", key: "l", text: "listens" },
    { time: iso(EPOCH - 300), event: "cleared", key: "m", text: "MemAvailable 10 GiB" },
    { time: iso(EPOCH + 60), event: "raised", severity: "critical", key: "newer", text: "newer than the snapshot" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  // Two days, one sample a minute, with a three-hour hole and one short dip in free memory.
  const lines: string[] = [];
  for (let m = 2879; m >= 0; m--) {
    if (m > 1000 && m < 1180) continue;
    lines.push(JSON.stringify({
      t: iso(EPOCH - m * 60), mem_avail_gib: m === 300 ? 2.5 : 30, swap_gib: 3, gtt_gib: [70, 1.5],
      unsupervised: m < 600 ? [[30, "python3", "magnus", 1024 + (600 - m)], [20, "node", "magnus", 1000]] : [],
    }));
  }
  writeFileSync(join(dir, "history.jsonl"), lines.join("\n") + "\n");
}

interface Core {
  verdict(r: HostDashboard): { level: string; text: string };
  tiles(r: HostDashboard): { label: string; value: string; note: string }[];
  niceMax(v: number): { max: number; step: number };
  series(r: HostDashboard, field: string, hours: number, limit: number | null): { points: { t: number; v: number }[]; segments: unknown[][]; max: number };
  models(r: { models?: HostModel[] | null }): string[][];
  processes(r: HostDashboard): string[][];
  ports(r: HostDashboard): string[][];
  changes(r: HostDashboard): string[][];
  ooms(r: HostDashboard): string[][];
}
const HTML = readFileSync(join(__dirname, "..", "src", "homeserver", "host.html"), "utf8");
function core(): Core {
  const sandbox: Record<string, unknown> = { Intl };
  sandbox["globalThis"] = sandbox;
  runInNewContext(/<script id="host-core">([\s\S]*?)<\/script>/.exec(HTML)![1]!, sandbox);
  return sandbox["HostCore"] as Core;
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/\u00a0/g, " ")) as any;
async function report(): Promise<HostDashboard> {
  const r = await readHostDashboard({ dir, nowMs: EPOCH * 1000 + 20_000 });
  if (r.status !== "ok") throw new Error(r.reason);
  return r;
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "host-dash-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => files());

describe("host overview report", () => {
  it("projects the observer files onto the page's fields and nothing else", async () => {
    const r = await report();
    expect(r).toMatchObject({
      age_seconds: 20, stale: false, gaps: [], alerts_total: 2, critical_total: 1,
      memory: { available_gib: 21.4, limit_gib: 16 }, gpu: { gtt_used_gib: 71.5, busy_pct: 93 },
      oom_kills: [{ program: "llama-server", rss_mib: 51_200 }],
    });
    expect(r.alerts.map((a) => a.severity)).toEqual(["critical", "warning"]);
    // Newest first; a transition newer than the snapshot is left out.
    expect(r.transitions.map((t) => t.text)).toEqual(["MemAvailable 10 GiB", "listens"]);
    // Largest first, supervised left out; growth against the oldest sample of the last day.
    expect(r.unsupervised!.map((p) => [p.pid, p.growth_mib, p.growth_hours, p.gpu])).toEqual([[30, 3072 - 1025, 10, true], [20, -100, 10, false]]);
    const text = JSON.stringify(r);
    for (const leak of ["cmd", "argc", "sessions", "100.64.1.2", "summary_text"]) expect(text).not.toContain(leak);
  });

  it("keeps the worst sample of each ten minutes, drops samples outside 48 h and leaves gaps open", async () => {
    const r = await report();
    expect(Math.min(...r.history.points.map((p) => p.mem!))).toBe(2.5);
    expect(r.history.points.filter((p) => p.mem === 2.5)).toHaveLength(1);
    expect(r.history.points.length).toBeLessThanOrEqual(289);
    expect(r.history.points.at(-1)).toMatchObject({ swap: 3, gtt: 71.5 });
    expect(bucketHistory([{ t: iso(EPOCH - 49 * 3600), mem_avail_gib: 1 }, { t: "x" }, null, { t: iso(EPOCH), mem_avail_gib: "9" }], EPOCH))
      .toEqual([{ t: Math.floor(EPOCH / 600) * 600, mem: null, swap: null, gtt: null }]);
    // The chart shows whole buckets inside the range, at their own time, exactly like the table.
    for (const hours of [6, 24, 48]) {
      const shown = core().series(r, "mem", hours, 16).points.map((p) => p.t);
      expect([...shown]).toEqual(r.history.points.map((p) => p.t).filter((t) => t >= EPOCH - hours * 3600));
    }
    const s = core().series(r, "mem", 48, 16);
    expect(s.segments).toHaveLength(2);
    expect(core().series(r, "mem", 6, 16).points.length).toBeLessThanOrEqual(37);
  });

  it("notices a lost alerts log when the snapshot or the history names an alert", async () => {
    rmSync(join(dir, "alerts.jsonl"));
    expect((await report()).gaps).toEqual(["alerts_log"]);
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ alerts: [] })));
    expect((await report()).gaps).toEqual([]); // nothing was ever raised
    appendFileSync(join(dir, "history.jsonl"), JSON.stringify({ t: iso(EPOCH), alerts: ["gone"] }) + "\n");
    expect((await report()).gaps).toEqual(["alerts_log"]);
  });

  it("refuses a snapshot from the future and samples newer than the snapshot", async () => {
    const at = (offset: number) => readHostDashboard({ dir, nowMs: (EPOCH + offset) * 1000 });
    expect(await at(-301)).toMatchObject({ status: "unavailable" });
    expect(await at(-299)).toMatchObject({ status: "ok", stale: false });
    appendFileSync(join(dir, "history.jsonl"), JSON.stringify({ t: iso(EPOCH + 60), mem_avail_gib: 0.1 }) + "\n");
    const r = await report();
    expect(r.gaps).toEqual([]);
    expect(Math.min(...r.history.points.map((p) => p.mem!))).toBe(2.5);
  });

  it("keeps the most exposed listeners when the list is cut", async () => {
    const l = (port: number, scope: string) => ({ proto: "tcp", addr: "x", port, scope });
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({
      listeners: [...Array.from({ length: 250 }, (_, i) => l(i, "loopback")), l(9000, "tailnet"), l(9001, "all"), l(9002, "new-scope")],
    })));
    const r = await report();
    expect(r.listeners).toHaveLength(200);
    expect(r.listeners.slice(0, 4).map((x) => x.address)).toEqual(["tcp x:9002", "tcp x:9001", "tcp x:9000", "tcp x:0"]);
    expect(r.listeners_total).toBe(253);
  });

  it("never compares a process with an earlier one that had its pid", async () => {
    const proc = (start?: number) => ({ pid: 30, comm: "python3", user: "magnus", supervised: false, rss_mib: 3072, start });
    const growth = async (start?: number) => {
      writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ processes: [proc(start)] })));
      const [p] = (await report()).unsupervised!;
      return [p!.growth_mib, p!.growth_hours];
    };
    expect(await growth(EPOCH - 90_000)).toEqual([3072 - 1025, 10]);
    expect(await growth(EPOCH - 3600)).toEqual([3072 - (1024 + 540), 1]);
    expect(await growth(EPOCH + 1)).toEqual([null, null]);
    expect(await growth(undefined)).toEqual([null, null]);
  });

  it("reports missing evidence instead of an empty, healthy-looking view", async () => {
    writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ t: iso(EPOCH - 3600), mem_avail_gib: 30 }) + "\n{torn\n");
    expect((await report()).gaps).toEqual(["history_log", "history_stale"]);
    writeFileSync(join(dir, "history.jsonl"), "\n");
    expect((await report()).gaps).toEqual(["history_log"]);
    rmSync(join(dir, "history.jsonl"));
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ alerts: [], oom_kills: null })));
    const r = await report();
    expect(r.gaps).toEqual(["history_log"]);
    expect(r.oom_kills).toBeNull();
    expect(core().verdict(r).level).toBe("warning");
    for (const alerts of [undefined, null, {}]) {
      writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ alerts })));
      expect(await readHostDashboard({ dir })).toEqual({ status: "unavailable", reason: "the snapshot has no alert list" });
    }
    appendFileSync(join(dir, "snapshot.json"), "}");
    expect(await readHostDashboard({ dir })).toEqual({ status: "unavailable", reason: "the snapshot is not valid JSON" });
  });

  it("keeps a missing process or port list unknown instead of empty", async () => {
    for (const [field, gap] of [["processes", "unsupervised"], ["listeners", "listeners"]] as const) {
      for (const value of [undefined, null, { a: 1 }]) {
        writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ alerts: [], [field]: value })));
        const r = await report(), c = core();
        expect(r[gap]).toBeNull();
        expect(r.gaps).toEqual([field]);
        expect(plain(c.verdict(r))).toEqual({ level: "warning", text: "Inga larm, men underlaget är ofullständigt" });
        expect(plain(field === "processes" ? c.processes(r) : c.ports(r))).toEqual([]);
      }
    }
  });

  it("says that the alert list was cut instead of counting the observer's marker as a warning", async () => {
    const alerts = [...Array.from({ length: 2000 }, (_, i) => ({ key: `c${i}`, severity: "critical", text: "c" })),
      { key: "alerts-truncated", kind: "observer", severity: "warning", text: "more than 2000 alerts; rest omitted" }];
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ alerts })));
    const r = await report();
    expect(r).toMatchObject({ gaps: ["alerts_cut"], alerts_total: 2000, critical_total: 2000 });
    expect(plain(core().verdict(r)).text).toBe("Minst 2000 kritiska larm");
  });

  it("survives malformed observer fields", async () => {
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ memory: 1, gpu: "x", alerts: [null, 3], processes: { a: 1 }, listeners: [7], loadavg: null, policy: [] })));
    const r = await report();
    expect(r.memory.available_gib).toBeNull();
    expect(r.gpu.gtt_used_gib).toBeNull();
    expect(plain(core().tiles(r)).map((t: any) => t.value)).toEqual(["okänt", "okänt", "okänt", "okänt"]);
  });
});

describe("host overview page (host-core)", () => {
  it("renders the fixture: verdict, tiles, processes, ports, changes and OOM kills", async () => {
    const r = await report(), c = core();
    expect(plain(c.verdict(r))).toEqual({ level: "critical", text: "1 kritiskt larm och 1 varning" });
    expect(plain(c.tiles(r))[0]).toEqual({ label: "Ledigt minne", value: "21,4 GiB", note: "av 124,9 GiB" });
    expect(plain(c.processes(r))[0]).toEqual(["python3 (30)", "magnus", "inloggning, session-4.scope", "3,0 GiB", "+2,0 GiB på 10,0 h", "ja"]);
    expect(plain(c.ports(r)).map((x: string[]) => [x[0], x[1], x[5]])).toEqual([
      ["Alla nätverk", "tcp 0.0.0.0:22", "okänt"], ["Tailnet", "tcp 100.64.0.10:9000", "nej"], ["Bara M5 själv", "tcp 127.0.0.1:8091", "ja"],
    ]);
    expect(plain(c.changes(r)).map((x: string[]) => x[1])).toEqual(["upphörde", "kritiskt"]);
    expect(plain(c.ooms(r))[0].slice(1)).toEqual(["llama-server", "x.service", "50,0 GiB"]);
  });

  it("never calls an old snapshot fine, and an all-clear needs complete evidence", async () => {
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snapshot({ alerts: [] })));
    const r = await report(), c = core();
    expect(plain(c.verdict(r))).toEqual({ level: "good", text: "Inga larm" });
    expect(c.verdict({ ...r, stale: true }).level).toBe("critical");
    expect(c.verdict({ ...r, gaps: ["history_log"] }).level).toBe("warning");
  });

  it("shows a loaded model as working, resting or unknown (INFER-376)", () => {
    const m = (activity: HostModel["activity"], active_count: number | null, state = "ready"): HostModel => ({ model: "m", state, activity, active_count });
    expect(plain(core().models({ models: [m("active", 2), m("idle", 0), m("unknown", null, "starting"), m("unknown", null, "constructor")] }))).toEqual([
      ["m", "laddad", "arbetar (2 anrop)"], ["m", "laddad", "vilar"], ["m", "laddas", "okänt"], ["m", "constructor", "okänt"],
    ]);
    expect(plain(core().models({ models: null }))).toEqual([]);
    expect(plain(core().models({}))).toEqual([]);
  });

  it("picks round axis steps that cover the data", () => {
    for (const v of [0, 0.4, 3, 17, 71.5, 124.9, 900]) {
      const { max, step } = core().niceMax(v);
      expect(max).toBeGreaterThanOrEqual(v);
      expect(max / step).toBeLessThanOrEqual(4);
    }
  });

  it("writes host text only as text, never as markup", () => {
    expect(HTML).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\son[a-z]+=/);
    expect(HTML).not.toMatch(/\sstyle="/);
    expect(HTML).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
  });
});

describe("gateway routes", () => {
  let port = 0;
  let stop: (() => Promise<void>) | null = null;
  const token = (tier: Tier, scope: KeyScope) => mintKey({ alias: `${tier}-${scope}-${Math.random().toString(36).slice(2, 8)}`, tier, scope }, DEFAULTS);
  const get = (key?: string, path = "/ops/host", method = "GET") =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: key ? { authorization: `Bearer ${key}` } : {} });

  beforeAll(async () => {
    initDb(join(dir, "test.db"));
    vi.stubEnv("HOMESERVER_HOST", "127.0.0.1");
    vi.stubEnv("HOMESERVER_PORT", "0");
    vi.stubEnv("LMSTUDIO_BASE_URL", "http://127.0.0.1:1/v1");
    vi.stubEnv("HOMESERVER_API_KEYS", "static-user");
    vi.stubEnv("HOMESERVER_ADMIN_API_KEYS", "static-admin");
    vi.stubEnv("HOMESERVER_MONITOR_API_KEYS", "static-monitor");
    vi.stubEnv("HOMESERVER_HOST_SNAPSHOT_DIR", dir);
    resetConfig();
    ({ port, stop } = await startGateway());
  });
  afterAll(async () => {
    await stop?.();
    vi.unstubAllEnvs();
    resetConfig();
  });

  it("gives the report to minted owner agent and admin keys only", async () => {
    for (const scope of ["agent", "admin"] as const) {
      const res = await get(token("owner", scope).plaintextKey);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(await res.json()).toMatchObject({ status: "ok", critical_total: 1 });
    }
    const refused = [
      token("owner", "inference"), token("owner", "ask"), token("owner", "monitor"),
      token("guest", "inference"), token("guest", "monitor"), token("guest", "render"),
    ].map((k) => k.plaintextKey);
    for (const key of [...refused, "static-user", "static-admin", "static-monitor"]) {
      const res = await get(key);
      expect(res.status, key.slice(0, 14)).toBe(403);
      expect(await res.text()).not.toContain("llama-server");
    }
    expect((await get()).status).toBe(401);
    expect((await get("hs_nope")).status).toBe(401);
    const gone = token("owner", "admin");
    revokeKey(gone.record.alias);
    expect((await get(gone.plaintextKey)).status).toBe(401);
  });

  it("adds the loaded models and whether each works, and says null when it cannot know (INFER-376)", async () => {
    const key = token("owner", "agent").plaintextKey;
    const models = async () => (await (await get(key)).json() as { models: unknown }).models;
    expect(await models()).toBeNull(); // nothing answers for the backend
    let processing = true;
    const backend = createServer((req, res) => {
      const own = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/slots" ? [{ id: 0, is_processing: processing, prompt: "private" }] : { running: [
        { model: "a", state: "ready", ttl: 60, proxy: own, cmd: "private-command" }, { model: "b", state: "starting", ttl: 60 },
      ] }));
    });
    await new Promise<void>((ok) => backend.listen(0, "127.0.0.1", ok));
    try {
      vi.stubEnv("LLAMASWAP_BASE_URL", `http://127.0.0.1:${(backend.address() as AddressInfo).port}`);
      resetConfig();
      const b = { model: "b", state: "starting", activity: "unknown", active_count: null };
      expect(await models()).toEqual([{ model: "a", state: "ready", activity: "active", active_count: 1 }, b]);
      processing = false;
      expect(await models()).toEqual([{ model: "a", state: "ready", activity: "idle", active_count: 0 }, b]);
    } finally {
      vi.stubEnv("LLAMASWAP_BASE_URL", "");
      resetConfig();
      await new Promise<void>((ok) => backend.close(() => ok()));
    }
  });

  it("is bounded together with host_snapshot, and frees its slot after each response", async () => {
    const key = token("owner", "agent").plaintextKey;
    for (let i = 0; i < HOST_SNAPSHOT_MAX_CONCURRENT * 3; i++) {
      const res = await get(key);
      expect(res.status).toBe(200);
      await res.text();
      await new Promise((r) => setTimeout(r, 10));
    }
    const held = Array.from({ length: HOST_SNAPSHOT_MAX_CONCURRENT }, () => acquireHostSnapshotSlot()!);
    const busy = await get(key);
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ status: "busy" });
    held.forEach((release) => release());
    expect((await get(key)).status).toBe(200);
  });

  it("keeps the slot while the files are read, also after the client has left", async () => {
    const key = token("owner", "agent").plaintextKey;
    const gates: (() => void)[] = [];
    hostSnapshotTestHooks.afterSnapshotRead = () => new Promise<void>((r) => gates.push(r));
    try {
      const leave = new AbortController();
      const gone = Array.from({ length: HOST_SNAPSHOT_MAX_CONCURRENT }, () =>
        fetch(`http://127.0.0.1:${port}/ops/host`, { headers: { authorization: `Bearer ${key}` }, signal: leave.signal }).catch(() => null));
      await vi.waitFor(() => expect(gates).toHaveLength(HOST_SNAPSHOT_MAX_CONCURRENT));
      leave.abort();
      await Promise.all(gone);
      await new Promise((r) => setTimeout(r, 50));
      expect((await get(key)).status).toBe(503);
    } finally {
      delete hostSnapshotTestHooks.afterSnapshotRead;
      gates.forEach((open) => open());
    }
    await vi.waitFor(async () => expect((await get(key)).status).toBe(200));
  });

  it("ends a response that is not read and frees its slot at the deadline", async () => {
    let released = 0;
    const server = createServer((_req, res) => {
      releaseSlotWhenSent(res, () => { released++; }, 50);
      res.write("x"); // never ended: the client is still waiting
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      await expect(res.text()).rejects.toThrow();
      expect(released).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("says why when the observer has written nothing", async () => {
    rmSync(join(dir, "snapshot.json"));
    const res = await get(token("owner", "agent").plaintextKey);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable", reason: "no snapshot exists" });
  });

  it("serves the page without data, hash-pinned and without microphone access", async () => {
    const res = await get(undefined, "/host");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toBe(HTML);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).not.toContain("unsafe-inline");
    for (const m of html.matchAll(/<(?:script|style)\b[^>]*>([\s\S]*?)<\/(?:script|style)>/g)) {
      expect(csp).toContain(`'sha256-${createHash("sha256").update(m[1]!, "utf8").digest("base64")}'`);
    }
    expect(res.headers.get("permissions-policy")).toBe("geolocation=(), camera=(), microphone=()");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect((await get(undefined, "/host", "POST")).status).toBe(401);
  });
});
