import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runCapabilityProbes, targetsLiveBackend, validateSystemOneWarmupResponse } from "../scripts/promote-manual.js";
import {
  PROMOTION_DEFAULTS,
  PromotionRolledBackError,
  applyManualPromotion,
  applyManualRemoval,
  applyManualResidents,
  applyResidentChange,
  removeEntryBlocks,
  residentSetsIn,
  existingKeys,
  ggufShards,
  modelsIsLastTopLevel,
  parseManualSpec,
  recoverInterruptedPromotion,
  renderManualEntry,
  validateChatWarmupResponse,
  replaceEntryBlock,
  engineCapabilityProbes,
  manualWarmupRequest,
  type GufoServingSpec,
  type ManualPromotionDeps,
  type ManualServingSpec,
} from "../src/homeserver/manual-promotion.js";

const FULL_SPEC_TEXT = [
  "key: manual-35b",
  "gguf: /m/manual-35b.Q4_K_M.gguf",
  "runtime_bin: /r/9b05354ec/bin/llama-server",
  "ctx: 65536",
  "ngl: 999",
  "ubatch: 512",
  "np: 1",
  "jinja: true",
  "fa: on",
  "cache_ram_mib: 2048",
  "ctk: q8_0",
  "ctv: q8_0",
  "mmproj: /m/mmproj-BF16.gguf",
  "image_min_tokens: 1024",
  "spec_type: draft-mtp",
  "spec_draft_n_max: 2",
  "reasoning_format: auto",
  "reasoning: auto",
  "ttl: 1800",
].join("\n");

const NATIVE_SPEC_TEXT = [
  "key: bespoke-nimble-9b",
  "api: systemone",
  "runtime_kind: native",
  "runtime_bin: /r/nimble/bin/python",
  "server_script: /r/source/scripts/systemone-native-server.py",
  "checkpoint: /m/Bespoke-Nimble-9B",
  "ttl: 1800",
].join("\n");

const NIMBLE_LLAMA_SPEC_TEXT = `${NATIVE_SPEC_TEXT.replace("systemone-native-server.py", "systemone-nimble-llama.py")}
llama_server: /r/llama/bin/llama-server
gguf: /m/Nimble-Q8_0.gguf`;

const EXPECTED_ENTRY = [
  '  "manual-35b":',
  "    cmd: |",
  "      /r/9b05354ec/bin/llama-server",
  "      --host 127.0.0.1 --port ${PORT}",
  "      -m /m/manual-35b.Q4_K_M.gguf",
  "      --alias manual-35b",
  "      -mm /m/mmproj-BF16.gguf",
  "      --image-min-tokens 1024",
  "      -ngl 999 -ub 512 -c 65536 -np 1 --jinja -fa on",
  "      --spec-type draft-mtp --spec-draft-n-max 2",
  "      --reasoning-format auto --reasoning auto",
  "      --cache-ram 2048 -ctk q8_0 -ctv q8_0",
  "    ttl: 1800",
  "",
].join("\n");

const BASE_CONFIG = [
  "health: ok",
  "models:",
  '  "qwen38-27b":',
  "    cmd: |",
  "      /bin/llama-server",
  "    ttl: 1800",
  "",
].join("\n");

