"""Bind the fixed accounting probe to one process and cgroup lifecycle.

Only an owner-approved host coordinator may call this module. It provides no CLI,
credential loading, deployment, or fallback for missing host or gateway evidence.
"""
from __future__ import annotations

from configparser import ConfigParser, Error as ConfigError
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
import re
import secrets
import select
import shlex
import signal
import stat
import subprocess
import time
from typing import Protocol

from .accounted_host_io import PinnedDirectory, boottime_ns
from .krutrok_probe_device import BPFTOOL, verify_device_policy, verify_device_snapshot
from .krutrok_probe_host import (
    CGROUP_BASE, OOM_FIELDS, SYSTEMCTL, HostState, ProtectedHostPolicy, ProtectedService, read_host_state,
)
from .krutrok_probe_isolation import verify_probe_isolation
from .krutrok_probe_result import observe_probe_result
from .krutrok_probe_supervisor import HOST_STAGE, ID, RESERVE_NS, STOP_NS, ProbeRefused, supervise_probe

SERVICE = "krutrok-gpu-accounting.service"
SLICE = "krrenderprobe.slice"
SLICE_GROUP = f"/{SLICE}"
SERVICE_GROUP = f"{SLICE_GROUP}/{SERVICE}"
UNIT_DIR = "/etc/systemd/system"
PROBE = f"{HOST_STAGE}/probe"
RADEON_ICD = f"{HOST_STAGE}/radeon-icd.json"
SUPERVISOR_STAGE = "/run/krutrok-gpu-supervisor"
VERIFIER = f"{SUPERVISOR_STAGE}/verify-probe-cgroup"
BLUEPRINT = f"{SUPERVISOR_STAGE}/{SERVICE}"
TRANSIENT_FRAGMENT = f"/run/systemd/transient/{SERVICE}"
ACTIVATION_PREFIX = "Krutrok accounting probe "
SYSTEMD_RUN = "/usr/bin/systemd-run"
RELEASE_REFRESH_NS = 500_000_000
COMMAND_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "SYSTEMD_PAGER": "", "SYSTEMD_COLORS": "0"}
PROPERTIES = (
    "Id", "LoadState", "ActiveState", "SubState", "InvocationID", "ControlGroup", "Job",
    "FragmentPath", "DropInPaths", "NeedDaemonReload", "Transient", "Description",
)
ARTIFACTS = (f"{UNIT_DIR}/{SLICE}", BLUEPRINT, PROBE, VERIFIER, BPFTOOL)
SERVICE_SETTINGS = frozenset("""
Type Slice ExecStart StandardOutput StandardError DynamicUser SupplementaryGroups TemporaryFileSystem BindReadOnlyPaths
DevicePolicy DeviceAllow PrivateNetwork UnsetEnvironment IPAddressDeny SystemCallFilter
SystemCallArchitectures SystemCallErrorNumber
NoNewPrivileges CapabilityBoundingSet AmbientCapabilities ProtectSystem ProtectHome PrivateTmp
PrivateIPC ProtectKernelTunables ProtectKernelModules ProtectKernelLogs ProtectControlGroups
RestrictNamespaces RestrictSUIDSGID LockPersonality UMask LimitCORE MemoryMax MemorySwapMax
TasksMax CPUQuota CPUQuotaPeriodSec CPUWeight IOWeight OOMScoreAdjust OOMPolicy Restart
TimeoutStartSec RuntimeMaxSec TimeoutStopSec KillMode
""".split())
PROBE_COMMAND = (
    "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LC_ALL=C", "HOME=/nonexistent",
    "INVOCATION_ID=${INVOCATION_ID}", f"VK_DRIVER_FILES={RADEON_ICD}",
    "VK_LOADER_LAYERS_DISABLE=~implicit~", PROBE,
)


@dataclass(frozen=True)
class Identity:
    device: int
    inode: int

    @classmethod
    def from_stat(cls, metadata):
        return cls(metadata.st_dev, metadata.st_ino)

    def args(self):
        return str(self.device), str(self.inode)


