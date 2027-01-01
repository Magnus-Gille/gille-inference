#!/usr/bin/env python3
"""Turns a copy of the stock package into the changed one.

Usage: python3 apply.py PACKAGE_DIR

PACKAGE_DIR holds the files of loom-fun/Muse-Glimmer-1.5-30B-UD-Q4_K_XL-loom at the revision named in
checksums.json. The script checks every file it changes against that revision first, and checks the
result against the package that was measured. It downloads nothing. Needs git and Python 3.9 or later.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    root = Path(sys.argv[1]).resolve()
    sums = json.loads((HERE / "checksums.json").read_text())

    def check(files: dict, what: str) -> None:
        for name, digest in files.items():
            if not (root / name).is_file() or sha256(root / name) != digest:
                raise SystemExit(f"{name} is not {what}")

    check(sums["stock"], f"the file of revision {sums['revision']}; start from an unchanged copy")
    for name in sums["added"]:
        if (root / name).exists():
            raise SystemExit(f"{name} exists already")

    # A copy inside another git repository would make git skip the files without an error.
    env = {**os.environ, "GIT_CEILING_DIRECTORIES": str(root.parent), "GIT_DIR": str(root / ".no-git")}
    subprocess.run(["git", "apply", "--whitespace=nowarn", "-p2", str(HERE / "package.patch")], cwd=root, env=env, check=True)
    shutil.copytree(HERE / "overlay", root, dirs_exist_ok=True)
    vocabulary = root / "program/constraint_vocabulary.loom"
    subprocess.run([sys.executable, str(HERE / "constraint_vocabulary.py"), str(root / "tokenizer.json"), str(vocabulary),
                    "--profile", "glimmer15", "--tool-call"],
                   check=True, stdout=subprocess.DEVNULL)

    check({**sums["changed"], **sums["added"]}, "the file that was measured")
    print(f"{len(sums['changed'])} files changed and {len(sums['added'])} added in {root}; all match the measured package")
    return 0


if __name__ == "__main__":
    sys.exit(main())
