// near.mjs, far.mjs and their entry points without ssh and without omp: a small server answers as omp's
// daemon would, streams stand for the other machine. Where a time matters, it passes only when the test says.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stateDir } from "../src/config.mjs";
import { startFar } from "../src/far.mjs";
import { standIn } from "../src/ids.mjs";
import { answersFor, revokeAnswers, statusFile } from "../src/lifecycle.mjs";
import { startNear } from "../src/near.mjs";
import { endpoint } from "../src/omp/endpoint.mjs";
import { lines } from "../src/omp/room.mjs";
import { LIMITS } from "../src/rules.mjs";
import { readStatus, writeStatus } from "../src/status.mjs";
import { tempDir } from "./helpers.mjs";

const LAPTOP = { slot: 1, policy: "reply-only", connect: false };
const SERVER = { slot: 2, policy: "trusted", connect: true, ssh: "server" };
const HELLO = { t: "hello", link: 1, name: "laptop", version: "0", policy: "trusted" };
const FAR_BIN = fileURLToPath(new URL("../bin/far.mjs", import.meta.url));

const realTimeout = setTimeout; // captured before a test stops the clock
/** Time for a socket to take in what the other side did. */
const arrive = () => new Promise((done) => realTimeout(done, 100));
const wire = (...values) => values.map((value) => JSON.stringify(value) + "\n").join("");

async function until(holds) {
  const deadline = performance.now() + 3_000;
  while (!holds()) {
    assert.ok(performance.now() < deadline, "timed out");
    await new Promise(setImmediate);
  }
}

const mockTime = (t) => t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });

/** Lets `ms` pass in the steps in which the helpers look around. */
function pass(t, ms) {
  for (let left = ms; left > 0; left -= 5_000) t.mock.timers.tick(Math.min(left, 5_000));
}

/** A daemon whose room holds one session. `members` are those who joined, in order. */
async function fakeDaemon(t, roomVersion = 3) {
  const dir = tempDir("omp-fed-daemon-");
  writeFileSync(join(dir, "token"), "test");
  if (process.platform !== "win32") mkdirSync(dirname(endpoint(dir)), { recursive: true });
  const members = [];
  const server = net.createServer((socket) => {
    let member;
    socket.on("error", () => {});
    socket.on("data", lines((line) => {
      if (!member) {
        member = { pid: line.client.pid, socket, open: true, attached: false };
        members.push(member);
        socket.on("close", () => (member.open = false));
        socket.write(wire({ v: 1, daemon: { pid: 1, build: "20.0.0", startedAt: 1 }, caps: { agents: roomVersion } }));
      } else if (line.op === "open") {
        socket.write(wire({ id: line.id, ok: true, result: { unit: { id: "room" } } }));
      } else if (line.op === "attach") {
        member.attached = true;
        socket.write(wire({ id: line.id, ok: true }, { t: "roster", peers: [{ pid: 100, sessionId: "s" }] }));
      }
    }));
  });
  await new Promise((done) => server.listen(endpoint(dir), done));
  t.after(() => {
    server.close();
    for (const { socket } of members) socket.destroy();
  });
  return { dir, members };
}

test("a pending launch cannot follow a config change into another room", async () => {
  const dir = tempDir();
  const configPath = join(dir, "federation.json");
  writeFileSync(configPath, JSON.stringify({ version: 1, self: "laptop", enabled: true, daemonDir: join(dir, "new"), peers: { server: SERVER } }));
  const messages = [];
  const exited = new Promise(resolve => {
    const dial = () => assert.fail("dialled");
    const run = startNear({ configPath, expectedRoom: join(dir, "old"), dial, log: text => messages.push(text), exit: resolve });
    if (run.room) run.stop("unexpected room");
  });
  assert.equal(await exited, 0);
  assert.match(messages[0], /daemon folder changed/);
});

/** A config in a temporary folder; `write` changes it. */
function setup(daemonDir, self, peers) {
  const configPath = join(tempDir("omp-fed-config-"), "federation.json");
  const config = { version: 1, enabled: true, self, daemonDir, peers };
  const write = (changes) => writeFileSync(configPath, JSON.stringify({ ...config, ...changes }));
  write({});
  return { configPath, state: stateDir(configPath), write };
}

function farEnd(t, configPath, peer = "laptop") {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent = [];
  const exits = [];
  output.on("data", lines((value) => sent.push(value)));
  const kill = () => assert.fail("killed");
  const far = startFar({ configPath, peer, input, output, exit: (code) => exits.push(code), kill });
  t.after(() => far.stop("test over"));
  return { sent, exits, say: (value) => input.write(wire(value)), bye: () => sent.find((value) => value.t === "bye") };
}

