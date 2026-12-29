import { z } from "zod";
import { isSqlConnectorType, type Connector, type TableColumn, type TableIndex } from "../connectors/interface.js";
import { quoteQualifiedIdentifier } from "../utils/identifier-quoter.js";
import { runToolRequest, ToolError, type ToolBinding } from "../utils/tool-handler-helpers.js";
import { SEARCH_DEFAULTS as DEFAULTS, SEARCH_DETAIL_LEVELS, SEARCH_LIMIT, SEARCH_OBJECT_TYPES } from "./search-options.js";

export const searchDatabaseObjectsInputSchema = z.object({
  object_type: z
    .enum(SEARCH_OBJECT_TYPES)
    .describe("Object type to search"),
  pattern: z
    .string()
    .default(DEFAULTS.pattern)
    .describe("LIKE pattern (% = any chars, _ = one char, \\ escapes them)"),
  schema: z
    .string()
    .optional()
    .describe("Filter to schema"),
  table: z
    .string()
    .optional()
    .describe("Filter to table (requires schema; column/index only)"),
  detail_level: z
    .enum(SEARCH_DETAIL_LEVELS)
    .default(DEFAULTS.detail_level)
    .describe("Detail: names (minimal), summary (metadata), full (all)"),
  limit: z
    .number()
    .int()
    .gt(SEARCH_LIMIT.min - 1) // Keep the exclusive lower bound in the MCP schema.
    .max(SEARCH_LIMIT.max)
    .default(DEFAULTS.limit)
    .describe("Max results"),
});

export type SearchInput = z.input<typeof searchDatabaseObjectsInputSchema>;
type Search = z.infer<typeof searchDatabaseObjectsInputSchema>;
type Match = { name: string; schema?: string; table?: string };

/**
 * Convert SQL LIKE pattern to JavaScript regex
 * Supports % (any chars) and _ (single char), and a backslash before %, _ or
 * another backslash to match that character literally, as LIKE does by
 * default on PostgreSQL and MySQL (`order\_%` finds `order_items` but not
 * `orders`). A backslash before anything else is kept as is.
 */
function likePatternToRegex(pattern: string): RegExp {
  const literal = (char: string) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    const next = pattern[i + 1];
    if (char === "\\" && (next === "%" || next === "_" || next === "\\")) {
      source += literal(next);
      i++;
    } else if (char === "%") {
      source += ".*";
    } else if (char === "_") {
      source += ".";
    } else {
      source += literal(char);
    }
  }

  return new RegExp(`^${source}$`, "i");
}

async function resolveSchemas(connector: Connector, schema?: string): Promise<string[]> {
  if (schema) {
    const schemas = await connector.getSchemas();
    if (!schemas.includes(schema)) {
      throw new ToolError(
        `Schema '${schema}' does not exist. Available schemas: ${schemas.join(", ")}`,
        "SCHEMA_NOT_FOUND"
      );
    }
    return [schema];
  }

  // Stay in the database named in the DSN when the server exposes several.
  const defaultSchema = await connector.getDefaultSchema?.();
  return defaultSchema ? [defaultSchema] : connector.getSchemas();
}

// Fall back to COUNT(*) only when there is no native estimate method.
async function getTableRowCount(connector: Connector, tableName: string, schemaName: string): Promise<number | null> {
  try {
    if (connector.getTableRowCount) {
      return await connector.getTableRowCount(tableName, schemaName);
    }

    // A document source has no SQL to count with.
    if (!isSqlConnectorType(connector.id)) {
      return null;
    }

    const table = quoteQualifiedIdentifier(tableName, schemaName, connector.id);
    const result = await connector.executeSQL(`SELECT COUNT(*) as count FROM ${table}`, { maxRows: 1, readonly: true });
    const row = result.resultSets[0]?.rows[0];
    return row ? Number(row.count || row.COUNT || 0) : null;
  } catch {
    return null;
  }
}

