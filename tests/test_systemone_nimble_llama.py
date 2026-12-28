"""Contract checks for the llama.cpp Nimble adapter without weights or a real llama-server."""

import hashlib
import importlib.util
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "systemone-nimble-llama.py"
SPEC = importlib.util.spec_from_file_location("systemone_nimble_llama", SCRIPT)
assert SPEC and SPEC.loader
adapter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(adapter)

QUESTIONS = {
    "urgent": {"type": "noul", "instructions": "Is it urgent?"},
    "team": {"type": "choice", "instructions": "Which team?", "criteria": {"billing": "Invoices", "support": None}},
    "impact": {"type": "score", "instructions": "How severe?", "criteria": ["none", "some", "severe"]},
}
ANSWERS = {
    "urgent": {"type": "noul", "noul": 0.9},
    "team": {"type": "choice", "choice": "support", "probabilities": {"support": 0.9, "billing": 0.1}, "confidence": 0.8},
    "impact": {"type": "score", "score": 1.2, "legend": {"0": "none"}, "probabilities": {"0": 0.1, "1": 0.6, "2": 0.3}, "confidence": 0},
}

FAKE_SERVER = textwrap.dedent("""\
    #!%s
    import http.server, json, os, signal, socketserver, sys, time
    def slow_stop(*_): time.sleep(0.5); os._exit(0)
    signal.signal(signal.SIGTERM, slow_stop)
    class H(http.server.BaseHTTPRequestHandler):
        def address_string(self): return "unix"
        def log_message(self, *a): pass
        def do_GET(self):
            self.send_response(200); self.end_headers(); self.wfile.write(b'{"status":"ok"}')
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200); self.end_headers()
            self.wfile.write(json.dumps({"answers": {
                "greeting": {"type": "noul", "noul": 1},
                "language": {"type": "choice", "probabilities": {"sv": 1, "en": 0}},
                "length": {"type": "score", "probabilities": {"0": 1, "1": 0, "2": 0}},
            }, "usage": {"input_tokens": 15}}).encode())
    open(sys.argv[sys.argv.index("-m") + 1], "w").write(str(os.getpid()))
    socketserver.UnixStreamServer(sys.argv[sys.argv.index("--host") + 1], H).serve_forever()
    """) % sys.executable


def backend(lengths, response):
    posts = []

    def post(body):
        posts.append(body)
        return response

    prepare = lambda _tokenizer, _context, _schema, _limit: SimpleNamespace(full_ids=[list(range(n)) for n in lengths])
    return adapter.NimbleLlamaBackend(object(), prepare, post), posts


