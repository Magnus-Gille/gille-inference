import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from scripts.lib.accounted_host_io import PinnedDirectory, Refusal, boottime_ns

from scripts.lib.krutrok_probe_launch import (
    ApprovedProbeHost, RUNTIME_FILES, deadline_for, parse_plan, validate_icd, validate_run_mount, verify_mapped_loader,
)
from scripts.lib.krutrok_probe_supervisor import HOST_STAGE, ProbeRefused
from scripts.lib.krutrok_probe_systemd import ARTIFACTS


BOOT = "11111111-2222-4333-8444-555555555555"
VULKAN_LOADER = "/usr/lib/x86_64-linux-gnu/libvulkan.so.1.4.341"
EXPECTED = {
    "version": 1, "bootId": BOOT, "runId": "1" * 32, "sourceRevision": "2" * 40,
    "notAfterEpochMs": 40_000, "notAfterBoottimeNs": 36_000_000_000,
    "artifactDigests": dict.fromkeys(ARTIFACTS, "4" * 64),
    "runtimeDigests": dict.fromkeys(RUNTIME_FILES, "5" * 64),
    "devicePolicyDigest": "6" * 64, "reserveBytes": 1 << 30,
    "protectedUnits": ["home-gateway.service", "llama-swap.service"],
}
MOUNT_TABLE = (b"10 1 0:44 / / rw - ext4 /dev/mapper/root rw\n"
               b"11 10 0:55 / /run ro - tmpfs tmpfs ro\n"
               + f"12 11 0:29 {HOST_STAGE} {HOST_STAGE} ro - tmpfs tmpfs rw\n".encode())


def plan(data=EXPECTED):
    return parse_plan(json.dumps(data).encode("ascii"))


