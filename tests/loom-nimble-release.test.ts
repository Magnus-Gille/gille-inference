/** Nimble's way to and from Loom (INFER-731): specs, roster pins, launcher and staging. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseLoomManifest } from "../src/homeserver/loom-canary.js";
import { compareLiveEntry, engineCapabilityProbes, manualWarmupRequest, parseManualSpec, renderManualEntry, type LoomDecisionSpec, type NativeServingSpec } from "../src/homeserver/manual-promotion.js";
import { artifactPaths, attestationFor, parseRosterConfig, resolvedRosterSpec, runtimeIdentity } from "../src/homeserver/roster-change.js";
import { loomPinProblems, nativePinProblems, rootOnlyTreeProblem } from "../scripts/roster-change.js";

const read = (path: string): string => readFileSync(path, "utf8");
const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const MANIFEST = "deploy/canary/loom/bespoke-nimble-9b-q8-sdk-0.3.0.json";
const LAUNCHER = "deploy/loom-nimble-server.py";
const loomConfig = parseRosterConfig(read("deploy/roster/nimble-loom.json"));
const loomText = read(loomConfig.spec);
const backConfig = parseRosterConfig(read("deploy/roster/nimble-pytorch.json"));
const backText = read(backConfig.spec);
const RELEASE = `/opt/gille-inference/loom/bespoke-nimble-9b-q8-sdk-0.3.0-${sha(read(MANIFEST)).slice(0, 12)}`;
const PYTORCH = "/var/lib/gille-inference/systemone/releases/05229559ae26db8ec1d5f5f60cc6d961106f1e59";

const ADAPTER = "1d902afdc030428487aeb0b51cf4bb3ba67d5ea54c3226c0c4a435ff90242747";

describe("Nimble on Loom in the roster", () => {
  it("pins the launcher, the adapter and the weights that the spec serves", () => {
    const manifest = parseLoomManifest(read(MANIFEST), loomConfig.loom!.manifestSha256);
    expect(loomConfig.loom!.launcherSha256).toBe(sha(readFileSync(LAUNCHER)));
    const spec = resolvedRosterSpec(loomText, loomConfig) as LoomDecisionSpec;
    expect(manifest.files.find((f) => spec.gguf === `${RELEASE}/tree/${f.path}`)?.sha256).toBe(loomConfig.ggufSha256);
    // A changed adapter needs a new manifest, and with it a new release directory.
    for (const f of (JSON.parse(read(MANIFEST)) as { files: Array<{ sha256: string; repoFile?: string }> }).files) {
      if (f.repoFile !== undefined) expect(sha(readFileSync(f.repoFile)), f.repoFile).toBe(f.sha256);
    }
    // The model programs are the ones experiments/loom-nimble builds.
    for (const line of read("experiments/loom-nimble/SHA256SUMS").trim().split("\n")) {
      const [digest, path] = line.split(/\s+/) as [string, string];
      expect(manifest.files.find((f) => f.path === `package/${path}`)?.sha256, path).toBe(digest);
    }
    expect(manifest.files.some((f) => f.path.includes("adapter_model"))).toBe(false);
  });

  it("renders the launcher call, warms up with a typed question and attests the manifest", () => {
    const spec = resolvedRosterSpec(loomText, loomConfig) as LoomDecisionSpec;
    expect(renderManualEntry(spec)).toBe([
      '  "bespoke-nimble-9b":',
      "    cmd: |",
      `      ${RELEASE}/loom-server.py --port \${PORT}`,
      `      --model ${RELEASE}/tree/package/parameter/Bespoke-Nimble-9B-Q8_0.gguf --served-model-name bespoke-nimble-9b`,
      `      --python ${PYTORCH}/bin/launch-python --memory-gib 15`,
      "    checkEndpoint: /health",
      "    ttl: 1800",
      "",
    ].join("\n"));
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/systemone");
    expect(engineCapabilityProbes(spec)).toEqual([]);
    expect(artifactPaths(spec)).toEqual([spec.gguf, spec.runtimeBin, spec.python]);
    const a = attestationFor({ spec, config: loomConfig, specSha256: "f".repeat(64), at: new Date(0) });
    expect(a).toMatchObject({ model: "bespoke-nimble-9b", ggufFile: "Bespoke-Nimble-9B-Q8_0.gguf", runtimeManifestSha256: sha(read(MANIFEST)) });
  });

  it.each([
    ["a chat field", `${loomText}\nctx: 8192`, /not supported by a loom decision/],
    ["no Python", loomText.replace(/^python: .*$/m, ""), /python/],
    ["another model", loomText.replace("key: bespoke-nimble-9b", "key: clef-flash"), /reviewed Loom adapter/],
    ["memory outside the adapter's bounds", loomText.replace("memory_gib: 15", "memory_gib: 10"), /memory_gib/],
    ["a Python that the operator account owns", loomText.replace(/^python: .*$/m, "python: /home/magnus/venv/bin/python"), /python must be/],
    ["weights outside the release", loomText.replace(/^gguf: .*$/m, "gguf: /home/magnus/models/x.gguf"), /own package/],
  ])("refuses %s", (_name, text, want) => {
    expect(() => resolvedRosterSpec(text, loomConfig)).toThrow(want);
  });

  it("refuses the python field for a chat model", () => {
    expect(() => parseManualSpec(`${read("deploy/specs/qwen4-35b-a3b-loom.yaml")}\npython: /x/python`)).toThrow(/not supported by the loom/);
    expect(() => parseManualSpec(`${read("deploy/specs/qwen4-35b-a3b.yaml")}\npython: /x/python`)).toThrow(/not supported by the llama.cpp/);
  });

  it("checks the Python path besides the release", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimble-rel-"));
    const contents: Record<string, string> = { "bin/loom-serve": "engine", "package/model.json": "{}", "package/parameter/w.gguf": "weights" };
    for (const [path, text] of Object.entries(contents)) {
      mkdirSync(dirname(join(dir, "tree", path)), { recursive: true });
      writeFileSync(join(dir, "tree", path), text, { mode: 0o755 });
    }
    copyFileSync(LAUNCHER, join(dir, "loom-server.py"));
    chmodSync(join(dir, "loom-server.py"), 0o755);
    const manifest = JSON.stringify({ preset: "nimble", files: Object.entries(contents).map(([path, t]) => ({ path, bytes: t.length, sha256: sha(t) })) });
    writeFileSync(join(dir, "manifest.json"), manifest);
    const spec = { ...(resolvedRosterSpec(loomText, loomConfig) as LoomDecisionSpec), runtimeBin: join(dir, "loom-server.py"), gguf: join(dir, "tree/package/parameter/w.gguf"), python: join(dir, "py/bin/launch-python") };
    mkdirSync(join(dir, "py/bin"), { recursive: true, mode: 0o755 });
    if (process.getuid!() !== 0) return; // the tree check wants root's files
    const config = { ...loomConfig, ggufSha256: sha("weights"), loom: { ...loomConfig.loom!, manifestSha256: sha(manifest) } };
    expect(await loomPinProblems(spec, config, () => null)).toEqual([]);
    expect(await loomPinProblems(spec, config, (p) => (p === spec.python ? "not root's" : null))).toEqual(["not root's"]);
  });
});

describe("the way back to PyTorch", () => {
  it("renders the installed release's own files and attests its commit", () => {
    const spec = resolvedRosterSpec(backText, backConfig) as NativeServingSpec;
    expect(renderManualEntry(spec)).toContain(`      ${PYTORCH}/bin/launch-python /opt/gille-systemone-adapters/sha256-${ADAPTER}/systemone-native-server.py --model bespoke-nimble-9b --checkpoint ${PYTORCH}/models/Bespoke-Nimble-9B --port \${PORT}\n`);
    expect(backConfig.native!.serverScriptSha256).toBe(ADAPTER);
    expect(runtimeIdentity(backConfig)).toBe("05229559ae26db8ec1d5f5f60cc6d961106f1e59");
    expect(attestationFor({ spec, config: backConfig, specSha256: "f".repeat(64), at: new Date(0) }))
      .toMatchObject({ ggufFile: "adapter_model.safetensors", runtimeRelease: "05229559ae26db8ec1d5f5f60cc6d961106f1e59" });
  });

  it("refuses files outside the pinned release, other native models and mixed pins", () => {
    const config = (patch: Record<string, unknown>) => parseRosterConfig(JSON.stringify({ ...JSON.parse(read("deploy/roster/nimble-pytorch.json")) as object, ...patch }));
    for (const path of ["/home/magnus/x", `${PYTORCH}/scripts`, "/opt/gille-systemone-adapters/latest"]) {
      expect(() => resolvedRosterSpec(backText.replace(/^server_script: .*$/m, `server_script: ${path}/systemone-native-server.py`), backConfig)).toThrow(/installed System One adapter/);
    }
    expect(() => resolvedRosterSpec(backText.replace(/^checkpoint: .*$/m, "checkpoint: /home/magnus/x"), backConfig)).toThrow(/release's own/);
    expect(() => resolvedRosterSpec(backText, config({ native: { ...backConfig.native, release: "a".repeat(40) } }))).toThrow(/release directory/);
    expect(() => resolvedRosterSpec(backText.replace(/^key: .*$/m, `key: ${"pplx-decider-v1-27b"}`), backConfig)).toThrow(/only the PyTorch version/);
    expect(() => resolvedRosterSpec(read("deploy/specs/bespoke-nimble-9b-llama.yaml"), { ...backConfig, resolve: { "/operator-resolve/": "/home/magnus/" } })).toThrow(/only the PyTorch version/);
    expect(() => resolvedRosterSpec(backText, loomConfig)).toThrow(/needs native pins/);
    expect(() => config({ loom: loomConfig.loom })).toThrow(/exactly one/);
    expect(() => config({ native: { release: "05229559" } })).toThrow(/40-hex/);
  });

  it("compares the script and never trusts a path others control", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimble-back-"));
    const spec = { ...(resolvedRosterSpec(backText, backConfig) as NativeServingSpec), serverScript: join(dir, "adapter/s.py"), runtimeBin: join(dir, "release/bin/launch-python") };
    for (const d of ["adapter", "release/bin"]) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(spec.serverScript, "script", { mode: 0o644 });
    const config = { ...backConfig, native: { ...backConfig.native!, serverScriptSha256: sha("script") } };
    for (const path of artifactPaths(spec)) expect(await nativePinProblems(spec, config, (p) => (p === path ? "not root's" : null))).toEqual(["not root's"]);
    const problems = (c: typeof config) => nativePinProblems(spec, c, () => null, process.getuid!());
    for (const d of ["adapter", "release", "release/bin"]) chmodSync(join(dir, d), 0o755);
    expect(await problems(config)).toEqual([]);
    expect(await problems(backConfig)).toEqual([expect.stringMatching(/server script sha256/)]);
    writeFileSync(join(dir, "adapter/json.py"), "");
    chmodSync(join(dir, "adapter/json.py"), 0o666);
    expect(await problems(config)).toEqual([expect.stringMatching(/json\.py is group- or world-writable/)]);
  });

  it("walks the whole release for files that others can change", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimble-tree-"));
    const system = realpathSync("/usr/bin/env"); // itself a root-owned link on newer Ubuntu
    const check = () => rootOnlyTreeProblem(dir, (p) => (p.startsWith("/usr/") ? null : "outside"), process.getuid!());
    mkdirSync(join(dir, "venv/bin"), { recursive: true });
    for (const d of ["venv", "venv/bin"]) chmodSync(join(dir, d), 0o755);
    writeFileSync(join(dir, "venv/lib.py"), "x");
    chmodSync(join(dir, "venv/lib.py"), 0o644);
    symlinkSync(system, join(dir, "venv/bin/python"));
    expect(check()).toBeNull();
    chmodSync(join(dir, "venv/lib.py"), 0o664);
    expect(check()).toMatch(/lib\.py is group- or world-writable/);
    chmodSync(join(dir, "venv/lib.py"), 0o644);
    symlinkSync(tmpdir(), join(dir, "venv/extra"));
    expect(check()).toMatch(/extra leads to.*directory outside/);
    unlinkSync(join(dir, "venv/extra"));
    // The end is the system's file, but someone else can turn the link in the middle.
    const elsewhere = mkdtempSync(join(tmpdir(), "nimble-hop-"));
    symlinkSync(system, join(elsewhere, "hop"));
    symlinkSync(join(elsewhere, "hop"), join(dir, "venv/tool"));
    expect(check()).toMatch(/tool leads to.*outside/);
    expect(rootOnlyTreeProblem(dir, () => null, 12345)).toMatch(/not root-owned/);
    expect(rootOnlyTreeProblem(join(dir, "gone"))).toMatch(/cannot be read/);
  });

  it("names what a replacement would drop from the live entry, and recognizes the live entry", () => {
    const spec = resolvedRosterSpec(backText, backConfig);
    const live = `models:\n${renderManualEntry(spec)}`;
    expect(compareLiveEntry(live, spec)).toEqual({ identical: true, droppedFields: [] });
    const more = live.replace("    ttl: 1800", '    ttl: 1800\n    env:\n      - "HF_HOME=/x"\n    aliases:\n      - nimble');
    expect(compareLiveEntry(more, spec)).toEqual({ identical: false, droppedFields: ["env", "aliases"] });
    const deeper = `models:\n  "bespoke-nimble-9b":\n      cmd: x\n      "env":\n        A: b\n      ttl: 1800\n`;
    expect(compareLiveEntry(deeper, spec)).toEqual({ identical: false, droppedFields: ["env"] });
    expect(compareLiveEntry(live, resolvedRosterSpec(loomText, loomConfig))).toEqual({ identical: false, droppedFields: [] });
  });
});

describe("loom-nimble-server.py", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "nimble-launch-"));
    mkdirSync(join(dir, "tree/package/parameter"), { recursive: true });
    writeFileSync(join(dir, "tree/package/parameter/w.gguf"), "w");
    writeFileSync(join(dir, "outside.gguf"), "w");
    copyFileSync(LAUNCHER, join(dir, "loom-server.py"));
    writeFileSync(join(dir, "python"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const run = (...args: string[]) => spawnSync("python3", ["-I", join(dir, "loom-server.py"), "--python", join(dir, "python"), ...args], { encoding: "utf8" });
    return { dir, run };
  };
  const serve = (gguf: string) => ["--port", "9", "--model", gguf, "--served-model-name", "bespoke-nimble-9b", "--memory-gib", "15"];

  it("becomes the release's own adapter with the release's own files", () => {
    const { dir, run } = setup();
    const p = `${dir}/tree/package`;
    expect(run(...serve(`${p}/parameter/w.gguf`)).stdout.trim().split("\n")).toEqual([
      `${p}/adapter/systemone-nimble-loom.py`, "--model", "bespoke-nimble-9b", "--checkpoint", `${p}/checkpoint`, "--package", p,
      "--loom-serve", `${dir}/tree/bin/loom-serve`, "--memory-gib", "15", "--port", "9",
    ]);
    expect(statSync(LAUNCHER).mode & 0o111).toBe(statSync("deploy/loom-server.py").mode & 0o111);
  });

  it("refuses to announce weights outside the release, and a call without a port", () => {
    const { dir, run } = setup();
    expect(run(...serve(join(dir, "outside.gguf"))).stderr).toMatch(/must be the GGUF in this release/);
    expect(run(...serve(`${dir}/tree/package/parameter/other.gguf`)).status).toBe(2);
    expect(run().stderr).toMatch(/required to serve/);
  });

  it("only loads the tokenizer with --check", () => {
    const { dir, run } = setup();
    expect(run("--check").stdout.trim().split("\n")).toEqual([`${dir}/loom-server.py`, "--check-inside"]);
    mkdirSync(join(dir, "tree/package/checkpoint"));
    writeFileSync(join(dir, "tree/package/checkpoint/serving_schema.py"), "class P: full_ids = [[1, 2]]\ndef prepare_prompts(*a): return P\n");
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib/transformers.py"), "class AutoTokenizer:\n  from_pretrained = staticmethod(lambda p: p)\n");
    const inside = spawnSync("python3", [join(dir, "loom-server.py"), "--check-inside"], { encoding: "utf8", env: { ...process.env, PYTHONPATH: join(dir, "lib") } });
    expect(inside.stdout, inside.stderr).toBe("ready: 2 tokens\n");
    // A cache file would make the release differ from its manifest.
    expect(existsSync(join(dir, "tree/package/checkpoint/__pycache__"))).toBe(false);
  });
});

describe("staging a release from its manifest", () => {
  it("takes adapter scripts from scripts/ and nothing else from there", () => {
    const repo = mkdtempSync(join(tmpdir(), "nimble-stage-"));
    mkdirSync(join(repo, "scripts"));
    writeFileSync(join(repo, "scripts/systemone-x.py"), "adapter");
    writeFileSync(join(repo, "scripts/other.py"), "adapter");
    const stage = (repoFile: string) => {
      const text = JSON.stringify({ files: [{ path: "package/adapter/x.py", bytes: 7, sha256: sha("adapter"), repoFile }] });
      writeFileSync(join(repo, "m.json"), text);
      return spawnSync("python3", ["-I", "scripts/stage-loom-canary.py", "--repo", repo, "--min-free-gb", "0", "--manifest", "m.json", sha(text), join(repo, "out")], { encoding: "utf8" });
    };
    expect(stage("scripts/other.py").stderr).toMatch(/unsafe repository path/);
    const ok = stage("scripts/systemone-x.py");
    expect(ok.stderr).toBe("");
    expect(read(join(repo, "out/package/adapter/x.py"))).toBe("adapter");
    expect(spawnSync("python3", ["-I", "scripts/stage-loom-canary.py"], { encoding: "utf8" }).stderr).toMatch(/config or --manifest/);
  });
});
