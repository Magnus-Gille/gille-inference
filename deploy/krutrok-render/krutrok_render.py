#!/usr/bin/env python3
"""Sandboxed render-job runner for the krutrok project on the M5 (INFER-560).

Two subcommands, each run by its own systemd unit and identity:

  sync  (user krutrok, network to GitHub only): reads job files from the krutrok repository's
        queue branch, validates them, downloads the exact commit as a tarball and extracts it
        into the spool; publishes finished results as a GitHub prerelease; cleans the spool.
  run   (user krutrok-job, no network, no devices, no home): executes at most one queued job
        under host-memory and disk admission, a wall-clock limit and an output-size limit.

Job content (the krutrok repository and its Blender/Godot files and scripts) is untrusted code.
The systemd sandbox and the OS identities are the boundary; this program adds admission,
watchdogs and strict validation of everything it parses. Runbook: docs/krutrok-render-runner.md.
"""
import argparse
import base64
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import time
from pathlib import Path

CONFIG_PATH = '/etc/krutrok-render/config.json'
SPOOL = '/var/lib/krutrok-render'
GIB = 1024 ** 3
MIB = 1024 ** 2

ID_RE = re.compile(r'^[a-z0-9][a-z0-9-]{2,63}$')
SHA_RE = re.compile(r'^[0-9a-f]{40}$')
REPO_RE = re.compile(r'^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$')
BRANCH_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$')
TOOL_PREFIX = {'blender': ['--background'], 'godot': ['--headless']}
JOB_KEYS = {'version', 'id', 'commit', 'tool', 'args', 'timeout_minutes'}
MAX_JOB_FILE = 16 * 1024
MAX_ARGS = 64
MAX_ARG_LEN = 1024
MAX_JOBS_PER_SYNC = 20

DEFAULT_LIMITS = {
    'max_timeout_minutes': 240,
    'max_source_bytes': 2 * GIB,
    'max_extracted_bytes': 4 * GIB,
    'max_extracted_members': 200_000,
    'max_output_bytes': 8 * GIB,
    'max_spool_bytes': 40 * GIB,
    'min_free_disk_bytes': 60 * GIB,
    'job_memory_bytes': 12 * GIB,
    'host_reserve_bytes': 16 * GIB,
    'kill_below_available_bytes': 8 * GIB,
}


class Reject(Exception):
    """A job that will not run; the reason is published back to the job author."""


# ---------------------------------------------------------------- configuration and validation

def load_config(path=CONFIG_PATH, require_root_owned=True):
    st = os.stat(path)
    if require_root_owned and (st.st_uid != 0 or st.st_mode & 0o022):
        raise SystemExit(f'config {path} must be root-owned and not group/world writable')
    with open(path, encoding='utf-8') as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict) or cfg.get('version') != 1:
        raise SystemExit('config: version must be 1')
    repo, branch = cfg.get('repo'), cfg.get('queue_branch')
    if not (isinstance(repo, str) and REPO_RE.match(repo)):
        raise SystemExit('config: repo must be owner/name')
    if not (isinstance(branch, str) and BRANCH_RE.match(branch) and '..' not in branch):
        raise SystemExit('config: queue_branch is invalid')
    tools = cfg.get('tools')
    if not isinstance(tools, dict) or not tools:
        raise SystemExit('config: tools must name at least one tool')
    for name, p in tools.items():
        if name not in TOOL_PREFIX or not (isinstance(p, str) and os.path.isabs(p)):
            raise SystemExit(f'config: tool {name!r} must be one of {sorted(TOOL_PREFIX)} with an absolute path')
    limits = dict(DEFAULT_LIMITS)
    for k, v in (cfg.get('limits') or {}).items():
        if k not in DEFAULT_LIMITS or type(v) is not int or v <= 0:
            raise SystemExit(f'config: limit {k!r} is unknown or not a positive integer')
        limits[k] = v
    return {'repo': repo, 'queue_branch': branch, 'tools': dict(tools), 'limits': limits}


