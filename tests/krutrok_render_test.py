"""Unprivileged tests for the krutrok render runner (INFER-560). No systemd, root, GitHub or M5."""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import time
import unittest

MODULE = Path(__file__).resolve().parents[1] / 'deploy/krutrok-render/krutrok_render.py'
spec = importlib.util.spec_from_file_location('krutrok_render', MODULE)
kr = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = kr
spec.loader.exec_module(kr)

SHA = 'a' * 40
GIB = 1024 ** 3


def job(**over):
    j = {'version': 1, 'id': 'scene-01', 'commit': SHA, 'tool': 'blender',
         'args': ['scenes/a.blend', '-o', '{out}/frame_####', '-f', '1'], 'timeout_minutes': 5}
    j.update(over)
    return json.dumps(j).encode()


def make_tar(path, entries, top='krutrok-abc'):
    with tarfile.open(path, 'w:gz') as tf:
        for name, kind, data in entries:
            ti = tarfile.TarInfo(f'{top}/{name}' if top else name)
            if kind == 'file':
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))
            elif kind == 'dir':
                ti.type = tarfile.DIRTYPE
                tf.addfile(ti)
            elif kind == 'symlink':
                ti.type, ti.linkname = tarfile.SYMTYPE, data
                tf.addfile(ti)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.spool = self.root / 'spool'
        for d in ('queue', 'out', 'state'):
            (self.spool / d).mkdir(parents=True)
        (self.spool / 'queue' / kr.LOCK_NAME).touch()
        self.meminfo = self.root / 'meminfo'
        self.set_mem(100 * GIB)
        self.tool = self.root / 'tool.sh'
        self.cfg = {'repo': 'Magnus-Gille/krutrok', 'queue_branch': 'render-queue',
                    'tools': {'blender': str(self.tool)},
                    'limits': dict(kr.DEFAULT_LIMITS, spool_reserve_bytes=1, max_output_bytes=1024 * 1024,
                                   max_workspace_bytes=4 * 1024 * 1024, max_source_bytes=1024 * 1024,
                                   max_extracted_bytes=1024 * 1024)}

    def tearDown(self):
        self.tmp.cleanup()

    def set_mem(self, avail):
        self.meminfo.write_text(f'MemTotal: {128 * GIB // 1024} kB\nMemAvailable: {avail // 1024} kB\n')

    def write_tool(self, body):
        self.tool.write_text('#!/bin/sh\n' + body)
        self.tool.chmod(0o755)

    def queue_job(self, jid='scene-01', **over):
        jq = self.spool / 'queue' / jid
        (jq / 'src' / 'scenes').mkdir(parents=True)
        (jq / 'src' / 'scenes' / 'a.blend').write_bytes(b'blend')
        (jq / 'job.json').write_bytes(job(id=jid, **over))
        return jq


class ValidateTests(Base):
    def test_accepts_valid_job(self):
        self.assertEqual(kr.validate_job(job(), self.cfg, 'scene-01')['tool'], 'blender')

    def test_rejects(self):
        cases = [
            job(extra=1),
            job(commit='abc'),
            job(commit='A' * 40),
            job(tool='godot'),
            job(version=True),
            job(timeout_minutes=241),
            job(timeout_minutes=1.5),
            job(args=['a\0b']),
            job(args=[''] ),
            job(args=['x'] * 65),
            job(id='../etc'),
            job(id='Scene'),
            b'\xff',
            b'[]',
            b' ' * (16 * 1024 + 1),
        ]
        for raw in cases:
            with self.subTest(raw=raw[:60]):
                with self.assertRaises(kr.Reject):
                    kr.validate_job(raw, self.cfg)

    def test_id_must_match_file_name(self):
        with self.assertRaises(kr.Reject):
            kr.validate_job(job(), self.cfg, 'other-01')

    def test_config_rejects_unknown_tool_and_relative_path(self):
        p = self.root / 'cfg.json'
        for tools in ({'bash': '/bin/bash'}, {'blender': 'blender'}):
            p.write_text(json.dumps({'version': 1, 'repo': 'a/b', 'queue_branch': 'q', 'tools': tools}))
            with self.subTest(tools=tools), self.assertRaises(SystemExit):
                kr.load_config(str(p), require_root_owned=False)

    def test_config_must_be_root_owned(self):
        if os.geteuid() == 0:
            self.skipTest('running as root')
        p = self.root / 'cfg.json'
        p.write_text(json.dumps({'version': 1, 'repo': 'a/b', 'queue_branch': 'q', 'tools': {'blender': '/x'}}))
        with self.assertRaises(SystemExit):
            kr.load_config(str(p))


