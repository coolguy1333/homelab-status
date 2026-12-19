"""MHS Today active/standby containers: the standby port is excluded from update health checks.

Run: python3 -m unittest discover -s test/agent
"""
import os
import re
import subprocess
import tempfile
import unittest

from test_lease import load


class MhsStandbyProbe(unittest.TestCase):
    def test_probe_reports_port_on_mhs_container(self):
        hl = load()
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(d + "/etc/mhs-today")
            open(d + "/etc/mhs-today/peer", "w").write("192.168.1.2\n")
            open(d + "/etc/mhs-today/env", "w").write("A=b\nPORT=8080\n")
            cmd = hl.UMHA_PROBE.replace("/etc/", d + "/etc/")
            out = subprocess.run(["sh", "-c", cmd], capture_output=True, text=True).stdout
        self.assertEqual(hl.umha_app_port(out), 8080)

    def test_probe_silent_elsewhere(self):
        hl = load()
        with tempfile.TemporaryDirectory() as d:
            out = subprocess.run(["sh", "-c", hl.UMHA_PROBE.replace("/etc/", d + "/etc/")],
                                 capture_output=True, text=True).stdout
        self.assertIsNone(hl.umha_app_port(out))


if __name__ == "__main__":
    unittest.main()
