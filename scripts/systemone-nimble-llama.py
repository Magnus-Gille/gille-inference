#!/usr/bin/env python3
"""Loopback System One adapter that serves Nimble from llama.cpp (INFER-731).

It keeps the customer contract of systemone-native-server.py: `input_token_limit` is enforced
before inference, and usage reports the shared prefix. llama-server alone does neither. The
prompts are prepared with the checkpoint's own pinned helpers, so token counts are exact, and an
answer is refused when llama-server counted another number of tokens than those helpers did.

llama-server runs as a child on a UNIX socket in a private directory, so no second TCP port is
opened. This process stops the child before it exits, so that the GPU memory is free when
llama-swap starts the next model, and it exits when the child does. Needs `transformers` for the tokenizer, not PyTorch.
"""

from __future__ import annotations

import argparse
import ctypes
import http.client
import importlib.util
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
from http.server import HTTPServer
from pathlib import Path
from typing import Any, Callable

_SPEC = importlib.util.spec_from_file_location(
    "systemone_native_server", Path(__file__).resolve().with_name("systemone-native-server.py"))
assert _SPEC and _SPEC.loader
native = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(native)

# Questions of one request that share one reading of the state; each slot has the full context.
DEFAULT_PARALLEL = 4
# llama-server refuses a prompt that fills its slot exactly, so each slot is a little larger than the contract.
SLOT_CONTEXT = native.MAX_TOKENS_PER_QUESTION + 256
STARTUP_TIMEOUT_SECONDS = 600
REQUEST_TIMEOUT_SECONDS = 900
STOP_TIMEOUT_SECONDS = 5
PR_SET_PDEATHSIG = 1
PROMPT_HELPERS = {"serving_schema.py", "parallel_schema.py", "extended_schema.py"}

Post = Callable[[dict[str, Any]], dict[str, Any]]


class LlamaServerError(Exception):
    """llama-server failed or answered something this adapter does not accept."""


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self.path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def request_json(path: str, method: str, route: str, body: dict[str, Any] | None = None,
                 timeout: float = REQUEST_TIMEOUT_SECONDS) -> dict[str, Any]:
    connection = UnixHTTPConnection(path, timeout)
    try:
        connection.request(method, route, None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8"),
                           {"Content-Type": "application/json"})
        response = connection.getresponse()
        raw = response.read()
        if response.status != 200:
            raise LlamaServerError(f"status {response.status}")
        value = json.loads(raw)
    finally:
        connection.close()
    if not isinstance(value, dict):
        raise LlamaServerError("invalid response")
    return value


def option_probabilities(question: dict[str, Any], answer: Any) -> dict[str, float]:
    """The probabilities of one llama-server answer, in the order of the question's options."""
    if not isinstance(answer, dict) or answer.get("type") != question["type"]:
        raise LlamaServerError("answer type mismatch")
    if question["type"] == "noul":
        probabilities: Any = {"true": answer.get("noul")}
        keys = ["true"]
    else:
        probabilities = answer.get("probabilities")
        keys = list(question["criteria"]) if question["type"] == "choice" else [
            str(index) for index in range(len(question["criteria"]))]
    if not isinstance(probabilities, dict) or set(probabilities) != set(keys):
        raise LlamaServerError("answer options mismatch")
    if any(type(value) not in (int, float) or not 0 <= value <= 1 for value in probabilities.values()):
        raise LlamaServerError("invalid probability")
    return {key: float(probabilities[key]) for key in keys}


def compose(value: Any) -> Any:
    """NFC text, as the checkpoint's tokenizer makes it. llama.cpp skips that step for this model, so
    an "a" followed by a combining ring, common in text from macOS, would be read as other tokens."""
    if isinstance(value, str):
        # The reference composes after JSON escaping, where "<" and ">" are ASCII escapes.
        return "".join(part if part in ("<", ">") else unicodedata.normalize("NFC", part) for part in re.split("([<>])", value))
    if isinstance(value, dict):
        return {key: compose(item) for key, item in value.items()}
    return [compose(item) for item in value] if isinstance(value, list) else value


