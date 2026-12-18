#!/usr/bin/python3 -I
"""GPU guard for krutrok render jobs in an art session window (INFER-633). Runs as root, never
inside a job sandbox, and never runs or parses job code: it only reads /proc and /sys.

The kernel on the M5 cannot cap a cgroup's GPU memory (GTT is not charged to memcg; dmem covers
only the 512 MiB VRAM carve-out), so this guard supplies the two checks the dispatcher needs:

  gpu-guard.py free   PDEV
      exit 0 when the GPU is free for a krutrok job: the running gateway reports (GATEWAY_HEALTH)
      that it takes the kernel lock on LOCK_FILE, this very file, and uses LEASE_DIR; nobody
      holds or waits for the gateway's
      durable GPU lease (LEASE_DIR: no `.holder` and no ticket, stale ones included), no DRM client
      outside the krutrok job slice holds more than FOREIGN_MAX_MIB of GPU memory in all, and the
      driver's own counters (mem_info_gtt_used + mem_info_vram_used) stay at or below
      IDLE_MAX_MIB. Exit 1 = busy, with the reason on stdout; any other exit = unknown, which
      callers treat as busy.

  gpu-guard.py watch  PDEV STOPFILE UNTIL KILLPATTERN
      holds flock(LOCK_EX) on STOPFILE.lock for its whole life (the GPU gate of each step tests it
      to know the guard is alive), repeats the `free` checks with its own reading (production may
      have arrived since the dispatcher's check), takes its own flock(LOCK_SH) on gpu.flock
      without waiting, and only then writes STOPFILE.ready ("ready DEV:INO", the lock file's
      identity, which each step's gate checks): the dispatcher starts no GPU unit before that. Its
      share of the kernel lock is released only once the job slice holds no process, however long
      that takes (proven by the slice's cgroup.events), so a step that drops its own lock cannot
      let a lease holder in early.

  gpu-guard.py fence  READY DONE UNIT
      a share of the kernel lock in its own transient unit, outside the dispatcher's cgroup: held
      until the job slice is proven empty and DONE exists or UNIT (the dispatcher) has ended;
      READY is removed when it lets go.

  (watch, continued) After READY it polls every POLL_MS until the dispatcher sends SIGTERM. The job is stopped (STOPFILE written with the reason, then `systemctl kill
      --signal=SIGKILL KILLPATTERN` until the job slice is empty, at most DRAIN_S seconds) when
        - the job's clients hold more than JOB_MAX_MIB of GPU memory,
        - another workload wants the GPU: the durable GPU lease gets a holder or a waiter, a DRM
          client appears that was not there at the start, or the driver's counters exceed the
          job's own use by more than FOREIGN_MAX_MIB beyond the start in two samples in a row:
          production always wins,
        - the clock passes UNTIL (epoch seconds: the end of the art session window),
        - the lock file is replaced, or the gateway stops confirming it (checked every 2 s),
        - anything needed for these checks cannot be read (fail closed).

      Exclusion with the lease's holders does not depend on this guard: each GPU step holds
      flock(LOCK_SH) on LOCK_FILE for its whole life (gpu-gate.py), and a
      lease holder takes LOCK_EX on it before its job runs (gpu-lease.ts). The kernel drops a lock
      when its holder exits, however it dies or stalls. The guard only makes production wait less.

Settings come from the environment (the dispatcher passes them from render.conf):
  JOB_SLICE        cgroup path of the job slice, e.g. /m5jobs.slice/m5jobs-krrender.slice
  JOB_MAX_MIB      GPU memory one job may hold (default 8192)
  FOREIGN_MAX_MIB  GPU memory other clients may hold or add (default 256)
  IDLE_MAX_MIB     the driver counters' ceiling for a free GPU (default 2048)
  POLL_MS          watch interval (default 250); a full scan of every process runs every 2 s
  LEASE_DIR        the gateway's durable GPU lease directory (gpu-lease.ts); required
  LOCK_FILE        the kernel lock file (/var/lib/krutrok-render-gpu/gpu.flock); required
  GATEWAY_HEALTH   the gateway's http://ADDRESS:PORT/healthz; required (GATEWAY_HEALTH_FILE: test hook)
  IMMUTABLE_CHECK  test hook: "off" skips the check that gpu.flock is immutable (tmpfs has no flag)
  DRAIN_S          how long to kill the job's step units after a stop (default 15)
  PROC, SYS, CGROOT, SYSTEMCTL   test hooks (default /proc, /sys, /sys/fs/cgroup, systemctl)

Content-blind: reasons name sizes and counts only, never process names or command lines.
"""
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request

