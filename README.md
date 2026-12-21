# guarded-agent-runner

[![CI](https://github.com/rcortez056-spec/guarded-agent-runner/actions/workflows/ci.yml/badge.svg)](https://github.com/rcortez056-spec/guarded-agent-runner/actions/workflows/ci.yml)

Run a team of AI agents through a duplicate guard, a loop watchdog and a tamper-evident ledger.

Multi-agent runs go wrong in three quiet ways: an action runs twice (two emails to the same customer), two agents hand work back and forth forever, or nobody can later prove what happened. `guarded-agent-runner` puts one small check in front of each of those, and writes every step to a log that shows if anyone edits it afterwards.

**Live demo:** https://rcortez056-spec.github.io/guarded-agent-runner/ (runs in your browser, scripted agents, no network)

## 30-second quickstart

```bash
git clone https://github.com/rcortez056-spec/guarded-agent-runner.git
cd guarded-agent-runner
python3 -m guarded_agent_runner demo
```

Python 3.11 or newer, standard library only. `pip install .` adds the `guarded-agent-runner` command. The demo uses stub agents and stub actions, so nothing real is contacted.

```
guarded-agent-runner demo (stub agents and stub actions, nothing real is contacted)

1. A normal run
   planner -> writer -> reviewer -> planner   done in 4 turns
   send_email welcome-1042: SUCCESS

2. The same request again
   send_email welcome-1042: BLOCKED (duplicate), nothing was sent twice
   planner -> writer -> reviewer -> planner   done in 4 turns

3. Two agents bouncing work back and forth
   HALTED by the watchdog at turn 6
   LOOP      dev -> qa -> dev repeated 3 times with nothing else in between
   REPEAT    qa sent dev the same message 3 times, so nothing new was added

4. The ledger
   22 entries, chain verified: ok

5. Someone edits one entry (in a copy of the ledger)
   verify: bad_hash at line 3: the entry was changed after it was written (or it was written with a secret key and none was given)
```

`examples/sample-ledger.jsonl` is the ledger that run produced. Check it, or read it as a table:

```bash
python3 -m guarded_agent_runner verify examples/sample-ledger.jsonl   # ok: 22 entries, chain verified
python3 -m guarded_agent_runner show examples/sample-ledger.jsonl
```

`verify` exits 0 when the chain is intact, 1 when it finds a problem, and 2 when the file cannot be read.

## How the three parts fit

```
agent turn  ->  Handoff / Act / Done

Act      ->  guard: duplicate? malformed? lock the key  ->  run the action  ->  ledger entry
Handoff  ->  ledger entry  ->  watchdog: same route again and again? same message again?
                                  yes: halt the run (ledger entry)    no: next agent's turn
Done     ->  ledger entry, run ends
```

- **Guard.** Every action carries an idempotency key. A second request with a key that is in flight or already succeeded is blocked, and the action does not run. Failures are recorded and never retried automatically.
- **Watchdog.** Every handoff is checked. The same route repeated three times in a row, or the same message sent three times along one route, halts the run. Agents that report waits can also be checked for deadlocks.
- **Ledger.** Every step is one line in a file, and each line carries the SHA-256 hash of the line before it. Change, delete, add or reorder an entry and `verify` points at the first line that no longer fits. With a secret key the hashes are HMAC-SHA-256 instead.

## Use it as a library

An agent is a function that takes a message and returns a move: `Handoff(to, message)`, `Act(action, key, payload, then=...)` or `Done(result)`.

```python
from guarded_agent_runner import Runner, Act, Done, verify_file

def planner(message, ctx):
    return Act("send_email", "welcome-1042", {"to": "dana@example.com"},
               then=lambda result: Done(result["status"]))

runner = Runner({"planner": planner},
                {"send_email": lambda p: {"delivered_to": p["to"]}},
                "run.jsonl")
print(runner.run("job-1", "planner").result)   # SUCCESS
print(runner.run("job-2", "planner").result)   # BLOCKED, same key
print(verify_file("run.jsonl").ok)             # True
runner.close()
```

`run` returns a `RunResult` with the status (`done`, `halted` or `error`), the turns taken, the route, any watchdog findings, the guard's result for every action, and the ledger's length and head hash. Other options: `state_path` keeps the guard's memory in a SQLite file so duplicates are still blocked after a restart, `max_turns` is a hard stop (default 50), `ledger_key` turns on HMAC hashes, and `watchdog_options` sets the loop thresholds.

## Where the parts come from

The three parts are copies of code from my other repos, with the original commit named at the top of each file. Nothing in those repos was changed.

| Part | Copied from | Commit |
|------|-------------|--------|
| `guard.py` | [sentinel_guard_engine](https://github.com/rcortez056-spec/sentinel_guard_engine), `guard_engine.py` (demo removed) | `fc0fac5` |
| `ledger/` | [agent-action-ledger](https://github.com/rcortez056-spec/agent-action-ledger), `actionledger/` | `04e2084` |
| `watchdog.py` | [handoff-watchdog](https://github.com/rcortez056-spec/handoff-watchdog), `handoff_watchdog/core.py` | `8165aa3` |

What is new here is `runner.py` (the turn loop that joins them), the demo and the command line.

## Honest limits

- **It runs one agent at a time.** The runner takes turns; it does not run agents in parallel. Deadlock checking only works if your agents report waits with `ctx.wait_on(...)`.
- **The guard covers one machine.** Its lock is a row in one SQLite file, so it does not coordinate across servers. A crash in the middle of an action leaves that key locked until a person clears it, and a failed action is never retried.
- **The ledger shows tampering, it does not prevent it.** Someone who can rewrite the whole file can recompute every hash, unless you use a secret key or keep the last hash somewhere they cannot reach. Entries cut off the end of the file are only noticed if you saved the earlier length or head hash and pass it to `verify_file` (the library does this, the command line does not).
- **The ledger does not check what the agent logs.** It proves entries were not changed after they were written. It does not prove the agent logged the right thing, and inputs are not signed at the source.
- **The ledger holds your messages and payloads as plain text.** Do not put secrets in them.
- **The watchdog is a heuristic.** A legitimate retry that repeats three times will be flagged; raise the thresholds with `watchdog_options` for that kind of workflow. It only finds exact repeats, not loops that keep changing slightly.
- **The demo is stubs.** The agents are plain functions and the email action sends nothing. It has not been tried with real model-driven agents or an agent framework.
- **Tested on made-up scenarios.** The 38 tests use hand-built runs, a 20-thread duplicate test and a tampering test. The three copied parts keep their own tests in their own repos.

## Browser demo

`docs/` holds the demo page. `docs/runner.js` is the same guard, watchdog, ledger and turn loop written again in JavaScript, and `tests/test_js_parity.py` runs both versions on ten scenarios with a fixed clock and transaction ids and checks that every ledger line is identical, hash included. The Python verifier also accepts the ledgers the JavaScript version writes. The JavaScript port only takes whole numbers in ledger data, and `ctx.waitOn` and `ctx.release` must be awaited.

## Tests

```bash
python3 -m unittest discover -s tests -t . -v
```

## License

MIT, copyright 2026 Ramon Cortez.