class ExtractTests(Base):
    def test_strips_top_dir_and_drops_links(self):
        t = self.root / 'a.tar.gz'
        make_tar(t, [('', 'dir', None), ('scenes', 'dir', None), ('scenes/a.blend', 'file', b'x'),
                     ('creds', 'symlink', '/home/krutrok/.config/gh/hosts.yml')])
        dest = self.root / 'dest'
        dest.mkdir()
        kr.safe_extract(str(t), str(dest), self.cfg['limits'])
        self.assertEqual((dest / 'scenes' / 'a.blend').read_bytes(), b'x')
        self.assertFalse(os.path.lexists(dest / 'creds'))

    def test_rejects_traversal_and_second_root(self):
        for entries in ([('../evil', 'file', b'x')], [('ok', 'file', b'x')]):
            t = self.root / 'b.tar.gz'
            if entries[0][0] == 'ok':
                with tarfile.open(t, 'w:gz') as tf:
                    for n in ('top/ok', 'other/x'):
                        ti = tarfile.TarInfo(n); ti.size = 1; tf.addfile(ti, io.BytesIO(b'x'))
            else:
                make_tar(t, entries)
            dest = self.root / f'dest{len(entries[0][0])}'
            dest.mkdir()
            with self.assertRaises(kr.Reject):
                kr.safe_extract(str(t), str(dest), self.cfg['limits'])

    def test_skipped_members_count_toward_member_limit(self):
        t = self.root / 'links.tar.gz'
        make_tar(t, [(f'l{i}', 'symlink', 'x') for i in range(10)])
        dest = self.root / 'dl'
        dest.mkdir()
        with self.assertRaises(kr.Reject):
            kr.safe_extract(str(t), str(dest), dict(self.cfg['limits'], max_extracted_members=5))

    def test_rejects_oversize(self):
        t = self.root / 'c.tar.gz'
        make_tar(t, [('big', 'file', b'x' * 2048)])
        dest = self.root / 'd'
        dest.mkdir()
        with self.assertRaises(kr.Reject):
            kr.safe_extract(str(t), str(dest), dict(self.cfg['limits'], max_extracted_bytes=1024))