@dataclass(frozen=True)
class UnitState:
    active: str
    sub: str
    invocation: str
    group: str
    job: str
    pid: int
    activation: str = ""

    def idle(self):
        return self.active in ("inactive", "failed") and self.pid == 0 and not self.job


def parse_unit(raw: bytes, unit: str) -> UnitState:
    fields = (*PROPERTIES, "MainPID") if unit == SERVICE else PROPERTIES
    if unit not in (SLICE, SERVICE) or len(raw) > 4096:
        raise ProbeRefused("unexpected systemd unit or status length")
    properties = {}
    for line in raw.decode("utf-8").splitlines():
        name, separator, value = line.partition("=")
        if not separator or name not in fields or name in properties:
            raise ProbeRefused("unexpected or repeated systemd property")
        properties[name] = value
    if properties.keys() != set(fields):
        raise ProbeRefused("missing required systemd properties")
    identity = {"Id": unit, "DropInPaths": "", "NeedDaemonReload": "no"}
    activation = ""
    if unit == SLICE:
        identity.update({"LoadState": "loaded", "FragmentPath": f"{UNIT_DIR}/{SLICE}", "Transient": "no"})
    elif properties["LoadState"] == "not-found":
        identity.update({"FragmentPath": "", "Transient": "no", "MainPID": "0", "ControlGroup": "",
                         "Job": "", "InvocationID": "", "ActiveState": "inactive", "SubState": "dead"})
    else:
        identity.update({"LoadState": "loaded", "FragmentPath": TRANSIENT_FRAGMENT, "Transient": "yes"})
        description = properties["Description"]
        if not description.startswith(ACTIVATION_PREFIX):
            raise ProbeRefused("unexpected transient probe description")
        activation = description.removeprefix(ACTIVATION_PREFIX)
        if ID.fullmatch(activation) is None:
            raise ProbeRefused("invalid transient probe activation identity")
    if any(properties[key] != value for key, value in identity.items()):
        raise ProbeRefused("systemd did not load the approved slice or transient service")
    invocation = properties["InvocationID"]
    group = properties["ControlGroup"]
    pid = properties.get("MainPID", "0")
    if ((invocation and ID.fullmatch(invocation) is None)
            or group not in ("", SERVICE_GROUP if unit == SERVICE else SLICE_GROUP)
            or re.fullmatch(r"(?:0|[1-9][0-9]{0,9})", pid) is None or int(pid) >= 2**31):
        raise ProbeRefused("systemd reported an invalid probe identity")
    return UnitState(properties["ActiveState"], properties["SubState"], invocation,
                     group, properties["Job"], int(pid), activation)




def transient_argv(blueprint, activation):
    if ID.fullmatch(activation) is None:
        raise ProbeRefused("invalid probe activation identity")
    config = ConfigParser(interpolation=None, delimiters=("=",), strict=True)
    config.optionxform = str
    try:
        config.read_string(blueprint.decode("utf-8"))
        service = dict(config["Service"])
        if (set(config.sections()) != {"Unit", "Service"} or config.defaults()
                or set(config["Unit"]) != {"Description"} or set(service) != SERVICE_SETTINGS
                or service.pop("Type") != "exec" or service.pop("Slice") != SLICE
                or service["StandardOutput"] != "journal" or service["StandardError"] != "journal"
                or service["SystemCallArchitectures"] != "native" or service["SystemCallErrorNumber"] != "EPERM"
                or tuple(shlex.split(service.pop("ExecStart"))) != PROBE_COMMAND
                or any(not value or "\n" in value for key, value in service.items()
                       if key not in ("AmbientCapabilities", "CapabilityBoundingSet"))):
            raise ValueError("unexpected probe service policy")
    except (ValueError, KeyError, ConfigError) as error:
        raise ProbeRefused("invalid approved transient probe blueprint") from error
    properties = [f"--property={key}={value}" for key, value in service.items()]
    return [SYSTEMD_RUN, "--system", "--no-block", "--collect", "--service-type=exec",
            f"--unit={SERVICE}", f"--slice={SLICE}", f"--description={ACTIVATION_PREFIX}{activation}",
            *properties, "--", *PROBE_COMMAND]


