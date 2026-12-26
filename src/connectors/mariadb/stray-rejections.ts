import { errorLine } from "../../utils/error-text.js";

/**
 * The mariadb driver rejects promises that nothing can await, and Node ends
 * the process on an unhandled rejection. Two places, both after the login:
 *
 *   - `queryTimeout` sends `SET max_statement_time` on each new connection
 *     and does not wait for it. When the connection closes or is destroyed
 *     before the answer, the rejection has no holder (still so in 3.5.6).
 *   - When the session setup after the login fails, connect() is rejected
 *     and the driver's own promise chain is rejected a second time, with the
 *     same error and no holder (3.4.x).
 *
 * So one MariaDB source whose server stopped answering right after the login
 * took the whole server down, every other source with it. The failure itself
 * is not lost: it reaches whoever asked for the connection or the query, and
 * is reported there.
 */

/** True for an error object of the mariadb driver. */
export function isMariadbDriverError(reason: unknown): boolean {
  return (
    reason instanceof Error &&
    reason.name === "SqlError" &&
    "sqlState" in reason &&
    "fatal" in reason
  );
}

/**
 * What to do with a rejection nothing handled: note the driver's and go on,
 * and end the process on any other, as Node does when no listener is set.
 */
export function onUnhandledRejection(reason: unknown): void {
  if (isMariadbDriverError(reason)) {
    console.error(`MariaDB driver left a rejection unhandled, ignored: ${errorLine(reason)}`);
    return;
  }
  // Thrown from this listener, it is an uncaught exception: Node prints it
  // and exits with status 1.
  throw reason;
}

/** Install the listener, once, where the server process starts. */
export function ignoreMariadbStrayRejections(): void {
  if (!process.listeners("unhandledRejection").includes(onUnhandledRejection)) {
    process.on("unhandledRejection", onUnhandledRejection);
  }
}
