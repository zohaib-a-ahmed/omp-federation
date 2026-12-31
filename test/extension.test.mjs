// extensions/federation.mjs with a fake omp and a fake daemon: when the helper is started, with what, and what
// `ops` does for /federation. The connection to the daemon is handed in, so nothing here reaches a real one.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { register } from "../extensions/federation.mjs";
import { tempDir } from "./helpers.mjs";

// A home of its own, so that neither the default config nor the default daemon folder is the real one.
process.env.HOME = process.env.USERPROFILE = tempDir("fed-home-");

const NEAR = fileURLToPath(new URL("../bin/near.mjs", import.meta.url));
const UNIT = { kind: "proc", scope: { kind: "global" }, key: "omp-federation" };
const HOME_ROOM = path.join(os.homedir(), ".omp", "run", "daemon");
const running = async () => ({ unit: { state: "running" }, text: "server connected\n" });

const settle = () => new Promise((done) => setImmediate(done));

const peer = (more) => ({ slot: 1, policy: "trusted", connect: true, ssh: "server", ...more });
const settings = (more) => ({ version: 1, enabled: true, self: "laptop", peers: { server: peer() }, ...more });
const acceptOnly = () => settings({ peers: { desktop: { slot: 1, policy: "trusted", connect: false } } });

/**
 * The extension as one session sees it, its `session_start` already run. `config` null means no file yet;
 * `answer(op)` is what the daemon says; `delayMs` is how long connecting takes.
 */
function rig({ config = settings(), configPath, kind = "main", mode = "tui", agents = 3, answer = running, refused = false, delayMs, env = {}, platform, which = () => "/bin/node" } = {}) {
  const file = configPath ?? path.join(tempDir("fed-ext-"), "federation.json");
  const write = (value) => writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  if (config !== null) write(config);
  const asked = []; // requests to the daemon
  const rooms = []; // the daemon folder of every connection
  const timers = []; // [which timer, its function, ms]
  const handlers = {};
  const registered = {};
  let ops;
  let opened = 0;
  let closed = 0;

  const connect = async (dir) => {
    rooms.push(dir);
    if (delayMs) await new Promise((done) => setTimeout(done, delayMs));
    if (refused) throw new Error("no daemon");
    opened++;
    let drop;
    const gone = new Promise((_resolve, reject) => {
      drop = reject;
    });
    gone.catch(() => {});
    return {
      welcome: { caps: { agents } },
      ask(op) {
        asked.push(op);
        return Promise.race([answer(op), gone]);
      },
      close() {
        closed++;
        drop(new Error("closed"));
      },
    };
  };
  const pi = {
    on: (event, handler) => {
      handlers[event] = handler;
    },
    registerCommand: (name, command) => {
      registered[name] = command;
    },
  };
  register(pi, {
    ...(configPath ? {} : { configPath: file }),
    env,
    platform,
    connect,
    which,
    commands: async (_args, _ctx, given) => {
      ops = given;
    },
  });
  handlers.session_start({}, {
    agent: { kind },
    mode,
    setTimeout: (run, ms) => timers.push(["once", run, ms]),
    setInterval: (run, ms) => timers.push(["every", run, ms]),
  });
  registered.federation.handler("", {});

  return {
    ops,
    file,
    write,
    asked,
    rooms,
    prepare: (systemPrompt, reason = "prompt") =>
      handlers.before_agent_start({ reason, systemPrompt }, { agent: { kind }, mode })?.systemPrompt ?? systemPrompt,
    askedOps: () => asked.map((op) => op.op),
    timers: () => timers.map(([which, , ms]) => [which, ms]),
    connections: () => ({ opened, closed }),
    /** A timer as omp would run it: by default the first, which is the one after 3 s. */
    async fire(index = 0) {
      timers[index][1]();
      await settle();
    },
  };
}

