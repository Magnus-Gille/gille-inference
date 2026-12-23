import { describe, expect, it, vi } from "vitest";

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { archivedTopLevelArchitectures } from "../scripts/check-model-runtime-compatibility.js";
import {
  buildReleaseArchive,
  writeReleaseArchive,
  type HuggingFaceModelMetadata,
} from "../src/homeserver/model-release-ingestion.js";
import {
  buildSupport,
  FAMILIES,
  inspectModelRuntimeCompatibility,
  runtimeCompatibilitySourcePaths,
  renderModelRuntimeCompatibilityMarkdown,
  type RuntimeCompatibilityInput,
} from "../src/homeserver/model-runtime-compatibility.js";
import { lexCpp } from "../src/homeserver/cpp-preprocess.js";
import { armReturnsNew } from "../src/homeserver/source-structure.js";

/** PEP 701 f-strings only parse on Python 3.12+; an older interpreter proves nothing from them. */
const PARSES_PEP_701 =
  spawnSync("python3", ["-I", "-c", "import sys; sys.exit(sys.version_info < (3, 12))"]).status === 0;

const REVISION = "0123456789abcdef0123456789abcdef01234567";

/** conversion/__init__.py shape: entries live inside the TEXT_MODEL_MAP dict literal. */
function textMap(entries: string): string {
  return `TEXT_MODEL_MAP: dict[str, str] = {\n${entries}}\n\nMMPROJ_MODEL_MAP: dict[str, str] = {\n}\n`;
}
const RUNTIME = "89abcdef0123456789abcdef0123456789abcdef";

function sources(architecture = "Qwen3_5ForCausalLM"): Record<string, string> {
  const moe = architecture.includes("Moe");
  const arch = moe ? "QWEN35MOE" : "QWEN35";
  const lower = moe ? "qwen35moe" : "qwen35";
  const modelClass = moe ? "llama_model_qwen35moe" : "llama_model_qwen35";
  const converterClass = moe ? "Qwen3_5MoeTextModel" : "Qwen3_5TextModel";
  const modelFile = moe ? "src/models/qwen35moe.cpp" : "src/models/qwen35.cpp";
  return {
    "conversion/__init__.py": textMap(`    "${architecture}": "qwen",\n`),
    "conversion/qwen.py": `@ModelBase.register("${architecture}")\nclass ${converterClass}:\n model_arch = gguf.MODEL_ARCH.${arch}\n`,
    "gguf-py/gguf/constants.py": `${arch} = auto()\nMODEL_ARCH.${arch}: "${lower}"\n`,
    "src/llama-arch.cpp": `{ LLM_ARCH_${arch}, "${lower}" },\n`,
    "src/llama-model.cpp": `switch (arch) {\ncase LLM_ARCH_${arch}: return new ${modelClass}(params);\n}\n`,
    [modelFile]: `void ${modelClass}::load_arch_hparams() {}\nvoid ${modelClass}::build_arch_graph() {}\n${modelClass}::graph_mtp::graph_mtp() {}\nLLM_GRAPH_TYPE_DECODER_MTP\n`,
    "common/speculative.cpp": `qwen35 qwen35moe MTP common_speculative_impl_draft_mtp\n`,
  };
}

function input(overrides: Partial<RuntimeCompatibilityInput> = {}): RuntimeCompatibilityInput {
  return {
    release: {
      schemaVersion: 1,
      model: { id: "Qwen/Qwen3.8-27B", revision: REVISION },
      architecture: { architectures: ["Qwen3_5ForCausalLM"] },
      speculation: { nativeMtp: true },
    },
    requestedRuntimeCommit: RUNTIME,
    checkoutRuntimeCommit: RUNTIME,
    checkoutSourceClean: true,
    sources: sources(),
    ...overrides,
  };
}

