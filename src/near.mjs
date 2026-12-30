// The end that dials: one process per machine, kept by omp's daemon. One Room here, and for every peer with
// `connect` one ssh at a time with a Link on it, dialled again when it is lost.

import { roomDir, stateDir } from "./config.mjs";
import { slotOf, standIn } from "./ids.mjs";
import { answersFor, CHECK_MS, readConfig, revokeAnswers, sender, statusFile, VERSION } from "./lifecycle.mjs";
import { Link } from "./link.mjs";
import { lines, Room } from "./omp/room.mjs";
import { clean, LIMITS } from "./rules.mjs";
import { dialSsh } from "./ssh.mjs";

const RETRY_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const PING_MS = 15_000;
const JOIN_MS = 60_000; // how long to stay without a session in the room
const SLEPT_MS = 30_000; // a gap this long between two checks: the machine slept

/** One peer to dial: a child and a Link at a time, and the retry when they are gone. */
class Dialler {
  link; // of the connection there is now
  #child;
  #retry;
  #tries = 0;
  #since = 0;
  #down = { state: "connecting", detail: "", sessions: 0, leftOut: 0 }; // the status between connections

  constructor({ name, self, peer, room, dial, dir, current, file, changed }) {
    Object.assign(this, { name, self, peer, room, dial, dir, current, file, changed });
  }

  get status() {
    return this.link ? this.link.status : this.#down;
  }

