#!/usr/bin/env python3
"""HTTP server for Bespoke-Nimble-9B on AMD Loom: POST /v1/systemone on localhost.

The Loom package takes token IDs, not text. This server makes the prompts with the prompt code and tokenizer of
the Nimble repository, so Loom neither tokenizes nor sees a prompt template. The text that all questions share is
sent once and read once.

loom-serve runs as a child on a UNIX socket in a private directory, because its HTTP port also accepts
unauthenticated model administration. loom-serve keeps running after its model has failed. This server then stops
it and exits, so run it under something that restarts it. Needs `transformers`, not PyTorch. Linux only.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import http.client
import json
import math
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Callable

MODEL_ID = "bespoke-nimble-9b"
LOOM_MODEL = "bespokelabs/Bespoke-Nimble-9B"
# Poll for 4.3 s after the last completion, which shortens the wait for the GPU.
DEVICE = "amdgpu://?completion_spin_ns=4294967295"
PROMPT_CODE = {"serving_schema.py", "parallel_schema.py", "extended_schema.py"}

MAX_BODY_BYTES = 256 * 1024
MAX_QUESTIONS = 16
MAX_OPTIONS = 255
MAX_TOKENS_PER_QUESTION = 8192
# Limits of the package (program/control.loom).
MIN_SHARED_TOKENS = 16
MAX_ENDING_TOKENS = 2048

STARTUP_TIMEOUT_SECONDS = 600
# A GPU that hangs reports no error, so only a limit ends the wait. The first question gets the longer limit.
REQUEST_TIMEOUT_SECONDS = 120
STOP_TIMEOUT_SECONDS = 5
PR_SET_PDEATHSIG = 1

Prompt = tuple[str, list[int], list[int]]  # question name, prompt tokens, candidate tokens
Post = Callable[[dict[str, Any]], dict[str, Any]]


class ContextLengthExceeded(Exception):
    """A prompt is longer than the limit of the request or the model."""


class InvalidRequest(Exception):
    """Nimble's prompt code refuses the request, for example an empty instruction."""


class LoomServerError(Exception):
    """loom-serve failed or answered something this server does not accept."""


# --- Questions to prompts, probabilities to answers ---------------------------------------------------------------

def shared_prefix_length(prompts: list[list[int]]) -> int:
    """How many leading tokens all prompts have in common."""
    length = min(map(len, prompts))
    first = prompts[0]
    for ids in prompts[1:]:
        length = next((i for i in range(length) if first[i] != ids[i]), length)
    return length


