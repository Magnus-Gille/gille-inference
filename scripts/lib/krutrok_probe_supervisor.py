"""Privileged witness and lifecycle for an owner-approved Krutrök accounting probe.

The adapter must verify the live window, prepared unit, and host recovery. This module
does not authorize an evaluation, take a lease, install a service, or accept RPC input.
"""
from __future__ import annotations

from collections.abc import Callable
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import asdict, dataclass
import fcntl
import json
import os
import re
import secrets
import stat
import time
from typing import Protocol

from .accounted_host_io import PinnedDirectory, boottime_ns, read_kernel_file, rename_noreplace

WITNESS = "witness.json"
START_EVIDENCE = "probe-start.json"
MAX_START_EVIDENCE = 16_384
LOCK = "supervisor.lock"
LEASE_WRITERS_LOCK = "lease-writers.lock"
RELEASE = "release"
HOST_WITNESS = "/var/lib/gille-gpu-recovery"
HOST_STAGE = "/run/krutrok-gpu-accounting"
BOOT_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ID = re.compile(r"[0-9a-f]{32}")
WORK_NS = 8_000_000_000
STOP_NS = 3_000_000_000
RESERVE_NS = WORK_NS + STOP_NS
WRITER_WAIT_SECONDS = 0.25


class ProbeRefused(RuntimeError):
    pass


class ProbeWriterBusy(ProbeRefused):
    pass


class TrustedProbeOperations(Protocol):
    def verify_window_and_host(self) -> None:
        """Verify approved identity, exclusive drain and protected state under the writer lock."""

    def retire_without_start(self) -> None:
        """Verify the unstarted probe and retire the exclusive window without claiming approval."""

    def prepare_unit(self) -> str:
        """Start the fixed waiting unit and return its systemd invocation ID."""

    def verify_prepared_unit(self, invocation: str) -> Callable[[], None]:
        """Verify the prepared unit and return the final deadline and cancellation check."""

    def observe_probe(self, invocation: str) -> object:
        """Observe this invocation with the approved deadline and host reserves."""

    def stop_and_verify_empty(self, invocation: str | None) -> None:
        """Reconcile even an ambiguous start, stop only owned work, and prove the pinned slice empty."""

    def verify_restoration(self) -> None:
        """Verify the resident models, protected services and host OOM baseline."""

    def release_window_and_verify(self) -> None:
        """Close the owned gateway maintenance window and verify its release."""


@dataclass(frozen=True)
class ClosedProbeRun:
    boot_id: str
    run_id: str
    deadline_ns: int
    invocation: str | None


class TrustedProbeRecovery(Protocol):
    def reconcile_and_verify_empty(self, run: ClosedProbeRun) -> None:
        """Bind the owner-approved run and window, stop only its unit, and verify emptiness."""

    def verify_restoration(self) -> None:
        """Verify protected host state against the independently retained baseline."""

    def release_window_and_verify(self) -> None:
        """Reconcile the previously owned window or prove it is already closed."""


class TrustedProbeBootRecovery(Protocol):
    def verify_no_probe_or_foreign_window(self, previous_boot: str) -> None:
        """Verify the new boot has no prior probe workload or outstanding foreign lease."""

    def verify_boot_health(self) -> None:
        """Verify current-boot device, model, image and gateway health."""


def record(boot_id: str, state: str, *, run_id: str | None = None, deadline_ns: int | None = None) -> bytes:
    witness = {"version": 1, "bootId": boot_id, "state": state}
    if run_id is not None:
        witness["runId"] = run_id
        witness["deadlineNs"] = str(deadline_ns)
    return (json.dumps(witness, separators=(",", ":")) + "\n").encode("ascii")


def identity(metadata):
    return (metadata.st_dev, metadata.st_ino, metadata.st_mode, metadata.st_uid, metadata.st_nlink)


def check_file(metadata, directory, mode):
    if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != directory.owner_uid
            or metadata.st_mode != (stat.S_IFREG | mode) or metadata.st_nlink != 1
            or metadata.st_dev != os.fstat(directory.fd).st_dev):
        raise ProbeRefused("untrusted probe control file")


