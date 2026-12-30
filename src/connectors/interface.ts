import type { SessionSettings } from "../utils/session-settings.js";

import { isCommandConnectorType, type ConnectorType, type CommandConnectorType } from "./databases.js";

export {
  isSqlConnectorType,
  isCommandConnectorType,
  type ConnectorType,
  type SqlConnectorType,
  type CommandConnectorType,
} from "./databases.js";

/**
 * An informational (non-error) message emitted by the database during query
 * execution, e.g. SQL Server STATISTICS TIME/IO and PRINT output, or
 * PostgreSQL NOTICE/WARNING. Modeled to be cross-database: only `text` is
 * guaranteed, the rest are populated when the driver exposes them.
 */
export interface DatabaseMessage {
  /** Human-readable message text */
  text: string;
  /** Severity indicator where available; interpret per database (PostgreSQL: level name like NOTICE/WARNING; SQL Server: numeric severity class as a string) */
  severity?: string;
  /** Database-specific message code (PostgreSQL: SQLSTATE; SQL Server: message number) */
  code?: string | number;
  /** 1-based line number within the SQL batch that produced the message, when reported */
  line?: number;
}

/** The rows and affected-row count produced by one statement in a batch. */
export interface SQLResultSet {
  /**
   * The source text of the statement that produced this result set, when the
   * connector can attribute it unambiguously. Omitted for SQL Server batches
   * with more than one statement, where node-mssql's recordsets/rowsAffected
   * arrays aren't index-aligned per statement (see sqlserver's
   * `buildResultSets`) - attributing SQL there would be a guess.
   */
  sql?: string;
  rows: any[];
  rowCount: number;
  /**
   * True when a configured max_rows cap cut off this result set: the query
   * had more rows than the cap allows, and `rows`/`rowCount` reflect only the
   * first max_rows of them. Omitted (never false) when the result is
   * complete, so consumers can distinguish a capped result from a table that
   * genuinely has exactly max_rows rows. Detection uses a probe row (the cap
   * is applied as LIMIT/TOP max_rows + 1, see flagTruncation),
   * so the flag is exact, not a heuristic.
   */
  truncated?: boolean;
}

export interface SQLResult {
  /**
   * One entry per statement in the batch, in execution order. A single
   * `SELECT` (the common case) is `resultSets` of length 1 - callers that
   * only care about that should read `resultSets[0]`.
   */
  resultSets: SQLResultSet[];
  /**
   * Informational messages from the database (e.g. SQL Server STATISTICS
   * TIME/IO, PRINT output; ClickHouse rows and bytes read per statement)
   */
  messages?: DatabaseMessage[];
}

export interface TableColumn {
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
  description: string | null;
}

export interface TableIndex {
  index_name: string;
  column_names: string[];
  /** Non-key INCLUDE columns, when reported by the connector. */
  included_columns?: string[];
  is_unique: boolean;
  is_primary: boolean;
}

export interface RelationSummary {
  name: string;
  /** Null defers the lookup to the individual relation if it matches the page. */
  column_count: number | null;
  /** For tables, omit to count only page matches individually. Null means the estimate is unknown. */
  row_count?: number | null;
  comment?: string;
}

export interface RoutineSummary {
  name: string;
  type: "procedure" | "function";
  language: string;
  return_type?: string;
}

export interface StoredProcedure {
  procedure_name: string;
  procedure_type: "procedure" | "function";
  language: string;
  parameter_list: string;
  return_type?: string;
  definition?: string;
}

/**
 * Connection/session pool state, as seen by the database itself (not the
 * driver-side pool DBHub holds).
 */
export interface HealthCheckConnections {
  /** Total sessions excluding this diagnostic connection itself */
  total: number;
  active: number;
  idle: number;
  idle_in_transaction: number;
  /** Sessions in Postgres's "idle in transaction (aborted)" state; omitted on engines with no equivalent concept */
  idle_in_transaction_aborted?: number;
  /** Configured connection ceiling, when the engine exposes one */
  max_connections: number | null;
  /** Longest-running idle-in-transaction session, in seconds; null if none */
  longest_idle_in_transaction_seconds: number | null;
  /** Longest-running active query, in seconds; null if none */
  longest_active_query_seconds: number | null;
}

