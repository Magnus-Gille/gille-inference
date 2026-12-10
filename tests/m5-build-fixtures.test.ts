import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { parseBuildArgs, runBuild } from "../client/m5-build.mjs";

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
});
