/**
 * DuckDB Connector Implementation
 *
 * DBHub embeds the DuckDB engine through @duckdb/node-api and reaches every
 * target through it. A local file or `:memory:` is opened directly; anything
 * else is attached with DuckDB's own `ATTACH '<scheme>:...'`, so the connector
 * speaks every protocol a DuckDB extension provides — the Quack client-server
 * protocol (`quack:`), database files in object storage or over HTTP(S)
 * (`s3://`, `https://`), DuckLake catalogs (`ducklake:`) — with no protocol
 * code of its own. MotherDuck (`md:`) is refused by the DSN parser. The DSN
 * forms live in utils/duckdb-dsn.ts.
 *
 * Read-only enforcement, in layers:
 * - The keyword classifier (allowed-keywords.ts) refuses writes, COPY / SET /
 *   ATTACH / INSTALL / LOAD, and file- or network-reading table functions.
 * - Every read-only call runs in `BEGIN TRANSACTION READ ONLY` and checks the
 *   type DuckDB's own parser gives each statement before running it.
 * - When no tool on the source can write (ConnectorConfig.readonly), the
 *   database is opened (or attached) READ_ONLY, and the configuration is
 *   locked after the init script. A local source also loses access to the
 *   filesystem and network outside its database (`enable_external_access`);
 *   a remote one keeps it, since its queries travel over it.
 */

import fs from "fs";
import path from "path";
import type {
  DuckDBConnection,
  DuckDBInstance,
  DuckDBPreparedStatement,
  DuckDBResultReader,
  DuckDBType,
  DuckDBValue,
  DuckDBValueConverter,
  Json,
} from "@duckdb/node-api";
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
} from "../interface.js";
import { readCatalog as readDeclaredCatalog, type CatalogRunner, type EngineCatalog } from "../catalog-reads.js";
import { groupRelations } from "../introspection-utils.js";
import { toTimeoutMs } from "../../utils/timeout.js";
import { MASK } from "../../utils/credential-redaction.js";
import { assertDSNScheme } from "../../utils/dsn-obfuscate.js";
import { dropCommentOnlyStatements, quotedRanges, splitSQLStatements } from "../../utils/sql-parser.js";
import { objectRows } from "../../utils/result-columns.js";
import {
  DuckDBTarget,
  isDuckdbRemoteTarget,
  parseDuckdbDsn,
  redactDuckdbTarget,
} from "../../utils/duckdb-dsn.js";
import { classifyByKeywords, type DuckdbBlockedNames } from "../../utils/allowed-keywords.js";

type DuckDBModule = typeof import("@duckdb/node-api");

type CatalogQuery = (sql: string) => Promise<Record<string, unknown>[]>;

// A missing or empty schema follows USE and SET schema on this connection.
const CATALOG_SCOPE = "database_name = current_database() AND schema_name = COALESCE($1, current_schema())";

const USER_MACROS = `FROM duckdb_functions()
  WHERE ${CATALOG_SCOPE} AND NOT internal AND function_type IN ('macro', 'table_macro')`;

const LIST_NAME_QUERIES = {
  tables: `SELECT table_name AS name FROM duckdb_tables()
           WHERE ${CATALOG_SCOPE} AND NOT internal`,
  views: `SELECT view_name AS name FROM duckdb_views()
          WHERE ${CATALOG_SCOPE} AND NOT internal`,
  macros: `SELECT DISTINCT function_name AS name ${USER_MACROS}`,
};

/**
 * Statement types a read-only call may run, as DuckDB's parser reports them.
 * SELECT covers SHOW, DESCRIBE, SUMMARIZE, PIVOT and FROM-first queries;
 * EXPLAIN covers EXPLAIN ANALYZE, which the READ ONLY transaction contains.
 */
const READ_ONLY_STATEMENT_TYPES = new Set(["SELECT", "EXPLAIN"]);