def parse_cgroup_receipt(raw, check):
    fields = {"sliceDevice", "sliceInode"}
    if check == "verify-prepared-service":
        fields |= {"serviceDevice", "serviceInode", "mainPid"}
    elif check not in ("capture-empty-slice", "verify-empty-slice"):
        raise ProbeRefused("unexpected native cgroup check")
    try:
        body = json.loads(raw)
        if (type(body) is not dict or set(body) != fields | {"check"} or body["check"] != check
                or any(type(body[key]) is not int or not 0 <= body[key] < 2**64 for key in fields)
                or (json.dumps(body, separators=(",", ":")) + "\n").encode("ascii") != raw):
            raise ValueError("unexpected native receipt")
        return body
    except (ValueError, UnicodeError) as error:
        raise ProbeRefused("invalid or unbound native cgroup receipt") from error


@contextmanager
def verified_file(path, digest):
    """Fixed approved artifacts. Pass the inspected verifier FD to exec on Linux."""
    if path not in ARTIFACTS or re.fullmatch(r"[0-9a-f]{64}", digest) is None:
        raise ProbeRefused("invalid approved probe artifact")
    directory_name, name = os.path.split(path)
    directory = PinnedDirectory(directory_name, private_target=False)
    fd = None
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory.fd)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_nlink != 1
                or before.st_mode & 0o7022 or not 0 < before.st_size <= 4 * 1024 * 1024):
            raise ProbeRefused("probe artifact owner, mode or size is invalid")
        with os.fdopen(os.dup(fd), "rb") as stream:
            content = stream.read(before.st_size + 1)
        after = os.fstat(fd)
        named = os.stat(name, dir_fd=directory.fd, follow_symlinks=False)
        directory.check()
        if (len(content) != before.st_size or hashlib.sha256(content).hexdigest() != digest
                or (before.st_dev, before.st_ino, before.st_size, before.st_ctime_ns)
                != (after.st_dev, after.st_ino, after.st_size, after.st_ctime_ns)
                or Identity.from_stat(named) != Identity.from_stat(after)):
            raise ProbeRefused("probe artifact does not match the approved digest")
        if path == BPFTOOL and (not content.startswith(b"\x7fELF\x02\x01\x01")
                               or content[18:20] != b"\x3e\x00" or not before.st_mode & 0o111):
            raise ProbeRefused("approved bpftool must be the native x86-64 executable")
        yield fd, Identity.from_stat(after), content
    finally:
        if fd is not None:
            os.close(fd)
        directory.close()


