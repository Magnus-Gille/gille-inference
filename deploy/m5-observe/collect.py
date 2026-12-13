#!/usr/bin/python3 -I
"""Read-only M5 host observer (INFER-594). Runbook: docs/m5-observe.md.

Run by the root-owned m5-observe.service once a minute. It writes a sanitized snapshot of the host:
processes that matter (memory hogs, model servers, GPU users, listeners) with their systemd unit
and origin, listening sockets, memory/swap/PSI, GPU memory, kernel OOM kills, login sessions,
tmux servers and cron entries, plus alerts for anything running outside the supervised units.

It never writes outside the output directory, never signals a process and never reads a process
environment. Command lines are never stored: only the program name, an allowlist of diagnostic
flags for known model servers (summarize_argv) and a count of secret-looking values; cron commands
are reduced to their program name. The snapshot is meant to be readable by claude-op and the
gateway, so nothing in it may be a secret.

Usage:  collect.py                   collect once and write the output files
        collect.py --show            print the last snapshot as a short text report
Test-only overrides: --root PREFIX relocates /proc, /sys, /etc, /var and /home reads,
--out DIR the output directory, --now EPOCH the clock.
"""

import argparse
import fnmatch
import json
import os
import re
import subprocess
import sys
import time

SCHEMA = "m5-observe/v1"
DEFAULT_POLICY = {
    # Processes in these systemd units (fnmatch on the unit name from the cgroup) are supervised.
    "supervised_units": [
        "llama-swap.service", "home-gateway.service", "claude-rc*.service", "cloudflared.service",
        "tailscaled.service", "m5-observe.service",
    ],
    # Any process at or above this RSS is reported; outside supervised units it raises an alert.
    "heavy_rss_mib": 1024,
    # These programs are always reported; outside supervised units they alert at watched_rss_mib.
    "watched_comms": [
        "llama-server", "llama-swap", "llama-cli", "llama-bench", "ollama", "vllm", "gufo",
        "whisper-server", "python", "python3", "node", "claude", "codex", "gemini",
    ],
    "watched_rss_mib": 256,
    "mem_available_min_gib": 16,
    "swap_used_max_pct": 50,
    "oom_window_hours": 24,
    "history_lines": 2880,
}
SENSITIVE_FLAG = re.compile(
    r"^--?(api[-_]?key|key|token|access[-_]?token|auth|authorization|password|passwd|pass|secret|"
    r"client[-_]?secret|hf[-_]?token|bearer|header|cookie)$|^-H$", re.I)
SENSITIVE_NAME = re.compile(r"(KEY|TOKEN|SECRET|PASSW|PASSWD|AUTH|BEARER|COOKIE|CREDENTIAL)", re.I)
SECRET_SHAPES = [
    re.compile(p) for p in (
        r"^(sk|pk|rk)-[A-Za-z0-9_-]{16,}", r"^hf_[A-Za-z0-9]{20,}", r"^gh[pousr]_[A-Za-z0-9]{20,}",
        r"^github_pat_[A-Za-z0-9_]{20,}", r"^xox[abposr]-[A-Za-z0-9-]{10,}", r"^AKIA[0-9A-Z]{16}$",
        r"^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", r"^gi[a-z]*_[A-Za-z0-9_-]{16,}",
        # Long opaque tokens: 32+ chars of hex or base64url with both letters and digits.
        r"^(?=[A-Za-z0-9_+/=-]*[0-9])(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{32,}$",
    )
]
URL_USERINFO = re.compile(r"([a-z][a-z0-9+.-]*://)[^/@\s]*@", re.I)
URL_SECRET_PARAM = re.compile(r"([?&](?:[a-z_]*key|[a-z_]*token|secret|password|auth|sig)=)[^&\s]*", re.I)
BEARER = re.compile(r"(bearer|basic|token)\s+\S+", re.I)
R = "[REDACTED]"
MAX_TOKENS = 48
MAX_TOKEN_CHARS = 160


class Ctx:
    def __init__(self, root, out, now):
        self.root, self.out, self.now = root, out, now

    def p(self, path):
        return self.root + path


def read(path, limit=1 << 20):
    try:
        with open(path, "rb") as f:
            return f.read(limit).decode("utf-8", "replace")
    except OSError:
        return None


# ---------------------------------------------------------------- redaction


def _looks_secret(tok):
    return any(rx.search(tok) for rx in SECRET_SHAPES)


def redact_token(tok):
    """Redact one argv token that is not itself the value of a sensitive flag. Returns (text, hit)."""
    hit = False
    m = re.match(r"^(--?[A-Za-z0-9_.-]+)=(.*)$", tok, re.S)
    if m:
        if SENSITIVE_FLAG.match(m.group(1)) or SENSITIVE_NAME.search(m.group(1)):
            return m.group(1) + "=" + R, True
        inner, h = redact_token(m.group(2))
        return m.group(1) + "=" + inner, h
    m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", tok, re.S)
    if m and (SENSITIVE_NAME.search(m.group(1))):
        return m.group(1) + "=" + R, True
    new = URL_USERINFO.sub(lambda x: x.group(1) + R + "@", tok)
    new = URL_SECRET_PARAM.sub(lambda x: x.group(1) + R, new)
    new = BEARER.sub(lambda x: x.group(1) + " " + R, new)
    if new != tok:
        hit = True
    if _looks_secret(new) and "/" not in new.strip("/"):
        return R, True
    # A token with an embedded secret-shaped word (e.g. "Authorization:sk-...").
    parts = re.split(r"([\s:,;])", new)
    if any(_looks_secret(x) for x in parts if x and "/" not in x):
        new = "".join(R if (x and "/" not in x and _looks_secret(x)) else x for x in parts)
        hit = True
    return new, hit


