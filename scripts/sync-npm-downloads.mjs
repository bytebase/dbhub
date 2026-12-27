import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderChart } from "./sync-npm-downloads-chart.mjs";

const { results } = JSON.parse(
  readFileSync(new URL("../benchmarks/token-definitions/results.json", import.meta.url), "utf8")
);

// Wait until the 22nd UTC so npm has a full day to publish counts for the 20th.
export function downloadWindow(now = new Date()) {
  const month = now.getUTCMonth() - (now.getUTCDate() < 22 ? 1 : 0);
  const date = (day) =>
    new Date(Date.UTC(now.getUTCFullYear(), month, day)).toISOString().slice(0, 10);
  return { start: date(20 - 29), end: date(20) };
}

async function getDownloads(pkg, { start, end }, request) {
  const url = `https://api.npmjs.org/downloads/point/${start}:${end}/${pkg}`;
  const response = await request(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  const data = await response.json();
  if (
    data.package !== pkg ||
    data.start !== start ||
    data.end !== end ||
    !Number.isSafeInteger(data.downloads) ||
    data.downloads <= 0
  ) {
    throw new Error(`Unexpected npm data for ${url}`);
  }
  return data.downloads;
}

function replaceOnce(text, pattern, replacement) {
  if (text.match(pattern)?.length !== 1) {
    throw new Error(`Expected exactly one match for ${pattern}`);
  }
  return text.replace(pattern, replacement);
}

export async function updateComparison(
  readme,
  home,
  intro,
  period = downloadWindow(),
  request = fetch
) {
  const dbhub = await getDownloads("@bytebase/dbhub", period, request);
  const toolbox = await getDownloads("@toolbox-sdk/server", period, request);
  const { start, end } = period;
  const date = new Date(end).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const dbhubTotal = dbhub.toLocaleString("en-US");
  const toolboxTotal = toolbox.toLocaleString("en-US");
  const ratio = dbhub / toolbox;
  const multiple = Number(ratio.toFixed(ratio >= 10 ? 0 : 1));
  const tokens = [results.dbhub.tokens, results.toolbox.tokens];
  const reduction = Math.round((1 - tokens[0] / tokens[1]) * 100);
  const charts = {
    tokens: {
      headline: `${reduction}%`,
      caption: "fewer tool-definition",
      unit: "tokens",
      values: tokens,
      title: `DBHub uses ${reduction}% fewer tool-definition tokens (${tokens[0].toLocaleString("en-US")} vs. ${tokens[1].toLocaleString("en-US")} for MCP Toolbox).`,
    },
    downloads: {
      headline: multiple > 1 ? `${multiple}×` : "30",
      caption: multiple > 1 ? "as many" : "days of",
      unit: "npm downloads",
      values: [dbhub, toolbox],
      title: `DBHub had ${dbhubTotal} npm downloads vs. ${toolboxTotal} for MCP Toolbox in the 30 days ending ${date}.`,
    },
  };
  const images = {};
  for (const [metric, chart] of Object.entries(charts)) {
    const path = `docs/images/comparison-${metric}`;
    images[`${path}-light.svg`] = renderChart(chart, false);
    images[`${path}-dark.svg`] = renderChart(chart, true);
    readme = replaceOnce(
      readme,
      new RegExp(`(<img src="${path}-light\\.svg" [^>]*alt=")[^"]*"`, "g"),
      `$1${chart.title}"`
    );
    // The introduction shows the same SVGs, one per theme.
    for (const theme of ["light", "dark"]) {
      intro = replaceOnce(
        intro,
        new RegExp(`(<img src="/images/comparison-${metric}-${theme}\\.svg" alt=")[^"]*"`, "g"),
        `$1${chart.title}"`
      );
    }
  }
  const component = `<Comparison start="${start}" end="${end}" dbhub={${dbhub}} toolbox={${toolbox}} />`;
  return {
    images,
    readme,
    home: replaceOnce(home, /<Comparison\s+[^>]*\/>/g, component),
    intro,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const readme = new URL("../README.md", import.meta.url);
  const home = new URL("../docs/index.mdx", import.meta.url);
  const intro = new URL("../docs/docs/introduction.mdx", import.meta.url);
  const updated = await updateComparison(
    readFileSync(readme, "utf8"),
    readFileSync(home, "utf8"),
    readFileSync(intro, "utf8")
  );
  for (const [path, svg] of Object.entries(updated.images)) {
    writeFileSync(new URL(`../${path}`, import.meta.url), svg);
  }
  writeFileSync(readme, updated.readme);
  writeFileSync(home, updated.home);
  writeFileSync(intro, updated.intro);
}
