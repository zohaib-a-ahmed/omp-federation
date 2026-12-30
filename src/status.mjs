// What the helpers leave in the state folder, one file per peer and kind: the status that the dashboard
// reads, and the reply permissions that have to outlive a connection. No message text and no credentials.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isName, writeJson } from "./config.mjs";

export const STALE_MS = 45_000; // a status is written at least every 15 s while its helper lives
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

/** Removes the status if `pid` wrote it: a helper that was replaced must not take away its successor's. */
export function removeStatus(dir, peer, pid = process.pid) {
  const file = fileOf(dir, peer, "status");
  if (read(file)?.pid === pid) rmSync(file, { force: true });
}

/** The status, or undefined when there is none or it is older than 45 s. */
export function readStatus(dir, peer, now) {
  const value = read(fileOf(dir, peer, "status"));
  // Also stale when it is far in the future: the clock was set back since.
  return Math.abs(now - value?.at) <= STALE_MS ? value : undefined;
}

export const readAnswers = (dir, peer) => read(fileOf(dir, peer, "answers"));

/** For who is about to write: answers that cannot be read throw, so that they are not written over. */
export const loadAnswers = (dir, peer) => load(fileOf(dir, peer, "answers"));

export const writeAnswers = (dir, peer, value) => writeJson(fileOf(dir, peer, "answers"), value);

/** For who holds the peer's lock. */
export const dropAnswers = (dir, peer) => rmSync(fileOf(dir, peer, "answers"), { force: true });

/** The names that there are answers of. */
export function answeredPeers(dir) {
  let files;
  try {
    files = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const end = ".answers.json";
  return files.filter((file) => file.endsWith(end)).map((file) => file.slice(0, -end.length)).filter(isName);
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
