// The machine editor with a scripted ui. It writes and connects nowhere, so nothing else is needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.mjs";
import { editMachine } from "../src/draft.mjs";

/**
 * `steps` answers the dialogs in order: a string is an input or an option label, a boolean a confirm,
 * undefined dismisses. When they run out, everything is dismissed.
 */
function rig(steps) {
  const r = { asked: [], notes: [] };
  const next = (dialog) => {
    r.asked.push(dialog);
    return steps.shift();
  };
  r.ctx = {
    ui: {
      notify: (text, type) => r.notes.push({ text, type }),
      input: async (title) => next({ title }),
      confirm: async (title, message) => next({ title, message }) === true,
      select: async (title, options, dialog) => {
        const labels = options.map((option) => (typeof option === "string" ? option : option.label));
        const answer = next({ title, labels, dialog });
        if (answer !== undefined) assert.ok(labels.includes(answer), `"${answer}" is offered by ${title}: ${labels}`);
        return answer;
      },
    },
  };
  r.confirms = () => r.asked.filter((dialog) => dialog.message !== undefined);
  r.menus = () => r.asked.filter((dialog) => dialog.title.startsWith("Machine · "));
  return r;
}

const config = (peers = {}) => ({ version: 1, enabled: true, self: "laptop", peers });
const desktop = () => ({ slot: 4, connect: true, ssh: "me@desktop", policy: "trusted" });

test("a new machine is asked for in order and saved in the lowest free slot after one yes", async () => {
  const before = config({ server: { slot: 1, connect: false, policy: "reply-only" }, other: { slot: 3, connect: false, policy: "reply-only" } });
  const given = structuredClone(before);
  const r = rig(["desktop", "I connect to them", "", "Start messages", "They see", "Titles", "Done", "Save", true]);
  const result = await editMachine(r.ctx, { config: before });

  assert.deepEqual(result, {
    action: "save",
    name: "desktop",
    peer: { slot: 2, connect: true, ssh: "desktop", policy: "trusted", share: ["title"] },
  });
  assert.deepEqual(before, given, "the config passed in is not changed");
  parseConfig(JSON.stringify(config({ ...given.peers, desktop: result.peer })));
  assert.deepEqual(r.asked.slice(0, 4).map((dialog) => dialog.title), ["Machine name", "Connection", "SSH destination", "They may"]);
  assert.equal(r.confirms().length, 1);
  const { message } = r.confirms()[0];
  assert.match(message, /start messages[\s\S]*every session[\s\S]*also their titles[\s\S]*every project/);
  assert.match(message, /opens SSH to desktop/);
  assert.match(message, /add laptop and choose "They connect to me"/);
  assert.match(message, /reconnects all links/);
});

test("dismissing a question of a new machine asks nothing more", async () => {
  const answers = ["desktop", "I connect to them", "desktop", "Only answer"];
  for (let given = 0; given < answers.length; given++) {
    const r = rig(answers.slice(0, given));
    assert.equal(await editMachine(r.ctx, { config: config() }), undefined);
    assert.equal(r.asked.length, given + 1);
  }
});

test("a refused answer or a no keeps what was entered", async () => {
  const r = rig(["Laptop", "laptop", "desktop", "They connect to me", "Only answer", "Save", false, "Save", true]);
  const result = await editMachine(r.ctx, { config: config() });
  assert.equal(r.notes.length, 2);
  assert.deepEqual(result, { action: "save", name: "desktop", peer: { slot: 1, connect: false, policy: "reply-only" } });
  assert.match(r.confirms()[1].message, /only the sessions that wrote to it/);
  assert.match(r.confirms()[1].message, /choose "I connect to them"/);
});

test("an edit changes what was chosen and nothing else that was written", async () => {
  const peer = { ...desktop(), node: "/opt/node", helper: "far.mjs", share: ["status", "title"], replies: { hours: 2 } };
  const r = rig(["They see", "Folders", "Done", "Save", true]);
  const result = await editMachine(r.ctx, { config: config({ desktop: peer }), name: "desktop" });
  assert.deepEqual(result.peer, { ...peer, share: ["title", "cwd", "status"] });
  assert.doesNotMatch(r.confirms()[0].message, /revoked/);
});