test("only a main session in tui or rpc looks for the helper, after 3 s and every minute", () => {
  for (const none of [{ kind: "sub" }, { mode: "print" }, { mode: "json" }]) {
    assert.deepEqual(rig(none).timers(), [], JSON.stringify(none));
  }
  for (const some of [{}, { mode: "rpc" }]) {
    assert.deepEqual(rig(some).timers(), [["once", 3_000], ["every", 60_000]], JSON.stringify(some));
  }
});

test("peer guidance follows local policy without disclosing peers or starting a connection", () => {
  const base = Object.freeze(["host policy", "earlier extension"]);
  const r = rig({ config: null, mode: "rpc" });
  for (const inactive of [null, "{", settings({ enabled: false }), settings({ peers: {} }),
    settings({ peers: { server: peer({ policy: "disabled" }) } }), settings({ daemonDir: tempDir() })]) {
    if (inactive !== null) r.write(inactive);
    assert.equal(r.prepare(base), base);
  }

  r.write(settings({ peers: { "private-host": peer({ ssh: "private-alias", policy: "reply-only" }) } }));
  const guided = r.prepare(base);
  assert.deepEqual(guided.slice(0, -1), base);
  assert.match(guided.at(-1), /agent:\/\/peers\?all.*write agent:\/\/<number>.*SSH/);
  assert.doesNotMatch(guided.at(-1), /private-host|private-alias/);
  assert.deepEqual(r.prepare(guided), guided);
  assert.deepEqual(rig({ config: acceptOnly() }).prepare(base), guided);
  r.write(settings({ enabled: false }));
  assert.equal(r.prepare(base), base);
  assert.deepEqual(r.rooms, []);
});

test("peer guidance stays out of subagents, noninteractive sessions and revivals", () => {
  const base = ["original"];
  for (const options of [{ kind: "sub" }, { mode: "print" }, { mode: "json" }]) {
    assert.equal(rig(options).prepare(base), base);
  }
  assert.equal(rig().prepare(base, "revive"), base);
});

test("a session that starts before the first config contacts nothing, then picks the config up by its minute check", async () => {
  const r = rig({ config: null });
  assert.deepEqual(r.timers(), [["once", 3_000], ["every", 60_000]]);
  await r.fire(1);
  await r.ops.ensure();
  r.write(settings({ peers: {} }));
  await r.fire(1);
  assert.deepEqual(r.rooms, []);

  r.write(settings()); // written by another session: no command runs in this one
  await r.fire(1);
  assert.deepEqual(r.askedOps(), ["open"]);
});

test("sessionDir is this session's daemon folder, absolute, also without a config", () => {
  const other = tempDir("fed-room-");
  for (const [env, expected] of [
    [{}, HOME_ROOM],
    [{ OMP_DAEMON_DIR: other }, other],
    [{ OMP_DAEMON_DIR: "relative" }, path.resolve("relative")],
    [{ PI_CONFIG_DIR: ".elsewhere" }, path.join(os.homedir(), ".elsewhere", "run", "daemon")],
  ]) {
    assert.equal(rig({ config: null, env }).ops.sessionDir, expected, JSON.stringify(env));
  }
});

test("one open request, and only the listed variables go with it: nothing a project's .env could add", async () => {
  const passed = {
    Path: "/bin",
    home: "/home/developer",
    UserProfile: "C:\\profile",
    SystemRoot: "C:\\Windows",
    ProgramData: "C:\\ProgramData",
    temp: "/t",
    Tmp: "/t",
    TMPDIR: "/t",
    SSH_AUTH_SOCK: "/agent.sock",
  };
  const kept = {
    OMP_DAEMON_DIR: HOME_ROOM,
    PI_CODING_AGENT_DIR: "/agent",
    ANTHROPIC_API_KEY: "key",
    NODE_OPTIONS: "--require evil",
    OMP_FEDERATION_HELPER: "evil",
  };
  const r = rig({ env: { ...passed, ...kept } });
  await r.fire();

  assert.deepEqual(r.asked, [{
    op: "open",
    ...UNIT,
    label: "omp-federation",
    lease: false,
    awaitReady: false,
    proc: {
      application: "/bin/node",
      args: [NEAR, "--config", r.file, "--expected-room", HOME_ROOM],
      cwd: os.homedir(),
      pty: false,
      env: passed,
    },
    policy: { hold: "persist", restart: "no" },
  }]);
  assert.deepEqual(r.connections(), { opened: 1, closed: 1 });
});

