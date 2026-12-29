import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// INFER-741 and INFER-742: the real scripts, in a temporary folder with its own home.
const SCRIPTS = resolve(import.meta.dirname, "../scripts");
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "prompt-scripts-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function script(name: string, args: string[] = [], imports: string[] = []): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), ...imports.flatMap((i) => ["--import", i]), join(SCRIPTS, name), ...args], {
    cwd: dir, encoding: "utf8", timeout: 30_000,
    env: { PATH: "/usr/bin:/bin", HOME: dir, NODE_NO_WARNINGS: "1", OPENROUTER_API_KEY: "test" },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r) + "\n").join("");
const read = (name: string) => readFileSync(join(dir, "data", name), "utf8");
const rowsOf = (name: string) => read(name).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

describe("extract-prompts", () => {
  const user = (content: unknown, extra: object = {}) => ({ type: "user", message: { role: "user", content }, ...extra });
  const image = { type: "image", source: {} };
  const extract = (messages: unknown[]) => {
    mkdirSync(join(dir, ".claude/projects/p"), { recursive: true });
    writeFileSync(join(dir, ".claude/projects/p/s.jsonl"), jsonl(messages));
    const r = script("extract-prompts.ts");
    expect(r).toMatchObject({ status: 0 });
    return rowsOf("prompts-extracted.jsonl").map((row) => row["prompt"]);
  };
  const text = (t: string) => ({ type: "text", text: t });

  it("takes prompts with images, and only what a person wrote", () => {
    expect(extract([
      user("A plain prompt that is long enough"),
      user([text("What is wrong in this picture?"), image]),
      user([text("First part of"), image, text("a prompt in two parts")]),
      user([text("<ide_opened_file>notes.md is open</ide_opened_file>"), text("Explain this file to me, please")]),
      user([{ type: "tool_result", content: "x" }, text("Text beside a tool result, long enough")]),
      user("Text that the program put in here", { isMeta: true }),
      user([text("List text that the program put in")], { isMeta: true }),
      user("A prompt that a model wrote to a subagent", { isSidechain: true }),
      user([text("too short"), image]),
      user([image]),
      user([text("[Request interrupted by user]")]),
      user([text("[Request interrupted by user for tool use]")]),
      user([text("<command-name>/clear</command-name> and more")]),
    ])).toEqual([
      "A plain prompt that is long enough",
      "What is wrong in this picture?",
      "First part of\na prompt in two parts",
      "Explain this file to me, please",
    ]);
  });

  it("writes an empty file when there are no prompts", () => {
    expect(extract([user("short")])).toEqual([]);
    expect(read("prompts-extracted.jsonl")).toBe("");
  });
});

describe("classify-prompts and analyze-prompts", () => {
  const prompt = (p: string, session = "s") => ({ project: "p", prompt: p, char_count: p.length, session_id: session });
  const good = { category: "coding", complexity: "simple", min_model_tier: "frontier", reasoning: "r" };
  const oldFailure = { category: "other", complexity: "simple", min_model_tier: "local-small", reasoning: "classification failed" };

  /** Prompts with FAIL get a refusal, with PROSE an answer that is not JSON, with ODD one
   *  that is JSON but no classification. Every call is logged. */
  function classify(prompts: unknown[], ...args: string[]): string[] {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data/prompts-extracted.jsonl"), jsonl(prompts));
    writeFileSync(join(dir, "calls"), "");
    const stub = join(dir, "stub.mjs");
    // Replaces the SDK's own call, so nothing can reach the network.
    writeFileSync(stub, `import { appendFileSync } from "node:fs";
      import OpenAI from ${JSON.stringify(import.meta.resolve("openai"))};
      OpenAI.Chat.Completions.prototype.create = async ({ messages }) => {
        const asked = messages[0].content.split('"""')[1].trim();
        appendFileSync("calls", JSON.stringify(asked) + "\\n");
        if (asked.includes("FAIL")) throw new Error("refused");
        const content = asked.includes("PROSE") ? "I think it is coding." : asked.includes("ODD") ? '{"category":"coding","complexity":"simple","min_model_tier":"huge"}' : asked.includes("EMPTY") ? "{}" : ${JSON.stringify(JSON.stringify(good))};
        return { choices: [{ message: { role: "assistant", content } }] };
      };`);
    const r = script("classify-prompts.ts", args, [pathToFileURL(stub).href]);
    expect(r).toMatchObject({ status: 0 });
    return readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string).sort();
  }
  const analyze = (rows?: unknown[]) => {
    mkdirSync(join(dir, "data"), { recursive: true });
    if (rows) writeFileSync(join(dir, "data/prompts-classified.jsonl"), jsonl(rows));
    return script("analyze-prompts.ts").out;
  };

  it("leaves failures out of every share, and says how many", () => {
    classify([prompt("one"), prompt("two FAIL"), prompt("three PROSE"), prompt("four ODD"), prompt("five EMPTY")]);
    expect(rowsOf("prompts-classified.jsonl").map((r) => r["classification"])).toEqual([good, null, null, null, null]);
    const out = analyze();
    expect(out).toContain("Total classified prompts: 1");
    expect(out).toContain("classification failed: 4");
    expect(out).toMatch(/any local model .* 0 \/ 1 = 0\.0%/);
  });

  it("says so when there are only failures, also in files from before", () => {
    const out = analyze([{ ...prompt("one"), classification: oldFailure }]);
    expect(out).toContain("classification failed: 1");
    expect(out).toContain("Nothing to analyse");
    expect(out).not.toMatch(/NaN|100\.0%/);
  });

  it("retries failures on --resume and ends with one row per prompt", () => {
    const start = "x".repeat(120);
    const prompts = [prompt("done"), prompt("failed before"), prompt(`${start} a`), prompt(`${start} b`), prompt("done", "s2"), prompt("twice"), prompt("twice")];
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "data/prompts-classified.jsonl"), jsonl([
      { ...prompts[0], classification: good },
      { ...prompts[0], classification: good }, // a duplicate from an earlier run
      { ...prompts[1], classification: oldFailure },
      { ...prompts[2], classification: good },
      { ...prompts[5], classification: good },
      { ...prompt("no longer in the input"), classification: good },
      { ...prompt("failed and no longer in the input"), classification: null, error: "e" },
    ]) + '{"project":"p","pro'); // interrupted in the middle of a line
    expect(classify(prompts, "--resume")).toEqual(["done", "failed before", "twice", `${start} b`]);

    const rows = rowsOf("prompts-classified.jsonl");
    const key = (r: Record<string, any>) => `${r["session_id"]} ${r["prompt"]}`;
    expect(rows.map(key).sort()).toEqual([...prompts, prompt("no longer in the input")].map(key).sort());
    expect(rows.every((r) => r["classification"].reasoning === "r")).toBe(true);
    expect(existsSync(join(dir, "data/prompts-classified.jsonl.tmp"))).toBe(false);
    expect(classify(prompts, "--resume")).toEqual([]);
  });
});
