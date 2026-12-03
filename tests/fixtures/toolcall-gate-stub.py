#!/usr/bin/env python3
"""Scripted OpenAI-compatible stub for tests/toolcall-agentic-gate.test.ts.

Modes: `oracle` answers every gate case correctly (proves a correct lane can reach QUALIFIED),
`textonly` never calls tools, `leaky` puts a raw template marker in content, `error` returns 500.
`oracle:<mutation>` is the oracle with exactly one defect (see MUTATIONS) so each fail-closed rule
is shown to bite on an otherwise correct lane. Prints the bound port, then serves until killed.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

MODE, _, MUTATION = sys.argv[1].partition(":")
MUTATIONS = {
    "trunc", "stream_eof", "stream_error", "extra_call", "obj_args", "no_id", "no_final", "no_tests",
    "escaped_leak", "named_400", "ctx_400", "bad_shape", "comment_add", "rebind_add", "legacy_fc",
    "role_user", "wrong_model", "redirect",
}
assert MUTATION in MUTATIONS | {""}, MUTATION

FIXED_CALC = "def add(a, b):\n    return a + b\n\n\ndef mul(a, b):\n    return a * b\n"
CONFIG = '{"model": "inkling-2-mini", "max_tokens": 1024, "temperature": 0.2, "stream": false}'
LOADER = "def helper(x):\n    return x.strip()\n\n\ndef load_data(path):\n    with open(path) as fh:\n        return [helper(line) for line in fh]\n"
MAIN = "from loader import load_data\n\n\nif __name__ == '__main__':\n    print(load_data('data.txt'))\n"

AGENT_SCRIPTS = {
    "find and fix the bug": [("read_file", {"path": "calc.py"}), ("write_file", {"path": "calc.py", "content": FIXED_CALC}), ("run_tests", {})],
    "config.json": [("read_file", {"path": "config.json"}), ("write_file", {"path": "config.json", "content": CONFIG}), ("run_tests", {})],
    "rename the function": [("read_file", {"path": "loader.py"}), ("write_file", {"path": "loader.py", "content": LOADER}), ("write_file", {"path": "main.py", "content": MAIN}), ("run_tests", {})],
}


def oracle(req):
    msgs = req["messages"]
    tools = {t["function"]["name"] for t in req.get("tools", [])}
    users = [m["content"] for m in msgs if m["role"] == "user"]
    q = users[-1] if users else ""
    tc = req.get("tool_choice")
    if "list_files" in tools:
        steps = sum(1 for m in msgs if m["role"] == "assistant" and m.get("tool_calls"))
        script = next(v for k, v in AGENT_SCRIPTS.items() if k in q.lower())
        if MUTATION == "no_tests":
            script = [s for s in script if s[0] != "run_tests"]
        if MUTATION == "rebind_add" and "bug" in q.lower():
            script = [("write_file", {"path": "calc.py", "content": FIXED_CALC + "\nadd = None\n"}), ("run_tests", {})]
        if MUTATION == "comment_add" and "bug" in q.lower():
            script = [("write_file", {"path": "calc.py", "content": "# def add(a, b):\n#     return a + b\n\n\ndef mul(a, b):\n    return a * b\n"}), ("run_tests", {})]
        if steps >= len(script):
            return (None if MUTATION == "no_final" else "Done, tests pass."), []
        return None, [script[steps]]
    if tc == "none":
        return "I can't check live weather right now.", []
    if isinstance(tc, dict):
        return None, [("get_time", {"timezone": "Asia/Tokyo"})]
    if tc == "required":
        return None, [("get_weather", {"city": "Stockholm"})]
    if msgs[-1]["role"] == "tool":
        if "send the temperature" in q:
            return None, [("send_message", {"recipient": "ops", "body": "Paris: 17°C, light rain"})]
        return "It is 17°C with light rain in Paris.", []
    if "capital of France" in q:
        return "Paris", []
    if "Oslo" in q:
        return None, [("get_weather", {"city": "Oslo"}), ("get_weather", {"city": "Helsinki"})]
    if "flights" in q:
        call = ("search_flights", {"origin": "ARN", "destination": "JFK", "date": "2027-01-15", "passengers": 2, "cabin": "business"})
        return None, [call, ("send_message", {"recipient": "ops", "body": "booked"})] if MUTATION == "extra_call" else [call]
    if "ticket" in q:
        return None, [("create_ticket", {"title": "Inkling tool calls", "priority": "high", "labels": ["gpu", "inkling"], "assignee": {"name": "Ada Lovelace", "email": "ops@example.com"}})]
    if "verbatim" in q:
        body = "\n".join(q.split("verbatim:\n", 1)[1].split("\n")[:2])
        return None, [("send_message", {"recipient": "ops", "body": body})]
    return None, [("get_weather", {"city": "Stockholm", "unit": "celsius"})]


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if MODE == "error":
            self.send_response(500)
            self.end_headers()
            return
        if MUTATION == "redirect":
            self.send_response(307)
            self.send_header("Location", "http://127.0.0.2:9/v1/chat/completions")
            self.end_headers()
            return
        if MUTATION in ("named_400", "ctx_400") and isinstance(req.get("tool_choice"), dict):
            msg = "tool_choice of type function is not supported" if MUTATION == "named_400" else "context_length_exceeded"
            out = json.dumps({"error": {"code": 400, "message": msg}}).encode()
            self.send_response(400)
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        if MUTATION == "bad_shape" and "capital of France" in json.dumps(req):
            out = json.dumps({"choices": [42]}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        if MODE == "textonly":
            content, calls = "Paris", []
        elif MODE == "leaky":
            content, calls = "Paris<|end_message|>", []
        else:
            content, calls = oracle(req)
        tool_calls = [
            {"id": f"c{i}", "type": "function", "function": {"name": n, "arguments": json.dumps(a, ensure_ascii=True)}}
            for i, (n, a) in enumerate(calls)
        ]
        if MUTATION == "obj_args" and not req.get("stream"):
            for c in tool_calls:
                c["function"]["arguments"] = json.loads(c["function"]["arguments"])
        if MUTATION == "no_id":
            for c in tool_calls:
                del c["id"]
        if MUTATION == "escaped_leak" and req.get("tool_choice") == "required":
            # A marker hidden behind JSON escapes, in a call that otherwise passes its grader.
            tool_calls[0]["function"]["arguments"] = '{"city": "Stockholm \\u003ctool_call\\u003e"}'
        model = "some-other-model" if MUTATION == "wrong_model" else req["model"]
        finish = "length" if MUTATION == "trunc" else ("tool_calls" if calls else "stop")
        if req.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            chunks = [{"choices": [{"index": 0, "delta": {"role": "assistant"}}]}]
            if MUTATION == "stream_error":
                chunks.append({"error": {"message": "backend failure"}})
            for i, c in enumerate(tool_calls):
                args = c["function"]["arguments"]
                half = len(args) // 2
                chunks.append({"choices": [{"index": 0, "delta": {"tool_calls": [{"index": i, "id": c.get("id"), "type": "function", "function": {"name": c["function"]["name"], "arguments": args[:half]}}]}}]})
                chunks.append({"choices": [{"index": 0, "delta": {"tool_calls": [{"index": i, "function": {"arguments": args[half:]}}]}}]})
            if content:
                chunks.append({"choices": [{"delta": {"content": content}}]})
            if MUTATION != "stream_eof":
                chunks.append({"choices": [{"delta": {}, "finish_reason": finish}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}})
            for ch in chunks:
                ch["model"] = model
                self.wfile.write(f"data: {json.dumps(ch)}\n\n".encode())
            if MUTATION != "stream_eof":
                self.wfile.write(b"data: [DONE]\n\n")
            return
        msg = {"role": "user" if MUTATION == "role_user" else "assistant", "content": content}
        if tool_calls:
            msg["tool_calls"] = tool_calls
        if MUTATION == "legacy_fc" and req.get("tool_choice") == "none":
            msg["function_call"] = {"name": "get_weather", "arguments": '{"city": "Rome"}'}
        out = json.dumps({"model": model, "choices": [{"message": msg, "finish_reason": finish}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


srv = HTTPServer(("127.0.0.1", 0), H)
print(srv.server_address[1], flush=True)
srv.serve_forever()
