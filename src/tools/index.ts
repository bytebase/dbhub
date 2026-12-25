import { McpServer, type ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { createExecuteSqlToolHandler, executeSqlInputSchema } from "./execute-sql.js";
import { createSearchDatabaseObjectsToolHandler, searchDatabaseObjectsInputSchema } from "./search-objects.js";
import { createExplainSqlToolHandler, explainSqlInputSchema } from "./explain-sql.js";
import { createHealthCheckToolHandler, healthCheckInputSchema } from "./health-check.js";
import { createExecuteCommandToolHandler } from "./execute-command.js";
import { commandEngineFor } from "./command-engines.js";
import { isSqlConnectorType } from "../connectors/interface.js";
import { getBuiltinToolMetadata, liveToolContext, type ToolContext } from "../utils/tool-metadata.js";
import type { ToolResponse } from "../utils/tool-handler-helpers.js";
import { classifySQL } from "../utils/sql-access-policy.js";
import { createCustomToolHandler, getCustomToolInputSchema } from "./custom-tool-handler.js";
import type { CustomToolConfig, SourceConfig, ToolConfig } from "../types/config.js";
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
 * with and the factory for its per-source handler. The descriptive half (name,
 * description, annotations) comes from getBuiltinToolMetadata, which the API
 * tool list shares. Adding a built-in means one entry here and one there;
 * builtin-tool-table.integration.test.ts fails if either is missing.
 */
export const BUILTIN_TOOL_HANDLERS: Record<
  BuiltinToolName,
  {
    /** One schema, or one per source type where the tool's input differs by engine. */
    inputSchema: z.ZodObject<any> | ((sourceType: string | undefined) => z.ZodObject<any>);
    createHandler: (sourceId: string) => (args: any, extra: any) => Promise<ToolResponse>;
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
 * Everything one tool is registered with, built from a set of sources and
 * their tools without touching a server. Built once per configuration, so a
 * file can be checked by registering its definitions before it goes live.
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
export function buildToolDefinitions(ctx: ToolContext): ToolDefinition[] {
  if (ctx.sources.length === 0) {
    throw new Error("No database sources configured");
  }

  const definitions: ToolDefinition[] = [];
  for (const source of ctx.sources) {
    for (const toolConfig of ctx.registry.getEnabledToolConfigs(source.id)) {
      definitions.push(
        isCustomToolConfig(toolConfig)
          ? buildCustomToolDefinition(source, toolConfig)
          : buildBuiltinToolDefinition(source, toolConfig, ctx)
      );
    }
  }
  return definitions;
}

/** Register definitions on a server, returning the SDK's handle for each. */
export function registerToolDefinitions(server: McpServer, definitions: ToolDefinition[]): RegisteredToolHandle[] {
  return definitions.map((definition) => server.registerTool(definition.name, definition.config, definition.handler));
}

/**
 * Register every tool of the live configuration.
 */
export function registerTools(server: McpServer): RegisteredToolHandle[] {
  return registerToolDefinitions(server, buildToolDefinitions(liveToolContext()));
}

function buildBuiltinToolDefinition(
  source: SourceConfig,
  toolConfig: Exclude<ToolConfig, CustomToolConfig>,
  ctx: ToolContext
): ToolDefinition {
  const metadata = getBuiltinToolMetadata(toolConfig.name, source.id, ctx);
  const { inputSchema, createHandler } = BUILTIN_TOOL_HANDLERS[toolConfig.name];

  return {
    name: metadata.name,
    sourceId: source.id,
    tool: toolConfig,
    config: {
      description: metadata.description,
      inputSchema: typeof inputSchema === "function" ? inputSchema(source.type) : inputSchema,
      annotations: metadata.annotations,
    },
    handler: createHandler(source.id),
  };
}

function buildCustomToolDefinition(source: SourceConfig, toolConfig: CustomToolConfig): ToolDefinition {
  const dbType = source.type;
  // The registry rejects a custom tool on a document source at load.
  if (!isSqlConnectorType(dbType)) {
    throw new Error(`Custom tool '${toolConfig.name}' needs a SQL source; '${source.id}' is ${dbType}.`);
  }

  // Annotations reflect what the statement actually does, not the tool's
  // readonly config: a SELECT-backed custom tool is read-only regardless.
  const isReadOnly = classifySQL(toolConfig.statement, dbType) === "read";

  return {
    name: toolConfig.name,
    sourceId: source.id,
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
    handler: createCustomToolHandler(toolConfig),
  };
}