def validate_job(raw, cfg, expected_id=None):
    if len(raw) > MAX_JOB_FILE:
        raise Reject('job file is larger than 16 KiB')
    try:
        job = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        raise Reject('job file is not valid UTF-8 JSON')
    if not isinstance(job, dict) or set(job) != JOB_KEYS:
        raise Reject(f'job must have exactly the keys {sorted(JOB_KEYS)}')
    if job['version'] != 1 or type(job['version']) is not int:
        raise Reject('version must be 1')
    jid = job['id']
    if not (isinstance(jid, str) and ID_RE.match(jid)):
        raise Reject('id must match ^[a-z0-9][a-z0-9-]{2,63}$')
    if expected_id is not None and jid != expected_id:
        raise Reject('id must equal the job file name')
    if not (isinstance(job['commit'], str) and SHA_RE.match(job['commit'])):
        raise Reject('commit must be a full 40-character lowercase SHA')
    if job['tool'] not in cfg['tools']:
        raise Reject(f'tool must be one of {sorted(cfg["tools"])}')
    args = job['args']
    if not (isinstance(args, list) and len(args) <= MAX_ARGS
            and all(isinstance(a, str) and 0 < len(a) <= MAX_ARG_LEN and '\0' not in a for a in args)):
        raise Reject(f'args must be at most {MAX_ARGS} non-empty strings of at most {MAX_ARG_LEN} characters')
    t = job['timeout_minutes']
    if type(t) is not int or not 1 <= t <= cfg['limits']['max_timeout_minutes']:
        raise Reject(f'timeout_minutes must be an integer from 1 to {cfg["limits"]["max_timeout_minutes"]}')
    return job


# ---------------------------------------------------------------- filesystem helpers

def tree_bytes(path):
    total = 0
    for root, dirs, files in os.walk(path, followlinks=False):
        for name in files + dirs:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


def free_disk(path):
    st = os.statvfs(path)
    return st.f_bavail * st.f_frsize


def mem_available(meminfo='/proc/meminfo'):
    with open(meminfo, encoding='ascii') as f:
        for line in f:
            if line.startswith('MemAvailable:'):
                return int(line.split()[1]) * 1024
    raise RuntimeError('MemAvailable missing from /proc/meminfo')


def write_json_atomic(path, obj, mode=0o640):
    tmp = f'{path}.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=2, sort_keys=True)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def safe_extract(tar_path, dest, limits):
    """Extract a GitHub tarball, stripping its single top-level directory.

    Only regular files and directories are extracted; links, devices and anything that would leave
    dest are refused, as are archives over the member-count or extracted-size limits.
    """
    if not hasattr(tarfile, 'data_filter'):
        raise SystemExit('python tarfile extraction filters are required (Python 3.12+)')
    dest = os.path.realpath(dest)
    members, total, top = [], 0, None
    with tarfile.open(tar_path, 'r:gz') as tf:
        for m in tf:
            if len(members) >= limits['max_extracted_members']:
                raise Reject('source archive has too many entries')
            if m.type == tarfile.XGLTYPE or m.name == 'pax_global_header':
                continue
            parts = m.name.split('/')
            if top is None:
                top = parts[0]
            if parts[0] != top or any(p in ('..',) for p in parts) or m.name.startswith('/'):
                raise Reject(f'source archive entry {m.name!r} is outside its root')
            rel = '/'.join(p for p in parts[1:] if p)
            if not rel:
                continue
            if not (m.isreg() or m.isdir()):
                continue  # symlinks and special files are dropped, never followed
            total += m.size
            if total > limits['max_extracted_bytes']:
                raise Reject('source archive is larger than the extracted-size limit')
            m.name = rel
            m.mode = 0o750 if m.isdir() else (0o750 if m.mode & 0o100 else 0o640)
            members.append(m)
        tf.extractall(dest, members=members, filter='data')


# ---------------------------------------------------------------- sync (krutrok, network)