test("no open when switched off, with nothing to dial, for another room version, or without node", async () => {
  const none = [
    { config: settings({ enabled: false }) },
    { config: acceptOnly() },
    { config: settings({ peers: { server: peer({ policy: "disabled" }) } }) },
    { agents: 4 },
    { which: () => null },
  ];
  for (const options of none) {
    const r = rig(options);
    await r.fire();
    assert.deepEqual(r.asked, [], JSON.stringify(options));
    assert.equal(r.connections().closed, r.connections().opened);
  }
});

test("every call goes by the config as it is then; an invalid one starts nothing and says why", async () => {
  const r = rig();
  await r.ops.ensure();
  r.write(settings({ enabled: false }));
  await r.ops.ensure();
  assert.deepEqual(await r.ops.inspect(), { ok: true, text: "off on this machine" });
  assert.deepEqual(r.askedOps(), ["open"]);

  r.write("{");
  await assert.rejects(r.ops.ensure(), /not valid JSON/);
  await r.fire(); // a rejection that nothing catches would fail this test
  const invalid = await r.ops.inspect();
  assert.equal(invalid.ok, false);
  assert.match(invalid.text, /^off: .*not valid JSON/);
  assert.deepEqual(r.askedOps(), ["open"]);

  r.write(settings());
  await r.ops.ensure();
  assert.deepEqual(r.askedOps(), ["open", "open"]);
});

test("one config for the user: a session with another agent folder obeys it too", async () => {
  const configPath = path.join(os.homedir(), ".omp", "agent", "federation.json");
  mkdirSync(path.dirname(configPath), { recursive: true });
  const [one, two] = ["one", "two"].map((name) => rig({ configPath, env: { PI_CODING_AGENT_DIR: tempDir(`fed-${name}-`) } }));
  assert.equal(one.ops.configPath, configPath);
  two.write(settings({ enabled: false }));
  await one.ops.ensure();
  assert.deepEqual(one.asked, []);
});

test("a session whose daemon folder is not the config's room starts no helper, and inspect says so", async () => {
  const other = tempDir("fed-room-");
  const state = tempDir("fed-state-");
  mkdirSync(path.join(state, "omp"));
  const elsewhere = [
    { env: { OMP_DAEMON_DIR: other } },
    { env: { PI_CONFIG_DIR: ".elsewhere" } },
    { env: { XDG_STATE_HOME: state }, platform: "linux" },
    { config: settings({ daemonDir: other }) },
  ];
  for (const options of elsewhere) {
    const r = rig(options);
    await r.ops.ensure();
    const { ok, text } = await r.ops.inspect();
    assert.equal(ok, false, JSON.stringify(options));
    assert.match(text, /^not running: this session's daemon folder is /, JSON.stringify(options));
    assert.deepEqual(r.rooms, []);
  }

  // The same folder by either way is the same room, and it is the config's one that is connected to.
  for (const options of [
    { env: { OMP_DAEMON_DIR: other }, config: settings({ daemonDir: other }) },
    { env: { XDG_STATE_HOME: state }, platform: "linux", config: settings({ daemonDir: path.join(state, "omp", "run", "daemon") }) },
    { env: { XDG_STATE_HOME: tempDir("fed-state-") }, platform: "linux" }, // no `omp` in it: not used by omp
  ]) {
    const r = rig(options);
    await r.ops.ensure();
    assert.deepEqual(r.askedOps(), ["open"], JSON.stringify(options));
  }
});

test("a daemon that cannot be reached is no error for the timers, and a failed open still closes the connection", async () => {
  const unreachable = rig({ refused: true });
  await unreachable.fire(); // a rejection that nothing catches would fail this test
  assert.deepEqual(unreachable.asked, []);

  const failing = rig({
    answer: async () => {
      throw new Error("no such thing");
    },
  });
  await failing.fire();
  assert.equal(failing.asked.length, 1);
  assert.deepEqual(failing.connections(), { opened: 1, closed: 1 });
});

test("a daemon that never answers is let go 10 s after connecting began", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const r = rig({ delayMs: 4_000, answer: () => new Promise(() => {}) });
  await r.fire();
  t.mock.timers.tick(4_000);
  await settle();
  t.mock.timers.tick(5_999);
  assert.deepEqual(r.connections(), { opened: 1, closed: 0 });
  t.mock.timers.tick(1);
  assert.deepEqual(r.connections(), { opened: 1, closed: 1 });
  await settle();
});

