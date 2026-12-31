import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfigPath, loadConfig, parseConfig, roomDir, stateDir } from "../src/config.mjs";
import { commitConfig } from "../src/changes.mjs";
import { FIRST_STAND_IN, MAX_SLOT, slotOf, SPAN, standIn } from "../src/ids.mjs";
import { tempDir } from "./helpers.mjs";

const peer = (more) => ({ slot: 1, policy: "reply-only", connect: false, ...more });
const config = (more) => ({ version: 1, enabled: true, self: "desktop", peers: { server: peer() }, ...more });
const parse = (value) => parseConfig(JSON.stringify(value));

test("what is left out gets its default, and nothing else is made up", () => {
  const parsed = parse(config());
  assert.deepEqual(parsed.peers.server.share, []);
  assert.deepEqual(parsed.peers.server.replies, { hours: 24, perRequest: 10, perHour: 60 });
  for (const key of ["ssh", "node", "helper"]) assert.equal(key in parsed.peers.server, false, key);
  assert.equal("daemonDir" in parsed, false);

  const partly = parse(config({ peers: { server: peer({ replies: { perHour: 5 } }) } }));
  assert.deepEqual(partly.peers.server.replies, { hours: 24, perRequest: 10, perHour: 5 });
  assert.equal(parseConfig(`\uFEFF${JSON.stringify(config())}`).self, "desktop");
  assert.deepEqual(Object.keys(parse(config({ peers: {} })).peers), []);
});

test("the limits themselves are allowed", () => {
  const name = "a".repeat(32);
  const parsed = parse(config({
    daemonDir: tempDir(),
    peers: {
      [name]: peer({ slot: MAX_SLOT, replies: { hours: 168, perRequest: 100, perHour: 1000 } }),
      laptop: peer({
        policy: "trusted",
        connect: true,
        ssh: "me@laptop.local",
        node: "/opt/homebrew/bin/node",
        helper: "C:/tools/far.mjs",
        share: ["title", "cwd", "status", "topology"],
        replies: { hours: 1, perRequest: 1, perHour: 1 },
      }),
    },
  }));
  assert.equal(parsed.peers[name].slot, MAX_SLOT);
  assert.equal(parsed.peers.laptop.helper, "C:/tools/far.mjs");
});

test("a word that every object knows is no peer", () => {
  const { peers } = parse(config());
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) assert.equal(peers[name], undefined, name);
});

test("anything unexpected makes the whole config invalid, with a reason of one line", () => {
  const withPeer = (more) => config({ peers: { server: peer(more) } });
  const named = (name) => config({ peers: { [name]: peer() } });
  const cases = [
    [[], /must be an object/],
    [config({ version: 2, somethingNew: 1 }), /version must be 1/],
    [config({ anyRoom: true }), /unknown key "anyRoom"/],
    [config({ enabled: undefined }), /enabled/],
    [config({ enabled: "false" }), /enabled/],
    [config({ self: undefined }), /self/],
    [config({ self: "Desktop" }), /self/],
    [config({ self: "constructor" }), /self/],
    [config({ self: "a".repeat(33) }), /self/],
    [config({ daemonDir: "run/daemon" }), /daemonDir/],
    [config({ daemonDir: `${tempDir()}\n` }), /daemonDir/],
    [config({ daemonDir: null }), /daemonDir/],
    [config({ peers: undefined }), /peers/],
    [config({ peers: [] }), /peers/],
    ...["Server", "-x", "a.b", "../up", "a b", "constructor", "prototype", "con", "nul", "aux", "prn", "com1", "lpt9"].map(
      (name) => [named(name), /the peer/],
    ),
    [named("desktop"), /also listed among the peers/],
    [config({ peers: { server: null } }), /must be an object/],
    [withPeer({ polcy: "trusted" }), /unknown key "polcy"/],
    ...[0, 100, 1.5, "1", undefined].map((slot) => [withPeer({ slot }), /slot/]),
    [config({ peers: { server: peer(), laptop: peer() } }), /used twice/],
    [withPeer({ policy: undefined }), /policy/],
    [withPeer({ policy: "full" }), /policy/],
    [withPeer({ connect: undefined }), /connect/],
    [withPeer({ connect: "no" }), /connect/],
    [withPeer({ connect: true }), /no ssh/],
    ...["-oProxyCommand=x", "a b", "a;b", "a\n", "host:22", "", null].map((ssh) => [withPeer({ ssh }), /\.ssh/]),
    ...["-x", "a b", "$(x)", "a;b", "a|b", "C:\\node.exe", "~/node", "@x", "a'b", 'a"b', "%PATH%", "", 7].flatMap((value) => [
      [withPeer({ node: value }), /\.node/],
      [withPeer({ helper: value }), /\.helper/],
    ]),
    ...["title", ["id"], ["title", "title"], [1], null].map((share) => [withPeer({ share }), /share/]),
    [withPeer({ share: ["topology"] }), /trusted/],
    [withPeer({ policy: "disabled", share: ["topology"] }), /trusted/],
    [withPeer({ replies: null }), /replies/],
    [withPeer({ replies: { perDay: 1 } }), /unknown key "perDay"/],
    ...[["hours", 169], ["perRequest", 101], ["perHour", 1001], ["hours", 0], ["perRequest", 1.5], ["perHour", "5"], ["hours", null]].map(
      ([key, value]) => [withPeer({ replies: { [key]: value } }), new RegExp(`replies\\.${key}`)],
    ),
  ];
  for (const [value, reason] of cases) {
    assert.throws(
      () => parse(value),
      (error) => reason.test(error.message) && !/[\r\n]/.test(error.message),
      `${JSON.stringify(value)} -> ${reason}`,
    );
  }
  assert.throws(() => parseConfig('{"version": 1,\n"enabled": tru\n}'), (error) => /^not valid JSON/.test(error.message) && !error.message.includes("\n"));
  // JSON.parse makes an own key of this, which an object literal cannot say.
  assert.throws(() => parseConfig('{"version":1,"enabled":true,"self":"desktop","peers":{"__proto__":{}}}'), /the peer/);
  assert.throws(() => parseConfig('{"version":1,"__proto__":{},"enabled":true,"self":"desktop","peers":{}}'), /unknown key/);
});

