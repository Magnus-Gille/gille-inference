#!/usr/bin/env python3
"""Owner-run dependency prewarm for one repository cache of the offline M5 builder (INFER-572).

Builds stay offline. This tool is the only networked step, run by the owner as root from the
archive staged by scripts/m5-build-prewarm.sh. Root validates the staged payload and the closed
builder config, then drops to the build account; root never parses project data.

No package manager touches the network. As the build account, holding all three worker slot
locks so no build runs meanwhile, it:
1. extracts the project snapshot (regular files/directories only, no .env*/secrets/.git);
2. checks every lockfile entry against a fixed allowlist and confirms (offline, in a container)
   that the checked Cargo.lock is the one cargo uses;
3. downloads exactly the artifacts the lockfiles name, with curl in a one-shot container:
   https only, no redirects, URLs built here from validated names and versions;
4. verifies each artifact on the host in private scratch: crate SHA-256 = Cargo.lock checksum,
   npm SHA-512 = lock integrity, ONNX Runtime SHA-256 = the verified ort-sys crate's dist.txt;
5. stages a Cargo local registry, a directory source per pinned git revision, the unpacked
   ONNX Runtime and a managed cargo/config.toml, and merges them into the cache inside an
   offline container, so a link a build planted in its cache never resolves on the host;
6. adds the npm tarballs with `npm cache add` and proves the cache with
   `cargo fetch --locked --offline` (private CARGO_HOME holding only the candidate config, cache
   read-only) and `npm ci --offline`, both with --network=none; only then activates the config.
Git dependencies must be pinned by full commit and ONNX Runtime is not put in the shared config
(a build names its versioned copy), so revisions never compete for an entry. An unmanaged cache
Cargo config is refused unless the owner passes --replace-cargo-config.

`check` runs steps 1-2 (without the container cross-check) locally, without network or root.
"""
import argparse
import base64
import fcntl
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
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib

HOME = Path('/var/lib/gille-build')
CONFIG = Path('/etc/gille-build.json')
PODMAN = '/usr/bin/podman'
ACCOUNT = 'gille-build'
MAX_SNAPSHOT = 128 * 1024 * 1024
MAX_DOWNLOAD = 1024 * 1024 * 1024  # the ONNX Runtime archive
MAX_ITEM = 128 * 1024 * 1024  # any crate, index entry, GitHub archive or npm tarball
MAX_ITEMS = 5000
MAX_ORT_TAR = 2 * 1024 * 1024 * 1024
MAX_GIT_ARCHIVE = 128 * 1024 * 1024
MAX_GIT_TAR = 512 * 1024 * 1024
MAX_TOTAL_DOWNLOAD = 3 * 1024 * 1024 * 1024
MAX_FILES = 20000
MIN_FREE = 6 * 1024 * 1024 * 1024  # downloads, ORT unpacking and staging, plus the reserve
RESERVE = 2 * 1024 * 1024 * 1024  # never publish into the cache below this (worker floor is 1 GiB)
WALL_SECONDS = 2 * 3600
HEARTBEAT_SECONDS = 30
POLL_SECONDS = 5
CLEANUP_SECONDS = 300
MAX_FILESYSTEM = 64 * 1024 ** 3
ORT_DICT = 1 << 26
FORBID_ROOT = True  # tests running as root in a container switch this off
INSTALL_LOCK = True  # tests have no /run/gille-build
# Cargo.lock names crates.io by this id even when the sparse protocol is used; it is the source
# that [source.crates-io] replaces.
CRATES_SOURCES = {'registry+https://github.com/rust-lang/crates.io-index'}
GIT_SOURCE = re.compile(r'git\+https://github\.com/(?P<owner>[A-Za-z0-9_.-]+)/(?P<repo>[A-Za-z0-9_.-]+?)'
                        r'(?P<suffix>\.git)?(?:\?(?P<kind>rev|tag|branch)=(?P<ref>[A-Za-z0-9_./-]+))?'
                        r'#(?P<rev>[0-9a-f]{40})')
CRATE_NAME = re.compile(r'[A-Za-z0-9_-]{1,64}')
CRATE_VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?')
NPM_PREFIX = 'https://registry.npmjs.org/'
NPM_KEY = re.compile(r'(?:node_modules/(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*(?:/|$))+')
NPM_URL = re.compile(r'https://registry\.npmjs\.org/(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*'
                     r'/-/[A-Za-z0-9][A-Za-z0-9._-]*\.tgz')
ORT_URL = re.compile(r'https://cdn\.pyke\.io/0/pyke:ort-rs/[A-Za-z0-9._@+/-]+\.tar\.lzma2')
SAFE_REL = re.compile(r'[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*')
TRIPLE = re.compile(r'[a-z0-9_]+(?:-[a-z0-9_]+){2,3}')
IMAGE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[a-f0-9]{64}')
LOCAL_REGISTRY = '/cache/local-registry'
MANAGED = '# Managed by gille-inference scripts/m5-build-prewarm-host.py (INFER-572); rewritten on each prewarm.\n'


class Refused(Exception):
    pass


class Interrupted(Exception):
    pass


def interrupt(signum, _frame):
    raise Interrupted(f'Interrupted by signal {signum}.')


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
    parser.add_argument('--archive', default='', help='check mode: project snapshot tar')
    parser.add_argument('--cargo-manifest', action='append', default=[])
    parser.add_argument('--npm-dir', action='append', default=[])
    parser.add_argument('--ort-target', default='')
    parser.add_argument('--replace-cargo-config', action='store_true',
                        help='keep an existing unmanaged cache Cargo config as config(.toml).prev and replace it')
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
    if args.mode == 'check' and not args.archive:
        raise Refused('check needs --archive <snapshot.tar>.')
    return args


# ---------------------------------------------------------------- lockfile policy

def workspace_root(source, manifest):
    """The Cargo.lock that cargo uses sits at the workspace root, not next to the member.

    Mirrors cargo's search: the manifest itself if it declares [workspace], else the nearest
    ancestor manifest inside the snapshot that does, else the manifest. `package.workspace`
    (an explicit root elsewhere) is refused. The build-account phase cross-checks the result
    with `cargo locate-project --workspace` in an offline container.
    """
    path = source / manifest
    data = tomllib.loads(path.read_text('utf8'))
    if isinstance(data.get('package'), dict) and 'workspace' in data['package']:
        raise Refused(f'{manifest}: package.workspace is not supported; name the workspace root manifest.')
    if 'workspace' in data:
        return path
    directory = path.parent
    while directory != source:
        directory = directory.parent
        candidate = directory / 'Cargo.toml'
        if candidate.is_symlink():
            raise Refused('A workspace manifest in the snapshot is a link.')
        if candidate.is_file():
            root = tomllib.loads(candidate.read_text('utf8'))
            if 'workspace' in root:
                member = path.parent.relative_to(directory).as_posix()
                excluded = root['workspace'].get('exclude', []) if isinstance(root['workspace'], dict) else []
                if any(isinstance(e, str) and (member == e.strip('/') or member.startswith(e.strip('/') + '/'))
                       for e in excluded):
                    return path  # excluded from that workspace: standalone, as Cargo treats it
                return candidate
    return path


# ort features that keep ort-sys on the `none` (CPU) artifact this prewarm fetches. Anything else,
# such as an execution provider (cuda, webgpu, ...), selects another archive and is refused.
ORT_SYS_SUPPORTED = ('2.0.0-rc.12',)
ORT_FEATURES = re.compile(r'std|ndarray|half|num-complex|tracing|download-binaries|copy-dylibs|fetch-models'
                          r'|preload-dylibs|tls-[a-z-]+|api-[0-9]+')


