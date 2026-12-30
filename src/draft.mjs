// The editor for one machine, for adding it and for changing it later. It edits a draft with the host's own
// dialogs: it writes nothing and connects nowhere, the caller does what comes out of it.

import { isDeepStrictEqual } from "node:util";
import { isName, isRemotePath, isSshTarget, parseConfig } from "./config.mjs";
import { MAX_SLOT } from "./ids.mjs";
import { clean, LIMITS } from "./rules.mjs";
import { DEFAULT_HELPER, DEFAULT_NODE } from "./ssh.mjs";

const ACCEPT = "They connect to me";
const DIAL = "I connect to them";
const MAY = [
  { policy: "reply-only", label: "Only answer", description: "They reply to what a session here asked" },
  { policy: "trusted", label: "Start messages", description: "They can write to any session here" },
  { policy: "disabled", label: "Nothing — paused", description: "No connection until you choose again" },
];
const SEES = [
  { item: "title", label: "Titles", description: "Each machine shares its own; without them similar sessions look alike" },
  { item: "cwd", label: "Folders", description: "The folder each session works in" },
  { item: "status", label: "Activity", description: "Running or idle, last activity, how a delivery went" },
];
const PATHS = { node: "Node path", helper: "Helper path" };
const FIELDS = ["connect", "ssh", "policy", "share", "node", "helper"];

/**
 * Adds a machine (`name` undefined) or edits the peer `name` of `config`, the file as it was written.
 * `check()` and `reconnect()` act on the saved peer and are offered only while the draft equals it;
 * `pathIssue` is what an earlier check found wrong. Resolves to undefined when dismissed, to
 * `{ action: "save", name, peer }` or to `{ action: "remove" }`.
 */
