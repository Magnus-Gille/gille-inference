"""The Decider v1.3 adapter with a stand-in for the model (INFER-823)."""

import importlib.util
import json
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import HTTPServer
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts/systemone-decider-v13.py"
_SPEC = importlib.util.spec_from_file_location("decider_v13", SCRIPT)
adapter = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(adapter)

QUESTIONS = {"a": {"type": "noul", "instructions": "Ja?"}, "b": {"type": "noul", "instructions": "Nej?"}}


class TooLong(ValueError):
    pass


class Model:
    def decide(self, request):
        if len(request["state"]) > 100:
            raise TooLong
        return {"answers": {name: {"type": "noul", "noul": 0.75} for name in request["questions"]},
                "usage": {"input_tokens": 20 * len(request["questions"]), "output_tokens": 0, "sequences": 2}}


class DeciderV13Test(unittest.TestCase):
    def post(self, body):
        server = HTTPServer(("127.0.0.1", 0), adapter.native.make_handler(adapter.MODEL_ID, adapter.DeciderV13Backend(Model(), TooLong)))
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        request = urllib.request.Request(f"http://127.0.0.1:{server.server_port}/v1/systemone", json.dumps(body).encode())
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=10) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            with error:
                return error.code, json.loads(error.read())
        finally:
            thread.join()

    def test_answers_and_counts_tokens(self):
        status, value = self.post({"model": adapter.MODEL_ID, "state": "Hej", "questions": QUESTIONS})
        self.assertEqual((status, value["answers"]["b"], value["usage"]),
                         (200, {"type": "noul", "noul": 0.75}, {"input_tokens": 40, "output_tokens": 0}))

    def test_a_long_text_is_refused_as_too_long_and_not_as_a_fault(self):
        status, value = self.post({"model": adapter.MODEL_ID, "state": "x" * 101, "questions": QUESTIONS})
        self.assertEqual((status, value), (400, {"error": {"code": "context_length_exceeded"}}))

    def test_an_incomplete_checkpoint_stops_before_anything_loads(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertIn("config.json", adapter.missing_files(root))
            (root / "source/src/pplx_decider").mkdir(parents=True)
            for name in adapter.missing_files(root):
                (root / name).write_text("{}")
            index = {"metadata": {"total_size": 4}, "weight_map": {"x": "one.safetensors", "y": "two.safetensors"}}
            (root / "model.safetensors.index.json").write_text(json.dumps(index))
            (root / "one.safetensors").write_bytes(b"12")
            self.assertEqual(adapter.missing_files(root), ["two.safetensors"])
            (root / "two.safetensors").write_bytes(b"3")
            self.assertEqual(adapter.missing_files(root), ["part of the weights"])
            result = subprocess.run([sys.executable, SCRIPT, "--checkpoint", root, "--check"], capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 2)
            self.assertIn("part of the weights", result.stderr)
            (root / "two.safetensors").write_bytes(b"34")
            self.assertEqual(adapter.missing_files(root), [])


if __name__ == "__main__":
    unittest.main()
