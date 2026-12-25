#!/usr/bin/python3 -I
"""m5-jobd: the M5 heavy-job queue and shared memory ceiling (INFER-604). Runbook: docs/m5-jobs.md.

Every heavy batch job on the M5 runs inside one top-level slice, m5jobs.slice, whose MemoryMax
(JOBS_MAX) the kernel enforces for all jobs together. This daemon only decides ORDER and WHEN:
it hands out a small number of job slots (default one), starts queued jobs through PID 1 as
hardened transient units, grants slot leases to the root krutrok dispatcher, and lets the
gateway hold a GPU window. It never preempts a running job.

Contract (INFER-604 v3.1):
  * Identity is the socket peer's uid (SO_PEERCRED), never a field of the request.
  * A job starts only if a slot is free, no window hold is active, the jobs' declared memory
    stays within JOBS_MAX, and MemAvailable - CmaFree - gateway start leases - unused job
    reservations - F >= m_J. The slice's memory.max must equal JOBS_MAX (fail closed).
  * Start fence with the gateway (Dekker): the job is first published as `starting` in the
    ledger, then the gateway's start leases and memory are read again; only then PID 1 starts it.
  * No caller argv reaches ExecStart, the journal or the ledger: argv goes to a per-job spec file
    that PID 1 bind-mounts read-only into the job's empty /run.
  * Fail closed for jobs: when anything needed for a decision is unreadable, nothing starts.

Content-blind: the ledger and log lines carry project names, ids, sizes and times only.
"""

import argparse
import errno
import json
import math
import os
import pwd
import glob
import re
import selectors
import signal
import socket
import stat
import struct
import subprocess
import sys
import time
import uuid

SCHEMA_POLICY = "m5-jobs-policy/v1"
SCHEMA_STATE = "m5-jobs-state/v1"
SCHEMA_LEDGER = "m5-jobs-ledger/v1"
GIB = 1 << 30
MIB = 1 << 20
FRAME_MAX = 32 * 1024
LOG_MAX = 24 * 1024
CONN_DEADLINE_S = 2.0
CONN_PER_UID = 4
CONN_TOTAL = 64
ARGS_MAX = 256
ARG_BYTES_MAX = 4096
ARGS_TOTAL_MAX = 16 * 1024
FINISHED_KEEP = 200
FINISHED_MAX_AGE_S = 7 * 86400
LAUNCH_GRACE_S = 30
NAME_RE = re.compile(r"^[a-z][a-z0-9]{0,23}$")
ACCOUNT_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
WORKDIR_RE = re.compile(r"^/var/lib/m5-jobs/work/[a-z][a-z0-9]{0,23}$")
GATEWAY_LEASES_SCHEMA = "home-gateway-start-leases/v1"
MEM_MIN_BYTES = 256 * MIB
UNIT_RE = re.compile(r"^[A-Za-z0-9@_.:-]{1,200}\.service$")
INVOCATION_RE = re.compile(r"^[0-9a-f]{32}$")
JOB_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
HOLD_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
ACTIVE_JOB_STATES = ("starting", "running", "cancelling")
LIVE_UNIT_STATES = ("active", "activating", "reloading", "deactivating")
# What this daemon guarantees to its clients, answered by `queue`. The krutrok render installer
# requires "lease-holder-kept" and "queue-leases" (INFER-622).
FEATURES = ("lease-holder-kept", "client-hold-id", "can-submit", "queue-leases")
STOP_RETRY_S = 30
HOLDS_MAX = 16
EXEC_HELPER = "/usr/local/libexec/m5-jobs/m5job-exec.py"
SPEC_IN_JOB = "/run/m5job-spec.json"
JOB_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"


def log(msg):
    """One content-blind journal line (stdout goes to the journal)."""
    print("m5-jobd: " + msg, flush=True)


def uuid7():
    ms = int(time.time() * 1000) & ((1 << 48) - 1)
    rnd = int.from_bytes(os.urandom(10), "big")
    val = (ms << 80) | (0x7 << 76) | (((rnd >> 62) & 0xFFF) << 64) | (0b10 << 62) | (rnd & ((1 << 62) - 1))
    return str(uuid.UUID(int=val))


# ------------------------------------------------------------------------------------ policy


class PolicyError(Exception):
    pass


