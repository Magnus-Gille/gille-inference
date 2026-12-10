"""Check run-specific Linux process evidence before releasing the fixed GPU probe."""

import os
import re
import stat

from .krutrok_probe_supervisor import ProbeRefused

JOURNALCTL = "/usr/bin/journalctl"
SYSCALL_PROOF = b"Krutrok probe syscall policy confirmed\n"
CAPABILITIES = ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")
STATUS_FIELDS = frozenset(("Uid", "Gid", "Groups", "NoNewPrivs", "Seccomp", "Seccomp_filters", *CAPABILITIES))


def read_status(pid):
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC | os.O_NOFOLLOW
    with os.fdopen(os.open(f"/proc/{pid}/status", flags), "rb") as stream:
        props = os.fstat(stream.fileno())
        if not stat.S_ISREG(props.st_mode) or props.st_mode & 0o022:
            raise ProbeRefused("unexpected prepared probe status file")
        raw = stream.read(16385)
        if len(raw) > 16384:
            raise ProbeRefused("prepared probe status exceeds its read bound")
        return raw


def render_gid():
    # Match the local service account configuration without invoking NSS remotely.
    with open("/etc/group", "rb") as source:
        data = source.read(65537)
    if len(data) > 65536:
        raise ProbeRefused("local group database exceeds its read bound")
    matches = [line.split(b":") for line in data.splitlines() if line.startswith(b"render:")]
    if len(matches) != 1 or len(matches[0]) != 4 or re.fullmatch(rb"[1-9][0-9]{0,8}", matches[0][2]) is None:
        raise ProbeRefused("expected one non-root local render group")
    return int(matches[0][2])


def namespace_identity(pid, name):
    props = os.stat(f"/proc/{pid}/ns/{name}")
    return props.st_dev, props.st_ino


def verify_process_status(raw, expected_render_gid):
    fields = {}
    for line in raw.decode("ascii").splitlines():
        name, _, value = line.partition(":")
        if name in STATUS_FIELDS:
            if name in fields:
                raise ProbeRefused("repeated prepared probe status field")
            fields[name] = value.split()
    if fields.keys() != STATUS_FIELDS:
        raise ProbeRefused("incomplete prepared probe status")

    for name in ("Uid", "Gid"):
        ids = fields[name]
        if len(ids) != 4 or len(set(ids)) != 1 or re.fullmatch(r"[1-9][0-9]{0,8}", ids[0]) is None:
            raise ProbeRefused("prepared probe does not have a single non-root user and group")
    primary = fields["Gid"][0]
    allowed_groups = {primary, str(expected_render_gid)}
    if str(expected_render_gid) not in set(fields["Groups"]) | {primary} or not set(fields["Groups"]) <= allowed_groups:
        raise ProbeRefused("prepared probe groups do not match the render service")
    if any(fields[name] != ["0000000000000000"] for name in CAPABILITIES):
        raise ProbeRefused("prepared probe retains a Linux capability")
    filters = fields["Seccomp_filters"]
    if (fields["NoNewPrivs"] != ["1"] or fields["Seccomp"] != ["2"]
            or len(filters) != 1 or re.fullmatch(r"[1-9][0-9]{0,8}", filters[0]) is None):
        raise ProbeRefused("prepared probe lacks the effective no-new-privileges or seccomp policy")
    return fields["Uid"][0]


def probe_journal_argv(process, service, uid, lines):
    return [JOURNALCTL, "-b", "--no-pager", "--quiet", "-o", "cat", "-n", str(lines),
            "_TRANSPORT=stdout", f"_SYSTEMD_UNIT={service}",
            f"_SYSTEMD_INVOCATION_ID={process.invocation}", f"_PID={process.pid}", f"_UID={uid}"]


def verify_probe_isolation(io, process, service, deadline):
    if not io.alive(process.pidfd):
        raise ProbeRefused("prepared probe exited before isolation verification")
    try:
        uid = verify_process_status(read_status(process.pid), render_gid())
        for name in ("net", "mnt", "ipc"):
            if namespace_identity(process.pid, name) == namespace_identity(1, name):
                raise ProbeRefused(f"prepared probe shares the host {name} namespace")
    except (OSError, UnicodeError) as error:
        raise ProbeRefused("prepared probe isolation evidence could not be read") from error

    argv = probe_journal_argv(process, service, uid, 2)
    # The binary can exec before journald receives its first line.
    proof_deadline = min(deadline, io.clock() + 1_000_000_000)
    with io.until(proof_deadline):
        while io.clock() < proof_deadline:
            proof = io.command(argv)
            if proof == SYSCALL_PROOF and io.clock() < proof_deadline:
                if not io.alive(process.pidfd):
                    raise ProbeRefused("prepared probe exited during isolation verification")
                return uid
            if proof:
                break
            io.sleep(0.025)
    raise ProbeRefused("prepared probe syscall proof is missing, late or ambiguous")
