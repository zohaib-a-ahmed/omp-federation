// omp's room on this machine (the `agents` unit of its daemon). Watches who is in it and speaks there for
// sessions of other machines, one connection per stand-in under the stand-in's number. This file and
// endpoint.mjs are the only ones that know omp's daemon.

import { setMaxListeners } from "node:events";
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { FIRST_STAND_IN } from "../ids.mjs";
import { endpoint } from "./endpoint.mjs";

export const CONTROL = 1; // the protocol numbers this was written for
export const ROOM = 3;

export class Unsupported extends Error {}

/**
 * Lines of JSON from a stream of UTF-8 bytes, as `onLine(value, size, readable)` with `size` in characters.
 * For a line that is no JSON object `readable` is false and `value` is its text, so that it can be counted
 * and quoted. A line longer than `limit` is not parsed and arrives with an empty text. More than `limit`
 * characters without a line end are dropped, and `onBad` is told.
 */
export function lines(onLine, onBad = () => {}, limit = 16 * 1024 * 1024) {
  const decoder = new TextDecoder();
  let rest = "";
  const emit = (text) => {
    if (text.length > limit) return onLine("", text.length, false);
    let value;
    try {
      value = JSON.parse(text);
    } catch {}
    if (value !== null && typeof value === "object" && !Array.isArray(value)) onLine(value, text.length, true);
    else onLine(text, text.length, false);
  };
  return (chunk) => {
    const text = decoder.decode(chunk, { stream: true });
    let from = 0;
    // Only the new text is searched: a long line in many chunks is not gone through again for each.
    for (let at; (at = text.indexOf("\n", from)) >= 0; from = at + 1) {
      const line = rest + text.slice(from, at);
      rest = "";
      emit(line);
    }
    rest += text.slice(from);
    if (rest.length > limit) {
      rest = "";
      onBad();
    }
  };
}

const closed = () => new Error("The daemon closed the connection.");

/** A control connection to the daemon: `ask(op)` answers with its result. `signal` gives up the greeting. */
export function control(dir, pid, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const socket = net.connect(endpoint(dir));
    const waiting = new Map(); // request id -> { yes, no, onLine }
    let welcome;
    let raw; // takes over the lines once the connection is a tunnel
    let requests = 0;
    let failed = false;

    const settled = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    const fail = (error) => {
      if (failed) return;
      failed = true;
      settled();
      reject(error);
      for (const { no } of waiting.values()) no(error);
      waiting.clear();
      socket.destroy();
    };
    const abort = () => fail(new Error("Stopped."));
    const timer = setTimeout(() => fail(new Error("The daemon did not answer.")), 10_000);
    signal?.addEventListener("abort", abort);

    /** `onLine` makes it a request after whose answer the connection is a tunnel to a unit. */
    const ask = (op, onLine) => new Promise((yes, no) => {
      if (socket.destroyed) return no(closed());
      const id = String(++requests);
      waiting.set(id, { yes, no, onLine });
      socket.write(JSON.stringify({ id, ...op }) + "\n");
    });
    const tunnel = (onLine) => {
      raw = onLine;
    };

    const greeted = (line) => {
      if (line.error) return fail(/protocol/i.test(line.error) ? new Unsupported(line.error) : new Error(line.error));
      if (line.v !== CONTROL) return fail(new Unsupported(`This omp speaks control version ${line.v}, not ${CONTROL}.`));
      settled();
      welcome = line;
      resolve({ socket, welcome, ask, tunnel, close: () => socket.destroy() });
    };
    const answered = (line) => {
      const pending = waiting.get(line.id);
      if (!pending) return;
      waiting.delete(line.id);
      if (!line.ok) return pending.no(new Error(line.error));
      // Switched here and not by the caller: the same chunk can already hold the unit's first lines.
      if (pending.onLine) raw = pending.onLine;
      pending.yes(line.result);
    };

    socket.on("error", fail);
    socket.on("close", () => fail(closed()));
    socket.on("connect", () => {
      try {
        const token = readFileSync(path.join(dir, "token"), "utf8").trim();
        // An empty `exe` can never make the daemon upgrade itself.
        socket.write(JSON.stringify({ v: CONTROL, token, client: { pid, build: "0.0.0", exe: [] } }) + "\n");
      } catch (error) {
        fail(error);
      }
    });
    socket.on("data", lines(
      (line) => {
        if (failed) return;
        if (raw) raw(line);
        else if (!welcome) greeted(line);
        else answered(line);
      },
      () => fail(new Error("The daemon sent a line without end.")),
    ));
  });
}

