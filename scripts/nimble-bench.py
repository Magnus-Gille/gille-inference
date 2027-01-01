#!/usr/bin/env python3
"""Compare the PyTorch and the llama.cpp adapter for Nimble inside one GPU window (INFER-731).

Run it only as the command of `npm run maintenance:gpu` (docs/gpu-window-launcher.md), which gives it
the GPU, a memory cap and an end time. It starts one adapter at a time on loopback, measures it, stops it
and starts the next. It changes no roster entry and sends nothing to the gateway or to llama-swap.

    nimble-bench.py --runtime-python P --checkpoint DIR --gguf F --gguf-sha256 HEX --llama-server S --out NEW_DIR

A third server can take part with `--extra-arm loom='/absolute/launcher --port {port}'`. It must answer
GET /health and POST /v1/systemone like the adapters do. `--arms` picks which ones run, in that order;
the first that answers the test set is what the others are compared with. Three adapters need a longer
window than two, or a lower `--arm-seconds`. To compare another decision model (INFER-823), add it as such an
arm, with `--arm-model NAME=ID` if its server checks the model name. Never put a secret in the command: it is stored in the summary.

`--check` tests the paths and the Python environment and stops; run it before the window opens.
`summary.json` is written after every step, and one failing adapter does not stop the others. Answers go to `<arm>.jsonl`, in the format that
`scripts/decision-sv-eval.ts score` reads. All input is synthetic. Load times are not comparable between
the two: the GGUF was read just before, for its hash, and the other weights may come from disk. The
llama.cpp adapter also answers one request by itself before it is ready, so compare load + first call.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parent.parent
MODEL = "bespoke-nimble-9b"
ADAPTERS = ("pytorch", "llama.cpp")
LLAMA_CPP_COMMIT = "7b923e60af99239b876f33c192b736623ab573cf"
BASE_MODEL = ("Qwen/Qwen3.5-9B", "c202236235762e1c871ad0ccb60c8ee5ba337b9a")
PROMPT_TOKENS = (500, 2000, 7500)  # state and questions together, at least; the contract allows 8,192
QUESTION_COUNTS = (1, 3, 4, 8, 16)
START_SECONDS = 600
CALL_SECONDS = 300
MIB = 1024 * 1024


def post(port: int, body: dict[str, Any]) -> tuple[dict[str, Any], float]:
    request = urllib.request.Request(f"http://127.0.0.1:{port}/v1/systemone", json.dumps(body).encode("utf-8"),
                                     {"Content-Type": "application/json"})
    started = time.perf_counter()
    # No proxy: the request must stay on this machine.
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=CALL_SECONDS) as response:
        value = json.loads(response.read())
    return value, (time.perf_counter() - started) * 1000


def available_mib() -> int:
    for line in Path("/proc/meminfo").read_text("ascii").splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) // 1024
    raise RuntimeError("MemAvailable is missing")


def gpu_mib() -> int:
    """GPU memory in use, both kinds: this machine shares its memory with the GPU."""
    return sum(int(path.read_text("ascii")) for name in ("vram", "gtt")
               for path in Path("/sys/class/drm").glob(f"card*/device/mem_info_{name}_used")) // MIB


class MemoryWatch:
    """Memory above one common starting point, sampled five times a second."""

    def __init__(self) -> None:
        self.start_available, self.start_gpu = available_mib(), gpu_mib()
        self.reset()
        threading.Thread(target=self.watch, daemon=True).start()

    def reset(self) -> None:
        self.available_low, self.gpu_high = available_mib(), gpu_mib()

    def watch(self) -> None:
        while True:
            self.available_low = min(self.available_low, available_mib())
            self.gpu_high = max(self.gpu_high, gpu_mib())
            time.sleep(0.2)

    def result(self) -> dict[str, int]:
        return {"host_peak_mib": self.start_available - self.available_low, "gpu_peak_mib": self.gpu_high - self.start_gpu,
                "start_available_mib": self.start_available, "start_gpu_mib": self.start_gpu}

    def wait_until_released(self, seconds: float = 60) -> int:
        """Memory of a stopped model comes back with a delay. Returns the host memory still missing: other
        programs may have taken it, so only GPU memory stops the next arm."""
        deadline = time.monotonic() + seconds
        while gpu_mib() > self.start_gpu + 512 or available_mib() < self.start_available - 1024:
            if time.monotonic() > deadline:
                if gpu_mib() > self.start_gpu + 512:
                    raise RuntimeError("GPU memory from the previous adapter was not released")
                break
            time.sleep(0.5)
        return self.start_available - available_mib()


def port_is_free(port: int) -> bool:
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def start(command: list[str], port: int, log: Path, cache: Path) -> tuple[subprocess.Popen[bytes], float]:
    if not port_is_free(port):
        raise RuntimeError(f"port {port} is in use")
    started = time.perf_counter()
    # Its own process group, so that stop() also reaches a server behind a wrapper script.
    with log.open("wb") as output:
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=output, stderr=output, start_new_session=True,
                                 env=adapter_environment(cache))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        while time.perf_counter() - started < START_SECONDS:
            if child.poll() is not None:
                raise RuntimeError(f"the adapter stopped with code {child.returncode}; see {log.name}")
            try:
                with opener.open(f"http://127.0.0.1:{port}/health", timeout=5):
                    return child, time.perf_counter() - started
            except (urllib.error.URLError, OSError):
                time.sleep(0.2)
        raise RuntimeError(f"the adapter was not ready within {START_SECONDS} s")
    except BaseException:
        stop(child, port)
        raise


def group_alive(group: int) -> bool:
    try:
        os.killpg(group, 0)
        return True
    except ProcessLookupError:
        return False


def stop(child: subprocess.Popen[bytes], port: int) -> None:
    for number, seconds in ((signal.SIGTERM, 20), (signal.SIGKILL, 10)):
        if group_alive(child.pid):
            os.killpg(child.pid, number)
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            child.poll()  # reap it, or its group never disappears
            if not group_alive(child.pid) and port_is_free(port):
                return
            time.sleep(0.1)
    raise RuntimeError("the adapter could not be stopped")


def questions(count: int) -> dict[str, dict[str, Any]]:
    kinds = ({"type": "noul", "instructions": "Vill avsändaren ha ett svar?"},
             {"type": "choice", "instructions": "Vad handlar texten om?", "criteria": {"arende": "Ett ärende", "info": "Information", "annat": None}},
             {"type": "score", "instructions": "Hur bråttom är det?", "criteria": ["inte alls", "lite", "mycket"]})
    return {f"q{index}": {**kinds[index % 3], "instructions": f"{kinds[index % 3]['instructions']} (fråga {index + 1})"}
            for index in range(count)}


def speed(port: int, filler: str, calls: int, cell_seconds: float, arm_seconds: float, lengths: dict[tuple[int, int], int],
          rows: list[dict[str, Any]], save: Callable[[], None], model: str = MODEL) -> None:
    """Every call has its own first words, so no arm can reuse the state of an earlier call. The first arm
    fills `lengths`, and the others get the same texts even if they count tokens in another way."""
    serial = 0
    deadline = time.monotonic() + arm_seconds

    def ask(characters: int, count: int) -> tuple[dict[str, Any], float]:
        nonlocal serial
        serial += 1
        value, elapsed = post(port, {"model": model, "state": f"Ärende {serial}. {filler[:characters]}", "questions": questions(count)})
        return value["usage"], elapsed

    def prompt_tokens(characters: int, count: int) -> float:
        return ask(characters, count)[0]["input_tokens"] / count

    if not lengths:
        sample = 12_000
        per_character = (prompt_tokens(sample, 1) - prompt_tokens(0, 1)) / sample
        # Every prompt also describes the other questions of the call, so the state must leave room for them.
        overhead = {count: prompt_tokens(0, count) for count in QUESTION_COUNTS}
        lengths.update({(tokens, count): max(0, int((tokens - overhead[count]) / per_character))
                        for tokens in PROMPT_TOKENS for count in QUESTION_COUNTS})
    for tokens in PROMPT_TOKENS:
        for count in QUESTION_COUNTS:
            characters = lengths[tokens, count]
            row: dict[str, Any] = {"target_tokens": tokens, "questions": count, "state_characters": characters}
            rows.append(row)
            if time.monotonic() > deadline:
                row["skipped"] = "out of time or after a timeout"
                continue
            try:
                usage, warm_up = ask(characters, count)
                # A call that already takes longer than the cell may last is its own measurement.
                times = [warm_up] if warm_up > cell_seconds * 1000 else []
                while len(times) < calls and warm_up <= cell_seconds * 1000 and (len(times) < 3 or sum(times) < cell_seconds * 1000):
                    usage, elapsed = ask(characters, count)
                    times.append(elapsed)
            except (OSError, ValueError, KeyError) as error:
                row["error"] = str(error)
                if isinstance(error, TimeoutError) or isinstance(getattr(error, "reason", None), TimeoutError):
                    deadline = 0  # the adapter still works on that call, so the next one would wait for it
            else:
                row.update({"prompt_tokens": round(usage["input_tokens"] / count), "calls": len(times), "usage": usage,
                            "median_ms": round(statistics.median(times), 1), "max_ms": round(max(times), 1)})
            print(f"  {row}", flush=True)
            save()


def answer_test_set(port: int, raw: bytes, runtime: str, out: Path, model: str = MODEL) -> dict[str, dict[str, float]]:
    answers: dict[str, dict[str, float]] = {}
    set_hash = hashlib.sha256(raw).hexdigest()
    with out.open("x", encoding="utf-8") as output:
        for domain in json.loads(raw)["domains"]:
            for case in domain["cases"]:
                value, elapsed = post(port, {"model": model, "state": case["state"], "questions": domain["questions"]})
                for name in domain["questions"]:
                    answer = value["answers"][name]
                    probabilities = ({"false": 1 - answer["noul"], "true": answer["noul"]} if answer["type"] == "noul"
                                     else answer["probabilities"])
                    answers[f"{case['id']}.{name}"] = probabilities
                    output.write(json.dumps({"setSha256": set_hash, "model": model, "runtime": runtime, "mode": "joint",
                                             "caseId": case["id"], "question": name, "probabilities": probabilities,
                                             "callMs": round(elapsed)}, ensure_ascii=False) + "\n")
    return answers


def compare(old: dict[str, dict[str, float]], new: dict[str, dict[str, float]]) -> dict[str, Any]:
    differences = [max(abs(old[key][option] - new[key][option]) for option in old[key]) for key in old]
    return {"answers": len(old), "same_top": sum(max(old[key], key=old[key].__getitem__) == max(new[key], key=new[key].__getitem__) for key in old),
            "median_difference": statistics.median(differences), "max_difference": max(differences)}


def problems(args: argparse.Namespace) -> list[str]:
    """What would waste the window, found before any model is loaded."""
    found = [f"missing: {path}" for path, present in (
        (args.runtime_python, args.runtime_python.is_file()), (args.checkpoint, args.checkpoint.is_dir()),
        (args.gguf, args.gguf.is_file()), (args.llama_server, args.llama_server.is_file())) if not present]
    if found:
        return found
    version = subprocess.run([str(args.llama_server), "--version"], capture_output=True, text=True, timeout=60, check=False)
    if LLAMA_CPP_COMMIT[:7] not in version.stdout + version.stderr:
        found.append("llama-server does not start or is not the pinned commit")
    with args.gguf.open("rb") as weights:
        if hashlib.file_digest(weights, "sha256").hexdigest() != args.gguf_sha256:
            found.append("the GGUF is not the approved file")
    for name, command in args.extra_arm:
        if not (Path(command[0]).is_absolute() and os.access(command[0], os.X_OK)):
            found.append(f"{name}: {command[0]} is not an absolute path to a program")
    if args.out.exists():
        found.append("--out exists already")
    if not port_is_free(args.port):
        found.append(f"port {args.port} is in use")
    return found


def adapter_environment(cache: Path) -> dict[str, str]:
    return {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "XDG_CACHE_HOME": str(cache), "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"}


# Everything the PyTorch adapter loads, short of the GPU: packages, tokenizer, prompt helpers, base weights.
ENVIRONMENT_CHECK = """
import json, sys
from pathlib import Path
import peft, torch, transformers
from huggingface_hub import snapshot_download
checkpoint, repo, revision = sys.argv[1:]
sys.path.insert(0, checkpoint)
import inference, serving_schema
transformers.AutoTokenizer.from_pretrained(checkpoint)
base = Path(snapshot_download(repo, revision=revision, local_files_only=True))
index = json.loads((base / "model.safetensors.index.json").read_text())
sizes = [(base / name).stat().st_size for name in ("config.json", *set(index["weight_map"].values()))]
if sum(sizes) < index["metadata"]["total_size"]:
    raise RuntimeError("the base weights are incomplete")
