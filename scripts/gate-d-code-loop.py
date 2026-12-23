#!/usr/bin/env python3
"""Gate D acceptance battery THROUGH code_loop (r1: >=9/10 before routine use).

Default enumeration is the pinned r1 corpus. Fresh r2 holdouts require the explicit
``--include-holdout`` flag or ``GATE_D_INCLUDE_HOLDOUT=1``. For each selected task:
seed files -> code_loop_start -> poll -> fetch diff ->
apply onto a pristine seed copy (own git root, run.sh discipline) -> grade with
the battery's own deterministic check.sh (no model in grading). Resumable via JSONL.

``--tasks-root DIR`` (or ``GATE_D_TASKS_ROOT``) selects an external corpus instead (INFER-521):
the tasks in DIR/corpus-manifest.json, digest-checked before submission and after grading (a
mismatch aborts without a row), sealed tasks only with the holdout opt-in, and rows carrying the
r3 identity plus the at-stop verification fields. External corpora have no acceptance gate here,
so the scoreboard reports pass counts without a verdict. The manifest is read once and kept in
memory for the whole run. Unlike run.sh, this runner grades in a work dir inside the checkout
(WORKROOT below): the arm runs remotely in the gateway and only grading happens here, so the #172
escape path (a local harness walking up into the checkout) does not exist.
"""
import argparse, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path

