import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

/**
 * INFER-610: unit tests for the DOM-free helpers of the /voice page. The `voice-core` inline
 * script is extracted from the shipped HTML and run in a fresh VM context, so the tests exercise
 * exactly the bytes the gateway serves (and pins by hash in its CSP).
 */

interface SseParser { push(text: string): string[]; end(): string[] }
interface Core {
  resample(buf: Float32Array, from: number, to: number): Float32Array;
  encodeWav(samples: Float32Array, rate: number): ArrayBuffer;
  createSseParser(): SseParser;
  splitSentences(text: string, final: boolean): { sentences: string[]; rest: string };
  rankVoices<T extends { lang: string; localService: boolean }>(voices: T[]): T[];
  isSwedish(v: { lang?: string }): boolean;
  isHallucination(text: string): boolean;
}

function loadCore(): Core {
  const html = readFileSync(join(__dirname, "..", "src", "homeserver", "voice.html"), "utf-8");
  const m = /<script id="voice-core">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("voice-core script not found");
  const sandbox: Record<string, unknown> = {};
  sandbox["globalThis"] = sandbox;
  runInNewContext(m[1]!, sandbox);
  return sandbox["VoiceCore"] as Core;
}

const core = loadCore();

describe("voice-core resample", () => {
  it("box-averages when downsampling 48 kHz to 16 kHz", () => {
    const src = new Float32Array(48).map((_, i) => (i % 3 === 0 ? 0.3 : 0.6));
    const out = core.resample(src, 48000, 16000);
    expect(out.length).toBe(16);
    for (const v of out) expect(v).toBeCloseTo(0.5, 5);
  });

  it("interpolates instead of zero-filling when upsampling 8 kHz to 16 kHz", () => {
    const src = Float32Array.from([0, 1, 0, 1]);
    const out = core.resample(src, 8000, 16000);
    expect(out.length).toBe(8);
    expect(Array.from(out).filter((v) => v === 0).length).toBeLessThan(2);
    expect(Math.max(...out)).toBeCloseTo(1, 5);
  });

  it("returns the input unchanged at equal rates", () => {
    const src = Float32Array.from([0.1, 0.2]);
    expect(core.resample(src, 16000, 16000)).toBe(src);
  });
});

describe("voice-core encodeWav", () => {
  it("writes a valid 16-bit mono PCM header and clamps samples", () => {
    const buf = core.encodeWav(Float32Array.from([0, 1, -1, 2, -2]), 16000);
    const v = new DataView(buf);
    const tag = (o: number) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    expect(buf.byteLength).toBe(44 + 10);
    expect(tag(0)).toBe("RIFF");
    expect(v.getUint32(4, true)).toBe(36 + 10);
    expect(tag(8)).toBe("WAVE");
    expect(v.getUint16(20, true)).toBe(1);
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint32(28, true)).toBe(32000);
    expect(v.getUint16(34, true)).toBe(16);
    expect(tag(36)).toBe("data");
    expect(v.getUint32(40, true)).toBe(10);
    expect([0, 1, 2, 3, 4].map((i) => v.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 32767, -32768]);
  });
});

