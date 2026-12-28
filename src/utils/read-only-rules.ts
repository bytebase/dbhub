import type { SqlConnectorType } from "../connectors/interface.js";

/**
 * What a read-only tool may run, per engine: the one place the classifiers
 * (allowed-keywords.ts, postgres-sql.ts, mysql-sql.ts) and the connectors' own checks read.
 *
 * Every field is required for every engine, so adding an engine means deciding
 * each of them; an empty list says the engine has nothing of that kind. The
 * attacks each engine must refuse are laid out in read-only-matrix.test.ts,
 * whose table is as complete as this one.
 *
 * `functions` and `packages` are a guardrail by name, not a boundary: extensions
 * and user-defined functions can do the same under names not listed here, so a
 * least-privilege database account remains the security boundary (issue #377).
 */
export interface ReadOnlyRules {
  /** Starting keywords used by the classifier or denial messages, when applicable. */
  keywords: readonly string[];
  /**
   * Functions a plain SELECT can call whose effect a read-only transaction does
   * not contain: they reach files, the network or another server, run SQL given
   * as text (hiding what it calls), or change session or server state. Matched
   * in call position (`name(`), quoted or not, whatever the case, so a column or
   * table with one of these names is still readable.
   */
  functions: readonly string[];
  /** Packages of such functions, matched where a member is called (`package.member(`). */
  packages: readonly string[];
  /** Statement forms with such an effect that are not a function call. */
  patterns: readonly RegExp[];
  /**
   * Words that start a non-read statement anywhere in the text, for an engine
   * that needs no separator between statements (only T-SQL, whose word rules
   * findSqlServerWord follows). All must be reserved words, so
   * that an unquoted occurrence cannot be a name.
   */
  statementWords: {
    /** The rolled-back transaction undoes these. */
    contained: readonly string[];
    /** It does not undo these, so the connector refuses them itself as well. */
    uncontained: readonly string[];
  };
}

const NO_STATEMENT_WORDS = { contained: [], uncontained: [] } as const;

/** Each name on its own and with each suffix. */
function withSuffixes(names: readonly string[], suffixes: readonly string[]): string[] {
  return names.flatMap((name) => [name, ...suffixes.map((suffix) => name + suffix)]);
}

/**
 * T-SQL dynamic SQL: EXEC/EXECUTE, sp_executesql (callable without EXEC as the
 * first statement of a batch) and xp_cmdshell (operating system commands).
 */
export const sqlServerDynamicSqlKeywords = [
  "execute",
  "exec",
  "sp_executesql",
  "xp_cmdshell",
] as const;

/**
 * T-SQL table functions that run on a remote or ad-hoc source, outside the
 * local transaction. OPENROWSET(BULK ...) also reads server-side files.
 */
export const sqlServerPassThroughKeywords = [
  "openquery",
  "openrowset",
  "opendatasource",
] as const;

const mysqlFamilyFunctions = [
  // Server files
  "load_file",
  // Server-wide locks, which stay with the pooled session
  "get_lock",
  "release_lock",
  "release_all_locks",
  // Plugin functions that reconfigure the server or its replication
  "group_replication_set_as_primary",
  "group_replication_switch_to_single_primary_mode",
  "group_replication_switch_to_multi_primary_mode",
  "group_replication_set_communication_protocol",
  "group_replication_set_write_concurrency",
  "asynchronous_connection_failover_add_source",
  "asynchronous_connection_failover_delete_source",
  "asynchronous_connection_failover_add_managed",
  "asynchronous_connection_failover_delete_managed",
  "asynchronous_connection_failover_reset",
  "service_get_read_locks",
  "service_get_write_locks",
  "service_release_locks",
  "keyring_key_store",
  "keyring_key_remove",
  "keyring_key_generate",
] as const;

// Omni identifies allowed statements by their AST. Only the function list
// participates in the MySQL and MariaDB read-only policy.
const mysqlFamilyRules: ReadOnlyRules = {
  keywords: [],
  functions: mysqlFamilyFunctions,
  packages: [],
  patterns: [],
  statementWords: NO_STATEMENT_WORDS,
};

