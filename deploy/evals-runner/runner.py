#!/usr/bin/env python3
"""Run queued eval replays and model tests on the M5 (INFER-677, INFER-748). See README.md.

`runner.py run` is started by gille-evals.timer; `runner.py check` proves the unit's boundary.
One plan at a time, oldest first. A plan names an evals checkout and arguments for its
tools/replay/run_replay.py or for one of MODEL_TESTS; this script supplies the paths, the gateway and
the key. Everything it runs is resumable, so an interruption (reboot, stop, busy GPU) costs at most
one trial.
"""

import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path("/var/lib/gille-evals")
GATEWAY = "http://127.0.0.1:8080"
REPLAY = "tools/replay/run_replay.py"
# Only ask the gateway and store the answers. A script that runs what a model wrote must not be added
# here without the --sandbox requirement that replays have.
MODEL_TESTS = ("tools/hard_tasks/run.py", "tools/small_models/run.py")
NOT_IDLE, INFRA_STREAK = 4, 3   # exit codes of all of them
MAX_INFRA_STOPS = 5
NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,99}")
OWN_FLAGS = ("--out", "--details-out", "--artifacts", "--run-key", "--repos-root", "--candidates-root")


class PlanError(Exception):
    pass


def log(message):
    print(message, flush=True)


def load_plan(path):
    raw = path.read_bytes()
    try:
        plan = json.loads(raw)
    except ValueError as error:
        raise PlanError(f"not JSON: {error}") from None
    if not isinstance(plan, dict) or set(plan) - {"script"} != {"evals", "args"}:
        raise PlanError("a plan has the keys evals and args, and script for a model test")
    if "script" in plan and plan["script"] not in MODEL_TESTS:
        raise PlanError(f"script must be one of {', '.join(MODEL_TESTS)}")
    if not isinstance(plan["evals"], str) or not re.fullmatch(r"[0-9a-f]{40}", plan["evals"]):
        raise PlanError("evals must be a full commit SHA")
    args = plan["args"]
    if not isinstance(args, list) or not all(isinstance(a, str) and "\0" not in a for a in args):
        raise PlanError("args must be a list of strings")
    taken = sorted({a.split("=", 1)[0] for a in args} & set(OWN_FLAGS))
    if taken:
        raise PlanError(f"the runner sets {', '.join(taken)} itself")
    if "script" not in plan and "--sandbox" not in args:
        raise PlanError("a plan must have --sandbox: a trial could otherwise read answers and the gateway key")
    return plan, hashlib.sha256(raw).hexdigest()


def read_status(results):
    try:
        return json.loads((results / "status.json").read_text())
    except FileNotFoundError:
        return {}


def write_status(results, **status):
    temporary = results / "status.json.new"
    temporary.write_text(json.dumps({**status, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}) + "\n")
    os.replace(temporary, results / "status.json")


def memory_available_kib():
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1])
    return 0


def command(plan, name, results, root=ROOT):
    checkout = root / "inbox" / "evals" / plan["evals"]
    script = checkout / plan.get("script", REPLAY)
    if not script.is_file():
        raise PlanError(f"evals {plan['evals']} is not staged (m5-evals stage) or has no {plan.get('script', REPLAY)}")
    places = {"{evals}": checkout, "{repos}": root / "fetched" / "repos",
              "{deps}": root / "fetched" / "deps", "{plan}": root / "inbox" / "files" / name}
    args = []
    for arg in plan["args"]:
        for placeholder, place in places.items():
            arg = arg.replace(placeholder, str(place))
        args.append(arg)
    if "script" in plan:
        return [sys.executable, "-u", str(script), *args, "--out", str(results / "rows.jsonl")]
    return [sys.executable, "-u", str(script), *args,
            "--repos-root", str(root / "fetched" / "repos"),
            "--out", str(results / "cases.jsonl"), "--details-out", str(results / "details.jsonl"),
            "--artifacts", str(results / "artifacts"), "--run-key", name]


def key_name(plan):
    return "model-test-key" if "script" in plan else "gateway-key"


def gateway_key(name):
    # No key in argv or in the unit's environment: systemd hands it over as a credential file.
    return (Path(os.environ["CREDENTIALS_DIRECTORY"]) / name).read_text().strip()


def environment(key):
    kept = {k: v for k, v in os.environ.items()
            if k in ("PATH", "LANG", "TMPDIR", "OPENCODE_CONFIG_DIR") or k.startswith("GIT_CONFIG_")}
    home = Path(os.environ["TMPDIR"], "home")
    home.mkdir(mode=0o700, exist_ok=True)
    return {**kept, "HOME": str(home), "M5_API_KEY": gateway_key(key), "M5_GATEWAY_URL": GATEWAY,
            "M5_GPU_LOCAL": "1"}   # tools/m5_idle.py: this key may not read host_snapshot