def workspace_manifests(root):
    """Manifests the prewarm checks for the workspace rooted at `root`. Fail-closed: every manifest
    in the subtree, except one inside a separate project (a directory below the workspace that has
    its own Cargo.lock and a [workspace] root, so Cargo cannot make it a member) that the selected Cargo.lock does not list as a local package. A stale lock
    therefore cannot hide a new member, and only a separately locked project is skipped."""
    base = root.parent
    lock = tomllib.loads((base / 'Cargo.lock').read_text('utf8'))
    local = {pkg.get('name') for pkg in lock.get('package', []) if isinstance(pkg, dict) and 'source' not in pkg}
    seen = set()

    def emit(manifest):
        if manifest not in seen:
            seen.add(manifest)
            yield manifest

    for manifest in sorted(base.rglob('Cargo.toml')):
        if manifest.is_symlink() or not manifest.is_file():
            continue
        data = tomllib.loads(manifest.read_text('utf8'))
        if 'project' in data:
            raise Refused(f'{manifest}: the legacy [project] table is not supported; use [package].')
        if manifest == root:
            yield from emit(manifest)
            continue
        package = data.get('package')
        if isinstance(package, dict) and package.get('name') in local:
            if 'workspace' in package:
                # An explicit root (e.g. a sibling workspace) is outside the ancestor search below.
                raise Refused(f'{manifest}: package.workspace is not supported on a locked local crate.')
            yield from emit(manifest)
            # The workspace root it inherits `workspace = true` dependencies from.
            for directory in manifest.parent.parents:
                candidate = directory / 'Cargo.toml'
                if candidate.is_file() and not candidate.is_symlink() \
                        and 'workspace' in tomllib.loads(candidate.read_text('utf8')):
                    yield from emit(candidate)
                    break
                if directory == base:
                    break
            continue
        separate = False
        for directory in (manifest.parent, *manifest.parent.parents):
            if directory == base:
                break
            # Only a workspace root of its own counts: Cargo refuses to make such a crate a member
            # of the selected workspace, whereas a nested Cargo.lock alone proves nothing.
            own = directory / 'Cargo.toml'
            if (directory / 'Cargo.lock').exists() and own.is_file() and not own.is_symlink() \
                    and 'workspace' in tomllib.loads(own.read_text('utf8')):
                separate = True
                break
        if not separate:
            yield from emit(manifest)


def ort_features(roots):
    """Features requested for ort/ort-sys in the prewarmed workspaces' manifests."""
    found = set()
    for manifest in (m for root in roots for m in workspace_manifests(root)):
        data = tomllib.loads(manifest.read_text('utf8'))
        tables = [data.get(k) for k in ('dependencies', 'dev-dependencies', 'build-dependencies')]
        tables.append((data.get('workspace') or {}).get('dependencies') if isinstance(data.get('workspace'), dict) else None)
        for target in (data.get('target') or {}).values() if isinstance(data.get('target'), dict) else []:
            if isinstance(target, dict):
                tables += [target.get(k) for k in ('dependencies', 'dev-dependencies', 'build-dependencies')]
        for table in tables:
            for name, spec in (table or {}).items() if isinstance(table, dict) else []:
                real = spec.get('package', name) if isinstance(spec, dict) else name
                if real in ('ort', 'ort-sys') and isinstance(spec, dict):
                    found.update(str(f) for f in spec.get('features', []))
        for values in (data.get('features') or {}).values() if isinstance(data.get('features'), dict) else []:
            for value in values if isinstance(values, list) else []:
                head, _, feature = str(value).partition('/')
                if head.rstrip('?') in ('ort', 'ort-sys') and feature:
                    found.add(feature)
    return found


def check_local_paths(source, root):
    """Path dependencies must stay inside the workspace subtree, the only part that is sent."""
    base = root.parent
    for manifest in workspace_manifests(root):
        data = tomllib.loads(manifest.read_text('utf8'))
        tables = [data.get(k) for k in ('dependencies', 'dev-dependencies', 'build-dependencies')]
        if isinstance(data.get('workspace'), dict):
            tables.append(data['workspace'].get('dependencies'))
        if isinstance(data.get('target'), dict):
            for target in data['target'].values():
                if isinstance(target, dict):
                    tables += [target.get(k) for k in ('dependencies', 'dev-dependencies', 'build-dependencies')]
        if isinstance(data.get('patch'), dict):
            tables += list(data['patch'].values())
        tables.append(data.get('replace'))
        for table in tables:
            for name, spec in (table or {}).items() if isinstance(table, dict) else []:
                if isinstance(spec, dict) and isinstance(spec.get('path'), str):
                    resolved = os.path.normpath(os.path.join(manifest.parent, spec['path']))
                    if os.path.commonpath([resolved, str(base)]) != str(base):
                        raise Refused(f'{manifest.relative_to(source)}: path dependency {name} lies outside the '
                                      f'workspace {base.relative_to(source) or "."}; not supported by the prewarm.')


def check_cargo_lock(lock):
    """Every remote package: crates.io with a checksum, or github.com pinned to a full commit."""
    data = tomllib.loads(lock.read_text('utf8'))
    packages = data.get('package')
    if not isinstance(packages, list) or not packages:
        raise Refused(f'{lock.name}: no packages.')
    crates, gits = [], []
    for package in packages:
        name, version, source = package.get('name'), package.get('version'), package.get('source')
        if source is None:
            continue  # path/workspace member: already in the snapshot
        if not isinstance(name, str) or not CRATE_NAME.fullmatch(name) \
                or not isinstance(version, str) or not CRATE_VERSION.fullmatch(version):
            raise Refused(f'Cargo.lock: unexpected package name or version {name!r} {version!r}.')
        if source in CRATES_SOURCES:
            checksum = package.get('checksum')
            if not isinstance(checksum, str) or not re.fullmatch(r'[0-9a-f]{64}', checksum):
                raise Refused(f'Cargo.lock: {name} {version} has no checksum.')
            crates.append(dict(name=name, version=version, checksum=checksum))
            continue
        match = GIT_SOURCE.fullmatch(str(source))
        if not match or {match['owner'], match['repo']} & {'.', '..'}:
            # The source is not echoed: a private URL may carry credentials, and receipts are kept.
            kind = str(source).split('+', 1)[0] if re.match(r'[a-z]+\+', str(source)) else 'unknown'
            raise Refused(f'Cargo.lock: {name} {version} comes from a {kind} source outside the allowlist.')
        if match['kind'] != 'rev' or match['ref'] != match['rev']:
            # A Cargo config replaces a source by repository and selector, and a directory source
            # cannot tell commits apart. Only a full-commit rev= selector names one commit, so a
            # revision pinned to another commit misses the replacement and fails offline instead of
            # silently building this one.
            raise Refused(f'Cargo.lock: {name} {version} must pin its git dependency with the full commit '
                          f'(rev = "{match["rev"]}"), not a branch, tag, short rev or the default branch.')
        gits.append(dict(name=name, version=version, source=source, **match.groupdict()))
    return packages, crates, gits


def sri_sha512(integrity):
    for part in integrity.split():
        if part.startswith('sha512-'):
            try:
                digest = base64.b64decode(part[7:], validate=True)
            except ValueError as exc:
                raise Refused('npm integrity is not valid base64.') from exc
            if len(digest) == 64:
                return digest
    raise Refused('npm integrity lacks a sha512 digest.')


def check_npm(directory):
    package_json = directory / 'package.json'
    lock = directory / 'package-lock.json'
    if (directory / 'npm-shrinkwrap.json').exists() or (directory / 'npm-shrinkwrap.json').is_symlink():
        raise Refused('npm-shrinkwrap.json takes precedence over package-lock.json; not supported.')
    for path in (package_json, lock):
        if not path.is_file() or path.is_symlink():
            raise Refused(f'{path.name} missing in npm directory.')
    manifest = json.loads(package_json.read_text('utf8'))
    if not isinstance(manifest, dict) or 'workspaces' in manifest:
        raise Refused('npm workspaces are not supported; only the two lock files are used.')
    data = json.loads(lock.read_text('utf8'))
    if data.get('lockfileVersion') not in (2, 3) or not isinstance(data.get('packages'), dict):
        raise Refused('package-lock.json must be lockfileVersion 2 or 3.')
    tarballs = {}
    for key, entry in data['packages'].items():
        if key == '':
            continue
        if not NPM_KEY.fullmatch(key):
            raise Refused(f'package-lock.json: unexpected package path {key!r}.')
        if not isinstance(entry, dict) or entry.get('link') or entry.get('inBundle'):
            raise Refused(f'package-lock.json: {key} is linked or bundled; not supported.')
        resolved, integrity = entry.get('resolved'), entry.get('integrity')
        if not isinstance(resolved, str) or not NPM_URL.fullmatch(resolved) or not isinstance(integrity, str):
            raise Refused(f'package-lock.json: {key} resolves outside {NPM_PREFIX} or lacks integrity.')
        digest = sri_sha512(integrity)
        if tarballs.setdefault(resolved, digest) != digest:
            raise Refused(f'package-lock.json: two integrities for {resolved}.')
    return tarballs


