import pg from "pg";
const { Pool } = pg;
import type {
  Connector,
  SQLResult,
  SQLResultSet,
  TableColumn,
  TableIndex,
  RelationSummary,
  RoutineSummary,
  StoredProcedure,
  ExecuteOptions,
  ConnectorConfig,
  HealthCheckResult,
} from "../interface.js";
import { readCatalog, type CatalogRunner, type EngineCatalog } from "../catalog-reads.js";
import { groupRelations, type RelationRow } from "../introspection-utils.js";
import { DATABASES } from "../databases.js";
import { connectionMetrics, toNullableNumber } from "../health-check-utils.js";
import { toTimeoutMs } from "../../utils/timeout.js";
import { SafeURL } from "../../utils/safe-url.js";
import { readSslMode } from "../../utils/dsn-ssl.js";
import { assertDSNScheme } from "../../utils/dsn-obfuscate.js";
import { flagTruncation, limitRows } from "../../utils/sql-row-limiter.js";
import { quoteIdentifier } from "../../utils/identifier-quoter.js";
import { appendSqlComment, prepareSqlBatch } from "../../utils/sql-comment.js";
import { dropCommentOnlyStatements } from "../../utils/sql-parser.js";
import { getApplicationName } from "../../utils/app-identity.js";
import { objectRows } from "../../utils/result-columns.js";
import { configurePostgresTls, FailedToReadCertificate } from "./ssl-pems.js";
import { postgresTypeParsers } from "./type-parsers.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { DEFAULT_CONNECTION_TIMEOUT_SECONDS } from "../../utils/connect-timeout.js";
import {
  CANCEL_QUERY_TIMEOUT_MS,
  queryTimeouts,
  isClientSideTimeout,
} from "../../utils/query-timeout.js";
import { buildPostgresSessionOptions } from "../../utils/session-settings.js";

// Autovacuum never analyzes a partitioned table itself, only its
// partitions, so the parent's reltuples stays -1 unless someone runs
// ANALYZE on it by hand. Add up the leaf partitions instead, walking
// pg_inherits rather than pg_partition_tree(), which needs PostgreSQL 12.
const ROW_ESTIMATE = `(CASE WHEN c.relkind = 'p' THEN (
  WITH RECURSIVE tree AS (
    SELECT c.oid
    UNION ALL
    SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN tree t ON i.inhparent = t.oid
  )
  SELECT sum(p.reltuples::float8) FILTER (WHERE p.reltuples >= 0)
  FROM tree JOIN pg_catalog.pg_class p ON p.oid = tree.oid
  WHERE p.relkind <> 'p'
) ELSE c.reltuples END)::bigint`;

function rowEstimate(value: string | null | undefined) {
  const count = toNullableNumber(value);
  return count !== null && count >= 0 ? count : null;
}

const VISIBLE_COLUMN_COUNT = `(
  SELECT count(*)::int FROM information_schema.columns col
  WHERE col.table_schema = n.nspname AND col.table_name = c.relname
)`;

// information_schema supplies column visibility except on materialized views,
// where only columns with a SELECT grant are visible.
const visibleColumns = (columns: string, schema: string) => `FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
LEFT JOIN ${columns} col
  ON col.table_schema = n.nspname
  AND col.table_name = c.relname
  AND col.ordinal_position = a.attnum
WHERE n.nspname = ${schema}
  AND a.attnum > 0 AND NOT a.attisdropped
  AND (col.column_name IS NOT NULL
    OR (c.relkind = 'm' AND has_column_privilege(c.oid, a.attnum, 'SELECT')))`;
const INDEX_RELATIONS = `FROM pg_catalog.pg_class t
JOIN pg_catalog.pg_namespace ns ON ns.oid = t.relnamespace
JOIN pg_catalog.pg_index ix ON ix.indrelid = t.oid
JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid`;

