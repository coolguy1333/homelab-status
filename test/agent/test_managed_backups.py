"""Backups > Plan (agent 1.25.0): Homelab Status runs the backups. Turn on creates the managed jobs and disables
only the jobs they replace; Turn off restores exactly those and removes only the managed jobs; a job it didn't
create is never changed; hand edits are left alone until overwritten; the plan is kept in step; only the agent
that manages the backup server writes; the backup right before a container's nightly update, and its fallback.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import copy
import importlib.util
import os
import shlex
import tempfile
import time
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")

# The two jobs made by hand on the owner's cluster (as `pvesh get /cluster/backup` lists them).
MINE = [
    {"id": "backup-a3e86d23-5112", "type": "vzdump", "schedule": "*/2:00", "storage": "pbs1", "mode": "snapshot",
     "enabled": 1, "all": 1, "exclude": "301,302,207", "notification-mode": "notification-system"},
    {"id": "backup-aa3a71ea-b226", "type": "vzdump", "schedule": "*/2:00", "storage": "pbs1", "mode": "snapshot",
     "enabled": 1, "vmid": "301,302,207"},
]
GUESTS = {200: "pve1", 212: "pve1", 214: "pve1", 207: "pve2", 213: "pve2", 301: "pve2", 302: "pve1", 900: "pve2"}
PLAN = {"guests": {"all": True, "exclude": []}, "storage": "pbs1", "mode": "snapshot",
        "frequency": {"kind": "every", "hours": 2, "minute": 0}, "retention": None, "preUpdateBackup": True,
        "notificationMode": "notification-system"}
TIMES = {"pve1": "04:30", "pve2": "05:00"}


def load(tmp):
    spec = importlib.util.spec_from_file_location("hl_agent_managed_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "agent1", "host": "192.168.1.23", "site_urls": ["https://example.invalid"], "token": "t",
              "exclude_vmids": [], "self_vmid": 200, "backup_wait_min": 30,
              "pbs_updates": True, "pbs": {"server": "192.168.1.245"}}
    hl.DRY = False
    hl.BASE, hl.STATE_FILE, hl.LOCK_FILE = tmp, os.path.join(tmp, "state.json"), os.path.join(tmp, ".lock")
    hl.events = []
    hl.event = lambda level, msg, s=None: hl.events.append((level, msg))
    hl.log = lambda *a, **k: None
    hl.plogs = []
    hl.plog = lambda msg, level="info": hl.plogs.append((level, msg))
    hl.progress = lambda *a, **k: None
    hl.sync_now = lambda: None
    hl.node_name = lambda: "pve1"
    hl.prune_snapshots = lambda vmid: None
    return hl


class FakeCluster:
    """/cluster/backup as Proxmox keeps it, changed by the pvesh commands the agent runs."""

    def __init__(self, jobs=MINE):
        self.jobs = copy.deepcopy(list(jobs))
        self.cmds = []

    def by(self, jid):
        return next((j for j in self.jobs if j["id"] == jid), None)

    def run(self, cmd):
        self.cmds.append(cmd)
        a = shlex.split(cmd)
        assert a[0] == "pvesh", cmd
        verb, path, rest = a[1], a[2], a[3:]
        opts, i = {}, 0
        while i < len(rest):
            opts[rest[i].lstrip("-")] = rest[i + 1]
            i += 2
        if verb == "create":
            if self.by(opts["id"]):
                return 255, "job already exists"
            self.jobs.append({"type": "vzdump", **{k: (int(v) if k in ("enabled", "all") else v) for k, v in opts.items()}})
            return 0, ""
        jid = path.rsplit("/", 1)[1]
        j = self.by(jid)
        if j is None:
            return 255, "no such job"
        if verb == "delete":
            self.jobs.remove(j)
            return 0, ""
        for k in (opts.pop("delete", "") or "").split(","):
            j.pop(k, None) if k else None
        j.update({k: (int(v) if k in ("enabled", "all") else v) for k, v in opts.items()})
        return 0, ""

    def writes(self):
        return [c for c in self.cmds if c.split()[1] in ("create", "set", "delete")]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hl = load(self.tmp.name)
        self.s = {}

    def tearDown(self):
        self.tmp.cleanup()

    def bp(self, enabled=True, plan=PLAN, rev=1, overwrite=None):
        return {"enabled": enabled, "rev": rev, "plan": plan, "updateTimes": TIMES, "overwrite": overwrite or {}}

    def apply(self, pve, bp):
        return self.hl.apply_backup_plan(self.s, bp, copy.deepcopy(pve.jobs), GUESTS, pve.run)


class PlanJobs(Base):
    def test_every_two_hours_skips_the_slot_the_hosts_update_in(self):
        jobs, notes = self.hl.plan_jobs(PLAN, TIMES, GUESTS)
        self.assertEqual(len(jobs), 1)
        f = jobs[0]["fields"]
        self.assertEqual(f["schedule"], "0,2,6,8,10,12,14,16,18,20,22:00")
        self.assertEqual((f["comment"], f["all"], f["storage"], f["mode"]), ("managed by homelab-status", "1", "pbs1", "snapshot"))
        self.assertEqual(notes, ["No run at 04:00: pve1 updates at 04:30, pve2 updates at 05:00."])
        self.assertEqual(self.hl.describe_calendar(self.hl.parse_calendar(f["schedule"])),
                         "every 2 hours, on the hour, except 04:00")

    def test_no_update_times_keeps_every_run(self):
        jobs, notes = self.hl.plan_jobs(PLAN, {}, GUESTS)
        self.assertEqual(jobs[0]["fields"]["schedule"], "*/2:00")
        self.assertEqual(notes, [])

    def test_fixed_times_and_mixed_minutes(self):
        plan = dict(PLAN, frequency={"kind": "times", "times": ["01:00", "13:00", "05:20"]})
        jobs, notes = self.hl.plan_jobs(plan, TIMES, GUESTS)
        self.assertEqual([j["fields"]["schedule"] for j in jobs], ["1,13:00"])   # 05:20 starts during pve2's update
        self.assertIn("No run at 05:20: pve1 updates at 04:30, pve2 updates at 05:00.", notes)
        jobs, _ = self.hl.plan_jobs(dict(plan, frequency={"kind": "times", "times": ["01:00", "13:30"]}), {}, GUESTS)
        self.assertEqual([(j["id"], j["fields"]["schedule"]) for j in jobs], [("hls-backup-1", "1:00"), ("hls-backup-2", "13:30")])

    def test_everything_in_a_window_skips_nothing(self):
        jobs, notes = self.hl.plan_jobs(dict(PLAN, frequency={"kind": "times", "times": ["04:00"]}), TIMES, GUESTS)
        self.assertEqual(jobs[0]["fields"]["schedule"], "4:00")
        self.assertIn("none are skipped", notes[0])

    def test_chosen_guests_retention_and_removed_guests(self):
        plan = dict(PLAN, guests={"all": False, "vmids": [212, 999]}, retention={"keepLast": 12, "keepDaily": 14})
        jobs, _ = self.hl.plan_jobs(plan, {}, GUESTS)
        f = jobs[0]["fields"]
        self.assertEqual(f["vmid"], "212")                 # 999 no longer exists
        self.assertNotIn("all", f)
        self.assertEqual(f["prune-backups"], "keep-last=12,keep-daily=14")
        self.assertEqual(self.hl.plan_jobs(dict(PLAN, guests={"all": False, "vmids": [999]}), {}, GUESTS)[0], [])


class TurnOnOff(Base):
    def test_turn_on_creates_managed_job_and_disables_only_the_replaced(self):
        pve = FakeCluster(MINE + [{"id": "offsite", "type": "vzdump", "schedule": "sun 03:00", "storage": "usb",
                                   "enabled": 1, "vmid": "212,555"}])   # 555 is not a guest any more: still only 212
        before = copy.deepcopy(pve.jobs)
        self.apply(pve, self.bp(plan=dict(PLAN, guests={"all": True, "exclude": [200]})))
        hls = pve.by("hls-backup-1")
        self.assertEqual((hls["comment"], hls["schedule"], hls["exclude"]), ("managed by homelab-status", "0,2,6,8,10,12,14,16,18,20,22:00", "200"))
        # the all-guests job covers 200 too, which the plan leaves out: it stays on; the other two are disabled
        self.assertEqual(pve.by("backup-a3e86d23-5112")["enabled"], 1)
        self.assertEqual(pve.by("backup-aa3a71ea-b226")["enabled"], 0)
        self.assertEqual(pve.by("offsite")["enabled"], 0)
        self.assertEqual(self.s["managedBackups"]["replaced"], ["backup-aa3a71ea-b226", "offsite"])
        # nothing of theirs deleted, and only "enabled" changed on them
        for b in before:
            now = pve.by(b["id"])
            self.assertIsNotNone(now)
            self.assertEqual({k: v for k, v in now.items() if k != "enabled"}, {k: v for k, v in b.items() if k != "enabled"})
        # created first, then disabled
        self.assertTrue(pve.writes()[0].startswith("pvesh create /cluster/backup --id hls-backup-1"))

    def test_turn_off_restores_exactly(self):
        pve = FakeCluster(MINE + [{"id": "was-off", "type": "vzdump", "schedule": "02:00", "storage": "pbs1", "enabled": 0, "vmid": "212"}])
        before = copy.deepcopy(pve.jobs)
        self.apply(pve, self.bp())
        self.assertEqual(sorted(self.s["managedBackups"]["replaced"]), ["backup-a3e86d23-5112", "backup-aa3a71ea-b226"])
        self.assertEqual(pve.by("was-off")["enabled"], 0)   # already off: not "replaced", so turning off won't enable it
        self.apply(pve, self.bp(enabled=False, rev=2))
        self.assertEqual(sorted(pve.jobs, key=lambda j: j["id"]), sorted(before, key=lambda j: j["id"]))
        self.assertEqual(self.s["managedBackups"]["managed"], {})
        self.assertEqual(self.s["managedBackups"]["replaced"], [])
        n = len(pve.cmds)
        self.apply(pve, self.bp(enabled=False, rev=2))     # off again: nothing more to do
        self.assertEqual(pve.writes()[n:], [])

    def test_never_changes_a_job_it_did_not_create(self):
        foreign = {"id": "hls-backup-1", "type": "vzdump", "schedule": "03:00", "storage": "usb", "enabled": 1,
                   "vmid": "212", "comment": "managed by homelab-status"}   # same id and comment, made by someone else
        pve = FakeCluster(MINE + [foreign])
        self.apply(pve, self.bp())
        self.assertEqual(pve.by("hls-backup-1"), foreign)
        self.assertIn("did not create", self.s["managedBackups"]["error"])
        self.apply(pve, self.bp(enabled=False, rev=2))
        self.assertEqual(pve.by("hls-backup-1"), foreign)     # not deleted on Turn off either
        self.assertFalse(any("hls-backup-1" in c for c in pve.writes()))

    def test_a_managed_job_whose_comment_was_removed_is_left_alone(self):
        pve = FakeCluster()
        self.apply(pve, self.bp())
        pve.by("hls-backup-1")["comment"] = "mine now"
        self.apply(pve, self.bp(enabled=False, rev=2))
        self.assertIsNotNone(pve.by("hls-backup-1"))
        self.assertIn("leaves it alone", self.s["managedBackups"]["error"])

    def test_plan_off_from_the_start_does_nothing(self):
        pve = FakeCluster()
        self.apply(pve, self.bp(enabled=False))
        self.assertEqual(pve.writes(), [])
        self.hl.apply_backup_plan(self.s, None, copy.deepcopy(pve.jobs), GUESTS, pve.run)
        self.assertEqual(pve.writes(), [])


class KeepInStep(Base):
    def test_plan_change_updates_the_managed_job(self):
        pve = FakeCluster()
        self.apply(pve, self.bp())
        self.apply(pve, self.bp(rev=2, plan=dict(PLAN, guests={"all": False, "vmids": [212, 214]}, retention={"keepLast": 5})))
        j = pve.by("hls-backup-1")
        self.assertEqual((j.get("vmid"), j.get("all"), j.get("prune-backups")), ("212,214", None, "keep-last=5"))
        self.assertTrue(any(c.startswith("pvesh set /cluster/backup/hls-backup-1") and "--delete all" in c for c in pve.cmds))

    def test_update_time_change_moves_the_skipped_run(self):
        pve = FakeCluster()
        self.apply(pve, self.bp())
        bp = self.bp(rev=2)
        bp["updateTimes"] = {"pve1": "06:30", "pve2": "07:00"}
        self.apply(pve, bp)
        self.assertEqual(pve.by("hls-backup-1")["schedule"], "0,2,4,8,10,12,14,16,18,20,22:00")

    def test_hand_edit_is_kept_until_overwritten(self):
        pve = FakeCluster()
        self.apply(pve, self.bp())
        pve.by("hls-backup-1")["schedule"] = "*/6:00"
        n = len(pve.writes())
        self.apply(pve, self.bp(rev=2, plan=dict(PLAN, mode="stop")))   # even a plan change doesn't overwrite it
        self.assertEqual(pve.writes()[n:], [])
        drift = self.s["managedBackups"]["drift"]["hls-backup-1"]
        self.assertEqual(drift["changed"]["schedule"], ["*/6:00", "0,2,6,8,10,12,14,16,18,20,22:00"])
        self.assertTrue(any("changed in Proxmox" in m for l, m in self.hl.events))
        self.apply(pve, self.bp(rev=3, plan=dict(PLAN, mode="stop"), overwrite={"hls-backup-1": drift["t"] - 1}))
        self.assertEqual(pve.by("hls-backup-1")["schedule"], "*/6:00")   # an older OK doesn't count
        self.apply(pve, self.bp(rev=4, plan=dict(PLAN, mode="stop"), overwrite={"hls-backup-1": drift["t"] + 1}))
        self.assertEqual((pve.by("hls-backup-1")["schedule"], pve.by("hls-backup-1")["mode"]), ("0,2,6,8,10,12,14,16,18,20,22:00", "stop"))
        self.assertEqual(self.s["managedBackups"]["drift"], {})

    def test_managed_job_deleted_by_hand_is_made_again(self):
        pve = FakeCluster()
        self.apply(pve, self.bp())
        pve.jobs.remove(pve.by("hls-backup-1"))
        self.apply(pve, self.bp())
        self.assertIsNotNone(pve.by("hls-backup-1"))
        self.assertTrue(any("was deleted in Proxmox" in m for l, m in self.hl.events))


class OnlyTheOwnerWrites(Base):
    def test_other_agent_never_touches_jobs(self):
        self.hl.CFG["pbs_updates"] = False
        calls = []
        self.hl.ssh = lambda cmd, *a, **k: (calls.append(cmd), (0, "[]"))[1]
        self.hl.ssh_json = lambda cmd, *a, **k: (calls.append(cmd), [])[1]
        s = {"backupPlan": self.bp(), "managedBackups": {"managed": {"hls-backup-1": {}}, "replaced": ["x"]}}
        self.hl.manage_backups(s)
        self.assertEqual(calls, [])
        self.assertEqual(self.hl.managed_report(s), {"owner": False})

    def test_owner_without_a_saved_plan_does_nothing(self):
        calls = []
        self.hl.ssh_json = lambda cmd, *a, **k: (calls.append(cmd), [])[1]
        self.hl.manage_backups({})
        self.assertEqual(calls, [])

    def test_owner_applies_and_reports_a_preview(self):
        pve = FakeCluster()
        self.hl.ssh = lambda cmd, *a, **k: pve.run(cmd)
        self.hl.ssh_json = lambda cmd, *a, **k: (copy.deepcopy(pve.jobs) if "/cluster/backup" in cmd
                                                 else [{"vmid": v, "node": n} for v, n in GUESTS.items()])
        s = {"backupPlan": self.bp(enabled=False)}
        self.hl.manage_backups(s)
        self.assertEqual(pve.writes(), [])
        pv = s["managedBackups"]["preview"]
        self.assertEqual(sorted(pv["wouldReplace"]), ["backup-a3e86d23-5112", "backup-aa3a71ea-b226"])
        self.assertEqual(pv["jobs"][0]["scheduleText"], "every 2 hours, on the hour, except 04:00")
        s["backupPlan"] = self.bp(rev=2)
        self.hl.manage_backups(s)
        self.assertIsNotNone(pve.by("hls-backup-1"))
        rep = self.hl.managed_report(s)
        self.assertEqual((rep["owner"], rep["enabled"], rep["managed"]), (True, True, ["hls-backup-1"]))


class PreUpdateBackup(Base):
    def setUp(self):
        super().setUp()
        self.cmds = []
        self.listing = []
        self.vzdump = (0, "INFO: Finished Backup of VM 112 (00:01:40)\nINFO: Backup job finished successfully")
        self.hl.ssh = self.ssh
        self.hl.ssh_json = lambda cmd, *a, **k: (self.cmds.append(cmd), self.listing)[1]
        self.hl.now_ms = lambda: 2_000_000_000_000
        s = self.hl.read_state()
        s["backupPlan"] = self.bp()
        self.hl.write_state(s)

    def ssh(self, cmd, *a, **k):
        self.cmds.append(cmd)
        return self.vzdump if "vzdump" in cmd else (0, "")

    def test_backs_up_to_the_plan_storage(self):
        self.assertEqual(self.hl.pre_update_backup(212, "WebManager (212)"), "done")
        v = [c for c in self.cmds if "vzdump 212" in c]
        self.assertEqual(len(v), 1)
        self.assertIn("--storage pbs1 --mode snapshot", v[0])
        self.assertIn("set -o pipefail", v[0])

    def test_skipped_after_a_recent_backup(self):
        self.listing = [{"vmid": 212, "ctime": (2_000_000_000_000 - 3600e3) / 1000, "size": 5e9}]
        self.assertEqual(self.hl.pre_update_backup(212, "WebManager (212)"), "fresh")
        self.assertFalse(any("vzdump 212" in c for c in self.cmds))
        # one still being written (1 byte) or older than 2 h doesn't count
        self.listing = [{"vmid": 212, "ctime": (2_000_000_000_000 - 600e3) / 1000, "size": 1},
                        {"vmid": 212, "ctime": (2_000_000_000_000 - 3 * 3600e3) / 1000, "size": 5e9}]
        self.assertEqual(self.hl.pre_update_backup(212, "WebManager (212)"), "done")

    def test_failure_warns_and_goes_on(self):
        self.vzdump = (255, "ERROR: Backup of VM 112 failed - storage pbs1 not online")
        self.assertEqual(self.hl.pre_update_backup(212, "WebManager (212)"), "failed")
        self.assertTrue(any(l == "warn" and "backup before the update failed" in m and "snapshotting and updating as usual" in m
                            for l, m in self.hl.events))

    def test_off_or_not_in_plan_does_nothing(self):
        s = self.hl.read_state()
        s["backupPlan"] = self.bp(enabled=False)
        self.hl.write_state(s)
        self.assertIsNone(self.hl.pre_update_backup(212, "x"))
        s["backupPlan"] = self.bp(plan=dict(PLAN, preUpdateBackup=False))
        self.hl.write_state(s)
        self.assertIsNone(self.hl.pre_update_backup(212, "x"))
        s["backupPlan"] = self.bp(plan=dict(PLAN, guests={"all": True, "exclude": [212]}))
        self.hl.write_state(s)
        self.assertIsNone(self.hl.pre_update_backup(212, "x"))
        self.assertEqual(self.cmds, [])

    def test_runs_before_the_snapshot_and_failure_keeps_todays_path(self):
        # Through update_container: backup, then snapshot, then install, as before.
        from test_backup_wait import FakeHost
        host = FakeHost(self.hl)
        host_ssh = host.ssh
        self.vzdump = (255, "ERROR: Backup failed")
        order = []

        def ssh(cmd, *a, **k):
            if "vzdump 212" in cmd:
                order.append("backup")
                return self.vzdump
            if cmd.startswith("pct snapshot"):
                order.append("snapshot")
            if "install --only-upgrade" in cmd:
                order.append("install")
            return host_ssh(cmd, *a, **k)
        self.hl.ssh = ssh
        r = self.hl.update_container(212, "WebManager", mode="security", nightly=True)
        self.assertEqual(order, ["backup", "snapshot", "install"])
        self.assertIn("installed", r)
        self.assertEqual(len(host.snapshots), 1)
        # an update started from the dashboard ("Update now") doesn't make the extra backup
        order.clear()
        self.hl.update_container(212, "WebManager", mode="security")
        self.assertEqual(order[:1], ["snapshot"])


if __name__ == "__main__":
    unittest.main()
