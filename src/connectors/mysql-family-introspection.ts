import type { RelationSummary, RoutineSummary, TableColumn, TableIndex, StoredProcedure } from "./interface.js";
import { readCatalog as readDeclaredCatalog, type CatalogRunner, type EngineCatalog } from "./catalog-reads.js";
import { groupIndexColumns, groupRelations, type RelationRow } from "./introspection-utils.js";
import { quoteQualifiedIdentifier } from "../utils/identifier-quoter.js";

/**
 * Shared row-array query adapter for health checks and introspection. Lets MySQL
 * (mysql2, returns [rows, fields]) and MariaDB (mariadb, returns rows directly)
 * share one implementation despite their differing driver response shapes.
 * The connector's adapter also owns the "not connected" check, so every
 * function here may assume a live pool.
 */
export type MySQLFamilyQuery = (sql: string, params?: any[]) => Promise<any[]>;

// DATABASE() must run in the lookup itself. Another query could get a
// different pooled connection with a different default database.
function catalogScope(schema?: string, ...names: string[]): { schemaSql: string; params: string[] } {
  return schema
    ? { schemaSql: "?", params: [schema, ...names] }
    : { schemaSql: "DATABASE()", params: names };
}

async function readCatalog<T>(target: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    console.error(`Error getting ${target}:`, error);
    throw error;
  }
}

export function getSchemas(query: MySQLFamilyQuery): Promise<string[]> {
  return readCatalog("schemas", async () => {
    const rows = await query(`
      SELECT SCHEMA_NAME
      FROM INFORMATION_SCHEMA.SCHEMATA
      WHERE SCHEMA_NAME NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
      ORDER BY SCHEMA_NAME
    `);
    return rows.map((row) => row.SCHEMA_NAME);
  });
}

const RELATION_FILTERS = {
  // MariaDB reports a table created WITH SYSTEM VERSIONING as 'SYSTEM VERSIONED'.
  tables: "TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED')",
  views: "TABLE_TYPE = 'VIEW'",
  both: "TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED', 'VIEW')",
};

function listRelations(query: MySQLFamilyQuery, kind: keyof typeof RELATION_FILTERS, schema?: string): Promise<RelationRow[]> {
  return readCatalog(kind, async () => {
    const { schemaSql, params } = catalogScope(schema);
    return query(
      `SELECT TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = ${schemaSql} AND ${RELATION_FILTERS[kind]}
       ORDER BY TABLE_NAME`,
      params
    );
  });
}

export async function getTables(query: MySQLFamilyQuery, schema?: string): Promise<string[]> {
  return (await listRelations(query, "tables", schema)).map(row => row.TABLE_NAME);
}

export async function getViews(query: MySQLFamilyQuery, schema?: string): Promise<string[]> {
  return (await listRelations(query, "views", schema)).map(row => row.TABLE_NAME);
}

export async function getTablesAndViews(query: MySQLFamilyQuery, schema?: string) {
  return groupRelations(await listRelations(query, "both", schema));
}

/** These engines' query for each declared catalog read. */
const CATALOG = {
  columns: {
    sql: ({ schema, inNames }) => `
      SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, DATA_TYPE AS data_type,
             IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default,
             COLUMN_COMMENT AS description
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ${schema} AND TABLE_NAME ${inNames}
      ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    value: ({ table_name: _, ...column }) => ({ ...column, description: column.description || null }) as TableColumn,
  },
  columnNames: {
    sql: ({ schema, inNames }) => `
      SELECT TABLE_NAME AS table_name, COLUMN_NAME AS name
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ${schema} AND TABLE_NAME ${inNames}
      ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    value: (row) => row.name,
  },
  indexNames: {
    sql: ({ schema, inNames }) => `
      SELECT DISTINCT TABLE_NAME AS table_name, INDEX_NAME AS name
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = ${schema} AND TABLE_NAME ${inNames}
      ORDER BY TABLE_NAME, INDEX_NAME`,
    value: (row) => row.name,
  },
} satisfies EngineCatalog;