class ProbeLaunchTest(unittest.TestCase):
    def test_strict_approval_binds_both_time_domains_and_requires_stop_reserve(self):
        approval = plan()
        wall, before = 1_000_000_000, 1_000_000_000
        self.assertEqual(deadline_for(approval, 39_000, BOOT, wall, before, before), 36_000_000_000)
        self.assertEqual(deadline_for(approval, 25_000, BOOT, wall + 19, before, 9_000_000_000), 24_999_999_981)
        for requested, boot in ((41_000, BOOT), (11_000, BOOT), (25_000, "another boot")):
            with self.subTest(deadline=requested), self.assertRaises(ProbeRefused):
                deadline_for(approval, requested, boot, wall, before, before)
        with self.assertRaisesRegex(ProbeRefused, "insufficient"):
            deadline_for(approval, 25_000, BOOT, wall, before, 15_000_000_000)

    def test_refuses_duplicate_unknown_or_partial_approval_fields(self):
        with self.assertRaises(ProbeRefused):
            parse_plan(json.dumps(EXPECTED).replace('"version": 1', '"version": 1, "version": 1').encode())
        for invalid in (
            EXPECTED | {"argv": ["/usr/bin/true"]}, EXPECTED | {"version": True},
            EXPECTED | {"runtimeDigests": {}}, EXPECTED | {"notAfterBoottimeNs": 2**64},
            EXPECTED | {"artifactDigests": {}},
        ):
            with self.subTest(plan=invalid), self.assertRaises(ProbeRefused):
                plan(invalid)

    def test_one_run_claim_checks_the_approval_before_exclusive_publication(self):
        directory = Mock()
        approved = plan()
        host = ApprovedProbeHost(directory, approved, "3" * 64, 30_000_000_000)
        host.claim_approved_run()
        directory.read_file.assert_called_once_with("approval.json", maximum=16384, expected_sha256="3" * 64)
        directory.publish_once.assert_called_once_with("used-" + approved.run, ("3" * 64 + "\n").encode(),
                                                       19_000_000_000)
        directory.read_file.side_effect = ProbeRefused("approval changed")
        with self.assertRaises(ProbeRefused):
            host.claim_approved_run()
        self.assertEqual(directory.publish_once.call_count, 1)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux exclusive rename")
    def test_consumed_approval_cannot_be_claimed_again(self):
        import hashlib
        from contextlib import closing

        with tempfile.TemporaryDirectory() as path:
            raw = json.dumps(EXPECTED).encode()
            approval = Path(path) / "approval.json"
            approval.write_bytes(raw)
            approval.chmod(0o600)
            digest = hashlib.sha256(raw).hexdigest()
            with closing(PinnedDirectory(path, owner_uid=os.geteuid())) as directory:
                host = ApprovedProbeHost(directory, plan(), digest, boottime_ns() + 30_000_000_000)
                host.claim_approved_run()
                with self.assertRaises(Refusal):
                    host.claim_approved_run()
                self.assertEqual((Path(path) / f"used-{host.plan.run}").read_text(), digest + "\n")

    def test_diagnostic_recovery_requires_the_original_used_marker_before_observation(self):
        from contextlib import nullcontext
        from scripts.lib import krutrok_probe_launch as launch

        raw = json.dumps(EXPECTED).encode("ascii")
        digest = hashlib.sha256(raw).hexdigest()
        with tempfile.TemporaryDirectory() as path:
            stage = Path(path).resolve()
            approval = stage / "approval.json"
            approval.write_bytes(raw)
            approval.chmod(0o600)
            marker = stage / ("used-" + str(EXPECTED["runId"]))
            gate = Mock(boot_id=BOOT)
            with (patch.object(launch, "require_approved_entry"),
                  patch.object(launch, "boottime_ns", return_value=1_000_000_000),
                  patch.object(launch, "WindowControl"),
                  patch.object(launch, "LinuxProbeIO"),
                  patch.object(launch, "open_host_gate", return_value=nullcontext(gate)),
                  patch.object(launch, "PinnedDirectory",
                               side_effect=lambda _: PinnedDirectory(str(stage), owner_uid=os.geteuid())),
                  patch.object(launch, "observe_closed_probe",
                               return_value={"mutexState": "matched", "protectedContinuity": False}) as observe):
                with self.assertRaises(Refusal):
                    launch.run_approved_recovery_observation(digest)
                marker.write_text("0" * 64 + "\n")
                marker.chmod(0o600)
                with self.assertRaises(Refusal):
                    launch.run_approved_recovery_observation(digest)
                observe.assert_not_called()

                marker.write_text(digest + "\n")
                receipt = launch.run_approved_recovery_observation(digest)
                observe.assert_called_once()
                self.assertEqual(observe.call_args.kwargs["plan_digest"], digest)
                self.assertEqual(receipt["recoveryObservation"],
                                 {"mutexState": "matched", "protectedContinuity": False})
                self.assertEqual(marker.read_text(), digest + "\n")
                gate.require_owned_block.assert_called_once_with()
                gate.finish_after_verified_restoration.assert_not_called()

    def test_orphan_entry_requires_distinct_bound_packet_and_original_used_marker(self):
        from contextlib import nullcontext
        from types import SimpleNamespace
        from scripts.lib import krutrok_probe_launch as launch

        launch_bytes = json.dumps(EXPECTED).encode("ascii")
        operator_bytes = b"fixture owner operator"
        recovery_bytes = b"fixture separate recovery plan"
        launch_digest, operator_digest, recovery_digest = (
            hashlib.sha256(raw).hexdigest() for raw in (launch_bytes, operator_bytes, recovery_bytes)
        )
        with tempfile.TemporaryDirectory() as path:
            stage = Path(path).resolve()
            for name, raw in (("approval.json", launch_bytes), ("operator.json", operator_bytes),
                              ("quarantine-approval.json", recovery_bytes)):
                file = stage / name
                file.write_bytes(raw)
                file.chmod(0o600)
            marker = stage / ("used-" + str(EXPECTED["runId"]))
            approval = SimpleNamespace(boot=BOOT, run=EXPECTED["runId"], operator_digest=operator_digest,
                                       launch_digest=launch_digest, boot_expiry_ns=35_000_000_000,
                                       wall_expiry_ms=39_000, gateway_uid=1234)
            gate = Mock(boot_id=BOOT)
            control = Mock()
            with (patch.object(launch, "require_approved_entry"),
                  patch.object(launch, "boottime_ns", return_value=1_000_000_000),
                  patch.object(launch.time, "time_ns", return_value=1_000_000_000),
                  patch.object(launch, "host_boot", return_value=BOOT),
                  patch.object(launch, "WindowControl", control),
                  patch.object(launch, "LinuxProbeIO"),
                  patch.object(launch, "open_host_gate", return_value=nullcontext(gate)) as opened,
                  patch.object(launch, "PinnedDirectory",
                               side_effect=lambda _: PinnedDirectory(str(stage), owner_uid=os.geteuid())),
                  patch.object(launch, "PinnedRecoveryQueue"),
                  patch.object(launch, "parse_retention_plan", return_value=approval),
                  patch.object(launch, "retain_approved_orphan", return_value="quarantined") as retain):
                for digest in (launch_digest, "0" * 64, recovery_digest):
                    with self.assertRaises((Refusal, ProbeRefused)):
                        launch.run_approved_orphan_retention(operator_digest, launch_digest, digest)
                opened.assert_not_called()
                retain.assert_not_called()

                marker.write_text(launch_digest + "\n")
                marker.chmod(0o600)
                approval.operator_digest = "0" * 64
                with self.assertRaisesRegex(ProbeRefused, "approved operator and probe"):
                    launch.run_approved_orphan_retention(operator_digest, launch_digest, recovery_digest)
                opened.assert_not_called()
                retain.assert_not_called()
                gate.finish_after_verified_restoration.assert_not_called()

    def test_mount_proof_accepts_read_only_stage_and_private_run_only(self):
        validate_run_mount(MOUNT_TABLE)
        for raw in (
            MOUNT_TABLE.replace(b"/run ro", b"/run rw"),
            MOUNT_TABLE.replace(b"ro - tmpfs tmpfs rw\n", b"rw - tmpfs tmpfs rw\n"),
            MOUNT_TABLE + b"13 11 0:33 / /run/extra ro - tmpfs tmpfs rw\n",
            MOUNT_TABLE + MOUNT_TABLE.splitlines(keepends=True)[-1],
        ):
            with self.subTest(raw=raw), self.assertRaises(ProbeRefused):
                validate_run_mount(raw)

    def test_approved_loader_must_be_executable_and_match_mapped_kernel_identity(self):
        identity = (os.makedev(6, 1), 22722, 420, 42)
        raw = f"af90-a000 r-xp 00001000 06:01 22722 {VULKAN_LOADER}\n".encode()
        verify_mapped_loader(raw, VULKAN_LOADER, identity)
        for changed in (b"22723", b"00000"):
            with self.subTest(inode=changed), self.assertRaises(ProbeRefused):
                verify_mapped_loader(raw.replace(b"22722", changed), VULKAN_LOADER, identity)
        with self.assertRaises(ProbeRefused):
            verify_mapped_loader(raw.replace(b"r-xp", b"r--p"), VULKAN_LOADER, identity)

    def test_icd_must_name_the_fixed_driver_with_an_absolute_path(self):
        manifest = (Path(__file__).resolve().parents[1] / "deploy/krutrok-render/probes/radeon-icd.json").read_bytes()
        validate_icd(manifest)
        with self.assertRaisesRegex(ProbeRefused, "absolute driver"):
            validate_icd(manifest.replace(b"/usr/lib/x86_64-linux-gnu/", b""))

    def test_deterministic_launcher_imports_even_in_isolated_mode(self):
        root = Path(__file__).resolve().parents[1]
        builder = root / "scripts/build-krutrok-probe-launcher.py"
        with tempfile.TemporaryDirectory() as directory:
            first = Path(directory) / "one.pyz"
            second = Path(directory) / "two.pyz"
            for output in (first, second):
                subprocess.run([sys.executable, "-I", "-S", "-B", str(builder), str(output)], check=True)
            self.assertEqual(first.read_bytes(), second.read_bytes())
            output = subprocess.run(
                [sys.executable, "-I", "-S", "-B", str(first)],
                cwd=directory, env={}, capture_output=True, timeout=10,
            )
            self.assertEqual(output.returncode, 2)
            self.assertTrue(
                output.stderr.startswith(b"usage: krutrok-probe.pyz APPROVAL_SHA256 WINDOW_DEADLINE_EPOCH_MS"),
                output.stderr,
            )


if __name__ == "__main__":
    unittest.main()
