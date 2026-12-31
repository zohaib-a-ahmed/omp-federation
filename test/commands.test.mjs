import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commands } from "../src/commands.mjs";
import { loadConfig, roomDir, stateDir } from "../src/config.mjs";
import { VERSION } from "../src/lifecycle.mjs";
import { writeStatus } from "../src/status.mjs";
import { tempDir } from "./helpers.mjs";

const add = ["Add machine", "This machine", "laptop", "Peer name", "server", "They may", "Save"];
const initial = { version: 1, enabled: true, self: "laptop", peers: { server: { slot: 5, policy: "trusted", connect: false } } };
const dialler = { ...initial, peers: { server: { slot: 5, policy: "trusted", connect: true, ssh: "server" } } };

// A dialling peer with what its helper last wrote, and the request to reconnect as that helper would find it.
function dialling(status) {
  const r = rig(dialler);
  const dir = stateDir(r.configPath);
  const request = join(dir, "server.redial.json");
  const write = value => writeStatus(dir, "server", { role: "near", version: VERSION, sessions: 0, ...value });
  if (status) write(status);
  let waits = 0;
  /** `answer` runs at each wait of the dashboard. */
  const helper = (answer = () => {}) => {
    r.ops.wait = async () => {
      waits++;
      answer();
    };
  };
  const take = state => () => {
    if (!existsSync(request)) return;
    rmSync(request);
    write(state);
  };
  return { ...r, request, helper, take, waits: () => waits };
}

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
        const keys = labels.map(label => label.split("  ·  ")[0]);
        views.push({ title, rows, focus: keys[options?.initialIndex ?? 0] });
        const selected = next("select", title, rows);
        if (selected != null) assert.equal(keys.filter(key => key === selected).length, 1, `${selected} in ${labels}`);
        return labels[keys.indexOf(selected)];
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

test("the first draft needs two distinct names and accepts sharing changes before either name", async () => {
  const r = rig();
  await r.run(["Add machine", "Activity", "Save", "Peer name", "desktop", "Save", "This machine", "desktop", "laptop", "Save", true]);
  const saved = r.config();
  assert.equal(saved.self, "laptop");
  assert.equal(saved.peers.desktop.policy, "reply-only");
  assert.deepEqual(saved.peers.desktop.share, ["status"]);
  assert.deepEqual(r.notes.slice(0, 3).map(note => note.type), ["warning", "warning", "error"]);
});

test("a first pair saves locally and explains the other end, with focus restored", async () => {
  const r = rig();
  await r.run([...add, true]);
  assert.deepEqual(r.config().peers.server.share, []);
  assert.equal(r.config().self, "laptop");
  assert.equal(r.config().peers.server.connect, false);
  assert.match(r.notes.at(-1).text, /server.*laptop.*I connect to them/);
  assert.equal(r.views.at(-1).focus, "server");
  assert.match(r.views.at(-1).title, /^Federation · laptop · on · snapshot \d\d:\d\d:\d\d$/);
  assert.deepEqual(r.calls, ["ensure"]); // saving stops no helper
});

test("a typing error on first use can be corrected without leaving setup", async () => {
  const r = rig();
  await r.run(["Add machine", "This machine", "", "Not a name", ...add.slice(2), true]);
  assert.equal(r.config().self, "laptop");
  assert.equal(r.config().peers.server.policy, "trusted");
});

test("a project-influenced daemon directory must be shown and approved, not silently selected", async () => {
  const r = rig();
  r.ops.sessionDir = join(tempDir(), "somewhere else");
  await r.run(["Add machine", (title, text) => {
    assert(text.includes(r.ops.sessionDir));
    assert.match(text, /project/i);
    return false;
  }]);
  assert(!existsSync(r.configPath));
  await r.run(["Add machine", true, ...add.slice(1), true]);
  assert.equal(r.config().daemonDir, r.ops.sessionDir);
});

