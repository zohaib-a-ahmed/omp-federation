import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commands } from "../src/commands.mjs";
import { loadConfig, roomDir, stateDir } from "../src/config.mjs";
import { VERSION } from "../src/lifecycle.mjs";
import { writeStatus } from "../src/status.mjs";
import { tempDir } from "./helpers.mjs";

const add = ["Add machine", "laptop", "server", "They connect to me", "Start messages", "Save"];
const initial = { version: 1, enabled: true, self: "laptop", peers: { server: { slot: 5, policy: "trusted", connect: false } } };

// Every selection must be a real, unique option, including on hosts that only return a label.
function rig(config) {
  const configPath = join(tempDir(), "federation.json");
  if (config) writeFileSync(configPath, JSON.stringify(config));
  const notes = [], views = [], calls = [];
  const ops = {
    configPath, sessionDir: roomDir({}),
    ensure: async () => { calls.push("ensure"); },
    stop: async () => { calls.push("stop"); },
    inspect: async () => ({ ok: true, text: "ready" }),
    dial() { throw Error("unexpected SSH call"); },
    nodeVersion: async () => "v24.14.0",
  };
  async function run(steps = [], args = "", hasUI = true) {
    const remaining = steps.slice();
    const next = (method, ...params) => {
      const answer = remaining.shift();
      return typeof answer === "function" ? answer(...params) : answer;
    };
    const ui = {
      notify: (text, type) => notes.push({ text, type }),
      select(title, rows, options) {
        const labels = rows.map(row => row.label ?? row);
        views.push({ title, rows, focus: labels[options?.initialIndex ?? 0] });
        const selected = next("select", title, rows);
        if (selected != null) assert.equal(labels.filter(label => label === selected).length, 1, `${selected} in ${labels}`);
        return selected ?? undefined;
      },
      input: (...args) => next("input", ...args),
      confirm: (...args) => next("confirm", ...args),
    };
    await commands(args, { ui, hasUI }, ops);
    assert.deepEqual(remaining, [], `unused inputs; ${JSON.stringify(notes)}`);
  }
  return { configPath, views, notes, calls, ops, run, config: () => loadConfig(configPath)?.config };
}

test("opening, cancelling anywhere in setup and declining consent do not write or connect", async () => {
  for (let i = 0; i <= add.length; i++) {
    const r = rig();
    await r.run(add.slice(0, i));
    assert.equal(existsSync(r.configPath), false);
    assert.deepEqual(r.calls, []);
  }
  const r = rig();
  await r.run([...add, false]);
  assert(!existsSync(r.configPath));
  await r.run([], "", false);
  assert.deepEqual(r.calls, []);
});

test("a first pair saves locally and explains the other end, with focus restored", async () => {
  const r = rig();
  await r.run([...add, true]);
  assert.deepEqual(r.config().peers.server.share, []);
  assert.equal(r.config().self, "laptop");
  assert.equal(r.config().peers.server.connect, false);
  assert.match(r.notes.at(-1).text, /server.*laptop.*I connect to them/);
  assert.equal(r.views.at(-1).focus, "server");
  assert.match(r.views.at(-1).title, /Snapshot/);
});

test("a typing error on first use can be corrected without leaving setup", async () => {
  const r = rig();
  await r.run(["Add machine", "", "Not a name", ...add.slice(1), true]);
  assert.equal(r.config().self, "laptop");
  assert.equal(r.config().peers.server.policy, "trusted");
});

test("a project-influenced daemon directory must be shown and approved, not silently selected", async () => {
  const r = rig();
  r.ops.sessionDir = join(tempDir(), "somewhere else");
  await r.run(["Add machine", "laptop", (title, text) => {
    assert(text.includes(r.ops.sessionDir));
    assert.match(text, /project/i);
    return false;
  }]);
  assert(!existsSync(r.configPath));
  await r.run([...add.slice(0, 2), true, ...add.slice(2), true]);
  assert.equal(r.config().daemonDir, r.ops.sessionDir);
});

test("refresh reads a new snapshot without a connection or a write", async () => {
  const r = rig(initial);
  const before = readFileSync(r.configPath, "utf8");
  await r.run([() => {
    writeStatus(stateDir(r.configPath), "server", { version: VERSION, state: "connected", sessions: 2, theirPolicy: "trusted" });
    return "Refresh";
  }]);
  const summaries = r.views.map(view => view.rows.find(row => row.label === "server").description);
  assert.match(summaries[0], /not connected/);
  assert.match(summaries[1], /connected.*2 sessions.*start messages/);
  assert.deepEqual(r.calls, []);
  assert.equal(readFileSync(r.configPath, "utf8"), before);
});

test("a second dashboard cannot overwrite an intervening switch-off", async () => {
  const r = rig(initial);
  await r.run(["Add machine", "desktop", "They connect to me", "Only answer", "Save", async () => {
    await r.run([], "off");
    return true;
  }]);
  assert.equal(r.config().enabled, false);
  assert.deepEqual(Object.keys(r.config().peers), ["server"]);
  assert.equal(r.notes.at(-1).type, "error");
  assert.deepEqual(r.calls, ["stop"]);
});

test("only off bypasses the UI; turning back on requires approval", async () => {
  const r = rig(initial);
  for (const old of ["setup foo", "add new trusted", "remove server", "on", "reload", "doctor", "off now"]) {
    await r.run([], old);
    assert.equal(r.notes.at(-1).type, "warning");
  }
  assert.deepEqual(r.calls, []);
  await r.run([], "off", false);
  assert.equal(r.config().enabled, false);
  await r.run(["Turn on", false]);
  assert.equal(r.config().enabled, false);
  await r.run(["Turn on", true, "Turn off"]);
  assert.equal(r.config().enabled, false);
  assert.deepEqual(r.calls, ["stop", "stop", "ensure", "stop"]);
});

test("off still stops the helper on a broken config and reports when it could not persist", async () => {
  const r = rig();
  writeFileSync(r.configPath, "{");
  await r.run([], "off");
  assert.equal(r.notes.at(-1).type, "warning");
  assert.match(r.notes.at(-1).text, /could not be saved/);
  assert.deepEqual(r.calls, ["stop"]);
  assert.equal(readFileSync(r.configPath, "utf8"), "{");
  await r.run();
  assert.equal(r.notes.at(-1).type, "error");
});
