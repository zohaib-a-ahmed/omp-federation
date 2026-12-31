import assert from "node:assert/strict";
import { test } from "node:test";
import { describePeer } from "../src/view.mjs";

const now = 10_000_000;
const version = "1.0.0";
const dialled = { slot: 1, policy: "trusted", connect: true, ssh: "server", replies: { hours: 24, perRequest: 10, perHour: 60 } };
const live = { role: "near", version, state: "connected", sessions: 2, shown: 3, leftOut: 0, detail: "joined", theirPolicy: "trusted" };
const view = (over = {}) =>
  describePeer({ name: "server", self: "laptop", enabled: true, peer: dialled, status: live, version, now, ...over });

test("a connected row leads with the state and counts both directions in the full text", () => {
  const { summary, text } = view({ last: now });
  assert.equal(summary, "connected · 2 sessions · SSH out · may start messages");
  assert.match(text, /Their sessions listed here: 2\nOur sessions shown there: 3/);
});

test("off, paused and a status of the other direction show no live state or count", () => {
  for (const [over, state] of [
    [{ enabled: false }, "off"],
    [{ peer: { ...dialled, policy: "disabled" } }, "paused"],
    [{ status: { ...live, role: "far" } }, "not connected"],
    [{ peer: { ...dialled, connect: false } }, "not connected"],
    [{ status: undefined }, "not connected"],
  ]) {
    const { summary, text } = view({ ...over, last: now - 5 * 60_000 });
    assert(summary.startsWith(`${state} · last 5m ago · `), summary);
    assert.match(summary, /SSH (in|out)/);
    assert.doesNotMatch(`${summary}\n${text}`, /2 sessions|sessions listed|shown there/);
  }
});

test("a waiting dialler says when it dials next; the row cuts the reason and the text does not", () => {
  const detail = `cannot reach server; ${"check it ".repeat(10)}end`;
  const status = { role: "near", version, state: "closed", sessions: 0, detail, retryAt: now + 8_000 };
  const { summary, text } = view({ status, advice: "wake it up" });
  assert(summary.startsWith("retrying in 8s: cannot reach server"), summary);
  assert.equal(summary.split(" · ")[0], `retrying in 8s: ${detail.slice(0, 47)}…`);
  assert(text.includes(detail));
  assert.match(text, /Next step: wake it up/);
  assert.match(view({ status: { ...status, retryAt: now - 1 } }).summary, /^not connected: /);
});

test("a row carries one flag, the most pressing one", () => {
  const peer = { ...dialled, policy: "reply-only" };
  const status = { ...live, theirPolicy: "reply-only", leftOut: 4 };
  assert.match(view({ peer, status: { ...status, version: "0.9.0" } }).summary, /answer · restart needed$/);
  assert.match(view({ peer, status }).summary, /answer · neither can start$/);
  assert.match(view({ status }).summary, /messages · 4 omitted$/);
});

test("only reply windows that can still be answered under are counted", () => {
  const answers = {
    open: [
      { at: now - 1_000, used: 0 },
      { at: now - 25 * 3600_000, used: 0 },
      { at: now - 1_000, used: 10 },
    ],
  };
  assert.match(view({ peer: { ...dialled, policy: "reply-only" }, answers }).text, /Open reply windows: 1\n/);
  assert.doesNotMatch(view({ answers }).text, /reply windows/);
});
