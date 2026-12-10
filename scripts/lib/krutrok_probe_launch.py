"""Root entry for one owner-approved, boot-bound Krutrök probe."""

from contextlib import ExitStack, closing
from dataclasses import asdict, dataclass
import hashlib
import json
import os
import re
import signal
import stat
import sys
import time

from .accounted_host_io import PinnedDirectory, Refusal, boottime_ns, read_kernel_file
from .krutrok_probe_host import ProtectedHostPolicy
from .krutrok_probe_recovery import RECOVERY_OBSERVATION_NS, observe_closed_probe
from .krutrok_probe_quarantine_operation import (
    ARCHIVE, QUARANTINE_NS, READINESS_PLAN_NAME, RECOVERY_PLAN_NAME, PinnedRecoveryQueue,
    parse_retention_plan, retain_approved_orphan,
)
from .krutrok_probe_supervisor import BOOT_ID, HOST_STAGE, ID, RESERVE_NS, ProbeRefused, open_host_gate
from .krutrok_probe_systemd import ARTIFACTS, RADEON_ICD, SUPERVISOR_STAGE, LinuxProbeIO
from .krutrok_probe_window import WindowControl, run_gateway_bound_probe

PLAN_NAME = "approval.json"
VULKAN_LOADER = "/usr/lib/x86_64-linux-gnu/libvulkan.so.1"
RADEON_DRIVER = "/usr/lib/x86_64-linux-gnu/libvulkan_radeon.so"
RUNTIME_FILES = (VULKAN_LOADER, RADEON_DRIVER, RADEON_ICD)
SHA256 = re.compile(r"[0-9a-f]{64}")
REVISION = re.compile(r"[0-9a-f]{40}")
PLAN_FIELDS = frozenset(("version", "bootId", "runId", "sourceRevision", "notAfterEpochMs",
                         "notAfterBoottimeNs", "artifactDigests", "runtimeDigests",
                         "devicePolicyDigest", "protectedUnits", "reserveBytes"))


@dataclass(frozen=True)
class LaunchPlan:
    boot: str
    run: str
    revision: str
    wall_expiry_ms: int
    boot_expiry_ns: int
    artifact_digests: dict[str, str]
    runtime_digests: dict[str, str]
    device_policy_digest: str
    protected_policy: ProtectedHostPolicy


def decode_fields(raw):
    def unique_fields(pairs):
        fields = dict(pairs)
        if len(pairs) != len(fields):
            raise ValueError("duplicate key")
        return fields

    return json.loads(raw.decode("ascii"), object_pairs_hook=unique_fields)


def matches(value, pattern):
    return type(value) is str and pattern.fullmatch(value) is not None


def digest_map(value, expected_paths):
    if type(value) is not dict or value.keys() != set(expected_paths) or any(
        not matches(digest, SHA256) for digest in value.values()
    ):
        raise ProbeRefused("incomplete approved launcher digest inventory")
    return value


def parse_plan(raw):
    try:
        body = decode_fields(raw)
        if (type(body) is not dict or body.keys() != PLAN_FIELDS
                or type(body["version"]) is not int or body["version"] != 1
                or not matches(body["bootId"], BOOT_ID) or not matches(body["runId"], ID)
                or not matches(body["sourceRevision"], REVISION)
                or not matches(body["devicePolicyDigest"], SHA256)
                or type(body["notAfterEpochMs"]) is not int or not 0 < body["notAfterEpochMs"] < 2**53
                or type(body["notAfterBoottimeNs"]) is not int or not 0 < body["notAfterBoottimeNs"] < 2**64
                or type(body["protectedUnits"]) is not list):
            raise ProbeRefused("invalid owner-approved probe launch plan")
        return LaunchPlan(
            body["bootId"], body["runId"], body["sourceRevision"], body["notAfterEpochMs"], body["notAfterBoottimeNs"],
            digest_map(body["artifactDigests"], ARTIFACTS), digest_map(body["runtimeDigests"], RUNTIME_FILES),
            body["devicePolicyDigest"], ProtectedHostPolicy(tuple(body["protectedUnits"]), body["reserveBytes"]),
        )
    except (ValueError, RecursionError) as error:
        raise ProbeRefused("invalid owner-approved probe launch plan") from error


