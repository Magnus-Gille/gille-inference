#!/usr/bin/env python3
"""Owner-run dependency prewarm for one repository cache of the offline M5 builder (INFER-572).

Builds stay offline. This tool is the only networked step, run by the owner as root from the
archive staged by scripts/m5-build-prewarm.sh. Root validates the staged payload and the closed
builder config, then drops to the build account; root never parses project data.

As the build account it:
1. extracts the project snapshot (regular files/directories only) into a private scratch dir;
2. checks every lockfile source against a fixed allowlist (crates.io, pinned github.com git,
   registry.npmjs.org with sha512 integrity) before anything touches the network;
3. runs `cargo fetch --locked` and `npm ci --ignore-scripts` in one-shot containers of the
   installed builder image: networked, otherwise as locked down as a build, with cwd outside
   the snapshot, no repository Cargo/npm config and only the two npm lock files;
4. optionally fetches the ONNX Runtime archive named by the sha-verified ort-sys crate, checks
   its SHA-256 and unpacks it with a path-checked extractor (no third-party code runs);
5. writes the cache's cargo/config.toml and proves the cache offline with --network=none.

`check` runs step 2 locally on an extracted tree without network or root.
"""
import argparse
import gzip
import hashlib
import io
import json
import lzma
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib
import urllib.request

HOME = Path('/var/lib/gille-build')
CONFIG = Path('/etc/gille-build.json')
PODMAN = '/usr/bin/podman'
ACCOUNT = 'gille-build'
MAX_SNAPSHOT = 128 * 1024 * 1024
MAX_ORT_ARCHIVE = 1024 * 1024 * 1024
MAX_ORT_TAR = 4 * 1024 * 1024 * 1024
MAX_ORT_FILES = 10000
MIN_FREE = 4 * 1024 * 1024 * 1024
ORT_DICT = 1 << 26
CRATES_SOURCES = {'registry+https://github.com/rust-lang/crates.io-index',
                  'sparse+https://index.crates.io/'}
GIT_SOURCE = re.compile(r'git\+https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\.git)?'
                        r'(?:\?(?:rev|tag|branch)=[A-Za-z0-9_./-]+)?#[0-9a-f]{40}')
NPM_PREFIX = 'https://registry.npmjs.org/'
ORT_URL = re.compile(r'https://cdn\.pyke\.io/0/pyke:ort-rs/[A-Za-z0-9._@+/-]+\.tar\.lzma2')
SAFE_REL = re.compile(r'[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*')
TRIPLE = re.compile(r'[a-z0-9_]+(?:-[a-z0-9_]+){2,3}')
VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?')
IMAGE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[a-f0-9]{64}')


class Refused(Exception):
    pass


def log(kind, **fields):
    print(json.dumps(dict(event=kind, **fields), sort_keys=True), flush=True)


def safe_rel(value, what):
    if (not isinstance(value, str) or not SAFE_REL.fullmatch(value)
            or any(part in ('.', '..') for part in value.split('/'))):
        raise Refused(f'Unsafe {what}: {value!r}')
    return value


def parse_args(argv):
    parser = argparse.ArgumentParser(prog='m5-build-prewarm-host.py')
    parser.add_argument('mode', choices=('check', 'apply', 'build-account'))
    parser.add_argument('--release', default='')
    parser.add_argument('--repo-id', default='')
    parser.add_argument('--source', default='', help='check mode: extracted project tree')
    parser.add_argument('--cargo-manifest', action='append', default=[])
    parser.add_argument('--npm-dir', action='append', default=[])
    parser.add_argument('--ort-target', default='')
    args = parser.parse_args(argv)
    args.cargo_manifest = [safe_rel(m, 'Cargo manifest') for m in args.cargo_manifest]
    for manifest in args.cargo_manifest:
        if PurePosixPath(manifest).name != 'Cargo.toml':
            raise Refused('A Cargo manifest path must end in Cargo.toml.')
    args.npm_dir = ['.' if d == '.' else safe_rel(d, 'npm directory') for d in args.npm_dir]
    if args.ort_target and not TRIPLE.fullmatch(args.ort_target):
        raise Refused('Unsafe ONNX Runtime target triple.')
    if args.ort_target and not args.cargo_manifest:
        raise Refused('--ort-target needs the Cargo manifest whose lock pins ort-sys.')
    if not args.cargo_manifest and not args.npm_dir:
        raise Refused('Name at least one --cargo-manifest or --npm-dir.')
    if len(set(args.cargo_manifest)) != len(args.cargo_manifest) or len(set(args.npm_dir)) != len(args.npm_dir):
        raise Refused('Duplicate prewarm target.')
    if args.mode != 'check' and not re.fullmatch(r'[0-9a-f]{64}', args.repo_id):
        raise Refused('A 64-hex repository id is required.')
    if args.mode == 'apply' and not re.fullmatch(r'[0-9a-f]{40}', args.release):
        raise Refused('An accepted full release SHA is required.')
    return args


