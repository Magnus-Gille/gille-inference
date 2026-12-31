import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IMAGE_INPUT_MODELS, buildListModelsStructuredContent } from "../src/homeserver/mcp-tool-defs.js";

/** INFER-814: the image marks in list_models must follow the specs, or they send callers to a text-only model. */
describe("image-capable models in list_models", () => {
  it("marks exactly the specs that take images, plus the two models configured outside the specs", () => {
    const dir = new URL("../deploy/specs/", import.meta.url);
    const fromSpecs = readdirSync(dir)
      .filter((name) => name.endsWith(".yaml"))
      .map((name) => readFileSync(new URL(name, dir), "utf8"))
      .filter((text) => /^(?:mmproj:\s*\S|image:\s*true\b)/m.test(text))
      .map((text) => /^key:\s*(\S+)/m.exec(text)![1]!);
    expect([...IMAGE_INPUT_MODELS].sort()).toEqual([...new Set([...fromSpecs, "gemma4", "qwen38-27b"])].sort());
  });

  it("says where images go, and leaves text-only siblings unmarked", () => {
    const capability = { files_enabled: false, files_reason: "owner_tier_required", resolved_root_count: null } as const;
    const { models } = buildListModelsStructuredContent(["qwen4-35b-a3b-loom", "muse-glimmer-1.5-30b-thinkingless-loom"], capability);
    expect(models[0]!.description).toContain("image_url parts in POST /v1/chat/completions, not in ask");
    expect(models[1]!.description).not.toContain("image");
  });
});
