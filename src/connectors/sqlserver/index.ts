import sql from "mssql";
import type {
  Connector,
  SQLResult,
  SQLResultSet,
  TableColumn,
  TableIndex,
  StoredProcedure,
  RelationSummary,
  RoutineSummary,
  ExecuteOptions,
  ConnectorConfig,
  HealthCheckResult,
} from "../interface.js";
import { DATABASES } from "../databases.js";
import { cacheFromReads, connectionMetrics } from "../health-check-utils.js";
import { readCatalog as readDeclaredCatalog, type CatalogRow, type CatalogRunner, type EngineCatalog } from "../catalog-reads.js";
import { groupIndexColumns, groupRelations, type RelationRow } from "../introspection-utils.js";
import { sqlServerCredentials } from "./auth.js";
import { sqlServerOptions } from "./options.js";
import { toTimeoutMs } from "../../utils/timeout.js";
import { SafeURL, readDsnQuery } from "../../utils/safe-url.js";
import { readSslMode } from "../../utils/dsn-ssl.js";
import { assertDSNScheme } from "../../utils/dsn-obfuscate.js";
import { flagTruncation, limitRows } from "../../utils/sql-row-limiter.js";
import { getApplicationName } from "../../utils/app-identity.js";
import { appendSqlComment, prepareSqlBatch } from "../../utils/sql-comment.js";
import { objectRows } from "../../utils/result-columns.js";
import { LEADING_SQL_NOISE, stripCommentsAndStrings } from "../../utils/sql-parser.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import {
  assertNoReadOnlyEscapes,
  bindParameters,
  collectInfoMessages,
  reportedErrorMessage,
  runOnOwnConnection,
  runRolledBack,
} from "./request-helpers.js";
import { explainAnalyzeQuery, explainQuery, parseExplainPrefix } from "./explain.js";

const DEFAULT_SCHEMA = "dbo";

function bindNames(request: sql.Request, prefix: "schema" | "table", names: readonly string[]) {
  return names.map((name, i) => {
    const key = `${prefix}${i}`;
    request.input(key, sql.NVarChar, name);
    return `@${key}`;
  }).join(", ");
}

/** This engine's query for each declared catalog read. */
const CATALOG = {
  columns: {
    sql: ({ schema, inNames }) => `
      SELECT c.TABLE_NAME as     table_name,
             c.COLUMN_NAME as    column_name,
             c.DATA_TYPE as      data_type,
             c.IS_NULLABLE as    is_nullable,
             c.COLUMN_DEFAULT as column_default,
             ep.value as         description
      FROM INFORMATION_SCHEMA.COLUMNS c
      LEFT JOIN sys.columns sc
        ON sc.name = c.COLUMN_NAME
        AND sc.object_id = OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME))
      LEFT JOIN sys.extended_properties ep
        ON ep.major_id = sc.object_id
        AND ep.minor_id = sc.column_id
        AND ep.name = 'MS_Description'
      WHERE c.TABLE_NAME ${inNames}
        AND c.TABLE_SCHEMA = ${schema}
      ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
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
      SELECT t.name AS table_name, i.name AS name
      FROM sys.indexes i
      JOIN sys.tables t ON i.object_id = t.object_id
      JOIN sys.schemas s ON t.schema_id = s.schema_id
      WHERE s.name = ${schema} AND t.name ${inNames}
        AND EXISTS (
          SELECT 1 FROM sys.index_columns ic
          JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
          WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id
        )
      ORDER BY t.name, i.name`,
    value: (row) => row.name,
  },
} satisfies EngineCatalog;

interface CatalogNames {
  schema?: string;
  tableName?: string;
  procedureName?: string;
}

// SQL Server stores names as NVARCHAR (sysname). VARCHAR loses characters
// outside the database code page.
function catalogRequest(pool: sql.ConnectionPool, names: CatalogNames | null): sql.Request {
  const request = pool.request();
  if (!names) return request;

  request.input("schema", sql.NVarChar, names.schema || DEFAULT_SCHEMA);
  if (names.tableName !== undefined) request.input("tableName", sql.NVarChar, names.tableName);
  if (names.procedureName !== undefined) {
    request.input("procedureName", sql.NVarChar, names.procedureName);
  }
  return request;
}

