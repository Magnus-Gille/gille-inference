import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../client/m5.mjs";
import {
  REVIEW_DENIAL_CODES,
  ReviewDenied,
  githubOwnerFromRemote,
  isSensitivePath,
  parseNameStatusZ,
  parseVerdict,
  prepareReview,
  runReview,
  validateReviewConfig,
} from "../client/m5-review.mjs";

const OWNER_CONFIG = validateReviewConfig({ version: 1, reviewOwners: ["Magnus-Gille"], model: "qwen3-coder-next-80b" });
const PRIVATE_KEY_LINE = ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ");
const FAKE_TOKEN = ["ghp", "_", "A".repeat(36)].join("");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function repo(remote = "git@github.com:Magnus-Gille/gille-inference.git") {
  const dir = mkdtempSync(join(tmpdir(), "m5-review-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "test");
  if (remote) git(dir, "remote", "add", "origin", remote);
  write(dir, "src/a.ts", "export const a = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD") };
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
  it("parses GitHub remotes and rejects lookalikes", () => {
    expect(githubOwnerFromRemote("git@github.com:Magnus-Gille/x.git")).toBe("magnus-gille");
    expect(githubOwnerFromRemote("https://github.com/Magnus-Gille/x")).toBe("magnus-gille");
    expect(githubOwnerFromRemote("ssh://git@github.com/Magnus-Gille/x.git")).toBe("magnus-gille");
    expect(githubOwnerFromRemote("https://github.com.evil.invalid/Magnus-Gille/x")).toBeNull();
    expect(githubOwnerFromRemote("https://user@github.com/Magnus-Gille/x")).toBeNull();
    expect(githubOwnerFromRemote("/local/path/x.git")).toBeNull();
  });

  it("matches the shared secret denylist on real paths", () => {
    for (const path of [".env", "deploy/.env.production", "a/.git/config", "data/x.json", "k/id_ed25519",
      "x/server.pem", "STATUS.md", "db/prod.sqlite", "aws-credentials.json", "secrets/a.txt"]) {
      expect(isSensitivePath(path), path).toBe(true);
    }
    for (const path of ["src/a.ts", "docs/observability.md", "tests/env.test.ts"]) {
      expect(isSensitivePath(path), path).toBe(false);
    }
  });

  it("parses renames from NUL-separated name-status output", () => {
    expect(parseNameStatusZ("M\0src/a.ts\0R100\0old.ts\0.env\0")).toEqual([
      { status: "M", paths: ["src/a.ts"] },
      { status: "R", paths: ["old.ts", ".env"] },
    ]);
  });

  it("refuses everything when review.json is absent", async () => {
    const { dir, base } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config: null }))).toEqual([
      { code: "review_feature_disabled" },
    ]);
  });

  it("prepares a clean owner diff", async () => {
    const { dir, base } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const prepared = await prepareReview({ cwd: dir, base, head, config: OWNER_CONFIG });
    expect(prepared.fileCount).toBe(1);
    expect(prepared.diff).toContain("+export const a = 2;");
    expect(prepared.headSha).toBe(head);
  });

  it("names every failing check by index, never by path or content", async () => {
    const { dir, base } = repo("https://github.com/someone-else/fork.git");
    const head = commit(dir, {
      "deploy/.env": "X=1\n",
      "src/b.ts": `// ${FAKE_TOKEN}\n`,
      "src/c.ts": `${PRIVATE_KEY_LINE}\n`,
    });
    const denials = await denialsOf(prepareReview({ cwd: dir, base, head, config: OWNER_CONFIG }));
    expect(denials.map((d: { code: string }) => d.code)).toEqual([
      "review_repo_owner_not_allowed",
      "review_secret_path",
      "review_secret_content",
      "review_secret_content",
    ]);
    expect(denials[1]).toEqual({ code: "review_secret_path", ref: "file#1" });
    const serialized = JSON.stringify(new ReviewDenied(denials).toJSON());
    expect(serialized).not.toContain(".env");
    expect(serialized).not.toContain("someone-else");
    expect(serialized).not.toContain(FAKE_TOKEN);
    for (const denial of denials) expect(REVIEW_DENIAL_CODES).toContain(denial.code);
  });

  it("checks both sides of a rename", async () => {
    const { dir, base } = repo();
    git(dir, "mv", "src/a.ts", "src/credentials.ts");
    git(dir, "commit", "-q", "-m", "rename");
    const head = git(dir, "rev-parse", "HEAD");
    expect(await denialsOf(prepareReview({ cwd: dir, base, head, config: OWNER_CONFIG }))).toEqual([
      { code: "review_secret_path", ref: "file#1" },
    ]);
  });

  it("refuses an unknown remote, an invalid range and an oversized diff", async () => {
    const noRemote = repo("");
    const head1 = commit(noRemote.dir, { "src/a.ts": "export const a = 3;\n" });
    expect(await denialsOf(prepareReview({ cwd: noRemote.dir, base: noRemote.base, head: head1, config: OWNER_CONFIG })))
      .toEqual([{ code: "review_remote_unknown" }]);

    const { dir, base } = repo();
    expect(await denialsOf(prepareReview({ cwd: dir, base, head: "deadbeef", config: OWNER_CONFIG })))
      .toEqual([{ code: "review_range_invalid" }]);
    expect(await denialsOf(prepareReview({ cwd: dir, base: "--output=/tmp/x", head: base, config: OWNER_CONFIG })))
      .toEqual([{ code: "review_range_invalid" }]);

    const head2 = commit(dir, { "src/big.ts": "x\n".repeat(4000) });
    const small = { ...OWNER_CONFIG!, maxDiffBytes: 1024 };
    expect(await denialsOf(prepareReview({ cwd: dir, base, head: head2, config: small })))
      .toEqual([{ code: "review_size_exceeded" }]);
  });

  it("sends one capture-suppressed, schema-bound ask and returns the verdict as untrusted data", async () => {
    const { dir, base } = repo();
    const head = commit(dir, { "src/a.ts": "export const a = 2;\n" });
    const verdict = { verdict: "comment", summary: "ok", findings: [{ severity: "P3", file: "src/a.ts", line: 1, summary: "nit" }] };
    const ask = vi.fn(async () => ({ model: "m", text: JSON.stringify(verdict), content_capture: "suppressed" }));
    const result = await runReview({
      cwd: dir,
      args: ["--base", base, "--head", head],
      config: OWNER_CONFIG,
      createClient: async () => ({ ask }),
    });
    expect(result).toMatchObject({ status: "reviewed", verdict, untrusted_output: true, file_count: 1 });
    const sent = ask.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.content_capture).toBe("none");
    expect(sent.model).toBe("qwen3-coder-next-80b");
    expect((sent.response_format as { type: string }).type).toBe("json_schema");
    expect(String(sent.prompt)).toContain("BEGIN UNTRUSTED DIFF");
  });

  it("rejects a verdict outside the schema", () => {
    expect(parseVerdict('{"verdict":"approve","summary":"x","findings":[],"extra":1}')).toBeNull();
    expect(parseVerdict('{"verdict":"ship it","summary":"x","findings":[]}')).toBeNull();
    expect(parseVerdict("not json")).toBeNull();
  });

  it("CLI: a denial exits 3 before any credential lookup or network call", async () => {
    const { dir, base } = repo();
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
      reviewConfigLoader: async () => OWNER_CONFIG,
      cwd: dir,
    });
    expect(code).toBe(3);
    expect(JSON.parse(out)).toMatchObject({ status: "denied", terminal: true, denials: [{ code: "review_secret_path", ref: "file#1" }] });
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
