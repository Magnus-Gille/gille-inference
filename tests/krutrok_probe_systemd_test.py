from contextlib import contextmanager, nullcontext, nullcontext
from dataclasses import asdict, replace
import fcntl
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

from scripts.lib import krutrok_probe_supervisor as supervisor

from scripts.lib.krutrok_probe_supervisor import (
    ClosedProbeRun, START_EVIDENCE, ProbeRefused, locked_gate, record, supervise_probe,
)
from scripts.lib.krutrok_probe_host import HostState, ProtectedHostPolicy, ProtectedService
from scripts.lib.krutrok_probe_systemd import (
    ACTIVATION_PREFIX, ARTIFACTS, PROBE, SERVICE, SERVICE_GROUP, SLICE, SLICE_GROUP, TRANSIENT_FRAGMENT,
    Identity, LinuxProbeIO, SystemdProbeOperations, UnitState, parse_cgroup_receipt, parse_unit,
    transient_argv, verify_stopped_systemd_probe,
)
from krutrok_probe_supervisor_test import publish_exclusive

BOOT = "11111111-2222-4333-8444-555555555555"
RUN = "1" * 32
INVOCATION = "2" * 32
LEASE_DIGEST = "b" * 64
STOPPED_ACTIVATION = "3" * 32
MUTEX = Identity(14, 432)
WORK = Identity(14, 543)
DEADLINE = 30_000_000_000
IDLE = UnitState("inactive", "dead", "", "", "", 0)
POLICY = ProtectedHostPolicy(("home-gateway.service", "llama-swap.service"), 2 << 30)
HOST = HostState(BOOT, 0, tuple(ProtectedService(unit, "4" * 32, pid, 0, (14, pid), (0, 0, 0))
                               for unit, pid in zip(POLICY.units, (813, 814))))


class FakeSystemd:
    def __init__(self):
        self.events = []
        self.units = {SLICE: UnitState("active", "active", "", SLICE_GROUP, "", 0), SERVICE: IDLE}
        self.slice = MUTEX
        self.files = {path: Identity(7, index) for index, path in enumerate(ARTIFACTS, start=1)}
        self.running = False
        self.now = 1_000_000_000
        self.start_error = None
        self.capture_mismatch = False
        self.foreign_start = False
        self.late_stop_proof = False
        self.runtime_isolated = True
        self.device_policy_approved = True
        self.device_refresh_ns = 0
        self.fail_observation = False
        self.replace_slice_on_observation = False
        self.release = None
        self.host_state = HOST
        self.drift_before_release = False
        self.drift_after_result = False
        self.protected_exited = False
        self.capture_blueprint = False
        self.before_start = None
        self.tamper_start_evidence = False
        self.cancel_during_evidence_read = False
        self.start_evidence_path = None
        self.protected_policy = POLICY
        self.empty_receipt_mismatch = False

    def protected_state(self):
        self.events.append("protected-state")
        return self.host_state

    def state(self, unit):
        return self.units[unit]

    def artifacts(self):
        return self.files.copy()

    @contextmanager
    def prepared_start(self, activation):
        if self.capture_blueprint:
            self.events.append("blueprint-open")
        yield lambda: self._start(activation)

    def _start(self, activation):
        if self.before_start is not None:
            self.before_start(activation)
        self.events.append("start-transient")
        self.running = True
        tag = "9" * 32 if self.foreign_start else activation
        self.units[SERVICE] = UnitState("active", "running", INVOCATION, SERVICE_GROUP, "", 812, tag)
        if self.start_error:
            raise ProbeRefused("unacknowledged start in fixture")

    def until(self, deadline):
        return nullcontext()

    def verifier(self, check, *args):
        self.events.append((check, args))
        if check == "verify-prepared-service" and self.tamper_start_evidence:
            self.start_evidence_path.write_bytes(b"tampered\n")
        row = {"check": check, "sliceDevice": self.slice.device, "sliceInode": self.slice.inode}
        if self.capture_mismatch and check == "capture-empty-slice":
            row["sliceInode"] += 1
        if check == "verify-prepared-service":
            row |= {"serviceDevice": WORK.device, "serviceInode": WORK.inode, "mainPid": 812}
        if check == "verify-empty-slice" and self.running:
            raise ProbeRefused("non-empty slice in fixture")
        if check == "verify-empty-slice" and self.late_stop_proof:
            self.now += 3_000_000_001
        if check == "verify-empty-slice" and self.empty_receipt_mismatch:
            row["sliceInode"] += 1
        return row

    def cgroup(self, group):
        return self.slice if group == SLICE_GROUP else WORK

    def pin(self, pid):
        self.events.append(("pin", pid))
        return {812: 123, 813: 124, 814: 125}[pid]

    def alive(self, fd):
        return self.running if fd == 123 else fd in (124, 125) and not self.protected_exited

    def executable(self, pid):
        return self.files[PROBE]

    def verify_isolation(self, process, deadline):
        self.events.append("runtime-isolation")
        if not self.runtime_isolated:
            raise ProbeRefused("prepared process isolation could not be verified")
        return "61234"

    def observe_result(self, process, uid, deadline, check_work):
        self.events.append("sample")
        if ((process.invocation, process.pid, uid, deadline) != (INVOCATION, 812, "61234", 27_000_000_000)
                or self.release.read_bytes() != f"{INVOCATION}\n{DEADLINE}\n".encode()):
            raise AssertionError("probe observation was not bound to the identity and release")
        if self.replace_slice_on_observation:
            self.slice = Identity(14, 999)
        if self.drift_after_result:
            self.host_state = "different-after-run"
        if self.fail_observation:
            raise ProbeRefused("complete probe result did not arrive in the fixture")
        check_work()
        return 32 * 1024 * 1024

    @contextmanager
    def verified_devices(self, process):
        self.events.append("device-policy")
        if not self.device_policy_approved:
            raise ProbeRefused("prepared device policy could not be verified")

        def verify_current_devices():
            self.events.append("device-refresh")
            self.now += self.device_refresh_ns
            if not self.device_policy_approved:
                raise ProbeRefused("prepared device policy changed during gateway verification")

        yield verify_current_devices

    def kill(self, fd):
        self.events.append(("kill", fd))
        self.running = False
        if self.units[SERVICE].invocation == INVOCATION:
            self.units[SERVICE] = IDLE

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.now += int(seconds * 1_000_000_000)

    def close(self, fd):
        self.events.append(("close-fd", fd))


