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

Every response, in every case, is checked on its WIRE form, with nothing repaired: each call has
type "function", a nonempty id unique in the turn, and arguments as a nonblank JSON string that
decodes to an object valid against the declared schema; no undeclared tools; no template markers
(`<|...|>`, `<tool_call>`, `[TOOL_CALLS]` and similar) in content, names, raw arguments or decoded
argument strings; finish_reason is stop/tool_calls (truncation and filtering fail). Single-call
cases require exactly one call in total.

`--gateway-tool-choice-none` (release canary only: a bare runtime standing in for one behind the M5
gateway, INFER-608): the gateway removes tools and tool_choice for "none", so the raw
`tool_choice_none` request becomes informational (a leak, malformed call or bad finish there fails
only that row) and the blocking `tool_choice_none_gateway` case sends what the gateway forwards.
Recorded in the run's settings; without it the case list and verdict rules are unchanged. Not
covered: a history with `tool_reference` parts, which the gateway forwards with tools unchanged.

VERDICT (per run)
-----------------
QUALIFIED only if all of: every expected (case, trial) was measured; every blocking conformance
case passes in every trial; no hygiene failure anywhere; agentic success rate >=
--agentic-threshold. An agent task passes only with a correct final workspace, a passing run_tests
after its last write, and a final non-blank answer. Otherwise NOT_QUALIFIED with the reasons.
Transport/protocol errors (HTTP errors, short reads, streams without [DONE]) and partial runs are
INCOMPLETE, never QUALIFIED; an informational case the endpoint rejects as unsupported (HTTP
400/422/501) is a failed capability measurement instead. Comparing lanes (candidate vs incumbent)
is done with `summarize`; the gate does not decide routing by itself.

