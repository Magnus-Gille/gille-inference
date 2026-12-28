#!/usr/bin/env python3
"""INFER-195: paired test of the M5 CPU performance setting. Runs on the Mac, standard library only.

  python3 ab.py --gateway http://HOST:8080 --key-cmd ~/.local/bin/m5-auth --ssh "ssh HOST" --stop-at 2026-12-28T19:00:00Z

The key command prints the owner key from the keychain. It stays in memory: never printed, in a file or in argv.
A = the setting found at the start, B = every CPU on governor "performance". Only the governor and
energy preference are written, and both are put back. A timer on the M5 puts them back by itself if
this program or the Mac goes away. Exit 0 = all measured and restored, 3 = stopped early but restored,
4 = NOT confirmed restored.
"""
import argparse, json, os, shlex, signal, statistics as st, subprocess, sys, threading, time
import urllib.error, urllib.request
from datetime import datetime, timezone

UNIT = "infer-195-restore"
ORDER = "ABBABAAB"
CPU = "/sys/devices/system/cpu/cpufreq"
HOLD = "/admin/maintenance/model-hold"
# One line per second: watts, highest temperature, mean MHz, GPU memory. Plain reads, no root.
SAMPLER = r"""
while :; do
 w=; for d in /sys/class/hwmon/hwmon*; do [ "$(cat $d/name)" = amdgpu ] && w=$(cat $d/power1_average $d/power1_input 2>/dev/null | head -1); done
 t=$(cat /sys/class/hwmon/hwmon*/temp*_input 2>/dev/null | sort -n | tail -1)
 f=$(cat /sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq | awk '{s+=$1} END {print s/NR/1000}')
 g=$(cat /sys/class/drm/card*/device/mem_info_gtt_used | head -1)
 echo "$w $t $f $g"; sleep 1
done"""


class Stop(Exception):
    pass


