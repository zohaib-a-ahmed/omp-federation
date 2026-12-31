// What a save does: it lands only on the text it was made from, and a helper that still runs keeps nothing
// that the save took away.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commitConfig } from "../src/changes.mjs";
import { stateDir } from "../src/config.mjs";
import { answersFor, linkGuard, readConfig, revokeAnswers } from "../src/lifecycle.mjs";
import { readAnswers, readLast, requestRedial, writeStatus } from "../src/status.mjs";
import { tempDir } from "./helpers.mjs";

const asker = { pid: 100, key: "a".repeat(16) };
const answerer = { pid: 11, key: "b".repeat(16) };
const peer = (more) => ({ slot: 1, policy: "reply-only", connect: true, ssh: "server", replies: { perHour: 3 }, ...more });
const config = (peers = { server: peer() }, more) => ({ version: 1, enabled: true, self: "desktop", peers, ...more });

const ask = (answers) => answers.asked(asker, "Main", answerer, Date.now());
const take = (answers) => answers.take(asker, "Main", answerer, Date.now(), false);
const isOpen = (answers) => answers.isOpen(asker, "Main", answerer, Date.now());

function setup() {
  const file = join(tempDir(), "federation.json");
  const text = () => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
  const save = (next) => commitConfig(file, text(), next);
  /** What a helper that starts now holds for the peer. */
  const helper = (name = "server") => {
    const { config: now, current } = readConfig(file);
    return answersFor(stateDir(file), name, now.self, now.peers[name], current);
  };
  return { file, dir: stateDir(file), text, save, helper };
}

/** A configured `server` with an open question, answered twice of the three times this hour. */
function answeredTwice() {
  const made = setup();
  made.save(config());
  const holder = made.helper();
  ask(holder);
  assert.equal(take(holder), undefined);
  assert.equal(take(holder), undefined);
  return { ...made, holder };
}

test("a save made from a text that is no longer there changes nothing", () => {
  const { file, text, save } = setup();
  assert.throws(() => commitConfig(file, "{}", config()), /changed since/);
  assert.equal(existsSync(file), false);
  save(config());
  const seen = text();
  assert.throws(() => commitConfig(file, undefined, config({})), /changed since/);
  commitConfig(file, seen, config({ server: peer({ share: ["title"] }) }));
  const saved = text();
  assert.throws(() => commitConfig(file, seen, config({})), /changed since/);
  assert.throws(() => commitConfig(file, saved, config({ server: peer({ ssh: "-x" }) })), /\.ssh/);
  assert.equal(text(), saved);
});

test("a broken config is not replaced, even when the caller has its exact text", () => {
  const { file, text, save } = setup();
  writeFileSync(file, "{broken");
  assert.throws(() => save(config()), /not valid JSON/);
  assert.equal(text(), "{broken");
});

test("a save waits for no one who keeps a lock, and then changes nothing", () => {
  const { dir, text, save } = answeredTwice();
  const before = text();
  for (const name of ["config.lock", "server.answers.lock"]) {
    const lock = join(dir, name);
    mkdirSync(lock);
    writeFileSync(join(lock, `${process.pid}.holder`), "");
    assert.throws(() => save(config({})), { code: "ELOCKED" }, name);
    assert.equal(text(), before, name);
    assert.equal(readAnswers(dir, "server").open.length, 1, name);
    rmSync(lock, { recursive: true });
  }
});

test("a change of what is shared keeps the open questions", () => {
  const { save, helper } = answeredTwice();
  save(config({ server: peer({ share: ["title"], node: "/usr/bin/node" }) }));
  assert.equal(isOpen(helper()), true);
});

test("a change of trust ends the open questions and keeps the hour's count, however fast it is taken back", () => {
  const changes = [
    config({ server: peer({ policy: "disabled" }) }),
    config({ server: peer({ policy: "trusted" }) }),
    config({ server: peer({ ssh: "elsewhere" }) }),
    config({ server: peer({ connect: false }) }),
    config({ server: peer() }, { self: "laptop" }),
  ];
  for (const change of changes) {
    const { save, helper, holder, text } = answeredTwice();
    const first = text();
    save(change);
    save(config());
    assert.equal(text(), first);
    assert.throws(() => take(holder), /taken over/);
    assert.throws(() => ask(holder), /taken over/);
    const next = helper();
    assert.equal(isOpen(next), false);
    ask(next);
    assert.equal(take(next), undefined);
    assert.match(take(next), /this hour/);
  }
});

