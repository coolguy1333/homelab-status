"""The CI broker's own-load count: only the runner machine's busy threads, averaged like the kernel's 1-minute load.

The broker reads its config when it is imported, so these tests take just the functions they need out of its source.
"""
import ast
import glob
import math
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "deploy" / "ci-broker" / "gh-runner-broker"


def load_parts():
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    keep = [n for n in tree.body if (isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in ("busy_threads", "OwnLoad"))
            or (isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "LOAD_EVERY" for t in n.targets))]
    ns = {"glob": glob, "os": os, "math": math, "threading": threading, "time": time, "log": lambda msg: None}
    exec(compile(ast.Module(body=keep, type_ignores=[]), str(SRC), "exec"), ns)
    return ns


PARTS = load_parts()


class BusyThreadsTest(unittest.TestCase):
    def fake_proc(self, threads):
        """threads: {(pid, tid): stat line}"""
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(d))
        for (pid, tid), line in threads.items():
            t = Path(d, str(pid), "task", str(tid))
            t.mkdir(parents=True)
            (t / "stat").write_text(line)
        Path(d, "self").mkdir()           # non-numeric entries are not processes
        return d

    def test_counts_running_and_uninterruptible_threads_only(self):
        proc = self.fake_proc({
            (1, 1): "1 (systemd) S 0 1 1",
            (10, 10): "10 (node) R 1 10 10",
            (10, 11): "11 (node worker) R 1 10 10",      # a space in the name
            (20, 20): "20 (we(i)rd) D 1 20 20",          # ")" in the name
            (30, 30): "30 (chrome) Z 1 30 30",           # zombies don't count
            (40, 40): "40 (sleeper) S 1 40 40",
        })
        self.assertEqual(PARTS["busy_threads"](proc), 3)

    def test_skips_the_counting_thread(self):
        proc = self.fake_proc({(10, 10): "10 (python3) R 1 10 10", (10, 12): "12 (python3) R 1 10 10"})
        self.assertEqual(PARTS["busy_threads"](proc, skip=12), 1)

    def test_vanished_threads_are_ignored(self):
        proc = self.fake_proc({(10, 10): "10 (x) R 1 10 10"})
        os.remove(Path(proc, "10", "task", "10", "stat"))
        self.assertEqual(PARTS["busy_threads"](proc), 0)


class OwnLoadTest(unittest.TestCase):
    def test_starts_at_the_first_count_then_moves_like_a_one_minute_average(self):
        counts = iter([4] + [12] * 12)        # 1 + 12 samples, 5 s apart = one minute at 12
        load = PARTS["OwnLoad"](count=lambda: next(counts), every=5)
        self.assertEqual(load.sample(), 4.0)
        for _ in range(12):
            value = load.sample()
        # after one time constant the average has covered 1 - 1/e of the step from 4 to 12
        self.assertAlmostEqual(value, 12 - 8 / math.e, places=6)

    def test_no_value_until_the_first_count(self):
        self.assertIsNone(PARTS["OwnLoad"](count=lambda: 1).value)


if __name__ == "__main__":
    unittest.main()
