"""An approved Proxmox host update shows its own progress, alongside whatever else the agent is updating.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import contextlib
import importlib.util
import os
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")


class HostProgressTest(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("hl_agent_hostprog_test", SRC)
        hl = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hl)
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        hl.CFG = {"name": "agent1"}
        hl.UPDATE_LOCK = os.path.join(self.dir, "update.lock")
        hl.HOST_UPDATE_LOCK = os.path.join(self.dir, "host.lock")
        hl.log = lambda *a, **k: None
        self.st = {"progress": {"id": "pbs1", "kind": "pbs"}, "lastCollect": {"host": {"node": "pve1"}},
                   "pending": {"hu": {"id": "hu", "kind": "host-update", "summary": "Update", "packages": [{"name": "a"}]}}}

        @contextlib.contextmanager
        def fake_state():
            yield self.st
        hl.state = fake_state
        self.sent = []
        hl.sync_now = lambda: self.sent.append((self.st.get("progress"), self.st.get("hostProgress")))
        hl.event = lambda *a, **k: None
        hl.collect = lambda s: ({}, [])
        hl.check_host_updates = lambda: 0
        hl.cmd_report = lambda *a, **k: None
        self.hl = hl

    def test_shows_next_to_the_backup_server_update_and_keeps_a_log(self):
        self.hl.ssh = lambda cmd, timeout=120: (0, "Setting up a ...\n")
        self.hl.cmd_action("hu")
        other, host = self.sent[0]
        self.assertEqual(other["id"], "pbs1", "the backup server's progress is left alone")
        self.assertEqual((host["kind"], host["title"]), ("host", "Host update: pve1"))
        self.assertIsNone(self.st["hostProgress"])
        run = self.st["runLogs"][-1]
        self.assertEqual((run["kind"], run["level"], run["summary"]), ("host", "info", "Setting up a ..."))

    def test_a_failed_update_is_logged_as_an_error(self):
        def ssh(cmd, timeout=120):
            raise RuntimeError("no route")
        self.hl.ssh = ssh
        self.hl.cmd_action("hu")
        self.assertIsNone(self.st["hostProgress"])
        self.assertEqual(self.st["runLogs"][-1]["level"], "error")

    def test_left_over_record_of_a_killed_update_is_dropped(self):
        st = {"progress": None, "hostProgress": {"id": "dead"}}
        self.hl.clear_stale_progress(st)
        self.assertIsNone(st["hostProgress"])


if __name__ == "__main__":
    unittest.main()
