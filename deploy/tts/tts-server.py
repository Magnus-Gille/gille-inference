#!/usr/bin/env python3
"""Swedish text-to-speech sidecar (INFER-706): one Piper voice on the CPU, on a UNIX socket.

    POST /speak   {"input": "<text>", "speed": 1.0}  -> 200 audio/wav (mono, 16-bit)
    GET  /health                                     -> 200 {"status": "ok"}

The gateway is the only client and has already checked the request; the limits are repeated here.
One text is spoken at a time. Nothing about the text or the audio is logged, and nothing is ever
downloaded.

Usage: tts-server.py --voice <voice.onnx> --socket <path> [--threads 2]
"""
import argparse
import io
import json
import os
import socket
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY_BYTES = 32 * 1024
MAX_CHARS = 2000
MAX_AUDIO_SECONDS = 300
SOCKET_TIMEOUT_S = 30


class TooLong(Exception):
    pass


def parse_request(body):
    """Return (text, speed), or None when the request is not valid."""
    try:
        data = json.loads(body)
        text, speed = data["input"], data.get("speed", 1.0)
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return None
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_CHARS:
        return None
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 0.5 <= speed <= 2:
        return None
    return text, float(speed)


def speak(voice, make_config, text, speed):
    """The whole text as one WAV file. Stops at MAX_AUDIO_SECONDS, so memory stays bounded."""
    rate = voice.config.sample_rate
    out = io.BytesIO()
    frames = 0
    with wave.open(out, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        base = voice.config.length_scale or 1.0
        for chunk in voice.synthesize(text, make_config(length_scale=base / speed)):
            pcm = chunk.audio_int16_bytes
            frames += len(pcm) // 2
            if frames > MAX_AUDIO_SECONDS * rate:
                raise TooLong
            wav.writeframes(pcm)
    if frames == 0:
        raise ValueError("no audio")
    return out.getvalue()


def make_handler(synthesize, gate):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = SOCKET_TIMEOUT_S

        def log_message(self, *args):  # content-blind: no access log
            return

        def _send(self, status, body, content_type="application/json"):
            self.send_response(status)
            self.send_header("content-type", content_type)
            self.send_header("content-length", str(len(body)))
            if self.close_connection:
                self.send_header("connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _refuse(self, status, reason):
            self.close_connection = True
            self._send(status, json.dumps({"error": reason}).encode())

        def do_GET(self):  # noqa: N802
            if self.path == "/health":
                self._send(200, b'{"status":"ok"}')
            else:
                self._refuse(404, "not found")

        def do_POST(self):  # noqa: N802
            if self.path != "/speak":
                return self._refuse(404, "not found")
            length = self.headers.get("content-length", "")
            if not (length.isascii() and length.isdigit()) or not 0 < int(length[:9]) <= MAX_BODY_BYTES:
                return self._refuse(400, "bad length")
            body = self.rfile.read(int(length))
            request = parse_request(body) if len(body) == int(length) else None
            if request is None:
                return self._refuse(400, "bad request")
            if not gate.acquire(timeout=SOCKET_TIMEOUT_S):
                return self._refuse(503, "busy")
            try:
                audio = synthesize(*request)
            except TooLong:
                return self._refuse(422, "too long")
            except Exception:  # noqa: BLE001 - never echo internals or content
                return self._refuse(500, "synthesis failed")
            finally:
                gate.release()
            self._send(200, audio, "audio/wav")

    return Handler


class UnixServer(ThreadingHTTPServer):
    address_family = socket.AF_UNIX
    daemon_threads = True

    def server_bind(self):
        # HTTPServer.server_bind expects a host and port.
        if os.path.exists(self.server_address):
            os.unlink(self.server_address)
        self.socket.bind(self.server_address)
        self.server_name, self.server_port = "gille-tts", 0

    def handle_error(self, request, client_address):  # a client that left; no traceback
        return


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--voice", required=True, help="local .onnx voice with its .onnx.json beside it")
    parser.add_argument("--socket", required=True)
    parser.add_argument("--threads", type=int, default=2)
    args = parser.parse_args(argv)

    import onnxruntime  # noqa: PLC0415 - imported late so --help works without it
    from piper import PiperVoice, SynthesisConfig  # noqa: PLC0415

    voice = PiperVoice.load(args.voice)
    # Piper opens its session with one thread per core; this one keeps to the unit's CPU share.
    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = args.threads
    options.inter_op_num_threads = 1
    voice.session = onnxruntime.InferenceSession(args.voice, sess_options=options, providers=["CPUExecutionProvider"])

    def synthesize(text, speed):
        return speak(voice, SynthesisConfig, text, speed)

    synthesize("Klar.", 1.0)  # the first request does not pay for the warm-up
    server = UnixServer(args.socket, make_handler(synthesize, threading.Semaphore(1)))
    print("tts sidecar ready", file=sys.stderr, flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main(sys.argv[1:])
