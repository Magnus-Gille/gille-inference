#!/usr/bin/env python3
"""Loopback System One adapter that serves Nimble from AMD Loom (INFER-749).

It keeps the customer contract of systemone-native-server.py, like systemone-nimble-llama.py does for
llama.cpp. The package in experiments/loom-nimble takes token IDs, not text: the prompts are made here
with the checkpoint's own pinned helpers, so Loom neither tokenizes nor sees a prompt template. The
text that all questions share is sent once and read once.

loom-serve's HTTP listener also carries unauthenticated model administration, so it only gets a UNIX
socket in a private directory. loom-serve keeps running after its model has failed; this process then
stops it and exits, so that llama-swap starts a fresh one. Loom compiles the GPU code at every start. Needs `transformers`, not PyTorch.
"""

from __future__ import annotations

import argparse
import http.client
import importlib.util
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable

_SPEC = importlib.util.spec_from_file_location(
    "systemone_nimble_llama", Path(__file__).resolve().with_name("systemone-nimble-llama.py"))
assert _SPEC and _SPEC.loader
llama = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(llama)
native = llama.native

# As in deploy/loom-server.py: poll for 4.3 s after the last completion.
DEVICE = "amdgpu://?completion_spin_ns=4294967295"
LOOM_MODEL = "bespokelabs/Bespoke-Nimble-9B"
# Limits of the package (experiments/loom-nimble/control.loom).
MIN_SHARED_TOKENS = 16
MAX_ENDING_TOKENS = 2048
# The largest measured request took 4.7 s. A GPU that hangs reports no error, so only a limit ends the wait.
# The start-up question gets the longer start-up limit: Loom may read the weights from disk first then.
REQUEST_TIMEOUT_SECONDS = 120

Prompt = tuple[str, list[int], list[int]]  # question name, prompt tokens, candidate tokens


class LoomServerError(Exception):
    """loom-serve failed or answered something this adapter does not accept."""


def plan_requests(prompts: list[Prompt]) -> list[tuple[int, list[Prompt]]]:
    """Groups of prompts, each with the length of the beginning that the group shares.

    Every prompt keeps at least one token of its own. A prompt whose own part is longer than the
    package reads as one ending goes alone, with everything but its last token as the beginning.
    """
    groups: list[tuple[int, list[Prompt]]] = []
    while prompts:
        ids = [prompt[1] for prompt in prompts]
        shared = min(native.shared_prefix_length(ids), min(map(len, ids)) - 1)
        long = [prompt for prompt in prompts if len(prompt[1]) - shared > MAX_ENDING_TOKENS]
        if not long:
            groups.append((shared, prompts))
            break
        groups += [(len(prompt[1]) - 1, [prompt]) for prompt in long]
        prompts = [prompt for prompt in prompts if prompt not in long]
    if any(shared < MIN_SHARED_TOKENS for shared, _ in groups):
        raise LoomServerError("prompt has no common beginning")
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
        answer = answers.get(f"q{index}")
        values = answer.get("probabilities") if isinstance(answer, dict) else None
        if not isinstance(values, dict) or set(values) != {str(token) for token in candidates}:
            raise LoomServerError("answer options mismatch")
        ordered = [values[str(token)] for token in candidates]
        if any(type(value) not in (int, float) or not 0 <= value <= 1 for value in ordered):
            raise LoomServerError("invalid probability")
        result[name] = [float(value) for value in ordered]
    return result


class NimbleLoomBackend:
    def __init__(self, tokenizer: Any, prepare_prompts: Callable[..., Any], post: Callable[[dict[str, Any]], dict[str, Any]]) -> None:
        self.tokenizer = tokenizer
        self.prepare_prompts = prepare_prompts
        self.post = post

    def decide(self, state: str | dict[str, Any], questions: dict[str, dict[str, Any]],
               input_token_limit: int = native.MAX_TOKENS_PER_QUESTION) -> tuple[dict[str, Any], int, int]:
        schema, _ = native._schema_for_nimble(questions)
        # Same non-truncating bound as the PyTorch adapter; the real limit is checked below.
        prepared = self.prepare_prompts(self.tokenizer, native._state_text(state), schema, native.MAX_BODY_BYTES * 8)
        if max(map(len, prepared.full_ids)) > input_token_limit:
            raise native.ContextLengthExceeded
        names = list(prepared.names)
        if names != list(questions):
            raise LoomServerError("prompt helper changed the order of the questions")
        values: dict[str, list[float]] = {}
        for shared, prompts in plan_requests(list(zip(names, prepared.full_ids, prepared.candidate_ids))):
            values.update(loom_probabilities(shared, prompts, self.post(loom_request(shared, prompts))))
        answers = {}
        for name, choices in zip(names, prepared.choices):
            if questions[name]["type"] == "noul":
                keys = ["true" if choice in (True, "true") else "false" for choice in choices]
            else:
                keys = [str(choice) for choice in choices]
            answers[name] = native._answer_from_probabilities(questions[name], dict(zip(keys, values[name], strict=True)))
        return answers, sum(map(len, prepared.full_ids)), native.shared_prefix_length(prepared.full_ids)