/** This engine's query for each declared catalog read. */
const CATALOG = {
  columns: {
    // Joined a row at a time, the view is read again for every attribute of a few
    // relations. Read once for the relations asked for, any number of them plans alike.
    sql: ({ schema, inNames }) => `
      WITH requested AS MATERIALIZED (
        SELECT table_schema, table_name, ordinal_position, column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = ${schema} AND table_name ${inNames}
      )
      SELECT
        c.relname AS table_name,
        a.attname AS column_name,
        CASE
          WHEN col.data_type IN ('ARRAY', 'USER-DEFINED') THEN format_type(a.atttypid, a.atttypmod)
          ELSE COALESCE(col.data_type, format_type(a.atttypid, NULL))
        END AS data_type,
        COALESCE(col.is_nullable, CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END) AS is_nullable,
        col.column_default,
        col_description(c.oid, a.attnum) AS description
      ${visibleColumns("requested", schema)} AND c.relname ${inNames}
      ORDER BY c.relname, a.attnum`,
    value: ({ table_name: _, ...column }) => column as TableColumn,
  },
  columnNames: {
    sql: ({ schema, inNames }) => `
      SELECT c.relname AS table_name, a.attname AS name
      ${visibleColumns("information_schema.columns", schema)} AND c.relname ${inNames}
      ORDER BY c.relname, a.attnum`,
    value: (row) => row.name,
  },
  indexNames: {
    sql: ({ schema, inNames }) => `
      SELECT t.relname AS table_name, i.relname AS name
      ${INDEX_RELATIONS}
      WHERE t.relkind IN ('r','p','m') AND ns.nspname = ${schema} AND t.relname ${inNames}
      ORDER BY t.relname, i.relname`,
    value: (row) => row.name,
  },
} satisfies EngineCatalog;

// Match the visible overload using PostgreSQL's own specific_name builder.
const ROUTINE_FIELDS = `r.external_language AS language,
  CASE WHEN r.data_type IN ('ARRAY', 'USER-DEFINED')
    THEN format_type(f.prorettype, NULL) ELSE r.data_type END AS return_type`;
const ROUTINE_SOURCE = `FROM information_schema.routines r
JOIN pg_catalog.pg_proc f ON f.proname = r.routine_name
  AND pg_catalog.nameconcatoid(f.proname, f.oid) = r.specific_name
WHERE r.routine_schema = $1`;

/**
 * A client class that gives each new connection the default time to connect,
 * for a source that sets no `connection_timeout`. pg has no limit of its own,
 * so a server that accepted the connection and never answered held the
 * connect, and its socket, for good.
 *
 * Set on the client, not as the pool's `connectionTimeoutMillis`: the pool
 * uses that same option for how long a query waits for a free connection,
 * and that wait stays without a limit unless `connection_timeout` is set.
 *
 * The pool hands each client its own options, where it keeps `password` as a
 * property that is not enumerable. The copy is made by descriptor so that it
 * keeps it; a spread would drop the password.
 */
function withDefaultConnectTimeout(Base: typeof pg.Client): typeof pg.Client {
  return class extends Base {
    constructor(config?: string | pg.ClientConfig) {
      super(
        typeof config === "object"
          ? Object.defineProperties({} as pg.ClientConfig, {
              ...Object.getOwnPropertyDescriptors(config),
              connectionTimeoutMillis: {
                value: toTimeoutMs(DEFAULT_CONNECTION_TIMEOUT_SECONDS),
                enumerable: true,
                writable: true,
                configurable: true,
              },
            })
          : config
      );
    }
  };
}

