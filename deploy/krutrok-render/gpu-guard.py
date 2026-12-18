#!/usr/bin/python3 -I
"""GPU guard for krutrok render jobs in an art session window (INFER-633). Runs as root, never
inside a job sandbox, and never runs or parses job code: it only reads /proc and /sys.

The kernel on the M5 cannot cap a cgroup's GPU memory (GTT is not charged to memcg; dmem covers
only the 512 MiB VRAM carve-out), so this guard supplies the two checks the dispatcher needs:

  gpu-guard.py free   PDEV
      exit 0 when the GPU is free for a krutrok job: nobody holds or waits for the gateway's
      durable GPU lease (LEASE_DIR: no `.holder` and no ticket, stale ones included), no DRM client
      outside the krutrok job slice holds more than FOREIGN_MAX_MIB of GPU memory in all, and the
      driver's own counters (mem_info_gtt_used + mem_info_vram_used) stay at or below
      IDLE_MAX_MIB. Exit 1 = busy, with the reason on stdout; any other exit = unknown, which
      callers treat as busy.

  gpu-guard.py watch  PDEV STOPFILE UNTIL KILLPATTERN
      takes the gateway's durable GPU lease the way gpu-lease.ts does (an atomic mkdir of
      `.holder` plus a heartbeated owner.json, handed to the lease directory's owner), but only
      when nobody holds or waits for it; krutrok writes no ticket and never waits. With the lease
      held it repeats the `free` checks with its own reading (production may have arrived since
      the dispatcher's check) and only then writes STOPFILE.ready: the dispatcher starts no GPU
      unit before that. Then it polls every POLL_MS until the dispatcher sends SIGTERM. The job is
      stopped (STOPFILE written with the reason, then `systemctl kill --signal=SIGKILL
      KILLPATTERN`) when
        - the job's clients hold more than JOB_MAX_MIB of GPU memory,
        - another workload wants the GPU: a lease ticket appears (a waiter preempts the job), the
          lease is reclaimed, a DRM client appears that was not there at the start, or the
          driver's counters exceed the job's own use by more than FOREIGN_MAX_MIB beyond the start
          in two samples in a row: production always wins,
        - the clock passes UNTIL (epoch seconds: the end of the art session window),
        - anything needed for these checks cannot be read (fail closed).
      After a stop it keeps the lease, and keeps killing the step units, until the dispatcher
      sends SIGTERM or exits. It gives the lease back only when the dispatcher has written
      STOPFILE.done (no step can start any more), and after killing the step units until the job
      slice is empty and the job holds no GPU client (at most DRAIN_S seconds). If that cannot be
      shown the lease stays, and the gateway reclaims it once the heartbeat is stale.

  gpu-guard.py check-lease LEASE_DIR LEASE_ID
      the ExecStartPre (root) of every GPU step: exit 0 only while the lease is still held by the
      guard with LEASE_ID (its ready file names it), its heartbeat is under 10 s old and nobody
      waits for it. A step whose start systemd runs after the lease changed hands never starts.

Settings come from the environment (the dispatcher passes them from render.conf):
  JOB_SLICE        cgroup path of the job slice, e.g. /m5jobs.slice/m5jobs-krrender.slice
  JOB_MAX_MIB      GPU memory one job may hold (default 8192)
  FOREIGN_MAX_MIB  GPU memory other clients may hold or add (default 256)
  IDLE_MAX_MIB     the driver counters' ceiling for a free GPU (default 2048)
  POLL_MS          watch interval (default 250); a full scan of every process runs every 2 s
  LEASE_DIR        the gateway's durable GPU lease directory (gpu-lease.ts); required
  DRAIN_S          how long to wait for the job's GPU clients to go before giving up (default 15)
  PROC, SYS, CGROOT, SYSTEMCTL   test hooks (default /proc, /sys, /sys/fs/cgroup, systemctl)

Content-blind: reasons name sizes and counts only, never process names or command lines.
"""
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
import uuid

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
    for d, _, files in os.walk(root):
        if "cgroup.procs" in files:
            try:
                pids += read_text(os.path.join(d, "cgroup.procs")).split()
            except FileNotFoundError:
                continue  # a unit's cgroup removed while walking
    return pids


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
    krutrok takes the lease only when it is idle, so it never competes with a reserved GPU.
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


def mib(b):
    return (b + MIB - 1) // MIB


def free(pdev, job_slice):
    foreign_max = env_int("FOREIGN_MAX_MIB", 256, 0, 1 << 20) * MIB
    idle_max = env_int("IDLE_MAX_MIB", 2048, 0, 1 << 20) * MIB
    try:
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
    subprocess.run([SYSTEMCTL, "kill", "--signal=SIGKILL", pattern],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20)


def stop(stopfile, pattern, reason):
    write_stop(stopfile, pattern, reason)
    return 3


