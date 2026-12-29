// Node can report a refused connection as a message-less AggregateError
// containing one socket error per address. Keep each distinct message once.
function statements(error: Error & { code?: unknown }): string[] {
  const message = String(error.message ?? "");
  if (message) return [message];
  if (error instanceof AggregateError) {
    const messages = error.errors.map((inner) => String(inner?.message ?? "")).filter(Boolean);
    if (messages.length) return [...new Set(messages)];
  }
  return [String(error.code ?? "") || String(error.name ?? "") || "Error"];
}

const MAX_CAUSES = 3;

/** Log the driver's message and any new information from its causes, without attached fields. */
export function errorText(error: unknown): string {
  try {
    if (!(error instanceof Error)) return String(error);

    const messages = [statements(error).join("; ")];
    const seen = new Set([error]);
    let cause = error.cause;
    while (cause instanceof Error && !seen.has(cause) && seen.size <= MAX_CAUSES) {
      seen.add(cause);
      // A wrapper often quotes its cause, including each address in a failed connection.
      const extra = statements(cause).filter(
        (text) => !messages.some((earlier) => earlier.includes(text))
      );
      messages.push(...extra);
      cause = cause.cause;
    }
    const [message, ...causes] = messages;
    return causes.length ? `${message} (cause: ${causes.join("; ")})` : message;
  } catch {
    return "an error that could not be described";
  }
}

export function errorLine(error: unknown): string {
  return errorText(error).replace(/\s*\n\s*/g, " ");
}

/** Keep stacks for programming errors. Configuration and connection failures use the message alone. */
export function fatalErrorText(error: unknown): string {
  if (
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof RangeError
  ) {
    return error.stack ?? errorText(error);
  }
  return errorText(error);
}
