// Who may save the reply permissions of a peer when more than one helper holds them.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { answersFor, revokeAnswers } from "../src/lifecycle.mjs";
import { readAnswers } from "../src/status.mjs";
import { tempDir } from "./helpers.mjs";

const PEER = { policy: "reply-only", ssh: "server", replies: { hours: 24, perRequest: 10, perHour: 3 } };
const asker = { pid: 100, key: "a".repeat(16) };
const answerer = { pid: 11, key: "b".repeat(16) };

const folder = () => join(tempDir(), "federation.state");
const claim = (dir, peer = PEER, name = "server") => answersFor(dir, name, "desktop", peer);
const revoke = (dir, peers) => revokeAnswers({ self: "desktop", peers }, dir);
const ask = (answers) => answers.asked(asker, "Main", answerer, Date.now());
const take = (answers) => answers.take(asker, "Main", answerer, Date.now(), false);
const isOpen = (answers) => answers.isOpen(asker, "Main", answerer, Date.now());

test("of two that claim before anything was written, only the later one can save", () => {
  const dir = folder();
  const first = claim(dir);
  const second = claim(dir);
  ask(second);
  assert.throws(() => ask(first), /taken over/);
  assert.equal(isOpen(claim(dir)), true);
});

test("an older one cannot undo what a newer one counted", () => {
  const dir = folder();
  const first = claim(dir);
  ask(first);
  assert.equal(take(first), undefined);
  const second = claim(dir);
  assert.equal(take(second), undefined);

  assert.throws(() => take(first), /taken over/);
  assert.throws(() => ask(first), /taken over/);
  const replaced = new Map([[answerer.pid, { key: "c".repeat(16) }]]);
  assert.throws(() => first.askers(new Map(), replaced, Date.now()), /taken over/);

  assert.equal(take(second), undefined);
  assert.match(take(claim(dir)), /this hour/);
});

test("permissions that were taken away do not come back", () => {
  const dir = folder();
  const old = claim(dir);
  ask(old);
  revoke(dir, {});
  assert.throws(() => take(old), /removed/);
  assert.throws(() => ask(old), /removed/);
  assert.equal(readAnswers(dir, "server"), undefined);
  assert.equal(isOpen(claim(dir)), false);
});

test("state that cannot be read is neither taken for another pairing's nor written over", () => {
  const dir = folder();
  ask(claim(dir));
  const file = join(dir, "server.answers.json");
  writeFileSync(file, "{");
  revoke(dir, { server: PEER });
  const answers = claim(dir);
  assert.equal(isOpen(answers), false);
  assert.throws(() => ask(answers));
  assert.equal(readFileSync(file, "utf8"), "{");
  revoke(dir, {});
  assert.equal(existsSync(file), false);
});

test("a held lock fails a claim and a revocation of that peer only", () => {
  const dir = folder();
  ask(claim(dir));
  ask(claim(dir, PEER, "laptop"));
  const lock = join(dir, "server.answers.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `${process.pid}.holder`), "");
  const blocked = claim(dir);
  revoke(dir, {});
  assert.equal(readAnswers(dir, "laptop"), undefined);
  assert.notEqual(readAnswers(dir, "server"), undefined);

  rmSync(lock, { recursive: true });
  assert.throws(() => ask(blocked), /taken over/);
  assert.equal(isOpen(claim(dir)), true);
});
