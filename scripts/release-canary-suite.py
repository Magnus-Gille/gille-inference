#!/usr/bin/env python3
"""Release canary suite for a new model on an OpenAI-compatible llama-server endpoint.

Runs a fixed set of functional checks plus a latency/throughput measurement against one endpoint
and writes `results.json` and `REPORT.md` to --out-dir. Standard library only. It never starts or
stops a server: the operator runs it inside an owner-approved GPU window (maintenance:run) against
a transient loopback llama-server, or later through the gateway over HTTPS with a bearer token in
$CANARY_API_KEY. Tool-call conformance is NOT covered here; run scripts/toolcall-agentic-gate.py.

Every check is fail-closed: a transport error, an SSE error event, a stream without [DONE], or a
measurement the endpoint does not expose is a FAIL (or an explicit "unverified" FAIL), never a
silent PASS.

Checks (PASS/FAIL, raw answers kept in results.json):
  text-*         short prompts with whole-answer oracles (arithmetic, Swedish, strict JSON types)
  reasoning-*    one arithmetic question with thinking off and on (--thinking-control); the answer and the mode
                 are scored separately; high needs observable reasoning (non-blank text or a
                 positive token count) and off needs an explicit empty field or zero count
  image          two generated PNGs (red|blue and blue|red); both left/right answers must match
  long-<N>k      a random needle at 50 % depth; the prompt is calibrated against the endpoint's
                 reported prompt_tokens and the PASS requires the measured size within tolerance
  speed-<N>      streamed requests at a calibrated prompt size (every run within max(tolerance x N,
                 8) tokens): TTFT, and decode tokens/s only from llama.cpp `timings`; chunks/s and
                 end-to-end rates are reported separately; MTP draft acceptance only from complete
                 counter pairs; --decode-clock client uses the first-to-last-chunk span instead

  model-identity every response must name --model (or an --accept-model alias); a response
                 without a model id makes it unverified, another id is a mismatch

Every request has a total-byte cap, an SSE line cap and a wall-clock deadline (SIGALRM, so the
script needs POSIX and the main thread), and the whole run has --suite-deadline: checks that would
start after it are recorded as not run. Name resolution runs in a helper thread bounded by the
request's remaining time, because the C library's resolver cannot be interrupted by SIGALRM; a
loopback or IP endpoint inside a GPU window still avoids the lookup entirely.
  sampling       opt-in: the model's recommended sampling (temperature 1.0, top_p 0.95, top_k 20):
                 top_k 1 equals greedy, one seed repeats and different seeds vary, a simple sum
                 stays right, plus the spread of a one-word choice to compare between engines
  parallel-<N>   opt-in: N streams released together, each told to start with its own code (an answer
                 with another stream's code is a FAIL); per-stream and aggregate tokens/s
  cache-<N>k     opt-in: a second chat turn on an N thousand token history with the prompt cache on;
                 TTFT of both turns and the cached tokens; how much was cached is reported, not judged,
                 but a missing counter or a history of another size is a FAIL
  json-<case>    opt-in: answers under response_format from deploy/canary/loom/json-cases.json, without and
                 with thinking; every answer must finish and satisfy its schema. --json-constraint also
                 sends the compiled table that a constrained Loom package needs (INFER-693)
  json-mixed     two constrained and two ordinary streams at once; the ordinary ones must answer 391
  json-speed     decode tokens/s of one prompt with and without the format, reported but not judged; the
                 streamed answers under the format must be valid
  forced-<case>  opt-in: calls demanded by tool_choice, from deploy/canary/loom/tool-cases.json, without
                 and with thinking; only offered tools with arguments that satisfy their schema may be
                 called. --json-constraint also sends the compiled table (INFER-701)
  forced-stream  two of those calls streamed; forced-mixed: two forced and two ordinary streams at once
  forced-speed   completion tokens per wall second of one call, demanded and left to the model; reported,
                 and only the demanded calls are judged
  creative       only with --creative-out: a single-file HTML animation, saved as generated output
                 and statically screened for external resources (render it in an isolated browser
                 with network blocked before calling it self-contained)

Usage:
  release-canary-suite.py --base-url http://127.0.0.1:5920 --model qwen4-35b-a3b --out-dir DIR
    [--only text,reasoning,image,long,speed,sampling,parallel,cache,json,forced,creative] [--long-k 32,128]
    [--long-tolerance 0.15] [--unique-prompts [--paired-prompts]] [--parallel 2,4] [--cache-k 20]
    [--json-cases object,invoice,tree]
    [--speed-prompts 100,4000,16000] [--speed-reps 3] [--max-tokens 256] [--long-max-tokens 50] [--timeout 900]
    [--request-deadline S] [--max-response-bytes N] [--max-line-bytes N]
    [--creative-out FILE]
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import hashlib
import http.client
import html as htmllib
import ipaddress
import json
import math
import multiprocessing
import os
import random
import re
import secrets
import signal
import socket
from html.parser import HTMLParser
import statistics
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

GROUPS = ("text", "reasoning", "image", "long", "speed", "sampling", "parallel", "cache", "json", "forced", "creative")
OPT_IN_GROUPS = {"sampling", "parallel", "cache", "json", "forced", "creative"}
JSON_CASES = Path(__file__).resolve().parent.parent / "deploy/canary/loom/json-cases.json"
JSON_CASES_FILES = {
    "json-cases.json": JSON_CASES,
    "json-cases-atem15.json": JSON_CASES.with_name("json-cases-atem15.json"),
}
TOOL_CASES = JSON_CASES.with_name("tool-cases.json")
TOOL_CASES_FILES = {
    "tool-cases.json": TOOL_CASES,
    "tool-cases-atem15.json": JSON_CASES.with_name("tool-cases-atem15.json"),
}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow redirects: a redirect could change origin or downgrade transport."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401, PLR0913
        raise urllib.error.HTTPError(req.full_url, code, f"refusing redirect to {newurl}", headers, fp)


_STALLED_LOOKUPS: dict = {}
_STALLED_LOOKUPS_LOCK = threading.Lock()


def resolve_bounded(host: str, port: int, limit: float) -> list:
    """getaddrinfo() bounded in time (INFER-546). The C library's name resolution cannot be
    interrupted by SIGALRM, so it runs in a daemon helper thread; a lookup that outlives the limit
    is abandoned (the thread ends with the process) and the request fails on its deadline. While an
    abandoned lookup for the same endpoint is still running, no new one is started: the request
    fails at once, so a stalled resolver costs at most one thread per endpoint.

    Completion is tracked with an Event the resolver sets in `finally`, not Thread.is_alive(): on
    some CPython versions a SIGALRM exception that interrupts join() leaves is_alive() false while
    the lookup is still running."""
    key = (host, port)
    done = threading.Event()
    result: dict = {}

    def lookup() -> None:
        try:
            result["infos"] = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
        except Exception as exc:  # noqa: BLE001 - handed back to the caller (e.g. UnicodeError from IDNA)
            result["error"] = exc
        finally:
            done.set()

    # Start and registration happen with SIGALRM blocked, so the request deadline cannot fall
    # between them: a lookup is marked pending exactly when its worker really started. A failed
    # start leaves no marker. The marker is set before the wait, which the deadline may interrupt.
    masked = hasattr(signal, "pthread_sigmask")
    previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM}) if masked else None
    try:
        with _STALLED_LOOKUPS_LOCK:
            pending = _STALLED_LOOKUPS.get(key)
            if pending is not None and not pending.is_set():
                raise TimeoutError(f"name resolution for {host!r} is still pending from an earlier request")
            threading.Thread(target=lookup, name="canary-resolve", daemon=True).start()
            _STALLED_LOOKUPS[key] = done
    finally:
        if masked:
            signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
    if not done.wait(max(0.001, limit)):
        # A socket-level timeout: wall_clock labels it "deadline" only when the request's wall-clock
        # budget, not the shorter --timeout, is what ran out.
        raise TimeoutError(f"name resolution for {host!r} did not finish within {limit:.3g} s")
    if "error" in result:
        raise result["error"]
    if "infos" not in result:
        raise OSError(f"name resolution for {host!r} returned nothing")
    return result["infos"]


def bounded_create_connection(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, **_kwargs):
    """socket.create_connection() whose name resolution is bounded by the socket timeout (the
    request's remaining time); an IP literal is connected directly."""
    host, port = address
    try:
        # A zone-scoped IPv6 literal (fe80::1%en0) needs the resolver's interface index.
        literal = None if "%" in host else ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        # An IP literal never goes through getaddrinfo (socket.create_connection would call it on
        # this thread): connect directly with the address's own family.
        family = socket.AF_INET6 if literal.version == 6 else socket.AF_INET
        sockaddr = (host, port, 0, 0) if literal.version == 6 else (host, port)
        targets = [(family, socket.SOCK_STREAM, 0, "", sockaddr)]
    else:
        limit = timeout if isinstance(timeout, (int, float)) else 30.0
        targets = resolve_bounded(host, port, limit)
    last: OSError | None = None
    for family, socktype, proto, _canonname, sockaddr in targets:
        sock = None
        try:
            sock = socket.socket(family, socktype, proto)
            if isinstance(timeout, (int, float)):
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sockaddr)
            return sock
        except OSError as exc:
            last = exc
            if sock is not None:
                sock.close()
    raise last if last is not None else OSError(f"no addresses for {host!r}")


class BoundedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = bounded_create_connection


class BoundedHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(BoundedHTTPConnection, req)


# HTTPS exists only when Python was built with ssl. Without it, a plain-HTTP loopback run still
# works and an https URL is refused by the opener ("unknown url type"), failing closed.
BOUNDED_HANDLERS: list = [BoundedHTTPHandler]
if hasattr(http.client, "HTTPSConnection") and hasattr(urllib.request, "HTTPSHandler"):
    class BoundedHTTPSConnection(http.client.HTTPSConnection):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._create_connection = bounded_create_connection

    class BoundedHTTPSHandler(urllib.request.HTTPSHandler):
        def https_open(self, req):
            kwargs = {"context": self._context}
            if hasattr(self, "_check_hostname"):
                kwargs["check_hostname"] = self._check_hostname
            return self.do_open(BoundedHTTPSConnection, req, **kwargs)

    BOUNDED_HANDLERS.append(BoundedHTTPSHandler)


USER_AGENT = "gille-release-canary/1.0"


