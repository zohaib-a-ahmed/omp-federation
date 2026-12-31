import { setTimeout as sleep } from "node:timers/promises";
import { endpoint } from "./omp/endpoint.mjs";
import { commitConfig } from "./changes.mjs";
import { loadConfig, roomDir, stateDir } from "./config.mjs";
import { settings } from "./settings.mjs";
import { network } from "./network.mjs";
import { advise, doctor, inspected } from "./doctor.mjs";
import { editMachine } from "./draft.mjs";
import { pairing, VERSION } from "./lifecycle.mjs";
import { pendingRedial, readAnswers, readStatus, requestRedial, snapshot } from "./status.mjs";
import { clock, describePeer } from "./view.mjs";

const ADD = "Add machine";
const NETWORK = "Network";
const ON = "Turn on";
const OFF = "Turn off";
const REFRESH = "Refresh";
const RESTART = "Restart helper";
const MAY = { trusted: "start messages", "reply-only": "only answer", disabled: "paused" };
const POLL_MS = 250;
const TAKE_POLLS = 8_000 / POLL_MS; // the helper looks every 5 s
const SETTLE_POLLS = 12_000 / POLL_MS;

// Edit the original object, not the default-expanded view used by the helpers.
const original = loaded => JSON.parse(loaded.text.replace(/^\uFEFF/, ""));

function unchanged(ops, loaded) {
  if (loadConfig(ops.configPath)?.text !== loaded.text) throw Error("Configuration changed; reopen the dashboard.");
}

function describe({ config }, dir, name, now, row) {
  const peer = config.peers[name];
  const { status, last } = row ?? snapshot(dir, name, now);
  const answers = !row && config.enabled && peer.policy === "reply-only" ? readAnswers(dir, name) : undefined;
  return describePeer({
    name,
    self: config.self,
    enabled: config.enabled,
    peer,
    status,
    last,
    summaryOnly: !!row,
    answers: answers && answers.pairing === pairing(config.self, peer) ? answers : undefined,
    advice: !row && status?.detail
      ? advise(status.detail, { self: config.self, name, target: peer.connect ? peer.ssh : undefined })
      : undefined,
    version: VERSION,
    now,
  });
}

async function home(ctx, loaded, dir, focus, unanswered) {
  const config = loaded?.config;
  const rows = [];
  const now = Date.now();
  let needsRestart = unanswered;
  if (config) {
    for (const name of Object.keys(config.peers)) {
      const row = snapshot(dir, name, now);
      if (row.status?.role === "near" && row.status.version !== VERSION) needsRestart = true;
      const { summary, compact } = describe(loaded, dir, name, now, row);
      rows.push({ group: "Machines", label: name, value: compact, hint: `${name}: ${summary}` });
    }
  }
  rows.push({ group: "Machines", label: ADD, hint: "Set up a peer. Nothing connects until you save." });
  if (config) {
    if (ctx.mode !== "tui") rows.push({ group: "Manage", label: NETWORK, hint: "See who opens SSH and which links are up." });
    rows.push({ group: "Manage", label: REFRESH, hint: "Read the latest connection status without dialling." });
    if (config.enabled && needsRestart) {
      rows.push({ group: "Manage", label: RESTART, hint: "Restarts every connection this machine dials." });
    }
    rows.push({ group: "Manage", label: config.enabled ? OFF : ON, hint: "Applies to every session in this daemon, across projects." });
  }
  const summary = config ? `${config.self} · ${config.enabled ? "on" : "off"}` : "Not set up";
  return settings(ctx, {
    title: () => ctx.mode === "tui" ? `Federation · ${summary}` : `Federation · ${summary} · snapshot ${clock(now)}`,
    page: `Overview · snapshot ${clock(now)}`, nextPage: config && NETWORK, rows: () => rows, focus,
  });
}

async function firstDraft(ui, sessionDir) {
  const config = { version: 1, enabled: true, self: "", peers: {} };
  if (sessionDir && endpoint(sessionDir) !== endpoint(roomDir(config))) {
    const approved = await ui.confirm("Use this nonstandard daemon folder?",
      `${sessionDir}\nA project can influence this path. Only accept a folder you trust. All sessions in that room participate.`, { initialIndex: 1 });
    if (approved !== true) return;
    config.daemonDir = sessionDir;
  }
  return config;
}