# ---------------------------------------------------------------- lockfile policy

def find_lock(source, manifest):
    """Cargo.lock sits next to the workspace root; take the nearest one upwards."""
    directory = (source / manifest).parent
    while True:
        lock = directory / 'Cargo.lock'
        if lock.is_file() and not lock.is_symlink():
            return lock
        if directory == source:
            raise Refused(f'No Cargo.lock for {manifest}; --locked would resolve new versions.')
        directory = directory.parent


def check_cargo_lock(lock):
    data = tomllib.loads(lock.read_text('utf8'))
    packages = data.get('package')
    if not isinstance(packages, list) or not packages:
        raise Refused(f'{lock.name}: no packages.')
    remote = 0
    for package in packages:
        name, version, source = package.get('name'), package.get('version'), package.get('source')
        if source is None:
            continue  # path/workspace member: already in the snapshot
        remote += 1
        if source in CRATES_SOURCES:
            if not re.fullmatch(r'[0-9a-f]{64}', str(package.get('checksum', ''))):
                raise Refused(f'Cargo.lock: {name} {version} has no checksum.')
        elif not GIT_SOURCE.fullmatch(str(source)):
            raise Refused(f'Cargo.lock: {name} {version} comes from a source outside the allowlist: {source}')
    return packages, remote


def check_npm(directory):
    package_json = directory / 'package.json'
    lock = directory / 'package-lock.json'
    for path in (package_json, lock):
        if not path.is_file() or path.is_symlink():
            raise Refused(f'{path.name} missing in npm directory.')
    manifest = json.loads(package_json.read_text('utf8'))
    if not isinstance(manifest, dict) or 'workspaces' in manifest:
        raise Refused('npm workspaces are not supported; only the two lock files are used.')
    data = json.loads(lock.read_text('utf8'))
    if data.get('lockfileVersion') not in (2, 3) or not isinstance(data.get('packages'), dict):
        raise Refused('package-lock.json must be lockfileVersion 2 or 3.')
    count = 0
    for key, entry in data['packages'].items():
        if key == '':
            continue
        if not isinstance(entry, dict) or entry.get('link') or entry.get('inBundle'):
            raise Refused(f'package-lock.json: {key} is linked or bundled; not supported.')
        resolved, integrity = entry.get('resolved'), entry.get('integrity')
        if (not isinstance(resolved, str) or not resolved.startswith(NPM_PREFIX)
                or '..' in resolved or '?' in resolved or '#' in resolved
                or not isinstance(integrity, str) or not integrity.startswith('sha512-')):
            raise Refused(f'package-lock.json: {key} resolves outside {NPM_PREFIX} or lacks sha512 integrity.')
        count += 1
    return count


def toolchain_channel(source):
    path = source / 'rust-toolchain.toml'
    if not path.is_file() or path.is_symlink():
        raise Refused('rust-toolchain.toml with a pinned channel is required for Cargo prewarm.')
    channel = tomllib.loads(path.read_text('utf8')).get('toolchain', {}).get('channel')
    if not isinstance(channel, str) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', channel):
        raise Refused('rust-toolchain.toml must pin a numeric channel such as 1.99.0.')
    return channel


def ort_sys_package(packages):
    found = [p for p in packages if p.get('name') == 'ort-sys' and p.get('source') in CRATES_SOURCES]
    if len(found) != 1 or not VERSION.fullmatch(str(found[0].get('version'))):
        raise Refused('Expected exactly one crates.io ort-sys version in Cargo.lock.')
    return found[0]


