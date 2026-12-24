import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../docs/", import.meta.url));
// Skip the searchable /docs section and directories that don't contain site pages.
const excluded = new Set(["docs", "images", "plans", "snippets"]);

for (const file of readdirSync(root, { recursive: true })) {
  if (!/\.mdx?$/i.test(file) || file === "README.md" || excluded.has(file.split(sep)[0])) continue;

  const content = readFileSync(join(root, file), "utf8");
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  try {
    if (!frontmatter || parse(frontmatter[1])?.searchable !== false) {
      throw new Error("Add searchable: false to the frontmatter of pages outside /docs/.");
    }
  } catch (error) {
    console.error(`docs/${file}: ${error.message}`);
    process.exitCode = 1;
  }
}
