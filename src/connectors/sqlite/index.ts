/**
 * SQLite Connector Implementation
 *
 * Implements SQLite database connectivity for DBHub using the built-in
 * `node:sqlite` module. This requires Node.js >= 22.5.0 and needs no native
 * compilation (no node-gyp / better-sqlite3 prebuilds).
 * To use this connector: Set DSN=sqlite:///path/to/database.db in your .env file
 */

import fs from "fs";
import path from "path";
import type { DatabaseSync as SqliteDatabase, StatementSync } from "node:sqlite";
import { suppressSqliteExperimentalWarning } from "./suppress-experimental-warning.js";
import {
  Connector,
  ConnectorType,
  ConnectorRegistry,
  DSNParser,
  SQLResult,
  SQLResultSet,
  TableColumn,
  TableIndex,
  StoredProcedure,
  ExecuteOptions,
  ConnectorConfig,
} from "../interface.js";
import { quoteIdentifier } from "../../utils/identifier-quoter.js";
import { obfuscateDSNPassword } from "../../utils/dsn-obfuscate.js";
import { SQLRowLimiter } from "../../utils/sql-row-limiter.js";
import { dropCommentOnlyStatements, splitSQLStatements, stripCommentsAndStrings } from "../../utils/sql-parser.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { objectRows } from "../../utils/result-columns.js";
import {
  SQLITE_DSN_PREFIX,
  SQLITE_MEMORY_PATH,
  resolveSqliteDsnPath,
} from "../../utils/sqlite-dsn.js";

/**
 * SQLite DSN Parser
 * Handles DSN strings like:
 * - sqlite:///path/to/database.db (absolute path)
 * - sqlite:///./relative/path/to/database.db (relative to the working directory)
 * - sqlite:///:memory: (in-memory database)
 *
 * The full set of accepted forms is documented in utils/sqlite-dsn.ts. The
 * returned dbPath is always absolute (or `:memory:`), so it names the file that
 * is actually opened.
 *
 * Note: SQLite is a local file-based database and does not support connection timeouts.
 * The config parameter is accepted for interface compliance but ignored.
 */
