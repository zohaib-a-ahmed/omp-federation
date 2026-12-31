// One established stream to one other machine, the same code on both ends: every rule is applied here to
// what leaves and to what comes in. The owner reads the lines, writes `say`, keeps the Room and dials again.
//
// Messages, one JSON object per line: hello, roster, send, receipt, ping, pong, bye. Pids on the wire are the
// machines' real ones; stand-in numbers exist only here, from the peer's slot in our own config.
// Where both ends ask for it in their hello, a ping or pong also carries `topology` (topology.mjs).

import { randomUUID } from "node:crypto";
import { standIn } from "./ids.mjs";
import {
  clean,
  exportSession,
  firstLine,
  importSession,
  LIMITS,
  message,
  NOT_ASKED,
  outgoingReceipt,
  receipt,
  state,
  unconfirmed,
} from "./rules.mjs";
import { STALE_MS } from "./status.mjs";
import { sanitizeTopology, sharesTopology } from "./topology.mjs";

export const LINK = 1; // the protocol number of the lines between two machines

const REFUSED_MS = 600_000; // for a far end that misbehaves or says it won't talk; 0 means the usual retry
const DEAD_MS = 40_000;
// omp gives up on a receipt after 40 s. A session here that waits for one is answered at the first check past
// ANSWER_MS, which with a check every 5 s is by 35.
const ANSWER_MS = 30_000;
const PENDING_MS = 40_000; // how long omp's receipt is waited for, to be passed on
// The least between two topology reports: under the 15 s of the pings, and no flood of them reads the disk.
const REPORT_MS = 10_000;
// `answers` writes itself down on every change. When that fails the link closes: nothing may pass on a
// permission or a count that a new process would not know of.
const UNSAVED = "cannot save the reply permissions";
const POLICIES = new Set(["trusted", "reply-only", "disabled"]);

export class Link {
  sessions = new Map(); // pid there -> wire session
  #state = "connecting"; // connecting | connected | closed
  #detail = "";
  #leftOut = { here: 0, there: 0 };
  #theirPolicy;
  #theirTopology = false; // whether the far end asks for topology, as one that trusts us
  #topology; // { rows, at }: what the far end last reported of its links
  #reported = 0; // when we last reported ours
  #greeted = false; // whether the far end has said a `hello` we accept
  #dead = false; // after `close` or `end` nothing is read or said
  #heard = Date.now();
  #intake = { at: 0, cost: 0 };
  #syncing;
  #told; // the roster last sent, as text
  #listed = new Set(); // pids of the sessions here that the last roster held
  #up = new Map(); // wire id -> message from here that waits for the far end's receipt
  #down = new Map(); // id given to omp -> message from there that waits for omp's receipt

  /**
   * `name` is the peer's key in our config and `peer` its entry; `answers` only for a reply-only peer.
   * `topology` gives what the peer may be told of our links now; needed where its entry shares that.
   */
  constructor({ self, name, peer, room, say, close, changed, answers, version, topology }) {
    Object.assign(this, { self, name, peer, room, say, close, changed, answers, version, topology });
  }

  get status() {
    const heard = this.#topology;
    const fresh = heard && this.#state === "connected" && Math.abs(Date.now() - heard.at) <= STALE_MS;
    return {
      state: this.#state,
      detail: this.#detail,
      sessions: this.sessions.size,
      leftOut: this.#leftOut.here + this.#leftOut.there,
      shown: this.#listed.size, // sessions of this machine that the far end is shown
      theirPolicy: this.#theirPolicy,
      ...(fresh ? { topology: heard.rows, topologyAt: heard.at } : {}),
    };
  }

