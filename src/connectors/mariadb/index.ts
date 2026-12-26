import * as mariadb from "mariadb";
import {
  Connector,
  SqlConnectorType,
  ConnectorRegistry,
  DSNParser,
  SQLResult,
  ExecuteOptions,
  ConnectorConfig,
} from "../interface.js";
import { castMySQLJson, MySQLFamilyConnector } from "../mysql-family-connector.js";
import type { MySQLFamilyQuery } from "../mysql-family-introspection.js";
import { readMySQLFamilySslMode, type MySQLFamilySslMode } from "../mysql-family-ssl.js";
import { SafeURL } from "../../utils/safe-url.js";
import { obfuscateDSNPassword } from "../../utils/dsn-obfuscate.js";
import { requireDatabaseInDSN, MissingDatabaseError } from "../../utils/dsn-database.js";
import {
  withReadOnlyTransaction,
  mustDiscardConnection,
  MARIADB_READ_ONLY_BACKSTOP,
} from "../../utils/readonly-transaction.js";
import {
  clientQueryTimeoutMs,
  isClientSideTimeout,
  withClientQueryDeadline,
} from "../../utils/query-timeout.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { getApplicationName } from "../../utils/app-identity.js";

// MariaDB's dateStrings would also disable timezone handling for DATETIME
// and TIMESTAMP. Only DATE should bypass conversion to a host-local midnight.
const castColumn: mariadb.TypeCastFunction = (field, next) =>
  field.type === "DATE" ? field.string() : castMySQLJson(field, next);

/**
 * mariadb driver `ssl` option for an sslmode. With certificate verification
 * on, the driver also checks the host name unless `checkServerIdentity` is
 * set — so verify-ca supplies a no-op one, and verify-full leaves it unset.
 * The driver's typings only declare the secure-context half of the TLS
 * options, hence the cast; it reads `checkServerIdentity` off this object.
 * A fresh object per call: the driver writes defaults back onto it.
 */
function mariadbSslOptions(mode: MySQLFamilySslMode): mariadb.ConnectionConfig["ssl"] {
  switch (mode) {
    case "disable":
      return undefined;
    case "require":
      return { rejectUnauthorized: false };
    case "verify-ca":
      return {
        rejectUnauthorized: true,
        checkServerIdentity: () => undefined,
      } as mariadb.ConnectionConfig["ssl"];
    case "verify-full":
      return { rejectUnauthorized: true };
  }
}

/**
 * The statement that sets a session's server-side limit to `seconds`. The
 * value goes into SQL as written, so anything but a positive number is
 * refused here, whatever the config loader already checked.
 */
function maxStatementTimeSql(seconds: number): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`query_timeout must be a positive number of seconds, got ${String(seconds)}`);
  }
  return `SET max_statement_time=${seconds}`;
}

/** The driver's error numbers for a connection that went away, and their codes. */
const CONNECTION_LOST_CODES: Readonly<Record<string, string>> = {
  "45009": "ER_SOCKET_UNEXPECTED_CLOSE",
  "45012": "ER_CONNECTION_TIMEOUT",
};

