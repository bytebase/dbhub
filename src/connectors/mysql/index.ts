import type net from "node:net";

import mysql from "mysql2/promise";
import mysqlCallbacks from "mysql2";

import { closeSocket, LoginDeadline } from "./login-deadline.js";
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
import { buildMySQLSessionStatement } from "../../utils/session-settings.js";
import {
  withReadOnlyTransaction,
  mustDiscardConnection,
  detectReadOnlyBackstop,
  noBackstopWarning,
  VERSION_COMMENT_QUERY,
  type ReadOnlyBackstop,
} from "../../utils/readonly-transaction.js";
import {
  CANCEL_QUERY_TIMEOUT_MS,
  clientQueryTimeoutMs,
  isClientSideTimeout,
  withClientQueryDeadline,
} from "../../utils/query-timeout.js";
import { closeQuietly } from "../../utils/resource-cleanup.js";
import { getApplicationName } from "../../utils/app-identity.js";

/**
 * mysql2 `ssl` option for an sslmode. mysql2 verifies the certificate chain by
 * default but checks the host name only with `verifyIdentity`. A fresh object
 * per call: the driver writes defaults back onto the one it is given.
 */
function mysqlSslOptions(mode: MySQLFamilySslMode): mysql.PoolOptions["ssl"] {
  switch (mode) {
    case "disable":
      return undefined;
    case "require":
      return { rejectUnauthorized: false };
    case "verify-ca":
      return { rejectUnauthorized: true };
    case "verify-full":
      return { rejectUnauthorized: true, verifyIdentity: true };
  }
}

/**
 * MySQL DSN Parser
 * Handles DSN strings like: mysql://user:password@localhost:3306/dbname?sslmode=require
 * Supported SSL modes (anything else is rejected):
 * - sslmode=disable: No SSL connection
 * - sslmode=require: SSL connection without certificate verification
 * - sslmode=verify-ca: SSL connection, certificate chain verified
 * - sslmode=verify-full: verify-ca plus the certificate must match the host name
 */
