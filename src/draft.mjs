// The editor for one machine, for adding it and for changing it later. It edits a draft with the host's own
// dialogs: it writes nothing and connects nowhere, the caller does what comes out of it.

import { isDeepStrictEqual } from "node:util";
import { isName, isRemotePath, isSshTarget, parseConfig } from "./config.mjs";
import { MAX_SLOT } from "./ids.mjs";
import { clean, LIMITS } from "./rules.mjs";
import { DEFAULT_HELPER, DEFAULT_NODE } from "./ssh.mjs";
import { settings } from "./settings.mjs";

const ACCEPT = "They connect to me";
const DIAL = "I connect to them";
const MAY = [
  { policy: "reply-only", label: "Only answer", description: "They reply to what a session here asked. If both ends choose this, nobody can start" },
  { policy: "trusted", label: "Start messages", description: "They can write to any session here" },
  { policy: "disabled", label: "Nothing — paused", description: "No connection until you choose again" },
];
const SEES = [
  { item: "title", label: "Titles", description: "Show this peer your session titles so it can tell similar sessions apart." },
  { item: "cwd", label: "Folders", description: "Show this peer the working folder of each visible session." },
  { item: "status", label: "Activity", description: "Share running or idle state, last activity and delivery outcomes with this peer." },
  { item: "topology", label: "Network links", description: "Exchange other machine names, SSH directions and health. Both sides must opt in and allow Start messages." },
];
const PATHS = { node: "Node path", helper: "Helper path" };
const FIELDS = ["connect", "ssh", "policy", "share", "node", "helper"];
const POLICY_LABELS = MAY.map(item => item.label);
const CONNECTIONS = [ACCEPT, DIAL];

/**
 * Adds a machine (`name` undefined) or edits the peer `name` of `config`, the file as it was written.
 * `check()` and `reconnect()` act on the saved peer and are offered only while the draft equals it;
 * `status()` gives `{ summary, text }` of the saved peer, read at every redraw; `pathIssue` is what an
 * earlier check found wrong. Resolves to undefined when dismissed, to `{ action: "save", name, peer }` or
 * to `{ action: "remove" }`.
 */
export async function editMachine(ctx, { config, name, pathIssue, check, reconnect, status, details }) {
  const saved = name === undefined ? undefined : config.peers[name];
  const before = saved && fields(name, saved);
  let slot = saved?.slot;
  const draft = before ? { ...before } : { name: "", connect: false, policy: "reply-only", share: [] };
  let self = config.self;
  if (!saved) {
    const used = new Set(Object.values(config.peers).map((peer) => peer.slot));
    for (slot = 1; used.has(slot); slot++);
    if (slot > MAX_SLOT) {
      ctx.ui.notify(`federation: all ${MAX_SLOT} slots are taken; remove a machine first`, "error");
      return;
    }
  }

  let keyLine;
  let focus = pathIssue ? PATHS[pathIssue] : undefined;
  const edited = () => !before || draft.name !== name ||
    FIELDS.some(key => (key !== "ssh" || draft.connect) && !isDeepStrictEqual(draft[key], before[key]));
  for (;;) {
    const live = saved ? status?.() : undefined;
    const choice = await settings(ctx, {
      page: saved ? "Machine settings" : "Add machine",
      title: () => `Machine · ${draft.name || "New"}${saved && edited() ? " · unsaved" : ""}`,
      rows: () => rows(config, saved, self, draft, edited(), pathIssue, keyLine, live),
      focus,
    });
    if (choice === undefined) return;
    focus = choice;

    if (choice === "Status") {
      // A notice behind the editor loses its first lines on a short terminal. The native
      // selector wraps and pages the text below its first title line.
      let action;
      do {
        action = await ctx.ui.select(`Status · ${name}\n${await details()}`, ["Refresh", "Back"]);
      } while (action === "Refresh");
    } else if (choice === "This machine") {
      self = (await askName(ctx, config, draft.name, self, true)) ?? self;
      if (self && !draft.name) focus = "Peer name";
    } else if (choice === "Peer name") {
      draft.name = (await askName(ctx, config, self, draft.name, false, name)) ?? draft.name;
    } else if (choice === "SSH destination") {
      const value = await askSsh(ctx, draft.ssh ?? draft.name);
      if (value !== undefined) draft.ssh = value;
    } else if (choice === PATHS.node) {
      await askPath(ctx, draft, "node", DEFAULT_NODE);
    } else if (choice === PATHS.helper) {
      await askPath(ctx, draft, "helper", "in the omp plugin folder");
    } else if (choice === "Check") {
      const result = await check();
      if (ctx.mode === "tui") await ctx.ui.select(`Check · ${name}\n${result.text}`, ["Back"]);
      else ctx.ui.notify(result.text, result.ok ? "info" : "warning");
      pathIssue = result.pathIssue;
      keyLine = result.keyLine;
      if (pathIssue) focus = PATHS[pathIssue];
    } else if (choice === "Restricted key" && keyLine) {
      if (ctx.mode === "tui") await ctx.ui.select(`Restricted key · ${name}\n${keyLine}`, ["Back"]);
      else ctx.ui.notify(keyLine, "info");
    } else if (choice === "Reconnect") {
      await reconnect();
    } else if (choice === "Save") {
      if (!self || !draft.name) {
        focus = !self ? "This machine" : "Peer name";
        ctx.ui.notify(`Set ${focus} before saving.`, "warning");
        continue;
      }
      const peer = build(saved, before, draft, slot);
      const peers = { ...config.peers };
      if (saved) delete peers[name];
      peers[draft.name] = peer;
      const next = parseConfig(JSON.stringify({ ...config, self, peers }));
      const title = saved ? `Save ${draft.name}?` : `Add ${draft.name}?`;
      if ((await ctx.ui.confirm(title, disclosure(next, name, saved, peer, draft, next.peers[draft.name].replies), { initialIndex: 1 })) === true) {
        return { action: "save", name: draft.name, peer, ...(config.self ? {} : { self }) };
      }
    } else if (choice === "Remove") {
      const message = [
        `Deletes ${name} and its reply permissions here.`,
        `Only the connection with ${name} ends; other machines stay connected. A delivery in progress with it may become unconfirmed.`,
        `${name} keeps its own entry for this machine.`,
      ].join("\n");
      if ((await ctx.ui.confirm(`Remove ${name}?`, message, { initialIndex: 1 })) === true) return { action: "remove" };
    }
  }
}

