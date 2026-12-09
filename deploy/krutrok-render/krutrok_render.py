#!/usr/bin/env python3
"""Sandboxed render-job runner for the krutrok project on the M5 (INFER-560).

Two subcommands, each run by its own systemd unit and identity:

  sync  (user krutrok, network to GitHub only): reads job files from the krutrok repository's
        queue branch, validates them, downloads the exact commit as a tarball and extracts it
        into the spool; publishes finished results as a GitHub prerelease; cleans the spool.
  run   (user krutrok-job, no sockets, no devices, no home): executes at most one queued job
        under host-memory admission, a wall-clock limit and a workspace-size limit.

Job content (the krutrok repository and its Blender/Godot files and scripts) is untrusted code,
and everything it writes is untrusted data. The systemd sandbox, the OS identities and the
fixed-size spool filesystem are the boundary; this program adds admission, watchdogs, strict
validation of everything it parses, and a selfcheck that refuses to work outside its sandbox.
Runbook: docs/krutrok-render-runner.md.
"""
import argparse
import base64
import errno
import fcntl
import hashlib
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

CONFIG_PATH = '/etc/krutrok-render/config.json'
SPOOL = '/var/lib/krutrok-render'
RUN_UNIT = 'krutrok-render-run.service'
SYNC_UNIT = 'krutrok-render-sync.service'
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
MAX_QUEUE_LISTING = 1000  # the GitHub Contents API returns at most 1,000 directory entries
LOG_CAP = 5 * MIB
LOCK_NAME = '.lock'  # in queue/: run holds it for a whole run, sync while it reads finished output

DEFAULT_LIMITS = {
    'max_timeout_minutes': 240,
    'max_source_bytes': 2 * GIB,
    'max_extracted_bytes': 4 * GIB,
    'max_extracted_members': 200_000,
    'max_workspace_bytes': 16 * GIB,
    'max_output_bytes': 8 * GIB,
    'asset_part_bytes': 1900 * MIB,  # below GitHub Releases' 2 GiB per-asset limit
    'spool_reserve_bytes': 1 * GIB,
    'job_memory_bytes': 12 * GIB,
    'host_reserve_bytes': 16 * GIB,
    'kill_below_available_bytes': 8 * GIB,
}


class Reject(Exception):
    """A job that will not run; the reason is published back to the job author."""


class Transient(Exception):
    """A temporary failure; the same job id is retried on a later sync."""


class Conflict(Exception):
    """A release for this id already exists with different content; nothing is overwritten."""


def log(msg):
    print(msg, file=sys.stderr, flush=True)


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
    if limits['asset_part_bytes'] > 2000 * MIB:
        raise SystemExit('config: asset_part_bytes must stay below the 2 GiB release-asset limit')
    return {'repo': repo, 'queue_branch': branch, 'tools': dict(tools), 'limits': limits}


def validate_job(raw, cfg, expected_id=None):
    if len(raw) > MAX_JOB_FILE:
        raise Reject('job file is larger than 16 KiB')
    try:
        job = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Reject('job file is not valid UTF-8 JSON')
    if not isinstance(job, dict) or set(job) != JOB_KEYS:
        raise Reject(f'job must have exactly the keys {sorted(JOB_KEYS)}')
    if type(job['version']) is not int or job['version'] != 1:
        raise Reject('version must be 1')
    jid = job['id']
    if not (isinstance(jid, str) and ID_RE.match(jid)):
        raise Reject('id must match ^[a-z0-9][a-z0-9-]{2,63}$')
    if expected_id is not None and jid != expected_id:
        raise Reject('id must equal the job file name')
    if not (isinstance(job['commit'], str) and SHA_RE.match(job['commit'])):
        raise Reject('commit must be a full 40-character lowercase SHA')
    if not (isinstance(job['tool'], str) and job['tool'] in cfg['tools']):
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


def touch(path):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o640)
    os.fsync(fd)
    os.close(fd)


