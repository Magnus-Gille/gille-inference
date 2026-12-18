#!/usr/bin/python3 -I
"""Root-side helper for the krutrok render dispatcher (INFER-562). Never runs job code.

  job.py take SRC DST MAX       copy one submitted file without following links (regular file,
                                one link, at most MAX bytes); exit 3 if it is unacceptable
  job.py validate SPEC OUTDIR TOOLS
                                check a job spec against the tool names in TOOLS (tools.json);
                                write OUTDIR/meta (KEY=VALUE lines that the
                                dispatcher reads without evaluating) and OUTDIR/step-N.json
  job.py status FILE ID STATE DETAIL COMMIT STEPS RESULT_BYTES
                                write the status file atomically; STEPS is "tool:exit:seconds,..."
  job.py recover JOBS           mark every job left unfinished by a stopped dispatcher as failed
  job.py routes NETS            reject IPv4 routes outside NETS and the verified default paths

Job spec (JSON object, unknown keys refused):
  commit    40-hex SHA or branch name in the krutrok repo (required)
  steps     1-16 objects {"argv": [tool, arg, ...], "timeout_s": 1-3600 (default 1800)}
            tool must be one of the names in tools.json; arguments are free strings
  cache     cache key, default "default" (separate HOME and persisted paths per key)
  persist   up to 8 paths relative to the source tree kept between jobs with the same cache key
            (for example ".godot")
  timeout_s whole job, 1-7200 (default 3600)
  gpu       "off" (default), "prefer" or "require" (INFER-633): the steps may use the GPU only
            while the owner's art session window is open and the GPU is free; "prefer" falls back
            to the CPU, "require" rejects the job instead
"""
import ipaddress
import json
import os
import re
import stat
import sys
import tempfile
import time

SHA = re.compile(r"^[0-9a-f]{40}$")
BRANCH = re.compile(r"^(?!-)(?!.*\.\.)(?!.*//)(?!.*@\{)(?!.*\.lock$)(?!.*/$)(?!.*\.$)[A-Za-z0-9._/-]{1,100}$")
CACHE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
PERSIST = re.compile(r"^(?!.*(^|/)\.\.?(/|$))[A-Za-z0-9._-][A-Za-z0-9._/-]{0,127}$")
MAX_STEPS, MAX_ARGS, MAX_ARG, MAX_ARGV_BYTES = 16, 256, 4096, 65536


def die(code, msg):
    print(msg, file=sys.stderr)
    sys.exit(code)