/** Buffer/page cache hit ratio for the connected database */
export interface HealthCheckBufferCache {
  /** Percentage of reads served from cache, 0-100; null if no reads recorded yet */
  hit_ratio_pct: number | null;
  blocks_hit: number;
  blocks_read: number;
}

/** Metrics in the health_check response. Unavailable sections may be omitted. */
export interface HealthCheckResult {
  connections?: HealthCheckConnections;
  buffer_cache?: HealthCheckBufferCache;
  /** Caveats about reduced visibility (e.g. a metric degraded because the connected user lacks a privilege) */
  notes?: string[];
}

export interface ExecuteOptions {
  /** Maximum number of rows to return (applied via database-native LIMIT) */
  maxRows?: number;
  /**
   * Restrict to read-only SQL operations (application-level enforcement)
   * Validates SQL keywords before execution to prevent write operations.
   * Note: SDK-level readonly enforcement is set via ConnectorConfig.readonly
   */
  readonly?: boolean;
  /** Name of the tool this call runs for; Oracle reports it as the session action */
  toolName?: string;
  /**
   * sqlcommenter tag body (see utils/sql-comment.ts) attributing the call to
   * its tool and client. Connectors append it as a comment to each statement,
   * or send it through the engine's own channel.
   */
  sqlComment?: string;
}

/**
 * Configuration options for database connections
 * Different databases may use different subset of these options
 */
export interface ConnectorConfig {
  /** Process-wide driver mode selected at startup. */
  oracleThick?: boolean;
  /** Password resolved for each new physical connection (PostgreSQL). */
  password?: () => Promise<string>;
  /** AWS IAM password for one MySQL or MariaDB pool. */
  iamToken?: string;
  /**
   * Called by a connector whose connect() runs the init script on the server
   * (Oracle, ClickHouse), once it is connected and set up and just before the
   * script's first statement. The limit on a connect ends there: a script
   * takes as long as its statements take (see connectWithinLimit).
   */
  onInitScriptStart?: () => void;
  /** Connection timeout in seconds (PostgreSQL, MySQL, MariaDB, SQL Server, Oracle, ClickHouse) */
  connectionTimeoutSeconds?: number;
  /** Query timeout in seconds (PostgreSQL, MySQL, MariaDB, SQL Server, Oracle, ClickHouse) */
  queryTimeoutSeconds?: number;
  /** Maximum connections in a source pool (PostgreSQL, MySQL) */
  poolMaxConnections?: number;
  /**
   * Read-only mode for SDK-level enforcement (PostgreSQL, SQLite)
   * - PostgreSQL: Sets default_transaction_read_only at connection level
   * - SQLite: Opens database in readonly mode (not supported for :memory: databases)
   * Note: Application-level validation is done via ExecuteOptions.readonly
   */
  readonly?: boolean;
  /** SQLite: fail instead of creating the database file when it does not exist. */
  requireExistingFile?: boolean;
  /**
   * PostgreSQL search_path setting.
   * Comma-separated list of schema names (e.g., "myschema,public").
   * Sets the session search_path and uses the first schema as default for discovery methods.
   */
  searchPath?: string;
  /**
   * MySQL/MariaDB timezone setting.
   * Controls how the driver interprets DATETIME values: "Z" (UTC), "local", or "±HH:MM" (e.g., "+09:00").
   * Passed through to the mysql2 `timezone` connection option.
   */
  timezone?: string;
  /**
   * MySQL/MariaDB connection character set (e.g. "utf8mb4").
   * May be set on its own (the character set's default collation is used) or
   * together with `collation`.
   */
  charset?: string;
  /**
   * MySQL/MariaDB connection collation (e.g. "utf8mb4_0900_ai_ci").
   * Sets the collation used for string literals and comparisons on the connection.
   * May be set on its own or together with `charset`; when both are set, the
   * collation takes precedence (it implies its character set). When neither is
   * set, the driver falls back to its built-in default (mysql2: `utf8mb4_unicode_ci`).
   */
  collation?: string;
  /**
   * Per-source session settings from `[sources.session]` (MySQL, PostgreSQL,
   * ClickHouse). MySQL and PostgreSQL apply them once to every new connection;
   * ClickHouse, whose HTTP interface has no connection state, sends them with
   * every request. Validated by the TOML loader.
   */
  sessionSettings?: SessionSettings;
}

