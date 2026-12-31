// What is left in the state folder, one file per peer and kind: the status that the dashboard reads, the reply
// permissions that have to outlive a connection, and the dashboard's request to dial anew. No message text
// and no credentials.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isName, writeJson } from "./config.mjs";

export const STALE_MS = 45_000; // a status is written at least every 15 s while its helper lives
const REDIAL_MS = 30_000; // how long a request to dial anew counts
// What a rename onto a lock that is there fails with; Windows has its own words for it.
const HELD = new Set(["ENOTEMPTY", "EEXIST", "EPERM", "EACCES", "EBUSY"]);
const pause = new Int32Array(new SharedArrayBuffer(4));

function fileOf(dir, peer, kind) {
  if (!isName(peer)) throw new Error("Not a peer's name.");
  return path.join(dir, `${peer}.${kind}.json`);
}

/** The file's value, or undefined when it is not there; throws when it is there and cannot be read. */
function load(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** The file's value, or undefined when it is not there or cannot be read. */
function read(file) {
  try {
    return load(file);
  } catch {
    return undefined;
  }
}

/** `pid` (the owner) and `at` are this process and now unless `value` says otherwise. */
export function writeStatus(dir, peer, value) {
  writeJson(fileOf(dir, peer, "status"), { pid: process.pid, at: Date.now(), ...value });
}

/**
 * Removes the status if `pid` wrote it: a helper that was replaced must not take away its successor's. Of a
 * link that was up once, only when that was last stays.
 */
export function removeStatus(dir, peer, pid = process.pid) {
  const file = fileOf(dir, peer, "status");
  const value = read(file);
  if (value?.pid !== pid) return;
  const { lastConnected } = value;
  if (Number.isFinite(lastConnected)) writeJson(file, { pid, at: Date.now(), ended: true, lastConnected });
  else rmSync(file, { force: true });
}

// A future timestamp can be stale too after a clock correction.
const fresh = (value, now) => !value?.ended && Math.abs(now - value?.at) <= STALE_MS ? value : undefined;

/** The status, or undefined when there is none, its helper ended or it is older than 45 s. */
export function readStatus(dir, peer, now) {
  return fresh(read(fileOf(dir, peer, "status")), now);
}

/** A single file read for a dashboard row, including the last connection of an inactive helper. */
export function snapshot(dir, peer, now) {
  const value = read(fileOf(dir, peer, "status"));
  return { status: fresh(value, now), last: Number.isFinite(value?.lastConnected) ? value.lastConnected : undefined };
}

/** When the link to the peer was last known to be up, however long ago; undefined when that is not known. */
export function readLast(dir, peer) {
  try {
    const at = read(fileOf(dir, peer, "status"))?.lastConnected;
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

// The dashboard changes a slot's marker when it opens a new connection lifetime. A pause and
// resume between helper checks must not be indistinguishable from an edit of another peer.
export function readEpochs(dir) {
  // Missing is normal for fresh and older installations. Damaged state matches no prior link,
  // but must not prevent starting a new one with a valid policy.
  try {
    const epochs = load(path.join(dir, "epochs.json"));
    if (epochs === undefined) return {};
    if (epochs && typeof epochs === "object" && !Array.isArray(epochs) &&
        Object.entries(epochs).every(([slot, id]) => /^[1-9]\d?$/.test(slot) && typeof id === "string" && id)) return epochs;
  } catch {} // Unreadable markers are unknown, not a configuration error.
  return null;
}

export function updateEpochs(dir, before, after) {
  if (!before) return;
  const file = path.join(dir, "epochs.json");
  const previous = readEpochs(dir);
  const next = {};
  for (const [name, peer] of Object.entries(after.peers)) {
    if (!after.enabled || peer.policy === "disabled") continue;
    const old = before.peers[name];
    if (!before.enabled || !old || old.policy === "disabled" || old.slot !== peer.slot) {
      next[peer.slot] = randomUUID();
    } else if (previous?.[peer.slot]) {
      next[peer.slot] = previous[peer.slot];
    }
  }
  if (previous && Object.keys(previous).length === Object.keys(next).length &&
      Object.keys(next).every(slot => previous[slot] === next[slot])) return;
  const replace = markers => {
    if (markers && Object.keys(markers).length) writeJson(file, markers);
    else rmSync(file, { force: true });
  };
  replace(next);
  return () => replace(previous);
}

/** Asks the helper that dials the peer to dial it now. */
export function requestRedial(dir, peer) {
  writeJson(fileOf(dir, peer, "redial"), { at: Date.now() });
}

/** Whether a request has not been taken up yet. */
export function pendingRedial(dir, peer) {
  try {
    return existsSync(fileOf(dir, peer, "redial"));
  } catch {
    return false;
  }
}

/**
 * For the dialling helper: takes the request and says when it was made; undefined when there is none or it is
 * older than 30 s. It is moved aside before it is read, so that one written meanwhile is not lost with it.
 */
export function takeRedial(dir, peer, now) {
  try {
    const file = fileOf(dir, peer, "redial");
    if (!existsSync(file)) return undefined;
    const taken = `${file}.${process.pid}.taken`;
    renameSync(file, taken); // while this fails, the request is still there for the next look
    const at = read(taken)?.at;
    rmSync(taken, { force: true });
    return Math.abs(now - at) <= REDIAL_MS ? at : undefined;
  } catch {
    return undefined;
  }
}

export const readAnswers = (dir, peer) => read(fileOf(dir, peer, "answers"));

/** For who is about to write: answers that cannot be read throw, so that they are not written over. */
export const loadAnswers = (dir, peer) => load(fileOf(dir, peer, "answers"));

export const writeAnswers = (dir, peer, value) => writeJson(fileOf(dir, peer, "answers"), value);

/** For who holds the peer's lock. */
export const dropAnswers = (dir, peer) => rmSync(fileOf(dir, peer, "answers"), { force: true });

/** The names that there are files of this kind of. */
function named(dir, kind) {
  let files;
  try {
    files = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const end = `.${kind}.json`;
  return files.filter((file) => file.endsWith(end)).map((file) => file.slice(0, -end.length)).filter(isName);
}

/** The names that there are answers of. */
export const answeredPeers = (dir) => named(dir, "answers");

/** Removes the peer's status, also what stays of it after a clean end, and a request to dial it. */
export function dropState(dir, peer) {
  for (const kind of ["status", "redial"]) {
    try {
      rmSync(fileOf(dir, peer, kind), { force: true });
    } catch {} // in use for a moment: the next helper that starts tries again
  }
}

/** Sweep removed peers and requests that no dialler can use. Never disturb a live taker. */
export function dropLeftovers(dir, peers, enabled = true, current = () => true) {
  let files;
  try {
    files = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const file of files) {
    const match = /^([a-z0-9-]+)\.(status|redial)\.json(?:\.(\d+)\.taken)?$/.exec(file);
    if (!match || !isName(match[1])) continue;
    const [, name, kind, pid] = match;
    const peer = peers[name];
    if (pid) {
      if (kind !== "redial" || alive(Number(pid))) continue;
    } else if (peer && (kind === "status" || (enabled && peer.connect && peer.policy !== "disabled"))) continue;
    if (!current()) return;
    try {
      rmSync(path.join(dir, file), { force: true });
    } catch {} // One busy request must not prevent cleanup of the rest.
  }
}

/** Removes the peer's answers if `when`, given what they hold, says so: under the lock, so that no save undoes it. */
export function removeAnswers(dir, peer, when = () => true) {
  const file = fileOf(dir, peer, "answers");
  if (!existsSync(dir) || !when(read(file))) return; // no lock needed if there is no revocation
  lockAnswers(dir, peer, () => {
    if (when(read(file))) rmSync(file, { force: true });
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

/** Removes what ended processes left of a lock. `rmdir` takes only an empty folder, so never a held lock. */
function clearEnded(lock) {
  try {
    for (const holder of readdirSync(lock)) {
      if (!alive(Number.parseInt(holder, 10))) rmSync(path.join(lock, holder), { force: true });
    }
    rmdirSync(lock);
  } catch {} // held, or gone by now
}

/** Runs `action` while no one else reads to write, writes or removes the peer's answers, as `withLock` does. */
export function lockAnswers(dir, peer, action) {
  const lock = fileOf(dir, peer, "answers").replace(/json$/, "lock");
  return withLock(lock, "The reply permissions are locked by another process.", action);
}

/**
 * Runs `action` while no other process or caller holds `lock`. `action` must not await. Throws `busy` with
 * the code ELOCKED when another one keeps the lock.
 *
 * The lock is a folder that holds one file, named for its holder. It is made apart and renamed into place,
 * which fails while another is there, so a held lock is never empty. What a process that ended left behind
 * is removed by that file's name, which no later holder has.
 */
export function withLock(lock, busy, action) {
  const holder = `${process.pid}.${randomUUID()}`;
  const made = `${lock}.${holder}.tmp`;
  mkdirSync(made, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path.join(made, holder), "", { mode: 0o600 });
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(made, lock);
        break;
      } catch (error) {
        if (!HELD.has(error.code)) throw error;
        clearEnded(lock);
        if (attempt === 5) throw Object.assign(new Error(busy), { code: "ELOCKED" });
        Atomics.wait(pause, 0, 0, 10 * attempt);
      }
    }
  } catch (error) {
    rmSync(made, { recursive: true, force: true });
    throw error;
  }
  try {
    return action();
  } finally {
    rmSync(path.join(lock, holder), { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
    try {
      rmdirSync(lock);
    } catch {} // another one has renamed its own onto the emptied folder
  }
}
