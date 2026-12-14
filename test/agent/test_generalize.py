"""Part of making the agent usable for other homelabs: CLAUDE.md rendered from config.json, and um-ha's gateway.

Run: python3 -m unittest discover -s test/agent   (standard library only)
"""
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "..")
INSTALL = os.path.join(ROOT, "agent", "install.sh")


def render(cfg):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(cfg, f)
    try:
        return subprocess.run(["bash", INSTALL, "--print-claude-md", f.name], capture_output=True, text=True, check=True).stdout
    finally:
        os.unlink(f.name)


BASE = {"name": "agent1", "host": "10.0.0.2", "self_vmid": 100, "token": "x"}


class ClaudeMdTest(unittest.TestCase):
    def test_this_homelab_renders_exactly_as_before(self):
        cfg = json.load(open(os.path.join(HERE, "fixtures", "config-connector1.json")))
        want = open(os.path.join(HERE, "fixtures", "claude-md-connector1.md")).read()
        self.assertEqual(render(cfg), want)

    def test_bare_config_leaves_the_backup_server_and_ha_sections_out(self):
        out = render(BASE)
        for gone in ("HOLY", "WD-8tb", "GOD", "HELP", "upt.webmgr.dev", "CT 21", "Backup server", "backup server",
                     "High-availability", "__", "<!--"):
            self.assertNotIn(gone, out)
        self.assertIn("# Homelab agent: agent1", out)
        self.assertIn("ssh root@10.0.0.2", out)
        self.assertIn("may only reach its own Proxmox host, other machines", out)
        self.assertIn("4. Never delete containers", out)

    def test_backup_server_without_name_or_datastore(self):
        out = render({**BASE, "pbs": {"server": "10.0.0.9"}})
        self.assertIn("- **Backup server (Proxmox Backup Server)**: `ssh root@10.0.0.9`", out)
        self.assertNotIn("Datastore:", out)
        self.assertIn("3b. **The backup server:**", out)
        out = render({**BASE, "pbs": {"server": "10.0.0.9", "name": "pbs1", "datastore": "tank"}})
        self.assertIn('(Proxmox Backup Server "pbs1")', out)
        self.assertIn("Datastore: `tank`.", out)

    def test_ha_pairs_and_status_url(self):
        cfg = {**BASE, "status_url": "status.example.com", "ha_pairs": [
            {"name": "Status site", "status_site": True, "about": "this dashboard", "text": "CT 300 on pve1 and CT 301 on pve2."},
            {"name": "Web", "text": "CT 310 and CT 311."},
            "A plain note.",
        ]}
        out = render(cfg)
        self.assertIn("## High-availability pairs (don't fight them)", out)
        self.assertIn("- **Status site** (`status.example.com`, this dashboard): CT 300 on pve1 and CT 301 on pve2.", out)
        self.assertIn("- **Web**: CT 310 and CT 311.", out)
        self.assertIn("- A plain note.\n\n## Rules", out)
        # Without status_url the pair still renders, just without the address.
        self.assertIn("- **Status site** (this dashboard):", render({**cfg, "status_url": ""}))


class InstallDefaultsTest(unittest.TestCase):
    def test_new_installs_get_no_core_servers_or_backup_server(self):
        src = open(INSTALL).read()
        self.assertIn('cfg.setdefault("core", [])', src)
        self.assertNotRegex(src, r'"server":\s*"\d')   # no backup server address built in
        self.assertNotIn('"HOLY"', src)


class InstallLanRuleTest(unittest.TestCase):
    """install.sh's firewall: config.json lan_subnet and the detected eth0 subnet are allowed, once each."""

    def rules(self, cfg, lan):
        src = open(INSTALL).read()
        block = src[src.index("LAN_FIXED="):src.index("\ndone\n", src.index("LAN_FIXED=")) + 6]
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "config.json"), "w") as f:
                json.dump(cfg, f)
            out = subprocess.run(["bash", "-c", 'set -euo pipefail\n' + block + '\nprintf "%s" "$LAN_RULE"'],
                                 env={"PATH": os.environ["PATH"], "A": d, "LAN": lan},
                                 capture_output=True, text=True, check=True).stdout
        return [line.strip() for line in out.splitlines() if line.strip()]

    def test_setting_and_detected_subnet(self):
        self.assertEqual(self.rules({"lan_subnet": "192.168.1.0/24"}, "10.0.5.0/24"),
                         ["ip daddr 192.168.1.0/24 accept", "ip daddr 10.0.5.0/24 accept"])

    def test_same_subnet_once(self):
        self.assertEqual(self.rules({"lan_subnet": "192.168.1.0/24"}, "192.168.1.0/24"), ["ip daddr 192.168.1.0/24 accept"])

    def test_setting_without_route_yet(self):
        self.assertEqual(self.rules({"lan_subnet": "192.168.1.0/24"}, ""), ["ip daddr 192.168.1.0/24 accept"])

    def test_no_setting_uses_detected_and_bad_values_are_ignored(self):
        self.assertEqual(self.rules({}, "10.0.5.0/24"), ["ip daddr 10.0.5.0/24 accept"])
        self.assertEqual(self.rules({"lan_subnet": "x; reboot"}, "10.0.5.0/24"), ["ip daddr 10.0.5.0/24 accept"])
        self.assertEqual(self.rules({}, ""), [])


class UmHaGatewayTest(unittest.TestCase):
    def load(self, extra=""):
        with tempfile.NamedTemporaryFile("w", suffix=".conf", delete=False) as f:
            f.write(f"SELF_IP=10.0.0.5\nPEER_IP=10.0.0.6\nTOKEN=t\n{extra}")
        self.addCleanup(os.unlink, f.name)
        os.environ["UM_HA_CONF"] = f.name
        try:
            spec = importlib.util.spec_from_loader("um_ha_test", loader=None)
            mod = importlib.util.module_from_spec(spec)
            exec(compile(open(os.path.join(ROOT, "deploy", "uptime-ha", "um-ha")).read(), "um-ha", "exec"), mod.__dict__)
            return mod
        finally:
            del os.environ["UM_HA_CONF"]

    def test_explicit_gateway_wins(self):
        self.assertEqual(self.load("GATEWAY=10.9.9.9\n").C["GATEWAY"], "10.9.9.9")

    def test_default_is_the_default_route(self):
        m = self.load()
        self.assertEqual(m.C["GATEWAY"], m.default_gateway())

    def test_no_gateway_known_does_not_block_failover(self):
        m = self.load()
        m.C["GATEWAY"] = ""
        self.assertTrue(m.gateway_up())


if __name__ == "__main__":
    unittest.main()
