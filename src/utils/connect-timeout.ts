/**
 * How long a source has to connect.
 *
 * `connection_timeout` is passed to each driver, which times the part of
 * connecting it knows about and fails with its own error. That is not the
 * same part on every driver: most stop their timer once the login is done, so
 * a server that accepts the login and then goes quiet could hold a connect
 * for good, and some have no limit at all unless one is set.
 *
 * So ConnectorManager also limits the whole connect (connectWithinLimit), the
 * same way for every engine. A tool call on a source waits for that source's
 * connect, and so does every other call on it: a connect that never ended
 * blocked them all.
 */

import type { Connector, ConnectorConfig, ConnectorType } from "../connectors/interface.js";

/**
 * The limit for a source that sets no `connection_timeout`: the longest any
 * driver waits by its own default (MongoDB's server selection). A driver
 * whose own default is shorter still gives up at that.
 */
export const DEFAULT_CONNECTION_TIMEOUT_SECONDS = 30;

/**
 * How long after the limit the manager stops waiting. A driver's own timer
 * fires at the limit and says what it was waiting for, so it gets to answer
 * first.
 */
export const CONNECT_DEADLINE_GRACE_MS = 2_000;

/** The longest delay a Node timer takes; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The largest `connection_timeout` (seconds) whose limit here still fits a
 * timer. Enforced when the config is loaded; connectWithinLimit covers a
 * ConnectorConfig that did not come through the loader.
 */
export const MAX_CONNECTION_TIMEOUT_SECONDS = Math.floor((MAX_TIMER_MS - CONNECT_DEADLINE_GRACE_MS) / 1000);

const CONNECT_DEADLINE_MARKER = Symbol("connectDeadline");

/**
 * How long the manager waits for a connect with `connectionTimeoutSeconds`
 * configured (or not), in ms. Undefined when that is more than a timer holds
 * (setTimeout would fire after 1 ms): such a source is not limited here.
 */
export function connectDeadlineMs(connectionTimeoutSeconds: number | undefined): number | undefined {
  const seconds = connectionTimeoutSeconds ?? DEFAULT_CONNECTION_TIMEOUT_SECONDS;
  const ms = seconds * 1000 + CONNECT_DEADLINE_GRACE_MS;
  return ms <= MAX_TIMER_MS ? ms : undefined;
}

/**
 * What a connect that ran out of time is rejected with. ETIMEDOUT: the source
 * did not answer in time, which a caller reports as it does any connect that
 * timed out.
 */
export function connectDeadlineError(connectionTimeoutSeconds: number | undefined): Error {
  const seconds = connectionTimeoutSeconds ?? DEFAULT_CONNECTION_TIMEOUT_SECONDS;
  const origin = connectionTimeoutSeconds === undefined ? "the default; set connection_timeout to change it" : "connection_timeout";
  return Object.assign(new Error(`Did not finish connecting within ${seconds} s (${origin})`), {
    code: "ETIMEDOUT",
    [CONNECT_DEADLINE_MARKER]: true,
  });
}

/** True for the error of connectDeadlineError. */
export function isConnectDeadlineError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<symbol, unknown>)[CONNECT_DEADLINE_MARKER] === true
  );
}

/**
 * Whether an engine's connect() is limited. Every engine has an entry, so a
 * new connector says which it is:
 *
 * - "limited": a server is on the other end, and it can go quiet.
 * - "never": an embedded engine. Opening a large file, or attaching a remote
 *   one, takes as long as it takes.
 */
const CONNECT_LIMIT: Record<ConnectorType, "limited" | "never"> = {
  postgres: "limited",
  mysql: "limited",
  mariadb: "limited",
  sqlserver: "limited",
  mongodb: "limited",
  redis: "limited",
  oracle: "limited",
  clickhouse: "limited",
  sqlite: "never",
  duckdb: "never",
};

/** How long a connector given up on has to close. */
const DISCARDED_CONNECTOR_CLOSE_TIMEOUT_MS = 30_000;

/**
 * `connector.connect()`, with a limit on the whole of it:
 * `config.connectionTimeoutSeconds` (30 s when unset) and a little more, so
 * that a driver timing its own part answers first, with what it was waiting
 * for. How ConnectorManager opens every connection.
 *
 * An init script takes as long as its statements take, so the limit ends
 * where the script begins: a connector whose connect() runs one on the server
 * (Oracle, ClickHouse) says so through `onInitScriptStart`. Reaching the
 * server, logging in and the connector's own setup come before that and stay
 * limited, script or not. An embedded engine is not limited at all (see
 * CONNECT_LIMIT).
 *
 * A connect that runs out of time cannot be stopped from here. Its connector
 * is closed at once, which ends whatever it has opened so far, and again if
 * the connect finishes after all, so nothing it opened is left behind.
 */
export async function connectWithinLimit(
  connector: Connector,
  dsn: string,
  initScript: string | undefined,
  config: ConnectorConfig
): Promise<void> {
  const limitMs = connectDeadlineMs(config.connectionTimeoutSeconds);
  if (CONNECT_LIMIT[connector.id] === "never" || limitMs === undefined) {
    return connector.connect(dsn, initScript, config);
  }

  let reportScriptStarted: () => void = () => {};
  const scriptStarted = new Promise<void>((resolve) => (reportScriptStarted = resolve));
  const connecting = connector.connect(dsn, initScript, {
    ...config,
    onInitScriptStart: reportScriptStarted,
  });

  let timer: NodeJS.Timeout | undefined;
  const outOfTime = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(connectDeadlineError(config.connectionTimeoutSeconds)), limitMs);
  });
  try {
    await Promise.race([connecting, outOfTime, scriptStarted]);
    clearTimeout(timer);
    // Connected, or the script has started and has all the time it needs.
    await connecting;
  } catch (error) {
    if (isConnectDeadlineError(error)) {
      void closeDiscardedConnector(connector);
      connecting.then(
        () => closeDiscardedConnector(connector),
        // It failed on its own in the end. The caller already has an answer.
        () => {}
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Close a connector whose connect was given up on. Best effort and silent:
 * it may have nothing open, or be stuck on the server that never answered,
 * so the close is abandoned after a time limit too. Never rejects.
 */
async function closeDiscardedConnector(connector: Connector): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeLimit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DISCARDED_CONNECTOR_CLOSE_TIMEOUT_MS);
      timer.unref?.();
    });
    await Promise.race([connector.disconnect(), timeLimit]);
  } catch {
    // Nothing to close, or it would not close: either way it is discarded.
  } finally {
    clearTimeout(timer);
  }
}