def deadline_for(plan, child_deadline_ms, boot, wall_ns, initial_boot_ns, current_boot_ns):
    child_deadline_ns = child_deadline_ms * 1_000_000
    if boot != plan.boot or not wall_ns < child_deadline_ns <= plan.wall_expiry_ms * 1_000_000:
        raise ProbeRefused("probe approval boot or deadline does not match the operator window")
    deadline = min(plan.boot_expiry_ns, initial_boot_ns + child_deadline_ns - wall_ns)
    if current_boot_ns < initial_boot_ns or deadline - current_boot_ns < RESERVE_NS:
        raise ProbeRefused("probe approval has insufficient work and stop reserve")
    return deadline


def validate_run_mount(raw):
    active = {}
    for line in raw.splitlines():
        mount, delim, source = line.partition(b" - ")
        fields, detail = mount.split(), source.split()
        if not delim or len(fields) < 6 or len(detail) < 3:
            raise ProbeRefused("invalid probe mount table")
        target = fields[4]
        if target != b"/run" and not target.startswith(b"/run/"):
            continue
        if target in active or b"ro" not in fields[5].split(b","):
            raise ProbeRefused("probe runtime has a mutable or ambiguous mount")
        active[target] = detail[0]
    if active.get(b"/run") != b"tmpfs" or active.keys() != {b"/run", HOST_STAGE.encode("ascii")}:
        raise ProbeRefused("probe runtime mount isolation does not match the fixed approval")


def file_identity(metadata):
    return metadata.st_dev, metadata.st_ino, metadata.st_size, metadata.st_ctime_ns


def validate_icd(raw):
    try:
        body = decode_fields(raw)
        if body["ICD"]["library_path"] != RADEON_DRIVER:
            raise ProbeRefused("approved Radeon ICD did not select the fixed absolute driver")
    except (ValueError, KeyError, TypeError, RecursionError) as error:
        raise ProbeRefused("invalid Radeon ICD metadata") from error


def read_runtime_file(path, digest):
    resolved = os.path.realpath(path, strict=True)
    if ((path == VULKAN_LOADER and re.fullmatch(re.escape(VULKAN_LOADER) + r"\.[0-9]+\.[0-9]+", resolved) is None)
            or (path != VULKAN_LOADER and resolved != path)):
        raise ProbeRefused("Vulkan runtime path has an unexpected target")
    parent, leaf = os.path.split(resolved)
    with closing(PinnedDirectory(parent, private_target=False)) as directory:
        fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory.fd)
        with os.fdopen(fd, "rb") as source:
            metadata = os.fstat(source.fileno())
            limit = 4096 if path == RADEON_ICD else 64 * 1024 * 1024
            if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != 0 or metadata.st_mode & 0o7022
                    or not 0 < metadata.st_size <= limit):
                raise ProbeRefused("Vulkan runtime artifact has unsafe metadata")
            measured = hashlib.sha256()
            remaining = metadata.st_size
            while remaining:
                data = source.read(min(remaining, 65536))
                if not data:
                    raise ProbeRefused("Vulkan runtime artifact was truncated")
                remaining -= len(data)
                measured.update(data)
            original = file_identity(metadata)
            if (source.read(1) or measured.hexdigest() != digest
                    or file_identity(os.fstat(source.fileno())) != original
                    or file_identity(os.stat(path)) != original):
                raise ProbeRefused("Vulkan runtime artifact does not match the approved file")
            if path == RADEON_ICD:
                source.seek(0)
                validate_icd(source.read(4096))
            directory.check()
            return resolved, original