def _num(v, lo, hi, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not (lo <= v <= hi):
        raise PolicyError("%s must be a number in [%s, %s]" % (what, lo, hi))
    return v


def _int(v, lo, hi, what):
    if isinstance(v, bool) or not isinstance(v, int) or not (lo <= v <= hi):
        raise PolicyError("%s must be a whole number in [%s, %s]" % (what, lo, hi))
    return v


def _abs_path(v, what):
    if not isinstance(v, str) or not v.startswith("/") or "\0" in v or len(v) > 255:
        raise PolicyError("%s must be an absolute path" % what)
    if os.path.normpath(v) != v or "//" in v:
        raise PolicyError("%s must be a normalized path" % what)
    return v


def parse_policy(obj):
    """Validate policy.json; returns a normalized dict or raises PolicyError (never guesses)."""
    if not isinstance(obj, dict) or obj.get("schema") != SCHEMA_POLICY:
        raise PolicyError("schema must be %s" % SCHEMA_POLICY)
    known = {"schema", "jobs_max_gib", "floor_gib", "global_slots", "max_queued_per_project", "owner_aging_hours",
             "max_hold_hours", "readers", "window_clients", "projects", "leases"}
    extra = sorted(set(obj) - known)
    if extra:
        raise PolicyError("unknown keys: " + ", ".join(extra[:10]))
    pol = {
        "jobs_max_bytes": _int(obj.get("jobs_max_gib", 40), 1, 120, "jobs_max_gib") * GIB,
        "floor_bytes": _int(obj.get("floor_gib", 20), 4, 64, "floor_gib") * GIB,
        "global_slots": _int(obj.get("global_slots", 1), 1, 8, "global_slots"),
        "max_queued_per_project": _int(obj.get("max_queued_per_project", 10), 1, 100, "max_queued_per_project"),
        "owner_aging_s": int(_num(obj.get("owner_aging_hours", 6), 0, 72, "owner_aging_hours") * 3600),
        "max_hold_s": int(_num(obj.get("max_hold_hours", 4), 0.1, 24, "max_hold_hours") * 3600),
        "readers": [], "window_clients": [], "projects": {}, "leases": {},
    }
    for key in ("readers", "window_clients"):
        v = obj.get(key, [])
        if not isinstance(v, list) or not all(isinstance(x, str) and ACCOUNT_RE.match(x) for x in v):
            raise PolicyError("%s must be a list of account names" % key)
        pol[key] = list(v)
    projects = obj.get("projects", {})
    if not isinstance(projects, dict):
        raise PolicyError("projects must be an object")
    owners, accounts, workdirs = 0, set(), set()
    for name, p in projects.items():
        if not NAME_RE.match(name):
            raise PolicyError("bad project name %r" % name[:30])
        if not isinstance(p, dict):
            raise PolicyError("project %s must be an object" % name)
        pk = {"account", "class", "max_mem_gib", "max_runtime_hours", "max_running", "shm_mib", "tasks_max",
              "cpu_quota_pct", "workdir", "commands"}
        extra = sorted(set(p) - pk)
        if extra:
            raise PolicyError("project %s: unknown keys %s" % (name, ", ".join(extra)))
        acct = p.get("account")
        if not isinstance(acct, str) or not ACCOUNT_RE.match(acct) or acct == "root":
            raise PolicyError("project %s: bad account" % name)
        if acct in accounts:
            raise PolicyError("project %s: account %s already used by another project" % (name, acct))
        accounts.add(acct)
        cls = p.get("class", "project")
        if cls not in ("project", "owner"):
            raise PolicyError("project %s: class must be project or owner" % name)
        owners += cls == "owner"
        max_mem = _int(p.get("max_mem_gib"), 1, 120, "project %s max_mem_gib" % name) * GIB
        if max_mem > pol["jobs_max_bytes"]:
            raise PolicyError("project %s: max_mem_gib exceeds jobs_max_gib" % name)
        cmds = p.get("commands")
        if not isinstance(cmds, dict) or not cmds:
            raise PolicyError("project %s: commands must be a non-empty object" % name)
        commands = {}
        for c, spec in cmds.items():
            if not NAME_RE.match(c) or not isinstance(spec, dict) or set(spec) - {"exe"}:
                raise PolicyError("project %s: bad command %r" % (name, c[:30]))
            commands[c] = {"exe": _abs_path(spec.get("exe"), "project %s command %s exe" % (name, c))}
        workdir = _abs_path(p.get("workdir", "/var/lib/m5-jobs/work/" + name), "project %s workdir" % name)
        if not WORKDIR_RE.match(workdir):
            raise PolicyError("project %s: workdir must be a direct child of /var/lib/m5-jobs/work/ (INFER-604 §8)" % name)
        if workdir in workdirs:
            raise PolicyError("project %s: workdir %s already used by another project" % (name, workdir))
        workdirs.add(workdir)
        pol["projects"][name] = {
            "account": acct, "class": cls, "max_mem_bytes": max_mem,
            "max_runtime_s": int(_num(p.get("max_runtime_hours"), 0.05, 48, "project %s max_runtime_hours" % name) * 3600),
            "max_running": _int(p.get("max_running", 1), 1, 8, "project %s max_running" % name),
            "shm_bytes": _int(p.get("shm_mib", 512), 16, 8192, "project %s shm_mib" % name) * MIB,
            "tasks_max": _int(p.get("tasks_max", 512), 16, 4096, "project %s tasks_max" % name),
            "cpu_quota_pct": _int(p.get("cpu_quota_pct", 1200), 50, 1600, "project %s cpu_quota_pct" % name),
            "workdir": workdir, "commands": commands,
        }
    if owners > 1:
        raise PolicyError("at most one project may have class owner")
    leases = obj.get("leases", {})
    if not isinstance(leases, dict):
        raise PolicyError("leases must be an object")
    for name, l in leases.items():
        if not NAME_RE.match(name) or name in pol["projects"]:
            raise PolicyError("bad or duplicate lease name %r" % name[:30])
        if not isinstance(l, dict) or set(l) - {"unit", "max_mem_gib", "max_runtime_hours"}:
            raise PolicyError("lease %s: bad keys" % name)
        unit = l.get("unit")
        if not isinstance(unit, str) or not UNIT_RE.match(unit):
            raise PolicyError("lease %s: bad unit" % name)
        max_mem = _int(l.get("max_mem_gib"), 1, 120, "lease %s max_mem_gib" % name) * GIB
        if max_mem > pol["jobs_max_bytes"]:
            raise PolicyError("lease %s: max_mem_gib exceeds jobs_max_gib" % name)
        pol["leases"][name] = {
            "unit": unit, "max_mem_bytes": max_mem,
            "max_runtime_s": int(_num(l.get("max_runtime_hours"), 0.05, 48, "lease %s max_runtime_hours" % name) * 3600),
        }
    return pol


def load_policy(path):
    with open(path, "rb") as f:
        raw = f.read(256 * 1024 + 1)
    if len(raw) > 256 * 1024:
        raise PolicyError("policy.json is too large")
    try:
        return parse_policy(json.loads(raw))
    except ValueError as e:
        raise PolicyError("policy.json is not JSON: %s" % e) from None


# -------------------------------------------------------------------------- pure scheduling


def active_items(state):
    """Jobs and leases that hold a slot and memory: running/starting/cancelling jobs, granted leases."""
    out = [j for j in state["jobs"] if j["state"] in ACTIVE_JOB_STATES]
    out += [l for l in state["leases"] if l["state"] == "granted"]
    return out


def bucket_of(item):
    return item["project"]


def pick_candidate(state, pol, now):
    """The single next job or lease to try, by the INFER-604 total order, or None.

    1. Eligible = queued, and its project/lease bucket is below its running cap.
    2. Each bucket's FIFO head (by seq). The owner head competes with the oldest project head:
       the owner wins when owner.enqueued_at - aging <= min(project head enqueued_at).
    3. Otherwise project heads are ordered round-robin: (bucket's last start seq, head seq).
    The result is the strict head for memory: callers start nothing else when it does not fit.
    """
    running = {}
    for it in active_items(state):
        running[bucket_of(it)] = running.get(bucket_of(it), 0) + 1
    heads = {}
    for it in sorted([j for j in state["jobs"] if j["state"] == "queued"] +
                     [l for l in state["leases"] if l["state"] == "queued"], key=lambda x: x["seq"]):
        b = bucket_of(it)
        cap = pol["projects"][b]["max_running"] if b in pol["projects"] else 1
        if running.get(b, 0) >= cap or b in heads:
            continue
        heads[b] = it
    if not heads:
        return None
    owner = [h for h in heads.values() if h.get("class") == "owner"]
    projects = [h for h in heads.values() if h.get("class") != "owner"]
    if owner:
        o = owner[0]
        if not projects or o["enqueued_at"] - pol["owner_aging_s"] <= min(p["enqueued_at"] for p in projects):
            return o
    last = state.get("last_start_seq", {})
    return min(projects, key=lambda h: (last.get(bucket_of(h), -1), h["seq"]))


def fit_check(state, pol, mem, cand, now):
    """Why the candidate may not start now (a short reason), or None when it fits.

    mem: {"available", "cma_free", "slice_max", "slice_anon_shmem", "slice_populated", "gateway_lease_bytes",
    "gateway_unknown"} with None for anything unreadable.
    """
    if any(h["expires_at"] > now for h in state["holds"]):
        return "window_hold"
    if mem.get("host_guard_lift") is not False:
        # m5-host-guard lift: login caps are off until restore succeeds (unknown also waits).
        return "host_guard_lift"
    act = active_items(state)
    if len(act) >= pol["global_slots"]:
        return "no_free_slot"
    declared = sum(i["mem_bytes"] for i in act)
    if declared + cand["mem_bytes"] > pol["jobs_max_bytes"]:
        return "jobs_max"
    if mem.get("slice_max") != pol["jobs_max_bytes"]:
        return "slice_memory_max_mismatch"
    if mem.get("gateway_unknown"):
        return "gateway_start_unknown"
    for k in ("available", "cma_free", "slice_anon_shmem", "slice_populated", "gateway_lease_bytes"):
        if mem.get(k) is None:
            return "memory_unreadable"
    if not act and mem["slice_populated"]:
        return "slice_unexpectedly_populated"  # something the queue does not track runs in the slice
    unused = max(0, declared - mem["slice_anon_shmem"])
    free = mem["available"] - mem["cma_free"] - mem["gateway_lease_bytes"] - unused - pol["floor_bytes"]
    if free < cand["mem_bytes"]:
        return "host_memory"
    return None


# --------------------------------------------------------------------------- host readers


class Host:
    """Reads the host (prefix `root` for tests) and runs systemd tools (paths injectable for tests)."""

    def __init__(self, args):
        self.root = args.root
        self.cg = args.root + "/sys/fs/cgroup"
        self.systemd_run = args.systemd_run
        self.systemctl = args.systemctl
        self.setfacl = args.setfacl
        self.journalctl = args.journalctl
        self.gateway_leases = args.gateway_leases
        # A --root test run reads the marker below its fake root unless told otherwise.
        self.lift_marker = args.lift_marker if args.lift_marker is not None else args.root + CANONICAL_LIFT_MARKER
        self.trusted_uid = args.trusted_uid

    def p(self, path):
        return self.root + path

    def read(self, path, limit=1 << 20):
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return None
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) and not path.startswith(self.cg) and not path.startswith(self.p("/proc")):
                return None
            data = os.read(fd, limit + 1)
            return None if len(data) > limit else data.decode("utf-8", "replace")
        except OSError:
            return None
        finally:
            os.close(fd)

    def boot_id(self):
        t = self.read(self.p("/proc/sys/kernel/random/boot_id"), 128)
        return t.strip() if t else "unknown"

    def meminfo(self):
        t = self.read(self.p("/proc/meminfo"), 64 * 1024)
        out = {"available": None, "cma_free": 0}
        if t is None:
            return out
        for line in t.splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                if parts[0] == "MemAvailable:":
                    out["available"] = int(parts[1]) * 1024
                elif parts[0] == "CmaFree:":
                    out["cma_free"] = int(parts[1]) * 1024
        return out

    def cg_read(self, rel, name):
        return self.read("%s/%s/%s" % (self.cg, rel, name), 64 * 1024)

    def slice_memory(self):
        """(memory.max bytes | None, anon+shmem bytes | None, populated bool | None) of m5jobs.slice."""
        mx = self.cg_read("m5jobs.slice", "memory.max")
        st = self.cg_read("m5jobs.slice", "memory.stat")
        ev = self.cg_read("m5jobs.slice", "cgroup.events")
        smax = None
        if mx is not None and mx.strip().isdigit():
            smax = int(mx.strip())
        used = None
        if st is not None:
            vals = {}
            for line in st.splitlines():
                k, _, v = line.partition(" ")
                if v.strip().isdigit():
                    vals[k] = int(v)
            if "anon" in vals and "shmem" in vals:
                used = vals["anon"] + vals["shmem"]
        return smax, used, populated(ev)

    def unit_populated(self, rel):
        """True/False for a cgroup below m5jobs.slice, None when unknown. A missing cgroup directory
        (PID 1 removes it once a unit has stopped and emptied) is False only while the slice itself
        reads fine; any other error or a malformed file is None (callers keep the slot)."""
        path = "%s/%s/cgroup.events" % (self.cg, rel)
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return False if populated(self.cg_read("m5jobs.slice", "cgroup.events")) is not None else None
        except OSError:
            return None
        try:
            return populated(os.read(fd, 64 * 1024).decode("utf-8", "replace"))
        except OSError:
            return None
        finally:
            os.close(fd)

    def host_guard_lift(self):
        """True while m5-host-guard has login caps lifted (its root-owned marker exists, or a lift
        drop-in is in place, e.g. from a guard version without the marker), None if unclear."""
        try:
            if glob.glob(self.p("/run/systemd/system/user-*.slice.d/99-m5-host-guard-lift.conf")):
                return True
        except OSError:
            return None
        try:
            st = os.lstat(self.lift_marker)
        except FileNotFoundError:
            return False
        except OSError:
            return None
        # Only a root-owned regular file counts; anything else is suspicious, so wait as well.
        return True if stat.S_ISREG(st.st_mode) and st.st_uid == 0 else None

    def gateway_start_leases(self, now):
        """(bytes held by live gateway cold-start leases, any unknown budget). Absent file = none."""
        try:
            fd = os.open(self.gateway_leases, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return 0, False
        except OSError:
            return 0, True
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > 64 * 1024:
                return 0, True
            doc = json.loads(os.read(fd, 64 * 1024 + 1))
        except (OSError, ValueError):
            return 0, True
        finally:
            os.close(fd)
        # Schema (written by the gateway, INFER-604 PR 2; docs/m5-jobs.md):
        # {"schema": "home-gateway-start-leases/v1",
        #  "leases": [{"model": str, "budget_bytes": int >= 0 | "unknown", "expires_at_ms": int}]}
        # Anything else fails closed (treated as an unknown cold start).
        if (not isinstance(doc, dict) or doc.get("schema") != GATEWAY_LEASES_SCHEMA
                or not isinstance(doc.get("leases"), list)):
            return 0, True
        total, unknown = 0, False
        for l in doc["leases"]:
            if not isinstance(l, dict):
                return 0, True
            exp = l.get("expires_at_ms")
            if isinstance(exp, bool) or not isinstance(exp, (int, float)) or not math.isfinite(exp):
                return 0, True
            if exp / 1000.0 <= now:
                continue
            b = l.get("budget_bytes")
            if b == "unknown":
                unknown = True
            elif isinstance(b, int) and not isinstance(b, bool) and b >= 0:
                total += b
            else:
                return 0, True
        return total, unknown

    def systemd_version(self):
        """PID 1's systemd major version (cached), or None when it cannot be read."""
        if getattr(self, "_systemd_version", None) is None:
            rc, out, _ = self.run([self.systemctl, "--version"])
            m = re.match(r"systemd (\d+)\b", out) if rc == 0 else None
            self._systemd_version = int(m.group(1)) if m else None
        return self._systemd_version

    def run(self, argv, timeout=10, capture=True):
        env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C", "SYSTEMD_PAGER": "", "SYSTEMD_COLORS": "0"}
        try:
            r = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=capture, timeout=timeout, env=env)
            return r.returncode, (r.stdout or b"").decode("utf-8", "replace"), (r.stderr or b"").decode("utf-8", "replace")
        except (OSError, subprocess.TimeoutExpired) as e:
            return 127, "", type(e).__name__

    def run_tail(self, argv, keep, timeout=2.0, read_max=8 * MIB):
        """Run argv and keep only the last `keep` bytes of stdout (bounded memory, bounded read)."""
        env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C", "SYSTEMD_PAGER": "", "SYSTEMD_COLORS": "0"}
        try:
            pr = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        except OSError:
            return 127, b""
        buf, total, end, capped = b"", 0, time.monotonic() + timeout, False
        try:
            os.set_blocking(pr.stdout.fileno(), False)
            with selectors.DefaultSelector() as sel:
                sel.register(pr.stdout, selectors.EVENT_READ)
                while True:
                    if total >= read_max:
                        capped = True  # enough read: what we keep is the newest `keep` bytes so far
                        break
                    left = end - time.monotonic()
                    if left <= 0 or not sel.select(left):
                        break
                    try:
                        chunk = os.read(pr.stdout.fileno(), 64 * 1024)
                    except BlockingIOError:
                        continue
                    if not chunk:
                        break
                    total += len(chunk)
                    buf = (buf + chunk)[-keep:]
        except OSError:
            pass
        finally:
            if pr.poll() is None:
                pr.kill()
            pr.stdout.close()
            try:
                rc = pr.wait(timeout=1)
            except subprocess.TimeoutExpired:
                rc = 124
        if total > keep and b"\n" in buf:
            buf = buf.split(b"\n", 1)[1]  # drop the partial oldest line
        return (0 if capped else rc), buf

    def unit_show(self, unit):
        rc, out, _ = self.run([self.systemctl, "show", "--property=LoadState,ActiveState,SubState,Result,InvocationID,ExecMainStatus",
                               "--", unit])
        if rc != 0:
            return None
        props = {}
        for line in out.splitlines():
            k, _, v = line.partition("=")
            props[k] = v
        return props

    def acl(self, path, spec):
        rc, _, err = self.run([self.setfacl, "-m", spec, "--", path])
        if rc != 0:
            raise OSError("setfacl failed on %s: %s" % (os.path.basename(path), err.strip()[:120]))

    def secure_chain(self, path, leaf_uid=None, leaf_kind="dir"):
        """None when `path` (host path) is safe: every ancestor a real directory owned by the trusted
        uid and not group/world-writable; the leaf not a symlink, owned by leaf_uid (dir) or the
        trusted uid and not group/world-writable (file). Otherwise a short reason."""
        full = self.p(path)
        parts = [x for x in path.split("/") if x]
        cur = self.root or "/"
        for i, part in enumerate(parts):
            cur = os.path.join(cur, part)
            try:
                st = os.lstat(cur)
            except OSError:
                return "missing " + "/" + "/".join(parts[:i + 1])
            if stat.S_ISLNK(st.st_mode):
                return "symlink in path"
            last = i == len(parts) - 1
            if not last:
                if not stat.S_ISDIR(st.st_mode) or st.st_uid != self.trusted_uid or st.st_mode & 0o022:
                    return "unsafe ancestor /" + "/".join(parts[:i + 1])
            elif leaf_kind == "dir":
                if not stat.S_ISDIR(st.st_mode) or (leaf_uid is not None and st.st_uid != leaf_uid):
                    return "workdir not a directory owned by the project account"
                if st.st_mode & 0o027:
                    return "workdir is group-writable or open to others (want 0750 or tighter)"
            else:
                if not stat.S_ISREG(st.st_mode) or st.st_uid != self.trusted_uid or st.st_mode & 0o022 \
                        or not st.st_mode & 0o111:
                    return "executable not a trusted, non-writable regular file"
        return None if full else "empty path"