class SQLiteDSNParser implements DSNParser {
  async parse(dsn: string, config?: ConnectorConfig): Promise<{ dbPath: string }> {
    // Basic validation
    if (!this.isValidDSN(dsn)) {
      const obfuscatedDSN = obfuscateDSNPassword(dsn);
      const expectedFormat = this.getSampleDSN();
      throw new Error(
        `Invalid SQLite DSN format.\nProvided: ${obfuscatedDSN}\nExpected: ${expectedFormat}`
      );
    }

    try {
      return { dbPath: resolveSqliteDsnPath(dsn) };
    } catch (error) {
      throw new Error(
        `Failed to parse SQLite DSN: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  getSampleDSN(): string {
    return "sqlite:///path/to/database.db";
  }

  isValidDSN(dsn: string): boolean {
    return typeof dsn === "string" && dsn.startsWith(SQLITE_DSN_PREFIX);
  }
}

/**
 * Build the error for a SQLite database file that could not be opened, naming
 * the resolved path. SQLite itself only reports "unable to open database file",
 * which says neither which file nor why.
 */
function openFailure(dbPath: string, error?: unknown, missingFileNote = ""): Error {
  const prefix = `Unable to open SQLite database file '${dbPath}'`;
  const pathHint =
    "A SQLite DSN path is absolute after three slashes (sqlite:///path/to/database.db); " +
    "write sqlite:///./database.db for a relative path.";

  const directory = path.dirname(dbPath);
  if (!fs.existsSync(directory)) {
    return new Error(`${prefix}: directory '${directory}' does not exist. ${pathHint}`);
  }
  if (!fs.existsSync(dbPath)) {
    return new Error(`${prefix}: the file does not exist.${missingFileNote} ${pathHint}`);
  }
  return new Error(`${prefix}: ${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });
}

/**
 * Whether a statement can be an INSERT, UPDATE, DELETE or REPLACE, going by
 * the word it opens with. Those four are the statements themselves and WITH is
 * the only thing that can precede one, so every other opening word (CREATE,
 * DROP, ALTER, PRAGMA, ...) rules them out. Which statement a WITH leads to is
 * left to the engine's change counters (see executeSQL).
 */
function canChangeRows(statement: string): boolean {
  return /^(?:insert|update|delete|replace|with)\b/i.test(
    stripCommentsAndStrings(statement, "sqlite").trimStart()
  );
}

interface SQLiteTableInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface SQLiteTableListRow {
  name: string;
  type: "table" | "view" | "shadow" | "virtual";
}

interface SQLiteTableNameRow {
  name: string;
}

/** A batch's view of the connection's transaction (see transactionAfter). */
type BatchTransaction = { own: boolean; closed: boolean };

export class SQLiteConnector implements Connector {
  id: ConnectorType = "sqlite";
  name = "SQLite";
  dsnParser = new SQLiteDSNParser();

  private db: SqliteDatabase | null = null;
  private dbPath: string = ":memory:"; // Default to in-memory database

  // Source ID is set by ConnectorManager after cloning
  private sourceId: string = "default";

  getId(): string {
    return this.sourceId;
  }

  clone(): Connector {
    return new SQLiteConnector();
  }

  /**
   * Prepare a user-facing query statement with BigInt reads enabled, so 64-bit
   * integer values in the result rows keep full precision.
   *
   * better-sqlite3 exposed this connection-wide via `defaultSafeIntegers(true)`;
   * `node:sqlite` only offers it per-statement via `setReadBigInts`. This is for
   * `executeSQL` only — schema introspection reads small integer flags and uses
   * `queryAll`/`queryOne` (plain numbers) so comparisons like `=== 1` work.
   */
  private prepare(sql: string): StatementSync {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }
    const statement = this.db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  }

  /**
   * Reads every row of a prepared execute_sql statement as objects.
   *
   * node:sqlite's `all()` keys each row by column name, so a result with a
   * repeated name (`SELECT 1 AS a, 2 AS a`) keeps only the last value
   * (bytebase/dbhub#484). Where the runtime offers positional rows
   * (`setReturnArrays`, with `columns()` for the names - Node 22.17+/24+),
   * the rows are read that way and rebuilt under unique names, repeated ones
   * suffixed `_1`, `_2`, ... (see result-columns.ts). Older runtimes fall
   * back to the driver's own objects.
   */
  /**
   * `DatabaseSync.isTransaction`, or `undefined` on a runtime without it
   * (before Node 22.16/24).
   */
  private nativeInTransaction(db: SqliteDatabase): boolean | undefined {
    return (db as unknown as { isTransaction?: boolean }).isTransaction;
  }

  /**
   * Whether the connection is inside an explicit transaction. Without
   * `isTransaction`, a BEGIN answers it: SQLite refuses one inside a
   * transaction, and one that succeeds is rolled back at once. That ROLLBACK
   * also switches `defer_foreign_keys` off, so a caller's setting is restored.
   */
  private inTransaction(db: SqliteDatabase): boolean {
    const native = this.nativeInTransaction(db);
    if (native !== undefined) {
      return native;
    }
    const deferForeignKeys = Number(
      Object.values(db.prepare("PRAGMA defer_foreign_keys").get() ?? {})[0] ?? 0
    );
    try {
      db.exec("BEGIN");
    } catch (error) {
      if (/within a transaction/i.test(String((error as Error)?.message))) {
        return true;
      }
      throw error;
    }
    db.exec("ROLLBACK");
    if (deferForeignKeys) {
      db.exec("PRAGMA defer_foreign_keys = ON");
    }
    return false;
  }

  private readRows(statement: StatementSync, parameters: any[]): Record<string, unknown>[] {
    const positional = statement as unknown as {
      columns?: () => { name: string }[];
      setReturnArrays?: (enabled: boolean) => void;
    };
    if (
      typeof positional.columns !== "function" ||
      typeof positional.setReturnArrays !== "function"
    ) {
      return statement.all(...parameters);
    }
    const names = positional.columns().map((column) => column.name);
    positional.setReturnArrays(true);
    return objectRows(names, statement.all(...parameters) as unknown as unknown[][]);
  }

  /**
   * Run an introspection query and return all rows. Integers come back as plain
   * numbers (no `setReadBigInts`), which is what the schema-reading callers need
   * for boolean flag comparisons. node:sqlite types `.all()` as a generic record
   * array, so the result is cast to the caller's expected row shape.
   */
  private queryAll<T>(sql: string, ...params: any[]): T[] {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  /** Run an introspection query and return a single row (or undefined). */
  private queryOne<T>(sql: string, ...params: any[]): T | undefined {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  /**
   * Connect to SQLite database
   * Note: SQLite does not support connection timeouts as it's a local file-based database.
   * The config parameter is accepted for interface compliance but ignored.
   */
  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    const parsedConfig = await this.dsnParser.parse(dsn, config);
    this.dbPath = parsedConfig.dbPath;

    const isMemory = this.dbPath === SQLITE_MEMORY_PATH;

    // Install the experimental-warning hook before node:sqlite is loaded, then
    // import it lazily. Doing both here keeps the global process.emitWarning
    // patch scoped to processes that actually use SQLite (node:sqlite emits the
    // warning at module-load time, so the hook must precede the import).
    suppressSqliteExperimentalWarning();
    const { DatabaseSync } = await import("node:sqlite");

    // SDK-level readonly enforcement: Pass readOnly option to node:sqlite
    // Note: In-memory databases (:memory:) cannot be opened in readonly mode
    const dbOptions: ConstructorParameters<typeof DatabaseSync>[1] = {
      // node:sqlite enables foreign key constraints by default, whereas
      // better-sqlite3 (and SQLite's own default) leaves them off. Preserve
      // the historical behavior; callers can opt in via `PRAGMA foreign_keys = ON`.
      enableForeignKeyConstraints: false,
    };
    if (config?.readonly && !isMemory) {
      dbOptions.readOnly = true;
    }

    // Opening a writable connection to a missing file creates it. Refuse when
    // the file is required to exist; otherwise say which file was created.
    const existed = isMemory || fs.existsSync(this.dbPath);
    if (!existed && config?.requireExistingFile) {
      throw openFailure(
        this.dbPath,
        undefined,
        " It was not created because no tool on this source can write to it."
      );
    }

    try {
      this.db = new DatabaseSync(this.dbPath, dbOptions);
    } catch (error) {
      throw openFailure(this.dbPath, error);
    }

    if (!existed) {
      console.error(
        `Warning: SQLite database file '${this.dbPath}' did not exist; created a new, empty database.`
      );
    }

    try {
      // If an initialization script is provided, run it
      if (initScript) {
        this.db.exec(initScript);
      }
    } catch (error) {
      // Close the handle, otherwise the database file stays locked (see closeQuietly).
      const db = this.db;
      this.db = null;
      await closeQuietly(() => db.close());
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.db) {
      try {
        // Check if the database is still open before attempting to close.
        // `isTransaction` exists at runtime (Node >= 22.5) but isn't yet in the
        // installed @types/node, so we read it through a narrow cast.
        const inTransaction = (this.db as SqliteDatabase & { isTransaction: boolean })
          .isTransaction;
        if (!inTransaction) {
          this.db.close();
        } else {
          // If in transaction, try to rollback first
          try {
            this.db.exec("ROLLBACK");
          } catch (rollbackError) {
            // Ignore rollback errors, proceed with close
          }
          this.db.close();
        }
        this.db = null;
      } catch (error) {
        // Log the error but don't throw to prevent test failures
        console.error("Error during SQLite disconnect:", error);
        this.db = null;
      }
    }
    return Promise.resolve();
  }

  async getSchemas(): Promise<string[]> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // SQLite has no schemas like PostgreSQL or MySQL, but each database on the
    // connection has a name: 'main', 'temp' once it is used, and any database
    // added with ATTACH DATABASE. PRAGMA database_list lists them, main first.
    const rows = this.queryAll<{ name: string }>("PRAGMA database_list");
    return rows.map((row) => row.name);
  }

  /**
   * Prefix that qualifies `sqlite_master` or a PRAGMA with an attached database
   * name (`"aux".`). Empty when no schema is given, so SQLite resolves the name
   * as it always has. The empty string is a schema too: SQLite accepts
   * `ATTACH ... AS ""`, and quoteIdentifier() refuses an empty name.
   */
  private schemaPrefix(schema?: string): string {
    if (schema === undefined) {
      return "";
    }
    return schema === "" ? `"".` : `${quoteIdentifier(schema, "sqlite")}.`;
  }

  async getTables(schema?: string): Promise<string[]> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // The schema is the name of a database on the connection (main or attached).
    const schemaPrefix = this.schemaPrefix(schema ?? "main");
    const rows = this.queryAll<SQLiteTableNameRow>(`
      SELECT name FROM ${schemaPrefix}sqlite_master
      WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      ORDER BY name
    `);

    // Shadow tables are left out: a virtual table keeps its data in them (an
    // FTS5 table `docs` has `docs_data`, `docs_idx` and three more). The PRAGMA
    // is filtered here because its table-valued form, pragma_table_list,
    // compares the schema as text and can be hidden by a table of that name.
    // SQLite can also label an ordinary table `docs_data` as shadow because of a
    // virtual table `docs` in another database, so that one must be in this schema.
    // Its name is all of the shadow table's name before the last underscore, in the
    // same case.
    const tableList = this.queryAll<SQLiteTableListRow>(`PRAGMA ${schemaPrefix}table_list`);
    const virtualTables = new Set(
      tableList.filter((row) => row.type === "virtual").map((row) => row.name)
    );
    const shadowTables = new Set(
      tableList
        .filter((row) => row.type === "shadow")
        .map((row) => row.name)
        .filter((name) => virtualTables.has(name.slice(0, name.lastIndexOf("_"))))
    );

    return rows.map((row) => row.name).filter((name) => !shadowTables.has(name));
  }

