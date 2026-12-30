// Nothing here starts ssh.

import assert from "node:assert/strict";
import { test } from "node:test";
import { sshArgs, sshPath } from "../src/ssh.mjs";

/** The `-o` options, and what follows `--`. */
function split(args) {
  const end = args.indexOf("--");
  const options = args.slice(0, end).flatMap((arg, i) => (args[i - 1] === "-o" ? [arg] : []));
  return { options, rest: args.slice(end + 1) };
}

test("ssh asks nothing, trusts no new host key and forwards nothing", () => {
  const args = sshArgs("desktop", { ssh: "server" });
  const { options } = split(args);
  for (const option of [
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    "UpdateHostKeys=no",
    "ClearAllForwardings=yes",
    "ControlMaster=no",
    "ControlPath=none",
    "RemoteCommand=none",
  ]) {
    assert.ok(options.includes(option), option);
  }
  for (const flag of ["-T", "-a", "-x"]) assert.ok(args.indexOf(flag) < args.indexOf("--"), flag);
});

test("after -- come the target and the far end with the caller's name", () => {
  assert.deepEqual(split(sshArgs("desktop", { ssh: "server" })).rest, [
    "server", "node", ".omp/plugins/node_modules/omp-federation/bin/far.mjs", "--peer", "desktop",
  ]);
  const own = { ssh: "me@server", node: "/opt/node/bin/node", helper: "/tmp/fed/far.mjs" };
  assert.deepEqual(split(sshArgs("laptop", own)).rest, ["me@server", "/opt/node/bin/node", "/tmp/fed/far.mjs", "--peer", "laptop"]);
});

test("nothing that a remote shell or ssh could read as more than a word gets into the command", () => {
  const bad = [
    ["desktop", {}],
    ["desktop", { ssh: "-oProxyCommand=x" }],
    ["desktop", { ssh: "server x" }],
    ["desktop", { ssh: "server", node: "node; x" }],
    ["desktop", { ssh: "server", helper: "far.mjs && x" }],
    ["desktop", { ssh: "server", helper: "" }],
    ["desktop;x", { ssh: "server" }],
    ["--far", { ssh: "server" }],
  ];
  for (const [self, peer] of bad) assert.throws(() => sshArgs(self, peer), /Not a safe SSH command/, JSON.stringify([self, peer]));
});

test("on Windows the system's own ssh, elsewhere the one on PATH", () => {
  assert.equal(sshPath("linux", {}), "ssh");
  assert.equal(sshPath("darwin", { SystemRoot: "/x" }), "ssh");
  assert.equal(sshPath("win32", { SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\OpenSSH\\ssh.exe");
  for (const env of [{}, { SystemRoot: "" }, { SystemRoot: "tools" }]) {
    assert.equal(sshPath("win32", env), "C:\\Windows\\System32\\OpenSSH\\ssh.exe", JSON.stringify(env));
  }
});