def write_all(fd, data):
    """os.write until every byte is written (a short write must never pass as a complete file)."""
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        if n <= 0:
            raise OSError(errno.EIO, "short write")
        view = view[n:]


def populated(events_text):
    if events_text is None:
        return None
    for line in events_text.splitlines():
        k, _, v = line.partition(" ")
        if k == "populated":
            return v.strip() == "1"
    return None


# ---------------------------------------------------------------------------------- daemon


ACCOUNT_OVERRIDES = {}  # test seam (--account-map); empty in production


def account_uid(name):
    """uid of an account, or None when it does not exist."""
    if name in ACCOUNT_OVERRIDES:
        return ACCOUNT_OVERRIDES[name]
    try:
        return pwd.getpwnam(name).pw_uid
    except KeyError:
        return None


class Daemon:
    def __init__(self, args, pol):
        self.args, self.pol, self.host = args, pol, Host(args)
        self.state_path = os.path.join(args.state_dir, "state.json")
        self.run_dir = args.run_dir
        self.ledger_path = os.path.join(args.run_dir, "public", "ledger.json")
        self.sock_path = os.path.join(args.run_dir, "sock", "jobd.sock")
        self.spool = os.path.join(args.run_dir, "spool")
        self.boot_id = self.host.boot_id()
        self.privileged_uid = args.privileged_uid
        self.accounts = {}  # uid -> project name
        self.uid_of = {}    # account -> uid
        for name, p in pol["projects"].items():
            uid = account_uid(p["account"])
            if uid is None:
                log("project %s: account does not exist; its jobs are refused" % name)
                continue
            if uid == self.privileged_uid:
                raise SystemExit("m5-jobd: project %s maps to the privileged uid; refusing to start" % name)
            self.accounts[uid] = name
            self.uid_of[p["account"]] = uid
        self.readers = {u for u in (account_uid(a) for a in pol["readers"]) if u is not None}
        self.window_uids = {self.privileged_uid} | {u for u in (account_uid(a) for a in pol["window_clients"])
                                                    if u is not None}
        self.state = self.load_state()
        self.dirty = True
        self.last_ledger = 0.0
        self.last_ledger_text = None
        self.stop = False
        self.kick = False
        self.after_save = []  # (unit to reset-failed | None, job id whose spool to drop) once saved

    # ---------------------------------------------------------------- state

    def empty_state(self):
        return {"schema": SCHEMA_STATE, "boot_id": self.boot_id, "seq": 0, "jobs": [], "leases": [], "holds": [],
                "last_start_seq": {}}

    def load_state(self):
        try:
            with open(self.state_path, "rb") as f:
                st = json.loads(f.read(16 << 20))
        except FileNotFoundError:
            return self.empty_state()
        except (OSError, ValueError) as e:
            # Fail closed: an unreadable queue must not be silently replaced (operator decides).
            raise SystemExit("m5-jobd: cannot read %s (%s); refusing to start" % (self.state_path, type(e).__name__))
        if not isinstance(st, dict) or st.get("schema") != SCHEMA_STATE:
            raise SystemExit("m5-jobd: %s has an unknown schema; refusing to start" % self.state_path)
        for k in ("jobs", "leases", "holds"):
            st.setdefault(k, [])
        st.setdefault("last_start_seq", {})
        st.setdefault("seq", 0)
        if st.get("boot_id") != self.boot_id:
            # Host reboot: nothing that was starting or running survives; never rerun it.
            now = time.time()
            for j in st["jobs"]:
                if j["state"] in ACTIVE_JOB_STATES:
                    j.update(state="failed", result="host_reboot", ended_at=now)
            st["leases"] = []  # leases are bound to a dispatcher run of the old boot
            st["holds"] = []
            st["boot_id"] = self.boot_id
            log("new boot: running jobs marked failed (host_reboot); queued jobs kept")
        return st

    def save_state(self):
        tmp = self.state_path + ".tmp"
        data = json.dumps(self.state, sort_keys=True).encode()
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        try:
            write_all(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, self.state_path)
        dfd = os.open(os.path.dirname(self.state_path), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)

    def next_seq(self):
        self.state["seq"] += 1
        return self.state["seq"]

    # --------------------------------------------------------------- ledger

    def ledger(self, now):
        smax, used, pop = self.host.slice_memory()
        act = active_items(self.state)
        running = [{"kind": "job", "id": j["id"], "project": j["project"], "class": j["class"], "state": j["state"],
                    "mem_bytes": j["mem_bytes"], "started_at": j.get("started_at"), "deadline": j.get("deadline"),
                    "unit": j.get("unit")}
                   for j in act if "lease" not in j]
        running += [{"kind": "lease", "id": l["id"], "project": l["project"], "class": "project", "state": l["state"],
                     "mem_bytes": l["mem_bytes"], "started_at": l.get("granted_at"), "deadline": l.get("deadline"),
                     "slice": "m5jobs-%s.slice" % l["project"]}
                    for l in act if "lease" in l]
        queued = sorted([j for j in self.state["jobs"] if j["state"] == "queued"] +
                        [l for l in self.state["leases"] if l["state"] == "queued"], key=lambda x: x["seq"])
        return {
            "schema": SCHEMA_LEDGER, "generated_at": now, "boot_id": self.boot_id,
            "jobs_max_bytes": self.pol["jobs_max_bytes"], "global_slots": self.pol["global_slots"],
            "slice": {"memory_max": smax, "anon_shmem": used, "populated": pop},
            "running": running,
            "queue": [{"position": i + 1, "kind": "lease" if "lease" in q else "job", "id": q["id"],
                       "project": q["project"], "class": q.get("class", "project"), "mem_bytes": q["mem_bytes"],
                       "enqueued_at": q["enqueued_at"]} for i, q in enumerate(queued)],
            "holds": [{"id": h["id"], "allow_running": h["allow_running"], "expires_at": h["expires_at"]}
                      for h in self.state["holds"] if h["expires_at"] > now],
            "next": (lambda c: c["id"] if c else None)(pick_candidate(self.state, self.pol, now)),
            "blocked": self.state.get("blocked"),
        }

    def write_ledger(self, now, force=False):
        doc = self.ledger(now)
        text = json.dumps(doc, sort_keys=True)
        if not force and text == self.last_ledger_text and now - self.last_ledger < 10:
            return
        tmp = self.ledger_path + ".tmp"
        old = os.umask(0o027)
        try:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640)
            try:
                write_all(fd, text.encode())
            finally:
                os.close(fd)
        finally:
            os.umask(old)
        spec = ",".join(["u:%s:r" % a for a in self.ledger_readers()] + ["m::r"])
        self.host.acl(tmp, spec)  # before rename: the reader ACL is never missing on the live file
        os.replace(tmp, self.ledger_path)
        self.last_ledger, self.last_ledger_text = now, text

    def ledger_readers(self):
        return [a for a in self.pol["readers"] if self._exists(a)]

    @staticmethod
    def _exists(account):
        return account_uid(account) is not None

    # --------------------------------------------------------------- memory

    def memory_view(self, now):
        mi = self.host.meminfo()
        smax, used, pop = self.host.slice_memory()
        gl, unknown = self.host.gateway_start_leases(now)
        return {"available": mi["available"], "cma_free": mi["cma_free"], "slice_max": smax,
                "slice_anon_shmem": used, "slice_populated": pop, "gateway_lease_bytes": gl,
                "gateway_unknown": unknown, "host_guard_lift": self.host.host_guard_lift()}

    # ------------------------------------------------------------ reconcile

    def reconcile(self, now):
        changed = False
        for j in self.state["jobs"]:
            if j["state"] == "starting":
                # Saved as `starting` just before systemd-run; seen here, the daemon stopped mid-launch.
                props = self.host.unit_show(j["unit"]) if j.get("unit") else {"LoadState": "not-found"}
                if props is None:
                    continue
                if props.get("LoadState") == "not-found":
                    j["state"] = "queued"
                    for k in ("started_at", "unit", "deadline"):
                        j.pop(k, None)
                    self.drop_spool(j["id"])
                else:
                    j["state"] = "running"
                changed = True
        # After the `starting` recovery, so a job put back to `queued` is checked against the policy too.
        changed = self.drop_policy_orphans(now) or changed
        for j in self.state["jobs"]:
            if j["state"] not in ("running", "cancelling"):
                continue
            props = self.host.unit_show(j["unit"])
            if props is None:
                continue  # systemctl failed: decide nothing this tick
            inv = props.get("InvocationID", "")
            if inv and INVOCATION_RE.match(inv):
                if not j.get("invocation_id"):
                    j["invocation_id"] = inv
                    changed = True
                elif inv != j["invocation_id"] and not j.get("restarted_externally"):
                    # A changed InvocationID means systemd restarted the transient unit from
                    # outside (for example needrestart). Never accept a later exit 0 as success.
                    j["restarted_externally"] = True
                    j.pop("clean_exit", None)
                    if j["state"] == "running":
                        j["state"] = "cancelling"
                    log("job %s %s invocation changed (%s -> %s); stopping restarted unit" % (
                        j["project"], j["id"], j["invocation_id"], inv))
                    changed = True
            act, sub = props.get("ActiveState", ""), props.get("SubState", "")
            if j.get("restarted_externally") and (act in LIVE_UNIT_STATES or (act == "active" and sub == "exited")):
                if act != "deactivating" and now - j.get("stop_sent_at", 0) >= STOP_RETRY_S:
                    self.host.run([self.host.systemctl, "stop", "--no-block", "--", j["unit"]])
                    j["stop_sent_at"] = now
                    changed = True
                continue
            if act == "active" and sub == "exited":
                # RemainAfterExit=yes: the main process ended cleanly and the unit stays loaded (a
                # transient unit that went inactive would be unloaded at once and lose its result).
                # Stop it so KillMode=control-group reaps any leftover process; then it is done.
                if not j.get("clean_exit"):
                    if props.get("ExecMainStatus", "") != "0":
                        continue  # not a clean exit after all; systemd marks such a unit failed
                    j["clean_exit"] = True
                    try:
                        self.save_state()  # on disk before the stop unloads the unit
                    except OSError:
                        j.pop("clean_exit", None)
                        continue
                    changed = True
                if now - j.get("stop_sent_at", 0) >= STOP_RETRY_S:
                    self.host.run([self.host.systemctl, "stop", "--no-block", "--", j["unit"]])
                    j["stop_sent_at"] = now
                continue
            if act in LIVE_UNIT_STATES:
                if j["state"] == "cancelling" and act != "deactivating" and now - j.get("stop_sent_at", 0) >= STOP_RETRY_S:
                    self.host.run([self.host.systemctl, "stop", "--no-block", "--", j["unit"]])
                    j["stop_sent_at"] = now
                continue
            gone = props.get("LoadState") == "not-found"
            if j["state"] == "cancelling" and not gone and act != "failed" and now - j.get("stop_sent_at", 0) >= STOP_RETRY_S:
                self.host.run([self.host.systemctl, "stop", "--no-block", "--", j["unit"]])
                j["stop_sent_at"] = now
            if not gone and not j.get("invocation_id") and act == "inactive" and now - j["started_at"] < LAUNCH_GRACE_S:
                continue  # queued in PID 1, not started yet
            if self.host.unit_populated("m5jobs.slice/m5jobs-%s.slice/%s" % (j["project"], j["unit"])) is not False:
                continue  # processes still alive (or unknown): the slot stays taken
            if j.get("restarted_externally"):
                j["state"], j["result"] = "failed", "restarted"
            elif j.get("clean_exit") and act != "failed":
                j["state"], j["result"] = "done", "success"
            elif j.get("cancel_requested"):
                res = props.get("Result") or ""
                j["state"], j["result"] = "cancelled", res if res and res != "success" else "cancelled"
            elif act == "failed":
                j["state"], j["result"] = "failed", props.get("Result") or "failed"
            else:
                # Inactive or unloaded without a clean exit we saw: stopped from outside.
                j["state"], j["result"] = "failed", "unit_vanished" if gone else "stopped"
            j["ended_at"] = now
            # reset-failed erases PID 1's record of the outcome: only after state.json has it (tick()).
            self.after_save.append((j["unit"] if act == "failed" else None, j["id"]))
            log("job %s %s ended: %s" % (j["project"], j["id"], j["result"]))
            changed = True
        for l in list(self.state["leases"]):
            props = self.host.unit_show(l["unit"])
            if props is None:
                continue
            holder_alive = props.get("ActiveState") in LIVE_UNIT_STATES and props.get("InvocationID") == l["invocation_id"]
            if l["state"] == "queued":
                if not holder_alive:  # the dispatcher run that asked has ended: its request goes with it
                    self.state["leases"].remove(l)
                    log("lease %s %s dropped from the queue (holder gone)" % (l["project"], l["id"]))
                    changed = True
                continue
            if l["state"] != "granted":
                continue
            if holder_alive and now < l.get("deadline", 0):
                continue
            if self.host.unit_populated("m5jobs.slice/m5jobs-%s.slice" % l["project"]) is not False:
                continue  # its work is still running (or unknown): keep the slot
            self.state["leases"].remove(l)
            log("lease %s %s released (%s)" % (l["project"], l["id"], "expired" if holder_alive else "holder gone"))
            changed = True
        holds = [h for h in self.state["holds"] if h["expires_at"] > now]
        if len(holds) != len(self.state["holds"]):
            self.state["holds"] = holds
            changed = True
        # Finished jobs keep no argv or command path (never rerun, never shown); prune old ones.
        fin = [j for j in self.state["jobs"] if j["state"] in ("done", "failed", "cancelled")]
        for j in fin:
            if "argv" in j or "exe" in j:
                j.pop("argv", None)
                j.pop("exe", None)
                changed = True
        keep_ids = {j["id"] for j in sorted(fin, key=lambda x: x.get("ended_at", 0))[-FINISHED_KEEP:]
                    if now - j.get("ended_at", now) < FINISHED_MAX_AGE_S}
        before = len(self.state["jobs"])
        self.state["jobs"] = [j for j in self.state["jobs"]
                              if j["state"] not in ("done", "failed", "cancelled") or j["id"] in keep_ids]
        return changed or before != len(self.state["jobs"])

    def job_policy_problem(self, j):
        """Why a queued job no longer fits the current policy, or None."""
        p = self.pol["projects"].get(j["project"])
        if p is None:
            return "project removed"
        if account_uid(p["account"]) != j["uid"]:
            return "account changed"
        if j["command"] not in p["commands"]:
            return "command removed"
        if j["mem_bytes"] > min(p["max_mem_bytes"], self.pol["jobs_max_bytes"]) or j["runtime_s"] > p["max_runtime_s"]:
            return "limits lowered"
        return None

    def drop_policy_orphans(self, now):
        """Queued work the current policy no longer allows fails (jobs) or is dropped (leases)."""
        changed = False
        for j in self.state["jobs"]:
            if j["state"] != "queued":
                continue
            why = self.job_policy_problem(j)
            if why:
                j.update(state="failed", result="policy_changed", ended_at=now)
                log("job %s %s failed: %s" % (j["project"], j["id"], why))
                changed = True
        for l in list(self.state["leases"]):
            lp = self.pol["leases"].get(l["project"])
            if l["state"] == "queued" and (lp is None or l["mem_bytes"] > lp["max_mem_bytes"] or l["unit"] != lp["unit"]):
                self.state["leases"].remove(l)
                log("lease %s %s dropped: policy changed" % (l["project"], l["id"]))
                changed = True
        return changed

    def drop_spool(self, job_id):
        d = os.path.join(self.spool, job_id)
        try:
            os.unlink(os.path.join(d, "spec.json"))
        except OSError:
            pass
        try:
            os.rmdir(d)
        except OSError:
            pass

    # -------------------------------------------------------------- schedule

    def schedule(self, now):
        """Start at most one item per call (the strict head), with the Dekker start fence."""
        cand = pick_candidate(self.state, self.pol, now)
        if cand is None:
            # Say why queued work waits even when no head is eligible (slot or per-project cap).
            why = None
            if any(i["state"] == "queued" for i in self.state["jobs"] + self.state["leases"]):
                why = "no_free_slot" if len(active_items(self.state)) >= self.pol["global_slots"] else "project_running_cap"
            changed = self.state.get("blocked") != why
            self.state["blocked"] = why
            return changed
        why = fit_check(self.state, self.pol, self.memory_view(now), cand, now)
        if why is not None:
            changed = self.state.get("blocked") != why
            self.state["blocked"] = why
            return changed
        is_lease = "lease" in cand
        # A lease's unit names its holder (the dispatcher) from lease_enqueue on: a rollback keeps it.
        tentative = ("started_at", "deadline", "granted_at") if is_lease else ("started_at", "deadline", "unit")
        cand["state"] = "granted" if is_lease else "starting"
        cand["started_at"] = now
        cand["deadline"] = now + cand["runtime_s"]
        if is_lease:
            cand["granted_at"] = now
        else:
            cand["unit"] = "m5job-%s-%s.service" % (cand["project"], cand["id"])

        def rollback(reason):
            cand["state"] = "queued"
            for k in tentative:
                cand.pop(k, None)
            self.state["blocked"] = reason
            try:
                self.write_ledger(now, force=True)
            except OSError:
                pass
            return True

        # Publish the intent first (with its unit name, so the observer vouches for it from the
        # start), then read the gateway's leases and memory again.
        try:
            self.write_ledger(now, force=True)
        except OSError:
            return rollback("fence:ledger_unwritable")
        why = fit_check({**self.state, "jobs": [j for j in self.state["jobs"] if j is not cand],
                         "leases": [l for l in self.state["leases"] if l is not cand]},
                        self.pol, self.memory_view(now), cand, now)
        if why is not None:
            return rollback("fence:" + why)
        # Persist before acting: a restart then finds `starting`/`granted`, never a stale `queued`.
        prev = (self.state["seq"], self.state["last_start_seq"].get(cand["project"]))
        self.state["last_start_seq"][cand["project"]] = self.next_seq()
        self.state["blocked"] = None
        try:
            self.save_state()
        except OSError:
            self.state["seq"] = prev[0]
            if prev[1] is None:
                self.state["last_start_seq"].pop(cand["project"], None)
            else:
                self.state["last_start_seq"][cand["project"]] = prev[1]
            return rollback("state_unwritable")
        if is_lease:
            log("lease %s %s granted (%d GiB)" % (cand["project"], cand["id"], cand["mem_bytes"] // GIB))
            return True
        self.launch(cand, now)
        return True

    def launch(self, job, now):
        why = self.job_policy_problem(job)
        if why:
            job.update(state="failed", result="policy_changed", ended_at=now)
            log("job %s %s not started: %s" % (job["project"], job["id"], why))
            return
        p = self.pol["projects"][job["project"]]
        ver = self.host.systemd_version()
        if ver is None or ver < PRIVATE_PIDS_MIN_SYSTEMD:
            # A job runs as its project's account, which may also run an interactive session: without
            # its own PID namespace the job could reach that session's processes through /proc.
            job.update(state="failed", result="pid_isolation_unavailable", ended_at=now)
            log("job %s %s not started: systemd %s has no PrivatePIDs=" % (job["project"], job["id"], ver))
            return
        job.setdefault("unit", "m5job-%s-%s.service" % (job["project"], job["id"]))
        job.setdefault("deadline", now + job["runtime_s"])
        # The command and paths come from the current policy and are checked again now, not at submit.
        exe = p["commands"][job["command"]]["exe"]
        why = (self.host.secure_chain(exe, leaf_kind="file")
               or self.host.secure_chain(p["workdir"], leaf_uid=job["uid"]))
        try:
            gid = pwd.getpwuid(job["uid"]).pw_gid if ACCOUNT_OVERRIDES.get(p["account"]) is None else job["uid"]
        except KeyError:
            why = why or "account gone"
        if why:
            job.update(state="failed", result="not_trusted", ended_at=now)
            log("job %s %s not started: %s" % (job["project"], job["id"], why))
            return
        try:
            spec_dir = os.path.join(self.spool, job["id"])
            self.drop_spool(job["id"])  # a leftover from an interrupted launch
            os.mkdir(spec_dir, 0o700)
            spec_path = os.path.join(spec_dir, "spec.json")
            spec = {"exe": exe, "argv": job["argv"], "cwd": p["workdir"], "uid": job["uid"],
                    "env": {"PATH": JOB_PATH, "HOME": p["workdir"], "LANG": "C.UTF-8", "USER": p["account"],
                            "LOGNAME": p["account"]}}
            fd = os.open(spec_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400)
            try:
                write_all(fd, json.dumps(spec).encode())
            finally:
                os.close(fd)
            self.host.acl(spec_path, "u:%s:r,m::r" % p["account"])
        except OSError as e:
            job.update(state="failed", result="spool_error", ended_at=now)
            log("job %s %s not started: spool %s" % (job["project"], job["id"], type(e).__name__))
            self.drop_spool(job["id"])
            return
        mem = job["mem_bytes"]
        props = [
            "Type=exec", "RemainAfterExit=yes", "User=" + p["account"], "Group=%d" % gid,
            # Only its own work directory exists below /var/lib/m5-jobs (no sibling projects, no state).
            "TemporaryFileSystem=/var/lib/m5-jobs:ro,nosuid,nodev,mode=0755", "BindPaths=" + p["workdir"],
            "WorkingDirectory=" + p["workdir"], "ReadWritePaths=" + p["workdir"],
            "TemporaryFileSystem=/run:ro,nosuid,nodev,mode=0755",
            "BindReadOnlyPaths=%s:%s" % (spec_path, SPEC_IN_JOB),
            "TemporaryFileSystem=/dev/shm:size=%d,mode=1777,nosuid,nodev" % p["shm_bytes"],
            "PrivateNetwork=yes", "IPAddressDeny=any", "RestrictAddressFamilies=AF_UNIX", "SocketBindDeny=any",
            # Own PID namespace and /proc: same-account processes outside the job (an interactive
            # session of the project) are invisible and unreachable, not just other users' ones.
            "PrivatePIDs=yes",
            "ProtectProc=invisible", "ProcSubset=pid", "PrivateDevices=yes", "DevicePolicy=closed",
            "NoNewPrivileges=yes", "RestrictSUIDSGID=yes", "ProtectSystem=strict", "ProtectHome=tmpfs",
            # /tmp in RAM, charged to MemoryMax; no disk-backed /var/tmp (only the workdir is writable disk).
            "TemporaryFileSystem=/tmp:size=%d,mode=1777,nosuid,nodev" % p["shm_bytes"],
            "TemporaryFileSystem=/var/tmp:ro,mode=0755", "PrivateIPC=yes", "ProtectKernelTunables=yes", "ProtectKernelModules=yes",
            "ProtectKernelLogs=yes", "ProtectControlGroups=yes", "ProtectClock=yes", "ProtectHostname=yes",
            "RestrictNamespaces=yes", "RestrictRealtime=yes", "LockPersonality=yes", "KeyringMode=private",
            "CapabilityBoundingSet=", "AmbientCapabilities=", "SystemCallArchitectures=native",
            "SystemCallFilter=@system-service",
            "UMask=0077", "LimitCORE=0",
            "MemoryMax=%d" % mem, "MemoryHigh=%d" % max(mem - mem // 20, mem - GIB), "MemorySwapMax=0",
            "TasksMax=%d" % p["tasks_max"], "CPUQuota=%d%%" % p["cpu_quota_pct"], "CPUWeight=20",
            "IOWeight=20", "Nice=10", "OOMScoreAdjust=1000", "OOMPolicy=stop",
            "RuntimeMaxSec=%d" % job["runtime_s"], "TimeoutStopSec=30", "KillMode=control-group",
            "StandardInput=null", "StandardOutput=journal", "StandardError=journal",
        ]
        argv = [self.host.systemd_run, "--unit=" + job["unit"], "--slice=m5jobs-%s.slice" % job["project"],
                "--description=m5job %s %s" % (job["project"], job["id"]),
                "--expand-environment=no", "--no-block", "--quiet"]
        argv += ["--property=" + x for x in props]
        argv += ["--", "/usr/bin/python3", "-I", EXEC_HELPER]
        rc, _, err = self.host.run(argv, timeout=20)
        if rc != 0:
            job.update(state="failed", result="launch_error", ended_at=now)
            self.drop_spool(job["id"])
            log("job %s %s not started: systemd-run rc=%d" % (job["project"], job["id"], rc))
            return
        job["state"] = "running"
        props = self.host.unit_show(job["unit"])  # usually already has the InvocationID (for `m5-job log`)
        inv = (props or {}).get("InvocationID", "")
        if INVOCATION_RE.match(inv):
            job["invocation_id"] = inv
        log("job %s %s started (%d GiB, %ds)" % (job["project"], job["id"], mem // GIB, job["runtime_s"]))

    # -------------------------------------------------------------- requests

    def identity(self, uid):
        return self.accounts.get(uid)

    def handle(self, uid, req, now):
        if not isinstance(req, dict) or not isinstance(req.get("op"), str):
            return {"ok": False, "error": "bad_request"}
        op = req["op"]
        fn = getattr(self, "op_" + op, None) if re.match(r"^[a-z_]{1,20}$", op) else None
        if fn is None:
            return {"ok": False, "error": "unknown_op"}
        return fn(uid, req, now)

    def can_read(self, uid):
        return uid in self.accounts or uid in self.readers or uid == self.privileged_uid

    def op_queue(self, uid, req, now):
        if not self.can_read(uid):
            return {"ok": False, "error": "forbidden"}
        res = {"ok": True, "ledger": self.ledger(now), "features": list(FEATURES)}
        if uid == self.privileged_uid:
            res["leases"] = {
                k: {
                    "unit": v["unit"],
                    "max_mem_gib": v["max_mem_bytes"] // GIB if v["max_mem_bytes"] % GIB == 0 else v["max_mem_bytes"] / GIB,
                    "max_runtime_s": v["max_runtime_s"],
                }
                for k, v in self.pol["leases"].items()
            }
        return res

    def op_can_submit(self, uid, req, now):
        """Non-mutating preflight matching submit/launch policy, isolation, and path-trust checks."""
        name = self.identity(uid)
        if name is None:
            return {"ok": False, "error": "forbidden"}
        p = self.pol["projects"][name]
        cmd = req.get("command")
        if not isinstance(cmd, str) or cmd not in p["commands"]:
            return {"ok": False, "error": "unknown_command"}
        ver = self.host.systemd_version()
        if ver is None or ver < PRIVATE_PIDS_MIN_SYSTEMD:
            return {"ok": False, "error": "pid_isolation_unavailable"}
        exe = p["commands"][cmd]["exe"]
        why = self.host.secure_chain(exe, leaf_kind="file")
        if why:
            return {"ok": False, "error": "command_not_trusted"}
        why = self.host.secure_chain(p["workdir"], leaf_uid=uid)
        if why:
            return {"ok": False, "error": "workdir_not_trusted"}
        try:
            if ACCOUNT_OVERRIDES.get(p["account"]) is None:
                pwd.getpwuid(uid)
        except KeyError:
            return {"ok": False, "error": "account_gone"}
        return {
            "ok": True,
            "project": name,
            "command": cmd,
            "exe": exe,
            "max_mem_gib": p["max_mem_bytes"] // GIB if p["max_mem_bytes"] % GIB == 0 else p["max_mem_bytes"] / GIB,
            "max_runtime_s": p["max_runtime_s"],
        }

    def op_submit(self, uid, req, now):
        name = self.identity(uid)
        if name is None:
            return {"ok": False, "error": "forbidden"}
        p = self.pol["projects"][name]
        cmd = req.get("command")
        if not isinstance(cmd, str) or cmd not in p["commands"]:
            return {"ok": False, "error": "unknown_command"}
        args = req.get("args", [])
        if (not isinstance(args, list) or len(args) > ARGS_MAX
                or not all(isinstance(a, str) and "\0" not in a and len(a.encode()) <= ARG_BYTES_MAX for a in args)
                or sum(len(a.encode()) for a in args) > ARGS_TOTAL_MAX):
            return {"ok": False, "error": "bad_args"}
        mem = req.get("mem_gib")
        if isinstance(mem, bool) or not isinstance(mem, (int, float)) or not math.isfinite(mem) or not (0 < mem <= 1024):
            return {"ok": False, "error": "bad_mem"}
        mem_bytes = int(mem * GIB)
        if mem_bytes < MEM_MIN_BYTES:
            return {"ok": False, "error": "bad_mem", "min_mib": MEM_MIN_BYTES // MIB}
        if mem_bytes > p["max_mem_bytes"] or mem_bytes > self.pol["jobs_max_bytes"]:
            return {"ok": False, "error": "mem_over_limit", "max_gib": min(p["max_mem_bytes"], self.pol["jobs_max_bytes"]) / GIB}
        rt = req.get("runtime_s")
        if isinstance(rt, bool) or not isinstance(rt, int) or not (60 <= rt <= p["max_runtime_s"]):
            return {"ok": False, "error": "bad_runtime", "max_runtime_s": p["max_runtime_s"]}
        queued = sum(1 for j in self.state["jobs"] if j["project"] == name and j["state"] == "queued")
        if queued >= self.pol["max_queued_per_project"]:
            return {"ok": False, "error": "queue_full"}
        exe = p["commands"][cmd]["exe"]
        why = self.host.secure_chain(exe, leaf_kind="file")
        if why:
            log("project %s command %s refused: %s" % (name, cmd, why))
            return {"ok": False, "error": "command_not_trusted"}
        why = self.host.secure_chain(p["workdir"], leaf_uid=uid)
        if why:
            log("project %s workdir refused: %s" % (name, why))
            return {"ok": False, "error": "workdir_not_trusted"}
        job = {"id": uuid7(), "project": name, "class": p["class"], "uid": uid, "command": cmd, "exe": exe,
               "argv": args, "mem_bytes": mem_bytes, "runtime_s": rt, "state": "queued", "seq": self.next_seq(),
               "enqueued_at": now}
        self.state["jobs"].append(job)
        self.dirty = True
        log("job %s %s queued (%d GiB)" % (name, job["id"], mem_bytes // GIB))
        return {"ok": True, "id": job["id"]}

    def find_job(self, uid, req):
        jid = req.get("id")
        if not isinstance(jid, str) or not JOB_ID_RE.match(jid):
            return None, {"ok": False, "error": "bad_id"}
        for j in self.state["jobs"]:
            if j["id"] == jid:
                name = self.identity(uid)
                owner = name is not None and self.pol["projects"][name]["class"] == "owner"
                if j["uid"] == uid or owner or uid == self.privileged_uid:
                    return j, None
                break
        return None, {"ok": False, "error": "not_found"}

    def op_status(self, uid, req, now):
        j, err = self.find_job(uid, req)
        if err:
            return err
        pub = {k: j.get(k) for k in ("id", "project", "class", "command", "state", "result", "mem_bytes", "runtime_s",
                                      "enqueued_at", "started_at", "deadline", "ended_at", "unit")}
        if j["state"] == "queued":
            q = sorted([x for x in self.state["jobs"] if x["state"] == "queued"] +
                       [l for l in self.state["leases"] if l["state"] == "queued"], key=lambda x: x["seq"])
            pub["position"] = next(i + 1 for i, x in enumerate(q) if x is j)
            pub["blocked"] = self.state.get("blocked")
        return {"ok": True, "job": pub}

    def op_cancel(self, uid, req, now):
        j, err = self.find_job(uid, req)
        if err:
            return err
        if j["state"] == "queued":
            j.update(state="cancelled", result="cancelled", ended_at=now)
        elif j["state"] in ("running", "starting", "cancelling"):
            # Only recorded here; the stop is sent by the immediate tick after this is saved, so a
            # crash can never leave a stopped unit that state.json does not know was cancelled.
            j["state"], j["cancel_requested"] = "cancelling", True
            j.pop("stop_sent_at", None)
        else:
            return {"ok": False, "error": "not_cancellable", "state": j["state"]}
        self.dirty = True
        log("job %s %s cancel requested" % (j["project"], j["id"]))
        return {"ok": True, "state": j["state"]}

    def op_log(self, uid, req, now):
        j, err = self.find_job(uid, req)
        if err:
            return err
        inv = j.get("invocation_id")
        if not inv or not INVOCATION_RE.match(inv) or not j.get("unit"):
            return {"ok": True, "lines": [], "note": "not_started"}
        n = req.get("tail", 100)
        if isinstance(n, bool) or not isinstance(n, int) or not (1 <= n <= 1000):
            return {"ok": False, "error": "bad_tail"}
        rc, raw = self.host.run_tail([self.host.journalctl, "--no-pager", "--quiet", "-o", "cat", "-n", str(n),
                                      "_SYSTEMD_INVOCATION_ID=" + inv, "_SYSTEMD_UNIT=" + j["unit"]], LOG_MAX, timeout=1.5)
        if rc != 0:
            return {"ok": False, "error": "journal_unavailable"}
        lines = raw.decode("utf-8", "ignore").splitlines()[-n:]
        # JSON escaping can grow text up to 6x (control characters): keep the newest lines that fit a frame.
        size = sum(len(json.dumps(x)) + 2 for x in lines) + 64
        while lines and size > FRAME_MAX - 1024:
            size -= len(json.dumps(lines[0])) + 2
            lines.pop(0)
        return {"ok": True, "lines": lines}

    def op_lease_enqueue(self, uid, req, now):
        if uid != self.privileged_uid:
            return {"ok": False, "error": "forbidden"}
        name = req.get("name")
        if not isinstance(name, str) or name not in self.pol["leases"]:
            return {"ok": False, "error": "unknown_lease"}
        lp = self.pol["leases"][name]
        mem = req.get("mem_gib")
        if (isinstance(mem, bool) or not isinstance(mem, (int, float)) or not math.isfinite(mem)
                or not (MEM_MIN_BYTES <= mem * GIB <= lp["max_mem_bytes"])):
            return {"ok": False, "error": "bad_mem"}
        props = self.host.unit_show(lp["unit"])
        inv = (props or {}).get("InvocationID", "")
        if not props or props.get("ActiveState") not in LIVE_UNIT_STATES or not INVOCATION_RE.match(inv):
            return {"ok": False, "error": "holder_not_running"}
        for old in list(self.state["leases"]):
            if old["project"] != name:
                continue
            if old["invocation_id"] != inv:
                if old["state"] == "queued":
                    self.state["leases"].remove(old)  # a dead dispatcher run's request
                continue
            # The same dispatcher run asks again: a leftover from an early exit is replaced when idle.
            if old["state"] == "granted" and self.host.unit_populated("m5jobs.slice/m5jobs-%s.slice" % name) is not False:
                return {"ok": False, "error": "lease_busy", "id": old["id"]}
            self.state["leases"].remove(old)
        lease = {"lease": True, "id": uuid7(), "project": name, "class": "project", "unit": lp["unit"],
                 "invocation_id": inv, "mem_bytes": int(mem * GIB), "runtime_s": lp["max_runtime_s"],
                 "state": "queued", "seq": self.next_seq(), "enqueued_at": now}
        self.state["leases"].append(lease)
        self.dirty = True
        return {"ok": True, "id": lease["id"]}

    def find_lease(self, uid, req):
        if uid != self.privileged_uid:
            return None, {"ok": False, "error": "forbidden"}
        lid = req.get("id")
        for l in self.state["leases"]:
            if l["id"] == lid:
                return l, None
        return None, {"ok": False, "error": "not_found"}

    def op_lease_status(self, uid, req, now):
        l, err = self.find_lease(uid, req)
        if err:
            return err
        return {"ok": True, "state": l["state"], "blocked": self.state.get("blocked") if l["state"] == "queued" else None}

    def op_lease_release(self, uid, req, now):
        l, err = self.find_lease(uid, req)
        if err:
            return err
        if l["state"] == "granted" and self.host.unit_populated("m5jobs.slice/m5jobs-%s.slice" % l["project"]) is not False:
            return {"ok": False, "error": "slice_still_populated"}
        self.state["leases"].remove(l)
        self.dirty = True
        log("lease %s %s released" % (l["project"], l["id"]))
        return {"ok": True}

    def op_window_hold(self, uid, req, now):
        if uid not in self.window_uids:
            return {"ok": False, "error": "forbidden"}
        ttl = req.get("ttl_s")
        if isinstance(ttl, bool) or not isinstance(ttl, int) or not (10 <= ttl <= self.pol["max_hold_s"]):
            return {"ok": False, "error": "bad_ttl", "max_ttl_s": self.pol["max_hold_s"]}
        allow = req.get("allow_running") is True
        self.state["holds"] = [h for h in self.state["holds"] if h["expires_at"] > now]
        req_id = req.get("id")
        if req_id is not None:
            if not isinstance(req_id, str) or not HOLD_ID_RE.match(req_id):
                return {"ok": False, "error": "bad_id"}
            for h in self.state["holds"]:
                if h["id"] == req_id:
                    if h["uid"] != uid or h["allow_running"] != allow:
                        return {"ok": False, "error": "id_conflict"}
                    act = active_items(self.state)
                    _, _, pop = self.host.slice_memory()
                    busy = [{"project": i["project"], "id": i["id"], "mem_bytes": i["mem_bytes"], "deadline": i.get("deadline")}
                            for i in act]
                    if not allow and (act or pop is not False):
                        return {"ok": False, "error": "jobs_active", "active": busy}
                    new_exp = now + ttl
                    if new_exp > h["expires_at"]:
                        h["expires_at"] = new_exp
                        self.dirty = True
                    return {"ok": True, "id": h["id"], "active": busy}
            hold_id = req_id
        else:
            hold_id = uuid7()
        if len(self.state["holds"]) >= HOLDS_MAX:
            return {"ok": False, "error": "too_many_holds", "max": HOLDS_MAX}
        act = active_items(self.state)
        _, _, pop = self.host.slice_memory()
        busy = [{"project": i["project"], "id": i["id"], "mem_bytes": i["mem_bytes"], "deadline": i.get("deadline")}
                for i in act]
        if not allow and (act or pop is not False):
            # Unknown slice state (pop None) also refuses: an exclusive window must prove no jobs run.
            return {"ok": False, "error": "jobs_active", "active": busy}
        hold = {"id": hold_id, "uid": uid, "allow_running": allow, "created_at": now, "expires_at": now + ttl}
        self.state["holds"].append(hold)
        self.dirty = True
        log("window hold %s (%ds, allow_running=%s)" % (hold["id"], ttl, allow))
        return {"ok": True, "id": hold["id"], "active": busy}

    def op_window_release(self, uid, req, now):
        if uid not in self.window_uids:
            return {"ok": False, "error": "forbidden"}
        for h in self.state["holds"]:
            if h["id"] == req.get("id") and (h["uid"] == uid or uid == self.privileged_uid):
                self.state["holds"].remove(h)
                self.dirty = True
                log("window hold %s released" % h["id"])
                return {"ok": True}
        return {"ok": False, "error": "not_found"}

    # ----------------------------------------------------------------- loop

    def tick(self):
        now = time.time()
        changed = self.reconcile(now)
        changed = self.schedule(now) or changed
        if changed or self.dirty:
            self.save_state()  # raises on failure: after_save is kept and retried next tick
            self.dirty = False
        for unit, job_id in self.after_save:
            if unit:
                self.host.run([self.host.systemctl, "reset-failed", "--", unit])
            self.drop_spool(job_id)
        self.after_save = []
        self.write_ledger(now)

    def serve(self):
        # The unit runs with UMask=0077: set every mode explicitly, and never through a symlink.
        for d, mode in ((self.args.state_dir, 0o755), (self.args.run_dir, 0o755), (os.path.dirname(self.sock_path), 0o755),
                        (os.path.dirname(self.ledger_path), 0o755), (self.spool, 0o700)):
            os.makedirs(d, mode=mode, exist_ok=True)
            st = os.lstat(d)
            if not stat.S_ISDIR(st.st_mode):
                raise SystemExit("m5-jobd: %s is not a directory" % d)
            os.chmod(d, mode)
        try:
            os.unlink(self.sock_path)
        except FileNotFoundError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old = os.umask(0o177)
        try:
            srv.bind(self.sock_path)
        finally:
            os.umask(old)
        users = sorted({p["account"] for p in self.pol["projects"].values()} | set(self.pol["readers"])
                       | set(self.pol["window_clients"]))
        users = [u for u in users if self._exists(u)]
        if users:
            self.host.acl(self.sock_path, ",".join(["u:%s:rw" % u for u in users] + ["m::rw"]))
        srv.listen(16)
        srv.setblocking(False)
        sel = selectors.DefaultSelector()
        sel.register(srv, selectors.EVENT_READ, None)
        conns = {}  # sock -> dict
        per_uid = {}
        self.save_state()
        self.write_ledger(time.time(), force=True)
        next_tick = 0.0
        signal.signal(signal.SIGTERM, lambda *_: setattr(self, "stop", True))
        signal.signal(signal.SIGINT, lambda *_: setattr(self, "stop", True))
        log("ready: jobs_max %d GiB, %d slot(s), floor %d GiB" % (
            self.pol["jobs_max_bytes"] // GIB, self.pol["global_slots"], self.pol["floor_bytes"] // GIB))
        while not self.stop:
            now = time.monotonic()
            if now >= next_tick:
                try:
                    self.tick()
                except Exception as e:  # one bad tick must not crash-loop the daemon; logged, retried
                    log("tick failed: %s" % type(e).__name__)
                next_tick = now + self.args.tick
            if self.kick:  # a request changed the queue: decide now, not at the next tick
                self.kick = False
                next_tick = now
            timeout = max(0.05, min(next_tick - now, 0.5))
            for key, ev in sel.select(timeout):
                if key.data is None:
                    self._accept(srv, sel, conns, per_uid)
                else:
                    self._io(key.fileobj, ev, sel, conns, per_uid)
            dl = time.monotonic()
            for s in [s for s, c in conns.items() if c["deadline"] < dl]:
                self._close(s, sel, conns, per_uid)
        srv.close()
        self.save_state()
        log("stopped")

    def _accept(self, srv, sel, conns, per_uid):
        try:
            s, _ = srv.accept()
        except OSError:
            return
        try:
            cred = s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            _, uid, _ = struct.unpack("3i", cred)
        except OSError:
            s.close()
            return
        if len(conns) >= CONN_TOTAL or per_uid.get(uid, 0) >= CONN_PER_UID:
            s.close()
            return
        s.setblocking(False)
        per_uid[uid] = per_uid.get(uid, 0) + 1
        conns[s] = {"uid": uid, "buf": b"", "out": None, "deadline": time.monotonic() + CONN_DEADLINE_S}
        sel.register(s, selectors.EVENT_READ, "conn")

    def _close(self, s, sel, conns, per_uid):
        c = conns.pop(s, None)
        if c is not None:
            per_uid[c["uid"]] -= 1
        try:
            sel.unregister(s)
        except (KeyError, ValueError):
            pass
        s.close()

    def _io(self, s, ev, sel, conns, per_uid):
        c = conns.get(s)
        if c is None:
            return
        if c["out"] is None and ev & selectors.EVENT_READ:
            try:
                chunk = s.recv(FRAME_MAX + 1 - len(c["buf"]))
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                return self._close(s, sel, conns, per_uid)
            if not chunk:
                return self._close(s, sel, conns, per_uid)
            c["buf"] += chunk
            if b"\n" not in c["buf"]:
                if len(c["buf"]) > FRAME_MAX:
                    c["out"] = json.dumps({"ok": False, "error": "frame_too_large"}).encode() + b"\n"
                    sel.modify(s, selectors.EVENT_WRITE, "conn")
                return
            line = c["buf"].split(b"\n", 1)[0]
            try:
                req = json.loads(line)
            except ValueError:
                req = None
            snapshot = json.dumps(self.state)
            try:
                resp = self.handle(c["uid"], req, time.time())
            except Exception as e:  # never let one request kill the daemon
                log("request failed: %s" % type(e).__name__)
                self.state, self.dirty = json.loads(snapshot), False
                resp = {"ok": False, "error": "internal"}
            if self.dirty:
                # A change is acknowledged only once it is on disk; otherwise it is undone.
                try:
                    self.save_state()
                    self.write_ledger(time.time(), force=True)
                except OSError as e:
                    log("save failed: %s" % type(e).__name__)
                    self.state = json.loads(snapshot)
                    try:
                        self.save_state()
                    except OSError:
                        pass
                    resp = {"ok": False, "error": "persist_failed"}
                self.dirty = False
                self.kick = True
            out = json.dumps(resp).encode() + b"\n"
            if len(out) > FRAME_MAX:
                out = json.dumps({"ok": False, "error": "response_too_large"}).encode() + b"\n"
            c["out"] = out
            sel.modify(s, selectors.EVENT_WRITE, "conn")
            return
        if c["out"] is not None and ev & selectors.EVENT_WRITE:
            try:
                n = s.send(c["out"])
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                return self._close(s, sel, conns, per_uid)
            c["out"] = c["out"][n:]
            if not c["out"]:
                self._close(s, sel, conns, per_uid)


# ------------------------------------------------------------------------------------ main


CANONICAL_GATEWAY_LEASES = "/run/home-gateway/start-leases.json"
PRIVATE_PIDS_MIN_SYSTEMD = 257
CANONICAL_LIFT_MARKER = "/run/m5-host-guard-lift.active"


def decide_cli(path):
    """Test hook: read {"policy": ..., "state": ..., "memory": ..., "now": ...} and print the decision."""
    with open(path, "rb") as f:
        doc = json.loads(f.read(1 << 20))
    pol = parse_policy(doc["policy"])
    st = doc["state"]
    for k in ("jobs", "leases", "holds"):
        st.setdefault(k, [])
    st.setdefault("last_start_seq", {})
    now = doc.get("now", time.time())
    cand = pick_candidate(st, pol, now)
    why = fit_check(st, pol, doc.get("memory", {}), cand, now) if cand else None
    print(json.dumps({"candidate": cand["id"] if cand else None, "blocked": why}))


def build_parser():
    ap = argparse.ArgumentParser(description="M5 heavy-job queue (INFER-604)")
    ap.add_argument("--policy", default="/etc/m5-jobs/policy.json")
    ap.add_argument("--state-dir", default="/var/lib/m5-jobs")
    ap.add_argument("--run-dir", default="/run/m5-jobs")
    # Fixed in production (only a --root test run may point them elsewhere).
    ap.add_argument("--gateway-leases", default=CANONICAL_GATEWAY_LEASES, help=argparse.SUPPRESS)
    ap.add_argument("--lift-marker", default=None, help=argparse.SUPPRESS)
    ap.add_argument("--tick", type=float, default=5.0)
    ap.add_argument("--check-policy", action="store_true", help="validate the policy and exit")
    ap.add_argument("--check-paths", action="store_true",
                    help="check that every workdir and command sits below a root-owned, non-writable path")
    ap.add_argument("--decide", metavar="JSON", help=argparse.SUPPRESS)
    # Test seams (never set by the installed unit).
    ap.add_argument("--root", default="", help=argparse.SUPPRESS)
    ap.add_argument("--systemd-run", default="/usr/bin/systemd-run", help=argparse.SUPPRESS)
    ap.add_argument("--systemctl", default="/usr/bin/systemctl", help=argparse.SUPPRESS)
    ap.add_argument("--setfacl", default="/usr/bin/setfacl", help=argparse.SUPPRESS)
    ap.add_argument("--journalctl", default="/usr/bin/journalctl", help=argparse.SUPPRESS)
    ap.add_argument("--privileged-uid", type=int, default=0, help=argparse.SUPPRESS)
    ap.add_argument("--trusted-uid", type=int, default=0, help=argparse.SUPPRESS)
    ap.add_argument("--account-map", action="append", default=[], help=argparse.SUPPRESS)
    ap.add_argument("--policy-get", choices=("jobs_max_bytes", "readers", "clients", "workdirs"),
                    help="print one value of the validated policy, one item per line (for install.sh)")
    return ap


def main():
    args = build_parser().parse_args()
    for item in args.account_map:
        name, _, uid = item.partition("=")
        ACCOUNT_OVERRIDES[name] = int(uid)
    if args.decide:
        decide_cli(args.decide)
        return 0
    if not args.root and (args.gateway_leases != CANONICAL_GATEWAY_LEASES or args.lift_marker not in (None, CANONICAL_LIFT_MARKER)):
        # The gateway always writes its start fence to the canonical path and the host guard its
        # lift marker: a daemon reading anywhere else would see "no cold start" / "no lift".
        print("m5-jobd: --gateway-leases and --lift-marker must be %s and %s (test runs use --root)"
              % (CANONICAL_GATEWAY_LEASES, CANONICAL_LIFT_MARKER), file=sys.stderr)
        return 2
    try:
        pol = load_policy(args.policy)
    except (OSError, PolicyError) as e:
        print("m5-jobd: policy: %s" % e, file=sys.stderr)
        return 2
    if args.policy_get:
        k = args.policy_get
        if k == "jobs_max_bytes":
            print(pol["jobs_max_bytes"])
        elif k == "readers":
            print("\n".join(pol["readers"]))
        elif k == "clients":  # every account that may use the socket
            print("\n".join(sorted({p["account"] for p in pol["projects"].values()} | set(pol["readers"])
                                   | set(pol["window_clients"]))))
        else:
            print("\n".join("%s %s" % (p["workdir"], p["account"]) for p in pol["projects"].values()))
        return 0
    if args.check_paths:
        host, bad = Host(args), 0
        for name, p in pol["projects"].items():
            uid = account_uid(p["account"])
            if uid is None:
                print("SKIP %s: account %s does not exist" % (name, p["account"]))
                continue
            why = host.secure_chain(p["workdir"], leaf_uid=uid)
            if why:
                print("FAIL %s workdir %s: %s" % (name, p["workdir"], why))
                bad += 1
            for c, spec in p["commands"].items():
                why = host.secure_chain(spec["exe"], leaf_kind="file")
                if why and why.startswith("missing"):
                    print("WARN %s command %s: %s (jobs for it are refused until it exists)" % (name, c, why))
                elif why:
                    print("FAIL %s command %s: %s" % (name, c, why))
                    bad += 1
        print("paths ok" if not bad else "%d unsafe path(s)" % bad)
        return 1 if bad else 0
    if args.check_policy:
        print("policy ok: jobs_max %d GiB, %d slot(s), %d project(s), %d lease(s)" % (
            pol["jobs_max_bytes"] // GIB, pol["global_slots"], len(pol["projects"]), len(pol["leases"])))
        return 0
    Daemon(args, pol).serve()
    return 0


if __name__ == "__main__":
    sys.exit(main())
