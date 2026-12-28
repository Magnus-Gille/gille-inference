#!/usr/bin/python3 -I
"""Reviewed llama-swap launcher for the AMD Loom engine (INFER-537).

Installed by scripts/install-loom-runtime.py in a root-owned release directory:

  /opt/gille-inference/loom/<name>-<manifest12>/
    loom-server.py   this file
    manifest.json    the reviewed manifest that pins every file below tree/
    tree/bin/        loom-serve and its shared libraries
    tree/package/    model card, Loom programs, tokenizer and weights

loom-serve's HTTP listener also carries unauthenticated model administration (register, drain,
remove), so it never gets a TCP port. It listens on a UNIX socket in a private directory, and this
process relays only GET /health, GET /slots and POST /v1/chat/completions on loopback:

  * /health answers 503 until the model is loaded (llama-swap's checkEndpoint);
  * /slots is answered here from the relay's own count, in the llama-server shape the gateway's
    activity probe reads, without prompts or parameters;
  * the client going away ends the generation upstream, and a cut-off answer stays cut off;
  * at most --rows requests are in the engine at once, the rest wait here in order. One more makes
    loom-serve double its rows, and with the memory budget spent that growth never finishes and every
    request hangs (INFER-745). A request whose client left counts until the engine has let go of it.
    Loom's own limit, max_sessions, is no way out: it also changes the kernels, and with 4 the
    Qwen 4 package does not compile.

loom-serve keeps running after a failed model load, so the launcher watches /v1/status and exits
instead of waiting out llama-swap's timeout. It can also stop serving later while its process lives on
(INFER-745), so the launcher exits, and llama-swap starts it again on the next request, when a model that was
ready has not been ready for LOST_SECONDS, or when it refuses even a one-token request after a row of refusals. The child dies with the launcher, also on SIGKILL.
"""
from __future__ import annotations

import argparse
import collections
import ctypes
import http.client
import http.server
import json
import os
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

# The package publisher's own device setting: poll for 4.3 s after the last completion.
DEVICE = "amdgpu://?completion_spin_ns=4294967295"
# loom-serve's own default; the gateway accepts at most 4 MiB.
MAX_BODY_BYTES = 8 * 1024 * 1024
STATE_DIR = "/var/lib/gille-inference/llama-swap/loom"
STOP_GRACE_SECONDS = 8
# Longer than the longest prompt read (about 28 s per 100K tokens), in case a read delays the status answer.
LOST_SECONDS = 120
REFUSED_SECONDS = 30
# A request may take this long to show in the engine's own count. It is there once its body is parsed, before its
# prompt is tokenized.
SETTLE_SECONDS = 1.0
SETTLE_LIMIT_SECONDS = 120
HOLD_AFTER_SECONDS = 2
HOLD_EVERY_SECONDS = 10
PR_SET_PDEATHSIG = 1
LIBC = ctypes.CDLL(None, use_errno=True)


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float | None = None) -> None:
        super().__init__("localhost", timeout=timeout)
        self.path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class Place:
    """A request's place among the engine's rows."""

    def __init__(self) -> None:
        self.given, self.since = threading.Event(), 0.0


