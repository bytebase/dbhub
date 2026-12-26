import { z } from "zod";
import { isSqlConnectorType, type Connector } from "../connectors/interface.js";
import { quoteQualifiedIdentifier } from "../utils/identifier-quoter.js";
import { BUILTIN_TOOL_SEARCH_OBJECTS } from "./builtin-tools.js";
import { resolveTrackedToolName, runToolRequest, ToolError } from "../utils/tool-handler-helpers.js";

/**
 * Object types that can be searched
 */
export type DatabaseObjectType = "schema" | "table" | "view" | "column" | "procedure" | "function" | "index";

/**
 * Detail level for search results
 * - names: Just object names (minimal tokens)
 * - summary: Names + brief metadata (row count, column count, etc.)
 * - full: Complete structure details
 */
export type DetailLevel = "names" | "summary" | "full";

// Schema for search_objects tool (unified search and list)
export const searchDatabaseObjectsSchema = {
  object_type: z
    .enum(["schema", "table", "view", "column", "procedure", "function", "index"])
    .describe("Object type to search"),
  pattern: z
    .string()
    .optional()
    .default("%")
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
    .enum(["names", "summary", "full"])
    .default("names")
    .describe("Detail: names (minimal), summary (metadata), full (all)"),
  limit: z
    .number()
    .int()
    .positive()
    .max(1000)
    .default(100)
    .describe("Max results"),
};

// Wrapped once at module scope: createServer() runs per HTTP request and
// registration converts the schema eagerly.
export const searchDatabaseObjectsInputSchema = z.object(searchDatabaseObjectsSchema);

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

/**
 * Resolve the set of schemas a search should scope to when the caller did not
 * pass an explicit `schema` filter.
 *
 * Prefers the connector's default schema (e.g. the database named in a
 * MySQL/MariaDB DSN) so searches don't leak across every database on the
 * server. When the connector reports no default (null) — or doesn't implement
 * getDefaultSchema at all — it falls back to the full getSchemas() list, which
 * for PostgreSQL/SQL Server/SQLite/DuckDB is already scoped to the connected database.
 */
async function resolveDefaultSchemas(connector: Connector): Promise<string[]> {
  if (connector.getDefaultSchema) {
    const defaultSchema = await connector.getDefaultSchema();
    if (defaultSchema) {
      return [defaultSchema];
    }
  }
  return connector.getSchemas();
}

/**
 * Get row count estimate for a table.
 * Prefers the connector's native statistics-based method (e.g. pg_class.reltuples)
 * when available, falling back to COUNT(*) for connectors that don't implement it.
 */
async function getTableRowCount(
  connector: Connector,
  tableName: string,
  schemaName?: string
): Promise<number | null> {
  try {
    if (connector.getTableRowCount) {
      return await connector.getTableRowCount(tableName, schemaName);
    }

    // A document source has no SQL to count with.
    if (!isSqlConnectorType(connector.id)) {
      return null;
    }

    // Fallback: COUNT(*) for connectors without a statistics-based implementation
    const qualifiedTable = quoteQualifiedIdentifier(tableName, schemaName, connector.id);
    const countQuery = `SELECT COUNT(*) as count FROM ${qualifiedTable}`;
    // search_objects is a read-only tool, so pass readonly through to engage the
    // connector's engine-level backstop. The SQL here is server-generated, but
    // keeping the flag set makes "read-only tools always execute read-only" an
    // invariant that holds by inspection rather than by argument.
    const result = await connector.executeSQL(countQuery, { maxRows: 1, readonly: true });

    const rows = result.resultSets[0]?.rows;
    if (rows && rows.length > 0) {
      return Number(rows[0].count || rows[0].COUNT || 0);
    }
  } catch (error) {
    // If we can't get row count, return null (not critical)
    return null;
  }
  return null;
}

/**
 * Get table comment from the connector if supported.
 */
async function getTableComment(
  connector: Connector,
  tableName: string,
  schemaName?: string
): Promise<string | null> {
  try {
    if (connector.getTableComment) {
      return await connector.getTableComment(tableName, schemaName);
    }
    return null;
  } catch (error) {
    return null;
  }
}

