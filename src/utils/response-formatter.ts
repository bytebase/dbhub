/**
 * Response formatter utility for consistent tool responses
 */

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Custom JSON replacer function to handle BigInt and non-finite number serialization.
 * Values within Number.MAX_SAFE_INTEGER are converted to Number.
 * Values exceeding safe range are converted to string to preserve precision.
 * NaN, Infinity and -Infinity are converted to strings, because JSON.stringify
 * would otherwise turn them into null, indistinguishable from a database NULL.
 * Binary values (bytea, BLOB, VARBINARY: Buffer or Uint8Array) are converted to
 * a `0x`-prefixed hex string, because JSON.stringify would otherwise render each
 * byte as its own array element or numbered key, 17-25 characters of output per byte.
 * Must be called by JSON.stringify: it reads the holder's raw value through `this`,
 * since Buffer.prototype.toJSON has already run by the time `value` arrives.
 */
export function bigIntReplacer(this: any, key: string, value: any): any {
  if (typeof value === 'bigint') {
    if (value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT) {
      return Number(value);
    }
    return value.toString();
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'object' && value !== null) {
    const raw = this[key];
    if (raw instanceof Uint8Array) {
      return '0x' + Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('hex');
    }
  }
  return value;
}

/**
 * Create a success response with the given data
 */
export function formatSuccessResponse<T>(
  data: T,
  meta: Record<string, any> = {}
): {
  success: true;
  data: T;
  meta?: Record<string, any>;
} {
  return {
    success: true,
    data,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

/**
 * Create an error response with the given message and code
 */
export function formatErrorResponse(
  error: string,
  code: string = "ERROR",
  details?: any
): {
  success: false;
  error: string;
  code: string;
  details?: any;
} {
  return {
    success: false,
    error,
    code,
    ...(details ? { details } : {}),
  };
}

/**
 * Create a tool error response object
 */
export function createToolErrorResponse(error: string, code: string = "ERROR", details?: any) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(formatErrorResponse(error, code, details), bigIntReplacer, 2),
        mimeType: "application/json",
      },
    ],
    isError: true,
  };
}

/**
 * Create a tool success response object
 */
export function createToolSuccessResponse<T>(data: T, meta: Record<string, any> = {}) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(formatSuccessResponse(data, meta), bigIntReplacer, 2),
        mimeType: "application/json",
      },
    ],
  };
}
