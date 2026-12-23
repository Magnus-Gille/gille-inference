#!/usr/bin/python3
"""Fixed SSH forced command for the dedicated, offline M5 build account.

No caller-controlled host command, host path, environment, network or image. The
container is untrusted: only its snapshot and per-repo caches are writable.
All stdout is version-1 NDJSON; infrastructure failures are distinct from tests.
"""
import base64
import contextlib
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import selectors
import select
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid

MAX_ARCHIVE = 128 * 1024 * 1024
MAX_FILE = 16 * 1024 * 1024
MAX_PULL = 32 * 1024 * 1024
MAX_OUTPUT = 256 * 1024 * 1024
WALL_SECONDS = 1800
ROOT = Path('/var/lib/gille-build')
CONFIG = Path('/etc/gille-build.json')
USER = 'gille-build'
MINIMUM_FREE_BYTES = 1024 ** 3
WARNING_FREE_BYTES = 8 * 1024 ** 3
MAX_CAPACITY_VALUE = (1 << 53) - 1
MAX_FILESYSTEM_BYTES = 64 * 1024 ** 3
# Owner-imported, read-only public inputs (INFER-571). Only root writes this tree, through
# scripts/import-m5-build-fixture.py; the build account and its containers can only read it.
FIXTURE_ROOT = Path('/var/lib/gille-build-fixtures')
MAX_FIXTURES = 4
MAX_FIXTURE_FILE = 160 * 1024 * 1024
# Adding or changing a fixture is a reviewed code change: every file is pinned here.
FIXTURES = {
    'sou40-v1': {
        'SoU40.mp3': '2cba7817151c53038413bfd8eb502374720685b6d2f0deb3a0c0ab93b0c5ace6',
        'SoU40.wav': '8ea81aa242e3161abf862028760a87f715e91fa9c00ea014396cb11772b70065',
        'SoU40.rttm': 'cd82b9781d33b390ba3bfed5503ae3529aa0d24c2dc04f6cfb86bb219e527370',
        'kb-whisper-base-q5_0.bin': 'aead29b356bca8840e72a8dc2286e2d69e6702639751a1e60cb3c8eacefec546',
        'pyannote-segmentation-3.0.onnx': '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079',
        'wespeaker-resnet34-lm.onnx': '7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068',
        'eval_der.py': '2c24fa439f71a8988e4f6755b775a8880a1c9d7997eea59705cabb6edee611ee',
    },
}


class BuildError(Exception):
    """Only static, content-free diagnostics may be emitted to the caller."""

    def __init__(self, message, diagnostic_code=None):
        super().__init__(message)
        # Allowlisted machine-readable cause; the client maps it to its own fixed sentence.
        self.diagnostic_code = diagnostic_code


def safe_path(value):
    if (not isinstance(value, str) or not value or len(value.encode('utf8')) > 4096
            or '\\' in value or '\0' in value or value.startswith('/')):
        raise BuildError('Unsafe build path; use a relative regular file.')
    parts = value.split('/')
    if any(p in ('', '.', '..') or p.lower().startswith('.env')
           or p.lower() in ('secrets', '.git') for p in parts):
        raise BuildError('Protected or unsafe build path refused.')
    return str(PurePosixPath(value))


def validate_request(value):
    if not isinstance(value, dict) or set(value) - {
        'version', 'repo_id', 'worktree_id', 'command', 'toolchain', 'pull', 'archive_bytes',
        'fixtures'
    }:
        raise BuildError('Invalid build protocol header.')
    if value.get('version') != 1 or isinstance(value.get('version'), bool):
        raise BuildError('Unsupported build protocol version.')
    for key in ('repo_id', 'worktree_id'):
        if not isinstance(value.get(key), str) or not re.fullmatch('[a-f0-9]{64}', value[key]):
            raise BuildError('Invalid build identity.')
    command = value.get('command')
    if (not isinstance(command, list) or not 1 <= len(command) <= 128
            or any(not isinstance(a, str) or '\0' in a or len(a.encode('utf8')) > 4096 for a in command)
            or not command[0]):
        raise BuildError('Build command must be a bounded argv array.')
    executable = command[0].split('/')[-1]
    if (executable in ('swift', 'xcrun', 'xcodebuild', 'codesign', 'productbuild', 'notarytool')
            or any('apple-darwin' in a for a in command)
            or (executable == 'cargo' and 'tauri' in command and 'build' in command)):
        raise BuildError('macOS-only job: run locally or on a GitHub macOS runner.')
    channel = value.get('toolchain')
    if channel is not None and (not isinstance(channel, str) or not re.fullmatch(r'(?:stable|[0-9]+\.[0-9]+(?:\.[0-9]+)?)', channel)):
        raise BuildError('Use a pinned numeric Rust toolchain or stable.')
    if channel is not None and executable != 'cargo':
        raise BuildError('Rust toolchain selection is only supported for cargo commands.')
    pulls = value.get('pull')
    if not isinstance(pulls, list) or len(pulls) > 32 or len(set(p for p in pulls if isinstance(p, str))) != len(pulls):
        raise BuildError('Invalid artifact selection.')
    for path in pulls:
        safe_path(path)
    fixtures = value.get('fixtures', [])
    if (not isinstance(fixtures, list) or not fixtures and 'fixtures' in value
            or len(fixtures) > MAX_FIXTURES
            or any(not isinstance(f, str) for f in fixtures)
            or len(set(fixtures)) != len(fixtures)):
        raise BuildError('Duplicate or excessive fixture selection.')
    if any(f not in FIXTURES for f in fixtures):
        raise BuildError('Unknown fixture ID.', 'build_fixture_unknown')
    length = value.get('archive_bytes')
    if type(length) is not int or not 0 < length <= MAX_ARCHIVE:
        raise BuildError('Snapshot exceeds the 128 MiB transfer limit.')
    return value