/**
 * The search functions skip a schema or table they cannot read, which suits
 * an engine with many. Redis has one schema, and its tables and columns come
 * from a sample: a user who may not run SCAN or HSCAN would get a successful,
 * empty answer and take the database for empty. So a Redis failure is thrown.
 */
function rethrowSampleFailure(connector: Connector, error: unknown): void {
  if (connector.id === "redis") {
    throw error;
  }
}

/**
 * Search for schemas
 */
async function searchSchemas(
  connector: Connector,
  pattern: string,
  detailLevel: DetailLevel,
  limit: number
): Promise<any[]> {
  const schemas = await resolveDefaultSchemas(connector);
  const regex = likePatternToRegex(pattern);
  const matched = schemas.filter((schema: string) => regex.test(schema)).slice(0, limit);

  if (detailLevel === "names") {
    return matched.map((name: string) => ({ name }));
  }

  // For summary and full, add table count
  const results = await Promise.all(
    matched.map(async (schemaName: string) => {
      try {
        const tables = await connector.getTables(schemaName);
        return {
          name: schemaName,
          table_count: tables.length,
        };
      } catch (error) {
        rethrowSampleFailure(connector, error);
        return {
          name: schemaName,
          table_count: 0,
        };
      }
    })
  );

  return results;
}

/**
 * Search for tables
 */
async function searchTables(
  connector: Connector,
  pattern: string,
  schemaFilter: string | undefined,
  detailLevel: DetailLevel,
  limit: number
): Promise<any[]> {
  const regex = likePatternToRegex(pattern);
  const results: any[] = [];

  // Get schemas to search
  let schemasToSearch: string[];
  if (schemaFilter) {
    schemasToSearch = [schemaFilter];
  } else {
    schemasToSearch = await resolveDefaultSchemas(connector);
  }

  // Search tables in each schema
  for (const schemaName of schemasToSearch) {
    if (results.length >= limit) break;

    try {
      const tables = await connector.getTables(schemaName);
      const matched = tables.filter((table: string) => regex.test(table));

      for (const tableName of matched) {
        if (results.length >= limit) break;

        if (detailLevel === "names") {
          results.push({
            name: tableName,
            schema: schemaName,
          });
        } else if (detailLevel === "summary") {
          // Get column count and table comment for summary
          try {
            const columns = await connector.getTableSchema(tableName, schemaName);
            const rowCount = await getTableRowCount(connector, tableName, schemaName);
            const comment = await getTableComment(connector, tableName, schemaName);

            results.push({
              name: tableName,
              schema: schemaName,
              column_count: columns.length,
              row_count: rowCount,
              ...(comment ? { comment } : {}),
            });
          } catch (error) {
            rethrowSampleFailure(connector, error);
            results.push({
              name: tableName,
              schema: schemaName,
              column_count: null,
              row_count: null,
            });
          }
        } else {
          // full detail
          try {
            const columns = await connector.getTableSchema(tableName, schemaName);
            const indexes = await connector.getTableIndexes(tableName, schemaName);
            const rowCount = await getTableRowCount(connector, tableName, schemaName);
            const comment = await getTableComment(connector, tableName, schemaName);

            results.push({
              name: tableName,
              schema: schemaName,
              column_count: columns.length,
              row_count: rowCount,
              ...(comment ? { comment } : {}),
              columns: columns.map((col: any) => ({
                name: col.column_name,
                type: col.data_type,
                nullable: col.is_nullable === "YES",
                default: col.column_default,
                ...(col.description ? { description: col.description } : {}),
              })),
              indexes: indexes.map((idx: any) => ({
                name: idx.index_name,
                columns: idx.column_names,
                ...(idx.included_columns?.length ? { included_columns: idx.included_columns } : {}),
                unique: idx.is_unique,
                primary: idx.is_primary,
              })),
            });
          } catch (error) {
            rethrowSampleFailure(connector, error);
            results.push({
              name: tableName,
              schema: schemaName,
              error: `Unable to fetch full details: ${(error as Error).message}`,
            });
          }
        }
      }
    } catch (error) {
      rethrowSampleFailure(connector, error);
      // Skip schemas we can't access
      continue;
    }
  }

  return results;
}