/** What the editor changes of a peer; `share` in one order, so that only its content counts. */
function fields(name, { connect, ssh, policy, share = [], node, helper }) {
  return { name, connect, ssh, policy, share: SEES.map(({ item }) => item).filter((item) => share.includes(item)), node, helper };
}

/** The saved peer with what the draft changed in it: everything else stays as it was written. */
function build(saved, before, draft, slot) {
  const peer = saved ? structuredClone(saved) : { slot };
  for (const key of FIELDS) {
    const value = draft[key];
    if (before && isDeepStrictEqual(value, before[key])) continue;
    if (value === undefined || (key === "share" && !value.length)) delete peer[key];
    else peer[key] = value;
  }
  // The draft holds on to a destination so that switching back does not ask again; a receiver gets none.
  if (draft.connect) peer.ssh ??= draft.name;
  else if (saved && !saved.connect && saved.ssh !== undefined) peer.ssh = saved.ssh;
  else delete peer.ssh;
  return peer;
}

function rows(config, saved, self, draft, edited, pathIssue, keyLine, live) {
  const { connect, ssh, policy, share } = draft;
  const may = MAY.find(item => item.policy === policy);
  const options = [];
  if (live) options.push({ group: "Pairing", label: "Status", value: live.summary, hint: `Saved connection: ${live.summary}. Enter for details.` });
  if (!config.self) options.push({ group: "Pairing", label: "This machine", value: self || "Required", hint: "The name the other machine uses for this one." });
  options.push(
    { group: "Pairing", label: "Peer name", value: draft.name || "Required", hint: "Must match the name set on the other machine." },
    {
      group: "Pairing", label: "Connection", value: connect ? DIAL : ACCEPT, choices: CONNECTIONS,
      hint: connect ? "This machine opens SSH. Set the other end to accept." : "The other machine opens SSH. Let the machine that sleeps or needs protection dial.",
      change: value => { draft.connect = value === DIAL; },
    },
  );
  if (connect) options.push({ group: "Pairing", label: "SSH destination", value: ssh ?? (draft.name || "Peer name"), hint: "SSH alias or user@host. Defaults to the peer name." });
  for (const [key, label] of Object.entries(PATHS)) {
    if (!connect || (draft[key] === undefined && saved?.[key] === undefined && key !== pathIssue)) continue;
    options.push({ group: "Pairing", label, value: draft[key] ?? "default", hint: `${key === pathIssue ? "Check failed. " : ""}Enter a path without spaces or - for the default.` });
  }
  options.push({
    group: "Access", label: "They may", value: may.label, choices: POLICY_LABELS, hint: may.description,
    change: value => {
      draft.policy = MAY.find(item => item.label === value).policy;
      if (draft.policy !== "trusted") draft.share = share.filter(key => key !== "topology");
    },
  });
  for (const { item, label, description } of SEES) {
    if (item === "topology" && policy !== "trusted") continue;
    options.push({
      group: "They see", label, value: share.includes(item), hint: description,
      change: on => { draft.share = SEES.map(s => s.item).filter(key => key === item ? on : share.includes(key)); },
    });
  }
  if (edited) options.push({
    group: "Actions", label: "Save",
    hint: self && draft.name ? "Review changes and confirm before applying." : "Set both machine names before saving.",
  });
  else {
    options.push({ group: "Actions", label: "Check", hint: "Diagnose this connection without restarting it." });
    if (keyLine) options.push({ group: "Actions", label: "Restricted key", hint: "Show the SSH command for this peer." });
    if (connect && policy !== "disabled" && config.enabled) {
      options.push({ group: "Actions", label: "Reconnect", hint: `Restarts only the connection with ${draft.name}.` });
    }
  }
  if (saved && !edited) options.push({ group: "Actions", label: "Remove", hint: "Remove this machine and revoke its replies." });
  return options;
}

