from contextlib import nullcontext
import json
import unittest
from unittest.mock import Mock

from scripts.lib.krutrok_probe_isolation import SYSCALL_PROOF
from scripts.lib.krutrok_probe_result import observe_probe_result, parse_probe_result
from scripts.lib.krutrok_probe_supervisor import ProbeRefused
from scripts.lib.krutrok_probe_systemd import Identity, PreparedProbe, SERVICE


ALLOCATED = 32 * 1024 * 1024
ALLOCATION = {"allocationBytes": ALLOCATED, "memoryType": 4, "heap": 2}


def sample(stage, *, ram=18, dmem=None, gtt=31, oom=0, oom_kill=0):
    return {"sample": stage, "ramBytes": ram, "dmemVramBytes": dmem,
            "deviceGttBytes": gtt, "oom": oom, "oomKill": oom_kill}


def receipt(*rows):
    return SYSCALL_PROOF + b"".join(json.dumps(row).encode("ascii") + b"\n" for row in rows)


ROWS = (sample("beforeDriver"), sample("beforeAllocation"), ALLOCATION,
        sample("allocated", ram=ALLOCATED, gtt=ALLOCATED + 31), sample("afterRelease"), {"complete": True})


class ProbeResultTest(unittest.TestCase):
    def test_exact_result_keeps_raw_bounded_samples_and_nullable_dmem(self):
        result = parse_probe_result(receipt(*ROWS))
        self.assertEqual(result.allocation_bytes, ALLOCATED)
        self.assertEqual(result.allocated.gtt_bytes, ALLOCATED + 31)
        self.assertIsNone(result.allocated.dmem_vram_bytes)
        self.assertEqual(result.after_release.ram_bytes, 18)
        self.assertEqual(result.memory_type, 4)
        self.assertEqual(result.heap, 2)

    def test_incomplete_stream_has_no_result(self):
        self.assertIsNone(parse_probe_result(b""))
        for count in range(len(ROWS)):
            self.assertIsNone(parse_probe_result(receipt(*ROWS[:count])))

    def test_refuses_wrong_order_duplicate_fields_and_extra_records(self):
        invalid = (
            receipt(ROWS[1], ROWS[0], *ROWS[2:]),
            receipt(*ROWS) + b"unrelated\n",
            receipt(*ROWS).replace(b'"oom": 0', b'"oom": 0, "oom": 0', 1),
            receipt(*ROWS).rstrip(b"\n"),
            receipt(*ROWS).replace(b'"allocationBytes": 33554432', b'"allocationBytes": 33554433'),
            receipt(*ROWS).replace(b'"memoryType": 4', b'"memoryType": true'),
            receipt(*ROWS).replace(b'"complete": true', b'"complete": 1'),
        )
        for raw in invalid:
            with self.subTest(raw=raw[:90]), self.assertRaises(ProbeRefused):
                parse_probe_result(raw)

    def test_refuses_any_oom_unavailable_gtt_or_ram_exceeding_limit(self):
        for changed in (
            sample("allocated", oom=1), sample("allocated", oom_kill=1),
            sample("allocated", gtt=None), sample("allocated", gtt=-1),
            sample("allocated", ram=(512 << 20) + 1), sample("allocated", dmem=-1),
        ):
            with self.subTest(sample=changed), self.assertRaises(ProbeRefused):
                parse_probe_result(receipt(*ROWS[:3], changed, *ROWS[4:]))

    def test_result_observation_matches_the_prepared_process_and_current_boot(self):
        io = Mock()
        io.until.side_effect = lambda _: nullcontext()
        io.clock.return_value = 1_000_000_000
        io.alive.return_value = True
        io.command.side_effect = [receipt(*ROWS[:3]), receipt(*ROWS)]
        process = PreparedProbe("2" * 32, 812, 123, Identity(14, 543))
        result = observe_probe_result(io, process, SERVICE, "61123", 8_000_000_000)
        self.assertEqual(result.allocation_bytes, ALLOCATED)
        self.assertEqual(io.command.call_count, 2)
        argv, = io.command.call_args.args
        for selector in ("-b", "_TRANSPORT=stdout", f"_SYSTEMD_UNIT={SERVICE}",
                         f"_SYSTEMD_INVOCATION_ID={process.invocation}", "_PID=812", "_UID=61123"):
            self.assertIn(selector, argv)

    def test_incomplete_evidence_after_exit_expires_before_stop_reserve(self):
        io = Mock()
        io.until.side_effect = lambda _: nullcontext()
        io.clock.side_effect = [1_000_000_000, 1_000_000_000, 1_000_000_000, 1_500_000_000]
        io.alive.return_value = False
        io.command.return_value = receipt(*ROWS[:3])
        process = PreparedProbe("2" * 32, 812, 123, Identity(14, 543))
        with self.assertRaisesRegex(ProbeRefused, "complete probe result"):
            observe_probe_result(io, process, SERVICE, "61123", 8_000_000_000)
        self.assertEqual(io.command.call_count, 1)


if __name__ == "__main__":
    unittest.main()
