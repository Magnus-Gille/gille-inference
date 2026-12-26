#!/usr/bin/python3 -I
"""Push critical M5 observer alerts to the owner (INFER-616). Runbook: docs/m5-observe.md.

The collector (collect.py) stays network-free; this separate, unprivileged oneshot reads the
snapshot it wrote (snapshot.json, replaced atomically each minute) and sends the owner one short
message per run through Ratatoskr's authenticated tailnet-only /api/send endpoint, the same channel
as the autonomy hook (deploy/autonomy-notify.sh).

It diffs the snapshot's critical alerts against what it already sent (state.json): a critical
alert not sent yet is pushed, also one that was raised earlier as a warning and became critical
(an alert key does not carry its severity); a sent alert that is no longer in the snapshot is
pushed as cleared (an alert that dips back to a warning stays "sent" until it disappears, so a value
hovering at a threshold is reported once, not every minute). No log cursor is involved, so a torn read, a log rewrite or a clock step cannot
make it skip an alert; a critical that appears and clears between two runs (about a minute) is not
seen. A snapshot that is missing or stale once state exists is itself pushed as critical
("observer-stale"), so a dead observer is not silent. The text is the observer's own alert text, which is content-blind (program, pid, user,
unit, port; argv values are never stored by the collector).

A sent alert counts as cleared only after it has been gone for CLEAR_AFTER_S: one that comes back
sooner sends nothing, so a flapping alert is one message (INFER-601). A warning listed for
WARN_AFTER_S is pushed once too, in at most one warning digest per WARN_EVERY_S; its end is not.

Delivery is at least once: the state is written only after Ratatoskr accepts the message. The
first run (no state) always sends a message, also when nothing is critical, so the install proves
the credential and the sandboxed route.

The credential comes from systemd LoadCredential (file "ratatoskr" in $CREDENTIALS_DIRECTORY,
lines RATATOSKR_SEND_API_KEY=… and RATATOSKR_OWNER_CHAT_ID=…, optional M5_OBSERVE_NOTIFY_URL=…). It is never
put on a command line, logged or written to the state directory.
"""
import argparse
import datetime
import http.client
import json
import os
import stat
import sys
import tempfile
import urllib.error
import urllib.request

DEFAULT_URL = "http://huginmunin:3034/api/send"
STATE_LIMIT = 1 << 20
PENDING_BYTES = STATE_LIMIT // 2  # the rest of the state (sent keys) stays well below the other half
READ_LIMIT = 16 << 20
MAX_LINES = 10          # alert lines in one message; the rest are counted
MAX_TEXT = 3000         # bytes of message text, as the autonomy hook
MAX_SENT_KEYS = 2000    # remembered sent alerts (for their "cleared" message)
STALE_S = 300           # an older snapshot is not trusted for clears or raises
CLEAR_AFTER_S = 600     # a sent alert must be gone this long before "cleared" goes out
WARN_AFTER_S = 1800     # a warning must have been listed this long before it is pushed
WARN_EVERY_S = 3600     # at most one digest of such warnings per this many seconds
MAX_TRACKED = 200       # keys in each of the two timers (`gone`, `warn`); they share STATE_LIMIT
DIGEST_BYTES = 2700     # of an owed digest: with the header and the count it fits MAX_TEXT alone
MORE_WARNINGS = "…and %d more lasting warning(s) (host_snapshot view=alerts)"
STALE_KEY = "observer-stale"
REINSTALL_MARKER = "reinstalled"  # see install.sh
PREFIX = "M5[observe]"
MORE_LINE = "…and %d more, sent next run (host_snapshot view=alerts)"
# Counts reports, not distinct alerts: a critical rejected by a full queue on several failed sends
# is counted once per attempt (Codex r4 on #641).
DOWNGRADED = " (now below critical)"
DROPPED_LINE = "…%d critical alert report(s) over the queue limit were not kept (host_snapshot view=alerts)"
SEND_ERRORS = (OSError, urllib.error.URLError, http.client.HTTPException, ValueError)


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
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".state.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def parse_time(t):
    try:
        return datetime.datetime.strptime(t, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()
    except (TypeError, ValueError):
        return None


def clean(text, n=300):
    """One printable line, bounded."""
    s = "".join(c if c.isprintable() else "?" for c in str(text))
    return s if len(s) <= n else s[: n - 1] + "…"


def make_undumpable():
    """No core dump and no same-uid ptrace of this process from here on (INFER-631).

    LimitCORE=0 alone still lets the kernel hand a crash to a piped core_pattern handler; a
    non-dumpable process is not dumped while fs.suid_dumpable is 0 and is otherwise dumped only as
    root-owned. Checked back with PR_GET_DUMPABLE: the key is not read unless it holds.
    """
    import ctypes
    PR_GET_DUMPABLE, PR_SET_DUMPABLE = 3, 4
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
        return libc.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) == 0
    except (OSError, AttributeError):
        return False


