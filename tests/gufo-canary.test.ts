import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { boundFetch, portClosed, runArm, runCanaryArmLoop } from "../scripts/release-canary.js";
import { GUFO_PROBLEM_PREFIX, gufoArgv, verifyGufo, type GufoConfig } from "../src/homeserver/gufo-canary.js";
import { parseManualSpec, type LlamaServingSpec } from "../src/homeserver/manual-promotion.js";
import { isEvidenceOnly, parseCanaryConfig, type ArmResult, type CanaryConfig } from "../src/homeserver/release-canary.js";

const TEXT = readFileSync("deploy/canary/infer-730-gufo-nemochonk.json", "utf8");
const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const safe = (): string | null => null;

type Raw = Record<string, unknown> & { arms: Array<Record<string, unknown>>; gufo: Record<string, unknown> & { weights: Array<Record<string, unknown>> } };

/** A stand-in release and weights in a temporary directory; the config's own path rules do not apply to it. */
function release(launcher: string): { dir: string; config: CanaryConfig } {
  const dir = mkdtempSync(join(tmpdir(), "gufo-"));
  const file = (name: string, text: string): { path: string; sha256: string } => {
    writeFileSync(join(dir, name), text);
    return { path: join(dir, name), sha256: sha(text) };
  };
  mkdirSync(join(dir, "repo"));
  symlinkSync(join(process.cwd(), "scripts"), join(dir, "repo/scripts"));
  const bin = file("gufo-server.sh", launcher);
  chmodSync(bin.path, 0o755);
  const env = file("gufo-runtime.env", `GUFO_BIN=/nix/store/${"a".repeat(32)}-gufo/bin/gufo\n`);
  const base = parseCanaryConfig(TEXT);
  const gufo: GufoConfig = {
    launcher: bin.path, launcherSha256: bin.sha256, envSha256: env.sha256, imageSha256: base.gufo!.imageSha256,
    weights: [file("m-00001-of-00002.gguf", "one"), file("m-00002-of-00002.gguf", "two")], mtp: file("mtp.gguf", "mtp"), mmproj: file("mm.gguf", "mm"),
  };
  return { dir, config: { ...base, gufo } };
}

function run(t: { dir: string; config: CanaryConfig }, port: number, suiteArgs: string[]): Promise<ArmResult> {
  const config = { ...t.config, port };
  return runArm(
    { config, configSha256: "x", gatewayOrigin: "http://127.0.0.1:8080", gpuPci: null, runnerRelease: null, repo: join(t.dir, "repo"), gatewayToolChoiceNone: false },
    { ...config.arms[0]!, suiteArgs, toolcallTrials: 0 }, t.dir, boundFetch([`http://127.0.0.1:${port}`]), new AbortController().signal,
    { peakGtt: null, minUsable: null }, new Set(), undefined, undefined, undefined, undefined, safe,
  );
}

