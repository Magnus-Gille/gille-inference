"""The Nimble comparison driver against two small stand-ins for the adapters (INFER-731)."""

import hashlib
import importlib.util
import json
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
_SPEC = importlib.util.spec_from_file_location("nimble_bench", ROOT / "scripts/nimble-bench.py")
bench = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(bench)

# Answers with a fixed probability and counts tokens like a prompt that lists every question.
ADAPTER = '''
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
YES, FAIL_AT = %s, %s
SHARED = "--shared" in sys.argv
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
        if "--model" in sys.argv and value["model"] != sys.argv[sys.argv.index("--model") + 1]: return self.reply(400, {})
        if FAIL_AT and len(value["questions"]) == FAIL_AT and len(value["state"]) > 20000: return self.reply(503, {})
        count = len(value["questions"]); each = len(value["state"]) // 3 + 40 * count
        if each > 8192: return self.reply(400, {})
        self.reply(200, {"answers": {k: answer(q) for k, q in value["questions"].items()}, "usage": {"input_tokens": each if SHARED else each * count}})
HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), Handler).serve_forever()
'''


@unittest.skipUnless(sys.platform == "linux", "reads /proc/meminfo")
class NimbleBenchTest(unittest.TestCase):
    def run_bench(self, root, old=ADAPTER % ("0.9", 0), new=ADAPTER % ("0.8", 0), sha256=None, python=sys.executable, commit="7b923e6", port=18739, extra=()):
        (root / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/nimble-bench.py", root / "scripts")
        shutil.copytree(ROOT / "benchmarks/decision-sv", root / "benchmarks/decision-sv")
        (root / "scripts/systemone-native-server.py").write_text(old)
        (root / "scripts/systemone-nimble-llama.py").write_text(new)
        (root / "model.gguf").write_bytes(b"weights")
        server = self.script(root / "llama-server", f"echo 'version: 1.2.0 (commit {commit})'")
        result = subprocess.run([sys.executable, root / "scripts/nimble-bench.py", "--runtime-python", python, "--checkpoint", root,
                                 "--gguf", root / "model.gguf", "--gguf-sha256", sha256 or hashlib.sha256(b"weights").hexdigest(),
                                 "--llama-server", server, "--out", root / "out", "--calls", "1", "--port", str(port), *extra],
                                capture_output=True, text=True, timeout=60)
        path = root / "out/summary.json"
        return result, json.loads(path.read_text()) if path.exists() else None

    def reset(self):
        shutil.rmtree(self.root / "scripts")
        shutil.rmtree(self.root / "benchmarks")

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
        self.assertEqual((summary["comparisons"]["llama.cpp"]["answers"], summary["comparisons"]["llama.cpp"]["same_top"]), (210, 210))
        self.assertAlmostEqual(summary["comparisons"]["llama.cpp"]["max_difference"], 0.1)
        self.assertEqual(len((self.root / "out/llama.cpp.jsonl").read_text().splitlines()), 210)

    def test_a_third_server_is_compared_with_the_first_chosen_one(self):
        server = self.root / "third.py"
        server.write_text(ADAPTER % ("0.6", 0))
        extra = ("--extra-arm", f"loom={sys.executable} {server} --shared --port {{port}}", "--arms", "llama.cpp,loom")
        result, summary = self.run_bench(self.root, extra=extra)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((summary["reference"], list(summary["arms"]), list(summary["comparisons"])), ("llama.cpp", ["llama.cpp", "loom"], ["loom"]))
        self.assertAlmostEqual(summary["comparisons"]["loom"]["max_difference"], 0.2)
        # The third server counts tokens in its own way and still gets the same texts.
        lengths = [[cell["state_characters"] for cell in arm["speed"]] for arm in summary["arms"].values()]
        self.assertEqual(lengths[0], lengths[1])
        self.assertIn("--shared", summary["arms"]["loom"]["command"])
        self.assertIn('"runtime": "loom"', (self.root / "out/loom.jsonl").read_text())

    def test_another_model_gets_its_own_name_in_the_request(self):
        server = self.root / "third.py"
        server.write_text(ADAPTER % ("0.6", 0))
        extra = ("--extra-arm", f"other={sys.executable} {server} --model other-8b --port {{port}}", "--arm-model", "other=other-8b",
                 "--arms", "llama.cpp,other")
        result, summary = self.run_bench(self.root, extra=extra)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([arm["model"] for arm in summary["arms"].values()], [bench.MODEL, "other-8b"])
        self.assertIn('"model": "other-8b"', (self.root / "out/other.jsonl").read_text())

    def test_refuses_an_unknown_adapter_and_a_missing_program(self):
        result, _ = self.run_bench(self.root, extra=("--arms", "pytorch,loom"))
        self.assertIn("--arms must name", result.stderr)
        self.reset()
        result, _ = self.run_bench(self.root, extra=("--arm-model", "llama.cpp=other-8b"))
        self.assertIn("--arm-model must name", result.stderr)
        for extra, message in (("loom=/gone --port {port}", "not an absolute path to a program"), ("loom=/bin/true", "with {port} in it"),
                               ("pytorch=/bin/true {port}", "a new name")):
            self.reset()
            result, summary = self.run_bench(self.root, extra=("--extra-arm", extra))
            self.assertIn(message, result.stderr)
            self.assertIsNone(summary)

    def test_stops_a_server_behind_a_wrapper_before_the_next_adapter(self):
        wrapper = self.script(self.root / "python", f'"{sys.executable}" "$@"\nexit $?')
        result, summary = self.run_bench(self.root, python=wrapper)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertAlmostEqual(summary["comparisons"]["llama.cpp"]["max_difference"], 0.1)

    def test_one_failing_adapter_does_not_stop_the_other(self):
        result, summary = self.run_bench(self.root, old="raise SystemExit(3)")
        self.assertEqual(result.returncode, 1)
        self.assertIn("stopped with code 3", summary["arms"]["pytorch"]["error"])
        self.assertEqual(len(summary["arms"]["llama.cpp"]["speed"]), 15)
        self.assertEqual((summary["reference"], summary["comparisons"]), ("llama.cpp", {}))

    def test_one_failing_call_costs_one_cell(self):
        result, summary = self.run_bench(self.root, old=ADAPTER % ("0.9", 16))
        self.assertEqual(result.returncode, 1)
        cells = summary["arms"]["pytorch"]["speed"]
        self.assertEqual([(cell["target_tokens"], cell["questions"]) for cell in cells if "error" in cell], [(7500, 16)])
        self.assertEqual(summary["comparisons"]["llama.cpp"]["answers"], 210)

    def test_check_needs_a_complete_offline_environment(self):
        packages = self.root / "packages"
        base = self.root / "base"
        for name in ("torch", "transformers", "peft", "huggingface_hub", "inference", "serving_schema"):
            (packages / name).mkdir(parents=True)
            (packages / name / "__init__.py").write_text({
                "transformers": "class AutoTokenizer:\n    from_pretrained = staticmethod(print)\n",
                "huggingface_hub": f"def snapshot_download(*args, **kwargs): return {str(base)!r}\n"}.get(name, ""))
        base.mkdir()
        (base / "config.json").write_text("{}")
        (base / "model.safetensors.index.json").write_text(json.dumps({"metadata": {"total_size": 4}, "weight_map": {"a": "one", "b": "two"}}))
        (base / "one").write_bytes(b"1234")
        (base / "two").symlink_to(self.root / "gone")
        environment = {"PYTHONPATH": str(packages), "HF_HOME": str(self.root)}
        problem = lambda: bench.python_problem(Path(sys.executable), self.root, self.root / "cache")
        with mock.patch.dict("os.environ", environment):
            self.assertIn("two", problem())
            (self.root / "gone").write_bytes(b"5678")
            self.assertIsNone(problem())
            (base / "config.json").write_text("")
            (base / "one").write_bytes(b"")
            (self.root / "gone").write_bytes(b"5")
            self.assertIn("incomplete", problem())
        with mock.patch.dict("os.environ"):
            bench.os.environ.pop("HF_HOME", None)
            self.assertEqual(problem(), "HF_HOME is not set")
            # Without the PyTorch adapter neither HF_HOME nor the base weights are needed.
            bench.os.environ["PYTHONPATH"] = str(packages)
            self.assertIsNone(bench.python_problem(Path(sys.executable), self.root, self.root / "cache", pytorch=False))

    def test_only_gpu_memory_stops_the_next_adapter(self):
        with mock.patch.object(bench, "available_mib", return_value=50_000), mock.patch.object(bench, "gpu_mib", return_value=100):
            memory = bench.MemoryWatch()
        with mock.patch.object(bench, "available_mib", return_value=48_000), mock.patch.object(bench, "gpu_mib", return_value=100):
            self.assertEqual(memory.wait_until_released(0.1), 2000)
        with mock.patch.object(bench, "available_mib", return_value=50_000), mock.patch.object(bench, "gpu_mib", return_value=9000):
            with self.assertRaisesRegex(RuntimeError, "GPU memory"):
                memory.wait_until_released(0.1)

    def test_a_timeout_ends_the_speed_table(self):
        calls = []
        def post(_port, body):
            calls.append(body)
            if len(calls) > 9:
                raise TimeoutError("timed out")
            return {"usage": {"input_tokens": (len(body["state"]) + 100) * len(body["questions"])}}, 1.0
        rows = []
        with mock.patch.object(bench, "post", post):
            bench.speed(1, "x" * 60_000, 1, 15, 60, {}, rows, lambda: None)
        self.assertEqual(len(calls), 10)
        self.assertEqual([("median_ms" in row, "error" in row, "skipped" in row) for row in rows[:3]],
                         [(True, False, False), (False, True, False), (False, False, True)])
        self.assertTrue(all("skipped" in row for row in rows[2:]))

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
