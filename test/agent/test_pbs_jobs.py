"""Backup plan, agent 1.27.0: the backup server's GC, verify and prune on the plan's datastore are timed so that none
of them runs during a plan backup run, a host's pre-update backups or another of them. Lengths come from the last 14
runs (longest plus a margin); the replaced times are put back when the plan is turned off; a clash that appears
later moves a job again; other datastores, odd schedules and hand edits are left alone; nothing is deleted.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import copy
import importlib.util
import os
import shlex
import tempfile
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")
CHI = ZoneInfo("America/Chicago")

PLAN = {"guests": {"all": True, "exclude": []}, "storage": "pbs1", "mode": "snapshot",
        "frequency": {"kind": "every", "hours": 2, "minute": 0}, "retention": None, "preUpdateBackup": True}
TIMES = {"pve1": "04:30", "pve2": "05:00"}
# The owner's backup server on Dec 13 (store1), plus a job on another datastore that must never be touched.
LIVE = [
    {"key": "gc:store1", "kind": "gc", "id": "store1", "store": "store1", "schedule": "05:15"},
    {"key": "verify:v-bda203d3-391e", "kind": "verify", "id": "v-bda203d3-391e", "store": "store1", "schedule": "06:00"},
    {"key": "prune:keep-wd8tb", "kind": "prune", "id": "keep-wd8tb", "store": "store1", "schedule": "03:30"},
    {"key": "verify:v-other", "kind": "verify", "id": "v-other", "store": "other", "schedule": "06:00"},
]


def load(tmp):
    spec = importlib.util.spec_from_file_location("hl_agent_pbs_jobs_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "agent1", "host": "192.168.1.23", "token": "t", "pbs_updates": True,
              "pbs": {"server": "192.168.1.245"}}
    hl.BASE, hl.STATE_FILE, hl.LOCK_FILE = tmp, os.path.join(tmp, "state.json"), os.path.join(tmp, ".lock")
    hl.events = []
    hl.event = lambda level, msg, s=None: hl.events.append((level, msg))
    hl.log = lambda *a, **k: None
    hl.clock = [2_000_000_000_000]
    hl.now_ms = lambda: hl.clock[0]
    return hl


class FakePBS:
    """The backup server's job schedules, changed only by the proxmox-backup-manager commands the agent runs."""

    def __init__(self, live=LIVE):
        self.live = copy.deepcopy(live)
        self.cmds = []

    def run(self, cmd):
        self.cmds.append(cmd)
        a = shlex.split(cmd)
        assert a[0] == "proxmox-backup-manager" and "delete" not in a and "remove" not in a, cmd
        if a[1] == "datastore":
            assert a[2] == "update" and a[4] == "--gc-schedule", cmd
            key, sched = f"gc:{a[3]}", a[5]
        else:
            kind = a[1].split("-")[0]
            assert a[1] in ("verify-job", "prune-job") and a[2] == "update" and a[4] == "--schedule", cmd
            key, sched = f"{kind}:{a[3]}", a[5]
        job = next(j for j in self.live if j["key"] == key)
        job["schedule"] = sched
        return 0, ""

    def sched(self, key):
        return next(j for j in self.live if j["key"] == key)["schedule"]


def ts(day, hm):
    h, m = map(int, hm.split(":"))
    return int(datetime(2026, 12, day, h, m, tzinfo=CHI).timestamp())


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hl = load(self.tmp.name)
        self.s = {}
        self.pbs = FakePBS()
        # Lengths as on Dec 13: GC 23, verify 45, prune 15; backup runs 27 minutes; pre-update windows 34 / 32.
        self.lens = {"gc:store1": 23, "verify:v-bda203d3-391e": 45, "prune:keep-wd8tb": 15, "verify:v-other": 45}

    def tearDown(self):
        self.tmp.cleanup()

    def busy(self, plan=PLAN, times=TIMES, backup=27, pre=None):
        return self.hl.plan_busy(plan, times, backup, pre or {"pve1": 34, "pve2": 32})

    def arrange(self, plan=PLAN, busy=None, lens=None):
        return self.hl.arrange_pbs_jobs(self.s, plan, "store1", copy.deepcopy(self.pbs.live), lens or self.lens,
                                        busy or self.busy(plan), self.pbs.run)

    def take_events(self):
        ev, self.hl.events[:] = list(self.hl.events), []
        return ev