def read_process_table(pid, name):
    with open(f"/proc/{pid}/{name}", "rb") as source:
        raw = source.read(262145)
    if len(raw) > 262144:
        raise ProbeRefused("probe process table exceeds its read bound")
    return raw


def verify_mapped_loader(raw, resolved, identity):
    device, inode = identity[:2]
    wanted_device = os.major(device), os.minor(device)
    for line in raw.splitlines():
        fields = line.split(maxsplit=5)
        if len(fields) != 6 or fields[-1] != os.fsencode(resolved):
            continue
        try:
            mapped_device = tuple(int(part, 16) for part in fields[3].split(b":"))
            if mapped_device == wanted_device and int(fields[4]) == inode and b"x" in fields[1]:
                return
        except ValueError as error:
            raise ProbeRefused("invalid mapped Vulkan loader identity") from error
    raise ProbeRefused("probe has not mapped the approved Vulkan loader")


def host_boot():
    return read_kernel_file("/proc/sys/kernel/random/boot_id", 64)


class ApprovedProbeHost:
    def __init__(self, directory, plan, plan_digest, deadline, check_work=lambda: None):
        self.directory, self.plan, self.plan_digest, self.deadline = directory, plan, plan_digest, deadline
        self.runtime = None
        self.require_work_authorized = check_work

    def verify_host_preflight(self):
        self.runtime = self._runtime_snapshot()

    def claim_approved_run(self):
        self.require_work_authorized()
        self.directory.read_file(PLAN_NAME, maximum=16384, expected_sha256=self.plan_digest)
        self.directory.publish_once(f"used-{self.plan.run}", (self.plan_digest + "\n").encode("ascii"),
                                    self.deadline - RESERVE_NS)

    def verify_effective_isolation(self, process):
        validate_run_mount(read_process_table(process.pid, "mountinfo"))
        host_stage = os.stat(HOST_STAGE, follow_symlinks=False)
        peer_stage = os.stat(f"/proc/{process.pid}/root{HOST_STAGE}", follow_symlinks=False)
        if (not stat.S_ISDIR(peer_stage.st_mode) or peer_stage.st_uid != 0 or peer_stage.st_mode & 0o022
                or (peer_stage.st_dev, peer_stage.st_ino) != (host_stage.st_dev, host_stage.st_ino)):
            raise ProbeRefused("probe does not see the approved release staging directory")
        self.verify_restoration()
        for path, (resolved, identity) in self.runtime.items():
            peer = os.stat(f"/proc/{process.pid}/root{resolved}", follow_symlinks=False)
            if not stat.S_ISREG(peer.st_mode) or file_identity(peer) != identity:
                raise ProbeRefused(f"probe cannot see the approved Vulkan runtime {os.path.basename(path)}")
        verify_mapped_loader(read_process_table(process.pid, "maps"), *self.runtime[VULKAN_LOADER])

    def verify_restoration(self):
        if self.runtime is None or self._runtime_snapshot() != self.runtime:
            raise ProbeRefused("approved runtime changed before probe release or restoration")

    def _runtime_snapshot(self):
        if host_boot() != self.plan.boot or boottime_ns() >= self.deadline:
            raise ProbeRefused("probe approval expired or host boot changed")
        snapshot = {path: read_runtime_file(path, self.plan.runtime_digests[path]) for path in RUNTIME_FILES}
        if boottime_ns() >= self.deadline:
            raise ProbeRefused("Vulkan runtime could not be verified before expiry")
        return snapshot


def require_approved_entry(plan_digest):
    if sys.platform != "linux" or os.geteuid() != 0 or not sys.flags.isolated or not sys.flags.no_site:
        raise ProbeRefused("probe launcher requires the approved isolated Linux root supervisor")
    if not matches(plan_digest, SHA256):
        raise ProbeRefused("probe launcher requires the exact approval digest")


