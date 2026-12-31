import { describe, expect, it } from "vitest";
import { injectOutputs } from "../src/orchestrator/executor.js";

// INFER-735: injectOutputs must insert sub-task outputs verbatim. A previous
// implementation used String.prototype.replaceAll, which (a) interpreted $-patterns
// ($$, $&, $`, $') inside the output and (b) let a later sub-task overwrite a
// placeholder literal embedded in an earlier sub-task's output.

describe("injectOutputs (INFER-735)", () => {
  it("reproduces the INFER-735 case: $-patterns and an embedded placeholder survive verbatim", () => {
    const outputs = new Map<string, string>([
      ["ct-x-a", "cost is $$5 and $& and $` and $' and {{CT_X_B_OUTPUT}}"],
      ["ct-x-b", "second answer"],
    ]);
    const template = "A said: {{CT_X_A_OUTPUT}}\nB said: {{CT_X_B_OUTPUT}}";
    const result = injectOutputs(template, outputs);
    expect(result).toBe(
      "A said: cost is $$5 and $& and $` and $' and {{CT_X_B_OUTPUT}}\nB said: second answer"
    );
  });

  it("replaces the same placeholder multiple times in the template", () => {
    const outputs = new Map<string, string>([["ct-001-a", "answer"]]);
    const template = "{{CT_001_A_OUTPUT}} then {{CT_001_A_OUTPUT}} again";
    expect(injectOutputs(template, outputs)).toBe("answer then answer again");
  });

  it("leaves unknown placeholders untouched", () => {
    const outputs = new Map<string, string>([["ct-001-a", "answer"]]);
    const template = "{{CT_001_A_OUTPUT}} and {{CT_UNKNOWN_OUTPUT}} and {{NOT_A_PLACEHOLDER}}";
    expect(injectOutputs(template, outputs)).toBe("answer and {{CT_UNKNOWN_OUTPUT}} and {{NOT_A_PLACEHOLDER}}");
  });

  it("returns the template unchanged for an empty outputs map", () => {
    const template = "{{CT_001_A_OUTPUT}} stays";
    expect(injectOutputs(template, new Map())).toBe(template);
  });

  it("injects an empty output string", () => {
    const outputs = new Map<string, string>([["ct-001-a", ""]]);
    expect(injectOutputs("before {{CT_001_A_OUTPUT}} after", outputs)).toBe("before  after");
  });

  it("normalises sub-task IDs: ct-001-a → {{CT_001_A_OUTPUT}}", () => {
    const outputs = new Map<string, string>([["ct-001-a", "normalised"]]);
    expect(injectOutputs("{{CT_001_A_OUTPUT}}", outputs)).toBe("normalised");
  });

  it("handles cyclic references: A mentions B's placeholder and B mentions A's", () => {
    const outputs = new Map<string, string>([
      ["ct-x-a", "A refers to {{CT_X_B_OUTPUT}}"],
      ["ct-x-b", "B refers to {{CT_X_A_OUTPUT}}"],
    ]);
    const template = "{{CT_X_A_OUTPUT}} / {{CT_X_B_OUTPUT}}";
    expect(injectOutputs(template, outputs)).toBe(
      "A refers to {{CT_X_B_OUTPUT}} / B refers to {{CT_X_A_OUTPUT}}"
    );
  });

  it("does not interpret $-patterns even when the output is the only injection", () => {
    const outputs = new Map<string, string>([["ct-x-a", "$$ $& $` $' $1"]]);
    expect(injectOutputs("{{CT_X_A_OUTPUT}}", outputs)).toBe("$$ $& $` $' $1");
  });

  it("escapes regex metacharacters in sub-task IDs and preserves self-referential outputs", () => {
    const outputs = new Map<string, string>([
      ["ct.1+a", "escaped-value"],
      ["ct-x-a", "contains {{CT_X_A_OUTPUT}} itself"],
    ]);
    expect(injectOutputs("{{CT_1+A_OUTPUT}} vs {{CT.1+A_OUTPUT}} / {{CT_X_A_OUTPUT}}", outputs)).toBe(
      "{{CT_1+A_OUTPUT}} vs escaped-value / contains {{CT_X_A_OUTPUT}} itself"
    );
  });
});