class LinuxProbeIO:
    def __init__(self, digests, device_policy_sha256, protected_policy):
        if set(digests) != set(ARTIFACTS):
            raise ProbeRefused("missing exact probe artifact digests")
        if not isinstance(device_policy_sha256, str) or re.fullmatch(r"[0-9a-f]{64}", device_policy_sha256) is None:
            raise ProbeRefused("missing approved GPU device policy digest")
        if type(protected_policy) is not ProtectedHostPolicy:
            raise ProbeRefused("missing approved protected host policy")
        self.digests = dict(digests)
        self.device_policy_sha256 = device_policy_sha256
        self.protected_policy = protected_policy
        self.deadline = None

    @contextmanager
    def until(self, deadline):
        previous = self.deadline
        self.deadline = deadline if previous is None else min(previous, deadline)
        try:
            yield
        finally:
            self.deadline = previous

    def command(self, argv, *, pass_fds=()):
        timeout = 1.5
        if self.deadline is not None:
            timeout = min(timeout, (self.deadline - self.clock()) / 1e9)
        if timeout <= 0:
            raise ProbeRefused("fixed command budget expired")
        try:
            result = subprocess.run(argv, env=COMMAND_ENV, cwd="/", stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
                                    timeout=timeout, pass_fds=pass_fds)
        except (OSError, subprocess.SubprocessError) as error:
            raise ProbeRefused("fixed host verification command was not acknowledged") from error
        if self.deadline is not None and self.clock() >= self.deadline:
            raise ProbeRefused("fixed command acknowledgement arrived after the deadline")
        if len(result.stdout) > 4096:
            raise ProbeRefused("fixed command returned excess output")
        return result.stdout

    def verify_isolation(self, process, deadline):
        return verify_probe_isolation(self, process, SERVICE, deadline)

    def observe_result(self, process, uid, deadline, check_work):
        return observe_probe_result(self, process, SERVICE, uid, deadline, check_work)

    def protected_state(self):
        return read_host_state(self.command, self.protected_policy)

    @contextmanager
    def verified_devices(self, process):
        cgroup = PinnedDirectory(CGROUP_BASE + SERVICE_GROUP, private_target=False)
        try:
            if Identity.from_stat(os.fstat(cgroup.fd)) != process.cgroup:
                raise ProbeRefused("GPU device policy cgroup no longer matches the pinned probe")
            with verified_file(BPFTOOL, self.digests[BPFTOOL]) as (fd, _, _):
                sample = verify_device_policy(self.command, fd, cgroup.fd, process.pid, self.device_policy_sha256)
                cgroup.check()

                def verify_current_devices():
                    verify_device_snapshot(self.command, fd, cgroup.fd, process.pid, sample)
                    cgroup.check()

                yield verify_current_devices
        finally:
            cgroup.close()

    def state(self, unit):
        if unit not in (SLICE, SERVICE):
            raise ProbeRefused("unexpected systemd unit")
        fields = (*PROPERTIES, "MainPID") if unit == SERVICE else PROPERTIES
        return parse_unit(self.command([SYSTEMCTL, "show", "--no-pager", "--all",
                                       "--property=" + ",".join(fields), "--", unit]), unit)

    def artifacts(self):
        identities = {}
        for path in ARTIFACTS:
            with verified_file(path, self.digests[path]) as (_, identity, _):
                identities[path] = identity
        return identities

    @contextmanager
    def prepared_start(self, activation):
        with verified_file(BLUEPRINT, self.digests[BLUEPRINT]) as (_, _, blueprint):
            argv = transient_argv(blueprint, activation)
            yield lambda: self.command(argv)

    def verifier(self, check, *args):
        with verified_file(VERIFIER, self.digests[VERIFIER]) as (fd, _, _):
            raw = self.command([f"/proc/self/fd/{fd}", check, *args], pass_fds=(fd,))
        return parse_cgroup_receipt(raw, check)

    def cgroup(self, group):
        if group not in (SLICE_GROUP, SERVICE_GROUP):
            raise ProbeRefused("unexpected cgroup path")
        directory = PinnedDirectory(CGROUP_BASE + group, private_target=False)
        try:
            return Identity.from_stat(os.fstat(directory.fd))
        finally:
            directory.close()

    @staticmethod
    def pin(pid):
        return os.pidfd_open(pid)

    @staticmethod
    def alive(fd):
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        return not poll.poll(0)

    @staticmethod
    def executable(pid):
        return Identity.from_stat(os.stat(f"/proc/{pid}/exe"))

    @staticmethod
    def kill(fd):
        try:
            signal.pidfd_send_signal(fd, signal.SIGKILL)
        except ProcessLookupError:
            pass  # The descriptor's process already exited. The cgroup check is still required.

    close = staticmethod(os.close)
    clock = staticmethod(boottime_ns)
    sleep = staticmethod(time.sleep)


@dataclass(frozen=True)
class PreparedProbe:
    invocation: str
    pid: int
    pidfd: int
    cgroup: Identity


