// What near.mjs and far.mjs share: the version, the stream to the other machine, the state files and the
// watch on the config.

import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { loadConfig } from "./config.mjs";
import { Answers } from "./rules.mjs";
import {
  answeredPeers,
  loadAnswers,
  lockAnswers,
  readAnswers,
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
  const current = () => {
    try {
      return stampOf(file) === stamp && readFileSync(file, "utf8") === loaded.text;
    } catch {
      return false; // one that cannot be read counts as changed
    }
  };
  return { config: loaded.config, current };
}

/** The terms a permission is given under: our name as the other machine knows it, and how we hold that one. */
export const pairing = (self, peer) => `${self} ${peer.connect ? "dials" : "accepts"} ${peer.ssh ?? ""} ${peer.policy}`;

/** What stays of saved answers under new terms: nothing is open, and what was answered this hour still counts. */
export const revoked = (saved, id) => ({ version: 1, open: [], hour: saved?.hour ?? [], pairing: id });

/**
 * The reply permissions of a `reply-only` peer, kept on disk; none for a trusted one. The latest call owns
 * the file: every later save by an earlier one fails, as does every save after the permissions were taken
 * away, or once `current` of `readConfig` says no. So an older process undoes nothing, and its `Link` closes.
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
  return new Answers(peer.replies, saved, (value) =>
    lockAnswers(dir, name, () => {
      if (!current() || readAnswers(dir, name)?.owner !== owner) {
        throw new Error("The reply permissions were taken over or removed.");
      }
      writeAnswers(dir, name, { ...value, pairing: id, owner });
    }),
  );
}

/**
 * Takes away what was permitted to a peer that is no longer configured, or is held on other terms: that is
 * for a file edited by hand, `commitConfig` does it on saving. Nothing once `current` says no.
 */
export function revokeAnswers(config, dir, current = () => true) {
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

/** After the config changed. An invalid or missing one says nothing about who is still a peer. */
export function revokeAfterChange(configPath, dir) {
  let loaded;
  try {
    loaded = readConfig(configPath);
  } catch {
    return;
  }
  if (loaded) revokeAnswers(loaded.config, dir, loaded.current);
}

/**
 * The status file of one peer. A helper that was taken over does not write over its successor's, nor remove
 * it. It is only for the dashboard: a failure to write or remove it is ignored and ends no connection.
 */
export function statusFile(dir, name, role) {
  const since = Date.now();
  let last = "";
  let at = 0;
  return {
    write(status) {
      const text = JSON.stringify(status);
      if (text === last && Date.now() - at < STATUS_MS) return;
      try {
        const owner = readStatus(dir, name, Date.now());
        if (owner && owner.pid !== process.pid && owner.since > since) return;
        writeStatus(dir, name, { role, version: VERSION, since, ...status });
        last = text;
        at = Date.now();
      } catch {}
    },
    remove() {
      try {
        removeStatus(dir, name);
      } catch {}
    },
  };
}