def safe_extract(tar_path, dest, limits):
    """Extract a GitHub tarball, stripping its single top-level directory.

    Only regular files and directories are extracted; links, devices and anything that would leave
    dest are refused, as are archives over the member-count or extracted-size limits. Every member
    header counts toward the member limit, including the ones that are skipped.
    """
    if not hasattr(tarfile, 'data_filter'):
        raise SystemExit('python tarfile extraction filters are required (Python 3.12+)')
    dest = os.path.realpath(dest)
    members, total, top, seen = [], 0, None, 0
    with tarfile.open(tar_path, 'r:gz') as tf:
        for m in tf:
            seen += 1
            if seen > limits['max_extracted_members']:
                raise Reject('source archive has too many entries')
            if m.type == tarfile.XGLTYPE or m.name == 'pax_global_header':
                continue
            parts = m.name.split('/')
            if top is None:
                top = parts[0]
            if parts[0] != top or '..' in parts or m.name.startswith('/'):
                raise Reject(f'source archive entry {m.name!r} is outside its root')
            rel = '/'.join(p for p in parts[1:] if p)
            if not rel or not (m.isreg() or m.isdir()):
                continue  # symlinks and special files are dropped, never followed
            total += m.size
            if total > limits['max_extracted_bytes']:
                raise Reject('source archive is larger than the extracted-size limit')
            m.name = rel
            m.mode = 0o750 if m.isdir() else (0o750 if m.mode & 0o100 else 0o640)
            members.append(m)
        tf.extractall(dest, members=members, filter='data')


# ---------------------------------------------------------------- sync (krutrok, network)

def _definitive(stderr):
    """gh api prints 'HTTP <code>' for API errors; 404/422 mean the request itself is invalid."""
    return re.search(rb'HTTP (404|422)\b', stderr or b'') is not None


