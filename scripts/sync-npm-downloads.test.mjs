import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { downloadWindow, updateComparison } from "./sync-npm-downloads.mjs";

const period = { start: "2026-11-21", end: "2026-12-20" };
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const home = readFileSync(new URL("../docs/index.mdx", import.meta.url), "utf8");

function mockNpm(url) {
  const pkg = url.split("/").slice(-2).join("/");
  const downloads = { "@bytebase/dbhub": 1234, "@toolbox-sdk/server": 5678 }[pkg];
  return Response.json({ ...period, package: pkg, downloads });
}

test("the 30-day window rolls over on the 22nd UTC across years and leap days", () => {
  assert.deepEqual(downloadWindow(new Date("2027-01-21T23:59:59Z")), period);
  assert.deepEqual(downloadWindow(new Date("2027-01-22T00:00:00Z")), {
    start: "2026-12-22",
    end: "2027-01-20",
  });
  assert.deepEqual(downloadWindow(new Date("2028-03-22")), {
    start: "2028-02-20",
    end: "2028-03-20",
  });
});

test("both surfaces use the same counts, dates and packages, even if Toolbox leads", async () => {
  const updated = await updateComparison(readme, home, period, mockNpm);
  const source = "https://api.npmjs.org/downloads/point/2026-11-21:2026-12-20";
  assert.ok(
    updated.readme.includes(
      `| npm downloads (30 days ending Dec 20, 2026) | [**1,234**](${source}/@bytebase/dbhub) | [5,678](${source}/@toolbox-sdk/server) |`
    )
  );
  assert.ok(
    updated.home.includes(
      '<Comparison start="2026-11-21" end="2026-12-20" dbhub={1234} toolbox={5678} />'
    )
  );
  assert.deepEqual(await updateComparison(updated.readme, updated.home, period, mockNpm), updated);
});

test("rejects failed, incomplete, or mismatched npm responses", async () => {
  await assert.rejects(
    updateComparison(readme, home, period, () => new Response(null, { status: 503 })),
    /503/
  );
  for (const invalid of [
    { end: "2026-12-19" },
    { package: "other" },
    { downloads: 0 },
    { downloads: "123" },
  ]) {
    const request = async (url) => {
      const response = mockNpm(url);
      if (url.endsWith("/dbhub")) return response;
      return Response.json({ ...(await response.json()), ...invalid });
    };
    await assert.rejects(updateComparison(readme, home, period, request), /Unexpected npm data/);
  }
});

test("refuses to overwrite missing or ambiguous comparison blocks", async () => {
  await assert.rejects(updateComparison("", home, period, mockNpm), /exactly one/);
  await assert.rejects(updateComparison(readme, home + home, period, mockNpm), /exactly one/);
});
