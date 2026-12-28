import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initDb } from "../src/db.js";
import { resetConfig, setConfig } from "../src/homeserver/config.js";
import { startGateway } from "../src/homeserver/gateway.js";
import { InvalidScopeError, lookupKey, mintKey, type KeyScope } from "../src/homeserver/keystore.js";
import { getRequestLog } from "../src/homeserver/request-log.js";
import { SPEECH_MAX_CHARS, parseSpeechRequest, parseSpeechSocket } from "../src/homeserver/speech.js";

/** INFER-706: POST /v1/audio/speech, its `tts` scope and the sidecar files in deploy/tts. */

const WAV = Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1"), Buffer.alloc(64)]);
const TEXT = "Hemlig mening åäö.";
let dir: string;
let sidecar: Server;
let answer: { status: number; body: Buffer; hang?: boolean };
let seen: unknown[];
let closed = 0;
let port = 0;
let offPort = 0;
const stops: Array<() => Promise<void>> = [];

const key = (scope: KeyScope, extra: Partial<Parameters<typeof mintKey>[0]> = {}): string =>
  mintKey({ alias: `k-${scope}-${Math.random().toString(36).slice(2)}`, tier: scope === "tts" ? "guest" : "owner", scope, rpm: 1000, tpm: 100_000, dailyTokenBudget: 0, maxParallel: 4, ...extra }).plaintextKey;

