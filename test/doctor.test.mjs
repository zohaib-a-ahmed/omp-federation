// The check dial against a fake child. Nothing here starts ssh.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { test } from "node:test";
import { stateDir, writeJson } from "../src/config.mjs";
import { advise, checkPeer, doctor, forcedCommand, helperEnv } from "../src/doctor.mjs";
import { VERSION } from "../src/lifecycle.mjs";
import { writeStatus } from "../src/status.mjs";
import { tempDir } from "./helpers.mjs";

const PEER = { slot: 1, connect: true, ssh: "desktop", policy: "trusted", share: [], replies: {} };

/** A `dial` whose child does what `far` says, after the caller has attached to it. */
function dialler(far) {
  const dial = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    child.sent = "";
    child.stdin.on("data", (chunk) => {
      child.sent += chunk;
    });
    dial.child = child;
    setImmediate(far, child);
    return child;
  };
  return dial;
}

const hello = (over = {}) => ({ t: "hello", link: 1, name: "desktop", version: VERSION, policy: "trusted", check: true, ...over });
const says = (...values) => dialler((child) => child.stdout.write(values.map((v) => `${JSON.stringify(v)}\n`).join("")));
/** ssh or the remote shell complains and the child ends. */
const dies = (stderr, code = 255) =>
  dialler((child) => {
    child.stderr.on("end", () => child.emit("close", code));
    child.stderr.end(stderr);
  });
const check = (dial, over = {}) => checkPeer({ self: "laptop", name: "desktop", peer: PEER, dial, ...over });

test("a check says hello as this machine, takes the answer and ends the child", async () => {
  const dial = says(hello({ policy: "reply-only" }));
  assert.deepEqual(await check(dial), { ok: true, version: VERSION, theirPolicy: "reply-only" });
  const sent = dial.child.sent.trim().split("\n").map(JSON.parse);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].t, "hello");
  assert.equal(sent[0].name, "laptop");
  assert.equal(sent[0].check, true);
  assert.equal(dial.child.killed, true);
});

test("a refusal or a wrong far end becomes a next step", async () => {
  for (const [line, expected] of [
    [{ t: "bye", why: "this machine is not configured there" }, /Add machine, name it laptop/],
    [{ t: "bye", why: "switched off there" }, /on desktop[\s\S]*Turn on/],
    [{ t: "bye", why: "nothing is set up there" }, /on desktop[\s\S]*Add machine/],
    [hello({ name: "other" }), /calls itself 'other'/],
    [hello({ link: 2 }), /same release/],
    [{ t: "roster", room: "joined", sessions: [] }, /same release/],
  ]) {
    const result = await check(says(line));
    assert.equal(result.ok, false, JSON.stringify(line));
    assert.match(result.problem, expected, JSON.stringify(line));
  }
});

test("ssh and the remote shell are explained, and no advice weakens host checking", async () => {
  for (const [stderr, code, expected, pathIssue] of [
    ["No ED25519 host key is known for desktop and you have requested strict checking.\nHost key verification failed.\n", 255, /not known[\s\S]*ssh desktop/],
    ["@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.\n", 255, /CHANGED\. Stop/],
    ["me@desktop: Permission denied (publickey,password).\n", 255, /login refused/],
    ["ssh: Could not resolve hostname desktop: Name or service not known\n", 255, /does not resolve/],
    ["ssh: connect to host desktop port 22: Connection timed out\n", 255, /cannot reach/],
    ["bash: line 1: node: command not found\n", 127, /Node path/, "node"],
    ["'node' is not recognized as an internal or external command\r\n", 1, /Node path/, "node"],
    ["Error: Cannot find module '/x/far.mjs'\n    at node:internal/modules\n\nNode.js v24.0.0\n", 1, /Helper path/, "helper"],
    ["The path cannot be traversed because it contains an untrusted mount point.", 1, /Windows blocked a junction.*Helper path.*bin\/far\.mjs/, "helper"],
    ["Error: Cannot find module 'C:\\Users\\dev\\.omp\\plugins\\node_modules\\omp-federation\\bin\\far.mjs'\ncode: 'MODULE_NOT_FOUND'", 1, /may not follow a plugin link.*GitHub install/, "helper"],
    ["SyntaxError: Unexpected token '?'\n\nNode.js v12.0.0\n", 1, /22\.18/, "node"],
    ["something nobody foresaw\n", 1, /something nobody foresaw/],
  ]) {
    const result = await check(dies(stderr, code));
    assert.equal(result.ok, false, stderr);
    assert.match(result.problem, expected, stderr);
    assert.equal(result.pathIssue, pathIssue, stderr);
    assert.doesNotMatch(result.problem, /StrictHostKeyChecking|accept-new|ssh-keygen -R/, stderr);
  }
});