async function restart(ui, ops, success) {
  try {
    await ops.stop();
    await ops.ensure();
  } catch (error) {
    ui.notify(`Could not restart the helper: ${error.message}. Check the connection from the machine row.`, "warning");
    return;
  }
  const helper = await inspected(ops.inspect);
  ui.notify(helper.ok ? success : `Federation is on, but ${helper.text}`, helper.ok ? "info" : "warning");
}

/** Finds or starts the helper; a running one takes up a saved change by itself. */
async function ensure(ui, ops) {
  try {
    await ops.ensure();
  } catch (error) {
    ui.notify(`Could not start the helper: ${error.message}. Check the connection from the machine row.`, "warning");
  }
}

/** The whole helper anew, on a yes. */
async function restartHelper(ui, ops, loaded, why) {
  const message = `${why}\nEvery connection this machine dials restarts; a delivery in progress may become unconfirmed.`;
  if (await ui.confirm(`${RESTART}?`, message, { initialIndex: 1 }) !== true) return false;
  unchanged(ops, loaded);
  await restart(ui, ops, "Helper restarted. If versions still differ, restart omp in this session.");
  return true;
}

/**
 * Has the running helper dial `name` anew and tells what came of it, in bounded time. Resolves to true when
 * no helper took the request.
 */
async function reconnectPeer(ui, ops, loaded, name) {
  const dir = stateDir(ops.configPath);
  const wait = ops.wait ?? sleep;
  unchanged(ops, loaded);
  // A different version may be a newer helper and an old session. Try one link first.
  const before = readStatus(dir, name, Date.now());
  if (before?.state === "connected" && before.role !== "far") {
    const message = "Only this connection restarts.\nA delivery in progress may become unconfirmed.";
    if (await ui.confirm(`Reconnect ${name}?`, message, { initialIndex: 1 }) !== true) return false;
    unchanged(ops, loaded);
  }
  const asked = Date.now();
  requestRedial(dir, name);
  ui.notify(`Reconnecting ${name}…`, "info");
  await ensure(ui, ops);
  for (let polls = 0; pendingRedial(dir, name); polls++) {
    if (polls === TAKE_POLLS) {
      const helper = await inspected(ops.inspect);
      return !await restartHelper(ui, ops, loaded, `No helper took the request within 8 s. ${helper.text}`);
    }
    await wait(POLL_MS);
    unchanged(ops, loaded);
  }
  // Taking the request is no connection: wait for what the helper writes about the new dial.
  let settled = false;
  let status;
  for (let polls = 0; polls < SETTLE_POLLS && !settled; polls++) {
    await wait(POLL_MS);
    unchanged(ops, loaded);
    status = readStatus(dir, name, Date.now());
    settled = status?.at >= asked && status.role !== "far" && status.state !== "connecting";
  }
  if (!settled) {
    ui.notify(`${name}: the helper took the request, but there is no result after 12 s. See Status.`, "warning");
    return false;
  }
  ui.notify(`${name}: ${describe(loaded, dir, name, Date.now()).summary}`, status.state === "connected" ? "info" : "warning");
  return false;
}

async function turnOff(ui, ops) {
  let problem;
  try {
    const latest = loadConfig(ops.configPath);
    if (latest?.config.enabled) commitConfig(ops.configPath, latest.text, { ...original(latest), enabled: false });
  } catch (error) {
    problem = `Off could not be saved: ${error.message}. An enabled config can reconnect automatically.`;
  }
  try { await ops.stop(); }
  catch (error) { problem = `${problem ?? "Off saved."} Could not stop helper: ${error.message}`; }
  ui.notify(problem ?? "Federation off. Incoming links close within 5 seconds.", problem ? "warning" : "info");
}