class ProtectedProbeHost(Protocol):
    def require_work_authorized(self) -> None: ...
    def verify_window_and_host(self) -> None: ...
    def verify_window_without_claim(self) -> None: ...
    def verified_lease_digest(self) -> str: ...
    def verify_effective_isolation(self, process: PreparedProbe) -> None: ...
    def verify_owned_window(self) -> None: ...
    def verify_restoration(self) -> None: ...
    def release_window_and_verify(self) -> None: ...


class SystemdProbeOperations:
    def __init__(self, io, host: ProtectedProbeHost, deadline_ns, seal_start_evidence):
        self.io, self.host, self.deadline_ns = io, host, deadline_ns
        self.seal_start_evidence = seal_start_evidence
        self.original_service = None
        self.original_slice = None
        self.approved_files = None
        self.slice = None
        self.activation = None
        self.service_uncertain = False
        self.process = None
        self.observed_uid = None
        self.protected_baseline = None
        self.protected_pidfds = []

    def _verify_host_before_start(self, deadline):
        with self.io.until(deadline):
            self.protected_baseline = self.io.protected_state()
            for service in self.protected_baseline.services:
                self.protected_pidfds.append(self.io.pin(service.pid))
            self._verify_protected_baseline()
            self.approved_files = self.io.artifacts()
            service = self.io.state(SERVICE)
            parent = self.io.state(SLICE)
            if (service != UnitState("inactive", "dead", "", "", "", 0)
                    or parent.active != "active" or parent.group != SLICE_GROUP or parent.job):
                raise ProbeRefused("probe requires an unclaimed service name and the prepared slice")
            self.original_service, self.original_slice = service, parent

    def verify_window_and_host(self):
        self._verify_host_before_start(self.deadline_ns - RESERVE_NS)
        self.host.verify_window_and_host()

    def _capture_empty_slice(self):
        evidence = self.io.verifier("capture-empty-slice")
        candidate = self.io.cgroup(SLICE_GROUP)
        if evidence != {"check": "capture-empty-slice", "sliceDevice": candidate.device, "sliceInode": candidate.inode}:
            raise ProbeRefused("captured cgroup slice did not match the live directory")
        return candidate

    def retire_without_start(self):
        self._verify_host_before_start(self.deadline_ns)
        with self.io.until(self.deadline_ns):
            self.slice = self._capture_empty_slice()
        self.host.verify_window_without_claim()
        self.stop_and_verify_empty(None)
        self.verify_restoration()
        self.release_window_and_verify()

    def _wait(self, check, deadline):
        while self.io.clock() < deadline:
            answer = check()
            if self.io.clock() >= deadline:
                break
            if answer is not None:
                return answer
            self.io.sleep(0.025)
        raise ProbeRefused("fixed systemd state was not proven within its budget")

    def prepare_unit(self):
        self.host.require_work_authorized()
        start_deadline = min(self.deadline_ns - RESERVE_NS, self.io.clock() + 4_000_000_000)
        with self.io.until(start_deadline):
            if (self.io.artifacts() != self.approved_files or self.io.state(SERVICE) != self.original_service
                    or self.io.state(SLICE) != self.original_slice or self.io.clock() >= start_deadline):
                raise ProbeRefused("systemd state changed or prepare budget expired")
            candidate = self._capture_empty_slice()
            self.slice = candidate
            self.activation = secrets.token_hex(16)
            self.seal_start_evidence(self.activation, candidate, self.protected_baseline)
            if (self.io.state(SERVICE) != self.original_service or self.io.state(SLICE) != self.original_slice
                    or self.io.cgroup(SLICE_GROUP) != candidate or self.io.clock() >= start_deadline):
                raise ProbeRefused("approved systemd prepare state changed or expired")
            with self.io.prepared_start(self.activation) as start:
                self.host.require_work_authorized()
                self.service_uncertain = True
                start()
                self.service_uncertain = False
            self.process = self._wait(self._pin_waiting_process, start_deadline)
            return self.process.invocation

    def _pin_waiting_process(self):
        state = self.io.state(SERVICE)
        if state.active != "active" or state.sub != "running" or state.job or not state.invocation:
            return None
        if state.activation != self.activation or state.group != SERVICE_GROUP or state.pid < 2:
            raise ProbeRefused("unexpected prepared probe invocation")
        fd = self.io.pin(state.pid)
        keep = False
        try:
            if not self.io.alive(fd) or self.io.executable(state.pid) != self.approved_files[PROBE]:
                return None  # Type=exec can report /usr/bin/env before it execs the staged probe.
            if self.io.state(SERVICE) != state or not self.io.alive(fd):
                raise ProbeRefused("probe identity changed during process pinning")
            cgroup = self.io.cgroup(SERVICE_GROUP)
            self.process = PreparedProbe(state.invocation, state.pid, fd, cgroup)
            keep = True
            return self.process
        finally:
            if not keep:
                self.io.close(fd)

    def _receipt(self, check):
        return {"check": check, "sliceDevice": self.slice.device, "sliceInode": self.slice.inode}

    def _still_prepared(self, process):
        state = self.io.state(SERVICE)
        if (state != UnitState("active", "running", process.invocation, SERVICE_GROUP, "", process.pid, self.activation)
                or not self.io.alive(process.pidfd) or self.io.executable(process.pid) != self.approved_files[PROBE]
                or self.io.cgroup(SERVICE_GROUP) != process.cgroup or self.io.cgroup(SLICE_GROUP) != self.slice):
            raise ProbeRefused("prepared probe no longer matches its pinned invocation and cgroups")

    def verify_prepared_unit(self, invocation):
        process = self.process
        if process is None or process.invocation != invocation:
            raise ProbeRefused("unbound invocation cannot be released")
        with self.io.until(self.deadline_ns - RESERVE_NS):
            self._still_prepared(process)
            expected = self._receipt("verify-prepared-service") | {
                "serviceDevice": process.cgroup.device, "serviceInode": process.cgroup.inode, "mainPid": process.pid,
            }
            if self.io.verifier("verify-prepared-service", *self.slice.args(), *process.cgroup.args(), str(process.pid)) != expected:
                raise ProbeRefused("prepared cgroup receipt did not match the supervised process")
            self.observed_uid = self.io.verify_isolation(process, self.deadline_ns - RESERVE_NS)
            self.host.verify_effective_isolation(process)
            if self.io.artifacts() != self.approved_files:
                raise ProbeRefused("approved artifacts changed while the probe was prepared")
            self._verify_protected_baseline()
            with self.io.verified_devices(process) as verify_current_devices:
                self._still_prepared(process)
                self.host.verify_owned_window()
                refresh = min(self.deadline_ns - RESERVE_NS, self.io.clock() + RELEASE_REFRESH_NS)

                def check_release():
                    self.host.require_work_authorized()
                    if self.io.clock() >= refresh:
                        raise ProbeRefused("final host revalidation exceeded the release budget")

                with self.io.until(refresh):
                    self._still_prepared(process)
                    self._verify_protected_baseline()
                    verify_current_devices()
                    check_release()
                return check_release

    def observe_probe(self, invocation):
        process = self.process
        if process is None or process.invocation != invocation or self.observed_uid is None:
            raise ProbeRefused("probe result identity has not been verified")
        return self.io.observe_result(process, self.observed_uid, self.deadline_ns - STOP_NS,
                                      self.host.require_work_authorized)

    def _service_idle(self):
        state = self.io.state(SERVICE)
        if ((state.activation and state.activation != self.activation)
                or (self.process is not None and state.invocation not in ("", self.process.invocation))):
            raise ProbeRefused("foreign invocation appeared during cleanup")
        return state if state.idle() else None

    def stop_and_verify_empty(self, invocation):
        if self.service_uncertain:
            raise ProbeRefused("unacknowledged systemd start requires independent recovery")
        process = self.process
        if invocation is not None and (process is None or process.invocation != invocation):
            raise ProbeRefused("refusing to stop an unowned invocation")
        if process is not None and self.io.alive(process.pidfd):
            self.io.kill(process.pidfd)  # Bound descriptor, never a PID number or a foreign job.
        deadline = min(self.deadline_ns, self.io.clock() + STOP_NS)
        with self.io.until(deadline):
            if self.slice is None:
                if (self.io.state(SERVICE) != self.original_service or self.io.state(SLICE) != self.original_slice
                        or self.io.clock() >= deadline):
                    raise ProbeRefused("cleanup has no captured slice or unchanged baseline")
                return
            self._wait(self._service_idle, deadline)
            if ((process is not None and self.io.alive(process.pidfd))
                    or self.io.verifier("verify-empty-slice", *self.slice.args()) != self._receipt("verify-empty-slice")
                    or self._service_idle() is None or self.io.clock() >= deadline):
                raise ProbeRefused("the bound process and slice were not proved empty within the stop budget")

    def verify_restoration(self):
        self.host.verify_restoration()
        self._verify_host_restoration()

    def _verify_host_restoration(self):
        with self.io.until(self.deadline_ns):
            self._verify_protected_baseline()
            if self.io.clock() >= self.deadline_ns:
                raise ProbeRefused("protected host restoration was not verified before expiry")

    def _verify_protected_baseline(self):
        if self.protected_baseline is None or self.io.protected_state() != self.protected_baseline:
            raise ProbeRefused("protected host boot, services or OOM counters changed")
        if not all(self.io.alive(fd) for fd in self.protected_pidfds):
            raise ProbeRefused("a pinned protected service process exited")

    def release_window_and_verify(self):
        self.host.release_window_and_verify()
        self._verify_host_restoration()

    def close(self):
        if self.process is not None:
            self.io.close(self.process.pidfd)
            self.process = None
        while self.protected_pidfds:
            self.io.close(self.protected_pidfds.pop())


