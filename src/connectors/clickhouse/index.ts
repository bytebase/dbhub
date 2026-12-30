import https from "node:https";
import { createClient, ClickHouseError, ClickHouseLogLevel, type ClickHouseClient } from "@clickhouse/client";
import type {
  Connector,
  SQLResult,
  SQLResultSet,
  DatabaseMessage,
  TableColumn,
  TableIndex,
  RelationSummary,
  RoutineSummary,
  StoredProcedure,
  ExecuteOptions,
  ConnectorConfig,
  HealthCheckResult,
} from "../interface.js";
import { getDefaultPortForType } from "../databases.js";
import {
  readCatalog as readDeclaredCatalog,
  type CatalogRow,
  type CatalogRunner,
  type CatalogSlots,
  type EngineCatalog,
} from "../catalog-reads.js";
import { groupRelations, type RelationRow } from "../introspection-utils.js";
import { computeHitRatioPct } from "../health-check-utils.js";
import { getApplicationName } from "../../utils/app-identity.js";
import { SafeURL, bracketIPv6 } from "../../utils/safe-url.js";
import { readSslMode } from "../../utils/dsn-ssl.js";
import { assertDSNScheme } from "../../utils/dsn-obfuscate.js";
import { dropCommentOnlyStatements, splitSQLStatements, stripCommentsAndStrings } from "../../utils/sql-parser.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { queryTimeouts } from "../../utils/query-timeout.js";
import { detectProfile } from "./profile.js";
import { readCatalog, runStatement, type ClickHouseConnection } from "./request.js";
import { describeSummary } from "./response.js";

export { describeSummary };

/** `disable` is plain HTTP; `require` is HTTPS without certificate checks; `verify-full` checks chain and host name. */
export type ClickHouseSslMode = "disable" | "require" | "verify-full";

/** What the DSN parser hands to the connector. */
export interface ClickHouseConnectionConfig {
  /** Base URL of the server's HTTP interface, e.g. `http://localhost:8123` */
  url: string;
  username: string;
  password: string;
  database: string;
  sslmode: ClickHouseSslMode;
}

/**
 * ClickHouse DSN parser
 * Expected format: clickhouse://user:password@host:8123/database
 *
 * DBHub talks to ClickHouse over its HTTP interface, so the port is the HTTP
 * port (8123), or the HTTPS port (8443, the one ClickHouse Cloud exposes) when
 * `sslmode` is `require` or `verify-full`. The user defaults to `default` and
 * the database to `default`, as on the server.
 */
