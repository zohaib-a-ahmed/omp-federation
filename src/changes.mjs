// How an edit reaches the config file: only over the text it was made from, and never leaving a helper with
// permissions that the edit took back.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { jsonText, parseConfig, stateDir, writeJson } from "./config.mjs";
import { pairing, revoked } from "./lifecycle.mjs";
import { answeredPeers, dropAnswers, dropLeftovers, lockAnswers, readAnswers, updateEpochs, withLock, writeAnswers } from "./status.mjs";

const BUSY = "Another session is saving the federation config. Nothing was saved; try again.";
const STALE = "The federation config changed since it was read. Nothing was saved; open /federation again.";

/**
 * Replaces the config with `next` if the file still holds `expectedText`, undefined for no file. Throws with a
 * reason otherwise, or when `next` is not a valid config.
 *
 * A peer keeps its reply permissions while our name, its name, direction, SSH destination and policy stay.
 * Else they end, under the same lock that its helpers save under, so none saves one anew; what it was
 * answered this hour still counts, also under a new name on the same slot. A removed peer loses both, and
 * with them its status and any request to dial it.
 */
export function commitConfig(configPath, expectedText, next) {
  const after = parseConfig(JSON.stringify(next));
  const dir = stateDir(configPath);
  withLock(path.join(dir, "config.lock"), BUSY, () => {
    const text = read(configPath);
    if (text !== expectedText) throw new Error(STALE);
    if (text === jsonText(next)) return;
    const before = text === undefined ? undefined : parseConfig(text);

    const answered = new Set(answeredPeers(dir));
    const old = before?.peers ?? {};
    const terms = (config, name) => config?.peers[name] && pairing(config.self, config.peers[name]);
    // Also those without a permission yet: a helper that runs the old config could still write one.
    const changed = [...new Set([...Object.keys(old), ...Object.keys(after.peers)])]
      .filter((name) => terms(before, name) !== terms(after, name))
      .sort();

    locked(dir, changed, () => {
      const drop = [];
      for (const name of changed) {
        const peer = after.peers[name];
        // A new name on a slot that another one leaves is that peer renamed.
        const from = peer && (!before || old[name]
          ? name
          : Object.keys(old).find((other) => !after.peers[other] && old[other].slot === peer.slot));
        if (answered.has(from)) writeAnswers(dir, name, revoked(readAnswers(dir, from), pairing(after.self, peer)));
        else drop.push(name); // removed, or a new peer under a name that an earlier one left something of
      }
      const undoEpochs = updateEpochs(dir, before, after);
      try {
        writeJson(configPath, next, before && statSync(configPath).mtimeMs);
      } catch (error) {
        // Still under the configuration lock. Never undo revocations of reply permissions.
        undoEpochs?.();
        throw error;
      }
      for (const name of drop) dropAnswers(dir, name);
      // After the config: a helper that writes a status after this finds its peer gone, and removes it.
      try {
        dropLeftovers(dir, after.peers, after.enabled);
      } catch {} // the config is saved by now; a helper that starts does the same
    });
  });
}

function read(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** `action` under the answers lock of every one of `names`. */
function locked(dir, [name, ...rest], action) {
  return name === undefined ? action() : lockAnswers(dir, name, () => locked(dir, rest, action));
}
