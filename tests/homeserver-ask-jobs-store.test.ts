import { describe, expect, it } from "vitest";
import { AskJobStore, DEFAULT_ASK_JOB_LIMITS, type AskJobLimits, type AskJobRunner } from "../src/homeserver/ask-jobs.js";

/** INFER-573: the in-memory job store's bounds, ownership and stop conditions. */

interface Entry { index: number; ok: boolean; note: string }

function runner(over: Partial<AskJobRunner<Entry>> = {}): AskJobRunner<Entry> & { started: number[] } {
  const started: number[] = [];
  return {
    started,
    runTask: async (index) => { started.push(index); return { index, ok: true, note: "x".repeat(10) }; },
    notRun: (index, reason) => ({ index, ok: false, note: reason }),
    onFault: (index) => ({ index, ok: false, note: "fault" }),
    isOk: (e) => e.ok,
    sizeOf: (e) => e.note.length,
    checkCredential: () => 1,
    ...over,
  };
}

function store(limits: Partial<AskJobLimits> = {}, clock = { t: 1_000_000 }) {
  return new AskJobStore<Entry>({ ...DEFAULT_ASK_JOB_LIMITS, ...limits }, () => clock.t);
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("AskJobStore", () => {
  it("runs a job to completion and pages its results", async () => {
    const s = store();
    const sub = s.submit("a", ids(5), runner());
    expect(sub.ok).toBe(true);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.status("a", id)).toMatchObject({ state: "completed", done: 5, succeeded: 5 });
    const page = s.results("a", id, 3, 10)!;
    expect(page.results.map((e) => e.index)).toEqual([3, 4]);
    expect(page.nextOffset).toBeNull();
  });

  it("hides a job from every other owner and refuses non-string ids", async () => {
    const s = store();
    const sub = s.submit("a", ids(1), runner());
    const id = sub.ok ? sub.summary.job_id : "";
    expect(s.status("b", id)).toBeNull();
    expect(s.results("b", id, 0, 10)).toBeNull();
    expect(s.cancel("b", id)).toBeNull();
    expect(s.status("a", { id } as unknown)).toBeNull();
    await s.idle();
  });

  it("enforces per-owner and gateway limits before queueing", async () => {
    const s = store({ maxActivePerOwner: 1, maxRetainedPerOwner: 2, maxRetainedGlobal: 3, maxTasks: 3 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = runner({ runTask: async (index) => { await gate; return { index, ok: true, note: "" }; } });
    expect(s.submit("a", ids(4), slow)).toEqual({ ok: false, reason: "too_many_tasks" });
    expect(s.submit("a", [], slow)).toEqual({ ok: false, reason: "too_many_tasks" });
    expect(s.submit("a", ids(1), slow).ok).toBe(true);
    expect(s.submit("a", ids(1), slow)).toEqual({ ok: false, reason: "owner_active_limit" });
    release();
    await s.idle();
    expect(s.submit("a", ids(1), runner()).ok).toBe(true);
    await s.idle();
    expect(s.submit("a", ids(1), runner())).toEqual({ ok: false, reason: "owner_retained_limit" });
    expect(s.submit("b", ids(1), runner()).ok).toBe(true);
    await s.idle();
    expect(s.submit("c", ids(1), runner())).toEqual({ ok: false, reason: "gateway_retained_limit" });
  });

  it("drops finished jobs after the retention period", async () => {
    const clock = { t: 1_000_000 };
    const s = store({ retentionMs: 1000 }, clock);
    const sub = s.submit("a", ids(1), runner());
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    clock.t += 999;
    expect(s.status("a", id)).not.toBeNull();
    clock.t += 1;
    expect(s.status("a", id)).toBeNull();
  });

  it("stops at the run-time limit and reports the rest as not run", async () => {
    const clock = { t: 0 };
    const s = store({ maxRunMs: 100 }, clock);
    const r = runner({ runTask: async (index) => { clock.t += 60; return { index, ok: true, note: "" }; } });
    const sub = s.submit("a", ids(5), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.status("a", id)).toMatchObject({ state: "stopped", stop_reason: "time_limit", done: 5, succeeded: 2 });
    expect(s.results("a", id, 0, 10)!.results.slice(2).map((e) => e.note)).toEqual(["time_limit", "time_limit", "time_limit"]);
  });

  it("stops before the next task when the credential check fails, and then drops the job", async () => {
    let valid = true;
    let runs = 0;
    const r = runner({
      checkCredential: () => (valid ? 1 : null),
      runTask: async (index) => { runs++; valid = false; return { index, ok: true, note: "" }; },
    });
    const s = store();
    const sub = s.submit("a", ids(3), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(runs).toBe(1);
    expect(s.status("a", id)).toBeNull();
  });

  it("never stores more result bytes per job than its cap", async () => {
    const s = store({ maxResultBytesPerJob: 25 });
    const sub = s.submit("a", ids(4), runner());
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    const notes = s.results("a", id, 0, 10)!.results.map((e) => e.note);
    expect(notes.slice(0, 2)).toEqual(["x".repeat(10), "x".repeat(10)]);
    expect(notes.slice(2)).toEqual(["result_too_large", "result_too_large"]);
  });

  it("turns a thrown task into a fault entry and keeps going", async () => {
    const s = store();
    const r = runner({ runTask: async (index) => { if (index === 1) throw new Error("boom"); return { index, ok: true, note: "" }; } });
    const sub = s.submit("a", ids(3), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.results("a", id, 0, 10)!.results.map((e) => e.note)).toEqual(["", "fault", ""]);
  });

  it("on shutdown marks queued jobs stopped and starts no further task", async () => {
    const s = store();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = runner({ runTask: async (index) => { await gate; return { index, ok: true, note: "" }; } });
    const first = s.submit("a", ids(3), slow);
    const second = s.submit("b", ids(2), runner());
    await s.shutdown();
    release();
    await s.idle();
    const firstId = first.ok ? first.summary.job_id : "";
    const secondId = second.ok ? second.summary.job_id : "";
    expect(s.status("a", firstId)).toMatchObject({ state: "stopped", stop_reason: "gateway_shutdown", succeeded: 1 });
    expect(s.status("b", secondId)).toMatchObject({ state: "stopped", stop_reason: "gateway_shutdown", succeeded: 0 });
    expect(s.submit("c", ids(1), runner()).ok).toBe(false);
  });
});