def is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _https_proxy_from_env() -> str | None:
    """Resolve HTTPS proxy from env with urllib/curl precedence (lowercase https_proxy wins,
    and an explicit empty https_proxy='' clears HTTPS_PROXY). Fail closed unless the proxy URL
    uses http://: Python stdlib urllib.request.ProxyHandler only supports HTTP CONNECT and
    silently downgrades https:// or non-HTTP proxy schemes to plaintext TCP CONNECT."""
    for name in ("https_proxy", "HTTPS_PROXY"):
        if name in os.environ:
            value = os.environ[name].strip()
            if not value:
                return None
            parsed = urllib.parse.urlparse(value)
            if parsed.scheme.lower() != "http" or not parsed.hostname:
                raise ValueError(
                    "unsupported HTTPS_PROXY/https_proxy URL: Python urllib only supports http:// CONNECT proxies"
                )
            _ = parsed.port
            return value
    return None


def build_opener_for_url(url: str) -> urllib.request.OpenerDirector:
    """Keep http:// and loopback requests direct (ProxyHandler({})) so an inherited proxy never
    sees local loopback/LAN traffic. For non-loopback https://, honor https_proxy/HTTPS_PROXY
    (http:// CONNECT proxies only) via an explicit {"https": ...} proxy map so proxied sandboxes
    can reach the public HTTPS gateway, while always keeping NoRedirect and bounded name
    resolution (INFER-787)."""
    parsed = urllib.parse.urlparse(url)
    scheme = parsed.scheme.lower()
    host = parsed.hostname or ""
    proxy = _https_proxy_from_env() if (scheme == "https" and host and not is_loopback(host)) else None
    proxies = {"https": proxy} if proxy else {}
    return urllib.request.build_opener(urllib.request.ProxyHandler(proxies), NoRedirect, *BOUNDED_HANDLERS)


# Direct-only default opener (retained for compatibility).
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect, *BOUNDED_HANDLERS)


def validate_endpoint(base_url: str) -> None:
    parsed = urllib.parse.urlparse(base_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise SystemExit(f"--base-url must be an http(s) URL, got {base_url!r}")
    if os.environ.get("CANARY_API_KEY") and parsed.scheme != "https" and not is_loopback(parsed.hostname):
        raise SystemExit("refusing to send CANARY_API_KEY over cleartext HTTP to a non-loopback host")


def post(base: str, body: dict, timeout: float, suite_end: float = math.inf):
    headers = {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
    }
    key = os.environ.get("CANARY_API_KEY")
    if key:
        headers["Authorization"] = f"Bearer {key}"
    url = base.rstrip("/") + "/v1/chat/completions"
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers=headers,
        method="POST",
    )
    # Last check before the transport opens, after serialization: never start a POST past cutoff.
    if time.monotonic() >= suite_end:
        raise ResponseLimit("suite_deadline", "suite deadline reached before the request was sent")
    return build_opener_for_url(url).open(req, timeout=timeout)


class ResponseLimit(RuntimeError):
    """The endpoint exceeded a response bound; `limit` names which one."""

    def __init__(self, limit: str, detail: str):
        super().__init__(f"response limit '{limit}' exceeded: {detail}")
        self.limit = limit


def bounded_chunks(resp, args, deadline: float):
    """Yield raw body chunks, failing on the total-byte cap or the request's monotonic deadline.
    `read1` returns after one socket read, so a trickling endpoint cannot hold a read open past
    the deadline by more than one socket timeout."""
    total = 0
    reader = getattr(resp, "read1", resp.read)
    while True:
        if time.monotonic() > deadline:
            raise ResponseLimit("deadline", f"request took longer than {args.request_deadline:g} s")
        chunk = reader(65536)
        if not chunk:
            return
        total += len(chunk)
        if total > args.max_response_bytes:
            raise ResponseLimit("total_bytes", f"more than {args.max_response_bytes} bytes")
        yield chunk


def read_body(resp, args, deadline: float) -> bytes:
    return b"".join(bounded_chunks(resp, args, deadline))


SSE_TERMINATOR = re.compile(rb"[\r\n]")


def bounded_lines(resp, args, deadline: float):
    """Yield the lines of a streamed body, without their terminators. As in the SSE format, CR, LF
    and CRLF each end a line (a CRLF split across two reads is one terminator). The bytes kept
    for the current line are capped as they arrive, so no run of bytes, CRs included, can grow
    the retained line past --max-line-bytes."""
    line = bytearray()
    after_cr = False

    def grow(segment: bytes) -> None:
        if len(line) + len(segment) > args.max_line_bytes:
            raise ResponseLimit("line_bytes", f"an SSE line longer than {args.max_line_bytes} bytes")
        line.extend(segment)

    for chunk in bounded_chunks(resp, args, deadline):
        pos = 0
        if after_cr and chunk[:1] == b"\n":
            pos = 1
        after_cr = False
        while pos < len(chunk):
            match = SSE_TERMINATOR.search(chunk, pos)
            if match is None:
                grow(chunk[pos:])
                break
            end = match.start()
            grow(chunk[pos:end])
            yield bytes(line)
            line.clear()
            if chunk[end:end + 1] == b"\r":
                if end + 1 < len(chunk):
                    pos = end + 2 if chunk[end + 1:end + 2] == b"\n" else end + 1
                else:
                    after_cr = True
                    pos = end + 1
            else:
                pos = end + 1
    if line:
        yield bytes(line)


@contextlib.contextmanager
def wall_clock(args, deadline: float):
    """Hard wall-clock limit for one whole HTTP exchange (connect, headers, body). SIGALRM
    interrupts any blocking socket call, so slow headers or a trickling body cannot hold the run
    past the deadline; the socket timeout alone only bounds inactivity."""
    if not wall_clock_supported():
        raise RuntimeError("the request deadline needs SIGALRM on the main thread (POSIX)")
    if signal.getitimer(signal.ITIMER_REAL)[0] > 0:
        raise RuntimeError("ITIMER_REAL is already in use; the canary needs exclusive use of it")

    def expired(why: str) -> ResponseLimit:
        return ResponseLimit("deadline", why)

    # The socket timeout is min(--timeout, remaining); only when the remaining time set it is a
    # socket timeout the deadline itself.
    capped = deadline - time.monotonic() <= args.timeout

    def on_alarm(signum, frame):
        raise expired("request passed its deadline")

    previous = signal.getsignal(signal.SIGALRM)
    try:
        signal.signal(signal.SIGALRM, on_alarm)
        signal.setitimer(signal.ITIMER_REAL, max(0.001, deadline - time.monotonic()))
        yield
    except (TimeoutError, socket.timeout, urllib.error.URLError) as exc:
        # The socket timeout is capped at the remaining time, so on some platforms (macOS) it fires
        # just before the alarm; at the deadline that is the same limit, labelled the same way.
        reason = getattr(exc, "reason", exc)
        if capped and isinstance(reason, (TimeoutError, socket.timeout)) and time.monotonic() >= deadline - 0.25:
            raise expired("socket timed out at the request deadline") from exc
        raise
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
    if time.monotonic() > deadline:
        raise expired("request finished after its deadline")


def wall_clock_supported() -> bool:
    return hasattr(signal, "setitimer") and threading.current_thread() is threading.main_thread()


def request_deadline(args, t0: float) -> float:
    """Per-request deadline, never past the suite-wide cutoff. Called before every exchange opens
    its transport, so no request starts once the suite budget is spent."""
    if t0 >= args.suite_end:
        raise ResponseLimit("suite_deadline", "suite deadline reached before this request started")
    return min(t0 + args.request_deadline, args.suite_end)


def request_timeout(args, deadline: float) -> float:
    return max(0.001, min(args.timeout, deadline - time.monotonic()))


def thinking_fields(args, on: bool) -> dict:
    """Request fields selecting thinking on/off for --thinking-control: `kwargs` (llama-server's
    chat_template_kwargs.enable_thinking, the documented Qwen control), `effort` (OpenAI-style
    reasoning_effort high/off; not every gateway accepts "off"), `effort-low` (reasoning_effort
    high/low for models whose template cannot turn thinking fully off), or `none` (send nothing;
    the reasoning-* mode checks are then unverified)."""
    if args.thinking_control == "kwargs":
        return {"chat_template_kwargs": {"enable_thinking": on}}
    if args.thinking_control == "effort":
        return {"reasoning_effort": "high" if on else "off"}
    if args.thinking_control == "effort-low":
        return {"reasoning_effort": "high" if on else "low"}
    return {}


def sampling_fields(args) -> dict:
    """An explicit temperature on every request, so two engines with different defaults (one greedy,
    one sampling) answer under the same rule. Unset, each server's own default applies."""
    temperature = getattr(args, "temperature", None)
    return {} if temperature is None else {"temperature": temperature}


def chat(args, messages, **extra) -> dict:
    body = {"model": args.model, "messages": messages, "max_tokens": extra.pop("max_tokens", 1024)}
    body.update(sampling_fields(args))
    body.update(extra)
    t0 = time.monotonic()
    deadline = request_deadline(args, t0)
    with wall_clock(args, deadline), post(args.base_url, body, request_timeout(args, deadline), args.suite_end) as resp:
        data = json.loads(read_body(resp, args, deadline))
    if "error" in data:
        raise RuntimeError(f"endpoint error: {str(data['error'])[:300]}")
    note_model(args, data.get("model"))
    data["_wall_s"] = time.monotonic() - t0
    return data


def message_of(data: dict) -> dict:
    return data["choices"][0]["message"]


def content_of(data: dict) -> str:
    return (message_of(data).get("content") or "").strip()


def telemetry(data: dict) -> dict:
    """Why an answer looks the way it does, without its text: finish_reason, completion tokens and
    the length of any separated reasoning. An empty answer with finish_reason "length" and a long
    reasoning field means the token budget went to thinking, not that the model missed the needle."""
    try:
        choice = data["choices"][0]
        msg = choice.get("message") or {}
    except (KeyError, IndexError, TypeError, AttributeError):
        return {"finish_reason": None, "completion_tokens": None, "reasoning_chars": None}
    finish = choice.get("finish_reason")
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    tokens = usage.get("completion_tokens")
    reasoning = msg.get("reasoning_content") if isinstance(msg, dict) else None
    return {
        "finish_reason": finish if isinstance(finish, str) and len(finish) <= 32 else None,
        "completion_tokens": tokens if isinstance(tokens, int) and not isinstance(tokens, bool) and tokens >= 0 else None,
        "reasoning_chars": len(reasoning) if isinstance(reasoning, str) else 0,
    }


def png_two_colour(left: tuple, right: tuple, width: int = 256, height: int = 128) -> bytes:
    half = width // 2
    row = b"\x00" + bytes(left) * half + bytes(right) * (width - half)
    rows = row * height

    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


