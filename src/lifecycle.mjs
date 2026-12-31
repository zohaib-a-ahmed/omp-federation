// What near.mjs and far.mjs share: the version, the stream to the other machine, the state files and the
// watch on the config.

import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { loadConfig, roomDir, stateDir } from "./config.mjs";
import { Answers } from "./rules.mjs";
import {
  answeredPeers,
  dropLeftovers,
  dropState,
  loadAnswers,
  lockAnswers,
  readAnswers,
  readEpochs,
  readLast,
  readStatus,
  removeAnswers,
  removeStatus,
  writeAnswers,
  writeStatus,
} from "./status.mjs";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export const CHECK_MS = 5_000; // config, silence and status are looked at this often
const STATUS_MS = 15_000; // an unchanged status is written again after this
const MAX_UNSENT = 4 * 1024 * 1024;

/** `say` for a Link. A stream that is not read is given up on: `full` is told, once and not from within `say`. */
export function sender(stream, full) {
  let stuck = false;
  return (value) => {
    if (stuck || !stream.writable) return;
    if (stream.writableLength <= MAX_UNSENT) return void stream.write(`${JSON.stringify(value)}\n`);
    stuck = true;
    queueMicrotask(full);
  };
}

/** Which writing of the file this is. */
function stampOf(file) {
  try {
    const { ino, mtimeNs } = statSync(file, { bigint: true });
    return `${ino} ${mtimeNs}`;
  } catch {
    return undefined;
  }
}

/**
 * `loadConfig` for a helper: `{ config, current }`, where `current()` says whether the file is still the one
 * read. Written again with the old text it is not: in between it may have taken permissions away.
 */
export function readConfig(file) {
  const stamp = stampOf(file); // first: a write during the read counts as one after it
  const loaded = loadConfig(file);
  if (!loaded) return undefined;
  let valid = stamp !== undefined;
  const current = () => {
    if (!valid) return false; // Never revive a snapshot once a change was observed.
    try {
      valid = stampOf(file) === stamp && readFileSync(file, "utf8") === loaded.text;
    } catch {
      valid = false;
    }
    return valid;
  };
  return { config: loaded.config, current, epochs: readEpochs(stateDir(file)) };
}

/** All of a config that the link to `name` is made from. */
const linkTerms = (config, name) => [config.enabled, config.self, roomDir(config), config.peers[name]];

/** Whether an edit from `old` to `next` leaves the link to `name` as it is. */
const sameLink = (old, next, name) => isDeepStrictEqual(linkTerms(old, name), linkTerms(next, name));

/**
 * The `current` of one link, from what `readConfig` gave: it is true again after an edit that leaves this
 * link as it was. Once it has found the link's terms changed, or no valid config, it stays false. Permissions
 * that an edit took away in between are gone from disk with their owner, so no save brings them back.
 */
export function linkGuard(configPath, name, initial) {
  const { config, epochs } = initial;
  const slot = config.peers[name].slot;
  let current = initial.current;
  // A reload supplies its exact snapshot. Only an answer between checks needs to read a new one.
  return (next) => {
    if (!current) return false;
    if (!next) {
      if (current()) return true;
      try {
        next = readConfig(configPath);
      } catch {} // A missing or unreadable policy also retires the link.
    }
    if (!epochs || !next?.epochs || epochs[slot] !== next.epochs[slot] || !sameLink(config, next.config, name)) {
      current = undefined;
      return false;
    }
    current = next.current;
    return current();
  };
}

/** The terms a permission is given under: our name as the other machine knows it, and how we hold that one. */
export const pairing = (self, peer) => `${self} ${peer.connect ? "dials" : "accepts"} ${peer.ssh ?? ""} ${peer.policy}`;

/** What stays of saved answers under new terms: nothing is open, and what was answered this hour still counts. */
export const revoked = (saved, id) => ({ version: 1, open: [], hour: saved?.hour ?? [], pairing: id });

