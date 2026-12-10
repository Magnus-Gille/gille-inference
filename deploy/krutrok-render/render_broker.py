#!/usr/bin/python3
"""Krutrök render broker. Runs as the dedicated queue user on a systemd socket."""
import argparse
import base64
import contextlib
from http.server import BaseHTTPRequestHandler
import json
import os
import re
import socket
import socketserver
import stat
import threading

from render_broker_queue import Queue, QueueError, UUID

ROOT = "/v1/krutrok/render-jobs"
JOB = re.compile(rf"{ROOT}/({UUID})(?:/(log|cancel|result))?")
MAX_UPLOAD = 65 * 1024 * 1024
MAX_STATUS = 256 * 1024


@contextlib.contextmanager
def open_regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        props = os.fstat(stream.fileno())
        if not stat.S_ISREG(props.st_mode) or props.st_nlink != 1:
            raise OSError("not a dedicated render artifact")
        yield stream, props.st_size


def read_status(path, job_id):
    with open_regular(path) as (stream, size):
        if size > MAX_STATUS:
            raise ValueError("render status too large")
        status = json.loads(stream.read(MAX_STATUS + 1))
        if (not isinstance(status, dict) or status.get("id") != job_id
                or status.get("state") not in ("accepted", "queued", "waiting", "preparing", "running",
                                              "packaging", "done", "failed", "cancelled", "rejected")):
            raise ValueError("incorrect render status identity")
        return status


class RenderHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        # The gateway records route and outcome. Job IDs and raw HTTP do not go to journald.
        pass

    def setup(self):
        self.request.settimeout(15)
        super().setup()

    def do_GET(self):
        self.handle_render()

    def do_POST(self):
        self.handle_render()

    def handle_render(self):
        self.close_connection = True
        self.responded = False
        try:
            if self.headers.get("Transfer-Encoding") is not None or self.headers.get("Content-Encoding") is not None:
                raise QueueError(400, "invalid_render_body")
            if self.command == "POST" and self.path == ROOT:
                self.submit()
                return
            if self.headers.get_all("Content-Length", []) not in ([], ["0"]):
                raise QueueError(400, "invalid_render_body")
            match = JOB.fullmatch(self.path)
            if not match or (self.command == "POST") != (match[2] == "cancel"):
                raise QueueError(404, "render_route_not_found")
            self.read_or_cancel(match[1], match[2])
        except QueueError as exc:
            self.send_json(exc.status, {"error": {"code": exc.code}})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return
        except (OSError, ValueError):
            if not self.responded:
                self.send_json(503, {"error": {"code": "render_state_unavailable"}})

    def send_body(self, status, size, media, digest=None):
        self.responded = True
        self.send_response(status)
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(size))
        self.send_header("Connection", "close")
        if digest is not None:
            self.send_header("Content-Digest", f"sha-256=:{digest}:")
        self.end_headers()

    def send_json(self, status, value):
        body = json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("ascii")
        self.send_body(status, len(body), "application/json")
        self.wfile.write(body)

    def submit(self):
        lengths = self.headers.get_all("Content-Length", [])
        if (len(lengths) != 1 or re.fullmatch(r"[1-9][0-9]{0,8}", lengths[0]) is None
                or self.headers.get_all("Content-Type", []) != ["application/octet-stream"]):
            raise QueueError(400, "invalid_render_body")
        length = int(lengths[0])
        if length > MAX_UPLOAD:
            raise QueueError(413, "render_payload_too_large")
        if not self.server.upload_slot.acquire(blocking=False):
            raise QueueError(429, "render_upload_in_progress")
        try:
            body = self.rfile.read(length)
            if len(body) != length:
                raise QueueError(400, "invalid_render_body")
            job_id, fresh = self.server.queue.submit(body)
        finally:
            self.server.upload_slot.release()
        self.send_json(202 if fresh else 200, {"id": job_id})

    def read_or_cancel(self, job_id, action):
        queue = self.server.queue
        queue.require_owned(job_id)
        job = queue.jobs / job_id
        queued = (queue.incoming / f"{job_id}.json").exists()
        # The runner writes its first status before consuming the queued bundle.
        try:
            status = read_status(job / "status.json", job_id)
        except FileNotFoundError:
            if not queued:
                raise QueueError(404, "render_job_not_found") from None
            status = {"id": job_id, "state": "queued"}

        if action is None:
            self.send_json(200, status)
        elif action == "cancel":
            if status["state"] not in {"done", "failed", "cancelled", "rejected"}:
                try:
                    fd = os.open(queue.incoming / f"{job_id}.cancel",
                                 os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o640)
                except FileExistsError:
                    pass
                else:
                    os.close(fd)
            self.send_json(200, {"id": job_id})
        elif action == "log":
            try:
                self.send_file(job / "log", "text/plain", self.server.log_max)
            except FileNotFoundError:
                if not queued:
                    raise QueueError(404, "render_log_not_found") from None
                self.send_body(200, 0, "text/plain")
        elif action == "result":
            size = status.get("result_bytes")
            if status["state"] not in {"done", "failed"} or type(size) is not int or size <= 0:
                raise QueueError(404, "render_result_not_found")
            with open_regular(job / "result.sha256") as (digest_file, digest_size):
                if digest_size != 65:
                    raise ValueError("incorrect result digest size")
                hex_digest = digest_file.read(66)
            if re.fullmatch(rb"[0-9a-f]{64}\n", hex_digest) is None:
                raise ValueError("incorrect result digest")
            digest = base64.b64encode(bytes.fromhex(hex_digest.decode("ascii"))).decode("ascii")
            self.send_file(job / "result.tar", "application/x-tar", self.server.result_max, size, digest)

    def send_file(self, path, media, maximum, expected_size=None, digest=None):
        with open_regular(path) as (stream, size):
            if size > maximum or (expected_size is not None and size != expected_size):
                raise ValueError("render artifact length did not match")
            self.send_body(200, size, media, digest)
            while size:
                part = stream.read(min(size, 64 * 1024))
                if not part:
                    raise OSError("render artifact truncated")
                self.wfile.write(part)
                size -= len(part)


class RenderServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    block_on_close = False

    def __init__(self, listener, queue, log_max, result_max):
        # TCPServer creates a socket even when bind_and_activate is false.
        # Adopt the activated listener without making a socket() syscall.
        socketserver.BaseServer.__init__(self, listener.getsockname(), RenderHandler)
        self.socket = listener
        self.queue = queue
        self.log_max = log_max
        self.result_max = result_max
        self.upload_slot = threading.Lock()
        self.connections = threading.BoundedSemaphore(8)

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()


def main():
    parser = argparse.ArgumentParser()
    for path in ("state", "incoming", "jobs", "verified"):
        parser.add_argument(f"--{path}", required=True)
    for bound in ("spec-max", "patch-max", "max-queue", "keep-hours", "disk-reserve-kb", "log-max", "result-max"):
        parser.add_argument(f"--{bound}", type=int, required=True)
    args = vars(parser.parse_args())
    log_max, result_max = args.pop("log_max"), args.pop("result_max")
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise SystemExit("render broker needs exactly one systemd socket")
    listener = socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM)
    os.close(3)
    if listener.getsockname() != "/run/krutrok-render-api/render.sock" or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
        raise SystemExit("unexpected render broker listener")
    with RenderServer(listener, Queue(**args), log_max, result_max) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
