"""CPU use from /cluster/resources, ports of noisy processes left out of discovery, strict package names.

Run: python3 -m unittest discover -s test/agent   (standard library only, no network or SSH)
"""
import importlib.util
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "agent", "hl_agent.py")

RESOURCES = [
    {"type": "node", "id": "node/pve1", "node": "pve1", "cpu": 0.45},
    {"type": "node", "id": "node/pve2", "node": "pve2", "cpu": 0.55},
    {"type": "lxc", "id": "lxc/200", "vmid": 200, "node": "pve1", "cpu": 0.05},
    {"type": "lxc", "id": "lxc/203", "vmid": 203, "node": "pve2", "cpu": 0.01},
    {"type": "qemu", "id": "qemu/900", "vmid": 900, "node": "pve1", "cpu": 0.08},
    {"type": "storage", "id": "storage/pve1/local", "node": "pve1"},
]


def load():
    spec = importlib.util.spec_from_file_location("hl_agent_audit_test", SRC)
    hl = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hl)
    hl.CFG = {"name": "agent1", "host": "192.168.1.23"}
    hl.log = lambda *a, **k: None
    return hl


class ClusterCpu(unittest.TestCase):
    def test_this_node_only(self):
        hl = load()
        calls = []
        hl.ssh_json = lambda cmd, timeout=60: calls.append(cmd) or RESOURCES
        m = hl.cluster_cpu("pve1")
        self.assertEqual(m, {("node", "pve1"): 0.45, ("lxc", 200): 0.05, ("qemu", 900): 0.08})
        hl.cluster_cpu("pve1")
        self.assertEqual(len(calls), 1, "cached between collect() and collect_vms()")

    def test_failure_keeps_old_values(self):
        hl = load()

        def boom(cmd, timeout=60):
            raise RuntimeError("pvesh failed")
        hl.ssh_json = boom
        self.assertEqual(hl.cluster_cpu("pve1"), {})

    def test_collect_uses_it(self):
        hl = load()
        answers = {
            "/status": {"cpu": 0, "memory": {"total": 8, "used": 2}, "pveversion": "pve-manager/9.3.1"},
            "/storage": [], "/lxc": [{"vmid": 200, "name": "Agent1", "status": "running", "cpu": 0}],
            "/cluster/resources": RESOURCES,
        }
        hl.node_name = lambda: "pve1"
        hl.ssh_json = lambda cmd, timeout=60: next(v for k, v in answers.items() if k in cmd)
        hl.ssh = lambda cmd, timeout=60, **k: (0, "6.8.0-pve 6.8.0-pve")
        host, cts = hl.collect({"host": {}, "containers": {}})
        self.assertEqual(host["cpu"], 0.45)
        self.assertEqual(cts[0]["cpu"], 0.05)


class Discovery(unittest.TestCase):
    def test_noisy_processes_left_out(self):
        ss = ('LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n'
              'LISTEN 0 4096 10.0.1.12:35835 0.0.0.0:* users:(("tailscaled",pid=9,fd=4))\n'
              'LISTEN 0 50 *:1716 *:* users:(("kdeconnectd",pid=7,fd=5))\n'
              'LISTEN 0 511 *:80 *:* users:(("nginx",pid=3,fd=6))\n')
        self.assertEqual(load().parse_listening(ss), [(22, "sshd"), (80, "nginx")])


class Packages(unittest.TestCase):
    def test_strict_names(self):
        out = ("Listing...\n"
               "libssl3t64/stable-security 3.5.4-1~deb13u2 amd64 [upgradable from: 3.5.4-1~deb13u1]\n"
               "-oDpkg::Pre-Invoke::=touch/x 1 amd64 [upgradable from: 0]\n"
               "g++-14/stable 14.2.0-19 amd64 [upgradable from: 14.2.0-18]\n")
        names = [p["name"] for p in load().parse_upgradable(out)]
        self.assertEqual(names, ["libssl3t64", "g++-14"])


if __name__ == "__main__":
    unittest.main()