def check_tree(source, args):
    report = dict(cargo=[], npm=[])
    packages_by_manifest = {}
    for manifest in args.cargo_manifest:
        if not (source / manifest).is_file() or (source / manifest).is_symlink():
            raise Refused(f'{manifest} not found in the snapshot.')
        lock = find_lock(source, manifest)
        packages, remote = check_cargo_lock(lock)
        packages_by_manifest[manifest] = packages
        report['cargo'].append(dict(manifest=manifest, lock=str(lock.relative_to(source)), remote=remote))
    if args.cargo_manifest:
        report['toolchain'] = toolchain_channel(source)
    for directory in args.npm_dir:
        report['npm'].append(dict(dir=directory, packages=check_npm(source / directory)))
    if args.ort_target:
        ort = ort_sys_package(packages_by_manifest[args.cargo_manifest[0]])
        report['ort_sys'] = ort['version']
    return report, packages_by_manifest


# ---------------------------------------------------------------- archives

def extract_snapshot(stream, destination):
    """Project snapshot from git archive: regular files and directories only."""
    data = stream.read(MAX_SNAPSHOT + 1)
    if len(data) > MAX_SNAPSHOT:
        raise Refused('Project snapshot exceeds 128 MiB.')
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:') as archive:
        members = []
        for member in archive.getmembers():
            if member.type == tarfile.XGLTYPE or member.name == 'pax_global_header':
                continue
            name = member.name.rstrip('/')
            parts = name.split('/')
            if (not name or name.startswith('/') or any(p in ('', '.', '..') for p in parts)
                    or not (member.isfile() or member.isdir())):
                raise Refused(f'Unsafe snapshot member: {member.name!r}')
            if any(p.lower().startswith('.env') or p.lower() in ('secrets', '.git') for p in parts):
                raise Refused('Snapshot contains a forbidden path.')
            member.mode = 0o700 if member.isdir() or member.mode & 0o111 else 0o600
            members.append(member)
        archive.extractall(destination, members=members, filter='data')


def read_crate_file(crate, member_name, limit=1024 * 1024):
    with tarfile.open(fileobj=gzip.GzipFile(fileobj=io.BytesIO(crate)), mode='r:') as archive:
        member = archive.getmember(member_name)
        if not member.isfile() or member.size > limit:
            raise Refused(f'{member_name} is not a small regular file.')
        return archive.extractfile(member).read().decode('utf8')


def find_dist(dist_text, target, feature_set='none'):
    for line in dist_text.split('\n'):
        if not line or line.startswith('#'):
            continue
        columns = line.split('\t')
        if len(columns) == 4 and columns[0] == feature_set and columns[1] == target:
            url, digest = columns[2], columns[3]
            if not ORT_URL.fullmatch(url) or not re.fullmatch(r'[0-9a-f]{64}', digest):
                raise Refused('ort-sys dist.txt row has an unexpected URL or digest.')
            return url, digest
    raise Refused(f'ort-sys dist.txt has no {feature_set} row for {target}.')


def decompress_lzma2(source, target):
    """pyke archives are a raw LZMA2 stream with a 64 MiB dictionary around a plain tar."""
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_RAW,
                                    filters=[{'id': lzma.FILTER_LZMA2, 'dict_size': ORT_DICT}])
    total = 0
    with open(source, 'rb') as reader, open(target, 'wb') as writer:
        while not decoder.eof:
            chunk = reader.read(1 << 20)
            if not chunk and decoder.needs_input:
                raise Refused('ONNX Runtime archive is a truncated LZMA2 stream.')
            out = decoder.decompress(chunk, max_length=1 << 24)
            while True:
                total += len(out)
                if total > MAX_ORT_TAR:
                    raise Refused('ONNX Runtime archive expands beyond 4 GiB.')
                writer.write(out)
                if decoder.eof or decoder.needs_input:
                    break
                out = decoder.decompress(b'', max_length=1 << 24)


