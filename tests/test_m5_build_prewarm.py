#!/usr/bin/env python3
"""Offline tests for the M5 build-cache prewarm (INFER-572). No network, root or Podman."""
import gzip
import hashlib
import importlib.util
import io
import json
import lzma
import os
from pathlib import Path
import tarfile
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    'prewarm', Path(__file__).resolve().parents[1] / 'scripts/m5-build-prewarm-host.py')
p = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(p)

CRATES = 'registry+https://github.com/rust-lang/crates.io-index'
SUM = 'a' * 64
GIT = ('git+https://github.com/tauri-apps/global-hotkey?rev=' + 'b' * 40 + '#' + 'b' * 40)


def tar_bytes(entries):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w', format=tarfile.USTAR_FORMAT) as archive:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name)
            info.type = kind
            if kind == tarfile.SYMTYPE:
                info.linkname = '/etc/passwd'
            elif kind == tarfile.REGTYPE:
                info.size = len(data)
            archive.addfile(info, io.BytesIO(data) if kind == tarfile.REGTYPE else None)
    return buffer.getvalue()


def cargo_lock(*extra):
    rows = ['version = 4', '', '[[package]]', 'name = "app"', 'version = "0.1.0"', '',
            '[[package]]', 'name = "serde_json"', 'version = "1.0.157"',
            f'source = "{CRATES}"', f'checksum = "{SUM}"', '',
            '[[package]]', 'name = "global-hotkey"', 'version = "0.8.0"', f'source = "{GIT}"', '']
    return '\n'.join(rows + list(extra)) + '\n'


def npm_lock(packages):
    return json.dumps({'name': 'x', 'lockfileVersion': 3, 'packages': {'': {'name': 'x'}, **packages}})


GOOD_NPM = {'node_modules/yocto-queue': {
    'version': '0.1.0', 'resolved': 'https://registry.npmjs.org/yocto-queue/-/yocto-queue-0.1.0.tgz',
    'integrity': 'sha512-abc'}}


