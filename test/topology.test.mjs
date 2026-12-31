// The opt-in network graph: who is told of which links, and what of a report counts.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { stateDir } from "../src/config.mjs";
import { startFar } from "../src/far.mjs";
import { linkGuard, readConfig } from "../src/lifecycle.mjs";
import { Link } from "../src/link.mjs";
import { lines } from "../src/omp/room.mjs";
import { LIMITS } from "../src/rules.mjs";
import { writeStatus } from "../src/status.mjs";
import { linkHealth, readTopology, reportTopology } from "../src/topology.mjs";
import { tempDir } from "./helpers.mjs";

const row = (name, state = "connected", connect = true) => ({ name, connect, state });
const hello = (name, more) => ({ t: "hello", link: 1, name, version: "1.0.0", policy: "trusted", topology: true, ...more });
const mockTime = (t) => t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });

/** One end: `self` and its Link to `name`; `rows` is what it has to tell, `asked` how often it was looked up. */
function side(t, { self = "desktop", name = "server", policy = "trusted", share = ["topology"], rows = [row("studio")] } = {}) {
  const room = { status: "joined", sessions: new Map(), show() {}, hide() {}, answer: async () => true, send: async () => true };
  const end = { sent: [], closed: [], asked: 0, other: undefined, rows };
  end.link = new Link({
    self,
    name,
    peer: { slot: 1, policy, share, connect: self === "desktop" },
    room,
    version: "1.0.0",
    say(value) {
      const text = JSON.stringify(value);
      end.sent.push(JSON.parse(text));
      end.other?.link.line(JSON.parse(text), text.length);
    },
    close: (why) => end.closed.push(why),
    changed() {},
    topology: () => {
      end.asked++;
      return end.rows;
    },
  });
  t.after(() => end.link.end("test over"));
  return end;
}

const feed = (end, value) => end.link.line(value, JSON.stringify(value).length);

/** A desktop and a server, wired to each other, that have said hello. */
function pair(t, desktopOptions, serverOptions) {
  mockTime(t);
  const desktop = side(t, desktopOptions);
  const server = side(t, { self: "server", name: "desktop", rows: [row("laptop", "paused", false)], ...serverOptions });
  desktop.other = server;
  server.other = desktop;
  desktop.link.open();
  server.link.open();
  return { desktop, server };
}

test("both ends that ask and trust swap their links with the pings of one of them", (t) => {
  const { desktop, server } = pair(t);
  desktop.link.tick();
  assert.deepEqual(server.link.status.topology, [row("studio")]);
  assert.deepEqual(desktop.link.status.topology, [row("laptop", "paused", false)]);
  assert.equal(desktop.link.status.topologyAt, Date.now());

  // Only what a machine has configured itself goes out, never what it heard from the other.
  t.mock.timers.tick(15_000);
  desktop.link.tick();
  assert.deepEqual(desktop.sent.at(-1).topology, [row("studio")]);
  assert.deepEqual(server.sent.at(-1).topology, [row("laptop", "paused", false)]);
});

test("without both asking and both trusting, nothing goes and nothing is taken", (t) => {
  const cases = [
    [{}, { share: [] }],
    [{ share: [] }, {}],
    [{}, { policy: "reply-only", share: [] }],
    [{ policy: "reply-only", share: [] }, {}],
  ];
  mockTime(t);
  for (const [mine, theirs] of cases) {
    const desktop = side(t, mine);
    const server = side(t, { self: "server", name: "desktop", ...theirs });
    desktop.other = server;
    server.other = desktop;
    desktop.link.open();
    server.link.open();
    // A far end that sends one all the same.
    feed(desktop, { t: "pong", topology: [row("forged")] });
    desktop.link.tick();
    t.mock.timers.tick(15_000);
    server.link.tick();
    for (const end of [desktop, server]) {
      assert.equal(end.asked, 0);
      assert.equal(end.sent.some((line) => line.t !== "hello" && "topology" in line), false);
      assert.equal("topology" in end.link.status, false);
    }
  }
});

