// The one file that steers the plugin, by default ~/.omp/agent/federation.json. Strict on purpose: a typo
// must never widen access, so anything unexpected makes the whole file invalid.

import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_SLOT } from "./ids.mjs";

const POLICIES = ["trusted", "reply-only", "disabled"];
const SHARE = ["title", "cwd", "status", "topology"];
const REPLIES = { hours: [24, 168], perRequest: [10, 100], perHour: [60, 1000] }; // [default, most]; least is 1
const CONFIG_KEYS = ["version", "enabled", "self", "daemonDir", "peers"];
const PEER_KEYS = ["slot", "policy", "connect", "ssh", "node", "helper", "share", "replies"];

// A name becomes part of a file name, a key of an object and a word of a remote command.
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESERVED = /^(?:constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/; // objects and Windows devices
// The remote shell may be bash, cmd or PowerShell and nothing is quoted, so only what all of them take as is.
const SSH_TARGET = /^[A-Za-z0-9_][A-Za-z0-9._@-]*$/;
const REMOTE_PATH = /^[A-Za-z0-9_./][A-Za-z0-9_./:@+-]*$/;

export const isName = (value) => typeof value === "string" && NAME.test(value) && !RESERVED.test(value);
export const isSshTarget = (value) => typeof value === "string" && SSH_TARGET.test(value);
export const isRemotePath = (value) => typeof value === "string" && REMOTE_PATH.test(value);

export const defaultConfigPath = () => path.join(os.homedir(), ".omp", "agent", "federation.json");

/** The folder for status and answers that belongs to this config file. */
export const stateDir = (file) => path.join(path.dirname(file), `${path.basename(file, ".json")}.state`);

/** The daemon folder of the room that the helpers join. */
export const roomDir = (config) => config.daemonDir ?? path.join(os.homedir(), ".omp", "run", "daemon");

function fail(reason) {
  throw new Error(reason);
}

const quote = (key) => JSON.stringify(key.slice(0, 40));

function object(value, where) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object`);
}

function known(value, keys, where) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(`${where} has an unknown key ${quote(key)}`);
  }
}

/** Checks one peer and fills in what was left out. */
function checkPeer(peer, where) {
  object(peer, where);
  known(peer, PEER_KEYS, where);
  const { slot, policy, connect, ssh, share = [], replies = {} } = peer;
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOT) fail(`${where}.slot must be a whole number from 1 to ${MAX_SLOT}`);
  if (!POLICIES.includes(policy)) fail(`${where}.policy must be one of ${POLICIES.join(", ")}`);
  if (typeof connect !== "boolean") fail(`${where}.connect must be true or false`);
  if (connect && ssh === undefined) fail(`${where} has connect on but no ssh`);
  if (ssh !== undefined && !isSshTarget(ssh)) fail(`${where}.ssh must be an SSH alias or user@host`);
  for (const key of ["node", "helper"]) {
    if (peer[key] !== undefined && !isRemotePath(peer[key])) {
      fail(`${where}.${key} must be a path of letters, digits and _./:@+- that does not start with - : @ or +`);
    }
  }
  if (!Array.isArray(share) || !share.every((item) => SHARE.includes(item)) || new Set(share).size !== share.length) {
    fail(`${where}.share must be a list of ${SHARE.join(", ")}, each at most once`);
  }
  if (share.includes("topology") && policy !== "trusted") fail(`${where}.share needs a trusted peer for topology`);
  object(replies, `${where}.replies`);
  known(replies, Object.keys(REPLIES), `${where}.replies`);
  peer.share = share;
  peer.replies = replies;
  for (const [key, [fallback, most]] of Object.entries(REPLIES)) {
    const value = replies[key] === undefined ? fallback : replies[key];
    if (!Number.isInteger(value) || value < 1 || value > most) fail(`${where}.replies.${key} must be a whole number from 1 to ${most}`);
    replies[key] = value;
  }
}

/** The config with its defaults filled in; `peers` has no prototype. Throws an Error with a one-line reason. */
export function parseConfig(text) {
  let config;
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, "")); // some Windows editors write a byte order mark
  } catch (error) {
    fail(`not valid JSON: ${error.message.replace(/\s+/g, " ")}`);
  }
  object(config, "the config");
  if (config.version !== 1) fail("version must be 1");
  known(config, CONFIG_KEYS, "the config");
  const { enabled, self, daemonDir } = config;
  if (typeof enabled !== "boolean") fail("enabled must be true or false");
  const rule = "must be a name: small letters, digits and -, at most 32, and no reserved word";
  if (!isName(self)) fail(`self ${rule}`);
  if (daemonDir !== undefined && (typeof daemonDir !== "string" || /\p{Cc}/u.test(daemonDir) || !path.isAbsolute(daemonDir))) {
    fail("daemonDir must be an absolute path");
  }
  object(config.peers, "peers");
  const peers = Object.create(null); // so that looking up any other word finds nothing
  const slots = new Set();
  for (const [name, peer] of Object.entries(config.peers)) {
    if (!isName(name)) fail(`the peer ${quote(name)} ${rule}`);
    if (name === self) fail(`self (${quote(name)}) is also listed among the peers`);
    checkPeer(peer, `peers.${name}`);
    if (slots.has(peer.slot)) fail(`peers.${name}.slot ${peer.slot} is used twice`);
    slots.add(peer.slot);
    peers[name] = peer;
  }
  config.peers = peers;
  return config;
}

/** `{ config, text }`, or undefined when there is no file. Throws when the file is not a valid config. */
export function loadConfig(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  return { config: parseConfig(text), text };
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/** A value as `writeJson` writes it. */
export const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Replaces the file in one step: a reader sees the old text or the new one, never a part. */
export function writeJson(file, value, previousMtimeMs) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, jsonText(value), { mode: 0o600 });
    if (previousMtimeMs !== undefined) {
      // A pause and resume can reuse both the original inode and the filesystem's timestamp tick.
      // Advance the policy stamp before publishing the replacement, not after a reader can see it.
      const seconds = Math.max(Date.now(), Math.ceil(previousMtimeMs) + 1) / 1000;
      utimesSync(temporary, seconds, seconds);
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return renameSync(temporary, file);
    } catch (error) {
      // Windows refuses while another process has the old file open, which lasts a moment.
      if (attempt === 5 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) {
        rmSync(temporary, { force: true });
        throw error;
      }
      Atomics.wait(pause, 0, 0, 10 * attempt);
    }
  }
}

