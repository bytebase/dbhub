/** 16 digits in a row: the shortest integer that can exceed Number.MAX_SAFE_INTEGER. */
const POSSIBLY_UNSAFE_INTEGER = /\d{16}/;
const INTEGER_LITERAL = /^-?\d+$/;

/**
 * Parse the text of a JSON column without rounding large integers.
 *
 * JSON.parse reads every number as a double, so `{"id": 9007199254740993}`
 * becomes `{"id": 9007199254740992}`: a valid looking ID that doesn't exist.
 * Integers outside the safe range are returned as strings of their digits, the
 * same form BIGINT columns already use (see bigIntReplacer). Everything else
 * parses exactly as JSON.parse does.
 *
 * The third reviver argument carries the number's source text. It is available
 * in every Node.js version DBHub supports (>= 22.5), but not in the TypeScript
 * lib this project targets, hence the cast.
 */
export function parseJsonColumn(text: string): any {
  if (!POSSIBLY_UNSAFE_INTEGER.test(text)) {
    return JSON.parse(text);
  }
  const reviver = (_key: string, value: unknown, context?: { source?: string }): unknown => {
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      const source = context?.source;
      if (source !== undefined && INTEGER_LITERAL.test(source)) {
        return source;
      }
    }
    return value;
  };
  return JSON.parse(text, reviver as (key: string, value: any) => any);
}
