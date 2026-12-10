from contextlib import nullcontext
import unittest
from unittest.mock import Mock, patch

from scripts.lib.krutrok_probe_isolation import SYSCALL_PROOF, verify_probe_isolation
from scripts.lib.krutrok_probe_supervisor import ProbeRefused
from scripts.lib.krutrok_probe_systemd import Identity, PreparedProbe, SERVICE


STATUS = b"""Name:\tprobe
Uid:\t61234\t61234\t61234\t61234
Gid:\t61234\t61234\t61234\t61234
Groups:\t109 61234
CapInh:\t0000000000000000
CapPrm:\t0000000000000000
CapEff:\t0000000000000000
CapBnd:\t0000000000000000
CapAmb:\t0000000000000000
NoNewPrivs:\t1
Seccomp:\t2
Seccomp_filters:\t1
"""


class ProbeIsolationTest(unittest.TestCase):
    def setUp(self):
        self.io = Mock()
        self.io.command.return_value = SYSCALL_PROOF
        self.io.alive.return_value = True
        self.io.clock.return_value = 1_000_000_000
        self.io.until.side_effect = lambda deadline: nullcontext()
        self.process = PreparedProbe("2" * 32, 812, 123, Identity(14, 543))
        self.status = self.enterContext(patch("scripts.lib.krutrok_probe_isolation.read_status", return_value=STATUS))
        self.inspect_namespace = self.enterContext(patch("scripts.lib.krutrok_probe_isolation.namespace_identity",
                                                       side_effect=lambda pid, name: (pid, name)))
        self.enterContext(patch("scripts.lib.krutrok_probe_isolation.render_gid", return_value=109))

    def verify(self):
        verify_probe_isolation(self.io, self.process, SERVICE, 4_000_000_000)

    def test_only_the_prepared_process_can_prove_the_syscall_policy(self):
        self.verify()
        argv, = self.io.command.call_args.args
        self.assertIn("_SYSTEMD_UNIT=" + SERVICE, argv)
        self.assertIn("_SYSTEMD_INVOCATION_ID=" + self.process.invocation, argv)
        self.assertIn("_PID=812", argv)
        self.assertIn("_UID=61234", argv)

    def test_rejects_root_mixed_ids_capabilities_and_missing_seccomp(self):
        for before, after in (
            (b"61234\t61234\t61234\t61234", b"0\t0\t0\t0"),
            (b"61234\t61234\t61234\t61234", b"61234\t61234\t0\t61234"),
            (b"Groups:\t109 61234", b"Groups:\t109 61234 11"),
            (b"CapBnd:\t0000000000000000", b"CapBnd:\t0000000000000001"),
            (b"NoNewPrivs:\t1", b"NoNewPrivs:\t0"),
            (b"Seccomp:\t2", b"Seccomp:\t0"),
            (b"Seccomp_filters:\t1", b"Seccomp_filters:\t0"),
            (b"CapEff:\t0000000000000000", b"CapEff:\t0000000000000000\nCapEff:\t0000000000000000"),
        ):
            with self.subTest(field=after), self.assertRaises(ProbeRefused):
                self.status.return_value = STATUS.replace(before, after)
                self.verify()
        self.io.command.assert_not_called()

    def test_shared_namespace_is_refused(self):
        self.inspect_namespace.side_effect = lambda pid, name: (1 if name == "net" else pid, name)
        with self.assertRaisesRegex(ProbeRefused, "namespace"):
            self.verify()
        self.io.command.assert_not_called()

    def test_waits_briefly_for_the_journal_to_arrive(self):
        self.io.command.side_effect = [b"", SYSCALL_PROOF]
        self.verify()
        self.assertEqual(self.io.command.call_count, 2)

    def test_refuses_late_unexpected_or_duplicate_proof(self):
        for output in (b"wrong proof\n", SYSCALL_PROOF * 2):
            with self.subTest(output=output), self.assertRaisesRegex(ProbeRefused, "syscall"):
                self.io.command.return_value = output
                self.verify()
        self.io.command.return_value = SYSCALL_PROOF
        self.io.clock.side_effect = [1_000_000_000, 1_000_000_000, 4_000_000_000]
        with self.assertRaisesRegex(ProbeRefused, "syscall"):
            self.verify()

    def test_missing_proof_expires(self):
        self.io.command.return_value = b""
        self.io.clock.side_effect = [1_000_000_000, 1_000_000_000, 2_000_000_000]
        with self.assertRaisesRegex(ProbeRefused, "syscall"):
            self.verify()

    def test_pidfd_exit_invalidates_proof(self):
        self.io.alive.side_effect = [True, False]
        with self.assertRaisesRegex(ProbeRefused, "exited"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
