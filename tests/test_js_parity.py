"""The browser demo runs docs/runner.js. This checks it against the Python package.

Both versions run the same scenarios with a fixed clock and fixed transaction ids, and every
ledger line has to come out byte for byte the same, hash included. Skipped if Node is missing.
"""

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from guarded_agent_runner.demo import dev, planner, qa, reviewer, send_email, writer
from guarded_agent_runner.ledger import verify_file
from guarded_agent_runner.runner import Act, Done, Handoff, Runner

ROOT = Path(__file__).resolve().parent.parent


def make(tmp, name, agents, actions, **options):
    runner = Runner(agents, actions, Path(tmp) / f"{name}.jsonl", **options)
    ticks = iter(range(1, 10_000))
    ids = iter(range(1, 10_000))
    runner.ledger._clock = lambda: f"2026-01-01T00:00:{next(ticks):02d}+00:00"
    runner.guard._new_tx_id = lambda: f"TX-{next(ids):04d}"
    return runner


def summary(res):
    return {
        "status": res.status, "turns": res.turns, "route": res.route, "result": res.result,
        "reason": res.reason, "findings": [f.kind for f in res.findings],
        "statuses": [a["status"] for a in res.actions],
        "ledgerCount": res.ledger_count, "ledgerHead": res.ledger_head,
    }


class Boom(Exception):
    pass


def python_scenarios(tmp):
    demo_agents = {"planner": planner, "writer": writer, "reviewer": reviewer, "dev": dev, "qa": qa}
    out = {}

    def finish(name, runner, results):
        out[name] = {"lines": Path(runner.ledger.path).read_text().splitlines(),
                     "results": [summary(r) for r in results]}
        runner.close()

    r = make(tmp, "normal", demo_agents, {"send_email": send_email})
    finish("normal_then_duplicate", r, [
        r.run("welcome-1", "planner", "Send the welcome email"),
        r.run("welcome-2", "planner", "Send the welcome email")])

    r = make(tmp, "loop", demo_agents, {})
    finish("loop", r, [r.run("ship", "dev", "Build it")])

    def a_dead(m, ctx):
        ctx.wait_on("b")
        return Handoff("b", "your turn")

    def b_dead(m, ctx):
        ctx.wait_on("a")
        return Handoff("a", "never sent")

    r = make(tmp, "deadlock", {"a": a_dead, "b": b_dead}, {})
    finish("deadlock", r, [r.run("lock", "a", "go")])

    def a_calm(m, ctx):
        ctx.wait_on("b")
        ctx.release()
        return Handoff("b", "go on")

    def b_calm(m, ctx):
        ctx.wait_on("a")
        ctx.release()
        return Done("fine")

    r = make(tmp, "release", {"a": a_calm, "b": b_calm}, {})
    finish("release_then_done", r, [r.run("calm", "a", "go")])

    def fails(payload):
        raise ValueError("bad input")

    r = make(tmp, "fails", {"a": lambda m, c: Act("boom", "k-1", {"x": 1})}, {"boom": fails})
    finish("action_fails", r, [r.run("fail", "a", "go")])

    class RuntimeError_(Exception):
        pass

    RuntimeError_.__name__ = "RuntimeError"

    def crash(m, ctx):
        raise RuntimeError_("it broke")

    r = make(tmp, "crash", {"a": crash}, {})
    finish("agent_crash", r, [r.run("crash", "a", "go")])

    r = make(tmp, "badret", {"a": lambda m, c: "oops"}, {})
    finish("bad_return", r, [r.run("bad", "a", "go")])

    r = make(tmp, "ghost", {"a": lambda m, c: Handoff("ghost", "hi")}, {})
    finish("unknown_handoff", r, [r.run("ghost", "a", "go")])

    r = make(tmp, "limit", {
        "x": lambda m, c: Handoff("y", f"m{c.turn}"),
        "y": lambda m, c: Handoff("z", f"m{c.turn}"),
        "z": lambda m, c: Handoff("x", f"m{c.turn}"),
    }, {}, max_turns=4)
    finish("turn_limit", r, [r.run("long", "x", "go")])

    def rejected(m, ctx):
        step = len(ctx.results)
        again = Handoff("a", f"again {step}")
        if step == 0:
            return Act("nope", "k1", {}, again)
        if step == 1:
            return Act("send_email", "k2", "text", again)
        if step == 2:
            return Act("send_email", "", {"to": "x"}, again)
        return Done([x["status"] for x in ctx.results])

    r = make(tmp, "rejected", {"a": rejected}, {"send_email": send_email})
    finish("rejected_actions", r, [r.run("bad-actions", "a", "go")])
    return out


@unittest.skipUnless(shutil.which("node"), "Node is not installed")
class JsParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        proc = subprocess.run(["node", str(ROOT / "tests" / "js_scenarios.js")],
                              capture_output=True, text=True, check=True, timeout=60)
        cls.js = json.loads(proc.stdout)
        cls._tmp = tempfile.TemporaryDirectory()
        cls.py = python_scenarios(cls._tmp.name)

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def test_same_scenarios(self):
        self.assertEqual(sorted(self.js), sorted(self.py))

    def test_results_match(self):
        for name in self.py:
            with self.subTest(name):
                self.assertEqual(self.js[name]["results"], self.py[name]["results"])

    def test_ledger_lines_are_identical(self):
        for name in self.py:
            with self.subTest(name):
                self.assertEqual(self.js[name]["lines"], self.py[name]["lines"])

    def test_python_verifier_accepts_the_js_ledger(self):
        for name, data in self.js.items():
            with self.subTest(name):
                path = Path(self._tmp.name) / f"js-{name}.jsonl"
                path.write_text("\n".join(data["lines"]) + "\n")
                self.assertTrue(verify_file(path).ok)


if __name__ == "__main__":
    unittest.main()