test("renaming keeps the slot, adds no defaults and says that permissions end", async () => {
  const r = rig(["Name", "server", "tower", "Save", true]);
  const result = await editMachine(r.ctx, {
    config: config({ desktop: desktop(), server: { slot: 1, connect: false, policy: "reply-only" } }),
    name: "desktop",
  });
  assert.equal(r.notes.length, 1, "a name that is taken is refused");
  assert.deepEqual(result, { action: "save", name: "tower", peer: desktop() });
  assert.match(r.confirms()[0].message, /Renames desktop to tower[\s\S]*revoked/);
});

test("check and reconnect belong to the saved peer, and only until the draft differs from it", async () => {
  let checks = 0;
  let reconnects = 0;
  const r = rig(["Check", "Reconnect", "They may", "Only answer", "They may", "Start messages"]);
  const result = await editMachine(r.ctx, {
    config: config({ desktop: desktop() }),
    name: "desktop",
    check: async () => {
      checks++;
      return { ok: false, text: "desktop: no answer" };
    },
    reconnect: async () => void reconnects++,
  });
  assert.equal(result, undefined);
  assert.equal(checks, 1);
  assert.equal(reconnects, 1);
  assert.deepEqual(r.notes, [{ text: "desktop: no answer", type: "warning" }]);
  const [first, , , edited, restored] = r.menus().map((menu) => menu.labels);
  assert.ok(first.includes("Check") && first.includes("Reconnect") && !first.includes("Save"));
  assert.ok(!edited.includes("Check") && !edited.includes("Reconnect") && edited.includes("Save"));
  assert.deepEqual(restored, first);
});

test("a remote path is offered once it is set or a check could not run without it", async () => {
  const r = rig(["Check", "Node path", "/usr/local/bin/node", "Save", true]);
  const result = await editMachine(r.ctx, {
    config: config({ desktop: desktop() }),
    name: "desktop",
    check: async () => ({ ok: false, text: "node not found", pathIssue: "node" }),
  });
  const [first, afterCheck] = r.menus().map((menu) => menu.labels);
  assert.ok(!first.includes("Node path") && !first.includes("Helper path"));
  assert.ok(afterCheck.includes("Node path") && !afterCheck.includes("Helper path"));
  assert.equal(result.peer.node, "/usr/local/bin/node");
  assert.match(r.confirms()[0].message, /runs \/usr\/local\/bin\/node /);

  const later = rig(["Helper path", "not a path", "-", "Save", true]);
  const cleared = await editMachine(later.ctx, {
    config: config({ desktop: { ...desktop(), helper: "old/far.mjs" } }),
    name: "desktop",
  });
  assert.equal(later.notes.length, 1);
  assert.deepEqual(cleared.peer, desktop());
});

test("a destination goes away with the dialling, and switching back before saving keeps it", async () => {
  const peers = () => config({ desktop: desktop() });
  const back = rig(["Connection", "They connect to me", "Connection", "I connect to them"]);
  await editMachine(back.ctx, { config: peers(), name: "desktop" });
  assert.ok(back.menus().at(-1).labels.includes("Check"), "nothing differs, so nothing to save");

  const r = rig(["Connection", "They connect to me", "Save", true]);
  const result = await editMachine(r.ctx, { config: peers(), name: "desktop" });
  assert.deepEqual(result.peer, { slot: 4, connect: false, policy: "trusted" });
  assert.match(r.confirms()[0].message, /revoked/);
});

test("removal needs a yes", async () => {
  const no = rig(["Remove", false]);
  assert.equal(await editMachine(no.ctx, { config: config({ desktop: desktop() }), name: "desktop" }), undefined);
  assert.equal(no.menus().length, 2);

  const yes = rig(["Remove", true]);
  assert.deepEqual(await editMachine(yes.ctx, { config: config({ desktop: desktop() }), name: "desktop" }), { action: "remove" });
  assert.match(yes.confirms()[0].message, /reply permissions[\s\S]*in progress/);
});
