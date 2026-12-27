import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { download } from "./prebuilt.mjs";

const { inputs, sha256 } = JSON.parse(readFileSync(new URL("prebuilt.json", import.meta.url)));
const build = join(import.meta.dirname, "build");
const name = `omni-${sha256}.zip`;
const archive = readFileSync(join(build, name));

test("installs the verified CI build and rejects altered or stale builds", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omni-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "assets");
  assert.equal(await download("edited sources", output, assert.fail), false);
  const damaged = Buffer.from(archive);
  damaged[0] ^= 1;
  await assert.rejects(
    download(inputs, output, async () => new Response(damaged)),
    /checksum mismatch/
  );
  assert.equal(existsSync(output), false);

  const installed = await download(inputs, output, async (url) => {
    assert.equal(url, "https://github.com/bytebase/dbhub/releases/download/omni-assets/" + name);
    return new Response(archive);
  });
  assert.equal(installed, true);
  for (const file of ["adapter.wasm", "wasm_exec.cjs", "NOTICES"]) {
    assert.deepEqual(readFileSync(join(output, file)), readFileSync(join(build, file)));
  }
});
