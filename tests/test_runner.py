import json
import os
import tempfile
import threading
import unittest

from guarded_agent_runner import (
    Act, Done, GuardEngine, Handoff, Ledger, Runner, StateStore, Watchdog, verify_file,
)
from guarded_agent_runner.demo import make_runner


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.ledger = os.path.join(self.dir.name, "ledger.jsonl")

    def runner(self, *args, **kwargs):
        made = Runner(*args, **kwargs)
        self.addCleanup(made.close)
        return made

    def demo(self, **kwargs):
        made = make_runner(self.ledger, **kwargs)
        self.addCleanup(made.close)
        return made

    def entries(self):
        with open(self.ledger, encoding="utf-8") as handle:
            return [json.loads(line) for line in handle]

    def actions_of(self, name):
        return [e for e in self.entries() if e["action"] == name]


class NormalRuns(Base):
    def test_a_normal_run_finishes_and_the_ledger_verifies(self):
        runner = self.demo()
        res = runner.run("t1", "planner", "Send Dana a welcome email.")
        self.assertEqual(res.status, "done")
        self.assertEqual(res.route, ["planner", "writer", "reviewer", "planner"])
        self.assertEqual(res.result, "welcome email approved")
        self.assertEqual([a["status"] for a in res.actions], ["SUCCESS"])
        check = verify_file(self.ledger)
        self.assertTrue(check.ok)
        self.assertEqual(check.entries, res.ledger_count)
        self.assertEqual(check.head, res.ledger_head)

    def test_the_ledger_records_each_step_in_order(self):
        runner = self.demo()
        runner.run("t1", "planner", "go")
        kinds = [e["action"] for e in self.entries()]
        self.assertEqual(kinds, ["run_started", "handoff", "action", "handoff", "handoff", "done", "run_finished"])
        self.assertTrue(all(e["data"]["task"] == "t1" for e in self.entries()))

    def test_a_duplicate_request_is_blocked_and_the_action_runs_once(self):
        sent = []
        runner = self.runner(
            {"a": lambda m, c: Act("send", "k1", {"n": 1}, then=lambda r: Done(r["status"]))},
            {"send": lambda p: sent.append(p) or {"ok": True}},
            self.ledger,
        )
        first = runner.run("t1", "a")
        second = runner.run("t2", "a")
        self.assertEqual((first.result, second.result), ("SUCCESS", "BLOCKED"))
        self.assertEqual(len(sent), 1)
        statuses = [e["data"]["status"] for e in self.actions_of("action")]
        self.assertEqual(statuses, ["SUCCESS", "BLOCKED"])

    def test_guard_state_in_a_file_survives_a_restart(self):
        state = os.path.join(self.dir.name, "state.sqlite")
        sent = []
        agents = {"a": lambda m, c: Act("send", "k1", {}, then=lambda r: Done(r["status"]))}
        actions = {"send": lambda p: sent.append(1) or {}}
        one = self.runner(agents, actions, self.ledger, state_path=state).run("t1", "a")
        two = self.runner(agents, actions, self.ledger, state_path=state).run("t2", "a")
        self.assertEqual((one.result, two.result), ("SUCCESS", "BLOCKED"))
        self.assertEqual(len(sent), 1)
        self.assertTrue(verify_file(self.ledger).ok)

    def test_a_failing_action_is_recorded_not_retried(self):
        calls = []

        def boom(payload):
            calls.append(1)
            raise ConnectionError("down")

        runner = self.runner({"a": lambda m, c: Act("boom", "k", {}, then=lambda r: Done(r["status"]))},
                        {"boom": boom}, self.ledger)
        res = runner.run("t", "a")
        self.assertEqual(res.result, "ERROR")
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(runner.guard.store.manual_review_queue()), 1)

    def test_act_with_a_plain_move_then(self):
        runner = self.runner({"a": lambda m, c: Act("x", "k", {}, then=Done("fin"))}, {"x": lambda p: {}}, self.ledger)
        self.assertEqual(runner.run("t", "a").result, "fin")

    def test_act_with_no_then_finishes(self):
        runner = self.runner({"a": lambda m, c: Act("x", "k", {})}, {"x": lambda p: {}}, self.ledger)
        self.assertEqual(runner.run("t", "a").status, "done")

    def test_a_malformed_action_is_blocked_by_the_guard_rules(self):
        runner = self.runner({"a": lambda m, c: Act("x", "k", "not a dict", then=lambda r: Done(r["status"]))},
                        {"x": lambda p: {}}, self.ledger)
        self.assertEqual(runner.run("t", "a").result, "BLOCKED")