@dataclass(frozen=True)
class ProbeStartEvidence:
    activation: str
    slice: Identity
    protected_host: HostState
    lease_digest: str


def _bounded_counter(value, limit=2**64):
    if type(value) is not int or not 0 <= value < limit:
        raise ValueError("invalid counter")
    return value


def _parse_protected_baseline(raw, boot_id, policy: ProtectedHostPolicy) -> HostState:
    if (type(raw) is not dict or set(raw) != {"boot_id", "host_oom_kills", "services"}
            or raw["boot_id"] != boot_id or type(raw["services"]) is not list
            or len(raw["services"]) != len(policy.units)):
        raise ValueError("invalid baseline")
    services = []
    for unit, item in zip(policy.units, raw["services"], strict=True):
        if (type(item) is not dict
                or set(item) != {"unit", "invocation", "pid", "restarts", "cgroup", "oom_events"}
                or item["unit"] != unit or ID.fullmatch(item["invocation"]) is None
                or type(item["cgroup"]) is not list or len(item["cgroup"]) != 2
                or type(item["oom_events"]) is not list or len(item["oom_events"]) != len(OOM_FIELDS)):
            raise ValueError("invalid baseline service")
        pid = _bounded_counter(item["pid"], 2**31)
        device, inode = map(_bounded_counter, item["cgroup"])
        if pid < 2 or inode == 0:
            raise ValueError("invalid baseline service identity")
        services.append(ProtectedService(unit, item["invocation"], pid, _bounded_counter(item["restarts"], 10**10),
                                         (device, inode), tuple(map(_bounded_counter, item["oom_events"]))))
    return HostState(boot_id, _bounded_counter(raw["host_oom_kills"]), tuple(services))


