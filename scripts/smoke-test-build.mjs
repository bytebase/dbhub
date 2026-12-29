#!/usr/bin/env node

// Post-build smoke test: verify that the bundled dist/ output can import
// each connector module without "Dynamic require of X is not supported"
// errors. This catches cases where tsup accidentally bundles CJS driver
// internals into ESM chunks.
//
// Run: node scripts/smoke-test-build.mjs

import { readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { tsImport } from "tsx/esm/api";

const distDir = join(import.meta.dirname, "..", "dist");

// Only load the definitions through tsx. Import the built chunks with plain Node.
const { CONNECTOR_TYPES } = await tsImport("../src/connectors/databases.ts", import.meta.url);
const files = await readdir(distDir);
const connectorFiles = [...CONNECTOR_TYPES, "demo-loader"].map((name) => {
  const file = files.find((f) => f.startsWith(`${name}-`) && f.endsWith(".js"));
  if (!file) throw new Error(`Missing ${name} chunk in dist/`);
  return file;
});

let passed = 0;
let failed = 0;

for (const file of connectorFiles) {
  const url = pathToFileURL(join(distDir, file)).href;
  try {
    await import(url);
    console.log(`  OK  ${file}`);
    passed++;
  } catch (err) {
    if (err.message?.includes("Dynamic require")) {
      console.error(`  FAIL  ${file}: ${err.message.split("\n")[0]}`);
      failed++;
    } else if (err.code === "ERR_MODULE_NOT_FOUND") {
      // Driver package not installed — expected in CI/minimal installs
      console.log(`  SKIP  ${file} (driver not installed)`);
      passed++;
    } else {
      // Other errors (e.g. missing config) are fine — we only care about
      // bundling errors that happen at import time
      console.log(`  OK  ${file} (runtime error ignored: ${err.message?.split("\n")[0]})`);
      passed++;
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed, ${connectorFiles.length} total`);
if (failed > 0) {
  process.exit(1);
}
