/**
 * Node 22 passes each primitive's original JSON token to the reviver. Keep
 * unsafe integer tokens as strings, even when the rounded number happens to
 * be exact (2^53). Fractions and exponents keep JSON.parse's number semantics.
 */
function keepLargeIntegers(_key: string, value: unknown, context?: { source?: string }): unknown {
  const source = context?.source;
  return typeof value === "number" && !Number.isSafeInteger(value) && source && /^-?\d+$/.test(source)
    ? source
    : value;
}

export function parseJsonColumn(text: string): unknown {
  // Avoid walking the parsed tree unless a number could exceed MAX_SAFE_INTEGER.
  return /\d{16}/.test(text) ? JSON.parse(text, keepLargeIntegers) : JSON.parse(text);
}