def nimble_schema(questions: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """The questions in the form that Nimble's own prompt code takes."""
    schema: dict[str, dict[str, Any]] = {}
    for name, question in questions.items():
        kind, criteria = question["type"], question.get("criteria") or {}
        field: dict[str, Any] = {"description": question["instructions"]}
        if kind == "noul":
            field["type"] = "boolean"
            if criteria:
                field["choice_descriptions"] = criteria
        elif kind == "choice":
            field.update(type="enum", choices=list(criteria))
            descriptions = {key: value for key, value in criteria.items() if value is not None}
            if descriptions:
                field["choice_descriptions"] = descriptions
        else:
            field.update(type="enum", choices=[str(index) for index in range(len(criteria))])
            field["choice_descriptions"] = dict(zip(field["choices"], criteria))
        schema[name] = field
    return schema


def answer(question: dict[str, Any], probabilities: dict[str, float]) -> dict[str, Any]:
    values = list(probabilities.values())
    if any(not math.isfinite(value) or not 0 <= value <= 1 for value in values) or abs(sum(values) - 1) > 0.02:
        raise LoomServerError("invalid probabilities")
    if question["type"] == "noul":
        return {"type": "noul", "noul": probabilities["true"]}
    best = max(range(len(values)), key=values.__getitem__)
    if question["type"] == "choice":
        confidence = (values[best] - 1 / len(values)) / (1 - 1 / len(values))
        return {"type": "choice", "choice": list(probabilities)[best], "probabilities": probabilities,
                "confidence": max(0.0, min(1.0, confidence))}
    # For a score, confidence falls with the average distance from the most probable level.
    distance = sum(value * abs(index - best) for index, value in enumerate(values))
    midpoint = (len(values) - 1) / 2
    baseline = sum(abs(index - midpoint) for index in range(len(values))) / len(values)
    return {"type": "score", "score": sum(index * value for index, value in enumerate(values)),
            "probabilities": probabilities, "confidence": max(0.0, 1 - distance / baseline)}


def plan_requests(prompts: list[Prompt]) -> list[tuple[int, list[Prompt]]]:
    """Groups of prompts, each with the length of the beginning that the group shares.

    Every prompt keeps at least one token of its own. A prompt whose own part is longer than the package reads as
    one ending goes alone, with everything but its last token as the beginning.
    """
    groups: list[tuple[int, list[Prompt]]] = []
    while prompts:
        ids = [prompt[1] for prompt in prompts]
        shared = min(shared_prefix_length(ids), min(map(len, ids)) - 1)
        long = [prompt for prompt in prompts if len(prompt[1]) - shared > MAX_ENDING_TOKENS]
        if not long:
            groups.append((shared, prompts))
            break
        groups += [(len(prompt[1]) - 1, [prompt]) for prompt in long]
        prompts = [prompt for prompt in prompts if prompt not in long]
    if any(shared < MIN_SHARED_TOKENS for shared, _ in groups):
        raise LoomServerError("the prompts have no common beginning")
    return groups


def loom_request(shared: int, prompts: list[Prompt]) -> dict[str, Any]:
    return {"model": LOOM_MODEL, "state": prompts[0][1][:shared], "questions": {
        f"q{index}": {"type": "choice", "instructions": ids[shared:], "criteria": {str(token): None for token in candidates}}
        for index, (_, ids, candidates) in enumerate(prompts)}}


def loom_probabilities(shared: int, prompts: list[Prompt], response: dict[str, Any]) -> dict[str, list[float]]:
    """The probabilities of each question, in the order of its candidate tokens."""
    answers, usage = response.get("answers"), response.get("usage")
    if not isinstance(answers, dict) or len(answers) != len(prompts) or not isinstance(usage, dict):
        raise LoomServerError("invalid response")
    if usage.get("input_tokens") != shared + sum(len(ids) - shared for _, ids, _ in prompts):
        raise LoomServerError("another number of tokens was read than was sent")
    result: dict[str, list[float]] = {}
    for index, (name, _, candidates) in enumerate(prompts):
        row = answers.get(f"q{index}")
        values = row.get("probabilities") if isinstance(row, dict) else None
        if not isinstance(values, dict) or set(values) != {str(token) for token in candidates}:
            raise LoomServerError("other options came back than were sent")
        ordered = [values[str(token)] for token in candidates]
        if any(type(value) not in (int, float) for value in ordered):
            raise LoomServerError("invalid probability")
        result[name] = [float(value) for value in ordered]
    return result


class Nimble:
    def __init__(self, tokenizer: Any, prepare_prompts: Callable[..., Any], post: Post) -> None:
        self.tokenizer, self.prepare_prompts, self.post = tokenizer, prepare_prompts, post

    def decide(self, state: str | dict[str, Any], questions: dict[str, dict[str, Any]],
               input_token_limit: int = MAX_TOKENS_PER_QUESTION) -> tuple[dict[str, Any], dict[str, int]]:
        # The helper checks its limit without truncating. A limit that no request reaches keeps the real check here.
        try:
            text = state if isinstance(state, str) else json.dumps(state, ensure_ascii=False, allow_nan=False)
            prepared = self.prepare_prompts(self.tokenizer, text, nimble_schema(questions), MAX_BODY_BYTES * 8)
        except (ValueError, TypeError):  # TypeError: the tokenizer refuses text that is not valid Unicode
            raise InvalidRequest from None
        names = list(prepared.names)
        if max(map(len, prepared.full_ids)) > input_token_limit:
            raise ContextLengthExceeded
        if names != list(questions):
            raise LoomServerError("the prompt code changed the order of the questions")
        values: dict[str, list[float]] = {}
        for shared, prompts in plan_requests(list(zip(names, prepared.full_ids, prepared.candidate_ids, strict=True))):
            values.update(loom_probabilities(shared, prompts, self.post(loom_request(shared, prompts))))
        answers = {}
        for name, choices in zip(names, prepared.choices, strict=True):
            keys = [str(choice) for choice in choices]
            if questions[name]["type"] == "noul":
                keys = [key.lower() for key in keys]
            answers[name] = answer(questions[name], dict(zip(keys, values[name], strict=True)))
        return answers, {"input_tokens": sum(map(len, prepared.full_ids)), "output_tokens": 0,
                         "shared_prefix_tokens": shared_prefix_length(prepared.full_ids)}


# --- loom-serve ---------------------------------------------------------------------------------------------------

class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self.path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def request_json(path: str, method: str, route: str, body: dict[str, Any] | None = None, timeout: float = 5) -> dict[str, Any]:
    connection = UnixHTTPConnection(path, timeout)
    try:
        connection.request(method, route, None if body is None else json.dumps(body).encode(),
                           {"Content-Type": "application/json"})
        response = connection.getresponse()
        raw = response.read()
        if response.status != 200:
            raise LoomServerError(f"status {response.status}")
        value = json.loads(raw)
    finally:
        connection.close()
    if not isinstance(value, dict):
        raise LoomServerError("invalid response")
    return value


def registration(socket_path: str) -> str:
    """State of the only model, such as preparing, ready or failed; empty when loom-serve does not answer."""
    try:
        rows = request_json(socket_path, "GET", "/v1/status").get("data") or [{}]
        return str((rows[0].get("loom") or {}).get("registration", ""))
    except (OSError, http.client.HTTPException, LoomServerError, ValueError, AttributeError, LookupError, TypeError):
        return ""


def healthy(socket_path: str) -> bool:
    try:
        request_json(socket_path, "GET", "/health")
        return True
    except (OSError, http.client.HTTPException, LoomServerError, ValueError):
        return False


def die_with(parent: int) -> None:
    """In the child: ask Linux to kill it when this server dies, however that happens."""
    if ctypes.CDLL(None, use_errno=True).prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent:
        os._exit(1)


def stop_child(child: subprocess.Popen[bytes]) -> None:
    child.terminate()
    try:
        child.wait(STOP_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def start_loom_server(command: list[str], socket_path: str, log: Any) -> subprocess.Popen[bytes]:
    # Must run in the main thread: the kernel ties the child's life to the thread that starts it.
    parent = os.getpid()
    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=log, stderr=log, preexec_fn=lambda: die_with(parent))
    try:
        deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            if child.poll() is not None:
                raise LoomServerError(f"loom-serve stopped during startup with code {child.returncode}; try --verbose")
            if healthy(socket_path):
                return child
            if registration(socket_path) in ("failed", "release_failed"):
                raise LoomServerError("loom-serve could not load the package; try --verbose")
            time.sleep(0.25)
        raise LoomServerError("loom-serve was not ready in time")
    except BaseException:  # also SIGTERM while the weights load
        stop_child(child)
        raise


def make_post(socket_path: str, child: subprocess.Popen[bytes]) -> Post:
    limit = STARTUP_TIMEOUT_SECONDS

    def post(body: dict[str, Any]) -> dict[str, Any]:
        nonlocal limit
        try:
            response = request_json(socket_path, "POST", "/v1/systemone", body, limit)
            limit = REQUEST_TIMEOUT_SECONDS
            return response
        except Exception as error:
            # A refused request leaves the model healthy. Anything else, such as a timeout, would fail every later
            # request too. The delay lets this request get its 503 before the server exits.
            if not isinstance(error, LoomServerError) or not healthy(socket_path):
                threading.Timer(0.5, child.kill).start()
            raise
    return post


def exit_with_child(child: subprocess.Popen[bytes], stopping: threading.Event, directory: str) -> None:
    code = child.wait()
    if stopping.is_set():
        return
    print(f"loom-serve stopped with code {code}", file=sys.stderr, flush=True)
    shutil.rmtree(directory, ignore_errors=True)
    os._exit(1)


# --- HTTP ---------------------------------------------------------------------------------------------------------

def valid_question(question: Any) -> bool:
    if not isinstance(question, dict) or not isinstance(question.get("instructions"), str):
        return False
    kind, criteria = question.get("type"), question.get("criteria")
    if kind == "noul":
        return criteria is None or (isinstance(criteria, dict) and set(criteria) <= {"true", "false"}
                                    and all(isinstance(text, str) for text in criteria.values()))
    if kind == "choice":
        return (isinstance(criteria, dict) and 2 <= len(criteria) <= MAX_OPTIONS
                and all(text is None or isinstance(text, str) for text in criteria.values()))
    return (kind == "score" and isinstance(criteria, list) and 2 <= len(criteria) <= MAX_OPTIONS
            and all(isinstance(text, str) for text in criteria))


def valid_request(value: Any) -> bool:
    if not isinstance(value, dict) or set(value) - {"model", "state", "questions", "input_token_limit"}:
        return False
    state, questions, limit = value.get("state"), value.get("questions"), value.get("input_token_limit", 1)
    return (value.get("model") == MODEL_ID and isinstance(state, (str, dict)) and state != ""
            and type(limit) is int and 0 < limit <= MAX_TOKENS_PER_QUESTION
            and isinstance(questions, dict) and 1 <= len(questions) <= MAX_QUESTIONS
            and all(map(valid_question, questions.values())))


def make_handler(model: Nimble) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        timeout = 30

        def log_message(self, format: str, *args: Any) -> None:
            return

        def reply(self, status: int, value: dict[str, Any]) -> None:
            body = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            self.reply(*((200, {"status": "ok"}) if self.path == "/health" else (404, {"error": "not_found"})))

        def do_POST(self) -> None:
            if self.path != "/v1/systemone":
                return self.reply(404, {"error": "not_found"})
            length = self.headers.get("Content-Length", "")
            if not length.isascii() or not length.isdigit():
                return self.reply(400, {"error": "invalid_request"})
            if not 0 < int(length) <= MAX_BODY_BYTES:
                return self.reply(413, {"error": "request_too_large"})
            try:
                value = json.loads(self.rfile.read(int(length)))
            except (ValueError, RecursionError):
                value = None
            if not valid_request(value):
                return self.reply(400, {"error": "invalid_request"})
            try:
                answers, usage = model.decide(value["state"], value["questions"],
                                              value.get("input_token_limit", MAX_TOKENS_PER_QUESTION))
            except InvalidRequest:
                return self.reply(400, {"error": "invalid_request"})
            except ContextLengthExceeded:
                return self.reply(400, {"error": "context_length_exceeded"})
            except Exception as error:
                # Only the kind of error: the message can hold text from the request.
                print(f"request failed: {type(error).__name__}", file=sys.stderr, flush=True)
                return self.reply(503, {"error": "backend_unavailable"})
            self.reply(200, {"model": MODEL_ID, "answers": answers, "usage": usage})

    return Handler


def verify_prompt_code(nimble: Path) -> None:
    """Refuses another release of Nimble, whose prompts or limits may differ."""
    def read(name: str) -> Any:
        return json.loads((nimble / name).read_text("utf-8"))

    pinned = read("serving_config.json")["source_sha256"]
    if (read("schema_config.json")["max_length"] != MAX_TOKENS_PER_QUESTION
            or read("temperature_config.json")["temperature"] != 1.0 or set(pinned) != PROMPT_CODE):
        raise SystemExit("--nimble is not the release this package was made for")
    for name, expected in pinned.items():
        if hashlib.sha256((nimble / name).read_bytes()).hexdigest() != expected:
            raise SystemExit(f"{name} differs from the release of Nimble")


STARTUP_QUESTIONS: dict[str, dict[str, Any]] = {
    "greeting": {"type": "noul", "instructions": "Is this a greeting?"},
    "language": {"type": "choice", "instructions": "Which language?", "criteria": {"sv": "Swedish", "en": None}},
    "length": {"type": "score", "instructions": "How long is it?", "criteria": ["short", "medium", "long"]},
}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--nimble", required=True, type=Path, help="download of bespokelabs/Bespoke-Nimble-9B: tokenizer and prompt code")
    parser.add_argument("--package", type=Path, default=Path(__file__).resolve().parent, help="this repository, with the weights in parameter/")
    parser.add_argument("--loom-serve", default=shutil.which("loom-serve"), help="default: the one on PATH")
    parser.add_argument("--memory-gib", type=int, default=15, help="limit for weights, saved states and workspace (default 15)")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--device", default=DEVICE, help="Loom device URI")
    parser.add_argument("--verbose", action="store_true", help="show the log of loom-serve, which can hold request text")
    args = parser.parse_args()
    if not args.loom_serve:
        parser.error("loom-serve was not found; install hrx-loom 0.3.0 or give --loom-serve")
    if not (args.package / "parameter" / "Bespoke-Nimble-9B-Q8_0.gguf").is_file() and args.device != "task":
        parser.error("parameter/Bespoke-Nimble-9B-Q8_0.gguf is missing; make it with convert.py")
    os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"
    verify_prompt_code(args.nimble)
    sys.path.insert(0, str(args.nimble))
    from serving_schema import prepare_prompts  # type: ignore[import-not-found]
    from transformers import AutoTokenizer
    tokenizer = AutoTokenizer.from_pretrained(args.nimble)

    # SIGTERM must unwind, so that loom-serve is stopped and the socket directory is removed.
    signal.signal(signal.SIGTERM, lambda _signum, _frame: sys.exit(0))
    with tempfile.TemporaryDirectory(prefix="nimble-") as directory:
        socket_path = str(Path(directory) / "loom.sock")
        command = [args.loom_serve, f"--device={args.device}", f"--memory_bytes={args.memory_gib}gib", "--model_capacity=1",
                   "--heartbeat_ms=0", f"--listen=unix:{socket_path}", f"--model={args.package / 'model.json'}"]
        child = start_loom_server(command, socket_path, None if args.verbose else subprocess.DEVNULL)
        stopping = threading.Event()
        try:
            model = Nimble(tokenizer, prepare_prompts, make_post(socket_path, child))
            model.decide("Hello, good morning!", STARTUP_QUESTIONS)  # a broken package never becomes healthy
            threading.Thread(target=exit_with_child, args=(child, stopping, directory), daemon=True).start()
            server = HTTPServer(("127.0.0.1", args.port), make_handler(model))
            print(f"ready on http://127.0.0.1:{args.port}", flush=True)
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            stopping.set()
            stop_child(child)


if __name__ == "__main__":
    main()
