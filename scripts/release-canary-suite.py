#!/usr/bin/env python3
"""Release canary suite for a new model on an OpenAI-compatible llama-server endpoint.

Runs a fixed set of functional checks plus a latency/throughput measurement against one endpoint
and writes `results.json` and `REPORT.md` to --out-dir. Standard library only. It never starts or
stops a server: the operator runs this inside an owner-approved GPU window (maintenance:run) against
a transient llama-server, or later through the gateway with a bearer token in $CANARY_API_KEY.
Tool-call conformance is NOT covered here; run scripts/toolcall-agentic-gate.py for that.

Checks (each PASS/FAIL with the raw answer kept in results.json):
  text-*        short factual/format prompts with deterministic oracles
  reasoning-*   the same arithmetic question with reasoning_effort off and high
  image         a generated two-colour PNG (left red, right blue) sent as a data URL
  long-<N>k     a needle (random code) at 50 % depth in about N thousand tokens of filler
  speed-*       streamed requests at several prompt sizes: TTFT and decode tokens/s, using the
                server's `timings` when present, else wall-clock
  creative      optional (--creative-out): asks for a single-file HTML animation and saves it

Usage:
  release-canary-suite.py --base-url http://127.0.0.1:5920 --model qwen4-35b-a3b --out-dir DIR
    [--long-k 32,128] [--speed-prompts 100,4000,16000] [--speed-reps 3] [--max-tokens 256]
    [--no-image] [--creative-out FILE] [--timeout 900]
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import random
import statistics
import struct
import sys
import time
import urllib.error
import urllib.request
import zlib
from pathlib import Path


def post(base: str, body: dict, timeout: float, stream: bool = False):
    headers = {"Content-Type": "application/json"}
    key = os.environ.get("CANARY_API_KEY")
    if key:
        headers["Authorization"] = f"Bearer {key}"
    req = urllib.request.Request(
        base.rstrip("/") + "/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers=headers,
        method="POST",
    )
    return urllib.request.urlopen(req, timeout=timeout)


def chat(args, messages, **extra) -> dict:
    body = {"model": args.model, "messages": messages, "max_tokens": extra.pop("max_tokens", 1024)}
    body.update(extra)
    t0 = time.monotonic()
    with post(args.base_url, body, args.timeout) as resp:
        data = json.loads(resp.read())
    data["_wall_s"] = time.monotonic() - t0
    return data


def content_of(data: dict) -> str:
    msg = data["choices"][0]["message"]
    return (msg.get("content") or "").strip()


def png_two_colour(width: int = 256, height: int = 128) -> bytes:
    rows = b""
    half = width // 2
    for _ in range(height):
        rows += b"\x00" + bytes([255, 0, 0]) * half + bytes([0, 0, 255]) * (width - half)
    chunk = lambda tag, payload: (  # noqa: E731
        struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
    )
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


FILLER = (
    "The archive room held ledgers about grain prices, river levels, and the slow repair of the "
    "old bridge. Clerks copied each entry twice and filed the copies in separate cabinets. "
)


def filler_tokens(approx_tokens: int) -> str:
    # about 4 characters per token for this English filler
    reps = max(1, (approx_tokens * 4) // len(FILLER))
    return FILLER * reps


def record(results: list, name: str, passed: bool, **detail) -> None:
    results.append({"name": name, "passed": bool(passed), **detail})
    print(f"{'PASS' if passed else 'FAIL'} {name} {json.dumps({k: v for k, v in detail.items() if k != 'answer'})[:300]}", flush=True)


def run_check(results, name, fn):
    try:
        fn()
    except Exception as exc:  # transport or protocol failure counts as FAIL, never skipped
        record(results, name, False, error=f"{type(exc).__name__}: {exc}"[:500])


def text_checks(args, results):
    cases = [
        ("text-arith", "What is 17 * 23? Reply with the number only.", lambda a: "391" in a),
        ("text-swedish", "Vad heter Sveriges huvudstad? Svara med ett ord.", lambda a: "stockholm" in a.lower()),
        (
            "text-json",
            'Return only a JSON object with keys "name" (string "Ada") and "year" (integer 1815). No prose.',
            lambda a: _json_ok(a),
        ),
    ]
    for name, prompt, oracle in cases:
        def fn(name=name, prompt=prompt, oracle=oracle):
            data = chat(args, [{"role": "user", "content": prompt}], reasoning_effort="off", max_tokens=200)
            answer = content_of(data)
            record(results, name, oracle(answer), answer=answer, wall_s=round(data["_wall_s"], 2))
        run_check(results, name, fn)


def _json_ok(text: str) -> bool:
    text = text.strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip()
    try:
        obj = json.loads(text)
    except ValueError:
        return False
    return obj.get("name") == "Ada" and obj.get("year") == 1815


def reasoning_checks(args, results):
    q = "A train leaves at 09:47 and the trip takes 2 hours 38 minutes. At what time does it arrive? Answer as HH:MM only."
    for effort in ("off", "high"):
        def fn(effort=effort):
            data = chat(args, [{"role": "user", "content": q}], reasoning_effort=effort, max_tokens=4096)
            msg = data["choices"][0]["message"]
            answer = (msg.get("content") or "").strip()
            thinking = msg.get("reasoning_content") or ""
            usage = data.get("usage", {})
            ok = "12:25" in answer and (effort == "high" or len(thinking) < 50)
            record(
                results,
                f"reasoning-{effort}",
                ok,
                answer=answer[-200:],
                reasoning_chars=len(thinking),
                completion_tokens=usage.get("completion_tokens"),
                wall_s=round(data["_wall_s"], 2),
            )
        run_check(results, f"reasoning-{effort}", fn)


def image_check(args, results):
    def fn():
        url = "data:image/png;base64," + base64.b64encode(png_two_colour()).decode()
        data = chat(
            args,
            [{
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": url}},
                    {"type": "text", "text": "The image has two halves. Name the colour of the left half and the right half, as 'left: X, right: Y'."},
                ],
            }],
            reasoning_effort="off",
            max_tokens=100,
        )
        answer = content_of(data).lower()
        ok = "red" in answer.split("right")[0] and "blue" in answer.split("right")[-1]
        record(results, "image", ok, answer=answer, wall_s=round(data["_wall_s"], 2))
    run_check(results, "image", fn)


def long_checks(args, results):
    for k in [int(x) for x in args.long_k.split(",") if x]:
        def fn(k=k):
            code = f"ORCHID-{random.randint(1000, 9999)}"
            half = filler_tokens(k * 1000 // 2)
            prompt = half + f"\nImportant: the secret code is {code}.\n" + half + "\nWhat is the secret code? Reply with the code only."
            data = chat(args, [{"role": "user", "content": prompt}], reasoning_effort="off", max_tokens=50)
            answer = content_of(data)
            usage = data.get("usage", {})
            timings = data.get("timings", {})
            record(
                results,
                f"long-{k}k",
                code in answer,
                answer=answer,
                prompt_tokens=usage.get("prompt_tokens"),
                prompt_per_second=timings.get("prompt_per_second"),
                wall_s=round(data["_wall_s"], 2),
            )
        run_check(results, f"long-{k}k", fn)


def stream_once(args, prompt_tokens: int) -> dict:
    prompt = filler_tokens(prompt_tokens) + "\nWrite a short story (about 200 words) about a lighthouse keeper."
    body = {
        "model": args.model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": args.max_tokens,
        "stream": True,
        "stream_options": {"include_usage": True},
        "reasoning_effort": "off",
        "cache_prompt": False,
    }
    t0 = time.monotonic()
    first = None
    usage, timings = {}, {}
    n_chunks = 0
    with post(args.base_url, body, args.timeout, stream=True) as resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                break
            obj = json.loads(payload)
            if obj.get("usage"):
                usage = obj["usage"]
            if obj.get("timings"):
                timings = obj["timings"]
            for choice in obj.get("choices", []):
                delta = choice.get("delta", {})
                if delta.get("content") or delta.get("reasoning_content"):
                    n_chunks += 1
                    if first is None:
                        first = time.monotonic()
    end = time.monotonic()
    completion = usage.get("completion_tokens") or n_chunks
    wall_decode = (completion - 1) / (end - first) if first and end > first and completion > 1 else None
    return {
        "prompt_tokens": usage.get("prompt_tokens"),
        "completion_tokens": completion,
        "ttft_s": round(first - t0, 3) if first else None,
        "decode_tps_wall": round(wall_decode, 2) if wall_decode else None,
        "decode_tps_server": timings.get("predicted_per_second"),
        "prefill_tps_server": timings.get("prompt_per_second"),
        "draft_n": timings.get("draft_n"),
        "draft_n_accepted": timings.get("draft_n_accepted"),
    }


def speed_checks(args, results):
    for size in [int(x) for x in args.speed_prompts.split(",") if x]:
        def fn(size=size):
            runs = [stream_once(args, size) for _ in range(args.speed_reps)]
            def med(key):
                vals = [r[key] for r in runs if isinstance(r.get(key), (int, float))]
                return round(statistics.median(vals), 3) if vals else None
            acc = None
            dn = sum(r.get("draft_n") or 0 for r in runs)
            if dn:
                acc = round(sum(r.get("draft_n_accepted") or 0 for r in runs) / dn, 3)
            record(
                results,
                f"speed-{size}",
                all(r["ttft_s"] is not None for r in runs),
                prompt_tokens=med("prompt_tokens"),
                ttft_s_median=med("ttft_s"),
                decode_tps_median=med("decode_tps_server") or med("decode_tps_wall"),
                decode_tps_wall_median=med("decode_tps_wall"),
                prefill_tps_median=med("prefill_tps_server"),
                draft_acceptance=acc,
                runs=runs,
            )
        run_check(results, f"speed-{size}", fn)


CREATIVE_PROMPT = (
    "Write one complete, self-contained HTML file (inline CSS and JavaScript, no external libraries, "
    "no network requests) that shows a small Christmas tree in charming pixel art, rendered in 3D "
    "and slowly rotating, on a dark night background with a few twinkling pixel stars and a glowing "
    "star on top of the tree. Use a <canvas> and build the tree from voxels (small cubes) that you "
    "project and draw yourself. Return only the HTML, starting with <!doctype html>."
)


def creative_check(args, results):
    def fn():
        data = chat(args, [{"role": "user", "content": CREATIVE_PROMPT}], reasoning_effort="high", max_tokens=16000)
        html = content_of(data)
        if "```" in html:
            parts = html.split("```")
            html = max(parts, key=len).removeprefix("html").strip()
        Path(args.creative_out).write_text(html, encoding="utf-8")
        low = html.lower()
        external = any(marker in low for marker in ('src="http', "src='http", 'href="http', "fetch(", "import("))
        ok = "<canvas" in low and "</html>" in low and not external
        usage = data.get("usage", {})
        record(results, "creative", ok, bytes=len(html), completion_tokens=usage.get("completion_tokens"),
               wall_s=round(data["_wall_s"], 2), saved=args.creative_out)
    run_check(results, "creative", fn)


def report(args, results) -> str:
    lines = [f"# Release canary: {args.model}", "", f"- Endpoint: `{args.base_url}`",
             f"- Passed: {sum(r['passed'] for r in results)}/{len(results)}", "",
             "| Check | Result | Key numbers |", "|---|---|---|"]
    for r in results:
        keys = {k: v for k, v in r.items() if k not in {"name", "passed", "answer", "runs"}}
        lines.append(f"| {r['name']} | {'PASS' if r['passed'] else 'FAIL'} | {json.dumps(keys)[:220]} |")
    return "\n".join(lines) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--long-k", default="32,128")
    ap.add_argument("--speed-prompts", default="100,4000,16000")
    ap.add_argument("--speed-reps", type=int, default=3)
    ap.add_argument("--max-tokens", type=int, default=256)
    ap.add_argument("--timeout", type=float, default=900)
    ap.add_argument("--no-image", action="store_true")
    ap.add_argument("--only", default="", help="comma list of groups: text,reasoning,image,long,speed,creative")
    ap.add_argument("--creative-out")
    args = ap.parse_args()
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    groups = set(args.only.split(",")) if args.only else {"text", "reasoning", "image", "long", "speed", "creative"}
    results: list = []
    if "text" in groups:
        text_checks(args, results)
    if "reasoning" in groups:
        reasoning_checks(args, results)
    if "image" in groups and not args.no_image:
        image_check(args, results)
    if "long" in groups:
        long_checks(args, results)
    if "speed" in groups:
        speed_checks(args, results)
    if "creative" in groups and args.creative_out:
        creative_check(args, results)
    (out / "results.json").write_text(json.dumps({"model": args.model, "base_url": args.base_url, "results": results}, indent=1))
    (out / "REPORT.md").write_text(report(args, results))
    print(report(args, results))
    return 0 if results and all(r["passed"] for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