def read_record(directory: PinnedDirectory, name: str, *, mode=0o644, maximum=512) -> bytes:
    directory.check()
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory.fd)
    try:
        before = os.fstat(fd)
        check_file(before, directory, mode)
        value = os.read(fd, maximum + 1)
        after = os.fstat(fd)
        path_stat = os.stat(name, dir_fd=directory.fd, follow_symlinks=False)
        if (len(value) != before.st_size or len(value) > maximum
                or identity(before) != identity(after) or identity(after) != identity(path_stat)
                or before.st_mtime_ns != after.st_mtime_ns or before.st_ctime_ns != after.st_ctime_ns):
            raise ProbeRefused("probe control file changed while being read")
        directory.check()
        return value
    finally:
        os.close(fd)


def publish(directory: PinnedDirectory, name: str, value: bytes, rename, *, mode=0o644, maximum=512) -> None:
    if not 0 < len(value) <= maximum:
        raise ProbeRefused("probe record exceeds its publication bound")
    temporary = ".probe-" + secrets.token_hex(16)
    directory.check()
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                 0o600, dir_fd=directory.fd)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb", closefd=False) as stream:
            stream.write(value)
            stream.flush()
        os.fsync(fd)
        written = os.fstat(fd)
        check_file(written, directory, mode)
        if written.st_size != len(value) or identity(written) != identity(
                os.stat(temporary, dir_fd=directory.fd, follow_symlinks=False)):
            raise ProbeRefused("prepared probe record changed")
        directory.check()
        rename(directory.fd, temporary, name)
        os.fsync(directory.fd)
        if read_record(directory, name, mode=mode, maximum=maximum) != value:
            raise ProbeRefused("published probe record changed")
    finally:
        os.close(fd)
        # Only the name created by this invocation is eligible for cleanup.
        try:
            os.unlink(temporary, dir_fd=directory.fd)
        except FileNotFoundError:
            pass


def replace(directory_fd, source, destination):
    os.replace(source, destination, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)


@contextmanager
def locked_lease_writers(witness):
    """Use the same kernel lock as the gateway and canonical lease clients."""
    witness.check()
    try:
        fd = os.open(LEASE_WRITERS_LOCK, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                     dir_fd=witness.fd)
    except OSError as error:
        raise ProbeRefused("GPU lease writer lock is unavailable") from error
    try:
        original = os.fstat(fd)
        check_file(original, witness, 0o640)
        if original.st_size != 0:
            raise ProbeRefused("GPU lease writer lock has unexpected content")
        retry_until = time.monotonic() + WRITER_WAIT_SECONDS
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as error:
                remaining = retry_until - time.monotonic()
                if remaining <= 0:
                    raise ProbeWriterBusy("GPU lease writers could not be excluded") from error
                time.sleep(min(0.01, remaining))
            except OSError as error:
                raise ProbeRefused("GPU lease writer lock could not be acquired") from error
        current = os.stat(LEASE_WRITERS_LOCK, dir_fd=witness.fd, follow_symlinks=False)
        if identity(original) != identity(current) or original.st_gid != current.st_gid or current.st_size != 0:
            raise ProbeRefused("GPU lease writer lock changed")
        witness.check()
        yield
    finally:
        os.close(fd)


