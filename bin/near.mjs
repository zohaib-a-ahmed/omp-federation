#!/usr/bin/env node
// node bin/near.mjs [--config <file>] [--expected-room <dir>]
// The optional guard rejects a changed room; it never selects a room.

import path from "node:path";
import { parseArgs } from "node:util";
import { defaultConfigPath } from "../src/config.mjs";
import { startNear } from "../src/near.mjs";

const { values } = parseArgs({ options: { config: { type: "string" }, "expected-room": { type: "string" } } });
const near = startNear({
  configPath: values.config ? path.resolve(values.config) : defaultConfigPath(),
  expectedRoom: values["expected-room"],
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => near.stop(`stopped by ${signal}`));