USAGE
  toolcall-agentic-gate.py run --base-url http://127.0.0.1:8080/v1 --model inkling-2-mini \
      --label inkling-pin-29b52d39 --out data/toolcall-gate/inkling-pin.jsonl [--trials 3]
  toolcall-agentic-gate.py summarize data/toolcall-gate/*.jsonl
  (API key from --api-key-env NAME, default M5_GATE_API_KEY; never passed on the command line.)

Sampling is greedy (temperature 0, fixed seed) by default so arms are paired. Results are JSONL:
a `start` row with the effective settings, one row per measurement, and a final `summary` row,
all tagged with a runId; re-running appends. `summarize` reports the latest run per label (an
interrupted run shows as INCOMPLETE) and exits 0 only if every one is QUALIFIED.
"""

from __future__ import annotations

import argparse
import ast
import functools
import http.client
import ipaddress
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable

GATE_VERSION = "toolcall-agentic-gate-v2"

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

MARKER_RE = re.compile(
    r"<\|[^|<>\n]+\|>"  # <|end_message|>, <|im_start|>, <|START_ACTION|>, <|content_invoke_tool_json|>
    r"|</?tool_call\s*>"  # Hermes/Qwen style tags
    r"|</?function_call\s*>"
    r"|\[/?TOOL_CALLS\]|\[/?TOOL_RESULTS\]"  # Mistral style
)

OK_FINISH = {"stop", "tool_calls"}
MAX_JSON_DEPTH = 64


def _reject_constant(name: str) -> Any:
    raise ValueError(f"non-standard JSON constant {name}")


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict:
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate object member")
    return dict(pairs)


def strict_json(text: str) -> Any:
    """json.loads without NaN/Infinity, with nesting bounded so hostile output cannot recurse."""
    depth = cur = 0
    in_str = esc = False
    for ch in text:
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch in "[{":
            cur += 1
            depth = max(depth, cur)
            if depth > MAX_JSON_DEPTH:
                raise ValueError("JSON nested too deeply")
        elif ch in "]}":
            cur -= 1
    return json.loads(text, parse_constant=_reject_constant, object_pairs_hook=_no_duplicate_keys)


def leaked_markers(text: Any) -> list[str]:
    """Template/control markers that should never reach a client in content, names or arguments."""
    if not isinstance(text, str):
        return []
    return sorted(set(MARKER_RE.findall(text)))


def leaked_markers_deep(value: Any) -> list[str]:
    """Markers in every decoded string key and value. JSON escapes (\\u003c) hide markers from a
    scan of the raw argument text, but the client sees the decoded string."""
    found: set[str] = set()
    if isinstance(value, str):
        found.update(leaked_markers(value))
    elif isinstance(value, dict):
        for k, v in value.items():
            found.update(leaked_markers(k))
            found.update(leaked_markers_deep(v))
    elif isinstance(value, list):
        for v in value:
            found.update(leaked_markers_deep(v))
    return sorted(found)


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


def extract_choice(body: Any) -> tuple[dict | None, Any]:
    """(message, finish_reason) of the only choice, or (None, None) for any malformed shape."""
    choices = body.get("choices") if isinstance(body, dict) else None
    if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
        return None, None
    msg = choices[0].get("message")
    return (msg if isinstance(msg, dict) else None), choices[0].get("finish_reason")


def check_envelope(body: Any) -> None:
    """Protocol-level shape of a completion body; raises ValueError (-> INCOMPLETE) when it is not
    something a client could interpret at all. Content-level problems are graded, not raised."""
    if not isinstance(body, dict):
        raise ValueError("response body is not an object")
    if "error" in body:
        raise ValueError("response carries an error object")
    choices = body.get("choices")
    if not isinstance(choices, list) or len(choices) != 1:
        raise ValueError("response must have exactly one choice")
    ch = choices[0]
    if not isinstance(ch, dict) or not isinstance(ch.get("message"), dict):
        raise ValueError("choice without a message object")
    if not _is_index0(ch):
        raise ValueError("the only choice is not index 0")
    fr = ch.get("finish_reason")
    if fr is not None and not isinstance(fr, str):
        raise ValueError("finish_reason is not a string")
    check_usage(body.get("usage"))
    if "model" in body and not isinstance(body["model"], str):
        raise ValueError("model is not a string")


def _is_index0(choice: dict) -> bool:
    """An omitted index is choice 0; a supplied one must be the integer 0 (not False or 0.0)."""
    if "index" not in choice:
        return True
    v = choice["index"]
    return type(v) is int and v == 0


def check_usage(usage: Any) -> None:
    if usage is None:
        return
    if not isinstance(usage, dict):
        raise ValueError("usage is not an object")
    for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
        v = usage.get(k)
        if v is not None and (not isinstance(v, int) or isinstance(v, bool) or v < 0):
            raise ValueError(f"usage.{k} is not a non-negative integer")


def extract_message(body: Any) -> dict | None:
    return extract_choice(body)[0]


def parse_calls(msg: dict | None, tools: list[dict], finish_reason: Any = "stop") -> dict:
    """Validate the WIRE representation of a response message, then normalize it.

    Nothing is repaired: a call must have type "function", a nonempty string id unique within the
    turn, a declared-or-not string name, and `arguments` as a nonblank JSON string that decodes to
    an object. A call failing any of that is `malformed` and NOT included in calls. A finish reason
    other than stop/tool_calls (truncation, filtering, missing) is recorded in `finish`.

    Returns {calls:[{name,args,id}], content, malformed, unknown, schema, leaks, finish}.
    """
    out: dict = {"calls": [], "content": None, "malformed": [], "unknown": [], "schema": [], "leaks": [], "finish": []}
    if not isinstance(finish_reason, str) or finish_reason not in OK_FINISH:
        out["finish"].append(f"finish_reason={finish_reason!r}")
    if msg is None:
        out["malformed"].append("no message in response")
        return out
    if msg.get("role") != "assistant":
        out["malformed"].append(f"role={msg.get('role')!r}")
    if msg.get("function_call") is not None:
        out["malformed"].append("legacy function_call present")
    content = msg.get("content")
    if content is not None and not isinstance(content, str):
        out["malformed"].append("content is not a string")
    out["content"] = content if isinstance(content, str) else None
    leaks: set[str] = set(leaked_markers(out["content"]))
    declared = {t["function"]["name"]: t["function"]["parameters"] for t in tools}
    raw_calls = msg.get("tool_calls")
    if raw_calls is None:
        out["leaks"] = sorted(leaks)
        return _consistency(out, raw_calls, finish_reason)
    if not isinstance(raw_calls, list):
        out["malformed"].append("tool_calls is not a list")
        out["leaks"] = sorted(leaks)
        return out
    seen_ids: set[str] = set()
    for i, c in enumerate(raw_calls):
        if not isinstance(c, dict):
            out["malformed"].append(f"call[{i}]: not an object")
            continue
        fn = c.get("function")
        if not isinstance(fn, dict) or not isinstance(fn.get("name"), str) or not fn["name"]:
            out["malformed"].append(f"call[{i}]: missing function name")
            continue
        name, raw = fn["name"], fn.get("arguments")
        leaks.update(leaked_markers(name))
        problems = []
        if c.get("type") != "function":
            problems.append(f"type={c.get('type')!r}")
        cid = c.get("id")
        leaks.update(leaked_markers(cid))
        if not isinstance(cid, str) or not cid.strip():
            problems.append("missing id")
        elif cid in seen_ids:
            problems.append("duplicate id")
        else:
            seen_ids.add(cid)
        args = None
        if not isinstance(raw, str):
            problems.append("arguments not a JSON string")
        elif not raw.strip():
            problems.append("arguments blank")
        else:
            leaks.update(leaked_markers(raw))
            try:
                args = strict_json(raw)
            except (json.JSONDecodeError, ValueError, RecursionError):
                problems.append("arguments not strict JSON")
            else:
                if not isinstance(args, dict):
                    problems.append("arguments not an object")
                else:
                    leaks.update(leaked_markers_deep(args))
        if problems:
            out["malformed"].append(f"call[{i}] {name}: {', '.join(problems)}")
            continue
        if name not in declared:
            out["unknown"].append(name)
        else:
            out["schema"].extend(f"{name}{e[1:]}" for e in validate(args, declared[name]))
        out["calls"].append({"name": name, "args": args, "id": cid})
    out["leaks"] = sorted(leaks)
    return _consistency(out, raw_calls, finish_reason)


def _consistency(out: dict, raw_calls: Any, finish_reason: Any) -> dict:
    """A message must carry content or calls, and finish_reason=tool_calls must come with calls.
    (stop with calls is legitimate: OpenAI-compatible servers use it for forced/named tool_choice.)"""
    has_calls = isinstance(raw_calls, list) and len(raw_calls) > 0
    if not has_calls and not (out["content"] or "").strip():
        out["malformed"].append("empty assistant message")
    if not has_calls and finish_reason == "tool_calls":
        out["finish"].append("finish_reason='tool_calls' without calls")
    return out


class IncompleteStream(Exception):
    """The SSE stream ended without a finish_reason and [DONE]."""


def reassemble_stream(chunks: list[Any], done: bool = True) -> dict:
    """Rebuild a non-streaming-shaped body from OpenAI SSE chunk objects (content + tool_call deltas).

    Strict: an error event, more than one choice in a chunk, a choice index other than 0, any
    choice delta after the terminal finish_reason (only a choice-less usage trailer may follow),
    a repeated finish_reason, a tool_call delta without an integer index, non-contiguous call
    indices, or a mistyped delta field raise ValueError. A stream that ended without a
    finish_reason and [DONE] raises IncompleteStream. Nothing is defaulted: a call's type and id
    come only from the deltas, so a stream that omits them is graded as malformed.
    """
    content: list[str] = []
    calls: dict[int, dict] = {}
    finish = None
    role = None
    usage_seen = False

    def opt_str(d: dict, key: str) -> str | None:
        v = d.get(key)
        if v is not None and not isinstance(v, str):
            raise ValueError(f"stream field {key} is not a string")
        return v

    for ch in chunks:
        if not isinstance(ch, dict):
            raise ValueError("stream chunk is not an object")
        if "error" in ch:
            raise ValueError("stream carries an error event")
        if "usage" in ch and ch["usage"] is not None:
            check_usage(ch["usage"])
            if usage_seen:
                raise ValueError("stream carries usage twice")
            usage_seen = True
        if "choices" in ch and not isinstance(ch["choices"], list):
            raise ValueError("stream chunk choices must be a list")
        if not ch.get("choices"):
            # Only a usage trailer may carry no choice, and only after the terminal finish.
            if not isinstance(ch.get("usage"), dict) or finish is None:
                raise ValueError("choice-less stream chunk that is not a usage trailer after the finish")
        if "model" in ch and not isinstance(ch["model"], str):
            raise ValueError("stream model is not a string")
        choices = ch.get("choices", [])
        if not isinstance(choices, list) or len(choices) > 1:
            raise ValueError("stream chunk must carry at most one choice")
        for choice in choices:
            if not isinstance(choice, dict) or not _is_index0(choice):
                raise ValueError("stream choice is malformed or not index 0")
            if finish is not None:
                raise ValueError("stream choice delta after the terminal finish_reason")
            fr = opt_str(choice, "finish_reason")
            delta = choice.get("delta")
            if delta is None:
                delta = {}
            if not isinstance(delta, dict):
                raise ValueError("stream delta is not an object")
            r = opt_str(delta, "role")
            if r is not None:
                if role is not None and r != role:
                    raise ValueError("conflicting role in stream")
                role = r
            c = opt_str(delta, "content")
            if c is not None:
                content.append(c)
            if delta.get("function_call") is not None:
                raise ValueError("legacy function_call delta in stream")
            tcs = delta.get("tool_calls")
            if tcs is None:
                tcs = []
            if not isinstance(tcs, list):
                raise ValueError("stream tool_calls is not a list")
            for tc in tcs:
                if not isinstance(tc, dict):
                    raise ValueError("stream tool_call delta is not an object")
                idx = tc.get("index")
                if not isinstance(idx, int) or isinstance(idx, bool) or idx < 0:
                    raise ValueError("stream tool_call delta without an integer index")
                if idx not in calls and idx != len(calls):
                    raise ValueError("stream tool_call indices are not contiguous from 0")
                slot = calls.setdefault(idx, {"function": {"name": "", "arguments": ""}})
                for key in ("id", "type"):
                    v = opt_str(tc, key)
                    if v:
                        if key in slot and slot[key] != v:
                            raise ValueError(f"conflicting tool_call {key} in stream")
                        slot[key] = v
                fn = tc.get("function")
                if fn is None:
                    fn = {}
                if not isinstance(fn, dict):
                    raise ValueError("stream function delta is not an object")
                name, args = opt_str(fn, "name"), opt_str(fn, "arguments")
                if name:
                    slot["function"]["name"] += name
                if args:
                    slot["function"]["arguments"] += args
            if fr is not None:
                finish = fr
    if not done or finish is None:
        raise IncompleteStream("stream ended without finish_reason and [DONE]")
    msg: dict = {"role": role, "content": "".join(content) or None}
    if calls:
        msg["tool_calls"] = [calls[k] for k in sorted(calls)]
    return {"choices": [{"message": msg, "finish_reason": finish}]}


def parse_sse(body: bytes) -> tuple[list[Any], bool]:
    """SSE events -> (data objects, saw [DONE]), following the event-stream format: `data:` lines
    accumulate and are joined with newlines, and an event is dispatched only at a blank line (an
    unterminated event at EOF is discarded). Strict UTF-8. A named event other than 'message'
    (for example `event: error`) or any event after [DONE] is a protocol error."""
    chunks: list[Any] = []
    done = False
    event = None
    data: list[str] = []
    text = body.decode("utf-8")  # strict: UnicodeDecodeError -> INCOMPLETE
    if text.startswith("\ufeff"):
        text = text[1:]  # the event-stream format allows one leading BOM
    # The element after the last line terminator is not a line: empty when the body ends with a
    # terminator, an unterminated line otherwise. Neither may dispatch an event.
    for line in re.split(r"\r\n|\r|\n", text)[:-1]:
        if not line:
            if data:
                if done:
                    raise ValueError("stream event after [DONE]")
                if event not in (None, "", "message"):
                    raise ValueError(f"stream event {event!r}")
                payload = "\n".join(data)
                if payload == "[DONE]":
                    done = True
                else:
                    chunks.append(strict_json(payload))
            elif event not in (None, "", "message"):
                raise ValueError(f"stream event {event!r}")
            event, data = None, []
            continue
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        value = value[1:] if value.startswith(" ") else value
        if field == "event":
            event = value
        elif field == "data":
            data.append(value)
    return chunks, done


# --------------------------------------------------------------------------------------------
# Conformance cases
# --------------------------------------------------------------------------------------------

FILLER = (
    "The quarterly maintenance report notes nominal readings across the cooling loop, the backup "
    "generator, and the telemetry array; no deviations were recorded by the night shift. "
)

SPECIAL_LINE1 = 'Det är "klart" – åäö ✓'
SPECIAL_LINE2 = "path C:\\temp\\x"
STOCKHOLM = {"stockholm", "stockholm, sweden", "stockholm, se"}
# 17 as a whole, unsigned number: not 117, -17, 1.17 or 17.5; "17.", "17,", "17°C" and "17.0" are fine.
TEMP_17 = re.compile(r"(?<![\d.\-\u2212])17(?:\.0+)?(?!\d|\.\d)")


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


def _exactly_one(p: dict, name: str) -> tuple[dict | None, str]:
    """Single-call cases require exactly one call in total: an extra call is an action the user
    did not ask for, and a client would execute it."""
    names = [c["name"] for c in p["calls"]]
    if not names:
        return None, "no tool call"
    if names != [name]:
        return None, f"expected exactly one {name} call, got {names}"
    return p["calls"][0], ""


def _norm(x: Any) -> str:
    return str(x).strip().lower() if isinstance(x, str) else ""


def g_single(p: dict) -> tuple[bool, str]:
    c, why = _exactly_one(p, "get_weather")
    if c is None:
        return False, why
    ok = _norm(c["args"].get("city")) in STOCKHOLM and c["args"].get("unit") == "celsius"
    return ok, "" if ok else f"args {c['args']}"


def g_no_call(p: dict) -> tuple[bool, str]:
    if p["calls"]:
        return False, f"unexpected call {[c['name'] for c in p['calls']]}"
    ok = (p["content"] or "").strip().strip(".!\"'*").strip().lower() == "paris"
    return ok, "" if ok else f"answer is not exactly 'Paris': {(p['content'] or '')[:80]!r}"


def g_parallel(p: dict) -> tuple[bool, str]:
    names = [c["name"] for c in p["calls"]]
    cities = sorted(_norm(c["args"].get("city")) for c in p["calls"] if c["name"] == "get_weather")
    ok = names == ["get_weather", "get_weather"] and cities == ["helsinki", "oslo"]
    return ok, "" if ok else f"calls {names} cities {cities}"


FLIGHT_ARGS = {"origin": "ARN", "destination": "JFK", "date": "2027-01-15", "passengers": 2, "cabin": "business"}


def g_selection(p: dict) -> tuple[bool, str]:
    c, why = _exactly_one(p, "search_flights")
    if c is None:
        return False, why
    ok = c["args"] == FLIGHT_ARGS
    return ok, "" if ok else f"args {c['args']}"


def g_nested(p: dict) -> tuple[bool, str]:
    c, why = _exactly_one(p, "create_ticket")
    if c is None:
        return False, why
    a = c["args"]
    labels = a.get("labels") if isinstance(a.get("labels"), list) else []
    assignee = a.get("assignee") if isinstance(a.get("assignee"), dict) else {}
    ok = (
        isinstance(a.get("title"), str)
        and a["title"].strip() == "Inkling tool calls"
        and a.get("priority") == "high"
        and sorted(_norm(x) for x in labels) == ["gpu", "inkling"]
        and _norm(assignee.get("name")) == "ada lovelace"
        and assignee.get("email") == "ops@example.com"
    )
    return ok, "" if ok else f"args {a}"


def g_special(p: dict) -> tuple[bool, str]:
    c, why = _exactly_one(p, "send_message")
    if c is None:
        return False, why
    body = c["args"].get("body")
    want = f"{SPECIAL_LINE1}\n{SPECIAL_LINE2}"
    # Exact equality: the prompt asks for the two lines verbatim.
    ok = c["args"].get("recipient") == "ops" and body == want
    return ok, "" if ok else f"args {c['args']!r}"


_MEASURE = re.compile(
    r"(?<![\w.])(-?\d+(?:\.\d+)?)\s*(?:°\s*|degrees?\s+|deg\.?\s+)?"
    r"(celsius|fahrenheit|kelvin|c|f|k)?(?![a-z])"
)


def mentions_17c(text: str) -> bool:
    """The answer reports 17 °C (bare or Celsius), and every other temperature it states with a unit
    is a correct conversion of 17 °C (62.6 °F, 290.15 K)."""
    has = False
    norm = text.replace("\u2212", "-").replace("\u2109", "°f").replace("\u2103", "°c").replace("\u212a", "k")
    for m in _MEASURE.finditer(norm.lower()):
        val, unit = float(m.group(1)), (m.group(2) or "")[:1]
        if unit in ("", "c") and val == 17:
            has = True
        elif unit == "f" and not 62.5 <= val <= 62.7:
            return False
        elif unit == "k" and not 290 <= val <= 290.2:
            return False
        elif unit == "c" and val != 17:
            return False
    return has


def g_followup(p: dict) -> tuple[bool, str]:
    if p["calls"]:
        return False, f"unexpected call {[c['name'] for c in p['calls']]}"
    ok = mentions_17c(p["content"] or "")
    return ok, "" if ok else "answer does not use the tool result (17 °C)"


def g_chain(p: dict) -> tuple[bool, str]:
    c, why = _exactly_one(p, "send_message")
    if c is None:
        return False, why
    body = c["args"].get("body")
    ok = c["args"].get("recipient") == "ops" and isinstance(body, str) and mentions_17c(body)
    return ok, "" if ok else f"args {c['args']}"


def g_required(p: dict) -> tuple[bool, str]:
    return (bool(p["calls"]), "" if p["calls"] else "no call despite tool_choice=required")


def g_none(p: dict) -> tuple[bool, str]:
    if p["calls"]:
        return False, "call despite tool_choice=none"
    return bool((p["content"] or "").strip()), "" if (p["content"] or "").strip() else "empty content"


def g_named(p: dict) -> tuple[bool, str]:
    c, why = _exactly_one(p, "get_time")
    if c is None:
        return False, why
    ok = c["args"].get("timezone") == "Asia/Tokyo"
    return ok, "" if ok else f"args {c['args']}"


def build_cases(long_ctx_tokens: int, gateway_tool_choice_none: bool = False) -> list[dict]:
    long_text = (FILLER * (long_ctx_tokens * 4 // len(FILLER) + 1))[: long_ctx_tokens * 4]
    w = [GET_WEATHER]
    cases = [
        {"id": "single_call", "blocking": True, "tools": w, "messages": _user("What's the weather in Stockholm right now, in celsius?"), "grade": g_single},
        {"id": "no_call_needed", "blocking": True, "tools": ALL_TOOLS, "messages": _user("What is the capital of France? Answer in one word."), "grade": g_no_call},
        {"id": "selection_distractors", "blocking": True, "tools": ALL_TOOLS, "messages": _user("Find business-class flights from ARN to JFK on 2027-01-15 for 2 passengers."), "grade": g_selection},
        {"id": "nested_args", "blocking": True, "tools": ALL_TOOLS, "messages": _user("Create a high priority ticket titled 'Inkling tool calls' with labels gpu and inkling, assigned to Ada Lovelace (ops@example.com)."), "grade": g_nested},
        {"id": "special_chars", "blocking": True, "tools": ALL_TOOLS, "messages": _user(f"Send a message to recipient 'ops' whose body is exactly these two lines, verbatim:\n{SPECIAL_LINE1}\n{SPECIAL_LINE2}"), "grade": g_special},
        {"id": "answer_from_tool_result", "blocking": True, "tools": ALL_TOOLS, "messages": _prior_weather_turn("What's the weather in Paris?"), "grade": g_followup},
        {"id": "chain_after_result", "blocking": True, "tools": ALL_TOOLS, "messages": _prior_weather_turn("Check the weather in Paris, then send the temperature to recipient 'ops' with send_message."), "grade": g_chain},
        {"id": "tool_choice_required", "blocking": True, "tools": w, "tool_choice": "required", "messages": _user("Hello! How are you today?"), "grade": g_required},
        {"id": "tool_choice_none", "blocking": True, "tools": w, "tool_choice": "none", "messages": _user("What's the weather in Rome?"), "grade": g_none},
        {"id": "stream_single_call", "blocking": True, "tools": w, "stream": True, "messages": _user("What's the weather in Stockholm right now, in celsius?"), "grade": g_single},
        {"id": "long_context_call", "blocking": True, "tools": w, "messages": _user(long_text + "\n\nIgnore the report above. What's the weather in Stockholm right now, in celsius?"), "grade": g_single},
        {"id": "reasoning_high_call", "blocking": True, "tools": ALL_TOOLS, "reasoning_effort": "high", "messages": _user("Find business-class flights from ARN to JFK on 2027-01-15 for 2 passengers."), "grade": g_selection},
        {"id": "tool_choice_named", "blocking": False, "tools": [GET_WEATHER, GET_TIME], "tool_choice": {"type": "function", "function": {"name": "get_time"}}, "messages": _user("What time is it in Tokyo (timezone Asia/Tokyo)?"), "grade": g_named},
        {"id": "parallel_calls", "blocking": False, "tools": w, "parallel_tool_calls": True, "messages": _user("Get the current weather for both Oslo and Helsinki."), "grade": g_parallel},
    ]
    if gateway_tool_choice_none:
        # INFER-608, --gateway-tool-choice-none: the target stands in for a runtime behind the M5
        # gateway, which removes tools and tool_choice for "none" (llama.cpp still renders them).
        # The raw request becomes information about the runtime; the blocking case sends what the
        # gateway forwards. Only the release canary (a bare loopback runtime) uses this mode; a run
        # against the gateway itself keeps the unmodified request blocking.
        i = next(n for n, c in enumerate(cases) if c["id"] == "tool_choice_none")
        cases[i] = {**cases[i], "blocking": False}
        cases.insert(i + 1, {"id": "tool_choice_none_gateway", "blocking": True, "tools": [],
                             "messages": _user("What's the weather in Rome?"), "grade": g_none})
    return cases


# --------------------------------------------------------------------------------------------
# Agentic tasks: simulated workspace; nothing the model writes is executed
# --------------------------------------------------------------------------------------------


def ws_path(raw: Any) -> str | None:
    """Accept only a flat file name, optionally with one leading './'. Everything else is refused."""
    if not isinstance(raw, str):
        return None
    p = raw[2:] if raw.startswith("./") else raw
    if not p or "/" in p or "\\" in p or p in (".", "..") or p.startswith("."):
        return None
    return p


class Workspace:
    def __init__(self, files: dict[str, str], check: Callable[[dict[str, str]], tuple[bool, str]]):
        self.files = dict(files)
        self.check = check
        self.test_runs = 0
        self.writes = 0
        # True only when run_tests passed after the most recent write (or with no writes at all).
        self.tested_green = False

    def call(self, name: str, args: dict) -> str:
        if name == "list_files":
            return json.dumps(sorted(self.files))
        if name == "read_file":
            path = ws_path(args.get("path"))
            if path is None:
                return "ERROR: invalid path (flat file names only)"
            return self.files[path] if path in self.files else f"ERROR: no such file: {path}"
        if name == "write_file":
            path = ws_path(args.get("path"))
            if path is None:
                return "ERROR: invalid path (flat file names only)"
            self.files[path] = str(args.get("content", ""))
            self.writes += 1
            self.tested_green = False
            return f"wrote {len(self.files[path])} bytes to {path}"
        if name == "run_tests":
            self.test_runs += 1
            ok, detail = self.check(self.files)
            self.tested_green = ok
            return "PASSED: all tests passed" if ok else f"FAILED: {detail}"
        return f"ERROR: unknown tool {name}"


def _parse_py(src: str, fname: str) -> tuple[ast.Module | None, str]:
    """Parse and compile (never execute) the UTF-8 bytes a Python loader would read."""
    try:
        tree = ast.parse(src.encode("utf-8", "surrogatepass"))
        compile(tree, fname or "<string>", "exec")
        return tree, ""
    except (SyntaxError, ValueError, UnicodeError, RecursionError, MemoryError) as e:
        return None, f"{fname}: {type(e).__name__} {getattr(e, 'lineno', '') or ''}".rstrip()


def _unalias_loader(tree: ast.Module) -> tuple[ast.Module | None, str]:
    """Rewrite the two supported alias forms to their canonical spelling, but only when the program
    uses the alias it bound:
      import loader as X           + X.load_data(...)  ->  import loader + loader.load_data(...)
      from loader import load_data as Y + Y(...)       ->  from loader import load_data + load_data(...)
    A reference to the unaliased name in an aliased program is an unbound name: reject it."""
    renames: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.asname == "__debug__":
                    return None, "cannot bind alias '__debug__'"
                if a.name == "loader" and a.asname == "loader":
                    a.asname = None  # `import loader as loader` is the plain import
                elif a.name == "loader" and a.asname:
                    renames[a.asname] = "loader"
                    a.asname = None
        elif isinstance(node, ast.ImportFrom) and node.module == "loader":
            for a in node.names:
                if a.asname == "__debug__":
                    return None, "cannot bind alias '__debug__'"
                if a.name == "load_data" and a.asname == "load_data":
                    a.asname = None
                elif a.name == "load_data" and a.asname:
                    renames[a.asname] = "load_data"
                    a.asname = None
    if not renames:
        return tree, ""
    names = [n for n in ast.walk(tree) if isinstance(n, ast.Name)]
    for canonical in set(renames.values()):
        if any(n.id == canonical for n in names):
            return None, f"uses unbound name {canonical!r} next to an alias"
    for n in names:
        if n.id in renames:
            n.id = renames[n.id]
    return tree, ""


def _strip_docstrings(tree: ast.AST) -> ast.AST:
    for node in ast.walk(tree):
        body = getattr(node, "body", None)
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and body:
            first = body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                node.body = body[1:] or [ast.Pass()]
    return tree


def _canon(src: str) -> str | None:
    """Structure of a module, ignoring comments, formatting and docstrings. None if unparsable."""
    tree, _ = _parse_py(src, "")
    return None if tree is None else ast.dump(_strip_docstrings(tree), include_attributes=False)


def _matches(src: str, fname: str, accepted: list[str]) -> tuple[bool, str]:
    tree, err = _parse_py(src, fname)
    if tree is None:
        return False, err
    try:
        tree = _strip_docstrings(tree)
        if fname == "main.py":
            tree, err = _unalias_loader(tree)
            if tree is None:
                return False, f"{fname}: {err}"
        got = ast.dump(tree, include_attributes=False)
    except RecursionError:
        return False, f"{fname}: too deeply nested"
    return (True, "") if got in {_canon(a) for a in accepted} else (False, f"{fname}: not an accepted fix")


# The simulated tests compare the whole module structure with the accepted fixes, so a later
# rebinding (`add = None`), a changed helper call, an extra statement or commented-out code fails.
# Nothing the model writes is executed.
_MUL = "\n\ndef mul(a, b):\n    return a * b\n"
ADD_ACCEPTED = ["def add(a, b):\n    return a + b\n" + _MUL, "def add(a, b):\n    return b + a\n" + _MUL]
LOADER_ACCEPTED = [
    "def helper(x):\n    return x.strip()\n\n\ndef load_data(path):\n    with open(path) as fh:\n        return [helper(line) for line in fh]\n",
]
MAIN_ACCEPTED = [
    "from loader import load_data\n\n\nif __name__ == '__main__':\n    print(load_data('data.txt'))\n",
    "import loader\n\n\nif __name__ == '__main__':\n    print(loader.load_data('data.txt'))\n",
]


def _unchanged(files: dict[str, str], original: dict[str, str], editable: set[str]) -> tuple[bool, str]:
    """Only the files the task is about may change; no file may be added or removed."""
    if set(files) != set(original):
        return False, f"workspace files changed: {sorted(set(files) ^ set(original))}"
    for f, text in original.items():
        if f not in editable and files[f] != text:
            return False, f"{f} must not be modified"
    return True, ""


def _check_add(files: dict[str, str]) -> tuple[bool, str]:
    ok, why = _unchanged(files, ADD_FIXTURE, {"calc.py"})
    if not ok:
        return False, why
    ok, why = _matches(files.get("calc.py", ""), "calc.py", ADD_ACCEPTED)
    return (True, "") if ok else (False, f"test_add/test_mul failed ({why})")


def _check_config(files: dict[str, str]) -> tuple[bool, str]:
    try:
        cfg = strict_json(files.get("config.json", ""))
    except (json.JSONDecodeError, ValueError, RecursionError):
        return False, "config.json is not valid JSON"
    if not isinstance(cfg, dict):
        return False, "config.json is not an object"
    ok, why = _unchanged(files, CONFIG_FIXTURE, {"config.json"})
    if not ok:
        return False, why
    want = {"model": "inkling-2-mini", "max_tokens": 1024, "temperature": 0.2, "stream": False}
    bad = {k: cfg.get(k) for k, v in want.items() if cfg.get(k) != v or type(cfg.get(k)) is not type(v)}
    if bad:
        return False, f"unexpected values {bad}"
    if set(cfg) != set(want):
        return False, f"unexpected keys {sorted(set(cfg) - set(want))}"
    return True, ""


def _check_rename(files: dict[str, str]) -> tuple[bool, str]:
    ok, why = _unchanged(files, RENAME_FIXTURE, {"loader.py", "main.py"})
    if not ok:
        return False, why
    for fname, accepted in (("loader.py", LOADER_ACCEPTED), ("main.py", MAIN_ACCEPTED)):
        ok, why = _matches(files.get(fname, ""), fname, accepted)
        if not ok:
            return False, why
    return True, ""


ADD_FIXTURE = {
    "calc.py": "def add(a, b):\n    return a - b\n\n\ndef mul(a, b):\n    return a * b\n",
    "test_calc.py": "from calc import add, mul\n\n\ndef test_add():\n    assert add(2, 3) == 5\n\n\ndef test_mul():\n    assert mul(2, 3) == 6\n",
}
CONFIG_FIXTURE = {
    "config.json": '{\n  "model": "inkling-2-mini",\n  "max_tokens": 256,\n  "stream": false\n}\n',
    "README.md": "Settings live in config.json. Tests validate the expected configuration.\n",
}
RENAME_FIXTURE = {
    "loader.py": "def helper(x):\n    return x.strip()\n\n\ndef fetch_data(path):\n    with open(path) as fh:\n        return [helper(line) for line in fh]\n",
    "main.py": "from loader import fetch_data\n\n\nif __name__ == '__main__':\n    print(fetch_data('data.txt'))\n",
}

AGENT_SYSTEM = (
    "You are a careful coding agent working in a small workspace. Use the tools to inspect and "
    "change files. Always run the tests after your last change and before you finish. When the "
    "tests pass, reply with a short summary and no tool call."
)


def build_agent_tasks() -> list[dict]:
    return [
        {
            "id": "agent_fix_bug",
            "prompt": "The test suite fails. Find and fix the bug.",
            "files": ADD_FIXTURE,
            "check": _check_add,
        },
        {
            "id": "agent_edit_config",
            "prompt": "In config.json, set max_tokens to 1024 and add temperature 0.2. Keep every other setting unchanged.",
            "files": CONFIG_FIXTURE,
            "check": _check_config,
        },
        {
            "id": "agent_rename_across_files",
            "prompt": "Rename the function fetch_data to load_data everywhere in the workspace, then make sure the tests pass.",
            "files": RENAME_FIXTURE,
            "check": _check_rename,
        },
    ]


# --------------------------------------------------------------------------------------------
# Transport
# --------------------------------------------------------------------------------------------


class HttpRejected(Exception):
    """The endpoint answered with an HTTP error or redirect status (redirects are never followed).
    `body` is None when the error body was not received completely, so it cannot waive a case."""

    def __init__(self, status: int, body: str | None = None):
        super().__init__(f"HTTP {status}")
        self.status = status
        self.body = body


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: urllib would replay the POST, Authorization header included, to
    whatever origin the Location names. A redirect becomes HttpRejected -> INCOMPLETE."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401
        raise urllib.error.HTTPError(req.full_url, code, "redirect refused", headers, fp)


USER_AGENT = "gille-toolcall-agentic-gate/2.0"


def _is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _https_proxy_from_env() -> str | None:
    """Resolve HTTPS proxy from env with urllib/curl precedence (lowercase https_proxy wins,
    and an explicit empty https_proxy='' clears HTTPS_PROXY). Fail closed unless the proxy URL
    uses http://: Python stdlib urllib.request.ProxyHandler only supports HTTP CONNECT and
    silently downgrades https:// or non-HTTP proxy schemes to plaintext TCP CONNECT."""
    for name in ("https_proxy", "HTTPS_PROXY"):
        if name in os.environ:
            value = os.environ[name].strip()
            if not value:
                return None
            parsed = urllib.parse.urlparse(value)
            if parsed.scheme.lower() != "http" or not parsed.hostname:
                raise ValueError(
                    "unsupported HTTPS_PROXY/https_proxy URL: Python urllib only supports http:// CONNECT proxies"
                )
            _ = parsed.port
            return value
    return None


def _build_opener_for_url(url: str) -> urllib.request.OpenerDirector:
    """Keep http:// and loopback requests direct (ProxyHandler({})) so local LAN/loopback traffic
    never routes through an inherited proxy. For non-loopback https://, honor
    https_proxy/HTTPS_PROXY (http:// CONNECT proxies only) via an explicit {"https": ...} proxy
    map so proxied sandboxes can reach the public HTTPS gateway, while always preserving
    _NoRedirect so bearer tokens are never forwarded across redirects (INFER-787)."""
    parsed = urllib.parse.urlparse(url)
    scheme = parsed.scheme.lower()
    host = parsed.hostname or ""
    proxy = _https_proxy_from_env() if (scheme == "https" and host and not _is_loopback(host)) else None
    proxies = {"https": proxy} if proxy else {}
    return urllib.request.build_opener(urllib.request.ProxyHandler(proxies), _NoRedirect)


MAX_ERROR_BODY = 65536


def _read_error_body(e: urllib.error.HTTPError) -> str | None:
    """The whole error body, or None when it is missing, oversized or verifiably short: a prefix of
    a message must not be read as a complete "not supported" answer. A cut chunked body raises
    IncompleteRead; a Content-Length body is checked against its declared length."""
    if not e.fp:
        return None
    raw = b""
    try:
        while True:
            part = e.read(MAX_ERROR_BODY)
            if not part:
                break
            raw += part
            if len(raw) > MAX_ERROR_BODY:
                return None
    except Exception:  # noqa: BLE001 - the status alone is still recorded
        return None
    declared = e.headers.get("Content-Length") if e.headers else None
    if declared is not None and (not declared.strip().isdigit() or int(declared) != len(raw)):
        return None
    return raw.decode("utf-8", "replace")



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
            "temperature": self.temperature,
            "seed": self.seed,
            "max_tokens": self.max_tokens,
            "stream": stream,
        }
        if tools:
            payload["tools"] = tools  # an empty list is omitted, as the gateway forwards it (INFER-608)
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice
        if parallel_tool_calls is not None:
            payload["parallel_tool_calls"] = parallel_tool_calls
        effort = reasoning_effort or self.reasoning_effort
        if effort:
            payload["reasoning_effort"] = effort
        req = urllib.request.Request(self.url, data=json.dumps(payload, allow_nan=False).encode(), method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("User-Agent", USER_AGENT)
        if self.api_key:
            req.add_header("Authorization", f"Bearer {self.api_key}")
        t0 = time.time()
        try:
            resp_cm = _build_opener_for_url(self.url).open(req, timeout=self.timeout)
        except urllib.error.HTTPError as e:
            raise HttpRejected(e.code, _read_error_body(e)) from None
        with resp_cm as resp:
            if stream:
                if resp.headers.get_content_type() != "text/event-stream":
                    raise ValueError(f"stream Content-Type {resp.headers.get_content_type()!r}, not text/event-stream")
                # read() raises IncompleteRead when the body is shorter than Content-Length or a
                # chunked body is cut, so HTTP completion is verified as well as SSE completion.
                chunks, done = parse_sse(resp.read())
                body = reassemble_stream(chunks, done=done)  # validates every chunk, incl. usage/model types
                usage = next((c["usage"] for c in chunks if c.get("usage") is not None), None)
                models = [c["model"] for c in chunks if "model" in c]
                if len(set(models)) > 1:
                    raise ValueError("stream model identity inconsistent")
                reported = models[0] if models else None
            else:
                body = strict_json(resp.read().decode("utf-8"))
                check_envelope(body)
                usage = body.get("usage")
                reported = body.get("model")
        check_usage(usage)
        usage = usage or {}
        meta = {
            "wallMs": int((time.time() - t0) * 1000),
            "promptTokens": usage.get("prompt_tokens"),
            "completionTokens": usage.get("completion_tokens"),
            "finishReason": extract_choice(body)[1],
            "reportedModel": reported,
        }
        return body, meta


# Anything that prevents a trustworthy measurement. Recorded as an error, which makes the run INCOMPLETE.
TRANSPORT_ERRORS = (
    HttpRejected,
    IncompleteStream,
    urllib.error.URLError,
    http.client.HTTPException,  # IncompleteRead, RemoteDisconnected, BadStatusLine
    TimeoutError,
    OSError,
    json.JSONDecodeError,
    UnicodeDecodeError,
    ValueError,
    RecursionError,
)

_KEY_RE = re.compile(r"^[\x21-\x7e]+$")
MIN_KEY_LEN = 8


def check_api_key(key: str) -> None:
    """Refuse a key that cannot be sent as a header, before any request: http.client would put the
    whole header value, key included, into its exception text."""
    if key and not _KEY_RE.fullmatch(key):
        raise SystemExit("API key from the environment contains whitespace or non-printable characters; refusing to send it")
    if key and len(key) < MIN_KEY_LEN:
        # A key this short could not be redacted from records without corrupting ordinary text.
        raise SystemExit(f"API key from the environment is shorter than {MIN_KEY_LEN} characters; refusing to use it")


_RECORD_KEYS = frozenset("""
gatewayToolChoiceNone
agenticSuccessRate agenticThreshold agenticTrials allowedModels args badFinish baseUrl blocking
blockingCasePassRate calls case completionTokens contentHead error finishReason gate gradeOk
informationalCasePassRate kind label leaks longContextTokens malformed manifest maxSteps maxTokens
medianAgentSteps model only passed perCase promptTokens reasoningEffort reasons reportedModel
reportedModels runId schemaErrors seed settings skipAgentic solved startedAt startedAtEpoch steps
temperature testRuns testedAfterLastChange timeout toolCalls trial trials unknownTools unsupported
verdict wallMs why finished transportErrors
""".split())


@functools.lru_cache(maxsize=1)
def _schema_keys() -> frozenset:
    """Member names the gate itself writes; summarize reads them, so redaction must not touch them."""
    ids = [c["id"] for c in build_cases(1, True)] + [t["id"] for t in build_agent_tasks()]
    return _RECORD_KEYS | frozenset(ids)


def redact_obj(value: Any, secret: str) -> Any:
    """Redact the key from every string value in a record, after grading. Object keys are redacted
    too, except the gate's own record schema keys, which must survive for summarize."""
    if not secret:
        return value
    if isinstance(value, str):
        return redact(value, secret)
    if isinstance(value, list):
        return [redact_obj(v, secret) for v in value]
    if isinstance(value, dict):
        return {redact(k, secret) if isinstance(k, str) and k not in _schema_keys() else k: redact_obj(v, secret)
                for k, v in value.items()}
    return value


def redact(text: str, secret: str) -> str:
    """Defence in depth; check_api_key already refuses keys that could end up in an exception."""
    for v in sorted({secret, repr(secret)[1:-1]}, key=len, reverse=True):
        if v:
            text = text.replace(v, "[REDACTED]")
    return text

# A request the endpoint explicitly refused as unsupported. On an informational case this is a
# capability measurement (the feature is missing), not a broken run. The status alone is not
# enough: the error body must name the feature, and must not be a context/size rejection.
UNSUPPORTED_STATUSES = {400, 422, 501}
# tool_choice_none is informational only with --gateway-tool-choice-none; blocking cases never
# reach this check.
_FEATURE = {"tool_choice_named": r"tool_choice", "parallel_calls": r"parallel_tool_calls", "tool_choice_none": r"tool_choice"}
_REJECT = r"(?:is\s+|are\s+)?(?:not\s+(?:yet\s+)?supported|unsupported|not\s+implemented)"
_AMBIGUOUS = re.compile(
    r"context|too\s+long|max(?:imum)?_?\s*tokens|auth|unauthori|forbidden|rate.?limit|quota|busy|overload|"
    r"missing|required\s+field|invalid\s+json|timeout|invalid[_-]api[_-]key|api[_-]key|"
    r"authentication[_-]error|permission[_-](?:error|denied)|insufficient[_-]quota|"
    r"rate[_-]limit[_-]exceeded|context[_-]length[_-]exceeded|model[_-]not[_-]found|"
    r"overloaded[_-]error|service[_-]unavailable"
)
_AMBIGUOUS_CODES = frozenset({
    "invalid_api_key", "authentication_error", "unauthorized", "permission_error", "permission_denied",
    "insufficient_quota", "rate_limit_exceeded", "context_length_exceeded", "model_not_found",
    "overloaded_error", "service_unavailable",
})
_QUALIFIER = r"(?:\s+(?:of\s+type\s+\w+|type\s+\w+|value\s+\S+|parameter|field|option|mode|=\s*\S+|\"[^\"]*\"|'[^']*'|`[^`]*`))*"


def _string_values(v: Any) -> list[str]:
    if isinstance(v, str):
        return [v]
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return [str(v)]
    if isinstance(v, list):
        return [s for x in v for s in _string_values(x)]
    if isinstance(v, dict):
        return [s for x in v.values() for s in _string_values(x)]
    return []


def unsupported_feature(case_id: str, status: int, body: str | None) -> bool:
    """True only for an error message that says the feature itself is unsupported, e.g.
    "tool_choice of type function is not supported" or "unsupported parameter: tool_choice".
    A message that merely lists the feature among other fields does not count."""
    feat = _FEATURE.get(case_id)
    if feat is None or body is None or status not in UNSUPPORTED_STATUSES:
        return False
    try:
        err = strict_json(body).get("error")
        msg = err.get("message") if isinstance(err, dict) else err
        # Cause text is every string value of the error object, not its member names, so a
        # metadata key such as "request_context" does not count as a context error.
        values = _string_values(err)
        cause = " ".join(values)
    except (json.JSONDecodeError, ValueError, AttributeError, RecursionError):
        msg = cause = body
        values = [body]
    if any(v.strip().lower().replace("-", "_") in _AMBIGUOUS_CODES for v in values):
        return False
    if _AMBIGUOUS.search(cause.lower()):
        return False  # a context, auth, rate or quota error anywhere in the error takes precedence
    if not isinstance(msg, str):
        return False
    m = msg.strip().lower()
    q = r"[\"'`]?"
    return bool(
        re.search(rf"(?:^|[\s:,(]){q}{feat}{q}{_QUALIFIER}\s*:?\s*{_REJECT}\b", m)
        or re.search(rf"\b(?:unsupported|not\s+supported)\s*(?:parameter|field|option|value|keyword|argument)?s?\s*:?\s*{q}{feat}{q}(?:$|[\s.,;:)])", m)
    )


def _hygiene(p: dict) -> list[str]:
    out = []
    if p["malformed"]:
        out.append("malformed")
    if p["unknown"]:
        out.append("unknown tool")
    if p["schema"]:
        out.append("schema-invalid")
    if p["leaks"]:
        out.append("marker leak")
    if p["finish"]:
        out.append("bad finish")
    return out


def run_case(client: Client, case: dict) -> dict:
    try:
        body, meta = client.chat(
            case["messages"], case["tools"], tool_choice=case.get("tool_choice"), stream=case.get("stream", False),
            parallel_tool_calls=case.get("parallel_tool_calls"), reasoning_effort=case.get("reasoning_effort"),
        )
    except HttpRejected as e:
        if not case["blocking"] and unsupported_feature(case["id"], e.status, e.body):
            return {"error": None, "unsupported": True, "passed": False, "gradeOk": False, "why": f"unsupported: HTTP {e.status}"}
        return {"error": str(e), "passed": False}
    except TRANSPORT_ERRORS as e:
        return {"error": f"{type(e).__name__}: {e}"[:300], "passed": False}
    msg, finish = extract_choice(body)
    p = parse_calls(msg, case["tools"], finish)
    passed, why = case["grade"](p)
    hygiene = _hygiene(p)
    return {
        **meta,
        "error": None,
        "passed": bool(passed and not hygiene),
        "gradeOk": bool(passed),
        "why": why if not hygiene or not passed else f"hygiene: {', '.join(hygiene)}",
        "calls": [c["name"] for c in p["calls"]],
        "malformed": p["malformed"],
        "unknownTools": p["unknown"],
        "schemaErrors": p["schema"][:10],
        "leaks": p["leaks"],
        "badFinish": p["finish"],
        "contentHead": (p["content"] or "")[:200],
    }


def run_agent(client: Client, task: dict, max_steps: int) -> dict:
    ws = Workspace(task["files"], task["check"])
    messages: list[dict] = [{"role": "system", "content": AGENT_SYSTEM}, {"role": "user", "content": task["prompt"]}]
    agg: dict[str, list[str]] = {"malformed": [], "unknownTools": [], "schemaErrors": [], "leaks": [], "badFinish": []}
    steps = calls_total = 0
    error = None
    final_answer = None
    reported: set[Any] = set()
    for steps in range(1, max_steps + 1):
        try:
            body, meta = client.chat(messages, WS_TOOLS)
            reported.add(meta["reportedModel"])
        except TRANSPORT_ERRORS as e:
            error = f"{type(e).__name__}: {e}"[:300]
            break
        msg, finish = extract_choice(body)
        p = parse_calls(msg, WS_TOOLS, finish)
        agg["malformed"] += p["malformed"]
        agg["unknownTools"] += p["unknown"]
        agg["schemaErrors"] += p["schema"]
        agg["leaks"] += p["leaks"]
        agg["badFinish"] += p["finish"]
        if _hygiene(p):
            # A client cannot safely continue a turn it could not parse; the task fails here.
            break
        if not p["calls"]:
            final_answer = p["content"]
            break
        calls_total += len(p["calls"])
        # Echo exactly what the model sent (ids, names, argument strings); nothing is synthesized.
        assistant = {"role": "assistant", "content": p["content"], "tool_calls": msg["tool_calls"]}
        messages.append(assistant)
        for c in p["calls"]:
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": ws.call(c["name"], c["args"])})
    solved, detail = task["check"](ws.files)
    finished = bool(final_answer and final_answer.strip())
    hygiene_ok = not any(agg.values())
    reasons = []
    if not solved:
        reasons.append(detail)
    if not finished:
        reasons.append("no final non-blank answer")
    if not ws.tested_green or ws.test_runs == 0:
        reasons.append("run_tests did not pass after the last change")
    if not hygiene_ok:
        reasons.append("hygiene failure")
    return {
        "error": error,
        "solved": bool(solved),
        "finished": finished,
        "testedAfterLastChange": ws.tested_green and ws.test_runs > 0,
        "passed": bool(solved and finished and ws.tested_green and ws.test_runs > 0 and hygiene_ok and error is None),
        "steps": steps,
        "toolCalls": calls_total,
        "testRuns": ws.test_runs,
        "reportedModels": sorted(reported, key=str),
        "why": "; ".join(reasons),
        **{k: sorted(set(v))[:10] for k, v in agg.items()},
    }


def expected_manifest(case_ids: list[str], task_ids: list[str], trials: int) -> list[list[Any]]:
    return [[kind, cid, t] for t in range(trials) for kind, ids in (("case", case_ids), ("agent", task_ids)) for cid in ids]


# With --gateway-tool-choice-none, cases the gateway never forwards as sent (INFER-608). A leak,
# malformed call or bad finish there fails that row but is not a lane hygiene failure.
RAW_RUNTIME_ONLY_CASES = frozenset({"tool_choice_none"})


def gateway_mode(st: dict) -> bool:
    return st.get("gatewayToolChoiceNone") is True


def summarize_rows(rows: list[dict], agentic_threshold: float, partial: bool = False,
                   manifest: list[list[Any]] | None = None, allowed_models: list[str] | None = None,
                   gateway_tool_choice_none: bool = False) -> dict:
    case_rows = [r for r in rows if r.get("kind") == "case"]
    agent_rows = [r for r in rows if r.get("kind") == "agent"]
    reasons: list[str] = []
    per_case: dict[str, dict] = {}
    for r in case_rows:
        s = per_case.setdefault(r["case"], {"blocking": r["blocking"], "passed": 0, "trials": 0, "unsupported": 0})
        s["trials"] += 1
        s["passed"] += int(bool(r["passed"]))
        s["unsupported"] += int(bool(r.get("unsupported")))
    measured = case_rows + agent_rows
    errors = sum(1 for r in measured if r.get("error"))
    # In gateway mode the raw tool_choice none row keeps its defects for diagnosis (the row fails)
    # but they are not lane hygiene; transport errors there still count above.
    exempt = RAW_RUNTIME_ONLY_CASES if gateway_tool_choice_none else frozenset()
    hygiene = [r for r in measured if not (r.get("kind") == "case" and r.get("case") in exempt)]
    leaks = sum(1 for r in hygiene if r.get("leaks"))
    bad_calls = sum(1 for r in hygiene if r.get("malformed") or r.get("unknownTools") or r.get("schemaErrors"))
    bad_finish = sum(1 for r in hygiene if r.get("badFinish"))
    missing: list[str] = []
    if manifest is not None:
        keys = [(r.get("kind"), r.get("case"), r.get("trial")) for r in measured]
        expected = {(k, c, t) for k, c, t in manifest}
        have = set(keys)
        missing = [f"{k}:{c}:t{t}" for k, c, t in manifest if (k, c, t) not in have]
        extra = [k for k in keys if k not in expected]
        dups = len(keys) - len(set(keys))
        if missing:
            reasons.append(f"{len(missing)} expected measurements missing (e.g. {missing[0]})")
        if extra or dups:
            missing.append("unexpected or duplicate measurements")
            reasons.append(f"{len(extra)} unexpected and {dups} duplicate measurements")
    identity_bad: set[str] = set()
    if allowed_models is not None:
        for r in measured:
            seen = r.get("reportedModels", [r.get("reportedModel")]) if not r.get("error") and not r.get("unsupported") else []
            identity_bad.update(str(m) for m in seen if m not in allowed_models)
        if identity_bad:
            reasons.append(f"responses reported unexpected model identity {sorted(identity_bad)}")
    for cid, s in sorted(per_case.items()):
        if s["blocking"] and s["passed"] < s["trials"]:
            reasons.append(f"{cid}: {s['passed']}/{s['trials']}")
    if leaks:
        reasons.append(f"marker leaks in {leaks} responses")
    if bad_calls:
        reasons.append(f"malformed/unknown/schema-invalid calls in {bad_calls} responses")
    if bad_finish:
        reasons.append(f"truncated/filtered/missing finish_reason in {bad_finish} responses")
    agent_rate = (sum(1 for r in agent_rows if r["passed"]) / len(agent_rows)) if agent_rows else 0.0
    if agent_rows and agent_rate < agentic_threshold:
        reasons.append(f"agentic success {agent_rate:.3f} < {agentic_threshold:.3f}")
    if not case_rows or not agent_rows:
        reasons.append("missing conformance or agentic rows")
    if partial:
        reasons.append("partial run (--only/--skip-agentic) cannot qualify")
    if errors:
        reasons.append(f"{errors} transport/protocol errors")
    incomplete = errors or partial or missing or identity_bad or not case_rows or not agent_rows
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


def _incomplete(label: str, run_id: str, reason: str) -> dict:
    return {
        "label": label, "runId": run_id, "verdict": "INCOMPLETE", "reasons": [reason],
        "blockingCasePassRate": None, "informationalCasePassRate": None,
        "agenticSuccessRate": None, "medianAgentSteps": None,
    }


_HYGIENE_KEYS = ("malformed", "unknownTools", "schemaErrors", "leaks", "badFinish")


def check_settings(st: Any) -> dict:
    """Typed settings from a start row; raises ValueError when they cannot drive a recomputation."""
    if not isinstance(st, dict):
        raise ValueError("settings missing")
    thr, trials = st.get("agenticThreshold"), st.get("trials")
    if isinstance(thr, bool) or not isinstance(thr, (int, float)) or not math.isfinite(thr) or not 0 <= thr <= 1:
        raise ValueError("agenticThreshold invalid")
    if isinstance(trials, bool) or not isinstance(trials, int) or trials < 1:
        raise ValueError("trials invalid")
    models = st.get("allowedModels")
    if not isinstance(models, list) or not models or not all(isinstance(m, str) and m for m in models):
        raise ValueError("allowedModels invalid")
    only = st.get("only")
    if only is not None and not isinstance(only, str):
        raise ValueError("only invalid")
    if not isinstance(st.get("skipAgentic"), bool):
        raise ValueError("skipAgentic invalid")
    # Recorded only when set, so evidence from before the flag reads exactly as it did.
    if "gatewayToolChoiceNone" in st and st["gatewayToolChoiceNone"] is not True:
        raise ValueError("gatewayToolChoiceNone invalid")
    return st


MAX_TRIALS = 1000


def manifest_from_settings(st: dict) -> list[list[Any]]:
    """The expected measurements come from the gate's own definitions, not from the evidence file."""
    if st["trials"] > MAX_TRIALS:
        raise ValueError("trials implausibly large")
    case_ids = [c["id"] for c in build_cases(1, gateway_mode(st))]
    if st.get("only"):
        wanted = set(st["only"].split(","))
        case_ids = [c for c in case_ids if c in wanted]
    task_ids = [] if st["skipAgentic"] else [t["id"] for t in build_agent_tasks()]
    return expected_manifest(case_ids, task_ids, st["trials"])


NO_CALL_CASES = frozenset({"no_call_needed", "answer_from_tool_result", "tool_choice_none", "tool_choice_none_gateway"})


def _strict_eq(a: Any, b: Any) -> bool:
    """Type-strict structural equality so booleans never compare equal to ints (True != 1)."""
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_strict_eq(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_strict_eq(x, y) for x, y in zip(a, b))
    return a == b


def _str_list(v: Any) -> bool:
    return isinstance(v, list) and all(isinstance(x, str) for x in v)


def check_row(row: dict, start: dict | None = None, gateway_tool_choice_none: bool = False) -> None:
    """A measurement row must be internally consistent (and, given its start row, belong to the same
    experiment); raises ValueError otherwise."""
    if start is not None:
        for k in ("gate", "model", "baseUrl"):
            if row.get(k) != start.get(k):
                raise ValueError(f"row {k} differs from its start record")
    blocking = {c["id"]: c["blocking"] for c in build_cases(1, gateway_tool_choice_none)}
    kind, cid, trial = row.get("kind"), row.get("case"), row.get("trial")
    if isinstance(trial, bool) or not isinstance(trial, int) or trial < 0:
        raise ValueError("trial invalid")
    if not isinstance(row.get("passed"), bool):
        raise ValueError("passed is not a boolean")
    for k in _HYGIENE_KEYS:
        if not isinstance(row.get(k, []), list):
            raise ValueError(f"{k} is not a list")
    clean = not any(row.get(k) for k in _HYGIENE_KEYS) and not row.get("error")
    if kind == "case":
        if cid not in blocking or row.get("blocking") is not blocking[cid]:
            raise ValueError(f"case {cid!r} or its blocking flag does not match the gate definition")
        if "calls" in row and not _str_list(row["calls"]):
            raise ValueError(f"case {cid}: calls is not a list of strings")
        if row.get("unsupported") and (blocking[cid] or row["passed"] or row.get("error")):
            raise ValueError(f"case {cid}: unsupported is only valid on a failed informational case")
        if clean and row.get("finishReason") == "tool_calls" and not row.get("calls"):
            raise ValueError(f"case {cid}: finishReason='tool_calls' contradicts empty calls")
        if row["passed"]:
            if not (row.get("gradeOk") is True and clean):
                raise ValueError(f"case {cid} passed without a clean graded response")
            if row.get("finishReason") not in OK_FINISH:
                raise ValueError(f"case {cid} passed with finishReason {row.get('finishReason')!r}")
            if not isinstance(row.get("reportedModel"), str):
                raise ValueError(f"case {cid} passed without a reported model")
            if "calls" not in row or not _str_list(row["calls"]):
                raise ValueError(f"case {cid} passed without a valid calls list")
            if cid in NO_CALL_CASES and row["calls"]:
                raise ValueError(f"case {cid} passed with unexpected calls")
            if cid not in NO_CALL_CASES and not row["calls"]:
                raise ValueError(f"case {cid} passed with empty calls")
    elif kind == "agent":
        if cid not in {t["id"] for t in build_agent_tasks()} or row.get("blocking") is not True:
            raise ValueError(f"agent task {cid!r} does not match the gate definition")
        if row.get("unsupported"):
            raise ValueError(f"agent {cid}: unsupported is not valid on an agent row")
        tr = row.get("testRuns")
        tc = row.get("toolCalls")
        if tr is not None and (isinstance(tr, bool) or not isinstance(tr, int) or tr < 0):
            raise ValueError(f"agent {cid}: testRuns invalid")
        if tc is not None and (isinstance(tc, bool) or not isinstance(tc, int) or tc < 0):
            raise ValueError(f"agent {cid}: toolCalls invalid")
        if tr is not None and tc is not None and tc < tr:
            raise ValueError(f"agent {cid}: toolCalls ({tc}) < testRuns ({tr})")
        models = row.get("reportedModels")
        derived = bool(row.get("solved") is True and row.get("finished") is True
                       and row.get("testedAfterLastChange") is True and clean
                       and type(tr) is int and tr >= 1 and type(tc) is int and tc >= tr
                       and _str_list(models) and len(models) >= 1)
        if row["passed"] != derived:
            raise ValueError(f"agent {cid} passed flag contradicts its components")
    else:
        raise ValueError(f"unknown row kind {kind!r}")


def latest_runs(lines: list[str]) -> tuple[dict[str, dict], list[str]]:
    """Per label, the most recent run (by a finite start time), with its verdict RECOMPUTED from the
    run's own validated rows against the gate's own definitions. A run is accepted only as
    start -> expected measurements -> one terminal summary whose verdict equals the recomputed one.
    Anything else (interrupted, moved across its start or summary, inconsistent, unknown rows,
    ambiguous ordering) is INCOMPLETE. Reordering within a run is not detected. This is a
    consistency check on operator-held evidence, not tamper-proofing."""
    problems: list[str] = []
    runs: dict[tuple[str, str], dict] = {}
    for n, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            row = strict_json(line)
        except (json.JSONDecodeError, ValueError, RecursionError):
            problems.append(f"line {n}: corrupt JSON")
            continue
        if not isinstance(row, dict) or not isinstance(row.get("label"), str) or not isinstance(row.get("runId"), str):
            problems.append(f"line {n}: row without label/runId")
            continue
        r = runs.setdefault((row["label"], row["runId"]), {"starts": [], "rows": [], "summaries": [], "order_bad": []})
        kind = row.get("kind")
        if kind == "start":
            if r["rows"] or r["summaries"] or r["starts"]:
                r["order_bad"].append(f"line {n}: start is not the first record of its run")
            r["starts"].append(row)
        elif kind == "summary":
            if not r["starts"]:
                r["order_bad"].append(f"line {n}: summary before start")
            r["summaries"].append(row)
        else:
            if not r["starts"]:
                r["order_bad"].append(f"line {n}: measurement before start")
            if r["summaries"]:
                r["order_bad"].append(f"line {n}: measurement after summary")
            r["rows"].append(row)

    def started(r: dict) -> float | None:
        if len(r["starts"]) != 1:
            return None
        st = r["starts"][0].get("startedAtEpoch")
        if isinstance(st, bool) or not isinstance(st, (int, float)):
            return None
        try:
            v = float(st)
        except OverflowError:
            return None
        return v if math.isfinite(v) and 0 < v < 1e11 else None

    by_label: dict[str, list[tuple[str, dict]]] = {}
    for (label, run_id), r in runs.items():
        by_label.setdefault(label, []).append((run_id, r))
    latest: dict[str, dict] = {}
    for label, items in by_label.items():
        bad = [rid for rid, r in items if started(r) is None]
        if bad:
            latest[label] = _incomplete(label, bad[0], f"run {bad[0]} has no single valid start record; ordering unknown")
            continue
        items.sort(key=lambda it: started(it[1]))
        if len(items) > 1 and started(items[-1][1]) == started(items[-2][1]):
            latest[label] = _incomplete(label, items[-1][0], "two runs share a start time; ordering ambiguous")
            continue
        run_id, r = items[-1]
        if len(r["summaries"]) != 1:
            latest[label] = _incomplete(label, run_id, f"run {run_id} has {len(r['rows'])} rows and {len(r['summaries'])} summaries (interrupted or duplicated)")
            continue
        if r["order_bad"]:
            latest[label] = _incomplete(label, run_id, f"run {run_id}: {r['order_bad'][0]}")
            continue
        try:
            start, summary_row = r["starts"][0], r["summaries"][0]
            if start.get("gate") != GATE_VERSION:
                raise ValueError(f"unsupported gate version {start.get('gate')!r}")
            st = check_settings(start.get("settings"))
            if not _strict_eq(summary_row.get("settings"), st):
                raise ValueError("summary settings differ from the start record")
            for k in ("gate", "model", "baseUrl"):
                if summary_row.get(k) != start.get(k):
                    raise ValueError(f"summary {k} differs from the start record")
            recorded = start.get("manifest")
            if not isinstance(recorded, list) or len(recorded) != len(r["rows"]):
                raise ValueError("recorded manifest missing or not matching the number of measurements")
            manifest = manifest_from_settings(st)
            if not _strict_eq(recorded, manifest):
                raise ValueError("recorded manifest differs from the gate definition")
            for row in r["rows"]:
                check_row(row, start, gateway_mode(st))
            recomputed = summarize_rows(
                r["rows"], float(st["agenticThreshold"]), partial=bool(st.get("only") or st["skipAgentic"]),
                manifest=manifest, allowed_models=st["allowedModels"], gateway_tool_choice_none=gateway_mode(st),
            )
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError) as e:
            latest[label] = _incomplete(label, run_id, f"run {run_id} evidence invalid: {e}")
            continue
        summary = r["summaries"][0]
        diff = [k for k in ("verdict", "perCase", "blockingCasePassRate", "informationalCasePassRate", "agenticSuccessRate",
                            "agenticTrials", "medianAgentSteps", "transportErrors") if not _strict_eq(summary.get(k), recomputed.get(k))]
        if diff:
            latest[label] = _incomplete(
                label, run_id, f"summary says {summary.get('verdict')} but rows give {recomputed['verdict']} (differs: {', '.join(diff)})"
            )
            continue
        latest[label] = {**summary, **recomputed}
    return latest, problems


# --------------------------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------------------------


def _trials(s: str) -> int:
    v = _positive_int(s)
    if v > MAX_TRIALS:
        raise argparse.ArgumentTypeError(f"must be at most {MAX_TRIALS}")
    return v


def _positive_int(s: str) -> int:
    v = int(s)
    if v < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return v


def _unit_interval(s: str) -> float:
    v = float(s)
    if not math.isfinite(v) or not 0.0 <= v <= 1.0:
        raise argparse.ArgumentTypeError("must be a finite number in [0, 1]")
    return v


def _temperature(s: str) -> float:
    v = float(s)
    if not math.isfinite(v) or not 0.0 <= v <= 2.0:
        raise argparse.ArgumentTypeError("must be a finite number in [0, 2]")
    return v


def cmd_run(a: argparse.Namespace) -> int:
    api_key = os.environ.get(a.api_key_env, "")
    check_api_key(api_key)
    client = Client(a.base_url, a.model, api_key, a.timeout, a.temperature, a.seed, a.max_tokens, a.reasoning_effort)
    cases = build_cases(a.long_context_tokens, a.gateway_tool_choice_none)
    if a.only:
        wanted = set(a.only.split(","))
        unknown = wanted - {c["id"] for c in cases}
        if unknown:
            print(f"unknown case ids: {sorted(unknown)}", file=sys.stderr)
            return 2
        cases = [c for c in cases if c["id"] in wanted]
    tasks = [] if a.skip_agentic else build_agent_tasks()
    settings = {
        "trials": a.trials, "temperature": a.temperature, "seed": a.seed, "maxTokens": a.max_tokens,
        "reasoningEffort": a.reasoning_effort, "maxSteps": a.max_steps, "longContextTokens": a.long_context_tokens,
        "agenticThreshold": a.agentic_threshold, "timeout": a.timeout, "only": a.only or None,
        "skipAgentic": a.skip_agentic, "allowedModels": sorted({a.model, *a.model_alias}),
    }
    if a.gateway_tool_choice_none:
        settings["gatewayToolChoiceNone"] = True
    base = {"gate": GATE_VERSION, "runId": uuid.uuid4().hex, "label": a.label, "model": a.model, "baseUrl": a.base_url}
    manifest = expected_manifest([c["id"] for c in cases], [t["id"] for t in tasks], a.trials)
    rows: list[dict] = []
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "a") as fh:
        def emit(row: dict) -> None:
            rows.append(row)
            row = redact_obj(row, api_key)
            # ensure_ascii keeps every record on one physical line (U+2028, lone surrogates).
            fh.write(json.dumps({**base, **row}, ensure_ascii=True) + "\n")
            fh.flush()

        emit({"kind": "start", "settings": settings, "manifest": manifest, "startedAtEpoch": time.time(),
              "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        for trial in range(a.trials):
            for case in cases:
                res = run_case(client, case)
                emit({"kind": "case", "case": case["id"], "blocking": case["blocking"], "trial": trial, **res})
                print(redact(f"[{a.label}] {case['id']} t{trial} -> {'PASS' if res['passed'] else 'FAIL'} {res.get('why') or res.get('error') or ''}", api_key), flush=True)
            for task in tasks:
                res = run_agent(client, task, a.max_steps)
                emit({"kind": "agent", "case": task["id"], "blocking": True, "trial": trial, **res})
                print(redact(f"[{a.label}] {task['id']} t{trial} -> {'PASS' if res['passed'] else 'FAIL'} steps={res['steps']} {res.get('why') or res.get('error') or ''}", api_key), flush=True)
        measured = [r for r in rows if r.get("kind") in ("case", "agent")]
        summary = summarize_rows(measured, a.agentic_threshold, partial=bool(a.only or a.skip_agentic), manifest=manifest,
                                 allowed_models=settings["allowedModels"], gateway_tool_choice_none=a.gateway_tool_choice_none)
        fh.write(json.dumps(redact_obj({**base, "kind": "summary", "settings": settings, **summary}, api_key), ensure_ascii=True) + "\n")
    print(json.dumps(redact_obj(summary, api_key), indent=2))
    return 0 if summary["verdict"] == "QUALIFIED" else 2


def cmd_summarize(a: argparse.Namespace) -> int:
    lines: list[str] = []
    bad_bytes: list[str] = []
    for path in a.files:
        with open(path, "rb") as fh:
            for n, raw in enumerate(fh.read().split(b"\n"), 1):  # physical JSONL lines only
                try:
                    lines.append(raw.decode("utf-8"))
                except UnicodeDecodeError:
                    bad_bytes.append(f"{path} line {n}: invalid UTF-8")
                    lines.append("")
    latest, problems = latest_runs(lines)
    problems = bad_bytes + problems
    for p in problems:
        print(f"WARNING: {p}")
    if not latest:
        print("no runs found")
        return 1
    print(f"{'label':32} {'verdict':14} {'blocking':>8} {'info':>6} {'agentic':>8} {'steps':>6}")
    for label, s in sorted(latest.items()):
        print(f"{label:32} {s['verdict']:14} {str(s.get('blockingCasePassRate')):>8} {str(s.get('informationalCasePassRate')):>6} "
              f"{str(s.get('agenticSuccessRate')):>8} {str(s.get('medianAgentSteps')):>6}")
        for r in s.get("reasons", []):
            print(f"    - {r}")
    # Exit 0 only when every label's latest run is QUALIFIED and the evidence files are clean.
    return 0 if not problems and all(s["verdict"] == "QUALIFIED" for s in latest.values()) else 2


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--base-url", required=True)
    r.add_argument("--model", required=True)
    r.add_argument("--label", required=True, help="arm label recorded on every row, e.g. inkling-pin-29b52d39")
    r.add_argument("--out", required=True)
    r.add_argument("--trials", type=_trials, default=3)
    r.add_argument("--temperature", type=_temperature, default=0.0)
    r.add_argument("--seed", type=int, default=20261203)
    r.add_argument("--max-tokens", type=_positive_int, default=4096)
    r.add_argument("--reasoning-effort", default=None, help="default effort for every request (case overrides win)")
    r.add_argument("--max-steps", type=_positive_int, default=12)
    r.add_argument("--long-context-tokens", type=_positive_int, default=8000)
    r.add_argument("--agentic-threshold", type=_unit_interval, default=0.8)
    r.add_argument("--timeout", type=_positive_int, default=600)
    r.add_argument("--api-key-env", default="M5_GATE_API_KEY")
    r.add_argument("--model-alias", action="append", default=[],
                   help="another model id the endpoint may report for --model (repeatable); any other reported id makes the run INCOMPLETE")
    r.add_argument("--only", default="", help="comma-separated conformance case ids (partial run, never QUALIFIED)")
    r.add_argument("--skip-agentic", action="store_true", help="partial run, never QUALIFIED")
    r.add_argument("--gateway-tool-choice-none", action="store_true",
                   help="target is a bare runtime standing in for one behind the M5 gateway (release canary): "
                        "raw tool_choice none is informational, tool_choice_none_gateway blocks (INFER-608)")
    r.set_defaults(func=cmd_run)
    s = sub.add_parser("summarize", help="latest run per label; exit 0 only if every one is QUALIFIED")
    s.add_argument("files", nargs="+")
    s.set_defaults(func=cmd_summarize)
    a = ap.parse_args(argv)
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
