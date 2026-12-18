#!/usr/bin/python3 -I
"""GPU gate for krutrok render steps (INFER-633). The first code of every GPU step's main process,
run as the job user inside the unchanged sandbox, before any job code; then it execs the step.

  gpu-gate.py COMMAND [ARG...]

It checks, from read-only binds the dispatcher gives GPU units, that the step may still use the
GPU, and exits 75 without running COMMAND otherwise:

  - /run/krutrok-gpu/holder/owner.json (the gateway's durable GPU lease lock, `.holder`) names
    the guard's lease (KRUTROK_GPU_LEASE_ID) with a heartbeat under 3 s old (the guard beats each second). If the lock was
    reclaimed or replaced, the bind shows the removed directory and the file is gone;
  - /run/krutrok-gpu/window/gpu-window is the window that admitted the job (KRUTROK_GPU_WINDOW:
    "UNTIL:TOKEN") and has not ended;
  - the guard has not stopped the job (no KRUTROK_GPU_STOP file).

Because this runs inside the step's own cgroup, the job slice is not empty from the moment of the
check: the lock's fence keeps the gateway from reclaiming it afterwards (gpu-lease.ts), and a
reclaim before the check makes the check fail. There is no gap between a check and the step.
"""
import json
import os
import re
import sys
import time

# Where the dispatcher binds the lock directory and the window directory (KRUTROK_GPU_GATE_ROOT,
# set by the dispatcher in the unit's environment; the default is what it uses on the M5).
ROOT = os.environ.get("KRUTROK_GPU_GATE_ROOT", "/run/krutrok-gpu")
HOLDER = f"{ROOT}/holder/owner.json"
WINDOW = f"{ROOT}/window/gpu-window"


def refuse(why):
    print(f"GPU gate: {why}; the step does not start", file=sys.stderr)
    sys.exit(75)


def main(argv):
    if len(argv) < 2:
        refuse("no command")
    lease_id = os.environ.get("KRUTROK_GPU_LEASE_ID", "")
    window = os.environ.get("KRUTROK_GPU_WINDOW", "")
    stop = os.environ.get("KRUTROK_GPU_STOP", "")
    m = re.fullmatch(r"([0-9]{1,12}):([0-9a-f]{32})", window)
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", lease_id) or not m or not stop.startswith("/"):
        refuse("the GPU settings are missing")
    try:
        with open(HOLDER, encoding="utf-8") as f:
            owner = json.load(f)
    except (OSError, ValueError):
        refuse("the GPU lease is no longer held")
    if not isinstance(owner, dict):
        refuse("the GPU lease is no longer held")
    beat = owner.get("heartbeatAt")
    # The guard heartbeats every second: a marker older than 3 s means it stalled or died, and the
    # step would run unsupervised.
    if owner.get("id") != lease_id or not isinstance(beat, int) or not -1000 <= time.time() * 1000 - beat < 3_000:
        refuse("the GPU lease is no longer the guard's, or the guard has stalled")
    try:
        with open(WINDOW, encoding="utf-8") as f:
            body = f.read(4096)
    except OSError:
        refuse("the art session window is closed")
    until = re.search(r"^until=([0-9]{1,12})$", body, re.M)
    token = re.search(r"^token=([0-9a-f]{32})$", body, re.M)
    if not until or not token or until.group(1) != m.group(1) or token.group(1) != m.group(2) or time.time() >= int(m.group(1)):
        refuse("the art session window that admitted the job is closed")
    if os.path.exists(stop):
        refuse("the GPU guard stopped the job")
    os.execv(argv[1], argv[1:])


if __name__ == "__main__":
    main(sys.argv)