class MySQLDSNParser implements DSNParser {
  async parse(dsn: string, config?: ConnectorConfig): Promise<mysql.PoolOptions> {
    const connectionTimeoutSeconds = config?.connectionTimeoutSeconds;
    const poolMaxConnections = config?.poolMaxConnections;
    // Capture these before the local `config` (mysql.PoolOptions) shadows the param below
    const timezone = config?.timezone;
    const charset = config?.charset;
    const collation = config?.collation;
    // Basic validation
    if (!this.isValidDSN(dsn)) {
      const obfuscatedDSN = obfuscateDSNPassword(dsn);
      const expectedFormat = this.getSampleDSN();
      throw new Error(
        `Invalid MySQL DSN format.\nProvided: ${obfuscatedDSN}\nExpected: ${expectedFormat}`
      );
    }

    try {
      // Use the SafeURL helper instead of the built-in URL
      // This will handle special characters in passwords, etc.
      const url = new SafeURL(dsn);

      const database = url.database;
      requireDatabaseInDSN(database, dsn, "MySQL");

      const config: mysql.PoolOptions = {
        host: url.hostname,
        port: url.port ? parseInt(url.port) : 3306,
        database,
        user: url.username,
        password: url.password,
        multipleStatements: true, // Enable native multi-statement support
        supportBigNumbers: true, // Return BIGINT as string when value exceeds Number.MAX_SAFE_INTEGER
        // DATE has no time or zone. As a JS Date it becomes midnight in `timezone`
        // (the host's zone when unset), which serializes as the previous day
        // when that zone is east of UTC.
        dateStrings: ["DATE"],
      };

      // Read from the raw DSN: a present-but-empty sslmode must be rejected,
      // and SafeURL would have dropped it (see readMySQLFamilySslMode)
      const sslmode = readMySQLFamilySslMode(dsn);
      if (sslmode !== undefined) {
        config.ssl = mysqlSslOptions(sslmode);
      }

      // Apply connection timeout if specified
      if (connectionTimeoutSeconds !== undefined) {
        // mysql2 library expects connectTimeout in milliseconds
        config.connectTimeout = connectionTimeoutSeconds * 1000;
      }

      // mysql2 defaults to 10 connections per pool; callers beyond the limit
      // wait for a free connection.
      if (poolMaxConnections !== undefined) {
        config.connectionLimit = poolMaxConnections;
      }

      // Apply timezone if specified: controls how mysql2 interprets DATETIME values
      // ("Z", "local", or "±HH:MM"). Without it, mysql2 assumes "local", which can
      // produce an incorrect instant when the server timezone differs from the data's.
      if (timezone !== undefined) {
        config.timezone = timezone;
      }

      // Apply charset / collation if specified. mysql2 exposes a single `charset`
      // connection option (it has no separate `collation` option) that accepts
      // either a character set (e.g. "utf8mb4") or a collation (e.g.
      // "utf8mb4_0900_ai_ci") name — see its typings. Both resolve to one
      // connection collation id: a collation implies its character set, so when a
      // collation is configured we pass that (it sets both character_set_connection
      // and collation_connection); otherwise we pass the charset (which uses that
      // character set's default collation). Without either, mysql2 defaults to
      // utf8mb4_unicode_ci.
      const charsetOrCollation = collation ?? charset;
      if (charsetOrCollation !== undefined) {
        config.charset = charsetOrCollation;
      }

      // Auto-detect AWS IAM authentication tokens and configure cleartext plugin
      // AWS RDS IAM tokens are ~800+ character strings containing "X-Amz-Credential"
      if (url.password && url.password.includes("X-Amz-Credential")) {
        config.authPlugins = {
          mysql_clear_password: () => () => {
            return Buffer.from(url.password + "\0");
          }
        };
        // AWS IAM authentication requires SSL, enable if not already configured
        if (config.ssl === undefined) {
          config.ssl = { rejectUnauthorized: false };
        }
      }

      return config;
    } catch (error) {
      // Surface the actionable missing-database message as-is
      if (error instanceof MissingDatabaseError) {
        throw error;
      }
      throw new Error(
        `Failed to parse MySQL DSN: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  getSampleDSN(): string {
    return "mysql://root:password@localhost:3306/mysql?sslmode=require";
  }

  isValidDSN(dsn: string): boolean {
    try {
      return dsn.startsWith('mysql://');
    } catch (error) {
      return false;
    }
  }
}

/** The callback-style connection mysql2 passes to the pool's 'connection' event. */
interface RawPoolConnection {
  query(sql: string, callback: (err: unknown, results?: unknown) => void): void;
  stream: net.Socket;
}

/**
 * Extracts a positive safe integer thread id from a `SELECT CONNECTION_ID() AS id`
 * result set. Handles `number`, numeric `string` (when `supportBigNumbers: true`
 * is enabled), and `bigint`. Returns `undefined` for malformed or non-positive values.
 */
export function parseConnectionId(rows: unknown): number | undefined {
  if (!Array.isArray(rows) || rows.length === 0) {
    return undefined;
  }
  const firstRow = rows[0] as Record<string, unknown> | undefined;
  const raw = firstRow?.id;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === "bigint") {
    const num = Number(raw);
    return Number.isSafeInteger(num) && num > 0 ? num : undefined;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const num = Number(raw.trim());
    return Number.isSafeInteger(num) && num > 0 ? num : undefined;
  }
  return undefined;
}

/**
 * Resolves the backend server thread id for a checked-out mysql2 PoolConnection,
 * preferring the cached `SELECT CONNECTION_ID()` value recorded on the underlying
 * raw connection over `conn.threadId` (which reflects the proxy greeting behind a
 * handshake-terminating proxy such as Teleport).
 */
export function resolveServerThreadId(
  conn: mysql.PoolConnection,
  serverThreadIds: WeakMap<object, number>,
  fallbackThreadId: number
): number {
  const rawConn = (conn as unknown as { connection?: object }).connection ?? conn;
  return serverThreadIds.get(rawConn) ?? fallbackThreadId;
}

/** A statement every new pool connection is sent before its caller's first. */
export interface SetupStatement {
  sql: string;
  /** What to do with the server's answer. Without it the answer is ignored, an error too. */
  answered?(connection: RawPoolConnection, err: unknown, rows?: unknown): void;
}

/**
 * `SELECT CONNECTION_ID() AS id`, storing the backend thread id in
 * `serverThreadIds` keyed by the raw mysql2 connection. Best-effort: failures
 * are ignored so callers fall back to `conn.threadId`.
 */
export function serverThreadIdStatement(serverThreadIds: WeakMap<object, number>): SetupStatement {
  return {
    sql: "SELECT CONNECTION_ID() AS id",
    answered: (connection, err, rows) => {
      if (err) {
        return;
      }
      const id = parseConnectionId(rows);
      if (id !== undefined) {
        serverThreadIds.set(connection, id);
      }
    },
  };
}

/**
 * `statement`, failing closed: if it errors, the connection is destroyed so
 * the caller's statement, queued right behind it, is never sent and rejects
 * with that error instead of running without the settings.
 *
 * The socket is destroyed synchronously inside the callback, while the caller's
 * statement is still in the connection's queue. Destroying the stream (rather
 * than calling connection.destroy()) routes the error through mysql2's fatal
 * error path, which rejects every queued statement and drops the connection
 * from the pool.
 */
export function requiredStatement(statement: string): SetupStatement {
  return {
    sql: statement,
    answered: (connection, err) => {
      if (err) {
        connection.stream.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}

/**
 * Send `statements`, in order, on every new pool connection. mysql2 emits
 * 'connection' with the callback-style connection once it is logged in and
 * before handing it to the first caller, so they are queued ahead of that
 * caller's statement.
 *
 * The server has the time `logins` gives it to answer them: mysql2 times
 * nothing here, and a connection stuck under one of these would hold its
 * caller, and its place in the pool, for good.
 */
export function setUpEveryConnection(pool: mysql.Pool, statements: SetupStatement[], logins: LoginDeadline): void {
  (pool as unknown as NodeJS.EventEmitter).on("connection", (connection: RawPoolConnection) => {
    logins.loggedIn(connection.stream);
    if (statements.length === 0) {
      return;
    }
    const setUp = logins.settingUp(connection.stream);
    statements.forEach(({ sql, answered }, index) => {
      connection.query(sql, (err, rows) => {
        answered?.(connection, err, rows);
        // Answers come in the order the statements went out.
        if (index === statements.length - 1) {
          setUp();
        }
      });
    });
  });
}

/**
 * Take a connection from the pool, giving up after `timeoutMs` when every
 * connection is in use, as pg-pool does with connectionTimeoutMillis. mysql2
 * has no limit of its own: a caller beyond connectionLimit waits in the pool's
 * queue indefinitely. The request stays queued after a timeout, so the
 * connection it is eventually handed goes straight back to the pool.
 */
export async function getConnectionWithin(
  pool: mysql.Pool,
  timeoutMs: number | undefined
): Promise<mysql.PoolConnection> {
  const pending = pool.getConnection();
  if (timeoutMs === undefined) {
    return pending;
  }
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Timed out after ${timeoutMs} ms waiting for a free connection from the pool`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
    if (timedOut) {
      pending.then(
        (conn) => conn.release(),
        () => {}
      );
    }
  }
}

/**
 * Take a connection out of its pool and close its socket now (see
 * closeSocket): the server it was talking to may never close its end.
 */
function discardConnection(conn: mysql.PoolConnection): void {
  // The promise API wraps the callback-style connection, which has the socket.
  const { connection } = conn as unknown as { connection: RawPoolConnection & { destroy(): void } };
  conn.destroy();
  connection.stream.destroy();
}

/** mysql2's `connectTimeout` when a source sets no `connection_timeout`. */
const MYSQL_DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/**
 * What connect() asks the server about itself: `VERSION()`, and
 * `@@version_comment`, which identifies MySQL-protocol servers whose
 * `VERSION()` looks stock (Apache Doris). The comment is best effort: a
 * server that refuses the statement yields undefined, which keeps the default
 * read-only backstop. A connection that fails under it is not that: it fails
 * the connect.
 *
 * Asked on a connection of its own, opened with the pool's settings before
 * the pool exists and closed here, so that a server that cannot be logged in
 * to, or does not answer, fails the connect with nothing left open. Each
 * step has `timeoutMs`, what the server was given to accept the connection:
 *
 * - The login, limited by `logins`, as every connection of the source is.
 * - Each statement. mysql2 has no timer on an open connection.
 *
 * `sessionStatement`, the source's `[sources.session]` settings, is run first
 * when there is one: every pool connection will run it, and a server that
 * rejects it must fail the connect, not the first call.
 */
async function readServerIdentity(
  options: mysql.PoolOptions,
  logins: LoginDeadline,
  timeoutMs: number,
  sessionStatement?: string
): Promise<{ version: unknown; versionComment: unknown }> {
  const connection = await openConnection(options, logins);
  const statements = connection.promise();
  try {
    if (sessionStatement !== undefined) {
      await withClientQueryDeadline(statements.query(sessionStatement), timeoutMs);
    }
    const [rows] = (await withClientQueryDeadline(
      statements.query("SELECT VERSION() AS version"),
      timeoutMs
    )) as [any[], any];
    let versionComment: unknown;
    try {
      const [commentRows] = (await withClientQueryDeadline(
        statements.query(VERSION_COMMENT_QUERY),
        timeoutMs
      )) as [any[], any];
      versionComment = commentRows[0]?.version_comment;
    } catch (error) {
      if (!isRefusedByServer(error)) {
        throw error;
      }
    }
    // The quit, so the server does not count an aborted connection.
    await withClientQueryDeadline(statements.end(), timeoutMs).catch(() => {});
    return { version: rows[0]?.version, versionComment };
  } catch (error) {
    if (!isClientSideTimeout(error)) {
      throw error;
    }
    // ETIMEDOUT: the source is there and is not answering, which a caller
    // reports as it does a connect that timed out.
    throw Object.assign(
      new Error(`Connected, but the server did not answer the first query within ${timeoutMs}ms`),
      { code: "ETIMEDOUT" }
    );
  } finally {
    // Whatever happened: a statement left unanswered, a quit the server did
    // not take. After a quit that went through this does nothing.
    closeSocket(connection);
  }
}

/**
 * Open one connection and log it in. Created through the callback API, which
 * hands the connection back at once: when the login fails, or `logins` ends
 * it for taking too long, its socket is there to close. The promise API
 * gives a connection only once the login is done.
 */
function openConnection(options: mysql.PoolOptions, logins: LoginDeadline): Promise<ProbeConnection> {
  const connection = mysqlCallbacks.createConnection(options) as ProbeConnection;
  return new Promise((resolve, reject) => {
    connection.once("connect", () => {
      logins.loggedIn(connection.stream);
      // From here a failure reaches the statement it happens under. One with
      // no statement running is emitted, and would end the process unheard.
      connection.on("error", () => {});
      resolve(connection);
    });
    connection.once("error", (error) => {
      closeSocket(connection);
      reject(error);
    });
  });
}

/** mysql2's connection with the socket it runs on, which its typings leave out. */
type ProbeConnection = mysqlCallbacks.Connection & { stream: net.Socket };

/**
 * True for an error the server answered a statement with (it carries the
 * SQLSTATE of the server's error packet), false for a connection that failed
 * under the statement.
 */
function isRefusedByServer(error: unknown): boolean {
  return typeof error === "object" && error !== null && typeof (error as { sqlState?: unknown }).sqlState === "string";
}

/**
 * MySQL Connector Implementation
 */
export class MySQLConnector extends MySQLFamilyConnector {
  id = "mysql" as const;
  name = "MySQL";
  dsnParser = new MySQLDSNParser();

  private pool: mysql.Pool | null = null;
  // Real backend thread ids queried via SELECT CONNECTION_ID() once per new
  // pool connection, keyed by the underlying raw mysql2 connection so destroyed
  // connections are garbage-collected automatically.
  private serverThreadIds = new WeakMap<object, number>();
  // Client-side fallback deadline, which trails the server-side limit (see
  // query-timeout.ts).
  private clientQueryTimeoutMs?: number;
  // connection_timeout also bounds the wait for a free pool connection
  private connectionTimeoutMs?: number;
  // How the read-only backstop takes effect on this server (which session
  // variable to save/restore; TiDB rejects `START TRANSACTION READ ONLY`
  // unless tidb_enable_noop_functions is on; Apache Doris has no transactional
  // backstop at all). Detected once at connect time. MySQL-compatible servers
  // are special-cased here only: the MariaDB connector does no such detection.
  private readOnlyBackstop: ReadOnlyBackstop = { kind: "session", variable: "transaction_read_only" };

  clone(): Connector {
    return new MySQLConnector();
  }

  async connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void> {
    try {
      const connectionOptions = await this.dsnParser.parse(dsn, config);
      const queryTimeoutMs =
        config?.queryTimeoutSeconds !== undefined
          ? Math.ceil(config.queryTimeoutSeconds * 1000)
          : undefined;
      // Client-side fallback, applied per query (see query-timeout.ts).
      // Resolved before the pool exists: clientQueryTimeoutMs throws on a limit
      // no timer can represent, and connect() is where that has to surface,
      // not executeSQL with a connection already checked out.
      this.clientQueryTimeoutMs =
        queryTimeoutMs !== undefined ? clientQueryTimeoutMs(queryTimeoutMs) : undefined;

      // Identifies DBHub in performance_schema.session_connect_attrs; mysql2
      // sends it alongside its own _client_name and _client_version.
      connectionOptions.connectAttributes = { program_name: getApplicationName() };
      // Per-source [sources.session] settings become the default of every new
      // connection (see below).
      const sessionStatement =
        config?.sessionSettings !== undefined
          ? buildMySQLSessionStatement(config.sessionSettings)
          : undefined;
      // Before the pool: a server that cannot be logged in to, does not
      // answer, or rejects the session settings fails the connect here, with
      // nothing left open.
      // mysql2 opens every connection of the source, this first one and the
      // pool's, on a socket from `logins`, which ends a login that takes
      // longer than the server was given to accept the connection.
      const loginTimeoutMs = connectionOptions.connectTimeout ?? MYSQL_DEFAULT_CONNECT_TIMEOUT_MS;
      const logins = new LoginDeadline(loginTimeoutMs);
      connectionOptions.stream = logins.open;
      const server = await readServerIdentity(connectionOptions, logins, loginTimeoutMs, sessionStatement);
      this.pool = mysql.createPool(connectionOptions);
      this.connectionTimeoutMs =
        config?.connectionTimeoutSeconds !== undefined
          ? config.connectionTimeoutSeconds * 1000
          : undefined;

      // What every new pool connection is sent before its caller's first
      // statement (see setUpEveryConnection).
      const setup: SetupStatement[] = [];
      if (queryTimeoutMs !== undefined) {
        // Server-side limit: have MySQL itself stop a read-only SELECT that
        // runs past the limit, as PostgreSQL (statement_timeout) and MariaDB
        // (max_statement_time) already do. It is a session variable, so it is
        // set once on every new pool connection.
        // max_execution_time does not cover writes or DDL; those stay bounded
        // by the client-side fallback alone. A server without the variable
        // (MySQL before 5.7.8) rejects the SET, which is ignored for the same
        // reason: the fallback still applies.
        setup.push({ sql: `SET SESSION max_execution_time = ${queryTimeoutMs}` });

        // Capture each new connection's real backend thread id via
        // SELECT CONNECTION_ID() so the client-side timeout fallback KILL QUERY
        // targets the backend thread even behind a handshake-terminating proxy
        // where conn.threadId holds the proxy's synthetic greeting id.
        this.serverThreadIds = new WeakMap<object, number>();
        setup.push(serverThreadIdStatement(this.serverThreadIds));
      }

      // Unlike max_execution_time above, a failure of the session settings is
      // not ignored.
      if (sessionStatement !== undefined) {
        setup.push(requiredStatement(sessionStatement));
      }
      setUpEveryConnection(this.pool, setup, logins);

      this.readOnlyBackstop = detectReadOnlyBackstop(server.version, server.versionComment);
      if (this.readOnlyBackstop.kind === "none") {
        console.error(noBackstopWarning(this.sourceId));
      }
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
   * shared functions never see a missing pool. mysql2 resolves to
   * [rows, fields]; only the rows are handed on.
   */
  protected requireQuery(): MySQLFamilyQuery {
    if (!this.pool) {
      throw new Error("Not connected to database");
    }
    const pool = this.pool;
    return async (sql, params) => {
      const [rows] = (await (params === undefined ? pool.query(sql) : pool.query(sql, params))) as [
        any[],
        any,
      ];
      return rows;
    };
  }

  async executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult> {
    if (!this.pool) {
      throw new Error("Not connected to database");
    }

    // Get a dedicated connection from the pool to ensure session consistency
    // This is critical for session-specific features like LAST_INSERT_ID()
    const conn = await getConnectionWithin(this.pool, this.connectionTimeoutMs);
    // Captured up front as a fallback before a timeout can lead to conn.destroy().
    const fallbackThreadId = conn.threadId;
    let isConnectionDiscarded = false;
    const timeout = this.clientQueryTimeoutMs;
    try {
      // Engine-level read-only backstop (shared with MariaDB); see
      // withReadOnlyTransaction for the semantics and the TiDB/Doris caveats.
      return await withReadOnlyTransaction(
        // The same mysql2 timer as on the query below. It starts when the
        // statement is sent, so the setup of a new connection, queued ahead of
        // it, keeps its own limit (see setUpEveryConnection).
        { query: (statement) => conn.query({ sql: statement, timeout }) },
        options.readonly,
        this.readOnlyBackstop,
        () =>
          this.executeStatements(sql, options, (processedSQL) => {
            // Use dedicated connection with multipleStatements: true support
            // Pass parameters if provided, with optional query timeout.
            // Rows are fetched positionally (rowsAsArray); mysql2 resolves to
            // [rows, fields], which is what executeStatements expects.
            const queryOptions = {
              sql: processedSQL,
              timeout,
              rowsAsArray: true,
              typeCast: castMySQLJson,
            };
            return (
              parameters && parameters.length > 0
                ? conn.query(queryOptions, parameters)
                : conn.query(queryOptions)
            ) as Promise<[any, any]>;
          })
      );
    } catch (error) {
      if (isClientSideTimeout(error)) {
        // mysql2's `timeout` option only aborts client-side: the statement
        // keeps running on the server, and this connection's command queue
        // still thinks that statement is in flight, so returning it to the
        // pool would silently block whichever caller draws it next. Per
        // mysql2's own documented contract, a timed-out connection must be
        // destroyed, not reused. Destroy it first, so its pool slot is free
        // for the kill below, then best-effort kill the server-side statement
        // so the timeout actually frees whatever the query was holding.
        // Resolve the server thread id here (not before the query) so a
        // brand-new connection's pipelined `SELECT CONNECTION_ID()` callback
        // has already settled ahead of the timed-out statement.
        const threadId = resolveServerThreadId(conn, this.serverThreadIds, fallbackThreadId);
        isConnectionDiscarded = true;
        discardConnection(conn);
        await this.killQuery(threadId);
      } else if (mustDiscardConnection(error)) {
        // The failed batch could not be rolled back, so the connection may
        // still hold its transaction (or the raised read-only flag). Nothing
        // is left running on the server to kill; just keep it out of the pool.
        isConnectionDiscarded = true;
        discardConnection(conn);
      }
      throw error;
    } finally {
      if (!isConnectionDiscarded) {
        conn.release();
      }
    }
  }

  /**
   * Best-effort server-side kill for a query abandoned by mysql2's client-side
   * timeout. Uses a separate connection: the original connection's command
   * queue is stuck behind the abandoned statement (see isClientSideTimeout)
   * and cannot itself be used to send KILL QUERY.
   *
   * Bounded by its own short timeout (CANCEL_QUERY_TIMEOUT_MS), independent
   * of the user's query_timeout.
   */
  private async killQuery(threadId: number): Promise<void> {
    if (!this.pool || !Number.isSafeInteger(threadId) || threadId <= 0) return;
    let killer;
    let killerPoisoned = false;
    try {
      killer = await this.pool.getConnection();
      await killer.query({ sql: `KILL QUERY ${threadId}`, timeout: CANCEL_QUERY_TIMEOUT_MS });
    } catch (error) {
      // Unconfirmed cancellation: the statement may still be running on the
      // server. Nothing more to do from here — the caller already sees the
      // timeout error. If the kill itself timed out client-side, this
      // connection is subject to the same stuck-queue hazard as the
      // original one, so it must be destroyed rather than reused.
      killerPoisoned = isClientSideTimeout(error);
    } finally {
      if (killer) {
        if (killerPoisoned) {
          killer.destroy();
        } else {
          killer.release();
        }
      }
    }
  }
}

// Create and register the connector
const mysqlConnector = new MySQLConnector();
ConnectorRegistry.register(mysqlConnector);