def extract_native(tar_path, destination):
    """Regular files only, every path below the destination root."""
    files = 0
    with tarfile.open(tar_path, mode='r:') as archive:
        members = []
        for member in archive.getmembers():
            if member.isdir():
                continue
            parts = PurePosixPath(member.name).parts
            if (not member.isfile() or not parts or member.name.startswith('/')
                    or any(p in ('..',) for p in parts)):
                raise Refused(f'Unsafe ONNX Runtime archive member: {member.name!r}')
            member.mode = 0o644
            members.append(member)
            files += 1
            if files > MAX_ORT_FILES:
                raise Refused('ONNX Runtime archive has too many members.')
        if not files:
            raise Refused('ONNX Runtime archive is empty.')
        archive.extractall(destination, members=members, filter='data')
    return files


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def download(url, target, limit):
    request = urllib.request.Request(url, headers={'User-Agent': 'gille-build-prewarm'})
    total = 0
    with urllib.request.urlopen(request, timeout=60) as response, open(target, 'wb') as writer:
        if not response.geturl().startswith('https://'):
            raise Refused('ONNX Runtime download left HTTPS.')
        while True:
            chunk = response.read(1 << 20)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                raise Refused('ONNX Runtime download exceeds 1 GiB.')
            writer.write(chunk)
    return total


# ---------------------------------------------------------------- containers

def container(image, cache, *, network, mounts, env, workdir, argv):
    # network=None keeps rootless Podman's default user-mode network (pasta or slirp4netns):
    # outbound only, no host network namespace, no published ports.
    command = [PODMAN, 'run', '--rm', '--pull=never',
               *([] if network is None else ['--network=' + network]), '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
               '--userns=keep-id', '--cpus=2', '--cpu-shares=128', '--memory=8g',
               '--memory-swap=8g', '--pids-limit=512', '--stop-timeout=5', '--timeout=1800',
               '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m', '--workdir=' + workdir,
               '--mount', 'type=bind,src=' + str(cache) + ',dst=/cache,rw']
    for src, dst, mode in mounts:
        command += ['--mount', f'type=bind,src={src},dst={dst},{mode}']
    base = {'HOME': '/tmp/home', 'CARGO_HOME': '/cache/cargo', 'RUSTUP_AUTO_INSTALL': '0',
            'npm_config_cache': '/cache/npm', 'npm_config_userconfig': '/dev/null',
            'npm_config_ignore_scripts': 'true', 'npm_config_audit': 'false',
            'npm_config_fund': 'false', 'npm_config_update_notifier': 'false'}
    base.update(env)
    for key in sorted(base):
        command += ['--env', f'{key}={base[key]}']
    return command + ['--entrypoint', argv[0], image, *argv[1:]]


def run(command, what):
    log('step', what=what)
    started = time.monotonic()
    result = subprocess.run(command, stdin=subprocess.DEVNULL)
    log('step_done', what=what, exit=result.returncode, seconds=round(time.monotonic() - started, 1))
    if result.returncode != 0:
        raise Refused(f'{what} failed with exit {result.returncode}; see the output above.')


def cargo_steps(image, cache, source, args, channel, *, offline):
    for manifest in args.cargo_manifest:
        argv = ['cargo', 'fetch', '--locked', '--manifest-path', '/src/' + manifest]
        if offline:
            argv.append('--offline')
        env = {'RUSTUP_TOOLCHAIN': channel, 'CARGO_NET_OFFLINE': 'true' if offline else 'false'}
        yield container(image, cache, network='none' if offline else None,
                        mounts=[(source, '/src', 'ro')], env=env, workdir='/tmp',
                        argv=argv), f'cargo fetch{" offline" if offline else ""} {manifest}'


def npm_steps(image, cache, source, scratch, args, *, offline):
    for index, directory in enumerate(args.npm_dir):
        work = scratch / f'npm-{index}-{"offline" if offline else "online"}'
        work.mkdir(mode=0o700)
        for name in ('package.json', 'package-lock.json'):
            shutil.copyfile(source / directory / name, work / name, follow_symlinks=False)
        argv = ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']
        env = {'npm_config_offline': 'true'} if offline else {'npm_config_registry': NPM_PREFIX}
        yield container(image, cache, network='none' if offline else None,
                        mounts=[(work, '/work', 'rw')], env=env, workdir='/work',
                        argv=argv), f'npm ci{" offline" if offline else ""} {directory}'