/**
 * One member of the room. `onLine` gets what the room says, from its first line on; `onEnd` that the
 * connection is gone without `leave`. `signal` gives up a join that is under way.
 */
async function member(dir, pid, { signal, onLine, onEnd, check }) {
  const c = await control(dir, pid, signal);
  const giveUp = () => c.close(); // rejects the request that is waiting
  const timer = setTimeout(giveUp, 10_000); // for both requests together
  signal.addEventListener("abort", giveUp);
  try {
    signal.throwIfAborted();
    check?.(c.welcome.daemon);
    const version = c.welcome.caps?.agents;
    if (version !== ROOM) throw new Unsupported(`This omp speaks room version ${version}, not ${ROOM}.`);
    const { unit } = await c.ask({ op: "open", kind: "agents", scope: { kind: "global" }, key: "room", label: "agent mesh" });
    await c.ask({ op: "attach", unit: unit.id }, onLine);
    if (c.socket.destroyed) throw closed();
  } catch (error) {
    c.close();
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", giveUp);
  }
  c.socket.once("close", onEnd);
  return {
    say: (value) => {
      if (!c.socket.writable) return false;
      c.socket.write(JSON.stringify(value) + "\n");
      return true;
    },
    leave: () => {
      c.socket.off("close", onEnd);
      c.tunnel(() => {}); // what still comes is for nobody
      c.socket.end(); // not `destroy`: what was said last has to get through
      setTimeout(() => c.close(), 5_000).unref();
    },
  };
}

/** Emits through `on`: roster(sessions), deliver(message), receipt(id, receipt), status(text). */
export class Room {
  sessions = new Map(); // pid -> peer, the real sessions of this machine
  status = ""; // absent (no daemon) | empty (no session) | joined | off: <reason>
  #wanted = new Map(); // stand-in id -> the state it should show, as JSON
  #members = new Map(); // stand-in id -> promise of its connection
  #life; // AbortController from `start` to `stop`
  #watcher;
  #joining; // the signal under which a join of the watcher is under way
  #poll;
  #retry;
  #leaving;
  #daemon; // start time of the daemon that the watcher last joined

  constructor({ watcher, on, dir, pollMs = 15_000, emptyMs = 5_000 }) {
    Object.assign(this, { watcher, on, dir, pollMs, emptyMs });
  }