class RunTests(Base):
    def run_once(self, **kw):
        return kr.run(self.cfg, spool=str(self.spool), meminfo=str(self.meminfo), poll_seconds=0.05, **kw)

    def status(self, jid='scene-01'):
        return json.loads((self.spool / 'out' / jid / 'status.json').read_text())

    def test_success_with_clean_env_and_out_substitution(self):
        self.write_tool('env | sort > "$KRUTROK_OUT/env.txt"\necho "$@" > "$KRUTROK_OUT/args.txt"\n')
        self.queue_job()
        os.environ['SECRET_FOR_TEST'] = 'leak'
        try:
            self.assertEqual(self.run_once(), 'succeeded')
        finally:
            del os.environ['SECRET_FOR_TEST']
        res = self.spool / 'out' / 'scene-01' / 'result'
        env = dict(l.split('=', 1) for l in (res / 'env.txt').read_text().splitlines())
        self.assertNotIn('SECRET_FOR_TEST', env)
        self.assertLessEqual(set(env) - {'PWD', 'SHLVL', '_', 'OLDPWD'},
                             {'PATH', 'HOME', 'LANG', 'TMPDIR', 'KRUTROK_JOB_ID', 'KRUTROK_OUT'})
        self.assertEqual((res / 'args.txt').read_text().split()[0], '--background')
        self.assertIn(f'{res}/frame_####', (res / 'args.txt').read_text())
        self.assertFalse((self.spool / 'out' / 'scene-01' / 'work').exists())
        self.assertEqual(self.status()['status'], 'succeeded')
        self.assertEqual(self.run_once(), 'waiting-for-publish')  # one job's files at a time

    def test_nonzero_exit_fails(self):
        self.write_tool('exit 3\n')
        self.queue_job()
        self.assertEqual(self.run_once(), 'failed')
        self.assertIn('status 3', self.status()['reason'])

    def test_timeout_kills_process_group(self):
        self.write_tool('sleep 30 & sleep 30\n')
        self.queue_job()
        t = [0.0]

        def clock():
            t[0] += 20.0
            return t[0]
        start = time.time()
        self.assertEqual(self.run_once(now=clock), 'failed')
        self.assertLess(time.time() - start, 15)
        self.assertEqual(self.status()['reason'], 'timeout')

    def test_memory_admission_defers_without_side_effects(self):
        self.write_tool('exit 0\n')
        self.queue_job()
        self.set_mem(20 * GIB)
        self.assertEqual(self.run_once(), 'deferred')
        self.assertFalse((self.spool / 'out' / 'scene-01').exists())

    def test_memory_floor_kills_running_job(self):
        self.write_tool(f'printf "MemAvailable: 1024 kB\\n" > {self.meminfo}\nsleep 30\n')
        self.queue_job()
        self.assertEqual(self.run_once(), 'failed')
        self.assertEqual(self.status()['reason'], 'host memory reserve reached')

    def test_output_limit(self):
        self.write_tool('head -c 2000000 /dev/zero > "$KRUTROK_OUT/big"\n')
        self.queue_job()
        self.assertEqual(self.run_once(), 'failed')
        self.assertEqual(self.status()['reason'], 'output size limit reached')

    def test_interrupted_run_is_marked_failed(self):
        self.queue_job()
        (self.spool / 'out' / 'scene-01' / 'work').mkdir(parents=True)
        self.assertEqual(self.run_once(), 'waiting-for-publish')
        self.assertIn('interrupted', self.status()['reason'])

    def test_no_second_job_while_output_is_unpublished(self):
        self.write_tool('echo x > "$KRUTROK_OUT/a"\n')
        self.queue_job('scene-01')
        self.queue_job('scene-02')
        self.assertEqual(self.run_once(), 'succeeded')
        self.assertEqual(self.run_once(), 'waiting-for-publish')
        self.assertFalse((self.spool / 'out' / 'scene-02').exists())
        (self.spool / 'queue' / 'scene-01' / 'PUBLISHED').write_text('published')
        self.assertEqual(self.run_once(), 'succeeded')
        self.assertFalse((self.spool / 'out' / 'scene-01').exists())

    def test_workspace_limit_counts_intermediates(self):
        self.write_tool('head -c 5000000 /dev/zero > big.tmp\nsleep 30\n')
        self.queue_job()
        self.assertEqual(self.run_once(), 'failed')
        self.assertEqual(self.status()['reason'], 'workspace size limit reached')

    def test_result_modes_are_normalized_for_publishing(self):
        self.write_tool('echo x > "$KRUTROK_OUT/a"\nchmod 000 "$KRUTROK_OUT/a"\nmkdir "$KRUTROK_OUT/d"\nchmod 000 "$KRUTROK_OUT/d"\n')
        self.queue_job()
        self.assertEqual(self.run_once(), 'succeeded')
        res = self.spool / 'out' / 'scene-01' / 'result'
        self.assertEqual((res / 'a').stat().st_mode & 0o777, 0o640)
        self.assertEqual((res / 'd').stat().st_mode & 0o777, 0o750)

    def test_run_waits_while_sync_holds_the_lock(self):
        import fcntl
        self.write_tool('exit 0\n')
        self.queue_job()
        fd = os.open(self.spool / 'queue' / kr.LOCK_NAME, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            self.assertEqual(self.run_once(), 'busy')
        finally:
            os.close(fd)
        self.assertEqual(self.run_once(), 'succeeded')

    def test_job_cannot_leave_output_for_another_id(self):
        self.write_tool('mkdir -p ../../scene-02/result && echo forged > ../../scene-02/result/f '
                        '&& echo \'{"status":"succeeded","reason":""}\' > ../../scene-02/status.json\n')
        self.queue_job('scene-01')
        self.queue_job('scene-02')
        self.assertEqual(self.run_once(), 'succeeded')
        self.assertFalse((self.spool / 'out' / 'scene-02').exists())

    def test_interrupted_run_keeps_no_result(self):
        self.queue_job('scene-01')
        self.queue_job('scene-02')
        a, b = self.spool / 'out' / 'scene-01', self.spool / 'out' / 'scene-02'
        (a / 'result').mkdir(parents=True)
        (b / 'result').mkdir(parents=True)
        (b / 'result' / 'forged').write_text('x')
        (b / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        self.assertEqual(self.run_once(), 'waiting-for-publish')
        for jid, d in (('scene-01', a), ('scene-02', b)):
            self.assertFalse((d / 'result').exists())
            self.assertIn('interrupted', self.status(jid)['reason'])

    def test_reap_kills_other_processes_in_the_cgroup(self):
        import subprocess
        p = subprocess.Popen(['sleep', '30'], start_new_session=True)
        procs = self.root / 'cgroup.procs'

        # Simulate cgroup.procs: the stray first, then empty once it is gone.
        procs.write_text(f'{os.getpid()}\n{p.pid}\n')
        orig_kill = os.kill

        def kill(pid, sig):
            orig_kill(pid, sig)
            procs.write_text(f'{os.getpid()}\n')
        os.kill = kill
        try:
            kr._reap_cgroup(str(procs))
        finally:
            os.kill = orig_kill
        self.assertEqual(p.wait(timeout=5), -9)

    def test_spool_job_is_revalidated(self):
        jq = self.queue_job()
        (jq / 'job.json').write_bytes(job(tool='godot'))
        with self.assertRaises(kr.Reject):
            self.run_once()


class SelfcheckTests(unittest.TestCase):
    def test_refuses_outside_sandbox(self):
        # This container has IP sockets and no unit IP filter, so both commands must refuse.
        cfg = {'limits': dict(kr.DEFAULT_LIMITS)}
        for cmd in ('run', 'sync'):
            with self.subTest(cmd=cmd), self.assertRaises(SystemExit):
                kr.selfcheck(cmd, cfg)

    def test_run_checks_cgroup_memory_ceiling(self):
        with tempfile.TemporaryDirectory() as d:
            cg = Path(d) / 'system.slice' / kr.RUN_UNIT
            cg.mkdir(parents=True)
            (cg / 'memory.max').write_text('max\n')
            (cg / 'memory.swap.max').write_text('0\n')
            pc = Path(d) / 'cgroup'
            pc.write_text(f'0::/system.slice/{kr.RUN_UNIT}\n')
            with self.assertRaises(SystemExit) as e:
                kr.selfcheck('run', {'limits': dict(kr.DEFAULT_LIMITS)}, proc_cgroup=str(pc), cgroup_root=d)
            self.assertIn('memory.max max exceeds', str(e.exception))
            self.assertNotIn('not running in', str(e.exception))


class FakeGitHub:
    def __init__(self, jobs, tar_entries):
        self.jobs, self.tar_entries, self.published = jobs, tar_entries, []

    def list_jobs(self, branch):
        return sorted(self.jobs)

    def job_file(self, branch, jid):
        return self.jobs[jid]

    def tarball(self, commit, dest, max_bytes):
        make_tar(dest, self.tar_entries)

    def publish(self, jid, commit, notes, files):
        self.published.append({'id': jid, 'commit': commit, 'notes': notes,
                               'files': {os.path.basename(f): Path(f).read_bytes() for f in files}})


class SyncTests(Base):
    def test_end_to_end_accept_run_publish_cleanup(self):
        gh = FakeGitHub({'scene-01': job(), 'bad-01': job(id='bad-01', tool='godot'), 'x': b'{}'},
                        [('scenes/a.blend', 'file', b'blend')])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertTrue((self.spool / 'queue' / 'scene-01' / 'src' / 'scenes' / 'a.blend').exists())
        self.assertEqual([p['id'] for p in gh.published], ['bad-01'])
        self.assertIn('rejected', gh.published[0]['notes'])
        self.write_tool('echo frame > "$KRUTROK_OUT/f1.png"\n')
        kr.run(self.cfg, spool=str(self.spool), meminfo=str(self.meminfo), poll_seconds=0.05)
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        pub = gh.published[-1]
        self.assertEqual((pub['id'], pub['commit']), ('scene-01', SHA))
        with tarfile.open(fileobj=io.BytesIO(pub['files']['result.tar.gz'])) as tf:
            self.assertEqual(tf.extractfile('result/f1.png').read(), b'frame\n')
        self.assertTrue((self.spool / 'queue' / 'scene-01' / 'PUBLISHED').exists())
        n = len(gh.published)
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertEqual(len(gh.published), n)  # not republished, not refetched
        kr.run(self.cfg, spool=str(self.spool), meminfo=str(self.meminfo))
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertFalse((self.spool / 'out' / 'scene-01').exists())
        self.assertFalse((self.spool / 'queue' / 'scene-01').exists())
        self.assertEqual(len(gh.published), n)

    def test_publish_never_follows_links_out_of_job_output(self):
        secret = self.root / 'hosts.yml'
        secret.write_text('oauth_token: SECRET')
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        (jo / 'result' / 'sub').mkdir(parents=True)
        (jo / 'result' / 'ok.png').write_bytes(b'png')
        os.symlink(secret, jo / 'log.txt')
        os.symlink(secret, jo / 'result' / 'token')
        os.symlink(self.root, jo / 'result' / 'sub' / 'home')
        (jo / 'status.json').write_text(json.dumps(
            {'status': 'succeeded', 'reason': 'ok', 'commit': '--repo=evil/repo'}))
        gh = FakeGitHub({}, [])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        pub = gh.published[0]
        self.assertEqual(pub['commit'], SHA)
        self.assertNotIn('log.txt', pub['files'])
        blob = b''.join(pub['files'].values())
        self.assertNotIn(b'SECRET', blob)
        with tarfile.open(fileobj=io.BytesIO(pub['files']['result.tar.gz'])) as tf:
            names = tf.getnames()
            self.assertIn('result/ok.png', names)
            self.assertFalse(any('token' in n or 'home' in n for n in names))
            self.assertNotIn(b'SECRET', b''.join(tf.extractfile(m).read() for m in tf if m.isreg()))

    def test_result_dir_symlink_is_not_followed(self):
        secret_dir = self.root / 'secrets'
        secret_dir.mkdir()
        (secret_dir / 'hosts.yml').write_text('SECRET')
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        jo.mkdir()
        os.symlink(secret_dir, jo / 'result')
        (jo / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        gh = FakeGitHub({}, [])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertNotIn('result.tar.gz', gh.published[0]['files'])

    def test_malformed_status_is_published_as_failed(self):
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        jo.mkdir()
        (jo / 'status.json').write_text('not json')
        gh = FakeGitHub({}, [])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertIn('status: failed', gh.published[0]['notes'])

    def test_deeply_nested_json_is_rejected_without_blocking(self):
        deep = b'[' * 5000 + b']' * 5000
        gh = FakeGitHub({'aaa-01': deep, 'bbb-01': job(id='bbb-01')}, [('a', 'file', b'x')])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertTrue((self.spool / 'queue' / 'bbb-01' / 'job.json').exists())
        self.assertEqual([p['id'] for p in gh.published], ['aaa-01'])

    def test_admission_reserves_room_to_run(self):
        self.cfg['limits']['max_workspace_bytes'] = 1 << 60
        gh = FakeGitHub({'scene-01': job()}, [('a', 'file', b'x')])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertFalse((self.spool / 'queue' / 'scene-01').exists())
        self.assertFalse((self.spool / 'state' / 'seen' / 'scene-01').exists())  # retried later

    def test_staging_failure_keeps_output(self):
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        (jo / 'result').mkdir(parents=True)
        (jo / 'result' / 'r').write_text('x')
        (jo / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        orig = kr._bundle_result

        def boom(*a, **k):
            raise OSError(28, 'No space left on device')
        kr._bundle_result = boom
        try:
            gh = FakeGitHub({}, [])
            kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        finally:
            kr._bundle_result = orig
        self.assertEqual(gh.published, [])
        self.assertFalse((self.spool / 'queue' / 'scene-01' / 'PUBLISHED').exists())
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertIn('result.tar.gz', gh.published[0]['files'])

    def test_retry_reuses_staged_bytes(self):
        class FailOnce(FakeGitHub):
            n = 0

            def publish(self, jid, commit, notes, files):
                FailOnce.n += 1
                super().publish(jid, commit, notes, files)
                if FailOnce.n == 1:
                    raise kr.Transient('upload failed')
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        (jo / 'result').mkdir(parents=True)
        (jo / 'result' / 'r').write_text('x')
        (jo / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        gh = FailOnce({}, [])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        time.sleep(1.1)  # a rebuilt gzip stream would differ in its timestamps
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertEqual(gh.published[0]['files'], gh.published[1]['files'])
        self.assertTrue((self.spool / 'queue' / 'scene-01' / 'PUBLISHED').exists())

    def test_asset_matching_uses_digest_then_size(self):
        rel = {'assets': [{'name': 'a', 'digest': 'sha256:00', 'size': 1, 'state': 'uploaded'},
                          {'name': 'b', 'size': 5, 'state': 'uploaded'},
                          {'name': 'c', 'digest': 'sha256:11', 'size': 1, 'state': 'starter'}]}
        self.assertTrue(kr._asset_matches(rel, 'a', '00', 999))
        self.assertFalse(kr._asset_matches(rel, 'a', 'ff', 1))
        self.assertTrue(kr._asset_matches(rel, 'b', 'xx', 5))
        self.assertFalse(kr._asset_matches(rel, 'c', '11', 1))
        self.assertTrue(kr._runner_asset('result.tar.gz.part003'))
        self.assertFalse(kr._runner_asset('notes.txt'))

    def test_malformed_tool_does_not_block_later_jobs(self):
        gh = FakeGitHub({'aaa-01': job(id='aaa-01', tool=['blender']), 'bbb-01': job(id='bbb-01')},
                        [('a', 'file', b'x')])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertTrue((self.spool / 'queue' / 'bbb-01' / 'job.json').exists())
        self.assertEqual([p['id'] for p in gh.published], ['aaa-01'])

    def test_transient_tarball_failure_is_retried_not_rejected(self):
        class Flaky(FakeGitHub):
            fail = True

            def tarball(self, commit, dest, max_bytes):
                if Flaky.fail:
                    Flaky.fail = False
                    raise kr.Transient('503')
                super().tarball(commit, dest, max_bytes)
        gh = Flaky({'scene-01': job()}, [('a', 'file', b'x')])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertEqual(gh.published, [])
        self.assertFalse((self.spool / 'state' / 'seen' / 'scene-01').exists())
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertTrue((self.spool / 'queue' / 'scene-01' / 'job.json').exists())

    def test_nothing_published_while_run_unit_is_active(self):
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        jo.mkdir()
        (jo / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        gh = FakeGitHub({}, [])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: True)
        self.assertEqual(gh.published, [])

    def test_directory_named_like_a_record_does_not_stop_publishing(self):
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        (jo / 'log.txt').mkdir(parents=True)
        (jo / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        gh = FakeGitHub({}, [])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertNotIn('log.txt', gh.published[0]['files'])

    def test_large_result_is_split_into_assets(self):
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        (jo / 'result').mkdir(parents=True)
        (jo / 'result' / 'r.bin').write_bytes(os.urandom(300 * 1024))
        (jo / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        self.cfg['limits']['asset_part_bytes'] = 100 * 1024
        gh = FakeGitHub({}, [])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        parts = sorted(n for n in gh.published[0]['files'] if n.startswith('result.tar.gz.part'))
        self.assertGreaterEqual(len(parts), 3)
        blob = b''.join(gh.published[0]['files'][n] for n in parts)
        with tarfile.open(fileobj=io.BytesIO(blob)) as tf:
            self.assertEqual(len(tf.extractfile('result/r.bin').read()), 300 * 1024)

    def test_interrupted_publication_cleanup_resumes(self):
        jq = self.queue_job()
        (jq / 'PUBLISHED').write_text('published')  # crash after the marker, before deleting
        kr.cleanup(str(self.spool / 'queue'), str(self.spool / 'out'))
        self.assertFalse(jq.exists())

    def test_conflicting_release_is_not_retried_forever(self):
        class Conflicting(FakeGitHub):
            def publish(self, jid, commit, notes, files):
                raise kr.Conflict('tag exists for a different commit')
        self.queue_job()
        jo = self.spool / 'out' / 'scene-01'
        jo.mkdir()
        (jo / 'status.json').write_text('{"status": "succeeded", "reason": ""}')
        kr.sync(self.cfg, spool=str(self.spool), gh=Conflicting({}, []), run_active=lambda: False)
        self.assertEqual((self.spool / 'queue' / 'scene-01' / 'PUBLISHED').read_text().strip(), 'conflict')

    def test_transient_error_retries_same_id(self):
        class Flaky(FakeGitHub):
            calls = 0

            def job_file(self, branch, jid):
                Flaky.calls += 1
                if Flaky.calls == 1:
                    raise kr.Transient('network')
                return super().job_file(branch, jid)
        gh = Flaky({'scene-01': job()}, [('a', 'file', b'x')])
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertFalse((self.spool / 'queue' / 'scene-01').exists())
        kr.sync(self.cfg, spool=str(self.spool), gh=gh, run_active=lambda: False)
        self.assertTrue((self.spool / 'queue' / 'scene-01' / 'job.json').exists())


if __name__ == '__main__':
    unittest.main()