export async function parsePostgresDsn(dsn: string, config?: ConnectorConfig): Promise<pg.PoolConfig> {
  const connectionTimeoutSeconds = config?.connectionTimeoutSeconds;
  const poolMaxConnections = config?.poolMaxConnections;
  assertDSNScheme(dsn, "postgres");

  try {
    const url = new SafeURL(dsn);

    const poolConfig: pg.PoolConfig = {
      host: url.hostname,
      port: url.portNumber ?? DATABASES.postgres.port,
      database: url.database,
      user: url.username,
      password: config?.password ?? url.password,
      // Identifies DBHub in pg_stat_activity and log_line_prefix %a. A
      // fallback, so PGAPPNAME wins; connect() drops it when
      // [sources.session] sets application_name.
      fallback_application_name: getApplicationName(),
    };

    await configurePostgresTls(poolConfig, readSslMode(dsn, "postgres"), url.searchParams);

    // Apply connection timeout if specified
    if (connectionTimeoutSeconds !== undefined) {
      // pg library expects timeout in milliseconds
      poolConfig.connectionTimeoutMillis = toTimeoutMs(connectionTimeoutSeconds);
    } else {
      poolConfig.Client = withDefaultConnectTimeout(
        (poolConfig.Client as typeof pg.Client | undefined) ?? pg.Client
      ) as unknown as pg.PoolConfig["Client"];
    }

    const timeout = queryTimeouts(config?.queryTimeoutSeconds);
    if (timeout) {
      poolConfig.statement_timeout = timeout.serverMs;
      poolConfig.query_timeout = timeout.clientMs;
    }

    if (poolMaxConnections !== undefined) {
      poolConfig.max = poolMaxConnections;
    }

    return poolConfig;
  } catch (error) {
    if (error instanceof FailedToReadCertificate) {
      throw error;
    }
    const originalError = error instanceof Error ? error : new Error(String(error));
    throw new Error(
      `Failed to parse PostgreSQL DSN: ${originalError.message}`,
      { cause: originalError }
    );
  }
}

/**
 * PostgreSQL Connector Implementation
 */
export class PostgresConnector implements Connector {
  readonly id = "postgres";

  private pool: pg.Pool | null = null;

  // Default schema for discovery methods (first entry from search_path, or "public")
  private defaultSchema: string = "public";

  constructor(readonly sourceId = "default") {}

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    // Reset default schema in case this connector instance is re-used across connect() calls
    this.defaultSchema = "public";

