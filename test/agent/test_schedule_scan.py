"""Every timed job for the Schedule tab (agent 1.26.0): systemd timers (list-timers + systemctl show, with and without
--timestamp=unix and JSON), the journal's last runs, cron entries (crontab, /etc/crontab and /etc/cron.d user columns,
@daily and @reboot forms, run-parts folders, anacron), the container scan with its timeout, redaction of secrets,
and the size cap on what a report carries.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import json
import os
import unittest
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")
CHI = ZoneInfo("America/Chicago")
# Thu 2026-12-10 12:00 America/Chicago
NOW = int(datetime(2026, 12, 10, 12, 0, tzinfo=CHI).timestamp() * 1000)


def load():
    spec = importlib.util.spec_from_file_location("hl_agent_schedule_scan_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.log = lambda *a, **k: None
    hl.CFG = {"site_urls": ["https://a.example", "https://b.example"], "self_vmid": 200}
    return hl


def us(dt):
    return int(dt.timestamp() * 1_000_000)


def chi_hm(t_ms):
    return datetime.fromtimestamp(t_ms / 1000, CHI).strftime("%a %H:%M")


def jline(unit, mid, dt, result=None):
    d = {"__REALTIME_TIMESTAMP": str(us(dt)), "UNIT": unit, "MESSAGE_ID": mid}
    if result:
        d["JOB_RESULT"] = result
    return json.dumps(d)


START, DONE, FAIL = "7d4958e842da4a758f6c1cdc7b36dcc5", "39f53479d3a045ac8e11786248231fbf", "be02cf6855d2428ba40df7e9d022f03d"
D = lambda day, h, m, s=0: datetime(2026, 12, day, h, m, s, tzinfo=CHI)

TIMERS_JSON = json.dumps([
    {"next": us(D(10, 18, 3)), "left": 0, "last": us(D(10, 6, 12)), "passed": 0, "unit": "apt-daily.timer", "activates": "apt-daily.service"},
    {"next": us(D(11, 9, 40)), "left": 0, "last": us(D(10, 9, 40)), "passed": 0, "unit": "systemd-tmpfiles-clean.timer", "activates": "systemd-tmpfiles-clean.service"},
])

PROBE_HOST = f"""== tz
America/Chicago
== now
{NOW // 1000}
== timers-json
{TIMERS_JSON}
== timers
-- apt-daily.timer apt-daily.service
TimersCalendar={{ OnCalendar=*-*-* 6,18:00:00 ; next_elapse=@{us(D(10, 18, 0)) // 1_000_000} }}
TimersMonotonic=
NextElapseUSecRealtime=@{us(D(10, 18, 3)) // 1_000_000}
LastTriggerUSec=@{us(D(10, 6, 12)) // 1_000_000}
RandomizedDelayUSec=12h
Persistent=yes
UnitFileState=enabled
ActiveState=active
Description=Daily apt download activities
--- apt-daily.service
ExecStart={{ path=/usr/lib/apt/apt.systemd.daily ; argv[]=/usr/lib/apt/apt.systemd.daily update ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }}
ExecMainStartTimestamp=@{us(D(10, 6, 12)) // 1_000_000}
ExecMainExitTimestamp=@{us(D(10, 6, 13)) // 1_000_000}
Result=success
Description=Daily apt download activities
User=
-- systemd-tmpfiles-clean.timer systemd-tmpfiles-clean.service
TimersCalendar=
TimersMonotonic={{ OnBootUSec=15min ; next_elapse=0 }} {{ OnUnitActiveUSec=1d ; next_elapse=2d 1h }}
NextElapseUSecRealtime=
LastTriggerUSec=@{us(D(10, 9, 40)) // 1_000_000}
RandomizedDelayUSec=0
UnitFileState=static
ActiveState=active
Description=Daily Cleanup of Temporary Directories
--- systemd-tmpfiles-clean.service
ExecStart={{ path=/usr/bin/systemd-tmpfiles ; argv[]=/usr/bin/systemd-tmpfiles --clean ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }}
Result=success
Description=Cleanup of Temporary Directories
-- pbs-push.timer pbs-push.service
TimersCalendar={{ OnCalendar=*-*-* 01:15:00 UTC ; next_elapse=n/a }}
TimersMonotonic=
NextElapseUSecRealtime=
LastTriggerUSec=n/a
RandomizedDelayUSec=0
UnitFileState=enabled
ActiveState=active
Description=Push host config to PBS
--- pbs-push.service
ExecStart={{ path=/usr/local/bin/push.sh ; argv[]=/usr/bin/env PBS_PASSWORD=hunter2hunter2 proxmox-backup-client backup etc.pxar:/etc --repository root@pam@10.0.0.5:store ; ignore_errors=no ; start_time=[n/a] }}
Result=success
Description=Push host config to PBS
-- odd.timer odd.service
TimersCalendar={{ OnCalendar=*-*-* 03:00:30 ; next_elapse=Fri 2026-12-11 03:00:30 CST }}
TimersMonotonic=
NextElapseUSecRealtime=Fri 2026-12-11 03:00:30 CST
LastTriggerUSec=n/a
RandomizedDelayUSec=0
UnitFileState=disabled
ActiveState=inactive
Description=Odd seconds
--- odd.service
ExecStart={{ path=/bin/true ; argv[]=/bin/true ; ignore_errors=no ; start_time=[n/a] }}
== journal
{jline("apt-daily.service", START, D(9, 6, 5))}
{jline("apt-daily.service", DONE, D(9, 6, 6), "done")}
{jline("apt-daily.service", START, D(9, 18, 1))}
{jline("apt-daily.service", FAIL, D(9, 18, 2), "failed")}
{jline("apt-daily.service", START, D(10, 6, 12))}
{jline("apt-daily.service", DONE, D(10, 6, 13), "done")}
== cron
crontab:# m h dom mon dow command
crontab:MAILTO=root
crontab:30 2 * * * /usr/local/bin/backup-db.sh --password=S3cretPass >/dev/null 2>&1
crontab:@daily curl -fsS -u admin:p4ssw0rd https://hc.example.com/ping/abc
/etc/crontab:SHELL=/bin/sh
/etc/crontab:17 *	* * *	root	cd / && run-parts --report /etc/cron.hourly
/etc/crontab:25 6	* * *	root	test -x /usr/sbin/anacron || {{ cd / && run-parts --report /etc/cron.daily; }}
/etc/crontab:47 6	* * 7	root	test -x /usr/sbin/anacron || {{ cd / && run-parts --report /etc/cron.weekly; }}
/etc/cron.d/certbot:0 */12 * * * root test -x /usr/bin/certbot -a \\! -d /run/systemd/system && perl -e 'sleep int(rand(43200))' && certbot -q renew
/etc/cron.d/e2scrub_all:30 3 * * 0 root test -e /run/systemd/system || SERVICE_MODE=1 /usr/lib/x86_64-linux-gnu/e2fsprogs/e2scrub_all_cron
/etc/cron.d/hourly-thing:@hourly www-data php /var/www/cron.php
/etc/cron.d/boot:@reboot root /usr/local/bin/at-boot.sh
/etc/cron.d/weird:0 5 1 * mon root /usr/local/bin/first-or-monday.sh
== crondirs
D\t/etc/cron.hourly\t\t
D\t/etc/cron.daily\tapt-compat dpkg logrotate man-db \t20261210
D\t/etc/cron.weekly\tman-db \t20261206
anacron
== cronlog
{NOW // 1000 - 86400 * 2} pve CRON[111]: (root) CMD (/usr/local/bin/backup-db.sh --password=S3cretPass >/dev/null 2>&1)
{NOW // 1000 - 86400} pve CRON[222]: (root) CMD (/usr/local/bin/backup-db.sh --password=S3cretPass >/dev/null 2>&1)
{NOW // 1000 - 3600} pve CRON[333]: (root) CMD (cd / && run-parts --report /etc/cron.hourly)
== end
"""


class Probe(unittest.TestCase):
    def setUp(self):
        self.hl = load()
        self.rows, self.tz = self.hl.scan_rows(PROBE_HOST, {"key": "host", "kind": "host", "where": "GOD", "host": "GOD"}, NOW)
        self.by = {r["id"].split("|", 1)[1]: r for r in self.rows}

    def test_zone_and_all_rows(self):
        self.assertEqual(self.tz, "America/Chicago")
        ids = set(self.by)
        for want in ("timer:apt-daily.timer", "timer:systemd-tmpfiles-clean.timer", "timer:pbs-push.timer", "timer:odd.timer",
                     "crondir:/etc/cron.daily", "crondir:/etc/cron.weekly", "crondir:/etc/cron.hourly"):
            self.assertIn(want, ids)
        # the run-parts lines of /etc/crontab are shown as their folders, not as rows of their own
        self.assertFalse(any("run-parts" in (r.get("name") or "") and r["type"] == "cron" for r in self.rows))

    def test_calendar_timer_with_random_delay_and_history(self):
        r = self.by["timer:apt-daily.timer"]
        self.assertEqual(r["kind"], "timer")
        self.assertEqual(r["service"], "apt-daily.service")
        self.assertTrue(r["enabled"])
        self.assertEqual(r["scheduleText"], "daily at 06:00, 18:00, plus up to 12 hours random delay")
        self.assertEqual(r["schedule"], "*-*-* 6,18:00:00")
        self.assertEqual(r["command"], "/usr/lib/apt/apt.systemd.daily update")
        # systemd's own next run first (randomized: 18:03), then the calendar's
        self.assertEqual(chi_hm(r["nextRuns"][0]), "Thu 18:03")
        self.assertEqual(chi_hm(r["nextRuns"][1]), "Fri 06:00")
        self.assertEqual(r["periodMs"], None)   # the first run is systemd's randomized one: not evenly spaced
        # journal: three runs, one failed, durations from starting -> finished
        self.assertEqual([x["status"] for x in r["lastRuns"]], ["OK", "failed", "OK"])
        self.assertEqual(r["lastRun"]["end"] - r["lastRun"]["t"], 60_000)

    def test_monotonic_timer_every_day_from_last_run(self):
        r = self.by["timer:systemd-tmpfiles-clean.timer"]
        self.assertEqual(r["everySec"], 86400)
        self.assertEqual(r["scheduleText"], "every 1 day (counted from the last run)")
        self.assertIn("OnUnitActiveSec=1d", r["schedule"])
        self.assertEqual(r["periodMs"], 86_400_000)
        self.assertEqual(chi_hm(r["nextRuns"][0]), "Fri 09:40")   # from list-timers --output=json
        self.assertEqual(r["lastRun"]["t"], int(D(10, 9, 40).timestamp() * 1000))

    def test_zone_in_the_calendar_and_backup_detection_and_redaction(self):
        r = self.by["timer:pbs-push.timer"]
        self.assertEqual(r["tz"], "UTC")
        self.assertEqual(r["scheduleText"], "daily at 01:15")
        self.assertEqual(r["kind"], "backup")                       # runs proxmox-backup-client
        self.assertEqual(r["backupId"], "timer:pbs-push.timer")     # the Backups page lists it too: the dashboard dedupes
        self.assertNotIn("hunter2", r["command"])
        self.assertIn("PBS_PASSWORD=***", r["command"])

    def test_unreadable_calendar_and_inactive_timer(self):
        r = self.by["timer:odd.timer"]
        self.assertFalse(r["enabled"])
        self.assertIsNone(r["scheduleText"])                        # :30 seconds: never guessed
        self.assertEqual(r["schedule"], "*-*-* 03:00:30")
        # only systemd's own next run (human time, local zone abbreviation read in the machine's zone)
        self.assertEqual(len(r["nextRuns"]), 1)
        self.assertEqual(chi_hm(r["nextRuns"][0]), "Fri 03:00")

    def test_cron_user_columns_words_and_forms(self):
        c = {r["schedule"] + " " + (r["user"] or ""): r for r in self.rows if r["type"] == "cron"}
        db = c["30 2 * * * root"]
        self.assertEqual(db["scheduleText"], "daily at 02:30")
        self.assertNotIn("S3cretPass", db["command"])
        self.assertEqual(db["name"], "backup-db.sh")
        self.assertEqual(len(db["lastRuns"]), 2)                     # from cron's log
        self.assertEqual(chi_hm(db["nextRuns"][0]), "Fri 02:30")
        daily = c["@daily root"]
        self.assertEqual(daily["scheduleText"], "daily at 00:00")
        self.assertNotIn("p4ssw0rd", daily["command"])
        self.assertEqual(daily["name"], "curl")                     # "-u user:pass" is not taken as the job's name
        self.assertNotIn("p4ssw0rd", json.dumps(self.rows))          # nor anywhere else in what is sent
        self.assertNotIn("S3cretPass", json.dumps(self.rows))
        hourly = c["@hourly www-data"]                              # /etc/cron.d: user column after @hourly
        self.assertEqual(hourly["command"], "php /var/www/cron.php")
        self.assertEqual(hourly["scheduleText"], "every hour, on the hour")
        cert = c["0 */12 * * * root"]
        self.assertEqual(cert["scheduleText"], "every 12 hours, on the hour")
        self.assertTrue(cert["command"].startswith("test -x /usr/bin/certbot"))
        boot = c["@reboot root"]
        self.assertEqual(boot["scheduleText"], "at boot")
        self.assertEqual(boot["nextRuns"], [])
        weird = c["0 5 1 * mon root"]                                 # day-of-month OR weekday: shown raw, never guessed
        self.assertIsNone(weird["scheduleText"])
        self.assertEqual(weird["nextRuns"], [])
        self.assertEqual(weird["source"], "/etc/cron.d/weird")
        self.assertEqual(weird["where"], "GOD")

    def test_cron_folders(self):
        daily = self.by["crondir:/etc/cron.daily"]
        self.assertEqual(daily["scripts"], ["apt-compat", "dpkg", "logrotate", "man-db"])
        self.assertIn("by anacron", daily["scheduleText"])
        self.assertEqual(daily["nextRuns"], [])                      # anacron: not at a fixed time
        self.assertEqual(datetime.fromtimestamp(daily["lastRun"]["t"] / 1000, CHI).strftime("%Y-%m-%d"), "2026-12-10")
        hourly = self.by["crondir:/etc/cron.hourly"]
        self.assertEqual(hourly["scheduleText"], "every hour at :17")   # from /etc/crontab's run-parts line
        self.assertFalse(hourly["enabled"])                          # an empty folder runs nothing
        self.assertEqual(len(hourly["lastRuns"]), 1)


class CronNames(unittest.TestCase):
    def test_the_command_that_does_the_work(self):
        n = load()._cron_name
        cases = {
            "test -e /run/systemd/system || SERVICE_MODE=1 /usr/lib/x86_64-linux-gnu/e2fsprogs/e2scrub_all_cron": "e2scrub_all_cron",
            "[ -x /usr/lib/php/sessionclean ] && if [ ! -d /run/systemd/system ]; then /usr/lib/php/sessionclean; fi": "sessionclean",
            "test -x /usr/bin/certbot -a \\! -d /run/systemd/system && perl -e 'sleep int(rand(43200))' && certbot -q renew": "certbot renew",
            "/usr/local/bin/backup-db.sh --password=*** >/dev/null 2>&1": "backup-db.sh",
            "cd /srv/app && /usr/bin/php artisan schedule:run >> /dev/null 2>&1": "php artisan",
            "flock -n /tmp/x.lock /opt/sync.sh": "sync.sh",
            "timeout 300 nice /usr/local/bin/rsync-backup.sh": "rsync-backup.sh",
            "docker system prune -af": "docker system",
        }
        for cmd, want in cases.items():
            self.assertEqual(n(cmd), want, cmd)


class OlderSystemd(unittest.TestCase):
    """No --timestamp=unix (systemd < 248) and no list-timers JSON: human timestamps, local zone abbreviations."""
    def test_human_timestamps(self):
        hl = load()
        out = f"""== tz
America/Chicago
== timers
-- logrotate.timer logrotate.service
TimersCalendar={{ OnCalendar=*-*-* 00:00:00 ; next_elapse=Fri 2026-12-11 00:00:00 CST }}
NextElapseUSecRealtime=Fri 2026-12-11 00:00:00 CST
LastTriggerUSec=Thu 2026-12-10 00:00:03 CST
ActiveState=active
--- logrotate.service
ExecStart={{ path=/usr/sbin/logrotate ; argv[]=/usr/sbin/logrotate /etc/logrotate.conf ; ignore_errors=no ; start_time=[Thu 2026-12-10 00:00:03 CST] }}
ExecMainStartTimestamp=Thu 2026-12-10 00:00:03 CST
ExecMainExitTimestamp=Thu 2026-12-10 00:00:05 CST
Result=success
Description=Rotate log files
== end
"""
        rows, tz = hl.scan_rows(out, {"key": "ct101", "kind": "guest", "where": "web (101)", "host": "GOD",
                                      "guest": {"vmid": 101, "name": "web"}}, NOW)
        r = rows[0]
        self.assertEqual(r["kind"], "container")
        self.assertEqual(r["guest"], {"vmid": 101, "name": "web"})
        self.assertEqual(r["scheduleText"], "daily at 00:00")
        self.assertEqual(chi_hm(r["nextRuns"][0]), "Fri 00:00")
        self.assertEqual(r["lastRun"]["end"] - r["lastRun"]["t"], 2000)
        self.assertEqual(r["lastRun"]["status"], "OK")
        self.assertEqual(r["periodMs"], 86_400_000)

    def test_systemd_times_and_spans(self):
        hl = load()
        self.assertEqual(hl.parse_systemd_time("@1734079261"), 1734079261000)
        self.assertEqual(hl.parse_systemd_time("Sat 2026-12-12 06:00:00 UTC"), int(datetime(2026, 12, 12, 6, tzinfo=timezone.utc).timestamp() * 1000))
        self.assertIsNone(hl.parse_systemd_time("n/a"))
        self.assertIsNone(hl.parse_systemd_time("0"))
        for v, sec in (("1d", 86400), ("15min", 900), ("1h 30min", 5400), ("1w", 604800), ("500ms", 0.5), ("12h", 43200)):
            self.assertEqual(hl.parse_timespan(v), sec, v)
        self.assertIsNone(hl.parse_timespan("soon"))


class GuestScan(unittest.TestCase):
    def setUp(self):
        self.hl = load()
        self.hl.pbs_owner = lambda: False

    def test_timeout_and_failures_are_listed_and_the_rest_is_read(self):
        guest_out = "== tz\nEurope/Berlin\n== cron\ncrontab:*/5 * * * * /opt/app/poll.sh\n== end\n"
        calls = []

        def probe_guest(vmid):
            calls.append(vmid)
            if vmid == 102:
                return 124, "timed out after 30s"
            if vmid == 103:
                return 255, "error: container 103 is not running"
            return 0, guest_out
        cts = [{"vmid": 101, "name": "web", "status": "running"}, {"vmid": 102, "name": "slow", "status": "running"},
               {"vmid": 103, "name": "gone", "status": "running"}, {"vmid": 104, "name": "off", "status": "stopped"}]
        sc = self.hl.schedule_scan({}, "GOD", cts, vms=[{"vmid": 900}], probe_host=lambda: (0, PROBE_HOST),
                                   probe_guest=probe_guest, now=NOW)
        self.assertEqual(sorted(calls), [101, 102, 103])             # stopped containers and VMs are never read
        self.assertEqual(sc["guestsScanned"], 1)
        self.assertEqual(sc["guestsRunning"], 3)
        self.assertEqual(sc["vmsSkipped"], 1)
        failed = {f["vmid"]: f["error"] for f in sc["failed"]}
        self.assertEqual(failed[102], "timed out")
        self.assertIn("not running", failed[103])
        web = [j for j in sc["jobs"] if j.get("guest", {}).get("vmid") == 101]
        self.assertEqual(len(web), 1)
        self.assertEqual(web[0]["tz"], "Europe/Berlin")              # the container's own zone, not the host's
        self.assertEqual(web[0]["scheduleText"], "every 5 minutes")
        self.assertEqual(web[0]["periodMs"], 300_000)
        self.assertEqual(web[0]["where"], "web (101)")
        self.assertTrue(any(j["id"] == "host|timer:apt-daily.timer" for j in sc["jobs"]))

    def test_guest_probe_has_a_hard_timeout_and_only_reads(self):
        seen = {}

        def fake_ssh(cmd, timeout=120, **kw):
            seen["cmd"], seen["timeout"] = cmd, timeout
            return 124, "timed out after 30s"
        self.hl.ssh = fake_ssh
        rc, out = self.hl.guest_probe(105)
        self.assertEqual(rc, 124)
        self.assertTrue(seen["cmd"].startswith("timeout 20 pct exec 105 -- sh -c "))
        self.assertLessEqual(seen["timeout"], 30)
        probe = self.hl.SCHEDULE_PROBE
        for writes in (" > /", ">>", " rm ", "crontab -e", "systemctl start", "systemctl enable", "tee ", "mkdir", "touch "):
            self.assertNotIn(writes, probe)

    def test_switch_off_skips_containers(self):
        self.hl.CFG["schedule_scan_guests"] = False
        calls = []
        sc = self.hl.schedule_scan({}, "GOD", [{"vmid": 101, "name": "web", "status": "running"}], probe_host=lambda: (0, PROBE_HOST),
                                   probe_guest=lambda v: calls.append(v) or (0, ""), now=NOW)
        self.assertEqual(calls, [])
        self.assertFalse(sc["guestsOn"])

    def test_agent_skips_its_own_hl_timers(self):
        out = "== timers\n-- hl-update.timer hl-update.service\nTimersCalendar={ OnCalendar=*-*-* 04:30:00 ; next_elapse=n/a }\nActiveState=active\n--- hl-update.service\n== end\n"
        rows, _ = self.hl.scan_rows(out, {"key": "ct200", "kind": "guest", "where": "connector1 (200)", "host": "GOD",
                                          "guest": {"vmid": 200, "name": "connector1"}, "skipHl": True}, NOW)
        self.assertEqual(rows, [])


class Redaction(unittest.TestCase):
    def setUp(self):
        self.r = load().redact

    def test_secrets_go(self):
        cases = [
            ("curl -fsS https://admin:hunter2@example.com/x", "hunter2"),
            ("curl -u admin:hunter2 https://example.com", "hunter2"),
            ("curl --user bob:s3cr3t https://example.com", "s3cr3t"),
            ("curl -H 'Authorization: Bearer abcdefghijklmnop' https://api", "abcdefghijklmnop"),
            ("curl -H \"X-Api-Key: 9f8e7d6c5b4a\" https://api", "9f8e7d6c5b4a"),
            ("wget 'https://hc.example.com/ping?token=AbC123xyz&x=1'", "AbC123xyz"),
            ("PBS_PASSWORD=hunter2 proxmox-backup-client backup", "hunter2"),
            ("export API_TOKEN=tok_live_123456; run", "tok_live_123456"),
            ("backup.sh --password S3cret --storage pbs", "S3cret"),
            ("backup.sh --password=S3cret", "S3cret"),
            ("backup.sh --api-key=k-1234567", "k-1234567"),
            ("mysqldump -uroot -pS3cret db > /tmp/db.sql", "S3cret"),
            ("restic -r s3:x --password-file /root/p backup", None),   # a file path is not a secret, but the flag still masks it
            ("notify ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"),
            ("use AKIAABCDEFGHIJKLMNOP for s3", "AKIAABCDEFGHIJKLMNOP"),
            ("hash 0123456789abcdef0123456789abcdef01234567 ok", "0123456789abcdef0123456789abcdef01234567"),
            ('{"token": "abc.def.ghi"}', "abc.def.ghi"),
            ("rclone sync --s3-secret-access-key 'wJalrXUtnFEMI' a b", "wJalrXUtnFEMI"),
            ("ping http://user@x?sig=deadbeef12", "deadbeef12"),
        ]
        for cmd, secret in cases:
            out = self.r(cmd)
            if secret:
                self.assertNotIn(secret, out, cmd)
            self.assertIn("***", out, cmd)

    def test_ordinary_commands_stay_readable(self):
        for cmd in ("/usr/lib/apt/apt.systemd.daily update", "run-parts --report /etc/cron.daily",
                    "vzdump 101 102 --storage pbs --mode snapshot --prune-backups keep-daily=7",
                    "test -x /usr/sbin/anacron || { cd / && run-parts --report /etc/cron.daily; }",
                    "/usr/bin/systemd-tmpfiles --clean", "php /var/www/nextcloud/cron.php", "certbot -q renew",
                    "/usr/sbin/logrotate /etc/logrotate.conf", "monkey=1 keepalive=yes ./x.sh", "fstrim -av --listed-in /etc/fstab"):
            self.assertEqual(self.r(cmd), cmd)


class Payload(unittest.TestCase):
    def setUp(self):
        self.hl = load()

    def test_size_cap_trims_runs_then_the_biggest_container(self):
        def job(i, vmid=None):
            j = {"id": f"x{i}", "name": "n" * 50, "nextRuns": list(range(10)), "runs": list(range(120)), "periodMs": None,
                 "lastRuns": [{"t": 1, "end": 2, "status": "OK"}] * 10}
            if vmid:
                j["guest"] = {"vmid": vmid, "name": "g"}
            return j
        jobs = [job(i) for i in range(20)] + [job(100 + i, 101) for i in range(60)] + [job(200 + i, 102) for i in range(10)]
        out = self.hl.schedule_payload(jobs, {"t": 1}, max_bytes=9_000)
        self.assertLessEqual(len(json.dumps(out, separators=(",", ":"))), 9_000)
        self.assertTrue(out["truncated"])
        self.assertEqual(out["dropped"], [101])                      # the container with the most rows went first
        self.assertTrue(all(len(j["runs"]) <= 3 for j in out["jobs"]))
        self.assertEqual(sum(1 for j in out["jobs"] if not j.get("guest")), 20)   # host rows stay

    def test_small_scan_untouched(self):
        jobs = [{"id": "a", "runs": [1, 2, 3], "nextRuns": [1], "lastRuns": []}]
        out = self.hl.schedule_payload(jobs, {"t": 1})
        self.assertFalse(out["truncated"])
        self.assertEqual(out["jobs"][0]["runs"], [1, 2, 3])

    def test_sent_until_every_dashboard_has_it(self):
        s = {"schedScan": {"rev": "100", "t": 100, "jobs": [{"id": "a"}], "discT": 5}}
        full = self.hl.schedule_report(s)
        self.assertEqual(full["jobs"], [{"id": "a"}])
        self.assertNotIn("discT", full)
        s["scheduleHave"] = {"https://a.example": "100"}
        self.assertIn("jobs", self.hl.schedule_report(s))            # b hasn't confirmed yet
        s["scheduleHave"]["https://b.example"] = "100"
        self.assertEqual(self.hl.schedule_report(s), {"rev": "100", "t": 100})
        self.assertIsNone(self.hl.schedule_report({}))

    def test_agent_loops_and_pre_update_flag(self):
        loops = {l["id"]: l for l in self.hl.agent_loops({"discovery": {"t": 5}, "checksAt": 6})}
        self.assertEqual(loops["loop:discovery"]["everySec"], 90 * 60)
        self.assertEqual(loops["loop:checks"]["everySec"], 20)
        self.assertEqual(loops["loop:slow"]["everySec"], 1800)
        self.assertEqual(loops["loop:checks"]["last"], 6)
        on = {"backupPlan": {"enabled": True, "plan": {"preUpdateBackup": True, "storage": "pbs"}}}
        self.assertTrue(self.hl.pre_update_backup_on(on))
        self.assertFalse(self.hl.pre_update_backup_on({"backupPlan": {"enabled": False, "plan": {"preUpdateBackup": True, "storage": "pbs"}}}))
        self.assertFalse(self.hl.pre_update_backup_on({}))


if __name__ == "__main__":
    unittest.main()
