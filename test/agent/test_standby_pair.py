"""Containers named in the `standby_markers` config count as an HA pair for the update guard.

Run: python3 -m unittest discover -s test/agent
"""
import unittest

from test_lease import load

MARK = {"name": "myapp", "file": "/etc/myapp/peer", "health": "http://{ip}:8080/api/health"}


class StandbyPair(unittest.TestCase):
    def test_ha_peer_detects_a_configured_marker(self):
        hl = load()
        hl.CFG["standby_markers"] = [MARK]
        seen = []
        hl.cx = lambda vmid, cmd, t=0: (seen.append(cmd), (0, "standby:0 192.168.1.118\nHA-CHECKED\n"))[1]
        self.assertEqual(hl.ha_peer(117), ("standby:0", "192.168.1.118"))
        self.assertIn("/etc/myapp/peer", seen[0])

    def test_no_marker_configured_means_no_marker_check(self):
        hl = load()
        hl.CFG.pop("standby_markers", None)
        seen = []
        hl.cx = lambda vmid, cmd, t=0: (seen.append(cmd), (0, "HA-CHECKED\n"))[1]
        self.assertIsNone(hl.ha_peer(130))
        self.assertNotIn("standby:", seen[0])

    def test_unsafe_marker_paths_are_ignored(self):
        hl = load()
        hl.CFG["standby_markers"] = [{"file": "/etc/x; reboot"}, {"file": "relative/peer"}, "nope", MARK]
        self.assertEqual([m["i"] for m in hl.standby_markers()], [3])

    def test_unreachable_peer_is_not_healthy(self):
        hl = load()
        hl.CFG["standby_markers"] = [MARK]
        ok, _ = hl.peer_healthy("standby:0", "192.0.2.1")
        self.assertFalse(ok)


if __name__ == "__main__":
    unittest.main()