// Redis has a single schema. Skipping a failed SCAN or HSCAN would make it look empty.
function rethrowSampleFailure(connector: Connector, search: Search, error: unknown): void {
  if (connector.id === "redis" && ["schema", "table", "column"].includes(search.object_type)) {
    throw error;
  }
}

function columnDetails(column: TableColumn) {
  return {
    name: column.column_name,
    type: column.data_type,
    nullable: column.is_nullable === "YES",
    default: column.column_default,
    ...(column.description ? { description: column.description } : {}),
  };
}

function indexDetails(index: TableIndex) {
  return {
    name: index.index_name,
    columns: index.column_names,
    ...(index.included_columns?.length ? { included_columns: index.included_columns } : {}),
    unique: index.is_unique,
    primary: index.is_primary,
  };
}

async function tableOrViewDetails(connector: Connector, schema: string, name: string, search: Search) {
  const isTable = search.object_type === "table";
  const full = search.detail_level === "full";
  try {
    const columns = await connector.getTableSchema(name, schema);
    // Some engines reject index lookups on views. Never count their rows either.
    const indexes = full && isTable ? await connector.getTableIndexes(name, schema) : [];
    const rowCount = isTable ? await getTableRowCount(connector, name, schema) : undefined;
    const comment = await connector.getTableComment?.(name, schema).catch(() => null);
    return {
      column_count: columns.length,
      row_count: rowCount,
      ...(comment ? { comment } : {}),
      ...(full ? { columns: columns.map(columnDetails), indexes: indexes.map(indexDetails) } : {}),
    };
  } catch (error) {
    rethrowSampleFailure(connector, search, error);
    return full
      ? { error: `Unable to fetch full details: ${(error as Error).message}` }
      : { column_count: null, row_count: isTable ? null : undefined };
  }
}

async function routineDetails(connector: Connector, schema: string, name: string, full: boolean) {
  try {
    const details = await connector.getStoredProcedureDetail(name, schema);
    return {
      type: details.procedure_type,
      language: details.language,
      parameters: full ? details.parameter_list : undefined,
      return_type: details.return_type,
      definition: full ? details.definition : undefined,
    };
  } catch (error) {
    return { error: `Unable to fetch details: ${(error as Error).message}` };
  }
}

async function tablesForSearch(connector: Connector, schema: string, search: Search) {
  if (search.table) return [search.table];
  if (search.object_type === "index") return connector.getTables(schema);

  // Include view columns when supported, after the table columns.
  const [tables, views] = await Promise.all([
    connector.getTables(schema),
    Promise.resolve(connector.getViews(schema)).catch(() => []),
  ]);
  return [...tables, ...(views ?? [])];
}

async function searchColumnsAndIndexes(
  connector: Connector,
  schema: string,
  search: Search,
  pattern: RegExp,
  limit: number
) {
  const tables = await tablesForSearch(connector, schema, search);
  const results: Match[] = [];
  for (const table of tables) {
    try {
      const members = search.object_type === "column"
        ? await connector.getTableSchema(table, schema)
        : await connector.getTableIndexes(table, schema);
      for (const member of members) {
        const isColumn = "column_name" in member;
        const name = isColumn ? member.column_name : member.index_name;
        if (!pattern.test(name)) continue;

        const match = { name, table, schema };
        if (search.detail_level !== "names") {
          Object.assign(match, isColumn ? columnDetails(member) : indexDetails(member));
        }
        results.push(match);
        if (results.length === limit) return results;
      }
    } catch (error) {
      // A table can be inaccessible even if the rest of its schema is readable.
      rethrowSampleFailure(connector, search, error);
    }
  }
  return results;
}