  connect() {
    const { name, self, peer, room } = this;
    const child = this.dial(self, peer);
    this.#child = child;
    this.#since = Date.now();
    let complaint = "";
    /** Runs `run` only while this child is the current one. */
    const mine = (run) => (...args) => {
      if (this.#child === child) run(...args);
    };
    const link = new Link({
      self,
      name,
      peer,
      room,
      // Retry a failed state claim on redial without resetting persisted quotas.
      answers: answersFor(this.dir, name, self, peer, this.current),
      version: VERSION,
      say: sender(child.stdin, mine(() => this.#drop("does not read", 0))),
      close: mine((why, waitMs) => this.#drop(why, waitMs)),
      changed: mine(() => this.changed()),
    });
    this.link = link;
    child.on("error", mine((error) => this.#drop(error.message, 0)));
    child.stdin.on("error", () => {});
    // The words of ssh, or of a far end that did not start. They count like its lines. Until the far end has
    // said hello the first of them are kept, which name the fault; after that the latest.
    child.stderr.on("data", mine((chunk) => {
      if (!link.charge(chunk.length)) return;
      if (link.status.state !== "connecting") complaint = "";
      complaint += chunk.toString("utf8", 0, 4 * LIMITS.error - complaint.length);
    }));
    child.stdout.on("data", lines(
      mine((value, size, readable) => link.line(value, size, readable)),
      mine(() => this.#drop("sent a line without end", 600_000)),
      LIMITS.line,
    ));
    child.on("close", mine(() => {
      const { state, detail } = link.status;
      this.#drop(clean(complaint, LIMITS.error) || (state === "connecting" && detail) || "closed the connection", 0);
    }));
    link.open();
    this.changed();
  }

  /** After the machine slept: nothing on the line is worth waiting for. */
  redial() {
    if (!this.#child) return;
    this.#tries = 0;
    this.#drop("reconnecting", 0);
  }

  stop(why) {
    clearTimeout(this.#retry);
    const { link } = this;
    const child = this.#child;
    this.#child = this.link = undefined;
    link?.end(why);
    child?.kill();
  }

  /** Ends the connection and dials again: after `waitMs`, or for 0 after the usual, growing pause. */
  #drop(why, waitMs) {
    if (Date.now() - this.#since > 60_000) this.#tries = 0;
    const { link } = this;
    this.stop(why);
    this.#down = { ...link.status, state: "closed", detail: why, sessions: 0, leftOut: 0 };
    const wait = waitMs || RETRY_MS[Math.min(this.#tries++, RETRY_MS.length - 1)];
    this.#retry = setTimeout(() => this.connect(), wait);
    this.changed();
  }
}

/**
 * Dials the peers as long as there is a session here; `exit` when there is nothing left to do. A changed
 * config is taken up at once: every connection is ended and dialled anew.
 */
export function startNear({ configPath, expectedRoom, dial = dialSsh, log = console.log, exit = process.exit, roomOptions = {} }) {
  const leave = (why) => {
    log(why);
    setTimeout(() => exit(0), 200); // the room's last words go out meanwhile
  };
  const nothing = (why) => {
    leave(why);
    return { room: undefined, stop() {} };
  };

  const dir = stateDir(configPath);
  /**
   * The config as it is now, `{ config, current, dialled }`, after taking away what it no longer permits; or
   * `{ off }` with why there is nothing to do. `ownRoom`: the daemon folder that it has to name.
   */
  const load = (ownRoom) => {
    let loaded;
    try {
      loaded = readConfig(configPath);
    } catch (error) {
      return { off: `off: ${error.message}` };
    }
    if (!loaded) return { off: "nothing is set up" };
    const { config, current } = loaded;
    revokeAnswers(config, dir, current);
    if (ownRoom !== undefined && roomDir(config) !== ownRoom) return { off: "the configured daemon folder changed" };
    if (!config.enabled) return { off: "switched off" };
    const dialled = Object.entries(config.peers).filter(([, peer]) => peer.connect && peer.policy !== "disabled");
    return dialled.length ? { config, current, dialled } : { off: "nothing to dial" };
  };

  // The daemon starts us asynchronously. A config edit after open must not
  // make a helper supervised by one daemon join another daemon's room.
  let loaded = load(expectedRoom);
  if (loaded.off) return nothing(loaded.off);
  const ownRoom = roomDir(loaded.config);

  let stopped = false;
  let seen = false; // whether the room here ever had a session
  let said = "";
  let checked = Date.now();
  let joined = checked;
  let pinged = 0;
  let timer;
  let diallers = [];

  const report = () => {
    if (stopped || !seen) return;
    const states = diallers.map((d) => {
      const { state, detail, sessions } = d.status;
      d.file.write(d.status);
      return `${d.name} ${state}${detail ? `: ${detail}` : ""}${sessions ? ` (sessions: ${sessions})` : ""}`;
    });
    const line = states.join(" · ");
    if (line === said) return;
    said = line;
    log(`${new Date().toISOString().slice(0, 19)}Z ${line}`);
  };

  const hangUp = (why) => {
    for (const d of diallers) {
      d.stop(why); // answers what waits, while the stand-ins are still there
      d.file.remove();
    }
    diallers = [];
  };

  const stop = (why) => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    hangUp(why);
    room.stop();
    leave(why);
  };

  const sync = () => {
    for (const d of diallers) d.link?.sync();
  };
  const room = new Room({
    watcher: standIn(0, 0),
    dir: ownRoom,
    pollMs: 3_000,
    ...roomOptions,
    on: {
      roster: () => {
        if (!stopped) sync();
      },
      status: (status) => {
        if (stopped) return;
        if (status.startsWith("off:")) return stop(status);
        if (status === "joined" && !seen) {
          seen = true;
          for (const d of diallers) d.connect();
        } else if (status === "empty" && seen) stop("no session is left");
        else sync();
      },
      deliver: (message) => {
        const slot = slotOf(message.as);
        diallers.find((d) => d.peer.slot === slot)?.link?.fromHere(message, Date.now());
      },
      receipt: (id, receipt) => diallers.some((d) => d.link?.delivered(id, receipt)),
    },
  });
  const diallersFor = ({ config, current, dialled }) =>
    dialled.map(
      ([name, peer]) =>
        new Dialler({
          name,
          self: config.self,
          peer,
          room,
          dial,
          dir,
          current,
          file: statusFile(dir, name, "near"),
          changed: report,
        }),
    );
  diallers = diallersFor(loaded);

  const reload = () => {
    checked = Date.now();
    hangUp("the config changed");
    loaded = load(ownRoom);
    if (loaded.off) return stop(loaded.off);
    log("the config changed: dialling anew");
    diallers = diallersFor(loaded);
    if (seen) {
      for (const d of diallers) d.connect();
    }
  };

  timer = setInterval(() => {
    if (!loaded.current()) return reload();
    const now = Date.now();
    const gap = now - checked;
    checked = now;
    if (room.status === "joined") joined = now;
    else if (now - joined > JOIN_MS) return stop("no session in the room");
    if (gap > SLEPT_MS) {
      for (const d of diallers) d.redial();
    }
    for (const d of diallers) d.link?.expire(now);
    if (Math.abs(now - pinged) >= PING_MS) { // also after the clock was set back
      pinged = now;
      for (const d of diallers) d.link?.tick(now);
    }
    report();
  }, CHECK_MS);

  room.start();
  return { room, stop };
}
