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


class Review(unittest.TestCase):
    def test_vm_conf_ignores_snapshot_sections(self):
        hl = load()
        sent = []
        hl.ssh = lambda cmd, timeout=120, stdout_only=False, host=None: (sent.append(cmd), (0, ""))[1]
        hl.ssh_json = lambda cmd, timeout=60: []
        hl.collect_vms("HELP")
        self.assertTrue(any(c.startswith("awk ") and "/^\\[/{s=1}" in c for c in sent), sent)

    def test_failed_network_lookup_isnt_cached(self):
        hl = load()
        hl.LOCAL_NETS = None
        real = hl.subprocess.run
        hl.subprocess.run = lambda *a, **k: (_ for _ in ()).throw(OSError("no ip"))
        try:
            self.assertEqual(hl.local_nets(), [])
            self.assertIsNone(hl.LOCAL_NETS)
        finally:
            hl.subprocess.run = real

    def test_ipv4_is_strict(self):
        hl = load()
        self.assertTrue(hl._ipv4("10.200.1.5"))
        self.assertFalse(hl._ipv4("10.200.1.5\n"))
        self.assertFalse(hl._ipv4("10.200.1.5; reboot"))

    def test_seen_up_keeps_a_down_check_through_rediscovery(self):
        hl = load()
        st = {"serviceChecks": [{"key": "902:22", "guest": "vm", "ok": True}]}
        hl.note_vm_up(st, st["serviceChecks"])
        hl.vm_ips = lambda vms: {902: "10.200.1.12"}
        hl.vm_listening = lambda vmid, ip=None: [(22, "sshd")]
        hl.probe_many = lambda items: [False] * len(items)      # the VM's network is broken now
        vms = [{"vmid": 902, "name": "dc-chris", "status": "running", "guestAgent": True, "uptime": 9999}]
        found, _ = hl.discover_vm_services(vms, set(st["vmSeenUp"]))
        self.assertEqual([f["key"] for f in found], ["902:22"])

    def test_reapproval_after_a_held_install_gets_a_new_id(self):
        import contextlib
        hl = load()
        st = {"pending": {}, "handled": {}, "pbsHost": {"name": "HOLY"}}
        @contextlib.contextmanager
        def fake_state():
            yield st
        hl.state = fake_state
        hl.pbs_host_status = lambda s: s["pbsHost"]
        hl.pbs_ssh = lambda cmd, timeout=120: (0, "Listing...\nopenssl/stable-security 3.0.1 amd64 [upgradable from: 3.0.0]\n")
        hl.check_pbs_updates()
        first = next(iter(st["pending"]))
        st["handled"][first] = 1733350000123
        st["pending"].clear()
        hl.check_pbs_updates()
        again = [k for k, v in st["pending"].items() if v["kind"] == "pbs-update"]
        self.assertEqual(len(again), 1)
        self.assertNotEqual(again[0], first)
        hl.check_pbs_updates()
        self.assertEqual([k for k, v in st["pending"].items() if v["kind"] == "pbs-update"], again, "stable id")


if __name__ == "__main__":
    unittest.main()
