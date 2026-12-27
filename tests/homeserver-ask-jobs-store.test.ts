import { describe, expect, it } from "vitest";
import { currentTraceHeaders, runWithSyntheticTraceForTests } from "../src/homeserver/tracing.js";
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

  it("lists active jobs across owners without the owner binding (INFER-638)", async () => {
    const s = store();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = runner({ runTask: async (index) => { await gate; return { index, ok: true, note: "" }; } });
    const first = s.submit("key:hash-a", ids(2), slow);
    const second = s.submit("key:hash-b", ids(1), slow);
    const active = s.activeAcrossOwners();
    expect(active.map((j) => j.job_id)).toEqual([
      first.ok ? first.summary.job_id : "",
      second.ok ? second.summary.job_id : "",
    ]);
    expect(active.map((j) => j.state)).toEqual(["running", "queued"]);
    expect(JSON.stringify(active)).not.toContain("hash-");
    release();
    await s.idle();
    expect(s.activeAcrossOwners()).toEqual([]);
  });

  it("an admin listing never drops a job whose credential check fails (review P1)", async () => {
    const s = store();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let valid = true;
    const slow = runner({ runTask: async (index) => { await gate; return { index, ok: true, note: "" }; } });
    const flaky = runner({ checkCredential: () => (valid ? 1 : null) });
    s.submit("key:a", ids(1), slow);
    const queued = s.submit("key:b", ids(1), flaky);
    const id = queued.ok ? queued.summary.job_id : "";
    valid = false;
    expect(s.activeAcrossOwners().map((j) => j.job_id)).toContain(id);
    valid = true;
    expect(s.status("key:b", id)).toMatchObject({ state: "queued" });
    release();
    await s.idle();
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
    const second = s.submit("a", ids(1), runner());
    expect(second.ok).toBe(true);
    await s.idle();
    // At the per-owner cap a new job evicts the owner's OWN oldest finished job.
    const listBefore = s.list("a").map((j) => j.job_id);
    expect(listBefore).toHaveLength(2);
    expect(s.submit("a", ids(1), runner()).ok).toBe(true);
    await s.idle();
    const listAfter = s.list("a").map((j) => j.job_id);
    expect(listAfter).toHaveLength(2);
    expect(listAfter).not.toContain(listBefore[0]);
    expect(listAfter).toContain(listBefore[1]);
    // The gateway cap never evicts another owner's job: b fills the store, c is refused.
    expect(s.submit("b", ids(1), slow).ok).toBe(true);
    expect(s.submit("c", ids(1), runner())).toEqual({ ok: false, reason: "gateway_retained_limit" });
    expect(s.list("a")).toHaveLength(2);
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

  it("refuses at the per-owner cap when none of the owner's jobs is finished", async () => {
    const s = store({ maxActivePerOwner: 5, maxRetainedPerOwner: 2 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = runner({ runTask: async (index) => { await gate; return { index, ok: true, note: "" }; } });
    expect(s.submit("a", ids(1), slow).ok).toBe(true);
    expect(s.submit("a", ids(1), slow).ok).toBe(true);
    expect(s.submit("a", ids(1), slow)).toEqual({ ok: false, reason: "owner_retained_limit" });
    release();
    await s.idle();
  });

  it("a credential check that throws stops the job but never deletes stored results", async () => {
    let mode: "ok" | "throw" = "ok";
    const r = runner({
      checkCredential: () => { if (mode === "throw") throw new Error("SQLITE_BUSY"); return 1; },
      runTask: async (index) => { if (index === 0) mode = "throw"; return { index, ok: true, note: "" }; },
    });
    const s = store();
    const sub = s.submit("a", ids(3), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    mode = "ok";
    expect(s.status("a", id)).toMatchObject({ state: "stopped", stop_reason: "credential_check_failed", succeeded: 1 });
    expect(s.results("a", id, 0, 10)!.results).toHaveLength(3);
  });

  it("tells a running task to stop retrying once the job is cancelled", async () => {
    const s = store();
    let observed: boolean[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let id = "";
    const r = runner({
      runTask: async (index, _task, _signal, shouldStop) => {
        observed.push(shouldStop());
        await gate;
        observed.push(shouldStop());
        return { index, ok: true, note: "" };
      },
    });
    const sub = s.submit("a", ids(2), r);
    id = sub.ok ? sub.summary.job_id : "";
    await new Promise((resolve) => setTimeout(resolve, 0));
    s.cancel("a", id);
    release();
    await s.idle();
    expect(observed).toEqual([false, true]);
    expect(s.status("a", id)).toMatchObject({ state: "cancelled", done: 2, succeeded: 1 });
  });

  it("a runner defect ends the job as stopped instead of leaving it running", async () => {
    const s = store();
    const r = runner({ isOk: () => { throw new Error("defect"); } });
    const sub = s.submit("a", ids(2), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.status("a", id)).toMatchObject({ state: "stopped", stop_reason: "internal_error" });
    expect(s.submit("a", ids(1), runner()).ok).toBe(true);
    await s.idle();
  });

  it("does not run jobs inside the submitting request's trace context", async () => {
    const s = store();
    const seen: Array<Record<string, string>> = [];
    const r = runner({ runTask: async (index) => { seen.push(currentTraceHeaders()); return { index, ok: true, note: "" }; } });
    await runWithSyntheticTraceForTests(
      { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-b9c7c989f97918e1-01" },
      async () => {
        expect(Object.keys(currentTraceHeaders()).length).toBeGreaterThan(0);
        s.submit("a", ids(2), r);
        await s.idle();
      },
    );
    expect(seen).toEqual([{}, {}]);
  });

  it("keeps a not-run reason even when the stored answers fill the cap", async () => {
    const s = store({ maxResultBytesPerJob: 10 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const r = runner({ runTask: async (index) => { if (index === 0) return { index, ok: true, note: "x".repeat(10) }; await gate; return { index, ok: true, note: "y" }; } });
    const sub = s.submit("a", ids(3), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await new Promise((resolve) => setTimeout(resolve, 0));
    s.cancel("a", id);
    release();
    await s.idle();
    expect(s.results("a", id, 0, 10)!.results.map((e) => e.note)).toEqual(["x".repeat(10), "result_too_large", "cancelled"]);
  });

  it("sweepNow drops expired results without any job call", async () => {
    const clock = { t: 0 };
    const s = store({ retentionMs: 100 }, clock);
    const sub = s.submit("a", ids(1), runner());
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    clock.t += 100;
    s.sweepNow();
    clock.t -= 100; // a later read cannot resurrect it
    expect(s.status("a", id)).toBeNull();
  });

  it("refuses to show a job while its credential check fails, without deleting it", async () => {
    let valid: "ok" | "gone" | "throw" = "ok";
    const r = runner({ checkCredential: () => { if (valid === "throw") throw new Error("busy"); return valid === "ok" ? 1 : null; } });
    const s = store();
    const sub = s.submit("a", ids(1), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    valid = "throw";
    expect(s.status("a", id)).toBeNull();
    expect(s.results("a", id, 0, 10)).toBeNull();
    valid = "ok";
    expect(s.status("a", id)).not.toBeNull();
  });

  it("aborts an undispatched task on cancel and records it as cancelled", async () => {
    const s = store();
    const r = runner({
      runTask: (index, _task, signal) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      }),
    });
    const sub = s.submit("a", ids(2), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await new Promise((resolve) => setTimeout(resolve, 0));
    s.cancel("a", id);
    await s.idle();
    expect(s.status("a", id)).toMatchObject({ state: "cancelled", succeeded: 0 });
    expect(s.results("a", id, 0, 10)!.results.map((e) => e.note)).toEqual(["cancelled", "cancelled"]);
  });

  it("aborts an undispatched task at the run-time limit", async () => {
    const s = store({ maxRunMs: 20 });
    const r = runner({
      runTask: (_index, _task, signal) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      }),
    });
    const sub = s.submit("a", ids(2), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.status("a", id)).toMatchObject({ state: "stopped", stop_reason: "time_limit" });
    expect(s.results("a", id, 0, 10)!.results.map((e) => e.note)).toEqual(["time_limit", "time_limit"]);
  });

  it("drops a queued job whose credential is gone, freeing the active caps", async () => {
    const s = store({ maxActiveGlobal: 2 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = runner({ runTask: async (index) => { await gate; return { index, ok: true, note: "" }; } });
    let bValid = true;
    const b = runner({ checkCredential: () => (bValid ? 1 : null) });
    expect(s.submit("a", ids(1), slow).ok).toBe(true);
    const queued = s.submit("b", ids(1), b);
    expect(s.submit("c", ids(1), runner())).toEqual({ ok: false, reason: "gateway_active_limit" });
    bValid = false;
    expect(s.submit("c", ids(1), runner()).ok).toBe(true);
    expect(s.status("b", queued.ok ? queued.summary.job_id : "")).toBeNull();
    release();
    await s.idle();
  });

  it("stops before the next task after an execution-time credential fault, but reads still work", async () => {
    let fault = false;
    const r = runner({
      executionFault: () => fault,
      runTask: async (index) => { fault = true; return { index, ok: true, note: "" }; },
    });
    const s = store();
    const sub = s.submit("a", ids(3), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.status("a", id)).toMatchObject({ state: "stopped", stop_reason: "credential_check_failed", succeeded: 1 });
    expect(s.results("a", id, 0, 10)!.results).toHaveLength(3);
  });

  it("a stop aborts the job signal so other workers' undispatched attempts end", async () => {
    let calls = 0;
    const r = runner({
      checkCredential: () => (calls >= 1 ? null : 2),
      runTask: (index, _task, signal) => {
        calls++;
        return new Promise((resolve) => {
          if (index === 1) { resolve({ index, ok: true, note: "" }); return; }
          signal.addEventListener("abort", () => resolve(null), { once: true });
        });
      },
    });
    const s = store();
    const sub = s.submit("a", ids(3), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.status("a", id)?.state ?? "dropped").toBe("dropped"); // credential gone: job dropped
  });

  it("a fault latched during the last task stops the job instead of completing it", async () => {
    let fault = false;
    const r = runner({ executionFault: () => fault, runTask: async (index) => { if (index === 1) fault = true; return { index, ok: true, note: "" }; } });
    const s = store();
    const sub = s.submit("a", ids(2), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await s.idle();
    expect(s.status("a", id)).toMatchObject({ state: "stopped", stop_reason: "credential_check_failed", succeeded: 2 });
  });

  it("does not replay an idempotent submission whose job's credential no longer checks out", async () => {
    let valid = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const r = runner({ checkCredential: () => (valid ? 1 : null), runTask: async (index) => { await gate; return { index, ok: true, note: "" }; } });
    const s = store();
    expect(s.submit("a", ids(1), r, "k1").ok).toBe(true);
    valid = false;
    expect(s.submit("a", ids(1), runner(), "k1")).toEqual({ ok: false, reason: "credential_invalid" });
    release();
    await s.idle();
  });

  it("a runner defect with concurrent workers waits for every worker before the next job starts", async () => {
    let released = false;
    let overlapped = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const defective = runner({
      checkCredential: () => 2,
      isOk: (e) => { if (e.index === 0) throw new Error("defect"); return e.ok; },
      runTask: async (index) => {
        if (index === 1) await gate;
        return { index, ok: true, note: "" };
      },
    });
    const next = runner({ runTask: async (index) => { if (!released) overlapped = true; return { index, ok: true, note: "" }; } });
    const s = store();
    const first = s.submit("a", ids(5), defective);
    s.submit("b", ids(1), next);
    await new Promise((resolve) => setTimeout(resolve, 5));
    released = true;
    release();
    await s.idle();
    expect(overlapped).toBe(false);
    expect(s.status("a", first.ok ? first.summary.job_id : "")).toMatchObject({ state: "stopped", stop_reason: "internal_error" });
  });


  it("pages a running job without skipping a task that finishes out of order", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const r = runner({ checkCredential: () => 2, runTask: async (index) => { if (index === 0) await gate; return { index, ok: true, note: "" }; } });
    const s = store();
    const sub = s.submit("a", ids(2), r);
    const id = sub.ok ? sub.summary.job_id : "";
    await new Promise((resolve) => setTimeout(resolve, 5));
    const early = s.results("a", id, 0, 2)!;
    expect(early.results).toEqual([]);
    expect(early.nextOffset).toBe(0);
    release();
    await s.idle();
    const done = s.results("a", id, 0, 2)!;
    expect(done.results.map((e) => e.index)).toEqual([0, 1]);
    expect(done.nextOffset).toBeNull();
  });

  it("shutdown(drainTimeoutMs) waits for an in-flight task and bounds waiting on timeout (INFER-575)", async () => {
    const s = store();
    let settled = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    s.submit("a", ids(1), runner({
      runTask: async (index) => { await gate; settled = true; return { index, ok: true, note: "" }; },
    }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    setTimeout(release, 25);
    expect(await s.shutdown(500)).toBe(true);
    expect(settled).toBe(true);

    const s2 = store();
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => { release2 = r; });
    s2.submit("a", ids(1), runner({
      runTask: async (index) => { await gate2; return { index, ok: true, note: "" }; },
    }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const start = Date.now();
    expect(await s2.shutdown(30)).toBe(false);
    expect(Date.now() - start).toBeLessThan(2000);
    release2();
    await s2.idle();
  });

  it("refuses idempotent replay when authorityFingerprint changed (INFER-575)", async () => {
    const s = store();
    const first = s.submit("a", ids(1), runner(), "idem-1", "fp-wide");
    expect(first.ok).toBe(true);
    const same = s.submit("a", ids(1), runner(), "idem-1", "fp-wide");
    expect(same).toMatchObject({ ok: true, replayed: true, summary: { job_id: first.ok ? first.summary.job_id : "" } });
    const conflict = s.submit("a", ids(1), runner(), "idem-1", "fp-narrow");
    expect(conflict).toEqual({ ok: false, reason: "idempotency_conflict" });
    await s.idle();
  });
});
