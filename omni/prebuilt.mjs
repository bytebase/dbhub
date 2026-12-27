// Unit-test distribution only. The checksum comes from the checkout, never
// from the release server. An archive has a permanent name for older branches.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, zipSync } from "fflate";

const files = ["adapter.wasm", "wasm_exec.cjs", "NOTICES"];
const pinFile = join(import.meta.dirname, "prebuilt.json");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const basename = (hash) => `omni-${hash}.zip`;

export async function download(inputs, output, request = fetch) {
  const pin = JSON.parse(readFileSync(pinFile, "utf8"));
  if (inputs !== pin.inputs) {
    console.warn("The parser sources differ from the pinned CI build.");
    return false;
  }

  const url =
    "https://github.com/bytebase/dbhub/releases/download/omni-assets/" + basename(pin.sha256);
  console.log("Downloading the pinned Omni parser for unit tests.");
  const response = await request(url, { signal: AbortSignal.timeout(60000) });
  if (response.status === 404) {
    console.warn("The Omni parser has not been uploaded yet. Run the Omni workflow on main.");
    return false;
  }
  if (!response.ok) throw new Error(`Cannot download ${url} (HTTP ${response.status}).`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256(bytes) !== pin.sha256) throw new Error("Omni archive checksum mismatch.");

  const assets = unzipSync(bytes);
  if (files.some((file) => !assets[file]?.length)) throw new Error("Incomplete Omni archive.");
  mkdirSync(output, { recursive: true });
  for (const file of files) writeFileSync(join(output, file), assets[file]);
  return true;
}

// Run after a source build. CI compares its output to the reviewed pin.
if (process.argv[1] === import.meta.filename) {
  const build = join(import.meta.dirname, "build");
  const inputs = readFileSync(join(build, "inputs.sha256"), "utf8");
  const assets = Object.fromEntries(files.map((file) => [file, readFileSync(join(build, file))]));
  // ZIP timestamps are local time. Use a constant date and stable file order.
  const archive = zipSync(assets, { mtime: new Date(2000, 0, 1) });
  const hash = sha256(archive);
  const pin = JSON.stringify({ inputs, sha256: hash }, null, 2) + "\n";
  if (process.argv.includes("--update")) writeFileSync(pinFile, pin);
  if (readFileSync(pinFile, "utf8").replaceAll("\r\n", "\n") !== pin) {
    throw new Error(
      "Omni build changed. Review the changes and run node omni/prebuilt.mjs --update."
    );
  }
  writeFileSync(join(build, basename(hash)), archive);
  console.log(basename(hash));
}