    try {
      const poolConfig = await parsePostgresDsn(dsn, config);

      // Return date/timestamp and interval values as the server's verbatim text
      // instead of host-local Dates and interval objects (see type-parsers.ts).
      poolConfig.types = postgresTypeParsers;

      // Set search_path if configured
      if (config?.searchPath) {
        const schemas = config.searchPath.split(',').map(s => s.trim()).filter(s => s.length > 0);
        if (schemas.length > 0) {
          this.defaultSchema = schemas[0];
          const quotedSchemas = schemas.map(s => quoteIdentifier(s, 'postgres'));
          // Escape backslashes then spaces for PostgreSQL options string parser
          const optionsValue = quotedSchemas.join(',').replace(/\\/g, '\\\\').replace(/ /g, '\\ ');
          poolConfig.options = (poolConfig.options || '') + ` -c search_path=${optionsValue}`;
        }
      }

      // Per-source [sources.session] settings, sent as startup options like
      // search_path, so the server rejects a bad one when the connection opens.
      if (config?.sessionSettings !== undefined) {
        const sessionOptions = buildPostgresSessionOptions(config.sessionSettings);
        if (sessionOptions !== '') {
          poolConfig.options = (poolConfig.options || '') + sessionOptions;
        }
        // The server applies the startup packet's application_name after these
        // options, so DBHub's own name would override one configured here.
        // Setting names are case-insensitive.
        const namesApplication = Object.keys(config.sessionSettings).some(
          (name) => name.toLowerCase() === "application_name"
        );
        if (namesApplication) {
          delete poolConfig.fallback_application_name;
        }
      }

      // SDK-level readonly enforcement: set default_transaction_read_only for the
      // entire connection. Appended last on purpose: the server applies startup
      // options in order, so the enforced value wins over a conflicting
      // `default_transaction_read_only = false` in [sources.session].
      if (config?.readonly) {
        poolConfig.options = (poolConfig.options || '') + ' -c default_transaction_read_only=on';
      }

      this.pool = new Pool(poolConfig);

      // pg-pool re-emits an idle client's error (server restart, failover,
      // idle-timeout close) as an 'error' event on the pool. Without a listener
      // Node treats it as unhandled and exits the whole process. The client has
      // already been purged from the pool by the time this fires, so logging is
      // all that is needed; the next query checks out a fresh connection.
      this.pool.on("error", (err: Error) => {
        console.error(
          `PostgreSQL pool (source "${this.sourceId}"): idle connection dropped, will reconnect on next query:`,
          err.message
        );
      });

      // Test the connection
      const client = await this.acquireClient();
      client.release();
    } catch (err) {
      // Tear down the pool if it was created before the failure, otherwise it
      // strands sockets and keeps the event loop alive (see closeQuietly).
      if (this.pool) {
        const pool = this.pool;
        this.pool = null;
        await closeQuietly(() => pool.end());
      }
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  // Keep the checkout error listener installed across every query in a lookup,
  // including the optional routine definition and the health check's three reads.
  private async withCatalogClient<T>(read: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.acquireClient();
    try {
      return await read(client);
    } finally {
      client.release();
    }
  }

  private catalogRows<Row extends pg.QueryResultRow>(text: string, values?: (string | readonly string[])[]): Promise<Row[]> {
    return this.withCatalogClient(async (client) => (await client.query<Row>(text, values)).rows);
  }

  /** How a declared catalog read is bound and run here. */
  private readonly catalogRunner: CatalogRunner = {
    run: (sql, schema, names) => this.catalogRows(
      sql({ schema: "$1", inNames: "= ANY($2::name[])" }),
      [schema || this.defaultSchema, names]
    ),
  };

  async getTableCounts(schemas: readonly string[]): Promise<Map<string, number>> {
    if (!schemas.length) return new Map();
    const rows = await this.catalogRows<{ table_schema: string; table_count: number }>(
      `SELECT table_schema, count(*)::int AS table_count
       FROM information_schema.tables
       WHERE table_schema = ANY($1::name[]) AND table_type IN ('BASE TABLE', 'FOREIGN')
       GROUP BY table_schema`,
      [schemas]
    );
    return new Map(rows.map(row => [row.table_schema, row.table_count]));
  }

  async getSchemas(): Promise<string[]> {
    const rows = await this.catalogRows<{ schema_name: string }>(`
      SELECT schema_name
      FROM information_schema.schemata
      WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        -- Every backend that has used a temporary table leaves a pg_temp_N /
        -- pg_toast_temp_N pair behind; they are never dropped.
        AND schema_name !~ '^pg_(toast_)?temp_[0-9]+$'
      ORDER BY schema_name
    `);

    return rows.map((row) => row.schema_name);
  }

  private relationSql(kind: "tables" | "views" | "both") {
    // FOREIGN tables have discoverable columns too (#418).
    const types = {
      tables: "'BASE TABLE', 'FOREIGN'",
      views: "'VIEW'",
      both: "'BASE TABLE', 'FOREIGN', 'VIEW'",
    };
    // information_schema omits materialized views. As for ordinary views, a
    // grant on a single column is enough to make one discoverable.
    const materialized = kind === "tables" ? "" : `
        UNION ALL
        SELECT c.relname, 'VIEW'
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1
        AND c.relkind = 'm'
        AND has_any_column_privilege(c.oid, 'SELECT')`;

    return `SELECT table_name AS "TABLE_NAME", table_type AS "TABLE_TYPE"
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_type IN (${types[kind]})
       ${materialized}`;
  }

  private listRelations(kind: "tables" | "views" | "both", schema?: string) {
    return this.catalogRows<RelationRow>(
      `${this.relationSql(kind)} ORDER BY "TABLE_NAME"`,
      [schema || this.defaultSchema]
    );
  }

  async getTables(schema?: string): Promise<string[]> {
    return (await this.listRelations("tables", schema)).map((row) => row.TABLE_NAME);
  }

  async getViews(schema?: string): Promise<string[]> {
    return (await this.listRelations("views", schema)).map((row) => row.TABLE_NAME);
  }

  async getRelationSummaries(schema: string, type: "table" | "view"): Promise<RelationSummary[]> {
    const table = type === "table";
    const rows = await this.catalogRows<{ name: string; column_count: number; comment: string | null; count?: string | null }>(
      `SELECT c.relname AS name, pg_catalog.obj_description(c.oid) AS comment,
              ${table ? `${ROW_ESTIMATE} AS count,` : ""}
              CASE WHEN c.relkind = 'm' THEN (
                SELECT count(*)::int FROM pg_catalog.pg_attribute a
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                  AND has_column_privilege(c.oid, a.attnum, 'SELECT')
              ) ELSE ${VISIBLE_COLUMN_COUNT} END AS column_count
       FROM (${this.relationSql(table ? "tables" : "views")}) v
       JOIN pg_catalog.pg_namespace n ON n.nspname = $1
       JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = v."TABLE_NAME"
       ORDER BY v."TABLE_NAME"`,
      [schema || this.defaultSchema]
    );
    return rows.map(({ name, column_count, comment, count }) => ({
      name, column_count,
      ...(table ? { row_count: rowEstimate(count) } : {}),
      ...(comment ? { comment } : {}),
    }));
  }

  async getTablesAndViews(schema?: string) {
    try {
      return groupRelations(await this.listRelations("both", schema));
    } catch {
      // Column search can still list tables when the view catalog is restricted.
      return { tables: await this.getTables(schema), views: [] };
    }
  }

  async getIndexNames(schema: string, tables: readonly string[]) {
    return readCatalog(this.catalogRunner, CATALOG.indexNames, schema, tables);
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    // Walk indkey positionally: INCLUDE columns follow indnkeyatts, and
    // expression keys have attnum 0 (no matching pg_attribute row).
    const rows = await this.catalogRows<
      Omit<TableIndex, "included_columns"> & { included_columns: string[] | null }
    >(
      `
        SELECT
          i.relname as index_name,
          array_agg(
            COALESCE(a.attname::text, pg_get_indexdef(i.oid, k.position::int, true))
            ORDER BY k.position
          ) FILTER (WHERE k.position <= ix.indnkeyatts) as column_names,
          array_agg(a.attname::text ORDER BY k.position)
            FILTER (WHERE k.position > ix.indnkeyatts) as included_columns,
          ix.indisunique as is_unique,
          ix.indisprimary as is_primary
        ${INDEX_RELATIONS}
        CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, position)
        LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE t.relkind IN ('r','p','m')
          AND t.relname = $1
          AND ns.nspname = $2
        GROUP BY i.oid, i.relname, ix.indisunique, ix.indisprimary
        ORDER BY i.relname
      `,
      [tableName, schema || this.defaultSchema]
    );

    return rows.map((row) => ({
      index_name: row.index_name,
      column_names: row.column_names,
      ...(row.included_columns?.length ? { included_columns: row.included_columns } : {}),
      is_unique: row.is_unique,
      is_primary: row.is_primary,
    }));
  }

  async getColumnNames(schema: string, tables: readonly string[]) {
    return readCatalog(this.catalogRunner, CATALOG.columnNames, schema, tables);
  }

  async getColumns(schema: string, relations: readonly string[]) {
    return readCatalog(this.catalogRunner, CATALOG.columns, schema, relations);
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    return (await this.getColumns(schema ?? "", [tableName])).get(tableName) ?? [];
  }

  async getTableMetadata(tableName: string, schema: string, includeIndexes: boolean) {
    const stats = await this.tableStats(tableName, schema, includeIndexes ? "full" : "summary").catch(() => null);
    if (!stats) return null;
    const indexes = includeIndexes ? await this.getTableIndexes(tableName, schema) : [];
    return { ...stats, indexes };
  }

  async getTableRowCount(tableName: string, schema?: string): Promise<number | null> {
    return (await this.tableStats(tableName, schema, "count")).rowCount;
  }

  private async tableStats(tableName: string, schema: string | undefined, level: "count" | "summary" | "full") {
    // Match getTableSchema's column grants. Materialized views are absent
    // from information_schema.columns, so leave those to the detail reader.
    const columnCount = level === "summary" ? `
          CASE WHEN c.relkind <> 'm' THEN ${VISIBLE_COLUMN_COUNT} END AS column_count,` : "";
    const rows = await this.catalogRows<{ count: string | null; comment?: string | null; column_count?: number | null }>(
      `
        SELECT ${level !== "count" ? "pg_catalog.obj_description(c.oid) AS comment," : ""}${columnCount}
          ${ROW_ESTIMATE} as count
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = $1
        AND n.nspname = $2
        AND c.relkind IN ('r','p','m','f')
      `,
      [tableName, schema || this.defaultSchema]
    );

    return {
      rowCount: rowEstimate(rows[0]?.count),
      comment: rows[0]?.comment || null,
      columnCount: rows[0]?.column_count ?? undefined,
    };
  }

  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    const rows = await this.catalogRows<{ table_comment: string | null }>(
      `
        SELECT obj_description(c.oid) as table_comment
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = $1
        AND n.nspname = $2
        AND c.relkind IN ('r','p','m','f','v')
      `,
      [tableName, schema || this.defaultSchema]
    );

    return rows[0]?.table_comment || null;
  }

