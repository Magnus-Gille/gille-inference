"""Verify the fixed Krutrök probe cgroup checks on a disposable Linux CI VM."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

SLICE = "krrenderprobe.slice"
PROBE = "krutrok-gpu-accounting.service"
SIBLING = "krutrok-gpu-foreign-fixture.service"
CGROUP = Path("/sys/fs/cgroup") / SLICE
SLICE_FILE = Path("/run/systemd/system") / SLICE


def command(*args, check=True):
    return subprocess.run(args, check=check, timeout=9, capture_output=True, text=True)


def ready_check(verifier, original, process, check=True):
    unit_path = CGROUP / PROBE
    properties = dict(line.split("=", 1) for line in command(
        "systemctl", "show", PROBE, "-p", "MainPID", "-p", "ControlGroup", "-p", "InvocationID"
    ).stdout.splitlines())
    assert properties["ControlGroup"] == f"/{SLICE}/{PROBE}", properties
    assert properties["InvocationID"] and properties["MainPID"] == process, properties
    st = unit_path.stat()
    return command(verifier, "verify-prepared-service", *original,
                   str(st.st_dev), str(st.st_ino), process, check=check)


def require_unused_unit(name):
    expected = {
        "LoadState": "loaded" if name == SLICE else "not-found",
        "ActiveState": "inactive",
        "SubState": "dead",
        "FragmentPath": "",
        "SourcePath": "",
        "DropInPaths": "",
        "UnitFileState": "",
        "Transient": "no",
        "ControlGroup": "",
        "Job": "",
    }
    status = command("systemctl", "show", name, *(f"--property={key}" for key in expected))
    actual = dict(line.split("=", 1) for line in status.stdout.splitlines())
    if actual != expected:
        raise RuntimeError(f"refusing to reuse {name}: {actual}")


def run(verifier):
    # systemd may synthesize a loaded slice from its name alone. Require
    # every unit to be inactive and have no existing configuration or cgroup.
    for name in (SLICE, PROBE, SIBLING):
        require_unused_unit(name)
    assert not CGROUP.exists()
    with SLICE_FILE.open("x") as handle:
        handle.write("[Slice]\n")
    try:
        command("systemctl", "daemon-reload")
        command("systemctl", "start", SLICE)
        captured = json.loads(command(verifier, "capture-empty-slice").stdout)
        original = (str(captured["sliceDevice"]), str(captured["sliceInode"]))
        command("systemd-run", f"--unit={PROBE}", f"--slice={SLICE}", "--service-type=exec",
                "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", "-p", "TasksMax=24",
                "-p", "CPUQuota=50%", "-p", "CPUQuotaPeriodSec=100ms",
                "-p", "OOMPolicy=kill", "-p", "RuntimeMaxSec=25s", "-p", "KillMode=control-group",
                "-p", "User=65534", "-p", "Group=65534", "-p", "NoNewPrivileges=yes",
                "--", "/usr/bin/sleep", "20")
        process = command("systemctl", "show", PROBE, "-p", "MainPID", "--value").stdout.strip()
        assert int(process) > 1
        ready_check(verifier, original, process)
        assert ready_check(verifier, (original[0], str(int(original[1]) + 1)), process,
                           check=False).returncode == 1
        assert command(verifier, "verify-empty-slice", *original, check=False).returncode == 1

        command("systemd-run", f"--unit={SIBLING}", f"--slice={SLICE}", "--service-type=exec",
                "-p", "RuntimeMaxSec=10s", "-p", "KillMode=control-group",
                "-p", "User=65534", "-p", "Group=65534",
                "--", "/usr/bin/sleep", "8")
        command("systemctl", "is-active", "--quiet", SIBLING)
        assert ready_check(verifier, original, process, check=False).returncode == 1
        command("systemctl", "stop", SIBLING, PROBE)
        deadline = time.monotonic() + 4
        while command(verifier, "verify-empty-slice", *original, check=False).returncode == 1:
            if time.monotonic() >= deadline:
                raise RuntimeError("original probe slice did not drain")
            time.sleep(0.05)
        # Recheck with exit-status enforcement so an unexpected verifier error cannot pass.
        command(verifier, "verify-empty-slice", *original)
        print("Prepared limits, bound slice/PID, sibling rejection and verified drain passed")
    finally:
        try:
            command("systemctl", "stop", SIBLING, PROBE, SLICE, check=False)
            remaining = tuple(name for name in (PROBE, SIBLING, SLICE) if command(
                "systemctl", "show", name, "-p", "ActiveState", "--value", check=False
            ).stdout.strip() not in {"inactive", "failed"})
            if remaining:
                raise RuntimeError(f"disposable test units still active: {remaining}")
        finally:
            SLICE_FILE.unlink()
            command("systemctl", "daemon-reload")


def interrupt(_signal, _frame):
    raise SystemExit("fixture interrupted")


if __name__ == "__main__":
    if (os.geteuid() != 0 or os.getenv("GITHUB_ACTIONS") != "true"
            or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise SystemExit("requires the disposable GitHub-hosted CI runner")
    if len(sys.argv) != 2 or not Path(sys.argv[1]).is_absolute():
        raise SystemExit("pass the exact compiled verifier path")
    signal.signal(signal.SIGTERM, interrupt)
    run(sys.argv[1])