/**
 * The reply permissions of a `reply-only` peer, kept on disk; none for a trusted one. The latest call owns
 * the file: every later save by an earlier one fails, as does every save after the permissions were taken
 * away, or once `current` of `readConfig` says no. So an older process undoes nothing, and its `Link` closes.
 * `owned()` says whether the file is still this call's.
 */
export function answersFor(dir, name, self, peer, current = () => true) {
  if (peer.policy !== "reply-only") return undefined;
  const id = pairing(self, peer);
  const owner = randomUUID();
  let saved;
  try {
    lockAnswers(dir, name, () => {
      if (!current()) return;
      const found = loadAnswers(dir, name);
      if (found) saved = found.pairing === id ? found : revoked(found, id);
      // Claiming changes only the owner: what another pairing left is `revokeAnswers`' to decide about.
      writeAnswers(dir, name, { ...(found ?? { version: 1, open: [], hour: [], pairing: id }), owner });
    });
  } catch {} // not claimed: our own saves fail
  const owned = () => readAnswers(dir, name)?.owner === owner;
  const answers = new Answers(peer.replies, saved, (value) =>
    lockAnswers(dir, name, () => {
      if (!current() || !owned()) throw new Error("The reply permissions were taken over or removed.");
      writeAnswers(dir, name, { ...value, pairing: id, owner });
    }),
  );
  return Object.assign(answers, { owned });
}

/**
 * Takes away what was permitted to a peer that is no longer configured, or is held on other terms, and all
 * other state of one that is no longer configured: that is for a file edited by hand, `commitConfig` does it
 * on saving. Nothing once `current` says no.
 */
export function revokeAnswers(config, dir, current = () => true) {
  dropLeftovers(dir, config.peers, config.enabled, current);
  for (const name of answeredPeers(dir)) {
    const peer = config.peers[name];
    try {
      if (!peer) {
        removeAnswers(dir, name, current);
        continue;
      }
      const id = pairing(config.self, peer);
      // One that cannot be read is not known to be on other terms.
      const stale = (saved) => saved !== undefined && saved?.pairing !== id;
      if (!stale(readAnswers(dir, name))) continue; // no lock needed
      lockAnswers(dir, name, () => {
        const saved = readAnswers(dir, name);
        if (current() && stale(saved)) writeAnswers(dir, name, revoked(saved, id));
      });
    } catch (error) {
      // A lock that is kept must not stop the helper for every peer. The next start tries again.
      if (error.code !== "ELOCKED") throw error;
    }
  }
}

/** Whether a valid config is there that does not have the peer; one that cannot be read does not say so. */
function unconfigured(configPath, name) {
  try {
    const loaded = loadConfig(configPath);
    return loaded !== undefined && !loaded.config.peers[name];
  } catch {
    return false;
  }
}

/**
 * The status file of one peer. A helper that was taken over does not write over its successor's, nor remove
 * it. Of a peer that `configPath` no longer has, nothing is left behind. It is only for the dashboard: a
 * failure to write or remove it is ignored and ends no connection.
 */
export function statusFile(dir, name, role, configPath) {
  const since = Date.now();
  let lastConnected = readLast(dir, name);
  let last = "";
  let at = 0;
  return {
    write(status) {
      const text = JSON.stringify(status);
      if (text === last && Date.now() - at < STATUS_MS) return;
      try {
        const owner = readStatus(dir, name, Date.now());
        if (owner && owner.pid !== process.pid && owner.since > since) return;
        if (status.state === "connected") lastConnected = Date.now();
        writeStatus(dir, name, { role, version: VERSION, since, ...status, lastConnected });
        last = text;
        at = Date.now();
      } catch {}
    },
    remove() {
      try {
        removeStatus(dir, name);
        // Looked at afterwards: a save that removed the peer before this is seen, a later one removes itself.
        if (configPath && unconfigured(configPath, name)) dropState(dir, name);
      } catch {}
    },
  };
}