/**
 * Search for views
 */
async function searchViews(
  connector: Connector,
  pattern: string,
  schemaFilter: string | undefined,
  detailLevel: DetailLevel,
  limit: number
): Promise<any[]> {
  const regex = likePatternToRegex(pattern);
  const results: any[] = [];

  // Get schemas to search
  let schemasToSearch: string[];
  if (schemaFilter) {
    schemasToSearch = [schemaFilter];
  } else {
    schemasToSearch = await resolveDefaultSchemas(connector);
  }

  // Search views in each schema
  for (const schemaName of schemasToSearch) {
    if (results.length >= limit) break;

    try {
      const views = await connector.getViews(schemaName);
      const matched = views.filter((view: string) => regex.test(view));

      for (const viewName of matched) {
        if (results.length >= limit) break;

        if (detailLevel === "names") {
          results.push({
            name: viewName,
            schema: schemaName,
          });
        } else if (detailLevel === "summary") {
          // Get column count for summary
          try {
            const columns = await connector.getTableSchema(viewName, schemaName);
            const comment = await getTableComment(connector, viewName, schemaName);

            results.push({
              name: viewName,
              schema: schemaName,
              column_count: columns.length,
              ...(comment ? { comment } : {}),
            });
          } catch (error) {
            results.push({
              name: viewName,
              schema: schemaName,
              column_count: null,
            });
          }
        } else {
          // full detail
          // Note: indexes are intentionally not queried for views. Non-materialized
          // views generally don't expose meaningful indexes, and on some engines
          // getTableIndexes() throws for a view, which would otherwise discard the
          // columns/comment already fetched and degrade the whole result to an error.
          try {
            const columns = await connector.getTableSchema(viewName, schemaName);
            const comment = await getTableComment(connector, viewName, schemaName);

            results.push({
              name: viewName,
              schema: schemaName,
              column_count: columns.length,
              ...(comment ? { comment } : {}),
              columns: columns.map((col: any) => ({
                name: col.column_name,
                type: col.data_type,
                nullable: col.is_nullable === "YES",
                default: col.column_default,
                ...(col.description ? { description: col.description } : {}),
              })),
              indexes: [],
            });
          } catch (error) {
            results.push({
              name: viewName,
              schema: schemaName,
              error: `Unable to fetch full details: ${(error as Error).message}`,
            });
          }
        }
      }
    } catch (error) {
      // Skip schemas we can't access
      continue;
    }
  }

  return results;
}

/**
 * Search for columns
 */
async function searchColumns(
  connector: Connector,
  pattern: string,
  schemaFilter: string | undefined,
  tableFilter: string | undefined,
  detailLevel: DetailLevel,
  limit: number
): Promise<any[]> {
  const regex = likePatternToRegex(pattern);
  const results: any[] = [];

  // Get schemas to search
  let schemasToSearch: string[];
  if (schemaFilter) {
    schemasToSearch = [schemaFilter];
  } else {
    schemasToSearch = await resolveDefaultSchemas(connector);
  }

  // Search columns in tables and views across schemas
  for (const schemaName of schemasToSearch) {
    if (results.length >= limit) break;

    try {
      // Get tables (and views) to search
      let tablesToSearch: string[];
      if (tableFilter) {
        // If table filter is specified, only search that table/view
        tablesToSearch = [tableFilter];
      } else {
        // Otherwise search all tables AND views in the schema. Views are queryable
        // objects with columns, so column discovery should cover them too. The two
        // lookups are independent, so run them concurrently; getViews() may be
        // unsupported for some connectors/schemas, so degrade to no views.
        const [tables, views] = await Promise.all([
          connector.getTables(schemaName),
          Promise.resolve(connector.getViews(schemaName)).catch(() => [] as string[]),
        ]);
        tablesToSearch = [...tables, ...(views ?? [])];
      }

      for (const tableName of tablesToSearch) {
        if (results.length >= limit) break;

        try {
          const columns = await connector.getTableSchema(tableName, schemaName);
          const matchedColumns = columns.filter((col: any) => regex.test(col.column_name));

          for (const column of matchedColumns) {
            if (results.length >= limit) break;

            if (detailLevel === "names") {
              results.push({
                name: column.column_name,
                table: tableName,
                schema: schemaName,
              });
            } else {
              // summary and full are the same for columns
              results.push({
                name: column.column_name,
                table: tableName,
                schema: schemaName,
                type: column.data_type,
                nullable: column.is_nullable === "YES",
                default: column.column_default,
                ...(column.description ? { description: column.description } : {}),
              });
            }
          }
        } catch (error) {
          rethrowSampleFailure(connector, error);
          // Skip tables we can't access
          continue;
        }
      }
    } catch (error) {
      rethrowSampleFailure(connector, error);
      // Skip schemas we can't access
      continue;
    }
  }

  return results;
}

