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
import { DATABASES } from "../databases.js";
import { castMySQLColumn, MySQLFamilyConnector } from "../mysql-family-connector.js";
import type { MySQLFamilyQuery } from "../mysql-family-introspection.js";
import { parseMySQLFamilyDsn } from "../mysql-family-dsn.js";
import type { SslMode } from "../../utils/dsn-ssl.js";
import {
  withReadOnlyTransaction,
  mustDiscardConnection,
  MARIADB_READ_ONLY_BACKSTOP,
} from "../../utils/readonly-transaction.js";
import {
  queryTimeouts,
  isClientSideTimeout,
  withClientQueryDeadline,
} from "../../utils/query-timeout.js";
import { getConnectionWithin, probeTimeoutError } from "../../utils/connect-timeout.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { getApplicationName } from "../../utils/app-identity.js";

/**
 * mariadb driver `ssl` option for an sslmode. With certificate verification
 * on, the driver also checks the host name unless `checkServerIdentity` is
 * set — so verify-ca supplies a no-op one, and verify-full leaves it unset.
 * The driver's typings only declare the secure-context half of the TLS
 * options, hence the cast; it reads `checkServerIdentity` off this object.
 * A fresh object per call: the driver writes defaults back onto it.
 */
function mariadbSslOptions(mode: SslMode): mariadb.ConnectionConfig["ssl"] {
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
    throw new Error(`Failed to parse MariaDB DSN: query_timeout must be a positive number of seconds, got ${String(seconds)}`);
  }
  return `SET max_statement_time=${seconds}`;
}

class MariadbDSNParser implements DSNParser {
  async parse(dsn: string, config?: ConnectorConfig): Promise<mariadb.ConnectionConfig> {
    const { options, sslmode } = parseMySQLFamilyDsn(dsn, "mariadb", config);
    const connection: mariadb.ConnectionConfig = { ...options };
    if (sslmode) connection.ssl = mariadbSslOptions(sslmode);
    if (config?.queryTimeoutSeconds !== undefined) {
      // The driver awaits initSql. Its queryTimeout option can leave an
      // unhandled rejection if the connection closes during setup.
      connection.initSql = maxStatementTimeSql(config.queryTimeoutSeconds);
    }
    // MariaDB ignores collation when both options are set.
    if (config?.collation !== undefined) connection.collation = config.collation;
    else if (config?.charset !== undefined) connection.charset = config.charset;
    return connection;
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

// Bound the checkout and the first query separately. MariaDB otherwise
// retries acquisition for 10 s and has no client timer on an open connection.
async function checkFirstConnection(pool: mariadb.Pool, timeoutMs: number): Promise<void> {
  const connection = await getConnectionWithin(pool.getConnection(), timeoutMs, (ms) =>
    Object.assign(new Error(`Connected once, but the pool opened no connection within ${ms}ms`), { code: "ETIMEDOUT" })
  );
  try {
    await withClientQueryDeadline(connection.query("SELECT 1"), timeoutMs);
  } catch (error) {
    if (!isClientSideTimeout(error)) {
      await closeQuietly(() => connection.release());
      throw error;
    }
    connection.destroy();
    throw probeTimeoutError(timeoutMs);
  }
  await closeQuietly(() => connection.release());
}

/**
 * MariaDB Connector Implementation
 */
export class MariaDBConnector extends MySQLFamilyConnector {
  id = "mariadb" as const;
  name = DATABASES[this.id].name;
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
      this.clientQueryTimeoutMs = queryTimeouts(config?.queryTimeoutSeconds)?.clientMs;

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
      throw err;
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
        // The same deadline as on the query below.
        { query: (statement) => withClientQueryDeadline(conn.query(statement), this.clientQueryTimeoutMs) },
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
              typeCast: castMySQLColumn,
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
