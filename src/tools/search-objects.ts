import { samplingFor } from "../connectors/search-sampling.js";
import { z } from "zod";
import { isSqlConnectorType, type Connector, type RelationSummary, type RoutineSummary, type TableColumn, type TableIndex } from "../connectors/interface.js";
import { isPublicKeyRefusal } from "../connectors/mysql/options.js";
import { connectionFailure } from "../utils/error-classifier.js";
import { quoteQualifiedIdentifier } from "../utils/identifier-quoter.js";
import { runToolRequest, ToolError, type ToolBinding } from "../utils/tool-handler-helpers.js";
import { formatSearchObjectsCall, SEARCH_DEFAULTS as DEFAULTS, SEARCH_DETAIL_LEVELS, SEARCH_LIMIT, SEARCH_OBJECT_TYPES } from "./search-options.js";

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

  // Wildcards include line breaks and _ consumes one Unicode code point.
  return new RegExp(`^${source}$`, "isu");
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
  } catch (error) {
    rethrowConnectionFailure(connector, error);
    return null;
  }
}

/**
 * The fallbacks below are for a catalog read the server refused: a view it
 * will not list, a table or a schema this user may not see. A source that
 * cannot be reached, or that no longer takes this login, answers nothing at
 * all, and going on without it would report a database that has tables as an
 * empty one. That is the call's error, not something to leave out.
 */
function rethrowConnectionFailure(connector: Connector, error: unknown): void {
  const failure = connectionFailure(error, connector.id);
  if (failure && !isMongodbRefusal(connector, failure, error)) {
    throw error;
  }
  // A MySQL login that did not happen. It is left unclassified so that its
  // message, which says what to set on the source, reaches the caller.
  if (isPublicKeyRefusal(error)) {
    throw error;
  }
}

/** MongoDB's AuthenticationFailed, which only a login gets. */
const MONGODB_LOGIN_FAILED = 18;

/**
 * MongoDB refuses a command on a database this user may not read with an
 * error the classifier takes for a failed login: Unauthorized, or on Atlas
 * AtlasError, which a failed login there carries as well. That database is
 * one to skip. Only AuthenticationFailed is a login and nothing else.
 */
function isMongodbRefusal(connector: Connector, failure: string, error: unknown): boolean {
  return (
    connector.id === "mongodb" &&
    failure === "AUTH_FAILED" &&
    (error as { code?: unknown } | null)?.code !== MONGODB_LOGIN_FAILED
  );
}

/** `value` in place of a catalog read the server refused. */
function unlessConnectionFailed<T>(connector: Connector, value: T): (error: unknown) => T {
  return (error) => {
    rethrowConnectionFailure(connector, error);
    return value;
  };
}

// Redis has a single schema. Skipping a failed SCAN or HSCAN would make it look empty.
function rethrowSampleFailure(connector: Connector, search: Search, error: unknown): void {
  if (connector.id === "redis" && ["schema", "table", "column"].includes(search.object_type)) {
    throw error;
  }
}

