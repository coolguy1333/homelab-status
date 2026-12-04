"""VMs are monitored only: config parsing, address lookup, service discovery and the stopped-VM filter.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import ipaddress
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")

CONF = ("/etc/pve/qemu-server/102.conf:net0: virtio=BC:24:11:5C:F2:1F,bridge=vmbr0,firewall=1\n"
        "/etc/pve/qemu-server/104.conf:agent: 1,fstrim_cloned_disks=1\n"
        "/etc/pve/qemu-server/104.conf:net0: virtio=BC:24:11:29:01:39,bridge=vmbr0\n"
        "/etc/pve/qemu-server/104.conf:onboot: 1\n"
        "/etc/pve/qemu-server/105.conf:agent: enabled=0\n"
        "/etc/pve/qemu-server/106.conf:agent: type=virtio,enabled=1\n")


def load():
    spec = importlib.util.spec_from_file_location("hl_agent_vms_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "connector2", "host": "192.168.10.81"}
    hl.log = lambda *a, **k: None
    hl.LOCAL_NETS = [ipaddress.ip_network("192.168.10.0/24")]   # not the test machine's own networks
    return hl


class VmConf(unittest.TestCase):
    def test_parse(self):
        c = load().parse_vm_conf(CONF)
        self.assertEqual(c[102], {"onboot": False, "agent": False, "macs": ["bc:24:11:5c:f2:1f"]})
        self.assertEqual(c[104], {"onboot": True, "agent": True, "macs": ["bc:24:11:29:01:39"]})
        self.assertFalse(c[105]["agent"])
        self.assertTrue(c[106]["agent"])

    def test_collect_vms(self):
        hl = load()
        qemu = [{"vmid": 104, "name": "vivi", "status": "running", "cpu": 0.1, "mem": 1, "maxmem": 2, "maxdisk": 3, "uptime": 50},
                {"vmid": 900, "name": "tpl", "template": 1, "status": "stopped"}]
        hl.ssh_json = lambda cmd, timeout=60: qemu
        hl.ssh = lambda cmd, timeout=120, stdout_only=False, host=None: (0, CONF)
        vms = hl.collect_vms("HELP")
        self.assertEqual([v["vmid"] for v in vms], [104])
        self.assertTrue(vms[0]["onboot"] and vms[0]["guestAgent"])
        self.assertEqual(vms[0]["macs"], ["bc:24:11:29:01:39"])


class Addresses(unittest.TestCase):
    def test_neigh(self):
        out = ("192.168.10.50 dev vmbr0 lladdr bc:24:11:5c:f2:1f REACHABLE\n"
               "192.168.10.51 dev vmbr0 FAILED\n"
               "169.254.1.1 dev vmbr0 lladdr bc:24:11:29:01:39 STALE\n")
        self.assertEqual(load().parse_neigh(out), {"bc:24:11:5c:f2:1f": "192.168.10.50"})

    def test_sweep_only_small_bridge_subnets(self):
        hl = load()
        addrs = ("1: lo    inet 127.0.0.1/8 scope host lo\n"
                 "5: vmbr0    inet 192.168.10.81/24 scope global vmbr0\n"
                 "6: vmbr1    inet 10.0.0.1/16 scope global vmbr1\n"
                 "8: ch001    inet 10.200.1.1/24 scope global ch001\n")   # an SDN vnet (from `type bridge`)
        cmd = hl.bridge_sweep_cmd(addrs)
        self.assertIn("192.168.10.1 ", cmd)
        self.assertIn("10.200.1.254;", cmd)
        self.assertNotIn("10.0.", cmd)
        self.assertIsNone(hl.bridge_sweep_cmd("1: lo    inet 127.0.0.1/8 scope host lo\n"))

    def test_vm_ips_agent_then_neighbour_with_one_sweep(self):
        hl = load()
        calls = []
        ifaces = [{"name": "lo", "hardware-address": "00:00:00:00:00:00", "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "127.0.0.1"}]},
                  {"name": "eth0", "hardware-address": "bc:24:11:29:01:39", "ip-addresses": [{"ip-address-type": "ipv4", "ip-address": "192.168.10.60"}]}]

        def ssh(cmd, timeout=120, stdout_only=False, host=None):
            calls.append(cmd)
            if cmd.startswith("qm guest cmd 104"):
                return 0, json.dumps(ifaces)
            if cmd == "ip -4 neigh show":
                return 0, ""
            if cmd == "ip -4 -o addr show type bridge":
                return 0, "5: vmbr0    inet 192.168.10.81/24 scope global vmbr0\n"
            if cmd.startswith("for a in"):
                return 0, "192.168.10.50 dev vmbr0 lladdr bc:24:11:5c:f2:1f REACHABLE\n"
            return 1, "unexpected"
        hl.ssh = ssh
        vms = [{"vmid": 104, "status": "running", "guestAgent": True, "macs": ["bc:24:11:29:01:39"]},
               {"vmid": 102, "status": "running", "guestAgent": False, "macs": ["bc:24:11:5c:f2:1f"]},
               {"vmid": 103, "status": "stopped", "guestAgent": False, "macs": ["bc:24:11:6f:a3:77"]}]
        self.assertEqual(hl.vm_ips(vms), {104: "192.168.10.60", 102: "192.168.10.50"})
        self.assertEqual(sum(1 for c in calls if c.startswith("for a in")), 1)


class Discovery(unittest.TestCase):
    def test_guest_agent_ports_and_probe_fallback(self):
        hl = load()
        hl.vm_ips = lambda vms: {104: "192.168.10.60", 102: "192.168.10.50"}
        hl._ping = lambda ip, count=3: (ip == "192.168.10.60", 1.0, "0%")
        ss = ("LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=1,fd=3))\n"
              "LISTEN 0 128 127.0.0.1:5432 0.0.0.0:* users:((\"postgres\",pid=2,fd=3))\n"
              "LISTEN 0 128 *:8080 *:* users:((\"java\",pid=3,fd=3))\n")
        hl.ssh = lambda cmd, timeout=120, stdout_only=False, host=None: (
            (0, json.dumps({"exitcode": 0, "exited": 1, "out-data": ss})) if cmd.startswith("qm guest exec 104") else (1, "no"))
        # 104's guest-agent ports answer; 102 has no guest agent and only RDP answers among the common ports.
        hl._probe = lambda ip, port, timeout=1.5: port == 3389 or ip == "192.168.10.60"
        vms = [{"vmid": 104, "name": "vivi", "status": "running", "guestAgent": True, "uptime": 9999},
               {"vmid": 102, "name": "Ephraim", "status": "running", "guestAgent": False, "uptime": 9999},
               {"vmid": 103, "name": "Off", "status": "stopped"}]
        found, booting = hl.discover_vm_services(vms)
        self.assertFalse(booting)
        self.assertEqual([(x["key"], x["proc"]) for x in found],
                         [("104:ping", "ping"), ("104:22", "sshd"), ("104:8080", "java"), ("102:3389", "rdp")])
        self.assertTrue(all(x["guest"] == "vm" and x["container"] in ("vivi", "Ephraim") for x in found))

    def test_booting_vm_is_retried(self):
        hl = load()
        hl.vm_ips = lambda vms: {}
        found, booting = hl.discover_vm_services([{"vmid": 1, "name": "x", "status": "running", "uptime": 30}])
        self.assertEqual((found, booting), ([], True))
        found, booting = hl.discover_vm_services([{"vmid": 1, "name": "x", "status": "running", "uptime": 3600}])
        self.assertEqual((found, booting), ([], False))


class StoppedVms(unittest.TestCase):
    def test_failed_checks_of_stopped_vms_are_dropped(self):
        hl = load()
        asked = []
        hl.ssh_json = lambda cmd, timeout=60: asked.append(cmd) or [{"vmid": 102, "status": "stopped"}, {"vmid": 104, "status": "running"}]
        res = [{"vmid": 102, "guest": "vm", "ok": False}, {"vmid": 104, "guest": "vm", "ok": False},
               {"vmid": 200, "ok": False}]
        self.assertEqual([r["vmid"] for r in hl.drop_stopped_vms(res, "HELP")], [104, 200])
        asked.clear()
        ok = [{"vmid": 102, "guest": "vm", "ok": True}]
        self.assertEqual(hl.drop_stopped_vms(ok, "HELP"), ok)
        self.assertEqual(asked, [])  # nothing failed: the host isn't asked


if __name__ == "__main__":
    unittest.main()