class NimbleLlamaBackend:
    def __init__(self, tokenizer: Any, prepare_prompts: Callable[..., Any], post: Post) -> None:
        self.tokenizer = tokenizer
        self.prepare_prompts = prepare_prompts
        self.post = post

    def decide(self, state: str | dict[str, Any], questions: dict[str, dict[str, Any]],
               input_token_limit: int = native.MAX_TOKENS_PER_QUESTION) -> tuple[dict[str, Any], int, int]:
        context = native._state_text(state)
        schema, _ = native._schema_for_nimble(questions)
        # Same non-truncating bound as the PyTorch adapter; the real limit is checked below.
        prepared = self.prepare_prompts(self.tokenizer, context, schema, native.MAX_BODY_BYTES * 8)
        tokens = sum(map(len, prepared.full_ids))
        if max(map(len, prepared.full_ids)) > input_token_limit:
            raise native.ContextLengthExceeded
        # The state goes as the text the reference puts in the prompt, never as JSON that
        # llama-server would serialize in its own way.
        result = self.post(compose({"state": context, "questions": questions}))
        answers, usage = result.get("answers"), result.get("usage")
        if not isinstance(answers, dict) or set(answers) != set(questions) or not isinstance(usage, dict):
            raise LlamaServerError("invalid response")
        if usage.get("input_tokens") != tokens:
            raise LlamaServerError("prompt token count differs from the pinned reference")
        return ({name: native._answer_from_probabilities(question, option_probabilities(question, answers[name]))
                 for name, question in questions.items()},
                tokens, native.shared_prefix_length(prepared.full_ids))


def llama_command(server: Path, gguf: Path, socket_path: str, parallel: int) -> list[str]:
    return [str(server), "--host", socket_path, "-m", str(gguf), "--alias", native.NIMBLE_ID,
            "-ngl", "999", "-fa", "on", "-np", str(parallel), "-c", str(SLOT_CONTEXT * parallel),
            # The checkpoint was trained with the qwen2 text splitting in its own tokenizer.json, while
            # conversion takes the base model's. They differ for scripts such as Thai and Hindi.
            "--override-kv", "tokenizer.ggml.pre=str:qwen2",
            "-b", "2048", "-ub", "2048", "--no-webui"]


def _die_with(parent: int) -> None:
    if ctypes.CDLL(None, use_errno=True).prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0) != 0:
        os._exit(1)
    if os.getppid() != parent:  # the adapter died before the line above took effect
        os._exit(1)


def start_llama_server(command: list[str], socket_path: str, timeout: float = STARTUP_TIMEOUT_SECONDS) -> subprocess.Popen[bytes]:
    # Must be called from the main thread: the parent-death signal follows the starting thread.
    # Its log goes nowhere: a runtime log can hold request text, and shared logs must not.
    parent = os.getpid()
    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, preexec_fn=lambda: _die_with(parent))
    try:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if child.poll() is not None:
                raise LlamaServerError(f"llama-server stopped during startup with code {child.returncode}")
            try:
                request_json(socket_path, "GET", "/health", timeout=5)
                return child
            except (OSError, http.client.HTTPException, LlamaServerError, ValueError):
                time.sleep(0.25)
        raise LlamaServerError("llama-server was not ready in time")
    except BaseException:  # also SIGTERM while the weights load
        stop_child(child)
        raise


