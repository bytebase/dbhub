import type { z } from "zod";
import { isCommandConnectorType, isSqlConnectorType, type ConnectorType } from "../connectors/interface.js";
import { isBoundParameter, type BuiltinToolConfig, type CustomToolConfig, type ToolConfig } from "../types/config.js";
import type { ToolBinding, ToolResponse } from "../utils/tool-handler-helpers.js";
import { commandEngineFor } from "./command-engines.js";
import { createExecuteCommandToolHandler } from "./execute-command.js";
import { createExecuteSqlToolHandler, executeSqlInputSchema } from "./execute-sql.js";
import { createExplainSqlToolHandler, explainSqlInputSchema } from "./explain-sql.js";
import { createHealthCheckToolHandler, healthCheckInputSchema } from "./health-check.js";
import { createSearchDatabaseObjectsToolHandler, searchDatabaseObjectsInputSchema } from "./search-objects.js";

interface DescriptionContext {
  dbType: ConnectorType;
  target: string;
  readonly: boolean;
  maxRows?: number;
}

interface BuiltinTool {
  title: string;
  supports: (db: ConnectorType) => boolean;
  enabledByDefault: boolean;
  access: "readonly" | "configurable";
  idempotent: boolean;
  inputSchema: z.ZodObject<any> | ((db: ConnectorType) => z.ZodObject<any>);
  describe: (context: DescriptionContext) => string;
  createHandler: (binding: ToolBinding<BuiltinToolConfig>) => (args: any, extra: any) => Promise<ToolResponse>;
}

function describeSearch({ dbType, target }: DescriptionContext): string {
  const documentNote =
    dbType === "mongodb"
      ? ". A schema is a database, a table is a collection and a column is a field path, " +
        "inferred from a sample of up to 100 documents per collection (dotted paths, at most 4 levels)"
      : dbType === "redis"
        ? ". A schema is the logical database, a table is a key namespace (keys of one shape, named like user:{id}) " +
          "and a column is a hash field, all inferred from a sample of up to 10,000 keys. " +
          "A namespace name is a label, not a SCAN pattern; its comment carries a key to read"
        : "";
  return `Search and list database objects on ${target}${documentNote}`;
}

// A source without an explicit tool list gets the defaults in declaration order.
export const builtinTools = {
  execute_sql: {
    title: "Execute SQL",
    supports: isSqlConnectorType,
    enabledByDefault: true,
    access: "configurable",
    idempotent: false,
    inputSchema: executeSqlInputSchema,
    describe: ({ target, readonly, maxRows }) => {
      const limit = maxRows ? ` (limited to ${maxRows} rows; capped results carry "truncated": true)` : "";
      return `Execute SQL queries on ${target}${readonly ? " [READ-ONLY MODE]" : ""}${limit}`;
    },
    createHandler: createExecuteSqlToolHandler,
  },
  execute_command: {
    title: "Execute Command",
    supports: isCommandConnectorType,
    enabledByDefault: true,
    access: "configurable",
    idempotent: false,
    inputSchema: (db) => commandEngineFor(db).inputSchema,
    describe: ({ dbType, target, readonly, maxRows }) => {
      const engine = commandEngineFor(dbType);
      const limit = maxRows ? engine.maxRowsNote(maxRows) : "";
      return `Run a database command on ${target}${readonly ? " [READ-ONLY MODE]" : ""}${limit}\n${engine.usage}`;
    },
    createHandler: createExecuteCommandToolHandler,
  },
  search_objects: {
    title: "Search Database Objects",
    supports: () => true,
    enabledByDefault: true,
    access: "readonly",
    idempotent: true,
    inputSchema: searchDatabaseObjectsInputSchema,
    describe: describeSearch,
    createHandler: createSearchDatabaseObjectsToolHandler,
  },
  explain_sql: {
    title: "Explain Query Plan",
    supports: isSqlConnectorType,
    enabledByDefault: false,
    access: "readonly",
    idempotent: true,
    inputSchema: explainSqlInputSchema,
    describe: ({ target }) => `Show the execution plan for a SQL statement on ${target} without running it (always read-only).`,
    createHandler: createExplainSqlToolHandler,
  },
  health_check: {
    title: "Health Check",
    supports: (db) => db !== "redis",
    enabledByDefault: false,
    access: "readonly",
    idempotent: false,
    inputSchema: healthCheckInputSchema,
    describe: ({ target }) => `Report connection pool and buffer cache health metrics for ${target} (read-only).`,
    createHandler: createHealthCheckToolHandler,
  },
} satisfies Record<string, BuiltinTool>;

export type BuiltinToolName = keyof typeof builtinTools;
export const builtinToolNames = Object.keys(builtinTools) as readonly BuiltinToolName[];

export function isBuiltinToolName(name: string): name is BuiltinToolName {
  return (builtinToolNames as readonly string[]).includes(name);
}

export function defaultBuiltinTools(db: ConnectorType): BuiltinToolName[] {
  return builtinToolNames.filter((name) => builtinTools[name].enabledByDefault && builtinTools[name].supports(db));
}

/**
 * Whether no tool configured for a source can write to it. A source with no
 * [[tools]] entries gets the default, writable execute_sql (or execute_command).
 */
export function toolsAreReadOnly(
  sourceId: string,
  tools: readonly { name: string; source: string; readonly?: boolean }[] | undefined
): boolean {
  const sourceTools = (tools ?? []).filter((tool) => tool.source === sourceId);
  return (
    sourceTools.length > 0 &&
    sourceTools.every(
      (tool) => (isBuiltinToolName(tool.name) && builtinTools[tool.name].access === "readonly") || tool.readonly === true
    )
  );
}

/**
 * Whether a validated tool config is a custom (user-defined SQL) tool. The
 * ToolConfig union cannot be told apart structurally — a custom tool's name is
 * any string — so the built-in name list is the discriminator.
 */
export function isCustomToolConfig(tool: ToolConfig): tool is CustomToolConfig {
  return !isBuiltinToolName(tool.name);
}

/**
 * Whether a tool takes a parameter from the principal making the call, and so
 * can be called by a named HTTP principal only.
 */
export function needsPrincipal(tool: ToolConfig): tool is CustomToolConfig {
  return isCustomToolConfig(tool) && (tool.parameters ?? []).some(isBoundParameter);
}
