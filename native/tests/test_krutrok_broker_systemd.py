"""Verify the Krutrök broker's actual socket activation on a disposable Linux CI VM."""
import grp
import http.client
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import stat
import struct
import subprocess
import tempfile
import uuid

REPO = Path(__file__).resolve().parents[2]
TEMPLATES = REPO / "deploy" / "krutrok-render"
SOCKET_DIR = Path("/run/krutrok-render-api")
UNIT_DIR = Path("/run/systemd/system")
JOB = b"12345678-4321-4000-8000-0123456789ab"


def command(*args, check=True):
    return subprocess.run(args, check=check, timeout=10, capture_output=True, text=True)


class BrokerConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(SOCKET_DIR / "render.sock"))


def submit():
    # This fixture publishes an inert input bundle into a disposable queue.
    # No production dispatcher is installed or started.
    spec = b'{"commit":"main","steps":[{"argv":["godot","--headless"]}]}'
    payload = JOB + struct.pack(">8sII", b"KRUTROK1", len(spec), 0) + spec
    client = BrokerConnection("localhost", timeout=5)
    try:
        client.request("POST", "/v1/krutrok/render-jobs", body=payload,
                       headers={"Content-Type": "application/octet-stream"})
        response = client.getresponse()
        return response.status, json.loads(response.read())
    finally:
        client.close()


def unprivileged_submit(groups):
    reader, writer = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(reader)
        try:
            os.setgroups(groups)
            os.setgid(65534)
            os.setuid(65534)
            with os.fdopen(writer, "w") as reply:
                try:
                    json.dump({"reply": submit()}, reply)
                except PermissionError:
                    json.dump({"socketDenied": True}, reply)
                except (OSError, http.client.HTTPException, ValueError) as error:
                    json.dump({"clientError": type(error).__name__}, reply)
            os._exit(0)
        except Exception:
            os._exit(1)
    os.close(writer)
    try:
        with os.fdopen(reader) as reply:
            result = json.load(reply)
    finally:
        _, status = os.waitpid(pid, 0)
    assert os.waitstatus_to_exitcode(status) == 0
    return result


def render_unit(source, replacements):
    unit = (TEMPLATES / source).read_text()
    for before, after in replacements:
        if before not in unit:
            raise ValueError(f"{source} no longer contains expected fixture binding {before!r}")
        unit = unit.replace(before, after)
    return unit


def properties(service, *keys):
    lines = command("systemctl", "show", service, *(f"--property={key}" for key in keys)).stdout.splitlines()
    return dict(line.split("=", 1) for line in lines)


def ensure_stopped(unit):
    service = unit.endswith(".service")
    keys = ("ActiveState", "MainPID") if service else ("ActiveState",)
    info = properties(unit, *keys)
    assert info["ActiveState"] in {"inactive", "failed"}, info
    if service:
        assert info["MainPID"] == "0", info
        events = Path("/sys/fs/cgroup/system.slice") / unit / "cgroup.events"
        if events.exists():
            assert dict(line.split() for line in events.read_text().splitlines())["populated"] == "0"


def cleanup(written, service, socket_unit):
    failures = []

    def attempt(action):
        try:
            action()
        except Exception as error:
            failures.append(error)

    def verify_socket_removed():
        assert not os.path.lexists(SOCKET_DIR / "render.sock"), "owned socket still exists"

    if written:
        attempt(lambda: command("systemctl", "stop", socket_unit, service))
        for path in written:
            attempt(lambda: ensure_stopped(path.name))
    attempt(verify_socket_removed)
    for path in written:
        attempt(path.unlink)
    if written:
        attempt(lambda: command("systemctl", "daemon-reload"))
    attempt(SOCKET_DIR.rmdir)
    if failures:
        raise ExceptionGroup("failed to clean up disposable broker fixture", failures)


