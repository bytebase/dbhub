import { z } from "zod";
import { ToolAnnotations } from "@modelcontextprotocol/server";
import { policyFromReadonly, isReadOnlyPolicy } from "./sql-access-policy.js";
import type { Config } from "../config/live.js";
import { resolveSourceType } from "./dsn-obfuscate.js";
import { exposedBuiltinToolName } from "./normalize-id.js";
import { findPlaceholders } from "./parameter-mapper.js";
import { isSqlConnectorType } from "../connectors/interface.js";
import { executeSqlSchema } from "../tools/execute-sql.js";
import { commandEngineFor } from "../tools/command-engines.js";
import { explainSqlSchema } from "../tools/explain-sql.js";
import { healthCheckSchema } from "../tools/health-check.js";
import { searchDatabaseObjectsSchema } from "../tools/search-objects.js";
import {
  BUILTIN_TOOL_EXECUTE_COMMAND,
  BUILTIN_TOOL_EXECUTE_SQL,
  BUILTIN_TOOL_EXPLAIN_SQL,
  BUILTIN_TOOL_HEALTH_CHECK,
  BUILTIN_TOOL_SEARCH_OBJECTS,
  isAlwaysReadOnlyTool,
  isBoundParameter,
  isCustomToolConfig,
  type BuiltinToolName,
} from "../tools/builtin-tools.js";
import type { CustomToolConfig, ParameterConfig, ToolConfig } from "../types/config.js";

/**
 * Tool parameter definition for API responses
 */
export interface ToolParameter {
  name: string;
  type: string;
  required: boolean;
  description: string;
  /** Set when DBHub fills the parameter in from the principal: where from, never the value. */
  from?: string;
}

/**
 * Tool metadata for API responses
 */
export interface Tool {
  name: string;
  description: string;
  parameters: ToolParameter[];
  statement?: string;
  /** Where in `statement` ([start, end)) each parameter's value goes */
  placeholders?: { start: number; end: number; parameter: string }[];
  readonly?: boolean;
  max_rows?: number;
}

/**
 * Tool metadata with Zod schema (used internally for registration)
 */
export interface ToolMetadata {
  name: string;
  description: string;
  schema: Record<string, z.ZodType<any>>;
  annotations: ToolAnnotations;
}

/**
 * Build a prefix string for prepending a source's user-provided `description`
 * onto a generated tool description. Returns "" when no description is set
 * (undefined, empty, or whitespace-only). Normalizes surrounding whitespace
 * with `trim()` and skips adding a period when the description already ends
 * with one of "." / "!" / "?" / ":" — the colon is included because a
 * trailing colon naturally introduces what follows (the generic tool
 * template) and appending "." after it would produce artifacts like
 * "Details below:. Execute SQL...".
 *
 * Examples:
 *   undefined            -> ""
 *   "  "                 -> ""
 *   "Prod DB"            -> "Prod DB. "
 *   "Prod DB."           -> "Prod DB. "      (no double period)
 *   "  Prod DB!  "       -> "Prod DB! "      (trimmed, no added period)
 *   "Query me?"          -> "Query me? "
 *   "Details below:"     -> "Details below: " (colon introduces what follows)
 *   "Clause 1; clause 2" -> "Clause 1; clause 2. " (semicolon is mid-sentence)
 *   "(read-only)"        -> "(read-only). "  (closing paren is mid-sentence)
 */
export function buildSourceDescriptionPrefix(description: string | undefined): string {
  const trimmed = description?.trim() ?? "";
  if (!trimmed) return "";
  return /[.!?:]$/.test(trimmed) ? `${trimmed} ` : `${trimmed}. `;
}

/**
 * Convert a Zod schema object to simplified parameter list
 * @param schema - Zod schema object (e.g., { sql: z.string().describe("...") })
 * @returns Array of tool parameters
 */
export function zodToParameters(schema: Record<string, z.ZodType<any>>): ToolParameter[] {
  const parameters: ToolParameter[] = [];

  for (const [key, zodType] of Object.entries(schema)) {
    // Extract description from Zod schema
    const description = zodType.description || "";

    // Determine if required (Zod types are required by default unless optional)
    const required = !(zodType instanceof z.ZodOptional);

    // Determine type from Zod type
    let type = "string"; // default
    if (zodType instanceof z.ZodString) {
      type = "string";
    } else if (zodType instanceof z.ZodNumber) {
      type = "number";
    } else if (zodType instanceof z.ZodBoolean) {
      type = "boolean";
    } else if (zodType instanceof z.ZodArray) {
      type = "array";
    } else if (zodType instanceof z.ZodObject || zodType instanceof z.ZodRecord) {
      type = "object";
    }

    parameters.push({
      name: key,
      type,
      required,
      description,
    });
  }

  return parameters;
}

