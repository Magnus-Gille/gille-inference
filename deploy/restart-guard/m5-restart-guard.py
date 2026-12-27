#!/usr/bin/python3 -I
"""Planned restarts on the M5 without interrupting work (INFER-681). Docs: docs/m5-restart-guard.md.

  update   (root, every minute) publish what waits for a restart and whether the M5 is busy;
           after REQUEST_AFTER_S on old libraries, set the standard reboot-required flag
  allow    exit 0 when the published state is fresh, 1 otherwise (ExecCondition of Brokkr's nightly job)
  status   print the published state
  deps     list services whose restart would also restart a protected service

It never restarts or stops anything. The restart itself is Brokkr's guarded reboot (ADR-009), which
this holds in report mode while the M5 is busy. Whatever cannot be read counts as busy.
"""

import argparse
import fnmatch
import json
import os
import re
import stat
import subprocess
import sys
import time

SCHEMA = "m5-restart-guard/v1"
RUN = "/run/m5-restart-guard"
STATE = RUN + "/state.json"
BROKKR_ENV = RUN + "/brokkr.env"
MEMORY = "/var/lib/m5-restart-guard/memory.json"
ACTIVITY = "/run/home-gateway/activity.json"
ACTIVITY_SCHEMA = "home-gateway-activity/v1"
FLAG = "/run/reboot-required"
FLAG_PKG = "m5-restart-guard"

DAY = 86400
REQUEST_AFTER_S = 3 * DAY   # old libraries this long: ask for the nightly restart
LIMIT_S = 7 * DAY           # m5-observe warns after this
QUIET_S = 15 * 60           # no inference for this long before the M5 counts as idle
ACTIVITY_MAX_AGE_S = 90     # the gateway writes every 15 s
STATE_MAX_AGE_S = 180       # this program runs every minute
SCAN_EVERY_S = 3600
SCAN_RETRY_S = 600          # after a scan that failed
SCAN_TIMEOUT_S = 100        # with the minute between runs, still within STATE_MAX_AGE_S

# Long-running services excluded in deploy/needrestart/90-inference.conf. Their age asks for a restart.
PROTECTED = ("home-gateway.service", "llama-swap.service", "gille-eval-cpu@*.service")
# Excluded in 90-agent-sessions.conf. Shown and warned about, but a restart ends an open conversation,
# so their age alone never asks for one.
AGENTS = ("claude-rc.service", "claude-rc-*.service", "agy-rc-*.service")
# Work that a restart would interrupt, whether or not the gateway sees it.
BUSY_UNITS = ("gille-evals@*.service", "gille-evals-fetch.service", "canary-*.service", "gate-b-*.service",
              "roster-*.service", "gille-gpu-*.service", "m5job-*.service", "krutrok-render-*.service",
              "krutrok-gpufence-*.service")
UNIT_RE = re.compile(r"^[A-Za-z0-9@_.\\:-]{1,200}\.service$")
MAINTENANCE = ("off", "guest", "exclusive")