/**
 * Search for stored procedures and/or functions
 * @param routineType Optional filter: "procedure" for procedures only, "function" for functions only.
 *   If not provided, returns both.
 */
async function searchProcedures(
  connector: Connector,
  pattern: string,
  schemaFilter: string | undefined,
  detailLevel: DetailLevel,
  limit: number,
  routineType?: "procedure" | "function"
): Promise<any[]> {
  const regex = likePatternToRegex(pattern);
  const results: any[] = [];

  // Get schemas to search
  let schemasToSearch: string[];
  if (schemaFilter) {
    schemasToSearch = [schemaFilter];
  } else {
    schemasToSearch = await resolveDefaultSchemas(connector);
  }

  // Search procedures/functions in each schema
  for (const schemaName of schemasToSearch) {
    if (results.length >= limit) break;

    try {
      const procedures = await connector.getStoredProcedures(schemaName, routineType);
      const matched = procedures.filter((proc: string) => regex.test(proc));

      for (const procName of matched) {
        if (results.length >= limit) break;

        if (detailLevel === "names") {
          results.push({
            name: procName,
            schema: schemaName,
          });
        } else {
          // summary and full - get procedure details
          try {
            const details = await connector.getStoredProcedureDetail(procName, schemaName);
            results.push({
              name: procName,
              schema: schemaName,
              type: details.procedure_type,
              language: details.language,
              parameters: detailLevel === "full" ? details.parameter_list : undefined,
              return_type: details.return_type,
              definition: detailLevel === "full" ? details.definition : undefined,
            });
          } catch (error) {
            results.push({
              name: procName,
              schema: schemaName,
              error: `Unable to fetch details: ${(error as Error).message}`,
            });
          }
        }
      }
    } catch (error) {
      // Skip schemas we can't access or databases that don't support procedures
      continue;
    }
  }

  return results;
}

/**
 * Search for indexes
 */
async function searchIndexes(
  connector: Connector,
  pattern: string,
  schemaFilter: string | undefined,
  tableFilter: string | undefined,
  detailLevel: DetailLevel,
  limit: number
): Promise<any[]> {
  const regex = likePatternToRegex(pattern);
  const results: any[] = [];

  // Get schemas to search
  let schemasToSearch: string[];
  if (schemaFilter) {
    schemasToSearch = [schemaFilter];
  } else {
    schemasToSearch = await resolveDefaultSchemas(connector);
  }

  // Search indexes in tables across schemas
  for (const schemaName of schemasToSearch) {
    if (results.length >= limit) break;

    try {
      // Get tables to search
      let tablesToSearch: string[];
      if (tableFilter) {
        // If table filter is specified, only search that table
        tablesToSearch = [tableFilter];
      } else {
        // Otherwise search all tables in the schema
        tablesToSearch = await connector.getTables(schemaName);
      }

      for (const tableName of tablesToSearch) {
        if (results.length >= limit) break;

        try {
          const indexes = await connector.getTableIndexes(tableName, schemaName);
          const matchedIndexes = indexes.filter((idx: any) => regex.test(idx.index_name));

          for (const index of matchedIndexes) {
            if (results.length >= limit) break;

            if (detailLevel === "names") {
              results.push({
                name: index.index_name,
                table: tableName,
                schema: schemaName,
              });
            } else {
              // summary and full are the same for indexes
              results.push({
                name: index.index_name,
                table: tableName,
                schema: schemaName,
                columns: index.column_names,
                ...(index.included_columns?.length ? { included_columns: index.included_columns } : {}),
                unique: index.is_unique,
                primary: index.is_primary,
              });
            }
          }
        } catch (error) {
          // Skip tables we can't access
          continue;
        }
      }
    } catch (error) {
      // Skip schemas we can't access
      continue;
    }
  }

  return results;
}

