import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Matcher, TABLE_MAGIC, TOOL_TABLE_MAGIC, UnsupportedSchemaError } from "../src/homeserver/json-constraint.js";
import {
  LOOM_CONSTRAINT_MANIFESTS,
  LOOM_CONSTRAINT_MANIFESTS_BY_MODEL,
  LOOM_MODEL_IDS,
  TEXT_ONLY_LOOM_IDS,
  delegatedFormat,
  loomConstraintIds,
  loomToolCallSyntax,
  prepareLoomRequest,
  unsupportedLoomField,
} from "../src/homeserver/loom-request-guard.js";
import { ATEM_EOM_BYTE, ATEM_MESSAGE_BYTE, ATEM_START_BYTE } from "../src/homeserver/tool-call-constraint.js";
import { IMAGE_INPUT_MODELS } from "../src/homeserver/mcp-tool-defs.js";
import { currentModel } from "../src/homeserver/orchestrator.js";
import { selectRoutingEntry } from "../src/homeserver/routing-table-generator.js";

afterEach(() => vi.unstubAllGlobals());

const GLIMMER_MODEL = "muse-glimmer-1.5-30b-thinkingless-loom";
const GLIMMER_STAGE1_MANIFEST = "7f77fea1ee0cc45e1e8c2bfadaef26480abdad5b07cd8550a644503738d56ca5";
const GLIMMER_MANIFEST = "2e88cc44cb2b0a6dd015c8f0f102a6bd4958bfab7b32437b3157bf3d1be4c95c";