def fixture(work):
    tag = "gi-krutrok-broker-" + uuid.uuid4().hex
    service, socket_unit = tag + ".service", tag + ".socket"
    state = work / "state"
    etc = work / "etc"
    lib = work / "lib"
    work.chmod(0o755)
    for path in (state, etc, lib, state / "jobs", state / "incoming", state / "broker"):
        path.mkdir()
    os.chown(state / "incoming", 0, 65534)
    (state / "incoming").chmod(0o1770)
    os.chown(state / "jobs", 0, 65534)
    (state / "jobs").chmod(0o750)
    os.chown(state / "broker", 65534, 65534)
    (state / "broker").chmod(0o700)
    for name in ("render_broker.py", "render_broker_queue.py"):
        shutil.copyfile(TEMPLATES / name, lib / name)
    (etc / "verified").touch()
    (etc / "render.conf").write_text(
        f"INCOMING={state}/incoming\nJOBS={state}/jobs\n"
        "SPEC_MAX=262144\nPATCH_MAX=67108864\nMAX_QUEUE=20\nKEEP_HOURS=48\n"
        "DISK_RESERVE_KB=0\nLOG_MAX=16777216\nRESULT_MAX=1073741824\n"
    )
    service_text = render_unit("krutrok-render-broker.service", [
        ("PartOf=krutrok-render-broker.socket", "PartOf=" + socket_unit),
        ("User=krutrok-render-broker", "User=65534"),
        ("Group=krutrok-render", "Group=65534"),
        ("/usr/local/lib/krutrok-render", str(lib)),
        ("/var/lib/krutrok-render", str(state)),
        ("/etc/krutrok-render", str(etc)),
    ]) + "RuntimeMaxSec=25s\nTimeoutStopSec=5s\nRestartSec=1s\n"
    gateway_group = grp.getgrnam("daemon").gr_gid
    assert gateway_group not in {0, 65534}
    socket_text = render_unit("krutrok-render-broker.socket", [
        ("SocketGroup=krutrok-render-gateway", "SocketGroup=daemon"),
    ])
    unit_files = (UNIT_DIR / service, UNIT_DIR / socket_unit)
    # Reserve the exact production-shaped socket path without touching any
    # pre-existing directory or unit.
    SOCKET_DIR.mkdir(mode=0o755)
    written = []
    try:
        for path, content in zip(unit_files, (service_text, socket_text), strict=True):
            with path.open("x") as handle:
                written.append(path)
                handle.write(content)
        command("systemctl", "daemon-reload")
        command("systemctl", "start", socket_unit)
        path = SOCKET_DIR / "render.sock"
        sock = path.stat()
        assert stat.S_ISSOCK(sock.st_mode) and stat.S_IMODE(sock.st_mode) == 0o660
        assert sock.st_uid == 0 and sock.st_gid == gateway_group
        expected = {"id": JOB.decode("ascii")}
        assert unprivileged_submit([]) == {"socketDenied": True}
        assert unprivileged_submit([gateway_group]) == {"reply": [202, expected]}
        assert unprivileged_submit([gateway_group]) == {"reply": [200, expected]}
        assert (state / "incoming" / (expected["id"] + ".json")).is_file()

        effective = properties(service, "ActiveState", "MainPID", "ControlGroup", "User", "Group",
                               "NoNewPrivileges",
                               "ProtectSystem", "PrivateNetwork", "PrivateDevices",
                               "MemoryMax", "MemorySwapMax", "ReadWritePaths", "SystemCallFilter")
        assert effective["ActiveState"] == "active", effective
        for key in ("NoNewPrivileges", "PrivateNetwork", "PrivateDevices"):
            assert effective[key] == "yes", effective
        assert effective["User"] == effective["Group"] == "65534", effective
        assert effective["ProtectSystem"] == "strict", effective
        assert effective["MemoryMax"] == "536870912" and effective["MemorySwapMax"] == "0", effective
        assert effective["ReadWritePaths"] == str(state), effective
        calls = effective["SystemCallFilter"]
        blocked = {rule.partition(":")[0] for rule in calls[1:].split()}
        assert calls.startswith("~") and {"socket", "socketpair", "connect"} <= blocked, effective
        pid = int(effective["MainPID"])
        assert pid > 1
        proc = Path("/proc") / str(pid)
        task = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines())
        assert task["NoNewPrivs"].strip() == "1"
        assert task["Seccomp"].strip() == "2"
        assert task["Uid"].split() == ["65534"] * 4
        assert os.readlink(proc / "ns/net") != os.readlink("/proc/self/ns/net")
        assert effective["ControlGroup"] == "/system.slice/" + service
        cgroup = Path("/sys/fs/cgroup") / effective["ControlGroup"].lstrip("/")
        assert (cgroup / "memory.max").read_text().strip() == "536870912"
        assert (cgroup / "memory.swap.max").read_text().strip() == "0"
    except Exception:
        # These random unit names contain only the disposable fixture's logs.
        # Capture failures before teardown removes the invocation from systemd.
        for unit in (socket_unit, service):
            try:
                status = command("systemctl", "show", unit, "-p", "ActiveState", "-p", "SubState",
                                 "-p", "Result", "-p", "ExecMainCode", "-p", "ExecMainStatus", check=False)
                print(f"{unit}:\n{status.stdout}", flush=True)
                journal = command("journalctl", "--boot", "--unit", unit, "--no-pager", "-n", "25", check=False)
                print(journal.stdout, flush=True)
            except (OSError, subprocess.SubprocessError) as error:
                print(f"Diagnostics unavailable for {unit}: {type(error).__name__}", flush=True)
        raise
    finally:
        cleanup(written, service, socket_unit)
    print("Systemd broker socket activation, unprivileged access control, publication and stop verified")


def interrupt(_signal, _frame):
    raise SystemExit("fixture interrupted")


if __name__ == "__main__":
    if (os.geteuid() != 0 or os.getenv("GITHUB_ACTIONS") != "true"
            or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise SystemExit("requires the disposable GitHub-hosted CI runner")
    signal.signal(signal.SIGTERM, interrupt)
    with tempfile.TemporaryDirectory(prefix="gi-krutrok-broker-") as root:
        fixture(Path(root))
