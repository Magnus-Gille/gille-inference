import { describe, it, expect, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync, unlinkSync, statSync } from "node:fs";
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

  it("rejects symlinks along auxiliary env paths (INFER-547)", () => {
    for (const key of ["ROCM_PATH", "GUFO_SDK_DIR", "LOCALE_ARCHIVE"] as const) {
      const root = makeTree();
      const base = join(root, "nix", "store", `${HASH}-gufo`);
      const linkPath = join(base, "sym");
      symlinkSync(`/nix/store/${HASH}-gufo/lib`, linkPath);
      const envPath = join(root, "gufo-runtime.env");
      writeFileSync(
        envPath,
        [
          `GUFO_BIN=/nix/store/${HASH}-gufo/bin/gufo`,
          `ROCM_PATH=/nix/store/${HASH}-gufo${key === "ROCM_PATH" ? "/sym/sub" : ""}`,
          `GUFO_SDK_DIR=/nix/store/${HASH}-gufo${key === "GUFO_SDK_DIR" ? "/sym/sub" : "/lib"}`,
          `LOCALE_ARCHIVE=/nix/store/${HASH}-gufo${key === "LOCALE_ARCHIVE" ? "/sym/sub" : "/lib"}`,
          "",
        ].join("\n"),
      );
      const res = verify(root, digestOf(root));
      expect(res.status, key).not.toBe(0);
      expect(res.stderr, key).toContain(`${key} path contains a symlink`);
    }
  });

  it("matches the golden manifest byte format across modes, symlink, FIFO, and UTF-8 names (INFER-547)", () => {
    const root = mkdtempSync(join(tmpdir(), "gufo-gold-"));
    cleanup.push(root);
    const pkg = join(root, "nix", "store", `${HASH}-gufo`);
    mkdirSync(join(pkg, "sticky"), { recursive: true });
    chmodSync(join(pkg, "sticky"), 0o1755);
    mkdirSync(join(pkg, "bin"), { recursive: true });
    writeFileSync(join(pkg, "bin", "gufo"), "#!/bin/sh\n");
    chmodSync(join(pkg, "bin", "gufo"), 0o755);
    writeFileSync(join(pkg, "åäö"), "hi\n");
    chmodSync(join(pkg, "åäö"), 0o644);
    symlinkSync(`/nix/store/${HASH}-gufo/åäö`, join(pkg, "l"));
    execFileSync("mkfifo", [join(pkg, "p")]);
    writeFileSync(join(root, "gufo-runtime.env"), `GUFO_BIN=/nix/store/${HASH}-gufo/bin/gufo\n`);
    chmodSync(join(root, "gufo-runtime.env"), 0o644);
    chmodSync(join(root, "nix"), 0o755);
    chmodSync(join(root, "nix", "store"), 0o755);
    chmodSync(pkg, 0o755);
    chmodSync(join(pkg, "bin"), 0o755);

    const src = readFileSync(SCRIPT, "utf8");
    const match = src.match(/python3 -I - \$scope <<'PY'\n([\s\S]*?)\nPY/);
    expect(match).not.toBeNull();
    const out = execFileSync(
      "bash",
      ["-c", `set -euo pipefail; cd "$1"; python3 -I - nix/store gufo-runtime.env <<'PY'\n${match![1]}\nPY`, "_", root],
      { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
    );
    const expected = [
      "f 644 67 605a3f549454128f4eb9e400b137bbf00359a616ffd338ee925bdc015b15400d gufo-runtime.env",
      "d 755 nix/store",
      `d 755 nix/store/${HASH}-gufo`,
      `d 755 nix/store/${HASH}-gufo/bin`,
      `f 755 10 a8076d3d28d21e02012b20eaf7dbf75409a6277134439025f282e368e3305abf nix/store/${HASH}-gufo/bin/gufo`,
      `l /nix/store/${HASH}-gufo/åäö nix/store/${HASH}-gufo/l`,
      `x fifo nix/store/${HASH}-gufo/p`,
      `d 1755 nix/store/${HASH}-gufo/sticky`,
      `f 644 3 98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4 nix/store/${HASH}-gufo/åäö`,
      "",
    ].join("\n");
    expect(out).toBe(expected);
    expect(createHash("sha256").update(out).digest("hex")).toBe(
      "3d7965106c979b94ab8dd69647161c314f09eac7fff3f3dcf5bd5da2519d3fa6",
    );
    // Also verify `stage-gufo-runtime.sh verify` computes the same digest and fails on the FIFO.
    const res = verify(root, "3d7965106c979b94ab8dd69647161c314f09eac7fff3f3dcf5bd5da2519d3fa6");
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/special files present/);
  });
});
