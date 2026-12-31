// Isolated rooms of omp's real daemon, members that behave like sessions, and far ends started as ssh would
// start them, but as local Node processes. Everything lives below one new temp folder.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { commitConfig } from "../src/changes.mjs";
import { stateDir, writeJson } from "../src/config.mjs";
import { FIRST_STAND_IN } from "../src/ids.mjs";
import { control } from "../src/omp/room.mjs";
import { readStatus } from "../src/status.mjs";

const FAR = fileURLToPath(new URL("../bin/far.mjs", import.meta.url));
const PIPED = { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] };
/** The variables a child gets from here; its home and room are its own, and it gets no key or agent. */
const INHERITED = /^(PATH|SystemRoot|SystemDrive|ComSpec|PATHEXT|USER|USERNAME|WINDIR|ProgramFiles|ProgramData|LANG)$/i;

export const running = (child) => child.exitCode === null && child.signalCode === null;

/** Waits for `test` to give something; what follows depends on it, so it throws when that never comes. */
export async function until(what, test, ms = 15_000) {
  for (const end = Date.now() + ms; ; await delay(50)) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`never: ${what}`);
  }
}

/** Whether `child` has exited, waiting at most `ms` for it. */
export function exited(child, ms) {
  if (!running(child)) return Promise.resolve(true);
  return new Promise((done) => {
    const settle = (value) => {
      clearTimeout(timer);
      child.off("exit", gone);
      done(value);
    };
    const gone = () => settle(true);
    const timer = setTimeout(() => settle(false), ms);
    child.once("exit", gone);
  });
}

async function stopChild(child) {
  if (!running(child) || child.pid === undefined) return;
  child.kill("SIGTERM");
  if (await exited(child, 5_000)) return;
  child.kill("SIGKILL");
  await exited(child, 2_000);
}

