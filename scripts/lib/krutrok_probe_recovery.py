"""Read-only cross-check of one retained Krutrök run while its GPU fence stays closed."""

from contextlib import ExitStack

from .krutrok_probe_supervisor import ProbeRefused
from .krutrok_probe_systemd import verify_stopped_systemd_probe

RECOVERY_OBSERVATION_NS = 16_000_000_000


def observe_closed_probe(io, gate, run_id, *, plan_digest, exchange, deadline_ns):
    """Return a diagnostic observation. No result authorizes a restart or release."""
    run = gate.adopt_closed_run(run_id)
    with io.until(deadline_ns), ExitStack() as processes:
        evidence = verify_stopped_systemd_probe(io, gate, run, plan_digest=plan_digest)
        current = io.protected_state()
        if current.boot_id != run.boot_id:
            raise ProbeRefused("protected services belong to a different boot")
        pinned = []
        for service in current.services:
            fd = io.pin(service.pid)
            processes.callback(io.close, fd)
            pinned.append(fd)
        if io.clock() >= deadline_ns or not all(io.alive(fd) for fd in pinned):
            raise ProbeRefused("protected processes could not be pinned for recovery")

        mutex, oom = exchange(run, evidence.lease_digest)
        if mutex not in ("absent", "matched") or type(oom) is not int or oom != current.host_oom_kills:
            raise ProbeRefused("gateway recovery observation does not match the host OOM sample")
        if (verify_stopped_systemd_probe(io, gate, run, plan_digest=plan_digest) != evidence
                or io.protected_state() != current or not all(io.alive(fd) for fd in pinned)
                or io.clock() >= deadline_ns):
            raise ProbeRefused("recovery evidence changed or expired during observation")
        return {"mutexState": mutex, "protectedContinuity": current == evidence.protected_host}
