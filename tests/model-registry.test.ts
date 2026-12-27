/**
 * TDD for model-registry.ts — written BEFORE the implementation exists (red first).
 *
 * Run:  npx vitest run tests/model-registry.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEntry,
  preflightRegistry,
  verifyRegistryAppendability,
  readRegistry,
  latestByModel,
  isEvaluated,
  servedIds,
  evaluatedIds,
  isRegistryEntry,
  DEFAULT_REGISTRY_PATH,
} from "../src/homeserver/model-registry.js";
import type { RegistryEntry } from "../src/homeserver/scout-types.js";

// ── helpers ──────────────────────────────────────────────────────────────────

const TMP = join(tmpdir(), "model-registry-test.jsonl");
const TEMP_ROOTS: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "model-registry-test-"));
  TEMP_ROOTS.push(root);
  return root;
}

function makeEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id: "org/model",
    quant: "Q4_K_M",
    sizeGB: 4.5,
    evaluatedAt: "2026-06-01T00:00:00.000Z",
    verdict: "winner",
    passRate: 0.9,
    avgTokPerSec: 42,
    scoresByTaskType: { code: 0.95 },
    served: true,
    ...overrides,
  };
}

beforeEach(() => {
  if (existsSync(TMP)) unlinkSync(TMP);
});
afterEach(() => {
  if (existsSync(TMP)) unlinkSync(TMP);
  while (TEMP_ROOTS.length > 0) rmSync(TEMP_ROOTS.pop()!, { recursive: true, force: true });
});

// ── DEFAULT_REGISTRY_PATH ────────────────────────────────────────────────────

describe("DEFAULT_REGISTRY_PATH", () => {
  it("retains the historical model-scout-registry.jsonl path for compatibility", () => {
    expect(DEFAULT_REGISTRY_PATH).toMatch(/model-scout-registry\.jsonl$/);
    expect(DEFAULT_REGISTRY_PATH.startsWith("/")).toBe(true);
  });
});

// ── round-trip ───────────────────────────────────────────────────────────────

describe("appendEntry + readRegistry round-trip", () => {
  it("persists a single entry and reads it back unchanged", () => {
    const e = makeEntry();
    appendEntry(e, TMP);
    const result = readRegistry(TMP);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(e);
  });

  it("preserves insertion order for multiple entries", () => {
    const a = makeEntry({ id: "org/a", evaluatedAt: "2026-06-01T00:00:00.000Z" });
    const b = makeEntry({ id: "org/b", evaluatedAt: "2026-06-02T00:00:00.000Z" });
    const c = makeEntry({ id: "org/c", evaluatedAt: "2026-06-03T00:00:00.000Z" });
    appendEntry(a, TMP);
    appendEntry(b, TMP);
    appendEntry(c, TMP);
    const result = readRegistry(TMP);
    expect(result.map((r) => r.id)).toEqual(["org/a", "org/b", "org/c"]);
  });

  it("round-trips the persisted probe error summary (#158)", () => {
    const e = makeEntry({ probeErrors: 5, probeTotalRuns: 20, probeErrorRate: 0.25 });
    appendEntry(e, TMP);
    expect(readRegistry(TMP)[0]).toEqual(e);
  });
});

describe("durable append preflight and idempotence (#263)", () => {
  it("creates a fresh private registry target and proves it is appendable", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    preflightRegistry(path);
    expect(readFileSync(path, "utf8")).toBe("");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
  });

  it("accepts an existing writable registry without changing its bytes", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(makeEntry())}\n`, { mode: 0o600 });
    const before = readFileSync(path);
    preflightRegistry(path);
    expect(readFileSync(path)).toEqual(before);
  });

  it("rejects an existing registry that the evaluator identity cannot write", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, "", { mode: 0o400 });
    chmodSync(path, 0o400);
    expect(() => preflightRegistry(path)).toThrow(new RegExp(`open target.*${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*EACCES`, "i"));
  });

  it("rejects unreadable or incomplete existing bytes before expensive work", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, "partial", { mode: 0o600 });
    expect(() => preflightRegistry(path)).toThrow(/read and validate target.*INVALID_JSONL/i);
    writeFileSync(path, "", { mode: 0o200 });
    chmodSync(path, 0o200);
    expect(() => preflightRegistry(path)).toThrow(/read and validate target.*EACCES/i);
  });

  it("rejects a non-writable parent even when the existing registry itself is writable", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    const parent = join(path, "..");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    writeFileSync(path, "", { mode: 0o600 });
    chmodSync(parent, 0o500);
    try {
      expect(() => preflightRegistry(path)).toThrow(new RegExp(`atomic replace.*${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*EACCES`, "i"));
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it("makes an exact evaluation retry an idempotent no-op", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    const entry = makeEntry({ evaluationId: "manual-eval-20260904-k2" });
    expect(appendEntry(entry, path)).toBe("appended");
    expect(appendEntry(entry, path)).toBe("duplicate");
    expect(readRegistry(path)).toEqual([entry]);
  });

  it("fails closed on evaluation-identity reuse with different evidence", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    const first = makeEntry({ evaluationId: "manual-eval-20260904-k2" });
    appendEntry(first, path);
    expect(() => appendEntry({ ...first, passRate: 0.1 }, path)).toThrow(/evaluation identity collision/i);
    expect(readRegistry(path)).toEqual([first]);
  });

  it("does not touch the durable bytes when another writer holds the registry lock", () => {
    const path = join(tempRoot(), "data", "registry.jsonl");
    const first = makeEntry({ evaluationId: "manual-eval-first" });
    appendEntry(first, path);
    const before = readFileSync(path);
    writeFileSync(`${path}.lock`, "held\n", { mode: 0o600 });
    expect(() => preflightRegistry(path)).toThrow(new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.lock`));
    expect(() => verifyRegistryAppendability(path)).toThrow(/registry lock unavailable/i);
    expect(() => appendEntry(makeEntry({ evaluationId: "manual-eval-second" }), path)).toThrow(/registry lock unavailable/i);
    expect(readFileSync(path)).toEqual(before);
    expect(readRegistry(path)).toEqual([first]);
  });
});

// ── readRegistry resilience ──────────────────────────────────────────────────

describe("readRegistry", () => {
  it("returns [] for a non-existent path", () => {
    expect(readRegistry("/tmp/__no_such_file_xyz__.jsonl")).toEqual([]);
  });

  it("skips blank lines without throwing", () => {
    const e = makeEntry();
    writeFileSync(TMP, "\n" + JSON.stringify(e) + "\n\n");
    expect(readRegistry(TMP)).toHaveLength(1);
  });

  it("skips malformed JSON lines without throwing", () => {
    const e = makeEntry();
    writeFileSync(TMP, JSON.stringify(e) + "\n{not json}\n" + JSON.stringify(makeEntry({ id: "org/b" })) + "\n");
    const result = readRegistry(TMP);
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.id)).toEqual(["org/model", "org/b"]);
  });

  it("skips shape-invalid lines (parsed but fails isRegistryEntry)", () => {
    const good = makeEntry();
    const bad = { id: "org/bad", quant: "Q4_K_M" }; // missing required fields
    writeFileSync(TMP, JSON.stringify(good) + "\n" + JSON.stringify(bad) + "\n");
    const result = readRegistry(TMP);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("org/model");
  });

  it("handles a mix of good, blank, bad-JSON, and shape-invalid lines", () => {
    const good1 = makeEntry({ id: "org/good1" });
    const good2 = makeEntry({ id: "org/good2" });
    const lines = [
      JSON.stringify(good1),
      "",
      "{broken json}",
      JSON.stringify({ id: 123 }), // wrong type for id
      JSON.stringify(good2),
      "   ", // whitespace-only
    ].join("\n");
    writeFileSync(TMP, lines + "\n");
    const result = readRegistry(TMP);
    expect(result.map((r) => r.id)).toEqual(["org/good1", "org/good2"]);
  });
});

// ── latestByModel ────────────────────────────────────────────────────────────

describe("latestByModel", () => {
  it("returns an empty Map for empty input", () => {
    expect(latestByModel([]).size).toBe(0);
  });

  it("keeps the later evaluatedAt when two entries share an id", () => {
    const old = makeEntry({ id: "org/m", evaluatedAt: "2026-06-01T00:00:00.000Z", passRate: 0.5 });
    const newer = makeEntry({ id: "org/m", evaluatedAt: "2026-06-10T00:00:00.000Z", passRate: 0.9 });
    const m = latestByModel([old, newer]);
    expect(m.get("org/m")?.passRate).toBe(0.9);
  });

  it("is order-independent: [newer, older] produces the same result", () => {
    const old = makeEntry({ id: "org/m", evaluatedAt: "2026-06-01T00:00:00.000Z", passRate: 0.5 });
    const newer = makeEntry({ id: "org/m", evaluatedAt: "2026-06-10T00:00:00.000Z", passRate: 0.9 });
    const m = latestByModel([newer, old]);
    expect(m.get("org/m")?.passRate).toBe(0.9);
  });

  it("tracks multiple distinct ids independently", () => {
    const a = makeEntry({ id: "org/a", evaluatedAt: "2026-06-01T00:00:00.000Z" });
    const b = makeEntry({ id: "org/b", evaluatedAt: "2026-06-05T00:00:00.000Z" });
    const m = latestByModel([a, b]);
    expect(m.size).toBe(2);
    expect(m.has("org/a")).toBe(true);
    expect(m.has("org/b")).toBe(true);
  });
});

// ── servedIds ────────────────────────────────────────────────────────────────

describe("servedIds", () => {
  it("returns ids whose LATEST entry has served=true", () => {
    const e = makeEntry({ id: "org/m", served: true });
    expect(servedIds([e])).toContain("org/m");
  });

  it("excludes ids whose LATEST entry has served=false (even if an older entry had served=true)", () => {
    const old = makeEntry({ id: "org/m", evaluatedAt: "2026-06-01T00:00:00.000Z", served: true });
    const newer = makeEntry({ id: "org/m", evaluatedAt: "2026-06-10T00:00:00.000Z", served: false });
    expect(servedIds([old, newer])).not.toContain("org/m");
  });

  it("returns [] for empty input", () => {
    expect(servedIds([])).toEqual([]);
  });

  it("handles multiple models with mixed served flags", () => {
    const a = makeEntry({ id: "org/a", served: true });
    const b = makeEntry({ id: "org/b", served: false });
    const c = makeEntry({ id: "org/c", served: true });
    const ids = servedIds([a, b, c]);
    expect(ids).toContain("org/a");
    expect(ids).not.toContain("org/b");
    expect(ids).toContain("org/c");
  });
});

// ── isEvaluated ──────────────────────────────────────────────────────────────

describe("isEvaluated", () => {
  it("returns true when the id is present in entries", () => {
    expect(isEvaluated("org/model", [makeEntry()])).toBe(true);
  });

  it("returns false when the id is absent", () => {
    expect(isEvaluated("org/other", [makeEntry()])).toBe(false);
  });

  it("returns false for empty entries", () => {
    expect(isEvaluated("org/model", [])).toBe(false);
  });
});

// ── evaluatedIds ─────────────────────────────────────────────────────────────

describe("evaluatedIds", () => {
  it("returns a Set of all distinct ids", () => {
    const entries = [
      makeEntry({ id: "org/a" }),
      makeEntry({ id: "org/b" }),
      makeEntry({ id: "org/a" }), // duplicate
    ];
    const s = evaluatedIds(entries);
    expect(s.size).toBe(2);
    expect(s.has("org/a")).toBe(true);
    expect(s.has("org/b")).toBe(true);
  });

  it("returns an empty Set for empty input", () => {
    expect(evaluatedIds([]).size).toBe(0);
  });
});

// ── isRegistryEntry guard ────────────────────────────────────────────────────

describe("isRegistryEntry", () => {
  const good = makeEntry();

  it("accepts a well-formed entry", () => {
    expect(isRegistryEntry(good)).toBe(true);
  });

  it("rejects null", () => expect(isRegistryEntry(null)).toBe(false));
  it("rejects a string", () => expect(isRegistryEntry("{}")).toBe(false));
  it("rejects a number", () => expect(isRegistryEntry(42)).toBe(false));
  it("rejects {}", () => expect(isRegistryEntry({})).toBe(false));

  it("rejects when id is not a string", () => {
    expect(isRegistryEntry({ ...good, id: 123 })).toBe(false);
  });
  it("rejects when quant is not a string", () => {
    expect(isRegistryEntry({ ...good, quant: null })).toBe(false);
  });
  it("rejects when sizeGB is not a number", () => {
    expect(isRegistryEntry({ ...good, sizeGB: "4.5" })).toBe(false);
  });
  it("rejects when evaluatedAt is not a string", () => {
    expect(isRegistryEntry({ ...good, evaluatedAt: 0 })).toBe(false);
  });
  it("accepts a valid evaluation identity and rejects malformed identities", () => {
    expect(isRegistryEntry({ ...good, evaluationId: "manual-eval-20260904-k2" })).toBe(true);
    expect(isRegistryEntry({ ...good, evaluationId: "short" })).toBe(false);
    expect(isRegistryEntry({ ...good, evaluationId: "private/path" })).toBe(false);
  });
  it("rejects when verdict is not a string", () => {
    expect(isRegistryEntry({ ...good, verdict: true })).toBe(false);
  });
  it("rejects when passRate is not a number", () => {
    expect(isRegistryEntry({ ...good, passRate: "0.9" })).toBe(false);
  });
  it("rejects when served is not a boolean", () => {
    expect(isRegistryEntry({ ...good, served: 1 })).toBe(false);
  });
  it("rejects when scoresByTaskType is not an object", () => {
    expect(isRegistryEntry({ ...good, scoresByTaskType: "nope" })).toBe(false);
  });
  it("rejects when scoresByTaskType is null", () => {
    expect(isRegistryEntry({ ...good, scoresByTaskType: null })).toBe(false);
  });
  it("rejects when scoresByTaskType is an array", () => {
    expect(isRegistryEntry({ ...good, scoresByTaskType: [] })).toBe(false);
  });

  // #158 probe reliability summary: optional, but when present it must be numeric and bounded.
  it("accepts a well-formed persisted probe error summary", () => {
    expect(isRegistryEntry({ ...good, probeErrors: 5, probeTotalRuns: 20, probeErrorRate: 0.25 })).toBe(true);
  });
  it("rejects malformed probe error summary fields", () => {
    expect(isRegistryEntry({ ...good, probeErrors: "5" })).toBe(false);
    expect(isRegistryEntry({ ...good, probeTotalRuns: -1 })).toBe(false);
    expect(isRegistryEntry({ ...good, probeErrorRate: 1.5 })).toBe(false);
  });
  it("accepts bounded empty/truncation and review ground-truth evidence", () => {
    expect(isRegistryEntry({
      ...good,
      probeEmptyOutputs: 2,
      probeEmptyOutputRate: 0.1,
      probeTruncations: 3,
      probeTruncationRate: 0.15,
      probeFinishReasons: { stop: 14, length: 3, missing: 1 },
      codeReviewSeededBugs: 34,
      codeReviewTruePositives: 28,
      codeReviewReportedFindings: 30,
      codeReviewCleanControls: 6,
      codeReviewConfabulatedCleanControls: 1,
      codeReviewRecall: 0.82,
      codeReviewPrecision: 0.93,
      codeReviewCleanConfabulationRate: 1 / 6,
    })).toBe(true);
  });
  it("rejects malformed extended scout evidence", () => {
    expect(isRegistryEntry({ ...good, probeEmptyOutputs: -1 })).toBe(false);
    expect(isRegistryEntry({ ...good, probeTruncationRate: 2 })).toBe(false);
    expect(isRegistryEntry({ ...good, codeReviewRecall: "0.8" })).toBe(false);
    expect(isRegistryEntry({ ...good, codeReviewPrecision: -0.1 })).toBe(false);
    expect(isRegistryEntry({ ...good, probeFinishReasons: { stop: -1 } })).toBe(false);
    expect(isRegistryEntry({ ...good, probeFinishReasons: { stop: 1.5 } })).toBe(false);
    expect(isRegistryEntry({ ...good, codeReviewSeededBugs: -1 })).toBe(false);
    expect(isRegistryEntry({ ...good, codeReviewTruePositives: 1.5 })).toBe(false);
    expect(isRegistryEntry({
      ...good,
      codeReviewSeededBugs: 2,
      codeReviewTruePositives: 3,
      codeReviewReportedFindings: 3,
      codeReviewCleanControls: 1,
      codeReviewConfabulatedCleanControls: 0,
    })).toBe(false);
    expect(isRegistryEntry({
      ...good,
      codeReviewSeededBugs: 2,
      codeReviewTruePositives: 2,
      codeReviewReportedFindings: 1,
      codeReviewCleanControls: 1,
      codeReviewConfabulatedCleanControls: 2,
    })).toBe(false);
  });

  it.each([
    ...["probeErrors", "probeTotalRuns", "probeEmptyOutputs", "probeTruncations"].map((field) => [field, [0, 2.5], [-1, Infinity, "1", null]]),
    ...["probeErrorRate", "probeEmptyOutputRate", "probeTruncationRate", "codeReviewRecall", "codeReviewPrecision", "codeReviewCleanConfabulationRate"]
      .map((field) => [field, [0, 1], [-0.1, 1.1, NaN, "0.5", null]]),
    ...["codeReviewSeededBugs", "codeReviewTruePositives", "codeReviewReportedFindings", "codeReviewCleanControls", "codeReviewConfabulatedCleanControls"]
      .map((field) => [field, [0, 3], [-1, 1.5, "1", null]]),
    ...["probeBatteryVersion", "corpusFingerprint"].map((field) => [field, ["v1"], [1, null]]),
    ["evalServingConfig", [{ ctx: 8192, repeats: 3 }], [{ ctx: 8192 }, [], null]],
    ["probeFinishReasons", [{}], [[], null]],
  ] as Array<[string, unknown[], unknown[]]>)("checks %s when it is present, and only then", (field, valid, invalid) => {
    expect(isRegistryEntry({ ...good, [field]: undefined })).toBe(true);
    for (const value of valid) expect(isRegistryEntry({ ...good, [field]: value }), `${field}=${String(value)}`).toBe(true);
    for (const value of invalid) expect(isRegistryEntry({ ...good, [field]: value }), `${field}=${String(value)}`).toBe(false);
  });

  // #176 gateFlags: optional, but when present must be a string[] (fail closed on a malformed row).
  it("accepts an absent gateFlags", () => {
    expect(isRegistryEntry(good)).toBe(true);
  });
  it("accepts a well-formed string[] gateFlags", () => {
    expect(isRegistryEntry({ ...good, gateFlags: ["name-gaming-tell: tau2"] })).toBe(true);
    expect(isRegistryEntry({ ...good, gateFlags: [] })).toBe(true);
  });
  it("rejects a non-array gateFlags", () => {
    expect(isRegistryEntry({ ...good, gateFlags: "oops" })).toBe(false);
  });
  it("rejects a gateFlags array with a non-string element", () => {
    expect(isRegistryEntry({ ...good, gateFlags: ["ok", 42] })).toBe(false);
  });

  // #12: probeBatteryVersion / corpusFingerprint / evalServingConfig — optional, but shape-checked
  // when present so a malformed writer can't poison the durable registry (fail closed).
  it("accepts a row with no #12 versioning/serving-config fields (legacy row)", () => {
    expect(isRegistryEntry(good)).toBe(true);
  });
  it("accepts a well-formed probeBatteryVersion + corpusFingerprint", () => {
    expect(
      isRegistryEntry({ ...good, probeBatteryVersion: "2026.07.20-1", corpusFingerprint: "abc123" })
    ).toBe(true);
  });
  it("rejects a non-string probeBatteryVersion or corpusFingerprint", () => {
    expect(isRegistryEntry({ ...good, probeBatteryVersion: 1 })).toBe(false);
    expect(isRegistryEntry({ ...good, corpusFingerprint: {} })).toBe(false);
  });
  it("accepts a well-formed evalServingConfig", () => {
    expect(isRegistryEntry({ ...good, evalServingConfig: { ctx: 8192, repeats: 1, ngl: 99, flashAttn: "on" } })).toBe(
      true
    );
    // ngl/flashAttn are optional within the object
    expect(isRegistryEntry({ ...good, evalServingConfig: { ctx: 8192, repeats: 1 } })).toBe(true);
  });
  it("rejects a malformed evalServingConfig (missing/invalid required sub-fields)", () => {
    expect(isRegistryEntry({ ...good, evalServingConfig: { ctx: "8192", repeats: 1 } })).toBe(false);
    expect(isRegistryEntry({ ...good, evalServingConfig: { repeats: 1 } })).toBe(false);
    expect(isRegistryEntry({ ...good, evalServingConfig: "oops" })).toBe(false);
    expect(isRegistryEntry({ ...good, evalServingConfig: null })).toBe(false);
  });

  it("round-trips the #12 versioning + serving-config fields through appendEntry/readRegistry", () => {
    const e = makeEntry({
      probeBatteryVersion: "2026.07.20-1",
      corpusFingerprint: "deadbeef01234567",
      evalServingConfig: { ctx: 8192, repeats: 1, ngl: 99, flashAttn: "on" },
    });
    appendEntry(e, TMP);
    expect(readRegistry(TMP)[0]).toEqual(e);
  });
});
