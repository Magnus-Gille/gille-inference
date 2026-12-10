from contextlib import nullcontext
from dataclasses import replace
from unittest.mock import Mock, patch
import unittest

from scripts.lib.krutrok_probe_host import HostState, ProtectedHostPolicy, ProtectedService
from scripts.lib.krutrok_probe_supervisor import ClosedProbeRun, ProbeRefused
from scripts.lib.krutrok_probe_systemd import Identity, ProbeStartEvidence
from scripts.lib.krutrok_probe_recovery import observe_closed_probe


BOOT = "11111111-2222-4333-8444-555555555555"
RUN = "1" * 32
ACTIVATION = "3" * 32
PLAN = "a" * 64
LEASE = "b" * 64
DEADLINE = 30_000_000_000
POLICY = ProtectedHostPolicy(("home-gateway.service", "llama-swap.service"), 2 << 30)
HOST = HostState(
    BOOT,
    7,
    tuple(
        ProtectedService(unit, "4" * 32, pid, 0, (14, pid), (0, 0, 0))
        for unit, pid in zip(POLICY.units, (813, 814))
    ),
)
DRIFTED_HOST = HostState(BOOT, 8, HOST.services)
EVIDENCE = ProbeStartEvidence(ACTIVATION, Identity(14, 432), HOST, LEASE)
RUN_RECORD = ClosedProbeRun(BOOT, RUN, DEADLINE, None)


class FakeGate:
    def __init__(self):
        self.adopted = []
        self.ready_calls = 0

    def adopt_closed_run(self, run_id):
        self.adopted.append(run_id)
        if run_id != RUN:
            raise ProbeRefused("unexpected recovery run")
        return RUN_RECORD

    def finish_after_verified_restoration(self):
        self.ready_calls += 1
        raise AssertionError("recovery observation must not reopen the witness")


class FakeIO:
    protected_policy = POLICY

    def __init__(self, states=(HOST,), *, alive=True, now=1_000_000_000):
        self.states = list(states)
        self.alive_result = alive
        self.now = now
        self.events = []
        self._state_index = 0

    def protected_state(self):
        self.events.append("protected-state")
        state = self.states[min(self._state_index, len(self.states) - 1)]
        self._state_index += 1
        return state

    def pin(self, pid):
        self.events.append(("pin", pid))
        return pid + 1000

    def alive(self, fd):
        self.events.append(("alive", fd))
        return self.alive_result

    def close(self, fd):
        self.events.append(("close", fd))

    def clock(self):
        return self.now

    def until(self, deadline):
        return nullcontext()


class ObserveClosedProbeTest(unittest.TestCase):
    def run_observation(self, io, *, exchange=None, evidence=EVIDENCE, deadline=DEADLINE):
        gate = FakeGate()
        events = []

        def verify(verify_io, verify_gate, run, *, plan_digest):
            events.append("verify")
            self.assertIs(verify_io, io)
            self.assertIs(verify_gate, gate)
            self.assertEqual(run, RUN_RECORD)
            self.assertEqual(plan_digest, PLAN)
            return evidence

        if exchange is None:
            def exchange(run, lease_digest):
                self.assertEqual(run, RUN_RECORD)
                self.assertEqual(lease_digest, LEASE)
                return "matched", HOST.host_oom_kills

        def exchange_and_record(run, lease_digest):
            events.append("exchange")
            return exchange(run, lease_digest)

        with patch("scripts.lib.krutrok_probe_recovery.verify_stopped_systemd_probe", side_effect=verify) as stopped:
            result = observe_closed_probe(
                io, gate, RUN, plan_digest=PLAN, exchange=exchange_and_record, deadline_ns=deadline,
            )
        return result, gate, events, stopped

    def test_matched_observation_binds_digest_and_keeps_witness_closed(self):
        io = FakeIO()
        result, gate, events, stopped = self.run_observation(io)

        self.assertEqual(result, {"mutexState": "matched", "protectedContinuity": True})
        self.assertEqual(gate.adopted, [RUN])
        self.assertEqual(events, ["verify", "exchange", "verify"])
        self.assertEqual(stopped.call_count, 2)
        self.assertEqual(gate.ready_calls, 0)
        self.assertNotIn("kill", " ".join(map(str, io.events)))

    def test_absent_mutex_is_reported_without_opening_readiness(self):
        io = FakeIO()
        result, gate, events, _ = self.run_observation(
            io,
            exchange=lambda run, digest: ("absent", HOST.host_oom_kills),
        )

        self.assertEqual(result, {"mutexState": "absent", "protectedContinuity": True})
        self.assertEqual(events, ["verify", "exchange", "verify"])
        self.assertEqual(gate.ready_calls, 0)

    def test_original_protected_host_mismatch_is_a_negative_diagnostic(self):
        result, gate, _, _ = self.run_observation(
            FakeIO(states=(DRIFTED_HOST,)),
            exchange=lambda run, digest: ("matched", DRIFTED_HOST.host_oom_kills),
        )

        self.assertEqual(result, {"mutexState": "matched", "protectedContinuity": False})
        self.assertEqual(gate.ready_calls, 0)

    def test_stable_restarted_gateway_is_a_negative_diagnostic_at_the_same_oom_count(self):
        gateway, llama = HOST.services
        restarted = replace(HOST, services=(replace(gateway, invocation="8" * 32, pid=912), llama))
        result, gate, _, _ = self.run_observation(FakeIO(states=(restarted,)))
        self.assertEqual(result, {"mutexState": "matched", "protectedContinuity": False})
        self.assertEqual(gate.ready_calls, 0)

    def test_protected_restart_or_dead_pidfd_does_not_claim_continuity(self):
        with self.assertRaisesRegex(ProbeRefused, "could not be pinned"):
            self.run_observation(FakeIO(alive=False))

    def test_failed_gateway_ack_is_fail_closed(self):
        def failed_ack(run, digest):
            raise ProbeRefused("gateway acknowledgement failed")

        with self.assertRaisesRegex(ProbeRefused, "gateway acknowledgement failed"):
            self.run_observation(FakeIO(), exchange=failed_ack)

    def test_gateway_oom_mismatch_is_fail_closed(self):
        with self.assertRaises(ProbeRefused):
            self.run_observation(
                FakeIO(),
                exchange=lambda run, digest: ("matched", HOST.host_oom_kills + 1),
            )

    def test_change_between_current_host_samples_is_fail_closed(self):
        with self.assertRaises(ProbeRefused):
            self.run_observation(FakeIO(states=(HOST, DRIFTED_HOST)))

    def test_expired_proof_is_fail_closed(self):
        with self.assertRaises(ProbeRefused):
            self.run_observation(FakeIO(now=DEADLINE + 1))


if __name__ == "__main__":
    unittest.main()