def take(src, dst, limit):
    try:
        fd = os.open(src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError as e:
        die(3, f"cannot open {os.path.basename(src)}: {e.strerror}")
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            die(3, f"{os.path.basename(src)} is not a plain file with one link")
        data = f.read(limit + 1)
    if len(data) > limit:
        die(3, f"{os.path.basename(src)} is larger than {limit} bytes")
    out = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    with os.fdopen(out, "wb") as f:
        f.write(data)


def validate(spec_path, outdir, tools):
    try:
        with open(spec_path, "rb") as f:
            spec = json.loads(f.read().decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as e:
        die(3, f"job.json is not valid JSON: {e}")
    if not isinstance(spec, dict):
        die(3, "job.json must be an object")
    unknown = set(spec) - {"commit", "steps", "cache", "persist", "timeout_s", "gpu"}
    if unknown:
        # Never echo submitted text into the journal or a status file.
        die(3, f"{len(unknown)} unknown key(s); allowed: commit, steps, cache, persist, timeout_s, gpu")
    commit = spec.get("commit")
    if not isinstance(commit, str) or not (SHA.fullmatch(commit) or BRANCH.fullmatch(commit)):
        die(3, "commit must be a 40-hex SHA or a branch name")
    cache = spec.get("cache", "default")
    if not isinstance(cache, str) or not CACHE.fullmatch(cache):
        die(3, "cache must match [a-z0-9][a-z0-9_-]{0,31}")
    persist = spec.get("persist", [])
    if not isinstance(persist, list) or len(persist) > 8 or not all(
        isinstance(p, str) and PERSIST.fullmatch(p) for p in persist
    ):
        die(3, "persist must be at most 8 relative paths without '.' or '..' components")
    timeout = spec.get("timeout_s", 3600)
    if type(timeout) is not int or not 1 <= timeout <= 7200:
        die(3, "timeout_s must be an integer from 1 to 7200")
    gpu = spec.get("gpu", "off")
    if gpu not in ("off", "prefer", "require"):
        die(3, "gpu must be off, prefer or require")
    steps = spec.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= MAX_STEPS:
        die(3, f"steps must be a list of 1 to {MAX_STEPS} steps")
    for n, step in enumerate(steps, 1):
        if not isinstance(step, dict) or set(step) - {"argv", "timeout_s"}:
            die(3, f"step {n} must be an object with argv and optional timeout_s")
        argv = step.get("argv")
        if not isinstance(argv, list) or not 1 <= len(argv) <= MAX_ARGS:
            die(3, f"step {n}: argv must be a list of 1 to {MAX_ARGS} strings")
        for a in argv:
            if not isinstance(a, str) or len(a.encode()) > MAX_ARG or "\0" in a:
                die(3, f"step {n}: every argument must be a string of at most {MAX_ARG} bytes without NUL")
        if sum(len(a.encode()) + 1 for a in argv) > MAX_ARGV_BYTES:
            die(3, f"step {n}: argv is longer than {MAX_ARGV_BYTES} bytes")
        if argv[0] not in tools:
            die(3, f"step {n}: tool must be one of {', '.join(sorted(tools))}")
        t = step.get("timeout_s", 1800)
        if type(t) is not int or not 1 <= t <= 3600:
            die(3, f"step {n}: timeout_s must be an integer from 1 to 3600")
    # The job sandbox reads these through a read-only bind, as krutrok-job: world-readable.
    for n, step in enumerate(steps, 1):
        with open(os.path.join(outdir, f"step-{n}.json"), "x") as f:
            json.dump({"argv": step["argv"]}, f)
            os.fchmod(f.fileno(), 0o644)
    with open(os.path.join(outdir, "persist.txt"), "x") as f:
        f.write("".join(p.rstrip("/") + "\n" for p in persist))
        os.fchmod(f.fileno(), 0o644)
    with open(os.path.join(outdir, "meta"), "x") as f:
        f.write(f"COMMIT={commit}\nCACHE_KEY={cache}\nJOB_TIMEOUT={timeout}\nNSTEPS={len(steps)}\nGPU={gpu}\n")
        for n, step in enumerate(steps, 1):
            f.write(f"STEP_TIMEOUT_{n}={step.get('timeout_s', 1800)}\nSTEP_TOOL_{n}={step['argv'][0]}\n")


def status(path, job_id, state, detail, commit, steps, result_bytes):
    out = {"id": job_id, "state": state, "detail": detail, "commit": commit or None, "steps": [],
           "result_bytes": int(result_bytes) if result_bytes else None,
           "updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    for s in filter(None, steps.split(",")):
        tool, rc, secs = s.split(":")
        out["steps"].append({"tool": tool, "exit": int(rc), "seconds": int(secs)})
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".status-")
    with os.fdopen(fd, "w") as f:
        json.dump(out, f)
        f.write("\n")
    os.chmod(tmp, 0o640)
    os.replace(tmp, path)


def route_field(words, field):
    if words.count(field) == 1:
        index = words.index(field) + 1
        if index < len(words):
            return words[index]
    return None


def plain_next_hop(words):
    if any(field in words for field in ("table", "nexthop", "encap", "nhid", "from", "tos", "dsfield")):
        return None
    gateway, device = route_field(words, "via"), route_field(words, "dev")
    if gateway and device:
        try:
            return ipaddress.IPv4Address(gateway), device
        except ipaddress.AddressValueError:
            pass
    return None


def routes(nets):
    import subprocess
    blocked = [ipaddress.ip_network(n) for n in nets.split()]
    out = subprocess.run(["ip", "-4", "route", "show", "table", "all"], check=True,
                         capture_output=True, text=True).stdout
    lines = out.splitlines()
    rows = [line.split() for line in lines]
    gateways = {plain_next_hop(words) for words in rows if words and words[0] == "default"}
    gateways.discard(None)
    bad = []
    for line, w in zip(lines, rows):
        local = bool(w and w[0] == "local")
        if local:
            w = w[1:]
        if not w or w[0] in ("default", "broadcast", "unreachable", "blackhole", "prohibit",
                             "throw", "multicast", "anycast", "nat"):
            continue
        try:
            net = ipaddress.ip_network(w[0], strict=False)
        except ValueError:
            bad.append(line)
            continue
        if net.is_loopback or any(net.subnet_of(b) for b in blocked):
            continue
        # A plain DHCP host route may use the same gateway and device as a main-table default.
        # The mirror's destination deny prefixes still apply to every connection.
        if (not local and net.prefixlen == 32 and route_field(w, "proto") == "dhcp"
                and plain_next_hop(w) in gateways):
            continue
        bad.append(line)
    for line in bad:
        print("route not covered by the mirror filter:", line, file=sys.stderr)
    sys.exit(1 if bad else 0)


def recover(jobs):
    for job_id in sorted(os.listdir(jobs)):
        path = os.path.join(jobs, job_id, "status.json")
        try:
            with open(path) as f:
                old = json.load(f)
        except (OSError, ValueError):
            continue
        if old.get("state") in ("accepted", "waiting", "preparing", "running", "packaging"):
            for name in ("result.tar.partial", "result.tar"):
                try:
                    os.unlink(os.path.join(jobs, job_id, name))
                except FileNotFoundError:
                    pass
            steps = ",".join(f"{s['tool']}:{s['exit']}:{s['seconds']}" for s in old.get("steps", []))
            status(path, job_id, "failed", "interrupted: the dispatcher stopped during the job",
                   old.get("commit") or "", steps, "")


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "take":
        take(sys.argv[2], sys.argv[3], int(sys.argv[4]))
    elif len(sys.argv) == 5 and sys.argv[1] == "validate":
        with open(sys.argv[4]) as f:
            validate(sys.argv[2], sys.argv[3], json.load(f))
    elif len(sys.argv) == 3 and sys.argv[1] == "routes":
        routes(sys.argv[2])
    elif len(sys.argv) == 3 and sys.argv[1] == "recover":
        recover(sys.argv[2])
    elif len(sys.argv) == 9 and sys.argv[1] == "status":
        status(*sys.argv[2:])
    else:
        die(2, __doc__)
