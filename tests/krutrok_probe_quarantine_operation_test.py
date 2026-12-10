from contextlib import ExitStack, contextmanager
from dataclasses import asdict, replace
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import krutrok_probe_quarantine_test as fixture
from scripts.lib.accounted_host_io import PinnedDirectory, Refusal, canonical
from scripts.lib.krutrok_probe_host import ProtectedHostPolicy, ProtectedService
from scripts.lib.krutrok_probe_quarantine_operation import (
    ApprovedOrphanRetention, PinnedRecoveryQueue, parse_retention_plan, retain_approved_orphan, root_digest,
)
from scripts.lib import krutrok_probe_supervisor as supervisor
from scripts.lib.krutrok_probe_supervisor import ProbeRefused, locked_gate, record
from scripts.lib.krutrok_probe_systemd import Identity


OPERATOR = "1" * 64
OLD_APPROVAL = "2" * 64
RECOVERY = "3" * 64
READINESS = "4" * 64
POLICY = ProtectedHostPolicy(("home-gateway.service", "llama-swap.service"), 1 << 30)


def approval_packet():
    return {
        "version": 1, "operation": "retain-orphan", "bootId": fixture.BOOT, "runId": fixture.RUN,
        "operatorSha256": OPERATOR, "launchSha256": OLD_APPROVAL, "notAfterEpochMs": 1_800_000_000_000,
        "notAfterBoottimeNs": "30000000001", "gatewayUid": 1234, "leaseRoot": [23, 45], "archive": [23, 46],
        "protectedHost": {
            "boot_id": fixture.BOOT, "host_oom_kills": 3,
            "services": [
                asdict(ProtectedService(unit, "4" * 32, pid, 0, (25, pid), (0, 0, 0)))
                for unit, pid in zip(POLICY.units, (731, 732), strict=True)
            ],
        },
        "resumeIntentSha256": None,
    }


class RetentionPlanTest(unittest.TestCase):
    def test_exact_plan_binds_the_run_operator_queue_and_approved_host(self):
        plan = parse_retention_plan(canonical(approval_packet()) + b"\n", POLICY)
        self.assertEqual((plan.boot, plan.run, plan.operator_digest, plan.launch_digest),
                         (fixture.BOOT, fixture.RUN, OPERATOR, OLD_APPROVAL))
        self.assertEqual(plan.lease_root, Identity(23, 45))
        self.assertEqual(plan.archive, Identity(23, 46))
        self.assertEqual([service.pid for service in plan.protected_host.services], [731, 732])
        self.assertEqual(root_digest(plan.lease_root), hashlib.sha256(b'["gpu-lease-root-v1",23,45]').hexdigest())

    def test_rejects_an_unapproved_shape_or_unrelated_host_or_archive(self):
        for changes in ({"operation": "open"}, {"extra": True}, {"leaseRoot": [23, False]},
                        {"archive": [99, 46]}, {"archive": [23, 45]}, {"notAfterBoottimeNs": "01"},
                        {"resumeIntentSha256": "wrong"}, {"operatorSha256": None}):
            with self.subTest(changes=changes):
                with self.assertRaises((ProbeRefused, Refusal)):
                    parse_retention_plan(canonical({**approval_packet(), **changes}) + b"\n", POLICY)
        with self.assertRaises((ProbeRefused, Refusal)):
            parse_retention_plan(canonical(approval_packet()), POLICY)
        packet = approval_packet()
        packet["protectedHost"]["boot_id"] = "77777777-bbbb-4444-9999-888888888888"
        with self.assertRaises(ProbeRefused):
            parse_retention_plan(canonical(packet) + b"\n", POLICY)

    def test_readiness_approval_is_a_distinct_operation_and_requires_the_intent_hash(self):
        packet = approval_packet()
        for candidate in (packet, {**packet, "operation": "restore-quarantined"}):
            with self.assertRaises((ProbeRefused, Refusal)):
                parse_retention_plan(canonical(candidate) + b"\n", POLICY, restore_only=True)
        packet.update(operation="restore-quarantined", resumeIntentSha256="e" * 64)
        with self.assertRaises((ProbeRefused, Refusal)):
            parse_retention_plan(canonical(packet) + b"\n", POLICY)
        readiness = parse_retention_plan(canonical(packet) + b"\n", POLICY, restore_only=True)
        self.assertEqual(readiness.resume_intent_sha256, "e" * 64)

    def test_queue_pin_refuses_symlink_and_a_later_directory_replacement(self):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            parent = Path(tmp).resolve()
            data = parent / "data"
            data.mkdir(mode=0o700)
            queue = data / "gpu-leases"
            target = parent / "other"
            target.mkdir(mode=0o700)
            queue.symlink_to(target, target_is_directory=True)
            with (patch("scripts.lib.krutrok_probe_quarantine_operation.QUEUE_PARENT", str(parent)),
                  patch("scripts.lib.krutrok_probe_quarantine_operation.PinnedDirectory",
                        side_effect=lambda path, **kwargs: PinnedDirectory(path, owner_uid=os.geteuid(), **kwargs))):
                with self.assertRaises(OSError), ExitStack() as bad:
                    PinnedRecoveryQueue(os.geteuid(), bad)
                queue.unlink()
                queue.mkdir(mode=0o700)
                pinned = PinnedRecoveryQueue(os.geteuid(), stack)
                queue.rename(data / "previous")
                queue.mkdir(mode=0o700)
                with self.assertRaisesRegex(ProbeRefused, "directory changed"):
                    pinned.check()


