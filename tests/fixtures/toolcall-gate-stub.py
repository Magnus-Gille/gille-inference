#!/usr/bin/env python3
"""Scripted OpenAI-compatible stub for tests/toolcall-agentic-gate.test.ts.

Modes: `oracle` answers every gate case correctly (proves a correct lane can reach QUALIFIED),
`textonly` never calls tools, `leaky` puts a raw template marker in content, `error` returns 500.
Prints the bound port on stdout, then serves until killed.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

MODE = sys.argv[1]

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
        return ("Done, tests pass.", []) if steps >= len(script) else (None, [script[steps]])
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
        return None, [("search_flights", {"origin": "ARN", "destination": "JFK", "date": "2027-01-15", "passengers": 2, "cabin": "business"})]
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
        if MODE == "textonly":
            content, calls = "Paris", []
        elif MODE == "leaky":
            content, calls = "Paris<|end_message|>", []
        else:
            content, calls = oracle(req)
        tool_calls = [
            {"id": f"c{i}", "type": "function", "function": {"name": n, "arguments": json.dumps(a, ensure_ascii=False)}}
            for i, (n, a) in enumerate(calls)
        ]
        if req.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            chunks = []
            for i, c in enumerate(tool_calls):
                args = c["function"]["arguments"]
                half = len(args) // 2
                chunks.append({"choices": [{"delta": {"tool_calls": [{"index": i, "id": c["id"], "function": {"name": c["function"]["name"], "arguments": args[:half]}}]}}]})
                chunks.append({"choices": [{"delta": {"tool_calls": [{"index": i, "function": {"arguments": args[half:]}}]}}]})
            if content:
                chunks.append({"choices": [{"delta": {"content": content}}]})
            chunks.append({"choices": [{"delta": {}, "finish_reason": "tool_calls" if calls else "stop"}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}})
            for ch in chunks:
                self.wfile.write(f"data: {json.dumps(ch)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            return
        msg = {"role": "assistant", "content": content}
        if tool_calls:
            msg["tool_calls"] = tool_calls
        out = json.dumps({"choices": [{"message": msg, "finish_reason": "tool_calls" if calls else "stop"}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


srv = HTTPServer(("127.0.0.1", 0), H)
print(srv.server_address[1], flush=True)
srv.serve_forever()