class Lengths(Base):
    def test_longest_of_the_last_14_plus_a_margin(self):
        w = self.hl.run_window_min
        self.assertEqual(w([1644, 1560, 1700], 60), 44)           # 28.3 min + 15
        self.assertEqual(w([7200], 60), 150)                      # 120 min + 25 %
        self.assertEqual(w([], 30), 45)                           # nothing known: the default, with the margin
        self.assertEqual(w([60] * 14 + [99999], 30), 16)          # only the newest 14 count

    def test_job_lengths_from_the_backup_server_tasks(self):
        tasks = {
            "garbage_collection": [{"worker_id": "store1", "starttime": 1000 * i, "endtime": 1000 * i + 240 + i} for i in range(20)]
            + [{"worker_id": "other", "starttime": 5, "endtime": 99999}],
            "verificationjob": [{"worker_id": "store1:v-bda203d3-391e", "starttime": 10, "endtime": 10 + 1680}],
            "prunejob": [{"worker_id": "store1", "starttime": 10, "endtime": 10}, {"worker_id": "store1", "starttime": 20}],
        }
        lens = self.hl.pbs_job_lengths([j for j in LIVE if j["store"] == "store1"], tasks)
        # GC: the newest 14 (i = 6..19, longest 259 s) -> 4.3 min + 15 = 20; the other store's huge run is ignored.
        self.assertEqual(lens, {"gc:store1": 20, "verify:v-bda203d3-391e": 43, "prune:keep-wd8tb": 15})

    def test_backup_run_lengths_group_hosts_by_slot_and_skip_other_backups(self):
        tasks = {
            "pve1": [{"starttime": ts(13, "22:00") + 5, "endtime": ts(13, "22:07") + 39},
                    {"starttime": ts(13, "20:00") + 5, "endtime": ts(13, "20:07") + 19},
                    {"starttime": ts(13, "04:31"), "endtime": ts(13, "05:30")}],       # a pre-update backup: not a plan run
            "pve2": [{"starttime": ts(13, "22:00") + 5, "endtime": ts(13, "22:11") + 43},
                     {"starttime": ts(13, "20:00") + 4, "endtime": ts(13, "20:08") + 53}],
        }
        starts, _ = self.hl.plan_run_minutes(PLAN, TIMES)
        longest, per = self.hl.backup_run_lengths(tasks, starts, CHI)
        self.assertEqual(longest, 11 * 60 + 43)
        self.assertEqual(per, {"pve1": 7 * 60 + 39, "pve2": 11 * 60 + 43})
        self.assertEqual(self.hl.backup_run_lengths({}, starts, CHI), (None, {}))