test("an older far end and a check see and get nothing new", (t) => {
  mockTime(t);
  const old = side(t);
  old.link.open();
  feed(old, hello("server", { topology: undefined }));
  feed(old, { t: "ping" });
  feed(old, { t: "pong", topology: [row("studio")] });
  old.link.tick();
  assert.deepEqual(old.sent.slice(1), [{ t: "pong" }, { t: "ping" }]);
  assert.equal("topology" in old.link.status, false);

  const check = side(t);
  check.link.open(true);
  assert.deepEqual(check.sent, [{ t: "hello", link: 1, name: "desktop", version: "1.0.0", policy: "trusted", check: true }]);
  feed(check, hello("server"));
  feed(check, { t: "ping", topology: [row("studio")] });
  assert.equal(check.asked, 0);
  assert.deepEqual(check.sent.at(-1), { t: "pong" });
  assert.equal(check.link.status.topology, undefined);
  const plain = side(t, { share: ["title"] });
  plain.link.open();
  assert.equal("topology" in plain.sent[0], false);
});

test("what is not a report is none, what is not a row is left out, and messages still pass", (t) => {
  mockTime(t);
  const end = side(t);
  feed(end, hello("server"));
  feed(end, {
    t: "pong",
    topology: [
      { ...row("studio"), cwd: "/secret", sessions: [1] },
      row("studio", "paused"), // a second time
      row("desktop"), // us
      row("server"), // itself
      row("Bad Name"),
      row("constructor"),
      row("laptop", "exploded"),
      { name: "tablet", connect: "yes", state: "connected" },
      null,
      7,
      "studio",
    ],
  });
  assert.deepEqual(end.link.status.topology, [row("studio")]);

  const many = Array.from({ length: 100 }, (_, i) => row(`m${i}`));
  for (const topology of [many, "studio", 7, true, { name: "studio" }]) {
    feed(end, { t: "pong", topology: [row("studio")] });
    feed(end, { t: "pong", topology });
    assert.equal("topology" in end.link.status, false, JSON.stringify(topology).slice(0, 40));
  }
  feed(end, { t: "ping", topology: many.slice(1) });
  assert.equal(end.link.status.topology.length, 99);
  assert.deepEqual(end.closed, []);
  assert.equal(end.link.status.state, "connected");
});

test("a report ends with its withdrawal, at its age and with the link", (t) => {
  mockTime(t);
  const end = side(t);
  feed(end, hello("server"));
  const report = () => feed(end, { t: "pong", topology: [row("studio")] });

  report();
  feed(end, { t: "pong", topology: null });
  assert.equal("topology" in end.link.status, false);

  report();
  feed(end, hello("server", { topology: undefined }));
  assert.equal("topology" in end.link.status, false);
  feed(end, hello("server"));

  report();
  feed(end, hello("server", { policy: "reply-only" }));
  assert.equal("topology" in end.link.status, false);
  feed(end, hello("server"));

  // Lines without a report keep the link alive, not the report.
  report();
  t.mock.timers.tick(30_000);
  feed(end, { t: "ping" });
  assert.deepEqual(end.link.status.topology, [row("studio")]);
  t.mock.timers.tick(15_001);
  feed(end, { t: "ping" });
  assert.equal(end.link.status.state, "connected");
  assert.equal("topology" in end.link.status, false);
  assert.equal("topologyAt" in end.link.status, false);

  report();
  end.link.end("lost");
  assert.equal("topology" in end.link.status, false);
});

test("a flood of pings looks this machine's links up once in ten seconds, and tells when there are none", (t) => {
  mockTime(t);
  const end = side(t);
  feed(end, hello("server"));
  for (let i = 0; i < 100; i++) feed(end, { t: "ping" });
  assert.equal(end.asked, 1);
  assert.equal(end.sent.filter((line) => "topology" in line).length, 1);
  assert.equal(end.sent.filter((line) => line.t === "pong").length, 100);

  end.rows = undefined; // no longer permitted
  t.mock.timers.tick(10_000);
  feed(end, { t: "ping" });
  assert.deepEqual(end.sent.at(-1), { t: "pong", topology: null });
});

test("a link's health by its entry and the status of its helper", () => {
  const now = 1_000;
  const near = { policy: "trusted", connect: true };
  const far = { policy: "reply-only", connect: false };
  const is = (expected, enabled, peer, status) => assert.equal(linkHealth(enabled, peer, status, now), expected);
  is("off", false, near, { state: "connected" });
  is("paused", true, { ...near, policy: "disabled" }, { state: "connected" });
  is("connected", true, near, { state: "connected", role: "near" });
  is("connecting", true, far, { state: "connecting" });
  is("retrying", true, near, { state: "closed", retryAt: 2_000 });
  is("disconnected", true, near, { state: "closed", retryAt: 1_000 });
  is("disconnected", true, near, undefined);
  is("disconnected", true, near, { state: "connected", role: "far" });
  is("disconnected", true, far, { state: "made up" });
});