def load_credential(cred_dir):
    """{key, chat, url} from the LoadCredential file, or None with a reason."""
    if not cred_dir:
        return None, "no CREDENTIALS_DIRECTORY (run from the unit)"
    if not make_undumpable():
        return None, "cannot make the notifier non-dumpable; the credential was not read"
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
    url = vals.get("M5_OBSERVE_NOTIFY_URL") or DEFAULT_URL
    if not url.startswith(("http://", "https://")):
        return None, "M5_OBSERVE_NOTIFY_URL must be http(s)"
    return {"key": key, "chat": int(chat), "url": url}, None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would resend the bearer key to another location: refuse it."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def send(cred, text, timeout=10):
    body = json.dumps({"chat_id": cred["chat"], "text": text}).encode()
    req = urllib.request.Request(cred["url"], data=body, method="POST", headers={
        "Authorization": "Bearer " + cred["key"], "content-type": "application/json"})
    # No proxy and no redirects: the endpoint is on the tailnet, and the key must go nowhere else.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(req, timeout=timeout) as r:
        if not 200 <= r.status < 300:
            raise urllib.error.HTTPError(cred["url"], r.status, "status %d" % r.status, None, None)


def is_count(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def load_state(path):
    text = read_regular(path, STATE_LIMIT)
    if text is None:
        return None
    try:
        st = json.loads(text)
    except ValueError:
        return None
    if not isinstance(st, dict) or not isinstance(st.get("sent"), dict):
        return None
    pending = st.get("pending") if isinstance(st.get("pending"), dict) else {}
    gone = st.get("gone") if isinstance(st.get("gone"), dict) else {}
    warn = st.get("warn") if isinstance(st.get("warn"), dict) else {}
    dropped = st.get("dropped") if isinstance(st.get("dropped"), int) and st.get("dropped") > 0 else 0
    return {"sent": {k: v for k, v in st["sent"].items() if isinstance(k, str) and isinstance(v, str)},
            "pending": {k: v for k, v in pending.items() if isinstance(k, str) and isinstance(v, str)},
            "dropped": dropped, "down": st["down"] is True if "down" in st else STALE_KEY in st["sent"],
            "hold": [k for k in st.get("hold", []) if isinstance(k, str)][-MAX_SENT_KEYS:]
            if isinstance(st.get("hold"), list) else [],
            "gone": {k: v for k, v in gone.items() if is_count(v)},
            "warn": {k: v for k, v in warn.items() if isinstance(v, list) and len(v) == 3 and all(map(is_count, v))},
            "digest": [x for x in st["digest"] if isinstance(x, str)][:MAX_LINES]
            if isinstance(st.get("digest"), list) else [],
            "digest_more": st["digest_more"] if is_count(st.get("digest_more")) else 0,
            "warned_at": st["warned_at"] if is_count(st.get("warned_at")) else 0}


def load_snapshot(obs_dir, now):
    """(generated_at, alerts) of a fresh snapshot, or (None, reason)."""
    text = read_regular(os.path.join(obs_dir, "snapshot.json"), READ_LIMIT)
    if text is None:
        return None, "no observer snapshot yet"
    try:
        snap = json.loads(text)
    except ValueError:
        return None, "observer snapshot unreadable"
    gen = snap.get("generated_at") if isinstance(snap, dict) else None
    alerts = snap.get("alerts") if isinstance(snap, dict) else None
    t = parse_time(gen)
    if t is None or not isinstance(alerts, list):
        return None, "observer snapshot malformed"
    if abs(now - t) > STALE_S:
        return None, "observer snapshot is %d s off the clock" % int(now - t)
    return gen, [a for a in alerts if isinstance(a, dict) and isinstance(a.get("key"), str)]


def fit_state(state):
    """The state within STATE_LIMIT, or load_state would refuse it and start over: the timers go
    first (a wait restarts), then an owed warning digest; never `sent` or the critical queue."""
    for k, empty in (("warn", {}), ("gone", {}), ("digest", [])):
        if len(json.dumps(state).encode()) <= STATE_LIMIT:
            break
        state = {**state, k: empty}
    return state


def track_warnings(alerts, warn, now, clear_after, truncated, room=MAX_TRACKED):
    """Update {key: [first seen, gone since or 0, pushed 0/1]} from one snapshot, in place.

    A warning gone for less than clear_after keeps its first-seen time and its pushed mark, so one
    that hovers at a threshold still counts as lasting and is still pushed only once. At most
    `room` are followed; the rest wait for room.
    """
    listed = {a["key"] for a in alerts}
    for k in [k for k, w in warn.items() if k in listed and w[1] and now - w[1] >= clear_after]:
        del warn[k]  # back after the whole window, though no run in between saw it end: a new warning
    for a in alerts:
        w = warn.get(a["key"])
        if w is not None:
            w[0], w[1] = min(w[0], now), 0  # a clock stepped back restarts the wait
        elif a.get("severity") == "warning" and len(warn) < room:
            warn[a["key"]] = [now, 0, 0]
    if truncated:  # a missing key may only have been left out
        return
    for k in [k for k in warn if k not in listed]:
        w = warn[k]
        w[1] = min(w[1] or now, now)
        if now - w[1] >= clear_after:
            del warn[k]


def plan(alerts, gen, state, host="", reinstalled=False, head=None, synthetic=False, now=0,
         clear_after=CLEAR_AFTER_S, warn_after=WARN_AFTER_S, seen_at=None):
    """(message lines, new state) from the snapshot's alerts and what was already sent.

    `now` is the clock and paces the digests; `seen_at` is when the snapshot was taken (default
    `now`) and times how long an alert has lasted or been gone, so an old snapshot proves nothing new.

    Only events that fit in this one message (MAX_LINES lines and MAX_TEXT bytes) change the
    state; the rest stay pending and go out on the next run, so a burst never drops an alert.
    A synthetic snapshot (observer down) only drains the queue and never trims sent history.
    """
    first = state is None
    sent = dict(state["sent"]) if state else {}
    # Criticals seen but not yet delivered (a burst over the message limit). They are sent even if
    # they cleared meanwhile, so a deferred alert is never lost (INFER-624, Codex range review).
    pending = dict(state.get("pending", {})) if state else {}
    active = {a["key"] for a in alerts}
    # A truncated alert list may lack active alerts: nothing is cleared from it.
    truncated = "alerts-truncated" in active
    now = int(now)
    seen_at = now if seen_at is None else int(seen_at)
    missing = dict(state.get("gone", {})) if state else {}  # sent key -> when it was first missing
    warn = {k: list(v) for k, v in state.get("warn", {}).items()} if state else {}
    warned_at = min(state.get("warned_at", 0), now) if state else 0
    # Close to the state's size limit nothing new is timed: a clear then goes out at once, which also
    # makes the state smaller.
    room = MAX_TRACKED if len(json.dumps(state).encode()) < STATE_LIMIT * 3 // 4 else 0
    if not room:
        missing = {}
    if not synthetic:
        track_warnings(alerts, warn, seen_at, clear_after, truncated, room)
    events = []  # (line, key, raise?)
    seen = set()  # one snapshot may repeat a key (e.g. a process with several sockets)
    texts = {a["key"]: a.get("text") or a["key"] for a in alerts if a.get("severity") == "critical"}
    # A critical that is back after the whole window, though no run in between saw it end, is news again.
    for k in [k for k, t in missing.items() if k in texts and k in sent and seen_at - t >= clear_after]:
        del sent[k], missing[k]
    known = dict(sent)  # what counts as sent if this message is not delivered
    # The backlog drains first, in the order it was queued, so it can never be starved by new
    # bursts; then new criticals; clears come last (INFER-624, Codex r2 on #641).
    for key in list(pending):
        if key not in sent and key not in seen:
            seen.add(key)
            # Only a complete snapshot can say it cleared; a truncated one may just omit it.
            gone = key not in active and not truncated
            # Still listed but no longer critical: the historical critical is sent, marked as such
            # (Codex r5 on #641).
            lower = key in active and key not in texts
            text = texts.get(key, pending[key])
            note = " (cleared since)" if gone else DOWNGRADED if lower else ""
            events.append(("CRITICAL: " + clean(text) + note, key, True))
    for a in alerts:
        key = a["key"]
        if a.get("severity") == "critical" and key not in sent and key not in seen:
            seen.add(key)
            events.append(("CRITICAL: " + clean(a.get("text") or key), key, True))
    # New criticals go first; clears that do not fit stay in the state as pending, and the state
    # bound below never drops a pending clear before a hard cap (INFER-624).
    for k in sorted(sent):
        if k in active:
            missing.pop(k, None)
        elif not truncated:
            # Not for the observer-down alert, which already needs STALE_S to be raised. A key without
            # room for a timer clears at once, as before INFER-601.
            if k != STALE_KEY and (k in missing or len(missing) < room):
                missing[k] = min(missing.get(k, seen_at), seen_at)
                if seen_at - missing[k] < clear_after:
                    continue
            events.append(("cleared: " + clean(k, 120), k, False))
    lines = list(head or [])
    if first:
        n = sum(1 for e in events if e[2])
        lines.append("notifier started; %d critical alert(s) now" % n)
    elif reinstalled:
        # A reinstall proves delivery again while the sent state (and its pending clears) stays.
        n = len({a["key"] for a in alerts if a.get("severity") == "critical"})
        lines.append("notifier reinstalled; %d critical alert(s) open" % n)
    used = len(("%s %s:" % (PREFIX, host)).encode()) + sum(len(line.encode()) + 1 for line in lines)
    # Drops carried over from a failed send are always appended, so their line is always reserved
    # (Codex r4 on #641).
    carried = state.get("dropped", 0) if state else 0
    taken = 0
    # Keys raised while a truncated list could not show them: kept in `sent` until a complete
    # snapshot can say whether they cleared (Codex r6, Claude r7 on #641).
    # A held key leaves only once its "cleared" is sent (it leaves `sent`) or a complete snapshot
    # lists it again (Claude r8 on #641).
    hold = list(state.get("hold", [])) if state else []
    if not truncated:
        hold = [k for k in hold if k not in active]
    for line, key, is_raise in events:
        size = len(line.encode()) + 1
        left = len(events) - taken - 1  # events after this one, if it is taken
        reserve = len((MORE_LINE % left).encode()) + 1 if left > 0 else 0
        if left > 0 or carried > 0:
            reserve += len((DROPPED_LINE % (left + carried)).encode()) + 1
        if len(lines) >= MAX_LINES or used + size + reserve > MAX_TEXT:
            break
        lines.append(line)
        used += size
        taken += 1
        if is_raise:
            if truncated and key not in active and key not in hold:
                hold.append(key)
            pending.pop(key, None)
            if key in active or truncated:  # only one known to be cleared needs no "cleared" later
                sent[key] = gen
        else:
            del sent[key]
    # Older deferred alerts keep their place ahead of new arrivals; past the bound the newest are
    # dropped, and that loss is said in the message, apart from the retry count.
    new_pending = [(key, line[len("CRITICAL: "):]) for line, key, is_raise in events[taken:]
                   if is_raise and key not in pending]
    dropped = enqueue(pending, new_pending)
    deferred = len(events) - taken - dropped
    # Drops from an earlier failed send are reported with this message (Codex r3 on #641).
    dropped += carried
    if deferred > 0:
        lines.append(MORE_LINE % deferred)
    if dropped > 0:
        lines.append(DROPPED_LINE % dropped)
    # Bound the state. Without a truncated list every inactive key is a pending clear, so only a
    # hard cap may drop one; with a truncated list nothing is cleared and old keys go first.
    cap = MAX_SENT_KEYS if truncated else 2 * MAX_SENT_KEYS
    if len(sent) > cap and not synthetic:
        # Held keys stay, so the bound may be exceeded by at most MAX_SENT_KEYS of them.
        held = set(hold)
        gone = sorted((v, k) for k, v in sent.items() if k not in active and k not in held)
        for _, k in gone[: len(sent) - cap]:
            del sent[k]
    # If the send fails, nothing is marked sent, but every critical seen now is still queued, so
    # one that clears before the retry is not lost (Codex r2 on #641).
    waiting = {"gone": {k: v for k, v in missing.items() if k in known}}
    unsent = dict(state.get("pending", {})) if state else {}
    lost = enqueue(unsent, [(key, line[len("CRITICAL: "):]) for line, key, is_raise in events
                            if is_raise and key not in unsent])
    fallback = {"sent": known, "pending": unsent,
                "dropped": (state.get("dropped", 0) if state else 0) + lost, "down": False,
                "hold": list(state.get("hold", [])) if state else [], **waiting}
    # A warning joins the owed digest as soon as it has lasted long enough, so one that ends before
    # the digest may go out is still reported. Only DIGEST_BYTES and MAX_LINES of them are kept as
    # lines; the rest are counted.
    digest = list(state.get("digest", [])) if state else []
    more = state.get("digest_more", 0) if state else 0
    for a in [] if synthetic else alerts:
        w = warn.get(a["key"])
        if (a.get("severity") != "warning" or w is None or w[2] or a["key"] in sent or a["key"] in pending
                or seen_at - w[0] < warn_after):
            continue
        w[2] = 1
        line = "warning for over %d min: %s" % (warn_after // 60, clean(a.get("text") or a["key"]))
        if more or len(digest) >= MAX_LINES or len("\n".join(digest + [line]).encode()) > DIGEST_BYTES:
            more += 1
        else:
            digest.append(line)
    fallback.update(warn={k: list(v) for k, v in warn.items()}, warned_at=warned_at, digest=list(digest), digest_more=more)
    # It goes out whole, at most once per WARN_EVERY_S, in room that criticals and clears leave.
    footer = [MORE_WARNINGS % more] if more else []
    if ((digest or more) and not synthetic and deferred <= 0 and now - warned_at >= WARN_EVERY_S
            and len(lines) + len(digest) <= MAX_LINES
            and len("\n".join([render(lines, host)] + digest + footer).encode()) <= MAX_TEXT):
        lines += digest + footer
        digest, more = [], 0
        warned_at = now  # only a delivered digest starts the hour
    hold = [k for k in hold if k in sent][-MAX_SENT_KEYS:]
    return lines, fit_state({"sent": sent, "pending": pending, "dropped": 0, "down": False, "hold": hold,
                   "gone": {k: v for k, v in missing.items() if k in sent}, "warn": warn, "warned_at": warned_at,
                   "digest": digest, "digest_more": more}), fit_state(fallback)


def enqueue(pending, items):
    """Append (key, text) to the queue within MAX_SENT_KEYS entries and PENDING_BYTES of encoded
    JSON, older entries first; returns how many did not fit."""
    size = len(json.dumps(pending).encode())
    dropped = 0
    for key, text in items:
        text = text.replace(" (cleared since)", "").replace(DOWNGRADED, "")
        add = len(json.dumps({key: text}).encode())
        if len(pending) >= MAX_SENT_KEYS or size + add > PENDING_BYTES:
            dropped += 1
            continue
        pending[key] = text
        size += add
    return dropped


def render(lines, host):
    # plan() already keeps a message within MAX_LINES and MAX_TEXT; this is only a last guard.
    text = "\n".join(["%s %s:" % (PREFIX, host)] + lines)
    return text if len(text.encode()) <= MAX_TEXT else text.encode()[: MAX_TEXT - 3].decode("utf-8", "ignore") + "…"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--observer", default="/var/lib/m5-observe")
    ap.add_argument("--state", default="/var/lib/m5-observe-notify")
    ap.add_argument("--dry-run", action="store_true", help="print the message instead of sending it")
    ap.add_argument("--now", type=float, default=None)
    ap.add_argument("--clear-after", type=int, default=CLEAR_AFTER_S, help="seconds an alert must be gone")
    ap.add_argument("--warn-after", type=int, default=WARN_AFTER_S, help="seconds a warning must last")
    a = ap.parse_args()
    host = clean(os.uname().nodename, 40)
    cred = None
    if not a.dry_run:
        cred, why = load_credential(os.environ.get("CREDENTIALS_DIRECTORY", ""))
        if cred is None:
            print("<3>m5-observe-notify: " + why, flush=True)
            return 2
    now = a.now if a.now is not None else datetime.datetime.now(datetime.timezone.utc).timestamp()
    state_path = os.path.join(a.state, "state.json")
    state = load_state(state_path)
    # Written by install as this account: the next accepted message proves the route again.
    marker = os.path.join(a.state, REINSTALL_MARKER)
    reinstalled = os.path.lexists(marker)
    gen, alerts = load_snapshot(a.observer, now)
    if gen is None:
        # Nothing is raised or cleared from an old or missing snapshot. Before the first state it
        # is only an install still starting; afterwards a dead observer is itself critical.
        # `down` (not the pending "cleared" of the last outage) says this outage was announced, so a
        # fresh snapshot re-arms the alert even if that clear is still queued (Codex r6 on #641).
        if state is None or (state["down"] and not state["pending"] and not state["dropped"]):
            print("<4>m5-observe-notify: %s; nothing sent" % alerts, flush=True)
            return 0
        stamp = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        # The queued criticals were seen in a fresh snapshot, so they are still delivered; this
        # snapshot is not trusted to clear anything, as if it were truncated (Codex r3 on #641).
        head = [] if state["down"] else ["CRITICAL: " + alerts + " (the observer may be down)"]
        lines, new_state, fallback = plan([{"key": "alerts-truncated", "severity": "warning"}], stamp, state, host, False, head,
                                         synthetic=True, now=now, clear_after=a.clear_after)
        new_state["sent"][STALE_KEY] = stamp
        new_state["down"] = True
        fallback["down"] = state["down"]
    else:
        lines, new_state, fallback = plan(alerts, gen, state, host, reinstalled, now=now,
                                          clear_after=a.clear_after, warn_after=a.warn_after, seen_at=parse_time(gen))
    if lines:
        text = render(lines, host)
        if a.dry_run:
            print(text)
            return 0
        try:
            send(cred, text)
        except SEND_ERRORS as e:
            # Nothing is marked sent; the queue keeps every critical seen, so the next run sends them.
            print("<3>m5-observe-notify: send failed, will retry: %s" % type(e).__name__, flush=True)
            # Not before the first delivery: a state file is the install's proof of delivery.
            if state is not None and fallback is not None and fallback != state:
                try:
                    write_atomic(state_path, json.dumps(fallback))  # key order is the queue order
                except OSError as e:
                    # The new criticals are then not kept for the retry; say so (Codex r5 on #641).
                    print("<3>m5-observe-notify: retry queue not saved (%s); criticals seen this run may be lost"
                          % type(e).__name__, flush=True)
            return 1
        print("<5>m5-observe-notify: sent %d line(s)" % len(lines), flush=True)
    if not a.dry_run and new_state != state:
        try:
            write_atomic(state_path, json.dumps(new_state))  # key order is the queue order
        except OSError as e:
            print("<3>m5-observe-notify: state not saved (%s); the last message may repeat" % type(e).__name__, flush=True)
            return 1
    if not a.dry_run and reinstalled and lines and gen is not None:
        try:
            os.unlink(marker)
        except FileNotFoundError:
            pass
        except OSError as e:
            print("<3>m5-observe-notify: reinstall marker not removed (%s)" % type(e).__name__, flush=True)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