class NimbleLlamaTests(unittest.TestCase):
    def test_keeps_answers_usage_and_shared_prefix_of_the_native_adapter(self):
        subject, posts = backend([5, 4, 3], {"answers": ANSWERS, "usage": {"input_tokens": 12}})
        answers, tokens, shared = subject.decide({"å": 1}, QUESTIONS)
        self.assertEqual((tokens, shared), (12, 3))
        self.assertEqual(posts, [{"state": '{"å": 1}', "questions": QUESTIONS}])
        self.assertEqual(answers["urgent"], {"type": "noul", "noul": 0.9})
        self.assertEqual(answers["team"]["choice"], "support")
        self.assertEqual(list(answers["team"]["probabilities"]), ["billing", "support"])
        self.assertNotIn("legend", answers["impact"])
        self.assertAlmostEqual(answers["impact"]["score"], 1.2)

    def test_sends_composed_text_like_the_reference_tokenizer(self):
        subject, posts = backend([5], {"answers": {"a": {"type": "noul", "noul": 1}}, "usage": {"input_tokens": 5}})
        subject.decide("a\u030a", {"a": {"type": "noul", "instructions": "o\u0308?", "criteria": {"true": "a\u0308"}}})
        self.assertEqual(posts, [{"state": "å", "questions": {
            "a": {"type": "noul", "instructions": "ö?", "criteria": {"true": "ä"}}}}])

    def test_enforces_the_token_limit_before_inference(self):
        subject, posts = backend([5, 6, 3], {})
        with self.assertRaises(adapter.native.ContextLengthExceeded):
            subject.decide("x", QUESTIONS, 5)
        self.assertEqual(posts, [])

    def test_refuses_another_token_count_or_malformed_answers(self):
        for response in (
            {"answers": ANSWERS, "usage": {"input_tokens": 13}},
            {"answers": ANSWERS},
            {"answers": {"urgent": ANSWERS["urgent"]}, "usage": {"input_tokens": 12}},
            {"answers": {**ANSWERS, "team": {"type": "choice", "probabilities": {"billing": 1}}}, "usage": {"input_tokens": 12}},
            {"answers": {**ANSWERS, "urgent": {"type": "noul", "noul": None}}, "usage": {"input_tokens": 12}},
            {"answers": {**ANSWERS, "urgent": {"type": "noul", "noul": 1.5}}, "usage": {"input_tokens": 12}},
        ):
            with self.subTest(response=response), self.assertRaises(adapter.LlamaServerError):
                backend([5, 4, 3], response)[0].decide("x", QUESTIONS)

    def test_command_uses_a_socket_and_room_for_a_full_prompt_in_every_slot(self):
        command = adapter.llama_command(Path("/r/llama-server"), Path("/m/n.gguf"), "/t/llama.sock", 4)
        self.assertEqual(command[command.index("--host") + 1], "/t/llama.sock")
        self.assertNotIn("--port", command)
        self.assertGreater(int(command[command.index("-c") + 1]) // 4, adapter.native.MAX_TOKENS_PER_QUESTION)

    def test_composes_around_angle_brackets_like_the_escaped_reference(self):
        self.assertEqual(adapter.compose("<\u0338 a\u030a>\u0338"), "<\u0338 å>\u0338")

    def write_manifest(self, package):
        """Pin the helpers; the ones a test did not write are empty files."""
        hashes = {}
        for name in ("serving_schema.py", "parallel_schema.py", "extended_schema.py"):
            (package / name).touch()
            hashes[name] = hashlib.sha256((package / name).read_bytes()).hexdigest()
        (package / "serving_config.json").write_text(json.dumps({"source_sha256": hashes}))

    def run_main(self, directory):
        """The real entry point with a fake package, tokenizer and llama-server."""
        root = Path(directory)
        server, pid_file, package = root / "fake", root / "pid", root / "package"
        package.mkdir()
        server.write_text(FAKE_SERVER)
        server.chmod(0o700)
        pid_file.write_text("")
        helper = "from types import SimpleNamespace\ndef prepare_prompts(*a): return SimpleNamespace(full_ids=[[1] * 5] * 3)\n"
        (package / "serving_schema.py").write_text(helper)
        (package / "transformers.py").write_text("class AutoTokenizer:\n    from_pretrained = staticmethod(lambda path: None)\n")
        (package / "schema_config.json").write_text(json.dumps({"max_length": 8192}))
        (package / "temperature_config.json").write_text(json.dumps({"temperature": 1.0}))
        self.write_manifest(package)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        process = subprocess.Popen([
            sys.executable, str(SCRIPT), "--model", "bespoke-nimble-9b", "--checkpoint", str(package), "--gguf", str(pid_file),
            "--llama-server", str(server), "--port", str(port)], stderr=subprocess.DEVNULL, env={**os.environ, "TMPDIR": directory})
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        for _ in range(200):
            try:
                with socket.create_connection(("127.0.0.1", port), 1):
                    return process, int(pid_file.read_text())
            except OSError:
                time.sleep(0.05)
        self.fail("the adapter did not start")

    def test_stops_the_child_before_it_exits(self):
        with tempfile.TemporaryDirectory() as directory:
            process, child = self.run_main(directory)
            process.terminate()
            self.assertEqual(process.wait(10), 0)
            with self.assertRaises(ProcessLookupError):
                os.kill(child, 0)
            self.assertEqual(list(Path(directory).glob("nimble-*")), [])

    def test_exits_and_cleans_up_when_the_child_crashes(self):
        with tempfile.TemporaryDirectory() as directory:
            process, child = self.run_main(directory)
            os.kill(child, signal.SIGKILL)
            self.assertEqual(process.wait(10), 1)
            self.assertEqual(list(Path(directory).glob("nimble-*")), [])

    def test_refuses_a_changed_prompt_helper(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "schema_config.json").write_text('{"max_length": 8192}')
            (root / "temperature_config.json").write_text('{"temperature": 1.0}')
            (root / "serving_schema.py").write_text("")
            self.write_manifest(root)
            adapter.verify_checkpoint(root)
            (root / "extended_schema.py").write_text("changed")
            with self.assertRaisesRegex(RuntimeError, "differs from the pinned package"):
                adapter.verify_checkpoint(root)
            for manifest in ({}, {"parallel_schema.py": "00", "extended_schema.py": "00"}):
                (root / "serving_config.json").write_text(json.dumps({"source_sha256": manifest}))
                with self.assertRaisesRegex(RuntimeError, "does not pin exactly"):
                    adapter.verify_checkpoint(root)

    def test_child_refuses_to_start_when_its_adapter_is_already_gone(self):
        process = subprocess.Popen(["/bin/true"], preexec_fn=lambda: adapter._die_with(os.getpid()))
        self.assertEqual(process.wait(), 1)
        parent = os.getpid()
        self.assertEqual(subprocess.Popen(["/bin/true"], preexec_fn=lambda: adapter._die_with(parent)).wait(), 0)

    def test_child_dies_when_the_adapter_is_killed(self):
        with tempfile.TemporaryDirectory() as directory:
            server, pid_file = Path(directory) / "fake", Path(directory) / "pid"
            server.write_text(FAKE_SERVER)
            server.chmod(0o700)
            code = textwrap.dedent(f"""\
                import importlib.util, time
                from pathlib import Path
                s = importlib.util.spec_from_file_location("a", {str(SCRIPT)!r}); a = importlib.util.module_from_spec(s); s.loader.exec_module(a)
                sock = {directory!r} + "/llama.sock"
                a.start_llama_server(a.llama_command(Path({str(server)!r}), Path({str(pid_file)!r}), sock, 1), sock, 20)
                print("ready", flush=True); time.sleep(60)
                """)
            parent = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
            self.assertEqual(parent.stdout.readline(), "ready\n")
            child = int(pid_file.read_text())
            parent.send_signal(signal.SIGKILL)
            parent.wait()
            parent.stdout.close()
            for _ in range(100):
                try:
                    if Path(f"/proc/{child}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z":
                        break
                except FileNotFoundError:
                    break
                time.sleep(0.05)
            else:
                os.kill(child, signal.SIGKILL)
                self.fail("llama-server outlived the adapter")

    def test_reports_a_child_that_stops_during_startup(self):
        with self.assertRaisesRegex(adapter.LlamaServerError, "stopped during startup"):
            adapter.start_llama_server(["/bin/false"], "/nonexistent.sock", 10)


if __name__ == "__main__":
    unittest.main()