# Physical and absolute: check.sh's G0-toolchain gate compares the node_modules link with the
# physical checkout path, so an alias such as "." or a symlink would fail every task.
# Defaults to the checkout holding this script (/srv/gille-inference, the old default, does not
# exist on the box); GATE_D_CL_REPO still overrides it.
REPO = os.path.realpath(os.environ.get("GATE_D_CL_REPO", os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")))
GW = os.environ.get("GATE_D_CL_GATEWAY", "http://192.0.2.10:8080/mcp")
TASKS = os.path.join(REPO, "gate-d", "tasks")
CHECK = os.path.join(REPO, "gate-d", "check.sh")
WORKROOT = os.path.join(REPO, "gate-d", ".work-cl")  # INSIDE the repo: check.sh npx --no-install walks up to node_modules (run.sh lesson)
RESULTS = os.environ.get("GATE_D_CL_RESULTS", os.path.join(REPO, "data", "gate-d-cl-results.jsonl"))
POLL_S, DEADLINE_S, WALL_S = 10, 720, 600
GRADER_START_FAILURES = (125, 126, 127)

sys.path.insert(0, os.path.join(REPO, "gate-d"))
from gate_d_corpus import (  # noqa: E402
    ExternalCorpusError,
    SpecialWorkspaceFile,
    TaskIntegrityError,
    external_root,
    scope_violations,
    external_tasks,
    load_external_manifest,
    verified_identities,
    git_alias_references,
    verify_external_task,
    active_revision,
    include_holdout_from_env,
    load_manifest,
    revision_contract,
    task_metadata,
)

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("task", nargs="?", help="one task id from the selected corpus")
parser.add_argument("--include-holdout", action="store_true", help="select gate-d-r2 (burns fresh holdouts)")
parser.add_argument("--list-tasks", action="store_true", help="print the selected revision contract without credentials or inference")
parser.add_argument("--scoreboard-only", action="store_true", help="score existing selected-revision rows without credentials or inference")
parser.add_argument("--tasks-root", default=os.environ.get("GATE_D_TASKS_ROOT"),
                    help="external corpus with corpus-manifest.json (INFER-521); default $GATE_D_TASKS_ROOT")
args = parser.parse_args()
include_holdout = args.include_holdout or include_holdout_from_env()
external = args.tasks_root is not None
task_revisions = {}
task_holdout = {}
if external:
    try:
        TASKS = str(external_root(args.tasks_root, Path(REPO)))
        ext_manifest = load_external_manifest(Path(TASKS))
        identities = verified_identities(Path(TASKS), ext_manifest)
        task_ids = external_tasks(Path(TASKS), ext_manifest, include_holdout, identities)
    except TaskIntegrityError as error:
        # The same exit as run.sh for a corpus that fails its integrity check (Codex review of #552).
        parser.exit(9, f"error: {error}\n")
    except (ExternalCorpusError, OSError) as error:
        parser.error(str(error))
    if not task_ids:
        parser.error(f"{TASKS} has no runnable tasks; sealed tasks require --include-holdout")
    corpus_revision = ext_manifest["corpusRevision"]
    task_revisions = {t: i["taskRevision"] for t, i in identities.items()}
    # Effective sealing per task, from the same verification pass as the digests (Codex review):
    # identical bytes can be validation in one manifest and sealed in another, so resume must never
    # count a validation row toward a sealed run.
    task_holdout = {t: i["holdout"] for t, i in identities.items()}
    contract = {"tasks": task_ids}
    acceptance = {"minimumPass": None, "denominator": len(task_ids)}
else:
    manifest = load_manifest()
    corpus_revision = active_revision(manifest, include_holdout)
    contract = revision_contract(manifest, corpus_revision)
    task_ids = list(contract["tasks"])
    acceptance = contract["acceptance"]
only = args.task
if only is not None and only not in task_ids:
    if external and only in task_revisions:
        parser.error(f"task {only!r} is sealed; holdouts require --include-holdout")
    if not external and os.path.isfile(os.path.join(TASKS, only, "meta.json")):
        parser.error(f"task {only!r} is not in {corpus_revision}; holdouts require --include-holdout")
    parser.error(f"unknown Gate D task {only!r}")
if args.list_tasks:
    print(json.dumps({
        "corpusRevision": corpus_revision,
        "tasks": task_ids,
        "holdoutTasks": contract.get("holdoutTasks", []),
        "acceptance": acceptance,
    }, sort_keys=True))
    raise SystemExit(0)


def current_row(row):
    """A row counts for this run's corpus: same revision, a selected task, and (external) same digest."""
    if row.get("corpusRevision", "gate-d-r1") != corpus_revision or row.get("id") not in task_ids:
        return False
    # A gate that could not run is a runner failure: keep the row as a diagnostic, but it neither
    # completes the task for resume nor enters the score (as gate-d/sweep.sh does for R3-io-error).
    if row.get("io_gate") == "R3-io-error" or row.get("scope") == "grade-error":
        return False
    # INFER-527: refused starts stay in the JSONL as diagnostics but remain resumable and incomplete.
    if row.get("status") == "start-refused":
        return False
    # External rows written before #537 carry the exit code without a grade-error marker.
    if external and row.get("check_exit") in GRADER_START_FAILURES:
        return False
    return not external or (row.get("taskRevision") == task_revisions.get(row.get("id"))
                            and row.get("holdout") == task_holdout.get(row.get("id")))


def scoreboard_summary():
    latest = {}
    if os.path.exists(RESULTS):
        with open(RESULTS) as handle:
            for line in handle:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                row_revision = row.get("corpusRevision", "gate-d-r1")
                if row_revision == corpus_revision and current_row(row):
                    latest[row["id"]] = row
    denominator = acceptance["denominator"]
    minimum_pass = acceptance["minimumPass"]
    if denominator != len(task_ids):
        raise RuntimeError(f"{corpus_revision} denominator {denominator} != {len(task_ids)} selected tasks")
    npass = sum(1 for row in latest.values() if row.get("passed"))
    complete = len(latest)
    if minimum_pass is None:
        verdict = "REPORT"  # external corpus: measurement only, no acceptance gate
    else:
        verdict = "PASS" if complete == denominator and npass >= minimum_pass else "FAIL"
    return {
        "corpusRevision": corpus_revision,
        "passed": npass,
        "completed": complete,
        "incomplete": complete < denominator,
        "minimumPass": minimum_pass,
        "denominator": denominator,
        "verdict": verdict,
        "rows": latest,
    }


def print_scoreboard(require_complete=False):
    summary = scoreboard_summary()
    verdict_label = (f"{summary['verdict']} (INCOMPLETE)"
                     if summary["verdict"] == "REPORT" and summary["incomplete"] else summary["verdict"])
    print(f"\n=== GATE D THROUGH code_loop [{corpus_revision}]: {summary['passed']}/{summary['denominator']} "
          f"(completed {summary['completed']}/{summary['denominator']}; " +
          (f"acceptance >= {summary['minimumPass']}/{summary['denominator']}" if summary['minimumPass'] is not None else "no acceptance gate")
          + f") => {verdict_label} ===", flush=True)
    for tid in task_ids:
        row = summary["rows"].get(tid)
        if row is None:
            print(f"  {tid}: MISSING", flush=True)
            continue
        print(f"  {tid}: {'PASS' if row.get('passed') else 'FAIL ' + str(row.get('check_tail', ''))[-80:]}", flush=True)
    print("SCOREBOARD_JSON=" + json.dumps({key: value for key, value in summary.items() if key != "rows"}, sort_keys=True), flush=True)
    if require_complete and summary["incomplete"]:
        return 1
    return 0 if summary["verdict"] in ("PASS", "REPORT") else 1


if args.scoreboard_only:
    raise SystemExit(print_scoreboard())


def mcp(tool, args):
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": tool, "arguments": args}}
    req = urllib.request.Request(GW, data=json.dumps(body).encode(),
                                 headers={"Authorization": "Bearer " + KEY,
                                          "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(json.load(r)["result"]["content"][0]["text"])

# Runner configuration never reaches candidate code (at-stop's visible tests, check.sh's oracle):
# GATE_D_TASKS_ROOT names the directory holding every task's oracle/ and solution/.
CHILD_ENV = {k: v for k, v in os.environ.items() if not k.startswith("GATE_D_")}


def sh(argv, cwd=None):
    return subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=300, env=CHILD_ENV)

AT_STOP = os.path.join(REPO, "gate-d", "at-stop.sh")
IO_GATE = os.path.join(REPO, "gate-d", "io-gate.mjs")
# check.sh for external corpora, as gate-d/run.sh runs it (INFER-521): no code generation from
# strings and no tsx cache in any node process it starts.
# No network either: fetch and WebSocket are globals the R3-io gate cannot ban (Codex review).
# A preload removes fetch/WebSocket/EventSource (Node 24 rejects --no-experimental-fetch); see
# gate-d/no-net.mjs. hardening_works() probes it before any task runs.
GRADING_NODE_OPTIONS = ("--disallow-code-generation-from-strings --import="
                        + os.path.join(REPO, "gate-d", "no-net.mjs"))
# A malformed or zero cap would crash the run or disable the bound: refuse it up front (Codex review).
_cap = os.environ.get("GATE_D_GRADE_CAP_S", "600")
if not re.fullmatch(r"[0-9]+", _cap) or int(_cap) <= 0:
    print(f"error: GATE_D_GRADE_CAP_S must be a positive whole number of seconds (got {_cap!r})", file=sys.stderr)
    raise SystemExit(3)
GRADE_CAP_S = int(_cap)
# at-stop.sh runs up to two checks, each under its own GNU timeout of AT_STOP_CAP_S; timeout starts
# a new process group that run_capped's killpg does not reach, so the outer wall must outlast both
# inner caps plus kill grace (INFER-529, the same rule as gate-d/run.sh).
# Validated only for external corpora, the only ones that run at-stop.sh (Codex review of #552).
_at_cap = os.environ.get("AT_STOP_CAP_S", "120") if external else "120"
# At most a day: the derived wall must stay a valid poll timeout everywhere (a 2,160,070 s wait
# overflows PollSelector's 32-bit milliseconds, after the remote work is done: Codex review of #552).
if not re.fullmatch(r"[0-9]+", _at_cap) or not 0 < int(_at_cap) <= 86400:
    print(f"error: AT_STOP_CAP_S must be a positive whole number of seconds, at most 86400 (got {_at_cap!r})", file=sys.stderr)
    raise SystemExit(3)
AT_STOP_CAP_S = int(_at_cap)
AT_STOP_WALL_S = max(300, 2 * (AT_STOP_CAP_S + 5) + 60)
# Validated here, after the reporting-only exits (--list-tasks, --scoreboard-only), before any
# live submission (Codex review of #552).
# Tests point the runner at a local stub gateway and need no 10 s poll; production keeps the default.
_poll = os.environ.get("GATE_D_CL_POLL_S", "")
if _poll:
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", _poll) or float(_poll) <= 0:
        print(f"error: GATE_D_CL_POLL_S must be a positive number of seconds (got {_poll!r})", file=sys.stderr)
        raise SystemExit(3)
    POLL_S = float(_poll)

# Graded code runs in the same OS sandbox as gate-d/run.sh's (INFER-526): the key read below lives in
# this account's home directory, which env scrubbing alone leaves readable by absolute path. The arm
# itself runs remotely, in the gateway's cage. Checked before any submission; fail closed.
SANDBOX_TOOL = os.path.join(REPO, "gate-d", "sandbox.py")
_sandbox = os.environ.get("GATE_D_SANDBOX", "on")
if _sandbox == "on":
    _probe = subprocess.run([sys.executable, "-I", SANDBOX_TOOL, "self-test"], capture_output=True, text=True,
                            stdin=subprocess.DEVNULL)
    if _probe.returncode != 0:
        print(f"error: the grading sandbox does not hold on this host; refusing to run (INFER-526): "
              f"{_probe.stderr.strip()[-600:]}", file=sys.stderr)
        raise SystemExit(3)
    SANDBOX = _probe.stdout.strip()
elif _sandbox == "off":
    SANDBOX = "none"
    print("  [warn] GATE_D_SANDBOX=off: graded code can read this account's files", file=sys.stderr)
else:
    print(f"error: GATE_D_SANDBOX must be on or off (got {_sandbox!r})", file=sys.stderr)
    raise SystemExit(3)


def sandboxed(argv, task, home, work):
    """argv, run where only the verifier, the toolchain, this task, home and work exist, with no network."""
    if SANDBOX == "none":
        return argv
    gate_d = os.path.join(REPO, "gate-d")
    verifier = [os.path.join(gate_d, n) for n in sorted(os.listdir(gate_d)) if n.endswith((".sh", ".mjs", ".py"))]
    ro = [os.path.join(REPO, "node_modules"), os.path.join(REPO, "package.json"), task] + verifier
    return ([sys.executable, "-I", SANDBOX_TOOL, "run"] + [a for p in ro for a in ("--ro", p)]
            + ["--rw", home, "--rw", work, "--chdir", work, "--"] + argv)


# Credentials last: every configuration error above is reported as such (exit 3) before a missing
# credential file could surface as an uncaught exception (Codex review of #552).
with open(os.path.expanduser("~/.scout-maintenance.env")) as f:
    KEY = re.search(r"hs_owner_[A-Za-z0-9_-]+", f.read()).group(0)


def grading_env(home):
    """The one explicit environment for the hardening probe, at-stop and check.sh (Codex review):
    exactly GRADING_NODE_OPTIONS (never an inherited NODE_OPTIONS) and no inherited credentials."""
    return {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": home, "TMPDIR": home,
            "LANG": os.environ.get("LANG", "C"), "NODE_OPTIONS": GRADING_NODE_OPTIONS, "TSX_DISABLE_CACHE": "1"}


def hardening_works():
    """True when the grading NODE_OPTIONS take effect on this node (codegen and network off)."""
    if re.search(r"[\s'\"]", REPO):
        return False
    probe = ('let c=true;try{new Function("return 1")}catch{c=false}'
             'process.exit(c||typeof fetch!=="undefined"||typeof WebSocket!=="undefined"?1:0)')
    try:
        with tempfile.TemporaryDirectory() as home:
            return subprocess.run(["node", "-e", probe], env=grading_env(home),
                                  capture_output=True, timeout=60, stdin=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def run_capped(argv, env, cap):
    """Run in its own session and kill the whole process group at the cap: (rc or None, output)."""
    proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                            text=True, env=env, start_new_session=True)
    try:
        out, _ = proc.communicate(timeout=cap)
        return proc.returncode, out or ""
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, 9)
        except OSError:
            pass
        out, _ = proc.communicate()
        return None, out or ""


def io_gate(tdir, wdir):
    """Gate R3-io (code-battle gate-d-r3 io-gate.mjs), static and non-executing: "pass", "R3-io" for a
    violation (a model outcome) or "R3-io-error" when the gate itself cannot run (a runner failure)."""
    try:
        # The grading environment, so the gate resolves the helpers' compiler with exactly the
        # NODE_OPTIONS check.sh gets: an inherited --conditions could otherwise approve one entry
        # here while check.sh loads another (Codex round 15 on #552).
        with tempfile.TemporaryDirectory() as home:
            res = subprocess.run(["node", IO_GATE, os.path.join(REPO, "node_modules"), os.path.join(tdir, "repo"), wdir],
                                 capture_output=True, text=True, timeout=300, stdin=subprocess.DEVNULL,
                                 env=grading_env(home))
    except (OSError, subprocess.SubprocessError):
        return "R3-io-error", ""
    if res.returncode == 0:
        # Defence in depth (Codex review): naming .git in any case could reach the unscanned .git
        # directory on a case-insensitive filesystem.
        try:
            return ("R3-io", "") if git_alias_references(Path(wdir)) else ("pass", "")
        except (ExternalCorpusError, OSError):
            return "R3-io-error", ""
    # The gate's output quotes candidate-controlled text (import specifiers): it never enters a row.
    if res.returncode == 1 and any(l.startswith("FAIL[R3-io]") for l in res.stdout.splitlines()):
        return "R3-io", ""
    return "R3-io-error", ""
AT_STOP_SPEC = {
    "atStopTypecheck": ("passed", "failed"),
    "atStopVisibleTests": ("passed", "failed", "none"),
    "detectableFailureAtStop": (True, False),
}


NULL_AT_STOP = {key: None for key in AT_STOP_SPEC}


def at_stop(tdir, wdir):
    """Grader-derived verification fields (INFER-521); fails open to nulls, never affects pass/fail."""
    parsed = {}
    # The caller runs it only after the decisive scope check passed (one scope check per row, so its
    # verdict cannot diverge from a second one: Codex review of #552). A throwaway copy keeps files a
    # candidate's visible tests leave behind away from check.sh; it runs with a minimal environment:
    # no inherited credentials and a throwaway HOME (Codex review, INFER-521).
    scratch = f"{wdir}.atstop"
    # A short path for tsx's socket (gate-d/sandbox.py MAX_TMPDIR), so not next to the work dir.
    home = tempfile.mkdtemp(prefix="gdg-")
    try:
        shutil.rmtree(scratch, ignore_errors=True)
        # No .git in the copy: R3-io and the scope check never inspect it, so a module placed there
        # could otherwise be imported and executed by the visible tests (Codex review, INFER-521).
        shutil.copytree(wdir, scratch, symlinks=True, ignore=lambda d, names: [".git"] if d == wdir else [])
        env = dict(grading_env(home), AT_STOP_CAP_S=str(AT_STOP_CAP_S),
                   # at-stop.sh bounds each check by the time left before the wall below. The
                   # system-wide CLOCK_MONOTONIC, not time.monotonic(), whose origin is per process
                   # on macOS Python 3.9 (Codex round 15 on #552).
                   AT_STOP_DEADLINE=str(int(time.clock_gettime(time.CLOCK_MONOTONIC)) + AT_STOP_WALL_S),
                   # Named explicitly, never taken from the candidate-controlled node_modules link.
                   AT_STOP_TOOLCHAIN=os.path.join(REPO, "node_modules"))
        # Its own process group, killed whole at the wall cap: visible tests that hang must not
        # outlive the row even where at-stop.sh has no timeout binary (Codex review).
        rc, out = run_capped(sandboxed(["bash", "-c", 'cd "$1" && exec bash "$2" "$3" "$1" 2>/dev/null', "at-stop",
                                        scratch, AT_STOP, tdir], tdir, home, scratch), env, AT_STOP_WALL_S)
        if rc == 0:
            parsed = json.loads(out.strip() or "{}")
    except (OSError, subprocess.SubprocessError, ValueError, shutil.Error):
        parsed = {}
    finally:
        for d in (scratch, home):
            shutil.rmtree(d, ignore_errors=True)
    if not parsed:
        print("  [warn] at-stop.sh failed, timed out or printed nothing; at-stop fields are null", flush=True)
    if not isinstance(parsed, dict):
        parsed = {}
    out = {}
    for key, allowed in AT_STOP_SPEC.items():
        value = parsed.get(key)
        ok = isinstance(value, bool) if key == "detectableFailureAtStop" else value in allowed
        out[key] = value if ok else None
    return out


def seed_files(repo_dir):
    out = []
    for root, _dirs, names in os.walk(repo_dir):
        for n in sorted(names):
            p = os.path.join(root, n)
            out.append({"path": os.path.relpath(p, repo_dir),
                        "content": open(p, encoding="utf-8").read()})
    return out

if external and not hardening_works():
    # Fail closed before any task: grading candidate code needs codegen and network globals off.
    print("error: the grading hardening (no code generation from strings, no network globals) does not "
          "take effect on this node, or the checkout path holds whitespace or quotes; refusing to run",
          file=sys.stderr)
    raise SystemExit(3)
if external:
    # The I/O gate's own setup checks once, before any remote work (Codex review of #552).
    # The probe dir is also its HOME, as in run.sh, and its setup is inside the handler: a failed
    # allocation is a refusal (exit 3), not a traceback (Codex round 16).
    try:
        with tempfile.TemporaryDirectory() as empty:
            probe = subprocess.run(["node", IO_GATE, os.path.join(REPO, "node_modules"), empty, empty],
                                   capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL,
                                   env=grading_env(empty))
            probe_error = None if probe.returncode == 0 else (probe.stderr or "")[:300]
    except (OSError, subprocess.SubprocessError) as error:
        probe_error = str(error)
    if probe_error is not None:
        print(f"error: the R3-io gate cannot run on this checkout: {probe_error}", file=sys.stderr)
        raise SystemExit(3)
done = set()
if os.path.exists(RESULTS):
    with open(RESULTS) as f:
        for line in f:
            if not line.strip():
                continue
            try:
                prior = json.loads(line)
            except json.JSONDecodeError:
                continue
            prior_revision = prior.get("corpusRevision", "gate-d-r1")
            if prior_revision == corpus_revision and current_row(prior):
                done.add(prior["id"])

for tid in task_ids:
    if only and tid != only:
        continue
    if tid in done:
        print(f"[{tid}] already done — skip", flush=True)
        continue
    tdir = os.path.join(TASKS, tid)
    if external:
        try:
            # Also refuses a malformed `edit` list, on the digest-verified bytes, before remote work.
            task_meta = verify_external_task(Path(TASKS), ext_manifest, tid, include_holdout)
        except (ExternalCorpusError, OSError, ValueError) as error:  # ValueError: e.g. an unencodable file name
            print(f"FATAL[{tid}]: the external task failed its manifest check; no row written: {error}", file=sys.stderr)
            raise SystemExit(9)
    else:
        task_meta = task_metadata(tid)
    instr = open(os.path.join(tdir, "INSTRUCTION.md"), encoding="utf-8").read()
    files = seed_files(os.path.join(tdir, "repo"))
    row = {
        "id": tid,
        "corpusRevision": corpus_revision,
        "taskRevision": task_meta["taskRevision"],
        "holdout": task_meta["holdout"],
        "n_seed_files": len(files),
        "sandbox": SANDBOX,
    }
    if external:
        row.update({k: task_meta.get(k) for k in ("family", "split", "trap")})
        row.update(NULL_AT_STOP, io_gate=None)  # stable schema, also on start-refused rows
    t0 = time.time()
    try:
        start = mcp("code_loop_start", {"instruction": instr, "files": files,
                                        "caps": {"wall_s": WALL_S}})
    except Exception as e:
        start = {"refusal": "transport", "message": str(e)[:200]}
    if "work_id" not in start:
        if external:
            # Even a refused start writes a row under this digest: re-verify first (Codex review).
            try:
                if verify_external_task(Path(TASKS), ext_manifest, tid, include_holdout) != task_meta:
                    raise ExternalCorpusError("its identity differs from the one recorded before submission")
            except (ExternalCorpusError, OSError) as error:
                print(f"FATAL[{tid}]: the external task changed during a refused start; no row written: {error}",
                      file=sys.stderr)
                raise SystemExit(9)
        row.update(status="start-refused", detail=json.dumps(start)[:300],
                   passed=False, wall_s=round(time.time() - t0, 1))
        print(f"[{tid}] START REFUSED: {row['detail']}", flush=True)
        with open(RESULTS, "a") as f:
            f.write(json.dumps(row) + "\n")
        continue
    wid = start["work_id"]
    status = "running"
    while time.time() - t0 < DEADLINE_S:
        # Never sleep past the deadline, whatever GATE_D_CL_POLL_S says (Codex review of #552).
        time.sleep(max(0.0, min(POLL_S, DEADLINE_S - (time.time() - t0))))
        try:
            status = mcp("code_loop_status", {"work_id": wid}).get("status", "?")
        except Exception:
            status = "?"
        if status not in ("running", "?"):
            break
    res = mcp("code_loop_result", {"work_id": wid})
    row.update(status=res.get("status"), usage=res.get("usage"),
               detail=(res.get("detail") or "")[:200],
               summary=(res.get("summary") or "")[:150])
    if external:
        # Re-verify before grading reads the task (seed copy, oracle, structural check): a task
        # regenerated while the remote loop ran must never be graded at all (Codex review).
        try:
            if verify_external_task(Path(TASKS), ext_manifest, tid, include_holdout) != task_meta:
                raise ExternalCorpusError("its identity differs from the one recorded before submission")
        except (ExternalCorpusError, OSError) as error:
            print(f"FATAL[{tid}]: the external task changed while the code loop ran; not graded, no row written: {error}",
                  file=sys.stderr)
            raise SystemExit(9)
    # grade: pristine seed copy + own git root (run.sh discipline) + apply + check.sh
    wdir = os.path.join(WORKROOT, tid)
    shutil.rmtree(wdir, ignore_errors=True)
    shutil.copytree(os.path.join(tdir, "repo"), wdir)
    # check.sh's G0-toolchain gate requires the harness-owned node_modules link (run.sh does the same).
    os.symlink(os.path.join(REPO, "node_modules"), os.path.join(wdir, "node_modules"))
    for c in (["git", "init", "-q", "."], ["git", "add", "-A"],
              ["git", "-c", "user.email=g@d", "-c", "user.name=gd", "commit", "-qm", "seed"]):
        sh(c, cwd=wdir)
    diff = res.get("diff") or ""
    if diff.strip():
        dpath = os.path.join(wdir, ".cl.patch")
        open(dpath, "w").write(diff)
        ap = sh(["git", "apply", "--whitespace=nowarn", ".cl.patch"], cwd=wdir)
        os.remove(dpath)
        row["applied"] = ap.returncode == 0
        if ap.returncode != 0:
            row["apply_err"] = (ap.stderr or "")[:200]
    else:
        row["applied"] = False
        row["apply_err"] = "empty diff"
    # External corpora: a row passes only if the scope check, gate R3-io AND check.sh pass, in the
    # order and precedence of gate-d/run.sh (INFER-529). The non-executing scope check runs first: a
    # FIFO, socket or device in the workspace (SpecialWorkspaceFile) would block any later read, so it
    # is a G0-files model outcome and nothing else inspects the workspace; a scope check that cannot
    # run is a runner failure (grade-error) that wins over every model outcome, R3-io included.
    # Why not keep R3-io first (the #537 order): a row whose scope check could not run was then
    # scored as an R3-io model failure, which run.sh never does.
    scope, special_file = None, False
    if external:
        try:
            scope = "G0-files" if scope_violations(Path(tdir), Path(wdir)) else None
        except SpecialWorkspaceFile:
            scope, special_file = "G0-files", True
        except (ValueError, OSError, TypeError):
            scope = "grade-error"
        if scope is not None:
            row["scope"] = scope
    # The static gate runs before any candidate code (at-stop's visible tests included) executes, so
    # nothing runs for a workspace whose modules could reach files, processes or the module loader.
    io_verdict = "pass"
    if external and not special_file:
        io_verdict, _ = io_gate(tdir, wdir)
        row["io_gate"] = io_verdict
    if external:
        if io_verdict == "pass" and scope is None:
            row.update(at_stop(tdir, wdir))  # before check.sh stages the hidden oracle
        else:
            print(f"  [warn] {'scope ' + scope if scope else 'gate ' + io_verdict}; at-stop.sh not run and its fields are null", flush=True)
    if io_verdict != "pass" or scope is not None:
        row["check_exit"] = None
        # Precedence as in run.sh: R3-io-error > grade-error > special file > R3-io > G0-files.
        if io_verdict == "R3-io-error" or scope == "grade-error" or special_file:
            row["check_tail"] = "R3-io-error" if io_verdict == "R3-io-error" else scope
        else:
            row["check_tail"] = io_verdict if io_verdict != "pass" else scope
        row["passed"] = False
    else:
        # Bounded per process group: an oracle stuck in candidate code cannot stall the run.
        if external:
            with tempfile.TemporaryDirectory() as home:
                rc, out = run_capped(sandboxed(["bash", CHECK, tdir, wdir], tdir, home, wdir), grading_env(home), GRADE_CAP_S)
        elif SANDBOX == "none":
            rc, out = run_capped(["bash", CHECK, tdir, wdir], CHILD_ENV, 300)
        else:
            # The bundled corpora keep their Node options (none); only credentials leave the environment.
            with tempfile.TemporaryDirectory() as home:
                env = {k: v for k, v in grading_env(home).items() if k not in ("NODE_OPTIONS", "TSX_DISABLE_CACHE")}
                rc, out = run_capped(sandboxed(["bash", CHECK, tdir, wdir], tdir, home, wdir), env, 300)
            if rc in GRADER_START_FAILURES:
                print(f"FATAL[{tid}]: the grading sandbox could not start; no row written: {out[-300:]}", file=sys.stderr)
                raise SystemExit(3)
        row["check_exit"] = rc
        if rc is None:
            row["check_timeout"] = True
        elif external and rc in GRADER_START_FAILURES:
            # timeout or bash could not start the grader: a runner failure, not a completed task.
            row["scope"] = "grade-error"
        if external:
            # Content-blind: only the failing gate id, never candidate-controlled test output.
            gate = re.search(r"FAIL\[([^\]]+)\]", out)
            row["check_tail"] = gate.group(1) if gate else ("pass" if rc == 0 else "check-fail")
        else:
            row["check_tail"] = out[-300:]
        row["passed"] = row.get("applied", False) and rc == 0
    row["wall_s"] = round(time.time() - t0, 1)
    if external:
        try:
            if verify_external_task(Path(TASKS), ext_manifest, tid, include_holdout) != task_meta:
                raise ExternalCorpusError("its identity differs from the one recorded before the run")
        except (ExternalCorpusError, OSError) as error:
            print(f"FATAL[{tid}]: the external task changed during the run; no row written: {error}", file=sys.stderr)
            raise SystemExit(9)
    print(f"[{tid}] {'PASS' if row['passed'] else 'FAIL'} "
          f"(loop={row['status']}, check_exit={row['check_exit']}, {row['wall_s']}s)", flush=True)
    with open(RESULTS, "a") as f:
        f.write(json.dumps(row) + "\n")

# scoreboard
if not only:
    raise SystemExit(print_scoreboard(require_complete=True))
