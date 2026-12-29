// Give the server time to cancel the statement before the client gives up.
export const CLIENT_QUERY_TIMEOUT_GRACE_MS = 5_000;
// A separate limit for the cancellation query, independent of query_timeout.
export const CANCEL_QUERY_TIMEOUT_MS = 5_000;

// Node clamps larger delays to 1 ms.
const MAX_TIMER_MS = 2_147_483_647;
export const MAX_QUERY_TIMEOUT_SECONDS = Math.floor(
  (MAX_TIMER_MS - CLIENT_QUERY_TIMEOUT_GRACE_MS) / 1000
);

/** Resolve both limits before opening a connection, including for direct ConnectorConfig callers. */
export function queryTimeouts(seconds: number | undefined) {
  if (seconds === undefined) return undefined;

  // Drivers take whole milliseconds. Rounding down to zero would disable the limit.
  const serverMs = Math.ceil(seconds * 1000);
  const clientMs = serverMs + CLIENT_QUERY_TIMEOUT_GRACE_MS;
  if (!Number.isFinite(clientMs) || clientMs > MAX_TIMER_MS) {
    throw new RangeError(
      `query_timeout of ${serverMs}ms exceeds the client-side deadline range ` +
        `(at most ${MAX_QUERY_TIMEOUT_SECONDS} seconds)`
    );
  }
  return { serverMs, clientMs };
}

export const CLIENT_QUERY_TIMEOUT_CODE = "DBHUB_CLIENT_QUERY_TIMEOUT";

export class ClientQueryTimeoutError extends Error {
  readonly code = CLIENT_QUERY_TIMEOUT_CODE;

  constructor(timeoutMs: number) {
    super(`Query timed out on the client after ${timeoutMs}ms`);
    this.name = "ClientQueryTimeoutError";
  }
}

/**
 * A client timeout leaves the statement in flight. Discard the connection
 * without queuing a ROLLBACK behind it. Server cancellations can roll back.
 */
export function isClientSideTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;

  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === CLIENT_QUERY_TIMEOUT_CODE ||
    code === "PROTOCOL_SEQUENCE_TIMEOUT" || // mysql2
    (code === undefined && message === "Query read timeout") // pg server errors have a SQLSTATE
  );
}

export function withClientQueryDeadline<T>(
  query: Promise<T>,
  timeoutMs: number | undefined
): Promise<T> {
  if (timeoutMs === undefined) return query;

  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ClientQueryTimeoutError(timeoutMs)), timeoutMs);
  });
  // The race also handles a late rejection when the abandoned connection is destroyed.
  return Promise.race([query, deadline]).finally(() => clearTimeout(timer));
}