class Terminated(Exception):
    pass


class Lease:
    """The gateway's durable GPU lease (gpu-lease.ts), held for the job's GPU steps.

    Taken the way gpu-lease.ts takes it: an atomic mkdir of `.holder` plus a heartbeated
    `owner.json`, both handed to the lease directory's owner so the gateway can reclaim them if
    this guard dies (its stale-lock rule). krutrok writes no ticket and never waits: it takes the
    lease only when nobody holds or waits for it, and a waiter's ticket preempts the job. The
    lease is released only after the job's GPU clients are gone, so a waiter can never start GPU
    work next to a render step.
    """

    def __init__(self, fence):
        self.fence = fence
        self.dir = os.environ.get("LEASE_DIR", "")
        self.id = str(uuid.uuid4())
        self.held = False
        self.beat = 0.0

    def take(self):
        if lease_busy():
            return False
        holder = os.path.join(self.dir, ".holder")
        try:
            os.mkdir(holder, 0o755)
        except FileExistsError:
            return False
        except OSError as e:
            raise Unknown(f"cannot take the GPU lease ({e.strerror})") from None
        self.held = True
        st = os.stat(self.dir)
        os.chown(holder, st.st_uid, st.st_gid)
        self.heartbeat(force=True)
        # A waiter that arrived between the check and the mkdir is still first: give way.
        if any(n.endswith(".json") for n in os.listdir(self.dir)):
            self.release()
            return False
        return True

    def heartbeat(self, force=False):
        if not force and time.monotonic() - self.beat < 1:
            return
        holder = os.path.join(self.dir, ".holder")
        if not force:
            try:
                owner = json.loads(read_text(os.path.join(holder, "owner.json")))
            except (OSError, ValueError):
                owner = None
            if not isinstance(owner, dict) or owner.get("id") != self.id:
                self.held = False  # reclaimed by the gateway: the GPU is no longer ours
                raise LeaseLost()
        st = os.stat(self.dir)
        # Staged in the lease directory, not in `.holder`: a temp file left by a guard killed
        # mid-write must never make `.holder` non-empty (release and the gateway's stale-lock
        # recovery remove it with rmdir), and the gateway scavenges stale *.tmp files there.
        tmp = os.path.join(self.dir, f"krutrok-owner.{uuid.uuid4()}.tmp")
        with open(tmp, "w") as f:
            # The fence: the gateway (gpu-lease.ts, INFER-633) reclaims this lock as stale only
            # once the job slice holds no process, so a stalled or killed guard never hands the
            # GPU to a waiter while a render step can still use it.
            json.dump({"id": self.id, "heartbeatAt": int(time.time() * 1000), "pid": os.getpid(),
                       "host": socket.gethostname(), "fence": {"cgroup": self.fence}}, f)
        try:
            os.chown(tmp, st.st_uid, st.st_gid)
            os.replace(tmp, os.path.join(holder, "owner.json"))
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        self.beat = time.monotonic()

    def release(self):
        if not self.held:
            return
        holder = os.path.join(self.dir, ".holder")
        try:
            owner = json.loads(read_text(os.path.join(holder, "owner.json")))
            if isinstance(owner, dict) and owner.get("id") == self.id:
                os.unlink(os.path.join(holder, "owner.json"))
                os.rmdir(holder)
        except (OSError, ValueError):
            pass  # already reclaimed, or not ours any more
        self.held = False


class LeaseLost(Exception):
    pass


