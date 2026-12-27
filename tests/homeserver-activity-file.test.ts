import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGatewayActivityPublisher, type GatewayActivity } from "../src/homeserver/activity-file.js";
import { inflightDec, inflightInc, lastM5InferenceAt } from "../src/homeserver/metrics.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "activity-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const idle: GatewayActivity = { lastInferenceAtMs: null, inflight: 0, queued: 0, asyncJobs: 0, modelHold: false, maintenance: "off" };

describe("gateway activity file (INFER-681)", () => {
  it("publishes the contract m5-restart-guard reads, owner-only, and again on every tick", () => {
    const path = join(dir, "activity.json");
    let now = 1_000;
    let current = idle;
    const publisher = startGatewayActivityPublisher(() => current, { path, now: () => now })!;
    expect(statSync(path).mode & 0o777).toBe(0o600);
    now = 2_000;
    current = { lastInferenceAtMs: 1_500, inflight: 1, queued: 2, asyncJobs: null, modelHold: true, maintenance: "guest" };
    expect(publisher.publish()).toBe(true);
    publisher.stop();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      schema: "home-gateway-activity/v1", written_at_ms: 2_000, started_at_ms: 1_000, last_inference_at_ms: 1_500,
      inflight: 1, queued: 2, async_jobs: null, model_hold: true, maintenance: "guest",
    });
  });

  it("does nothing without the runtime directory", () => {
    expect(startGatewayActivityPublisher(() => idle, { path: join(dir, "missing", "activity.json") })).toBeNull();
  });

  it("logs a failure once, leaves the old file to age, and recovers", () => {
    const path = join(dir, "activity.json");
    const lines: string[] = [];
    let fail = false;
    const publisher = startGatewayActivityPublisher(() => { if (fail) throw new Error("secret detail"); return idle; }, { path, log: (m) => lines.push(m) })!;
    const before = readFileSync(path, "utf8");
    fail = true;
    expect([publisher.publish(), publisher.publish()]).toEqual([false, false]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("secret");
    fail = false;
    expect(publisher.publish()).toBe(true);
    publisher.stop();
  });

  it("dates the last M5 request from its start and its end, not from Orin requests", () => {
    const before = lastM5InferenceAt();
    inflightInc("owner", "orin"); inflightDec("owner", "orin");
    expect(lastM5InferenceAt()).toBe(before);
    const t = Date.now();
    inflightInc("owner"); inflightDec("owner");
    expect(lastM5InferenceAt()).toBeGreaterThanOrEqual(t);
  });
});
