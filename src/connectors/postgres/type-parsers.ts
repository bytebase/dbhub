import pg from "pg";
import { parseJsonColumn } from "../../utils/json-parser.js";

/**
 * PostgreSQL type OIDs whose values DBHub returns as the server's verbatim
 * text instead of letting node-postgres convert them to JavaScript Dates.
 *
 * pg-types parses `timestamp without time zone` and `date` with the
 * multi-argument Date constructor, i.e. in the DBHub host's local timezone.
 * The JSON serializer then renders that Date via toISOString(), so a stored
 * wall-clock value of `2026-01-01 12:00:00` comes back as
 * `2026-01-01T18:00:00.000Z` on a host running in America/Chicago: the host
 * offset is baked into the output, a `Z` suffix makes it look authoritative,
 * and sub-millisecond precision is dropped. `timestamptz` is parsed via
 * Date.UTC and so was never shifted, but it is included here so all three
 * date/time types render consistently as the text psql would show.
 *
 * `interval` and `interval[]` are passed through too: pg-types turns interval into a
 * postgres-interval object, so `'1 year 2 mons 3 days 04:05:06'` came back as
 * `{"years":1,"months":2,"days":3,"hours":4,"minutes":5,"seconds":6}` and
 * `'0 seconds'` as `{}`. The text keeps the server's IntervalStyle output.
 *
 * See https://github.com/bytebase/dbhub/issues/416 and
 * https://github.com/bytebase/dbhub/issues/591
 */
export const VERBATIM_DATE_TIME_OIDS: ReadonlySet<number> = new Set([
  1082, // date
  1114, // timestamp without time zone
  1184, // timestamp with time zone
  1182, // date[]
  1115, // timestamp[]
  1185, // timestamptz[]
  1186, // interval
  1187, // interval[]
]);

const passthrough = (value: string): string => value;

// Let pg handle array dimensions, quoting, escapes and SQL NULLs as text[].
// Only the leaves are JSON documents.
type TextArray = (string | null | TextArray)[];
const TEXT_ARRAY_OID: number = 1009;

function parseJsonArray(entries: TextArray): unknown[] {
  return entries.map((entry) => {
    if (entry === null) return null;
    return Array.isArray(entry) ? parseJsonArray(entry) : parseJsonColumn(entry);
  });
}

function parseJsonArrayColumn(value: string): unknown[] {
  return parseJsonArray(pg.types.getTypeParser(TEXT_ARRAY_OID, "text")(value));
}

// pg-types reads numeric[] elements with parseFloat, which drops digits past
// float precision and trailing zeros. A scalar numeric is left as text, so its
// array keeps the same text elements.
const NUMERIC_ARRAY_OID: number = 1231;

function parseNumericArrayColumn(value: string): TextArray {
  return pg.types.getTypeParser(TEXT_ARRAY_OID, "text")(value);
}

/**
 * Type parser configuration for the connection pool. Scoped to DBHub's pool
 * via `PoolConfig.types` rather than mutating the process-wide `pg.types`
 * registry, so other consumers of node-postgres in the same process keep the
 * default behavior.
 */
export const postgresTypeParsers: pg.CustomTypesConfig = {
  getTypeParser(oid: number, format: "text" | "binary" = "text") {
    if (format === "text") {
      if (VERBATIM_DATE_TIME_OIDS.has(oid)) return passthrough;
      if (oid === pg.types.builtins.JSON || oid === pg.types.builtins.JSONB) return parseJsonColumn;
      if (oid === 199 || oid === 3807) return parseJsonArrayColumn; // json[], jsonb[]
      if (oid === NUMERIC_ARRAY_OID) return parseNumericArrayColumn;
    }
    return pg.types.getTypeParser(oid, format);
  },
};