class GitHub:
    """Thin wrapper around the gh CLI with the krutrok account's fine-grained token."""

    def __init__(self, repo, gh='gh'):
        self.repo, self.gh = repo, gh

    def _run(self, args, **kw):
        return subprocess.run([self.gh, *args], check=True, capture_output=True, timeout=600, **kw)

    def list_jobs(self, branch):
        try:
            out = self._run(['api', '-H', 'Accept: application/vnd.github+json',
                             f'repos/{self.repo}/contents/render-jobs?ref={branch}']).stdout
        except subprocess.CalledProcessError as e:
            if b'404' in (e.stderr or b'') or b'Not Found' in (e.stderr or b''):
                return []
            raise
        entries = json.loads(out)
        return sorted(e['name'][:-5] for e in entries
                      if e.get('type') == 'file' and e.get('name', '').endswith('.json'))

    def job_file(self, branch, jid):
        out = self._run(['api', f'repos/{self.repo}/contents/render-jobs/{jid}.json?ref={branch}']).stdout
        meta = json.loads(out)
        if meta.get('size', MAX_JOB_FILE + 1) > MAX_JOB_FILE or meta.get('encoding') != 'base64':
            raise Reject('job file is larger than 16 KiB')
        return base64.b64decode(meta['content'])

    def tarball(self, commit, dest, max_bytes):
        p = subprocess.Popen([self.gh, 'api', f'repos/{self.repo}/tarball/{commit}'],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        n = 0
        try:
            with open(dest, 'wb') as f:
                while chunk := p.stdout.read(MIB):
                    n += len(chunk)
                    if n > max_bytes:
                        raise Reject('source tarball is larger than the source-size limit')
                    f.write(chunk)
        finally:
            if n > max_bytes:
                p.kill()
            p.stdout.close()
            rc = p.wait(timeout=600)
        if rc != 0:
            raise Reject('commit could not be downloaded from the repository')

    def publish(self, jid, commit, notes, files):
        tag = f'render-{jid}'
        try:
            self._run(['release', 'create', tag, '--repo', self.repo, '--prerelease',
                       '--title', f'Render {jid}', '--notes', notes,
                       *(['--target', commit] if commit else []), *files])
        except subprocess.CalledProcessError:
            self._run(['release', 'view', tag, '--repo', self.repo])
            self._run(['release', 'upload', tag, '--repo', self.repo, '--clobber', *files])


def sync(cfg, spool=SPOOL, gh=None):
    gh = gh or GitHub(cfg['repo'])
    lim = cfg['limits']
    queue, out, state = (os.path.join(spool, d) for d in ('queue', 'out', 'state'))
    seen = os.path.join(state, 'seen')
    os.makedirs(seen, exist_ok=True)
    publish_finished(cfg, gh, queue, out, state)
    cleanup(queue, out)
    fetched = 0
    for jid in gh.list_jobs(cfg['queue_branch']):
        if fetched >= MAX_JOBS_PER_SYNC:
            break
        if not ID_RE.match(jid) or os.path.exists(os.path.join(seen, jid)):
            continue
        if os.path.exists(os.path.join(queue, jid)):  # accepted before an interrupted sync
            open(os.path.join(seen, jid), 'w').close()
            continue
        fetched += 1
        try:
            job = validate_job(gh.job_file(cfg['queue_branch'], jid), cfg, expected_id=jid)
            if tree_bytes(spool) + lim['max_source_bytes'] + lim['max_extracted_bytes'] > lim['max_spool_bytes']:
                raise Reject('spool is full; resubmit under a new id later')
            if free_disk(spool) - lim['max_source_bytes'] - lim['max_extracted_bytes'] < lim['min_free_disk_bytes']:
                raise Reject('host disk reserve would be breached; resubmit under a new id later')
            stage = os.path.join(queue, f'.{jid}.tmp')
            shutil.rmtree(stage, ignore_errors=True)
            os.makedirs(os.path.join(stage, 'src'), mode=0o750)
            tar_path = os.path.join(state, f'{jid}.tar.gz')
            try:
                gh.tarball(job['commit'], tar_path, lim['max_source_bytes'])
                safe_extract(tar_path, os.path.join(stage, 'src'), lim)
            finally:
                if os.path.exists(tar_path):
                    os.unlink(tar_path)
            write_json_atomic(os.path.join(stage, 'job.json'), job)
            os.rename(stage, os.path.join(queue, jid))
        except Reject as r:
            shutil.rmtree(os.path.join(queue, f'.{jid}.tmp'), ignore_errors=True)
            write_json_atomic(os.path.join(state, f'rejected-{jid}.json'),
                              {'id': jid, 'status': 'rejected', 'reason': str(r)})
        # An id is decided once, accepted or rejected, and never fetched again. Transient errors
        # (other exceptions) propagate before this line, so the next sync retries the same id.
        open(os.path.join(seen, jid), 'w').close()
    publish_finished(cfg, gh, queue, out, state)


def publish_finished(cfg, gh, queue, out, state):
    """Publish decided jobs. Everything under out/ was written by job code and is untrusted:
    it is read only through O_NOFOLLOW descriptors into copies this identity owns."""
    lim = cfg['limits']
    for name in sorted(os.listdir(state)):
        if name.startswith('rejected-') and name.endswith('.json'):
            jid = name[len('rejected-'):-5]
            with open(os.path.join(state, name), encoding='utf-8') as f:
                rec = json.load(f)
            gh.publish(jid, None, f'status: rejected\nreason: {rec["reason"]}', [os.path.join(state, name)])
            os.unlink(os.path.join(state, name))
    for jid in sorted(os.listdir(queue)):
        jq, jo = os.path.join(queue, jid), os.path.join(out, jid)
        if not ID_RE.match(jid) or not os.path.isfile(os.path.join(jq, 'job.json')):
            continue
        try:
            dfd = os.open(jo, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            continue  # not run yet (or the job replaced its directory: wait for the run unit)
        try:
            raw = _read_regular(dfd, 'status.json', 64 * 1024)
            if raw is None:
                continue  # still running
            with open(os.path.join(jq, 'job.json'), encoding='utf-8') as f:
                commit = json.load(f)['commit']  # from our own record, never from job output
            status = _sanitize_status(raw)
            stage = os.path.join(state, f'publish-{jid}')
            shutil.rmtree(stage, ignore_errors=True)
            os.makedirs(stage, mode=0o700)
            try:
                write_json_atomic(os.path.join(stage, 'status.json'), {'id': jid, 'commit': commit, **status})
                files = [os.path.join(stage, 'status.json')]
                log = _read_regular(dfd, 'log.txt', 5 * MIB, truncate=True)
                if log is not None:
                    with open(os.path.join(stage, 'log.txt'), 'wb') as f:
                        f.write(log)
                    files.append(os.path.join(stage, 'log.txt'))
                bundle = os.path.join(stage, 'result.tar.gz')
                note = ''
                try:
                    if _bundle_result(dfd, bundle, lim['max_output_bytes']):
                        files.append(bundle)
                except (Reject, OSError) as r:
                    note = f'\nresult not published: {r if isinstance(r, Reject) else "result changed while it was read"}'
                gh.publish(jid, commit, f'status: {status["status"]}\nreason: {status["reason"]}{note}', files)
            finally:
                shutil.rmtree(stage, ignore_errors=True)
        finally:
            os.close(dfd)
        for name in ('src', 'job.json'):
            p = os.path.join(jq, name)
            shutil.rmtree(p, ignore_errors=True) if os.path.isdir(p) else os.unlink(p)
        open(os.path.join(jq, 'PUBLISHED'), 'w').close()


def _sanitize_status(raw):
    try:
        st = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        st = {}
    status = st.get('status') if isinstance(st, dict) else None
    reason = st.get('reason') if isinstance(st, dict) else None
    if status not in ('succeeded', 'failed'):
        return {'status': 'failed', 'reason': 'status record was missing or malformed'}
    reason = reason if isinstance(reason, str) else ''
    return {'status': status, 'reason': ''.join(c for c in reason[:500] if c.isprintable())}


def _read_regular(dfd, name, cap, truncate=False):
    """Read a regular file in dfd without following links. None if absent or not a regular file."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dfd)
    except OSError:
        return None
    with os.fdopen(fd, 'rb') as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        data = f.read(cap + 1)
    if len(data) > cap:
        if not truncate:
            return None
        data = data[:cap] + b'\n[log truncated]\n'
    return data


def _bundle_result(dfd, bundle, cap):
    """Tar out/<id>/result through directory descriptors: links and special files are skipped,
    and a component swapped for a symlink fails to open instead of being followed."""
    try:
        rfd = os.open('result', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
    except OSError:
        return False
    total = [0]
    try:
        with tarfile.open(bundle, 'w:gz', format=tarfile.PAX_FORMAT) as tf:
            _add_dir(tf, rfd, 'result', total, cap)
    finally:
        os.close(rfd)
    return True


def _add_dir(tf, dfd, arc, total, cap, depth=0):
    if depth > 64:
        raise Reject('result tree is too deep')
    ti = tarfile.TarInfo(arc)
    ti.type, ti.mode, ti.mtime = tarfile.DIRTYPE, 0o755, int(time.time())
    tf.addfile(ti)
    for name in sorted(os.listdir(dfd)):
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dfd)
        except OSError:
            continue  # symlink (ELOOP), unreadable or vanished
        try:
            st = os.fstat(fd)
            if stat.S_ISDIR(st.st_mode):
                _add_dir(tf, fd, f'{arc}/{name}', total, cap, depth + 1)
            elif stat.S_ISREG(st.st_mode):
                total[0] += st.st_size
                if total[0] > cap:
                    raise Reject('result is larger than the output-size limit')
                ti = tarfile.TarInfo(f'{arc}/{name}')
                ti.size, ti.mode, ti.mtime = st.st_size, 0o644, int(st.st_mtime)
                with os.fdopen(os.dup(fd), 'rb') as f:
                    tf.addfile(ti, f)
        finally:
            os.close(fd)


def cleanup(queue, out):
    """Remove published jobs once the run identity has removed their output."""
    for jid in os.listdir(queue):
        jq = os.path.join(queue, jid)
        if jid.startswith('.') and jid.endswith('.tmp'):
            shutil.rmtree(jq, ignore_errors=True)
        elif os.path.exists(os.path.join(jq, 'PUBLISHED')) and not os.path.exists(os.path.join(out, jid)):
            shutil.rmtree(jq, ignore_errors=True)


# ---------------------------------------------------------------- run (krutrok-job, sandboxed)

def run(cfg, spool=SPOOL, meminfo='/proc/meminfo', poll_seconds=2.0, now=time.time):
    lim = cfg['limits']
    queue, out = os.path.join(spool, 'queue'), os.path.join(spool, 'out')
    # Remove output of published jobs; mark interrupted runs as failed.
    for jid in sorted(os.listdir(out)):
        jo = os.path.join(out, jid)
        if os.path.islink(jo) or not os.path.isdir(jo):
            os.unlink(jo)
        elif not os.path.isdir(os.path.join(queue, jid)) or os.path.exists(os.path.join(queue, jid, 'PUBLISHED')):
            shutil.rmtree(jo, ignore_errors=True)
        elif not os.path.exists(os.path.join(jo, 'status.json')):
            shutil.rmtree(os.path.join(jo, 'work'), ignore_errors=True)
            _status(jo, jid, None, 'failed', 'run was interrupted (host restart or unit stop)')
    for jid in sorted(os.listdir(queue)):
        jq = os.path.join(queue, jid)
        if ID_RE.match(jid) and os.path.isfile(os.path.join(jq, 'job.json')) and not os.path.exists(os.path.join(out, jid)):
            return run_one(cfg, jid, jq, os.path.join(out, jid), meminfo, poll_seconds, now)
    return None


def run_one(cfg, jid, jq, jo, meminfo, poll_seconds, now):
    lim = cfg['limits']
    with open(os.path.join(jq, 'job.json'), 'rb') as f:
        job = validate_job(f.read(), cfg, expected_id=jid)  # re-validate: the spool is not trusted
    # Admission happens before the output directory exists, so a refused job is retried later.
    if mem_available(meminfo) < lim['job_memory_bytes'] + lim['host_reserve_bytes']:
        return 'deferred'
    if free_disk(jo.rsplit('/', 1)[0]) < lim['max_output_bytes'] + lim['min_free_disk_bytes']:
        return 'deferred'
    os.makedirs(jo, mode=0o750)
    work, result, home = (os.path.join(jo, d) for d in ('work', 'result', 'home'))
    for d in (result, home):
        os.makedirs(d, mode=0o750)
    shutil.copytree(os.path.join(jq, 'src'), work, symlinks=True)
    # '{out}' in an argument is the only substitution: there is no shell and no variable expansion.
    args = [a.replace('{out}', result) for a in job['args']]
    argv = [cfg['tools'][job['tool']], *TOOL_PREFIX[job['tool']], *args]
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': home, 'LANG': 'C.UTF-8',
           'TMPDIR': '/tmp', 'KRUTROK_JOB_ID': jid, 'KRUTROK_OUT': result}
    start = now()
    deadline = start + job['timeout_minutes'] * 60
    reason, polls = None, 0
    with open(os.path.join(jo, 'log.txt'), 'wb') as log:
        try:
            p = subprocess.Popen(argv, cwd=work, env=env, stdin=subprocess.DEVNULL, stdout=log,
                                 stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as e:
            p, reason = None, f'tool could not be started: {e.strerror}'
        while p is not None and p.poll() is None:
            time.sleep(poll_seconds)
            polls += 1
            if now() > deadline:
                reason = 'timeout'
            elif mem_available(meminfo) < lim['kill_below_available_bytes']:
                reason = 'host memory reserve reached'
            elif free_disk(jo) < lim['min_free_disk_bytes']:
                reason = 'host disk reserve reached'
            elif polls % 15 == 0 and tree_bytes(jo) - tree_bytes(work) > lim['max_output_bytes'] + 64 * MIB:
                reason = 'output size limit reached'
            if reason:
                _kill_group(p)
                break
    shutil.rmtree(work, ignore_errors=True)
    if reason is None and tree_bytes(result) > lim['max_output_bytes']:
        reason = 'output size limit reached'
    if reason is None and p.returncode != 0:
        reason = f'tool exited with status {p.returncode}'
    status = 'failed' if reason else 'succeeded'
    _status(jo, jid, job['commit'], status, reason or '', round(now() - start))
    return status


def _kill_group(p, grace=10):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(p.pid, sig)
        except ProcessLookupError:
            return
        try:
            p.wait(timeout=grace)
            return
        except subprocess.TimeoutExpired:
            continue


def _status(jo, jid, commit, status, reason, seconds=0):
    os.makedirs(jo, mode=0o750, exist_ok=True)
    write_json_atomic(os.path.join(jo, 'status.json'),
                      {'id': jid, 'commit': commit, 'status': status, 'reason': reason, 'seconds': seconds})


PROTECTED_PATHS = ('/etc/gille-inference', '/var/lib/gille-inference', '/var/lib/gille-inference-accounted',
                   '/home/magnus', '/home/claude-op', '/etc/claude-op')


def _connect_errno(host, port=9):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect((host, port))
        return 0
    except OSError as e:
        return e.errno
    finally:
        s.close()


def selfcheck(command):
    """Fail closed unless the unit's sandbox is in force. A unit started without its hardening
    (for example by hand, or after a drop-in removed a property) runs nothing."""
    problems = []
    if os.geteuid() == 0:
        problems.append('running as root')
    for p in PROTECTED_PATHS:
        if os.path.exists(p) and os.access(p, os.R_OK | os.X_OK):
            problems.append(f'{p} is accessible')
    if command == 'run':
        try:
            socket.socket(socket.AF_INET, socket.SOCK_STREAM).close()
            problems.append('IP sockets are available')
        except OSError:
            pass
        if os.path.exists('/dev/dri') or os.path.exists('/dev/kfd'):
            problems.append('GPU devices are visible')
    else:
        import errno
        for host in ('127.0.0.1', '100.64.0.1', '192.168.0.1'):
            if _connect_errno(host) != errno.EPERM:
                problems.append(f'{host} is not blocked by the unit IP filter')
    if problems:
        raise SystemExit('selfcheck failed: ' + '; '.join(problems))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('command', choices=('sync', 'run'))
    ap.add_argument('--config', default=CONFIG_PATH)
    a = ap.parse_args(argv)
    os.umask(0o027)
    cfg = load_config(a.config)
    selfcheck(a.command)
    if a.command == 'sync':
        sync(cfg)
    else:
        print(run(cfg) or 'idle')


if __name__ == '__main__':
    sys.exit(main())