class Relay(http.server.ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, port: int, upstream: str, rows: int) -> None:
        super().__init__(("127.0.0.1", port), Handler)
        self.upstream, self.rows = upstream, rows
        self.active, self.lock, self.stopping = 0, threading.Lock(), False
        self.inside: set[Place] = set()
        self.waiting: collections.deque[Place] = collections.deque()
        self.leaving, self.held_since = 0, 0.0
        self.refused, self.refused_since = 0, 0.0

    def answered(self, status: int) -> None:
        """503 is the engine's answer both to one request it has no room for and to everything after it stopped."""
        with self.lock:
            if status != 503:
                self.refused = 0
                return
            if self.refused == 0:
                self.refused_since = time.monotonic()
            self.refused += 1

    def suspect(self) -> bool:
        """At least 3 refusals in a row, the first REFUSED_SECONDS ago, and no request that a restart would end."""
        with self.lock:
            return self.refused >= 3 and self.active == 0 and time.monotonic() - self.refused_since >= REFUSED_SECONDS

    def ask_for_place(self) -> Place:
        """One of the engine's rows, now or later: the place's `given` says when it is the caller's."""
        place = Place()
        with self.lock:
            self.waiting.append(place)
            self.give_places()
        return place

    def leave(self, place: Place) -> None:
        """Also for a caller that stopped waiting for its place."""
        with self.lock:
            if place in self.waiting:
                self.waiting.remove(place)
            self.inside.discard(place)
            self.give_places()

    def give_places(self) -> None:
        while self.waiting and len(self.inside) < self.rows and not self.held_since:
            place = self.waiting.popleft()
            place.since = time.monotonic()
            self.inside.add(place)
            place.given.set()

    def leave_when_settled(self, place: Place) -> None:
        """For a request that did not end by itself: the engine drops it later, and has its row until then.

        The place is free once a request more fits beside those the engine counts, those that got their
        place too recently to be surely in that count, and the places that are free already. Steady short
        requests are in both numbers, so now and then new ones are held until the count is exact.
        """
        began = time.monotonic()
        hold_at = began + HOLD_AFTER_SECONDS
        with self.lock:
            self.leaving += 1
        while not self.stopping:
            asked = time.monotonic()
            load = engine_load(self.upstream)
            with self.lock:
                recent = sum(other.since > asked - SETTLE_SECONDS for other in self.inside)
                if time.monotonic() - began >= SETTLE_LIMIT_SECONDS or (load is not None and load + recent < len(self.inside)):
                    self.inside.discard(place)
                    self.leaving -= 1
                    if not self.leaving:
                        self.held_since = 0.0
                    self.give_places()
                    return
                if self.held_since and asked > self.held_since + SETTLE_SECONDS:
                    self.held_since = 0.0  # that count was exact, and there was still no room
                elif not self.held_since and asked >= hold_at:
                    self.held_since = time.monotonic()
                    hold_at = asked + HOLD_EVERY_SECONDS
                self.give_places()
            time.sleep(0.05)

    def handle_error(self, request, client_address) -> None:  # noqa: ANN001 - stdlib signature
        # A client that hung up is normal; the default handler prints a traceback per request.
        print(f"loom-server: request ended: {type(sys.exc_info()[1]).__name__}", file=sys.stderr, flush=True)


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 600
    server: Relay

    def log_message(self, *_: object) -> None:
        pass

    def reply(self, status: int, body: object) -> None:
        data = json.dumps(body).encode()
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def refuse(self, status: int, message: str) -> None:
        self.reply(status, {"error": {"message": message, "type": "loom_relay_error"}})

    def do_GET(self) -> None:
        if self.path == "/slots":
            active = min(self.server.active, self.server.rows)
            return self.reply(200, [{"id": i, "is_processing": i < active} for i in range(self.server.rows)])
        if self.path == "/health":
            return self.forward(None, {})
        self.refuse(404, "not found")

    def do_POST(self) -> None:
        if self.path != "/v1/chat/completions":
            return self.refuse(404, "not found")
        if self.server.stopping:
            return self.refuse(503, "the model server is stopping")
        length = self.headers.get("Content-Length", "")
        if self.headers.get("Transfer-Encoding") is not None or re.fullmatch(r"[0-9]{1,12}", length) is None:
            return self.refuse(411, "Content-Length is required")
        if int(length) > MAX_BODY_BYTES:
            return self.refuse(413, "request body too large")
        body = self.rfile.read(int(length))
        if len(body) != int(length):
            self.close_connection = True
            return
        with self.server.lock:
            self.server.active += 1
        try:
            place = self.wait_for_place()
            if place is None:
                return
            ended = False
            try:
                ended = self.forward(body, {"Content-Type": self.headers.get("Content-Type", "application/json")})
            finally:
                if ended:
                    self.server.leave(place)
                else:
                    self.close_connection = True
                    threading.Thread(target=self.server.leave_when_settled, args=(place,), daemon=True).start()
        finally:
            with self.server.lock:
                self.server.active -= 1

    def wait_for_place(self) -> Place | None:
        """Hold a request beyond the engine's rows until its turn; None when the client left or the server stops."""
        place = self.server.ask_for_place()
        while not place.given.wait(0.2):
            if self.server.stopping or self.client_left():
                self.server.leave(place)
                self.close_connection = True
                if self.server.stopping:
                    self.refuse(503, "the model server is stopping")
                return None
        return place

    def client_left(self) -> bool:
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable) and self.connection.recv(1, socket.MSG_PEEK) == b""
        except (OSError, ValueError):
            return True

    def forward(self, body: bytes | None, headers: dict[str, str]) -> bool:
        """Whether the engine finished its answer, so that it no longer holds a row for the request."""
        upstream = UnixConnection(self.server.upstream, timeout=None if body is not None else 10)
        done, hung_up = threading.Event(), threading.Event()
        try:
            try:
                upstream.request(self.command, self.path, body=body, headers=headers)
                # getresponse() may drop its own reference to the socket; the watcher keeps one.
                threading.Thread(target=self.watch_client, args=(upstream.sock, done, hung_up), daemon=True).start()
                answer = upstream.getresponse()
            except (OSError, http.client.HTTPException):
                if body is not None and not hung_up.is_set():
                    self.server.answered(503)
                self.refuse(503, "the model server is not ready")
                return False
            if body is not None:
                self.server.answered(answer.status)
            self.close_connection = True
            self.send_response(answer.status)
            self.send_header("Content-Type", answer.headers.get("Content-Type", "application/json"))
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                while chunk := answer.read1(65536):
                    self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                    self.wfile.flush()
            except (OSError, http.client.HTTPException):
                return False  # no terminating chunk: the client sees a broken answer, not a short one
            if answer.length:
                return False
            self.wfile.write(b"0\r\n\r\n")
            return True
        finally:
            done.set()
            upstream.close()

    def watch_client(self, upstream: socket.socket, done: threading.Event, hung_up: threading.Event) -> None:
        """End the generation when the client hangs up, also during a long silent prefill."""
        while not done.is_set():
            try:
                readable, _, _ = select.select([self.connection], [], [], 0.5)
                if not readable:
                    continue
                if self.connection.recv(1, socket.MSG_PEEK) != b"":
                    return  # pipelined bytes: ignored, the connection closes after this answer
            except (OSError, ValueError):
                pass
            if not done.is_set():
                hung_up.set()
                try:
                    upstream.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            return