test("stop stops only the helper's unit, in the config's room, and never fails", async () => {
  const room = tempDir("fed-room-");
  const r = rig({ config: settings({ enabled: false, daemonDir: room }) });
  await r.ops.stop();
  assert.deepEqual(r.asked, [{ op: "stop", unit: UNIT, timeoutMs: 3_000 }]);
  assert.deepEqual(r.rooms, [room]);

  r.write("{");
  await r.ops.stop();
  assert.deepEqual(r.rooms, [room, HOME_ROOM]);
  assert.deepEqual(r.connections(), { opened: 2, closed: 2 });

  // Neither a malformed file nor an unapproved project directory may redirect a stop.
  const named = tempDir("fed-room-");
  const own = tempDir("fed-room-");
  const broken = rig({ config: { version: 1, enabled: "no", daemonDir: named }, env: { OMP_DAEMON_DIR: own } });
  await broken.ops.stop();
  assert.deepEqual(broken.rooms, [HOME_ROOM]);
  assert.deepEqual(broken.askedOps(), ["stop"]);

  await rig({ refused: true }).ops.stop();
  const noUnit = rig({
    answer: async () => {
      throw new Error("no such unit");
    },
  });
  await noUnit.ops.stop();
  assert.deepEqual(noUnit.connections(), { opened: 1, closed: 1 });
});

test("inspect says what the helper last logged, or why nothing runs, and starts nothing", async () => {
  const r = rig();
  assert.deepEqual(await r.ops.inspect(), { ok: true, text: "running: server connected" });
  assert.deepEqual(r.askedOps(), ["logs"]);

  // Right after it is started the helper has logged nothing yet.
  const fresh = rig({ answer: async () => ({ unit: { state: "running" }, text: "" }) });
  assert.deepEqual(await fresh.ops.inspect(), { ok: true, text: "running: just started, nothing connected yet" });

  // A helper that is gone is not well, whatever it logged last.
  for (const state of ["exited", "failed"]) {
    const gone = rig({ answer: async () => ({ unit: { state }, text: "off: the config changed\n" }) });
    assert.deepEqual(await gone.ops.inspect(), { ok: false, text: `${state}: off: the config changed` });
  }

  assert.deepEqual(await rig({ config: null }).ops.inspect(), { ok: true, text: "off: nothing is set up" });
  assert.deepEqual(await rig({ which: () => null }).ops.inspect(), { ok: false, text: "not running: no node on PATH" });
  assert.deepEqual(await rig({ refused: true }).ops.inspect(), { ok: false, text: "not running (no daemon)" });

  // Another room version: what an older helper logged is not shown.
  const newer = rig({ agents: 4 });
  assert.deepEqual(await newer.ops.inspect(), { ok: false, text: "not running: this omp speaks room version 4, not 3" });
  assert.deepEqual(newer.asked, []);

  // A machine that only accepts needs no node here, has no unit to ask about, but does need the right room version.
  const accepting = rig({ config: acceptOnly(), which: () => null });
  assert.deepEqual(await accepting.ops.inspect(), { ok: true, text: "on: nothing to dial from here, so no helper runs" });
  assert.deepEqual(accepting.asked, []);
  const mismatch = await rig({ config: acceptOnly(), agents: 4 }).ops.inspect();
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.text, /room version 4/);
});