class PickTimes(Base):
    def test_todays_schedule_from_real_lengths(self):
        rep = self.arrange()
        self.assertEqual(self.pbs.sched("prune:keep-wd8tb"), "03:30")          # free: keeps its time
        self.assertEqual(self.pbs.sched("gc:store1"), "04:00")                 # was in pve2's pre-update backups
        self.assertEqual(self.pbs.sched("verify:v-bda203d3-391e"), "06:30")    # started with the 06:00 backup
        self.assertEqual(self.pbs.sched("verify:v-other"), "06:00")            # another datastore: never touched
        self.assertEqual(self.take_events(), [
            ("info", "Backup plan: moved garbage collection on store1 from 05:15 to 04:00 (clear of pve2's pre-update backups at 05:00)"),
            ("info", "Backup plan: moved verify job v-bda203d3-391e from 06:00 to 06:30 (clear of the backups at 06:00)"),
        ])
        self.assertEqual({r["key"]: r["time"] for r in rep["jobs"]},
                         {"gc:store1": "04:00", "prune:keep-wd8tb": "03:30", "verify:v-bda203d3-391e": "06:30"})
        self.assertEqual(self.s["managedBackups"]["pbsTimes"]["gc:store1"]["orig"], "05:15")
        # Nothing clashes any more: a second pass changes nothing and logs nothing.
        n = len(self.pbs.cmds)
        self.arrange()
        self.assertEqual((len(self.pbs.cmds), self.take_events()), (n, []))

    def test_no_window_overlaps_another(self):
        self.arrange()
        busy = self.busy()
        wins = [(self.hl._hm(self.pbs.sched(k)), self.lens[k]) for k in ("gc:store1", "verify:v-bda203d3-391e", "prune:keep-wd8tb")]
        for i, (a, al) in enumerate(wins):
            for b in busy:
                self.assertFalse(self.hl.windows_clash(a, al, b["start"], b["len"]), (a, b))
            for bb, bl in wins[i + 1:]:
                self.assertFalse(self.hl.windows_clash(a, al, bb, bl))

    def test_longer_runs_pick_later_free_times(self):
        lens = dict(self.lens, **{"verify:v-bda203d3-391e": 60})
        self.arrange(busy=self.busy(backup=40), lens=lens)
        self.assertEqual(self.pbs.sched("verify:v-bda203d3-391e"), "06:45")    # backups now take until 06:40

    def test_nothing_free_leaves_the_job_and_warns_once(self):
        plan = dict(PLAN, frequency={"kind": "every", "hours": 1, "minute": 0}, preUpdateBackup=False)
        rep = self.arrange(plan=plan, busy=self.busy(plan, times={}, backup=50))   # 10 minutes free an hour
        self.assertEqual(self.pbs.cmds, [])
        self.assertTrue(any("No free time for verify job" in n for n in rep["notes"]))
        self.assertEqual(sum(1 for lv, _ in self.take_events() if lv == "warn"), 3)
        self.arrange(plan=plan, busy=self.busy(plan, times={}, backup=50))
        self.assertEqual(self.take_events(), [])

    def test_a_time_set_on_the_backups_page_is_used(self):
        plan = dict(PLAN, pbsTimes={"verify:v-bda203d3-391e": "07:00"})
        self.arrange(plan=plan)
        self.assertEqual(self.pbs.sched("verify:v-bda203d3-391e"), "07:00")
        self.assertIn(("info", "Backup plan: moved verify job v-bda203d3-391e from 06:00 to 07:00 (the time set on the Backups page)"),
                      self.take_events())

    def test_a_time_set_on_the_backups_page_wins_over_an_automatic_one(self):
        plan = dict(PLAN, pbsTimes={"gc:store1": "03:30"})   # where prune runs now: prune moves, GC gets 03:30
        self.arrange(plan=plan)
        self.assertEqual(self.pbs.sched("gc:store1"), "03:30")
        self.assertNotEqual(self.pbs.sched("prune:keep-wd8tb"), "03:30")
        self.assertTrue(any("moved prune job keep-wd8tb from 03:30" in m and "garbage collection on store1" in m
                            for _, m in self.take_events()))

    def test_weekday_part_is_kept_and_odd_schedules_are_left_alone(self):
        self.pbs = FakePBS([dict(LIVE[1], schedule="sat 06:00"), dict(LIVE[0], schedule="*:0/30")])
        rep = self.arrange()
        self.assertEqual(self.pbs.sched("verify:v-bda203d3-391e"), "sat 06:30")
        self.assertEqual(self.pbs.sched("gc:store1"), "*:0/30")
        self.assertTrue(any("not once a day" in n for n in rep["notes"]))
        self.assertEqual(self.hl.daily_time("daily"), ("", 0))
        self.assertIsNone(self.hl.daily_time("2,14:00"))

    def test_preview_changes_nothing(self):
        rep = self.hl.arrange_pbs_jobs(self.s, PLAN, "store1", copy.deepcopy(self.pbs.live), self.lens, self.busy(), None)
        self.assertEqual((self.pbs.cmds, self.take_events()), ([], []))
        self.assertEqual({r["key"]: r.get("wouldBe") for r in rep["jobs"]},
                         {"gc:store1": "04:00", "prune:keep-wd8tb": None, "verify:v-bda203d3-391e": "06:30"})
        self.assertNotIn("pbsTimes", self.s.get("managedBackups", {}))


