from contextlib import contextmanager, nullcontext
import os
from pathlib import Path
import tempfile
import unittest

from scripts.lib.krutrok_probe_supervisor import ProbeRefused, locked_gate, record, supervise_probe
from scripts.lib.krutrok_probe_systemd import (
    ACTIVATION_PREFIX, ARTIFACTS, PROBE, SERVICE, SERVICE_GROUP, SLICE, SLICE_GROUP, TRANSIENT_FRAGMENT,
    Identity, LinuxProbeIO, SystemdProbeOperations, UnitState, parse_cgroup_receipt, parse_unit, transient_argv,
)
from krutrok_probe_supervisor_test import publish_exclusive

BOOT = "11111111-2222-4333-8444-555555555555"
RUN = "1" * 32
INVOCATION = "2" * 32
MUTEX = Identity(14, 432)
WORK = Identity(14, 543)
DEADLINE = 30_000_000_000
IDLE = UnitState("inactive", "dead", "", "", "", 0)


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

    def state(self, unit):
        return self.units[unit]

    def artifacts(self):
        return self.files.copy()

    def start(self, activation):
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
        row = {"check": check, "sliceDevice": self.slice.device, "sliceInode": self.slice.inode}
        if self.capture_mismatch and check == "capture-empty-slice":
            row["sliceInode"] += 1
        if check == "verify-prepared-service":
            row |= {"serviceDevice": WORK.device, "serviceInode": WORK.inode, "mainPid": 812}
        if check == "verify-empty-slice" and self.running:
            raise ProbeRefused("non-empty slice in fixture")
        if check == "verify-empty-slice" and self.late_stop_proof:
            self.now += 3_000_000_001
        return row

    def cgroup(self, group):
        return self.slice if group == SLICE_GROUP else WORK

    def pin(self, pid):
        self.events.append(("pin", pid))
        return 123

    def alive(self, fd):
        return fd == 123 and self.running

    def executable(self, pid):
        return self.files[PROBE]

    def verify_isolation(self, process, deadline):
        self.events.append("runtime-isolation")
        if not self.runtime_isolated:
            raise ProbeRefused("prepared process isolation could not be verified")
        return "61234"

    def observe_result(self, process, uid, deadline):
        self.events.append("sample")
        if ((process.invocation, process.pid, uid, deadline) != (INVOCATION, 812, "61234", 27_000_000_000)
                or self.release.read_bytes() != f"{INVOCATION}\n{DEADLINE}\n".encode()):
            raise AssertionError("probe observation was not bound to the identity and release")
        if self.replace_slice_on_observation:
            self.slice = Identity(14, 999)
        if self.fail_observation:
            raise ProbeRefused("complete probe result did not arrive in the fixture")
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

    def verify_effective_isolation(self, process):
        self.case.assertEqual((process.invocation, process.pid, process.pidfd), (INVOCATION, 812, 123))
        self.case.assertFalse(self.case.release.exists())
        self.case.io.events.append("isolation")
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

    def verify_restoration(self):
        self.case.io.events.append("restoration")

    def release_window_and_verify(self):
        self.case.io.events.append("release-window")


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

    def simulate(self, failure=None):
        self.io.replace_slice_on_observation = failure == "slice"
        operations = SystemdProbeOperations(self.io, ProtectedHost(self, failure), DEADLINE)
        try:
            with locked_gate(self.witness_dir, self.stage, BOOT, owner_uid=os.geteuid(),
                             clock=self.io.clock, publish_release=publish_exclusive) as gate:
                return supervise_probe(operations, gate, run_id=RUN, deadline_ns=DEADLINE)
        finally:
            operations.close()

    def test_runs_prepared_probe_only_with_verified_window_and_cgroup(self):
        self.assertEqual(self.simulate(), 33554432)
        self.assertEqual(self.io.events, ["preflight", ("capture-empty-slice", ()),
            "start-transient", ("pin", 812), ("verify-prepared-service", ("14", "432", "14", "543", "812")),
            "runtime-isolation", "isolation", "device-policy", "window", "device-refresh", "sample",
            ("kill", 123), ("verify-empty-slice", ("14", "432")),
            "restoration", "release-window", ("close-fd", 123)])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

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
        self.assertEqual(self.io.events[-3:], ["restoration", "release-window", ("close-fd", 123)])
        self.assertEqual(self.witness.read_bytes(), record(BOOT, "ready"))
        self.assertFalse(self.release.exists())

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
                LinuxProbeIO(digests, invalid)

    def test_unacknowledged_start_retains_the_fence(self):
        self.io.start_error = True
        with self.assertRaises(ExceptionGroup) as raised:
            self.simulate()
        self.assertIn("probe failed and recovery could not be verified", str(raised.exception))
        self.assertNotIn("release-window", self.io.events)
        self.assertFalse(self.release.exists())
        self.assertIn(b'"state":"closed"', self.witness.read_bytes())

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