export function parseClickHouseDsn(dsn: string): ClickHouseConnectionConfig {
  assertDSNScheme(dsn, "clickhouse");

  try {
    const url = new SafeURL(dsn);

    const sslmode = (readSslMode(dsn, "clickhouse") ?? "disable") as ClickHouseSslMode;
    const host = url.hostname;
    if (!host) {
      throw new Error("ClickHouse DSN must include a host");
    }
    const port = url.portNumber ?? getDefaultPortForType("clickhouse", sslmode);
    const scheme = sslmode === "disable" ? "http" : "https";

    return {
      // SafeURL hands back an IPv6 address without its brackets
      url: `${scheme}://${bracketIPv6(host)}:${port}`,
      username: url.username || "default",
      password: url.password ?? "",
      database: url.database || "default",
      sslmode,
    };
  } catch (error) {
    throw new Error(
      `Failed to parse ClickHouse DSN: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Largest delay a Node timer honours. The client's own request timeout counts
 * socket inactivity, which neither bounds a query that keeps sending rows nor
 * tolerates one that computes for a while before its first row, so it is
 * switched off with this value and withDeadline bounds elapsed time instead.
 */
const NO_REQUEST_TIMEOUT_MS = 2_147_483_647;

/** Engines whose rows come from a stored SELECT rather than stored data. */
const VIEW_ENGINES = "('View', 'MaterializedView', 'LiveView', 'WindowView')";
const VIEW_FILTER = `engine IN ${VIEW_ENGINES}`;
const TABLE_FILTER = `engine NOT IN ${VIEW_ENGINES} AND is_temporary = 0`;

/** The half of a table's index names that has a row per index. Its keys come from system.tables. */
const SKIPPING_INDEX_NAMES = {
  sql: ({ schema, inNames }: CatalogSlots) => `
    SELECT table AS table_name, name FROM system.data_skipping_indices
    WHERE database = ${schema} AND table ${inNames}
    ORDER BY table, name`,
  value: (row: CatalogRow): string => row.name,
};

/**
 * The `system.metrics` gauges that count client connections, one per protocol.
 * `InterserverConnection` (replicas fetching parts) is left out: it is not a
 * client.
 */
const CLIENT_CONNECTION_METRICS =
  "('TCPConnection', 'HTTPConnection', 'MySQLConnection', 'PostgreSQLConnection')";

/**
 * Whether a statement carries a `SETTINGS` clause, at any depth. Matched on
 * the statement with comments, strings and quoted names blanked, so a quoted
 * setting name (`SETTINGS \`max_threads\` = 1`) counts and the `system.settings`
 * table does not.
 */
export function hasSettingsClause(statement: string): boolean {
  return /\bsettings\b\s*(?:[a-z_][\w.]*\s*)?=/i.test(
    stripCommentsAndStrings(statement, "clickhouse")
  );
}

/**
 * Split a ClickHouse key expression (`primary_key`, `sorting_key`, a skipping
 * index's `expr`) into its top-level parts: `a, toDate(b), (c, d)` is three
 * parts. Commas inside parentheses, brackets or quoted names belong to a part.
 */
export function splitKeyExpression(expression: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
    } else if (ch === ")" || ch === "]") {
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(expression.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expression.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/**
 * ClickHouse connector, built on the official client's HTTP interface
 * (pure JavaScript, no native code).
 *
 * Schemas: a ClickHouse database is what DBHub calls a schema, as in MySQL.
 * Searches default to the database named in the DSN.
 *
 * Statelessness: every statement is its own HTTP request with no server-side
 * session, so `SET`, `USE` and temporary tables do not carry from one
 * statement to the next. Settings that should apply to every statement belong
 * in `[sources.session]`, which is sent with each request.
 *
 * Read-only: a read-only tool's statements are sent with `readonly = 1`, which
 * the server enforces itself: it rejects writes, DDL and settings changes, and
 * most table functions that reach outside the server. A user whose own
 * profile is already read-only cannot change settings at all (`readonly = 1`)
 * or cannot change `readonly` (`readonly = 2`); the connector detects that at
 * connect time and leaves enforcement to the profile.
 */
export class ClickHouseConnector implements Connector {
  readonly id = "clickhouse";

  private connection?: { client: ClickHouseClient } | ClickHouseConnection;
  private defaultDatabase = "default";

  constructor(readonly sourceId = "default") {}

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    const parsed = parseClickHouseDsn(dsn);
    const timeout = queryTimeouts(config?.queryTimeoutSeconds);

    const client = createClient({
      url: parsed.url,
      username: parsed.username,
      password: parsed.password,
      database: parsed.database,
      // Leads the User-Agent header: system.query_log.http_user_agent.
      application: getApplicationName(),
      request_timeout: NO_REQUEST_TIMEOUT_MS,
      // Failures are thrown to the caller; the client's own logging of them
      // would only repeat each one on stderr.
      log: { level: ClickHouseLogLevel.OFF },
      // `require` encrypts without verifying the certificate, which the
      // client only allows through an agent of our own. `verify-full` is the
      // client's default HTTPS behaviour: chain and host name are checked.
      ...(parsed.sslmode === "require" && {
        http_agent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
      }),
    });

    // The connection deadline can call disconnect() during any of the probes.
    this.connection = { client };
    try {
      const connection = await detectProfile(client, this.sourceId, parsed.username, timeout, config);
      if (this.connection?.client !== client) throw new Error("ClickHouse disconnected during setup");
      this.connection = connection;
      this.defaultDatabase = connection.database || parsed.database;

      if (initScript) {
        // The server has answered every check: from here the time is the script's own.
        config?.onInitScriptStart?.();
        await this.executeSQL(initScript, {});
      }
    } catch (error) {
      if (this.connection?.client === client) await closeQuietly(() => this.disconnect());
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    await connection?.client.close();
  }

  private requireConnection(): ClickHouseConnection {
    if (!this.connection || !("baseSettings" in this.connection)) {
      throw new Error("Not connected to ClickHouse database");
    }
    return this.connection;
  }

  private async catalog<T>(query: string, params?: Record<string, unknown>): Promise<T[]> {
    return readCatalog<T>(this.requireConnection(), query, params);
  }

  private databaseOrDefault(schema?: string): string {
    return schema || this.defaultDatabase;
  }

  async getSchemas(): Promise<string[]> {
    // A database is a schema here. System databases are left out, as the other
    // connectors leave out pg_catalog and performance_schema.
    const rows = await this.catalog<{ name: string }>(
      `SELECT name FROM system.databases
       WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')
       ORDER BY name`
    );
    return rows.map((row) => row.name);
  }

  async getDefaultSchema(): Promise<string | null> {
    return this.defaultDatabase;
  }

  private listRelations(kind: "tables" | "views" | "both", schema?: string) {
    // Materialized views belong with views. Only tables exclude temporary objects.
    const filter = {
      tables: TABLE_FILTER,
      views: VIEW_FILTER,
      both: `(is_temporary = 0 OR engine IN ${VIEW_ENGINES})`,
    }[kind];
    return this.catalog<RelationRow>(
      `SELECT name AS TABLE_NAME, if(engine IN ${VIEW_ENGINES}, 'VIEW', 'BASE TABLE') AS TABLE_TYPE
       FROM system.tables
       WHERE database = {database:String} AND ${filter}
       ORDER BY name`,
      { database: this.databaseOrDefault(schema) }
    );
  }

  async getTables(schema?: string): Promise<string[]> {
    return (await this.listRelations("tables", schema)).map(row => row.TABLE_NAME);
  }

  async getViews(schema?: string): Promise<string[]> {
    return (await this.listRelations("views", schema)).map(row => row.TABLE_NAME);
  }

  async getRelationSummaries(schema: string, type: "table" | "view"): Promise<RelationSummary[]> {
    const table = type === "table";
    const rows = await this.catalog<{
      name: string;
      column_count: number | string | null;
      total_rows?: number | string | null;
      comment: string;
    }>(
      `SELECT t.name AS name, ${table ? "t.total_rows AS total_rows," : ""} t.comment AS comment, c.column_count AS column_count
       FROM system.tables AS t
       LEFT JOIN (
         SELECT table, count() AS column_count FROM system.columns
         WHERE database = {database:String} GROUP BY table
       ) AS c ON c.table = t.name
       WHERE t.database = {database:String} AND ${table ? TABLE_FILTER : VIEW_FILTER}
       ORDER BY t.name`,
      { database: this.databaseOrDefault(schema) }
    );
    return rows.map((row) => ({
      name: row.name,
      column_count: Number(row.column_count ?? 0),
      ...(table ? { row_count: row.total_rows == null ? null : Number(row.total_rows) } : {}),
      ...(row.comment ? { comment: row.comment } : {}),
    }));
  }

  async getTablesAndViews(schema?: string) {
    return groupRelations(await this.listRelations("both", schema));
  }

  /** This engine's answer for each declared catalog read. */
  private readonly catalogReads = {
    columns: {
      sql: ({ schema, inNames }) => `
        SELECT table AS table_name, name, type, default_kind, default_expression, comment FROM system.columns
        WHERE database = ${schema} AND table ${inNames}
        ORDER BY table, position`,
      value: (row): TableColumn => ({
        column_name: row.name,
        data_type: row.type,
        // Nullability is part of the type: Nullable(T), or LowCardinality(Nullable(T)).
        is_nullable: /^(?:LowCardinality\()?Nullable\(/.test(row.type) ? "YES" : "NO",
        column_default: ClickHouseConnector.formatDefault(row.default_kind, row.default_expression),
        description: row.comment || null,
      }),
    },
    columnNames: {
      sql: ({ schema, inNames }) => `
        SELECT table AS table_name, name FROM system.columns
        WHERE database = ${schema} AND table ${inNames}
        ORDER BY table, position`,
      value: (row) => row.name,
    },
    // A table's keys and its skipping indexes are in two system tables.
    indexNames: { read: (schema, names) => this.readIndexNames(schema, names) },
  } satisfies EngineCatalog;

  /** How a declared catalog read is bound and run here. */
  private readonly catalogRunner: CatalogRunner = {
    run: (sql, schema, names) => this.catalog<CatalogRow>(
      sql({ schema: "{database:String}", inNames: "IN {tables:Array(String)}" }),
      { database: this.databaseOrDefault(schema), tables: names }
    ),
  };

  async getColumnNames(schema: string, tables: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner, this.catalogReads.columnNames, schema, tables);
  }

  async getColumns(schema: string, relations: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner, this.catalogReads.columns, schema, relations);
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    return (await this.getColumns(schema ?? "", [tableName])).get(tableName) ?? [];
  }

  /**
   * A column's default as its DDL shows it. MATERIALIZED, ALIAS and EPHEMERAL
   * keep their keyword: such a column is computed, and (unlike DEFAULT) is
   * left out of `SELECT *`.
   */
  private static formatDefault(kind: string, expression: string): string | null {
    if (!kind) {
      return null;
    }
    return kind === "DEFAULT" ? expression : `${kind} ${expression}`.trim();
  }

  async getTableMetadata(tableName: string, schema: string, includeIndexes: boolean) {
    const fields = includeIndexes ? "comment, total_rows, primary_key, sorting_key" : "comment, total_rows";
    const [table, skipping] = await Promise.all([
      this.tableFields(tableName, schema, fields).catch(() => null),
      includeIndexes ? this.skippingIndexes(tableName, schema) : [],
    ]);
    if (!table) return null;
    return {
      comment: table.comment,
      rowCount: table.rowCount,
      indexes: includeIndexes ? this.tableIndexes(table.primary_key, table.sorting_key, skipping) : [],
    };
  }

  async getIndexNames(schema: string, tables: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner, this.catalogReads.indexNames, schema, tables);
  }

  private async readIndexNames(schema: string, tables: readonly string[]) {
    const [keys, names] = await Promise.all([
      this.catalog<{ name: string; primary_key: string; sorting_key: string }>(
        `SELECT name, primary_key, sorting_key FROM system.tables
         WHERE database = {database:String} AND name IN {tables:Array(String)}`,
        { database: this.databaseOrDefault(schema), tables }
      ),
      readDeclaredCatalog(this.catalogRunner, SKIPPING_INDEX_NAMES, schema, tables),
    ]);
    for (const { name, primary_key, sorting_key } of keys) {
      const keyNames = this.tableIndexes(primary_key, sorting_key, []).map(index => index.index_name);
      if (keyNames.length) names.set(name, keyNames.concat(names.get(name) ?? []));
    }
    return names;
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    const [table, skipping] = await Promise.all([
      this.tableFields(tableName, schema, "primary_key, sorting_key"),
      this.skippingIndexes(tableName, schema),
    ]);
    return this.tableIndexes(table.primary_key, table.sorting_key, skipping);
  }

  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    return (await this.tableFields(tableName, schema, "comment")).comment;
  }

  async getTableRowCount(tableName: string, schema?: string): Promise<number | null> {
    return (await this.tableFields(tableName, schema, "total_rows")).rowCount;
  }

  private async tableFields(tableName: string, schema: string | undefined, fields: string) {
    const [table] = await this.catalog<{
      comment?: string;
      total_rows?: string | number | null;
      primary_key?: string;
      sorting_key?: string;
    }>(
      `SELECT ${fields} FROM system.tables
       WHERE database = {database:String} AND name = {table:String}`,
      { database: this.databaseOrDefault(schema), table: tableName }
    );
    return {
      comment: table?.comment || null,
      // Exact for MergeTree, NULL where the engine does not track a count.
      rowCount: table?.total_rows == null ? null : Number(table.total_rows),
      primary_key: table?.primary_key,
      sorting_key: table?.sorting_key,
    };
  }

  private skippingIndexes(tableName: string, schema?: string) {
    return this.catalog<{ name: string; expr: string }>(
      `SELECT name, expr FROM system.data_skipping_indices
       WHERE database = {database:String} AND table = {table:String}
       ORDER BY name`,
      { database: this.databaseOrDefault(schema), table: tableName }
    );
  }

  /**
   * ClickHouse has no unique indexes. What it has is reported in their place,
   * none of it marked unique:
   * - `PRIMARY KEY`: the sparse index a MergeTree table is read through,
   * - `ORDER BY`: the sorting key, when it has more columns than the primary key,
   * - each data-skipping index, under its own name.
   * A "column" may be an expression such as `toDate(ts)`.
   */
  private tableIndexes(primary = "", sorting = "", skipping: { name: string; expr: string }[]): TableIndex[] {
    const indexes: TableIndex[] = [];
    const add = (name: string, columns: string[], isPrimary = false) => {
      indexes.push({ index_name: name, column_names: columns, is_unique: false, is_primary: isPrimary });
    };
    const primaryKey = splitKeyExpression(primary);
    const sortingKey = splitKeyExpression(sorting);
    if (primaryKey.length) add("PRIMARY KEY", primaryKey, true);
    if (sortingKey.length && sortingKey.join(",") !== primaryKey.join(",")) add("ORDER BY", sortingKey);
    for (const index of skipping) add(index.name, splitKeyExpression(index.expr));
    return indexes;
  }

  /**
   * ClickHouse has no stored procedures. Its SQL user-defined functions are
   * reported as functions; they are server-wide, so the same list is returned
   * whatever the schema.
   */
  async getStoredProcedures(
    _schema?: string,
    routineType?: "procedure" | "function"
  ): Promise<string[]> {
    if (routineType === "procedure") {
      return [];
    }
    const rows = await this.catalog<{ name: string }>(
      `SELECT name FROM system.functions WHERE origin = 'SQLUserDefined' ORDER BY name`
    );
    return rows.map((row) => row.name);
  }

  async getRoutineSummaries(schema: string, type: RoutineSummary["type"]): Promise<RoutineSummary[]> {
    const names = await this.getStoredProcedures(schema, type);
    return names.map((name) => ({ name, type, language: "sql" }));
  }

  async getStoredProcedureDetail(procedureName: string, _schema?: string): Promise<StoredProcedure> {
    const rows = await this.catalog<{ name: string; create_query: string }>(
      `SELECT name, create_query FROM system.functions
       WHERE origin = 'SQLUserDefined' AND name = {name:String}`,
      { name: procedureName }
    );
    if (rows.length === 0) {
      throw new Error(`Function '${procedureName}' not found`);
    }
    // CREATE FUNCTION f AS (a, b) -> expression   or   ... AS a -> expression
    const parameters = /\bAS\s+(?:\(([^)]*)\)|([A-Za-z_]\w*))\s*->/i.exec(rows[0].create_query);
    return {
      procedure_name: rows[0].name,
      procedure_type: "function",
      language: "sql",
      parameter_list: (parameters?.[1] ?? parameters?.[2] ?? "").trim(),
      definition: rows[0].create_query,
    };
  }

  /**
   * Health metrics, from the server's own counters.
   *
   * Connections: `system.metrics` counts client connections per protocol and
   * `system.processes` lists the queries running. The server counts an HTTP
   * connection only while it is handling a request, so `idle` is in practice
   * the native-protocol clients with no query running: a kept-alive HTTP
   * connection between two requests is counted nowhere. ClickHouse has no
   * transaction a session could sit idle in.
   *
   * Cache: ClickHouse has no buffer pool. Table data is read through the
   * operating system's page cache, which the server keeps no hit counters
   * for. What it does cache and count for every MergeTree read is marks (the
   * offsets that turn a primary key range into file positions), so the mark
   * cache is what `buffer_cache` reports, with a note saying so.
   *
   * Every table read here needs its own SELECT grant on servers where system
   * tables are not open to all users (`select_from_system_db_requires_grant`,
   * on in the configuration ClickHouse ships). What a missing grant hides is
   * left out and named in a note.
   *
   * The queries run one after the other, not together, so that this check is
   * one connection and one query at any moment: the one that is subtracted.
   */
  async getHealthCheck(): Promise<HealthCheckResult> {
    const denied: string[] = [];
    /** Rows of a system table, or undefined when the user may not read it. */
    const read = async <T>(table: string, query: string): Promise<T[] | undefined> => {
      try {
        return await this.catalog<T>(query);
      } catch (error) {
        if (error instanceof ClickHouseError && error.type === "ACCESS_DENIED") {
          denied.push(table);
          return undefined;
        }
        throw error;
      }
    };

    const metrics = await read<{ connections: number | string }>(
      "system.metrics",
      `SELECT sum(value) AS connections FROM system.metrics WHERE metric IN ${CLIENT_CONNECTION_METRICS}`
    );
    const processes = await read<{ active: number | string; longest_seconds: number }>(
      "system.processes",
      `SELECT count() AS active, max(elapsed) AS longest_seconds FROM system.processes
       WHERE query_id != queryID()`
    );
    let serverSettings: Array<{ value: string }> | undefined;
    try {
      serverSettings = await read<{ value: string }>(
        "system.server_settings",
        `SELECT value FROM system.server_settings WHERE name = 'max_connections'`
      );
    } catch (error) {
      // A server from before the table existed: the ceiling is not known.
      if (!(error instanceof ClickHouseError && error.type === "UNKNOWN_TABLE")) {
        throw error;
      }
      serverSettings = [];
    }
    // An event that has not happened yet has no row.
    const events = await read<{ event: string; value: number | string }>(
      "system.events",
      `SELECT event, value FROM system.events WHERE event IN ('MarkCacheHits', 'MarkCacheMisses')`
    );

    const result: HealthCheckResult = {};
    const notes: string[] = [];
    const notReported: string[] = [];

    if (metrics && processes) {
      // Less the connection this check itself is made over.
      const total = Math.max(0, Number(metrics[0]?.connections ?? 0) - 1);
      const active = Number(processes[0]?.active ?? 0);
      const maxConnections = Number(serverSettings?.[0]?.value);
      result.connections = {
        total,
        active,
        // The two counts are read by separate requests, and a query need not
        // belong to a counted connection (see above), hence the floor.
        idle: Math.max(0, total - active),
        idle_in_transaction: 0,
        max_connections: Number.isFinite(maxConnections) && maxConnections > 0 ? maxConnections : null,
        longest_idle_in_transaction_seconds: null,
        // max() over no rows is 0, not NULL.
        longest_active_query_seconds: active > 0 ? Number(processes[0].longest_seconds) : null,
      };
      if (serverSettings === undefined) {
        notReported.push("max_connections");
      }
    } else {
      notReported.push("connections");
    }

    if (events) {
      const counts = Object.fromEntries(events.map((row) => [row.event, Number(row.value)]));
      const hits = counts.MarkCacheHits ?? 0;
      const misses = counts.MarkCacheMisses ?? 0;
      result.buffer_cache = {
        hit_ratio_pct: computeHitRatioPct(hits + misses, misses),
        blocks_hit: hits,
        blocks_read: misses,
      };
      notes.push(
        "buffer_cache is the mark cache: lookups of MergeTree marks served from memory (blocks_hit) or loaded from disk (blocks_read) since the server started. ClickHouse has no buffer pool; table data is cached by the operating system."
      );
    } else {
      notReported.push("buffer_cache");
    }

    if (denied.length > 0) {
      notes.unshift(
        `Connected user lacks the SELECT grant on ${denied.join(", ")}: ${notReported.join(" and ")} ${notReported.length > 1 ? "are" : "is"} not reported.`
      );
    }
    return { ...result, ...(notes.length > 0 && { notes }) };
  }

  /**
   * Run a batch: one HTTP request per statement, in order, stopping at the
   * first failure. Positional `parameters` bind to `{p1:Type}`, `{p2:Type}`,
   * ... placeholders (see parameter-mapper.ts).
   */
  async executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    const connection = this.requireConnection();
    const statements = dropCommentOnlyStatements(splitSQLStatements(sql, "clickhouse"), "clickhouse");
    // Under `readonly = 1` the server refuses a statement that changes
    // settings. A user whose own profile is `readonly = 2` cannot be sent that
    // setting and may change others, so the same refusal is made here: without
    // it a read-only statement could lift the limits [sources.session] sets.
    if (options.readonly && connection.userReadonly === 2 && statements.some(hasSettingsClause)) {
      throw new Error(
        "Read-only mode: a SETTINGS clause is not allowed, as it could override the limits configured for this source"
      );
    }
    const queryParams =
      parameters && parameters.length > 0
        ? Object.fromEntries(parameters.map((value, index) => [`p${index + 1}`, value]))
        : undefined;

    const resultSets: SQLResultSet[] = [];
    const messages: DatabaseMessage[] = [];
    for (const [index, statement] of statements.entries()) {
      const { resultSet, summary } = await runStatement(connection, statement, options, queryParams);
      resultSets.push(resultSet);
      const cost = summary && describeSummary(summary);
      if (cost) {
        messages.push({
          text: statements.length > 1 ? `Statement ${index + 1}: ${cost}` : cost,
        });
      }
    }
    return { resultSets, ...(messages.length > 0 && { messages }) };
  }
}
