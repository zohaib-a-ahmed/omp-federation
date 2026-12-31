// The dashboard's Check, for one saved peer: reads the config, asks the extension about the helper and, if
// this machine connects to it, looks at the local Node and dials it once with a `check` hello, which joins no
// room and changes nothing on either side. What ssh or the far end say is turned into a next step.

import { execFile, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfigPath, isRemotePath, loadConfig, stateDir } from "./config.mjs";
import { VERSION } from "./lifecycle.mjs";
import { Link } from "./link.mjs";
import { lines } from "./omp/room.mjs";
import { clean, LIMITS } from "./rules.mjs";
import { sshArgs, sshPath } from "./ssh.mjs";
import { readStatus } from "./status.mjs";

/** More than ssh's own 10 s to connect and Node's start, less than the far end waits for our hello. */
export const CHECK_TIMEOUT_MS = 25_000;

const FAR = fileURLToPath(new URL("../bin/far.mjs", import.meta.url));

/** The only variables a helper or ssh gets: omp puts a project's .env into its environment. */
const PASSED_ON = new Set(["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "PROGRAMDATA", "TEMP", "TMP", "TMPDIR", "SSH_AUTH_SOCK"]);
export const helperEnv = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => PASSED_ON.has(name.toUpperCase())));

const dialCheck = (self, peer) =>
  spawn(sshPath(), sshArgs(self, peer), { cwd: os.homedir(), env: helperEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });

// From the home folder, as the extension looks it up: a relative entry in PATH cannot mean a file of a project.
const findProgram = (program) => globalThis.Bun?.which(program, { cwd: os.homedir() });

/** The version of the `node` that would run the helper here, or undefined without one. */
function localNode(which) {
  const node = which("node");
  if (!node) return Promise.resolve(undefined);
  const options = { cwd: os.homedir(), env: helperEnv(), timeout: 5_000, windowsHide: true };
  return new Promise((resolve) => {
    execFile(node, ["--version"], options, (error, stdout) => resolve(error ? undefined : clean(stdout, 40)));
  });
}

/** Whether a version like `v24.1.0` is one the helper runs on: 22.18 or newer. */
function newEnough(version) {
  const [, major, minor] = /^v(\d+)\.(\d+)/.exec(version) ?? [];
  return Number(major) > 22 || (Number(major) === 22 && Number(minor) >= 18);
}

/**
 * What ssh or the remote shell printed, as a next step, with `pathIssue` when another remote Node or helper
 * path may mend it; undefined when it is nothing known.
 */
function fromStderr(text, code, name, target) {
  const step = (problem, pathIssue) => (pathIssue ? { problem, pathIssue } : { problem });
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) {
    return step(`the host key of ${target} CHANGED. Stop and find out why; compare the new key by another way before touching known_hosts`);
  }
  if (/Host key verification failed|host key is known/i.test(text)) {
    return step(`the host key of ${target} is not known here. Compare it with the key shown on that machine, then connect once by hand: ssh ${target}`);
  }
  if (/Permission denied \([a-z0-9,-]+\)|Too many authentication failures/i.test(text)) {
    return step(`login refused. \`ssh -o BatchMode=yes ${target} node --version\` must work without a prompt: check user, key and SSH agent (a forced-command key cannot run this probe)`);
  }
  if (/Could not resolve hostname/i.test(text)) return step(`${target} does not resolve; check the alias in your SSH config`);
  if (/Connection (?:timed out|refused|closed|reset)|Operation timed out|No route to host|Network is unreachable|kex_exchange_identification/i.test(text)) {
    return step(`cannot reach ${target}; check that it is awake, reachable and runs an SSH server`);
  }
  if (/untrusted mount point/i.test(text)) {
    return step(`Windows blocked a junction on ${name}. Use a GitHub install instead of a link, or set Helper path to the physical bin/far.mjs`, "helper");
  }
  if (/Cannot find module|MODULE_NOT_FOUND/.test(text)) {
    // Node can report a blocked Windows junction exactly like a missing file.
    const hint = /Cannot find module ['"][A-Za-z]:[\\/]/i.test(text)
      ? " On Windows, SSH may not follow a plugin link. Use a GitHub install or the physical path to bin/far.mjs."
      : "";
    return step(`cannot load the helper on ${name}. Check the installation and Helper path.${hint}`, "helper");
  }
  if (code === 127 || /command not found|is not recognized|cannot find the path specified|node(?:\.exe)?: (?:not found|No such file or directory)/i.test(text)) {
    return step("Node was not found there; set Node path to its full path (no spaces)", "node");
  }
  if (/SyntaxError|ERR_UNKNOWN_BUILTIN_MODULE/.test(text)) {
    return step("the far end does not run there; it needs Node 22.18 or newer: update it, or set Node path to a newer one", "node");
  }
  return undefined;
}