# ---------------------------------------------------------------- cache config

MANAGED = '# Managed by gille-inference scripts/m5-build-prewarm-host.py (INFER-572); rewritten on each prewarm.\n'


def park_cargo_config(cargo_home, scratch):
    """Builds can write their cache, so its Cargo config is untrusted: park it during fetch."""
    parked = {}
    for name in ('config', 'config.toml'):
        path = cargo_home / name
        if path.is_symlink() or path.exists():
            if path.is_symlink() or not path.is_file():
                raise Refused(f'cargo/{name} in the repository cache is not a regular file.')
            parked[name] = scratch / ('parked-' + name)
            os.rename(path, parked[name])
    return parked


def write_cargo_config(cargo_home, ort_location, parked):
    if ort_location is None:
        for name, path in parked.items():
            os.rename(path, cargo_home / name)
        return None
    for name, path in parked.items():
        shutil.copyfile(path, cargo_home / (name + '.prev'))
    if not re.fullmatch(r'/cache/native/[A-Za-z0-9._-]+', ort_location):
        raise Refused('Unexpected ONNX Runtime location.')
    text = MANAGED + '[env]\nORT_LIB_LOCATION = ' + json.dumps(ort_location) + '\n'
    temporary = cargo_home / ('.config.toml.' + secrets.token_hex(8))
    temporary.write_text(text)
    os.replace(temporary, cargo_home / 'config.toml')
    return text


def prewarm_ort(cache, scratch, packages, target):
    ort = ort_sys_package(packages)
    version, checksum = ort['version'], ort['checksum']
    crates = list((cache / 'cargo' / 'registry' / 'cache').glob(f'*/ort-sys-{version}.crate'))
    crate = next((c.read_bytes() for c in crates
                  if c.is_file() and not c.is_symlink() and sha256_file(c) == checksum), None)
    if crate is None:
        raise Refused(f'No ort-sys {version} crate matching the Cargo.lock checksum in the cache.')
    url, digest = find_dist(read_crate_file(crate, f'ort-sys-{version}/build/download/dist.txt'), target)
    archive = scratch / 'ort.tar.lzma2'
    size = download(url, archive, MAX_ORT_ARCHIVE)
    if sha256_file(archive) != digest:
        raise Refused('ONNX Runtime archive SHA-256 does not match ort-sys dist.txt.')
    plain = scratch / 'ort.tar'
    decompress_lzma2(archive, plain)
    native = cache / 'native'
    if native.is_symlink():
        raise Refused('native/ in the repository cache is a link.')
    native.mkdir(mode=0o700, exist_ok=True)
    name = f'onnxruntime-ortsys-{version}-{digest[:12]}-{target}'
    staging = Path(tempfile.mkdtemp(prefix='.ort-', dir=native))
    files = extract_native(plain, staging)
    final = native / name
    if final.is_symlink() or final.exists():
        old = scratch / 'previous-native'
        os.rename(final, old)
    os.rename(staging, final)
    log('ort', url=url, sha256=digest, bytes=size, files=files, location='/cache/native/' + name)
    return '/cache/native/' + name


# ---------------------------------------------------------------- modes

def load_image():
    info = CONFIG.lstat()
    if info.st_uid != 0 or info.st_mode & 0o022 or not CONFIG.is_file():
        raise Refused('Build config must be root-owned and not group/world-writable.')
    value = json.loads(CONFIG.read_text())
    if (not isinstance(value, dict) or set(value) != {'version', 'image', 'podman'}
            or value['version'] != 1 or value['podman'] != PODMAN
            or not isinstance(value['image'], str) or not IMAGE.fullmatch(value['image'])):
        raise Refused('Use the closed version-1 build config with an immutable image digest.')
    return value['image']