/** What ssh would be to the near end. */
function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.sent = [];
  child.stdin.on("data", lines((value) => child.sent.push(value)));
  child.kill = () => (child.killed = true);
  return child;
}

/** A near end whose ssh is a `fakeChild`. `children` are those dialled, `said` is its log. */
function nearEnd(t, configPath) {
  const children = [];
  const said = [];
  const exits = [];
  const near = startNear({
    configPath,
    dial: () => children[children.push(fakeChild()) - 1],
    log: (text) => said.push(text),
    exit: (code) => exits.push(code),
  });
  t.after(() => near.stop("test over"));
  return { children, said, exits };
}

test("bin/far.mjs with --config answers a check with its hello and nothing else", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state } = setup(daemon.dir, "desktop", { laptop: LAPTOP });
  const child = spawn(process.execPath, [FAR_BIN, "--peer", "laptop", "--config", configPath], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill());
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stdin.write(wire({ ...HELLO, check: true }));
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  const said = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(said.map(({ t: kind, name, policy, check }) => [kind, name, policy, check]), [["hello", "desktop", "reply-only", true]]);
  assert.equal(daemon.members.length, 0);
  assert.equal(existsSync(state), false);
});

test("bin/far.mjs ends after it is switched off although nobody reads its stdout", { timeout: 20_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state, write } = setup(daemon.dir, "desktop", { laptop: LAPTOP });
  const child = spawn(process.execPath, [FAR_BIN, "--peer", "laptop", "--config", configPath], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => {
    child.kill();
    child.stdout.destroy(); // never read, so never ends by itself
  });
  child.stdin.on("error", () => {});
  // Each is refused with its id: far more than a pipe holds, and less than what gives a dialler up.
  const sends = Array.from({ length: 4_000 }, (_, i) => ({ t: "send", id: String(i).padStart(100, "0") }));
  child.stdin.write(wire(HELLO, ...sends));
  const status = join(state, "laptop.status.json");
  await until(() => existsSync(status));
  await new Promise((done) => realTimeout(done, 1_000)); // the refusals fill the pipe
  write({ enabled: false });
  // `exit`, not `close`: that would wait for stdout to be read.
  const [code] = await once(child, "exit", { signal: AbortSignal.timeout(10_000) });
  assert.notEqual(code, 0, "stdout was not blocked");
  assert.equal(existsSync(status), false);
});

test("a far end whose output is never taken is killed at the deadline instead of exiting", { timeout: 10_000 }, async (t) => {
  const { configPath } = setup(tempDir(), "desktop", { laptop: LAPTOP });
  mockTime(t);
  const ends = [];
  const input = new PassThrough();
  const output = new Writable({ write() {} }); // is never done with what it is given
  startFar({ configPath, peer: "laptop", input, output, exit: () => ends.push("exit"), kill: () => ends.push("kill") });
  input.write(wire({ ...HELLO, check: true }));
  await until(() => output.writableLength);
  t.mock.timers.tick(1_999);
  assert.deepEqual(ends, []);
  t.mock.timers.tick(1);
  assert.deepEqual(ends, ["kill"]);
});

test("the far end says why it refuses, for ten minutes, and joins nothing", async (t) => {
  const daemon = await fakeDaemon(t);
  const cases = [
    { why: /not configured/, peer: "server" },
    { why: /disabled/, peers: { laptop: { ...LAPTOP, policy: "disabled" } } },
    { why: /both ends/, peers: { laptop: { ...LAPTOP, connect: true, ssh: "laptop" } } },
    { why: /switched off/, changes: { enabled: false } },
    { why: /not valid/, changes: { surprise: true } },
    { why: /expected the name 'laptop'/, say: { ...HELLO, name: "other" } },
    { why: /another version/, say: { ...HELLO, link: 2 } },
    { why: /hello first/, say: { t: "roster", room: "joined", sessions: [] } },
  ];
  for (const { why, peer = "laptop", peers = { laptop: LAPTOP }, changes, say } of cases) {
    const { configPath, write } = setup(daemon.dir, "desktop", peers);
    if (changes) write(changes);
    const end = farEnd(t, configPath, peer);
    if (say) end.say(say);
    await until(() => end.bye());
    assert.match(end.bye().why, why);
    assert.equal(end.bye().soon, undefined, `${why}`);
    assert.equal(end.sent.length, 1, `${why}`);
  }
  assert.equal(daemon.members.length, 0);
});

