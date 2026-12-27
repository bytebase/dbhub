import type { ConnectorType } from "../connectors/interface.js";

/**
 * Distinct error codes for connection/access failures, so an MCP client can
 * tell "the source is down / mis-credentialed" (restore access) from "your
 * query is wrong" (fix the SQL). Anything not matched here is left to the
 * caller's existing generic error path.
 */
export type ConnectionErrorCode = "SOURCE_UNREACHABLE" | "AUTH_FAILED" | "TUNNEL_FAILED";

/**
 * Property set on errors thrown while establishing an SSH tunnel, so the
 * classifier can distinguish TUNNEL_FAILED from a plain network failure
 * without parsing message text. Set in ConnectorManager.connectSource.
 */
export const TUNNEL_ERROR_MARKER = "__dbhubSSHTunnelError";

/**
 * Where a call was when it failed. "connecting": the source had not handed it
 * a connection, so nothing was sent. "running": it had one, and a connection
 * lost from then on can be lost after the database did the work, with only
 * the reply missing.
 */
export type FailureStage = "connecting" | "running";

// Node socket-level codes that mean "could not reach / lost the source".
// Timeout (ETIMEDOUT) is folded in here: refused vs timed-out differ at the
// TCP level but call for the same remediation.
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
]);

// Driver-specific "could not reach the source" codes, for drivers that wrap
// the socket failure instead of surfacing the errno.
const NETWORK_CODES_BY_TYPE: Partial<Record<ConnectorType, ReadonlySet<string>>> = {
  // NJS-503: "connection to host ... could not be established" (Thin mode).
  // NJS-500: "connection to Oracle Database was closed or broken", which is
  // also what a connection dropped during the handshake gives.
  // NJS-510: "connection to host ... timed out", the connect timeout.
  oracle: new Set(["NJS-503", "NJS-500", "NJS-510"]),
  // The server (or something in front of it) closed the connection.
  mysql: new Set(["PROTOCOL_CONNECTION_LOST"]),
  // "Connection timeout: failed to create socket" and "socket has
  // unexpectedly been closed". The pool reports either as the cause of its
  // own timeout; see wrappedErrors.
  mariadb: new Set(["ER_CONNECTION_TIMEOUT", "ER_SOCKET_UNEXPECTED_CLOSE"]),
};

// Codes that mean "could not reach the source" only on an error of one class.
// mssql uses ETIMEOUT for a connect that timed out (ConnectionError) and for
// a query that ran past its limit (RequestError), and only the first is the
// source's problem.
const NETWORK_CODES_BY_ERROR_NAME: Partial<Record<ConnectorType, Readonly<Record<string, ReadonlySet<string>>>>> = {
  sqlserver: { ConnectionError: new Set(["ETIMEOUT"]) },
};

// Drivers that report a lost connection with a message and nothing else. pg
// rejects with a bare Error when the socket closes before or during a query.
// Matched only on an error without a code: a server error can carry any text
// (RAISE EXCEPTION 'Connection terminated unexpectedly'), and it has a
// SQLSTATE. "timeout expired" is the client's own connect timeout: what a
// source without `connection_timeout` fails with when the server accepts the
// connection and does not answer (with the setting, the pool's timer ends the
// connection first, and that gives the other message).
const NETWORK_MESSAGES_BY_TYPE: Partial<Record<ConnectorType, ReadonlySet<string>>> = {
  postgres: new Set(["Connection terminated unexpectedly", "timeout expired"]),
};

// Drivers that report "could not reach the source" by the error's class, with
// no code on it: the MongoDB driver's server-selection and network errors.
const NETWORK_ERROR_NAMES_BY_TYPE: Partial<Record<ConnectorType, ReadonlySet<string>>> = {
  mongodb: new Set(["MongoServerSelectionError", "MongoNetworkError", "MongoNetworkTimeoutError"]),
  // @redis/client: the socket never opened, or closed under a command. The
  // connector's own connect deadline reports itself by the first name.
  redis: new Set(["ConnectionTimeoutError", "SocketTimeoutError", "SocketClosedUnexpectedlyError"]),
};