def loom_command(server: Path, package: Path, socket_path: str, memory_gib: int) -> list[str]:
    return [str(server), f"--device={DEVICE}", f"--memory_bytes={memory_gib}gib", "--model_capacity=1",
            "--heartbeat_ms=0", f"--listen=unix:{socket_path}", f"--model={package / 'model.json'}"]


def registration(socket_path: str) -> str:
    """State of the only model, such as preparing, ready or failed; empty when the server does not answer."""
    try:
        rows = llama.request_json(socket_path, "GET", "/v1/status", timeout=5).get("data") or [{}]
        return str((rows[0].get("loom") or {}).get("registration", ""))
    except (OSError, http.client.HTTPException, llama.LlamaServerError, ValueError, AttributeError, LookupError, TypeError):
        return ""


def healthy(socket_path: str) -> bool:
    """Whether loom-serve still offers the model. A model that failed a moment ago can still be registered as ready."""
    try:
        llama.request_json(socket_path, "GET", "/health", timeout=5)
        return True
    except (OSError, http.client.HTTPException, llama.LlamaServerError, ValueError):
        return False


def start_loom_server(command: list[str], socket_path: str, home: str,
                      timeout: float = llama.STARTUP_TIMEOUT_SECONDS) -> subprocess.Popen[bytes]:
    # Must be called from the main thread: the parent-death signal follows the starting thread.
    # Its log goes nowhere: a runtime log can hold request text, and shared logs must not.
    parent = os.getpid()
    child = subprocess.Popen(command, env={"HOME": home, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             preexec_fn=lambda: llama._die_with(parent))
    try:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if child.poll() is not None:
                raise LoomServerError(f"loom-serve stopped during startup with code {child.returncode}")
            if healthy(socket_path):
                return child
            if registration(socket_path) in ("failed", "release_failed"):
                raise LoomServerError("loom-serve could not load the package")
            time.sleep(0.25)
        raise LoomServerError("loom-serve was not ready in time")
    except BaseException:  # also SIGTERM while the weights load
        llama.stop_child(child)
        raise


def make_post(socket_path: str, child: subprocess.Popen[bytes]) -> Callable[[dict[str, Any]], dict[str, Any]]:
    limit = llama.STARTUP_TIMEOUT_SECONDS

    def post(body: dict[str, Any]) -> dict[str, Any]:
        nonlocal limit
        try:
            response = llama.request_json(socket_path, "POST", "/v1/systemone", body, limit)
            limit = REQUEST_TIMEOUT_SECONDS
            return response
        except Exception as error:
            # A refused request leaves the model healthy. Anything else, such as a timeout or a model that is
            # being retired, would fail every later request too. The delay lets this one get its 503.
            if not isinstance(error, llama.LlamaServerError) or not healthy(socket_path):
                threading.Timer(0.5, child.kill).start()
            raise
    return post


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, choices=(native.NIMBLE_ID,))
    parser.add_argument("--checkpoint", required=True, type=Path, help="pinned package with tokenizer and prompt helpers")
    parser.add_argument("--package", required=True, type=Path, help="directory made by experiments/loom-nimble/build-package.py")
    parser.add_argument("--loom-serve", required=True, type=Path)
    parser.add_argument("--memory-gib", type=int, default=15, help="limit for weights, saved states and workspace")
    parser.add_argument("--port", required=True, type=int)
    args = parser.parse_args()
    if (not args.checkpoint.is_dir() or not (args.package / "model.json").is_file() or not args.loom_serve.is_file()
            or not 11 <= args.memory_gib <= 32 or not 1 <= args.port <= 65535):
        parser.error("checkpoint, package and loom-serve must exist locally; memory-gib and port must be valid")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    llama.verify_checkpoint(args.checkpoint)
    sys.path.insert(0, str(args.checkpoint))
    from serving_schema import prepare_prompts  # type: ignore[import-not-found]
    from transformers import AutoTokenizer  # type: ignore[import-not-found]
    tokenizer = AutoTokenizer.from_pretrained(args.checkpoint)

    # SIGTERM must unwind so that the child is stopped and the socket directory is removed.
    signal.signal(signal.SIGTERM, lambda _signum, _frame: sys.exit(0))
    with tempfile.TemporaryDirectory(prefix="nimble-") as directory:
        socket_path = str(Path(directory) / "loom.sock")
        child = start_loom_server(loom_command(args.loom_serve, args.package, socket_path, args.memory_gib),
                                  socket_path, directory)
        stopping = threading.Event()
        try:
            # Answers a start-up question first, so a broken package never becomes healthy.
            llama.serve(args.port, child, stopping, directory,
                        NimbleLoomBackend(tokenizer, prepare_prompts, make_post(socket_path, child)))
        finally:
            stopping.set()
            llama.stop_child(child)


if __name__ == "__main__":
    main()