function duckdbTarget(dsn: string): DuckDBTarget {
  assertDSNScheme(dsn, "duckdb");
  try {
    return parseDuckdbDsn(dsn);
  } catch (error) {
    throw new Error(
      `Failed to parse DuckDB DSN: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** A SQL string literal. */
function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** A double-quoted SQL identifier. */
function sqlIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * The type that holds every element of an array parameter. The driver goes by
 * the first element alone, which fails for `[]` and `[null, 1]` and is too
 * narrow for `[1, 2.5]`.
 */
function listElementType(duckdb: DuckDBModule, items: unknown[]): DuckDBType {
  const present = items.filter((item) => item !== null);
  if (present.length === 0) return duckdb.SQLNULL;
  if (present.every((item) => Array.isArray(item))) {
    return duckdb.LIST(listElementType(duckdb, present.flat()));
  }
  if (present.every((item) => typeof item === "number")) {
    return present.every((item) => Number.isSafeInteger(item)) ? duckdb.BIGINT : duckdb.DOUBLE;
  }
  if (present.every((item) => typeof item === "boolean")) return duckdb.BOOLEAN;
  if (present.every((item) => typeof item === "string")) return duckdb.VARCHAR;
  throw new Error("The elements of an array parameter must all be strings, all numbers or all booleans");
}

/** JSON arrays, nested ones included, as the driver's list values; other values as they are. */
function toDuckDBValue(duckdb: DuckDBModule, value: unknown): DuckDBValue {
  return Array.isArray(value)
    ? duckdb.listValue(value.map((item) => toDuckDBValue(duckdb, item)))
    : (value as DuckDBValue);
}

/** `value` rounded to the fewest digits that still read back as the same 32-bit float. */
function shortestFloat(value: number): number {
  for (let digits = 1; digits < 9; digits++) {
    const shorter = Number(value.toPrecision(digits));
    if (Math.fround(shorter) === value) return shorter;
  }
  return Number(value.toPrecision(9)); // Nine digits always identify one float
}

/**
 * The rows `reader` has read, as the driver's JSON values except for a BLOB,
 * an INTERVAL and a FLOAT, nested ones included. The driver renders a BLOB's
 * bytes as text, so they are kept for the response serializer to write as hex,
 * as on every other engine. It renders an INTERVAL as its `{months, days,
 * micros}` fields, so it is written as DuckDB's own text (`1 day 02:00:00`)
 * instead. It widens a FLOAT to a 64-bit number, whose digits run on past the
 * ones stored: 0.1 reads 0.10000000149011612.
 *
 * A VARIANT is converted by the type recorded on it. The driver's own walk
 * through one loses the element types and takes a FLOAT in it for a DOUBLE.
 */
function readRows(duckdb: DuckDBModule, reader: DuckDBResultReader): unknown[][] {
  const convert: DuckDBValueConverter<unknown> = (value, type, converter) => {
    if (value instanceof duckdb.DuckDBBlobValue) return value.bytes;
    if (value instanceof duckdb.DuckDBIntervalValue) return value.toString();
    if (value instanceof duckdb.DuckDBVariantValue && value.type) return converter(value.value, value.type, converter);
    const json = duckdb.JsonDuckDBValueConverter(value, type, converter as DuckDBValueConverter<Json>);
    return type.typeId === duckdb.DuckDBTypeId.FLOAT && typeof json === "number" ? shortestFloat(json) : json;
  };
  return reader.convertRows(convert);
}

/**
 * The key columns of an index from duckdb_indexes().expressions, which DuckDB
 * renders as a list literal: `[a, "b c", lower(d)]`. Split on top-level commas
 * so an expression key keeps its own commas, and unquote plain quoted names.
 */
export function parseIndexExpressions(expressions: string | null): string[] {
  if (!expressions) {
    return [];
  }
  const inner = expressions.trim().replace(/^\[/, "").replace(/\]$/, "");
  const keys: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "(") {
      depth++;
      current += ch;
    } else if (ch === ")") {
      depth--;
      current += ch;
    } else if (ch === "," && depth === 0) {
      keys.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    keys.push(current.trim());
  }
  return keys.map((key) => {
    // A quoted column name: "b c"
    const identifier = /^"((?:[^"]|"")*)"$/.exec(key);
    if (identifier) {
      return identifier[1].replace(/""/g, '"');
    }
    // An expression key, rendered as a string of its parenthesized text:
    // '(lower(email))' -> lower(email)
    const expression = /^'((?:[^']|'')*)'$/.exec(key);
    if (expression) {
      const text = expression[1].replace(/''/g, "'");
      const name = /^"((?:[^"]|"")*)"$/.exec(text);
      if (name) {
        return name[1].replace(/""/g, '"');
      }
      return /^\(.*\)$/.test(text) ? text.slice(1, -1) : text;
    }
    return key;
  });
}

/**
 * An error raised while attaching a remote target, with credentials masked:
 * the target as written and anything credential-shaped in the message.
 */
export function sanitizeRemoteError(error: unknown, target: Extract<DuckDBTarget, { kind: "remote" }>): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Unable to attach DuckDB target '${redactDuckdbTarget(target.target)}': ${maskCredentials(message, target)}`;
}

/**
 * Mask what can carry a credential in an error message: the remote target as
 * written (and URI-encoded), its token, and anything credential-shaped.
 */
function maskCredentials(message: string, target: DuckDBTarget | null): string {
  let masked = message;
  function replaceForms(replacement: string, ...forms: string[]) {
    for (const form of new Set(forms)) masked = masked.split(form).join(replacement);
  }

  if (target?.kind === "file") {
    // The driver can normalize repeated slashes in a mistyped URL.
    const safePath = redactDuckdbTarget(target.path);
    if (safePath !== target.path) replaceForms(safePath, target.path, path.normalize(target.path));
  } else if (target?.kind === "remote") {
    const { target: url, token } = target;
    const sqlEscaped = (text: string) => text.replace(/'/g, "''");
    replaceForms(redactDuckdbTarget(url), url, encodeURI(url), sqlEscaped(url));
    if (token) replaceForms(MASK, token, sqlEscaped(token));
  }
  return redactDuckdbTarget(masked);
}

/**
 * Every SQL literal masked, in all of DuckDB's forms ('', E'', $$ and
 * unterminated ones): an init_script's literals are where its secrets are.
 */
function maskSqlLiterals(message: string): string {
  let masked = "";
  let at = 0;
  for (const range of quotedRanges(message, "duckdb")) {
    if (range.quote === '"') continue;
    masked += message.substring(at, range.start) + `'${MASK}'`;
    at = range.end;
  }
  return masked + message.substring(at);
}

/**
 * An error whose message has already been stripped of credentials. It carries
 * no cause, so the original message cannot leak through it.
 */
class SanitizedError extends Error {}

export class DuckDBConnector implements Connector {
  readonly id = "duckdb";

  private instance: DuckDBInstance | null = null;
  private connection: DuckDBConnection | null = null;
  private target: DuckDBTarget | null = null;
  private externalAccessDisabled = false;
  private queryTimeoutMs: number | undefined;
  private duckdb: DuckDBModule | null = null;

  /**
   * One connection serves the source, and DuckDB keeps transaction state on
   * it, so calls are run one at a time: a read-only call's READ ONLY
   * transaction must never wrap another call's statements.
   */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly sourceId = "default") {}

  /** Run `task` after every call queued before it has settled. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run.catch((error: unknown) => {
      throw this.sanitizeRuntimeError(error);
    });
  }

  /**
   * An extension's error can echo the target it was reading (a signed URL, a connection string): rebuild it with credentials
   * masked and without the original as its cause.
   */
  private sanitizeRuntimeError(error: unknown): unknown {
    // Any source can reach a remote system (an init_script can ATTACH one),
    // so errors are masked whatever the DSN names.
    if (error instanceof SanitizedError) {
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return new SanitizedError(maskCredentials(message, this.target));
  }

  private requireConnection(): DuckDBConnection {
    if (!this.connection) {
      throw new Error("Not connected to DuckDB database");
    }
    return this.connection;
  }

  /** Run an introspection query; `query_timeout` interrupts it like any other. */
  private async query(sql: string, values?: DuckDBValue[]): Promise<Record<string, unknown>[]> {
    const connection = this.requireConnection();
    const reader = await this.runWithTimeout(() => connection.runAndReadAll(sql, values));
    return objectRows(reader.columnNames(), reader.getRowsJson());
  }

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    const target = duckdbTarget(dsn);
    const readonly = config?.readonly === true;
    this.queryTimeoutMs = toTimeoutMs(config?.queryTimeoutSeconds);

    const displayPath = target.kind === "file" ? redactDuckdbTarget(target.path) : undefined;
    const existed = target.kind !== "file" || fs.existsSync(target.path);
    if (target.kind === "file") {
      if (!existed && (readonly || config?.requireExistingFile)) {
        throw new Error(
          `Unable to open DuckDB database file '${displayPath}': the file does not exist. ` +
            "It was not created because no tool on this source can write to it."
        );
      }
      const directory = path.dirname(target.path);
      if (!existed && !fs.existsSync(directory)) {
        throw new Error(
          `Unable to open DuckDB database file '${displayPath}': directory '${redactDuckdbTarget(directory)}' does not exist. ` +
            "A DuckDB DSN path is absolute after three slashes (duckdb:///path/to/db.duckdb); " +
            "write duckdb:///./db.duckdb for a relative path."
        );
      }
    }

    try {
      this.duckdb = await import("@duckdb/node-api");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const missing =
        (error as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" &&
        /@duckdb\/node-api['"]/.test(message);
      throw new Error(
        missing
          ? "The DuckDB driver (@duckdb/node-api) is not installed. Install it next to DBHub " +
              "(npm install @duckdb/node-api); the MCP Bundle does not include it."
          : `The DuckDB driver (@duckdb/node-api) is installed but failed to load: ${message}. ` +
              "Its native binary may not match this platform or Node.js version; reinstall it on this machine.",
        { cause: error }
      );
    }
    const options: Record<string, string> = {};
    if (readonly && target.kind === "file") {
      // An in-memory database cannot be opened READ_ONLY; a remote target is
      // attached READ_ONLY below instead.
      options.access_mode = "READ_ONLY";
    }

    let opened = false;
    try {
      this.instance = await this.duckdb.DuckDBInstance.create(
        target.kind === "file" ? target.path : ":memory:",
        options
      );
      this.connection = await this.instance.connect();
      this.target = target;
      opened = true;

      // For a remote target the init script runs first: it is where the
      // credentials the ATTACH needs are created (`CREATE SECRET (TYPE s3,
      // ...)`). SQL that needs the attached database belongs on a
      // duckdb:///:memory: source whose init script runs the ATTACH itself.
      if (target.kind === "remote") {
        if (initScript) {
          await this.runInitScript(initScript);
        }
        await this.attachRemote(target, readonly);
      } else if (initScript) {
        await this.runInitScript(initScript);
      }

      if (readonly) {
        if (!(await this.reachesRemoteDatabase())) {
          // Irreversible for the life of the instance: no file read, write or
          // ATTACH outside the attached databases, and no extension download.
          // This also stops a macro from the init script reading files on a
          // read-only tool's behalf.
          await this.connection.run("SET enable_external_access = false");
          this.externalAccessDisabled = true;
        }
        await this.connection.run("SET lock_configuration = true");
      }
    } catch (error) {
      this.closeNow();
      if (error instanceof SanitizedError) {
        throw error;
      }
      if (target.kind === "remote") {
        // An extension's error can echo the target it failed on (a signed
        // URL, a connection string), so it is rebuilt with credentials masked
        // and without the original as its cause.
        throw new Error(sanitizeRemoteError(error, target));
      }
      const message = maskCredentials(error instanceof Error ? error.message : String(error), target);
      throw new SanitizedError(
        target.kind === "file" && !opened
          ? `Unable to open DuckDB database file '${displayPath}': ${message}`
          : message
      );
    }

    if (target.kind === "file" && !existed) {
      console.error(
        `Warning: DuckDB database file '${displayPath}' did not exist; created a new, empty database.`
      );
    }
  }

  /**
   * Run the source's init script. It may not leave a transaction open: the
   * connection is shared by every client, and each call expects to start
   * outside one.
   */
  private async runInitScript(initScript: string): Promise<void> {
    try {
      await this.requireConnection().run(initScript);
    } catch (error) {
      // DuckDB can quote the failing SQL back, and an init_script is where
      // secrets are created (`CREATE SECRET (... SECRET '...')`).
      const message = error instanceof Error ? error.message : String(error);
      throw new SanitizedError(
        `The init_script failed: ${maskSqlLiterals(maskCredentials(message, this.target))}`
      );
    }
    if (await this.endOwnTransaction()) {
      throw new SanitizedError(
        "The init_script left a transaction open, so it was rolled back. " +
          "COMMIT (or drop) every transaction the init_script begins."
      );
    }
  }

  /**
   * Whether any attached database lives outside the local filesystem (the DSN
   * target, or one the init script attached), so its queries need the network
   * and external access cannot be switched off.
   */
  private async reachesRemoteDatabase(): Promise<boolean> {
    if (this.target?.kind === "remote") {
      return true;
    }
    const rows = await this.query(
      "SELECT path, type FROM duckdb_databases() WHERE NOT internal AND path IS NOT NULL"
    );
    return rows.some(
      (row) =>
        (row.type !== null && row.type !== "duckdb") ||
        isDuckdbRemoteTarget(String(row.path))
    );
  }

  /**
   * Attach a remote target through DuckDB's own ATTACH and make it the
   * default catalog, so unqualified names and introspection resolve there.
   * The owning extension (quack, httpfs, ducklake, ...) is
   * autoloaded by DuckDB on first use of its scheme.
   */
  private async attachRemote(
    target: Extract<DuckDBTarget, { kind: "remote" }>,
    readonly: boolean
  ): Promise<void> {
    const connection = this.requireConnection();
    const attachOptions: string[] = [];

    if (target.scheme === "quack") {
      if (target.token) {
        // Quack reads its token from a secret; scope it to this endpoint so a
        // second Quack source with another token is not shadowed.
        await connection.run(
          `CREATE OR REPLACE SECRET ${sqlIdentifier(`dbhub_${target.alias}_quack`)} ` +
            `(TYPE quack, TOKEN ${sqlString(target.token)}, SCOPE ${sqlString(target.target)})`
        );
      }
      attachOptions.push("TYPE quack");
    }
    if (readonly || target.readOnlyOnly) {
      attachOptions.push("READ_ONLY");
    }

    const optionList = attachOptions.length ? ` (${attachOptions.join(", ")})` : "";
    await connection.run(
      `ATTACH ${sqlString(target.target)} AS ${sqlIdentifier(target.alias)}${optionList}`
    );
    await connection.run(`USE ${sqlIdentifier(target.alias)}`);
  }

  /**
   * Close the connection once every call queued before has finished, so a
   * config reload never closes it under a running batch.
   */
  async disconnect(): Promise<void> {
    await this.serialize(async () => this.closeNow());
  }

  private closeNow(): void {
    try {
      this.connection?.closeSync();
    } catch (error) {
      console.error("Error closing DuckDB connection:", error);
    }
    try {
      this.instance?.closeSync();
    } catch (error) {
      console.error("Error closing DuckDB instance:", error);
    }
    this.connection = null;
    this.instance = null;
    this.externalAccessDisabled = false;
  }

  /**
   * Schemas of the current database (the file, or the attached remote target).
   * Other attached catalogs are reachable by qualified name in execute_sql.
   */
  async getSchemas(): Promise<string[]> {
    return this.serialize(async () => {
      const rows = await this.query(
        `SELECT schema_name FROM duckdb_schemas()
         WHERE database_name = current_database()
           AND schema_name NOT IN ('information_schema', 'pg_catalog')
         ORDER BY schema_name`
      );
      return rows.map((row) => String(row.schema_name));
    });
  }

  async getTableCounts(schemas: readonly string[]): Promise<Map<string, number>> {
    if (!schemas.length) return new Map();
    return this.serialize(async () => {
      const rows = await this.query(
        `SELECT schema_name, count(*) AS table_count FROM duckdb_tables()
         WHERE database_name = current_database() AND NOT internal
           AND schema_name IN (${schemas.map((_, i) => `$${i + 1}`).join(", ")})
         GROUP BY schema_name`,
        [...schemas]
      );
      return new Map(rows.map((row) => [String(row.schema_name), Number(row.table_count)]));
    });
  }

  /** Keep multi-query lookups together so a queued USE or SET schema cannot split them. */
  private readCatalog<T>(
    { schema, name }: { schema?: string; name?: string },
    read: (query: CatalogQuery) => Promise<T>
  ): Promise<T> {
    const values = [schema || null];
    if (name !== undefined) values.push(name);
    return this.serialize(() => read((sql) => this.query(sql, values)));
  }

  private listNames(kind: keyof typeof LIST_NAME_QUERIES, schema?: string): Promise<string[]> {
    return this.readCatalog({ schema }, async (query) => {
      const rows = await query(`${LIST_NAME_QUERIES[kind]} ORDER BY name`);
      return rows.map((row) => String(row.name));
    });
  }

  async getTables(schema?: string): Promise<string[]> {
    return this.listNames("tables", schema);
  }

  async getViews(schema?: string): Promise<string[]> {
    return this.listNames("views", schema);
  }

  async getRelationSummaries(schema: string, type: "table" | "view"): Promise<RelationSummary[]> {
    return this.readCatalog({ schema }, async (query) => {
      const source = type === "table"
        ? "table_name AS name, estimated_size, column_count, comment FROM duckdb_tables()"
        : "view_name AS name, column_count, comment FROM duckdb_views()";
      const rows = await query(`SELECT ${source} WHERE ${CATALOG_SCOPE} AND NOT internal ORDER BY name`);
      return rows.map((row) => ({
        name: String(row.name),
        column_count: Number(row.column_count),
        ...(type === "table" ? { row_count: row.estimated_size == null ? null : Number(row.estimated_size) } : {}),
        ...(row.comment ? { comment: String(row.comment) } : {}),
      }));
    });
  }

  async getTablesAndViews(schema?: string) {
    return this.readCatalog({ schema }, async (query) => {
      const rows = await query(
        `SELECT name, 'TABLE' AS kind FROM (${LIST_NAME_QUERIES.tables})
         UNION ALL
         SELECT name, 'VIEW' AS kind FROM (${LIST_NAME_QUERIES.views})
         ORDER BY name`
      );
      return groupRelations(rows.map((row) => ({ TABLE_NAME: String(row.name), TABLE_TYPE: String(row.kind) })));
    });
  }

  /** This engine's query for each declared catalog read. The schema is `$1`, which CATALOG_SCOPE reads. */
  private static readonly CATALOG = {
    columns: {
      sql: ({ inNames }) => `
        SELECT table_name, column_name, data_type, is_nullable, column_default, comment
        FROM duckdb_columns()
        WHERE ${CATALOG_SCOPE} AND table_name ${inNames}
        ORDER BY table_name, column_index`,
      value: (row): TableColumn => ({
        column_name: String(row.column_name),
        data_type: String(row.data_type),
        is_nullable: row.is_nullable ? "YES" : "NO",
        column_default: (row.column_default as string | null) ?? null,
        description: (row.comment as string | null) || null,
      }),
    },
    columnNames: {
      sql: ({ inNames }) => `
        SELECT table_name, column_name FROM duckdb_columns()
        WHERE ${CATALOG_SCOPE} AND table_name ${inNames}
        ORDER BY table_name, column_index`,
      value: (row) => String(row.column_name),
    },
    indexNames: {
      sql: ({ inNames }) => DuckDBConnector.indexSql(inNames, true),
      value: (row) => String(row.index_name),
    },
  } satisfies EngineCatalog;

  /** How a declared catalog read is bound and run here: one queued query, a numbered parameter per name. */
  private readonly catalogRunner: CatalogRunner = {
    run: (sql, schema, names) => this.serialize(async () => {
      const inNames = `IN (${names.map((_, i) => `$${i + 2}`).join(", ")})`;
      const rows = await this.query(sql({ schema: "$1", inNames }), [schema || null, ...names]);
      return rows.map((row) => ({ ...row, table_name: String(row.table_name) }));
    }),
  };

  async getColumns(schema: string, relations: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner, DuckDBConnector.CATALOG.columns, schema, relations);
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    return (await this.getColumns(schema ?? "", [tableName])).get(tableName) ?? [];
  }

  async getColumnNames(schema: string, tables: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner, DuckDBConnector.CATALOG.columnNames, schema, tables);
  }

  async getIndexNames(schema: string, tables: readonly string[]) {
    return readDeclaredCatalog(this.catalogRunner, DuckDBConnector.CATALOG.indexNames, schema, tables);
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    return this.readCatalog({ schema, name: tableName }, this.tableIndexes);
  }

  /**
   * Indexes of a table: those made with CREATE INDEX (duckdb_indexes), plus
   * the PRIMARY KEY and UNIQUE constraints, which DuckDB backs with ART
   * indexes it does not list there.
   */
  private static indexSql(filter: string, namesOnly: boolean) {
    const scope = `${CATALOG_SCOPE} AND table_name ${filter}`;
    return `SELECT table_name, constraint_name AS index_name,
              CASE WHEN constraint_type = 'PRIMARY KEY' THEN 0 ELSE 1 END AS source_order, constraint_index AS position
              ${namesOnly ? "" : ", constraint_column_names AS columns, NULL AS expressions, true AS is_unique, constraint_type = 'PRIMARY KEY' AS is_primary"}
       FROM duckdb_constraints()
       WHERE ${scope} AND constraint_type IN ('PRIMARY KEY', 'UNIQUE')
       UNION ALL
       SELECT table_name, index_name, 2, NULL
              ${namesOnly ? "" : ", NULL, expressions, is_unique, is_primary"}
       FROM duckdb_indexes()
       WHERE ${scope}
       ORDER BY table_name, source_order, position, index_name`;
  }

  private async tableIndexes(query: CatalogQuery): Promise<TableIndex[]> {
    const rows = await query(DuckDBConnector.indexSql("= $2", false));
    return rows.map((row) => ({
      index_name: String(row.index_name),
      column_names: (row.columns as string[] | null) ?? parseIndexExpressions(row.expressions as string | null),
      is_unique: Boolean(row.is_unique),
      is_primary: Boolean(row.is_primary),
    }));
  }

  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    return this.readCatalog({ schema, name: tableName }, async (query) => {
      const rows = await query(
        `SELECT comment FROM duckdb_tables()
         WHERE ${CATALOG_SCOPE} AND table_name = $2
         UNION ALL
         SELECT comment FROM duckdb_views()
         WHERE ${CATALOG_SCOPE} AND view_name = $2`
      );
      return (rows[0]?.comment as string | null) || null;
    });
  }

  async getTableMetadata(tableName: string, schema: string | undefined, includeIndexes: boolean) {
    return this.readCatalog({ schema, name: tableName }, async (query) => {
      const rows = await query(
        `SELECT estimated_size, column_count, comment FROM duckdb_tables()
         WHERE ${CATALOG_SCOPE} AND table_name = $2`
      ).catch(() => null);
      if (!rows) return null;
      const [table] = rows;
      return {
        columnCount: table?.column_count == null ? undefined : Number(table.column_count),
        rowCount: table?.estimated_size == null ? null : Number(table.estimated_size),
        comment: (table?.comment as string | null) || null,
        indexes: includeIndexes ? await this.tableIndexes(query) : [],
      };
    });
  }

  /** Estimated row count from DuckDB's table statistics (no scan). */
  async getTableRowCount(tableName: string, schema?: string): Promise<number | null> {
    return this.readCatalog({ schema, name: tableName }, async (query) => {
      const [table] = await query(
        `SELECT estimated_size FROM duckdb_tables() WHERE ${CATALOG_SCOPE} AND table_name = $2`
      );
      return table?.estimated_size == null ? null : Number(table.estimated_size);
    });
  }

  /**
   * DuckDB has no stored procedures. Its user-defined routines are macros
   * (CREATE MACRO / CREATE FUNCTION, scalar or table), reported as functions.
   */
  async getStoredProcedures(
    schema?: string,
    routineType?: "procedure" | "function"
  ): Promise<string[]> {
    if (routineType === "procedure") {
      return [];
    }
    return this.listNames("macros", schema);
  }

  async getRoutineSummaries(schema: string, type: RoutineSummary["type"]): Promise<RoutineSummary[]> {
    if (type === "procedure") return [];
    return this.readCatalog({ schema }, async (query) => {
      const rows = await query(
        `SELECT DISTINCT ON (function_name) function_name,
                CASE WHEN function_type = 'table_macro' THEN 'TABLE' ELSE return_type END AS return_type
         ${USER_MACROS} ORDER BY function_name`
      );
      return rows.map((row) => ({
        name: String(row.function_name),
        type,
        language: "sql",
        return_type: (row.return_type as string | null) ?? undefined,
      }));
    });
  }

  async getStoredProcedureDetail(procedureName: string, schema?: string): Promise<StoredProcedure> {
    return this.readCatalog({ schema, name: procedureName }, async (query) => {
      const rows = await query(
        `SELECT function_type, parameters, macro_definition, return_type
         ${USER_MACROS} AND function_name = $2`
      );
      if (rows.length === 0) {
        throw new Error(
          `Macro '${procedureName}' not found. DuckDB has no stored procedures; its routines are macros.`
        );
      }
      const row = rows[0];
      return {
        procedure_name: procedureName,
        procedure_type: "function",
        language: "sql",
        parameter_list: ((row.parameters as string[] | null) ?? []).join(", "),
        return_type: row.function_type === "table_macro" ? "TABLE" : ((row.return_type as string | null) ?? undefined),
        definition: (row.macro_definition as string | null) ?? undefined,
      };
    });
  }

  /** Run one statement, interrupting it past the query timeout. */
  private async runWithTimeout<T>(run: () => Promise<T>): Promise<T> {
    if (this.queryTimeoutMs === undefined) {
      return run();
    }
    const connection = this.requireConnection();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      connection.interrupt();
    }, this.queryTimeoutMs);
    try {
      return await run();
    } catch (error) {
      if (timedOut) {
        throw new Error(`Query timed out after ${this.queryTimeoutMs / 1000}s and was interrupted`, {
          cause: error,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    return this.serialize(() => this.executeSerialized(sql, options, parameters));
  }

  /**
   * A view or macro can expand to a file read during binding. When the engine
   * cannot prevent that, disallow their names before prepare. Check every
   * catalog (including temp) in the same transaction as the user's SQL.
   * A writable call can change definitions between requests, so never cache
   * these names across transactions.
   */
  private async readOnlyBlockedNames(): Promise<DuckdbBlockedNames> {
    const rows = await this.query(
      `WITH objects AS (
         SELECT view_name AS name FROM system.main.duckdb_views() WHERE NOT internal
         UNION ALL
         SELECT function_name FROM system.main.duckdb_functions()
         WHERE NOT internal AND function_type IN ('macro', 'table_macro')
       )
       SELECT name, keyword_category FROM objects
       LEFT JOIN system.main.duckdb_keywords() ON system.main.lower(name) = keyword_name`
    );
    return new Map(rows.map((row) => [
      String(row.name).toLowerCase(),
      row.keyword_category === "reserved" ? "reserved" : "identifier",
    ]));
  }

  private async executeSerialized(
    sql: string,
    options: ExecuteOptions,
    parameters?: any[]
  ): Promise<SQLResult> {
    const connection = this.requireConnection();
    const duckdb = this.duckdb!;

    const statements = dropCommentOnlyStatements(splitSQLStatements(sql, "duckdb"), "duckdb");
    if (statements.length > 1 && parameters && parameters.length > 0) {
      throw new Error("Parameters are not supported for multi-statement queries in DuckDB");
    }

    // Every call starts and ends outside a transaction (see
    // endOwnTransaction), so a transaction open during this call is this
    // call's own: one client's BEGIN can never take in another client's
    // statements on this shared connection.
    if (options.readonly) {
      await connection.run("BEGIN TRANSACTION READ ONLY");
    }
    let controlsTransaction = false;
    try {
      const blockedNames = options.readonly && !this.externalAccessDisabled
        ? await this.readOnlyBlockedNames()
        : undefined;
      const resultSets: SQLResultSet[] = [];
      for (const statement of statements) {
        // Classified before prepare: binding alone can open the files or
        // URLs a statement names, and the type DuckDB reports for an EXPLAIN
        // says nothing about the statement it wraps.
        if (options.readonly && classifyByKeywords(statement, "duckdb", blockedNames) !== "read") {
          throw new Error(
            "Statement is not allowed in read-only mode. Only SELECT and EXPLAIN on database tables " +
              "are allowed. When external access is enabled, user-defined view and macro names are blocked."
          );
        }
        // Binding and planning happen here, remote metadata access included,
        // so the query timeout covers it too.
        const prepared = await this.runWithTimeout(() => connection.prepare(statement));
        try {
          const type = duckdb.StatementType[prepared.statementType];
          if (options.readonly && !READ_ONLY_STATEMENT_TYPES.has(type)) {
            throw new Error(
              `Statement type ${type} is not allowed in read-only mode. Only SELECT and EXPLAIN statements are allowed.`
            );
          }
          if (type === "TRANSACTION") {
            controlsTransaction = true;
          }
          if (parameters && parameters.length > 0) {
            parameters.forEach((value, i) => {
              // Without a type the driver infers it from the value.
              const type = Array.isArray(value) ? duckdb.LIST(listElementType(duckdb, value)) : undefined;
              prepared.bindValue(i + 1, toDuckDBValue(duckdb, value), type);
            });
          }
          resultSets.push(await this.runStatement(prepared, statement, options.maxRows));
        } finally {
          prepared.destroySync();
        }
      }
      if (!options.readonly && controlsTransaction && (await this.endOwnTransaction())) {
        throw new Error(
          "The statements left a transaction open, so DBHub rolled it back and nothing was kept. " +
            "This DuckDB connection is shared by every client of the source: COMMIT or ROLLBACK " +
            "every transaction in the same call that begins it."
        );
      }
      return { resultSets };
    } catch (error) {
      // A failed statement leaves DuckDB's transaction aborted, refusing every
      // later statement until a ROLLBACK. Only this call can have opened it.
      if (!options.readonly && controlsTransaction) {
        await this.endOwnTransaction();
      }
      throw error;
    } finally {
      if (options.readonly) {
        try {
          await connection.run("ROLLBACK");
        } catch {
          // A failed statement may already have ended the transaction.
        }
      }
    }
  }

  /**
   * Roll back the transaction open on the connection, if any. Returns whether
   * one was open. DuckDB has no "in transaction" flag, but refuses a BEGIN
   * inside one, which answers the question; a BEGIN that succeeds is rolled
   * straight back.
   */
  private async endOwnTransaction(): Promise<boolean> {
    const connection = this.requireConnection();
    let open = false;
    try {
      await connection.run("BEGIN TRANSACTION");
    } catch (error) {
      open = /within a transaction/i.test(String((error as Error)?.message));
    }
    try {
      await connection.run("ROLLBACK");
    } catch {
      // nothing to roll back
    }
    return open;
  }

  /**
   * Run one prepared statement. A query result is streamed and read only as
   * far as max_rows + 1 rows, so every query form (SELECT, FROM-first, TABLE,
   * VALUES, SUMMARIZE, PIVOT, ...) is capped without materializing the rest;
   * the extra row tells a capped result from one with exactly max_rows rows.
   */
  private async runStatement(
    prepared: DuckDBPreparedStatement,
    statement: string,
    maxRows: number | undefined
  ): Promise<SQLResultSet> {
    const duckdb = this.duckdb!;
    if (!maxRows) {
      const reader = await this.runWithTimeout(() => prepared.runAndReadAll());
      const isQuery = reader.returnType === duckdb.ResultReturnType.QUERY_RESULT;
      const rows = isQuery ? objectRows(reader.columnNames(), readRows(duckdb, reader)) : [];
      return { sql: statement, rows, rowCount: isQuery ? rows.length : reader.rowsChanged };
    }

    const reader = await this.runWithTimeout(() => prepared.streamAndReadUntil(maxRows + 1));
    try {
      if (reader.returnType !== duckdb.ResultReturnType.QUERY_RESULT) {
        return { sql: statement, rows: [], rowCount: reader.rowsChanged };
      }
      const all = readRows(duckdb, reader);
      const rows = objectRows(reader.columnNames(), all.slice(0, maxRows));
      const resultSet: SQLResultSet = { sql: statement, rows, rowCount: rows.length };
      if (all.length > maxRows) {
        resultSet.truncated = true;
      }
      return resultSet;
    } finally {
      reader.closeSync();
    }
  }
}