def registration(sock: str) -> tuple[str, str]:
    """(state, error) of the only model; ('', '') while the server does not answer yet."""
    connection = UnixConnection(sock, timeout=2)
    try:
        connection.request("GET", "/v1/status")
        rows = json.loads(connection.getresponse().read()).get("data") or [{}]
        loom = rows[0].get("loom") or {}
        return str(loom.get("registration", "")), str((loom.get("error") or {}).get("message", "no reason given"))
    except (OSError, http.client.HTTPException, ValueError, AttributeError, LookupError, TypeError):
        return "", ""
    finally:
        connection.close()


def engine_load(sock: str) -> int | None:
    """How many requests the engine itself counts, running and queued; None without an answer."""
    connection = UnixConnection(sock, timeout=2)
    try:
        connection.request("GET", "/v1/status")
        status = json.loads(connection.getresponse().read())["data"][0]["loom"]["status"]
        return int(status["active_requests"]) + int(status["queued_requests"])
    except (OSError, http.client.HTTPException, ValueError, AttributeError, LookupError, TypeError):
        return None
    finally:
        connection.close()


def refuses(sock: str, model: str) -> bool:
    """Whether the server also refuses the smallest request, so that its refusals were not about their size."""
    connection = UnixConnection(sock, timeout=10)
    try:
        connection.request("POST", "/v1/chat/completions", headers={"Content-Type": "application/json"}, body=json.dumps(
            {"model": model, "messages": [{"role": "user", "content": "."}], "max_tokens": 1}))
        return connection.getresponse().status == 503
    except TimeoutError:
        return False  # busy or stuck, but not refusing
    except (OSError, http.client.HTTPException):
        return True
    finally:
        connection.close()


def die_with(parent: int) -> None:
    LIBC.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
    if os.getppid() != parent:  # the launcher died before the line above took effect
        os._exit(1)


def bounded(low: int, high: int):  # noqa: ANN201
    def parse(text: str) -> int:
        if re.fullmatch(r"[0-9]{1,9}", text) is None or not low <= int(text) <= high:
            raise argparse.ArgumentTypeError(f"must be an integer {low}-{high}")
        return int(text)
    return parse