MIB = 1 << 20
PROC = os.environ.get("PROC", "/proc")
SYS = os.environ.get("SYS", "/sys")
CGROOT = os.environ.get("CGROOT", "/sys/fs/cgroup")
SYSTEMCTL = os.environ.get("SYSTEMCTL", "systemctl")
PDEV_RE = re.compile(r"^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$")
SLICE_RE = re.compile(r"^(/[A-Za-z0-9_.@-]+)+\.slice$")
KILL_RE = re.compile(r"^krutrok-render-[a-z0-9-]+-s\*\.service$")
REGION_KEY = re.compile(r"^drm-(total|resident|memory)-([a-z0-9]+):\s*([0-9]+)(?:\s*([KMG]iB))?\s*$")
UNITS = {None: 1, "KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30}


class Unknown(Exception):
    """Something the decision needs could not be read: callers fail closed."""


def env_int(name, default, low, high):
    raw = os.environ.get(name, str(default))
    if not re.fullmatch(r"[0-9]{1,9}", raw) or not low <= int(raw) <= high:
        raise SystemExit(f"gpu-guard: {name} must be an integer from {low} to {high}")
    return int(raw)


def parse_fdinfo(text):
    """(pdev, client_id, bytes) for an amdgpu DRM fd, or None for any other fd.

    Per region (vram, gtt, cpu, ...) the largest of drm-total-*, drm-resident-* and the older
    drm-memory-* is counted, and the regions are summed: overcounting only stops a job sooner.
    """
    fields, regions = {}, {}
    for line in text.splitlines():
        m = REGION_KEY.match(line)
        if m:
            size = int(m.group(3)) * UNITS[m.group(4)]
            regions[m.group(2)] = max(regions.get(m.group(2), 0), size)
            continue
        key, sep, value = line.partition(":")
        if sep:
            fields[key.strip()] = value.strip()
    if fields.get("drm-driver") != "amdgpu":
        return None
    pdev, client = fields.get("drm-pdev", ""), fields.get("drm-client-id", "")
    if not PDEV_RE.fullmatch(pdev) or not re.fullmatch(r"[0-9]{1,20}", client):
        raise Unknown("an amdgpu client without a well-formed pdev or client id")
    return pdev, client, sum(regions.values())


def read_text(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read()


def proc_clients(pid, pdev):
    """{client_id: bytes} for the amdgpu clients on PDEV that process PID holds open.

    A process that exits while it is read simply contributes nothing (its fds are gone, so are its
    clients); anything else that cannot be read is Unknown.
    """
    out = {}
    fd_dir = f"{PROC}/{pid}/fd"
    try:
        fds = os.listdir(fd_dir)
    except (FileNotFoundError, ProcessLookupError):
        return out
    except PermissionError as e:
        raise Unknown(f"cannot list the fds of a process ({e.strerror})") from None
    for fd in fds:
        try:
            if not os.readlink(f"{fd_dir}/{fd}").startswith("/dev/dri/"):
                continue
            info = parse_fdinfo(read_text(f"{PROC}/{pid}/fdinfo/{fd}"))
        except (FileNotFoundError, ProcessLookupError):
            continue  # the fd or the process went away
        except PermissionError as e:
            raise Unknown(f"cannot read a DRM fd's info ({e.strerror})") from None
        if info and info[0] == pdev:
            out[info[1]] = max(out.get(info[1], 0), info[2])
    return out


def proc_cgroup(pid):
    try:
        for line in read_text(f"{PROC}/{pid}/cgroup").splitlines():
            if line.startswith("0::"):
                return line[3:]
    except (FileNotFoundError, ProcessLookupError):
        return None
    raise Unknown("a process without a cgroup v2 path")


def in_slice(cgroup, job_slice):
    return cgroup is not None and (cgroup == job_slice or cgroup.startswith(job_slice + "/"))


def scan_all(pdev, job_slice):
    """(job clients, foreign clients): each {client_id: bytes}, over every process."""
    job, foreign = {}, {}
    for pid in os.listdir(PROC):
        if not pid.isdigit():
            continue
        clients = proc_clients(pid, pdev)
        if not clients:
            continue
        target = job if job_slice and in_slice(proc_cgroup(pid), job_slice) else foreign
        for c, b in clients.items():
            target[c] = max(target.get(c, 0), b)
    return job, foreign


def slice_pids(job_slice):
    """Every pid in the job slice, from cgroup.procs of the slice and all of its descendants."""
    root = CGROOT + job_slice
    if not os.path.isdir(root):
        return []
    pids = []

    def unreadable(e):
        if not isinstance(e, FileNotFoundError):  # a unit's cgroup removed while walking is fine
            raise Unknown(f"cannot read the job slice ({e.strerror})")
    for d, _, files in os.walk(root, onerror=unreadable):
        if "cgroup.procs" in files:
            try:
                pids += read_text(os.path.join(d, "cgroup.procs")).split()
            except FileNotFoundError:
                continue  # a unit's cgroup removed while walking
    return pids


def slice_empty(job_slice):
    """Positive proof that no process is left in the job slice: its hierarchical cgroup.events says
    `populated 0`, or the slice is gone. Anything else (unreadable, populated, malformed) is not."""
    root = CGROOT + job_slice
    try:
        events = read_text(root + "/cgroup.events")
    except FileNotFoundError:
        return not os.path.lexists(root)  # the slice was removed (stopped); a slice without the file is unknown
    except OSError:
        return False
    return re.search(r"^populated 0$", events, re.M) is not None


def job_clients(pdev, job_slice):
    out = {}
    for pid in slice_pids(job_slice):
        for c, b in proc_clients(pid, pdev).items():
            out[c] = max(out.get(c, 0), b)
    return out


def driver_used(pdev):
    """GTT + VRAM bytes in use on PDEV according to the driver (every client and the kernel)."""
    total = 0
    for name in ("mem_info_gtt_used", "mem_info_vram_used"):
        try:
            raw = read_text(f"{SYS}/bus/pci/devices/{pdev}/{name}").strip()
        except OSError as e:
            raise Unknown(f"cannot read {name} ({e.strerror})") from None
        if not re.fullmatch(r"[0-9]{1,20}", raw):
            raise Unknown(f"{name} is not a number")
        total += int(raw)
    return total


def lease_busy():
    """The durable GPU lease's state: a reason when someone holds or waits for it, else None.

    Any holder directory or ticket counts, also a stale one (the gateway reclaims those itself):
    a krutrok GPU job runs only while nobody holds or waits for the lease.
    """
    lease_dir = os.environ.get("LEASE_DIR", "")
    if not lease_dir.startswith("/"):
        raise Unknown("no GPU lease directory is configured")
    try:
        names = os.listdir(lease_dir)
    except OSError as e:
        raise Unknown(f"cannot read the GPU lease ({e.strerror})") from None
    if ".holder" in names:
        return "the GPU lease is held"
    if any(n.endswith(".json") for n in names):
        return "a workload is waiting for the GPU lease"
    return None


FS_IOC_GETFLAGS = 0x80086601
FS_IMMUTABLE_FL = 0x10


def immutable(fd):
    """Whether the open file is immutable (chattr +i): nobody, not even its owner, can rename,
    replace or remove it; only root can lift the flag. That keeps the lock file's inode the same
    for as long as a render step holds it. IMMUTABLE_CHECK=off is a test hook (tmpfs has no flag)."""
    if os.environ.get("IMMUTABLE_CHECK", "on") == "off":
        return True
    import struct
    try:
        raw = fcntl.ioctl(fd, FS_IOC_GETFLAGS, bytes(8))
    except OSError:
        return False
    return bool(struct.unpack("=i", raw[:4])[0] & FS_IMMUTABLE_FL)


def gateway_lock():
    """The device:inode of the kernel lock file, once the running gateway has confirmed it uses it.

    The gateway reports on GET /healthz (GATEWAY_HEALTH) the lock contract it follows, the lease
    directory and the lock file it resolved, and whether it can write there. A gateway that predates
    the lock, was rolled back, uses another directory or another lock file means no GPU job.
    """
    lease_dir = os.environ.get("LEASE_DIR", "")
    lock = os.environ.get("LOCK_FILE", "")
    url = os.environ.get("GATEWAY_HEALTH", "")
    test_file = os.environ.get("GATEWAY_HEALTH_FILE", "")  # test hook: the /healthz body
    try:
        if test_file:
            with open(test_file, encoding="utf-8") as f:
                body = f.read(1 << 20)
        elif re.fullmatch(r"http://[0-9.]+:[0-9]{1,5}/healthz", url):
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(url, timeout=5) as r:
                body = r.read(1 << 20).decode("utf-8")
        else:
            raise Unknown("no gateway health endpoint is configured")
        h = json.loads(body).get("gpuLease") or {}
    except Unknown:
        raise
    except Exception as e:  # unreachable, refused, not JSON: fail closed
        raise Unknown(f"cannot read the gateway's GPU lease report ({type(e).__name__})") from None
    if not lock.startswith("/"):
        raise Unknown("no GPU lock file is configured")
    try:
        d = os.stat(lease_dir)
        lk = os.lstat(lock)
    except OSError as e:
        raise Unknown(f"cannot read the GPU lease ({e.strerror})") from None
    if h.get("flock") != 3:
        raise Unknown("the running gateway does not take the GPU kernel lock")
    if h.get("dirId") != f"{d.st_dev}:{d.st_ino}" or h.get("writable") is not True:
        raise Unknown("the running gateway uses another GPU lease directory")
    flock_id = f"{lk.st_dev}:{lk.st_ino}"
    if h.get("flockId") != flock_id or not os.path.isfile(lock) or os.path.islink(lock):
        raise Unknown("the running gateway uses another GPU lock file")
    try:
        fd = os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as e:
        raise Unknown(f"cannot read the GPU lock file ({e.strerror})") from None
    try:
        st = os.fstat(fd)
        if f"{st.st_dev}:{st.st_ino}" != flock_id or not immutable(fd):
            raise Unknown("the GPU lock file is not immutable (install.sh sets chattr +i)")
    finally:
        os.close(fd)
    return flock_id


def mib(b):
    return (b + MIB - 1) // MIB


def free(pdev, job_slice):
    foreign_max = env_int("FOREIGN_MAX_MIB", 256, 0, 1 << 20) * MIB
    idle_max = env_int("IDLE_MAX_MIB", 2048, 0, 1 << 20) * MIB
    try:
        gateway_lock()
        lease = lease_busy()
        _, foreign = scan_all(pdev, job_slice)
        used = driver_used(pdev)
    except Unknown as e:
        print(f"unknown: {e}")
        return 2
    if lease:
        print(f"busy: {lease}")
        return 1
    held = sum(foreign.values())
    if held > foreign_max:
        busy = sum(1 for b in foreign.values() if b > 0)
        print(f"busy: {busy} other GPU client(s) hold {mib(held)} MiB (production models are loaded)")
        return 1
    if used > idle_max:
        print(f"busy: the driver reports {mib(used)} MiB of GPU memory in use")
        return 1
    print(f"free: {len(foreign)} other client(s) with {mib(held)} MiB, driver {mib(used)} MiB in use")
    return 0


STOPPED = []


def write_stop(stopfile, pattern, reason):
    STOPPED.append(reason)
    tmp = stopfile + ".tmp"
    with open(tmp, "w") as f:
        f.write(reason + "\n")
    os.replace(tmp, stopfile)
    try:
        subprocess.run([SYSTEMCTL, "kill", "--signal=SIGKILL", pattern],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20)
    except (subprocess.SubprocessError, OSError):
        pass  # drain() keeps trying


def stop(stopfile, pattern, reason):
    write_stop(stopfile, pattern, reason)
    return 3


class Terminated(Exception):
    pass


def drain(pdev, job_slice, pattern, seconds):
    """Kill the job's step units until the job slice holds no process and the job no GPU client."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if slice_empty(job_slice) and not job_clients(pdev, job_slice):
                return True
        except Unknown:
            pass
        try:
            subprocess.run([SYSTEMCTL, "kill", "--signal=SIGKILL", pattern],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20)
        except (subprocess.SubprocessError, OSError):
            pass  # a hung or missing systemctl must not end the guard (and its lock) early
        time.sleep(0.2)
    return False


def watch(pdev, job_slice, stopfile, until, pattern):
    job_max = env_int("JOB_MAX_MIB", 8192, 1, 1 << 20) * MIB
    foreign_max = env_int("FOREIGN_MAX_MIB", 256, 0, 1 << 20) * MIB
    idle_max = env_int("IDLE_MAX_MIB", 2048, 0, 1 << 20) * MIB
    poll = env_int("POLL_MS", 250, 10, 5000) / 1000
    drain_s = env_int("DRAIN_S", 15, 1, 120)

    def terminated(*_):
        raise Terminated()
    signal.signal(signal.SIGTERM, terminated)
    # Liveness the GPU gate can test with the kernel: the guard holds this lock exclusively for its
    # whole life; a gate that can take it shared knows the guard is gone and starts nothing.
    alive = open(stopfile + ".lock", "w")
    os.fchmod(alive.fileno(), 0o644)  # the gate opens it read-only as the job user
    fcntl.flock(alive, fcntl.LOCK_EX)
    lease_lock = None
    reason = None
    try:
        try:
            flock_id = gateway_lock()
            # Our own share of the kernel lock, held until the job's slice is empty: a step that
            # closes or unlocks its inherited descriptor cannot let a lease holder in while any
            # process of the job is alive. Not waiting: a holder has it, production wins.
            lease_lock = os.open(os.environ["LOCK_FILE"], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            held = os.fstat(lease_lock)
            if f"{held.st_dev}:{held.st_ino}" != flock_id or not immutable(lease_lock):
                raise Unknown("the GPU lock file changed")
            try:
                fcntl.flock(lease_lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except OSError:
                os.close(lease_lock)
                lease_lock = None
                return stop(stopfile, pattern, "stopped: production needs the GPU")
            busy = lease_busy()
            _, start_foreign = scan_all(pdev, job_slice)
            # Whatever the driver counts beyond the job at the start (kernel buffers, idle clients):
            # growth past this baseline that the job's own clients do not explain is someone else.
            baseline = driver_used(pdev) - sum(job_clients(pdev, job_slice).values())
        except Unknown as e:
            return stop(stopfile, pattern, f"stopped: the GPU guard could not check the GPU ({e})")
        # The dispatcher's `free` check came a moment earlier: production that started in between
        # must not become part of the baseline. The same limits as `free`, from the guard's reading.
        if busy or sum(start_foreign.values()) > foreign_max or baseline > idle_max:
            return stop(stopfile, pattern, "stopped: production needs the GPU")
        # Only now may the dispatcher start GPU units (it waits for this file, and fails closed
        # without it). It passes the lock file's identity to each step's gate.
        with open(stopfile + ".ready.tmp", "w") as f:
            f.write(f"ready {flock_id}\n")
        os.replace(stopfile + ".ready.tmp", stopfile + ".ready")
        last_full = time.monotonic()
        suspect = False
        while reason is None:
            if time.time() >= until:
                reason = "stopped: the art session window ended"
                break
            try:
                # A lease holder or waiter (maintenance, `gpu run`): production wins. The holder
                # itself waits for the kernel lock, which our steps hold until they are gone.
                if lease_busy():
                    reason = "stopped: production needs the GPU"
                    break
                # The lock file the steps and the gateway share must stay the same file.
                now_lk = os.lstat(os.environ["LOCK_FILE"])
                if (now_lk.st_dev, now_lk.st_ino) != (held.st_dev, held.st_ino):
                    reason = "stopped: the GPU lock file changed"
                    break
                # The driver first, then the job's own clients: an allocation by the job in between
                # then lowers the difference instead of looking like someone else's.
                used = driver_used(pdev)
                own = sum(job_clients(pdev, job_slice).values())
                if own > job_max:
                    reason = f"stopped: the job used more than {mib(job_max)} MiB of GPU memory"
                    break
                # Unexplained growth must show in two samples in a row (a job that frees memory
                # between the two reads can look like growth once).
                if used - own > baseline + foreign_max:
                    if suspect:
                        reason = "stopped: production needs the GPU"
                        break
                    suspect = True
                else:
                    suspect = False
                if time.monotonic() - last_full >= 2:
                    _, foreign = scan_all(pdev, job_slice)
                    if set(foreign) - set(start_foreign) or sum(foreign.values()) > sum(start_foreign.values()) + foreign_max:
                        reason = "stopped: production needs the GPU"
                        break
                    # The gateway may have been rolled back or reconfigured meanwhile.
                    if gateway_lock() != flock_id:
                        reason = "stopped: the GPU lock file changed"
                        break
                    last_full = time.monotonic()
            except (Unknown, OSError) as e:
                reason = f"stopped: the GPU guard could not check the GPU ({getattr(e, 'strerror', None) or e})"
            if reason is None:
                time.sleep(poll)
        return stop(stopfile, pattern, reason)
    except Terminated:
        return 3 if STOPPED else 0  # the dispatcher is done with the GPU steps
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if lease_lock is not None:
            # Our share of the kernel lock goes only once no process of the job is left, however
            # long that takes (a lease holder waits meanwhile; its job never overlaps ours).
            while True:
                try:
                    if drain(pdev, job_slice, pattern, drain_s):
                        break
                except Exception:  # never give up the lock on an error while the job may live
                    time.sleep(1)
            os.close(lease_lock)
        elif STOPPED:
            drain(pdev, job_slice, pattern, drain_s)
        alive.close()


def fence(job_slice, ready, done, unit):
    """A share of the kernel lock outside the dispatcher's failure domain (its own transient unit):
    taken without waiting, announced in READY, and given up only once the job slice is proven
    empty and the dispatcher is done with the GPU (DONE written by its gpu_end, or DONE's directory,
    the job's spool, removed after the job) or its service has
    ended (UNIT inactive or failed, after its ExecStopPost stopped the job slice). Errors never give
    it up early. Exit 1 when a lease holder has the lock."""
    signal.signal(signal.SIGTERM, signal.SIG_IGN)  # stopping it early would drop the fence
    try:
        lock = os.open(os.environ.get("LOCK_FILE", ""), os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return 1
    if not immutable(lock):  # the same file the guard and the gate insist on
        return 1
    try:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except OSError:
        return 1
    with open(ready + ".tmp", "w") as f:
        f.write("fence\n")
    os.replace(ready + ".tmp", ready)
    while True:
        try:
            if slice_empty(job_slice):
                # DONE, or the job's spool (where DONE lives) already cleaned up after the job.
                if os.path.exists(done) or not os.path.isdir(os.path.dirname(done)):
                    break
                r = subprocess.run([SYSTEMCTL, "show", "-p", "ActiveState", "--value", unit],
                                   capture_output=True, text=True, timeout=20, check=False)
                if r.returncode == 0 and r.stdout.strip() in ("inactive", "failed"):
                    break
        except Exception:
            pass
        time.sleep(0.5)
    os.close(lock)
    try:
        os.unlink(ready)
    except OSError:
        pass
    return 0


def main(argv):
    job_slice = os.environ.get("JOB_SLICE", "")
    if job_slice and not SLICE_RE.fullmatch(job_slice):
        raise SystemExit("gpu-guard: JOB_SLICE must be an absolute cgroup path ending in .slice")
    if len(argv) == 3 and argv[1] == "free" and PDEV_RE.fullmatch(argv[2]):
        return free(argv[2], job_slice)
    if (len(argv) == 6 and argv[1] == "watch" and PDEV_RE.fullmatch(argv[2]) and job_slice
            and re.fullmatch(r"[0-9]{1,12}", argv[4]) and KILL_RE.fullmatch(argv[5])):
        return watch(argv[2], job_slice, argv[3], int(argv[4]), argv[5])
    if (len(argv) == 5 and argv[1] == "fence" and job_slice and argv[2].startswith("/")
            and argv[3].startswith("/") and re.fullmatch(r"[A-Za-z0-9_.@-]+\.service", argv[4])):
        return fence(job_slice, argv[2], argv[3], argv[4])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