class ClashLater(Base):
    def test_update_time_change_moves_a_job_again(self):
        self.arrange()
        self.take_events()
        times = dict(TIMES, pve1="03:30")   # pve1's updates now start at 03:30: prune and GC are in the way
        self.arrange(busy=self.busy(times=times))
        ev = self.take_events()
        self.assertTrue(any(m.startswith("Backup plan: moved prune job keep-wd8tb from 03:30 to") for _, m in ev), ev)
        self.assertNotEqual(self.pbs.sched("prune:keep-wd8tb"), "03:30")
        # The time to put back is still the one from before the plan.
        self.assertEqual(self.s["managedBackups"]["pbsTimes"]["prune:keep-wd8tb"]["orig"], "03:30")
        self.assertEqual(self.s["managedBackups"]["pbsTimes"]["gc:store1"]["orig"], "05:15")

    def test_frequency_change_moves_a_job_again(self):
        self.arrange()
        self.take_events()
        plan = dict(PLAN, frequency={"kind": "every", "hours": 2, "minute": 30})   # backups at 06:30 now
        self.arrange(plan=plan)
        ev = self.take_events()
        self.assertTrue(any("moved verify job v-bda203d3-391e from 06:30" in m and "the backups at 06:30" in m for _, m in ev), ev)

    def test_longer_job_moves_again(self):
        self.arrange()
        self.take_events()
        self.arrange(lens=dict(self.lens, **{"gc:store1": 40}))   # GC now runs into pve1's 04:30 window
        ev = self.take_events()
        self.assertTrue(any(m.startswith("Backup plan: moved garbage collection on store1 from 04:00") for _, m in ev), ev)

    def test_plan_moving_to_another_datastore_puts_the_old_times_back(self):
        self.arrange()
        self.take_events()
        self.hl.arrange_pbs_jobs(self.s, PLAN, "other", copy.deepcopy(self.pbs.live), self.lens, self.busy(), self.pbs.run)
        self.assertEqual((self.pbs.sched("gc:store1"), self.pbs.sched("verify:v-bda203d3-391e")), ("05:15", "06:00"))
        ev = self.take_events()
        self.assertIn(("info", "Backup plan (the plan writes to another datastore now): put garbage collection on store1 back from 04:00 to 05:15"), ev)
        self.assertEqual(sorted(self.s["managedBackups"]["pbsTimes"]), ["verify:v-other"])   # now on the plan's datastore

    def test_hand_edit_on_the_backup_server_is_left_alone(self):
        self.arrange()
        self.take_events()
        next(j for j in self.pbs.live if j["key"] == "verify:v-bda203d3-391e")["schedule"] = "09:00"
        n = len(self.pbs.cmds)
        self.arrange(lens=dict(self.lens, **{"verify:v-bda203d3-391e": 200}))
        self.assertEqual(len(self.pbs.cmds), n)
        self.assertEqual(self.take_events(), [("warn", "Backup plan: verify job v-bda203d3-391e was changed on the backup server (now 09:00); it is left as it is")])
        self.arrange()
        self.assertEqual(self.take_events(), [])


