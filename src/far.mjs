// The end that was dialled: started by ssh, one process per connection, one JSON object per line on stdin and
// stdout. It answers the first `hello` itself; from there on one Link runs on the stream.

import { roomDir, stateDir } from "./config.mjs";
import { standIn } from "./ids.mjs";
import {
  answersFor,
  CHECK_MS,
  linkGuard,
  readConfig,
  revokeAnswers,
  sender,
  statusFile,
  VERSION,
} from "./lifecycle.mjs";
import { Link, LINK } from "./link.mjs";
import { lines, Room } from "./omp/room.mjs";
import { LIMITS } from "./rules.mjs";
import { readStatus } from "./status.mjs";
import { reportTopology } from "./topology.mjs";

const HELLO_MS = 40_000;

/** Serves one dialler, the peer `peer` of our config, on `input` and `output`; `exit` when that is over. */
export function startFar({
  configPath,
  peer: name,
  input = process.stdin,
  output = process.stdout,
  exit = process.exit,
  kill = () => process.kill(process.pid, "SIGKILL"),
  roomOptions = {},
}) {
  const dir = stateDir(configPath);
  let done = false;
  let link;
  let room;
  let file;
  let watch;
  let patience;
  let skipped = 0; // what came before `hello` and was not JSON; it counts like everything after

  const finish = (why, last = "") => {
    if (done) return;
    done = true;
    clearInterval(watch);
    clearTimeout(patience);
    link?.end(why);
    room?.stop();
    file?.remove();
    // What was said gets out first, and a dialler that does not read holds nothing up. On Windows
    // `process.exit` waits for a write that is under way, so one that does not end takes a kill.
    let killed = false;
    const deadline = setTimeout(() => {
      killed = true;
      kill();
    }, 2_000);
    const written = () => {
      if (killed) return;
      clearTimeout(deadline);
      setTimeout(() => exit(0), 200); // the room's last words go out meanwhile
    };
    if (output.writable) output.write(last, written);
    else written();
  };
  /** `soon`: the dialler may try again as usual, else in ten minutes. */
  const bye = (why, soon = false) => finish(why, `${JSON.stringify({ t: "bye", why, ...(soon ? { soon } : {}) })}\n`);
  const lost = () => finish("the connection was lost");
  const handle = { stop: (why) => bye(why, true) };
  output.on("error", lost);

  let loaded;
  try {
    loaded = readConfig(configPath);
  } catch {
    bye("the config there is not valid"); // why is said by doctor on this machine, not to the other one
    return handle;
  }
  if (!loaded) {
    bye("nothing is set up there");
    return handle;
  }
  const { config } = loaded;
  const peer = config.peers[name];
  const refusal = !config.enabled
    ? "switched off there"
    : !peer
      ? "this machine is not configured there"
      : peer.policy === "disabled"
        ? "disabled there"
        : peer.connect
          ? "connect is on at both ends; turn it off on one"
          : undefined;
  if (refusal) {
    revokeAnswers(config, dir, loaded.current);
    bye(refusal);
    return handle;
  }

  const guard = linkGuard(configPath, name, loaded);
  // Keep the config and the freshness check that belongs to it together, even before hello.
  const refresh = () => {
    if (loaded.current()) return true;
    try {
      loaded = readConfig(configPath);
    } catch {
      return false;
    }
    if (!loaded) return false;
    if (link) revokeAnswers(loaded.config, dir, loaded.current);
    return guard(loaded) && (!link?.answers || link.answers.owned());
  };

  const report = () => {
    if (!done && file) file.write(link.status);
  };
  room = new Room({
    watcher: standIn(peer.slot, 0),
    dir: roomDir(config),
    ...roomOptions,
    on: {
      roster: () => {
        if (!done) link.sync();
      },
      status: (status) => {
        if (done) return;
        if (status === "off: a newer connection took over") {
          // A newer helper of this peer writes its status before it joins. While ours is still there, an
          // older one was only late to join, and the dialler may try again as usual.
          return bye("a newer connection took over", readStatus(dir, name, Date.now())?.pid === process.pid);
        }
        link.sync();
        report();
      },
      deliver: (message) => link.fromHere(message, Date.now()),
      receipt: (id, receipt) => link.delivered(id, receipt),
    },
  });
  const say = sender(output, () => finish("does not read"));
  const close = (why, waitMs) => bye(why, waitMs === 0);

  const greet = (value, size, readable) => {
    if (size > LIMITS.line) return bye("sent too long a line");
    if (!readable) {
      skipped += size + 1_000;
      if (skipped > LIMITS.intakePerMinute) bye("sent too much");
      return;
    }
    if (value.t === "bye") return finish("closed from there");
    if (value.t !== "hello") return bye("expected a hello first");
    if (value.link !== LINK) return bye("has another version of the helper");
    if (value.name !== name) return bye(`expected the name '${name}'`);
    clearTimeout(patience);
    if (!refresh()) return bye("the config changed there", true); // while the hello was awaited
    const options = { self: config.self, name, peer, room, say, close, changed: report, version: VERSION };
    // A check looks no further than the hello: nothing here is joined, read or written.
    if (value.check === true) {
      new Link(options).open(true);
      return finish("checked");
    }
    // Only now are the permissions read: whoever sends no valid hello gets no hold on them.
    revokeAnswers(loaded.config, dir, loaded.current);
    file = statusFile(dir, name, "far", configPath);
    link = new Link({
      ...options,
      answers: answersFor(dir, name, config.self, peer, guard),
      topology: () => reportTopology(configPath, name, guard, dir),
    });
    link.charge(skipped);
    link.open();
    link.line(value, size, readable);
    report();
    if (!done) room.start();
  };

  patience = setTimeout(() => finish("no hello"), HELLO_MS);
  watch = setInterval(() => {
    if (!refresh()) return bye("the config changed there", true);
    link?.expire(Date.now());
    report();
  }, CHECK_MS);
  input.on("data", lines(
    (value, size, readable) => {
      if (done) return;
      if (link) link.line(value, size, readable);
      else greet(value, size, readable);
    },
    () => {
      if (!done) bye("sent a line without end");
    },
    LIMITS.line,
  ));
  input.on("end", lost);
  input.on("error", lost);
  return handle;
}