def toolchain_channel(source):
    if (source / 'rust-toolchain').exists() or (source / 'rust-toolchain').is_symlink():
        raise Refused('A legacy rust-toolchain file takes precedence over rust-toolchain.toml; not supported.')
    path = source / 'rust-toolchain.toml'
    if not path.is_file() or path.is_symlink():
        raise Refused('rust-toolchain.toml with a pinned channel is required for Cargo prewarm.')
    channel = tomllib.loads(path.read_text('utf8')).get('toolchain', {}).get('channel')
    if not isinstance(channel, str) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', channel):
        raise Refused('rust-toolchain.toml must pin a numeric channel such as 1.99.0.')
    return channel


def check_tree(source, args):
    report = dict(cargo=[], npm=[])
    plan = dict(crates={}, gits={}, npm={}, ort=None, ort_sys=[])
    for manifest in args.cargo_manifest:
        path = source / manifest
        if not path.is_file() or path.is_symlink():
            raise Refused(f'{manifest} not found in the snapshot.')
        root = workspace_root(source, manifest)
        if root != path:
            raise Refused(f'{manifest} is a workspace member; name the workspace root '
                          f'{root.relative_to(source)} instead (only its subtree is sent).')
        lock = root.parent / 'Cargo.lock'
        if not lock.is_file() or lock.is_symlink():
            raise Refused(f'No Cargo.lock at the workspace root of {manifest}; --locked would resolve new versions.')
        check_local_paths(source, root)
        _, crates, gits = check_cargo_lock(lock)
        for crate in crates:
            key = (crate['name'], crate['version'])
            if plan['crates'].setdefault(key, crate['checksum']) != crate['checksum']:
                raise Refused(f'Two lockfiles disagree on the checksum of {key[0]} {key[1]}.')
        for git in gits:
            plan['gits'].setdefault(git['source'], dict(git, names=set()))['names'].add(git['name'])
        for name in ('.cargo/config', '.cargo/config.toml'):
            for directory in [path.parent, *path.parent.parents]:
                if (directory / name).exists() or (directory / name).is_symlink():
                    raise Refused(f'{(directory / name).relative_to(source)}: a project Cargo config could '
                                  'change sources for builds; not supported by the prewarm.')
                if directory == source:
                    break
        report['cargo'].append(dict(manifest=manifest, workspace=str(root.relative_to(source)),
                                    lock=str(lock.relative_to(source)), crates=len(crates), git=len(gits)))
    if args.cargo_manifest:
        report['toolchain'] = toolchain_channel(source)
    for directory in args.npm_dir:
        for npmrc in (source / directory / '.npmrc', source / '.npmrc'):
            if npmrc.exists() or npmrc.is_symlink():
                raise Refused(f'{npmrc.relative_to(source)}: project npm settings are not supported by the prewarm.')
        tarballs = check_npm(source / directory)
        for url, digest in tarballs.items():
            if plan['npm'].setdefault(url, digest) != digest:
                raise Refused(f'Two lockfiles disagree on the integrity of {url}.')
        # npm ci from a workspace member uses the workspace root's lock, not this one.
        directory_path = (source / directory).resolve()
        for ancestor in [*directory_path.parents]:
            if ancestor == source.resolve().parent:
                break
            manifest = ancestor / 'package.json'
            if ancestor != directory_path and manifest.is_file() and not manifest.is_symlink():
                data = json.loads(manifest.read_text('utf8'))
                if isinstance(data, dict) and 'workspaces' in data:
                    raise Refused(f'{directory} sits under the npm workspace {ancestor.relative_to(source.resolve()) or "."}; '
                                  'not supported.')
        report['npm'].append(dict(dir=directory, packages=len(tarballs)))
    found = sorted(key for key in plan['crates'] if key[0] == 'ort-sys')
    plan['ort_sys'] = [version for _, version in found]
    if args.ort_target:
        if [v for _, v in found if v not in ORT_SYS_SUPPORTED]:
            raise Refused('ort-sys ' + ', '.join(v for _, v in found) + ' is not supported; this prewarm reads the '
                          'dist.txt layout of ' + ', '.join(ORT_SYS_SUPPORTED) + '.')
        roots = [source / entry['workspace'] for entry in report['cargo']]
        unsupported = sorted(f for f in ort_features(roots) if not ORT_FEATURES.fullmatch(f))
        if unsupported:
            raise Refused('ort features outside the CPU artifact this prewarm serves: ' + ', '.join(unsupported))
        if len(found) != 1:
            raise Refused('Expected exactly one crates.io ort-sys version in the Cargo lockfiles.')
        plan['ort'] = found[0]
    if found:
        report['ort_sys'] = plan['ort_sys']
    report['git_sources'] = sorted(plan['gits'])
    return report, plan


# ---------------------------------------------------------------- archives

SNAPSHOT_FILE = re.compile(r'Cargo\.toml|Cargo\.lock|[^/]+\.rs|rust-toolchain(?:\.toml)?|package(?:-lock)?\.json')
PROTECTED = ('secrets', '.git', 'data', '.npmrc', '.netrc')


def forbidden(parts):
    return any(p.lower().startswith('.env') or p.lower() in PROTECTED for p in parts)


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
            if forbidden(parts):
                raise Refused('Snapshot contains a forbidden path (.env*, secrets, .git, data, .npmrc or .netrc).')
            if member.isfile() and not SNAPSHOT_FILE.fullmatch(parts[-1]):
                raise Refused(f'Snapshot file {name!r} is not a manifest, lock, toolchain or Rust source.')
            member.mode = 0o700 if member.isdir() or member.mode & 0o111 else 0o600
            members.append(member)
        archive.extractall(destination, members=members, filter='data')


def safe_members(archive, *, strip_top=False, allow_links=False):
    """Regular files whose paths stay below the destination root; directories are implied."""
    members = []
    for member in archive.getmembers():
        if member.type == tarfile.XGLTYPE or member.name == 'pax_global_header':
            continue
        parts = [p for p in PurePosixPath(member.name).parts if p != '.']
        if not parts or member.name.startswith('/') or '..' in parts:
            raise Refused(f'Unsafe archive member: {member.name!r}')
        if member.isdir():
            continue
        if not member.isfile():
            if allow_links and member.issym():
                continue  # dropped: a vendored git package keeps regular files only
            raise Refused(f'Archive member is not a regular file: {member.name!r}')
        if strip_top:
            if len(parts) < 2:
                continue
            parts = parts[1:]
        member.name = '/'.join(parts)
        member.mode = 0o755 if member.mode & 0o111 else 0o644
        members.append(member)
        if len(members) > MAX_FILES:
            raise Refused('Archive has too many members.')
    if not members:
        raise Refused('Archive is empty.')
    return members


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
                    raise Refused('ONNX Runtime archive expands beyond 2 GiB.')
                writer.write(out)
                if decoder.eof or decoder.needs_input:
                    break
                out = decoder.decompress(b'', max_length=1 << 24)


def extract_native(tar_path, destination):
    with tarfile.open(tar_path, mode='r:') as archive:
        members = safe_members(archive)
        archive.extractall(destination, members=members, filter='data')
    return len(members)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def remove_tree(path):
    """rmtree that also removes directories unpacked without write permission; never follows links."""
    if path.is_symlink() or not path.exists():
        if path.is_symlink():
            path.unlink()
        return
    for directory, _dirs, _files in os.walk(path):
        os.chmod(directory, 0o700, follow_symlinks=False)
    shutil.rmtree(path)


# ---------------------------------------------------------------- registry staging

def index_path(name):
    """crates.io index layout (also the layout of a Cargo local registry)."""
    lower = name.lower()
    if len(lower) <= 2:
        return f'{len(lower)}/{lower}'
    if len(lower) == 3:
        return f'3/{lower[0]}/{lower}'
    return f'{lower[:2]}/{lower[2:4]}/{lower}'


