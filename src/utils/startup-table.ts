import type { Source } from "../config/live.js";
import type { SourceConfig } from "../types/config.js";
import { getDefaultPortForType } from "../connectors/databases.js";
import { parseConnectionInfoFromDSN } from "./dsn-obfuscate.js";
import { redactDuckdbTarget } from "./duckdb-dsn.js";

/**
 * Information about a source and its tools for display
 */
export interface SourceDisplayInfo {
  id: string;
  type: string;
  host: string;
  database: string;
  isDemo: boolean;
  tools: string[];
}

/**
 * Unicode box drawing characters
 */
const BOX = {
  topLeft: "┌",
  topRight: "┐",
  bottomLeft: "└",
  bottomRight: "┘",
  horizontal: "─",
  vertical: "│",
  leftT: "├",
  rightT: "┤",
  bullet: "•",
};

/**
 * Parse host and database from source config
 */
function parseHostAndDatabase(source: SourceConfig): { host: string; database: string } {
  // If DSN is provided, use the proper DSN parser
  if (source.dsn) {
    const parsed = parseConnectionInfoFromDSN(source.dsn);
    if (parsed) {
      // For SQLite, there's no host - just show the database path
      if (parsed.type === "sqlite") {
        return { host: "", database: parsed.database || ":memory:" };
      }
      // For other databases, construct host:port string
      if (!parsed.host) {
        return { host: "", database: parsed.database || "" };
      }
      const port = parsed.port ?? getDefaultPortForType(parsed.type!);
      const host = port ? `${parsed.host}:${port}` : parsed.host;
      return { host, database: parsed.database || "" };
    }
    return { host: "unknown", database: "" };
  }

  // Otherwise use individual connection params
  const host = source.host
    ? source.port
      ? `${source.host}:${source.port}`
      : source.host
    : "";
  // A DuckDB remote target can carry credentials of its own.
  const database =
    source.type === "duckdb" && source.database ? redactDuckdbTarget(source.database) : source.database || "";

  return { host, database };
}

/**
 * Generate a horizontal line of specified width
 */
function horizontalLine(width: number, left: string, right: string): string {
  return left + BOX.horizontal.repeat(width - 2) + right;
}

/**
 * Pad or truncate a string to fit a specific width
 */
function fitString(str: string, width: number): string {
  if (str.length > width) {
    return str.slice(0, width - 1) + "…";
  }
  return str.padEnd(width);
}

/**
 * Format host and database into a single string
 */
export function formatHostDatabase(host: string, database: string): string {
  return host
    ? database ? `${host}/${database}` : host
    : database || "";
}

const COLUMNS: { minWidth: number; format: (source: SourceDisplayInfo) => string }[] = [
  { minWidth: 20, format: ({ id, type }) => `${id} (${type})` },
  { minWidth: 24, format: ({ host, database }) => formatHostDatabase(host, database) },
  { minWidth: 10, format: ({ isDemo }) => (isDemo ? "DEMO" : "") },
];

/**
 * Generate the startup table showing sources and their tools
 */
export function generateStartupTable(sources: SourceDisplayInfo[]): string {
  if (sources.length === 0) {
    return "";
  }

  const rows = sources.map((source) => COLUMNS.map((column) => column.format(source)));
  const widths = COLUMNS.map(({ minWidth }, i) =>
    Math.max(minWidth, ...rows.map((row) => row[i].length))
  );
  const headers = rows.map((row) =>
    row.map((cell, i) => cell.padEnd(widths[i])).join(` ${BOX.vertical} `)
  );

  const contentWidth = headers[0].length;
  const totalWidth = contentWidth + 4; // One border and one space on each side.
  const separator = horizontalLine(totalWidth, BOX.leftT, BOX.rightT);
  const lines = [horizontalLine(totalWidth, BOX.topLeft, BOX.topRight)];

  for (const [i, source] of sources.entries()) {
    if (i > 0) lines.push(separator);
    lines.push(`${BOX.vertical} ${headers[i]} ${BOX.vertical}`, separator);
    for (const tool of source.tools) {
      const label = fitString(`  ${BOX.bullet} ${tool}`, contentWidth);
      lines.push(`${BOX.vertical} ${label} ${BOX.vertical}`);
    }
  }

  lines.push(horizontalLine(totalWidth, BOX.bottomLeft, BOX.bottomRight));
  return lines.join("\n");
}

/**
 * Build SourceDisplayInfo from source configs and tool names
 */
export function buildSourceDisplayInfo(
  sources: Iterable<Source>,
  getToolsForSource: (sourceId: string) => string[],
  isDemo: boolean
): SourceDisplayInfo[] {
  return Array.from(sources, ({ config: source, type }) => {
    const { host, database } = parseHostAndDatabase(source);

    return {
      id: source.id,
      type,
      host,
      database,
      isDemo,
      tools: getToolsForSource(source.id),
    };
  });
}
