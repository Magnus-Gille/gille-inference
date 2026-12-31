import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PromotionRolledBackError, parseManualSpec, renderManualEntry } from "../src/homeserver/manual-promotion.js";

// INFER-710: the transaction with its real files, lock, journal and restart command, against a
// pretend llama-swap. manual-promotion.test.ts covers its decisions with injected dependencies.

const BASE = 'health: ok\nmodels:\n  "old":\n    cmd: |\n      /bin/llama-server\n    ttl: 1800\n';
let dir: string;
let config: string;
let server: Server;
let warmupStatus: number;
let promote: typeof import("../scripts/promote-manual.js");

const spec = () => parseManualSpec([
  "key: new-model", `gguf: ${join(dir, "model.gguf")}`, `runtime_bin: ${join(dir, "llama-server")}`,
  "ctx: 8192", "ngl: 0", "ubatch: 512", "fa: off", "cache_ram_mib: 512", "ctk: f16", "ctv: f16", "ttl: 900",
].join("\n"));
const restarts = (): number => (existsSync(join(dir, "restarts")) ? readFileSync(join(dir, "restarts"), "utf8").length : 0);
const leftovers = (): string[] => readdirSync(dir).filter((f) => /\.(new|tmp|pending)$/.test(f));
const backups = (): string[] => readdirSync(dir).filter((f) => f.startsWith("manual-promotion-backup-"));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "promote-tx-"));
  config = join(dir, "config.yaml");
  server = createServer((req, res) => {
    req.resume();
    const ok = req.url === "/v1/models";
    res.writeHead(ok ? 200 : warmupStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok
      ? { data: [...readFileSync(config, "utf8").matchAll(/^  "([^"]+)":/gm)].map((m) => ({ id: m[1] })) }
      : { model: "new-model", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hello" } }] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  // install(1) without its root-only ownership change; the restart counts itself and can be told to fail.
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/install"), '#!/bin/sh\ncp "$7" "$8"\n', { mode: 0o755 });
  writeFileSync(join(dir, "restart.sh"), `#!/bin/sh\nprintf x >> ${dir}/restarts\ntest ! -e ${dir}/restart-fails\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${join(dir, "bin")}:${process.env["PATH"]}`);
  vi.stubEnv("LLAMASWAP_CONFIG", config);
  vi.stubEnv("LLAMASWAP_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("PROMOTE_RESTART_CMD", join(dir, "restart.sh"));
  vi.stubEnv("PROMOTE_MAX_SERVED", undefined);
  promote = await import("../scripts/promote-manual.js"); // reads its settings when it is loaded
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  warmupStatus = 200;
  writeFileSync(config, BASE);
  writeFileSync(join(dir, "model.gguf"), "x");
  writeFileSync(join(dir, "llama-server"), "x");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  for (const f of [...backups(), ...leftovers(), "restarts", "restart-fails"]) rmSync(join(dir, f), { force: true });
  vi.restoreAllMocks();
});

describe("promotion transaction on real files", () => {
  it("adds the entry, restarts once, keeps the old bytes as a backup and clears its record", async () => {
    const result = await promote.promoteTransactionally(spec(), { replace: false });
    expect(result).toMatchObject({ key: "new-model", restored: false });
    expect(readFileSync(config, "utf8")).toBe(`${BASE}${renderManualEntry(spec())}`);
    expect(backups().map((f) => readFileSync(join(dir, f), "utf8"))).toEqual([BASE]);
    expect(restarts()).toBe(1);
    expect(promote.promotionPending()).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("removes entries with the same lock, backup and record, and puts them back when the restart fails (INFER-750)", async () => {
    const second = "second-model";
    const both = `${BASE}${renderManualEntry(spec())}${renderManualEntry({ ...spec(), key: second })}`;
    writeFileSync(config, both);
    const restartCommand = [join(dir, "restart.sh")];
    expect(await promote.removeTransactionally(["new-model", second], { restartCommand })).toMatchObject({ key: "new-model,second-model", restored: false });
    expect(readFileSync(config, "utf8")).toBe(BASE);
    expect(backups().map((f) => readFileSync(join(dir, f), "utf8"))).toEqual([both]);
    expect(restarts()).toBe(1);
    expect(promote.promotionPending()).toBe(false);
    expect(leftovers()).toEqual([]);

    writeFileSync(config, both);
    writeFileSync(join(dir, "restart-fails"), "");
    await expect(promote.removeTransactionally(["new-model", second], { restartCommand })).rejects.toThrow(/restart/i);
    expect(readFileSync(config, "utf8")).toBe(both);
    expect(promote.promotionPending()).toBe(true); // the rollback's own restart failed too
  });

  it("restores the old config and restarts again when the new model does not answer", async () => {
    warmupStatus = 500;
    await expect(promote.promoteTransactionally(spec(), { replace: false })).rejects.toBeInstanceOf(PromotionRolledBackError);
    expect(readFileSync(config, "utf8")).toBe(BASE);
    expect(restarts()).toBe(2);
    expect(promote.promotionPending()).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("refuses new promotions after a rollback that could not restart, until a recovery succeeds", async () => {
    writeFileSync(join(dir, "restart-fails"), "");
    const failure = await promote.promoteTransactionally(spec(), { replace: false }).then(() => null, (e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PromotionRolledBackError);
    expect(promote.promotionPending()).toBe(true);
    const [backup] = backups();
    expect(promote.readPendingRecovery(config)).toMatchObject({ pending: true, backupExists: true, backupPath: join(dir, backup!) });

    rmSync(join(dir, "restart-fails"));
    const before = restarts();
    await expect(promote.promoteTransactionally(spec(), { replace: false })).rejects.toThrow(/earlier promotion was interrupted/);
    expect(restarts()).toBe(before);

    // As after a crash between the write and the rollback: the disk still holds the candidate.
    writeFileSync(config, `${BASE}${renderManualEntry(spec())}`);
    expect(await promote.recoverTransactionally()).toEqual({ recovered: true, backupId: backup!.replace(/\.yaml$/, "") });
    expect(readFileSync(config, "utf8")).toBe(BASE);
    expect(restarts()).toBe(before + 1);
    expect(promote.promotionPending()).toBe(false);
  });

  it("keeps the record when the recovery's restart fails", async () => {
    writeFileSync(join(dir, "restart-fails"), "");
    await promote.promoteTransactionally(spec(), { replace: false }).catch(() => undefined);
    await expect(promote.recoverTransactionally()).rejects.toThrow();
    expect(promote.promotionPending()).toBe(true);
  });

  it("changes nothing when there is nothing to recover or an artifact is missing", async () => {
    expect(await promote.recoverTransactionally()).toEqual({ recovered: false, backupId: null });
    const wanted = spec();
    rmSync(join(dir, "model.gguf"));
    await expect(promote.promoteTransactionally(wanted, { replace: false })).rejects.toThrow(/not present on disk/);
    expect(readFileSync(config, "utf8")).toBe(BASE);
    expect([restarts(), backups(), leftovers()]).toEqual([0, [], []]);
  });

  it("lets only one of two simultaneous promotions run", async () => {
    const results = await Promise.allSettled([1, 2].map(() => promote.promoteTransactionally(spec(), { replace: false })));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/another promotion holds|additive only/);
    expect(restarts()).toBe(1);
  });
});
