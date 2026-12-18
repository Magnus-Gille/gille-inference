import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { autoExcludedModels, grantOnlyDenied, parseAttestation, readAttestation, readRootOwnedFile, clearAttestationCacheForTests } from "../src/homeserver/grant-only-models.js";

const GOOD = {
  schema: 1, model: "qwen4-35b-a3b-q8-swarm", ggufFile: "Qwen4-35B-A3B-Q8_0.gguf", ggufSha256: "a".repeat(64),
  runtimeCommit: "b".repeat(40), specSha256: "c".repeat(64), ticket: "INFER-574", attestedAt: "2026-12-15T10:00:00.000Z",
};

describe("grant-only models", () => {
  it("denies only keys whose own allow-list does not name the model", () => {
    expect(grantOnlyDenied("swarm", ["swarm"], [])).toBe(true);
    expect(grantOnlyDenied("swarm", ["swarm"], ["m1"])).toBe(true);
    expect(grantOnlyDenied("swarm", ["swarm"], ["swarm"])).toBe(false);
    expect(grantOnlyDenied("m1", ["swarm"], [])).toBe(false);
    expect(grantOnlyDenied(null, ["swarm"], [])).toBe(false);
    expect(grantOnlyDenied("swarm", undefined, [])).toBe(false);
  });

  it("excludes decision and grant-only models from automatic choice", () => {
    expect(autoExcludedModels({ systemOneModels: ["clef-flash"], grantOnlyModels: ["swarm"] })).toEqual(["clef-flash", "swarm"]);
    expect(autoExcludedModels({ systemOneModels: [] })).toEqual([]);
  });
});

describe("attestations", () => {
  it("publishes exactly the schema, without ticket or path", () => {
    expect(parseAttestation(JSON.stringify(GOOD), GOOD.model)).toEqual({
      gguf_file: GOOD.ggufFile, gguf_sha256: GOOD.ggufSha256, runtime_commit: GOOD.runtimeCommit,
      spec_sha256: GOOD.specSha256, attested_at: GOOD.attestedAt,
    });
  });

  it("refuses a file for another model, a path as file name, or malformed hashes", () => {
    expect(parseAttestation(JSON.stringify(GOOD), "other")).toBeNull();
    expect(parseAttestation(JSON.stringify({ ...GOOD, ggufFile: "/home/magnus/models/x.gguf" }), GOOD.model)).toBeNull();
    expect(parseAttestation(JSON.stringify({ ...GOOD, ggufFile: "../x.gguf" }), GOOD.model)).toBeNull();
    expect(parseAttestation(JSON.stringify({ ...GOOD, ggufSha256: "A".repeat(64) }), GOOD.model)).toBeNull();
    expect(parseAttestation(JSON.stringify({ ...GOOD, runtimeCommit: "74e7f446" }), GOOD.model)).toBeNull();
    expect(parseAttestation(JSON.stringify({ ...GOOD, schema: 2 }), GOOD.model)).toBeNull();
    expect(parseAttestation("not json", GOOD.model)).toBeNull();
  });

  it("reads per model id, never for an id that could escape the directory, and caches briefly", () => {
    clearAttestationCacheForTests();
    const reads: string[] = [];
    const read = (d: string, f: string): string => { reads.push(`${d}/${f}`); return JSON.stringify(GOOD); };
    let t = 0;
    expect(readAttestation("/att", GOOD.model, () => t, read)).not.toBeNull();
    expect(readAttestation("/att", GOOD.model, () => t, read)).not.toBeNull();
    expect(reads).toEqual([`/att/${GOOD.model}.json`]);
    t = 31_000;
    readAttestation("/att", GOOD.model, () => t, read);
    expect(reads).toHaveLength(2);
    expect(readAttestation("/att", "../etc/passwd", () => t, read)).toBeNull();
    expect(readAttestation("", GOOD.model, () => t, read)).toBeNull();
    expect(readAttestation("/att", "missing", () => t, () => { throw new Error("ENOENT"); })).toBeNull();
  });

  it("re-reads at once when the file is replaced or removed, inside the cache period", () => {
    clearAttestationCacheForTests();
    let body: string | null = JSON.stringify(GOOD);
    let stamp = "1:100:10";
    const read = (): string => { if (body === null) throw new Error("ENOENT"); return body; };
    expect(readAttestation("/att", GOOD.model, () => 0, read, () => stamp)?.gguf_sha256).toBe(GOOD.ggufSha256);
    body = JSON.stringify({ ...GOOD, ggufSha256: "b".repeat(64) });
    stamp = "2:200:10";
    expect(readAttestation("/att", GOOD.model, () => 1, read, () => stamp)?.gguf_sha256).toBe("b".repeat(64));
    body = null;
    stamp = "missing";
    expect(readAttestation("/att", GOOD.model, () => 2, read, () => stamp)).toBeNull();
  });

  it("does not trust a file or directory with another owner, group/other write, or a symlink", () => {
    const me = process.getuid?.() ?? 0;
    const dir = mkdtempSync(join(tmpdir(), "att-"));
    chmodSync(dir, 0o755);
    const file = `${GOOD.model}.json`;
    writeFileSync(join(dir, file), JSON.stringify(GOOD), { mode: 0o644 });
    expect(JSON.parse(readRootOwnedFile(dir, file, me))).toEqual(GOOD);
    expect(() => readRootOwnedFile(dir, file, me + 1)).toThrow(/root-only/);
    chmodSync(join(dir, file), 0o664);
    expect(() => readRootOwnedFile(dir, file, me)).toThrow(/root-only/);
    chmodSync(join(dir, file), 0o644);
    chmodSync(dir, 0o775);
    expect(() => readRootOwnedFile(dir, file, me)).toThrow(/root-only/);
    chmodSync(dir, 0o755);
    symlinkSync(join(dir, file), join(dir, "link.json"));
    expect(() => readRootOwnedFile(dir, "link.json", me)).toThrow();
  });
});