@unittest.skipUnless(sys.platform == "linux" and hasattr(os, "pidfd_open"), "Linux host operation")
class ApprovedRetentionTest(unittest.TestCase):
    def setUp(self):
        self.fixture = fixture.QuarantineTest()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        old_host = self.fixture.evidence.protected_host
        newer = replace(old_host.services[0], pid=os.getpid(), invocation="8" * 32)
        self.current = replace(old_host, services=(newer,))
        self.plan = ApprovedOrphanRetention(
            fixture.BOOT, fixture.RUN, OPERATOR, self.fixture.approval.launch_sha256,
            1_800_000_000_000, self.fixture.approval.expires_ns, os.geteuid(), self.fixture.approval.lease_root,
            Identity.from_stat(self.fixture.retained.stat()), self.current, None,
        )
        self.io = self.fixture.io
        self.io.protected_state = Mock(return_value=self.current)
        self.io.pin = Mock(return_value=111)
        self.io.close = Mock()
        self.io.alive = Mock(return_value=True)
        self.pre = Mock()
        self.pre.observe_recovery.return_value = ("matched", self.current.host_oom_kills)
        self.post = Mock()
        self.post.observe_recovery.return_value = ("absent", self.current.host_oom_kills)
        self.verify_approvals = Mock()

    def run_transaction(self):
        f = self.fixture
        with patch("scripts.lib.krutrok_probe_quarantine.verify_stopped_systemd_probe", f.sampled_evidence):
            return retain_approved_orphan(
                self.io, f.gate, f.run_record, self.plan, RECOVERY, self.plan.boot_expiry_ns,
                f.qpin, f.rpin, (self.pre, self.post), self.verify_approvals,
            )

    def test_actual_retention_requires_two_exact_authenticated_observations(self):
        def observe(expected_state):
            def check(run, lease_digest, *, lease_root_digest):
                self.assertEqual(run, self.fixture.run_record)
                self.assertEqual(lease_digest, self.fixture.evidence.lease_digest)
                self.assertEqual(lease_root_digest, root_digest(self.plan.lease_root))
                self.assertEqual(self.fixture.source.exists(), expected_state == "matched")
                self.assertTrue(self.fixture.gate.holding)
                return expected_state, self.current.host_oom_kills
            return check

        self.pre.observe_recovery.side_effect = observe("matched")
        self.post.observe_recovery.side_effect = observe("absent")
        self.assertEqual(self.run_transaction(), "quarantined")
        self.pre.observe_recovery.assert_called_once()
        self.post.observe_recovery.assert_called_once()
        self.fixture.assert_saved()
        self.assertTrue(self.fixture.gate.closed)
        self.io.close.assert_called_once_with(111)

    def test_refused_precondition_preserves_the_original_lease_and_fence(self):
        self.pre.observe_recovery.return_value = ("absent", self.current.host_oom_kills)
        with self.assertRaisesRegex(ProbeRefused, "did not match the approved host and queue"):
            self.run_transaction()
        self.assertTrue(self.fixture.source.is_dir())
        self.assertFalse(self.fixture.intent.exists())
        self.post.observe_recovery.assert_not_called()
        self.assertTrue(self.fixture.gate.closed)

    def test_post_move_oom_mismatch_retains_evidence_and_never_opens_fence(self):
        self.post.observe_recovery.return_value = ("absent", self.current.host_oom_kills + 1)
        with self.assertRaisesRegex(ProbeRefused, "did not match the approved host and queue"):
            self.run_transaction()
        self.fixture.assert_saved()
        self.assertTrue(self.fixture.gate.closed)

    def test_changed_approved_host_fails_without_authenticating_or_moving(self):
        self.io.protected_state.return_value = replace(self.current, host_oom_kills=0)
        with self.assertRaisesRegex(ProbeRefused, "approved current protected host changed"):
            self.run_transaction()
        self.pre.observe_recovery.assert_not_called()
        self.assertTrue(self.fixture.source.is_dir())

    def test_wall_expiry_after_intent_file_preparation_prevents_publication(self):
        expired = False
        real_fsync = os.fsync

        def expire_when_intent_prepared(fd):
            nonlocal expired
            real_fsync(fd)
            if list(self.fixture.retained.glob(".probe-*")):
                expired = True

        def verify_approvals():
            if expired:
                raise ProbeRefused("wall approval expired")

        self.verify_approvals.side_effect = verify_approvals
        with patch("scripts.lib.krutrok_probe_supervisor.os.fsync", expire_when_intent_prepared):
            with self.assertRaisesRegex(ProbeRefused, "wall approval expired"):
                self.run_transaction()
        self.assertTrue(self.fixture.source.is_dir())
        self.assertFalse(self.fixture.intent.exists())
        self.assertLess(self.io.clock(), self.plan.boot_expiry_ns)

    def test_withdrawn_approval_after_intent_publication_refuses_holder_move(self):
        def verify_approvals():
            if self.fixture.intent.exists():
                raise ProbeRefused("approval was withdrawn")

        self.verify_approvals.side_effect = verify_approvals
        with self.assertRaisesRegex(ProbeRefused, "approval was withdrawn"):
            self.run_transaction()
        self.assertTrue(self.fixture.source.is_dir())
        self.assertTrue(self.fixture.intent.is_file())
        self.assertFalse(self.fixture.saved.exists())
        self.post.observe_recovery.assert_not_called()
        self.assertLess(self.io.clock(), self.plan.boot_expiry_ns)

    def test_wrong_archive_inode_fails_before_verifying_live_health(self):
        self.plan = replace(self.plan, archive=replace(self.plan.archive, inode=self.plan.archive.inode + 1))
        with self.assertRaisesRegex(ProbeRefused, "does not bind this run and archive"):
            self.run_transaction()
        self.io.protected_state.assert_not_called()
        self.pre.observe_recovery.assert_not_called()


