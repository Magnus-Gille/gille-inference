#!/usr/bin/python3 -I
"""Read-only M5 host observer (INFER-594). Runbook: docs/m5-observe.md.

Run by the root-owned m5-observe.service once a minute. It writes a sanitized snapshot of the host:
processes that matter (memory hogs, model servers, GPU users, listeners) with their systemd unit
and origin, listening sockets, memory/swap/PSI, GPU memory, kernel OOM kills, login sessions,
tmux servers and cron entries, plus alerts for anything running outside the supervised units.

It never writes outside the output directory, never signals a process and never reads a process
environment or memory; under its AppArmor profile it cannot (INFER-631, isolation_check). Command lines are never stored: only the program name, an allowlist of diagnostic
flags for known model servers (summarize_argv) and a count of secret-looking values; cron commands
are reduced to their program name. The snapshot is meant to be readable by claude-op and the
gateway, so nothing in it may be a secret.

Usage:  collect.py                   collect once and write the output files
        collect.py --show            print the last snapshot as a short text report
Test-only overrides: --root PREFIX relocates /proc, /sys, /etc, /var and /home reads,
--out DIR the output directory, --now EPOCH the clock.
"""

import argparse
import calendar
import datetime
import fnmatch
import ipaddress
import json
import math
import os
import re
import shlex
import stat
import subprocess
import sys
import time
import zoneinfo

SCHEMA = "m5-observe/v1"
DEFAULT_POLICY = {
    # Processes in these systemd units (fnmatch on the unit name from the cgroup) are supervised.
    "supervised_units": [
        "llama-swap.service", "home-gateway.service", "claude-rc*.service", "cloudflared.service",
        "tailscaled.service", "m5-observe.service", "m5-jobd.service",
    ],
    # Any process at or above this RSS is reported; outside supervised units it raises an alert.
    "heavy_rss_mib": 1024,
    # These programs are always reported; outside supervised units they alert at watched_rss_mib.
    "watched_comms": [
        "llama-server", "llama-swap", "llama-cli", "llama-bench", "ollama", "vllm", "gufo", "loom-serve",
        "whisper-server", "python", "python3", "node", "claude", "codex", "gemini",
    ],
    "watched_rss_mib": 256,
    # Outside supervised units, a model server (MODEL_SERVERS) at or above this RSS, or any
    # non-system-unit process on the GPU, is a critical alert that is pushed to the owner (INFER-616).
    "critical_model_rss_mib": 4096,
    "mem_available_min_gib": 16,
    "swap_used_max_pct": 50,
    "oom_window_hours": 24,
    "history_lines": 2880,
    # Owner-approved loopback TCP listeners of user-manager services: {"user", "unit", "ports"}, exact
    # names only. A new port, unit, user or non-loopback address still alerts (INFER-603).
    "approved_listeners": [],
    # {"unit", "rss_mib"}: a system unit whose total RSS is judged against its own budget instead of
    # heavy_rss_mib/watched_rss_mib. critical_model_rss_mib still applies.
    "unit_rss_budgets": [],
    # Owner-approved tailscale serve TCP ports read from m5-host-guard's content-blind state file
    # (/run/m5-host-guard/tailscale-serve.json, INFER-630 step 3). Funnel always alerts critical.
    "approved_tailscale_serve_ports": [],
}
SENSITIVE_FLAG = re.compile(
    r"^--?(api[-_]?key|key|token|access[-_]?token|auth|authorization|password|passwd|pass|secret|"
    r"client[-_]?secret|hf[-_]?token|bearer|header|cookie)\Z|^-H\Z", re.I)
SENSITIVE_NAME = re.compile(r"(KEY|TOKEN|SECRET|PASSW|PASSWD|AUTH|BEARER|COOKIE|CREDENTIAL)", re.I)
# Known credential prefixes, matched ANYWHERE in a name or token after a non-alphanumeric boundary
# (worker-hf_..., run_sk-..., app-ghp_....service), including this gateway's own key/token forms.
PREFIXED_SECRET = re.compile(
    r"(?<![A-Za-z])(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])"
    r"|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,})?|inv_[A-Za-z0-9_-]{32,}"
    r"|hs_[a-z]+_[A-Za-z0-9_-]{16,}|tskey-[a-z]+-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{30,})")
# Opaque tokens. A run of base64url/hex characters is a token when (a) it holds a separator-free
# stretch of 24+ characters with letters and digits (hyphenated model names never do: their longest
# part is a few characters), or (b) any window of at most four '-'/'_'-separated parts is 32+
# characters with letters, digits and a 12+ character stretch (a token with its own separators,
# whatever words precede it).
OPAQUE_RUN = re.compile(r"[A-Za-z0-9_+=-]{24,}")
ALNUM_STRETCH = re.compile(r"[A-Za-z0-9+=]{12,}")
LONG_STRETCH = re.compile(r"[A-Za-z0-9+=]{24,}")


def _mixed(t):
    return re.search(r"[0-9]", t) is not None and re.search(r"[A-Za-z]", t) is not None


def _token_like(t):
    """Random-looking: several digits and letters, or mixed case with digits. Words with a version
    digit (embeddinggemma2, multimodal) are not."""
    digits = sum(c.isdigit() for c in t)
    letters = sum(c.isalpha() for c in t)
    mixed_case = any(c.isupper() for c in t) and any(c.islower() for c in t)
    return (digits >= 3 and letters >= 3) or (digits >= 2 and mixed_case)


def _opaque(run):
    run = run[:4096]
    if any(_token_like(m.group(0)) for m in LONG_STRETCH.finditer(run)):
        return True
    if len(run) < 32:
        return False
    parts = re.split(r"[-_]", run)
    starts, pos = [], 0
    for x in parts:
        starts.append(pos)
        pos += len(x) + 1
    for i in range(len(parts)):  # windows of up to four parts: linear in the run
        for k in range(i, min(i + 4, len(parts))):
            w = run[starts[i]:starts[k] + len(parts[k])]
            if len(w) >= 32 and _token_like(w) and any(_token_like(m.group(0)) for m in ALNUM_STRETCH.finditer(w)):
                return True
    return False


URL_SECRET_PARAM = re.compile(r"[?&](?:[a-z_]{0,32}key|[a-z_]{0,32}token|secret|password|auth|sig)=", re.I)
# An auth scheme followed by a credential-shaped value (prose such as "count token usage" is not).
BEARER = re.compile(r"(?:^|[\s:;\"'])(?:bearer|basic|token)\s+([A-Za-z0-9._+/=-]{8,})", re.I)


def _has_auth_value(tok):
    """An auth scheme followed by a value that is not a plain word ("basic authentication")."""
    for m in BEARER.finditer(tok[:MAX_SCAN_CHARS]):
        v = m.group(1).rstrip(".,")  # "basic authentication." is still prose
        if len(v) < 8:
            continue
        if not (v.isalpha() and (v.islower() or v.isupper() or v[:1].isupper() and v[1:].islower())):
            return True
    return False
SCHEME_TAIL = re.compile(r"[A-Za-z][A-Za-z0-9+.-]{0,31}$")
USERINFO_HEAD = re.compile(r"[^/@\s]{0,256}@")


def url_has_userinfo(tok):
    """scheme://user@host, checked only around each '://' (bounded work, linear in the token)."""
    start = 0
    for _ in range(16):
        i = tok.find("://", start)
        if i < 0:
            return False
        if SCHEME_TAIL.search(tok[max(0, i - 32):i]) and USERINFO_HEAD.match(tok, i + 3, i + 3 + 257):
            return True
        start = i + 3
    return False


CMDLINE_LIMIT = 4 << 20  # above the kernel's usual 2 MiB argv cap on this host


class Ctx:
    def __init__(self, root, out, now):
        self.root, self.out, self.now = root, out, now

    def p(self, path):
        return self.root + path