  async getHealthCheck(): Promise<HealthCheckResult> {
    return this.withCatalogClient(async (client) => {
      const [connectionsResult, maxConnectionsResult, bufferCacheResult] = await Promise.all([
        client.query(`
          SELECT
            count(*) AS total,
            count(*) FILTER (WHERE state = 'active') AS active,
            count(*) FILTER (WHERE state = 'idle') AS idle,
            count(*) FILTER (WHERE state = 'idle in transaction') AS idle_in_transaction,
            count(*) FILTER (WHERE state = 'idle in transaction (aborted)') AS idle_in_transaction_aborted,
            max(EXTRACT(EPOCH FROM (now() - state_change)))
              FILTER (WHERE state = 'idle in transaction') AS longest_idle_in_transaction_seconds,
            max(EXTRACT(EPOCH FROM (now() - query_start)))
              FILTER (WHERE state = 'active') AS longest_active_query_seconds
          FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
        `),
        client.query(`SHOW max_connections`),
        client.query(
          `
          SELECT
            blks_hit,
            blks_read,
            CASE WHEN (blks_hit + blks_read) = 0 THEN NULL
                 ELSE round(100.0 * blks_hit / (blks_hit + blks_read), 2)
            END AS hit_ratio_pct
          FROM pg_stat_database
          WHERE datname = current_database()
        `
        ),
      ]);

      const cache = bufferCacheResult.rows[0];
      return {
        connections: connectionMetrics(connectionsResult.rows[0], maxConnectionsResult.rows[0].max_connections),
        buffer_cache: {
          hit_ratio_pct: toNullableNumber(cache.hit_ratio_pct),
          blocks_hit: Number(cache.blks_hit),
          blocks_read: Number(cache.blks_read),
        },
      };
    });
  }