  async getViews(schema?: string): Promise<string[]> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // The schema is the name of a database on the connection (main or attached)
    const rows = this.queryAll<SQLiteTableNameRow>(`
      SELECT name FROM ${this.schemaPrefix(schema)}sqlite_master
      WHERE type='view' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
      ORDER BY name
    `);

    return rows.map((row) => row.name);
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // The schema is the name of a database on the connection (main or attached)
    const schemaPrefix = this.schemaPrefix(schema);

    // PRAGMA index_list reports every index of the table, including the ones
    // SQLite creates for constraints (and for a WITHOUT ROWID primary key, which
    // has no row in sqlite_master). `origin` is 'c' = CREATE INDEX,
    // 'u' = UNIQUE constraint, 'pk' = PRIMARY KEY constraint.
    // Note: PRAGMA commands require proper identifier quoting for special characters
    const quotedTableName = quoteIdentifier(tableName, "sqlite");
    const indexListRows = this.queryAll<{ name: string; unique: number; origin: string }>(
      `PRAGMA ${schemaPrefix}index_list(${quotedTableName})`
    );

    const results: TableIndex[] = [];

    for (const indexListRow of indexListRows) {
      // Get the key columns of this index. A key that is an expression
      // (`lower(name)`) has no name, and SQLite reports its text nowhere but in
      // the index's CREATE statement.
      const quotedIndexName = quoteIdentifier(indexListRow.name, "sqlite");
      const indexDetailRows = this.queryAll<{ name: string | null }>(
        `PRAGMA ${schemaPrefix}index_info(${quotedIndexName})`
      );

      results.push({
        index_name: indexListRow.name,
        column_names: indexDetailRows.map((row) => row.name ?? "<expression>"),
        is_unique: indexListRow.unique === 1,
        is_primary: indexListRow.origin === "pk",
      });
    }