class Host:
    def __init__(self, root="", bindir=None, now=None):
        self.root = root.rstrip("/")
        self.path = bindir or "/usr/sbin:/usr/bin:/sbin:/bin"
        self._now = now

    def now(self):
        return time.time() if self._now is None else self._now

    def p(self, path):
        return self.root + path

    def run(self, argv, timeout):
        """(exit code, stdout); a missing program or a timeout gives (None, ""). Errors go to the journal."""
        env = {"PATH": self.path, "LC_ALL": "C", "HOME": "/", "DEBIAN_FRONTEND": "noninteractive"}
        try:
            r = subprocess.run(["/usr/bin/env", *argv], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               timeout=timeout)
        except (OSError, subprocess.SubprocessError):
            return None, ""
        return r.returncode, r.stdout.decode("utf-8", "replace")

    def read_json(self, path):
        """A bounded regular file as a JSON object, or None."""
        try:
            fd = os.open(self.p(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return None
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > 262144:
                return None
            doc = json.loads(os.read(fd, 262145))
        except (OSError, ValueError, RecursionError):
            return None
        finally:
            os.close(fd)
        return doc if isinstance(doc, dict) else None

    def write(self, path, text, mode):
        tmp = self.p(path) + ".tmp"
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, self.p(path))


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def matches(unit, patterns):
    return any(fnmatch.fnmatchcase(unit, p) for p in patterns)


def gateway_busy(host):
    """Why the gateway is not idle, as fixed codes. A stopped gateway has nothing to interrupt."""
    rc, out = host.run(["systemctl", "show", "-p", "ActiveState", "--value", "home-gateway.service"], 15)
    if rc == 0 and out.strip() in ("inactive", "failed"):
        return []
    a = host.read_json(ACTIVITY)
    now_ms = host.now() * 1000
    if (a is None or a.get("schema") != ACTIVITY_SCHEMA
            or not all(is_int(a.get(k)) for k in ("written_at_ms", "started_at_ms", "inflight", "queued"))
            or not (a.get("last_inference_at_ms") is None or is_int(a["last_inference_at_ms"]))
            or not isinstance(a.get("model_hold"), bool) or a.get("maintenance") not in MAINTENANCE
            or not -5000 <= now_ms - a["written_at_ms"] <= ACTIVITY_MAX_AGE_S * 1000):
        return ["gateway-unknown"]
    why = []
    if a["inflight"] != 0 or a["queued"] != 0:
        why.append("requests")
    if a.get("async_jobs") != 0:  # null: a job store could not be read
        why.append("async-jobs")
    # A gateway that has just started does not know what ran before it.
    last = a["started_at_ms"] if a["last_inference_at_ms"] is None else a["last_inference_at_ms"]
    if now_ms - last < QUIET_S * 1000:
        why.append("recent-inference")
    if a["model_hold"]:
        why.append("model-hold")
    if a["maintenance"] != "off":
        why.append("maintenance-" + a["maintenance"])
    return why


def units_busy(host):
    rc, out = host.run(["systemctl", "list-units", "--type=service", "--all", "--plain", "--no-legend", "--full",
                        *BUSY_UNITS], 15)
    if rc != 0:
        return ["units-unknown"]
    why = []
    for line in out.splitlines():
        f = line.split()
        if len(f) >= 4 and UNIT_RE.match(f[0]) and f[2] not in ("inactive", "failed"):
            why.append("unit:" + f[0])
    return sorted(why)[:20]


def scan(host):
    """Services that still map a replaced library, from needrestart in list mode, or None."""
    rc, out = host.run(["needrestart", "-b", "-l", "-r", "l"], SCAN_TIMEOUT_S)
    lines = out.splitlines()
    # Its version line comes first: without it, no list means "failed", not "nothing to restart".
    if rc != 0 or not any(x.startswith("NEEDRESTART-VER:") for x in lines):
        print("needrestart did not list services (%s)" % ("no answer" if rc is None else "exit %d" % rc), file=sys.stderr)
        return None
    units = {x.split(":", 1)[1].strip() for x in lines if x.startswith("NEEDRESTART-SVC:")}
    return sorted(u for u in units if UNIT_RE.match(u) and matches(u, PROTECTED + AGENTS))


def boot_id(host):
    try:
        with open(host.p("/proc/sys/kernel/random/boot_id")) as f:
            return f.read(64).strip()
    except OSError:
        return ""


def load_memory(host, boot):
    """What must outlive one run. A reboot restarted everything, so it starts over."""
    m = host.read_json(MEMORY) or {}
    if m.get("boot_id") != boot or not isinstance(m.get("since"), dict):
        m = {}
    since = {u: t for u, t in m.get("since", {}).items() if UNIT_RE.match(u) and is_int(t)}
    return {
        "boot_id": boot,
        "started_at": m["started_at"] if is_int(m.get("started_at")) else None,
        "since": since,
        "flag_ours": m.get("flag_ours") is True,
        "flag_since": m["flag_since"] if is_int(m.get("flag_since")) else None,
        "scan_at": m["scan_at"] if is_int(m.get("scan_at")) else None,
        "tried_at": m["tried_at"] if is_int(m.get("tried_at")) else None,
    }


def request_restart(host):
    """Set the flag that Ubuntu's own packages set, naming this program as the reason. True if it was not set."""
    pkgs = host.p(FLAG + ".pkgs")
    fd = os.open(pkgs, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "r+") as f:
        text = f.read(1 << 20)
        if FLAG_PKG not in text.splitlines():
            f.write(("" if not text or text.endswith("\n") else "\n") + FLAG_PKG + "\n")
    if not os.path.lexists(host.p(FLAG)):
        host.write(FLAG, "*** System restart required ***\n", 0o644)
        return True
    return False


def withdraw_restart(host, flag_ours):
    """Nothing waits any more, for example after a deploy: take back this program's request, never another's."""
    pkgs = host.p(FLAG + ".pkgs")
    try:
        fd = os.open(pkgs, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return
    with os.fdopen(fd) as f:
        names = f.read(1 << 20).splitlines()
    if FLAG_PKG not in names:
        return
    others = [n for n in names if n != FLAG_PKG]
    if others:
        host.write(FLAG + ".pkgs", "\n".join(others) + "\n", 0o644)
        return
    os.unlink(pkgs)
    if flag_ours and os.path.lexists(host.p(FLAG)):
        os.unlink(host.p(FLAG))


def update(host):
    now = int(host.now())
    mem = load_memory(host, boot_id(host))
    mem["started_at"] = min(mem["started_at"] or now, now)
    wait = SCAN_EVERY_S if mem["scan_at"] == mem["tried_at"] else SCAN_RETRY_S
    # A clock set back must not stop the scans.
    if mem["tried_at"] is None or not 0 <= now - mem["tried_at"] < wait:
        mem["tried_at"] = now
        units = scan(host)
        if units is not None:
            mem["scan_at"] = now
            mem["since"] = {u: min(mem["since"].get(u, now), now) for u in units}
    due = any(matches(u, PROTECTED) and now - t >= REQUEST_AFTER_S for u, t in mem["since"].items())
    failed = False
    try:
        if due:
            mem["flag_ours"] = request_restart(host) or mem["flag_ours"]
        else:
            withdraw_restart(host, mem["flag_ours"])
            mem["flag_ours"] = False
    except OSError as e:
        failed = True
        print("cannot change the reboot-required flag: %s" % e.__class__.__name__, file=sys.stderr)
    flagged = os.path.lexists(host.p(FLAG))
    mem["flag_since"] = (min(mem["flag_since"] or now, now)) if flagged else None
    now = int(host.now())  # the scan took time; the state is as old as the checks below
    busy = gateway_busy(host) + units_busy(host)
    host.write(MEMORY, json.dumps(mem) + "\n", 0o600)
    # The order matters: the state that `allow` calls fresh never comes before the mode that goes with it.
    host.write(BROKKR_ENV, "# m5-restart-guard: idle\n" if not busy else "BROKKR_GUARDED_REBOOT_MODE=report\n", 0o644)
    host.write(STATE, json.dumps({
        "schema": SCHEMA,
        "generated_at": now,
        "busy": busy,
        "deferred": [{"unit": u, "since": t, "requests_restart": matches(u, PROTECTED)}
                     for u, t in sorted(mem["since"].items())],
        "reboot_required_since": mem["flag_since"],
        "restart_due": due,
        "started_at": mem["started_at"],
        "scan_at": mem["scan_at"],
        "limit_s": LIMIT_S,
    }) + "\n", 0o644)
    return 1 if failed else 0


def fresh_state(host):
    s = host.read_json(STATE)
    if s is None or s.get("schema") != SCHEMA or not is_int(s.get("generated_at")) or not isinstance(s.get("busy"), list):
        return None
    return s if -5 <= host.now() - s["generated_at"] <= STATE_MAX_AGE_S else None


def allow(host):
    s = fresh_state(host)
    if s is None:
        print("m5-restart-guard: no fresh state, so tonight's restart check is skipped")
        return 1
    print("m5-restart-guard: " + ("busy (%s), report mode" % ", ".join(map(str, s["busy"])) if s["busy"] else "idle"))
    return 0


def status(host):
    s = fresh_state(host)
    if s is None:
        print("no fresh state (is m5-restart-guard.timer active?)")
        return 1
    age = lambda t: "%.1f days" % ((host.now() - t) / DAY)
    print("now: " + ("busy: " + ", ".join(s["busy"]) if s["busy"] else "idle"))
    for d in s["deferred"]:
        print("old libraries: %s for %s" % (d["unit"], age(d["since"])))
    if s["reboot_required_since"] is not None:
        print("restart pending for %s" % age(s["reboot_required_since"]))
    if s["scan_at"] is None:
        print("last library scan: never (see journalctl -u m5-restart-guard)")
        return 1
    print("last library scan: %s ago" % age(s["scan_at"]))
    return 0


def deps(host):
    """needrestart restarts services that are not excluded; systemd passes that on along these links."""
    bad = False
    for unit in ("home-gateway.service", "llama-swap.service"):
        rc, out = host.run(["systemctl", "show", "-p", "Requires", "-p", "Requisite", "-p", "BindsTo", "-p", "PartOf", unit], 15)
        if rc != 0:
            print("cannot read the dependencies of " + unit)
            bad = True
            continue
        names = {n for line in out.splitlines() if "=" in line for n in line.split("=", 1)[1].split()}
        for n in sorted(names):
            if n.endswith(".service") and not matches(n, PROTECTED) and not re.match(r"^user@\d+\.service$", n):
                print("%s restarts together with %s, which needrestart may restart" % (unit, n))
                bad = True
    if not bad:
        print("ok: no other service takes a protected one down with it")
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser(description="Planned restarts on the M5 (INFER-681)")
    ap.add_argument("command", choices=("update", "allow", "status", "deps"))
    ap.add_argument("--root", default="", help="test seam: read and write below this directory")
    ap.add_argument("--bin", help="test seam: PATH for the programs it runs")
    ap.add_argument("--now", type=float, help="test seam: epoch seconds")
    a = ap.parse_args()
    return {"update": update, "allow": allow, "status": status, "deps": deps}[a.command](Host(a.root, a.bin, a.now))


if __name__ == "__main__":
    sys.exit(main())
