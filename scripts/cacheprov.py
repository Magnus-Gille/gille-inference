"""Prompt cache on follow-up questions: Qwen 4 on Loom against llama.cpp (INFER-744, INFER-685).

Ordinary authenticated chat requests through the gateway, one at a time. Nothing is installed or changed.
Needs M5_OPENAI_BASE_URL and M5_API_KEY in the environment. Prints counts and times, never the key or the answers.

  python3 -I cacheprov.py --out result.jsonl            both models, about 25 minutes
  python3 -I cacheprov.py --out result.jsonl --models qwen4-35b-a3b-loom
"""
import argparse, json, os, random, statistics, sys, time, urllib.error, urllib.request, uuid

LOOM, LLAMA = "qwen4-35b-a3b-loom", "qwen4-35b-a3b"
WORDS = "amber birch cedar delta ember flint grove harbor iris jade kelp lotus maple north ocean pearl quartz river slate tulip".split()
# (case, conversations that take turns, records per conversation, questions, reasoning sent back)
# The five conversations run first, so the later cases meet a full reserve cache, as in ordinary use.
# A record is about 20 tokens. The result shows the real token counts.
CASES = [
    ("five-in-turn", 5, 1200, 2, True),
    ("long-omitted", 1, 2000, 3, False),
    ("long-returned", 1, 2000, 3, True),
    ("short-omitted", 1, 600, 3, False),
]


def conversation(seed, records):
    rng = random.Random(seed)
    codes = [" ".join(rng.choice(WORDS) for _ in range(3)) for _ in range(records)]
    lines = "\n".join(f"Record {i}: the code is {code}, shelf {rng.randrange(100, 999)}." for i, code in enumerate(codes))
    # The run id comes first, so that nothing cached by an earlier run can be reused.
    return {"codes": codes, "rng": rng, "messages": [{"role": "system", "content": f"Archive {seed}.\n{lines}"}]}


def ask(url, key, model, messages, limit):
    body = {"model": model, "messages": messages, "stream": True, "temperature": 0, "max_tokens": 1500,
            "chat_template_kwargs": {"enable_thinking": True}}
    request = urllib.request.Request(url, json.dumps(body).encode(), {
        "Authorization": f"Bearer {key}", "Content-Type": "application/json", "User-Agent": "cacheprov"})
    start, first, text, thought, usage, timings, finish, served = time.monotonic(), None, "", "", None, {}, None, None
    done = False
    with urllib.request.urlopen(request, timeout=limit) as response:
        for raw in response:
            line = raw.decode().strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                done = True
                break
            event = json.loads(data)
            if event.get("error"):
                raise RuntimeError("the stream carried an error")
            served, usage = event.get("model") or served, event.get("usage") or usage
            timings = event.get("timings") or timings
            for choice in event.get("choices") or []:
                delta = choice.get("delta") or {}
                if first is None and (delta.get("content") or delta.get("reasoning_content")):
                    first = time.monotonic() - start
                text += delta.get("content") or ""
                thought += delta.get("reasoning_content") or ""
                finish = choice.get("finish_reason") or finish
    if served != model:
        raise RuntimeError(f"asked for {model}, got {served}")
    if not done or first is None or usage is None or finish != "stop" or not text or not thought:
        raise RuntimeError(f"unusable answer: done={done} finish={finish} text={len(text)} thought={len(thought)} usage={usage is not None}")
    return {"ttft_s": round(first, 2), "total_s": round(time.monotonic() - start, 2), "prompt": usage["prompt_tokens"],
            "cached": (usage.get("prompt_tokens_details") or {}).get("cached_tokens", timings.get("cache_n")), "completion": usage["completion_tokens"]}, text, thought


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--models", nargs="+", choices=[LOOM, LLAMA], default=[LOOM, LLAMA])
    parser.add_argument("--max-minutes", type=float, default=35)
    args = parser.parse_args()
    url, key = os.environ["M5_OPENAI_BASE_URL"].rstrip("/") + "/chat/completions", os.environ["M5_API_KEY"]
    stop_at, run, rows = time.monotonic() + args.max_minutes * 60, uuid.uuid4().hex[:8], []
    with open(args.out, "x") as out:
        for model in args.models:
            # Loads the model, so that loading is not counted as reading.
            ask(url, key, model, [{"role": "user", "content": f"Run {run}. Reply with OK."}], 600)
            for case, count, records, questions, returned in CASES:
                chats = [conversation(f"{run}-{case}-{n}", records) for n in range(count)]
                for turn in range(1, questions + 1):
                    for n, chat in enumerate(chats):
                        left = stop_at - time.monotonic()
                        if left <= 0:
                            sys.exit("time limit reached; the results so far are saved")
                        wanted = chat["rng"].randrange(records)
                        chat["messages"].append({"role": "user", "content": f"What is the code of record {wanted}? Reply with the code only."})
                        result, text, thought = ask(url, key, model, chat["messages"], min(left, 300))
                        chat["messages"].append({"role": "assistant", "content": text, **({"reasoning_content": thought} if returned else {})})
                        row = {"model": model, "case": case, "chat": n, "turn": turn, **result, "right": chat["codes"][wanted] in text}
                        rows.append(row)
                        out.write(json.dumps(row) + "\n")
                        out.flush()
                        print(json.dumps(row), flush=True)
    print(f"\n{'case':15}{'model':22}{'prompt':>8}{'reused':>8}{'first question':>16}{'follow-ups':>12}{'right':>8}")
    for case, *_ in CASES:
        for model in args.models:
            mine = [r for r in rows if r["case"] == case and r["model"] == model]
            later = [r for r in mine if r["turn"] > 1]
            known = [r for r in later if r["cached"] is not None]
            reused = f"{sum(r['cached'] for r in known) / sum(r['prompt'] for r in known):.0%}" if len(known) == len(later) else "?"
            wait = lambda rs: f"{statistics.median(r['ttft_s'] for r in rs):.1f} s"
            print(f"{case:15}{model:22}{int(statistics.median(r['prompt'] for r in later)):>8}{reused:>8}"
                  f"{wait([r for r in mine if r['turn'] == 1]):>16}{wait(later):>12}{sum(r['right'] for r in mine):>5}/{len(mine)}")


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as error:
        sys.exit(f"HTTP {error.code}: {error.read(300).decode(errors='replace')}")
    except (RuntimeError, OSError) as error:
        sys.exit(f"stopped: {error}")
