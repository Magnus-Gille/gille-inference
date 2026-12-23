#!/usr/bin/env python3
"""INFER-571 read-only fixtures: offline checks, no SSH, containers, root or live services."""
import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


w = load('worker', 'scripts/m5-build-worker.py')
imp = load('fixture_import', 'scripts/import-m5-build-fixture.py')

FILES = {'a.wav': b'audio', 'model.onnx': b'weights'}
MANIFEST = {'demo-v1': {name: hashlib.sha256(body).hexdigest() for name, body in FILES.items()}}


def header(**changes):
    value = dict(version=1, repo_id='a'*64, worktree_id='b'*64, command=['cargo', 'test'],
                 pull=[], archive_bytes=10240)
    value.update(changes)
    return value


def bundle(directory, files=FILES):
    directory.mkdir(parents=True, exist_ok=True)
    for name, body in files.items():
        (directory / name).write_bytes(body)
    return directory


class Fixtures(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(w, 'FIXTURES', MANIFEST)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.root = self.base / 'fixtures'
        self.uid, self.gid = os.getuid(), os.getgid()
        # The host's real free space is not under test here (see the headroom test).
        for name, value in (('MIN_RESERVE_BYTES', 0), ('RESERVE_FRACTION', 0)):
            reserve = mock.patch.object(imp, name, value)
            reserve.start()
            self.addCleanup(reserve.stop)

    def entries(self):
        return sorted(p.name for p in self.root.iterdir() if p.name != '.import.lock')

    def imported(self):
        return imp.import_fixture(w, 'demo-v1', str(bundle(self.base / 'src')), self.root, self.uid, self.gid)

    def test_pinned_manifest_matches_the_ticket(self):
        self.assertEqual(w.FIXTURES, MANIFEST)  # patched in this class; the real one is checked below

    def test_header_accepts_only_known_distinct_fixtures(self):
        self.assertEqual(w.validate_request(header(fixtures=['demo-v1']))['fixtures'], ['demo-v1'])
        w.validate_request(header())  # old clients send no key
        for bad in [[], ['other'], ['demo-v1', 'demo-v1'], 'demo-v1', [1], ['../x'], ['demo-v1'] * 5]:
            with self.subTest(bad=bad), self.assertRaises(w.BuildError):
                w.validate_request(header(fixtures=bad))
        with self.assertRaises(w.BuildError) as unknown:
            w.validate_request(header(fixtures=['other-v1']))
        self.assertEqual(unknown.exception.diagnostic_code, 'build_fixture_unknown')

    def test_container_mounts_each_fixture_read_only_and_nothing_without_one(self):
        config = dict(image='x@sha256:' + 'a'*64, podman='/usr/bin/podman')
        plain = w.container_command(config, self.base, 'n', header())
        self.assertFalse(any('/fixtures/' in arg for arg in plain))
        command = w.container_command(config, self.base, 'n', header(fixtures=['demo-v1']))
        mount = command[command.index('type=bind,src=' + str(w.FIXTURE_ROOT / 'demo-v1')
                                      + ',dst=/fixtures/demo-v1,ro=true') - 1]
        self.assertEqual(mount, '--mount')
        self.assertLess(command.index('--mount'), command.index('--entrypoint'))

    def test_import_then_verify(self):
        digests = self.imported()
        self.assertEqual(digests, MANIFEST['demo-v1'])
        self.assertEqual((self.root / 'demo-v1').stat().st_mode & 0o777, 0o755)
        for name in FILES:
            self.assertEqual((self.root / 'demo-v1' / name).stat().st_mode & 0o777, 0o644)
        self.assertEqual(w.verify_fixture('demo-v1', root=self.root, owner=self.uid), MANIFEST['demo-v1'])
        self.assertEqual(self.entries(), ['demo-v1'])  # no staging left

    def test_import_refuses_mismatch_missing_link_and_existing_without_installing(self):
        cases = {
            'mismatch': {**FILES, 'a.wav': b'other'},
            'missing': {'a.wav': FILES['a.wav']},
        }
        for label, files in cases.items():
            with self.subTest(label=label):
                source = bundle(self.base / label, files)
                with self.assertRaises(imp.ImportRefused):
                    imp.import_fixture(w, 'demo-v1', str(source), self.root, self.uid, self.gid)
                self.assertEqual(self.entries(), [])
        linked = bundle(self.base / 'linked', {'model.onnx': FILES['model.onnx']})
        (self.base / 'outside.wav').write_bytes(FILES['a.wav'])
        (linked / 'a.wav').symlink_to(self.base / 'outside.wav')
        with self.assertRaises(imp.ImportRefused):
            imp.import_fixture(w, 'demo-v1', str(linked), self.root, self.uid, self.gid)
        self.assertEqual(self.entries(), [])
        with self.assertRaises(imp.ImportRefused):
            imp.import_fixture(w, 'unknown', str(linked), self.root, self.uid, self.gid)
        self.imported()
        with self.assertRaisesRegex(imp.ImportRefused, 'already imported'):
            self.imported()

    def test_import_removes_a_fixture_that_fails_the_worker_check(self):
        seen = []
        def check(fixture_id, **kw):
            seen.append(kw.get('directory_name'))
            self.assertFalse((self.root / fixture_id).exists())  # not yet published
            raise w.BuildError('bad')
        with mock.patch.object(w, 'verify_fixture', side_effect=check):
            with self.assertRaises(imp.ImportRefused):
                self.imported()
        self.assertTrue(seen[0].startswith('.import-'))
        self.assertEqual(self.entries(), [])

    def test_import_refuses_without_disk_headroom_before_writing(self):
        fake_usage = mock.Mock(total=1000, used=900, free=100)
        with mock.patch.object(imp.shutil, 'disk_usage', return_value=fake_usage), \
             mock.patch.object(imp, 'MIN_RESERVE_BYTES', 200):
            with self.assertRaisesRegex(imp.ImportRefused, 'reserve'):
                self.imported()
        self.assertEqual(self.entries(), [])

    def test_import_removes_stale_staging_from_an_interrupted_run(self):
        self.root.mkdir(mode=0o755)
        self.root.chmod(0o755)
        stale = self.root / '.import-old'
        stale.mkdir()
        (stale / 'a.wav').write_bytes(b'partial')
        self.imported()
        self.assertEqual(self.entries(), ['demo-v1'])

    def test_overlapping_imports_refuse_and_leave_live_staging_alone(self):
        self.root.mkdir(mode=0o755)
        self.root.chmod(0o755)
        live = self.root / '.import-live'
        live.mkdir()
        held = os.open(self.root / '.import.lock', os.O_CREAT | os.O_RDWR, 0o600)
        try:
            imp.fcntl.flock(held, imp.fcntl.LOCK_EX)
            with self.assertRaisesRegex(imp.ImportRefused, 'another fixture import'):
                self.imported()
            self.assertTrue(live.exists())
        finally:
            os.close(held)

    def test_copy_never_writes_beyond_the_approved_size(self):
        source = bundle(self.base / 'grow')
        with mock.patch.object(imp, 'check_headroom', return_value={'a.wav': 2, 'model.onnx': 7}):
            with self.assertRaisesRegex(imp.ImportRefused, 'size limit'):
                imp.import_fixture(w, 'demo-v1', str(source), self.root, self.uid, self.gid)
        self.assertEqual(self.entries(), [])

    def test_first_import_creates_the_root_with_its_final_mode_under_a_strict_umask(self):
        previous = os.umask(0o077)
        try:
            self.imported()
        finally:
            os.umask(previous)
        self.assertEqual(self.root.stat().st_mode & 0o777, 0o755)

    def test_import_refuses_a_loose_root(self):
        self.root.mkdir(mode=0o777)
        self.root.chmod(0o777)
        with self.assertRaises(imp.ImportRefused):
            self.imported()

    def test_worker_refuses_tampered_extra_writable_linked_or_foreign_fixtures(self):
        self.imported()
        fixture = self.root / 'demo-v1'
        self.assertEqual(w.verify_fixture('demo-v1', root=self.root, owner=self.uid), MANIFEST['demo-v1'])
        with self.assertRaises(w.BuildError):
            w.verify_fixture('demo-v1', root=self.root, owner=self.uid + 1)  # not owned by root
        with self.assertRaises(w.BuildError):
            w.verify_fixture('missing-v1', root=self.root, owner=self.uid)
        fixture.chmod(0o770)
        with self.assertRaises(w.BuildError):
            w.verify_fixture('demo-v1', root=self.root, owner=self.uid)
        fixture.chmod(0o750)
        (fixture / 'a.wav').chmod(0o660)
        with self.assertRaises(w.BuildError):
            w.verify_fixture('demo-v1', root=self.root, owner=self.uid)
        (fixture / 'a.wav').chmod(0o640)
        os.link(fixture / 'a.wav', self.base / 'hard')
        with self.assertRaises(w.BuildError):
            w.verify_fixture('demo-v1', root=self.root, owner=self.uid)
        (self.base / 'hard').unlink()
        (fixture / 'extra').write_bytes(b'x')
        with self.assertRaises(w.BuildError):
            w.verify_fixture('demo-v1', root=self.root, owner=self.uid)
        (fixture / 'extra').unlink()
        (fixture / 'a.wav').chmod(0o600)
        (fixture / 'a.wav').write_bytes(b'tampered')
        (fixture / 'a.wav').chmod(0o640)
        with self.assertRaisesRegex(w.BuildError, 'pinned'):
            w.verify_fixture('demo-v1', root=self.root, owner=self.uid)

    def test_launcher_inherits_the_fixture_lock_until_it_exits(self):
        import subprocess, sys
        with w.fixture_lock(self.base, ['demo-v1']) as fd:
            child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], pass_fds=(fd,))
        try:
            # The worker released its copy; the launcher still holds the lock.
            with self.assertRaisesRegex(w.BuildError, 'fixture job'):
                with w.fixture_lock(self.base, ['demo-v1']):
                    pass
        finally:
            child.kill()
            child.wait()
        with w.fixture_lock(self.base, ['demo-v1']):
            pass

    def test_one_fixture_job_at_a_time_and_none_for_plain_builds(self):
        with w.fixture_lock(self.base, ['demo-v1']):
            with self.assertRaisesRegex(w.BuildError, 'fixture job'):
                with w.fixture_lock(self.base, ['demo-v1']):
                    pass
            with w.fixture_lock(self.base, []):
                pass

    def stub_podman(self, exists_code=1):
        runtime = self.base / 'podman'
        runtime.write_text(
            '#!/bin/sh\n'
            'if [ "$1" = "container" ] && [ "$2" = "exists" ]; then exit ' + str(exists_code) + '; fi\n'
            'if [ "$1" = "ps" ]; then exit 0; fi\n'
            'exit 2\n'
        )
        runtime.chmod(0o700)
        return dict(podman=str(runtime))

    def test_execute_verifies_and_reports_before_the_container(self):
        order = []
        request = header(fixtures=['demo-v1'], archive_bytes=10240)
        with mock.patch.object(w, 'ROOT', self.base / 'home'), \
             mock.patch.object(w, 'prewarm_launcher_alive', return_value=False), \
             mock.patch.object(w, 'verify_fixture', side_effect=lambda f: order.append('verify') or MANIFEST[f]), \
             mock.patch.object(w, 'run_container', side_effect=lambda *a, **k: order.append('run') or 0), \
             mock.patch.object(w, 'extract_snapshot'), \
             mock.patch.object(w, 'emit', side_effect=lambda kind, **kw: order.append((kind, kw.get('id')))):
            self.assertEqual(w.execute(request, None, self.stub_podman()), 0)
        self.assertEqual(order, ['verify', ('fixture', 'demo-v1'), 'run'])
        order.clear()
        with mock.patch.object(w, 'ROOT', self.base / 'home'), \
             mock.patch.object(w, 'prewarm_launcher_alive', return_value=False), \
             mock.patch.object(w, 'verify_fixture', side_effect=w.BuildError('Fixture missing or unsafe.')), \
             mock.patch.object(w, 'run_container', side_effect=lambda *a, **k: order.append('run') or 0), \
             mock.patch.object(w, 'extract_snapshot'):
            with self.assertRaises(w.BuildError):
                w.execute(request, None, self.stub_podman())
        self.assertEqual(order, [])


