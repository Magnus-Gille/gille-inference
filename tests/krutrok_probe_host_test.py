import unittest
from unittest.mock import Mock, patch

from scripts.lib.krutrok_probe_host import (
    ProtectedHostPolicy, ProtectedService, read_host_state, parse_service, read_counters,
)
from scripts.lib.krutrok_probe_supervisor import ProbeRefused


UNITS = ("home-gateway.service", "llama-swap.service")
POLICY = ProtectedHostPolicy(UNITS, 2 << 30)
BOOT = "11111111-2222-4333-8444-555555555555"
OOM = b"pgfault 9900\noom_kill 4\n"
MEMORY = b"MemTotal: 64256504 kB\nMemAvailable: 11100000 kB\n"
EVENTS = b"max 0\noom 2\noom_kill 1\noom_group_kill 0\n"


def service_status(unit=UNITS[0], overrides=None):
    row = {
        "Id": unit, "LoadState": "loaded", "ActiveState": "active", "SubState": "running",
        "InvocationID": "4" * 32, "MainPID": "892", "NRestarts": "2",
        "ControlGroup": f"/system.slice/{unit}", "Result": "success",
    }
    return "".join(f"{key}={value}\n" for key, value in (row | (overrides or {})).items()).encode("ascii")


class ProtectedHostTest(unittest.TestCase):
    def setUp(self):
        self.proc = self.enterContext(patch("scripts.lib.krutrok_probe_host.read_counter_file",
                                          side_effect=lambda path, **_: {
                                              "/proc/vmstat": OOM, "/proc/meminfo": MEMORY,
                                          }[path]))
        self.boot = self.enterContext(patch("scripts.lib.krutrok_probe_host.read_kernel_file", return_value=BOOT))
        self.service = self.enterContext(patch("scripts.lib.krutrok_probe_host.read_service",
                                             side_effect=lambda command, name: ProtectedService(
                                                 name, "4" * 32, 892, 2, (2, 431), (2, 1, 0))))

    def test_reads_fixed_units_and_counters(self):
        command = Mock()
        state = read_host_state(command, POLICY)
        self.assertEqual(state.boot_id, BOOT)
        self.assertEqual(state.host_oom_kills, 4)
        self.assertEqual(tuple(service.unit for service in state.services), UNITS)
        self.assertEqual(self.service.call_count, 2)

    def test_oom_or_boot_change_during_read_is_not_a_valid_snapshot(self):
        self.boot.side_effect = [BOOT, "00000000-0000-0000-0000-000000000000"]
        with self.assertRaisesRegex(ProbeRefused, "boot or OOM"):
            read_host_state(Mock(), POLICY)
        self.boot.side_effect = None
        self.proc.side_effect = [OOM, MEMORY, OOM.replace(b" 4\n", b" 5\n")]
        with self.assertRaisesRegex(ProbeRefused, "boot or OOM"):
            read_host_state(Mock(), POLICY)

    def test_refuses_missing_or_insufficient_memory_headroom(self):
        for memory in (b"MemTotal: 90000 kB\n", b"MemAvailable: 2 kB\n"):
            self.proc.side_effect = [OOM, memory]
            with self.subTest(memory=memory), self.assertRaises(ProbeRefused):
                read_host_state(Mock(), POLICY)
            self.service.assert_not_called()

    def test_approved_inventory_must_include_both_core_services(self):
        for units in (UNITS[:1], UNITS + (UNITS[0],), UNITS + ("--help.service",)):
            with self.subTest(units=units), self.assertRaises(ProbeRefused):
                ProtectedHostPolicy(units, 0)


class ProtectedServiceTest(unittest.TestCase):
    def test_parse_service_requires_active_exact_identity(self):
        status = parse_service(service_status(), UNITS[0])
        self.assertEqual((status.invocation, status.pid, status.restarts), ("4" * 32, 892, 2))
        for overrides in ({"ActiveState": "failed"}, {"InvocationID": ""}, {"MainPID": "0"},
                          {"NRestarts": "-1"}, {"ControlGroup": "/system.slice/different.service"}):
            with self.subTest(overrides=overrides), self.assertRaises(ProbeRefused):
                parse_service(service_status(overrides=overrides), UNITS[0])

    def test_counters_refuse_duplicate_missing_and_invalid_oom_values(self):
        names = ("oom", "oom_kill", "oom_group_kill")
        self.assertEqual(read_counters(EVENTS, names), (2, 1, 0))
        for raw in (EVENTS + b"oom 1\n", EVENTS.replace(b"oom_kill 1", b"oom_kill -1"), b"oom 0\n"):
            with self.subTest(raw=raw), self.assertRaises(ProbeRefused):
                read_counters(raw, names)


if __name__ == "__main__":
    unittest.main()
