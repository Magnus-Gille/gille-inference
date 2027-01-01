#!/usr/bin/env python3
"""Make Bespoke-Nimble-9B-Q8_0.gguf, the weight file of this package. Runs on the CPU and offline.

    convert.py --llama-cpp DIR --adapter DIR/Bespoke-Nimble-9B --base DIR --out parameter/Bespoke-Nimble-9B-Q8_0.gguf

It runs the converter of llama.cpp v1.2.0 with two changes: the base model comes from --base instead of a
download, and each LoRA product is computed when its tensor is written instead of all at once. That lowers the
memory need from about 30 GB to about 7 GB. The inputs and the result are checked against fixed SHA256 values.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import runpy
import subprocess
import sys
from pathlib import Path
from typing import Any

LLAMA_CPP_COMMIT = "7b923e60af99239b876f33c192b736623ab573cf"


def pins(text: str) -> dict[str, str]:
    """Lines in sha256sum layout."""
    return {name: digest for digest, name in (line.split() for line in text.strip().splitlines())}


# bespokelabs/Bespoke-Nimble-9B at bd792f44ec8e265be861bfcdf4e05967ffe0e858
ADAPTER = pins("29ef39b072dee97287947455337879c1e916705c2f727287922a2d81f5e2f20a  adapter_model.safetensors")
# Qwen/Qwen3.5-9B at c202236235762e1c871ad0ccb60c8ee5ba337b9a. The converter reads the tokenizer from here.
BASE = pins("""
d0883072e01861ed0b2d47be3c16c36a8e81c224c7ffaa310c6558fb3f932b05  config.json
5f9e4d4901a92b997e463c1f46055088b6cca5ca61a6522d1b9f64c4bb81cb42  tokenizer.json
316230d6a809701f4db5ea8f8fc862bc3a6f3229c937c174e674ff3ca0a64ac8  tokenizer_config.json
ce99b4cb2983d118806ce0a8b777a35b093e2000a503ebde25853284c9dfa003  vocab.json
a9d356d7bdf1ef4949e3e748e95b8e10ad9d4e2e838eddc38a0a7b6b94d1db8d  merges.txt
a4aee8afcf2e0711942cf848899be66016f8d14a889ff9ede07bca099c28f715  chat_template.jinja
26d3539b516be613f39563617cb9d33b3f83d401298125be392c80cefb8f7fe5  model.safetensors.index.json
db6f444b43d318c92f360a13a25561a6a65b10c0631b8ed305a426dbaa6c380e  model.safetensors-00001-of-00004.safetensors
31c7d7e2dd5d207840b31cc59083c8f4c4718959149e0358c0364052bb9a0330  model.safetensors-00002-of-00004.safetensors
7ec36ba3a4176a44c3c0876ad80c56a2f70c84bf008d82e9501df642f17dadec  model.safetensors-00003-of-00004.safetensors
b62b0c4cd7e44edee103ee8f4fe225f246d5e768e07bfd5f25b63a8aa1fdd0c6  model.safetensors-00004-of-00004.safetensors
""")
# Both files were used in our tests. They differ only in the last digits of 27 of the 768 numbers in the small
# `ssm_a` tensors (at most 1.2e-7 of the value), which depend on the PyTorch version and the processor.
RESULTS = {
    "581570422601c2b1d7e4ca215bde8b24c9b6925307f6cf08c616e1999b1ae17a": "the file that was measured",
    "cd71a80a8a5edba9d756b32ac298bfa21fdae266cf93c90820e1e8f164685068": "the file that was tested on a CPU",
}


def sha256(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def check(directory: Path, expected: dict[str, str]) -> None:
    for name, digest in expected.items():
        if not (directory / name).is_file():
            raise SystemExit(f"missing: {directory / name}")
        if sha256(directory / name) != digest:
            raise SystemExit(f"not the pinned file: {directory / name}")


def merge_when_written(lev: Any) -> None:
    """Same arithmetic as the stock mixin, except that nothing is multiplied before it is needed."""

    def modify_tensors(self: Any, data_torch: Any, name: str, bid: int | None) -> Any:
        key = name[name.index("layers."):] if "layers." in name else None
        lora = self.lora.get(key) if key else None
        if lora is not None:
            assert set(lora) == {"A", "B"} and data_torch.shape == (lora["B"].shape[0], lora["A"].shape[1])
            lazy = lev.LazyTorchTensor.from_eager
            data_torch = data_torch.float() + self.lora_scale * (lazy(lora["B"]) @ lazy(lora["A"]))
            self.lora_merged.add(key)
        yield from super(lev._DecisionLoraMixin, self).modify_tensors(data_torch, name, bid)

    lev._DecisionLoraMixin.modify_tensors = modify_tensors


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--llama-cpp", required=True, type=Path, help="git checkout of llama.cpp v1.2.0")
    parser.add_argument("--adapter", required=True, type=Path)
    parser.add_argument("--base", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    args.adapter = args.adapter.resolve()
    # The converter stores the directory name in the file, so another name gives another hash.
    if args.adapter.name != "Bespoke-Nimble-9B" or args.out.exists():
        parser.error("the adapter directory must be named Bespoke-Nimble-9B, and --out must not exist")
    git = ["git", "-C", str(args.llama_cpp)]
    commit = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
    changed = subprocess.run([*git, "status", "--porcelain", "--", "convert_hf_to_gguf.py", "conversion", "gguf-py"],
                             check=True, capture_output=True, text=True).stdout
    if commit != LLAMA_CPP_COMMIT or changed:
        parser.error(f"--llama-cpp must be an unchanged checkout of {LLAMA_CPP_COMMIT}")
    print("checking the inputs", flush=True)
    check(args.adapter, ADAPTER)
    check(args.base, BASE)

    os.environ["HF_HUB_OFFLINE"] = "1"
    import huggingface_hub
    huggingface_hub.snapshot_download = lambda *_args, **_kwargs: str(args.base)
    huggingface_hub.hf_hub_download = lambda _repo, name, **_kwargs: str(args.base / name)
    sys.path.insert(0, str(args.llama_cpp.resolve()))
    import conversion.lev as lev  # type: ignore[import-not-found]
    merge_when_written(lev)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    partial = args.out.with_name(args.out.name + ".partial")
    sys.argv = ["convert_hf_to_gguf.py", str(args.adapter), "--outfile", str(partial), "--outtype", "q8_0"]
    try:
        runpy.run_path(str(args.llama_cpp / "convert_hf_to_gguf.py"), run_name="__main__")
        digest = sha256(partial)
        known = digest in RESULTS
        target = args.out if known else args.out.with_name(args.out.name + ".unverified")
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)
    print(f"{target}: SHA256 {digest}")
    if not known:
        raise SystemExit("This is neither of the two known files. The inputs were right, so the cause is probably another\n"
                         "version of PyTorch or a processor that rounds differently. Use PyTorch 2.16.0 or 2.11.0, or\n"
                         "remove `.unverified` from the name if you accept an untested file.")
    print(RESULTS[digest])


if __name__ == "__main__":
    main()
