import pg from "pg";
import { parseJsonColumn } from "../../utils/json-numbers.js";

// Keep server text for dates, timestamps and intervals, including array literals.
// pg's Date loses microseconds and can shift a wall time by the host offset.
// Its interval parser returns an object instead of the server's IntervalStyle.
const VERBATIM_DATE_TIME_OIDS = new Set<number>([
  pg.types.builtins.DATE,
  pg.types.builtins.TIMESTAMP,
  pg.types.builtins.TIMESTAMPTZ,
  pg.types.builtins.INTERVAL,
  1182, // date[]
  1115, // timestamp[]
  1185, // timestamptz[]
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
  return parseJsonArray(parseTextArrayColumn(value));
}

function parseTextArrayColumn(value: string): TextArray {
  return pg.types.getTypeParser(TEXT_ARRAY_OID, "text")(value);
}

// Read comma-delimited arrays as text[] when pg-types would leave the
// whole literal unsplit or round numeric elements. Exclude box[] (semicolon
// delimiter) and circle[] (pg-types parses the scalar into an object).
const TEXT_ELEMENT_ARRAY_OIDS: ReadonlySet<number> = new Set([
  1002, // "char"[]
  1003, // name[]
  1006, // int2vector[]
  1010, // tid[]
  1011, // xid[]
  1012, // cid[]
  1013, // oidvector[]
  1018, // lseg[]
  1019, // path[]
  1027, // polygon[]
  1034, // aclitem[]
  1231, // numeric[]: pg-types uses parseFloat, losing digits and trailing zeros
  143, // xml[]
  1561, // bit[]
  1563, // varbit[]
  2201, // refcursor[]
  2207, // regprocedure[]
  2208, // regoper[]
  2209, // regoperator[]
  2210, // regclass[]
  2211, // regtype[]
  271, // xid8[]
  2949, // txid_snapshot[]
  3221, // pg_lsn[]
  3643, // tsvector[]
  3645, // tsquery[]
  3735, // regconfig[]
  3770, // regdictionary[]
  3905, // int4range[]
  3909, // tsrange[]
  3911, // tstzrange[]
  3913, // daterange[]
  3927, // int8range[]
  4073, // jsonpath[]
  4090, // regnamespace[]
  4097, // regrole[]
  4192, // regcollation[]
  5039, // pg_snapshot[]
  6150, // int4multirange[]
  6151, // nummultirange[]
  6152, // tsmultirange[]
  6153, // tstzmultirange[]
  6155, // datemultirange[]
  6157, // int8multirange[]
  629, // line[]
  775, // macaddr8[]
]);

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
      if (TEXT_ELEMENT_ARRAY_OIDS.has(oid)) return parseTextArrayColumn;
    }
    return pg.types.getTypeParser(oid, format);
  },
};
