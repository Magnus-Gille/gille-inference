#!/usr/bin/env python3
"""Offline tests for the M5 build-cache prewarm (INFER-572). No network, root or Podman."""
import base64
import contextlib
import fcntl
import gzip
import hashlib
import importlib.util
import io
import json
import lzma
import os
from pathlib import Path
import shutil
import signal
import sys
import tarfile
import tempfile
import tomllib
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    'prewarm', Path(__file__).resolve().parents[1] / 'scripts/m5-build-prewarm-host.py')
p = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(p)

CRATES = 'registry+https://github.com/rust-lang/crates.io-index'
REV = 'b' * 40
GIT = f'git+https://github.com/tauri-apps/global-hotkey?rev={REV}#{REV}'
ORT_URL = 'https://cdn.pyke.io/0/pyke:ort-rs/ms@1.24.2/x86_64-unknown-linux-gnu.tar.lzma2'
TARGET = 'x86_64-unknown-linux-gnu'


def tar_bytes(entries, compress=False):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz' if compress else 'w', format=tarfile.USTAR_FORMAT) as archive:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name)
            info.type = kind
            if kind == tarfile.SYMTYPE:
                info.linkname = '/etc/passwd'
            elif kind == tarfile.REGTYPE:
                info.size = len(data)
            archive.addfile(info, io.BytesIO(data) if kind == tarfile.REGTYPE else None)
    return buffer.getvalue()


def lzma2(data):
    return lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{'id': lzma.FILTER_LZMA2, 'dict_size': p.ORT_DICT}])


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def sri(data):
    return 'sha512-' + base64.b64encode(hashlib.sha512(data).digest()).decode()


class Fixture:
    """A small project plus the exact upstream bytes its lockfiles name."""

    def __init__(self, root, ort=False):
        self.root = root
        self.files = {}  # url -> bytes
        serde = b'fake serde_json crate'
        self.files['https://static.crates.io/crates/serde_json/serde_json-1.0.157.crate'] = serde
        self.files['https://index.crates.io/se/rd/serde_json'] = (
            b'{"name":"serde_json","vers":"1.0.149","cksum":"' + b'0' * 64 + b'"}\n'
            b'{"name":"serde_json","vers":"1.0.157","cksum":"' + sha256(serde).encode() + b'"}\n')
        self.files[f'https://codeload.github.com/tauri-apps/global-hotkey/tar.gz/{REV}'] = tar_bytes([
            (f'global-hotkey-{REV}/Cargo.toml', b'[package]\nname = "global-hotkey"\nversion = "0.8.0"\n', tarfile.REGTYPE),
            (f'global-hotkey-{REV}/src/lib.rs', b'', tarfile.REGTYPE),
            (f'global-hotkey-{REV}/link', b'', tarfile.SYMTYPE)], compress=True)
        yocto = b'fake yocto tarball'
        self.yocto = 'https://registry.npmjs.org/yocto-queue/-/yocto-queue-0.1.0.tgz'
        self.files[self.yocto] = yocto
        lock = ['version = 4', '', '[[package]]', 'name = "app"', 'version = "0.1.0"', '',
                '[[package]]', 'name = "serde_json"', 'version = "1.0.157"', f'source = "{CRATES}"',
                f'checksum = "{sha256(serde)}"', '',
                '[[package]]', 'name = "global-hotkey"', 'version = "0.8.0"', f'source = "{GIT}"', '']
        if ort:
            native = lzma2(tar_bytes([('lib/libonnxruntime.a', b'x' * 5000, tarfile.REGTYPE)]))
            self.files[ORT_URL] = native
            dist = f'none\t{TARGET}\t{ORT_URL}\t{sha256(native)}\n'.encode()
            crate = gzip.compress(tar_bytes([('ort-sys-2.0.0-rc.12/build/download/dist.txt', dist, tarfile.REGTYPE)]))
            self.files['https://static.crates.io/crates/ort-sys/ort-sys-2.0.0-rc.12.crate'] = crate
            self.files['https://index.crates.io/or/t-/ort-sys'] = (
                b'{"name":"ort-sys","vers":"2.0.0-rc.12","cksum":"' + sha256(crate).encode() + b'"}\n')
            lock += ['[[package]]', 'name = "ort-sys"', 'version = "2.0.0-rc.12"', f'source = "{CRATES}"',
                     f'checksum = "{sha256(crate)}"', '']
        self.lock = '\n'.join(lock) + '\n'
        self.npm = {'node_modules/yocto-queue': {'version': '0.1.0', 'resolved': self.yocto, 'integrity': sri(yocto)}}
        self.write()

    def write(self, lock=None, npm=None, package_json=None, toolchain='1.99.0'):
        root = self.root
        (root / 'src-tauri').mkdir(exist_ok=True)
        (root / 'src-tauri/Cargo.toml').write_text('[workspace]\n')
        (root / 'src-tauri/Cargo.lock').write_text(lock or self.lock)
        (root / 'rust-toolchain.toml').write_text(f'[toolchain]\nchannel = "{toolchain}"\n')
        (root / 'package.json').write_text(json.dumps(package_json or {'name': 'x'}))
        (root / 'package-lock.json').write_text(json.dumps(
            {'name': 'x', 'lockfileVersion': 3, 'packages': {'': {'name': 'x'}, **(self.npm if npm is None else npm)}}))

    def snapshot(self):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w') as archive:
            for path in sorted(self.root.rglob('*')):
                archive.add(path, arcname=str(path.relative_to(self.root)), recursive=False)
        buffer.seek(0)
        return buffer


def args(*extra, mode='check'):
    base = [mode, '--cargo-manifest', 'src-tauri/Cargo.toml', '--npm-dir', '.']
    base += ['--archive', 'x'] if mode == 'check' else ['--repo-id', 'a' * 64]
    return p.parse_args(base + list(extra))