class Tree(unittest.TestCase):
    def tree(self, lock=None, npm=None, package_json=None, toolchain='1.99.0'):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / 'src-tauri').mkdir()
        (root / 'src-tauri/Cargo.toml').write_text('[workspace]\n')
        (root / 'src-tauri/Cargo.lock').write_text(lock or cargo_lock())
        (root / 'rust-toolchain.toml').write_text(f'[toolchain]\nchannel = "{toolchain}"\n')
        (root / 'package.json').write_text(json.dumps(package_json or {'name': 'x'}))
        (root / 'package-lock.json').write_text(npm_lock(GOOD_NPM if npm is None else npm))
        return root

    def args(self, *extra):
        return p.parse_args(['check', '--cargo-manifest', 'src-tauri/Cargo.toml', '--npm-dir', '.', *extra])

    def test_accepts_crates_github_and_npm_registry(self):
        report, _ = p.check_tree(self.tree(), self.args())
        self.assertEqual(report['cargo'][0]['remote'], 2)
        self.assertEqual(report['npm'][0]['packages'], 1)
        self.assertEqual(report['toolchain'], '1.99.0')

    def test_refuses_foreign_or_unpinned_cargo_sources(self):
        for source in ('registry+https://evil.example/index', 'git+https://github.com/a/b?branch=main',
                       'git+ssh://git@github.com/a/b#' + 'c' * 40, 'path+file:///etc',
                       'git+https://100.76.72.59/a/b#' + 'c' * 40):
            lock = cargo_lock('[[package]]', 'name = "x"', 'version = "1.0.0"', f'source = "{source}"')
            with self.subTest(source=source), self.assertRaises(p.Refused):
                p.check_tree(self.tree(lock=lock), self.args())

    def test_refuses_registry_package_without_checksum(self):
        lock = cargo_lock('[[package]]', 'name = "x"', 'version = "1.0.0"', f'source = "{CRATES}"')
        with self.assertRaises(p.Refused):
            p.check_tree(self.tree(lock=lock), self.args())

    def test_refuses_npm_outside_registry_or_without_sha512(self):
        bad = [
            {'resolved': 'http://registry.npmjs.org/a.tgz', 'integrity': 'sha512-x'},
            {'resolved': 'https://registry.npmjs.org.evil.example/a.tgz', 'integrity': 'sha512-x'},
            {'resolved': 'https://100.76.72.59:8080/healthz', 'integrity': 'sha512-x'},
            {'resolved': 'https://registry.npmjs.org/a.tgz', 'integrity': 'sha1-x'},
            {'resolved': 'https://registry.npmjs.org/a.tgz'},
            {'version': 'file:../x', 'link': True},
            {'version': '1.0.0'},
        ]
        for entry in bad:
            with self.subTest(entry=entry), self.assertRaises(p.Refused):
                p.check_tree(self.tree(npm={'node_modules/a': entry}), self.args())

    def test_refuses_npm_workspaces(self):
        with self.assertRaises(p.Refused):
            p.check_tree(self.tree(package_json={'name': 'x', 'workspaces': ['a']}), self.args())

    def test_toolchain_must_be_pinned(self):
        with self.assertRaises(p.Refused):
            p.check_tree(self.tree(toolchain='stable'), self.args())

    def test_ort_needs_one_crates_io_ort_sys(self):
        with self.assertRaises(p.Refused):
            p.check_tree(self.tree(), self.args('--ort-target', 'x86_64-unknown-linux-gnu'))
        lock = cargo_lock('[[package]]', 'name = "ort-sys"', 'version = "2.0.0-rc.12"',
                          f'source = "{CRATES}"', f'checksum = "{SUM}"')
        report, _ = p.check_tree(self.tree(lock=lock), self.args('--ort-target', 'x86_64-unknown-linux-gnu'))
        self.assertEqual(report['ort_sys'], '2.0.0-rc.12')


class Arguments(unittest.TestCase):
    def test_refuses_unsafe_paths_and_ids(self):
        for argv in (['check', '--cargo-manifest', '../Cargo.toml'],
                     ['check', '--cargo-manifest', '/etc/Cargo.toml'],
                     ['check', '--cargo-manifest', 'src/Cargo.lock'],
                     ['check', '--npm-dir', 'a/../..'],
                     ['check'],
                     ['check', '--npm-dir', '.', '--ort-target', 'x86_64-unknown-linux-gnu'],
                     ['check', '--npm-dir', '.', '--ort-target', 'x;rm'],
                     ['build-account', '--npm-dir', '.', '--repo-id', 'abc'],
                     ['apply', '--npm-dir', '.', '--repo-id', 'a' * 64, '--release', 'main']):
            with self.subTest(argv=argv), self.assertRaises(p.Refused):
                p.parse_args(argv)

    def test_apply_must_come_first_and_needs_root(self):
        if os.geteuid() == 0:
            self.skipTest('runs as root')
        self.assertEqual(p.main(['apply', '--npm-dir', '.', '--repo-id', 'a' * 64, '--release', 'f' * 40]), 1)


class Snapshot(unittest.TestCase):
    def extract(self, entries):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        p.extract_snapshot(io.BytesIO(tar_bytes(entries)), Path(tmp.name))
        return Path(tmp.name)

    def test_extracts_regular_files(self):
        root = self.extract([('a', b'', tarfile.DIRTYPE), ('a/b.txt', b'hi', tarfile.REGTYPE)])
        self.assertEqual((root / 'a/b.txt').read_text(), 'hi')

    def test_refuses_links_traversal_and_secrets(self):
        for entries in ([('link', b'', tarfile.SYMTYPE)], [('../x', b'x', tarfile.REGTYPE)],
                        [('/abs', b'x', tarfile.REGTYPE)], [('.env', b'x', tarfile.REGTYPE)],
                        [('a/secrets/k', b'x', tarfile.REGTYPE)], [('.git/config', b'x', tarfile.REGTYPE)]):
            with self.subTest(entries=entries), self.assertRaises(p.Refused):
                self.extract(entries)


