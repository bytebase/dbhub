import { McpServer, type ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { createExecuteSqlToolHandler, executeSqlInputSchema } from "./execute-sql.js";
import { createSearchDatabaseObjectsToolHandler, searchDatabaseObjectsInputSchema } from "./search-objects.js";
import { createExplainSqlToolHandler, explainSqlInputSchema } from "./explain-sql.js";
import { createHealthCheckToolHandler, healthCheckInputSchema } from "./health-check.js";
import { createExecuteCommandToolHandler } from "./execute-command.js";
import { commandEngineFor } from "./command-engines.js";
import { isSqlConnectorType } from "../connectors/interface.js";
import { getBuiltinToolMetadata } from "../utils/tool-metadata.js";
import type { ConnectorManager } from "../connectors/manager.js";
import type { Config, Source } from "../config/live.js";
import type { ToolBinding, ToolResponse } from "../utils/tool-handler-helpers.js";
import { resolveSourceType } from "../utils/dsn-obfuscate.js";
import { OmniError } from "../utils/omni-runtime.js";
import { classifySQL } from "../utils/sql-access-policy.js";
import { createCustomToolHandler, getCustomToolInputSchema } from "./custom-tool-handler.js";
import type { CustomToolConfig, ToolConfig } from "../types/config.js";
import {
  BUILTIN_TOOL_EXECUTE_COMMAND,
  BUILTIN_TOOL_EXECUTE_SQL,
  BUILTIN_TOOL_SEARCH_OBJECTS,
  BUILTIN_TOOL_EXPLAIN_SQL,
  BUILTIN_TOOL_HEALTH_CHECK,
  isCustomToolConfig,
  type BuiltinToolName,
} from "./builtin-tools.js";

/**
 * The executable half of each built-in tool: the input schema it is registered
 * with and the factory for its handler. The descriptive half (name,
 * description, annotations) comes from getBuiltinToolMetadata, which the API
 * tool list shares. Adding a built-in means one entry here and one there;
 * builtin-tool-table.integration.test.ts fails if either is missing.
 */
export const BUILTIN_TOOL_HANDLERS: Record<
  BuiltinToolName,
  {
    /** One schema, or one per source type where the tool's input differs by engine. */
    inputSchema: z.ZodObject<any> | ((sourceType: string | undefined) => z.ZodObject<any>);
    createHandler: (binding: ToolBinding<any>) => (args: any, extra: any) => Promise<ToolResponse>;
  }
> = {
  [BUILTIN_TOOL_EXECUTE_SQL]: {
    inputSchema: executeSqlInputSchema,
    createHandler: createExecuteSqlToolHandler,
  },
  [BUILTIN_TOOL_SEARCH_OBJECTS]: {
    inputSchema: searchDatabaseObjectsInputSchema,
    createHandler: createSearchDatabaseObjectsToolHandler,
  },
  [BUILTIN_TOOL_EXPLAIN_SQL]: {
    inputSchema: explainSqlInputSchema,
    createHandler: createExplainSqlToolHandler,
  },
  [BUILTIN_TOOL_HEALTH_CHECK]: {
    inputSchema: healthCheckInputSchema,
    createHandler: createHealthCheckToolHandler,
  },
  [BUILTIN_TOOL_EXECUTE_COMMAND]: {
    // The engine's own object, not one rebuilt from its fields, so its
    // object-level checks and unknown-key policy are what the server enforces.
    inputSchema: (sourceType) => commandEngineFor(sourceType).inputSchema,
    createHandler: createExecuteCommandToolHandler,
  },
};

/**
 * Everything one tool is registered with, built from a configuration without
 * touching a server. Built once per configuration, so a file can be checked
 * by registering its definitions before it goes live. The handler is bound to
 * that configuration's source and tool objects.
 */
export interface ToolDefinition {
  /** The name the tool is exposed under. */
  name: string;
  sourceId: string;
  /** The tool's settings, as the registry holds them. */
  tool: ToolConfig;
  config: {
    description: string;
    inputSchema: z.ZodObject<any>;
    annotations: ToolAnnotations;
  };
  handler: (args: any, extra: any) => Promise<ToolResponse>;
}

/** What the SDK hands back for a registered tool; `remove()` unregisters it. */
export type RegisteredToolHandle = ReturnType<McpServer["registerTool"]>;

/**
 * Build the definition of every enabled tool (built-in and custom) of every
 * source, in source order.
 */
export function buildToolDefinitions(config: Config, manager: ConnectorManager): ToolDefinition[] {
  if (config.sources.size === 0) {
    throw new Error("No database sources configured");
  }

  const definitions: ToolDefinition[] = [];
  for (const source of config.sources.values()) {
    for (const toolConfig of config.tools.getEnabledToolConfigs(source.config.id)) {
      definitions.push(
        isCustomToolConfig(toolConfig)
          ? buildCustomToolDefinition(source, toolConfig, manager)
          : buildBuiltinToolDefinition(source, toolConfig, config, manager)
      );
    }
  }
  return definitions;
}

/**
 * Whether a tool is registered for a caller. It is asked with the source's id
 * and the name the tool is configured under (`execute_sql`), not the name it
 * is exposed under (`execute_sql_prod`).
 */
export type ToolFilter = (sourceId: string, toolName: string) => boolean;

const allowEveryTool: ToolFilter = () => true;

/**
 * Register the tools of the live configuration that `allows` lets through,
 * every one of them by default, with the definitions built when the
 * configuration was prepared.
 */
export function registerTools(
  server: McpServer,
  config: Config,
  allows: ToolFilter = allowEveryTool
): RegisteredToolHandle[] {
  const definitions = config.tools.definitions.filter((definition) =>
    allows(definition.sourceId, definition.tool.name)
  );
  return definitions.map((definition) => server.registerTool(definition.name, definition.config, definition.handler));
}

function buildBuiltinToolDefinition(
  source: Source,
  toolConfig: Exclude<ToolConfig, CustomToolConfig>,
  config: Config,
  manager: ConnectorManager
): ToolDefinition {
  const { id } = source.config;
  const metadata = getBuiltinToolMetadata(toolConfig.name, id, config);
  const { inputSchema, createHandler } = BUILTIN_TOOL_HANDLERS[toolConfig.name];

  return {
    name: metadata.name,
    sourceId: id,
    tool: toolConfig,
    config: {
      description: metadata.description,
      inputSchema: typeof inputSchema === "function" ? inputSchema(resolveSourceType(source.config)) : inputSchema,
      annotations: metadata.annotations,
    },
    handler: createHandler({ name: metadata.name, manager, source, tool: toolConfig }),
  };
}

function buildCustomToolDefinition(
  source: Source,
  toolConfig: CustomToolConfig,
  manager: ConnectorManager
): ToolDefinition {
  const { id, type: dbType } = source.config;
  // The registry rejects a custom tool on a document source at load.
  if (!isSqlConnectorType(dbType)) {
    throw new Error(`Custom tool '${toolConfig.name}' needs a SQL source; '${id}' is ${dbType}.`);
  }

  // Annotations reflect what the statement actually does, not the tool's
  // readonly config: a SELECT-backed custom tool is read-only regardless.
  let isReadOnly = false;
  try {
    isReadOnly = classifySQL(toolConfig.statement, dbType) === "read";
  } catch (error) {
    // Hints must not prevent an access-only reload after runtime failure.
    if (!(error instanceof OmniError)) throw error;
  }

  return {
    name: toolConfig.name,
    sourceId: id,
    tool: toolConfig,
    config: {
      description: toolConfig.description,
      inputSchema: getCustomToolInputSchema(toolConfig),
      annotations: {
        title: `${toolConfig.name} (${dbType})`,
        readOnlyHint: isReadOnly,
        destructiveHint: !isReadOnly,
        idempotentHint: isReadOnly,
        openWorldHint: false,
      },
    },
    handler: createCustomToolHandler({ name: toolConfig.name, manager, source, tool: toolConfig }),
  };
}
