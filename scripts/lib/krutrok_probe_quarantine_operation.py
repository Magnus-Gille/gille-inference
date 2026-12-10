"""Owner-approved host operation for retaining an exact same-boot orphan lease."""

from contextlib import ExitStack
from dataclasses import dataclass
import hashlib
import os
import re
import stat

from .accounted_host_io import PinnedDirectory, canonical, decode_json
from .krutrok_probe_host import HostState
from .krutrok_probe_quarantine import QuarantineApproval, quarantine_orphaned_lease
from .krutrok_probe_supervisor import BOOT_ID, HOST_WITNESS, ID, ProbeRefused
from .krutrok_probe_systemd import Identity, parse_protected_baseline

RECOVERY_PLAN_NAME = "quarantine-approval.json"
READINESS_PLAN_NAME = "readiness-approval.json"
QUEUE_PARENT = "/var/lib/gille-inference/gateway"
ARCHIVE = f"{HOST_WITNESS}/quarantine"
QUARANTINE_NS = 30_000_000_000
SAFE_INTEGER = 2**53 - 1
SHA256 = re.compile(r"[0-9a-f]{64}")


@dataclass(frozen=True)
class ApprovedOrphanRetention:
    boot: str
    run: str
    operator_digest: str
    launch_digest: str
    wall_expiry_ms: int
    boot_expiry_ns: int
    gateway_uid: int
    lease_root: Identity
    archive: Identity
    protected_host: HostState
    resume_intent_sha256: str | None


def _digest(value):
    return type(value) is str and SHA256.fullmatch(value) is not None


def _identity(value):
    if (type(value) is not list or len(value) != 2 or any(type(item) is not int for item in value)
            or not 0 <= value[0] <= SAFE_INTEGER or not 0 < value[1] <= SAFE_INTEGER):
        raise ValueError("invalid pinned directory identity")
    return Identity(*value)


def parse_retention_plan(raw, policy, *, restore_only=False):
    try:
        # A single canonical document keeps the root and operator interpretations identical.
        if not raw.endswith(b"\n"):
            raise ValueError("missing canonical record terminator")
        fields = decode_json(raw[:-1])
        if (type(fields) is not dict or set(fields) != {
                "version", "operation", "bootId", "runId", "operatorSha256", "launchSha256", "notAfterEpochMs",
                "notAfterBoottimeNs", "gatewayUid", "leaseRoot", "archive", "protectedHost", "resumeIntentSha256",
        } or type(fields["version"]) is not int or fields["version"] != 1
                or fields["operation"] != ("restore-quarantined" if restore_only else "retain-orphan")
                or (restore_only and fields["resumeIntentSha256"] is None)
                or BOOT_ID.fullmatch(fields["bootId"]) is None or ID.fullmatch(fields["runId"]) is None
                or not _digest(fields["operatorSha256"]) or not _digest(fields["launchSha256"])
                or type(fields["notAfterEpochMs"]) is not int or not 0 < fields["notAfterEpochMs"] <= SAFE_INTEGER
                or type(fields["notAfterBoottimeNs"]) is not str
                or re.fullmatch(r"[1-9][0-9]{0,19}", fields["notAfterBoottimeNs"]) is None
                or int(fields["notAfterBoottimeNs"]) >= 2**64
                or type(fields["gatewayUid"]) is not int or not 0 < fields["gatewayUid"] < 2**31
                or (fields["resumeIntentSha256"] is not None and not _digest(fields["resumeIntentSha256"]))):
            raise ValueError("invalid exact recovery plan")
        lease_root, archive = _identity(fields["leaseRoot"]), _identity(fields["archive"])
        if lease_root.device != archive.device or lease_root == archive:
            raise ValueError("archive must be distinct and on the queue filesystem")
        return ApprovedOrphanRetention(
            fields["bootId"], fields["runId"], fields["operatorSha256"], fields["launchSha256"],
            fields["notAfterEpochMs"], int(fields["notAfterBoottimeNs"]), fields["gatewayUid"], lease_root, archive,
            parse_protected_baseline(fields["protectedHost"], fields["bootId"], policy),
            fields["resumeIntentSha256"],
        )
    except (ValueError, KeyError, TypeError, RecursionError) as error:
        raise ProbeRefused("invalid separately approved Krutrök recovery plan") from error


