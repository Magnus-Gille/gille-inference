"""Verify the journal receipt for the fixed 32 MiB GPU accounting probe."""

from dataclasses import dataclass
import json

from .krutrok_probe_isolation import SYSCALL_PROOF, probe_journal_argv
from .krutrok_probe_supervisor import ProbeRefused, WORK_NS

ALLOCATION_BYTES = 32 * 1024 * 1024
RAM_LIMIT_BYTES = 512 * 1024 * 1024
EXIT_JOURNAL_GRACE_NS = 500_000_000
ROWS = ("beforeDriver", "beforeAllocation", "allocation", "allocated", "afterRelease", "complete")
COUNTER_FIELDS = frozenset(("sample", "ramBytes", "dmemVramBytes", "deviceGttBytes", "oom", "oomKill"))


@dataclass(frozen=True)
class MemorySample:
    ram_bytes: int
    dmem_vram_bytes: int | None
    gtt_bytes: int


@dataclass(frozen=True)
class ProbeMeasurement:
    allocation_bytes: int
    memory_type: int
    heap: int
    before_driver: MemorySample
    before_allocation: MemorySample
    allocated: MemorySample
    after_release: MemorySample


def decode_row(line):
    def object_fields(pairs):
        fields = dict(pairs)
        if len(pairs) != len(fields):
            raise ValueError("duplicate key")
        return fields

    try:
        row = json.loads(line.decode("ascii"), object_pairs_hook=object_fields)
    except (ValueError, RecursionError) as error:
        raise ProbeRefused("invalid journal record from the fixed GPU probe") from error
    if type(row) is not dict:
        raise ProbeRefused("invalid probe record type")
    return row


def uint(value, maximum):
    return type(value) is int and 0 <= value <= maximum


def memory_sample(row, expected_stage):
    if row.keys() != COUNTER_FIELDS or row["sample"] != expected_stage:
        raise ProbeRefused("probe counter stages did not match the fixed allocation lifecycle")
    if any(not uint(row[name], 0) for name in ("oom", "oomKill")):
        raise ProbeRefused("probe reported an OOM event or invalid OOM counters")
    ram, dmem, gtt = row["ramBytes"], row["dmemVramBytes"], row["deviceGttBytes"]
    if (not uint(ram, RAM_LIMIT_BYTES) or not uint(gtt, 2**64 - 1)
            or (dmem is not None and not uint(dmem, 2**64 - 1))):
        raise ProbeRefused("probe memory counters are incomplete or out of bounds")
    return MemorySample(ram, dmem, gtt)


def parse_probe_result(raw):
    if not raw:
        return None
    if len(raw) > 4096 or not raw.startswith(SYSCALL_PROOF) or not raw.endswith(b"\n"):
        raise ProbeRefused("unexpected journal evidence for the fixed GPU probe")
    lines = raw[len(SYSCALL_PROOF):].splitlines()
    if len(lines) > len(ROWS):
        raise ProbeRefused("extra journal records for the fixed GPU probe")
    samples = {}
    allocation = None
    for kind, line in zip(ROWS, lines):
        row = decode_row(line)
        if kind == "allocation":
            if (row.keys() != {"allocationBytes", "memoryType", "heap"}
                    or not uint(row["allocationBytes"], ALLOCATION_BYTES)
                    or row["allocationBytes"] != ALLOCATION_BYTES
                    or not uint(row["memoryType"], 31) or not uint(row["heap"], 15)):
                raise ProbeRefused("probe did not report the approved 32 MiB allocation")
            allocation = row
        elif kind == "complete":
            if row.keys() != {"complete"} or row["complete"] is not True:
                raise ProbeRefused("probe did not confirm successful allocation release")
        else:
            samples[kind] = memory_sample(row, kind)
    if len(lines) < len(ROWS):
        return None
    return ProbeMeasurement(allocation["allocationBytes"], allocation["memoryType"], allocation["heap"],
                            samples["beforeDriver"], samples["beforeAllocation"],
                            samples["allocated"], samples["afterRelease"])


def observe_probe_result(io, process, service, uid, deadline, check_work=lambda: None):
    argv = probe_journal_argv(process, service, uid, len(ROWS) + 2)
    cutoff = min(deadline, io.clock() + WORK_NS)
    exited = False
    while io.clock() < cutoff:
        check_work()
        if not exited and not io.alive(process.pidfd):
            exited = True
            cutoff = min(cutoff, io.clock() + EXIT_JOURNAL_GRACE_NS)
        with io.until(cutoff):
            result = parse_probe_result(io.command(argv))
        if io.clock() >= cutoff:
            break
        if result is not None:
            check_work()
            return result
        io.sleep(0.05)
    raise ProbeRefused("complete probe result did not arrive within its observation budget")