    // An `INTEGER PRIMARY KEY` column is an alias of the rowid: the table's own
    // b-tree is its index, so index_list has no entry for it. It is still the
    // table's primary key and its fastest lookup path, and this list is the only
    // place a connector reports a primary key (columns carry no such flag), so
    // it gets an entry of its own. "PRIMARY KEY" names the constraint, as in the
    // ClickHouse connector; there is no index object by that name to inspect or
    // drop.
    if (!results.some((index) => index.is_primary)) {
      const tableInfo = this.queryAll<SQLiteTableInfo>(
        `PRAGMA ${schemaPrefix}table_info(${quotedTableName})`
      );
      const pkColumns = tableInfo.filter((col) => col.pk > 0).map((col) => col.name);

      if (pkColumns.length > 0) {
        results.push({
          index_name: "PRIMARY KEY",
          column_names: pkColumns,
          is_unique: true,
          is_primary: true,
        });
      }
    }

    return results;
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // The schema is the name of a database on the connection (main or attached)
    const schemaPrefix = this.schemaPrefix(schema);
    const quotedTableName = quoteIdentifier(tableName, "sqlite");
    // table_info omits generated columns. Keep them, but exclude virtual-table
    // implementation columns (hidden=1) exposed by table_xinfo.
    const rows = this.queryAll<SQLiteTableInfo & { hidden: number }>(
      `PRAGMA ${schemaPrefix}table_xinfo(${quotedTableName})`
    ).filter((row) => row.hidden !== 1);