class TurnOff(Base):
    def test_puts_the_replaced_times_back(self):
        self.arrange()
        self.take_events()
        done = self.hl.restore_pbs_jobs(self.s, copy.deepcopy(self.pbs.live), self.pbs.run)
        self.assertEqual(sorted(done), ["gc:store1", "verify:v-bda203d3-391e"])
        self.assertEqual([self.pbs.sched(j["key"]) for j in LIVE], ["05:15", "06:00", "03:30", "06:00"])
        self.assertEqual(sorted(self.take_events()), [
            ("info", "Backup plan off: put garbage collection on store1 back from 04:00 to 05:15"),
            ("info", "Backup plan off: put verify job v-bda203d3-391e back from 06:30 to 06:00"),
        ])
        self.assertEqual(self.s["managedBackups"]["pbsTimes"], {})

    def test_a_time_changed_by_hand_is_not_put_back(self):
        self.arrange()
        next(j for j in self.pbs.live if j["key"] == "gc:store1")["schedule"] = "02:45"
        self.take_events()
        self.hl.restore_pbs_jobs(self.s, copy.deepcopy(self.pbs.live), self.pbs.run)
        self.assertEqual(self.pbs.sched("gc:store1"), "02:45")
        self.assertEqual(self.pbs.sched("verify:v-bda203d3-391e"), "06:00")
        self.assertIn(("warn", "Backup plan off: garbage collection on store1 was changed on the backup server (now 02:45), "
                               "so it is left as it is instead of going back to 05:15"), self.take_events())

    def test_failed_restore_is_kept_for_the_next_try(self):
        self.arrange()
        self.hl.restore_pbs_jobs(self.s, copy.deepcopy(self.pbs.live), lambda c: (1, "connection refused"))
        self.assertEqual(sorted(self.s["managedBackups"]["pbsTimes"]), ["gc:store1", "verify:v-bda203d3-391e"])