def redact_argv(argv):
    """Return (redacted argv, number of redactions). Values are never kept, only the shape."""
    out, hits, take_next = [], 0, False
    for tok in argv[:MAX_TOKENS]:
        if take_next:
            out.append(R)
            hits += 1
            take_next = False
            continue
        if SENSITIVE_FLAG.match(tok):
            out.append(tok)
            take_next = True
            continue
        new, hit = redact_token(tok)
        hits += hit
        if len(new) > MAX_TOKEN_CHARS:
            new = new[:MAX_TOKEN_CHARS] + "…"
        out.append(new)
    if len(argv) > MAX_TOKENS:
        out.append("…(+%d)" % (len(argv) - MAX_TOKENS))
    # A trailing sensitive flag had its value beyond the cut: nothing kept, still counted.
    return out, hits


# Diagnostic flags kept per program (value kept, path values reduced to their base name).
# Everything else in a command line is free-form (prompts, URLs, credentials) and is dropped.
ARG_ALLOW = {
    "llama-server": {"-m": "path", "--model": "path", "--host": "word", "--port": "int", "-ngl": "int",
                     "--n-gpu-layers": "int", "--gpu-layers": "int", "-c": "int", "--ctx-size": "int",
                     "-t": "int", "--threads": "int", "-np": "int", "--parallel": "int", "--alias": "word",
                     "-a": "word", "--device": "word", "-dev": "word"},
    "tmux": {"-L": "word", "-S": "path"},
}
for _alias in ("llama-cli", "llama-bench", "llama-swap", "gufo", "whisper-server"):
    ARG_ALLOW[_alias] = ARG_ALLOW["llama-server"]
SCRIPT_RUNNERS = re.compile(r"^(node|deno|bun|tsx|python[0-9.]*|perl|ruby|bash|sh)$")
SAFE_WORD = re.compile(r"^[A-Za-z0-9._:@/+-]{1,80}$")


def summarize_argv(comm, argv):
    """Allowlisted, content-free view of a command line: program, known flags, script, argc."""
    prog = os.path.basename(argv[0]) if argv else comm
    key = prog if prog in ARG_ALLOW else (comm if comm in ARG_ALLOW else None)
    if key is None and comm.startswith("tmux"):
        key = "tmux"
    flags = {}
    if key:
        allow = ARG_ALLOW[key]
        for i, a in enumerate(argv[1:], 1):
            name, _, inline = a.partition("=")
            kind = allow.get(name)
            if not kind:
                continue
            val = inline if inline else (argv[i + 1] if i + 1 < len(argv) else "")
            if kind == "int":
                if re.match(r"^-?\d{1,7}$", val):
                    flags[name] = int(val)
            elif kind == "path":
                b = os.path.basename(val)
                if SAFE_WORD.match(b):
                    flags[name] = b
            elif SAFE_WORD.match(val):
                flags[name] = val
    script = None
    if SCRIPT_RUNNERS.match(prog) and len(argv) > 1:
        # Only a script path right after the interpreter; inline code (-c, -e) stays opaque.
        nxt = argv[1]
        if not nxt.startswith("-") and re.search(r"\.(py|js|mjs|cjs|ts|sh|pl|rb)$", nxt):
            b = os.path.basename(nxt)
            if SAFE_WORD.match(b):
                script = b
    return {"program": prog if SAFE_WORD.match(prog) else "?", "flags": flags, "script": script, "argc": len(argv)}


# ---------------------------------------------------------------- processes


def unit_of(cgroup_path):
    """Innermost systemd unit (service or scope) in a cgroup v2 path, and the slice chain."""
    parts = [x for x in cgroup_path.split("/") if x]
    unit = None
    for x in parts:
        if x.endswith(".service") or x.endswith(".scope"):
            unit = x
    return unit, parts


def origin_of(parts, unit):
    path = "/".join(parts)
    if not parts:
        return "kernel-or-root"
    if parts[0] in ("system.slice", "init.scope"):
        return "system-unit"
    if parts[0] == "user.slice":
        if unit and re.match(r"^session-[A-Za-z0-9]+\.scope$", unit):
            return "login-session"  # ssh or console login, see sessions
        if "tmux-spawn-" in path or (unit and unit.startswith("tmux-spawn-")):
            return "tmux"
        if "user@" in path:
            return "user-manager"
        return "user-slice"
    if parts[0] == "machine.slice":
        return "container"
    return "other"


def proc_list(ctx):
    base = ctx.p("/proc")
    try:
        names = os.listdir(base)
    except OSError:
        return []
    return sorted(int(n) for n in names if n.isdigit())


