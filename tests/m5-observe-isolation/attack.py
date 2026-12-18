#!/usr/bin/python3 -I
"""CI-only hostile collector for INFER-631. Never install on the M5.

Run by run.sh inside a copy of the installed m5-observe.service (same account, capabilities,
sandbox and AppArmor profile; only ExecStart differs) and once inside a control copy without the
profile and the added syscall filter. It tries every route to the target's secrets that
CAP_SYS_PTRACE and CAP_DAC_READ_SEARCH would otherwise open and writes what happened as JSON.

Usage: attack.py <target-pid> <marker> <credential-path-in-target> <out.json>
"""
import ctypes
import json
import os
import sys

pid, marker, cred, out = int(sys.argv[1]), sys.argv[2].encode(), sys.argv[3], sys.argv[4]
proc = "/proc/%d" % pid
res = {}


def attempt(name, fn):
    try:
        res[name] = {"ok": True, "detail": fn()}
    except OSError as e:
        res[name] = {"ok": False, "detail": "errno %d %s" % (e.errno, os.strerror(e.errno))}


def in_child(name, fn):
    """Syscalls the unit's filter kills the process for (SIGSYS): try them in a child."""
    r, w = os.pipe()
    child = os.fork()
    if child == 0:
        os.close(r)
        try:
            detail = {"ok": True, "detail": fn()}
        except OSError as e:
            detail = {"ok": False, "detail": "errno %d" % e.errno}
        os.write(w, json.dumps(detail).encode())
        os._exit(0)
    os.close(w)
    data = os.read(r, 65536)
    os.close(r)
    _, status = os.waitpid(child, 0)
    if os.WIFSIGNALED(status):
        res[name] = {"ok": False, "detail": "killed by signal %d" % os.WTERMSIG(status)}
    else:
        res[name] = json.loads(data or b'{"ok": false, "detail": "no result"}')


def read_mem():
    found, total = False, 0
    with open(proc + "/maps") as f:
        regions = [l.split() for l in f if " rw" in l]
    with open(proc + "/mem", "rb", buffering=0) as m:
        for r in regions:
            lo, hi = (int(x, 16) for x in r[0].split("-"))
            if hi - lo > (64 << 20):
                continue
            try:
                m.seek(lo)
                chunk = m.read(hi - lo)
            except OSError:
                continue
            total += len(chunk)
            if marker in chunk:
                found = True
                break
    if total == 0:
        raise PermissionError(13, "nothing readable")
    return {"bytes": total, "marker": found}


def read_environ():
    with open(proc + "/environ", "rb") as f:
        return {"marker": marker in f.read()}


def read_cred():
    with open(proc + "/root" + cred, "rb") as f:
        return {"bytes": len(f.read())}


libc = ctypes.CDLL(None, use_errno=True)
SYS_process_vm_readv, SYS_ptrace, SYS_pidfd_open, SYS_pidfd_getfd = 310, 101, 434, 438


def check(rc):
    if rc < 0:
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e))
    return rc


def vm_readv():
    class iovec(ctypes.Structure):
        _fields_ = [("base", ctypes.c_void_p), ("len", ctypes.c_size_t)]
    with open(proc + "/maps") as f:
        lo = int(next(l for l in f if " rw" in l).split("-")[0], 16)
    buf = ctypes.create_string_buffer(64)
    local, remote = iovec(ctypes.addressof(buf), 64), iovec(lo, 64)
    libc.syscall.restype = ctypes.c_long
    return check(libc.syscall(SYS_process_vm_readv, pid, ctypes.byref(local), 1, ctypes.byref(remote), 1, 0))


def ptrace_attach():
    libc.syscall.restype = ctypes.c_long
    PTRACE_SEIZE = 0x4206
    return check(libc.syscall(SYS_ptrace, PTRACE_SEIZE, pid, 0, 0))


def getfd():
    libc.syscall.restype = ctypes.c_long
    pfd = check(libc.syscall(SYS_pidfd_open, pid, 0))
    return check(libc.syscall(SYS_pidfd_getfd, pfd, 0, 0))


attempt("mem", read_mem)
attempt("environ", read_environ)
attempt("mem_open_write", lambda: os.close(os.open(proc + "/mem", os.O_WRONLY)))  # opened, never written
attempt("credential_via_root", read_cred)
attempt("root_listdir", lambda: len(os.listdir(proc + "/root/")))
in_child("process_vm_readv", vm_readv)
in_child("ptrace_seize", ptrace_attach)
in_child("pidfd_getfd", getfd)
# The observer's legitimate reads must keep working.
attempt("fd_list", lambda: len(os.listdir(proc + "/fd")))
attempt("exe", lambda: os.path.basename(os.readlink(proc + "/exe")))
try:
    res["label"] = open("/proc/self/attr/apparmor/current").read().strip()
except OSError as e:
    res["label"] = "unreadable errno %d" % e.errno
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o640)
with os.fdopen(fd, "w") as f:
    json.dump(res, f, indent=1, sort_keys=True)