/** One value; Enter on an empty field takes `keep`. Asks again while `problem` finds one; undefined when dismissed. */
async function ask(ctx, title, placeholder, keep, problem) {
  for (;;) {
    const answer = await ctx.ui.input(title, placeholder);
    if (answer === undefined) return;
    const value = answer.trim() || keep;
    const reason = problem(value);
    if (!reason) return value;
    ctx.ui.notify(`federation: ${reason}`, "error");
  }
}

const askName = (ctx, config, other, current, local = false, original) =>
  ask(ctx, local ? "This machine’s name" : "Other machine’s name", current || (local ? "for example: laptop" : "what that machine calls itself"), current, (name) => {
    if (!isName(name)) return `"${clean(name, 40)}" is not a usable name: small letters, digits and -, at most 32, no reserved word`;
    if (name === other) return "Use different names for the two machines.";
    if (name !== original && Object.hasOwn(config.peers, name)) return `${name} is already configured`;
  });

const askSsh = (ctx, current) =>
  ask(ctx, "SSH destination", current, current, (ssh) =>
    isSshTarget(ssh) ? undefined : `"${clean(ssh, 40)}" is not an SSH alias or user@host; ports and keys belong in your SSH config`,
  );

/** A remote path: empty keeps it, `-` (which no path starts with) goes back to the default. */
async function askPath(ctx, draft, key, fallback) {
  const value = await ask(ctx, PATHS[key], `${draft[key] ?? fallback} (- for the default)`, draft[key] ?? "", (path) =>
    path === "" || path === "-" || isRemotePath(path) ? undefined : "use letters, digits and _./:@+- only, without spaces",
  );
  if (value !== undefined) draft[key] = value === "-" || value === "" ? undefined : value;
}

/** What a yes allows, in the words of the person giving it. */
function disclosure(config, name, saved, peer, draft, replies) {
  const them = draft.name;
  const { connect, policy, share, node = DEFAULT_NODE, helper = DEFAULT_HELPER } = draft;
  const { ssh } = peer;
  const lines = [];
  if (saved && them !== name) lines.push(`Renames ${name} to ${them}.`);
  if (policy === "disabled") lines.push(`${them} is paused: no connection, and it may do nothing here.`);
  else {
    // What goes over the link; a paused peer has none.
    const trusted = policy === "trusted";
    const extra = SEES.filter(({ item }) => item !== "topology" && share.includes(item)).map(({ label }) => label.toLowerCase());
    if (trusted) {
      lines.push(
        `${them} may start messages to any session here. A message can wake an agent, which spends model credits and acts with its normal tools.`,
      );
    } else {
      lines.push(
        `${them} may only answer what a session here asked it. An answer can still wake that agent and spend model credits.`,
        `Reply limits: ${replies.perRequest} answers to a message, within ${replies.hours} hours of it; ${replies.perHour} an hour to one session here.`,
        `If ${them} also lets this machine only answer, neither side can start a message.`,
      );
    }
    lines.push(
      `${them} sees ${trusted ? "every session" : "only the sessions that wrote to it"} (at most ${LIMITS.sessions}): this machine's name, a number for each and how many; ${
        extra.length ? `also their ${extra.join(", ")}` : "no titles, folders or activity"
      }.`,
      "That covers every project sharing this daemon.",
      ...(share.includes("topology") ? [
        `If ${them} opts in too, exchange the names, SSH directions and health of all other direct links, including paused, reply-only and future peers. No SSH addresses or session data in this report.`,
      ] : []),
      connect
        ? `This machine opens SSH to ${ssh} and runs ${node} ${helper} there.`
        : `${them} connects here. A shell key bypasses this policy. See Check → Restricted key.`,
    );
  }
  if (!saved || connect !== saved.connect) {
    lines.push(`On ${them}, add ${config.self} and choose "${connect ? ACCEPT : DIAL}".`);
  }
  if (saved && (them !== name || connect !== saved.connect || peer.ssh !== saved.ssh || policy !== saved.policy)) {
    lines.push("Reply permissions of this pairing are revoked.");
  }
  if (!config.enabled) lines.push("Federation is off here: nothing connects until you turn it on.");
  else if (!saved) lines.push("Saving does not interrupt connections with other machines.");
  else {
    lines.push(
      `Saving ${policy === "disabled" ? "ends" : "restarts"} only the connection with ${name}; other machines stay connected. A delivery in progress with it may become unconfirmed.`,
    );
  }
  return lines.join("\n");
}
