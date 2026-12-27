import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, initDb } from "../src/db.js";
import { resetConfig } from "../src/homeserver/config.js";
import {
  cmdResidency,
  extractResidencyOutput,
  formatResidencyOutput,
  type ResidencyOutputRow,
} from "../src/homeserver/cli.js";

const diagnostic = {
  model: "qwen-main",
  state: "ready",
  ttlSeconds: 60,
  classification: "ttl_retained" as const,
  activeCount: 3,
  lastUseAtMs: 123,
  expiresAtMs: 456,
  activity: { state: "unknown" as const, reason: "not_probed" as const, coverage: null, activeCount: null, observedAtMs: null },
};

describe("residency CLI extraction and formatting", () => {
  it("extracts only safe diagnostic and last-use fields", () => {
    const rows = extractResidencyOutput(
      [diagnostic],
      {
        "qwen-main": {
        ts: 123,
          route: "/v1/chat/completions",
          outcome: "ok",
          id: "request-id-must-not-escape",
          keyHash: "hash-must-not-escape",
          prompt: "prompt-must-not-escape",
          response: "response-must-not-escape",
          tokens: 42,
        } as never,
      }
    );

    expect(rows).toEqual<ResidencyOutputRow[]>([
      {
        model: "qwen-main",
        state: "ready",
        ttl: 60,
        classification: "ttl_retained",
        activity: "unknown:not_probed",
        activityCoverage: null,
        activityObservedAt: null,
        lastUse: {
          ts: 123,
          route: "/v1/chat/completions",
          outcome: "ok",
        },
      },
    ]);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      "activity",
      "activityCoverage",
      "activityObservedAt",
      "classification",
      "lastUse",
      "model",
      "state",
      "ttl",
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/id|hash|token|prompt|response|content|command|proxy|ip|secret/i);
  });

  it("represents absent last use explicitly as null", () => {
    const rows = extractResidencyOutput([{ ...diagnostic, activeCount: 0 }], {});
    expect(rows[0]?.lastUse).toBeNull();
  });

  it("formats JSON and human output from the same safe fields", () => {
    const rows: ResidencyOutputRow[] = [
      {
        model: "qwen-main",
        state: "loading",
        ttl: null,
        classification: "unknown",
        activity: "unknown:not_probed",
        activityCoverage: null,
        activityObservedAt: null,
        lastUse: null,
      },
    ];
    const json = formatResidencyOutput(rows, true);
    expect(JSON.parse(json)).toEqual(rows);
    expect(formatResidencyOutput(rows)).toContain("MODEL\tSTATE\tTTL\tCLASSIFICATION");
    expect(formatResidencyOutput(rows)).toContain("qwen-main\tloading\tnull\tunknown\tunknown:not_probed");
    expect(formatResidencyOutput(rows)).toContain("STATE ready means loaded, not generating");
    expect(formatResidencyOutput(rows)).not.toContain("LAST_USE_ALIAS");
    expect(formatResidencyOutput(rows)).not.toMatch(/id|hash|token|prompt|response|content|command|proxy|ip|secret/i);
  });

  it("renders activity as active, idle, or unknown with its reason (INFER-376)", () => {
    const base = { ...diagnostic, activeCount: null };
    const rows = extractResidencyOutput([
      { ...base, model: "a", activity: { state: "active", reason: null, coverage: "all_backend_traffic", activeCount: 1, observedAtMs: 1 } },
      { ...base, model: "b", activity: { state: "idle", reason: null, coverage: "all_backend_traffic", activeCount: 0, observedAtMs: 1 } },
      { ...base, model: "c", activity: { state: "unknown", reason: "partial_coverage", coverage: null, activeCount: null, observedAtMs: null } },
    ], {});
    expect(rows.map((r) => r.activity)).toEqual(["active", "idle", "unknown:partial_coverage"]);
    expect(rows.map((r) => [r.activityCoverage, r.activityObservedAt])).toEqual([
      ["all_backend_traffic", "1970-01-01T00:00:00.001Z"], ["all_backend_traffic", "1970-01-01T00:00:00.001Z"], [null, null],
    ]);
    const text = formatResidencyOutput(rows);
    expect(text).toContain("\tall_backend_traffic\t1970-01-01T00:00:00.001Z");
    expect(text).toContain("no value means safe to start an experiment");
  });
});

describe("residency CLI command", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetConfig();
  });

  it("asks the backend's own slots, so a loaded model is idle or active instead of never probed", async () => {
    let processing = false;
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(`${req.method} ${req.url}`);
      const port = (server.address() as AddressInfo).port;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/slots"
        ? [{ id: 0, is_processing: processing }]
        : { running: [{ model: "qwen-main", state: "ready", ttl: 60, proxy: `http://127.0.0.1:${port}` }] }));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const dir = mkdtempSync(join(tmpdir(), "residency-cli-"));
    initDb(join(dir, "test.db"));
    vi.stubEnv("LLAMASWAP_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    resetConfig();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      for (const expected of ["idle", "active"]) {
        processing = expected === "active";
        await cmdResidency({ positional: [], flags: { json: true } });
        const [row] = JSON.parse(log.mock.lastCall![0] as string) as ResidencyOutputRow[];
        expect(row).toMatchObject({ model: "qwen-main", state: "ready", activity: expected, activityCoverage: "all_backend_traffic" });
        expect(Date.parse(row!.activityObservedAt!)).toBeGreaterThan(0);
      }
      expect(new Set(paths)).toEqual(new Set(["GET /running", "GET /slots"]));
    } finally {
      closeDb();
      await new Promise<void>((ok) => server.close(() => ok()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