class DurableProbeGate:
    def __init__(self, witness, stage, lock_fd, boot_id, *, clock, publish_release, writer_guard):
        if BOOT_ID.fullmatch(boot_id) is None:
            raise ProbeRefused("invalid host boot identity")
        self.witness = witness
        self.stage = stage
        self.lock_fd = lock_fd
        self.boot_id = boot_id
        self.clock = clock
        self.publish_release = publish_release
        self.writer_guard = writer_guard
        self.used = False
        self.run_id = None
        self.deadline_ns = None
        self.blocked_record = None
        self.attempted_block = None
        self.recovery_only = False
        self.adopted_recovery = None
        self.issued = None
        self.start_evidence = None

    def require_unused(self) -> None:
        if self.used:
            raise ProbeRefused("probe supervisor lock already used for a lifecycle")

    def check_lock(self):
        self.witness.check()
        self.stage.check()
        fd_metadata = os.fstat(self.lock_fd)
        check_file(fd_metadata, self.witness, 0o600)
        path_metadata = os.stat(LOCK, dir_fd=self.witness.fd, follow_symlinks=False)
        if identity(fd_metadata) != identity(path_metadata):
            raise ProbeRefused("probe supervisor lock changed")

    def require_empty_stage(self) -> None:
        self.stage.check()
        try:
            os.stat(RELEASE, dir_fd=self.stage.fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        raise ProbeRefused("unresolved probe release in staging")

    def prior_ready_boot(self) -> str:
        self.check_lock()
        self.require_empty_stage()
        value = read_record(self.witness, WITNESS)
        try:
            previous_boot = json.loads(value)["bootId"]
            if (self.run_id is not None or not isinstance(previous_boot, str)
                    or BOOT_ID.fullmatch(previous_boot) is None or previous_boot == self.boot_id
                    or value not in (record(previous_boot, "ready"), record(previous_boot, "ready")[:-1])):
                raise ValueError("not a previous ready boot")
        except (ValueError, KeyError, TypeError) as error:
            raise ProbeRefused("witness does not hold a previous ready boot") from error
        return previous_boot

    def renew_after_verified_boot(self, previous_boot: str) -> None:
        with self.writer_guard(self.witness):
            self.require_unused()
            if self.prior_ready_boot() != previous_boot:
                raise ProbeRefused("previous ready boot changed during reconciliation")
            self.used = True
            publish(self.witness, WITNESS, record(self.boot_id, "ready"), replace)

    def require_reserve(self, deadline_ns: int) -> None:
        if (type(deadline_ns) is not int or not 0 < deadline_ns < 2**64
                or deadline_ns - self.clock() < RESERVE_NS):
            raise ProbeRefused("probe window has insufficient work and stop reserve")

    def require_ready_to_start(self) -> None:
        self.require_unused()
        self.check_lock()
        ready = record(self.boot_id, "ready")
        if read_record(self.witness, WITNESS) not in (ready, ready[:-1]):
            raise ProbeRefused("host recovery is not ready for a new probe")
        self.require_empty_stage()

    def block(self, run_id: str, deadline_ns: int, verify_before_publish=lambda: None) -> None:
        self.require_unused()
        self.require_reserve(deadline_ns)
        if ID.fullmatch(run_id) is None:
            raise ProbeRefused("invalid probe run")
        with self.writer_guard(self.witness):
            self.require_ready_to_start()
            self.require_reserve(deadline_ns)
            verify_before_publish()
            self.require_ready_to_start()
            self.require_reserve(deadline_ns)
            self.used = True
            self.attempted_block = record(self.boot_id, "closed", run_id=run_id, deadline_ns=deadline_ns)
            publish(self.witness, WITNESS, self.attempted_block, replace)
            self.claim_block(run_id, deadline_ns, self.attempted_block)

    def claim_block(self, run_id: str, deadline_ns: int, value: bytes) -> None:
        self.run_id = run_id
        self.deadline_ns = deadline_ns
        self.blocked_record = value

    def reconcile_interrupted_block(self, run_id: str, deadline_ns: int) -> bool:
        self.check_lock()
        expected = record(self.boot_id, "closed", run_id=run_id, deadline_ns=deadline_ns)
        if self.attempted_block != expected or read_record(self.witness, WITNESS) != expected:
            return False
        # The replace may have succeeded before its acknowledgement failed.
        # Seal it before cleanup. This path is never allowed to release a probe.
        os.fsync(self.witness.fd)
        self.claim_block(run_id, deadline_ns, expected)
        self.recovery_only = True
        return True

    def adopt_closed_run(self, expected_run_id: str) -> ClosedProbeRun:
        self.require_unused()
        self.check_lock()
        if ID.fullmatch(expected_run_id) is None:
            raise ProbeRefused("invalid recovery claim")
        value = read_record(self.witness, WITNESS)
        try:
            state = json.loads(value)
            boot_id = state["bootId"]
            deadline = state["deadlineNs"]
            if (not isinstance(boot_id, str) or BOOT_ID.fullmatch(boot_id) is None
                    or not isinstance(deadline, str) or re.fullmatch(r"[1-9][0-9]{0,19}", deadline) is None
                    or int(deadline) >= 2**64
                    or value != record(boot_id, "closed", run_id=expected_run_id, deadline_ns=int(deadline))):
                raise ValueError("unbound journal record")
        except (ValueError, KeyError, TypeError) as error:
            raise ProbeRefused("closed witness does not bind the requested recovery") from error
        gate = None
        invocation = None
        if boot_id != self.boot_id:
            # This boot's staging cannot prove ownership of a prior boot's release.
            self.require_empty_stage()
        else:
            try:
                gate = read_record(self.stage, RELEASE)
            except FileNotFoundError:
                pass
            if gate is not None:
                binding = re.fullmatch(rb"([0-9a-f]{32})\n([1-9][0-9]{0,19})\n", gate)
                if binding is None or binding[2].decode("ascii") != deadline:
                    raise ProbeRefused("unrecognized release in recovery staging")
                invocation = binding[1].decode("ascii")

        # Adopting a record permits reconciliation, never another launch.
        self.used = True
        self.claim_block(expected_run_id, int(deadline), value)
        self.issued = gate
        self.recovery_only = True
        self.adopted_recovery = ClosedProbeRun(boot_id, expected_run_id, int(deadline), invocation)
        return self.adopted_recovery

    def read_recovery_start(self, run: ClosedProbeRun) -> bytes:
        self.require_owned_block()
        if self.adopted_recovery is None or run != self.adopted_recovery or run.boot_id != self.boot_id:
            raise ProbeRefused("start evidence requires the adopted run from this boot")
        try:
            staged_release = read_record(self.stage, RELEASE)
        except FileNotFoundError:
            staged_release = None
        if staged_release != self.issued:
            raise ProbeRefused("probe release changed during independent observation")
        try:
            value = read_record(self.witness, START_EVIDENCE, mode=0o600, maximum=MAX_START_EVIDENCE)
        except FileNotFoundError as error:
            raise ProbeRefused("sealed probe start evidence is missing") from error
        self.require_owned_block()
        return value

    def require_owned_block(self):
        self.check_lock()
        if self.run_id is None or read_record(self.witness, WITNESS) != self.blocked_record:
            raise ProbeRefused("lost the owned durable recovery block")

    def seal_start_evidence(self, plan_digest, activation, slice_device, slice_inode, protected_host, lease_digest) -> None:
        self.require_owned_block()
        self.require_reserve(self.deadline_ns)
        if (self.recovery_only or self.issued is not None or self.start_evidence is not None
                or re.fullmatch(r"[0-9a-f]{64}", plan_digest) is None or ID.fullmatch(activation) is None
                or type(lease_digest) is not str or re.fullmatch(r"[0-9a-f]{64}", lease_digest) is None
                or protected_host.boot_id != self.boot_id
                or type(slice_device) is not int or not 0 <= slice_device < 2**64
                or type(slice_inode) is not int or not 0 < slice_inode < 2**64):
            raise ProbeRefused("unbound or repeated probe start evidence")
        evidence = {
            "version": 1, "bootId": self.boot_id, "runId": self.run_id,
            "deadlineNs": str(self.deadline_ns), "approvalSha256": plan_digest,
            "activation": activation, "sliceDevice": slice_device, "sliceInode": slice_inode,
            "protectedHost": asdict(protected_host), "leaseDigest": lease_digest,
        }
        value = (json.dumps(evidence, separators=(",", ":"), sort_keys=True) + "\n").encode("ascii")

        def publish_before_deadline(directory_fd, source, destination):
            self.require_owned_block()
            self.require_reserve(self.deadline_ns)
            replace(directory_fd, source, destination)

        # The current closed run owns the one retained baseline slot. A future
        # run may replace it only after that run has acquired its own block.
        publish(self.witness, START_EVIDENCE, value, publish_before_deadline,
                mode=0o600, maximum=MAX_START_EVIDENCE)
        self.start_evidence = value

    def release(self, invocation: str, check_release: Callable[[], None]) -> None:
        self.require_owned_block()
        if self.recovery_only or ID.fullmatch(invocation) is None or self.issued is not None:
            raise ProbeRefused("invalid or repeated probe release")
        self.require_reserve(self.deadline_ns)
        value = f"{invocation}\n{self.deadline_ns}\n".encode("ascii")
        # A failed publication can still have exposed the gate before fsync.
        self.issued = value

        def publish_before_deadline(directory_fd, source, destination):
            self.require_owned_block()
            if self.start_evidence is not None and read_record(
                    self.witness, START_EVIDENCE, mode=0o600, maximum=MAX_START_EVIDENCE) != self.start_evidence:
                raise ProbeRefused("sealed probe start evidence changed before release")
            self.require_reserve(self.deadline_ns)
            check_release()
            self.publish_release(directory_fd, source, destination)

        publish(self.stage, RELEASE, value, publish_before_deadline)

    def finish_after_verified_restoration(self) -> None:
        with self.writer_guard(self.witness):
            self.require_owned_block()
            try:
                value = read_record(self.stage, RELEASE)
            except FileNotFoundError:
                pass
            else:
                if value != self.issued:
                    raise ProbeRefused("refusing to retire a different probe release")
                os.unlink(RELEASE, dir_fd=self.stage.fd)
                os.fsync(self.stage.fd)
            publish(self.witness, WITNESS, record(self.boot_id, "ready"), replace)
            self.run_id = None
            self.deadline_ns = None
            self.blocked_record = None


@contextmanager
def locked_gate(witness_dir, stage_dir, boot_id, *, owner_uid=0,
                clock=boottime_ns, publish_release=rename_noreplace, writer_guard=nullcontext):
    """Fixed root paths in production. Alternate paths and clock are for isolated fixtures."""
    with ExitStack() as stack:
        witness = PinnedDirectory(str(witness_dir), owner_uid=owner_uid, private_target=False)
        stack.callback(witness.close)
        fd = os.open(LOCK, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=witness.fd)
        stack.callback(os.close, fd)
        check_file(os.fstat(fd), witness, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ProbeRefused("another probe supervisor owns the lock") from error
        stage = PinnedDirectory(str(stage_dir), owner_uid=owner_uid, private_target=False)
        stack.callback(stage.close)
        gate = DurableProbeGate(witness, stage, fd, boot_id, clock=clock, publish_release=publish_release,
                                writer_guard=writer_guard)
        gate.check_lock()
        yield gate


def open_host_gate():
    return locked_gate(HOST_WITNESS, HOST_STAGE, read_kernel_file("/proc/sys/kernel/random/boot_id", 64),
                       writer_guard=locked_lease_writers)


def reconcile_probe_boot(operations: TrustedProbeBootRecovery, gate: DurableProbeGate) -> None:
    """Renew a clean prior boot's ready witness after trusted recovery checks."""
    gate.require_unused()
    previous_boot = gate.prior_ready_boot()
    operations.verify_no_probe_or_foreign_window(previous_boot)
    operations.verify_boot_health()
    gate.renew_after_verified_boot(previous_boot)


def recover_probe(operations: TrustedProbeRecovery, gate: DurableProbeGate, *, run_id: str) -> None:
    """Reconcile one durable closed record without authorizing a replacement probe."""
    retained = gate.adopt_closed_run(run_id)
    operations.reconcile_and_verify_empty(retained)
    operations.verify_restoration()
    operations.release_window_and_verify()
    gate.finish_after_verified_restoration()


def supervise_probe(operations: TrustedProbeOperations, gate: DurableProbeGate, *,
                    run_id: str, deadline_ns: int):
    """Run a single probe. Loss of the supervisor leaves the durable witness closed."""
    gate.require_unused()
    gate.require_reserve(deadline_ns)
    try:
        gate.block(run_id, deadline_ns, operations.verify_window_and_host)
    except BaseException as block_error:
        try:
            if gate.reconcile_interrupted_block(run_id, deadline_ns):
                # Prepare was never called, but still require trusted stop and restore checks.
                operations.stop_and_verify_empty(None)
                operations.verify_restoration()
                operations.release_window_and_verify()
                gate.finish_after_verified_restoration()
            elif isinstance(block_error, ProbeWriterBusy):
                gate.require_ready_to_start()
                operations.retire_without_start()
        except BaseException as cleanup_error:
            raise BaseExceptionGroup("could not reconcile the attempted probe block",
                                     [block_error, cleanup_error]) from None
        raise
    work_error = None
    outcome = None
    invocation = None
    try:
        gate.require_reserve(deadline_ns)
        invocation = operations.prepare_unit()
        check_release = operations.verify_prepared_unit(invocation)
        gate.release(invocation, check_release)
        outcome = operations.observe_probe(invocation)
    except BaseException as error:
        work_error = error

    try:
        # Even a failed prepare response can mean a started systemd unit.
        operations.stop_and_verify_empty(invocation)
        operations.verify_restoration()
        operations.release_window_and_verify()
        gate.finish_after_verified_restoration()
    except BaseException as cleanup_error:
        if work_error is not None:
            raise BaseExceptionGroup("probe failed and recovery could not be verified",
                                     [work_error, cleanup_error]) from None
        raise
    if work_error is not None:
        raise work_error
    return outcome