/** How a declared catalog read is bound and run on these engines. Each name is bound once, in order. */
function catalogRunner(query: MySQLFamilyQuery): CatalogRunner {
  return {
    run: (sql, schema, names) => {
      const { schemaSql, params } = catalogScope(schema, ...names);
      return query(sql({ schema: schemaSql, inNames: `IN (${names.map(() => "?").join(", ")})` }), params);
    },
  };
}

export function getColumnNames(query: MySQLFamilyQuery, schema: string, tables: readonly string[]) {
  return readDeclaredCatalog(catalogRunner(query), CATALOG.columnNames, schema, tables);
}

export function getIndexNames(query: MySQLFamilyQuery, schema: string, tables: readonly string[]) {
  return readDeclaredCatalog(catalogRunner(query), CATALOG.indexNames, schema, tables);
}

export function getTableIndexes(query: MySQLFamilyQuery, tableName: string, schema?: string): Promise<TableIndex[]> {
  return readCatalog("table indexes", async () => {
    const { schemaSql, params } = catalogScope(schema, tableName);
    // Functional indexes use EXPRESSION instead of COLUMN_NAME in MySQL 8.0.13+.
    // SELECT * also works on MariaDB and older MySQL, which lack EXPRESSION.
    const rows = await query(
      `SELECT * FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = ${schemaSql} AND TABLE_NAME = ?
       ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      params
    );

    return groupIndexColumns(rows, (row) => ({
      indexName: row.INDEX_NAME,
      columnName: row.COLUMN_NAME ?? row.EXPRESSION,
      isUnique: row.NON_UNIQUE === 0,
      isPrimary: row.INDEX_NAME === "PRIMARY",
    }));
  });
}

export function getColumns(query: MySQLFamilyQuery, schema: string, relations: readonly string[]) {
  return readCatalog("table schema", () =>
    readDeclaredCatalog(catalogRunner(query), CATALOG.columns, schema, relations)
  );
}

export async function getTableSchema(query: MySQLFamilyQuery, tableName: string, schema?: string): Promise<TableColumn[]> {
  return (await getColumns(query, schema ?? "", [tableName])).get(tableName) ?? [];
}

// VIEW is a catalog marker, but other text can explain why a view is invalid.
function viewComment(comment: string | null) {
  return comment === "VIEW" ? null : comment || null;
}

export async function getRelationSummaries(query: MySQLFamilyQuery, schema: string, type: "table" | "view"): Promise<RelationSummary[]> {
  const { schemaSql, params } = catalogScope(schema);
  const rows = await query(
    `SELECT t.TABLE_NAME, t.TABLE_COMMENT, COUNT(c.COLUMN_NAME) AS COLUMN_COUNT
     FROM INFORMATION_SCHEMA.TABLES t
     LEFT JOIN INFORMATION_SCHEMA.COLUMNS c
       ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
     WHERE t.TABLE_SCHEMA = ${schemaSql} AND t.${type === "view" ? RELATION_FILTERS.views : RELATION_FILTERS.tables}
     GROUP BY t.TABLE_NAME, t.TABLE_COMMENT
     ORDER BY t.TABLE_NAME`,
    params
  );
  return rows.map((row) => {
    const comment = type === "view" ? viewComment(row.TABLE_COMMENT) : row.TABLE_COMMENT;
    return { name: row.TABLE_NAME, column_count: Number(row.COLUMN_COUNT), ...(comment ? { comment } : {}) };
  });
}

export async function getTableComment(query: MySQLFamilyQuery, tableName: string, schema?: string): Promise<string | null> {
  try {
    const { schemaSql, params } = catalogScope(schema, tableName);
    const [row] = await query(
      `SELECT TABLE_TYPE, TABLE_COMMENT FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = ${schemaSql} AND TABLE_NAME = ?`,
      params
    );
    return row?.TABLE_TYPE === "VIEW" ? viewComment(row.TABLE_COMMENT) : row?.TABLE_COMMENT || null;
  } catch {
    return null;
  }
}

function listRoutines(
  query: MySQLFamilyQuery,
  schema: string | undefined,
  type: RoutineSummary["type"] | undefined,
  summary: boolean
) {
  return readCatalog("stored procedures", async () => {
    const { schemaSql, params } = catalogScope(schema);
    return query(
      `SELECT ROUTINE_NAME${summary && type === "function" ? ", DTD_IDENTIFIER" : ""}
       FROM INFORMATION_SCHEMA.ROUTINES
       WHERE ROUTINE_SCHEMA = ${schemaSql}${type ? " AND ROUTINE_TYPE = ?" : ""}
       ORDER BY ROUTINE_NAME`,
      type ? [...params, type.toUpperCase()] : params
    );
  });
}

export async function getStoredProcedures(query: MySQLFamilyQuery, schema?: string, type?: RoutineSummary["type"]) {
  return (await listRoutines(query, schema, type, false)).map(row => row.ROUTINE_NAME);
}

export async function getRoutineSummaries(query: MySQLFamilyQuery, schema: string, type: RoutineSummary["type"]): Promise<RoutineSummary[]> {
  const rows = await listRoutines(query, schema, type, true);
  return rows.map(row => ({ name: row.ROUTINE_NAME, type, language: "sql", return_type: row.DTD_IDENTIFIER }));
}

export function getStoredProcedureDetail(
  query: MySQLFamilyQuery,
  procedureName: string,
  schema?: string,
  routineType?: StoredProcedure["procedure_type"]
): Promise<StoredProcedure> {
  return readCatalog("stored procedure detail", async () => {
    const { schemaSql, params } = catalogScope(schema, procedureName);
    const [routine] = await query(
      `SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE, ROUTINE_DEFINITION, ROUTINE_BODY, DTD_IDENTIFIER
       FROM INFORMATION_SCHEMA.ROUTINES
       WHERE ROUTINE_SCHEMA = ${schemaSql} AND ROUTINE_NAME = ?${routineType ? " AND ROUTINE_TYPE = ?" : ""}`,
      routineType ? [...params, routineType.toUpperCase()] : params
    );
    if (!routine) {
      throw new Error(`Stored procedure '${procedureName}' not found in ${schema || "current schema"}`);
    }

    // A pooled connection can have a different DATABASE(). Use the schema,
    // name and type of the same row for both follow-up queries.
    const { ROUTINE_SCHEMA: database, ROUTINE_NAME: name, ROUTINE_TYPE: type } = routine;
    // GROUP_CONCAT can silently truncate long parameter lists at 1024 bytes.
    const parameterRows = await query(
      `
      SELECT CONCAT(PARAMETER_NAME, ' ', PARAMETER_MODE, ' ', DATA_TYPE) AS parameter
      FROM INFORMATION_SCHEMA.PARAMETERS
      WHERE SPECIFIC_SCHEMA = ?
      AND SPECIFIC_NAME = ?
      AND ROUTINE_TYPE = ?
      AND PARAMETER_NAME IS NOT NULL
      ORDER BY ORDINAL_POSITION
    `,
      [database, name, type]
    );

    // SHOW CREATE includes the signature. If it is unavailable, the same
    // catalog row already has the body, even for routines sharing a name.
    const isProcedure = type === "PROCEDURE";
    let definition = routine.ROUTINE_DEFINITION || routine.ROUTINE_BODY;
    try {
      const qualified = quoteQualifiedIdentifier(name, database, "mysql");
      const kind = isProcedure ? "PROCEDURE" : "FUNCTION";
      const [ddl] = await query(`SHOW CREATE ${kind} ${qualified}`);
      definition = ddl?.[isProcedure ? "Create Procedure" : "Create Function"] || definition;
    } catch (error) {
      console.error(`Error getting routine definition with SHOW CREATE: ${error}`);
    }

    return {
      procedure_name: name,
      procedure_type: isProcedure ? "procedure" : "function",
      language: "sql",
      parameter_list: parameterRows.map((row) => row.parameter).join(", "),
      return_type: type === "FUNCTION" ? routine.DTD_IDENTIFIER : undefined,
      definition: definition || undefined,
    };
  });
}

/**
 * Default search scope = the database named in the DSN. DATABASE() returns
 * null when the connection was opened without a database, in which case
 * callers fall back to the full server-wide schema list.
 */
export async function getDefaultSchema(query: MySQLFamilyQuery): Promise<string | null> {
  const rows = await query("SELECT DATABASE() AS DB");
  return rows[0]?.DB ?? null;
}