describe("manual-promotion spec contract (#217)", () => {
  it("renders the pinned native decision adapter without shell metacharacters", () => {
    const spec = parseManualSpec(NATIVE_SPEC_TEXT);
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/systemone");
    expect(renderManualEntry(spec)).toContain(
      "/r/nimble/bin/python /r/source/scripts/systemone-native-server.py --model bespoke-nimble-9b --checkpoint /m/Bespoke-Nimble-9B --port ${PORT}",
    );
    expect(renderManualEntry(spec)).toContain("checkEndpoint: /health");
    expect(() => parseManualSpec(NATIVE_SPEC_TEXT.replace(
      "/m/Bespoke-Nimble-9B", "/m/model;touch /tmp/unsafe",
    ))).toThrow(/unsupported|absolute path/);
  });
  describe("Nimble on llama.cpp (INFER-731)", () => {
    it("has a reviewable spec for the same key", () => {
      const spec = parseManualSpec(readFileSync(new URL("../deploy/specs/bespoke-nimble-9b-llama.yaml", import.meta.url), "utf8"));
      expect(spec).toMatchObject({ key: "bespoke-nimble-9b", api: "systemone", llama: { gguf: expect.stringContaining("Q8_0") } });
    });

    it("adds the runtime and weights to the adapter command", () => {
      expect(renderManualEntry(parseManualSpec(NIMBLE_LLAMA_SPEC_TEXT))).toContain([
        "      /r/nimble/bin/python /r/source/scripts/systemone-nimble-llama.py --model bespoke-nimble-9b --checkpoint /m/Bespoke-Nimble-9B --port ${PORT}",
        "      --llama-server /r/llama/bin/llama-server --gguf /m/Nimble-Q8_0.gguf",
        "    checkEndpoint: /health",
      ].join("\n"));
      expect(renderManualEntry(parseManualSpec(NATIVE_SPEC_TEXT))).not.toContain("--gguf");
    });

    it.each([
      ["one field alone", NIMBLE_LLAMA_SPEC_TEXT.replace(/\ngguf: .*/, ""), /must be set together/],
      ["the PyTorch script", NIMBLE_LLAMA_SPEC_TEXT.replace("systemone-nimble-llama.py", "systemone-native-server.py"), /belong to systemone-nimble-llama/],
      ["the llama.cpp script without weights", NATIVE_SPEC_TEXT.replace("systemone-native-server.py", "systemone-nimble-llama.py"), /needs both/],
      ["another model", NIMBLE_LLAMA_SPEC_TEXT.replace("bespoke-nimble-9b", "pplx-decider-v1-27b"), /only bespoke-nimble-9b/],
      ["shell characters", NIMBLE_LLAMA_SPEC_TEXT.replace("/m/Nimble-Q8_0.gguf", "/m/x;touch /tmp/unsafe"), /unsupported|absolute path/],
    ])("refuses %s", (_name, text, message) => {
      expect(() => parseManualSpec(text)).toThrow(message);
    });
  });
  it("parses a full reviewed spec", () => {
    expect(parseManualSpec(FULL_SPEC_TEXT)).toEqual({
      key: "manual-35b",
      api: "chat",
      gguf: "/m/manual-35b.Q4_K_M.gguf",
      runtimeBin: "/r/9b05354ec/bin/llama-server",
      ctx: 65536,
      batch: null,
      ngl: 999,
      ubatch: 512,
      np: 1,
      jinja: true,
      fa: "on",
      cacheRamMib: 2048,
      ctk: "q8_0",
      ctv: "q8_0",
      mmproj: "/m/mmproj-BF16.gguf",
      imageMinTokens: 1024,
      lora: null,
      specType: "draft-mtp",
      specDraftNMax: 2,
      draftModel: null,
      ngld: null,
      reasoningFormat: "auto",
      reasoning: "auto",
      ttl: 1800,
    });
  });

  it("serves the roster key as the backend model identity (--alias)", () => {
    const spec = parseManualSpec(FULL_SPEC_TEXT);
    const entry = renderManualEntry(spec);
    expect(entry).toContain(`      -m ${spec.gguf}\n      --alias ${spec.key}\n`);
  });

  it("parses and renders an optional LoRA adapter next to the model artifacts", () => {
    const spec = parseManualSpec(`${FULL_SPEC_TEXT}\nlora: /m/lora/pi-lora-F16.gguf`);
    expect(spec).toMatchObject({ lora: "/m/lora/pi-lora-F16.gguf" });
    const entry = renderManualEntry(spec);
    expect(entry).toContain(
      "      --image-min-tokens 1024\n      --lora /m/lora/pi-lora-F16.gguf\n      -ngl 999",
    );
    expect(renderManualEntry(parseManualSpec(FULL_SPEC_TEXT))).not.toContain("--lora");
  });

  it("rejects a LoRA path that is relative, traverses, or carries shell metacharacters", () => {
    for (const bad of ["m/lora.gguf", "/m/../lora.gguf", "/m/lora.gguf;touch /tmp/x", "/m/lora file.gguf"]) {
      expect(() => parseManualSpec(`${FULL_SPEC_TEXT}\nlora: ${bad}`)).toThrow(/lora/);
    }
    expect(() => parseManualSpec(`${FULL_SPEC_TEXT}\nlora: /a.gguf\nlora: /b.gguf`))
      .toThrow(/duplicate spec field 'lora'/);
  });

  it("does not accept LoRA on a native runtime spec", () => {
    expect(() => parseManualSpec(`${NATIVE_SPEC_TEXT}\nlora: /m/lora.gguf`))
      .toThrow(/not supported by a native runtime/);
  });

  it("accepts a minimal text-only spec with optionals absent", () => {
    const spec = parseManualSpec(
      [
        "key: tiny-1b",
        "gguf: /m/tiny.gguf",
        "runtime_bin: /r/bin/llama-server",
        "ctx: 8192",
        "ngl: 0",
        "ubatch: 512",
        "fa: off",
        "cache_ram_mib: 512",
        "ctk: f16",
        "ctv: f16",
        "ttl: 900",
      ].join("\n"),
    );
    expect(spec).toMatchObject({
      np: null,
      jinja: true,
      mmproj: null,
      imageMinTokens: null,
      specType: null,
      specDraftNMax: null,
      reasoningFormat: null,
      reasoning: null,
    });
    expect(renderManualEntry(spec)).toContain("-ngl 0 -ub 512 -c 8192 --jinja -fa off");
    expect(renderManualEntry(spec)).not.toContain("-mm ");
    expect(renderManualEntry(spec)).not.toContain("--spec-type");
  });

  it("records the System One API for a decision-model warm-up", () => {
    const spec = parseManualSpec(FULL_SPEC_TEXT.replace("key: manual-35b", "key: clef-flash\napi: systemone"));
    expect(spec.api).toBe("systemone");
    expect(renderManualEntry(spec)).toContain('"clef-flash"');
    expect(manualWarmupRequest(spec, "clef-flash")).toEqual({
      path: "/v1/systemone",
      body: { model: "clef-flash", state: "Hello", questions: {
        greeting: { type: "noul", instructions: "Is this a greeting?" },
      } },
    });
    expect(manualWarmupRequest(parseManualSpec(FULL_SPEC_TEXT), "manual-35b").path)
      .toBe("/v1/chat/completions");
  });

  it("keeps the pre-release Qwen 4 27B placeholder on the reviewed qwen38-27b serving shape", () => {
    const fixture = readFileSync(new URL("../deploy/specs/qwen4-27b.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      key: "qwen4-27b",
      api: "chat",
      ctx: 65536,
      ubatch: 512,
      np: 1,
      ctk: "q8_0",
      ctv: "q8_0",
      cacheRamMib: 2048,
      imageMinTokens: 1024,
      specType: "draft-mtp",
      specDraftNMax: 2,
    });
    // Placeholder paths must never be mistaken for applied operator paths.
    expect(renderManualEntry(spec)).toContain("/operator-resolve/");
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/chat/completions");
  });

  it("plans LFM3-1.7B on the existing 74e7f446 runtime: Q8_0, text only, 256K, f16 KV, no reasoning flags", () => {
    const fixture = readFileSync(new URL("../deploy/specs/lfm3-1.7b.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      key: "lfm3-1.7b",
      api: "chat",
      gguf: "/operator-resolve/models/lfm3-1.7b/LFM3-1.7B-Q8_0.gguf",
      mmproj: null,
      runtimeBin: "/operator-resolve/llama-runtime/releases/74e7f44650e264c311e777cd894e24f9847dc050/bin/llama-server",
      ctx: 262144,
      np: 1,
      ctk: "f16",
      ctv: "f16",
      reasoningFormat: null,
      reasoning: null,
      specType: null,
      lora: null,
    });
    const entry = renderManualEntry(spec);
    expect(entry).toContain("      --alias lfm3-1.7b\n");
    expect(entry).toContain(" -c 262144 -np 1 ");
    expect(entry).not.toMatch(/--mmproj|--spec-|-md |--draft|--reasoning/);
    expect(entry).toContain("/operator-resolve/");
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/chat/completions");
  });

  it("serves Qwen4-35B-A3B as measured: Q4_K_M + BF16 projector, 256K across 2 slots (128K each), Q8 KV, no draft (INFER-645)", () => {
    const fixture = readFileSync(new URL("../deploy/specs/qwen4-35b-a3b.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      key: "qwen4-35b-a3b",
      api: "chat",
      gguf: "/operator-resolve/models/qwen4-35b-a3b/Qwen4-35B-A3B-Q4_K_M.gguf",
      mmproj: "/operator-resolve/models/qwen4-35b-a3b/mmproj-Qwen4-35B-A3B-BF16.gguf",
      runtimeBin: "/operator-resolve/llama-runtime/releases/74e7f44650e264c311e777cd894e24f9847dc050/bin/llama-server",
      ctx: 262144,
      np: 2,
      ctk: "q8_0",
      ctv: "q8_0",
      specType: null,
      specDraftNMax: null,
      lora: null,
    });
    const entry = renderManualEntry(spec);
    expect(entry).toContain("      --alias qwen4-35b-a3b\n");
    expect(entry).toContain(" -c 262144 -np 2 ");
    expect(entry).not.toMatch(/--spec-|-md |--draft/);
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/chat/completions");
  });

  it("serves Muse Glimmer 1.5 INT4-Q4_K with Q8_0 mmproj and DFlash draft on 055a5ff6: 128K, one slot (INFER-647, INFER-744)", () => {
    const fixture = readFileSync(new URL("../deploy/specs/muse-glimmer-1.5-30b.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      key: "muse-glimmer-1.5-30b",
      api: "chat",
      gguf: "/operator-resolve/models/muse-glimmer-1.5-30b/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
      mmproj: "/operator-resolve/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      runtimeBin: "/operator-resolve/llama-runtime/releases/055a5ff6dc75d2d1bd8b98ea808ee3dac367a904/bin/llama-server",
      ctx: 131072,
      np: 1,
      specType: "draft-dflash",
      specDraftNMax: 6,
      draftModel: "/operator-resolve/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
      ngld: 999,
    });
    const entry = renderManualEntry(spec);
    expect(entry).toContain("      --alias muse-glimmer-1.5-30b\n");
    expect(entry).toContain("      -mm /operator-resolve/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf\n");
    expect(entry).toContain(" -c 131072 -np 1 ");
    expect(entry).toContain("      --spec-type draft-dflash --spec-draft-n-max 6 -md /operator-resolve/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf -ngld 999\n");
  });

  it("serves Muse Glimmer 1.5 Thinkingless Q4_K_M side-by-side with shared Q8_0 mmproj and DFlash draft on 055a5ff6 (INFER-768)", () => {
    const fixture = readFileSync(new URL("../deploy/specs/muse-glimmer-1.5-30b-thinkingless.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      key: "muse-glimmer-1.5-30b-thinkingless",
      api: "chat",
      gguf: "/operator-resolve/models/muse-glimmer-1.5-30b-thinkingless/Muse-Glimmer-1.5-30B-Thinkingless-Q4_K_M.gguf",
      mmproj: "/operator-resolve/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf",
      runtimeBin: "/operator-resolve/llama-runtime/releases/055a5ff6dc75d2d1bd8b98ea808ee3dac367a904/bin/llama-server",
      ctx: 131072,
      ngl: 999,
      ubatch: 512,
      np: 1,
      jinja: true,
      fa: "on",
      specType: "draft-dflash",
      specDraftNMax: 6,
      draftModel: "/operator-resolve/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
      ngld: 999,
      cacheRamMib: 16384,
      ctk: "f16",
      ctv: "f16",
      ttl: 1800,
    });
    const entry = renderManualEntry(spec);
    expect(entry).toContain("      -m /operator-resolve/models/muse-glimmer-1.5-30b-thinkingless/Muse-Glimmer-1.5-30B-Thinkingless-Q4_K_M.gguf\n");
    expect(entry).toContain("      --alias muse-glimmer-1.5-30b-thinkingless\n");
    expect(entry).toContain("      -mm /operator-resolve/models/muse-glimmer-1.5-30b/mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf\n");
    expect(entry).toContain("      -ngl 999 -ub 512 -c 131072 -np 1 --jinja -fa on\n");
    expect(entry).toContain("      --spec-type draft-dflash --spec-draft-n-max 6 -md /operator-resolve/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf -ngld 999\n");
    expect(entry).toContain("      --cache-ram 16384 -ctk f16 -ctv f16\n");
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/chat/completions");
  });

  it("serves NemoChonk Nano 95B-A7B MXFP4 on 87a9305f: 128K, F16 KV, text-only, no MTP (INFER-637)", () => {
    const fixture = readFileSync(new URL("../deploy/specs/nemochonk-nano-95b-a7b.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      key: "nemochonk-nano-95b-a7b",
      api: "chat",
      gguf: "/operator-resolve/models/nemochonk-nano-95b-a7b/nemochonk-nano-95b-a7b-mxfp4-mtp.gguf",
      mmproj: null,
      runtimeBin: "/operator-resolve/llama-runtime/releases/87a9305f08205364d0b1c3fcee77ef72f6477501/bin/llama-server",
      ctx: 131072,
      np: 1,
      ctk: "f16",
      ctv: "f16",
      cacheRamMib: 2048,
      specType: null,
      specDraftNMax: null,
    });
    const entry = renderManualEntry(spec);
    expect(entry).toContain("      --alias nemochonk-nano-95b-a7b\n");
    expect(entry).toContain(" -c 131072 -np 1 ");
    expect(entry).toContain("-ctk f16 -ctv f16");
    expect(entry).toContain("--cache-ram 2048");
    expect(entry).not.toContain(" -mm ");
    expect(entry).not.toMatch(/--spec-|-md |--draft/);
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/chat/completions");
  });

  it("keeps the Inkling 2 Mini llama.cpp contract as the INFER-545 rollback spec", () => {
    const fixture = readFileSync(new URL("../deploy/specs/inkling-2-mini-llama.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      key: "inkling-2-mini",
      api: "chat",
      ctx: 65536,
      np: 1,
      ctk: "q8_0",
      ctv: "q8_0",
      mmproj: "/operator-resolve/models/inkling-2-mini/mmproj-Inkling-2-Mini-BF16.gguf",
      specType: null,
      lora: null,
    });
    const entry = renderManualEntry(spec);
    expect(entry).toContain("/releases/29b52d398b294509746ec0a3f28948a3107c0213/bin/llama-server");
    expect(entry).toContain("--alias inkling-2-mini");
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/chat/completions");
  });

  it("serves Inkling 2 Mini on Gufo + DSpark through the reviewed launcher (INFER-545)", () => {
    const fixture = readFileSync(new URL("../deploy/specs/inkling-2-mini.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec).toMatchObject({
      runtimeKind: "gufo",
      key: "inkling-2-mini",
      api: "chat",
      ctx: 65536,
      sessions: 4,
      speculative: "dspark",
    });
    expect(renderManualEntry(spec)).toBe(
      [
        '  "inkling-2-mini":',
        "    cmd: |",
        "      /opt/gille-inference/gufo/0.38.1-5a8127b92935/bin/gufo-server.sh --port ${PORT}",
        "      --model /operator-resolve/models/inkling-2-mini-unsloth/Inkling-2-Mini-UD-Q4_K_XL.gguf --served-model-name inkling-2-mini",
        "      --context 65536 --sessions 4",
        "      --mmproj /operator-resolve/models/inkling-2-mini-unsloth/mmproj-BF16.gguf",
        "      --speculative dspark --dspark-model /operator-resolve/models/inkling-2-mini-unsloth/dspark-Inkling-2-Mini-Q8_0.gguf",
        "      --cache-ram-bytes 2147483648",
        "    checkEndpoint: /ready",
        "    ttl: 1800",
        "",
      ].join("\n"),
    );
    expect(manualWarmupRequest(spec, spec.key).path).toBe("/v1/chat/completions");
  });

  it("serves NemoChonk on Gufo + MTP with the measured settings (INFER-730)", () => {
    const spec = parseManualSpec(readFileSync(new URL("../deploy/specs/nemochonk-nano-95b-a7b-gufo.yaml", import.meta.url), "utf8"));
    const dir = "/operator-resolve/models/nemochonk-nano-95b-a7b-ud-q4-k-xl";
    expect(renderManualEntry(spec)).toBe(
      [
        '  "nemochonk-nano-95b-a7b-gufo":',
        "    cmd: |",
        "      /opt/gille-inference/gufo/0.45.0-1a01863b63d4/bin/gufo-server.sh --port ${PORT}",
        `      --model ${dir}/UD-Q4_K_XL/NemoChonk-Nano-95B-A7B-Preview-UD-Q4_K_XL-00001-of-00002.gguf --served-model-name nemochonk-nano-95b-a7b-gufo`,
        "      --context 131072 --sessions 4",
        `      --mmproj ${dir}/mmproj-BF16.gguf`,
        `      --speculative mtp --mtp-model ${dir}/mtp-NemoChonk-Nano-95B-A7B-Preview-Q8_0.gguf`,
        "      --cache-ram-bytes 8589934592",
        "    checkEndpoint: /ready",
        "    ttl: 1800",
        "",
      ].join("\n"),
    );
    expect(engineCapabilityProbes(spec).map((p) => p.name)).toEqual(["tool call", "image"]);
  });

  it("lists every shard of a split GGUF", () => {
    expect(ggufShards("/m/a.gguf")).toEqual(["/m/a.gguf"]);
    expect(ggufShards("/m/a-00001-of-00003.gguf")).toEqual(["/m/a-00001-of-00003.gguf", "/m/a-00002-of-00003.gguf", "/m/a-00003-of-00003.gguf"]);
  });

  it("rejects inconsistent or unsafe gufo specs", () => {
    const base = [
      "key: g",
      "runtime_kind: gufo",
      "runtime_bin: /r/bin/gufo-server.sh",
      "gguf: /m/g.gguf",
      "ctx: 65536",
      "sessions: 1",
      "cache_ram_mib: 0",
      "ttl: 600",
    ];
    expect(() => parseManualSpec([...base, "speculative: dspark"].join("\n"))).toThrow(/draft_model/);
    expect(() => parseManualSpec([...base, "speculative: off", "draft_model: /m/d.gguf"].join("\n"))).toThrow(/draft_model/);
    expect(() => parseManualSpec([...base, "speculative: mtp"].join("\n"))).toThrow(/draft_model/);
    expect(() => parseManualSpec([...base, "speculative: eagle", "draft_model: /m/d.gguf"].join("\n"))).toThrow(/speculative/);
    expect(() => parseManualSpec([...base, "speculative: off", "ctk: q8_0"].join("\n"))).toThrow(/not supported by the gufo/);
    expect(() => parseManualSpec([...base, "speculative: off", "api: systemone"].join("\n"))).toThrow(/chat API/);
    expect(() =>
      parseManualSpec(base.map((l) => (l.startsWith("gguf") ? "gguf: /m/a b.gguf" : l)).concat("speculative: off").join("\n")),
    ).toThrow(/command characters/);
    expect(() =>
      parseManualSpec(base.filter((l) => !l.startsWith("cache_ram")).concat("speculative: off").join("\n")),
    ).toThrow(/cache_ram_mib/);
    expect(() => parseManualSpec(`${FULL_SPEC_TEXT}\nsessions: 4`)).toThrow(/not supported by the llama.cpp runtime/);
    expect(() => parseManualSpec(`${FULL_SPEC_TEXT.split("\n").filter((l) => !l.startsWith("spec_")).join("\n")}\ndraft_model: /m/d.gguf`)).toThrow(/requires 'spec_type'/);
    expect(() => parseManualSpec(`${FULL_SPEC_TEXT}\nngld: 999`)).toThrow(/requires 'draft_model'/);
    expect(() => parseManualSpec(`${FULL_SPEC_TEXT}\ndraft_model: /m/d;bad.gguf`)).toThrow(/unsupported command characters/);
    expect(() => parseManualSpec(`${FULL_SPEC_TEXT}\ndraft_model: /m/d.gguf\nngld: 1000`)).toThrow(/0\.\.999/);
    const dflash = parseManualSpec(readFileSync(new URL("../deploy/specs/muse-glimmer-1.5-30b.yaml", import.meta.url), "utf8"));
    expect(dflash).toMatchObject({
      key: "muse-glimmer-1.5-30b",
      specType: "draft-dflash",
      specDraftNMax: 6,
      draftModel: "/operator-resolve/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
      ngld: 999,
    });
    expect(renderManualEntry(dflash)).toContain(
      "      --spec-type draft-dflash --spec-draft-n-max 6 -md /operator-resolve/models/staging/infer-647-glimmer15-int4/dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf -ngld 999\n",
    );
    const minimal = parseManualSpec([...base, "speculative: off"].join("\n"));
    expect(renderManualEntry(minimal)).toContain("      --speculative off\n");
    expect(renderManualEntry(minimal)).not.toContain("--mmproj");
  });

  it("keeps the pi-adapted Qwen3.8 evaluation placeholder text-only, thinking-off and LoRA-bound", () => {
    const fixture = readFileSync(new URL("../deploy/specs/qwen38-27b-pi.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);
    expect(spec.key).toBe("qwen38-27b-pi");
    expect(spec).toMatchObject({
      api: "chat",
      ctx: 65536,
      np: 1,
      mmproj: null,
      reasoning: "off",
      lora: "/operator-resolve/models/qwen38-27b/lora/Qwen3.8-27B-pi-lora-F16.gguf",
    });
    const entry = renderManualEntry(spec);
    expect(entry).toContain("--lora /operator-resolve/");
    expect(entry).not.toContain("-mm ");
  });

  it("keeps the public Clef fixture on the typed System One serving path", () => {
    const fixture = readFileSync(new URL("../deploy/specs/clef-flash.yaml", import.meta.url), "utf8");
    const spec = parseManualSpec(fixture);

    expect(spec).toMatchObject({
      key: "clef-flash",
      api: "systemone",
      ctx: 8192,
      batch: 8192,
      ubatch: 8192,
      ctk: "f16",
      ctv: "f16",
      ttl: 1800,
    });

    const warmup = manualWarmupRequest(spec, spec.key);
    expect(warmup).toMatchObject({
      path: "/v1/systemone",
      body: {
        model: "clef-flash",
        questions: { greeting: { type: "noul" } },
      },
    });
    expect(renderManualEntry(spec)).toContain("-b 8192 -ub 8192 -c 8192");
  });

  it("keeps batch optional for existing specs and preserves their exact rendering", () => {
    const spec = parseManualSpec(FULL_SPEC_TEXT);

    expect(spec.batch).toBeNull();
    expect(renderManualEntry(spec)).toBe(EXPECTED_ENTRY);
  });

  it.each([
    ["zero", "0"],
    ["negative", "-1"],
    ["fractional", "1.5"],
    ["above the context bound", "1048577"],
  ])("rejects an invalid explicit batch (%s)", (_label, value) => {
    expect(() => parseManualSpec(`${FULL_SPEC_TEXT}\nbatch: ${value}`)).toThrow(
      /^\[manual-promotion\] spec field 'batch'/,
    );
  });

  it.each([
    ["unknown field", `${FULL_SPEC_TEXT}\n Englisch: yes`],
    ["duplicate field", `${FULL_SPEC_TEXT}\nttl: 900`],
    ["missing required", "key: x"],
    ["unparseable line", "just some words"],
    ["bad key charset", FULL_SPEC_TEXT.replace("key: manual-35b", "key: ornith;rm")],
    ["relative gguf", FULL_SPEC_TEXT.replace("gguf: /m/", "gguf: m/")],
    ["traversal gguf", FULL_SPEC_TEXT.replace("gguf: /m/", "gguf: /m/../")],
    ["bad fa", FULL_SPEC_TEXT.replace("fa: on", "fa: sometimes")],
    ["spec_type without draft max", FULL_SPEC_TEXT.replace("spec_draft_n_max: 2\n", "")],
    ["reasoning without format", FULL_SPEC_TEXT.replace("reasoning_format: auto\n", "")],
    ["out-of-range ctx", FULL_SPEC_TEXT.replace("ctx: 65536", "ctx: 16")],
    ["bad kv quant", FULL_SPEC_TEXT.replace("ctk: q8_0", "ctk: mxfp4")],
  ])("rejects a spec with %s", (_label, text) => {
    expect(() => parseManualSpec(text)).toThrow(/manual-promotion/);
  });

  it("renders the exact house-format entry block", () => {
    expect(renderManualEntry(parseManualSpec(FULL_SPEC_TEXT))).toBe(EXPECTED_ENTRY);
  });

  it("accepts dots in model keys", () => {
    const spec = parseManualSpec(FULL_SPEC_TEXT.replace("key: manual-35b", "key: " + "dotted.1-5b"));
    expect(spec.key).toBe("dotted.1-5b");
  });

  it("pins corrected box-layout defaults with no stale /srv family paths", () => {
    expect(PROMOTION_DEFAULTS).toEqual({
      configPath: "/etc/gille-inference/llama-swap/config.yaml",
      llamaswapUrl: "http://127.0.0.1:8091",
      maxServed: 12,
      restartCommand: "sudo systemctl restart llama-swap",
    });
    expect(JSON.stringify(PROMOTION_DEFAULTS)).not.toContain("/srv/");
    expect(JSON.stringify(PROMOTION_DEFAULTS)).not.toContain("/etc/llama-swap");
    expect(JSON.stringify(PROMOTION_DEFAULTS)).not.toContain("/opt/llama.cpp");
  });
});

describe("manual-promotion structural guards (#217)", () => {
  it("reads served keys from config text", () => {
    expect(existingKeys(BASE_CONFIG)).toEqual(new Set(["qwen38-27b"]));
  });

  it("accepts appends only when models: is the last top-level key", () => {
    expect(modelsIsLastTopLevel(BASE_CONFIG)).toBe(true);
    expect(modelsIsLastTopLevel(`${BASE_CONFIG}aliases:\n  x: y\n`)).toBe(false);
    expect(modelsIsLastTopLevel("health: ok\n")).toBe(false);
  });
});

describe("manual-promotion transaction (#217)", () => {
  interface Harness {
    deps: ManualPromotionDeps;
    calls: { backups: string[]; applies: string[]; restores: string[]; commands: string[][] };
    live: { text: string };
  }

  function harness(
    configText: string,
    options: {
      files?: Set<string>;
      listed?: string[];
      restartCode?: number;
      restartCodes?: number[];
      corruptReadback?: boolean;
    } = {},
  ): Harness {
    const files = options.files ?? new Set(["/m/manual-35b.Q4_K_M.gguf", "/m/mmproj-BF16.gguf"]);
    const backups = new Map<string, string>();
    const calls = { backups: [] as string[], applies: [] as string[], restores: [] as string[], commands: [] as string[][] };
    const live = { text: configText };
    const deps: ManualPromotionDeps = {
      readConfig: () => live.text,
      fileExists: (path) => files.has(path),
      writeBackup: async (id, content) => {
        calls.backups.push(id);
        backups.set(id, content);
      },
      applyConfig: async (content) => {
        calls.applies.push(content);
        live.text = content;
      },
      readBackConfig: () => (options.corruptReadback ? `${live.text}#corrupt` : live.text),
      restoreBackup: async (id) => {
        calls.restores.push(id);
        live.text = backups.get(id) as string;
      },
      runCommand: async (argv) => {
        calls.commands.push(argv);
        const code = options.restartCodes?.length
          ? (options.restartCodes.shift() as number)
          : (options.restartCode ?? 0);
        return { code, stdout: "", stderr: "" };
      },
      modelsListed: async () => options.listed ?? ["manual-35b"],
      warmupModel: async () => {},
      sleep: async () => {},
      now: () => new Date("2026-09-11T00:00:00.000Z"),
    };
    return { deps, calls, live };
  }

  function spec(): ManualServingSpec {
    return parseManualSpec(FULL_SPEC_TEXT);
  }

  it("promotes exactly one entry with backup, verify, restart, and health check", async () => {
    const { deps, calls, live } = harness(BASE_CONFIG);
    const result = await applyManualPromotion(spec(), deps);
    expect(result).toMatchObject({ key: "manual-35b", restored: false });
    expect(calls.backups).toHaveLength(1);
    expect(calls.applies).toHaveLength(1);
    expect(calls.restores).toHaveLength(0);
    expect(calls.commands).toEqual([["sudo", "systemctl", "restart", "llama-swap"]]);
    expect(live.text).toBe(`${BASE_CONFIG}${EXPECTED_ENTRY}`);
  });

  it("refuses an existing key before any backup", async () => {
    const { deps, calls } = harness(BASE_CONFIG);
    await expect(
      applyManualPromotion({ ...spec(), key: "qwen38-27b" }, deps),
    ).rejects.toThrow(/additive only/);
    expect(calls.backups).toHaveLength(0);
    expect(calls.commands).toHaveLength(0);
  });

  describe("replace mode (INFER-545)", () => {
    const TWO_ENTRY_CONFIG = [
      "health: ok",
      "models:",
      '  "manual-35b":',
      "    cmd: |",
      "      /old/llama-server",
      "      --alias manual-35b",
      "    ttl: 600",
      "",
      '  "qwen38-27b":',
      "    cmd: |",
      "      /bin/llama-server",
      "    ttl: 1800",
      "",
    ].join("\n");

    it("swaps exactly the named entry and leaves every other byte unchanged", async () => {
      const { deps, calls, live } = harness(TWO_ENTRY_CONFIG);
      const result = await applyManualPromotion(spec(), { ...deps, maxServed: 1 }, { replace: true });
      expect(result.restored).toBe(false);
      expect(calls.backups).toHaveLength(1);
      expect(live.text).toBe(
        ["health: ok", "models:", EXPECTED_ENTRY.slice(0, -1), "", '  "qwen38-27b":', "    cmd: |",
          "      /bin/llama-server", "    ttl: 1800", ""].join("\n"),
      );
      expect(existingKeys(live.text)).toEqual(new Set(["manual-35b", "qwen38-27b"]));
    });

    it("replaces the last entry up to EOF", () => {
      const replaced = replaceEntryBlock(BASE_CONFIG, "qwen38-27b", '  "qwen38-27b":\n    cmd: |\n      /new\n    ttl: 5\n');
      expect(replaced).toBe('health: ok\nmodels:\n  "qwen38-27b":\n    cmd: |\n      /new\n    ttl: 5\n');
    });

    it("refuses to replace a missing entry before any backup", async () => {
      const { deps, calls } = harness(BASE_CONFIG);
      await expect(applyManualPromotion(spec(), deps, { replace: true })).rejects.toThrow(/exactly one entry/);
      expect(calls.backups).toHaveLength(0);
    });

    it("restores the prior bytes when the replacement never becomes healthy", async () => {
      const { deps, calls, live } = harness(TWO_ENTRY_CONFIG, { listed: ["qwen38-27b"] });
      await expect(
        applyManualPromotion(spec(), { ...deps, listTimeoutMs: 0 }, { replace: true }),
      ).rejects.toThrow(/restored backup/);
      expect(calls.restores).toHaveLength(1);
      expect(live.text).toBe(TWO_ENTRY_CONFIG);
    });

    it("never swallows siblings in other key styles or with comments", () => {
      const text = [
        "models:",
        '  "a": # first',
        "    cmd: |",
        "      /a",
        "",
        "  # comment about b",
        "  b:",
        "    cmd: /b",
        "  'c':",
        "    cmd: /c",
        "groups:",
        "  g:",
        "    members: [x]",
        "",
      ].join("\n");
      const out = replaceEntryBlock(text, "a", '  "a":\n    cmd: /new\n');
      expect(out).toBe(text.replace('  "a": # first\n    cmd: |\n      /a', '  "a":\n    cmd: /new'));
      expect(replaceEntryBlock(text, "b", "  b:\n    cmd: /b2\n")).toContain("  b:\n    cmd: /b2\n  'c':");
      expect(replaceEntryBlock(text, "c", "  'c':\n    cmd: /c2\n")).toContain("    cmd: /c2\ngroups:");
    });

    it("refuses a key that also appears outside its models entry", () => {
      const text = 'models:\n  "a":\n    cmd: /a\ngroups:\n  a:\n    members: []\n';
      expect(() => replaceEntryBlock(text, "a", '  "a":\n    cmd: /x\n')).toThrow(/outside a models entry/);
      const dup = 'models:\n  "a":\n    cmd: /a\n  a:\n    cmd: /b\n';
      expect(() => replaceEntryBlock(dup, "a", '  "a":\n')).toThrow(/outside|exactly one/);
    });

    it("replaces a bare-key entry through the full transaction", async () => {
      const text = "models:\n  manual-35b: # old\n    cmd: /old\n  other:\n    cmd: /o\n";
      const { deps, live } = harness(text, { listed: ["manual-35b"] });
      await applyManualPromotion(spec(), deps, { replace: true });
      expect(live.text).toBe(`models:\n${EXPECTED_ENTRY}  other:\n    cmd: /o\n`);
    });

    it("returns unchanged without backup or restart when the replacement is byte-identical", async () => {
      const current = `health: ok\nmodels:\n${EXPECTED_ENTRY}`;
      const { deps, calls } = harness(current);
      const result = await applyManualPromotion(spec(), deps, { replace: true });
      expect(result.unchanged).toBe(true);
      expect(calls.backups).toHaveLength(0);
      expect(calls.commands).toHaveLength(0);
    });

    it("refuses a gufo replacement whose draft model is missing even when the launcher exists", async () => {
      const gufo = parseManualSpec(
        readFileSync(new URL("../deploy/specs/inkling-2-mini.yaml", import.meta.url), "utf8"),
      );
      const root = "/operator-resolve/";
      const { deps, calls } = harness('models:\n  "inkling-2-mini":\n    cmd: |\n      /x\n', {
        files: new Set([
          "/opt/gille-inference/gufo/0.38.1-5a8127b92935/bin/gufo-server.sh",
          `${root}models/inkling-2-mini-unsloth/Inkling-2-Mini-UD-Q4_K_XL.gguf`,
          `${root}models/inkling-2-mini-unsloth/mmproj-BF16.gguf`,
        ]),
      });
      await expect(applyManualPromotion(gufo, deps, { replace: true })).rejects.toThrow(/draft model/);
      expect(calls.backups).toHaveLength(0);
    });

    it("refuses a gufo entry whose second shard is missing (INFER-730)", async () => {
      const gufo = parseManualSpec(readFileSync(new URL("../deploy/specs/nemochonk-nano-95b-a7b-gufo.yaml", import.meta.url), "utf8")) as GufoServingSpec;
      const { deps, calls } = harness(BASE_CONFIG, { files: new Set([gufo.runtimeBin, gufo.gguf, gufo.mmproj!, gufo.draftModel!]) });
      await expect(applyManualPromotion(gufo, deps)).rejects.toThrow(/shard/);
      expect(calls.backups).toHaveLength(0);
    });

    it("refuses a gufo replacement whose launcher is missing", async () => {
      const gufo = parseManualSpec(
        readFileSync(new URL("../deploy/specs/inkling-2-mini.yaml", import.meta.url), "utf8"),
      );
      const { deps, calls } = harness('models:\n  "inkling-2-mini":\n    cmd: |\n      /x\n', {
        files: new Set(["/operator-resolve/models/inkling-2-mini-unsloth/Inkling-2-Mini-UD-Q4_K_XL.gguf"]),
      });
      await expect(applyManualPromotion(gufo, deps, { replace: true })).rejects.toThrow(/runtime launcher/);
      expect(calls.backups).toHaveLength(0);
    });
  });

  it("refuses beyond the served-count ceiling before any backup", async () => {
    const { deps, calls } = harness(BASE_CONFIG);
    await expect(
      applyManualPromotion(spec(), { ...deps, maxServed: 1 }),
    ).rejects.toThrow(/ceiling/);
    expect(calls.backups).toHaveLength(0);
  });

  it("refuses a structurally unsafe config before any backup", async () => {
    const { deps, calls } = harness(`${BASE_CONFIG}aliases:\n  x: y\n`);
    await expect(applyManualPromotion(spec(), deps)).rejects.toThrow(/top-level key/);
    expect(calls.backups).toHaveLength(0);
  });

  it("refuses a missing LoRA adapter before any backup", async () => {
    const { deps, calls } = harness(BASE_CONFIG);
    const withLora = parseManualSpec(`${FULL_SPEC_TEXT}\nlora: /m/lora/pi-lora-F16.gguf`);
    await expect(applyManualPromotion(withLora, deps)).rejects.toThrow(/LoRA adapter not present on disk/);
    expect(calls.backups).toHaveLength(0);
    expect(calls.commands).toHaveLength(0);
  });

  it("refuses a missing GGUF before any backup", async () => {
    const { deps, calls } = harness(BASE_CONFIG, { files: new Set() });
    await expect(applyManualPromotion(spec(), deps)).rejects.toThrow(/not present on disk/);
    expect(calls.backups).toHaveLength(0);
  });

  it.each([
    ["/m/Nimble-Q8_0.gguf", /gguf not present/],
    ["/r/llama/bin/llama-server", /llama-server not present/],
    ["/r/source/scripts/systemone-native-server.py", /shared adapter script not present/],
  ])("refuses a llama.cpp Nimble without %s before touching the roster", async (missing, message) => {
    const files = new Set(["/r/nimble/bin/python", "/r/source/scripts/systemone-nimble-llama.py", "/r/source/scripts/systemone-native-server.py",
      "/m/Bespoke-Nimble-9B", "/r/llama/bin/llama-server", "/m/Nimble-Q8_0.gguf"]);
    files.delete(missing);
    const { deps, calls } = harness(BASE_CONFIG, { files });
    await expect(applyManualPromotion(parseManualSpec(NIMBLE_LLAMA_SPEC_TEXT), deps)).rejects.toThrow(message);
    expect(calls.backups).toHaveLength(0);
  });

  it("refuses a missing native checkpoint before touching the roster", async () => {
    const files = new Set(["/r/nimble/bin/python", "/r/source/scripts/systemone-native-server.py"]);
    const { deps, calls } = harness(BASE_CONFIG, { files });
    await expect(applyManualPromotion(parseManualSpec(NATIVE_SPEC_TEXT), deps))
      .rejects.toThrow(/checkpoint not present/);
    expect(calls.backups).toHaveLength(0);
    expect(calls.commands).toHaveLength(0);
  });

  it("transactionally restores after native model warm-up failure", async () => {
    const files = new Set(["/r/nimble/bin/python", "/r/source/scripts/systemone-native-server.py",
      "/m/Bespoke-Nimble-9B"]);
    const { deps, calls, live } = harness(BASE_CONFIG, { files, listed: ["bespoke-nimble-9b"] });
    deps.warmupModel = async () => { throw new Error("native typed warm-up failed"); };
    await expect(applyManualPromotion(parseManualSpec(NATIVE_SPEC_TEXT), deps))
      .rejects.toThrow(/restored backup and restarted/);
    expect(live.text).toBe(BASE_CONFIG);
    expect(calls.restores).toHaveLength(1);
    expect(calls.commands).toHaveLength(2);
  });

  it("restores byte-identical config and restarts when health never lists the key", async () => {
    const { deps, calls, live } = harness(BASE_CONFIG, { listed: ["qwen38-27b"] });
    await expect(
      applyManualPromotion(spec(), { ...deps, listTimeoutMs: 1 }),
    ).rejects.toThrow(/restored backup and restarted/);
    expect(live.text).toBe(BASE_CONFIG);
    expect(calls.restores).toHaveLength(1);
    expect(calls.commands).toHaveLength(2);
  });

  it("restores and restarts when the restart command exits nonzero", async () => {
    const { deps, calls, live } = harness(BASE_CONFIG, { restartCodes: [1, 0] });
    await expect(applyManualPromotion(spec(), deps)).rejects.toThrow(/restored backup and restarted/);
    expect(live.text).toBe(BASE_CONFIG);
    expect(calls.commands).toHaveLength(2);
  });

  it("escalates when the restart after rollback also fails", async () => {
    const { deps, calls, live } = harness(BASE_CONFIG, { restartCode: 1 });
    await expect(applyManualPromotion(spec(), deps)).rejects.toThrow(
      /restart after rollback failed/,
    );
    expect(live.text).toBe(BASE_CONFIG);
    expect(calls.commands).toHaveLength(2);
  });

  it("restores and restarts when applied bytes differ from the candidate", async () => {
    const { deps, calls, live } = harness(BASE_CONFIG, { corruptReadback: true });
    // The harness corrupts every readback, so the rollback cannot be confirmed either.
    await expect(applyManualPromotion(spec(), deps)).rejects.toThrow(/restored config differs from the backup/);
    expect(live.text).toBe(BASE_CONFIG);
    expect(calls.commands).toHaveLength(1);
  });

  it("restores the prior roster when a System One warm-up returns malformed JSON", async () => {
    const { deps, calls, live } = harness(BASE_CONFIG, { listed: ["clef-flash"] });
    const systemOneSpec = parseManualSpec(FULL_SPEC_TEXT.replace("key: manual-35b", "key: clef-flash\napi: systemone"));
    const malformedResponse = {
      answers: { greeting: { noul: 0.5 } },
      usage: { input_tokens: 1, output_tokens: 0 },
    };
    deps.warmupModel = async (modelId) => {
      validateSystemOneWarmupResponse(malformedResponse, modelId, manualWarmupRequest(systemOneSpec, modelId).body);
    };

    await expect(applyManualPromotion(systemOneSpec, deps)).rejects.toThrow(/restored backup and restarted/);
    expect(live.text).toBe(BASE_CONFIG);
    expect(calls.restores).toHaveLength(1);
    expect(calls.commands).toHaveLength(2);
  });
});

describe("interrupted promotion recovery (INFER-545)", () => {
  it("marks only a completed rollback as PromotionRolledBackError", async () => {
    const files = new Set(["/m/manual-35b.Q4_K_M.gguf", "/m/mmproj-BF16.gguf"]);
    const live = { text: BASE_CONFIG };
    const backups = new Map<string, string>();
    const base: ManualPromotionDeps = {
      readConfig: () => live.text,
      fileExists: (path) => files.has(path),
      writeBackup: async (id, content) => void backups.set(id, content),
      applyConfig: async (content) => void (live.text = content),
      readBackConfig: () => live.text,
      restoreBackup: async (id) => void (live.text = backups.get(id) as string),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      modelsListed: async () => [],
      warmupModel: async () => {},
      sleep: async () => {},
      now: () => new Date("2026-09-11T00:00:00.000Z"),
      listTimeoutMs: 0,
    };
    const spec = parseManualSpec(FULL_SPEC_TEXT);
    await expect(applyManualPromotion(spec, base)).rejects.toBeInstanceOf(PromotionRolledBackError);
    const codes = [0, 1];
    const failedRestart = { ...base, runCommand: async () => ({ code: codes.shift() ?? 1, stdout: "", stderr: "" }) };
    const error = await applyManualPromotion(spec, failedRestart).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PromotionRolledBackError);
  });

  it("keeps a rollback incomplete while the restarted service does not answer", async () => {
    const files = new Set(["/m/manual-35b.Q4_K_M.gguf", "/m/mmproj-BF16.gguf"]);
    const live = { text: BASE_CONFIG };
    const backups = new Map<string, string>();
    let polls = 0;
    const deps: ManualPromotionDeps = {
      readConfig: () => live.text,
      fileExists: (path) => files.has(path),
      writeBackup: async (id, content) => void backups.set(id, content),
      applyConfig: async (content) => void (live.text = content),
      readBackConfig: () => live.text,
      restoreBackup: async (id) => void (live.text = backups.get(id) as string),
      runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
      modelsListed: async () => {
        polls += 1;
        throw new Error("connection refused");
      },
      warmupModel: async () => {},
      sleep: async () => {},
      now: () => new Date("2026-09-11T00:00:00.000Z"),
      listTimeoutMs: 0,
    };
    const error = await applyManualPromotion(parseManualSpec(FULL_SPEC_TEXT), deps).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(PromotionRolledBackError);
    expect(String(error)).toMatch(/did not answer after rollback/);
    expect(live.text).toBe(BASE_CONFIG);
    expect(polls).toBe(1);
  });

  it("accepts only a complete chat completion as a warm-up", () => {
    const ok = { model: "inkling-2-mini", choices: [{ message: { role: "assistant", content: "hi" } }] };
    const reasoningOnly = { model: "inkling-2-mini", choices: [{ message: { role: "assistant", content: "", reasoning_content: "thinking" } }] };
    expect(() => validateChatWarmupResponse(ok, "inkling-2-mini")).not.toThrow();
    expect(() => validateChatWarmupResponse(reasoningOnly, "inkling-2-mini")).not.toThrow();
    expect(() => validateChatWarmupResponse({ choices: [{ message: {} }] }, "inkling-2-mini")).toThrow(/role/);
    expect(() => validateChatWarmupResponse({ choices: [{ message: [] }] }, "inkling-2-mini")).toThrow(/no message/);
    expect(() => validateChatWarmupResponse({ choices: [{ message: { role: "user", content: "hi" } }] }, "inkling-2-mini")).toThrow(/role/);
    expect(() => validateChatWarmupResponse({ choices: [{ message: { role: "assistant", content: "" } }] }, "inkling-2-mini")).toThrow(/neither content nor reasoning_content/);
    // Reasoning models with max_tokens: 1 can emit a stripped <think> token -> empty content with finish_reason "length".
    expect(() => validateChatWarmupResponse({ model: "inkling-2-mini", choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }] }, "inkling-2-mini")).not.toThrow();
    expect(() => validateChatWarmupResponse({ model: "inkling-2-mini", choices: [{ finish_reason: "length", message: { role: "assistant", content: null } }] }, "inkling-2-mini")).not.toThrow();
    expect(() => validateChatWarmupResponse(null, "inkling-2-mini")).toThrow(/no JSON object/);
    expect(() => validateChatWarmupResponse({ choices: [] }, "inkling-2-mini")).toThrow(/no choices/);
    expect(() => validateChatWarmupResponse({ choices: [{}] }, "inkling-2-mini")).toThrow(/no message/);
    expect(() => validateChatWarmupResponse({ ...ok, model: "other" }, "inkling-2-mini")).toThrow(/answered as 'other'/);
  });

  it("probes tool calls and images only for Gufo entries (INFER-545)", () => {
    const gufo = parseManualSpec(readFileSync(new URL("../deploy/specs/inkling-2-mini.yaml", import.meta.url), "utf8"));
    const [tool, image] = engineCapabilityProbes(gufo);
    const call = (name: string, args: string): Record<string, unknown> => ({ tool_calls: [{ function: { name, arguments: args } }] });
    expect(tool!.body).toMatchObject({ model: "inkling-2-mini", tool_choice: "required" });
    expect(tool!.ok(call("get_weather", '{"city":"Uppsala"}'))).toBe(true);
    expect(tool!.ok(call("get_weather", '{"city":'))).toBe(false);
    expect(tool!.ok(call("other", '{"city":"Uppsala"}'))).toBe(false);
    expect(tool!.ok({ content: "Sunny in Uppsala" })).toBe(false);
    expect(image!.ok({ content: "Red." })).toBe(true);
    expect(image!.ok({ content: "I cannot see an image, rendered blank" })).toBe(false);
    expect(engineCapabilityProbes({ ...gufo, mmproj: null } as ManualServingSpec).map((p) => p.name)).toEqual(["tool call"]);
    expect(engineCapabilityProbes(parseManualSpec(FULL_SPEC_TEXT))).toEqual([]);
    // A tool-call answer has no text; only the tool probe accepts that.
    const toolOnly = { model: "inkling-2-mini", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{}] } }] };
    expect(() => validateChatWarmupResponse(toolOnly, "inkling-2-mini")).toThrow(/neither/);
    expect(() => validateChatWarmupResponse(toolOnly, "inkling-2-mini", true)).not.toThrow();
  });

  it("fails the promotion on a refused, wrong or cut-off probe (INFER-545)", async () => {
    const gufo = parseManualSpec(readFileSync(new URL("../deploy/specs/inkling-2-mini.yaml", import.meta.url), "utf8"));
    const signal = new AbortController().signal;
    const seen: Array<AbortSignal | null | undefined> = [];
    const run = (image: Response): Promise<void> => runCapabilityProbes(gufo, "http://127.0.0.1:1", signal, (async (_url: unknown, init?: RequestInit) => {
      seen.push(init?.signal);
      return String(init?.body).includes("tool_choice")
        ? Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ function: { name: "get_weather", arguments: '{"city":"Uppsala"}' } }] } }] })
        : image;
    }) as typeof fetch);
    const reply = (content: string, finish_reason = "stop"): Response => Response.json({ choices: [{ finish_reason, message: { role: "assistant", content } }] });
    await expect(run(reply("Red"))).resolves.toBeUndefined();
    expect(seen).toEqual([signal, signal]);
    await expect(run(reply("Blue"))).rejects.toThrow(/image probe gave a wrong answer \(finished, with text\)/);
    await expect(run(reply("", "length"))).rejects.toThrow(/cut off at max_tokens, no text/);
    await expect(run(new Response("no", { status: 400 }))).rejects.toThrow(/image probe HTTP 400/);
  });

  it("rejects blank cache_ram_mib and scopes existingKeys to the models block (INFER-547)", () => {
    expect(() => parseManualSpec(FULL_SPEC_TEXT.replace("cache_ram_mib: 2048", "cache_ram_mib: \" \""))).toThrow(/cache_ram_mib/);
    expect(() => parseManualSpec(FULL_SPEC_TEXT.replace("cache_ram_mib: 2048", "cache_ram_mib: \"2048 \""))).toThrow(/cache_ram_mib/);
    const gufoText = [
      "key: gufo-test",
      "runtime_kind: gufo",
      "runtime_bin: /r/gufo-server.sh",
      "gguf: /m/model.gguf",
      "ctx: 8192",
      "sessions: 1",
      "speculative: off",
      "cache_ram_mib: \" \"",
      "ttl: 600",
    ].join("\n");
    expect(() => parseManualSpec(gufoText)).toThrow(/cache_ram_mib/);
    const scopedCfg = [
      "groups:",
      '  "not-a-model":',
      "    swap: true",
      "models:",
      '  "quoted-m":',
      "    ttl: 60",
      "  'single-m':",
      "    ttl: 60",
      "  bare-m:",
      "    ttl: 60",
      "other:",
      '  "also-not-a-model":',
      "    x: 1",
      "",
    ].join("\n");
    expect([...existingKeys(scopedCfg)].sort()).toEqual(["bare-m", "quoted-m", "single-m"]);
    expect([...existingKeys("health: ok\n")]).toEqual([]);
  });

  it("restores the recorded backup, verifies it, restarts and waits for the service", async () => {
    const live = { text: "new-config" };
    const commands: string[][] = [];
    let polls = 0;
    await recoverInterruptedPromotion("b1", {
      readBackup: () => "old-config",
      restoreBackup: async () => void (live.text = "old-config"),
      readBackConfig: () => live.text,
      runCommand: async (argv) => (commands.push(argv), { code: 0, stdout: "", stderr: "" }),
      modelsListed: async () => {
        polls += 1;
        if (polls < 2) throw new Error("starting");
        return [];
      },
      sleep: async () => {},
    });
    expect(live.text).toBe("old-config");
    expect(commands).toEqual([["sudo", "systemctl", "restart", "llama-swap"]]);
    expect(polls).toBe(2);
  });

  it("fails recovery when the restart fails", async () => {
    await expect(
      recoverInterruptedPromotion("b1", {
        readBackup: () => "old",
        restoreBackup: async () => {},
        readBackConfig: () => "old",
        runCommand: async () => ({ code: 3, stdout: "", stderr: "" }),
        modelsListed: async () => [],
        sleep: async () => {},
      }),
    ).rejects.toThrow(/restart command exited 3/);
  });

  it("CLI refuses every promotion while an interrupted one is recorded, even when a prior lock file exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "promote-manual-"));
    try {
      const config = join(dir, "config.yaml");
      const spec = join(dir, "spec.yaml");
      writeFileSync(config, BASE_CONFIG);
      writeFileSync(spec, FULL_SPEC_TEXT);
      writeFileSync(`${config}.promote.pending`, "manual-promotion-backup-20261204T070000-0a1b2c3d\n");
      const dead = spawnSync("true");
      writeFileSync(`${config}.promote.lock`, `${dead.pid}\n`);
      const res = spawnSync(
        "npx",
        ["tsx", join(__dirname, "..", "scripts", "promote-manual.ts"), "--key", "manual-35b", "--spec", spec],
        { encoding: "utf8", env: { ...process.env, LLAMASWAP_CONFIG: config, LLAMASWAP_URL: "http://127.0.0.1:9", PROMOTE_RESTART_CMD: "false" } },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/interrupted .*--recover/s);
      expect(readFileSync(config, "utf8")).toBe(BASE_CONFIG);
      expect(existsSync(`${config}.promote.pending`)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("CLI refuses to change or recover the live llama-swap outside a window (INFER-563)", () => {
    const scratch = "http://127.0.0.1:18091";
    expect(targetsLiveBackend("/etc/gille-inference/llama-swap/config.yaml", ["true"], scratch)).toBe(true);
    expect(targetsLiveBackend("/etc/gille-inference/x/../llama-swap/config.yaml", ["true"], scratch)).toBe(true);
    expect(targetsLiveBackend("/tmp/config.yaml", ["sudo", "systemctl", "restart", "llama-swap.service"], scratch)).toBe(true);
    for (const url of [PROMOTION_DEFAULTS.llamaswapUrl, "http://localhost:8091/", "not a url"]) {
      expect(targetsLiveBackend("/tmp/config.yaml", ["true"], url)).toBe(true); // the warmup would load a model
    }
    expect(targetsLiveBackend("/tmp/config.yaml", ["true"], scratch)).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "promote-live-"));
    try {
      const live = join(dir, "live", "config.yaml");
      mkdirSync(join(dir, "live", "sub"), { recursive: true });
      mkdirSync(join(dir, "other"));
      symlinkSync(join(dir, "live"), join(dir, "other", "link"));
      symlinkSync(join(dir, "live", "sub"), join(dir, "other", "sub"));
      for (const exists of [false, true]) {
        if (exists) writeFileSync(live, "models: {}\n");
        for (const path of ["link/config.yaml", "sub/../config.yaml"]) {
          expect(targetsLiveBackend(`${dir}/other/${path}`, ["true"], scratch, live)).toBe(true);
        }
        expect(targetsLiveBackend(join(dir, "other", "config.yaml"), ["true"], scratch, live)).toBe(false);
      }
      const spec = join(dir, "spec.yaml");
      writeFileSync(spec, FULL_SPEC_TEXT);
      const env = { ...process.env };
      delete env["LLAMASWAP_CONFIG"];
      delete env["PROMOTE_RESTART_CMD"];
      for (const [args, procedure] of [
        [["--key", "manual-35b", "--spec", spec], "roster run"],
        [["--recover"], "roster recover"],
      ] as const) {
        const res = spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "..", "scripts", "promote-manual.ts"), ...args], { encoding: "utf8", env });
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain(`npm run op -- ${procedure}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  const runAsync = (
    cmd: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const proc = spawn(cmd, args, { env, stdio: "pipe" });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      proc.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      proc.once("close", (status) => resolve({ status, stdout, stderr }));
    });

  it("CLI recovers cleanly after SIGKILL mid-replace and enforces kernel flock contention (INFER-547)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promote-kill-"));
    const script = join(__dirname, "..", "scripts", "promote-manual.ts");
    const server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/v1/models") res.end(JSON.stringify({ data: [{ id: "qwen38-27b" }] }));
      else res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const config = join(dir, "config.yaml");
      const spec = join(dir, "spec.yaml");
      const artifact = join(dir, "model.gguf");
      writeFileSync(artifact, "x");
      writeFileSync(config, BASE_CONFIG);
      writeFileSync(spec, FULL_SPEC_TEXT.replace("key: manual-35b", "key: qwen38-27b").replace("/m/manual-35b.Q4_K_M.gguf", artifact).replace("mmproj: /m/mmproj-BF16.gguf\n", ""));
      const binDir = join(dir, "bin");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(binDir);
      writeFileSync(join(binDir, "install"), `#!/bin/sh\ncp "$7" "$8"\n`, { mode: 0o755 });
      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"]}`,
        LLAMASWAP_CONFIG: config,
        LLAMASWAP_URL: `http://127.0.0.1:${port}`,
        PROMOTE_RESTART_CMD: "sleep 10",
      };
      const child = spawn(
        process.execPath,
        ["--import", "tsx", script, "--key", "qwen38-27b", "--spec", spec, "--replace"],
        { env, stdio: "pipe" },
      );
      try {
        let waited = 0;
        while (!existsSync(`${config}.promote.pending`) && waited < 10_000) {
          await new Promise((r) => setTimeout(r, 50));
          waited += 50;
        }
        expect(existsSync(`${config}.promote.pending`)).toBe(true);
        // Concurrent run must be refused by the kernel flock while the first process holds it.
        const second = await runAsync(process.execPath, ["--import", "tsx", script, "--recover"], env);
        expect(second.status).not.toBe(0);
        expect(second.stderr).toMatch(/another promotion holds/);
        // Kill ONLY the Node process (not a process group): the Python flock helper must detect
        // stdin EOF on its own and exit so the kernel releases the flock.
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("close", resolve));
        expect(existsSync(`${config}.promote.pending`)).toBe(true);
        // Recovery restores the original config and removes the journal cleanly once the helper exits.
        let rec = await runAsync(process.execPath, ["--import", "tsx", script, "--recover"], {
          ...env,
          PROMOTE_RESTART_CMD: "true",
        });
        let retries = 0;
        while (rec.status !== 0 && /another promotion holds/.test(rec.stderr) && retries < 20) {
          await new Promise((r) => setTimeout(r, 50));
          rec = await runAsync(process.execPath, ["--import", "tsx", script, "--recover"], {
            ...env,
            PROMOTE_RESTART_CMD: "true",
          });
          retries += 1;
        }
        expect(rec.status, rec.stderr).toBe(0);
        expect(existsSync(`${config}.promote.pending`)).toBe(false);
        expect(readFileSync(config, "utf8")).toBe(BASE_CONFIG);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("CLI rolls back on a transport-level truncated HTTP 200 warm-up body (INFER-547)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promote-trunc-"));
    const script = join(__dirname, "..", "scripts", "promote-manual.ts");
    const server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen38-27b" }] }));
      } else {
        // Send HTTP 200 header with partial JSON and destroy the socket mid-body.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"choices":[{"message":{"role":"assistant","content":"hi');
        setTimeout(() => res.socket?.destroy(), 10);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const config = join(dir, "config.yaml");
      const spec = join(dir, "spec.yaml");
      const artifact = join(dir, "model.gguf");
      const binDir = join(dir, "bin");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(binDir);
      writeFileSync(join(binDir, "install"), `#!/bin/sh\ncp "$7" "$8"\n`, { mode: 0o755 });
      writeFileSync(artifact, "x");
      writeFileSync(config, BASE_CONFIG);
      writeFileSync(spec, FULL_SPEC_TEXT.replace("key: manual-35b", "key: qwen38-27b").replace("/m/manual-35b.Q4_K_M.gguf", artifact).replace("mmproj: /m/mmproj-BF16.gguf\n", ""));
      const res = await runAsync("npx", ["tsx", script, "--key", "qwen38-27b", "--spec", spec, "--replace"], {
        ...process.env,
        PATH: `${binDir}:${process.env["PATH"]}`,
        LLAMASWAP_CONFIG: config,
        LLAMASWAP_URL: `http://127.0.0.1:${port}`,
        PROMOTE_RESTART_CMD: "true",
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/rolled back|terminated|unexpected end|JSON|aborted/i);
      expect(readFileSync(config, "utf8")).toBe(BASE_CONFIG);
      expect(existsSync(`${config}.promote.pending`)).toBe(false);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("removing an entry (INFER-750)", () => {
  const TWO = [
    "healthCheckTimeout: 120",
    "models:",
    '  "keep-a":',
    "    cmd: |",
    "      /bin/llama-server -m /models/a.gguf",
    "    ttl: 1800",
    "",
    "  # the big one: gone-1",
    '  "gone-1":',
    "    cmd: |",
    "      /bin/llama-server -m /models/gone-1.gguf",
    "    ttl: 1800",
    "",
    "  # b",
    "  keep-b:",
    "    cmd: /bin/llama-server",
    "",
  ].join("\n");

  function removalDeps(opts: { text?: string; before?: string[]; after?: string[] | Error; restart?: number } = {}) {
    let live = opts.text ?? TWO;
    let backup: string | null = null;
    let restarts = 0;
    return {
      state: () => ({ live, backup, restarts }),
      deps: {
        readConfig: () => live,
        writeBackup: async (_id: string, content: string) => { backup = content; },
        applyConfig: async (content: string) => { live = content; },
        readBackConfig: () => live,
        restoreBackup: async () => { live = backup!; },
        runCommand: async () => { restarts += 1; return { code: restarts === 1 ? opts.restart ?? 0 : 0, stdout: "", stderr: "" }; },
        modelsListed: async () => {
          if (restarts !== 1) return opts.before ?? ["keep-a", "gone-1", "keep-b"];
          const after = opts.after ?? ["keep-b", "keep-a"];
          if (after instanceof Error) throw after;
          return after;
        },
        sleep: async () => undefined,
        now: () => new Date("2026-12-29T12:00:00Z"),
        listTimeoutMs: 5,
      },
    };
  }

  it("takes out exactly the entry and leaves every other byte", () => {
    const out = removeEntryBlocks(TWO, ["gone-1"]);
    expect(TWO.split("\n").filter((l) => !out.split("\n").includes(l))).toEqual(['  "gone-1":', "      /bin/llama-server -m /models/gone-1.gguf"]);
    expect(out).toContain('  "keep-a":\n    cmd: |\n      /bin/llama-server -m /models/a.gguf\n    ttl: 1800\n');
    expect(out.endsWith("\n  # b\n  keep-b:\n    cmd: /bin/llama-server\n")).toBe(true);
  });

  it("refuses a missing entry, the only entry, and an id something else still names", () => {
    expect(() => removeEntryBlocks(TWO, ["absent"])).toThrow(/exactly one entry/);
    expect(() => removeEntryBlocks('models:\n  "gone-1":\n    cmd: x\n', ["gone-1"])).toThrow(/no other entry/);
    expect(() => removeEntryBlocks(`hooks:\n  on_startup:\n    preload: [gone-1]\n${TWO}`, ["gone-1"])).toThrow(/still names/);
    expect(() => removeEntryBlocks(`groups:\n  g:\n    members:\n      - "gone-1"\n${TWO}`, ["gone-1"])).toThrow(/still names/);
    expect(() => removeEntryBlocks(TWO.replace("/models/a.gguf", "/models/gone-1/a.gguf"), ["gone-1"])).toThrow(/still names/);
    // A longer id that merely starts with it is another model.
    expect(() => removeEntryBlocks(TWO.replaceAll("keep-b", "gone-1-q8"), ["gone-1"])).not.toThrow();
  });

  it("refuses while the config uses the entry's aliases or anchors", () => {
    const withAlias = (aliases: string): string => TWO.replace('  "gone-1":\n', `  "gone-1":\n${aliases}`);
    const group = "groups:\n  g:\n    members: [keep-a, big]\n";
    for (const aliases of ["    aliases: [big]\n", '    aliases:\n      - "big"\n', "    aliases:\n    - other\n    - big # old name\n"]) {
      expect(() => removeEntryBlocks(group + withAlias(aliases), ["gone-1"])).toThrow(/one of its aliases/);
      expect(() => removeEntryBlocks(withAlias(aliases), ["gone-1"])).not.toThrow();
    }
    const anchored = TWO.replace("    cmd: |\n      /bin/llama-server -m /models/gone-1.gguf", "    cmd: &c /bin/x");
    expect(() => removeEntryBlocks(anchored.replace("cmd: /bin/llama-server\n", "cmd: *c\n"), ["gone-1"])).toThrow(/anchor/);
    expect(() => removeEntryBlocks(anchored, ["gone-1"])).not.toThrow();
  });

  describe("several entries at once (INFER-773)", () => {
    const FOUR = [
      "models:", '  "keep-a":', "    cmd: /bin/a", '  "gone-1":', "    cmd: &c /bin/x -m /m/gone-2/draft.gguf", "    aliases: [old-1]", "",
      "  # b", "  keep-b:", "    cmd: /bin/b", '  "gone-2":', "    cmd: *c", "",
    ].join("\n");
    const LEFT = 'models:\n  "keep-a":\n    cmd: /bin/a\n\n  # b\n  keep-b:\n    cmd: /bin/b\n';

    it("takes them out together in any order, also when they name each other or share an anchor", () => {
      expect(removeEntryBlocks(FOUR, ["gone-1", "gone-2"])).toBe(LEFT);
      expect(removeEntryBlocks(FOUR, ["gone-2", "gone-1"])).toBe(LEFT);
      expect(() => removeEntryBlocks(FOUR, ["gone-2"])).toThrow(/still names 'gone-2'/);
      expect(() => removeEntryBlocks(FOUR, ["gone-1"])).toThrow(/YAML anchor/);
    });

    it("takes entries that use each other's ids as field names, in any order", () => {
      const text = 'models:\n  keep-a:\n    cmd: x\n  alpha:\n    cmd: y\n    ttl: 60\n  ttl:\n    cmd: z\n';
      for (const keys of [["ttl", "alpha"], ["alpha", "ttl"]]) expect(removeEntryBlocks(text, keys)).toBe("models:\n  keep-a:\n    cmd: x\n");
      const kept = text.replace("    cmd: x\n", "    cmd: x\n    ttl: 60\n");
      for (const keys of [["ttl", "alpha"], ["alpha", "ttl"]]) expect(() => removeEntryBlocks(kept, keys)).toThrow(/still names 'ttl'.*line 4/);
      const mutual = 'models:\n  keep-a:\n    cmd: x\n  aliases:\n    ttl: 60\n  ttl:\n    aliases: [q]\n';
      expect(removeEntryBlocks(mutual, ["ttl", "aliases"])).toBe("models:\n  keep-a:\n    cmd: x\n");
    });

    it("refuses the whole batch when one of them cannot go", () => {
      const both = ["gone-1", "gone-2"];
      expect(() => removeEntryBlocks(FOUR, ["gone-1", "absent"])).toThrow(/exactly one entry 'absent'/);
      expect(() => removeEntryBlocks(FOUR, ["keep-a", "keep-b", ...both])).toThrow(/no other entry/);
      expect(() => removeEntryBlocks(`hooks:\n  preload: [gone-2]\n${FOUR}`, both)).toThrow(/still names 'gone-2'.*line 2/);
      expect(() => removeEntryBlocks(FOUR.replace("/bin/b", "/bin/b --draft old-1"), both)).toThrow(/still names 'gone-1' or one of its aliases/);
      // The same line in a removed entry is not the one that blocks.
      const twice = 'models:\n  gone-1:\n    cmd: x --draft gone-2\n  keep-a:\n    cmd: x --draft gone-2\n  gone-2:\n    cmd: y\n';
      expect(() => removeEntryBlocks(twice, both)).toThrow(/still names 'gone-2'.*line 5/);
      expect(() => removeEntryBlocks(FOUR.replace("/bin/b", "*c"), both)).toThrow(/YAML anchor defined in 'gone-1'/);
    });

    it("applies them with one restart, and writes nothing when one is not listed", async () => {
      const h = removalDeps({ text: FOUR, before: ["keep-a", "gone-1", "keep-b", "gone-2"] });
      await expect(applyManualRemoval(["gone-1", "gone-2"], h.deps)).resolves.toMatchObject({ key: "gone-1,gone-2", restored: false });
      expect(h.state()).toEqual({ live: LEFT, backup: FOUR, restarts: 1 });
      const missing = removalDeps({ text: FOUR, before: ["keep-a", "gone-1", "keep-b"] });
      await expect(applyManualRemoval(["gone-1", "gone-2"], missing.deps)).rejects.toThrow(/does not list 'gone-2'/);
      expect(missing.state()).toEqual({ live: FOUR, backup: null, restarts: 0 });
      const partial = removalDeps({ text: FOUR, before: ["keep-a", "gone-1", "keep-b", "gone-2"], after: ["keep-a", "keep-b", "gone-2"] });
      await expect(applyManualRemoval(["gone-1", "gone-2"], partial.deps)).rejects.toBeInstanceOf(PromotionRolledBackError);
      expect(partial.state()).toMatchObject({ live: FOUR, restarts: 2 });
    });
  });

  it("takes the entry's own trailing comments with it, never into the previous command", () => {
    const text = 'models:\n  "keep-a":\n    cmd: |\n      /bin/a\n  "gone-1":\n    cmd: |\n      /bin/b\n\n      # --flag\n\n  # next\n  keep-b:\n    cmd: x\n';
    expect(removeEntryBlocks(text, ["gone-1"])).toBe('models:\n  "keep-a":\n    cmd: |\n      /bin/a\n\n  # next\n  keep-b:\n    cmd: x\n');
  });

  it("leaves the next entry's comments, and names the line that blocks a removal", () => {
    const text = TWO.replace("  # b\n", "  # b\n      # detail about b\n");
    expect(removeEntryBlocks(text, ["gone-1"])).toContain("  # b\n      # detail about b\n  keep-b:");
    const shared = TWO.replace("/models/a.gguf", "/models/gone-1/a.gguf");
    expect(() => removeEntryBlocks(shared, ["gone-1"])).toThrow(/\(line 5\)/);
  });

  it("restarts once and succeeds when exactly the other models are listed", async () => {
    const h = removalDeps();
    await expect(applyManualRemoval(["gone-1"], h.deps)).resolves.toMatchObject({ key: "gone-1", restored: false });
    expect(h.state()).toEqual({ live: removeEntryBlocks(TWO, ["gone-1"]), backup: TWO, restarts: 1 });
  });

  it("restores the exact config when the restart fails, another model disappears, the entry stays or nothing answers", async () => {
    for (const bad of [{ restart: 1 }, { after: ["keep-a"] }, { after: ["keep-a", "gone-1", "keep-b"] }, { after: [] }, { after: new Error("down") }]) {
      const h = removalDeps(bad);
      await expect(applyManualRemoval(["gone-1"], h.deps)).rejects.toBeInstanceOf(PromotionRolledBackError);
      expect(h.state()).toMatchObject({ live: TWO, restarts: 2 });
    }
  });

  it("writes nothing when the running service does not list the model", async () => {
    const h = removalDeps({ before: ["keep-a", "keep-b"] });
    await expect(applyManualRemoval(["gone-1"], h.deps)).rejects.toThrow(/does not list/);
    expect(h.state()).toEqual({ live: TWO, backup: null, restarts: 0 });
  });

  describe("resident sets (INFER-746)", () => {
    const SETS = [["keep-a", "gone-1"], ["gone-1", "keep-b"]];
    const change = { sets: SETS, ttl: { "keep-a": 0 } };

    it("writes the block before `models:`, reads it back, and takes it out again byte for byte", () => {
      const out = applyResidentChange(TWO, change);
      expect(residentSetsIn(out)).toEqual(SETS);
      expect(residentSetsIn(TWO)).toEqual([]);
      expect(out.indexOf("routing:")).toBeLessThan(out.indexOf("\nmodels:"));
      expect(out).toContain('          s1: "m1 & m2"\n          s2: "m2 & m3"\n');
      expect(out).toContain("/models/a.gguf\n    ttl: 0\n");
      expect(applyResidentChange(out, change)).toBe(out);
      expect(applyResidentChange(out, { sets: [], ttl: { "keep-a": 1800 } })).toBe(TWO);
      expect(residentSetsIn(applyResidentChange(out, { sets: [["keep-a", "keep-b"]], ttl: {} }))).toEqual([["keep-a", "keep-b"]]);
    });

    it("refuses unknown models, an entry without a plain ttl, and grouping it did not write", () => {
      expect(() => applyResidentChange(TWO, { sets: [["keep-a", "absent"]], ttl: {} })).toThrow(/not in the roster/);
      expect(() => applyResidentChange(TWO, { sets: [], ttl: { "keep-b": 0 } })).toThrow(/exactly one plain 'ttl:'/);
      for (const top of ["groups:\n  g: {}\n", "matrix:\n  sets: {}\n", "routing:\n  router: {}\n"]) {
        expect(() => applyResidentChange(top + TWO, change), top).toThrow(/did not write/);
        expect(() => residentSetsIn(top + TWO), top).toThrow(/did not write/);
      }
      const out = applyResidentChange(TWO, change);
      expect(() => residentSetsIn(out.replace("m1 & m2", "m1 | m2"))).toThrow(/edited by hand/);
      expect(() => residentSetsIn(out.replace("# END resident sets\n", ""))).toThrow(/did not write/);
    });

    it("refuses to leave ttl 0 on a model that is no longer in any set", () => {
      const out = applyResidentChange(TWO, change);
      expect(() => applyResidentChange(out, { sets: [], ttl: {} })).toThrow(/keeps ttl 0/);
      expect(() => applyResidentChange(out, { sets: [["gone-1", "keep-b"]], ttl: {} })).toThrow(/'keep-a' leaves/);
    });

    it("does not remove an entry that a resident set names", () => {
      expect(() => removeEntryBlocks(applyResidentChange(TWO, change), ["gone-1"])).toThrow(/still names/);
    });

    it("keeps the change only when the same models are listed and the proof holds", async () => {
      const all = ["keep-a", "gone-1", "keep-b"];
      const good = removalDeps({ after: all });
      let proofs = 0;
      await expect(applyManualResidents(change, good.deps, async () => { proofs += 1; })).resolves.toMatchObject({ restored: false });
      expect(good.state()).toEqual({ live: applyResidentChange(TWO, change), backup: TWO, restarts: 1 });
      for (const [after, prove] of [[all, async () => { throw new Error("evicted"); }], [["keep-a"], async () => undefined]] as const) {
        const bad = removalDeps({ after: [...after] });
        await expect(applyManualResidents(change, bad.deps, prove)).rejects.toBeInstanceOf(PromotionRolledBackError);
        expect(bad.state()).toMatchObject({ live: TWO, restarts: 2 });
      }
      const same = removalDeps({ text: applyResidentChange(TWO, change) });
      await expect(applyManualResidents(change, same.deps, async () => { proofs += 1; })).resolves.toMatchObject({ unchanged: true });
      expect(same.state().restarts).toBe(0);
      expect(proofs).toBe(2);
    });
  });
});
