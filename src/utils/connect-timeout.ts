import type { Connector, ConnectorConfig } from "../connectors/interface.js";
import { ClientQueryTimeoutError, withClientQueryDeadline } from "./query-timeout.js";
import { closeQuietly } from "./resource-cleanup.js";

export const DEFAULT_CONNECTION_TIMEOUT_SECONDS = 30;
// Let the driver's more specific error arrive before the manager gives up.
export const CONNECT_DEADLINE_GRACE_MS = 2_000;
const CLOSE_TIMEOUT_MS = 30_000;

// Node clamps a larger delay to 1 ms. The config loader checks the limit in seconds.
const MAX_TIMER_MS = 2_147_483_647;
export const MAX_CONNECTION_TIMEOUT_SECONDS = Math.floor((MAX_TIMER_MS - CONNECT_DEADLINE_GRACE_MS) / 1000);

/** A server that completed login can still stall on the first round trip. */
export function probeTimeoutError(timeoutMs: number, operation: "query" | "command" = "query"): Error {
  return Object.assign(
    new Error(`Connected, but the server did not answer the first ${operation} within ${timeoutMs}ms`),
    { code: "ETIMEDOUT" }
  );
}

/** A timed-out checkout stays queued. Return any late connection to the pool. */
export async function getConnectionWithin<T extends { release(): void | Promise<void> }>(
  pending: Promise<T>,
  timeoutMs: number | undefined,
  timeoutError: (ms: number) => Error
): Promise<T> {
  if (timeoutMs === undefined) return pending;
  try {
    return await withClientQueryDeadline(pending, timeoutMs);
  } catch (error) {
    if (!(error instanceof ClientQueryTimeoutError)) throw error;
    pending.then(
      (late) => closeQuietly(() => late.release()),
      () => {}
    );
    throw timeoutError(timeoutMs);
  }
}

/** Bound login and setup. Drivers can stop timing as soon as a socket opens. */
export async function connectWithinLimit(
  connector: Connector,
  dsn: string,
  initScript: string | undefined,
  config: ConnectorConfig
): Promise<void> {
  const seconds = config.connectionTimeoutSeconds ?? DEFAULT_CONNECTION_TIMEOUT_SECONDS;
  const limitMs = seconds * 1000 + CONNECT_DEADLINE_GRACE_MS;
  // Embedded databases can take arbitrarily long to open a file. Direct callers
  // can also supply a delay beyond the range accepted by the config loader.
  const embedded = connector.id === "sqlite" || connector.id === "duckdb";
  if (embedded || !Number.isFinite(limitMs) || limitMs > MAX_TIMER_MS) {
    return connector.connect(dsn, initScript, config);
  }

  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const origin = config.connectionTimeoutSeconds === undefined
        ? "the default; set connection_timeout to change it"
        : "connection_timeout";
      const error = new Error(`Did not finish connecting within ${seconds} s (${origin})`);
      reject(Object.assign(error, { code: "ETIMEDOUT" }));
      void disconnectWithinLimit(connector);
    }, limitMs);
  });

  try {
    const connecting = connector.connect(dsn, initScript, {
      ...config,
      // Only the script itself may run past the deadline.
      onInitScriptStart: () => clearTimeout(timer),
    }).then(() => {
      // A driver may finish opening a pool after the first disconnect.
      if (timedOut) void disconnectWithinLimit(connector);
    });
    await Promise.race([connecting, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Best effort. A discarded connector may have nothing open, so only report failures on replaced pools. */
export async function disconnectWithinLimit(connector: Connector, onError?: (error: unknown) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeLimit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${CLOSE_TIMEOUT_MS / 1000} s`)), CLOSE_TIMEOUT_MS);
      timer.unref?.();
    });
    await Promise.race([connector.disconnect(), timeLimit]);
  } catch (error) {
    onError?.(error);
  } finally {
    clearTimeout(timer);
  }
}
