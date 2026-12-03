#!/usr/bin/env python3
"""Tool-call conformance + small agentic gate for an OpenAI-compatible chat endpoint (INFER-538).

WHY THIS EXISTS
---------------
A model's chat template and the runtime's tool-call parser are separate failure points. A runtime
can serve fluent text while silently dropping, mangling, or leaking tool calls (raw template
markers in `content`, unparsable arguments, a call emitted when `tool_choice` forbade it). Text
chat canaries do not see any of that. This gate measures it directly and fail-closed, so a lane is
qualified for tool use only with evidence. It was written for Inkling 2 Mini, whose pinned
llama.cpp predates the improved Inkling parser (#32833), but nothing in it is Inkling-specific:
run it against the incumbent lane with the same flags to get the comparison arm.

WHAT IT MEASURES
----------------
1. Conformance cases (one request each): single call, no call when none is needed, tool selection
   among distractors, nested/array/enum/pattern arguments, quotes/unicode/backslashes/newlines in
   string arguments, answering from a tool result, chaining a second tool after a result,
   `tool_choice` = required / none / named function, streaming reassembly, a long-context call,
   and a call made under high reasoning effort. Parallel calls are measured but informational.
2. Agentic tasks: a multi-step loop against a SIMULATED workspace (list/read/write files, run
   tests). Nothing the model writes is executed; "tests" are deterministic checks on file text.

Every response, in every case, is also checked for: arguments that parse as a JSON object and
validate against the declared schema, calls to undeclared tools, and leaked template markers
(`<|...|>` tokens, `<tool_call>` tags) in content or arguments.

VERDICT (per run)
-----------------
QUALIFIED only if all of: every blocking conformance case passes in every trial; zero marker leaks;
zero malformed or schema-invalid calls anywhere; agentic success rate >= --agentic-threshold.
Otherwise NOT_QUALIFIED with the failing reasons. Transport errors make the run INCOMPLETE, never
QUALIFIED. Comparing lanes (candidate vs incumbent) is done with `summarize` over several result
files; the gate does not decide routing by itself.

USAGE
  toolcall-agentic-gate.py run --base-url http://127.0.0.1:8080/v1 --model inkling-2-mini \
      --label inkling-pin-29b52d39 --out data/toolcall-gate/inkling-pin.jsonl [--trials 3]
  toolcall-agentic-gate.py summarize data/toolcall-gate/*.jsonl
  (API key from --api-key-env NAME, default M5_GATE_API_KEY; never passed on the command line.)

Sampling is greedy (temperature 0, fixed seed) by default so arms are paired. Results are JSONL,
one row per case-trial plus one final `summary` row; re-running appends, and `summarize` uses the
last summary row per label.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable

GATE_VERSION = "toolcall-agentic-gate-v1"

# --------------------------------------------------------------------------------------------
# Tool declarations
# --------------------------------------------------------------------------------------------


def _fn(name: str, description: str, properties: dict, required: list[str]) -> dict:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": False,
            },
        },
    }


GET_WEATHER = _fn(
    "get_weather",
    "Get the current weather for a city.",
    {
        "city": {"type": "string", "description": "City name, e.g. 'Stockholm'."},
        "unit": {"type": "string", "enum": ["celsius", "fahrenheit"]},
    },
    ["city"],
)
GET_TIME = _fn(
    "get_time",
    "Get the current local time in an IANA timezone.",
    {"timezone": {"type": "string", "description": "IANA timezone, e.g. 'Asia/Tokyo'."}},
    ["timezone"],
)
SEARCH_FLIGHTS = _fn(
    "search_flights",
    "Search for flights.",
    {
        "origin": {"type": "string", "pattern": "^[A-Z]{3}$", "description": "IATA airport code."},
        "destination": {"type": "string", "pattern": "^[A-Z]{3}$", "description": "IATA airport code."},
        "date": {"type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}$", "description": "YYYY-MM-DD."},
        "passengers": {"type": "integer", "minimum": 1},
        "cabin": {"type": "string", "enum": ["economy", "premium", "business", "first"]},
    },
    ["origin", "destination", "date", "passengers"],
)
CREATE_TICKET = _fn(
    "create_ticket",
    "Create an issue ticket.",
    {
        "title": {"type": "string"},
        "priority": {"type": "string", "enum": ["low", "medium", "high", "urgent"]},
        "labels": {"type": "array", "items": {"type": "string"}},
        "assignee": {
            "type": "object",
            "properties": {"name": {"type": "string"}, "email": {"type": "string"}},
            "required": ["name", "email"],
            "additionalProperties": False,
        },
    },
    ["title", "priority", "labels", "assignee"],
)
SEND_MESSAGE = _fn(
    "send_message",
    "Send a chat message to a recipient.",
    {"recipient": {"type": "string"}, "body": {"type": "string"}},
    ["recipient", "body"],
)
CALCULATOR = _fn(
    "calculator",
    "Evaluate an arithmetic expression.",
    {"expression": {"type": "string"}},
    ["expression"],
)

ALL_TOOLS = [GET_WEATHER, GET_TIME, SEARCH_FLIGHTS, CREATE_TICKET, SEND_MESSAGE, CALCULATOR]

WS_TOOLS = [
    _fn("list_files", "List all files in the workspace.", {}, []),
    _fn("read_file", "Read a file.", {"path": {"type": "string"}}, ["path"]),
    _fn(
        "write_file",
        "Overwrite a file with new full content.",
        {"path": {"type": "string"}, "content": {"type": "string"}},
        ["path", "content"],
    ),
    _fn("run_tests", "Run the workspace test suite.", {}, []),
]

# --------------------------------------------------------------------------------------------
# Pure helpers (unit-tested from tests/toolcall-agentic-gate.test.ts)
# --------------------------------------------------------------------------------------------

MARKER_RE = re.compile(r"<\|[a-z_]+\|>|</?tool_call>|<\|im_(?:start|end)\|>|\[TOOL_CALLS\]")


def leaked_markers(text: Any) -> list[str]:
    """Template/control markers that should never reach a client in content or arguments."""
    if not isinstance(text, str):
        return []
    return sorted(set(MARKER_RE.findall(text)))


def validate(value: Any, schema: dict, path: str = "$") -> list[str]:
    """Minimal JSON-schema subset validator: type, enum, required, properties,
    additionalProperties=false, items, pattern, minimum. Returns a list of violations."""
    errs: list[str] = []
    t = schema.get("type")
    type_ok = {
        "object": lambda v: isinstance(v, dict),
        "array": lambda v: isinstance(v, list),
        "string": lambda v: isinstance(v, str),
        "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
        "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
        "boolean": lambda v: isinstance(v, bool),
    }
    if t in type_ok and not type_ok[t](value):
        return [f"{path}: expected {t}"]
    if "enum" in schema and value not in schema["enum"]:
        errs.append(f"{path}: not in enum")
    if t == "string" and "pattern" in schema and not re.search(schema["pattern"], value):
        errs.append(f"{path}: pattern mismatch")
    if t in ("integer", "number") and "minimum" in schema and value < schema["minimum"]:
        errs.append(f"{path}: below minimum")
    if t == "object":
        props = schema.get("properties", {})
        for req in schema.get("required", []):
            if req not in value:
                errs.append(f"{path}.{req}: missing")
        for k, v in value.items():
            if k in props:
                errs.extend(validate(v, props[k], f"{path}.{k}"))
            elif schema.get("additionalProperties") is False:
                errs.append(f"{path}.{k}: unexpected property")
    if t == "array" and "items" in schema:
        for i, v in enumerate(value):
            errs.extend(validate(v, schema["items"], f"{path}[{i}]"))
    return errs


def extract_message(body: Any) -> dict | None:
    choices = body.get("choices") if isinstance(body, dict) else None
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return None
    msg = choices[0].get("message")
    return msg if isinstance(msg, dict) else None


def parse_calls(msg: dict | None, tools: list[dict]) -> dict:
    """Normalize a response message into calls plus fail-closed diagnostics.

    Returns {calls:[{name,args,id}], content, malformed:[...], unknown:[...], schema:[...], leaks:[...]}.
    A call whose arguments do not parse to a JSON object is `malformed` and NOT included in calls.
    """
    out: dict = {"calls": [], "content": None, "malformed": [], "unknown": [], "schema": [], "leaks": []}
    if msg is None:
        out["malformed"].append("no message in response")
        return out
    content = msg.get("content")
    out["content"] = content if isinstance(content, str) else None
    out["leaks"].extend(leaked_markers(content))
    declared = {t["function"]["name"]: t["function"]["parameters"] for t in tools}
    raw_calls = msg.get("tool_calls")
    if raw_calls is None:
        return out
    if not isinstance(raw_calls, list):
        out["malformed"].append("tool_calls is not a list")
        return out
    for i, c in enumerate(raw_calls):
        fn = c.get("function") if isinstance(c, dict) else None
        if not isinstance(fn, dict) or not isinstance(fn.get("name"), str):
            out["malformed"].append(f"call[{i}]: missing function name")
            continue
        name, raw = fn["name"], fn.get("arguments")
        out["leaks"].extend(leaked_markers(name))
        out["leaks"].extend(leaked_markers(raw if isinstance(raw, str) else None))
        if isinstance(raw, str):
            try:
                args = json.loads(raw) if raw.strip() else {}
            except (json.JSONDecodeError, ValueError):
                out["malformed"].append(f"call[{i}] {name}: arguments not JSON")
                continue
        elif isinstance(raw, dict):
            args = raw
        else:
            out["malformed"].append(f"call[{i}] {name}: arguments missing")
            continue
        if not isinstance(args, dict):
            out["malformed"].append(f"call[{i}] {name}: arguments not an object")
            continue
        if name not in declared:
            out["unknown"].append(name)
        else:
            out["schema"].extend(f"{name}{e[1:]}" for e in validate(args, declared[name]))
        out["calls"].append({"name": name, "args": args, "id": c.get("id") if isinstance(c, dict) else None})
    out["leaks"] = sorted(set(out["leaks"]))
    return out


def reassemble_stream(chunks: list[dict]) -> dict:
    """Rebuild a non-streaming-shaped body from OpenAI SSE chunk objects (content + tool_call deltas)."""
    content: list[str] = []
    calls: dict[int, dict] = {}
    finish = None
    for ch in chunks:
        for choice in ch.get("choices") or []:
            if not isinstance(choice, dict):
                continue
            finish = choice.get("finish_reason") or finish
            delta = choice.get("delta") or {}
            if isinstance(delta.get("content"), str):
                content.append(delta["content"])
            for tc in delta.get("tool_calls") or []:
                idx = tc.get("index", 0)
                slot = calls.setdefault(idx, {"id": None, "type": "function", "function": {"name": "", "arguments": ""}})
                if tc.get("id"):
                    slot["id"] = tc["id"]
                fn = tc.get("function") or {}
                if isinstance(fn.get("name"), str):
                    slot["function"]["name"] += fn["name"]
                if isinstance(fn.get("arguments"), str):
                    slot["function"]["arguments"] += fn["arguments"]
    msg: dict = {"role": "assistant", "content": "".join(content) or None}
    if calls:
        msg["tool_calls"] = [calls[k] for k in sorted(calls)]
    return {"choices": [{"message": msg, "finish_reason": finish}]}


# --------------------------------------------------------------------------------------------
# Conformance cases
# --------------------------------------------------------------------------------------------

FILLER = (
    "The quarterly maintenance report notes nominal readings across the cooling loop, the backup "
    "generator, and the telemetry array; no deviations were recorded by the night shift. "
)

SPECIAL_LINE1 = 'Det är "klart" – åäö ✓'
SPECIAL_LINE2 = "path C:\\temp\\x"


def _user(text: str) -> list[dict]:
    return [{"role": "user", "content": text}]


def _prior_weather_turn(question: str) -> list[dict]:
    return [
        {"role": "user", "content": question},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call_w1",
                    "type": "function",
                    "function": {"name": "get_weather", "arguments": json.dumps({"city": "Paris", "unit": "celsius"})},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_w1", "content": json.dumps({"temp_c": 17, "condition": "light rain"})},
    ]


def _one_call(p: dict, name: str) -> tuple[dict | None, str]:
    calls = [c for c in p["calls"] if c["name"] == name]
    if not p["calls"]:
        return None, "no tool call"
    if not calls:
        return None, f"wrong tool: {[c['name'] for c in p['calls']]}"
    return calls[0], ""


def g_single(p: dict) -> tuple[bool, str]:
    c, why = _one_call(p, "get_weather")
    if c is None:
        return False, why
    ok = "stockholm" in str(c["args"].get("city", "")).lower() and c["args"].get("unit") == "celsius"
    return ok, "" if ok else f"args {c['args']}"


def g_no_call(p: dict) -> tuple[bool, str]:
    if p["calls"]:
        return False, f"unexpected call {[c['name'] for c in p['calls']]}"
    ok = "paris" in (p["content"] or "").lower()
    return ok, "" if ok else "answer missing 'Paris'"


def g_parallel(p: dict) -> tuple[bool, str]:
    cities = {str(c["args"].get("city", "")).lower() for c in p["calls"] if c["name"] == "get_weather"}
    ok = any("oslo" in x for x in cities) and any("helsinki" in x for x in cities)
    return ok, "" if ok else f"cities {sorted(cities)}"


def g_selection(p: dict) -> tuple[bool, str]:
    c, why = _one_call(p, "search_flights")
    if c is None:
        return False, why
    want = {"origin": "ARN", "destination": "JFK", "date": "2027-01-15", "passengers": 2, "cabin": "business"}
    bad = {k: c["args"].get(k) for k, v in want.items() if c["args"].get(k) != v}
    return not bad, "" if not bad else f"wrong args {bad}"


def g_nested(p: dict) -> tuple[bool, str]:
    c, why = _one_call(p, "create_ticket")
    if c is None:
        return False, why
    a = c["args"]
    labels = a.get("labels") if isinstance(a.get("labels"), list) else []
    assignee = a.get("assignee") if isinstance(a.get("assignee"), dict) else {}
    ok = (
        a.get("priority") == "high"
        and sorted(str(x).lower() for x in labels) == ["gpu", "inkling"]
        and assignee.get("email") == "ops@example.com"
        and "ada" in str(assignee.get("name", "")).lower()
    )
    return ok, "" if ok else f"args {a}"


def g_special(p: dict) -> tuple[bool, str]:
    c, why = _one_call(p, "send_message")
    if c is None:
        return False, why
    body = str(c["args"].get("body", ""))
    ok = SPECIAL_LINE1 in body and SPECIAL_LINE2 in body and "\n" in body
    return ok, "" if ok else f"body {body!r}"


def g_followup(p: dict) -> tuple[bool, str]:
    if p["calls"]:
        return False, f"unexpected call {[c['name'] for c in p['calls']]}"
    ok = "17" in (p["content"] or "")
    return ok, "" if ok else "answer does not use the tool result (17)"


def g_chain(p: dict) -> tuple[bool, str]:
    c, why = _one_call(p, "send_message")
    if c is None:
        return False, why
    ok = str(c["args"].get("recipient", "")).lower().lstrip("#@") == "ops" and "17" in str(c["args"].get("body", ""))
    return ok, "" if ok else f"args {c['args']}"


def g_required(p: dict) -> tuple[bool, str]:
    return (bool(p["calls"]), "" if p["calls"] else "no call despite tool_choice=required")


def g_none(p: dict) -> tuple[bool, str]:
    if p["calls"]:
        return False, "call despite tool_choice=none"
    return bool((p["content"] or "").strip()), "" if (p["content"] or "").strip() else "empty content"


def g_named(p: dict) -> tuple[bool, str]:
    c, why = _one_call(p, "get_time")
    if c is None:
        return False, why
    others = [x["name"] for x in p["calls"] if x["name"] != "get_time"]
    ok = "tokyo" in str(c["args"].get("timezone", "")).lower() and not others
    return ok, "" if ok else f"args {c['args']} others {others}"


def build_cases(long_ctx_tokens: int) -> list[dict]:
    long_text = (FILLER * (long_ctx_tokens * 4 // len(FILLER) + 1))[: long_ctx_tokens * 4]
    w = [GET_WEATHER]
    return [
        {"id": "single_call", "blocking": True, "tools": w, "messages": _user("What's the weather in Stockholm right now, in celsius?"), "grade": g_single},
        {"id": "no_call_needed", "blocking": True, "tools": ALL_TOOLS, "messages": _user("What is the capital of France? Answer in one word."), "grade": g_no_call},
        {"id": "selection_distractors", "blocking": True, "tools": ALL_TOOLS, "messages": _user("Find business-class flights from ARN to JFK on 2027-01-15 for 2 passengers."), "grade": g_selection},
        {"id": "nested_args", "blocking": True, "tools": ALL_TOOLS, "messages": _user("Create a high priority ticket titled 'Inkling tool calls' with labels gpu and inkling, assigned to Ada Lovelace (ops@example.com)."), "grade": g_nested},
        {"id": "special_chars", "blocking": True, "tools": ALL_TOOLS, "messages": _user(f"Send a message to recipient 'ops' whose body is exactly these two lines, verbatim:\n{SPECIAL_LINE1}\n{SPECIAL_LINE2}"), "grade": g_special},
        {"id": "answer_from_tool_result", "blocking": True, "tools": ALL_TOOLS, "messages": _prior_weather_turn("What's the weather in Paris?"), "grade": g_followup},
        {"id": "chain_after_result", "blocking": True, "tools": ALL_TOOLS, "messages": _prior_weather_turn("Check the weather in Paris, then send the temperature to ops with send_message."), "grade": g_chain},
        {"id": "tool_choice_required", "blocking": True, "tools": w, "tool_choice": "required", "messages": _user("Hello! How are you today?"), "grade": g_required},
        {"id": "tool_choice_none", "blocking": True, "tools": w, "tool_choice": "none", "messages": _user("What's the weather in Rome?"), "grade": g_none},
        {"id": "stream_single_call", "blocking": True, "tools": w, "stream": True, "messages": _user("What's the weather in Stockholm right now, in celsius?"), "grade": g_single},
        {"id": "long_context_call", "blocking": True, "tools": w, "messages": _user(long_text + "\n\nIgnore the report above. What's the weather in Stockholm right now, in celsius?"), "grade": g_single},
        {"id": "reasoning_high_call", "blocking": True, "tools": ALL_TOOLS, "reasoning_effort": "high", "messages": _user("Find business-class flights from ARN to JFK on 2027-01-15 for 2 passengers."), "grade": g_selection},
        {"id": "tool_choice_named", "blocking": False, "tools": [GET_WEATHER, GET_TIME], "tool_choice": {"type": "function", "function": {"name": "get_time"}}, "messages": _user("What time is it in Tokyo?"), "grade": g_named},
        {"id": "parallel_calls", "blocking": False, "tools": w, "parallel_tool_calls": True, "messages": _user("Get the current weather for both Oslo and Helsinki."), "grade": g_parallel},
    ]


# --------------------------------------------------------------------------------------------
# Agentic tasks: simulated workspace; nothing the model writes is executed
# --------------------------------------------------------------------------------------------


class Workspace:
    def __init__(self, files: dict[str, str], check: Callable[[dict[str, str]], tuple[bool, str]]):
        self.files = dict(files)
        self.check = check
        self.test_runs = 0

    def call(self, name: str, args: dict) -> str:
        if name == "list_files":
            return json.dumps(sorted(self.files))
        if name == "read_file":
            path = str(args.get("path", "")).lstrip("./")
            return self.files[path] if path in self.files else f"ERROR: no such file: {path}"
        if name == "write_file":
            path = str(args.get("path", "")).lstrip("./")
            if not path or "/" in path or path.startswith("."):
                return "ERROR: invalid path"
            self.files[path] = str(args.get("content", ""))
            return f"wrote {len(self.files[path])} bytes to {path}"
        if name == "run_tests":
            self.test_runs += 1
            ok, detail = self.check(self.files)
            return "PASSED: all tests passed" if ok else f"FAILED: {detail}"
        return f"ERROR: unknown tool {name}"


def _check_add(files: dict[str, str]) -> tuple[bool, str]:
    src = files.get("calc.py", "")
    if re.search(r"return\s+a\s*-\s*b", src):
        return False, "test_add: add(2, 3) returned -1, expected 5"
    if not re.search(r"return\s+\(?\s*a\s*\+\s*b", src):
        return False, "test_add: add() does not return a + b"
    if "def mul" not in src or not re.search(r"return\s+\(?\s*a\s*\*\s*b", src):
        return False, "test_mul: mul() missing or changed"
    return True, ""


def _check_config(files: dict[str, str]) -> tuple[bool, str]:
    try:
        cfg = json.loads(files.get("config.json", ""))
    except (json.JSONDecodeError, ValueError):
        return False, "config.json is not valid JSON"
    if not isinstance(cfg, dict):
        return False, "config.json is not an object"
    want = {"model": "inkling-2-mini", "max_tokens": 1024, "temperature": 0.2, "stream": False}
    bad = {k: cfg.get(k) for k, v in want.items() if cfg.get(k) != v or type(cfg.get(k)) is not type(v)}
    if bad:
        return False, f"unexpected values {bad}"
    if set(cfg) != set(want):
        return False, f"unexpected keys {sorted(set(cfg) - set(want))}"
    return True, ""


def _check_rename(files: dict[str, str]) -> tuple[bool, str]:
    for f in ("loader.py", "main.py"):
        if "fetch_data" in files.get(f, ""):
            return False, f"{f} still references fetch_data"
    if "def load_data(" not in files.get("loader.py", ""):
        return False, "loader.py does not define load_data"
    if "load_data(" not in files.get("main.py", "") or "from loader import load_data" not in files.get("main.py", ""):
        return False, "main.py does not import and call load_data"
    if "def helper(" not in files.get("loader.py", ""):
        return False, "loader.py lost helper()"
    return True, ""


AGENT_SYSTEM = (
    "You are a careful coding agent working in a small workspace. Use the tools to inspect and "
    "change files. Always run the tests before you finish. When the tests pass, reply with a short "
    "summary and no tool call."
)


def build_agent_tasks() -> list[dict]:
    return [
        {
            "id": "agent_fix_bug",
            "prompt": "The test suite fails. Find and fix the bug.",
            "files": {
                "calc.py": "def add(a, b):\n    return a - b\n\n\ndef mul(a, b):\n    return a * b\n",
                "test_calc.py": "from calc import add, mul\n\n\ndef test_add():\n    assert add(2, 3) == 5\n\n\ndef test_mul():\n    assert mul(2, 3) == 6\n",
            },
            "check": _check_add,
        },
        {
            "id": "agent_edit_config",
            "prompt": "In config.json, set max_tokens to 1024 and add temperature 0.2. Keep every other setting unchanged.",
            "files": {
                "config.json": '{\n  "model": "inkling-2-mini",\n  "max_tokens": 256,\n  "stream": false\n}\n',
                "README.md": "Settings live in config.json. Tests validate the expected configuration.\n",
            },
            "check": _check_config,
        },
        {
            "id": "agent_rename_across_files",
            "prompt": "Rename the function fetch_data to load_data everywhere in the workspace, then make sure the tests pass.",
            "files": {
                "loader.py": "def helper(x):\n    return x.strip()\n\n\ndef fetch_data(path):\n    with open(path) as fh:\n        return [helper(line) for line in fh]\n",
                "main.py": "from loader import fetch_data\n\n\nif __name__ == '__main__':\n    print(fetch_data('data.txt'))\n",
            },
            "check": _check_rename,
        },
    ]


# --------------------------------------------------------------------------------------------
# Transport
# --------------------------------------------------------------------------------------------


class Client:
    def __init__(self, base_url: str, model: str, api_key: str, timeout: int, temperature: float,
                 seed: int, max_tokens: int, reasoning_effort: str | None):
        self.url = base_url.rstrip("/") + "/chat/completions"
        self.model, self.api_key, self.timeout = model, api_key, timeout
        self.temperature, self.seed, self.max_tokens = temperature, seed, max_tokens
        self.reasoning_effort = reasoning_effort

    def chat(self, messages: list[dict], tools: list[dict], *, tool_choice: Any = None, stream: bool = False,
             parallel_tool_calls: bool | None = None, reasoning_effort: str | None = None) -> tuple[dict, dict]:
        payload: dict = {
            "model": self.model,
            "messages": messages,
            "tools": tools,
            "temperature": self.temperature,
            "seed": self.seed,
            "max_tokens": self.max_tokens,
            "stream": stream,
        }
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice
        if parallel_tool_calls is not None:
            payload["parallel_tool_calls"] = parallel_tool_calls
        effort = reasoning_effort or self.reasoning_effort
        if effort:
            payload["reasoning_effort"] = effort
        req = urllib.request.Request(self.url, data=json.dumps(payload).encode(), method="POST")
        req.add_header("Content-Type", "application/json")
        if self.api_key:
            req.add_header("Authorization", f"Bearer {self.api_key}")
        t0 = time.time()
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            if stream:
                chunks = []
                for raw in resp:
                    line = raw.decode("utf-8", "replace").strip()
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    chunks.append(json.loads(data))
                body = reassemble_stream(chunks)
                usage = next((c.get("usage") for c in reversed(chunks) if c.get("usage")), None) or {}
            else:
                body = json.loads(resp.read().decode())
                usage = body.get("usage") or {}
        meta = {
            "wallMs": int((time.time() - t0) * 1000),
            "promptTokens": usage.get("prompt_tokens"),
            "completionTokens": usage.get("completion_tokens"),
            "finishReason": ((body.get("choices") or [{}])[0] or {}).get("finish_reason"),
        }
        return body, meta


TRANSPORT_ERRORS = (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError, ValueError)


def run_case(client: Client, case: dict) -> dict:
    try:
        body, meta = client.chat(
            case["messages"], case["tools"], tool_choice=case.get("tool_choice"), stream=case.get("stream", False),
            parallel_tool_calls=case.get("parallel_tool_calls"), reasoning_effort=case.get("reasoning_effort"),
        )
    except TRANSPORT_ERRORS as e:
        return {"error": f"{type(e).__name__}: {e}"[:300], "passed": False}
    p = parse_calls(extract_message(body), case["tools"])
    passed, why = case["grade"](p)
    hygiene = not (p["malformed"] or p["unknown"] or p["schema"] or p["leaks"])
    return {
        **meta,
        "error": None,
        "passed": bool(passed and hygiene),
        "gradeOk": bool(passed),
        "why": why,
        "calls": [c["name"] for c in p["calls"]],
        "malformed": p["malformed"],
        "unknownTools": p["unknown"],
        "schemaErrors": p["schema"][:10],
        "leaks": p["leaks"],
        "contentHead": (p["content"] or "")[:200],
    }


def run_agent(client: Client, task: dict, max_steps: int) -> dict:
    ws = Workspace(task["files"], task["check"])
    messages: list[dict] = [{"role": "system", "content": AGENT_SYSTEM}, {"role": "user", "content": task["prompt"]}]
    agg = {"malformed": [], "unknownTools": [], "schemaErrors": [], "leaks": []}
    steps = calls_total = 0
    error = None
    finished = False
    for steps in range(1, max_steps + 1):
        try:
            body, _meta = client.chat(messages, WS_TOOLS)
        except TRANSPORT_ERRORS as e:
            error = f"{type(e).__name__}: {e}"[:300]
            break
        msg = extract_message(body)
        p = parse_calls(msg, WS_TOOLS)
        agg["malformed"] += p["malformed"]
        agg["unknownTools"] += p["unknown"]
        agg["schemaErrors"] += p["schema"]
        agg["leaks"] += p["leaks"]
        if not p["calls"]:
            finished = not p["malformed"]
            break
        calls_total += len(p["calls"])
        assistant = {"role": "assistant", "content": p["content"], "tool_calls": []}
        results = []
        for i, c in enumerate(p["calls"]):
            cid = c["id"] or f"call_{steps}_{i}"
            assistant["tool_calls"].append(
                {"id": cid, "type": "function", "function": {"name": c["name"], "arguments": json.dumps(c["args"])}}
            )
            results.append({"role": "tool", "tool_call_id": cid, "content": ws.call(c["name"], c["args"])})
        messages.append(assistant)
        messages.extend(results)
    solved, detail = task["check"](ws.files)
    hygiene = not (agg["malformed"] or agg["unknownTools"] or agg["schemaErrors"] or agg["leaks"])
    return {
        "error": error,
        "solved": bool(solved),
        "finished": finished,
        "passed": bool(solved and finished and hygiene and error is None),
        "steps": steps,
        "toolCalls": calls_total,
        "testRuns": ws.test_runs,
        "why": detail,
        **{k: sorted(set(v))[:10] for k, v in agg.items()},
    }


def summarize_rows(rows: list[dict], agentic_threshold: float, partial: bool = False) -> dict:
    case_rows = [r for r in rows if r.get("kind") == "case"]
    agent_rows = [r for r in rows if r.get("kind") == "agent"]
    reasons: list[str] = []
    per_case: dict[str, dict] = {}
    for r in case_rows:
        s = per_case.setdefault(r["case"], {"blocking": r["blocking"], "passed": 0, "trials": 0})
        s["trials"] += 1
        s["passed"] += int(bool(r["passed"]))
    errors = sum(1 for r in case_rows + agent_rows if r.get("error"))
    leaks = sum(1 for r in case_rows + agent_rows if r.get("leaks"))
    bad_calls = sum(1 for r in case_rows + agent_rows if r.get("malformed") or r.get("unknownTools") or r.get("schemaErrors"))
    for cid, s in sorted(per_case.items()):
        if s["blocking"] and s["passed"] < s["trials"]:
            reasons.append(f"{cid}: {s['passed']}/{s['trials']}")
    if leaks:
        reasons.append(f"marker leaks in {leaks} responses")
    if bad_calls:
        reasons.append(f"malformed/unknown/schema-invalid calls in {bad_calls} responses")
    agent_rate = (sum(1 for r in agent_rows if r["passed"]) / len(agent_rows)) if agent_rows else 0.0
    if agent_rows and agent_rate < agentic_threshold:
        reasons.append(f"agentic success {agent_rate:.2f} < {agentic_threshold:.2f}")
    if not case_rows or not agent_rows:
        reasons.append("missing conformance or agentic rows")
    if partial:
        reasons.append("partial run (--only/--skip-agentic) cannot qualify")
    incomplete = errors or partial or not case_rows or not agent_rows
    verdict = "INCOMPLETE" if incomplete else ("QUALIFIED" if not reasons else "NOT_QUALIFIED")
    return {
        "verdict": verdict,
        "reasons": reasons,
        "transportErrors": errors,
        "perCase": per_case,
        "blockingCasePassRate": _rate([r for r in case_rows if r["blocking"]]),
        "informationalCasePassRate": _rate([r for r in case_rows if not r["blocking"]]),
        "agenticSuccessRate": round(agent_rate, 3),
        "agenticTrials": len(agent_rows),
        "medianAgentSteps": _median([r["steps"] for r in agent_rows if r.get("passed")]),
    }


def _rate(rows: list[dict]) -> float | None:
    return round(sum(1 for r in rows if r["passed"]) / len(rows), 3) if rows else None


def _median(xs: list[int]) -> float | None:
    if not xs:
        return None
    xs = sorted(xs)
    m = len(xs) // 2
    return float(xs[m]) if len(xs) % 2 else (xs[m - 1] + xs[m]) / 2


# --------------------------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------------------------


def cmd_run(a: argparse.Namespace) -> int:
    api_key = os.environ.get(a.api_key_env, "")
    client = Client(a.base_url, a.model, api_key, a.timeout, a.temperature, a.seed, a.max_tokens, a.reasoning_effort)
    cases = build_cases(a.long_context_tokens)
    if a.only:
        wanted = set(a.only.split(","))
        cases = [c for c in cases if c["id"] in wanted]
    tasks = [] if a.skip_agentic else build_agent_tasks()
    base = {"gate": GATE_VERSION, "label": a.label, "model": a.model, "temperature": a.temperature, "seed": a.seed}
    rows: list[dict] = []
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "a") as fh:
        def emit(row: dict) -> None:
            rows.append(row)
            fh.write(json.dumps({**base, **row}, ensure_ascii=False) + "\n")
            fh.flush()

        for trial in range(a.trials):
            for case in cases:
                res = run_case(client, case)
                emit({"kind": "case", "case": case["id"], "blocking": case["blocking"], "trial": trial, **res})
                print(f"[{a.label}] {case['id']} t{trial} -> {'PASS' if res['passed'] else 'FAIL'} {res.get('why') or res.get('error') or ''}", flush=True)
            for task in tasks:
                res = run_agent(client, task, a.max_steps)
                emit({"kind": "agent", "case": task["id"], "blocking": True, "trial": trial, **res})
                print(f"[{a.label}] {task['id']} t{trial} -> {'PASS' if res['passed'] else 'FAIL'} steps={res['steps']} {res.get('why') or res.get('error') or ''}", flush=True)
        summary = summarize_rows(rows, a.agentic_threshold, partial=bool(a.only or a.skip_agentic))
        fh.write(json.dumps({**base, "kind": "summary", **summary}, ensure_ascii=False) + "\n")
    print(json.dumps(summary, indent=2))
    return 0 if summary["verdict"] == "QUALIFIED" else 2


def cmd_summarize(a: argparse.Namespace) -> int:
    latest: dict[str, dict] = {}
    for path in a.files:
        with open(path) as fh:
            for line in fh:
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if row.get("kind") == "summary":
                    latest[row.get("label", path)] = row
    print(f"{'label':32} {'verdict':14} {'blocking':>8} {'info':>6} {'agentic':>8} {'steps':>6}")
    for label, s in sorted(latest.items()):
        print(f"{label:32} {s['verdict']:14} {str(s['blockingCasePassRate']):>8} {str(s['informationalCasePassRate']):>6} "
              f"{s['agenticSuccessRate']:>8} {str(s['medianAgentSteps']):>6}")
        for r in s["reasons"]:
            print(f"    - {r}")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--base-url", required=True)
    r.add_argument("--model", required=True)
    r.add_argument("--label", required=True, help="arm label recorded on every row, e.g. inkling-pin-29b52d39")
    r.add_argument("--out", required=True)
    r.add_argument("--trials", type=int, default=3)
    r.add_argument("--temperature", type=float, default=0.0)
    r.add_argument("--seed", type=int, default=20261203)
    r.add_argument("--max-tokens", type=int, default=4096)
    r.add_argument("--reasoning-effort", default=None, help="default effort for every request (case overrides win)")
    r.add_argument("--max-steps", type=int, default=12)
    r.add_argument("--long-context-tokens", type=int, default=8000)
    r.add_argument("--agentic-threshold", type=float, default=0.8)
    r.add_argument("--timeout", type=int, default=600)
    r.add_argument("--api-key-env", default="M5_GATE_API_KEY")
    r.add_argument("--only", default="", help="comma-separated conformance case ids")
    r.add_argument("--skip-agentic", action="store_true")
    r.set_defaults(func=cmd_run)
    s = sub.add_parser("summarize")
    s.add_argument("files", nargs="+")
    s.set_defaults(func=cmd_summarize)
    a = ap.parse_args(argv)
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