def read_regular(path, limit=1 << 16, dir_fd=None):
    """Like read(), for files other accounts write: no link, pipe or device."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return None
    try:
        return os.read(fd, limit).decode("utf-8", "replace") if stat.S_ISREG(os.fstat(fd).st_mode) else None
    except OSError:
        return None
    finally:
        os.close(fd)


def read(path, limit=1 << 20):
    try:
        with open(path, "rb") as f:
            return f.read(limit).decode("utf-8", "replace")
    except OSError:
        return None


# ---------------------------------------------------------------- redaction


def label(text, limit=32, path=False):
    """A process, unit or cgroup name as a vetted label: names are user-controlled (any bytes,
    newlines). path=True keeps '/' separators (cgroup paths). Systemd's \\xNN escapes are decoded
    first, so an escaped '-' cannot hide a credential prefix."""
    # A decoded '/' would split a cgroup component: it becomes '?' instead.
    raw = re.sub(r"\\x([0-9a-fA-F]{2})", lambda m: "?" if m.group(1) in ("2f", "2F") else chr(int(m.group(1), 16)),
                 (text or "")[:4096])
    out = re.sub(r"[^A-Za-z0-9._@:+/\\-]" if path else r"[^A-Za-z0-9._@:+-]", "?", raw)
    # A credential anywhere in a name is replaced, not published. Both passes are linear.
    out = PREFIXED_SECRET.sub("REDACTED", out)
    out = OPAQUE_RUN.sub(lambda m: "REDACTED" if _opaque(m.group(0)) else m.group(0), out)
    return out[:limit] or "?"


TMUX_SERVER_COMM = "tmux:?server"  # label() of the kernel comm "tmux: server"


def _looks_secret(tok):
    tok = tok[:MAX_SCAN_CHARS]
    return PREFIXED_SECRET.search(tok) is not None or any(_opaque(m.group(0)) for m in OPAQUE_RUN.finditer(tok))


MAX_SCAN_TOKENS = 8192
MAX_SCAN_CHARS = 4096  # per token: a secret is short; a longer token is checked on its first 4 KiB
MAX_NESTING = 8


# A git SHA or sha256 (container id, image digest, content-addressed directory) as a whole path
# component or word, with at most a known id prefix and short extensions.
DIGEST_PIECE = re.compile(r"(?:(?:sha256|sha1|libpod|libpod-conmon|docker|cri-containerd)-)?"
                          r"(?:[0-9a-f]{40}|[0-9a-f]{64})(?:\.[A-Za-z0-9_-]{1,16}){0,2}\Z")
# Keys can be 40/64 hex characters too, so a digest is an identifier only in one of these forms:
# after no option at all or one of these; as a component of an absolute local path; after "sha256:".
DIGEST_OPTS = {"-id", "--id", "-c", "--cid", "-u", "--cuuid", "--exit-command-arg", "--commit", "--sha",
               "--sha256", "--digest", "--rev", "--revision", "--ref", "--detach", "--"}
SHELL_PUNCT = "'\"();&|"
DIGEST_ALGO = re.compile(r"(?:^|@)sha(?:256|1)\Z")
REMOTE_URL = re.compile(r"(?<![A-Za-z0-9+.-])(?!(?:file|unix)://)[A-Za-z][A-Za-z0-9+.-]{0,31}://", re.I)
# Broader than SENSITIVE_NAME (--passphrase, requirepass, AUTH <password>): it only withholds the exemption.
CREDENTIAL_WORD = re.compile(r"KEY|TOKEN|SECRET|PASS|PWD|AUTH|BEARER|COOKIE|CRED", re.I)


def _digests_only(tok, prev):
    """Whether everything secret-looking in tok is a digest used as an identifier. A token with
    spaces (sh -c '…') is judged word by word, each with the word before it."""
    if CREDENTIAL_WORD.search(tok) or CREDENTIAL_WORD.search(prev) or REMOTE_URL.search(tok) \
            or PREFIXED_SECRET.search(tok):  # a known key form, also a short one (AKIA…)
        return False
    for word in tok.split():
        word = word.strip(SHELL_PUNCT)
        if len(word) < 24:  # shorter than any opaque run: only the context of the next word
            prev = word
            continue
        opt, value = prev, word
        if word.startswith("-") and "=" in word:
            opt, _, value = word.partition("=")
        prev = word
        if DIGEST_PIECE.match(value):
            # A name before it ("X-Session: <hex>" in a quoted header) or a continued line is not "no option".
            if opt.endswith((":", "\\")) or (opt.startswith("-") and opt not in DIGEST_OPTS):
                return False
            continue
        before = ""
        for field in re.split(r"[:,;=]", value):
            suspects = [x for x in field.split("/") if x and _looks_secret(x)]
            local_path = field.startswith("/") and not re.match(r"//[^/]", field)
            if suspects and not (all(DIGEST_PIECE.match(x) for x in suspects)
                                 and (local_path or (DIGEST_PIECE.match(field) and DIGEST_ALGO.search(before)))):
                return False
            before = field
    return True


def token_is_secret(tok, prev=""):
    """Whether one argv token (not the value of a sensitive flag) carries a secret; prev is the token
    before it. Iterative and bounded: nested `--a=--b=value` forms are unwrapped at most
    MAX_NESTING times."""
    tok = whole = tok[:MAX_SCAN_CHARS]
    for _ in range(MAX_NESTING):
        m = re.match(r"^(--?[A-Za-z0-9_.-]+)=(.*)$", tok, re.S)
        if not m:
            break
        if SENSITIVE_FLAG.match(m.group(1)) or SENSITIVE_NAME.search(m.group(1)):
            return True
        tok = m.group(2)
    m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=", tok)
    if m and SENSITIVE_NAME.search(m.group(1)):
        return True
    if url_has_userinfo(tok):
        return True
    if ("?" in tok or "&" in tok) and URL_SECRET_PARAM.search(tok):
        return True
    if _has_auth_value(tok):
        return True
    suspects = [x for x in re.split(r"[\s:,;=/]", tok) if x and _looks_secret(x)]
    if not suspects:
        return False
    if not all(DIGEST_PIECE.match(x.strip(SHELL_PUNCT)) for x in suspects):
        return True  # anything that is not a digest always counts; only then does context matter
    return not _digests_only(whole, prev[:MAX_SCAN_CHARS])


# `dockerd -H fd://` and `docker -H unix:///run/docker.sock`: -H is a daemon address there, and an
# HTTP header never has this form.
DAEMON_ADDRESS = re.compile(r"(?:(?:fd|unix)://[A-Za-z0-9._/-]{0,108}|tcp://[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?)\Z")


def count_argv_secrets(argv, truncated=False):
    """(number of secret-looking values, scan complete). Values are never returned or stored."""
    hits, take_next, prev = 0, False, ""
    clipped = any(len(t) > MAX_SCAN_CHARS for t in argv[:MAX_SCAN_TOKENS])
    for tok in argv[:MAX_SCAN_TOKENS]:
        if take_next:
            hits += 0 if prev == "-H" and DAEMON_ADDRESS.match(tok) and not token_is_secret(tok) else 1
            take_next = False
        elif SENSITIVE_FLAG.match(tok):
            take_next = True
        elif token_is_secret(tok, prev):
            hits += 1
        prev = tok
    complete = not truncated and not clipped and len(argv) <= MAX_SCAN_TOKENS and not take_next
    return hits + (1 if take_next else 0), complete


# Diagnostic flags kept per program, by type. Only typed values survive: integers, IP address
# literals and a model file base name ending in .gguf. Everything else in a command line
# (prompts, URLs, aliases, credentials) is dropped, and so is any value the secret scan flags.
ARG_ALLOW = {
    "llama-server": {"-m": "model", "--model": "model", "--host": "ip", "--port": "int", "-ngl": "int",
                     "--n-gpu-layers": "int", "--gpu-layers": "int", "-c": "int", "--ctx-size": "int",
                     "-t": "int", "--threads": "int", "-np": "int", "--parallel": "int"},
    "tmux": {"-L": "socket"},
}
for _alias in ("llama-cli", "llama-bench", "gufo", "whisper-server"):
    ARG_ALLOW[_alias] = ARG_ALLOW["llama-server"]
# Options of the llama.cpp family whose operand is free text or a credential: consumed unread,
# so the operand can never be taken for an allowlisted flag.
OPAQUE_OPTS = {"-p", "--prompt", "-sys", "--system-prompt", "-f", "--file", "--api-key", "--api-key-file",
               "-a", "--alias", "--chat-template", "--chat-template-file", "--grammar", "--grammar-file",
               "-j", "--json-schema", "--hf-token", "-hft", "-hf", "--hf-repo", "-hff", "--hf-file",
               "--lora", "--ssl-key-file", "--ssl-cert-file", "--path", "--api-prefix", "-mu", "--model-url"}
# Options of the llama.cpp family that take no operand: the next token is read as a flag again.
NO_OPERAND_OPTS = {"--embedding", "--embeddings", "--reranking", "--rerank", "--metrics", "--slots",
                   "--props", "--jinja", "--no-jinja", "-cb", "--cont-batching", "-nocb", "--no-cont-batching",
                   "--no-mmap", "--mlock", "--no-warmup", "--no-webui", "--verbose", "-v", "--log-disable",
                   "--check-tensors", "--no-kv-offload", "-nkvo", "--pooling-mean"}
SCRIPT_RUNNERS = re.compile(r"^(node|deno|bun|tsx|python[0-9.]*|perl|ruby|bash|sh)\Z")
SAFE_WORD = re.compile(r"^[A-Za-z0-9._+-]{1,80}\Z")
MODEL_FILE = re.compile(r"^[A-Za-z0-9._+-]{1,120}\.gguf\Z")
SOCKET_NAME = re.compile(r"^[a-z0-9_-]{1,32}\Z")


def safe_name(b):
    """A base name that may be published: plain characters, and no credential anywhere in it
    (also after a prefix such as worker-<token>.js)."""
    return SAFE_WORD.fullmatch(b) is not None and not token_is_secret(b) and not _looks_secret(b)


def _typed(kind, val):
    if token_is_secret(val):
        return None
    if kind == "int":
        return int(val) if re.match(r"^-?\d{1,7}$", val) else None
    if kind == "ip":
        if "%" in val:
            return None  # scoped IPv6 carries free text in the zone
        try:
            return str(ipaddress.ip_address(val))
        except ValueError:
            return None
    if kind == "model":
        b = os.path.basename(val)
        return b if MODEL_FILE.fullmatch(b) and not _looks_secret(b) else None
    if kind == "socket":
        return val if SOCKET_NAME.fullmatch(val) and safe_name(val) else None
    return None


def summarize_argv(comm, argv):
    """Typed, content-free view of a command line: program, known diagnostic flags, script, argc."""
    prog = os.path.basename(argv[0]) if argv else comm
    key = prog if prog in ARG_ALLOW else (comm if comm in ARG_ALLOW else None)
    if key is None and comm.startswith("tmux"):
        key = "tmux"
    flags = {}
    if key:
        allow = ARG_ALLOW[key]
        i = 1
        prev_unknown_option = False  # the previous token was an option of unknown arity
        while i < min(len(argv), MAX_SCAN_TOKENS):
            tok = argv[i]
            if tok == "--":
                break  # child command or positional operands follow
            if not tok.startswith("-"):
                if key == "tmux":
                    break  # tmux's command (new-session, ...) starts: its arguments are not tmux's
                prev_unknown_option = False
                i += 1
                continue
            name, eq, inline = tok.partition("=")
            if key != "tmux" and (name in OPAQUE_OPTS or SENSITIVE_FLAG.match(name)):
                i += 1 if eq else 2
                prev_unknown_option = False
                continue
            kind = allow.get(name)
            if kind is None and key != "tmux" and name in NO_OPERAND_OPTS and not eq:
                prev_unknown_option = False
                i += 1
                continue
            if kind is None:
                # Unknown option: if it takes an operand, the next token is that operand.
                prev_unknown_option = not eq
                i += 1
                continue
            if eq:
                val, nxt = inline, i + 1
            elif i + 1 < len(argv):
                val, nxt = argv[i + 1], i + 2  # the value is consumed, never read as a flag
            else:
                break
            # A flag right after an option of unknown arity may be that option's operand: skip it.
            if not prev_unknown_option:
                typed = _typed(kind, val)
                if typed is not None:
                    flags[name] = typed
            prev_unknown_option = False
            i = nxt
    script = None
    if SCRIPT_RUNNERS.match(prog) and len(argv) > 1:
        # Only a script path right after the interpreter; inline code (-c, -e) stays opaque.
        nxt = argv[1]
        b = os.path.basename(nxt)
        if (not nxt.startswith("-") and re.search(r"\.(py|js|mjs|cjs|ts|sh|pl|rb)\Z", b)
                and safe_name(b)):
            script = b
    return {"program": prog if safe_name(prog) else "?",
            "flags": flags, "script": script, "argc": len(argv)}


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
    if parts[0] == "m5jobs.slice":
        return "m5-job"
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
    comm = label((read(d + "/comm") or fields.get("Name", "?")).strip())
    if fields.get("Kthread") == "1" or "VmRSS" not in fields:
        return None  # kernel threads and zombies have no memory to report
    uid = int(fields.get("Uid", "0").split()[0])
    rss_kib = int(fields.get("VmRSS", "0 kB").split()[0])
    swap_kib = int(fields.get("VmSwap", "0 kB").split()[0])
    # A file that vanished means the process exited mid-scan (an empty file is still a string):
    # skip it rather than report a dying service process as an unsupervised one.
    cg_text, stat_text, raw = read(d + "/cgroup"), read(d + "/stat"), read(d + "/cmdline", CMDLINE_LIMIT)
    if cg_text is None or stat_text is None or raw is None:
        return None
    cg = cg_text.strip().splitlines()
    cgpath = ""
    for line in cg:
        if line.startswith("0::"):
            cgpath = line[3:]
    raw_cgpath = cgpath  # for supervised() only, never stored: policy and ledger match real unit names
    cgpath = label(cgpath, 300, path=True) if cgpath else ""
    unit, parts = unit_of(cgpath)
    start = ticks = None
    rp = stat_text.rfind(")")
    if rp > 0:
        rest = stat_text[rp + 2:].split()
        if len(rest) > 19:
            ticks = int(rest[19])  # clock-independent: identifies the process within one boot
            start = int(boot_time + ticks / clk_tck)
    # Drop only the terminating NUL: empty operands (--prompt '') keep their positions.
    argv = raw[:-1].split("\0") if raw.endswith("\0") else (raw.split("\0") if raw else [])
    argv_truncated = len(raw.encode("utf-8", "replace")) >= CMDLINE_LIMIT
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
        # Only the executable's file name: the path can carry user-controlled directory names.
        "exe": label(os.path.basename(exe.removesuffix(" (deleted)")), 64) if exe else None,
        "argv_raw": argv,
        "cgroup_raw": raw_cgpath,
        "argv_truncated": argv_truncated,
        "rss_mib": round(rss_kib / 1024, 1),
        "rss_kib_raw": rss_kib,  # for the unit budgets only
        "swap_mib": round(swap_kib / 1024, 1),
        "threads": int(fields.get("Threads", "1")),
        "start": start,
        "start_ticks": ticks,
        "cgroup": cgpath,
        "unit": unit,
        "origin": origin_of(parts, unit),
        "oom_score_adj": int(oom_adj) if re.match(r"^-?\d+$", oom_adj) else None,
    }


MAX_FDS = 16384         # per process: a runaway fd count cannot stall the collector
MAX_DRM_FDINFO = 256


def fd_scan(ctx, pid):
    """Socket inodes and DRM render clients of one process (needs CAP_SYS_PTRACE for others).

    Returns (sockets, gpu, capped, denied); denied means the fd list was refused, e.g. a process
    whose own AppArmor profile does not grant "readby" to the collector (a docker-default container).
    """
    d = ctx.p("/proc/%d" % pid)
    socks, gtt, vram, clients, gpu = set(), 0, 0, set(), False
    try:
        fds = os.listdir(d + "/fd")
    except PermissionError:
        return socks, None, False, True
    except OSError:
        return socks, None, False, False
    capped = len(fds) > MAX_FDS
    drm_reads = 0
    denied = False
    for fd in fds[:MAX_FDS]:
        try:
            target = os.readlink("%s/fd/%s" % (d, fd))
        except PermissionError:
            denied = True  # the list can be readable while resolving its links is refused
            continue
        except OSError:
            continue
        if target.startswith("socket:["):
            socks.add(int(target[8:-1]))
        elif target.startswith("/dev/dri/") or target == "/dev/kfd":
            gpu = True
            if drm_reads >= MAX_DRM_FDINFO:
                capped = True
                continue  # dup'd DRM fds share one client; enough are read to count each client
            drm_reads += 1
            try:
                with open("%s/fdinfo/%s" % (d, fd), "rb") as f:
                    info = f.read(65536).decode("utf-8", "replace")
            except PermissionError:
                denied = True
                info = ""
            except OSError:
                info = ""
            kv = dict(re.findall(r"^([a-z0-9-]+):\s*(.*)$", info, re.M))
            cid = kv.get("drm-client-id")
            if cid is None or cid in clients:
                continue
            clients.add(cid)
            gtt += _kib(kv.get("drm-memory-gtt") or kv.get("drm-resident-gtt"))
            vram += _kib(kv.get("drm-memory-vram") or kv.get("drm-resident-vram"))
    g = {"uses_gpu": gpu, "gtt_mib": round(gtt / 1024, 1), "vram_mib": round(vram / 1024, 1)} if gpu else None
    return socks, g, capped, denied


# ---------------------------------------------------------------- isolation self-check (INFER-631)

COLLECTOR_PROFILE = "m5-observe-collector"
UNVERIFIED = " (unverified: fd scan refused)"
NOTIFY_ACCOUNT = "m5-notify"
MAX_ISOLATION_TARGETS = 8


def _probe_open(path):
    """Try to open a file the collector must not be able to open; never read from it."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except PermissionError:
        return "blocked"
    except (FileNotFoundError, ProcessLookupError):
        return "gone"
    except OSError:
        return "error"
    os.close(fd)
    return "open"


