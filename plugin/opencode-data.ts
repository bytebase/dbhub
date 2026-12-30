import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface OpenCodePluginSkill {
  id: string;
  name: string;
  description?: string;
  path: string;
  content: string;
}

export interface OpenCodePluginData {
  version: string;
  configPath: string;
  mcp: {
    type: "local";
    command: string[];
    environment?: Record<string, string>;
    timeout: { startup: number };
  };
  skills: OpenCodePluginSkill[];
}

const SKILL_SPECS = [
  { dir: "setup", id: "dbhub-setup", name: "DBHub Setup" },
  { dir: "explore", id: "dbhub-explore", name: "DBHub Explore" },
] as const;

function readSkill(root: string, dir: string): Pick<OpenCodePluginSkill, "description" | "path" | "content"> {
  const skillPath = path.join(root, "skills", dir, "SKILL.md");
  const raw = fs.readFileSync(skillPath, "utf-8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n\s*/.exec(raw);
  if (!frontmatter) {
    return { path: skillPath, content: raw };
  }
  const description = /^description:\s*(.+?)\s*$/m.exec(frontmatter[1])?.[1];
  return {
    description,
    path: skillPath,
    content: raw.slice(frontmatter[0].length),
  };
}

export function readOpenCodePluginData(
  root = path.dirname(fileURLToPath(import.meta.url)),
  env = process.env,
): OpenCodePluginData {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8")) as {
    version: string;
  };
  const configPath = path.join(root, "dbhub.toml");
  const dsn = env.DBHUB_DSN;
  const skills = SKILL_SPECS.map(({ dir, id, name }) => ({
    id,
    name,
    ...readSkill(root, dir),
  }));

  return {
    version: pkg.version,
    configPath,
    mcp: {
      type: "local",
      command: [
        "npx",
        "-y",
        `@bytebase/dbhub@${pkg.version}`,
        "--transport",
        "stdio",
        "--config",
        configPath,
      ],
      ...(dsn ? { environment: { DBHUB_DSN: dsn } } : {}),
      timeout: { startup: 120_000 },
    },
    skills,
  };
}