def crate_url(name, version):
    return f'https://static.crates.io/crates/{name}/{name}-{version}.crate'


def index_url(name):
    return 'https://index.crates.io/' + index_path(name)


def git_url(git):
    return f'https://codeload.github.com/{git["owner"]}/{git["repo"]}/tar.gz/{git["rev"]}'


def npm_file(url):
    return 'npm/' + hashlib.sha256(url.encode()).hexdigest()[:32] + '.tgz'


def download_list(plan):
    """(url, relative output) pairs, built only from validated lock data."""
    items = []
    for name in sorted({name for name, _ in plan['crates']}):
        items.append((index_url(name), 'index/' + name))
    for name, version in sorted(plan['crates']):
        items.append((crate_url(name, version), f'crates/{name}-{version}.crate'))
    by_rev = {}
    for git in plan['gits'].values():  # one archive per commit, however the repository is spelled
        by_rev[git['rev']] = min(by_rev.get(git['rev'], git_url(git)), git_url(git))
    for rev, url in sorted(by_rev.items()):
        items.append((url, f'git/{rev}.tar.gz'))
    for url in sorted(plan['npm']):
        items.append((url, npm_file(url)))
    return items


def curl_config(items):
    lines = []
    for url, output in items:
        if any(c in url + output for c in '"\\\n\r\t ') or not url.startswith('https://'):
            raise Refused('Refusing an unsafe download URL.')
        lines += [f'url = "{url}"', f'output = "/dl/{output}"']
    return '\n'.join(lines) + '\n'


def stage_registry(plan, downloads, stage):
    registry = stage / 'local-registry'
    by_name = {}
    for (name, version), checksum in plan['crates'].items():
        by_name.setdefault(name, {})[version] = checksum
        crate = downloads / 'crates' / f'{name}-{version}.crate'
        if crate.is_symlink() or not crate.is_file() or sha256_file(crate) != checksum:
            raise Refused(f'{name} {version}: downloaded crate does not match the Cargo.lock checksum.')
        target = registry / f'{name}-{version}.crate'
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(crate, target)
    for name, versions in by_name.items():
        index = downloads / 'index' / name
        if index.is_symlink() or not index.is_file() or index.stat().st_size > 64 * 1024 * 1024:
            raise Refused(f'{name}: index entry missing or oversized.')
        kept = {}
        for line in index.read_text('utf8').splitlines():
            if not line.strip():
                continue
            entry = json.loads(line)
            if not isinstance(entry, dict):
                continue
            version = entry.get('vers')
            if version in versions and entry.get('cksum') == versions[version] and entry.get('name') == name:
                kept[version] = line
        missing = sorted(set(versions) - set(kept))
        if missing:
            raise Refused(f'{name}: crates.io index has no entry matching the lock for {", ".join(missing)}.')
        target = registry / 'index' / index_path(name)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(''.join(kept[v] + '\n' for v in sorted(kept)))
    return len(plan['crates'])


def unpack_stream(tarball, destination):
    """Streaming gzip tar extraction with running caps; regular files only, links dropped."""
    if tarball.stat().st_size > MAX_GIT_ARCHIVE:
        raise Refused(f'{tarball.name}: GitHub archive larger than 128 MiB.')
    total = files = 0
    with tarfile.open(tarball, mode='r|gz') as archive:
        for member in archive:
            if member.type in (tarfile.XGLTYPE, tarfile.XHDTYPE) or member.name == 'pax_global_header':
                continue
            parts = [part for part in PurePosixPath(member.name).parts if part != '.']
            if not parts or member.name.startswith('/') or '..' in parts:
                raise Refused(f'Unsafe archive member: {member.name!r}')
            if member.isdir() or member.issym() or len(parts) < 2:
                continue  # directories are implied; links are dropped from vendored packages
            if not member.isfile():
                raise Refused(f'Archive member is not a regular file: {member.name!r}')
            files += 1
            total += member.size
            if files > MAX_FILES or total > MAX_GIT_TAR:
                raise Refused(f'{tarball.name}: archive too large.')
            member.name = '/'.join(parts[1:])
            member.mode = 0o755 if member.mode & 0o111 else 0o644
            archive.extract(member, destination, filter='data')
    if not files:
        raise Refused(f'{tarball.name}: archive is empty.')


def stage_git(plan, downloads, stage):
    """A Cargo directory source per pinned GitHub commit; no submodules, no git, no links."""
    by_rev = {}
    for source, git in sorted(plan['gits'].items()):
        by_rev.setdefault(git['rev'], []).append((source, git))
    for rev, entries in sorted(by_rev.items()):
        unpacked = stage / '.git-unpack' / rev
        tarball = downloads / 'git' / f'{rev}.tar.gz'
        if tarball.is_symlink() or not tarball.is_file():
            raise Refused(f'{entries[0][0]}: download missing.')
        ensure_room(MAX_GIT_TAR)
        unpacked.mkdir(parents=True)
        unpack_stream(tarball, unpacked)
        for source, git in entries:
            stage_git_packages(source, git, unpacked, stage)
        remove_tree(unpacked)  # before the next archive, so at most one is unpacked at a time
    remove_tree(stage / '.git-unpack')


def stage_git_packages(source, git, unpacked, stage):
    for name in sorted(git['names']):
        target = stage / 'vendor-git' / git['rev'] / name
        if target.exists():
            continue
        found = []
        for manifest in unpacked.rglob('Cargo.toml'):
            if len(manifest.relative_to(unpacked).parts) > 4 or manifest.stat().st_size > 1024 * 1024:
                continue
            data = tomllib.loads(manifest.read_text('utf8'))
            if isinstance(data.get('package'), dict) and data['package'].get('name') == name:
                found.append(manifest)
        if len(found) != 1:
            raise Refused(f'{source}: expected one package named {name}, found {len(found)}.')
        if re.search(r'workspace\s*=\s*true', found[0].read_text('utf8')):
            raise Refused(f'{source}: {name} inherits from its workspace; vendoring it needs a reviewed change.')
        ensure_room(tree_size(found[0].parent))
        shutil.copytree(found[0].parent, target)
        (target / '.cargo-checksum.json').write_text('{"files":{},"package":null}')


def stage_npm(plan, downloads, stage):
    target = stage / 'npm'
    target.mkdir()
    for url, digest in plan['npm'].items():
        path = downloads / npm_file(url)
        if path.is_symlink() or not path.is_file():
            raise Refused(f'{url}: download missing.')
        hasher = hashlib.sha512()
        with open(path, 'rb') as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b''):
                hasher.update(chunk)
        if hasher.digest() != digest:
            raise Refused(f'{url}: tarball does not match the package-lock integrity.')
        shutil.copyfile(path, target / path.name)
    return sorted(p.name for p in target.iterdir())


def ort_dist(plan, downloads, target):
    name, version = plan['ort']
    crate = (downloads / 'crates' / f'{name}-{version}.crate').read_bytes()  # verified by stage_registry
    return find_dist(read_crate_file(crate, f'ort-sys-{version}/build/download/dist.txt'), target)


def stage_ort(url, digest, downloads, scratch, stage, target, version):
    archive = downloads / 'ort.tar.lzma2'
    if archive.is_symlink() or not archive.is_file() or sha256_file(archive) != digest:
        raise Refused('ONNX Runtime archive SHA-256 does not match ort-sys dist.txt (or the CDN redirected).')
    plain = scratch / 'ort.tar'
    decompress_lzma2(archive, plain)
    name = f'onnxruntime-ortsys-{version}-none-{digest[:12]}-{target}'
    destination = stage / 'native' / name
    destination.mkdir(parents=True)
    files = extract_native(plain, destination)
    plain.unlink()
    log('ort', url=url, sha256=digest, files=files, location='/cache/native/' + name)
    return '/cache/native/' + name


def git_entry(git):
    return dict(owner=git['owner'], repo=git['repo'], suffix=git['suffix'] or '', kind=git['kind'] or '',
                ref=git['ref'] or '', rev=git['rev'])


