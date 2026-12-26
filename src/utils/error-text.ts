/**
 * What an error says, as text for a log line: never the error object, which
 * Node prints with its stack and every field the driver attached.
 */

/** How many causes down a line follows an error: enough for a driver's wrappers, and it ends a cycle. */
const MAX_CAUSES = 3;

/** A field of an error as text. Drivers put numbers in `code`, and nothing checks what a thrown object holds. */
function fieldText(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

/**
 * What one error says for itself, without its cause: one statement, or one
 * for each error inside it. A host that refuses every address it resolves to
 * (`localhost` on IPv4 and IPv6) is reported by Node as an AggregateError
 * with an empty message, so that falls back to the errors inside it, then to
 * the error code, then to the error's name.
 */
function ownStatements(error: Error): string[] {
  const message = fieldText(error.message);
  if (message) {
    return [message];
  }
  const inner = error instanceof AggregateError ? error.errors.map((each) => fieldText((each as Error)?.message)) : [];
  const said = [...new Set(inner.filter(Boolean))];
  if (said.length > 0) {
    return said;
  }
  return [fieldText((error as { code?: unknown }).code) || fieldText(error.name) || "Error"];
}

/**
 * What an error says, with what its causes say where they add something. A
 * driver can wrap the failure that matters: the MariaDB pool reports a
 * refused connection as a timeout waiting for the pool, and only the cause
 * says the connection was refused. What a cause says is left out where the
 * message already carries it.
 *
 * Never throws. This runs while an error is being reported, and an error
 * thrown here would take the place of the one being reported.
 */
export function errorText(error: unknown): string {
  try {
    if (!(error instanceof Error)) {
      return String(error);
    }
    const said = ownStatements(error).join("; ");
    const causes: string[] = [];
    const seen = new Set<unknown>([error]);
    let cause: unknown = error.cause;
    while (cause instanceof Error && !seen.has(cause) && seen.size <= MAX_CAUSES) {
      seen.add(cause);
      // Only what is not said yet: the MongoDB driver's message lists the
      // addresses that refused, and its cause lists the same ones again.
      const news = ownStatements(cause).filter(
        (statement) => !said.includes(statement) && !causes.some((earlier) => earlier.includes(statement))
      );
      causes.push(...news);
      cause = cause.cause;
    }
    return causes.length > 0 ? `${said} (cause: ${causes.join("; ")})` : said;
  } catch {
    return "an error that could not be described";
  }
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
