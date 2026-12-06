import { describe, expect, it } from "vitest";
import { estimateChatPromptTokens, IMAGE_TOKEN_ESTIMATE, imageFootprint } from "../src/homeserver/token-estimate.js";

const bigBase64 = "A".repeat(1_400_000);
const dataUrl = `data:image/png;base64,${bigBase64}`;

function body(content: unknown): string {
  return JSON.stringify({ model: "qwen4-35b-a3b", messages: [{ role: "user", content }] });
}

describe("chat prompt-token estimate (INFER-548)", () => {
  it("a large data-URL image with a short prompt is estimated near the image budget, not its base64 size", () => {
    const raw = body([
      { type: "text", text: "What is in this screenshot?" },
      { type: "image_url", image_url: { url: dataUrl } },
    ]);
    const est = estimateChatPromptTokens(raw);
    expect(est).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 200);
    expect(est).toBeGreaterThanOrEqual(IMAGE_TOKEN_ESTIMATE);
    // The old chars/4 estimate was ~350k tokens for this body.
    expect(Math.ceil(raw.length / 4)).toBeGreaterThan(300_000);
  });

  it("counts each image part once, including the string image_url form and remote URLs", () => {
    const raw = body([
      { type: "image_url", image_url: dataUrl },
      { type: "image_url", image_url: { url: "https://example.invalid/cat.png" } },
      { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
    ]);
    expect(imageFootprint(JSON.parse(raw)).images).toBe(3);
    expect(estimateChatPromptTokens(raw)).toBeLessThan(3 * IMAGE_TOKEN_ESTIMATE + 200);
  });

  it("is independent of the client's JSON escaping of the base64 payload (Codex review of #554)", () => {
    const slashy = `data:image/png;base64,${"ab/+".repeat(250_000)}`;
    const plain = body([{ type: "image_url", image_url: { url: slashy } }]);
    const escaped = plain.replace(/\//g, "\\/");
    expect(escaped.length).toBeGreaterThan(plain.length + 200_000);
    expect(JSON.parse(escaped)).toEqual(JSON.parse(plain));
    expect(estimateChatPromptTokens(escaped)).toBe(estimateChatPromptTokens(plain));
    expect(estimateChatPromptTokens(plain)).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
  });

  it("adding a remote image never lowers the estimate of escaped text (Codex round 3 of #554)", () => {
    const cjk = "漢".repeat(8000);
    const escape = (raw: string): string => raw.replace(/漢/g, "\\u6f22");
    const textOnly = escape(body([{ type: "text", text: cjk }]));
    const withImage = escape(body([
      { type: "text", text: cjk },
      { type: "image_url", image_url: { url: "https://example.invalid/cat.png" } },
    ]));
    expect(textOnly.length).toBeGreaterThan(48_000);
    expect(estimateChatPromptTokens(withImage)).toBeGreaterThanOrEqual(estimateChatPromptTokens(textOnly) + IMAGE_TOKEN_ESTIMATE);
  });

  it("discounts a duplicated data URL only once per image part", () => {
    const raw = body([
      { type: "text", text: dataUrl },
      { type: "image_url", image_url: { url: dataUrl } },
    ]);
    const est = estimateChatPromptTokens(raw);
    expect(est).toBeGreaterThan(Math.ceil(dataUrl.length / 4));
    expect(est).toBeLessThan(Math.ceil(dataUrl.length / 4) + IMAGE_TOKEN_ESTIMATE + 200);
  });

  it("discounts the image field itself, not an earlier text copy with other escaping (Codex round 4)", () => {
    const slashy = `data:image/png;base64,${"ab/+".repeat(100_000)}`;
    const plain = body([
      { type: "text", text: slashy },
      { type: "image_url", image_url: { url: slashy } },
    ]);
    // Escape only the text copy: it decodes identically but is longer on the wire.
    const firstUrl = plain.indexOf(slashy);
    const escapedText = plain.slice(0, firstUrl) + slashy.replace(/\//g, "\\/") + plain.slice(firstUrl + slashy.length);
    expect(JSON.parse(escapedText)).toEqual(JSON.parse(plain));
    expect(estimateChatPromptTokens(escapedText)).toBe(
      Math.ceil((escapedText.length - slashy.length) / 4) + IMAGE_TOKEN_ESTIMATE);
  });

  it("recognises a data URL whose prefix is JSON-escaped (Codex round 4)", () => {
    const raw = body([{ type: "image_url", image_url: { url: dataUrl } }]).replace("data:image", "data\\u003aimage");
    expect(JSON.parse(raw)).toEqual(JSON.parse(body([{ type: "image_url", image_url: { url: dataUrl } }])));
    expect(estimateChatPromptTokens(raw)).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
  });

  it("a duplicate image_url key is measured like JSON.parse reads it: the last one wins", () => {
    const raw = `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"${"x".repeat(40_000)}","url":"${dataUrl}"}}]}]}`;
    expect(estimateChatPromptTokens(raw)).toBe(Math.ceil((raw.length - dataUrl.length) / 4) + IMAGE_TOKEN_ESTIMATE);
  });

  it("still counts a data URL placed in a text part as text", () => {
    const raw = body([{ type: "text", text: dataUrl }]);
    expect(estimateChatPromptTokens(raw)).toBe(Math.ceil(raw.length / 4));
  });

  it("still counts a non-image or non-base64 data URL as text", () => {
    for (const url of [`data:text/plain;base64,${bigBase64}`, `data:image/svg+xml,${"x".repeat(100_000)}`]) {
      const raw = body([{ type: "image_url", image_url: { url } }]);
      expect(estimateChatPromptTokens(raw)).toBe(Math.ceil(raw.length / 4) + IMAGE_TOKEN_ESTIMATE);
    }
  });

  it("text-only and non-JSON bodies keep the chars/4 estimate", () => {
    const raw = body("hello ".repeat(1000));
    expect(estimateChatPromptTokens(raw)).toBe(Math.ceil(raw.length / 4));
    expect(estimateChatPromptTokens("not json")).toBe(Math.ceil("not json".length / 4));
  });

  it("uses an already-parsed body when one is passed", () => {
    const raw = body([{ type: "image_url", image_url: { url: dataUrl } }]);
    expect(estimateChatPromptTokens(raw, JSON.parse(raw))).toBe(estimateChatPromptTokens(raw));
  });
});