test("a changed config ends the far end soon, with its status and a removed peer's permissions", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state, write } = setup(daemon.dir, "desktop", { laptop: LAPTOP });
  mockTime(t);
  const end = farEnd(t, configPath);
  end.say(HELLO);
  await until(() => daemon.members[0]?.attached);
  assert.equal(daemon.members[0].pid, standIn(1, 0));
  const status = readStatus(state, "laptop", Date.now());
  assert.deepEqual([status.role, status.pid, status.state], ["far", process.pid, "connected"]);
  writeFileSync(join(state, "laptop.answers.json"), "{}");

  write({ peers: {} });
  pass(t, 5_000);
  await until(() => end.bye());
  assert.equal(end.bye().soon, true);
  assert.equal(readStatus(state, "laptop", Date.now()), undefined);
  assert.equal(existsSync(join(state, "laptop.answers.json")), false);
  await until(() => !daemon.members[0].open);
  pass(t, 2_000);
  assert.deepEqual(end.exits, [0]);
});

test("a far end that lost its place makes the dialler wait ten minutes only for a newer helper", { timeout: 10_000 }, async (t) => {
  mockTime(t);
  for (const newer of [true, false]) {
    const daemon = await fakeDaemon(t);
    const { configPath, state } = setup(daemon.dir, "desktop", { laptop: LAPTOP });
    const end = farEnd(t, configPath);
    end.say(HELLO);
    await until(() => daemon.members[0]?.attached);
    await arrive(); // the join is through on this side too
    // A newer helper has written its status by the time it joins; an older one does not write over ours.
    if (newer) writeStatus(state, "laptop", { pid: process.pid + 1, since: Date.now() + 1_000 });
    daemon.members[0].socket.destroy(); // what the daemon does when the same number joins again
    await arrive();
    pass(t, 2_000);
    await until(() => end.bye());
    assert.match(end.bye().why, /newer connection/);
    assert.equal(end.bye().soon, newer ? undefined : true);
  }
});

test("the near end dials once there is a session, retries by the reason, and stops at a changed config", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state, write } = setup(daemon.dir, "laptop", { server: SERVER });
  mockTime(t);
  const { children, exits } = nearEnd(t, configPath);
  assert.equal(children.length, 0);
  await until(() => children[0]?.sent.length);
  assert.equal(children[0].sent[0].t, "hello");

  children[0].stdout.write(wire({ t: "bye", why: "changed", soon: true }));
  await until(() => children[0].killed);
  assert.equal(readStatus(state, "server", Date.now()).detail, "changed");
  pass(t, 2_000);
  assert.equal(children.length, 2);

  children[1].stdout.write(wire({ t: "bye", why: "disabled there" }));
  await until(() => children[1].killed);
  pass(t, 595_000);
  assert.equal(children.length, 2);
  pass(t, 5_000);
  assert.equal(children.length, 3);

  write({ enabled: false });
  pass(t, 5_000);
  assert.equal(children[2].killed, true);
  assert.equal(readStatus(state, "server", Date.now()), undefined);
  pass(t, 200);
  assert.deepEqual(exits, [0]);
});

test("the near end takes up a changed config itself and dials anew from the same room", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state, write } = setup(daemon.dir, "laptop", { server: SERVER });
  mockTime(t);
  const { children, exits } = nearEnd(t, configPath);
  await until(() => children[0]?.sent.length);
  write({ peers: { server: { ...SERVER, ssh: "moved", policy: "reply-only" } } });
  pass(t, 5_000);
  assert.equal(children[0].killed, true);
  assert.equal(children.length, 2);
  await until(() => children[1].sent.length);
  assert.equal(children[1].sent[0].policy, "reply-only");
  assert.equal(readStatus(state, "server", Date.now()).state, "connecting");
  assert.equal(daemon.members.length, 1);
  assert.deepEqual(exits, []);
});

test("a redial can send after a failed state claim has been repaired", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state } = setup(daemon.dir, "laptop", { server: { ...SERVER, policy: "reply-only" } });
  mkdirSync(state);
  const file = join(state, "server.answers.json");
  writeFileSync(file, "{");
  mockTime(t);
  const { children } = nearEnd(t, configPath);
  await until(() => children[0]?.sent.length);
  writeFileSync(file, JSON.stringify({ version: 1, pairing: "laptop server", open: [], hour: [] }));
  children[0].emit("close", 1);
  pass(t, 2_000);
  const remote = children[1];
  remote.stdout.write(wire({ ...HELLO, name: "server" }, {
    t: "roster", room: "joined", sessions: [{ pid: 42, key: "123456789abcdef0" }],
  }));
  const member = await untilMember();
  member.socket.write(wire({ t: "deliver", id: "ask", fromPid: 100, from: "Main", to: "Main", body: "ready?" }));
  await until(() => remote.sent.some(frame => frame.t === "send" && frame.body === "ready?"));

  async function untilMember() {
    const find = () => daemon.members.find(m => m.pid === standIn(SERVER.slot, 42) && m.attached);
    await until(find);
    return find();
  }
});

