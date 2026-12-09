import os
import tempfile
import unittest
from unittest.mock import Mock

from scripts.lib.krutrok_probe_supervisor import ProbeRefused
from scripts.lib.krutrok_probe_window import GatewayBoundProbeHost, WindowControl


class WindowControlTest(unittest.TestCase):
    def setUp(self):
        self.reply_in, self.reply_out = os.pipe()
        self.request_in, self.request_out = os.pipe()
        for fd in (self.reply_in, self.reply_out, self.request_in, self.request_out):
            self.addCleanup(os.close, fd)
        os.set_inheritable(self.reply_in, True)
        os.set_inheritable(self.request_out, True)
        self.control = WindowControl(self.reply_in, self.request_out, 20_000_000_000, clock=lambda: 0)

    def test_control_marks_descriptors_noninheritable_and_checks_bound_reply(self):
        os.write(self.reply_out, b"verify-prepare ok\n")
        self.control.exchange(b"verify-prepare")
        self.assertEqual(os.read(self.request_in, 32), b"verify-prepare\n")
        self.assertFalse(os.get_inheritable(self.reply_in))
        self.assertFalse(os.get_inheritable(self.request_out))

    def test_stale_verification_never_acknowledges_retirement(self):
        os.write(self.reply_out, b"verify-release ok\n")
        with self.assertRaisesRegex(ProbeRefused, "could not be verified"):
            self.control.exchange(b"retire")
        with self.assertRaisesRegex(ProbeRefused, "cannot be reused"):
            self.control.exchange(b"retire")

    def test_a_bound_refusal_can_be_followed_by_safe_retirement(self):
        os.write(self.reply_out, b"verify-release refused\n")
        with self.assertRaisesRegex(ProbeRefused, "gateway did not verify"):
            self.control.exchange(b"verify-release")
        os.write(self.reply_out, b"retire ok\n")
        self.control.exchange(b"retire")

    def test_requires_distinct_pipe_descriptors(self):
        with tempfile.TemporaryFile() as nonpipe:
            with self.assertRaisesRegex(ProbeRefused, "inherited pipes"):
                WindowControl(nonpipe.fileno(), self.request_out, 1)
        duplicate = os.dup(self.reply_in)
        self.addCleanup(os.close, duplicate)
        with self.assertRaisesRegex(ProbeRefused, "distinct"):
            WindowControl(self.reply_in, duplicate, 1)

    def test_host_does_not_authorize_retirement_before_restoration(self):
        host = GatewayBoundProbeHost(self.control, object())
        with self.assertRaisesRegex(ProbeRefused, "restoration was not established"):
            host.release_window_and_verify()

    def test_approval_is_claimed_after_gateway_preflight_acknowledgement(self):
        control, local_host = Mock(), Mock()
        events = []
        local_host.verify_host_preflight.side_effect = lambda: events.append("host")
        control.exchange.side_effect = lambda command: events.append(command)
        local_host.claim_approved_run.side_effect = lambda: events.append("claim")
        GatewayBoundProbeHost(control, local_host).verify_window_and_host()
        self.assertEqual(events, ["host", b"verify-prepare", "claim"])

    def test_gateway_refusal_does_not_consume_the_single_run_approval(self):
        control, local_host = Mock(), Mock()
        control.exchange.side_effect = ProbeRefused("refused")
        with self.assertRaisesRegex(ProbeRefused, "refused"):
            GatewayBoundProbeHost(control, local_host).verify_window_and_host()
        local_host.claim_approved_run.assert_not_called()