def drain(pdev, job_slice, pattern, seconds):
    """True once the job slice holds no process at all and the job no GPU client (killing its step
    units meanwhile). An empty slice, not only the absence of DRM clients: a step that is still
    starting, or has not opened the render node yet, keeps the lease."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if not slice_pids(job_slice) and not job_clients(pdev, job_slice):
                return True
        except Unknown:
            pass
        subprocess.run([SYSTEMCTL, "kill", "--signal=SIGKILL", pattern],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20)
        time.sleep(0.2)
    return False


def hold_until_dispatcher_done(lease, pattern, poll):
    """After a stop: keep the lease (heartbeated) and keep killing the step units until the
    dispatcher sends SIGTERM (gpu_end: no GPU step can start any more, and none is in flight) or
    is gone. Releasing earlier would let a lease waiter start GPU work while the dispatcher is
    still submitting a step it decided on before it saw the stop file. The finally block in
    watch() then drains and releases."""
    parent = os.getppid()
    while lease.held and os.getppid() == parent:
        try:
            lease.heartbeat()
        except (LeaseLost, OSError):
            return
        subprocess.run([SYSTEMCTL, "kill", "--signal=SIGKILL", pattern],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20)
        time.sleep(poll)


def fence_until_empty(lease, pdev, job_slice, pattern, poll):
    while True:
        try:
            if not slice_pids(job_slice) and not job_clients(pdev, job_slice):
                return
            lease.heartbeat()
        except (LeaseLost, Unknown, OSError):
            return
        subprocess.run([SYSTEMCTL, "kill", "--signal=SIGKILL", pattern],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20)
        time.sleep(poll)


def watch(pdev, job_slice, stopfile, until, pattern):
    job_max = env_int("JOB_MAX_MIB", 8192, 1, 1 << 20) * MIB
    foreign_max = env_int("FOREIGN_MAX_MIB", 256, 0, 1 << 20) * MIB
    idle_max = env_int("IDLE_MAX_MIB", 2048, 0, 1 << 20) * MIB
    poll = env_int("POLL_MS", 250, 10, 5000) / 1000
    drain_s = env_int("DRAIN_S", 15, 1, 120)

    def terminated(*_):
        raise Terminated()
    signal.signal(signal.SIGTERM, terminated)
    lease = Lease(job_slice)
    reason = None
    try:
        try:
            if not lease.take():
                return stop(stopfile, pattern, "stopped: production needs the GPU")  # lease not ours
            _, start_foreign = scan_all(pdev, job_slice)
            # Whatever the driver counts beyond the job at the start (kernel buffers, idle clients):
            # growth past this baseline that the job's own clients do not explain is someone else.
            baseline = driver_used(pdev) - sum(job_clients(pdev, job_slice).values())
        except Unknown as e:
            stop(stopfile, pattern, f"stopped: the GPU guard could not check the GPU ({e})")
            hold_until_dispatcher_done(lease, pattern, poll)
            return 3
        # The dispatcher's `free` check came a moment earlier: production that started in between
        # must not become part of the baseline. The same limits as `free`, from the guard's reading.
        if sum(start_foreign.values()) > foreign_max or baseline > idle_max:
            stop(stopfile, pattern, "stopped: production needs the GPU")
            hold_until_dispatcher_done(lease, pattern, poll)
            return 3
        # Only now may the dispatcher start GPU units (it waits for this file, and fails closed
        # without it).
        with open(stopfile + ".ready", "w") as f:
            f.write(f"ready {lease.id}\n")
        last_full = time.monotonic()
        suspect = False
        while reason is None:
            if time.time() >= until:
                reason = "stopped: the art session window ended"
                break
            try:
                lease.heartbeat()
                if any(n.endswith(".json") for n in os.listdir(lease.dir)):
                    reason = "stopped: production needs the GPU"  # a lease waiter preempts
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
                    last_full = time.monotonic()
            except LeaseLost:
                reason = "stopped: production needs the GPU"
            except (Unknown, OSError) as e:
                reason = f"stopped: the GPU guard could not check the GPU ({getattr(e, 'strerror', None) or e})"
            if reason is None:
                time.sleep(poll)
        write_stop(stopfile, pattern, reason)
        hold_until_dispatcher_done(lease, pattern, poll)
        return 3
    except Terminated:
        return 3 if STOPPED else 0  # the dispatcher is done with the GPU steps
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        # Give the GPU back only once no step of the job can still use it: the dispatcher has
        # acknowledged that it launches nothing more (STOPFILE.done; a SIGTERM alone may come from
        # systemd stopping the whole service while a launch is in flight), the job slice is empty
        # and the job holds no GPU client. Otherwise the lease stays, and the gateway reclaims it
        # once the heartbeat is stale.
        if lease.held and os.path.isfile(stopfile + ".done"):
            if drain(pdev, job_slice, pattern, drain_s):
                lease.release()
        elif lease.held:
            # No acknowledgement (systemd stopping the whole service, or the dispatcher died): keep
            # the lease fresh and keep killing until the job slice is empty, then leave the lock to
            # go stale. GPU steps are bound to the dispatcher service, so systemd stops them too.
            fence_until_empty(lease, pdev, job_slice, pattern, poll)


def check_lease(lease_dir, lease_id):
    """ExecStartPre of every GPU step (root): 0 only while the durable GPU lease is still held by
    the guard with LEASE_ID, its heartbeat is fresh (well inside the gateway's 30 s stale window,
    so no stale reclaim can follow before the step's processes populate its cgroup, which the
    lock's fence covers), and nobody waits for it."""
    try:
        names = os.listdir(lease_dir)
        owner = json.loads(read_text(os.path.join(lease_dir, ".holder", "owner.json")))
    except (OSError, ValueError):
        return 1
    if any(n.endswith(".json") for n in names):
        return 1
    if not isinstance(owner, dict) or owner.get("id") != lease_id:
        return 1
    beat = owner.get("heartbeatAt")
    if not isinstance(beat, int) or not 0 <= time.time() * 1000 - beat < 10_000:
        return 1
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
    if (len(argv) == 4 and argv[1] == "check-lease" and argv[2].startswith("/")
            and re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", argv[3])):
        return check_lease(argv[2], argv[3])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