export const readOnlyRules: Record<SqlConnectorType, ReadOnlyRules> = {
  // Classified from the parser's AST (postgres-sql.ts), which matches
  // `functions` against the name as PostgreSQL resolves it.
  postgres: {
    keywords: ["select", "with", "values", "table", "explain", "show"],
    functions: [
      // Server filesystem / directory listing
      "pg_read_file",
      "pg_read_file_old",
      "pg_read_binary_file",
      "pg_ls_dir",
      "pg_ls_logdir",
      "pg_ls_waldir",
      "pg_ls_tmpdir",
      "pg_ls_archive_statusdir",
      "pg_ls_logicalmapdir",
      "pg_ls_logicalsnapdir",
      "pg_ls_replslotdir",
      "pg_ls_summariesdir",
      "pg_stat_file",
      "pg_logdir_ls",
      "pg_file_write",
      "pg_file_rename",
      "pg_file_unlink",
      "pg_file_sync",
      // Large objects: server files, and writes that servers before 16 accept,
      // and commit, in a READ ONLY transaction
      "lo_import",
      "lo_export",
      "lo_creat",
      "lo_create",
      "lo_from_bytea",
      "lo_put",
      "lo_truncate",
      "lo_truncate64",
      "lo_unlink",
      "lowrite",
      // Other servers
      "dblink",
      "dblink_connect",
      "dblink_connect_u",
      "dblink_exec",
      "dblink_open",
      "dblink_fetch",
      "dblink_send_query",
      "dblink_get_result",
      "http",
      "http_get",
      "http_post",
      "http_put",
      "http_patch",
      "http_delete",
      "http_head",
      // Session locks, which stay with the pooled session
      "pg_advisory_lock",
      "pg_advisory_lock_shared",
      "pg_try_advisory_lock",
      "pg_try_advisory_lock_shared",
      "pg_advisory_unlock",
      "pg_advisory_unlock_shared",
      "pg_advisory_unlock_all",
      // Session / server control
      "set_config",
      "pg_notify",
      "pg_terminate_backend",
      "pg_cancel_backend",
      "pg_reload_conf",
      "pg_rotate_logfile",
      "pg_rotate_logfile_old",
      "pg_log_backend_memory_contexts",
      "pg_promote",
      "pg_switch_wal",
      "pg_create_restore_point",
      "pg_logical_emit_message",
      "pg_start_backup",
      "pg_stop_backup",
      "pg_backup_start",
      "pg_backup_stop",
      "pg_wal_replay_pause",
      "pg_wal_replay_resume",
      // Statistics
      "pg_stat_reset",
      "pg_stat_reset_shared",
      "pg_stat_reset_single_table_counters",
      "pg_stat_reset_single_function_counters",
      "pg_stat_reset_slru",
      "pg_stat_reset_replication_slot",
      "pg_stat_reset_subscription_stats",
      "pg_stat_reset_backend_stats",
      "pg_stat_statements_reset",
      // Replication: slots hold back WAL, and reading changes consumes them
      "pg_create_physical_replication_slot",
      "pg_create_logical_replication_slot",
      "pg_copy_physical_replication_slot",
      "pg_copy_logical_replication_slot",
      "pg_drop_replication_slot",
      "pg_replication_slot_advance",
      "pg_logical_slot_get_changes",
      "pg_logical_slot_get_binary_changes",
      "pg_replication_origin_create",
      "pg_replication_origin_drop",
      "pg_replication_origin_advance",
      "pg_replication_origin_session_setup",
      "pg_replication_origin_session_reset",
      "pg_replication_origin_xact_setup",
      "pg_replication_origin_xact_reset",
      // SQL passed as text, which hides the functions it calls
      "query_to_xml",
      "query_to_xmlschema",
      "query_to_xml_and_xmlschema",
      "ts_stat",
      "ts_rewrite",
      "crosstab",
      "crosstab2",
      "crosstab3",
      "crosstab4",
      "crosstab_hash",
      "connectby",
      "xpath_table",
    ],
    packages: [],
    patterns: [],
    statementWords: NO_STATEMENT_WORDS,
  },
  mysql: mysqlFamilyRules,
  mariadb: mysqlFamilyRules,
  sqlite: {
    keywords: ["select", "with", "explain", "pragma"],
    functions: ["load_extension"],
    packages: [],
    patterns: [],
    statementWords: NO_STATEMENT_WORDS,
  },
  sqlserver: {
    // SQL Server has no native EXPLAIN statement; the connector translates a
    // leading `EXPLAIN` into a SET SHOWPLAN_XML request (see SQLServerConnector).
    keywords: ["select", "with", "explain"],
    functions: sqlServerPassThroughKeywords,
    packages: [],
    // A sequence value is used up even if the transaction rolls back.
    patterns: [/\bnext\s+value\s+for\b/i],
    // T-SQL needs no `;` between statements: `SELECT 1 USE master` is two.
    statementWords: {
      contained: [
        "insert",
        "update",
        "delete",
        "merge",
        "truncate",
        "create",
        "alter",
        "drop",
        "grant",
        "revoke",
        "deny",
        "writetext",
        "updatetext",
        // Undone when the call returns, since the driver runs it in a scope of its own.
        "set",
      ],
      uncontained: [
        // End the transaction, letting earlier writes persist
        "commit",
        "rollback",
        // Hide the statements they run
        ...sqlServerDynamicSqlKeywords,
        // Stay with the pooled session
        "use",
        "setuser",
        "revert",
        "open",
        "close",
        // A cursor declared GLOBAL, or by a database that defaults to it, too
        "cursor",
        "deallocate",
        // Act on the server or its files; RAISERROR WITH LOG writes its log
        "raiserror",
        "dbcc",
        "backup",
        "restore",
        "kill",
        "shutdown",
        "reconfigure",
        "checkpoint",
      ],
    },
  },
  oracle: {
    // Oracle's native form is `EXPLAIN PLAN FOR <stmt>`; the connector accepts
    // both that and a bare `EXPLAIN <stmt>` and reads the plan back through
    // DBMS_XPLAN (see OracleConnector.explainQuery). EXPLAIN PLAN only parses
    // the statement, it never executes it.
    keywords: ["select", "with", "explain"],
    // Object type whose methods fetch a URL
    functions: ["httpuritype"],
    packages: [
      // Network
      "utl_http",
      "utl_tcp",
      "utl_smtp",
      "utl_mail",
      "utl_inaddr",
      "utl_dbws",
      "dbms_ldap",
      "httpuritype",
      "urifactory",
      "apex_web_service",
      "dbms_cloud",
      // Files
      "utl_file",
      "dbms_lob",
      "dbms_xslprocessor",
      "dbms_advisor",
      // Code or SQL passed as text
      "dbms_sql",
      "dbms_scheduler",
      "dbms_java",
      "dbms_xmlgen",
      "dbms_xmlquery",
      "dbms_aw",
      // Locks and messages outside the transaction
      "dbms_lock",
      "dbms_pipe",
      "dbms_alert",
    ],
    patterns: [
      // A sequence value is used up even in a READ ONLY transaction.
      /\.\s*nextval\b/i,
      // Members of the packages above that are called without parentheses
      /\butl_inaddr\s*\.\s*get_host_(?:name|address)\b/i,
      /\bdbms_sql\s*\.\s*open_cursor\b/i,
      // PL/SQL declared in a query (`WITH FUNCTION f ... SELECT f FROM dual`).
      // With PRAGMA AUTONOMOUS_TRANSACTION it writes and commits inside a READ
      // ONLY transaction, and EXECUTE IMMEDIATE hides what it runs. A CTE
      // named `function` or `procedure` is refused with it: a quoted
      // subprogram name can make a declaration read like one. A longer name
      // (`function名`, `procedure$1`) is not: `\b` would end it early.
      /(?<![\p{L}\p{N}_$#])with\s+(?:function|procedure)(?![\p{L}\p{N}_$#])/iu,
    ],
    statementWords: NO_STATEMENT_WORDS,
  },
  clickhouse: {
    // EXPLAIN never executes the statement on ClickHouse (there is no ANALYZE
    // form); EXISTS is its "does this table exist" statement.
    keywords: ["select", "with", "explain", "show", "describe", "desc", "exists"],
    // The table functions (and the `file` function) that reach somewhere other
    // than the server's own tables. The server refuses most of them itself under
    // the `readonly = 1` setting the connector sends; this covers users whose
    // own profile is `readonly = 2`, where it does not. `cluster` and
    // `clusterAllReplicas` are not listed: they read the same tables on the
    // cluster's other replicas.
    functions: [
      ...withSuffixes(["url", "file", "s3", "azureBlobStorage", "hdfs", "hudi"], ["Cluster"]),
      ...withSuffixes(
        withSuffixes(["iceberg", "deltaLake", "paimon"], ["S3", "Azure", "HDFS", "Local"]),
        ["Cluster"]
      ),
      "gcs",
      "cosn",
      "oss",
      "filesystem",
      "remote",
      "remoteSecure",
      "arrowFlight",
      "bigquery",
      "elasticsearch",
      "hive",
      "mysql",
      "mssql",
      "oracle",
      "postgresql",
      "mongodb",
      "redis",
      "sqlite",
      "ytsaurus",
      "jdbc",
      "odbc",
      "executable",
      "executablePool",
      // Uses up a value of a counter kept in Keeper
      "generateSerialID",
      // Runs SQL passed as text
      "eval",
      // Send their arguments to a model provider
      "aiGenerate",
      "aiClassify",
      "aiEmbed",
      "aiExtract",
      "aiFilter",
      "aiRedact",
      "aiSimilarity",
      "aiTranslate",
    ],
    packages: [],
    // A quoted name can spell its letters as escapes (`"fi\x6ce"(...)`), which
    // no function needs (see stripKeepingQuotedNames).
    patterns: [/\\\s*\(/],
    statementWords: NO_STATEMENT_WORDS,
  },
  // DuckDB functions that read files or reach other systems from a plain
  // SELECT: a READ ONLY transaction stops writes to the database, not reads
  // of the server's filesystem or the network. A source whose every tool is
  // read-only also has external access switched off in the engine (see
  // DuckDBConnector); this covers sources shared with a writable tool. Reading
  // a file by naming it as a table (`FROM 'data.csv'`) is caught separately,
  // see hasDuckdbFileReference, which also matches these families by pattern
  // (read_*, *_scan, st_read*, ...).
  duckdb: {
    // FROM-first queries (`FROM t`), TABLE, VALUES, SHOW / DESCRIBE /
    // SUMMARIZE, and PIVOT / UNPIVOT are all queries. EXPLAIN ANALYZE executes
    // its statement, which is then checked like any other (see checkReadOnly).
    keywords: [
      "select",
      "with",
      "from",
      "values",
      "table",
      "explain",
      "show",
      "describe",
      "desc",
      "summarize",
      "pivot",
      "pivot_wider",
      "unpivot",
      "pivot_longer",
    ],
    functions: [
      "read_csv",
      "read_csv_auto",
      "sniff_csv",
      "read_parquet",
      "parquet_scan",
      "parquet_metadata",
      "parquet_schema",
      "parquet_file_metadata",
      "parquet_kv_metadata",
      "read_json",
      "read_json_auto",
      "read_json_objects",
      "read_json_objects_auto",
      "read_ndjson",
      "read_ndjson_auto",
      "read_ndjson_objects",
      "read_text",
      "read_blob",
      "read_xlsx",
      "read_duckdb",
      "read_avro",
      "read_ipc",
      "read_gsheet",
      "glob",
      "sqlite_scan",
      "sqlite_attach",
      "postgres_scan",
      "postgres_scan_pushdown",
      "postgres_query",
      "postgres_execute",
      "postgres_attach",
      "mysql_query",
      "mysql_execute",
      "iceberg_scan",
      "iceberg_metadata",
      "iceberg_snapshots",
      "delta_scan",
      "st_read",
      "st_read_meta",
      "st_readosm",
      "st_readshp",
      "query",
      "query_table",
      "getenv",
      "json_execute_serialized_sql",
    ],
    packages: [],
    patterns: [],
    statementWords: NO_STATEMENT_WORDS,
  },
};