export function laboratory() {
  const root = mkdtempSync(join(tmpdir(), "omp-fed-rooms-"));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => INHERITED.test(name)));
  const children = new Set();
  const anchors = [];
  const members = new Set();
  const wires = []; // every far end that a near end dialled, with the bytes of both directions

  const track = (child) => {
    children.add(child);
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    return child;
  };
  const killNow = () => {
    for (const child of children) if (running(child)) child.kill("SIGKILL");
  };
  process.on("exit", killNow); // nothing of a run survives it, whatever ends it

  /** A daemon with its own home, room and config folder. An open connection keeps it up between the steps. */
  async function room(name) {
    const home = join(root, name, "home");
    const dir = join(root, name, "daemon");
    const agentDir = join(home, ".omp", "agent");
    const tmp = join(root, name, "tmp");
    for (const folder of [agentDir, dir, tmp]) mkdirSync(folder, { recursive: true });
    const env = {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      TEMP: tmp,
      TMP: tmp,
      TMPDIR: tmp,
      APPDATA: join(home, "Roaming"),
      LOCALAPPDATA: join(home, "Local"),
      PI_CODING_AGENT_DIR: agentDir,
      OMP_DAEMON_DIR: dir,
      OMP_DAEMON_IDLE_GRACE_MS: "4000",
    };
    const child = track(spawn("omp", ["__omp_worker_daemon"], { cwd: home, env, stdio: "ignore", windowsHide: true }));
    let failed;
    child.on("error", (error) => {
      failed = error;
    });
    const anchor = await until(`a daemon for ${name}`, () => {
      if (failed) throw failed;
      return control(dir, 1).catch(() => undefined);
    }, 30_000);
    anchors.push(anchor);
    return { name, home, dir, env, child, anchor, configPath: join(agentDir, "federation.json") };
  }

  const configOf = (there, peers, enabled) => ({ version: 1, enabled, self: there.name, daemonDir: there.dir, peers });

  /** Writes a config for `there`, by default the one its helpers read. Refuses a room outside this run. */
  function writeConfig(there, peers, { enabled = true, file = there.configPath } = {}) {
    assert.ok(there.dir.startsWith(root + sep) && file.startsWith(root + sep), "a config of this run only");
    writeJson(file, configOf(there, peers, enabled));
    return file;
  }

  /** Saves over the config of `there` as the dashboard does, which takes permissions away with it. */
  function saveConfig(there, peers) {
    assert.ok(there.dir.startsWith(root + sep), "a config of this run only");
    commitConfig(there.configPath, readFileSync(there.configPath, "utf8"), configOf(there, peers, true));
  }

  /** A member of the room that behaves like an omp session: it answers every delivery with "injected". */
  async function session(there, pid, title) {
    const c = await control(there.dir, pid);
    const { unit } = await c.ask({ op: "open", kind: "agents", scope: { kind: "global" }, key: "room", label: "agent mesh" });
    const receipts = new Map();
    let peers = new Map();
    let ids = 0;
    let current = `secret-id-${there.name}-${pid}`;
    const say = (value) => c.socket.write(JSON.stringify(value) + "\n");
    const publish = () => say({
      t: "state",
      state: {
        project: `/work/${there.name}/${pid}`,
        sessionFile: `/secret/${there.name}/${pid}.jsonl`,
        sessionId: current,
        cwd: `/work/${there.name}/${pid}`,
        status: "idle",
        lastActivity: Date.now(),
        agents: [],
        title,
      },
    });
    const member = {
      pid,
      got: [], // messages delivered to it
      hold: false, // when set, a delivery is left without a receipt
      others: () => [...peers.values()].filter((p) => p.pid >= FIRST_STAND_IN),
      stand: (id) => peers.get(id),
      /** Numbers of the stand-ins it sees, sorted, as one text. */
      sees: () => member.others().map((p) => p.pid).sort((a, b) => a - b).join(),
      /** Writes and waits for what omp says came of it. */
      write: async (toPid, body, more) => {
        const id = `${there.name}-${pid}-${++ids}`;
        say({ t: "send", id, toPid, to: "Main", from: "Main", body, ...more });
        return until(`a receipt for ${there.name} ${pid} writing ${toPid}`, () => receipts.get(id), 20_000);
      },
      /** As `/new`: the same process with another session. */
      renew: () => {
        current += "-new";
        publish();
      },
      leave: () => {
        members.delete(member);
        c.close();
      },
    };
    await c.ask({ op: "attach", unit: unit.id }, (line) => {
      if (line.t === "roster") peers = new Map(line.peers.map((p) => [p.pid, p]));
      else if (line.t === "peer") peers.set(line.peer.pid, line.peer);
      else if (line.t === "receipt") receipts.set(line.id, line.receipt);
      else if (line.t === "deliver") {
        member.got.push(line);
        if (!member.hold) say({ t: "receipt", id: line.id, receipt: { to: line.to, outcome: "injected" } });
      }
    });
    publish();
    members.add(member);
    return member;
  }

  /** The far end of `there` for the peer `peer`, as ssh would start it. */
  const far = (there, peer, configPath = there.configPath) =>
    track(spawn(process.execPath, [FAR, "--peer", peer, "--config", configPath], { ...PIPED, cwd: there.home, env: there.env }));

  /** What a near end dials with; `hosts` maps the `ssh` of a peer to the room that answers there. */
  const dialer = (hosts) => (self, peer) => {
    const there = hosts[peer.ssh];
    const child = far(there, self);
    const wire = { from: self, to: there.name, child, sent: "", received: "" };
    // To a near end the child is ssh: ending it ends the far end's input, and the far end leaves by itself.
    const kill = child.kill.bind(child);
    child.kill = (signal) => (signal ? kill(signal) : (child.stdin.end(), true));
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => {
      wire.sent += chunk;
      return write(chunk, ...rest);
    };
    child.stdout.on("data", (chunk) => {
      wire.received += chunk;
    });
    wires.push(wire);
    return child;
  };

  /** The status that a helper of `there` left about `peer`, or undefined. */
  const status = (there, peer, configPath = there.configPath) => readStatus(stateDir(configPath), peer, Date.now());

  /** Everything that was started is gone and the folder with it. Every step is bounded. */
  async function close() {
    for (const member of members) member.leave();
    for (const anchor of anchors) anchor.close();
    await Promise.all([...children].map(stopChild));
    process.off("exit", killNow);
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }

  return { root, room, writeConfig, saveConfig, session, far, dialer, status, wires, track, killNow, close };
}
