"""Nightly updates and backups take turns (agent 1.24.0): the run waits for a backup on the host, each container
waits for its backup lock before its snapshot, a snapshot that hits a lock is retried, then falls back to
security-only; reboots wait for the lock and a container a reboot left stopped is started again; autofix leaves a
container the update has alone; a nightly update time that falls on a backup start is warned about.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import os
import re
import shlex
import tempfile
import time
import types
import unittest
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")
CHI = ZoneInfo("America/Chicago")


def load(tmp):
    spec = importlib.util.spec_from_file_location("hl_agent_backup_wait_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "connector1", "host": "192.168.10.23", "site_urls": ["https://example.invalid"], "token": "t",
              "exclude_vmids": [], "self_vmid": 200, "backup_wait_min": 30, "disk_warn_pct": 90}
    hl.DRY = False
    hl.BASE = tmp
    hl.STATE_FILE = os.path.join(tmp, "state.json")
    hl.LOCK_FILE = os.path.join(tmp, ".state.lock")
    hl.events = []
    hl.event = lambda level, msg, s=None: hl.events.append((level, msg))
    hl.log = lambda *a, **k: None
    hl.plogs = []
    hl.plog = lambda msg, level="info": hl.plogs.append((level, msg))
    hl.progress = lambda *a, **k: None
    hl.sync_now = lambda: None
    hl.cmd_report = lambda *a, **k: None
    hl.prune_snapshots = lambda vmid: None
    hl.LEASE["state"] = "held"
    return hl


class FakeHost:
    """A Proxmox host with one container. A backup holds the container's lock from lock_from to lock_until (fake
    clock seconds); host_busy_until says when the host's backup job ends. Records every command."""

    def __init__(self, hl, lock_until=0, lock_from=0, host_busy_until=0, reboot_needed=True, task=False):
        self.hl, self.clock = hl, [1_000_000.0]
        self.t0 = self.clock[0]
        self.lock_from, self.lock_until, self.host_busy_until, self.task = lock_from, lock_until, host_busy_until, task
        self.running, self.reboot_needed = True, reboot_needed
        self.cmds, self.snapshots, self.reboots, self.starts = [], [], 0, 0
        hl.time = types.SimpleNamespace(time=lambda: self.clock[0], sleep=self.sleep, strftime=time.strftime,
                                        localtime=time.localtime)
        hl.sleep = self.sleep
        hl.ssh = self.ssh
        hl.now_ms = lambda: self.clock[0] * 1000

    def now(self):
        return self.clock[0] - self.t0

    def sleep(self, s):
        self.clock[0] += s

    def locked(self):
        return self.lock_from <= self.now() < self.lock_until

    def ssh(self, cmd, timeout=120, stdout_only=False, host=None):
        self.cmds.append(cmd)
        if "echo HL-BUSY" in cmd and "PVE" not in cmd and "pgrep -x vzdump" in cmd:
            return 0, "HL-BUSY" if self.now() < self.host_busy_until else ""
        if "sed -n 's/^lock: *//p'" in cmd:
            out = "backup\n" if self.locked() else ""
            if self.task and self.locked():
                out += "HL-BACKUP-TASK\n"
            return 0, out
        if cmd.startswith("pct snapshot"):
            if self.locked():
                return 255, "snapshot container 212: CT is locked (backup)"
            self.snapshots.append(cmd.split()[3])
            return 0, ""
        if cmd.startswith("pct reboot"):
            self.reboots += 1
            if self.locked():   # what happened on Dec 9: it stops, then the pre-start hook refuses the lock
                self.running = False
                return 255, "startup for container '212' failed"
            return 0, ""
        if cmd.startswith("pct start"):
            if self.locked():
                return 255, "CT is locked (backup)"
            self.starts += 1
            self.running = True
            return 0, ""
        if cmd.startswith("pct status"):
            return 0, "status: running" if self.running else "status: stopped"
        if cmd.startswith("pct exec"):
            return self.cx(cmd)
        if cmd.startswith("systemd-run"):
            return 0, ""
        return 0, ""

    def cx(self, cmd):
        if "HA-CHECKED" in cmd:
            return 0, "HA-CHECKED"
        if "apt list --upgradable" in cmd:
            return 0, ("libc6/stable-security 2.41-12+deb13u1 amd64 [upgradable from: 2.41-12]\n"
                       "locales/stable-security 2.41-12+deb13u1 all [upgradable from: 2.41-12]")
        if "reboot-required" in cmd:
            return 0, "YES" if self.reboot_needed else ""
        if "list-units --failed" in cmd:
            return (0, "---\n0.0.0.0:22\n0.0.0.0:8080\n---\n") if self.running else (255, "not running")
        return 0, ""


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hl = load(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def msgs(self, level=None):
        return [m for l, m in self.hl.events if level is None or l == level]


class LockWait(Base):
    def test_waits_for_the_containers_backup_then_snapshots(self):
        host = FakeHost(self.hl, lock_until=95)   # the backup of 212 ends 95 s in
        r = self.hl.update_container(212, "WebManager", mode="security")
        self.assertEqual(len(host.snapshots), 1, host.cmds)
        self.assertTrue(any("waiting for the backup of WebManager to finish" in m for m in self.msgs("info")), self.msgs())
        self.assertTrue(any("finished after" in m for m in self.msgs("info")))
        self.assertGreaterEqual(host.now(), 95)
        self.assertNotIn("no rollback", " ".join(self.msgs()))
        self.assertIn("installed", r)
        # polled every 30 s, not faster
        checks = [c for c in host.cmds if "s/^lock: *//p" in c]
        self.assertLessEqual(len(checks), 95 // 30 + 3)

    def test_backup_task_for_this_vmid_counts(self):
        host = FakeHost(self.hl, lock_until=40, task=True)
        self.assertEqual(self.hl.ct_busy(212), "backup")
        host.clock[0] += 60
        self.assertIsNone(self.hl.ct_busy(212))

    def test_task_pattern_is_anchored_and_vmid_exact(self):
        host = FakeHost(self.hl)
        self.hl.ct_busy(21)
        cmd = host.cmds[-1]
        self.assertIn("pgrep -f '^task UPID:([^:]*:){4}vzdump:21:'", cmd)  # 21: doesn't match 212

    def test_free_container_does_not_wait(self):
        host = FakeHost(self.hl)
        self.hl.update_container(212, "WebManager", mode="security")
        self.assertEqual(host.now(), 15)   # only the health check's own pause
        self.assertFalse(any("waiting" in m for m in self.msgs()))
        self.assertEqual(len(host.snapshots), 1)

    def test_gives_up_after_backup_wait_min(self):
        self.hl.CFG["backup_wait_min"] = 5
        host = FakeHost(self.hl, lock_until=10 ** 6, reboot_needed=False)
        r = self.hl.update_container(212, "WebManager", mode="security")
        self.assertTrue(any("still running after 5 min" in m for m in self.msgs("warn")), self.msgs())
        # then the snapshot retries (3 x 60 s) and the old fallback: security only, no rollback
        self.assertEqual(len([c for c in host.cmds if c.startswith("pct snapshot")]), 1 + self.hl.SNAP_RETRIES)
        self.assertTrue(any("snapshot failed" in m and "no rollback possible" in m for m in self.msgs("warn")))
        self.assertIn("security update(s) installed", r)


class SnapshotRetry(Base):
    def test_lock_appearing_after_the_check_is_retried(self):
        # The lock check says free, then the backup grabs the lock just before the snapshot; it ends at 100 s.
        host = FakeHost(self.hl, lock_from=0, lock_until=100)
        self.hl.ct_busy = lambda vmid: None
        r = self.hl.update_container(212, "WebManager", mode="security")
        snaps = [c for c in host.cmds if c.startswith("pct snapshot")]
        self.assertEqual(len(snaps), 3)   # failed at 0 s and 60 s, worked at 120 s
        self.assertEqual(len(host.snapshots), 1)
        self.assertEqual(len([m for l, m in self.hl.plogs if "trying again in 60 s" in m]), 2)
        self.assertNotIn("no rollback", " ".join(self.msgs()))
        self.assertIn("installed", r)

    def test_other_errors_are_not_retried(self):
        host = FakeHost(self.hl)
        host_ssh = host.ssh
        host.ssh = lambda cmd, *a, **k: ((host.cmds.append(cmd), (255, "storage does not support snapshots"))[1]
                                         if cmd.startswith("pct snapshot") else host_ssh(cmd, *a, **k))
        self.hl.ssh = host.ssh
        self.hl.update_container(212, "WebManager", mode="security")
        self.assertEqual(len([c for c in host.cmds if c.startswith("pct snapshot")]), 1)


class Fallback(Base):
    def test_still_locked_after_retries_falls_back_to_security_only(self):
        host = FakeHost(self.hl, lock_from=0, lock_until=10 ** 6, reboot_needed=False)
        self.hl.ct_busy = lambda vmid: None   # the wait saw nothing; every snapshot attempt hits the lock
        r = self.hl.update_container(212, "WebManager", mode="auto")
        self.assertEqual(len([c for c in host.cmds if c.startswith("pct snapshot")]), 4)
        self.assertEqual(host.snapshots, [])
        self.assertTrue(any("installing security updates only, no rollback possible" in m for m in self.msgs("warn")))
        self.assertIn("2 security update(s) installed", r)
        installs = [c for c in host.cmds if "install --only-upgrade" in c]
        self.assertEqual(len(installs), 1)
        self.assertIn("libc6", installs[0])


class RebootWait(Base):
    def test_reboot_waits_for_the_backup_lock(self):
        # Snapshot and install happen before the backup reaches 212; it holds the lock from 10 s to 130 s.
        host = FakeHost(self.hl, lock_from=10, lock_until=130)
        host.cx_orig = host.cx

        def slow_install(cmd):
            if "install --only-upgrade" in cmd:
                host.clock[0] += 20
            return host.cx_orig(cmd)
        host.cx = slow_install
        r = self.hl.update_container(212, "WebManager", mode="security")
        reboot_at = [i for i, c in enumerate(host.cmds) if c.startswith("pct reboot")]
        self.assertEqual(len(reboot_at), 1)
        self.assertTrue(host.running)
        self.assertEqual(host.starts, 0)            # the reboot didn't hit the lock: nothing to restart
        self.assertTrue(any("waiting for the backup of WebManager" in m for m in self.msgs()))
        self.assertIn("and rebooted", r)

    def test_reboot_that_left_it_stopped_is_started_again(self):
        host = FakeHost(self.hl)
        orig = host.ssh

        def reboot_hits_lock(cmd, *a, **k):
            if cmd.startswith("pct reboot"):        # a backup grabs the lock just as it reboots, for 60 s
                host.lock_from, host.lock_until = host.now(), host.now() + 60
            return orig(cmd, *a, **k)
        self.hl.ssh = reboot_hits_lock
        r = self.hl.update_container(212, "WebManager", mode="security")
        self.assertTrue(host.running)
        self.assertEqual(host.starts, 1)
        self.assertTrue(any("was stopped after its reboot; started it again" in m for m in self.msgs("warn")), self.msgs())
        self.assertNotIn("BROKEN", r)

    def test_reboot_postponed_when_lock_never_clears(self):
        self.hl.CFG["backup_wait_min"] = 2
        host = FakeHost(self.hl, lock_from=0, lock_until=10 ** 6)
        self.hl.take_snapshot = lambda vmid, snap, label: (0, "")
        r = self.hl.update_container(212, "WebManager", mode="security")
        self.assertEqual(host.reboots, 0)
        self.assertTrue(host.running)
        self.assertIn("reboot postponed", r)
        self.assertTrue(any("not rebooting it now" in m for m in self.msgs("warn")))

    def test_self_reboot_waits_for_lock(self):
        full = self.hl.self_reboot_cmd(200, 90, "hl-selfreboot-x")
        argv = shlex.split(full)
        self.assertEqual(argv[:5], ["systemd-run", "--on-active=90", "--unit=hl-selfreboot-x", "/bin/sh", "-c"])
        cmd = argv[5]
        self.assertIn("grep -q '^lock:'", cmd)
        self.assertIn("vzdump:200:", cmd)
        self.assertIn("Still locked: not rebooting", cmd)
        self.assertIn("i -lt 60", cmd)   # 30 min / 30 s


class AutofixLeavesUpdatesAlone(Base):
    def test_no_pct_start_while_updating(self):
        host = FakeHost(self.hl)
        host.running = False
        s = self.hl.read_state()
        s["updating"] = {"212": self.hl.now_ms() + 60e3}
        cts = [{"vmid": 212, "name": "WebManager", "onboot": True, "status": "stopped", "maxdisk": 0, "disk": 0}]
        self.hl.autofix(s, {"storage": []}, cts)
        self.assertFalse(any(c.startswith("pct start") for c in host.cmds))
        s["updating"]["212"] = self.hl.now_ms() - 1   # an expired mark (a killed run) no longer protects it
        self.hl.autofix(s, {"storage": []}, cts)
        self.assertTrue(any(c.startswith("pct start") for c in host.cmds))

    def test_update_marks_and_clears(self):
        host = FakeHost(self.hl)
        seen = []
        orig = host.ssh

        def spy(cmd, *a, **k):
            if cmd.startswith("pct reboot"):
                seen.append(self.hl.being_updated(self.hl.read_state(), 212))
            return orig(cmd, *a, **k)
        self.hl.ssh = spy
        self.hl.update_container(212, "WebManager", mode="security")
        self.assertEqual(seen, [True])
        self.assertFalse(self.hl.being_updated(self.hl.read_state(), 212))

    def test_stale_lock_busy_check_cannot_match_itself(self):
        # The shell running the pgrep has the pattern in its own command line: the [v] trick keeps it out.
        src = open(SRC).read()
        self.assertIn("pgrep -f '[v]zdump|[p]ct snapshot|[p]ct rollback'", src)


class RunStart(Base):
    def test_run_waits_for_host_backup_first(self):
        host = FakeHost(self.hl, host_busy_until=200)
        self.hl.UPDATE_LOCK = os.path.join(self.tmp.name, ".update.lock")
        self.hl.node_name = lambda: "GOD"
        self.hl.ssh_json = lambda cmd, timeout=60: [{"vmid": 212, "name": "WebManager", "status": "running"}]
        host_ssh = host.ssh
        host.ssh = lambda cmd, *a, **k: (0, "ostype: debian") if cmd == "pct config 212" else host_ssh(cmd, *a, **k)
        self.hl.ssh = host.ssh
        order = []
        self.hl.update_container = lambda vmid, name, mode="auto", nightly=False: (order.append(("update", host.now())), "ok")[1]
        self.hl.progress_start = lambda *a, **k: None
        self.hl.progress_end = lambda *a, **k: []
        self.hl.progress_result = lambda *a, **k: None
        self.hl.check_host_updates = lambda: 0
        self.hl.pbs_owner = lambda: False
        self.hl.lease_call = lambda *a, **k: {"granted": True}
        self.hl.cmd_update("auto")
        self.assertEqual(len(order), 1)
        self.assertGreaterEqual(order[0][1], 200)
        self.assertTrue(any("waiting for the backup or restore running on GOD" in m for m in self.msgs()))

    def test_no_backup_no_wait(self):
        host = FakeHost(self.hl)
        self.assertTrue(self.hl.wait_until_free(lambda: "backup" if self.hl.host_backup_busy() else None,
                                                lambda w: "x", "y"))
        self.assertEqual(host.now(), 0)
        self.assertEqual(self.msgs(), [])


class Calendar(unittest.TestCase):
    def setUp(self):
        self.hl = load(tempfile.mkdtemp())

    def runs(self, ev, after, n=5):
        spec = self.hl.parse_calendar(ev)
        self.assertIsNotNone(spec, ev)
        return [t.strftime("%a %m-%d %H:%M") for t in self.hl.calendar_next(spec, after, n, CHI)]

    def test_every_two_hours(self):
        after = datetime(2026, 12, 9, 3, 59, tzinfo=CHI)
        self.assertEqual(self.runs("*/2:00", after), ["Wed 12-09 04:00", "Wed 12-09 06:00", "Wed 12-09 08:00",
                                                       "Wed 12-09 10:00", "Wed 12-09 12:00"])
        self.assertEqual(self.runs("*/2:00", datetime(2026, 12, 9, 23, 0, tzinfo=CHI), 2), ["Thu 12-10 00:00", "Thu 12-10 02:00"])

    def test_forms(self):
        after = datetime(2026, 12, 9, 12, 0, tzinfo=CHI)   # a Wednesday
        self.assertEqual(self.runs("21:30", after, 2), ["Wed 12-09 21:30", "Thu 12-10 21:30"])
        self.assertEqual(self.runs("daily", after, 2), ["Thu 12-10 00:00", "Fri 12-11 00:00"])
        self.assertEqual(self.runs("sat,sun 03:15", after, 3), ["Sat 12-12 03:15", "Sun 12-13 03:15", "Sat 12-19 03:15"])
        self.assertEqual(self.runs("mon..fri 02:00", after, 3), ["Thu 12-10 02:00", "Fri 12-11 02:00", "Mon 12-14 02:00"])
        self.assertEqual(self.runs("*/15", after, 3), ["Wed 12-09 12:15", "Wed 12-09 12:30", "Wed 12-09 12:45"])
        self.assertEqual(self.runs("fri 12..13:5/20", after, 3), ["Fri 12-11 12:05", "Fri 12-11 12:25", "Fri 12-11 12:45"])
        self.assertEqual(self.runs("sat *-1..7 15:00", after, 1), ["Sat 01-02 15:00"])
        self.assertEqual(self.runs("weekly", after, 1), ["Mon 12-14 00:00"])

    def test_unreadable_is_none(self):
        for ev in ("", "every night", "25:00", "*/0:00", "mon..xyz", "3..1:00", "12:00 extra", "12:00:30", "1-2-3-4"):
            self.assertIsNone(self.hl.parse_calendar(ev), ev)


class Overlap(Base):
    JOB = {"id": "backup-a3e86d23-5112", "schedule": "*/2:00", "enabled": True, "covers": [201, 212]}

    def ov(self, update_time, jobs=None, wait=30):
        now = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
        return self.hl.update_overlaps(jobs or [self.JOB], update_time, wait, now, CHI, CHI)

    def test_0400_on_every_two_hours_warns(self):
        ov = self.ov("04:00")
        self.assertEqual(len(ov), 1)
        self.assertEqual((ov[0]["updateTime"], ov[0]["backupAt"], ov[0]["schedule"]), ("04:00", "04:00", "*/2:00"))
        text = self.hl.overlap_text("GOD", ov, 30)
        self.assertIn("04:00", text)
        self.assertIn("*/2:00", text)
        self.assertIn("backup-a3e86d23-5112", text)

    def test_within_wait_after_start_warns(self):
        self.assertEqual(self.ov("04:20")[0]["backupAt"], "04:00")
        self.assertEqual(self.ov("05:59", wait=120)[0]["backupAt"], "04:00")

    def test_between_backups_is_quiet(self):
        for t in ("04:30", "05:00", "05:15", "03:59"):
            self.assertEqual(self.ov(t), [], t)

    def test_unparseable_disabled_or_unused_jobs_are_skipped(self):
        self.assertEqual(self.ov("04:00", [dict(self.JOB, schedule="sometimes")]), [])
        self.assertEqual(self.ov("04:00", [dict(self.JOB, enabled=False)]), [])
        self.assertEqual(self.ov("04:00", [dict(self.JOB, covers=[])]), [])
        self.assertEqual(self.ov("not a time"), [])

    def test_weekday_job(self):
        ov = self.ov("03:15", [dict(self.JOB, schedule="sat,sun 03:00")])
        self.assertEqual(ov[0]["weekday"], "sat")
        self.assertEqual(self.ov("03:15", [dict(self.JOB, schedule="sat,sun 03:00")], wait=10), [])

    def test_time_zones_are_compared_as_instants(self):
        now = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
        # updates at 05:00 UTC-ish container time vs backups at 23:00 Chicago (= 05:00 UTC)
        ov = self.hl.update_overlaps([dict(self.JOB, schedule="23:00")], "05:00", 30, now, ZoneInfo("UTC"), CHI)
        self.assertEqual(len(ov), 1)


if __name__ == "__main__":
    unittest.main()
