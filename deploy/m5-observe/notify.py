#!/usr/bin/python3 -I
"""Push critical M5 observer alerts to the owner (INFER-616). Runbook: docs/m5-observe.md.

The collector (collect.py) stays network-free; this separate, unprivileged oneshot reads what it
wrote (alerts.jsonl, snapshot.json) and sends the owner one short message per run through
Ratatoskr's authenticated tailnet-only /api/send endpoint, the same channel as the autonomy hook
(deploy/autonomy-notify.sh).

What is sent: "raised" transitions of severity critical (an exposed tailnet listener, an
unsupervised model server or GPU user, low memory, an OOM kill) and the later "cleared" transition
of each alert that was sent. The text is the observer's own alert text, which is content-blind
(program, pid, user, unit, port; argv values are never stored by the collector).

Delivery is at least once: the cursor advances only after Ratatoskr accepts the message. A run
sends at most one message; a backlog older than MAX_AGE_S is summarized as a count instead.

The credential comes from systemd LoadCredential (file "ratatoskr" in $CREDENTIALS_DIRECTORY,
lines RATATOSKR_SEND_API_KEY=… and RATATOSKR_OWNER_CHAT_ID=…, optional NOTIFY_URL=…). It is never
put on a command line, logged or written to the state directory.
"""
import argparse
import datetime
import json
import os
import stat
import sys
import urllib.error
import urllib.request

DEFAULT_URL = "http://huginmunin:3034/api/send"
STATE_LIMIT = 1 << 20
READ_LIMIT = 16 << 20
MAX_LINES = 10          # alert lines in one message; the rest are counted
MAX_TEXT = 3000         # bytes of message text, as the autonomy hook
MAX_AGE_S = 6 * 3600    # older unsent events are only counted
MAX_SENT_KEYS = 500     # remembered sent alerts (for their "cleared" message)
PREFIX = "M5[observe]"


