import os
import re
import tempfile
from threading import Thread
import unittest
from unittest.mock import Mock

from scripts.lib.krutrok_probe_supervisor import ClosedProbeRun, ProbeRefused
from scripts.lib.krutrok_probe_window import GatewayBoundProbeHost, WindowControl

LEASE_DIGEST = "b" * 64


class WindowControlTest(unittest.TestCase):
    def setUp(self):
        self.reply_in, self.reply_out = os.pipe()
        self.request_in, self.request_out = os.pipe()
        for fd in (self.reply_in, self.reply_out, self.request_in, self.request_out):
            self.addCleanup(os.close, fd)
        os.set_inheritable(self.reply_in, True)
        os.set_inheritable(self.request_out, True)
        self.control = WindowControl(self.reply_in, self.request_out, 20_000_000_000, clock=lambda: 0)

    def _serve(self, *replies):
        seen = []

        def worker():
            for reply in replies:
                request = bytearray()
                while b"\n" not in request:
                    data = os.read(self.request_in, 128)
                    if not data:
                        return
                    request.extend(data)
                request = bytes(request[:request.index(b"\n")])
                seen.append(request)
                os.write(self.reply_out, reply(request))

        thread = Thread(target=worker, daemon=True)
        thread.start()
        return thread, seen

    def _finish_server(self, thread):
        thread.join(1)
        self.assertFalse(thread.is_alive())

    def test_control_marks_descriptors_noninheritable_and_checks_bound_reply(self):
        server, seen = self._serve(
            lambda request: request + f" ok {LEASE_DIGEST}\n".encode(),
        )
        self.assertEqual(self.control.exchange(b"verify-prepare"), LEASE_DIGEST)
        self._finish_server(server)
        self.assertEqual(len(seen), 1)
        self.assertRegex(seen[0], rb"^verify-prepare [a-f0-9]{16}$")
        self.assertFalse(os.get_inheritable(self.reply_in))
        self.assertFalse(os.get_inheritable(self.request_out))

    def test_prepare_rejects_missing_or_malformed_lease_digest(self):
        server, seen = self._serve(lambda request: request + b" ok\n")
        with self.assertRaisesRegex(ProbeRefused, "could not be verified"):
            self.control.exchange(b"verify-prepare")
        self._finish_server(server)
        self.assertEqual(len(seen), 1)

    def test_stale_verification_never_acknowledges_retirement(self):
        os.write(self.reply_out, b"verify-release ok\n")
        with self.assertRaisesRegex(ProbeRefused, "could not be verified"):
            self.control.exchange(b"retire")
        with self.assertRaisesRegex(ProbeRefused, "cannot be reused"):
            self.control.exchange(b"retire")

    def test_a_bound_refusal_can_be_followed_by_safe_retirement(self):
        server, seen = self._serve(
            lambda request: request + b" refused\n",
            lambda request: request + b" ok\n",
        )
        with self.assertRaisesRegex(ProbeRefused, "gateway did not verify"):
            self.control.exchange(b"verify-release")
        self.control.exchange(b"retire")
        self._finish_server(server)
        self.assertEqual(seen[0].split()[0], b"verify-release")
        self.assertEqual(seen[1].split()[0], b"retire")

    def test_coalesced_prepare_and_release_ack_is_rejected(self):
        def coalesced(request):
            return request + f" ok {LEASE_DIGEST}\nverify-release deadbeefdeadbeef ok\n".encode()

        server, seen = self._serve(coalesced)
        with self.assertRaisesRegex(ProbeRefused, "could not be verified"):
            self.control.exchange(b"verify-prepare")
        self._finish_server(server)
        self.assertEqual(len(seen), 1)

    def test_mismatched_nonce_is_rejected(self):
        def wrong_nonce(request):
            operation, nonce = request.split()
            replacement = b"0" * 16 if nonce != b"0" * 16 else b"1" * 16
            return operation + b" " + replacement + f" ok {LEASE_DIGEST}\n".encode()

        server, seen = self._serve(wrong_nonce)
        with self.assertRaisesRegex(ProbeRefused, "could not be verified"):
            self.control.exchange(b"verify-prepare")
        self._finish_server(server)
        self.assertRegex(seen[0], rb"^verify-prepare [a-f0-9]{16}$")

    def test_recovery_reply_is_bound_to_the_fresh_pipe_frame(self):
        run = ClosedProbeRun("11111111-2222-4333-8444-555555555555", "a" * 32, 18_000_000_001, None)
        control = WindowControl(self.reply_in, os.dup(self.request_out), 20_000_000_000, clock=lambda: 0)
        server, seen = self._serve(lambda request: request + b" matched 7\n")
        self.assertEqual(control.observe_recovery(run, LEASE_DIGEST), ("matched", 7))
        self._finish_server(server)
        self.assertEqual(seen[0].split()[2:], [run.boot_id.encode(), run.run_id.encode(),
                                                b"18000000001", LEASE_DIGEST.encode()])

    def test_wrong_recovery_nonce_does_not_acknowledge_observation(self):
        run = ClosedProbeRun("11111111-2222-4333-8444-555555555555", "a" * 32, 18_000_000_001, None)
        control = WindowControl(self.reply_in, os.dup(self.request_out), 20_000_000_000, clock=lambda: 0)

        def reply(request):
            parts = request.split()
            parts[1] = b"0" * 16 if parts[1] != b"0" * 16 else b"1" * 16
            return b" ".join(parts) + b" absent 7\n"

        server, _ = self._serve(reply)
        with self.assertRaisesRegex(ProbeRefused, "was not bound"):
            control.observe_recovery(run, LEASE_DIGEST)
        self._finish_server(server)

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
        def exchange(command):
            events.append(command)
            return LEASE_DIGEST if command == b"verify-prepare" else None

        control.exchange.side_effect = exchange
        local_host.claim_approved_run.side_effect = lambda: events.append("claim")
        host = GatewayBoundProbeHost(control, local_host)
        host.verify_window_and_host()
        self.assertEqual(events, ["host", b"verify-prepare", "claim"])
        self.assertEqual(host.verified_lease_digest(), LEASE_DIGEST)

    def test_no_start_window_verifies_the_lease_without_consuming_approval(self):
        control, local_host = Mock(), Mock()
        control.exchange.return_value = LEASE_DIGEST
        host = GatewayBoundProbeHost(control, local_host)
        host.verify_window_without_claim()
        local_host.verify_host_preflight.assert_called_once_with()
        local_host.claim_approved_run.assert_not_called()
        control.exchange.assert_called_once_with(b"verify-prepare")
        self.assertEqual(host.verified_lease_digest(), LEASE_DIGEST)

    def test_gateway_refusal_does_not_consume_the_single_run_approval(self):
        control, local_host = Mock(), Mock()
        control.exchange.side_effect = ProbeRefused("refused")
        with self.assertRaisesRegex(ProbeRefused, "refused"):
            GatewayBoundProbeHost(control, local_host).verify_window_and_host()
        local_host.claim_approved_run.assert_not_called()
