import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDb, initDb } from "../src/db.js";
import { APPROVAL_NAMESPACE, loadSigners, parseSigners, touchRequired } from "../src/homeserver/admin-key-gate.js";
import { cmdKeys, parseArgs } from "../src/homeserver/cli.js";
import {
  abortKeyRotation, authorizeAdminKeyOperation, listKeyRotations, listKeys, mintKey, restrictKey, revokeKey, rotateKey, stageKeyRotation,
  type KeyDefaults,
} from "../src/homeserver/keystore.js";
import { adminKeyCommand, runAdminTouch } from "../client/m5-admin-touch.mjs";
import { rotateOwnerKey } from "../client/m5-rotate-owner.mjs";
import { runKeyvault } from "../client/m5-keyvault.mjs";
import { fakeSecurityKey } from "./sk-authenticator.js";

// The signers file must belong to root. Tests may run as another user, so pretend it does.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: ((path: string) => {
      const st = fs.lstatSync(path);
      if (String(path).includes("hs-gate-signers-")) st.uid = 0;
      return st;
    }) as typeof fs.lstatSync,
  };
});

const DEFAULTS: KeyDefaults = { rpm: 60, tpm: 60_000, dailyTokenBudget: 0, maxParallel: 1 };
const daily = fakeSecurityKey("ed25519");
const backup = fakeSecurityKey("ecdsa");
const stranger = fakeSecurityKey("ed25519");
let signersFile = "";

function writeSigners(...lines: string[]): void {
  writeFileSync(signersFile, `# enrolled keys\n${lines.join("\n")}\n`, { mode: 0o644 });
}

