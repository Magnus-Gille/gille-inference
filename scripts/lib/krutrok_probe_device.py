"""Read the effective device policy for the fixed, waiting M5 GPU probe."""

import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass

from .krutrok_probe_supervisor import ProbeRefused

BPFTOOL = "/usr/sbin/bpftool"
RENDER_NODE = "/dev/dri/renderD128"
RENDER_PCI = "0000:c5:00.0"
RENDER_DEVICE = (226, 128)
MAX_BYTECODE = 32768


@dataclass(frozen=True)
class DevicePolicySample:
    program: int
    node: tuple[int, int]


def pci_value(pci_path, field):
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC | os.O_NOFOLLOW
    with os.fdopen(os.open(f"{pci_path}/{field}", flags), "rb") as source:
        return source.read(8)


def verified_render_node(pid):
    host = os.stat(RENDER_NODE, follow_symlinks=False)
    visible = os.stat(f"/proc/{pid}/root{RENDER_NODE}", follow_symlinks=False)
    if (not stat.S_ISCHR(host.st_mode) or not stat.S_ISCHR(visible.st_mode)
            or host.st_uid != 0 or visible.st_uid != 0
            or (os.major(host.st_rdev), os.minor(host.st_rdev)) != RENDER_DEVICE
            or (visible.st_dev, visible.st_ino, visible.st_rdev) != (host.st_dev, host.st_ino, host.st_rdev)):
        raise ProbeRefused("prepared probe render node identity did not match the host device")
    pci = os.path.realpath(f"/sys/bus/pci/devices/{RENDER_PCI}", strict=True)
    render = f"{pci}/drm/renderD128"
    if (not pci.startswith("/sys/devices/") or os.path.basename(pci) != RENDER_PCI
            or os.path.realpath("/sys/class/drm/renderD128", strict=True) != render
            or os.path.realpath("/sys/dev/char/226:128", strict=True) != render
            or pci_value(pci, "vendor") != b"0x1002\n" or pci_value(pci, "device") != b"0x1586\n"):
        raise ProbeRefused("prepared probe render node did not match the fixed AMD PCI function")
    return host.st_dev, host.st_ino


def json_output(raw):
    def object_fields(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError("duplicate key")
        return fields

    try:
        return json.loads(raw, object_pairs_hook=object_fields)
    except (ValueError, RecursionError) as error:
        raise ProbeRefused("invalid bpftool evidence") from error


def query_device_program(command, tool_fd, cgroup_fd):
    rows = json_output(command([f"/proc/self/fd/{tool_fd}", "-j", "cgroup", "show",
                                f"/proc/self/fd/{cgroup_fd}", "effective"], pass_fds=(tool_fd, cgroup_fd)))
    device_programs = []
    if type(rows) is not list:
        raise ProbeRefused("invalid effective BPF attachment list")
    for row in rows:
        if (type(row) is not dict or type(row.get("id")) is not int or not 0 < row["id"] < 2**32
                or not isinstance(row.get("attach_type"), str)
                or re.fullmatch(r"[a-z0-9_]{1,63}", row["attach_type"]) is None):
            raise ProbeRefused("invalid effective BPF attachment identity")
        if row["attach_type"] == "cgroup_device":
            device_programs.append(row["id"])
    if len(device_programs) != 1:
        raise ProbeRefused("expected one effective BPF device program on the prepared cgroup")
    return device_programs[0]


def dump_program(command, tool_fd, program, size):
    fd = os.memfd_create("krutrok-device-policy", os.MFD_CLOEXEC)
    try:
        raw = command([f"/proc/self/fd/{tool_fd}", "-j", "prog", "dump", "xlated",
                       "id", str(program), "file", f"/proc/self/fd/{fd}"], pass_fds=(tool_fd, fd))
        if json_output(raw) is not None or os.fstat(fd).st_size != size:
            raise ProbeRefused("unexpected translated BPF bytecode length or receipt")
        data = os.pread(fd, size, 0)
        if len(data) != size:
            raise ProbeRefused("translated BPF bytecode could not be read in full")
        return data
    finally:
        os.close(fd)


def verify_device_policy(command, tool_fd, cgroup_fd, pid, expected_digest):
    try:
        node = verified_render_node(pid)
        program = query_device_program(command, tool_fd, cgroup_fd)
        info = json_output(command([f"/proc/self/fd/{tool_fd}", "-j", "prog", "show", "id", str(program)],
                                   pass_fds=(tool_fd,)))
        if (type(info) is not dict or type(info.get("id")) is not int or info["id"] != program
                or info.get("type") != "cgroup_device" or info.get("map_ids", []) != []
                or type(info.get("bytes_xlated")) is not int or not 0 < info["bytes_xlated"] <= MAX_BYTECODE
                or info["bytes_xlated"] % 8):
            raise ProbeRefused("unexpected effective device program metadata")
        bytecode = dump_program(command, tool_fd, program, info["bytes_xlated"])
        if hashlib.sha256(bytecode).hexdigest() != expected_digest:
            raise ProbeRefused("effective GPU device policy did not match the approved bytecode")
    except OSError as error:
        raise ProbeRefused("effective GPU device policy could not be read") from error
    sample = DevicePolicySample(program, node)
    verify_device_snapshot(command, tool_fd, cgroup_fd, pid, sample)
    return sample


def verify_device_snapshot(command, tool_fd, cgroup_fd, pid, sample):
    try:
        if query_device_program(command, tool_fd, cgroup_fd) != sample.program:
            raise ProbeRefused("effective GPU device attachment changed during verification")
        if verified_render_node(pid) != sample.node:
            raise ProbeRefused("prepared probe render node changed during verification")
    except OSError as error:
        raise ProbeRefused("effective GPU device policy could not be reread") from error