/**
 * Shared per-source naming for built-in tools: single-source deployments keep
 * the bare tool name, multi-source ones suffix with the normalized source id
 * (see CLAUDE.md's "Tool Handlers" section). Also resolves the source's db
 * type and the user-provided `description` prefix so callers only need to
 * supply the tool-specific label and body text.
 */
function resolveBuiltinToolNaming(sourceId: string, baseName: string, titleLabel: string, config: Config) {
  const sourceConfig = config.sources.get(sourceId)!.config;
  const dbType = resolveSourceType(sourceConfig);
  const { isSingleSource } = config.tools;

  const name = exposedBuiltinToolName(baseName, sourceId, isSingleSource);
  const title = isSingleSource
    ? `${titleLabel} (${dbType})`
    : `${titleLabel} on ${sourceId} (${dbType})`;
  // Prepend the user-provided `description` from the source config (if set)
  // so AI clients reading the MCP tool list see the source's purpose first.
  const userDescPrefix = buildSourceDescriptionPrefix(sourceConfig.description);

  return { dbType, isSingleSource, name, title, userDescPrefix };
}

/**
 * Get execute_sql tool metadata for a specific source
 * @param sourceId - The source ID to get tool metadata for
 * @returns Tool metadata with name, description, and Zod schema
 */
export function getExecuteSqlMetadata(sourceId: string, config: Config): ToolMetadata {
  const { dbType, isSingleSource, name, title, userDescPrefix } = resolveBuiltinToolNaming(
    sourceId,
    BUILTIN_TOOL_EXECUTE_SQL,
    "Execute SQL",
    config
  );

  // Get tool configuration from registry to extract readonly/max_rows
  const toolConfig = config.tools.getBuiltinToolConfig(BUILTIN_TOOL_EXECUTE_SQL, sourceId);
  const executeOptions = {
    readonly: toolConfig?.readonly,
    maxRows: toolConfig?.max_rows,
  };

  const readonlyNote = executeOptions.readonly ? " [READ-ONLY MODE]" : "";
  const maxRowsNote = executeOptions.maxRows
    ? ` (limited to ${executeOptions.maxRows} rows; capped results carry "truncated": true)`
    : "";
  const description = isSingleSource
    ? `${userDescPrefix}Execute SQL queries on the ${dbType} database${readonlyNote}${maxRowsNote}`
    : `${userDescPrefix}Execute SQL queries on the '${sourceId}' ${dbType} database${readonlyNote}${maxRowsNote}`;

  // Build annotations object with all standard MCP hints, derived from the
  // same access policy that gates execution (see sql-access-policy.ts)
  const isReadonly = isReadOnlyPolicy(policyFromReadonly(executeOptions.readonly));
  const annotations = {
    title,
    readOnlyHint: isReadonly,
    destructiveHint: !isReadonly, // Can be destructive if not readonly
    // In readonly mode, queries are more predictable (though still not strictly idempotent due to data changes)
    // In write mode, queries are definitely not idempotent
    idempotentHint: false,
    // Database operations are always against internal/closed systems, not open-world
    openWorldHint: false,
  };

  return {
    name,
    description,
    schema: executeSqlSchema,
    annotations,
  };
}

/**
 * Get search_objects tool metadata for a specific source
 * @param sourceId - The source ID to get tool metadata for
 * @returns Tool metadata with name, description, and Zod schema
 */
