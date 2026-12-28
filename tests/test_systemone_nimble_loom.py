"""Contract checks for the Loom Nimble adapter without weights or a real loom-serve."""

import hashlib
import http.client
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
from unittest import mock
from pathlib import Path
from types import SimpleNamespace

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "systemone-nimble-loom.py"
SPEC = importlib.util.spec_from_file_location("systemone_nimble_loom", SCRIPT)
assert SPEC and SPEC.loader
adapter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(adapter)

QUESTIONS = {
    "urgent": {"type": "noul", "instructions": "Is it urgent?"},
    "team": {"type": "choice", "instructions": "Which team?", "criteria": {"billing": "Invoices", "support": None}},
    "impact": {"type": "score", "instructions": "How severe?", "criteria": ["none", "some", "severe"]},
}
SHARED = list(range(100, 120))
PROMPTS = [("a", SHARED + [1, 2], [32, 33]), ("b", SHARED + [3], [34, 32]), ("c", SHARED + [4, 5, 6], [32, 33, 34])]

# Answers every option with the same probability. A mode that starts with "load:" never loads. The others
# load and then break on the second question, as loom-serve does: it keeps running, answers 500 (or hangs
# up in mode "drop") and reports the model in the state that the mode names.
FAKE_SERVER = textwrap.dedent("""\
    #!%s
    import http.server, json, os, signal, socketserver, sys, time
    def slow_stop(*_): time.sleep(0.5); os._exit(0)
    signal.signal(signal.SIGTERM, slow_stop)
    option = lambda name: next(a.split("=", 1)[1] for a in sys.argv if a.startswith(name + "="))
    root = os.path.dirname(option("--model")); mode = open(root + "/mode").read(); posts = 0
    class H(http.server.BaseHTTPRequestHandler):
        def address_string(self): return "unix"
        def log_message(self, *a): pass
        def answer(self, status, value):
            self.send_response(status); self.end_headers(); self.wfile.write(json.dumps(value).encode())
        def do_GET(self):
            failed = mode.startswith("load:") or (mode != "ok" and posts > 1)
            if self.path == "/v1/status":
                self.answer(200, {"data": [{"loom": {"registration": mode.removeprefix("load:") if failed else "ready"}}]})
            else: self.answer(503 if failed and mode != "refuse" else 200, {"status": "x"})
        def do_POST(self):
            global posts
            posts += 1
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if mode == "drop" and posts > 1: return
            if mode != "ok" and posts > 1: return self.answer(500, {"error": {}})
            q = body["questions"]
            self.answer(200, {"answers": {k: {"type": "choice", "probabilities": {t: 1 / len(v["criteria"]) for t in v["criteria"]}}
                                          for k, v in q.items()},
                              "usage": {"input_tokens": len(body["state"]) + sum(len(v["instructions"]) for v in q.values())}})
    open(root + "/pid", "w").write(str(os.getpid()))
    socketserver.UnixStreamServer(option("--listen").removeprefix("unix:"), H).serve_forever()
    """) % sys.executable

HELPER = textwrap.dedent("""\
    from types import SimpleNamespace
    def prepare_prompts(_tokenizer, _context, schema, _limit):
        choices = [["false", "true"] if f["type"] == "boolean" else f["choices"] for f in schema.values()]
        return SimpleNamespace(names=list(schema), choices=choices, full_ids=[[7] * 20 + [i] for i in range(len(schema))],
                               candidate_ids=[list(range(32, 32 + len(c))) for c in choices])
    """)


def answer_all(body):
    """A Loom response that gives the first option of every question 0.7 and splits the rest."""
    answers = {}
    for name, question in body["questions"].items():
        tokens = list(question["criteria"])
        rest = 0.3 / (len(tokens) - 1)
        answers[name] = {"type": "choice", "probabilities": {t: 0.7 if t == tokens[0] else rest for t in reversed(tokens)}}
    return {"answers": answers, "usage": {
        "input_tokens": len(body["state"]) + sum(len(q["instructions"]) for q in body["questions"].values())}}


