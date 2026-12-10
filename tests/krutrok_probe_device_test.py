import hashlib
import json
import os
import unittest
from unittest.mock import Mock, patch

from scripts.lib.krutrok_probe_device import (
    dump_program, query_device_program, verify_device_policy, verified_render_node,
)
from scripts.lib.krutrok_probe_supervisor import ProbeRefused


PROGRAM = b"\x01" * 64
DIGEST = hashlib.sha256(PROGRAM).hexdigest()
DEVICE = [{"id": 812, "attach_type": "cgroup_device", "name": "sd_devices"}]
INFO = {"id": 812, "type": "cgroup_device", "bytes_xlated": len(PROGRAM)}


def encoded(value):
    return json.dumps(value).encode("ascii")


class DevicePolicyTest(unittest.TestCase):
    def setUp(self):
        self.command = Mock()
        self.node = self.enterContext(patch("scripts.lib.krutrok_probe_device.verified_render_node",
                                           return_value=(17, 119)))
        self.dump = self.enterContext(patch("scripts.lib.krutrok_probe_device.dump_program", return_value=PROGRAM))
        self.set_responses()

    def set_responses(self, first=DEVICE, info=INFO, last=DEVICE):
        self.command.reset_mock()
        self.command.side_effect = [encoded(first), encoded(info), encoded(last)]

    def verify(self, digest=DIGEST):
        verify_device_policy(self.command, 33, 72, 812, digest)

    def test_exact_effective_program_uses_pinned_cgroup_and_executable(self):
        self.verify()
        self.command.assert_any_call(
            ["/proc/self/fd/33", "-j", "cgroup", "show", "/proc/self/fd/72", "effective"],
            pass_fds=(33, 72),
        )
        self.dump.assert_called_once_with(self.command, 33, 812, len(PROGRAM))
        self.assertEqual(self.node.call_count, 2)

    def test_missing_extra_or_unknown_attachment_fails_closed(self):
        for rows in ([], DEVICE * 2, [{"id": True, "attach_type": "cgroup_device"}],
                     DEVICE + [{"id": 91, "attach_type": 6}]):
            self.set_responses(first=rows)
            with self.subTest(rows=rows), self.assertRaises(ProbeRefused):
                self.verify()
            self.dump.assert_not_called()

    def test_refuses_duplicate_json_fields(self):
        self.command.side_effect = None
        self.command.return_value = b'[{"id":812,"id":812,"attach_type":"cgroup_device"}]'
        with self.assertRaises(ProbeRefused):
            query_device_program(self.command, 33, 72)

    def test_refuses_mutable_maps_mismatched_metadata_or_wrong_digest(self):
        for row in (INFO | {"map_ids": [99]}, INFO | {"id": 813},
                    INFO | {"type": "xdp"}, INFO | {"bytes_xlated": 32769},
                    INFO | {"bytes_xlated": 5}):
            self.set_responses(info=row)
            with self.subTest(info=row), self.assertRaises(ProbeRefused):
                self.verify()
            self.dump.assert_not_called()
        self.set_responses()
        with self.assertRaisesRegex(ProbeRefused, "approved bytecode"):
            self.verify("f" * 64)

    def test_refuses_attachment_or_node_changes_during_snapshot(self):
        self.set_responses(last=[DEVICE[0] | {"id": 813}])
        with self.assertRaisesRegex(ProbeRefused, "attachment changed"):
            self.verify()
        self.set_responses()
        self.node.side_effect = [(17, 119), (17, 120)]
        with self.assertRaisesRegex(ProbeRefused, "render node changed"):
            self.verify()

    @unittest.skipUnless(hasattr(os, "memfd_create"), "requires Linux anonymous files")
    def test_translated_program_dump_requires_exact_file_size(self):
        def fake_dump(argv, *, pass_fds):
            tool_fd, dump_fd = pass_fds
            self.assertEqual(tool_fd, 33)
            self.assertEqual(argv[-3:], ["812", "file", f"/proc/self/fd/{dump_fd}"])
            os.write(dump_fd, PROGRAM)
            return b"null\n"

        self.assertEqual(dump_program(fake_dump, 33, 812, len(PROGRAM)), PROGRAM)
        with self.assertRaisesRegex(ProbeRefused, "bytecode length"):
            dump_program(fake_dump, 33, 812, len(PROGRAM) - 8)


class RenderNodeTest(unittest.TestCase):
    def test_proves_node_visible_to_probe_matches_host_and_pci(self):
        char_device = Mock(st_mode=0o20660, st_uid=0, st_dev=17, st_ino=119,
                           st_rdev=os.makedev(226, 128))
        pci = "/sys/devices/pci0000:00/0000:c5:00.0"
        with (patch("scripts.lib.krutrok_probe_device.os.stat", return_value=char_device) as inspect,
              patch("scripts.lib.krutrok_probe_device.os.path.realpath",
                    side_effect=[pci, pci + "/drm/renderD128", pci + "/drm/renderD128"]),
              patch("scripts.lib.krutrok_probe_device.pci_value", side_effect=[b"0x1002\n", b"0x1586\n"])):
            self.assertEqual(verified_render_node(812), (17, 119))
        inspect.assert_any_call("/proc/812/root/dev/dri/renderD128", follow_symlinks=False)

    def test_refuses_a_render_node_replaced_in_the_probe_mount_namespace(self):
        char_device = Mock(st_mode=0o20660, st_uid=0, st_dev=17, st_ino=119,
                           st_rdev=os.makedev(226, 128))
        other = Mock(st_mode=0o20660, st_uid=0, st_dev=17, st_ino=120,
                     st_rdev=os.makedev(226, 128))
        with patch("scripts.lib.krutrok_probe_device.os.stat", side_effect=[char_device, other]):
            with self.assertRaisesRegex(ProbeRefused, "render node identity"):
                verified_render_node(812)


if __name__ == "__main__":
    unittest.main()
