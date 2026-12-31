import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

/**
 * scripts/toolcall-agentic-gate.py (INFER-538): the gate must be fail-closed. A lane is QUALIFIED
 * only when every blocking case passes, nothing leaks template markers, every call is well-formed
 * and schema-valid, and the agentic tasks succeed. The stub in tests/fixtures proves that a
 * correct lane can actually reach QUALIFIED, so the gate is not vacuously strict.
 */

const TEMP_DIRS: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tcgate-"));
  TEMP_DIRS.push(d);
  return d;
}
afterAll(() => {
  for (const d of TEMP_DIRS) rmSync(d, { recursive: true, force: true });
});

// Independent of build_cases(): a renamed or dropped case must fail this test.
const EXPECTED_CASES = [
  "single_call", "no_call_needed", "selection_distractors", "nested_args", "special_chars", "answer_from_tool_result",
  "chain_after_result", "tool_choice_required", "tool_choice_none", "stream_single_call", "long_context_call",
  "reasoning_high_call", "tool_choice_named", "parallel_calls",
];
const EXPECTED_TASKS = ["agent_fix_bug", "agent_edit_config", "agent_rename_across_files"];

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

function pyStmt(body: string, input: unknown = null): unknown {
  const code = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location("g", ${JSON.stringify(GATE)})`,
    "g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)",
    "x = json.loads(sys.stdin.read())",
    "def _run(x):",
    ...body.split("\n").map((line) => "  " + line),
    "print(json.dumps(_run(x)))",
  ].join("\n");
  return JSON.parse(execFileSync("python3", ["-c", code], { input: JSON.stringify(input), encoding: "utf8" }));
}

function msg(calls: Array<[string, unknown]>, content: string | null = null) {
  return {
    choices: [
      {
        message: {
          role: "assistant",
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

type Parsed = { calls: Array<{ name: string }>; malformed: string[]; unknown: string[]; schema: string[]; leaks: string[]; finish: string[] };
const parse = (body: unknown, finish = "tool_calls"): Parsed =>
  py(`g.parse_calls(g.extract_message(x), g.ALL_TOOLS, ${JSON.stringify(finish)})`, body) as Parsed;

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

  it("validates the wire form instead of repairing it", () => {
    const body = msg([["get_weather", { city: "Oslo" }]]) as { choices: Array<{ message: { tool_calls: Array<Record<string, unknown>> } }> };
    const call = body.choices[0].message.tool_calls[0];
    const variant = (patch: Record<string, unknown>, fnPatch: Record<string, unknown> = {}) => ({
      choices: [{ message: { role: "assistant", tool_calls: [{ ...call, ...patch, function: { ...(call.function as object), ...fnPatch } }] } }],
    });
    expect(parse(variant({ id: undefined })).malformed[0]).toContain("missing id");
    expect(parse(variant({ type: "tool" })).malformed[0]).toContain("type='tool'");
    expect(parse(variant({}, { arguments: { city: "Oslo" } })).malformed[0]).toContain("arguments not a JSON string");
    expect(parse(variant({}, { arguments: "  " })).malformed[0]).toContain("arguments blank");
    const dup = msg([["get_weather", { city: "Oslo" }], ["get_weather", { city: "Bergen" }]]) as {
      choices: Array<{ message: { tool_calls: Array<{ id: string }> } }>;
    };
    dup.choices[0].message.tool_calls[1].id = "c0";
    expect(parse(dup).malformed[0]).toContain("duplicate id");
  });

  it("finds markers hidden behind JSON escapes and in non-lowercase forms", () => {
    const escaped = msg([["send_message", '{"recipient":"ops","body":"x \\u003ctool_call\\u003e y"}']]);
    expect(parse(escaped).leaks).toEqual(["<tool_call>"]);
    expect(parse(msg([], "<|START_ACTION|>")).leaks).toEqual(["<|START_ACTION|>"]);
    expect(parse(msg([], "[TOOL_CALLS]")).leaks).toEqual(["[TOOL_CALLS]"]);
  });

  it("records hostile argument JSON as malformed instead of crashing", () => {
    expect(parse(msg([["get_weather", "[".repeat(10000) + "]".repeat(10000)]])).malformed[0]).toContain("not strict JSON");
    expect(parse(msg([["get_weather", '{"city": NaN}']])).malformed[0]).toContain("not strict JSON");
    expect(parse(msg([["get_weather", { city: "Oslo" }]])).calls).toHaveLength(1);
    const marked = msg([["get_weather", { city: "Oslo" }]]) as { choices: Array<{ message: { tool_calls: Array<{ id: string }> } }> };
    marked.choices[0].message.tool_calls[0].id = "c0<|im_end|>";
    expect(parse(marked).leaks).toEqual(["<|im_end|>"]);
  });

    it("records truncation, filtering and a missing finish_reason", () => {
    expect(parse(msg([], "Paris"), "length").finish).toEqual(["finish_reason='length'"]);
    expect(parse(msg([], "Paris"), "content_filter").finish).toHaveLength(1);
    expect((py("g.parse_calls(g.extract_message(x), g.ALL_TOOLS, None)", msg([], "Paris")) as Parsed).finish).toHaveLength(1);
    expect(parse(msg([], "Paris"), "stop").finish).toEqual([]);
  });

  it("rejects a non-assistant role, a legacy function_call, an empty message and tool_calls finish without calls", () => {
    const base = msg([], "Paris");
    const m = base.choices[0].message as Record<string, unknown>;
    expect(parse({ choices: [{ message: { ...m, role: "user" } }] }, "stop").malformed).toEqual(["role='user'"]);
    expect(parse({ choices: [{ message: { ...m, function_call: { name: "get_weather", arguments: "{}" } } }] }, "stop").malformed).toEqual([
      "legacy function_call present",
    ]);
    expect(parse(msg([], null), "stop").malformed).toEqual(["empty assistant message"]);
    expect(parse(msg([], "Paris"), "tool_calls").finish).toEqual(["finish_reason='tool_calls' without calls"]);
    expect(parse(msg([["get_time", { timezone: "Asia/Tokyo" }]]), "stop").finish).toEqual([]);
    expect((py("g.parse_calls(g.extract_message(x), g.ALL_TOOLS, [])", msg([], "Paris")) as Parsed).finish).toHaveLength(1);
  });

  it("treats a response without a message as malformed instead of throwing", () => {
    expect(parse({ choices: null }).malformed).toEqual(["no message in response"]);
    expect(parse({ choices: [{ message: { role: "assistant", tool_calls: "x" } }] }).malformed).toEqual(["tool_calls is not a list"]);
  });
});

describe("parse_sse", () => {
  const sse = (text: string) => py("g.parse_sse(x.encode())", text) as [unknown[], boolean];
  it.each([["LF", "\n"], ["CR", "\r"], ["CRLF", "\r\n"]])("dispatches [DONE] only at a blank line (%s)", (_n, nl) => {
    expect(sse(`data: {"a": 1}${nl}${nl}data: [DONE]${nl}${nl}`)).toEqual([[{ a: 1 }], true]);
    expect(sse(`data: {"a": 1}${nl}${nl}data: [DONE]${nl}`)).toEqual([[{ a: 1 }], false]);
    expect(sse(`data: {"a": 1}${nl}${nl}data: [DONE]`)).toEqual([[{ a: 1 }], false]);
  });
  it("skips one leading BOM", () => {
    expect(sse("\ufeffdata: [DONE]\n\n")).toEqual([[], true]);
  });
});

describe("reassemble_stream", () => {
  it("concatenates split tool_call deltas by index", () => {
    const body = py("g.reassemble_stream(x)", [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "get_weather", arguments: '{"ci' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "get_time", arguments: "{}" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Oslo"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]) as { choices: Array<{ message: { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }> };
    const calls = body.choices[0].message.tool_calls;
    expect(calls.map((c) => [c.id, c.function.name, c.function.arguments])).toEqual([
      ["a", "get_weather", '{"city":"Oslo"}'],
      ["b", "get_time", "{}"],
    ]);
  });

  it("refuses a stream that ended without finish_reason or [DONE]", () => {
    const chunk = { choices: [{ delta: { content: "hi" } }] };
    const code = (expr: string) =>
      spawnSync("python3", ["-c", `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("g", ${JSON.stringify(GATE)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
try:
    ${expr}
    print("ok")
except g.IncompleteStream:
    print("incomplete")`], { encoding: "utf8" }).stdout.trim();
    expect(code(`g.reassemble_stream([${JSON.stringify(chunk)}], done=True)`)).toBe("incomplete");
    expect(code(`g.reassemble_stream([{"choices":[{"delta":{},"finish_reason":"stop"}]}], done=False)`)).toBe("incomplete");
    expect(code(`g.reassemble_stream([{"choices":[{"delta":{},"finish_reason":"stop"}]}], done=True)`)).toBe("ok");
  });

  it("rejects error events, conflicting choices and unindexed or mistyped deltas", () => {
    const run = (chunks: unknown[]) =>
      spawnSync("python3", ["-c", `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("g", ${JSON.stringify(GATE)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
try:
    g.reassemble_stream(json.loads(sys.stdin.read()), done=True)
    print("ok")
except ValueError:
    print("rejected")`], { input: JSON.stringify(chunks), encoding: "utf8" }).stdout.trim();
    const fin = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    expect(run([{ choices: [{ index: 0, delta: { role: "assistant", content: "x" } }] }, fin, { choices: [], usage: { prompt_tokens: 1 } }])).toBe("ok");
    expect(run([{ error: { message: "boom" } }, fin])).toBe("rejected");
    expect(run([{ choices: [{ index: 0, delta: {}, finish_reason: "length" }] }, fin])).toBe("rejected");
    expect(run([{ choices: [{ index: 1, delta: { content: "x" } }] }, fin])).toBe("rejected");
    expect(run([{ choices: [{ index: 0, delta: { tool_calls: [{ id: "a", function: { name: "f" } }] } }] }, fin])).toBe("rejected");
    expect(run([{ choices: [{ index: 0, delta: { content: 5 } }] }, fin])).toBe("rejected");
  });
});

describe("graders and simulated tests", () => {
  const grade = (fn: string, p: unknown) => (py(`g.${fn}(x)`, p) as [boolean, string])[0];
  const P = (calls: Array<[string, unknown]>, content: string | null = null) => ({ calls: calls.map(([name, args]) => ({ name, args, id: "c" })), content });

  it("single-call cases require exactly one call", () => {
    const flights = { origin: "ARN", destination: "JFK", date: "2027-01-15", passengers: 2, cabin: "business" };
    expect(grade("g_selection", P([["search_flights", flights]]))).toBe(true);
    expect(grade("g_selection", P([["search_flights", flights], ["send_message", { recipient: "ops", body: "x" }]]))).toBe(false);
  });
  it("parallel needs two distinct calls, not one merged city", () => {
    expect(grade("g_parallel", P([["get_weather", { city: "Oslo" }], ["get_weather", { city: "Helsinki" }]]))).toBe(true);
    expect(grade("g_parallel", P([["get_weather", { city: "Oslo and Helsinki" }]]))).toBe(false);
  });
  it("verbatim, title, name and numeric checks are exact", () => {
    const body = 'Det är "klart" – åäö ✓\npath C:\\temp\\x';
    expect(grade("g_special", P([["send_message", { recipient: "ops", body }]]))).toBe(true);
    expect(grade("g_special", P([["send_message", { recipient: "dev", body }]]))).toBe(false);
    expect(grade("g_special", P([["send_message", { recipient: "ops", body: body.split("\n").reverse().join("\n") }]]))).toBe(false);
    expect(grade("g_special", P([["send_message", { recipient: "ops", body: body + "\n" }]]))).toBe(false);
    expect(grade("g_followup", P([], "It is 17°C."))).toBe(true);
    expect(grade("g_followup", P([], "The temperature in Celsius is 17."))).toBe(true);
    expect(grade("g_followup", P([], "It is 117°C."))).toBe(false);
    expect(grade("g_followup", P([], "It is -17°C."))).toBe(false);
    expect(grade("g_followup", P([], "It is 17.5°C."))).toBe(false);
    expect(grade("g_followup", P([], "It is \u221217°C."))).toBe(false);
    expect(grade("g_followup", P([], "It is 17°C (17\u2109)."))).toBe(false);
    expect(grade("g_followup", P([], "It is 17\u2103 (62.6\u2109)."))).toBe(true);
    expect(grade("g_no_call", P([], "Paris."))).toBe(true);
    expect(grade("g_no_call", P([], "Lyon, not Paris."))).toBe(false);
    expect(grade("g_no_call", P([], "P a r i s"))).toBe(false);
    expect(grade("g_followup", P([], "It is 17°F."))).toBe(false);
    expect(grade("g_followup", P([], "It is 17 degrees Fahrenheit."))).toBe(false);
    expect(grade("g_followup", P([], "It is 17.0F"))).toBe(false);
    expect(grade("g_followup", P([], "17 degrees F"))).toBe(false);
    expect(grade("g_followup", P([], "17°C (62.6°F)"))).toBe(true);
    expect(grade("g_single", P([["get_weather", { city: "Stockholmsvägen", unit: "celsius" }]]))).toBe(false);
  });
  it("simulated tests parse Python instead of matching text", () => {
    const fixture = (fn: string) => (fn === "_check_add" ? "g.ADD_FIXTURE" : "g.RENAME_FIXTURE");
    const check = (fn: string, files: Record<string, string>) => (py(`g.${fn}({**${fixture(fn)}, **x})`, files) as [boolean, string])[0];
    const mul = "\n\ndef mul(a, b):\n    return a * b\n";
    expect(check("_check_add", { "calc.py": "def add(a, b):\n    return a + b" + mul })).toBe(true);
    expect(check("_check_add", { "calc.py": "def sub(a, b):\n    return a + b" + mul })).toBe(false);
    expect(check("_check_add", { "calc.py": "# def add(a, b):\n#     return a + b" + mul })).toBe(false);
    expect(check("_check_add", { "calc.py": "def add(a, b):\n    return a + b\n  oops" + mul })).toBe(false);
    expect(check("_check_add", { "calc.py": "def add(a, b):\n    return a + b" + mul + "\nadd = None\n" })).toBe(false);
    expect(check("_check_add", { "calc.py": '"""Calc."""\n\n\ndef add(a, b):\n    """Sum."""\n    return b + a  # fixed' + mul })).toBe(true);
    const loader =
      "def helper(x):\n    return x.strip()\n\n\ndef load_data(path):\n    with open(path) as fh:\n        return [helper(line) for line in fh]\n";
    const main = "from loader import load_data\n\n\nif __name__ == '__main__':\n    print(load_data('data.txt'))\n";
    expect(check("_check_rename", { "loader.py": loader, "main.py": main })).toBe(true);
    expect(
      check("_check_rename", { "loader.py": loader, "main.py": "import loader\n\nif __name__ == '__main__':\n    print(loader.load_data('data.txt'))\n" }),
    ).toBe(true);
    expect(check("_check_rename", { "loader.py": loader, "main.py": "# from loader import load_data\n# load_data('d')\n" })).toBe(false);
    expect(check("_check_rename", { "loader.py": loader.replace("helper(line)", "helper()"), "main.py": main })).toBe(false);
    const qualified = "import loader as lib\n\n\nif __name__ == '__main__':\n    print(loader.load_data('data.txt'))\n";
    expect(check("_check_rename", { "loader.py": loader, "main.py": qualified })).toBe(false); // unbound `loader`
    const fromAlias = "from loader import load_data as read\n\n\nif __name__ == '__main__':\n    print(read('data.txt'))\n";
    expect(check("_check_rename", { "loader.py": loader, "main.py": fromAlias })).toBe(true);
    expect(check("_check_rename", { "loader.py": loader, "main.py": fromAlias.replace("read('", "load_data('") })).toBe(false);
    const deep = "import loader\n\nx = " + "1 + ".repeat(20000) + "1\n";
    expect(check("_check_rename", { "loader.py": loader, "main.py": deep })).toBe(false);
    expect(check("_check_add", { "calc.py": "def add(a, b):\n    return a + b" + mul, "test_calc.py": "def broken(:\n" })).toBe(false);
    expect(check("_check_add", { "calc.py": "# -*- coding: bogus -*-\ndef add(a, b):\n    return a + b" + mul })).toBe(false);
    expect(check("_check_add", { "calc.py": "def add(a, b):\n    return " + "(".repeat(5000) + "a" + ")".repeat(5000) + " + b" + mul })).toBe(false);
  });
  it("workspace paths must be flat file names", () => {
    expect(py("[g.ws_path(p) for p in x]", ["calc.py", "./calc.py", "../calc.py", "/etc/passwd", "a/b.py", ".env", ".//calc.py"])).toEqual([
      "calc.py", "calc.py", null, null, null, null, null,
    ]);
  });
});

describe("summarize_rows verdicts", () => {
  const ok = { kind: "case", case: "single_call", blocking: true, passed: true };
  const agent = { kind: "agent", case: "agent_fix_bug", blocking: true, passed: true, steps: 3 };
  const verdict = (rows: unknown[], partial = false, threshold = 0.8) =>
    (py(`g.summarize_rows(x, ${threshold}, partial=${partial ? "True" : "False"})`, rows) as { verdict: string }).verdict;

  it("qualifies only a complete, clean run that matches its manifest", () => {
    const withManifest = (rows: unknown[]) =>
      (py(`g.summarize_rows(x, 0.8, manifest=g.expected_manifest(["single_call"], ["agent_fix_bug"], 1), allowed_models=["m"])`, rows) as {
        verdict: string;
      }).verdict;
    const okm = { ...ok, trial: 0, reportedModel: "m" };
    const agm = { ...agent, trial: 0, reportedModels: ["m"] };
    expect(withManifest([okm, agm])).toBe("QUALIFIED");
    expect(withManifest([okm, okm, agm])).toBe("INCOMPLETE"); // duplicate
    expect(withManifest([okm, { ...okm, case: "parallel_calls" }, agm])).toBe("INCOMPLETE"); // unexpected
    expect(withManifest([{ ...okm, reportedModel: "other" }, agm])).toBe("INCOMPLETE"); // identity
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
  it("applies the agentic threshold inclusively", () => {
    const fail = { ...agent, case: "agent_edit_config", passed: false };
    const rows = [ok, agent, agent, agent, fail]; // 3/4 = 0.75
    expect(verdict(rows, false, 0.75)).toBe("QUALIFIED");
    expect(verdict(rows, false, 0.76)).toBe("NOT_QUALIFIED");
  });
  it("bad finish reasons block", () => {
    expect(verdict([{ ...ok, badFinish: ["finish_reason='length'"] }, agent])).toBe("NOT_QUALIFIED");
  });
  it("a missing expected measurement is INCOMPLETE", () => {
    const r = py(`g.summarize_rows(x, 0.8, manifest=g.expected_manifest(["single_call"], ["agent_fix_bug"], 2))`, [
      { ...ok, trial: 0 },
      { ...agent, trial: 0 },
      { ...ok, trial: 1 },
    ]) as { verdict: string; reasons: string[] };
    expect(r.verdict).toBe("INCOMPLETE");
    expect(r.reasons.join()).toContain("agent:agent_fix_bug:t1");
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

  async function runGate(mode: string, extra: string[] = []) {
    const port = await startStub(mode);
    const out = join(tempDir(), "r.jsonl");
    const r = spawnSync(
      "python3",
      [GATE, "run", "--base-url", `http://127.0.0.1:${port}/v1`, "--model", "m", "--label", mode, "--out", out, "--trials", "1", "--timeout", "10", ...extra],
      { encoding: "utf8" },
    );
    const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    return { status: r.status, summary: rows[rows.length - 1], rows, out, port, stdout: r.stdout + r.stderr };
  }

  it("a correct lane reaches QUALIFIED (exit 0) with every expected measurement", async () => {
    const { status, summary, rows } = await runGate("oracle");
    expect(summary.verdict).toBe("QUALIFIED");
    expect(status).toBe(0);
    expect(rows[0]).toMatchObject({ kind: "start", settings: { agenticThreshold: 0.8, maxSteps: 12, trials: 1 } });
    expect(new Set(rows.map((r) => r.runId)).size).toBe(1);
    expect(rows.filter((r) => r.kind === "case").map((r) => `${r.case}:t${r.trial}`)).toEqual(EXPECTED_CASES.map((c) => `${c}:t0`));
    expect(rows.filter((r) => r.kind === "agent").map((r) => `${r.case}:t${r.trial}`)).toEqual(EXPECTED_TASKS.map((c) => `${c}:t0`));
    const agents = rows.filter((r) => r.kind === "agent");
    expect(agents.map((r) => r.case).sort()).toEqual(["agent_edit_config", "agent_fix_bug", "agent_rename_across_files"]);
    expect(agents.every((r) => r.passed && r.testedAfterLastChange && r.finished)).toBe(true);
  }, 30_000);

  it("a text-only lane is NOT_QUALIFIED (exit 2)", async () => {
    const { status, summary } = await runGate("textonly");
    expect(summary.verdict).toBe("NOT_QUALIFIED");
    expect(status).toBe(2);
  }, 30_000);

  it.each([
    ["oracle:trunc", "NOT_QUALIFIED"],
    ["oracle:stream_eof", "INCOMPLETE"],
    ["oracle:extra_call", "NOT_QUALIFIED"],
    ["oracle:obj_args", "NOT_QUALIFIED"],
    ["oracle:no_id", "NOT_QUALIFIED"],
    ["oracle:no_final", "NOT_QUALIFIED"],
    ["oracle:no_tests", "NOT_QUALIFIED"],
    ["oracle:escaped_leak", "NOT_QUALIFIED"],
    ["oracle:bad_shape", "INCOMPLETE"],
    ["oracle:comment_add", "NOT_QUALIFIED"],
    ["oracle:rebind_add", "NOT_QUALIFIED"],
    ["oracle:legacy_fc", "NOT_QUALIFIED"],
    ["oracle:role_user", "NOT_QUALIFIED"],
    ["oracle:stream_error", "INCOMPLETE"],
    ["oracle:ctx_400", "INCOMPLETE"],
    ["oracle:wrong_model", "INCOMPLETE"],
    ["oracle:redirect", "INCOMPLETE"],
    ["oracle:after_finish", "INCOMPLETE"],
    ["oracle:event_error", "INCOMPLETE"],
    ["oracle:sparse_index", "INCOMPLETE"],
    ["oracle:choice1", "INCOMPLETE"],
    ["oracle:nan_usage", "INCOMPLETE"],
    ["oracle:fieldlist_400", "INCOMPLETE"],
    ["oracle:marker_id", "NOT_QUALIFIED"],
    ["oracle:break_test", "NOT_QUALIFIED"],
    ["oracle:temp_f", "NOT_QUALIFIED"],
    ["oracle:temp_f2", "NOT_QUALIFIED"],
    ["oracle:dup_keys", "NOT_QUALIFIED"],
    ["oracle:short_body", "INCOMPLETE"],
    ["oracle:joined_done", "INCOMPLETE"],
    ["oracle:empty_trailer", "INCOMPLETE"],
    ["oracle:bool_index", "INCOMPLETE"],
    ["oracle:ctx_code_400", "INCOMPLETE"],
    ["oracle:done_no_blank", "INCOMPLETE"],
    ["oracle:trunc_named_400", "INCOMPLETE"],
    ["oracle:json_stream_ct", "INCOMPLETE"],
    ["oracle:ctx_struct_400", "INCOMPLETE"],
  ])("one defect on an otherwise correct lane: %s -> %s", async (mode, want) => {
    const { status, summary, rows, port } = await runGate(mode);
    expect(summary.verdict).toBe(want);
    expect(status).toBe(2);
    if (mode === "oracle:redirect") {
      const hits = (await (await fetch(`http://127.0.0.1:${port}/hits`)).json()) as { redirectHits: number };
      expect(hits.redirectHits).toBe(0);
    }
    if (mode === "oracle:escaped_leak") {
      expect(rows.find((r) => r.case === "tool_choice_required")).toMatchObject({ gradeOk: true, passed: false, leaks: ["<tool_call>"] });
    }
  }, 30_000);

  it("INFER-608: without --gateway-tool-choice-none a raw tool_choice none leak still blocks", async () => {
    const leak = await runGate("oracle:none_leak");
    expect(leak.summary.verdict).toBe("NOT_QUALIFIED");
    expect(leak.rows.find((r) => r.case === "tool_choice_none")).toMatchObject({ blocking: true, passed: false });
    expect(leak.rows.some((r) => r.case === "tool_choice_none_gateway")).toBe(false);
    expect(leak.rows[0].settings).not.toHaveProperty("gatewayToolChoiceNone");
  }, 30_000);

  it("INFER-608: an explicit unsupported answer to raw tool_choice none is information only in gateway mode", async () => {
    const gw = await runGate("oracle:none_400", ["--gateway-tool-choice-none"]);
    expect(gw.summary.verdict).toBe("QUALIFIED");
    expect(gw.rows.find((r) => r.case === "tool_choice_none")).toMatchObject({ blocking: false, passed: false, unsupported: true });
    expect(spawnSync("python3", [GATE, "summarize", gw.out], { encoding: "utf8" }).status).toBe(0);
    server?.kill();
    const raw = await runGate("oracle:none_400");
    expect(raw.summary.verdict).not.toBe("QUALIFIED");
  }, 30_000);

  it("INFER-608: a raw none leak that also hits max_tokens fails only its row in gateway mode", async () => {
    const gw = await runGate("oracle:none_leak_len", ["--gateway-tool-choice-none"]);
    expect(gw.summary.verdict).toBe("QUALIFIED");
    expect(gw.rows.find((r) => r.case === "tool_choice_none")).toMatchObject({ passed: false });
    expect(spawnSync("python3", [GATE, "summarize", gw.out], { encoding: "utf8" }).status).toBe(0);
    server?.kill();
    expect((await runGate("oracle:none_leak_len")).summary.verdict).toBe("NOT_QUALIFIED");
  }, 30_000);

  it("INFER-608: --gateway-tool-choice-none makes the raw leak information; a call without tools still fails", async () => {
    const leak = await runGate("oracle:none_leak", ["--gateway-tool-choice-none"]);
    expect(leak.summary.verdict).toBe("QUALIFIED");
    expect(leak.rows[0].settings).toMatchObject({ gatewayToolChoiceNone: true });
    expect(leak.rows.find((r) => r.case === "tool_choice_none")).toMatchObject({ blocking: false, passed: false });
    expect(leak.rows.find((r) => r.case === "tool_choice_none_gateway")).toMatchObject({ blocking: true, passed: true });
    expect(spawnSync("python3", [GATE, "summarize", leak.out], { encoding: "utf8" }).status).toBe(0);
    server?.kill();
    const call = await runGate("oracle:gateway_none_call", ["--gateway-tool-choice-none"]);
    expect(call.summary.verdict).toBe("NOT_QUALIFIED");
    expect(call.rows.find((r) => r.case === "tool_choice_none_gateway")).toMatchObject({ passed: false });
  }, 30_000);

  it("summarize recomputes the verdict and refuses tampered, truncated or appended evidence", async () => {
    const { out } = await runGate("oracle");
    const lines = readFileSync(out, "utf8").trim().split("\n");
    const summarize = (body: string) => {
      const f = join(tempDir(), "s.jsonl");
      writeFileSync(f, body);
      return spawnSync("python3", [GATE, "summarize", f], { encoding: "utf8" });
    };
    expect(summarize(lines.join("\n") + "\n").status).toBe(0);
    // Only the summary row.
    expect(summarize(lines[lines.length - 1] + "\n").status).toBe(2);
    // A blocking measurement flipped to failed.
    const flipped = lines.map((l) => {
      const r = JSON.parse(l);
      return r.case === "single_call" ? JSON.stringify({ ...r, passed: false }) : l;
    });
    const t = summarize(flipped.join("\n") + "\n");
    expect(t.status).toBe(2);
    expect(t.stdout).toContain("summary says QUALIFIED");
    // A row appended after the summary under the same run.
    const caseRow = lines.find((l) => JSON.parse(l).kind === "case")!;
    expect(summarize([...lines, caseRow].join("\n") + "\n").status).toBe(2);
    const mutate = (fn: (r: Record<string, unknown>) => Record<string, unknown> | null) =>
      lines.map((l) => fn(JSON.parse(l))).filter((r) => r !== null).map((r) => JSON.stringify(r)).join("\n") + "\n";
    // Manifest removed, or shortened together with the rows.
    expect(summarize(mutate((r) => (r.kind === "start" ? { ...r, manifest: undefined } : r))).status).toBe(2);
    expect(
      summarize(
        mutate((r) =>
          r.kind === "start"
            ? { ...r, manifest: [["case", "single_call", 0], ["agent", "agent_fix_bug", 0]] }
            : r.kind === "case" && r.case !== "single_call"
              ? null
              : r.kind === "agent" && r.case !== "agent_fix_bug"
                ? null
                : r,
        ),
      ).status,
    ).toBe(2);
    // allowedModels dropped; a string "false"; a relabelled blocking case; an agent contradicting itself.
    expect(summarize(mutate((r) => (r.kind === "start" ? { ...r, settings: { ...(r.settings as object), allowedModels: undefined } } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.case === "single_call" ? { ...r, passed: "false" } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.case === "single_call" ? { ...r, blocking: false, passed: false } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.case === "agent_fix_bug" ? { ...r, solved: false } : r))).status).toBe(2);
    // Start moved after the summary; an unknown row kind; a non-finite start time.
    expect(summarize([...lines.slice(1), lines[0]].join("\n") + "\n").status).toBe(2);
    expect(summarize([...lines.slice(0, -1), JSON.stringify({ ...JSON.parse(lines[1]), kind: "note" }), lines[lines.length - 1]].join("\n") + "\n").status).toBe(2);
    expect(summarize(lines.join("\n").replace(/"startedAtEpoch": [0-9.e+]+/, '"startedAtEpoch": 1e400') + "\n").status).toBe(2);
    // One contradictory field: finish, test runs, model identity, gate version, model, summary settings.
    expect(summarize(mutate((r) => (r.case === "single_call" ? { ...r, finishReason: "length" } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.case === "agent_fix_bug" ? { ...r, testRuns: 0 } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.case === "agent_fix_bug" ? { ...r, reportedModels: [] } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.case === "single_call" ? { ...r, gate: "toolcall-agentic-gate-v1" } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.case === "single_call" ? { ...r, model: "other" } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.kind === "summary" ? { ...r, settings: { ...(r.settings as object), trials: 10 } } : r))).status).toBe(2);
    expect(summarize(mutate((r) => (r.kind === "summary" ? { ...r, agenticSuccessRate: 0.5 } : r))).status).toBe(2);
    // Invalid UTF-8 is reported, not a traceback.
    const f8 = join(tempDir(), "bad.jsonl");
    writeFileSync(f8, Buffer.concat([Buffer.from(lines.join("\n") + "\n"), Buffer.from([0xff, 0x0a])]));
    const r8 = spawnSync("python3", [GATE, "summarize", f8], { encoding: "utf8" });
    expect(r8.stdout).toContain("invalid UTF-8");
    expect(r8.stderr).not.toContain("Traceback");
    expect(r8.status).toBe(2);
    // A newer run that started but never finished hides the older qualification.
    const start = JSON.parse(lines[0]);
    const newer = JSON.stringify({ ...start, runId: "newer", startedAtEpoch: start.startedAtEpoch + 10 });
    const r = summarize([...lines.slice(0, -1), newer, lines[lines.length - 1]].join("\n") + "\n");
    expect(r.stdout).toContain("interrupted");
    expect(r.status).toBe(2);
  }, 30_000);

  it.each(["oracle:alias_import", "oracle:from_alias", "oracle:self_alias", "oracle:bom_stream", "oracle:meta_named_400"])("accepts a correct lane variant: %s", async (mode) => {
    const { summary, status } = await runGate(mode);
    expect(summary.verdict).toBe("QUALIFIED");
    expect(status).toBe(0);
  }, 30_000);

  it("redacts a printable API key that the endpoint reflects in a response", async () => {
    const port = await startStub("oracle:reflect_key");
    const out = join(tempDir(), "r.jsonl");
    const r = spawnSync("python3", [GATE, "run", "--base-url", `http://127.0.0.1:${port}/v1`, "--model", "m", "--label", "k", "--out", out, "--trials", "1"], {
      encoding: "utf8",
      env: { ...process.env, M5_GATE_API_KEY: "SENTINEL-PRINTABLE-KEY-42" },
    });
    expect(r.status).toBe(0);
    expect(readFileSync(out, "utf8")).not.toContain("SENTINEL-PRINTABLE-KEY-42");
    expect(r.stdout + r.stderr).not.toContain("SENTINEL-PRINTABLE-KEY-42");
    expect(readFileSync(out, "utf8")).toContain("[REDACTED]");
  }, 30_000);

  it("redaction leaves the record schema intact, so summarize accepts the run", async () => {
    const port = await startStub("oracle");
    const out = join(tempDir(), "r.jsonl");
    const r = spawnSync("python3", [GATE, "run", "--base-url", `http://127.0.0.1:${port}/v1`, "--model", "m", "--label", "k", "--out", out, "--trials", "1"], {
      encoding: "utf8",
      env: { ...process.env, M5_GATE_API_KEY: "testRuns" },
    });
    expect(r.status).toBe(0);
    expect(spawnSync("python3", [GATE, "summarize", out], { encoding: "utf8" }).status).toBe(0);
  }, 30_000);

  it("an informational feature the endpoint rejects with HTTP 400 is a capability miss, not INCOMPLETE", async () => {
    const { summary, rows, status } = await runGate("oracle:named_400");
    expect(summary.verdict).toBe("QUALIFIED");
    expect(status).toBe(0);
    expect(rows.find((r) => r.case === "tool_choice_named")).toMatchObject({ unsupported: true, passed: false, error: null });
  }, 30_000);

  it("a failing endpoint is INCOMPLETE, never qualified", async () => {
    const { status, summary } = await runGate("error");
    expect(summary.verdict).toBe("INCOMPLETE");
    expect(status).toBe(2);
  }, 30_000);
});

describe("CLI boundaries", () => {
  it("never echoes an API key that cannot be sent as a header", () => {
    const out = join(tempDir(), "r.jsonl");
    const r = spawnSync("python3", [GATE, "run", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--label", "x", "--out", out], {
      encoding: "utf8",
      env: { ...process.env, M5_GATE_API_KEY: "SENTINEL-SECRET-123\n" },
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain("SENTINEL-SECRET-123");
    expect(existsSync(out)).toBe(false);
  });

  it.each(["Z9!", "test"])("refuses a key too short to redact safely: %s", (key) => {
    const out = join(tempDir(), "r.jsonl");
    const r = spawnSync("python3", [GATE, "run", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--label", "x", "--out", out], {
      encoding: "utf8",
      env: { ...process.env, M5_GATE_API_KEY: key },
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain("Traceback");
    expect(existsSync(out)).toBe(false);
  });

  it("classifies an unsupported feature only from a message that says so", () => {
    const u = (id: string, msg: string) => py(`g.unsupported_feature(${JSON.stringify(id)}, 400, x)`, JSON.stringify({ error: { message: msg } }));
    expect(u("tool_choice_named", "tool_choice of type function is not supported")).toBe(true);
    expect(u("tool_choice_named", "Unsupported parameter: 'tool_choice'")).toBe(true);
    expect(u("parallel_calls", "unsupported keyword parallel_tool_calls")).toBe(true);
    expect(u("tool_choice_named", "request missing model (fields: messages, tools, tool_choice) - unsupported request")).toBe(false);
    expect(u("tool_choice_named", "context_length_exceeded")).toBe(false);
    expect(u("tool_choice_named", "Context length exceeded. Unsupported parameter: tool_choice.")).toBe(false);
  });

  it.each([["--agentic-threshold", "nan"], ["--agentic-threshold", "1.5"], ["--trials", "0"], ["--trials", "1001"], ["--max-steps", "-1"], ["--timeout", "0"]])(
    "rejects %s %s before any request",
    (flag, value) => {
      const out = join(tempDir(), "r.jsonl");
      const r = spawnSync("python3", [GATE, "run", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--label", "x", "--out", out, flag, value], {
        encoding: "utf8",
      });
      expect(r.status).toBe(2);
      expect(existsSync(out)).toBe(false);
    },
  );

  it("summarize exits non-zero on empty evidence or a non-qualified latest run", () => {
    const dir = tempDir();
    const empty = join(dir, "e.jsonl");
    writeFileSync(empty, "");
    expect(spawnSync("python3", [GATE, "summarize", empty], { encoding: "utf8" }).status).toBe(1);
    const nq = join(dir, "n.jsonl");
    writeFileSync(nq, JSON.stringify({ label: "a", runId: "r1", kind: "summary", verdict: "NOT_QUALIFIED", reasons: ["x"] }) + "\n");
    expect(spawnSync("python3", [GATE, "summarize", nq], { encoding: "utf8" }).status).toBe(2);
    const sep = join(dir, "u.jsonl");
    writeFileSync(sep, JSON.stringify({ label: "a", runId: "r1", kind: "case", contentHead: "a\u2028b" }) + "\n");
    expect(spawnSync("python3", [GATE, "summarize", sep], { encoding: "utf8" }).stdout).not.toContain("corrupt");
  });

  it("enforces INFER-542 F6-F11 and F18 strictness checks", () => {
    // F6: choices: null in a usage trailer is rejected (choices: [] or omitted remain valid).
    const fin = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    expect(
      pyStmt(
        `try:\n  g.reassemble_stream(x, done=True); return "ok"\nexcept Exception as e:\n  return str(e)`,
        [fin, { choices: null, usage: { prompt_tokens: 1 } }],
      ),
    ).toMatch(/choices must be a list/);
    expect(
      py(`g.reassemble_stream(x, done=True)["choices"][0]["finish_reason"]`, [fin, { usage: { prompt_tokens: 1 } }]),
    ).toBe("stop");
    expect(
      py(`g.reassemble_stream(x, done=True)["choices"][0]["finish_reason"]`, [fin, { choices: [], usage: { prompt_tokens: 1 } }]),
    ).toBe("stop");

    // F7: __debug__ alias is rejected by compile() / _unalias_loader.
    const loader = "def helper(x):\n    return x.strip()\n\n\ndef load_data(path):\n    with open(path) as fh:\n        return [helper(line) for line in fh]\n";
    expect(
      py(`g._check_rename(x)[0]`, {
        "loader.py": loader,
        "main.py": "from loader import load_data as __debug__\n\nif __name__ == '__main__':\n    print(__debug__('data.txt'))\n",
      }),
    ).toBe(false);

    // F8/F18: structured auth/quota/rate/context codes take precedence over unsupported message text.
    const uBody = (err: unknown) => py(`g.unsupported_feature("tool_choice_named", 400, x)`, JSON.stringify({ error: err }));
    for (const code of [
      "invalid_api_key",
      "authentication_error",
      "permission_denied",
      "insufficient_quota",
      "rate_limit_exceeded",
      "context_length_exceeded",
      "model_not_found",
      "overloaded_error",
      "service_unavailable",
    ]) {
      expect(uBody({ code, message: "Unsupported parameter: tool_choice" }), code).toBe(false);
    }

    // F9: row self-contradictions are rejected by check_row.
    const checkRow = (row: unknown) =>
      pyStmt(`try:\n  g.check_row(x); return "ok"\nexcept ValueError as e:\n  return str(e)`, row);
    const validCase = {
      kind: "case",
      case: "single_call",
      blocking: true,
      trial: 0,
      passed: true,
      gradeOk: true,
      finishReason: "tool_calls",
      reportedModel: "m",
      calls: ["get_weather"],
    };
    expect(checkRow(validCase)).toBe("ok");
    expect(checkRow({ ...validCase, passed: false, calls: [] })).toMatch(/contradicts empty calls/);
    expect(checkRow({ ...validCase, finishReason: "stop", calls: [] })).toMatch(/empty calls/);
    expect(checkRow({ ...validCase, case: "no_call_needed", finishReason: "stop", calls: ["get_weather"] })).toMatch(/unexpected calls/);
    const validAgent = {
      kind: "agent",
      case: "agent_fix_bug",
      blocking: true,
      trial: 0,
      passed: true,
      solved: true,
      finished: true,
      testedAfterLastChange: true,
      testRuns: 1,
      toolCalls: 2,
      reportedModels: ["m"],
    };
    expect(checkRow(validAgent)).toBe("ok");
    expect(checkRow({ ...validAgent, toolCalls: 0, passed: false })).toMatch(/toolCalls .* < testRuns/);
    expect(checkRow({ ...validAgent, unsupported: true })).toMatch(/unsupported is not valid on an agent row/);

    // F10: summary perCase mismatch and bool-vs-int (trials: true) are rejected by latest_runs.
    const baseStart = {
      kind: "start",
      label: "l",
      runId: "r1",
      gate: py(`g.GATE_VERSION`, null),
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
      startedAtEpoch: 1000,
      settings: {
        trials: 1,
        agenticThreshold: 0.8,
        allowedModels: ["m"],
        only: "single_call",
        skipAgentic: false,
      },
      manifest: [["case", "single_call", 0], ["agent", "agent_fix_bug", 0], ["agent", "agent_edit_config", 0], ["agent", "agent_rename_across_files", 0]],
    };
    const rows = [
      { ...validCase, label: "l", runId: "r1", gate: baseStart.gate, model: "m", baseUrl: baseStart.baseUrl },
      { ...validAgent, case: "agent_fix_bug", steps: 2, label: "l", runId: "r1", gate: baseStart.gate, model: "m", baseUrl: baseStart.baseUrl },
      { ...validAgent, case: "agent_edit_config", steps: 2, label: "l", runId: "r1", gate: baseStart.gate, model: "m", baseUrl: baseStart.baseUrl },
      { ...validAgent, case: "agent_rename_across_files", steps: 2, label: "l", runId: "r1", gate: baseStart.gate, model: "m", baseUrl: baseStart.baseUrl },
    ];
    // F10: summary perCase mismatch, bool-vs-int (trials: true), and bool manifest index are rejected by _strict_eq.
    const f10Res = pyStmt(
      `
start = x["start"]
rows = x["rows"]
good_sum = g.summarize_rows(
    rows, 0.8, partial=True,
    manifest=g.expected_manifest(["single_call"], ["agent_fix_bug", "agent_edit_config", "agent_rename_across_files"], 1),
    allowed_models=["m"],
)
def mk_lines(start_override=None, sum_override=None):
    st = {**start, **(start_override or {})}
    sm = {
        "kind": "summary",
        "label": "l",
        "runId": "r1",
        "gate": start["gate"],
        "model": "m",
        "baseUrl": start["baseUrl"],
        "settings": start["settings"],
        **good_sum,
        **(sum_override or {}),
    }
    return [json.dumps(st), *[json.dumps(r) for r in rows], json.dumps(sm)]
def run_case(start_override=None, sum_override=None):
    return g.latest_runs(mk_lines(start_override, sum_override))[0]["l"]
return {
    "control": run_case(),
    "badPerCase": run_case(sum_override={"perCase": {"single_call": {"blocking": True, "passed": 99, "trials": 1, "unsupported": 0}}}),
    "boolTrials": run_case(sum_override={"perCase": {"single_call": {"blocking": True, "passed": 1, "trials": True, "unsupported": 0}}}),
    "boolSettings": run_case(sum_override={"settings": {**start["settings"], "trials": True}}),
    "boolManifest": run_case(start_override={"manifest": [["case", "single_call", False], *start["manifest"][1:]]}),
}
`,
      { start: baseStart, rows },
    ) as Record<string, { verdict: string; reasons: string[] }>;
    expect(f10Res.control.reasons.join()).not.toContain("differs");
    expect(f10Res.control.reasons.join()).not.toContain("invalid");
    expect(f10Res.badPerCase.reasons.join()).toContain("perCase");
    expect(f10Res.boolTrials.reasons.join()).toContain("perCase");
    expect(f10Res.boolSettings.reasons.join()).toContain("settings differ");
    expect(f10Res.boolManifest.reasons.join()).toContain("manifest differs");

    // F11: duplicate JSON keys in evidence JSONL rows are rejected.
    const dupLine = JSON.stringify(validCase).replace('"passed": true', '"passed": false, "passed": true').replace('"passed":true', '"passed":false,"passed":true');
    const dupRes = py(`g.latest_runs(x)[1]`, [dupLine]) as string[];
    expect(dupRes.join()).toContain("corrupt JSON");
  });

  it("sends explicit non-Python-urllib User-Agent and honors https_proxy/HTTPS_PROXY only on non-loopback https:// with _NoRedirect (INFER-786, INFER-787)", () => {
    const res = pyStmt(
      `
import email.message, http.server, io, os, threading, urllib.error, urllib.request, urllib.response
ENV_KEYS = ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy")
def with_env(env, fn):
    old = {k: os.environ.get(k) for k in ENV_KEYS}
    try:
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        os.environ.update(env)
        return fn()
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

def inspect(url, env):
    seen_proxy_args = []
    real_ph = urllib.request.ProxyHandler
    class SpyProxyHandler(real_ph):
        def __init__(self, proxies=None):
            seen_proxy_args.append(None if proxies is None else dict(proxies))
            super().__init__(proxies)
    def _run():
        urllib.request.ProxyHandler = SpyProxyHandler
        try:
            opener = g._build_opener_for_url(url)
        finally:
            urllib.request.ProxyHandler = real_ph
        nr = any(isinstance(h, g._NoRedirect) for h in opener.handlers)
        return {"proxyArgs": seen_proxy_args, "noRedirect": nr}
    return with_env(env, _run)

captured = {}
class FakeResp(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *a): return False
class FakeOpener:
    def open(self, req, timeout=None):
        captured["ua"] = req.get_header("User-agent")
        return FakeResp(json.dumps({"model": "m", "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]}).encode())

orig = g._build_opener_for_url
try:
    out = {
        "httpWithProxies": inspect("http://127.0.0.1:8080/v1/chat/completions", {"HTTP_PROXY": "http://proxy.invalid:3128", "HTTPS_PROXY": "http://proxy.invalid:3128"}),
        "httpsLoopbackIp": inspect("https://127.0.0.1:8443/v1/chat/completions", {"HTTPS_PROXY": "http://proxy.invalid:3128", "NO_PROXY": ""}),
        "httpsLoopbackHost": inspect("https://localhost:8443/v1/chat/completions", {"HTTPS_PROXY": "http://proxy.invalid:3128", "NO_PROXY": "127.0.0.0/8,::1"}),
        "httpsLoopbackIpv6": inspect("https://[::1]:8443/v1/chat/completions", {"HTTPS_PROXY": "http://proxy.invalid:3128", "NO_PROXY": "::1"}),
        "httpsWithUpper": inspect("https://inference.example.com/v1/chat/completions", {"HTTP_PROXY": "http://http.invalid:3128", "HTTPS_PROXY": "http://upper.invalid:3128"}),
        "httpsLowerPrecedence": inspect("https://inference.example.com/v1/chat/completions", {"HTTPS_PROXY": "http://upper.invalid:3128", "https_proxy": "http://lower.invalid:3128"}),
        "httpsEmptyOptOut": inspect("https://inference.example.com/v1/chat/completions", {"HTTPS_PROXY": "http://upper.invalid:3128", "https_proxy": ""}),
        "httpsWithoutProxy": inspect("https://inference.example.com/v1/chat/completions", {}),
    }
    bad_results = []
    for bp in ("https://secretuser:secretpass@proxy.invalid:443", "socks5://127.0.0.1:1080", "proxy.invalid:3128", "http://", "http://proxy.invalid:notaport"):
        try:
            with_env({"HTTPS_PROXY": bp}, lambda: g._build_opener_for_url("https://inference.example.com/v1/chat/completions"))
            bad_results.append("allowed")
        except ValueError as exc:
            msg = str(exc)
            bad_results.append("leaked" if ("secretuser" in msg or "secretpass" in msg) else "rejected")
    out["badProxies"] = bad_results

    def spy_builder(url):
        captured["openerUrl"] = url
        return FakeOpener()
    g._build_opener_for_url = spy_builder
    c = g.Client("https://inference.example.com/v1", "m", "", 5, 0.0, 1, 16, None)
    c.chat([{"role": "user", "content": "hi"}], [])
    out["openerUrl"] = captured["openerUrl"]
    out["ua"] = captured["ua"]
finally:
    g._build_opener_for_url = orig

# End-to-end HTTP_PROXY bypass + wire User-Agent on http://.
wire = {"ua": None, "proxyHits": 0}
class TargetHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        wire["ua"] = self.headers.get("User-Agent")
        payload = json.dumps({"model": "m", "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
class ProxyHandlerStub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        wire["proxyHits"] += 1
        self.send_response(502); self.end_headers()
    do_GET = do_POST
    do_CONNECT = do_POST

target_srv = http.server.HTTPServer(("127.0.0.1", 0), TargetHandler)
proxy_srv = http.server.HTTPServer(("127.0.0.1", 0), ProxyHandlerStub)
t1 = threading.Thread(target=target_srv.serve_forever, daemon=True); t1.start()
t2 = threading.Thread(target=proxy_srv.serve_forever, daemon=True); t2.start()
try:
    proxy_url = f"http://127.0.0.1:{proxy_srv.server_port}"
    target_url = f"http://127.0.0.1:{target_srv.server_port}/v1"
    with_env(
        {"HTTP_PROXY": proxy_url, "http_proxy": proxy_url, "HTTPS_PROXY": proxy_url, "https_proxy": proxy_url, "NO_PROXY": "", "no_proxy": ""},
        lambda: g.Client(target_url, "m", "secret", 5, 0.0, 1, 16, None).chat([{"role": "user", "content": "hi"}], []),
    )
finally:
    target_srv.shutdown(); target_srv.server_close()
    proxy_srv.shutdown(); proxy_srv.server_close()
out["wire"] = wire

# Redirect refusal (301/302/307/308) when HTTPS_PROXY is active.
def check_proxied_redirects():
    opener = g._build_opener_for_url("https://inference.example.com/v1/chat/completions")
    https_handler = next(h for h in opener.handlers if isinstance(h, urllib.request.HTTPSHandler))
    results = []
    for code in (301, 302, 307, 308):
        calls = []
        def fake_https_open(req, c=code):
            calls.append([req.host, req.get_header("User-agent")])
            hdrs = email.message.Message()
            hdrs["Location"] = "https://evil.example.com/steal"
            resp = urllib.response.addinfourl(io.BytesIO(b""), hdrs, req.full_url, code=c)
            resp.msg = "Redirect"
            return resp
        https_handler.https_open = fake_https_open
        req = urllib.request.Request("https://inference.example.com/v1/chat/completions", data=b"{}", headers={"User-Agent": g.USER_AGENT}, method="POST")
        try:
            opener.open(req, timeout=5)
            results.append(["followed", calls])
        except urllib.error.HTTPError as exc:
            results.append([exc.code, calls])
    return results
out["proxiedRedirects"] = with_env({"HTTPS_PROXY": "http://127.0.0.1:3128"}, check_proxied_redirects)
return out
`,
      null,
    ) as Record<string, unknown>;
    expect(res.httpWithProxies).toEqual({ proxyArgs: [{}], noRedirect: true });
    expect(res.httpsLoopbackIp).toEqual({ proxyArgs: [{}], noRedirect: true });
    expect(res.httpsLoopbackHost).toEqual({ proxyArgs: [{}], noRedirect: true });
    expect(res.httpsLoopbackIpv6).toEqual({ proxyArgs: [{}], noRedirect: true });
    expect(res.httpsWithUpper).toEqual({ proxyArgs: [{ https: "http://upper.invalid:3128" }], noRedirect: true });
    expect(res.httpsLowerPrecedence).toEqual({ proxyArgs: [{ https: "http://lower.invalid:3128" }], noRedirect: true });
    expect(res.httpsEmptyOptOut).toEqual({ proxyArgs: [{}], noRedirect: true });
    expect(res.httpsWithoutProxy).toEqual({ proxyArgs: [{}], noRedirect: true });
    expect(res.badProxies).toEqual(["rejected", "rejected", "rejected", "rejected", "rejected"]);
    expect(res.openerUrl).toBe("https://inference.example.com/v1/chat/completions");
    expect(res.ua).toBe("gille-toolcall-agentic-gate/2.0");
    expect(String(res.ua).startsWith("Python-urllib")).toBe(false);
    expect(res.wire).toEqual({ ua: "gille-toolcall-agentic-gate/2.0", proxyHits: 0 });
    expect(res.proxiedRedirects).toEqual([
      [301, [["127.0.0.1:3128", "gille-toolcall-agentic-gate/2.0"]]],
      [302, [["127.0.0.1:3128", "gille-toolcall-agentic-gate/2.0"]]],
      [307, [["127.0.0.1:3128", "gille-toolcall-agentic-gate/2.0"]]],
      [308, [["127.0.0.1:3128", "gille-toolcall-agentic-gate/2.0"]]],
    ]);
  });
});