describe("Gufo canary config (INFER-730)", () => {
  it("accepts the reviewed config: Gufo first, today's production settings as the reference", () => {
    const c = parseCanaryConfig(TEXT);
    expect(c.arms.map((a) => [a.label, a.required])).toEqual([["gufo-mtp", true], ["llama-prod", false]]);
    expect(isEvidenceOnly(c)).toBe(true);
    expect(c.gufo!.launcherSha256).toBe(sha(readFileSync("deploy/gufo-server.sh")));
    // The Loom package that was measured before (INFER-686) used the same weight files.
    const loom = readFileSync("deploy/canary/loom/nemochonk-nano-95b-a7b-ud-q4-k-xl-sdk-0.3.0.json", "utf8");
    for (const f of [...c.gufo!.weights, c.gufo!.mtp!, c.gufo!.mmproj!]) expect(loom).toContain(f.sha256);
    const spec = parseManualSpec(readFileSync("deploy/specs/nemochonk-nano-95b-a7b.yaml", "utf8")) as LlamaServingSpec;
    expect(c.arms[1]!.serverArgs.join(" ")).toBe(`-c ${spec.ctx} -ngl ${spec.ngl} -ub ${spec.ubatch} -np ${spec.np} --jinja -fa ${spec.fa} -ctk ${spec.ctk} -ctv ${spec.ctv} --cache-ram ${spec.cacheRamMib}`);
    // Loom's compiled constraint is a private field; Gufo enforces the standard ones.
    expect(c.arms[0]!.suiteArgs).not.toContain("--json-constraint");
    // Gufo answers 400 to a root array and to strict schemas with optional properties.
    const names = c.arms[0]!.suiteArgs[c.arms[0]!.suiteArgs.indexOf("--json-cases") + 1]!.split(",");
    type Schema = { type?: string; properties?: Record<string, unknown>; required?: string[] } & Record<string, unknown>;
    const cases = JSON.parse(readFileSync("deploy/canary/loom/json-cases.json", "utf8")) as Array<{ name: string; response_format: { json_schema?: { schema: Schema } } }>;
    const allRequired = (node: unknown): boolean => {
      if (typeof node !== "object" || node === null) return true;
      const { properties, required } = node as Schema;
      return (properties === undefined || Object.keys(properties).every((k) => required?.includes(k))) && Object.values(node).every(allRequired);
    };
    const accepted = cases.filter(({ response_format: { json_schema: s } }) => s === undefined || (s.schema.type !== "array" && allRequired(s.schema)));
    expect(names).toEqual(accepted.map((x) => x.name));
    expect(gufoArgv(c.gufo!, c.arms[0]!.gufo!, c.model, c.port).slice(1)).toEqual([
      "--port", "5920", "--model", c.gufo!.weights[0]!.path, "--served-model-name", "nemochonk-nano-95b-a7b",
      "--context", "131072", "--sessions", "4", "--mmproj", c.gufo!.mmproj!.path,
      "--speculative", "mtp", "--mtp-model", c.gufo!.mtp!.path, "--cache-ram-bytes", "8589934592",
    ]);
  });

  it.each<[string, (c: Raw) => void]>([
    ["a Gufo arm without a pinned release", (c) => { delete (c as Record<string, unknown>)["gufo"]; }],
    ["a pinned release no arm uses", (c) => { c.arms = [{ ...c.arms[1]!, required: true }]; }],
    ["llama-server flags on a Gufo arm", (c) => { c.arms[0]!["serverArgs"] = ["-c", "4096"]; }],
    ["a launcher outside the release directories", (c) => { c.gufo["launcher"] = "/home/magnus/gufo-server.sh"; }],
    ["a release directory of another image", (c) => { c.gufo["imageSha256"] = "0".repeat(64); }],
    ["a shard that is not pinned", (c) => { c.gufo.weights.pop(); }],
    ["shards in the wrong order", (c) => { c.gufo.weights.reverse(); }],
    ["weights outside /home/magnus", (c) => { c.gufo["mtp"] = { path: "/tmp/x.gguf", sha256: "0".repeat(64) }; }],
    ["MTP without a pinned MTP file", (c) => { delete c.gufo["mtp"]; }],
    ["an image test without a projector", (c) => { delete c.gufo["mmproj"]; }],
    ["the default test groups without a projector", (c) => { delete c.gufo["mmproj"]; c.arms[0]!["suiteArgs"] = ["--unique-prompts"]; }],
    ["an unknown field", (c) => { c.gufo["host"] = "0.0.0.0"; }],
    ["a cache of unstated size", (c) => { delete (c.arms[0]!["gufo"] as Record<string, unknown>)["cacheRamGiB"]; }],
    ["repeated speed prompts", (c) => { c.arms[0]!["suiteArgs"] = ["--only", "speed"]; }],
  ])("refuses %s", (_name, change) => {
    const c = JSON.parse(TEXT) as Raw;
    change(c);
    expect(() => parseCanaryConfig(JSON.stringify(c))).toThrow(/canary config/);
  });
});

