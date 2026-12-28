import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOOM_CONSTRAINT_MANIFESTS, LOOM_MODEL_IDS, delegatedFormat, loomCanServe, loomConstraintIds, unsupportedLoomField } from "../src/homeserver/loom-request-guard.js";
import { currentModel } from "../src/homeserver/orchestrator.js";

afterEach(() => vi.unstubAllGlobals());

describe("Loom request guard (INFER-685)", () => {
  it("covers every deployment spec that serves on Loom", () => {
    const dir = new URL("../deploy/specs/", import.meta.url);
    const loomKeys = readdirSync(dir).filter((f) => f.endsWith(".yaml"))
      .map((f) => readFileSync(new URL(f, dir), "utf8"))
      .filter((text) => /^runtime_kind: loom$/m.test(text))
      .map((text) => /^key: (\S+)$/m.exec(text)![1]!);
    expect(new Set(loomKeys)).toEqual(LOOM_MODEL_IDS);
  });

  it.each([
    [{ response_format: { type: "json_schema", json_schema: {} } }, "response_format"],
    [{ stop: "END" }, "stop"],
    [{ tool_choice: { type: "function", function: { name: "f" } } }, "tool_choice"],
    [{ grammar: "root ::= x" }, "grammar"],
    [{ json_schema: { type: "object" } }, "json_schema"],
    [{ function_call: { name: "f" } }, "function_call"],
    [{ response_format: null, stop: [], tool_choice: "none" }, null],
    [{ response_format: { type: "text" }, stop: [""], tool_choice: "auto" }, null],
    [{ min_p: 0.05, presence_penalty: 1 }, null],
  ])("%j -> %s", (body, field) => {
    expect(unsupportedLoomField("qwen4-35b-a3b-loom", body)).toBe(field);
    expect(unsupportedLoomField("qwen4-35b-a3b", body)).toBeNull();
  });

  it("is picked for a request that names no model only when it is loaded and can honour the request", async () => {
    const running = (ids: string[]) => vi.stubGlobal("fetch", async () => Response.json({
      running: ids.map((model) => ({ model, state: "ready" })),
    }));
    running(["qwen4-35b-a3b-loom"]);
    expect(await currentModel()).toBeNull();
    expect(await currentModel("qwen4-35b-a3b-loom")).toBe("qwen4-35b-a3b-loom");
    const serves = (body: Record<string, unknown>) => (model: string) => loomCanServe({}, model, body);
    expect(await currentModel(undefined, [], serves({}))).toBe("qwen4-35b-a3b-loom");
    expect(await currentModel(undefined, [], serves({ stop: ["END"] }))).toBeNull();
    running(["qwen4-35b-a3b-loom", "qwen4-35b-a3b"]);
    expect(await currentModel()).toBe("qwen4-35b-a3b");
    expect(await currentModel(undefined, [], serves({ stop: ["END"] }))).toBe("qwen4-35b-a3b");
    running([]);
    expect(await currentModel(undefined, [], serves({}))).toBeNull();
  });
});

describe("a request that names no model (INFER-685)", () => {
  it.each([
    [{ messages: [], stream: true, temperature: 1, top_p: 0.9, seed: 1, max_tokens: 5, min_p: 0, logprobs: null }, true],
    [{ chat_template_kwargs: { enable_thinking: false } }, true],
    [{ chat_template_kwargs: { custom: 1 } }, false],
    [{ min_p: 0.1 }, false],
    [{ top_k: -1 }, false],
    [{ temperature: 0, top_p: 1, top_k: 0, seed: -1 }, true],
    [{ temperature: -1 }, false],
    [{ temperature: "1" }, false],
    [{ top_p: 0 }, false],
    [{ top_p: 1.5 }, false],
    [{ seed: 1.5 }, false],
    [{ reasoning_effort: "ultra" }, false],
    [{ reasoning_effort: "low", chat_template_kwargs: { enable_thinking: true, reasoning_effort: "minimal" } }, true],
    [{ reasoning_effort: "low", chat_template_kwargs: { reasoning_effort: "high" } }, false],
    [{ reasoning_effort: "low", chat_template_kwargs: { enable_thinking: false } }, false],
    [{ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } }, true],
    [{ chat_template_kwargs: { enable_thinking: "false" } }, false],
    [{ reasoning_budget_tokens: 2048 }, false],
    [{ logprobs: true }, false],
    [{ repeat_penalty: 1.3 }, false],
    [{ tools: [], parallel_tool_calls: false }, false],
    [{ stop: "END" }, false],
    [{ response_format: { type: "json_object" } }, false],
  ])("%j may use Loom: %s", (body, expected) => {
    expect(loomCanServe({}, "qwen4-35b-a3b-loom", body)).toBe(expected);
  });
});

describe("constraints follow the served package (INFER-701)", () => {
  const MODEL = "qwen4-35b-a3b-loom";
  const [MANIFEST] = [...LOOM_CONSTRAINT_MANIFESTS] as [string];
  const STOCK = "123d03a713ca39736b6832d9af40ed8698e1cc00868a2fad88184cb694736b42";
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const attested = (patch: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "loom-attest-"));
    dirs.push(dir);
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, `${MODEL}.json`), JSON.stringify({ schema: 1, model: MODEL, runtimeManifestSha256: MANIFEST, ...patch }), { mode: 0o644 });
    return { modelAttestationDir: dir, modelAttestationOwnerUid: process.getuid!() };
  };

  it("lists reviewed manifests only", () => {
    const folder = new URL("../deploy/canary/loom/", import.meta.url);
    const manifests = readdirSync(folder).filter((f) => f.endsWith(".json"))
      .map((f) => createHash("sha256").update(readFileSync(new URL(f, folder))).digest("hex"));
    for (const digest of LOOM_CONSTRAINT_MANIFESTS) expect(manifests).toContain(digest);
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
