#!/usr/bin/env node

import { cliInfoOutput } from "./config/cli-info.js";
import { main, SERVER_VERSION } from "./server.js";

const info = cliInfoOutput(process.argv.slice(2), SERVER_VERSION);
if (info !== null) {
  process.stdout.write(info);
  process.exit(0);
}

await main();
