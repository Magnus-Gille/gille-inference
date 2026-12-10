"""Retain one proven orphan from a closed Krutrök window, without reopening admission."""

from collections.abc import Callable
from dataclasses import dataclass
import hashlib
from itertools import islice
import json
import os
import re
import stat

from .accounted_host_io import PinnedDirectory, canonical, decode_json, rename_noreplace
from .krutrok_probe_supervisor import BOOT_ID, ID, ClosedProbeRun, ProbeRefused, publish, read_record
from .krutrok_probe_systemd import Identity, ProbeStartEvidence, verify_stopped_systemd_probe

HOLDER = ".holder"
OWNER = "owner.json"
MAX_OWNER = 4096
MAX_INTENT = 2048
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
OWNER_TEMP = re.compile(r"owner\.json\." + UUID.pattern + r"\.tmp")
SHA256 = re.compile(r"[0-9a-f]{64}")
JS_MAX_INT = 2**53 - 1


@dataclass(frozen=True)
class QuarantineApproval:
    """Bindings from a separately authorized, still-current recovery plan."""

    boot_id: str
    run_id: str
    launch_sha256: str
    recovery_sha256: str
    lease_root: Identity
    gateway_uid: int
    expires_ns: int
    resume_intent_sha256: str | None = None


@dataclass(frozen=True)
class HolderSample:
    inode: Identity
    files_sha256: str


def _metadata(sample):
    return (sample.st_dev, sample.st_ino, sample.st_uid, sample.st_gid, sample.st_mode,
            sample.st_size, sample.st_nlink, sample.st_mtime_ns, sample.st_ctime_ns)


def _read_holder_file(directory_fd, name, holder, gateway_uid, sync):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    fd = os.open(name, flags, dir_fd=directory_fd)
    try:
        before = os.fstat(fd)
        minimum = 1 if name == OWNER else 0
        if (not stat.S_ISREG(before.st_mode) or before.st_dev != holder.st_dev
                or before.st_uid != gateway_uid or before.st_mode & 0o022
                or before.st_nlink != 1 or not minimum <= before.st_size <= MAX_OWNER):
            raise ProbeRefused("untrusted orphan lease file")
        raw = os.read(fd, MAX_OWNER + 1)
        if sync:
            os.fsync(fd)
        if (len(raw) != before.st_size or _metadata(before) != _metadata(os.fstat(fd))
                or _metadata(before) != _metadata(os.stat(name, dir_fd=directory_fd, follow_symlinks=False))):
            raise ProbeRefused("orphan lease file changed during measurement")
        return raw
    finally:
        os.close(fd)


def _sample_holder(directory_fd, name, approval, old_gateway_pid, lease_digest, *, sync=False):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    try:
        holder_fd = os.open(name, flags | os.O_DIRECTORY, dir_fd=directory_fd)
    except FileNotFoundError:
        return None
    try:
        holder = os.fstat(holder_fd)
        with os.scandir(holder_fd) as entries_iterator:
            entries = sorted(entry.name for entry in islice(entries_iterator, 3))
        # A terminated heartbeat can leave a partial canonical temporary.
        if (holder.st_dev != approval.lease_root.device or holder.st_uid != approval.gateway_uid
                or holder.st_mode & 0o022 or not 1 <= holder.st_ino <= JS_MAX_INT
                or OWNER not in entries or len(entries) > 2
                or any(name != OWNER and OWNER_TEMP.fullmatch(name) is None for name in entries)):
            raise ProbeRefused("orphan lease directory contains unexpected evidence")
        files = {entry: _read_holder_file(holder_fd, entry, holder, approval.gateway_uid, sync) for entry in entries}
        if sync:
            os.fsync(holder_fd)
        if (_metadata(holder) != _metadata(os.fstat(holder_fd))
                or _metadata(holder) != _metadata(os.stat(name, dir_fd=directory_fd, follow_symlinks=False))):
            raise ProbeRefused("orphan lease directory changed during measurement")
    finally:
        os.close(holder_fd)

    product = files[OWNER]
    try:
        marker = json.loads(product)
    except (ValueError, RecursionError, UnicodeError) as error:
        raise ProbeRefused("invalid orphan lease marker syntax") from error
    if (type(marker) is not dict or set(marker) != {"id", "pid", "host", "heartbeatAt"}
            or type(marker["id"]) is not str or UUID.fullmatch(marker["id"]) is None
            or type(marker["pid"]) is not int or marker["pid"] != old_gateway_pid
            or type(marker["host"]) is not str or re.fullmatch(r"[a-zA-Z0-9_.-]{1,253}", marker["host"]) is None
            or type(marker["heartbeatAt"]) is not int or not 0 <= marker["heartbeatAt"] <= JS_MAX_INT):
        raise ProbeRefused("orphan lease marker does not bind the previous gateway")
    # Match the canonical Node writer ordering, including exact raw bytes. This
    # also rejects repeated fields and alternate number encodings.
    reported = {key: marker[key] for key in ("id", "heartbeatAt", "pid", "host")}
    if product != json.dumps(reported, separators=(",", ":"), ensure_ascii=True).encode("ascii"):
        raise ProbeRefused("orphan lease marker differs from the canonical writer format")
    binding = ["gpu-lease-recovery-v1", marker["id"], marker["pid"], holder.st_dev, holder.st_ino]
    if hashlib.sha256(canonical(binding)).hexdigest() != lease_digest:
        raise ProbeRefused("orphan lease identity differs from sealed start evidence")
    content = {entry: hashlib.sha256(raw).hexdigest() for entry, raw in files.items()}
    return HolderSample(Identity(holder.st_dev, holder.st_ino), hashlib.sha256(canonical(content)).hexdigest())


