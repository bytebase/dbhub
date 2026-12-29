/**
 * Built-in tool constants
 * Central location for built-in tool names used throughout the codebase
 */

import { isCommandConnectorType } from "../connectors/interface.js";
import type { BoundParameterConfig, CustomToolConfig, ParameterConfig, ToolConfig } from "../types/config.js";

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

/** Whether DBHub fills this parameter in from the principal making the call. */
export function isBoundParameter(param: ParameterConfig): param is BoundParameterConfig {
  return param.from !== undefined;
}

/**
 * Whether a tool takes a parameter from the principal making the call, and so
 * can be called by a named HTTP principal only.
 */
export function needsPrincipal(tool: ToolConfig): tool is CustomToolConfig {
  return isCustomToolConfig(tool) && (tool.parameters ?? []).some(isBoundParameter);
}

/** Whether a built-in tool can never write, whatever its configuration. */
export function isAlwaysReadOnlyTool(name: string): boolean {
  return ALWAYS_READ_ONLY_TOOL_NAMES.includes(name);
}
