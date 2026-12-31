import { describe, expect, it } from "vitest";
import { effectiveModelCap } from "../src/homeserver/admission.js";
import {
  MAX_MODEL_MAX_INFLIGHT,
  loadConfig,
  parseDefaultModelMaxInflight,
  parseModelMaxInflight,
  resetConfig,
} from "../src/homeserver/config.js";

describe("INFER-792 per-model max-inflight config parsing", () => {
  it("returns empty map / undefined when unset or blank", () => {
    expect(parseModelMaxInflight(undefined)).toEqual({});
    expect(parseModelMaxInflight("")).toEqual({});
    expect(parseModelMaxInflight("   ")).toEqual({});
    expect(parseDefaultModelMaxInflight(undefined)).toBeUndefined();
    expect(parseDefaultModelMaxInflight("")).toBeUndefined();
    expect(parseDefaultModelMaxInflight("   ")).toBeUndefined();
  });

  it("parses valid CSV entries with trimming and accepts caps above maxInflight", () => {
    expect(
      parseModelMaxInflight(" qwen4-35b-a3b-loom = 4 , nemochonk-nano-95b-a7b-gufo=4, qwen4-35b-a3b=2 "),
    ).toEqual({
      "qwen4-35b-a3b-loom": 4,
      "nemochonk-nano-95b-a7b-gufo": 4,
      "qwen4-35b-a3b": 2,
    });
    expect(parseModelMaxInflight(`big-model=${MAX_MODEL_MAX_INFLIGHT}`)).toEqual({
      "big-model": MAX_MODEL_MAX_INFLIGHT,
    });
    expect(parseDefaultModelMaxInflight(" 1 ")).toBe(1);
    expect(parseDefaultModelMaxInflight(String(MAX_MODEL_MAX_INFLIGHT))).toBe(MAX_MODEL_MAX_INFLIGHT);
  });

  it("rejects malformed, out-of-range, duplicate, empty-segment, and reserved entries without echoing raw values", () => {
    const badCases = [
      "loom=0",
      "loom=-1",
      "loom=1.5",
      "loom=2.0",
      "loom=1e2",
      "loom=0x2",
      "loom=01",
      `loom=${MAX_MODEL_MAX_INFLIGHT + 1}`,
      "loom=NaN",
      "loom=Infinity",
      "secret-no-equals-token",
      "loom=4=2",
      "=4",
      "loom=",
      "loom=4,",
      "loom=4,,gufo=2",
      ",",
      "loom=4,loom=1",
      "bad/secret=4",
      "bad space=4",
      "__proto__=4",
      "constructor=4",
      "prototype=4",
      "toString=4",
      "valueOf=4",
      "hasOwnProperty=4",
    ];
    for (const raw of badCases) {
      let caught: unknown;
      try {
        parseModelMaxInflight(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected throw for ${JSON.stringify(raw)}`).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      expect(msg).toMatch(/^HOMESERVER_MODEL_MAX_INFLIGHT entry \d+ is invalid:/);
      // Never echo raw entry values / pasted secrets in error messages.
      if (raw.length > 2) {
        expect(msg).not.toContain(raw);
      }
      expect(msg).not.toContain("secret-no-equals-token");
      expect(msg).not.toContain("bad/secret");
    }
  });

  it("rejects invalid HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT values without echoing raw text", () => {
    const badDefaults = ["0", "-1", "1.5", "2.0", "1e1", "0x2", "01", String(MAX_MODEL_MAX_INFLIGHT + 1), "abc-secret"];
    for (const raw of badDefaults) {
      let caught: unknown;
      try {
        parseDefaultModelMaxInflight(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected throw for ${JSON.stringify(raw)}`).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      expect(msg).toBe(`HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT must be an integer from 1 to ${MAX_MODEL_MAX_INFLIGHT}.`);
      expect(msg).not.toContain("abc-secret");
    }
  });

  it("computes effectiveModelCap safely for null, undefined, unlisted, prototype keys, and clamping", () => {
    const caps = { "qwen4-35b-a3b-loom": 4, "qwen4-35b-a3b": 2 };
    // Clamping to maxInflight (safe rollback from 4 -> 2)
    expect(effectiveModelCap(2, "qwen4-35b-a3b-loom", caps, 1)).toBe(2);
    expect(effectiveModelCap(4, "qwen4-35b-a3b-loom", caps, 1)).toBe(4);
    expect(effectiveModelCap(4, "qwen4-35b-a3b", caps, 1)).toBe(2);
    // Unlisted, null, undefined -> defaultModelMaxInflight (clamped to maxInflight)
    expect(effectiveModelCap(4, "muse-glimmer-1.5-30b-thinkingless", caps, 1)).toBe(1);
    expect(effectiveModelCap(4, null, caps, 1)).toBe(1);
    expect(effectiveModelCap(4, undefined, caps, 1)).toBe(1);
    expect(effectiveModelCap(2, null, caps, 5)).toBe(2);
    // Case-sensitive exact match
    expect(effectiveModelCap(4, "QWEN4-35B-A3B-LOOM", caps, 1)).toBe(1);
    // Prototype keys never match
    expect(effectiveModelCap(4, "constructor", caps, 1)).toBe(1);
    expect(effectiveModelCap(4, "toString", caps, 1)).toBe(1);
    expect(effectiveModelCap(4, "__proto__", caps, 1)).toBe(1);
    // Works with ReadonlyMap too
    const mapCaps = new Map([["loom", 4]]);
    expect(effectiveModelCap(4, "loom", mapCaps, 1)).toBe(4);
    expect(effectiveModelCap(4, "other", mapCaps, 1)).toBe(1);
    // Backwards-compatible default when defaultModelMaxInflight is unset
    expect(effectiveModelCap(4, "other", {}, undefined)).toBe(4);
    expect(effectiveModelCap(4, null, undefined, undefined)).toBe(4);
  });

  it("wires defaults and env vars through loadConfig() without changing HOMESERVER_MAX_INFLIGHT default", () => {
    const prevMax = process.env["HOMESERVER_MAX_INFLIGHT"];
    const prevModel = process.env["HOMESERVER_MODEL_MAX_INFLIGHT"];
    const prevDefault = process.env["HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT"];
    try {
      delete process.env["HOMESERVER_MAX_INFLIGHT"];
      delete process.env["HOMESERVER_MODEL_MAX_INFLIGHT"];
      delete process.env["HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT"];
      resetConfig();
      const defCfg = loadConfig();
      expect(defCfg.maxInflight).toBe(2);
      expect(defCfg.modelMaxInflight).toEqual({});
      expect("defaultModelMaxInflight" in defCfg).toBe(false);

      process.env["HOMESERVER_MAX_INFLIGHT"] = "4";
      process.env["HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT"] = "1";
      process.env["HOMESERVER_MODEL_MAX_INFLIGHT"] = "qwen4-35b-a3b-loom=4,nemochonk-nano-95b-a7b-gufo=4";
      resetConfig();
      const altBCfg = loadConfig();
      expect(altBCfg.maxInflight).toBe(4);
      expect(altBCfg.defaultModelMaxInflight).toBe(1);
      expect(altBCfg.modelMaxInflight).toEqual({
        "qwen4-35b-a3b-loom": 4,
        "nemochonk-nano-95b-a7b-gufo": 4,
      });
    } finally {
      if (prevMax === undefined) delete process.env["HOMESERVER_MAX_INFLIGHT"];
      else process.env["HOMESERVER_MAX_INFLIGHT"] = prevMax;
      if (prevModel === undefined) delete process.env["HOMESERVER_MODEL_MAX_INFLIGHT"];
      else process.env["HOMESERVER_MODEL_MAX_INFLIGHT"] = prevModel;
      if (prevDefault === undefined) delete process.env["HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT"];
      else process.env["HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT"] = prevDefault;
      resetConfig();
    }
  });
});