class Tree(unittest.TestCase):
    def fixture(self, **kwargs):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return Fixture(Path(tmp.name), **kwargs)

    def test_plan_lists_exact_artifacts_only(self):
        fixture = self.fixture()
        report, plan = p.check_tree(fixture.root, args())
        self.assertEqual((report['cargo'][0]['crates'], report['cargo'][0]['git']), (1, 1))
        self.assertEqual(report['toolchain'], '1.99.0')
        urls = [url for url, _ in p.download_list(plan)]
        self.assertEqual(sorted(urls), sorted(fixture.files))

    def test_refuses_foreign_or_unpinned_cargo_sources(self):
        fixture = self.fixture()
        for source in ('registry+https://evil.example/index', 'git+https://github.com/a/b?branch=main',
                       f'git+https://github.com/a/b?branch=main#{REV}', f'git+https://github.com/a/b?tag=v1#{REV}',
                       f'git+https://github.com/a/b#{REV}', f'git+https://github.com/a/b?rev={REV[:7]}#{REV}',
                       f'git+https://github.com/a/b?rev={"c" * 40}#{REV}',
                       'git+ssh://git@github.com/a/b#' + 'c' * 40, 'path+file:///etc',
                       'git+https://100.64.1.2/a/b#' + 'c' * 40, 'git+http://github.com/a/b#' + 'c' * 40):
            fixture.write(lock=fixture.lock + f'[[package]]\nname = "x"\nversion = "1.0.0"\nsource = "{source}"\n')
            with self.subTest(source=source), self.assertRaises(p.Refused):
                p.check_tree(fixture.root, args())

    def test_refusal_does_not_echo_the_rejected_source(self):
        fixture = self.fixture()
        fixture.write(lock=fixture.lock + '[[package]]\nname = "x"\nversion = "1.0.0"\n'
                      'source = "registry+https://user:hunter2@private.example/index"\n')
        with self.assertRaises(p.Refused) as caught:
            p.check_tree(fixture.root, args())
        self.assertNotIn('hunter2', str(caught.exception))
        self.assertIn('registry source', str(caught.exception))

    def test_refuses_dot_owner_or_repo_and_legacy_toolchain_file(self):
        fixture = self.fixture()
        fixture.write(lock=fixture.lock + '[[package]]\nname = "x"\nversion = "1.0.0"\n'
                      f'source = "git+https://github.com/../b#{"c" * 40}"\n')
        with self.assertRaises(p.Refused):
            p.check_tree(fixture.root, args())
        fixture.write()
        (fixture.root / 'rust-toolchain').write_text('1.98.0\n')
        with self.assertRaisesRegex(p.Refused, 'legacy rust-toolchain'):
            p.check_tree(fixture.root, args())

    def test_git_key_is_cargo_canonical_and_downloads_dedupe_by_commit(self):
        fixture = self.fixture()
        spelled = GIT.replace('tauri-apps/global-hotkey', 'Tauri-Apps/global-hotkey.git')
        fixture.write(lock=fixture.lock + '[[package]]\nname = "other"\nversion = "0.1.0"\n'
                      f'source = "{spelled}"\n')
        _, plan = p.check_tree(fixture.root, args())
        self.assertEqual(len({p.git_key(p.git_entry(g)) for g in plan['gits'].values()}), 1)
        self.assertEqual(len([u for u, out in p.download_list(plan) if out.startswith('git/')]), 1)

    def test_refuses_ort_features_outside_the_cpu_artifact(self):
        fixture = self.fixture(ort=True)
        fixture.write(lock=fixture.lock + '[[package]]\nname = "core"\nversion = "0.1.0"\n')
        crate = fixture.root / 'src-tauri/crates/core'
        crate.mkdir(parents=True)
        (crate / 'Cargo.toml').write_text('[package]\nname = "core"\n[dependencies]\n'
                                          'ort = { version = "2.0.0-rc.12", features = ["ndarray", "api-22"] }\n')
        p.check_tree(fixture.root, args('--ort-target', TARGET))
        (crate / 'Cargo.toml').write_text('[package]\nname = "core"\n[features]\ngpu = ["ort/webgpu"]\n')
        with self.assertRaisesRegex(p.Refused, 'webgpu'):
            p.check_tree(fixture.root, args('--ort-target', TARGET))

    def test_only_packages_the_lock_builds_are_in_the_ort_and_path_checks(self):
        fixture = self.fixture(ort=True)
        nested = fixture.root / 'src-tauri/engine-host/ort'
        nested.mkdir(parents=True)
        (nested / 'Cargo.toml').write_text('[workspace]\n[package]\nname = "host"\n[dependencies]\n'
                                           'ort = { version = "=2.0.0-rc.13", features = ["load-dynamic"] }\n'
                                           'x = { path = "../../../../elsewhere" }\n')
        (nested / 'Cargo.lock').write_text('version = 4\n')
        p.check_tree(fixture.root, args('--ort-target', TARGET))  # unrelated nested project
        # The same crate as a member or reachable path dependency (listed locally in the selected
        # lock) is checked, whatever [workspace] or Cargo.lock sits beside it.
        fixture.write(lock=fixture.lock + '[[package]]\nname = "host"\nversion = "0.1.0"\n')
        with self.assertRaisesRegex(p.Refused, 'load-dynamic|outside the workspace'):
            p.check_tree(fixture.root, args('--ort-target', TARGET))
        # A feature inherited from a nested virtual workspace root counts too.
        (nested / 'Cargo.toml').write_text('[workspace]\n[workspace.dependencies]\n'
                                           'ort = { version = "2.0.0-rc.12", features = ["cuda"] }\n')
        member = nested / 'm'
        member.mkdir()
        (member / 'Cargo.toml').write_text('[package]\nname = "host"\n[dependencies]\nort = { workspace = true }\n')
        with self.assertRaisesRegex(p.Refused, 'cuda'):
            p.check_tree(fixture.root, args('--ort-target', TARGET))
        # An explicit root (package.workspace, e.g. a sibling workspace) is refused, not followed.
        (member / 'Cargo.toml').write_text('[package]\nname = "host"\nworkspace = "../../sibling"\n')
        with self.assertRaisesRegex(p.Refused, 'package.workspace'):
            p.check_tree(fixture.root, args('--ort-target', TARGET))

    def test_manifests_outside_a_separately_locked_project_are_checked(self):
        fixture = self.fixture(ort=True)
        # A new member the stale lock does not list yet is still checked (fail-closed).
        member = fixture.root / 'src-tauri/new'
        member.mkdir()
        (member / 'Cargo.toml').write_text('[package]\nname = "new"\n[dependencies]\n'
                                           'x = { path = "../../../elsewhere" }\n')
        with self.assertRaisesRegex(p.Refused, 'outside the workspace'):
            p.check_tree(fixture.root, args('--ort-target', TARGET))
        # Cargo's legacy [project] table is refused rather than skipped.
        (member / 'Cargo.toml').write_text('[project]\nname = "new"\n[dependencies]\n'
                                           'ort-sys = { version = "2.0.0-rc.12", features = ["cuda"] }\n')
        with self.assertRaisesRegex(p.Refused, r'\[project\]'):
            p.check_tree(fixture.root, args('--ort-target', TARGET))
        # A nested Cargo.lock alone (no [workspace] root of its own) does not make it separate.
        (member / 'Cargo.toml').write_text('[package]\nname = "new"\n[dependencies]\n'
                                           'x = { path = "../../../elsewhere" }\n')
        (member / 'Cargo.lock').write_text('version = 4\n')
        with self.assertRaisesRegex(p.Refused, 'outside the workspace'):
            p.check_tree(fixture.root, args('--ort-target', TARGET))
        (member / 'Cargo.toml').write_text('[workspace]\n[package]\nname = "new"\n[dependencies]\n'
                                           'x = { path = "../../../elsewhere" }\n')
        p.check_tree(fixture.root, args('--ort-target', TARGET))  # its own workspace: skipped

    def test_member_excluded_from_an_ancestor_workspace_is_standalone(self):
        fixture = self.fixture()
        (fixture.root / 'Cargo.toml').write_text('[workspace]\nexclude = ["src-tauri"]\n')
        p.check_tree(fixture.root, args())
        (fixture.root / 'Cargo.toml').write_text('[workspace]\nmembers = ["src-tauri"]\n')
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[package]\nname = "app"\n')
        with self.assertRaisesRegex(p.Refused, 'workspace member'):
            p.check_tree(fixture.root, args())

    def test_refuses_npm_shrinkwrap_workspace_member_and_digest_conflicts(self):
        fixture = self.fixture()
        (fixture.root / 'npm-shrinkwrap.json').write_text('{}')
        with self.assertRaisesRegex(p.Refused, 'shrinkwrap'):
            p.check_tree(fixture.root, args())
        (fixture.root / 'npm-shrinkwrap.json').unlink()
        web = fixture.root / 'web'
        web.mkdir()
        for name in ('package.json', 'package-lock.json'):
            (web / name).write_text((fixture.root / name).read_text())
        fixture.write(package_json={'name': 'x', 'workspaces': ['web']})
        with self.assertRaisesRegex(p.Refused, 'workspace'):
            p.check_tree(fixture.root, p.parse_args(['check', '--archive', 'x', '--npm-dir', 'web']))
        fixture.write()
        other = dict(fixture.npm['node_modules/yocto-queue'], integrity=sri(b'other'))
        fixture.write(npm={**fixture.npm, 'node_modules/a/node_modules/yocto-queue': other})
        with self.assertRaisesRegex(p.Refused, 'two integrities'):
            p.check_tree(fixture.root, args())

    def test_npm_package_paths_and_script_size(self):
        fixture = self.fixture()
        fixture.write(npm={'../cache/x': fixture.npm['node_modules/yocto-queue']})
        with self.assertRaisesRegex(p.Refused, 'unexpected package path'):
            p.check_tree(fixture.root, args())
        # The build-account phase receives the script as one argument (Linux limit 128 KiB).
        self.assertLess(len(Path(p.__file__).read_bytes()), 120 * 1024)

    def test_refuses_path_dependency_outside_the_workspace(self):
        fixture = self.fixture()
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[workspace]\n[workspace.dependencies]\n'
                                                           'shared = { path = "crates/shared" }\n')
        p.check_tree(fixture.root, args())
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[workspace]\n[workspace.dependencies]\n'
                                                           'shared = { path = "../shared" }\n')
        with self.assertRaisesRegex(p.Refused, 'outside the workspace'):
            p.check_tree(fixture.root, args())
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[workspace]\n[patch.crates-io]\n'
                                                           'serde_json = { path = "../serde_json" }\n')
        with self.assertRaisesRegex(p.Refused, 'outside the workspace'):
            p.check_tree(fixture.root, args())

    def test_refuses_registry_package_without_checksum_or_odd_name(self):
        fixture = self.fixture()
        for extra in (f'name = "x"\nversion = "1.0.0"\nsource = "{CRATES}"\n',
                      f'name = "x/../y"\nversion = "1.0.0"\nsource = "{CRATES}"\nchecksum = "{"a" * 64}"\n',
                      f'name = "x"\nversion = "1.0"\nsource = "{CRATES}"\nchecksum = "{"a" * 64}"\n'):
            fixture.write(lock=fixture.lock + '[[package]]\n' + extra)
            with self.subTest(extra=extra), self.assertRaises(p.Refused):
                p.check_tree(fixture.root, args())

    def test_refuses_npm_outside_registry_or_without_sha512(self):
        fixture = self.fixture()
        good = 'https://registry.npmjs.org/a/-/a-1.0.0.tgz'
        for entry in ({'resolved': 'http://registry.npmjs.org/a/-/a-1.0.0.tgz', 'integrity': sri(b'')},
                      {'resolved': 'https://registry.npmjs.org.evil.example/a/-/a.tgz', 'integrity': sri(b'')},
                      {'resolved': 'https://100.64.1.2:8080/healthz', 'integrity': sri(b'')},
                      {'resolved': 'https://registry.npmjs.org/a/-/../../x.tgz', 'integrity': sri(b'')},
                      {'resolved': 'https://registry.npmjs.org/a/-/a.tgz?x=1', 'integrity': sri(b'')},
                      {'resolved': good, 'integrity': 'sha1-abc'},
                      {'resolved': good},
                      {'version': 'file:../x', 'link': True},
                      {'version': '1.0.0'}):
            with self.subTest(entry=entry), self.assertRaises(p.Refused):
                fixture.write(npm={'node_modules/a': entry})
                p.check_tree(fixture.root, args())

    def test_refuses_npm_workspaces_and_unpinned_toolchain(self):
        fixture = self.fixture()
        fixture.write(package_json={'name': 'x', 'workspaces': ['a']})
        with self.assertRaises(p.Refused):
            p.check_tree(fixture.root, args())
        fixture.write(toolchain='stable')
        with self.assertRaises(p.Refused):
            p.check_tree(fixture.root, args())

    def test_ort_needs_one_ort_sys(self):
        with self.assertRaises(p.Refused):
            p.check_tree(self.fixture().root, args('--ort-target', TARGET))
        _, plan = p.check_tree(self.fixture(ort=True).root, args('--ort-target', TARGET))
        self.assertEqual(plan['ort'], ('ort-sys', '2.0.0-rc.12'))


