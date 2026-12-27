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
// The range of a JavaScript Date, in milliseconds either side of the epoch.
// Outside it the decoded date is invalid, and BSON writes that as the epoch.
const MAX_DATE_MS = 8_640_000_000_000_000n;
// An ISO-8601 date, or a date and time with its zone. A time without a zone
// would be read in the server host's own timezone.
const ISO_DATE = /^([+-]?\d{4,6})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/;
const DECIMAL_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const MAX_UINT32 = 0xffffffff;

function isDateMilliseconds(value: bigint): boolean {
  return value >= -MAX_DATE_MS && value <= MAX_DATE_MS;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * An ISO-8601 date string that names a real calendar day. `Date.parse` takes
 * "2025-02-29" and rolls it forward to March 1, so the day is checked against
 * the year and month as written, before any zone offset applies.
 */
function isIsoDateString(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (!match) {
    return false;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

/**
 * Padded base64, checked by a scan. A regular expression with a repeated
 * group overflows the stack on a value of a few megabytes, and a binary
 * field read from a document can be that large.
 */
function isBase64(value: string): boolean {
  if (value.length % 4 !== 0) {
    return false;
  }
  let end = value.length;
  if (end > 0 && value[end - 1] === "=") end--;
  if (end > 0 && value[end - 1] === "=" && end === value.length - 1) end--;
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    const isAlphabet =
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      (code >= 48 && code <= 57) || // 0-9
      code === 43 || // +
      code === 47; // /
    if (!isAlphabet) {
      return false;
    }
  }
  return true;
}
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
      (typeof value === "string" && isIsoDateString(value)) ||
      (typeof value === "number" && Number.isInteger(value) && isDateMilliseconds(BigInt(value))) ||
      (isPlainObject(value) &&
        Object.keys(value).length === 1 &&
        isIntegerString(value.$numberLong) &&
        isDateMilliseconds(BigInt(value.$numberLong))),
    expects:
      'an ISO-8601 date, or date and time with its zone ("2024-03-01T12:00:00Z"), ' +
      'or {"$numberLong": "<milliseconds since the epoch>"} within 8,640,000,000,000,000 either side of it',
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
    // Decimal syntax only: bson reads "0x1a" as 0.
    check: (value) =>
      typeof value === "string" &&
      (["NaN", "Infinity", "-Infinity"].includes(value) ||
        (DECIMAL_NUMBER.test(value) && Number.isFinite(Number(value)))),
    expects: 'a decimal number written as a string, or "NaN", "Infinity" or "-Infinity"',
  },
  $numberDecimal: { check: (value) => typeof value === "string", expects: "a decimal written as a string" },
  $binary: {
    // bson decodes base64 it cannot read to whatever it can salvage: "!" becomes empty.
    check: (value) =>
      isPlainObject(value) &&
      typeof value.base64 === "string" &&
      isBase64(value.base64) &&
      typeof value.subType === "string" &&
      /^[0-9a-fA-F]{1,2}$/.test(value.subType),
    expects: '{"base64": "<padded base64>", "subType": "<one or two hex digits>"}',
  },
  $uuid: { check: (value) => typeof value === "string", expects: "a UUID string" },
  $timestamp: {
    check: (value) =>
      isPlainObject(value) &&
      [value.t, value.i].every(
        (part) => typeof part === "number" && Number.isInteger(part) && part >= 0 && part <= MAX_UINT32
      ),
    expects: '{"t": <seconds>, "i": <increment>}, each an unsigned 32-bit integer',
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
  const value = wrapper[key];
  if (!check(value)) {
    fail();
  }
  // Built here, from the value just checked. bson's canonical decoder refuses
  // the plain numeric form, and its date parsing is the leniency checked for.
  if (key === "$date") {
    if (typeof value === "string") return new Date(value);
    return new Date(Number(typeof value === "number" ? value : (value as { $numberLong: string }).$numberLong));
  }
  // useBigInt64 below reads a part beyond 2^31 as a bigint, which Timestamp refuses.
  if (key === "$timestamp") {
    return new BSON.Timestamp(value as { t: number; i: number });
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
  // A stored reference is an ordinary document that bson reads into a class.
  // Any of its values can hold an Int64, so write the document out again.
  // Two things are lost by then: where $db stood among the fields a caller
  // added (it goes before them), and a $ref with one dot in it, which bson
  // splits into $db and $ref, over a $db that was stored.
  if (value instanceof BSON.DBRef) {
    const { collection, oid, db, fields } = value;
    return replaceInt64s({ $ref: collection, $id: oid, ...(db !== undefined ? { $db: db } : {}), ...fields });
  }
  if (value instanceof BSON.Code && value.scope) {
    return new BSON.Code(value.code, replaceInt64s(value.scope) as BSON.Document);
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
