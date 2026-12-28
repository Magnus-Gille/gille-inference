#!/usr/bin/env python3
"""Deterministic OpenAI-compatible stub for tests/release-canary-suite.test.ts.

argv: <port-file> <mode>. Binds an ephemeral loopback port and writes it to <port-file>.
Modes: good, reversed_image, constant_image, no_reasoning, stream_error, no_done, tiny_prompt,
json_float, external_html, relative_script, data_url_html, spaced_word, trailing_dots, extra_digit,
no_timings, no_reasoning_fields, blank_reasoning, huge_body, endless_stream, partial_draft,
srcset_mixed, srcset_data, srcset_encoded, slow_headers, late_done, off_missing, bool_timings,
long_line, wrong_model, no_model, js_data, flat_reasoning_off, flat_reasoning_high, contradicted_image,
svg_namespace, cr_lines, crlf_lines, strict_effort (rejects reasoning_effort "off"), effort_low_only (thinks on "off", answers on "low" with max_tokens >= 512), floor_prompt (prompt_tokens >= 168), slow_image (appends each POST to <port-file>.posts), thinking_budget (empty content, reasoning only, finish_reason length, unless max_tokens >= 512). loom_crossed (loom_030, but every parallel answer starts with the first code seen), loom_caching (reuses a repeated prompt even when asked not to), loom_thinking (loom_030, but reasons when asked to and reuses a reasoned turn only when the reasoning comes back), loom_fixed_seed (ignores the seed), loom_garbled (sampled answers are wrong). Mode "proxy" just records any request it receives to <port-file>.hits.
"""
import base64
import http.server
import json
import re
import sys
import time
import zlib

MODE = sys.argv[2]
LOOM = MODE.startswith("loom_") and MODE != "loom_buffered"
CODES = []
PROMPTS = set()


