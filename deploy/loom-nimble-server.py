#!/usr/bin/python3 -I
"""Reviewed llama-swap launcher for Nimble on AMD Loom (INFER-731).

Installed as loom-server.py by scripts/install-loom-runtime.py in a root-owned release directory,
beside manifest.json and tree/ as described in loom-server.py. Here tree/package/ also holds

    adapter/      our System One adapter and the two scripts it loads
    checkpoint/   tokenizer and prompt helpers of the pinned Nimble package, without its weights

so everything but the Python environment is pinned by the manifest. The adapter starts loom-serve on
a UNIX socket and answers on loopback. This process only checks its arguments and becomes the adapter.
--model and --served-model-name tell the gateway which weights and model id the entry serves.

--check loads the tokenizer and exits: no GPU, no weights, no port. Run it as the service account
before the window, to see that the Python environment works with this release.
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

MODEL_ID = "bespoke-nimble-9b"


def check(checkpoint: Path) -> None:
    """Runs in the Python environment, not in the system's Python."""
    sys.dont_write_bytecode = True  # as root it would add files that the manifest does not pin
    os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"
    sys.path.insert(0, str(checkpoint))
    from serving_schema import prepare_prompts  # type: ignore[import-not-found]
    from transformers import AutoTokenizer  # type: ignore[import-not-found]
    question = {"q": {"type": "boolean", "description": "Is this a greeting?"}}
    prompts = prepare_prompts(AutoTokenizer.from_pretrained(checkpoint), "Hej", question, 8192)
    print("ready:", len(prompts.full_ids[0]), "tokens")


def main() -> None:
    if sys.argv[1:] == ["--check-inside"]:
        check(Path(__file__).resolve().parent / "tree/package/checkpoint")
        return
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int)
    parser.add_argument("--model", type=Path, help="the GGUF inside this release")
    parser.add_argument("--served-model-name", choices=(MODEL_ID,))
    parser.add_argument("--python", required=True, type=Path, help="root-owned Python with transformers")
    parser.add_argument("--memory-gib", type=int)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    package = Path(__file__).resolve().parent / "tree/package"
    checkpoint = package / "checkpoint"
    if args.check:
        os.execv(args.python, [str(args.python), str(Path(__file__).resolve()), "--check-inside"])
    if None in (args.port, args.model, args.served_model_name, args.memory_gib):
        parser.error("--port, --model, --served-model-name and --memory-gib are required to serve")
    if args.model.parent != package / "parameter" or not args.model.is_file():
        parser.error("--model must be the GGUF in this release")
    os.execv(args.python, [
        str(args.python), str(package / "adapter/systemone-nimble-loom.py"), "--model", MODEL_ID,
        "--checkpoint", str(checkpoint), "--package", str(package),
        "--loom-serve", str(package.parent / "bin/loom-serve"),
        "--memory-gib", str(args.memory_gib), "--port", str(args.port),
    ])


if __name__ == "__main__":
    main()
