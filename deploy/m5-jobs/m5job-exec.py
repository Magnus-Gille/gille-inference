#!/usr/bin/python3 -I
"""m5job-exec: runs inside an m5job-* unit as the project account (INFER-604). Runbook: docs/m5-jobs.md.

PID 1 bind-mounts the job's spec read-only at /run/m5job-spec.json inside an otherwise empty /run.
This helper reads it, re-checks that the executable is a root-owned, non-writable file below a
root-owned path, changes to the policy's working directory and replaces itself with the program,
with a scrubbed environment. The caller's argv therefore never appears in the unit's ExecStart,
in PID 1's journal lines or in /run/systemd/transient.
"""

import json
import os
import stat
import sys

SPEC = "/run/m5job-spec.json"
ENV_KEYS = ("PATH", "HOME", "LANG", "USER", "LOGNAME")


def die(msg):
    print("m5job-exec: " + msg, file=sys.stderr, flush=True)
    sys.exit(126)


def trusted_file(path, trusted_uid, trust_root="/"):
    """Every component below trust_root ("/" in production) is owned by the trusted uid, not
    group/world-writable and not a symlink; the leaf is an executable regular file."""
    if not isinstance(path, str) or not path.startswith("/") or os.path.normpath(path) != path:
        return False
    if trust_root != "/":
        if not path.startswith(trust_root + "/"):
            return False
        cur, rel = trust_root, path[len(trust_root):]
    else:
        cur, rel = "/", path
    parts = [x for x in rel.split("/") if x]
    for i, part in enumerate(parts):
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode) or st.st_uid != trusted_uid or st.st_mode & 0o022:
            return False
        if i < len(parts) - 1 and not stat.S_ISDIR(st.st_mode):
            return False
        if i == len(parts) - 1 and (not stat.S_ISREG(st.st_mode) or not st.st_mode & 0o111):
            return False
    return True


def main(argv):
    spec_path, trusted_uid, trust_root = SPEC, 0, "/"
    if len(argv) == 7 and argv[1] == "--spec" and argv[3] == "--trusted-uid" and argv[5] == "--trust-root":
        # Test seam only: the unit's ExecStart (set by m5-jobd) never passes arguments.
        spec_path, trusted_uid, trust_root = argv[2], int(argv[4]), os.path.normpath(argv[6])
    elif len(argv) != 1:
        die("takes no arguments")
    try:
        fd = os.open(spec_path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > 64 * 1024:
                die("spec is not a bounded regular file")
            spec = json.loads(os.read(fd, 64 * 1024 + 1))
        finally:
            os.close(fd)
    except (OSError, ValueError) as e:
        die("cannot read spec (%s)" % type(e).__name__)
    if not isinstance(spec, dict):
        die("bad spec")
    if spec.get("uid") != os.getuid():
        die("spec is for another account")
    exe, args, cwd, env = spec.get("exe"), spec.get("argv"), spec.get("cwd"), spec.get("env")
    if not isinstance(args, list) or not all(isinstance(a, str) and "\0" not in a for a in args):
        die("bad argv")
    if not isinstance(env, dict) or set(env) - set(ENV_KEYS) or not all(isinstance(v, str) for v in env.values()):
        die("bad environment")
    if not trusted_file(exe, trusted_uid, trust_root):
        die("executable is not trusted")
    if not isinstance(cwd, str) or not cwd.startswith("/"):
        die("bad working directory")
    try:
        os.chdir(cwd)
    except OSError:
        die("cannot enter the working directory")
    sys.stdout.flush()
    os.execve(exe, [exe] + args, dict(env))


if __name__ == "__main__":
    main(sys.argv)