class FixtureResidue(unittest.TestCase):
    """A fixture container whose removal is unconfirmed blocks the next fixture job."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.locks = Path(self.tmp.name)
        if not Path('/proc/self/cmdline').exists():  # the worker runs on Linux only
            patcher = mock.patch.object(w, 'launcher_alive', return_value=False)
            patcher.start()
            self.addCleanup(patcher.stop)
        # Isolate from concurrent m5-build-prewarm tests sharing the CI runner UID.
        patcher2 = mock.patch.object(w, 'prewarm_launcher_alive', return_value=False)
        patcher2.start()
        self.addCleanup(patcher2.stop)

    def podman(self, exists_code):
        runtime = self.locks / 'podman'
        runtime.write_text(
            '#!/bin/sh\n'
            'if [ "$1" = "ps" ]; then exit 0; fi\n'
            'exit ' + str(exists_code) + '\n'
        )
        runtime.chmod(0o700)
        return dict(podman=str(runtime))

    def test_no_marker_passes_and_gone_container_clears_it(self):
        w.check_fixture_residue(self.podman(0), self.locks)
        marker = self.locks / w.FIXTURE_ACTIVE
        marker.write_text('m5-build-' + 'a'*32 + ' ' + 'b'*64)
        # While a launcher still names the container, its absence is not proof.
        with mock.patch.object(w, 'launcher_alive', return_value=True):
            with self.assertRaisesRegex(w.BuildError, 'not yet confirmed'):
                w.check_fixture_residue(self.podman(1), self.locks)
        w.check_fixture_residue(self.podman(1), self.locks)
        self.assertFalse(marker.exists())

    def test_live_unknown_or_unsafe_marker_refuses_as_busy(self):
        good = 'm5-build-' + 'a'*32 + ' ' + 'b'*64
        for code, name in [(0, good), (125, good), (1, '../x'), (1, 'm5-build-' + 'a'*32)]:
            (self.locks / w.FIXTURE_ACTIVE).write_text(name)
            with self.subTest(code=code, name=name), self.assertRaises(w.BuildError) as raised:
                w.check_fixture_residue(self.podman(code), self.locks)
            self.assertEqual(raised.exception.diagnostic_code, 'build_fixture_busy')
            self.assertTrue((self.locks / w.FIXTURE_ACTIVE).exists())

    def test_execute_keeps_the_marker_when_removal_is_unconfirmed(self):
        base = Path(self.tmp.name)
        request = header(fixtures=['sou40-v1'])
        with mock.patch.object(w, 'ROOT', base / 'home'), \
             mock.patch.object(w, 'verify_fixture', return_value={}), mock.patch.object(w, 'emit'), \
             mock.patch.object(w, 'extract_snapshot'), \
             mock.patch.object(w, 'run_container', side_effect=w.BuildError('Build container cleanup failed')):
            with self.assertRaises(w.BuildError):
                w.execute(request, None, self.podman(1))
        marker = base / 'home' / 'state' / 'locks' / w.FIXTURE_ACTIVE
        self.assertRegex(marker.read_text(), '^m5-build-[a-f0-9]{32} ' + request['worktree_id'] + '$')
        # A plain build of the same worktree is refused while that container may live; another
        # worktree's plain build is not, and neither clears the marker.
        with mock.patch.object(w, 'launcher_alive', return_value=False):
            with self.assertRaisesRegex(w.BuildError, 'not yet confirmed'):
                w.check_fixture_residue(self.podman(0), marker.parent, request['worktree_id'])
            w.check_fixture_residue(self.podman(0), marker.parent, 'f'*64)
            w.check_fixture_residue(self.podman(1), marker.parent, request['worktree_id'])
        self.assertTrue(marker.exists())
        with mock.patch.object(w, 'ROOT', base / 'home'), \
             mock.patch.object(w, 'verify_fixture', return_value={}), mock.patch.object(w, 'emit'), \
             mock.patch.object(w, 'extract_snapshot'), mock.patch.object(w, 'run_container', return_value=0):
            with self.assertRaisesRegex(w.BuildError, 'not yet confirmed'):
                w.execute(request, None, self.podman(0))
            self.assertEqual(w.execute(request, None, self.podman(1)), 0)
        self.assertFalse(marker.exists())
        self.assertFalse((marker.parent / (w.FIXTURE_ACTIVE + '.new')).exists())

    @unittest.skipUnless(Path('/proc/self/cmdline').exists(), 'needs Linux /proc')
    def test_launcher_detection_finds_a_live_process_naming_the_container(self):
        import subprocess, sys
        name = 'm5-build-' + 'c'*32
        self.assertFalse(w.launcher_alive(name))
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)', name])
        try:
            self.assertTrue(w.launcher_alive(name))
        finally:
            child.kill()
            child.wait()
        self.assertFalse(w.launcher_alive(name))

    def test_plain_build_waits_while_an_inherited_fixture_lock_is_held(self):
        (self.locks / w.FIXTURE_ACTIVE).write_text('m5-build-' + 'a'*32 + ' ' + 'b'*64)
        with mock.patch.object(w, 'launcher_alive', return_value=False):
            with w.fixture_lock(self.locks, ['x']):
                with self.assertRaisesRegex(w.BuildError, 'not yet confirmed'):
                    w.check_fixture_residue(self.podman(1), self.locks, 'b'*64)
            w.check_fixture_residue(self.podman(1), self.locks, 'b'*64)
        self.assertFalse(w.fixture_lock_held(self.locks))

    def test_scheduled_cleanup_reconciles_a_marker_whose_container_is_gone(self):
        state = self.locks / 'state'
        tree = state / 'repos' / ('a'*64) / 'worktrees' / ('b'*64)
        (tree / 'target').mkdir(parents=True)
        (tree / '.last-used').write_text('')
        os.utime(tree / '.last-used', (0, 0))
        (state / 'locks').mkdir()
        marker = state / 'locks' / w.FIXTURE_ACTIVE
        marker.write_text('m5-build-' + 'a'*32 + ' ' + 'b'*64)
        w.cleanup_stale(state, config=self.podman(0))  # container still exists: kept
        self.assertTrue(tree.exists() and marker.exists())
        w.cleanup_stale(state, config=self.podman(1))  # proven gone: reclaimed
        self.assertFalse(tree.exists() or marker.exists())

    def test_stale_cleanup_skips_a_worktree_named_by_a_fixture_marker(self):
        state = self.locks / 'state'
        trees = state / 'repos' / ('a'*64) / 'worktrees'
        for tree_id in ('b'*64, 'c'*64):
            (trees / tree_id / 'target').mkdir(parents=True)
            stamp = trees / tree_id / '.last-used'
            stamp.write_text('')
            os.utime(stamp, (0, 0))
        (state / 'locks').mkdir()
        (state / 'locks' / w.FIXTURE_ACTIVE).write_text('m5-build-' + 'a'*32 + ' ' + 'b'*64)
        w.cleanup_stale(state)
        self.assertTrue((trees / ('b'*64)).exists())
        self.assertFalse((trees / ('c'*64)).exists())

    def test_a_probe_timeout_is_busy_and_does_not_abort_cleanup(self):
        (self.locks / w.FIXTURE_ACTIVE).write_text('m5-build-' + 'a'*32 + ' ' + 'b'*64)
        import subprocess
        with mock.patch.object(w, 'launcher_alive', return_value=False), \
             mock.patch.object(w.subprocess, 'run', side_effect=subprocess.TimeoutExpired('podman', 10)):
            with self.assertRaises(w.BuildError) as raised:
                w.check_fixture_residue({'podman': '/bin/false'}, self.locks)
            self.assertEqual(raised.exception.diagnostic_code, 'build_fixture_busy')
            w.reconcile_fixture_marker({'podman': '/bin/false'}, self.locks)  # swallowed
        self.assertTrue((self.locks / w.FIXTURE_ACTIVE).exists())

    def test_worker_reports_allowlisted_diagnostic_codes(self):
        events = []
        with mock.patch.object(w, 'emit', side_effect=lambda kind, **kw: events.append((kind, kw))), \
             mock.patch.object(w.os, 'open', side_effect=w.BuildError('Another fixture job is running; retry after it finishes.', 'build_fixture_busy')):
            self.assertEqual(w.main(), 125)
        self.assertEqual(events[-1][1].get('diagnostic_code'), 'build_fixture_busy')


class RealManifest(unittest.TestCase):
    def test_sou40_is_pinned_exactly(self):
        sou40 = w.FIXTURES['sou40-v1']
        self.assertEqual(sou40['SoU40.mp3'], '2cba7817151c53038413bfd8eb502374720685b6d2f0deb3a0c0ab93b0c5ace6')
        self.assertEqual(len(sou40), 7)
        for fixture, files in w.FIXTURES.items():
            self.assertRegex(fixture, '^[a-z0-9][a-z0-9-]{0,63}$')
            for name, digest in files.items():
                self.assertRegex(name, '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
                self.assertRegex(digest, '^[a-f0-9]{64}$')


if __name__ == '__main__':
    unittest.main()
