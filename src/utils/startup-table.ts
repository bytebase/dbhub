import type { Source } from "../config/live.js";
import { bracketIPv6, decodedQuery } from "./safe-url.js";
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

function parseHostAndDatabase({ config, type }: Source): { host: string; database: string } {
  const { dsn } = config;
  const info = dsn ? parseConnectionInfoFromDSN(dsn) : config;
  if (!info) return { host: "unknown", database: "" };

  const { host = "", database = "" } = info;
  if (type === "sqlite") return { host: "", database: database || ":memory:" };
  if (type === "duckdb") return { host: "", database: dsn ? database : redactDuckdbTarget(database) };

  // A seed list already labels each port. SRV records supply their own ports.
  if (!host || (type === "mongodb" && (host.includes(",") || dsn?.startsWith("mongodb+srv://")))) {
    return { host, database };
  }
  const sslmode = type === "clickhouse" && dsn ? decodedQuery(dsn).getAll("sslmode").at(-1) : config.sslmode;
  const port = info.port ?? getDefaultPortForType(type, sslmode);
  return { host: port ? `${bracketIPv6(host)}:${port}` : host, database };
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
  return Array.from(sources, (source) => {
    const { config: { id }, type } = source;
    const { host, database } = parseHostAndDatabase(source);

    return {
      id,
      type,
      host,
      database,
      isDemo,
      tools: getToolsForSource(id),
    };
  });
}
