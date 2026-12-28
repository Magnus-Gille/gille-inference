#!/usr/bin/python3 -I
"""Install a staged AMD Loom package as a root-owned, read-only release (INFER-537).

Why a copy: the llama-swap unit sees neither /home/magnus/loom (ProtectHome=tmpfs) nor may it serve
executable model programs that a user account can change. /opt is readable to the unit as it is, so
its isolation stays untouched.

  install (root, owner-approved; touches no service and needs no window):
    install-loom-runtime.py install <staged-root> <manifest.json> <manifest-sha256> \\
        deploy/loom-server.py <launcher-sha256> <release-dir> [<earlier-release-dir>]
  verify (no root needed):
    install-loom-runtime.py verify <release-dir> <manifest-sha256> <launcher-sha256>

<staged-root> is what scripts/stage-loom-canary.py built. <release-dir> is
/opt/gille-inference/loom/<name>-<first 12 of the manifest sha256>. Exactly the files the manifest
names are copied, and the bytes are hashed while they are copied, so a later change in the staging
tree cannot reach the release. With <earlier-release-dir>, a file that this release already holds with the
pinned bytes is hard-linked instead of copied, so an update that keeps the weights needs almost no disk;
removing either release leaves the other whole. The directory appears with one rename when every file is right; an
interrupted run leaves only a hidden .import-* directory, which the next run removes.
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
from pathlib import Path

BASE = Path("/opt/gille-inference/loom")
CHUNK = 8 * 1024 * 1024
FREE_FLOOR_BYTES = 60 * 10**9
EXECUTABLE = "bin/loom-serve"


def die(message: str) -> None:
    raise SystemExit(f"install-loom-runtime: {message}")


def open_regular(path: Path) -> int:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        die(f"{path} is not a regular file")
    return fd


def small_file(path: Path, digest: str) -> bytes:
    with os.fdopen(open_regular(path), "rb") as stream:
        data = stream.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024 or hashlib.sha256(data).hexdigest() != digest:
        die(f"{path} does not match the approved sha256")
    return data


def manifest_files(text: bytes) -> list[dict]:
    files = json.loads(text)["files"]
    seen = set()
    for entry in files:
        path = entry["path"]
        if (re.fullmatch(r"(?:bin|package)/[A-Za-z0-9._/-]{1,200}", path) is None
                or os.path.normpath(path) != path or path in seen):
            die(f"unsafe or repeated path in the manifest: {path}")
        seen.add(path)
    if not {EXECUTABLE, "package/model.json"} <= seen:
        die("the manifest lacks loom-serve or the model card")
    return files


def require_root_only(path: Path) -> None:
    """Root must never write through a path another account controls."""
    for part in [path, *path.parents]:
        st = os.lstat(part)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            die(f"untrusted ancestor: {part}")


def copy_verified(source: Path, target: Path, size: int, digest: str) -> None:
    seen, total = hashlib.sha256(), 0
    with os.fdopen(open_regular(source), "rb", buffering=0) as stream, target.open("xb") as out:
        while chunk := stream.read(CHUNK):
            total += len(chunk)
            if total > size:
                break
            seen.update(chunk)
            out.write(chunk)
        out.flush()
        os.fsync(out.fileno())
    if total != size or seen.hexdigest() != digest:
        die(f"{source} does not match its pinned size and sha256")


def reusable(earlier: Path, entry: dict, owner: int = 0) -> bool:
    """Whether the earlier release holds exactly these bytes with the mode the new release gives them."""
    source = earlier / "tree" / entry["path"]
    if not source.parent.is_dir() or not os.path.lexists(source):
        return False
    require_root_only(source.parent)
    digest = hashlib.sha256()
    with os.fdopen(open_regular(source), "rb", buffering=0) as stream:
        st = os.fstat(stream.fileno())
        if st.st_uid != owner or stat.S_IMODE(st.st_mode) != file_mode(entry) or st.st_size != entry["bytes"]:
            return False
        while chunk := stream.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest() == entry["sha256"]


def file_mode(entry: dict) -> int:
    return 0o555 if entry["path"] == EXECUTABLE else 0o444


def verify(release: Path, manifest_sha: str, launcher_sha: str, owner: int = 0) -> None:
    files = {f"tree/{f['path']}": f for f in manifest_files(small_file(release / "manifest.json", manifest_sha))}
    small_file(release / "loom-server.py", launcher_sha)
    expected = {*files, "manifest.json", "loom-server.py"}
    found = set()
    for directory, names, leaves in os.walk(release):
        for name in [".", *names, *leaves]:
            path = Path(directory) / name
            st = os.lstat(path)
            if st.st_uid != owner or st.st_mode & 0o022 or stat.S_ISLNK(st.st_mode):
                die(f"{path} is not owned and writable by root alone")
        found |= {str((Path(directory) / name).relative_to(release)) for name in leaves}
    if found != expected:
        die(f"the release does not hold exactly the approved files: {sorted(found ^ expected)[:3]}")
    for name in ("loom-server.py", f"tree/{EXECUTABLE}"):
        if os.lstat(release / name).st_mode & 0o111 != 0o111:
            die(f"{name} is not executable for the service")
    for relative, entry in files.items():
        digest = hashlib.sha256()
        with os.fdopen(open_regular(release / relative), "rb", buffering=0) as stream:
            while chunk := stream.read(CHUNK):
                digest.update(chunk)
        if digest.hexdigest() != entry["sha256"]:
            die(f"{relative} does not match its pinned sha256")


def install(staged: Path, manifest: Path, manifest_sha: str, launcher: Path, launcher_sha: str, release: Path,
            earlier: Path | None = None) -> None:
    if os.geteuid() != 0:
        die("install must run as root")
    if release.parent != BASE or re.fullmatch(rf"[a-z0-9][a-z0-9.-]{{0,63}}-{manifest_sha[:12]}", release.name) is None:
        die(f"the release directory must be {BASE}/<name>-{manifest_sha[:12]}")
    if earlier is not None and (earlier.parent != BASE or earlier == release or re.fullmatch(r"[a-z0-9][a-z0-9.-]*-[0-9a-f]{12}", earlier.name) is None):
        die(f"the earlier release must be another directory of {BASE}")
    text, program = small_file(manifest, manifest_sha), small_file(launcher, launcher_sha)
    files = manifest_files(text)
    require_root_only(BASE.parent)
    BASE.mkdir(mode=0o755, exist_ok=True)
    os.chmod(BASE, 0o755)
    require_root_only(BASE)
    if earlier is not None:
        if not earlier.is_dir():
            die(f"no earlier release at {earlier}")
        require_root_only(earlier)
    with (BASE / ".lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            die("another install is running")
        if os.path.lexists(release):
            verify(release, manifest_sha, launcher_sha)
            print(f"already installed and verified: {release}")
            return
        for leftover in BASE.glob(".import-*"):
            shutil.rmtree(leftover)
        linked = set() if earlier is None else {f["path"] for f in files if reusable(earlier, f)}
        disk = os.statvfs(BASE)
        if disk.f_bavail * disk.f_frsize - sum(f["bytes"] for f in files if f["path"] not in linked) < FREE_FLOOR_BYTES:
            die("this would leave less than 60 GB free")
        work = Path(tempfile.mkdtemp(prefix=".import-", dir=BASE))
        try:
            for entry in files:
                target = work / "tree" / entry["path"]
                target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                if entry["path"] in linked:
                    os.link(earlier / "tree" / entry["path"], target, follow_symlinks=False)
                    continue
                copy_verified(staged / entry["path"], target, entry["bytes"], entry["sha256"])
                target.chmod(file_mode(entry))
            for name, data, mode in (("manifest.json", text, 0o444), ("loom-server.py", program, 0o555)):
                (work / name).write_bytes(data)
                (work / name).chmod(mode)
            for directory, _, _ in os.walk(work):
                os.chmod(directory, 0o755)
            os.sync()  # file data and names are durable before the release gets its name
            os.rename(work, release)
        finally:
            shutil.rmtree(work, ignore_errors=True)
    print(f"installed {len(files)} files in {release}" + (f" ({len(linked)} linked from {earlier.name})" if linked else ""))


def main(argv: list[str]) -> int:
    os.umask(0o022)
    hashes = {"install": (2, 4), "verify": (1, 2)}
    if len(argv) not in {"install": (7, 8), "verify": (4,)}.get(argv[0] if argv else "", ()):
        die("usage: install <staged-root> <manifest> <sha256> <launcher> <sha256> <release-dir> [<earlier-release-dir>] | verify <release-dir> <manifest-sha256> <launcher-sha256>")
    args = argv[1:]
    if any(re.fullmatch(r"[0-9a-f]{64}", args[i]) is None for i in hashes[argv[0]]):
        die("a sha256 must be 64 lowercase hex characters")
    if argv[0] == "verify":
        verify(Path(args[0]), args[1], args[2])
        print("verified")
    else:
        install(Path(args[0]), Path(args[1]), args[2], Path(args[3]), args[4], Path(args[5]), Path(args[6]) if len(args) == 7 else None)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