def root_digest(identity):
    return hashlib.sha256(canonical(["gpu-lease-root-v1", identity.device, identity.inode])).hexdigest()


class PinnedRecoveryQueue:
    """Follow only the two fixed names beneath the trusted gateway state parent."""

    def __init__(self, gateway_uid, resources: ExitStack):
        self.parent = PinnedDirectory(QUEUE_PARENT, private_target=False)
        resources.callback(self.parent.close)
        self.gateway_uid = gateway_uid
        self.entries = []
        parent_fd = self.parent.fd
        for name in ("data", "gpu-leases"):
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
            fd = os.open(name, flags, dir_fd=parent_fd)
            resources.callback(os.close, fd)
            self.entries.append((parent_fd, name, fd, self._metadata(os.fstat(fd))))
            parent_fd = fd
        self.fd = parent_fd
        self.check()

    def _metadata(self, sample):
        if (not stat.S_ISDIR(sample.st_mode) or sample.st_uid not in (0, self.gateway_uid)
                or sample.st_mode & 0o022):
            raise ProbeRefused("canonical queue has an untrusted owner or mode")
        return sample.st_dev, sample.st_ino, sample.st_mode, sample.st_uid, sample.st_gid

    def check(self):
        self.parent.check()
        for parent, name, fd, original in self.entries:
            if (self._metadata(os.fstat(fd)) != original
                    or self._metadata(os.stat(name, dir_fd=parent, follow_symlinks=False)) != original):
                raise ProbeRefused("canonical queue directory changed")


def retain_approved_orphan(io, gate, run, plan, approval_digest, deadline_ns, queue, archive,
                           controls, verify_approvals, *, restore_only=False):
    if ((run.boot_id, run.run_id) != (plan.boot, plan.run) or gate.boot_id != plan.boot
            or Identity.from_stat(os.fstat(archive.fd)) != plan.archive):
        raise ProbeRefused("quarantine approval does not bind this run and archive")
    queue.check()
    if Identity.from_stat(os.fstat(queue.fd)) != plan.lease_root:
        raise ProbeRefused("quarantine approval does not bind the canonical queue")
    approval = QuarantineApproval(plan.boot, plan.run, plan.launch_digest, approval_digest,
                                  plan.lease_root, plan.gateway_uid, deadline_ns, plan.resume_intent_sha256)
    with io.until(deadline_ns), ExitStack() as processes:
        expected = plan.protected_host
        pinned = []
        for service in expected.services:
            fd = io.pin(service.pid)
            processes.callback(io.close, fd)
            pinned.append(fd)

        def verify_host():
            verify_approvals()
            if (Identity.from_stat(os.fstat(archive.fd)) != plan.archive
                    or io.protected_state() != expected or not all(io.alive(fd) for fd in pinned)
                    or io.clock() >= deadline_ns):
                raise ProbeRefused("approved current protected host changed during orphan recovery")

        channels = iter(controls)
        expected_root = root_digest(plan.lease_root)

        def verify_health(evidence, state):
            verify_host()
            previous = next(service for service in evidence.protected_host.services if service.unit == "home-gateway.service")
            current = next(service for service in expected.services if service.unit == "home-gateway.service")
            if previous.pid == current.pid or previous.invocation == current.invocation:
                raise ProbeRefused("orphan recovery requires the approved replacement gateway invocation")
            control = next(channels, None)
            if control is None:
                raise ProbeRefused("orphan recovery exceeded its two gateway observations")
            mutex, oom = control.observe_recovery(run, evidence.lease_digest, lease_root_digest=expected_root)
            if mutex != state or oom != expected.host_oom_kills:
                raise ProbeRefused("gateway health did not match the approved host and queue state")
            verify_host()

        def verify_mutation_authority():
            verify_host()
            # Host sampling can take time, so recheck exact files and both clocks last.
            verify_approvals()

        verify_host()
        outcome = quarantine_orphaned_lease(
            io, gate, run, queue, archive, approval, verify_health=verify_health,
            verify_authority=verify_mutation_authority if restore_only else verify_approvals,
            restore_only=restore_only,
        )
        if not restore_only:
            verify_host()
        if next(channels, None) is not None:
            raise ProbeRefused("orphan recovery did not consume both gateway observations")
        return outcome
