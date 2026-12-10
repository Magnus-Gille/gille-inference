"""Private pipe peer for the trusted Krutrök host supervisor.

The caller supplies inherited control descriptors and trusted host measurements. No
operator credential or window token enters this module or its probe subprocess.
"""
from __future__ import annotations

from contextlib import contextmanager
import os
import re
import select
import socket
import stat
from typing import Protocol

from .accounted_host_io import boottime_ns
from .krutrok_probe_supervisor import ProbeRefused
from .krutrok_probe_systemd import PreparedProbe, run_systemd_probe
from .krutrok_probe_host import ProtectedHostPolicy

LEASE_DIGEST_REPLY = re.compile(rb"([a-f0-9]{64})\n")


class WindowControl:
    def __init__(self, replies, requests, deadline_ns, *, clock=boottime_ns):
        ack, req = os.fstat(replies), os.fstat(requests)
        for fd, metadata in ((replies, ack), (requests, req)):
            if stat.S_ISSOCK(metadata.st_mode):
                with socket.socket(fileno=os.dup(fd)) as port:
                    if (port.family != socket.AF_UNIX or port.type != socket.SOCK_STREAM
                            or port.getsockname() or port.getpeername()):
                        raise ProbeRefused("probe control socket is not an anonymous local pair")
            elif not stat.S_ISFIFO(metadata.st_mode):
                raise ProbeRefused("probe control descriptors must be inherited pipes")
        if replies == requests or (ack.st_dev, ack.st_ino) == (req.st_dev, req.st_ino):
            raise ProbeRefused("probe control descriptors must be distinct")
        for fd in (replies, requests):
            os.set_inheritable(fd, False)
            os.set_blocking(fd, False)
        self.replies, self.requests, self.deadline_ns = replies, requests, deadline_ns
        self.clock = clock
        self.broken = False

    def _wait(self, fd, event):
        remaining = self.deadline_ns - self.clock()
        if remaining <= 0:
            raise ProbeRefused("probe window control deadline expired")
        poll = select.poll()
        poll.register(fd, event)
        ready = poll.poll(min(11_000, (remaining + 999_999) // 1_000_000))
        if not ready or not ready[0][1] & event or self.clock() >= self.deadline_ns:
            raise ProbeRefused("probe window control pipe is unavailable")

    def _reject_queued_reply(self):
        try:
            trailing = os.read(self.replies, 1)
        except BlockingIOError:
            return
        if trailing:
            raise ProbeRefused("unsolicited probe window control acknowledgement")

    def _read_reply(self, bound):
        response = bytearray()
        while b"\n" not in response and len(response) < bound:
            self._wait(self.replies, select.POLLIN)
            data = os.read(self.replies, bound - len(response))
            if not data:
                raise ProbeRefused("probe window control peer disconnected")
            response.extend(data)
        return response

    def observe_recovery(self, run, lease_digest, *, lease_root_digest=None):
        if self.broken:
            raise ProbeRefused("probe recovery control cannot be reused")
        self.broken = True
        nonce = os.urandom(8).hex()
        action = "observe-recovery" if lease_root_digest is None else "observe-quarantine"
        frame = f"{action} {nonce} {run.boot_id} {run.run_id} {run.deadline_ns} {lease_digest}".encode("ascii")
        if lease_root_digest is not None:
            if re.fullmatch(r"[0-9a-f]{64}", lease_root_digest) is None:
                raise ProbeRefused("invalid approved lease root digest")
            frame += b" " + lease_root_digest.encode("ascii")
        try:
            self._wait(self.requests, select.POLLOUT)
            self._reject_queued_reply()
            if os.write(self.requests, frame + b"\n") != len(frame) + 1:
                raise ProbeRefused("recovery request was truncated")
        finally:
            os.close(self.requests)  # Only one request is permitted. The peer must observe EOF.

        response = self._read_reply(len(frame) + 28)
        self._reject_queued_reply()
        proof = (re.fullmatch(rb" (absent|matched) (0|[1-9][0-9]{0,15})\n", response[len(frame):])
                 if response.startswith(frame) else None)
        if proof is None or self.clock() >= self.deadline_ns or int(proof[2]) >= 2**53:
            raise ProbeRefused("gateway recovery reply was not bound to the request")
        return proof[1].decode("ascii"), int(proof[2])

    def exchange(self, operation):
        if self.broken or operation not in (b"verify-prepare", b"verify-release", b"retire"):
            raise ProbeRefused("probe window control cannot be reused")
        try:
            self._wait(self.requests, select.POLLOUT)
            self._reject_queued_reply()
            frame = operation + b" " + os.urandom(8).hex().encode("ascii")
            if os.write(self.requests, frame + b"\n") != len(frame) + 1:
                raise ProbeRefused("probe window control request was truncated")
            prepare = operation == b"verify-prepare"
            refused_reply = frame + b" refused\n"
            prepare_prefix = frame + b" ok "
            # Read at most one byte past the largest valid response so a
            # second frame in the same read cannot be ignored.
            bound = (len(prepare_prefix) + 65 if prepare else len(refused_reply)) + 1
            response = self._read_reply(bound)
            proof = (LEASE_DIGEST_REPLY.fullmatch(response[len(prepare_prefix):])
                     if prepare and response.startswith(prepare_prefix) else None)
            accepted = proof is not None if prepare else response == frame + b" ok\n"
            refused = response == refused_reply
            self._reject_queued_reply()
            if self.clock() >= self.deadline_ns or not (accepted or refused):
                raise ProbeRefused("probe window control acknowledgement was not bound to the request")
        except (OSError, ProbeRefused) as error:
            self.broken = True
            raise ProbeRefused("probe window control response could not be verified") from error
        if refused:
            raise ProbeRefused("gateway did not verify the owned probe window")
        return proof[1].decode("ascii") if proof else None


class ProtectedHostEvidence(Protocol):
    def require_work_authorized(self) -> None: ...
    def verify_host_preflight(self) -> None: ...
    def claim_approved_run(self) -> None: ...
    def verify_effective_isolation(self, process: PreparedProbe) -> None: ...
    def verify_restoration(self) -> None: ...


class GatewayBoundProbeHost:
    def __init__(self, control: WindowControl, host: ProtectedHostEvidence):
        self.control, self.host = control, host
        self.restored = False
        self.lease_digest = None

    def verify_window_without_claim(self):
        self.host.verify_host_preflight()
        self.lease_digest = self.control.exchange(b"verify-prepare")

    def verify_window_and_host(self):
        self.require_work_authorized()
        self.verify_window_without_claim()
        self.host.claim_approved_run()

    def verified_lease_digest(self) -> str:
        if self.lease_digest is None:
            raise ProbeRefused("the owned probe lease recovery identity is missing")
        return self.lease_digest

    def require_work_authorized(self):
        self.host.require_work_authorized()

    def verify_effective_isolation(self, process):
        self.host.verify_effective_isolation(process)

    def verify_owned_window(self):
        self.control.exchange(b"verify-release")

    def verify_restoration(self):
        self.host.verify_restoration()
        self.restored = True

    def release_window_and_verify(self):
        if not self.restored:
            raise ProbeRefused("protected host restoration was not established")
        self.control.exchange(b"retire")
        self.restored = False


@contextmanager
def inherited_control(deadline_ns):
    replies, requests = 3, 4
    control = WindowControl(replies, requests, deadline_ns)
    try:
        yield control
    finally:
        os.close(replies)
        os.close(requests)


def run_gateway_bound_probe(host: ProtectedHostEvidence, gate, *, digests, device_policy_sha256, plan_digest,
                            protected_policy: ProtectedHostPolicy, run_id, deadline_ns):
    """Compose the private window channel with the fixed systemd adapter and durable gate."""
    with inherited_control(deadline_ns) as control:
        return run_systemd_probe(GatewayBoundProbeHost(control, host), gate, digests=digests,
                                 device_policy_sha256=device_policy_sha256, plan_digest=plan_digest,
                                 protected_policy=protected_policy,
                                 run_id=run_id, deadline_ns=deadline_ns)
