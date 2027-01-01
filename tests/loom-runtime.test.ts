/** Loom in production (INFER-537): spec, roster pins, installer and the launcher in front of loom-serve. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { evidenceIdentityFromServedModelCmd } from "../src/homeserver/evidence-identity.js";
import { engineCapabilityProbes, parseManualSpec, renderManualEntry, type LoomServingSpec } from "../src/homeserver/manual-promotion.js";
import { artifactPaths, attestationFor, parseRosterConfig, resolvedRosterSpec, runtimeIdentity } from "../src/homeserver/roster-change.js";
import { loomPinProblems } from "../scripts/roster-change.js";

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const SPEC = readFileSync("deploy/specs/qwen4-35b-a3b-loom.yaml", "utf8");
const LAUNCHER = "deploy/loom-server.py";
const MANIFEST = readFileSync("deploy/canary/loom/qwen4-35b-a3b-ud-q4-k-xl-tools-prefix-r3-sdk-0.3.0.json", "utf8");
const RELEASE = "/opt/gille-inference/loom/qwen4-35b-a3b-ud-q4-k-xl-tools-prefix-r3-sdk-0.3.0-23336b5e82f8";
const base = {
  ticket: "INFER-537", action: "replace", spec: "deploy/specs/qwen4-35b-a3b-loom.yaml", resolve: {},
  ggufSha256: "a".repeat(64), windowSeconds: 1800, maxServed: 21, grantOnly: false,
  loom: { manifestSha256: sha(MANIFEST), launcherSha256: "b".repeat(64) } as Record<string, string>,
};
const parse = (patch: Record<string, unknown> = {}): ReturnType<typeof parseRosterConfig> => parseRosterConfig(JSON.stringify({ ...base, ...patch }));

describe("Loom roster spec", () => {
  it("renders the reviewed launcher call and names only files the manifest pins", () => {
    const spec = resolvedRosterSpec(SPEC, parse()) as LoomServingSpec;
    expect(renderManualEntry(spec)).toBe([
      '  "qwen4-35b-a3b-loom":',
      "    cmd: |",
      `      ${RELEASE}/loom-server.py --port \${PORT}`,
      `      --model ${RELEASE}/tree/package/parameter/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf --served-model-name qwen4-35b-a3b-loom`,
      "      --ctx-size 262144 --rows 4 --draft-depth 7",
      "      --memory-gib 60 --prefill-capacity 4096 --prefix-cache-capacity 16",
      "    checkEndpoint: /health",
      "    ttl: 1800",
      "",
    ].join("\n"));
    expect(evidenceIdentityFromServedModelCmd(renderManualEntry(spec)).modelArtifact).toMatchObject({ kind: "digest" });
    expect(artifactPaths(spec)).toEqual([spec.gguf, spec.runtimeBin]);
    const pinned = (JSON.parse(MANIFEST) as { files: Array<{ path: string }> }).files.map((f) => `${RELEASE}/tree/${f.path}`);
    expect(pinned).toContain(spec.gguf);
    expect(engineCapabilityProbes(spec).map((p) => p.name)).toEqual(["tool call", "image"]);
    expect(engineCapabilityProbes({ ...spec, image: false }).map((p) => p.name)).toEqual(["tool call"]);
  });

  it("refuses fields of other engines, missing fields and values the launcher would refuse", () => {
    expect(() => parseManualSpec(`${SPEC}\nctk: q8_0`)).toThrow(/not supported by the loom/);
    expect(() => parseManualSpec(SPEC.replace(/^memory_gib.*$/m, ""))).toThrow(/memory_gib/);
    expect(() => parseManualSpec(SPEC.replace("memory_gib: 60", "memory_gib: 96"))).toThrow(/memory_gib/);
    expect(() => parseManualSpec(SPEC.replace("draft_depth: 7", "draft_depth: 8"))).toThrow(/draft_depth/);
    expect(() => parseManualSpec(SPEC.replace("image: true", "image: yes"))).toThrow(/image/);
    expect(() => parseManualSpec(SPEC.replace("prefill_capacity: 4096", "prefill_capacity: 63"))).toThrow(/prefill_capacity/);
    expect(() => parseManualSpec(SPEC.replace("prefix_cache_capacity: 16", "prefix_cache_capacity: 65"))).toThrow(/prefix_cache_capacity/);
    const own = parseManualSpec(SPEC.replace(/^pref.*_capacity.*\n/gm, ""));
    expect(renderManualEntry(own)).toContain("--memory-gib 60\n");
    const llama = readFileSync("deploy/specs/qwen4-35b-a3b.yaml", "utf8");
    expect(() => parseManualSpec(`${llama}\nmemory_gib: 60`)).toThrow(/not supported by the llama.cpp/);
    expect(() => parseManualSpec(`${llama}\nprefill_capacity: 4096`)).toThrow(/not supported by the llama.cpp/);
  });

  it("refuses missing, mixed or mismatched pins", () => {
    expect(() => parse({ runtimeCommit: "c".repeat(40) })).toThrow(/exactly one/);
    expect(() => parse({ loom: undefined, runtimeCommit: "c".repeat(40) })).toThrow(/resolve/);
    expect(() => parse({ resolve: { "/operator-resolve/models/": "/home/magnus/models/" } })).toThrow(/none with loom/);
    expect(() => parse({ loom: { ...base.loom, extra: "a".repeat(64) } })).toThrow(/unknown field/);
    expect(() => parse({ loom: { manifestSha256: sha(MANIFEST) } })).toThrow(/launcherSha256/);
    expect(() => resolvedRosterSpec(SPEC, parse({ loom: { ...base.loom, manifestSha256: "0".repeat(64) } }))).toThrow(/release directory/);
    expect(() => resolvedRosterSpec(SPEC, parse({ grantOnly: true }))).toThrow(/grant-only/);
    expect(() => resolvedRosterSpec(SPEC.replace(/^gguf: .*$/m, "gguf: /opt/gille-inference/other.gguf"), parse())).toThrow(/own package/);
    expect(() => resolvedRosterSpec(SPEC.replace("runtime_bin: /opt/gille-inference/loom", "runtime_bin: /home/magnus/loom"), parse())).toThrow(/release directory/);
  });

  it("attests the manifest instead of a llama.cpp commit", () => {
    const config = parse();
    const a = attestationFor({ spec: resolvedRosterSpec(SPEC, config), config, specSha256: "f".repeat(64), at: new Date(0) });
    expect(a).toMatchObject({ runtimeManifestSha256: sha(MANIFEST), ggufFile: "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf" });
    expect("runtimeCommit" in a || "runtimeImageSha256" in a).toBe(false);
    expect(runtimeIdentity(config)).toBe(sha(MANIFEST));
  });

  it("renders, pins, probes, and attests muse-glimmer-1.5-30b-thinkingless-loom (INFER-791)", () => {
    const glimmerSpecText = readFileSync("deploy/specs/muse-glimmer-1.5-30b-thinkingless-loom.yaml", "utf8");
    const glimmerManifestText = readFileSync("deploy/canary/loom/muse-glimmer-1.5-30b-thinkingless-q4-k-m-tools-prefix-sdk-0.3.0.json", "utf8");
    const glimmerManifestSha = "2e88cc44cb2b0a6dd015c8f0f102a6bd4958bfab7b32437b3157bf3d1be4c95c";
    const glimmerGgufSha = "70b64b2e0ddd08511c980a7effb2a62bae18c9915ecf175ec56b39ccc5e9f3bc";
    const glimmerRelease = "/opt/gille-inference/loom/muse-glimmer-1.5-30b-thinkingless-q4-k-m-tools-prefix-sdk-0.3.0-2e88cc44cb2b";
    expect(sha(glimmerManifestText)).toBe(glimmerManifestSha);

    const parsedManual = parseManualSpec(glimmerSpecText) as LoomServingSpec;
    expect(parsedManual.key).toBe("muse-glimmer-1.5-30b-thinkingless-loom");

    const glimmerConfig = parseRosterConfig(JSON.stringify({
      ticket: "INFER-791",
      action: "add",
      spec: "deploy/specs/muse-glimmer-1.5-30b-thinkingless-loom.yaml",
      resolve: {},
      ggufSha256: glimmerGgufSha,
      loom: {
        manifestSha256: sha(glimmerManifestText),
        launcherSha256: sha(readFileSync(LAUNCHER)),
      },
      windowSeconds: 1800,
      maxServed: 27,
      grantOnly: false,
    }));
    const spec = resolvedRosterSpec(glimmerSpecText, glimmerConfig) as LoomServingSpec;
    expect(renderManualEntry(spec)).toBe([
      '  "muse-glimmer-1.5-30b-thinkingless-loom":',
      "    cmd: |",
      `      ${glimmerRelease}/loom-server.py --port \${PORT}`,
      `      --model ${glimmerRelease}/tree/package/parameter/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf --served-model-name muse-glimmer-1.5-30b-thinkingless-loom`,
      "      --ctx-size 131072 --rows 4 --draft-depth 7",
      "      --memory-gib 44",
      "    checkEndpoint: /health",
      "    ttl: 1800",
      "",
    ].join("\n"));
    expect(renderManualEntry(spec)).not.toContain("--prefill-capacity");
    expect(renderManualEntry(spec)).not.toContain("--prefix-cache-capacity");

    const manifestFiles = (JSON.parse(glimmerManifestText) as { files: Array<{ path: string; sha256: string }> }).files;
    const pinnedGguf = manifestFiles.find((f) => `${glimmerRelease}/tree/${f.path}` === spec.gguf);
    expect(pinnedGguf?.sha256).toBe(glimmerGgufSha);

    expect(artifactPaths(spec)).toEqual([spec.gguf, spec.runtimeBin]);
    expect(engineCapabilityProbes(spec).map((p) => p.name)).toEqual(["tool call"]);

    const grantOnlyConfig = parseRosterConfig(JSON.stringify({
      ticket: "INFER-791",
      action: "add",
      spec: "deploy/specs/muse-glimmer-1.5-30b-thinkingless-loom.yaml",
      resolve: {},
      ggufSha256: glimmerGgufSha,
      loom: {
        manifestSha256: sha(glimmerManifestText),
        launcherSha256: sha(readFileSync(LAUNCHER)),
      },
      windowSeconds: 1800,
      maxServed: 27,
      grantOnly: true,
    }));
    expect(() => resolvedRosterSpec(glimmerSpecText, grantOnlyConfig)).toThrow(/grant-only/);

    const a = attestationFor({ spec, config: glimmerConfig, specSha256: "f".repeat(64), at: new Date(0) });
    expect(a).toMatchObject({
      runtimeManifestSha256: glimmerManifestSha,
      ggufSha256: glimmerGgufSha,
      ggufFile: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
    });
    expect("runtimeCommit" in a || "runtimeImageSha256" in a).toBe(false);
    expect(runtimeIdentity(glimmerConfig)).toBe(glimmerManifestSha);
  });
});

/** A release directory with a stand-in loom-serve. */
function release(server: string): { dir: string; spec: LoomServingSpec; config: ReturnType<typeof parseRosterConfig>; manifest: string } {
  const dir = mkdtempSync(join(tmpdir(), "loom-rel-"));
  const contents: Record<string, string> = { "bin/loom-serve": server, "package/model.json": "{}\n", "package/parameter/w.gguf": "weights" };
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(dir, "tree", path)), { recursive: true });
    writeFileSync(join(dir, "tree", path), text);
  }
  chmodSync(join(dir, "tree/bin/loom-serve"), 0o755);
  copyFileSync(LAUNCHER, join(dir, "loom-server.py"));
  const manifest = JSON.stringify({ preset: "chat", files: Object.entries(contents).map(([path, t]) => ({ path, bytes: t.length, sha256: sha(t) })) });
  writeFileSync(join(dir, "manifest.json"), manifest);
  return {
    dir, manifest,
    spec: { ...(resolvedRosterSpec(SPEC, parse()) as LoomServingSpec), runtimeBin: join(dir, "loom-server.py"), gguf: join(dir, "tree/package/parameter/w.gguf") },
    config: parse({ ggufSha256: sha("weights"), loom: { manifestSha256: sha(manifest), launcherSha256: sha(readFileSync(LAUNCHER)) } }),
  };
}

