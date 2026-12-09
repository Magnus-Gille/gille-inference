"""Private queue handoff for Krutrök's Unix-socket render broker (INFER-562)."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import tempfile
import time

UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
BUNDLE = struct.Struct(">8sII")
MAGIC = b"KRUTROK1"


class QueueError(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status
        self.code = code


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sync_file(path, *parts, mode=0o600):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(fd, "wb") as stream:
        for part in parts:
            stream.write(part)
        stream.flush()
        os.fsync(stream.fileno())


def json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def decode_submission(data, spec_max, patch_max):
    try:
        # The fixed prefix bounds the only part sent to the JSON decoder.
        # A patch can be large and never becomes a Python string or JSON tree.
        start = 36 + BUNDLE.size
        if len(data) < start:
            raise ValueError("short render header")
        job_id = data[:36].decode("ascii")
        if re.fullmatch(UUID, job_id) is None:
            raise ValueError("invalid idempotency key")
        magic, spec_len, patch_len = BUNDLE.unpack_from(data, 36)
        if spec_len > spec_max or patch_len > patch_max:
            raise QueueError(413, "render_payload_too_large")
        if magic != MAGIC or spec_len == 0 or len(data) != start + spec_len + patch_len:
            raise ValueError("wrong render body length or version")
        spec_body = data[start:start + spec_len]
        value = json.loads(spec_body.decode("utf-8"), object_pairs_hook=json_object)
        if type(value) is not dict:
            raise ValueError("invalid render spec")
        spec = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                          allow_nan=False).encode("utf-8")
        if len(spec) > spec_max:
            raise QueueError(413, "render_payload_too_large")
        return job_id, spec, memoryview(data)[start + spec_len:]
    except (ValueError, RecursionError) as exc:
        raise QueueError(400, "invalid_render_submission") from exc


class Queue:
    def __init__(self, state, incoming, jobs, verified, *, spec_max, patch_max, max_queue, keep_hours, disk_reserve_kb):
        self.state = Path(state)
        self.incoming = Path(incoming)
        self.jobs = Path(jobs)
        self.verified = Path(verified)
        self.spec_max = spec_max
        self.patch_max = patch_max
        self.max_queue = max_queue
        self.keep_seconds = keep_hours * 3600
        self.disk_reserve = disk_reserve_kb * 1024
        # The service provisions the journal. A rename must be atomic, so
        # refuse an unexpected owner, directory mode or mount.
        st = self.state.lstat()
        if (not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid()
                or stat.S_IMODE(st.st_mode) != 0o700 or st.st_dev != self.incoming.stat().st_dev):
            raise ValueError("render journal must be private and on the incoming filesystem")

    def _record(self, job_id):
        if re.fullmatch(UUID, job_id) is None:
            raise QueueError(404, "render_job_not_found")
        return self.state / job_id

    def _prune(self):
        cutoff = time.time() - self.keep_seconds
        pending = 0
        for record in self.state.iterdir():
            if record.name.startswith(".prepare-"):
                # Every submitter takes the lock before staging anything.
                shutil.rmtree(record)
                continue
            if re.fullmatch(UUID, record.name) is None:
                continue
            if (record.stat().st_mtime < cutoff
                    and not (self.incoming / f"{record.name}.json").exists()
                    and not (self.jobs / record.name).exists()):
                shutil.rmtree(record)
            elif (record / "pending").exists():
                pending += 1
        return pending

    def _publish(self, job_id, record):
        pending = record / "pending"
        final = self.incoming / f"{job_id}.json"
        # One rename makes both spec and patch available. The disappearance of
        # pending is the publication witness even after the runner takes it.
        if final.exists() or (self.jobs / job_id).exists():
            pending.unlink()
        else:
            pending.rename(final)
        sync_directory(self.incoming)
        sync_directory(record)

    def submit(self, data):
        job_id, spec, patch = decode_submission(data, self.spec_max, self.patch_max)
        header = BUNDLE.pack(MAGIC, len(spec), len(patch))
        digest = hashlib.sha256(header)
        digest.update(spec)
        digest.update(patch)
        fingerprint = digest.hexdigest().encode("ascii")
        record = self._record(job_id)
        with (self.state / ".lock").open("a+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if record.exists():
                if (record / "fingerprint").read_bytes() != fingerprint:
                    raise QueueError(409, "render_idempotency_conflict")
                if (record / "pending").exists():
                    if not self.verified.is_file():
                        raise QueueError(503, "render_admission_closed")
                    # The prior attempt could have stopped before syncing the
                    # parent entry for this prepared journal record.
                    sync_directory(self.state)
                    self._publish(job_id, record)
                else:
                    # An earlier publish might have renamed the bundle and
                    # then failed to sync one of the directories.
                    sync_directory(self.incoming)
                    sync_directory(record)
                return job_id, False

            if not self.verified.is_file():
                raise QueueError(503, "render_admission_closed")
            pending = self._prune()
            if pending + sum(1 for _ in self.incoming.glob("*.json")) >= self.max_queue:
                raise QueueError(429, "render_queue_full")
            if (self.incoming / f"{job_id}.json").exists() or (self.jobs / job_id).exists():
                raise QueueError(409, "render_job_id_conflict")

            space = os.statvfs(self.incoming)
            if space.f_bavail * space.f_frsize < self.disk_reserve + len(header) + len(spec) + len(patch):
                raise QueueError(503, "render_disk_reserve")

            staging = Path(tempfile.mkdtemp(dir=self.state, prefix=".prepare-"))
            try:
                sync_file(staging / "fingerprint", fingerprint)
                sync_file(staging / "pending", header, spec, patch, mode=0o640)
                sync_directory(staging)
                staging.rename(record)
                sync_directory(self.state)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
            self._publish(job_id, record)
            return job_id, True

    def require_owned(self, job_id):
        record = self._record(job_id)
        if not (record / "fingerprint").is_file():
            raise QueueError(404, "render_job_not_found")
        return record


def unpack_bundle(source, spec_dest, patch_dest, spec_max, patch_max):
    """Dispatcher-side read. Only fixed output names from the dispatcher are used."""
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            raise ValueError("not a regular render bundle with one link")
        fields = stream.read(BUNDLE.size)
        if len(fields) != BUNDLE.size:
            raise ValueError("render bundle header is incomplete")
        magic, spec_len, patch_len = BUNDLE.unpack(fields)
        if (magic != MAGIC or not 1 <= spec_len <= spec_max or patch_len > patch_max
                or st.st_size != BUNDLE.size + spec_len + patch_len):
            raise ValueError("invalid render bundle size or format")
        spec = stream.read(spec_len)
        if len(spec) != spec_len:
            raise ValueError("incomplete render spec")
        sync_file(spec_dest, spec)
        if patch_len:
            fd = os.open(patch_dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as patch:
                left = patch_len
                while left:
                    chunk = stream.read(min(left, 1024 * 1024))
                    if not chunk:
                        raise ValueError("incomplete render patch")
                    patch.write(chunk)
                    left -= len(chunk)
        if stream.read(1):
            raise ValueError("unexpected render bundle data")


if __name__ == "__main__":
    import sys

    if len(sys.argv) != 6:
        raise SystemExit("usage: render_broker_queue.py BUNDLE SPEC_DEST PATCH_DEST SPEC_MAX PATCH_MAX")
    try:
        unpack_bundle(*sys.argv[1:4], int(sys.argv[4]), int(sys.argv[5]))
    except (OSError, ValueError):
        print("could not unpack render bundle", file=sys.stderr)
        raise SystemExit(3)
