import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  dropLeftovers,
  lockAnswers,
  pendingRedial,
  readAnswers,
  readLast,
  readStatus,
  removeAnswers,
  removeStatus,
  requestRedial,
  takeRedial,
  writeAnswers,
  writeStatus,
} from "../src/status.mjs";
import { tempDir } from "./helpers.mjs";

const at = 1_800_000_000_000;
const folder = () => join(tempDir(), "federation.state");

test("before anything was written there is nothing, and nothing to remove", () => {
  const dir = folder();
  assert.equal(readStatus(dir, "server", at), undefined);
  assert.equal(readAnswers(dir, "server"), undefined);
  removeStatus(dir, "server");
  assert.equal(existsSync(dir), false);
});

test("a status is read until it is 45 s old", () => {
  const dir = folder();
  writeStatus(dir, "server", { at, state: "connected" });
  assert.deepEqual(readStatus(dir, "server", at), { pid: process.pid, at, state: "connected" });
  assert.equal(readStatus(dir, "server", at + 45_000).state, "connected");
  assert.equal(readStatus(dir, "server", at + 45_001), undefined);
  assert.equal(readStatus(dir, "server", at - 3600_000), undefined, "the clock was set back");

  const before = Date.now();
  writeStatus(dir, "server", { state: "connecting" });
  assert.ok(readStatus(dir, "server", before).at >= before);
});

test("a broken file counts as none", () => {
  const dir = folder();
  writeStatus(dir, "server", { at });
  for (const text of ["", "{", "null", "7", '"x"', "{}", '{"at":"soon"}']) {
    writeFileSync(join(dir, "server.status.json"), text);
    assert.equal(readStatus(dir, "server", at), undefined, JSON.stringify(text));
    removeStatus(dir, "server");
    assert.ok(existsSync(join(dir, "server.status.json")), "nobody's file stays");
  }
  writeFileSync(join(dir, "server.answers.json"), "{");
  assert.equal(readAnswers(dir, "server"), undefined);
});

test("a helper removes its own status and not its successor's", () => {
  const dir = folder();
  writeStatus(dir, "server", { pid: process.pid + 1, at });
  removeStatus(dir, "server");
  assert.equal(readStatus(dir, "server", at).pid, process.pid + 1);
  removeStatus(dir, "server", process.pid + 1);
  assert.equal(readStatus(dir, "server", at), undefined);
  writeStatus(dir, "server", { at });
  removeStatus(dir, "server");
  assert.deepEqual(readdirSync(dir), []);
});

test("of an ended link that was up, only when that was stays, and it reads as no status", () => {
  const dir = folder();
  writeStatus(dir, "server", { at, state: "closed", detail: "no answer", lastConnected: at - 1_000 });
  removeStatus(dir, "server");
  assert.equal(readStatus(dir, "server", Date.now()), undefined);
  assert.equal(readLast(dir, "server"), at - 1_000, "however old");
  const left = JSON.parse(readFileSync(join(dir, "server.status.json"), "utf8"));
  assert.deepEqual(Object.keys(left).sort(), ["at", "ended", "lastConnected", "pid"]);
});

test("a request to dial anew is taken once, and only while it is at most 30 s old", () => {
  const dir = folder();
  assert.equal(pendingRedial(dir, "server"), false);
  assert.equal(takeRedial(dir, "server", Date.now()), undefined);
  const before = Date.now();
  requestRedial(dir, "server");
  assert.equal(pendingRedial(dir, "server"), true);
  assert.ok(takeRedial(dir, "server", Date.now()) >= before);
  assert.equal(pendingRedial(dir, "server"), false);
  assert.equal(takeRedial(dir, "server", Date.now()), undefined);

  const file = join(dir, "server.redial.json");
  for (const [age, taken] of [[30_000, at - 30_000], [30_001, undefined], [-30_001, undefined]]) {
    writeFileSync(file, JSON.stringify({ at: at - age }));
    assert.equal(takeRedial(dir, "server", at), taken, `${age}`);
    assert.equal(pendingRedial(dir, "server"), false, `${age}`);
  }
  writeFileSync(file, "{");
  assert.equal(takeRedial(dir, "server", at), undefined);
  assert.deepEqual(readdirSync(dir), []);
});