test("refresh reads a new snapshot without a connection or a write", async () => {
  const r = rig(initial);
  const before = readFileSync(r.configPath, "utf8");
  await r.run([() => {
    writeStatus(stateDir(r.configPath), "server", { version: VERSION, state: "connected", sessions: 2, theirPolicy: "trusted" });
    return "Refresh";
  }]);
  const summaries = r.views.map(view => view.rows.find(row => row.label.startsWith("server  ·  ")).description);
  assert.match(summaries[0], /not connected/);
  assert.match(summaries[1], /connected.*2 sessions.*start messages/);
  assert.deepEqual(r.calls, []);
  assert.equal(readFileSync(r.configPath, "utf8"), before);
});

test("the local graph stays private; shared reports are read-only, refreshed and never override local links", async () => {
  const r = rig({ ...initial, peers: {
    server: { ...initial.peers.server, share: ["topology"] },
    studio: { slot: 1, policy: "reply-only", connect: true, ssh: "private-alias" },
  } });
  const dir = stateDir(r.configPath);
  const topology = [
    { name: "studio", connect: true, state: "retrying" },
    { name: "extra", connect: false, state: "paused" },
    { name: "laptop", connect: false, state: "connected" },
  ];
  const report = { state: "connected", role: "far", sessions: 2, theirPolicy: "trusted", topology, topologyAt: Date.now() };
  writeStatus(dir, "server", report);
  const before = readFileSync(r.configPath, "utf8");
  const rows = i => r.views[i].rows.map(row => row.label).join("\\n");
  await r.run(["Network", "Show shared", () => {
    writeStatus(dir, "server", { ...report, topologyAt: Date.now() - 60_000 });
    return "Refresh";
  }, "studio", undefined, "Overview"]);
  assert.match(rows(1), /server → laptop · connected/);
  assert.match(rows(1), /laptop → studio · disconnected/);
  assert.doesNotMatch(rows(1), /extra|private-alias|retrying/);
  assert.match(rows(2), /server → studio · retrying · reported by server/);
  assert.match(rows(2), /extra → server · paused · reported by server/);
  assert.doesNotMatch(rows(2), /laptop → server/);
  assert.doesNotMatch(rows(3), /extra|retrying/);
  assert.match(r.views[4].title, /^Machine · studio/);
  assert.match(r.views[5].title, /^Network/);
  assert.match(r.views[6].title, /^Federation/);
  assert.deepEqual(r.calls, []);
  assert.equal(readFileSync(r.configPath, "utf8"), before);
});

test("reports from both endpoints agree on a single arrow or are marked disputed", async () => {
  const peer = { connect: false, policy: "trusted", share: ["topology"] };
  const r = rig({ ...initial, peers: { left: { ...peer, slot: 1 }, right: { ...peer, slot: 2 } } });
  const write = (name, other, connect) => writeStatus(stateDir(r.configPath), name, {
    state: "connected", role: "far", theirPolicy: "trusted", topologyAt: Date.now(),
    topology: [{ name: other, connect, state: "connected" }],
  });
  write("left", "right", true);
  write("right", "left", false);
  await r.run(["Network", "Show shared", () => { write("right", "left", true); return "Refresh"; }]);
  assert.equal(r.views[2].rows.filter(row => row.label.includes("left → right")).length, 1);
  assert.match(r.views[3].title, /1 disputed/);
  assert(!r.views[3].rows.some(row => /left → right|right → left/.test(row.label)));
});

