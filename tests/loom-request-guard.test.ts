import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOOM_MODEL_IDS, unsupportedLoomField } from "../src/homeserver/loom-request-guard.js";

describe("Loom request guard (INFER-685)", () => {
  it("covers every deployment spec that serves on Loom", () => {
    const dir = new URL("../deploy/specs/", import.meta.url);
    const loomKeys = readdirSync(dir).filter((f) => f.endsWith(".yaml"))
      .map((f) => readFileSync(new URL(f, dir), "utf8"))
      .filter((text) => /^runtime_kind: loom$/m.test(text))
      .map((text) => /^key: (\S+)$/m.exec(text)![1]!);
    expect(new Set(loomKeys)).toEqual(LOOM_MODEL_IDS);
  });

  it.each([
    [{ response_format: { type: "json_schema", json_schema: {} } }, "response_format"],
    [{ stop: "END" }, "stop"],
    [{ tool_choice: { type: "function", function: { name: "f" } } }, "tool_choice"],
    [{ response_format: null, stop: [], tool_choice: "none" }, null],
    [{ min_p: 0.05, presence_penalty: 1 }, null],
  ])("%j -> %s", (body, field) => {
    expect(unsupportedLoomField("qwen4-35b-a3b-loom", body)).toBe(field);
    expect(unsupportedLoomField("qwen4-35b-a3b", body)).toBeNull();
  });
});