describe("Loom request guard (INFER-685)", () => {
  it("covers every deployment spec that serves on Loom", () => {
    const dir = new URL("../deploy/specs/", import.meta.url);
    const loomKeys = readdirSync(dir).filter((f) => f.endsWith(".yaml"))
      .map((f) => readFileSync(new URL(f, dir), "utf8"))
      .filter((text) => /^runtime_kind: loom$/m.test(text))
      // Decision models never take the chat route that this guard covers.
      .filter((text) => !/^api: systemone$/m.test(text))
      .map((text) => /^key: (\S+)$/m.exec(text)![1]!);
    expect(new Set(loomKeys)).toEqual(LOOM_MODEL_IDS);
  });

  it.each([
    [{ response_format: { type: "json_schema", json_schema: {} } }, "response_format"],
    [{ stop: "END" }, "stop"],
    [{ tool_choice: "required" }, "tool_choice"],
    [{ tool_choice: { type: "function", function: { name: "f" } } }, "tool_choice"],
    [{ grammar: "root ::= x" }, "grammar"],
    [{ json_schema: { type: "object" } }, "json_schema"],
    [{ function_call: { name: "f" } }, "function_call"],
    [{ response_format: null, stop: [], tool_choice: "none" }, null],
    [{ response_format: { type: "text" }, stop: [""], tool_choice: "auto" }, null],
    [{ min_p: 0.05, presence_penalty: 1 }, null],
  ])("%j -> %s", (body, field) => {
    expect(unsupportedLoomField("qwen4-35b-a3b-loom", body)).toBe(field);
    expect(unsupportedLoomField(GLIMMER_MODEL, body)).toBe(field);
    expect(unsupportedLoomField("qwen4-35b-a3b", body)).toBeNull();
  });

  it("names the image when a text-only model gets one (INFER-830)", () => {
    expect([...TEXT_ONLY_LOOM_IDS]).toEqual([...LOOM_MODEL_IDS].filter((id) => !IMAGE_INPUT_MODELS.has(id)));
    const text = { type: "text", text: "What is this?" };
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
    const ask = (content: unknown) => ({ messages: [{ role: "system", content: "Be brief." }, { role: "user", content }] });
    const refusal = prepareLoomRequest(GLIMMER_MODEL, ask([text, image]));
    expect(refusal).toMatchObject({ param: "messages" });
    expect(refusal!.message).toContain("image");
    for (const body of [ask("image_url"), ask([text]), ask([null]), { messages: [null] }, {}]) {
      expect(prepareLoomRequest(GLIMMER_MODEL, body)).toBeNull();
    }
    expect(prepareLoomRequest("qwen4-35b-a3b-loom", ask([text, image]))).toBeNull();
    expect(prepareLoomRequest("muse-glimmer-1.5-30b-thinkingless", ask([text, image]))).toBeNull();
  });

  it("is never picked for a request that names no model, but stays an explicit choice", async () => {
    const running = (ids: string[]) => vi.stubGlobal("fetch", async () => Response.json({
      running: ids.map((model) => ({ model, state: "ready" })),
    }));
    running(["qwen4-35b-a3b-loom"]);
    expect(await currentModel()).toBeNull();
    expect(await currentModel("qwen4-35b-a3b-loom")).toBe("qwen4-35b-a3b-loom");
    running([GLIMMER_MODEL]);
    expect(await currentModel()).toBeNull();
    expect(await currentModel(GLIMMER_MODEL)).toBe(GLIMMER_MODEL);
    running(["qwen4-35b-a3b-loom", GLIMMER_MODEL, "qwen4-35b-a3b"]);
    expect(await currentModel()).toBe("qwen4-35b-a3b");
  });

  it("configures manifest map and tool-call syntax for every Loom model and fails closed otherwise", () => {
    for (const model of LOOM_MODEL_IDS) {
      expect(Object.hasOwn(LOOM_CONSTRAINT_MANIFESTS_BY_MODEL, model)).toBe(true);
      expect(["qwen4", "atem15"]).toContain(loomToolCallSyntax(model));
    }
    expect(loomToolCallSyntax("qwen4-35b-a3b-loom")).toBe("qwen4");
    expect(loomToolCallSyntax(GLIMMER_MODEL)).toBe("atem15");
    expect(() => loomToolCallSyntax("unknown-model")).toThrow(UnsupportedSchemaError);
    expect(() => loomToolCallSyntax("toString")).toThrow(UnsupportedSchemaError);
    expect(() => loomToolCallSyntax("__proto__")).toThrow(UnsupportedSchemaError);
  });

  it("keeps Glimmer excluded from INFER-760 classify/extract routing approval until gated", () => {
    const row = (modelId: string, taskType: string, avgTokPerSec: number) => ({
      modelId,
      taskType,
      verdict: "viable" as const,
      attempts: 20,
      passes: 20,
      partials: 0,
      fails: 0,
      errors: 0,
      successRate: 1.0,
      avgTokPerSec,
      avgLatencyMs: 250,
      recommendation: "delegate-local" as const,
      frozen: false,
      lastEvaluatedAt: "2026-12-31T00:00:00Z",
    });
    const meta = {
      [GLIMMER_MODEL]: { thinking: false },
      "qwen4-35b-a3b-loom": { thinking: true },
    };
    for (const lane of ["classify", "extract"]) {
      // Glimmer alone is excluded (escalate-frontier), even with 100% pass rate.
      expect(selectRoutingEntry(lane, [row(GLIMMER_MODEL, lane, 80)], meta, 5).model).toBeNull();
      // Qwen 4 Loom remains approved for classify/extract and is selected even when Glimmer is faster.
      expect(selectRoutingEntry(lane, [row(GLIMMER_MODEL, lane, 80), row("qwen4-35b-a3b-loom", lane, 60)], meta, 5).model).toBe("qwen4-35b-a3b-loom");
    }
  });
});