def _parse_probe_start(raw, run, plan_digest, policy):
    try:
        fields = json.loads(raw)
        if (type(fields) is not dict
                or set(fields) != {"version", "bootId", "runId", "deadlineNs", "approvalSha256", "activation",
                                   "sliceDevice", "sliceInode", "protectedHost", "leaseDigest"}
                or type(fields["version"]) is not int or fields["version"] != 1
                or fields["bootId"] != run.boot_id or fields["runId"] != run.run_id
                or fields["deadlineNs"] != str(run.deadline_ns) or fields["approvalSha256"] != plan_digest
                or re.fullmatch(r"[0-9a-f]{64}", plan_digest) is None
                or ID.fullmatch(fields["activation"]) is None
                or re.fullmatch(r"[0-9a-f]{64}", fields["leaseDigest"]) is None
                or raw != (json.dumps(fields, separators=(",", ":"), sort_keys=True) + "\n").encode("ascii")):
            raise ValueError("invalid start binding")
        device = _bounded_counter(fields["sliceDevice"])
        inode = _bounded_counter(fields["sliceInode"])
        if inode == 0:
            raise ValueError("invalid slice identity")
        baseline = _parse_protected_baseline(fields["protectedHost"], run.boot_id, policy)
        return ProbeStartEvidence(fields["activation"], Identity(device, inode), baseline, fields["leaseDigest"])
    except (RecursionError, TypeError, ValueError) as error:
        raise ProbeRefused("sealed probe start evidence does not bind the approved run") from error


