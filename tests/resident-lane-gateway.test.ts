import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db.js";

/** INFER-746: a guest decision request is served while a chat request holds the only shared slot. */
const ENV = {
  HOMESERVER_HOST: "127.0.0.1", HOMESERVER_PORT: "0", HOMESERVER_MAX_INFLIGHT: "1", HOMESERVER_API_KEYS: "",
  HOMESERVER_SYSTEMONE_MODELS: "clef-flash,bespoke-nimble-9b", HOMESERVER_RESIDENT_SETS: "m1+clef-flash",
  HOMESERVER_RESIDENT_LANE_MODEL: "clef-flash", HOMESERVER_RESIDENT_LANE_QUEUE_MS: "300",
};
const saved = new Map<string, string | undefined>();
let backend: Server;
let port = 0;
let stop: (() => Promise<void>) | null = null;
let token = "";
const heldChats: ServerResponse[] = [];

beforeAll(async () => {
  initDb(join(mkdtempSync(join(tmpdir(), "resident-lane-")), "test.db"));
  const json = (res: ServerResponse, body: unknown): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  backend = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/running") json(res, { running: [] });
      else if (req.url === "/v1/models") json(res, { data: [{ id: "m1" }, { id: "clef-flash" }, { id: "bespoke-nimble-9b" }] });
      else if (req.url?.endsWith("/systemone")) json(res, { answers: { urgent: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 0 } });
      else heldChats.push(res);
    });
  });
  await new Promise<void>((r) => backend.listen(0, "127.0.0.1", () => r()));
  const env = { ...ENV, LMSTUDIO_BASE_URL: `http://127.0.0.1:${(backend.address() as { port: number }).port}/v1` };
  for (const [name, value] of Object.entries(env)) { saved.set(name, process.env[name]); process.env[name] = value; }
  const config = await import("../src/homeserver/config.js");
  config.resetConfig();
  expect(config.loadConfig()).toMatchObject({ residentLaneModel: "clef-flash", residentSets: [["m1", "clef-flash"]], residentLaneQueueMs: 300 });
  const { mintKey } = await import("../src/homeserver/keystore.js");
  token = mintKey({ alias: "resident-guest", tier: "guest", modelAllowList: ["m1", "clef-flash", "bespoke-nimble-9b"], creditLimit: 100_000 },
    { rpm: 1000, tpm: 1_000_000, dailyTokenBudget: 0, maxParallel: 4 }).plaintextKey;
  const handle = await (await import("../src/homeserver/gateway.js")).startGateway();
  port = handle.port;
  stop = handle.stop;
});

afterAll(async () => {
  await stop?.();
  await new Promise<void>((r) => backend.close(() => r()));
  for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
});

const post = (path: string, body: unknown): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
});
const decide = (model: string): Promise<Response> =>
  post("/v1/systemone", { model, state: "x", questions: { urgent: { type: "noul", instructions: "Urgent?" } } });

it("serves the resident decision model beside a running chat, and only that model", async () => {
  const chat = post("/v1/chat/completions", { model: "m1", messages: [{ role: "user", content: "hi" }] });
  await expect.poll(() => heldChats.length).toBe(1);
  expect((await decide("clef-flash")).status).toBe(200);
  const other = await decide("bespoke-nimble-9b");
  expect(other.status).toBe(503);
  expect(await other.json()).toMatchObject({ error: { busy_reason: "at_capacity" } });
  heldChats[0]!.writeHead(200, { "content-type": "application/json" });
  heldChats[0]!.end(JSON.stringify({ id: "c", object: "chat.completion", model: "m1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  expect((await chat).status).toBe(200);
});
