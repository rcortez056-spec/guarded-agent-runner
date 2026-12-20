// Runs the same scenarios as tests/test_js_parity.py with the JavaScript port and prints the
// ledger lines as JSON. Fixed clock and transaction ids, so the output can be compared exactly.
const G = require("../docs/runner.js");

function make(agents, actions, options) {
  let t = 0, n = 0;
  return new G.Runner(agents, actions, Object.assign({
    clock: () => "2026-01-01T00:00:" + String(++t).padStart(2, "0") + "+00:00",
    newTxId: () => "TX-" + String(++n).padStart(4, "0"),
  }, options || {}));
}

const sendEmail = (p) => ({ delivered_to: p.to });
const named = (name, message) => { const e = new Error(message); e.name = name; return e; };

const agents = {
  planner: (m) => (m.startsWith("Approved") ? G.Done("welcome email approved") : G.Handoff("writer", m)),
  writer: () => G.Act("send_email", "welcome-1042", { to: "dana@example.com" },
    (res) => G.Handoff("reviewer", "send_email " + res.status.toLowerCase() + ".")),
  reviewer: (m) => G.Handoff("planner", m.includes("success") ? "Approved." : "Approved, nothing was sent twice."),
  dev: (m, ctx) => G.Handoff("qa", "Done, attempt " + ctx.turn + "."),
  qa: () => G.Handoff("dev", "Tests are missing. Fix and resubmit."),
};

const scenarios = {
  async normal_then_duplicate() {
    const r = make(agents, { send_email: sendEmail });
    const a = await r.run("welcome-1", "planner", "Send the welcome email");
    const b = await r.run("welcome-2", "planner", "Send the welcome email");
    return [r, [a, b]];
  },
  async loop() {
    const r = make(agents, {});
    return [r, [await r.run("ship", "dev", "Build it")]];
  },
  async deadlock() {
    const r = make({
      a: async (m, ctx) => { await ctx.waitOn("b"); return G.Handoff("b", "your turn"); },
      b: async (m, ctx) => { await ctx.waitOn("a"); return G.Handoff("a", "never sent"); },
    }, {});
    return [r, [await r.run("lock", "a", "go")]];
  },
  async release_then_done() {
    const r = make({
      a: async (m, ctx) => { await ctx.waitOn("b"); await ctx.release(); return G.Handoff("b", "go on"); },
      b: async (m, ctx) => { await ctx.waitOn("a"); await ctx.release(); return G.Done("fine"); },
    }, {});
    return [r, [await r.run("calm", "a", "go")]];
  },
  async action_fails() {
    const r = make({ a: () => G.Act("boom", "k-1", { x: 1 }) }, {
      boom: () => { throw named("ValueError", "bad input"); },
    });
    return [r, [await r.run("fail", "a", "go")]];
  },
  async agent_crash() {
    const r = make({ a: () => { throw named("RuntimeError", "it broke"); } }, {});
    return [r, [await r.run("crash", "a", "go")]];
  },
  async bad_return() {
    const r = make({ a: () => "oops" }, {});
    return [r, [await r.run("bad", "a", "go")]];
  },
  async unknown_handoff() {
    const r = make({ a: () => G.Handoff("ghost", "hi") }, {});
    return [r, [await r.run("ghost", "a", "go")]];
  },
  async turn_limit() {
    const r = make({
      x: (m, ctx) => G.Handoff("y", "m" + ctx.turn),
      y: (m, ctx) => G.Handoff("z", "m" + ctx.turn),
      z: (m, ctx) => G.Handoff("x", "m" + ctx.turn),
    }, {}, { maxTurns: 4 });
    return [r, [await r.run("long", "x", "go")]];
  },
  async rejected_actions() {
    const r = make({
      a: (m, ctx) => {
        const step = ctx.results.length;
        if (step === 0) return G.Act("nope", "k1", {}, G.Handoff("a", "again " + step));
        if (step === 1) return G.Act("send_email", "k2", "text", G.Handoff("a", "again " + step));
        if (step === 2) return G.Act("send_email", "", { to: "x" }, G.Handoff("a", "again " + step));
        return G.Done(ctx.results.map((x) => x.status));
      },
    }, { send_email: sendEmail });
    return [r, [await r.run("bad-actions", "a", "go")]];
  },
};

(async () => {
  const out = {};
  for (const name of Object.keys(scenarios)) {
    const [runner, results] = await scenarios[name]();
    out[name] = {
      lines: runner.ledger.lines,
      results: results.map((x) => ({
        status: x.status, turns: x.turns, route: x.route, result: x.result, reason: x.reason,
        findings: x.findings.map((f) => f.kind), statuses: x.actions.map((a) => a.status),
        ledgerCount: x.ledgerCount, ledgerHead: x.ledgerHead,
      })),
    };
  }
  process.stdout.write(JSON.stringify(out));
})();