// Per-connector authentication failure signals. Keyed by code or errno.
const AUTH_CODES: Record<ConnectorType, ReadonlyArray<string | number>> = {
  postgres: ["28P01", "28000"],
  mysql: ["ER_ACCESS_DENIED_ERROR", 1045, 1698],
  mariadb: ["ER_ACCESS_DENIED_ERROR", 1045, 1698],
  sqlserver: ["ELOGIN"],
  // ORA-01017: invalid username/password; ORA-28000: account locked
  oracle: ["ORA-01017", "ORA-28000"],
  // 516 AUTHENTICATION_FAILED; older servers: 192 UNKNOWN_USER, 193 WRONG_PASSWORD,
  // 194 REQUIRED_PASSWORD. The client reports the code as a string.
  clickhouse: ["516", "192", "193", "194"],
  sqlite: [], // no network/auth layer
  duckdb: [], // embedded engine; remote targets report through DuckDB's own errors
  // 18 AuthenticationFailed; 13 Unauthorized (the user may not run the
  // command); 8000 AtlasError, how Atlas reports bad credentials. The driver
  // reports the code as a number.
  mongodb: [18, 13, 8000],
  redis: [], // an error reply carries no code; see AUTH_REPLY_PREFIXES_BY_TYPE
};

// Engines that report an authentication failure by the first word of the
// error reply. NOPERM is the ACL user not being allowed the command or key.
const AUTH_REPLY_PREFIXES_BY_TYPE: Partial<Record<ConnectorType, ReadonlyArray<string>>> = {
  redis: ["WRONGPASS", "NOAUTH", "NOPERM"],
};

function unreachableMessage(sourceId: string, stage: FailureStage): string {
  if (stage === "running") {
    // No "then retry": a write whose reply was lost is already in the
    // database, and running it again would do it twice.
    return `Source '${sourceId}' became unreachable while this call was running, so its outcome is unknown: ` +
      `a statement that was sent may have completed. ` +
      `Verify the database is running and reachable (host, port, network), ` +
      `and check whether a write took effect before running it again.`;
  }
  return `Source '${sourceId}' is unreachable. ` +
    `Verify the database is running and reachable (host, port, network), then retry.`;
}

function authMessage(sourceId: string): string {
  return `Authentication failed for source '${sourceId}'. ` +
    `Verify the credentials/access for this source are valid, then retry.`;
}

function tunnelMessage(sourceId: string): string {
  return `SSH tunnel for source '${sourceId}' failed to establish. ` +
    `Verify SSH host/credentials and bastion reachability, then retry.`;
}

/** The mariadb driver's error numbers for a connection that went away, and their codes. */
const MARIADB_CONNECTION_LOST_CODES: Readonly<Record<string, string>> = {
  "45009": "ER_SOCKET_UNEXPECTED_CLOSE",
  "45012": "ER_CONNECTION_TIMEOUT",
};