  async getStoredProcedures(schema?: string, routineType?: "procedure" | "function"): Promise<string[]> {
    let typeFilter = "";
    if (routineType === "function") {
      typeFilter = " AND routine_type = 'FUNCTION'";
    } else if (routineType === "procedure") {
      typeFilter = " AND routine_type = 'PROCEDURE'";
    }

    // information_schema.routines has a row per overload; list each name once.
    const rows = await this.catalogRows<{ routine_name: string }>(
      `
        SELECT DISTINCT
          routine_name
        FROM information_schema.routines
        WHERE routine_schema = $1${typeFilter}
        ORDER BY routine_name
      `,
      [schema || this.defaultSchema]
    );

    return rows.map((row) => row.routine_name);
  }

  async getRoutineSummaries(schema: string, type: RoutineSummary["type"]): Promise<RoutineSummary[]> {
    // Pick the same first visible overload as getStoredProcedureDetail.
    const rows = await this.catalogRows<{ name: string; language: string; return_type: string }>(
      `SELECT DISTINCT ON (r.routine_name) r.routine_name AS name, ${ROUTINE_FIELDS}
       ${ROUTINE_SOURCE} AND r.routine_type = $2
       ORDER BY r.routine_name, f.oid`,
      [schema || this.defaultSchema, type.toUpperCase()]
    );
    return rows.map((row) => ({
      name: row.name,
      type,
      language: row.language || "sql",
      return_type: row.return_type !== "void" ? row.return_type : undefined,
    }));
  }