class Workspace(Tree):
    def test_uses_workspace_root_lock_not_a_decoy_next_to_the_member(self):
        fixture = self.fixture()
        (fixture.root / 'Cargo.toml').write_text('[workspace]\nmembers = ["src-tauri"]\n')
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[package]\nname = "app"\nversion = "0.1.0"\n')
        (fixture.root / 'Cargo.lock').write_text(
            fixture.lock + '[[package]]\nname = "x"\nversion = "1.0.0"\nsource = "git+http://100.64.0.10:8080/a/b#' + 'c' * 40 + '"\n')
        with self.assertRaises(p.Refused):
            p.check_tree(fixture.root, args())

    def test_member_without_root_lock_is_refused(self):
        fixture = self.fixture()
        (fixture.root / 'Cargo.toml').write_text('[workspace]\nmembers = ["src-tauri"]\n')
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[package]\nname = "app"\nversion = "0.1.0"\n')
        with self.assertRaises(p.Refused):
            p.check_tree(fixture.root, args())

    def test_member_manifest_is_refused_even_with_a_clean_root_lock(self):
        fixture = self.fixture()
        (fixture.root / 'Cargo.toml').write_text('[workspace]\nmembers = ["src-tauri"]\n')
        (fixture.root / 'Cargo.lock').write_text(fixture.lock)
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[package]\nname = "app"\nversion = "0.1.0"\n')
        with self.assertRaisesRegex(p.Refused, 'workspace member'):
            p.check_tree(fixture.root, args())

    def test_project_cargo_config_and_npmrc_are_refused(self):
        for path in ('.cargo/config.toml', 'src-tauri/.cargo/config', '.npmrc'):
            fixture = self.fixture()
            (fixture.root / path).parent.mkdir(parents=True, exist_ok=True)
            (fixture.root / path).write_text('registry=https://evil.example/\n')
            with self.subTest(path=path), self.assertRaises(p.Refused):
                p.check_tree(fixture.root, args())

    def test_package_workspace_key_is_refused(self):
        fixture = self.fixture()
        (fixture.root / 'src-tauri/Cargo.toml').write_text('[package]\nname = "a"\nversion = "0.1.0"\nworkspace = "../b"\n')
        with self.assertRaises(p.Refused):
            p.check_tree(fixture.root, args())


