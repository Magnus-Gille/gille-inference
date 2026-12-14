import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";
import { getRequestLog } from "../src/homeserver/request-log.js";

/**
 * INFER-610: the optional Pianissimo (Swedish, CPU) speech-to-text model on
 * /v1/audio/transcriptions. Two mock backends that speak the whisper-server /inference contract
 * record which one each request reached. A second gateway runs without HOMESERVER_PIANISSIMO_URL.
 */

interface Mock { server: Server; port: number; hits: number }

function startMock(text: string, duration: number): Promise<Mock> {
  const mock: Mock = { server: undefined as unknown as Server, port: 0, hits: 0 };
  mock.server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/running") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ running: [] }));
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [] }));
        return;
      }
      if (req.url !== "/inference") { res.writeHead(404); res.end(); return; }
      mock.hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ task: "transcribe", language: "sv", duration, text }));
    });
  });
  return new Promise((resolve) =>
    mock.server.listen(0, "127.0.0.1", () => {
      mock.port = (mock.server.address() as { port: number }).port;
      resolve(mock);
    })
  );
}

let whisper: Mock;
let pianissimo: Mock;
let mintKey: typeof import("../src/homeserver/keystore.js").mintKey;
let lookupKey: typeof import("../src/homeserver/keystore.js").lookupKey;
let port = 0;
let offPort = 0;
const stops: Array<() => Promise<void>> = [];
const DEFAULTS = { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 2 };

beforeAll(async () => {
  initDb(join(mkdtempSync(join(tmpdir(), "hs-pianissimo-test-")), "test.db"));
  whisper = await startMock("från whisper", 2.2);
  pianissimo = await startMock("från pianissimo", 3.4);
  // The chat upstream only has to answer /v1/models for the listing tests.
  process.env["LMSTUDIO_BASE_URL"] = `http://127.0.0.1:${whisper.port}/v1`;
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["HOMESERVER_WHISPER_URL"] = `http://127.0.0.1:${whisper.port}`;
  process.env["HOMESERVER_PIANISSIMO_URL"] = `http://127.0.0.1:${pianissimo.port}/`;
  process.env["HOMESERVER_AUDIO_CREDITS_PER_SECOND"] = "50";
  process.env["HOMESERVER_AUDIO_MAX_SECONDS"] = "60";
  process.env["HOMESERVER_KEY_DEFAULT_RPM"] = "1000";
  process.env["HOMESERVER_KEY_DEFAULT_TPM"] = "1000000";
  delete process.env["HOMESERVER_API_KEYS"];
  delete process.env["HOMESERVER_ADMIN_API_KEYS"];

  const gw = await import("../src/homeserver/gateway.js");
  const ks = await import("../src/homeserver/keystore.js");
  const cfgMod = await import("../src/homeserver/config.js");
  mintKey = ks.mintKey;
  lookupKey = ks.lookupKey;
  const on = await gw.startGateway();
  port = on.port;
  stops.push(on.stop);
  cfgMod.setConfig({ pianissimoUrl: "" });
  const off = await gw.startGateway();
  offPort = off.port;
  stops.push(off.stop);
});

afterAll(async () => {
  for (const stop of stops) await stop();
  await new Promise<void>((r) => whisper.server.close(() => r()));
  await new Promise<void>((r) => pianissimo.server.close(() => r()));
});

async function transcribe(p: number, token: string, model?: string, language = "sv"): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([Buffer.from("RIFF....WAVEfmt fake")], { type: "audio/wav" }), "clip.wav");
  if (model !== undefined) form.append("model", model);
  form.append("language", language);
  return fetch(`http://127.0.0.1:${p}/v1/audio/transcriptions`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: form,
  });
}

/**
 * Status of a request the gateway must refuse before reading the multipart body. Sends only the
 * headers and a body prefix over a raw socket, so the early response can never race an EPIPE on
 * the client's body write (fetch with a full body did, intermittently).
 */
function preBodyStatus(p: number, token: string, model: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port: p });
    let got = "";
    socket.setEncoding("utf-8");
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error("no early response")); });
    socket.on("error", reject);
    socket.on("data", (d: string) => {
      got += d;
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got);
      if (m) { socket.destroy(); resolve(Number(m[1])); }
    });
    socket.on("connect", () => {
      socket.write([
        "POST /v1/audio/transcriptions HTTP/1.1",
        "Host: 127.0.0.1",
        `Authorization: Bearer ${token}`,
        "Content-Type: multipart/form-data; boundary=----x",
        "Content-Length: 65536",
        "",
        `------x\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n------x\r\n`,
      ].join("\r\n"));
    });
  });
}