def run_approved_recovery_observation(plan_digest):
    require_approved_entry(plan_digest)
    deadline = boottime_ns() + RECOVERY_OBSERVATION_NS
    control = WindowControl(3, 4, deadline)
    with closing(PinnedDirectory(SUPERVISOR_STAGE)) as directory, open_host_gate() as gate:
        plan = parse_plan(directory.read_file(PLAN_NAME, maximum=16384, expected_sha256=plan_digest))
        marker_digest = hashlib.sha256((plan_digest + "\n").encode("ascii")).hexdigest()
        used = f"used-{plan.run}"
        directory.read_file(used, maximum=65, expected_sha256=marker_digest)
        if plan.boot != gate.boot_id:
            raise ProbeRefused("recovery observation requires this boot's original probe approval")
        io = LinuxProbeIO(plan.artifact_digests, plan.device_policy_digest, plan.protected_policy)
        observation = observe_closed_probe(io, gate, plan.run, plan_digest=plan_digest,
                                          exchange=control.observe_recovery, deadline_ns=deadline)
        directory.read_file(used, maximum=65, expected_sha256=marker_digest)
        gate.require_owned_block()
        if boottime_ns() >= deadline:
            raise ProbeRefused("recovery observation expired before completion")
        return {"sourceRevision": plan.revision, "bootId": plan.boot, "runId": plan.run,
                "recoveryObservation": observation}


def run_approved_orphan_retention(operator_digest, launch_digest, recovery_digest):
    return _run_approved_orphan_operation(operator_digest, launch_digest, recovery_digest, restore_only=False)


def run_approved_orphan_restoration(operator_digest, launch_digest, readiness_digest):
    return _run_approved_orphan_operation(operator_digest, launch_digest, readiness_digest, restore_only=True)


def _run_approved_orphan_operation(operator_digest, launch_digest, recovery_digest, *, restore_only):
    require_approved_entry(recovery_digest)
    if not matches(operator_digest, SHA256) or not matches(launch_digest, SHA256) or recovery_digest == launch_digest:
        raise ProbeRefused("orphan recovery requires distinct exact approvals")
    plan_name = READINESS_PLAN_NAME if restore_only else RECOVERY_PLAN_NAME
    with ExitStack() as stack:
        directory = stack.enter_context(closing(PinnedDirectory(SUPERVISOR_STAGE)))
        launch = parse_plan(directory.read_file(PLAN_NAME, maximum=16384, expected_sha256=launch_digest))
        plan = parse_retention_plan(
            directory.read_file(plan_name, maximum=16384, expected_sha256=recovery_digest),
            launch.protected_policy, restore_only=restore_only,
        )
        if ((plan.boot, plan.run, plan.operator_digest, plan.launch_digest)
                != (launch.boot, launch.run, operator_digest, launch_digest) or plan.boot != host_boot()):
            raise ProbeRefused("orphan recovery plan differs from this boot's approved operator and probe")
        deadline = min(plan.boot_expiry_ns, boottime_ns() + QUARANTINE_NS)
        marker_digest = hashlib.sha256((launch_digest + "\n").encode("ascii")).hexdigest()

        def verify_approvals():
            if boottime_ns() >= deadline or time.time_ns() >= plan.wall_expiry_ms * 1_000_000:
                raise ProbeRefused("orphan recovery approval expired")
            directory.read_file("operator.json", maximum=16384, expected_sha256=operator_digest)
            directory.read_file(PLAN_NAME, maximum=16384, expected_sha256=launch_digest)
            directory.read_file(f"used-{plan.run}", maximum=65, expected_sha256=marker_digest)
            directory.read_file(plan_name, maximum=16384, expected_sha256=recovery_digest)
            if boottime_ns() >= deadline or time.time_ns() >= plan.wall_expiry_ms * 1_000_000:
                raise ProbeRefused("orphan recovery approval expired")

        verify_approvals()
        descriptors = tuple(os.fstat(fd) for fd in (3, 4, 6, 7))
        if len({(meta.st_dev, meta.st_ino) for meta in descriptors}) != len(descriptors):
            raise ProbeRefused("orphan recovery requires two distinct inherited control pairs")
        controls = (WindowControl(3, 4, deadline), WindowControl(6, 7, deadline))
        gate = stack.enter_context(open_host_gate())
        run = gate.adopt_closed_run(plan.run)
        queue = PinnedRecoveryQueue(plan.gateway_uid, stack)
        archive = stack.enter_context(closing(PinnedDirectory(ARCHIVE)))
        io = LinuxProbeIO(launch.artifact_digests, launch.device_policy_digest, launch.protected_policy)
        outcome = retain_approved_orphan(
            io, gate, run, plan, recovery_digest, deadline, queue, archive, controls, verify_approvals,
            restore_only=restore_only,
        )
        if restore_only:
            return {"sourceRevision": launch.revision, "bootId": plan.boot, "runId": plan.run,
                    "readinessApprovalSha256": recovery_digest, "recoveryWitness": outcome}
        gate.require_owned_block()
        return {"sourceRevision": launch.revision, "bootId": plan.boot, "runId": plan.run,
                "orphanRetention": outcome, "recoveryWitness": "closed"}