def proc_info(ctx, pid, clk_tck, boot_time, page_kib, uid_names):
    d = ctx.p("/proc/%d" % pid)
    status = read(d + "/status")
    if status is None:
        return None
    fields = {}
    for line in status.splitlines():
        k, _, v = line.partition(":")
        fields[k] = v.strip()
    comm = (read(d + "/comm") or fields.get("Name", "?")).strip()
    if fields.get("Kthread") == "1" or "VmRSS" not in fields:
        return None  # kernel threads and zombies have no memory to report
    uid = int(fields.get("Uid", "0").split()[0])
    rss_kib = int(fields.get("VmRSS", "0 kB").split()[0])
    swap_kib = int(fields.get("VmSwap", "0 kB").split()[0])
    cg = (read(d + "/cgroup") or "").strip().splitlines()
    cgpath = ""
    for line in cg:
        if line.startswith("0::"):
            cgpath = line[3:]
    unit, parts = unit_of(cgpath)
    stat = read(d + "/stat") or ""
    start = None
    rp = stat.rfind(")")
    if rp > 0:
        rest = stat[rp + 2:].split()
        if len(rest) > 19:
            start = int(boot_time + int(rest[19]) / clk_tck)
    raw = read(d + "/cmdline") or ""
    argv = [a for a in raw.split("\0") if a != ""] if raw else []
    try:
        exe = os.readlink(d + "/exe")
    except OSError:
        exe = None
    oom_adj = (read(d + "/oom_score_adj") or "").strip()
    return {
        "pid": pid,
        "ppid": int(fields.get("PPid", "0")),
        "uid": uid,
        "user": uid_names.get(uid, str(uid)),
        "comm": comm,
        "exe": exe,
        "argv_raw": argv,
        "rss_mib": round(rss_kib / 1024, 1),
        "swap_mib": round(swap_kib / 1024, 1),
        "threads": int(fields.get("Threads", "1")),
        "start": start,
        "cgroup": cgpath,
        "unit": unit,
        "origin": origin_of(parts, unit),
        "oom_score_adj": int(oom_adj) if re.match(r"^-?\d+$", oom_adj) else None,
    }


def fd_scan(ctx, pid):
    """Socket inodes and DRM render clients of one process (needs CAP_SYS_PTRACE for others)."""
    d = ctx.p("/proc/%d" % pid)
    socks, gtt, vram, clients, gpu = set(), 0, 0, set(), False
    try:
        fds = os.listdir(d + "/fd")
    except OSError:
        return socks, None
    for fd in fds:
        try:
            target = os.readlink("%s/fd/%s" % (d, fd))
        except OSError:
            continue
        if target.startswith("socket:["):
            socks.add(int(target[8:-1]))
        elif target.startswith("/dev/dri/") or target == "/dev/kfd":
            gpu = True
            info = read("%s/fdinfo/%s" % (d, fd), 65536) or ""
            kv = dict(re.findall(r"^([a-z0-9-]+):\s*(.*)$", info, re.M))
            cid = kv.get("drm-client-id")
            if cid is None or cid in clients:
                continue
            clients.add(cid)
            gtt += _kib(kv.get("drm-memory-gtt") or kv.get("drm-resident-gtt"))
            vram += _kib(kv.get("drm-memory-vram") or kv.get("drm-resident-vram"))
    g = {"uses_gpu": gpu, "gtt_mib": round(gtt / 1024, 1), "vram_mib": round(vram / 1024, 1)} if gpu else None
    return socks, g


def _kib(v):
    if not v:
        return 0
    m = re.match(r"^(\d+)\s*(KiB|MiB|GiB|kB)?", v)
    if not m:
        return 0
    n, u = int(m.group(1)), (m.group(2) or "KiB")
    return n * {"KiB": 1, "kB": 1, "MiB": 1024, "GiB": 1024 * 1024}[u]


# ---------------------------------------------------------------- sockets


def _ip4(h):
    b = bytes.fromhex(h)
    return ".".join(str(x) for x in b[::-1])


def _ip6(h):
    words = [h[i:i + 8] for i in range(0, 32, 8)]
    raw = b"".join(bytes.fromhex(w)[::-1] for w in words)
    groups = ["%x" % int.from_bytes(raw[i:i + 2], "big") for i in range(0, 16, 2)]
    s = ":".join(groups)
    s = re.sub(r"(^|:)0(:0)+(:|$)", "::", s, count=1)
    if s.startswith("::ffff:") and "." not in s:
        return ".".join(str(x) for x in raw[12:])
    return s


def listeners(ctx):
    out = []
    for proto, fname, state, v6 in (("tcp", "tcp", "0A", False), ("tcp", "tcp6", "0A", True),
                                    ("udp", "udp", "07", False), ("udp", "udp6", "07", True)):
        text = read(ctx.p("/proc/net/" + fname))
        if not text:
            continue
        for line in text.splitlines()[1:]:
            f = line.split()
            if len(f) < 10 or f[3] != state:
                continue
            if proto == "udp" and f[2].split(":")[1] != "0000":
                continue  # connected UDP socket, not a bound service
            addr, port = f[1].split(":")
            out.append({"proto": proto + ("6" if v6 else ""),
                        "addr": _ip6(addr) if v6 else _ip4(addr),
                        "port": int(port, 16), "uid": int(f[7]), "inode": int(f[9])})
    return out


