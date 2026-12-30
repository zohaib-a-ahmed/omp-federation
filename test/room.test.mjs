// src/omp/ without omp: a small server answers as omp's daemon would.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { standIn } from "../src/ids.mjs";
import { endpoint, xxh64 } from "../src/omp/endpoint.mjs";
import { lines, Room } from "../src/omp/room.mjs";
import { tempDir } from "./helpers.mjs";

const WATCHER = standIn(0, 0);
const STAND_IN = standIn(1, 11);
const STATE = { project: "server", sessionFile: null, agents: [], status: "idle", title: "server" };
const SESSION = { pid: 100, sessionId: "s" };
const WELCOME = { v: 1, daemon: { pid: 1, build: "20.0.0", startedAt: 1 }, caps: { agents: 3 } };

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (holds) => {
  while (!holds()) await pause(5);
};
const send = (socket, ...values) => socket.write(values.map((value) => JSON.stringify(value) + "\n").join(""));

/**
 * A daemon that answers every greeting with `reply` (without one: never) and hands every later line to
 * `onRequest`. `open` holds the connections that are still there; each knows the `pid` it greeted with.
 */
async function fakeDaemon(t, reply, onRequest = () => {}) {
  const dir = tempDir("omp-fed-daemon-");
  writeFileSync(join(dir, "token"), "test");
  if (process.platform !== "win32") mkdirSync(dirname(endpoint(dir)), { recursive: true });
  let greetings = 0;
  const open = new Set();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => {});
    socket.on("data", lines((line) => {
      if (socket.pid !== undefined) return onRequest(socket, line);
      socket.pid = line.client.pid;
      greetings++;
      if (reply) send(socket, reply);
    }));
  });
  await new Promise((done) => server.listen(endpoint(dir), done));
  t.after(() => {
    server.close();
    for (const socket of open) socket.destroy();
  });
  return { dir, open, greetings: () => greetings };
}

/** The daemon's side of joining a room that holds `peers`; `accept` can break off the n-th attach. */
function roomOf(peers, accept = () => true) {
  let attaches = 0;
  return (socket, request) => {
    if (request.op === "open") send(socket, { id: request.id, ok: true, result: { unit: { id: "room" } } });
    else if (request.op === "attach") {
      if (accept(++attaches)) send(socket, { id: request.id, ok: true }, { t: "roster", peers }); // both in one chunk
      else socket.destroy();
    }
  };
}

function roomFor(t, daemon, on = {}) {
  const room = new Room({ watcher: WATCHER, dir: daemon.dir, pollMs: 10, on });
  t.after(() => room.stop());
  room.start();
  return room;
}

test("xxh64 and the names of omp's pipe and socket", () => {
  const vectors = [
    ["", "ef46db3751d8e999"],
    ["abc", "44bc2cf5ad770999"],
    ["0123456789abcdef0123456789abcdef", "642a94958e71e6c5"],
    ["x".repeat(101), "fb65b1d88f218076"],
  ];
  for (const [text, hash] of vectors) assert.equal(xxh64(text), hash, text);
  assert.ok(endpoint("C:\\Users\\User\\.omp\\run\\daemon", "win32").endsWith("omp-daemon-bd806ee46cfb8a10"));

  const folder = (length) => "/" + "d".repeat(length - 1);
  for (const [platform, max] of [["darwin", 104], ["linux", 108]]) {
    const fits = folder(max - "/daemon.sock".length - 1);
    assert.equal(endpoint(fits, platform, 501), `${fits}/daemon.sock`);
    assert.match(endpoint(`${fits}d`, platform, 501), /^\/tmp\/omp-501\/[0-9a-f]{16}\.sock$/);
  }
});

test("lines: split UTF-8 stays whole, what is no object is marked, what is too long is not parsed", () => {
  const got = [];
  let bad = 0;
  const feed = lines((...line) => got.push(line), () => bad++, 20);

  const bytes = Buffer.from('{"a":"é😀"}\n');
  for (const byte of bytes) feed(Buffer.of(byte));
  assert.deepEqual(got.splice(0), [[{ a: "é😀" }, 11, true]]);

  feed(Buffer.from('7\n[1]\nnull\nMotd: hi\n{"long":"0123456789"}\n{}\n'));
  assert.deepEqual(got.splice(0), [
    ["7", 1, false],
    ["[1]", 3, false],
    ["null", 4, false],
    ["Motd: hi", 8, false],
    ["", 21, false],
    [{}, 2, true],
  ]);

  feed(Buffer.from("x".repeat(20)));
  assert.equal(bad, 0);
  feed(Buffer.from("x"));
  assert.equal(bad, 1);
  feed(Buffer.from('\n{"b":1}\n'));
  assert.deepEqual(got.at(-1), [{ b: 1 }, 7, true]);
});

