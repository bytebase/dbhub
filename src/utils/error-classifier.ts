import type { ConnectorType } from "../connectors/interface.js";

export type ConnectionErrorCode = "SOURCE_UNREACHABLE" | "AUTH_FAILED" | "TUNNEL_FAILED";
export type FailureStage = "connecting" | "running";

// Set by connectors/ssh.ts before rethrowing a tunnel setup failure.
export const TUNNEL_ERROR_MARKER = "__dbhubSSHTunnelError";

type DriverError = Record<string, unknown>;
interface DriverRules {
  unreachable?: (error: DriverError) => boolean;
  auth?: (error: DriverError) => boolean;
}

const SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
]);

// Drivers report authentication failures through code or a numeric errno.
// Keep numeric codes distinct from strings, e.g. MongoDB 18 and ClickHouse "516".
function authCodes(...codes: (string | number)[]) {
  return ({ code, errno }: DriverError) =>
    codes.some((value) => value === code || (typeof errno === "number" && value === errno));
}

const mysqlAuth = authCodes("ER_ACCESS_DENIED_ERROR", 1045, 1698);

const DRIVERS: Record<ConnectorType, DriverRules> = {
  postgres: {
    // A server exception can carry the same message but has a SQLSTATE.
    unreachable: ({ code, message }) =>
      code === undefined &&
      (message === "Connection terminated unexpectedly" || message === "timeout expired"),
    auth: authCodes("28P01", "28000"),
  },
  mysql: {
    unreachable: ({ code }) => code === "PROTOCOL_CONNECTION_LOST",
    auth: mysqlAuth,
  },
  mariadb: {
    unreachable: ({ code }) =>
      code === "ER_CONNECTION_TIMEOUT" || code === "ER_SOCKET_UNEXPECTED_CLOSE",
    auth: mysqlAuth,
  },
  sqlserver: {
    // RequestError uses ETIMEOUT for a query that ran past its own limit.
    unreachable: ({ name, code }) => name === "ConnectionError" && code === "ETIMEOUT",
    auth: authCodes("ELOGIN"),
  },
  oracle: {
    unreachable: ({ code }) => code === "NJS-503" || code === "NJS-500" || code === "NJS-510",
    auth: authCodes("ORA-01017", "ORA-28000"),
  },
  clickhouse: { auth: authCodes("516", "192", "193", "194") },
  mongodb: {
    unreachable: ({ name }) =>
      name === "MongoServerSelectionError" ||
      name === "MongoNetworkError" ||
      name === "MongoNetworkTimeoutError",
    auth: authCodes(18, 13, 8000),
  },
  redis: {
    unreachable: ({ name }) =>
      name === "ConnectionTimeoutError" ||
      name === "SocketTimeoutError" ||
      name === "SocketClosedUnexpectedlyError",
    auth: ({ message }) =>
      typeof message === "string" && /^(WRONGPASS|NOAUTH|NOPERM)(?:\s|$)/.test(message),
  },
  sqlite: {},
  duckdb: {},
};

// MariaDB's initSql wrapper keeps only the driver's text. Read the leading
// error number or socket code, since a server error can quote unrelated SQL.
const MARIADB_INIT_SQL_FAILURE =
  /Error executing initial sql command: (?:\(conn:-?\d+, no: (\d+),|(?:read|write|connect) (E[A-Z0-9_]+)(?![A-Za-z0-9_]))/;

function mariadbSetupError(error: DriverError): DriverError | undefined {
  if (error.code !== "ER_INITIAL_SQL_ERROR" || typeof error.message !== "string") return;
  const match = MARIADB_INIT_SQL_FAILURE.exec(error.message);
  if (!match) return;
  if (match[1] === "45009") return { code: "ER_SOCKET_UNEXPECTED_CLOSE" };
  if (match[1] === "45012") return { code: "ER_CONNECTION_TIMEOUT" };
  if (match[2]) return { code: match[2] };
}

// mssql can wrap the socket error three levels deep. Bound the walk even
// when a driver supplies a new object on every read of cause.
const MAX_WRAPPER_DEPTH = 4;

function connectionCode(
  error: unknown,
  type: ConnectorType,
  depth = 0,
  seen = new Set<unknown>()
): ConnectionErrorCode | null {
  if (!error || typeof error !== "object" || seen.has(error)) return null;
  seen.add(error);
  const err = error as DriverError;
  if (err[TUNNEL_ERROR_MARKER] === true) return "TUNNEL_FAILED";

  const rules = DRIVERS[type];
  const { code } = err;
  if ((typeof code === "string" && SOCKET_CODES.has(code)) || rules.unreachable?.(err)) {
    return "SOURCE_UNREACHABLE";
  }
  if (rules.auth?.(err)) return "AUTH_FAILED";
  if (depth === MAX_WRAPPER_DEPTH) return null;

  // Prefer the outer error, then the driver's cause, then individual addresses
  // in a Node AggregateError. A pool timeout alone says nothing about the source.
  const wrapped = [err.cause, err.originalError];
  if (type === "mariadb") wrapped.push(mariadbSetupError(err));
  if (Array.isArray(err.errors)) wrapped.push(...err.errors);
  for (const inner of wrapped) {
    const found = connectionCode(inner, type, depth + 1, seen);
    if (found) return found;
  }
  return null;
}

function connectionMessage(
  code: ConnectionErrorCode,
  sourceId: string,
  stage: FailureStage
): string {
  if (code === "TUNNEL_FAILED") {
    return (
      `SSH tunnel for source '${sourceId}' failed to establish. ` +
      "Verify SSH host/credentials and bastion reachability, then retry."
    );
  }
  if (code === "AUTH_FAILED") {
    return (
      `Authentication failed for source '${sourceId}'. ` +
      "Verify the credentials/access for this source are valid, then retry."
    );
  }
  const verify = "Verify the database is running and reachable (host, port, network)";
  // A lost reply can mean a write succeeded. Only advise retry before dispatch.
  if (stage === "running") {
    return (
      `Source '${sourceId}' became unreachable while this call was running, so its outcome is unknown: ` +
      `a statement that was sent may have completed. ${verify}, ` +
      "and check whether a write took effect before running it again."
    );
  }
  return `Source '${sourceId}' is unreachable. ${verify}, then retry.`;
}

/** How the connection to a source failed, or null for an error that is not about the connection. */
export function connectionFailure(error: unknown, type: ConnectorType): ConnectionErrorCode | null {
  try {
    return connectionCode(error, type);
  } catch {
    // A thrown object can itself throw on property access.
    return null;
  }
}

/** Return client advice without driver text, or null for the tool's own error path. */
export function classifyConnectionError(
  error: unknown,
  type: ConnectorType,
  sourceId: string,
  stage: FailureStage = "connecting"
): { code: ConnectionErrorCode; message: string } | null {
  const code = connectionFailure(error, type);
  return code ? { code, message: connectionMessage(code, sourceId, stage) } : null;
}
