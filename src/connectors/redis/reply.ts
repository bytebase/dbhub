/**
 * Turns a Redis reply into what execute_command returns, following the
 * "Value Formats" contract the SQL engines use.
 *
 * The connector reads replies under a type mapping (see REPLY_TYPE_MAPPING in
 * index.ts) that keeps them exact, so what arrives here is:
 *   - Buffer: a string reply (blob, simple or verbatim)
 *   - string: an integer or big-number reply, as its decimal text
 *   - number: a double
 *   - array:  an array, a set, or a map as a flat list of names and values
 * The client's own decoding would round an integer beyond 2^53 and replace
 * bytes that are not UTF-8, which makes two hash fields collide.
 */

import { isUtf8 } from "node:buffer";
import { REDIS_ROW_CAPPED_COMMANDS } from "../../utils/redis-command-policy.js";

/**
 * Where a command's reply holds a map, which arrives as a flat list and
 * cannot be told from an array: 0 for the reply itself, 1 for each of its
 * elements. A map elsewhere (XINFO STREAM ... FULL nests them) stays the list
 * Redis sent.
 */
const MAP_REPLY_DEPTH: Readonly<Record<string, 0 | 1>> = {
  HGETALL: 0,
  "XINFO STREAM": 0,
  "XINFO GROUPS": 1,
  "XINFO CONSUMERS": 1,
};

/** One string reply: text when it is valid UTF-8, otherwise 0x-prefixed hex. */
export function convertBytes(bytes: Buffer): string {
  return isUtf8(bytes) ? bytes.toString("utf8") : `0x${bytes.toString("hex")}`;
}

/** Convert a reply value, leaving a map as the flat list it arrived as. */
export function convertReply(reply: unknown): unknown {
  if (reply === null || reply === undefined) {
    return null;
  }
  if (Buffer.isBuffer(reply)) {
    return convertBytes(reply);
  }
  if (typeof reply === "string") {
    // An integer reply. Beyond 2^53 it keeps every digit as a string.
    const value = Number(reply);
    return Number.isSafeInteger(value) ? value : reply;
  }
  if (typeof reply === "number") {
    // JSON has no infinity or NaN; Redis writes them as text
    return Number.isFinite(reply) ? reply : Number.isNaN(reply) ? "nan" : reply > 0 ? "inf" : "-inf";
  }
  if (Array.isArray(reply)) {
    return reply.map(convertReply);
  }
  return reply;
}

/**
 * A map reply as an object, when every name is valid UTF-8 text and no two
 * are the same. Otherwise the list of names and values: an object could not
 * keep a field named by the byte ff apart from one named by the text "0xff".
 */
function convertMap(flat: unknown): unknown {
  if (!Array.isArray(flat) || flat.length % 2 !== 0) {
    return convertReply(flat);
  }
  const entries: Array<[string, unknown]> = [];
  const names = new Set<string>();
  for (let i = 0; i < flat.length; i += 2) {
    const name = flat[i];
    if (!Buffer.isBuffer(name) || !isUtf8(name)) {
      return convertReply(flat);
    }
    const text = name.toString("utf8");
    if (names.has(text)) {
      return convertReply(flat);
    }
    names.add(text);
    entries.push([text, convertReply(flat[i + 1])]);
  }
  // fromEntries defines own properties, so a field named __proto__ is a field
  return Object.fromEntries(entries);
}

export interface ShapedReply {
  result: unknown;
  /** Set only when max_rows cut the reply off. */
  truncated?: boolean;
}

/**
 * Shape one command's reply: trim it to max_rows where that applies (one
 * list of elements, or one map), then convert it.
 * @param commandName The name as redisCommandName gives it
 */
export function shapeReply(commandName: string, reply: unknown, maxRows?: number): ShapedReply {
  const mapDepth = MAP_REPLY_DEPTH[commandName];
  let raw = reply;
  let truncated = false;

  if (maxRows !== undefined && REDIS_ROW_CAPPED_COMMANDS.has(commandName) && Array.isArray(raw)) {
    // A map is two list elements a field
    const limit = mapDepth === 0 ? maxRows * 2 : maxRows;
    if (raw.length > limit) {
      raw = raw.slice(0, limit);
      truncated = true;
    }
  }

  let result: unknown;
  if (mapDepth === 0) {
    result = convertMap(raw);
  } else if (mapDepth === 1 && Array.isArray(raw)) {
    result = raw.map(convertMap);
  } else {
    result = convertReply(raw);
  }
  return truncated ? { result, truncated } : { result };
}
