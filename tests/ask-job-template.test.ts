import { describe, expect, it } from "vitest";
import { ASK_JOB_TEMPLATE_MAX_CHARS, expandAskJobTemplate } from "../src/homeserver/ask-job-template.js";

describe("expandAskJobTemplate (INFER-807)", () => {
  it("replaces every placeholder literally and keeps shared fields", () => {
    const out = expandAskJobTemplate({ models: ["a", "b"], inputs: ["$& {{input}}", "2"], prompt: "{{input}}|{{input}}", system: "s" }, 200);
    expect(out).toEqual({ ok: true, tasks: [
      { system: "s", model: "a", prompt: "$& {{input}}|$& {{input}}" },
      { system: "s", model: "a", prompt: "2|2" },
      { system: "s", model: "b", prompt: "$& {{input}}|$& {{input}}" },
      { system: "s", model: "b", prompt: "2|2" },
    ] });
  });

  it("takes 100 inputs on two models, with the input alone as the default prompt", () => {
    const out = expandAskJobTemplate({ models: ["a", "b"], inputs: Array.from({ length: 100 }, (_, n) => `i${n}`) }, 200);
    expect(out.ok && [out.tasks.length, out.tasks[199]]).toEqual([200, { model: "b", prompt: "i99" }]);
  });

  it.each([
    ["null", null], ["a list", []], ["no models", { inputs: ["x"] }], ["a repeated model", { models: ["a", "a"], inputs: ["x"] }],
    ["nine models", { models: [..."abcdefghi"], inputs: ["x"] }], ["an empty input", { models: ["a"], inputs: [""] }],
    ["a non-text input", { models: ["a"], inputs: [1] }], ["'model'", { model: "a", models: ["a"], inputs: ["x"] }],
    ["a prompt without the placeholder", { models: ["a"], inputs: ["x"], prompt: "hi" }],
    ["too much text after expansion", { models: ["a"], inputs: ["x", "y"], prompt: `{{input}}${"p".repeat(ASK_JOB_TEMPLATE_MAX_CHARS / 2)}` }],
  ])("refuses %s", (_label, template) => {
    expect(expandAskJobTemplate(template, 200)).toMatchObject({ ok: false, message: expect.stringMatching(/^template: /) });
  });
});