/** What to do about the far end's own reason to refuse. */
function fromReason(why, self, name) {
  if (why === "nothing is set up there" || why === "this machine is not configured there") {
    return `on ${name}, open /federation, choose Add machine, name it ${self} and choose "They connect to me"`;
  }
  if (why === "switched off there") return `on ${name}, open /federation and choose Turn on`;
  if (why === "disabled there" || why === "has this machine disabled") {
    return `on ${name}, open /federation, choose ${self} and set "They may" to "Only answer" or "Start messages"`;
  }
  if (why.startsWith("connect is on at both ends")) {
    return `only one end may dial: on ${name}, open /federation, choose ${self} and set Connection to "They connect to me"`;
  }
  if (why === "the config there is not valid") return `open /federation on ${name} to see what is wrong`;
  if (why.startsWith("expected the name")) return `check this machine's name (${self}) and the --peer of its forced command on ${name}`;
  if (why.startsWith("calls itself")) return "the name here must be the one it gives itself; also check that the SSH destination is the right machine";
  if (why.includes("another version of the helper")) {
    return "install the same release on both and restart omp on each; then, on the side that connects, open the machine and choose Reconnect";
  }
  return undefined;
}

/**
 * The next step for what a live connection last said, without dialling; undefined when it is nothing known.
 * `target` is the SSH destination, absent on the side that does not dial and so has nothing of ssh to read.
 */
export function advise(detail, { self, name, target }) {
  if (!detail) return undefined;
  return fromReason(detail, self, name) ?? (target === undefined ? undefined : fromStderr(detail, undefined, name, target)?.problem);
}

/**
 * One `check` dial. Resolves to `{ ok: true, version, theirPolicy }` or `{ ok: false, problem, pathIssue? }`;
 * it never rejects, and the child is gone when it resolves.
 */
export function checkPeer({ self, name, peer, dial = dialCheck, timeoutMs = CHECK_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let child;
    let link;
    let timer;
    let done = false;
    let stderr = "";
    let version;

    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      link?.end("checked"); // no sessions were ever listed: this only ends its timers
      child?.kill();
      resolve(result);
    };
    /** The far end's own reason first, then what is known of stderr, else the words as they came. */
    const failed = (why, code) => {
      const step = fromReason(why, self, name);
      if (step) return finish({ ok: false, problem: `${why} -> ${step}` });
      const known = fromStderr(stderr, code, name, peer.ssh);
      finish({ ok: false, ...(known ?? { problem: clean(stderr.trim().split("\n").at(-1), LIMITS.error) || why }) });
    };

    try {
      child = dial(self, peer);
    } catch (error) {
      return finish({ ok: false, problem: error.message });
    }
    link = new Link({
      self,
      name,
      peer,
      version: VERSION,
      say: (value) => child.stdin.write(`${JSON.stringify(value)}\n`),
      close: (why) => failed(why),
      changed: () => {},
    });
    child.on("error", (error) => {
      finish({ ok: false, problem: error.code === "ENOENT" ? "no ssh program found on this machine" : error.message });
    });
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk) => {
      if (link.charge(chunk.length)) stderr = (stderr + chunk.toString("utf8", 0, 4_000)).slice(-4_000);
    });
    child.stdout.on("data", lines(
      (value, size, readable) => {
        if (done) return;
        if (readable && value.t === "hello") version = clean(value.version, 40);
        link.line(value, size, readable);
        const { state, theirPolicy } = link.status;
        if (!done && state === "connected") finish({ ok: true, version, theirPolicy });
      },
      () => failed("sent a line without end"),
      LIMITS.line,
    ));
    child.on("close", (code) => {
      failed(link.status.detail || `closed the connection${code ? ` (exit ${code})` : ""}`, code);
    });
    timer = setTimeout(() => failed(link.status.detail || "no answer in time"), timeoutMs);
    link.open(true);
  });
}

/**
 * The `authorized_keys` line that limits a key of `name` to the far end, built from this machine's real
 * paths. Only words that need no quoting go into it: with others there is no line but a reason.
 */
export function forcedCommand(name, configPath, which = findProgram) {
  const word = (file) => file.replaceAll("\\", "/");
  const found = which("node");
  // A bare `node` is what a non-interactive shell looks up; good enough where the full path needs quoting.
  const node = found && isRemotePath(word(found)) ? word(found) : "node";
  const words = [node, word(FAR), "--peer", name];
  if (path.resolve(configPath) !== path.resolve(defaultConfigPath())) words.push("--config", word(path.resolve(configPath)));
  const unsafe = words.find((item) => item !== "--peer" && item !== "--config" && !isRemotePath(item));
  if (unsafe) return { reason: `${unsafe} has spaces or special characters; write the forced command by hand (see SECURITY.md)` };
  return { line: `restrict,command="${words.join(" ")}" ssh-ed25519 PUBLIC_KEY` };
}

