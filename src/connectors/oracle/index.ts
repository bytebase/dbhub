import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import oracledb from "oracledb";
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
import { DATABASES } from "../databases.js";
import { cacheFromReads, connectionMetrics } from "../health-check-utils.js";
import { groupByTable, groupIndexColumns, groupMemberNames, groupRelations, type RelationRow } from "../introspection-utils.js";
import { toTimeoutMs } from "../../utils/timeout.js";
import { SafeURL, bracketIPv6, readDsnQuery } from "../../utils/safe-url.js";
import { readSslMode } from "../../utils/dsn-ssl.js";
import { assertDSNScheme } from "../../utils/dsn-obfuscate.js";
import { flagTruncation, limitOracleRows } from "../../utils/sql-row-limiter.js";
import {
  LEADING_SQL_NOISE,
  blankCommentsAndStrings,
  splitSQLStatements,
  stripCommentsAndStrings,
} from "../../utils/sql-parser.js";
import { classifyByKeywords } from "../../utils/allowed-keywords.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { DEFAULT_CONNECTION_TIMEOUT_SECONDS } from "../../utils/connect-timeout.js";
import { resolveOracleWallet } from "./wallet.js";
import { CliOptions } from "../../config/cli-options.js";

/**
 * End-to-end tracing attributes for V$SESSION / ASH: `module` is the DBHub
 * tool family that issued the call, `action` the connector method — or, for
 * statements run through executeSQL, the name of the tool that sent them (see
 * actionFor). This is Oracle's channel for statement attribution; no comment
 * is added to the SQL, whose text is what a cursor is shared by.
 */
interface SessionTag {
  module: "connect" | "execute_sql" | "explain_sql" | "search_objects" | "health_check";
  action: string;
}

const TABLES_FROM = `FROM all_tables
  WHERE owner = :schema
    AND nested = 'NO'
    AND secondary = 'N'
    AND (iot_type IS NULL OR iot_type = 'IOT')
    AND table_name NOT LIKE 'BIN$%'`;
const TABLES_SQL = `SELECT table_name, 'TABLE' AS table_type ${TABLES_FROM}`;
const VIEWS_SQL = `SELECT view_name AS table_name, 'VIEW' AS table_type FROM all_views WHERE owner = :schema`;

type CatalogQuery = <Row>(sql: string, binds?: oracledb.BindParameters) => Promise<Row[]>;
type CatalogRead<T> = (query: CatalogQuery) => Promise<T>;

// What DBMS_APPLICATION_INFO documents for an action. Recent servers keep 64
// bytes, but an older client library refuses a longer value outright.
const MAX_ACTION_BYTES = 32;

/**
 * The session action for a tool's statements: the tool's name, cut to what
 * the server keeps without splitting a character (a custom tool's name can be
 * any text), or `fallback` for a caller that names no tool.
 */
function actionFor(toolName: string | undefined, fallback: string): string {
  if (!toolName) {
    return fallback;
  }
  let bytes = 0;
  let end = 0;
  for (const character of toolName) {
    bytes += Buffer.byteLength(character);
    if (bytes > MAX_ACTION_BYTES) {
      break;
    }
    end += character.length;
  }
  return toolName.slice(0, end);
}

/** What the DSN parser hands to the connector. */
export interface OracleConnectionConfig {
  /** Passed straight to oracledb.createPool */
  pool: oracledb.PoolAttributes;
  /** Per-statement round-trip timeout, in milliseconds */
  callTimeoutMs?: number;
}

