/** Convert an integer supplied by a driver, keeping the original digits outside the safe range. */
export function jsonInteger(value: bigint | string): number | string {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : String(value);
}

// Node 22 exposes the original token for primitive values, before any rounding.
type JsonContext = { source?: string };

/** JSON columns preserve unsafe integer literals, even an exactly representable 2^53. */
export function parseJsonColumn(text: string): unknown {
  // Smaller integer literals cannot exceed the safe range. Skip the reviver walk.
  if (!/\d{16}/.test(text)) return JSON.parse(text);
  return JSON.parse(text, (_key: string, value: unknown, context?: JsonContext) => {
    const source = context?.source;
    return typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      source &&
      /^-?\d+$/.test(source)
      ? source
      : value;
  });
}

/**
 * ClickHouse can send unquoted UInt64 and Decimal values alongside floats.
 * Keep the token if the number prints back with different digits. Exponent
 * notation always denotes a float, and trailing fractional zeros are optional.
 */
export function parseClickHouseJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: JsonContext) => {
    const source = context?.source;
    if (typeof value !== "number" || !source || value === 0 || /[eE]/.test(source)) return value;
    const digits = source.includes(".") ? source.replace(/\.?0+$/, "") : source;
    return digits === String(value) ? value : source;
  });
}