_BOOT_ID = {}


MAX_LISTENER_INODES = 64
ALL_NET_PROTOS = {"tcp", "tcp6", "udp", "udp6"}


def listen_protos(a):
    """Socket tables a process alert's listening part depends on (all of them for older states)."""
    v = a.get("listens")
    if isinstance(v, list):
        return {x for x in v if x in ALL_NET_PROTOS}
    return set(ALL_NET_PROTOS) if "listens on " in str(a.get("text", "")) else set()


def listener_inodes(a):
    """Socket inodes recorded behind a listener alert: a list, or the single "inode" of an earlier state.

    Empty when none were recorded or the list was cut at MAX_LISTENER_INODES ("inodes_truncated"):
    then closure is judged by the endpoint alone, as for states written before inodes were kept.
    """
    if a.get("inodes_truncated"):
        return []
    v = a.get("inodes", [a["inode"]] if "inode" in a else [])
    if not isinstance(v, list) or len(v) > MAX_LISTENER_INODES:
        return []
    return sorted({i for i in v if isinstance(i, int) and not isinstance(i, bool)})


def set_listener_inodes(a, inodes):
    inodes = sorted(set(inodes))
    a["inodes"] = inodes[:MAX_LISTENER_INODES]
    if len(inodes) > MAX_LISTENER_INODES:
        a["inodes_truncated"] = True


def proc_identity(ctx, p):
    """A process identity that survives clock steps: boot id, pid and start time in clock ticks
    (two processes can start in the same tick)."""
    if ctx.root not in _BOOT_ID:
        _BOOT_ID[ctx.root] = (read(ctx.p("/proc/sys/kernel/random/boot_id"), 128) or "").strip()[:64]
    return "%s:%s:%s" % (_BOOT_ID[ctx.root], p.get("pid"), p.get("start_ticks"))


def confinement(ctx):
    """This process's AppArmor label, e.g. "m5-observe-collector (enforce)", or None."""
    for f in ("/proc/self/attr/apparmor/current", "/proc/self/attr/current"):
        text = read(ctx.p(f), 4096)
        if text is not None and text.strip("\0\n "):
            return text.strip("\0\n ")
    return None


def is_collector_label(text):
    """True for this profile in enforce mode, alone or stacked only with "unconfined".

    Some kernels and systemd versions (seen on the M5: kernel 7.0.0-48-generic, systemd 259)
    attach AppArmorProfile= as a stack, reported as "m5-observe-collector//&unconfined (enforce)".
    A stack confines by the intersection of its members, so "unconfined" adds nothing; any other
    member, another mode ("complain", "mixed") or a missing profile is refused.
    """
    if not text or not text.endswith(" (enforce)"):
        return False
    parts = text[: -len(" (enforce)")].split("//&")
    return COLLECTOR_PROFILE in parts and all(x in (COLLECTOR_PROFILE, "unconfined") for x in parts)


def isolation_check(ctx, all_procs, fd_denied):
    """Prove, every run, that the collector cannot open other processes' memory or environment.

    Targets: pid 1 and every process of the notifier account (which holds the Ratatoskr key while
    it runs). The positive control is that the fd list of the same targets stays readable, so the
    boundary removes only memory access, not the observer's view.
    """
    aa_label = confinement(ctx)
    confined = is_collector_label(aa_label)
    targets = [1] + [p["pid"] for p in all_procs if p["user"] == NOTIFY_ACCOUNT and p["pid"] != 1]
    users = {p["pid"]: p["user"] for p in all_procs}
    probes = []
    skipped = max(0, len(targets) - MAX_ISOLATION_TARGETS)
    for pid in targets[:MAX_ISOLATION_TARGETS]:
        d = ctx.p("/proc/%d" % pid)
        # Positive control: the fd list is readable AND its links resolve (a profile can allow
        # the listing while refusing the links).
        try:
            fds = os.listdir(d + "/fd")
            fd_list = bool(fds) and all(os.readlink(d + "/fd/" + x) for x in fds[:3])
        except OSError:
            fd_list = False
        probes.append({"pid": pid, "user": users.get(pid), "mem": _probe_open(d + "/mem"),
                       "environ": _probe_open(d + "/environ"), "fd_list": fd_list})
    opened = ["%s of pid %d" % (k, x["pid"]) for x in probes for k in ("mem", "environ") if x[k] == "open"]
    # ok only when every target was refused both opens and kept a resolvable fd list, none was
    # skipped by the cap: a notifier that exited mid-run is missing evidence, not a success.
    ok = (confined and not opened and not skipped
          and all(x["mem"] == "blocked" and x["environ"] == "blocked" and x["fd_list"] for x in probes))
    return {"profile": aa_label if confined else (label(aa_label, 80) if aa_label else None), "confined": confined, "ok": ok,
            "opened": opened, "probes": probes, "skipped_targets": skipped, "fd_denied": len(fd_denied), "fd_denied_pids": fd_denied[:20]}


def _kib(v):
    if not v:
        return 0
    m = re.match(r"^(\d+)\s*(B|KiB|MiB|GiB|kB)?\b", v)
    if not m:
        return 0
    n, u = int(m.group(1)), (m.group(2) or "KiB")
    if u == "B":
        return n // 1024
    return n * {"KiB": 1, "kB": 1, "MiB": 1024, "GiB": 1024 * 1024}[u]


# ---------------------------------------------------------------- sockets


def _ip4(h):
    b = bytes.fromhex(h)
    return ".".join(str(x) for x in b[::-1])


def _ip6(h):
    words = [h[i:i + 8] for i in range(0, 32, 8)]
    a = ipaddress.IPv6Address(b"".join(bytes.fromhex(w)[::-1] for w in words))
    return str(a.ipv4_mapped) if a.ipv4_mapped is not None else str(a)


NET_TABLE_LIMIT = 1 << 20


def listeners(ctx):
    out = []
    ctx.net_incomplete = set()  # protocols whose table was unreadable or cut at the read limit
    for proto, fname, state, v6 in (("tcp", "tcp", "0A", False), ("tcp", "tcp6", "0A", True),
                                    ("udp", "udp", "07", False), ("udp", "udp6", "07", True)):
        text = read(ctx.p("/proc/net/" + fname), NET_TABLE_LIMIT)
        if text is None or len(text.encode("utf-8", "replace")) >= NET_TABLE_LIMIT:
            ctx.net_incomplete.add(proto + ("6" if v6 else ""))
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
    r"(?:Memory cgroup out of memory|Out of memory): Killed process (\d+) \((.*?)\) total-vm:(\d+)kB, anon-rss:(\d+)kB, file-rss:(\d+)kB, "
    r"shmem-rss:(\d+)kB, UID:(\d+).*?oom_score_adj:(-?\d+)")
# The kernel's summary line; comm (task=) may hold spaces, ',' and '=', so the fields around it are
# anchored: constraint and task_memcg before it, pid and uid at the end.
OOM_KILL = re.compile(r"oom-kill:constraint=([^,]*),(?:.*?,)?task_memcg=([^,]*),task=.*,pid=(\d+),uid=\d+\s*\Z")


def oom_events(ctx, hours):
    # _TRANSPORT=kernel without -k: -k implies the current boot, which hides a kill before a reboot.
    text = run(ctx, ["journalctl", "_TRANSPORT=kernel", "-q", "--no-pager", "-o", "short-iso", "--since",
                     "-%ds" % int(hours * 3600), "--grep", "Killed process|oom-kill:"], timeout=20, empty_ok=True)
    if text is None:
        return None
    events, pending = [], {}
    for line in text.splitlines():
        ts = line.split(" ", 1)[0]
        m = OOM_KILL.search(line)
        if m:
            constraint, memcg, pid = m.groups()
            pending[pid] = {"cgroup": label(memcg, 300, path=True), "constraint": label(constraint)}
            continue
        m = OOM_KILLED.search(line)
        if m:
            pid = m.group(1)
            e = {"time": label(ts, 40), "pid": int(pid), "comm": label(m.group(2)), "uid": int(m.group(7)),
                 "anon_rss_mib": round(int(m.group(4)) / 1024), "oom_score_adj": int(m.group(8))}
            e.update(pending.pop(pid, {}))
            if e.get("cgroup"):
                e["unit"] = unit_of(e["cgroup"])[0]
            events.append(e)
    return events


MAX_SESSIONS = 512