def png_left_is_red(data_url: str) -> bool:
    raw = base64.b64decode(data_url.split(",", 1)[1])
    idat = raw[raw.index(b"IDAT") + 4:]
    pixels = zlib.decompressobj().decompress(idat)
    return pixels[1:4] == bytes([255, 0, 0])


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_json(self, obj):
        data = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if MODE == "proxy":
            with open(sys.argv[1] + ".hits", "a") as fh:
                fh.write(self.path + "\n")
            self.send_response(502)
            self.end_headers()
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        content = body["messages"][-1]["content"]
        text = content if isinstance(content, str) else json.dumps(content)
        prompt_tokens = max(1, len(text) // 4)
        if MODE == "refused":
            data = b'{"error":{"message":"text service is stopping"}}'
            self.send_response(503)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if MODE == "tiny_prompt":
            prompt_tokens = 12
        if MODE == "floor_prompt":
            prompt_tokens = max(168, prompt_tokens)
        effort = body.get("reasoning_effort")
        kwargs = body.get("chat_template_kwargs") or {}
        if "enable_thinking" in kwargs:
            effort = "high" if kwargs["enable_thinking"] else "off"
        if MODE == "strict_effort" and body.get("reasoning_effort") == "off":
            self.send_response(400)
            self.end_headers()
            return
        reasoning = ""
        if MODE == "slow_headers":
            time.sleep(5)
        if MODE == "slow_image" and "image_url" in text:
            with open(sys.argv[1] + ".posts", "a") as fh:
                fh.write("image\n")
            time.sleep(1.5)
        if MODE == "huge_body" and not body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            try:
                self.wfile.write(b'{"choices": [{"message": {"content": "')
                for _ in range(64):
                    self.wfile.write(b"x" * 65536)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return
        self.model = {"wrong_model": "fallback-model", "no_model": None}.get(MODE, body.get("model"))
        if body.get("stream"):
            code = re.search(r"KEY-[0-9A-F]{8}", json.dumps(body["messages"]))
            if code:
                CODES.append(code.group(0))
            cached = 0
            if (body.get("cache_prompt") or MODE == "loom_caching") and body["messages"][0]["content"] in PROMPTS:
                cached = 1000
            PROMPTS.add(body["messages"][0]["content"])
            self.thinks = MODE == "loom_thinking" and (body.get("chat_template_kwargs") or {}).get("enable_thinking") is True
            if self.thinks and len(body["messages"]) > 1 and body["messages"][1].get("reasoning_content") != "Hm. ":
                cached = 0
            return self.stream(prompt_tokens, (CODES[0] if MODE == "loom_crossed" else CODES[-1]) if code else "", cached)
        greedy = body.get("temperature") == 0 or body.get("top_k") == 1
        if "17 * 23" in text:
            answer = "391..." if MODE == "trailing_dots" else "17" if MODE == "loom_garbled" and not greedy else "391"
        elif "three sentences" in text:
            answer = "greedy" if greedy else "sampled" if MODE == "loom_fixed_seed" else f"sampled {body['seed']}"
        elif "random colour" in text:
            answer = "blue"
        elif "huvudstad" in text:
            answer = "Stock holm" if MODE == "spaced_word" else "Stockholm"
        elif "JSON object" in text:
            answer = '{"name": "Ada", "year": 1815.0}' if MODE == "json_float" else '{"name": "Ada", "year": 1815}'
        elif "train" in text:
            answer = "12:25"
            if effort == "high" and MODE != "no_reasoning":
                reasoning = "9:47 plus 2:38 is 12:25."
            if effort == "high" and MODE == "blank_reasoning":
                reasoning = "   \n "
        elif "image_url" in text:
            url = content[0]["image_url"]["url"]
            left_red = png_left_is_red(url)
            if MODE == "constant_image":
                left_red = True
            if MODE == "reversed_image":
                left_red = not left_red
            answer = "left: red, right: blue" if left_red else "left: blue, right: red"
            if MODE == "contradicted_image" and not left_red:
                answer = "It is not left: blue, right: red. The reverse is correct."
        elif "secret code" in text:
            answer = re.search(r"ORCHID-\d+", text).group(0) + ("7" if MODE == "extra_digit" else "")
        elif "Christmas" in text:
            ext = {
                "external_html": '<link rel="stylesheet" href="x.css">',
                "relative_script": '<script src="tree.js"></script><img src="star.png">',
                "data_url_html": "<style>body{background:url(\"data:image/png;base64,AAAA\")}</style>",
                "srcset_mixed": '<img srcset="data:image/png;base64,AA,BB 1x, star.png 2x">',
                "svg_namespace": '<link rel="icon" href="data:,"><svg xmlns="http://www.w3.org/2000/svg"></svg>',
                "js_data": "<script>const c=document.querySelector('canvas').getContext('2d');"
                           "const data = c.getImageData(0, 0, 1, 1); let src = data;</script>",
                "srcset_encoded": '<img srcset="data:image/png;base64,AA 1x&#44; star.png 2x">',
                "srcset_data": '<img srcset="data:image/png;base64,AA,BB 1x, data:image/png;base64,CC 2x">',
            }.get(MODE, "")
            answer = f"```html\n<!doctype html><html>{ext}<canvas></canvas></html>\n```"
        else:
            answer = "ok"
        finish = "stop"
        if MODE == "thinking_budget" and effort != "high" and body.get("max_tokens", 0) < 512:
            # The template thinks by default and the small budget runs out inside the thinking.
            answer, reasoning, finish = "", "Let me look through the archive text for the code first", "length"
        if MODE == "effort_low_only" and effort != "high":
            if body.get("reasoning_effort") != "low" or body.get("max_tokens", 0) < 512:
                answer, reasoning, finish = "", "Thinking about the question", "length"
        message = {"content": answer, "reasoning_content": reasoning}
        if MODE == "no_reasoning_fields" or (MODE == "off_missing" and effort == "off"):
            del message["reasoning_content"]
        usage = {"prompt_tokens": prompt_tokens, "completion_tokens": 5}
        if MODE == "flat_reasoning_off":
            usage["reasoning_tokens"] = 11  # reasoning happened although the text field is empty
        if MODE == "flat_reasoning_high" and effort == "high":
            del message["reasoning_content"]
            usage["reasoning_tokens"] = 11
        self.send_json({
            **({"model": self.model} if self.model else {}),
            "choices": [{"message": message, "finish_reason": finish}],
            "usage": usage,
            "timings": {"prompt_per_second": 1000.0},
        })

    def stream(self, prompt_tokens, code="", cached=0):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        real_write = self.wfile.write

        def write(data: bytes):
            # cr_lines: every line ends in CR alone; crlf_lines: in CRLF (both are valid SSE).
            if MODE == "cr_lines":
                data = data.replace(b"\n", b"\r")
            elif MODE == "crlf_lines":
                data = data.replace(b"\n", b"\r\n")
            return real_write(data)

        if MODE == "endless_stream":
            try:
                while True:
                    write(f"data: {json.dumps({'choices': [{'delta': {'content': 'x'}}]})}\n\n".encode())
                    self.wfile.flush()
                    time.sleep(0.05)
            except (BrokenPipeError, ConnectionResetError):
                return
        words = ["Once", " upon", " a", " time"]
        if LOOM:
            words = [code, *words * 20][not code:]
        if self.thinks:
            write(b'data: {"choices": [{"delta": {"reasoning_content": "Hm. "}}]}\n\n')
        for word in words:
            if LOOM:
                time.sleep(0.005)
            write(f"data: {json.dumps({'choices': [{'delta': {'content': word}}]})}\n\n".encode())
            self.wfile.flush()
            if MODE == "stream_error":
                write(b'data: {"error": {"message": "slot died"}}\n\n')
                return
        if self.thinks:
            write(b'data: {"choices": [{"delta": {}, "finish_reason": "stop"}]}\n\n')
        tail = {**({"model": self.model} if self.model else {}), "choices": [], "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 4},
                "timings": {"predicted_per_second": 42.0, "prompt_per_second": 900.0, "draft_n": 10, "draft_n_accepted": 7}}
        if MODE in ("no_timings", "loom_buffered") or LOOM:
            del tail["timings"]
        if LOOM or MODE == "loom_buffered":  # loom-serve 0.3.0: usage only, never timings
            tail["usage"].update(completion_tokens=101, prompt_tokens_details={"cached_tokens": cached})
        if MODE == "partial_draft":
            del tail["timings"]["draft_n_accepted"]
        if MODE == "bool_timings":
            tail["timings"]["predicted_per_second"] = True
        if MODE == "long_line":
            tail["pad"] = "x" * 3000
        if MODE == "late_done":
            write(f"data: {json.dumps(tail)}\n\n".encode())
            self.wfile.flush()
            time.sleep(3)
            write(b"data: [DONE]\n\n")
            return
        write(f"data: {json.dumps(tail)}\n\n".encode())
        if MODE != "no_done":
            write(b"data: [DONE]\n\n")


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as fh:
    fh.write(str(server.server_address[1]))
server.serve_forever()