/**
 * Schemas every database has that hold no user objects: the catalog views
 * (sys, INFORMATION_SCHEMA) and one per fixed database role. getSchemas
 * leaves them out, as the other connectors leave out pg_catalog or
 * performance_schema. guest is kept: users can create objects in it.
 */
const SYSTEM_SCHEMAS = new Set([
  "sys",
  "INFORMATION_SCHEMA",
  "db_owner",
  "db_accessadmin",
  "db_securityadmin",
  "db_ddladmin",
  "db_backupoperator",
  "db_datareader",
  "db_datawriter",
  "db_denydatareader",
  "db_denydatawriter",
]);

/**
 * SQL Server DSN parser
 * Expected format: sqlserver://username:password@host:port/database
 */
export async function parseSqlServerDsn(dsn: string, config?: ConnectorConfig): Promise<sql.config> {
  const connectionTimeoutSeconds = config?.connectionTimeoutSeconds;
  const queryTimeoutSeconds = config?.queryTimeoutSeconds;
  assertDSNScheme(dsn, "sqlserver");

  try {
    const query = readDsnQuery(dsn);
    const sslmode = readSslMode(query, "sqlserver");
    const url = new SafeURL(dsn);
    const { auth, instanceName, readOnlyIntent } = sqlServerOptions(query);

    return {
      ...(await sqlServerCredentials(auth, url)),
      server: url.hostname,
      port: url.portNumber ?? DATABASES.sqlserver.port,
      database: url.database,
      options: {
        // sys.dm_exec_sessions.program_name and APP_NAME(); node-mssql calls
        // every connection "node-mssql" when this is unset.
        appName: getApplicationName(),
        encrypt: sslmode === "require" || sslmode === "verify-full",
        trustServerCertificate: sslmode === "require",
        ...(connectionTimeoutSeconds !== undefined && {
          connectTimeout: toTimeoutMs(connectionTimeoutSeconds)
        }),
        ...(queryTimeoutSeconds !== undefined && {
          requestTimeout: toTimeoutMs(queryTimeoutSeconds)
        }),
        instanceName,
        // Fabric rejects SET XACT_ABORT. Tedious accepts null to omit it.
        ...(auth.method === "entra-service-principal" && { abortTransactionOnError: null as unknown as undefined }),
        ...(readOnlyIntent !== undefined && { readOnlyIntent }),
      },
    };
  } catch (error) {
    throw new Error(
      `Failed to parse SQL Server DSN: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * SQL Server connector
 */
export class SQLServerConnector implements Connector {
  readonly id = "sqlserver";

  private connection?: sql.ConnectionPool;
  private config?: sql.config;
  constructor(readonly sourceId = "default") {}

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    try {
      this.config = await parseSqlServerDsn(dsn, config);

      // Assign before connecting so a failed connect() leaves the pool reachable
      // for teardown below. connect() resolves to this same ConnectionPool.
      this.connection = new sql.ConnectionPool(this.config);
      await this.connection.connect();
    } catch (error) {
      // Tear down the pool if it was created before the failure, otherwise it
      // strands sockets and keeps the event loop alive (see closeQuietly).
      if (this.connection) {
        const connection = this.connection;
        this.connection = undefined;
        await closeQuietly(() => connection.close());
      }
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.connection) {
      await this.connection.close();
      this.connection = undefined;
    }
  }

  private requireConnection(): sql.ConnectionPool {
    if (!this.connection) throw new Error("Not connected to SQL Server database");
    return this.connection;
  }

  private async readCatalog<T>(
    target: string,
    names: CatalogNames | null,
    read: (request: sql.Request) => Promise<T>
  ): Promise<T> {
    const pool = this.requireConnection();
    try {
      return await read(catalogRequest(pool, names));
    } catch (error) {
      throw new Error(`Failed to get ${target}: ${(error as Error).message}`);
    }
  }

  async getTableCounts(schemas: readonly string[]): Promise<Map<string, number>> {
    if (!schemas.length) return new Map();
    return this.readCatalog("table counts", null, async (request) => {
      const names = bindNames(request, "schema", schemas);
      const { recordset } = await request.query<{ TABLE_SCHEMA: string; table_count: number }>(`
        SELECT TABLE_SCHEMA, COUNT(*) AS table_count
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_SCHEMA IN (${names})
        GROUP BY TABLE_SCHEMA
      `);
      return new Map(recordset.map(row => [row.TABLE_SCHEMA, row.table_count]));
    });
  }

  async getSchemas(): Promise<string[]> {
    return this.readCatalog("schemas", null, async (request) => {
      const { recordset } = await request.query<{ SCHEMA_NAME: string }>(`
        SELECT SCHEMA_NAME
        FROM INFORMATION_SCHEMA.SCHEMATA
        ORDER BY SCHEMA_NAME
      `);
      return recordset.map((row) => row.SCHEMA_NAME).filter((name) => !SYSTEM_SCHEMAS.has(name));
    });
  }

  async getTables(schema?: string): Promise<string[]> {
    return (await this.listRelations("tables", schema)).map(row => row.TABLE_NAME);
  }

  async getViews(schema?: string): Promise<string[]> {
    return (await this.listRelations("views", schema)).map(row => row.TABLE_NAME);
  }

  async getRelationSummaries(schema: string, type: "table" | "view"): Promise<RelationSummary[]> {
    const table = type === "table";
    return this.readCatalog(`${type} summaries`, { schema }, async (request) => {
      const { recordset } = await request.query<{ name: string; column_count: number; comment?: string | null }>(`
        SELECT v.TABLE_NAME AS name,
               (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS c
                WHERE c.TABLE_SCHEMA = v.TABLE_SCHEMA AND c.TABLE_NAME = v.TABLE_NAME) AS column_count
               ${table ? ", ep.value AS comment" : ""}
        FROM INFORMATION_SCHEMA.TABLES v
        ${table ? `LEFT JOIN sys.extended_properties ep
          ON ep.class = 1 AND ep.minor_id = 0 AND ep.name = 'MS_Description'
          AND ep.major_id = OBJECT_ID(QUOTENAME(v.TABLE_SCHEMA) + '.' + QUOTENAME(v.TABLE_NAME))` : ""}
        WHERE v.TABLE_SCHEMA = @schema AND v.TABLE_TYPE = '${table ? "BASE TABLE" : "VIEW"}'
        ORDER BY v.TABLE_NAME
      `);
      return recordset.map(({ name, column_count, comment }) => ({
        name, column_count, ...(comment ? { comment } : {}),
      }));
    });
  }

  async getTablesAndViews(schema?: string) {
    return groupRelations(await this.listRelations("both", schema));
  }

  private listRelations(kind: "tables" | "views" | "both", schema?: string): Promise<RelationRow[]> {
    return this.readCatalog(kind, { schema }, async (request) => {
      const filter = {
        tables: "TABLE_TYPE = 'BASE TABLE'",
        views: "TABLE_TYPE = 'VIEW'",
        both: "TABLE_TYPE IN ('BASE TABLE', 'VIEW')",
      }[kind];
      const { recordset } = await request.query<RelationRow>(`
        SELECT TABLE_NAME, TABLE_TYPE
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = @schema AND ${filter}
        ORDER BY TABLE_NAME
      `);
      return recordset;
    });
  }

  async getColumnNames(schema: string, tables: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner("column names"), CATALOG.columnNames, schema, tables);
  }

  async getIndexNames(schema: string, tables: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner("index names"), CATALOG.indexNames, schema, tables);
  }

  /** How a declared catalog read is bound and run here. `target` names the read in an error. */
  private catalogRunner(target: string): CatalogRunner {
    return {
      run: (sql, schema, names) => this.readCatalog(target, { schema }, async (request) => {
        const inNames = `IN (${bindNames(request, "table", names)})`;
        return (await request.query<CatalogRow>(sql({ schema: "@schema", inNames }))).recordset;
      }),
    };
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    return this.readCatalog(`indexes for table ${tableName}`, { tableName, schema }, async (request) => {
      const { recordset } = await request.query<{
        index_name: string;
        column_name: string;
        is_unique: boolean;
        is_primary_key: boolean;
        is_included: number;
      }>(`
        SELECT i.name AS index_name,
               i.is_unique,
               i.is_primary_key,
               c.name AS column_name,
               ic.key_ordinal,
               -- A columnstore index (type 5, 6) has no key columns and
               -- reports every column as included; list those as its
               -- columns. XML (3) and spatial (4) indexes don't support
               -- INCLUDE, so their column is always is_included_column = 0.
               -- https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-index-columns-transact-sql
               CASE WHEN ic.is_included_column = 1 AND i.type NOT IN (5, 6)
                    THEN 1 ELSE 0 END AS is_included
        FROM sys.indexes i
        INNER JOIN sys.index_columns ic
          ON i.object_id = ic.object_id AND i.index_id = ic.index_id
        INNER JOIN sys.columns c
          ON ic.object_id = c.object_id AND ic.column_id = c.column_id
        INNER JOIN sys.tables t ON i.object_id = t.object_id
        INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE t.name = @tableName
          AND s.name = @schema
        ORDER BY i.name,
                 is_included,
                 ic.key_ordinal,
                 ic.index_column_id
      `);
      return groupIndexColumns(recordset, (row) => ({
        indexName: row.index_name,
        columnName: row.column_name,
        isUnique: !!row.is_unique,
        isPrimary: !!row.is_primary_key,
        isIncluded: !!row.is_included,
      }));
    });
  }

  async getColumns(schema: string, relations: readonly string[]) {
    const target = relations.length === 1 ? `schema for table ${relations[0]}` : "table schemas";
    return readDeclaredCatalog(this.catalogRunner(target), CATALOG.columns, schema, relations);
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    return (await this.getColumns(schema ?? "", [tableName])).get(tableName) ?? [];
  }

  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    const pool = this.requireConnection();
    try {
      const request = catalogRequest(pool, { tableName, schema });
      const { recordset } = await request.query<{ table_comment: string | null }>(`
        SELECT ep.value as table_comment
        FROM sys.extended_properties ep
        JOIN sys.tables t ON ep.major_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE ep.minor_id = 0
          AND ep.name = 'MS_Description'
          AND t.name = @tableName
          AND s.name = @schema
      `);
      return recordset[0]?.table_comment || null;
    } catch {
      // Comments are optional when extended properties are inaccessible.
      return null;
    }
  }

  async getHealthCheck(): Promise<HealthCheckResult> {
    const pool = this.requireConnection();

    const notes: string[] = [];
    const result: HealthCheckResult = {};

    // sys.dm_exec_sessions/sys.dm_exec_requests require the VIEW SERVER STATE
    // permission (VIEW DATABASE STATE on Azure SQL Database) to see anything
    // beyond the querying session itself, and can outright deny access
    // depending on edition/permissions. Degrade instead of failing the whole
    // health check.
    try {
      const [connResult, maxConnResult] = await Promise.all([
        pool.request().query(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN r.session_id IS NOT NULL THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN r.session_id IS NULL THEN 1 ELSE 0 END) AS idle,
            SUM(CASE WHEN r.session_id IS NULL AND t.session_id IS NOT NULL THEN 1 ELSE 0 END) AS idle_in_transaction,
            MAX(CASE WHEN r.session_id IS NULL AND t.session_id IS NOT NULL
                  THEN DATEDIFF(SECOND, s.last_request_end_time, SYSDATETIME()) ELSE NULL END) AS longest_idle_in_transaction_seconds,
            MAX(CASE WHEN r.session_id IS NOT NULL
                  THEN DATEDIFF(SECOND, r.start_time, SYSDATETIME()) ELSE NULL END) AS longest_active_query_seconds
          FROM sys.dm_exec_sessions s
          LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
          LEFT JOIN (SELECT DISTINCT session_id FROM sys.dm_tran_session_transactions) t ON t.session_id = s.session_id
          WHERE s.is_user_process = 1 AND s.session_id <> @@SPID
        `),
        pool.request().query(`
          SELECT CAST(value_in_use AS INT) AS max_connections
          FROM sys.configurations
          WHERE name = 'user connections'
        `),
      ]);
      // Zero means auto-configured, with no fixed limit.
      const maxConnections = maxConnResult.recordset[0]?.max_connections;
      result.connections = connectionMetrics(connResult.recordset[0], maxConnections > 0 ? maxConnections : null);
    } catch {
      notes.push(
        "Connection pool metrics unavailable: connecting user lacks the VIEW SERVER STATE permission (VIEW DATABASE STATE on Azure SQL Database)."
      );
    }

    try {
      const bufferResult = await pool.request().query(`
        SELECT counter_name, CAST(cntr_value AS BIGINT) AS cntr_value
        FROM sys.dm_os_performance_counters
        WHERE object_name LIKE '%Buffer Manager%'
          AND counter_name IN ('Page lookups/sec', 'Page reads/sec')
      `);
      const counters = Object.fromEntries(
        bufferResult.recordset.map((row: any) => [row.counter_name.trim(), Number(row.cntr_value)])
      );
      result.buffer_cache = cacheFromReads(counters["Page lookups/sec"] ?? 0, counters["Page reads/sec"] ?? 0);
    } catch {
      notes.push(
        "Buffer cache metrics unavailable: connecting user lacks the VIEW SERVER STATE permission (VIEW DATABASE STATE on Azure SQL Database)."
      );
    }

    if (notes.length) result.notes = notes;
    return result;
  }

  private listRoutines(schema: string | undefined, type: RoutineSummary["type"] | undefined, summary: boolean) {
    return this.readCatalog("stored procedures", { schema }, async (request) => {
      const filter = type === "function" ? "= 'FUNCTION'" : type === "procedure" ? "= 'PROCEDURE'" : "IN ('PROCEDURE', 'FUNCTION')";
      const { recordset } = await request.query<{ ROUTINE_NAME: string; DATA_TYPE?: string }>(`
        SELECT ROUTINE_NAME${summary && type === "function" ? ", DATA_TYPE" : ""}
        FROM INFORMATION_SCHEMA.ROUTINES
        WHERE ROUTINE_SCHEMA = @schema AND ROUTINE_TYPE ${filter}
        ORDER BY ROUTINE_NAME
      `);
      return recordset;
    });
  }

  async getStoredProcedures(schema?: string, type?: RoutineSummary["type"]): Promise<string[]> {
    return (await this.listRoutines(schema, type, false)).map(row => row.ROUTINE_NAME);
  }

  async getRoutineSummaries(schema: string, type: RoutineSummary["type"]): Promise<RoutineSummary[]> {
    const rows = await this.listRoutines(schema, type, true);
    return rows.map(row => ({ name: row.ROUTINE_NAME, type, language: "sql", return_type: row.DATA_TYPE }));
  }

  async getStoredProcedureDetail(procedureName: string, schema?: string): Promise<StoredProcedure> {
    return this.readCatalog("stored procedure details", { procedureName, schema }, async (request) => {
      const routines = await request.query<{
        procedure_name: string;
        ROUTINE_TYPE: string;
        return_data_type: string;
      }>(`
        SELECT ROUTINE_NAME as procedure_name,
               ROUTINE_TYPE,
               DATA_TYPE    as return_data_type
        FROM INFORMATION_SCHEMA.ROUTINES
        WHERE ROUTINE_NAME = @procedureName
          AND ROUTINE_SCHEMA = @schema
      `);
      const routine = routines.recordset[0];
      if (!routine) {
        throw new Error(`Stored procedure '${procedureName}' not found in schema '${schema || DEFAULT_SCHEMA}'`);
      }

      const parameters = await request.query<{
        PARAMETER_NAME: string;
        PARAMETER_MODE: string;
        DATA_TYPE: string;
        CHARACTER_MAXIMUM_LENGTH: number | null;
        ORDINAL_POSITION: number;
      }>(`
        SELECT PARAMETER_NAME,
               PARAMETER_MODE,
               DATA_TYPE,
               CHARACTER_MAXIMUM_LENGTH,
               ORDINAL_POSITION
        FROM INFORMATION_SCHEMA.PARAMETERS
        WHERE SPECIFIC_NAME = @procedureName
          AND SPECIFIC_SCHEMA = @schema
        ORDER BY ORDINAL_POSITION
      `);
      // Ordinal zero is a scalar function's return value.
      const parameterList = parameters.recordset
        .filter((param) => param.ORDINAL_POSITION > 0)
        .map((param) => {
          const length = param.CHARACTER_MAXIMUM_LENGTH ?? 0;
          const suffix = length > 0 ? `(${length})` : "";
          return `${param.PARAMETER_NAME} ${param.PARAMETER_MODE} ${param.DATA_TYPE}${suffix}`;
        })
        .join(", ");

      const definitions = await request.query<{ definition: string }>(`
        SELECT definition
        FROM sys.sql_modules sm
        JOIN sys.objects o ON sm.object_id = o.object_id
        JOIN sys.schemas s ON o.schema_id = s.schema_id
        WHERE o.name = @procedureName
          AND s.name = @schema
      `);
      return {
        procedure_name: routine.procedure_name,
        procedure_type: routine.ROUTINE_TYPE === "PROCEDURE" ? "procedure" : "function",
        language: "sql",
        parameter_list: parameterList,
        return_type: routine.ROUTINE_TYPE === "FUNCTION" ? routine.return_data_type : undefined,
        definition: definitions.recordset[0]?.definition,
      };
    });
  }

  async executeSQL(sqlQuery: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    if (!this.connection || !this.config) {
      throw new Error("Not connected to SQL Server database");
    }

    // SQL Server has no native EXPLAIN statement. Translate a leading `EXPLAIN`
    // into a SHOWPLAN_XML request so callers get a Postgres/MySQL-like
    // experience. SHOWPLAN_XML compiles the statement without executing it, so
    // this is read-only safe (further enforced in explainQuery).
    //
    // `EXPLAIN ANALYZE` keeps Postgres semantics: the statement really runs and
    // the plan carries actual row counts. SHOWPLAN_XML cannot report those, so
    // that form maps to SET STATISTICS XML instead (see explainAnalyzeQuery).
    const afterNoise = sqlQuery.replace(LEADING_SQL_NOISE, "");
    if (/^explain\b/i.test(afterNoise)) {
      const { analyze, query } = parseExplainPrefix(
        afterNoise.slice("explain".length).trim()
      );
      const { sqlComment } = prepareSqlBatch(query, "sqlserver", options.sqlComment);
      return analyze
        ? explainAnalyzeQuery(this.config, query, options, parameters, sqlComment)
        : explainQuery(this.config, query, options.readonly, parameters, sqlComment);
    }

    try {
      const { statements, sqlComment } = prepareSqlBatch(sqlQuery, "sqlserver", options.sqlComment);
      const isSingleStatement = statements.length === 1;

      // Apply maxRows limit (with a truncation probe row) to every row-returning
      // statement of the batch, so a SELECT after the leading statement is capped
      // too, then the attribution tag, last, to every statement. A single
      // statement is rewritten in place so its text (trailing semicolon,
      // surrounding whitespace) reaches the server as written, bar the tag.
      // The splitter drops the batch's final semicolon, which a trailing MERGE
      // requires, so it is put back when the source had one.
      const limit = (statement: string): string =>
        limitRows(statement, options.maxRows, "sqlserver").sql;
      // What is sent, and the same text without the tag for the read-only checks.
      let processedSQL = sqlQuery;
      let untaggedSQL = sqlQuery;
      if (options.maxRows || sqlComment) {
        if (isSingleStatement) {
          untaggedSQL = limit(sqlQuery);
          processedSQL = appendSqlComment(untaggedSQL, sqlComment);
        } else {
          // Reconstructed semicolons go on their own line: the splitter trims
          // each segment, so one that ends in a `--` line comment would
          // otherwise swallow a semicolon placed on the same line.
          const terminator = sqlQuery.trimEnd().endsWith(";") ? "\n;" : "";
          // The splitter cannot tell a batch statement from a semicolon-
          // terminated statement inside a module body (T-SQL has no body
          // quoting), and a CREATE/ALTER PROCEDURE/FUNCTION/TRIGGER body runs
          // to the end of the batch. Rewriting from there on would bake TOP
          // into the stored definition, so segments from the first module
          // definition onward are sent as written. (A batch with one is never
          // tagged at all; see prepareSqlBatch.)
          const moduleStart = statements.findIndex((statement) =>
            SQLServerConnector.MODULE_DEFINITION.test(stripCommentsAndStrings(statement, "sqlserver"))
          );
          const rewritable = moduleStart === -1 ? statements.length : moduleStart;
          const limited = statements.map((statement, i) => (i < rewritable ? limit(statement) : statement));
          untaggedSQL = limited.join("\n;\n") + terminator;
          processedSQL = sqlComment
            ? limited.map((statement) => appendSqlComment(statement, sqlComment)).join("\n;\n") + terminator
            : untaggedSQL;
        }
      }

      // Engine-level read-only enforcement: SQL Server has no
      // BEGIN TRANSACTION READ ONLY, so we wrap in a transaction and
      // unconditionally ROLLBACK to prevent any modifications from persisting.
      // This is defense-in-depth behind the keyword classifier.
      // Both modes run the same request; read-only only changes what it runs in.
      const run = async (request: sql.Request) => {
        // Informational messages (e.g. SET STATISTICS TIME/IO, PRINT)
        const messages = collectInfoMessages(request);
        bindParameters(request, parameters);
        // Positional rows; buildResultSets rebuilds the objects (see objectRows).
        request.arrayRowMode = true;
        return { result: await request.query(processedSQL), messages };
      };

      const { result, messages } = options.readonly
        ? await this.executeReadOnly(untaggedSQL, run)
        : await runOnOwnConnection(this.connection, run);

      const resultSets = SQLServerConnector.buildResultSets(
        result.recordsets,
        result.rowsAffected,
        // Original (pre-rewrite) statement text for attribution; undefined for
        // multi-statement batches, where attribution would be a guess.
        isSingleStatement ? sqlQuery : undefined,
        options.maxRows,
      );
      return {
        resultSets,
        ...(messages.length > 0 ? { messages } : {}),
      };
    } catch (error) {
      throw new Error(`Failed to execute query: ${reportedErrorMessage(error)}`);
    }
  }

  /** A segment that opens a module whose body extends to the end of the batch. */
  private static readonly MODULE_DEFINITION =
    /^\s*(?:create|alter)\s+(?:or\s+alter\s+)?(?:proc|procedure|function|trigger)\b/i;

  /**
   * node-mssql reports recordsets only for reads, but rowsAffected also
   * includes writes. Keep each read separate and sum the remaining writes.
   * A single statement can return several sets, each with its own row cap.
   */
  private static buildResultSets(
    recordsets: any,
    rowsAffected: number[] | undefined,
    sourceSql: string | undefined,
    maxRows?: number,
  ): SQLResultSet[] {
    const sets: SQLResultSet[] = (recordsets ?? []).map((recordset: any) => {
      // Even in arrayRowMode, node-mssql assembles FOR JSON/XML chunks into a keyed object.
      const rows = Array.isArray(recordset?.columns)
        ? objectRows(
            recordset.columns,
            recordset.map((row: unknown) => (Array.isArray(row) || row == null ? row : Object.values(row)))
          )
        : recordset ?? [];
      return { rows, rowCount: rows.length };
    });

    // Rows the SELECTs returned are counted before any probe row is dropped
    // below: rowsAffected counts that row too, so trimming first would make it
    // look like a write and append a spurious empty result set.
    const totalAffected = (rowsAffected ?? []).reduce((total, count) => total + (count ?? 0), 0);
    const accountedFor = sets.reduce((total, set) => total + set.rowCount, 0);
    const writesOnly = totalAffected - accountedFor;

    for (const set of sets) {
      flagTruncation(set, maxRows, true);
    }

    if (sets.length === 0) {
      sets.push({ rows: [], rowCount: totalAffected });
    } else if (writesOnly > 0) {
      sets.push({ rows: [], rowCount: writesOnly });
    }

    // A pure-writes batch collapses to one synthetic set above regardless of
    // how many write statements it actually had, so sourceSql being given is
    // not on its own proof of a single statement - the caller's
    // isSingleStatement check (done once, from the real source text) is.
    if (sets.length === 1 && sourceSql !== undefined) {
      sets[0].sql = sourceSql;
    }
    return sets;
  }

  /**
   * Run a request inside a transaction that always rolls back, preventing
   * any modifications from persisting. SQL Server has no native READ ONLY
   * transaction mode, so this is the defense-in-depth backstop behind the
   * keyword classifier (see runRolledBack).
   *
   * Dangerous constructs are rejected before the transaction opens; see
   * assertNoReadOnlyEscapes.
   */
  private async executeReadOnly<T>(
    untaggedSQL: string,
    run: (request: sql.Request) => Promise<T>
  ): Promise<T> {
    assertNoReadOnlyEscapes(untaggedSQL, { transactionControl: true });
    return runRolledBack(this.connection!, run);
  }
}