def read_regular(path, limit):
    """A regular file read without following a symlink, bounded; None if absent or unusable."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
            return None
        with os.fdopen(fd, "rb") as f:
            fd = None
            return f.read(limit + 1).decode("utf-8", "replace")
    finally:
        if fd is not None:
            os.close(fd)


def write_atomic(path, text):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def parse_time(t):
    try:
        return datetime.datetime.strptime(t, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()
    except (TypeError, ValueError):
        return None


def clean(text, n=300):
    """One printable line, bounded."""
    s = "".join(c if c.isprintable() else "?" for c in str(text))
    return s if len(s) <= n else s[: n - 1] + "…"


def load_credential(cred_dir):
    """{key, chat, url} from the LoadCredential file, or None with a reason."""
    if not cred_dir:
        return None, "no CREDENTIALS_DIRECTORY (run from the unit)"
    text = read_regular(os.path.join(cred_dir, "ratatoskr"), 64 << 10)
    if text is None:
        return None, "credential file 'ratatoskr' missing or unreadable"
    vals = {}
    for line in text.splitlines():
        k, sep, v = line.partition("=")
        if sep:
            vals[k.strip()] = v.strip().strip('"').strip("'")
    key, chat = vals.get("RATATOSKR_SEND_API_KEY", ""), vals.get("RATATOSKR_OWNER_CHAT_ID", "")
    if not key or not chat.lstrip("-").isdigit():
        return None, "credential needs RATATOSKR_SEND_API_KEY and a numeric RATATOSKR_OWNER_CHAT_ID"
    url = vals.get("NOTIFY_URL") or DEFAULT_URL
    if not url.startswith(("http://", "https://")):
        return None, "NOTIFY_URL must be http(s)"
    return {"key": key, "chat": int(chat), "url": url}, None


def send(cred, text, timeout=10):
    body = json.dumps({"chat_id": cred["chat"], "text": text}).encode()
    req = urllib.request.Request(cred["url"], data=body, method="POST", headers={
        "Authorization": "Bearer " + cred["key"], "content-type": "application/json"})
    # No proxy: the endpoint is on the tailnet, and the key must not go anywhere else.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as r:
        if not 200 <= r.status < 300:
            raise urllib.error.HTTPError(cred["url"], r.status, "status %d" % r.status, None, None)


def load_state(path):
    text = read_regular(path, STATE_LIMIT)
    if text is None:
        return None
    try:
        st = json.loads(text)
    except ValueError:
        return None
    if not isinstance(st, dict) or not isinstance(st.get("cursor"), str) or not isinstance(st.get("sent"), dict):
        return None
    return st


def read_events(obs_dir):
    """Every complete record of alerts.jsonl, in file order (a torn last line is skipped)."""
    text = read_regular(os.path.join(obs_dir, "alerts.jsonl"), READ_LIMIT) or ""
    events = []
    for line in text.split("\n"):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if isinstance(e, dict) and isinstance(e.get("time"), str) and isinstance(e.get("key"), str):
            events.append(e)
    return events


def current_critical(obs_dir):
    """Critical alerts of the latest snapshot: the first run reports these instead of history."""
    text = read_regular(os.path.join(obs_dir, "snapshot.json"), READ_LIMIT)
    try:
        snap = json.loads(text) if text else {}
    except ValueError:
        snap = {}
    gen = snap.get("generated_at") if isinstance(snap, dict) else None
    alerts = snap.get("alerts") if isinstance(snap, dict) else None
    if not isinstance(gen, str) or not isinstance(alerts, list):
        return None, []
    return gen, [a for a in alerts if isinstance(a, dict) and a.get("severity") == "critical"
                 and isinstance(a.get("key"), str)]


def plan(obs_dir, state, now):
    """(message lines, new state) for this run; lines empty when nothing is to be sent."""
    if state is None:
        gen, crit = current_critical(obs_dir)
        if gen is None:
            return [], None  # nothing collected yet: try again next run
        lines = ["CRITICAL now: " + clean(a.get("text", a["key"])) for a in crit]
        sent = {a["key"]: gen for a in crit}
        return lines, {"cursor": gen, "sent": sent}
    cursor = state["cursor"]
    sent = dict(state["sent"])
    fresh = [e for e in read_events(obs_dir) if e["time"] > cursor]
    if not fresh:
        return [], state
    lines, stale = [], 0
    for e in fresh:
        if e.get("event") == "raised" and e.get("severity") == "critical":
            t = parse_time(e["time"])
            if t is not None and now - t > MAX_AGE_S:
                stale += 1
                continue
            lines.append("CRITICAL: " + clean(e.get("text", e["key"])))
            sent[e["key"]] = e["time"]
        elif e.get("event") == "cleared" and e["key"] in sent:
            lines.append("cleared: " + clean(e.get("text") or e["key"]))
            del sent[e["key"]]
    if stale:
        lines.insert(0, "%d older critical alert(s) not sent (over %d h old)" % (stale, MAX_AGE_S // 3600))
    if len(sent) > MAX_SENT_KEYS:
        sent = dict(sorted(sent.items(), key=lambda kv: kv[1])[-MAX_SENT_KEYS:])
    return lines, {"cursor": max(e["time"] for e in fresh), "sent": sent}


def render(lines, host):
    head = "%s %s:" % (PREFIX, host)
    body = lines[:MAX_LINES]
    if len(lines) > MAX_LINES:
        body.append("…and %d more (host_snapshot view=alerts)" % (len(lines) - MAX_LINES))
    text = "\n".join([head] + body)
    return text if len(text.encode()) <= MAX_TEXT else text.encode()[: MAX_TEXT - 3].decode("utf-8", "ignore") + "…"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--observer", default="/var/lib/m5-observe")
    ap.add_argument("--state", default="/var/lib/m5-observe-notify")
    ap.add_argument("--test", action="store_true", help="send one test message and exit")
    ap.add_argument("--dry-run", action="store_true", help="print the message instead of sending it")
    ap.add_argument("--now", type=float, default=None)
    a = ap.parse_args()
    host = clean(os.uname().nodename, 40)
    cred = None
    if not a.dry_run:
        cred, why = load_credential(os.environ.get("CREDENTIALS_DIRECTORY", ""))
        if cred is None:
            print("<3>m5-observe-notify: " + why, flush=True)
            return 2
    if a.test:
        try:
            send(cred, "%s %s: notifier installed; critical observer alerts will be sent here." % (PREFIX, host))
        except (OSError, urllib.error.URLError) as e:
            print("<3>m5-observe-notify: test send failed: %s" % clean(type(e).__name__ + " " + str(e), 200), flush=True)
            return 1
        print("test message sent", flush=True)
        return 0
    state_path = os.path.join(a.state, "state.json")
    state = load_state(state_path)
    now = a.now if a.now is not None else datetime.datetime.now(datetime.timezone.utc).timestamp()
    lines, new_state = plan(a.observer, state, now)
    if new_state is None:
        print("<4>m5-observe-notify: no observer snapshot yet", flush=True)
        return 0
    if lines:
        text = render(lines, host)
        if a.dry_run:
            print(text)
            return 0
        try:
            send(cred, text)
        except (OSError, urllib.error.URLError) as e:
            # The cursor stays: the next run sends these again.
            print("<3>m5-observe-notify: send failed, will retry: %s" % clean(type(e).__name__ + " " + str(e), 200), flush=True)
            return 1
        print("<5>m5-observe-notify: sent %d line(s)" % len(lines), flush=True)
    if not a.dry_run and new_state != state:
        write_atomic(state_path, json.dumps(new_state, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