class OnnxRuntime(unittest.TestCase):
    URL = 'https://cdn.pyke.io/0/pyke:ort-rs/ms@1.24.2/x86_64-unknown-linux-gnu.tar.lzma2'

    def test_find_dist_picks_none_row_and_checks_url(self):
        dist = (f'cu12\tx86_64-unknown-linux-gnu\t{self.URL}\t{"1" * 64}\n'
                f'none\tx86_64-unknown-linux-gnu\t{self.URL}\t{"2" * 64}\n')
        self.assertEqual(p.find_dist(dist, 'x86_64-unknown-linux-gnu'), (self.URL, '2' * 64))
        with self.assertRaises(p.Refused):
            p.find_dist(f'none\tx86_64-unknown-linux-gnu\thttps://evil.example/x.tar.lzma2\t{"2" * 64}\n',
                        'x86_64-unknown-linux-gnu')
        with self.assertRaises(p.Refused):
            p.find_dist(dist, 'aarch64-unknown-linux-gnu')

    def test_reads_dist_from_crate(self):
        crate = gzip.compress(tar_bytes([('ort-sys-1.0.0/build/download/dist.txt', b'row', tarfile.REGTYPE)]))
        self.assertEqual(p.read_crate_file(crate, 'ort-sys-1.0.0/build/download/dist.txt'), 'row')

    def lzma2(self, data):
        return lzma.compress(data, format=lzma.FORMAT_RAW,
                             filters=[{'id': lzma.FILTER_LZMA2, 'dict_size': p.ORT_DICT}])

    def test_raw_lzma2_round_trip_and_extract(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__('shutil').rmtree(tmp))
        plain = tar_bytes([('lib', b'', tarfile.DIRTYPE), ('lib/libonnxruntime.a', b'x' * 5000, tarfile.REGTYPE)])
        (tmp / 'a.lzma2').write_bytes(self.lzma2(plain))
        p.decompress_lzma2(tmp / 'a.lzma2', tmp / 'a.tar')
        self.assertEqual((tmp / 'a.tar').read_bytes(), plain)
        (tmp / 'out').mkdir()
        self.assertEqual(p.extract_native(tmp / 'a.tar', tmp / 'out'), 1)
        self.assertEqual((tmp / 'out/lib/libonnxruntime.a').read_bytes(), b'x' * 5000)

    def test_truncated_stream_and_unsafe_members_refused(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__('shutil').rmtree(tmp))
        data = self.lzma2(tar_bytes([('a', b'x' * 100000, tarfile.REGTYPE)]))
        (tmp / 'cut.lzma2').write_bytes(data[: len(data) // 2])
        with self.assertRaises(p.Refused):
            p.decompress_lzma2(tmp / 'cut.lzma2', tmp / 'cut.tar')
        for entries in ([('link', b'', tarfile.SYMTYPE)], [('../x', b'x', tarfile.REGTYPE)],
                        [('/x', b'x', tarfile.REGTYPE)]):
            (tmp / 'bad.tar').write_bytes(tar_bytes(entries))
            out = Path(tempfile.mkdtemp(dir=tmp))
            with self.subTest(entries=entries), self.assertRaises(p.Refused):
                p.extract_native(tmp / 'bad.tar', out)


class CargoConfig(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / 'cargo'
        self.scratch = Path(tmp.name) / 'scratch'
        self.home.mkdir()
        self.scratch.mkdir()

    def test_parks_untrusted_config_during_fetch_and_writes_managed_one(self):
        (self.home / 'config.toml').write_text('[build]\nrustc-wrapper = "/cache/evil"\n')
        (self.home / 'config').write_text('[build]\nrustc-wrapper = "/cache/evil"\n')
        parked = p.park_cargo_config(self.home, self.scratch)
        self.assertFalse((self.home / 'config.toml').exists())
        self.assertFalse((self.home / 'config').exists())
        text = p.write_cargo_config(self.home, '/cache/native/onnxruntime-ortsys-2.0.0-rc.12-acc1cba79c33-x86_64-unknown-linux-gnu', parked)
        self.assertEqual((self.home / 'config.toml').read_text(), text)
        self.assertNotIn('rustc-wrapper', text)
        self.assertIn('ORT_LIB_LOCATION = "/cache/native/', text)
        self.assertFalse((self.home / 'config').exists())
        self.assertTrue((self.home / 'config.toml.prev').exists())

    def test_without_ort_restores_previous_config(self):
        (self.home / 'config.toml').write_text('[env]\nORT_LIB_LOCATION = "/cache/native/old"\n')
        parked = p.park_cargo_config(self.home, self.scratch)
        p.write_cargo_config(self.home, None, parked)
        self.assertIn('/cache/native/old', (self.home / 'config.toml').read_text())

    def test_refuses_linked_config_and_odd_location(self):
        (self.home / 'config.toml').symlink_to('/etc/passwd')
        with self.assertRaises(p.Refused):
            p.park_cargo_config(self.home, self.scratch)
        with self.assertRaises(p.Refused):
            p.write_cargo_config(self.home, '/cache/native/x"\n[build]', {})


class Containers(unittest.TestCase):
    def test_online_and_offline_container_contract(self):
        args = p.parse_args(['check', '--cargo-manifest', 'src-tauri/Cargo.toml'])
        image = 'localhost/gille-build@sha256:' + 'c' * 64
        online = list(p.cargo_steps(image, Path('/c'), Path('/s'), args, '1.99.0', offline=False))
        offline = list(p.cargo_steps(image, Path('/c'), Path('/s'), args, '1.99.0', offline=True))
        for command, _ in online + offline:
            joined = ' '.join(command)
            for flag in ('--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                         '--pull=never', '--userns=keep-id', 'dst=/src,ro', 'RUSTUP_TOOLCHAIN=1.99.0',
                         'RUSTUP_AUTO_INSTALL=0', '--workdir=/tmp', 'npm_config_ignore_scripts=true'):
                self.assertIn(flag, joined)
            self.assertNotIn('--network=host', joined)
            self.assertNotIn('--privileged', joined)
            self.assertNotIn('RUSTC_WRAPPER', joined)
            self.assertEqual(command[command.index('--entrypoint') + 1:][:3], ['cargo', image, 'fetch'])
        self.assertNotIn('--network=none', ' '.join(online[0][0]))
        self.assertIn('--network=none', ' '.join(offline[0][0]))
        self.assertIn('--offline', offline[0][0])
        self.assertIn('CARGO_NET_OFFLINE=true', ' '.join(offline[0][0]))

    def test_npm_runs_from_lock_copies_without_scripts(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        source, scratch = Path(tmp.name) / 's', Path(tmp.name) / 'w'
        source.mkdir()
        scratch.mkdir()
        (source / 'package.json').write_text('{}')
        (source / 'package-lock.json').write_text('{}')
        (source / '.npmrc').write_text('registry=https://evil.example/\n')
        args = p.parse_args(['check', '--npm-dir', '.'])
        (command, _), = p.npm_steps('i@sha256:' + 'c' * 64, Path('/c'), source, scratch, args, offline=False)
        work = scratch / 'npm-0-online'
        self.assertEqual(sorted(x.name for x in work.iterdir()), ['package-lock.json', 'package.json'])
        self.assertIn('--ignore-scripts', command)
        self.assertIn('npm_config_userconfig=/dev/null', ' '.join(command))
        self.assertIn('npm_config_registry=https://registry.npmjs.org/', ' '.join(command))


if __name__ == '__main__':
    unittest.main()