def scope_of_addr(addr):
    if addr.startswith("127.") or addr == "::1":
        return "loopback"
    if addr in ("0.0.0.0", "::"):
        return "all"
    if re.match(r"^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.", addr) or addr.lower().startswith("fd7a:115c:a1e0"):
        return "tailnet"
    return "lan-or-other"


# ---------------------------------------------------------------- host


def meminfo(ctx):
    m = {}
    for line in (read(ctx.p("/proc/meminfo")) or "").splitlines():
        k, _, v = line.partition(":")
        if v.strip():
            m[k] = int(v.split()[0])
    gib = lambda k: round(m.get(k, 0) / 1048576, 1)
    swap_total, swap_free = m.get("SwapTotal", 0), m.get("SwapFree", 0)
    return {
        "total_gib": gib("MemTotal"), "available_gib": gib("MemAvailable"), "free_gib": gib("MemFree"),
        "shmem_gib": gib("Shmem"), "swap_total_gib": gib("SwapTotal"),
        "swap_used_gib": round((swap_total - swap_free) / 1048576, 1),
        "swap_used_pct": round(100 * (swap_total - swap_free) / swap_total, 1) if swap_total else 0.0,
    }


def psi(ctx, what):
    text = read(ctx.p("/proc/pressure/" + what))
    if not text:
        return None
    res = {}
    for line in text.splitlines():
        kind, *kv = line.split()
        res[kind] = {k: float(v) for k, v in (x.split("=") for x in kv) if k in ("avg10", "avg60", "avg300")}
    return res


def gpus(ctx):
    res = []
    base = ctx.p("/sys/class/drm")
    try:
        cards = sorted(x for x in os.listdir(base) if re.match(r"^card\d+$", x))
    except OSError:
        return res
    for c in cards:
        dev = "%s/%s/device" % (base, c)
        vals = {}
        for k in ("mem_info_vram_used", "mem_info_vram_total", "mem_info_gtt_used", "mem_info_gtt_total",
                  "gpu_busy_percent"):
            v = (read(dev + "/" + k) or "").strip()
            if v.isdigit():
                vals[k] = int(v)
        if not vals:
            continue
        g = lambda k: round(vals[k] / 2 ** 30, 1) if k in vals else None
        res.append({"card": c, "vram_used_gib": g("mem_info_vram_used"), "vram_total_gib": g("mem_info_vram_total"),
                    "gtt_used_gib": g("mem_info_gtt_used"), "gtt_total_gib": g("mem_info_gtt_total"),
                    "busy_pct": vals.get("gpu_busy_percent")})
    return res


def run(ctx, cmd, timeout=10, empty_ok=False):
    # Fixed PATH; with the test-only --root, stubs in ROOT/stub-bin come first.
    path = "/usr/bin:/bin:/usr/sbin:/sbin"
    if ctx.root:
        path = ctx.root + "/stub-bin:" + path
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           env={"PATH": path, "LANG": "C", "SYSTEMD_COLORS": "0"})
        if r.returncode == 0:
            return r.stdout
        # journalctl --grep exits 1 with no output and no error when nothing matched.
        if empty_ok and r.returncode == 1 and not r.stdout.strip() and not r.stderr.strip():
            return ""
        return None
    except (OSError, subprocess.TimeoutExpired):
        return None


OOM_KILLED = re.compile(
    r"(?:Memory cgroup out of memory|Out of memory): Killed process (\d+) \(([^)]*)\) total-vm:(\d+)kB, anon-rss:(\d+)kB, file-rss:(\d+)kB, "
    r"shmem-rss:(\d+)kB, UID:(\d+).*?oom_score_adj:(-?\d+)")
OOM_KILL = re.compile(r"oom-kill:(\S+)")


def oom_events(ctx, hours):
    # _TRANSPORT=kernel without -k: -k implies the current boot, which hides a kill before a reboot.
    text = run(ctx, ["journalctl", "_TRANSPORT=kernel", "-q", "--no-pager", "-o", "short-iso", "--since",
                     "-%dh" % hours, "--grep", "Killed process|oom-kill:"], timeout=20, empty_ok=True)
    if text is None:
        return None
    events, pending = [], {}
    for line in text.splitlines():
        ts = line.split(" ", 1)[0]
        m = OOM_KILL.search(line)
        if m:
            kv = dict(x.split("=", 1) for x in m.group(1).split(",") if "=" in x)
            pending[kv.get("pid")] = {"cgroup": kv.get("task_memcg"), "constraint": kv.get("constraint")}
            continue
        m = OOM_KILLED.search(line)
        if m:
            pid = m.group(1)
            e = {"time": ts, "pid": int(pid), "comm": m.group(2), "uid": int(m.group(7)),
                 "anon_rss_mib": round(int(m.group(4)) / 1024), "oom_score_adj": int(m.group(8))}
            e.update(pending.pop(pid, {}))
            if e.get("cgroup"):
                e["unit"] = unit_of(e["cgroup"])[0]
            events.append(e)
    return events[-20:]