class Arguments(unittest.TestCase):
    def test_refuses_unsafe_paths_and_ids(self):
        for argv in (['check', '--archive', 'x', '--cargo-manifest', '../Cargo.toml'],
                     ['check', '--archive', 'x', '--cargo-manifest', '/etc/Cargo.toml'],
                     ['check', '--archive', 'x', '--cargo-manifest', 'src/Cargo.lock'],
                     ['check', '--archive', 'x', '--npm-dir', 'a/../..'],
                     ['check', '--archive', 'x'],
                     ['check', '--npm-dir', '.'],
                     ['check', '--archive', 'x', '--npm-dir', '.', '--ort-target', TARGET],
                     ['check', '--archive', 'x', '--npm-dir', '.', '--ort-target', 'x;rm'],
                     ['build-account', '--npm-dir', '.', '--repo-id', 'abc'],
                     ['apply', '--npm-dir', '.', '--repo-id', 'a' * 64, '--release', 'main']):
            with self.subTest(argv=argv), self.assertRaises(p.Refused):
                p.parse_args(argv)

    def test_apply_refuses_without_root(self):
        if os.geteuid() == 0:
            self.skipTest('runs as root')
        self.assertEqual(p.main(['apply', '--npm-dir', '.', '--repo-id', 'a' * 64, '--release', 'f' * 40]), 1)

    def test_curl_config_refuses_injection(self):
        for url in ('https://a/"\nurl = "http://x', 'http://static.crates.io/x', 'https://a/b c'):
            with self.subTest(url=url), self.assertRaises(p.Refused):
                p.curl_config([(url, 'x')])


class Snapshot(unittest.TestCase):
    def extract(self, entries):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        p.extract_snapshot(io.BytesIO(tar_bytes(entries)), Path(tmp.name))
        return Path(tmp.name)

    def test_extracts_regular_files(self):
        root = self.extract([('a', b'', tarfile.DIRTYPE), ('a/b.rs', b'hi', tarfile.REGTYPE)])
        self.assertEqual((root / 'a/b.rs').read_text(), 'hi')

    def test_refuses_links_traversal_and_protected_paths(self):
        for entries in ([('link', b'', tarfile.SYMTYPE)], [('../x', b'x', tarfile.REGTYPE)],
                        [('/abs', b'x', tarfile.REGTYPE)], [('.env', b'x', tarfile.REGTYPE)],
                        [('a/.ENV.local', b'x', tarfile.REGTYPE)], [('a/secrets/k', b'x', tarfile.REGTYPE)],
                        [('.git/config', b'x', tarfile.REGTYPE)], [('src-tauri/data/x', b'x', tarfile.REGTYPE)],
                        [('src-tauri/.npmrc', b'x', tarfile.REGTYPE)], [('.netrc', b'x', tarfile.REGTYPE)],
                        [('src-tauri/release.p12', b'x', tarfile.REGTYPE)], [('src-tauri/icon.png', b'x', tarfile.REGTYPE)]):
            with self.subTest(entries=entries), self.assertRaises(p.Refused):
                self.extract(entries)