test("status and requests of names that are not configured are removed, their answers are not", () => {
  const dir = folder();
  for (const name of ["server", "laptop"]) {
    writeStatus(dir, name, { at });
    requestRedial(dir, name);
  }
  writeAnswers(dir, "laptop", []);
  dropLeftovers(dir, { server: { connect: true } });
  assert.deepEqual(readdirSync(dir).sort(), ["laptop.answers.json", "server.redial.json", "server.status.json"]);
});

test("cleanup sweeps abandoned takes but not a live taker's file or another pending dial", () => {
  const dir = folder();
  requestRedial(dir, "server");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const taken = pid => join(dir, `server.redial.json.${pid}.taken`);
  for (const pid of [dead, process.pid]) writeFileSync(taken(pid), "{}");
  dropLeftovers(dir, { server: { connect: true } });
  assert(!existsSync(taken(dead)));
  assert(existsSync(taken(process.pid)));
  assert(pendingRedial(dir, "server"));
  dropLeftovers(dir, { server: { connect: false } });
  assert(!pendingRedial(dir, "server"));
});

test("answers are kept per peer, apart from the status, and replaced whole", () => {
  const dir = folder();
  writeStatus(dir, "server", { at });
  writeAnswers(dir, "server", { open: [1, 2] });
  writeAnswers(dir, "server", { open: [3] });
  writeAnswers(dir, "laptop", []);
  removeStatus(dir, "server");
  assert.deepEqual(readAnswers(dir, "server"), { open: [3] });
  assert.deepEqual(readAnswers(dir, "laptop"), []);
  assert.deepEqual(readdirSync(dir).sort(), ["laptop.answers.json", "server.answers.json"]);
});

/** A lock on the answers of "server" as the process `pid` holds or leaves it. */
function lockedBy(dir, pid) {
  const lock = join(dir, "server.answers.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, `${pid}.holder`), "");
  return lock;
}

test("a lock that a living process holds stops a change and stays", () => {
  const dir = folder();
  writeAnswers(dir, "server", { open: [1] });
  const lock = lockedBy(dir, process.pid);
  assert.throws(() => lockAnswers(dir, "server", () => assert.fail("ran")), { code: "ELOCKED" });
  assert.throws(() => removeAnswers(dir, "server"), { code: "ELOCKED" });
  assert.deepEqual(readAnswers(dir, "server"), { open: [1] });
  assert.deepEqual(readdirSync(lock), [`${process.pid}.holder`]);
  assert.deepEqual(readdirSync(dir).sort(), ["server.answers.json", "server.answers.lock"]);
});

test("what a process that ended left of its lock is cleared", () => {
  const dir = folder();
  lockedBy(dir, spawnSync(process.execPath, ["-e", ""]).pid);
  assert.equal(lockAnswers(dir, "server", () => "ran"), "ran");
  mkdirSync(join(dir, "server.answers.lock")); // ended between giving it up and removing the folder
  assert.equal(lockAnswers(dir, "server", () => "ran"), "ran");
  assert.deepEqual(readdirSync(dir), []);
});

test("the lock is given up when the change fails", () => {
  const dir = folder();
  assert.throws(() => lockAnswers(dir, "server", () => assert.fail("no room")), /no room/);
  assert.deepEqual(readdirSync(dir), []);
});

test("only a peer's name makes a file, so none lands outside the folder", () => {
  const dir = folder();
  for (const name of ["../up", "a/b", "a\\b", "con", "constructor", "", undefined]) {
    assert.throws(() => writeStatus(dir, name, {}), /Not a peer/, `${name}`);
    assert.throws(() => writeAnswers(dir, name, {}), /Not a peer/, `${name}`);
    assert.throws(() => readStatus(dir, name, at), /Not a peer/, `${name}`);
    assert.throws(() => removeStatus(dir, name), /Not a peer/, `${name}`);
    assert.throws(() => removeAnswers(dir, name), /Not a peer/, `${name}`);
    assert.throws(() => lockAnswers(dir, name, () => {}), /Not a peer/, `${name}`);
    assert.throws(() => requestRedial(dir, name), /Not a peer/, `${name}`);
    assert.equal(pendingRedial(dir, name), false, `${name}`);
    assert.equal(takeRedial(dir, name, at), undefined, `${name}`);
    assert.equal(readLast(dir, name), undefined, `${name}`);
  }
  assert.equal(existsSync(dir), false);
});
