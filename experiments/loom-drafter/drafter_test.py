#!/usr/bin/env python3
"""Compare Loom's per-request draft model choice (auto, mtp, dflash2) on twelve fixed agent steps.

Sends ordinary chat requests through the gateway, one at a time. Changes nothing on the server.
The key is read from the macOS Keychain and is never printed, stored or put on a command line.
Stops at --not-after, on any busy answer, and on the first unexpected answer.
"""
import argparse, datetime as dt, hashlib, json, os, random, re, statistics, subprocess, sys, time
import urllib.error, urllib.parse, urllib.request

MODEL = "qwen4-35b-a3b-loom"
ARMS = ("auto", "mtp", "dflash2")
MAX_TOKENS = 400
BOUNDARY = 8192
WIN = 3.0
REQUEST_TIMEOUT = 120


class Stop(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def endpoint(args):
    if args.mock_url:
        if urllib.parse.urlsplit(args.mock_url).hostname != "127.0.0.1":
            raise Stop("--mock-url must be http://127.0.0.1")
        return args.mock_url, "mock-key"
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", args.profile):
        raise Stop("invalid profile name")
    path = os.path.expanduser(args.config)
    with open(path) as f:
        url = json.load(f)["profiles"][args.profile]["publicGatewayUrl"].rstrip("/")
    if urllib.parse.urlsplit(url).scheme != "https":
        raise Stop("the profile's public address is not https")
    p = subprocess.run(["security", "find-generic-password", "-s", "gille-inference", "-a",
                        f"gateway-agent-{args.profile}", "-w"], capture_output=True, text=True, timeout=60)
    key = p.stdout.strip()
    if p.returncode or not key:
        raise Stop(f"no key in the Keychain for profile {args.profile}")
    return url, key


def send(ctx, task, drafter, max_tokens=MAX_TOKENS):
    """One streamed request. Returns (HTTP status, measurement or None)."""
    if time.time() + REQUEST_TIMEOUT > ctx["end"]:
        raise Stop("deadline reached")
    body = {"model": MODEL, "messages": task["messages"], "max_tokens": max_tokens, "temperature": 0,
            "stream": True, "chat_template_kwargs": {"enable_thinking": False}, "drafter": drafter}
    if task["tools"]:
        body["tools"] = task["tools"]
    req = urllib.request.Request(ctx["url"] + "/v1/chat/completions", json.dumps(body).encode(), {
        "Content-Type": "application/json", "Authorization": "Bearer " + ctx["key"],
        "X-Content-Capture": "none", "User-Agent": "loom-drafter-test/1"})
    t0 = time.monotonic()
    first = last = finish = None
    usage, out, chunks, done = {}, [], 0, False
    try:
        with OPENER.open(req, timeout=REQUEST_TIMEOUT) as resp:
            for raw in resp:
                if time.monotonic() - t0 > REQUEST_TIMEOUT:
                    raise Stop("a request took too long")
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    done = True
                    break
                obj = json.loads(data)
                if "error" in obj:
                    raise Stop("error in the stream: " + str(obj["error"])[:200])
                usage = obj.get("usage") or usage
                for c in obj.get("choices", []):
                    d = c.get("delta") or {}
                    finish = c.get("finish_reason") or finish
                    piece = [d.get("content") or d.get("reasoning_content") or ""]
                    piece += [(t.get("function") or {}).get(k) or "" for t in d.get("tool_calls") or [] for k in ("name", "arguments")]
                    if any(piece):
                        last = time.monotonic()
                        first = first or last
                        chunks += 1
                        out += piece
    except urllib.error.HTTPError as e:
        return e.code, None
    end = time.monotonic()
    if not done:
        raise Stop("the stream ended without [DONE]")
    n, p = usage.get("completion_tokens"), usage.get("prompt_tokens")
    if not isinstance(n, int) or not isinstance(p, int):
        raise Stop("the answer has no token counts")
    # Tokens that open a tool call are not shown, so a short answer can be complete but empty.
    span = last - first if chunks else 0
    return 200, {"prompt_tokens": p, "completion_tokens": n, "finish": finish,
                 "cached_tokens": (usage.get("prompt_tokens_details") or {}).get("cached_tokens"),
                 "ttft_s": round(first - t0, 4) if chunks else None, "total_s": round(end - t0, 4), "chunks": chunks,
                 "decode_tps": round((n - 1) / span, 2) if chunks >= 20 and span > 0 else None,
                 "sha": hashlib.sha256("".join(out).encode()).hexdigest()[:16] if chunks else None}


def must(result):
    status, m = result
    if status != 200:
        raise Stop(f"HTTP {status}" + (" (busy or limited)" if status in (429, 503) else ""))
    return m


def summarise(rows):
    """Time per answer against auto, paired within step and round. Positive = faster than auto."""
    by = {(r["task"], r["round"], r["arm"]): r for r in rows}
    groups, rng = {}, random.Random(1)
    for size in ("short", "long"):
        for kind in ("all", "code", "tool", "text"):
            for arm in ARMS[1:]:
                gains, decode, dropped = {}, [], 0
                for (task, rnd, a), r in by.items():
                    base = by.get((task, rnd, "auto"))
                    if a != arm or r["size"] != size or kind not in ("all", r["kind"]) or not base:
                        continue
                    # Only the same work is comparable: same answer, same reused prompt prefix.
                    if not r["sha"] or r["sha"] != base["sha"] or r["cached_tokens"] != base["cached_tokens"]:
                        dropped += 1
                        continue
                    gains.setdefault(task, []).append((base["total_s"] / r["total_s"] - 1) * 100)
                    if r["decode_tps"] and base["decode_tps"]:
                        decode.append((r["decode_tps"] / base["decode_tps"] - 1) * 100)
                g = {"pairs": sum(map(len, gains.values())), "steps": len(gains), "dropped": dropped}
                if gains:
                    # Resample whole steps: repeats of one step are not independent.
                    means = [statistics.fmean(v) for v in gains.values()]
                    boot = sorted(statistics.fmean(rng.choices(means, k=len(means))) for _ in range(4000))
                    g.update(faster_pct=round(statistics.fmean(means), 1), low=round(boot[100], 1), high=round(boot[3899], 1),
                             per_step={t: round(statistics.fmean(v), 1) for t, v in gains.items()})
                    g["wins"] = len(gains) >= 2 and g["faster_pct"] >= WIN and min(means) > 0
                if decode:
                    g["decode_faster_pct"] = round(statistics.fmean(decode), 1)
                groups[f"{size}/{kind}/{arm}"] = g
    return groups


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--tasks", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--not-after", required=True, help="latest end, UTC, e.g. 2026-12-28T17:00Z")
    ap.add_argument("--profile", default="codex")
    ap.add_argument("--config", default="~/.config/m5/config.json")
    ap.add_argument("--rounds", type=int, default=3, choices=range(1, 5))
    ap.add_argument("--mock-url")
    args = ap.parse_args()
    end = dt.datetime.strptime(args.not_after, "%Y-%m-%dT%H:%MZ").replace(tzinfo=dt.timezone.utc).timestamp()
    with open(args.tasks) as f:
        doc = json.load(f)
    if os.path.exists(args.out):
        sys.exit("the result file already exists; choose another name")
    rows, stopped, started = [], None, dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")

    def save():
        tmp = args.out + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"model": MODEL, "started": started, "source_commit": doc["source_commit"], "max_tokens": MAX_TOKENS,
                       "stopped": stopped, "summary": summarise(rows), "rows": rows}, f, indent=1)
        os.replace(tmp, args.out)

    try:
        url, key = endpoint(args)
        ctx = {"url": url, "key": key, "end": end}
        probe = {"messages": [{"role": "user", "content": "Say hi."}], "tools": None}
        must(send(ctx, probe, "auto", 8))
        # Loom answers 400 to an unknown draft model, so this shows that the field gets through.
        status, _ = send(ctx, probe, "not-a-drafter", 8)
        if status != 400:
            raise Stop(f"an invalid draft model gave HTTP {status}, not 400: the choice does not reach Loom")
        for i, task in enumerate(doc["tasks"]):
            m = must(send(ctx, task, "auto", 1))  # gives every arm the same prompt cache state
            p = m["prompt_tokens"]
            if (task["size"] == "short") != (p + MAX_TOKENS < BOUNDARY) or (task["size"] == "long" and p <= BOUNDARY):
                raise Stop(f"{task['id']} has {p} prompt tokens, on the wrong side of {BOUNDARY}")
            for rnd in range(args.rounds):
                k = (i + rnd) % 3
                for arm in ARMS[k:] + ARMS[:k]:
                    m = must(send(ctx, task, arm))
                    rows.append({"task": task["id"], "size": task["size"], "kind": task["kind"], "round": rnd, "arm": arm, **m})
                    print(f"{task['id']:13} {rnd} {arm:8} {m['total_s']:7.2f} s  {m['decode_tps']} tok/s  {m['completion_tokens']} tokens", flush=True)
            save()
    except Stop as e:
        stopped = str(e)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as e:
        stopped = type(e).__name__
    save()
    for name, g in summarise(rows).items():
        print(name, json.dumps(g))
    print("STOPPED: " + stopped if stopped else "COMPLETE")
    sys.exit(1 if stopped else 0)


if __name__ == "__main__":
    main()