  start() {
    if (this.#life) return;
    this.#life = new AbortController();
    setMaxListeners(0, this.#life.signal); // every join under way listens
    void this.#join();
    this.#poll = setInterval(() => void this.#join(), this.pollMs);
  }

  stop() {
    const life = this.#life;
    if (!life) return;
    this.#life = undefined;
    clearInterval(this.#poll);
    clearTimeout(this.#retry);
    life.abort(); // joins under way; the members that are in leave below
    this.#wanted.clear();
    this.#leave("absent");
  }

  async #join() {
    const signal = this.#life?.signal;
    if (!signal || this.#watcher || this.#joining === signal) return;
    this.#joining = signal;
    let startedAt;
    const check = (daemon) => {
      // The same daemon closed our connection: a newer process took our place, and joining again would throw it out.
      if (this.#daemon === daemon.startedAt) throw new Unsupported("a newer connection took over");
      startedAt = daemon.startedAt;
    };
    const onLine = (line) => {
      if (!signal.aborted) this.#heard(line);
    };
    const onEnd = () => {
      this.#watcher = undefined;
      this.#leave("absent");
      this.#retry = setTimeout(() => void this.#join(), 2_000);
    };
    try {
      const watcher = await member(this.dir, this.watcher, { signal, onLine, onEnd, check });
      if (signal.aborted) return watcher.leave();
      this.#watcher = watcher;
      // Only now: a join that fails must give the same reason again at the next try.
      this.#daemon = startedAt;
      this.#leaveIn(this.emptyMs); // not sooner: after a new daemon the sessions need a moment to come back
    } catch (error) {
      // A join can break off behind the first roster, so what that brought goes too.
      if (!signal.aborted) this.#leave(error instanceof Unsupported ? `off: ${error.message}` : "absent");
    } finally {
      if (this.#joining === signal) this.#joining = undefined;
    }
  }

  /** An empty room is left, so that the daemon can exit. */
  #leaveIn(ms) {
    if (this.sessions.size === 0) this.#leaving ??= setTimeout(() => this.#leave("empty"), ms);
  }

  #stay() {
    clearTimeout(this.#leaving);
    this.#leaving = undefined;
  }

  #set(status) {
    if (status === this.status) return;
    this.status = status;
    this.on.status?.(status);
  }

  #leave(status) {
    this.#stay();
    if (this.#watcher) {
      this.#watcher.leave();
      this.#watcher = undefined;
      this.#daemon = undefined; // we left ourselves, so we may join this daemon again
    }
    for (const joining of this.#members.values()) joining.then((m) => m.leave(), () => {});
    this.#members.clear();
    const had = this.sessions.size > 0;
    if (had) this.sessions = new Map();
    const changed = status !== this.status;
    // Set before anyone is told: a `show` from a callback must not join a room that is being left.
    this.status = status;
    if (had) this.on.roster?.(this.sessions);
    if (changed) this.on.status?.(status);
  }

  #heard(line) {
    if (line.t !== "roster" && line.t !== "peer") return;
    const had = this.sessions.size > 0;
    const next = line.t === "roster" ? new Map() : this.sessions;
    const peers = line.t === "roster" ? line.peers : [line.peer];
    for (const peer of Array.isArray(peers) ? peers : []) {
      // Stand-ins are not sessions of this machine: nothing is passed on to a third one.
      if (Number.isInteger(peer?.pid) && peer.pid > 0 && peer.pid < FIRST_STAND_IN) next.set(peer.pid, peer);
    }
    this.sessions = next;
    if (next.size === 0) {
      if (had) this.#leaveIn(this.emptyMs);
    } else {
      this.#stay();
      if (this.status !== "joined") {
        this.#set("joined");
        for (const [id, text] of this.#wanted) this.show(id, JSON.parse(text));
      }
    }
    // Not when a callback above has stopped the room.
    if ((had || next.size) && this.sessions === next) this.on.roster?.(next);
  }

  /** Shows a stand-in, or changes what it looks like. */
  show(id, state) {
    const text = JSON.stringify(state);
    if (this.#wanted.get(id) === text && this.#members.has(id)) return;
    this.#wanted.set(id, text);
    if (this.status !== "joined" || !this.#life) return;
    const known = this.#members.get(id);
    if (known) {
      known.then((m) => m.say({ t: "state", state }), () => {});
      return;
    }
    const { signal } = this.#life;
    const onLine = (line) => {
      if (signal.aborted) return;
      if (line.t === "deliver") this.on.deliver?.({ ...line, as: id });
      else if (line.t === "receipt") this.on.receipt?.(line.id, line.receipt);
    };
    const gone = () => {
      if (this.#members.get(id) === joining) this.#members.delete(id);
    };
    const joining = member(this.dir, id, { signal, onLine, onEnd: gone }).then((m) => {
      m.say({ t: "state", state });
      return m;
    });
    joining.catch(gone);
    this.#members.set(id, joining);
  }

  hide(id) {
    this.#wanted.delete(id);
    const joining = this.#members.get(id);
    this.#members.delete(id);
    // A join under way is finished first: what was said for it before this call still goes out.
    joining?.then((m) => m.leave(), () => {});
  }

  shown() {
    return [...this.#wanted.keys()];
  }

  /** Says something as the stand-in `id`; false when it is not in the room. */
  async #say(id, value) {
    const joining = this.#members.get(id);
    if (!joining) return false;
    try {
      return (await joining).say(value);
    } catch {
      return false;
    }
  }

  send(as, message) {
    return this.#say(as, { t: "send", ...message });
  }

  answer(as, id, receipt) {
    return this.#say(as, { t: "receipt", id, receipt });
  }
}