test("a helper that read the config before a save gives no permission after it, though none was given yet", () => {
  const { file, dir, save, helper } = setup();
  save(config());
  const { config: old, current } = readConfig(file);
  save(config({ server: peer({ policy: "disabled" }) }));
  const late = answersFor(dir, "server", old.self, old.peers.server, current);
  assert.throws(() => ask(late), /taken over/);
  save(config());
  assert.equal(current(), false, "the same text, written again");
  assert.throws(() => ask(late), /taken over/);
  assert.equal(isOpen(helper()), false);
});

test("a config snapshot stays invalid when an in-place edit restores its text and timestamp", () => {
  const { file, text, save } = setup();
  save(config());
  const original = text();
  const when = new Date(1_700_000_000_000);
  utimesSync(file, when, when);
  const snapshot = readConfig(file);
  writeFileSync(file, JSON.stringify(config({})));
  assert.equal(snapshot.current(), false);
  writeFileSync(file, original);
  utimesSync(file, when, when);
  assert.equal(snapshot.current(), false);
  assert.equal(readConfig(file).current(), true);
});

test("a rename takes the hour's count along; a removal takes everything", () => {
  const { dir, save, helper, holder } = answeredTwice();
  save(config({ box: peer() }));
  assert.equal(readAnswers(dir, "server"), undefined);
  assert.throws(() => take(holder), /taken over/);
  const renamed = helper("box");
  assert.equal(isOpen(renamed), false);
  ask(renamed);
  assert.equal(take(renamed), undefined);
  assert.match(take(renamed), /this hour/);

  save(config({}));
  assert.equal(readAnswers(dir, "box"), undefined);
  save(config({ box: peer() }));
  const added = helper("box");
  ask(added);
  for (let i = 0; i < 3; i++) assert.equal(take(added), undefined);
});

test("a removed peer's status and request to dial go with it, another's stay", () => {
  const { dir, save } = setup();
  const box = peer({ slot: 2 });
  save(config({ server: peer(), box }));
  for (const name of ["server", "box"]) {
    writeStatus(dir, name, { lastConnected: 1 });
    requestRedial(dir, name);
  }
  save(config({ box }));
  assert.deepEqual(readdirSync(dir).sort(), ["box.redial.json", "box.status.json"]);
  assert.equal(readLast(dir, "box"), 1);
});

test("a failed save cannot retire a trusted connection on a later unrelated edit", () => {
  const { file, save } = setup();
  const server = peer({ policy: "trusted" });
  save(config({}));
  save(config({ server }));
  const keep = linkGuard(file, "server", readConfig(file));
  // Deny creation of the replacement file without changing the original or its state directory.
  const blocked = `${file}.${process.pid}.tmp`;
  mkdirSync(blocked);
  assert.throws(() => save(config({})));
  rmSync(blocked, { recursive: true });
  save(config({ server, other: peer({ slot: 2 }) }));
  assert.equal(keep(), true);
});

test("a dial request cannot survive a change to receiver, a pause or switching off", () => {
  for (const change of [config({ server: peer({ connect: false }) }), config({ server: peer({ policy: "disabled" }) }),
    config(undefined, { enabled: false })]) {
    const { save, dir } = setup();
    save(config());
    requestRedial(dir, "server");
    save(change);
    assert(!existsSync(join(dir, "server.redial.json")));
  }
});

test("a pause written by hand ends the open questions once a helper sees it", () => {
  const { file, dir, helper } = answeredTwice();
  writeFileSync(file, JSON.stringify(config({ server: peer({ policy: "disabled" }) })));
  const paused = readConfig(file);
  revokeAnswers(paused.config, dir, paused.current);
  writeFileSync(file, JSON.stringify(config()));
  const next = helper();
  assert.equal(isOpen(next), false);
  ask(next);
  assert.equal(take(next), undefined);
  assert.match(take(next), /this hour/);
});
