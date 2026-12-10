from contextlib import ExitStack
from dataclasses import asdict, replace
import hashlib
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
from scripts.lib.krutrok_probe_supervisor import ProbeRefused
from scripts.lib.krutrok_probe_systemd import Identity


OPERATOR = "1" * 64
OLD_APPROVAL = "2" * 64
RECOVERY = "3" * 64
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


if __name__ == "__main__":
    unittest.main()