const INIT_SQL_FAILURE = /^(?:\(conn:[^)]*\) )?Error executing initial sql command: (\(conn:-?\d+, no: (\d+),[\s\S]*)$/;

/**
 * The driver reports a failed `initSql` as ER_INITIAL_SQL_ERROR and keeps
 * only the text of what went wrong, which starts with that error's number.
 * When it was the connection going away, put it back as the `cause`: the
 * failure is then an unreachable server, like the same loss a moment earlier
 * or later, and not a statement the server refused.
 */
export function withSessionSetupCause(error: unknown): unknown {
  if (
    !(error instanceof Error) ||
    (error as { code?: unknown }).code !== "ER_INITIAL_SQL_ERROR" ||
    error.cause !== undefined
  ) {
    return error;
  }
  const failure = INIT_SQL_FAILURE.exec(error.message);
  const code = failure ? CONNECTION_LOST_CODES[failure[2]] : undefined;
  if (failure && code) {
    error.cause = Object.assign(new Error(failure[1]), { code });
  }
  return error;
}

/**
 * MariaDB DSN Parser
 * Handles DSN strings like: mariadb://user:password@localhost:3306/dbname?sslmode=require
 * Supported SSL modes (anything else is rejected):
 * - sslmode=disable: No SSL connection
 * - sslmode=require: SSL connection without certificate verification
 * - sslmode=verify-ca: SSL connection, certificate chain verified
 * - sslmode=verify-full: verify-ca plus the certificate must match the host name
 */
class MariadbDSNParser implements DSNParser {
  async parse(dsn: string, config?: ConnectorConfig): Promise<mariadb.ConnectionConfig> {
    const connectionTimeoutSeconds = config?.connectionTimeoutSeconds;
    const queryTimeoutSeconds = config?.queryTimeoutSeconds;
    // Basic validation
    if (!this.isValidDSN(dsn)) {
      const obfuscatedDSN = obfuscateDSNPassword(dsn);
      const expectedFormat = this.getSampleDSN();
      throw new Error(
        `Invalid MariaDB DSN format.\nProvided: ${obfuscatedDSN}\nExpected: ${expectedFormat}`
      );
    }

    try {
      // Use the SafeURL helper instead of the built-in URL
      // This will handle special characters in passwords, etc.
      const url = new SafeURL(dsn);

      const database = url.database;
      requireDatabaseInDSN(database, dsn, "MariaDB");

      const connectionConfig: mariadb.ConnectionConfig = {
        host: url.hostname,
        port: url.port ? parseInt(url.port) : 3306,
        database,
        user: url.username,
        password: url.password,
        multipleStatements: true, // Enable native multi-statement support
        ...(connectionTimeoutSeconds !== undefined && {
          connectTimeout: connectionTimeoutSeconds * 1000
        }),
        // Server-side limit: the session variable max_statement_time, set on
        // each new connection. Through `initSql`, which the driver waits for
        // before it reports the connection open, so a connection that fails
        // there fails its connect. The driver's own `queryTimeout` option
        // sends the same statement and does not wait: when that connection
        // closes before the answer, the driver rejects a promise nothing
        // holds, and Node ends the process.
        ...(queryTimeoutSeconds !== undefined && {
          initSql: maxStatementTimeSql(queryTimeoutSeconds)
        }),
        // Controls how the driver interprets DATETIME values ("Z", "local", or "±HH:MM").
        ...(config?.timezone !== undefined && {
          timezone: config.timezone
        }),
        // Connection character set (e.g. "utf8mb4") / collation (e.g.
        // "utf8mb4_general_ci"). The mariadb driver exposes both as distinct
        // options, but a configured collation is authoritative (it implies its
        // character set) and the driver ignores `collation` when `charset` is also
        // passed. So forward the collation when present, otherwise the charset
        // (which uses that character set's default collation).
        ...(config?.collation !== undefined
          ? { collation: config.collation }
          : config?.charset !== undefined
            ? { charset: config.charset }
            : {}),
      };

      // Read from the raw DSN: a present-but-empty sslmode must be rejected,
      // and SafeURL would have dropped it (see readMySQLFamilySslMode)
      const sslmode = readMySQLFamilySslMode(dsn);
      if (sslmode !== undefined) {
        connectionConfig.ssl = mariadbSslOptions(sslmode);
      }

      // Auto-detect AWS IAM authentication tokens and ensure SSL is enabled
      // AWS RDS IAM tokens are ~800+ character strings containing "X-Amz-Credential"
      // MariaDB connector includes mysql_clear_password in default permitted plugins,
      // but AWS IAM authentication requires SSL
      if (url.password && url.password.includes("X-Amz-Credential")) {
        // AWS IAM authentication requires SSL, enable if not already configured
        if (connectionConfig.ssl === undefined) {
          connectionConfig.ssl = { rejectUnauthorized: false };
        }
      }

      return connectionConfig;
    } catch (error) {
      // Surface the actionable missing-database message as-is
      if (error instanceof MissingDatabaseError) {
        throw error;
      }
      throw new Error(
        `Failed to parse MariaDB DSN: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  getSampleDSN(): string {
    return "mariadb://root:password@localhost:3306/db?sslmode=require";
  }

  isValidDSN(dsn: string): boolean {
    try {
      return dsn.startsWith('mariadb://');
    } catch (error) {
      return false;
    }
  }
}

/**
 * Open one connection with the pool's settings and close it. Rejects with the
 * driver's own error, after one attempt.
 *
 * Nothing is run on it. createConnection() resolves once the server has
 * accepted the login and the session is set up, all inside `connectTimeout`;
 * the driver drops that timer when it resolves, so a query here would wait
 * with no limit on a server that stopped answering. end() sends the quit and
 * does not wait for a reply.
 */
async function probeConnection(connectionConfig: mariadb.ConnectionConfig): Promise<void> {
  const connection = await mariadb.createConnection(connectionConfig);
  await closeQuietly(() => connection.end());
}

/** The driver's `connectTimeout` when none is configured. */
const MARIADB_DEFAULT_CONNECT_TIMEOUT_MS = 1000;

/**
 * Run `SELECT 1` on a connection of the pool, and give the server `timeoutMs`
 * to answer: what it was given to accept the login.
 *
 * The driver has no client-side timer once a connection is open, so without
 * this a server that accepts the login and then stops answering would hold
 * connect() for good, and with it every call waiting on the same connect.
 *
 * The query runs on a connection taken from the pool, not through
 * pool.query(), so one that timed out can be discarded here. Left in the
 * pool it would keep pool.end() waiting ten seconds for it.
 */
async function checkFirstConnection(pool: mariadb.Pool, timeoutMs: number): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await withClientQueryDeadline(connection.query("SELECT 1"), timeoutMs);
  } catch (error) {
    if (!isClientSideTimeout(error)) {
      await closeQuietly(() => connection.release());
      throw error;
    }
    connection.destroy();
    // ETIMEDOUT: the source is there and is not answering, which a caller
    // reports as it does a connect that timed out.
    throw Object.assign(
      new Error(`Connected, but the server did not answer the first query within ${timeoutMs}ms`),
      { code: "ETIMEDOUT" }
    );
  }
  await closeQuietly(() => connection.release());
}

/**
 * MariaDB Connector Implementation
 */
export class MariaDBConnector extends MySQLFamilyConnector {
  id: SqlConnectorType = "mariadb";
  name = "MariaDB";
  dsnParser = new MariadbDSNParser();

  private pool: mariadb.Pool | null = null;
  // Client-side fallback deadline; the mariadb driver has no client-side
  // timer of its own (see query-timeout.ts).
  private clientQueryTimeoutMs?: number;

  clone(): Connector {
    return new MariaDBConnector();
  }

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    try {
      const connectionConfig = await this.dsnParser.parse(dsn, config);
      this.clientQueryTimeoutMs =
        config?.queryTimeoutSeconds !== undefined
          ? clientQueryTimeoutMs(config.queryTimeoutSeconds * 1000)
          : undefined;

      // Identifies DBHub in performance_schema.session_connect_attrs, on a
      // server that has performance_schema on (it is off by default).
      connectionConfig.connectAttributes = { program_name: getApplicationName() };

      // One connection, opened and closed, before there is a pool. A pool
      // that cannot connect keeps trying for its whole `acquireTimeout` (10 s)
      // and then rejects with its own "pool timeout": a wrong password was
      // ten login attempts, enough to lock an account, and a refused port
      // took ten seconds to report. A single connection fails at once, with
      // the error the server or the socket gave.
      await probeConnection(connectionConfig);

      this.pool = mariadb.createPool(connectionConfig);

      // The mariadb pool keeps `minimumIdle` connections open in the background
      // (defaults to connectionLimit) and emits an 'error' event on the pool when
      // one of those background reconnect attempts fails, e.g. while the server
      // is restarting. Without a listener Node treats it as unhandled and exits
      // the whole process. The pool retries with backoff on its own, so logging
      // is all that is needed here. The typings omit this event, but the runtime
      // Pool is an EventEmitter.
      //
      // The pool emits the same event while the query below waits for its
      // first connection, which can still fail if the server went away after
      // the probe above. That is not a background retry: the query fails,
      // this method closes the pool, and whoever asked for the connection
      // reports the failure. So the listener is installed from the start, to
      // keep the event handled, and logs only once the query has succeeded.
      let connected = false;
      (this.pool as unknown as NodeJS.EventEmitter).on("error", (err: Error) => {
        if (!connected) {
          return;
        }
        console.error(
          `MariaDB pool (source "${this.sourceId}"): background connection error, pool will retry:`,
          err.message
        );
      });

      // Wait for the pool's first connection, so a call finds it ready. No
      // server detection here: MySQL-compatible servers (TiDB, Apache Doris,
      // ...) are special-cased on the MySQL connector only, and are expected
      // to be reached through `mysql://`.
      await checkFirstConnection(
        this.pool,
        connectionConfig.connectTimeout ?? MARIADB_DEFAULT_CONNECT_TIMEOUT_MS
      );
      connected = true;
    } catch (err) {
      // Tear down the pool if it was created before the failure, otherwise it
      // strands sockets and keeps the event loop alive (see closeQuietly).
      if (this.pool) {
        const pool = this.pool;
        this.pool = null;
        await closeQuietly(() => pool.end());
      }
      throw withSessionSetupCause(err);
    }
  }

  async disconnect(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  /**
   * Row-array query adapter over the pool for the shared MySQL-family
   * introspection and health-check code. Throws when not connected, so the
   * shared functions never see a missing pool. The mariadb driver already
   * resolves to the rows themselves.
   */
  protected requireQuery(): MySQLFamilyQuery {
    if (!this.pool) {
      throw new Error("Not connected to database");
    }
    const pool = this.pool;
    return (sql, params) =>
      (params === undefined ? pool.query(sql) : pool.query(sql, params)) as Promise<any[]>;
  }

  async executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    if (!this.pool) {
      throw new Error("Not connected to database");
    }

    // Get a dedicated connection from the pool to ensure session consistency
    // This is critical for session-specific features like LAST_INSERT_ID()
    const conn = await this.pool.getConnection();
    let isConnectionDiscarded = false;
    try {
      // Engine-level read-only backstop (shared with MySQL); see
      // withReadOnlyTransaction for the semantics.
      return await withReadOnlyTransaction(
        conn,
        options.readonly,
        MARIADB_READ_ONLY_BACKSTOP,
        () =>
          this.executeStatements(sql, options, (processedSQL) => {
            // Use dedicated connection. Rows are fetched positionally
            // (rowsAsArray) with the column metadata alongside (metaAsArray:
            // `[rows, meta]`, per statement for a batch), which is what
            // executeStatements expects.
            // Pass parameters if provided
            // Bounded by the client-side fallback deadline, which trails the
            // server-side max_statement_time (see query-timeout.ts).
            const queryOptions = {
              sql: processedSQL,
              rowsAsArray: true,
              metaAsArray: true,
              typeCast: castColumn,
            };
            return withClientQueryDeadline(
              parameters && parameters.length > 0
                ? conn.query(queryOptions, parameters)
                : conn.query(queryOptions),
              this.clientQueryTimeoutMs
            ) as Promise<[any, any]>;
          })
      );
    } catch (error) {
      if (mustDiscardConnection(error)) {
        // After a client-side timeout the statement is still running on the
        // server and this connection is still waiting for its response; after
        // a failed rollback the connection may still hold the batch's
        // transaction. Either way it must not go back to the pool.
        // The driver's destroy() closes the socket and, because a command is
        // in flight, also issues `KILL <thread id>` over a fresh connection of
        // its own, which ends the statement on the server. That covers both
        // halves of the shared cleanup (discard + server-side cancel).
        isConnectionDiscarded = true;
        conn.destroy();
      }
      throw error;
    } finally {
      if (!isConnectionDiscarded) {
        conn.release();
      }
    }
  }
}

// Create and register the connector
const mariadbConnector = new MariaDBConnector();
ConnectorRegistry.register(mariadbConnector);