beforeEach(() => {
  initDb(join(mkdtempSync(join(tmpdir(), "hs-gate-db-")), "test.db"));
  signersFile = join(mkdtempSync(join(tmpdir(), "hs-gate-signers-")), "admin-signers");
  writeSigners(daily.line("daily"), backup.line("backup"));
  vi.stubEnv("HOMESERVER_ADMIN_SIGNERS_FILE", signersFile);
  vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "required");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const aliases = (): string[] => listKeys({ includeRevoked: true }).map((k) => k.alias);

/** Run one `keys` command as the host would; returns its stdout and any error text. */
function host(...argv: string[]): { stdout: string; error: string } {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
  try {
    cmdKeys(parseArgs(argv));
    return { stdout: `${lines.join("\n")}\n`, error: "" };
  } catch (err) {
    return { stdout: `${lines.join("\n")}\n`, error: (err as Error).message };
  } finally {
    log.mockRestore();
  }
}

/** Get a challenge for a command, sign it, and return the two approval flags. */
function approve(argv: string[], key = daily, opts: { flags?: number } = {}): string[] {
  const out = host("authorize", ...argv);
  expect(out.error).toBe("");
  const id = /^challenge: (\S+)$/m.exec(out.stdout)![1]!;
  const message = Buffer.from(/^message: (\S+)$/m.exec(out.stdout)![1]!, "base64url");
  return ["--challenge", id, "--approval", key.sign(message, APPROVAL_NAMESPACE, opts).toString("base64url")];
}

const MINT = ["mint", "--alias", "boss", "--tier", "owner", "--scope", "admin"];

describe("touch gate for admin keys (INFER-341)", () => {
  it("is off by default and then changes nothing", () => {
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", undefined);
    vi.stubEnv("HOMESERVER_ADMIN_SIGNERS_FILE", undefined);
    expect(mintKey({ alias: "boss", tier: "owner", scope: "admin" }, DEFAULTS).record.scope).toBe("admin");
    expect(rotateKey("boss", {}, DEFAULTS).record.scope).toBe("admin");
    expect(stageKeyRotation("boss", {}, DEFAULTS).record.scope).toBe("admin");
  });

  it("leaves every other scope, and abort and revoke, without a touch", () => {
    for (const scope of ["agent", "ask", "inference", "monitor", "render", "tts", "maintenance"] as const) {
      mintKey({ alias: `k-${scope}`, tier: "owner", scope }, DEFAULTS);
    }
    rotateKey("k-agent", {}, DEFAULTS);
    expect(host("authorize", "mint", "--alias", "x", "--tier", "owner").error).toMatch(/needs no approval/);
    expect(aliases()).not.toContain("x");
    host(...MINT, ...approve(MINT));
    const stage = ["stage", "--alias", "boss"];
    expect(host(...stage, ...approve(stage)).error).toBe("");
    abortKeyRotation(listKeyRotations()[0]!.planId);
    expect(revokeKey("boss")).toBe(true);
  });

  it("refuses mint, rotate and stage without an approval, before any write", () => {
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "off");
    mintKey({ alias: "boss", tier: "owner", scope: "admin" }, DEFAULTS);
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "required");
    const before = getDb().prepare("SELECT * FROM api_keys").all();
    expect(() => mintKey({ alias: "two", tier: "owner", scope: "admin" }, DEFAULTS)).toThrow(/^admin_approval_required:/);
    // Neither names a scope: both inherit admin from the current key.
    expect(() => rotateKey("boss", {}, DEFAULTS)).toThrow(/^admin_approval_required:/);
    expect(() => stageKeyRotation("boss", {}, DEFAULTS)).toThrow(/^admin_approval_required:/);
    expect(getDb().prepare("SELECT * FROM api_keys").all()).toEqual(before);
    expect(listKeyRotations()).toEqual([]);
  });

  it("asking for a challenge writes no key, and an approved operation is recorded", () => {
    const flags = approve(MINT, backup);
    expect(aliases()).toEqual([]);
    const done = host(...MINT, ...flags);
    expect(done.error).toBe("");
    expect(done.stdout).toMatch(/hs_owner_/);
    const row = getDb().prepare("SELECT * FROM admin_key_challenges").get() as Record<string, string>;
    expect(row["signer_name"]).toBe("backup");
    expect(row["used_at"]).not.toBeNull();
    const audit = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(audit).toMatch(/keys\.admin-approved action=mint alias=boss signer=backup key=SHA256:/);
    expect(audit + JSON.stringify(row)).not.toMatch(/hs_owner_/);
    expect(audit).not.toContain(flags[3]);
  });

  it("approves rotate and stage, including the overlap", () => {
    host(...MINT, ...approve(MINT));
    const rotate = ["rotate", "--alias", "boss"];
    expect(host(...rotate, ...approve(rotate)).error).toBe("");
    const stage = ["stage", "--alias", "boss", "--overlap", "600"];
    const flags = approve(stage);
    expect(host("stage", "--alias", "boss", "--overlap", "86400", ...flags).error).toMatch(/^admin_approval_mismatch:/);
    expect(host(...stage, ...flags).error).toBe("");
    expect(listKeyRotations()).toHaveLength(1);
  });

  it("refuses a reused, late, foreign, untouched or changed approval", () => {
    const used = approve(MINT);
    expect(host(...MINT, ...used).error).toBe("");
    revokeKey("boss");
    const second = ["mint", "--alias", "second", "--tier", "owner", "--scope", "admin"];
    expect(host(...second, ...used).error).toMatch(/^admin_approval_used:/);
    expect(host(...second, ...approve(second, stranger)).error).toMatch(/^admin_approval_invalid: .*not enrolled/);
    expect(host(...second, ...approve(second, daily, { flags: 0 })).error).toMatch(/^admin_approval_invalid: .*without being touched/);

    const flags = approve(second);
    for (const change of [["--ttl", "60"], ["--rpm", "9999"], ["--models", "m"], ["--credits", "5"], ["--parallel", "9"]]) {
      expect(host(...second, ...change, ...flags).error, change[0]).toMatch(/^admin_approval_mismatch:/);
    }
    // A signature for one challenge does not fit another.
    expect(host(...second, "--challenge", approve(second)[1]!, "--approval", flags[3]!).error).toMatch(/^admin_approval_invalid:/);
    expect(host(...second, "--challenge", flags[1]!).error).toMatch(/given together/);

    vi.useFakeTimers({ now: Date.now() + 181_000 });
    expect(host(...second, ...flags).error).toMatch(/^admin_approval_expired:/);
    expect(aliases()).toEqual(["boss"]);
  });

  it("releases the approval when the write itself fails", () => {
    const flags = approve(MINT);
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "off");
    mintKey({ alias: "boss", tier: "owner", scope: "agent" }, DEFAULTS);
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "required");
    expect(host(...MINT, ...flags).error).toMatch(/already exists/);
    expect(getDb().prepare("SELECT used_at FROM admin_key_challenges").get()).toEqual({ used_at: null });
  });

  it("fails closed on a bad switch or signers file", () => {
    const refused = (): void => expect(() => mintKey({ alias: "x", tier: "owner", scope: "admin" }, DEFAULTS)).toThrow(/^admin_signers_unusable:/);
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "on");
    refused();
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "required");
    writeSigners(daily.line("daily"));
    refused(); // no backup key
    writeSigners(daily.line("daily"), daily.line("backup"));
    refused(); // the same key twice
    writeSigners(daily.line("daily"), "backup ssh-ed25519 AAAA");
    refused();
    writeSigners(daily.line("daily"), backup.line("backup"));
    chmodSync(signersFile, 0o666);
    refused();
    vi.stubEnv("HOMESERVER_ADMIN_SIGNERS_FILE", join(signersFile, "missing"));
    refused();
    vi.stubEnv("HOMESERVER_ADMIN_SIGNERS_FILE", undefined);
    refused();
    expect(aliases()).toEqual([]);
  });

  it("requires the file to belong to the trusted account, and reads both keys", () => {
    chmodSync(signersFile, 0o644);
    expect(() => loadSigners(process.env, 12_345)).toThrow(/owned by root/);
    expect(parseSigners(`${daily.line("daily")}\n\n# x\n${backup.line("backup")}`).map((s) => s.name)).toEqual(["daily", "backup"]);
    expect(touchRequired({})).toBe(false);
  });

  it("refuses when the setting is missing after a touch has been required, and logs an explicit off", () => {
    expect(host("touch-status")).toMatchObject({ error: "", stdout: expect.stringMatching(/required[\s\S]*daily[\s\S]*backup/) });
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", undefined);
    expect(host(...MINT).error).toMatch(/^admin_signers_unusable: .*load gateway\.env/);
    expect(host("touch-status")).toMatchObject({ stdout: "\n", error: expect.stringMatching(/not loaded/) });
    expect(aliases()).toEqual([]);
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "off");
    expect(host(...MINT).error).toBe("");
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toMatch(/keys\.admin-without-touch action=mint alias=boss/);
  });

  it("remembers the requirement from the first approval request, even if it is never used", () => {
    expect(host("authorize", ...MINT).error).toBe("");
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", undefined);
    expect(host(...MINT).error).toMatch(/load gateway\.env/);
  });

  it("reports a host without the feature as off, not as a fault", () => {
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", undefined);
    vi.stubEnv("HOMESERVER_ADMIN_SIGNERS_FILE", undefined);
    expect(host("touch-status")).toEqual({ stdout: "touch for admin keys: off\n", error: "" });
  });

  it("prints no key when authorize is asked about a key that needs no approval", () => {
    const out = host("authorize", "mint", "--alias", "plain", "--tier", "owner", "--scope", "agent");
    expect(out.error).toMatch(/needs no approval/);
    expect(out.stdout.trim()).toBe("");
    expect(aliases()).toEqual([]);
  });

  it("does not let a restricted key outlive the maintenance maximum", () => {
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "off");
    mintKey({ alias: "boss", tier: "owner", scope: "admin" }, DEFAULTS);
    expect(() => restrictKey("boss", { scope: "maintenance" })).toThrow(/at most 86400s/);
    expect(restrictKey("boss", { scope: "maintenance", expiresInSeconds: 3_600 }).after.scope).toBe("maintenance");
  });

  it("does not leave a challenge behind for an operation that would fail", () => {
    expect(() => authorizeAdminKeyOperation((authorization) => {
      stageKeyRotation("nobody", { scope: "admin" }, DEFAULTS, { authorization });
    })).toThrow(/no active key/);
  });
});