// What follows the driver's own words in a failed `initSql`: the driver's
// error for what went wrong, which starts with its number, or a socket error
// as Node words it ("read ECONNRESET").
const MARIADB_INIT_SQL_FAILURE =
  /Error executing initial sql command: (?:\(conn:-?\d+, no: (\d+),|(?:read|write|connect) (E[A-Z0-9_]+)(?![A-Za-z0-9_]))/;

/**
 * The mariadb driver reports a failed session setup statement (`initSql`,
 * where the connector sets max_statement_time) as ER_INITIAL_SQL_ERROR, and
 * keeps only the text of what failed, not the error. When that text names a
 * lost connection, this is the error it stood for: the same loss a moment
 * earlier or later is reported with that code. A statement the server
 * refused names a server error number, and gives nothing here.
 */
function mariadbSessionSetupFailure(err: Record<string, unknown>): { code: string } | undefined {
  if (err.code !== "ER_INITIAL_SQL_ERROR" || typeof err.message !== "string") {
    return undefined;
  }
  const failure = MARIADB_INIT_SQL_FAILURE.exec(err.message);
  const code = failure ? (failure[1] ? MARIADB_CONNECTION_LOST_CODES[failure[1]] : failure[2]) : undefined;
  return code ? { code } : undefined;
}

// Drivers that wrap an error by quoting its message, with no reference to it.
const ERRORS_WRAPPED_AS_TEXT: Partial<
  Record<ConnectorType, (err: Record<string, unknown>) => { code: string } | undefined>
> = {
  mariadb: mariadbSessionSetupFailure,
};

/**
 * How far a driver's wrappers are followed. The mssql pool wraps the socket
 * failure three deep; the bound also ends a cycle of causes.
 */
const MAX_WRAPPER_DEPTH = 4;

/**
 * The errors an error wraps. A driver can report the failure that matters
 * only there: the MariaDB pool rejects with its own "pool timeout" whose
 * `cause` is the refused connection or the denied login, mssql keeps the
 * socket error in `originalError`, and Node lists one error for each address
 * it tried in an AggregateError's `errors`. One wrapped only as text
 * (ERRORS_WRAPPED_AS_TEXT) counts too, wherever its wrapper sits in the chain.
 */
function wrappedErrors(err: Record<string, unknown>, connectorType: ConnectorType): unknown[] {
  const wrapped = [err.cause, err.originalError, ERRORS_WRAPPED_AS_TEXT[connectorType]?.(err)];
  if (Array.isArray(err.errors)) {
    wrapped.push(...err.errors);
  }
  return wrapped.filter((each) => each !== null && typeof each === "object");
}

/**
 * Classify a thrown error from a connect attempt or query into a connection
 * failure category. Returns null when the error is not a recognized
 * connection/access failure (caller should fall back to its generic handling).
 * What the error says for itself comes first; when that is not recognized,
 * the errors it wraps are tried, so a driver's wrapper does not hide a
 * refused connection or a denied login.
 * `stage` picks the advice, not the code: see FailureStage.
 * Pure; never throws.
 */
export function classifyConnectionError(
  error: unknown,
  connectorType: ConnectorType,
  sourceId: string,
  stage: FailureStage = "connecting"
): { code: ConnectionErrorCode; message: string } | null {
  try {
    return classifyThroughWrappers(error, connectorType, sourceId, stage, MAX_WRAPPER_DEPTH, new Set());
  } catch {
    // An error object that throws when read: not recognized.
    return null;
  }
}

function classifyThroughWrappers(
  error: unknown,
  connectorType: ConnectorType,
  sourceId: string,
  stage: FailureStage,
  depth: number,
  seen: Set<unknown>
): { code: ConnectionErrorCode; message: string } | null {
  if (!error || typeof error !== "object" || seen.has(error)) {
    return null;
  }
  seen.add(error);
  const own = classifyOne(error as Record<string, unknown>, connectorType, sourceId, stage);
  if (own || depth === 0) {
    return own;
  }
  for (const wrapped of wrappedErrors(error as Record<string, unknown>, connectorType)) {
    const classified = classifyThroughWrappers(wrapped, connectorType, sourceId, stage, depth - 1, seen);
    if (classified) {
      return classified;
    }
  }
  return null;
}

/** What one error says for itself, without the errors it wraps. */
function classifyOne(
  err: Record<string, unknown>,
  connectorType: ConnectorType,
  sourceId: string,
  stage: FailureStage
): { code: ConnectionErrorCode; message: string } | null {
  // Tunnel marker wins over the underlying network code.
  if (err[TUNNEL_ERROR_MARKER] === true) {
    return { code: "TUNNEL_FAILED", message: tunnelMessage(sourceId) };
  }

  const code = err.code;
  if (
    typeof code === "string" &&
    (NETWORK_CODES.has(code) || NETWORK_CODES_BY_TYPE[connectorType]?.has(code))
  ) {
    return { code: "SOURCE_UNREACHABLE", message: unreachableMessage(sourceId, stage) };
  }
  if (typeof err.name === "string" && NETWORK_ERROR_NAMES_BY_TYPE[connectorType]?.has(err.name)) {
    return { code: "SOURCE_UNREACHABLE", message: unreachableMessage(sourceId, stage) };
  }
  if (
    typeof err.name === "string" &&
    typeof code === "string" &&
    NETWORK_CODES_BY_ERROR_NAME[connectorType]?.[err.name]?.has(code)
  ) {
    return { code: "SOURCE_UNREACHABLE", message: unreachableMessage(sourceId, stage) };
  }
  if (
    code === undefined &&
    typeof err.message === "string" &&
    NETWORK_MESSAGES_BY_TYPE[connectorType]?.has(err.message)
  ) {
    return { code: "SOURCE_UNREACHABLE", message: unreachableMessage(sourceId, stage) };
  }

  const authCodes = AUTH_CODES[connectorType];
  const errno = err.errno;
  if (
    ((typeof code === "string" || typeof code === "number") && authCodes.includes(code)) ||
    (typeof errno === "number" && authCodes.includes(errno))
  ) {
    return { code: "AUTH_FAILED", message: authMessage(sourceId) };
  }

  const replyPrefixes = AUTH_REPLY_PREFIXES_BY_TYPE[connectorType];
  if (replyPrefixes && typeof err.message === "string") {
    const prefix = err.message.split(/\s/, 1)[0];
    if (replyPrefixes.includes(prefix)) {
      return { code: "AUTH_FAILED", message: authMessage(sourceId) };
    }
  }

  return null;
}
