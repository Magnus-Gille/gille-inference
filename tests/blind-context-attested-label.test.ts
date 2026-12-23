import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * INFER-533: in global owner mode the attached block is labelled with the kernel-attested target of
 * the open descriptor, not the realpath taken earlier, and a credential-shaped requested name is
 * refused even when it is a symlink alias of an ordinarily named file. Key mode refuses symlinks
 * and `..` already, so these cases only exist in global mode.
 */

const race = vi.hoisted(() => ({ onStat: null as ((path: string) => void) | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // The pre-open path check runs between realpath and open: the hook swaps a directory there.
    statSync: ((path: Parameters<typeof actual.statSync>[0], ...rest: unknown[]) => {
      const hook = race.onStat;
      if (hook !== null && typeof path === "string" && path.endsWith("/a/f.txt")) {
        race.onStat = null;
        hook(path);
      }
      return (actual.statSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.statSync,
  };
});

const { expandBlindContext, identifyKeyFileRoot, isStableKeyFileTree } = await import("../src/homeserver/blind-context.js");

const CAPS = { maxFileBytes: 262_144, maxTotalBytes: 1_048_576 };
const dirs: string[] = [];

function tmpRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bc-attested-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  race.onStat = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("blind context in global mode (INFER-533)", () => {
  it("labels the block with the attested target when a directory is swapped before open", () => {
    const root = tmpRoot();
    mkdirSync(join(root, "a"));
    mkdirSync(join(root, "b"));
    writeFileSync(join(root, "a", "f.txt"), "from a");
    writeFileSync(join(root, "b", "f.txt"), "from b");
    race.onStat = () => {
      renameSync(join(root, "a"), join(root, "a-old"));
      symlinkSync(join(root, "b"), join(root, "a"));
    };
    const result = expandBlindContext([join(root, "a", "f.txt")], { roots: [root], ...CAPS });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toContain("from b");
    expect(result.text).toContain(`===== FILE: ${join(root, "b", "f.txt")} =====`);
    expect(result.text).not.toContain(`===== FILE: ${join(root, "a", "f.txt")} =====`);
  });

  it("gives a key the uniform refusal for a credential-named target outside its grant", (ctx) => {
    // Key mode refuses a group/world-writable ancestor (sticky /tmp included), so this fixture lives
    // under the checkout, like tests/homeserver-ask-scope-files.test.ts.
    const safe = join(process.cwd(), ".test-tmp");
    mkdirSync(safe, { recursive: true, mode: 0o755 });
    // Key mode needs a stable (not group/world-writable) ancestry; a checkout under /tmp lacks it.
    if (!isStableKeyFileTree(realpathSync(safe))) ctx.skip();
    const root = realpathSync(mkdtempSync(join(safe, "bc-attested-key-")));
    dirs.push(root);
    mkdirSync(join(root, "granted"));
    mkdirSync(join(root, "other"));
    const tokenName = ["ghp", "_", "C".repeat(36)].join("");
    writeFileSync(join(root, "other", `${tokenName}.txt`), "secret-adjacent");
    writeFileSync(join(root, "other", "plain.txt"), "plain");
    const cfg = { roots: [root], ...CAPS, keyRoots: [identifyKeyFileRoot(join(root, "granted"))!] };
    const refusals = ["missing.txt", `${tokenName}.txt`, "plain.txt"].map((name, index) => {
      // An ordinary-looking requested name; only the target outside the grant differs.
      const alias = join(root, "granted", `link-${index}.txt`);
      symlinkSync(join(root, "other", name), alias);
      const result = expandBlindContext([alias], cfg);
      expect(result.ok).toBe(false);
      return result.ok ? null : { code: result.error.code, message: result.error.message.replace(alias, "<path>") };
    });
    // The same refusal whatever lies outside the grant.
    expect(new Set(refusals.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(refusals[0]!.code).toBe("outside_roots");
  });

  it("refuses a key's file uniformly when the descriptor path differs from the lookup, even inside its grant", (ctx) => {
    const safe = join(process.cwd(), ".test-tmp");
    mkdirSync(safe, { recursive: true, mode: 0o755 });
    // Key mode needs a stable (not group/world-writable) ancestry; a checkout under /tmp lacks it.
    if (!isStableKeyFileTree(realpathSync(safe))) ctx.skip();
    const root = realpathSync(mkdtempSync(join(safe, "bc-attested-rename-")));
    dirs.push(root);
    mkdirSync(join(root, "granted"));
    writeFileSync(join(root, "granted", "named.txt"), "named");
    writeFileSync(join(root, "granted", "renamed-elsewhere.txt"), "other");
    const cfg = { roots: [root], ...CAPS, keyRoots: [identifyKeyFileRoot(join(root, "granted"))!] };
    const file = join(root, "granted", "named.txt");
    expect(expandBlindContext([file], cfg).ok).toBe(true);
    const renamed = expandBlindContext([file], { ...cfg, descriptorPath: () => join(root, "granted", "renamed-elsewhere.txt") });
    expect(renamed.ok).toBe(false);
    if (renamed.ok) return;
    expect(renamed.error.code).toBe("outside_roots");
    expect(JSON.stringify(renamed.error)).not.toContain("renamed-elsewhere");
  });
});

// The credential-name refusal happens before any descriptor is opened, so it needs no /proc and runs
// on every platform.
describe("credential-shaped alias names in global mode (INFER-533)", () => {
  it.each([
    ["a dangling alias", (_root: string) => "/nonexistent-target.txt"],
    ["an alias to an oversized file", (root: string) => {
      writeFileSync(join(root, "big.txt"), "x".repeat(2048));
      return join(root, "big.txt");
    }],
  ])("never echoes a credential-shaped name in an earlier refusal: %s", (_label, target) => {
    const root = tmpRoot();
    const tokenName = ["ghp", "_", "B".repeat(36)].join("");
    const alias = join(root, `${tokenName}.txt`);
    symlinkSync(target(root), alias);
    const result = expandBlindContext([alias], { roots: [root], maxFileBytes: 1024, maxTotalBytes: 4096 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ code: "sensitive_path", path: null });
    expect(JSON.stringify(result.error)).not.toContain(tokenName);
  });

  it("refuses a credential-shaped alias name that points to an ordinarily named file", () => {
    const root = tmpRoot();
    writeFileSync(join(root, "plain.txt"), "plain content");
    const tokenName = ["ghp", "_", "A".repeat(36)].join("");
    const alias = join(root, `${tokenName}.txt`);
    symlinkSync(join(root, "plain.txt"), alias);
    const result = expandBlindContext([alias], { roots: [root], ...CAPS });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("sensitive_path");
    // The refusal never echoes the credential-shaped name.
    expect(result.error.path).toBeNull();
    expect(JSON.stringify(result.error)).not.toContain(tokenName);
  });
});

describe("unattested global-mode blind-context reads (INFER-532)", () => {
  it("allows unattested global mode on a stable tree, refuses on group/world-writable ancestors, and keeps key mode strict", (ctx) => {
    const safe = join(process.cwd(), ".test-tmp");
    mkdirSync(safe, { recursive: true, mode: 0o755 });
    if (!isStableKeyFileTree(realpathSync(safe))) ctx.skip();
    const root = realpathSync(mkdtempSync(join(safe, "bc-infer-532-")));
    chmodSync(root, 0o755);
    dirs.push(root);
    const stableDir = join(root, "stable");
    mkdirSync(stableDir, { mode: 0o755 });
    const stableFile = join(stableDir, "note.txt");
    writeFileSync(stableFile, "stable content");

    // Global mode without descriptor attestation succeeds on a stable tree.
    expect(expandBlindContext([stableFile], { roots: [root], ...CAPS, descriptorPath: () => null }).ok).toBe(true);

    // Key mode without descriptor attestation STILL fails closed even on a stable tree.
    const keyCfg = { roots: [root], ...CAPS, keyRoots: [identifyKeyFileRoot(stableDir)!], descriptorPath: () => null };
    const keyRes = expandBlindContext([stableFile], keyCfg);
    expect(keyRes.ok).toBe(false);
    if (!keyRes.ok) expect(keyRes.error.code).toBe("outside_roots");

    // Group-writable or world-writable ancestor fails closed in unattested global mode.
    for (const mode of [0o775, 0o777]) {
      const writableDir = join(root, `writable-${mode.toString(8)}`);
      mkdirSync(writableDir);
      chmodSync(writableDir, mode);
      const file = join(writableDir, "note.txt");
      writeFileSync(file, "mutable ancestor");
      const res = expandBlindContext([file], { roots: [root], ...CAPS, descriptorPath: () => null });
      expect(res.ok, `mode ${mode.toString(8)}`).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("outside_roots");
        expect(res.error.message).toContain("/proc/self/fd");
      }
    }
  });
});