def verify_stopped_systemd_probe(io, gate, run, *, plan_digest) -> ProbeStartEvidence:
    """Prove the recorded same-boot slice is empty, while retaining the closed witness."""
    deadline = io.clock() + STOP_NS
    with io.until(deadline):
        sealed = gate.read_recovery_start(run)
        evidence = _parse_probe_start(sealed, run, plan_digest, io.protected_policy)
        service = io.state(SERVICE)
        parent = io.state(SLICE)
        if service == UnitState("inactive", "dead", "", "", "", 0):
            # A former systemd-run process can outlive the witness lock. Absence by
            # itself cannot distinguish collection from submission still pending.
            if run.invocation is None:
                raise ProbeRefused("probe start acknowledgement is missing")
        elif (not service.idle() or service.activation != evidence.activation
              or (run.invocation is not None and service.invocation != run.invocation)):
            raise ProbeRefused("could not prove the owned probe service is idle")
        if parent.active != "active" or parent.group != SLICE_GROUP or parent.job:
            raise ProbeRefused("recorded probe slice is unavailable")
        receipt = {"check": "verify-empty-slice", "sliceDevice": evidence.slice.device,
                   "sliceInode": evidence.slice.inode}
        if (io.cgroup(SLICE_GROUP) != evidence.slice
                or io.verifier("verify-empty-slice", *evidence.slice.args()) != receipt
                or io.state(SERVICE) != service or io.state(SLICE) != parent
                or io.cgroup(SLICE_GROUP) != evidence.slice or gate.read_recovery_start(run) != sealed
                or io.clock() >= deadline):
            raise ProbeRefused("could not verify the bound probe slice is empty")
    return evidence


def run_systemd_probe(host: ProtectedProbeHost, gate, *, digests, device_policy_sha256, plan_digest,
                      protected_policy: ProtectedHostPolicy, run_id, deadline_ns):
    """Trusted entry from the approved host coordinator, with no arbitrary commands or paths."""
    if os.geteuid() != 0:
        raise ProbeRefused("the fixed systemd probe requires its privileged supervisor")
    def seal_start_evidence(activation, slice_id, protected_host):
        gate.seal_start_evidence(plan_digest, activation, slice_id.device, slice_id.inode, protected_host,
                                 host.verified_lease_digest())

    io = LinuxProbeIO(digests, device_policy_sha256, protected_policy)
    operations = SystemdProbeOperations(io, host, deadline_ns, seal_start_evidence)
    try:
        return supervise_probe(operations, gate, run_id=run_id, deadline_ns=deadline_ns)
    finally:
        operations.close()
