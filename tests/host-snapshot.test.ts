import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { hostSnapshotTestHooks, isHostSnapshotReader, runHostSnapshot } from "../src/homeserver/host-snapshot.js";

// INFER-594 step 2: owner-only read of the m5-observe snapshot.
let dir: string;
const NOW = 1_765_657_200_000;
const snap = (extra: Record<string, unknown> = {}) => JSON.stringify({
  schema: "m5-observe/v1", generated_epoch: NOW / 1000 - 30, generated_at: "2026-12-13T20:19:30Z",
  alerts: [{ key: "mem-low", kind: "memory", severity: "critical", text: "MemAvailable 10 GiB" }], processes: [],
  summary_text: "M5 snapshot 2026-12-13T20:19:30Z (host m5)\n", ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "host-snapshot-"));
  writeFileSync(join(dir, "snapshot.json"), snap());
  writeFileSync(join(dir, "snapshot.txt"), "OLDER TEXT FROM A PREVIOUS RUN\n");
  writeFileSync(join(dir, "alerts.jsonl"), ['{"event":"raised","key":"a"}', '{"torn', '{"event":"cleared","key":"a"}'].join("\n") + "\n");
  writeFileSync(join(dir, "history.jsonl"), Array.from({ length: 5 }, (_, i) => JSON.stringify({ t: i })).join("\n") + "\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("host_snapshot", () => {
  it("is for real minted owner keys with an interactive scope only", () => {
    const p = (tier: "owner" | "guest", keyHash: string | null, scope: any, alias = "k", oauthGrantId?: string) =>
      ({ tier, keyHash, scope, alias, ...(oauthGrantId ? { oauthGrantId } : {}) });
    expect(isHostSnapshotReader(p("owner", "h", "agent"), "")).toBe(true);
    expect(isHostSnapshotReader(p("owner", "h", "admin"), "")).toBe(true);
    // Otherwise only an explicitly listed OAuth grant (connector sign-in).
    expect(isHostSnapshotReader(p("owner", "h", "ask", "cloud-claude", "g1"), "")).toBe(false);
    expect(isHostSnapshotReader(p("owner", "h", "ask", "cloud-claude", "g1"), " g1 , g2")).toBe(true);
    expect(isHostSnapshotReader(p("owner", "h", "ask", "cloud-claude", "g3"), "g1")).toBe(false);
    // A bare key never, whatever is listed.
    expect(isHostSnapshotReader(p("owner", "h", "ask", "g1"), "g1")).toBe(false);
    // Narrowing a listed grant's backing key (inference -> ask) changes nothing: access before and after.
    expect(isHostSnapshotReader(p("owner", "h", "inference", "k", "g1"), "g1")).toBe(true);
    expect(isHostSnapshotReader(p("owner", "h", "ask", "k", "g1"), "g1")).toBe(true);
    expect(isHostSnapshotReader(p("owner", "h", "inference", "k", "g2"), "g1")).toBe(false);
    expect(isHostSnapshotReader(p("owner", "h", "ask", "k", "g2"), "g1")).toBe(false);
    for (const scope of ["monitor", "render", "agent", "admin"]) {
      expect(isHostSnapshotReader(p("owner", "h", scope, "k", "g1"), "g1")).toBe(false);
    }
    expect(isHostSnapshotReader(p("guest", "h", "ask", "k", "g1"), "g1")).toBe(false);
    expect(isHostSnapshotReader(p("owner", null, "admin"), "")).toBe(false);
  });

  it("returns the text report with age, the full JSON, alerts and history", async () => {
    const s = await runHostSnapshot({}, { dir, nowMs: NOW });
    expect(s.isError).toBe(false);
    expect(s.text).toBe("age 30s.\nM5 snapshot 2026-12-13T20:19:30Z (host m5)\n");
    expect(s.structuredContent).toMatchObject({ age_seconds: 30, stale: false, alerts: [{ key: "mem-low" }] });
    const f = await runHostSnapshot({ view: "full" }, { dir, nowMs: NOW });
    expect((f.structuredContent as any).snapshot.schema).toBe("m5-observe/v1");
    const a = await runHostSnapshot({ view: "alerts", lines: 10 }, { dir, nowMs: NOW });
    // A transition from a newer run than the snapshot is left out.
    writeFileSync(join(dir, "alerts.jsonl"), ['{"event":"raised","key":"a","time":"2026-12-13T20:19:30Z"}', '{"event":"cleared","key":"a","time":"2026-12-13T20:20:30Z"}'].join("\n") + "\n");
    expect(((await runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW })).structuredContent as any).transitions.map((e: any) => e.event)).toEqual(["raised"]);
    // ...before the `lines` budget is counted: lines 1 still returns the older eligible transition.
    const one = (await runHostSnapshot({ view: "alerts", lines: 1 }, { dir, nowMs: NOW })).structuredContent as any;
    expect(one.transitions.map((e: any) => e.event)).toEqual(["raised"]);
    expect(one.log_status).toBe("ok");
    writeFileSync(join(dir, "alerts.jsonl"), ['{"event":"raised","key":"a"}', '{"torn', '{"event":"cleared","key":"a"}'].join("\n") + "\n");
    expect((a.structuredContent as any).transitions).toEqual([{ event: "raised", key: "a" }, { event: "cleared", key: "a" }]);
    const h = await runHostSnapshot({ view: "history", lines: 2 }, { dir, nowMs: NOW });
    expect((h.structuredContent as any).history).toEqual([{ t: 3 }, { t: 4 }]);
    expect((h.structuredContent as any).log_status).toBe("ok");
    // A torn newest line does not take a place; lines: 1 still returns the newest complete entry.
    writeFileSync(join(dir, "alerts.jsonl"), '{"event":"raised","key":"a"}\n{"event":"cle');
    const torn = (await runHostSnapshot({ view: "alerts", lines: 1 }, { dir, nowMs: NOW })).structuredContent as any;
    expect(torn.transitions).toEqual([{ event: "raised", key: "a" }]);
    expect(torn.log_status).toBe("partial");
    // Concurrency bound: overlapping calls beyond the limit get a retryable busy error.
    let reached = 0;
    const gates: Array<() => void> = [];
    hostSnapshotTestHooks.afterSnapshotRead = () => { reached++; return new Promise<void>((r) => gates.push(r)); };
    try {
      const held = [runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW }), runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW })];
      for (let i = 0; i < 100 && reached < 2; i++) await new Promise((r) => setTimeout(r, 5));
      expect(reached).toBe(2);
      const busy = await Promise.all(Array.from({ length: 4 }, () => runHostSnapshot({ view: "full" }, { dir, nowMs: NOW })));
      expect(busy.every((r) => r.meta?.["m5_code"] === "host_snapshot_busy")).toBe(true);
      gates.forEach((g) => g());
      expect((await Promise.all(held)).every((r) => !r.isError)).toBe(true);
    } finally {
      delete hostSnapshotTestHooks.afterSnapshotRead;
    }
    expect((await runHostSnapshot({ view: "full" }, { dir, nowMs: NOW })).isError).toBe(false);
    // A FIFO at the snapshot path is refused at once, not waited on.
    const fifoDir = mkdtempSync(join(tmpdir(), "hs-fifo-"));
    execFileSync("mkfifo", [join(fifoDir, "snapshot.json")]);
    const fifo = await runHostSnapshot({}, { dir: fifoDir, nowMs: NOW });
    expect(fifo.isError).toBe(true);
    expect(fifo.text).toContain("not readable");
    // History that stopped while snapshots stay fresh is flagged.
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
    writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ t: iso(NOW - 40_000) }) + "\n");
    const fresh = (await runHostSnapshot({ view: "history" }, { dir, nowMs: NOW })).structuredContent as any;
    expect(fresh).toMatchObject({ newest_sample_age_seconds: 40, history_stale: false });
    writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ t: iso(NOW - 3_600_000) }) + "\n");
    const old = await runHostSnapshot({ view: "history" }, { dir, nowMs: NOW });
    expect((old.structuredContent as any).history_stale).toBe(true);
    expect(old.text).toContain("history stopped updating");
    writeFileSync(join(dir, "history.jsonl"), Array.from({ length: 5 }, (_, i) => JSON.stringify({ t: i })).join("\n") + "\n");
    // A long log is read backwards in chunks; only the newest lines come back.
    writeFileSync(join(dir, "history.jsonl"), Array.from({ length: 20000 }, (_, i) => JSON.stringify({ t: i, pad: "x".repeat(40) })).join("\n") + "\n");
    const big = await runHostSnapshot({ view: "history", lines: 3 }, { dir, nowMs: NOW });
    expect((big.structuredContent as any).history.map((e: any) => e.t)).toEqual([19997, 19998, 19999]);
    // Missing evidence is reported, not shown as a clean record.
    rmSync(join(dir, "history.jsonl"));
    const gone = await runHostSnapshot({ view: "history" }, { dir, nowMs: NOW });
    expect((gone.structuredContent as any).log_status).toBe("absent");
    expect(gone.text).toContain("missing evidence");
    rmSync(join(dir, "alerts.jsonl"));
    const noAlerts = await runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW });
    expect(noAlerts.text).not.toContain("WARNING");
    expect((noAlerts.structuredContent as any).log_status).toBe("absent");
  });

  it("flags a stale snapshot and fails closed on missing or foreign files and bad arguments", async () => {
    expect((await runHostSnapshot({}, { dir, nowMs: NOW + 600_000 })).text).toContain("WARNING: snapshot is 630s old");
    writeFileSync(join(dir, "snapshot.json"), snap({ schema: "other/v9" }));
    expect((await runHostSnapshot({}, { dir, nowMs: NOW })).meta).toEqual({ m5_code: "host_observer_unavailable", retryable: false });
    writeFileSync(join(dir, "snapshot.json"), "null");
    expect((await runHostSnapshot({}, { dir, nowMs: NOW })).text).toContain("not an object");
    writeFileSync(join(dir, "snapshot.json"), "{not json");
    expect((await runHostSnapshot({}, { dir, nowMs: NOW })).isError).toBe(true);
    expect((await runHostSnapshot({}, { dir: join(dir, "missing"), nowMs: NOW })).text).toContain("directory does not exist");
    const empty = mkdtempSync(join(tmpdir(), "hs-empty-"));
    expect((await runHostSnapshot({}, { dir: empty, nowMs: NOW })).text).toContain("no snapshot exists");
    expect((await runHostSnapshot({}, { dir: "relative/dir", nowMs: NOW })).text).toContain("not an absolute path");
    expect((await runHostSnapshot({ view: "rm -rf" }, { dir })).isError).toBe(true);
    expect((await runHostSnapshot({ lines: 0 }, { dir })).isError).toBe(true);
    expect((await runHostSnapshot({ path: "/etc/shadow" }, { dir })).text).toBe("Unknown argument 'path'.");
  });
  it("agy round: no symlinks, bounded reads, absolute directory, warnings inside valid JSON", async () => {
    // A symlinked file (the observer account owns the directory) is refused, never followed.
    const secretDir = mkdtempSync(join(tmpdir(), "hs-secret-"));
    writeFileSync(join(secretDir, "gateway.jsonl"), '{"secret":"GATEWAY-ONLY"}\n');
    writeFileSync(join(secretDir, "snap.json"), snap());
    const linked = mkdtempSync(join(tmpdir(), "hs-linked-"));
    symlinkSync(join(secretDir, "snap.json"), join(linked, "snapshot.json"));
    expect((await runHostSnapshot({}, { dir: linked, nowMs: NOW })).text).toContain("not readable");
    writeFileSync(join(dir, "snapshot.json"), snap());
    rmSync(join(dir, "alerts.jsonl"), { force: true });
    symlinkSync(join(secretDir, "gateway.jsonl"), join(dir, "alerts.jsonl"));
    const a = await runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW });
    expect(a.text).not.toContain("GATEWAY-ONLY");
    expect((a.structuredContent as any).log_status).toBe("unreadable");
    // A symlinked directory is refused.
    const dirLink = join(mkdtempSync(join(tmpdir(), "hs-dirlink-")), "obs");
    symlinkSync(dir, dirLink);
    expect((await runHostSnapshot({}, { dir: dirLink, nowMs: NOW })).text).toContain("not a directory");
    expect((await runHostSnapshot({}, { dir: dirLink + "/", nowMs: NOW })).text).toContain("not a directory");
    // Warnings live in the JSON; the text is always parseable, with every warning listed.
    rmSync(join(dir, "history.jsonl"), { force: true });
    writeFileSync(join(dir, "history.jsonl"), '{"t":"2025-12-13T19:00:00Z"}\n{"torn\n{"t":"2025-12-13T19:01:00Z"}\n');
    const h = await runHostSnapshot({ view: "history" }, { dir, nowMs: NOW });
    const parsed = JSON.parse(h.text);
    rmSync(join(dir, "history.jsonl"), { force: true });
    writeFileSync(join(dir, "history.jsonl"), '{"t":{"toString":null,"valueOf":null}}\n');
    const odd = await runHostSnapshot({ view: "history" }, { dir, nowMs: NOW });
    expect(odd.isError).toBe(false);
    expect(odd.structuredContent).toMatchObject({ newest_sample_age_seconds: null, history_stale: true });
    expect(parsed.warnings.length).toBe(2);
    // A snapshot over the cap is refused; a long newline-free log is read linearly and reported.
    rmSync(join(dir, "alerts.jsonl"), { force: true }); // was a symlink above
    writeFileSync(join(dir, "alerts.jsonl"), "x".repeat(9 * 1024 * 1024));
    const t0 = Date.now();
    const big = await runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect((big.structuredContent as any).log_status).toBe("partial");
    // Millions of junk lines: the scan stops early instead of parsing them all.
    rmSync(join(dir, "alerts.jsonl"), { force: true });
    writeFileSync(join(dir, "alerts.jsonl"), "x\n".repeat(4_000_000));
    const t1 = Date.now();
    const junk = await runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW });
    expect(Date.now() - t1).toBeLessThan(2_000);
    expect((junk.structuredContent as any).log_status).toBe("partial");
    // More than 1,000 malformed lines in one chunk: older records behind them are not trusted.
    rmSync(join(dir, "alerts.jsonl"), { force: true });
    writeFileSync(join(dir, "alerts.jsonl"), '{"event":"raised","key":"old"}\n' + "x\n".repeat(1_100));
    const tail = (await runHostSnapshot({ view: "alerts" }, { dir, nowMs: NOW })).structuredContent as any;
    expect(tail.log_status).toBe("partial");
    expect(tail.transitions).toEqual([]);
    writeFileSync(join(dir, "snapshot.json"), snap({ pad: "y".repeat(9 * 1024 * 1024) }));
    expect((await runHostSnapshot({}, { dir, nowMs: NOW })).text).toContain("not readable");
    // Empty environment value falls back to the default directory, never the working directory.
    process.env["HOMESERVER_HOST_SNAPSHOT_DIR"] = "  ";
    try {
      expect((await runHostSnapshot({}, { nowMs: NOW })).text).toMatch(/directory does not exist|no snapshot exists|not readable/);
    } finally {
      delete process.env["HOMESERVER_HOST_SNAPSHOT_DIR"];
    }
  });
});
