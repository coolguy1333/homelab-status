"""Backup plan status file (/var/lib/backup-plan/status.json): failures alert once, stale results once a day,
recoveries say so.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")
H = 3600


def load(now_s):
    spec = importlib.util.spec_from_file_location("hl_agent_plan_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.log = lambda *a, **k: None
    hl.events = []
    hl.event = lambda level, msg, s=None: hl.events.append((level, msg))
    hl.clock = [now_s]
    hl.now_ms = lambda: hl.clock[0] * 1000
    return hl


def runner(data, rc=0):
    return lambda cmd: (rc, data if isinstance(data, str) else json.dumps(data))


class BackupPlanChecks(unittest.TestCase):
    def setUp(self):
        self.now = 10_000_000
        self.hl = load(self.now)
        self.s = {"cooldown": {}}

    def check(self, data, rc=0):
        self.hl.backup_plan_checks(self.s, "pve1", runner(data, rc))
        ev, self.hl.events[:] = list(self.hl.events), []
        return ev

    def test_ok_and_fresh_is_quiet(self):
        self.assertEqual(self.check({"config-backup": {"ok": True, "at": self.now - H, "max_age_h": 26, "msg": "x"}}), [])

    def test_missing_file_is_quiet(self):
        self.assertEqual(self.check("{}"), [])

    def test_failure_alerts_once_per_result_then_recovers(self):
        bad = {"restore-test": {"ok": False, "at": self.now - 60, "max_age_h": 192, "msg": "would not start"}}
        ev = self.check(bad)
        self.assertEqual(ev, [("error", "pve1: restore test failed: would not start")])
        self.assertEqual(self.check(bad), [])  # same result: no repeat
        bad["restore-test"]["at"] = self.now - 30  # a new failed run alerts again
        self.assertEqual(len(self.check(bad)), 1)
        good = {"restore-test": {"ok": True, "at": self.now, "max_age_h": 192, "msg": "ct/200 booted"}}
        self.assertEqual(self.check(good), [("info", "pve1: restore test is OK again: ct/200 booted")])
        self.assertEqual(self.check(good), [])

    def test_stale_warns_once_a_day(self):
        old = {"config-backup": {"ok": True, "at": self.now - 30 * H, "max_age_h": 26, "msg": "x"}}
        ev = self.check(old)
        self.assertEqual(ev, [("warn", "pve1: config backup last ran 30 h ago (expected at least every 26 h)")])
        self.assertEqual(self.check(old), [])
        self.hl.clock[0] += 25 * H
        self.assertEqual(len(self.check(old)), 1)

    def test_garbage_warns_and_ssh_failure_is_quiet(self):
        self.assertEqual(self.check("not json")[0][0], "warn")
        self.assertEqual(self.check("[1,2]"), [])  # cooled down
        self.assertEqual(self.check("boom", rc=255), [])


if __name__ == "__main__":
    unittest.main()