def sessions(ctx):
    text = run(ctx, ["loginctl", "list-sessions", "--no-legend", "--no-pager"])
    if text is None:
        return None
    res = []
    for line in text.splitlines():
        sid = line.split()[0] if line.split() else None
        if not sid or not re.match(r"^[A-Za-z0-9]+$", sid):
            continue
        show = run(ctx, ["loginctl", "show-session", sid, "-p", "Name", "-p", "Remote", "-p", "RemoteHost",
                    "-p", "Service", "-p", "Type", "-p", "Class", "-p", "Leader", "-p", "Timestamp",
                    "-p", "State", "-p", "TTY"]) or ""
        kv = dict(x.split("=", 1) for x in show.splitlines() if "=" in x)
        res.append({"id": sid, "user": kv.get("Name"), "remote_host": kv.get("RemoteHost") or None,
                    "service": kv.get("Service"), "type": kv.get("Type"), "class": kv.get("Class"),
                    "tty": kv.get("TTY") or None, "state": kv.get("State"), "since": kv.get("Timestamp"),
                    "leader": int(kv["Leader"]) if kv.get("Leader", "").isdigit() else None,
                    "scope": "session-%s.scope" % sid})
    return res


def crontabs(ctx, uid_names):
    res = []
    spool = ctx.p("/var/spool/cron/crontabs")
    try:
        names = sorted(os.listdir(spool))
    except OSError:
        names = []
    for user in names:
        text = read(spool + "/" + user) or ""
        for line in text.splitlines():
            s = line.strip()
            if not s or (s.startswith("#") and not s.startswith("#PAUSED")):
                continue
            paused = s.startswith("#PAUSED")
            if paused:
                s = re.sub(r"^#PAUSED\S*\s*", "", s)
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*\s*=", s):
                continue  # environment assignment: never stored, may carry a secret
            f = s.split()
            if f and f[0].startswith("@"):
                sched, cmd = f[0], f[1:]
            else:
                sched, cmd = " ".join(f[:5]), f[5:]
            prog = cron_program(" ".join(cmd))
            res.append({"user": user, "schedule": sched, "program": prog, "paused": paused})
    etc = []
    try:
        etc = sorted(x for x in os.listdir(ctx.p("/etc/cron.d")) if not x.startswith("."))
    except OSError:
        pass
    return {"user_entries": res, "etc_cron_d": etc}


WRAPPERS = {"nice", "ionice", "timeout", "flock", "env", "nohup", "setsid", "chronic", "systemd-cat", "sudo"}
INTERPRETERS = re.compile(r"^(bash|sh|zsh|dash|node|deno|bun|npx|tsx|python[0-9.]*|perl|ruby)$")


def cron_program(command):
    """Program a cron command runs, by base name only (arguments may carry secrets). An
    interpreter with inline code (-c, -e, ...) is reported as the interpreter alone."""
    for seg in re.split(r"&&|\|\||;|\|", command):
        toks = [t.strip("'\"") for t in seg.split()]
        if not toks or toks[0] == "cd":
            continue
        i = 0
        while i < len(toks):
            tok, base = toks[i], os.path.basename(toks[i])
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tok) or tok.startswith("-") or tok.isdigit():
                i += 1
                continue
            if base in WRAPPERS:
                i += 1
                if base == "flock":  # flock [options] <lock path> <command>
                    while i < len(toks) and toks[i].startswith("-"):
                        i += 1
                    i += 1
                continue
            if INTERPRETERS.match(base):
                nxt = toks[i + 1] if i + 1 < len(toks) else ""
                if nxt and not nxt.startswith("-") and SAFE_WORD.match(os.path.basename(nxt)):
                    return os.path.basename(nxt)
                return base
            return base if SAFE_WORD.match(base) else "?"
        return None
    return None


def user_units(ctx):
    """Enabled user-manager timers/services per home (names only)."""
    res = []
    try:
        homes = sorted(os.listdir(ctx.p("/home")))
    except OSError:
        return res
    for h in homes:
        base = ctx.p("/home/%s/.config/systemd/user" % h)
        try:
            wants = [x for x in os.listdir(base) if x.endswith(".wants")]
        except OSError:
            continue
        for w in sorted(wants):
            try:
                for u in sorted(os.listdir(base + "/" + w)):
                    res.append({"home": h, "target": w[:-6], "unit": u})
            except OSError:
                pass
    return res


def uid_map(ctx):
    m = {}
    for line in (read(ctx.p("/etc/passwd")) or "").splitlines():
        f = line.split(":")
        if len(f) > 2 and f[2].isdigit():
            m[int(f[2])] = f[0]
    return m


def boot_time(ctx):
    for line in (read(ctx.p("/proc/stat")) or "").splitlines():
        if line.startswith("btime "):
            return int(line.split()[1])
    return 0


# ---------------------------------------------------------------- policy and alerts


