/**
 * Built-in tool constants
 * Central location for built-in tool names used throughout the codebase
 */

import { isCommandConnectorType } from "../connectors/interface.js";
import type { CustomToolConfig, ToolConfig } from "../types/config.js";

export const BUILTIN_TOOL_EXECUTE_SQL = "execute_sql";
export const BUILTIN_TOOL_SEARCH_OBJECTS = "search_objects";
export const BUILTIN_TOOL_EXPLAIN_SQL = "explain_sql";
export const BUILTIN_TOOL_HEALTH_CHECK = "health_check";
export const BUILTIN_TOOL_EXECUTE_COMMAND = "execute_command";

// The default pair every source gets when it has no [[tools]] entries of its
// own. explain_sql and health_check are intentionally excluded — they're
// opt-in only.
export const BUILTIN_TOOLS = [
  BUILTIN_TOOL_EXECUTE_SQL,
  BUILTIN_TOOL_SEARCH_OBJECTS,
] as const;

// A command source (MongoDB) gets execute_command in place of execute_sql.
// There is no alias between the two: a tool name in TOML is the name the
// server registers.
const COMMAND_SOURCE_BUILTIN_TOOLS = [
  BUILTIN_TOOL_EXECUTE_COMMAND,
  BUILTIN_TOOL_SEARCH_OBJECTS,
] as const;

/** The tools a source gets when it has no [[tools]] entries of its own. */
export function defaultBuiltinTools(
  sourceType: string | undefined
): typeof BUILTIN_TOOLS | typeof COMMAND_SOURCE_BUILTIN_TOOLS {
  return isCommandConnectorType(sourceType) ? COMMAND_SOURCE_BUILTIN_TOOLS : BUILTIN_TOOLS;
}

/** Built-in tools that take a statement to run, and so `readonly` and `max_rows`. */
export function isExecuteTool(name: string): boolean {
  return name === BUILTIN_TOOL_EXECUTE_SQL || name === BUILTIN_TOOL_EXECUTE_COMMAND;
}

// Built-in tools that never write. execute_sql, execute_command and custom
// tools are read-only only with `readonly = true`.
const ALWAYS_READ_ONLY_TOOL_NAMES: readonly string[] = [
  BUILTIN_TOOL_SEARCH_OBJECTS,
  BUILTIN_TOOL_EXPLAIN_SQL,
  BUILTIN_TOOL_HEALTH_CHECK,
];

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
      (tool) => ALWAYS_READ_ONLY_TOOL_NAMES.includes(tool.name) || tool.readonly === true
    )
  );
}

// All recognized built-in tool names, including opt-in ones. Used wherever a
// tool name needs to be identified as "built-in" (skip custom-tool
// validation, reserve the naming pattern) without affecting the default set.
export const ALL_BUILTIN_TOOL_NAMES = [
  ...BUILTIN_TOOLS,
  BUILTIN_TOOL_EXPLAIN_SQL,
  BUILTIN_TOOL_HEALTH_CHECK,
  BUILTIN_TOOL_EXECUTE_COMMAND,
] as const;

export type BuiltinToolName = (typeof ALL_BUILTIN_TOOL_NAMES)[number];

export function isBuiltinToolName(name: string): name is BuiltinToolName {
  return (ALL_BUILTIN_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Whether a validated tool config is a custom (user-defined SQL) tool. The
 * ToolConfig union cannot be told apart structurally — a custom tool's name is
 * any string — so the built-in name list is the discriminator.
 */
export function isCustomToolConfig(tool: ToolConfig): tool is CustomToolConfig {
  return !isBuiltinToolName(tool.name);
}

/** Whether a built-in tool can never write, whatever its configuration. */
export function isAlwaysReadOnlyTool(name: string): boolean {
  return ALWAYS_READ_ONLY_TOOL_NAMES.includes(name);
}

/**
 * Why a tool cannot be on a source of this engine, or null when it can: SQL
 * tools on a MongoDB or Redis source, and execute_command on a SQL source.
 * There is no alias between execute_sql and execute_command, so the message
 * names the tool to use instead.
 */
export function toolMisfitMessage(toolName: string, source: { id: string; type?: string }): string | null {
  if (source.type !== "mongodb" && source.type !== "redis") {
    return toolName === BUILTIN_TOOL_EXECUTE_COMMAND
      ? `Source "${source.id}" is ${source.type}, which has no ${BUILTIN_TOOL_EXECUTE_COMMAND} tool. Use ${BUILTIN_TOOL_EXECUTE_SQL}.`
      : null;
  }

  const isRedis = source.type === "redis";
  const prefix = `Source "${source.id}" is ${isRedis ? "Redis" : "MongoDB"}, which has no`;
  switch (toolName) {
    case BUILTIN_TOOL_EXECUTE_COMMAND:
    case BUILTIN_TOOL_SEARCH_OBJECTS:
      return null;
    case BUILTIN_TOOL_EXECUTE_SQL:
      return `${prefix} ${BUILTIN_TOOL_EXECUTE_SQL} tool. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.`;
    case BUILTIN_TOOL_EXPLAIN_SQL:
      return isRedis
        ? `${prefix} ${BUILTIN_TOOL_EXPLAIN_SQL} tool: Redis has no query plans. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.`
        : `${prefix} ${BUILTIN_TOOL_EXPLAIN_SQL} tool. Explain is itself a command: ` +
            `run {"explain": {"find": ...}} through ${BUILTIN_TOOL_EXECUTE_COMMAND}.`;
    case BUILTIN_TOOL_HEALTH_CHECK:
      // MongoDB is the one command engine with a health check.
      return isRedis
        ? `${prefix} ${BUILTIN_TOOL_HEALTH_CHECK} tool. Run ["INFO"] through ${BUILTIN_TOOL_EXECUTE_COMMAND} for memory, clients and keyspace statistics.`
        : null;
    default:
      return `${prefix} custom tools: tool '${toolName}' is a SQL statement. Use ${BUILTIN_TOOL_EXECUTE_COMMAND}.`;
  }
}