def read_request(stream, first_line=None):
    if first_line is None:
        first_line, value = read_header_line(stream)
    else:
        try:
            value = json.loads(first_line)
        except (ValueError, UnicodeError) as exc:
            raise BuildError('Invalid build header JSON.') from exc
    request = validate_request(value)
    payload = tempfile.TemporaryFile()
    try:
        remaining = request['archive_bytes']
        while remaining:
            block = stream.read(min(65536, remaining))
            if not block:
                raise BuildError('Truncated build snapshot.')
            payload.write(block)
            remaining -= len(block)
        if stream.read(1):
            raise BuildError('Unexpected bytes after build snapshot.')
        payload.seek(0)
        return request, payload
    except BaseException:
        payload.close()
        raise


def extract_snapshot(payload, destination):
    total = 0
    seen = set()
    try:
        with tarfile.open(fileobj=payload, mode='r:') as archive:
            for member in archive:
                path = safe_path(member.name)
                if path in seen or len(seen) >= 100000 or member.issparse():
                    raise BuildError('Duplicate, sparse or excessive snapshot members.')
                seen.add(path)
                if not member.isfile() or member.size < 0:
                    raise BuildError('Only regular files may enter a build snapshot.')
                total += member.size
                if total > MAX_ARCHIVE:
                    raise BuildError('Expanded snapshot exceeds its size limit.')
                target = destination / path
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                source = archive.extractfile(member)
                # destination is a NEW private directory, never an old/container-written tree.
                with source, open(target, 'xb') as output:
                    shutil.copyfileobj(source, output, length=65536)
                target.chmod(0o700 if member.mode & 0o111 else 0o600)
    except (tarfile.TarError, OSError, ValueError) as exc:
        raise BuildError('Invalid or conflicting snapshot archive.') from exc