  open(check = false) {
    this.#heard = Date.now();
    if (check) this.topology = undefined;
    this.#say({
      t: "hello",
      link: LINK,
      name: this.self,
      version: this.version,
      policy: this.peer.policy,
      ...(check ? { check: true } : sharesTopology(this.peer) ? { topology: true } : {}),
    });
  }

  /** One line of the far end, as `lines()` gives it. */
  line(value, size, readable = true) {
    if (this.#dead) return;
    const now = Date.now();
    if (Math.abs(now - this.#heard) > DEAD_MS) return this.#fail("no answer", 0); // this machine slept: what comes now is old
    // Before `hello` a login script's chatter must not keep a silent far end alive.
    if (readable || this.#greeted) this.#heard = now;
    if (!this.charge(size + 1_000)) return;
    if (size > LIMITS.line) return this.#fail("sent too long a line", REFUSED_MS);
    // Nothing the other machine sends may end this process.
    try {
      this.#take(value, readable, now);
    } catch {
      this.#fail("sent something unreadable", REFUSED_MS);
    }
  }

  /** Counts against what one far end may send in a minute, stderr included. Over that this is false. */
  charge(cost) {
    if (this.#dead) return false;
    const now = Date.now();
    if (now - this.#intake.at > 60_000) this.#intake = { at: now, cost: 0 };
    this.#intake.cost += cost;
    if (this.#intake.cost <= LIMITS.intakePerMinute) return true;
    this.#fail("sent too much", REFUSED_MS);
    return false;
  }

  /** A session here writes to a stand-in of this peer: `deliver` of the Room. */
  fromHere(deliver, now) {
    const refuse = (error) => void this.room.answer(deliver.as, deliver.id, { to: deliver.to, outcome: "failed", error });
    const asker = exportSession(this.self, this.room.sessions.get(deliver.fromPid), this.peer.share);
    const answerer = this.sessions.get(deliver.as - standIn(this.peer.slot, 0));
    if (!asker || !answerer || !this.#greeted || this.#dead) return refuse(`Not reachable on ${this.name}.`);
    const text = message({
      from: { pid: asker.pid, agent: deliver.from },
      to: { pid: answerer.pid, agent: deliver.to },
      body: deliver.body,
      progress: deliver.progress,
    });
    if (text.error) return refuse(text.error);
    const full = () => refuse(`Not reachable on ${this.name}: it is shown only ${LIMITS.sessions} sessions of this machine.`);
    try {
      let here;
      if (this.answers) {
        here = this.#here();
        // No permission for a question that cannot be sent: a full list takes no further asker.
        const askers = this.answers.askers(here, this.sessions, now);
        if (askers.size >= LIMITS.sessions && !this.#listing(here, askers).some((s) => s.pid === asker.pid)) return full();
        this.answers.asked(asker, text.from.agent, answerer, now);
      }
      this.#syncNow(here); // the asker has to be in the roster there before its message is
    } catch {
      refuse(`Not delivered: this machine ${UNSAVED}.`); // while the stand-in is still there
      return this.#fail(UNSAVED, 0);
    }
    if (!this.#listed.has(asker.pid)) return full();
    const id = randomUUID();
    this.#up.set(id, { as: deliver.as, id: deliver.id, to: deliver.to, from: asker, at: now });
    this.#say({
      t: "send",
      id,
      ...text,
      from: { ...text.from, key: asker.key },
      to: { ...text.to, key: answerer.key },
    });
  }

  /** omp here answered a message that this peer sent; false when it is not one of those. */
  delivered(id, raw) {
    const pending = this.#down.get(id);
    if (!pending) return false;
    this.#down.delete(id);
    this.#receiptToThere(pending, this.#replaced(pending.here) ? { error: unconfirmed("that session was replaced") } : raw);
    return true;
  }

  /** Brings the far end and the stand-ins here up to date, at most once a second. */
  sync() {
    if (this.#dead) return;
    this.#syncing ??= setTimeout(() => {
      try {
        this.#syncNow();
      } catch {
        this.#fail(UNSAVED, 0);
      }
    }, 1_000);
  }

  tick() {
    if (this.#greeted) this.#say({ t: "ping", ...this.#report() });
  }

  /** Drops a far end that has said nothing for too long, and answers what has waited too long for a receipt. */
  expire(now) {
    if (this.#dead) return;
    if (Math.abs(now - this.#heard) > DEAD_MS) return this.#fail("no answer", 0);
    for (const [id, pending] of this.#up) {
      // Either way round: a clock that was set back must not hold the answer past omp's limit.
      if (Math.abs(now - pending.at) <= ANSWER_MS) continue;
      this.#up.delete(id); // a receipt that still comes is for nobody
      this.#giveUp(pending, `no receipt came from ${this.name} in time`);
    }
    for (const [id, pending] of this.#down) {
      if (Math.abs(now - pending.at) > PENDING_MS) this.#down.delete(id);
    }
    this.sync(); // a permission that ran out takes its session off the list
  }

  /** The stream is over: answers what still waits, then takes the stand-ins out of the room. */
  end(why) {
    this.#dead = true;
    clearTimeout(this.#syncing);
    for (const pid of this.sessions.keys()) this.#retire(pid, `the connection to ${this.name} was lost`);
    this.sessions = new Map();
    this.#up.clear();
    this.#down.clear();
    this.#listed = new Set();
    this.#state = "closed";
    this.#detail = why;
    this.changed();
  }

  #say(value) {
    if (!this.#dead) this.say(value);
  }

  #fail(why, waitMs) {
    if (this.#dead) return;
    this.#dead = true;
    clearTimeout(this.#syncing);
    this.#state = "closed";
    this.#detail = why;
    this.close(why, waitMs);
  }

  #take(value, readable, now) {
    if (!readable) {
      const said = !this.#greeted && clean(value, LIMITS.error);
      if (!said) return;
      const first = !this.#detail;
      this.#detail = `said: '${said}'`;
      if (first) this.changed();
      return;
    }
    if (value.t === "bye") return this.#fail(clean(value.why, 60) || "said bye", value.soon === true ? 0 : REFUSED_MS);
    if (value.t === "hello") return this.#hello(value);
    // Before a `hello` with our version nothing is taken from a far end, and another version is the reason.
    if (!this.#greeted) return this.#fail("has another version of the helper", REFUSED_MS);
    switch (value.t) {
      case "ping":
        this.#hear(value);
        return this.#say({ t: "pong", ...this.#report() });
      case "pong":
        return this.#hear(value);
      case "roster":
        // Costs more than its length: each one can make stand-ins join and leave the room.
        return this.charge(40_000) && this.#roster(value);
      case "send":
        return this.#fromThere(value, now);
      case "receipt":
        return this.#receiptFromThere(value);
    }
  }

  #hello(hello) {
    if (hello.link !== LINK) {
      const theirs = Number.isInteger(hello.link) ? ` (${hello.link}, not ${LINK})` : "";
      return this.#fail(`has another version of the helper${theirs}`, REFUSED_MS);
    }
    if (hello.name !== this.name) {
      return this.#fail(`calls itself '${clean(hello.name, 32)}', not '${this.name}'`, REFUSED_MS);
    }
    if (this.peer.policy === "disabled") return this.#fail("disabled here", REFUSED_MS);
    if (!POLICIES.has(hello.policy)) return this.#fail("sent an unknown policy", REFUSED_MS);
    if (hello.policy === "disabled") return this.#fail("has this machine disabled", REFUSED_MS);
    this.#theirPolicy = hello.policy;
    this.#theirTopology = hello.topology === true && hello.policy === "trusted" && hello.check !== true;
    if (!this.#theirTopology) this.#topology = undefined;
    if (this.#greeted) return;
    this.#greeted = true;
    this.#state = "connected";
    this.#detail = "";
    this.changed();
    this.sync(); // what there is to show
  }

  /** Whether both ends asked for topology on this link. */
  #mapped() {
    return this.#greeted && this.#theirTopology && this.topology && sharesTopology(this.peer);
  }

  /** What goes with a ping or pong: `{ topology }`, null for none, or nothing when it is not due. */
  #report() {
    if (!this.#mapped()) return;
    const now = Date.now();
    if (Math.abs(now - this.#reported) < REPORT_MS) return; // either way round, for a clock that was set back
    this.#reported = now;
    return { topology: this.topology() ?? null };
  }

  /** The far end's report on a ping or pong; anything but a report takes back the one before. */
  #hear({ topology }) {
    if (topology === undefined || !this.#mapped()) return;
    const rows = sanitizeTopology(topology, this.self, this.name);
    this.#topology = rows && { rows, at: Date.now() };
  }

  #roster({ room, sessions }) {
    const next = new Map();
    let leftOut = 0;
    for (const raw of Array.isArray(sessions) ? sessions : []) {
      const session = importSession(raw);
      if (session && (next.size < LIMITS.sessions || next.has(session.pid))) next.set(session.pid, session);
      else leftOut++;
    }
    for (const [pid, old] of this.sessions) {
      const listed = next.get(pid);
      if (!listed) this.#retire(pid, `that session left the list of ${this.name}`);
      // The stand-in stays and only shows the new session; what went to or came from the old one is over.
      else if (listed.key !== old.key) this.#abandon(pid, `that session on ${this.name} was replaced`);
    }
    this.sessions = next;
    this.#leftOut.there = leftOut;
    this.#detail = clean(room, LIMITS.error);
    this.#show(); // at once: a `send` may follow in the same chunk
    this.changed();
    this.sync();
  }

  #show() {
    for (const session of this.sessions.values()) this.room.show(standIn(this.peer.slot, session.pid), state(this.name, session));
  }

  /** Tells a session here that its message may or may not have arrived; not one that took its place. */
  #giveUp({ from, as, id, to }, why) {
    if (this.#replaced(from)) return;
    void this.room.answer(as, id, { to, outcome: "failed", error: unconfirmed(why) });
  }

  /** Answers what waits for the stand-in of `pid`, and forgets what that session sent. */
  #abandon(pid, why) {
    const as = standIn(this.peer.slot, pid);
    for (const [id, pending] of this.#up) {
      if (pending.as !== as) continue;
      this.#up.delete(id);
      this.#giveUp(pending, why);
    }
    for (const [id, pending] of this.#down) {
      if (pending.senderPid === pid) this.#down.delete(id);
    }
  }

  /**
   * Takes the stand-in for a session there out of the room. What still waits for it is answered first: a
   * stand-in that has left cannot, and omp would say "Instance left" of a message that may have arrived.
   */
  #retire(pid, why) {
    this.#abandon(pid, why);
    this.room.hide(standIn(this.peer.slot, pid));
  }

  /** Whether the session here with that pid is another one than `then`. One that is not listed is not. */
  #replaced(then) {
    const raw = this.room.sessions.get(then.pid);
    return raw !== undefined && exportSession(this.self, raw, [])?.key !== then.key;
  }

  #receiptToThere({ remote }, raw) {
    this.#say({ t: "receipt", id: remote, ...outgoingReceipt(raw, this.peer) });
  }

  #receiptFromThere(line) {
    const pending = this.#up.get(line.id);
    if (!pending) return;
    this.#up.delete(line.id);
    // Not to the session that took the place of the one that asked.
    if (this.#replaced(pending.from)) return;
    void this.room.answer(pending.as, pending.id, receipt(line, pending.to, this.name));
  }

  /** A session of the peer writes to one here. Everything in `line` may be a lie. */
  #fromThere(line, now) {
    const remote = line.id;
    if (typeof remote !== "string" || !remote || remote.length > 100) return;
    const refuse = (error) => this.#say({ t: "receipt", id: remote, outcome: "failed", error });
    const sender = this.sessions.get(line.from?.pid);
    const here = exportSession(this.self, this.room.sessions.get(line.to?.pid), []);
    // Both ends name the session they mean, so that nothing reaches one that took another's place. Until a
    // question is open, a machine that may only answer hears the same words whatever is wrong: others would
    // tell it which numbers are sessions.
    if (!sender || !here || line.from.key !== sender.key || line.to.key !== here.key ||
      (this.answers && !this.answers.isOpen(here, line.to.agent, sender, now))) {
      return refuse(this.answers ? NOT_ASKED : "No such session.");
    }
    const text = message(line);
    if (text.error) return refuse(text.error);
    let no;
    try {
      no = this.answers?.take(here, text.to.agent, sender, now, text.progress);
    } catch {
      refuse("Not delivered.");
      return this.#fail(UNSAVED, 0);
    }
    if (no) return refuse(no);
    const id = randomUUID();
    this.#down.set(id, { remote, here, senderPid: sender.pid, at: now });
    const delivery = {
      id,
      toPid: here.pid,
      from: text.from.agent,
      to: text.to.agent,
      body: `${firstLine(this.name, sender, this.peer.policy)}\n\n${text.body}`,
      ...(text.progress ? { progress: true } : {}),
    };
    void this.room.send(standIn(this.peer.slot, sender.pid), delivery).then((ok) => {
      if (!ok && this.#down.delete(id)) refuse("Not delivered.");
    });
  }

  /** The sessions here as they may leave this machine: pid -> wire session, in the room's order. */
  #here() {
    const here = new Map();
    for (const raw of this.room.sessions.values()) {
      const session = exportSession(this.self, raw, this.peer.share);
      if (session) here.set(session.pid, session);
    }
    return here;
  }

  /** Those of `here` that the far end is shown: the first ones, and with `askers` only those. */
  #listing(here, askers) {
    const sessions = [];
    for (const session of here.values()) {
      if (sessions.length === LIMITS.sessions) break;
      if (!askers || askers.has(session.pid)) sessions.push(session);
    }
    return sessions;
  }

  /** Shows the far end which sessions here it may see, and what of them `share` allows. */
  #syncNow(here) {
    clearTimeout(this.#syncing);
    this.#syncing = undefined;
    if (!this.#greeted || this.#dead) return;
    this.#show(); // a room that was left and joined again shows them anew
    for (const [id, pending] of this.#up) {
      if (this.#replaced(pending.from)) this.#up.delete(id);
    }
    for (const [id, pending] of this.#down) {
      if (!this.#replaced(pending.here)) continue;
      this.#down.delete(id);
      this.#receiptToThere(pending, { error: unconfirmed("that session was replaced") });
    }

    here ??= this.#here();
    // A machine that may only answer is shown no more than who wrote to it.
    const askers = this.answers?.askers(here, this.sessions, Date.now());
    const sessions = this.#listing(here, askers);
    const shown = this.#listed.size;
    this.#listed = new Set(sessions.map((s) => s.pid));
    const leftOut = (askers ? askers.size : this.room.sessions.size) - sessions.length;
    const status = this.room.status || "absent";
    // Why a room is off can name files of this machine.
    const room = this.peer.policy !== "trusted" && status.startsWith("off") ? "off" : status;
    const roster = { t: "roster", room, sessions };
    const text = JSON.stringify(roster);
    if (text !== this.#told) {
      this.#told = text;
      this.#say(roster);
    }
    if (leftOut !== this.#leftOut.here || sessions.length !== shown) {
      this.#leftOut.here = leftOut;
      this.changed();
    }
  }
}