export function getSearchObjectsMetadata(sourceId: string, config: Config): ToolMetadata {
  const { dbType, isSingleSource, name, title, userDescPrefix } = resolveBuiltinToolNaming(
    sourceId,
    BUILTIN_TOOL_SEARCH_OBJECTS,
    "Search Database Objects",
    config
  );

  // A document source maps onto the same object types; say how, and that its
  // columns are read off a sample rather than a declared schema.
  const documentNote =
    dbType === "mongodb"
      ? ". A schema is a database, a table is a collection and a column is a field path, " +
        "inferred from a sample of up to 100 documents per collection (dotted paths, at most 4 levels)"
      : dbType === "redis"
        ? ". A schema is the logical database, a table is a key namespace (keys of one shape, named like user:{id}) " +
          "and a column is a hash field, all inferred from a sample of up to 10,000 keys. " +
          "A namespace name is a label, not a SCAN pattern; its comment carries a key to read"
        : "";
  const description = isSingleSource
    ? `${userDescPrefix}Search and list database objects on the ${dbType} database${documentNote}`
    : `${userDescPrefix}Search and list database objects on the '${sourceId}' ${dbType} database${documentNote}`;

  const annotations = {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  return {
    name,
    description,
    schema: searchDatabaseObjectsSchema,
    annotations,
  };
}

/**
 * Whether execute_command is read-only on a source: derived from the same
 * access policy that gates execution, and always true for an engine with no
 * write mode (Redis). Left to the setting alone, such a source would
 * advertise a tool that cannot write as one that can, and a client that asks
 * before calling a writing tool would ask before every read.
 */
function isExecuteCommandReadOnly(sourceType: string | undefined, readonly: boolean | undefined): boolean {
  return isReadOnlyPolicy(policyFromReadonly(commandEngineFor(sourceType).hasWriteMode ? readonly : true));
}

/**
 * Get execute_command tool metadata for a specific source
 * @param sourceId - The source ID to get tool metadata for
 * @returns Tool metadata with name, description, and Zod schema
 */
export function getExecuteCommandMetadata(sourceId: string, config: Config): ToolMetadata {
  const { dbType, isSingleSource, name, title, userDescPrefix } = resolveBuiltinToolNaming(
    sourceId,
    BUILTIN_TOOL_EXECUTE_COMMAND,
    "Execute Command",
    config
  );

  const engine = commandEngineFor(dbType);

  const toolConfig = config.tools.getBuiltinToolConfig(BUILTIN_TOOL_EXECUTE_COMMAND, sourceId);
  const isReadonly = isExecuteCommandReadOnly(dbType, toolConfig?.readonly);
  const readonlyNote = isReadonly ? " [READ-ONLY MODE]" : "";
  const maxRowsNote = toolConfig?.max_rows ? engine.maxRowsNote(toolConfig.max_rows) : "";
  const target = isSingleSource ? `the ${dbType} database` : `the '${sourceId}' ${dbType} database`;
  const description = `${userDescPrefix}Run a database command on ${target}${readonlyNote}${maxRowsNote}\n${engine.usage}`;

  const annotations = {
    title,
    readOnlyHint: isReadonly,
    destructiveHint: !isReadonly,
    idempotentHint: false,
    openWorldHint: false,
  };

  return {
    name,
    description,
    schema: engine.inputSchema.shape,
    annotations,
  };
}

/**
 * Get explain_sql tool metadata for a specific source
 * @param sourceId - The source ID to get tool metadata for
 * @returns Tool metadata with name, description, and Zod schema
 */
export function getExplainSqlMetadata(sourceId: string, config: Config): ToolMetadata {
  const { dbType, isSingleSource, name, title, userDescPrefix } = resolveBuiltinToolNaming(
    sourceId,
    BUILTIN_TOOL_EXPLAIN_SQL,
    "Explain Query Plan",
    config
  );

  const description = isSingleSource
    ? `${userDescPrefix}Show the execution plan for a SQL statement on the ${dbType} database without running it (always read-only).`
    : `${userDescPrefix}Show the execution plan for a SQL statement on the '${sourceId}' ${dbType} database without running it (always read-only).`;

  const annotations = {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  return {
    name,
    description,
    schema: explainSqlSchema,
    annotations,
  };
}

/**
 * Get health_check tool metadata for a specific source
 * @param sourceId - The source ID to get tool metadata for
 * @returns Tool metadata with name, description, and Zod schema
 */
export function getHealthCheckMetadata(sourceId: string, config: Config): ToolMetadata {
  const { dbType, isSingleSource, name, title, userDescPrefix } = resolveBuiltinToolNaming(
    sourceId,
    BUILTIN_TOOL_HEALTH_CHECK,
    "Health Check",
    config
  );

  const description = isSingleSource
    ? `${userDescPrefix}Report connection pool and buffer cache health metrics for the ${dbType} database (read-only).`
    : `${userDescPrefix}Report connection pool and buffer cache health metrics for the '${sourceId}' ${dbType} database (read-only).`;

  const annotations = {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false, // Metrics change from call to call, unlike explain_sql's plan output
    openWorldHint: false,
  };

  return {
    name,
    description,
    schema: healthCheckSchema,
    annotations,
  };
}

/**
 * Convert custom tool parameter configs to Tool parameter format
 * @param params - Parameter configurations from custom tool
 * @returns Array of tool parameters
 */
function customParamsToToolParams(params: ParameterConfig[] | undefined): ToolParameter[] {
  if (!params || params.length === 0) {
    return [];
  }

  return params.map((param) =>
    isBoundParameter(param)
      ? {
          name: param.name,
          type: param.type,
          required: false,
          description: `Filled in by DBHub from ${param.from}`,
          from: param.from,
        }
      : {
          name: param.name,
          type: param.type,
          required: param.required !== false && param.default === undefined,
          description: param.description,
        }
  );
}

/**
 * Metadata builder for each built-in tool. The single place that maps a
 * built-in tool name to its per-source name, description, schema and
 * annotations: registration (tools/index.ts) and the API / startup tool list
 * (getToolsForSource) both go through it, so a new built-in cannot be
 * registered under one description and listed under another — or, as
 * health_check once was, not recognised by the listing at all.
 */
const BUILTIN_TOOL_METADATA: Record<BuiltinToolName, (sourceId: string, config: Config) => ToolMetadata> = {
  [BUILTIN_TOOL_EXECUTE_SQL]: getExecuteSqlMetadata,
  [BUILTIN_TOOL_SEARCH_OBJECTS]: getSearchObjectsMetadata,
  [BUILTIN_TOOL_EXPLAIN_SQL]: getExplainSqlMetadata,
  [BUILTIN_TOOL_HEALTH_CHECK]: getHealthCheckMetadata,
  [BUILTIN_TOOL_EXECUTE_COMMAND]: getExecuteCommandMetadata,
};

/**
 * Get a built-in tool's metadata for a specific source
 */
export function getBuiltinToolMetadata(
  name: BuiltinToolName,
  sourceId: string,
  config: Config
): ToolMetadata {
  return BUILTIN_TOOL_METADATA[name](sourceId, config);
}

/**
 * search_objects parameters for the API response. Listed by hand because
 * zodToParameters does not unwrap `.default()`, which would report the
 * defaulted fields (pattern, detail_level, limit) as required.
 */
const SEARCH_OBJECTS_API_PARAMETERS: ToolParameter[] = [
  {
    name: "object_type",
    type: "string",
    required: true,
    description: "Object type to search",
  },
  {
    name: "pattern",
    type: "string",
    required: false,
    description: "LIKE pattern (% = any chars, _ = one char, \\ escapes them)",
  },
  {
    name: "schema",
    type: "string",
    required: false,
    description: "Filter to schema",
  },
  {
    name: "table",
    type: "string",
    required: false,
    description: "Filter to table (requires schema; column/index only)",
  },
  {
    name: "detail_level",
    type: "string",
    required: false,
    description: "Detail: names (minimal), summary (metadata), full (all)",
  },
  {
    name: "limit",
    type: "integer",
    required: false,
    description: "Max results",
  },
];

/**
 * Build a built-in tool's metadata for the API response
 */
function buildBuiltinTool(name: BuiltinToolName, sourceId: string, toolConfig: ToolConfig, config: Config): Tool {
  const metadata = getBuiltinToolMetadata(name, sourceId, config);
  const tool: Tool = {
    name: metadata.name,
    description: metadata.description,
    parameters:
      name === BUILTIN_TOOL_SEARCH_OBJECTS
        ? SEARCH_OBJECTS_API_PARAMETERS
        : zodToParameters(metadata.schema),
  };

  if (isAlwaysReadOnlyTool(name)) {
    tool.readonly = true;
  } else {
    // execute_sql and execute_command: read-only and row-capped only as configured
    tool.readonly = "readonly" in toolConfig ? toolConfig.readonly : undefined;
    if (name === BUILTIN_TOOL_EXECUTE_COMMAND) {
      const sourceType = resolveSourceType(config.sources.get(sourceId)!.config);
      if (isExecuteCommandReadOnly(sourceType, tool.readonly)) {
        tool.readonly = true;
      }
    }
    tool.max_rows = "max_rows" in toolConfig ? toolConfig.max_rows : undefined;
  }
  return tool;
}

/**
 * Build custom tool metadata for API response
 */
function buildCustomTool(toolConfig: CustomToolConfig, config: Config): Tool {
  const sourceType = resolveSourceType(config.sources.get(toolConfig.source)!.config);
  return {
    name: toolConfig.name,
    description: toolConfig.description,
    parameters: customParamsToToolParams(toolConfig.parameters),
    statement: toolConfig.statement,
    placeholders: isSqlConnectorType(sourceType)
      ? findPlaceholders(toolConfig.statement, sourceType).map(({ start, end, index }) => ({
          start,
          end,
          parameter: toolConfig.parameters![index].name,
        }))
      : [],
    readonly: toolConfig.readonly,
    max_rows: toolConfig.max_rows,
  };
}

/**
 * Get tools for a specific source (API response format)
 * Only includes tools that are actually enabled in the ToolRegistry
 * @param sourceId - The source ID to get tools for
 * @returns Array of enabled tools with simplified parameters
 */
export function getToolsForSource(sourceId: string, config: Config): Tool[] {
  return config.tools
    .getEnabledToolConfigs(sourceId)
    .map((toolConfig) =>
      isCustomToolConfig(toolConfig)
        ? buildCustomTool(toolConfig, config)
        : buildBuiltinTool(toolConfig.name, sourceId, toolConfig, config)
    );
}