async function searchObjects(connector: Connector, search: Search): Promise<Match[]> {
  const { object_type: type, detail_level: level, table } = search;
  if (table && !search.schema) {
    throw new ToolError("The 'table' parameter requires 'schema' to be specified", "SCHEMA_REQUIRED");
  }
  if (table && type !== "column" && type !== "index") {
    throw new ToolError(
      `The 'table' parameter only applies to object_type 'column' or 'index', not '${type}'`,
      "INVALID_TABLE_FILTER"
    );
  }

  if (!SEARCH_OBJECT_TYPES.includes(type)) {
    throw new ToolError(`Unsupported object_type: ${type}`, "INVALID_OBJECT_TYPE");
  }

  const schemas = await resolveSchemas(connector, search.schema);
  const pattern = likePatternToRegex(search.pattern);
  // Probe one extra match to detect truncation, but only fetch details for the page.
  const limit = search.limit + 1;
  if (type === "schema") {
    const names = schemas.filter((name) => pattern.test(name)).slice(0, limit);
    if (level === "names") return names.map((name) => ({ name }));
    return Promise.all(names.map(async (name, index) => {
      if (index === search.limit) return { name };
      try {
        return { name, table_count: (await connector.getTables(name)).length };
      } catch (error) {
        rethrowSampleFailure(connector, search, error);
        return { name, table_count: 0 };
      }
    }));
  }

  const results: Match[] = [];
  for (const schema of schemas) {
    if (results.length >= limit) break;
    try {
      if (type === "column" || type === "index") {
        const matches = await searchColumnsAndIndexes(connector, schema, search, pattern, limit - results.length);
        results.push(...matches);
        continue;
      }

      let names: string[];
      if (type === "table") names = await connector.getTables(schema);
      else if (type === "view") names = await connector.getViews(schema);
      else names = await connector.getStoredProcedures(schema, type);

      for (const name of names) {
        if (!pattern.test(name)) continue;
        const match = { name, schema };
        if (level !== "names" && results.length < search.limit) {
          const details = type === "table" || type === "view"
            ? await tableOrViewDetails(connector, schema, name, search)
            : await routineDetails(connector, schema, name, level === "full");
          Object.assign(match, details);
        }
        results.push(match);
        if (results.length === limit) break;
      }
    } catch (error) {
      // Skip inaccessible schemas.
      rethrowSampleFailure(connector, search, error);
    }
  }
  return results;
}

export function createSearchDatabaseObjectsToolHandler(binding: ToolBinding) {
  return async (args: SearchInput, extra: unknown) => {
    const {
      object_type, schema, table,
      pattern = DEFAULTS.pattern,
      detail_level = DEFAULTS.detail_level,
      limit = DEFAULTS.limit,
    } = args;
    const filters = { object_type, pattern, schema, table, detail_level };

    return runToolRequest(
      {
        binding,
        sql: `search_objects(object_type=${object_type}, pattern=${pattern}, schema=${schema || "all"}, table=${table || "all"}, detail_level=${detail_level})`,
        extra,
        describeError: (error) => ({
          message: `Error searching database objects: ${error.message}`,
          code: "SEARCH_ERROR",
        }),
      },
      async ({ connect }) => {
        const source = await connect();
        // One view for the whole search, where the engine's objects come from a sample
        const connector = source.beginSearch?.() ?? source;

        const results = await searchObjects(connector, { ...filters, limit });
        const truncated = results.length > limit;
        const page = truncated ? results.slice(0, limit) : results;
        // A document source has no declared columns: whenever fields are
        // part of the answer, say where they come from.
        const listsFields =
          object_type === "column" || ((object_type === "table" || object_type === "view") && detail_level !== "names");
        const note =
          connector.id === "mongodb" && listsFields
            ? "Fields are inferred from a sample of up to 100 documents per collection, so one that few documents hold may be missing."
            : connector.id === "redis" && ["table", "column"].includes(object_type)
              ? "Namespaces are inferred from a sample of up to 10,000 keys, and a comment says whether its count is counted or estimated. " +
                "A namespace name is a label, not a SCAN pattern: {id} stands for exactly one segment; read the example key as it is, unless its comment says it is bytes shown as hex. " +
                "Fields are sampled from up to 100 hashes per namespace, so one may be missing."
              : undefined;
        return {
          ...filters,
          count: page.length,
          results: page,
          truncated,
          ...(note ? { note } : {}),
        };
      }
    );
  };
}