def build_account(args, image):
    os.umask(0o077)
    if os.geteuid() == 0:
        raise Refused('The build-account phase may not run as root.')
    repo = HOME / 'state' / 'repos' / args.repo_id
    cache = repo / 'cache'
    for path in (repo, cache, cache / 'cargo', cache / 'npm'):
        info = path.lstat() if os.path.lexists(path) else None
        if info is None or path.is_symlink() or not path.is_dir() or info.st_uid != os.geteuid():
            raise Refused(f'Repository cache {path.name} missing or unsafe; run one `m5 build` from the project first.')
    free = shutil.disk_usage(HOME).free
    if free < MIN_FREE:
        raise Refused(f'Build filesystem has {free} bytes free; prewarm needs 4 GiB.')
    scratch = Path(tempfile.mkdtemp(prefix='.prewarm-', dir=repo))
    parked = {}
    try:
        source = scratch / 'source'
        source.mkdir(mode=0o700)
        extract_snapshot(sys.stdin.buffer, source)
        report, packages = check_tree(source, args)
        log('checked', **report)
        parked = park_cargo_config(cache / 'cargo', scratch)
        channel = report.get('toolchain', '')
        for command, what in cargo_steps(image, cache, source, args, channel, offline=False):
            run(command, what)
        for command, what in npm_steps(image, cache, source, scratch, args, offline=False):
            run(command, what)
        ort_location = None
        if args.ort_target:
            ort_location = prewarm_ort(cache, scratch, packages[args.cargo_manifest[0]], args.ort_target)
        write_cargo_config(cache / 'cargo', ort_location, parked)
        parked = {}
        for command, what in cargo_steps(image, cache, source, args, channel, offline=True):
            run(command, what)
        for command, what in npm_steps(image, cache, source, scratch, args, offline=True):
            run(command, what)
        log('done', repo_id=args.repo_id, free_bytes=shutil.disk_usage(HOME).free,
            ort_location=ort_location)
    finally:
        for name, path in parked.items():  # failure before the new config: restore the old one
            if not (cache / 'cargo' / name).exists():
                os.rename(path, cache / 'cargo' / name)
        shutil.rmtree(scratch, ignore_errors=True)


def root_apply(args, argv):
    if os.geteuid() != 0:
        raise Refused('apply runs as root from the staged payload.')
    payload = Path(__file__).resolve().parents[1]
    marker = payload / '.prewarm-release'
    script = Path(__file__).resolve()
    for path in (payload, marker, script):
        info = path.lstat()
        if path.is_symlink() or info.st_uid != 0 or info.st_mode & 0o022:
            raise Refused('Staged payload must be root-owned and not group/world-writable.')
    if marker.read_text().strip() != args.release:
        raise Refused('Staged payload release does not match the approved revision.')
    image = load_image()
    import pwd
    account = pwd.getpwnam(ACCOUNT)
    if account.pw_uid == 0 or account.pw_dir != str(HOME):
        raise Refused('Dedicated build account mismatch.')
    os.chdir('/')
    if not argv or argv[0] != 'apply':
        raise Refused('apply must be the first argument.')
    child = argv[1:]
    env = ['env', '-i', 'PATH=/usr/bin:/bin', f'HOME={HOME}', f'USER={ACCOUNT}',
           f'XDG_RUNTIME_DIR=/run/user/{account.pw_uid}',
           f'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{account.pw_uid}/bus',
           'PREWARM_IMAGE=' + image]
    command = ['runuser', '-u', ACCOUNT, '--', *env, '/usr/bin/python3', '-I', '-c',
               script.read_text(), 'build-account', *child]
    return subprocess.run(command).returncode


def main(argv):
    try:
        if sys.version_info < (3, 11) or not hasattr(tarfile, 'data_filter'):
            raise Refused('Python 3.11.4+ with tarfile extraction filters is required.')
        args = parse_args(argv)
        if args.mode == 'check':
            report, _ = check_tree(Path(args.source).resolve(strict=True), args)
            log('checked', **report)
            return 0
        if args.mode == 'apply':
            return root_apply(args, argv)
        image = os.environ.get('PREWARM_IMAGE', '')
        if not IMAGE.fullmatch(image):
            raise Refused('Missing builder image digest.')
        build_account(args, image)
        return 0
    except (Refused, OSError, ValueError, KeyError, tarfile.TarError, lzma.LZMAError) as exc:
        log('refused', reason=str(exc))
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