class ProtectedHost:
    def __init__(self, case, failure=None):
        self.case, self.failure = case, failure

    def verify_window_and_host(self):
        self.case.io.events.append("preflight")

    def verify_window_without_claim(self):
        self.case.io.events.append("preflight-without-claim")

    def verified_lease_digest(self):
        return LEASE_DIGEST

    def require_work_authorized(self):
        if self.case.io.cancel_during_evidence_read:
            raise ProbeRefused("owner cancelled the approved probe work")
        if self.failure == "owner-cancelled" and "sample" in self.case.io.events:
            raise ProbeRefused("owner cancelled the approved probe work")
        if self.failure == "cancel-during-slice-capture" and ("capture-empty-slice", ()) in self.case.io.events:
            raise ProbeRefused("owner cancelled while capturing the slice")
        if self.failure == "cancel-during-blueprint" and "blueprint-open" in self.case.io.events:
            raise ProbeRefused("owner cancelled while verifying the service blueprint")

    def verify_effective_isolation(self, process):
        self.case.assertEqual((process.invocation, process.pid, process.pidfd), (INVOCATION, 812, 123))
        self.case.assertFalse(self.case.release.exists())
        self.case.io.events.append("isolation")
        if self.case.io.drift_before_release:
            self.case.io.host_state = "different-before-release"
        if self.failure == "artifact":
            self.case.io.files[ARTIFACTS[0]] = Identity(9, 652)
        if self.failure == "replacement":
            io = self.case.io
            io.units[SERVICE] = UnitState("active", "running", "3" * 32, SERVICE_GROUP, "", 813, "9" * 32)

    def verify_owned_window(self):
        self.case.io.events.append("window")
        if self.failure == "lease":
            raise ProbeRefused("lease no longer owned")
        if self.failure == "policy-after-lease":
            self.case.io.device_policy_approved = False
        if self.failure == "host-during-gateway-proof":
            self.case.io.host_state = "different-during-gateway-proof"
        if self.failure == "protected-exit-during-gateway-proof":
            self.case.io.protected_exited = True

    def verify_restoration(self):
        self.case.io.events.append("restoration")

    def release_window_and_verify(self):
        self.case.io.events.append("release-window")
        if self.failure == "host-during-retirement":
            self.case.io.host_state = "different-during-retirement"


class SystemdProbeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.witness_dir, self.stage = root / "witness", root / "stage"
        self.witness_dir.mkdir(mode=0o755)
        self.stage.mkdir(mode=0o755)
        (self.witness_dir / "supervisor.lock").touch(mode=0o600)
        self.witness = self.witness_dir / "witness.json"
        self.witness.write_bytes(record(BOOT, "ready"))
        self.witness.chmod(0o644)
        self.release = self.stage / "release"
        self.io = FakeSystemd()
        self.io.release = self.release

    @contextmanager
    def retained_closed_run(self, *, acknowledged=True):
        with locked_gate(self.witness_dir, self.stage, BOOT, owner_uid=os.geteuid(),
                         clock=self.io.clock, publish_release=publish_exclusive) as writer:
            writer.block(RUN, DEADLINE)
            writer.seal_start_evidence(
                "a" * 64, STOPPED_ACTIVATION, MUTEX.device, MUTEX.inode, HOST, LEASE_DIGEST,
            )
            if acknowledged:
                writer.release(INVOCATION, lambda: None)
        with locked_gate(self.witness_dir, self.stage, BOOT, owner_uid=os.geteuid(),
                         clock=self.io.clock, publish_release=publish_exclusive) as gate:
            run = gate.adopt_closed_run(RUN)
            self.assertIsInstance(run, ClosedProbeRun)
            yield gate, run

    def verify_stopped(self, *, plan_digest="a" * 64):
        with self.retained_closed_run() as (gate, run):
            return verify_stopped_systemd_probe(self.io, gate, run, plan_digest=plan_digest)

    def _assert_start_evidence(self, activation):
        path = self.witness_dir / START_EVIDENCE
        metadata = path.stat()
        self.assertEqual(stat.S_IMODE(metadata.st_mode), 0o600)
        self.assertEqual(metadata.st_nlink, 1)
        actual = json.loads(path.read_bytes())
        expected = {
            "version": 1,
            "bootId": BOOT,
            "runId": RUN,
            "deadlineNs": str(DEADLINE),
            "approvalSha256": "a" * 64,
            "leaseDigest": LEASE_DIGEST,
            "activation": activation,
            "sliceDevice": MUTEX.device,
            "sliceInode": MUTEX.inode,
            "protectedHost": json.loads(json.dumps(asdict(HOST))),
        }
        self.assertEqual(actual, expected)

    def simulate(self, failure=None, writer_guard=nullcontext):
        self.io.replace_slice_on_observation = failure == "slice"
        self.io.tamper_start_evidence = failure == "tamper-start-evidence"
        self.io.start_evidence_path = self.witness_dir / START_EVIDENCE
        self.io.before_start = self._assert_start_evidence
        with locked_gate(self.witness_dir, self.stage, BOOT, owner_uid=os.geteuid(),
                         clock=self.io.clock, publish_release=publish_exclusive, writer_guard=writer_guard) as gate:
            protected = ProtectedHost(self, failure)

            def seal_start_evidence(activation, slice_id, protected_host):
                if failure == "start-evidence":
                    raise ProbeRefused("start evidence write failed")
                gate.seal_start_evidence("a" * 64, activation, slice_id.device, slice_id.inode,
                                         protected_host, protected.verified_lease_digest())

            operations = SystemdProbeOperations(
                self.io, protected, DEADLINE, seal_start_evidence,
            )
            try:
                return supervise_probe(operations, gate, run_id=RUN, deadline_ns=DEADLINE)
            finally:
                operations.close()

    def test_runs_prepared_probe_only_with_verified_window_and_cgroup(self):
        self.assertEqual(self.simulate(), 33554432)
        self.assertEqual(json.loads((self.witness_dir / START_EVIDENCE).read_bytes())["leaseDigest"], LEASE_DIGEST)
        self.assertEqual(self.io.events, ["protected-state", ("pin", 813), ("pin", 814), "protected-state",
            "preflight", ("capture-empty-slice", ()),
            "start-transient", ("pin", 812), ("verify-prepared-service", ("14", "432", "14", "543", "812")),
            "runtime-isolation", "isolation", "protected-state", "device-policy", "window", "protected-state",
            "device-refresh", "sample",
            ("kill", 123), ("verify-empty-slice", ("14", "432")),
            "restoration", "protected-state", "release-window", "protected-state",
            ("close-fd", 123), ("close-fd", 125), ("close-fd", 124)])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

    def test_writer_contention_retires_verified_unstarted_probe_without_claim(self):
        guard_path = self.witness_dir / supervisor.LEASE_WRITERS_LOCK
        guard_path.touch()
        guard_path.chmod(0o640)
        with guard_path.open("rb") as contender:
            fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(supervisor.ProbeWriterBusy, "writers could not be excluded"):
                self.simulate(writer_guard=supervisor.locked_lease_writers)
        self.assertIn("preflight-without-claim", self.io.events)
        self.assertIn("restoration", self.io.events)
        self.assertIn("release-window", self.io.events)
        self.assertNotIn("preflight", self.io.events)
        self.assertNotIn("start-transient", self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

    def test_writer_contention_retains_window_if_unstarted_slice_is_not_proven_empty(self):
        guard_path = self.witness_dir / supervisor.LEASE_WRITERS_LOCK
        guard_path.touch()
        guard_path.chmod(0o640)
        self.io.empty_receipt_mismatch = True
        with guard_path.open("rb") as contender:
            fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BaseExceptionGroup) as raised:
                self.simulate(writer_guard=supervisor.locked_lease_writers)
        self.assertIn("bound process and slice were not proved empty", str(raised.exception.exceptions[-1]))
        self.assertNotIn("release-window", self.io.events)
        self.assertNotIn("start-transient", self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_unverified_process_isolation_refuses_release_and_proves_stop(self):
        self.io.runtime_isolated = False
        with self.assertRaisesRegex(ProbeRefused, "process isolation"):
            self.simulate()
        self.assertNotIn("isolation", self.io.events)
        self.assertNotIn("window", self.io.events)
        self.assertNotIn("sample", self.io.events)
        self.assertIn(("kill", 123), self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_missing_result_only_reopens_after_independent_stop_and_restoration(self):
        self.io.fail_observation = True
        with self.assertRaisesRegex(ProbeRefused, "complete probe result"):
            self.simulate()
        self.assertIn(("kill", 123), self.io.events)
        self.assertEqual(self.io.events[-7:], ["restoration", "protected-state", "release-window", "protected-state",
                                             ("close-fd", 123), ("close-fd", 125), ("close-fd", 124)])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

    def test_owner_cancellation_preserves_verified_stop_and_retirement(self):
        with self.assertRaisesRegex(ProbeRefused, "owner cancelled"):
            self.simulate("owner-cancelled")
        self.assertIn(("kill", 123), self.io.events)
        self.assertIn("release-window", self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_cancellation_during_slice_capture_prevents_transient_start(self):
        with self.assertRaisesRegex(ProbeRefused, "cancelled while capturing"):
            self.simulate("cancel-during-slice-capture")
        self.assertNotIn("start-transient", self.io.events)
        self.assertIn("release-window", self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_cancellation_during_blueprint_verification_prevents_transient_start(self):
        self.io.capture_blueprint = True
        with self.assertRaisesRegex(ProbeRefused, "cancelled while verifying the service blueprint"):
            self.simulate("cancel-during-blueprint")
        self.assertIn("blueprint-open", self.io.events)
        self.assertNotIn("start-transient", self.io.events)
        self.assertIn("release-window", self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_lease_loss_refuses_release_but_proves_stop(self):
        with self.assertRaisesRegex(ProbeRefused, "lease no longer owned"):
            self.simulate("lease")
        self.assertNotIn("sample", self.io.events)
        self.assertIn(("kill", 123), self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_device_policy_mismatch_refuses_release_and_proves_stop(self):
        self.io.device_policy_approved = False
        with self.assertRaisesRegex(ProbeRefused, "device policy"):
            self.simulate()
        self.assertNotIn("window", self.io.events)
        self.assertNotIn("sample", self.io.events)
        self.assertIn(("kill", 123), self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_device_policy_change_during_gateway_verification_blocks_release(self):
        with self.assertRaisesRegex(ProbeRefused, "device policy changed"):
            self.simulate("policy-after-lease")
        self.assertIn("device-refresh", self.io.events)
        self.assertNotIn("sample", self.io.events)
        self.assertFalse(self.release.exists())
        self.assertIn(("kill", 123), self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_slow_device_refresh_never_releases_the_probe(self):
        self.io.device_refresh_ns = 500_000_000
        with self.assertRaisesRegex(ProbeRefused, "revalidation exceeded"):
            self.simulate()
        self.assertNotIn("sample", self.io.events)
        self.assertIn(("kill", 123), self.io.events)

    def test_device_policy_digest_is_required_before_start(self):
        digests = {name: "9" * 64 for name in ARTIFACTS}
        for invalid in (None, "", "h" * 64, "9" * 63):
            with self.subTest(digest=invalid), self.assertRaisesRegex(ProbeRefused, "device policy digest"):
                LinuxProbeIO(digests, invalid, POLICY)

    def test_protected_host_drift_before_release_leaves_durable_witness_closed(self):
        self.io.drift_before_release = True
        with self.assertRaises(ExceptionGroup) as error:
            self.simulate()
        self.assertIn("protected host boot, services or OOM", str(error.exception.exceptions[0]))
        self.assertNotIn("window", self.io.events)
        self.assertNotIn("release-window", self.io.events)
        self.assertFalse(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_protected_host_drift_after_result_blocks_retirement_and_readiness(self):
        self.io.drift_after_result = True
        with self.assertRaisesRegex(ProbeRefused, "protected host boot, services or OOM"):
            self.simulate()
        self.assertIn("sample", self.io.events)
        self.assertIn(("kill", 123), self.io.events)
        self.assertNotIn("release-window", self.io.events)
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_protected_host_drift_during_gateway_proof_blocks_release(self):
        with self.assertRaises(ExceptionGroup) as error:
            self.simulate("host-during-gateway-proof")
        self.assertIn("protected host boot, services or OOM", str(error.exception.exceptions[0]))
        self.assertIn("window", self.io.events)
        self.assertNotIn("device-refresh", self.io.events)
        self.assertNotIn("sample", self.io.events)
        self.assertIn(("kill", 123), self.io.events)
        self.assertFalse(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_protected_host_drift_during_window_retirement_holds_readiness_closed(self):
        with self.assertRaisesRegex(ProbeRefused, "protected host boot, services or OOM"):
            self.simulate("host-during-retirement")
        self.assertIn("release-window", self.io.events)
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_pinned_protected_exit_refuses_stale_service_properties(self):
        with self.assertRaises(ExceptionGroup) as error:
            self.simulate("protected-exit-during-gateway-proof")
        self.assertIn("pinned protected service process exited", str(error.exception.exceptions[0]))
        self.assertNotIn("sample", self.io.events)
        self.assertNotIn("release-window", self.io.events)
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_unacknowledged_start_retains_the_fence(self):
        self.io.start_error = True
        with self.assertRaises(ExceptionGroup) as raised:
            self.simulate()
        self.assertIn("probe failed and recovery could not be verified", str(raised.exception))
        self.assertNotIn("release-window", self.io.events)
        self.assertFalse(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())
        self._assert_start_evidence(json.loads((self.witness_dir / START_EVIDENCE).read_bytes())["activation"])

    def test_start_evidence_write_failure_prevents_transient_start(self):
        with self.assertRaisesRegex(ProbeRefused, "start evidence write failed"):
            self.simulate("start-evidence")
        self.assertNotIn("start-transient", self.io.events)
        self.assertFalse((self.witness_dir / START_EVIDENCE).exists())
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_same_boot_stopped_probe_returns_bound_evidence_without_action(self):
        evidence = self.verify_stopped()
        self.assertEqual(evidence.activation, STOPPED_ACTIVATION)
        self.assertEqual(evidence.slice, MUTEX)
        self.assertEqual(evidence.protected_host, HOST)
        self.assertEqual(evidence.lease_digest, LEASE_DIGEST)
        self.assertNotIn("start-transient", self.io.events)
        self.assertNotIn(("kill", 123), self.io.events)
        self.assertEqual(
            self.witness.read_bytes(), record(BOOT, "closed", run_id=RUN, deadline_ns=DEADLINE),
        )

    def reopen_gate(self, boot=BOOT):
        return locked_gate(self.witness_dir, self.stage, boot, owner_uid=os.geteuid(),
                           clock=self.io.clock, publish_release=publish_exclusive)

    def interrupt_before_ready(self, gate):
        publish = supervisor.publish

        def stop_before_ready(directory, name, value, rename, **kwargs):
            if name == supervisor.WITNESS and value == record(BOOT, "ready"):
                raise OSError("interruption before readiness")
            return publish(directory, name, value, rename, **kwargs)

        with patch.object(supervisor, "publish", stop_before_ready):
            with self.assertRaisesRegex(OSError, "before readiness"):
                gate.finish_after_verified_restoration()

    def test_collected_probe_remains_verifiable_after_release_retirement_interruption(self):
        with self.retained_closed_run() as (gate, run):
            verify_stopped_systemd_probe(self.io, gate, run, plan_digest="a" * 64)
            self.interrupt_before_ready(gate)
        self.assertFalse(self.release.exists())
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "closed", run_id=RUN, deadline_ns=DEADLINE))
        with self.reopen_gate() as replacement:
            run = replacement.adopt_closed_run(RUN)
            stopped = self.io.units[SERVICE]
            self.io.units[SERVICE] = UnitState(
                "active", "running", INVOCATION, SERVICE_GROUP, "", 123, STOPPED_ACTIVATION,
            )
            with self.assertRaisesRegex(ProbeRefused, "owned probe service is idle"):
                verify_stopped_systemd_probe(self.io, replacement, run, plan_digest="a" * 64)
            self.io.units[SERVICE] = stopped
            evidence = verify_stopped_systemd_probe(self.io, replacement, run, plan_digest="a" * 64)
            self.assertEqual(run.invocation, INVOCATION)
            self.assertEqual(evidence.slice, MUTEX)
            self.assertFalse(self.release.exists())
            replacement.finish_after_verified_restoration()
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertNotIn("start-transient", self.io.events)

    def test_unacknowledged_receipt_fsync_keeps_release_and_can_retry(self):
        receipt_path = self.witness_dir / supervisor.RETIRED_RELEASE
        real_fsync = os.fsync

        def fail_receipt_directory_fsync(fd):
            if receipt_path.exists() and os.fstat(fd).st_ino == self.witness_dir.stat().st_ino:
                raise OSError("interruption during receipt durability")
            real_fsync(fd)

        with self.retained_closed_run() as (gate, run):
            verify_stopped_systemd_probe(self.io, gate, run, plan_digest="a" * 64)
            with patch.object(supervisor.os, "fsync", fail_receipt_directory_fsync):
                with self.assertRaisesRegex(OSError, "receipt durability"):
                    gate.finish_after_verified_restoration()
            self.assertTrue(self.release.exists())
        self.assertEqual(stat.S_IMODE(receipt_path.stat().st_mode), 0o600)
        receipt = receipt_path.read_bytes()
        with self.reopen_gate() as replacement:
            run = replacement.adopt_closed_run(RUN)
            verify_stopped_systemd_probe(self.io, replacement, run, plan_digest="a" * 64)
            with patch.object(supervisor.os, "fsync", fail_receipt_directory_fsync):
                with self.assertRaisesRegex(OSError, "receipt durability"):
                    replacement.finish_after_verified_restoration()
            self.assertTrue(self.release.exists())
            replacement.finish_after_verified_restoration()
        self.assertFalse(self.release.exists())
        self.assertEqual(receipt_path.read_bytes(), receipt)

    def test_ambiguous_release_that_disappears_cannot_reopen_admission(self):
        def publish_then_lose_release(fd, source, target):
            publish_exclusive(fd, source, target)
            os.unlink(target, dir_fd=fd)
            raise OSError("release acknowledgement lost")

        with locked_gate(self.witness_dir, self.stage, BOOT, owner_uid=os.geteuid(),
                         clock=self.io.clock, publish_release=publish_then_lose_release) as gate:
            gate.block(RUN, DEADLINE)
            gate.seal_start_evidence("a" * 64, STOPPED_ACTIVATION, MUTEX.device, MUTEX.inode, HOST, LEASE_DIGEST)
            with self.assertRaisesRegex(OSError, "acknowledgement lost"):
                gate.release(INVOCATION, lambda: None)
            self.assertFalse(self.release.exists())
            with self.assertRaisesRegex(ProbeRefused, "possibly published release disappeared"):
                gate.finish_after_verified_restoration()
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())
        self.assertFalse((self.witness_dir / supervisor.RETIRED_RELEASE).exists())

    def test_unsealed_lifecycles_do_not_inherit_the_prior_sealed_handoff(self):
        with self.retained_closed_run() as (gate, _run):
            gate.finish_after_verified_restoration()
        receipt_path = self.witness_dir / supervisor.RETIRED_RELEASE
        receipt = receipt_path.read_bytes()
        with self.reopen_gate() as current:
            current.block("5" * 32, DEADLINE)
            current.release(INVOCATION, lambda: None)
            current.finish_after_verified_restoration()
        with self.reopen_gate() as old:
            old.block("6" * 32, DEADLINE)
            old.release(INVOCATION, lambda: None)
        with self.reopen_gate() as recovered:
            recovered.adopt_closed_run("6" * 32)
            recovered.finish_after_verified_restoration()
        self.assertFalse(self.release.exists())
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertEqual(receipt_path.read_bytes(), receipt)

    def test_removal_of_observed_start_seal_keeps_staged_release(self):
        with self.retained_closed_run() as (gate, run):
            verify_stopped_systemd_probe(self.io, gate, run, plan_digest="a" * 64)
            (self.witness_dir / START_EVIDENCE).unlink()
            with self.assertRaisesRegex(ProbeRefused, "start changed before release retirement"):
                gate.finish_after_verified_restoration()
        self.assertTrue(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_receipt_without_its_seal_cannot_remove_the_remaining_stage(self):
        publish = supervisor.publish

        def stop_after_receipt(directory, name, value, rename, **kwargs):
            publish(directory, name, value, rename, **kwargs)
            if name == supervisor.RETIRED_RELEASE:
                raise OSError("interruption after receipt")

        with self.retained_closed_run() as (gate, _run):
            with patch.object(supervisor, "publish", stop_after_receipt):
                with self.assertRaisesRegex(OSError, "interruption after receipt"):
                    gate.finish_after_verified_restoration()
        self.assertTrue(self.release.exists())
        with self.reopen_gate() as replacement:
            replacement.adopt_closed_run(RUN)
            (self.witness_dir / START_EVIDENCE).unlink()
            with self.assertRaisesRegex(ProbeRefused, "does not match the sealed probe start"):
                replacement.finish_after_verified_restoration()
        self.assertTrue(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_retired_release_rejects_a_pinned_start_that_no_longer_matches(self):
        with self.retained_closed_run() as (gate, _run):
            self.interrupt_before_ready(gate)
        start = self.witness_dir / START_EVIDENCE
        start.write_bytes(start.read_bytes().replace(b'"sliceInode":432', b'"sliceInode":433'))
        with self.reopen_gate() as replacement:
            with self.assertRaisesRegex(ProbeRefused, "does not match the sealed probe start"):
                replacement.adopt_closed_run(RUN)
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_retired_release_rejects_a_conflicting_staged_invocation(self):
        with self.retained_closed_run() as (gate, _run):
            self.interrupt_before_ready(gate)
        self.release.write_bytes(f"{'d' * 32}\n{DEADLINE}\n".encode())
        self.release.chmod(0o644)
        with self.reopen_gate() as replacement:
            with self.assertRaisesRegex(ProbeRefused, "conflicts with its retirement receipt"):
                replacement.adopt_closed_run(RUN)
        self.assertTrue(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_prior_receipt_does_not_acknowledge_unreleased_next_run(self):
        with self.retained_closed_run() as (gate, _run):
            gate.finish_after_verified_restoration()
        next_run = "9" * 32
        with self.reopen_gate() as new:
            with self.assertRaisesRegex(ProbeRefused, "already has a retirement receipt"):
                new.block(RUN, DEADLINE)
            new.block(next_run, DEADLINE)
            new.seal_start_evidence("a" * 64, STOPPED_ACTIVATION, MUTEX.device, MUTEX.inode, HOST, LEASE_DIGEST)
        with self.reopen_gate() as replacement:
            run = replacement.adopt_closed_run(next_run)
            self.assertIsNone(run.invocation)
            with self.assertRaisesRegex(ProbeRefused, "start acknowledgement is missing"):
                verify_stopped_systemd_probe(self.io, replacement, run, plan_digest="a" * 64)
        self.assertFalse(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_prior_boot_does_not_adopt_retirement_acknowledgement(self):
        with self.retained_closed_run() as (gate, _run):
            self.interrupt_before_ready(gate)
        with self.reopen_gate("22222222-3333-4444-8555-666666666666") as replacement:
            run = replacement.adopt_closed_run(RUN)
            self.assertIsNone(run.invocation)
            with self.assertRaisesRegex(ProbeRefused, "from this boot"):
                verify_stopped_systemd_probe(self.io, replacement, run, plan_digest="a" * 64)

    def test_stopped_probe_rejects_foreign_idle_service_identity(self):
        self.io.units[SERVICE] = UnitState("inactive", "dead", "", "", "", 0, "9" * 32)
        with self.assertRaises(ProbeRefused):
            self.verify_stopped()
        self.assertNotIn(("kill", 123), self.io.events)

    def test_stopped_probe_rejects_changed_active_slice(self):
        self.io.slice = Identity(MUTEX.device, MUTEX.inode + 1)
        with self.assertRaises(ProbeRefused):
            self.verify_stopped()
        self.assertNotIn(("kill", 123), self.io.events)

    def test_stopped_probe_rejects_wrong_native_empty_slice_receipt(self):
        self.io.empty_receipt_mismatch = True
        with self.assertRaises(ProbeRefused):
            self.verify_stopped()
        self.assertNotIn(("kill", 123), self.io.events)

    def test_stopped_probe_rejects_prior_boot_record(self):
        with self.retained_closed_run() as (gate, run):
            prior_boot = replace(run, boot_id="22222222-3333-4444-8555-666666666666")
            with self.assertRaises(ProbeRefused):
                verify_stopped_systemd_probe(self.io, gate, prior_boot, plan_digest="a" * 64)
        self.assertNotIn(("kill", 123), self.io.events)

    def test_stopped_probe_rejects_wrong_approved_plan(self):
        with self.assertRaises(ProbeRefused):
            self.verify_stopped(plan_digest="c" * 64)
        self.assertNotIn(("kill", 123), self.io.events)

    def test_absence_does_not_prove_a_delayed_start_has_stopped(self):
        with self.retained_closed_run(acknowledged=False) as (gate, run):
            with self.assertRaisesRegex(ProbeRefused, "start acknowledgement is missing"):
                verify_stopped_systemd_probe(self.io, gate, run, plan_digest="a" * 64)
            # An independently submitted request can still become visible after this sample.
            self.io.units[SERVICE] = UnitState(
                "active", "running", INVOCATION, SERVICE_GROUP, "", 123, STOPPED_ACTIVATION,
            )
            with self.assertRaisesRegex(ProbeRefused, "owned probe service is idle"):
                verify_stopped_systemd_probe(self.io, gate, run, plan_digest="a" * 64)
        self.assertNotIn(("kill", 123), self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "closed", run_id=RUN, deadline_ns=DEADLINE))

    def test_bound_idle_activation_can_prove_stop_without_a_release(self):
        self.io.units[SERVICE] = UnitState("inactive", "dead", INVOCATION, "", "", 0, STOPPED_ACTIVATION)
        with self.retained_closed_run(acknowledged=False) as (gate, run):
            evidence = verify_stopped_systemd_probe(self.io, gate, run, plan_digest="a" * 64)
        self.assertEqual(evidence.activation, STOPPED_ACTIVATION)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "closed", run_id=RUN, deadline_ns=DEADLINE))

    def test_running_probe_is_not_signaled_by_independent_observation(self):
        self.io.units[SERVICE] = UnitState("active", "running", INVOCATION, SERVICE_GROUP, "", 123, STOPPED_ACTIVATION)
        with self.assertRaisesRegex(ProbeRefused, "owned probe service is idle"):
            self.verify_stopped()
        self.assertNotIn(("kill", 123), self.io.events)

    def test_restaged_release_refuses_an_otherwise_empty_slice(self):
        verifier = self.io.verifier

        def restage_release(check, *args):
            receipt = verifier(check, *args)
            self.release.write_text(f"{'f' * 32}\n{DEADLINE}\n")
            self.release.chmod(0o644)
            return receipt

        with patch.object(self.io, "verifier", side_effect=restage_release):
            with self.assertRaisesRegex(ProbeRefused, "release changed"):
                self.verify_stopped()
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "closed", run_id=RUN, deadline_ns=DEADLINE))

    def test_replaced_start_evidence_refuses_an_otherwise_empty_slice(self):
        verifier = self.io.verifier

        def replace_start(check, *args):
            receipt = verifier(check, *args)
            start = self.witness_dir / START_EVIDENCE
            fields = json.loads(start.read_bytes())
            fields["leaseDigest"] = "0" * 64
            start.write_text(json.dumps(fields, separators=(",", ":"), sort_keys=True) + "\n")
            return receipt

        with patch.object(self.io, "verifier", side_effect=replace_start):
            with self.assertRaisesRegex(ProbeRefused, "bound probe slice"):
                self.verify_stopped()
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "closed", run_id=RUN, deadline_ns=DEADLINE))

    def simulate_interrupted_evidence_read(self, interrupt):
        original_read = supervisor.read_record

        def read_record(directory, name, **options):
            result = original_read(directory, name, **options)
            if name == START_EVIDENCE and "window" in self.io.events:
                interrupt()
            return result

        with patch.object(supervisor, "read_record", side_effect=read_record):
            self.simulate()

    def test_slow_evidence_read_blocks_release_after_final_host_proof(self):
        def slow_read():
            self.io.now += 500_000_001

        with self.assertRaisesRegex(ProbeRefused, "final host revalidation exceeded"):
            self.simulate_interrupted_evidence_read(slow_read)
        self.assertNotIn("sample", self.io.events)
        self.assertFalse(self.release.exists())

    def test_owner_cancellation_during_evidence_read_blocks_release(self):
        def cancel():
            self.io.cancel_during_evidence_read = True

        with self.assertRaisesRegex(ProbeRefused, "owner cancelled"):
            self.simulate_interrupted_evidence_read(cancel)
        self.assertNotIn("sample", self.io.events)
        self.assertFalse(self.release.exists())

    def test_tampered_start_evidence_prevents_release(self):
        with self.assertRaisesRegex(ProbeRefused, "sealed probe start evidence changed"):
            self.simulate("tamper-start-evidence")
        self.assertIn("start-transient", self.io.events)
        self.assertFalse(self.release.exists())
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_cgroup_mismatch_never_starts_service(self):
        self.io.capture_mismatch = True
        with self.assertRaisesRegex(ProbeRefused, "slice did not match"):
            self.simulate()
        self.assertNotIn("start-transient", self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_replaced_invocation_does_not_get_a_release_or_unbound_stop(self):
        with self.assertRaises(ExceptionGroup) as raised:
            self.simulate("replacement")
        self.assertIn("probe failed and recovery could not be verified", str(raised.exception))
        self.assertIn(("kill", 123), self.io.events)  # Only the previously held descriptor.
        self.assertNotIn("sample", self.io.events)
        self.assertNotIn("release-window", self.io.events)
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_changed_artifact_never_releases_the_waiting_process(self):
        with self.assertRaisesRegex(ProbeRefused, "artifacts changed"):
            self.simulate("artifact")
        self.assertNotIn("sample", self.io.events)
        self.assertIn(("kill", 123), self.io.events)
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))

    def test_replaced_slice_is_never_retired_and_keeps_recovery_closed(self):
        with self.assertRaisesRegex(ProbeRefused, "bound process and slice were not proved empty"):
            self.simulate("slice")
        self.assertNotIn("release-window", self.io.events)
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_foreign_transient_activation_is_never_released_or_signaled(self):
        self.io.foreign_start = True
        with self.assertRaises(ExceptionGroup):
            self.simulate()
        self.assertNotIn(("pin", 812), self.io.events)
        self.assertNotIn(("kill", 123), self.io.events)
        self.assertFalse(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_late_empty_receipt_keeps_witness_closed_after_signaling(self):
        self.io.late_stop_proof = True
        with self.assertRaisesRegex(ProbeRefused, "within the stop budget"):
            self.simulate()
        self.assertIn(("kill", 123), self.io.events)
        self.assertNotIn("release-window", self.io.events)
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

    def test_unit_parser_rejects_dropins_and_wrong_fragment(self):
        raw = (f"Id={SERVICE}\nLoadState=loaded\nActiveState=active\nSubState=running\n"
               f"InvocationID={INVOCATION}\nControlGroup={SERVICE_GROUP}\nJob=\n"
               f"FragmentPath={TRANSIENT_FRAGMENT}\nDropInPaths=\nNeedDaemonReload=no\nTransient=yes\n"
               f"Description={ACTIVATION_PREFIX}{RUN}\nMainPID=812\n").encode()
        self.assertEqual(parse_unit(raw, SERVICE).pid, 812)
        for bad in (raw.replace(b"DropInPaths=", b"DropInPaths=/run/other.conf"),
                    raw.replace(b"NeedDaemonReload=no", b"NeedDaemonReload=yes"),
                    raw + b"MainPID=913\n", raw.replace(b"/run/systemd", b"/etc/systemd")):
            with self.assertRaises(ProbeRefused):
                parse_unit(bad, SERVICE)

    def test_approved_blueprint_yields_only_expected_transient_command(self):
        blueprint = (Path(__file__).resolve().parents[1] / "deploy/krutrok-render/probes" / SERVICE).read_bytes()
        argv = transient_argv(blueprint, RUN)
        self.assertEqual(argv[-1], PROBE)
        self.assertIn(f"--description={ACTIVATION_PREFIX}{RUN}", argv)
        self.assertIn("--property=DevicePolicy=closed", argv)
        self.assertIn("--property=PrivateNetwork=yes", argv)
        self.assertIn("--property=StandardOutput=journal", argv)
        self.assertIn("--property=StandardError=journal", argv)
        self.assertIn("--property=SystemCallArchitectures=native", argv)
        self.assertIn("--property=SystemCallErrorNumber=EPERM", argv)
        self.assertIn("--property=ProtectControlGroups=yes", argv)
        self.assertIn("--collect", argv)
        for before, after in (
            (PROBE.encode(), b"/usr/bin/true"),
            (b"StandardError=journal", b"StandardError=null"),
            (b"SystemCallArchitectures=native", b"SystemCallArchitectures=x86-64 x86"),
            (b"SystemCallErrorNumber=EPERM", b"SystemCallErrorNumber=ENOSYS"),
        ):
            with self.subTest(property=after), self.assertRaises(ProbeRefused):
                transient_argv(blueprint.replace(before, after), RUN)

    def test_native_receipt_accepts_exact_wire_format_and_rejects_duplicate_fields(self):
        good = b'{"check":"verify-prepared-service","sliceDevice":14,"sliceInode":432,"serviceDevice":14,"serviceInode":543,"mainPid":812}\n'
        self.assertEqual(parse_cgroup_receipt(good, "verify-prepared-service")["mainPid"], 812)
        with self.assertRaises(ProbeRefused):
            parse_cgroup_receipt(good.replace(b'"mainPid":812', b'"mainPid":5,"mainPid":812'),
                                 "verify-prepared-service")