class PlanTests(unittest.TestCase):
    def test_sends_the_shared_beginning_once(self):
        self.assertEqual(adapter.plan_requests(PROMPTS), [(20, PROMPTS)])
        body = adapter.loom_request(20, PROMPTS)
        self.assertEqual(body["state"], SHARED)
        self.assertEqual(body["questions"]["q1"], {"type": "choice", "instructions": [3], "criteria": {"34": None, "32": None}})

    def test_every_question_keeps_a_token_of_its_own(self):
        self.assertEqual(adapter.plan_requests(PROMPTS[:1]), [(21, PROMPTS[:1])])
        inside = [("a", SHARED, [32, 33]), ("b", SHARED + [1], [32, 33])]
        self.assertEqual(adapter.plan_requests(inside), [(19, inside)])

    def test_a_question_longer_than_one_reading_goes_alone(self):
        long = ("long", SHARED + [9] * 2049, [32, 33])
        fits = ("fits", SHARED + [8] * 2048, [32, 33])
        self.assertEqual(adapter.plan_requests([PROMPTS[0], long, fits]), [(20 + 2048, [long]), (20, [PROMPTS[0], fits])])
        self.assertEqual(adapter.plan_requests([long]), [(20 + 2048, [long])])

    def test_refuses_prompts_without_a_common_beginning(self):
        with self.assertRaisesRegex(adapter.LoomServerError, "common beginning"):
            adapter.plan_requests([("a", [1] * 30, [32, 33]), ("b", [2] * 30, [32, 33])])

    def test_limits_are_those_of_the_package(self):
        control = (SCRIPT.parents[1] / "experiments/loom-nimble/control.loom").read_text("utf-8")
        for name, value in (("shared_least", adapter.MIN_SHARED_TOKENS), ("ending_capacity", adapter.MAX_ENDING_TOKENS),
                            ("shared_capacity", adapter.native.MAX_TOKENS_PER_QUESTION - 1),
                            ("max_questions", adapter.native.MAX_QUESTIONS)):
            self.assertIn(f"%{name} = scalar.constant {value} : i64\n", control)

    def test_keeps_the_order_of_the_options(self):
        result = adapter.loom_probabilities(20, PROMPTS, answer_all(adapter.loom_request(20, PROMPTS)))
        self.assertEqual({name: values[0] for name, values in result.items()}, {"a": 0.7, "b": 0.7, "c": 0.7})

    def test_refuses_another_token_count_or_malformed_answers(self):
        good = answer_all(adapter.loom_request(20, PROMPTS[:1]))
        for change in (
            {"usage": {"input_tokens": 21}}, {"usage": None}, {"answers": {}}, {"answers": {"q0": None}},
            {"answers": {"q0": {"probabilities": {"32": 1}}}},
            {"answers": {"q0": {"probabilities": {"32": 1.5, "33": 0}}}},
            {"answers": {"q0": {"probabilities": {"32": True, "33": 0}}}},
        ):
            with self.subTest(change=change), self.assertRaises(adapter.LoomServerError):
                adapter.loom_probabilities(20, PROMPTS[:1], {**good, **change})


class BackendTests(unittest.TestCase):
    def backend(self, full_ids, post=answer_all):
        posts = []

        def record(body):
            posts.append(body)
            return post(body)

        def prepare(_tokenizer, _context, schema, _limit):
            return SimpleNamespace(names=list(schema), full_ids=full_ids, candidate_ids=[[32, 33], [32, 33], [32, 33, 34]],
                                   choices=[["false", "true"], ["billing", "support"], ["0", "1", "2"]])
        return adapter.NimbleLoomBackend(object(), prepare, record), posts

    def test_keeps_answers_usage_and_shared_prefix_of_the_native_adapter(self):
        subject, posts = self.backend([ids for _, ids, _ in PROMPTS])
        answers, tokens, shared = subject.decide({"å": 1}, QUESTIONS)
        self.assertEqual((tokens, shared, len(posts)), (66, 20, 1))
        self.assertAlmostEqual(answers["urgent"]["noul"], 0.3)
        self.assertEqual(answers["team"]["choice"], "billing")
        self.assertEqual(list(answers["team"]["probabilities"]), ["billing", "support"])
        self.assertAlmostEqual(answers["impact"]["score"], 0.45)

    def test_enforces_the_token_limit_before_inference(self):
        subject, posts = self.backend([ids for _, ids, _ in PROMPTS])
        with self.assertRaises(adapter.native.ContextLengthExceeded):
            subject.decide("x", QUESTIONS, 22)
        self.assertEqual(posts, [])


