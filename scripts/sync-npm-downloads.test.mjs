import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { downloadWindow, updateComparison } from "./sync-npm-downloads.mjs";

const period = { start: "2026-11-21", end: "2026-12-20" };
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const home = readFileSync(new URL("../docs/index.mdx", import.meta.url), "utf8");
const intro = readFileSync(new URL("../docs/docs/introduction.mdx", import.meta.url), "utf8");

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

test("every surface uses the same counts, dates and packages, even if Toolbox leads", async () => {
  const updated = await updateComparison(readme, home, intro, period, mockNpm);
  // The monthly refresh should only change chart alt text in the README and the introduction.
  const withoutAlt = (text) => text.replace(/alt="[^"]*"/g, "");
  assert.equal(withoutAlt(updated.readme), withoutAlt(readme));
  assert.equal(withoutAlt(updated.intro), withoutAlt(intro));
  const downloadsAlt =
    /alt="DBHub had 1,234 npm downloads vs. 5,678 for MCP Toolbox in the 30 days ending Dec 20, 2026\."/g;
  assert.equal(updated.readme.match(downloadsAlt)?.length, 1);
  // The introduction has one image per theme.
  assert.equal(updated.intro.match(downloadsAlt)?.length, 2);
  for (const theme of ["light", "dark"]) {
    const svg = updated.images[`docs/images/comparison-downloads-${theme}.svg`];
    assert.match(svg, />1,234<\/text>/);
    assert.match(svg, />5,678<\/text>/);
    assert.match(svg, />days of</);
    assert.doesNotMatch(svg, /as many/);
  }
  assert.ok(
    updated.home.includes(
      '<Comparison start="2026-11-21" end="2026-12-20" dbhub={1234} toolbox={5678} />'
    )
  );
  assert.deepEqual(
    await updateComparison(updated.readme, updated.home, updated.intro, period, mockNpm),
    updated
  );
});

test("the README, the introduction and all four SVGs match the landing page snapshot", async () => {
  const [, start, end, dbhub, toolbox] = home.match(
    /<Comparison start="([\d-]+)" end="([\d-]+)" dbhub=\{(\d+)\} toolbox=\{(\d+)\}/
  );
  const request = (url) => {
    const pkg = url.split("/").slice(-2).join("/");
    return Response.json({
      package: pkg,
      start,
      end,
      downloads: Number(pkg === "@bytebase/dbhub" ? dbhub : toolbox),
    });
  };
  const expected = await updateComparison(readme, home, intro, { start, end }, request);
  assert.equal(readme, expected.readme);
  assert.equal(intro, expected.intro);
  assert.equal(Object.keys(expected.images).length, 4);
  for (const [path, svg] of Object.entries(expected.images)) {
    assert.ok(readme.includes(path), `Missing ${path} in README`);
    assert.ok(intro.includes(path.replace(/^docs/, "")), `Missing ${path} in the introduction`);
    assert.equal(
      readFileSync(new URL(`../${path}`, import.meta.url), "utf8"),
      svg,
      `Stale ${path}`
    );
  }
});

test("the download headline and segments follow the ratio", async () => {
  const updated = await updateComparison(readme, home, intro, period, async (url) => {
    const data = await mockNpm(url).json();
    data.downloads = url.endsWith("/dbhub") ? 1240 : 100;
    return Response.json(data);
  });
  const svg = updated.images["docs/images/comparison-downloads-light.svg"];
  assert.match(svg, />12×<\/text>/);
  assert.equal(svg.match(/rx="3"/g).length, 12);
  assert.match(svg, /width="25.16" height="20" fill="#5e5e68"/);
});

test("rejects failed, incomplete, or mismatched npm responses", async () => {
  await assert.rejects(
    updateComparison(readme, home, intro, period, () => new Response(null, { status: 503 })),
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
    await assert.rejects(
      updateComparison(readme, home, intro, period, request),
      /Unexpected npm data/
    );
  }
});

test("refuses to overwrite missing or ambiguous comparison blocks", async () => {
  await assert.rejects(updateComparison("", home, intro, period, mockNpm), /exactly one/);
  await assert.rejects(
    updateComparison(readme, home + home, intro, period, mockNpm),
    /exactly one/
  );
  await assert.rejects(updateComparison(readme, home, "", period, mockNpm), /exactly one/);
});