@unittest.skipUnless(sys.platform == "linux" and hasattr(os, "pidfd_open"), "Linux host operation")
class ApprovedReadinessTest(unittest.TestCase):
    def setUp(self):
        base = ApprovedRetentionTest()
        base.setUp()
        self.addCleanup(base.doCleanups)
        self.base, self.fixture, self.io = base, base.fixture, base.io
        self.original_deadline = 30_000_000_000
        self.io.now = 2_000_000_000
        self.held = False
        self.locks = 0
        self.witness = self.fixture.queue.parent / "witness"
        self.stage = self.fixture.queue.parent / "stage"
        self.witness.mkdir(mode=0o700)
        self.stage.mkdir(mode=0o700)
        (self.witness / supervisor.LOCK).touch(mode=0o600)
        self.state = self.witness / supervisor.WITNESS
        self.state.write_bytes(record(fixture.BOOT, "ready"))
        self.state.chmod(0o644)
        with self.open_gate() as owner:
            owner.block(fixture.RUN, self.original_deadline)
            evidence = self.fixture.evidence
            owner.seal_start_evidence(base.plan.launch_digest, evidence.activation, evidence.slice.device,
                                      evidence.slice.inode, evidence.protected_host, evidence.lease_digest)
            owner.release("4" * 32, lambda: None)
        self.io.now = 32_000_000_000
        self.deadline = 70_000_000_000

    @contextmanager
    def writer_guard(self, _witness):
        self.assertFalse(self.held, "nested writer lock")
        self.held = True
        self.locks += 1
        try:
            yield
        finally:
            self.held = False

    def open_gate(self):
        return locked_gate(self.witness, self.stage, fixture.BOOT, owner_uid=os.geteuid(),
                           clock=self.io.clock, writer_guard=self.writer_guard)

    def verify_stopped(self, io, gate, run, *, plan_digest):
        self.assertIs(io, self.io)
        self.assertEqual(plan_digest, self.base.plan.launch_digest)
        self.assertTrue(self.held)
        self.assertEqual(run.invocation, "4" * 32)
        gate.read_recovery_start(run)
        return self.fixture.evidence

    def run_operation(self, *, restore_only, intent_digest=None, health=None, authority=lambda: None,
                      wrap_gate=lambda gate: None):
        plan = replace(self.base.plan, resume_intent_sha256=intent_digest)
        pre = Mock()
        pre.observe_recovery.return_value = ("absent" if restore_only else "matched", self.base.current.host_oom_kills)
        post = Mock()
        post.observe_recovery.return_value = ("absent", self.base.current.host_oom_kills)
        if health is not None:
            post.observe_recovery.side_effect = health
        with self.open_gate() as gate:
            run = gate.adopt_closed_run(fixture.RUN)
            wrap_gate(gate)
            with patch("scripts.lib.krutrok_probe_quarantine.verify_stopped_systemd_probe", self.verify_stopped):
                return retain_approved_orphan(
                    self.io, gate, run, plan, READINESS if restore_only else RECOVERY, self.deadline,
                    self.fixture.qpin, self.fixture.rpin, (pre, post), authority, restore_only=restore_only,
                )

    def save_orphan(self):
        self.assertEqual(self.run_operation(restore_only=False), "quarantined")
        self.fixture.assert_saved()
        return hashlib.sha256(self.fixture.intent.read_bytes()).hexdigest()

    def assert_closed(self):
        self.assertEqual(self.state.read_bytes(),
                         record(fixture.BOOT, "closed", run_id=fixture.RUN, deadline_ns=self.original_deadline))

    def test_restore_cannot_move_a_canonical_holder_even_with_a_signed_intent_digest(self):
        with patch("scripts.lib.krutrok_probe_quarantine.rename_noreplace") as move:
            with self.assertRaisesRegex(ProbeRefused, "already retained lease"):
                self.run_operation(restore_only=True, intent_digest="e" * 64)
        move.assert_not_called()
        self.assertTrue(self.fixture.source.is_dir())
        self.assertFalse(self.fixture.intent.exists())
        self.assert_closed()

    def test_restores_only_verified_archive_and_checks_health_after_stage_retirement(self):
        intent_digest = self.save_orphan()
        locks = self.locks

        def observe_ready_state(*_args, **_kwargs):
            self.assert_closed()
            self.assertTrue(self.held)
            self.assertFalse((self.stage / supervisor.RELEASE).exists())
            return "absent", self.base.current.host_oom_kills

        self.assertEqual(self.run_operation(restore_only=True, intent_digest=intent_digest,
                                            health=observe_ready_state), "ready")
        self.assertEqual(self.locks, locks + 1)
        self.assertEqual(self.state.read_bytes(), record(fixture.BOOT, "ready"))
        self.fixture.assert_saved()
        evidence = self.fixture.retained / f"readiness-{fixture.RUN}-{READINESS}.json"
        self.assertEqual(evidence.stat().st_mode & 0o777, 0o600)
        receipt = json.loads(evidence.read_bytes())
        self.assertEqual(receipt["intentSha256"], intent_digest)
        self.assertEqual(receipt["readinessApprovalSha256"], READINESS)
        self.assertEqual(hashlib.sha256(self.fixture.intent.read_bytes()).hexdigest(), intent_digest)

    def test_failed_second_health_keeps_witness_closed_and_durable_start_for_retry(self):
        intent_digest = self.save_orphan()
        with self.assertRaisesRegex(ProbeRefused, "did not match the approved host and queue"):
            self.run_operation(restore_only=True, intent_digest=intent_digest,
                               health=lambda *_args, **_kwargs: ("matched", self.base.current.host_oom_kills))
        self.assert_closed()
        self.assertFalse((self.stage / supervisor.RELEASE).exists())
        self.assertTrue((self.witness / supervisor.RETIRED_RELEASE).is_file())
        self.fixture.assert_saved()
        self.assertEqual(self.run_operation(restore_only=True, intent_digest=intent_digest), "ready")

    def test_readiness_refuses_an_intent_whose_retention_never_moved_the_holder(self):
        def revoke_retention():
            if self.fixture.intent.exists():
                raise ProbeRefused("retention approval withdrawn")

        with self.assertRaisesRegex(ProbeRefused, "retention approval withdrawn"):
            self.run_operation(restore_only=False, authority=revoke_retention)
        intent_digest = hashlib.sha256(self.fixture.intent.read_bytes()).hexdigest()
        with self.assertRaisesRegex(ProbeRefused, "already retained lease"):
            self.run_operation(restore_only=True, intent_digest=intent_digest)
        self.assertTrue(self.fixture.source.is_dir())
        self.assertFalse(self.fixture.saved.exists())
        self.assert_closed()

    def test_exact_approval_expiry_after_fresh_health_leaves_witness_closed(self):
        intent_digest = self.save_orphan()
        revoked = False

        def arm_expiry(gate):
            check = gate.require_empty_stage

            def check_then_expire():
                nonlocal revoked
                check()
                revoked = True

            gate.require_empty_stage = check_then_expire

        def verify_approval():
            if revoked:
                raise ProbeRefused("readiness approval expired before publication")

        with self.assertRaisesRegex(ProbeRefused, "expired before publication"):
            self.run_operation(restore_only=True, intent_digest=intent_digest,
                               authority=verify_approval, wrap_gate=arm_expiry)
        self.assert_closed()
        self.fixture.assert_saved()

    def test_lost_ready_acknowledgement_is_observed_without_replaying_restoration(self):
        intent_digest = self.save_orphan()
        original_publish = supervisor.publish

        def publish_then_interrupt(directory, name, value, rename, **kwargs):
            original_publish(directory, name, value, rename, **kwargs)
            if name == supervisor.WITNESS and value == record(fixture.BOOT, "ready"):
                raise OSError("readiness acknowledgement lost")

        with patch.object(supervisor, "publish", publish_then_interrupt):
            with self.assertRaisesRegex(OSError, "acknowledgement lost"):
                self.run_operation(restore_only=True, intent_digest=intent_digest)
        with self.open_gate() as readback:
            readback.require_ready_to_start()
            with self.assertRaisesRegex(ProbeRefused, "does not bind"):
                readback.adopt_closed_run(fixture.RUN)
        self.fixture.assert_saved()

    def test_conflicting_archived_identity_keeps_the_fence_closed(self):
        intent_digest = self.save_orphan()
        (self.fixture.saved / "owner.json").write_bytes(self.fixture.raw.replace(b":17", b":18"))
        with self.assertRaisesRegex(ProbeRefused, "exact prior recovery intent"):
            self.run_operation(restore_only=True, intent_digest=intent_digest)
        self.assert_closed()
        self.assertTrue((self.stage / supervisor.RELEASE).is_file())


if __name__ == "__main__":
    unittest.main()