def git_key(git):
    """What Cargo's source replacement matches on: repository and selector, not the locked commit.

    Cargo canonicalises github.com URLs (lowercase path, no .git), so Foo/bar and foo/bar.git are
    one source and get one key.
    """
    selector = f'?{git["kind"]}={git["ref"]}' if git['kind'] else ''
    return f'https://github.com/{git["owner"].lower()}/{git["repo"].lower()}{selector}'


def cargo_config(gits):
    """Managed Cargo config: crates.io and every prewarmed git source replaced by local copies."""
    quote = json.dumps
    lines = [MANAGED.rstrip('\n'), '[source.crates-io]', 'replace-with = "m5-local-registry"', '',
             '[source.m5-local-registry]', f'local-registry = {quote(LOCAL_REGISTRY)}', '']
    for key, git in sorted(gits.items()):
        if (not re.fullmatch(r'[0-9a-f]{40}', str(git.get('rev'))) or key != git_key(git)
                or git.get('kind') != 'rev' or git.get('ref') != git.get('rev')):
            raise Refused(f'Recorded git source is malformed: {key}')
        base = f'https://github.com/{git["owner"]}/{git["repo"]}{git["suffix"]}'
        name = 'm5-git-' + hashlib.sha256(key.encode()).hexdigest()[:16]
        lines += [f'[source.{name}-upstream]', f'git = {quote(base)}']
        if git['kind']:
            lines.append(f'{git["kind"]} = {quote(git["ref"])}')
        lines += [f'replace-with = "{name}"', '',
                  f'[source.{name}]', f'directory = {quote("/cache/vendor-git/" + git["rev"])}', '']
    return '\n'.join(lines)


def load_state(path):
    """Managed state lives beside the cache, outside every build mount, so builds cannot edit it."""
    if path.is_symlink():
        raise Refused('Prewarm state is a link.')
    if not path.exists():
        return dict(version=1, gits={})
    state = json.loads(path.read_text())
    if (not isinstance(state, dict) or state.get('version') != 1 or not isinstance(state.get('gits'), dict)
            or not isinstance(state.get('config_sha256', ''), str)):
        raise Refused('Prewarm state is malformed; inspect it before continuing.')
    return state


def reconcile(runner, stage, cache, args, state_path, state, pending_path):
    """Decide which recorded state matches the live cache config before using it for conflicts."""
    found = json.loads(runner.run('inspect the cache Cargo config', capture=True, **precheck_spec(stage, cache)))
    kinds, digests = found['kinds'], found['sha256']
    current = {name: kinds.get(name) for name in ('config', 'config.toml')}
    if 'other' in kinds.values():
        raise Refused('The cache Cargo config is a link or not a file; inspect it before continuing.')
    unmanaged = [name for name, kind in current.items() if kind == 'unmanaged']
    if unmanaged and not args.replace_cargo_config:
        raise Refused(f'The cache has an unmanaged Cargo config ({", ".join(unmanaged)}). Review it; '
                      'rerun with --replace-cargo-config to keep it as .prev and replace it.')
    # An identical backup is what an activation interrupted after its backup step leaves behind.
    if any(kinds.get(name + '.prev') and digests.get(name + '.prev') != digests.get(name) for name in unmanaged):
        raise Refused('The cache has both an unmanaged Cargo config and an earlier .prev backup; '
                      'resolve them by hand first.')
    # Cargo prefers a legacy `config` over `config.toml`, so the managed file is live only alone.
    live = digests.get('config.toml') if current['config.toml'] == 'managed' and not current['config'] else None
    if pending_path.exists() or pending_path.is_symlink():
        pending = load_state(pending_path)
        if live and live == pending.get('config_sha256'):
            os.replace(pending_path, state_path)  # the interrupted run did activate
            log('state', resolved='pending activated')
            return pending
        if not (live and state_path.exists() and live == state.get('config_sha256')) and live:
            raise Refused('The live cache Cargo config matches neither the recorded nor the pending prewarm; '
                          'follow Undo first.')
        pending_path.unlink()
        log('state', resolved='pending discarded')
    if live and not state_path.exists():
        raise Refused('The cache has a managed Cargo config but no prewarm state; follow Undo first.')
    if not live and not state_path.exists() and found.get('crates_cached') and not args.replace_cargo_config:
        # The first activation sends every worktree of the project to the local registry, which
        # holds only the prewarmed lockfiles' crates; builds that relied on the ordinary cache lose it.
        raise Refused('The cache already holds crates.io downloads that other worktrees may build from offline. '
                      'The first prewarm replaces crates.io for all of them with this revision\'s crates only; '
                      'rerun with --replace-cargo-config to accept that (they then need their own prewarm).')
    if live and live != state.get('config_sha256'):
        raise Refused('The live cache Cargo config changed since the last prewarm; follow Undo first.')
    if not live and state_path.exists():
        log('state', resolved='no managed config is live; recorded sources are kept')
    return state


def save_state(path, state):
    temporary = path.with_name('.' + path.name + '.' + secrets.token_hex(6))
    temporary.write_text(json.dumps(state, indent=1, sort_keys=True))
    os.replace(temporary, path)


# Runs inside an offline container with /stage read-only and /cache read-write. Anything a build
# planted under /cache (links included) resolves inside the container, never on the host.
MERGE_COMMON = r'''
import json, os, shutil
from pathlib import Path
stage, cache = Path('/stage'), Path('/cache')

def drop(path):
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.exists():
        shutil.rmtree(path)

def real_parents(target):
    """Make every directory between /cache and target a real directory: a link a build planted
    there would otherwise redirect the write to another part of the cache."""
    for parent in reversed(target.relative_to(cache).parents[:-1]):
        path = cache / parent
        if path.is_symlink() or (path.exists() and not path.is_dir()):
            drop(path)
    target.parent.mkdir(parents=True, exist_ok=True)

def replace_file(target, data):
    real_parents(target)
    temporary = target.parent / ('.' + target.name + '.prewarm-tmp')
    drop(temporary)
    temporary.write_bytes(data)
    if target.is_dir() and not target.is_symlink():
        shutil.rmtree(target)
    os.replace(temporary, target)
'''

# Runs inside an offline container with /stage read-only and /cache read-write. Anything a build
# planted under /cache (links included) resolves inside the container, never on the host. It only
# adds content; nothing uses it until the config is activated after the offline proof.
MERGE = MERGE_COMMON + r'''
def versions(text):
    lines = {}
    for line in text.splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict) and isinstance(entry.get('vers'), str):
            lines[entry['vers']] = line
    return lines

registry = stage / 'local-registry'
if registry.is_dir():
    for crate in registry.glob('*.crate'):
        replace_file(cache / 'local-registry' / crate.name, crate.read_bytes())
    for index in (registry / 'index').rglob('*'):
        if not index.is_file():
            continue
        target = cache / 'local-registry' / 'index' / index.relative_to(registry / 'index')
        lines = {}
        if target.is_file() and not target.is_symlink():
            lines = versions(target.read_bytes().decode('utf8', 'replace'))
        lines.update(versions(index.read_text()))
        replace_file(target, ''.join(lines[v] + '\n' for v in sorted(lines)).encode())
# Published directories are immutable: a vendored package is fixed by its commit and an ONNX
# Runtime copy by its archive hash, so an existing one is kept and never swapped. A new one is
# copied under a hidden name and published with one rename. Leftovers of a killed copy go first,
# since Cargo scans every entry of a directory source.
import hashlib
def tree_digest(root):
    files = {}
    for path in sorted(root.rglob('*')):
        if path.is_symlink() or (not path.is_dir() and not path.is_file()):
            files[str(path.relative_to(root))] = 'other'
        elif path.is_file():
            files[str(path.relative_to(root))] = hashlib.sha256(path.read_bytes()).hexdigest()
    return files

for pattern in ('vendor-git/.*.prewarm-new', 'vendor-git/*/.*.prewarm-new', 'native/.*.prewarm-new'):
    for leftover in cache.glob(pattern):
        drop(leftover)
entries = []
for kind, depth in (('vendor-git', '*/*'), ('native', '*')):
    entries += sorted((stage / kind).glob(depth)) if (stage / kind).is_dir() else []
for entry in entries:
    target = cache / entry.relative_to(stage)
    real_parents(target)
    if target.is_dir() and not target.is_symlink():
        if tree_digest(target) != tree_digest(entry):
            # What the config or a build points to must hold exactly the verified bytes.
            raise SystemExit(f'{target} differs from the verified upstream content; remove it with '
                             'scoped cleanup approval and prewarm again.')
        continue
    drop(target)
    # Copied outside the directory Cargo scans (vendor-git/<rev>/) and moved in with one rename.
    fresh = cache / entry.relative_to(stage).parts[0] / ('.' + '.'.join(entry.relative_to(stage).parts[1:]) + '.prewarm-new')
    drop(fresh)
    shutil.copytree(entry, fresh)
    os.replace(fresh, target)
for rev in (stage / 'vendor-git').glob('*') if (stage / 'vendor-git').is_dir() else []:
    for child in (cache / 'vendor-git' / rev.name).iterdir():
        if child.is_symlink() or not child.is_dir():
            drop(child)
print(json.dumps({'event': 'merged'}))
'''

