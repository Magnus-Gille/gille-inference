#!/usr/bin/python3 -I
"""GPU gate for krutrok render steps (INFER-633). The first code of every GPU step's main process,
run as the job user inside the unchanged sandbox, before any job code; then it execs the step.

  gpu-gate.py COMMAND [ARG...]

Through read-only binds the dispatcher gives GPU units, it exits 75 without running COMMAND
unless all of these hold:

  - the bound lock file is the one the guard checked (KRUTROK_GPU_FLOCK_ID: device:inode, the
    gateway's own report) and it gets flock(LOCK_SH) on it without waiting. A lease holder
    (gpu-lease.ts) takes LOCK_EX on it before its job runs, so this fails while one runs. The lock
    stays open across exec, inherited by every process of the step: a lease holder cannot get
    LOCK_EX until the last of them has exited, however the guard or dispatcher fares. The kernel
    keeps the two apart; no heartbeat or timestamp is involved;
  - the guard is alive: its lock (KRUTROK_GPU_GUARD_LOCK, held LOCK_EX by the guard for its whole
    life) cannot be taken;
  - the window that admitted the job (KRUTROK_GPU_WINDOW: "UNTIL:TOKEN") is still the open one;
  - the guard has not stopped the job (no KRUTROK_GPU_STOP file).
"""
import errno
import fcntl
import os
import re
import sys
import time

# Where the dispatcher binds the kernel lock file and the window directory (set by the dispatcher
# in the unit's environment; the default is what it uses on the M5).
ROOT = os.environ.get("KRUTROK_GPU_GATE_ROOT", "/run/krutrok-gpu")


def refuse(why):
    print(f"GPU gate: {why}; the step does not start", file=sys.stderr)
    sys.exit(75)


def main(argv):
    if len(argv) < 2:
        refuse("no command")
    window = os.environ.get("KRUTROK_GPU_WINDOW", "")
    stop = os.environ.get("KRUTROK_GPU_STOP", "")
    guard_lock = os.environ.get("KRUTROK_GPU_GUARD_LOCK", "")
    flock_id = os.environ.get("KRUTROK_GPU_FLOCK_ID", "")
    m = re.fullmatch(r"([0-9]{1,12}):([0-9a-f]{32})", window)
    if (not m or not stop.startswith("/") or not guard_lock.startswith("/")
            or not re.fullmatch(r"[0-9]{1,20}:[0-9]{1,20}", flock_id)):
        refuse("the GPU settings are missing")
    try:
        lock = os.open(f"{ROOT}/gpu.flock", os.O_RDONLY | os.O_CLOEXEC)
    except OSError:
        refuse("the GPU lock is missing")
    st = os.fstat(lock)
    if f"{st.st_dev}:{st.st_ino}" != flock_id:
        refuse("the GPU lock is not the one the gateway uses")
    try:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except OSError:
        refuse("the GPU lease is held by production")
    try:
        g = os.open(guard_lock, os.O_RDONLY | os.O_CLOEXEC)
    except OSError:
        refuse("the GPU guard is not running")
    try:
        fcntl.flock(g, fcntl.LOCK_SH | fcntl.LOCK_NB)
        alive = False
    except OSError as e:
        # Only "someone holds it exclusively" proves the guard is alive; any other error does not.
        alive = e.errno in (errno.EWOULDBLOCK, errno.EAGAIN)
    os.close(g)
    if not alive:
        refuse("the GPU guard is not running")
    try:
        with open(f"{ROOT}/window/gpu-window", encoding="utf-8") as f:
            body = f.read(4096)
    except OSError:
        refuse("the art session window is closed")
    until = re.search(r"^until=([0-9]{1,12})$", body, re.M)
    token = re.search(r"^token=([0-9a-f]{32})$", body, re.M)
    if not until or not token or until.group(1) != m.group(1) or token.group(1) != m.group(2) or time.time() >= int(m.group(1)):
        refuse("the art session window that admitted the job is closed")
    if os.path.exists(stop):
        refuse("the GPU guard stopped the job")
    os.set_inheritable(lock, True)  # held by the step and all its processes until the last exits
    os.execv(argv[1], argv[1:])


if __name__ == "__main__":
    main(sys.argv)