def run_approved_probe(plan_digest, child_deadline_ms):
    require_approved_entry(plan_digest)
    cancelled = False

    def cancel_work(_signal, _frame):
        nonlocal cancelled
        cancelled = True

    def require_work():
        if cancelled:
            raise ProbeRefused("owner cancelled the approved probe work")

    previous = signal.signal(signal.SIGUSR1, cancel_work)
    try:
        with closing(PinnedDirectory(SUPERVISOR_STAGE)) as directory:
            plan = parse_plan(directory.read_file(PLAN_NAME, maximum=16384, expected_sha256=plan_digest))
            boot = host_boot()
            initial_boot_ns = boottime_ns()
            wall_ns = time.time_ns()
            deadline = deadline_for(plan, child_deadline_ms, boot, wall_ns, initial_boot_ns, boottime_ns())
            host = ApprovedProbeHost(directory, plan, plan_digest, deadline, require_work)
            with open_host_gate() as gate:
                result = run_gateway_bound_probe(
                    host, gate, digests=plan.artifact_digests, device_policy_sha256=plan.device_policy_digest,
                    plan_digest=plan_digest,
                    protected_policy=plan.protected_policy, run_id=plan.run, deadline_ns=deadline,
                )
            return {"sourceRevision": plan.revision, "bootId": plan.boot, "runId": plan.run,
                    "measurement": asdict(result)}
    finally:
        signal.signal(signal.SIGUSR1, previous)


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    observe = len(args) == 2 and args[0] == "--observe-recovery"
    quarantine = len(args) == 4 and args[0] == "--quarantine-orphan"
    restore = len(args) == 4 and args[0] == "--restore-quarantined"
    if not observe and not quarantine and not restore and (len(args) != 2 or re.fullmatch(r"[1-9][0-9]{0,15}", args[1]) is None):
        print("usage: krutrok-probe.pyz APPROVAL_SHA256 WINDOW_DEADLINE_EPOCH_MS"
              " | --observe-recovery APPROVAL_SHA256"
              " | --quarantine-orphan OPERATOR_SHA256 APPROVAL_SHA256 RECOVERY_SHA256"
              " | --restore-quarantined OPERATOR_SHA256 APPROVAL_SHA256 READINESS_SHA256", file=sys.stderr)
        return 2
    try:
        if quarantine:
            receipt = run_approved_orphan_retention(args[1], args[2], args[3])
        elif restore:
            receipt = run_approved_orphan_restoration(args[1], args[2], args[3])
        elif observe:
            receipt = run_approved_recovery_observation(args[1])
        else:
            receipt = run_approved_probe(args[0], int(args[1]))
        print(json.dumps(receipt, sort_keys=True, separators=(",", ":")))
    except (BaseExceptionGroup, ProbeRefused, Refusal, OSError):
        print("approved Krutrök probe did not complete with verified recovery", file=sys.stderr)
        return 1
    return 0