test("a report on disk counts only while both ends trust and this one asks, and it is new", () => {
  const now = 100_000;
  const config = { enabled: true, self: "desktop", peers: { server: { policy: "trusted", connect: true, share: ["topology"] } } };
  const status = { state: "connected", role: "near", theirPolicy: "trusted", topologyAt: now - 45_000, topology: [row("studio")] };
  const read = (change = {}, peer = {}, enabled = true) =>
    readTopology({ ...config, enabled, peers: { server: { ...config.peers.server, ...peer } } }, "server", { ...status, ...change }, now);

  assert.deepEqual(read(), [row("studio")]);
  assert.deepEqual(read({ topology: [{ ...row("studio"), extra: 1 }, row("desktop"), row("server")] }), [row("studio")]);
  assert.equal(read({ topology: "studio" }), undefined);
  assert.equal(read({ topologyAt: now - 45_001 }), undefined);
  assert.equal(read({ topologyAt: "now" }), undefined);
  assert.equal(read({ topologyAt: undefined }), undefined);
  assert.equal(read({ state: "closed" }), undefined);
  assert.equal(read({ theirPolicy: "reply-only" }), undefined);
  assert.equal(read({ role: "far" }), undefined);
  assert.equal(read({}, { share: [] }), undefined);
  assert.equal(read({}, { policy: "reply-only" }), undefined);
  assert.equal(read({}, {}, false), undefined);
  assert.equal(readTopology(config, "nobody", status, now), undefined);
  assert.equal(readTopology(config, "server", undefined, now), undefined);
});

const CONFIG = {
  version: 1,
  enabled: true,
  self: "desktop",
  peers: {
    server: { slot: 1, policy: "trusted", connect: false, share: ["topology"] },
    studio: { slot: 2, policy: "trusted", connect: true, ssh: "me@studio-host" },
    laptop: { slot: 3, policy: "reply-only", connect: false },
    tablet: { slot: 4, policy: "disabled", connect: false },
  },
};

/** The config on disk, in a folder of its own with the statuses of the studio and the paused tablet. */
function onDisk() {
  const dir = tempDir();
  const configPath = join(dir, "federation.json");
  const save = (change) => {
    const config = structuredClone(CONFIG);
    change?.(config);
    writeFileSync(configPath, JSON.stringify(config));
  };
  save();
  writeStatus(stateDir(configPath), "studio", {
    role: "near", state: "connected", detail: "/private/room", sessions: 3, topology: [row("beyond")], topologyAt: Date.now(),
  });
  writeStatus(stateDir(configPath), "tablet", { role: "far", state: "connected" });
  return { dir, configPath, save };
}

const TOLD = [row("studio"), row("laptop", "disconnected", false), row("tablet", "paused", false)];

test("a report names the other configured links and their health, and stops at an edit of its own link", () => {
  const { configPath, save } = onDisk();
  const guard = linkGuard(configPath, "server", readConfig(configPath));
  const report = () => reportTopology(configPath, "server", guard, stateDir(configPath));
  assert.deepEqual(report(), TOLD);

  save((config) => delete config.peers.laptop);
  assert.deepEqual(report(), [TOLD[0], TOLD[2]]);

  save((config) => (config.peers.server.share = []));
  assert.equal(report(), undefined);
  save(); // a link that was retired stays so
  assert.equal(report(), undefined);

  writeFileSync(configPath, "not a config");
  assert.equal(reportTopology(configPath, "server", () => true, stateDir(configPath)), undefined);
});

test("the dialled end reports its links on a pong, and no more once its link is edited", { timeout: 10_000 }, async (t) => {
  const { dir, configPath, save } = onDisk();
  const daemonDir = join(dir, "daemon");
  save((config) => (config.daemonDir = daemonDir));
  const input = new PassThrough();
  const output = new PassThrough();
  const said = [];
  output.on("data", lines((value) => said.push(value), () => {}, LIMITS.line));
  const exited = new Promise((done) => {
    const handle = startFar({ configPath, peer: "server", input, output, exit: done, kill: done });
    t.after(() => handle.stop("test over"));
  });
  const send = (value) => input.write(`${JSON.stringify(value)}\n`);
  send(hello("server"));
  send({ t: "ping", topology: [row("laptop")] });
  send({ t: "ping" });
  while (said.filter((line) => line.t === "pong").length < 2) await new Promise(setImmediate);
  assert.equal(said[0].topology, true);
  assert.deepEqual(said.filter((line) => line.t === "pong"), [{ t: "pong", topology: TOLD }, { t: "pong" }]);
  input.end();
  await exited;
});
