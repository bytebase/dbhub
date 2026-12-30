import { isDeepStrictEqual } from "node:util";
import { McpServer } from "@modelcontextprotocol/server";
import type { ConfigInput, SourceConfig } from "../types/config.js";
import { buildDSNFromSource } from "./source-dsn.js";
import type { ConnectorManager } from "../connectors/manager.js";
import type { Config, Source } from "./live.js";
import { inferDatabaseType } from "../connectors/databases.js";
import { DUCKDB_DSN_PREFIX, buildDuckdbDSN, parseDuckdbDsn } from "../utils/duckdb-dsn.js";
import { omni } from "../utils/omni-runtime.js";
import { assertPostgresParserLoaded } from "../utils/postgres-sql.js";
import { ToolRegistry } from "../tools/registry.js";
import { buildToolDefinitions, type ToolDefinition } from "../tools/index.js";
import { NO_PRINCIPALS, buildAccessState, type AccessState } from "../access/grants.js";

/**
 * Build a complete configuration from a file, without connecting to anything
 * and without changing anything: each source's connection string, the tool
 * registry and every tool definition, which are then registered on a server
 * that is thrown away. A configuration that gets through this cannot fail
 * later when it is published or when its tools are registered for a client.
 * Throws otherwise.
 *
 * A handler stays bound to the manager preparing it. A source or a
 * tool whose settings are equal to the live one keeps the live object, with
 * its connection; a changed one gets a new object. The comparison is made
 * once, here, and everything after tells changed from unchanged by identity.
 * Tool definitions are always built again, because a built-in tool's name
 * depends on how many sources the file has.
 *
 * The access rules are built here too, against the registry of the same
 * file, so a rule is never checked against the tools of another one, and
 * publishing the configuration publishes them with its tools.
 */
export function prepareConfig(file: ConfigInput, manager: ConnectorManager): Config {
  const live = manager.configIfLive;
  const prepared = prepareSources(file.sources);

  const tools = new ToolRegistry(file, live?.tools);
  const sources = new Map<string, Source>();
  for (const { config, dsn } of prepared) {
    const current = live?.sources.get(config.id);
    const type = tools.getSourceType(config.id)!;
    sources.set(config.id, current && keepsSource(current, config) ? current : { config, type, dsn });
  }

  const access = prepareAccess(file, tools, live);
  const config: Config = { sources, tools, access };
  const definitions = buildToolDefinitions(config, manager);
  assertRegistrable(definitions);
  tools.setDefinitions(definitions);
  return config;
}

/**
 * The access rules of a file. One with no principal has none, unless the
 * live configuration has them: then it gets rules with nobody in them, and
 * HTTP authentication stays on. Access, once present, stays present until
 * restart, so a file saved without its principals, or read while half
 * written, locks HTTP where it would otherwise open it to everyone.
 */
function prepareAccess(file: ConfigInput, tools: ToolRegistry, live?: Config): AccessState | undefined {
  if (file.access) {
    return buildAccessState(file.access, tools, file.operatorTokens ?? []);
  }
  const [unusable] = tools.getToolsNeedingPrincipal();
  if (unusable) {
    throw new Error(
      `Tool '${unusable.name}' on source '${unusable.source}' takes a parameter from the principal, ` +
        `but the file has no [[principals]], so nobody could call it. Add the principals that may, or remove the tool.`
    );
  }
  return live?.access ? NO_PRINCIPALS : undefined;
}

/**
 * Build each source's connection string, which is where settings that cannot
 * make one are found (a network source with no password), and require the SQL
 * parsers required by the configured sources.
 */
function prepareSources(sources: SourceConfig[]) {
  const prepared = sources.map(config => ({ config, dsn: buildDSNFromSource(config) }));
  const types = prepared.map(({ dsn }) => inferDatabaseType(dsn));
  if (types.includes("mysql") || types.includes("mariadb")) omni.prepare();
  if (types.includes("postgres")) {
    assertPostgresParserLoaded();
  }
  return prepared;
}

/**
 * Whether a live source serves the settings a file gives its id. Equal
 * settings do. So does an in-memory DuckDB database that is open when only
 * its read-only mark changed: reconnecting would drop its data.
 *
 * One that is still opening has no data to keep, so it is replaced like any
 * changed source. Kept, it would retry a failed open with the mark it was
 * started under, and come up without the lockdown the file now asks for.
 */
function keepsSource(live: Source, next: SourceConfig): boolean {
  if (!sourceConfigEquals(live.config, next)) {
    return false;
  }
  if (live.config.tools_read_only === next.tools_read_only) {
    return true;
  }
  // Only an in-memory DuckDB source compares equal across a changed mark.
  if (!live.connection) {
    return false;
  }
  console.error(
    `Config reload: source '${next.id}' is an in-memory DuckDB database; its read-only lockdown ` +
      `stays ${live.config.tools_read_only ? "on" : "off"} until restart, so its data is kept.`
  );
  return true;
}

// An omitted optional field and one explicitly set to undefined are equivalent.
function definedFields(source: SourceConfig) {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined));
}

/**
 * Whether two sources have the same settings. The read-only mark on an
 * in-memory DuckDB source is left out of the comparison: see keepsSource.
 */
export function sourceConfigEquals(a: SourceConfig, b: SourceConfig): boolean {
  if (a.tools_read_only !== b.tools_read_only && isDuckdbMemorySource(a)) {
    a = { ...a, tools_read_only: b.tools_read_only };
  }
  return isDeepStrictEqual(definedFields(a), definedFields(b));
}

function isDuckdbMemorySource(source: SourceConfig): boolean {
  if (source.type !== "duckdb" && !source.dsn?.startsWith(DUCKDB_DSN_PREFIX)) {
    return false;
  }
  try {
    const dsn = source.dsn ?? buildDuckdbDSN(source.database ?? "");
    return parseDuckdbDsn(dsn).kind === "memory";
  } catch {
    return false;
  }
}

/**
 * Register the definitions on a server no client is connected to. The SDK is
 * what decides whether a name or a schema is acceptable, so this is the check
 * that cannot drift from what registration does.
 */
export function assertRegistrable(definitions: ToolDefinition[]): void {
  const server = new McpServer({ name: "dbhub-config-check", version: "0.0.0" });
  for (const definition of definitions) {
    try {
      server.registerTool(definition.name, definition.config, definition.handler);
    } catch (error) {
      throw new Error(
        `Tool '${definition.name}' on source '${definition.sourceId}' cannot be registered: ${(error as Error).message}`
      );
    }
  }
}
