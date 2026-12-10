"""Backup schedules on the Backups page (agent 1.25.0): plain words, next runs (Proxmox's next-run first, the
parser for the rest, nothing guessed when a form can't be read), runs for the 24-hour timeline, backups made
outside Proxmox's job list (vzdump.cron, cron, systemd timers), and PBS backups still being written.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import os
import unittest
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")
CHI = ZoneInfo("America/Chicago")


def load():
    spec = importlib.util.spec_from_file_location("hl_agent_schedule_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.log = lambda *a, **k: None
    hl.CFG = {"backup_wait_min": 30}
    return hl


def chi(t_ms):
    return datetime.fromtimestamp(t_ms / 1000, CHI).strftime("%a %m-%d %H:%M")


class Words(unittest.TestCase):
    def setUp(self):
        self.hl = load()

    def words(self, ev):
        return self.hl.describe_calendar(self.hl.parse_calendar(ev))

    def test_forms(self):
        cases = {"*/2:00": "every 2 hours, on the hour", "*/2:30": "every 2 hours at :30",
                 "1/2:00": "every 2 hours from 01:00", "*/6:15": "every 6 hours at :15", "hourly": "every hour, on the hour",
                 "04:30": "daily at 04:30", "daily": "daily at 00:00", "01:00,13:00": None,
                 "1,13:00": "daily at 01:00, 13:00", "sat,sun 03:15": "on weekends at 03:15",
                 "mon..fri 02:00": "on weekdays (Mon–Fri) at 02:00", "mon,wed,fri 21:00": "on Mon, Wed, Fri at 21:00",
                 "sun 03:05": "on Sun at 03:05", "*/15": "every 15 minutes",
                 "*-1..7 15:00": "on day 1–7 of the month at 15:00", "weekly": "on Mon at 00:00",
                 "mon..fri */2:00": "every 2 hours, on the hour, on weekdays (Mon–Fri)"}
        for ev, want in cases.items():
            self.assertEqual(self.words(ev), want, ev)

    def test_irregular_is_none(self):
        self.assertIsNone(self.words("3,7,8,9,11,15,20:00"))
        self.assertIsNone(self.hl.describe_calendar(None))


class NextRuns(unittest.TestCase):
    def setUp(self):
        self.hl = load()
        self.now = datetime(2026, 12, 10, 12, 10, tzinfo=timezone.utc)   # 06:10 Chicago

    def test_every_two_hours_proxmox_first(self):
        first = int(datetime(2026, 12, 10, 8, 0, tzinfo=CHI).timestamp() * 1000)
        info = self.hl.schedule_info("*/2:00", CHI, first=first, now=self.now)
        self.assertEqual(info["scheduleText"], "every 2 hours, on the hour")
        self.assertEqual([chi(t) for t in info["nextRuns"][:5]],
                         ["Thu 12-10 08:00", "Thu 12-10 10:00", "Thu 12-10 12:00", "Thu 12-10 14:00", "Thu 12-10 16:00"])
        self.assertEqual(info["tz"], "America/Chicago")
        # the timeline: the run that just went (06:00, within 30 min) and the next 26 h
        self.assertEqual(chi(info["runs24"][0]), "Thu 12-10 06:00")
        self.assertEqual(chi(info["runs24"][-1]), "Fri 12-11 08:00")
        self.assertEqual(len(info["runs24"]), 14)

    def test_hhmm_daily_and_weekdays(self):
        self.assertEqual([chi(t) for t in self.hl.schedule_info("21:30", CHI, now=self.now)["nextRuns"][:2]],
                         ["Thu 12-10 21:30", "Fri 12-11 21:30"])
        self.assertEqual([chi(t) for t in self.hl.schedule_info("daily", CHI, now=self.now)["nextRuns"][:2]],
                         ["Fri 12-11 00:00", "Sat 12-12 00:00"])
        self.assertEqual([chi(t) for t in self.hl.schedule_info("sat,sun 03:15", CHI, now=self.now)["nextRuns"][:3]],
                         ["Sat 12-12 03:15", "Sun 12-13 03:15", "Sat 12-19 03:15"])
        self.assertEqual([chi(t) for t in self.hl.schedule_info("mon..fri 02:00", CHI, now=self.now)["nextRuns"][:3]],
                         ["Fri 12-11 02:00", "Mon 12-14 02:00", "Tue 12-15 02:00"])

    def test_host_zone_wins_over_this_machines(self):
        # The connector (or CI runner) may be in another zone than the Proxmox host: the host's zone counts.
        real = self.hl.zone
        self.hl.zone = lambda name=None: real(name) if name else ZoneInfo("UTC")
        info = self.hl.schedule_info("21:30", CHI, now=self.now)
        self.assertEqual(info["tz"], "America/Chicago")
        self.assertEqual(chi(info["nextRuns"][0]), "Thu 12-10 21:30")

    def test_unreadable_only_proxmox_next_run(self):
        first = 1_797_000_000_000
        info = self.hl.schedule_info("mon..fri 8..17,22:0/15 extra", CHI, first=first, now=self.now)
        self.assertEqual(info["nextRuns"], [first])
        self.assertEqual(info["runs24"], [])
        self.assertIsNone(info["scheduleText"])
        self.assertFalse(info["parsed"])
        self.assertEqual(self.hl.schedule_info("??", CHI, now=self.now)["nextRuns"], [])

    def test_systemd_calendar_with_zone(self):
        info = self.hl.schedule_info("*-*-* 01:15:00 America/Chicago", ZoneInfo("UTC"), now=self.now)
        self.assertEqual(info["scheduleText"], "daily at 01:15")
        self.assertEqual(chi(info["nextRuns"][0]), "Fri 12-11 01:15")


class Makers(unittest.TestCase):
    PROBE = """== vzdump.cron
