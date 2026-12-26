#!/usr/bin/env python3
"""Write the pinned manifest of a published AMD Loom package (INFER-537).

Reads one Hugging Face package at a fixed revision and writes deploy/canary/loom/<name>.json for one
of its presets: every file the engine may open, with size, sha256 and a revision-pinned URL. Small
files are downloaded and hashed; weights are pinned from the package's lock file after comparing it
with the hashes Hugging Face reports for the weight repository. The SDK block is copied from an
existing reviewed manifest, so all packages run the same engine build.

A person reviews the output like any other pin. Nothing is staged or started.

Usage: pin-loom-package.py --package loom-fun/<repo> --revision <40 hex> --preset <name>
           --sdk-from deploy/canary/loom/<existing>.json --out deploy/canary/loom/<name>.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

HUB = "https://huggingface.co"
CARD_FILES = {"model.json", "llm_config.json", "tokenizer.json"}


def get(path: str) -> bytes:
    for attempt in range(6):
        try:
            with urllib.request.urlopen(f"{HUB}/{urllib.parse.quote(path, safe='/?=&')}", timeout=60) as response:
                return response.read()
        except OSError as error:
            if attempt == 5:
                raise SystemExit(f"{path}: {error}") from error
            time.sleep(2**attempt)
    raise AssertionError


def tree(repo: str, revision: str, directory: str = "", recursive: bool = False) -> list[dict]:
    path = f"api/models/{repo}/tree/{revision}/{directory}".rstrip("/") + ("?recursive=1" if recursive else "")
    return [f for f in json.loads(get(path)) if f["type"] == "file"]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("--package", "--revision", "--preset", "--sdk-from", "--out"):
        parser.add_argument(name, required=True)
    args = parser.parse_args()
    if re.fullmatch(r"[0-9a-f]{40}", args.revision) is None:
        parser.error("--revision must be a full commit")

    def small(entry: dict) -> dict:
        path = f"{args.package}/resolve/{args.revision}/{entry['path']}"
        data = get(path)
        ok = (hashlib.sha256(data).hexdigest() == entry["lfs"]["oid"] if "lfs" in entry
              else hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest() == entry["oid"])
        if len(data) != entry["size"] or not ok:
            raise SystemExit(f"{entry['path']} does not match the repository's own hash")
        return {"path": f"package/{entry['path']}", "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "url": f"{HUB}/{path}"}

    wanted = [f for f in tree(args.package, args.revision, recursive=True) if f["path"].startswith("program/") or f["path"].endswith((".loom", ".loombc")) or f["path"] in CARD_FILES]
    with ThreadPoolExecutor(6) as pool:
        files = list(pool.map(small, wanted))

    card, lock = (json.loads(get(f"{args.package}/raw/{args.revision}/{name}")) for name in ("model.json", "model.json.lock"))
    preset = card["presets"][args.preset]
    pins = {f["origin"]: f for f in lock["files"]}
    parameters = card["variants"][preset["variant"]]["services"][preset["service"]]["parameters"]
    for part in parameters.values():
        for weight in part["files"]:
            origin, name = weight["origin"].removeprefix("@").split("/", 1)
            source, pin = lock["origins"][origin], pins[weight["origin"]]
            repo, revision = source["requested"]["repository"], source["resolved"]["revision"]
            parent = str(PurePosixPath(name).parent)
            listed = next(f for f in tree(repo, revision, "" if parent == "." else parent) if f["path"] == name)
            if (listed["lfs"]["oid"], listed["size"]) != (pin["sha256"], pin["size"]):
                raise SystemExit(f"{name}: the lock file and the weight repository disagree")
            files.append({"path": f"package/{weight['path']}", "bytes": pin["size"], "sha256": pin["sha256"], "url": f"{HUB}/{repo}/resolve/{revision}/{name}"})

    present = {f["path"].removeprefix("package/") for f in files}
    missing = set(re.findall(r'"([^"]+\.loom(?:bc)?)"', json.dumps(card["programs"][preset["programs"]]))) - present
    if missing:
        raise SystemExit(f"the preset's programs name files that are not pinned: {sorted(missing)[:5]}")
    base = json.loads(Path(args.sdk_from).read_text())
    engine = [f for f in base["files"] if f["path"].startswith("bin/")]
    text = json.dumps({"preset": args.preset, "sdk": base["sdk"], "files": engine + sorted(files, key=lambda f: f["path"])}, indent=2) + "\n"
    Path(args.out).write_text(text)
    total = sum(f["bytes"] for f in engine + files)
    print(f"{args.out}: {len(engine) + len(files)} files, {total / 1e9:.1f} GB, sha256 {hashlib.sha256(text.encode()).hexdigest()}")


if __name__ == "__main__":
    main()
