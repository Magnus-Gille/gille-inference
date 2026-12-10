"""Exercise the owner-only staging path without a host service manager or root."""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


RENDER = Path(__file__).resolve().parents[1] / "deploy" / "krutrok-render"
BROKER = "krutrok-render-broker"
ACCESS = "krutrok-render-gateway"
SOCKET = f"{BROKER}.socket"
SERVICE = f"{BROKER}.service"


def fake_command():
    root = Path(os.environ["KRUTROK_RENDER_PREFIX"])
    fixture = root / "fixture.json"
    state = json.loads(fixture.read_text())
    name = Path(sys.argv[1]).name
    args = sys.argv[2:]
    groups, accounts = state["groups"], state["accounts"]

    if name == "id":
        if args == ["-u"]:
            print(0)
        elif args[-1] not in accounts:
            return 1
        elif args[0] == "-u":
            print(accounts[args[-1]])
        elif args[0] == "-g":
            print(groups[args[-1]][0])
        elif args[0] == "-nG":
            print(args[-1])
    elif name == "getent":
        table, *keys = args
        if table == "group":
            if keys[0] not in groups:
                return 2
            gid, members = groups[keys[0]]
            print(f"{keys[0]}:x:{gid}:{members}")
        else:
            for user in keys or accounts:
                if user not in accounts:
                    return 2
                print(f"{user}:x:{accounts[user]}:{groups[user][0]}::/nonexistent:/usr/sbin/nologin")
    elif name == "sudo":
        print("fixture user is not allowed to run sudo")
        return 1
    elif name == "useradd":
        accounts[args[-1]] = 803
        groups[args[-1]] = [803, ""]
    elif name == "groupadd":
        groups[args[-1]] = [804, ""]
    elif name == "systemctl":
        state["systemctl"].append(args)
        if args[:3] == ["show", "-p", "ActiveState"]:
            print(state["active"].get(args[-1], "inactive"))
        elif args[:3] == ["show", "-p", "LoadState"]:
            print(state["loaded"].get(args[-1], "not-found"))
        elif args[:2] == ["show", "-p"] and args[2] in {"UnitFileState", "FragmentPath", "DropInPaths"}:
            print(state.get(args[2], {}).get(args[-1], ""))
        elif args[0] != "daemon-reload":
            return 99
    elif name == "flock":
        return 0
    elif name == "install":
        dest = Path(args[-1])
        mode = int(args[args.index("-m") + 1], 8)
        uid = args[args.index("-o") + 1]
        group = args[args.index("-g") + 1]
        state["ownership"][str(dest.relative_to(root))] = [accounts[uid], groups[group][0]]
        if "-d" in args:
            dest.mkdir(exist_ok=True)
        else:
            shutil.copyfile(args[-2], dest)
        dest.chmod(mode)
    elif name == "stat":
        assert args[0] == "-c"
        path = Path(args[-1])
        facts = path.lstat()
        uid, gid = state["ownership"].get(str(path.relative_to(root)), [0, 0])
        if args[1] == "%u:%g:%a":
            print(f"{uid}:{gid}:{stat.S_IMODE(facts.st_mode):o}")
        else:
            raise ValueError(f"unexpected stat format: {args[1]}")
    elif name == "findmnt":
        assert args[:-1] == ["--noheadings", "--output", "ID", "--target"]
        path = Path(args[-1])
        print(state.get("mount_ids", {}).get(path.name, 9))
    else:
        raise ValueError(f"unexpected command: {name}")

    fixture.write_text(json.dumps(state))
    return 0


class BrokerStageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.units = self.root / "etc/systemd/system"
        self.render_etc = self.root / "etc/krutrok-render"
        self.broker_stage = self.render_etc / "broker-units"
        self.render_state = self.root / "var/lib/krutrok-render"
        self.lib = self.root / "usr/local/lib/krutrok-render"
        self.verified = self.render_etc / "verified"
        self.journal = self.render_state / "broker"
        self.bin = self.root / "bin"
        sbin = self.root / "usr/local/sbin"
        for path in (self.units, self.render_etc, self.lib, self.bin, sbin):
            path.mkdir(parents=True)
            path.chmod(0o755)
        self.render_state.mkdir(parents=True)
        self.render_state.chmod(0o711)
        for name, mode in (("incoming", 0o1770), ("jobs", 0o750)):
            dest = self.render_state / name
            dest.mkdir()
            dest.chmod(mode)
        self.verified.touch()
        self.verified.chmod(0o644)
        config = self.render_etc / "render.conf"
        config.write_text(f"INCOMING={self.render_state}/incoming\nJOBS={self.render_state}/jobs\n")
        config.chmod(0o644)
        for name in ("render_broker.py", "render_broker_queue.py"):
            shutil.copyfile(RENDER / name, self.lib / name)
            (self.lib / name).chmod(0o755)
        dispatcher = sbin / "krutrok-render-dispatch"
        shutil.copyfile(RENDER / "dispatch.sh", dispatcher)
        dispatcher.chmod(0o755)
        for name in ("id", "getent", "sudo", "useradd", "groupadd", "systemctl", "stat", "install", "flock", "findmnt"):
            wrapper = self.bin / name
            wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{__file__}" --fake "$0" "$@"\n')
            wrapper.chmod(0o755)
        self.fixture = self.root / "fixture.json"
        self.write_facts({
            "groups": {"root": [0, ""], "krutrok-render": [801, ""]},
            "accounts": {"root": 0},
            "systemctl": [], "active": {}, "loaded": {},
            "ownership": {str((self.render_state / name).relative_to(self.root)): [0, 801]
                          for name in ("incoming", "jobs")},
        })

    def facts(self):
        return json.loads(self.fixture.read_text())

    def write_facts(self, facts):
        self.fixture.write_text(json.dumps(facts))

    def run_installer(self, action):
        return subprocess.run(["/bin/bash", str(RENDER / "install.sh"), action],
                              env={"PATH": f"{self.bin}:/usr/bin:/bin",
                                   "KRUTROK_RENDER_PREFIX": str(self.root)},
                              capture_output=True, text=True, timeout=15)

    def test_stage_is_repeatable_and_leaves_socket_inactive(self):
        for _ in range(2):
            run = self.run_installer("stage-broker")
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertTrue(self.verified.is_file())
            self.assertEqual(stat.S_IMODE(self.journal.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(self.broker_stage.stat().st_mode), 0o700)
            for name in (SOCKET, SERVICE):
                self.assertEqual((self.broker_stage / name).read_bytes(), (RENDER / name).read_bytes())
                self.assertFalse((self.units / name).exists())
            self.assertEqual(set(self.facts()["accounts"]), {"root", BROKER})
            self.assertEqual(self.facts()["groups"][ACCESS], [804, ""])
            self.assertTrue(all(call[0] == "show" for call in self.facts()["systemctl"]))
            (self.journal / "retained").touch()
        self.assertTrue((self.journal / "retained").is_file())

    def test_stage_does_not_make_a_dangling_enablement_link_effective(self):
        wants = self.units / "sockets.target.wants"
        wants.mkdir()
        link = wants / SOCKET
        link.symlink_to(self.units / SOCKET)
        run = self.run_installer("stage-broker")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(link.is_symlink())
        self.assertFalse(link.exists())
        self.assertTrue((self.broker_stage / SOCKET).is_file())

    def test_stage_rejects_an_unrelated_installed_unit(self):
        (self.units / SOCKET).write_text("unrelated\n")
        run = self.run_installer("stage-broker")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("does not match", run.stderr)
        self.assertEqual((self.units / SOCKET).read_text(), "unrelated\n")
        self.assertFalse(self.journal.exists())

    def test_stage_rejects_stale_code_and_unsafe_inbox(self):
        installed = self.lib / "render_broker.py"
        installed.write_text("old code\n")
        run = self.run_installer("stage-broker")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("does not match", run.stderr)
        shutil.copyfile(RENDER / installed.name, installed)
        (self.render_state / "incoming").chmod(0o777)
        run = self.run_installer("stage-broker")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("unexpected ownership or mode", run.stderr)
        self.assertFalse(self.journal.exists())

    def test_stage_rejects_nonempty_socket_group(self):
        facts = self.facts()
        facts["groups"][ACCESS] = [804, "other-user"]
        self.write_facts(facts)
        run = self.run_installer("stage-broker")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("must have no static members", run.stderr)
        self.assertFalse(self.journal.exists())

    def test_stage_refuses_foreign_systemd_bindings(self):
        for property_name, value in (("UnitFileState", "enabled"), ("FragmentPath", "/run/foreign.socket"),
                                     ("DropInPaths", "/run/foreign.conf")):
            facts = self.facts()
            facts[property_name] = {SOCKET: value}
            self.write_facts(facts)
            run = self.run_installer("stage-broker")
            self.assertNotEqual(run.returncode, 0)
            self.assertFalse(self.journal.exists())
            facts = self.facts()
            del facts[property_name]
            self.write_facts(facts)

    def test_stage_refuses_separate_mounts_on_the_same_filesystem(self):
        facts = self.facts()
        facts["mount_ids"] = {"broker": 56, "incoming": 57}
        self.write_facts(facts)
        run = self.run_installer("stage-broker")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("must share a mount for atomic rename", run.stderr)
        self.assertEqual(self.journal.stat().st_dev, (self.render_state / "incoming").stat().st_dev)
        self.assertFalse((self.units / SOCKET).exists())
        self.assertFalse(self.broker_stage.exists())
        self.assertTrue(self.verified.is_file())

    def test_cpu_remove_refuses_to_delete_the_broker_journal(self):
        self.journal.mkdir()
        receipt = self.journal / "receipt"
        receipt.write_text("preserve me\n")
        run = self.run_installer("remove")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("broker is staged", run.stderr)
        self.assertEqual(receipt.read_text(), "preserve me\n")
        self.assertTrue(self.verified.is_file())

    def test_cpu_remove_preserves_the_registry_after_partial_staging(self):
        registry = self.render_state.parent / "krutrok-render-identities"
        registry.write_text(f"user {BROKER}\n")
        facts = self.facts()
        facts["accounts"][BROKER] = 803
        self.write_facts(facts)
        run = self.run_installer("remove")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("broker identities are recorded", run.stderr)
        self.assertEqual(registry.read_text(), f"user {BROKER}\n")
        self.assertTrue(self.verified.is_file())

    def test_cpu_install_refuses_to_replace_code_under_a_running_broker(self):
        facts = self.facts()
        facts["active"][SOCKET] = "active"
        self.write_facts(facts)
        run = self.run_installer("install")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("is still active", run.stderr)
        self.assertTrue(self.verified.is_file())


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--fake":
        sys.argv.pop(1)
        raise SystemExit(fake_command())
    unittest.main()