/**
 * Create a search_database_objects tool handler
 */
export function createSearchDatabaseObjectsToolHandler(sourceId?: string) {
  return async (args: any, extra: any) => {
    const {
      object_type,
      pattern = "%",
      schema,
      table,
      detail_level = "names",
      limit = 100,
    } = args as {
      object_type: DatabaseObjectType;
      pattern?: string;
      schema?: string;
      table?: string;
      detail_level: DetailLevel;
      limit: number;
    };

    return runToolRequest(
      {
        sourceId,
        toolName: resolveTrackedToolName(sourceId, BUILTIN_TOOL_SEARCH_OBJECTS),
        sql: `search_objects(object_type=${object_type}, pattern=${pattern}, schema=${schema || "all"}, table=${table || "all"}, detail_level=${detail_level})`,
        extra,
        describeError: (error) => ({
          message: `Error searching database objects: ${(error as Error).message}`,
          code: "SEARCH_ERROR",
        }),
      },
      async (connect) => {
        const source = await connect();
        // One view for the whole search, where the engine's objects come from a sample
        const connector = source.beginSearch?.() ?? source;

        // Tool is already registered, so it's enabled (no need to check)

        // Validate table parameter
        if (table) {
          if (!schema) {
            throw new ToolError(
              "The 'table' parameter requires 'schema' to be specified",
              "SCHEMA_REQUIRED"
            );
          }
          if (!["column", "index"].includes(object_type)) {
            throw new ToolError(
              `The 'table' parameter only applies to object_type 'column' or 'index', not '${object_type}'`,
              "INVALID_TABLE_FILTER"
            );
          }
        }

        // Validate schema if provided
        if (schema) {
          const schemas = await connector.getSchemas();
          if (!schemas.includes(schema)) {
            throw new ToolError(
              `Schema '${schema}' does not exist. Available schemas: ${schemas.join(", ")}`,
              "SCHEMA_NOT_FOUND"
            );
          }
        }

        let results: any[] = [];
        // Probe one extra item so an exact-size result is not reported
        // as truncated when nothing was actually omitted.
        const probeLimit = limit + 1;

        // Route to appropriate search function
        switch (object_type) {
          case "schema":
            results = await searchSchemas(connector, pattern, detail_level, probeLimit);
            break;
          case "table":
            results = await searchTables(connector, pattern, schema, detail_level, probeLimit);
            break;
          case "view":
            results = await searchViews(connector, pattern, schema, detail_level, probeLimit);
            break;
          case "column":
            results = await searchColumns(connector, pattern, schema, table, detail_level, probeLimit);
            break;
          case "procedure":
            results = await searchProcedures(connector, pattern, schema, detail_level, probeLimit, "procedure");
            break;
          case "function":
            results = await searchProcedures(connector, pattern, schema, detail_level, probeLimit, "function");
            break;
          case "index":
            results = await searchIndexes(connector, pattern, schema, table, detail_level, probeLimit);
            break;
          default:
            throw new ToolError(`Unsupported object_type: ${object_type}`, "INVALID_OBJECT_TYPE");
        }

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
          object_type,
          pattern,
          schema,
          table,
          detail_level,
          count: page.length,
          results: page,
          truncated,
          ...(note ? { note } : {}),
        };
      }
    );
  };
}
