"""Fixes from the 2026-12 review: a container shut down on purpose stays off, approval ids are never reused,
cron month names, and an unreadable health check causes no rollback.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")


def load():
    spec = importlib.util.spec_from_file_location("hl_agent_review_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "agent1", "host": "192.168.1.23", "exclude_vmids": [], "disk_warn_pct": 90}
    hl.log = lambda *a, **k: None
    return hl


class KeepStopped(unittest.TestCase):
    def run_autofix(self, hl, s, status):
        cmds = []
        hl.ssh = lambda cmd, *a, **k: (cmds.append(cmd), (0, ""))[1]
        hl.autofix(s, {"storage": []}, [{"vmid": 105, "name": "web", "onboot": True, "status": status, "disk": 1, "maxdisk": 10}])
        return [c for c in cmds if c.startswith("pct start")]

    def state(self, **extra):
        return {"events": [], "cooldown": {}, "pending": {}, "progress": None, **extra}

    def test_shut_down_on_purpose_is_left_off(self):
        hl = load()
        s = self.state(keepStopped={"105": 1})
        self.assertEqual(self.run_autofix(hl, s, "stopped"), [])
        self.assertIn("105", s["keepStopped"])

    def test_running_again_forgets_it_and_a_crash_is_still_fixed(self):
        hl = load()
        s = self.state(keepStopped={"105": 1})
        self.run_autofix(hl, s, "running")
        self.assertNotIn("105", s["keepStopped"])
        self.assertEqual(self.run_autofix(hl, s, "stopped"), ["pct start 105"])


class FreshId(unittest.TestCase):
    def test_handled_id_gets_a_new_stable_one(self):
        hl = load()
        s = {"handled": {"ct-retry-105": 1766000123456}}
        a = hl.fresh_id(s, "ct-retry-105")
        self.assertNotEqual(a, "ct-retry-105")
        self.assertEqual(a, hl.fresh_id(s, "ct-retry-105"), "same id on the next check")
        s["handled"][a] = 1766000999999
        self.assertNotIn(hl.fresh_id(s, "ct-retry-105"), s["handled"])
        self.assertEqual(hl.fresh_id(s, "host-update-abc"), "host-update-abc")


class CronMonths(unittest.TestCase):
    def test_month_names(self):
        hl = load()
        named, numbered = hl.parse_cron("0 3 * jan,Dec * /bin/true"), hl.parse_cron("0 3 * 1,12 * /bin/true")
        self.assertIsNotNone(named)
        self.assertEqual(named, numbered)


class HealthUnknown(unittest.TestCase):
    def test_unreadable_health_is_not_compared(self):
        hl = load()
        ok = {"running": True, "failed": set(), "ports": {"80", "443"}}
        unknown = {"running": True, "failed": set(), "ports": set(), "unknown": True}
        self.assertEqual(hl.broken(ok, unknown), [])
        self.assertEqual(hl.broken(unknown, {"running": True, "failed": {"old.service"}, "ports": set()}), [])
        self.assertEqual(hl.broken(ok, {"running": False, "failed": set(), "ports": set(), "unknown": True}), ["container is not running"])

    def test_exec_error_text_is_not_parsed_as_services(self):
        hl = load()
        hl.time.sleep = lambda *_: None
        hl.ssh = lambda cmd, *a, **k: (0, "status: running")
        hl.cx = lambda vmid, cmd, timeout=60: (255, "command timed out after 60s")
        self.assertTrue(hl.health(105).get("unknown"))


if __name__ == "__main__":
    unittest.main()
