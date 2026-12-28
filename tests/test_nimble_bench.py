"""The Nimble comparison driver against two small stand-ins for the adapters (INFER-731)."""

import hashlib
import json
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Answers with a fixed probability and counts tokens like a prompt that lists every question.
ADAPTER = '''
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
YES, FAIL_AT = %s, %s
def answer(q):
    if q["type"] == "noul": return {"type": "noul", "noul": YES}
    keys = list(q["criteria"]) if q["type"] == "choice" else [str(i) for i in range(len(q["criteria"]))]
    return {"type": q["type"], "probabilities": {k: YES if i == 0 else (1 - YES) / (len(keys) - 1) for i, k in enumerate(keys)}}
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def reply(self, code, value):
        body = json.dumps(value).encode(); self.send_response(code)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self): self.reply(200, {})
    def do_POST(self):
        value = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if FAIL_AT and len(value["questions"]) == FAIL_AT and len(value["state"]) > 20000: return self.reply(503, {})
        count = len(value["questions"]); each = len(value["state"]) // 3 + 40 * count
        if each > 8192: return self.reply(400, {})
        self.reply(200, {"answers": {k: answer(q) for k, q in value["questions"].items()}, "usage": {"input_tokens": each * count}})
HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), Handler).serve_forever()
'''


@unittest.skipUnless(sys.platform == "linux", "reads /proc/meminfo")
class NimbleBenchTest(unittest.TestCase):
    def run_bench(self, root, old=ADAPTER % ("0.9", 0), new=ADAPTER % ("0.8", 0), sha256=None, python=sys.executable, commit="7b923e6", port=18739):
        (root / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/nimble-bench.py", root / "scripts")
        shutil.copytree(ROOT / "benchmarks/decision-sv", root / "benchmarks/decision-sv")
        (root / "scripts/systemone-native-server.py").write_text(old)
        (root / "scripts/systemone-nimble-llama.py").write_text(new)
        (root / "model.gguf").write_bytes(b"weights")
        server = self.script(root / "llama-server", f"echo 'version: 1.2.0 (commit {commit})'")
        result = subprocess.run([sys.executable, root / "scripts/nimble-bench.py", "--runtime-python", python, "--checkpoint", root,
                                 "--gguf", root / "model.gguf", "--gguf-sha256", sha256 or hashlib.sha256(b"weights").hexdigest(),
                                 "--llama-server", server, "--out", root / "out", "--calls", "1", "--port", str(port)],
                                capture_output=True, text=True, timeout=60)
        path = root / "out/summary.json"
        return result, json.loads(path.read_text()) if path.exists() else None

    def script(self, path, text):
        path.write_text(f"#!/bin/sh\n{text}\n")
        path.chmod(0o755)
        return path

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_measures_both_adapters_and_compares_their_answers(self):
        result, summary = self.run_bench(self.root)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(list(summary["arms"]), ["pytorch", "llama.cpp"])
        self.assertEqual(len(summary["arms"]["llama.cpp"]["speed"]), 15)
        self.assertEqual((summary["comparison"]["answers"], summary["comparison"]["same_top"]), (210, 210))
        self.assertAlmostEqual(summary["comparison"]["max_difference"], 0.1)
        self.assertEqual(len((self.root / "out/llama.cpp.jsonl").read_text().splitlines()), 210)

    def test_stops_a_server_behind_a_wrapper_before_the_next_adapter(self):
        wrapper = self.script(self.root / "python", f'"{sys.executable}" "$@"\nexit $?')
        result, summary = self.run_bench(self.root, python=wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertAlmostEqual(summary["comparison"]["max_difference"], 0.1)

    def test_one_failing_adapter_does_not_stop_the_other(self):
        result, summary = self.run_bench(self.root, old="raise SystemExit(3)")
        self.assertEqual(result.returncode, 1)
        self.assertIn("stopped with code 3", summary["arms"]["pytorch"]["error"])
        self.assertEqual(len(summary["arms"]["llama.cpp"]["speed"]), 15)

    def test_one_failing_call_costs_one_cell(self):
        result, summary = self.run_bench(self.root, old=ADAPTER % ("0.9", 16))
        self.assertEqual(result.returncode, 1)
        cells = summary["arms"]["pytorch"]["speed"]
        self.assertEqual([(cell["target_tokens"], cell["questions"]) for cell in cells if "error" in cell], [(7500, 16)])
        self.assertEqual(summary["comparison"]["answers"], 210)

    def test_refuses_wrong_inputs_before_it_starts_anything(self):
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", 0))
            busy.listen()
            result, summary = self.run_bench(self.root, sha256="0" * 64, commit="1234567", port=busy.getsockname()[1])
        self.assertIsNone(summary)
        for message in ("not the approved file", "not the pinned commit", "is in use"):
            self.assertIn(message, result.stderr)
        self.assertFalse((self.root / "out").exists())


if __name__ == "__main__":
    unittest.main()
