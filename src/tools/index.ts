import { McpServer, type ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { isSqlConnectorType, isCommandConnectorType } from "../connectors/interface.js";
import { COMMAND_ENGINES, isCommandReadOnly } from "./command-engines.js";
import type { ConnectorManager } from "../connectors/manager.js";
import type { Config, Source } from "../config/live.js";
import type { ToolResponse } from "../utils/tool-handler-helpers.js";
import { OmniError } from "../utils/omni-runtime.js";
import { classifySQL } from "../utils/sql-access-policy.js";
import { createCustomTool } from "./custom-tool-handler.js";
import type { BuiltinToolConfig, CustomToolConfig, ToolConfig } from "../types/config.js";
import { builtinTools, isCustomToolConfig, needsPrincipal } from "./builtin-tools.js";
import { exposedBuiltinToolName } from "../utils/normalize-id.js";
import { isGranted } from "../access/grants.js";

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

  const definitions = new Map<string, ToolDefinition>();
  for (const source of config.sources.values()) {
    for (const toolConfig of config.tools.getEnabledToolConfigs(source.config.id)) {
      const definition = isCustomToolConfig(toolConfig)
        ? buildCustomToolDefinition(source, toolConfig, manager)
        : buildBuiltinToolDefinition(source, toolConfig, config, manager);

      // Distinct source IDs can normalize to the same built-in tool suffix.
      const { name, sourceId } = definition;
      const other = definitions.get(name);
      if (other) {
        throw new Error(
          `Sources '${other.sourceId}' and '${sourceId}' both expose a tool named '${name}'. ` +
            "Source ids must differ in more than punctuation."
        );
      }
      definitions.set(name, definition);
    }
  }
  return [...definitions.values()];
}

/**
 * Register a caller's tools, with the definitions built when the
 * configuration was prepared. A named principal gets the ones it is granted.
 * Every other caller (an operator token, an open server, stdio) gets all but
 * those that take a parameter from the principal, which it could not call.
 */
export function registerTools(
  server: McpServer,
  config: Config,
  principal?: string
): RegisteredToolHandle[] {
  const definitions = config.tools.definitions.filter(({ sourceId, tool }) =>
    principal === undefined ? !needsPrincipal(tool) : isGranted(config.access, principal, sourceId, tool.name)
  );
  return definitions.map((definition) => server.registerTool(definition.name, definition.config, definition.handler));
}

export function buildSourceDescriptionPrefix(description: string | undefined): string {
  const trimmed = description?.trim() ?? "";
  if (!trimmed) return "";
  return /[.!?:]$/.test(trimmed) ? `${trimmed} ` : `${trimmed}. `;
}

function buildBuiltinToolDefinition(
  source: Source,
  tool: BuiltinToolConfig,
  config: Config,
  manager: ConnectorManager
): ToolDefinition {
  const { id, description } = source.config;
  const dbType = source.type;
  const spec = builtinTools[tool.name];
  if (!spec.supports(dbType)) {
    throw new Error(`Tool '${tool.name}' is not available on source '${id}' (${dbType}).`);
  }
  const { isSingleSource } = config.tools;
  const name = exposedBuiltinToolName(tool.name, id, isSingleSource);
  const target = isSingleSource ? `the ${dbType} database` : `the '${id}' ${dbType} database`;
  const readonly =
    spec.access === "readonly" ||
    (isCommandConnectorType(dbType) ? isCommandReadOnly(COMMAND_ENGINES[dbType], tool.readonly) : tool.readonly === true);
  const body = spec.describe({ dbType, target, readonly, maxRows: tool.max_rows });

  return {
    name,
    sourceId: id,
    tool,
    config: {
      description: buildSourceDescriptionPrefix(description) + body,
      inputSchema: typeof spec.inputSchema === "function" ? spec.inputSchema(dbType) : spec.inputSchema,
      annotations: {
        title: isSingleSource ? `${spec.title} (${dbType})` : `${spec.title} on ${id} (${dbType})`,
        readOnlyHint: readonly,
        destructiveHint: !readonly,
        idempotentHint: spec.idempotent,
        openWorldHint: false,
      },
    },
    handler: spec.createHandler({ name, manager, source, tool, readonly }),
  };
}

function buildCustomToolDefinition(
  source: Source,
  toolConfig: CustomToolConfig,
  manager: ConnectorManager
): ToolDefinition {
  const { id } = source.config;
  const dbType = source.type;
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

  const { inputSchema, handler } = createCustomTool({
    name: toolConfig.name, manager, source, tool: toolConfig, readonly: toolConfig.readonly === true,
  });
  return {
    name: toolConfig.name,
    sourceId: id,
    tool: toolConfig,
    config: {
      description: toolConfig.description,
      inputSchema,
      annotations: {
        title: `${toolConfig.name} (${dbType})`,
        readOnlyHint: isReadOnly,
        destructiveHint: !isReadOnly,
        idempotentHint: isReadOnly,
        openWorldHint: false,
      },
    },
    handler,
  };
}
