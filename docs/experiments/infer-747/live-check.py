#!/usr/bin/env python3
"""INFER-747 live check: ordinary calls through the gateway, compared with the SoC power sensor (read only).
Env: GW (base URL), M5_KEY (never printed), SSH_HOST (default m5), MODEL (must already be loaded)."""
import json, os, subprocess, threading, time, urllib.error, urllib.request

GW, KEY = os.environ["GW"].rstrip("/"), os.environ["M5_KEY"]
HOST, MODEL = os.environ.get("SSH_HOST", "m5"), os.environ.get("MODEL", "qwen4-35b-a3b")
SHAPE = {"co2e_grams": 0, "energy_kwh": 0, "operational": {"co2e_grams": 0, "energy_kwh": 0}, "embodied": {"co2e_grams": 0},
         "grid": {"region": "", "carbon_intensity_gco2e_per_kwh": 0}, "methodology": "", "methodology_version": ""}
REMOTE = ('for d in /sys/class/hwmon/hwmon*; do [ "$(cat $d/name)" = amdgpu ] && f=$d/power1_average; done; '
          'i=0; while [ $i -lt 900 ]; do cat "$f"; sleep 0.2; i=$((i+1)); done')

def call(path, body=None):
    req = urllib.request.Request(GW + path, None if body is None else json.dumps(body).encode(),
                                 {"authorization": "Bearer " + KEY, "content-type": "application/json", "user-agent": "infer-747-check"})
    return urllib.request.urlopen(req, timeout=180)

def same_shape(a, b):
    if isinstance(b, dict):
        return isinstance(a, dict) and set(a) == set(b) and all(same_shape(a[k], b[k]) for k in b)
    return isinstance(a, str) if isinstance(b, str) else isinstance(a, (int, float)) and not isinstance(a, bool)

readings = []
ssh = subprocess.Popen(["ssh", "-o", "BatchMode=yes", HOST, REMOTE], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
def pump():
    for line in ssh.stdout:
        if line.strip().isdigit():
            readings.append((time.monotonic(), int(line) / 1e6))
threading.Thread(target=pump, daemon=True).start()

def sensor_joules(t0, t1):
    """Each reading holds until the next one, as the gateway counts."""
    pts = [r for r in readings if r[0] <= t0][-1:] + [r for r in readings if t0 < r[0] < t1]
    if not pts or pts[0][0] > t0 + 0.5:
        return None
    return sum(w * ((pts[i + 1][0] if i + 1 < len(pts) else t1) - max(t, t0)) for i, (t, w) in enumerate(pts))

def report(name, t0, t1, usage):
    e, j = (usage or {}).get("emissions"), sensor_joules(t0, t1)
    out = {"test": name, "seconds": round(t1 - t0, 2), "usage": usage, "shape_ok": same_shape(e, SHAPE),
           "sensor_joules": None if j is None else round(j, 1), "sensor_readings": sum(t0 < r[0] < t1 for r in readings)}
    if e:
        out["reported_joules"] = round(e["energy_kwh"] * 3.6e6, 1)
        if j:
            out["reported_minus_sensor_pct"] = round(100 * (out["reported_joules"] / j - 1), 1)
    print(json.dumps(out, ensure_ascii=False), flush=True)

try:
    time.sleep(6)
    print(json.dumps({"idle_watts": round(sum(w for _, w in readings) / len(readings), 1) if readings else None, "readings": len(readings)}), flush=True)
    chat = {"model": MODEL, "max_tokens": 600, "temperature": 0,
            "messages": [{"role": "user", "content": "Explain in about 300 words how a heat pump works."}]}
    for name, extra in (("chat", {}), ("chat stream", {"stream": True, "stream_options": {"include_usage": True}})):
        t0 = time.monotonic()
        with call("/v1/chat/completions", {**chat, **extra}) as r:
            if extra:
                usage = None
                for raw in r:
                    line = raw.decode().strip()
                    if line.startswith("data: ") and line != "data: [DONE]":
                        usage = json.loads(line[6:]).get("usage") or usage
            else:
                usage = json.loads(r.read()).get("usage")
        report(name, t0, time.monotonic(), usage)
        time.sleep(5)
    text = "A heat pump moves heat from a cold place to a warm one. " * 30
    for n in (1, 16):
        t0 = time.monotonic()
        with call("/v1/embeddings", {"model": "embeddinggemma-2", "input": [text] * n}) as r:
            usage = json.loads(r.read()).get("usage")
        report(f"embeddings x{n}", t0, time.monotonic(), usage)
        time.sleep(2)
    with call("/v1/api-keys/me/usage") as r:
        me = json.loads(r.read())
    print(json.dumps({"usage_endpoint": {k: me.get(k) for k in ("object", "start_date", "end_date", "requests", "measured_requests")},
                      "host_daily": (me.get("host") or {}).get("daily", [])[-3:]}), flush=True)
except urllib.error.HTTPError as err:
    print(json.dumps({"http_error": err.code, "body": err.read().decode(errors="replace")[:400]}), flush=True)
finally:
    ssh.terminate()
