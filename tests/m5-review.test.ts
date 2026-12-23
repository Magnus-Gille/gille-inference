import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../client/m5.mjs";
import {
  REVIEW_DENIAL_CODES,
  REVIEW_VERDICT_SCHEMA,
  buildReviewPrompt,
  ReviewDenied,
  REVIEW_GIT_CONFIG,
  REVIEW_GIT_ENV,
  containsSensitiveContent,
  githubRepoFromRemote,
  isSensitivePath,
  loadReviewConfig,
  resolveGitBinary,
  gitVersionSupported,
  parseGitVersion,
  parseNameStatusZ,
  parseReviewArgs,
  parseVerdict,
  verdictProblem,
  prepareReview,
  runReview,
  validateReviewConfig,
} from "../client/m5-review.mjs";

const REPO_ID = "Magnus-Gille/gille-inference";
function configFor(dir: string, extra: Record<string, unknown> = {}) {
  return validateReviewConfig({ version: 1, repositories: { [dir]: REPO_ID }, model: "qwen3-coder-next-80b", ...extra })!;
}
const PRIVATE_KEY_LINE = ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ");
const FAKE_TOKEN = ["ghp", "_", "A".repeat(36)].join("");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Fixture git runs with an explicit environment allowlist: no inherited config, URL rewrites or
// transports other than the local `file` one.
const FIXTURE_GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: "/nonexistent-m5-review-test-home",
  XDG_CONFIG_HOME: "/nonexistent-m5-review-test-home",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: FIXTURE_GIT_ENV }).trim();
}

function repo(remote = "git@github.com:Magnus-Gille/gille-inference.git", trackBase = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "m5-review-")));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "test");
  if (remote) git(dir, "remote", "add", "origin", remote);
  write(dir, "src/a.ts", "export const a = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  // A fetched base: present on a remote-tracking branch of origin.
  if (trackBase) git(dir, "update-ref", "refs/remotes/origin/main", base);
  return { dir, base, config: configFor(dir) };
}

function write(dir: string, path: string, content: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}

function commit(dir: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) write(dir, path, content);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "change");
  return git(dir, "rev-parse", "HEAD");
}

async function denialsOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ReviewDenied) return error.denials;
    throw error;
  }
  throw new Error("expected a denial");
}