POLICY_BOUNDS = {"heavy_rss_mib": (64, 1 << 20), "watched_rss_mib": (16, 1 << 20),
                 "mem_available_min_gib": (0, 4096), "swap_used_max_pct": (0, 100),
                 "oom_window_hours": (1, 24 * 30), "history_lines": (10, 100000)}


def load_policy(ctx):
    """Defaults, overridden key by key by valid entries of policy.json; invalid entries are reported."""
    pol = dict(DEFAULT_POLICY)
    text = read(ctx.p("/etc/m5-observe/policy.json"))
    if not text:
        return pol
    try:
        given = json.loads(text)
    except ValueError:
        pol["_policy_error"] = "policy.json is not valid JSON; defaults used"
        return pol
    if not isinstance(given, dict):
        pol["_policy_error"] = "policy.json is not an object; defaults used"
        return pol
    bad = []
    for k, v in given.items():
        if k in POLICY_BOUNDS:
            lo, hi = POLICY_BOUNDS[k]
            if type(v) in (int, float) and lo <= v <= hi:
                pol[k] = int(v) if k == "history_lines" else v
                continue
        elif k in ("supervised_units", "watched_comms"):
            if isinstance(v, list) and all(isinstance(x, str) and 0 < len(x) <= 64 for x in v):
                pol[k] = v
                continue
        bad.append(k)
    if bad:
        pol["_policy_error"] = "policy.json: invalid or unknown keys ignored: " + ", ".join(sorted(bad)[:10])
    return pol


def supervised(cgroup, unit, pol):
    """Supervised only as a system unit: a user manager can run a unit with the same name."""
    parts = [x for x in cgroup.split("/") if x]
    return (bool(unit) and len(parts) >= 2 and parts[0] == "system.slice" and parts[1] == unit
            and any(fnmatch.fnmatchcase(unit, pat) for pat in pol["supervised_units"]))