/** The Mac tools against the real host commands; only ssh, ssh-keygen and Keychain are faked. */
function mac(opts: { key?: typeof daily; touch?: boolean; mangle?: (stdout: string) => string } = {}) {
  const sshCalls: string[] = [];
  const handles: string[] = [];
  const keychain = new Map<string, string>([["gateway-owner", "hs_owner_old"]]);
  const run = async (command: string, args: string[], options: { input?: string } = {}) => {
    if (command === "ssh") {
      const argv = args.slice(args.indexOf("sudo -n /bin/sh -s --") + 2);
      sshCalls.push(argv[0]!);
      const { stdout, error } = host(...argv);
      const text = argv[0] === "authorize" && opts.mangle ? opts.mangle(stdout) : stdout;
      return error ? { code: 1, stdout: "", stderr: `${error}\n` } : { code: 0, stdout: text, stderr: "" };
    }
    if (command === "ssh-keygen") {
      handles.push(args[args.indexOf("-f") + 1]!);
      if (opts.touch === false) throw new Error("timeout");
      return { code: 0, stdout: (opts.key ?? daily).armored(options.input!, args[args.indexOf("-n") + 1]!), stderr: "" };
    }
    if (command === "/usr/bin/security") {
      const words = options.input!.trim().split(" ");
      keychain.set(words[words.indexOf("-a") + 1]!, words.at(-1)!);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "security") {
      const value = keychain.get(args[args.indexOf("-a") + 1]!);
      return value === undefined ? { code: 44, stdout: "", stderr: "" } : { code: 0, stdout: `${value}\n`, stderr: "" };
    }
    throw new Error(`unexpected ${command}`);
  };
  return { run, sshCalls, handles, keychain };
}
const TOUCH = { home: "/home/test", exists: () => true };