# Read-only inspection of the cache's Cargo config before anything is downloaded or written.
PRECHECK = MERGE_COMMON + r'''
import hashlib
managed = (stage / 'managed-header').read_bytes()
found, digests = {}, {}
for name in ('config', 'config.toml', 'config.prev', 'config.toml.prev'):
    path = cache / 'cargo' / name
    if path.is_symlink() or (path.exists() and not path.is_file()):
        found[name] = 'other'
    elif path.is_file():
        if path.stat().st_size > 1 << 20:
            found[name] = 'other'  # no Cargo config this large is expected; inspect by hand
            continue
        data = path.read_bytes()
        found[name] = 'managed' if data.startswith(managed) else 'unmanaged'
        digests[name] = hashlib.sha256(data).hexdigest()
registry = cache / 'cargo' / 'registry' / 'cache'
crates_cached = registry.is_dir() and not registry.is_symlink() and any(registry.glob('*/*.crate'))
print(json.dumps({'kinds': found, 'sha256': digests, 'crates_cached': crates_cached}))
'''

# Activation, after the offline proof passed. The first unmanaged config is kept as .prev and
# never overwritten afterwards, so Undo always returns to the original state.
ACTIVATE = MERGE_COMMON + r'''
managed = (stage / 'managed-header').read_bytes()
new = (stage / 'cargo-config.toml').read_bytes()
for name in ('config', 'config.toml'):
    old = cache / 'cargo' / name
    backup = cache / 'cargo' / (name + '.prev')
    if old.is_file() and not old.is_symlink() and not (backup.is_file() and not backup.is_symlink()):
        data = old.read_bytes()
        if not data.startswith(managed):
            replace_file(backup, data)
replace_file(cache / 'cargo' / 'config.toml', new)  # first, so there is never a moment without one
drop(cache / 'cargo' / 'config')
print(json.dumps({'event': 'activated'}))
'''


# ---------------------------------------------------------------- containers

PREWARM_ACTIVE = 'prewarm-active'
PROC = Path('/proc')