class GitHub:
    """Thin wrapper around the gh CLI with the krutrok account's fine-grained token."""

    def __init__(self, repo, gh='gh'):
        self.repo, self.gh = repo, gh

    def _run(self, args, **kw):
        return subprocess.run([self.gh, *args], check=True, capture_output=True, timeout=600, **kw)

    def list_jobs(self, branch):
        try:
            out = self._run(['api', f'repos/{self.repo}/contents/render-jobs?ref={branch}']).stdout
        except subprocess.CalledProcessError as e:
            if _definitive(e.stderr):
                return []
            raise
        entries = json.loads(out)
        if not isinstance(entries, list):
            raise SystemExit('render-jobs on the queue branch is not a directory')
        if len(entries) >= MAX_QUEUE_LISTING:
            raise SystemExit(f'render-jobs has {len(entries)} entries; the listing may be truncated. '
                             'Delete job files whose results are published, then sync resumes.')
        return sorted(e['name'][:-5] for e in entries
                      if isinstance(e, dict) and e.get('type') == 'file'
                      and isinstance(e.get('name'), str) and e['name'].endswith('.json'))

    def job_file(self, branch, jid):
        try:
            out = self._run(['api', f'repos/{self.repo}/contents/render-jobs/{jid}.json?ref={branch}']).stdout
        except subprocess.CalledProcessError as e:
            raise (Reject('job file could not be read') if _definitive(e.stderr) else Transient('job file read failed'))
        meta = json.loads(out)
        if meta.get('size', MAX_JOB_FILE + 1) > MAX_JOB_FILE or meta.get('encoding') != 'base64':
            raise Reject('job file is larger than 16 KiB')
        return base64.b64decode(meta['content'])

    def tarball(self, commit, dest, max_bytes):
        p = subprocess.Popen([self.gh, 'api', f'repos/{self.repo}/tarball/{commit}'],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        n, too_big = 0, False
        try:
            with open(dest, 'wb') as f:
                while chunk := p.stdout.read(MIB):
                    n += len(chunk)
                    if n > max_bytes:
                        too_big = True
                        break
                    f.write(chunk)
        finally:
            if too_big:
                p.kill()
            p.stdout.close()
            err = p.stderr.read(64 * 1024)
            p.stderr.close()
            rc = p.wait(timeout=600)
        if too_big:
            raise Reject('source tarball is larger than the source-size limit')
        if rc != 0:
            if _definitive(err):
                raise Reject('commit was not found in the repository')
            raise Transient('tarball download failed')

    def _release(self, tag):
        try:
            out = self._run(['api', f'repos/{self.repo}/releases/tags/{tag}']).stdout
        except subprocess.CalledProcessError as e:
            if _definitive(e.stderr):
                return None
            raise Transient('release lookup failed')
        return json.loads(out)

    def _tag_commit(self, tag):
        try:
            out = self._run(['api', f'repos/{self.repo}/git/ref/tags/{tag}']).stdout
        except subprocess.CalledProcessError as e:
            if _definitive(e.stderr):
                return None
            raise Transient('tag lookup failed')
        obj = json.loads(out).get('object', {})
        return obj.get('sha') if obj.get('type') == 'commit' else ''

    def publish(self, jid, commit, notes, files):
        """Create or reconcile prerelease render-<id> so that it holds exactly these bytes.

        Assets are compared by SHA-256 digest (size where GitHub reports none); differing or
        stale runner assets are replaced, a release for another commit is never touched."""
        tag = f'render-{jid}'
        want = {os.path.basename(f): (f, file_sha256(f), os.path.getsize(f)) for f in files}
        rel = self._release(tag)
        if rel is None:
            try:
                self._run(['release', 'create', tag, '--repo', self.repo, '--prerelease',
                           '--title', f'Render {jid}', '--notes', notes,
                           *(['--target', commit] if commit else []), *files])
            except subprocess.CalledProcessError:
                pass  # reconciled below
            rel = self._release(tag)
            if rel is None:
                raise Transient('release was not created')
        tag_sha = self._tag_commit(tag)
        if commit and tag_sha not in (None, commit):
            raise Conflict(f'tag {tag} already exists for a different commit')
        if not rel.get('prerelease'):
            raise Conflict(f'release {tag} exists and is not a runner prerelease')
        for a in rel.get('assets', []):
            name = a.get('name', '')
            if name not in want and _runner_asset(name):
                self._run(['api', '-X', 'DELETE', f'repos/{self.repo}/releases/assets/{a["id"]}'])
        upload = [path for name, (path, digest, size) in want.items()
                  if not _asset_matches(rel, name, digest, size)]
        if upload:
            try:
                self._run(['release', 'upload', tag, '--repo', self.repo, '--clobber', *upload])
            except subprocess.CalledProcessError:
                raise Transient('asset upload failed')
        if rel.get('draft'):
            self._run(['release', 'edit', tag, '--repo', self.repo, '--draft=false', '--prerelease'])
        rel = self._release(tag)
        if rel is None or rel.get('draft') or not all(
                _asset_matches(rel, name, digest, size) for name, (_, digest, size) in want.items()):
            raise Transient('release does not hold the expected assets yet')


def _runner_asset(name):
    return name in ('status.json', 'log.txt', 'result.tar.gz') or re.fullmatch(r'result\.tar\.gz\.part\d{3}', name) \
        or re.fullmatch(r'rejected-[a-z0-9-]+\.json', name)


def _asset_matches(rel, name, digest, size):
    for a in rel.get('assets', []):
        if a.get('name') == name and a.get('state', 'uploaded') == 'uploaded':
            d = a.get('digest')
            return d == f'sha256:{digest}' if d else a.get('size') == size
    return False


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        while chunk := f.read(MIB):
            h.update(chunk)
    return h.hexdigest()


def run_unit_active():
    r = subprocess.run(['systemctl', 'is-active', RUN_UNIT], capture_output=True, text=True, timeout=30)
    return r.stdout.strip() not in ('inactive', 'failed')


def sync(cfg, spool=SPOOL, gh=None, run_active=run_unit_active):
    gh = gh or GitHub(cfg['repo'])
    lim = cfg['limits']
    queue, out, state = (os.path.join(spool, d) for d in ('queue', 'out', 'state'))
    seen = os.path.join(state, 'seen')
    os.makedirs(seen, exist_ok=True)
    _ensure_lock(queue)
    publish_finished(cfg, gh, queue, out, state, run_active)
    cleanup(queue, out)
    fetched = 0
    for jid in gh.list_jobs(cfg['queue_branch']):
        if fetched >= MAX_JOBS_PER_SYNC:
            break
        if not ID_RE.match(jid) or os.path.exists(os.path.join(seen, jid)):
            continue
        if os.path.exists(os.path.join(queue, jid)):  # accepted before an interrupted sync
            touch(os.path.join(seen, jid))
            continue
        fetched += 1
        stage = os.path.join(queue, f'.{jid}.tmp')
        tar_path = os.path.join(state, f'{jid}.tar.gz')
        try:
            job = validate_job(gh.job_file(cfg['queue_branch'], jid), cfg, expected_id=jid)
            # Keep room for this source and for running and publishing one job, so accepted
            # sources can never leave the spool too full for any of them to run.
            need = (lim['max_source_bytes'] + lim['max_extracted_bytes'] + lim['max_workspace_bytes']
                    + lim['max_output_bytes'] + 2 * lim['spool_reserve_bytes'])
            if free_disk(spool) < need:
                raise Transient('spool is full')
            shutil.rmtree(stage, ignore_errors=True)
            os.makedirs(os.path.join(stage, 'src'), mode=0o750)
            gh.tarball(job['commit'], tar_path, lim['max_source_bytes'])
            safe_extract(tar_path, os.path.join(stage, 'src'), lim)
            write_json_atomic(os.path.join(stage, 'job.json'), job)
            os.rename(stage, os.path.join(queue, jid))
        except Transient as t:
            log(f'{jid}: {t}; retrying on a later sync')
            continue
        except Reject as r:
            write_json_atomic(os.path.join(state, f'rejected-{jid}.json'),
                              {'id': jid, 'status': 'rejected', 'reason': str(r)})
        finally:
            shutil.rmtree(stage, ignore_errors=True)
            if os.path.exists(tar_path):
                os.unlink(tar_path)
        # An id is decided once, accepted or rejected, and never fetched again.
        touch(os.path.join(seen, jid))
    publish_finished(cfg, gh, queue, out, state, run_active)


def publish_finished(cfg, gh, queue, out, state, run_active):
    """Publish decided jobs. Everything under out/ was written by job code and is untrusted:
    it is read only through O_NOFOLLOW descriptors into copies this identity owns, and only
    while this process holds the queue lock that the run unit holds for a whole run, so no job
    process exists that could still change it."""
    for name in sorted(os.listdir(state)):
        if name.startswith('rejected-') and name.endswith('.json'):
            jid = name[len('rejected-'):-5]
            path = os.path.join(state, name)
            with open(path, encoding='utf-8') as f:
                rec = json.load(f)
            try:
                gh.publish(jid, None, f'status: rejected\nreason: {rec["reason"]}', [path])
            except Transient as t:
                log(f'{jid}: {t}; retrying on a later sync')
                continue
            except Conflict as c:
                log(f'{jid}: {c}; rejection not published')
            os.unlink(path)
    if run_active():
        return
    lock = os.open(os.path.join(queue, LOCK_NAME), os.O_RDONLY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return  # a run is in progress
        _publish_outputs(cfg, gh, queue, out, state)
    finally:
        os.close(lock)


def _ensure_lock(queue):
    fd = os.open(os.path.join(queue, LOCK_NAME), os.O_RDONLY | os.O_CREAT | os.O_NOFOLLOW, 0o640)
    os.close(fd)


def _publish_outputs(cfg, gh, queue, out, state):
    for jid in sorted(os.listdir(queue)):
        jq = os.path.join(queue, jid)
        if not ID_RE.match(jid) or os.path.exists(os.path.join(jq, 'PUBLISHED')) \
                or not os.path.isfile(os.path.join(jq, 'job.json')):
            continue
        try:
            dfd = os.open(os.path.join(out, jid), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            continue  # not run yet
        try:
            raw = _read_regular(dfd, 'status.json', 64 * 1024)
            if raw is None:
                continue  # not finished (the run unit writes status.json last)
            with open(os.path.join(jq, 'job.json'), encoding='utf-8') as f:
                commit = json.load(f)['commit']  # from our own record, never from job output
            outcome = _publish_one(cfg, gh, jid, commit, dfd, raw, state)
        finally:
            os.close(dfd)
        if outcome is None:
            continue
        # Record the decision durably first; removing the source is then resumable by cleanup().
        with open(os.path.join(jq, 'PUBLISHED.tmp'), 'w', encoding='utf-8') as f:
            f.write(outcome + '\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(os.path.join(jq, 'PUBLISHED.tmp'), os.path.join(jq, 'PUBLISHED'))
        _drop_source(jq)


def _publish_one(cfg, gh, jid, commit, dfd, raw, state):
    """Stage the assets once and keep them until the release is verified, so a retry uploads the
    same bytes. Staging failures (for example ENOSPC) are transient and keep the output."""
    lim = cfg['limits']
    stage = os.path.join(state, f'publish-{jid}')
    manifest = os.path.join(stage, 'MANIFEST.json')
    if not os.path.isfile(manifest):
        shutil.rmtree(stage, ignore_errors=True)
        os.makedirs(stage, mode=0o700)
        try:
            status = _sanitize_status(raw)
            write_json_atomic(os.path.join(stage, 'status.json'), {'id': jid, 'commit': commit, **status})
            names = ['status.json']
            logdata = _read_regular(dfd, 'log.txt', LOG_CAP, truncate=True)
            if logdata is not None:
                with open(os.path.join(stage, 'log.txt'), 'wb') as f:
                    f.write(logdata)
                names.append('log.txt')
            note = ''
            try:
                parts, unreadable = _bundle_result(dfd, os.path.join(stage, 'result.tar.gz'),
                                                   lim['max_output_bytes'], lim['asset_part_bytes'])
                names += [os.path.basename(p) for p in parts]
                if unreadable:
                    note = f'\nresult INCOMPLETE: {unreadable} file(s) could not be read'
            except Reject as r:
                for n in os.listdir(stage):
                    if n.startswith('result.tar.gz'):
                        os.unlink(os.path.join(stage, n))
                note = f'\nresult not published: {r}'
            notes = f'status: {status["status"]}\nreason: {status["reason"]}{note}'
            write_json_atomic(manifest, {'names': names, 'notes': notes})
        except OSError as e:
            shutil.rmtree(stage, ignore_errors=True)
            log(f'{jid}: staging failed ({os.strerror(e.errno) if e.errno else e}); retrying on a later sync')
            return None
    with open(manifest, encoding='utf-8') as f:
        m = json.load(f)
    try:
        gh.publish(jid, commit, m['notes'], [os.path.join(stage, n) for n in m['names']])
    except Transient as t:
        log(f'{jid}: {t}; retrying on a later sync')
        return None
    except Conflict as c:
        log(f'{jid}: {c}; output discarded without publishing')
        shutil.rmtree(stage, ignore_errors=True)
        return 'conflict'
    shutil.rmtree(stage, ignore_errors=True)
    return 'published'


def _drop_source(jq):
    for name in ('src', 'job.json'):
        p = os.path.join(jq, name)
        if os.path.isdir(p) and not os.path.islink(p):
            shutil.rmtree(p, ignore_errors=True)
        elif os.path.lexists(p):
            os.unlink(p)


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
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        chunks, n = [], 0
        while n <= cap and (chunk := os.read(fd, min(MIB, cap + 1 - n))):
            chunks.append(chunk)
            n += len(chunk)
    finally:
        os.close(fd)
    data = b''.join(chunks)
    if len(data) > cap:
        if not truncate:
            return None
        data = data[:cap] + b'\n[log truncated]\n'
    return data


def _bundle_result(dfd, bundle, cap, part_bytes):
    """Tar out/<id>/result through directory descriptors, then split it into release assets.

    Links and special files are skipped, and a component swapped for a symlink fails to open
    instead of being followed. Returns (asset paths, number of unreadable regular files)."""
    try:
        rfd = os.open('result', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
    except OSError:
        return [], 0
    counts = {'bytes': 0, 'unreadable': 0}
    try:
        with tarfile.open(bundle, 'w:gz', format=tarfile.PAX_FORMAT) as tf:
            _add_dir(tf, rfd, 'result', counts, cap)
    finally:
        os.close(rfd)
    if os.path.getsize(bundle) <= part_bytes:
        return [bundle], counts['unreadable']
    parts, size = [], os.path.getsize(bundle)
    with open(bundle, 'rb') as src:
        while src.tell() < size:
            part = f'{bundle}.part{len(parts):03d}'
            left = part_bytes
            with open(part, 'wb') as f:
                while left and (chunk := src.read(min(MIB, left))):
                    f.write(chunk)
                    left -= len(chunk)
            parts.append(part)
    os.unlink(bundle)
    return parts, counts['unreadable']


def _add_dir(tf, dfd, arc, counts, cap, depth=0):
    if depth > 64:
        raise Reject('result tree is too deep')
    ti = tarfile.TarInfo(arc)
    ti.type, ti.mode, ti.mtime = tarfile.DIRTYPE, 0o755, int(time.time())
    tf.addfile(ti)
    for name in sorted(os.listdir(dfd)):
        try:
            st = os.stat(name, dir_fd=dfd, follow_symlinks=False)
        except OSError:
            continue  # vanished
        if not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)):
            continue  # symlinks and special files are excluded by design
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_DIRECTORY if stat.S_ISDIR(st.st_mode) else 0)
        try:
            fd = os.open(name, flags, dir_fd=dfd)
        except OSError:
            counts['unreadable'] += 1
            continue
        try:
            st = os.fstat(fd)
            if stat.S_ISDIR(st.st_mode):
                _add_dir(tf, fd, f'{arc}/{name}', counts, cap, depth + 1)
            elif stat.S_ISREG(st.st_mode):
                counts['bytes'] += st.st_size
                if counts['bytes'] > cap:
                    raise Reject('result is larger than the output-size limit')
                ti = tarfile.TarInfo(f'{arc}/{name}')
                ti.size, ti.mode, ti.mtime = st.st_size, 0o644, int(st.st_mtime)
                with os.fdopen(os.dup(fd), 'rb') as f:
                    tf.addfile(ti, f)
        finally:
            os.close(fd)


def cleanup(queue, out):
    """Finish interrupted publications and remove published jobs once their output is gone."""
    for jid in os.listdir(queue):
        jq = os.path.join(queue, jid)
        if jid.startswith('.') and jid.endswith('.tmp'):
            shutil.rmtree(jq, ignore_errors=True)
        elif os.path.exists(os.path.join(jq, 'PUBLISHED')):
            _drop_source(jq)
            if not os.path.lexists(os.path.join(out, jid)):
                shutil.rmtree(jq, ignore_errors=True)


# ---------------------------------------------------------------- run (krutrok-job, sandboxed)

def run(cfg, spool=SPOOL, meminfo='/proc/meminfo', poll_seconds=2.0, now=time.time, cgroup_procs=None):
    queue, out = os.path.join(spool, 'queue'), os.path.join(spool, 'out')
    try:
        lock = os.open(os.path.join(queue, LOCK_NAME), os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return 'no-lock'  # sync creates the lock file; nothing has been fetched yet
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 'busy'  # sync is reading finished output
        return _run_locked(cfg, queue, out, meminfo, poll_seconds, now, cgroup_procs)
    finally:
        os.close(lock)


def _run_locked(cfg, queue, out, meminfo, poll_seconds, now, cgroup_procs):
    pending, interrupted = [], False
    for jid in sorted(os.listdir(out)):
        jo = os.path.join(out, jid)
        if os.path.islink(jo) or not os.path.isdir(jo):
            os.unlink(jo)
        elif not os.path.isdir(os.path.join(queue, jid)) or os.path.exists(os.path.join(queue, jid, 'PUBLISHED')):
            shutil.rmtree(jo, ignore_errors=True)
        else:
            pending.append(jid)
            interrupted |= not os.path.exists(os.path.join(jo, 'status.json'))
    if interrupted:
        # A run ended without its final cleanup, so job code may have written into any of these
        # directories: keep no result from them, only a failure record.
        for jid in pending:
            jo = os.path.join(out, jid)
            for name in os.listdir(jo):
                p = os.path.join(jo, name)
                shutil.rmtree(p, ignore_errors=True) if os.path.isdir(p) and not os.path.islink(p) else os.unlink(p)
            _status(jo, jid, 'failed', 'run was interrupted (host restart or unit stop)')
    if pending:
        # One job's files at a time: the next job starts only after this output is published.
        return 'waiting-for-publish'
    for jid in sorted(os.listdir(queue)):
        jq = os.path.join(queue, jid)
        if ID_RE.match(jid) and os.path.isfile(os.path.join(jq, 'job.json')) \
                and not os.path.exists(os.path.join(jq, 'PUBLISHED')):
            return run_one(cfg, jid, jq, os.path.join(out, jid), meminfo, poll_seconds, now, cgroup_procs)
    return None


def _reap_cgroup(cgroup_procs):
    """Kill every other process in this unit's cgroup (they all run as this identity), so no job
    process survives into the completion step. Without a readable cgroup.procs (tests) it is a no-op."""
    if not cgroup_procs or not os.path.exists(cgroup_procs):
        return
    me = os.getpid()
    for _ in range(1000):
        with open(cgroup_procs, encoding='ascii') as f:
            others = [int(x) for x in f.read().split() if int(x) != me]
        if not others:
            return
        for pid in others:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.05)
    raise SystemExit('could not stop all job processes')


def run_one(cfg, jid, jq, jo, meminfo, poll_seconds, now, cgroup_procs=None):
    lim = cfg['limits']
    with open(os.path.join(jq, 'job.json'), 'rb') as f:
        job = validate_job(f.read(), cfg, expected_id=jid)  # re-validate: the spool is not trusted
    # Admission happens before the output directory exists, so a refused job is retried later.
    if mem_available(meminfo) < lim['job_memory_bytes'] + lim['host_reserve_bytes']:
        return 'deferred'
    if free_disk(os.path.dirname(jo)) < lim['max_workspace_bytes'] + lim['max_output_bytes'] + lim['spool_reserve_bytes']:
        return 'deferred'  # room for the workspace plus the sync side's publication copy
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
    reason, polls, p = None, 0, None
    with open(os.path.join(jo, 'log.txt'), 'wb') as logf:
        try:
            p = subprocess.Popen(argv, cwd=work, env=env, stdin=subprocess.DEVNULL, stdout=logf,
                                 stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as e:
            reason = f'tool could not be started: {e.strerror}'
        while p is not None and p.poll() is None:
            time.sleep(poll_seconds)
            polls += 1
            if now() > deadline:
                reason = 'timeout'
            elif mem_available(meminfo) < lim['kill_below_available_bytes']:
                reason = 'host memory reserve reached'
            elif free_disk(jo) < lim['spool_reserve_bytes']:
                reason = 'spool is full'
            elif polls % 5 == 0 and tree_bytes(jo) > lim['max_workspace_bytes']:
                reason = 'workspace size limit reached'
            if reason:
                _kill_group(p)
                break
    if p is not None and p.poll() is None:
        _kill_group(p)
    _reap_cgroup(cgroup_procs)
    # No job process is left. Remove anything the job created outside its own directory.
    out = os.path.dirname(jo)
    for other in os.listdir(out):
        if other != jid:
            po = os.path.join(out, other)
            shutil.rmtree(po, ignore_errors=True) if os.path.isdir(po) and not os.path.islink(po) else os.unlink(po)
    shutil.rmtree(work, ignore_errors=True)
    _normalize(result)
    if reason is None and tree_bytes(result) > lim['max_output_bytes']:
        reason = 'output size limit reached'
    if reason is None and p.returncode != 0:
        reason = f'tool exited with status {p.returncode}'
    status = 'failed' if reason else 'succeeded'
    _status(jo, jid, status, reason or '', round(now() - start))
    return status


def _normalize(path):
    """Give the result to the publishing group read-only, whatever modes the job chose.

    Runs after the job's process group is gone. Entries are classified with lstat and changed by
    name relative to a directory descriptor, so modes without read permission (for example 000)
    are repaired too; symlinks are never changed (they are not published)."""
    try:
        gid = os.stat(os.path.dirname(path)).st_gid
        st = os.lstat(path)
        if not stat.S_ISDIR(st.st_mode):
            return
        os.chmod(path, 0o750)
        os.chown(path, -1, gid, follow_symlinks=False)
        root = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return
    _normalize_fd(root, gid, 0)


def _normalize_fd(dfd, gid, depth):
    try:
        if depth > 64:
            return
        for name in os.listdir(dfd):
            try:
                st = os.stat(name, dir_fd=dfd, follow_symlinks=False)
                if stat.S_ISDIR(st.st_mode):
                    os.chmod(name, 0o750, dir_fd=dfd)
                    os.chown(name, -1, gid, dir_fd=dfd, follow_symlinks=False)
                    _normalize_fd(os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd),
                                  gid, depth + 1)
                elif stat.S_ISREG(st.st_mode):
                    os.chmod(name, 0o640, dir_fd=dfd)
                    os.chown(name, -1, gid, dir_fd=dfd, follow_symlinks=False)
            except OSError:
                continue
    finally:
        os.close(dfd)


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


def _status(jo, jid, status, reason, seconds=0):
    write_json_atomic(os.path.join(jo, 'status.json'),
                      {'id': jid, 'status': status, 'reason': reason, 'seconds': seconds})


# ---------------------------------------------------------------- selfcheck

PROTECTED_PATHS = ('/etc/gille-inference', '/var/lib/gille-inference', '/var/lib/gille-inference-accounted',
                   '/home/magnus', '/home/claude-op', '/etc/claude-op')


def _own_cgroup(proc_cgroup='/proc/self/cgroup'):
    with open(proc_cgroup, encoding='ascii') as f:
        for line in f:
            if line.startswith('0::'):
                return line[3:].strip()
    return ''


def _loopback_filtered(port=9, timeout=3):
    """True if a loopback connect is blocked by the unit IP filter.

    Without a filter, loopback always answers at once: connected or ECONNREFUSED. With
    IPAddressDeny= the kernel drops the packet, which reports EPERM or never completes."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(('127.0.0.1', port))
        return False
    except socket.timeout:
        return True
    except OSError as e:
        return e.errno == errno.EPERM
    finally:
        s.close()


def selfcheck(command, cfg, proc_cgroup='/proc/self/cgroup', cgroup_root='/sys/fs/cgroup'):
    """Fail closed unless the unit's sandbox is in force. A process started outside its unit, or a
    unit whose hardening was weakened by a drop-in, runs nothing."""
    problems = []
    if os.geteuid() == 0:
        problems.append('running as root')
    unit = RUN_UNIT if command == 'run' else SYNC_UNIT
    cg = _own_cgroup(proc_cgroup)
    if not cg.endswith('/' + unit):
        problems.append(f'not running in {unit}')
    for p in PROTECTED_PATHS:
        if os.path.exists(p) and os.access(p, os.R_OK | os.X_OK):
            problems.append(f'{p} is accessible')
    if command == 'run':
        for fam in (socket.AF_INET, socket.AF_INET6, socket.AF_UNIX):
            try:
                socket.socket(fam, socket.SOCK_STREAM).close()
                problems.append(f'socket family {fam.name} is available')
            except OSError:
                pass
        if os.path.exists('/dev/dri') or os.path.exists('/dev/kfd'):
            problems.append('GPU devices are visible')
        if os.path.exists('/run/dbus') or os.path.exists('/run/systemd/private'):
            problems.append('/run is not private')
        try:
            base = os.path.join(cgroup_root, cg.lstrip('/'))
            with open(os.path.join(base, 'memory.max'), encoding='ascii') as f:
                mmax = f.read().strip()
            with open(os.path.join(base, 'memory.swap.max'), encoding='ascii') as f:
                smax = f.read().strip()
            if mmax == 'max' or int(mmax) > cfg['limits']['job_memory_bytes']:
                problems.append(f'cgroup memory.max {mmax} exceeds job_memory_bytes')
            if smax != '0':
                problems.append(f'cgroup memory.swap.max is {smax}, not 0')
        except (OSError, ValueError):
            problems.append('cgroup memory limits could not be read')
    elif not _loopback_filtered():
        problems.append('loopback is not blocked by the unit IP filter')
    if problems:
        raise SystemExit('selfcheck failed: ' + '; '.join(problems))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('command', choices=('sync', 'run'))
    ap.add_argument('--config', default=CONFIG_PATH)
    a = ap.parse_args(argv)
    os.umask(0o027)
    cfg = load_config(a.config)
    selfcheck(a.command, cfg)
    if a.command == 'sync':
        sync(cfg)
    else:
        cg = _own_cgroup()
        print(run(cfg, cgroup_procs=os.path.join('/sys/fs/cgroup', cg.lstrip('/'), 'cgroup.procs')) or 'idle')


if __name__ == '__main__':
    sys.exit(main())
