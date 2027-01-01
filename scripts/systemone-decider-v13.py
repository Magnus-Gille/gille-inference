#!/usr/bin/env python3
"""Loopback System One adapter for Perplexity Decider v1.3 in PyTorch (INFER-823). For measurements only.

    systemone-decider-v13.py --checkpoint DIR --port N [--mode isolated] [--check]

v1.3 is not the v1 format that systemone-native-server.py serves: its full-attention layers read the whole
prompt in both directions, and each answer is read at a marker token. llama.cpp 1.2.0 converts only the v1
format, so a v1.3 GGUF made with it answers wrongly without an error. This adapter therefore uses the package's
own code, from `source/src` in the checkpoint.

`separate` reads the state once per question and is how the publisher measured the model. `isolated` reads it
once per request, which is faster with several questions. `locate-span/` is not needed.
`--check` tests the files and packages without a GPU. Nothing is downloaded.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
from http.server import HTTPServer
from pathlib import Path
from typing import Any

_SPEC = importlib.util.spec_from_file_location(
    "systemone_native_server", Path(__file__).resolve().with_name("systemone-native-server.py"))
assert _SPEC and _SPEC.loader
native = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(native)

MODEL_ID = "pplx-decider-v1.3-27b"


class DeciderV13Backend:
    def __init__(self, decider: Any, too_long: type[Exception]) -> None:
        self.decider = decider
        self.too_long = too_long

    def decide(self, state: str | dict[str, Any], questions: dict[str, dict[str, Any]],
               input_token_limit: int = native.MAX_TOKENS_PER_QUESTION) -> tuple[dict[str, Any], int]:
        # The handler refuses a limit for every model but Nimble, so the value is always the contract's maximum.
        try:
            result = self.decider.decide({"state": state, "questions": questions})
        except self.too_long as exc:
            raise native.ContextLengthExceeded from exc
        return result["answers"], result["usage"]["input_tokens"]


def missing_files(checkpoint: Path) -> list[str]:
    """Files that are absent, and weight files that are shorter than the index says in total."""
    names = ["config.json", "decision_config.json", "joint_config.json", "readout.safetensors", "tokenizer.json",
             "tokenizer_config.json", "chat_template.jinja", "processor_config.json",
             "source/src/pplx_decider/model.py", "model.safetensors.index.json"]
    absent = [name for name in names if not (checkpoint / name).is_file()]
    if absent:
        return absent
    index = json.loads((checkpoint / "model.safetensors.index.json").read_text("utf-8"))
    shards = sorted(set(index["weight_map"].values()))
    absent = [name for name in shards if not (checkpoint / name).is_file()]
    if not absent and sum((checkpoint / name).stat().st_size for name in shards) < index["metadata"]["total_size"]:
        return ["part of the weights"]
    return absent


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--checkpoint", required=True, type=Path)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--mode", choices=("separate", "isolated"), default="separate")
    parser.add_argument("--check", action="store_true", help="only test that the files and packages are in place")
    args = parser.parse_args()
    absent = missing_files(args.checkpoint)
    if absent:
        parser.error(f"missing in the checkpoint: {', '.join(absent)}")
    if not args.check and not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"
    sys.path.insert(0, str(args.checkpoint / "source" / "src"))
    from pplx_decider.model import Decider  # type: ignore[import-not-found]
    from pplx_decider.protocol import LengthError  # type: ignore[import-not-found]
    if args.check:
        import transformers
        processor = transformers.AutoProcessor.from_pretrained(str(args.checkpoint))
        processor.apply_chat_template([{"role": "user", "content": [{"type": "text", "text": "x"}]}], tokenize=False)
        print("ready")
        return
    import torch
    if torch.version.hip is None or not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise RuntimeError("this adapter requires an AMD ROCm device with BF16 support")
    decider = Decider.from_pretrained(args.checkpoint, device="cuda", mode=args.mode,
                                      max_length=native.MAX_TOKENS_PER_QUESTION, locate=False)
    backend = DeciderV13Backend(decider, LengthError)
    HTTPServer(("127.0.0.1", args.port), native.make_handler(MODEL_ID, backend)).serve_forever()


if __name__ == "__main__":
    main()