"""
# The llama.cpp adapter needs only this much.
TOKENIZER_CHECK = """
import sys, transformers
sys.path.insert(0, sys.argv[1])
import serving_schema
transformers.AutoTokenizer.from_pretrained(sys.argv[1])
"""


def python_problem(python: Path, checkpoint: Path, cache: Path, pytorch: bool = True) -> str | None:
    if pytorch and "HF_HOME" not in os.environ:
        return "HF_HOME is not set"
    result = subprocess.run([str(python), "-c", ENVIRONMENT_CHECK if pytorch else TOKENIZER_CHECK, str(checkpoint), *BASE_MODEL], capture_output=True, text=True,
                            timeout=180, check=False, env=adapter_environment(cache))
    return None if result.returncode == 0 else "the runtime Python is not ready: " + (result.stderr.strip().splitlines() or ["no message"])[-1]


def extra_arm(text: str) -> tuple[str, list[str]]:
    name, _, command = text.partition("=")
    words = shlex.split(command)
    if not re.fullmatch(r"[a-z][a-z0-9.-]{0,20}", name) or name in ADAPTERS or "{port}" not in command or not words:
        raise argparse.ArgumentTypeError("must be name=/absolute/command with {port} in it, and a new name")
    return name, words


def arm_model(text: str) -> tuple[str, str]:
    name, _, model = text.partition("=")
    if not name or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", model):
        raise argparse.ArgumentTypeError("must be name=model-id")
    return name, model


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--runtime-python", required=True, type=Path)
    parser.add_argument("--checkpoint", required=True, type=Path)
    parser.add_argument("--gguf", required=True, type=Path)
    parser.add_argument("--gguf-sha256", required=True)
    parser.add_argument("--llama-server", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path, help="a directory that does not exist yet")
    parser.add_argument("--port", type=int, default=18731)
    parser.add_argument("--calls", type=int, default=20, help="most warm calls per cell")
    parser.add_argument("--cell-seconds", type=float, default=15, help="stop a cell after this long, but not before three calls")
    parser.add_argument("--arm-seconds", type=float, default=720, help="start no new cell of an adapter after this long")
    parser.add_argument("--extra-arm", type=extra_arm, action="append", default=[], metavar="NAME=COMMAND")
    parser.add_argument("--arm-model", type=arm_model, action="append", default=[], metavar="NAME=ID",
                        help=f"model name to send to that --extra-arm; default: {MODEL}")
    parser.add_argument("--arms", help="comma list of the adapters to run; default: all")
    parser.add_argument("--check", action="store_true", help="only test that everything is in place")
    args = parser.parse_args()
    known = [*ADAPTERS, *(name for name, _ in args.extra_arm)]
    chosen = known if args.arms is None else args.arms.split(",")
    if len(set(known)) != len(known) or len(set(chosen)) != len(chosen) or not set(chosen) <= set(known):
        parser.error(f"--arms must name each adapter at most once, from: {', '.join(known)}")
    models = dict(args.arm_model)
    if len(models) != len(args.arm_model) or not set(models) <= {name for name, _ in args.extra_arm}:
        parser.error("--arm-model must name each --extra-arm at most once")
    for name in chosen:
        if name not in ADAPTERS and name not in models:
            print(f"{name}: results are labelled {MODEL}; use --arm-model for another model", file=sys.stderr)
    found = problems(args)
    if args.check and not found:
        found = [problem for problem in (python_problem(args.runtime_python, args.checkpoint, args.out / "cache", "pytorch" in chosen),) if problem]
    if found:
        parser.error("; ".join(found))
    if args.check:
        print("ready")
        return
    args.out.mkdir(parents=True)
    signal.signal(signal.SIGTERM, lambda _signum, _frame: sys.exit(143))
    raw = (ROOT / "benchmarks/decision-sv/v1.json").read_bytes()
    filler = " ".join(case["state"] for domain in json.loads(raw)["domains"] for case in domain["cases"])
    filler *= 1 + 60_000 // len(filler)
    common = ["--model", MODEL, "--checkpoint", str(args.checkpoint), "--port", str(args.port)]
    arms = {
        "pytorch": [str(args.runtime_python), str(ROOT / "scripts/systemone-native-server.py"), *common],
        "llama.cpp": [str(args.runtime_python), str(ROOT / "scripts/systemone-nimble-llama.py"), *common,
                      "--gguf", str(args.gguf), "--llama-server", str(args.llama_server)],
        **{name: [word.replace("{port}", str(args.port)) for word in command] for name, command in args.extra_arm},
    }
    summary: dict[str, Any] = {"gguf_sha256": args.gguf_sha256, "reference": None, "arms": {}, "comparisons": {}}
    answers: dict[str, dict[str, dict[str, float]]] = {}
    lengths: dict[tuple[int, int], int] = {}
    memory = MemoryWatch()

    def save() -> None:
        partial = args.out / "summary.json.partial"
        partial.write_text(json.dumps(summary, indent=2) + "\n", "utf-8")
        partial.replace(args.out / "summary.json")

    for name in chosen:
        command = arms[name]
        print(name, flush=True)
        model = models.get(name, MODEL)
        arm: dict[str, Any] = {"command": command, "model": model, "speed": []}
        summary["arms"][name] = arm
        try:
            arm["host_missing_before_mib"] = memory.wait_until_released()
            memory.reset()
            child, load_seconds = start(command, args.port, args.out / f"{name}.log", args.out / "cache")
            try:
                _, first_ms = post(args.port, {"model": model, "state": filler[:600], "questions": questions(3)})
                arm.update({"load_seconds": round(load_seconds, 1), "first_call_ms": round(first_ms, 1)})
                # The test set first: it decides more than the speed table if the window ends early.
                answers[name] = answer_test_set(args.port, raw, name, args.out / f"{name}.jsonl", model)
                reference = summary["reference"] = summary["reference"] or name
                if name != reference:
                    summary["comparisons"][name] = compare(answers[reference], answers[name])
                save()
                speed(args.port, filler, args.calls, args.cell_seconds, args.arm_seconds, lengths, arm["speed"], save, model)
                if child.poll() is not None:
                    raise RuntimeError(f"the adapter stopped with code {child.returncode} during the measurement")
            finally:
                arm["memory"] = memory.result()
                stop(child, args.port)
        except Exception as error:  # the other adapters are still worth measuring
            arm["error"] = f"{type(error).__name__}: {error}"
            print(f"  {arm['error']}", file=sys.stderr, flush=True)
        finally:
            save()
    print(json.dumps(summary["comparisons"]), flush=True)
    if any("error" in arm or any("error" in row for row in arm["speed"]) for arm in summary["arms"].values()):
        sys.exit(1)


if __name__ == "__main__":
    main()
