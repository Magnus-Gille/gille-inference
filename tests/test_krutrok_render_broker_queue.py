import base64
import hashlib
import http.client
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
import socket
import tempfile
import threading
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy" / "krutrok-render"))

from render_broker import RenderServer, ROOT
from render_broker_queue import BUNDLE, MAGIC, Queue, QueueError, sync_directory, unpack_bundle

JOB = "12345678-4321-4000-8000-0123456789ab"
OTHER = "12345678-4321-4000-8000-0123456789ac"
SPEC = {"commit": "main", "steps": [{"argv": ["godot", "--headless"]}]}


class QueueTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.state, self.incoming, self.jobs = (root / name for name in ("ledger", "incoming", "jobs"))
        for path in (self.state, self.incoming, self.jobs):
            path.mkdir(mode=0o700)
        self.verified = root / "verified"
        self.verified.touch()
        self.options = dict(spec_max=256 * 1024, patch_max=64, max_queue=2, keep_hours=48, disk_reserve_kb=0)
        self.queue = self.reopen()
        self.bundle = self.incoming / f"{JOB}.json"

    def reopen(self):
        return Queue(self.state, self.incoming, self.jobs, self.verified, **self.options)

    def body(self, job=JOB, spec=SPEC, patch_bytes=b"test patch"):
        data = json.dumps(spec).encode("utf-8")
        return job.encode("ascii") + BUNDLE.pack(MAGIC, len(data), len(patch_bytes)) + data + patch_bytes

    def start_http(self):
        path = str(self.state.parent / "broker.sock")
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(path)
        listener.listen()
        with patch.object(socket, "socket", side_effect=AssertionError("attempted to create another listener")):
            server = RenderServer(listener, self.queue, 1000, 1000)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        class LocalConnection(http.client.HTTPConnection):
            def connect(self):
                self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self.sock.settimeout(self.timeout)
                self.sock.connect(path)

        def request(method, suffix, data=None):
            client = LocalConnection("localhost", timeout=2)
            try:
                headers = {"Content-Type": "application/octet-stream"} if data is not None else {}
                client.request(method, ROOT + suffix, body=data, headers=headers)
                response = client.getresponse()
                return response.status, response.getheaders(), response.read()
            finally:
                client.close()

        return request

    def test_socket_exposes_only_owned_committed_outputs(self):
        request = self.start_http()
        status, _, receipt = request("POST", "", self.body())
        self.assertEqual((status, json.loads(receipt)), (202, {"id": JOB}))
        self.assertEqual(request("POST", "", self.body())[0], 200)
        self.assertEqual(json.loads(request("GET", f"/{JOB}")[2])["state"], "queued")
        self.assertEqual(request("GET", f"/{JOB}/log")[2], b"")
        self.assertEqual(request("POST", f"/{JOB}/cancel")[0], 200)
        self.assertTrue((self.incoming / f"{JOB}.cancel").is_file())
        self.assertEqual(request("GET", f"/{JOB}/result")[0], 404)

        job = self.jobs / JOB
        job.mkdir()
        (self.jobs / OTHER).mkdir()
        data = b"renderer output"
        (job / "status.json").write_text(json.dumps({"id": JOB, "state": "done", "result_bytes": len(data)}))
        (job / "result.tar").write_bytes(data)
        (job / "log").write_text("job log")
        digest = hashlib.sha256(data)
        (job / "result.sha256").write_text(digest.hexdigest() + "\n")
        self.bundle.unlink()

        status, headers, body = request("GET", f"/{JOB}/result")
        self.assertEqual((status, body), (200, data))
        encoded = base64.b64encode(digest.digest()).decode("ascii")
        self.assertEqual(dict(headers)["Content-Digest"], f"sha-256=:{encoded}:")
        self.assertEqual(request("GET", f"/{JOB}/log")[2], b"job log")
        self.assertEqual(request("GET", f"/{OTHER}")[0], 404)
        self.assertEqual(request("GET", f"/{JOB}?x=1")[0], 404)

    def test_atomically_publishes_spec_and_optional_patch(self):
        self.assertEqual(self.queue.submit(self.body()), (JOB, True))
        self.assertEqual(list(self.incoming.iterdir()), [self.bundle])
        spec, patch_file = (self.jobs / name for name in ("spec", "patch"))
        unpack_bundle(self.bundle, spec, patch_file, 256 * 1024, 64)
        self.assertEqual(json.loads(spec.read_bytes()), SPEC)
        self.assertEqual(patch_file.read_bytes(), b"test patch")

    def test_crash_before_queue_publication_can_be_retried(self):
        with patch.object(self.queue, "_publish", side_effect=OSError("test interruption")):
            with self.assertRaises(OSError):
                self.queue.submit(self.body())
        self.assertFalse(self.bundle.exists())
        self.assertTrue((self.state / JOB / "pending").exists())
        self.assertEqual(self.reopen().submit(self.body()), (JOB, False))
        self.assertTrue(self.bundle.is_file())

    def test_replay_after_dispatch_does_not_create_new_job(self):
        self.queue.submit(self.body())
        self.bundle.unlink()  # The runner can consume the queue entry before we get a retry.
        self.assertEqual(self.reopen().submit(self.body()), (JOB, False))
        self.assertFalse(self.bundle.exists())
        with self.assertRaises(QueueError) as error:
            self.queue.submit(self.body(spec={"commit": "new-version"}))
        self.assertEqual(error.exception.status, 409)

    def test_retry_syncs_the_prepared_record_before_publication(self):
        def fail_journal_parent(path):
            if path == self.state:
                raise OSError("test interrupted journal sync")
            sync_directory(path)

        with patch("render_broker_queue.sync_directory", side_effect=fail_journal_parent):
            with self.assertRaises(OSError):
                self.queue.submit(self.body())
        self.assertTrue((self.state / JOB / "pending").exists())
        self.assertFalse(self.bundle.exists())
        with patch("render_broker_queue.sync_directory", wraps=sync_directory) as sync:
            self.assertEqual(self.reopen().submit(self.body()), (JOB, False))
            sync.assert_has_calls([call(self.state), call(self.incoming), call(self.state / JOB)])

    def test_retry_repeats_failed_sync_after_publication(self):
        def fail_incoming(path):
            if path == self.incoming:
                raise OSError("test interrupted directory sync")
            sync_directory(path)

        with patch("render_broker_queue.sync_directory", side_effect=fail_incoming):
            with self.assertRaises(OSError):
                self.queue.submit(self.body())
        self.assertTrue(self.bundle.is_file())
        self.assertFalse((self.state / JOB / "pending").exists())
        with patch("render_broker_queue.sync_directory", wraps=sync_directory) as sync:
            self.assertEqual(self.reopen().submit(self.body()), (JOB, False))
            sync.assert_has_calls([call(self.incoming), call(self.state / JOB)])

    def test_rejects_oversize_spec_before_json_parsing(self):
        body = JOB.encode("ascii") + BUNDLE.pack(MAGIC, 256 * 1024 + 1, 0)
        with patch("render_broker_queue.json.loads") as parse:
            with self.assertRaises(QueueError) as error:
                self.queue.submit(body)
        self.assertEqual(error.exception.status, 413)
        parse.assert_not_called()

    def test_duplicate_submissions_share_single_commit(self):
        with ThreadPoolExecutor(max_workers=4) as executor:
            outcomes = list(executor.map(lambda _: self.reopen().submit(self.body()), range(4)))
        self.assertEqual(sum(fresh for _, fresh in outcomes), 1)
        self.assertEqual(list(self.incoming.iterdir()), [self.bundle])

    def test_rules_reject_closed_admission_oversize_and_foreign_jobs(self):
        with self.assertRaises(QueueError) as error:
            self.queue.submit(self.body(patch_bytes=b"x" * 65))
        self.assertEqual(error.exception.status, 413)
        self.verified.unlink()
        with self.assertRaises(QueueError) as error:
            self.queue.submit(self.body())
        self.assertEqual(error.exception.status, 503)
        (self.jobs / OTHER).mkdir()
        with self.assertRaises(QueueError) as error:
            self.queue.require_owned(OTHER)
        self.assertEqual(error.exception.status, 404)
        self.assertEqual(list(self.incoming.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