def main() -> int:
    parser = argparse.ArgumentParser(description="AMD Loom behind llama-swap", allow_abbrev=False)
    parser.add_argument("--port", type=bounded(1, 65535), required=True)
    parser.add_argument("--model", required=True, help="target weights; must be a file the manifest pins")
    parser.add_argument("--served-model-name", required=True)
    parser.add_argument("--ctx-size", type=bounded(4096, 262144), required=True, help="context per row")
    parser.add_argument("--rows", type=bounded(1, 8), required=True, help="requests decoded together")
    parser.add_argument("--draft-depth", type=bounded(0, 7), required=True, help="0 turns speculation off")
    parser.add_argument("--memory-gib", type=bounded(8, 88), required=True, help="weights, KV state and workspace")
    parser.add_argument("--prefill-capacity", type=bounded(64, 32768), help="prompt tokens read per step; default: the package's")
    parser.add_argument("--prefix-cache-capacity", type=bounded(1, 64), help="saved prompt prefixes; default: the server's choice")
    args = parser.parse_args()
    if re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,63}", args.served_model_name) is None:
        parser.error("--served-model-name must be a roster key")

    release = Path(__file__).resolve().parent
    manifest = json.loads((release / "manifest.json").read_text())
    preset = manifest["preset"]
    # The package's model card selects the weights. The flag only tells the gateway, which reads the
    # running command, what is served; review checks that it names the target weights.
    if args.model not in {str(release / "tree" / f["path"]) for f in manifest["files"] if f["path"].startswith("package/")}:
        parser.error("--model is not in this release's package")
    state = Path(os.environ.get("LOOM_STATE_DIR", STATE_DIR))
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    # The unit has a private /tmp, and a UNIX socket path may hold only 107 bytes.
    private = Path(tempfile.mkdtemp(prefix="loom-"))
    sock = str(private / "s")
    deployment = private / "deployment.json"
    cache = {"prefill_capacity": args.prefill_capacity, "prefix_cache_capacity": args.prefix_cache_capacity}
    deployment.write_text(json.dumps({
        "name": args.served_model_name,
        "model": {"path": str(release / "tree/package/model.json"), "preset": preset},
        "definition": {
            "kind": "text", "rows": args.rows,
            "context_capacity": args.ctx_size, "draft_depth": args.draft_depth,
            **{name: value for name, value in cache.items() if value is not None},
        },
    }))

    stopping = threading.Event()
    for name in (signal.SIGTERM, signal.SIGINT):
        signal.signal(name, lambda *_: stopping.set())
    # Bound before the child starts: a taken port must not cost a model load.
    relay = Relay(args.port, sock, args.rows)
    launcher = os.getpid()
    child = subprocess.Popen(
        [str(release / "tree/bin/loom-serve"), f"--device={DEVICE}", f"--memory_bytes={args.memory_gib}gib",
         "--model_capacity=1", "--heartbeat_ms=0",
         f"--listen=unix:{sock}", f"--model={deployment}"],
        env={"HOME": str(state), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
        stdin=subprocess.DEVNULL, preexec_fn=lambda: die_with(launcher),
    )
    threading.Thread(target=relay.serve_forever, daemon=True).start()
    code, next_check, last_ready = 0, 0.0, None
    try:
        while not stopping.wait(0.2):
            if child.poll() is not None:
                print(f"loom-server: loom-serve exited with {child.returncode}", file=sys.stderr, flush=True)
                code = 1
                break
            if time.monotonic() >= next_check:
                next_check = time.monotonic() + 2
                phase, error = registration(sock)
                if phase == "failed":
                    print(f"loom-server: the model failed: {error[:300]}", file=sys.stderr, flush=True)
                    code = 1
                    break
                if last_ready is not None and relay.suspect():
                    place = relay.ask_for_place()
                    refused = place.given.is_set() and refuses(sock, args.served_model_name)
                    if place.given.is_set():
                        threading.Thread(target=relay.leave_when_settled, args=(place,), daemon=True).start()
                    else:
                        relay.leave(place)
                    if refused and relay.suspect():
                        print("loom-server: the model refuses every request", file=sys.stderr, flush=True)
                        code = 1
                        break
                    relay.answered(200)
                if phase == "ready":
                    if last_ready is None:
                        relay.answered(200)  # refusals while loading say nothing
                    last_ready = time.monotonic()
                elif last_ready is not None and time.monotonic() - last_ready >= LOST_SECONDS:
                    print(f"loom-server: the model is no longer ready: {phase or 'no answer'}", file=sys.stderr, flush=True)
                    code = 1
                    break
    finally:
        relay.stopping = True
        child.terminate()
        try:
            child.wait(STOP_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
        relay.server_close()
        shutil.rmtree(private, ignore_errors=True)
    return code


if __name__ == "__main__":
    sys.exit(main())
