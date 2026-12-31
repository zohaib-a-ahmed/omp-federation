// What the dashboard says about one peer, from its config entry and what the helpers left. No I/O; the time
// comes in as an argument.

import { clean, LIMITS } from "./rules.mjs";

const REASON = 48; // of the reason in a row; the full one is in the text
const HOUR_MS = 3600_000;
const MAY = { trusted: "may start messages", "reply-only": "may only answer" };

/** The local time of day, as `HH:MM:SS`. */
export function clock(ms) {
  const time = new Date(ms);
  return [time.getHours(), time.getMinutes(), time.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

/** A duration in one unit. */
function span(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 48 * 3600) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

const sessions = (count) => `${count} session${count === 1 ? "" : "s"}`;

/** Permissions that a session there can still answer under. */
const openWindows = (answers, { hours, perRequest }, now) =>
  Array.isArray(answers?.open)
    ? answers.open.filter((q) => now >= q?.at && now - q.at < hours * HOUR_MS && q.used < perRequest).length
    : 0;

/**
 * `{ summary, text }` of the peer `name`: a row, the most important first, and the whole of it in lines.
 * `status` is a fresh one or none, `last` when it was last connected, `answers` what is saved under the
 * present terms, `advice` what to do about the status's detail, `version` that of this plugin.
 *
 * A status counts only while the peer is in use, and only one of the helper that serves its direction.
 */
export function describePeer({ name, self, enabled, peer, status, last, answers, advice, version, now, summaryOnly = false }) {
  const paused = peer.policy === "disabled";
  const active = enabled && !paused;
  const role = peer.connect ? "near" : "far";
  const current = active && status && (status.role === undefined || status.role === role) ? status : undefined;
  const connected = current?.state === "connected";
  const retry = current?.state === "closed" && current.retryAt > now ? span(current.retryAt - now) : undefined;
  const state = !enabled
    ? "off"
    : paused
      ? "paused"
      : connected || current?.state === "connecting"
        ? current.state
        : retry
          ? `retrying in ${retry}`
          : "not connected";
  const reason = current?.detail && current.detail !== "joined" ? clean(current.detail, LIMITS.error) : "";
  const outdated = current !== undefined && current.version !== version;
  const neither = peer.policy === "reply-only" && current?.theirPolicy === "reply-only";

  const short = reason.length > REASON ? `${reason.slice(0, REASON - 1).toWellFormed()}…` : reason;
  const ago = !connected && last ? `${span(now - last)} ago` : undefined;
  const flag = outdated ? "restart needed" : neither ? "neither can start" : current?.leftOut ? `${current.leftOut} omitted` : undefined;
  const missing = active && !current;
  const summary = [
    short ? `${state}: ${short}` : state,
    connected ? sessions(current.sessions) : ago && `last ${ago}`,
    missing && (peer.connect ? "see Status" : `check on ${name}`),
    peer.connect ? "SSH out" : "SSH in",
    MAY[peer.policy],
    flag,
  ].filter(Boolean).join(" · ");

  if (summaryOnly) {
    const compact = [state, connected && sessions(current.sessions), peer.connect ? "SSH out" : "SSH in", flag]
      .filter(Boolean).join(" · ");
    return { summary, compact };
  }

  const lines = [`${name}: ${state}`];
  if (reason) lines.push(`Reason: ${reason}`);
  lines.push(peer.connect ? `This machine opens SSH to ${peer.ssh}.` : `${name} opens SSH to this machine.`);
  lines.push(paused ? `${name} is paused here.` : `${name} ${MAY[peer.policy]} here.`);
  if (current?.theirPolicy) {
    lines.push(`There, ${self} may ${current.theirPolicy === "trusted" ? "start messages" : "only answer"}.`);
  }
  if (connected) {
    lines.push(`Their sessions listed here: ${current.sessions}`);
    if (current.shown !== undefined) lines.push(`Our sessions shown there: ${current.shown}`);
  }
  if (current?.leftOut) lines.push(`Left out of the session lists: ${current.leftOut} (limit ${LIMITS.sessions}).`);
  if (enabled && peer.policy === "reply-only") lines.push(`Open reply windows: ${openWindows(answers, peer.replies, now)}`);
  if (retry) lines.push(`Next automatic dial in ${retry}.`);
  if (ago) lines.push(`Last connected: ${ago}`);
  if (outdated) {
    lines.push(
      `Restart needed: the helper is version ${clean(current.version, 40) || "unknown"}, this omp has ${version}.`,
      peer.connect ? "Try Reconnect first. If the helper does not respond, choose Restart helper." : `On ${name}, open ${self} and choose Reconnect.`,
      "If versions still differ, restart omp in this session.",
    );
  }
  if (neither) lines.push(`Both sides only answer, so nobody can start a message.`);
  if (reason && advice) lines.push(`Next step: ${advice}`);
  if (missing && !peer.connect) lines.push(`On ${name}, open /federation, choose ${self} and select Check.`);
  lines.push(`Snapshot ${clock(now)}`);
  return { summary, text: lines.join("\n"), needsInspection: missing && peer.connect };
}
