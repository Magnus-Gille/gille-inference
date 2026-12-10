from contextlib import nullcontext
import fcntl
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts.lib.accounted_host_io import rename_noreplace
from scripts.lib.krutrok_probe_supervisor import (
    ClosedProbeRun, LEASE_WRITERS_LOCK, ProbeRefused, locked_gate, locked_lease_writers,
    reconcile_probe_boot, record, recover_probe, supervise_probe,
)

BOOT = "11111111-2222-4333-8444-555555555555"
RUN = "1" * 32
INVOCATION = "2" * 32
DEADLINE = 30_000_000_000


def publish_exclusive(fd, source, target):
    if sys.platform == "linux":
        return rename_noreplace(fd, source, target)
    # Portable fixture implementation only. Production uses renameat2 with NOREPLACE.
    os.link(source, target, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
    os.unlink(source, dir_fd=fd)


def fixture_release_check():
    pass


class ProbeOperations:
    def __init__(self, case, fail_at=None, *, run_id=RUN):
        self.case = case
        self.fail_at = fail_at
        self.run_id = run_id
        self.events = []
        self.prepared_invocation = None

    def event(self, name):
        self.events.append(name)
        if name == self.fail_at:
            raise RuntimeError(f"interrupted {name}")

    def verify_window_and_host(self):
        self.case.assertEqual(self.case.witness.read_bytes(), record(BOOT, "ready"))
        self.event("preflight")

    def prepare_unit(self):
        self.case.assertEqual(self.case.witness.read_bytes(),
                              record(BOOT, "closed", run_id=self.run_id, deadline_ns=DEADLINE))
        self.event("prepare")
        self.prepared_invocation = INVOCATION
        return INVOCATION

    def verify_prepared_unit(self, invocation):
        self.case.assertEqual(invocation, INVOCATION)
        self.case.assertFalse(self.case.release.exists())
        self.event("verify")
        return fixture_release_check

    def observe_probe(self, invocation):
        self.case.assertEqual(invocation, INVOCATION)
        self.case.assertEqual(self.case.release.read_bytes(), f"{INVOCATION}\n{DEADLINE}\n".encode())
        self.event("observe")
        return {"allocationBytes": 32 * 1024 * 1024}

    def stop_and_verify_empty(self, invocation):
        self.case.assertEqual(invocation, self.prepared_invocation)
        self.case.assertIn(b'"state":"closed"', self.case.witness.read_bytes())
        self.event("stop")

    def verify_restoration(self):
        self.event("verify_restoration")

    def release_window_and_verify(self):
        self.case.assertIn(b'"state":"closed"', self.case.witness.read_bytes())
        self.event("release_window")


class RecoveryOperations:
    def __init__(self, case, *, fail=False, invocation=INVOCATION):
        self.case = case
        self.fail = fail
        self.invocation = invocation
        self.events = []

    def reconcile_and_verify_empty(self, run):
        self.case.assertEqual(run, ClosedProbeRun(BOOT, RUN, DEADLINE, self.invocation))
        self.case.assertIn(b'"state":"closed"', self.case.witness.read_bytes())
        self.events.append("reconcile")
        if self.fail:
            raise RuntimeError("empty slice could not be proved")

    def verify_restoration(self):
        self.events.append("verify_restoration")

    def release_window_and_verify(self):
        self.events.append("release_window")


class SupervisorTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.witness_dir = root / "witness"
        self.stage = root / "stage"
        self.witness_dir.mkdir(mode=0o755)
        self.stage.mkdir(mode=0o755)
        lock = self.witness_dir / "supervisor.lock"
        lock.touch(mode=0o600)
        self.witness = self.witness_dir / "witness.json"
        self.witness.write_bytes(record(BOOT, "ready"))
        self.witness.chmod(0o644)
        self.release = self.stage / "release"
        self.now = 2_000_000_000

    def gate(self, rename=publish_exclusive, writer_guard=nullcontext):
        return locked_gate(self.witness_dir, self.stage, BOOT, owner_uid=os.geteuid(),
                           clock=lambda: self.now, publish_release=rename, writer_guard=writer_guard)

    def test_witness_transitions_wait_for_canonical_writer_exclusion(self):
        guard_path = self.witness_dir / LEASE_WRITERS_LOCK
        guard_path.touch()
        guard_path.chmod(0o640)
        with self.gate(writer_guard=locked_lease_writers) as gate:
            with guard_path.open("rb") as contender:
                fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaisesRegex(ProbeRefused, "writers could not be excluded"):
                    gate.block(RUN, DEADLINE)
                self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

            gate.block(RUN, DEADLINE)
            closed = self.witness.read_bytes()
            with guard_path.open("rb") as contender:
                fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaisesRegex(ProbeRefused, "writers could not be excluded"):
                    gate.finish_after_verified_restoration()
                self.assertEqual(self.witness.read_bytes(), closed)
            gate.finish_after_verified_restoration()
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_fresh_window_proof_runs_inside_writer_lock_before_closing_witness(self):
        guard_path = self.witness_dir / LEASE_WRITERS_LOCK
        guard_path.touch()
        guard_path.chmod(0o640)
        op = ProbeOperations(self)

        def transferred():
            with guard_path.open("rb") as contender:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
            raise ProbeRefused("original lease no longer held")

        with self.gate(writer_guard=locked_lease_writers) as gate:
            with patch.object(op, "verify_window_and_host", side_effect=transferred) as verify:
                with self.assertRaisesRegex(ProbeRefused, "original lease no longer held"):
                    supervise_probe(op, gate, run_id=RUN, deadline_ns=DEADLINE)
            verify.assert_called_once_with()
            self.assertIsNone(gate.attempted_block)
        self.assertEqual(op.events, [])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_transient_guard_contention_retries_before_any_window_proof(self):
        guard_path = self.witness_dir / LEASE_WRITERS_LOCK
        guard_path.touch()
        guard_path.chmod(0o640)
        lock = fcntl.flock
        attempts = 0

        def contend_once(fd, flags):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise BlockingIOError("temporary writer contention")
            lock(fd, flags)

        def confirm_window():
            self.assertEqual(attempts, 2)
            self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

        with self.gate(writer_guard=locked_lease_writers) as gate:
            with patch("scripts.lib.krutrok_probe_supervisor.fcntl.flock", side_effect=contend_once):
                gate.block(RUN, DEADLINE, confirm_window)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "closed", run_id=RUN, deadline_ns=DEADLINE))

    def test_unprovisioned_writer_lock_cannot_change_witness(self):
        with self.gate(writer_guard=locked_lease_writers) as gate:
            with self.assertRaisesRegex(ProbeRefused, "writer lock is unavailable"):
                gate.block(RUN, DEADLINE)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_orders_release_stop_and_recovery(self):
        op = ProbeOperations(self)
        with self.gate() as gate:
            self.assertEqual(supervise_probe(op, gate, run_id=RUN, deadline_ns=DEADLINE),
                             {"allocationBytes": 33554432})
        self.assertEqual(op.events, ["preflight", "prepare", "verify", "observe", "stop",
                                     "verify_restoration", "release_window"])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

    def test_ambiguous_prepare_requires_stop_before_restoring(self):
        op = ProbeOperations(self, "prepare")
        with self.gate() as gate:
            with self.assertRaisesRegex(RuntimeError, "interrupted prepare"):
                supervise_probe(op, gate, run_id=RUN, deadline_ns=DEADLINE)
        self.assertEqual(op.events,
                         ["preflight", "prepare", "stop", "verify_restoration", "release_window"])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_unverified_stop_or_restoration_keeps_admission_closed(self):
        for failure in ("stop", "verify_restoration", "release_window"):
            with self.subTest(failure=failure):
                self.witness.write_bytes(record(BOOT, "ready"))
                self.release.unlink(missing_ok=True)
                op = ProbeOperations(self, failure)
                with self.gate() as gate:
                    with self.assertRaisesRegex(RuntimeError, f"interrupted {failure}"):
                        supervise_probe(op, gate, run_id=RUN, deadline_ns=DEADLINE)
                self.assertIn(b'"state":"closed"', self.witness.read_bytes())
                self.assertTrue(self.release.exists())
                if failure != "release_window":
                    self.assertNotIn("release_window", op.events)

    def test_new_supervisor_cannot_reopen_an_abandoned_run(self):
        with self.gate() as owner:
            owner.block(RUN, DEADLINE)
            with self.assertRaisesRegex(ProbeRefused, "another probe supervisor"):
                with self.gate():
                    self.fail("concurrent lock acquisition")
        with self.gate() as replacement:
            with self.assertRaisesRegex(ProbeRefused, "not ready"):
                replacement.block("3" * 32, DEADLINE)
            with self.assertRaisesRegex(ProbeRefused, "lost the owned"):
                replacement.finish_after_verified_restoration()
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_gate_is_one_shot_after_supervision(self):
        with self.gate() as gate:
            supervise_probe(ProbeOperations(self), gate, run_id=RUN, deadline_ns=DEADLINE)
            self.assert_refuses_second_run(gate)

    def test_gate_is_one_shot_after_closed_recovery(self):
        with self.gate() as owner:
            owner.block(RUN, DEADLINE)
            owner.release(INVOCATION, fixture_release_check)
        with self.gate() as replacement:
            recover_probe(RecoveryOperations(self), replacement, run_id=RUN)
            self.assert_refuses_second_run(replacement)

    def assert_refuses_second_run(self, gate):
        next_run = "3" * 32
        op = ProbeOperations(self, run_id=next_run)
        with self.assertRaisesRegex(ProbeRefused, "already used"):
            supervise_probe(op, gate, run_id=next_run, deadline_ns=DEADLINE)
        self.assertEqual(op.events, [])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

    def test_recovery_reconciles_old_boot_before_publishing_new_readiness(self):
        with self.gate() as owner:
            owner.block(RUN, DEADLINE)
            owner.release(INVOCATION, fixture_release_check)
        self.release.unlink()
        self.stage.rmdir()
        self.stage.mkdir(mode=0o755)
        new_boot = "33333333-2222-4333-8444-555555555555"
        op = RecoveryOperations(self, invocation=None)
        with locked_gate(self.witness_dir, self.stage, new_boot, owner_uid=os.geteuid(),
                         clock=lambda: self.now, publish_release=publish_exclusive) as replacement:
            with self.assertRaisesRegex(ProbeRefused, "does not bind"):
                recover_probe(op, replacement, run_id="3" * 32)
            recover_probe(op, replacement, run_id=RUN)
        self.assertEqual(op.events, ["reconcile", "verify_restoration", "release_window"])
        self.assertEqual(self.witness.read_bytes(), record(new_boot, "ready"))
        self.assertFalse(self.release.exists())

    def test_prior_boot_recovery_refuses_a_staged_release_even_with_the_same_deadline(self):
        with self.gate() as owner:
            owner.block(RUN, DEADLINE)
            owner.release(INVOCATION, fixture_release_check)
        closed = self.witness.read_bytes()
        staged = self.release.read_bytes()
        new_boot = "33333333-2222-4333-8444-555555555555"
        op = RecoveryOperations(self, invocation=None)
        with locked_gate(self.witness_dir, self.stage, new_boot, owner_uid=os.geteuid(),
                         clock=lambda: self.now, publish_release=publish_exclusive) as replacement:
            with self.assertRaisesRegex(ProbeRefused, "unresolved probe release"):
                recover_probe(op, replacement, run_id=RUN)
        self.assertEqual(op.events, [])
        self.assertEqual(self.witness.read_bytes(), closed)
        self.assertEqual(self.release.read_bytes(), staged)

    def test_recovery_that_cannot_prove_stop_stays_closed_and_cannot_release(self):
        with self.gate() as owner:
            owner.block(RUN, DEADLINE)
            owner.release(INVOCATION, fixture_release_check)
        op = RecoveryOperations(self, fail=True)
        with self.gate() as replacement:
            with self.assertRaisesRegex(RuntimeError, "empty slice could not be proved"):
                recover_probe(op, replacement, run_id=RUN)
            with self.assertRaisesRegex(ProbeRefused, "invalid or repeated"):
                replacement.release("3" * 32, fixture_release_check)
        self.assertEqual(op.events, ["reconcile"])
        self.assertTrue(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_block_rename_without_acknowledgement_is_reconciled_without_launch(self):
        count = 0

        def replace_then_fail_once(fd, source, target):
            nonlocal count
            os.replace(source, target, src_dir_fd=fd, dst_dir_fd=fd)
            count += 1
            if count == 1:
                raise OSError("test interrupted witness acknowledgement")

        op = ProbeOperations(self)
        with patch("scripts.lib.krutrok_probe_supervisor.replace", side_effect=replace_then_fail_once):
            with self.gate() as gate:
                with self.assertRaisesRegex(OSError, "interrupted witness acknowledgement"):
                    supervise_probe(op, gate, run_id=RUN, deadline_ns=DEADLINE)
        self.assertEqual(op.events, ["preflight", "stop", "verify_restoration", "release_window"])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

    def test_cold_boot_renews_a_clean_witness_only_after_boot_checks(self):
        new_boot = "33333333-2222-4333-8444-555555555555"
        # /run is recreated. The prior boot's private mount is not reused.
        self.stage.rmdir()
        self.stage.mkdir(mode=0o755)
        events = []
        case = self

        class BootOperations:
            def verify_no_probe_or_foreign_window(self, previous_boot):
                case.assertEqual(previous_boot, BOOT)
                events.append("verify_empty_host")

            def verify_boot_health(self):
                case.assertEqual(case.witness.read_bytes(), record(BOOT, "ready"))
                events.append("verify_boot_health")

        with locked_gate(self.witness_dir, self.stage, new_boot, owner_uid=os.geteuid(),
                         clock=lambda: self.now, publish_release=publish_exclusive) as replacement:
            reconcile_probe_boot(BootOperations(), replacement)
            with self.assertRaisesRegex(ProbeRefused, "already used"):
                replacement.block("3" * 32, DEADLINE)
        self.assertEqual(events, ["verify_empty_host", "verify_boot_health"])
        self.assertEqual(self.witness.read_bytes(), record(new_boot, "ready"))

    def test_failed_boot_health_check_retains_stale_ready_witness(self):
        class BootOperations:
            def verify_no_probe_or_foreign_window(self, previous_boot):
                pass

            def verify_boot_health(self):
                raise RuntimeError("current boot has not recovered")

        with locked_gate(self.witness_dir, self.stage, "33333333-2222-4333-8444-555555555555",
                         owner_uid=os.geteuid(), clock=lambda: self.now,
                         publish_release=publish_exclusive) as replacement:
            with self.assertRaisesRegex(RuntimeError, "not recovered"):
                reconcile_probe_boot(BootOperations(), replacement)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_expired_before_release_never_creates_gate(self):
        op = ProbeOperations(self)
        with self.gate() as gate:
            op.verify_window_and_host()
            gate.block(RUN, DEADLINE)
            self.now = DEADLINE
            with self.assertRaisesRegex(ProbeRefused, "insufficient work and stop reserve"):
                gate.release(INVOCATION, fixture_release_check)
        self.assertFalse(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_expiry_during_prepared_verification_stops_without_release(self):
        class ExpiresWhilePrepared(ProbeOperations):
            def verify_prepared_unit(self, invocation):
                check_release = super().verify_prepared_unit(invocation)
                self.case.now = DEADLINE
                return check_release

        op = ExpiresWhilePrepared(self)
        with self.gate() as gate:
            with self.assertRaisesRegex(ProbeRefused, "insufficient work and stop reserve"):
                supervise_probe(op, gate, run_id=RUN, deadline_ns=DEADLINE)
        self.assertEqual(op.events, ["preflight", "prepare", "verify", "stop",
                                     "verify_restoration", "release_window"])
        self.assertFalse(self.release.exists())
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_foreign_release_is_not_retired_or_acknowledged(self):
        with self.gate() as gate:
            gate.block(RUN, DEADLINE)
            self.release.write_bytes(b"foreign release")
            self.release.chmod(0o644)
            with self.assertRaisesRegex(ProbeRefused, "different probe release"):
                gate.finish_after_verified_restoration()
        self.assertEqual(self.release.read_bytes(), b"foreign release")
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_uncertain_publication_still_stops_the_unit(self):
        def renamed_but_failed(fd, source, target):
            publish_exclusive(fd, source, target)
            raise OSError("test interrupted acknowledgement")

        op = ProbeOperations(self)
        with self.gate(renamed_but_failed) as gate:
            with self.assertRaisesRegex(OSError, "interrupted acknowledgement"):
                supervise_probe(op, gate, run_id=RUN, deadline_ns=DEADLINE)
        self.assertEqual(op.events, ["preflight", "prepare", "verify", "stop",
                                     "verify_restoration", "release_window"])
        self.assertFalse(self.release.exists())
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))


if __name__ == "__main__":
    unittest.main()