describe("Loom release check before a roster change", () => {
  it("accepts exactly the pinned release and reports each deviation", async () => {
    const r = release("engine");
    const check = (patch: Partial<typeof r.config> = {}, path: (p: string) => string | null = () => null): Promise<string[]> => loomPinProblems(r.spec, { ...r.config, ...patch }, path);
    expect(await check()).toEqual([]);
    expect(await check({ ggufSha256: "0".repeat(64) })).toEqual([expect.stringMatching(/served GGUF/)]);
    expect(await check({ loom: { ...r.config.loom!, launcherSha256: "0".repeat(64) } })).toEqual([expect.stringMatching(/launcher sha256/)]);
    expect(await check({ loom: { ...r.config.loom!, manifestSha256: "0".repeat(64) } })).toEqual([expect.stringMatching(/manifest sha256/)]);
    expect(await check({}, (p) => (p.endsWith("w.gguf") ? "not root-owned" : null))).toEqual(["not root-owned"]);
    chmodSync(join(r.dir, "tree/bin/loom-serve"), 0o644);
    expect(await check()).toEqual([expect.stringMatching(/loom-serve is not executable/)]);
    chmodSync(join(r.dir, "tree/bin/loom-serve"), 0o755);
    appendFileSync(join(r.dir, "tree/package/model.json"), "x");
    expect(await check()).toEqual([expect.stringMatching(/wrong sha256 for package\/model.json/)]);
  });
});

