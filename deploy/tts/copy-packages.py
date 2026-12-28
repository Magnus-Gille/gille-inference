#!/usr/bin/env python3
"""Copy the packages pinned in a requirements file from this interpreter's environment (INFER-706).

Usage: <venv>/bin/python -I copy-packages.py <requirements.txt> <target site-packages>

The versions must match the pins and every file its hash in the package's own RECORD. Nothing is
downloaded. Files outside site-packages (console scripts) and bytecode are left out.
"""
import base64
import hashlib
import importlib.metadata as metadata
import re
import shutil
import sys
from pathlib import Path


def main(requirements, target):
    pins = re.findall(r"^([A-Za-z0-9._-]+)==([^\s\\;]+)", Path(requirements).read_text(), re.M)
    if not pins:
        sys.exit("no pinned packages found")
    target = Path(target)
    for name, version in pins:
        dist = metadata.distribution(name)
        if dist.version != version:
            sys.exit(f"{name} is {dist.version}, not the pinned {version}")
        if not dist.files:
            sys.exit(f"{name} has no file list")
        for file in dist.files:
            if ".." in file.parts or file.is_absolute() or file.suffix == ".pyc":
                continue
            source = Path(file.locate())
            if file.hash is not None:
                digest = hashlib.new(file.hash.mode, source.read_bytes()).digest()
                if base64.urlsafe_b64encode(digest).rstrip(b"=").decode() != file.hash.value:
                    sys.exit(f"{name}: {file} does not match its recorded hash")
            destination = target / file
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
    print(f"copied {len(pins)} packages")


if __name__ == "__main__":
    main(*sys.argv[1:])
