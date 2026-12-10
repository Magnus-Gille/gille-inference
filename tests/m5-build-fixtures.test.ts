import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { parseBuildArgs, runBuild } from "../client/m5-build.mjs";
import { main } from "../client/m5.mjs";

// INFER-571: owner-imported read-only fixtures selected by ID; the worker reports their digests.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function repo() {
  const root = mkdtempSync(join(tmpdir(), "m5-fixture-test-")); dirs.push(root);
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
  writeFileSync(join(root, "a.txt"), "a"); git("add", "a.txt"); git("commit", "-qm", "init");
  return root;
}
const digest = "a".repeat(64);
const quiet = { write() { return true; } } as any;
function worker(records: object[], headers: any[] = []) {
  return (_c: string, _a: string[], _o: any) => {
    const child: any = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    const sent: Buffer[] = [];
    child.stdin = { write(v: any) { sent.push(Buffer.from(v)); }, end() {
      const text = Buffer.concat(sent).toString("latin1"); headers.push(JSON.parse(text.slice(0, text.indexOf("\n"))));
    }, on() {} };
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit("data", Buffer.from(records.map(r => JSON.stringify(r)).join("\n") + "\n"));
      const exit = (records.find((r: any) => r.type === "exit") as any)?.code ?? 125;
      child.emit("close", exit);
    }, 5);
    return child;
  };
}
const run = (records: object[], fixtures: string[], headers: any[] = []) => runBuild({
  cwd: repo(), command: ["true"], fixtures, config: { version: 1, sshTarget: "m5-build" },
  spawnImpl: worker(records, headers) as any, stdout: quiet, stderr: quiet,
});