describe("inspectModelRuntimeCompatibility", () => {
  it("proves dense Qwen3.5-family converter, GGUF, runtime, and MTP support from hashed sources", () => {
    const result = inspectModelRuntimeCompatibility(input());
    expect(result.supported).toBe(true);
    expect(result.selectedArchitecture).toBe("Qwen3_5ForCausalLM");
    expect(result.runtimeCommit).toBe(RUNTIME);
    expect(result.evidence.every((file) => /^[a-f0-9]{64}$/.test(file.sha256))).toBe(true);
    expect(result.evidence.every((file) => file.passed)).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it.each([
    "Qwen3_5ForConditionalGeneration",
    "Qwen3_5MoeForConditionalGeneration",
  ])("proves the official multimodal wrapper architecture %s through its text runtime", (architecture) => {
    const result = inspectModelRuntimeCompatibility(
      input({
        release: {
          ...input().release,
          architecture: { architectures: [architecture] },
        },
        sources: sources(architecture),
      })
    );

    expect(result.supported).toBe(true);
    expect(result.selectedArchitecture).toBe(architecture);
    expect(result.nativeMtpRequired).toBe(true);
    expect(result.evidence.every((file) => file.passed)).toBe(true);
    expect(result.evidence.map((item) => item.path)).toContain(
      architecture.includes("Moe") ? "src/models/qwen35moe.cpp" : "src/models/qwen35.cpp"
    );
  });

  it("proves the separate MoE implementation when the official config names it", () => {
    const architecture = "Qwen3_5MoeForCausalLM";
    const result = inspectModelRuntimeCompatibility(
      input({
        release: {
          ...input().release,
          architecture: { architectures: [architecture] },
        },
        sources: sources(architecture),
      })
    );
    expect(result.supported).toBe(true);
    expect(result.selectedArchitecture).toBe(architecture);
    expect(result.evidence.map((item) => item.path)).toContain("src/models/qwen35moe.cpp");
  });

  it("fails closed for an unknown or ambiguous official architecture", () => {
    const unknown = inspectModelRuntimeCompatibility(
      input({ release: { ...input().release, architecture: { architectures: ["Qwen3_8ForCausalLM"] } } })
    );
    expect(unknown.supported).toBe(false);
    expect(unknown.selectedArchitecture).toBeNull();
    expect(unknown.reasons.join(" ")).toMatch(/unsupported official architecture/);

    const ambiguous = inspectModelRuntimeCompatibility(
      input({
        release: {
          ...input().release,
          architecture: {
            architectures: ["Qwen3_5ForCausalLM", "Qwen3_5MoeForCausalLM"],
          },
        },
      })
    );
    expect(ambiguous.supported).toBe(false);
    expect(ambiguous.reasons.join(" ")).toMatch(/exactly one supported architecture/);
  });

  it("fails when conversion or runtime support exists alone", () => {
    const noRuntime = sources();
    delete noRuntime["src/llama-model.cpp"];
    const runtimeMissing = inspectModelRuntimeCompatibility(input({ sources: noRuntime }));
    expect(runtimeMissing.supported).toBe(false);
    expect(runtimeMissing.reasons.join(" ")).toMatch(/src\/llama-model\.cpp/);

    const noConverter = sources();
    delete noConverter["conversion/qwen.py"];
    const converterMissing = inspectModelRuntimeCompatibility(input({ sources: noConverter }));
    expect(converterMissing.supported).toBe(false);
    expect(converterMissing.reasons.join(" ")).toMatch(/conversion\/qwen\.py/);
  });

  it("requires explicit MTP evidence only when the release declares native MTP", () => {
    const withoutMtp = sources();
    withoutMtp["common/speculative.cpp"] = "ordinary speculative implementation\n";
    const mtp = inspectModelRuntimeCompatibility(input({ sources: withoutMtp }));
    expect(mtp.supported).toBe(false);
    expect(mtp.reasons.join(" ")).toMatch(/MTP/);

    const directOnly = inspectModelRuntimeCompatibility(
      input({
        release: { ...input().release, speculation: { nativeMtp: false } },
        sources: withoutMtp,
      })
    );
    expect(directOnly.supported).toBe(true);
  });

  it("rejects a checkout that does not equal the explicitly requested immutable commit", () => {
    const result = inspectModelRuntimeCompatibility(
      input({ checkoutRuntimeCommit: "f".repeat(40) })
    );
    expect(result.supported).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/runtime commit mismatch/);
  });

  it("rejects tracked modifications in compatibility-critical source files", () => {
    const result = inspectModelRuntimeCompatibility(input({ checkoutSourceClean: false }));
    expect(result.supported).toBe(false);
    expect(result.reasons.join(" ")).toMatch(/tracked modifications/);
  });

  it("renders a human-readable fail-closed report", () => {
    const markdown = renderModelRuntimeCompatibilityMarkdown(inspectModelRuntimeCompatibility(input()));
    expect(markdown).toContain("Runtime compatibility: PASS");
    expect(markdown).toContain("Qwen3_5ForCausalLM");
    expect(markdown).toContain("Source SHA-256");
  });
});

describe("architecture family table", () => {
  it("keeps the reviewed Qwen3.5, Qwen 4 and LFM3 source surface explicit", () => {
    expect(runtimeCompatibilitySourcePaths()).toEqual([
      "common/speculative.cpp",
      "conversion/__init__.py",
      "conversion/lfm3.py",
      "conversion/qwen.py",
      "conversion/qwen4exp.py",
      "gguf-py/gguf/constants.py",
      "src/llama-arch.cpp",
      "src/llama-model.cpp",
      "src/models/lfm3.cpp",
      "src/models/qwen35.cpp",
      "src/models/qwen35moe.cpp",
      "src/models/qwen4exp.cpp",
    ]);
    expect(FAMILIES.flatMap((family) => family.architectures)).toEqual([
      "Qwen3_5ForConditionalGeneration",
      "Qwen3_5ForCausalLM",
      "Qwen3_5MoeForConditionalGeneration",
      "Qwen3_5MoeForCausalLM",
      "Qwen4MoeForConditionalGeneration",
      "Qwen4MoeForCausalLM",
      "Qwen4ForConditionalGeneration",
      "Qwen4ForCausalLM",
      "Lfm3ForCausalLM",
    ]);
  });

  it("derives every check from one family entry, including its converter module", () => {
    const support = buildSupport([
      {
        architectures: ["NewForCausalLM"],
        ggufArch: "NEWARCH",
        runtimeName: "newarch",
        converterClass: "NewTextModel",
        converterFile: "conversion/newfam.py",
        runtimeClass: "llama_model_newarch",
        modelFile: "src/models/newarch.cpp",
      },
    ]);
    const entry = support.get("NewForCausalLM")!;
    const paths = entry.requirements.map((requirement) => requirement.path);
    expect(paths).toContain("conversion/newfam.py");
    expect(paths).toContain("src/models/newarch.cpp");
    expect(entry.requirements[0]!.patterns!.map((item) => item.description)).toEqual([
      'effective registry entry maps "NewForCausalLM" to "newfam"',
    ]);
    expect(entry.requirements[0]!.patterns![0]!.test(textMap(`    'NewForCausalLM' :  'newfam',\n`))).toBe(true);
  });

  it("rejects an architecture claimed by two families", () => {
    const family = FAMILIES[0]!;
    expect(() => buildSupport([family, family])).toThrow(/duplicate architecture family/);
  });

  describe("Qwen 4 on the qwen4exp runtime", () => {
    // Token shapes copied from llama.cpp 74e7f44650e264c311e777cd894e24f9847dc050 (#33626).
    function qwen4Sources(architecture: string): Record<string, string> {
      return {
        "conversion/__init__.py": textMap(`    "${architecture}": "qwen4exp",\n`),
        "conversion/qwen4exp.py":
          `@ModelBase.register("${architecture}")\nclass Qwen4ExpTextModel(_Qwen35MRopeMixin):\n` +
          `    model_arch = gguf.MODEL_ARCH.QWEN4EXP\n`,
        "gguf-py/gguf/constants.py": `    QWEN4EXP         = auto()\n    MODEL_ARCH.QWEN4EXP:         "qwen4exp",\n`,
        "src/llama-arch.cpp": `    { LLM_ARCH_QWEN4EXP,         "qwen4exp"         },\n`,
        "src/llama-model.cpp": `switch (arch) {\n        case LLM_ARCH_QWEN4EXP:\n            return new llama_model_qwen4exp(params);\n}\n`,
        "src/models/qwen4exp.cpp":
          `void llama_model_qwen4exp::load_arch_hparams(llama_model_loader & ml) {}\n` +
          `std::unique_ptr<llm_graph_context> llama_model_qwen4exp::build_arch_graph(const llm_graph_params & params) const {\n` +
          `    if (params.gtype == LLM_GRAPH_TYPE_DECODER_MTP) {}\n}\n` +
          `llama_model_qwen4exp::graph_mtp::graph_mtp(const llm_graph_params & params) {}\n`,
        "common/speculative.cpp":
          `static const std::map<std::string, common_speculative_type> names = {\n{"draft-mtp", COMMON_SPECULATIVE_TYPE_DRAFT_MTP},\n};\n` +
          `struct common_speculative_impl_draft_mtp : public common_speculative_impl {\n` +
          `common_speculative_impl_draft_mtp(const common_params_speculative & params, uint32_t n_seq)\n` +
          `    : common_speculative_impl(COMMON_SPECULATIVE_TYPE_DRAFT_MTP, n_seq, params.draft.n_max)\n    , params(params.draft)\n{\n` +
          `n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));\n}\n};\n` +
          `        switch (config.type) {\n` +
          `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {\n` +
          `                impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n` +
          `                break;\n            }\n        }\n`,
      };
    }

    it.each([
      "Qwen4MoeForConditionalGeneration",
      "Qwen4MoeForCausalLM",
      "Qwen4ForConditionalGeneration",
      "Qwen4ForCausalLM",
    ])("proves %s, including native MTP through the arch-generic drafter", (architecture) => {
      const result = inspectModelRuntimeCompatibility(
        input({
          release: {
            ...input().release,
            model: { id: "Qwen/Qwen4-35B-A3B", revision: REVISION },
            architecture: { architectures: [architecture] },
          },
          sources: qwen4Sources(architecture),
        })
      );
      expect(result.reasons).toEqual([]);
      expect(result.supported).toBe(true);
      expect(result.selectedArchitecture).toBe(architecture);
      expect(result.evidence.map((item) => item.path)).toContain("src/models/qwen4exp.cpp");
    });

    it("fails closed when the runtime predates the generic MTP drafter", () => {
      const old = qwen4Sources("Qwen4MoeForConditionalGeneration");
      old["common/speculative.cpp"] = "qwen35 qwen35moe MTP common_speculative_impl_draft_mtp\n";
      const result = inspectModelRuntimeCompatibility(
        input({
          release: {
            ...input().release,
            architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] },
          },
          sources: old,
        })
      );
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/llama_model_n_layer_nextn|DRAFT_MTP case body/);
    });

    it("fails closed when the drafter is declared but never constructed for draft-mtp", () => {
      const disconnected = qwen4Sources("Qwen4MoeForConditionalGeneration");
      disconnected["common/speculative.cpp"] = disconnected["common/speculative.cpp"]!.replace(
        "impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));",
        "impls.push_back(nullptr);"
      );
      const result = inspectModelRuntimeCompatibility(
        input({
          release: {
            ...input().release,
            architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] },
          },
          sources: disconnected,
        })
      );
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/DRAFT_MTP case body constructs/);
    });

    it("fails closed when the draft-mtp case breaks and another arm constructs the drafter", () => {
      const wrongArm = qwen4Sources("Qwen4MoeForConditionalGeneration");
      wrongArm["common/speculative.cpp"] = wrongArm["common/speculative.cpp"]!.replace(
        `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {\n`,
        `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: break;\n            case COMMON_SPECULATIVE_TYPE_DRAFT_DSPARK: {\n`
      );
      const fallThrough = qwen4Sources("Qwen4MoeForConditionalGeneration");
      fallThrough["common/speculative.cpp"] = fallThrough["common/speculative.cpp"]!.replace(
        `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {\n`,
        `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: { break; }\n            case COMMON_SPECULATIVE_TYPE_DRAFT_DSPARK: {\n`
      );
      for (const variant of [wrongArm, fallThrough]) {
        const result = inspectModelRuntimeCompatibility(
          input({
            release: {
              ...input().release,
              architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] },
            },
            sources: variant,
          })
        );
        expect(result.supported).toBe(false);
        expect(result.reasons.join(" ")).toMatch(/DRAFT_MTP case body constructs/);
      }
    });

    it("fails closed when the official class maps to another module beside an unrelated qwen4exp entry", () => {
      const crossed = qwen4Sources("Qwen4MoeForConditionalGeneration");
      crossed["conversion/__init__.py"] = textMap(
        `    "Qwen4MoeForConditionalGeneration": "qwen",\n    "Qwen4ExpForConditionalGeneration": "qwen4exp",\n`
      );
      const result = inspectModelRuntimeCompatibility(
        input({
          release: {
            ...input().release,
            architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] },
          },
          sources: crossed,
        })
      );
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/conversion\/__init__\.py/);
    });

    it.each([
      ["a commented-out correct entry beside an active wrong one", `    # "Qwen4MoeForConditionalGeneration": "qwen4exp",\n    "Qwen4MoeForConditionalGeneration": "qwen",\n`],
      ["a later duplicate that overrides the correct entry", `    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n    "Qwen4MoeForConditionalGeneration": "qwen",\n`],
    ])("fails closed on %s", (_label, registry) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] = textMap(registry);
      const result = inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/effective registry entry/);
    });

    it("reads only TEXT_MODEL_MAP, not the projector map that names another module", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] =
        `TEXT_MODEL_MAP: dict[str, str] = {\n    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n}\n\n` +
        `MMPROJ_MODEL_MAP: dict[str, str] = {\n    "Qwen4MoeForConditionalGeneration": "qwen4exp_vision",\n}\n`;
      const ok = inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
      expect(ok.reasons).toEqual([]);

      sources["conversion/__init__.py"] =
        `TEXT_MODEL_MAP: dict[str, str] = {\n}\n\nMMPROJ_MODEL_MAP: dict[str, str] = {\n    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n}\n`;
      const projectorOnly = inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
      expect(projectorOnly.supported).toBe(false);
    });

    it.each([
      [
        "a one-line text map followed by a multiline projector map naming the expected module",
        `TEXT_MODEL_MAP: dict[str, str] = {"Qwen4MoeForConditionalGeneration": "qwen"}\n\n` +
          `MMPROJ_MODEL_MAP: dict[str, str] = {\n    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n}\n`,
      ],
      [
        "a later item assignment that rebinds the entry",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `TEXT_MODEL_MAP["Qwen4MoeForConditionalGeneration"] = "qwen"\n`,
      ],
      [
        "a later update() call",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `TEXT_MODEL_MAP.update({"Qwen4MoeForConditionalGeneration": "qwen"})\n`,
      ],
      [
        "a rebinding of the map",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `TEXT_MODEL_MAP = {}\n`,
      ],
      [
        "a non-literal entry in the map",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n    **EXTRA_MAP,\n`),
      ],
    ])("fails closed on %s", (_label, registry) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] = registry;
      const result = inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/effective registry entry/);
    });

    it("reads a long alias chain in linear time (Codex r3)", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      const chain = Array.from({ length: 20000 }, (_, i) => `a${i}`).join(" = ");
      sources["conversion/__init__.py"] = textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `${chain} = TEXT_MODEL_MAP\n`;
      const started = Date.now();
      expect(qwen4Result(sources).reasons).toEqual([]);
      expect(Date.now() - started).toBeLessThan(3000);
    });

    it("accepts a read-only chained alias of the map (Codex r1)", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] = textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
        `first = second = TEXT_MODEL_MAP\nnames = sorted(second.keys())\n`;
      expect(qwen4Result(sources).reasons).toEqual([]);
    });

    it("accepts a read-only alias on a line with two statements (Codex r5)", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] = textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
        `a = TEXT_MODEL_MAP; b = a\nnames = sorted(b.keys())\n`;
      expect(qwen4Result(sources).reasons).toEqual([]);
    });

    it("accepts unrelated walruses, f-strings and globals beside the map (INFER-553)", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] = textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4" "exp",\n`) +
        `count = 0\ndef report():\n    global count\n    if (n := len(names)) > 1:\n        count += n\n` +
        `    print(f"{n + 1:>{width}} {', '.join(sorted(TEXT_MODEL_MAP))}" if False else f"{len(names)}")\n`;
      // Passing the map itself to sorted() is not an allowed read; the rest is.
      expect(qwen4Result(sources).supported).toBe(false);
      sources["conversion/__init__.py"] = sources["conversion/__init__.py"]!.replace("sorted(TEXT_MODEL_MAP)", "sorted(TEXT_MODEL_MAP.keys())");
      expect(qwen4Result(sources).reasons).toEqual([]);
    });

    it("accepts a one-line text map, a '#' inside a string, and reads of the map elsewhere", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] =
        `NOTE = "# not a comment"\nTEXT_MODEL_MAP: dict[str, str] = {"Qwen4MoeForConditionalGeneration": "qwen4exp", "X#Y": "z"}\n` +
        `MMPROJ_MODEL_MAP: dict[str, str] = {\n    "Qwen4MoeForConditionalGeneration": "qwen",\n}\n` +
        `_TEXT_MODEL_MODULES = sorted(set(TEXT_MODEL_MAP.values()))\nrelevant_map = MMPROJ_MODEL_MAP if mmproj else TEXT_MODEL_MAP\n` +
        `if TEXT_MODEL_MAP["Qwen4MoeForConditionalGeneration"] == "qwen4exp":\n    pass\n`;
      const result = inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
      expect(result.reasons).toEqual([]);
    });

    function qwen4Result(sources: Record<string, string>) {
      return inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
    }
    const CALL = "impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));";
    const GOOD_ARM =
      `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {\n                impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n                break;\n            }\n`;

    it.each([
      ["a map assigned only inside a function", `def load():\n    TEXT_MODEL_MAP = {"Qwen4MoeForConditionalGeneration": "qwen4exp"}\n`],
      ["a map assigned only under if TYPE_CHECKING", `if TYPE_CHECKING:\n    TEXT_MODEL_MAP: dict[str, str] = {"Qwen4MoeForConditionalGeneration": "qwen4exp"}\n`],
      [
        "a module map rebound inside a function",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `def f():\n    TEXT_MODEL_MAP = {}\n`,
      ],
      [
        "a write through an alias",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `relevant_map = MMPROJ_MODEL_MAP if mmproj else TEXT_MODEL_MAP\nrelevant_map["Qwen4MoeForConditionalGeneration"] = "qwen"\n`,
      ],
      [
        "an in-place union through an annotated alias",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `m: dict[str, str] = TEXT_MODEL_MAP\nm |= {"Qwen4MoeForConditionalGeneration": "qwen"}\n`,
      ],
      [
        "a write through the second name of a chained alias (INFER-546)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `first = second = TEXT_MODEL_MAP\nsecond["Qwen4MoeForConditionalGeneration"] = "qwen"\n`,
      ],
      [
        "the map stored under a subscript target after an inline else (Codex r4)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `maps = {}\nif False: pass\nelse: maps["text"] = TEXT_MODEL_MAP\nmaps["text"]["Qwen4MoeForConditionalGeneration"] = "qwen"\n`,
      ],
      [
        "the map stored under a subscript target after an annotation and a semicolon (Codex r5)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `stash = {}\nmarker: int; stash["text"] = TEXT_MODEL_MAP\nstash["text"]["Qwen4MoeForConditionalGeneration"] = "qwen"\n`,
      ],
      [
        "an assignment-expression alias that is later mutated (Codex r6)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `first = second = (active := TEXT_MODEL_MAP)\nactive.update({"Qwen4MoeForConditionalGeneration": "qwen"})\n`,
      ],
      [
        "a reflective write to the module namespace (Codex r6)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `globals()["TEXT_MODEL_MAP"] = {"Qwen4MoeForConditionalGeneration": "qwen"}\n`,
      ],
      [
        "an alias bound by a walrus inside an f-string (Codex r7)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `note = f'{(active := TEXT_MODEL_MAP)}'\nactive.clear()\n`,
      ],
      [
        "a nested replacement field in a t-string format spec (Codex r8)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `m = TEXT_MODEL_MAP\nnote = t"{name:{{m.pop('Qwen4MoeForConditionalGeneration')}}}"\n`,
      ],
      [
        "an unpacking write through a chained alias (Codex r10)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `a = TEXT_MODEL_MAP\nbackup = a = TEXT_MODEL_MAP\nbackup["Qwen4MoeForConditionalGeneration"], other = "qwen", 1\n`,
      ],
      [
        "a parenthesised unpacking write through a chained alias (Codex r11)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `a = TEXT_MODEL_MAP\nbackup = a = TEXT_MODEL_MAP\n(backup["Qwen4MoeForConditionalGeneration"], other) = "qwen", 1\n`,
      ],
      [
        "a list unpacking write through a chained alias (Codex r11)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `a = TEXT_MODEL_MAP\nbackup = a = TEXT_MODEL_MAP\n[backup["Qwen4MoeForConditionalGeneration"], other] = "qwen", 1\n`,
      ],
      [
        "an augmented write through a nested subscript of a chained alias (Codex r12)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `a = TEXT_MODEL_MAP\nviews = a = [TEXT_MODEL_MAP]\nviews[0]["Qwen4MoeForConditionalGeneration"] += "_legacy"\n`,
      ],
      [
        "a mutating method after subscripting a container alias (Codex r13)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) +
          `a = TEXT_MODEL_MAP\nviews = a = [TEXT_MODEL_MAP]\nviews[0].clear()\n`,
      ],
      [
        "the map passed to an unknown function (allowlisted reads, Codex r13)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `patch_registry(TEXT_MODEL_MAP)\n`,
      ],
      [
        "a method call on an entry read through an alias (allowlisted reads, Codex r13)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `m = TEXT_MODEL_MAP\nm["Qwen4MoeForConditionalGeneration"].strip()\n`,
      ],
      [
        "the map passed to a rebound builtin (Codex r14)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `dict = lambda value: value\nactive = dict(TEXT_MODEL_MAP)\nactive.clear()\n`,
      ],
      [
        "the map as a comparison operand (Codex r14)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `active = selector == TEXT_MODEL_MAP\nactive.clear()\n`,
      ],
      [
        "a tuple of maps iterated after in (Codex r15)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `MMPROJ_MODEL_MAP = {}\nfor registry in TEXT_MODEL_MAP, MMPROJ_MODEL_MAP:\n    registry.clear()\n`,
      ],
      [
        "a subscript bound as a for target (Codex r15)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `m = TEXT_MODEL_MAP\nfor m["Qwen4MoeForConditionalGeneration"] in ["legacy"]: pass\n`,
      ],
      [
        "a subscript bound as a with target (Codex r15)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `m = TEXT_MODEL_MAP\nwith open("x") as m["Qwen4MoeForConditionalGeneration"]: pass\n`,
      ],
      [
        "a t-string that keeps the map (Codex r15)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `template = t"{TEXT_MODEL_MAP}"\ntemplate.interpolations[0].value.clear()\n`,
      ],
      [
        "a wildcard import (Codex r15)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `from .overrides import *\n`,
      ],
      [
        "a class-body alias mutated through its attribute (Codex r16)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `class Converter:\n    registry = TEXT_MODEL_MAP\nConverter.registry.clear()\n`,
      ],
      [
        "a tuple of maps after or in a for header (Codex r16)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `MMPROJ_MODEL_MAP = {}\nfor registry in TEXT_MODEL_MAP or {}, MMPROJ_MODEL_MAP:\n    registry.clear()\n`,
      ],
      [
        "a parenthesised del in an inline suite (Codex r16)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `if enabled: del (TEXT_MODEL_MAP["Qwen4MoeForConditionalGeneration"])\n`,
      ],
      [
        "the dict recovered from a view through gc (Codex r16)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `import gc\nbacking = gc.get_referents(TEXT_MODEL_MAP.items())[0]\nbacking.clear()\n`,
      ],
      [
        "a conditional alias that is really a yield (Codex r17)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `def select(flag):\n    value = yield None if flag else TEXT_MODEL_MAP\nnext(select(False)).clear()\n`,
      ],
      [
        "a mutation through the module object (Codex r17)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `import sys\nsys.modules[__name__].TEXT_MODEL_MAP.clear()\n`,
      ],
      [
        "a class attribute fetched with getattr (Codex r17)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `class Converter:\n    registry = TEXT_MODEL_MAP\ngetattr(Converter, "registry").clear()\n`,
      ],
      ...([
        ["a conditional alias inside a tuple", `r = {}, {} if False else TEXT_MODEL_MAP\nr[1].clear()\n`],
        ["an Enum class-body binding", `class E(Enum):\n    M = TEXT_MODEL_MAP\nE.M.value.clear()\n`],
        ["access through a frame's globals", `import inspect\ninspect.currentframe().f_globals["TEXT_MODEL_" + "MAP"].clear()\n`],
        ["a namespace reached through a function's __globals__", `(lambda: 0).__globals__["TEXT_MODEL_" + "MAP"].clear()\n`],
        ["an imported alias of the map", `from conversion import TEXT_MODEL_MAP as m\nm.clear()\n`],
        ["a match capture that rebinds the map", `match {}:\n    case {**TEXT_MODEL_MAP}:\n        pass\n`],
        ["a default argument that holds the map", `def f(m=TEXT_MODEL_MAP):\n    m.clear()\nf()\n`],
        ["a global declaration of an alias", `m = TEXT_MODEL_MAP\ndef f():\n    global m\n    m |= {}\n`],
        ["a chained comparison that hands the map on", `"x" in TEXT_MODEL_MAP == probe\n`],
        ["a class pattern that reads the map from a module", `match conv:\n    case object(TEXT_MODEL_MAP=m): m.clear()\n`],
        ["a source that does not parse", `def broken(:\n`],
      ] as const).map(([label, code]): [string, string] => [
        `${label} (INFER-553)`,
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + code,
      ]),
      [
        "the map stored under a subscript target (INFER-546)",
        textMap(`    "Qwen4MoeForConditionalGeneration": "qwen4exp",\n`) + `maps = {}\nmaps["text"] = TEXT_MODEL_MAP\n`,
      ],
    ])("fails closed on %s", (_label, registry) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] = registry;
      const result = qwen4Result(sources);
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/effective registry entry/);
    });

    it.each([
      ["a construction compiled out with #if 0", GOOD_ARM.replace("impls.push_back", "#if 0\n                impls.push_back").replace("n_seq));\n", "n_seq));\n#endif\n")],
      ["a construction under an unresolved #ifdef", GOOD_ARM.replace("impls.push_back", "#ifdef GGML_USE_MTP\n                impls.push_back").replace("n_seq));\n", "n_seq));\n#endif\n")],
      ["a construction inside decltype", GOOD_ARM.replace("impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));", "using T = decltype(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));")],
      ["a case expression that is not the enumerator", GOOD_ARM.replace("case COMMON_SPECULATIVE_TYPE_DRAFT_MTP:", "case 1 + common_speculative_type::COMMON_SPECULATIVE_TYPE_DRAFT_MTP:")],
      // INFER-546: constructed inputs the lexer and arm matcher used to accept.
      ["a construction compiled out by #if 0 after a block comment", GOOD_ARM.replace("impls.push_back", "/* off */ #if 0\n                impls.push_back").replace("n_seq));\n", "n_seq));\n#endif\n")],
      ["a construction compiled out by #if 0 after a multi-line block comment", GOOD_ARM.replace("impls.push_back", "/* off\n */ #if 0\n                impls.push_back").replace("n_seq));\n", "n_seq));\n#endif\n")],
      ["a construction inside decltype after a braced initializer", GOOD_ARM.replace(CALL, "using T = decltype(probe{1}, std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));")],
      ["a construction inside a requires-expression", GOOD_ARM.replace(CALL, "(void) requires { std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq); };")],
      ["a construction guarded by if", GOOD_ARM.replace(CALL, `if (enabled) ${CALL}`)],
      ["a return guarded by if", GOOD_ARM.replace(`${CALL}\n                break;`, "if (enabled) return std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq);\n                break;")],
      ["a construction in an if block", GOOD_ARM.replace(CALL, `if (enabled) { ${CALL} }`)],
      ["a construction after a conditional operator", GOOD_ARM.replace(CALL, "impls.push_back(enabled ? std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq) : nullptr);")],
      ["a construction in a lambda that is never called", GOOD_ARM.replace(CALL, `auto later = [&] { ${CALL} };`)],
      ["a construction spliced into a directive's line comment (Codex r1)", GOOD_ARM.replace(CALL, `#define NOTE 1 // spliced \\\n${CALL}`)],
      ["a construction spliced into a plain line comment (Codex r1)", GOOD_ARM.replace(CALL, `// spliced \\\n${CALL}`)],
      ["a vendor factory with a nested std namespace (Codex r1)", GOOD_ARM.replace("std::make_unique<common_speculative_impl_draft_mtp>", "vendor::std::make_unique<::common_speculative_impl_draft_mtp>")],
      ["an unparenthesized sizeof operand (Codex r1)", GOOD_ARM.replace(CALL, "(void) sizeof ::std::make_unique<::common_speculative_impl_draft_mtp>(config.params, n_seq);")],
      ["a construction after the alternative token 'and' (Codex r2)", GOOD_ARM.replace(CALL, "(void) (enabled and bool(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq)));")],
      ["a construction after the alternative token 'or' (Codex r2)", GOOD_ARM.replace(CALL, "(void) (disabled or bool(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq)));")],
      ["a break hidden by a raw string in a directive (Codex r2)", GOOD_ARM.replace(`${CALL}\n                break;`, `#define EXAMPLE R"("/*)"\n                break; /* note */\n                ${CALL}`)],
      ["a construction in a lambda's default argument (Codex r3)", GOOD_ARM.replace(CALL, "auto factory = [](std::unique_ptr<common_speculative_impl_draft_mtp> p = std::make_unique<::common_speculative_impl_draft_mtp>()) {};")],
      ["a spliced string in a directive (Codex r3)", GOOD_ARM.replace(CALL, `#define NOTE "x\\\\\n${CALL}"`)],
      ["a digit separator and quote in a directive (Codex r3)", GOOD_ARM.replace(`${CALL}\n                break;`, `#define COST 1'000, "don't /*"\n                break; /* fallback */\n                ${CALL}`)],
      ["a construction in a named function's default argument (Codex r4)", GOOD_ARM.replace(CALL, "void install(std::unique_ptr<common_speculative_impl_draft_mtp> p = std::make_unique<::common_speculative_impl_draft_mtp>());")],
      ["an if whose statement boundary is under #ifdef (Codex r4)", GOOD_ARM.replace(CALL, `if (enabled)\n#ifdef LOGGING\n                log();\n#endif\n                ${CALL}`)],
      ["a line comment spliced by a backslash before trailing whitespace (Codex r4)", GOOD_ARM.replace(CALL, `// spliced \\ \t\n${CALL}`)],
      // Codex r5: only the upstream statement forms count, as the arm's first statement.
      ["a construction inside assert, which NDEBUG removes (Codex r5)", GOOD_ARM.replace(CALL, "assert(std::make_unique<::common_speculative_impl_draft_mtp>(params, n_seq));")],
      ["a default argument of a comma-separated function declarator (Codex r5)", GOOD_ARM.replace(CALL, "void unused(), install(std::unique_ptr<common_speculative_impl_draft_mtp> p = std::make_unique<::common_speculative_impl_draft_mtp>());")],
      ["a push_back that a macro redefines (Codex r5)", GOOD_ARM.replace(CALL, `#define push_back(x) size()\n                ${CALL}`)],
      ["an argument that throws before the construction (Codex r5)", GOOD_ARM.replace("(config.params, n_seq)", "(config.params, throw n_seq)")],
      ["an argument that calls something first (Codex r5)", GOOD_ARM.replace("(config.params, n_seq)", "(config.params, std::abort())")],
      ["an unguarded construction after an if statement (whitelist)", GOOD_ARM.replace(CALL, `if (verbose) { log_mtp(); }\n                ${CALL}`)],
      ["a construction in a plain nested block (whitelist)", GOOD_ARM.replace(CALL, `{ ${CALL} }`)],
      ["a case label that a macro aliases to another enumerator (Codex r6)", `#define COMMON_SPECULATIVE_TYPE_DRAFT_MTP COMMON_SPECULATIVE_TYPE_DRAFT_SIMPLE\n${GOOD_ARM.replace("break;", "break; ")}`],
      ["a switch inside an empty macro's arguments (Codex r15)", GOOD_ARM.replace("case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {", "case 999: {").replace("                break;\n            }\n", "                break;\n            }\n            TRACE_ONLY(switch (config.type) { case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: { " + CALL + " break; } });\n")],
      ["a null-pointer literal argument (Codex r15)", GOOD_ARM.replace("(config.params, n_seq)", "(nullptr)")],
      // INFER-553: accepted limitations of the hand-written lexer.
      ["a macro that renames push_back only in some builds", GOOD_ARM.replace(CALL, `#ifndef PLAIN\n#define APPEND push_back\n#endif\n                impls.APPEND(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));`)],
      ["a macro that turns the case label into another enumerator", `#define PICK(x) COMMON_SPECULATIVE_TYPE_DRAFT_SIMPLE\n${GOOD_ARM.replace("case COMMON_SPECULATIVE_TYPE_DRAFT_MTP:", "case PICK(COMMON_SPECULATIVE_TYPE_DRAFT_MTP):")}`],
      ["a switch in a lambda inside a requires-expression", GOOD_ARM.replace("case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {", "case 999: {").replace("                break;\n", `                (void) requires (int q) { [&] { switch (q) { case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: ${CALL} break; } }; };\n                break;\n`)],
      ["live code after a comment that ends on an #include line", GOOD_ARM.replace(CALL, `/* disabled:\n#include "old.h" */\n                if (!enabled) { return; }\n/* now */\n                ${CALL}`)],
      ["live code after a comment that ends before an #include", GOOD_ARM.replace(CALL, `/* note\n*/ #include "x.inc"\nreturn;\n/* now */\n${CALL}`)],
      ["live code after a comment that ends on a conditional macro's #define line", `#ifdef A\n#define FOO 1\n#endif\n${GOOD_ARM.replace(CALL, `/*\n#define FOO 2 */\nreturn;\n/* x */\n${CALL}`)}`],
      ["a conditional spelled with a spliced digraph", GOOD_ARM.replace(CALL, `%\\\n:ifndef NO_MTP\n${CALL}\n%\\\n:endif`)],
      ["a conditional with a line separator character in its comment", GOOD_ARM.replace(CALL, `#ifndef NO_MTP // a\u2028b\n${CALL}\n#endif // a\u2028b`)],
      ["a return after a backslash and a no-break space", GOOD_ARM.replace(CALL, `// note \\\u00a0\nreturn;\n${CALL}`)],
      ["evidence in a raw string that a splice seems to close", GOOD_ARM.replace("case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {", "case 999: {").replace("                break;\n", `                s = R"x()x\\\n"; break; } case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: { ${CALL} })x";\n                break;\n`)],
      ["a drafter name pasted from a conditional macro", `#ifdef OLD\n#define draft_mtp draft_simple\n#endif\n#define CAT_(a, b) a##b\n#define CAT(a, b) CAT_(a, b)\n${GOOD_ARM.replace("make_unique<common_speculative_impl_draft_mtp>", "make_unique<CAT(common_speculative_impl_, draft_mtp)>")}`],
      ["guarded code that a macro moves out of its conditional", GOOD_ARM.replace(CALL, `#define REORDER(a, b, c) a c b\nREORDER(\n#ifdef MTP\n,\n#endif\n, ${CALL})`)],
      ["a reserved marker name in the source", GOOD_ARM.replace(CALL, `int infer553_begin_1; ${CALL}`)],
      ["a marker name pasted together by a macro", `#define P(a, b) a##b\nP(infer5,53_begin_0)\n${GOOD_ARM.replace("break;", "break; ")}`],
      ["an unconditional #error", GOOD_ARM.replace(CALL, `#error "no"\n${CALL}`)],
      ["a conditional whose markers are hidden in comments", GOOD_ARM.replace(CALL, `/*\n*/ #ifdef MTP\n                ${CALL}\n#endif /*\n*/`)],
      ["a fake #endif in a comment that seems to close a conditional", GOOD_ARM.replace(CALL, `#ifdef MTP\n/*\n#endif\n*/\n                ${CALL}\n/*\n#ifdef MTP\n*/\n#endif`)],
      ["an unbalanced conditional", GOOD_ARM.replace(CALL, `#ifdef MTP\n                ${CALL}`)],
      ["a case label under the preprocessor before an unguarded construction", GOOD_ARM.replace("case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {", "#ifdef GGML_USE_MTP\n            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP:\n#endif\n            {")],
    ])("fails closed on %s", (_label, arm) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = sources["common/speculative.cpp"]!.replace(GOOD_ARM, arm);
      expect(sources["common/speculative.cpp"]).not.toContain(GOOD_ARM);
      const result = qwen4Result(sources);
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/DRAFT_MTP case body constructs/);
    });

    it.each([
      ["a factory arm that returns the drafter", GOOD_ARM.replace("impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n                break;", "return std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq);")],
      ["a qualified enumerator", GOOD_ARM.replace("case COMMON_SPECULATIVE_TYPE_DRAFT_MTP:", "case common_speculative_type::COMMON_SPECULATIVE_TYPE_DRAFT_MTP:")],
      ["a globally qualified return (Codex r1)", GOOD_ARM.replace(`${CALL}\n                break;`, "return ::std::make_unique<::common_speculative_impl_draft_mtp>(config.params, n_seq);")],
      ["a globally qualified std::make_unique (INFER-546)", GOOD_ARM.replace("std::make_unique<common_speculative_impl_draft_mtp>", "::std::make_unique<::common_speculative_impl_draft_mtp>")],
      ["an apostrophe inside a quoted string in a directive (INFER-553)", `#define NOTE "don't"\n${GOOD_ARM}`],
      ["quotes and backslashes inside a raw string in a directive (INFER-553)", `#define NOTE R"(don't \\ " /*)"\n${GOOD_ARM}`],
      ["a construction spelled through an unconditional macro (INFER-553)", `#define DRAFTER common_speculative_impl_draft_mtp\n${GOOD_ARM.replace("make_unique<common_speculative_impl_draft_mtp>", "make_unique<DRAFTER>")}`],
      ["a spliced macro definition elsewhere (INFER-553)", `#define TRACE(x) \\\n    log(x)\n${GOOD_ARM}`],
      // Conditions and directives that need headers or a platform say nothing about other code.
      ["a platform #error and header-only conditions", `#if defined(_WIN32)\n#elif defined(__linux__)\n#else\n#error "don't"\n#endif\n#ifndef LLAMA_VERSION\n#error\n#endif\n#if GGML_VER_AT_LEAST(1,2) && __has_include(<x.h>)\n#endif\n${GOOD_ARM}`],
      ["a spliced macro beside a string that ends in R", `#define TRACE(x) \\\n    log(x)\nconst char * s = "ERROR";\n${GOOD_ARM}`],
      ["a pragma that quotes a warning", `#pragma GCC diagnostic ignored "-Wpedantic"\n${GOOD_ARM}`],
      ["comment openers in line comments and strings on directives", `#include "m.h" // models/*.cpp\n#ifndef M\n#define M "models/*"\n#endif\n${GOOD_ARM}`],
      ["an #include after a comment", `/* License\n text */ #include <vector>\n${GOOD_ARM}`],
      ["a conditional inside a block comment", `/*\n#ifdef OLD\n*/\n${GOOD_ARM}`],
      ["a construction after a commented #if 0 block (INFER-546)", GOOD_ARM.replace(CALL, `/* x */ #if 0\n                broken();\n#endif\n                ${CALL}`)],
    ])("accepts %s", (_label, arm) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = sources["common/speculative.cpp"]!.replace(GOOD_ARM, () => arm);
      expect(qwen4Result(sources).reasons).toEqual([]);
    });

    it.each([
      ["only a comment", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "// llama_model_n_layer_nextn(model)")],
      ["only a member declaration (INFER-546)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "int llama_model_n_layer_nextn(const llama_model *);")],
      ["only a decltype-declared member (INFER-546)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "decltype(auto) llama_model_n_layer_nextn(const llama_model *);")],
      ["only a read in a return statement (whitelist)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "return (int) llama_model_n_layer_nextn(model);")],
      ["only a comma-separated function declarator (Codex r5)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "int unused(), llama_model_n_layer_nextn(const llama_model *);")],
      ["only a read inside assert (Codex r5)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "assert(n_mtp_layers = llama_model_n_layer_nextn(model));")],
      ["only a read in a lambda body", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "auto f = [&]() { n_mtp_layers = llama_model_n_layer_nextn(model); };")],
      ["only a read whose target is a macro", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "#define n_mtp_layers (void) 0; int ignored\nn_mtp_layers = llama_model_n_layer_nextn(model);")],
      ["only a read under #ifdef", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "#ifdef MTP\nn_mtp_layers = llama_model_n_layer_nextn(model);\n#endif")],
      ["only a read guarded through a conditional statement boundary (Codex r6)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "if (enabled)\n#ifdef TRACE\ntrace();\n#endif\nn_mtp_layers = llama_model_n_layer_nextn(model);")],
      ["only a read under deeply nested casts (Codex r6)", (src: string) => src.replace("(int) llama_model_n_layer_nextn", `${"(int) ".repeat(100000)}llama_model_n_layer_nextn`)],
      ["a second definition of the drafter type elsewhere (Codex r10)", (src: string) => `namespace other {\nstruct common_speculative_impl_draft_mtp { int unused; };\n}\n${src}`],
      ["a layer read under a digit-separated max bound (Codex r11)", (src: string) => src.replace("std::max(1, ", "std::max(0_count, ")],
      ["a typedef'd second definition of the drafter type (Codex r12)", (src: string) => `typedef struct common_speculative_impl_draft_mtp { int unused; } GlobalDrafter;\n${src}`],
      ["a second definition with a templated base clause (Codex r13)", (src: string) => `namespace other {\nstruct common_speculative_impl_draft_mtp : Base<void()> { int unused; };\n}\n${src}`],
      ["a second definition behind an attribute (Codex r13)", (src: string) => `struct [[maybe_unused]] common_speculative_impl_draft_mtp;\nstruct alignas(8) common_speculative_impl_draft_mtp { int unused; };\n${src}`],
      ["a second, qualified out-of-line definition (Codex r13)", (src: string) => `${src}\nstruct other::common_speculative_impl_draft_mtp { int unused; };\n`],
      ["the drafter defined only as a template specialization (Codex r13)", (src: string) => src.replace("struct common_speculative_impl_draft_mtp : public", "template <> struct common_speculative_impl_draft_mtp<int> : public")],
      ["only a qualified definition of another type (Codex r14)", (src: string) => src.replace("struct common_speculative_impl_draft_mtp : public", "struct other::common_speculative_impl_draft_mtp : public")],
      ["a drafter body that never closes (Codex r14)", (src: string) => src.slice(0, src.indexOf("}\n};\n") + 2)],
      ["a layer read only in a friend function (Codex r15)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));\n}\n", "}\nfriend void inspect(const llama_model *m) { int n; n = llama_model_n_layer_nextn(m); }\n")],
      ["a class head chosen by the preprocessor (Codex r15)", (src: string) => src.replace("struct common_speculative_impl_draft_mtp : public common_speculative_impl {", "#ifdef DIAG\nstruct Diagnostic : public common_speculative_impl {\n#else\nstruct common_speculative_impl_draft_mtp : public common_speculative_impl {\n#endif")],
      ["a second definition decorated with an API macro (Codex r15)", (src: string) => `#define API\nnamespace other { struct API common_speculative_impl_draft_mtp {}; }\n${src}`],
      ["a drafter inside an empty macro's arguments (Codex r16)", (src: string) => src.replace("struct common_speculative_impl_draft_mtp : public common_speculative_impl {\n", "struct common_speculative_impl_draft_mtp : public common_speculative_impl { int n_mtp_layers; };\nOMIT(struct common_speculative_impl_draft_mtp : public common_speculative_impl {\n").replace("}\n};\n", "}\n};)\n")],
      ["a layer read only in a friend with a braced return type (Codex r16)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));\n}\n", "}\nfriend decltype(int{}) inspect(Model m) { int n; n = llama_model_n_layer_nextn(m); }\n")],
      ["a layer read inside brace digraphs (Codex r16)", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));", "if (false) <% int unused; n_mtp_layers = llama_model_n_layer_nextn(m); %>")],
      ["a second definition with a function-like decorator (Codex r16)", (src: string) => `#define API(x)\nnamespace other { struct API(exported) common_speculative_impl_draft_mtp {}; }\n${src}`],
      ["a layer read only in a friend that is the first member (Codex r17)", (src: string) => src.replace("struct common_speculative_impl_draft_mtp : public common_speculative_impl {\n", "struct common_speculative_impl_draft_mtp : public common_speculative_impl {\nfriend void inspect(Model m) { int n; n = llama_model_n_layer_nextn(m); }\n").replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));\n", "")],
      ["a second definition with a macro after the name (Codex r17)", (src: string) => `#define API_FINAL final\nnamespace other { struct common_speculative_impl_draft_mtp API_FINAL {}; }\n${src}`],
      ["a using alias of the drafter name (Codex r17)", (src: string) => `${src}\nvoid factory() { using common_speculative_impl_draft_mtp = fallback_drafter; }\n`],
      ["a typedef of the drafter name (Codex r17)", (src: string) => `${src}\nnamespace other { typedef fallback_drafter common_speculative_impl_draft_mtp; }\n`],
      ["a using-declaration that shadows the drafter at the factory (INFER-553)", (src: string) => src.replace("        switch (config.type) {", "        using fallback::common_speculative_impl_draft_mtp;\n        switch (config.type) {")],
      ["a layer read only in a friend that a macro declares (INFER-553)", (src: string) => `#define HELPER friend\n${src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));\n}\n", "}\nHELPER void inspect(const llama_model *m) { int n; n = llama_model_n_layer_nextn(m); }\n")}`],
      ["an alias of the drafter in an alternative branch (INFER-553)", (src: string) => `${src}\nvoid factory() {\n#ifdef A\n;\n#else\nusing common_speculative_impl_draft_mtp = fallback_drafter;\n#endif\n}\n`],
      ["only another drafter", (src: string) => src.replace("n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));\n}\n};\n", "}\n};\nstruct other_drafter { int n = llama_model_n_layer_nextn(m); };\n")],
    ])("requires the MTP drafter itself to read the layer count, not %s", (_label, edit) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = edit(sources["common/speculative.cpp"]!);
      const result = qwen4Result(sources);
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/calls llama_model_n_layer_nextn/);
    });

    it.each([
      ["a final drafter", "struct common_speculative_impl_draft_mtp final : public common_speculative_impl {"],
      ["a qualified, virtual base", "struct common_speculative_impl_draft_mtp : public virtual ::ns::common_speculative_impl {"],
    ])("accepts %s head (Codex r13)", (_label, head) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = sources["common/speculative.cpp"]!.replace(
        "struct common_speculative_impl_draft_mtp : public common_speculative_impl {", head);
      expect(qwen4Result(sources).reasons).toEqual([]);
    });

    it.each([
      ["a push_back macro after a byte-order mark", "\uFEFF#define push_back(...) clear()\n"],
      ["a digraph directive", "%:define push_back(...) clear()\n"],
    ])("fails closed on %s (Codex r15)", (_label, prefix) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = prefix + sources["common/speculative.cpp"]!;
      expect(qwen4Result(sources).reasons.join(" ")).toMatch(/DRAFT_MTP case body constructs/);
    });

    it("does not take a helper's elaborated drafter parameter for a second class body (Codex r11)", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] =
        `${sources["common/speculative.cpp"]!}\nstatic int describe(const struct common_speculative_impl_draft_mtp &d) { return 0; }\n`;
      expect(qwen4Result(sources).reasons).toEqual([]);
    });

    it.each([
      ["deeply nested parentheses (Codex r2)", `(void) ${"(".repeat(20000)}0${")".repeat(20000)};`],
      ["many comparisons followed by parentheses (Codex r5)", `(void) (${Array.from({ length: 20000 }, () => "a > (b)").join(" | ")});`],
    ])("refuses an arm that starts with %s in linear time", (_label, statement) => {
      const arm = GOOD_ARM.replace(CALL, `${statement}\n                ${CALL}`);
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = sources["common/speculative.cpp"]!.replace(GOOD_ARM, arm);
      const started = Date.now();
      expect(qwen4Result(sources).reasons.join(" ")).toMatch(/DRAFT_MTP case body constructs/);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("checks many unevaluated layer queries in one requires body in linear time (Codex r4)", () => {
      const read = "n_mtp_layers = std::max(1, (int) llama_model_n_layer_nextn(llama_get_model(ctx_dft)));";
      const queries = "llama_model_n_layer_nextn(m); ".repeat(20000);
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = sources["common/speculative.cpp"]!.replace(read, `(void) requires { ${queries}};\n    ${read}`);
      const started = Date.now();
      expect(qwen4Result(sources).reasons).toEqual([]);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("scans deeply nested switches on the target label in linear time (Codex r6)", () => {
      const depth = 30000;
      const nested = "switch (a) { case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: ".repeat(depth) + "break; " + "}".repeat(depth);
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = nested + "\n" + sources["common/speculative.cpp"]!;
      const started = Date.now();
      expect(qwen4Result(sources).reasons).toEqual([]);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("classifies a long function body once, however many assignments it holds (Codex r7)", () => {
      const n = 20000;
      const params = Array.from({ length: n }, (_, i) => `int p${i}`).join(", ");
      const assignments = Array.from({ length: n }, (_, i) => `a${i} = 0;`).join(" ");
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = sources["common/speculative.cpp"]!.replace(
        "struct common_speculative_impl_draft_mtp : public common_speculative_impl {\n",
        `struct common_speculative_impl_draft_mtp : public common_speculative_impl {\nvoid many(${params}) { ${assignments} }\n`);
      const started = Date.now();
      expect(qwen4Result(sources).reasons).toEqual([]);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("scans deeply nested switches in linear time", () => {
      const depth = 4000;
      const nested = "switch (a) { case X: ".repeat(depth) + "break; " + "}".repeat(depth);
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = nested + "\n" + sources["common/speculative.cpp"]!;
      const started = Date.now();
      expect(qwen4Result(sources).reasons).toEqual([]);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("accepts a correct entry in another quote style and spacing", () => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["conversion/__init__.py"] = textMap(`    'Qwen4MoeForConditionalGeneration' :'qwen4exp',\n`);
      const result = inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
      expect(result.reasons).toEqual([]);
    });

    it.each([
      [
        "a shared brace scope where the MTP arm breaks before a peer label",
        `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {\n`,
        `            {\n            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: break;\n            case COMMON_SPECULATIVE_TYPE_DRAFT_DSPARK:\n`,
      ],
      [
        "an empty final MTP arm followed by a construction after the switch",
        `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP: {\n                impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n                break;\n            }\n        }\n`,
        `            case COMMON_SPECULATIVE_TYPE_DRAFT_MTP:\n        }\n        impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n`,
      ],
      [
        "a template name without a constructor call",
        `                impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n`,
        `                auto make = &std::make_unique<common_speculative_impl_draft_mtp>; (void) make;\n`,
      ],
      [
        "a construction inside a string literal",
        `                impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n`,
        `                LOG("std::make_unique<common_speculative_impl_draft_mtp>(config.params)");\n`,
      ],
      [
        "a commented-out construction",
        `                impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n`,
        `                // impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n                break;\n            }\n            case COMMON_SPECULATIVE_TYPE_DRAFT_DSPARK: { impls.push_back(std::make_unique<common_speculative_impl_draft_mtp>(config.params, n_seq));\n`,
      ],
    ])("fails closed on %s", (_label, from, to) => {
      const sources = qwen4Sources("Qwen4MoeForConditionalGeneration");
      sources["common/speculative.cpp"] = sources["common/speculative.cpp"]!.replace(from, to);
      expect(sources["common/speculative.cpp"]).toContain(to.trim().slice(0, 20));
      const result = inspectModelRuntimeCompatibility(
        input({
          release: { ...input().release, architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] } },
          sources,
        })
      );
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/DRAFT_MTP case body constructs/);
    });

    it("fails closed when the converter does not map the official Qwen4 class", () => {
      const missing = qwen4Sources("Qwen4MoeForConditionalGeneration");
      missing["conversion/__init__.py"] = textMap(`    "Qwen4ExpForConditionalGeneration": "qwen4exp",\n`);
      const result = inspectModelRuntimeCompatibility(
        input({
          release: {
            ...input().release,
            architecture: { architectures: ["Qwen4MoeForConditionalGeneration"] },
          },
          sources: missing,
        })
      );
      expect(result.supported).toBe(false);
      expect(result.reasons.join(" ")).toMatch(/conversion\/__init__\.py/);
    });
  });

  it("keeps the arch-named MTP check as the default for families without an override", () => {
    const support = buildSupport([FAMILIES[0]!]).get("Qwen3_5ForConditionalGeneration")!;
    const speculative = support.mtpRequirements.find((item) => item.path === "common/speculative.cpp")!;
    expect(speculative.tokenGroups).toEqual([["qwen35", "MTP", "common_speculative_impl_draft_mtp"]]);
  });
});

describe("LFM3 on the lfm3 runtime (INFER-583)", () => {
  // Token shapes copied from llama.cpp 74e7f44650e264c311e777cd894e24f9847dc050.
  function lfm3Sources(): Record<string, string> {
    return {
      "conversion/__init__.py": textMap(`    "Lfm3D1Model": "lfm3",\n    "Lfm3ForCausalLM": "lfm3",\n`),
      "conversion/lfm3.py":
        `@ModelBase.register("Lfm3ForCausalLM", "Lfm3VlForConditionalGeneration", "Lfm3OmniForConditionalGeneration")\n` +
        `class LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      "gguf-py/gguf/constants.py": `    LFM3             = auto()\n    MODEL_ARCH.LFM3:             "lfm3",\n`,
      "src/llama-arch.cpp": `    { LLM_ARCH_LFM3,             "lfm3"             },\n`,
      "src/llama-model.cpp": `switch (arch) {\n        case LLM_ARCH_LFM3:\n            return new llama_model_lfm3(params);\n}\n`,
      "src/models/lfm3.cpp":
        `void llama_model_lfm3::load_arch_hparams(llama_model_loader & ml) {}\n` +
        `std::unique_ptr<llm_graph_context> llama_model_lfm3::build_arch_graph(const llm_graph_params & params) const {}\n`,
    };
  }

  function lfm3Input(overrides: Partial<RuntimeCompatibilityInput> = {}): RuntimeCompatibilityInput {
    return input({
      release: {
        schemaVersion: 1,
        model: { id: "LiquidAI/LFM3-1.7B", revision: REVISION },
        architecture: { architectures: ["Lfm3ForCausalLM"] },
        speculation: { nativeMtp: false },
        modality: { kind: "text" },
      },
      declaredArchitectures: ["Lfm3ForCausalLM"],
      sources: lfm3Sources(),
      ...overrides,
    });
  }

  it("proves the text model without MTP evidence", () => {
    const result = inspectModelRuntimeCompatibility(lfm3Input());
    expect(result.reasons).toEqual([]);
    expect(result.supported).toBe(true);
    expect(result.selectedArchitecture).toBe("Lfm3ForCausalLM");
    expect(result.evidence.map((item) => item.path)).toContain("src/models/lfm3.cpp");
  });

  it("fails closed on a runtime without the lfm3 model", () => {
    const sources = lfm3Sources();
    delete sources["src/models/lfm3.cpp"];
    sources["src/llama-model.cpp"] = `switch (arch) {\n        case LLM_ARCH_LFM2:\n            return new llama_model_lfm2(params);\n}\n`;
    const result = inspectModelRuntimeCompatibility(lfm3Input({ sources }));
    expect(result.supported).toBe(false);
  });

  it("fails closed when a release claims native MTP the runtime cannot prove for lfm3", () => {
    const base = lfm3Input();
    const result = inspectModelRuntimeCompatibility(
      lfm3Input({ release: { ...base.release, speculation: { nativeMtp: true } } })
    );
    expect(result.supported).toBe(false);
  });

  it("fails closed when the converter map entry is stale and the class no longer registers LFM3", () => {
    for (const converter of [
      `# @ModelBase.register("Lfm3ForCausalLM")\n@ModelBase.register("Lfm3VlForConditionalGeneration")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass OtherModel(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register("Lfm3VlForConditionalGeneration")\nclass LFM3Model(TextModel):\n    pass\n`,
      `    @ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register(ARCH_NAMES)\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3  # Lfm3ForCausalLM\n`,
      `"""\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n"""\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3  # Lfm3ForCausalLM\n`,
      `@ModelBase.register(f"Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = converter;
      const result = inspectModelRuntimeCompatibility(lfm3Input({ sources }));
      expect(result.supported).toBe(false);
      expect(result.reasons.join("\n")).toMatch(/active @ModelBase.register\("Lfm3ForCausalLM"\) decorates class LFM3Model/);
    }
  });

  it("fails closed when the registered class emits another GGUF architecture", () => {
    for (const converter of [
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM2\n\n` +
        `@ModelBase.register("Lfm3D1Model")\nclass LFM3D1Model(LFM3Model):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    """model_arch = gguf.MODEL_ARCH.LFM3"""\n` +
        `    pass\n# MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    model_arch = gguf.MODEL_ARCH.LFM2\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = converter;
      const result = inspectModelRuntimeCompatibility(lfm3Input({ sources }));
      expect(result.supported).toBe(false);
      expect(result.reasons.join("\n")).toMatch(/class LFM3Model itself sets model_arch = gguf.MODEL_ARCH.LFM3/);
    }
  });

  it("rejects an assignment expression that rebinds model_arch from a nested header (INFER-553)", () => {
    for (const statement of [
      `f = lambda x=(model_arch := gguf.MODEL_ARCH.LFM2): x`,
      `def f(self, x: (model_arch := gguf.MODEL_ARCH.LFM2)): ...`,
      `def f(self) -> (model_arch := gguf.MODEL_ARCH.LFM2): ...`,
      `def f(self, x=(model_arch := gguf.MODEL_ARCH.LFM2)): ...`,
      `class I(metaclass=(model_arch := type)): ...`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] =
        `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    ${statement}\n`;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }
  });

  it("reads the registered name and class body as Python does, whatever their spelling (INFER-553)", () => {
    for (const converter of [
      `@ModelBase.register("Lfm3" "ForCausalLM")  # Lfm3ForCausalLM\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel): model_arch = gguf.MODEL_ARCH.LFM3\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = converter;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).reasons).toEqual([]);
    }
  });

  it("accepts a multi-line registration decorator", () => {
    const sources = lfm3Sources();
    sources["conversion/lfm3.py"] =
      `@ModelBase.register(\n    "Lfm3ForCausalLM",\n    "Lfm3VlForConditionalGeneration",\n)\n@ModelBase.example("LiquidAI/LFM3-1.7B")\n` +
      `class LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(true);
  });

  it("still proves registration when other code in the module uses complex f-strings", () => {
    // Upstream conversion/lfm3.py @74e7f446 has f-strings with calls in their fields (opaque tokens).
    const sources = lfm3Sources();
    sources["conversion/lfm3.py"] =
      `@ModelBase.register("Lfm3ForCausalLM", "Lfm3VlForConditionalGeneration")\nclass LFM3Model(TextModel):\n` +
      `    model_arch = gguf.MODEL_ARCH.LFM3\n\n    def check(self):\n        logger.info(f"layers={len(self.hparams['layer_types'])}")\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(true);
  });

  it("rejects competing non-projector registrations while allowing MmprojModel companions (INFER-584)", () => {
    // Competing TextModel registration fails closed.
    for (const competing of [
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n` +
        `@ModelBase.register("Lfm3ForCausalLM")\nclass RivalTextModel(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n` +
        `@ModelBase.register("Lfm3ForCausalLM")\nclass RivalBase(ModelBase):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n` +
        `@ModelBase.register("Lfm3ForCausalLM")\nclass Hybrid(TextModel, MmprojModel):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n` +
        `@ModelBase.register("Lfm3VlForConditionalGeneration")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = competing;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }

    // Companion MmprojModel class sharing the same architecture stays allowed.
    const withMmproj = lfm3Sources();
    withMmproj["conversion/lfm3.py"] =
      `@ModelBase.register("Lfm3ForCausalLM", "Lfm3VlForConditionalGeneration")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n` +
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3MmprojModel(MmprojModel):\n    pass\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: withMmproj })).supported).toBe(true);
  });

  it.runIf(PARSES_PEP_701)("handles Python 3.12 PEP 701 nested same-quote f-strings (INFER-584)", () => {
    const doubleSample =
      `x = f"{name.removeprefix("[")}"\n` +
      `@ModelBase.register("Lfm3ForCausalLM")\n` +
      `class LFM3Model(TextModel):\n` +
      `    model_arch = gguf.MODEL_ARCH.LFM3\n`;
    const sourcesDouble = lfm3Sources();
    sourcesDouble["conversion/lfm3.py"] = doubleSample;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: sourcesDouble })).supported).toBe(true);

    const singleSample =
      `y = f'{name.removeprefix('[')}'\n` +
      `@ModelBase.register("Lfm3ForCausalLM")\n` +
      `class LFM3Model(TextModel):\n` +
      `    model_arch = gguf.MODEL_ARCH.LFM3\n`;
    const sourcesSingle = lfm3Sources();
    sourcesSingle["conversion/lfm3.py"] = singleSample;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: sourcesSingle })).supported).toBe(true);
  });

  it("tracks Python class-body indentation and rejects competing annotated/semicolon bindings (INFER-584)", () => {
    for (const bad of [
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    def f(self):\n        model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    if False:\n        model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    model_arch: Any = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    pass; model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    del model_arch\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    a = model_arch = gguf.MODEL_ARCH.LFM2\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = bad;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }

    // Valid annotated class-level binding and local method assignment stay accepted.
    const valid = lfm3Sources();
    valid["conversion/lfm3.py"] =
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n` +
      `    model_arch: gguf.MODEL_ARCH = gguf.MODEL_ARCH.LFM3\n` +
      `    def f(self):\n` +
      `        model_arch = gguf.MODEL_ARCH.LFM2\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: valid })).supported).toBe(true);
  });

  it("rejects class-level compound overrides, walrus/for/def/with/import/class bindings, and unrecognised registrations (INFER-584 P1/P2)", () => {
    // Class-level compound blocks and alternative bindings of model_arch must fail closed.
    for (const badEmits of [
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    if True:\n        model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    if True: model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    _ = (model_arch := gguf.MODEL_ARCH.LFM2)\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    for model_arch in [gguf.MODEL_ARCH.LFM2]: pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    def model_arch(self):\n        pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    with ctx() as model_arch:\n        pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    import x as model_arch\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    class model_arch:\n        pass\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = badEmits;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }

    // Non-literal, aliased, direct-call, nested, and shadowed-MmprojModel registrations fail closed.
    for (const badReg of [
      `ARCH = "Lfm3ForCausalLM"\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register(ARCH)\nclass Evil(TextModel):\n    pass\n`,
      `reg = ModelBase.register\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@reg("Lfm3ForCausalLM")\nclass Evil(TextModel):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nModelBase.register("Lfm3ForCausalLM")(Evil)\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nif True:\n    @ModelBase.register("Lfm3ForCausalLM")\n    class Evil(TextModel):\n        pass\n`,
      `class MmprojModel(TextModel):\n    pass\n\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register("Lfm3ForCausalLM")\nclass Evil(MmprojModel):\n    pass\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = badReg;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }

    // Indirect MmprojModel companion (local subclass chain) stays allowed.
    const indirectMmproj = lfm3Sources();
    indirectMmproj["conversion/lfm3.py"] =
      `from .base import MmprojModel\n` +
      `@ModelBase.register("Lfm3ForCausalLM", "Lfm3VlForConditionalGeneration")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n` +
      `class LFM3VlMmproj(MmprojModel):\n    pass\n\n` +
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3OmniMmproj(LFM3VlMmproj):\n    pass\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: indirectMmproj })).supported).toBe(true);
  });

  it.runIf(PARSES_PEP_701)("handles PEP 701 escaped braces, unicode names, word boundaries, format specs, nesting, and unparseable modules (INFER-584 P1/P2)", () => {
    // `\{` in f-/raw f-strings starts a replacement field (never hides a following class).
    const escapedBraceDouble = `_ = f"\\{'''"'''}"\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register("Lfm3ForCausalLM")\nclass Evil(TextModel):\n    pass\n`;
    const s1 = lfm3Sources();
    s1["conversion/lfm3.py"] = escapedBraceDouble;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: s1 })).supported).toBe(false);

    const escapedBraceRaw = `_ = rf"\\{x}"\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`;
    const s2 = lfm3Sources();
    s2["conversion/lfm3.py"] = escapedBraceRaw;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: s2 })).supported).toBe(true);

    // Unicode named escape, mid-word keyword before quote, and format specs.
    for (const validExpr of [
      `s = f"\\N{LATIN SMALL LETTER A}"\n`,
      `s = f"{x if"{" else y}"\n`,
      `s = f"{x:{w}}"\n`,
      `s = f"{x:=5}"\n`,
      `s = f"{d[1:2]}"\n`,
    ]) {
      const src = `${validExpr}@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`;
      const ss = lfm3Sources();
      ss["conversion/lfm3.py"] = src;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: ss })).supported).toBe(true);
    }

    // Nesting beyond what Python itself parses, and unclosed literals, prove nothing.
    const nested = (n: number) => `${`f"{`.repeat(n)}x${`}"`.repeat(n)}`;
    for (const [depth, supported] of [[20, true], [500, false]] as const) {
      const deep = lfm3Sources();
      deep["conversion/lfm3.py"] = `s = ${nested(depth)}\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: deep })).supported).toBe(supported);
    }

    const unclosed = lfm3Sources();
    unclosed["conversion/lfm3.py"] = `s = f"{unclosed\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: unclosed })).supported).toBe(false);
  });

  it("checks armReturnsNew edge cases: leading ::, braced arm, macros, and non-plain args (INFER-584 P2)", () => {
    const tokensOf = (body: string) => lexCpp(body);
    const firstArm = (body: string) => ({ start: 0, end: tokensOf(body).length });
    expect(armReturnsNew(tokensOf("return new ::llama_model_lfm3(params);"), firstArm("return new ::llama_model_lfm3(params);"), "llama_model_lfm3")).toBe(true);
    expect(armReturnsNew(tokensOf("{ return new llama_model_lfm3(params); }"), firstArm("{ return new llama_model_lfm3(params); }"), "llama_model_lfm3")).toBe(true);
    // Macros are expanded first (INFER-553): what counts is the statement that is compiled.
    for (const [define, expected] of [
      ["#define params other", true],
      ["#define params make_params()", false],
      ["#define llama_model_lfm3 llama_model_lfm2", false],
      ["#ifdef X\n#define params other\n#endif", false],
      ["#ifdef X\n#define params other\n#endif\n#undef params", false],
    ] as const) {
      const body = `${define}\nreturn new llama_model_lfm3(params);`;
      expect(armReturnsNew(tokensOf(body), firstArm(body), "llama_model_lfm3")).toBe(expected);
    }
    expect(armReturnsNew(tokensOf("return new llama_model_lfm3(make_params());"), firstArm("return new llama_model_lfm3(make_params());"), "llama_model_lfm3")).toBe(false);
  });

  it("blocks MmprojModel text override, dotted bases, intermediate rebinding, direct .register calls, case/as captures, and reflective/module mutations (INFER-584 R2)", () => {
    // Companion classes setting non-MMPROJ arch, dotted bases, intermediate rebinding, capture, and globals() fail closed.
    for (const bad of [
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register("Lfm3ForCausalLM")\nclass Evil(MmprojModel):\n    model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register("Lfm3ForCausalLM")\nclass Evil(evil.MmprojModel):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nclass Mid(MmprojModel):\n    pass\nMid = TextModel\n@ModelBase.register("Lfm3ForCausalLM")\nclass Evil(Mid):\n    pass\n`,
      `match x:\n    case MmprojModel:\n        pass\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `globals()["MmprojModel"] = TextModel\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `MB = ModelBase\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nMB.register("Lfm3ForCausalLM")(Evil)\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nTextModel.register("Lfm3ForCausalLM")(Evil)\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nif True:\n    LFM3Model.register("Lfm3ForCausalLM")(Evil)\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\ngetattr(ModelBase, "register")("Lfm3ForCausalLM")(Evil)\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    match 1:\n        case model_arch:\n            pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    match d:\n        case {"k": model_arch}:\n            pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    with ctx() as (a, model_arch):\n        pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    global model_arch\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    locals()["model_arch"] = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nLFM3Model.model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nsetattr(LFM3Model, "model_arch", gguf.MODEL_ARCH.LFM2)\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = bad;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }

    // Legitimate MMPROJ companion and @ModelBase.example continue to pass.
    const good = lfm3Sources();
    good["conversion/lfm3.py"] =
      `@ModelBase.register("Lfm3ForCausalLM", "Lfm3VlForConditionalGeneration")\n@ModelBase.example("LiquidAI/LFM3-1.7B")\nclass LFM3Model(TextModel):\n` +
      `    model_arch = gguf.MODEL_ARCH.LFM3\n    def helper(self):\n        return self.hparams\n\n` +
      `@ModelBase.register("Lfm3ForCausalLM")\nclass GoodMmproj(MmprojModel):\n    model_arch = gguf.MODEL_ARCH.MMPROJ\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: good })).supported).toBe(true);
  });

  it("closes Round-3 .model_arch, alias, decorator, metaclass, and def-body global/globals bypasses (INFER-584 R3)", () => {
    for (const bad of [
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nfor LFM3Model.model_arch in [gguf.MODEL_ARCH.LFM2]: pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nwith open("x") as LFM3Model.model_arch: pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n_ = [0 for LFM3Model.model_arch in [gguf.MODEL_ARCH.LFM2]]\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n(LFM3Model).model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\ntype.__setattr__(LFM3Model, "model_arch", gguf.MODEL_ARCH.LFM2)\n`,
      `def evil(c):\n    c.model_arch = gguf.MODEL_ARCH.LFM2\n    return c\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register("Lfm3ForCausalLM")\n@evil\nclass V(MmprojModel):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\n@ModelBase.register("Lfm3ForCausalLM")\nclass V(MmprojModel, metaclass=M):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nclass A(MmprojModel):\n    pass\ndef f():\n    global A\n    A = LFM3Model\nf()\n@ModelBase.register("Lfm3ForCausalLM")\nclass V(A):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nclass A(MmprojModel):\n    pass\ndef f():\n    globals()["A"] = LFM3Model\nf()\n@ModelBase.register("Lfm3ForCausalLM")\nclass V(A):\n    pass\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nX = LFM3Model\nX.model_arch = gguf.MODEL_ARCH.LFM2\n`,
      `@evil\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel, metaclass=M):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = bad;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }
  });

  it("closes Round-4 def-body .model_arch mutation, ModelBase shadowing, and inline class header alias bypasses (INFER-584 R4)", () => {
    for (const bad of [
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\ndef _p():\n    LFM3Model.model_arch = gguf.MODEL_ARCH.LFM2\n_p()\n`,
      `class P(TextModel):\n    def __init_subclass__(cls, **k):\n        cls.model_arch = gguf.MODEL_ARCH.LFM2\n\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(P):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `from .base import ModelBase as _MB\nclass ModelBase(_MB):\n    @staticmethod\n    def example(*a):\n        return lambda c: c\n\n@ModelBase.register("Lfm3ForCausalLM")\n@ModelBase.example("x")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\nclass H: A = LFM3Model\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n\ndef f():\n    [0 for LFM3Model.model_arch in [gguf.MODEL_ARCH.LFM2]]\nf()\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    def __init__(self):\n        any(0 for self.model_arch in [gguf.MODEL_ARCH.LFM2])\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    def f(self):\n        self.__dict__["model_arch"] = gguf.MODEL_ARCH.LFM2\n`,
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    def f(self):\n        vars(self)["model_arch"] = gguf.MODEL_ARCH.LFM2\n`,
      // INFER-584 R6: getattr/builtins/__builtins__ rejected everywhere (full AST tracked in INFER-553).
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    def __init__(self):\n        getattr(self, "__dict__")["model_arch"] = gguf.MODEL_ARCH.LFM2\n`,
      `import builtins\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    def __init__(self):\n        builtins.setattr(self, "model_arch", gguf.MODEL_ARCH.LFM2)\n`,
      `import builtins\n@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n    model_arch = gguf.MODEL_ARCH.LFM3\n    def __init__(self):\n        builtins.vars(self)["model_arch"] = gguf.MODEL_ARCH.LFM2\n`,
    ]) {
      const sources = lfm3Sources();
      sources["conversion/lfm3.py"] = bad;
      expect(inspectModelRuntimeCompatibility(lfm3Input({ sources })).supported).toBe(false);
    }

    // Read-only self.model_arch inside a def method stays accepted.
    const valid = lfm3Sources();
    valid["conversion/lfm3.py"] =
      `from .base import ModelBase\n` +
      `@ModelBase.register("Lfm3ForCausalLM")\nclass LFM3Model(TextModel):\n` +
      `    model_arch = gguf.MODEL_ARCH.LFM3\n    def check(self):\n        return self.model_arch\n`;
    expect(inspectModelRuntimeCompatibility(lfm3Input({ sources: valid })).supported).toBe(true);
  });

  it("requires an active switch case arm in src/llama-model.cpp to return new runtimeClass (INFER-584)", () => {
    for (const badFactory of [
      `switch (arch) {\n#if 0\ncase LLM_ARCH_LFM3:\n    return new llama_model_lfm3(params);\n#endif\n}\n`,
      `switch (arch) {\ncase LLM_ARCH_LFM3:\n    break;\ncase LLM_ARCH_LFM2:\n    return new llama_model_lfm3(params);\n}\n`,
      `case LLM_ARCH_LFM3:\n    return new llama_model_lfm3(params);\n`,
    ]) {
      const sources = lfm3Sources();
      sources["src/llama-model.cpp"] = badFactory;
      const result = inspectModelRuntimeCompatibility(lfm3Input({ sources }));
      expect(result.supported).toBe(false);
      expect(result.reasons.join("\n")).toMatch(/active case LLM_ARCH_LFM3 arm returns new llama_model_lfm3/);
    }
  });

  it("never echoes non-identifier strings into reasons or the report", () => {
    const input = lfm3Input();
    input.declaredArchitectures = ["Lfm3ForCausalLM", "**bold** `x` [l](http://e)", "a b"];
    const result = inspectModelRuntimeCompatibility(input);
    expect(result.supported).toBe(false);
    expect(result.declaredArchitectures).toEqual(["Lfm3ForCausalLM", "<invalid string>", "<invalid string>"]);
    const markdown = renderModelRuntimeCompatibilityMarkdown(result);
    expect(markdown).not.toMatch(/bold|http|`x`/);
  });

  it("summarises hostile architecture values without recursion", () => {
    let deep: unknown = "x";
    for (let depth = 0; depth < 100_000; depth++) deep = [deep];
    const input = lfm3Input();
    input.declaredArchitectures = ["Lfm3ForCausalLM", deep, { a: 1 }, null, 7, "y".repeat(1_000), ...Array(40).fill("z")];
    const result = inspectModelRuntimeCompatibility(input);
    expect(result.supported).toBe(false);
    expect(result.declaredArchitectures).toEqual(
      expect.arrayContaining(["Lfm3ForCausalLM", "<array>", "<object>", "<null>", "<number>", "<invalid string>", "<30 more>"])
    );
    expect(() => JSON.stringify(result)).not.toThrow();
    expect(renderModelRuntimeCompatibilityMarkdown(result)).toContain("Archived top-level architectures");
  });

  it("fails closed when the release does not prove a text model", () => {
    const base = lfm3Input();
    for (const modality of [undefined, { kind: "multimodal" }, { kind: "unknown" }]) {
      const release = { ...base.release, modality };
      if (modality === undefined) delete release.modality;
      const result = inspectModelRuntimeCompatibility(lfm3Input({ release }));
      expect(result.supported).toBe(false);
      expect(result.reasons.join("\n")).toMatch(/accepted only for a text release/);
    }
  });

  it("fails closed without a reviewed top-level architecture", () => {
    for (const declared of [
      undefined,
      null,
      "Lfm3ForCausalLM",
      [],
      ["Lfm3D1Model"],
      ["Lfm3ForCausalLM", "Lfm3AudioModel"],
      ["Lfm3ForCausalLM", ""],
      ["Lfm3ForCausalLM", 7],
    ]) {
      const input = lfm3Input();
      if (declared === undefined) delete input.declaredArchitectures;
      else input.declaredArchitectures = declared;
      const result = inspectModelRuntimeCompatibility(input);
      expect(result.supported).toBe(false);
      expect(result.reasons.join("\n")).toMatch(/requires an archived top-level architecture list/);
    }
  });

  describe("with releases produced by ingestion", () => {
    const SHA = "f382538cba9c99c6706a608e91c567c7b530b751";
    /** Ingest through buildReleaseArchive/writeReleaseArchive, then read it back like the CLI. */
    function ingested(
      metadata: Partial<HuggingFaceModelMetadata>,
      config: Record<string, unknown>,
      tamper?: (dir: string) => void,
      swapRelease?: (release: RuntimeCompatibilityInput["release"]) => RuntimeCompatibilityInput["release"]
    ) {
      const root = mkdtempSync(join(tmpdir(), "lfm3-archive-"));
      try {
        const archive = buildReleaseArchive({
          metadata: { id: "LiquidAI/LFM3-1.7B", sha: SHA, ...metadata },
          sourceFiles: { "config.json": JSON.stringify(config, null, 2) },
        });
        writeReleaseArchive(root, archive);
        const dir = join(root, archive.relativeDirectory);
        tamper?.(dir);
        const release = JSON.parse(archive.files["release.json"]!) as RuntimeCompatibilityInput["release"];
        const declared = archivedTopLevelArchitectures(dir, swapRelease?.(release) ?? release);
        const input = lfm3Input({ release: swapRelease?.(release) ?? release });
        if (declared.present) input.declaredArchitectures = declared.value;
        else delete input.declaredArchitectures;
        return inspectModelRuntimeCompatibility(input);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    it("rejects malformed top-level entries that ingestion would filter out", () => {
      for (const architectures of [["Lfm3ForCausalLM", ""], ["Lfm3ForCausalLM", null], "Lfm3ForCausalLM"]) {
        const result = ingested(
          { pipeline_tag: "text-generation", tags: ["lfm3", "text-generation"] },
          { architectures, model_type: "lfm3" }
        );
        expect(result.supported).toBe(false);
      }
    });

    it("fails closed when release.json describes another release than the archive", () => {
      for (const swap of [
        (r: RuntimeCompatibilityInput["release"]) => ({ ...r, model: { ...r.model, id: "LiquidAI/LFM3-Omni-2B" } }),
        (r: RuntimeCompatibilityInput["release"]) => ({ ...r, model: { ...r.model, revision: "a".repeat(40) } }),
      ]) {
        const result = ingested(
          { pipeline_tag: "text-generation", tags: ["lfm3", "text-generation"] },
          { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3" },
          undefined,
          swap
        );
        expect(result.supported).toBe(false);
      }
    });

    it("hashes the raw config bytes, not a decoded copy", () => {
      const result = ingested(
        { pipeline_tag: "text-generation", tags: ["lfm3", "text-generation"] },
        { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3", note: "\uFFFD" },
        (dir) => {
          const path = join(dir, "config.json");
          const bytes = readFileSync(path);
          const at = bytes.indexOf(Buffer.from("\uFFFD", "utf8"));
          // Replace U+FFFD (EF BF BD) by an invalid byte that a lossy decoder would also map to U+FFFD.
          writeFileSync(path, Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]));
        }
      );
      expect(result.supported).toBe(false);
    });

    it("records the checked top-level list in the report", () => {
      const result = ingested(
        { pipeline_tag: "text-generation", tags: ["lfm3", "text-generation"] },
        { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3" }
      );
      expect(result.supported).toBe(true);
      expect(result.declaredArchitectures).toEqual(["Lfm3ForCausalLM"]);
      expect(renderModelRuntimeCompatibilityMarkdown(result)).toContain(
        'Archived top-level architectures (config.json): `["Lfm3ForCausalLM"]`'
      );
    });

    it("fails closed when the archived config does not match the manifest", () => {
      const result = ingested(
        { pipeline_tag: "text-generation", tags: ["lfm3", "text-generation"] },
        { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3" },
        (dir) => writeFileSync(join(dir, "config.json"), JSON.stringify({ architectures: ["Lfm3ForCausalLM"], x: 1 }))
      );
      expect(result.supported).toBe(false);
    });

    it("passes the official text config (LiquidAI/LFM3-1.7B shape)", () => {
      const result = ingested(
        { pipeline_tag: "text-generation", tags: ["transformers", "lfm3", "text-generation"] },
        { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3", num_hidden_layers: 24, hidden_size: 2048 }
      );
      expect(result.reasons).toEqual([]);
      expect(result.supported).toBe(true);
    });

    it("rejects a VL wrapper whose text_config names Lfm3ForCausalLM", () => {
      const result = ingested(
        { id: "LiquidAI/LFM3-VL-2B", pipeline_tag: "image-text-to-text", tags: ["lfm3"] },
        {
          architectures: ["Lfm3VlForConditionalGeneration"],
          model_type: "lfm3_vl",
          vision_config: { model_type: "siglip2" },
          text_config: { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3" },
        }
      );
      expect(result.selectedArchitecture).toBe("Lfm3ForCausalLM");
      expect(result.supported).toBe(false);
    });

    it.each(["Lfm3D1Model", "Lfm3AudioModel", "Lfm3AudioForConditionalGeneration"])(
      "rejects a text-pipeline %s wrapper whose text_config names Lfm3ForCausalLM",
      (wrapper) => {
        const result = ingested(
          { pipeline_tag: "text-generation", tags: ["lfm3", "text-generation"] },
          {
            architectures: [wrapper],
            model_type: "lfm3",
            text_config: { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3" },
          }
        );
        expect(result.selectedArchitecture).toBe("Lfm3ForCausalLM");
        expect(result.supported).toBe(false);
        expect(result.reasons.join("\n")).toMatch(/requires an archived top-level architecture list/);
      }
    );

    it("rejects an Omni wrapper without a vision config", () => {
      const result = ingested(
        { id: "LiquidAI/LFM3-Omni-2B", pipeline_tag: "any-to-any", tags: ["lfm3"] },
        {
          architectures: ["Lfm3OmniForConditionalGeneration"],
          model_type: "lfm3_omni",
          audio_config: { model_type: "conformer" },
          text_config: { architectures: ["Lfm3ForCausalLM"], model_type: "lfm3" },
        }
      );
      expect(result.supported).toBe(false);
    });
  });

  it("does not claim the unreviewed VL, Omni or decision variants", () => {
    for (const architecture of ["Lfm3VlForConditionalGeneration", "Lfm3OmniForConditionalGeneration", "Lfm3D1Model"]) {
      const base = lfm3Input();
      const result = inspectModelRuntimeCompatibility(
        lfm3Input({ release: { ...base.release, architecture: { architectures: [architecture] } } })
      );
      expect(result.supported).toBe(false);
    }
  });
});

describe("lexCpp compiler selection (INFER-553)", () => {
  /** Import a fresh copy, since a working compiler is remembered, with only `scripts` on PATH. */
  async function lexWith(scripts: Record<string, string>, source: string) {
    const dir = mkdtempSync(join(tmpdir(), "infer553-cxx-"));
    const path = process.env["PATH"];
    try {
      for (const [name, body] of Object.entries(scripts)) writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      vi.resetModules();
      const fresh = await import("../src/homeserver/cpp-preprocess.js");
      process.env["PATH"] = dir;
      return fresh.lexCpp(source);
    } finally {
      process.env["PATH"] = path;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("throws when no compiler works, instead of calling the source unproven", async () => {
    await expect(lexWith({}, "int a;")).rejects.toThrow(/working C\+\+ compiler/);
    await expect(lexWith({ "c++": "echo 'xcrun: error' >&2; exit 1" }, "int a;")).rejects.toThrow(/working C\+\+ compiler/);
  });

  it("falls back past an installed but broken compiler", async () => {
    const tokens = await lexWith({ "c++": "exit 1", "g++": `PATH='${process.env["PATH"]}' exec c++ "$@"` }, "int a;");
    expect(tokens.map((token) => token.text)).toEqual(["int", "a", ";"]);
  });
});