test("the near end dials nobody and leaves when omp's daemon speaks another protocol", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t, 4);
  const { configPath } = setup(daemon.dir, "laptop", { server: SERVER });
  const { children, said, exits } = nearEnd(t, configPath);
  await until(() => exits.length);
  assert.match(said.at(-1), /^off: .*room version 4/);
  assert.equal(children.length, 0);
  assert.equal(daemon.members[0].attached, false);
});

test("the near end keeps a far end that answers its pings, and drops a silent one within 45 s", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state } = setup(daemon.dir, "laptop", { server: SERVER });
  mockTime(t);
  const { children } = nearEnd(t, configPath);
  await until(() => children[0]?.sent.length);
  const [far] = children;
  far.stdout.write(wire({ ...HELLO, name: "server" }));
  await until(() => readStatus(state, "server", Date.now())?.state === "connected");
  const pings = () => far.sent.filter((value) => value.t === "ping").length;
  for (let round = 1; round <= 4; round++) {
    pass(t, 15_000);
    await until(() => pings() >= round);
    far.stdout.write(wire({ t: "pong" }));
    await arrive();
  }
  pass(t, 40_000);
  assert.equal(far.killed, undefined);
  pass(t, 5_000);
  assert.equal(far.killed, true);
  assert.equal(readStatus(state, "server", Date.now()).detail, "no answer");
});

test("what a dialled end says on stderr is the reason shown, from its start, and counts toward its limit", { timeout: 10_000 }, async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath, state } = setup(daemon.dir, "laptop", { server: SERVER });
  mockTime(t);
  const { children } = nearEnd(t, configPath);
  const detail = () => readStatus(state, "server", Date.now()).detail;
  await until(() => children[0]?.sent.length);
  children[0].stderr.write("Error: Cannot find ");
  children[0].stderr.write("module 'far.mjs'\n");
  children[0].stderr.write("Node.js v22.18.0\n");
  await arrive();
  children[0].emit("close");
  assert.equal(detail(), "Error: Cannot find module 'far.mjs' Node.js v22.18.0");

  pass(t, 2_000);
  children[1].stderr.write(Buffer.alloc(LIMITS.intakePerMinute + 1, "x"));
  await until(() => children[1].killed);
  assert.equal(detail(), "sent too much");
});

test("with nothing to dial the near end leaves without joining the room", async (t) => {
  const daemon = await fakeDaemon(t);
  const { configPath } = setup(daemon.dir, "desktop", { laptop: LAPTOP });
  const exits = [];
  startNear({ configPath, dial: () => assert.fail("dialled"), log: () => {}, exit: (code) => exits.push(code) });
  await until(() => exits.length);
  assert.equal(daemon.members.length, 0);
});

test("permissions outlive a connection, but not a new pairing or the peer's removal", () => {
  const dir = tempDir();
  const peer = { policy: "reply-only", ssh: "server", replies: { hours: 24, perRequest: 10, perHour: 60 } };
  const asker = { pid: 100, key: "a".repeat(16) };
  const answerer = { pid: 11, key: "b".repeat(16) };
  const now = Date.now();
  const isOpen = (entry) => answersFor(dir, "server", "desktop", entry).isOpen(asker, "Main", answerer, now);
  answersFor(dir, "server", "desktop", peer).asked(asker, "Main", answerer, now);

  assert.equal(isOpen(peer), true);
  assert.equal(isOpen({ ...peer, ssh: "elsewhere" }), false);
  revokeAnswers({ self: "desktop", peers: { server: peer } }, dir);
  assert.equal(isOpen(peer), true);
  revokeAnswers({ self: "desktop", peers: {} }, dir);
  assert.equal(isOpen(peer), false);
});

test("a helper that was taken over neither writes over nor removes its successor's status", () => {
  const dir = tempDir();
  const old = statusFile(dir, "laptop", "far");
  writeStatus(dir, "laptop", { pid: process.pid + 1, since: Date.now() + 1_000 });
  old.write({ state: "closed" });
  old.remove();
  assert.equal(readStatus(dir, "laptop", Date.now()).pid, process.pid + 1);
});