describe("install-loom-runtime.py", () => {
  const run = (...args: string[]): ReturnType<typeof spawnSync> => spawnSync("python3", ["-I", "scripts/install-loom-runtime.py", ...args], { encoding: "utf8" });

  /** The installer with its fixed base directory and ownership rule pointed at a test directory. */
  const inDir = (dir: string, call: string): ReturnType<typeof spawnSync> => spawnSync("python3", ["-I", "-c", `
import importlib.util, os, pathlib, sys
s = importlib.util.spec_from_file_location("m", "scripts/install-loom-runtime.py"); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
D = pathlib.Path(sys.argv[1]); m.BASE = D / "base"; m.FREE_FLOOR_BYTES = 0; m.require_root_only = lambda p: print("root-only", p.name or p)
os.geteuid = lambda: 0
real = m.verify; m.verify = lambda a, b, c: real(a, b, c, os.getuid())
${call}`, dir], { encoding: "utf8" });

  it("publishes exactly the verified files, once, and refuses a changed source without leaving a trace", () => {
    const r = release("engine");
    const [m, l] = [sha(r.manifest), sha(readFileSync(LAUNCHER))];
    const call = `m.install(D / "tree", D / "manifest.json", "${m}", D / "loom-server.py", "${l}", m.BASE / "x-${m.slice(0, 12)}")`;
    writeFileSync(join(r.dir, "tree/package/unpinned"), "not in the manifest, never copied");
    const first = inDir(r.dir, call);
    expect(first.stderr).toBe("");
    // Both the parent and the base directory are checked before anything is written.
    expect(first.stdout.toString().split("\n").slice(0, 2)).toEqual([`root-only ${basename(r.dir)}`, "root-only base"]);
    expect(first.stdout).toMatch(/installed 3 files/);
    const target = join(r.dir, "base", `x-${m.slice(0, 12)}`);
    expect(existsSync(join(target, "tree/package/unpinned"))).toBe(false);
    expect(readFileSync(join(target, "tree/package/parameter/w.gguf"), "utf8")).toBe("weights");
    expect(inDir(r.dir, call).stdout).toMatch(/already installed and verified/);

    const bad = release("engine");
    writeFileSync(join(bad.dir, "tree/package/parameter/w.gguf"), "WEIGHTS");
    const refused = inDir(bad.dir, call);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/does not match its pinned/);
    expect(spawnSync("ls", ["-A", join(bad.dir, "base")], { encoding: "utf8" }).stdout.trim()).toBe(".lock");
  });

  it("links the unchanged files of an earlier release and copies only the rest (INFER-745)", () => {
    const old = release("engine");
    const oldName = `x-${sha(old.manifest).slice(0, 12)}`;
    const pins = `D / "loom-server.py", "${sha(readFileSync(LAUNCHER))}"`;
    const owner = "reuse = m.reusable; m.reusable = lambda a, b: reuse(a, b, os.getuid())\n";
    expect(inDir(old.dir, `m.install(D / "tree", D / "manifest.json", "${sha(old.manifest)}", ${pins}, m.BASE / "${oldName}")`).stderr).toBe("");
    // The next package: another server, the same weights. The staged weights are gone, so only a link can supply them.
    const next = release("repaired engine");
    const name = `x-${sha(next.manifest).slice(0, 12)}`;
    const stage = (from: string, to: string): void => { mkdirSync(dirname(join(old.dir, to)), { recursive: true }); copyFileSync(join(next.dir, from), join(old.dir, to)); };
    stage("tree/bin/loom-serve", "next/bin/loom-serve");
    stage("manifest.json", "next.json");
    const install = (earlier: string): string => `${owner}m.install(D / "next", D / "next.json", "${sha(next.manifest)}", ${pins}, m.BASE / "${name}", ${earlier})`;
    expect(inDir(old.dir, install('m.BASE / "x-000000000000"')).stderr).toMatch(/no earlier release/);
    expect(inDir(old.dir, install('D / "tree"')).stderr).toMatch(/another directory of/);
    const done = inDir(old.dir, install(`m.BASE / "${oldName}"`));
    expect(done.stderr).toBe("");
    expect(done.stdout).toMatch(/installed 3 files .*\(2 linked from x-/);
    const [a, b] = [oldName, name].map((n) => join(old.dir, "base", n, "tree"));
    expect(statSync(join(b!, "package/parameter/w.gguf")).ino).toBe(statSync(join(a!, "package/parameter/w.gguf")).ino);
    expect(readFileSync(join(b!, "bin/loom-serve"), "utf8")).toBe("repaired engine");
    expect(readFileSync(join(a!, "bin/loom-serve"), "utf8")).toBe("engine");
    expect(inDir(old.dir, install(`m.BASE / "${oldName}"`)).stdout).toMatch(/already installed and verified/);
  });

  it("does not link a file whose bytes changed in the earlier release", () => {
    const r = release("engine");
    const call = `print(m.reusable(D, {"path": "package/parameter/w.gguf", "bytes": 7, "sha256": "${sha("weights")}"}, os.getuid()))`;
    const file = join(r.dir, "tree/package/parameter/w.gguf");
    chmodSync(file, 0o444);
    expect(inDir(r.dir, call).stdout).toMatch(/True/);
    chmodSync(file, 0o644);
    expect(inDir(r.dir, call).stdout).toMatch(/False/);
    writeFileSync(file, "WEIGHTS");
    chmodSync(file, 0o444);
    expect(inDir(r.dir, call).stdout).toMatch(/False/);
  });

  it("refuses to write below a path that is not root's alone", () => {
    const r = release("engine");
    const check = (path: string): ReturnType<typeof spawnSync> => spawnSync("python3", ["-I", "-c", `
import importlib.util, pathlib, sys
s = importlib.util.spec_from_file_location("m", "scripts/install-loom-runtime.py"); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
m.require_root_only(pathlib.Path(sys.argv[1]))`, path], { encoding: "utf8" });
    expect(check("/usr/bin").status).toBe(0);
    // /tmp is world-writable, so nothing below it can qualify.
    expect(check(r.dir).stderr).toMatch(/untrusted ancestor/);
  });

  it("refuses bad arguments and a release that is not root's", () => {
    expect(run("install").stderr).toMatch(/usage/);
    expect(run("verify", "/x", "short", "short").stderr).toMatch(/64 lowercase hex/);
    const r = release("engine");
    chmodSync(join(r.dir, "tree"), 0o777);
    const v = run("verify", r.dir, sha(r.manifest), sha(readFileSync(LAUNCHER)));
    expect(v.status).not.toBe(0);
    expect(v.stderr).toMatch(/root alone/);
  });
});

