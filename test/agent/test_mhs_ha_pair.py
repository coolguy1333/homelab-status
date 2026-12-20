"""MHS Today CTs (/etc/mhs-today/peer) count as an HA pair for the update guard.

Run: python3 -m unittest discover -s test/agent
"""
import unittest

from test_lease import load


class MhsHaPair(unittest.TestCase):
    def test_ha_peer_detects_mhs_today(self):
        hl = load()
        hl.cx = lambda vmid, cmd, t=0: (0, "/etc/mhs-today.conf 192.168.1.118\nHA-CHECKED\n")
        self.assertEqual(hl.ha_peer(217), ("mhs-today", "192.168.1.118"))

    def test_ha_peer_none_for_plain_container(self):
        hl = load()
        hl.cx = lambda vmid, cmd, t=0: (0, "HA-CHECKED\n")
        self.assertIsNone(hl.ha_peer(300))

    def test_unreachable_peer_is_not_healthy(self):
        hl = load()
        ok, _ = hl.peer_healthy("mhs-today", "192.0.2.1")
        self.assertFalse(ok)


if __name__ == "__main__":
    unittest.main()
