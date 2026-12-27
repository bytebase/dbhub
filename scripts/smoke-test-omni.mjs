// Exercise classification in the built server without a running database.
// Lazy sources still prepare their custom tool annotations at startup.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const entry = resolve(process.argv[2] ?? "dist/index.js");
const cwd = mkdtempSync(join(tmpdir(), "dbhub-omni-"));
const config = join(cwd, "dbhub.toml");
const client = new Client({ name: "omni-smoke", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry, "--transport", "stdio", "--config", config],
  cwd,
  stderr: "pipe",
});
let stderr = "";
transport.stderr.on("data", (data) => { stderr += data; });
try {
  writeFileSync(config, `
[[sources]]
id = "mysql"
dsn = "mysql://user:pass@localhost/test"
lazy = true

[[sources]]
id = "maria"
dsn = "mariadb://user:pass@localhost/test"
lazy = true

[[tools]]
name = "mysql_plan"
source = "mysql"
description = "Plan"
statement = "EXPLAIN ANALYZE SELECT 1"

[[tools]]
name = "maria_plan"
source = "maria"
description = "Plan"
statement = "ANALYZE FORMAT=JSON SELECT 1"

[[tools]]
name = "maria_write"
source = "maria"
description = "Write"
statement = "ANALYZE UPDATE t SET x=1"
`);
  await client.connect(transport);
  const { tools } = await client.listTools();
  const hint = (name) => tools.find((t) => t.name === name)?.annotations?.readOnlyHint;
  assert.equal(hint("mysql_plan"), true);
  assert.equal(hint("maria_plan"), true);
  assert.equal(hint("maria_write"), false);
  console.log("Omni parsed MySQL and MariaDB in the packaged server");
} catch (error) {
  console.error(stderr);
  throw error;
} finally {
  await client.close();
  rmSync(cwd, { recursive: true, force: true });
}
