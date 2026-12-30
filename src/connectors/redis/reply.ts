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
import { hexBytes } from "../../utils/binary.js";
import { jsonInteger } from "../../utils/json-numbers.js";
import { redisCommandSpec } from "../../utils/redis-command-policy.js";

/** Keep invalid UTF-8 distinct from text, including text that looks like hex. */
export function utf8(bytes: Buffer): string | undefined {
  return isUtf8(bytes) ? bytes.toString() : undefined;
}

/** Convert a reply value, leaving a map as the flat list it arrived as. */
export function convertReply(reply: unknown): unknown {
  if (reply === null || reply === undefined) {
    return null;
  }
  if (Buffer.isBuffer(reply)) {
    return utf8(reply) ?? hexBytes(reply);
  }
  if (typeof reply === "string") return jsonInteger(reply);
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
export function convertMap(flat: unknown): unknown {
  if (!Array.isArray(flat) || flat.length % 2 !== 0) {
    return convertReply(flat);
  }
  const entries: Array<[string, unknown]> = [];
  const names = new Set<string>();
  for (let i = 0; i < flat.length; i += 2) {
    const name = flat[i];
    const text = Buffer.isBuffer(name) ? utf8(name) : undefined;
    if (text === undefined || names.has(text)) return convertReply(flat);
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
  const { capped, mapDepth } = redisCommandSpec(commandName) ?? {};
  let raw = reply;
  let truncated = false;

  if (capped && maxRows !== undefined && Array.isArray(raw)) {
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
