"""Root-local continuity checks for the protected M5 services."""

from dataclasses import dataclass
import os
import re
import stat

from .accounted_host_io import PinnedDirectory, Refusal, read_kernel_file
from .krutrok_probe_result import RAM_LIMIT_BYTES
from .krutrok_probe_supervisor import BOOT_ID, ID, ProbeRefused

SYSTEMCTL = "/usr/bin/systemctl"
CGROUP_BASE = "/sys/fs/cgroup"
REQUIRED_UNITS = frozenset(("home-gateway.service", "llama-swap.service"))
SERVICE_FIELDS = ("Id", "LoadState", "ActiveState", "SubState", "InvocationID",
                  "MainPID", "NRestarts", "ControlGroup", "Result")
OOM_FIELDS = ("oom", "oom_kill", "oom_group_kill")


@dataclass(frozen=True)
class ProtectedHostPolicy:
    units: tuple[str, ...]
    reserve_bytes: int

    def __post_init__(self):
        if (type(self.units) is not tuple
                or any(type(unit) is not str or re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,125}\.service", unit)
                       is None for unit in self.units)
                or len(set(self.units)) != len(self.units) or not REQUIRED_UNITS <= set(self.units)):
            raise ProbeRefused("invalid approved protected service inventory")
        if type(self.reserve_bytes) is not int or not 0 <= self.reserve_bytes < 2**63:
            raise ProbeRefused("invalid approved host memory reserve")


@dataclass(frozen=True)
class ServiceIdentity:
    invocation: str
    pid: int
    restarts: int


@dataclass(frozen=True)
class ProtectedService:
    unit: str
    invocation: str
    pid: int
    restarts: int
    cgroup: tuple[int, int]
    oom_events: tuple[int, ...]


@dataclass(frozen=True)
class HostState:
    boot_id: str
    host_oom_kills: int
    services: tuple[ProtectedService, ...]


def parse_service(raw, unit):
    fields = {}
    for line in raw.decode("ascii").splitlines():
        name, separator, value = line.partition("=")
        if not separator or name in fields or name not in SERVICE_FIELDS:
            raise ProbeRefused("unrecognized or repeated protected service property")
        fields[name] = value
    expected = {"Id": unit, "LoadState": "loaded", "ActiveState": "active", "SubState": "running",
                "ControlGroup": f"/system.slice/{unit}", "Result": "success"}
    if fields.keys() != set(SERVICE_FIELDS) or any(fields[key] != value for key, value in expected.items()):
        raise ProbeRefused(f"protected service is not healthy or is outside its approved cgroup: {unit}")
    invocation, pid, restarts = (fields[key] for key in ("InvocationID", "MainPID", "NRestarts"))
    if (ID.fullmatch(invocation) is None or re.fullmatch(r"[1-9][0-9]{0,9}", pid) is None
            or not 2 <= int(pid) < 2**31 or re.fullmatch(r"(?:0|[1-9][0-9]{0,9})", restarts) is None):
        raise ProbeRefused(f"unverified protected service process or restart count: {unit}")
    return ServiceIdentity(invocation, int(pid), int(restarts))


def read_counter_file(path, *, dir_fd=None):
    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags, dir_fd=dir_fd), "rb") as source:
        props = os.fstat(source.fileno())
        if not stat.S_ISREG(props.st_mode) or props.st_uid != 0 or props.st_mode & 0o022:
            raise ProbeRefused("invalid ownership or mode for protected host counter")
        data = source.read(65537)
        if not data or len(data) > 65536:
            raise ProbeRefused("protected host counter exceeds its read bound")
        return data


def read_counters(raw, names, *, suffix=()):
    counters = {}
    for line in raw.decode("ascii").splitlines():
        key, *values = line.split() or ("",)
        if key not in names:
            continue
        if (key in counters or len(values) != 1 + len(suffix) or tuple(values[1:]) != suffix
                or re.fullmatch(r"(?:0|[1-9][0-9]{0,19})", values[0]) is None or int(values[0]) >= 2**64):
            raise ProbeRefused("invalid or ambiguous protected host counter")
        counters[key] = int(values[0])
    if counters.keys() != set(names):
        raise ProbeRefused("missing required protected host counter")
    return tuple(counters[name] for name in names)


def read_service(command, unit):
    group = f"/system.slice/{unit}"
    argv = [SYSTEMCTL, "show", "--no-pager", "--all", "--property=" + ",".join(SERVICE_FIELDS), "--", unit]
    before = parse_service(command(argv), unit)
    directory = PinnedDirectory(CGROUP_BASE + group, private_target=False)
    try:
        props = os.fstat(directory.fd)
        events = read_counters(read_counter_file("memory.events", dir_fd=directory.fd), OOM_FIELDS)
        if parse_service(command(argv), unit) != before:
            raise ProbeRefused(f"protected service changed during observation: {unit}")
        directory.check()
        return ProtectedService(unit, before.invocation, before.pid, before.restarts,
                                (props.st_dev, props.st_ino), events)
    finally:
        directory.close()


def read_host_state(command, policy):
    try:
        boot = read_kernel_file("/proc/sys/kernel/random/boot_id", 64)
        if BOOT_ID.fullmatch(boot) is None:
            raise ProbeRefused("invalid protected host boot identity")
        oom, = read_counters(read_counter_file("/proc/vmstat"), ("oom_kill",))
        available_kib, = read_counters(read_counter_file("/proc/meminfo"), ("MemAvailable:",), suffix=("kB",))
        if available_kib * 1024 < RAM_LIMIT_BYTES + policy.reserve_bytes:
            raise ProbeRefused("insufficient protected host memory headroom")
        services = tuple(read_service(command, unit) for unit in policy.units)
        final_oom, = read_counters(read_counter_file("/proc/vmstat"), ("oom_kill",))
        if final_oom != oom or read_kernel_file("/proc/sys/kernel/random/boot_id", 64) != boot:
            raise ProbeRefused("protected host boot or OOM state changed during observation")
        return HostState(boot, oom, services)
    except (OSError, UnicodeError, Refusal) as error:
        raise ProbeRefused("protected host state could not be verified") from error