export interface Connector {
  /** A unique identifier for the connector */
  readonly id: ConnectorType;

  /** The configured source that owns this connection. */
  readonly sourceId: string;

  /** Connect to the database using DSN, with optional init script and database-specific configuration */
  connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void>;

  /** Close the connection */
  disconnect(): Promise<void>;

  /**
   * A view of the connector for one search_objects call, for an engine whose
   * introspection reads a sample (Redis): every lookup made through the view
   * describes the same sample. Absent where the catalog is the source.
   */
  beginSearch?(): Connector;

  /**
   * Get all schemas in the database
   * @returns Promise with array of schema names
   */
  getSchemas(): Promise<string[]>;

  /** Count visible tables for the requested schemas. An omitted schema has no tables. */
  getTableCounts?(schemas: readonly string[]): Promise<ReadonlyMap<string, number>>;

  /**
   * Get the schema that searches should default to when no schema is specified.
   *
   * Returns a single schema name when the connection is scoped to one (e.g. the
   * database named in a MySQL/MariaDB DSN), or null when there is no configured
   * scope and callers should fall back to getSchemas() (the full list).
   *
   * Connectors whose getSchemas() is already scoped to the connected database
   * (PostgreSQL, SQL Server, SQLite, DuckDB) may omit this or return null.
   * @returns Promise with the default schema name, or null for the full list
   */
  getDefaultSchema?(): Promise<string | null>;

  /**
   * Get all tables in the database or in a specific schema
   * @param schema Optional schema name. If not provided, implementation should use the default schema:
   *   - PostgreSQL: 'public' schema
   *   - SQL Server: 'dbo' schema
   *   - MySQL: Current active database from connection (DATABASE())
   *   - SQLite: Main database (schema concept doesn't exist in SQLite)
   * @returns Promise with array of table names (excludes views)
   */
  getTables(schema?: string): Promise<string[]>;

  /**
   * Get all views in the database or in a specific schema
   * @param schema Optional schema name. If not provided, implementation should use the default schema:
   *   - PostgreSQL: 'public' schema
   *   - SQL Server: 'dbo' schema
   *   - MySQL: Current active database from connection (DATABASE())
   *   - SQLite: Main database (schema concept doesn't exist in SQLite)
   * @returns Promise with array of view names
   */
  getViews(schema?: string): Promise<string[]>;

  /** List summary metadata in name order, or return null for an unsupported kind. */
  getRelationSummaries?(schema: string, type: "table" | "view"): Promise<RelationSummary[] | null>;

  /** Discover both in one request when they share a catalog. */
  getTablesAndViews?(schema?: string): Promise<{ tables: string[]; views: string[] }>;