def _require_absent_pid(pid):
    try:
        descriptor = os.pidfd_open(pid)
    except ProcessLookupError:
        return
    os.close(descriptor)
    # A reused numeric PID is deliberately treated as ambiguous.
    raise ProbeRefused("previous gateway PID is still present")


def quarantine_orphaned_lease(
    io, gate, run: ClosedProbeRun, queue, retained: PinnedDirectory, approval: QuarantineApproval,
    *, verify_health: Callable[[ProbeStartEvidence, str], None], verify_authority: Callable[[], None],
    restore_only: bool = False, rename=rename_noreplace,
) -> str:
    """Retain the approved mutex or restore readiness from an exact retained archive.

    The trusted caller supplies the pinned canonical queue, the private root archive,
    and verifies authorized protected-service and authenticated gateway health in
    verify_health. The caller rechecks exact approved inputs and both expiry
    clocks at each mutation through verify_authority. An explicitly approved
    restoration requires an already retained archive and never moves a holder.
    """
    if (not isinstance(approval, QuarantineApproval) or not isinstance(run, ClosedProbeRun)
            or BOOT_ID.fullmatch(approval.boot_id) is None or ID.fullmatch(approval.run_id) is None
            or (run.boot_id, run.run_id) != (approval.boot_id, approval.run_id)
            or not isinstance(approval.lease_root, Identity)
            or not 0 <= approval.lease_root.device <= JS_MAX_INT
            or not 1 <= approval.lease_root.inode <= JS_MAX_INT
            or type(approval.gateway_uid) is not int or not 0 <= approval.gateway_uid < 2**31
            or type(approval.expires_ns) is not int or not run.deadline_ns < approval.expires_ns < 2**64
            or SHA256.fullmatch(approval.launch_sha256) is None
            or SHA256.fullmatch(approval.recovery_sha256) is None
            or approval.launch_sha256 == approval.recovery_sha256
            or (restore_only and approval.resume_intent_sha256 is None)
            or (approval.resume_intent_sha256 is not None
                and SHA256.fullmatch(approval.resume_intent_sha256) is None)):
        raise ProbeRefused("invalid separate same-boot orphan recovery approval")

    archive = f"holder-{run.run_id}"
    intent = f"intent-{run.run_id}.json"

    def check_boundary():
        gate.require_owned_block()
        if gate.adopted_recovery != run or gate.boot_id != run.boot_id:
            raise ProbeRefused("orphan recovery does not match the adopted run")
        queue.check()
        retained.check()
        root, target = os.fstat(queue.fd), os.fstat(retained.fd)
        root_identity = Identity(root.st_dev, root.st_ino)
        archive_identity = Identity(target.st_dev, target.st_ino)
        if (root_identity != approval.lease_root or not stat.S_ISDIR(root.st_mode)
                or target.st_dev != root.st_dev or root_identity == archive_identity
                or retained.owner_uid != os.geteuid() or target.st_uid != retained.owner_uid
                or target.st_mode != (stat.S_IFDIR | 0o700)):
            raise ProbeRefused("orphan recovery requires the approved queue and a private same-filesystem archive")
        if io.clock() >= approval.expires_ns:
            raise ProbeRefused("orphan recovery approval expired")
        return archive_identity

    with gate.lease_writer_section(), io.until(approval.expires_ns):
        archive_identity = check_boundary()
        evidence = verify_stopped_systemd_probe(io, gate, run, plan_digest=approval.launch_sha256)
        old_gateway, = [service for service in evidence.protected_host.services
                        if service.unit == "home-gateway.service"]

        def sample(directory, name, *, sync=False):
            return _sample_holder(directory.fd, name, approval, old_gateway.pid, evidence.lease_digest, sync=sync)

        def read_intent():
            try:
                return read_record(retained, intent, mode=0o600, maximum=MAX_INTENT)
            except FileNotFoundError:
                return None

        def verify(state):
            verify_health(evidence, state)
            if (check_boundary() != archive_identity
                    or verify_stopped_systemd_probe(io, gate, run, plan_digest=approval.launch_sha256) != evidence):
                raise ProbeRefused("orphan recovery boundary changed")
            _require_absent_pid(old_gateway.pid)

        source, saved = sample(queue, HOLDER), sample(retained, archive)
        if restore_only and (source is not None or saved is None):
            raise ProbeRefused("readiness requires an absent canonical holder and an already retained lease")
        if (source is None) == (saved is None):
            raise ProbeRefused("orphan recovery needs exactly one canonical or retained lease")
        holder = source if source is not None else saved
        fields = {
            "version": 1, "bootId": run.boot_id, "runId": run.run_id,
            "launchSha256": approval.launch_sha256, "recoverySha256": approval.recovery_sha256,
            "leaseSha256": evidence.lease_digest, "filesSha256": holder.files_sha256,
            "queue": approval.lease_root.args(), "archive": archive_identity.args(),
            "holder": holder.inode.args(), "gatewayPid": old_gateway.pid, "gatewayUid": approval.gateway_uid,
        }
        previous = read_intent()
        if approval.resume_intent_sha256 is not None:
            if (previous is None or not previous.endswith(b"\n")
                    or hashlib.sha256(previous).hexdigest() != approval.resume_intent_sha256):
                raise ProbeRefused("renewed orphan recovery approval does not bind the retained intent")
            historical = decode_json(previous[:-1])
            historical_approval = historical.get("recoverySha256") if type(historical) is dict else None
            if (type(historical_approval) is not str or SHA256.fullmatch(historical_approval) is None
                    or historical_approval == approval.recovery_sha256):
                raise ProbeRefused("invalid original approval in retained recovery intent")
            # A new owner approval may resume the exact earlier transaction.
            # It must never rewrite the first intent or change its identity bindings.
            fields["recoverySha256"] = historical_approval
        value = canonical(fields) + b"\n"
        if previous != value and (previous is not None or saved is not None):
            raise ProbeRefused("orphan lease archive lacks its exact prior recovery intent")

        def publish_intent(directory_fd, temporary, name):
            if check_boundary() != archive_identity:
                raise ProbeRefused("orphan archive changed before intent publication")
            verify_authority()
            rename_noreplace(directory_fd, temporary, name)

        verify("matched" if source is not None else "absent")
        if source is not None:
            if previous is None:
                publish(retained, intent, value, publish_intent, mode=0o600, maximum=MAX_INTENT)
            # Sync a visible intent even if its previous publication was interrupted.
            os.fsync(retained.fd)
            if (check_boundary() != archive_identity or read_intent() != value
                    or sample(queue, HOLDER, sync=True) != holder or sample(retained, archive) is not None):
                raise ProbeRefused("orphan lease changed before retention")
            _require_absent_pid(old_gateway.pid)
            if check_boundary() != archive_identity:
                raise ProbeRefused("orphan archive changed before retention")
            verify_authority()
            rename(queue.fd, HOLDER, archive, target_directory_fd=retained.fd)

        def verify_archive(*, sync=False):
            if (sample(queue, HOLDER) is not None or sample(retained, archive, sync=sync) != holder
                    or read_intent() != value or check_boundary() != archive_identity):
                raise ProbeRefused("retained orphan lease could not be reconciled")

        os.fsync(retained.fd)
        os.fsync(queue.fd)
        if restore_only:
            verify_archive(sync=True)
            readiness_name = f"readiness-{run.run_id}-{approval.recovery_sha256}.json"
            readiness_record = canonical({
                "version": 1, "state": "verified-before-ready", "bootId": run.boot_id, "runId": run.run_id,
                "deadlineNs": str(run.deadline_ns), "leaseSha256": evidence.lease_digest,
                "readinessApprovalSha256": approval.recovery_sha256, "intentSha256": approval.resume_intent_sha256,
            }) + b"\n"
            readiness_recorded = False

            def authorize_restoration():
                verify_archive()
                _require_absent_pid(old_gateway.pid)
                if readiness_recorded and read_record(
                        retained, readiness_name, mode=0o600, maximum=MAX_INTENT) != readiness_record:
                    raise ProbeRefused("readiness authorization record changed")
                verify_authority()

            def publish_readiness_record(directory_fd, temporary, name):
                authorize_restoration()
                rename_noreplace(directory_fd, temporary, name)

            def verify_before_ready():
                nonlocal readiness_recorded
                verify("absent")
                try:
                    previous_readiness = read_record(retained, readiness_name, mode=0o600, maximum=MAX_INTENT)
                except FileNotFoundError:
                    publish(retained, readiness_name, readiness_record, publish_readiness_record,
                            mode=0o600, maximum=MAX_INTENT)
                else:
                    if previous_readiness != readiness_record:
                        raise ProbeRefused("conflicting readiness authorization record")
                    os.fsync(retained.fd)
                readiness_recorded = True

            gate.finish_locked_after_verified_restoration(
                verify_before_ready=verify_before_ready, verify_authority=authorize_restoration,
            )
            return "ready"

        verify("absent")
        verify_archive(sync=True)
        return "quarantined" if source is not None else "reconciled"
