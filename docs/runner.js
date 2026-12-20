/* guarded-agent-runner in plain JavaScript.
 *
 * The same guard, watchdog, ledger and turn loop as the Python package, so the demo page runs the
 * real logic in the browser. tests/test_js_parity.py runs both versions on the same scenarios and
 * checks that every ledger line comes out byte for byte the same.
 *
 * Limits of this port: ledger data may only contain text, whole numbers, booleans, null, lists and
 * objects (no fractions), and message text is compared with plain-text rules (ASCII spacing and case).
 */
(function (root) {
  "use strict";

  const GENESIS = "0".repeat(64);
  const FIELDS = ["seq", "ts", "agent", "action", "data", "prev", "hash"];

  // ---- helpers ----------------------------------------------------------------------------------

  function cmp(a, b) {
    const x = Array.from(a), y = Array.from(b);
    const n = Math.min(x.length, y.length);
    for (let i = 0; i < n; i++) {
      const d = x[i].codePointAt(0) - y[i].codePointAt(0);
      if (d) return d;
    }
    return x.length - y.length;
  }

  function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

  function stable(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") {
      if (!Number.isSafeInteger(v)) throw new Error("only whole numbers are supported in this port");
      return String(v);
    }
    if (typeof v === "string") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
    if (typeof v === "object") {
      const keys = Object.keys(v).sort(cmp);
      return "{" + keys.map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
    }
    throw new Error("unsupported value in ledger data");
  }

  function plain(v) { return JSON.parse(stable(v)); }

  async function sha256Hex(text) {
    const buf = await root.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function isHash(v) { return typeof v === "string" && /^[0-9a-f]{64}$/.test(v); }

  function defaultClock() { return new Date().toISOString(); }

  // ---- ledger -----------------------------------------------------------------------------------

  class Ledger {
    constructor(clock) {
      this.clock = clock || defaultClock;
      this.lines = [];
      this.seq = 0;
      this.prev = GENESIS;
    }

    async append(agent, action, data) {
      if (typeof agent !== "string" || !agent.trim()) throw new Error("agent must be non-empty text");
      if (typeof action !== "string" || !action.trim()) throw new Error("action must be non-empty text");
      const entry = { seq: this.seq + 1, ts: this.clock(), agent, action, data: data || {}, prev: this.prev };
      entry.hash = await sha256Hex(stable(entry));
      this.lines.push(stable(entry));
      this.seq = entry.seq;
      this.prev = entry.hash;
      return entry;
    }

    head() { return [this.seq, this.prev]; }
  }

  async function verifyLines(lines) {
    let count = 0, prev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      const n = i + 1;
      const fail = (kind, message) => ({ ok: false, entries: count, head: prev, problem: { line: n, kind, message } });
      const text = lines[i];
      if (!text.trim()) return fail("blank_line", "blank line in the ledger");
      let entry;
      try { entry = JSON.parse(text); } catch (e) { return fail("bad_json", "not valid JSON (" + e.message + ")"); }
      if (!isObject(entry) || Object.keys(entry).length !== FIELDS.length || !FIELDS.every((f) => f in entry)) {
        return fail("bad_shape", "an entry needs exactly these fields: " + FIELDS.join(", "));
      }
      if (!Number.isInteger(entry.seq) || typeof entry.ts !== "string"
          || typeof entry.agent !== "string" || !entry.agent
          || typeof entry.action !== "string" || !entry.action
          || !isObject(entry.data) || !isHash(entry.prev) || !isHash(entry.hash)) {
        return fail("bad_shape", "a field has the wrong type");
      }
      if (entry.seq !== count + 1) {
        return fail("bad_seq", "expected entry " + (count + 1) + ", found " + entry.seq + " (an entry was removed, added or moved)");
      }
      if (entry.prev !== prev) {
        return fail("bad_prev", "does not point at the entry before it (an entry was removed, added or moved)");
      }
      const body = Object.assign({}, entry);
      delete body.hash;
      if ((await sha256Hex(stable(body))) !== entry.hash) {
        return fail("bad_hash", "the entry was changed after it was written");
      }
      count = entry.seq;
      prev = entry.hash;
    }
    return { ok: true, entries: count, head: prev, problem: null };
  }

  // ---- guard ------------------------------------------------------------------------------------

  class Guard {
    constructor(actions, newTxId) {
      this.actions = Object.assign({}, actions);
      this.transactions = [];
      this.manualReview = [];
      let n = 0;
      this.newTxId = newTxId || (() => "TX-" + String(++n).padStart(4, "0"));
    }

    findActive(key, exceptId) {
      if (!key) return null;
      const hit = this.transactions.find((t) => t.key === key && t.id !== exceptId && (t.status === "LOCKED" || t.status === "SUCCESS"));
      return hit ? hit.id : null;
    }

    validate(req, key) {
      if (Object.keys(req).length === 0) return "Request must be a JSON object";
      if (!key) return "Missing or empty 'idempotency_key'";
      if (typeof req.action !== "string" || !Object.prototype.hasOwnProperty.call(this.actions, req.action)) {
        return "Unknown action '" + (req.action === undefined || req.action === null ? "None" : req.action) + "'";
      }
      if (!isObject(req.payload)) return "'payload' must be an object";
      return null;
    }

    submit(request) {
      const id = this.newTxId();
      const req = isObject(request) ? request : {};
      const raw = req.idempotency_key;
      const key = raw ? String(raw).trim() : "";
      const tx = { id, key, status: "INCOMING" };
      this.transactions.push(tx);
      const finish = (status, result, error) => {
        tx.status = status;
        return { tx_id: id, status, result: result === undefined ? null : result, error: error === undefined ? null : error };
      };

      const other = this.findActive(key, id);
      if (other) return finish("BLOCKED", null, "Duplicate: key already locked or completed by " + other);
      const problem = this.validate(req, key);
      if (problem) return finish("BLOCKED", null, problem);
      tx.status = "LOCKED";
      try {
        const result = this.actions[req.action](req.payload);
        return finish("SUCCESS", result === undefined ? null : plain(result), null);
      } catch (err) {
        const message = (err && err.name ? err.name : "Error") + ": " + (err && err.message !== undefined ? err.message : String(err));
        this.manualReview.push({ tx_id: id, reason: message });
        return finish("ERROR", null, message);
      }
    }
  }

  // ---- watchdog ---------------------------------------------------------------------------------

  function text(obj, key, etype) {
    const v = obj[key];
    if (typeof v !== "string" || !v.trim()) throw new Error("a " + etype + " event needs a non-empty text field '" + key + "'");
    return v.trim();
  }

  function parseEvent(obj) {
    if (!isObject(obj)) throw new Error("expected an object");
    let etype = obj.type;
    if ((etype === undefined || etype === null) && "from" in obj && "to" in obj) etype = "handoff";
    if (etype !== "handoff" && etype !== "wait" && etype !== "release") throw new Error("'type' must be one of handoff, wait, release");
    const task = typeof obj.task === "string" && obj.task.trim() ? obj.task.trim() : null;
    const ev = { type: etype, task, message: typeof obj.message === "string" ? obj.message : null };
    if (etype === "handoff") { ev.from = text(obj, "from", etype); ev.to = text(obj, "to", etype); }
    else if (etype === "wait") { ev.agent = text(obj, "agent", etype); ev.on = text(obj, "on", etype); }
    else ev.agent = text(obj, "agent", etype);
    return ev;
  }

  function canonicalBlock(block) {
    let best = null;
    for (let i = 0; i < block.length; i++) {
      const rot = block.slice(i).concat(block.slice(0, i));
      if (best === null || cmpBlocks(rot, best) < 0) best = rot;
    }
    return best;
  }

  function cmpBlocks(a, b) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const d = cmp(a[i][0], b[i][0]) || cmp(a[i][1], b[i][1]);
      if (d) return d;
    }
    return a.length - b.length;
  }

  function routeText(block) {
    const chained = block.every((hop, i) => hop[1] === block[(i + 1) % block.length][0]);
    if (chained) return [block[0][0]].concat(block.map((h) => h[1])).join(" -> ");
    return block.map((h) => h[0] + " -> " + h[1]).join(", ");
  }

  class Watchdog {
    constructor(opts) {
      opts = opts || {};
      this.minRepeats = opts.min_repeats === undefined ? 3 : opts.min_repeats;
      this.maxCycle = opts.max_cycle === undefined ? 6 : opts.max_cycle;
      this.sameMessage = opts.same_message === undefined ? 3 : opts.same_message;
      for (const [name, value, low] of [["min_repeats", this.minRepeats, 2], ["max_cycle", this.maxCycle, 1], ["same_message", this.sameMessage, 2]]) {
        if (!Number.isInteger(value) || value < low) throw new Error(name + " must be a whole number of at least " + low);
      }
      this.eventsSeen = 0;
      this.hops = new Map();
      this.activeLoop = new Map();
      this.msgCounts = new Map();
      this.waits = new Map();
      this.reportedDeadlocks = new Set();
    }

    observe(event) {
      const ev = parseEvent(event);
      this.eventsSeen += 1;
      const index = this.eventsSeen;
      if (ev.type === "handoff") return this.onHandoff(ev, index);
      if (ev.type === "wait") return this.onWait(ev, index);
      return this.onRelease(ev);
    }

    periodicTail(history) {
      for (let size = 1; size <= this.maxCycle; size++) {
        const need = size * this.minRepeats;
        if (history.length < need) break;
        const tail = history.slice(history.length - need);
        const block = tail.slice(0, size);
        let same = true;
        for (let i = 0; i < need && same; i++) {
          const a = tail[i], b = block[i % size];
          same = a[0] === b[0] && a[1] === b[1];
        }
        if (same) return block;
      }
      return null;
    }

    onHandoff(ev, index) {
      const found = [];
      const task = ev.task;
      const hop = [ev.from, ev.to];
      if (!this.hops.has(task)) this.hops.set(task, []);
      const hops = this.hops.get(task);
      hops.push(hop);
      while (hops.length > this.maxCycle * this.minRepeats) hops.shift();
      const block = this.periodicTail(hops);
      const key = block ? JSON.stringify(canonicalBlock(block)) : null;
      if (key !== null && key !== (this.activeLoop.has(task) ? this.activeLoop.get(task) : null)) {
        const agents = [];
        for (const pair of block) for (const name of pair) if (!agents.includes(name)) agents.push(name);
        found.push({
          kind: "handoff_loop", event: index, task, agents,
          detail: routeText(block) + " repeated " + this.minRepeats + " times with nothing else in between",
        });
      }
      this.activeLoop.set(task, key);

      const msg = ev.message;
      if (msg && msg.trim()) {
        const normal = msg.split(/\s+/).filter(Boolean).join(" ").toLowerCase();
        const msgKey = JSON.stringify([task, hop, normal]);
        const count = (this.msgCounts.get(msgKey) || 0) + 1;
        this.msgCounts.set(msgKey, count);
        if (count === this.sameMessage) {
          found.push({
            kind: "repeated_message", event: index, task, agents: hop.slice(),
            detail: hop[0] + " sent " + hop[1] + " the same message " + count + " times, so nothing new was added",
          });
        }
      }
      return found;
    }

    path(start, goal) {
      const stack = [[start, [start]]];
      const seen = new Set();
      while (stack.length) {
        const [node, path] = stack.pop();
        if (node === goal) return path;
        if (seen.has(node)) continue;
        seen.add(node);
        const next = Array.from(this.waits.get(node) || []).sort(cmp).reverse();
        for (const n of next) stack.push([n, path.concat([n])]);
      }
      return null;
    }

    onWait(ev, index) {
      const { agent, on } = ev;
      if (!this.waits.has(agent)) this.waits.set(agent, new Set());
      this.waits.get(agent).add(on);
      const path = this.path(on, agent);
      if (path === null) return [];
      const members = [agent].concat(path.slice(0, -1));
      const key = JSON.stringify(Array.from(new Set(members)).sort(cmp));
      if (this.reportedDeadlocks.has(key)) return [];
      this.reportedDeadlocks.add(key);
      const cycle = [agent].concat(path).join(" -> ");
      return [{
        kind: "deadlock", event: index, task: ev.task, agents: members,
        detail: cycle + ": each one is waiting on the next, so none of them can continue",
      }];
    }

    onRelease(ev) {
      this.waits.delete(ev.agent);
      for (const key of Array.from(this.reportedDeadlocks)) {
        if (JSON.parse(key).includes(ev.agent)) this.reportedDeadlocks.delete(key);
      }
      return [];
    }
  }

  // ---- runner -----------------------------------------------------------------------------------

  const Handoff = (to, message) => ({ type: "handoff", to, message: message === undefined ? "" : message });
  const Done = (result) => ({ type: "done", result: result === undefined ? null : result });
  // The follow-up is called `next`, not `then`: an object with a `then` method is treated as a promise and awaited.
  const Act = (action, key, payload, next) => ({ type: "act", action, key, payload, next: next === undefined ? null : next });

  class RunHalted extends Error {
    constructor(findings) {
      super(findings.map((f) => f.detail).join("; "));
      this.name = "RunHalted";
      this.findings = findings;
    }
  }

  function typeName(move) {
    if (move && move.type === "handoff") return "Handoff";
    if (move && move.type === "act") return "Act";
    if (move && move.type === "done") return "Done";
    if (typeof move === "string") return "str";
    if (move === null || move === undefined) return "NoneType";
    return typeof move;
  }

  class Runner {
    constructor(agents, actions, options) {
      options = options || {};
      if (!agents || Object.keys(agents).length === 0) throw new Error("at least one agent is needed");
      this.agents = Object.assign({}, agents);
      this.maxTurns = options.maxTurns === undefined ? 50 : options.maxTurns;
      if (!Number.isInteger(this.maxTurns) || this.maxTurns < 1) throw new Error("max_turns must be a whole number of at least 1");
      this.watchdogOptions = options.watchdog || {};
      new Watchdog(this.watchdogOptions);
      this.guard = new Guard(actions, options.newTxId);
      this.ledger = new Ledger(options.clock);
    }

    async run(task, start, message) {
      if (typeof task !== "string" || !task.trim()) throw new Error("task must be non-empty text");
      if (!Object.prototype.hasOwnProperty.call(this.agents, start)) throw new Error("unknown start agent '" + start + "'");
      return new Run(this, task.trim()).execute(start, message === undefined ? "" : message);
    }
  }

  class Run {
    constructor(runner, task) {
      this.runner = runner;
      this.task = task;
      this.watchdog = new Watchdog(runner.watchdogOptions);
      this.route = [];
      const run = this;
      this.ctx = {
        task, turn: 0, agent: "", results: [],
        get lastResult() { return this.results.length ? this.results[this.results.length - 1] : null; },
        waitOn(other) { return run.wait(this.agent, other); },
        release() { return run.release(this.agent); },
      };
    }

    log(agent, action, data) {
      return this.runner.ledger.append(agent, action, plain(Object.assign({ task: this.task }, data)));
    }

    result(status, extra) {
      extra = extra || {};
      const [count, head] = this.runner.ledger.head();
      return {
        status, turns: this.route.length, route: this.route.slice(),
        result: extra.result === undefined ? null : extra.result,
        reason: extra.reason === undefined ? null : extra.reason,
        findings: extra.findings || [], actions: this.ctx.results.slice(),
        ledgerCount: count, ledgerHead: head,
      };
    }

    async halt(findings) {
      await this.log("watchdog", "halt", { findings });
      return this.result("halted", { reason: findings.map((f) => f.detail).join("; "), findings });
    }

    async wait(agent, other) {
      const found = this.watchdog.observe({ type: "wait", agent, on: other, task: this.task });
      await this.log(agent, "wait", { on: other });
      if (found.length) throw new RunHalted(found);
    }

    async release(agent) {
      this.watchdog.observe({ type: "release", agent, task: this.task });
      await this.log(agent, "release", {});
    }

    async execute(start, message) {
      await this.log("runner", "run_started", { start, message });
      let current = start, textIn = message;
      for (let turn = 1; turn <= this.runner.maxTurns; turn++) {
        this.ctx.turn = turn;
        this.ctx.agent = current;
        this.route.push(current);
        let move;
        try {
          move = await this.runner.agents[current](textIn, this.ctx);
        } catch (err) {
          if (err instanceof RunHalted) return this.halt(err.findings);
          const reason = (err && err.name ? err.name : "Error") + ": " + (err && err.message !== undefined ? err.message : String(err));
          await this.log(current, "agent_error", { error: reason });
          return this.result("error", { reason: "agent '" + current + "' failed: " + reason });
        }

        if (move && move.type === "act") move = await this.act(current, move);
        if (move && move.type === "done") {
          await this.log(current, "done", { result: move.result });
          await this.log("runner", "run_finished", { status: "done", turns: turn });
          return this.result("done", { result: move.result });
        }
        if (!move || move.type !== "handoff") {
          const reason = "agent '" + current + "' returned " + typeName(move) + ", not Handoff, Act or Done";
          await this.log(current, "agent_error", { error: reason });
          return this.result("error", { reason });
        }
        if (!Object.prototype.hasOwnProperty.call(this.runner.agents, move.to)) {
          const reason = "agent '" + current + "' handed off to unknown agent '" + move.to + "'";
          await this.log(current, "agent_error", { error: reason });
          return this.result("error", { reason });
        }
        await this.log(current, "handoff", { to: move.to, message: move.message });
        const found = this.watchdog.observe({ type: "handoff", from: current, to: move.to, task: this.task, message: move.message });
        if (found.length) return this.halt(found);
        current = move.to;
        textIn = move.message;
      }
      const reason = "turn limit of " + this.runner.maxTurns + " reached";
      await this.log("runner", "halt", { reason });
      return this.result("halted", { reason });
    }

    async act(agent, act) {
      const outcome = this.runner.guard.submit({ idempotency_key: act.key, action: act.action, payload: act.payload });
      this.ctx.results.push(outcome);
      await this.log(agent, "action", {
        action: act.action, key: act.key, status: outcome.status,
        tx_id: outcome.tx_id, result: outcome.result, error: outcome.error,
      });
      let next = act.next;
      if (typeof next === "function") next = await next(outcome);
      return next === null || next === undefined ? Done() : next;
    }
  }

  const api = { GENESIS, Ledger, Guard, Watchdog, Runner, RunHalted, Handoff, Act, Done, verifyLines, stable, sha256Hex };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.GAR = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
