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
    "role_user", "wrong_model", "redirect", "after_finish", "event_error", "sparse_index", "choice1",
    "nan_usage", "marker_id", "break_test", "temp_f", "alias_import", "fieldlist_400",
    "short_body", "joined_done", "empty_trailer", "bool_index", "dup_keys", "temp_f2", "ctx_code_400",
    "reflect_key", "from_alias", "done_no_blank", "trunc_named_400", "json_stream_ct", "ctx_struct_400",
    "meta_named_400", "bom_stream", "self_alias", "none_leak", "gateway_none_call", "none_400", "none_leak_len",
}
REDIRECT_HITS = 0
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
        if MUTATION == "break_test" and "bug" in q.lower():
            script = [script[1], ("write_file", {"path": "test_calc.py", "content": "def broken(:\n"}), ("run_tests", {})]
        if MUTATION == "from_alias" and "rename" in q.lower():
            alias_main = "from loader import load_data as read\n\n\nif __name__ == '__main__':\n    print(read('data.txt'))\n"
            script = [script[1], ("write_file", {"path": "main.py", "content": alias_main}), ("run_tests", {})]
        if MUTATION == "self_alias" and "rename" in q.lower():
            self_main = "from loader import load_data as load_data\n\n\nif __name__ == '__main__':\n    print(load_data('data.txt'))\n"
            script = [script[1], ("write_file", {"path": "main.py", "content": self_main}), ("run_tests", {})]
        if MUTATION == "alias_import" and "rename" in q.lower():
            alias_main = "import loader as lib\n\n\nif __name__ == '__main__':\n    print(lib.load_data('data.txt'))\n"
            script = [script[1], ("write_file", {"path": "main.py", "content": alias_main}), ("run_tests", {})]
        if steps >= len(script):
            return (None if MUTATION == "no_final" else "Done, tests pass."), []
        return None, [script[steps]]
    if not tools and MUTATION != "gateway_none_call":
        # INFER-608: what the gateway forwards for tool_choice "none" (no tools, no tool_choice).
        return "I can't check live weather right now.", []
    if tc == "none":
        if MUTATION in ("none_leak", "none_leak_len"):
            return '[TOOL_CALLS]get_weather[ARGS]{"city": "Rome"}', []
        if MUTATION == "reflect_key":
            return "I can't check live weather right now. SENTINEL-PRINTABLE-KEY-42", []
        return "I can't check live weather right now.", []
    if isinstance(tc, dict):
        return None, [("get_time", {"timezone": "Asia/Tokyo"})]
    if tc == "required":
        return None, [("get_weather", {"city": "Stockholm"})]
    if msgs[-1]["role"] == "tool":
        if "send the temperature" in q:
            return None, [("send_message", {"recipient": "ops", "body": {"temp_f": "Paris: 17°F, light rain", "temp_f2": "Paris: It is 17.0F"}.get(MUTATION, "Paris: 17°C, light rain")})]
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

    def do_GET(self):
        global REDIRECT_HITS
        if self.path.startswith("/landing"):
            REDIRECT_HITS += 1
        # /hits reports how many requests (any method) reached the redirect target.
        out = json.dumps({"redirectHits": REDIRECT_HITS}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_POST(self):
        global REDIRECT_HITS
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.startswith("/landing"):
            REDIRECT_HITS += 1
            self.send_response(500)
            self.end_headers()
            return
        if MODE == "error":
            self.send_response(500)
            self.end_headers()
            return
        if MUTATION == "redirect":
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{self.server.server_address[1]}/landing")
            self.end_headers()
            return
        if MUTATION == "none_400" and req.get("tool_choice") == "none":
            out = json.dumps({"error": {"code": 400, "message": "tool_choice value none is not supported"}}).encode()
            self.send_response(400)
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        if MUTATION in ("named_400", "ctx_400", "fieldlist_400", "ctx_code_400", "trunc_named_400", "ctx_struct_400",
                        "meta_named_400") and isinstance(req.get("tool_choice"), dict):
            named = "tool_choice of type function is not supported"
            err = {
                # A structured context code outranks a message that names the feature.
                "ctx_struct_400": {"code": "context_length_exceeded", "message": named},
                # A metadata member name is not a cause.
                "meta_named_400": {"code": 400, "message": named, "request_context": "r-1"},
            }.get(MUTATION)
            msg = {
                "ctx_code_400": "Context length exceeded. Unsupported parameter: tool_choice.",
                "named_400": "tool_choice of type function is not supported",
                "ctx_400": "context_length_exceeded",
                "fieldlist_400": "request missing model (fields: messages, tools, tool_choice) - unsupported request",
                "trunc_named_400": named,
            }.get(MUTATION)
            out = json.dumps({"error": err or {"code": 400, "message": msg}}).encode()
            self.send_response(400)
            # trunc_named_400 declares more bytes than it sends: a prefix must not waive the case.
            self.send_header("Content-Length", str(len(out) + (7 if MUTATION == "trunc_named_400" else 0)))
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
        if MUTATION == "dup_keys" and req.get("tool_choice") == "required":
            tool_calls[0]["function"]["arguments"] = '{"city": 0, "city": "Stockholm"}'
        if MUTATION == "marker_id":
            for c in tool_calls:
                c["id"] = c["id"] + "<|im_end|>"
        if MUTATION == "escaped_leak" and req.get("tool_choice") == "required":
            # A marker hidden behind JSON escapes, in a call that otherwise passes its grader.
            tool_calls[0]["function"]["arguments"] = '{"city": "Stockholm \\u003ctool_call\\u003e"}'
        model = "some-other-model" if MUTATION == "wrong_model" else req["model"]
        finish = "length" if MUTATION == "trunc" else ("tool_calls" if calls else "stop")
        if MUTATION == "none_leak_len" and req.get("tool_choice") == "none":
            finish = "length"  # raw markup that runs into max_tokens
        if req.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json" if MUTATION == "json_stream_ct" else "text/event-stream; charset=utf-8")
            chunks = [{"choices": [{"index": 0, "delta": {"role": "assistant"}}]}]
            if MUTATION == "stream_error":
                chunks.append({"error": {"message": "backend failure"}})
            if MUTATION == "sparse_index":
                for c in tool_calls:
                    c["_index"] = 5
            for i, c in enumerate(tool_calls):
                args = c["function"]["arguments"]
                half = len(args) // 2
                idx = c.get("_index", i)
                chunks.append({"choices": [{"index": 0, "delta": {"tool_calls": [{"index": idx, "id": c.get("id"), "type": "function", "function": {"name": c["function"]["name"], "arguments": args[:half]}}]}}]})
                chunks.append({"choices": [{"index": 0, "delta": {"tool_calls": [{"index": idx, "function": {"arguments": args[half:]}}]}}]})
            if content:
                chunks.append({"choices": [{"delta": {"content": content}}]})
            if MUTATION == "after_finish" and len(chunks) > 2:
                # Move the terminal finish before the call deltas.
                chunks.insert(1, {"choices": [{"delta": {}, "finish_reason": finish}]})
            elif MUTATION != "stream_eof":
                chunks.append({"choices": [{"delta": {}, "finish_reason": finish}]})
            if MUTATION != "stream_eof":
                chunks.append({"choices": [], "usage": {"prompt_tokens": 1, "completion_tokens": 1}})
            if MUTATION == "empty_trailer":
                chunks.insert(len(chunks) - 1, {})
            if MUTATION == "bool_index":
                for ch in chunks:
                    for c in ch.get("choices", []):
                        c["index"] = False
            payload = b""
            for ch in chunks:
                ch["model"] = model
                if MUTATION == "event_error" and "usage" in ch:
                    payload += b'event: error\ndata: {"message": "backend failed"}\n\n'
                sep = "\n" if MUTATION == "joined_done" and "usage" in ch else "\n\n"
                payload += f"data: {json.dumps(ch)}{sep}".encode()
            if MUTATION == "done_no_blank":
                payload += b"data: [DONE]\n"  # never terminated by a blank line
            elif MUTATION != "stream_eof":
                payload += b"data: [DONE]\n\n"
            if MUTATION == "bom_stream":
                payload = "\ufeff".encode() + payload
            if MUTATION == "short_body":
                self.send_header("Content-Length", str(len(payload) + 5))
            self.end_headers()
            self.wfile.write(payload)
            return
        msg = {"role": "user" if MUTATION == "role_user" else "assistant", "content": content}
        if tool_calls:
            msg["tool_calls"] = tool_calls
        if MUTATION == "legacy_fc" and req.get("tool_choice") == "none":
            msg["function_call"] = {"name": "get_weather", "arguments": '{"city": "Rome"}'}
        choice = {"message": msg, "finish_reason": finish}
        if MUTATION == "choice1":
            choice["index"] = 1
        out = json.dumps({"model": model, "choices": [choice], "usage": {"prompt_tokens": 1, "completion_tokens": 1}}).encode()
        if MUTATION == "nan_usage":
            out = out.replace(b'"prompt_tokens": 1', b'"prompt_tokens": NaN')
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


srv = HTTPServer(("127.0.0.1", 0), H)
print(srv.server_address[1], flush=True)
srv.serve_forever()
