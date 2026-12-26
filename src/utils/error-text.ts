/**
 * What an error says, as text for a log line: never the error object, which
 * Node prints with its stack and every field the driver attached.
 */

/**
 * The error's message. A host that refuses every address it resolves to
 * (`localhost` on IPv4 and IPv6) is reported by Node as an AggregateError
 * with an empty message, so that falls back to the errors inside it, then to
 * the error code, then to the error's name.
 */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const inner = error instanceof AggregateError ? error.errors.map((each) => (each as Error)?.message) : [];
  return (
    error.message || [...new Set(inner.filter(Boolean))].join("; ") || (error as { code?: string }).code || error.name
  );
}

/** `errorText` on one line, for a message that is one of several log lines. */
export function errorLine(error: unknown): string {
  return errorText(error).replace(/\s*\n\s*/g, " ");
}

/** Errors that mean a bug in DBHub, not something wrong with its configuration or a database. */
const BUG_ERRORS = [TypeError, ReferenceError, RangeError];

/**
 * What to print for an error that stops the server. A wrong setting or a
 * database that cannot be reached is described by its message, and the stack
 * says nothing more to the person who has to fix it. A bug keeps its stack,
 * because a bug report needs it.
 */
export function fatalErrorText(error: unknown): string {
  if (BUG_ERRORS.some((bug) => error instanceof bug)) {
    return (error as Error).stack ?? errorText(error);
  }
  return errorText(error);
}