describe("pinned Gufo release", () => {
  it("accepts the pinned files and refuses changed, linked, missing or unsafe ones", async () => {
    const good = release("x").config.gufo!;
    expect((await verifyGufo(good, safe)).problem).toBeNull();
    expect((await verifyGufo(good, (p) => (p.startsWith("/nix/store/") ? `${p} is missing` : null))).problem).toMatch(/not safe: \/nix\/store/);
    // The real path rule refuses a release that the test's own user could change.
    expect((await verifyGufo(good)).problem).toMatch(/not safe/);
    const changes: Array<[RegExp, (g: GufoConfig) => void]> = [
      [/wrong sha256 for .*m-00002-of-00002/, (g) => writeFileSync(g.weights[1]!.path, "other")],
      [/wrong sha256 for .*gufo-server\.sh/, (g) => writeFileSync(g.launcher, "y")],
      [/lacks a pinned file/, (g) => unlinkSync(g.mtp!.path)],
      [/not a regular file/, (g) => { unlinkSync(g.mmproj!.path); symlinkSync("/etc/passwd", g.mmproj!.path); }],
    ];
    for (const [expected, change] of changes) {
      const g = release("x").config.gufo!;
      change(g);
      const { problem } = await verifyGufo(g, safe);
      expect(problem).toMatch(expected);
      expect(problem!.startsWith(GUFO_PROBLEM_PREFIX)).toBe(true);
    }
  });
});

describe("Gufo arm against a stand-in server", () => {
  const server = `#!${process.execPath}
const fs = require("node:fs");
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const log = (line) => fs.appendFileSync(process.env.GUFO_STATE_DIR + ".hits", line + "\\n");
log("model " + arg("--served-model-name"));
let asked = 0;
require("node:http").createServer((q, r) => {
  log(q.method + " " + q.url);
  if (q.url === "/ready") { r.statusCode = ++asked > 1 ? 200 : 503; return r.end("{}"); }
  if (q.url === "/health") return r.end("{}");
  r.statusCode = 500; r.end("{}");
}).listen(Number(arg("--port")), "127.0.0.1");
`;

  it("waits for /ready, keeps the state in the arm's directory and closes the port", async () => {
    const t = release(server);
    const result = await run(t, 5924, ["--only", "text", "--thinking-control", "effort-low", "--suite-deadline", "20", "--timeout", "5"]);
    expect([result.error, result.serverReady, result.serverStopped]).toEqual([null, true, true]);
    expect(await portClosed(5924)).toBe(true);
    const hits = readFileSync(join(t.dir, "gufo-mtp/gufo-state.hits"), "utf8").split("\n");
    expect(hits[0]).toBe("model nemochonk-nano-95b-a7b");
    expect(hits.filter((h) => h === "GET /ready")).toHaveLength(2);
    expect(hits).toContain("POST /v1/chat/completions");
  }, 60_000);

  it("never starts a changed release, and that stops the whole run", async () => {
    const t = release(server);
    writeFileSync(t.config.gufo!.weights[1]!.path, "other");
    const result = await run(t, 5925, ["--only", "text"]);
    expect(result.error).toMatch(/wrong sha256/);
    expect(existsSync(join(t.dir, "gufo-mtp/server.log"))).toBe(false);
    const trips: string[] = [];
    await runCanaryArmLoop({
      config: { ...t.config, arms: [{ ...t.config.arms[0]!, required: false }] },
      childDeadlineAt: Date.now() + 1e6, signal: new AbortController().signal, getStopReason: () => null, trip: (r) => trips.push(r),
      checkWindow: async () => undefined, approvedGateway: undefined, readUsableBytes: async () => 100 * 1024 ** 3,
      executeArm: async () => result, skippedArm: () => result, activeServersCount: () => 0,
    });
    expect(trips).toEqual([result.error]);
  });
});