class Halts(Base):
    def test_ping_pong_is_halted_at_turn_6(self):
        runner = self.demo()
        res = runner.run("u1", "dev", "go")
        self.assertEqual(res.status, "halted")
        self.assertEqual(res.turns, 6)
        self.assertEqual({f.kind for f in res.findings}, {"handoff_loop", "repeated_message"})
        halt = self.actions_of("halt")[-1]
        self.assertEqual(halt["agent"], "watchdog")
        self.assertEqual({f["kind"] for f in halt["data"]["findings"]}, {"handoff_loop", "repeated_message"})
        self.assertTrue(verify_file(self.ledger).ok)

    def test_a_halted_run_does_not_hide_an_earlier_good_run(self):
        runner = self.demo()
        runner.run("a", "planner", "go")
        runner.run("b", "dev", "go")
        self.assertEqual(verify_file(self.ledger).entries, len(self.entries()))

    def test_turn_limit_stops_a_run_that_never_ends(self):
        # A ring of five agents with changing messages: no repeat the watchdog can see in 4 turns.
        names = ["a", "b", "c", "d", "e"]
        agents = {n: (lambda nxt: lambda m, c: Handoff(nxt, f"turn {c.turn}"))(names[(i + 1) % 5])
                  for i, n in enumerate(names)}
        runner = self.runner(agents, {}, self.ledger, max_turns=4)
        res = runner.run("t", "a")
        self.assertEqual(res.status, "halted")
        self.assertIn("turn limit", res.reason)
        self.assertEqual(res.turns, 4)
        self.assertTrue(verify_file(self.ledger).ok)

    def test_deadlock_through_ctx_wait_on(self):
        def a(m, c):
            c.wait_on("b")
            return Handoff("b", "your turn")

        def b(m, c):
            c.wait_on("a")
            return Done()

        res = self.runner({"a": a, "b": b}, {}, self.ledger).run("t", "a")
        self.assertEqual(res.status, "halted")
        self.assertEqual([f.kind for f in res.findings], ["deadlock"])
        self.assertTrue(verify_file(self.ledger).ok)

    def test_release_clears_a_wait(self):
        def a(m, c):
            c.wait_on("b")
            c.release()
            return Handoff("b", "go")

        def b(m, c):
            c.wait_on("a")
            return Done("fine")

        res = self.runner({"a": a, "b": b}, {}, self.ledger).run("t", "a")
        self.assertEqual(res.status, "done")

    def test_watchdog_settings_are_passed_through(self):
        runner = self.demo(watchdog_options={"min_repeats": 5, "same_message": 9})
        res = runner.run("u", "dev", "go")
        self.assertEqual(res.status, "halted")
        self.assertEqual(res.turns, 10)  # five round trips


class Errors(Base):
    def test_an_agent_that_crashes_ends_the_run_with_an_error(self):
        def bad(m, c):
            raise RuntimeError("oops")

        res = self.runner({"a": bad}, {}, self.ledger).run("t", "a")
        self.assertEqual(res.status, "error")
        self.assertIn("RuntimeError: oops", res.reason)
        self.assertEqual(self.actions_of("agent_error")[0]["agent"], "a")

    def test_handoff_to_an_unknown_agent(self):
        res = self.runner({"a": lambda m, c: Handoff("ghost", "hi")}, {}, self.ledger).run("t", "a")
        self.assertEqual(res.status, "error")
        self.assertIn("ghost", res.reason)

    def test_an_agent_returning_something_else(self):
        res = self.runner({"a": lambda m, c: "text"}, {}, self.ledger).run("t", "a")
        self.assertEqual(res.status, "error")
        self.assertIn("str", res.reason)

    def test_bad_arguments(self):
        with self.assertRaises(ValueError):
            Runner({}, {}, self.ledger)
        with self.assertRaises(ValueError):
            Runner({"a": lambda m, c: Done()}, {}, self.ledger, max_turns=0)
        with self.assertRaises(ValueError):
            Runner({"a": lambda m, c: Done()}, {}, self.ledger, watchdog_options={"min_repeats": 1})
        runner = self.runner({"a": lambda m, c: Done()}, {}, self.ledger)
        with self.assertRaises(ValueError):
            runner.run("t", "nobody")
        with self.assertRaises(ValueError):
            runner.run("  ", "a")


class TamperEvidence(Base):
    def test_editing_one_entry_is_caught_at_that_line(self):
        self.demo().run("t", "planner", "go")
        with open(self.ledger, "rb") as handle:
            raw = handle.read()
        with open(self.ledger, "wb") as handle:
            handle.write(raw.replace(b'"status":"SUCCESS"', b'"status":"BLOCKED"', 1))
        result = verify_file(self.ledger)
        self.assertFalse(result.ok)
        self.assertEqual(result.problem.kind, "bad_hash")
        self.assertEqual(result.problem.line, 3)

    def test_deleting_an_entry_is_caught(self):
        self.demo().run("t", "planner", "go")
        with open(self.ledger, "rb") as handle:
            lines = handle.read().splitlines(keepends=True)
        del lines[2]
        with open(self.ledger, "wb") as handle:
            handle.write(b"".join(lines))
        self.assertFalse(verify_file(self.ledger).ok)

    def test_a_secret_key_makes_the_chain_unforgeable_without_it(self):
        runner = self.demo(ledger_key=b"secret")
        runner.run("t", "planner", "go")
        self.assertTrue(verify_file(self.ledger, key=b"secret").ok)
        self.assertFalse(verify_file(self.ledger).ok)


class CopiedParts(unittest.TestCase):
    """The three parts were copied in from other repos; check they still do their job here."""

    def test_guard_lets_only_one_of_many_simultaneous_duplicates_run(self):
        ran = []
        store = StateStore()
        self.addCleanup(store._conn.close)
        engine = GuardEngine(store, {"go": lambda p: ran.append(1) or {}})
        outcomes = []

        def hit():
            outcomes.append(engine.submit({"idempotency_key": "k", "action": "go", "payload": {}})["status"])

        threads = [threading.Thread(target=hit) for _ in range(20)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(len(ran), 1)
        self.assertEqual(outcomes.count("SUCCESS"), 1)
        self.assertEqual(outcomes.count("BLOCKED"), 19)

    def test_watchdog_flags_a_ping_pong(self):
        dog = Watchdog()
        found = []
        for _ in range(3):
            found += dog.observe({"from": "a", "to": "b"}) + dog.observe({"from": "b", "to": "a"})
        self.assertEqual([f.kind for f in found], ["handoff_loop"])

    def test_ledger_appends_and_verifies(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "l.jsonl")
            ledger = Ledger(path)
            ledger.append("a", "x", {"n": 1})
            ledger.append("a", "y", {})
            self.assertTrue(verify_file(path).ok)
            self.assertEqual(ledger.head()[0], 2)


if __name__ == "__main__":
    unittest.main()
