import { McpServer } from "@modelcontextprotocol/server";
import type { SourceConfig, TomlConfig } from "../types/config.js";
import { buildDSNFromSource } from "./toml-loader.js";
import { getDatabaseTypeFromDSN } from "../utils/dsn-obfuscate.js";
import { assertPostgresParserLoaded } from "../utils/postgres-sql.js";
import { ToolRegistry } from "../tools/registry.js";
import { buildToolDefinitions, type ToolDefinition } from "../tools/index.js";

/** A configuration that has been checked and can be served. */
export interface PreparedConfig {
  /** In file order; the first is the default. */
  sources: SourceConfig[];
  registry: ToolRegistry;
  definitions: ToolDefinition[];
}

/**
 * Check a configuration by building everything the server would serve from
 * it, without connecting to anything: each source's connection string, the
 * tool registry and every tool definition, which are then registered on a
 * server that is thrown away. A configuration that gets through this cannot
 * fail later when its tools are registered for a client. Throws otherwise,
 * with nothing changed.
 */
export function prepareConfig(config: TomlConfig): PreparedConfig {
  prepareSources(config.sources);
  const registry = new ToolRegistry(config);
  const definitions = buildToolDefinitions({ sources: config.sources, registry });
  assertRegistrable(definitions);
  return { sources: config.sources, registry, definitions };
}

/**
 * Build each source's connection string, which is where settings that cannot
 * make one are found (a network source with no password), and require the SQL
 * parser a PostgreSQL source's read-only classifier runs on.
 */
function prepareSources(sources: SourceConfig[]): void {
  const types = sources.map((source) => getDatabaseTypeFromDSN(buildDSNFromSource(source)));
  if (types.includes("postgres")) {
    assertPostgresParserLoaded();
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