  async getStoredProcedureDetail(procedureName: string, schema?: string, routineType?: StoredProcedure["procedure_type"]): Promise<StoredProcedure> {
    return this.withCatalogClient(async (client) => {
      const schemaToUse = schema || this.defaultSchema;

      // proallargtypes includes OUT parameters and starts at 1. The input-only
      // proargtypes starts at 0. format_type names arrays and user-defined types.
      const result = await client.query(
        `
        SELECT
          r.routine_name AS procedure_name,
          CASE WHEN r.routine_type = 'PROCEDURE' THEN 'procedure' ELSE 'function' END AS procedure_type,
          ${ROUTINE_FIELDS},
          r.routine_definition AS definition,
          f.oid,
          (
            SELECT string_agg(
              concat_ws(' ', p.parameter_name, p.parameter_mode,
                format_type(COALESCE(f.proallargtypes[p.ordinal_position],
                                     f.proargtypes[p.ordinal_position - 1]), NULL)),
              ', ' ORDER BY p.ordinal_position
            )
            FROM information_schema.parameters p
            WHERE p.specific_schema = r.specific_schema
              AND p.specific_name = r.specific_name
          ) AS parameter_list
        ${ROUTINE_SOURCE} AND r.routine_name = $2
          ${routineType ? "AND r.routine_type = $3" : ""}
        ORDER BY f.oid
        LIMIT 1
      `,
        routineType ? [schemaToUse, procedureName, routineType.toUpperCase()] : [schemaToUse, procedureName]
      );

      if (result.rows.length === 0) {
        throw new Error(`Stored procedure '${procedureName}' not found in schema '${schemaToUse}'`);
      }

      const procedure = result.rows[0];

      // routine_definition is NULL for a role that does not own the routine. Look
      // the definition up by OID: by name it could be that of another overload.
      let definition = procedure.definition;

      if (!definition) {
        try {
          const defResult = await client.query(`SELECT pg_get_functiondef($1)`, [procedure.oid]);
          definition = defResult.rows[0]?.pg_get_functiondef;
        } catch (err) {
          // Ignore errors trying to get definition - it's optional
          console.error(`Error getting procedure definition: ${err}`);
        }
      }

      return {
        procedure_name: procedure.procedure_name,
        procedure_type: procedure.procedure_type,
        language: procedure.language || "sql",
        parameter_list: procedure.parameter_list || "",
        return_type: procedure.return_type !== "void" ? procedure.return_type : undefined,
        definition: definition || undefined,
      };
    });
  }

  /** Fetch by position so repeated column names survive. */
  private static async queryRows(
    client: pg.PoolClient,
    text: string,
    parameters?: any[]
  ): Promise<{ rows: any[]; rowCount: number }> {
    const result = await client.query({
      text,
      values: parameters && parameters.length > 0 ? parameters : undefined,
      rowMode: "array",
    });
    const positional = result.rows ?? [];
    const rows = Array.isArray(result.fields) ? objectRows(result.fields, positional) : positional;
    return { rows, rowCount: result.rowCount ?? rows.length };
  }

