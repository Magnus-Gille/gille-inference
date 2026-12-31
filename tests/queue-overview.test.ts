import { describe, expect, it } from "vitest";
import { buildQueueOverview, type GatewayQueueState } from "../src/homeserver/queue-overview.js";
import type { ObserverSnapshot } from "../src/homeserver/host-snapshot.js";

const NOW = Date.parse("2025-12-13T20:20:00Z");
const S = NOW / 1000;
const at = (s: number) => new Date(s * 1000).toISOString();

const idle: GatewayQueueState = {
  ask: [], delegate: [], image: { total: 0, jobs: [] }, codeLoopActive: false,
  modelCalls: { running: 0, waiting: 0 }, modelHold: null, maintenance: { scope: "off", startedAt: null, expiresAt: null },
};
const observer = (snap: Record<string, unknown>, over: Partial<ObserverSnapshot> = {}): ObserverSnapshot =>
  ({ dir: "/x", ageSeconds: 5, stale: false, snap: { generated_epoch: S - 5, jobs: { status: "absent" }, evals: { status: "absent" }, ...snap }, ...over });
const plan = (name: string, state: string, started_at: number | null = null) => ({ name, kind: "replay", state, queued_at: S - 100, started_at });

describe("queue overview (INFER-753)", () => {
  it("lists running work first and keeps each queue's own order", () => {
    const out = buildQueueOverview(observer({
      jobs: {
        status: "ok", blocked: "no_free_slot", queued_total: 3,
        running: [{ project: "dronelab", started_at: S - 60, deadline: S + 3600, mem_gib: 32 }],
        queue: [{ project: "krrender", enqueued_at: S - 30 }, { project: "swarm", enqueued_at: S - 20 }],
      },
      evals: { status: "ok", paused: true, plans_total: 2, plans: [plan("live-b", "waiting"), plan("live-a", "queued")], planned: [{ action: "resume", at: S + 2400 }, { action: "pause", at: S - 1 }] },
    }), {
      ...idle,
      ask: [{ state: "running", tasks: 10, done: 4, createdAt: at(S - 50), startedAt: at(S - 40), client: "munin-memory" }],
      delegate: [{ state: "queued", createdAt: at(S - 10), startedAt: null, client: null }],
      image: { total: 2, jobs: [{ model: "krea", state: "queued", createdAt: at(S - 9), client: "<b>x</b>" }] },
      codeLoopActive: true, modelCalls: { running: 1, waiting: 2 },
    }, NOW);
    expect(out.items.map((i) => [i.source, i.name, i.state, i.waitsFor])).toEqual([
      ["jobs", "dronelab", "running", null], ["ask", null, "running", null], ["code_loop", null, "running", null],
      ["jobs", "krrender", "waiting", "no_free_slot"], ["jobs", "swarm", "waiting", null],
      ["evals", "live-b", "waiting", "evals_paused"], ["evals", "live-a", "waiting", "evals_paused"],
      ["delegate", null, "waiting", null], ["image", "krea", "waiting", null],
    ]);
    expect(out.items[0]).toMatchObject({ startedAt: at(S - 60), endsBy: at(S + 3600) });
    // INFER-805: the owner's project; null when nobody named one, or for an odd value.
    expect(out.items.map((i) => i.client)).toEqual([null, "munin-memory", null, null, null, null, null, null, null]);
    expect(out.items[1]!.progress).toEqual({ done: 4, total: 10 });
    expect(out.total).toBe(11); // one more heavy job and one more image job than listed
    expect(out.modelCalls).toEqual({ running: 1, waiting: 2 });
    expect(out.blocks).toEqual([{ kind: "evals_paused", name: null, since: null, until: null }]);
    expect(out.planned).toEqual([{ action: "evals_resume", at: at(S + 2400) }]); // the past switch is no plan
    expect(out.unknown).toEqual([]);
  });

  it("shows a closure, and never the alias of a held key", () => {
    const hold = { id: "h", startedAt: at(S - 5), expiresAt: at(S + 5), otherInflight: 0, ready: true };
    const own = { ...idle, maintenance: { scope: "exclusive", startedAt: at(S - 9), expiresAt: null } };
    const key = buildQueueOverview(observer({}), { ...own, modelHold: { ...hold, model: null, key: "private-alias" } }, NOW);
    expect(key.blocks).toEqual([
      { kind: "maintenance", name: null, since: at(S - 9), until: null },
      { kind: "key_hold", name: null, since: at(S - 5), until: at(S + 5) },
    ]);
    expect(JSON.stringify(key)).not.toContain("private-alias");
    const model = buildQueueOverview(observer({}), { ...idle, modelHold: { ...hold, model: "qwen4-35b-a3b", key: null } }, NOW);
    expect(model.blocks[0]).toMatchObject({ kind: "model_hold", name: "qwen4-35b-a3b" });
  });

  it("calls an unread, old, future or older-format source unknown, never empty", () => {
    const both = ["jobs", "evals"];
    expect(buildQueueOverview({ problem: "no snapshot exists" }, idle, NOW).unknown).toEqual(both);
    expect(buildQueueOverview(observer({}, { stale: true }), idle, NOW).unknown).toEqual(both);
    expect(buildQueueOverview(observer({ generated_epoch: S + 4000 }), idle, NOW).unknown).toEqual(both);
    expect(buildQueueOverview(observer({ evals: undefined }), idle, NOW).unknown).toEqual(["evals"]);
    expect(buildQueueOverview(observer({ jobs: { status: "stale" } }), idle, NOW).unknown).toEqual(["jobs"]);
    expect(buildQueueOverview(observer({ evals: { status: "ok", paused: false, plans: [], plans_total: 0, planned: null } }), idle, NOW).unknown).toEqual(["evals_plan"]);
    expect(buildQueueOverview(observer({}), idle, NOW)).toMatchObject({ items: [], total: 0, unknown: [] });
  });

  it("passes on only fields it knows, bounded, and drops odd values", () => {
    const plans = Array.from({ length: 150 }, (_, i) => ({ ...plan(`p-${i}`, "queued"), args: "private-args" }));
    plans[0] = { ...plan("<b>x</b>", "exploded", 1e300), args: "private-args" };
    const out = buildQueueOverview(observer({ evals: { status: "ok", paused: false, plans, plans_total: 150, planned: [] } }), idle, NOW);
    expect(out.items).toHaveLength(100);
    expect(out.total).toBe(150);
    expect(JSON.stringify(out)).not.toMatch(/private-args|<b>/);
    const odd = buildQueueOverview(observer({ evals: { status: "ok", paused: false, plans: [plans[0]], plans_total: 1, planned: [] } }), idle, NOW);
    expect(odd.items[0]).toMatchObject({ name: null, state: "unknown", startedAt: null });
  });
});