class ProcessTests(unittest.TestCase):
    def start(self, directory, mode):
        """The real entry point with a fake checkpoint, tokenizer and loom-serve."""
        root = Path(directory)
        server, checkpoint, package = root / "fake", root / "checkpoint", root / "package"
        checkpoint.mkdir()
        package.mkdir()
        server.write_text(FAKE_SERVER)
        server.chmod(0o700)
        (package / "model.json").write_text("{}")
        (package / "mode").write_text(mode)
        (checkpoint / "serving_schema.py").write_text(HELPER)
        (checkpoint / "transformers.py").write_text("class AutoTokenizer:\n    from_pretrained = staticmethod(lambda path: None)\n")
        (checkpoint / "schema_config.json").write_text(json.dumps({"max_length": 8192}))
        (checkpoint / "temperature_config.json").write_text(json.dumps({"temperature": 1.0}))
        hashes = {}
        for name in ("serving_schema.py", "parallel_schema.py", "extended_schema.py"):
            (checkpoint / name).touch()
            hashes[name] = hashlib.sha256((checkpoint / name).read_bytes()).hexdigest()
        (checkpoint / "serving_config.json").write_text(json.dumps({"source_sha256": hashes}))
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        process = subprocess.Popen([
            sys.executable, str(SCRIPT), "--model", "bespoke-nimble-9b", "--checkpoint", str(checkpoint), "--package", str(package),
            "--loom-serve", str(server), "--port", str(port)], stderr=subprocess.PIPE, text=True, env={**os.environ, "TMPDIR": directory})
        self.addCleanup(process.stderr.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process, port, package / "pid"

    def wait_ready(self, port):
        for _ in range(200):
            try:
                with socket.create_connection(("127.0.0.1", port), 1):
                    return
            except OSError:
                time.sleep(0.05)
        self.fail("the adapter did not start")

    def post(self, port):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        connection.request("POST", "/v1/systemone", json.dumps({"model": "bespoke-nimble-9b", "state": "x", "questions": QUESTIONS}))
        response = connection.getresponse()
        value = json.loads(response.read())
        connection.close()
        return response.status, value

    def test_answers_and_stops_the_child_before_it_exits(self):
        with tempfile.TemporaryDirectory() as directory:
            process, port, pid = self.start(directory, "ok")
            self.wait_ready(port)
            status, value = self.post(port)
            self.assertEqual(status, 200)
            self.assertEqual(value["answers"]["urgent"], {"type": "noul", "noul": 0.5})
            self.assertEqual(value["usage"], {"input_tokens": 63, "output_tokens": 0, "shared_prefix_tokens": 20, "billable_input_tokens": 23})
            process.send_signal(signal.SIGTERM)
            self.assertEqual(process.wait(10), 0)
            self.assert_gone(pid)
            self.assertEqual(list(Path(directory).glob("nimble-*")), [])

    def assert_gone(self, pid):
        with self.assertRaises(ProcessLookupError):
            os.kill(int(pid.read_text()), 0)

    def test_exits_when_the_model_fails_while_the_server_keeps_running(self):
        for mode in ("failed", "ready", "retiring", "release_failed", "drop"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                process, port, pid = self.start(directory, mode)
                self.wait_ready(port)
                self.assertEqual(self.post(port), (503, {"error": "backend_unavailable"}))
                self.assertEqual(process.wait(10), 1)
                self.assert_gone(pid)
                self.assertEqual(list(Path(directory).glob("nimble-*")), [])

    def test_only_the_start_up_question_may_take_as_long_as_a_start(self):
        with mock.patch.object(adapter.llama, "request_json", return_value={}) as request:
            post = adapter.make_post("/unused", mock.Mock())
            for _ in range(3):
                post({})
        self.assertEqual([call.args[4] for call in request.call_args_list], [600, 120, 120])

    def test_a_request_that_hangs_ends_and_stops_the_server(self):
        with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as silent:
            path = str(Path(directory) / "loom.sock")
            silent.bind(path)
            silent.listen()
            child = subprocess.Popen(["sleep", "60"])
            self.addCleanup(child.wait)
            self.addCleanup(child.kill)
            with mock.patch.object(adapter.llama, "STARTUP_TIMEOUT_SECONDS", 0.2), self.assertRaises(TimeoutError):
                adapter.make_post(path, child)({})
            self.assertEqual(child.wait(5), -signal.SIGKILL)

    def test_a_refused_request_does_not_stop_a_healthy_model(self):
        with tempfile.TemporaryDirectory() as directory:
            process, port, _ = self.start(directory, "refuse")
            self.wait_ready(port)
            self.assertEqual(self.post(port)[0], 503)
            with self.assertRaises(subprocess.TimeoutExpired):
                process.wait(1.5)

    def test_does_not_wait_for_a_package_that_cannot_load(self):
        with tempfile.TemporaryDirectory() as directory:
            for mode in ("load:failed", "load:release_failed"):
                with self.subTest(mode=mode), tempfile.TemporaryDirectory(dir=directory) as inner:
                    process, _, pid = self.start(inner, mode)
                    self.assertEqual(process.wait(10), 1)
                    self.assertIn("could not load the package", process.stderr.read())
                    self.assert_gone(pid)


if __name__ == "__main__":
    unittest.main()