class M5:
    def __init__(self, a):
        self.a = a
        k = subprocess.run([os.path.expanduser(a.key_cmd)], capture_output=True, text=True, timeout=60)
        if k.returncode or not k.stdout.strip():
            raise SystemExit("could not read the owner key; nothing was changed")
        self.auth = "Bearer " + k.stdout.strip()
        self.saved = None

    def sh(self, script, sudo=False, timeout=30):
        remote = ("sudo -n " if sudo else "") + "/bin/sh -c " + shlex.quote(script)
        r = subprocess.run(self.a.ssh.split() + [remote], capture_output=True, text=True, timeout=timeout)
        if r.returncode:
            raise Stop(f"M5 command failed ({r.returncode}): {r.stderr.strip()[:300]}")
        return r.stdout.strip()

    def http(self, path, body=None, timeout=30):
        head = {"Authorization": self.auth, "Content-Type": "application/json", "X-M5-Client": "infer-195"}
        if path == "/v1/chat/completions":  # the gateway answers 400 to this header on admin POSTs
            head["X-Content-Capture"] = "none"
        req = urllib.request.Request(self.a.gateway + path, None if body is None else json.dumps(body).encode(), head)
        try:
            return urllib.request.urlopen(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            raise Stop(f"{path} answered {e.code}: {e.read(400).decode(errors='replace')}") from None

    def api(self, path, body=None):
        with self.http(path, body) as r:
            return json.load(r)

    # -- the CPU setting --
    def setting(self):
        gov = self.sh(f"cat {CPU}/policy*/scaling_governor | sort -u").split()
        epp = self.sh(f"cat {CPU}/policy*/energy_performance_preference | sort -u").split()
        return gov, epp

    def restore_script(self):
        gov, epp = self.saved
        return (f"for p in {CPU}/policy*; do echo {gov} > $p/scaling_governor; "
                f"echo {epp} > $p/energy_performance_preference; done")

    def arm_timer(self, minutes):
        self.sh(f"systemd-run --unit={UNIT} --on-active={minutes}m --timer-property=AccuracySec=1s "
                f"/bin/sh -c {shlex.quote(self.restore_script())}", sudo=True)
        if self.sh(f"systemctl is-active {UNIT}.timer") != "active":
            raise Stop("the restore timer is not active")

    def use(self, arm):
        if arm == "A":
            self.sh(self.restore_script(), sudo=True)
            want = tuple([v] for v in self.saved)
        else:
            self.sh(f"for p in {CPU}/policy*; do echo performance > $p/scaling_governor; done", sudo=True)
            want = (["performance"], ["performance"])
        if self.setting() != want:
            raise Stop(f"setting {arm} did not take effect: {self.setting()}")

    # -- one request --
    def ask(self, model, prompt, max_tokens):
        body = dict(model=model, messages=[dict(role="user", content=prompt)], max_tokens=max_tokens,
                    temperature=0, seed=1, stream=True, stream_options=dict(include_usage=True))
        t0 = time.monotonic(); first = last = None; usage = {}; timings = {}; finish = None
        with self.http("/v1/chat/completions", body, timeout=240) as r:
            for raw in r:
                line = raw.decode().strip()
                if not line.startswith("data:") or line == "data: [DONE]":
                    continue
                d = json.loads(line[5:])
                if d.get("error"):
                    raise Stop(f"model error: {str(d['error'])[:200]}")
                usage = d.get("usage") or usage
                timings = d.get("timings") or timings
                for c in d.get("choices") or []:
                    delta = c.get("delta") or {}
                    if any(delta.get(k) for k in ("content", "reasoning_content", "reasoning")):
                        last = time.monotonic(); first = first or last
                    finish = c.get("finish_reason") or finish
        out = usage.get("completion_tokens"); inp = usage.get("prompt_tokens")
        if first is None or not out or not inp:
            raise Stop("an answer had no text or no token count")
        cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
        return dict(prompt_tokens=inp, output_tokens=out, cached_tokens=cached, finish=finish,
                    ttft_s=round(first - t0, 3), decode_tps=round((out - 1) / (last - first), 2) if last > first else None,
                    server_prompt_tps=timings.get("prompt_per_second"), server_decode_tps=timings.get("predicted_per_second"))

    def others(self):
        v = self.api("/admin/admission")
        return v["inflight"], v["queuedTotal"]


class Sampler:
    """Reads sensors on the M5 for as long as it is open. Losing it loses only the power column."""
    def __init__(self, m5):
        self.rows = []
        self.p = subprocess.Popen(m5.a.ssh.split() + ["/bin/sh -c " + shlex.quote(SAMPLER)], stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, text=True)
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.p.stdout:
            try:
                v = [float(x) for x in line.split()]
                if len(v) == 4:
                    self.rows.append((time.monotonic(), v[0] / 1e6, v[1] / 1000, v[2], v[3] / 2**30))
            except ValueError:
                pass

    def since(self, t):
        r = [x for x in self.rows if x[0] >= t]
        return dict(watts=round(st.mean(x[1] for x in r), 1), max_c=max(x[2] for x in r),
                    mhz=round(st.mean(x[3] for x in r)), min_gtt_gib=round(min(x[4] for x in r), 1)) if r else {}

    def close(self):
        self.p.terminate()


def long_prompt(n, tokens):  # one digit is one token
    return f"L{n}. Read the digits and reply with OK only.\n" + "".join(str(100 + i % 900) for i in range(tokens // 3))


def story(n):
    return (f"Run {n}. Write a very long invented story about a lighthouse keeper and a talking whale, "
            "at least 6000 words, with many chapters. Do not stop early.")


def watts(rows, model, kind, arm):
    return [r["watts"] for r in rows if (r["model"], r["kind"], r["arm"]) == (model, kind, arm) and "watts" in r]


def summary(rows):
    """B against A in the same pair of neighbouring blocks, and how much A differs from itself."""
    out = {}
    for model in dict.fromkeys(r["model"] for r in rows):
        for kind, key, better in (("long", "ttft_s", -1), ("story", "decode_tps", 1)):
            block = {}
            for r in rows:
                if r["model"] == model and r["kind"] == kind:
                    block.setdefault(r["block"], (r["arm"], []))[1].append(r[key])
            v = {b: (arm, st.mean(x)) for b, (arm, x) in block.items()}
            pairs = []
            for b in range(0, len(ORDER), 2):
                if b in v and b + 1 in v:
                    p = {v[b][0]: v[b][1], v[b + 1][0]: v[b + 1][1]}
                    pairs.append(round(100 * better * (p["B"] / p["A"] - 1), 1))
            a = [x for arm, x in v.values() if arm == "A"]; b = [x for arm, x in v.values() if arm == "B"]
            if not pairs:
                continue
            gain, need = st.median(pairs), 10 if kind == "long" else 5
            out[f"{model} {key}"] = dict(
                A_mean=round(st.mean(a), 2), B_mean=round(st.mean(b), 2), gain_pct_per_pair=pairs, gain_pct=round(gain, 1),
                A_spread_pct=round(100 * (max(a) - min(a)) / st.mean(a), 1), need_pct=need,
                watts={arm: round(st.mean(w), 1) for arm in "AB" if (w := watts(rows, model, kind, arm))},
                idle_watts={arm: round(st.mean(w), 1) for arm in "AB" if (w := watts(rows, model, "idle", arm))},
                max_c={arm: max((r.get("max_c", 0) for r in rows if r["model"] == model and r["arm"] == arm), default=0) for arm in "AB"},
                clear=len(pairs) == 4 and gain >= need and min(pairs) > 0)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gateway", required=True); ap.add_argument("--key-cmd", default="~/.local/bin/m5-auth")
    ap.add_argument("--ssh", required=True, help='for example "ssh m5"')
    ap.add_argument("--stop-at", required=True, help="UTC, nothing new starts after this")
    ap.add_argument("--models", default="qwen4-35b-a3b,qwen4-35b-a3b-loom")
    ap.add_argument("--out", default="infer-195-result.json")
    ap.add_argument("--max-minutes", type=int, default=35); ap.add_argument("--settle", type=float, default=8)
    ap.add_argument("--long-tokens", type=int, default=16000)
    a = ap.parse_args()
    if not a.ssh.startswith("ssh ") and not os.environ.get("INFER195_FAKE"):
        raise SystemExit("--ssh must start with 'ssh '")
    m5, rows, state = M5(a), [], dict(code=4, note="", hold=False)
    stop_at = datetime.fromisoformat(a.stop_at.replace("Z", "+00:00")).timestamp()
    end = min(stop_at, time.time() + a.max_minutes * 60)
    if end - time.time() < a.max_minutes * 60 - 1:
        raise SystemExit("not enough time before --stop-at; nothing was changed")
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, lambda *_: (_ for _ in ()).throw(Stop("interrupted")))
    say = lambda *x: print(datetime.now(timezone.utc).strftime("%H:%M:%S"), *x, flush=True)

    # Checks. Nothing is changed before they all pass.
    gov, epp = m5.setting()
    if len(gov) != 1 or len(epp) != 1 or gov == ["performance"]:
        raise SystemExit(f"unexpected starting setting {gov} {epp}; nothing was changed")
    m5.saved = (gov[0], epp[0])
    if m5.others() != (0, 0):
        raise SystemExit("the M5 is working for someone; nothing was changed")
    if m5.api(HOLD)["active"]:
        raise SystemExit("a model hold is already on; nothing was changed")
    if m5.sh(f"systemctl list-units --all --no-legend '{UNIT}*'"):
        raise SystemExit("a restore timer from an earlier run exists; nothing was changed")
    say("start setting:", *m5.saved, "| kernel", m5.sh("uname -r"), "| load", m5.sh("cat /proc/loadavg"))
    sampler = None; n = int(time.time()) % 100000 * 100
    try:
        m5.arm_timer(a.max_minutes + 5)
        sampler = Sampler(m5)
        for model in a.models.split(","):
            if state["hold"]:
                m5.api(HOLD, {"on": False}); state["hold"] = False
            hold = m5.api(HOLD, {"on": True, "model": model, "ttlSeconds": int(end - time.time()) + 120})
            state["hold"] = True; hold_id = hold["hold"]["id"]
            while not m5.api(HOLD)["hold"]["ready"]:
                if time.time() > end: raise Stop("out of time")
                time.sleep(2)
            say("loading", model); m5.ask(model, "Reply with the single word OK.", 64)
            m5.ask(model, story(n), 256)  # warm-up, not counted
            for block, arm in enumerate(ORDER):
                m5.use(arm); time.sleep(a.settle * .4); t = time.monotonic(); time.sleep(a.settle * .6)
                rows.append(dict(model=model, block=block, arm=arm, kind="idle", **sampler.since(t)))
                for kind in ("long", "story", "long", "story"):
                    if time.time() > end - 60: raise Stop("out of time")
                    if m5.others() != (0, 0): raise Stop("someone else started using the M5")
                    h = m5.api(HOLD)
                    if not h["active"] or h["hold"]["id"] != hold_id: raise Stop("the model hold is gone")
                    n += 1; t = time.monotonic()
                    r = m5.ask(model, *((long_prompt(n, a.long_tokens), 8) if kind == "long" else (story(n), 512)))
                    if (r["cached_tokens"] or 0) > 200: raise Stop("the prompt came from the cache")
                    if kind == "story" and r["output_tokens"] != 512: raise Stop("a story ended early")
                    rows.append(dict(model=model, block=block, arm=arm, kind=kind, **r, **sampler.since(t)))
                    say(model, block, arm, kind, "ttft", r["ttft_s"], "tok/s", r["decode_tps"], sampler.since(t))
        state["code"] = 0
    except (Stop, urllib.error.URLError, OSError, KeyError, ValueError, subprocess.TimeoutExpired) as e:
        state.update(code=3, note=f"{type(e).__name__}: {e}"); say("STOPPED:", state["note"])
    finally:
        for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(s, signal.SIG_IGN)
        if sampler: sampler.close()
        for attempt in range(3):
            try:
                m5.use("A"); m5.sh(f"systemctl stop {UNIT}.timer", sudo=True); say("restored:", *m5.saved); break
            except Exception as e:
                say("restore attempt failed:", e); time.sleep(5)
        else:
            state["code"] = 4; say(f"NOT CONFIRMED. The timer {UNIT} on the M5 restores the setting by itself.")
        if state["hold"]:
            try: m5.api(HOLD, {"on": False}); say("model hold lifted")
            except Exception as e: state["code"] = state["code"] or 3; say("hold not lifted, it ends by itself:", e)
        res = dict(ticket="INFER-195", exit=state["code"], note=state["note"], start_setting=m5.saved,
                   order=ORDER, summary=summary(rows), rows=rows)
        with open(a.out, "w") as f: json.dump(res, f, indent=1)
        print(json.dumps(res["summary"], indent=1))
    return state["code"]


if __name__ == "__main__":
    sys.exit(main())