test("what a live connection said becomes the same next step, without dialling", () => {
  const dialler = { self: "laptop", name: "desktop", target: "me@desktop" };
  assert.match(advise("this machine is not configured there", dialler), /on desktop[\s\S]*name it laptop/);
  assert.match(advise("has another version of the helper (2, not 1)", dialler), /restart omp on each/);
  assert.match(advise("me@desktop: Permission denied (publickey).", dialler), /login refused[\s\S]*me@desktop/);
  assert.match(advise("said: 'bash: node: command not found'", dialler), /Node path/);
  assert.equal(advise("closed the connection", dialler), undefined);
  assert.equal(advise("", dialler), undefined);
  assert.equal(advise(undefined, dialler), undefined);

  // The receiving side has no SSH destination: only the far end's own reasons mean something there.
  const receiver = { self: "laptop", name: "desktop" };
  assert.match(advise("calls itself 'other', not 'desktop'", receiver), /SSH destination is the right machine/);
  assert.equal(advise("Connection timed out", receiver), undefined);
});

test("a far end that stays silent is given up on and killed", async () => {
  const dial = dialler(() => {});
  const result = await check(dial, { timeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.match(result.problem, /no answer in time/);
  assert.equal(dial.child.killed, true);
});

/** A config file for `laptop` with these peers. */
function configured(peers, enabled = true) {
  const configPath = join(tempDir(), "federation.json");
  writeJson(configPath, { version: 1, enabled, self: "laptop", peers });
  return configPath;
}

const neverDial = () => assert.fail("must not dial");
const nodeVersion = async () => "v24.0.0";
const ready = async () => ({ ok: true, text: "ready" });
const DESKTOP = { slot: 1, connect: true, ssh: "desktop", policy: "trusted" };

/** The Check of `name` with a helper that is ready and a local Node that is new enough, unless said otherwise. */
const checkOf = (configPath, name, { inspect = ready, ...deps } = {}) =>
  doctor({ configPath, inspect }, name, { nodeVersion, ...deps });

test("Check dials only the chosen peer and changes no file", async () => {
  const configPath = configured({ desktop: DESKTOP, server: { slot: 2, connect: true, ssh: "server", policy: "trusted" } });
  const before = readFileSync(configPath, "utf8");
  const dialled = [];
  const fake = says(hello());
  const result = await checkOf(configPath, "desktop", {
    dial: (self, peer) => {
      dialled.push(peer.ssh);
      return fake(self, peer);
    },
  });
  assert.equal(result.ok, true, result.text);
  assert.match(result.text, /^desktop: ok /m);
  assert.deepEqual(dialled, ["desktop"]);
  assert.equal(readFileSync(configPath, "utf8"), before);
  assert.equal(existsSync(stateDir(configPath)), false);
});

test("nothing is dialled for a receiving, paused, unsaved or switched-off peer, or with an invalid config", async () => {
  const peers = {
    server: { slot: 1, connect: false, policy: "reply-only" },
    old: { slot: 2, connect: true, ssh: "old", policy: "disabled" },
  };
  const configPath = configured(peers);
  const receiving = await checkOf(configPath, "server", { dial: neverDial, which: () => "/usr/bin/node" });
  assert.equal(receiving.ok, true, receiving.text);
  assert.match(receiving.text, /on server[\s\S]*choose laptop[\s\S]*Check/);
  assert.match(receiving.keyLine, /restrict,command="\/usr\/bin\/node \S+\/bin\/far\.mjs --peer server/);
  assert.doesNotMatch(receiving.text, /restrict,command/);
  assert.doesNotMatch(receiving.text, /: ok /);

  const paused = await checkOf(configPath, "old", { dial: neverDial });
  assert.equal(paused.ok, true, paused.text);
  assert.match(paused.text, /paused/);

  const unsaved = await checkOf(configPath, "desktop", { dial: neverDial });
  assert.equal(unsaved.ok, false, unsaved.text);

  const off = await checkOf(configured({ desktop: DESKTOP }, false), "desktop", { dial: neverDial });
  assert.equal(off.ok, true, off.text);
  assert.match(off.text, /Turn on/);

  writeFileSync(configPath, "{");
  const invalid = await checkOf(configPath, "server", { dial: neverDial });
  assert.equal(invalid.ok, false);
  assert.match(invalid.text, /not valid JSON/);
});

test("Check warns when neither side may start", async () => {
  const configPath = configured({ desktop: { ...DESKTOP, policy: "reply-only" } });
  const result = await checkOf(configPath, "desktop", { dial: says(hello({ policy: "reply-only" })) });
  assert.equal(result.ok, false);
  assert.match(result.text, /nobody can start/);
});

test("a failed Check says which remote path may mend it", async () => {
  const configPath = configured({ desktop: DESKTOP });
  const result = await checkOf(configPath, "desktop", { dial: dies("bash: line 1: node: command not found\n", 127) });
  assert.equal(result.ok, false);
  assert.equal(result.pathIssue, "node");
  assert.match(result.text, /desktop: FAILED: /);
});

test("a far end that answers does not make up for a helper that cannot run here", async () => {
  const configPath = configured({ desktop: DESKTOP });
  for (const inspect of [
    async () => ({ ok: false, text: "not running: this omp speaks room version 4, not 3" }),
    async () => {
      throw new Error("room version 4");
    },
  ]) {
    const result = await checkOf(configPath, "desktop", { inspect, dial: says(hello()) });
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /room version 4/);
    assert.match(result.text, /desktop: ok /);
  }
});

test("a handshake is told apart from the helper's connection, and a waiting helper is not reported as well", async () => {
  const configPath = configured({ desktop: DESKTOP });
  const run = () => checkOf(configPath, "desktop", { dial: says(hello()) });

  const idle = await run();
  assert.equal(idle.ok, true, idle.text);
  assert.match(idle.text, /desktop: ok [\s\S]*not up yet/);

  writeStatus(stateDir(configPath), "desktop", { state: "closed", detail: "this machine is not configured there" });
  const waiting = await run();
  assert.equal(waiting.ok, false);
  assert.match(waiting.text, /waits to retry after 'this machine is not configured there'; open desktop in \/federation and choose Reconnect/);

  writeStatus(stateDir(configPath), "desktop", { state: "connected", detail: "joined", sessions: 2, version: VERSION });
  const linked = await run();
  assert.equal(linked.ok, true, linked.text);
  assert.doesNotMatch(linked.text, /Reconnect|Restart helper/);

  writeStatus(stateDir(configPath), "desktop", { state: "connected", detail: "joined", sessions: 2, version: "0.0.1" });
  const outdated = await run();
  assert.equal(outdated.ok, false);
  assert.match(outdated.text, /running here is version 0\.0\.1[\s\S]*restart needed[\s\S]*Restart helper/);
  assert.match(outdated.text, /restart omp in this session/);
});

test("Check on the receiving side warns too when neither side may start", async () => {
  const configPath = configured({ server: { slot: 1, connect: false, policy: "reply-only" } });
  writeStatus(stateDir(configPath), "server", { state: "connected", detail: "joined", sessions: 1, theirPolicy: "reply-only" });
  const result = await checkOf(configPath, "server", { dial: neverDial, which: () => "/usr/bin/node" });
  assert.equal(result.ok, false);
  assert.match(result.text, /nobody can start/);
});

test("a dialler needs a Node here that runs the helper", async () => {
  const configPath = configured({ desktop: DESKTOP });
  const run = (version) => checkOf(configPath, "desktop", { dial: says(hello()), nodeVersion: async () => version });
  for (const version of ["v22.18.0", "v24.1.0"]) assert.equal((await run(version)).ok, true, version);
  for (const version of ["v22.17.1", "v20.19.0", undefined]) {
    const result = await run(version);
    assert.equal(result.ok, false, String(version));
    assert.match(result.text, /needs Node 22\.18/, String(version));
  }
});

test("the forced command is printed only when nothing in it needs quoting", () => {
  // Nothing is read or written here. A node path with spaces gives way to the bare name.
  const spaced = forcedCommand("laptop", "/srv/fed/federation.json", () => "C:\\Program Files\\nodejs\\node.exe");
  assert.match(spaced.line, /^restrict,command="node \S+\/bin\/far\.mjs --peer laptop --config \S+federation\.json" ssh-ed25519 /);
  const hostile = forcedCommand("laptop", '/srv/a" b/federation.json', () => "/usr/bin/node");
  assert.equal(hostile.line, undefined);
  assert.match(hostile.reason, /by hand/);
});

test("ssh gets none of what a project's .env could add", () => {
  const env = { Path: "p", SSH_AUTH_SOCK: "s", OMP_DAEMON_DIR: "x", SSH_ASKPASS: "x", NODE_OPTIONS: "x" };
  assert.deepEqual(helperEnv(env), { Path: "p", SSH_AUTH_SOCK: "s" });
});