class OnnxRuntime(unittest.TestCase):
    def test_find_dist_picks_none_row_and_checks_url(self):
        dist = (f'cu12\t{TARGET}\t{ORT_URL}\t{"1" * 64}\n'
                f'none\t{TARGET}\t{ORT_URL}\t{"2" * 64}\n')
        self.assertEqual(p.find_dist(dist, TARGET), (ORT_URL, '2' * 64))
        with self.assertRaises(p.Refused):
            p.find_dist(f'none\t{TARGET}\thttps://evil.example/x.tar.lzma2\t{"2" * 64}\n', TARGET)
        with self.assertRaises(p.Refused):
            p.find_dist(dist, 'aarch64-unknown-linux-gnu')

    def test_raw_lzma2_round_trip_truncation_and_unsafe_members(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        plain = tar_bytes([('lib', b'', tarfile.DIRTYPE), ('lib/libonnxruntime.a', b'x' * 5000, tarfile.REGTYPE)])
        (tmp / 'a.lzma2').write_bytes(lzma2(plain))
        p.decompress_lzma2(tmp / 'a.lzma2', tmp / 'a.tar')
        self.assertEqual((tmp / 'a.tar').read_bytes(), plain)
        (tmp / 'out').mkdir()
        self.assertEqual(p.extract_native(tmp / 'a.tar', tmp / 'out'), 1)
        data = lzma2(tar_bytes([('a', os.urandom(100000), tarfile.REGTYPE)]))
        (tmp / 'cut.lzma2').write_bytes(data[: len(data) // 2])
        with self.assertRaises(p.Refused):
            p.decompress_lzma2(tmp / 'cut.lzma2', tmp / 'cut.tar')
        for entries in ([('link', b'', tarfile.SYMTYPE)], [('../x', b'x', tarfile.REGTYPE)], [('/x', b'x', tarfile.REGTYPE)]):
            (tmp / 'bad.tar').write_bytes(tar_bytes(entries))
            with self.subTest(entries=entries), self.assertRaises(p.Refused):
                p.extract_native(tmp / 'bad.tar', Path(tempfile.mkdtemp(dir=tmp)))


class Config(unittest.TestCase):
    def test_cargo_config_replaces_sources_and_parses(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        _, plan = p.check_tree(Fixture(Path(tmp.name)).root, args())
        entries = [p.git_entry(git) for git in plan['gits'].values()]
        gits = {p.git_key(entry): entry for entry in entries}
        text = p.cargo_config(gits)
        data = tomllib.loads(text)
        self.assertEqual(data['source']['crates-io']['replace-with'], 'm5-local-registry')
        self.assertEqual(data['source']['m5-local-registry']['local-registry'], '/cache/local-registry')
        key = f'https://github.com/tauri-apps/global-hotkey?rev={REV}'
        self.assertEqual(list(gits), [key])
        name = 'm5-git-' + sha256(key.encode())[:16]
        upstream = data['source'][name + '-upstream']
        self.assertEqual((upstream['git'], upstream['rev']), ('https://github.com/tauri-apps/global-hotkey', REV))
        self.assertEqual(upstream['replace-with'], name)
        self.assertEqual(data['source'][name]['directory'], f'/cache/vendor-git/{REV}')
        self.assertNotIn('env', data)  # ONNX Runtime is never in the shared config
        with self.assertRaises(p.Refused):  # a state key that does not match its entry
            p.cargo_config({'https://github.com/a/b': entries[0]})


FAKE_PODMAN = r'''#!/usr/bin/env python3
import hashlib, json, os, shutil, subprocess, sys
argv = sys.argv[1:]
with open(os.environ['FAKE_LOG'], 'a') as log:
    log.write(json.dumps(argv) + '\n')
if argv[:2] == ['container', 'exists']:
    sys.exit(int(os.environ.get('FAKE_EXISTS', '1')))
if argv[:1] == ['ps']:
    if '--filter' in argv and os.environ.get('FAKE_PREWARM_PS'):
        print(os.environ['FAKE_PREWARM_PS'])
    sys.exit(0)
if argv[:1] == ['rm']:
    sys.exit(0)
mounts = {}
for i, a in enumerate(argv):
    if a == '--mount':
        parts = dict(x.split('=', 1) for x in argv[i + 1].split(',') if '=' in x)
        mounts[parts['dst']] = parts['src']
entry = argv[argv.index('--entrypoint') + 1:]
program, rest = entry[0], entry[2:]
if program == 'curl':
    lines = open(os.path.join(mounts['/dl'], 'urls.txt')).read().splitlines()
    for url_line, out_line in zip(lines[::2], lines[1::2]):
        url = url_line.split('"')[1]
        out = os.path.join(mounts['/dl'], out_line.split('"')[1][len('/dl/'):])
        src = os.path.join(os.environ['FAKE_FILES'], hashlib.sha256(url.encode()).hexdigest())
        if not os.path.exists(src):
            sys.exit(22)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        shutil.copyfile(src, out)
    sys.exit(0)
if program == 'python3':
    code = rest[rest.index('-c') + 1]
    code = code.replace("Path('/stage')", 'Path(' + repr(mounts['/stage']) + ')')
    code = code.replace("Path('/cache')", 'Path(' + repr(mounts['/cache']) + ')')
    sys.exit(subprocess.run([sys.executable, '-I', '-c', code]).returncode)
if program == 'cargo' and 'locate-project' in rest:
    print(os.environ.get('FAKE_WORKSPACE', '/src/src-tauri/Cargo.toml'))
    sys.exit(0)
cargo = program == 'cargo' or (program == 'sh' and 'cargo fetch' in ' '.join(rest))
sys.exit(int(os.environ.get('FAKE_EXIT', '0')) if cargo else 0)
'''


def reset_signals():
    for signum in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, signal.SIG_DFL)
    signal.signal(signal.SIGINT, signal.default_int_handler)


class BuildAccount(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(reset_signals)
        base = Path(tmp.name)
        self.home = base / 'home'
        self.repo = self.home / 'state/repos' / ('a' * 64)
        self.cache = self.repo / 'cache'
        for path in ('cargo', 'npm'):
            (self.cache / path).mkdir(parents=True)
        (self.home / 'state/locks').mkdir(parents=True)
        self.log = base / 'podman.log'
        self.files = base / 'upstream'
        self.files.mkdir()
        (base / 'project').mkdir()
        self.fixture = Fixture(base / 'project', ort=True)
        for url, data in self.fixture.files.items():
            (self.files / sha256(url.encode())).write_bytes(data)
        podman = base / 'podman'
        podman.write_text(FAKE_PODMAN.replace('#!/usr/bin/env python3', '#!' + sys.executable, 1))
        podman.chmod(0o755)
        patches = [mock.patch.object(p, 'HOME', self.home), mock.patch.object(p, 'PODMAN', str(podman)),
                   mock.patch.object(p, 'FORBID_ROOT', False), mock.patch.object(p, 'INSTALL_LOCK', False),
                   mock.patch.object(p, 'check_filesystem', lambda need_free=True: None), mock.patch.object(p, 'RESERVE', 0),
                   mock.patch.object(p, 'prewarm_launcher_alive', return_value=False),
                   mock.patch.dict(os.environ, {'FAKE_LOG': str(self.log), 'FAKE_FILES': str(self.files)})]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def run_account(self, *extra, ort=True):
        stdin = self.fixture.snapshot()
        flags = ('--ort-target', TARGET) if ort else ()
        with mock.patch.object(p.sys, 'stdin', mock.Mock(buffer=stdin)), \
                contextlib.redirect_stdout(io.StringIO()):
            p.build_account(args(*flags, *extra, mode='build-account'), 'img@sha256:' + 'c' * 64)

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines() if line.startswith('["run"')]

    def test_only_curl_is_networked_and_the_cache_is_filled(self):
        self.run_account()
        calls = self.calls()
        networked = [c for c in calls if '--network=none' not in c]
        self.assertEqual({c[c.index('--entrypoint') + 1] for c in networked}, {'curl'})
        for call in networked:
            joined = ' '.join(call)
            self.assertNotIn('dst=/cache', joined)
            for flag in ('--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pull=never',
                         '--userns=keep-id', '--proto =https', '--max-redirs 0', '--fail'):
                self.assertIn(flag, joined)
        registry = self.cache / 'local-registry'
        self.assertTrue((registry / 'serde_json-1.0.157.crate').is_file())
        index = (registry / 'index/se/rd/serde_json').read_text()
        self.assertIn('1.0.157', index)
        self.assertNotIn('1.0.149', index)  # only locked versions are kept
        vendored = self.cache / f'vendor-git/{REV}/global-hotkey'
        self.assertTrue((vendored / 'Cargo.toml').is_file())
        self.assertTrue((vendored / '.cargo-checksum.json').is_file())
        self.assertFalse((vendored / 'link').exists())
        config = tomllib.loads((self.cache / 'cargo/config.toml').read_text())
        self.assertNotIn('env', config)
        native = list((self.cache / 'native').glob(f'onnxruntime-ortsys-2.0.0-rc.12-none-*-{TARGET}'))
        self.assertEqual(len(native), 1)
        self.assertTrue((native[0] / 'lib/libonnxruntime.a').is_file())
        offline = [' '.join(c) for c in calls if '--network=none' in c]
        self.assertTrue(any('--entrypoint npm' in c and 'cache add /stage/npm/' in c for c in offline))
        proof = [c for c in offline if 'cargo fetch' in c]
        self.assertTrue(proof and 'CARGO_HOME=/proof-home' in proof[0] and '--workdir=/workspace' in proof[0]
                        and 'dst=/cache,ro' in proof[0] and 'dst=/cache,rw' not in proof[0]
                        and '--locked --offline' in proof[0])
        self.assertTrue(any('ci --offline' in c and 'npm_config_cache=/cache/npm' in c for c in offline))
        self.assertEqual(list(self.repo.glob('.prewarm-*')), [])

    def test_rerun_keeps_the_rollback_config_and_index_union(self):
        (self.cache / 'cargo/config.toml').write_text('# before prewarm\n')
        with self.assertRaisesRegex(p.Refused, '--replace-cargo-config'):
            self.run_account()
        self.assertFalse(any('curl' in c for c in self.calls()))
        self.run_account('--replace-cargo-config')
        first = (self.cache / 'cargo/config.toml').read_text()
        self.run_account()
        self.assertEqual((self.cache / 'cargo/config.toml').read_text(), first)
        self.assertEqual((self.cache / 'cargo/config.toml.prev').read_text(), '# before prewarm\n')

    def test_merge_never_writes_through_links_a_build_planted(self):
        victim = self.home / 'victim'
        victim.write_text('safe')
        (self.cache / 'cargo/config.toml').write_text('old')
        (self.cache / 'cargo/config.toml.prev').symlink_to(victim)
        with self.assertRaisesRegex(p.Refused, 'link'):
            self.run_account('--replace-cargo-config')
        (self.cache / 'cargo/config.toml.prev').unlink()
        (self.cache / 'local-registry').mkdir()
        (self.cache / 'local-registry/serde_json-1.0.157.crate').symlink_to(victim)
        self.run_account('--replace-cargo-config')
        self.assertEqual(victim.read_text(), 'safe')
        self.assertEqual((self.cache / 'cargo/config.toml.prev').read_text(), 'old')
        self.assertFalse((self.cache / 'local-registry/serde_json-1.0.157.crate').is_symlink())

    def test_tampered_download_is_refused_before_the_cache_changes(self):
        url = 'https://static.crates.io/crates/serde_json/serde_json-1.0.157.crate'
        (self.files / sha256(url.encode())).write_bytes(b'tampered')
        (self.cache / 'cargo/config.toml').write_text('keep')
        with self.assertRaisesRegex(p.Refused, 'checksum'):
            self.run_account('--replace-cargo-config')
        self.assertEqual((self.cache / 'cargo/config.toml').read_text(), 'keep')
        self.assertFalse((self.cache / 'local-registry').exists())
        self.assertEqual(list(self.repo.glob('.prewarm-*')), [])

    def test_npm_tarball_and_ort_archive_must_match(self):
        for url in (self.fixture.yocto, ORT_URL):
            with self.subTest(url=url):
                original = (self.files / sha256(url.encode())).read_bytes()
                (self.files / sha256(url.encode())).write_bytes(b'tampered')
                with self.assertRaises(p.Refused):
                    self.run_account()
                (self.files / sha256(url.encode())).write_bytes(original)

    def test_refuses_when_cargo_resolves_another_workspace(self):
        with mock.patch.dict(os.environ, {'FAKE_WORKSPACE': '/src/Cargo.toml'}), self.assertRaises(p.Refused):
            self.run_account()
        self.assertFalse(any('--network=none' not in c for c in self.calls()))

    def test_refuses_while_a_build_holds_a_slot(self):
        handle = os.open(self.home / 'state/locks/slot-1.lock', os.O_CREAT | os.O_RDWR)
        self.addCleanup(os.close, handle)
        fcntl.flock(handle, fcntl.LOCK_EX)
        with self.assertRaises(p.Refused):
            self.run_account()
        self.assertEqual(self.calls(), [])

    def test_failed_proof_leaves_the_live_config_untouched(self):
        (self.cache / 'cargo/config.toml').write_text('keep')
        with mock.patch.dict(os.environ, {'FAKE_EXIT': '101'}), self.assertRaisesRegex(p.Refused, 'proof'):
            self.run_account('--replace-cargo-config')
        self.assertEqual((self.cache / 'cargo/config.toml').read_text(), 'keep')
        self.assertFalse((self.repo / 'prewarm-state.json').exists())

    def test_second_revision_keeps_the_first_revisions_git_commit_and_ort(self):
        self.run_account()
        other = 'c' * 40
        url = f'https://codeload.github.com/tauri-apps/global-hotkey/tar.gz/{other}'
        (self.files / sha256(url.encode())).write_bytes(self.fixture.files[
            f'https://codeload.github.com/tauri-apps/global-hotkey/tar.gz/{REV}'])
        self.fixture.lock = self.fixture.lock.replace(REV, other)
        self.fixture.write()
        self.run_account(ort=False)
        config = tomllib.loads((self.cache / 'cargo/config.toml').read_text())
        dirs = sorted(v['directory'] for k, v in config['source'].items() if 'directory' in v)
        self.assertEqual(dirs, [f'/cache/vendor-git/{REV}', f'/cache/vendor-git/{other}'])
        self.assertTrue(list((self.cache / 'native').iterdir()))  # the first revision's ORT stays

    def test_managed_config_without_state_is_refused(self):
        self.run_account()
        (self.repo / 'prewarm-state.json').unlink()
        with self.assertRaisesRegex(p.Refused, 'no prewarm state'):
            self.run_account()

    def test_download_budget_is_enforced(self):
        with mock.patch.object(p, 'MAX_TOTAL_DOWNLOAD', 10), self.assertRaisesRegex(p.Refused, '3 GiB'):
            self.run_account()
        self.assertFalse((self.cache / 'local-registry').exists())

    def test_container_that_will_not_go_away_is_reported(self):
        marker = self.home / 'state/locks' / p.PREWARM_ACTIVE
        runner = p.Runner('img@sha256:' + 'c' * 64, marker_path=marker)
        runner.running = 'gille-prewarm-0123456789ab'
        marker.write_text(runner.running)
        with mock.patch.dict(os.environ, {'FAKE_EXISTS': '0'}), self.assertRaisesRegex(p.Refused, 'intervention'):
            runner.stop(seconds=2)
        self.assertTrue(marker.exists())
        runner.running = 'gille-prewarm-abcdef012345'
        marker.write_text(runner.running)
        runner.stop()
        self.assertIsNone(runner.running)
        self.assertFalse(marker.exists())

    def test_runner_writes_marker_before_launch_and_clears_after_stop(self):
        marker = self.home / 'state/locks' / p.PREWARM_ACTIVE
        runner = p.Runner('img@sha256:' + 'c' * 64, marker_path=marker)
        seen = []
        real_popen = p.subprocess.Popen
        def spy_popen(*a, **kw):
            argv = a[0] if a else kw.get('args', [])
            if len(argv) > 1 and argv[0] == p.PODMAN and argv[1] == 'run':
                seen.append(marker.read_text() if marker.exists() else None)
            return real_popen(*a, **kw)
        with mock.patch.object(p.subprocess, 'Popen', side_effect=spy_popen):
            runner.run('noop', network='none', mounts=[], env={}, workdir='/tmp', argv=['true'])
        self.assertEqual(len(seen), 1)
        self.assertRegex(seen[0], r'^gille-prewarm-[a-f0-9]{12}$')
        self.assertFalse(marker.exists())

    def test_refuses_when_stopped_prewarm_container_exists(self):
        with mock.patch.dict(os.environ, {'FAKE_PREWARM_PS': 'deadbeef1234'}), \
                self.assertRaisesRegex(p.Refused, 'prewarm container is still present'):
            self.run_account()
        self.assertEqual(self.calls(), [])

    def test_stop_keeps_marker_while_launcher_is_alive_and_build_account_checks_marker(self):
        marker = self.home / 'state/locks' / p.PREWARM_ACTIVE
        name = 'gille-prewarm-0123456789ab'
        marker.write_text(name)
        runner = p.Runner('img@sha256:' + 'c' * 64, marker_path=marker)
        runner.running = name
        with mock.patch.object(p, 'prewarm_launcher_alive', return_value=True):
            with self.assertRaisesRegex(p.Refused, 'intervention'):
                runner.stop(seconds=1)
            self.assertTrue(marker.exists())
            with self.assertRaisesRegex(p.Refused, 'launcher'):
                self.run_account()
        self.assertTrue(marker.exists())

    def test_stop_runs_rm_even_while_conmon_matches_name_and_clears_marker_after(self):
        marker = self.home / 'state/locks' / p.PREWARM_ACTIVE
        name = 'gille-prewarm-0123456789ab'
        marker.write_text(name)
        runner = p.Runner('img@sha256:' + 'c' * 64, marker_path=marker)
        runner.running = name
        # Simulate conmon carrying the container name until `podman rm --force` removes it.
        def alive(_name):
            return not any(line.startswith('["rm",') for line in (self.log.read_text().splitlines() if self.log.exists() else []))
        with mock.patch.object(p, 'prewarm_launcher_alive', side_effect=alive):
            runner.stop(seconds=5)
        self.assertIsNone(runner.running)
        self.assertFalse(marker.exists())

    def test_failed_activation_is_resolved_by_the_next_run(self):
        self.run_account()
        state = (self.repo / 'prewarm-state.json').read_text()
        live = (self.cache / 'cargo/config.toml').read_text()
        with mock.patch.object(p, 'ACTIVATE', 'import sys; sys.exit(3)'), self.assertRaises(p.Refused):
            self.run_account()
        self.assertTrue((self.repo / 'prewarm-state.pending.json').exists())
        self.assertEqual((self.repo / 'prewarm-state.json').read_text(), state)
        self.assertEqual((self.cache / 'cargo/config.toml').read_text(), live)
        self.run_account()
        self.assertFalse((self.repo / 'prewarm-state.pending.json').exists())

    def test_activation_that_happened_before_an_interruption_is_adopted(self):
        self.run_account()
        state = json.loads((self.repo / 'prewarm-state.json').read_text())
        (self.repo / 'prewarm-state.pending.json').write_text(json.dumps(state))
        state['config_sha256'] = 'f' * 64
        (self.repo / 'prewarm-state.json').write_text(json.dumps(state))
        self.run_account()
        self.assertFalse((self.repo / 'prewarm-state.pending.json').exists())

    def test_live_config_changed_since_last_prewarm_is_refused(self):
        self.run_account()
        with open(self.cache / 'cargo/config.toml', 'a') as handle:
            handle.write('[source.evil]\n')
        with self.assertRaisesRegex(p.Refused, 'changed since the last prewarm'):
            self.run_account()

    def test_activation_leaves_existing_registry_data_alone(self):
        planted = self.cache / 'cargo/registry/src/index.crates.io-x/serde_json-1.0.157'
        planted.mkdir(parents=True)
        (planted / '.cargo-ok').write_text('')
        self.run_account()
        self.assertTrue((planted / '.cargo-ok').exists())  # existing build data is left alone (Undo)

    def test_stop_reaps_the_podman_client(self):
        import subprocess
        runner = p.Runner('img@sha256:' + 'c' * 64)
        runner.child = subprocess.Popen(['sleep', '30'])
        child = runner.child
        runner.stop()
        self.assertIsNotNone(child.poll())

    def test_remove_tree_handles_read_only_directories(self):
        tmp = Path(tempfile.mkdtemp())
        (tmp / 'a/b').mkdir(parents=True)
        (tmp / 'a/b/f').write_text('x')
        (tmp / 'a/b').chmod(0o500)
        (tmp / 'a').chmod(0o500)
        p.remove_tree(tmp)
        self.assertFalse(tmp.exists())

    def test_interrupted_backup_step_does_not_block_the_next_run(self):
        (self.cache / 'cargo/config.toml').write_text('# before\n')
        (self.cache / 'cargo/config.toml.prev').write_text('# before\n')
        self.run_account('--replace-cargo-config')
        self.assertEqual((self.cache / 'cargo/config.toml.prev').read_text(), '# before\n')

    def test_published_packages_are_immutable_and_copy_leftovers_go(self):
        self.run_account()
        vendored = self.cache / f'vendor-git/{REV}/global-hotkey'
        leftover = self.cache / f'vendor-git/.{REV}.global-hotkey.prewarm-new'
        leftover.mkdir()
        (leftover / 'Cargo.toml').write_text('[package]\nname = "global-hotkey"\n')
        self.run_account()  # an identical published package is kept as it is
        self.assertFalse(leftover.exists())
        (vendored / 'marker').write_text('planted')  # never swapped, and never trusted when changed
        with self.assertRaisesRegex(p.Refused, 'add to the repository cache'):
            self.run_account()
        self.assertEqual((vendored / 'marker').read_text(), 'planted')

    def test_npm_proof_runs_on_a_capped_tmpfs(self):
        self.run_account()
        proof = [' '.join(c) for c in self.calls() if 'npm ci --offline' in ' '.join(c)]
        self.assertTrue(proof and '--tmpfs /work:rw,nosuid,nodev,size=3g' in proof[0] and 'dst=/src,ro' in proof[0])

    def test_cleanup_keeps_hidden_entries_it_did_not_create(self):
        keep = self.cache / 'native/.mine'
        keep.mkdir(parents=True)
        self.run_account()
        self.assertTrue(keep.exists())

    def test_first_prewarm_over_an_existing_crate_cache_needs_explicit_takeover(self):
        cached = self.cache / 'cargo/registry/cache/index.crates.io-x'
        cached.mkdir(parents=True)
        (cached / 'old-1.0.0.crate').write_bytes(b'x')
        with self.assertRaisesRegex(p.Refused, 'replace-cargo-config'):
            self.run_account()
        self.run_account('--replace-cargo-config')
        self.run_account()  # later runs are fine

    def test_cargo_proof_unpacks_on_a_capped_tmpfs(self):
        self.run_account()
        proof = [' '.join(c) for c in self.calls() if 'cargo fetch' in ' '.join(c)]
        self.assertTrue(proof and '--tmpfs /proof-home:rw,nosuid,nodev,size=6g' in proof[0]
                        and 'dst=/proof-config,ro' in proof[0])

    def test_merge_does_not_follow_a_linked_parent_directory(self):
        elsewhere = self.cache / 'npm/victim'
        elsewhere.mkdir(parents=True)
        (self.cache / 'local-registry').mkdir()
        (self.cache / 'local-registry/index').symlink_to(elsewhere, target_is_directory=True)
        self.run_account()
        self.assertEqual(list(elsewhere.iterdir()), [])
        self.assertFalse((self.cache / 'local-registry/index').is_symlink())

    def test_altered_onnx_runtime_copy_is_refused_not_reported(self):
        self.run_account()
        native = next((self.cache / 'native').iterdir())
        (native / 'lib/libonnxruntime.a').write_bytes(b'changed')
        with self.assertRaisesRegex(p.Refused, 'add to the repository cache'):
            self.run_account()

    def test_oversized_cache_config_is_refused(self):
        (self.cache / 'cargo/config.toml').write_text('#' * (2 << 20))
        with self.assertRaisesRegex(p.Refused, 'link or not a file'):
            self.run_account('--replace-cargo-config')

    def test_npm_only_run_with_nothing_to_download_skips_curl(self):
        self.fixture.npm = {}
        self.fixture.write()
        stdin = self.fixture.snapshot()
        with mock.patch.object(p.sys, 'stdin', mock.Mock(buffer=stdin)), contextlib.redirect_stdout(io.StringIO()):
            p.build_account(p.parse_args(['build-account', '--repo-id', 'a' * 64, '--npm-dir', '.']),
                            'img@sha256:' + 'c' * 64)
        self.assertFalse(any('curl' in c for c in self.calls()))

    def test_removes_stale_scratch_from_an_interrupted_run(self):
        (self.repo / '.prewarm-old').mkdir()
        self.run_account()
        self.assertFalse((self.repo / '.prewarm-old').exists())


if __name__ == '__main__':
    unittest.main()