const speak = (bearer: string, body: unknown = { model: "piper-sv", input: TEXT }, at = port): Promise<Response> =>
  fetch(`http://127.0.0.1:${at}/v1/audio/speech`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const errorOf = async (r: Response): Promise<string> => ((await r.json()) as { error: { code: string } }).error.code;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tts-"));
  initDb(join(dir, "test.db"));
  const socket = join(dir, "tts.sock");
  sidecar = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) as unknown });
      res.on("close", () => { if (!res.writableEnded) closed++; });
      if (answer.hang) return;
      res.writeHead(answer.status, { "content-type": "audio/wav" });
      res.end(answer.body);
    });
  });
  await new Promise<void>((done) => sidecar.listen(socket, done));
  process.env["HOMESERVER_HOST"] = "127.0.0.1";
  process.env["HOMESERVER_PORT"] = "0";
  process.env["LMSTUDIO_BASE_URL"] = "http://127.0.0.1:59999/v1"; // dead: speech never needs it
  resetConfig();
  setConfig({ ttsSocket: "" });
  const off = await startGateway();
  offPort = off.port;
  setConfig({ ttsSocket: socket });
  const on = await startGateway();
  port = on.port;
  stops.push(off.stop, on.stop);
});
beforeEach(() => { answer = { status: 200, body: WAV }; seen = []; });
afterAll(async () => {
  for (const stop of stops) await stop();
  sidecar.closeAllConnections();
  await new Promise((done) => sidecar.close(done));
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /v1/audio/speech", () => {
  it("returns the sidecar's audio, counts characters as tokens and logs no text", async () => {
    const k = key("tts");
    const r = await speak(k, { model: "piper-sv", input: ` ${TEXT}\u0007 `, voice: "nst", response_format: "wav", speed: 1.5 });
    expect(r.status).toBe(200);
    expect([r.headers.get("content-type"), r.headers.get("cache-control"), r.headers.get("x-content-type-options")])
      .toEqual(["audio/wav", "no-store", "nosniff"]);
    expect(Buffer.from(await r.arrayBuffer()).equals(WAV)).toBe(true);
    expect(seen).toEqual([{ url: "/speak", body: { input: TEXT, speed: 1.5 } }]);
    const row = await vi.waitFor(() => {
      const found = getRequestLog(50).find((e) => e.model === "piper-sv");
      expect(found).toBeDefined();
      return found!;
    });
    expect(row.status).toBe(200);
    expect(JSON.stringify(row)).not.toContain("Hemlig");
  });

  it("stops a key at its token budget and charges nothing for a failed call", async () => {
    const k = key("tts", { dailyTokenBudget: 30 });
    answer = { status: 500, body: Buffer.from("{}") };
    expect((await speak(k)).status).toBe(502);
    answer = { status: 200, body: WAV };
    expect((await speak(k)).status).toBe(200); // 18 characters
    expect((await speak(k)).status).toBe(429);
    expect(seen).toHaveLength(2);
    // A text that turns out too long has cost the work, so it is charged.
    const other = key("tts", { dailyTokenBudget: 30 });
    answer = { status: 422, body: Buffer.from("{}") };
    expect((await speak(other)).status).toBe(400);
    expect((await speak(other)).status).toBe(429);
  });

  it("only takes tts and admin keys, and is off without a socket", async () => {
    for (const scope of ["agent", "ask", "inference", "monitor", "render", "maintenance"] as const) {
      expect((await speak(key(scope))).status, scope).toBe(403);
    }
    expect(seen).toEqual([]);
    expect((await speak(key("admin"))).status).toBe(200);
    const off = await speak(key("tts"), undefined, offPort);
    expect([off.status, await errorOf(off)]).toEqual([404, "not_found"]);
    expect((await speak(key("tts", { modelAllowList: ["other"] }))).status).toBe(403);
  });

  it("keeps a tts key away from everything else", async () => {
    const headers = { authorization: `Bearer ${key("tts")}`, "content-type": "application/json" };
    for (const [method, path] of [
      ["GET", "/v1/models"], ["GET", "/portal/me"], ["GET", "/metrics"], ["GET", "/v1/audio/speech"],
      ["POST", "/v1/chat/completions"], ["POST", "/v1/audio/transcriptions"], ["POST", "/mcp"], ["POST", "/v1/audio/speech/"],
    ] as const) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(r.status, path).toBe(403);
      expect(await errorOf(r)).toBe("route_not_allowed");
    }
    expect((await fetch(`http://127.0.0.1:${port}/healthz`, { headers })).status).toBe(200);
  });

  it("maps sidecar faults without passing its body on", async () => {
    const k = key("tts");
    for (const [status, body, expected] of [[503, "x", 503], [400, "secret", 502], [422, "secret", 400], [200, "not audio", 502]] as const) {
      answer = { status, body: Buffer.from(body) };
      const r = await speak(k);
      expect(r.status).toBe(expected);
      if (expected === 503) expect(r.headers.get("retry-after")).not.toBeNull();
      expect(await r.text()).not.toContain(body === "x" ? "xx" : body);
    }
    setConfig({ ttsSocket: join(dir, "missing.sock") });
    const gone = await startGateway();
    expect((await speak(k, undefined, gone.port)).status).toBe(502);
    await gone.stop();
  });

  it("stops the sidecar call when the client leaves", async () => {
    answer.hang = true;
    const before = closed;
    const req = httpRequest({ port, host: "127.0.0.1", method: "POST", path: "/v1/audio/speech", headers: { authorization: `Bearer ${key("tts")}`, "content-type": "application/json" } });
    req.on("error", () => undefined);
    req.end(JSON.stringify({ model: "piper-sv", input: TEXT }));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    req.destroy();
    await vi.waitFor(() => expect(closed).toBe(before + 1));
  });

  it("charges a client that leaves while its text is spoken", async () => {
    const k = key("tts", { dailyTokenBudget: 30 });
    answer.hang = true;
    const before = closed;
    const leaving = new AbortController();
    const call = fetch(`http://127.0.0.1:${port}/v1/audio/speech`, {
      method: "POST", signal: leaving.signal,
      headers: { authorization: `Bearer ${k}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "piper-sv", input: TEXT }),
    }).catch(() => undefined);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    leaving.abort();
    await call;
    await vi.waitFor(() => expect(closed).toBe(before + 1));
    answer = { status: 200, body: WAV };
    await vi.waitFor(async () => expect((await speak(k)).status).toBe(429));
  });

  it("refuses a body over the limit", async () => {
    expect((await speak(key("tts"), { model: "piper-sv", input: "a".repeat(40_000) })).status).toBe(413);
  });
});

describe("request and configuration", () => {
  it("refuses what it does not support", () => {
    const ok = { model: "piper-sv", input: "Hej" };
    expect(parseSpeechRequest(ok)).toEqual({ input: "Hej", speed: 1 });
    expect(parseSpeechRequest({ ...ok, input: "å".repeat(SPEECH_MAX_CHARS) })).toHaveProperty("input");
    for (const [change, param] of [
      [{ model: "tts-1" }, "model"], [{ voice: "alloy" }, "voice"], [{ response_format: "mp3" }, "response_format"],
      [{ speed: 0.4 }, "speed"], [{ speed: 2.1 }, "speed"], [{ speed: "1" }, "speed"], [{ speed: null }, undefined],
      [{ input: "" }, "input"], [{ input: " …! " }, "input"], [{ input: 7 }, "input"],
      [{ input: "å".repeat(SPEECH_MAX_CHARS + 1) }, "input"], [{ instructions: "x" }, null],
    ] as const) {
      const r = parseSpeechRequest({ ...ok, ...change }) as { param?: string | null };
      expect(r.param, JSON.stringify(change).slice(0, 60)).toBe(param);
    }
    expect(parseSpeechRequest(null)).toHaveProperty("message");
    expect(parseSpeechRequest([ok])).toHaveProperty("message");
  });

  it("takes only an absolute socket path", () => {
    expect(parseSpeechSocket(undefined)).toBe("");
    expect(parseSpeechSocket(" /run/gille-tts/tts.sock ")).toBe("/run/gille-tts/tts.sock");
    for (const bad of ["tts.sock", "http://127.0.0.1:1", "/run/../etc/x"]) expect(() => parseSpeechSocket(bad)).toThrow();
  });

  it("limits a tts key to 90 days and keeps its scope when read back", () => {
    expect(lookupKey(key("tts"))?.scope).toBe("tts");
    expect(() => key("tts", { ttlSeconds: 91 * 86_400 })).toThrow();
    expect(() => mintKey({ alias: "guest-ask", tier: "guest", scope: "ask" })).toThrow(InvalidScopeError);
  });
});

describe("deploy/tts", () => {
  const read = (path: string): string => readFileSync(resolve(path), "utf8");
  const unit = read("deploy/tts/gille-tts.service");
  const install = read("deploy/tts/install.sh");

  it("runs without network, GPU or access for others", () => {
    for (const line of ["DynamicUser=yes", "Group=gille-gateway", "RuntimeDirectoryMode=0750", "UMask=0007", "PrivateNetwork=true",
      "PrivateDevices=true", "RestrictAddressFamilies=AF_UNIX", "ProtectSystem=strict", "MemorySwapMax=0", "NoNewPrivileges=true"]) {
      expect(unit.split("\n")).toContain(line);
    }
    expect(unit.match(/^InaccessiblePaths=.*/m)?.[0]).toContain("/var/lib/gille-inference");
  });

  it("uses one socket path, and the same voice as the Hermes installer", () => {
    const socket = /^SOCK=(.+)$/m.exec(install)![1]!;
    for (const text of [unit, read("deploy/env.example"), read("deploy/tts/README.md")]) expect(text).toContain(socket);
    for (const name of ["VOICE_ONNX_SHA256", "VOICE_JSON_SHA256"]) {
      const pin = new RegExp(`^${name}=[0-9a-f]{64}`, "m");
      expect(pin.exec(install)?.[0]).toBe(pin.exec(read("deploy/hermes-voice/install.sh"))?.[0]);
    }
    expect(spawnSync("bash", ["-n", resolve("deploy/tts/install.sh")]).status).toBe(0);
  });

  it("the install check accepts a healthy sidecar's large answer and nothing else", async () => {
    const fn = (name: string): string => new RegExp(`^${name}\\(\\) \\{(?:.* \\}$|[^]*?^\\}$)`, "m").exec(install)![0];
    const program = `set -euo pipefail\nrunuser() { shift 3; "$@"; }\n${fn("bg_wait")}\n${fn("speaks")}\nspeaks && echo yes || echo no`;
    const check = (): Promise<string> => new Promise((done) => {
      const child = spawn("bash", ["-c", program], { env: { ...process.env, SOCK: join(dir, "tts.sock"), GATEWAY: "x" } });
      let out = "";
      child.stdout.on("data", (c: Buffer) => { out += c.toString(); });
      child.on("close", () => done(out.trim()));
    });
    answer = { status: 200, body: Buffer.concat([WAV, Buffer.alloc(300_000)]) };
    expect(await check()).toBe("yes");
    answer = { status: 200, body: Buffer.from("not audio") };
    expect(await check()).toBe("no");
    answer = { status: 500, body: WAV };
    expect(await check()).toBe("no");
  });

  it("keeps Piper's log lines about the text out of the journal", () => {
    const server = read("deploy/tts/tts-server.py");
    expect(server.indexOf("logging.disable(logging.CRITICAL)")).toBeGreaterThan(-1);
    expect(server.indexOf("logging.disable(logging.CRITICAL)")).toBeLessThan(server.indexOf("PiperVoice.load("));
  });

  it("the sidecar refuses bad requests, bounds its work and stops when the client leaves", () => {
    // The server's own logic with a stand-in voice; Piper itself is not installed in CI.
    const program = `
import importlib.util, sys, types, wave, io, socket, threading, http.client, time
spec = importlib.util.spec_from_file_location("tts", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
assert m.parse_request(b'{"input":"Hej"}') == ("Hej", 1.0)
for bad in [b'', b'[]', b'{}', b'{"input":""}', b'{"input":5}', b'{"input":"a","speed":true}', b'{"input":"a","speed":3}', b'{"input":"a","speed":NaN}', b'\\xff', b'{"input":"' + b'a' * 2001 + b'"}']:
    assert m.parse_request(bad) is None, bad
used = []
class Voice:
    config = types.SimpleNamespace(sample_rate=100, length_scale=None)
    def synthesize(self, text, config):
        used.append(config)
        for _ in range(int(text)): yield types.SimpleNamespace(audio_int16_bytes=b"\\0\\0" * 100)
make = lambda length_scale: length_scale
w = wave.open(io.BytesIO(m.speak(Voice(), make, "3", 2.0)))
assert (w.getnframes(), w.getframerate(), used) == (300, 100, [0.5])
try: m.speak(Voice(), make, "301", 1.0); raise SystemExit("no limit")
except m.TooLong: pass
assert m.parse_request(b'{"input":"a [[x]] b"}')[0] == "a  x  b"
# A long sentence is cut at a pause, between words or, failing both, at the limit; nothing is lost.
for sentence in [list("ab, cd " * 200), list("abcd " * 200), list("x" * 1000), list("kort")]:
    pieces = list(m.split_phonemes(sentence))
    assert sum(pieces, []) == sentence and max(map(len, pieces)) <= m.MAX_PHONEMES
assert "".join(next(m.split_phonemes(list("ab, cd " * 200)))).endswith(",")
class Long(Voice):
    def phonemize(self, text): return [list("a " * 1000)]
long = Long(); m.limit_sentences(long)
assert len(long.phonemize("")) >= 2000 / m.MAX_PHONEMES
# The speech stops when the client leaves.
stopped = threading.Event()
def synthesize(text, speed, gone):
    for _ in range(500):
        if gone(): stopped.set(); raise m.ClientGone
        if text == "kort": return b"RIFF"
        time.sleep(0.01)
    return b"late"
path = sys.argv[2]
server = m.UnixServer(path, m.make_handler(synthesize, threading.Semaphore(1)))
threading.Thread(target=server.serve_forever, daemon=True).start()
def ask(text):
    c = http.client.HTTPConnection("x"); c.sock = socket.socket(socket.AF_UNIX); c.sock.connect(path)
    c.request("POST", "/speak", '{"input":"%s"}' % text); return c
gone = ask("lang"); time.sleep(0.05); gone.sock.close()
assert stopped.wait(5)
assert ask("kort").getresponse().read() == b"RIFF"
print("ok")`;
    const r = spawnSync("python3", ["-I", "-B", "-c", program, resolve("deploy/tts/tts-server.py"), join(dir, "py.sock")], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("ok");
  });
});