describe("constraints follow the served package (INFER-701)", () => {
  const MODEL = "qwen4-35b-a3b-loom";
  const [MANIFEST] = [...LOOM_CONSTRAINT_MANIFESTS] as [string];
  const STOCK = "123d03a713ca39736b6832d9af40ed8698e1cc00868a2fad88184cb694736b42";
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const attested = (patch: Record<string, unknown> = {}, model = MODEL, manifest = MANIFEST) => {
    const dir = mkdtempSync(join(tmpdir(), "loom-attest-"));
    dirs.push(dir);
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, `${model}.json`), JSON.stringify({ schema: 1, model, runtimeManifestSha256: manifest, ...patch }), { mode: 0o644 });
    return { modelAttestationDir: dir, modelAttestationOwnerUid: process.getuid!() };
  };

  it("lists reviewed manifests only", () => {
    const folder = new URL("../deploy/canary/loom/", import.meta.url);
    const manifests = readdirSync(folder).filter((f) => f.endsWith(".json"))
      .map((f) => createHash("sha256").update(readFileSync(new URL(f, folder))).digest("hex"));
    for (const digest of LOOM_CONSTRAINT_MANIFESTS) expect(manifests).toContain(digest);
    expect(LOOM_CONSTRAINT_MANIFESTS.has(GLIMMER_STAGE1_MANIFEST)).toBe(false);
    expect([...LOOM_CONSTRAINT_MANIFESTS_BY_MODEL[GLIMMER_MODEL]!]).toEqual([GLIMMER_MANIFEST]);
    expect(manifests).toContain(GLIMMER_MANIFEST);
    expect(LOOM_CONSTRAINT_MANIFESTS.has(GLIMMER_MANIFEST)).toBe(false);
  });

  it("is on only for a safe attestation of an enforcing package", () => {
    const on = attested();
    expect([...loomConstraintIds(on, MODEL)]).toEqual([MODEL]);
    expect(loomConstraintIds(on, "qwen4-35b-a3b").size).toBe(0);
    expect(loomConstraintIds(on, null).size).toBe(0);
    for (const patch of [{ runtimeManifestSha256: STOCK }, { runtimeManifestSha256: undefined }, { model: "other" }, { schema: 2 }]) {
      expect(loomConstraintIds(attested(patch), MODEL).size).toBe(0);
    }
    expect(loomConstraintIds({ ...on, modelAttestationOwnerUid: process.getuid!() + 1 }, MODEL).size).toBe(0);
    expect(loomConstraintIds({ modelAttestationDir: "" }, MODEL).size).toBe(0);
    expect(loomConstraintIds({}, MODEL).size).toBe(0);
    const file = join(on.modelAttestationDir, `${MODEL}.json`);
    chmodSync(file, 0o666);
    expect(loomConstraintIds(on, MODEL).size).toBe(0);
    chmodSync(file, 0o644);
    expect(loomConstraintIds(on, MODEL).size).toBe(1);
    // The roster runner removes the file before it changes the entry.
    rmSync(file);
    expect(loomConstraintIds(on, MODEL).size).toBe(0);
    symlinkSync(join(attested().modelAttestationDir, `${MODEL}.json`), file);
    expect(loomConstraintIds(on, MODEL).size).toBe(0);
    rmSync(file);
    writeFileSync(file, "null");
    expect(loomConstraintIds(on, MODEL).size).toBe(0);
    rmSync(file);
    mkdirSync(file);
    expect(loomConstraintIds(on, MODEL).size).toBe(0);
  });

  it("enforces for Glimmer only with its own verified manifest (INFER-790)", () => {
    expect([...loomConstraintIds(attested({}, GLIMMER_MODEL, GLIMMER_MANIFEST), GLIMMER_MODEL)]).toEqual([GLIMMER_MODEL]);
    expect(loomConstraintIds(attested({}, MODEL, GLIMMER_MANIFEST), MODEL).size).toBe(0);
    const stage1 = attested({}, GLIMMER_MODEL, GLIMMER_STAGE1_MANIFEST);
    expect(loomConstraintIds(stage1, GLIMMER_MODEL).size).toBe(0);

    // Cross-model reuse: a verified Qwen 4 manifest attested under Glimmer's filename must fail closed.
    const crossModel = attested({}, GLIMMER_MODEL, MANIFEST);
    expect(loomConstraintIds(crossModel, GLIMMER_MODEL).size).toBe(0);

    // Refuses response_format and forced tool_choice when unverified.
    const ids = loomConstraintIds(stage1, GLIMMER_MODEL);
    const toolDef = { type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } };
    expect(prepareLoomRequest(GLIMMER_MODEL, { response_format: { type: "json_object" } }, ids, ids)).toMatchObject({ param: "response_format" });
    expect(prepareLoomRequest(GLIMMER_MODEL, { tools: [toolDef], tool_choice: "required" }, ids, ids)).toMatchObject({ param: "tool_choice" });
    expect(prepareLoomRequest(GLIMMER_MODEL, { tools: [toolDef], tool_choice: { type: "function", function: { name: "f" } } }, ids, ids)).toMatchObject({ param: "tool_choice" });

    // delegatedFormat drops implied JSON and throws on explicit JSON.
    const json = { type: "json_object" } as const;
    expect(delegatedFormat(stage1, GLIMMER_MODEL, json, false)).toEqual({});
    expect(() => delegatedFormat(stage1, GLIMMER_MODEL, json, true)).toThrow(/response_format/);
  });

  it("enables LJC2 JSON and LTC2 ATEM 1.5 constraints for Glimmer when a verified manifest is injected", () => {
    const TEST_DIGEST = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const cfg = attested({}, GLIMMER_MODEL, TEST_DIGEST);
    const ids = loomConstraintIds(cfg, GLIMMER_MODEL, { [GLIMMER_MODEL]: new Set([TEST_DIGEST]) });
    expect([...ids]).toEqual([GLIMMER_MODEL]);

    // LJC2 JSON format
    const jsonBody: Record<string, unknown> = { response_format: { type: "json_object" } };
    expect(prepareLoomRequest(GLIMMER_MODEL, jsonBody, ids, ids)).toBeNull();
    const jsonTable = new Uint8Array(Buffer.from(jsonBody["constraint"] as string, "base64"));
    expect(new DataView(jsonTable.buffer, jsonTable.byteOffset, jsonTable.byteLength).getUint32(0, true)).toBe(TABLE_MAGIC);

    // LTC2 ATEM 1.5 forced tool call (required and named)
    const toolDef = { type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } };
    const encodeAtem = (text: string): Uint8Array =>
      Buffer.concat(text.split(/(<\|start\|>|<\|message\|>|<\|eom\|>)/).map((part) =>
        part === "<|start|>" ? Buffer.of(ATEM_START_BYTE)
          : part === "<|message|>" ? Buffer.of(ATEM_MESSAGE_BYTE)
            : part === "<|eom|>" ? Buffer.of(ATEM_EOM_BYTE)
              : Buffer.from(part)));
    const expectedCall = ' to=get_weather<|message|><atem:function_calls>\n<atem:invoke name="get_weather">\n</atem:invoke>\n</atem:function_calls>';

    for (const toolChoice of ["required", { type: "function", function: { name: "get_weather" } }] as const) {
      const toolBody: Record<string, unknown> = { tools: [toolDef], tool_choice: toolChoice };
      expect(prepareLoomRequest(GLIMMER_MODEL, toolBody, ids, ids)).toBeNull();
      const toolTable = new Uint8Array(Buffer.from(toolBody["constraint"] as string, "base64"));
      expect(new DataView(toolTable.buffer, toolTable.byteOffset, toolTable.byteLength).getUint32(0, true)).toBe(TOOL_TABLE_MAGIC);
      const matcher = new Matcher({ table: toolTable, states: 0, classes: 0 });
      expect(matcher.accept(encodeAtem(expectedCall)) && matcher.complete).toBe(true);
    }
  });

  it("gives a delegated call its table, drops an implied format, and refuses an explicit one", () => {
    const json = { type: "json_object" } as const;
    const stock = attested({ runtimeManifestSha256: STOCK });
    expect(delegatedFormat(stock, "qwen4-35b-a3b", json, true)).toEqual({ responseFormat: json });
    expect(delegatedFormat(stock, MODEL, undefined, false)).toEqual({});
    expect(delegatedFormat(stock, MODEL, json, false)).toEqual({});
    expect(() => delegatedFormat(stock, MODEL, json, true)).toThrow(/response_format/);
    expect(delegatedFormat(attested(), MODEL, json, false)).toEqual({ responseFormat: json, constraint: expect.any(String) });
    expect(delegatedFormat(stock, MODEL, { type: "text" } as const, true)).toEqual({ responseFormat: { type: "text" } });
  });
});