/** What the extension says about the helper and the room here, `{ ok, text }`, or why it could not say. */
export async function inspected(inspect) {
  try {
    return await inspect();
  } catch (error) {
    return { ok: false, text: `could not be checked: ${error.message}` };
  }
}

/**
 * The Check of the one saved peer `name`: `{ ok, text, pathIssue? }`. `ops` gives `configPath` and
 * `inspect`. Changes nothing and dials no other peer. A successful handshake has `<name>: ok ` in its text;
 * it says nothing about whether the helper's connection is up, which is told apart.
 */
export async function doctor({ configPath, inspect }, name, { dial, timeoutMs, which = findProgram, nodeVersion = localNode } = {}) {
  const report = [];
  const done = (ok, pathIssue) => ({ ok, text: report.join("\n"), ...(pathIssue ? { pathIssue } : {}) });

  let config;
  try {
    config = loadConfig(configPath)?.config;
  } catch (error) {
    report.push(`${configPath} is not a valid config, so nothing connects: ${error.message}`);
    return done(false);
  }
  const peer = config?.peers[name];
  if (!peer) {
    report.push(`${name}: not saved on this machine, so there is nothing to check. Choose Add machine and save it first.`);
    return done(false);
  }
  if (peer.policy === "disabled") {
    report.push(`${name}: paused here, so it is neither dialled nor let in. To resume, set "They may" again.`);
    return done(true);
  }
  if (!config.enabled) {
    report.push(`${name}: federation is off on this machine, so nothing is dialled or let in. Choose Turn on, then Check.`);
    return done(true);
  }

  const helper = await inspected(inspect);
  let ok = helper.ok;
  if (!helper.ok) report.push(`this machine: ${helper.text}`);
  /** What the helper of this peer last wrote, if anything recent. */
  const status = () => readStatus(stateDir(configPath), name, Date.now());
  const checkVersion = (current) => {
    if (!current?.version || current.version === VERSION) return;
    ok = false;
    report.push(`The helper running here is version ${clean(current.version, 40)}, not ${VERSION}: restart needed.`,
      peer.connect ? "Try Reconnect first. If the helper does not respond, choose Restart helper." : `On ${name}, open ${config.self} and choose Reconnect.`,
      "If versions still differ, restart omp in this session.");
  };
  const nobodyStarts = (theirPolicy) => {
    if (peer.policy !== "reply-only" || theirPolicy !== "reply-only") return;
    ok = false;
    report.push(`Both sides only answer, so nobody can start a message; set "They may" to "Start messages" on one side.`);
  };

  if (!peer.connect) {
    const current = status();
    report.push(
      current?.state === "connected" ? `${name}: connected (${current.sessions} sessions).` : `${name}: no incoming connection.`,
      `To test SSH on ${name}, open /federation, choose ${config.self} and select Check.`,
    );
    nobodyStarts(current?.theirPolicy);
    checkVersion(current);
    const { line, reason } = forcedCommand(name, configPath, which);
    return { ...done(ok), keyLine: line ?? reason };
  }

  const node = await nodeVersion(which);
  if (!node || !newEnough(node)) {
    ok = false;
    report.push(`node: ${node ? `${node} is too old` : "none that runs on PATH"} here; the helper needs Node 22.18 or newer. Install it, then restart omp.`);
  }
  const result = await checkPeer({ self: config.self, name, peer, dial, timeoutMs });
  // Read after the dial: that was our own, the helper may still sit out the pause after an earlier refusal.
  const current = status();
  checkVersion(current);
  if (!result.ok) {
    report.push(`${name}: FAILED: ${result.problem}`);
    if (current?.state === "closed") {
      report.push(`The helper waits before it dials again; after fixing this, open ${name} in /federation and choose Reconnect.`);
    }
    return done(false, result.pathIssue);
  }

  report.push(`${name}: ok (version ${result.version || "unknown"}; there it lets us ${result.theirPolicy === "trusted" ? "start messages" : "only answer"})`);
  if (result.version !== VERSION) {
    ok = false;
    report.push(`Its version differs from ${VERSION} here: install the same release on both and restart omp on each.`);
  }
  nobodyStarts(result.theirPolicy);
  if (!current) {
    report.push(`connection: not up yet. The helper connects while a session is open here; open ${name} in /federation and choose Reconnect to start it now.`);
  } else if (current.state === "connected") report.push(`connection: up (sessions shown here: ${current.sessions}).`);
  else if (current.state === "closed") {
    ok = false;
    report.push(`connection: down. The helper waits to retry after '${clean(current.detail, LIMITS.error)}'; open ${name} in /federation and choose Reconnect to dial now.`);
  } else report.push("connection: the helper is connecting now.");
  return done(ok);
}