async function modelIds(p: number, token: string): Promise<string[]> {
  const res = await fetch(`http://127.0.0.1:${p}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
}

describe("pianissimo-sv transcription model (INFER-610)", () => {
  it("routes model=pianissimo-sv to the Pianissimo sidecar and meters its duration", async () => {
    const k = mintKey({ alias: "pia-route", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const before = { w: whisper.hits, p: pianissimo.hits };
    const res = await transcribe(port, k.plaintextKey, "pianissimo-sv");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe("från pianissimo");
    expect(pianissimo.hits).toBe(before.p + 1);
    expect(whisper.hits).toBe(before.w);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(Math.ceil(3.4) * 50);
    const row = getRequestLog(500).find((r) => r.alias === "pia-route");
    expect(row?.model).toBe("pianissimo-sv");
    expect(JSON.stringify(row)).not.toContain("från pianissimo");
  });

  it("refuses a non-Swedish language for pianissimo-sv with 400 before any backend call", async () => {
    const k = mintKey({ alias: "pia-lang", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    const before = pianissimo.hits;
    const res = await transcribe(port, k.plaintextKey, "pianissimo-sv", "en");
    expect(res.status).toBe(400);
    expect(pianissimo.hits).toBe(before);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);
    expect((await transcribe(port, k.plaintextKey, "pianissimo-sv", "auto")).status).toBe(200);
  });

  it("keeps every other model value on the Whisper backend", async () => {
    const k = mintKey({ alias: "pia-whisper", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    for (const model of [undefined, "whisper-1", "kb-whisper-large", "Pianissimo-SV"]) {
      const before = { w: whisper.hits, p: pianissimo.hits };
      const res = await transcribe(port, k.plaintextKey, model);
      expect(res.status).toBe(200);
      expect(whisper.hits).toBe(before.w + 1);
      expect(pianissimo.hits).toBe(before.p);
    }
  });

  it("enforces the allow-list per transcription model", async () => {
    const onlyPia = mintKey({ alias: "pia-only", tier: "guest", creditLimit: 1_000_000,
      modelAllowList: ["pianissimo-sv"] }, DEFAULTS);
    expect((await transcribe(port, onlyPia.plaintextKey, "pianissimo-sv")).status).toBe(200);
    expect((await transcribe(port, onlyPia.plaintextKey)).status).toBe(403);
    expect((await transcribe(port, onlyPia.plaintextKey, "whisper-1")).status).toBe(403);
    expect(await modelIds(port, onlyPia.plaintextKey)).toContain("pianissimo-sv");
    expect(await modelIds(port, onlyPia.plaintextKey)).not.toContain("whisper-1");

    const onlyWhisper = mintKey({ alias: "pia-whisper-only", tier: "guest", creditLimit: 1_000_000,
      modelAllowList: ["whisper-1"] }, DEFAULTS);
    const before = pianissimo.hits;
    expect((await transcribe(port, onlyWhisper.plaintextKey, "pianissimo-sv")).status).toBe(403);
    expect(pianissimo.hits).toBe(before);
    expect(lookupKey(onlyWhisper.plaintextKey)!.creditsUsed).toBe(0);
    expect(await modelIds(port, onlyWhisper.plaintextKey)).not.toContain("pianissimo-sv");
  });

  it("is neither offered nor routable when HOMESERVER_PIANISSIMO_URL is unset", async () => {
    const k = mintKey({ alias: "pia-off", tier: "guest", creditLimit: 1_000_000 }, DEFAULTS);
    expect(await modelIds(offPort, k.plaintextKey)).not.toContain("pianissimo-sv");
    const before = { w: whisper.hits, p: pianissimo.hits };
    const res = await transcribe(offPort, k.plaintextKey, "pianissimo-sv");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("model_not_found");
    expect(whisper.hits).toBe(before.w);
    expect(pianissimo.hits).toBe(before.p);
    expect(lookupKey(k.plaintextKey)!.creditsUsed).toBe(0);

    const onlyPia = mintKey({ alias: "pia-off-only", tier: "guest", creditLimit: 1_000_000,
      modelAllowList: ["pianissimo-sv"] }, DEFAULTS);
    // With the sidecar unset, a pianissimo-only key can use no transcription model at all, so it is
    // refused before the body is read.
    expect(await preBodyStatus(offPort, onlyPia.plaintextKey, "pianissimo-sv")).toBe(403);
  });
});