  /**
   * Get schema information for a specific table
   * @param tableName The name of the table to get schema information for
   * @param schema Optional schema name. If not provided, implementation should use the default schema
   *   as described in getTables method.
   * @returns Promise with array of column information
   */
  getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]>;

  /**
   * Get indexes for a specific table
   * @param tableName The name of the table to get indexes for
   * @param schema Optional schema name. If not provided, implementation should use the default schema
   *   as described in getTables method.
   * @returns Promise with array of index information
   */
  getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]>;

  /** Visible column names in ordinal order, keyed by table or view. */
  getColumnNames?(schema: string, tables: readonly string[]): Promise<Map<string, string[]>>;

  /**
   * Visible columns in ordinal order, keyed by each table or view name as requested.
   * A missing key has none. Only for engines whose catalog reads many relations in one query.
   */
  getColumns?(schema: string, relations: readonly string[]): Promise<Map<string, TableColumn[]>>;

  /** Names in catalog order for a batch of tables. Missing keys have no indexes. */
  getIndexNames?(schema: string, tables: readonly string[]): Promise<Map<string, string[]>>;

  /** List index names when fetching their key columns would take extra reads. */
  getTableIndexNames?(tableName: string, schema?: string): Promise<string[]>;

  /**
   * Get stored procedures/functions in the database or in a specific schema
   * @param schema Optional schema name. If not provided, implementation should use the default schema
   * @param routineType Optional filter: "procedure" for procedures only, "function" for functions only.
   *   If not provided, returns both procedures and functions.
   * @returns Promise with array of stored procedure/function names
   */
  getStoredProcedures(schema?: string, routineType?: "procedure" | "function"): Promise<string[]>;

  /** List summary metadata without fetching each routine's parameters and definition. */
  getRoutineSummaries?(schema: string, type: RoutineSummary["type"]): Promise<RoutineSummary[]>;

  /**
   * Get details for a specific stored procedure/function
   * @param procedureName The name of the procedure/function to get details for
   * @param schema Optional schema name. If not provided, implementation should use the default schema
   * @param routineType Distinguishes a function and a procedure sharing a name.
   * @returns Promise with stored procedure details
   */
  getStoredProcedureDetail(procedureName: string, schema?: string, routineType?: StoredProcedure["procedure_type"]): Promise<StoredProcedure>;

  /**
   * Return null to retry optional catalog fields individually. A failed
   * index lookup rejects because full details require those same indexes.
   */
  getTableMetadata?(tableName: string, schema: string, includeIndexes: boolean): Promise<{
    columnCount?: number;
    rowCount: number | null;
    comment: string | null;
    indexes: TableIndex[];
  } | null>;

  /**
   * Get estimated row count for a table using database statistics.
   * Uses catalog statistics (e.g. pg_class.reltuples) instead of COUNT(*) for performance.
   * Optional — connectors that don't implement this fall back to COUNT(*) in search-objects.
   */
  getTableRowCount?(tableName: string, schema?: string): Promise<number | null>;

  /**
   * Get the comment/description for a table.
   * Optional — connectors that don't support table comments (e.g. SQLite) may omit this.
   * @returns The table comment string, or null if no comment is set
   */
  getTableComment?(tableName: string, schema?: string): Promise<string | null>;

  /** Execute a SQL query with execution options and optional parameters */
  executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult>;

  /**
   * Get operational health metrics (connection pool state, buffer cache hit
   * ratio). Optional — connectors that don't implement it yet are treated as
   * unsupported by the health_check tool, which returns an explicit error
   * rather than a partial/fabricated result.
   */
  getHealthCheck?(): Promise<HealthCheckResult>;
}

/** Input execute_command refuses in every mode. Reported as INVALID_INPUT. */
export class CommandInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandInputError";
  }
}

/** What one database command returned (see CommandConnector). */
export interface CommandResult {
  /** A cursor command's documents, or a plain command's reply as a single row. */
  rows: any[];
  rowCount: number;
  /** Set only when max_rows cut the result off, as on SQLResultSet. */
  truncated?: boolean;
}

export interface ExecuteCommandOptions {
  /** Maximum number of documents to read from a cursor command. */
  maxRows?: number;
  /** Database to run the command against; defaults to the one named in the DSN. */
  database?: string;
}

/**
 * A connector for a database that takes commands instead of SQL (MongoDB or Redis).
 * Introspection goes through the Connector methods, so search_objects works
 * unchanged; executeSQL throws.
 */
export interface CommandConnector extends Connector {
  readonly id: CommandConnectorType;

  /**
   * Run one database command, in the form the engine's execute_command schema
   * takes (src/tools/command-engines.ts). For MongoDB that is the document
   * `runCommand` takes with its values in Extended JSON; rows come back in
   * relaxed Extended JSON. Read-only enforcement happens before this call.
   */
  executeCommand(command: unknown, options: ExecuteCommandOptions): Promise<CommandResult>;
}

export function isCommandConnector(connector: Connector): connector is CommandConnector {
  return isCommandConnectorType(connector.id);
}
