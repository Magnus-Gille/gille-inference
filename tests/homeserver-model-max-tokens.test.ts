import { describe, expect, it } from "vitest";
import {
  clampMaxTokensForModel,
  maxTokensTier,
  parseModelMaxTokens,
  reservationMaxTokens,
  type HomeserverConfig,
} from "../src/homeserver/config.js";

const cfg = {
  perRequestMaxTokens: 12_288,
  modelMaxTokens: { "vibethinker-3b": 32_768 },
  ownerMaxTokens: 262_144,
} as HomeserverConfig;

describe("per-model max_tokens ceilings", () => {
  it("keeps the fleet default when max_tokens is omitted", () => {
    expect(clampMaxTokensForModel(cfg, "vibethinker-3b", null)).toBe(12_288);
  });

  it("permits an explicit VibeThinker request up to its larger ceiling", () => {
    expect(clampMaxTokensForModel(cfg, "vibethinker-3b", 20_000)).toBe(20_000);
    expect(clampMaxTokensForModel(cfg, "vibethinker-3b", 99_999)).toBe(32_768);
  });

  it("does not widen ordinary models", () => {
    expect(clampMaxTokensForModel(cfg, "mellum", 99_999)).toBe(12_288);
  });

  it("does not inherit prototype properties from an untrusted model id", () => {
    expect(clampMaxTokensForModel(cfg, "constructor", 99_999)).toBe(12_288);
    expect(clampMaxTokensForModel(cfg, "__proto__", 99_999)).toBe(12_288);
  });

  it("lets an explicit owner-tier request exceed the fleet cap up to ownerMaxTokens", () => {
    expect(clampMaxTokensForModel(cfg, "qwen4-35b-a3b", 100_000, "owner")).toBe(100_000);
    expect(clampMaxTokensForModel(cfg, "qwen4-35b-a3b", 999_999, "owner")).toBe(262_144);
  });

  it("keeps the fleet default for an owner request that omits max_tokens", () => {
    expect(clampMaxTokensForModel(cfg, "qwen4-35b-a3b", null, "owner")).toBe(12_288);
  });

  it("keeps guests at the fleet and model ceilings", () => {
    expect(clampMaxTokensForModel(cfg, "qwen4-35b-a3b", 100_000, "guest")).toBe(12_288);
    expect(clampMaxTokensForModel(cfg, "vibethinker-3b", 100_000, "guest")).toBe(32_768);
  });

  it("reserves at most the ordinary ceiling for an owner request, the full amount for a guest", () => {
    expect(reservationMaxTokens(cfg, "qwen4-35b-a3b", 100_000, "owner")).toBe(12_288);
    expect(reservationMaxTokens(cfg, "qwen4-35b-a3b", 4_000, "owner")).toBe(4_000);
    expect(reservationMaxTokens(cfg, "vibethinker-3b", 100_000, "owner")).toBe(32_768);
    expect(reservationMaxTokens(cfg, "qwen4-35b-a3b", 12_288, "guest")).toBe(12_288);
  });

  it("grants the owner uplift only to owner keys with no credit cap or daily budget", () => {
    expect(maxTokensTier({ tier: "owner", creditLimit: 0, limits: { dailyTokenBudget: 0 } })).toBe("owner");
    expect(maxTokensTier({ tier: "owner", creditLimit: 1_000, limits: { dailyTokenBudget: 0 } })).toBe("guest");
    expect(maxTokensTier({ tier: "owner", creditLimit: 0, limits: { dailyTokenBudget: 1_000 } })).toBe("guest");
    expect(maxTokensTier({ tier: "guest", creditLimit: 0, limits: { dailyTokenBudget: 0 } })).toBe("guest");
  });

  it("never lowers a model ceiling for the owner", () => {
    const low = { ...cfg, ownerMaxTokens: 1_000 } as HomeserverConfig;
    expect(clampMaxTokensForModel(low, "vibethinker-3b", 30_000, "owner")).toBe(30_000);
  });

  it("parses valid CSV entries and ignores malformed/non-positive limits", () => {
    expect(parseModelMaxTokens("vibethinker-3b=32768,mellum=8192,bad,nope=-1,x=NaN")).toEqual({
      "vibethinker-3b": 32_768,
      mellum: 8_192,
    });
  });
});