def run_plan(path, root=ROOT):
    """True when the queue may go on to the next plan."""
    name = path.stem
    results = root / "results" / name
    if not NAME.fullmatch(name):
        log(f"skipping {path.name}: unusable name")
        return True
    status = read_status(results)
    results.mkdir(mode=0o750, exist_ok=True)
    stops = status.get("infra_stops", 0)
    try:
        plan, digest = load_plan(path)
        if status.get("plan_sha256", digest) != digest:
            raise PlanError("the plan changed after its run began; submit it under a new name")
        argv = command(plan, name, results, root)
    except PlanError as error:
        log(f"{name}: {error}")
        write_status(results, state="failed", reason=str(error))
        return True
    write_status(results, state="running", plan_sha256=digest, infra_stops=stops)
    log(f"{name}: starting")
    with open(results / "run.log", "ab") as output:
        code = subprocess.run(argv, stdout=output, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                              env=environment(key_name(plan))).returncode
    if code == INFRA_STREAK:
        stops += 1
    log(f"{name}: exit {code}")
    if code == 0:
        write_status(results, state="done", plan_sha256=digest)
        return True
    if code == NOT_IDLE or (code == INFRA_STREAK and stops < MAX_INFRA_STOPS):
        write_status(results, state="waiting", exit=code, plan_sha256=digest, infra_stops=stops)
        return False   # the GPU or the gateway is the obstacle, so no other plan would fare better
    write_status(results, state="failed", exit=code, plan_sha256=digest)
    return True


def clean_tmp():
    # /tmp is this unit's own directory, and only one instance runs: anything in it is left over.
    for entry in Path("/tmp").iterdir():
        if entry.is_symlink() or not entry.is_dir():
            entry.unlink(missing_ok=True)
            continue
        # A trial can leave directories without write permission, which rmtree would keep.
        entry.chmod(0o700)
        for folder, names, _ in os.walk(entry):
            for name in names:
                if not os.path.islink(os.path.join(folder, name)):
                    os.chmod(os.path.join(folder, name), 0o700)
        shutil.rmtree(entry)


def gateway_status(key, path="/v1/models", body=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(GATEWAY + path, data=body and json.dumps(body).encode(), headers={
        "authorization": f"Bearer {gateway_key(key)}", "content-type": "application/json"})
    try:
        with opener.open(request, timeout=20) as answer:
            return answer.status
    except OSError as error:
        return getattr(error, "code", type(error).__name__)


def reachable(host, port):
    try:
        socket.create_connection((host, port), timeout=3).close()
        return True
    except OSError:
        return False


def check():
    problems = []

    def expect(what, holds):
        log(f"{'ok  ' if holds else 'FAIL'} {what}")
        if not holds:
            problems.append(what)

    for key in ("gateway-key", "model-test-key"):
        status = gateway_status(key)
        expect(f"the gateway accepts {key} (answer: {status})", status == 200)
        # A name that no model has: a key without a model list would get another refusal, not an answer.
        status = gateway_status(key, "/v1/chat/completions", {
            "model": "not-on-any-list", "max_tokens": 1, "messages": [{"role": "user", "content": "x"}]})
        expect(f"the gateway refuses {key} for a model that is not on its list (answer: {status})", status == 403)
    expect("no route to the internet", not reachable("1.1.1.1", 443))
    expect("no other local port", not reachable("127.0.0.1", 22))
    interfaces = sorted(name for _, name in socket.if_nameindex())
    expect(f"only a loopback interface ({', '.join(interfaces)})", interfaces == ["lo"])
    for path in ("/etc/gille-evals", "/etc/gille-inference", "/var/lib/gille-inference", "/home", "/root"):
        try:
            visible = os.listdir(path)
        except OSError:
            visible = []
        expect(f"nothing visible in {path}", not visible)
    for path in (ROOT / "inbox", ROOT / "fetched", Path("/usr/local/lib/gille-evals")):
        expect(f"{path} is read-only", not os.access(path, os.W_OK))
    for path in (ROOT / "results", Path("/tmp")):
        try:
            with tempfile.NamedTemporaryFile(dir=path):
                writable = True
        except OSError:
            writable = False
        expect(f"{path} is writable", writable)
    shm = os.statvfs("/dev/shm")
    expect("/dev/shm is private", shm.f_blocks * shm.f_frsize <= 64 * 1024 * 1024)
    sandbox = subprocess.run(
        ["/usr/bin/bwrap", "--unshare-all", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
         "--tmpfs", "/tmp", "/usr/bin/true"], capture_output=True, text=True)
    expect(f"bubblewrap works in this unit {sandbox.stderr.strip()}", sandbox.returncode == 0)
    opencode = shutil.which("opencode")
    version = opencode and subprocess.run([opencode, "--version"], capture_output=True, text=True, env=environment("gateway-key")).stdout.strip()
    expect(f"OpenCode starts ({version})", bool(version))
    return 1 if problems else 0


def run():
    minimum_kib = int(os.environ["MIN_AVAILABLE_GIB"]) * 1024 * 1024
    plans = sorted((ROOT / "inbox" / "queue").glob("*.json"), key=lambda p: (p.stat().st_mtime, p.name))
    for path in plans:
        if (ROOT / "inbox" / "PAUSE").exists():
            log("paused")
            return 0
        if memory_available_kib() < minimum_kib:
            log("waiting: the host is short of memory")
            return 0
        if read_status(ROOT / "results" / path.stem).get("state") in ("done", "failed"):
            continue
        try:
            key = key_name(load_plan(path)[0])
        except PlanError:
            key = "gateway-key"   # run_plan reports what is wrong
        status = gateway_status(key)
        if status == 401:   # only plans of this kind have to wait for a new key
            log(f"{path.stem} waits: the gateway does not accept {key}")
            continue
        if status != 200:   # gateway down: waiting costs nothing, a failed plan is final
            log(f"waiting: the gateway answers {status}")
            return 0
        clean_tmp()
        if not run_plan(path):
            return 0
    return 0


if __name__ == "__main__":
    sys.exit({"run": run, "check": check}[sys.argv[1]]())
