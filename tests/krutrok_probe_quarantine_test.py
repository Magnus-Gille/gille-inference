from contextlib import contextmanager, ExitStack, nullcontext
from dataclasses import replace
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts.lib.accounted_host_io import PinnedDirectory, canonical, rename_noreplace
from scripts.lib.krutrok_probe_host import HostState, ProtectedService
from scripts.lib.krutrok_probe_quarantine import QuarantineApproval, quarantine_orphaned_lease
from scripts.lib.krutrok_probe_supervisor import ClosedProbeRun, ProbeRefused
from scripts.lib.krutrok_probe_systemd import Identity, ProbeStartEvidence


BOOT = "cbd761e7-cb98-4a1f-914f-6a9c50948114"
RUN = "1" * 32
LEASE_ID = "2ea35741-e6f3-4f39-a589-c5a8518147c0"
TEMP = "owner.json.6fcbfc66-ab7c-421d-badc-b93cdfd538c2.tmp"


class Gate:
    def __init__(self, run):
        self.adopted_recovery = run
        self.boot_id = run.boot_id
        self.witness = object()
        self.closed = True
        self.holding = False

    @contextmanager
    def writer_guard(self, witness):
        assert witness is self.witness and not self.holding
        self.holding = True
        try:
            yield
        finally:
            self.holding = False

    @contextmanager
    def lease_writer_section(self):
        with self.writer_guard(self.witness):
            yield

    def require_owned_block(self):
        if not self.closed or not self.holding:
            raise ProbeRefused("closed witness and writer lock are required")


class HostIO:
    now = 15

    def clock(self):
        return self.now

    def until(self, deadline):
        return nullcontext()