FILLER = (
    "The archive room held ledgers about grain prices, river levels, and the slow repair of the "
    "old bridge. Clerks copied each entry twice and filed the copies in separate cabinets. "
)


def filler(reps: int) -> str:
    return FILLER * max(1, reps)


class Results(list):
    """The results list, carrying the suite-wide cutoff so every check can see it."""

    suite_end = math.inf


def results_suite_end(results) -> float:
    return getattr(results, "suite_end", math.inf)


def record(results: list, name: str, passed: bool, **detail) -> None:
    results.append({"name": name, "passed": bool(passed), **detail})
    shown = {k: v for k, v in detail.items() if k not in {"answer", "runs"}}
    print(f"{'PASS' if passed else 'FAIL'} {name} {json.dumps(shown)[:300]}", flush=True)


def note_model(args, model) -> None:
    """Record the model identity the endpoint reported for one response (None when it gave none)."""
    key = model if isinstance(model, str) and model else None
    args.observed_models[key] = args.observed_models.get(key, 0) + 1


def model_identity_check(args, results) -> None:
    observed = {k: v for k, v in args.observed_models.items() if k is not None}
    missing = args.observed_models.get(None, 0)
    accepted = {args.model, *args.accept_model}
    unexpected = sorted(set(observed) - accepted)
    if missing or not observed:
        verdict = "unverified"
    else:
        verdict = "mismatch" if unexpected else "matches"
    record(results, "model-identity", verdict == "matches", verdict=verdict, requested=args.model,
           accepted=sorted(accepted), observed=observed, responses_without_model=missing, unexpected=unexpected)


def http_error_fields(exc: Exception) -> dict:
    """When a request was refused and what the server said; nothing for other errors."""
    if not isinstance(exc, urllib.error.HTTPError):
        return {}
    try:
        body = exc.read(2000).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 - the answer may be cut off or already closed
        body = None
    return {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "body": body}


def worker_error(exc: Exception) -> str:
    fields = http_error_fields(exc)
    return f"{type(exc).__name__}: {exc}"[:300] + (f" at {fields['at']}: {(fields['body'] or '')[:300]}" if fields else "")


def run_check(results, name, fn):
    if time.monotonic() >= results_suite_end(results):
        record(results, name, False, error="not run: suite deadline reached", limit="suite_deadline")
        return
    try:
        fn()
    except Exception as exc:  # transport or protocol failure is a FAIL, never a skip
        extra = {"limit": exc.limit} if isinstance(exc, ResponseLimit) else {}
        extra.update(http_error_fields(exc))
        record(results, name, False, error=f"{type(exc).__name__}: {exc}"[:500], **extra)


def whole(text: str, expected: str, ci: bool = False) -> bool:
    """The whole answer is `expected`, allowing only surrounding whitespace and one final . or !"""
    flags = re.IGNORECASE if ci else 0
    return re.fullmatch(rf"\s*{re.escape(expected)}[.!]?\s*", text, flags) is not None


def strict_json_ok(text: str) -> bool:
    try:
        obj = json.loads(text.strip())
    except ValueError:
        return False
    if not isinstance(obj, dict) or set(obj) != {"name", "year"}:
        return False
    year = obj["year"]
    return obj["name"] == "Ada" and isinstance(year, int) and not isinstance(year, bool) and year == 1815


def text_checks(args, results):
    cases = [
        ("text-arith", "What is 17 * 23? Reply with the number only.", lambda a: whole(a, "391")),
        ("text-swedish", "Vad heter Sveriges huvudstad? Svara med ett ord.", lambda a: whole(a, "stockholm", ci=True)),
        (
            "text-json",
            'Return only a JSON object with exactly the keys "name" (string "Ada") and "year" '
            "(integer 1815). No prose and no code fences.",
            strict_json_ok,
        ),
    ]
    for name, prompt, oracle in cases:
        def fn(name=name, prompt=prompt, oracle=oracle):
            data = chat(args, [{"role": "user", "content": prompt}], **thinking_fields(args, False),
                        max_tokens=args.text_max_tokens)
            answer = content_of(data)
            record(results, name, oracle(answer), answer=answer, wall_s=round(data["_wall_s"], 2), **telemetry(data))
        run_check(results, name, fn)


def reasoning_tokens(data: dict):
    """Reasoning-token count from either usage location (OpenAI nested
    `completion_tokens_details.reasoning_tokens`, or the flat `reasoning_tokens` the gateway also
    reads). Any valid positive count wins; None when neither location holds a valid count."""
    usage = data.get("usage") or {}
    details = usage.get("completion_tokens_details") or {}
    values = [v for v in (details.get("reasoning_tokens"), usage.get("reasoning_tokens"))
              if isinstance(v, int) and not isinstance(v, bool) and v >= 0]
    return max(values) if values else None


def reasoning_evidence(data: dict) -> str:
    """'present' (non-blank reasoning text or a positive token count), 'absent' (an explicit empty
    reasoning field or a zero count), or 'missing' (the endpoint reported neither)."""
    msg = message_of(data)
    thinking = msg.get("reasoning_content")
    r_tokens = reasoning_tokens(data)
    if (isinstance(thinking, str) and thinking.strip()) or (r_tokens is not None and r_tokens > 0):
        return "present"
    if isinstance(thinking, str) or r_tokens == 0:
        return "absent"
    return "missing"


def reasoning_checks(args, results):
    question = (
        "A train leaves at 09:47 and the trip takes 2 hours 38 minutes. "
        "At what time does it arrive? Answer as HH:MM only."
    )
    for effort in ("off", "high"):
        def fn(effort=effort):
            if args.thinking_control == "none":
                record(results, f"reasoning-{effort}", False, mode="unverified",
                       error="--thinking-control none: the mode cannot be requested")
                return
            if effort == "off" and args.thinking_control == "effort-low":
                record(results, "reasoning-off", False, mode="unverified",
                       error="--thinking-control effort-low: off mode cannot be requested")
                return
            data = chat(args, [{"role": "user", "content": question}], **thinking_fields(args, effort == "high"),
                        max_tokens=4096)
            msg = message_of(data)
            answer = (msg.get("content") or "").strip()
            thinking = msg.get("reasoning_content") if isinstance(msg.get("reasoning_content"), str) else ""
            r_tokens = reasoning_tokens(data)
            answer_ok = whole(answer, "12:25")
            evidence = reasoning_evidence(data)
            if effort == "high":
                mode = "conforms" if evidence == "present" else "unverified"
            elif evidence == "present" or "<think" in answer.lower():
                mode = "violated"
            else:
                # Off needs this response's own explicit evidence: an empty reasoning field or a
                # zero reasoning-token count. Missing telemetry is unverified, never conforming.
                mode = "conforms" if evidence == "absent" else "unverified"
            record(
                results,
                f"reasoning-{effort}",
                answer_ok and mode == "conforms",
                answer=answer[-200:],
                answer_ok=answer_ok,
                mode=mode,
                evidence=evidence,
                reasoning_chars=len(thinking),
                reasoning_tokens=r_tokens,
                wall_s=round(data["_wall_s"], 2),
            )
        run_check(results, f"reasoning-{effort}", fn)


COLOURS = {"red": (255, 0, 0), "blue": (0, 0, 255)}
# The whole answer must be the requested two-field form (surrounding whitespace and one final . or !).
LEFT_RIGHT = re.compile(r"\s*left\s*:\s*(\w+)\s*,\s*right\s*:\s*(\w+)\s*[.!]?\s*", re.IGNORECASE)


def image_check(args, results):
    def fn():
        answers = []
        ok = True
        for left, right in (("red", "blue"), ("blue", "red")):
            url = "data:image/png;base64," + base64.b64encode(png_two_colour(COLOURS[left], COLOURS[right])).decode()
            data = chat(
                args,
                [{
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": url}},
                        {"type": "text", "text": "The image has a left half and a right half, each one solid colour. "
                                                 "Reply exactly in the form 'left: <colour>, right: <colour>'."},
                    ],
                }],
                **thinking_fields(args, False),
                max_tokens=args.image_max_tokens,
            )
            answer = content_of(data)
            match = LEFT_RIGHT.fullmatch(answer)
            got = (match.group(1).lower(), match.group(2).lower()) if match else None
            answers.append({"expected": [left, right], "answer": answer, "parsed": got, **telemetry(data)})
            ok = ok and got == (left, right)
        record(results, "image", ok, answers=answers)
    run_check(results, "image", fn)


MAX_GROWTH = 4.0          # never scale the prompt by more than this per calibration step
MAX_PROMPT_CHARS_PER_TOKEN = 12  # absolute prompt budget: target tokens x this many characters


def calibrate_reps(reps: int, target: int, measured, budget_chars: int):
    """Next filler repetition count from the endpoint's reported prompt size, or None if the
    report is implausible or the next prompt would exceed the budget (fail calibration)."""
    if not isinstance(measured, int) or measured <= 0:
        return None
    ratio = target / measured
    if not 1 / MAX_GROWTH <= ratio <= MAX_GROWTH:
        return None
    nxt = max(1, round(reps * ratio))
    if nxt * len(FILLER) > budget_chars:
        return None
    return nxt