def stop_child(child: subprocess.Popen[bytes]) -> None:
    child.terminate()
    try:
        child.wait(STOP_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def exit_with_child(child: subprocess.Popen[bytes], stopping: threading.Event, directory: str) -> None:
    code = child.wait()
    if stopping.is_set():
        return
    print(f"llama-server stopped with code {code}", file=sys.stderr, flush=True)
    shutil.rmtree(directory, ignore_errors=True)
    os._exit(1)


def verify_checkpoint(checkpoint: Path) -> None:
    """The checks of the PyTorch adapter that do not need the weights."""
    contract = json.loads((checkpoint / "schema_config.json").read_text("utf-8"))
    serving = json.loads((checkpoint / "serving_config.json").read_text("utf-8"))
    temperature = json.loads((checkpoint / "temperature_config.json").read_text("utf-8"))["temperature"]
    if contract["max_length"] != native.MAX_TOKENS_PER_QUESTION or temperature != 1.0:
        raise RuntimeError("Nimble serving contract changed")
    if set(serving["source_sha256"]) != PROMPT_HELPERS:
        raise RuntimeError("Nimble package does not pin exactly the known prompt helpers")
    for name, expected in serving["source_sha256"].items():
        if hashlib.sha256((checkpoint / name).read_bytes()).hexdigest() != expected:
            raise RuntimeError("Nimble prompt helper differs from the pinned package")


STARTUP_QUESTIONS: dict[str, dict[str, Any]] = {
    "greeting": {"type": "noul", "instructions": "Is this a greeting?"},
    "language": {"type": "choice", "instructions": "Which language?", "criteria": {"sv": "Svenska", "en": None}},
    "length": {"type": "score", "instructions": "How long is it?", "criteria": ["short", "medium", "long"]},
}


def serve(port: int, child: subprocess.Popen[bytes], stopping: threading.Event, directory: str, backend: NimbleLlamaBackend) -> None:
    # Refuse a runtime or GGUF that counts the prompt tokens or names the options in another way.
    # This cannot tell two sets of weights apart: check the GGUF's SHA256 before promotion.
    backend.decide("Hej <da\u0308r> & \"välkommen\" สวัสดี", STARTUP_QUESTIONS)
    threading.Thread(target=exit_with_child, args=(child, stopping, directory), daemon=True).start()
    HTTPServer(("127.0.0.1", port), native.make_handler(native.NIMBLE_ID, backend)).serve_forever()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, choices=(native.NIMBLE_ID,))
    parser.add_argument("--checkpoint", required=True, type=Path, help="pinned package with tokenizer and prompt helpers")
    parser.add_argument("--gguf", required=True, type=Path)
    parser.add_argument("--llama-server", required=True, type=Path)
    parser.add_argument("--parallel", type=int, default=DEFAULT_PARALLEL)
    parser.add_argument("--port", required=True, type=int)
    args = parser.parse_args()
    if (not args.checkpoint.is_dir() or not args.gguf.is_file() or not args.llama_server.is_file()
            or not 1 <= args.parallel <= native.MAX_QUESTIONS or not 1 <= args.port <= 65535):
        parser.error("checkpoint, gguf and llama-server must exist locally; parallel and port must be valid")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    verify_checkpoint(args.checkpoint)
    sys.path.insert(0, str(args.checkpoint))
    from serving_schema import prepare_prompts  # type: ignore[import-not-found]
    from transformers import AutoTokenizer  # type: ignore[import-not-found]
    tokenizer = AutoTokenizer.from_pretrained(args.checkpoint)

    # SIGTERM must unwind so that the child is stopped and the socket directory is removed.
    signal.signal(signal.SIGTERM, lambda _signum, _frame: sys.exit(0))
    with tempfile.TemporaryDirectory(prefix="nimble-") as directory:
        socket_path = str(Path(directory) / "llama.sock")
        child = start_llama_server(llama_command(args.llama_server, args.gguf, socket_path, args.parallel), socket_path)
        stopping = threading.Event()
        try:
            serve(args.port, child, stopping, directory, NimbleLlamaBackend(
                tokenizer, prepare_prompts, lambda body: request_json(socket_path, "POST", "/v1/systemone", body)))
        finally:
            stopping.set()
            stop_child(child)


if __name__ == "__main__":
    main()
