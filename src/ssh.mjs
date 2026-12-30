// How the far end is started on another machine: one ssh, no local shell, fixed options. Host keys are
// never accepted or changed on the way; an unknown one has to be confirmed by hand once.

import { spawn } from "node:child_process";
import path from "node:path";
import { isName, isRemotePath, isSshTarget } from "./config.mjs";

export const DEFAULT_NODE = "node";
/** Relative to the login folder: where every kind of plugin install puts the far end. */
export const DEFAULT_HELPER = ".omp/plugins/node_modules/omp-federation/bin/far.mjs";

const OPTIONS = [
  "BatchMode=yes",
  "ConnectTimeout=10",
  "StrictHostKeyChecking=yes",
  "UpdateHostKeys=no",
  "ClearAllForwardings=yes",
  "ControlMaster=no",
  "ControlPath=none",
  "RemoteCommand=none",
  "LogLevel=ERROR",
].flatMap((option) => ["-o", option]);

/** The ssh program: the one that ships with Windows there, whatever PATH says; else the one on PATH. */
export function sshPath(platform = process.platform, env = process.env) {
  if (platform !== "win32") return "ssh";
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  const windows = root && path.win32.isAbsolute(root) ? root : "C:\\Windows";
  return path.win32.join(windows, "System32", "OpenSSH", "ssh.exe");
}

/** The arguments for ssh. `self` is the name under which the other machine knows this one. */
export function sshArgs(self, { ssh, node = DEFAULT_NODE, helper = DEFAULT_HELPER }) {
  // What follows the target goes to a remote shell unquoted.
  if (!isName(self) || !isSshTarget(ssh) || !isRemotePath(node) || !isRemotePath(helper)) {
    throw new Error("Not a safe SSH command: check self, ssh, node and helper.");
  }
  // `--` also keeps ssh from reading `--peer` as an option of its own.
  return ["-T", "-a", "-x", ...OPTIONS, "--", ssh, node, helper, "--peer", self];
}

export const dialSsh = (self, peer) =>
  spawn(sshPath(), sshArgs(self, peer), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