def _write_prewarm_marker(path, name):
    pending = path.with_name(path.name + '.new')
    fd = os.open(pending, os.O_CREAT | os.O_TRUNC | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as handle:
        handle.write(name)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(pending, path)


def prewarm_launcher_alive(name):
    """True while any process of this account carries `name` in its argv (fails closed if /proc unreadable)."""
    marker = name.encode()
    uid = os.getuid()
    try:
        entries = list(PROC.iterdir())
    except OSError:
        return True
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            if entry.stat().st_uid != uid:
                continue
            argv = (entry / 'cmdline').read_bytes().split(b'\0')
        except OSError:
            continue
        if marker in argv:
            return True
    return False


def check_prewarm_marker(marker_path):
    """Refuse a new prewarm if a prior unresolved marker still has a live launcher or container."""
    try:
        fd = os.open(marker_path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return
    except OSError as exc:
        raise Refused('Prewarm state is unsafe; operator cleanup required before retrying.') from exc
    with os.fdopen(fd) as handle:
        recorded = handle.read(256).strip()
    if not re.fullmatch(r'gille-prewarm-[a-f0-9]{12}', recorded):
        raise Refused('Prewarm state is unsafe; operator cleanup required before retrying.')
    if prewarm_launcher_alive(recorded):
        raise Refused(f'Previous prewarm launcher for {recorded} is still running; retry after it exits.')
    try:
        exists = subprocess.run([PODMAN, 'container', 'exists', recorded], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    except (subprocess.SubprocessError, OSError) as exc:
        raise Refused(f'Previous prewarm container {recorded} could not be checked; retry later.') from exc
    if exists.returncode != 1:
        raise Refused(f'Previous prewarm container {recorded} is not yet confirmed removed; '
                      'operator cleanup required (podman rm --force as gille-build).')
    marker_path.unlink(missing_ok=True)


class Runner:
    def __init__(self, image, marker_path=None):
        self.image = image
        self.marker_path = Path(marker_path) if marker_path is not None else None
        self.running = None
        self.child = None

    def command(self, name, *, network, mounts, env, workdir, argv, tmpfs=()):
        command = [PODMAN, 'run', '--name', name, '--rm', '--pull=never',
                   # network=None keeps rootless Podman's default user-mode network (outbound only,
                   # no host network namespace, no published ports). Only curl runs there.
                   *([] if network is None else ['--network=' + network]), '--read-only',
                   '--cap-drop=ALL', '--security-opt=no-new-privileges',
                   '--userns=keep-id', '--cpus=2', '--cpu-shares=128', '--memory=8g',
                   '--memory-swap=8g', '--pids-limit=512', '--stop-timeout=5', '--timeout=1800',
                   '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m', '--workdir=' + workdir]
        for src, dst, mode in mounts:
            command += ['--mount', f'type=bind,src={src},dst={dst},{mode}']
        for spec in tmpfs:
            command += ['--tmpfs', spec]
        base = {'HOME': '/tmp/home', 'CARGO_HOME': '/tmp/no-cargo-home', 'RUSTUP_AUTO_INSTALL': '0',
                'CARGO_NET_OFFLINE': 'true', 'npm_config_offline': 'true',
                'npm_config_cache': '/tmp/no-npm-cache', 'npm_config_userconfig': '/dev/null',
                'npm_config_ignore_scripts': 'true', 'npm_config_audit': 'false',
                'npm_config_fund': 'false', 'npm_config_update_notifier': 'false'}
        base.update(env)
        for key in sorted(base):
            command += ['--env', f'{key}={base[key]}']
        return command + ['--entrypoint', argv[0], self.image, *argv[1:]]

    def run(self, what, capture=False, watch=None, **spec):
        name = 'gille-prewarm-' + secrets.token_hex(6)
        command = self.command(name, **spec)
        log('step', what=what, container=name, network=spec['network'] or 'default')
        started = time.monotonic()
        self.running = name
        if self.marker_path is not None:
            _write_prewarm_marker(self.marker_path, name)
        self.child = subprocess.Popen(command, stdin=subprocess.DEVNULL,
                                      stdout=subprocess.PIPE if capture else None, text=capture)
        child = self.child
        output = ''
        last = started
        while True:
            try:
                output, _ = child.communicate(timeout=POLL_SECONDS)
                break
            except subprocess.TimeoutExpired:
                reason = watch() if watch else None
                if reason:
                    self.stop()
                    raise Refused(f'{what} stopped: {reason}')
                if time.monotonic() - last >= HEARTBEAT_SECONDS:
                    # A write to a closed SSH channel raises BrokenPipeError: the operator is gone,
                    # so stop instead of holding the build slots until the container times out.
                    last = time.monotonic()
                    log('heartbeat', what=what, seconds=round(last - started))
        self.child = None
        self.stop()  # confirms the --rm container is gone before the next step or the slot release
        log('step_done', what=what, exit=child.returncode, seconds=round(time.monotonic() - started, 1))
        if child.returncode != 0:
            raise Refused(f'{what} failed with exit {child.returncode}; see the output above.')
        return output or ''

    def stop(self, seconds=90):
        """Remove the running container within `seconds` and confirm it is gone (as the worker does)."""
        deadline = time.monotonic() + seconds
        left = lambda cap: max(1, min(cap, deadline - time.monotonic()))
        if self.child is not None:
            # Stop and reap the podman client first, so it cannot create the container after the
            # absence check below.
            if self.child.poll() is None:
                self.child.terminate()
                try:
                    self.child.wait(timeout=left(15))
                except subprocess.TimeoutExpired:
                    self.child.kill()
                    self.child.wait(timeout=left(15))
            self.child = None
        if not self.running:
            return
        name, quiet = self.running, dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                         stderr=subprocess.DEVNULL)
        while True:
            try:
                subprocess.run([PODMAN, 'rm', '--force', '--time=5', name], timeout=left(20), **quiet)
                if (subprocess.run([PODMAN, 'container', 'exists', name], timeout=left(10), **quiet).returncode == 1
                        and not prewarm_launcher_alive(name)):
                    self.running = None
                    if self.marker_path is not None:
                        self.marker_path.unlink(missing_ok=True)
                    return
            except subprocess.TimeoutExpired:
                pass
            if time.monotonic() >= deadline:
                break
            time.sleep(min(5, max(0, deadline - time.monotonic())))
        raise Refused(f'Container {name} could not be removed; operator intervention required '
                      'before the next build (podman rm --force as gille-build).')


def curl_spec(downloads, max_filesize=MAX_ITEM):
    return dict(network=None, mounts=[(downloads, '/dl', 'rw')], env={}, workdir='/dl',
                argv=['curl', '-q', '--config', '/dl/urls.txt', '--parallel', '--parallel-max', '8',
                      '--fail', '--silent', '--show-error', '--proto', '=https', '--max-redirs', '0',
                      '--max-filesize', str(max_filesize), '--max-time', '900', '--retry', '2',
                      '--create-dirs'])


def locate_spec(source, manifest, channel):
    return dict(network='none', mounts=[(source, '/src', 'ro')], env={'RUSTUP_TOOLCHAIN': channel},
                workdir='/tmp', argv=['cargo', 'locate-project', '--workspace', '--message-format',
                                      'plain', '--offline', '--manifest-path', '/src/' + manifest])


def merge_spec(stage, cache, code=None):
    return dict(network='none', mounts=[(stage, '/stage', 'ro'), (cache, '/cache', 'rw')], env={},
                workdir='/tmp', argv=['python3', '-I', '-c', code or MERGE])


def precheck_spec(stage, cache):
    return dict(network='none', mounts=[(stage, '/stage', 'ro'), (cache, '/cache', 'ro')], env={},
                workdir='/tmp', argv=['python3', '-I', '-c', PRECHECK])


def npm_add_spec(stage, cache, files):
    return dict(network='none', mounts=[(stage, '/stage', 'ro'), (cache, '/cache', 'rw')],
                env={'npm_config_cache': '/cache/npm'}, workdir='/tmp',
                argv=['npm', 'cache', 'add', *('/stage/npm/' + f for f in files)])


def proof_cargo_spec(source, cache, proof_config, manifest, channel):
    # As a build runs it (worker cwd /workspace), but with a private CARGO_HOME on a size-capped
    # tmpfs that holds only the candidate config: the proof sees exactly what activation installs,
    # the cache is read-only and nothing it unpacks reaches the build volume.
    return dict(network='none', mounts=[(source, '/workspace', 'ro'), (cache, '/cache', 'ro'),
                                        (proof_config, '/proof-config', 'ro')],
                tmpfs=['/proof-home:rw,nosuid,nodev,size=6g'],
                env={'RUSTUP_TOOLCHAIN': channel, 'CARGO_HOME': '/proof-home'}, workdir='/workspace',
                argv=['sh', '-c', 'cp /proof-config/config.toml /proof-home/config.toml && exec cargo fetch '
                      '--locked --offline --manifest-path "$1"', 'proof', '/workspace/' + manifest])


def proof_npm_spec(work, cache):
    # node_modules goes to a size-capped tmpfs, never to the build volume.
    return dict(network='none', mounts=[(work, '/src', 'ro'), (cache, '/cache', 'rw')],
                tmpfs=['/work:rw,nosuid,nodev,size=3g'], env={'npm_config_cache': '/cache/npm'}, workdir='/work',
                argv=['sh', '-c', 'cp /src/package.json /src/package-lock.json /work/ && '
                      'exec npm ci --offline --ignore-scripts --no-audit --no-fund'])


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


def check_filesystem(need_free=True):
    """Same boundary the installer enforces: a separate, capacity-bounded build filesystem."""
    if not os.path.ismount(HOME):
        raise Refused('The build home is not a separate filesystem; refusing to write the host disk.')
    usage = shutil.disk_usage(HOME)
    if usage.total > MAX_FILESYSTEM:
        raise Refused('The build filesystem is larger than 64 GiB; not the dedicated volume.')
    if need_free and usage.free < MIN_FREE:
        raise Refused(f'Build filesystem has {usage.free} bytes free; prewarm needs {MIN_FREE}.')


def ensure_room(extra=0):
    free = shutil.disk_usage(HOME).free
    if free - extra < RESERVE:
        raise Refused(f'Build filesystem would drop below its {RESERVE} byte reserve ({free} free, '
                      f'{extra} needed); nothing more is published.')


def tree_size(path):
    total = 0
    for item in path.rglob('*'):
        try:
            info = item.lstat()
        except FileNotFoundError:
            continue  # a download in progress may rename or remove a file
        if stat.S_ISREG(info.st_mode):
            total += info.st_size
    return total


def hold_install_lock():
    """Shared, like the worker: an installer upgrade holds it exclusively."""
    path = Path('/run/gille-build/install.lock')
    handle = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    info = os.fstat(handle)
    if info.st_uid != 0 or info.st_mode & 0o022 or not stat.S_ISREG(info.st_mode):
        os.close(handle)
        raise Refused('Unsafe installation lock.')
    try:
        fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError as exc:
        os.close(handle)
        raise Refused('Build runtime upgrade in progress; retry later.') from exc
    return handle


def hold_all_build_slots():
    """Take the worker's three slot locks so no build of any repository runs meanwhile."""
    locks = HOME / 'state' / 'locks'
    if locks.is_symlink() or not locks.is_dir():
        raise Refused('Worker lock directory missing; is the build runtime installed?')
    handles = []
    try:
        for index in range(3):
            handle = os.open(locks / f'slot-{index}.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            handles.append(handle)
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as exc:
        for handle in handles:
            os.close(handle)
        raise Refused('Builds are running; retry the prewarm when the builder is idle.') from exc
    return handles


def owned_dir(path):
    info = path.lstat() if os.path.lexists(path) else None
    if info is None or path.is_symlink() or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise Refused(f'{path.name} missing or unsafe; run one `m5 build` from the project first.')


def build_account(args, image):
    os.umask(0o077)
    if FORBID_ROOT and os.geteuid() == 0:
        raise Refused('The build-account phase may not run as root.')
    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGALRM):
        signal.signal(signum, interrupt)
    signal.alarm(WALL_SECONDS)
    repo = HOME / 'state' / 'repos' / args.repo_id
    cache = repo / 'cache'
    for path in (repo, cache, cache / 'cargo', cache / 'npm'):
        owned_dir(path)
    check_filesystem(need_free=False)  # free space is checked after stale scratch is reclaimed
    handles = [hold_install_lock()] if INSTALL_LOCK else []
    if INSTALL_LOCK and load_image() != image:
        for handle in handles:
            os.close(handle)
        raise Refused('The builder image changed while the prewarm started; run it again.')
    marker_path = HOME / 'state' / 'locks' / PREWARM_ACTIVE
    runner = Runner(image, marker_path=marker_path)
    scratch = None
    try:
        handles += hold_all_build_slots()
        check_prewarm_marker(marker_path)
        containers = subprocess.run([PODMAN, 'ps', '-q'], capture_output=True, text=True, check=True).stdout
        if containers.strip():
            raise Refused('Build-account containers are still running; retry when the builder is idle.')
        prewarm_containers = subprocess.run(
            [PODMAN, 'ps', '-a', '--filter', 'name=^gille-prewarm-', '-q'],
            capture_output=True, text=True, check=True).stdout
        if prewarm_containers.strip():
            raise Refused('A prewarm container is still present; operator cleanup required '
                          '(podman rm --force as gille-build).')
        for leftover in repo.glob('.prewarm-*'):  # from an interrupted run; private to this tool
            if leftover.is_dir() and not leftover.is_symlink():
                remove_tree(leftover)
        check_filesystem()
        state_path = repo / 'prewarm-state.json'
        state = load_state(state_path)
        scratch = Path(tempfile.mkdtemp(prefix='.prewarm-', dir=repo))
        source, downloads, stage = scratch / 'source', scratch / 'dl', scratch / 'stage'
        for path in (source, downloads, stage):
            path.mkdir(mode=0o700)
        extract_snapshot(sys.stdin.buffer, source)
        report, plan = check_tree(source, args)
        log('checked', **report)
        (stage / 'managed-header').write_text(MANAGED)
        pending_path = repo / 'prewarm-state.pending.json'
        if args.cargo_manifest:
            state = reconcile(runner, stage, cache, args, state_path, state, pending_path)
        # Every git entry is keyed by its full commit, so revisions never compete for a source.
        gits = dict(state['gits'])
        for git in plan['gits'].values():
            gits[git_key(git_entry(git))] = git_entry(git)
        channel = report.get('toolchain', '')
        for manifest, entry in zip(args.cargo_manifest, report['cargo']):
            located = runner.run(f'cargo locate-project {manifest}', capture=True,
                                 **locate_spec(source, manifest, channel))
            if located.strip() != '/src/' + entry['workspace']:
                raise Refused(f'cargo resolves the workspace of {manifest} to {located.strip()}, '
                              f'not the checked {entry["workspace"]}.')
        items = download_list(plan)
        if len(items) > MAX_ITEMS:
            raise Refused(f'{len(items)} downloads exceed the limit of {MAX_ITEMS}.')
        ensure_room(min(len(items) * MAX_ITEM, MAX_TOTAL_DOWNLOAD))
        budget = lambda: tree_size(downloads) > MAX_TOTAL_DOWNLOAD and 'downloads exceed the 3 GiB budget'
        if items:
            (downloads / 'urls.txt').write_text(curl_config(items))
            runner.run(f'download {len(items)} locked artifacts', watch=budget, **curl_spec(downloads))
            if budget():
                raise Refused('Downloads exceed the 3 GiB prewarm budget.')
        ensure_room(tree_size(downloads))  # staging copies what was downloaded
        crates = stage_registry(plan, downloads, stage)
        stage_git(plan, downloads, stage)
        npm_files = stage_npm(plan, downloads, stage)
        ort = None
        if plan['ort']:
            url, digest = ort_dist(plan, downloads, args.ort_target)
            (downloads / 'urls.txt').write_text(curl_config([(url, 'ort.tar.lzma2')]))
            runner.run('download ONNX Runtime', watch=budget, **curl_spec(downloads, MAX_DOWNLOAD))
            if budget():
                raise Refused('Downloads exceed the 3 GiB prewarm budget.')
            ensure_room(2 * MAX_ORT_TAR)  # the expanded tar and its unpacked copy exist together
            location = stage_ort(url, digest, downloads, scratch, stage, args.ort_target, plan['ort'][1])
            ort = dict(version=plan['ort'][1], target=args.ort_target, location=location)
        shutil.rmtree(downloads)
        (stage / 'cargo-config.toml').write_text(cargo_config(gits))
        log('staged', crates=crates, git=sorted(plan['gits']), npm=len(npm_files), ort=ort)
        ensure_room(tree_size(stage))
        if args.cargo_manifest:
            runner.run('add to the repository cache (inactive until activation)', **merge_spec(stage, cache))
        if npm_files:
            ensure_room(2 * tree_size(stage / 'npm'))  # cacache stores the tarballs; temp files go to /tmp
            runner.run(f'npm cache add {len(npm_files)} tarballs', **npm_add_spec(stage, cache, npm_files))
        for index, manifest in enumerate(args.cargo_manifest):
            proof_config = scratch / f'cargo-proof-{index}'
            proof_config.mkdir(mode=0o700)
            shutil.copyfile(stage / 'cargo-config.toml', proof_config / 'config.toml')
            runner.run(f'offline proof: cargo fetch {manifest}',
                       **proof_cargo_spec(source, cache, proof_config, manifest, channel))
        for index, directory in enumerate(args.npm_dir):
            work = scratch / f'npm-proof-{index}'
            work.mkdir(mode=0o700)
            for name in ('package.json', 'package-lock.json'):
                shutil.copyfile(source / directory / name, work / name, follow_symlinks=False)
            runner.run(f'offline proof: npm ci {directory}', **proof_npm_spec(work, cache))
        if args.cargo_manifest:
            # State first: it only ever records content that is merged and proven, so if activation
            # fails a rerun rebuilds the same config; the reverse order could forget live entries.
            # Pending until activation is confirmed: the next run compares the live config's hash
            # with both records and only then decides which one is in force.
            digest = hashlib.sha256((stage / 'cargo-config.toml').read_bytes()).hexdigest()
            save_state(pending_path, dict(version=1, gits=gits, config_sha256=digest))
            runner.run('activate the proven Cargo config', **merge_spec(stage, cache, ACTIVATE))
            os.replace(pending_path, state_path)
        if ort:
            # Not in the shared config: ort-sys does not check the library version, so a build
            # names the copy that matches its own lockfile.
            log('ort_usage', how='m5 build -- env ORT_LIB_LOCATION=' + ort['location'] + ' cargo ...')
        log('done', repo_id=args.repo_id, free_bytes=shutil.disk_usage(HOME).free, ort=ort)
    finally:
        signal.alarm(0)
        for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(signum, signal.SIG_IGN)
        try:
            # Keep the build slots while a container may still write: one five-minute deadline.
            runner.stop(seconds=CLEANUP_SECONDS)
        finally:
            if scratch is not None:
                try:
                    remove_tree(scratch)
                except OSError as exc:
                    log('cleanup_failed', path=str(scratch), reason=str(exc))
            for handle in handles:
                os.close(handle)


def root_apply(args, argv):
    if os.geteuid() != 0:
        raise Refused('apply runs as root from the staged payload.')
    if not argv or argv[0] != 'apply':
        raise Refused('apply must be the first argument.')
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
    env = ['env', '-i', 'PATH=/usr/bin:/bin', f'HOME={HOME}', f'USER={ACCOUNT}',
           f'XDG_RUNTIME_DIR=/run/user/{account.pw_uid}',
           f'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{account.pw_uid}/bus',
           'PREWARM_IMAGE=' + image]
    # The source is handed over as -c text: the build account cannot read the root-private stage.
    command = ['runuser', '-u', ACCOUNT, '--', *env, '/usr/bin/python3', '-I', '-c',
               script.read_text(), 'build-account', *argv[1:]]
    return subprocess.run(command).returncode


def main(argv):
    try:
        if sys.version_info < (3, 11) or not hasattr(tarfile, 'data_filter'):
            raise Refused('Python 3.11.4+ with tarfile extraction filters is required.')
        args = parse_args(argv)
        if args.mode == 'check':
            scratch = Path(tempfile.mkdtemp(prefix='prewarm-check-'))
            try:
                with open(args.archive, 'rb') as stream:
                    extract_snapshot(stream, scratch)
                report, plan = check_tree(scratch, args)
                report['downloads'] = len(download_list(plan))
                log('checked', **report)
            finally:
                shutil.rmtree(scratch, ignore_errors=True)
            return 0
        if args.mode == 'apply':
            return root_apply(args, argv)
        image = os.environ.get('PREWARM_IMAGE', '')
        if not IMAGE.fullmatch(image):
            raise Refused('Missing builder image digest.')
        build_account(args, image)
        return 0
    except (Refused, Interrupted, subprocess.CalledProcessError, OSError, ValueError, KeyError,
            TypeError, AttributeError, RecursionError, tarfile.TarError, lzma.LZMAError) as exc:
        log('refused', reason=str(exc))
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
