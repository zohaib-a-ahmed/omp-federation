#!/usr/bin/env node
// The dialled helper, started by ssh: node bin/far.mjs --peer <name> [--config <file>]

import { createWriteStream } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { defaultConfigPath, isName } from "../src/config.mjs";
import { startFar } from "../src/far.mjs";

const { values } = parseArgs({ options: { peer: { type: "string" }, config: { type: "string" } } });
if (!isName(values.peer)) {
  console.error("usage: node bin/far.mjs --peer <name> [--config <file>]");
  process.exit(2);
}
// On Windows, Node writes to a pipe on stdout synchronously: a dialler that stops reading would stop every
// timer here. A file stream writes through the thread pool, so what waits in it is seen and limited.
const output = process.platform === "win32" ? createWriteStream(null, { fd: 1, autoClose: false }) : undefined;
const far = startFar({ configPath: values.config ? path.resolve(values.config) : defaultConfigPath(), peer: values.peer, output });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => far.stop("stopped there"));