/** Stand-in for loom-serve: status, health, admin and three kinds of chat answers. */
const SERVER = `#!${process.execPath}
const fs = require("node:fs");
const arg = (n) => process.argv.find((a) => a.startsWith(n + "=")).slice(n.length + 1);
const log = (t) => fs.appendFileSync(process.env.HOME + "/log", t + "\\n");
log("pid " + process.pid);
log("argv " + JSON.stringify(process.argv.slice(2)));
log("deployment " + fs.readFileSync(arg("--model"), "utf8"));
const failed = fs.existsSync(process.env.HOME + "/fail");
const lost = () => { try { return fs.readFileSync(process.env.HOME + "/lost", "utf8"); } catch { return ""; } };
// With the file "slow", lets go of a request 2.5 s after it ended, as the engine can with one whose client left.
let inside = 0;
const load = () => ({ status: { active_requests: inside, queued_requests: 0 } });
require("node:http").createServer((q, r) => {
  if (q.method === "POST") { inside += 1; log("inside " + inside); r.on("close", () => setTimeout(() => { inside -= 1; log("let go"); }, fs.existsSync(process.env.HOME + "/slow") ? 2500 : 0)); }
  if (lost() === "closed") return q.socket.destroy();
  if (q.url === "/v1/status" && lost() && lost() !== "refusing") return r.end(JSON.stringify({ data: [{ loom: { registration: lost() } }] }));
  if (q.url === "/v1/status") return r.end(JSON.stringify({ data: [{ loom: failed ? { registration: "failed", error: { message: "no such device" } } : { registration: "ready", ...load() } }] }));
  if (q.url === "/health") { r.statusCode = failed ? 503 : 200; return r.end("{}"); }
  if (q.url !== "/v1/chat/completions") { log("reached " + q.url); return r.end("{}"); }
  let body = ""; q.on("data", (c) => body += c); q.on("end", () => {
    const mode = JSON.parse(body).mode;
    if (mode === "error") { r.statusCode = 400; return r.end('{"error":1}'); }
    if (JSON.parse(body).max_tokens === 1) log("smallest request");
    if (mode === "busy" || lost() === "refusing") { r.statusCode = 503; return r.end('{"error":1}'); }
    if (mode === "hang") { log("hanging"); r.on("close", () => log("cancelled")); return; }
    r.setHeader("content-type", "text/event-stream");
    r.write("data: 1\\n\\n");
    setTimeout(() => { if (mode === "cut") return r.destroy(); r.write("data: 2\\n\\n"); r.end("data: [DONE]\\n\\n"); }, 300);
  });
}).listen(arg("--listen").slice("unix:".length));
`;

