#!/usr/bin/env python3
"""Pianissimo speech-to-text sidecar (INFER-610).

A loopback-only HTTP server that speaks the small subset of the whisper.cpp
`whisper-server` contract the gateway already uses for /v1/audio/transcriptions:

    POST /inference   multipart/form-data: file (required), language, response_format,
                      temperature, prompt (accepted and ignored except file/language)
                      -> 200 {"task":"transcribe","language":"sv","duration":<s>,"text":"..."}
    GET  /health      -> 200 {"status":"ok"}

Model: KlangAI/pianissimo-sv-onnx (CC BY 4.0), ONNX int8 by default, run on the CPU with
onnx-asr. The model is loaded from a local, pinned directory only; the service never
downloads anything (run it with no network beyond loopback).

Content-blind: nothing about the audio or the transcript is logged. One request at a time is
read, decoded and recognized (a concurrent request waits up to 30 s, then gets 503), so memory stays
bounded at one model plus one clip of at most --max-seconds.

Usage:
    pianissimo-server.py --model-dir /opt/.../pianissimo-sv-onnx [--quantization int8]
                         [--host 127.0.0.1] [--port 8094] [--threads 4] [--max-seconds 120]
"""
from __future__ import annotations

import argparse
import email.parser
import email.policy
import io
import json
import math
import shutil
import struct
import subprocess
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

MAX_BODY_BYTES = 32 * 1024 * 1024
TARGET_RATE = 16000
MIN_RATE, MAX_RATE = 8000, 192000
SOCKET_TIMEOUT_S = 30
FFMPEG_TIMEOUT_S = 60
SUPPORTED_RATES = {8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000}


class BadAudio(Exception):
    pass


def parse_multipart(body: bytes, content_type: str) -> tuple[dict[str, str], bytes | None]:
    """Return (text fields, first file payload). Uses the stdlib MIME parser (cgi is gone)."""
    if "multipart/form-data" not in content_type.lower():
        raise BadAudio("expected multipart/form-data")
    head = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
    msg = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(head + body)
    if not msg.is_multipart():
        raise BadAudio("malformed multipart body")
    fields: dict[str, str] = {}
    file_bytes: bytes | None = None
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        filename = part.get_param("filename", header="content-disposition")
        payload = part.get_payload(decode=True) or b""
        if filename is not None or name == "file":
            if file_bytes is None and (name == "file" or name is None or filename is not None):
                file_bytes = payload
        elif name:
            fields[str(name)] = payload.decode("utf-8", errors="replace")
    return fields, file_bytes


def decode_wav(data: bytes, max_seconds: float) -> tuple[np.ndarray, int]:
    with wave.open(io.BytesIO(data), "rb") as w:
        channels, width, rate, frames = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        if not MIN_RATE <= rate <= MAX_RATE or channels < 1:
            raise BadAudio("unsupported WAV sample rate or channel count")
        if frames / rate > max_seconds:
            raise BadAudio(f"audio longer than {int(max_seconds)} s")
        raw = w.readframes(frames)
    usable = len(raw) - len(raw) % (width * channels)
    raw = raw[:usable]
    if width == 2:
        pcm = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif width == 4:
        pcm = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    elif width == 1:
        pcm = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise BadAudio("unsupported WAV sample width")
    if channels > 1:
        pcm = pcm.reshape(-1, channels).mean(axis=1)
    return pcm, rate


