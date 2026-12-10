#!/usr/bin/env python3
"""Build the deterministic, stdlib-only Python supervisor archive."""

import argparse
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
MODULES = (
    "accounted_host_io", "krutrok_probe_device", "krutrok_probe_host", "krutrok_probe_isolation",
    "krutrok_probe_launch", "krutrok_probe_quarantine", "krutrok_probe_quarantine_operation",
    "krutrok_probe_recovery", "krutrok_probe_result", "krutrok_probe_supervisor",
    "krutrok_probe_systemd", "krutrok_probe_window",
)


def build(output):
    entries = {
        "__main__.py": (
            b"import os, sys\n"
            b"if sys.argv[0] == '/proc/self/fd/5':\n"
            b"    os.set_inheritable(5, False)\n"
            b"from scripts.lib.krutrok_probe_launch import main\n"
            b"raise SystemExit(main())\n"
        ),
        "scripts/__init__.py": b"",
        "scripts/lib/__init__.py": b"",
    }
    for module in MODULES:
        name = f"scripts/lib/{module}.py"
        entries[name] = (ROOT / name).read_bytes()
    with output.open("xb") as target, ZipFile(target, "w", compression=ZIP_STORED) as archive:
        for name, data in sorted(entries.items()):
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    build(parser.parse_args().output)