async function dashboard(ctx, ops) {
  const { ui } = ctx;
  const dir = stateDir(ops.configPath);
  const issues = new Map();
  const map = { open: false, shared: false };
  let focus;
  let unanswered = false; // whether a request to reconnect found no helper
  for (;;) {
    const loaded = loadConfig(ops.configPath);
    if (!loaded) map.open = false;
    const selected = map.open
      ? await network(ctx, loaded.config, dir, map, focus)
      : await home(ctx, loaded, dir, focus, unanswered);
    if (selected === NETWORK) {
      map.open = true;
      continue;
    }
    if (selected == null) {
      if (!map.open) return;
      map.open = false;
      continue;
    }
    if (selected === REFRESH) continue;
    focus = selected;
    if (selected === OFF) {
      await turnOff(ui, ops);
      focus = ON;
      continue;
    }
    if (selected === RESTART) {
      if (await restartHelper(ui, ops, loaded, "Restarts the helper of this machine.")) unanswered = false;
      continue;
    }
    if (selected === ON) {
      const next = original(loaded);
      const names = Object.entries(next.peers).filter(([, p]) => p.policy !== "disabled")
        .map(([name, peer]) => `${name}: ${MAY[peer.policy]}`);
      if (await ui.confirm("Enable federation for all projects?",
        `Every session in this daemon participates. Messages may wake agents and spend credits.\n${names.join("\n") || "No active peers."}`,
        { initialIndex: 1 }) !== true) continue;
      next.enabled = true;
      commitConfig(ops.configPath, loaded.text, next);
      await restart(ui, ops, "Federation on. If another machine dials this one and waits to retry, choose Reconnect there.");
      focus = OFF;
      continue;
    }
    const config = loaded ? original(loaded) : await firstDraft(ui, ops.sessionDir);
    if (!config) continue;
    const name = selected === ADD ? undefined : selected;
    if (name !== undefined && !Object.hasOwn(config.peers, name)) throw Error("Unknown machine; refresh the dashboard.");
    const check = async (peerName, saved = false) => {
      ui.notify(`${saved ? "Saved. " : ""}Checking ${peerName}…`, "info");
      const result = await doctor(ops, peerName);
      if (result.pathIssue) issues.set(peerName, result.pathIssue);
      else issues.delete(peerName);
      return result;
    };
    const reconnect = async () => {
      unanswered = await reconnectPeer(ui, ops, loaded, name);
    };
    const status = name === undefined ? undefined : () => describe(loaded, dir, name, Date.now());
    const details = async () => {
      if (loadConfig(ops.configPath)?.text !== loaded.text) {
        return "Settings changed in another session. Return to the machine list and reopen this entry.";
      }
      const view = status();
      if (!view.needsInspection) return view.text;
      const helper = await inspected(ops.inspect);
      return `${view.text}\nLocal helper: ${helper.text}`;
    };
    const draft = await editMachine(ctx, { config, name, pathIssue: issues.get(name), check: () => check(name), reconnect, status, details });
    if (!draft) continue;
    if (name !== undefined && name !== draft.name) delete config.peers[name];
    if (draft.action === "save") {
      if (!loaded) config.self = draft.self;
      config.peers[draft.name] = draft.peer;
    }
    commitConfig(ops.configPath, loaded?.text, config);
    issues.delete(name);
    await ensure(ui, ops);
    if (draft.action === "remove") {
      focus = ADD;
      ui.notify(`Removed ${name}. Incoming links close within 5 seconds.`, "info");
      continue;
    }
    focus = draft.name;
    if (map.open) map.selected = focus;
    if (!config.enabled || draft.peer.policy === "disabled") {
      ui.notify(`Saved ${focus}. ${config.enabled ? "Paused. Incoming links close within 5 seconds." : "Federation is off."}`, "info");
    } else if (draft.peer.connect) {
      const result = await check(focus, true);
      if (ctx.mode === "tui" && !result.ok) await ui.select(`Saved ${focus} · Check\n${result.text}`, ["Back"]);
      else ui.notify(result.text, result.ok ? "info" : "warning");
      await ensure(ui, ops); // a helper that was on its way out during the first call is gone by now
    } else {
      ui.notify(`Saved ${focus}. On ${focus}, add ${config.self} and choose “I connect to them”. If already paired, open ${config.self} there and choose Reconnect.`, "info");
    }
  }
}

export async function commands(args, ctx, ops) {
  const word = args.trim();
  if (word === "off") return turnOff(ctx.ui, ops);
  if (word) return ctx.ui.notify("Use /federation to manage connections, or /federation off to stop sharing.", "warning");
  if (!ctx.hasUI) return;
  try {
    await dashboard(ctx, ops);
  } catch (error) {
    ctx.ui.notify(`Federation: ${error.message}\nSettings: ${ops.configPath}`, "error");
  }
}