def read_artifact(root, relative):
    parts = safe_path(relative).split('/')
    current = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts[:-1]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current)
            os.close(current)
            current = next_fd
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=current)
        with os.fdopen(fd, 'rb') as source:
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > MAX_FILE:
                raise BuildError('Artifact must be a single-link regular file under 16 MiB.')
            data = source.read(MAX_FILE + 1)
            after = os.fstat(source.fileno())
            if len(data) > MAX_FILE or (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                raise BuildError('Artifact changed during collection.')
            return data
    except OSError as exc:
        raise BuildError('Selected artifact missing or unsafe.') from exc
    finally:
        os.close(current)


def fixture_file_digest(directory, name, owner):
    """Hash one pinned fixture file through its descriptor; refuse links and writable modes."""
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, 'rb') as source:
        before = os.fstat(source.fileno())
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                or (owner is not None and before.st_uid != owner) or before.st_mode & 0o022
                or not 0 < before.st_size <= MAX_FIXTURE_FILE):
            raise BuildError('Fixture file must be a single-link, owner-controlled, bounded regular file.',
                             'build_fixture_unavailable')
        checksum = hashlib.sha256()
        unread = before.st_size
        while unread:
            block = source.read(min(unread, 1024 * 1024))
            if not block:
                raise BuildError('Fixture file changed during verification.')
            checksum.update(block)
            unread -= len(block)
        after = os.fstat(source.fileno())
        if source.read(1) or (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise BuildError('Fixture file changed during verification.')
        return checksum.hexdigest()


def owner_directory(path, owner, parent=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    info = os.fstat(fd)
    if info.st_uid != owner or info.st_mode & 0o022:
        os.close(fd)
        raise BuildError('Fixture directory must be owner-controlled and not group/world-writable.',
                         'build_fixture_unavailable')
    return fd


def verify_fixture(fixture_id, root=None, owner=0, directory_name=None):
    """Return the pinned digests of an installed fixture, or refuse it as a whole."""
    manifest = FIXTURES.get(fixture_id)
    if manifest is None:
        raise BuildError('Unknown fixture.')
    try:
        base = owner_directory(str(root or FIXTURE_ROOT), owner)
        try:
            directory = owner_directory(directory_name or fixture_id, owner, base)
            try:
                if sorted(os.listdir(directory)) != sorted(manifest):
                    raise BuildError('Fixture directory does not hold exactly its pinned files.',
                                     'build_fixture_unavailable')
                digests = {name: fixture_file_digest(directory, name, owner) for name in sorted(manifest)}
            finally:
                os.close(directory)
        finally:
            os.close(base)
    except OSError as exc:
        raise BuildError('Fixture missing or unsafe; ask the owner to import it.',
                         'build_fixture_unavailable') from exc
    if digests != manifest:
        raise BuildError('Fixture does not match its pinned SHA-256 digests.', 'build_fixture_unavailable')
    return digests


@contextlib.contextmanager
def fixture_lock(state, fixtures):
    """Fixture jobs are benchmarks: run at most one at a time on the shared host."""
    if not fixtures:
        yield None
        return
    handle = os.open(state / 'fixture-job.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise BuildError('Another fixture job is running; retry after it finishes.',
                             'build_fixture_busy') from exc
        yield handle
    finally:
        os.close(handle)


FIXTURE_ACTIVE = 'fixture-active'
PREWARM_ACTIVE = 'prewarm-active'


def fixture_lock_held(locks):
    """True while any process (a live fixture worker or its launcher) holds the fixture lock."""
    try:
        handle = os.open(locks / 'fixture-job.lock', os.O_RDWR | os.O_NOFOLLOW)
    except FileNotFoundError:
        return False
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    finally:
        os.close(handle)  # also drops a probe lock that was taken
    return False


def fixture_marker_tree(locks):
    """The worktree named by an unresolved fixture marker, if any (cleanup never touches it)."""
    try:
        recorded = (locks / FIXTURE_ACTIVE).read_text()[:256]
    except FileNotFoundError:
        return None
    return recorded.partition(' ')[2] or '*'
PROC = Path('/proc')


def launcher_alive(name):
    """True while any process of this account still carries the container name in its argv.

    A worker killed while `podman run` starts leaves a detached launcher that can still
    register the container. While it lives, an absent container proves nothing; once no
    process names it and podman reports no container, none can appear.
    """
    marker = name.encode()
    uid = os.getuid()
    try:
        entries = list(PROC.iterdir())
    except OSError as exc:
        raise BuildError('Cannot confirm the previous fixture launch has ended; retry later.',
                         'build_fixture_busy') from exc
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            if entry.stat().st_uid != uid:
                continue
            argv = (entry / 'cmdline').read_bytes().split(b'\0')
        except OSError:
            continue  # exited meanwhile
        if marker in argv:
            return True
    return False


def check_fixture_residue(config, locks, worktree_id=None):
    """Refuse a fixture job while an earlier one's container is not confirmed gone.

    The fixture lock dies with its worker, but a container whose removal failed or was never
    confirmed can keep running. Its server-generated name and worktree stay recorded until
    podman reports that it no longer exists. With worktree_id (a plain build), only a residue
    in that same worktree refuses, and the marker is left for the next fixture job to clear.
    """
    marker = locks / FIXTURE_ACTIVE
    try:
        fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return
    with os.fdopen(fd) as handle:
        recorded = handle.read(256)
    name, _, owner_tree = recorded.partition(' ')
    if (not re.fullmatch('m5-build-[a-f0-9]{32}', name)
            or not re.fullmatch('[a-f0-9]{64}', owner_tree)):
        raise BuildError('Fixture job state is unsafe; ask the owner to check the builder.',
                         'build_fixture_busy')
    if worktree_id is not None and owner_tree != worktree_id:
        return
    # Order matters: first prove no launcher can still create the container (none holds the
    # inherited fixture lock, none names it), then that the container is absent. The reverse
    # leaves a window where it registers between the checks. A fixture job already holds the
    # lock itself, so only a plain build probes it.
    busy = (worktree_id is not None and fixture_lock_held(locks)) or launcher_alive(name)
    if not busy:
        try:
            exists = subprocess.run([config['podman'], 'container', 'exists', name], env=runtime_environment(),
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
            busy = exists.returncode != 1
        except (subprocess.SubprocessError, OSError):
            busy = True  # unprovable is busy: keep the marker, protect only its worktree
    if busy:
        raise BuildError('A previous fixture job is not yet confirmed stopped; retry later.',
                         'build_fixture_busy')
    if worktree_id is None:
        marker.unlink()


PREWARM_NAME_RE = re.compile(rb'gille-prewarm-[a-f0-9]{12}')


def prewarm_launcher_alive(name=None):
    """True while any process of this account carries a prewarm container name in argv."""
    target = name.encode() if name is not None else None
    uid = os.getuid()
    try:
        entries = list(PROC.iterdir())
    except OSError as exc:
        raise BuildError('Cannot verify no prewarm launcher is running; retry later.') from exc
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            if entry.stat().st_uid != uid:
                continue
            argv = (entry / 'cmdline').read_bytes().split(b'\0')
        except OSError:
            continue
        for arg in argv:
            if (arg == target) if target is not None else bool(PREWARM_NAME_RE.fullmatch(arg)):
                return True
    return False


def check_prewarm_residue(config, locks):
    """Refuse any build while a prewarm container, launcher, or unresolved marker survives (INFER-576)."""
    marker = locks / PREWARM_ACTIVE
    try:
        fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        marker_present = False
        recorded = None
    except OSError as exc:
        raise BuildError('Prewarm state is unsafe; operator cleanup required before the next build.') from exc
    else:
        marker_present = True
        with os.fdopen(fd) as handle:
            recorded = handle.read(256).strip()
        if not re.fullmatch(r'gille-prewarm-[a-f0-9]{12}', recorded):
            raise BuildError('Prewarm state is unsafe; operator cleanup required before the next build.')
    # Scan /proc even when no marker exists so a launcher orphaned before registration is caught.
    if prewarm_launcher_alive() or (recorded is not None and prewarm_launcher_alive(recorded)):
        raise BuildError('A previous prewarm container is not yet confirmed removed; operator cleanup '
                         'required (podman rm --force as gille-build).')
    if recorded is not None:
        try:
            exists = subprocess.run([config['podman'], 'container', 'exists', recorded],
                                    env=runtime_environment(), stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, timeout=10)
            busy = exists.returncode != 1
        except (subprocess.SubprocessError, OSError, KeyError):
            busy = True
        if busy:
            raise BuildError('A previous prewarm container is not yet confirmed removed; operator cleanup '
                             'required (podman rm --force as gille-build).')
    try:
        listed = subprocess.run(
            [config['podman'], 'ps', '-a', '--filter', 'name=^gille-prewarm-', '--format', '{{.Names}}'],
            env=runtime_environment(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, timeout=10)
    except (subprocess.SubprocessError, OSError, KeyError) as exc:
        raise BuildError('Cannot verify no prewarm container is running; retry later.') from exc
    if listed.returncode != 0:
        raise BuildError('Cannot verify no prewarm container is running; retry later.')
    if any(line.strip().startswith('gille-prewarm-') for line in listed.stdout.splitlines()):
        raise BuildError('A prewarm container is still present; operator cleanup required '
                         '(podman rm --force as gille-build).')
    if marker_present:
        marker.unlink(missing_ok=True)


@contextlib.contextmanager
def job_locks(state, identity):
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    handles = []
    try:
        handle = os.open(state / ('worktree-' + identity + '.lock'), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        handles.append(handle)
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise BuildError('This worktree already has a build; retry after it finishes.') from exc
        for index in range(3):
            slot = os.open(state / ('slot-' + str(index) + '.lock'), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
                handles.append(slot)
                break
            except BlockingIOError:
                os.close(slot)
        else:
            raise BuildError('All three build slots are busy; retry later.')
        yield
    finally:
        for handle in reversed(handles):
            os.close(handle)


def private_directory(path):
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise BuildError('Build state ownership or permissions are unsafe.')
    return path


def validate_runtime_info(info):
    host = info.get('host', {}) if isinstance(info, dict) else {}
    if (host.get('security', {}).get('rootless') is not True
            or host.get('cgroupVersion') != 'v2' or host.get('cgroupManager') != 'systemd'):
        raise BuildError('Rootless Podman with systemd cgroup v2 is required; no unsafe fallback.')


def observe_capacity():
    usage = shutil.disk_usage(ROOT)
    values = (usage.total, usage.used, usage.free)
    if any(type(value) is not int or value < 0 or value > MAX_CAPACITY_VALUE for value in values):
        raise BuildError('Build filesystem capacity observation is invalid.')
    if usage.used > usage.total or usage.free > usage.total:
        raise BuildError('Build filesystem capacity observation is inconsistent.')
    return {
        'total_bytes': usage.total,
        'used_bytes': usage.used,
        'free_bytes': usage.free,
        'minimum_free_bytes': MINIMUM_FREE_BYTES,
        'warning_free_bytes': WARNING_FREE_BYTES,
        'observed_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    }


def load_config(*, check_capacity=True, create_root=True):
    info = CONFIG.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise BuildError('Build config must be root-owned and not group/world-writable.')
    value = json.loads(CONFIG.read_text())
    if (not isinstance(value, dict) or set(value) != {'version', 'image', 'podman'}
            or value['version'] != 1 or value['podman'] != '/usr/bin/podman'
            or not isinstance(value['image'], str)
            or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[a-f0-9]{64}', value['image'])):
        raise BuildError('Use the closed version-1 config and an immutable builder image digest.')
    runtime = Path(value['podman']).stat()
    if runtime.st_uid != 0 or runtime.st_mode & 0o022:
        raise BuildError('Podman executable must be root-owned and not writable by the build account.')
    account = pwd.getpwnam(USER)
    if os.getuid() == 0 or os.getuid() != account.pw_uid or Path(account.pw_dir) != ROOT:
        raise BuildError('Worker must run only as the dedicated unprivileged build account.')
    if create_root:
        private_directory(ROOT)
    else:
        root_info = ROOT.lstat()
        if not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid != account.pw_uid or root_info.st_mode & 0o077:
            raise BuildError('Build state ownership or permissions are unsafe.')
    if not os.path.ismount(ROOT):
        raise BuildError('Build home must be a separate capacity-bounded filesystem.')
    if check_capacity:
        capacity = observe_capacity()
        if capacity['total_bytes'] > MAX_FILESYSTEM_BYTES:
            raise BuildError('Build filesystem must be at most 64 GiB.')
        if capacity['free_bytes'] < MINIMUM_FREE_BYTES:
            raise BuildError('Build filesystem must be at most 64 GiB with at least 1 GiB free.')
    return value


def runtime_environment():
    # Deliberately do not inherit SSH/environment credentials, proxy vars, agent
    # sockets, providers, registry auth, or the operator/gateway home.
    uid = os.getuid()
    return {'PATH': '/usr/bin:/bin', 'HOME': str(ROOT), 'USER': USER,
            'LOGNAME': USER, 'LANG': 'C.UTF-8', 'XDG_RUNTIME_DIR': '/run/user/' + str(uid),
            'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/run/user/' + str(uid) + '/bus'}


def container_command(config, repo, name, request):
    workspace = repo / 'worktrees' / request['worktree_id'] / 'source'
    target = repo / 'worktrees' / request['worktree_id'] / 'target'
    cache = repo / 'cache'
    command = list(request['command'])
    if request.get('toolchain'):
        if len(command) > 1 and command[1].startswith('+'):
            raise BuildError('Do not combine --toolchain with a cargo +toolchain argument.')
        command.insert(1, '+' + request['toolchain'])
    return [config['podman'], 'run', '--name', name, '--rm', '--pull=never', '--network=none',
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
            '--userns=keep-id', '--cpus=2', '--cpu-shares=128', '--memory=8g',
            '--memory-swap=8g', '--pids-limit=512', '--stop-timeout=5', '--timeout=1800',
            '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--workdir=/workspace',
            '--mount', 'type=bind,src=' + str(workspace) + ',dst=/workspace,rw',
            '--mount', 'type=bind,src=' + str(target) + ',dst=/target,rw',
            '--mount', 'type=bind,src=' + str(cache) + ',dst=/cache,rw',
            *[arg for fixture in request.get('fixtures', []) for arg in (
                '--mount', 'type=bind,src=' + str(FIXTURE_ROOT / fixture)
                + ',dst=/fixtures/' + fixture + ',ro=true')],
            '--env', 'HOME=/tmp/home', '--env', 'CARGO_HOME=/cache/cargo',
            '--env', 'CARGO_TARGET_DIR=/target', '--env', 'CARGO_NET_OFFLINE=true',
            '--env', 'RUSTUP_AUTO_INSTALL=0', '--env', 'RUSTC_WRAPPER=sccache',
            '--env', 'SCCACHE_DIR=/cache/sccache',
            '--env', 'SCCACHE_CACHE_SIZE=4G', '--env', 'npm_config_cache=/cache/npm',
            '--env', 'npm_config_offline=true', '--env', 'npm_config_audit=false',
            '--entrypoint', command[0], config['image'], *command[1:]]


def emit(kind, **fields):
    sys.stdout.write(json.dumps(dict(type=kind, **fields), separators=(',', ':')) + '\n')
    sys.stdout.flush()


def read_header_line(stream):
    line = stream.readline(8193)
    if len(line) > 8192 or not line.endswith(b'\n'):
        raise BuildError('Missing or oversized build header.')
    try:
        return line, json.loads(line)
    except (ValueError, UnicodeError) as exc:
        raise BuildError('Invalid build header JSON.') from exc


def read_status_request(stream, value):
    if (not isinstance(value, dict) or set(value) != {'version', 'operation'}
            or value.get('version') != 1 or isinstance(value.get('version'), bool)
            or value.get('operation') != 'status'):
        raise BuildError('Invalid status protocol request.')
    if stream.read(1):
        raise BuildError('Unexpected bytes after status request.')


def is_status_request(value):
    return isinstance(value, dict) and 'operation' in value


def stop_container(config, name, env):
    # Container name is server-generated, never a caller-supplied identifier.
    stopped = subprocess.run([config['podman'], 'rm', '--force', '--time=5', name],
                             env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
    if stopped.returncode:
        # Distinguish already-removed from unknown failure; never declare cleanup
        # success based on a failed mutation or quietly leave an unbounded job.
        exists = subprocess.run([config['podman'], 'container', 'exists', name],
                                env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        if exists.returncode != 1:
            raise BuildError('Build container cleanup failed; operator intervention required.')


def client_gone():
    # A silent container must not wait until its next write to notice a dead
    # SSH channel. poll() reports a pipe writer's missing reader without writing.
    fd = sys.stdout.fileno()
    info = os.fstat(fd)
    if not (stat.S_ISFIFO(info.st_mode) or stat.S_ISSOCK(info.st_mode)):
        return False  # local/operator redirection; runtime timeout still applies
    channel = select.poll()
    channel.register(fd, select.POLLERR | select.POLLHUP)
    return bool(channel.poll(0))


def run_container(config, repo, request, name=None, hold_fd=None):
    env = runtime_environment()
    result = subprocess.run([config['podman'], 'info', '--format=json'], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
    if result.returncode or len(result.stdout) > 1024 * 1024:
        raise BuildError('Podman runtime unavailable; no local or privileged fallback.')
    try:
        validate_runtime_info(json.loads(result.stdout))
    except ValueError as exc:
        raise BuildError('Invalid Podman runtime evidence.') from exc
    name = name or 'm5-build-' + uuid.uuid4().hex
    started = time.monotonic()
    count = 0
    process = None
    try:
        # A fixture job's lock descriptor is inherited by the launcher (from fork through exec
        # and for podman's whole life), so the flock outlives a killed worker until the launch
        # has ended: no later fixture job is admitted while this one can still start.
        process = subprocess.Popen(container_command(config, repo, name, request), env=env,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   start_new_session=True, pass_fds=() if hold_fd is None else (hold_fd,))
        with selectors.DefaultSelector() as streams:
            streams.register(process.stdout, selectors.EVENT_READ, 'stdout')
            streams.register(process.stderr, selectors.EVENT_READ, 'stderr')
            while streams.get_map():
                if client_gone():
                    raise BuildError('Build SSH channel disconnected; cancelling its container.')
                if time.monotonic() - started >= WALL_SECONDS:
                    raise BuildError('Build exceeded the 30-minute wall limit.')
                for key, _ in streams.select(timeout=0.5):
                    block = os.read(key.fileobj.fileno(), 48 * 1024)
                    if not block:
                        streams.unregister(key.fileobj)
                        key.fileobj.close()
                        continue
                    count += len(block)
                    if count > MAX_OUTPUT:
                        raise BuildError('Build exceeded the 256 MiB output limit.')
                    emit(key.data, data=base64.b64encode(block).decode('ascii'))
        # Closing stdout/stderr does not prove the container/client has exited.
        # Continue polling the SSH channel even after both output pipes reach EOF.
        while process.poll() is None:
            if client_gone():
                raise BuildError('Build SSH channel disconnected; cancelling its container.')
            remaining = WALL_SECONDS - (time.monotonic() - started)
            if remaining <= 0:
                raise BuildError('Build exceeded the 30-minute wall limit.')
            try:
                process.wait(timeout=min(0.5, remaining))
            except subprocess.TimeoutExpired:
                continue
        code = process.wait(timeout=1)
        if code < 0 or code > 255:
            raise BuildError('Build runtime ended without a command exit status.')
        return code
    finally:
        # A forced SSH disconnect, stream write failure, timeout, or signal must
        # terminate the cgroup/container, not just its local podman client.
        if process is not None:
            try:
                # podman/conmon/container have independent lifetimes: a dead
                # client never proves that its container was removed.
                stop_container(config, name, env)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=10)
                for stream in (process.stdout, process.stderr):
                    if stream is not None:
                        stream.close()


def remove_tree(path):
    if path.is_symlink():
        path.unlink()
    elif path.exists():
        shutil.rmtree(path)


def reconcile_fixture_marker(config, locks):
    """Clear a fixture marker whose container is proven gone, so cleanup can reclaim its tree."""
    if config is None or not (locks / FIXTURE_ACTIVE).exists():
        return
    try:
        with fixture_lock(locks, ['reconcile']):
            check_fixture_residue(config, locks)
    except BuildError:
        pass  # still busy or unprovable: the marked tree stays protected


def cleanup_stale(state, age=14 * 86400, target_age=7 * 86400, config=None):
    """Reclaim idle targets after 7 days, whole trees after 14; keep caches/locks."""
    repos = state / 'repos'
    if not repos.exists():
        return
    reconcile_fixture_marker(config, state / 'locks')
    now = time.time()
    for repo in repos.iterdir():
        if not re.fullmatch('[a-f0-9]{64}', repo.name) or repo.is_symlink():
            raise BuildError('Unexpected build repository state; cleanup refused.')
        trees = repo / 'worktrees'
        if not trees.exists():
            continue
        if trees.is_symlink():
            raise BuildError('Unsafe build worktree root; cleanup refused.')
        for tree in trees.iterdir():
            if not re.fullmatch('[a-f0-9]{64}', tree.name) or tree.is_symlink():
                raise BuildError('Unexpected build worktree state; cleanup refused.')
            stamp = tree / '.last-used'
            if not stamp.exists() or stamp.is_symlink() or now - stamp.stat().st_mtime < min(age, target_age):
                continue
            try:
                with job_locks(state / 'locks', tree.name):
                    # A fixture container whose end is unconfirmed may still mount this tree.
                    # The next fixture job clears the marker once it proves the container gone.
                    if fixture_marker_tree(state / 'locks') in (tree.name, '*'):
                        continue
                    idle = now - stamp.stat().st_mtime
                    if idle >= age:
                        remove_tree(tree)
                    elif idle >= target_age:
                        remove_tree(tree / 'target')
            except BuildError as exc:
                if str(exc) not in ('This worktree already has a build; retry after it finishes.',
                                    'All three build slots are busy; retry later.'):
                    raise


def execute(request, payload, config):
    state = private_directory(ROOT / 'state')
    cleanup_stale(state, config=config)
    with job_locks(state / 'locks', request['worktree_id']), \
            fixture_lock(state / 'locks', request.get('fixtures', [])) as fixture_fd:
        check_prewarm_residue(config, state / 'locks')
        # Verified after the locks and before the container: the files are root-owned, so the
        # build account cannot change them between this check and the read-only mount.
        container_name = None
        if not request.get('fixtures'):
            # A surviving fixture container may still use this worktree's source and target.
            check_fixture_residue(config, state / 'locks', request['worktree_id'])
        else:
            check_fixture_residue(config, state / 'locks')
            for fixture in request['fixtures']:
                emit('fixture', id=fixture, sha256=verify_fixture(fixture))
            container_name = 'm5-build-' + uuid.uuid4().hex
        repo = private_directory(private_directory(state / 'repos') / request['repo_id'])
        trees = private_directory(repo / 'worktrees')
        tree = private_directory(trees / request['worktree_id'])
        private_directory(tree / 'target')
        cache = private_directory(repo / 'cache')
        for name in ('cargo', 'npm', 'sccache'):
            private_directory(cache / name)
        staging = Path(tempfile.mkdtemp(prefix='.snapshot-', dir=tree))
        try:
            extract_snapshot(payload, staging)
            remove_tree(tree / 'source')
            staging.rename(tree / 'source')
            if container_name is None:
                code = run_container(config, repo, request)
            else:
                marker = state / 'locks' / FIXTURE_ACTIVE
                pending = state / 'locks' / (FIXTURE_ACTIVE + '.new')
                fd = os.open(pending, os.O_CREAT | os.O_TRUNC | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
                with os.fdopen(fd, 'w') as handle:
                    handle.write(container_name + ' ' + request['worktree_id'])
                    handle.flush()
                    os.fsync(handle.fileno())
                # Published whole, under the fixture lock, before the launch.
                os.rename(pending, marker)
                # run_container removes the container in its finally and raises if removal is not
                # confirmed; only a confirmed removal clears the marker.
                code = run_container(config, repo, request, name=container_name, hold_fd=fixture_fd)
                marker.unlink()
            # Container is stopped before inspecting outputs; fd-relative opens
            # still refuse links left by an untrusted build script.
            total = 0
            for path in request['pull']:
                data = read_artifact(tree / 'source', path)
                total += len(data)
                if total > MAX_PULL:
                    raise BuildError('Selected artifacts exceed the 32 MiB total limit.')
                if not data:
                    emit('artifact', path=path, data='')
                for offset in range(0, len(data), 48 * 1024):
                    emit('artifact', path=path, data=base64.b64encode(data[offset:offset+48*1024]).decode('ascii'))
            return code
        finally:
            remove_tree(staging)
            # stamp never resides inside container-writable source/target.
            stamp = tree / '.last-used'
            fd = os.open(stamp, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            os.close(fd)
            os.utime(stamp, None, follow_symlinks=False)


def main():
    os.umask(0o077)
    install_lock = None
    def interrupted(_signal, _frame):
        raise BuildError('Build session interrupted or expired.')
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGALRM):
        signal.signal(sig, interrupted)
    signal.alarm(WALL_SECONDS + 60)
    try:
        install_lock = os.open('/run/gille-build/install.lock', os.O_RDONLY | os.O_NOFOLLOW)
        info = os.fstat(install_lock)
        if info.st_uid != 0 or info.st_mode & 0o022 or not stat.S_ISREG(info.st_mode):
            raise BuildError('Unsafe installation lock; provisioning refused.')
        try:
            fcntl.flock(install_lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise BuildError('Build worker upgrade in progress; retry later.') from exc
        # SSH_ORIGINAL_COMMAND is NEVER evaluated. Only the root-owned timer may
        # select cleanup via the actual launcher's argv; ssh forced command has
        # no arguments irrespective of what the caller asked SSH to execute.
        if sys.argv[1:] == ['--cleanup']:
            config = load_config(check_capacity=False)
            capacity = observe_capacity()
            if capacity['total_bytes'] > MAX_FILESYSTEM_BYTES:
                raise BuildError('Build filesystem must be at most 64 GiB.')
            # The timer unit hides /run/user (ProtectHome), so podman cannot answer from here:
            # it only skips marked worktrees. Build starts reconcile markers with podman.
            cleanup_stale(private_directory(ROOT / 'state'))
            return 0
        if sys.argv[1:]:
            raise BuildError('This worker accepts only its framed stdin protocol.')
        header_line, header = read_header_line(sys.stdin.buffer)
        if is_status_request(header):
            read_status_request(sys.stdin.buffer, header)
            load_config(check_capacity=False, create_root=False)
            capacity = observe_capacity()
            if capacity['total_bytes'] > MAX_FILESYSTEM_BYTES:
                raise BuildError('Build filesystem must be at most 64 GiB.')
            emit('capacity', **capacity)
            emit('exit', code=0)
            return 0
        config = load_config(check_capacity=False)
        capacity = observe_capacity()
        if capacity['total_bytes'] > MAX_FILESYSTEM_BYTES:
            raise BuildError('Build filesystem must be at most 64 GiB.')
        if capacity['free_bytes'] < MINIMUM_FREE_BYTES:
            emit('capacity', **capacity)
            emit('error', code=125, diagnostic_code='build_capacity_low', capacity=capacity)
            return 125
        request, payload = read_request(sys.stdin.buffer, first_line=header_line)
        with payload:
            code = execute(request, payload, config)
        emit('exit', code=code)
        return code
    except BuildError as exc:
        if exc.diagnostic_code:
            emit('error', message=str(exc), code=125, diagnostic_code=exc.diagnostic_code)
        else:
            emit('error', message=str(exc), code=125)
        return 125
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        # Preserve a content-free failure class, not stdout/stderr/path/env data.
        emit('error', message='Build infrastructure failure (' + type(exc).__name__ + '); check dedicated build provisioning.', code=125)
        return 125
    finally:
        if install_lock is not None:
            os.close(install_lock)


if __name__ == '__main__':
    sys.exit(main())
