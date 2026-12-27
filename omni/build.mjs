// Build-time only. The server loads the resulting files without Go or network access.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cwd = import.meta.dirname;
const output = join(cwd, "build");

// Reuse the same assets across test runs, including offline. Check the
// actual inputs so switching branches also invalidates stale builds.
const stamp = join(output, "inputs.sha256");
const hash = createHash("sha256");
for (const file of readdirSync(cwd).sort()) {
  if (file.endsWith("_test.go")) continue;
  if (file.endsWith(".go") || ["go.mod", "go.sum", "build.mjs"].includes(file)) {
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(join(cwd, file), "utf8").replaceAll("\r\n", "\n"))
      .update("\0");
  }
}
const digest = hash.digest("hex");
function ready() {
  return (
    existsSync(stamp) &&
    readFileSync(stamp, "utf8") === digest &&
    ["adapter.wasm", "wasm_exec.cjs", "NOTICES"].every((file) => existsSync(join(output, file)))
  );
}
if (ready()) process.exit(0);

if (
  spawnSync("go", ["version"], { env: { ...process.env, GOTOOLCHAIN: "local" } }).error?.code ===
  "ENOENT"
) {
  // Only unit tests may fetch a prebuilt parser. CI and release builds
  // compile the checked-out sources. Never use an older parser after edits.
  if (process.argv.includes("--unit")) {
    const { download } = await import("./prebuilt.mjs");
    if (await download(digest, output)) {
      writeFileSync(stamp, digest);
      process.exit(0);
    }
  }
  console.log("Building the bundled Omni parser with Docker (Go is not on PATH).");
  const result = spawnSync(
    "docker",
    ["build", "--target", "omni-assets", "--output", "type=local,dest=omni/build", "."],
    { cwd: join(cwd, ".."), stdio: "inherit" }
  );
  if (result.status !== 0 || !ready()) {
    console.error(
      "Could not build Omni. Start Docker with BuildKit enabled or install Go, then retry."
    );
    process.exit(1);
  }
  process.exit(0);
}

function go(...args) {
  return execFileSync("go", args, {
    cwd,
    env: { ...process.env, GOWORK: "off", CGO_ENABLED: "0", GOOS: "js", GOARCH: "wasm" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

mkdirSync(output, { recursive: true });
go("mod", "download");
go("mod", "verify");
go(
  "build",
  "-mod=readonly",
  "-trimpath",
  "-buildvcs=false",
  "-ldflags=-s -w",
  "-o",
  join(output, "adapter.wasm"),
  "."
);

const goroot = go("env", "GOROOT");
// Go's module cache is read-only. Leave the generated copy writable for rebuilds.
writeFileSync(join(output, "wasm_exec.cjs"), readFileSync(join(goroot, "lib/wasm/wasm_exec.js")));
const notices = [readFileSync(join(goroot, "LICENSE"), "utf8")];
for (const name of ["github.com/bytebase/omni", "google.golang.org/protobuf"]) {
  const { Path, Version, Dir } = JSON.parse(go("list", "-m", "-json", name));
  notices.push(Path + " " + Version + "\n" + readFileSync(join(Dir, "LICENSE"), "utf8"));
}
writeFileSync(join(output, "NOTICES"), notices.join("\n"));
writeFileSync(stamp, digest);