test("a join that breaks off at attach is tried again, and the roster behind the answer arrives", { timeout: 5_000 }, async (t) => {
  const others = [{ pid: STAND_IN, sessionId: "z" }, { pid: 0 }, null];
  const daemon = await fakeDaemon(t, WELCOME, roomOf([SESSION, ...others], (attach) => attach > 1));
  const room = roomFor(t, daemon);
  await until(() => room.status === "joined");
  assert.deepEqual([...room.sessions.keys()], [100], "stand-ins are not sessions of this machine");
});

test("what a stand-in says last gets through before it leaves", { timeout: 5_000 }, async (t) => {
  const receipts = [];
  const join = roomOf([SESSION]);
  const daemon = await fakeDaemon(t, WELCOME, (socket, line) => (line.t === "receipt" ? receipts.push(line) : join(socket, line)));
  const room = roomFor(t, daemon);
  await until(() => room.status === "joined");
  room.show(STAND_IN, STATE);
  // Far more than a pipe takes at once, so that leaving finds some of it still waiting.
  void room.answer(STAND_IN, "q", { outcome: "failed", error: "x".repeat(8_000_000) });
  room.hide(STAND_IN);
  await until(() => receipts.length);
  assert.equal(receipts[0].receipt.error.length, 8_000_000);
});

test("a message behind the attach answer arrives, and its answer gets out before the room stops", { timeout: 5_000 }, async (t) => {
  const said = [];
  const join = roomOf([SESSION]);
  const daemon = await fakeDaemon(t, WELCOME, (socket, line) => {
    if (socket.pid !== STAND_IN || line.op === "open") {
      if (line.op) join(socket, line);
    } else if (line.op === "attach") {
      send(socket, { id: line.id, ok: true }, { t: "deliver", id: "d1", fromPid: 100, from: "Main", to: "Main", body: "hi" });
    } else said.push(line);
  });
  const delivered = [];
  const room = roomFor(t, daemon, { deliver: (message) => delivered.push(message) });
  await until(() => room.status === "joined");
  room.show(STAND_IN, STATE);
  await until(() => delivered.length && said.length); // the state is said once the join is through
  assert.equal(delivered[0].as, STAND_IN);
  void room.answer(STAND_IN, "d1", { to: "Main", outcome: "injected" });
  room.stop();
  await until(() => daemon.open.size === 0);
  assert.deepEqual(said.map((line) => line.t), ["state", "receipt"]);
  assert.equal(await room.answer(STAND_IN, "d1", { outcome: "injected" }), false);
});

test("stopped while joining, at any step: no connection stays and none follows", { timeout: 5_000 }, async (t) => {
  for (const phase of ["greeting", "open", "attach"]) {
    let reached = false;
    const daemon = await fakeDaemon(t, phase === "greeting" ? undefined : WELCOME, (socket, request) => {
      if (request.op === phase) reached = true;
      else if (request.op === "open") send(socket, { id: request.id, ok: true, result: { unit: { id: "room" } } });
    });
    const statuses = [];
    const room = roomFor(t, daemon, { status: (status) => statuses.push(status) });
    await until(() => (phase === "greeting" ? daemon.greetings() === 1 : reached));
    room.stop();
    await until(() => daemon.open.size === 0);
    await pause(50);
    assert.equal(daemon.greetings(), 1, phase);
    assert.deepEqual(statuses, ["absent"], phase);
  }
});

test("stopped while a stand-in is joining: it does not stay, and what waited on it was not said", { timeout: 5_000 }, async (t) => {
  let waiting = false;
  const join = roomOf([SESSION]);
  const daemon = await fakeDaemon(t, WELCOME, (socket, line) => {
    if (socket.pid === STAND_IN && line.op === "attach") waiting = true;
    else join(socket, line);
  });
  const room = roomFor(t, daemon);
  await until(() => room.status === "joined");
  room.show(STAND_IN, STATE);
  await until(() => waiting);
  const sent = room.send(STAND_IN, { id: "s1" });
  room.stop();
  assert.equal(await sent, false);
  await until(() => daemon.open.size === 0);
  assert.deepEqual(room.shown(), []);
});

test("another protocol number: nothing is opened, off with the same reason at every try", { timeout: 5_000 }, async (t) => {
  const mismatch = "Daemon protocol 2 does not match client protocol 1";
  const cases = [
    [{ ...WELCOME, caps: { agents: 4 } }, "off: This omp speaks room version 4, not 3."],
    [{ ...WELCOME, caps: {} }, "off: This omp speaks room version undefined, not 3."],
    [{ ...WELCOME, v: 2 }, "off: This omp speaks control version 2, not 1."],
    [{ error: mismatch }, `off: ${mismatch}`],
  ];
  for (const [reply, off] of cases) {
    let requests = 0;
    const daemon = await fakeDaemon(t, reply, () => requests++);
    const statuses = [];
    const room = roomFor(t, daemon, { status: (status) => statuses.push(status) });
    // The fourth greeting comes after the second and third try have ended.
    await until(() => daemon.greetings() >= 4);
    assert.deepEqual(statuses, [off]);
    assert.equal(requests, 0, off);
    room.stop();
  }
});