0 3 * * 6 root vzdump 101 102 --mode snapshot --storage local --quiet 1
== cron
/etc/cron.d/extra:30 2 * * * root proxmox-backup-client backup etc.pxar:/etc --repository x
crontab:15 */4 * * * /usr/bin/vzdump 105 --storage HOLY
== timers
T\thost-config-backup.timer\t*-*-* 01:15:00 America/Chicago\t1796973636\t@1796887415\t@1796887419\tsuccess\thost-config-backup.service\t/usr/local/sbin/host-config-backup
== jobstate
vzdump-backup-a3e86d23-5112\t{"msg":"OK","state":"stopped","upid":"UPID:GOD:00131256:014E751E:6B1A9446:vzdump::root@pam:"}
== end
"""

    def setUp(self):
        self.hl = load()
        self.now = datetime(2026, 12, 10, 12, 10, tzinfo=timezone.utc)

    def test_upid_start_on_both_kinds_of_server(self):
        # Proxmox VE: start time is field 4. The backup server has its task number there and the start in field 5
        # (read as field 4 it showed prune/verify jobs as last run in 1970, taking 57 years).
        self.assertEqual(self.hl.upid_start("UPID:GOD:00131256:014E751E:6B1A9446:vzdump::root@pam:"), 0x6B1A9446 * 1000)
        self.assertEqual(self.hl.upid_start("UPID:GOD:00131256:014E751E:6B1A9446:vzdump:212:root@pam:"), 0x6B1A9446 * 1000)
        self.assertEqual(self.hl.upid_start("UPID:holy:000003D6:00000452:000001B2:6B1C7E08:prunejob:WD\\x2d8tb:root@pam:"),
                         0x6B1C7E08 * 1000)
        self.assertEqual(self.hl.upid_start("UPID:holy:000003D6:00000452:000001C0:6B1C8C20:verificationjob:v\\x2dbda203d3\\x2d391e:root@pam:"),
                         0x6B1C8C20 * 1000)
        self.assertIsNone(self.hl.upid_start("nonsense"))

    def test_parse_and_list(self):
        mk = self.hl.parse_makers(self.PROBE)
        self.assertEqual(mk["jobstate"], {"backup-a3e86d23-5112": "UPID:GOD:00131256:014E751E:6B1A9446:vzdump::root@pam:"})
        self.assertEqual(self.hl.upid_start(mk["jobstate"]["backup-a3e86d23-5112"]), 0x6B1A9446 * 1000)
        out = self.hl.other_backup_makers(mk, CHI, {101: "dns", 105: "web"}, now=self.now)
        by = {o["source"]: o for o in out if o["source"] != "cron"}
        old = by["vzdump.cron"]
        self.assertEqual((old["scheduleText"], old["covers"], old["storage"], old["mode"]),
                         ("on Sat at 03:00", [101, 102], "local", "snapshot"))
        self.assertEqual(old["coverNames"], {"101": "dns"})
        self.assertTrue(old["command"].startswith("vzdump 101"))      # the user column is not part of it
        crons = [o for o in out if o["source"] == "cron"]
        self.assertEqual(sorted(o["scheduleText"] for o in crons), ["daily at 02:30", "every 4 hours at :15"])
        t = by["timer"]
        self.assertEqual((t["scheduleText"], t["where"]), ("daily at 01:15", "host-config-backup.timer"))
        self.assertEqual(t["nextRuns"][0], 1796973636000)            # systemd's own next elapse first
        self.assertEqual(t["lastRun"], {"t": 1796887415000, "end": 1796887419000, "status": "OK"})

    def test_cron_forms(self):
        self.assertIsNone(self.hl.parse_cron("0 3 1 * 1 root vzdump 1"))       # day-of-month OR weekday
        spec, cmd = self.hl.parse_cron("@daily vzdump 7")
        self.assertEqual(self.hl.describe_calendar(spec), "daily at 00:00")
        spec, _ = self.hl.parse_cron("0 2 * * 0,6 root x")
        self.assertEqual(spec["wd"], frozenset({5, 6}))                       # cron 0 = Sunday


class Unfinished(unittest.TestCase):
    def test_backup_being_written_is_not_the_last_one(self):
        hl = load()
        items = [{"vmid": 220, "ctime": 100, "size": 18237601497, "verification": {"state": "ok"}},
                 {"vmid": 220, "ctime": 200, "size": 1},          # PBS listing of the backup running now
                 {"vmid": 212, "ctime": 210}]                     # no size at all
        done, running = hl.split_unfinished(items)
        self.assertEqual([b["ctime"] for b in done], [100])
        self.assertEqual(running, {220: 200000, 212: 210000})


if __name__ == "__main__":
    unittest.main()
