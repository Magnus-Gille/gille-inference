import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/toolcall-agentic-gate.py (INFER-538): the gate must be fail-closed. A lane is QUALIFIED
 * only when every blocking case passes, nothing leaks template markers, every call is well-formed
 * and schema-valid, and the agentic tasks succeed. The stub in tests/fixtures proves that a
 * correct lane can actually reach QUALIFIED, so the gate is not vacuously strict.
 */

const GATE = resolve(__dirname, "..", "scripts", "toolcall-agentic-gate.py");
const STUB = resolve(__dirname, "fixtures", "toolcall-gate-stub.py");

function py(expr: string, input: unknown = null): unknown {
  const code = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location("g", ${JSON.stringify(GATE)})`,
    "g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)",
    "x = json.loads(sys.stdin.read())",
    `print(json.dumps(${expr}))`,
  ].join("\n");
  return JSON.parse(execFileSync("python3", ["-c", code], { input: JSON.stringify(input), encoding: "utf8" }));
}

function msg(calls: Array<[string, unknown]>, content: string | null = null) {
  return {
    choices: [
      {
        message: {
          content,
          tool_calls: calls.map(([name, args], i) => ({
            id: `c${i}`,
            type: "function",
            function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
          })),
        },
      },
    ],
  };
}

type Parsed = { calls: Array<{ name: string }>; malformed: string[]; unknown: string[]; schema: string[]; leaks: string[] };
const parse = (body: unknown): Parsed => py("g.parse_calls(g.extract_message(x), g.ALL_TOOLS)", body) as Parsed;

describe("parse_calls: fail-closed call hygiene", () => {
  it("accepts a schema-valid call", () => {
    const p = parse(msg([["get_weather", { city: "Stockholm", unit: "celsius" }]]));
    expect(p.calls.map((c) => c.name)).toEqual(["get_weather"]);
    expect([...p.malformed, ...p.unknown, ...p.schema, ...p.leaks]).toEqual([]);
  });

  it("flags unparsable arguments as malformed and drops the call", () => {
    const p = parse(msg([["get_weather", '{"city": "Stock']]));
    expect(p.calls).toEqual([]);
    expect(p.malformed).toHaveLength(1);
  });

  it("flags enum, type, pattern, nested and extra-property violations", () => {
    const p = parse(
      msg([
        ["get_weather", { city: "Oslo", unit: "kelvin" }],
        ["search_flights", { origin: "arn", destination: "JFK", date: "15/01/2027", passengers: "2", extra: 1 }],
        ["create_ticket", { title: "t", priority: "high", labels: ["a", 3], assignee: { name: "x" } }],
      ]),
    );
    const joined = p.schema.join("\n");
    expect(joined).toContain("get_weather.unit: not in enum");
    expect(joined).toContain("search_flights.origin: pattern mismatch");
    expect(joined).toContain("search_flights.date: pattern mismatch");
    expect(joined).toContain("search_flights.passengers: expected integer");
    expect(joined).toContain("search_flights.extra: unexpected property");
    expect(joined).toContain("create_ticket.labels[1]: expected string");
    expect(joined).toContain("create_ticket.assignee.email: missing");
  });

  it("flags undeclared tools and leaked template markers", () => {
    const p = parse(msg([["rm_rf", {}]], "ok<|end_message|>"));
    expect(p.unknown).toEqual(["rm_rf"]);
    expect(p.leaks).toEqual(["<|end_message|>"]);
  });

  it("treats a response without a message as malformed instead of throwing", () => {
    expect(parse({ choices: null }).malformed).toEqual(["no message in response"]);
    expect(parse({ choices: [{ message: { tool_calls: "x" } }] }).malformed).toEqual(["tool_calls is not a list"]);
  });
});

describe("reassemble_stream", () => {
  it("concatenates split tool_call deltas by index", () => {
    const body = py("g.reassemble_stream(x)", [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "get_weather", arguments: '{"ci' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "b", function: { name: "get_time", arguments: "{}" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Oslo"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]) as { choices: Array<{ message: { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }> };
    const calls = body.choices[0].message.tool_calls;
    expect(calls.map((c) => [c.id, c.function.name, c.function.arguments])).toEqual([
      ["a", "get_weather", '{"city":"Oslo"}'],
      ["b", "get_time", "{}"],
    ]);
  });
});

describe("summarize_rows verdicts", () => {
  const ok = { kind: "case", case: "single_call", blocking: true, passed: true };
  const agent = { kind: "agent", case: "agent_fix_bug", blocking: true, passed: true, steps: 3 };
  const verdict = (rows: unknown[], partial = false) =>
    (py(`g.summarize_rows(x, 0.8, partial=${partial ? "True" : "False"})`, rows) as { verdict: string }).verdict;

  it("qualifies only a complete, clean run", () => {
    expect(verdict([ok, agent])).toBe("QUALIFIED");
  });
  it("a failing informational case does not block", () => {
    expect(verdict([ok, { ...ok, case: "parallel_calls", blocking: false, passed: false }, agent])).toBe("QUALIFIED");
  });
  it("a failing blocking trial blocks", () => {
    expect(verdict([ok, { ...ok, passed: false }, agent])).toBe("NOT_QUALIFIED");
  });
  it("leaks block even when the grade passed", () => {
    expect(verdict([{ ...ok, case: "parallel_calls", blocking: false, leaks: ["<|x|>"] }, ok, agent])).toBe("NOT_QUALIFIED");
  });
  it("transport errors, missing agentic rows and partial runs are INCOMPLETE", () => {
    expect(verdict([{ ...ok, passed: false, error: "URLError" }, agent])).toBe("INCOMPLETE");
    expect(verdict([ok])).toBe("INCOMPLETE");
    expect(verdict([ok, agent], true)).toBe("INCOMPLETE");
  });
});

describe("end to end against a scripted stub", () => {
  let server: ChildProcess | undefined;
  afterEach(() => server?.kill());

  async function startStub(mode: string): Promise<number> {
    server = spawn("python3", [STUB, mode]);
    return await new Promise<number>((res, rej) => {
      server!.stdout!.once("data", (d: Buffer) => res(Number(d.toString().trim())));
      server!.once("error", rej);
    });
  }

  async function runGate(mode: string) {
    const port = await startStub(mode);
    const out = join(mkdtempSync(join(tmpdir(), "tcgate-")), "r.jsonl");
    const r = spawnSync(
      "python3",
      [GATE, "run", "--base-url", `http://127.0.0.1:${port}/v1`, "--model", "m", "--label", mode, "--out", out, "--trials", "1", "--timeout", "10"],
      { encoding: "utf8" },
    );
    const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    return { status: r.status, summary: rows[rows.length - 1], rows };
  }

  it("a correct lane reaches QUALIFIED (exit 0)", async () => {
    const { status, summary, rows } = await runGate("oracle");
    expect(summary.verdict).toBe("QUALIFIED");
    expect(status).toBe(0);
    expect(rows.filter((r) => r.kind === "agent").every((r) => r.solved && r.testRuns >= 1)).toBe(true);
  }, 30_000);

  it("a text-only lane is NOT_QUALIFIED (exit 2)", async () => {
    const { status, summary } = await runGate("textonly");
    expect(summary.verdict).toBe("NOT_QUALIFIED");
    expect(status).toBe(2);
  }, 30_000);

  it("a failing endpoint is INCOMPLETE, never qualified", async () => {
    const { status, summary } = await runGate("error");
    expect(summary.verdict).toBe("INCOMPLETE");
    expect(status).toBe(2);
  }, 30_000);
});
