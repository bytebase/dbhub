// The plugin hosts read these files directly from git. The MCP Registry
// publishes server.json based on its version. The MCPB build stamps its
// own manifest from package.json.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.join(import.meta.dirname, "..");
const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

function setVersion(manifest) {
  manifest.version = version;
}

function pinServer(mcp, file) {
  const args = mcp.mcpServers.dbhub.args;
  const index = args.findIndex((arg) => arg.startsWith("@bytebase/dbhub@"));
  if (index === -1) throw new Error(`${file}: could not find '@bytebase/dbhub@<version>' in args`);
  args[index] = `@bytebase/dbhub@${version}`;
}

function updateRegistry(server, file) {
  server.version = version;
  const npmPackage = server.packages.find((pkg) => pkg.identifier === "@bytebase/dbhub");
  if (!npmPackage) throw new Error(`${file}: could not find the '@bytebase/dbhub' package entry`);
  npmPackage.version = version;
}

const targets = {
  "plugin/.claude-plugin/plugin.json": setVersion,
  "plugin/.codex-plugin/plugin.json": setVersion,
  "plugin/package.json": setVersion,
  "plugin/.mcp.json": pinServer,
  "plugin/mcp.codex.json": pinServer,
  "server.json": updateRegistry,
};

for (const [file, update] of Object.entries(targets)) {
  const filePath = path.join(repoRoot, file);
  const original = fs.readFileSync(filePath, "utf8");
  const data = JSON.parse(original);
  update(data, file);
  const updated = JSON.stringify(data, null, 2) + "\n";
  if (updated !== original) {
    fs.writeFileSync(filePath, updated);
    console.log(`Synced version ${version} into ${file}`);
  }
}

// Only the version hook includes the files in the release commit.
if (process.argv.includes("--stage")) {
  execFileSync("git", ["add", "--", ...Object.keys(targets)], { cwd: repoRoot });
}