def sessions(ctx):
    """Login sessions from logind's state files (/run/systemd/sessions/<id>), the data
    `loginctl show-session` reports. Read as files, so the collector needs no D-Bus or socket
    access under its AppArmor profile (INFER-631). None when logind's state cannot be read."""
    base = ctx.p("/run/systemd/sessions")
    try:
        names = sorted(n for n in os.listdir(base) if re.fullmatch(r"[A-Za-z0-9]{1,32}", n))
    except OSError:
        return None
    res = []
    for sid in names[:MAX_SESSIONS]:
        text = read(base + "/" + sid, 65536)
        if text is None:
            continue  # the session ended mid-scan
        kv = dict(x.split("=", 1) for x in text.splitlines() if "=" in x and not x.startswith("#"))
        since = None
        if kv.get("REALTIME", "").isdigit():
            since = time.strftime("%a %Y-%m-%d %H:%M:%S UTC", time.gmtime(int(kv["REALTIME"]) / 1e6))
        res.append({"id": sid, "user": kv.get("USER"), "remote_host": kv.get("REMOTE_HOST") or None,
                    "service": kv.get("SERVICE"), "type": kv.get("TYPE"), "class": kv.get("CLASS"),
                    "tty": kv.get("TTY") or None, "state": kv.get("STATE"), "since": since,
                    "leader": int(kv["LEADER"]) if kv.get("LEADER", "").isdigit() else None,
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
                ok = sched in CRON_SPECIALS
            else:
                sched, cmd = " ".join(f[:5]), f[5:]
                ok = len(f) > 5 and all(CRON_FIELD.match(x) for x in f[:5])
            if not ok:
                sched, cmd = "?", []  # not a schedule we can read: publish neither part
            prog = cron_program(" ".join(cmd)) if cmd else None
            res.append({"user": user, "schedule": sched, "program": prog, "paused": paused})
    etc = []
    try:
        etc = sorted(x for x in os.listdir(ctx.p("/etc/cron.d")) if not x.startswith("."))
    except OSError:
        pass
    return {"user_entries": res, "etc_cron_d": etc}


WRAPPERS = {"nice", "ionice", "timeout", "flock", "env", "nohup", "setsid", "chronic", "systemd-cat", "sudo"}
INTERPRETERS = re.compile(r"^(bash|sh|zsh|dash|node|deno|bun|npx|tsx|python[0-9.]*|perl|ruby)\Z")


CRON_SPECIALS = {"@reboot", "@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"}
CRON_FIELD = re.compile(r"^(\*|[0-9]{1,2}(-[0-9]{1,2})?|[A-Za-z]{3}(-[A-Za-z]{3})?)(/[0-9]{1,2})?"
                        r"(,(\*|[0-9]{1,2}(-[0-9]{1,2})?|[A-Za-z]{3}(-[A-Za-z]{3})?)(/[0-9]{1,2})?){0,20}\Z")


def cron_program(command):
    """Program a cron command runs, by base name only (arguments may carry secrets). Quote-aware;
    an interpreter with inline code (-c, -e, ...) is reported as the interpreter alone, and when
    the position cannot be determined safely nothing is reported."""
    try:
        lex = shlex.shlex(command, posix=True, punctuation_chars=";&|")
        lex.whitespace_split = True
        all_toks = list(lex)
    except ValueError:
        return None  # unbalanced quotes: position unknown
    segments, cur = [], []
    for t in all_toks:
        if t and set(t) <= set(";&|"):
            segments.append(cur)
            cur = []
        else:
            cur.append(t)
    segments.append(cur)
    for toks in segments:
        if not toks or toks[0] == "cd":
            continue
        i = 0
        while i < len(toks):
            tok, base = toks[i], os.path.basename(toks[i])
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tok):
                i += 1
                continue
            if base in WRAPPER_ARGS:
                i = _skip_wrapper(base, toks, i + 1)
                if i is None:
                    return None
                continue
            if tok.startswith("-") or base in WRAPPERS:
                return None  # an option or wrapper we cannot parse: position unknown
            if INTERPRETERS.match(base):
                nxt = toks[i + 1] if i + 1 < len(toks) else ""
                nb = os.path.basename(nxt)
                if nxt and not nxt.startswith("-") and safe_name(nb):
                    return nb
                return base
            return base if safe_name(base) else None
        return None
    return None


# Supported wrappers: options that take an operand, and how many positional operands precede the
# wrapped command (timeout DURATION, flock LOCKFILE).
WRAPPER_ARGS = {
    # name: (options taking an operand, options without one, positional operands before the command)
    "timeout": ({"-s", "--signal", "-k", "--kill-after"}, {"--foreground", "--preserve-status", "-v", "--verbose"}, 1),
    "flock": ({"-w", "--wait", "--timeout", "-E", "--conflict-exit-code"},
              {"-s", "--shared", "-x", "-e", "--exclusive", "-u", "--unlock", "-n", "--nb", "--nonblock",
               "-o", "--close", "-F", "--no-fork", "--verbose"}, 1),
    "nice": ({"-n", "--adjustment"}, set(), 0),
    "ionice": ({"-c", "--class", "-n", "--classdata"}, {"-t", "--ignore"}, 0),
    "env": ({"-u", "--unset", "-C", "--chdir"}, {"-i", "--ignore-environment", "-0", "--null", "-v", "--debug"}, 0),
    "nohup": (set(), set(), 0),
    "setsid": (set(), {"-f", "--fork", "-w", "--wait", "-c", "--ctty"}, 0),
    "chronic": (set(), {"-e", "-v"}, 0),
}


def _skip_wrapper(name, toks, i):
    """Index of the wrapped command, or None when an option is not known (e.g. env -S, which takes
    a whole command string): the position of the program is then unknown."""
    with_arg, without_arg, positional = WRAPPER_ARGS[name]
    while i < len(toks) and toks[i].startswith("-"):
        if toks[i] == "--":
            i += 1
            break
        opt, eq, _ = toks[i].partition("=")
        if opt in with_arg:
            i += 1 if eq else 2
        elif opt in without_arg and not eq:
            i += 1
        else:
            return None
    i += positional
    return i if i < len(toks) else None


def _open_dir_nofollow(base, components):
    """Open base/c1/c2/... without following a symlink in any user-controlled component."""
    fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for c in components:
            nfd = os.open(c, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nfd
        return fd
    except OSError:
        os.close(fd)
        raise


USER_WANTS_CAP = 64    # .wants directories per home
USER_UNITS_CAP = 256   # listed units per home: a user cannot make the observer slow or large


def user_units(ctx):
    """Enabled user-manager timers/services per home (names only, no symlink is followed)."""
    res = []
    try:
        homes = sorted(os.listdir(ctx.p("/home")))
    except OSError:
        return res
    for h in homes:
        try:
            fd = _open_dir_nofollow(ctx.p("/home"), [h, ".config", "systemd", "user"])
        except OSError:
            continue
        try:
            wants = sorted(x for x in os.listdir(fd) if x.endswith(".wants"))[:USER_WANTS_CAP]
            n_home = 0
            for w in wants:
                try:
                    wfd = os.open(w, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                except OSError:
                    continue
                try:
                    for u in sorted(os.listdir(wfd)):
                        if n_home >= USER_UNITS_CAP:
                            break
                        if re.fullmatch(r"[A-Za-z0-9@._:-]{1,120}", u):
                            res.append({"home": label(h), "target": label(w[:-6], 80), "unit": label(u, 120)})
                            n_home += 1
                finally:
                    os.close(wfd)
        finally:
            os.close(fd)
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
                 "critical_model_rss_mib": (256, 1 << 20),
                 "mem_available_min_gib": (0, 4096), "swap_used_max_pct": (0, 100),
                 "oom_window_hours": (1, 24 * 30), "history_lines": (10, 20000)}


# Policy names are published in the snapshot: one that label() would redact is refused.
UNIT_NAME = re.compile(r"[A-Za-z0-9:_.@-]{1,120}\.service\Z")  # exact names: no glob characters
USER_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_-]{0,31}\Z")


def _int_in(v, lo, hi):
    return type(v) is int and lo <= v <= hi


def _valid_unit(v):
    return isinstance(v, str) and UNIT_NAME.match(v) is not None and label(v, 128) == v


def _valid_listener_entry(e):
    return (isinstance(e, dict) and set(e) == {"user", "unit", "ports"}
            and isinstance(e["user"], str) and USER_NAME.match(e["user"]) is not None
            and label(e["user"]) == e["user"]
            and _valid_unit(e["unit"])
            and isinstance(e["ports"], list) and 0 < len(e["ports"]) <= 16
            and all(_int_in(x, 1, 65535) for x in e["ports"]))


def _valid_budget_entry(e):
    return (isinstance(e, dict) and set(e) == {"unit", "rss_mib"}
            and _valid_unit(e["unit"])
            and _int_in(e["rss_mib"], 16, 1 << 20))


def _valid_port_list(v):
    return (isinstance(v, list) and len(v) <= 64
            and all(_int_in(x, 1, 65535) for x in v)
            and len(set(v)) == len(v))


POLICY_LISTS = {"approved_listeners": _valid_listener_entry, "unit_rss_budgets": _valid_budget_entry}


def load_policy(ctx):
    """Defaults, overridden key by key by valid entries of policy.json; invalid entries are reported."""
    pol = dict(DEFAULT_POLICY)
    path = ctx.p("/etc/m5-observe/policy.json")
    if not os.path.lexists(path):
        return pol  # defaults only when no policy file exists at all
    text = read(path)
    if text is None or not text.strip():
        pol["_policy_error"] = "policy.json exists but is empty or unreadable; defaults used"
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
            ints = ("history_lines", "oom_window_hours", "heavy_rss_mib", "watched_rss_mib", "critical_model_rss_mib")
            ok_type = type(v) is int if k in ints else type(v) in (int, float)
            if ok_type and lo <= v <= hi:
                pol[k] = v
                continue
        elif k in ("supervised_units", "watched_comms"):
            if isinstance(v, list) and all(isinstance(x, str) and 0 < len(x) <= 64 for x in v):
                pol[k] = v
                continue
        elif k == "approved_tailscale_serve_ports":
            if _valid_port_list(v):
                pol[k] = v
                continue
        elif k in POLICY_LISTS:
            # One bad entry voids the whole list: a typo then adds alerts, it never hides one.
            if (isinstance(v, list) and len(v) <= 64 and all(POLICY_LISTS[k](x) for x in v)
                    and (k != "unit_rss_budgets" or len({x["unit"] for x in v}) == len(v))):
                pol[k] = v
                continue
        bad.append(label(k, 40))
    if bad:
        pol["_policy_error"] = "policy.json: invalid or unknown keys ignored: " + ", ".join(sorted(bad)[:10])
    return pol


# Programs that serve or run a model; outside supervised units they are critical from
# critical_model_rss_mib on (INFER-616).
MODEL_SERVERS = frozenset(("llama-server", "llama-cli", "llama-bench", "llama-swap", "ollama", "vllm", "gufo", "loom-serve"))

# Units a granted m5-jobs lease may run below m5jobs.slice/m5jobs-<lease>.slice (INFER-604).
LEASE_UNIT_PATTERNS = {"krrender": "krutrok-render-*.service"}


def read_json_object(path, limit=1 << 20):
    """A small JSON object another account writes, as (status, document): "ok", "absent" or "error".
    Never follows a link in the last component, never blocks on a pipe."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return "absent", None
    except OSError:
        return "error", None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
            return "error", None
        doc = json.loads(os.read(fd, limit + 1))
    except (OSError, ValueError, RecursionError):
        return "error", None
    finally:
        os.close(fd)
    return ("ok", doc) if isinstance(doc, dict) else ("error", None)


def read_jobs_ledger(ctx):
    """The M5 job queue's ledger (INFER-604) as (status, document). Status: "ok"; "absent" (the queue
    is not installed); "stale" (the daemon no longer writes it); "error" (unreadable, malformed or
    from the future). The document is None unless the status is "ok"."""
    status, doc = read_json_object(ctx.p("/run/m5-jobs/public/ledger.json"))
    if doc is None:
        return status, None
    if doc.get("schema") != "m5-jobs-ledger/v1":
        return "error", None
    gen = doc.get("generated_at")
    if not _is_time(gen) or gen - ctx.now > 5:
        return "error", None
    return ("ok", doc) if ctx.now - gen <= 60 else ("stale", None)


def _in_range(v, top):
    """A plain number from 0 to top; NaN, infinities and huge integers are not."""
    return not isinstance(v, bool) and isinstance(v, (int, float)) and 0 <= v <= top


def _is_time(v):
    return _in_range(v, 10 ** 11)


def _dicts(v):
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


def jobs_ledger(doc):
    """What the ledger says is running: {(slice, unit)} for jobs and {(slice, pattern)} for leases.
    No usable ledger: nothing is vouched for."""
    units, leases = set(), set()
    for r in _dicts((doc or {}).get("running")):
        if not isinstance(r.get("project"), str):
            continue
        sl = "m5jobs-%s.slice" % r["project"]
        if r.get("kind") == "job" and isinstance(r.get("unit"), str):
            units.add((sl, r["unit"]))
        elif r.get("kind") == "lease" and r["project"] in LEASE_UNIT_PATTERNS:
            leases.add((sl, LEASE_UNIT_PATTERNS[r["project"]]))
    return units, leases


MAX_JOBS_SHOWN = 50


def jobs_view(status, doc):
    """The queue for the snapshot: who runs, who waits and why. Project names, sizes and times only."""
    if doc is None:
        return {"status": status}

    def word(v):
        return v if isinstance(v, str) and safe_name(v) else "?"

    def item(r, times):
        mem = r.get("mem_bytes")
        out = {"project": word(r.get("project")), "kind": word(r.get("kind")), "class": word(r.get("class")),
               "mem_gib": round(mem / (1 << 30), 1) if _in_range(mem, 1 << 50) else None}
        out.update((k, int(r[k]) if _is_time(r.get(k)) else None) for k in times)
        return out

    blocked = doc.get("blocked")
    if isinstance(blocked, str) and blocked.startswith("fence:"):  # held back at the start check itself
        blocked = "fence:" + word(blocked[len("fence:"):])
    elif blocked is not None:
        blocked = word(blocked)
    running, queue, holds = _dicts(doc.get("running")), _dicts(doc.get("queue")), _dicts(doc.get("holds"))
    return {
        "status": status,
        "running": [dict(item(r, ("started_at", "deadline")), state=word(r.get("state"))) for r in running[:MAX_JOBS_SHOWN]],
        "queue": [item(r, ("enqueued_at",)) for r in queue[:MAX_JOBS_SHOWN]],
        "queued_total": len(queue),
        "holds": len(holds),
        "blocked": blocked,
    }


EVALS_ROOT = "/var/lib/gille-evals"
EVALS_CGROUP = "/system.slice/gille-evals@run.service"  # exact: a user unit can have the same name
EVALS_PLAN = re.compile(r"([a-z0-9][a-z0-9._-]{0,99})\.json")
EVALS_SWITCH = re.compile(r"""m5-evals["']*\s+["']*(pause|resume)\b""")
# One point in time as `systemd-run --on-calendar` accepts it: systemd keeps the text as it was typed.
ONE_TIME = re.compile(r"(?:[A-Za-z]{3,9},? +)?(\d{4})-(\d\d?)-(\d\d?)(?:[ T](\d\d?):(\d\d?)(?::(\d\d?))?)?(?: +([A-Za-z][A-Za-z0-9_+/-]{1,40}))?")
MAX_PLANNED = 10
MAX_TIMER_ENTRIES = 1000
MAX_SWITCH_TIMERS = 50    # and lines per timer: an account cannot make the observer slow
MAX_TIMES_PER_TIMER = 4
MAX_PLANS_READ = 2000


def one_time(spec):
    """Epoch seconds of a calendar expression that names a single time, else None. Without a zone it
    is the host's local time, as in systemd."""
    if re.fullmatch(r"@\d{1,11}", spec):
        return int(spec[1:])
    m = ONE_TIME.fullmatch(spec)
    if not m:
        return None
    parts = [int(x or 0) for x in m.groups()[:6]]
    try:
        if m.group(7) is None:
            datetime.datetime(*parts)  # mktime() would accept a 40th of the month
            return int(time.mktime((*parts, 0, 0, -1)))
        return int(datetime.datetime(*parts, tzinfo=zoneinfo.ZoneInfo(m.group(7))).timestamp())
    except (ValueError, OverflowError, OSError, zoneinfo.ZoneInfoNotFoundError):
        return None


def planned_switches(ctx):
    """When `m5-evals pause` or `resume` is set to run once, from the transient timers of the system
    and user managers (`systemd-run --on-calendar=…`). Only the word and the time are kept. None
    when a manager's timers could not be read, or a switch is set in a way that names no single
    time (`--on-active`, a repeating timer): unknown, not "nothing planned"."""
    try:
        uids = sorted(u for u in os.listdir(ctx.p("/run/user")) if u.isdigit())
    except FileNotFoundError:
        uids = []
    except OSError:
        return None
    found, entries, switches = set(), 0, 0
    for where in [["systemd", "transient"]] + [["user", u, "systemd", "transient"] for u in uids]:
        try:
            fd = _open_dir_nofollow(ctx.p("/run"), where)
        except FileNotFoundError:
            continue
        except OSError:
            return None
        try:
            timers = []
            with os.scandir(fd) as it:
                for e in it:
                    entries += 1
                    if entries > MAX_TIMER_ENTRIES:
                        return None
                    if e.name.endswith(".timer"):
                        timers.append(e.name)
            for t in timers:
                service = read_regular(t[:-len(".timer")] + ".service", 1 << 14, dir_fd=fd) or ""
                actions = {a for line in service.splitlines() if line.startswith("ExecStart=")
                           for a in EVALS_SWITCH.findall(line)}
                if not actions:
                    continue
                switches += 1
                timer = read_regular(t, 1 << 14, dir_fd=fd) or ""
                specs = [x for x in (line[len("OnCalendar="):].strip() for line in timer.splitlines()
                                     if line.startswith("OnCalendar=")) if x]
                if len(actions) != 1 or not 0 < len(specs) <= MAX_TIMES_PER_TIMER or switches > MAX_SWITCH_TIMERS:
                    return None
                times = [one_time(x) for x in specs]
                if None in times:
                    return None
                found.update((at, min(actions)) for at in times if at > ctx.now)
        except OSError:
            return None
        finally:
            os.close(fd)
    return [{"action": a, "at": at} for at, a in sorted(found)[:MAX_PLANNED]]


def evals_view(ctx, runner_alive):
    """The eval queue (INFER-677/748, deploy/evals-runner): plans that run or wait, in the order the
    runner takes them. Names, states and times only: never a plan's arguments, results or reasons."""
    queue = ctx.p(EVALS_ROOT + "/inbox/queue")
    plans = []
    try:
        for name in os.listdir(queue):
            m = EVALS_PLAN.fullmatch(name)
            if not m:
                continue
            try:
                st = os.lstat(os.path.join(queue, name))
            except FileNotFoundError:
                continue  # taken away meanwhile
            if stat.S_ISREG(st.st_mode):
                plans.append((st.st_mtime, name, m.group(1)))
        paused = os.path.lexists(ctx.p(EVALS_ROOT + "/inbox/PAUSE"))
    except FileNotFoundError:
        # The directory without a queue is an image that is not mounted: its plans are not known.
        return {"status": "error" if os.path.lexists(ctx.p(EVALS_ROOT)) else "absent"}
    except OSError:
        return {"status": "error"}
    if len(plans) > MAX_PLANS_READ:
        return {"status": "error"}
    shown, total = [], 0
    for mtime, name, stem in sorted(plans):
        status, doc = read_json_object(ctx.p("%s/results/%s/status.json" % (EVALS_ROOT, stem)), 1 << 14)
        state = "queued" if status == "absent" else (doc or {}).get("state")
        if state in ("done", "failed"):
            continue
        total += 1
        if len(shown) >= MAX_JOBS_SHOWN:
            continue
        started = None
        if state == "running":
            try:
                started = calendar.timegm(time.strptime(doc.get("at"), "%Y-%m-%dT%H:%M:%SZ"))
            except (TypeError, ValueError):
                pass
        _, plan = read_json_object(os.path.join(queue, name))
        shown.append({
            "name": stem if safe_name(stem) else "?",
            "kind": None if plan is None else "model-test" if "script" in plan else "replay",
            "state": state if state in ("queued", "waiting", "running") else "unknown",
            "queued_at": int(mtime) if _is_time(mtime) else None,
            "started_at": started if _is_time(started) else None,
        })
    # A stopped runner leaves "running" behind; the timer takes the plan up again. The runner does
    # one plan at a time, so of several only the one started last can be running.
    marked = [p for p in shown if p["state"] == "running"]
    current = max(marked, key=lambda p: p["started_at"] or 0) if marked and runner_alive else None
    for p in marked:
        if p is not current:
            p["state"], p["started_at"] = "waiting", None
    return {"status": "ok", "paused": paused, "plans": shown, "plans_total": total, "planned": planned_switches(ctx)}


def supervised(cgroup, unit, pol, jobs=(frozenset(), frozenset())):
    """Supervised only as a system unit: a user manager can run a unit with the same name. Below
    m5jobs.slice only units the job queue's ledger lists, at their exact cgroup path."""
    parts = [x for x in cgroup.split("/") if x]
    if not unit:
        return False
    if len(parts) >= 2 and parts[0] == "system.slice" and parts[1] == unit:
        return any(fnmatch.fnmatchcase(unit, pat) for pat in pol["supervised_units"])
    if len(parts) == 3 and parts[0] == "m5jobs.slice" and parts[2] == unit:
        units, leases = jobs
        return (parts[1], unit) in units or any(sl == parts[1] and fnmatch.fnmatchcase(unit, pat) for sl, pat in leases)
    return False


def approved_ports(cgroup, p, pol):
    """Loopback TCP ports the owner approved for this process: only for a process of the named user
    directly in the named service of that user's own manager."""
    parts = [x for x in cgroup.split("/") if x]
    if len(parts) != 5 or parts[:4] != ["user.slice", "user-%d.slice" % p["uid"],
                                        "user@%d.service" % p["uid"], "app.slice"]:
        return frozenset()
    return frozenset(port for e in pol["approved_listeners"]
                     if e["user"] == p["user"] and e["unit"] == parts[4] for port in e["ports"])


def budget_unit(cgroup, budgets):
    """The budgeted system unit a cgroup belongs to (sub-cgroups included), or None. Template
    instances sit in a slice of their own below system.slice."""
    parts = [x for x in cgroup.split("/") if x]
    if parts[:1] != ["system.slice"]:
        return None
    unit = next((x for x in parts if not x.endswith(".slice")), None)
    return unit if unit in budgets else None


TAILSCALE_SERVE_PATH = "/run/m5-host-guard/tailscale-serve.json"
TAILSCALE_SERVE_SCHEMA = "m5-host-guard-tailscale-serve/v1"
TAILSCALE_SERVE_MODES = frozenset(("https", "http", "tls", "tcp", "serve", "funnel"))
TAILSCALE_SERVE_MAX_AGE_S = 600


def tailscale_serve_state(ctx):
    """Read m5-host-guard's content-blind tailscale serve snapshot (INFER-630 step 3)."""
    path = ctx.p(TAILSCALE_SERVE_PATH)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {"status": "missing", "ports": []}
    except OSError:
        return {"status": "error", "reason": "unreadable or symlink", "ports": []}
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 65536:
            return {"status": "error", "reason": "not a bounded regular file", "ports": []}
        doc = json.loads(os.read(fd, 65537))
    except (OSError, ValueError):
        return {"status": "error", "reason": "invalid JSON", "ports": []}
    finally:
        os.close(fd)
    if not isinstance(doc, dict) or doc.get("schema") != TAILSCALE_SERVE_SCHEMA:
        return {"status": "error", "reason": "unexpected schema", "ports": []}
    gen = doc.get("generated_at")
    if isinstance(gen, bool) or not isinstance(gen, (int, float)) or not math.isfinite(gen):
        return {"status": "error", "reason": "invalid generated_at", "ports": []}
    if not (-5 <= ctx.now - gen <= TAILSCALE_SERVE_MAX_AGE_S):
        return {"status": "error", "reason": "stale snapshot", "ports": []}
    status = doc.get("status")
    if status not in ("ok", "error", "absent"):
        return {"status": "error", "reason": "invalid status", "ports": []}
    if status == "error":
        return {"status": "error", "reason": "host-guard could not query tailscale serve", "generated_at": int(gen), "ports": []}
    if status == "absent":
        return {"status": "absent", "generated_at": int(gen), "ports": []}
    raw_ports = doc.get("ports")
    if not isinstance(raw_ports, list) or len(raw_ports) > 128:
        return {"status": "error", "reason": "invalid ports list", "ports": []}
    ports = []
    for entry in raw_ports:
        if (not isinstance(entry, dict) or not _int_in(entry.get("port"), 1, 65535)
                or not isinstance(entry.get("modes"), list) or not entry["modes"]
                or not all(isinstance(m, str) and m in TAILSCALE_SERVE_MODES for m in entry["modes"])):
            return {"status": "error", "reason": "invalid port entry", "ports": []}
        ports.append({"port": entry["port"], "modes": sorted(set(entry["modes"]))})
    ports.sort(key=lambda x: x["port"])
    return {"status": "ok", "generated_at": int(gen), "ports": ports}


RESTART_GUARD_PATH = "/run/m5-restart-guard/state.json"
RESTART_GUARD_TIMER = "/etc/systemd/system/m5-restart-guard.timer"
RESTART_GUARD_MAX_AGE_S = 600


def restart_guard_state(ctx):
    """What m5-restart-guard (INFER-681) says waits for a restart. `absent`: not installed."""
    def bad(reason):
        return {"status": "error", "reason": reason}
    try:
        fd = os.open(ctx.p(RESTART_GUARD_PATH), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return bad("no state file") if os.path.exists(ctx.p(RESTART_GUARD_TIMER)) else {"status": "absent"}
    except OSError:
        return bad("unreadable or symlink")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 262144:
            return bad("not a bounded regular file")
        doc = json.loads(os.read(fd, 262145))
    except (OSError, ValueError, RecursionError):
        return bad("invalid JSON")
    finally:
        os.close(fd)

    def when(v):
        return isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= ctx.now + 5
    if not isinstance(doc, dict) or doc.get("schema") != "m5-restart-guard/v1":
        return bad("unexpected schema")
    if not when(doc.get("generated_at")) or ctx.now - doc["generated_at"] > RESTART_GUARD_MAX_AGE_S:
        return bad("stale state")
    deferred, busy, limit = doc.get("deferred"), doc.get("busy"), doc.get("limit_s")
    if (not isinstance(deferred, list) or len(deferred) > 200 or not isinstance(busy, list) or len(busy) > 100
            or not all(isinstance(b, str) for b in busy) or not _int_in(limit, 1, 366 * 86400)
            or not all(isinstance(d, dict) and isinstance(d.get("unit"), str) and when(d.get("since")) for d in deferred)
            or not all(doc.get(k) is None or when(doc[k]) for k in ("reboot_required_since", "scan_at"))
            or not when(doc.get("started_at"))):
        return bad("invalid fields")
    return {"status": "ok", "generated_at": doc["generated_at"], "limit_s": limit, "scan_at": doc.get("scan_at"),
            "started_at": doc["started_at"],
            "busy": [label(b, 80) for b in busy],
            "deferred": [{"unit": label(d["unit"], 80), "since": d["since"]} for d in deferred],
            "reboot_required_since": doc.get("reboot_required_since")}


def restart_guard_alerts(ctx, rg):
    def alert(key, kind, text):
        return {"key": key, "kind": kind, "severity": "warning", "text": text}
    if rg["status"] == "absent":
        return []
    if rg["status"] != "ok":
        return [alert("restart-guard", "observer", "restart guard state unusable (%s); overdue restarts are not shown" % rg["reason"])]
    out = []
    if ctx.now - (rg["started_at"] if rg["scan_at"] is None else rg["scan_at"]) > 86400:
        out.append(alert("restart-guard", "observer", "restart guard has not been able to list services on old libraries for a day"))
    limit = rg["limit_s"]
    for d in rg["deferred"]:
        if ctx.now - d["since"] > limit:
            out.append(alert("restart-overdue:" + d["unit"], "restart_overdue",
                             "%s has run on replaced libraries for over %d days; it needs a planned restart" % (d["unit"], limit // 86400)))
    if rg["reboot_required_since"] is not None and ctx.now - rg["reboot_required_since"] > limit:
        out.append(alert("restart-overdue:host", "restart_overdue",
                         "the M5 has waited over %d days for a planned reboot" % (limit // 86400)))
    return out


def collect(ctx):
    pol = load_policy(ctx)
    budgets = {e["unit"]: e["rss_mib"] for e in pol["unit_rss_budgets"]}
    approved, budgeted, unit_rss = {}, {}, {}  # by pid, by pid, by unit: [total KiB, processes]
    ledger_status, ledger = read_jobs_ledger(ctx)
    jobs = jobs_ledger(ledger)
    uids = uid_map(ctx)
    clk = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
    bt = boot_time(ctx)
    inode_owner = {}
    procs = []
    watched = set(pol["watched_comms"])
    all_procs = []
    fd_capped_pids = []
    fd_denied = []
    for pid in proc_list(ctx):
        info = proc_info(ctx, pid, clk, bt, 4, uids)
        if info is None:
            continue
        socks, gpu, fd_capped, fd_refused = fd_scan(ctx, pid)
        if fd_capped:
            fd_capped_pids.append(pid)
        if fd_refused:
            fd_denied.append(pid)
        for s in socks:
            inode_owner.setdefault(s, []).append(pid)
        info["gpu"] = gpu
        raw_argv = info.pop("argv_raw")
        info["cmd"] = summarize_argv(info["comm"], raw_argv)
        info["argv_secrets"], info["argv_scan_complete"] = count_argv_secrets(raw_argv, info.pop("argv_truncated"))
        raw_cg = info.pop("cgroup_raw")
        info["supervised"] = supervised(raw_cg, unit_of(raw_cg)[0], pol, jobs)
        approved[pid] = approved_ports(raw_cg, info, pol)
        rss_kib = info.pop("rss_kib_raw")
        budgeted[pid] = unit = budget_unit(raw_cg, budgets)
        if unit:
            total = unit_rss.setdefault(unit, [0, 0])
            total[0] += rss_kib
            total[1] += 1
        all_procs.append(info)
    by_pid = {p["pid"]: p for p in all_procs}
    iso = isolation_check(ctx, all_procs, fd_denied)

    lst, exposed, sock_inodes = [], [], set()
    unapproved = {}  # pid -> its listeners that policy.json does not approve
    for l in listeners(ctx):
        sock_inodes.add((l["proto"], l["inode"]))
        holders = [by_pid[x] for x in inode_owner.get(l["inode"], []) if x in by_pid]
        # Prefer the serving process over an inherited or socket-activating holder (pid 1).
        owner = next((h for h in holders if h["pid"] != 1), holders[0] if holders else None)
        entry = {"proto": l["proto"], "addr": l["addr"], "port": l["port"], "scope": scope_of_addr(l["addr"]),
                 "user": uids.get(l["uid"], str(l["uid"])),
                 "pid": owner["pid"] if owner else None, "comm": owner["comm"] if owner else None,
                 "unit": owner["unit"] if owner else None, "origin": owner["origin"] if owner else None,
                 "supervised": owner["supervised"] if owner else None,
                 "holders": [h["pid"] for h in holders]}
        lst.append(entry)
        for h in holders:
            text = "%s %s:%d" % (l["proto"], l["addr"], l["port"])
            h.setdefault("listens", []).append(text)
            if not (l["proto"] in ("tcp", "tcp6") and entry["scope"] == "loopback" and l["port"] in approved[h["pid"]]):
                unapproved.setdefault(h["pid"], []).append(text)
        # An exposed listener alerts for each holder outside supervised units.
        for h in holders:
            if (not h["supervised"] and entry["scope"] in ("all", "tailnet", "lan-or-other")
                    and h["origin"] not in ("system-unit", "kernel-or-root")):
                exposed.append((entry, h, l["inode"]))
    lst.sort(key=lambda x: (x["port"], x["proto"], x["addr"]))

    alerts = []
    for p in all_procs:
        base = os.path.basename(p["comm"])
        exe = p.get("exe") or ""  # comm is settable by the process itself; the executable is not
        is_watched = any(n in watched or (n.startswith("python") and "python" in watched) for n in (base, exe) if n)
        model_server = any(n in MODEL_SERVERS for n in (base, os.path.basename(exe)) if n)
        keep = (p["rss_mib"] >= pol["heavy_rss_mib"] or is_watched or p.get("listens") or p["gpu"]
                or (model_server and p["rss_mib"] >= pol["critical_model_rss_mib"])
                or (p["origin"] in ("login-session", "tmux") and p["rss_mib"] >= 64)
                or (p["origin"] == "m5-job" and not p["supervised"]))
        if not keep:
            continue
        procs.append(p)
        if p["supervised"]:
            continue
        reasons = []
        if budgeted[p["pid"]]:
            pass  # its unit's budget is judged below
        elif p["rss_mib"] >= pol["heavy_rss_mib"]:
            reasons.append("rss %.0f MiB" % p["rss_mib"])
        elif is_watched and p["rss_mib"] >= pol["watched_rss_mib"]:
            reasons.append("%s with rss %.0f MiB" % (base, p["rss_mib"]))
        if model_server and p["rss_mib"] >= pol["critical_model_rss_mib"] and not reasons:
            # The critical model-server threshold raises on its own, also below heavy_rss_mib.
            reasons.append("model server with rss %.0f MiB" % p["rss_mib"])
        if p["gpu"] and p["origin"] != "system-unit":
            reasons.append("uses the GPU")
        if p["origin"] == "m5-job":
            reasons.append("untracked in m5jobs.slice")  # any size: it also blocks the job queue
        listens = unapproved.get(p["pid"]) if p["origin"] not in ("system-unit", "kernel-or-root") else None
        if listens:
            reasons.append("listens on " + ", ".join(listens[:4]))
        if reasons:
            # A model server that takes real memory, or anything on the GPU, outside the supervised
            # units competes with production for the serial GPU and memory (INFER-614/616).
            critical = ((p["gpu"] and p["origin"] != "system-unit")
                        or (model_server and p["rss_mib"] >= pol["critical_model_rss_mib"]))
            alerts.append({"key": "unsupervised:%s:%d:%s" % (base, p["pid"], p["start"]),
                           "kind": "unsupervised_process", "severity": "critical" if critical else "warning",
                           "pid_ticks": proc_identity(ctx, p),
                           # Raised (also) for listening: kept across socket-table gaps (INFER-631).
                           **({"listens": sorted({x.split()[0] for x in listens})} if listens else {}),
                           "text": "%s pid %d (user %s, %s, unit %s) %s" % (
                               base, p["pid"], p["user"], p["origin"], p["unit"], "; ".join(reasons))})
    procs.sort(key=lambda x: -x["rss_mib"])
    for unit, (rss, count) in sorted(unit_rss.items()):
        if rss > budgets[unit] * 1024:
            alerts.append({"key": "unit-rss:%s" % unit, "kind": "unit_rss_budget", "severity": "warning",
                           "text": "unit %s uses rss %.1f MiB in %d process(es), over its budget of %d MiB" % (
                               unit, rss / 1024, count, budgets[unit])})
    # A credential in argv is readable by every local user via /proc, supervised or not.
    for p in all_procs:
        if p["argv_secrets"]:
            alerts.append({"key": "argv-secret:%d:%s" % (p["pid"], p["start"]), "kind": "secret_in_argv",
                           "severity": "warning",
                           "text": "%s pid %d (user %s, unit %s) has %d secret-looking argv value(s) (not stored here; "
                                   "readable by every local user via /proc)" % (
                               p["comm"], p["pid"], p["user"], p["unit"], p["argv_secrets"])})

    listener_alerts = {}
    incomplete_scan = set(fd_denied) | set(fd_capped_pids)
    for l, h, ino in exposed:
        key = "listener:%s:%s:%d:%d" % (l["proto"], l["addr"], l["port"], h["pid"])
        if key in listener_alerts:  # several sockets of one process on one endpoint (SO_REUSEPORT)
            set_listener_inodes(listener_alerts[key], set(listener_alerts[key]["inodes"]) | {ino})
            continue
        listener_alerts[key] = a = {"key": key,
                       "kind": "exposed_listener", "severity": "critical", "pid_start": h["start"],
                       "inodes": [ino],
                       # A partly refused or capped fd scan may hide more sockets of this process
                       # on the endpoint: the set is incomplete and closure is judged by the endpoint.
                       # So does a socket table cut at its read limit (other sockets unseen).
                       **({"inodes_truncated": True} if h["pid"] in incomplete_scan
                          or l["proto"] in getattr(ctx, "net_incomplete", set()) else {}),
                       "pid_ticks": proc_identity(ctx, h),
                       "text": "%s (pid %d, user %s, %s) listens on %s %s:%d outside supervised units" % (
                           h["comm"], h["pid"], h["user"], h["origin"], l["proto"], l["addr"], l["port"])}
        alerts.append(a)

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
    prev_alerts = previous_alerts(ctx)
    ts_serve = tailscale_serve_state(ctx)
    if ts_serve["status"] == "ok":
        approved_ts = set(pol["approved_tailscale_serve_ports"])
        for entry in ts_serve["ports"]:
            port = entry["port"]
            modes = entry["modes"]
            mode_str = ",".join(modes)
            if "funnel" in modes:
                alerts.append({
                    "key": "tailscale-funnel:%d" % port,
                    "kind": "tailscale_serve",
                    "severity": "critical",
                    "text": "tailscale funnel active on port %d (%s); public internet exposure bypasses nftables" % (port, mode_str),
                })
            if port not in approved_ts:
                alerts.append({
                    "key": "tailscale-serve:%d" % port,
                    "kind": "tailscale_serve",
                    "severity": "critical",
                    "text": "unexpected tailscale serve port %d (%s) outside approved_tailscale_serve_ports; bypasses nftables" % (port, mode_str),
                })
    else:
        prior_ts = {k: a for k, a in prev_alerts.items()
                    if a.get("kind") == "tailscale_serve" or k.startswith(("tailscale-serve:", "tailscale-funnel:"))}
        if (ts_serve["status"] == "error"
                or (ts_serve["status"] in ("missing", "absent")
                    and (prior_ts or pol["approved_tailscale_serve_ports"]))):
            reason = ts_serve.get("reason") or (
                "tailscale CLI absent" if ts_serve["status"] == "absent" else "state file missing"
            )
            alerts.append({
                "key": "tailscale-serve-incomplete",
                "kind": "observer",
                "severity": "warning",
                "text": "tailscale serve state incomplete (%s); active serve/funnel alerts kept unverified" % reason,
            })
            for k, a in prior_ts.items():
                text = str(a.get("text", k))
                if not text.endswith(" (unverified)"):
                    text += " (unverified)"
                alerts.append({
                    "key": k,
                    "kind": "tailscale_serve",
                    "severity": a.get("severity") or "critical",
                    "text": text,
                })
    restart_guard = restart_guard_state(ctx)
    alerts.extend(restart_guard_alerts(ctx, restart_guard))
    # Which proof clears a raised isolation alert: a notifier-account target if one was opened
    # (pid 1 alone says nothing about that account), otherwise any conclusive run.
    notify_ok = any(x["user"] == NOTIFY_ACCOUNT and x["mem"] == "blocked" and x["environ"] == "blocked"
                    and x["fd_list"] for x in iso["probes"])
    prev_iso = prev_alerts.get("isolation")
    proven = iso["ok"] and (prev_iso is None or prev_iso.get("proof") != NOTIFY_ACCOUNT or notify_ok)
    if not iso["confined"] or iso["opened"]:
        # The boundary that keeps the notifier's key (and every other process's memory) out of the
        # collector's reach is gone: critical, pushed to the owner (INFER-631).
        users = {x["pid"]: x["user"] for x in iso["probes"]}
        notify_hit = any(users.get(int(o.rsplit(" ", 1)[1])) == NOTIFY_ACCOUNT for o in iso["opened"])
        alerts.append({"key": "isolation", "kind": "observer", "severity": "critical",
                       "proof": NOTIFY_ACCOUNT if notify_hit or (prev_iso or {}).get("proof") == NOTIFY_ACCOUNT else "any",
                       "text": "collector isolation broken: %s" % (
                           "opened " + ", ".join(iso["opened"][:6]) if iso["opened"]
                           else "not confined by AppArmor profile %s (label %s)" % (COLLECTOR_PROFILE, iso["profile"] or "none"))})
    elif prev_iso is not None and not proven:
        # Raised before and not conclusively disproven this run: it stays until a check passes.
        text = str(prev_iso.get("text", "collector isolation broken"))
        alerts.append({"key": "isolation", "kind": "observer", "severity": "critical",
                       "proof": prev_iso.get("proof", "any"),
                       "text": text if text.endswith(" (unverified)") else text + " (unverified)"})
    if fd_capped_pids:
        alerts.append({"key": "fd-scan-capped", "kind": "observer", "severity": "warning",
                       "text": "fd scan capped for pid %s (sockets or GPU use past the cap are not seen)"
                       % ", ".join(str(x) for x in fd_capped_pids[:10])})
    if "_policy_error" in pol:
        alerts.append({"key": "policy-error", "kind": "observer", "severity": "warning", "text": pol["_policy_error"]})

    # A process whose fd scan was refused this run cannot show its listener or GPU use: keep the
    # alerts it had while the same process (pid and start time) lives, marked unverified, so the
    # notifier never reports them as cleared on missing evidence (INFER-631).
    # One identity per process: the key embeds the wall-clock start, which moves when the clock
    # steps. A current process alert whose process (boot id + start ticks) already had an alert
    # keeps the earlier key, so a clock step neither duplicates nor "clears" it.
    by_ticks = {a.get("pid_ticks"): a for a in alerts if a["kind"] == "unsupervised_process" and a.get("pid_ticks")}
    taken = {a["key"] for a in alerts}
    for k, a in prev_alerts.items():
        cur = by_ticks.get(a.get("pid_ticks")) if a.get("kind") == "unsupervised_process" and a.get("pid_ticks") else None
        if cur is not None and cur["key"] != k and k not in taken:
            taken.discard(cur["key"])
            cur["key"] = k
            taken.add(k)

    # A capped scan is as incomplete as a refused one: what lies past the cap is not seen either.
    denied = set(fd_denied) | set(fd_capped_pids)
    # An unreadable or cut socket table hides listeners even from a complete fd scan.
    net_gap = set(getattr(ctx, "net_incomplete", set()))
    if denied or net_gap:
        have = {a["key"]: a for a in alerts}
        # States written before INFER-631 hold neither severity nor the listener's start time: take
        # both from the previous snapshot, which has them.
        endpoints = {(l["proto"], l["addr"], l["port"]) for l in lst}
        prev_snap_alerts, prev_starts = {}, {}
        try:
            prev_snap = json.loads(read(ctx.out + "/snapshot.json", STATE_LIMIT) or "{}")
            prev_snap_alerts = {a.get("key"): a for a in prev_snap.get("alerts", []) if isinstance(a, dict)}
            prev_starts = {p.get("pid"): p.get("start") for p in prev_snap.get("processes", []) if isinstance(p, dict)}
        except (ValueError, AttributeError, TypeError):
            pass
        for k, a in prev_alerts.items():
            if a.get("kind") not in ("unsupervised_process", "exposed_listener"):
                continue
            fd_gap = False
            table_gap = False
            unverified_protos = set()
            if a.get("kind") == "unsupervised_process":
                parts = k.rsplit(":", 2)
                protos = listen_protos(a)
                table_gap = bool(net_gap & protos)
            else:  # listener keys carry no start time: it is stored beside them
                # The socket table is read without fd access: a closed endpoint is evidence enough.
                # Only a completely read table proves it; otherwise the alert stays, unverified.
                proto, _, rest = k[len("listener:"):].partition(":")
                ep = rest.rsplit(":", 2)
                if len(ep) != 3 or not ep[1].isdigit():
                    continue
                table_gap = proto in net_gap
                # The socket's inode when recorded: a socket closed and reopened on the same
                # endpoint (by the same process) is a new socket and the old alert is closed.
                if not table_gap:
                    inodes = listener_inodes(a)
                    if inodes:
                        # Closed only when every socket seen behind the alert is gone.
                        if not any((proto, i) in sock_inodes for i in inodes):
                            continue
                    elif (proto, ep[0], int(ep[1])) not in endpoints:
                        continue
                parts = k.rsplit(":", 1)
                start = a.get("pid_start", prev_starts.get(int(parts[-1])) if parts[-1].isdigit() else None)
                parts.append(None if start is None else str(start))
            if len(parts) != 3 or not parts[1].isdigit():
                continue
            pid = int(parts[1])
            p = by_pid.get(pid)
            fd_gap = pid in denied
            # Unified incomplete-evidence rule (INFER-635): if any source this alert depends on was
            # incomplete in this run (fd scan of the holder or socket table of its protocol), the
            # alert cannot clear and keeps all earlier unverified metadata merged in.
            source_incomplete = fd_gap or table_gap
            # A process now supervised (its unit added to the policy) no longer warrants either alert.
            if not source_incomplete or p is None or p["supervised"]:
                continue
            # Same process only: boot id and start ticks (immune to clock steps) when recorded,
            # else the wall-clock start time of older states. A reused pid inherits nothing.
            if a.get("pid_ticks") is not None:
                if a["pid_ticks"] != proc_identity(ctx, p):
                    continue
            elif parts[2] is None or parts[2] != str(p["start"]):
                continue
            sev = (a.get("severity") or (prev_snap_alerts.get(k) or {}).get("severity")
                   or ("critical" if a.get("kind") == "exposed_listener" else "warning"))
            if a.get("kind") == "unsupervised_process":
                unverified_protos = protos if fd_gap else (protos & net_gap)
            if a.get("kind") == "exposed_listener":
                # The earlier sockets that the socket table has not proved closed.
                kept = [i for i in listener_inodes(a)
                        if table_gap or (proto, i) in sock_inodes]
            cur = have.get(k)
            if cur is not None:
                if a.get("kind") == "exposed_listener":
                    # Raised again on the sockets the scan could resolve: keep the earlier ones that the
                    # socket table has not proved closed, or a later close of the visible one "clears" it.
                    # An earlier alert without inodes (a state from before they were kept) or with a cut
                    # list does not say which sockets the refused part hides: the set stays incomplete,
                    # judged by the endpoint, until a complete scan raises the alert afresh.
                    if a.get("inodes_truncated") or cur.get("inodes_truncated") or not listener_inodes(a):
                        cur["inodes_truncated"] = True
                    else:
                        set_listener_inodes(cur, set(listener_inodes(cur)) | set(kept))
                if a.get("kind") == "unsupervised_process" and unverified_protos:
                    # Keep unverified listener protocols across both fd-scan and socket-table gaps so
                    # alternating gaps can never drop the listener metadata and clear the alert.
                    cur["listens"] = sorted(set(cur.get("listens") or []) | unverified_protos)
                # Still raised on what remains visible (e.g. its RSS), but the GPU or listener part
                # that made it critical may be the part the incomplete source hides: never downgrade.
                if sev == "critical" and cur["severity"] != "critical":
                    cur["severity"] = "critical"
                    cur["text"] += UNVERIFIED
                continue
            text = str(a.get("text", ""))
            if not text.endswith(UNVERIFIED):
                text += UNVERIFIED
            carried = {"key": k, "kind": a["kind"], "severity": sev, "text": text, "pid_ticks": proc_identity(ctx, p)}
            if a.get("kind") == "unsupervised_process" and unverified_protos:
                carried["listens"] = sorted(unverified_protos)
            if a.get("kind") == "exposed_listener":
                carried["pid_start"] = p["start"]
                if a.get("inodes_truncated"):
                    carried["inodes_truncated"] = True
                elif kept:
                    carried["inodes"] = kept
            alerts.append(carried)

    sess = sessions(ctx)
    tmux = [{"pid": p["pid"], "user": p["user"], "unit": p["unit"], "origin": p["origin"],
             "socket": p["cmd"]["flags"].get("-L") or p["cmd"]["flags"].get("-S"), "start": p["start"]}
            for p in all_procs if p["comm"] == TMUX_SERVER_COMM]  # servers only, not attached clients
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
        "oom_kills": ooms[-20:] if ooms else ooms,  # display only; alerts use every kill in the window
        "oom_kills_in_window": len(ooms) if ooms is not None else None,
        "sessions": sess,
        "tmux_servers": tmux,
        "cron": crontabs(ctx, uids),
        "user_units": user_units(ctx),
        "isolation": iso,
        "tailscale_serve": ts_serve,
        "restart_guard": restart_guard,
        "jobs": jobs_view(ledger_status, ledger),
        "evals": evals_view(ctx, any(p["cgroup"] == EVALS_CGROUP for p in all_procs)),
        "policy": {k: v for k, v in pol.items() if not k.startswith("_")},
    }


# ---------------------------------------------------------------- output


STATE_LIMIT = 16 << 20
MAX_ALERTS = 2000


def previous_alerts(ctx):
    try:
        prev = json.loads(read(ctx.out + "/alert-state.json", STATE_LIMIT) or "{}")
    except ValueError:
        return {}
    if not isinstance(prev, dict):
        return {}
    return {k: v for k, v in prev.items() if isinstance(k, str) and isinstance(v, dict)}


MAX_JOURNAL_LINES = 100
MAX_STATE_ALERTS = 20000


def write_atomic(path, text):
    tmp = path + ".tmp"
    # A fresh inode each time (a stale .tmp could carry an old ACL); never through a symlink.
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640)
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
    iso = s.get("isolation")
    if iso:
        # "blocked" only when every open was refused; anything else is shown per target.
        all_blocked = all(x["mem"] == "blocked" and x["environ"] == "blocked" for x in iso["probes"])
        if iso["opened"]:
            verdict = "OPEN: " + ", ".join(iso["opened"][:6])
        elif all_blocked and iso.get("ok"):
            verdict = "blocked for pid " + ", ".join(str(x["pid"]) for x in iso["probes"])
        elif all_blocked:
            # Every open refused, but the check is incomplete (an fd control failed or targets skipped).
            verdict = "inconclusive (blocked for pid %s; fd control %s; %d target(s) skipped)" % (
                ", ".join(str(x["pid"]) for x in iso["probes"]),
                "ok" if all(x.get("fd_list") for x in iso["probes"]) else "FAILED",
                iso.get("skipped_targets", 0))
        else:
            verdict = "inconclusive: " + ", ".join("pid %d mem=%s environ=%s" % (x["pid"], x["mem"], x["environ"])
                                                   for x in iso["probes"])
        lines.append("isolation: %s; memory/environ %s; fd scan refused for %d process(es)" % (
            "confined (%s)" % iso["profile"] if iso["confined"] else "NOT CONFINED (%s)" % iso["profile"],
            verdict, iso["fd_denied"]))
    ts = s.get("tailscale_serve")
    if isinstance(ts, dict):
        if ts.get("status") == "ok" and ts.get("ports"):
            parts = ["%d(%s)" % (e["port"], ",".join(e["modes"])) for e in ts["ports"]]
            lines.append("tailscale serve (from host-guard, nft does not apply): " + ", ".join(parts))
        elif ts.get("status") == "error":
            lines.append("tailscale serve: incomplete (%s)" % (ts.get("reason") or "error"))
    rg = s.get("restart_guard")
    if isinstance(rg, dict) and rg.get("status") == "ok":
        def days(t):
            return "%.1f d" % (max(0, rg["generated_at"] - t) / 86400)
        waits = ["%s (%s)" % (d["unit"], days(d["since"])) for d in rg["deferred"]]
        if rg["reboot_required_since"] is not None:
            waits.append("reboot of the M5 (%s)" % days(rg["reboot_required_since"]))
        lines.append("waiting for a planned restart: %s; %s" % (
            ", ".join(waits) or "nothing", "held back by " + ", ".join(rg["busy"]) if rg["busy"] else "M5 idle"))
    elif isinstance(rg, dict) and rg.get("status") == "error":
        lines.append("waiting for a planned restart: unknown (%s)" % rg["reason"])
    jobs = s.get("jobs") or {}
    if jobs.get("status") == "ok":
        def entry(r, what, t):
            return "%s %s GiB%s" % (r["project"], "?" if r["mem_gib"] is None else r["mem_gib"],
                                    "" if t is None else " %s %s" % (what, time.strftime("%Y-%m-%dT%H:%MZ", time.gmtime(t))))
        lines.append("heavy jobs: running %s; waiting %s%s" % (
            ", ".join(entry(r, "until", r["deadline"]) for r in jobs["running"]) or "none",
            ", ".join(entry(r, "since", r["enqueued_at"]) for r in jobs["queue"]) or "none",
            " (reason: %s)" % jobs["blocked"] if jobs["queue"] and jobs["blocked"] else ""))
    elif jobs.get("status") in ("stale", "error"):
        lines.append("heavy jobs: unknown (queue ledger %s)" % jobs["status"])
    evals = s.get("evals") or {}
    if evals.get("status") == "ok":
        lines.append("eval queue%s: %s%s" % (
            " (paused)" if evals["paused"] else "",
            ", ".join("%s %s" % (p["name"], p["state"]) for p in evals["plans"]) or "empty",
            "; planned: unknown" if evals["planned"] is None else "".join("; %s at %s" % (
                p["action"], time.strftime("%Y-%m-%dT%H:%MZ", time.gmtime(p["at"]))) for p in evals["planned"])))
    elif evals.get("status") == "error":
        lines.append("eval queue: unknown")
    if s["sessions"]:
        lines.append("sessions:")
        for x in s["sessions"]:
            lines.append("  %s %s %s from %s since %s" % (x["id"], x["user"], x["service"], x["remote_host"], x["since"]))
    return "\n".join(lines) + "\n"


def write_outputs(ctx, snap):
    os.makedirs(ctx.out, exist_ok=True)
    pol = snap["policy"]
    if len(snap["alerts"]) > MAX_ALERTS:  # bound the published list; transitions use all of them
        snap["_all_alerts"] = snap["alerts"]
        # Critical alerts first (stable sort), so the owner push (notify.py) never loses one.
        snap["alerts"] = sorted(snap["alerts"], key=lambda a: a.get("severity") != "critical")
        snap["alerts"] = snap["alerts"][:MAX_ALERTS] + [{"key": "alerts-truncated", "kind": "observer",
                                                         "severity": "warning", "text": "more than %d alerts; rest omitted" % MAX_ALERTS}]
    all_alerts = snap.pop("_all_alerts", None)
    # The text report is embedded in the JSON, so one atomic file carries both consistently.
    snap["summary_text"] = summary_text(snap)
    write_atomic(ctx.out + "/snapshot.json", json.dumps(snap, indent=1, sort_keys=True) + "\n")
    write_atomic(ctx.out + "/snapshot.txt", snap["summary_text"])
    if all_alerts is not None:
        snap["_all_alerts"] = all_alerts
    # Alert transitions: logged once when raised and once when cleared.
    state_path = ctx.out + "/alert-state.json"
    active = previous_alerts(ctx)
    # Transitions use every alert of this run, never a truncated list (nothing is cleared that is
    # still active).
    # Bounded (the state file stays far below STATE_LIMIT); "alerts-truncated" is itself an alert.
    now_keys = {a["key"]: a for a in snap.pop("_all_alerts", snap["alerts"])[:MAX_STATE_ALERTS]}
    if len(snap["alerts"]) > MAX_ALERTS:
        now_keys["alerts-truncated"] = snap["alerts"][-1]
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
    for e in events[:MAX_JOURNAL_LINES]:
        prio = 3 if e.get("severity") == "critical" else 4 if e["event"] == "raised" else 6
        print("<%d>m5-observe %s %s: %s" % (prio, e["event"], label(e.get("kind"), 40),
                                            str(e.get("text")).replace("\n", "?").replace("\r", "?")), flush=True)
    if len(events) > MAX_JOURNAL_LINES:
        print("<4>m5-observe %d more alert transitions; see alerts.jsonl" % (len(events) - MAX_JOURNAL_LINES), flush=True)
    write_atomic(state_path, json.dumps({k: {"kind": a["kind"], "severity": a.get("severity"), "text": a["text"],
                                           **{f: a[f] for f in ("pid_start", "pid_ticks", "proof", "inodes", "inodes_truncated", "listens") if f in a}}
                                      for k, a in now_keys.items()}))
    hist = {"t": snap["generated_at"], "mem_avail_gib": snap["memory"]["available_gib"],
            "swap_gib": snap["memory"]["swap_used_gib"],
            "gtt_gib": [g["gtt_used_gib"] for g in snap["gpu"]],
            "unsupervised": [[p["pid"], p["comm"], p["user"], p["rss_mib"]] for p in snap["processes"]
                             if not p["supervised"] and p["rss_mib"] >= 256][:12],
            "alerts": sorted(now_keys)[:20]}
    _append_capped(ctx.out + "/history.jsonl", [json.dumps(hist, sort_keys=True)], int(pol["history_lines"]))


LOG_READ_LIMIT = 16 << 20  # several copies of this fit well inside the unit's 256 MB


def _read_tail(path, limit):
    """Last `limit` bytes of a file, starting at a line boundary; (text, file size)."""
    try:
        with open(path, "rb") as f:
            size = os.fstat(f.fileno()).st_size
            f.seek(max(0, size - limit))
            data = f.read(limit)
    except OSError:
        return "", 0
    if size > limit:
        nl = data.find(b"\n")
        data = data[nl + 1:] if nl >= 0 else b""
    return data.decode("utf-8", "replace"), size


def _append_capped(path, lines, cap):
    """Append lines; rewrite with the newest `cap` lines once the line count passes 110 % of cap or
    the file reaches the read limit, so neither bound can be outgrown."""
    old_text, size = _read_tail(path, LOG_READ_LIMIT)
    old = old_text.splitlines()
    # An interrupted append leaves a partial last record: drop it and rewrite, never append to it.
    torn = bool(old_text) and not old_text.endswith("\n")
    if torn:
        old = old[:-1]
    if torn or not old or len(old) + len(lines) > cap * 1.1 or size >= LOG_READ_LIMIT:
        write_atomic(path, "\n".join((old + lines)[-cap:]) + "\n")
    else:
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o640)
        with os.fdopen(fd, "a") as f:
            f.write("\n".join(lines) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--show", action="store_true")
    ap.add_argument("--check-policy", action="store_true")
    ap.add_argument("--root", default="")
    ap.add_argument("--out", default="/var/lib/m5-observe")
    ap.add_argument("--now", type=float, default=None)
    a = ap.parse_args()
    ctx = Ctx(a.root.rstrip("/"), a.out.rstrip("/"), a.now if a.now is not None else time.time())
    if a.check_policy:
        pol = load_policy(ctx)
        if "_policy_error" in pol:
            print(pol["_policy_error"], file=sys.stderr)
            return 1
        return 0
    if a.show:
        try:  # may run as root (installer): never through a symlink, never a special file, bounded
            fd = os.open(ctx.out + "/snapshot.txt", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as f:
                text = f.read(1 << 20).decode("utf-8", "replace") if stat.S_ISREG(os.fstat(f.fileno()).st_mode) else None
        except OSError:
            text = None
        if text is None:
            print("no snapshot in %s" % ctx.out, file=sys.stderr)
            return 1
        sys.stdout.write(text)
        return 0
    # Startup gate (INFER-631): with both capabilities, never scan anything unless this process runs
    # under its own AppArmor profile in enforce mode (complain mode or a missing profile would let
    # it read other processes' memory). Refusing leaves the snapshot to go stale, which the
    # notifier pushes as observer-stale.
    label_now = confinement(ctx)
    if not is_collector_label(label_now):
        print("<2>m5-observe refusing to collect: not confined by %s in enforce mode (label %s)"
              % (COLLECTOR_PROFILE, label(label_now, 80) if label_now else "none"))
        return 3
    os.umask(0o027)
    write_outputs(ctx, collect(ctx))
    return 0


if __name__ == "__main__":
    sys.exit(main())