export async function editMachine(ctx, { config, name, pathIssue, check, reconnect }) {
  const saved = name === undefined ? undefined : config.peers[name];
  const before = saved && fields(name, saved);
  let slot = saved?.slot;
  let draft = before && { ...before };
  if (!saved) {
    const used = new Set(Object.values(config.peers).map((peer) => peer.slot));
    for (slot = 1; used.has(slot); slot++);
    if (slot > MAX_SLOT) {
      ctx.ui.notify(`federation: all ${MAX_SLOT} slots are taken; remove a machine first`, "error");
      return;
    }
    draft = await newMachine(ctx, config);
    if (!draft) return;
  }

  let keyLine;
  let focus = pathIssue ? PATHS[pathIssue] : saved ? undefined : "Save";
  for (;;) {
    const peer = build(saved, before, draft, slot);
    const edited = !saved || draft.name !== name || !isDeepStrictEqual(peer, saved);
    const options = rows(config, saved, draft, edited, pathIssue, keyLine);
    const choice = await ctx.ui.select(`Machine · ${draft.name}${!saved ? " · new" : edited ? " · unsaved" : ""}`, options, {
      initialIndex: Math.max(0, options.findIndex((option) => option.label === focus)),
    });
    if (choice === undefined) return;
    focus = choice;

    if (choice === "Name") {
      draft.name = (await askName(ctx, config, name, draft.name)) ?? draft.name;
    } else if (choice === "Connection") {
      await chooseConnection(ctx, config, draft);
    } else if (choice === "SSH destination") {
      draft.ssh = (await askSsh(ctx, draft.ssh)) ?? draft.ssh;
    } else if (choice === "They may") {
      draft.policy = (await choosePolicy(ctx, draft.policy)) ?? draft.policy;
    } else if (choice === "They see") {
      await chooseShare(ctx, draft);
    } else if (choice === PATHS.node) {
      await askPath(ctx, draft, "node", DEFAULT_NODE);
    } else if (choice === PATHS.helper) {
      await askPath(ctx, draft, "helper", "in the omp plugin folder");
    } else if (choice === "Check") {
      const result = await check();
      ctx.ui.notify(result.text, result.ok ? "info" : "warning");
      pathIssue = result.pathIssue;
      keyLine = result.keyLine;
      if (pathIssue) focus = PATHS[pathIssue];
    } else if (choice === "Restricted key" && keyLine) {
      ctx.ui.notify(keyLine, "info");
    } else if (choice === "Reconnect") {
      await reconnect();
    } else if (choice === "Save") {
      const peers = { ...config.peers };
      if (saved) delete peers[name];
      peers[draft.name] = peer;
      parseConfig(JSON.stringify({ ...config, peers }));
      const title = saved ? `Save ${draft.name}?` : `Add ${draft.name}?`;
      if ((await ctx.ui.confirm(title, disclosure(config, name, saved, peer, draft), { initialIndex: 1 })) === true) {
        return { action: "save", name: draft.name, peer };
      }
    } else if (choice === "Remove") {
      const message = [
        `Deletes ${name} and its reply permissions here. A connection with it ends.`,
        "This reconnects all links; a delivery in progress may become unconfirmed.",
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
  if (!draft.connect) {
    if (saved && !saved.connect && saved.ssh !== undefined) peer.ssh = saved.ssh;
    else delete peer.ssh;
  }
  return peer;
}

function rows(config, saved, draft, edited, pathIssue, keyLine) {
  const { connect, ssh, policy, share } = draft;
  const options = [
    { label: "Name" },
    { label: "Connection", description: connect ? DIAL : ACCEPT },
    ...(connect ? [{ label: "SSH destination", description: ssh }] : []),
    { label: "They may", description: MAY.find((may) => may.policy === policy).label },
    { label: "They see", description: SEES.filter(({ item }) => share.includes(item)).map(({ label }) => label).join(", ") || "Nothing extra" },
  ];
  // Remote paths are of no interest until one is set or a check could not run with the default.
  for (const [key, label] of Object.entries(PATHS)) {
    if (!connect || (draft[key] === undefined && saved?.[key] === undefined && key !== pathIssue)) continue;
    options.push({ label, description: `${draft[key] ?? "default"}${key === pathIssue ? " · a check failed" : ""}` });
  }
  if (!edited) {
    options.push({ label: "Check" });
    if (keyLine) options.push({ label: "Restricted key" });
    if (connect && policy !== "disabled" && config.enabled) options.push({ label: "Reconnect" });
  } else options.push({ label: "Save" });
  if (saved) options.push({ label: "Remove" });
  return options;
}

/** The questions for a new machine, in order; undefined when one was dismissed. */
async function newMachine(ctx, config) {
  const draft = { name: undefined, connect: false, ssh: undefined, policy: undefined, share: [], node: undefined, helper: undefined };
  draft.name = await askName(ctx, config);
  if (draft.name === undefined) return;
  if (!(await chooseConnection(ctx, config, draft))) return;
  draft.policy = await choosePolicy(ctx);
  return draft.policy && draft;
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

/** `original` is the saved name of the peer being edited, which it may of course keep. */
const askName = (ctx, config, original, current) =>
  ask(ctx, "Machine name", current ?? "what that machine calls itself", current ?? "", (name) => {
    if (!isName(name)) return `"${clean(name, 40)}" is not a usable name: small letters, digits and -, at most 32, no reserved word`;
    if (name === config.self) return `"${name}" is this machine's own name`;
    if (name !== original && Object.hasOwn(config.peers, name)) return `${name} is already configured`;
  });

const askSsh = (ctx, current) =>
  ask(ctx, "SSH destination", current, current, (ssh) =>
    isSshTarget(ssh) ? undefined : `"${clean(ssh, 40)}" is not an SSH alias or user@host; ports and keys belong in your SSH config`,
  );

/** Sets the direction, and the destination when dialling needs one; false when dismissed. */
async function chooseConnection(ctx, config, draft) {
  const way = await ctx.ui.select(
    "Connection",
    [
      { label: ACCEPT, description: `On ${draft.name}, add ${config.self} and choose "${DIAL}"` },
      { label: DIAL, description: `This machine opens SSH; on ${draft.name}, add ${config.self} first` },
    ],
    { initialIndex: draft.connect ? 1 : 0 },
  );
  if (way === undefined) return false;
  if (way === DIAL && draft.ssh === undefined) {
    const ssh = await askSsh(ctx, draft.name);
    if (ssh === undefined) return false;
    draft.ssh = ssh;
  }
  draft.connect = way === DIAL;
  return true;
}

async function choosePolicy(ctx, current) {
  const label = await ctx.ui.select(
    "They may",
    MAY.map(({ label, description }) => ({ label, description })),
    { initialIndex: Math.max(0, MAY.findIndex((may) => may.policy === current)) },
  );
  return MAY.find((may) => may.label === label)?.policy;
}

/** A checklist: choosing an entry switches it, "Done" or Escape goes back. */
async function chooseShare(ctx, draft) {
  const options = [...SEES.map(({ label, description }) => ({ label, description })), "Done"];
  let initialIndex = 0;
  for (;;) {
    const choice = await ctx.ui.select("They see", options, {
      initialIndex,
      selectionMarker: "checkbox",
      checkedIndices: SEES.flatMap(({ item }, index) => (draft.share.includes(item) ? [index] : [])),
      markableCount: SEES.length,
    });
    const index = SEES.findIndex((entry) => entry.label === choice);
    if (index < 0) return;
    const { item } = SEES[index];
    draft.share = SEES.map((entry) => entry.item).filter((other) => (other === item) !== draft.share.includes(other));
    initialIndex = index;
  }
}

/** A remote path: empty keeps it, `-` (which no path starts with) goes back to the default. */
async function askPath(ctx, draft, key, fallback) {
  const value = await ask(ctx, PATHS[key], `${draft[key] ?? fallback} (- for the default)`, draft[key] ?? "", (path) =>
    path === "" || path === "-" || isRemotePath(path) ? undefined : "use letters, digits and _./:@+- only, without spaces",
  );
  if (value !== undefined) draft[key] = value === "-" || value === "" ? undefined : value;
}

/** What a yes allows, in the words of the person giving it. */
function disclosure(config, name, saved, peer, draft) {
  const them = draft.name;
  const { connect, ssh, policy, share, node = DEFAULT_NODE, helper = DEFAULT_HELPER } = draft;
  const lines = [];
  if (saved && them !== name) lines.push(`Renames ${name} to ${them}.`);
  if (policy === "disabled") lines.push(`${them} is paused: no connection, and it may do nothing here.`);
  else {
    // What goes over the link; a paused peer has none.
    const trusted = policy === "trusted";
    const extra = SEES.filter(({ item }) => share.includes(item)).map(({ label }) => label.toLowerCase());
    lines.push(
      trusted
        ? `${them} may start messages to any session here. A message can wake an agent, which spends model credits and acts with its normal tools.`
        : `${them} may only answer what a session here asked it. An answer can still wake that agent and spend model credits.`,
      `${them} sees ${trusted ? "every session" : "only the sessions that wrote to it"} (at most ${LIMITS.sessions}): this machine's name, a number for each and how many; ${
        extra.length ? `also their ${extra.join(", ")}` : "no titles, folders or activity"
      }.`,
      "That covers the sessions of every project and profile on this machine.",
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
  lines.push(
    config.enabled
      ? "Saving reconnects all links; a delivery in progress may become unconfirmed."
      : "Federation is off here: nothing connects until you turn it on.",
  );
  return lines.join("\n");
}