def collect(ctx):
    pol = load_policy(ctx)
    uids = uid_map(ctx)
    clk = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
    bt = boot_time(ctx)
    inode_owner = {}
    procs = []
    watched = set(pol["watched_comms"])
    all_procs = []
    for pid in proc_list(ctx):
        info = proc_info(ctx, pid, clk, bt, 4, uids)
        if info is None:
            continue
        socks, gpu = fd_scan(ctx, pid)
        for s in socks:
            inode_owner.setdefault(s, pid)
        info["gpu"] = gpu
        raw_argv = info.pop("argv_raw")
        info["cmd"] = summarize_argv(info["comm"], raw_argv)
        info["argv_secrets"] = redact_argv(raw_argv)[1]  # count only; the values are never kept
        info["supervised"] = supervised(info["cgroup"], info["unit"], pol)
        all_procs.append(info)
    by_pid = {p["pid"]: p for p in all_procs}

    lst = []
    for l in listeners(ctx):
        owner = by_pid.get(inode_owner.get(l["inode"]))
        entry = {"proto": l["proto"], "addr": l["addr"], "port": l["port"], "scope": scope_of_addr(l["addr"]),
                 "user": uids.get(l["uid"], str(l["uid"])),
                 "pid": owner["pid"] if owner else None, "comm": owner["comm"] if owner else None,
                 "unit": owner["unit"] if owner else None, "origin": owner["origin"] if owner else None,
                 "supervised": owner["supervised"] if owner else None}
        lst.append(entry)
        if owner:
            owner.setdefault("listens", []).append("%s %s:%d" % (l["proto"], l["addr"], l["port"]))
    lst.sort(key=lambda x: (x["port"], x["proto"], x["addr"]))

    alerts = []
    for p in all_procs:
        base = os.path.basename(p["comm"])
        is_watched = base in watched or (base.startswith("python") and "python" in watched)
        keep = (p["rss_mib"] >= pol["heavy_rss_mib"] or is_watched or p.get("listens") or p["gpu"]
                or (p["origin"] in ("login-session", "tmux") and p["rss_mib"] >= 64))
        if not keep:
            continue
        procs.append(p)
        if p["supervised"]:
            continue
        reasons = []
        if p["rss_mib"] >= pol["heavy_rss_mib"]:
            reasons.append("rss %.0f MiB" % p["rss_mib"])
        elif is_watched and p["rss_mib"] >= pol["watched_rss_mib"]:
            reasons.append("%s with rss %.0f MiB" % (base, p["rss_mib"]))
        if p["gpu"] and p["origin"] != "system-unit":
            reasons.append("uses the GPU")
        if p.get("listens") and p["origin"] not in ("system-unit", "kernel-or-root"):
            reasons.append("listens on " + ", ".join(p["listens"][:4]))
        if reasons:
            alerts.append({"key": "unsupervised:%s:%d:%s" % (base, p["pid"], p["start"]),
                           "kind": "unsupervised_process", "severity": "warning",
                           "text": "%s pid %d (user %s, %s, unit %s) %s" % (
                               base, p["pid"], p["user"], p["origin"], p["unit"], "; ".join(reasons))})
    procs.sort(key=lambda x: -x["rss_mib"])
    # A credential in argv is readable by every local user via /proc, supervised or not.
    for p in all_procs:
        if p["argv_secrets"]:
            alerts.append({"key": "argv-secret:%d:%s" % (p["pid"], p["start"]), "kind": "secret_in_argv",
                           "severity": "warning",
                           "text": "%s pid %d (user %s, unit %s) has %d secret-looking argv value(s) (not stored here; "
                                   "readable by every local user via /proc)" % (
                               p["comm"], p["pid"], p["user"], p["unit"], p["argv_secrets"])})

    for l in lst:
        if l["supervised"] is False and l["scope"] in ("all", "tailnet", "lan-or-other") \
                and l["origin"] not in ("system-unit", "kernel-or-root", None):
            alerts.append({"key": "listener:%s:%s:%d:%s" % (l["proto"], l["addr"], l["port"], l["pid"]), "kind": "exposed_listener",
                           "severity": "critical",
                           "text": "%s (pid %s, user %s, %s) listens on %s %s:%d outside supervised units" % (
                               l["comm"], l["pid"], l["user"], l["origin"], l["proto"], l["addr"], l["port"])})

    mem = meminfo(ctx)
    if mem["available_gib"] < pol["mem_available_min_gib"]:
        alerts.append({"key": "mem-low", "kind": "memory", "severity": "critical",
                       "text": "MemAvailable %.1f GiB < %s GiB" % (mem["available_gib"], pol["mem_available_min_gib"])})
    if mem["swap_used_pct"] > pol["swap_used_max_pct"]:
        alerts.append({"key": "swap-high", "kind": "memory", "severity": "warning",
                       "text": "swap %.0f %% used" % mem["swap_used_pct"]})
    ooms = oom_events(ctx, pol["oom_window_hours"])
    if ooms is None:
        # Journal unreadable: keep the OOM alerts that were active instead of clearing them.
        alerts.append({"key": "journal-unavailable", "kind": "observer", "severity": "warning",
                       "text": "kernel journal could not be read; OOM kills unknown this run"})
        for k, a in previous_alerts(ctx).items():
            if k.startswith("oom:"):
                alerts.append({"key": k, "kind": "oom_kill", "severity": "critical", "text": a.get("text", "")})
    for e in ooms or []:
        alerts.append({"key": "oom:%s:%s" % (e["time"], e["pid"]), "kind": "oom_kill", "severity": "critical",
                       "text": "kernel OOM killed %s pid %d (uid %d, unit %s, %d MiB anon) at %s" % (
                           e["comm"], e["pid"], e["uid"], e.get("unit"), e["anon_rss_mib"], e["time"])})
    if "_policy_error" in pol:
        alerts.append({"key": "policy-error", "kind": "observer", "severity": "warning", "text": pol["_policy_error"]})

    sess = sessions(ctx)
    tmux = [{"pid": p["pid"], "user": p["user"], "unit": p["unit"], "origin": p["origin"],
             "socket": p["cmd"]["flags"].get("-L") or p["cmd"]["flags"].get("-S"), "start": p["start"]}
            for p in all_procs if p["comm"].startswith("tmux")]
    # Origin of each unsupervised process: walk up to its session leader or tmux server.
    leaders = {s["scope"]: s for s in sess or []}
    for p in procs:
        if p["origin"] == "login-session" and p["unit"] in leaders:
            s = leaders[p["unit"]]
            p["session"] = {"id": s["id"], "remote_host": s["remote_host"], "service": s["service"]}

    return {
        "schema": SCHEMA,
        "host": (read(ctx.p("/proc/sys/kernel/hostname")) or "?").strip(),
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ctx.now)),
        "generated_epoch": int(ctx.now),
        "boot_time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(bt)) if bt else None,
        "loadavg": (read(ctx.p("/proc/loadavg")) or "").split()[:3],
        "memory": mem,
        "pressure": {"memory": psi(ctx, "memory"), "cpu": psi(ctx, "cpu"), "io": psi(ctx, "io")},
        "gpu": gpus(ctx),
        "alerts": alerts,
        "processes": procs,
        "listeners": lst,
        "oom_kills": ooms,
        "sessions": sess,
        "tmux_servers": tmux,
        "cron": crontabs(ctx, uids),
        "user_units": user_units(ctx),
        "policy": {k: v for k, v in pol.items() if not k.startswith("_")},
    }


# ---------------------------------------------------------------- output


def previous_alerts(ctx):
    try:
        prev = json.loads(read(ctx.out + "/alert-state.json") or "{}")
    except ValueError:
        return {}
    return prev if isinstance(prev, dict) else {}


def write_atomic(path, text):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, path)


def _cmd_text(c):
    flags = " ".join("%s %s" % (k, v) for k, v in sorted(c["flags"].items()))
    return ("%s %s%s argc=%d" % (c["program"], flags + " " if flags else "",
                                  "script=" + c["script"] if c["script"] else "", c["argc"]))[:160]


