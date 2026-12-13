import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isHostSnapshotReader, runHostSnapshot } from "../src/homeserver/host-snapshot.js";

// INFER-594 step 2: owner-only read of the m5-observe snapshot.
let dir: string;
const NOW = 1_765_657_200_000;
const snap = (extra: Record<string, unknown> = {}) => JSON.stringify({
  schema: "m5-observe/v1", generated_epoch: NOW / 1000 - 30, generated_at: "2026-12-13T20:19:30Z",
  alerts: [{ key: "mem-low", kind: "memory", severity: "critical", text: "MemAvailable 10 GiB" }], processes: [], ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "host-snapshot-"));
  writeFileSync(join(dir, "snapshot.json"), snap());
  writeFileSync(join(dir, "snapshot.txt"), "M5 snapshot 2026-12-13T20:19:30Z (host m5)\n");
  writeFileSync(join(dir, "alerts.jsonl"), ['{"event":"raised","key":"a"}', '{"torn', '{"event":"cleared","key":"a"}'].join("\n") + "\n");
  writeFileSync(join(dir, "history.jsonl"), Array.from({ length: 5 }, (_, i) => JSON.stringify({ t: i })).join("\n") + "\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("host_snapshot", () => {
  it("is for real minted owner keys with an interactive scope only", () => {
    const p = (tier: "owner" | "guest", keyHash: string | null, scope: any, alias = "k") => ({ tier, keyHash, scope, alias });
    expect(isHostSnapshotReader(p("owner", "h", "agent"), "")).toBe(true);
    expect(isHostSnapshotReader(p("owner", "h", "admin"), "")).toBe(true);
    // ask keys only by explicit alias grant
    expect(isHostSnapshotReader(p("owner", "h", "ask", "cloud-claude"), "")).toBe(false);
    expect(isHostSnapshotReader(p("owner", "h", "ask", "cloud-claude"), " cloud-claude , x")).toBe(true);
    expect(isHostSnapshotReader(p("owner", "h", "ask", "sagascript"), "cloud-claude")).toBe(false);
    for (const scope of ["inference", "monitor", "render"]) {
      expect(isHostSnapshotReader(p("owner", "h", scope, "cloud-claude"), "cloud-claude")).toBe(false);
    }
    expect(isHostSnapshotReader(p("owner", null, "admin"), "")).toBe(false);
    expect(isHostSnapshotReader(p("guest", "h", "ask", "cloud-claude"), "cloud-claude")).toBe(false);
  });

  it("returns the text report with age, the full JSON, alerts and history", () => {
    const s = runHostSnapshot({}, { dir, nowMs: NOW });
    expect(s.isError).toBe(false);
    expect(s.text).toBe("age 30s.\nM5 snapshot 2026-12-13T20:19:30Z (host m5)\n");
    expect(s.structuredContent).toMatchObject({ age_seconds: 30, stale: false, alerts: [{ key: "mem-low" }] });
    const f = runHostSnapshot({ view: "full" }, { dir, nowMs: NOW });
    expect((f.structuredContent as any).snapshot.schema).toBe("m5-observe/v1");
    const a = runHostSnapshot({ view: "alerts", lines: 10 }, { dir, nowMs: NOW });
    expect((a.structuredContent as any).transitions).toEqual([{ event: "raised", key: "a" }, { event: "cleared", key: "a" }]);
    const h = runHostSnapshot({ view: "history", lines: 2 }, { dir, nowMs: NOW });
    expect((h.structuredContent as any).history).toEqual([{ t: 3 }, { t: 4 }]);
  });

  it("flags a stale snapshot and fails closed on missing or foreign files and bad arguments", () => {
    expect(runHostSnapshot({}, { dir, nowMs: NOW + 600_000 }).text).toContain("WARNING: snapshot is 630s old");
    writeFileSync(join(dir, "snapshot.json"), snap({ schema: "other/v9" }));
    expect(runHostSnapshot({}, { dir, nowMs: NOW }).meta).toEqual({ m5_code: "host_observer_unavailable", retryable: false });
    writeFileSync(join(dir, "snapshot.json"), "{not json");
    expect(runHostSnapshot({}, { dir, nowMs: NOW }).isError).toBe(true);
    expect(runHostSnapshot({}, { dir: join(dir, "missing"), nowMs: NOW }).text).toContain("Host observer unavailable");
    expect(runHostSnapshot({ view: "rm -rf" }, { dir }).isError).toBe(true);
    expect(runHostSnapshot({ lines: 0 }, { dir }).isError).toBe(true);
    expect(runHostSnapshot({ path: "/etc/shadow" }, { dir }).text).toBe("Unknown argument 'path'.");
  });
});
