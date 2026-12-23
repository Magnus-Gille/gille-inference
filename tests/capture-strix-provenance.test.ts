import { hashDraftSettings } from "../src/homeserver/strix-server-benchmark.js";
import { describe, expect, it, vi } from "vitest";

import {
  assertArtifactMapped,
  devToMajorMinor,
  hashServerArgsInvariant,
  parseCaptureArgs,
  parseProcMaps,
  runCaptureStrixProvenance,
} from "../scripts/capture-strix-provenance.js";

const ARGV = [
  "--pid", "123", "--model-artifact", "/models/model.gguf", "--runtime-commit", "b".repeat(40),
  "--backend", "vulkan", "--quant", "Q4_K_M", "--context", "65536", "--kv-k", "q8_0",
  "--kv-v", "q8_0", "--fa", "on", "--batch", "2048", "--ubatch", "512",
  "--parallelism", "1", "--speculation", "none", "--draft-depth", "none", "--out", "provenance.json",
  "--cache-ram-mib", "8192", "--ctx-checkpoints", "32", "--checkpoint-min-step", "8192",
  "--cache-idle-slots", "on",
];

describe("capture Strix provenance", () => {
  it("hashes only non-speculation server arguments and rejects unknown speculation flags", () => {
    const direct = Buffer.from(["llama-server", "-m", "model.gguf", "-c", "65536", ""].join("\0"));
    const mtp = Buffer.from([
      "llama-server", "-m", "model.gguf", "-c", "65536",
      "--spec-type", "draft-mtp", "--spec-draft-n-max", "2", "",
    ].join("\0"));
    expect(hashServerArgsInvariant(direct)).toBe(hashServerArgsInvariant(mtp));
    expect(() => hashServerArgsInvariant(
      Buffer.from(["llama-server", "--spec-unknown", "value", ""].join("\0"))
    )).toThrow(/unsupported speculation argument/i);
  });

  it("parses an explicit process/config contract", () => {
    expect(parseCaptureArgs(ARGV)).toMatchObject({
      pid: 123,
      backend: "vulkan",
      contextSize: 65536,
      draftDepth: null,
      cacheRamMiB: 8192,
      contextCheckpoints: 32,
      checkpointMinStep: 8192,
      cacheIdleSlots: "on",
    });
    expect(() => parseCaptureArgs([...ARGV, "--pid", "456"])).toThrow(/duplicate/);
    const unlimited = ARGV.map((value, index) => ARGV[index - 1] === "--cache-ram-mib" ? "-1" : value);
    expect(parseCaptureArgs(unlimited).cacheRamMiB).toBe(-1);
    const invalid = ARGV.map((value, index) => ARGV[index - 1] === "--cache-ram-mib" ? "-2" : value);
    expect(() => parseCaptureArgs(invalid)).toThrow(/cache-ram-mib/);
  });

  it("hashes process inputs without storing paths or raw command arguments", async () => {
    const write = vi.fn();
    const exit = await runCaptureStrixProvenance(ARGV, {
      hashFile: async (path) => path.includes("models") ? "a".repeat(64) : "c".repeat(64),
      readProcExe: () => "/opt/llama-server",
      readProcIdentity: () => "server-start-1",
      readProcArgs: () => Buffer.from("llama-server\0--model\0/private/model.gguf\0"),
      kernel: () => "6.14.0",
      mesa: () => "25.2.0",
      rocm: () => null,
      write,
      stdout: vi.fn(),
      stderr: vi.fn(),
    });
    expect(exit).toBe(0);
    const json = write.mock.calls[0]![1] as string;
    expect(json).toContain('"modelArtifactSha256": "' + "a".repeat(64));
    expect(json).toContain('"cacheRamMiB": 8192');
    expect(json).toContain('"serverArgsInvariantSha256"');
    expect(json).not.toContain("/private/model.gguf");
    expect(json).not.toContain("/opt/llama-server");
  });

  it("rejects operator speculation labels that do not match the captured process argv", async () => {
    const candidateArgv = ARGV.map((value, index) => {
      if (ARGV[index - 1] === "--speculation") return "draft-mtp";
      if (ARGV[index - 1] === "--draft-depth") return "2";
      return value;
    });
    const write = vi.fn();
    const stderr = vi.fn();
    const exit = await runCaptureStrixProvenance(candidateArgv, {
      hashFile: async (path) => path.includes("models") ? "a".repeat(64) : "c".repeat(64),
      readProcExe: () => "/opt/llama-server",
      readProcIdentity: () => "server-start-1",
      readProcArgs: () => Buffer.from([
        "llama-server", "--spec-type", "draft-mtp", "--spec-draft-n-max", "15", "",
      ].join("\0")),
      kernel: () => "6.14.0", mesa: () => "25.2.0", rocm: () => null,
      write, stdout: vi.fn(), stderr,
    });
    expect(exit).toBe(1);
    expect(write).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/draft depth.*captured process argv/i));

    expect(() => hashServerArgsInvariant(Buffer.from([
      "llama-server", "--spec-type", "draft-mtp", "--spec-type", "draft-dflash", "",
    ].join("\0")))).toThrow(/duplicate speculation argument/i);
  });

  it("binds a separate drafter to the captured argv and keeps it out of the invariant", async () => {
    const draftArgv = ARGV.map((value, index) => {
      if (ARGV[index - 1] === "--speculation") return "draft-dspark";
      if (ARGV[index - 1] === "--draft-depth") return "3";
      return value;
    });
    const base = ["llama-server", "-m", "/models/target.gguf", "-ngl", "999"];
    const spec = [...base, "-md", "/models/dspark.gguf", "-ngld", "99", "--spec-type", "draft-dspark", "--spec-draft-n-max", "3"];
    const deps = (proc: string[], write = vi.fn(), stderr = vi.fn(), sameView = true) => ({
      sameFilesystemView: () => sameView,
      hashFile: async (path: string) => path.includes("dspark") ? "2".repeat(64) : path.includes("models") ? "a".repeat(64) : "c".repeat(64),
      readProcExe: () => "/opt/llama-server",
      readProcIdentity: () => "server-start-1",
      readProcArgs: () => Buffer.from([...proc, ""].join("\0")),
      kernel: () => "6.14.0", mesa: () => "25.2.0", rocm: () => null,
      write, stdout: vi.fn(), stderr,
    });
    expect(hashServerArgsInvariant(Buffer.from([...spec, ""].join("\0"))))
      .toBe(hashServerArgsInvariant(Buffer.from([...base, ""].join("\0"))));

    const write = vi.fn();
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"], deps(spec, write))).toBe(0);
    expect(write.mock.calls[0]![1] as string).toContain('"draftArtifactSha256": "' + "2".repeat(64));
    expect(write.mock.calls[0]![1] as string).toContain(`"draftSettingsSha256": "${hashDraftSettings([["-ngld", "99"]])}"`);
    // Alias spellings of a drafter setting canonicalize to the same settings digest.
    const aliasWrite = vi.fn();
    const aliased = spec.map((value) => value === "-ngld" ? "--gpu-layers-draft" : value);
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"], deps(aliased, aliasWrite))).toBe(0);
    expect(JSON.parse(aliasWrite.mock.calls[0]![1] as string).draftSettingsSha256).toBe(hashDraftSettings([["-ngld", "99"]]));

    expect(JSON.parse(write.mock.calls[0]![1] as string).speculationThresholdsSha256).toBe(hashDraftSettings([]));
    const thresholdWrite = vi.fn();
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"],
      deps([...spec, "--spec-draft-n-min", "3"], thresholdWrite))).toBe(0);
    expect(JSON.parse(thresholdWrite.mock.calls[0]![1] as string).speculationThresholdsSha256)
      .toBe(hashDraftSettings([["--spec-draft-n-min", "3"]]));

    // The process view or argv changing while hashes run must not publish mixed provenance.
    const changed = vi.fn();
    let views = 0;
    const racing = { ...deps(spec, vi.fn(), changed), sameFilesystemView: () => ++views === 1 };
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"], racing)).toBe(1);
    expect(changed).toHaveBeenCalledWith(expect.stringMatching(/changed during capture/));
    const respawned = vi.fn();
    let reads = 0;
    const swapped = { ...deps(spec, vi.fn(), respawned),
      readProcArgs: () => Buffer.from([...(++reads === 1 ? spec : [...spec, "--spec-draft-p-min", "0.9"]), ""].join("\0")) };
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"], swapped)).toBe(1);
    expect(respawned).toHaveBeenCalledWith(expect.stringMatching(/changed during capture/));

    // A replaced process (PID reuse, new exe or start time) with identical argv and view is refused.
    const replaced = vi.fn();
    let identities = 0;
    const reused = { ...deps(spec, vi.fn(), replaced), readProcIdentity: () => `start-${++identities}` };
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"], reused)).toBe(1);
    expect(replaced).toHaveBeenCalledWith(expect.stringMatching(/identity, argv or filesystem view changed/));

    const malformed = vi.fn();
    const badBytes = { ...deps(spec, vi.fn(), malformed),
      readProcArgs: () => Buffer.concat([Buffer.from([...spec, ""].join("\0")), Buffer.from([0x2f, 0xff, 0x00])]) };
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"], badBytes)).toBe(1);
    expect(malformed).toHaveBeenCalledWith(expect.stringMatching(/not valid UTF-8/));

    const otherView = vi.fn();
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark.gguf"], deps(spec, vi.fn(), otherView, false))).toBe(1);
    expect(otherView).toHaveBeenCalledWith(expect.stringMatching(/mount namespace/));

    const split = vi.fn();
    const splitSpec = spec.map((value) => value === "/models/dspark.gguf" ? "/models/dspark-00001-of-00002.gguf" : value);
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "/models/dspark-00001-of-00002.gguf"], deps(splitSpec, vi.fn(), split))).toBe(1);
    expect(split).toHaveBeenCalledWith(expect.stringMatching(/split GGUF/));

    const undeclared = vi.fn();
    expect(await runCaptureStrixProvenance(draftArgv, deps(spec, vi.fn(), undeclared))).toBe(1);
    expect(undeclared).toHaveBeenCalledWith(expect.stringMatching(/draft-artifact/));

    const directWithDrafter = vi.fn();
    expect(await runCaptureStrixProvenance(ARGV, deps([...base, "-md", "/models/dspark.gguf"], vi.fn(), directWithDrafter))).toBe(1);
    expect(directWithDrafter).toHaveBeenCalledWith(expect.stringMatching(/drafter without an enabled speculative arm/));

    const relative = vi.fn();
    const relativeSpec = spec.map((value) => value === "/models/dspark.gguf" ? "dspark.gguf" : value);
    expect(await runCaptureStrixProvenance([...draftArgv, "--draft-artifact", "dspark.gguf"], deps(relativeSpec, vi.fn(), relative))).toBe(1);
    expect(relative).toHaveBeenCalledWith(expect.stringMatching(/relative path/));

    expect(() => hashServerArgsInvariant(Buffer.from([...spec, "--model-draft", "/x.gguf", ""].join("\0"))))
      .toThrow(/duplicate speculation argument/);
  });

  it("binds loaded binary and mapped artifacts to dev:inode and rejects post-launch swaps (INFER-539)", async () => {
    const dev = 0x10302n;
    const { major, minor } = devToMajorMinor(dev);
    const hexDev = `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}`;
    const mapsOk = [
      `7f0000000000-7f0000100000 r--p 00000000 ${hexDev} 1001 /models/model.gguf`,
      `7f0000100000-7f0000200000 r--p 00000000 ${hexDev} 1002 /models/dspark.gguf`,
    ].join("\n");
    const mapsDeleted = [
      `7f0000000000-7f0000100000 r--p 00000000 ${hexDev} 1001 /models/model.gguf`,
      `7f0000100000-7f0000200000 r--p 00000000 ${hexDev} 1002 /models/dspark.gguf (deleted)`,
    ].join("\n");
    const mapsWrongIno = [
      `7f0000000000-7f0000100000 r--p 00000000 ${hexDev} 1001 /models/model.gguf`,
      `7f0000100000-7f0000200000 r--p 00000000 ${hexDev} 9999 /models/dspark.gguf`,
    ].join("\n");

    expect(parseProcMaps(mapsOk)).toHaveLength(2);
    expect(() => assertArtifactMapped(parseProcMaps(mapsOk), "/models/model.gguf", dev, 1001n, "model")).not.toThrow();
    expect(() => assertArtifactMapped(parseProcMaps(mapsDeleted), "/models/dspark.gguf", dev, 1002n, "draft")).toThrow(/deleted or replaced/);
    expect(() => assertArtifactMapped(parseProcMaps(mapsWrongIno), "/models/dspark.gguf", dev, 1002n, "draft")).toThrow(/different dev:inode/);
    expect(() => assertArtifactMapped(parseProcMaps(""), "/models/model.gguf", dev, 1001n, "model")).toThrow(/not mapped/);

    const draftArgv = ARGV.map((value, index) => {
      if (ARGV[index - 1] === "--speculation") return "draft-dspark";
      if (ARGV[index - 1] === "--draft-depth") return "3";
      return value;
    }).concat(["--draft-artifact", "/models/dspark.gguf"]);
    const procArgs = Buffer.from([
      "llama-server", "-m", "/models/model.gguf", "-ngl", "999",
      "-md", "/models/dspark.gguf", "-ngld", "99", "--spec-type", "draft-dspark", "--spec-draft-n-max", "3", "",
    ].join("\0"));
    const hashedPaths: string[] = [];
    const baseDeps = {
      sameFilesystemView: () => true,
      hashFile: async () => { throw new Error("should use hashFileWithIdentity"); },
      hashFileWithIdentity: async (path: string) => {
        hashedPaths.push(path);
        if (path === "/proc/123/exe") return { sha256: "c".repeat(64), dev, ino: 1000n };
        if (path === "/models/model.gguf") return { sha256: "a".repeat(64), dev, ino: 1001n };
        return { sha256: "2".repeat(64), dev, ino: 1002n };
      },
      readProcExe: () => "/opt/llama-server",
      readProcIdentity: () => "server-start-1",
      readProcArgs: () => procArgs,
      readProcMaps: () => mapsOk,
      kernel: () => "6.14.0",
      mesa: () => "25.2.0",
      rocm: () => null,
      write: vi.fn(),
      stdout: vi.fn(),
      stderr: vi.fn(),
    };
    expect(await runCaptureStrixProvenance(draftArgv, baseDeps)).toBe(0);
    expect(hashedPaths[0]).toBe("/proc/123/exe");

    // A deleted exe refuses immediately before hashing anything.
    const deletedExeErr = vi.fn();
    expect(await runCaptureStrixProvenance(draftArgv, {
      ...baseDeps,
      readProcExe: () => "/opt/llama-server (deleted)",
      stderr: deletedExeErr,
    })).toBe(1);
    expect(deletedExeErr).toHaveBeenCalledWith(expect.stringMatching(/binary was deleted or replaced/));

    // A swap after hashing (mapsBefore ok, mapsAfter deleted) refuses before writing provenance.
    let mapReads = 0;
    const swapWrite = vi.fn();
    const swapErr = vi.fn();
    expect(await runCaptureStrixProvenance(draftArgv, {
      ...baseDeps,
      readProcMaps: () => (++mapReads === 1 ? mapsOk : mapsDeleted),
      write: swapWrite,
      stderr: swapErr,
    })).toBe(1);
    expect(swapWrite).not.toHaveBeenCalled();
    expect(swapErr).toHaveBeenCalledWith(expect.stringMatching(/deleted or replaced/));

    // P2-2 (INFER-539): devToMajorMinor must mask high bits so major >= 4096 never leaks into minor.
    const bigMajor = 0x1234n;
    const bigMinor = 0x56789n;
    const bigDev = ((bigMajor & 0xfffn) << 8n)
      | ((bigMajor & 0xfffff000n) << 32n)
      | (bigMinor & 0xffn)
      | ((bigMinor & 0xffffff00n) << 12n);
    expect(devToMajorMinor(bigDev)).toEqual({ major: bigMajor, minor: bigMinor });

    // P1-2 (INFER-539): --no-mmap refuses /proc/<pid>/maps binding with a clear error.
    const noMmapErr = vi.fn();
    expect(await runCaptureStrixProvenance(draftArgv, {
      ...baseDeps,
      readProcArgs: () => Buffer.from([
        "llama-server", "--no-mmap", "-m", "/models/model.gguf", "-ngl", "999",
        "-md", "/models/dspark.gguf", "-ngld", "99", "--spec-type", "draft-dspark", "--spec-draft-n-max", "3", "",
      ].join("\0")),
      stderr: noMmapErr,
    })).toBe(1);
    expect(noMmapErr).toHaveBeenCalledWith(expect.stringMatching(/unavailable when the server runs with --no-mmap/));
  });
});