describe("Mac side of the touch gate (INFER-341)", () => {
  it("asks for one touch only when the host requires it", async () => {
    const on = mac();
    const log: string[] = [];
    const out = await adminKeyCommand(on.run, "m5", "boss", MINT, { ...TOUCH, log: (l: string) => log.push(l) });
    expect(out).toMatch(/minted owner key 'boss'/);
    expect(on.sshCalls).toEqual(["mint", "authorize", "mint"]);
    expect(on.handles).toEqual(["/home/test/.ssh/gille-admin-daily"]);
    expect(log.join("\n")).toMatch(/mint admin key 'boss', valid 30 days[\s\S]*touch the daily YubiKey now/);

    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "off");
    const off = mac();
    await adminKeyCommand(off.run, "m5", "plain", ["mint", "--alias", "plain", "--tier", "owner", "--scope", "admin"], TOUCH);
    expect(off.sshCalls).toEqual(["mint"]);
    expect(off.handles).toEqual([]);
  });

  it("changes nothing without a touch, and never signs another operation", async () => {
    await expect(adminKeyCommand(mac({ touch: false }).run, "m5", "boss", MINT, TOUCH)).rejects.toMatchObject({ code: "touch_missing" });
    await expect(adminKeyCommand(mac().run, "m5", "boss", MINT, { ...TOUCH, exists: () => false })).rejects.toMatchObject({ code: "yubikey_not_enrolled" });
    const swap = (stdout: string): string => stdout.replace(/^message: (\S+)$/m, (_m, b64: string) =>
      `message: ${Buffer.from(Buffer.from(b64, "base64url").toString().replace('"alias":"boss"', '"alias":"evil"')).toString("base64url")}`);
    const swapped = mac({ mangle: swap });
    await expect(adminKeyCommand(swapped.run, "m5", "boss", MINT, TOUCH)).rejects.toMatchObject({ code: "touch_challenge_mismatch" });
    const garbage = mac({ mangle: () => "message: aGVsbG8\n" });
    await expect(adminKeyCommand(garbage.run, "m5", "boss", MINT, TOUCH)).rejects.toMatchObject({ code: "touch_challenge_invalid" });
    expect([...swapped.handles, ...garbage.handles]).toEqual([]);
    expect(aliases()).toEqual([]);
  });

  it("never signs other limits or replaced keys than requested, and passes on the host's refusal", async () => {
    const args = [...MINT, "--models", "m1", "--rpm", "5", "--credits", "10"];
    const change = (from: RegExp, to: string) => (stdout: string): string => stdout.replace(/^message: (\S+)$/m, (_m, b64: string) => {
      const text = Buffer.from(b64, "base64url").toString();
      expect(text).toMatch(from);
      return `message: ${Buffer.from(text.replace(from, to)).toString("base64url")}`;
    });
    for (const mangle of [
      change(/"rpm":5/, '"rpm":999'), change(/"creditLimit":10/, '"creditLimit":0'),
      change(/"modelAllowList":\["m1"\]/, '"modelAllowList":[]'), change(/"replaces":\[\]/, '"replaces":["victim"]'),
    ]) {
      const m = mac({ mangle });
      await expect(adminKeyCommand(m.run, "m5", "boss", args, TOUCH)).rejects.toMatchObject({ code: "touch_challenge_mismatch" });
      expect(m.handles).toEqual([]);
    }
    await expect(adminKeyCommand(mac({ key: stranger }).run, "m5", "boss", args, TOUCH))
      .rejects.toMatchObject({ code: "touch_refused", message: expect.stringMatching(/admin_approval_invalid/) });
    writeSigners(daily.line("daily"));
    await expect(adminKeyCommand(mac().run, "m5", "boss", args, TOUCH))
      .rejects.toMatchObject({ code: "touch_refused", message: expect.stringMatching(/admin_signers_unusable: at least 2/) });
    expect(aliases()).toEqual([]);
    writeSigners(daily.line("daily"), backup.line("backup"));
    expect(await adminKeyCommand(mac().run, "m5", "boss", args, TOUCH)).toMatch(/minted owner key 'boss'/);
  });

  it("proves an enrolled key while the gate is still off, without creating anything", async () => {
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "off");
    const m = mac({ key: backup });
    let text = "";
    await runAdminTouch(["test", "--m5-host", "m5", "--yubikey", "backup"], { run: m.run, out: (t: string) => { text += t; }, err: () => undefined, ...TOUCH });
    expect(text).toMatch(/touch verified for 'backup'/);
    expect(m.handles).toEqual(["/home/test/.ssh/gille-admin-backup"]);
    expect(aliases()).toEqual([]);
    // A test approval cannot be used for a key.
    const test = host("touch-test").stdout;
    const id = /^challenge: (\S+)$/m.exec(test)![1]!;
    const message = Buffer.from(/^message: (\S+)$/m.exec(test)![1]!, "base64url");
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "required");
    expect(host(...MINT, "--challenge", id, "--approval", daily.sign(message, APPROVAL_NAMESPACE).toString("base64url")).error)
      .toMatch(/^admin_approval_mismatch:/);
  });

  it("rotate-owner stops cleanly without a touch, and stages after one", async () => {
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "off");
    mintKey({ alias: "gateway-owner", tier: "owner", scope: "admin" }, DEFAULTS);
    vi.stubEnv("HOMESERVER_ADMIN_KEY_TOUCH", "required");
    vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "hs-gate-home-")));
    const m = mac();
    const rotate = () => rotateOwnerKey({
      sshTarget: "m5", profileConfig: { publicGatewayUrl: "https://inference.example.test" }, authHelper: "/opt/m5-auth",
      run: m.run, fetch: async (_url: string, init: { headers: { authorization: string } }) =>
        ({ status: init.headers.authorization === "Bearer hs_owner_old" ? 200 : 503, body: { cancel: async () => undefined } }),
    });
    await expect(rotate()).rejects.toMatchObject({ code: "yubikey_not_enrolled" });
    expect(listKeyRotations()).toEqual([]);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(process.env["HOME"]!, ".ssh"));
    writeFileSync(join(process.env["HOME"]!, ".ssh", "gille-admin-daily"), "handle");
    // The replacement is staged after the touch; the fake gateway then rejects it, so it is aborted.
    await expect(rotate()).rejects.toMatchObject({ code: "replacement_probe_failed_aborted" });
    expect(listKeyRotations().map((p) => p.status)).toEqual(["aborted"]);
    expect(m.keychain.get("gateway-owner")).toBe("hs_owner_old");
  });

  it("m5-keyvault does not report a revoked key when the touch never came", async () => {
    const m = mac({ touch: false });
    vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "hs-gate-home-")));
    await expect(runKeyvault(["mint", "--m5-host", "m5", "--alias", "boss", "--tier", "owner", "--scope", "admin"], { run: m.run, out: () => undefined }))
      .rejects.toMatchObject({ code: "yubikey_not_enrolled" });
    expect(m.sshCalls).toEqual(["mint", "authorize"]);
    expect(aliases()).toEqual([]);
  });
});