test("a missing file is no config, a broken one is an error", () => {
  const dir = tempDir();
  const file = join(dir, "federation.json");
  assert.equal(loadConfig(file), undefined);
  assert.equal(loadConfig(join(dir, "nowhere", "federation.json")), undefined);
  writeFileSync(file, "{");
  assert.throws(() => loadConfig(file), /not valid JSON/);
  mkdirSync(join(dir, "folder.json"));
  assert.throws(() => loadConfig(join(dir, "folder.json")));
});

test("saving replaces the file whole, and only with a valid config", () => {
  const dir = join(tempDir(), "home", "agent");
  const file = join(dir, "federation.json");
  commitConfig(file, undefined, config());
  const first = loadConfig(file);
  assert.equal(first.config.peers.server.slot, 1);
  assert.equal(first.text, readFileSync(file, "utf8"));

  first.config.peers.laptop = peer({ slot: 2 });
  commitConfig(file, first.text, first.config);
  const second = loadConfig(file);
  assert.deepEqual(Object.keys(second.config.peers), ["server", "laptop"]);

  second.config.peers.laptop.slot = 1;
  assert.throws(() => commitConfig(file, second.text, second.config), /used twice/);
  assert.equal(loadConfig(file).config.peers.laptop.slot, 2);
  assert.deepEqual(readdirSync(dir).filter(file => file.endsWith(".tmp")), []);
});

test("the paths follow the config file and the home folder, no variable of their own", () => {
  assert.equal(defaultConfigPath(), join(os.homedir(), ".omp", "agent", "federation.json"));
  assert.equal(stateDir(join("x", "federation.json")), join("x", "federation.state"));
  assert.equal(stateDir(join("x", "other")), join("x", "other.state"));
  assert.equal(roomDir({}), join(os.homedir(), ".omp", "run", "daemon"));
  assert.equal(roomDir({ daemonDir: "/elsewhere" }), "/elsewhere");
});

test("stand-in numbers hold slot and pid and stay below 2^31", () => {
  assert.equal(standIn(3, 4242), 1_030_004_242);
  assert.ok(standIn(MAX_SLOT, SPAN - 1) < 2 ** 31);
  for (const slot of [0, 1, MAX_SLOT]) {
    assert.equal(slotOf(standIn(slot, 0)), slot);
    assert.equal(slotOf(standIn(slot, SPAN - 1)), slot);
  }
  for (const id of [1, 4_194_304, FIRST_STAND_IN - 1, standIn(MAX_SLOT + 1, 0), 1.5, "1030004242", undefined]) {
    assert.equal(slotOf(id), undefined, `${id}`);
  }
});