def long_checks(args, results):
    for k in args.long_sizes:
        def fn(k=k):
            target = k * 1000
            reps = max(1, (target * 4) // len(FILLER))  # first guess: about 4 characters per token
            attempts = []
            for _ in range(3):
                code = f"ORCHID-{random.randint(1000, 9999)}"
                half = filler(reps // 2)
                prompt = (half + f"\nImportant: the secret code is {code}.\n" + half +
                          "\nWhat is the secret code? Reply with the code only.")
                data = chat(args, [{"role": "user", "content": prompt}], **thinking_fields(args, False),
                            max_tokens=args.long_max_tokens)
                measured = (data.get("usage") or {}).get("prompt_tokens")
                answer = content_of(data)
                attempts.append({"reps": reps, "prompt_tokens": measured, "answer": answer, "found": whole(answer, code),
                                 "prompt_per_second": (data.get("timings") or {}).get("prompt_per_second"),
                                 **telemetry(data)})
                if not isinstance(measured, int) or measured <= 0:
                    break
                if abs(measured - target) <= args.long_tolerance * target:
                    break
                nxt = calibrate_reps(reps, target, measured, target * MAX_PROMPT_CHARS_PER_TOKEN)
                if nxt is None:
                    attempts.append({"calibration": "refused: implausible prompt_tokens or prompt over budget"})
                    break
                reps = nxt
            last = [a for a in attempts if "prompt_tokens" in a][-1]
            measured = last["prompt_tokens"]
            size_ok = isinstance(measured, int) and abs(measured - target) <= args.long_tolerance * target
            record(results, f"long-{k}k", bool(last["found"] and size_ok), size_verified=size_ok,
                   prompt_tokens=measured, target_tokens=target, attempts=attempts)
        run_check(results, f"long-{k}k", fn)


SPEED_INSTRUCTION = "\nWrite a short story (about 200 words) about a lighthouse keeper."
# Speculative decoding guesses code far better than prose, so a drafter needs both to be judged.
SPEED_TASKS = {
    "story": SPEED_INSTRUCTION,
    "code": "\nIgnore the notes above. Write a complete Python module with a class LRUCache (get, put, delete, resize, "
            "statistics), type hints, docstrings and unittest tests. Reply with the code only.",
}


def filler_chars(chars: int) -> str:
    """Filler text of about `chars` characters, cut at a word boundary (fine-grained for short prompts)."""
    text = FILLER * (chars // len(FILLER) + 1)
    cut = text[:max(0, chars)]
    return cut[:cut.rfind(" ")] if " " in cut and len(cut) < len(text) else cut


def speed_note(args, chars: int) -> str:
    """A random note, or with --paired-prompts the same series in every run of the suite: at temperature 0
    two servers then answer the same prompts, and their speeds are compared on nearly the same text."""
    if not args.paired_prompts:
        return secrets.token_hex(4)
    args.speed_notes[chars] = args.speed_notes.get(chars, 0) + 1
    return hashlib.sha256(f"{chars}-{args.speed_notes[chars]}".encode()).hexdigest()[:8]


def stream_once(args, chars: int, *, messages=None, cache_prompt: bool = False, extra: dict | None = None,
                texts: list | None = None, calls: list | None = None, instruction: str = SPEED_INSTRUCTION,
                thoughts: list | None = None) -> dict:
    """One measured stream. `messages` replaces the filler prompt; `texts` receives the answer text,
    `thoughts` the reasoning and `calls` the tool call deltas."""
    if messages is None:
        # A new first line makes every prompt new, so no cache can hold its prefix.
        nonce = f"Note {speed_note(args, chars)}.\n" if args.unique_prompts else ""
        messages = [{"role": "user", "content": nonce + filler_chars(chars) + instruction}]
    body = {
        "model": args.model,
        "messages": messages,
        "max_tokens": args.max_tokens,
        "stream": True,
        "stream_options": {"include_usage": True},
        **thinking_fields(args, False),
        **sampling_fields(args),
        "cache_prompt": cache_prompt,
        **(extra or {}),
    }
    t0 = time.monotonic()
    deadline = request_deadline(args, t0)
    first = last = None
    models = set()
    usage, timings = {}, {}
    chunks = 0
    done = False
    finish = None
    with wall_clock(args, deadline), post(args.base_url, body, request_timeout(args, deadline), args.suite_end) as resp:
        for raw in bounded_lines(resp, args, deadline):
            line = raw.decode("utf-8", "replace").strip()
            if line.startswith("event:") and "error" in line:
                raise RuntimeError(f"SSE error event: {line[:200]}")
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                done = True
                break
            obj = json.loads(payload)
            if "error" in obj:
                raise RuntimeError(f"SSE error: {str(obj['error'])[:200]}")
            if obj.get("model") is not None:
                models.add(obj.get("model") if isinstance(obj.get("model"), str) else repr(obj.get("model")))
            if obj.get("usage"):
                usage = obj["usage"]
            if obj.get("timings"):
                timings = obj["timings"]
            for choice in obj.get("choices", []):
                delta = choice.get("delta", {})
                finish = choice.get("finish_reason") or finish
                if texts is not None and isinstance(delta.get("content"), str):
                    texts.append(delta["content"])
                if thoughts is not None and isinstance(delta.get("reasoning_content"), str):
                    thoughts.append(delta["reasoning_content"])
                if calls is not None:
                    calls.extend(delta.get("tool_calls") or [])
                if delta.get("content") or delta.get("reasoning_content") or (calls is not None and delta.get("tool_calls")):
                    now = time.monotonic()
                    chunks += 1
                    first = first if first is not None else now
                    last = now
    if not done:
        raise RuntimeError("stream ended without [DONE]")
    for model in models or {None}:
        note_model(args, model)
    if time.monotonic() > deadline:
        raise ResponseLimit("deadline", f"[DONE] arrived after {args.request_deadline:g} s")
    if first is None:
        raise RuntimeError("stream produced no content")
    completion = usage.get("completion_tokens")
    span = (last - first) if last and last > first else None
    # Decode tokens/s only from the server's own decode timing. Usage totals over a wall-clock span
    # are skewed by multi-token first chunks and buffered delivery, so they are reported apart as an
    # end-to-end rate (all completion tokens over request start to last content).
    # --decode-clock client is for comparing engines when one of them reports no decode timing: the
    # same client-side span is then used for every engine, and the server's figure is kept beside it.
    server_tps = timings.get("predicted_per_second")
    client_tps = client_decode_tps(completion, chunks, span)
    if args.decode_clock == "client":
        decode_tps, source = client_tps, "unavailable" if client_tps is None else "client-span"
    elif isinstance(server_tps, (int, float)) and not isinstance(server_tps, bool) and math.isfinite(server_tps) \
            and server_tps > 0:
        decode_tps, source = float(server_tps), "server-timings"
    else:
        decode_tps, source = None, "unavailable"
    e2e = completion / (last - t0) if isinstance(completion, int) and completion > 0 and last > t0 else None
    prompt_tokens = usage.get("prompt_tokens")
    if not is_count(prompt_tokens):
        prompt_tokens = timings.get("prompt_n")
    return {
        "filler_chars": chars,
        "prompt_tokens": prompt_tokens if is_count(prompt_tokens) and prompt_tokens > 0 else None,
        "completion_tokens": completion,
        "finish_reason": finish if isinstance(finish, str) and len(finish) <= 32 else None,
        "ttft_s": round(first - t0, 4),
        "decode_tps": round(decode_tps, 2) if decode_tps else None,
        "decode_source": source,
        "decode_tps_server": number_or_none(server_tps),
        "chunks_per_s": round((chunks - 1) / span, 2) if span and chunks > 1 else None,
        "end_to_end_tokens_per_s": round(e2e, 2) if e2e else None,
        "prefill_tps_server": number_or_none(timings.get("prompt_per_second")),
        "cache_n": cached_prompt_tokens(usage, timings),
        "draft_n": timings.get("draft_n"),
        "draft_n_accepted": timings.get("draft_n_accepted"),
    }


CLIENT_SPAN_MIN_TOKENS = 64  # below this, tokens hidden in the first chunk distort the rate
CLIENT_SPAN_MIN_CHUNKS = 16  # fewer chunks mean buffered delivery: the span is not decode time


def client_decode_tps(completion, chunks: int, span) -> float | None:
    """Tokens after the first per second between the first and last content chunk. The first chunk
    may hold a few speculative tokens, so the answer must be long and arrive in many chunks."""
    if not is_count(completion) or completion < CLIENT_SPAN_MIN_TOKENS or chunks < CLIENT_SPAN_MIN_CHUNKS or not span:
        return None
    return (completion - 1) / span


def cached_prompt_tokens(usage: dict, timings: dict):
    """Prompt tokens served from a cache: the OpenAI usage field, else llama.cpp's cache_n."""
    details = usage.get("prompt_tokens_details")
    value = details.get("cached_tokens") if isinstance(details, dict) else None
    if not is_count(value):
        value = timings.get("cache_n")
    return value if is_count(value) else None


def number_or_none(value):
    ok = isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    return value if ok else None


def is_count(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


SPEED_MIN_TOLERANCE = 8  # tokens; the relative tolerance applies above 8 / --long-tolerance tokens
SPEED_MIN_SIZE = 32      # smallest speed bucket: the 8-token floor stays within 25 % of the target


def speed_tolerance(args, size: int) -> float:
    return max(args.long_tolerance * size, SPEED_MIN_TOLERANCE)


def next_speed_chars(history: list, target: int, budget_chars: int, instruction_chars: int = len(SPEED_INSTRUCTION)):
    """Next filler size from (chars, prompt_tokens) probes: secant over the last two (the chat
    template adds a fixed overhead), proportional for the first. None when a report is implausible
    (a non-positive count or more than MAX_PROMPT_CHARS_PER_TOKEN characters per token), the step
    grows the prompt by more than MAX_GROWTH, or the next prompt is over budget."""
    chars, measured = history[-1]
    if not is_count(measured) or measured <= 0:
        return None
    if (chars + instruction_chars) / measured > MAX_PROMPT_CHARS_PER_TOKEN:
        return None
    if len(history) >= 2 and is_count(history[-2][1]) and history[-2][1] != measured:
        c0, m0 = history[-2]
        nxt = chars + (target - measured) * (chars - c0) / (measured - m0)
    else:
        nxt = (chars + instruction_chars) * target / measured - instruction_chars
    nxt = max(0, round(nxt))
    if nxt > max(chars, 1) * MAX_GROWTH or nxt + instruction_chars > budget_chars:
        return None
    return nxt


def draft_pair(run: dict):
    drafted, accepted = run.get("draft_n"), run.get("draft_n_accepted")
    if is_count(drafted) and is_count(accepted) and accepted <= drafted:
        return drafted, accepted
    return None


def speed_checks(args, results):
    for task, size in ((t, s) for t in args.speed_task_names for s in args.speed_sizes):
        instruction = SPEED_TASKS[task]
        name = f"speed-{size}" if task == "story" else f"speed-{task}-{size}"

        def fn(size=size, instruction=instruction, name=name):
            tolerance = speed_tolerance(args, size)
            budget = max(size, 100) * MAX_PROMPT_CHARS_PER_TOKEN

            def sized(run):
                return is_count(run["prompt_tokens"]) and abs(run["prompt_tokens"] - size) <= tolerance

            chars = max(0, size * 4 - len(instruction))  # first guess: about 4 characters per token
            calibration, history = [], []
            accepted = None
            for _ in range(4):  # calibrate on the endpoint's prompt_tokens, bounded like long-context
                probe = stream_once(args, chars, instruction=instruction)
                calibration.append({"filler_chars": chars, "prompt_tokens": probe["prompt_tokens"]})
                history.append((chars, probe["prompt_tokens"]))
                if sized(probe):
                    accepted = probe
                    break
                if (
                    is_count(probe["prompt_tokens"])
                    and probe["prompt_tokens"] > size + tolerance
                    and (
                        chars == 0
                        or (len(history) >= 2 and is_count(history[-2][1]) and chars < history[-2][0] and probe["prompt_tokens"] >= history[-2][1])
                    )
                ):
                    calibration.append({"calibration": "floor: template + instruction exceeds target"})
                    break
                nxt = next_speed_chars(history, size, budget, len(instruction))
                if nxt is None:
                    calibration.append({"calibration": "refused: implausible prompt_tokens or prompt over budget"})
                    break
                chars = nxt
            runs = [accepted] if accepted else []
            if accepted:
                runs += [stream_once(args, chars, instruction=instruction) for _ in range(args.speed_reps - 1)]

            def med(key):
                vals = [r[key] for r in runs if isinstance(r.get(key), (int, float)) and not isinstance(r.get(key), bool)]
                return round(statistics.median(vals), 3) if vals else None

            size_ok = bool(runs) and all(sized(r) for r in runs)
            valid = size_ok and all(
                isinstance(r["decode_tps"], (int, float)) and math.isfinite(r["decode_tps"]) and r["decode_tps"] > 0
                and isinstance(r["ttft_s"], (int, float)) and r["ttft_s"] >= 0
                for r in runs
            )
            # Unique prompts exist to keep caches out of the numbers, so a reused or unreported prefix
            # invalidates them. A few template tokens before the random line may still be shared.
            uncached = not args.unique_prompts or all(is_count(r["cache_n"]) and r["cache_n"] <= max(16, 0.02 * size) for r in runs)
            # Acceptance only from complete, valid counter pairs in every run; partial telemetry is
            # reported as coverage, never as a measured rate.
            pairs = [draft_pair(r) for r in runs]
            complete = bool(runs) and all(p is not None for p in pairs)
            drafted = sum(p[0] for p in pairs if p) if complete else 0
            acceptance = round(sum(p[1] for p in pairs if p) / drafted, 3) if complete and drafted else None
            last_measured = calibration[-1].get("prompt_tokens") if "prompt_tokens" in calibration[-1] else \
                calibration[-2].get("prompt_tokens")
            record(
                results,
                name,
                valid and uncached and len(runs) == args.speed_reps,
                size_verified=size_ok,
                cache_ok=uncached,
                target_tokens=size,
                tolerance_tokens=round(tolerance, 1),
                last_measured_prompt_tokens=last_measured,
                prompt_tokens=med("prompt_tokens"),
                ttft_s_median=med("ttft_s"),
                decode_tps_median=med("decode_tps"),
                decode_tps_server_median=med("decode_tps_server"),
                decode_sources=sorted({r["decode_source"] for r in runs}),
                chunks_per_s_median=med("chunks_per_s"),
                end_to_end_tokens_per_s_median=med("end_to_end_tokens_per_s"),
                prefill_tps_median=med("prefill_tps_server"),
                cached_prompt_tokens=[r.get("cache_n") for r in runs],
                draft_acceptance=acceptance,
                draft_coverage=f"{sum(p is not None for p in pairs)}/{len(runs)} runs",
                calibration=calibration,
                runs=runs,
            )
        run_check(results, name, fn)


RECOMMENDED_SAMPLING = {"temperature": 1.0, "top_p": 0.95, "top_k": 20}
SAMPLING_STORY = "Write three sentences about a lighthouse keeper."
SAMPLING_SEEDS = 20
SAMPLING_MIN_CORRECT = 0.9


def sampling_checks(args, results):
    """Sampled decoding under the model's recommended settings; every request overrides --temperature."""
    def ask(question: str, max_tokens: int, **fields) -> str:
        return content_of(chat(args, [{"role": "user", "content": question}], **thinking_fields(args, False),
                               max_tokens=max_tokens, cache_prompt=False, **fields))

    def top_k_one():
        greedy = ask(SAMPLING_STORY, 96, temperature=0)
        sampled = ask(SAMPLING_STORY, 96, temperature=1.0, top_k=1, seed=1)
        record(results, "sampling-top-k-1", bool(greedy) and greedy == sampled, answers=[greedy, sampled])

    def seeds():
        first, repeat = (ask(SAMPLING_STORY, 96, **RECOMMENDED_SAMPLING, seed=1) for _ in range(2))
        others = [ask(SAMPLING_STORY, 96, **RECOMMENDED_SAMPLING, seed=n) for n in range(2, 6)]
        distinct = len({first, *others})
        record(results, "sampling-seeds", bool(first) and first == repeat and distinct >= 3,
               repeats=first == repeat, distinct_of_5=distinct, answers=[first, repeat, *others])

    def correct():
        answers = [ask("What is 17 * 23? Reply with the number only.", 32, **RECOMMENDED_SAMPLING, seed=n)
                   for n in range(SAMPLING_SEEDS)]
        right = sum(whole(a, "391") for a in answers)
        record(results, "sampling-correct", right >= SAMPLING_MIN_CORRECT * SAMPLING_SEEDS,
               correct=right, total=SAMPLING_SEEDS, answers=answers)

    def spread():
        counts: dict = {}
        for n in range(2 * SAMPLING_SEEDS):
            word = ask("Name one random colour. Reply with the colour only, as one lowercase English word.", 8,
                       **RECOMMENDED_SAMPLING, seed=n).strip(" .!").lower()
            counts[word] = counts.get(word, 0) + 1
        single = sum(c for w, c in counts.items() if re.fullmatch(r"[a-z]+", w))
        record(results, "sampling-spread", single >= SAMPLING_MIN_CORRECT * 2 * SAMPLING_SEEDS,
               counts=dict(sorted(counts.items(), key=lambda kv: -kv[1])), total=2 * SAMPLING_SEEDS)

    def speed():
        runs = [stream_once(args, 4000, extra={**RECOMMENDED_SAMPLING, "seed": n}) for n in range(args.speed_reps)]
        rates = [r["decode_tps"] for r in runs]
        record(results, "sampling-speed", all(rates),
               decode_tps_median=round(statistics.median(rates), 2) if all(rates) else None,
               prompt_tokens=runs[0]["prompt_tokens"], runs=runs)

    for name, fn in (("sampling-top-k-1", top_k_one), ("sampling-seeds", seeds), ("sampling-correct", correct),
                     ("sampling-spread", spread), ("sampling-speed", speed)):
        run_check(results, name, fn)


def parallel_worker(args, code: str, barrier, conn) -> None:
    """One stream in its own process: the request deadline uses SIGALRM, which needs a main thread."""
    args.observed_models = {}
    texts: list = []
    try:
        content = (f"Note {code}.\n" + filler_chars(4000) +
                   f"\nStart your answer with the code {code}. Then write a short story (about 200 words) about a lighthouse keeper.")
        barrier.wait(30)
        start = time.monotonic()
        run = stream_once(args, 4000, messages=[{"role": "user", "content": content}], texts=texts)
        conn.send({"run": run, "start": start, "end": time.monotonic(), "text": "".join(texts), "models": args.observed_models})
    except Exception as exc:  # noqa: BLE001 - reported by the parent as a failed stream
        conn.send({"error": worker_error(exc)})
    finally:
        conn.close()


def parallel_round(args, streams: int) -> dict:
    ctx = multiprocessing.get_context("fork")
    barrier = ctx.Barrier(streams)
    codes = [f"KEY-{secrets.token_hex(4).upper()}" for _ in range(streams)]
    workers = []
    try:
        for code in codes:
            parent, child = ctx.Pipe(duplex=False)
            proc = ctx.Process(target=parallel_worker, args=(args, code, barrier, child), daemon=True)
            proc.start()
            child.close()
            workers.append((proc, parent))
        limit = min(time.monotonic() + args.request_deadline, args.suite_end) + 5
        replies = []
        for _, parent in workers:
            try:
                replies.append(parent.recv() if parent.poll(max(0, limit - time.monotonic())) else {"error": "no result before the deadline"})
            except EOFError:
                replies.append({"error": "the stream's process ended without a result"})
    finally:
        for proc, parent in workers:
            if proc.is_alive():
                proc.join(2)
            if proc.is_alive():
                proc.kill()
                proc.join()
            parent.close()
    good = [r for r in replies if "error" not in r]
    for reply in good:
        for model, count in reply["models"].items():
            args.observed_models[model] = args.observed_models.get(model, 0) + count
    tokens = [r["run"]["completion_tokens"] for r in good]
    whole_round = len(good) == streams and all(is_count(t) for t in tokens)
    span = max(r["end"] for r in good) - min(r["start"] for r in good) if good else 0
    return {
        "errors": [r["error"] for r in replies if "error" in r],
        "own_code": [code in r.get("text", "") for code, r in zip(codes, replies)],
        "foreign_code": any(other in r.get("text", "") for i, r in enumerate(replies) for j, other in enumerate(codes) if i != j),
        "aggregate_tps": round(sum(tokens) / span, 2) if whole_round and span > 0 else None,
        "ttft_s_max": max((r["run"]["ttft_s"] for r in good), default=None),
        "streams": [r["run"] for r in good],
    }


def parallel_checks(args, results):
    for streams in args.parallel_sizes:
        def fn(streams=streams):
            rounds = [parallel_round(args, streams) for _ in range(args.speed_reps)]
            rates = [r["aggregate_tps"] for r in rounds]
            decode = [s["decode_tps"] for r in rounds for s in r["streams"] if s["decode_tps"]]
            ok = all(rates) and all(all(r["own_code"]) and not r["foreign_code"] for r in rounds)
            record(results, f"parallel-{streams}", ok,
                   aggregate_tps_median=round(statistics.median(rates), 2) if all(rates) else None,
                   stream_decode_tps_median=round(statistics.median(decode), 2) if decode else None,
                   stream_decode_measured=f"{len(decode)}/{streams * args.speed_reps} streams",
                   ttft_s_max_median=round(statistics.median(r["ttft_s_max"] for r in rounds), 3)
                   if all(r["ttft_s_max"] is not None for r in rounds) else None,
                   foreign_code=any(r["foreign_code"] for r in rounds),
                   errors=[e for r in rounds for e in r["errors"]], runs=rounds)
        run_check(results, f"parallel-{streams}", fn)


CACHE_TOLERANCE = 0.3  # the history is not calibrated: only its order of size matters


def cache_checks(args, results):
    for k in args.cache_sizes:
        def fn(k=k):
            texts: list = []
            history = [{"role": "user", "content": f"Note {secrets.token_hex(4)}.\n" + filler_chars(k * 5000) + SPEED_INSTRUCTION}]
            first = stream_once(args, 0, messages=history, cache_prompt=True, texts=texts)
            history += [{"role": "assistant", "content": "".join(texts)},
                        {"role": "user", "content": "Now write another story, about 150 words, about the keeper's boat."}]
            second = stream_once(args, 0, messages=history, cache_prompt=True)
            size = first["prompt_tokens"]
            size_ok = is_count(size) and abs(size - k * 1000) <= CACHE_TOLERANCE * k * 1000
            record(results, f"cache-{k}k", size_ok and is_count(second["cache_n"]), size_verified=size_ok, prompt_tokens=[first["prompt_tokens"], second["prompt_tokens"]],
                   ttft_s=[first["ttft_s"], second["ttft_s"]], cached_prompt_tokens=[first["cache_n"], second["cache_n"]],
                   runs=[first, second])
        run_check(results, f"cache-{k}k", fn)
        if args.cache_clients > 1:
            interleaved_cache_check(args, results, k)
        for variant in args.cache_variant_names:
            cache_variant_check(args, results, k, variant)


CACHE_VARIANTS = ("repeat", "reasoning-kept", "reasoning-dropped")
CACHE_THINKING_TOKENS = 4096  # a cut answer would not end as the server's own history does


def cache_variant_check(args, results, k: int, variant: str) -> None:
    """repeat: the same question twice. reasoning-*: the model thinks, and the follow-up sends its answer back
    with or without the reasoning."""
    name = f"cache-{k}k-{variant}"

    def fn():
        texts, thoughts = [], []
        history = [{"role": "user", "content": f"Note {secrets.token_hex(4)}.\n" + filler_chars(k * 5000) + SPEED_INSTRUCTION}]
        thinking = {} if variant == "repeat" else {**thinking_fields(args, True), "max_tokens": CACHE_THINKING_TOKENS}
        first = stream_once(args, 0, messages=history, cache_prompt=True, texts=texts, thoughts=thoughts, extra=thinking)
        complete = variant == "repeat" or (first["finish_reason"] == "stop" and bool(texts) and bool(thoughts))
        if variant != "repeat":
            answer = {"role": "assistant", "content": "".join(texts)}
            if variant == "reasoning-kept":
                answer["reasoning_content"] = "".join(thoughts)
            history += [answer, {"role": "user", "content": "Now write another story, about 150 words, about the keeper's boat."}]
        second = stream_once(args, 0, messages=history, cache_prompt=True, extra=thinking)
        size = first["prompt_tokens"]
        size_ok = is_count(size) and abs(size - k * 1000) <= CACHE_TOLERANCE * k * 1000
        record(results, name, complete and size_ok and is_count(second["cache_n"]), size_verified=size_ok, answer_complete=complete,
               prompt_tokens=[size, second["prompt_tokens"]], ttft_s=[first["ttft_s"], second["ttft_s"]],
               cached_prompt_tokens=[first["cache_n"], second["cache_n"]], runs=[first, second])

    run_check(results, name, fn)


def interleaved_cache_check(args, results, k: int) -> None:
    """Several conversations take turns: first all their opening questions, then all their follow-ups. As in
    cache-*, the answers go back without the reasoning, as most clients send them."""
    name = f"cache-{k}k-x{args.cache_clients}"

    def fn():
        histories, first, second = [], [], []
        for _ in range(args.cache_clients):
            texts: list = []
            history = [{"role": "user", "content": f"Note {secrets.token_hex(4)}.\n" + filler_chars(k * 5000) + SPEED_INSTRUCTION}]
            first.append(stream_once(args, 0, messages=history, cache_prompt=True, texts=texts))
            histories.append(history + [{"role": "assistant", "content": "".join(texts)},
                                        {"role": "user", "content": "Now write another story, about 150 words, about the keeper's boat."}])
        for history in histories:
            second.append(stream_once(args, 0, messages=history, cache_prompt=True))
        size_ok = all(is_count(r["prompt_tokens"]) and abs(r["prompt_tokens"] - k * 1000) <= CACHE_TOLERANCE * k * 1000 for r in first)
        waits = [r["ttft_s"] for r in second]
        record(results, name, size_ok and all(is_count(r["cache_n"]) for r in second), size_verified=size_ok,
               prompt_tokens=[r["prompt_tokens"] for r in second], cached_prompt_tokens=[r["cache_n"] for r in second],
               ttft_s_median=round(statistics.median(waits), 3) if all(w is not None for w in waits) else None,
               ttft_s_max=round(max(waits), 3) if all(w is not None for w in waits) else None,
               runs=[*first, *second])

    run_check(results, name, fn)


JSON_TYPES = {"null": lambda v: v is None, "boolean": lambda v: isinstance(v, bool),
              "integer": lambda v: is_json_number(v) and v == int(v),
              "number": lambda v: is_json_number(v), "string": lambda v: isinstance(v, str),
              "array": lambda v: isinstance(v, list), "object": lambda v: isinstance(v, dict)}


def is_json_number(value) -> bool:
    """A number that a client can hold: 1e309 is JSON, but Python reads it as infinity."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and abs(value) <= sys.float_info.max


def same_json(a, b) -> bool:
    """Equality as JSON has it: Python also says True == 1."""
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(map(same_json, a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(same_json(a[key], b[key]) for key in a)
    return a == b


def satisfies(value, schema: dict, root: dict) -> bool:
    """The keywords that the reviewed cases use. An unknown one is an error, never a silent pass."""
    known = {"type", "enum", "const", "anyOf", "$ref", "$defs", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "minLength", "maxLength"}
    if set(schema) - known:
        raise RuntimeError(f"the validator does not know {sorted(set(schema) - known)}")
    if "$ref" in schema:
        return satisfies(value, root["$defs"][schema["$ref"].rsplit("/", 1)[1]], root)
    if "anyOf" in schema:
        return any(satisfies(value, branch, root) for branch in schema["anyOf"])
    if "const" in schema:
        return same_json(value, schema["const"])
    if "enum" in schema:
        return any(same_json(value, allowed) for allowed in schema["enum"])
    types = schema.get("type", list(JSON_TYPES))
    if not any(JSON_TYPES[t](value) for t in ([types] if isinstance(types, str) else types)):
        return False
    if isinstance(value, str):
        return schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", math.inf)
    if isinstance(value, list):
        return schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", math.inf) and \
            all(satisfies(item, schema.get("items", {}), root) for item in value)
    if isinstance(value, dict):
        fields = schema.get("properties", {})
        return set(schema.get("required", [])) <= set(value) and \
            (schema.get("additionalProperties", True) is not False or set(value) <= set(fields)) and \
            all(satisfies(item, fields.get(name, {}), root) for name, item in value.items())
    return True


def json_fields(args, case: dict) -> dict:
    fields = {"response_format": case["response_format"]}
    return {**fields, "constraint": case["constraint"]} if args.json_constraint else fields


def refuse_constant(name: str):
    """Python reads NaN and Infinity; JSON has neither."""
    raise ValueError(f"{name} is not JSON")


def json_verdict(case: dict, text: str, finish) -> str:
    if finish != "stop":
        return f"unfinished ({finish})"
    try:
        value = json.loads(text, parse_constant=refuse_constant)
    except ValueError:
        return "not JSON"
    form = case["response_format"]
    schema = form["json_schema"]["schema"] if form["type"] == "json_schema" else {"type": "object"}
    return "valid" if satisfies(value, schema, schema) else "breaks the schema"


def forced_fields(args, case: dict) -> dict:
    return {**case["request"], "constraint": case["constraint"]} if args.json_constraint else dict(case["request"])


def forced_verdict(case: dict, calls, finish) -> str:
    """`calls` is the message's tool_calls. Text beside the call is not judged."""
    if finish == "length":
        return "unfinished (length)"
    if not calls:
        return "no call"
    # Some servers end a named choice with "stop", as OpenAI does; the raw value is kept with the run.
    if finish not in ("tool_calls", "stop"):
        return f"finish_reason {finish}"
    request = case["request"]
    choice = request["tool_choice"]
    tools = {tool["function"]["name"]: tool["function"]["parameters"] for tool in request["tools"]}
    if choice != "required":
        tools = {choice["function"]["name"]: tools[choice["function"]["name"]]}
    if len(calls) > 1 and (choice != "required" or request.get("parallel_tool_calls") is False):
        return "more than one call"
    for call in calls:
        name = call["function"].get("name")
        if name not in tools:
            return f"called {str(name)[:60]}"
        try:
            value = json.loads(call["function"]["arguments"], parse_constant=refuse_constant)
        except (TypeError, ValueError):
            return "arguments are not a JSON text"
        if not satisfies(value, tools[name], tools[name]):
            return "arguments break the schema"
    return "valid"


def joined_calls(deltas: list) -> list:
    """Whole calls from a stream's deltas: the name comes once, the arguments in pieces."""
    calls: dict = {}
    for delta in deltas:
        if "index" not in delta:
            raise RuntimeError("a streamed tool call has no index")
        function = calls.setdefault(delta["index"], {"function": {"name": None, "arguments": ""}})["function"]
        part = delta.get("function") or {}
        function["name"] = part.get("name") or function["name"]
        function["arguments"] += part.get("arguments") or ""
    return [calls[index] for index in sorted(calls)]


def case_fields(args, case: dict) -> dict:
    return forced_fields(args, case) if "request" in case else json_fields(args, case)


def case_verdict(case: dict, data: dict) -> str:
    finish = telemetry(data)["finish_reason"]
    return forced_verdict(case, message_of(data).get("tool_calls"), finish) if "request" in case else json_verdict(case, content_of(data), finish)


def json_worker(args, case, conn) -> None:
    """One stream of the mixed round; without a case it is an ordinary question."""
    args.observed_models = {}
    try:
        if case is None:
            data = chat(args, [{"role": "user", "content": "What is 17 * 23? Reply with the number only."}], max_tokens=args.text_max_tokens, **thinking_fields(args, False))
            verdict = "valid" if whole(content_of(data), "391") else "wrong answer"
        else:
            data = chat(args, [{"role": "user", "content": case["prompt"]}], max_tokens=args.max_tokens * 4, **thinking_fields(args, False), **case_fields(args, case))
            verdict = case_verdict(case, data)
        conn.send({"verdict": verdict, "models": args.observed_models})
    except Exception as exc:  # noqa: BLE001 - reported by the parent as a failed stream
        conn.send({"verdict": worker_error(exc), "models": {}})
    finally:
        conn.close()


def case_checks(args, results, prefix: str, cases: list, mixed_names: tuple) -> None:
    """Every case without and with thinking, then two of them beside two ordinary streams."""
    for case in cases:
        def fn(case=case):
            runs = []
            for thinking in (False, True):
                for n in range(args.json_reps):
                    # The first answer follows the suite's temperature; the rest are sampled.
                    sampled = {**RECOMMENDED_SAMPLING, "seed": n} if n else {}
                    data = chat(args, [{"role": "user", "content": case["prompt"]}], max_tokens=args.max_tokens * (16 if thinking else 4),
                                **thinking_fields(args, thinking), **{**case_fields(args, case), **sampled})
                    detail = telemetry(data)
                    runs.append({"thinking": thinking, "sampled": n > 0, "verdict": case_verdict(case, data),
                                 **detail, "wall_s": round(data["_wall_s"], 3), "answer": content_of(data)[:2000],
                                 **({"call_count": len(message_of(data).get("tool_calls") or []), "calls": json.dumps(message_of(data).get("tool_calls"))[:4000]} if "request" in case else {})})
            verdicts = [r["verdict"] for r in runs]
            record(results, f"{prefix}-{case['name']}", all(v == "valid" for v in verdicts), valid=f"{verdicts.count('valid')}/{len(runs)}",
                   problems=sorted({v for v in verdicts if v != "valid"}),
                   **({"calls_per_answer": [r["call_count"] for r in runs]} if "request" in case else {}), runs=runs)
        run_check(results, f"{prefix}-{case['name']}", fn)

    def mixed():
        by_name = {case["name"]: case for case in cases}
        ctx = multiprocessing.get_context("fork")
        workers, verdicts = [], []
        try:
            for case in (by_name[mixed_names[0]], None, by_name[mixed_names[1]], None):
                parent, child = ctx.Pipe(duplex=False)
                proc = ctx.Process(target=json_worker, args=(args, case, child), daemon=True)
                proc.start()
                child.close()
                workers.append((proc, parent))
            limit = min(time.monotonic() + args.request_deadline, args.suite_end) + 5
            for _, parent in workers:
                try:
                    reply = parent.recv() if parent.poll(max(0, limit - time.monotonic())) else {"verdict": "no result before the deadline", "models": {}}
                except EOFError:
                    reply = {"verdict": "the stream's process ended without a result", "models": {}}
                verdicts.append(reply["verdict"])
                for model, count in reply["models"].items():
                    args.observed_models[model] = args.observed_models.get(model, 0) + count
        finally:
            for proc, parent in workers:
                if proc.is_alive():
                    proc.join(2)
                if proc.is_alive():
                    proc.kill()
                    proc.join()
                parent.close()
        record(results, f"{prefix}-mixed", all(v == "valid" for v in verdicts), verdicts=verdicts)
    run_check(results, f"{prefix}-mixed", mixed)


def json_checks(args, results):
    cases = json.loads(JSON_CASES_FILES[getattr(args, "json_tables", "json-cases.json")].read_text())
    case_checks(args, results, "json", [case for case in cases if case["name"] in args.json_case_names], ("invoice", "tree"))

    def speed():
        case = next(case for case in cases if case["name"] == "invoice")
        messages = lambda: [{"role": "user", "content": f"Note {secrets.token_hex(4)}.\n{case['prompt']} Answer as JSON."}]  # noqa: E731
        rows = {"free": [], "constrained": []}
        for name, extra in (("free", {}), ("constrained", json_fields(args, case))):
            for _ in range(args.speed_reps):
                texts = []
                row = stream_once(args, 0, messages=messages(), extra={"max_tokens": args.max_tokens * 4, **extra}, texts=texts)
                if name == "constrained":
                    row["verdict"] = json_verdict(case, "".join(texts), row["finish_reason"])
                rows[name].append(row)
        verdicts = [row["verdict"] for row in rows["constrained"]]
        def median(name, key):
            values = [r[key] for r in rows[name] if r[key] is not None]
            return round(statistics.median(values), 3) if values else None
        record(results, "json-speed", all(v == "valid" for v in verdicts) and all(median(name, "decode_tps") is not None for name in rows),
               verdicts=verdicts,
               **{f"{key}_{name}": median(name, key) for name in rows for key in ("decode_tps", "ttft_s")}, runs=rows)
    run_check(results, "json-speed", speed)


def forced_checks(args, results):
    cases_path = TOOL_CASES_FILES[getattr(args, "tool_cases", "tool-cases.json")]
    cases = json.loads(cases_path.read_text())
    case_checks(args, results, "forced", cases, ("strict", "code"))
    by_name = {case["name"]: case for case in cases}

    def stream():
        verdicts, counts = [], []
        for name in ("several", "code"):
            deltas = []
            row = stream_once(args, 0, messages=[{"role": "user", "content": by_name[name]["prompt"]}],
                              extra={"max_tokens": args.max_tokens * 4, **forced_fields(args, by_name[name])}, calls=deltas)
            calls = joined_calls(deltas)
            counts.append(len(calls))
            verdicts.append(forced_verdict(by_name[name], calls, row["finish_reason"]))
        record(results, "forced-stream", all(v == "valid" for v in verdicts), verdicts=verdicts, calls_per_answer=counts)
    run_check(results, "forced-stream", stream)

    def speed():
        case = by_name["code"]
        rows = {"free": [], "forced": []}
        for name, extra in (("free", {**case["request"], "tool_choice": "auto"}), ("forced", forced_fields(args, case))):
            for _ in range(args.speed_reps):
                # A new first line per request, so no cache holds the prompt.
                data = chat(args, [{"role": "user", "content": f"Note {secrets.token_hex(4)}.\n{case['prompt']}"}],
                            max_tokens=args.max_tokens * 4, **thinking_fields(args, False), **extra)
                tokens = telemetry(data)["completion_tokens"]
                rows[name].append({"completion_tokens": tokens, "wall_s": round(data["_wall_s"], 3),
                                   "tokens_per_s": round(tokens / data["_wall_s"], 2) if tokens else None, "verdict": case_verdict(case, data)})
        verdicts = [row["verdict"] for row in rows["forced"]]
        rates = {name: [row["tokens_per_s"] for row in rows[name] if row["tokens_per_s"] is not None] for name in rows}
        record(results, "forced-speed", all(v == "valid" for v in verdicts) and all(rates.values()), verdicts=verdicts,
               **{f"tokens_per_s_{name}": round(statistics.median(values), 2) if values else None for name, values in rates.items()}, runs=rows)
    run_check(results, "forced-speed", speed)


CREATIVE_PROMPT = (
    "Write one complete, self-contained HTML file (inline CSS and JavaScript, no external libraries, "
    "fonts, images or network requests of any kind) that shows a small Christmas tree in charming "
    "pixel art, rendered in 3D and slowly rotating, on a dark night background with a few twinkling "
    "pixel stars and a glowing star on top of the tree. Use a <canvas> and build the tree from voxels "
    "(small cubes) that you project and draw yourself. Return only the HTML, starting with <!doctype html>."
)
EXTERNAL_MARKERS = re.compile(
    r"https?://|(?<![\w:])//[\w.-]+\.[a-z]{2,}|@import|fetch\s*\(|xmlhttprequest|websocket|eventsource|"
    r"import\s*\(|sendbeacon|<iframe\b|<object\b|<embed\b|<base\b",
    re.IGNORECASE,
)
# Resource-bearing attributes and CSS url(): any value other than inline data or a fragment needs a
# second file or the network. The value is captured whole, so a quoted data: URL never backtracks.
RESOURCE_ATTR = re.compile(
    r"\b(src|href|srcset|poster|background|data|action|formaction)\s*=\s*(\"[^\"]*\"|'[^']*'|[^\s>]+)",
    re.IGNORECASE,
)
CSS_URL = re.compile(r"url\(\s*(\"[^\"]*\"|'[^']*'|[^)]*?)\s*\)", re.IGNORECASE)


def srcset_urls(value: str) -> list:
    """Candidate URLs of a srcset value, per the HTML parsing rules: a URL runs to whitespace (so
    commas inside a data: URL stay in it), trailing commas end it, and descriptors run to a comma."""
    urls, i, n = [], 0, len(value)
    while i < n:
        while i < n and (value[i].isspace() or value[i] == ","):
            i += 1
        start = i
        while i < n and not value[i].isspace():
            i += 1
        url = value[start:i]
        if url.endswith(","):
            url = url.rstrip(",")
        else:
            depth = 0
            while i < n and not (value[i] == "," and depth == 0):
                depth += {"(": 1, ")": -1}.get(value[i], 0)
                i += 1
        if url:
            urls.append(url)
    return urls


def inline_only(url: str) -> bool:
    url = url.strip().lower()
    return url.startswith(("data:", "#", "javascript:void"))


RESOURCE_ATTRS = {"src", "href", "srcset", "poster", "background", "data", "action", "formaction"}


class ResourceScanner(HTMLParser):
    """Collects resource-bearing attributes of real tags (decoded by the parser, as a browser
    does) and CSS text, so script text such as `const data = ...` is never read as an attribute."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.attrs: list = []
        self.css: list = []
        self._in_style = False

    def handle_starttag(self, tag, attrs):
        for name, value in attrs:
            if name in RESOURCE_ATTRS and value is not None:
                self.attrs.append((tag, name, value))
            elif name == "style" and value:
                self.css.append(value)
        self._in_style = tag == "style"

    handle_startendtag = handle_starttag

    def handle_endtag(self, tag):
        if tag == "style":
            self._in_style = False

    def handle_data(self, data):
        if self._in_style:
            self.css.append(data)


# XML namespace identifiers (inline SVG/MathML) are names, not fetched resources.
NAMESPACE_URI = re.compile(r"https?://www\.w3\.org/[\w./-]*", re.IGNORECASE)


def external_resources(html: str) -> list:
    # <link> is judged by its parsed href (a data: icon is inline; a stylesheet URL is not).
    found = {m.group(0).lower() for m in EXTERNAL_MARKERS.finditer(NAMESPACE_URI.sub("", html))}
    scanner = ResourceScanner()
    scanner.feed(html)
    scanner.close()
    for tag, attr, value in scanner.attrs:
        urls = srcset_urls(value) if attr == "srcset" else [value]
        if any(u.strip() and not inline_only(u) for u in urls):
            found.add(f"<{tag} {attr}={value[:60]!r}>".lower())
    for css in scanner.css:
        for match in CSS_URL.finditer(css):
            value = htmllib.unescape(match.group(1).strip("\"'")).strip()
            if value and not inline_only(value):
                found.add(match.group(0)[:80].lower())
    return sorted(found)


def creative_check(args, results):
    def fn():
        data = chat(args, [{"role": "user", "content": CREATIVE_PROMPT}], **thinking_fields(args, True), max_tokens=16000)
        html = content_of(data)
        fence = re.search(r"```(?:html)?\s*(.*?)```", html, re.DOTALL | re.IGNORECASE)
        if fence:
            html = fence.group(1).strip()
        Path(args.creative_out).write_text(html, encoding="utf-8")
        low = html.lower()
        markers = external_resources(html)
        ok = low.startswith("<!doctype html") and "<canvas" in low and "</html>" in low and not markers
        record(
            results,
            "creative",
            ok,
            bytes=len(html),
            external_markers=markers,
            note="generated output; static screen only, render with network blocked before treating as self-contained",
            completion_tokens=(data.get("usage") or {}).get("completion_tokens"),
            wall_s=round(data["_wall_s"], 2),
            saved=args.creative_out,
        )
    run_check(results, "creative", fn)


def report(args, results) -> str:
    lines = [f"# Release canary: {args.model}", "", f"- Endpoint: `{args.base_url}`",
             f"- Passed: {sum(r['passed'] for r in results)}/{len(results)}", "",
             "| Check | Result | Key numbers |", "|---|---|---|"]
    for r in results:
        keys = {k: v for k, v in r.items() if k not in {"name", "passed", "answer", "runs", "attempts", "answers"}}
        lines.append(f"| {r['name']} | {'PASS' if r['passed'] else 'FAIL'} | {json.dumps(keys)[:240]} |")
    return "\n".join(lines) + "\n"


def positive_ints(text: str, flag: str) -> list:
    try:
        values = [int(x) for x in text.split(",") if x.strip()]
    except ValueError:
        raise SystemExit(f"{flag} must be a comma list of positive integers")
    if not values or any(v <= 0 for v in values):
        raise SystemExit(f"{flag} must be a comma list of positive integers")
    return values


def parse_args(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--only", default=None,
                    help="default: every group except the opt-in sampling, parallel, cache, json and forced (creative only with --creative-out)")
    ap.add_argument("--long-k", default="32,128")
    ap.add_argument("--long-tolerance", type=float, default=0.15)
    ap.add_argument("--long-max-tokens", type=int, default=50,
                    help="answer budget for the needle checks; raise it for models that always think (INFER-637)")
    ap.add_argument("--text-max-tokens", type=int, default=200,
                    help="answer budget for the text checks; raise it for models that always think (INFER-647)")
    ap.add_argument("--image-max-tokens", type=int, default=60,
                    help="answer budget for the image check; raise it for models that always think (INFER-647)")
    ap.add_argument("--speed-prompts", default="100,4000,16000")
    ap.add_argument("--speed-tasks", default="story", help="what the speed answers are: story, code or both, comma-separated")
    ap.add_argument("--speed-reps", type=int, default=3)
    ap.add_argument("--max-tokens", type=int, default=256)
    ap.add_argument("--timeout", type=float, default=900, help="socket timeout per read, seconds")
    ap.add_argument("--request-deadline", type=float, default=None,
                    help="wall-clock limit per request, seconds (default: --timeout)")
    ap.add_argument("--max-response-bytes", type=int, default=16 * 1024 * 1024)
    ap.add_argument("--thinking-control", choices=("kwargs", "effort", "effort-low", "none"), default="kwargs",
                    help="how to request thinking on/off: chat_template_kwargs.enable_thinking (llama-server, "
                         "default), reasoning_effort high/off, reasoning_effort high/low (off stays unverified), or nothing")
    ap.add_argument("--decode-clock", choices=("server", "client"), default="server",
                    help="decode tokens/s from the server's own timings (default), or from the client-side span "
                         "between first and last content chunk, for engines without timings")
    ap.add_argument("--temperature", type=float, default=None,
                    help="send this temperature on every request (default: the server's own sampling default)")
    ap.add_argument("--unique-prompts", action="store_true",
                    help="start every speed prompt with a random line, so no prompt cache can hold it")
    ap.add_argument("--paired-prompts", action="store_true",
                    help="with --unique-prompts: the same series of first lines in every run, for a server started "
                         "for this run only (its caches must be empty)")
    ap.add_argument("--parallel", default="2,4", help="stream counts for the parallel group (at most 8)")
    ap.add_argument("--cache-k", default="20", help="history sizes for the cache group, in thousands of tokens")
    ap.add_argument("--cache-clients", type=int, default=1, help="above 1, the cache group also lets this many conversations take turns (at most 8)")
    ap.add_argument("--cache-variants", default="", help=f"extra cache checks, comma-separated: {', '.join(CACHE_VARIANTS)}")
    ap.add_argument("--json-constraint", action="store_true",
                    help="send each JSON or forced case's compiled constraint too (a constrained Loom package)")
    ap.add_argument("--json-cases", default=None,
                    help="only these cases of the json group, comma-separated; must include invoice and tree. For a server that "
                         "documents a narrower schema subset and would answer the others with 400")
    ap.add_argument("--json-tables", default="json-cases.json", choices=sorted(JSON_CASES_FILES),
                    help="compiled JSON case file under deploy/canary/loom/ (default: json-cases.json)")
    ap.add_argument("--tool-cases", default="tool-cases.json", choices=sorted(TOOL_CASES_FILES),
                    help="compiled forced tool-call case file under deploy/canary/loom/ (default: tool-cases.json)")
    ap.add_argument("--json-reps", type=int, default=3, help="answers per JSON or forced case and thinking mode")
    ap.add_argument("--suite-deadline", type=float, default=3600,
                    help="wall-clock limit for the whole run, seconds; later checks are not started")
    ap.add_argument("--accept-model", action="append", default=[],
                    help="another model id the endpoint may report for --model (repeatable)")
    ap.add_argument("--max-line-bytes", type=int, default=1024 * 1024)
    ap.add_argument("--creative-out")
    args = ap.parse_args(argv)
    if args.only is None:
        args.groups = set(GROUPS) - OPT_IN_GROUPS | ({"creative"} if args.creative_out else set())
    else:
        groups = [g.strip() for g in args.only.split(",") if g.strip()]
        unknown = sorted(set(groups) - set(GROUPS))
        if not groups or unknown:
            raise SystemExit(f"--only has unknown or no groups: {unknown}; valid: {','.join(GROUPS)}")
        args.groups = set(groups)
        if "creative" in args.groups and not args.creative_out:
            raise SystemExit("--only creative requires --creative-out")
    if args.speed_reps < 1 or args.max_tokens < 2 or args.timeout <= 0:
        raise SystemExit("--speed-reps must be >= 1, --max-tokens >= 2, --timeout > 0")
    known_cases = [case["name"] for case in json.loads(JSON_CASES.read_text())]
    args.json_case_names = known_cases if args.json_cases is None else [name.strip() for name in args.json_cases.split(",")]
    if not {"invoice", "tree"} <= set(args.json_case_names) <= set(known_cases):
        raise SystemExit(f"--json-cases must be names from {','.join(known_cases)}, with invoice and tree among them")
    if not 1 <= args.json_reps <= 20:
        raise SystemExit("--json-reps must be between 1 and 20")
    if not 8 <= args.long_max_tokens <= 8192:
        raise SystemExit("--long-max-tokens must be between 8 and 8192")
    if not 16 <= args.text_max_tokens <= 8192:
        raise SystemExit("--text-max-tokens must be between 16 and 8192")
    if not 16 <= args.image_max_tokens <= 8192:
        raise SystemExit("--image-max-tokens must be between 16 and 8192")
    if args.request_deadline is None:
        args.request_deadline = args.timeout
    for flag, value in (("--timeout", args.timeout), ("--suite-deadline", args.suite_deadline),
                        ("--request-deadline", args.request_deadline)):
        if value is not None and not (math.isfinite(value) and value > 0):
            raise SystemExit(f"{flag} must be a finite number > 0")
    if not wall_clock_supported():
        raise SystemExit("the canary needs SIGALRM on the main thread (POSIX) to enforce its deadlines")
    if args.request_deadline <= 0 or args.max_response_bytes < 1024 or args.max_line_bytes < 1024:
        raise SystemExit("--request-deadline must be > 0, --max-response-bytes and --max-line-bytes >= 1024")
    if not 0 < args.long_tolerance < 1:
        raise SystemExit("--long-tolerance must be between 0 and 1")
    if args.paired_prompts and not args.unique_prompts:
        raise SystemExit("--paired-prompts needs --unique-prompts")
    args.speed_notes = {}
    args.long_sizes = positive_ints(args.long_k, "--long-k")
    args.speed_sizes = positive_ints(args.speed_prompts, "--speed-prompts")
    if min(args.speed_sizes) < SPEED_MIN_SIZE:
        raise SystemExit(f"--speed-prompts sizes must be >= {SPEED_MIN_SIZE} tokens")
    args.speed_task_names = [t.strip() for t in args.speed_tasks.split(",")]
    if len(set(args.speed_task_names)) != len(args.speed_task_names) or not set(args.speed_task_names) <= set(SPEED_TASKS):
        raise SystemExit(f"--speed-tasks must be distinct names from {','.join(SPEED_TASKS)}")
    args.parallel_sizes = positive_ints(args.parallel, "--parallel")
    if max(args.parallel_sizes) > 8:
        raise SystemExit("--parallel must be at most 8 streams")
    args.cache_sizes = positive_ints(args.cache_k, "--cache-k")
    if not 1 <= args.cache_clients <= 8:
        raise SystemExit("--cache-clients must be between 1 and 8")
    args.cache_variant_names = [v.strip() for v in args.cache_variants.split(",") if v.strip()]
    if len(set(args.cache_variant_names)) != len(args.cache_variant_names) or not set(args.cache_variant_names) <= set(CACHE_VARIANTS):
        raise SystemExit(f"--cache-variants must be distinct names from {','.join(CACHE_VARIANTS)}")
    validate_endpoint(args.base_url)
    return args


def main(argv=None) -> int:
    args = parse_args(argv)
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    args.suite_end = time.monotonic() + args.suite_deadline
    args.observed_models = {}
    results = Results()
    results.suite_end = args.suite_end
    for group, runner in (("text", text_checks), ("reasoning", reasoning_checks), ("image", image_check),
                          ("long", long_checks), ("speed", speed_checks), ("sampling", sampling_checks),
                          ("parallel", parallel_checks), ("cache", cache_checks), ("json", json_checks), ("forced", forced_checks), ("creative", creative_check)):
        if group in args.groups:
            runner(args, results)
    model_identity_check(args, results)
    (out / "results.json").write_text(json.dumps({"model": args.model, "base_url": args.base_url,
                                                  "groups": sorted(args.groups), "results": results}, indent=1))
    text = report(args, results)
    (out / "REPORT.md").write_text(text)
    print(text)
    return 0 if results and all(r["passed"] for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