    // A PRIMARY KEY column of a rowid table accepts NULL unless it is declared
    // NOT NULL (https://www.sqlite.org/lang_createtable.html#the_primary_key).
    // The exception is a single-column INTEGER PRIMARY KEY, an alias for the
    // rowid: a NULL inserted there is replaced by a new rowid. WITHOUT ROWID and
    // STRICT tables already report notnull=1 for their key columns.
    const pkColumnCount = rows.filter((row) => row.pk > 0).length;

    // Convert SQLite schema format to our standard TableColumn format
    // SQLite does not support column comments, so description is always null
    const columns = rows.map((row) => ({
      column_name: row.name,
      data_type: row.type,
      is_nullable:
        row.notnull === 1 ||
        (row.pk > 0 && pkColumnCount === 1 && row.type.toUpperCase() === "INTEGER")
          ? "NO"
          : "YES",
      column_default: row.dflt_value,
      description: null,
    }));

    return columns;
  }

  async getStoredProcedures(
    schema?: string,
    routineType?: "procedure" | "function"
  ): Promise<string[]> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // SQLite doesn't have built-in stored procedures like other databases.
    // While SQLite does support user-defined functions, these are registered through
    // the C/C++ API or language bindings and cannot be introspected through SQL.
    // Triggers exist in SQLite but they're not the same as stored procedures.
    //
    // We return an empty array because:
    // 1. SQLite has no native stored procedure concept
    // 2. User-defined functions cannot be listed via SQL queries
    // 3. We don't want to misrepresent triggers as stored procedures

    return []; // routineType parameter accepted but ignored for SQLite
  }

  async getStoredProcedureDetail(procedureName: string, schema?: string): Promise<StoredProcedure> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // SQLite doesn't have true stored procedures:
    // 1. SQLite doesn't support the CREATE PROCEDURE syntax
    // 2. User-defined functions are created programmatically, not stored in the DB
    // 3. Cannot introspect program-defined functions through SQL

    // Throw an error since SQLite doesn't support stored procedures
    throw new Error(
      "SQLite does not support stored procedures. Functions are defined programmatically through the SQLite API, not stored in the database."
    );
  }

  /**
   * The connection's change counters: `total` is every row changed since the
   * connection opened (triggers and foreign-key actions included), `last` the
   * rows the most recent INSERT / UPDATE / DELETE changed itself.
   */
  private changeCounters(): { total: number; last: number } {
    const row = this.queryOne<{ total: number; last: number }>(
      "SELECT total_changes() AS total, changes() AS last"
    );
    return { total: Number(row?.total ?? 0), last: Number(row?.last ?? 0) };
  }

  /**
   * Who holds the transaction once `statement` has run. BEGIN opens one, and so
   * does a SAVEPOINT when none is open; COMMIT, END or a ROLLBACK that is not
   * ROLLBACK TO a savepoint closes it. A transaction the batch opened is its own.
   * Classified on the comment/string-stripped text, like canChangeRows. A RELEASE
   * commits only when it releases the outermost savepoint, which the text can't
   * tell, so after one the connection itself is asked.
   */
  private transactionAfter(statement: string, state: BatchTransaction): BatchTransaction {
    const stripped = stripCommentsAndStrings(statement, "sqlite").toLowerCase().trim();
    if (/^release\b/.test(stripped)) {
      return this.inTransaction(this.db!) ? state : { own: false, closed: true };
    }
    if (/^begin\b/.test(stripped) || (state.closed && /^savepoint\b/.test(stripped))) {
      return { own: true, closed: false };
    }
    if (/^(?:commit|end)\b/.test(stripped) || /^rollback\b(?!\s+(?:transaction\s+)?to\b)/.test(stripped)) {
      return { own: false, closed: true };
    }
    return state;
  }

  async executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    if (!this.db) {
      throw new Error("Not connected to SQLite database");
    }

    // Engine-level read-only backstop: PRAGMA query_only=ON makes SQLite reject any
    // write (including header-writing pragmas like `PRAGMA user_version=N` and
    // `wal_checkpoint(...)`) regardless of what the keyword classifier allowed. The
    // body below runs synchronously (node:sqlite is sync), so no other executeSQL
    // call can interleave between toggling the flag on and restoring it.
    let priorQueryOnly = 0;
    if (options.readonly) {
      const row = this.db.prepare("PRAGMA query_only").get() as
        | { query_only?: number | bigint }
        | undefined;
      priorQueryOnly = Number(row?.query_only ?? 0);
      if (priorQueryOnly === 0) {
        this.db.exec("PRAGMA query_only = ON");
      }
    }

    // Read before the batch, so a failure rolls back only a transaction this call
    // opened and never one the caller began in an earlier call. What the batch
    // does to the transaction is tracked as well, which catches a batch that
    // ends the caller's transaction and opens another.
    const wasInTransaction = this.inTransaction(this.db);
    let batchTransaction: BatchTransaction = { own: false, closed: !wasInTransaction };

    try {
      // node:sqlite cannot run a piece that is only a comment ("statement has
      // been finalized").
      const statements = dropCommentOnlyStatements(splitSQLStatements(sql, "sqlite"), "sqlite");
      const isSingleStatement = statements.length === 1;

      // Parameters are not supported for multi-statement queries
      if (!isSingleStatement && parameters && parameters.length > 0) {
        throw new Error("Parameters are not supported for multi-statement queries in SQLite");
      }
      const statementParameters = isSingleStatement ? (parameters ?? []) : [];

      // Execute each statement individually, in source order, so a later
      // statement sees the effects of earlier ones and result sets line up
      // with the batch as written.
      const resultSets: SQLResultSet[] = [];
      let totalChanges = this.changeCounters().total;
      for (const statement of statements) {
        // Re-assert the read-only backstop before each statement so an earlier
        // statement in the batch (e.g. `PRAGMA query_only = OFF` / `query_only(0)`)
        // cannot disable it for the ones that follow.
        if (options.readonly) {
          this.db.exec("PRAGMA query_only = ON");
        }

        // Apply maxRows limit (with a truncation probe row) to SELECT queries
        // if specified (not PRAGMA/ANALYZE)
        const { sql: processedStatement, probeApplied } =
          SQLRowLimiter.applyMaxRowsWithTruncationProbe(statement, options.maxRows, "sqlite");

        // all() runs every kind of statement and returns the rows of the ones
        // that have any, so whether a statement is a query is never guessed
        // from its text.
        const rows = this.readRows(this.prepare(processedStatement), statementParameters);

        // A statement that returned no rows reports the rows it changed.
        // changes() alone cannot say: it is connection-level and keeps the count
        // of the last INSERT / UPDATE / DELETE across DDL and other statements
        // that change no rows (bytebase/dbhub#568). Two checks decide whether
        // that count is this statement's:
        // - total_changes() moved, so rows were changed while it ran. This is
        //   what tells `WITH ... INSERT` from a `WITH ... SELECT` that found
        //   nothing, with no need to read past the CTEs. It is not the count
        //   itself: it includes rows changed by triggers and foreign-key actions.
        // - the statement can be an INSERT / UPDATE / DELETE at all. DDL moves
        //   the counters too, through writes SQLite makes on its behalf
        //   (CREATE VIRTUAL TABLE ... USING fts5 fills its shadow tables, DROP
        //   TABLE cascades to child rows), and those are not its row count.
        const counters = this.changeCounters();
        const changedRows =
          counters.total !== totalChanges && canChangeRows(statement) ? counters.last : 0;
        totalChanges = counters.total;

        const resultSet: SQLResultSet = {
          sql: statement,
          rows,
          rowCount: rows.length > 0 ? rows.length : changedRows,
        };
        SQLRowLimiter.flagTruncation(resultSet, options.maxRows, probeApplied);
        resultSets.push(resultSet);
        batchTransaction = this.transactionAfter(statement, batchTransaction);
      }

      return { resultSets };
    } catch (error) {
      // A batch that fails after its own BEGIN would leave the shared connection in
      // that transaction: later calls would see its uncommitted writes and could not
      // BEGIN again (bytebase/dbhub#554).
      const leftOwnTransactionOpen =
        this.inTransaction(this.db) && (!wasInTransaction || batchTransaction.own);
      if (leftOwnTransactionOpen) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ignore; preserve the original error
        }
      }
      throw error;
    } finally {
      // Restore the connection's prior query_only state so non-read-only tools
      // remain writable while a caller-set `PRAGMA query_only = ON` guard is preserved.
      // Best-effort: if this throws it must not mask the primary execution error.
      if (options.readonly) {
        try {
          this.db.exec(priorQueryOnly ? "PRAGMA query_only = ON" : "PRAGMA query_only = OFF");
        } catch {
          // ignore; preserve the original error
        }
      }
    }
  }
}

// Register the SQLite connector
const sqliteConnector = new SQLiteConnector();
ConnectorRegistry.register(sqliteConnector);