const children: ChildProcess[] = [];
afterEach(() => { for (const c of children.splice(0)) c.kill("SIGKILL"); });

const freePort = (): Promise<number> => new Promise((done) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => done(port)); });
});

async function until(what: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 150; i += 1) {
    if (await what()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out");
}

async function launch(fail = false, model = "package/parameter/w.gguf", extra: string[] = [], edit = (text: string): string => text): Promise<{ url: string; state: string; port: number; log: () => string; child: ChildProcess; stderr: () => string; exited: Promise<number | null> }> {
  const r = release(SERVER);
  writeFileSync(join(r.dir, "loom-server.py"), edit(readFileSync(LAUNCHER, "utf8")));
  const state = join(r.dir, "state");
  mkdirSync(state);
  if (fail) writeFileSync(join(state, "fail"), "");
  const port = await freePort();
  const child = spawn("python3", ["-I", join(r.dir, "loom-server.py"), "--port", String(port), "--model", join(r.dir, "tree", model), "--served-model-name", "m", "--ctx-size", "8192", "--rows", "2", "--draft-depth", "7", "--memory-gib", "8", ...extra],
    { env: { PATH: process.env["PATH"], LOOM_STATE_DIR: state }, stdio: ["ignore", "ignore", "pipe"] });
  children.push(child);
  let stderr = "";
  child.stderr!.on("data", (c: Buffer) => { stderr += c.toString(); });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  const url = `http://127.0.0.1:${port}`;
  const log = (): string => (existsSync(join(state, "log")) ? readFileSync(join(state, "log"), "utf8") : "");
  if (!fail) await until(() => fetch(`${url}/health`).then((x) => x.status === 200, () => false));
  return { url, state, port, log, child, stderr: () => stderr, exited };
}

const chat = (url: string, mode: string, signal?: AbortSignal): Promise<Response> =>
  fetch(`${url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }), ...(signal === undefined ? {} : { signal }) });

const alive = (pid: number): boolean => {
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; }
};
const serverPid = (log: string): number => Number(/^pid (\d+)$/m.exec(log)![1]);

describe("loom-server.py", () => {
  it("starts loom-serve on a UNIX socket only and relays nothing but the chat and health routes", async () => {
    const s = await launch();
    const argv = JSON.parse(/^argv (.*)$/m.exec(s.log())![1]!) as string[];
    expect(argv.filter((a) => a.startsWith("--listen"))).toEqual([expect.stringMatching(/^--listen=unix:/)]);
    const deployment = JSON.parse(/^deployment (.*)$/m.exec(s.log())![1]!) as Record<string, unknown>;
    expect(deployment).toMatchObject({ name: "m", model: { preset: "chat" }, definition: { rows: 2, context_capacity: 8192, draft_depth: 7 } });
    expect(Object.keys(deployment["definition"] as object)).toEqual(["kind", "rows", "context_capacity", "draft_depth"]);
    for (const [method, path] of [["POST", "/v1/models/unregister"], ["GET", "/v1/status"], ["GET", "/v1/models"], ["POST", "/health"], ["GET", "/v1/chat/completions"], ["POST", "/v1/chat/completions?x=/v1/models/drain"]] as const) {
      expect((await fetch(`${s.url}${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) })).status).toBe(404);
    }
    expect(s.log()).not.toContain("reached");
    expect(await (await chat(s.url, "stream")).text()).toBe("data: 1\n\ndata: 2\n\ndata: [DONE]\n\n");
    expect((await chat(s.url, "error")).status).toBe(400);
  }, 30_000);

  it("passes the prompt cache settings to the engine (INFER-745)", async () => {
    const s = await launch(false, undefined, ["--prefill-capacity", "4096", "--prefix-cache-capacity", "16"]);
    const deployment = JSON.parse(/^deployment (.*)$/m.exec(s.log())![1]!) as Record<string, unknown>;
    expect(deployment["definition"]).toMatchObject({ draft_depth: 7, prefill_capacity: 4096, prefix_cache_capacity: 16 });
  }, 30_000);

  it.each(["closed", "retiring"])("exits when a model that was ready stops serving while its process lives on: %s (INFER-745)", async (how) => {
    const s = await launch(false, undefined, [], (text) => text.replace("LOST_SECONDS = 120", "LOST_SECONDS = 3"));
    const pid = serverPid(s.log());
    await new Promise((r) => setTimeout(r, 2500)); // one status check sees the model ready
    expect(s.child.exitCode).toBeNull();
    writeFileSync(join(s.state, "lost"), how);
    expect(await s.exited).toBe(1);
    expect(s.stderr()).toMatch(how === "closed" ? /no longer ready: no answer/ : /no longer ready: retiring/);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it("exits when a model that says it is ready refuses even the smallest request, not over refusals of large ones (INFER-745)", async () => {
    const s = await launch(false, undefined, [], (text) => text.replace("REFUSED_SECONDS = 30", "REFUSED_SECONDS = 1"));
    const refused = async (): Promise<void> => { for (let i = 0; i < 3; i += 1) expect((await chat(s.url, "busy")).status).toBe(503); };
    await new Promise((r) => setTimeout(r, 2500));
    await refused();
    await until(() => s.log().includes("smallest request"));
    await new Promise((r) => setTimeout(r, 2500));
    expect(s.child.exitCode).toBeNull();
    const stop = new AbortController();
    const running = chat(s.url, "hang", stop.signal).catch(() => null);
    await until(() => s.log().includes("hanging"));
    writeFileSync(join(s.state, "lost"), "refusing");
    await refused();
    await new Promise((r) => setTimeout(r, 4500));
    expect(s.child.exitCode).toBeNull(); // a running request is never ended for this
    stop.abort();
    await running;
    expect(await s.exited).toBe(1);
    expect(s.stderr()).toMatch(/refuses every request/);
  }, 40_000);

  it("refuses a body without a length or over the limit before it reaches the engine", async () => {
    const s = await launch();
    const status = (headers: Record<string, string>): Promise<number> => new Promise((done, reject) => {
      const q = request({ host: "127.0.0.1", port: s.port, path: "/v1/chat/completions", method: "POST", headers }, (r) => { r.resume(); done(r.statusCode!); });
      q.on("error", reject);
      q.flushHeaders();
    });
    expect(await status({ "content-length": String(9 * 1024 * 1024) })).toBe(413);
    expect(await status({ "transfer-encoding": "chunked" })).toBe(411);
  }, 30_000);

  it("breaks a cut-off answer instead of ending it cleanly", async () => {
    const s = await launch();
    await expect(chat(s.url, "cut").then((r) => r.text())).rejects.toThrow();
  }, 30_000);

  it("cancels the generation when the client leaves, and counts active requests in /slots", async () => {
    const s = await launch();
    const busy = async (): Promise<number> => ((await (await fetch(`${s.url}/slots`)).json()) as Array<{ is_processing: boolean }>).filter((x) => x.is_processing).length;
    expect(await busy()).toBe(0);
    const abort = new AbortController();
    const pending = chat(s.url, "hang", abort.signal).catch(() => null);
    await until(() => s.log().includes("hanging"));
    expect(await busy()).toBe(1);
    abort.abort();
    await pending;
    await until(() => s.log().includes("cancelled"));
    await until(async () => (await busy()) === 0);
  }, 30_000);

  it("keeps requests beyond its rows out of the engine until one is free, and drops those whose client left (INFER-745)", async () => {
    const s = await launch();
    writeFileSync(join(s.state, "slow"), "");
    const count = (what: string): number => s.log().split(what).length - 1;
    const aborts = [1, 2, 3, 4].map(() => new AbortController());
    const calls: Array<Promise<unknown>> = [];
    for (const [i, a] of aborts.entries()) {
      calls.push(chat(s.url, "hang", a.signal).catch(() => null));
      if (i < 2) await until(() => count("hanging") === i + 1); // two rows: both taken
    }
    await new Promise((r) => setTimeout(r, 1000));
    expect(count("hanging")).toBe(2);
    aborts[2]!.abort(); // leaves while it waits: never reaches the engine
    await new Promise((r) => setTimeout(r, 1000));
    aborts[0]!.abort();
    await until(() => count("hanging") === 3);
    aborts[1]!.abort();
    aborts[3]!.abort();
    await Promise.all(calls);
    await until(() => count("cancelled") === 3);
    expect(count("hanging")).toBe(3);
    expect(s.log()).not.toContain("inside 3"); // the engine lets go 2.5 s after the client left
    expect(await (await chat(s.url, "stream")).text()).toContain("[DONE]");
  }, 30_000);

  it("refuses to announce weights its package does not hold", async () => {
    const s = await launch(true, "package/parameter/other.gguf");
    expect(await s.exited).toBe(2);
    expect(s.stderr()).toMatch(/not in this release's package/);
    expect(s.log()).toBe("");
  }, 30_000);

  it("exits with the reason when the model fails to load", async () => {
    const s = await launch(true);
    expect(await s.exited).toBe(1);
    expect(s.stderr()).toMatch(/the model failed: no such device/);
    expect(alive(serverPid(s.log()))).toBe(false);
  }, 30_000);

  it("takes the engine down with it on SIGTERM and on SIGKILL", async () => {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const s = await launch();
      const pid = serverPid(s.log());
      expect(alive(pid)).toBe(true);
      s.child.kill(signal);
      expect(await s.exited).toBe(signal === "SIGTERM" ? 0 : null);
      await until(() => !alive(pid));
    }
  }, 30_000);

  // Stand-in engine: counts a request on arrival and lets go of one whose client left after 0.3 s.
  it.each([["steady requests under a second", 0.6, 0], ["a slow status answer", 0.6, 1.2]])("gives a departed request's place back, and never one too many, with %s", (_, seconds, delay) => {
    const r = spawnSync("python3", ["-I", "-c", `
import importlib.util, sys, threading, time
spec = importlib.util.spec_from_file_location("launcher", sys.argv[1]); launcher = importlib.util.module_from_spec(spec); spec.loader.exec_module(launcher)
seconds, delay = float(sys.argv[2]), float(sys.argv[3])
lock, inside, most = threading.Lock(), 0, 0
def add(n):
    global inside, most
    with lock:
        inside += n; most = max(most, inside)
def load(_):
    count = inside; time.sleep(delay); return count
def client():
    while True:
        place = relay.ask_for_place(); place.given.wait(); add(1); time.sleep(seconds); add(-1); relay.leave(place)
launcher.engine_load = load
relay = launcher.Relay(0, "/none", 4)
gone = relay.ask_for_place(); add(1)
for _ in range(8): threading.Thread(target=client, daemon=True).start()
threading.Timer(0.3, add, [-1]).start()
settle = threading.Thread(target=relay.leave_when_settled, args=(gone,), daemon=True); settle.start(); settle.join(25)
time.sleep(1); print(settle.is_alive(), most)
`, LAUNCHER, String(seconds), String(delay)], { encoding: "utf8" });
    expect(r.stdout.trim(), r.stderr).toBe("False 4");
  }, 40_000);
});
