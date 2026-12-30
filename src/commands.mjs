import { endpoint } from "./omp/endpoint.mjs";
import { commitConfig } from "./changes.mjs";
import { isName, loadConfig, roomDir, stateDir } from "./config.mjs";
import { doctor, inspected } from "./doctor.mjs";
import { editMachine } from "./draft.mjs";
import { VERSION } from "./lifecycle.mjs";
import { clean, LIMITS } from "./rules.mjs";
import { readStatus } from "./status.mjs";

const ADD = "Add machine";
const ON = "Turn on";
const OFF = "Turn off";
const REFRESH = "Refresh";
const RECONNECT = "Reconnect";
const MAY = { trusted: "start messages", "reply-only": "only answer", disabled: "paused" };
const dials = peer => peer.connect && peer.policy !== "disabled";

// Edit the original object, not the default-expanded view used by the helpers.
const original = loaded => JSON.parse(loaded.text.replace(/^\uFEFF/, ""));

function peerRow(name, peer, status, enabled) {
  const active = enabled && peer.policy !== "disabled";
  const state = !enabled ? "off" : !active ? "paused" : status?.state ?? "not connected";
  const count = state === "connected" ? status.sessions : 0;
  const parts = [state, `${count} session${count === 1 ? "" : "s"}`, MAY[peer.policy]];
  if (active && status) {
    if (status.leftOut) parts.push(`${status.leftOut} omitted`);
    if (status.detail && status.detail !== "joined") parts.push(clean(status.detail, LIMITS.error));
    if (status.state === "closed" && peer.connect) parts.push("waiting to retry; use Reconnect");
    if (status.version !== VERSION) parts.push("version changed; restart omp, then Reconnect");
    if (peer.policy === "reply-only" && status.theirPolicy === "reply-only") parts.push("neither can initiate");
  }
  return { label: name, description: parts.join(" · ") };
}

async function home(ui, loaded, dir, focus) {
  const config = loaded?.config;
  const rows = [];
  if (config) {
    const now = Date.now();
    for (const [name, peer] of Object.entries(config.peers)) {
      rows.push(peerRow(name, peer, readStatus(dir, name, now), config.enabled));
    }
  }
  rows.push(config ? { label: ADD } : { label: ADD, description: "Name this machine and pair it" });
  if (config) {
    rows.push({ label: config.enabled ? OFF : ON, description: "Every session in this daemon, across projects" });
    rows.push({ label: REFRESH });
    if (config.enabled && Object.values(config.peers).some(dials)) rows.push({ label: RECONNECT });
  }
  const summary = config ? `${config.self} · ${config.enabled ? "on" : "off"}` : "Not set up";
  return ui.select(`Federation · ${summary} · Snapshot`, rows, {
    initialIndex: Math.max(0, rows.findIndex(row => row.label === focus)),
    helpText: "Enter to open · Esc to close",
  });
}

async function firstDraft(ui, sessionDir) {
  let self;
  do {
    self = (await ui.input("This machine’s name", "for example: laptop"))?.trim();
    if (self === undefined) return;
    if (isName(self)) break;
    ui.notify("Use 1–32 lowercase letters, digits or hyphens. Start with a letter or digit and avoid reserved names.", "warning");
  } while (true);
  const config = { version: 1, enabled: true, self, peers: {} };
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
  if (success) {
    const helper = await inspected(ops.inspect);
    ui.notify(helper.ok ? success : `Federation is on, but ${helper.text}`, helper.ok ? "info" : "warning");
  }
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
  let focus;
  for (;;) {
    const loaded = loadConfig(ops.configPath);
    const selected = await home(ui, loaded, dir, focus);
    if (selected == null) return;
    if (selected === REFRESH) continue;
    focus = selected;
    if (selected === OFF) {
      await turnOff(ui, ops);
      focus = ON;
      continue;
    }
    const reconnect = async () => {
      if (await ui.confirm("Reconnect all outgoing links?", "Messages in flight may have been delivered without confirmation.", { initialIndex: 1 }) !== true) return;
      if (loadConfig(ops.configPath)?.text !== loaded?.text) throw Error("Configuration changed; reopen the dashboard.");
      await restart(ui, ops, "Reconnecting. Use Refresh to see the result.");
    };
    if (selected === RECONNECT) {
      await reconnect();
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
      await restart(ui, ops, "Federation on. If a dialler is waiting to retry, use Reconnect there.");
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
    const draft = await editMachine(ctx, { config, name, pathIssue: issues.get(name), check: () => check(name), reconnect });
    if (!draft) continue;
    if (name !== undefined && name !== draft.name) delete config.peers[name];
    if (draft.action === "save") config.peers[draft.name] = draft.peer;
    commitConfig(ops.configPath, loaded?.text, config);
    issues.delete(name);
    await restart(ui, ops);
    if (draft.action === "remove") {
      focus = ADD;
      ui.notify(`Removed ${name}. Incoming links close within 5 seconds.`, "info");
      continue;
    }
    focus = draft.name;
    if (!config.enabled || draft.peer.policy === "disabled") {
      ui.notify(`Saved ${focus}. ${config.enabled ? "Paused. Incoming links close within 5 seconds." : "Federation is off."}`, "info");
    } else if (draft.peer.connect) {
      const result = await check(focus, true);
      ui.notify(result.text, result.ok ? "info" : "warning");
    } else {
      ui.notify(`Saved ${focus}. On ${focus}, add ${config.self} and choose “I connect to them”. If already paired, use Reconnect there.`, "info");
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
