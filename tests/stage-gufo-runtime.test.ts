import { describe, it, expect, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, symlinkSync, unlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * scripts/stage-gufo-runtime.sh `verify` (INFER-545). The manifest digest must describe only
 * content, modes and link targets: a directory whose filesystem st_size differs (for example
 * after entries were created and removed) must not change the digest or its line order.
 */

const SCRIPT = join(__dirname, "..", "scripts", "stage-gufo-runtime.sh");
const HASH = "a".repeat(32);
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length) {
    const dir = cleanup.pop()!;
    execFileSync("chmod", ["-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTree(): string {
  const root = mkdtempSync(join(tmpdir(), "gufo-stage-"));
  cleanup.push(root);
  const pkg = join(root, "nix", "store", `${HASH}-gufo`);
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "lib"), { recursive: true });
  mkdirSync(join(pkg, "libz"), { recursive: true });
  writeFileSync(join(pkg, "bin", "gufo"), "#!/bin/sh\n");
  chmodSync(join(pkg, "bin", "gufo"), 0o755);
  writeFileSync(join(pkg, "lib", "f"), "hi\n");
  symlinkSync(`/nix/store/${HASH}-gufo/lib/f`, join(pkg, "l"));
  writeFileSync(
    join(root, "gufo-runtime.env"),
    [
      `GUFO_BIN=/nix/store/${HASH}-gufo/bin/gufo`,
      `ROCM_PATH=/nix/store/${HASH}-gufo`,
      `GUFO_SDK_DIR=/nix/store/${HASH}-gufo/lib`,
      "",
    ].join("\n"),
  );
  return root;
}

function verify(root: string, sha: string) {
  return spawnSync("bash", [SCRIPT, "verify", root, sha], { encoding: "utf8" });
}

function digestOf(root: string): string {
  const res = verify(root, "0".repeat(64));
  const match = /approved manifest \(([0-9a-f]{64})\)/.exec(res.stderr);
  expect(match, res.stderr).not.toBeNull();
  return match![1];
}

describe("stage-gufo-runtime.sh verify", () => {
  it("accepts a tree whose manifest matches", () => {
    const root = makeTree();
    const res = verify(root, digestOf(root));
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("verified");
  });

  it("ignores directory st_size when computing the manifest", (ctx) => {
    const a = makeTree();
    const b = makeTree();
    const lib = join(b, "nix", "store", `${HASH}-gufo`, "lib");
    const pads = Array.from({ length: 300 }, (_, i) => join(lib, `pad${i}-${"0".repeat(100)}`));
    for (const p of pads) writeFileSync(p, "");
    for (const p of pads) unlinkSync(p);
    // Precondition: this filesystem keeps the grown directory size; otherwise the case is moot.
    const sizeA = statSync(join(a, "nix", "store", `${HASH}-gufo`, "lib")).size;
    if (statSync(lib).size === sizeA) ctx.skip();
    const res = verify(b, digestOf(a));
    expect(res.status, res.stderr).toBe(0);
  });

  it("detects a changed file mode", () => {
    const a = makeTree();
    const b = makeTree();
    chmodSync(join(b, "nix", "store", `${HASH}-gufo`, "lib", "f"), 0o600);
    expect(verify(b, digestOf(a)).status).not.toBe(0);
  });

  it("rejects special files", () => {
    const root = makeTree();
    execFileSync("mkfifo", [join(root, "nix", "store", `${HASH}-gufo`, "p")]);
    const res = verify(root, digestOf(root));
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/special files present/);
  });
});
