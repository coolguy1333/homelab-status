"""The backup server (PBS) like a host: install now (all or security), the nightly "security" setting, runs.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import contextlib
import fcntl
import importlib.util
import os
import shutil
import tempfile
import threading
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")

UPGRADABLE = ("Listing...\n"
              "openssl/stable-security 3.0.1 amd64 [upgradable from: 3.0.0]\n"
              "proxmox-backup-server/stable 4.2.15-1 amd64 [upgradable from: 4.2.14-1]\n")


def load(busy_checks=0, policy=None):
    spec = importlib.util.spec_from_file_location("hl_agent_pbs_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "connector1", "pbs_updates": True, "pbs": {"server": "192.168.10.245"}}
    hl.log = hl.plog = lambda *a, **k: None
    hl.progress = lambda *a, **k: None
    hl.sync_now = lambda *a, **k: None
    hl.events = []
    hl.event = lambda level, msg, s=None: hl.events.append((level, msg))
    hl.time = types.SimpleNamespace(time=lambda: 0, sleep=lambda s: None, strftime=lambda *a: "20261128")
    st = {"pending": {}, "policy": policy or {}, "pbsHost": {"name": "HOLY"}}

    @contextlib.contextmanager
    def fake_state():
        yield st
    hl.state = fake_state
    cmds = []
    left = {"busy": busy_checks}

    def pbs_ssh(cmd, timeout=120):
        cmds.append(cmd)
        if cmd == hl.PBS_BUSY:
            left["busy"] -= 1
            return (0 if left["busy"] >= 0 else 1), ""
        if "apt list --upgradable" in cmd:
            return 0, UPGRADABLE
        return 0, "Setting up openssl ...\n"
    hl.pbs_ssh = pbs_ssh
    hl.check_pbs_updates = lambda: st["pbsHost"].setdefault("updates", {"count": 0, "security": 0}) and 0
    return hl, st, cmds


class PbsInstallTest(unittest.TestCase):
    def test_security_installs_only_security_packages(self):
        hl, st, cmds = load()
        out = hl.pbs_install("security", "owner")
        apt = [c for c in cmds if "--only-upgrade" in c]
        self.assertEqual(len(apt), 1)
        self.assertIn("openssl", apt[0])
        self.assertNotIn("proxmox-backup-server", apt[0])
        self.assertIn("1 security update(s) installed", out)
        self.assertEqual(st["pbsRuns"][-1]["level"], "info")
        self.assertFalse(any("reboot" in c for c in cmds), "never reboots")

    def test_full_runs_dist_upgrade(self):
        hl, st, cmds = load()
        out = hl.pbs_install("full", "owner")
        self.assertTrue(any("dist-upgrade" in c for c in cmds))
        self.assertIn("2 update(s) installed", out)

    def test_waits_for_a_running_backup_then_installs(self):
        hl, st, cmds = load(busy_checks=3)
        hl.pbs_install("full", "owner")
        self.assertEqual(cmds.count(hl.PBS_BUSY), 4)
        self.assertTrue(any("dist-upgrade" in c for c in cmds))

    def test_held_when_still_busy_after_30_min(self):
        hl, st, cmds = load(busy_checks=10_000)
        out = hl.pbs_install("full", "owner")
        self.assertTrue(out.startswith("Held"))
        self.assertFalse(any("dist-upgrade" in c for c in cmds))
        self.assertEqual(st["pbsRuns"][-1]["level"], "warn")

    def test_dashboard_install_keeps_a_run_log_for_the_backup_server_card(self):
        hl, st, cmds = load()
        out = hl.pbs_install("full", "owner")
        self.assertIsNone(st["progress"], "the progress bar is cleared afterwards")
        run = st["runLogs"][-1]
        self.assertEqual(run["target"], "pbs")
        self.assertEqual(run["kind"], "pbs")
        self.assertEqual(run["title"], "Backup server update: HOLY")
        self.assertEqual(run["summary"], out)
        self.assertEqual(run["level"], "info")

    def test_inside_the_nightly_run_it_logs_into_that_run(self):
        hl, st, cmds = load()
        st["progress"] = {"id": "abc123", "kind": "run", "log": []}
        hl.OWN_RUN = "abc123"   # this process drives the nightly run
        hl.pbs_install("security", "the nightly run")
        self.assertNotIn("runLogs", st, "no separate run: the nightly run owns the progress record")
        self.assertEqual(st["progress"]["id"], "abc123")

    def test_left_over_progress_of_a_killed_run_is_replaced(self):
        hl, st, cmds = load()
        st["progress"] = {"id": "dead00", "kind": "run", "log": []}   # OWN_RUN is None: not ours
        hl.pbs_install("full", "owner")
        self.assertEqual(st["runLogs"][-1]["target"], "pbs")
        self.assertIsNone(st["progress"])

    def test_failure_raises_one_alert_not_two(self):
        hl, st, cmds = load()
        hl.pbs_ssh = lambda cmd, timeout=120: (255, "No route to host")
        with self.assertRaises(RuntimeError):
            hl.pbs_install("full", "owner")
        self.assertFalse(any("Backup server:" in m for _, m in hl.events), "the caller reports the exception")

    def test_selected_installs_only_the_approved_packages(self):
        hl, st, cmds = load()
        out = hl.pbs_install("selected", "owner", only=["proxmox-backup-server"])
        apt = [c for c in cmds if "--only-upgrade" in c]
        self.assertEqual(len(apt), 1)
        self.assertIn("proxmox-backup-server", apt[0])
        self.assertNotIn("openssl", apt[0])
        self.assertIn("1 selected update(s) installed", out)

    def test_failure_is_logged_and_raised(self):
        hl, st, cmds = load()
        def boom(cmd, timeout=120):
            return 255, "ssh: connect to host 192.168.10.245 port 22: No route to host"
        hl.pbs_ssh = boom
        with self.assertRaises(RuntimeError):
            hl.pbs_install("full", "owner")
        self.assertEqual(st["runLogs"][-1]["level"], "error")
        self.assertEqual(st["pbsRuns"][-1]["level"], "error")

    def test_not_the_owner_refuses(self):
        hl, st, cmds = load()
        hl.CFG["pbs_updates"] = False
        with self.assertRaises(RuntimeError):
            hl.pbs_install("full", "owner")

    def test_policy_keeps_the_pbs_setting(self):
        hl, st, _ = load()
        st.update(handled={}, tasks={})
        hl.handle_replies([{"policy": {"securityOnly": False, "pbs": "security", "at": 5, "by": "owner"}}])
        self.assertEqual(st["policy"]["pbs"], "security")
        hl.handle_replies([{"policy": {"securityOnly": True, "pbs": "nonsense", "at": 6, "by": "owner"}}])
        self.assertEqual(st["policy"]["pbs"], "ask")


class PbsActionLockTest(unittest.TestCase):
    """The dashboard's backup server buttons take UPDATE_LOCK like the nightly run, so a click waits for it."""

    def setup(self, typ):
        hl, st, _ = load()
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        hl.UPDATE_LOCK = os.path.join(tmp, ".update.lock")
        hl.sync_now = hl.cmd_report = lambda *a, **k: None
        st["tasks"] = {"t1": {"action": {"type": typ}, "by": "owner", "text": typ}}
        return hl, st

    def test_takes_the_lock_before_installing(self):
        for typ, mode in (("pbs-update-all", "full"), ("pbs-update-security", "security")):
            hl, st = self.setup(typ)
            order = []
            real_flock = hl.fcntl.flock
            hl.fcntl = types.SimpleNamespace(LOCK_EX=fcntl.LOCK_EX, LOCK_NB=fcntl.LOCK_NB, LOCK_UN=fcntl.LOCK_UN,
                                             flock=lambda f, op: (order.append(("flock", op)), real_flock(f, op))[1])
            hl.pbs_install = lambda m, by: (order.append(("install", m)), "1 update(s) installed")[1]
            hl.cmd_ctaction("t1")
            self.assertEqual(order[0], ("flock", fcntl.LOCK_EX), "blocking lock, not LOCK_NB")
            self.assertEqual(order[1], ("install", mode))
            self.assertEqual(st["tasks"]["t1"]["status"], "done")

    def test_waits_for_the_nightly_run_then_installs(self):
        hl, st = self.setup("pbs-update-security")
        installed = threading.Event()
        hl.pbs_install = lambda m, by: (installed.set(), "No security update(s) for the backup server.")[1]
        with open(hl.UPDATE_LOCK, "w") as nightly:      # the nightly run holds the lock
            fcntl.flock(nightly, fcntl.LOCK_EX)
            th = threading.Thread(target=hl.cmd_ctaction, args=("t1",))
            th.start()
            self.assertFalse(installed.wait(0.3), "must not install while the nightly run holds the lock")
            fcntl.flock(nightly, fcntl.LOCK_UN)
        th.join(5)
        self.assertTrue(installed.is_set())
        self.assertEqual(st["tasks"]["t1"]["status"], "done")


class PbsApprovalLockTest(unittest.TestCase):
    """An approved backup server update (kind "pbs-update") also waits for UPDATE_LOCK before running apt."""

    def test_approved_update_waits_for_the_nightly_run(self):
        hl, st, cmds = load()
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        hl.UPDATE_LOCK = os.path.join(tmp, ".update.lock")
        hl.cmd_report = lambda *a, **k: None
        st["pending"]["p1"] = {"id": "p1", "kind": "pbs-update", "status": "approved"}
        with open(hl.UPDATE_LOCK, "w") as nightly:      # the nightly run holds the lock
            fcntl.flock(nightly, fcntl.LOCK_EX)
            th = threading.Thread(target=hl.cmd_action, args=("p1",))
            th.start()
            th.join(0.3)
            self.assertFalse(any("dist-upgrade" in c for c in cmds), "no apt while the nightly run holds the lock")
            fcntl.flock(nightly, fcntl.LOCK_UN)
        th.join(5)
        self.assertTrue(any("dist-upgrade" in c for c in cmds))
        self.assertNotIn("p1", st["pending"])


if __name__ == "__main__":
    unittest.main()
