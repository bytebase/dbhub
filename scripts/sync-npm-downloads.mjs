import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
  return { url, count: data.downloads };
}

function replaceOnce(text, pattern, replacement) {
  if (text.match(pattern)?.length !== 1) {
    throw new Error(`Expected exactly one match for ${pattern}`);
  }
  return text.replace(pattern, replacement);
}

export async function updateComparison(readme, home, period = downloadWindow(), request = fetch) {
  const dbhub = await getDownloads("@bytebase/dbhub", period, request);
  const toolbox = await getDownloads("@toolbox-sdk/server", period, request);
  const { start, end } = period;
  const date = new Date(end).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const row = `| npm downloads (30 days ending ${date}) | [**${dbhub.count.toLocaleString("en-US")}**](${dbhub.url}) | [${toolbox.count.toLocaleString("en-US")}](${toolbox.url}) |`;
  const chart = `<Comparison start="${start}" end="${end}" dbhub={${dbhub.count}} toolbox={${toolbox.count}} />`;
  return {
    readme: replaceOnce(readme, /^\| npm downloads \(30 days ending .*$/gm, row),
    home: replaceOnce(home, /<Comparison\s+[^>]*\/>/g, chart),
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const readme = new URL("../README.md", import.meta.url);
  const home = new URL("../docs/index.mdx", import.meta.url);
  const updated = await updateComparison(readFileSync(readme, "utf8"), readFileSync(home, "utf8"));
  writeFileSync(readme, updated.readme);
  writeFileSync(home, updated.home);
}
