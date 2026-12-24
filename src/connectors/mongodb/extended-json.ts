/**
 * Extended JSON at the edge of the MongoDB connector: a command's values are
 * decoded on the way in, and documents are serialized on the way out, so a
 * value an agent reads can be sent back in a filter unchanged.
 */

import { BSON } from "mongodb";
import { CommandInputError } from "../../utils/mongodb-command-policy.js";

const { EJSON } = BSON;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const INTEGER_STRING = /^-?\d+$/;
const MIN_INT64 = -(2n ** 63n);
const MAX_INT64 = 2n ** 63n - 1n;

function isIntegerString(value: unknown): value is string {
  return typeof value === "string" && INTEGER_STRING.test(value);
}

/**
 * The wrappers the decoder recognizes, each with a check of its own.
 * `EJSON.deserialize` is lenient where a caller's typo must not pass:
 * `{"$numberInt": "x"}` becomes 0 and `{"$date": "nope"}` an invalid Date.
 * The deprecated `$code`, `$symbol`, `$undefined` and `$dbPointer` are left
 * out, and so is `$regex`, which is a query operator.
 */
const WRAPPERS: Record<string, { check: (value: unknown) => boolean; expects: string }> = {
  $oid: {
    check: (value) => typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value),
    expects: "a 24-character hex string",
  },
  $date: {
    check: (value) =>
      (typeof value === "string" && !Number.isNaN(Date.parse(value))) ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (isPlainObject(value) && Object.keys(value).length === 1 && isIntegerString(value.$numberLong)),
    expects: 'an ISO-8601 string, or {"$numberLong": "<milliseconds since the epoch>"}',
  },
  // bson wraps a value outside the range without complaint: 2^63 becomes -2^63.
  $numberLong: {
    check: (value) => isIntegerString(value) && BigInt(value) >= MIN_INT64 && BigInt(value) <= MAX_INT64,
    expects: "a signed 64-bit integer written as a string",
  },
  $numberInt: {
    check: (value) => isIntegerString(value) && Number(value) >= -0x80000000 && Number(value) <= 0x7fffffff,
    expects: "a 32-bit integer written as a string",
  },
  $numberDouble: {
    check: (value) =>
      typeof value === "string" &&
      value.trim() !== "" &&
      (["NaN", "Infinity", "-Infinity"].includes(value) || Number.isFinite(Number(value))),
    expects: 'a number written as a string, or "NaN", "Infinity" or "-Infinity"',
  },
  $numberDecimal: { check: (value) => typeof value === "string", expects: "a decimal written as a string" },
  $binary: {
    check: (value) => isPlainObject(value) && typeof value.base64 === "string" && typeof value.subType === "string",
    expects: '{"base64": "...", "subType": "00"}',
  },
  $uuid: { check: (value) => typeof value === "string", expects: "a UUID string" },
  $timestamp: {
    check: (value) =>
      isPlainObject(value) &&
      Number.isInteger(value.t) &&
      Number.isInteger(value.i) &&
      (value.t as number) >= 0 &&
      (value.i as number) >= 0,
    expects: '{"t": <seconds>, "i": <increment>}',
  },
  $regularExpression: {
    check: (value) => isPlainObject(value) && typeof value.pattern === "string" && typeof value.options === "string",
    expects: '{"pattern": "...", "options": "..."}',
  },
  $minKey: { check: (value) => value === 1, expects: "1" },
  $maxKey: { check: (value) => value === 1, expects: "1" },
};

function decodeWrapper(key: string, wrapper: Record<string, unknown>, path: string): unknown {
  const { check, expects } = WRAPPERS[key];
  const fail = (): never => {
    throw new CommandInputError(`Invalid ${key} at ${path || "the top level"}: expected ${expects}.`);
  };
  if (!check(wrapper[key])) {
    fail();
  }
  try {
    // Canonical decoding keeps each number's type ($numberInt stays an Int32,
    // $numberDouble a Double). useBigInt64 keeps every digit of a $numberLong,
    // which otherwise becomes a JavaScript number.
    return EJSON.deserialize(wrapper, { relaxed: false, useBigInt64: true });
  } catch {
    return fail();
  }
}

function decodeValue(value: unknown, path: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => decodeValue(item, `${path}[${index}]`));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const keys = Object.keys(value);
  // Only an object that is nothing but the wrapper. `EJSON.deserialize` over
  // the whole command would treat `{"$regex": "^a", "$nin": [...]}` as a
  // regular expression and drop the `$nin`, widening a filter silently.
  if (keys.length === 1 && Object.prototype.hasOwnProperty.call(WRAPPERS, keys[0])) {
    return decodeWrapper(keys[0], value, path);
  }
  const decoded: Record<string, unknown> = {};
  for (const key of keys) {
    decoded[key] = decodeValue(value[key], path ? `${path}.${key}` : key);
  }
  return decoded;
}

/**
 * Decode the Extended JSON wrappers in a command document, leaving every
 * other key as written and in its order. Throws CommandInputError, naming the
 * path, for a wrapper whose value does not parse.
 */
export function decodeCommand(command: Record<string, unknown>): Record<string, unknown> {
  const decoded: Record<string, unknown> = {};
  for (const key of Object.keys(command)) {
    decoded[key] = decodeValue(command[key], key);
  }
  return decoded;
}

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function exactInt64(value: bigint): unknown {
  return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : { $numberLong: value.toString() };
}

/**
 * `bson`'s relaxed serializer turns every Int64 into a JavaScript number with
 * no range check. This replaces each one before serializing: a number when it
 * is exact, and the `$numberLong` form, which the serializer passes through,
 * when it is not. An Int64 arrives as a bigint (useBigInt64) or, where the
 * driver does not apply that option, as a Long.
 */
function replaceInt64s(value: unknown): unknown {
  if (typeof value === "bigint") {
    return exactInt64(value);
  }
  // By its own type tag, not `instanceof`: a Timestamp extends Long, and must
  // reach the serializer as it is to come out as `$timestamp`.
  if (value instanceof BSON.Long && value._bsontype === "Long") {
    return exactInt64(value.toBigInt());
  }
  if (Array.isArray(value)) {
    return value.map(replaceInt64s);
  }
  if (isPlainObject(value)) {
    const replaced: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      replaced[key] = replaceInt64s(value[key]);
    }
    return replaced;
  }
  // Other BSON values (ObjectId, Binary, Decimal128, ...) and Dates hold no Int64.
  return value;
}

/** A document from the server as relaxed Extended JSON. */
export function serializeDocument(document: unknown): any {
  return EJSON.serialize(replaceInt64s(document) as BSON.Document, { relaxed: true });
}