def decode_ffmpeg(data: bytes, max_seconds: float) -> tuple[np.ndarray, int]:
    """Decode any other container (webm/ogg/mp3/m4a) with ffmpeg, if the host has it."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise BadAudio("only PCM WAV is supported on this host")
    try:
        # Decode one second past the cap so an over-long clip is refused instead of cut silently.
        proc = subprocess.run(
            [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
             "-t", str(int(max_seconds) + 1), "-ac", "1", "-ar", str(TARGET_RATE), "-f", "s16le", "pipe:1"],
            input=data, capture_output=True, timeout=FFMPEG_TIMEOUT_S, check=False,
        )
    except (subprocess.TimeoutExpired, OSError) as err:
        raise BadAudio("could not decode audio") from err
    out = proc.stdout[: len(proc.stdout) - len(proc.stdout) % 2]
    if proc.returncode != 0 or not out:
        raise BadAudio("could not decode audio")
    if len(out) / 2 / TARGET_RATE > max_seconds:
        raise BadAudio(f"audio longer than {int(max_seconds)} s")
    return np.frombuffer(out, dtype="<i2").astype(np.float32) / 32768.0, TARGET_RATE


def decode_audio(data: bytes, max_seconds: float) -> tuple[np.ndarray, int]:
    """Decode to mono float32. Every failure becomes BadAudio (a clean 400), never a traceback."""
    try:
        if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
            try:
                pcm, rate = decode_wav(data, max_seconds)
            except (wave.Error, EOFError):
                pcm, rate = decode_ffmpeg(data, max_seconds)  # e.g. float or extensible WAV
        else:
            pcm, rate = decode_ffmpeg(data, max_seconds)
    except BadAudio:
        raise
    except (ValueError, ArithmeticError, struct.error, OSError, MemoryError) as err:
        raise BadAudio("could not decode audio") from err
    if pcm.size == 0:
        raise BadAudio("empty audio")
    if rate not in SUPPORTED_RATES:
        # Linear resample to 16 kHz; only odd rates reach this path.
        n = int(len(pcm) * TARGET_RATE / rate)
        pcm = np.interp(np.linspace(0, len(pcm) - 1, n), np.arange(len(pcm)), pcm).astype(np.float32)
        rate = TARGET_RATE
    return np.ascontiguousarray(pcm, dtype=np.float32), rate


def make_handler(model, gate: threading.Semaphore, max_seconds: float):
    class Handler(BaseHTTPRequestHandler):
        server_version = "pianissimo-sidecar"
        protocol_version = "HTTP/1.1"
        timeout = SOCKET_TIMEOUT_S  # per-socket read timeout: a stalled client cannot hold the slot

        def log_message(self, fmt, *args):  # content-blind: no access log at all
            return

        def _json(self, status: int, obj: dict) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            if self.close_connection:
                # Tell the client (undici's pool in the gateway) not to reuse this socket.
                self.send_header("connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):  # noqa: N802
            if self.path == "/health":
                self._json(200, {"status": "ok"})
            else:
                self._json(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            if self.path != "/inference":
                self.close_connection = True  # the body is never read
                self._json(404, {"error": "not found"})
                return
            try:
                length = int(self.headers.get("content-length", ""))
            except ValueError:
                self.close_connection = True
                self._json(411, {"error": "content-length required"})
                return
            if length <= 0:
                self.close_connection = True
                self._json(400, {"error": "empty body"})
                return
            if length > MAX_BODY_BYTES:
                self.close_connection = True
                self._json(413, {"error": "payload too large"})
                return
            # One request at a time from the first body byte to the transcript: reading, parsing,
            # decoding and recognition all hold the slot, so memory never multiplies.
            # Queue briefly (the body stays in kernel buffers, not in this process) before giving up.
            if not gate.acquire(timeout=SOCKET_TIMEOUT_S):
                self.close_connection = True
                self._json(503, {"error": "busy"})
                return
            try:
                self._transcribe(length)
            finally:
                gate.release()

        def _transcribe(self, length: int) -> None:
            try:
                body = self.rfile.read(length)
            except OSError:
                self.close_connection = True
                return
            if len(body) != length:
                self.close_connection = True
                self._json(400, {"error": "incomplete body"})
                return
            try:
                fields, audio = parse_multipart(body, self.headers.get("content-type", ""))
                del body
                if not audio:
                    raise BadAudio("a 'file' part is required")
                lang = fields.get("language", "sv").strip().lower() or "sv"
                if lang not in ("sv", "auto"):
                    raise BadAudio("this model only transcribes Swedish (language=sv)")
                pcm, rate = decode_audio(audio, max_seconds)
            except BadAudio as err:
                self._json(400, {"error": str(err)})
                return
            except Exception:  # noqa: BLE001 - malformed input must never crash the handler
                self._json(400, {"error": "malformed request"})
                return
            duration = len(pcm) / float(rate)
            if not math.isfinite(duration) or duration <= 0:
                self._json(400, {"error": "empty audio"})
                return
            try:
                text = model.recognize(pcm, sample_rate=rate)
            except Exception:  # noqa: BLE001 - never echo internals or content
                self._json(500, {"error": "recognition failed"})
                return
            self._json(200, {
                "task": "transcribe",
                "language": "sv",
                "duration": round(duration, 3),
                "text": str(text).strip(),
            })

    return Handler


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--model-dir", required=True, help="local directory with the pinned pianissimo-sv-onnx files")
    ap.add_argument("--quantization", default="int8", choices=["int8", "int4", "fp16", "fp32"])
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8094)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--max-seconds", type=float, default=120.0,
                    help="longest accepted clip; longer audio gets 400 (default 120 s, made for spoken turns)")
    args = ap.parse_args(argv)
    if args.host not in ("127.0.0.1", "localhost"):
        print("refusing to bind a non-loopback address; the gateway is the only client", file=sys.stderr)
        return 2
    if not 1 <= args.max_seconds <= 1800:
        print("--max-seconds must be between 1 and 1800", file=sys.stderr)
        return 2

    import onnxruntime as ort  # noqa: PLC0415 - imported late so --help works without it
    import onnx_asr  # noqa: PLC0415

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = args.threads
    opts.inter_op_num_threads = 1
    model_dir = args.model_dir if args.model_dir.startswith(("/", "./")) else "./" + args.model_dir
    model = onnx_asr.load_model(
        model_dir,
        quantization=None if args.quantization == "fp32" else args.quantization,
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )
    # Warm up once so the first real request does not pay graph initialisation.
    model.recognize(np.zeros(TARGET_RATE, dtype=np.float32), sample_rate=TARGET_RATE)

    server = ThreadingHTTPServer((args.host, args.port), make_handler(model, threading.Semaphore(1), args.max_seconds))
    server.daemon_threads = True
    print(f"pianissimo sidecar ready on {args.host}:{args.port}", file=sys.stderr, flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