@unittest.skipUnless(sys.platform == "linux" and hasattr(os, "pidfd_open"), "Linux renameat2 and pidfd")
class QuarantineTest(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        base = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.queue = base / "queue"
        self.retained = base / "retained"
        self.queue.mkdir(mode=0o700)
        self.retained.mkdir(mode=0o700)
        self.source = self.queue / ".holder"
        self.saved = self.retained / f"holder-{RUN}"
        self.intent = self.retained / f"intent-{RUN}.json"
        self.qpin = PinnedDirectory(str(self.queue), owner_uid=os.geteuid())
        self.stack.callback(self.qpin.close)
        self.rpin = PinnedDirectory(str(self.retained), owner_uid=os.geteuid())
        self.stack.callback(self.rpin.close)
        self.run_record = ClosedProbeRun(BOOT, RUN, 10, "a" * 32)
        self.approval = QuarantineApproval(
            BOOT, RUN, "b" * 64, "c" * 64, Identity.from_stat(self.queue.stat()), os.geteuid(), 30,
        )
        self.io, self.gate = HostIO(), Gate(self.run_record)
        self.events = []
        # A reaped child exercises the actual same-boot pidfd check.
        exited = subprocess.Popen([sys.executable, "-c", "pass"])
        self.assertEqual(exited.wait(timeout=5), 0)
        self.create_lease(exited.pid)

    def create_lease(self, pid):
        self.source.mkdir(mode=0o700, exist_ok=True)
        self.original = Identity.from_stat(self.source.stat())
        self.raw = json.dumps(
            {"id": LEASE_ID, "heartbeatAt": 17, "pid": pid, "host": "synthetic-gateway"},
            separators=(",", ":"),
        ).encode("ascii")
        marker = self.source / "owner.json"
        marker.write_bytes(self.raw)
        marker.chmod(0o600)
        payload = ["gpu-lease-recovery-v1", LEASE_ID, pid, self.original.device, self.original.inode]
        digest = hashlib.sha256(canonical(payload)).hexdigest()
        host = HostState(BOOT, 3, (ProtectedService("home-gateway.service", "d" * 32, pid, 0,
                                                   (2, 77), (0, 0, 0)),))
        self.evidence = ProbeStartEvidence("e" * 32, Identity(2, 39), host, digest)

    def sampled_evidence(self, io, gate, run, *, plan_digest):
        self.assertIs(io, self.io)
        self.assertIs(gate, self.gate)
        self.assertEqual(run, self.run_record)
        self.assertEqual(plan_digest, self.approval.launch_sha256)
        self.assertTrue(self.gate.holding)
        return self.evidence

    def health(self, evidence, state):
        self.assertEqual(evidence, self.evidence)
        self.assertTrue(self.gate.holding)
        self.assertTrue(self.gate.closed)
        self.assertEqual(self.source.exists(), state == "matched")
        self.events.append(state)

    def operation(self, **kwargs):
        self.addCleanup(self.assertTrue, self.gate.closed)
        with patch("scripts.lib.krutrok_probe_quarantine.verify_stopped_systemd_probe", self.sampled_evidence):
            return quarantine_orphaned_lease(
                self.io, self.gate, self.run_record, self.qpin, self.rpin, self.approval,
                verify_health=kwargs.pop("health", self.health),
                verify_authority=kwargs.pop("authority", lambda: None), **kwargs,
            )

    def assert_saved(self):
        self.assertFalse(self.source.exists())
        self.assertEqual(Identity.from_stat(self.saved.stat()), self.original)
        self.assertEqual((self.saved / "owner.json").read_bytes(), self.raw)

    def test_move_retains_same_inode_and_interrupted_heartbeat(self):
        partial = self.source / TEMP
        partial.write_bytes(b'{"p')
        partial.chmod(0o600)
        self.assertEqual(self.operation(), "quarantined")
        self.assert_saved()
        self.assertEqual((self.saved / TEMP).read_bytes(), b'{"p')
        self.assertEqual(self.events, ["matched", "absent"])
        self.assertEqual(self.intent.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(self.intent.read_bytes())["leaseSha256"], self.evidence.lease_digest)

    def test_lost_rename_acknowledgement_reconciles_without_moving_again(self):
        def interrupted(*args, **kwargs):
            rename_noreplace(*args, **kwargs)
            raise OSError("simulated loss of rename acknowledgement")

        with self.assertRaisesRegex(OSError, "acknowledgement"):
            self.operation(rename=interrupted)
        self.assert_saved()
        self.assertEqual(self.operation(rename=lambda *args, **kwargs: self.fail("attempted second move")),
                         "reconciled")
        self.assertEqual(self.events, ["matched", "absent", "absent"])

    def test_interruption_after_intent_before_move_resumes(self):
        def interrupted(*args, **kwargs):
            raise OSError("simulated interruption before move")

        with self.assertRaisesRegex(OSError, "before move"):
            self.operation(rename=interrupted)
        self.assertTrue(self.intent.is_file())
        self.assertTrue(self.source.is_dir())
        self.assertEqual(self.operation(), "quarantined")
        self.assert_saved()

    def test_existing_destination_at_rename_is_not_replaced(self):
        def collision(*args, **kwargs):
            self.saved.mkdir()
            rename_noreplace(*args, **kwargs)

        with self.assertRaises(FileExistsError):
            self.operation(rename=collision)
        self.assertEqual(Identity.from_stat(self.source.stat()), self.original)
        self.assertEqual(list(self.saved.iterdir()), [])
        self.assertTrue(self.intent.is_file())

    def test_archive_without_prior_exact_intent_cannot_be_adopted(self):
        self.source.rename(self.saved)
        with self.assertRaisesRegex(ProbeRefused, "prior recovery intent"):
            self.operation()
        self.assert_saved()
        self.assertFalse(self.intent.exists())

    def test_recovery_with_different_approval_does_not_consume_retained_state(self):
        self.operation()
        self.approval = replace(self.approval, recovery_sha256="f" * 64)
        with self.assertRaisesRegex(ProbeRefused, "prior recovery intent"):
            self.operation()
        self.assert_saved()

    def test_renewed_approval_can_reconcile_only_the_identical_intent(self):
        self.operation()
        previous = self.intent.read_bytes()
        self.io.now = self.approval.expires_ns
        with self.assertRaisesRegex(ProbeRefused, "expired"):
            self.operation()
        self.approval = replace(self.approval, recovery_sha256="f" * 64, expires_ns=60,
                                resume_intent_sha256="0" * 64)
        with self.assertRaisesRegex(ProbeRefused, "does not bind the retained intent"):
            self.operation()
        self.approval = replace(self.approval, resume_intent_sha256=hashlib.sha256(previous).hexdigest())
        self.assertEqual(self.operation(rename=lambda *args, **kwargs: self.fail("attempted second move")),
                         "reconciled")
        self.assertEqual(self.intent.read_bytes(), previous)
        self.assert_saved()

    def test_live_gateway_pid_prevents_mutation_even_if_old_heartbeat(self):
        self.create_lease(os.getpid())
        with self.assertRaisesRegex(ProbeRefused, "PID is still present"):
            self.operation()
        self.assertTrue(self.source.is_dir())
        self.assertFalse(self.intent.exists())

    def test_exact_inode_and_marker_digest_are_required(self):
        self.evidence = replace(self.evidence, lease_digest="0" * 64)
        with self.assertRaisesRegex(ProbeRefused, "sealed start"):
            self.operation()
        self.assertTrue(self.source.is_dir())
        self.assertFalse(self.intent.exists())

    def test_unexpected_content_retains_the_fenced_source(self):
        (self.source / "foreign").write_text("foreign")
        with self.assertRaisesRegex(ProbeRefused, "unexpected evidence"):
            self.operation()
        self.assertTrue(self.source.is_dir())
        self.assertFalse(self.intent.exists())

    def test_changed_marker_after_intent_is_refused(self):
        def interrupted(*args, **kwargs):
            raise OSError("simulated interruption before move")

        with self.assertRaises(OSError):
            self.operation(rename=interrupted)
        (self.source / "owner.json").write_bytes(self.raw.replace(b":17", b":18"))
        with self.assertRaisesRegex(ProbeRefused, "prior recovery intent"):
            self.operation()
        self.assertTrue(self.source.is_dir())

    def test_expired_same_boot_approval_does_not_create_intent(self):
        self.io.now = self.approval.expires_ns
        with self.assertRaisesRegex(ProbeRefused, "expired"):
            self.operation()
        self.assertFalse(self.intent.exists())

    def test_expiry_during_intent_fsync_prevents_publication(self):
        real_fsync = os.fsync

        def expire_on_fsync(fd):
            real_fsync(fd)
            self.io.now = self.approval.expires_ns

        with patch("scripts.lib.krutrok_probe_supervisor.os.fsync", expire_on_fsync):
            with self.assertRaisesRegex(ProbeRefused, "expired"):
                self.operation()
        self.assertTrue(self.source.is_dir())
        self.assertFalse(self.intent.exists())
        self.assertFalse(self.saved.exists())

    def test_admission_stays_closed_after_post_move_health_failure(self):
        def unhealthy(evidence, state):
            self.health(evidence, state)
            if state == "absent":
                raise ProbeRefused("simulated post-move health failure")

        with self.assertRaisesRegex(ProbeRefused, "health failure"):
            self.operation(health=unhealthy)
        self.assert_saved()
        self.assertEqual(self.operation(), "reconciled")


if __name__ == "__main__":
    unittest.main()