describe("voice-core SSE parser", () => {
  const ev = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`;

  it("handles events split across chunks and ignores non-content events", () => {
    const p = core.createSseParser();
    const line = ev("Hej") + "\n\n";
    expect(p.push(line.slice(0, 10))).toEqual([]);
    expect(p.push(line.slice(10) + ": keepalive\n" + `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n`)).toEqual(["Hej"]);
    expect(p.push(ev(" där") + "\n" + "data: [DONE]\n")).toEqual([" där"]);
  });

  it("flushes a final event that has no trailing newline", () => {
    const p = core.createSseParser();
    expect(p.push(ev("a") + "\n" + ev("b"))).toEqual(["a"]);
    expect(p.end()).toEqual(["b"]);
    expect(p.end()).toEqual([]);
  });

  it("throws on an in-stream error object", () => {
    const p = core.createSseParser();
    expect(() => p.push(`data: ${JSON.stringify({ error: { message: "boom" } })}\n`)).toThrow("boom");
  });
});

describe("voice-core splitSentences", () => {
  it("keeps times, decimals and Swedish abbreviations whole", () => {
    const r = core.splitSentences("Mötet är 14:30 och kostar 3.50 kr, t.ex. i Lund. Sen", false);
    expect(r.sentences).toEqual(["Mötet är 14:30 och kostar 3.50 kr, t.ex. i Lund."]);
    expect(r.rest).toBe(" Sen");
  });

  it("waits for the whitespace after punctuation before cutting", () => {
    expect(core.splitSentences("Hej!", false)).toEqual({ sentences: [], rest: "Hej!" });
    expect(core.splitSentences("Hej! Hur", false).sentences).toEqual(["Hej!"]);
  });

  it("treats capitalised abbreviations the same way", () => {
    const r = core.splitSentences("Kl. 9 öppnar vi. T.ex. kaffe. Sen", false);
    expect(r.sentences).toEqual(["Kl. 9 öppnar vi.", "T.ex. kaffe."]);
  });

  it("flushes the tail at the end of the stream and splits on newlines", () => {
    expect(core.splitSentences("Ett\nTvå", true).sentences).toEqual(["Ett", "Två"]);
  });
});

describe("voice-core rankVoices", () => {
  it("prefers on-device Swedish voices over cloud voices", () => {
    const voices = [
      { name: "cloud-sv", lang: "sv-SE", localService: false },
      { name: "local-en", lang: "en-US", localService: true },
      { name: "local-sv", lang: "sv-SE", localService: true },
    ];
    expect(core.rankVoices(voices).map((v) => v.name)).toEqual(["local-sv", "cloud-sv", "local-en"]);
  });

  it("prefers premium and enhanced Swedish voices, but never a cloud voice over an on-device one", () => {
    const voices = [
      { name: "Sofie (Premium)", lang: "sv-SE", localService: false },
      { name: "Alva", lang: "sv-SE", localService: true },
      { name: "Microsoft Sofie Online (Natural)", lang: "sv-SE", localService: false },
      { name: "Klara (Förbättrad)", lang: "sv-SE", localService: true },
      { name: "Alva (Premium)", lang: "sv-SE", localService: true },
      { name: "Ava (Premium)", lang: "en-US", localService: true },
    ];
    expect(core.rankVoices(voices).map((v) => v.name)).toEqual([
      "Alva (Premium)",
      "Klara (Förbättrad)",
      "Alva",
      "Sofie (Premium)",
      "Microsoft Sofie Online (Natural)",
      "Ava (Premium)",
    ]);
  });

  it("handles NFD names, Enhanced/Neural, sv_SE and missing fields", () => {
    const voices = [
      { name: undefined as unknown as string, lang: undefined as unknown as string, localService: true },
      { name: "Oskar", lang: "sv_SE", localService: true },
      { name: "Klara (Fo\u0308rba\u0308ttrad)", lang: "sv-SE", localService: true },
      { name: "Moln (Neural)", lang: "sv-SE", localService: false },
      { name: "Alva (Enhanced)", lang: "sv", localService: true },
      { name: "Svea", lang: "svx", localService: true },
    ];
    const names = core.rankVoices(voices).map((v) => v.name);
    expect(names.slice(0, 4)).toEqual(["Klara (Fo\u0308rba\u0308ttrad)", "Alva (Enhanced)", "Oskar", "Moln (Neural)"]);
    expect(names.slice(4).sort()).toEqual([undefined, "Svea"].sort());
    expect(core.isSwedish({ lang: "svx" })).toBe(false);
    expect(core.isSwedish({ lang: "sv" })).toBe(true);
    expect(core.isSwedish({})).toBe(false);
  });
});

describe("voice-core isHallucination", () => {
  it("drops empty, punctuation-only and known Whisper filler transcripts", () => {
    for (const t of ["", "   ", "...", "…!", "Tack för att du tittade!", "Textning: Någon", "Undertexter från"]) {
      expect(core.isHallucination(t)).toBe(true);
    }
  });

  it("keeps real Swedish speech", () => {
    for (const t of ["Hej, vad är klockan?", "Tack!", "Jag tittade på filmen."]) {
      expect(core.isHallucination(t)).toBe(false);
    }
  });
});
