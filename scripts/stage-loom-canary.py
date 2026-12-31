#!/usr/bin/env python3
"""Stage the pinned AMD Loom tree for a release canary (INFER-537).

Reads the reviewed canary config and its Loom manifest, then builds <root>/bin and <root>/package
with exactly the pinned files: SDK files from the pinned wheel, model files by hard link from an
existing local copy when its size and sha256 match, otherwise by download from a pinned URL. A
changed package (INFER-693) also has files from this repository and one table generated from the
package's own tokenizer. Every
file is verified before it is moved into place. A second run keeps verified files and fetches only
what is missing. It starts nothing, loads no model and removes nothing but its own partial files.

The free-space floor is checked against the bytes still to write before the first one starts.

A config with a second tree (loomBaseline) needs both staged. Stage that one first, with --baseline: the
changed tree then links its unchanged files instead of downloading them again.

A release that no canary measures (Nimble, INFER-731) is staged from its manifest alone, with --manifest.

Usage: stage-loom-canary.py [--repo DIR] [--min-free-gb 60] [--dry-run] [--baseline] CONFIG
       stage-loom-canary.py [--repo DIR] [--min-free-gb 60] [--dry-run] --manifest FILE SHA256 ROOT
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

REPO_FILE = re.compile(r"deploy/canary/loom/[A-Za-z0-9._/-]+|scripts/systemone-[a-z-]+\.py")
# Script, the staged file it reads (or None when reading upstream linkFrom/url), and its options.
GENERATORS = {
    "constraint-vocabulary": ("scripts/loom-constraint-vocabulary.py", "package/tokenizer.json", ()),
    "constraint-vocabulary-tools": ("scripts/loom-constraint-vocabulary.py", "package/tokenizer.json", ("--tool-call",)),
    "constraint-vocabulary-glimmer15": ("scripts/loom-constraint-vocabulary.py", "package/tokenizer.json", ("--profile", "glimmer15", "--tool-call")),
    "patch-glimmer15-llm": ("scripts/loom-patch-glimmer-llm.py", None, ()),
}
ALLOWED_HOSTS = {"files.pythonhosted.org", "huggingface.co"}
CHUNK = 8 * 1024 * 1024


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def matches(path: Path, size: int, digest: str) -> bool:
    return path.is_file() and not path.is_symlink() and path.stat().st_size == size and sha256(path) == digest


def safe_target(root: Path, name: str) -> Path:
    parts = PurePosixPath(name)
    if parts.is_absolute() or ".." in parts.parts or not re.fullmatch(r"(?:bin|package)/[A-Za-z0-9._/-]+", name):
        raise SystemExit(f"unsafe path in the manifest: {name}")
    return root / name


def download(url: str, target: Path, size: int | None, digest: str) -> None:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS:
        raise SystemExit(f"refusing to download from {parsed.hostname}")
    partial = target.with_name(target.name + ".partial")
    seen, total = hashlib.sha256(), 0
    try:
        with urllib.request.urlopen(url, timeout=120) as response, partial.open("wb") as out:
            while chunk := response.read(CHUNK):
                total += len(chunk)
                if size is not None and total > size:
                    raise SystemExit(f"{target.name} is larger than the manifest says")
                seen.update(chunk)
                out.write(chunk)
        if (size is not None and total != size) or seen.hexdigest() != digest:
            raise SystemExit(f"{target.name} does not match its pinned size and sha256")
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def from_wheel(wheel: Path, member: str, target: Path, size: int, digest: str) -> None:
    partial = target.with_name(target.name + ".partial")
    try:
        with zipfile.ZipFile(wheel) as archive, archive.open(member) as source, partial.open("wb") as out:
            while chunk := source.read(CHUNK):
                out.write(chunk)
        if not matches(partial, size, digest):
            raise SystemExit(f"{target.name} from the wheel does not match its pinned size and sha256")
        partial.chmod(0o555 if target.name == "loom-serve" else 0o444)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def write_checked(target: Path, size: int, digest: str, produce) -> None:
    partial = target.with_name(target.name + ".partial")
    try:
        produce(partial)
        if not matches(partial, size, digest):
            raise SystemExit(f"{target.name} does not match its pinned size and sha256")
        partial.chmod(0o444)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def generate(repo: Path, root: Path, entry: dict, partial: Path) -> None:
    script, source, options = GENERATORS[entry["generator"]]
    if source is not None:
        subprocess.run([sys.executable, "-I", str(repo / script), str(root / source), str(partial), *options], check=True, stdout=subprocess.DEVNULL)
        return
    upstream = partial.with_name(partial.name + ".upstream")
    try:
        link_from = entry.get("linkFrom")
        up_bytes = entry["upstreamBytes"]
        up_sha = entry["upstreamSha256"]
        if link_from and matches(Path(link_from), up_bytes, up_sha):
            src_path = Path(link_from)
        elif "url" in entry:
            download(entry["url"], upstream, up_bytes, up_sha)
            src_path = upstream
        else:
            raise SystemExit(f"{entry['path']}: upstream source missing for generator {entry['generator']}")
        subprocess.run([sys.executable, "-I", str(repo / script), str(src_path), str(partial), *options], check=True, stdout=subprocess.DEVNULL)
    finally:
        upstream.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("config", nargs="?")
    parser.add_argument("--manifest", nargs=3, metavar=("FILE", "SHA256", "ROOT"))
    parser.add_argument("--repo", default=str(Path(__file__).resolve().parent.parent))
    parser.add_argument("--min-free-gb", type=float, default=60.0)
    parser.add_argument("--dry-run", action="store_true", help="report what is present, linkable or missing; write nothing")
    parser.add_argument("--baseline", action="store_true", help="stage the config's loomBaseline tree")
    args = parser.parse_args()

    repo = Path(args.repo)
    if (args.config is None) == (args.manifest is None) or (args.manifest and args.baseline):
        parser.error("give either a config or --manifest")
    if args.manifest:
        config = {"loom": dict(zip(("manifest", "manifestSha256", "root"), args.manifest))}
    else:
        config = json.loads((repo / args.config).read_text())
    if args.baseline and "loomBaseline" not in config:
        raise SystemExit("the config has no loomBaseline")
    loom = config["loomBaseline" if args.baseline else "loom"]
    manifest_path = repo / loom["manifest"]
    if sha256(manifest_path) != loom["manifestSha256"]:
        raise SystemExit("the Loom manifest sha256 does not match the config")
    manifest = json.loads(manifest_path.read_text())
    root = Path(loom["root"])

    plan, to_fetch = [], 0
    for entry in manifest["files"]:
        target = safe_target(root, entry["path"])
        size, digest = entry["bytes"], entry["sha256"]
        if matches(target, size, digest):
            action = "present"
        elif target.exists() or target.is_symlink():
            raise SystemExit(f"{target} exists with other content; look at it before anything replaces it")
        elif "wheelMember" in entry:
            action = "wheel"
            to_fetch += size
        elif "repoFile" in entry:
            source = entry["repoFile"]
            if not REPO_FILE.fullmatch(source) or ".." in source.split("/"):
                raise SystemExit(f"unsafe repository path in the manifest: {source}")
            home = "scripts" if source.startswith("scripts/") else "deploy/canary/loom"
            if not (repo / source).resolve().is_relative_to((repo / home).resolve()):
                raise SystemExit(f"{source} leads out of {home}")
            if not matches(repo / source, size, digest):
                raise SystemExit(f"{source} does not match its pinned size and sha256")
            action = "repo"
            to_fetch += size
        elif "generator" in entry:
            if entry["generator"] not in GENERATORS:
                raise SystemExit(f"unknown generator in the manifest: {entry['generator']}")
            action = "generate"
            to_fetch += size
        elif "linkFrom" in entry and matches(Path(entry["linkFrom"]), size, digest):
            action = "link"
        elif "url" in entry:
            action = "download"
            to_fetch += size
        else:
            raise SystemExit(f"{entry['path']}: the local copy is missing or differs, and the manifest has no download")
        # A link keeps the mode of its source, and the canary would only notice inside the GPU window.
        program = {"link": entry.get("linkFrom"), "present": target}.get(action)
        if entry["path"] == "bin/loom-serve" and program is not None and not os.access(program, os.X_OK):
            raise SystemExit(f"{program} is not executable; set mode 0555 on it")
        plan.append((action, entry, target))
        print(f"{action:9} {size / 1e9:8.3f} GB  {entry['path']}", flush=True)

    if "loomBaseline" in config and not args.baseline:
        missing = [entry["path"] for action, entry, _ in plan if action == "download" and "linkFrom" in entry]
        if missing:
            raise SystemExit(f"the baseline tree does not hold {missing[0]}; stage it first with --baseline")

    anchor = next(p for p in [root, *root.parents] if p.exists())
    stat = os.statvfs(anchor)
    free = stat.f_bavail * stat.f_frsize
    print(f"to write: {to_fetch / 1e9:.2f} GB, free now: {free / 1e9:.0f} GB")
    if free - to_fetch < args.min_free_gb * 1e9:
        raise SystemExit(f"this would leave less than {args.min_free_gb:.0f} GB free")
    if args.dry_run:
        return 0

    for _, _, target in plan:
        target.parent.mkdir(parents=True, exist_ok=True)
    # Beside the tree, never inside it: the canary refuses any file the manifest does not pin.
    wheel = root.with_name(root.name + ".whl")
    if any(action == "wheel" for action, _, _ in plan) and not (wheel.is_file() and sha256(wheel) == manifest["sdk"]["wheelSha256"]):
        download(manifest["sdk"]["wheelUrl"], wheel, None, manifest["sdk"]["wheelSha256"])
    for action, entry, target in plan:
        if action == "wheel":
            from_wheel(wheel, entry["wheelMember"], target, entry["bytes"], entry["sha256"])
        elif action == "link":
            os.link(entry["linkFrom"], target, follow_symlinks=False)
        elif action == "download":
            download(entry["url"], target, entry["bytes"], entry["sha256"])
            target.chmod(0o444)
        elif action == "repo":
            write_checked(target, entry["bytes"], entry["sha256"], lambda partial: partial.write_bytes((repo / entry["repoFile"]).read_bytes()))
    # Generated files come last: they read other staged files.
    for action, entry, target in plan:
        if action == "generate":
            write_checked(target, entry["bytes"], entry["sha256"], lambda partial, e=entry: generate(repo, root, e, partial))
    print(f"staged {len(plan)} files in {root}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
