import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

from guarded_agent_runner import __version__
from guarded_agent_runner.cli import main

EXAMPLES = Path(__file__).resolve().parent.parent / "examples"


def run(*argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = main(list(argv))
    return code, out.getvalue(), err.getvalue()


class Demo(unittest.TestCase):
    def test_demo_shows_a_duplicate_a_loop_and_a_tamper(self):
        code, out, _ = run("demo")
        self.assertEqual(code, 0)
        self.assertIn("BLOCKED (duplicate)", out)
        self.assertIn("HALTED by the watchdog at turn 6", out)
        self.assertIn("LOOP", out)
        self.assertIn("22 entries, chain verified: ok", out)
        self.assertIn("bad_hash at line 3", out)

    def test_demo_output_is_the_same_every_time(self):
        self.assertEqual(run("demo")[1], run("demo")[1])

    def test_demo_can_keep_its_ledger_and_it_verifies(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "kept.jsonl")
            self.assertEqual(run("demo", "--ledger", path)[0], 0)
            code, out, _ = run("verify", path)
            self.assertEqual(code, 0)
            self.assertIn("22 entries", out)
            self.assertEqual(run("demo", "--ledger", path)[0], 2)  # will not overwrite


class VerifyAndShow(unittest.TestCase):
    def test_sample_ledger_verifies(self):
        code, out, _ = run("verify", str(EXAMPLES / "sample-ledger.jsonl"))
        self.assertEqual(code, 0)
        self.assertIn("chain verified", out)

    def test_tampered_ledger_exits_1(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "t.jsonl")
            raw = (EXAMPLES / "sample-ledger.jsonl").read_bytes().replace(b'"status":"SUCCESS"', b'"status":"BLOCKED"', 1)
            Path(path).write_bytes(raw)
            code, out, _ = run("verify", path)
        self.assertEqual(code, 1)
        self.assertIn("PROBLEM: bad_hash at line 3", out)

    def test_verify_json(self):
        code, out, _ = run("verify", str(EXAMPLES / "sample-ledger.jsonl"), "--json")
        self.assertEqual(code, 0)
        self.assertIn('"ok": true', out)

    def test_missing_file_exits_2(self):
        for command in ("verify", "show"):
            code, _, err = run(command, str(EXAMPLES / "nope.jsonl"))
            self.assertEqual(code, 2)
            self.assertIn("error", err)

    def test_key_env(self):
        code, _, err = run("verify", str(EXAMPLES / "sample-ledger.jsonl"), "--key-env", "NO_SUCH_VAR_X")
        self.assertEqual(code, 2)
        self.assertIn("NO_SUCH_VAR_X", err)
        with mock.patch.dict(os.environ, {"GAR_KEY": "wrong"}):
            code, _, _ = run("verify", str(EXAMPLES / "sample-ledger.jsonl"), "--key-env", "GAR_KEY")
        self.assertEqual(code, 1)

    def test_show_prints_a_table(self):
        code, out, _ = run("show", str(EXAMPLES / "sample-ledger.jsonl"))
        self.assertEqual(code, 0)
        self.assertIn("send_email key=welcome-1042 SUCCESS", out)
        self.assertIn("LOOP", out)

    def test_version(self):
        out = io.StringIO()
        with redirect_stdout(out), self.assertRaises(SystemExit) as ctx:
            main(["--version"])
        self.assertEqual(ctx.exception.code, 0)
        self.assertIn(__version__, out.getvalue())


if __name__ == "__main__":
    unittest.main()
