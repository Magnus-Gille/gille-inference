#!/usr/bin/env python3
"""Does a loom-serve build load a pinned package as far as AMD's release does, without a GPU?

usage: load-check.py <manifest.json> <workdir> <released loom-serve> <new loom-serve>

Run from the repository root. Downloads the package's small files (checked against the manifest) and the first 40 MB
of each weight file, left sparse at its full size, then registers the package on `--device=task` with both servers.
The kernels need a GPU, so both fail; the check passes when they fail in the same place. It caught the first repaired
build, which lacked the C++ importer. It proves nothing about a GPU, real weights or speed.
"""
import hashlib
import json
import os
import socket
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

HEAD = 40_000_000
ALLOWED_HOSTS = {"huggingface.co"}
GENERATORS = {
    "constraint-vocabulary": [],
    "constraint-vocabulary-tools": ["--tool-call"],
    "constraint-vocabulary-glimmer15": ["--profile", "glimmer15", "--tool-call"],
}


def fetch(entry: dict, root: Path) -> None:
    target = root / entry["path"]
    if entry["path"].startswith("bin/"):
        return
    if target.exists() and target.stat().st_size == entry["bytes"]:
        if entry["bytes"] > HEAD or hashlib.sha256(target.read_bytes()).hexdigest() == entry["sha256"]:
            return
    target.parent.mkdir(parents=True, exist_ok=True)
    if "generator" in entry:
        if entry["generator"] == "patch-glimmer15-llm":
            upstream = target.with_name(target.name + ".upstream")
            up_bytes = entry["upstreamBytes"]
            up_sha = entry["upstreamSha256"]
            try:
                link_src = Path(entry["linkFrom"]) if "linkFrom" in entry else None
                if link_src is not None and link_src.is_file() and link_src.stat().st_size == up_bytes and hashlib.sha256(link_src.read_bytes()).hexdigest() == up_sha:
                    src = link_src
                else:
                    parsed = urllib.parse.urlparse(entry["url"])
                    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS:
                        raise SystemExit(f"{entry['path']}: refused upstream url {entry['url']}")
                    with urllib.request.urlopen(entry["url"], timeout=120) as response:
                        up_data = response.read(up_bytes + 1)
                    if len(up_data) != up_bytes or hashlib.sha256(up_data).hexdigest() != up_sha:
                        raise SystemExit(f"{entry['path']} upstream does not match manifest")
                    upstream.write_bytes(up_data)
                    src = upstream
                subprocess.run([sys.executable, "-I", "scripts/loom-patch-glimmer-llm.py", str(src), str(target)], check=True, stdout=subprocess.DEVNULL)
            finally:
                upstream.unlink(missing_ok=True)
        else:
            subprocess.run([sys.executable, "-I", "scripts/loom-constraint-vocabulary.py", str(root / "package/tokenizer.json"),
                            str(target), *GENERATORS[entry["generator"]]], check=True, stdout=subprocess.DEVNULL)
        data = target.read_bytes()
        target.unlink()
    elif "repoFile" in entry:
        data = Path(entry["repoFile"]).read_bytes()
    elif "linkFrom" in entry and Path(entry["linkFrom"]).is_file():
        source = Path(entry["linkFrom"])
        if source.stat().st_size != entry["bytes"]:
            raise SystemExit(f"{entry['path']}: {source} size does not match the manifest")
        if entry["bytes"] > HEAD:
            with source.open("rb") as src, target.open("wb") as out:
                out.write(src.read(HEAD))
                out.truncate(entry["bytes"])
            return
        data = source.read_bytes()
    elif "url" in entry:
        sparse = entry["bytes"] > HEAD
        request = urllib.request.Request(entry["url"], headers={"Range": f"bytes=0-{HEAD - 1}"} if sparse else {})
        with urllib.request.urlopen(request, timeout=120) as response:
            data = response.read(HEAD if sparse else -1)
        if sparse:
            with target.open("wb") as out:
                out.write(data)
                out.truncate(entry["bytes"])
            return
    else:
        raise SystemExit(f"{entry['path']}: local linkFrom is missing and manifest has no url")
    if hashlib.sha256(data).hexdigest() != entry["sha256"]:
        raise SystemExit(f"{entry['path']} does not match the manifest")
    target.write_bytes(data)


def status(path: Path) -> dict:
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(5)
        client.connect(str(path))
        client.sendall(b"GET /v1/status HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        raw = b""
        while chunk := client.recv(65536):
            raw += chunk
    body = raw.split(b"\r\n\r\n", 1)[1]
    return json.loads(body[body.index(b"{"):body.rindex(b"}") + 1])


def load(server: str, root: Path, preset: str, name: str) -> dict:
    deployment, sock = root / f"{name}.json", root / f"{name}.sock"
    sock.unlink(missing_ok=True)
    deployment.write_text(json.dumps({"name": "check", "model": {"path": str(root / "package/model.json"), "preset": preset},
                                      "definition": {"kind": "text", "rows": 4}}))
    process = subprocess.Popen(
        [server, "--device=task", "--memory_bytes=60gib", "--model_capacity=1", f"--listen=unix:{sock}", f"--model={deployment}"],
        env={**os.environ, "LD_LIBRARY_PATH": str(Path(server).parent)}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(180):
            time.sleep(1)
            if process.poll() is not None:
                raise SystemExit(f"{name}: the server exited with {process.returncode}")
            try:
                model = status(sock)["data"][0]["loom"]
            except (OSError, ValueError, KeyError, IndexError):
                continue
            if model.get("registration") in ("failed", "ready", "registered"):
                return model
        raise SystemExit(f"{name}: no answer within 180 s")
    finally:
        process.terminate()
        process.wait()


def progress(model: dict) -> dict:
    """What must agree. The compiler stops at an error limit and its workers race, so which errors it lists varies."""
    compiled = model.get("compilation", {})
    return {
        "registration": model["registration"],
        "error": model.get("error", {}).get("code"),
        **{k: compiled.get(k) for k in ("commands", "kernels", "reused_kernels", "entries", "errors", "warnings")},
    }


def main() -> None:
    manifest = json.loads(Path(sys.argv[1]).read_text())
    root = Path(sys.argv[2]).resolve()
    for entry in sorted(manifest["files"], key=lambda e: "generator" in e):
        fetch(entry, root)
    released, new = (load(os.path.abspath(s), root, manifest["preset"], n) for s, n in zip(sys.argv[3:5], ("released", "new")))
    for name, model in (("released", released), ("new", new)):
        codes = sorted({d["code"] for d in model.get("compilation", {}).get("diagnostics", [])})
        print(f"{name:9} {json.dumps(progress(model))} {codes} {model.get('error', {}).get('message', '')[:240]}")
    compiled = progress(released)
    if released["registration"] == "failed" and not (compiled["commands"] and compiled["kernels"]):
        raise SystemExit("INCONCLUSIVE: the release itself failed before it compiled the package")
    if compiled != progress(new):
        raise SystemExit("DIFFERENT: the new build does not load this package as the release does")
    print("SAME: both servers got equally far")


if __name__ == "__main__":
    main()
