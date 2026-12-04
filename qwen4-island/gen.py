#!/usr/bin/env python3
"""Multi-turn generation against the M5 gateway (OpenAI-compatible, streaming).

usage: python3 gen.py PLAN.json OUTDIR
env:   HOMESERVER_OWNER_KEY (never printed), M5_BASE_URL (default https://inference.gille.ai)

Each turn appends a user message, streams the answer, and writes
OUTDIR/<name>.md (final text), <name>.reasoning.txt, <name>.meta.json.
Resumable: a turn whose .md already exists is reloaded, not re-run.
History sent to the model contains final text only (no reasoning).
"""
import json, os, sys, time, urllib.request, base64

plan_path, out = sys.argv[1], sys.argv[2]
plan = json.load(open(plan_path))
os.makedirs(out, exist_ok=True)
key = os.environ["HOMESERVER_OWNER_KEY"]
base = os.environ.get("M5_BASE_URL", "https://inference.gille.ai").rstrip("/")

msgs = [{"role": "system", "content": plan["system"]}]
for prev in plan.get("history", []):  # optional earlier turns (round 2+)
    msgs.append(prev)

def user_content(turn):
    if not turn.get("images"):
        return turn["user"]
    parts = [{"type": "text", "text": turn["user"]}]
    for p in turn["images"]:
        b = base64.b64encode(open(os.path.join(os.path.dirname(plan_path), p), "rb").read()).decode()
        parts.append({"type": "image_url", "image_url": {"url": "data:image/png;base64," + b}})
    return parts

for turn in plan["turns"]:
    name = turn["name"]
    md = os.path.join(out, name + ".md")
    msgs.append({"role": "user", "content": user_content(turn)})
    if os.path.exists(md):
        msgs.append({"role": "assistant", "content": open(md).read()})
        print(f"[skip] {name} (already done)", flush=True)
        continue
    body = {"model": plan["model"], "messages": msgs, "stream": True,
            "max_tokens": turn.get("max_tokens", plan["max_tokens"]),
            "temperature": plan["temperature"], "top_p": plan["top_p"], "top_k": plan["top_k"],
            "stream_options": {"include_usage": True}}
    for attempt in range(3):
        req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(body).encode(),
                                     headers={"Authorization": "Bearer " + key, "Content-Type": "application/json", "User-Agent": "qwen4-island-gen/1.0"})
        t0 = time.time(); text = []; reasoning = []; usage = None; finish = None; first = None
        try:
            with urllib.request.urlopen(req, timeout=1200) as r:
                for raw in r:
                    line = raw.decode("utf-8", "replace").strip()
                    if not line.startswith("data:"): continue
                    data = line[5:].strip()
                    if data == "[DONE]": break
                    ev = json.loads(data)
                    if ev.get("usage"): usage = ev["usage"]
                    for ch in ev.get("choices", []):
                        d = ch.get("delta", {})
                        if d.get("reasoning_content"): reasoning.append(d["reasoning_content"])
                        if d.get("content"):
                            if first is None: first = time.time() - t0
                            text.append(d["content"])
                        if ch.get("finish_reason"): finish = ch["finish_reason"]
            break
        except Exception as e:
            print(f"[{name}] attempt {attempt+1} failed: {type(e).__name__}: {str(e)[:200]}", flush=True)
            time.sleep(120)
    else:
        sys.exit(f"[{name}] failed 3 times")
    dt = time.time() - t0
    txt = "".join(text)
    open(md, "w").write(txt)
    open(os.path.join(out, name + ".reasoning.txt"), "w").write("".join(reasoning))
    meta = {"name": name, "seconds": round(dt, 1), "first_content_s": first, "finish_reason": finish, "usage": usage}
    json.dump(meta, open(os.path.join(out, name + ".meta.json"), "w"), indent=1)
    print(f"[done] {name}: {round(dt)} s, finish={finish}, usage={usage}", flush=True)
    msgs.append({"role": "assistant", "content": txt})
print("ALL DONE", flush=True)