/** What no fallback may go on without. */
function rethrowUnskippable(connector: Connector, search: Search, error: unknown): void {
  rethrowSampleFailure(connector, search, error);
  rethrowConnectionFailure(connector, error);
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

async function tableOrViewDetails(
  connector: Connector, schema: string, name: string, search: Search, knownColumns?: TableColumn[]
) {
  const isTable = search.object_type === "table";
  const full = search.detail_level === "full";
  try {
    const columns = knownColumns ?? await connector.getTableSchema(name, schema);
    // Some engines reject index lookups on views. Never count their rows either.
    const indexes = full && isTable ? await connector.getTableIndexes(name, schema) : [];
    const comment = await connector.getTableComment?.(name, schema).catch(unlessConnectionFailed(connector, null));
    return {
      column_count: columns.length,
      row_count: isTable ? await getTableRowCount(connector, name, schema) : undefined,
      ...(comment ? { comment } : {}),
      ...(full ? { columns: columns.map(columnDetails), indexes: indexes.map(indexDetails) } : {}),
    };
  } catch (error) {
    rethrowUnskippable(connector, search, error);
    return full
      ? { error: `Unable to fetch full details: ${(error as Error).message}` }
      : { column_count: null, row_count: isTable ? null : undefined };
  }
}

async function routineDetails(connector: Connector, schema: string, name: string, type: "function" | "procedure", full: boolean) {
  try {
    const details = await connector.getStoredProcedureDetail(name, schema, type);
    return {
      type: details.procedure_type,
      language: details.language,
      parameters: full ? details.parameter_list : undefined,
      return_type: details.return_type,
      definition: full ? details.definition : undefined,
    };
  } catch (error) {
    rethrowConnectionFailure(connector, error);
    return { error: `Unable to fetch details: ${(error as Error).message}` };
  }
}

async function tablesForSearch(connector: Connector, schema: string, search: Search) {
  if (search.table) return [search.table];
  if (search.object_type === "index") return connector.getTables(schema);

  // View columns come after the table columns. Tables stay searchable when views cannot be listed.
  const [tables, views] = await Promise.all([
    connector.getTables(schema),
    Promise.resolve(connector.getViews(schema)).catch(unlessConnectionFailed(connector, [])),
  ]);
  return [...tables, ...(views ?? [])];
}

// Bound each catalog read and stop fetching batches as soon as the page and probe are filled.
const TABLE_BATCH_SIZE = 100;

async function searchColumnsAndIndexes(
  connector: Connector,
  schema: string,
  search: Search,
  pattern: RegExp,
  limit: number
) {
  const tables = await tablesForSearch(connector, schema, search);
  const results: Match[] = [];
  const detailed = search.detail_level !== "names";
  type Members = Map<string, (string | TableColumn)[]>;
  const batch: ((schema: string, tables: readonly string[]) => Promise<Members>) | undefined =
    search.object_type === "index" ? (detailed ? undefined : connector.getIndexNames) : connector.getColumns;
  let names: Members | undefined;
  let nextBatch = 0;
  for (const [i, table] of tables.entries()) {
    if (batch && i === nextBatch) {
      // Details read 1 table, then 10, then groups of 100: a search that fills its page early reads little more than it needs.
      nextBatch += !detailed ? TABLE_BATCH_SIZE : i === 0 ? 1 : i === 1 ? 10 : TABLE_BATCH_SIZE;
      // A failed batch falls back to individual lookups so one inaccessible table cannot hide the rest.
      names = await batch.call(connector, schema, tables.slice(i, nextBatch)).catch(unlessConnectionFailed(connector, undefined));
    }
    try {
      const members = names
        ? names.get(table) ?? []
        : search.object_type === "column"
          ? await connector.getTableSchema(table, schema)
          : await connector.getTableIndexes(table, schema);
      for (const member of members) {
        const name = typeof member === "string" ? member : "column_name" in member ? member.column_name : member.index_name;
        if (!pattern.test(name)) continue;

        const match = { name, table, schema };
        if (search.detail_level !== "names" && typeof member !== "string") {
          Object.assign(match, "column_name" in member ? columnDetails(member) : indexDetails(member));
        }
        results.push(match);
        if (results.length === limit) return results;
      }
    } catch (error) {
      // A table can be inaccessible even if the rest of its schema is readable.
      rethrowUnskippable(connector, search, error);
    }
  }
  return results;
}

function validateFilters({ object_type: type, schema, table }: SearchInput): void {
  if (table && !schema) {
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
}

async function searchObjects(connector: Connector, search: Search): Promise<Match[]> {
  const { object_type: type, detail_level: level } = search;
  const schemas = await resolveSchemas(connector, search.schema);
  // Redis has no indexes. Listing its tables would sample the keyspace for nothing.
  if (type === "index" && connector.id === "redis") return [];
  const pattern = likePatternToRegex(search.pattern);
  // Probe one extra match to detect truncation, but only fetch details for the page.
  const limit = search.limit + 1;
  if (type === "schema") {
    const names = schemas.filter((name) => pattern.test(name)).slice(0, limit);
    if (level === "names" || !names.length) return names.map((name) => ({ name }));
    // Only count the page, excluding the extra match used to detect truncation.
    return Promise.all(names.map(async (name, index) => {
      if (index === search.limit) return { name };
      try {
        return { name, table_count: (await connector.getTables(name)).length };
      } catch (error) {
        rethrowUnskippable(connector, search, error);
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

      let entries: string[] | RelationSummary[] | RoutineSummary[];
      if (type === "table" || type === "view") {
        const summaries = level === "summary" ? await connector.getRelationSummaries?.(schema, type).catch(unlessConnectionFailed(connector, null)) : null;
        entries = summaries ?? await (type === "table" ? connector.getTables(schema) : connector.getViews(schema));
      } else {
        const summaries = level === "summary" ? await connector.getRoutineSummaries?.(schema, type).catch(unlessConnectionFailed(connector, null)) : null;
        entries = summaries ?? await connector.getStoredProcedures(schema, type);
      }

      // Read the columns of the whole page at once. The probe past it gets no details.
      let columns: Map<string, TableColumn[]> | undefined;
      if (level === "full" && (type === "table" || type === "view") && connector.getColumns) {
        const page = entries.map(entry => typeof entry === "string" ? entry : entry.name)
          .filter(name => pattern.test(name)).slice(0, search.limit - results.length);
        // A failed read leaves each result to its own lookup, which reports the failure.
        if (page.length) columns = await connector.getColumns(schema, page).catch(unlessConnectionFailed(connector, undefined));
      }

      for (const entry of entries) {
        const name = typeof entry === "string" ? entry : entry.name;
        if (!pattern.test(name)) continue;
        const match = typeof entry === "string" ? { name, schema } : { ...entry, schema };
        const needsDetails = typeof entry === "string" || ("column_count" in entry && entry.column_count === null);
        if (needsDetails && level !== "names" && results.length < search.limit) {
          const details = type === "table" || type === "view"
            ? await tableOrViewDetails(connector, schema, name, search, columns && (columns.get(name) ?? []))
            : await routineDetails(connector, schema, name, type, level === "full");
          Object.assign(match, details);
        } else if (type === "table" && typeof entry !== "string" && !("row_count" in entry) && results.length < search.limit) {
          // Keep exact counts on engines whose grouped catalog read only provides columns and comments.
          Object.assign(match, { row_count: await getTableRowCount(connector, name, schema) });
        }
        results.push(match);
        if (results.length === limit) break;
      }
    } catch (error) {
      // Skip inaccessible schemas.
      rethrowUnskippable(connector, search, error);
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
        sql: formatSearchObjectsCall(binding.name, { ...filters, limit }),
        extra,
        describeError: (error) => ({
          message: `Error searching database objects: ${error.message}`,
          code: "SEARCH_ERROR",
        }),
      },
      async ({ connect }) => {
        validateFilters(filters);
        const source = await connect();
        // One view for the whole search, where the engine's objects come from a sample
        const connector = source.beginSearch?.() ?? source;

        const results = await searchObjects(connector, { ...filters, limit });
        const truncated = results.length > limit;
        const page = truncated ? results.slice(0, limit) : results;
        const note = samplingFor(connector.id)?.note(object_type, detail_level);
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