class OwnerLoop(Base):
    """manage_backups on the owner: the whole path with the backup server and Proxmox faked."""

    def setUp(self):
        super().setUp()
        self.pve_jobs = []
        hl = self.hl
        hl.host_zone = lambda: CHI
        hl.ssh = lambda cmd, *a, **k: (0, "")
        hl.pbs_ssh = lambda cmd, *a, **k: self.pbs.run(cmd)

        def ssh_json(cmd, *a, **k):
            if cmd.startswith("pvesh get /storage/pbs1"):
                return {"type": "pbs", "server": "192.168.1.245", "datastore": "store1"}
            if "/cluster/backup" in cmd:
                return copy.deepcopy(self.pve_jobs)
            if "/cluster/resources" in cmd:
                return [{"vmid": 200, "node": "pve1"}, {"vmid": 203, "node": "pve2"}, {"vmid": 899, "node": "pve2", "template": 1}]
            if "/tasks" in cmd:
                node = cmd.split("/")[2]
                return [{"starttime": ts(13, "22:00"), "endtime": ts(13, "22:00") + (700 if node == "pve2" else 450)}]
            raise AssertionError(cmd)
        hl.ssh_json = ssh_json

        def pbs_api(path, timeout=10):
            if path == "config/datastore":
                return [{"name": j["id"], "gc-schedule": j["schedule"]} for j in self.pbs.live if j["kind"] == "gc"]
            if path.startswith("admin/"):
                kind = path.split("/")[1]
                return [{"id": j["id"], "store": j["store"], "schedule": j["schedule"]} for j in self.pbs.live if j["kind"] == kind]
            if path == "nodes/localhost/time":
                return {"timezone": "America/Chicago\n"}
            if path.startswith("nodes/localhost/tasks?typefilter=verificationjob"):
                return [{"worker_id": "store1:v-bda203d3-391e", "starttime": 1, "endtime": 1 + 1700}]
            if path.startswith("nodes/localhost/tasks?typefilter=garbage_collection"):
                return [{"worker_id": "store1", "starttime": 1, "endtime": 1 + 274}]
            return []
        hl.pbs_api = pbs_api

    def bp(self, enabled, rev):
        return {"enabled": enabled, "rev": rev, "plan": PLAN, "updateTimes": TIMES, "overwrite": {},
                "updateLengths": {"pve1": 624000, "pve2": 314000}}

    def test_on_moves_off_puts_back_and_reports(self):
        s = {"backupPlan": self.bp(False, 1)}
        self.hl.manage_backups(s)
        self.assertEqual(self.pbs.cmds, [])                             # off: a preview only
        rep = self.hl.managed_report(s)
        self.assertEqual({j["key"]: j.get("wouldBe") for j in rep["pbs"]["jobs"]}["verify:v-bda203d3-391e"], "06:30")
        self.assertEqual(rep["preview"]["templates"], [899])
        s["backupPlan"] = self.bp(True, 2)
        s["slow"] = {"t": 123}
        self.hl.manage_backups(s)
        self.assertEqual((self.pbs.sched("gc:store1"), self.pbs.sched("verify:v-bda203d3-391e")), ("04:00", "06:30"))
        self.assertEqual(s["slow"]["t"], 0)                             # pages get the new times on the next report
        self.assertNotIn("moved", s["managedBackups"]["pbs"])
        s["slow"]["t"] = 456
        real_apply, self.hl.apply_backup_plan = self.hl.apply_backup_plan, lambda *a, **k: []   # Proxmox side unchanged
        self.hl.manage_backups(s)                                       # nothing moved: no extra refresh
        self.hl.apply_backup_plan = real_apply
        self.assertEqual(s["slow"]["t"], 456)
        rep = self.hl.managed_report(s)
        self.assertEqual(rep["pbsTimes"]["gc:store1"], {"orig": "05:15", "set": "04:00"})
        self.assertEqual(rep["pbs"]["backupLen"], 27)                   # 700 s + 15 min
        self.assertEqual(rep["pbs"]["preLens"], {"pve1": 33, "pve2": 32})
        s["backupPlan"] = self.bp(False, 3)
        self.hl.manage_backups(s)
        self.assertEqual([self.pbs.sched(j["key"]) for j in LIVE], ["05:15", "06:00", "03:30", "06:00"])
        self.assertEqual(s["slow"]["t"], 0)
        self.assertEqual(self.hl.managed_report(s)["pbsTimes"], {})

    def test_plan_on_another_storage_touches_nothing(self):
        self.hl.ssh_json = lambda cmd, *a, **k: ({"type": "dir"} if "/storage/" in cmd else [])
        s = {"backupPlan": self.bp(True, 1)}
        self.hl.manage_backups(s)
        self.assertEqual(self.pbs.cmds, [])
        self.assertIn("not a backup server", self.hl.managed_report(s)["pbs"]["notes"][0])


class Other(Base):
    def test_plan_job_repeats_missed_runs(self):
        jobs, _ = self.hl.plan_jobs(PLAN, TIMES, {200: "pve1"})
        self.assertEqual(jobs[0]["fields"]["repeat-missed"], "1")

    def test_backups_read_again_soon_after_a_scheduled_run(self):
        t0 = 1_000_000_000_000
        slow = {"t": t0, "jobs": [{"enabled": True, "source": "cluster", "runs24": [t0 + 60e3], "nextRuns": [t0 + 60e3]},
                                  {"enabled": False, "source": "cluster", "runs24": [t0 + 1000]}]}
        self.assertFalse(self.hl.backup_ran_since(slow, t0 + 10 * 60e3))
        self.assertTrue(self.hl.backup_ran_since(slow, t0 + 16 * 60e3))
        self.assertFalse(self.hl.backup_ran_since(dict(slow, t=t0 + 16 * 60e3), t0 + 20 * 60e3))


if __name__ == "__main__":
    unittest.main()
