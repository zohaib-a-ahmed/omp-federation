// The opt-in network graph: each end of a link between two trusted machines that both ask for it tells the
// other how its own configured links are doing. Names, who dials and a state word, never anything else, and
// never what a third machine reported.

import { isName } from "./config.mjs";
import { MAX_SLOT } from "./ids.mjs";
import { readConfig } from "./lifecycle.mjs";
import { readStatus, STALE_MS } from "./status.mjs";

const STATES = new Set(["connected", "connecting", "retrying", "disconnected", "paused", "off"]);

/** Whether this machine asks for topology on the link to `peer`, and gives it. */
export const sharesTopology = (peer) => peer?.policy === "trusted" && peer.share.includes("topology");

const roleOf = (peer) => (peer.connect ? "near" : "far");

/** How the link to `peer` is doing, by its config entry and its status, a fresh one or none. */
export function linkHealth(enabled, peer, status, now) {
  if (!enabled) return "off";
  if (peer.policy === "disabled") return "paused";
  // Only a status of the helper that serves this direction counts.
  const current = status && (status.role === undefined || status.role === roleOf(peer)) ? status : undefined;
  if (current?.state === "connected" || current?.state === "connecting") return current.state;
  return current?.state === "closed" && current.retryAt > now ? "retrying" : "disconnected";
}

/**
 * The rows of a report that `source` made to `self`, with nothing in them but what a row has; undefined when
 * it is not a report. A row that is not one, names either end or repeats a name is left out.
 */
export function sanitizeTopology(value, self, source) {
  if (!Array.isArray(value) || value.length > MAX_SLOT) return undefined;
  const rows = new Map();
  for (const row of value) {
    const { name, connect, state } = row ?? {};
    if (!isName(name) || name === self || name === source || rows.has(name)) continue;
    if (typeof connect !== "boolean" || !STATES.has(state)) continue;
    rows.set(name, { name, connect, state });
  }
  return [...rows.values()];
}

/**
 * What the peer `name` last reported of its links, `connect` as seen from it; undefined when there is no
 * report that counts now. `status` is the one of that link as found on disk.
 */
export function readTopology(config, name, status, now) {
  const peer = config.peers[name];
  if (!config.enabled || !sharesTopology(peer)) return undefined;
  if (status?.state !== "connected" || status.theirPolicy !== "trusted") return undefined;
  if (status.role !== undefined && status.role !== roleOf(peer)) return undefined;
  if (!(Math.abs(now - status.topologyAt) <= STALE_MS)) return undefined;
  return sanitizeTopology(status.topology, config.self, name);
}

/**
 * For a helper: what the peer `name` may be told now, by the config as it is now; undefined when that is
 * nothing. `guard` is the link's `linkGuard`: an edit that touches this link ends it, and nothing is told.
 */
export function reportTopology(configPath, name, guard, dir) {
  try {
    const loaded = readConfig(configPath);
    if (!loaded || !guard(loaded)) return undefined;
    const { enabled, peers } = loaded.config;
    if (!enabled || !sharesTopology(peers[name])) return undefined;
    const now = Date.now();
    return Object.entries(peers)
      .filter(([other]) => other !== name)
      .map(([other, peer]) => ({
        name: other,
        connect: peer.connect,
        state: linkHealth(enabled, peer, peer.policy === "disabled" ? undefined : readStatus(dir, other, now), now),
      }));
  } catch {
    return undefined; // a config that cannot be read permits nothing
  }
}
