"""Guests on networks only the Proxmox host can reach (e.g. an isolated SDN zone) are checked from the host,
and VM ports bound to another interface or blocked inside the VM aren't monitored as if they were down.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import ipaddress
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")

SS = ("LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=1,fd=3))\n"
      "LISTEN 0 50 *:1716 *:* users:((\"kdeconnectd\",pid=2,fd=9))\n"
      "LISTEN 0 4096 100.101.102.103:41572 0.0.0.0:* users:((\"tailscaled\",pid=3,fd=20))\n"
      "LISTEN 0 4096 [fd7a:115c:a1e0::1]:35835 [::]:* users:((\"tailscaled\",pid=3,fd=21))\n"
      "LISTEN 0 4096 10.200.1.12:8080 0.0.0.0:* users:((\"python3\",pid=4,fd=5))\n"
      "LISTEN 0 4096 127.0.0.1:631 0.0.0.0:* users:((\"cupsd\",pid=5,fd=7))\n")


def load():
    spec = importlib.util.spec_from_file_location("hl_agent_reach_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "connector2", "host": "192.168.10.81"}
    hl.log = lambda *a, **k: None
    hl.LOCAL_NETS = [ipaddress.ip_network("192.168.10.0/24")]
    return hl


class ListenFilter(unittest.TestCase):
    def test_only_ports_reachable_at_the_vm_address(self):
        ports = load().parse_listening(SS, addrs={"10.200.1.12"})
        self.assertEqual(ports, [(22, "sshd"), (1716, "kdeconnectd"), (8080, "python3")])

    def test_containers_unchanged_without_addrs(self):
        ports = [p for p, _ in load().parse_listening(SS)]
        self.assertEqual(ports, [22, 1716, 41572, 35835, 8080])


class ViaHost(unittest.TestCase):
    def test_routing_choice(self):
        hl = load()
        self.assertFalse(hl.via_host("192.168.10.20"))   # own subnet: checked here
        self.assertTrue(hl.via_host("10.200.1.10"))      # isolated SDN zone: from the host
        self.assertFalse(hl.via_host("8.8.8.8"))         # public: here
        self.assertFalse(hl.via_host("not-an-ip"))

    def test_no_known_networks_checks_everything_here(self):
        hl = load()
        hl.LOCAL_NETS = []
        self.assertFalse(hl.via_host("10.200.1.10"))


class HostProbe(unittest.TestCase):
    def test_batches_and_parses(self):
        hl = load()
        sent = []
        def ssh(cmd, timeout=120, stdout_only=False, host=None):
            sent.append(cmd)
            return 0, "1 1 3000123\n0 0 1234\n"
        hl.ssh = ssh
        r = hl.host_probe([("10.200.1.10", 22), ("10.200.1.10", 0), ("bad;rm", 22)])
        self.assertEqual(len(sent), 1, "one SSH call for all of them")
        self.assertIn("/dev/tcp/10.200.1.10/22", sent[0])
        self.assertIn("ping -c1", sent[0])
        self.assertNotIn("bad;rm", sent[0], "only checked IPv4 addresses reach the shell")
        self.assertEqual(r, [(True, 1.2), (False, 3000.1), (False, None)])

    def test_host_unreachable_leaves_checks_out(self):
        hl = load()
        hl.ssh = lambda *a, **k: (255, "ssh: connect to host 192.168.10.81 port 22: No route to host")
        self.assertIsNone(hl.host_probe([("10.200.1.10", 22)]))
        hl.check_services.__globals__["_probe"] = lambda *a, **k: True
        out = hl.check_services([{"key": "900:22", "ip": "10.200.1.10", "port": 22, "guest": "vm", "vmid": 900}])
        self.assertEqual(out, [], "unknown, not down")


class CheckServices(unittest.TestCase):
    def test_split_between_here_and_host(self):
        hl = load()
        hl.ssh = lambda cmd, timeout=120, stdout_only=False, host=None: (0, "0 0 900\n1 1 3000000\n")
        here = []
        real_conn = hl.socket.create_connection
        class Ok:
            def __enter__(self): return self
            def __exit__(self, *a): return False
        hl.socket.create_connection = lambda addr, timeout=None: (here.append(addr), Ok())[1]
        try:
            out = hl.check_services([
                {"key": "212:80", "ip": "192.168.10.20", "port": 80},
                {"key": "900:22", "ip": "10.200.1.10", "port": 22, "guest": "vm"},
                {"key": "900:1716", "ip": "10.200.1.10", "port": 1716, "guest": "vm"},
            ])
        finally:
            hl.socket.create_connection = real_conn
        by = {r["key"]: r for r in out}
        self.assertEqual(here, [("192.168.10.20", 80)])
        self.assertTrue(by["212:80"]["ok"])
        self.assertTrue(by["900:22"]["ok"] and by["900:22"]["via"] == "host")
        self.assertFalse(by["900:1716"]["ok"])
        self.assertIn("Proxmox host", by["900:1716"]["err"])


class Discovery(unittest.TestCase):
    def test_keeps_answering_or_known_ports(self):
        hl = load()
        hl.vm_ips = lambda vms: {902: "10.200.1.12"}
        hl.vm_listening = lambda vmid, ip=None: hl.parse_listening(SS, addrs={ip})
        answers = {0: False, 22: True, 1716: False, 8080: False}
        hl.probe_many = lambda items: [answers[p] for _, p in items]
        vms = [{"vmid": 902, "name": "dc-chris", "status": "running", "guestAgent": True, "uptime": 9999}]
        found, booting = hl.discover_vm_services(vms, known_up={"902:8080"})
        self.assertEqual(sorted(f["key"] for f in found), ["902:22", "902:8080"])
        self.assertFalse(booting)


if __name__ == "__main__":
    unittest.main()