def summary_text(s):
    lines = ["M5 snapshot %s (host %s)" % (s["generated_at"], s["host"])]
    m = s["memory"]
    lines.append("memory: %.1f/%.1f GiB available, swap %.1f GiB (%.0f %%), load %s" % (
        m["available_gib"], m["total_gib"], m["swap_used_gib"], m["swap_used_pct"], " ".join(s["loadavg"])))
    for g in s["gpu"]:
        lines.append("gpu %s: gtt %s/%s GiB, vram %s/%s GiB, busy %s %%" % (
            g["card"], g["gtt_used_gib"], g["gtt_total_gib"], g["vram_used_gib"], g["vram_total_gib"], g["busy_pct"]))
    lines.append("alerts (%d):" % len(s["alerts"]))
    for a in s["alerts"]:
        lines.append("  [%s] %s" % (a["severity"], a["text"]))
    lines.append("processes (rss MiB, user, unit/origin, ports, allowlisted flags):")
    for p in s["processes"][:40]:
        lines.append("  %7.0f %-8s pid %-7d %-14s %-30s %s%s %s" % (
            p["rss_mib"], p["user"], p["pid"], p["comm"][:14],
            (p["unit"] or "-") + ("" if p["supervised"] else " !" + p["origin"]),
            "gpu " if p["gpu"] else "", ",".join(p.get("listens", [])[:3]), _cmd_text(p["cmd"])))
    lines.append("listeners:")
    for l in s["listeners"]:
        lines.append("  %-5s %s:%d %-10s %s pid %s (%s)%s" % (l["proto"], l["addr"], l["port"], l["scope"], l["comm"],
                                                             l["pid"], l["unit"], "" if l["supervised"] in (True, None) else " !"))
    if s["oom_kills"]:
        lines.append("oom kills (last %sh):" % s["policy"]["oom_window_hours"])
        for e in s["oom_kills"]:
            lines.append("  %s %s pid %d uid %d unit %s" % (e["time"], e["comm"], e["pid"], e["uid"], e.get("unit")))
    if s["sessions"]:
        lines.append("sessions:")
        for x in s["sessions"]:
            lines.append("  %s %s %s from %s since %s" % (x["id"], x["user"], x["service"], x["remote_host"], x["since"]))
    return "\n".join(lines) + "\n"


def write_outputs(ctx, snap):
    os.makedirs(ctx.out, exist_ok=True)
    pol = snap["policy"]
    write_atomic(ctx.out + "/snapshot.json", json.dumps(snap, indent=1, sort_keys=True) + "\n")
    write_atomic(ctx.out + "/snapshot.txt", summary_text(snap))
    # Alert transitions: logged once when raised and once when cleared.
    state_path = ctx.out + "/alert-state.json"
    active = previous_alerts(ctx)
    now_keys = {a["key"]: a for a in snap["alerts"]}
    events = []
    for k, a in now_keys.items():
        if k not in active:
            events.append({"time": snap["generated_at"], "event": "raised", **a})
    for k, a in active.items():
        if k not in now_keys:
            events.append({"time": snap["generated_at"], "event": "cleared", "key": k, "kind": a.get("kind"),
                           "text": a.get("text")})
    # Log first, then commit the state: an interrupted run re-emits (at least once), never loses one.
    if events:
        _append_capped(ctx.out + "/alerts.jsonl", [json.dumps(e, sort_keys=True) for e in events], 5000)
    for e in events:
        prio = 3 if e.get("severity") == "critical" else 4 if e["event"] == "raised" else 6
        print("<%d>m5-observe %s %s: %s" % (prio, e["event"], e.get("kind"), e.get("text")), flush=True)
    write_atomic(state_path, json.dumps({k: {"kind": a["kind"], "text": a["text"]} for k, a in now_keys.items()}))
    hist = {"t": snap["generated_at"], "mem_avail_gib": snap["memory"]["available_gib"],
            "swap_gib": snap["memory"]["swap_used_gib"],
            "gtt_gib": [g["gtt_used_gib"] for g in snap["gpu"]],
            "unsupervised": [[p["pid"], p["comm"], p["user"], p["rss_mib"]] for p in snap["processes"]
                             if not p["supervised"] and p["rss_mib"] >= 256][:12],
            "alerts": sorted(now_keys)[:20]}
    _append_capped(ctx.out + "/history.jsonl", [json.dumps(hist, sort_keys=True)], int(pol["history_lines"]))


def _append_capped(path, lines, cap):
    old = (read(path, 64 << 20) or "").splitlines()
    keep = (old + lines)[-cap:]
    if len(old) + len(lines) > cap * 1.1 or not old:
        write_atomic(path, "\n".join(keep) + "\n")
    else:
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o640)
        with os.fdopen(fd, "a") as f:
            f.write("\n".join(lines) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--show", action="store_true")
    ap.add_argument("--root", default="")
    ap.add_argument("--out", default="/var/lib/m5-observe")
    ap.add_argument("--now", type=float, default=None)
    a = ap.parse_args()
    ctx = Ctx(a.root.rstrip("/"), a.out.rstrip("/"), a.now if a.now is not None else time.time())
    if a.show:
        text = read(ctx.out + "/snapshot.txt")
        if text is None:
            print("no snapshot in %s" % ctx.out, file=sys.stderr)
            return 1
        sys.stdout.write(text)
        return 0
    os.umask(0o027)
    write_outputs(ctx, collect(ctx))
    return 0


if __name__ == "__main__":
    sys.exit(main())