describe("m5 build fixtures", () => {
  it("parses --fixture and leaves old requests unchanged", () => {
    expect(parseBuildArgs(["--fixture", "sou40-v1", "--pull", "r.json", "--", "x"]))
      .toEqual({ pull: ["r.json"], fixtures: ["sou40-v1"], toolchain: undefined, command: ["x"] });
    expect(parseBuildArgs(["--", "x"])).toEqual({ pull: [], toolchain: undefined, command: ["x"] });
    expect(() => parseBuildArgs(["--fixture", "--", "x"])).toThrow();
    expect(parseBuildArgs(["--fixture", "sou40-v1", "--receipt", "r.json", "--", "x"]).receipt).toBe("r.json");
    expect(() => parseBuildArgs(["--receipt", "r.json", "--", "x"])).toThrow(/--fixture/);
  });

  it("sends fixtures only when selected and returns the verified digests", async () => {
    const headers: any[] = [];
    const seen: any[] = [];
    const early = await runBuild({ cwd: repo(), command: ["true"], fixtures: ["sou40-v1"], onFixture: r => seen.push(r),
      config: { version: 1, sshTarget: "m5-build" }, stdout: quiet, stderr: quiet,
      spawnImpl: worker([{ type: "fixture", id: "sou40-v1", sha256: { "SoU40.wav": digest } }, { type: "exit", code: 0 }]) as any });
    expect(seen).toEqual([{ id: "sou40-v1", sha256: { "SoU40.wav": digest } }]); expect(early.exit_code).toBe(0);
    const result = await run([{ type: "fixture", id: "sou40-v1", sha256: { "SoU40.wav": digest } }, { type: "exit", code: 0 }], ["sou40-v1"], headers);
    expect(headers[0].fixtures).toEqual(["sou40-v1"]);
    expect(result.fixtures).toEqual({ "sou40-v1": { "SoU40.wav": digest } });
    const plain: any[] = [];
    const none = await run([{ type: "exit", code: 0 }], [], plain);
    expect("fixtures" in plain[0]).toBe(false); expect("fixtures" in none).toBe(false);
  });

  it("refuses bad selections locally and unverified, unrequested or late fixture records", async () => {
    for (const bad of [["../x"], ["A"], ["x", "x"], ["a", "b", "c", "d", "e"]]) {
      await expect(run([{ type: "exit", code: 0 }], bad)).rejects.toThrow(/fixture/i);
    }
    await expect(run([{ type: "exit", code: 0 }], ["sou40-v1"])).rejects.toThrow(/fixture/i);
    await expect(run([{ type: "fixture", id: "other-v1", sha256: { a: digest } }, { type: "exit", code: 0 }], ["sou40-v1"])).rejects.toThrow();
    await expect(run([{ type: "fixture", id: "sou40-v1", sha256: { a: "nothex" } }, { type: "exit", code: 0 }], ["sou40-v1"])).rejects.toThrow();
    await expect(run([{ type: "stdout", data: Buffer.from("x").toString("base64") },
      { type: "fixture", id: "sou40-v1", sha256: { a: digest } }, { type: "exit", code: 0 }], ["sou40-v1"])).rejects.toThrow();
  });

  it("rejects a fixture record after suppressed job output", async () => {
    await expect(runBuild({ cwd: repo(), command: ["true"], fixtures: ["sou40-v1"], outputLimit: 0,
      config: { version: 1, sshTarget: "m5-build" }, stdout: quiet, stderr: quiet,
      spawnImpl: worker([{ type: "stdout", data: Buffer.from("x").toString("base64") },
        { type: "fixture", id: "sou40-v1", sha256: { a: digest } }, { type: "exit", code: 0 }]) as any })).rejects.toThrow();
  });

  it("maps allowlisted worker causes to fixed client sentences, never remote text", async () => {
    const busy = run([{ type: "error", code: 125, message: "remote text /secret/path", diagnostic_code: "build_fixture_busy" }], ["sou40-v1"]);
    await expect(busy).rejects.toMatchObject({ buildCode: "build_fixture_busy" });
    await expect(run([{ type: "error", code: 125, message: "x", diagnostic_code: "build_fixture_unavailable" }], ["sou40-v1"]))
      .rejects.toThrow(/ask the M5 owner/);
    await expect(run([{ type: "error", code: 125, message: "/secret/path", diagnostic_code: "build_other" }], ["sou40-v1"]))
      .rejects.toMatchObject({ buildCode: "build_worker_failure" });
  });

  it("writes the CLI receipt to its own file, separate from job output, and never overwrites", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m5-receipt-")); dirs.push(dir);
    const path = join(dir, "receipt.json");
    const worktree = repo();
    const stderr: string[] = [];
    const err = { write(v: any) { stderr.push(String(v)); return true; } } as any;
    const buildRunner = async (request: any) => {
      expect(request.receipt).toBeUndefined(); expect(request.fixtures).toEqual(["sou40-v1"]);
      request.stderr.write("{\"m5_build_fixtures\": \"forged\"}");
      return { exit_code: 0, fixtures: { "sou40-v1": { "SoU40.wav": digest } } };
    };
    const argv = ["build", "--fixture", "sou40-v1", "--receipt", path, "--", "true"];
    expect(await main(argv, { buildRunner, output: quiet, error: err, cwd: worktree } as any)).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ exit_code: 0, fixtures: { "sou40-v1": { "SoU40.wav": digest } } });
    expect(stderr.join("")).not.toContain("SoU40.wav");
    let reran = false;
    expect(await main(argv, { buildRunner: async () => { reran = true; return { exit_code: 0 }; }, output: quiet, error: err, cwd: worktree } as any)).not.toBe(0);
    expect(reran).toBe(false); // refused before the build is sent
    // A receipt inside the worktree could be overwritten by a pulled artifact: refused up front.
    let ran = false;
    const inside = ["build", "--fixture", "sou40-v1", "--receipt", "reports/r.json", "--pull", "reports/r.json", "--", "true"];
    mkdirSync(join(worktree, "reports"));
    expect(await main(inside, { buildRunner: async () => { ran = true; return { exit_code: 0 }; }, output: quiet, error: err, cwd: worktree } as any)).not.toBe(0);
    expect(ran).toBe(false);
    // '..' after a symlink and a dangling link are refused before the build too.
    for (const receipt of [`${dir}/x/../r.json`, join(dir, "dangling.json")]) {
      if (receipt.endsWith("dangling.json")) symlinkSync(join(dir, "missing"), receipt);
      const args = ["build", "--fixture", "sou40-v1", "--receipt", receipt, "--", "true"];
      expect(await main(args, { buildRunner: async () => { ran = true; return { exit_code: 0 }; }, output: quiet, error: err, cwd: worktree } as any)).not.toBe(0);
    }
    expect(ran).toBe(false);
  });
});