  async executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    const client = await this.acquireClient();
    // Captured up front, before a timeout can lead to the client being discarded.
    const backendPid = (client as unknown as { processID: number | null }).processID;
    let inTransaction = false;
    let isClientDiscarded = false;
    try {
      const { statements: allStatements, sqlComment } = prepareSqlBatch(sql, "postgres", options.sqlComment);
      // A trailing comment left in would make a single statement look like a
      // batch: wrapped in BEGIN (which VACUUM and CREATE INDEX CONCURRENTLY
      // refuse), refused its bound parameters, and given an empty result set.
      const statements = dropCommentOnlyStatements(allStatements, "postgres");
      const isSingleStatement = statements.length === 1;

      // Parameters are not supported for multi-statement queries
      if (!isSingleStatement && parameters && parameters.length > 0) {
        throw new Error("Parameters are not supported for multi-statement queries in PostgreSQL");
      }

      // A batch runs in one transaction, for session consistency across its
      // statements. A single statement runs in autocommit, as written — some
      // statements (VACUUM, CREATE INDEX CONCURRENTLY) refuse to run inside a
      // transaction — unless the tool is read-only.
      //
      // Engine-level read-only enforcement: when the tool is read-only, the
      // transaction is opened READ ONLY so the database itself rejects any
      // write, even one the AST classifier cannot establish (e.g. SELECT
      // setval()). Defense in depth, not a parser.
      if (!isSingleStatement || options.readonly) {
        await client.query(options.readonly ? 'BEGIN READ ONLY' : 'BEGIN');
        inTransaction = true;
      }
      const resultSets: SQLResultSet[] = [];
      if (options.readonly) {
        // Match libpg-query even if a prior writable request changed the session.
        await client.query("SET LOCAL standard_conforming_strings = on");
      }
      for (const statement of statements) {
        // Apply maxRows limit (with a truncation probe row) to SELECT queries if specified
        const { sql: processedStatement, probeApplied } = limitRows(statement, options.maxRows, "postgres");

        const { rows, rowCount } = await PostgresConnector.queryRows(
          client,
          appendSqlComment(processedStatement, sqlComment),
          isSingleStatement ? parameters : undefined
        );
        const resultSet: SQLResultSet = { sql: statement, rows, rowCount };
        flagTruncation(resultSet, options.maxRows, probeApplied);
        resultSets.push(resultSet);
      }
      if (inTransaction) {
        await client.query('COMMIT');
      }
      return { resultSets };
    } catch (error) {
      if (isClientSideTimeout(error)) {
        // Free the pool slot before cancelling, even with a pool of one.
        isClientDiscarded = true;
        client.release(true);
        await this.cancelBackend(backendPid);
      } else if (inTransaction) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve the original failure and keep the open transaction out of the pool.
          isClientDiscarded = true;
          client.release(true);
        }
      }
      throw error;
    } finally {
      if (!isClientDiscarded) {
        client.release();
      }
    }
  }

  /**
   * Checks a client out of the pool with an 'error' listener attached for the
   * whole checkout, and releases it with that error so the pool discards it.
   *
   * pg-pool only listens for a client's 'error' while the client is idle: the
   * listener is removed on checkout and re-attached on release. If the server
   * ends the connection while a query is in flight (pg_terminate_backend, a
   * failover, idle_in_transaction_session_timeout, a proxy reset), pg emits
   * 'error' on the Client itself, and with nobody listening Node exits the
   * whole process (#479). The pool-level listener in connect() cannot help:
   * it only covers idle clients. pool.query() attaches exactly this kind of
   * per-checkout listener; this does the same for the pool.connect() path.
   */
  private async acquireClient(): Promise<pg.PoolClient> {
    if (!this.pool) {
      throw new Error("Not connected to database");
    }
    const client = await this.pool.connect();
    let connectionError: Error | undefined;
    const onError = (err: Error) => {
      connectionError = err;
    };
    client.on("error", onError);
    const release = client.release;
    client.release = (err?: Error | boolean) => {
      client.removeListener("error", onError);
      // Releasing with a truthy argument makes the pool close and drop the
      // client instead of handing the dead connection to the next caller.
      const reason = err ?? connectionError;
      if (reason === undefined) {
        release();
      } else {
        release(reason);
      }
    };
    return client;
  }

  /**
   * Best-effort server-side cancel for a statement abandoned by the
   * client-side timeout, sent over a separate pooled connection. Closing the
   * abandoned client's socket is not enough: PostgreSQL only notices a
   * vanished client when it next writes to it, so a statement that is
   * sleeping or computing would run to completion.
   *
   * Bounded by its own short timeout (CANCEL_QUERY_TIMEOUT_MS), independent
   * of the user's query_timeout. pool.query discards its client on error, so
   * a cancel that itself times out does not leak a stuck client.
   */
  private async cancelBackend(backendPid: number | null): Promise<void> {
    if (!this.pool || backendPid === null) return;
    try {
      // node-postgres reads a per-query `query_timeout` from the query config;
      // its typings only declare the pool-level option.
      const cancel: pg.QueryConfig & { query_timeout: number } = {
        text: 'SELECT pg_cancel_backend($1)',
        values: [backendPid],
        query_timeout: CANCEL_QUERY_TIMEOUT_MS,
      };
      await this.pool.query(cancel);
    } catch {
      // Unconfirmed cancellation: the statement may still be running on the
      // server. Nothing more to do from here; the caller already sees the
      // timeout error.
    }
  }
}