describe("m5 review checks (INFER-249)", () => {
  it("parses GitHub remotes to owner/repo and rejects lookalikes", () => {
    expect(githubRepoFromRemote("git@github.com:Magnus-Gille/x.git")).toBe("magnus-gille/x");
    expect(githubRepoFromRemote("https://github.com/Magnus-Gille/x")).toBe("magnus-gille/x");
    expect(githubRepoFromRemote("ssh://git@github.com/Magnus-Gille/x.git")).toBe("magnus-gille/x");
    // Surrounding whitespace is part of the path git would fetch, so it is never stripped.
    expect(githubRepoFromRemote("ssh://git@github.com/Magnus-Gille/x.git\n")).toBeNull();
    expect(githubRepoFromRemote("git@github.com:Magnus-Gille/x.git ")).toBeNull();
    expect(githubRepoFromRemote(" https://github.com/Magnus-Gille/x")).toBeNull();
    expect(githubRepoFromRemote("https://github.com.evil.invalid/Magnus-Gille/x")).toBeNull();
    expect(githubRepoFromRemote("https://user@github.com/Magnus-Gille/x")).toBeNull();
    expect(githubRepoFromRemote("/local/path/x.git")).toBeNull();
  });

  it("validates review.json strictly and canonicalizes checkout paths", async () => {
    expect(validateReviewConfig({ version: 1, reviewOwners: ["Magnus-Gille"] })).toBeNull();
    expect(validateReviewConfig({ version: 1, repositories: {} })).toBeNull();
    expect(validateReviewConfig({ version: 1, repositories: { "relative/x": REPO_ID } })).toBeNull();
    expect(validateReviewConfig({ version: 1, repositories: { "/x": "Magnus-Gille" } })).toBeNull();
    const { dir } = repo();
    const link = join(realpathSync(tmpdir()), `m5-review-link-${process.pid}-${Date.now()}`);
    symlinkSync(dir, link);
    dirs.push(link);
    const loaded = await loadReviewConfig("/ignored", (async () =>
      JSON.stringify({ version: 1, repositories: { [link]: REPO_ID, "/does/not/exist": REPO_ID } })) as never);
    expect([...loaded!.repositories]).toEqual([[dir, "magnus-gille/gille-inference"]]);
  });

  it("runs git with transports, lazy fetch, credential helpers and relative diffs disabled", () => {
    expect(REVIEW_GIT_ENV).toMatchObject({ GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" });
    for (const entry of ["protocol.allow=never", "credential.helper=", "diff.relative=false", "core.fsmonitor=", "diff.orderFile="]) {
      expect(REVIEW_GIT_CONFIG).toContain(entry);
    }
  });

  it("matches the shared secret denylist on real paths", () => {
    for (const path of [".env", "deploy/.env.production", "a/.git/config", "data/x.json", "k/id_ed25519",
      "x/server.pem", "STATUS.md", "db/prod.sqlite", "aws-credentials.json", "secrets/a.txt",
      ".env~", "a/.env.bak", ".envrc", "src/bad\nname.ts", ".env.local/settings.txt", "a/.env/x.txt",
      "credentialsBackup.json", "secrets2.yaml", "k/id_rsa2", "app.credentialsStore.ts"]) {
      expect(isSensitivePath(path), path).toBe(true);
    }
    for (const path of ["src/a.ts", "docs/observability.md", "tests/env.test.ts"]) {
      expect(isSensitivePath(path), path).toBe(false);
    }
    for (const prefix of ["hs_owner_", "hs_guest_", "hs_oat_", "hs_ort_"]) {
      expect(containsSensitiveContent(`x ${prefix}${"a".repeat(24)}`), prefix).toBe(true);
      expect(containsSensitiveContent(`x_${prefix}${"a".repeat(24)}`), `glued ${prefix}`).toBe(true);
      expect(containsSensitiveContent(`key9${prefix}${"a".repeat(24)}`), `glued ${prefix}`).toBe(true);
    }
    const invite = ["inv", "_", "Ab9-_".repeat(9)].join("");
    for (const token of [FAKE_TOKEN, invite, ["sk", "-proj-", "b".repeat(30)].join(""), ["AKIA", "Q".repeat(16)].join(""),
      ["AI", "za", "c".repeat(35)].join("")]) {
      expect(containsSensitiveContent(token), "alone").toBe(true);
      expect(containsSensitiveContent(`x_${token}`), "glued").toBe(true);
      expect(containsSensitiveContent(`${token}Z9_more`), "suffixed").toBe(true);
      const once = [...token].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
      expect(containsSensitiveContent(`https://x.invalid/?t=${once}`), "percent-encoded").toBe(true);
      expect(containsSensitiveContent(`https://x.invalid/?t=${once.replaceAll("%", "%25")}`), "double-encoded").toBe(true);
    }
  });

  it("parses renames from NUL-separated name-status output", () => {
    expect(parseNameStatusZ("M\0src/a.ts\0R100\0old.ts\0.env\0")).toEqual([
      { status: "M", paths: ["src/a.ts"] },
      { status: "R", paths: ["old.ts", ".env"] },
    ]);
  });

  it("decodes name-status bytes strictly per path", () => {
    const valid = Buffer.from("M\0notes-\uFFFD.txt\0", "utf8");
    expect(parseNameStatusZ(valid)).toEqual([{ status: "M", paths: ["notes-\uFFFD.txt"] }]);
    expect(isSensitivePath("notes-\uFFFD.txt")).toBe(false);
    // A leading U+FEFF is part of the name, not a byte-order mark to strip.
    expect(parseNameStatusZ(Buffer.from("M\0\uFEFF\0", "utf8"))).toEqual([{ status: "M", paths: ["\uFEFF"] }]);
    expect(isSensitivePath("\uFEFF")).toBe(false);
    const invalid = Buffer.concat([Buffer.from("M\0notes-"), Buffer.from([0xff]), Buffer.from(".txt\0")]);
    const [entry] = parseNameStatusZ(invalid);
    expect(isSensitivePath(entry!.paths[0]!)).toBe(true);
  });

  it("allows a validly encoded U+FFFD filename end to end", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "notes-\uFFFD.txt": "hello\n" });
    const prepared = await prepareReview({ cwd: dir, base, head, config });
    expect(prepared.fileCount).toBe(1);
    expect(prepared.diff).toContain("notes-\uFFFD.txt");
  });

  it("refuses everything when review.json is absent", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config: null }))).toEqual([
      { code: "review_feature_disabled" },
    ]);
  });

  it("prepares a clean owner diff", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const prepared = await prepareReview({ cwd: dir, base, head, config });
    expect(prepared.fileCount).toBe(1);
    expect(prepared.diff).toContain("+export const a = 2;");
    expect(prepared.headSha).toBe(head);
  });

  it("names every failing check by index, never by path or content", async () => {
    const { dir, base, config } = repo("https://github.com/someone-else/fork.git");
    const head = commit(dir, {
      "deploy/.env": "X=1\n",
      "src/b.ts": `// ${FAKE_TOKEN}\n`,
      "src/c.ts": `${PRIVATE_KEY_LINE}\n`,
    });
    const denials = await denialsOf(prepareReview({ cwd: dir, base, head, config }));
    expect(denials.map((d: { code: string }) => d.code)).toEqual([
      "review_repo_not_allowed",
      "review_secret_path",
      "review_secret_content",
      "review_secret_content",
      "review_secret_content",
    ]);
    // The private key is also caught by the whole-blob check, by file index.
    expect(denials[4]).toEqual({ code: "review_secret_content", ref: "file#3" });
    expect(denials[1]).toEqual({ code: "review_secret_path", ref: "file#1" });
    const serialized = JSON.stringify(new ReviewDenied(denials).toJSON());
    expect(serialized).not.toContain(".env");
    expect(serialized).not.toContain("someone-else");
    expect(serialized).not.toContain(FAKE_TOKEN);
    for (const denial of denials) expect(REVIEW_DENIAL_CODES).toContain(denial.code);
  });

  it("refuses a checkout the owner did not list, even with the right remote", async () => {
    const listed = repo();
    const clone = repo();
    const head = commit(clone.dir, { "src/a.ts": "export const a = 2;\n" });
    expect(await denialsOf(prepareReview({ cwd: clone.dir, base: clone.base, head, config: listed.config })))
      .toEqual([{ code: "review_checkout_not_allowed" }]);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "m5-review-nogit-")));
    dirs.push(outside);
    expect(await denialsOf(prepareReview({ cwd: outside, base: clone.base, head, config: listed.config })))
      .toEqual([{ code: "review_checkout_not_allowed" }]);
  });

  it("refuses a base that is not on a fetched origin branch", async () => {
    const { dir, base, config } = repo(undefined, false);
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config })))
      .toEqual([{ code: "review_base_untrusted" }]);
  });

  it("diffs the whole repository from a subdirectory, even with diff.relative set", async () => {
    const { dir, base, config } = repo();
    git(dir, "config", "diff.relative", "true");
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n", ".env": "X=1\n" });
    expect(await denialsOf(prepareReview({ cwd: join(dir, "src"), base, head, config })))
      .toEqual([{ code: "review_secret_path", ref: "file#1" }]);
  });

  it("maps a git failure during diffing to a closed code without git's message", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const real = (await import("../client/m5-review.mjs")).runGit;
    const failingDiff = async (cwd: string, args: string[], opts?: { binary?: boolean }) => {
      if (args[0] === "diff") throw new Error("fatal: path/.env secret-ish stderr");
      return real(cwd, args, opts);
    };
    const denials = await denialsOf(prepareReview({ cwd: dir, base, head, config, git: failingDiff }));
    expect(denials).toEqual([{ code: "review_git_failed" }]);
  });

  it("resolves git only from fixed absolute directories", () => {
    const seen: string[] = [];
    const found = resolveGitBinary(["", ".", "bin", "/trusted"], (path: string) => (seen.push(path), true));
    expect(found).toBe("/trusted/git");
    expect(seen).toEqual(["/trusted/git"]);
    expect(resolveGitBinary(["/nowhere"], () => false)).toBeNull();
  });

  it("refuses an ambiguous or rewritten origin URL", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    git(dir, "config", "--add", "remote.origin.url", "https://github.com/someone-else/fork.git");
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config })))
      .toEqual([{ code: "review_remote_unknown" }]);

    const other = repo();
    const head2 = commit(other.dir, { "src/a.ts": "export const a = 2;\n" });
    git(other.dir, "config", "url.https://example.invalid/.insteadOf", "git@github.com:");
    expect(await denialsOf(prepareReview({ cwd: other.dir, base: other.base, head: head2, config: other.config })))
      .toEqual([{ code: "review_remote_unknown" }]);

    // A quoted value keeps a trailing space; raw and effective URL agree, but it is not canonical.
    const spaced = repo();
    const head3 = commit(spaced.dir, { "src/a.ts": "export const a = 2;\n" });
    const url = git(spaced.dir, "config", "--get", "remote.origin.url").trim();
    git(spaced.dir, "config", "remote.origin.url", `${url} `);
    expect(await denialsOf(prepareReview({ cwd: spaced.dir, base: spaced.base, head: head3, config: spaced.config })))
      .toEqual([{ code: "review_remote_unknown" }]);
  });

  it("never lazily fetches a missing blob from a partial clone's promisor remote", async () => {
    const upstream = repo();
    const head = commit(upstream.dir, { "src/a.ts": "export const a = 2;\n" });
    git(upstream.dir, "config", "uploadpack.allowFilter", "true");
    const clone = realpathSync(mkdtempSync(join(tmpdir(), "m5-review-partial-")));
    dirs.push(clone);
    execFileSync("git", ["-c", "protocol.file.allow=always", "clone", "-q", "--no-checkout", "--filter=blob:none",
      `file://${upstream.dir}`, clone], { env: FIXTURE_GIT_ENV });
    // The repository itself allows the file transport; the helper's empty allowlist must still win.
    git(clone, "config", "protocol.file.allow", "always");
    git(clone, "remote", "set-url", "origin", "git@github.com:Magnus-Gille/gille-inference.git");
    git(clone, "remote", "set-url", "--push", "origin", "git@github.com:Magnus-Gille/gille-inference.git");
    git(clone, "config", "remote.origin.promisor", "true");
    git(clone, "config", "remote.origin.partialclonefilter", "blob:none");
    // Point the promisor at the local upstream through a second, allowed remote name.
    git(clone, "remote", "add", "promisor", `file://${upstream.dir}`);
    git(clone, "config", "remote.promisor.promisor", "true");
    git(clone, "update-ref", "refs/remotes/origin/main", upstream.base);
    const config = configFor(clone);
    const denials = await denialsOf(prepareReview({ cwd: clone, base: upstream.base, head, config }));
    expect(denials).toEqual([{ code: "review_git_failed" }]);
    // The empty allowlist alone (no GIT_NO_LAZY_FETCH, as on Git before 2.45) still blocks the
    // fetch although the repository sets protocol.file.allow=always.
    const { GIT_ALLOW_PROTOCOL: _omit, ...plainEnv } = FIXTURE_GIT_ENV;
    expect(() => execFileSync("git", [...REVIEW_GIT_CONFIG.flatMap((e: string) => ["-c", e]), "diff", upstream.base, head],
      { cwd: clone, stdio: "pipe", env: { ...plainEnv, GIT_ALLOW_PROTOCOL: REVIEW_GIT_ENV.GIT_ALLOW_PROTOCOL } })).toThrow();
    // Positive control, still offline: allowing only `file` lets the same diff fetch from the local
    // fixture (the GitHub `origin` promisor is refused), so the test exercises a real fetch path.
    expect(() => execFileSync("git", ["diff", upstream.base, head], { cwd: clone, stdio: "pipe",
      env: { ...plainEnv, GIT_ALLOW_PROTOCOL: "file" } })).not.toThrow();
  });

  it("shows a changed submodule as commit ids, never its contents", async () => {
    const { dir, base, config } = repo();
    const sub = join(dir, "vendor/sub");
    mkdirSync(sub, { recursive: true });
    git(sub, "init", "-q", "-b", "main");
    git(sub, "config", "user.email", "test@example.invalid");
    git(sub, "config", "user.name", "test");
    write(sub, "inner.txt", "inner-content-one\n");
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "one");
    git(dir, "add", "vendor/sub");
    git(dir, "commit", "-q", "-m", "add gitlink");
    git(dir, "update-ref", "refs/remotes/origin/main", git(dir, "rev-parse", "HEAD"));
    const mid = git(dir, "rev-parse", "HEAD");
    write(sub, "inner.txt", "inner-content-two\n");
    git(sub, "commit", "-qam", "two");
    git(dir, "add", "vendor/sub");
    git(dir, "commit", "-q", "-m", "bump gitlink");
    git(dir, "config", "diff.submodule", "diff");
    const head = git(dir, "rev-parse", "HEAD");
    const prepared = await prepareReview({ cwd: dir, base: mid, head, config });
    expect(prepared.diff).toContain("Subproject commit");
    expect(prepared.diff).not.toContain("inner-content");
    expect(base).not.toBe(mid);
  });

  it("finds a private key whose PEM header lies outside the diff context", async () => {
    const body = Array.from({ length: 40 }, (_, i) => `QUJD${String(i).padStart(4, "0")}`).join("\n");
    const { dir, base, config } = repo();
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    const mid = commit(dir, { "src/notes.txt": `${PRIVATE_KEY_LINE}\n${body}\n` });
    git(dir, "update-ref", "refs/remotes/origin/main", mid);
    const head = commit(dir, { "src/notes.txt": `${PRIVATE_KEY_LINE}\n${body.replace("QUJD0035", "QUJDxxxx")}\n` });
    const prepared = await denialsOf(prepareReview({ cwd: dir, base: mid, head, config }));
    expect(prepared).toEqual([{ code: "review_secret_content", ref: "file#1" }]);
    expect(base).not.toBe(mid);
  });

  it("ignores a checkout diff.orderFile and fails closed on an unsupported git", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    git(dir, "config", "diff.orderFile", join(dir, "missing-order-file"));
    expect((await prepareReview({ cwd: dir, base, head, config })).fileCount).toBe(1);
    expect(gitVersionSupported(parseGitVersion("git version 2.29.3"))).toBe(false);
    expect(gitVersionSupported(parseGitVersion("git version 2.30.0"))).toBe(true);
    expect(gitVersionSupported(parseGitVersion("git version 3.0.0 (Apple Git-1)"))).toBe(true);
    expect(gitVersionSupported(parseGitVersion("nonsense"))).toBe(false);
    const oldGit = async (cwd: string, args: string[]) => {
      if (args[0] === "version") return "git version 2.20.1\n";
      throw new Error("must not read the checkout");
    };
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config, git: oldGit })))
      .toEqual([{ code: "review_git_failed" }]);
  });

  it("fails closed on a filename that is not valid UTF-8", async () => {
    const { dir, base, config } = repo();
    // Build the tree in Git directly, so the test does not depend on the filesystem accepting the name.
    const run = (args: string[], input?: Buffer) =>
      execFileSync("git", args, { cwd: dir, env: FIXTURE_GIT_ENV, ...(input ? { input } : {}) }).toString().trim();
    const blob = run(["hash-object", "-w", "--stdin"], Buffer.from("x\n"));
    const srcTree = run(["mktree", "-z"], Buffer.concat([
      Buffer.from(`100644 blob ${git(dir, "rev-parse", `${base}:src/a.ts`)}\ta.ts\0`),
      Buffer.from(`100644 blob ${blob}\tk`), Buffer.from([0xff]), Buffer.from(".txt\0"),
    ]));
    const root = run(["mktree", "-z"], Buffer.from(`040000 tree ${srcTree}\tsrc\0`));
    const head = run(["commit-tree", root, "-p", base, "-m", "odd name"]);
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config })))
      .toEqual([{ code: "review_secret_path", ref: "file#1" }, { code: "review_encoding_invalid" }]);
  });

  it("counts binary blob bytes exactly when bounding the whole-blob scan", async () => {
    const { dir, base, config } = repo();
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    writeFileSync(join(dir, "src/bin.dat"), Buffer.alloc(4096, 0xff));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "bin");
    const mid = git(dir, "rev-parse", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/main", mid);
    writeFileSync(join(dir, "src/bin.dat"), Buffer.alloc(4096, 0xfe));
    git(dir, "commit", "-qam", "bin2");
    const head = git(dir, "rev-parse", "HEAD");
    const real = (await import("../client/m5-review.mjs")).runGit;
    let catBytes = 0;
    const counting = async (cwd: string, args: string[], opts?: { binary?: boolean }) => {
      const out = await real(cwd, args, opts);
      if (args[0] === "cat-file") {
        expect(Buffer.isBuffer(out)).toBe(true);
        catBytes += (out as Buffer).length;
      }
      return out;
    };
    // Git treats the NUL-free runs as text; a lossy decode would hide the edit, so it is refused.
    expect(await denialsOf(prepareReview({ cwd: dir, base: mid, head, config, git: counting })))
      .toEqual([{ code: "review_encoding_invalid" }]);
    expect(catBytes).toBe(8192);
    expect(base).not.toBe(mid);
  });

  it("finds a private key inside a binary blob whose diff shows no content", async () => {
    const { dir, base, config } = repo();
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    const blob = (tail: string) => Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`${PRIVATE_KEY_LINE}\n${"Q".repeat(64)}${tail}`)]);
    write(dir, "assets/x.bin", "");
    writeFileSync(join(dir, "assets/x.bin"), blob("A"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "bin");
    const mid = git(dir, "rev-parse", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/main", mid);
    writeFileSync(join(dir, "assets/x.bin"), blob("B"));
    git(dir, "commit", "-qam", "bin2");
    const head = git(dir, "rev-parse", "HEAD");
    expect(await denialsOf(prepareReview({ cwd: dir, base: mid, head, config })))
      .toEqual([{ code: "review_secret_content", ref: "file#1" }]);
    expect(base).not.toBe(mid);
  });

  it("keeps hunks separate even when the checkout sets diff.interHunkContext", async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `line ${i}`);
    const { dir, config } = repo();
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    const mid = commit(dir, { "src/long.txt": `${lines.join("\n")}\n` });
    git(dir, "update-ref", "refs/remotes/origin/main", mid);
    const changed = [...lines];
    changed[5] = "changed 5";
    changed[60] = "changed 60";
    const head = commit(dir, { "src/long.txt": `${changed.join("\n")}\n` });
    git(dir, "config", "diff.interHunkContext", "100");
    const prepared = await prepareReview({ cwd: dir, base: mid, head, config });
    expect(prepared.diff.match(/^@@/gm)).toHaveLength(2);
    expect(prepared.diff).not.toContain("line 35");
  });

  it("checks both sides of a rename", async () => {
    const { dir, base, config } = repo();
    git(dir, "mv", "src/a.ts", "src/credentials.ts");
    git(dir, "commit", "-q", "-m", "rename");
    const head = git(dir, "rev-parse", "HEAD");
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config }))).toEqual([
      { code: "review_secret_path", ref: "file#1" },
    ]);
  });

  it("refuses an unknown remote, an invalid range and an oversized diff", async () => {
    const noRemote = repo("");
    const head1 = commit(noRemote.dir, { "src/a.ts": "export const a = 3;\n" });
    expect(await denialsOf(prepareReview({ cwd: noRemote.dir, base: noRemote.base, head: head1, config: noRemote.config })))
      .toEqual([{ code: "review_remote_unknown" }]);

    const { dir, base, config } = repo();
    expect(await denialsOf(prepareReview({ cwd: dir, base, head: "deadbeef", config })))
      .toEqual([{ code: "review_range_invalid" }]);
    expect(await denialsOf(prepareReview({ cwd: dir, base: "--output=/tmp/x", head: base, config })))
      .toEqual([{ code: "review_range_invalid" }]);

    const head2 = commit(dir, { "src/big.ts": "x\n".repeat(4000) });
    const small = { ...config, maxDiffBytes: 1024 };
    expect(await denialsOf(prepareReview({ cwd: dir, base, head: head2, config: small })))
      .toEqual([{ code: "review_size_exceeded" }]);
  });

  it("accepts bounded revision expressions (HEAD~1, HEAD^, origin/main~1) while keeping provenance and syntax checks (INFER-559)", async () => {
    const { dir, base, config } = repo();
    const first = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const second = commit(dir, { "src/a.ts": "export const a = 3;\n" });
    git(dir, "update-ref", "refs/remotes/origin/main", second);
    const third = commit(dir, { "src/a.ts": "export const a = 4;\n" });

    for (const [b, h, expectedBase, expectedHead] of [
      ["HEAD~1", "HEAD", second, third],
      ["HEAD^", "HEAD", second, third],
      ["origin/main", "HEAD", second, third],
      ["origin/main~1", "HEAD", first, third],
    ] as const) {
      const prepared = await prepareReview({ cwd: dir, base: b, head: h, config });
      expect(prepared.baseSha).toBe(expectedBase);
      expect(prepared.headSha).toBe(expectedHead);
    }

    // 16 chained ancestry steps are accepted when valid; 17 fail closed as review_range_invalid.
    let deepBase = first;
    let last = third;
    for (let i = 0; i < 14; i++) last = commit(dir, { "src/a.ts": `export const a = ${i + 5};\n` });
    expect(await prepareReview({ cwd: dir, base: `HEAD${"~1".repeat(16)}`, head: "HEAD", config }))
      .toMatchObject({ baseSha: deepBase, headSha: last });
    expect(await denialsOf(prepareReview({ cwd: dir, base: `HEAD${"~1".repeat(17)}`, head: "HEAD", config })))
      .toEqual([{ code: "review_range_invalid" }]);

    // HEAD~0 resolves to HEAD (base === head) and fails closed.
    expect(await denialsOf(prepareReview({ cwd: dir, base: "HEAD~0", head: "HEAD", config })))
      .toEqual([{ code: "review_range_invalid" }]);

    // runReview end-to-end with HEAD~1 -> HEAD against an origin-tracked commit.
    git(dir, "update-ref", "refs/remotes/origin/main", last);
    const afterOrigin = commit(dir, { "src/a.ts": "export const a = 99;\n" });
    expect(await prepareReview({ cwd: dir, base: "HEAD~1", head: "HEAD", config }))
      .toMatchObject({ baseSha: last, headSha: afterOrigin });
    const verdict = { verdict: "comment", summary: "ok", findings: [] };
    const ask = vi.fn(async () => ({ model: "m", text: JSON.stringify(verdict), truncated: false, finish_reason: "stop", content_capture: "suppressed" }));
    const result = await runReview({ cwd: dir, args: ["--base", "HEAD~1", "--head", "HEAD"], config, createClient: async () => ({ ask }) });
    expect(result).toMatchObject({ status: "reviewed", verdict, untrusted_output: true, file_count: 1 });

    // Provenance 3 still rejects HEAD~1 when it resolves to an unpushed local commit.
    commit(dir, { "src/a.ts": "export const a = 100;\n" });
    expect(await denialsOf(prepareReview({ cwd: dir, base: "HEAD~1", head: "HEAD", config })))
      .toEqual([{ code: "review_base_untrusted" }]);

    // Dangerous or unsupported revision expressions (including 5-digit counts) still fail closed.
    for (const bad of [
      "HEAD@{1}",
      "HEAD:src/a.ts",
      "HEAD..HEAD~1",
      "HEAD...HEAD~1",
      "HEAD^{tree}",
      ":/msg",
      "HEAD~10000",
      "HEAD~100000",
      "-HEAD",
      "~1",
      "HEAD^!",
      "HEAD^-1",
    ]) {
      expect(await denialsOf(prepareReview({ cwd: dir, base: bad, head: "HEAD", config }))).toEqual([
        { code: "review_range_invalid" },
      ]);
      expect(await denialsOf(prepareReview({ cwd: dir, base, head: bad, config }))).toEqual([
        { code: "review_range_invalid" },
      ]);
    }
  });

  it("sends one capture-suppressed, schema-bound ask and returns the verdict as untrusted data", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const verdict = { verdict: "comment", summary: "ok", findings: [{ severity: "P3", file: "src/a.ts", line: 1, summary: "nit" }] };
    const ask = vi.fn(async () => ({ model: "m", text: JSON.stringify(verdict), truncated: false, finish_reason: "stop", content_capture: "suppressed" }));
    const result = await runReview({
      cwd: dir,
      args: ["--base", base, "--head", head],
      config,
      createClient: async () => ({ ask }),
    });
    expect(result).toMatchObject({ status: "reviewed", verdict, untrusted_output: true, file_count: 1 });
    const sent = ask.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.content_capture).toBe("none");
    expect(sent.model).toBe("qwen3-coder-next-80b");
    expect((sent.response_format as { type: string }).type).toBe("json_schema");
    expect(String(sent.prompt)).toContain("BEGIN UNTRUSTED DIFF");
  });

  it("never reports a token-limited answer as a completed review", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const text = JSON.stringify({ verdict: "comment", summary: "ok", findings: [] });
    const ask = vi.fn(async () => ({ model: "m", text, truncated: true, finish_reason: "length", content_capture: "suppressed" }));
    const result = await runReview({ cwd: dir, args: ["--base", base, "--head", head], config, createClient: async () => ({ ask }) });
    expect(result.status).toBe("truncated");
    expect(result).not.toHaveProperty("verdict");
  });

  it("does not publish a verdict when completion is unconfirmed", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const text = JSON.stringify({ verdict: "comment", summary: "ok", findings: [] });
    const ask = vi.fn(async () => ({ model: "m", text, truncated: null, finish_reason: null, content_capture: "suppressed" }));
    const result = await runReview({ cwd: dir, args: ["--base", base, "--head", head], config, createClient: async () => ({ ask }) });
    expect(result.status).toBe("completion_unconfirmed");
    expect(result).not.toHaveProperty("verdict");
  });

  it("names why a completed answer is not a verdict, without echoing it", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const text = "```json\n{\"secret-ish\": 1}\n```";
    const ask = vi.fn(async () => ({ model: "m", text, truncated: false, finish_reason: "stop", content_capture: "suppressed" }));
    const result = await runReview({ cwd: dir, args: ["--base", base, "--head", head], config, createClient: async () => ({ ask }) });
    expect(result.status).toBe("malformed_verdict");
    expect(result.malformed_reason).toBe("fenced");
    expect(JSON.stringify(result)).not.toContain("secret-ish");
  });

  it("accepts only its own flags, never an inherited property name", () => {
    expect(parseReviewArgs(["--base", "main", "--head", "HEAD"])).toMatchObject({ base: "main", head: "HEAD" });
    for (const extra of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(() => parseReviewArgs(["--base", "main", "--head", "HEAD", extra, "x"]), extra).toThrow("each once");
    }
  });

  it("spells the verdict schema out in the prompt, since a backend may not enforce response_format", () => {
    const prompt = buildReviewPrompt("diff --git a/x b/x");
    expect(prompt).toContain(JSON.stringify(REVIEW_VERDICT_SCHEMA));
    // The schema sits before the untrusted diff, never inside it.
    expect(prompt.indexOf(JSON.stringify(REVIEW_VERDICT_SCHEMA))).toBeLessThan(prompt.indexOf("BEGIN UNTRUSTED DIFF"));
  });

  it("rejects a verdict outside the schema", () => {
    expect(parseVerdict('{"verdict":"approve","summary":"x","findings":[],"extra":1}')).toBeNull();
    expect(parseVerdict('{"verdict":"ship it","summary":"x","findings":[]}')).toBeNull();
    expect(parseVerdict("not json")).toBeNull();
    expect(verdictProblem("not json")).toBe("not_json");
    expect(verdictProblem("```json\n{}\n```")).toBe("fenced");
    expect(verdictProblem("<think>x</think>{}")).toBe("think_block");
    expect(verdictProblem("")).toBe("empty");
    expect(verdictProblem("[]")).toBe("not_object");
    expect(verdictProblem('{"verdict":"approve","summary":"x","findings":[],"extra":1}')).toBe("unknown_key");
    expect(verdictProblem('{"verdict":"ship it","summary":"x","findings":[]}')).toBe("verdict_enum");
    expect(verdictProblem('{"verdict":"comment","summary":"x","findings":[{"severity":"P0","file":"a","summary":"b"}]}')).toBe("finding_severity_enum");
    expect(verdictProblem('{"verdict":"comment","summary":"x","findings":[]}')).toBeNull();
    // Codex #592 r1: a quoted tag inside broken JSON is not a reasoning wrapper.
    expect(verdictProblem('{"verdict":"comment","summary":"mentions <think> here","findings":[]')).toBe("not_json");
    // Codex #592 r1: an omitted required property is reported as missing, not as a bad value.
    expect(verdictProblem('{"summary":"x","findings":[]}')).toBe("missing_required");
    expect(verdictProblem('{"verdict":"comment","summary":"x","findings":[{"file":"a","summary":"b"}]}')).toBe("finding_missing_required");
    expect(parseVerdict(JSON.stringify({ verdict: "comment", summary: "x".repeat(100_000), findings: [] }))).toBeNull();
    expect(parseVerdict(JSON.stringify({ verdict: "comment", summary: "x",
      findings: [{ severity: "P1", file: "a", summary: "s", line: 0 }] }))).toBeNull();
    expect(parseVerdict(JSON.stringify({ verdict: "comment", summary: "x",
      findings: [{ severity: "P1", file: "a", summary: "s", extra: true }] }))).toBeNull();
    // maxLength counts code points: 2,000 astral characters fit, 2,001 do not.
    expect(parseVerdict(JSON.stringify({ verdict: "comment", summary: "😀".repeat(2000), findings: [] }))).not.toBeNull();
    expect(parseVerdict(JSON.stringify({ verdict: "comment", summary: "😀".repeat(2001), findings: [] }))).toBeNull();
  });

  it("CLI: a denial exits 3 before any credential lookup or network call", async () => {
    const { dir, base, config } = repo();
    const head = commit(dir, { ".env": "X=1\n" });
    let out = "";
    const resolve = vi.fn(async () => "hs_owner_never");
    const fetchSpy = vi.fn();
    const code = await main(["--profile", "codex", "review", "--base", base, "--head", head], {
      input: Readable.from([]),
      output: { write: (chunk: string) => ((out += chunk), true) },
      error: { write: () => true },
      configLoader: () => ({ version: 1, profiles: { codex: { publicGatewayUrl: "https://gw.invalid" } } }),
      credentialStore: { resolve },
      fetch: fetchSpy,
      reviewConfigLoader: async () => config,
      cwd: dir,
    });
    expect(code).toBe(3);
    expect(JSON.parse(out)).toMatchObject({ status: "denied", terminal: true, denials: [{ code: "review_secret_path", ref: "file#1" }] });
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