/** The path selects a service name. An old-style SID uses ?sid=ORCL instead. */
export function parseOracleDsn(dsn: string, config?: ConnectorConfig): OracleConnectionConfig {
  assertDSNScheme(dsn, "oracle");

  try {
    const url = new SafeURL(dsn);

    const sid = url.searchParams.get("sid");
    const query = readDsnQuery(dsn);
    const sslmode = readSslMode(query, "oracle");

    const host = url.hostname;
    const port = url.portNumber ?? DATABASES.oracle.port;
    const service = url.database;
    if (!host) {
      throw new Error("Oracle DSN must include a host");
    }
    if (!service && !sid) {
      throw new Error("Oracle DSN must include a service name in the path (or ?sid=)");
    }

    const { wallet, useTls } = resolveOracleWallet({ sslmode }, query);
    let connectString: string;
    if (sid) {
      // Easy Connect has no SID form; use a full connect descriptor.
      const protocol = useTls ? "TCPS" : "TCP";
      connectString =
        `(DESCRIPTION=(ADDRESS=(PROTOCOL=${protocol})(HOST=${host})(PORT=${port}))` +
        `(CONNECT_DATA=(SID=${sid})))`;
    } else {
      connectString = `${useTls ? "tcps://" : ""}${bracketIPv6(host)}:${port}/${service}`;
    }

    const pool: oracledb.PoolAttributes = {
      user: url.username,
      password: url.password,
      connectString,
      // V$SESSION.PROGRAM; the driver default is process.argv0 ("node").
      program: "dbhub",
      poolMin: 0,
      poolMax: config?.poolMaxConnections ?? 4,
      poolIncrement: 1,
      // Bound login even if the listener accepts TCP but never answers.
      connectTimeout: config?.connectionTimeoutSeconds ?? DEFAULT_CONNECTION_TIMEOUT_SECONDS,
      // An explicit certificate DN must be checked even with sslmode=require.
      ...(useTls && { sslServerDNMatch: sslmode === "verify-full" || !!wallet.ssl_server_cert_dn }),
      ...(wallet.ssl_server_cert_dn && { sslServerCertDN: wallet.ssl_server_cert_dn }),
      ...(wallet.wallet_location && { walletLocation: wallet.wallet_location }),
      ...(wallet.wallet_password && { walletPassword: wallet.wallet_password }),
    };

    return {
      pool,
      ...(config?.queryTimeoutSeconds !== undefined && {
        callTimeoutMs: toTimeoutMs(config.queryTimeoutSeconds),
      }),
    };
  } catch (error) {
    throw new Error(
      `Failed to parse Oracle DSN: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

// Thin mode stops connectTimeout at listener acceptance. The pool opens its
// first socket in a background task started by createPool(), and close() waits
// for that task. Track only this pool's sockets until the first query returns.
const poolContext = new AsyncLocalStorage<symbol>();
const clientSockets = channel("net.client.socket");

async function withLoginTimeout(seconds: number | undefined, login: () => Promise<void>): Promise<void> {
  if (!oracledb.thin || !seconds) return login();

  const id = Symbol();
  const sockets: Socket[] = [];
  let timer: NodeJS.Timeout | undefined;
  let timeout: Error | undefined;
  const capture = (message: unknown) => {
    if (poolContext.getStore() !== id) return;
    sockets.push((message as { socket: Socket }).socket);
    timer ??= setTimeout(() => {
      // The driver needs an error event to skip its final write on a dead socket.
      timeout = Object.assign(new Error(`Oracle login timed out after ${seconds} s`), { code: "ETIMEDOUT" });
      for (const socket of sockets) socket.destroy(timeout);
    }, toTimeoutMs(seconds));
  };

  clientSockets.subscribe(capture);
  try {
    await poolContext.run(id, login);
  } catch (error) {
    throw timeout ?? error;
  } finally {
    clearTimeout(timer);
    clientSockets.unsubscribe(capture);
  }
}

/**
 * Oracle connector, built on node-oracledb's Thin mode by default (pure
 * JavaScript, no Oracle Instant Client needed). `--oracle-thick` /
 * DBHUB_ORACLE_THICK switches the process to Thick mode instead, which requires
 * Oracle Instant Client.
 *
 * Identifier case: Oracle folds unquoted identifiers to upper case, so the
 * catalog stores `users` as `USERS`. Metadata lookups apply the same folding
 * (see foldIdentifier) so callers can pass the names they wrote in their DDL;
 * names are returned exactly as the catalog holds them.
 */
export class OracleConnector implements Connector {
  readonly id = "oracle";

  private pool?: oracledb.Pool;
  private callTimeoutMs?: number;
  /** CURRENT_SCHEMA of the connected session, resolved once at connect time */
  private defaultSchema = "";
  constructor(readonly sourceId = "default") {}

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    try {
      const parsed = parseOracleDsn(dsn, config);
      this.callTimeoutMs = parsed.callTimeoutMs;
      // Thin mode (the default) cannot negotiate Oracle Native Network Encryption
      // (NJS-533 / ORA-12660). --oracle-thick / DBHUB_ORACLE_THICK opts into Thick
      // mode, which needs Oracle Instant Client. The mode is process-wide and must
      // be set before the first pool; node-oracledb ignores repeat calls with the
      // same arguments.
      if (config?.oracleThick ?? new CliOptions().get("oracle-thick")) {
        // node-oracledb honors sslServerDNMatch, sslServerCertDN and the wallet
        // attributes only in Thin mode; Thick mode would silently skip the
        // certificate checks this source asked for. The parser sets
        // sslServerDNMatch for every TLS source (wallet options require TLS).
        if (parsed.pool.sslServerDNMatch !== undefined) {
          throw new Error(
            "sslmode=require/verify-full, wallet_location, wallet_password and ssl_server_cert_dn " +
              "are not supported in Thick mode (--oracle-thick / DBHUB_ORACLE_THICK): node-oracledb " +
              "applies them only in Thin mode, so the server certificate would not be verified as " +
              "configured. Use sslmode=disable for this source or turn Thick mode off."
          );
        }
        oracledb.initOracleClient();
      }
      await withLoginTimeout(parsed.pool.connectTimeout, async () => {
        this.pool = await oracledb.createPool(parsed.pool);
        // Resolve the default schema and check the credentials before serving calls.
        const rows = await this.query<{ SCHEMA_NAME: string }>(
          { module: "connect", action: "connect" },
          "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_name FROM dual"
        );
        this.defaultSchema = rows[0]?.SCHEMA_NAME ?? OracleConnector.foldIdentifier(parsed.pool.user ?? "");
      });

      if (initScript) {
        // Logged in and answering: from here the time is the script's own.
        config?.onInitScriptStart?.();
        await this.executeSQL(initScript, {});
      }
    } catch (error) {
      // Tear down the pool if it was created before the failure, otherwise it
      // strands sockets and keeps the event loop alive (see closeQuietly).
      await closeQuietly(() => this.disconnect());
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.pool) {
      const pool = this.pool;
      this.pool = undefined;
      await pool.close(0);
    }
  }

  /** Check out a pooled connection with the statement timeout and session tag applied. */
  private async acquire(tag: SessionTag): Promise<oracledb.Connection> {
    if (!this.pool) {
      throw new Error("Not connected to Oracle database");
    }
    const connection = await this.pool.getConnection();
    if (this.callTimeoutMs !== undefined) {
      connection.callTimeout = this.callTimeoutMs;
    }
    // Pooled sessions keep the previous caller's values; these piggyback on the next round trip.
    connection.module = tag.module;
    connection.action = tag.action;
    return connection;
  }

  /** Run one or more catalog queries on a single short-lived pooled connection. */
  private async withConnection<R>(
    tag: SessionTag,
    fn: (connection: oracledb.Connection) => Promise<R>
  ): Promise<R> {
    const connection = await this.acquire(tag);
    try {
      return await fn(connection);
    } finally {
      await connection.close();
    }
  }

  private static async fetchRows<T>(
    connection: oracledb.Connection,
    sql: string,
    binds: oracledb.BindParameters = {}
  ): Promise<T[]> {
    const result = await connection.execute<T>(sql, binds, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: OracleConnector.fetchTypeHandler,
    });
    return result.rows ?? [];
  }

  /** Single-statement probes for connect and health_check. */
  private query<T>(tag: SessionTag, sql: string): Promise<T[]> {
    return this.withConnection(tag, (connection) => OracleConnector.fetchRows<T>(connection, sql));
  }

  /**
   * Per-column fetch rules:
   * - CLOB/NCLOB come back as strings and BLOB as a Buffer instead of Lob
   *   streams, so result rows are plain JSON. (LONG columns such as
   *   ALL_TAB_COLUMNS.DATA_DEFAULT are already fetched as strings by default.)
   * - NUMBER is fetched as its exact decimal string and converted here:
   *   integers within Number's safe range become numbers, larger integers
   *   become BigInt (the response serializer renders those as strings), and
   *   anything with a fraction or exponent becomes a number. The driver's
   *   default would round a NUMBER(20) identifier above 2^53 silently.
   * - DATE and TIMESTAMP have no timezone, and come back as the text of what
   *   is stored (see formatWallClock). TIMESTAMP WITH [LOCAL] TIME ZONE is an
   *   instant, which the driver's Date already carries correctly.
   */
  private static fetchTypeHandler(metaData: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined {
    if (metaData.dbType === oracledb.DB_TYPE_CLOB || metaData.dbType === oracledb.DB_TYPE_NCLOB) {
      return { type: oracledb.STRING };
    }
    if (metaData.dbType === oracledb.DB_TYPE_BLOB) {
      return { type: oracledb.BUFFER };
    }
    if (metaData.dbType === oracledb.DB_TYPE_NUMBER) {
      return { type: oracledb.STRING, converter: OracleConnector.convertNumber };
    }
    if (metaData.dbType === oracledb.DB_TYPE_DATE || metaData.dbType === oracledb.DB_TYPE_TIMESTAMP) {
      return { converter: OracleConnector.formatWallClock };
    }
    return undefined;
  }

  /**
   * See fetchTypeHandler. Receives the NUMBER's decimal string (the generic
   * signature is what oracledb's converter type requires). Public for unit
   * testing.
   */
  static convertNumber<T>(value: T | null): number | bigint | null {
    if (value === null || value === undefined) {
      return null;
    }
    const text = String(value);
    if (/^-?\d+$/.test(text)) {
      const asNumber = Number(text);
      return Number.isSafeInteger(asNumber) ? asNumber : BigInt(text);
    }
    return Number(text);
  }

  // The driver constructs DATE and TIMESTAMP in the host zone. Read the
  // same local fields back, retaining the milliseconds the driver provides.
  private static formatWallClock(value: unknown): string | null {
    if (!(value instanceof Date)) return null;
    const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
    const year = value.getFullYear();
    const date = `${year < 0 ? "-" : ""}${pad(Math.abs(year), 4)}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    const time = `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
    const millis = value.getMilliseconds();
    return `${date} ${time}${millis === 0 ? "" : `.${pad(millis, 3)}`}`;
  }

  /**
   * The catalog spelling of an identifier a caller wrote unquoted: Oracle
   * folds those to upper case. A name that already contains an upper-case
   * letter is taken as spelled, so a case-sensitive quoted identifier like
   * "MyTable" is still reachable by its exact name. (An all-lower-case quoted
   * identifier is not; that trade keeps every catalog predicate a plain
   * equality on an indexed column.)
   */
  static foldIdentifier(name: string): string {
    return /[A-Z]/.test(name) ? name : name.toUpperCase();
  }

  private schemaOrDefault(schema?: string): string {
    return schema ? OracleConnector.foldIdentifier(schema) : this.defaultSchema;
  }

  private tableBinds(tableName: string, schema?: string) {
    return { schema: this.schemaOrDefault(schema), table_name: OracleConnector.foldIdentifier(tableName) };
  }

  private relationBinds(schema: string | undefined, relations: readonly string[]) {
    const binds: Record<string, string> = { schema: this.schemaOrDefault(schema) };
    const slots = relations.map((relation, i) => {
      binds[`t${i}`] = OracleConnector.foldIdentifier(relation);
      return `:t${i}`;
    });
    return { slots: slots.join(", "), binds };
  }

  /** Run a search_objects lookup on one tagged session. A null target marks optional metadata. */
  private readCatalog<T>(action: keyof Connector, target: string, read: CatalogRead<T>): Promise<T>;
  private readCatalog<T>(action: keyof Connector, target: null, read: CatalogRead<T>): Promise<T | null>;
  private async readCatalog<T>(
    action: keyof Connector,
    target: string | null,
    read: CatalogRead<T>
  ): Promise<T | null> {
    try {
      return await this.withConnection({ module: "search_objects", action }, (connection) =>
        read((sql, binds) => OracleConnector.fetchRows(connection, sql, binds))
      );
    } catch (error) {
      if (target === null) return null;
      throw new Error(`Failed to get ${target}: ${(error as Error).message}`);
    }
  }

  async getSchemas(): Promise<string[]> {
    return this.readCatalog("getSchemas", "schemas", async (query) => {
      // Every Oracle user is a schema; the ~35 Oracle-maintained accounts
      // (SYS, SYSTEM, XDB, ...) are noise for schema exploration, so list only
      // application users plus the session's own schema.
      const rows = await query<{ USERNAME: string }>(
        `SELECT username
         FROM all_users
         WHERE oracle_maintained = 'N' OR username = :current_schema
         ORDER BY username`,
        { current_schema: this.schemaOrDefault() }
      );
      return rows.map((row) => row.USERNAME);
    });
  }

  async getDefaultSchema(): Promise<string | null> {
    return this.defaultSchema || null;
  }

  private listRelations(kind: "tables" | "views" | "both", schema?: string) {
    const action = { tables: "getTables", views: "getViews", both: "getTablesAndViews" } as const;
    const sql = kind === "tables" ? TABLES_SQL : kind === "views" ? VIEWS_SQL : `${TABLES_SQL} UNION ALL ${VIEWS_SQL}`;
    return this.readCatalog(action[kind], kind, (query) =>
      query<RelationRow>(`${sql} ORDER BY table_name`, { schema: this.schemaOrDefault(schema) })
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
    const relations = table ? `SELECT table_name, num_rows ${TABLES_FROM}` : VIEWS_SQL;
    return this.readCatalog("getRelationSummaries", `${type} summaries`, async (query) => {
      const rows = await query<{
        TABLE_NAME: string;
        COLUMN_COUNT: number;
        NUM_ROWS?: number | null;
        COMMENTS: string | null;
      }>(
        `SELECT t.table_name, ${table ? "t.num_rows," : ""} c.comments,
                (SELECT COUNT(*) FROM all_tab_columns col
                 WHERE col.owner = :schema AND col.table_name = t.table_name) AS column_count
         FROM (${relations}) t
         LEFT JOIN all_tab_comments c ON c.owner = :schema AND c.table_name = t.table_name
         ORDER BY t.table_name`,
        { schema: this.schemaOrDefault(schema) }
      );
      return rows.map((row) => ({
        name: row.TABLE_NAME,
        column_count: Number(row.COLUMN_COUNT),
        ...(table ? { row_count: row.NUM_ROWS == null ? null : Number(row.NUM_ROWS) } : {}),
        ...(row.COMMENTS ? { comment: row.COMMENTS } : {}),
      }));
    });
  }

  async getTablesAndViews(schema?: string) {
    try {
      return groupRelations(await this.listRelations("both", schema));
    } catch {
      // Keep table columns available if access to the view catalog is restricted.
      return { tables: await this.getTables(schema), views: [] };
    }
  }

  async getColumns(schema: string, relations: readonly string[]) {
    return this.readColumns("getColumns", schema, relations);
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    return (await this.readColumns("getTableSchema", schema, [tableName])).get(tableName) ?? [];
  }

  private async readColumns(action: "getColumns" | "getTableSchema", schema: string | undefined, relations: readonly string[]) {
    if (!relations.length) return new Map<string, TableColumn[]>();
    const one = relations.length === 1;
    const target = one ? `schema for table ${relations[0]}` : "table schemas";
    return this.readCatalog(action, target, async (query) => {
      // One relation keeps the equality on the indexed column.
      const { slots, binds } = one
        ? { slots: "", binds: this.tableBinds(relations[0], schema) }
        : this.relationBinds(schema, relations);
      const rows = await query<{
        table_name: string;
        COLUMN_NAME: string;
        DATA_TYPE: string;
        DATA_LENGTH: number | null;
        CHAR_LENGTH: number | null;
        DATA_PRECISION: number | null;
        DATA_SCALE: number | null;
        NULLABLE: string;
        DATA_DEFAULT: string | null;
        DESCRIPTION: string | null;
      }>(
        `SELECT c.table_name AS "table_name",
                c.column_name,
                c.data_type,
                c.data_length,
                c.char_length,
                c.data_precision,
                c.data_scale,
                c.nullable,
                c.data_default,
                cc.comments AS description
         FROM all_tab_columns c
         LEFT JOIN all_col_comments cc
           ON cc.owner = c.owner
          AND cc.table_name = c.table_name
          AND cc.column_name = c.column_name
         WHERE c.owner = :schema
           AND c.table_name ${one ? "= :table_name" : `IN (${slots})`}
         ORDER BY c.table_name, c.column_id`,
        binds
      );

      const columns = groupByTable(rows, (row): TableColumn => ({
        column_name: row.COLUMN_NAME,
        data_type: OracleConnector.formatDataType(row),
        is_nullable: row.NULLABLE === "Y" ? "YES" : "NO",
        // DATA_DEFAULT is a LONG that keeps the DDL's trailing whitespace.
        column_default: row.DATA_DEFAULT?.trim() || null,
        description: row.DESCRIPTION || null,
      }));
      // A caller can spell an unquoted identifier in lower case.
      return new Map(relations.flatMap((relation) => {
        const found = columns.get(OracleConnector.foldIdentifier(relation));
        return found ? [[relation, found] as const] : [];
      }));
    });
  }

  /**
   * Render a column's type the way it appears in DDL: `VARCHAR2(100)`,
   * `NUMBER(10,2)`, `NUMBER`, `TIMESTAMP(6)`. Oracle's catalog splits these
   * across several columns.
   */
  private static formatDataType(row: {
    DATA_TYPE: string;
    DATA_LENGTH: number | null;
    CHAR_LENGTH: number | null;
    DATA_PRECISION: number | null;
    DATA_SCALE: number | null;
  }): string {
    const type = row.DATA_TYPE;
    if (/^(?:N?VARCHAR2|N?CHAR|RAW)$/.test(type)) {
      const length = type === "RAW" ? row.DATA_LENGTH : row.CHAR_LENGTH;
      return length ? `${type}(${length})` : type;
    }
    if (type === "NUMBER") {
      if (row.DATA_PRECISION === null) {
        // NUMBER(*, s) (INTEGER is NUMBER(*, 0)) has no precision but a scale.
        return row.DATA_SCALE === null ? type : `NUMBER(*,${row.DATA_SCALE})`;
      }
      return row.DATA_SCALE ? `NUMBER(${row.DATA_PRECISION},${row.DATA_SCALE})` : `NUMBER(${row.DATA_PRECISION})`;
    }
    if (type === "FLOAT" && row.DATA_PRECISION !== null) {
      return `FLOAT(${row.DATA_PRECISION})`;
    }
    // TIMESTAMP(6), TIMESTAMP(6) WITH TIME ZONE, INTERVAL DAY(2) TO SECOND(6)
    // already carry their precision in DATA_TYPE.
    return type;
  }

  async getColumnNames(schema: string, tables: readonly string[]) {
    return this.memberNames(schema, tables, "column");
  }

  async getIndexNames(schema: string, tables: readonly string[]) {
    return this.memberNames(schema, tables, "index");
  }

  private async memberNames(schema: string, tables: readonly string[], kind: "column" | "index") {
    if (!tables.length) return new Map<string, string[]>();
    const action = kind === "column" ? "getColumnNames" : "getIndexNames";
    return this.readCatalog(action, `${kind} names`, async (query) => {
      const { slots, binds } = this.relationBinds(schema, tables);
      const sql = kind === "column" ?
        `SELECT table_name AS "table_name", column_name AS "name"
         FROM all_tab_columns
         WHERE owner = :schema AND table_name IN (${slots})
         ORDER BY table_name, column_id` :
        `SELECT i.table_name AS "table_name", i.index_name AS "name"
         FROM all_indexes i
         WHERE i.table_owner = :schema AND i.table_name IN (${slots})
           AND EXISTS (SELECT 1 FROM all_ind_columns ic
                       WHERE ic.index_owner = i.owner AND ic.index_name = i.index_name)
         ORDER BY i.table_name, i.index_name`;
      const rows = await query<{ table_name: string; name: string }>(sql, binds);
      const names = groupMemberNames(rows);
      // A caller can spell an unquoted identifier in lower case.
      return new Map(tables.map(table => [table, names.get(OracleConnector.foldIdentifier(table)) ?? []]));
    });
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    return this.readCatalog("getTableIndexes", `indexes for table ${tableName}`, (query) =>
      this.readIndexes(query, this.tableBinds(tableName, schema))
    );
  }

  private async readIndexes(query: CatalogQuery, binds: oracledb.BindParameters): Promise<TableIndex[]> {
    const rows = await query<{
      INDEX_NAME: string;
      UNIQUENESS: string;
      IS_PRIMARY: number;
      COLUMN_NAME: string;
      COLUMN_EXPRESSION: string | null;
    }>(
      `SELECT i.index_name,
              i.uniqueness,
              CASE WHEN pk.constraint_name IS NOT NULL THEN 1 ELSE 0 END AS is_primary,
              ic.column_name,
              ie.column_expression
       FROM all_indexes i
       JOIN all_ind_columns ic
         ON ic.index_owner = i.owner
        AND ic.index_name = i.index_name
       LEFT JOIN all_tab_cols tc
         ON tc.owner = ic.table_owner
        AND tc.table_name = ic.table_name
        AND tc.column_name = ic.column_name
       LEFT JOIN all_ind_expressions ie
         ON ie.index_owner = ic.index_owner
        AND ie.index_name = ic.index_name
        AND ie.column_position = ic.column_position
        AND tc.user_generated = 'NO'
       LEFT JOIN all_constraints pk
         ON pk.owner = i.table_owner
        AND pk.table_name = i.table_name
        AND pk.constraint_type = 'P'
        AND pk.index_owner = i.owner
        AND pk.index_name = i.index_name
       WHERE i.table_owner = :schema
         AND i.table_name = :table_name
       ORDER BY i.index_name, ic.column_position`,
      binds
    );

    return groupIndexColumns(rows, (row) => ({
      indexName: row.INDEX_NAME,
      columnName: OracleConnector.indexKeyName(row.COLUMN_NAME, row.COLUMN_EXPRESSION),
      isUnique: row.UNIQUENESS === "UNIQUE",
      isPrimary: Number(row.IS_PRIMARY) === 1,
    }));
  }

  /**
   * The name to report for one key of an index. Oracle stores a
   * function-based key, and a DESC key, on a hidden virtual column, so
   * ALL_IND_COLUMNS names it SYS_NC00005$ and the key itself is in
   * ALL_IND_EXPRESSIONS. A DESC key on a plain column reads back as the
   * quoted column ("NAME"); report that as the column name. An index on a
   * user-defined virtual column has an expression row too, so the query
   * only takes the expression when the key column is one Oracle generated.
   */
  private static indexKeyName(columnName: string, expression: string | null): string {
    const text = expression?.trim();
    if (!text) {
      return columnName;
    }
    return /^"([^"]+)"$/.exec(text)?.[1] ?? text;
  }

  async getTableMetadata(tableName: string, schema: string, includeIndexes: boolean) {
    return this.readCatalog("getTableMetadata", `metadata for table ${tableName}`, async (query) => {
      const binds = this.tableBinds(tableName, schema);
      const rows = await query<{ NUM_ROWS: number | null; COMMENTS: string | null }>(
        `SELECT t.num_rows, c.comments
         FROM all_tables t
         LEFT JOIN all_tab_comments c ON c.owner = t.owner AND c.table_name = t.table_name
         WHERE t.owner = :schema AND t.table_name = :table_name`,
        binds
      ).catch(() => null);
      if (!rows) return null;
      const [row] = rows;
      return {
        rowCount: row?.NUM_ROWS == null ? null : Number(row.NUM_ROWS),
        comment: row?.COMMENTS || null,
        indexes: includeIndexes ? await this.readIndexes(query, binds) : [],
      };
    });
  }

  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    return this.readCatalog("getTableComment", null, async (query) => {
      const rows = await query<{ COMMENTS: string | null }>(
        `SELECT comments FROM all_tab_comments WHERE owner = :schema AND table_name = :table_name`,
        this.tableBinds(tableName, schema)
      );
      return rows[0]?.COMMENTS || null;
    });
  }

  async getTableRowCount(tableName: string, schema?: string): Promise<number | null> {
    return this.readCatalog("getTableRowCount", null, async (query) => {
      // Optimizer statistics; NULL until the table has been analyzed, which
      // search_objects reports as an unknown count rather than a stale one.
      const rows = await query<{ NUM_ROWS: number | null }>(
        `SELECT num_rows FROM all_tables WHERE owner = :schema AND table_name = :table_name`,
        this.tableBinds(tableName, schema)
      );
      const numRows = rows[0]?.NUM_ROWS;
      return numRows === null || numRows === undefined ? null : Number(numRows);
    });
  }

  async getHealthCheck(): Promise<HealthCheckResult> {
    if (!this.pool) {
      throw new Error("Not connected to Oracle database");
    }

    const notes: string[] = [];
    const result: HealthCheckResult = {};
    const tag: SessionTag = { module: "health_check", action: "getHealthCheck" };

    // V$SESSION / V$PARAMETER / V$SYSSTAT are readable only with
    // SELECT_CATALOG_ROLE (or SELECT ANY DICTIONARY); without it Oracle
    // reports ORA-00942 as if the view did not exist. Degrade per section
    // instead of failing the whole health check.
    try {
      const [sessions, params] = await this.withConnection(tag, (connection) =>
        Promise.all([
          OracleConnector.fetchRows<Record<string, unknown>>(
            connection,
            // STATUS is ACTIVE (running a call), INACTIVE (idle), or one of
            // the transitional states KILLED / SNIPED / CACHED, which count
            // toward the total but are neither active nor idle. TADDR is
            // non-null while the session has an open transaction;
            // LAST_CALL_ET is seconds since the current call began (ACTIVE)
            // or since the last call ended (otherwise).
            `SELECT
               COUNT(*) AS "total",
               SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END) AS "active",
               SUM(CASE WHEN status = 'INACTIVE' THEN 1 ELSE 0 END) AS "idle",
               SUM(CASE WHEN status = 'INACTIVE' AND taddr IS NOT NULL THEN 1 ELSE 0 END) AS "idle_in_transaction",
               MAX(CASE WHEN status = 'INACTIVE' AND taddr IS NOT NULL THEN last_call_et END) AS "longest_idle_in_transaction_seconds",
               MAX(CASE WHEN status = 'ACTIVE' THEN last_call_et END) AS "longest_active_query_seconds"
             FROM v$session
             WHERE type = 'USER'
               AND sid <> SYS_CONTEXT('USERENV', 'SID')`
          ),
          OracleConnector.fetchRows<{ VALUE: string }>(
            connection,
            `SELECT value FROM v$parameter WHERE name = 'sessions'`
          ),
        ])
      );
      const maxConnections = Number(params[0]?.VALUE);
      result.connections = connectionMetrics(sessions[0], maxConnections > 0 ? maxConnections : null);
    } catch {
      notes.push(
        "Connection pool metrics unavailable: connecting user lacks SELECT on V$SESSION / V$PARAMETER (grant SELECT_CATALOG_ROLE or SELECT ANY DICTIONARY)."
      );
    }

    try {
      const stats = await this.query<{ NAME: string; VALUE: number }>(
        tag,
        `SELECT name, value FROM v$sysstat
         WHERE name IN ('db block gets', 'consistent gets', 'physical reads')`
      );
      const byName = Object.fromEntries(stats.map((row) => [row.NAME, Number(row.VALUE)]));
      // Logical reads = current-mode gets + consistent-mode gets; physical
      // reads are the subset that had to go to disk.
      const logicalReads = (byName["db block gets"] ?? 0) + (byName["consistent gets"] ?? 0);
      const physicalReads = byName["physical reads"] ?? 0;

      result.buffer_cache = cacheFromReads(logicalReads, physicalReads);
    } catch {
      notes.push(
        "Buffer cache metrics unavailable: connecting user lacks SELECT on V$SYSSTAT (grant SELECT_CATALOG_ROLE or SELECT ANY DICTIONARY)."
      );
    }

    if (notes.length) result.notes = notes;
    return result;
  }

  async getStoredProcedures(schema?: string, routineType?: "procedure" | "function"): Promise<string[]> {
    return this.readCatalog("getStoredProcedures", "stored procedures", async (query) => {
      const typeFilter =
        routineType === "function"
          ? "object_type = 'FUNCTION'"
          : routineType === "procedure"
            ? "object_type = 'PROCEDURE'"
            : "object_type IN ('PROCEDURE', 'FUNCTION')";
      const rows = await query<{ OBJECT_NAME: string }>(
        `SELECT object_name FROM all_objects WHERE owner = :schema AND ${typeFilter} ORDER BY object_name`,
        { schema: this.schemaOrDefault(schema) }
      );
      return rows.map((row) => row.OBJECT_NAME);
    });
  }

  async getRoutineSummaries(schema: string, type: RoutineSummary["type"]): Promise<RoutineSummary[]> {
    return this.readCatalog("getRoutineSummaries", "routine summaries", async (query) => {
      const rows = await query<{ OBJECT_NAME: string; DATA_TYPE: string | null }>(
        `SELECT o.object_name, a.data_type
         FROM all_objects o
         LEFT JOIN all_arguments a ON o.object_type = 'FUNCTION'
           AND a.owner = o.owner AND a.object_name = o.object_name
           AND a.package_name IS NULL AND a.data_level = 0
           AND a.position = 0 AND a.argument_name IS NULL
         WHERE o.owner = :schema AND o.object_type = :object_type
         ORDER BY o.object_name`,
        { schema: this.schemaOrDefault(schema), object_type: type.toUpperCase() }
      );
      return rows.map((row) => ({
        name: row.OBJECT_NAME,
        type,
        language: "plsql",
        return_type: row.DATA_TYPE ?? undefined,
      }));
    });
  }

  async getStoredProcedureDetail(procedureName: string, schema?: string): Promise<StoredProcedure> {
    return this.readCatalog("getStoredProcedureDetail", "stored procedure details", async (query) => {
      const binds = {
        schema: this.schemaOrDefault(schema),
        name: OracleConnector.foldIdentifier(procedureName),
      };
      const objects = await query<{ OBJECT_TYPE: string }>(
        `SELECT object_type
         FROM all_objects
         WHERE owner = :schema AND object_name = :name
           AND object_type IN ('PROCEDURE', 'FUNCTION')`,
        binds
      );
      if (objects.length === 0) {
        throw new Error(`Stored procedure '${procedureName}' not found in schema '${binds.schema}'`);
      }
      const objectType = objects[0].OBJECT_TYPE;
      const isFunction = objectType === "FUNCTION";

      const [args, source] = await Promise.all([
        // Standalone routines only (package_name IS NULL). Position 0 with
        // no argument name is a function's return value.
        query<{
          ARGUMENT_NAME: string | null;
          POSITION: number;
          IN_OUT: string;
          DATA_TYPE: string | null;
        }>(
          `SELECT argument_name, position, in_out, data_type
           FROM all_arguments
           WHERE owner = :schema AND object_name = :name
             AND package_name IS NULL AND data_level = 0
           ORDER BY position`,
          binds
        ),
        query<{ TEXT: string }>(
          `SELECT text FROM all_source
           WHERE owner = :schema AND name = :name AND type = :object_type
           ORDER BY line`,
          { ...binds, object_type: objectType }
        ),
      ]);

      const returnType = args.find((arg) => arg.POSITION === 0 && arg.ARGUMENT_NAME === null)?.DATA_TYPE;
      const parameterList = args
        .filter((arg) => arg.ARGUMENT_NAME !== null)
        .map((arg) => `${arg.ARGUMENT_NAME} ${arg.IN_OUT} ${arg.DATA_TYPE ?? ""}`.trim())
        .join(", ");

      return {
        procedure_name: binds.name,
        procedure_type: isFunction ? "function" : "procedure",
        language: "plsql",
        parameter_list: parameterList,
        return_type: isFunction ? returnType ?? undefined : undefined,
        definition: source.length > 0 ? source.map((row) => row.TEXT).join("") : undefined,
      };
    });
  }

  /**
   * Bind values for one statement, keyed by placeholder name. DBHub's
   * placeholders are `:1`, `:2`, ... and each names parameters[N-1]; binding
   * by name (rather than handing the driver a positional array) lets a
   * placeholder repeat (`:1 ... :1`) or appear out of order, and lets a batch
   * hand each statement only the binds it uses, since the driver rejects a
   * bind object naming a placeholder the statement lacks (NJS-097).
   */
  static bindsFor(statement: string, parameters: unknown[]): Record<string, oracledb.BindParameter> {
    const binds: Record<string, oracledb.BindParameter> = {};
    const blanked = blankCommentsAndStrings(statement, "oracle");
    for (const match of blanked.matchAll(/(?<!:):(\d+)\b/g)) {
      const index = parseInt(match[1], 10);
      if (index >= 1 && index <= parameters.length) {
        binds[match[1]] = parameters[index - 1] as oracledb.BindParameter;
      }
    }
    return binds;
  }

  /**
   * Wrap a driver error with context while keeping the properties the
   * connection-error classifier reads (`code`, `errorNum`), which a plain
   * `new Error(message)` would drop.
   */
  private static wrapError(prefix: string, error: unknown): Error {
    const wrapped = new Error(`${prefix}: ${(error as Error).message}`, { cause: error });
    for (const key of ["code", "errorNum", "offset"] as const) {
      const value = (error as Record<string, unknown> | null)?.[key];
      if (value !== undefined) {
        (wrapped as unknown as Record<string, unknown>)[key] = value;
      }
    }
    return wrapped;
  }

  async executeSQL(sqlQuery: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    const afterNoise = sqlQuery.replace(LEADING_SQL_NOISE, "");
    if (/^explain\b/i.test(afterNoise)) {
      return this.explainQuery(
        afterNoise.slice("explain".length),
        options.readonly,
        parameters,
        options.toolName
      );
    }

    const statements = splitSQLStatements(sqlQuery, "oracle");

    const connection = await this.acquire({
      module: "execute_sql",
      action: actionFor(options.toolName, "executeSQL"),
    });
    try {
      // Engine-level read-only enforcement: a READ ONLY transaction makes the
      // server itself reject DML (ORA-01456). DDL is not covered by it (DDL
      // implicitly commits and so ends the transaction), which is why the
      // keyword classifier in front of this connector stays the first line of
      // defense; this is the backstop behind it.
      if (options.readonly) {
        await connection.execute("SET TRANSACTION READ ONLY");
      }

      const resultSets: SQLResultSet[] = [];
      for (const statement of statements) {
        // Oracle runs one statement per round trip, so the cap is applied per statement.
        // Fetch one extra row to detect truncation. When the statement cannot
        // be wrapped, apply the same cap in the driver.
        const fetchCap = options.maxRows && options.maxRows + 1;
        const processedSQL = limitOracleRows(statement, fetchCap);
        const result = await connection.execute<Record<string, unknown>>(
          processedSQL,
          OracleConnector.bindsFor(statement, parameters ?? []),
          {
            outFormat: oracledb.OUT_FORMAT_OBJECT,
            fetchTypeHandler: OracleConnector.fetchTypeHandler,
            ...(fetchCap && processedSQL === statement ? { maxRows: fetchCap } : {}),
          }
        );

        const rows = result.rows ?? [];
        const resultSet: SQLResultSet = {
          sql: statement,
          rows,
          rowCount: result.rows ? rows.length : result.rowsAffected ?? 0,
        };
        flagTruncation(resultSet, options.maxRows, true);
        resultSets.push(resultSet);
      }

      if (options.readonly) {
        await connection.rollback();
      } else {
        await connection.commit();
      }
      return { resultSets };
    } catch (error) {
      // Best-effort rollback so a failed ROLLBACK cannot mask the original error.
      await closeQuietly(() => connection.rollback());
      throw OracleConnector.wrapError("Failed to execute query", error);
    } finally {
      await connection.close();
    }
  }

  /**
   * Run `EXPLAIN PLAN FOR <statement>` and return the formatted plan.
   *
   * EXPLAIN PLAN parses and optimizes the statement without executing it. It
   * stores the plan in PLAN_TABLE (a session-private global temporary table),
   * which is why this path runs outside the READ ONLY transaction used by
   * executeSQL and cleans up its rows afterwards.
   *
   * Accepts the Postgres-style `EXPLAIN <stmt>` the explain_sql tool emits as
   * well as Oracle's own `EXPLAIN PLAN [SET STATEMENT_ID = '...'] FOR <stmt>`.
   */
  private async explainQuery(
    afterExplain: string,
    readonly?: boolean,
    parameters?: any[],
    toolName?: string
  ): Promise<SQLResult> {
    const innerQuery = afterExplain
      .replace(/^\s*plan\b(?:\s+set\s+statement_id\s*=\s*'[^']*')?\s+for\b/i, "")
      .replace(/;\s*$/, "")
      .trim();

    if (!stripCommentsAndStrings(innerQuery, "oracle").trim()) {
      throw new Error("EXPLAIN requires a statement to analyze");
    }
    // EXPLAIN is routed here before the read-only transaction is opened. The
    // explained statement is never executed, but in read-only mode it must
    // still be a read statement so this path cannot become a side channel for
    // parsing DML/DDL under a read-only tool.
    if (readonly && classifyByKeywords(innerQuery, "oracle") !== "read") {
      throw new Error("Read-only mode: EXPLAIN is only allowed for read statements");
    }

    // STATEMENT_ID is VARCHAR2(30); this is well within it.
    const statementId = `dbhub_${Math.random().toString(36).slice(2, 14)}`;
    const tag: SessionTag = { module: "explain_sql", action: actionFor(toolName, "explainQuery") };
    return this.withConnection(tag, async (connection) => {
      try {
        await connection.execute(
          `EXPLAIN PLAN SET STATEMENT_ID = '${statementId}' FOR ${innerQuery}`,
          OracleConnector.bindsFor(innerQuery, parameters ?? [])
        );
        const lines = await OracleConnector.fetchRows<{ PLAN_TABLE_OUTPUT: string }>(
          connection,
          "SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', :id, 'TYPICAL'))",
          { id: statementId }
        );
        const plan = lines.map((row) => row.PLAN_TABLE_OUTPUT).join("\n");
        return {
          resultSets: [
            {
              rows: lines.length > 0 ? [{ plan }] : [],
              rowCount: lines.length > 0 ? 1 : 0,
            },
          ],
        };
      } catch (error) {
        throw OracleConnector.wrapError("Failed to explain query", error);
      } finally {
        // PLAN_TABLE preserves rows for the session, and the session goes back
        // to the pool: drop this plan so it cannot pile up or leak to a later
        // caller. Best effort.
        await closeQuietly(async () => {
          await connection.execute("DELETE FROM plan_table WHERE statement_id = :id", { id: statementId });
          await connection.commit();
        });
      }
    });
  }
}