test("a second dashboard cannot overwrite an intervening switch-off", async () => {
  const r = rig(initial);
  await r.run(["Add machine", "Peer name", "desktop", "Save", async () => {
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

test("reconnecting a connected machine asks first and never stops the helper", async () => {
  const r = dialling({ state: "connected", sessions: 1 });
  r.helper(r.take({ state: "connected", sessions: 1 }));
  await r.run(["server", "Reconnect", false]);
  assert(!existsSync(r.request));
  assert.deepEqual(r.calls, []);
  await r.run(["server", "Reconnect", (title, message) => {
    assert.equal(title, "Reconnect server?");
    assert.match(message, /Only this connection/);
    return true;
  }]);
  assert.deepEqual(r.calls, ["ensure"]);
  assert.equal(r.notes.at(-1).type, "info");
  assert.match(r.notes.at(-1).text, /^server: connected · 1 session ·/);
});

test("a helper that only takes the request is not reported as a connection", async () => {
  const stuck = dialling({ state: "closed", detail: "cannot reach server" });
  stuck.helper(stuck.take({ state: "connecting" }));
  await stuck.run(["server", "Reconnect"]);
  assert.equal(stuck.notes.at(-1).type, "warning");
  assert.match(stuck.notes.at(-1).text, /no result/);
  assert.equal(stuck.waits(), 49); // one until the request is taken, then 12 s of quarter seconds

  const refused = dialling({ state: "closed", detail: "cannot reach server" });
  refused.helper(refused.take({ state: "closed", detail: "switched off there" }));
  await refused.run(["server", "Reconnect"]);
  assert.equal(refused.notes.at(-1).type, "warning");
  assert.match(refused.notes.at(-1).text, /^server: not connected: switched off there/);
});

test("with no helper to take the request the wait ends and a restart is offered, not forced", async () => {
  const r = dialling();
  r.ops.inspect = async () => ({ ok: false, text: "not running: no node on PATH" });
  r.helper();
  await r.run(["server", "Reconnect", (title, message) => {
    assert.equal(title, "Restart helper?");
    assert(message.includes("no node on PATH"));
    return false;
  }, undefined, "Restart helper", true]);
  assert.equal(r.waits(), 32);
  assert.deepEqual(r.calls, ["ensure", "stop", "ensure"]);
  assert(!r.views[0].rows.some(row => row.label === "Restart helper"));
  assert(!r.views.at(-1).rows.some(row => row.label === "Restart helper"));
});

test("a different helper version can still reconnect one link; only a timeout offers a full restart", async () => {
  const r = dialling({ state: "connected", version: "9.0.0" });
  r.helper(r.take({ state: "connected", version: "9.0.0" }));
  await r.run(["server", "Reconnect", true, "Status", "Back"]);
  assert.deepEqual(r.calls, ["ensure"]);
  assert(!existsSync(r.request));
  assert(r.views.some(row => /restart omp in this session/.test(row.title)));

  const old = dialling({ state: "closed", version: "0.1.0-beta.2" });
  old.helper();
  await old.run(["server", "Reconnect", true]);
  assert.deepEqual(old.calls, ["ensure", "stop", "ensure"]);
  assert.match(old.notes.at(-1).text, /restart omp in this session/);
});

test("Status explains missing helpers on demand and points receivers at the dialler", async () => {
  const r = dialling();
  r.ops.inspect = async () => {
    r.calls.push("inspect");
    return { ok: false, text: "not running: no node on PATH" };
  };
  await r.run(["server", "Status", "Back"]);
  assert.match(r.views[0].rows[0].description, /see Status/);
  assert(r.views.some(view => view.title.includes("no node on PATH")));
  assert.deepEqual(r.calls, ["inspect"]);
  const incoming = rig(initial);
  await incoming.run(["server", "Status", "Back"]);
  assert(incoming.views.some(view => view.title.includes("On server, open /federation, choose laptop and select Check")));
  assert.deepEqual(incoming.calls, []);
});

test("a stale Status page stays navigable after a save in another session", async () => {
  const r = rig(initial);
  await r.run(["server", () => {
    writeFileSync(r.configPath, JSON.stringify({ ...initial, enabled: false }));
    return "Status";
  }, "Back", undefined, undefined]);
  assert(r.views.some(view => view.title.includes("Settings changed in another session")));
  assert.match(r.views.at(-1).title, /laptop · off/);
  assert.deepEqual(r.notes, []);
  assert.deepEqual(r.calls, []);
});

test("a switch-off elsewhere ends the wait to reconnect", async () => {
  const r = dialling({ state: "closed", detail: "cannot reach server" });
  r.helper(() => writeFileSync(r.configPath, JSON.stringify({ ...dialler, enabled: false })));
  await r.run(["server", "Reconnect"]);
  assert.equal(r.waits(), 1);
  assert.equal(r.notes.at(-1).type, "error");
  assert.match(r.notes.at(-1).text, /Configuration changed/);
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
